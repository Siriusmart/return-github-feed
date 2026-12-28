import { randomUUID } from "node:crypto";
import {
  GITHUB_ROOM_LIMIT,
  githubRepositorySchema,
  serverText,
  type GithubConnection,
  type GithubGrant,
  type GithubRoom,
  type GithubRoomChanges,
} from "@superhive/protocol";
import { HiveError, type HiveDatabase } from "./database.js";
import { repositorySchema } from "./github-actions.js";
import type { FetchFn } from "./proxy-fetch.js";

type Grant = { id: string; repositoryId: number; repository: string };
const activeGrants = `SELECT g.id, c.repository_id AS repositoryId, c.repository
  FROM github_grants g JOIN github_connections c ON c.id=g.connection_id
  JOIN rooms r ON r.id=g.room_id AND r.created_at=g.room_created_at
  WHERE r.archived_at IS NULL`;
const stale = () => new HiveError("GITHUB_STALE", serverText("error.github.stale"));

export class GithubConnections {
  private readonly db;
  private readonly grants;
  constructor(
    database: HiveDatabase,
    private readonly fetch: FetchFn,
    private readonly revoked: (ids: string[]) => void,
  ) {
    this.db = database.connection();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS github_connections (
        id TEXT PRIMARY KEY, repository_id INTEGER NOT NULL UNIQUE,
        repository TEXT NOT NULL COLLATE NOCASE UNIQUE
      );
      CREATE TABLE IF NOT EXISTS github_grants (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL REFERENCES github_connections(id) ON DELETE CASCADE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        room_created_at TEXT NOT NULL,
        UNIQUE(room_id, connection_id)
      );
    `);
    this.grants = this.db.prepare(`
      SELECT g.id AS grantId, g.room_id AS id, g.room_created_at AS createdAt
      FROM github_grants g JOIN rooms r ON g.room_id=r.id AND g.room_created_at=r.created_at
      WHERE g.connection_id=? ORDER BY g.rowid`);
  }

  private rooms(id: string) {
    return this.grants.all(id) as GithubGrant[];
  }

  inRoom(roomId: string) {
    return this.db.prepare(activeGrants + " AND g.room_id=?").all(roomId) as Grant[];
  }

  grantFor(roomId: string, repository: string) {
    return this.db
      .prepare(activeGrants + " AND g.room_id=? AND c.repository=?")
      .get(roomId, repository) as Grant | undefined;
  }

  isActive(grantId: string, scope?: { roomId: string; repositoryId: number }) {
    const query = activeGrants + " AND g.id=?";
    if (!scope) return Boolean(this.db.prepare(query).get(grantId));
    return Boolean(
      this.db
        .prepare(query + " AND g.room_id=? AND c.repository_id=?")
        .get(grantId, scope.roomId, scope.repositoryId),
    );
  }

  list(): GithubConnection[] {
    const connections = this.db
      .prepare(
        "SELECT id, repository_id AS repositoryId, repository FROM github_connections ORDER BY repository",
      )
      .all() as Omit<GithubConnection, "rooms">[];
    return connections.map((c) => ({ ...c, rooms: this.rooms(c.id) }));
  }

  async connect(repository: string, rooms: GithubRoom[]) {
    const name = githubRepositorySchema.parse(repository);
    const response = await this.fetch("https://api.github.com/repos/" + name, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: "application/vnd.github+json", "User-Agent": "SuperHive" },
    }).catch(() => undefined);
    if (response && !response.ok) await response.body?.cancel().catch(() => {});
    const parsed = repositorySchema.safeParse(
      response?.ok ? await response.json().catch(() => null) : null,
    );
    if (!parsed.success || parsed.data.full_name.toLowerCase() !== name.toLowerCase()) {
      throw new HiveError("GITHUB_UNAVAILABLE", serverText("error.github.unavailable"));
    }
    const { id: repositoryId, full_name } = parsed.data;
    return this.db.transaction(() => {
      const id = randomUUID();
      if (
        !this.db
          .prepare(
            "INSERT OR IGNORE INTO github_connections(id,repository_id,repository) VALUES(?,?,?)",
          )
          .run(id, repositoryId, full_name).changes
      ) {
        throw new HiveError("GITHUB_DUPLICATE", serverText("error.github.duplicate"));
      }
      this.update(id, rooms);
      return { id, repositoryId, repository: full_name, rooms: this.rooms(id) };
    })();
  }

  // 在同一事务里合并到最新授权。另一窗口已经完成的相同操作可以重试。
  patch(id: string, { add, remove }: GithubRoomChanges) {
    return this.db.transaction(() => {
      const current = new Map(this.rooms(id).map((g) => [g.id, g]));
      for (const room of remove) {
        const grant = current.get(room.id);
        if (!grant) continue;
        if (grant.grantId !== room.grantId || grant.createdAt !== room.createdAt) throw stale();
        current.delete(room.id);
      }
      const next: GithubRoom[] = [...current.values()];
      for (const room of add) {
        const grant = current.get(room.id);
        if (!grant) next.push(room);
        else if (grant.createdAt !== room.createdAt) throw stale();
      }
      if (next.length > GITHUB_ROOM_LIMIT) throw stale();
      this.update(id, next);
      return this.rooms(id);
    })();
  }

  // 保留未变更的授权，撤销后再添加即使房间、仓库相同也必须生成新的授权 ID。
  update(id: string, rooms: GithubRoom[] | null) {
    this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM github_connections WHERE id=?").get(id)) throw stale();
      const existing = this.db
        .prepare("SELECT id, room_id, room_created_at FROM github_grants WHERE connection_id=?")
        .all(id) as { id: string; room_id: string; room_created_at: string }[];
      const selected = new Map(rooms?.map((room) => [room.id, room.createdAt]));
      const removed = existing.filter((g) => selected.get(g.room_id) !== g.room_created_at);
      for (const grant of existing) {
        if (selected.get(grant.room_id) === grant.room_created_at) selected.delete(grant.room_id);
      }
      // 只校验本次新增的房间。保留已归档房间的原授权，但归档期间不会加载工具。
      const activeRoom = this.db.prepare(
        "SELECT 1 FROM rooms WHERE id=? AND created_at=? AND archived_at IS NULL",
      );
      for (const [roomId, createdAt] of selected) {
        if (!activeRoom.get(roomId, createdAt)) throw stale();
      }
      if (removed.length) this.revoked(removed.map((g) => g.id));
      const remove = this.db.prepare("DELETE FROM github_grants WHERE id=?");
      for (const g of removed) remove.run(g.id);
      if (rooms === null) {
        this.db.prepare("DELETE FROM github_connections WHERE id=?").run(id);
      } else {
        const add = this.db.prepare(
          "INSERT INTO github_grants(id,connection_id,room_id,room_created_at) VALUES(?,?,?,?)",
        );
        for (const [roomId, createdAt] of selected) add.run(randomUUID(), id, roomId, createdAt);
      }
    })();
  }
}

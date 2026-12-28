import { randomUUID } from "node:crypto";
import {
  serverText,
  zhText,
  type ChatMessage,
  type Participant,
  type ServerText,
} from "@superhive/protocol";
import type { CreateMessageInput, HiveDatabase } from "./database.js";
import { checkRun, parseRunUrl, POLL_MS } from "./github-actions.js";
import type { FetchFn } from "./proxy-fetch.js";
import { ToolInputError } from "./tool-input-error.js";

type Task = { agent: Participant; requester: Participant; parent: ChatMessage; requestId?: string };
/** 由 GitHub 连接器提供。重新授权会换 ID，不能用同名仓库接续旧订阅。 */
export type ActionsAccess = {
  resolve(roomId: string, repository: string): { id: string; repositoryId: number } | undefined;
  valid(grantId: string, roomId: string, repositoryId: number): boolean;
};

type Watch = {
  id: string;
  repository: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
  workflow: string;
  headSha: string;
  runUrl: string;
  deadline: string;
  status: "watching" | "completed" | "cancelled" | "timeout" | "unavailable";
  conclusion?: string;
};

type Origin = {
  room_id: string;
  agent_id: string;
  requester_id: string;
  origin_id: string;
  request_id: string | null;
  scope: string;
};
type Row = Origin & {
  id: string;
  grant_id: string | null;
  data: string;
};
type Pending = Row & { next_at: number; run_key: string };
const read = (row: { data: string }) => JSON.parse(row.data) as Watch;
const scopeOf = ({ agent, requester, parent }: Task) => [
  agent.roomId,
  parent.sessionId ?? "main",
  requester.id,
  agent.id,
];

const BACKOFF_KEY = "github-actions-backoff-until";
const scopeWhere = "room_id=? AND scope=? AND requester_id=? AND agent_id=?";

export class ActionsWatches {
  private readonly db;
  private readonly stop = new AbortController();
  private readonly queries = new Map<
    string,
    {
      grantId: string;
      revoked: boolean;
      result: ReturnType<typeof checkRun>;
    }
  >();
  private timer: NodeJS.Timeout | undefined;
  private onError: ((error: unknown) => void) | undefined;
  private readonly retryAt = new Map<string, number>();
  private checking = false;
  private blockedUntil: number;

  constructor(
    private readonly database: HiveDatabase,
    private readonly fetch: FetchFn,
    private readonly now: () => number,
    private readonly post: (agent: Participant, input: CreateMessageInput) => void,
    private readonly formatDeadline: (iso: string) => ServerText,
    private readonly access: ActionsAccess | undefined,
    private readonly isGuest: (participant: Participant) => boolean = () => false,
  ) {
    this.db = database.connection();
    this.blockedUntil = Number(database.getSetting(BACKOFF_KEY)) || 0;
    // 原消息随房间、子会话清空或保留期清理时，一并删除跟踪，不允许改投主会话。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS actions_watches (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        origin_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        request_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
        grant_id TEXT,
        run_key TEXT NOT NULL,
        data TEXT NOT NULL,
        next_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS actions_due ON actions_watches(next_at);
      CREATE INDEX IF NOT EXISTS actions_origin ON actions_watches(origin_id);
      CREATE INDEX IF NOT EXISTS actions_owner ON actions_watches(agent_id, scope, requester_id, room_id, run_key);
    `);
    // 旧版本没有授权 ID。只补列，不按仓库名自动补授权。
    const columns = this.db.pragma("table_info(actions_watches)") as { name: string }[];
    if (!columns.some(({ name }) => name === "grant_id")) {
      this.db.exec("ALTER TABLE actions_watches ADD COLUMN grant_id TEXT");
    }
    if (!columns.some(({ name }) => name === "request_id")) {
      this.db.exec(
        "ALTER TABLE actions_watches ADD COLUMN request_id TEXT REFERENCES messages(id) ON DELETE CASCADE",
      );
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS actions_request ON actions_watches(request_id);

      -- 撤回保留消息占位，移出又加回会复用成员 ID。必须随原操作一起清理，不能等下次扫描。
      CREATE TRIGGER IF NOT EXISTS actions_recalled AFTER UPDATE OF deleted_at ON messages
      WHEN NEW.deleted_at IS NOT NULL BEGIN
        DELETE FROM actions_watches WHERE origin_id = NEW.id OR request_id = NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS actions_agent_removed
      AFTER UPDATE OF room_blocked, hidden, managed_agent_id ON participants
      WHEN NEW.room_blocked OR NEW.hidden OR
        (OLD.managed_agent_id IS NOT NULL AND OLD.managed_agent_id IS NOT NEW.managed_agent_id)
      BEGIN
        DELETE FROM actions_watches WHERE agent_id = NEW.id AND next_at IS NOT NULL;
      END;
    `);
  }

  close() {
    clearTimeout(this.timer);
    this.stop.abort();
  }

  /** 连接器撤权时调用。已经发出的共享请求仍可供其他有效订阅使用。 */
  revoke(grantIds: readonly string[]) {
    if (this.stop.signal.aborted || !grantIds.length) return;
    for (const query of this.queries.values()) {
      if (grantIds.includes(query.grantId)) query.revoked = true;
    }
    const remove = this.db.prepare(
      "DELETE FROM actions_watches WHERE grant_id=? AND next_at IS NOT NULL",
    );
    this.db.transaction(() => {
      for (const id of grantIds) remove.run(id);
    })();
    this.reschedule();
  }

  private check(target: Parameters<typeof checkRun>[1], grantId: string) {
    // 普通链接查的是当前尝试，不能和锁定尝试的查询混用。新授权也不能复用旧请求。
    const key = JSON.stringify([
      grantId,
      target.repository.toLowerCase(),
      target.runId,
      target.runAttempt,
    ]);
    const pending = this.queries.get(key);
    if (pending) return pending;
    const result = checkRun(this.fetch, target, this.stop.signal, this.now, (until) => {
      if (this.stop.signal.aborted) return;
      this.blockedUntil = Math.max(this.blockedUntil, until);
      this.database.setSetting(BACKOFF_KEY, String(this.blockedUntil));
      this.reschedule();
    }).finally(() => this.queries.delete(key));
    const query = { grantId, revoked: false, result };
    this.queries.set(key, query);
    return query;
  }

  private recipient(origin: Origin) {
    const { room_id: roomId, scope } = origin;
    const agent = this.database.getParticipant(origin.agent_id);
    const owner = this.database.getParticipant(origin.requester_id);
    if (
      !agent ||
      agent.roomId !== roomId ||
      agent.type !== "agent" ||
      agent.hidden ||
      this.isGuest(agent) ||
      !owner ||
      owner.roomId !== roomId ||
      owner.type !== "human" ||
      owner.hidden ||
      this.isGuest(owner) ||
      (scope !== "main" && !this.database.session(roomId, scope))
    )
      return;
    // 委派时，本轮的触发消息和房主的原话不同。任意一条被撤回，均不能再登记或投递。
    const live = this.db
      .prepare(
        `SELECT 1 FROM messages AS m JOIN messages AS r ON r.id=?
         WHERE m.id=? AND m.room_id=? AND COALESCE(m.session_id,'main')=? AND m.deleted_at IS NULL AND m.seq>?
           AND r.room_id=m.room_id AND r.sender_id=? AND r.deleted_at IS NULL`,
      )
      .get(origin.request_id, origin.origin_id, roomId, scope, agent.roomSinceSeq ?? 0, owner.id);
    return live ? agent : undefined;
  }

  private authorized(row: Row) {
    return row.grant_id && this.access?.valid(row.grant_id, row.room_id, read(row).repositoryId)
      ? this.recipient(row)
      : undefined;
  }

  private pending(row: Row) {
    if (
      !this.db
        .prepare("SELECT 1 FROM actions_watches WHERE id=? AND next_at IS NOT NULL")
        .get(row.id)
    )
      return;
    const agent = this.authorized(row);
    if (!agent)
      this.db.prepare("DELETE FROM actions_watches WHERE id=? AND next_at IS NOT NULL").run(row.id);
    return agent;
  }

  list(task: Task): Watch[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM actions_watches WHERE ${scopeWhere}
      ORDER BY next_at IS NULL, rowid DESC LIMIT 50`,
        )
        .all(...scopeOf(task)) as Row[]
    )
      .filter((row) => this.authorized(row))
      .map(read);
  }

  cancel(task: Task, id: string): Watch {
    const row = this.db
      .prepare(`SELECT * FROM actions_watches WHERE id=? AND next_at IS NOT NULL AND ${scopeWhere}`)
      .get(id, ...scopeOf(task)) as Row | undefined;
    if (!row) throw new ToolInputError("当前会话中没有你可取消的这条跟踪。");
    const watch = this.finish(row, "cancelled");
    this.reschedule();
    return watch;
  }

  async create(authorize: () => Task, runUrl: string, timeoutMinutes: number) {
    const initial = authorize();
    const { parent } = initial;
    const target = parseRunUrl(runUrl);
    const grant = this.access?.resolve(initial.agent.roomId, target.repository);
    if (!grant) {
      throw new ToolInputError("本房间未授权此 GitHub 仓库，未创建跟踪。");
    }
    const { id: grantId, repositoryId } = grant;
    const origin: Origin = {
      room_id: initial.agent.roomId,
      scope: parent.sessionId ?? "main",
      requester_id: initial.requester.id,
      agent_id: initial.agent.id,
      origin_id: parent.id,
      request_id: initial.requestId ?? parent.id,
    };
    const ensureCurrent = (task: Task) => {
      if (
        this.stop.signal.aborted ||
        task.parent.id !== origin.origin_id ||
        (task.requestId ?? task.parent.id) !== origin.request_id ||
        task.agent.id !== origin.agent_id ||
        task.requester.id !== origin.requester_id ||
        !this.recipient(origin) ||
        !this.access?.valid(grantId, origin.room_id, repositoryId)
      )
        throw new ToolInputError("原任务或仓库授权已失效，未创建跟踪。");
    };
    ensureCurrent(initial);
    if (this.now() < this.blockedUntil) {
      throw new ToolInputError(
        "GitHub 限流，结果未知，未创建跟踪。请在 " +
          new Date(this.blockedUntil).toISOString() +
          " 后重试。",
      );
    }
    const query = this.check(target, grantId);
    const result = await query.result;
    if (query.revoked) throw new ToolInputError("仓库授权已失效，未创建跟踪。");
    if (
      result.kind === "unavailable" ||
      (result.kind === "run" && result.run.repository.id !== repositoryId)
    ) {
      throw new ToolInputError(
        "无法公开访问或核对这次 GitHub Actions 运行，结果未知，未创建跟踪。",
      );
    }
    if (result.kind !== "run" || this.stop.signal.aborted) {
      throw new ToolInputError(
        "GitHub 查询失败，结果未知，未创建跟踪。请核对运行链接、公开访问权限或稍后重试。",
      );
    }
    // 首次查询才能确定未带 /attempts/N 的链接指哪一次。在等待网络的过程中，任务可能已经结束或换人。
    const task = authorize();
    ensureCurrent(task);
    const { agent } = task;
    const run = result.run;
    const key = [run.repository.id, run.id, run.run_attempt].join("/");
    const existing = this.db
      .prepare(
        `SELECT * FROM actions_watches WHERE ${scopeWhere}
      AND run_key=? AND grant_id=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(...scopeOf(task), key, grantId) as Row | undefined;
    if (existing && this.authorized(existing)) {
      const watch = read(existing);
      const expired = this.now() >= Date.parse(watch.deadline);
      if (
        watch.status === "watching" &&
        (expired || (run.status === "completed" && run.conclusion))
      ) {
        const finished = expired
          ? this.finish(existing, "timeout")
          : this.finish(existing, "completed", run.conclusion!);
        this.reschedule();
        return { watch: finished, created: false };
      }
      if (
        existing.origin_id === parent.id ||
        watch.status === "watching" ||
        watch.status === "completed"
      ) {
        return { watch, created: false };
      }
    }
    const conclusion = run.status === "completed" ? run.conclusion : null;
    if (!conclusion) {
      const active = this.db
        .prepare("SELECT count(*) AS n FROM actions_watches WHERE next_at IS NOT NULL")
        .get() as { n: number };
      if (active.n >= 10) throw new ToolInputError("已有 10 条 GitHub Actions 跟踪，请稍后重试。");
    }
    const watch: Watch = {
      id: randomUUID(),
      repository: target.repository,
      repositoryId: run.repository.id,
      runId: run.id,
      runAttempt: run.run_attempt,
      // 外部工作流名只作展示，不允许 @ 成员、嵌入链接或另起一行。
      workflow:
        run.name
          ?.replace(/[^\p{L}\p{N} ._/-]/gu, " ")
          .trim()
          .slice(0, 100) || "GitHub Actions",
      headSha: run.head_sha,
      runUrl,
      deadline: new Date(this.now() + timeoutMinutes * 60_000).toISOString(),
      ...(conclusion ? { status: "completed", conclusion } : { status: "watching" }),
    };
    const data = JSON.stringify(watch);
    this.receipt(agent, parent.sessionId ?? "main", watch, () => {
      this.db
        .prepare(
          `INSERT INTO actions_watches(
          id, room_id, scope, requester_id, agent_id, origin_id, request_id, grant_id, run_key, data, next_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          watch.id,
          ...scopeOf(task),
          parent.id,
          origin.request_id,
          grantId,
          key,
          data,
          conclusion ? null : this.now() + POLL_MS,
        );
    });
    this.reschedule();
    return { created: true, watch };
  }

  // 消息和状态同事务提交。崩溃后要么仍待查询，要么回执已经在原会话内，不会再发一次。
  private receipt(agent: Participant, scope: string, watch: Watch, onInsert: () => void) {
    const key = watch.status === "watching" ? "created" : watch.status;
    const text = serverText(`actions.${key}`, {
      run: `${watch.repository} · ${watch.workflow} · ${watch.headSha.slice(0, 7)} · #${watch.runId} (run_attempt ${watch.runAttempt})`,
      url: watch.runUrl,
      ...(key === "created" ? { deadline: this.formatDeadline(watch.deadline) } : {}),
      conclusion: watch.conclusion ?? "",
    });
    this.post(agent, {
      kind: "receipt",
      text,
      content: zhText(text),
      ...(scope !== "main" ? { sessionId: scope } : {}),
      clientMessageId: `actions-${key}-${watch.id}`,
      onInsert,
    });
  }

  private finish(row: Row, status: Exclude<Watch["status"], "watching">, conclusion?: string) {
    const agent = this.pending(row);
    if (!agent) throw new ToolInputError("当前会话中没有你可操作的这条跟踪。");
    const watch: Watch = { ...read(row), status, ...(conclusion ? { conclusion } : {}) };
    this.receipt(agent, row.scope, watch, () => {
      const updated = this.db
        .prepare(
          "UPDATE actions_watches SET data=?, next_at=NULL WHERE id=? AND next_at IS NOT NULL",
        )
        .run(JSON.stringify(watch), watch.id);
      if (!updated.changes) throw new ToolInputError("这条跟踪已结束。");
    });
    return watch;
  }

  /** 等 Server 取得监听端口再恢复，避免重启交接时两边一起查询。 */
  start(onError: (error: unknown) => void) {
    if (!this.access || this.onError || this.stop.signal.aborted) return;
    this.onError = onError;
    void this.sweep().catch(onError);
  }

  private active() {
    return this.db
      .prepare("SELECT * FROM actions_watches WHERE next_at IS NOT NULL ORDER BY next_at")
      .all() as Pending[];
  }

  // 独立于普通定时任务。网络查询中只为截止时间设闹钟，限流也不能推迟超时。
  reschedule() {
    const onError = this.onError;
    if (!onError || this.stop.signal.aborted) return;
    clearTimeout(this.timer);
    const now = this.now();
    const rows = this.active();
    for (const [id, until] of this.retryAt) {
      if (until <= now || !rows.some((row) => row.id === id)) this.retryAt.delete(id);
    }
    let next = Infinity;
    for (const row of rows) {
      const checkAt = this.checking ? Infinity : Math.max(row.next_at, this.blockedUntil);
      const due = Math.min(Date.parse(read(row).deadline), checkAt);
      next = Math.min(next, Math.max(due, this.retryAt.get(row.id) ?? 0));
    }
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => void this.sweep().catch(onError), Math.max(0, next - now));
    this.timer.unref();
  }

  async sweep() {
    if (this.stop.signal.aborted) return;
    const poll = !this.checking;
    this.checking = true;
    const errors: unknown[] = [];
    // 回执回滚后 next_at 仍已到期。只推迟出错的那条，避免空转或挡住其他会话。
    const retry = (row: Pending, error: unknown) => {
      errors.push(error);
      this.retryAt.set(row.id, this.now() + 5_000);
    };
    // 网络等待前后都复核。某个会话写回执失败，保留它重试，其他会话仍可用这次结果。
    const ready = (row: Pending) => {
      try {
        if ((this.retryAt.get(row.id) ?? 0) > this.now() || !this.pending(row)) return false;
        if (Date.parse(read(row).deadline) > this.now()) return true;
        this.finish(row, "timeout");
      } catch (error) {
        retry(row, error);
      }
      return false;
    };
    try {
      const groups = new Map<string, Pending[]>();
      for (const row of this.active()) {
        if (!ready(row) || !poll) continue;
        const key = row.run_key + "/" + read(row).repository.toLowerCase();
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
      }
      const interval = Math.max(POLL_MS, groups.size * 75_000);
      // 恢复额度时可能有多次运行同时到期。串行查询，优先保护离截止最近的订阅。
      const deadline = (group: Pending[]) =>
        Math.min(...group.map((row) => Date.parse(read(row).deadline)));
      for (const group of [...groups.values()].sort((a, b) => deadline(a) - deadline(b))) {
        if (this.now() < this.blockedUntil) break;
        const due = group.find((row) => row.next_at <= this.now() && ready(row));
        if (!due) continue;
        this.reschedule();
        const result = await this.check(read(due), due.grant_id!).result;
        if (this.stop.signal.aborted) return;
        // 同一轮里即使登记时间错开，也只查一次。只处理请求发出前已存在的订阅。
        for (const row of group) {
          if (!ready(row)) continue;
          try {
            if (
              result.kind === "unavailable" ||
              (result.kind === "run" && result.run.repository.id !== read(row).repositoryId)
            ) {
              this.finish(row, "unavailable");
            } else if (
              result.kind === "run" &&
              result.run.status === "completed" &&
              result.run.conclusion
            ) {
              this.finish(row, "completed", result.run.conclusion);
            } else {
              const next =
                result.kind === "retry" && this.blockedUntil > this.now()
                  ? this.blockedUntil
                  : this.now() + interval;
              this.db
                .prepare("UPDATE actions_watches SET next_at=? WHERE id=? AND next_at IS NOT NULL")
                .run(next, row.id);
            }
          } catch (error) {
            retry(row, error);
          }
        }
      }
    } finally {
      if (poll) this.checking = false;
      this.reschedule();
    }
    if (errors.length) throw new AggregateError(errors);
  }
}

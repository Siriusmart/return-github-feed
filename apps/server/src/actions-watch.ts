import type { GithubConnections } from "./github-connections.js";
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

type Task = { agent: Participant; requester: Participant; parent: ChatMessage };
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

type Row = { id: string; grant_id: string; agent_id: string; scope: string; data: string };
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
  private checking = false;
  private blockedUntil: number;

  constructor(
    private readonly database: HiveDatabase,
    private readonly github: GithubConnections,
    private readonly fetch: FetchFn,
    private readonly now: () => number,
    private readonly post: (agent: Participant, input: CreateMessageInput) => void,
    private readonly formatDeadline: (iso: string) => ServerText,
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
        run_key TEXT NOT NULL,
        data TEXT NOT NULL,
        next_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS actions_due ON actions_watches(next_at);
      CREATE INDEX IF NOT EXISTS actions_origin ON actions_watches(origin_id);
      CREATE INDEX IF NOT EXISTS actions_owner ON actions_watches(agent_id, scope, requester_id, room_id, run_key);
    `);
    // 旧版本的记录没有房主授权，不能自动继承新连接。
    if (
      !this.db
        .prepare("SELECT 1 FROM pragma_table_info('actions_watches') WHERE name='grant_id'")
        .get()
    ) {
      this.db.exec(
        "ALTER TABLE actions_watches ADD COLUMN grant_id TEXT REFERENCES github_grants(id) ON DELETE CASCADE",
      );
    }
  }

  revoke(grantIds: string[]) {
    const remove = this.db.prepare("DELETE FROM actions_watches WHERE grant_id=?");
    for (const id of grantIds) remove.run(id);
  }

  close() {
    this.stop.abort();
  }

  private check(target: Parameters<typeof checkRun>[1]) {
    return checkRun(this.fetch, target, this.stop.signal, this.now, (until) => {
      this.blockedUntil = Math.max(this.blockedUntil, until);
      this.database.setSetting(BACKOFF_KEY, String(this.blockedUntil));
    });
  }

  list(task: Task): Watch[] {
    return (
      this.db
        .prepare(
          `SELECT data, grant_id FROM actions_watches WHERE ${scopeWhere}
      ORDER BY next_at IS NULL, rowid DESC LIMIT 50`,
        )
        .all(...scopeOf(task)) as Row[]
    )
      .filter((row) => this.github.isActive(row.grant_id))
      .map(read);
  }

  cancel(task: Task, id: string): Watch {
    const row = this.db
      .prepare(`SELECT * FROM actions_watches WHERE id=? AND next_at IS NOT NULL AND ${scopeWhere}`)
      .get(id, ...scopeOf(task)) as Row | undefined;
    if (!row || !this.github.isActive(row.grant_id))
      throw new ToolInputError("当前会话中没有你可取消的这条跟踪。");
    return this.finish(row, "cancelled");
  }

  private async query(authorize: () => Task, runUrl: string) {
    const { agent, parent } = authorize();
    const target = parseRunUrl(runUrl);
    const grant = this.github.grantFor(agent.roomId, target.repository);
    if (!grant) throw new ToolInputError("本房间未授权该 GitHub 仓库。");
    if (this.now() < this.blockedUntil) {
      throw new ToolInputError(
        "GitHub 限流，结果未知。请在 " + new Date(this.blockedUntil).toISOString() + " 后重试。",
      );
    }
    const result = await this.check(target);
    if (this.stop.signal.aborted || result.kind === "retry") {
      throw new ToolInputError("GitHub 查询失败，结果未知。请稍后重试。");
    }
    const task = authorize();
    if (task.parent.id !== parent.id || !this.github.isActive(grant.id)) {
      throw new ToolInputError("原任务已结束或房间授权已失效。");
    }
    if (result.kind !== "run" || result.run.repository.id !== grant.repositoryId) {
      throw new ToolInputError(
        "无法公开访问或核对这次 GitHub Actions 运行，结果未知。若仓库已更名，请重新连接。",
      );
    }
    const { run } = result;
    const info = {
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
    };
    return { grant, task, run, info };
  }

  async get(authorize: () => Task, runUrl: string) {
    const { info, run } = await this.query(authorize, runUrl);
    return { ...info, status: run.status, conclusion: run.conclusion };
  }

  async create(authorize: () => Task, runUrl: string, timeoutMinutes: number) {
    const { grant, task, run, info } = await this.query(authorize, runUrl);
    const { agent, parent } = task;
    if (!this.github.isActive(grant.id)) throw new ToolInputError("房间授权已失效。");
    const key = [run.repository.id, run.id, run.run_attempt].join("/");
    const existing = this.db
      .prepare(
        `SELECT * FROM actions_watches WHERE ${scopeWhere}
      AND grant_id=? AND run_key=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(...scopeOf(task), grant.id, key) as (Row & { origin_id: string }) | undefined;
    if (existing) {
      const watch = read(existing);
      if (watch.status === "watching" && run.status === "completed" && run.conclusion) {
        return {
          watch:
            this.now() >= Date.parse(watch.deadline)
              ? this.finish(existing, "timeout")
              : this.finish(existing, "completed", run.conclusion),
          created: false,
        };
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
      ...info,
      deadline: new Date(this.now() + timeoutMinutes * 60_000).toISOString(),
      ...(conclusion ? { status: "completed", conclusion } : { status: "watching" }),
    };
    const data = JSON.stringify(watch);
    this.receipt(agent, parent.sessionId ?? "main", watch, () => {
      this.db
        .prepare(
          `INSERT INTO actions_watches(
          id, room_id, scope, requester_id, agent_id, origin_id, run_key, data, next_at, grant_id
        ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          watch.id,
          ...scopeOf(task),
          parent.id,
          key,
          data,
          conclusion ? null : this.now() + POLL_MS,
          grant.id,
        );
    });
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
    const agent = this.database.getParticipant(row.agent_id)!;
    const watch: Watch = { ...read(row), status, ...(conclusion ? { conclusion } : {}) };
    this.receipt(agent, row.scope, watch, () => {
      this.db
        .prepare(
          "UPDATE actions_watches SET data=?, next_at=NULL WHERE id=? AND next_at IS NOT NULL",
        )
        .run(JSON.stringify(watch), watch.id);
    });
    return watch;
  }

  async sweep() {
    if (this.checking || this.stop.signal.aborted) return;
    this.checking = true;
    try {
      const rows = this.db
        .prepare("SELECT * FROM actions_watches WHERE next_at IS NOT NULL ORDER BY next_at")
        .all() as (Row & { next_at: number; run_key: string })[];
      // 共用匿名额度。相同运行只查一次，逐条核对每个会话的取消、截止时间并投递。
      const results = new Map<string, Awaited<ReturnType<typeof checkRun>>>();
      const interval = Math.max(POLL_MS, new Set(rows.map((r) => r.run_key)).size * 75_000);
      const errors: unknown[] = [];
      for (const row of rows) {
        try {
          if (!row.grant_id || !this.github.isActive(row.grant_id)) {
            this.db.prepare("DELETE FROM actions_watches WHERE id=?").run(row.id);
            continue;
          }
          const watch = read(row);
          const deadline = Date.parse(watch.deadline);
          const pending = () =>
            this.db
              .prepare("SELECT 1 FROM actions_watches WHERE id=? AND next_at IS NOT NULL")
              .get(watch.id);
          if (!pending()) continue;
          if (deadline <= this.now()) {
            this.finish(row, "timeout");
            continue;
          }
          if (this.now() < row.next_at) continue;
          let result = results.get(row.run_key);
          if (!result) {
            if (this.now() < this.blockedUntil) continue;
            result = await this.check(watch);
            // 等待期间可以取消、删除房间、关服。绝不以迟到的响应覆盖已结束的跟踪。
            if (this.stop.signal.aborted) return;
            results.set(row.run_key, result);
            if (!pending() || !this.github.isActive(row.grant_id)) continue;
          }
          if (deadline <= this.now()) this.finish(row, "timeout");
          else if (
            result.kind === "unavailable" ||
            (result.kind === "run" && result.run.repository.id !== watch.repositoryId)
          ) {
            this.finish(row, "unavailable");
          } else if (
            result.kind === "run" &&
            result.run.status === "completed" &&
            result.run.conclusion
          ) {
            this.finish(row, "completed", result.run.conclusion);
          } else {
            this.db
              .prepare("UPDATE actions_watches SET next_at=? WHERE id=?")
              .run(this.now() + interval, watch.id);
          }
        } catch (error) {
          // 一条回执投递失败仍然保持待查询，不阻塞其他会话。
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors);
    } finally {
      this.checking = false;
    }
  }
}

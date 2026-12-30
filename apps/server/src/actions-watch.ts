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
import type { GithubConnections } from "./github-connections.js";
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

type Origin = {
  room_id: string;
  agent_id: string;
  requester_id: string;
  origin_id: string;
  request_id: string | null;
  via_ids: string | null;
  scope: string;
};
type Row = Origin & {
  id: string;
  grant_id: string | null;
  data: string;
  observed_at: number | null;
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
      response: Promise<{ result: Awaited<ReturnType<typeof checkRun>>; observedAt: number }>;
    }
  >();
  private timer: NodeJS.Timeout | undefined;
  private onError: ((error: unknown) => void) | undefined;
  private readonly retryAt = new Map<string, number>();
  private checking = false;
  private blockedUntil: number;

  constructor(
    private readonly database: HiveDatabase,
    private readonly github: GithubConnections,
    private readonly fetch: FetchFn,
    private readonly now: () => number,
    private readonly post: (agent: Participant, input: CreateMessageInput) => void,
    private readonly formatDeadline: (iso: string) => ServerText,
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
        via_ids TEXT,
        grant_id TEXT REFERENCES github_grants(id) ON DELETE CASCADE,
        run_key TEXT NOT NULL,
        data TEXT NOT NULL,
        observed_at INTEGER,
        next_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS actions_due ON actions_watches(next_at);
      CREATE INDEX IF NOT EXISTS actions_origin ON actions_watches(origin_id);
      CREATE INDEX IF NOT EXISTS actions_owner ON actions_watches(agent_id, scope, requester_id, room_id, run_key);
    `);
    // 旧版本没有授权 ID。只补列，不按仓库名自动补授权。
    const columns = this.db.pragma("table_info(actions_watches)") as { name: string }[];
    if (!columns.some(({ name }) => name === "grant_id")) {
      this.db.exec(
        "ALTER TABLE actions_watches ADD COLUMN grant_id TEXT REFERENCES github_grants(id) ON DELETE CASCADE",
      );
    }
    const needsRequest = !columns.some(({ name }) => name === "request_id");
    const needsVia = !columns.some(({ name }) => name === "via_ids");
    this.db.transaction(() => {
      if (needsRequest) {
        this.db.exec(
          "ALTER TABLE actions_watches ADD COLUMN request_id TEXT REFERENCES messages(id) ON DELETE CASCADE",
        );
      }
      if (!columns.some(({ name }) => name === "observed_at")) {
        this.db.exec("ALTER TABLE actions_watches ADD COLUMN observed_at INTEGER");
      }
      if (needsVia) this.db.exec("ALTER TABLE actions_watches ADD COLUMN via_ids TEXT");
      if (!needsRequest && !needsVia) return;
      // 连接器初版仅存触发消息，跟踪初版仅存首尾。只恢复有原授权、能核实请求人的订阅。
      if (needsRequest) {
        this.db.exec(`UPDATE actions_watches SET request_id=origin_id
        WHERE grant_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM messages m WHERE m.id=origin_id AND m.sender_id=requester_id
        )`);
      }
      const delegated = this.db
        .prepare(
          "SELECT * FROM actions_watches WHERE grant_id IS NOT NULL AND origin_id IS NOT request_id",
        )
        .all() as Row[];
      const update = this.db.prepare(
        "UPDATE actions_watches SET request_id=?, via_ids=? WHERE id=?",
      );
      for (const row of delegated) {
        const source = this.delegation(row.origin_id, row.agent_id, row.requester_id);
        if (source && (needsRequest || source.request_id === row.request_id)) {
          update.run(source.request_id, source.via_ids, row.id);
        }
      }
    })();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS actions_request ON actions_watches(request_id);
      CREATE INDEX IF NOT EXISTS actions_active_via ON actions_watches(id)
        WHERE next_at IS NOT NULL AND via_ids IS NOT NULL;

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
    // 中间委派没有首尾消息的外键。撤回和永久删除时，只需检查仍待查询或投递的订阅（最多十条）。
    for (const [name, event] of [
      ["recalled", "UPDATE OF deleted_at ON messages WHEN NEW.deleted_at IS NOT NULL"],
      ["deleted", "DELETE ON messages"],
    ]) {
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS actions_via_${name} AFTER ${event} BEGIN
        DELETE FROM actions_watches WHERE next_at IS NOT NULL AND via_ids IS NOT NULL
          AND OLD.id IN (SELECT value FROM json_each(via_ids));
      END;`);
    }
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
    const remove = this.db.prepare("DELETE FROM actions_watches WHERE grant_id=?");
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
    // 同一响应只取一次确认时间，避免先写的回执让后处理的订阅跨过截止时间。
    const response = checkRun(this.fetch, target, this.stop.signal, this.now, (until) => {
      if (this.stop.signal.aborted) return;
      this.blockedUntil = Math.max(this.blockedUntil, until);
      this.database.setSetting(BACKOFF_KEY, String(this.blockedUntil));
      this.reschedule();
    })
      .then((result) => ({ result, observedAt: this.now() }))
      .finally(() => this.queries.delete(key));
    const query = { grantId, revoked: false, response };
    this.queries.set(key, query);
    return query;
  }

  private delegation(originId: string, agentId: string, requesterId: string) {
    const invocation = this.database.getInvocationFor(originId, agentId);
    if (!invocation) return;
    const ancestors = this.database.invocationAncestors(invocation.id);
    // 和 ownerTask 一样止于最近的人类请求，不把它之前的对话算作本次委派。
    const index = ancestors.findIndex((item) => item.requesterType === "human");
    const root = ancestors[index];
    if (!root || root.requesterId !== requesterId) return;
    return {
      request_id: root.messageId,
      via_ids: JSON.stringify(ancestors.slice(0, index).map((item) => item.messageId)),
    };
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
      (origin.request_id !== origin.origin_id && origin.via_ids === null) ||
      (scope !== "main" && !this.database.session(roomId, scope))
    )
      return;
    // 查询前后均复核整条委派链，覆盖尚未落库、撤回触发器还无法清理的首次查询。
    const live = this.db
      .prepare(
        `SELECT 1 FROM messages AS m JOIN messages AS r ON r.id=?
         WHERE m.id=? AND m.room_id=? AND COALESCE(m.session_id,'main')=? AND m.deleted_at IS NULL AND m.seq>?
           AND r.room_id=m.room_id AND r.sender_id=? AND r.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM json_each(?) AS via LEFT JOIN messages AS v ON v.id=via.value
             WHERE v.room_id IS NOT m.room_id OR v.deleted_at IS NOT NULL
           )`,
      )
      .get(
        origin.request_id,
        origin.origin_id,
        roomId,
        scope,
        agent.roomSinceSeq ?? 0,
        owner.id,
        origin.via_ids,
      );
    return live ? agent : undefined;
  }

  private authorized(row: Row) {
    return row.grant_id &&
      this.github.isActive(row.grant_id, {
        roomId: row.room_id,
        repositoryId: read(row).repositoryId,
      })
      ? this.recipient(row)
      : undefined;
  }

  private pending(row: Row) {
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM actions_watches WHERE id=? AND next_at IS NOT NULL AND observed_at IS ?",
        )
        .get(row.id, row.observed_at)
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

  private async query(authorize: () => Task, runUrl: string) {
    const initial = authorize();
    const { parent } = initial;
    const target = parseRunUrl(runUrl);
    const grant = this.github.grantFor(initial.agent.roomId, target.repository);
    if (!grant) {
      throw new ToolInputError("本房间未授权此 GitHub 仓库。");
    }
    const { id: grantId, repositoryId } = grant;
    const source =
      parent.senderId === initial.requester.id
        ? { request_id: parent.id, via_ids: null }
        : this.delegation(parent.id, initial.agent.id, initial.requester.id);
    if (!source) throw new ToolInputError("原任务已失效。");
    const origin: Origin = {
      room_id: initial.agent.roomId,
      scope: parent.sessionId ?? "main",
      requester_id: initial.requester.id,
      agent_id: initial.agent.id,
      origin_id: parent.id,
      ...source,
    };
    const ensureCurrent = (task: Task) => {
      if (
        this.stop.signal.aborted ||
        task.parent.id !== origin.origin_id ||
        task.agent.id !== origin.agent_id ||
        task.requester.id !== origin.requester_id ||
        !this.recipient(origin) ||
        !this.github.isActive(grantId, { roomId: origin.room_id, repositoryId })
      )
        throw new ToolInputError("原任务或仓库授权已失效。");
    };
    ensureCurrent(initial);
    if (this.now() < this.blockedUntil) {
      throw new ToolInputError(
        "GitHub 限流，结果未知。请在 " + new Date(this.blockedUntil).toISOString() + " 后重试。",
      );
    }
    const query = this.check(target, grantId);
    const { result, observedAt } = await query.response;
    if (query.revoked) throw new ToolInputError("仓库授权已失效。");
    if (
      result.kind === "unavailable" ||
      (result.kind === "run" && result.run.repository.id !== repositoryId)
    ) {
      throw new ToolInputError(
        "无法公开访问或核对这次 GitHub Actions 运行，结果未知。若仓库已更名，请重新连接。",
      );
    }
    if (result.kind !== "run" || this.stop.signal.aborted) {
      throw new ToolInputError(
        "GitHub 查询失败，结果未知。请核对运行链接、公开访问权限或稍后重试。",
      );
    }
    const run = result.run;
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
    // 在最后一个 await 之后复核，保证复核和返回结果或写入订阅之间没有异步间隙。
    const current = () => {
      const task = authorize();
      ensureCurrent(task);
      return task;
    };
    return { current, origin, grantId, run, info, observedAt };
  }

  async get(authorize: () => Task, runUrl: string) {
    const { current, run, info } = await this.query(authorize, runUrl);
    current();
    return { ...info, status: run.status, conclusion: run.conclusion };
  }

  async create(authorize: () => Task, runUrl: string, timeoutMinutes: number) {
    const { current, origin, grantId, run, info, observedAt } = await this.query(authorize, runUrl);
    const task = current();
    const { agent, parent } = task;
    const key = [run.repository.id, run.id, run.run_attempt].join("/");
    const existing = this.db
      .prepare(
        `SELECT * FROM actions_watches WHERE ${scopeWhere}
      AND run_key=? AND grant_id=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(...scopeOf(task), key, grantId) as Row | undefined;
    if (existing && this.authorized(existing)) {
      const watch = read(existing);
      const expired = observedAt >= Date.parse(watch.deadline);
      if (
        watch.status === "watching" &&
        (expired || (run.status === "completed" && run.conclusion))
      ) {
        try {
          const finished = expired
            ? this.finish(existing, "timeout")
            : this.finish(this.observe(existing, observedAt, run.conclusion!), "observed");
          return { watch: finished, created: false };
        } catch (error) {
          this.retryAt.set(existing.id, this.now() + 5_000);
          throw error;
        } finally {
          this.reschedule();
        }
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
          id, room_id, scope, requester_id, agent_id, origin_id, request_id, via_ids, grant_id, run_key, data, observed_at, next_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          watch.id,
          ...scopeOf(task),
          parent.id,
          origin.request_id,
          origin.via_ids,
          grantId,
          key,
          data,
          conclusion ? observedAt : null,
          conclusion ? null : this.now() + POLL_MS,
        );
    });
    this.reschedule();
    return { created: true, watch };
  }

  // 回执和投递标记同事务提交。回滚时保留已确认的结果，重启后只补投本条回执。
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

  // 先于回执事务持久化结果。next_at 非空表示订阅仍有效，可在补投前撤回、撤权或取消。
  private observe(row: Row, at: number, conclusion?: string): Row {
    const watch = read(row);
    if (conclusion) {
      watch.status = "completed";
      watch.conclusion = conclusion;
    } else {
      watch.status = "unavailable";
    }
    const data = JSON.stringify(watch);
    const saved = this.db
      .prepare(
        "UPDATE actions_watches SET data=?, observed_at=? WHERE id=? AND next_at IS NOT NULL AND observed_at IS NULL",
      )
      .run(data, at, row.id);
    if (!saved.changes) throw new ToolInputError("这条跟踪已结束。");
    return { ...row, data, observed_at: at };
  }

  private finish(row: Row, status: "cancelled" | "timeout" | "observed") {
    const agent = this.pending(row);
    if (!agent) throw new ToolInputError("当前会话中没有你可操作的这条跟踪。");
    const watch = read(row);
    if (status !== "observed") {
      watch.status = status;
      delete watch.conclusion;
    }
    this.receipt(agent, row.scope, watch, () => {
      const updated = this.db
        .prepare(
          "UPDATE actions_watches SET data=?, observed_at=?, next_at=NULL WHERE id=? AND next_at IS NOT NULL",
        )
        .run(JSON.stringify(watch), status === "observed" ? row.observed_at : null, watch.id);
      if (!updated.changes) throw new ToolInputError("这条跟踪已结束。");
    });
    return watch;
  }

  /** 等 Server 取得监听端口再恢复，避免重启交接时两边一起查询。 */
  start(onError: (error: unknown) => void) {
    if (this.onError || this.stop.signal.aborted) return;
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
      const due =
        row.observed_at !== null ? now : Math.min(Date.parse(read(row).deadline), checkAt);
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
    const retry = (row: Row, error: unknown) => {
      errors.push(error);
      this.retryAt.set(row.id, this.now() + 5_000);
    };
    // 网络等待前后都复核。某个会话写回执失败，保留它重试，其他会话仍可用这次结果。
    const ready = (row: Pending, at = this.now()) => {
      try {
        if ((this.retryAt.get(row.id) ?? 0) > at || !this.pending(row)) return false;
        if (row.observed_at !== null) this.finish(row, "observed");
        else if (Date.parse(read(row).deadline) <= at) this.finish(row, "timeout");
        else return true;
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
        const { result, observedAt } = await this.check(read(due), due.grant_id!).response;
        if (this.stop.signal.aborted) return;
        // 同一轮里即使登记时间错开，也只查一次。只处理请求发出前已存在的订阅。
        const receipts: Row[] = [];
        for (const row of group) {
          if (!ready(row, observedAt)) continue;
          try {
            if (
              result.kind === "unavailable" ||
              (result.kind === "run" && result.run.repository.id !== read(row).repositoryId)
            ) {
              receipts.push(this.observe(row, observedAt));
            } else if (
              result.kind === "run" &&
              result.run.status === "completed" &&
              result.run.conclusion
            ) {
              receipts.push(this.observe(row, observedAt, result.run.conclusion));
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
        // 同一次响应共用确认时刻，先记下各订阅的结论，再分别投递。
        for (const row of receipts) {
          try {
            this.finish(row, "observed");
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

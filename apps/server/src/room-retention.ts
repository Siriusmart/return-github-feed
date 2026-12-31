import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import path from "node:path";
import {
  DEFAULT_ROOM_RETENTION,
  RETENTION_GRACE_DAYS,
  RETENTION_KEEP_RECENT,
  ROOM_ATTACHMENT_PRUNE_MAX_HOURS,
  ROOM_PRUNE_MAX_DAYS,
  sessionReadKey,
  serverText,
  zhText,
  type ChatMessage,
  type DataUsage,
  type Participant,
  type RoomAttachmentPreview,
  type RoomAttachmentPruneRequest,
  type RoomAttachmentPruneScope,
  type RoomPrunePreview,
  type RoomPruneResult,
  type RoomRetention,
  type RoomRetentionScope,
  type RoomStorage,
  type ServerText,
} from "@superhive/protocol";
import type { AttachmentStore } from "./attachment-store.js";
import {
  HiveError,
  type CompactResult,
  type HiveDatabase,
  type StoredRetention,
} from "./database.js";
import { userFsPromises } from "./user-fs.js";

/**
 * 房间的消息保留：按设置每天删掉旧消息，房主也可以手动删 N 天前的（先预览）。
 * 没改过设置的房间只留 30 天（DEFAULT_ROOM_RETENTION）；升级前就有的房间先在房间里说一声从哪天起删、
 * 怎么改成永久，说出去以后再缓 RETENTION_GRACE_DAYS 天（见 defaultHold、announceGrace）。
 * 存的设置读不懂（新版本存的）按永久，一条不删。
 *
 * 不删的（就算超过了期限）：
 * - 还没结束的调用（排队、执行中、停止中、等人回答、被拦下等人确认）、还在等子任务回执的调用：
 *   它们所在的整条对话（trace），包括触发消息、提问、中间的委派，任务做完、回答完再删；
 * - 还在走的定时任务（待执行、暂停、正在发出）登记时的那条对话：到点要引用它，周期任务靠它登记下一次；
 * - 还有东西指着的：没完成的待办的来源消息、白板上进行中和阻塞的条目登记时的那条；
 * - 还挂着的权限申请（只在内存里，由调用方给）；
 * - 最近 RETENTION_KEEP_RECENT 条（不管开没开过新话题），和当前话题的分隔线：Agent 下一轮的上下文不会被删空；
 * - 删除留下的那行房间提示（它自己挪到新删的地方）。
 *
 * 删的时候一起删：以这些消息为触发的调用、替房主转来的记录、附件记录（文件没人引用了就删）、
 * IM 那边对应它们的记录，全文索引由触发器删。用量账本不删。
 * 分批删（每批一个事务，批与批之间让出主线程），一次不会把库锁太久。
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** 自定义截止时间允许客户端与服务端时钟最多差 60 秒（如零点前后选「今天以前」时截断到当前时间） */
const CUSTOM_BEFORE_FUTURE_TOLERANCE_MS = 60_000;
const BATCH = 500;
/**
 * 删除一批占主线程多久：真实数据上 500 条一批最长卡 350 毫秒（大头是全文索引按三字切词删旧条目，
 * 长回复尤其慢），所以从 50 条起步，按上一批花的时间调，让每批大约这么久
 */
const BATCH_TARGET_MS = 30;
const FIRST_DELETE_BATCH = 50;
const MIN_DELETE_BATCH = 10;
const UNFINISHED = "('queued', 'running', 'cancelling', 'waiting_human')";

export type PruneRequest = {
  roomId: string;
  /** 这个时间之前的消息（ISO） */
  before: string;
  scope: RoomRetentionScope;
  /** 手动删的人（写进房间提示）；按保留设置自动删时不给 */
  by?: Participant;
  /** 按保留设置删：保留几天（写进房间提示） */
  days?: number;
  /**
   * 按保留设置自动删时，每批删之前问一次还要不要接着删：删到一半房主改成永久、改长了、换成只删群里的，就停下
   * （新设置由改设置那边按新的再跑一次）。手动删是房主当场点的，不给
   */
  keepGoing?: () => boolean;
};

export type PruneOutcome = RoomPrunePreview & {
  /** 删掉的消息的 seq（含被挪走的旧提示），客户端据此从已载入的消息里去掉 */
  removedSeqs: number[];
  /** 删掉的地方留的那行提示（新插的或原地改的）；一条都没删时没有 */
  notice?: ChatMessage;
  /** 删完房间里最早一条的 seq */
  firstSeq: number;
  /** 附件文件实际删掉了多少字节 */
  freedAttachmentBytes: number;
};

type Candidate = { seq: number; id: string; trace_id: string; created_at: string };

/**
 * 一次删除（或预览）开始时算一次、之后每批都用它：最近一段从哪条起（keepFrom 之前的才删）、
 * 当前话题的分隔线是哪条。删的过程中来了新消息，最近一段只会往后挪，用开始时的只会多留、不会多删
 */
type Window = { keepFrom: number; topicSeq: number; sessionTopics: Set<number> };

type Log = {
  info: (object: Record<string, unknown>, message: string) => void;
  warn: (object: Record<string, unknown>, message: string) => void;
};

/**
 * 一条提示里记的东西（存在消息元数据的 retention 里，不进 ChatMessage）：
 * by 是手动删的人（自动删的没有），同一个人、同样范围再删时条数接着加
 */
type NoticeMeta = { before: string; count: number; scope: RoomRetentionScope; by?: string };

export type RoomPrunerDeps = {
  database: HiveDatabase;
  attachments: AttachmentStore;
  /** 内存里还挂着、库里看不出来的（权限申请）：这些消息不删 */
  protectedMessageIds?: (roomId: string) => Iterable<string>;
  /** 删消息的同一个事务里：IM 那边对这些消息的记录一起删 */
  forgetMessages?: (ids: string[]) => void;
  /** 留提示用谁的名义：手动删的是操作的人；自动删时调用方挑房主。找不到就不留 */
  noticeSender: (roomId: string, by?: Participant) => Participant | undefined;
  /** 批与批之间让出主线程；测试里可以换掉 */
  pause?: () => Promise<void>;
  batchSize?: number;
  now?: () => number;
  /** 附件文件删不掉（被别的程序占着）时记一笔 */
  log?: Log;
};

export class RoomPruner {
  /** 同一时间只删一个房间（自动和手动排队），删除和整理空间不交叉 */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly busy = new Set<string>();

  constructor(private readonly deps: RoomPrunerDeps) {}

  private get db() {
    return this.deps.database.connection();
  }

  /** 这个房间有没有正在删 */
  pruning(roomId: string): boolean {
    return this.busy.has(roomId);
  }

  /** 手动删除整个子话题。检查和删除在同一个事务内，不能像按天清理那样跳过一部分再删。 */
  deleteSession(roomId: string, id: string, latestSeq: number): void {
    const { database } = this.deps;
    if (this.pruning(roomId))
      throw new HiveError("ROOM_PRUNE_BUSY", serverText("error.room.pruneBusy"));
    const remove = this.db.transaction(() => {
      if (id === "main" || !database.session(roomId, id))
        throw new HiveError("SESSION_NOT_FOUND", serverText("error.session.missing"));
      if (database.latestSeq(roomId, id) !== latestSeq)
        throw new HiveError("SESSION_CHANGED", serverText("error.session.changed"));
      const pending = this.db
        .prepare(
          `SELECT 1 FROM invocations WHERE room_id=? AND session_id=? AND
           (status IN ${UNFINISHED} OR continuation='pending'
            OR (resolved_at IS NULL AND (status IN ('blocked', 'timed_out')
              OR (status='failed' AND CASE WHEN json_valid(detail_text)
                 THEN json_extract(detail_text, '$.key')='bridge.upstreamFailed'
                 ELSE detail LIKE '上游模型服务出错%' END)))) LIMIT 1`,
        )
        .get(roomId, id);
      if (pending) throw new HiveError("SESSION_BUSY", serverText("error.session.busy"));
      const scheduled = this.db
        .prepare(
          `SELECT 1 FROM schedules s JOIN messages m ON m.id=s.origin_message_id
         WHERE s.room_id=? AND m.session_id=? AND s.status IN ('scheduled','paused','firing') LIMIT 1`,
        )
        .get(roomId, id);
      const ids = this.db
        .prepare("SELECT id FROM messages WHERE room_id=? AND session_id=?")
        .pluck()
        .all(roomId, id) as string[];
      const approvals = new Set(this.deps.protectedMessageIds?.(roomId));
      if (approvals.size && ids.some((messageId) => approvals.has(messageId)))
        throw new HiveError("SESSION_BUSY", serverText("error.session.busy"));
      const protectedIds = this.linkedIds(roomId);
      if (scheduled || ids.some((messageId) => protectedIds.has(messageId)))
        throw new HiveError("SESSION_LINKED", serverText("error.session.linked"));

      const blobs: string[] = [];
      // SQLite 一条语句可绑定的参数有限。其它子话题从这里开始时，只解除原消息链接。
      this.db
        .prepare(
          `UPDATE room_sessions SET source_message_id=NULL WHERE room_id=? AND source_message_id IN
         (SELECT id FROM messages WHERE room_id=? AND session_id=?)`,
        )
        .run(roomId, roomId, id);
      for (let i = 0; i < ids.length; i += BATCH) {
        const { files } = this.removeBatch(ids.slice(i, i + BATCH));
        blobs.push(...files.blobs);
      }
      this.db.prepare("DELETE FROM read_positions WHERE room_id=?").run(sessionReadKey(roomId, id));
      this.db.prepare("DELETE FROM room_sessions WHERE room_id=? AND id=?").run(roomId, id);
      if (this.deps.database.tableExists("managed_worktree_session_focus")) {
        this.db
          .prepare("DELETE FROM managed_worktree_session_focus WHERE room_id=? AND session_scope=?")
          .run(roomId, id);
      }
      return blobs;
    });
    // 提交成功后才回收没有其它消息引用的附件。
    this.removeFiles(remove.immediate());
  }

  private removeBatch(ids: string[]) {
    const files = this.deps.attachments.deleteForMessages(ids);
    this.deps.forgetMessages?.(ids);
    return { files, deleted: this.deps.database.deleteMessagesById(ids) };
  }

  /**
   * 预览：会删多少条、多少个附件、大约多大（只读，不改库）。和删除一样分批挑，批与批之间让出主线程，
   * 几十万条的房间也不会把 Server 卡住；每批数完就丢，不把所有 id 攒在内存里
   */
  async preview(request: PruneRequest): Promise<RoomPrunePreview> {
    let messages = 0;
    let skipped = 0;
    let textBytes = 0;
    let attachments = 0;
    let attachmentBytes = 0;
    const blobs = new Set<string>();
    const window = this.window(request.roomId);
    let after = 0;
    for (;;) {
      const batch = this.nextBatch(request, window, after);
      if (!batch) break;
      skipped += batch.skipped;
      after = batch.lastSeq;
      if (batch.rows.length) {
        const ids = batch.rows.map((row) => row.id);
        messages += ids.length;
        textBytes += this.textBytes(ids);
        const rows = this.db
          .prepare(
            `SELECT blob, size FROM attachments WHERE message_id IN (${ids.map(() => "?").join(", ")})`,
          )
          .all(...ids) as Array<{ blob: string; size: number }>;
        attachments += rows.length;
        for (const row of rows) {
          if (blobs.has(row.blob)) continue;
          blobs.add(row.blob);
          attachmentBytes += row.size;
        }
      }
      await (this.deps.pause ?? defaultPause)();
    }
    return { before: request.before, messages, attachments, attachmentBytes, textBytes, skipped };
  }

  /** 只清附件按发送时间算，包含子会话。保留未完任务等还在用的引用；不碰待发、撤回及别的房间。 */
  private attachmentPlan(
    roomId: string,
    scope: RoomAttachmentPruneScope,
    before: string,
    rolling?: { needed: number; keep?: ReadonlySet<string> },
  ) {
    if (!this.deps.database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    if (this.pruning(roomId))
      throw new HiveError("ROOM_PRUNE_BUSY", serverText("error.room.pruneBusy"));
    const traces = this.protectedTraces(roomId, "attachments");
    const protectedIds = this.protectedIds(roomId);
    const inclusive = "days" in scope && scope.days === 0;
    const rows = this.db
      .prepare(
        `SELECT m.id, m.seq, m.trace_id, a.id AS attachment, a.size
         FROM attachments a JOIN messages m ON m.id = a.message_id AND m.room_id = a.room_id
        WHERE a.room_id = ? AND a.revoked_at IS NULL AND m.deleted_at IS NULL
          AND m.created_at ${inclusive ? "<=" : "<"} ? AND json_valid(m.meta)
        ORDER BY m.created_at, m.seq, a.id`,
      )
      .iterate(roomId, before) as Iterable<{
      id: string;
      seq: number;
      trace_id: string;
      attachment: string;
      size: number;
    }>;
    const messages = new Map<string, number>();
    const revisionSeed =
      "days" in scope
        ? [roomId, scope.days, before]
        : "hours" in scope
          ? [roomId, "hours", scope.hours, before]
          : [roomId, "before", before];
    const revision = createHash("sha256").update(JSON.stringify(revisionSeed));
    let attachments = 0,
      attachmentBytes = 0,
      skipped = 0;
    for (const row of rows) {
      // 消息是最小回收单位。同一条的附件一起处理，够这次上传就停。
      if (rolling && attachmentBytes >= rolling.needed && !messages.has(row.id)) break;
      // 空文件本身腾不出空间。与有内容的附件同条的仍会随整条一起清。
      if (rolling && row.size === 0) continue;
      if (traces.has(row.trace_id) || protectedIds.has(row.id) || rolling?.keep?.has(row.id)) {
        skipped++;
        continue;
      }
      messages.set(row.id, row.seq);
      revision.update(JSON.stringify([row.id, row.attachment, row.size]));
      attachments++;
      attachmentBytes += row.size;
    }
    const base = {
      before,
      attachments,
      attachmentBytes,
      skipped,
      revision: revision.digest("hex"),
    };
    const preview: RoomAttachmentPreview =
      "days" in scope
        ? { days: scope.days, ...base }
        : "hours" in scope
          ? { hours: scope.hours, ...base }
          : base;
    return { messages, preview };
  }

  previewAttachments(
    roomId: string,
    input: number | RoomAttachmentPruneScope,
  ): RoomAttachmentPreview {
    const scope: RoomAttachmentPruneScope = typeof input === "number" ? { days: input } : input;
    const now = (this.deps.now ?? Date.now)();
    if ("days" in scope) {
      if (!Number.isInteger(scope.days) || scope.days < 0 || scope.days > ROOM_PRUNE_MAX_DAYS)
        throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
      const before = retentionCutoff(scope.days, now);
      return this.attachmentPlan(roomId, scope, before).preview;
    }
    if ("hours" in scope) {
      if (
        !Number.isInteger(scope.hours) ||
        scope.hours < 1 ||
        scope.hours > ROOM_ATTACHMENT_PRUNE_MAX_HOURS
      )
        throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
      const before = new Date(now - scope.hours * HOUR_MS).toISOString();
      return this.attachmentPlan(roomId, scope, before).preview;
    }
    const parsed = Date.parse(scope.before);
    if (!Number.isFinite(parsed) || parsed > now + CUSTOM_BEFORE_FUTURE_TOLERANCE_MS)
      throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
    const before = new Date(Math.min(parsed, now)).toISOString();
    return this.attachmentPlan(roomId, { before }, before).preview;
  }

  /** 在同一事务里核对预览并移除引用。额度立即释放，共享文件仍由 AttachmentStore.sweep 按引用回收。 */
  pruneAttachments(roomId: string, input: RoomAttachmentPruneRequest) {
    return this.db.transaction(() => {
      const now = (this.deps.now ?? Date.now)();
      const parsedBefore = Date.parse(input.before);
      if (!Number.isFinite(parsedBefore))
        throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
      let cutoffMs: number;
      if ("days" in input) {
        if (!Number.isInteger(input.days) || input.days < 0 || input.days > ROOM_PRUNE_MAX_DAYS)
          throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
        cutoffMs = Date.parse(retentionCutoff(input.days, now));
      } else if ("hours" in input) {
        if (
          !Number.isInteger(input.hours) ||
          input.hours < 1 ||
          input.hours > ROOM_ATTACHMENT_PRUNE_MAX_HOURS
        )
          throw new HiveError("ATTACHMENT_RANGE_INVALID", serverText("error.request.invalid"));
        cutoffMs = now - input.hours * HOUR_MS;
      } else {
        cutoffMs = now;
      }
      const before = new Date(Math.min(parsedBefore, cutoffMs)).toISOString();
      const scope: RoomAttachmentPruneScope =
        "days" in input
          ? { days: input.days }
          : "hours" in input
            ? { hours: input.hours }
            : { before };
      const { messages, preview } = this.attachmentPlan(roomId, scope, before);
      if (input.revision !== preview.revision || input.before !== before)
        throw new HiveError(
          "ATTACHMENT_PREVIEW_CHANGED",
          serverText("error.attachment.previewChanged"),
        );
      const result = this.clearAttachments(roomId, messages);
      // 即使清完仍超过八成，上一次提醒的按钮也不再生效。
      if (result.count)
        this.db.prepare("UPDATE rooms SET attachment_notice=NULL WHERE id=?").run(roomId);
      return result;
    })();
  }

  /** 只在附件落库事务里调用。能腾够才动，最近七天和本次转发的原件始终保留。 */
  rollAttachments(roomId: string, needed: number, keep?: ReadonlySet<string>) {
    if (!this.db.inTransaction || needed <= 0 || this.pruning(roomId)) return;
    const before = retentionCutoff(7, (this.deps.now ?? Date.now)());
    const { messages, preview } = this.attachmentPlan(roomId, { days: 7 }, before, {
      needed,
      ...(keep ? { keep } : {}),
    });
    if (preview.attachmentBytes < needed) return;
    return this.clearAttachments(roomId, messages);
  }

  private clearAttachments(roomId: string, messages: Map<string, number>) {
    const clear = this.db.prepare(
      `UPDATE messages SET meta = json_set(json_remove(meta, '$.attachments'), '$.attachmentsCleared', json('true'))
       WHERE room_id = ? AND id = ?`,
    );
    const count = this.deps.attachments.revokeForMessages(roomId, messages.keys());
    for (const id of messages.keys()) clear.run(roomId, id);
    return { seqs: [...messages.values()], count };
  }

  /** 删：排在前面的删完再开始；结果里带上要广播的 seq 和提示 */
  prune(request: PruneRequest): Promise<PruneOutcome> {
    const run = this.queue.then(() => this.run(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** 排在所有删除之后做（整理空间这类要等删完的事） */
  after<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(request: PruneRequest): Promise<PruneOutcome> {
    const { database } = this.deps;
    this.busy.add(request.roomId);
    try {
      const removedSeqs: number[] = [];
      let messages = 0;
      let skipped = 0;
      let textBytes = 0;
      let attachmentCount = 0;
      let attachmentBytes = 0;
      let freedAttachmentBytes = 0;
      let boundary: { seq: number; createdAt: string } | undefined;
      let after = 0;
      const remove = this.db.transaction((rows: Candidate[]) =>
        this.removeBatch(rows.map((row) => row.id)),
      );
      const fileRemovals: Array<Promise<void>> = [];
      let limit = this.deps.batchSize ?? FIRST_DELETE_BATCH;
      const window = this.window(request.roomId);
      for (;;) {
        // 删到一半设置改了（改成永久、改长了）：停下，不接着按旧设置删
        if (request.keepGoing && !request.keepGoing()) break;
        // 每批重新算一遍哪些不能删：删的这一会儿可能有新任务开始、提问被回答
        const started = performance.now();
        const batch = this.nextBatch(request, window, after, limit);
        if (!batch) break;
        skipped += batch.skipped;
        after = batch.lastSeq;
        if (batch.rows.length) {
          const { files, deleted } = remove(batch.rows);
          messages += deleted.messages;
          textBytes += deleted.textBytes;
          attachmentCount += files.rows;
          attachmentBytes += files.bytes;
          removedSeqs.push(...batch.rows.map((row) => row.seq));
          const last = batch.rows.at(-1)!;
          if (!boundary || last.seq > boundary.seq)
            boundary = { seq: last.seq, createdAt: last.created_at };
          // 事务已提交：没人引用的文件删掉
          freedAttachmentBytes += this.removeFiles(files.blobs, fileRemovals);
          // 按这一轮（挑、删、删文件）一共占了主线程多久调下一批的大小
          if (!this.deps.batchSize) {
            const elapsed = Math.max(1, performance.now() - started);
            // 每条多长差得很多（一句话和一大段回复），一批花的时间忽高忽低：往大调一次最多 1.5 倍
            limit = Math.min(
              BATCH,
              Math.round(limit * 1.5),
              Math.max(MIN_DELETE_BATCH, Math.round((limit * BATCH_TARGET_MS) / elapsed)),
            );
          }
        }
        await (this.deps.pause ?? defaultPause)();
      }
      // 删完的文件真从磁盘上没了再返回（腾出多少空间才算得准）
      await Promise.all(fileRemovals);
      const notice =
        messages && boundary
          ? this.placeNotice(request, messages, boundary, removedSeqs)
          : undefined;
      return {
        before: request.before,
        messages,
        attachments: attachmentCount,
        attachmentBytes,
        textBytes,
        skipped,
        removedSeqs,
        ...(notice ? { notice } : {}),
        firstSeq: database.firstSeq(request.roomId),
        freedAttachmentBytes,
      };
    } finally {
      this.busy.delete(request.roomId);
    }
  }

  /**
   * 按引用计数删文件（别的消息、别的房间还用着同一个文件就留着），返回删掉的字节数。
   * 文件先挪走、后台删，不占主线程。这时这批的事务已经提交：删不掉的（Windows 上被别的程序占着）
   * 不抛，记一笔，留给附件的定期清理（sweep）下次删，这批照常收尾（留提示、通知网页）
   */
  private removeFiles(blobs: string[], pending?: Array<Promise<void>>): number {
    if (!blobs.length) return 0;
    try {
      const { bytes, failed, done } = this.deps.attachments.moveOutUnreferencedFiles(blobs);
      pending?.push(done);
      if (failed.length)
        this.deps.log?.warn(
          { files: failed.length, codes: [...new Set(failed.map((item) => item.code))] },
          "attachment files left for sweep",
        );
      return bytes;
    } catch (error) {
      this.deps.log?.warn({ err: error, files: blobs.length }, "attachment files left for sweep");
      return 0;
    }
  }

  private textBytes(ids: string[]): number {
    if (!ids.length) return 0;
    const list = ids.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT COALESCE(SUM(length(CAST(content AS BLOB)) + COALESCE(length(CAST(meta AS BLOB)), 0)), 0)
           FROM messages WHERE id IN (${list})`,
      )
      .pluck()
      .get(...ids) as number;
  }

  /** 见 Window */
  private window(roomId: string): Window {
    return {
      keepFrom: this.keepFrom(roomId),
      topicSeq: this.deps.database.currentTopicSeq(roomId, "main"),
      // 每个子会话的新话题也必须保留，否则清理后有机会恢复旧上下文。
      sessionTopics: new Set(
        this.db
          .prepare(
            "SELECT MAX(seq) FROM messages WHERE room_id=? AND kind='topic' AND session_id IS NOT NULL GROUP BY session_id",
          )
          .pluck()
          .all(roomId) as number[],
      ),
    };
  }

  /**
   * 下一批能删的（seq 在 after 之后）：先按时间、范围、最近一段挑，再去掉还用得着的。
   * 没有更多了返回 undefined；skipped 是这一段里本来要删、因为还用得着留下的
   */
  private nextBatch(
    request: PruneRequest,
    { keepFrom, topicSeq, sessionTopics }: Window,
    after: number,
    limit = this.deps.batchSize ?? BATCH,
  ): { rows: Candidate[]; skipped: number; lastSeq: number } | undefined {
    const passive =
      request.scope === "passive"
        ? `AND meta IS NOT NULL AND instr(meta, '"passive":true') > 0 AND json_valid(meta)
           AND json_extract(meta, '$.via.passive') = 1`
        : "";
    const rows = this.db
      .prepare(
        `SELECT seq, id, trace_id, created_at FROM messages
          WHERE room_id = ? AND seq > ? AND seq < ? AND seq <> ? AND created_at < ?
            AND NOT (kind = 'notice' AND meta IS NOT NULL AND instr(meta, '"retention":') > 0)
            ${passive}
          ORDER BY seq LIMIT ?`,
      )
      .all(request.roomId, after, keepFrom, topicSeq, request.before, limit) as Candidate[];
    if (!rows.length) return undefined;
    const traces = this.protectedTraces(request.roomId, "messages");
    const ids = this.protectedIds(request.roomId);
    const kept = rows.filter(
      (row) => !sessionTopics.has(row.seq) && !traces.has(row.trace_id) && !ids.has(row.id),
    );
    return { rows: kept, skipped: rows.length - kept.length, lastSeq: rows.at(-1)!.seq };
  }

  /**
   * 从这个 seq 起都留着：房间里最近 RETENTION_KEEP_RECENT 条，不管开没开过新话题。
   * 不到这么多条时一条都不删（返回 0，没有 seq 比它小）
   */
  private keepFrom(roomId: string): number {
    const recent = this.db
      .prepare("SELECT seq FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?")
      .pluck()
      .get(roomId, RETENTION_KEEP_RECENT - 1) as number | undefined;
    return recent ?? 0;
  }

  /** 还有东西指着的单条消息，加上内存里挂着的权限申请 */
  private protectedIds(roomId: string): Set<string> {
    const ids = this.linkedIds(roomId);
    for (const id of this.deps.protectedMessageIds?.(roomId) ?? []) ids.add(id);
    return ids;
  }

  /**
   * 还有东西指着的单条消息：没完成的待办的来源消息、白板上进行中和阻塞的条目登记时的那条（跳过去要看得到）。
   */
  private linkedIds(roomId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT json_extract(data, '$.sourceMessageId') FROM room_todos
          WHERE room_id = ? AND json_valid(data) AND json_extract(data, '$.completed') IS NOT 1
            AND json_extract(data, '$.sourceMessageId') IS NOT NULL
         UNION
         SELECT message_id FROM whiteboard_entries
          WHERE room_id = ? AND slot IN ('in_progress', 'blocked') AND message_id IS NOT NULL`,
      )
      .pluck()
      .all(roomId, roomId) as string[];
    return new Set(rows);
  }

  /** 还没结束的调用、还在走的定时任务所在的对话（trace） */
  private protectedTraces(roomId: string, target: "messages" | "attachments"): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.trace_id FROM invocations i JOIN messages t ON t.id = i.message_id
          WHERE i.room_id = ? AND (i.status IN ${UNFINISHED} OR i.continuation = 'pending'
            -- 单独清附件时，结果未知的任务仍可能恢复。只有人工收起才作数，自动标记 superseded 仍要保护。
            OR (? AND i.status = 'timed_out' AND i.resolution_kind IS NOT 'dismissed')
            -- 被拦下等人确认的（访客派活等房主批准、Agent 来回对话等人放行）：人点「忽略」之前随时可能放行接着跑
            OR (i.status = 'blocked' AND i.resolved_at IS NULL))
         UNION
         SELECT t.trace_id FROM schedules s JOIN messages t ON t.id = s.origin_message_id
          WHERE s.room_id = ? AND s.status IN ('scheduled', 'paused', 'firing')`,
      )
      .pluck()
      .all(roomId, Number(target === "attachments"), roomId) as string[];
    return new Set(rows);
  }

  /**
   * 删掉的地方留一行提示，一个房间只留一行：以前留过的挪到这次删到的地方（seq 就用这次删掉的最后一条的，
   * 时间也用它的），条数在范围相同时累加；以前那行还在这次删到的地方之后时原地改。
   * 返回新的提示，以前那行被挪走时它的 seq 记进 removedSeqs
   */
  private placeNotice(
    request: PruneRequest,
    count: number,
    boundary: { seq: number; createdAt: string },
    removedSeqs: number[],
  ): ChatMessage | undefined {
    const { database } = this.deps;
    const sender = this.deps.noticeSender(request.roomId, request.by);
    if (!sender) return undefined;
    const previous = this.db
      .prepare(
        `SELECT seq, id, meta FROM messages
          WHERE room_id = ? AND kind = 'notice' AND meta IS NOT NULL AND instr(meta, '"retention":') > 0
          ORDER BY seq DESC`,
      )
      .all(request.roomId) as Array<{ seq: number; id: string; meta: string }>;
    const latest = previous[0];
    const before = latest ? noticeMetaOf(latest.meta) : undefined;
    // 上次也是同一个人（或都是按设置自动删）、同样范围删的：条数接着加，说的还是「这个日期之前删了多少」。
    // 不一样的不加，免得把自动删的算到手动删的人头上；以前那行照样挪走，一个房间只留一行
    const same = before && before.scope === request.scope && before.by === request.by?.username;
    const total = (same ? before.count : 0) + count;
    const text = noticeText(request, total, this.deps.now?.() ?? Date.now());
    const meta = JSON.stringify({
      text,
      retention: {
        before: request.before,
        count: total,
        scope: request.scope,
        ...(request.by ? { by: request.by.username } : {}),
      } satisfies NoticeMeta,
    });
    const content = zhText(text);
    return this.db.transaction(() => {
      if (latest && latest.seq > boundary.seq) {
        // 以前那行还在这次删到的地方之后（比如这次只删了更早的群消息）：原地改
        this.db
          .prepare("UPDATE messages SET content = ?, meta = ? WHERE id = ?")
          .run(content, meta, latest.id);
        for (const extra of previous.slice(1)) this.deleteNotice(extra, removedSeqs);
        return database.getMessage(latest.id);
      }
      for (const old of previous) this.deleteNotice(old, removedSeqs);
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO messages(seq, id, room_id, sender_id, sender_name, sender_type, content, mentions,
             reply_to_message_id, trace_id, parent_message_id, hop_count, client_message_id, created_at, kind, meta)
           VALUES(?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, NULL, 0, ?, ?, 'notice', ?)`,
        )
        .run(
          boundary.seq,
          id,
          request.roomId,
          sender.id,
          sender.username,
          sender.type,
          content,
          randomUUID(),
          `retention-${id}`,
          boundary.createdAt,
          meta,
        );
      return database.getMessage(id);
    })();
  }

  private deleteNotice(row: { seq: number; id: string }, removedSeqs: number[]): void {
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(row.id);
    removedSeqs.push(row.seq);
  }
}

function noticeMetaOf(raw: string): NoticeMeta | undefined {
  try {
    const parsed = JSON.parse(raw) as { retention?: Partial<NoticeMeta> };
    const value = parsed.retention;
    if (
      !value ||
      typeof value.count !== "number" ||
      (value.scope !== "passive" && value.scope !== "all")
    )
      return undefined;
    return {
      before: String(value.before ?? ""),
      count: value.count,
      scope: value.scope,
      ...(typeof value.by === "string" ? { by: value.by } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 「12月5日」「Dec 5」；不是今年的带上年份。按 Server 所在电脑的时区（本机 Hive 就是用的人的时区） */
export function dateText(iso: string, now: number): ServerText {
  const date = new Date(iso);
  const month = serverText(`date.month.${date.getMonth() + 1}` as "date.month.1");
  if (date.getFullYear() === new Date(now).getFullYear())
    return serverText("date.monthDay", { month, day: date.getDate() });
  return serverText("date.yearMonthDay", { year: date.getFullYear(), month, day: date.getDate() });
}

function noticeText(request: PruneRequest, count: number, now: number): ServerText {
  const date = dateText(request.before, now);
  const passive = request.scope === "passive";
  if (request.by)
    return serverText(passive ? "notice.retention.manualPassive" : "notice.retention.manual", {
      name: request.by.username,
      date,
      count,
    });
  return serverText(passive ? "notice.retention.autoPassive" : "notice.retention.auto", {
    days: request.days ?? 0,
    date,
    count,
  });
}

function defaultPause(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 读不懂的设置按永久处理 */
const KEEP_ALL: RoomRetention = { days: null, scope: "all" };

/**
 * 房间现在按什么保留：手动设过的照设的，没设过的按默认值（绑没绑飞书群都一样）；
 * 存了但读不懂的（unrecognized）按永久，一条不删
 */
export function effectiveRetention(stored: StoredRetention): {
  retention: RoomRetention;
  custom: boolean;
  unrecognized: boolean;
  defaultRetention: RoomRetention;
} {
  const unrecognized = stored === "unrecognized";
  return {
    retention: unrecognized ? KEEP_ALL : (stored ?? DEFAULT_ROOM_RETENTION),
    custom: stored !== undefined,
    unrecognized,
    defaultRetention: DEFAULT_ROOM_RETENTION,
  };
}

/**
 * 设置从 previous 改成 current 以后，按 previous 删的还能不能接着删：current 也要删这些才行
 * （一样或更短、范围一样或更大）。改成永久、改长了、改成只删群里的都停
 */
function stillCovers(previous: RoomRetention, current: RoomRetention): boolean {
  if (previous.days === null || current.days === null) return false;
  if (current.days > previous.days) return false;
  return current.scope === previous.scope || current.scope === "all";
}

/** 保留 days 天：这个时间之前的删 */
export function retentionCutoff(days: number, now: number): string {
  return new Date(now - days * DAY_MS).toISOString();
}

export type RoomRetentionServiceDeps = {
  pruner: RoomPruner;
  database: HiveDatabase;
  attachments: AttachmentStore;
  /** 房间绑没绑飞书等 IM 群（决定要不要显示「只删群里同步来的」） */
  groupRoom: (roomId: string) => boolean;
  /**
   * 在房间里发一行提示（kind=notice，不派活、不算未读、不取消归档）：升级前就有的房间说一声从哪天起只留 30 天。
   * 发不出去（房间里没有能代表房主说话的人：只有 Agent 和飞书访客）返回 false，这时按默认值一条不删
   */
  postNotice?: (roomId: string, text: ServerText) => boolean;
  /** 删掉用不着的老推送记录（见 ImStore.pruneDeliveries），一次最多 limit 条 */
  pruneDeliveries?: (before: string, limit: number) => number;
  /** 删完一个房间：通知正在看它的网页 */
  onPruned: (roomId: string, outcome: PruneOutcome) => void;
  log: Log;
  now?: () => number;
  pause?: () => Promise<void>;
};

/** 老推送记录留多久：比用到它们的最长窗口（7 天）多留出余量，见 ImStore.pruneDeliveries */
export const DELIVERY_KEEP_DAYS = 30;
/** 每次还给磁盘多少空闲页（4 KB 一页，约 4 MB；真实数据上 2048 页一次要 50 毫秒） */
const RELEASE_PAGES = 1024;
const LAST_RUNS_KEY = "retention-runs";

/**
 * 消息保留的整套流程：每天（和启动后不久）按各房间的设置删旧消息，顺手删老推送记录，
 * 最后把空出来的空间还给磁盘；手动删除走同一条队列。房间设置里的占用、数据目录用量也从这里出
 */
export class RoomRetentionService {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: RoomRetentionServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private pause(): Promise<void> {
    return (this.deps.pause ?? defaultPause)();
  }

  /** 启动后 delayMs 跑第一次，之后每 intervalMs 跑一次；定时器不拖住进程退出 */
  start(delayMs: number, intervalMs: number): void {
    this.stop();
    this.announceGrace();
    const tick = () => {
      void this.runDaily().catch((error: unknown) =>
        this.deps.log.warn({ err: error }, "room retention failed"),
      );
    };
    this.timer = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, intervalMs);
      this.timer.unref();
    }, delayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 房间现在按什么保留 */
  retentionOf(roomId: string) {
    return effectiveRetention(this.deps.database.roomRetention(roomId));
  }

  /**
   * 升级前就有的房间按默认值走时还不能删：房间里还没发出过那行提示（notice），或者提示里说的那天还没到（until）。
   * 房主改过设置（永久或别的天数）就按房主选的来，不再缓；新建的房间没有缓冲
   */
  defaultHold(roomId: string): { kind: "notice" } | { kind: "until"; from: string } | undefined {
    if (this.deps.database.roomRetention(roomId) !== undefined) return undefined;
    const grace = this.deps.database.retentionGrace(roomId);
    if (!grace) return undefined;
    if (!grace.noticed) return { kind: "notice" };
    return Date.parse(grace.from) > this.now() ? { kind: "until", from: grace.from } : undefined;
  }

  /**
   * 升级前就有的房间各说一声「从哪天起只留 30 天、怎么改成永久」，每个房间只说一次（重启不再说）。
   * 归档的房间也说（不取消归档；提示不算未读，房间列表按建房时间排，不会被顶上来）：
   * 归档是「收起来」不是「不要了」，哪天点开要看得到为什么旧消息没了。
   * 真发出去了才算说过：发不出去（房间里只有 Agent 和飞书访客）的留着下次（启动、每天删之前）再试，
   * 这之前按默认值一条不删。晚发出去的从发出那天起再缓 RETENTION_GRACE_DAYS 天，不会一发就删。
   * 已经改过设置的不用说
   */
  announceGrace(): void {
    const { database } = this.deps;
    for (const due of database.retentionNoticesDue()) {
      try {
        if (database.roomRetention(due.roomId) !== undefined || !DEFAULT_ROOM_RETENTION.days) {
          database.markRetentionNoticed(due.roomId, due.from);
          continue;
        }
        const earliest = this.now() + RETENTION_GRACE_DAYS * DAY_MS;
        const from = Date.parse(due.from) >= earliest ? due.from : new Date(earliest).toISOString();
        const text = serverText("notice.retention.grace", {
          date: dateText(from, this.now()),
          days: DEFAULT_ROOM_RETENTION.days,
        });
        if (this.deps.postNotice?.(due.roomId, text))
          database.markRetentionNoticed(due.roomId, from);
      } catch (error) {
        this.deps.log.warn({ err: error, roomId: due.roomId }, "retention notice failed");
      }
    }
  }

  /** 房间设置里「消息保留」那一块要显示的 */
  storage(roomId: string): RoomStorage {
    const db = this.deps.database.connection();
    const { retention, custom, unrecognized, defaultRetention } = this.retentionOf(roomId);
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS messages,
                COALESCE(SUM(CASE WHEN meta IS NOT NULL AND instr(meta, '"passive":true') > 0 AND json_valid(meta)
                  AND json_extract(meta, '$.via.passive') = 1 THEN 1 END), 0) AS passive,
                COALESCE(SUM(length(CAST(content AS BLOB)) + COALESCE(length(CAST(meta AS BLOB)), 0)), 0) AS bytes,
                MIN(created_at) AS oldest
           FROM messages WHERE room_id = ?`,
      )
      .get(roomId) as { messages: number; passive: number; bytes: number; oldest: string | null };
    const files = this.deps.attachments.roomStats(roomId);
    const lastRun = this.lastRuns()[roomId];
    const hold = this.defaultHold(roomId);
    return {
      roomId,
      retention,
      custom,
      defaultRetention,
      groupSync: this.deps.groupRoom(roomId) || counts.passive > 0,
      messages: counts.messages,
      passiveMessages: counts.passive,
      textBytes: counts.bytes,
      attachments: files.count,
      attachmentBytes: files.bytes,
      attachmentQuotaBytes: this.deps.attachments.roomQuota(roomId),
      defaultAttachmentQuotaBytes: this.deps.attachments.roomQuotaBytes,
      attachmentRolling: this.deps.attachments.rollingEnabled(roomId),
      ...(counts.oldest ? { oldestAt: new Date(counts.oldest).toISOString() } : {}),
      ...(lastRun ? { lastRun } : {}),
      ...(hold?.kind === "until" ? { startsAt: new Date(hold.from).toISOString() } : {}),
      ...(unrecognized
        ? { hold: "unrecognized" as const }
        : hold?.kind === "notice"
          ? { hold: "notice" as const }
          : {}),
    };
  }

  /** 改保留设置（null 回到默认）；改短了的不用等到明天，马上按新设置删一次 */
  setRetention(roomId: string, retention: RoomRetention | null): RoomStorage {
    this.deps.database.setRoomRetention(roomId, retention);
    void this.runRoom(roomId)
      .then((deleted) => (deleted ? this.releaseSpace() : 0))
      .catch((error: unknown) =>
        this.deps.log.warn({ err: error, roomId }, "room retention failed"),
      );
    return this.storage(roomId);
  }

  /** 手动删除前的预览 */
  preview(request: PruneRequest): Promise<RoomPrunePreview> {
    return this.deps.pruner.preview(request);
  }

  /** 手动删除：删完通知网页、把空间还给磁盘，返回删了多少、一共腾出多少 */
  async prune(request: PruneRequest): Promise<RoomPruneResult> {
    const databaseBefore = this.deps.database.fileBytes();
    const outcome = await this.deps.pruner.prune(request);
    if (outcome.messages || outcome.removedSeqs.length) this.deps.onPruned(request.roomId, outcome);
    if (outcome.messages) await this.releaseSpace();
    const shrunk = Math.max(0, databaseBefore - this.deps.database.fileBytes());
    return {
      before: outcome.before,
      messages: outcome.messages,
      attachments: outcome.attachments,
      attachmentBytes: outcome.attachmentBytes,
      textBytes: outcome.textBytes,
      skipped: outcome.skipped,
      freedBytes: shrunk + outcome.freedAttachmentBytes,
    };
  }

  /**
   * 按保留设置删这一个房间（永久保留的、设置读不懂的、升级前就有还在缓冲期里的不动），返回删了几条。
   * 删的过程中每批都重新看一眼设置，改成永久、改长了就停（见 stillCovers）
   */
  async runRoom(roomId: string): Promise<number> {
    const { retention, unrecognized } = this.retentionOf(roomId);
    if (unrecognized) {
      this.deps.log.warn({ roomId }, "room retention setting unrecognized, keeping all messages");
      return 0;
    }
    const days = retention.days;
    if (days === null || this.defaultHold(roomId)) return 0;
    const outcome = await this.deps.pruner.prune({
      roomId,
      before: retentionCutoff(days, this.now()),
      scope: retention.scope,
      days,
      keepGoing: () => {
        const current = this.retentionOf(roomId);
        return (
          !current.unrecognized &&
          !this.defaultHold(roomId) &&
          stillCovers(retention, current.retention)
        );
      },
    });
    if (outcome.messages || outcome.removedSeqs.length) this.deps.onPruned(roomId, outcome);
    if (outcome.messages) this.recordRun(roomId, outcome.messages);
    return outcome.messages;
  }

  /** 每天一次：各房间按设置删、删老推送记录、空间还给磁盘。上一次还没跑完就不重复开 */
  runDaily(): Promise<void> {
    this.running ??= this.daily().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async daily(): Promise<void> {
    const started = this.now();
    // 上次没发出去的清理提示（房间里那时没有能代表房主说话的人）再试一次
    this.announceGrace();
    let messages = 0;
    for (const room of this.deps.database.listRooms(true)) {
      try {
        messages += await this.runRoom(room.id);
      } catch (error) {
        this.deps.log.warn({ err: error, roomId: room.id }, "room retention failed");
      }
    }
    let deliveries = 0;
    if (this.deps.pruneDeliveries) {
      const before = retentionCutoff(DELIVERY_KEEP_DAYS, this.now());
      for (;;) {
        const removed = await this.deps.pruner.after(async () =>
          this.deps.pruneDeliveries!(before, 1000),
        );
        deliveries += removed;
        if (removed < 1000) break;
        await this.pause();
      }
    }
    const released = messages || deliveries ? await this.releaseSpace() : 0;
    if (messages || deliveries)
      this.deps.log.info(
        { messages, deliveries, releasedBytes: released, ms: this.now() - started },
        "room retention done",
      );
  }

  /**
   * 删掉的数据留下的空闲页还给磁盘：每次还一小段，段与段之间让出主线程；最后做一次检查点，
   * 把 -wal 文件也截回去。排在删除后面做，不和删除交叉。返回数据库文件小了多少
   */
  releaseSpace(): Promise<number> {
    const { database } = this.deps;
    return this.deps.pruner.after(async () => {
      const before = database.fileBytes();
      try {
        while (database.releaseFreePages(RELEASE_PAGES) > 0) await this.pause();
        database.checkpoint();
      } catch (error) {
        this.deps.log.warn({ err: error }, "release free pages failed");
      }
      return Math.max(0, before - database.fileBytes());
    });
  }

  /**
   * 房主点「整理数据库」（老库启动时太大、磁盘不够、上次失败过就没自动整理）：排在删除后面做，
   * 整理期间库被锁住、Hive 暂停响应几秒。空余磁盘不够直接拒绝；失败抛出，原因记在库里（界面上看得到）
   */
  compact(): Promise<CompactResult | undefined> {
    const { database } = this.deps;
    return this.deps.pruner.after(async () => {
      const plan = database.compactPlan();
      if (!plan) return undefined;
      if (plan.availableBytes !== undefined && plan.availableBytes < plan.requiredBytes)
        throw new HiveError("STORAGE_COMPACT_SPACE", serverText("error.storage.compactSpace"));
      try {
        const result = database.compact();
        this.deps.log.info(result, "database compacted");
        return result;
      } catch (error) {
        this.deps.log.warn({ err: error }, "database compaction failed");
        throw new HiveError(
          "STORAGE_COMPACT_FAILED",
          serverText("error.storage.compactFailed", {
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    });
  }

  private lastRuns(): Record<string, { at: string; messages: number }> {
    try {
      const raw = this.deps.database.getSetting(LAST_RUNS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, { at: string; messages: number }>)
        : {};
    } catch {
      return {};
    }
  }

  private recordRun(roomId: string, messages: number): void {
    const runs = this.lastRuns();
    runs[roomId] = { at: new Date(this.now()).toISOString(), messages };
    this.deps.database.setSetting(LAST_RUNS_KEY, JSON.stringify(runs));
  }

  /** 数据目录里各部分多大（设置 →「这台电脑」）：数据库、附件、Agent 日志、其他 */
  async dataUsage(dir: string, databasePath: string): Promise<DataUsage> {
    const { database, attachments } = this.deps;
    const databaseFiles = new Set(
      ["", "-wal", "-shm"].map((suffix) => path.resolve(databasePath + suffix)),
    );
    const root = path.resolve(dir);
    const inside = (child: string) => {
      const relative = path.relative(root, child);
      return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
    };
    let databaseBytes = 0;
    let databaseInside = 0;
    for (const file of databaseFiles) {
      const size = await fileSize(file);
      databaseBytes += size;
      if (inside(file)) databaseInside += size;
    }
    const attachmentsDir = path.resolve(attachments.directory);
    const logsDir = path.resolve(root, "agent-logs");
    const files = await directorySize(attachmentsDir);
    const logs = await directorySize(logsDir);
    const all = await directorySize(root);
    // 数据目录里除了数据库、附件、日志以外的（上传的文件、Agent 设置、模型列表缓存……）
    const other = Math.max(
      0,
      all.bytes -
        databaseInside -
        (inside(attachmentsDir) ? files.bytes : 0) -
        (inside(logsDir) ? logs.bytes : 0),
    );
    const sizes = attachments.roomsUsage();
    const counts = new Map(
      (
        database
          .connection()
          .prepare("SELECT room_id, COUNT(*) AS count FROM messages GROUP BY room_id")
          .all() as Array<{ room_id: string; count: number }>
      ).map((row) => [row.room_id, row.count]),
    );
    const rooms = database
      .listRooms(true)
      .map((room) => ({
        id: room.id,
        name: room.name,
        messages: counts.get(room.id) ?? 0,
        attachmentBytes: sizes.get(room.id) ?? 0,
      }))
      .filter((room) => room.messages || room.attachmentBytes)
      .sort((a, b) => b.attachmentBytes - a.attachmentBytes || b.messages - a.messages);
    const compact = database.compactPlan();
    return {
      dir: root,
      database: {
        bytes: databaseBytes,
        freeBytes: database.freeBytes(),
        ...(compact ? { compact } : {}),
      },
      attachments: { bytes: files.bytes, files: files.files },
      logs: { bytes: logs.bytes },
      other: { bytes: other },
      total: databaseBytes + files.bytes + logs.bytes + other,
      rooms,
    };
  }
}

async function fileSize(file: string): Promise<number> {
  try {
    return (await userFsPromises.stat(file)).size;
  } catch {
    return 0;
  }
}

/** 目录里所有文件加起来多大（不跟符号链接），读不到的跳过 */
async function directorySize(dir: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = await userFsPromises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) {
        bytes += await fileSize(full);
        files += 1;
      }
    }
  }
  return { bytes, files };
}

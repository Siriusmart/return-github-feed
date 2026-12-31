import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RETENTION_KEEP_RECENT,
  renderServerText,
  type ChatMessage,
  type Participant,
  type RoomRetention,
} from "@superhive/protocol";
import { AttachmentStore } from "./attachment-store.js";
import { AttachmentSpace } from "./attachment-space.js";
import { HiveDatabase } from "./database.js";
import { ImStore } from "./im/im-store.js";
import { SecretBox } from "./im/secret-box.js";
import {
  dateText,
  RoomPruner,
  RoomRetentionService,
  retentionCutoff,
  type PruneOutcome,
} from "./room-retention.js";

const DAY = 24 * 60 * 60_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(
  options: {
    batchSize?: number;
    protectedIds?: string[];
    /** 用这个库（升级前的老库），不新建内存库 */
    database?: HiveDatabase;
    now?: () => number;
    /** 删除器批与批之间让出主线程时调（测试在这时改设置） */
    pause?: () => Promise<void>;
  } = {},
) {
  const database = options.database ?? new HiveDatabase(":memory:");
  const dir = mkdtempSync(path.join(tmpdir(), "hive-retention-"));
  cleanups.push(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const attachments = new AttachmentStore(database.connection(), {
    dir,
    roomQuotaBytes: 1024 * 1024,
  });
  const im = new ImStore(database.connection(), SecretBox.open(undefined));
  database.ensureRoom("lab", "rd");
  const rd = database.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
  const helper = database.upsertParticipant({ roomId: "lab", username: "helper", type: "agent" });
  const pruned: PruneOutcome[] = [];
  const logs: string[] = [];
  const log = {
    info: (_o: object, m: string) => logs.push(m),
    warn: (_o: object, m: string) => logs.push(m),
  };
  let noticeSender: Participant | undefined = rd;
  const pruner = new RoomPruner({
    database,
    attachments,
    protectedMessageIds: () => options.protectedIds ?? [],
    forgetMessages: (ids) => im.forgetMessages(ids),
    noticeSender: (_roomId, by) => by ?? noticeSender,
    pause: options.pause ?? (async () => undefined),
    batchSize: options.batchSize ?? 7,
    ...(options.now ? { now: options.now } : {}),
    log,
  });
  const notices: Array<{ roomId: string; text: string }> = [];
  /** 房间里有没有能代表房主说话的人：没有时提示发不出去 */
  let canPost: (roomId: string) => boolean = () => true;
  const service = new RoomRetentionService({
    pruner,
    database,
    attachments,
    groupRoom: () => false,
    postNotice: (roomId, text) => {
      if (!canPost(roomId)) return false;
      notices.push({ roomId, text: renderServerText(text, "zh-CN") ?? "" });
      return true;
    },
    pruneDeliveries: (before, limit) => im.pruneDeliveries(before, limit),
    onPruned: (_roomId, outcome) => pruned.push(outcome),
    log,
    pause: async () => undefined,
    ...(options.now ? { now: options.now } : {}),
  });
  let counter = 0;
  const db = database.connection();
  const age = (id: string, daysAgo: number) =>
    db
      .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - daysAgo * DAY).toISOString(), id);
  const say = (
    who: Participant,
    content: string,
    extra: {
      daysAgo?: number;
      passive?: boolean;
      parent?: ChatMessage;
      onInsert?: (id: string) => void;
    } = {},
  ): ChatMessage => {
    const { message } = database.createMessage(who, {
      content,
      clientMessageId: `m-${counter++}`,
      ...(extra.passive ? { via: { channel: "feishu" as const, passive: true } } : {}),
      ...(extra.parent ? { parentMessageId: extra.parent.id } : {}),
      ...(extra.onInsert ? { onInsert: extra.onInsert } : {}),
    });
    if (extra.daysAgo) age(message.id, extra.daysAgo);
    return database.getMessage(message.id)!;
  };
  /** 最近一段要留的：凑够 RETENTION_KEEP_RECENT 条新消息 */
  const recent = () => {
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1) say(rd, `新消息 ${index}`);
  };
  const upload = async (content: string) =>
    attachments.save({
      roomId: "lab",
      uploader: "rd",
      name: "a.txt",
      stream: Readable.from(Buffer.from(content)),
      truncated: () => false,
    });
  const ids = (roomId = "lab") =>
    db
      .prepare("SELECT id FROM messages WHERE room_id = ? ORDER BY seq")
      .pluck()
      .all(roomId) as string[];
  return {
    database,
    db,
    attachments,
    im,
    pruner,
    service,
    pruned,
    notices,
    logs,
    rd,
    helper,
    say,
    age,
    recent,
    upload,
    ids,
    setSender: (p?: Participant) => (noticeSender = p),
    setCanPost: (check: (roomId: string) => boolean) => (canPost = check),
  };
}

describe("单独删除子话题", () => {
  it("清理调用、已读、索引和独占附件，保留共用文件、原消息和从这里继续的子话题", async () => {
    const t = setup();
    const source = t.say(t.rd, "主对话");
    const a = t.database.createSession("lab", "同名", source.id);
    const shared = await t.upload("共享文件");
    const own = await t.upload("独占文件");
    const { message } = t.database.createMessage(t.rd, {
      content: "猕猴桃",
      clientMessageId: "target",
      sessionId: a,
      onInsert: (id) => t.attachments.bind([shared.id, own.id], id),
    });
    const run = t.database.createInvocation({
      message,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(run.id, { status: "completed" });
    const b = t.database.createSession("lab", "同名", message.id);
    const again = await t.upload("共享文件");
    const sibling = t.database.createMessage(t.rd, {
      content: "继续讨论",
      clientMessageId: "sibling",
      sessionId: b,
      onInsert: (id) => t.attachments.bind([again.id], id),
    }).message;
    t.database.createInvocation({ message: sibling, agent: t.helper, status: "queued" });
    const sharedPath = t.attachments.get(shared.id)!.filePath;
    const ownPath = t.attachments.get(own.id)!.filePath;
    t.database.setInboxCursor(t.helper.id, message.seq, a);
    t.database.setInboxCursor(t.helper.id, sibling.seq, b);
    const kept = { lab: source.seq, ["lab/" + b]: sibling.seq };
    t.database.advanceReadPositions("rd", { ...kept, ["lab/" + a]: message.seq }, source.createdAt);
    expect(() => t.pruner.deleteSession("general", a, message.seq)).toThrow();
    expect(() => t.pruner.deleteSession("lab", "main", source.seq)).toThrow();
    t.pruner.deleteSession("lab", a, message.seq);
    expect(t.ids()).toEqual([source.id, sibling.id]);
    expect(t.database.sessions("lab")).toMatchObject([{ id: "main" }, { id: b }]);
    expect(t.database.sessions("lab")[1]).not.toHaveProperty("source");
    expect(t.database.getInvocation(run.id)).toBeUndefined();
    expect(t.database.readPositions("rd")).toEqual(kept);
    expect(t.database.getInboxCursor(t.helper.id, a)).toBeUndefined();
    expect(t.database.getInboxCursor(t.helper.id, b)).toBe(sibling.seq);
    expect(
      t.db
        .prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH '猕猴桃'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(t.attachments.get(shared.id)).toBeUndefined();
    expect(t.attachments.get(again.id)).toBeDefined();
    expect(existsSync(sharedPath)).toBe(true);
    expect(existsSync(ownPath)).toBe(false);
  });

  it("未完成调用、待回执、关联事项和权限申请都拦截，处理后才可删除", () => {
    const approvals: string[] = [];
    const { database, pruner, rd, helper, db } = setup({ protectedIds: approvals });
    const id = database.createSession("lab", "联调");
    const { message } = database.createMessage(rd, {
      content: "test",
      clientMessageId: "test",
      sessionId: id,
    });
    const remove = () => pruner.deleteSession("lab", id, message.seq);
    const run = database.createInvocation({ message, agent: helper, status: "queued" }).invocation;
    for (const status of [
      "queued",
      "running",
      "cancelling",
      "waiting_human",
      "blocked",
      "timed_out",
    ] as const) {
      database.updateInvocation(run.id, { status });
      expect(remove).toThrow(/未完成/);
    }
    database.updateInvocation(run.id, { status: "failed", detail: "上游模型服务出错，等待确认" });
    expect(remove).toThrow(/未完成/);
    database.updateInvocation(run.id, { status: "completed", continuation: "pending" });
    expect(remove).toThrow(/未完成/);
    database.claimContinuation(run.id, "delivered");
    approvals.push(message.id);
    expect(remove).toThrow(/申请/);
    approvals.pop();
    const todo = database.addTodo(rd, {
      title: "检查",
      notes: "",
      assigneeId: null,
      sourceMessageId: message.id,
    });
    expect(remove).toThrow(/待办/);
    database.updateTodo("lab", todo.id, { completed: true });
    const board = (slot: "in_progress" | "ready") =>
      database.upsertWhiteboardEntry(helper, {
        key: "check",
        slot,
        summary: "检查",
        source: { id: message.id, seq: message.seq },
      });
    board("in_progress");
    expect(remove).toThrow(/白板/);
    board("ready");
    database.createSchedule({
      roomId: "lab",
      agent: helper,
      requester: rd,
      origin: message,
      clientId: "s1",
      task: "提醒",
      runAt: new Date(Date.now() + DAY).toISOString(),
      timeZone: "Asia/Shanghai",
    });
    expect(remove).toThrow(/定时任务/);
    db.prepare("UPDATE schedules SET status='cancelled'").run();
    expect(database.getMessage(message.id)).toBeDefined();
    remove();
    expect(database.sessions("lab")).toEqual([]);
    expect(database.listWhiteboard("lab")).toHaveLength(1);
  });

  it("跨批删除失败时完整回滚，空话题也可独立删除", () => {
    const { database, pruner, rd, db, ids } = setup();
    const id = database.createSession("lab", "讨论");
    const empty = database.createSession("lab", "空话题");
    pruner.deleteSession("lab", empty, 0);
    for (let i = 0; i < 510; i++)
      database.createMessage(rd, { content: "test", clientMessageId: String(i), sessionId: id });
    const remove = () => pruner.deleteSession("lab", id, 510);
    db.exec(
      "CREATE TRIGGER fail_remove BEFORE DELETE ON room_sessions BEGIN SELECT RAISE(ABORT, 'rollback'); END",
    );
    expect(remove).toThrow("rollback");
    expect(ids()).toHaveLength(510);
    db.exec("DROP TRIGGER fail_remove");
    remove();
    expect(ids()).toHaveLength(0);
  });
});

describe("按保留设置删旧消息", () => {
  it("删超过期限的，连同全文索引、调用、IM 记录；最近一段和当前话题留着；用量账本不删", async () => {
    const t = setup();
    const old = Array.from({ length: 20 }, (_, index) =>
      t.say(t.rd, `旧消息 猕猴桃 ${index}`, { daysAgo: 40 }),
    );
    // 一条做完的任务：触发消息、回复一起删，调用记录也删
    const trigger = t.say(t.rd, "@helper 旧任务 猕猴桃", { daysAgo: 40 });
    const invocation = t.database.createInvocation({
      message: trigger,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(invocation.id, { status: "completed" });
    t.say(t.helper, "做完了 猕猴桃", { parent: trigger, daysAgo: 40 });
    t.db
      .prepare(
        `INSERT INTO agent_usage(turn_key, invocation_id, room_id, message_id, agent_id, agent_name, usage, created_at)
         VALUES('turn-1', ?, 'lab', ?, ?, 'helper', '{}', ?)`,
      )
      .run(invocation.id, trigger.id, t.helper.id, new Date().toISOString());
    t.db
      .prepare(
        "INSERT INTO im_links(message_id, connection_id, chat_id, direction, created_at) VALUES(?, 'c1', 'chat', 'in', ?)",
      )
      .run(old[0]!.id, new Date().toISOString());
    const younger = t.say(t.rd, "29 天前 猕猴桃", { daysAgo: 29 });
    t.recent();

    const fts = () =>
      t.db
        .prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH '猕猴桃'")
        .pluck()
        .get() as number;
    expect(fts()).toBe(23);
    const preview = await t.service.preview({
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all",
    });
    expect(preview).toMatchObject({ messages: 22, attachments: 0, skipped: 0 });

    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();

    const left = t.ids();
    expect(left).not.toContain(old[0]!.id);
    expect(left).not.toContain(trigger.id);
    expect(left).toContain(younger.id);
    // 22 条旧的没了，留下 29 天前那条、最近 100 条和一行提示
    expect(left).toHaveLength(1 + RETENTION_KEEP_RECENT + 1);
    expect(fts()).toBe(1);
    expect(t.database.getInvocation(invocation.id)).toBeUndefined();
    expect(t.db.prepare("SELECT COUNT(*) FROM agent_usage").pluck().get()).toBe(1);
    expect(t.db.prepare("SELECT COUNT(*) FROM im_links").pluck().get()).toBe(0);
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(22);
    expect(t.pruned[0]!.removedSeqs).toEqual(expect.arrayContaining([old[0]!.seq, trigger.seq]));
    expect(t.service.storage("lab").lastRun).toMatchObject({ messages: 22 });
  });

  it("删掉的地方留一行提示，一个房间只留一行：再删时挪过去、条数累加，不是每天冒一行新的", async () => {
    const t = setup();
    const first = Array.from({ length: 5 }, (_, index) =>
      t.say(t.rd, `40 天前 ${index}`, { daysAgo: 40 }),
    );
    const second = Array.from({ length: 3 }, (_, index) =>
      t.say(t.rd, `20 天前 ${index}`, { daysAgo: 20 }),
    );
    t.recent();
    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();
    const notices = () =>
      t.db
        .prepare("SELECT seq, content, created_at FROM messages WHERE kind = 'notice' ORDER BY seq")
        .all() as Array<{ seq: number; content: string; created_at: string }>;
    expect(notices()).toHaveLength(1);
    // 提示落在删掉的那段的末尾（最后一条删掉的 seq 和时间），不是排在最新
    expect(notices()[0]!.seq).toBe(first.at(-1)!.seq);
    expect(notices()[0]!.content).toMatch(/^已按房间设置（保留 30 天）删掉 .+之前的 5 条消息$/);
    const notice = t.pruned[0]!.notice!;
    expect(renderServerText(notice.text!, "en")).toMatch(
      /^Deleted 5 messages from before .+ under the room.s 30-day retention setting$/,
    );

    // 第二天改成 7 天：又删了 3 条。旧提示删掉（seq 进 removedSeqs），新提示挪到新删到的地方，条数累加
    t.database.setRoomRetention("lab", { days: 7, scope: "all" });
    await t.service.runDaily();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.seq).toBe(second.at(-1)!.seq);
    expect(notices()[0]!.content).toMatch(/^已按房间设置（保留 7 天）删掉 .+之前的 8 条消息$/);
    expect(t.pruned[1]!.removedSeqs).toContain(first.at(-1)!.seq);
    expect(t.pruned[1]!.notice?.seq).toBe(second.at(-1)!.seq);

    // 没有新的可删：提示不动、不广播
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it("没结束的任务、等回执的、还在走的定时任务、挂着的申请所在的对话都不删", async () => {
    const pendingApproval = { id: "" };
    const t = setup({ protectedIds: [] });
    // 等人回答的任务：触发消息、Agent 的中途发言（同一条对话）都留着
    const waiting = t.say(t.rd, "@helper 等回答", { daysAgo: 40 });
    const waitingRun = t.database.createInvocation({
      message: waiting,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(waitingRun.id, { status: "waiting_human" });
    const question = t.say(t.helper, "要哪个？", { parent: waiting, daysAgo: 40 });
    // 做完了但还在等子任务回执
    const parentTask = t.say(t.rd, "@helper 等回执", { daysAgo: 40 });
    const parentRun = t.database.createInvocation({
      message: parentTask,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(parentRun.id, { status: "completed" });
    t.db.prepare("UPDATE invocations SET continuation = 'pending' WHERE id = ?").run(parentRun.id);
    // 还在走的定时任务登记时的那条
    const origin = t.say(t.rd, "@helper 每天提醒", { daysAgo: 40 });
    t.database.createSchedule({
      roomId: "lab",
      agent: t.helper,
      requester: t.rd,
      origin,
      clientId: "s1",
      task: "提醒",
      runAt: new Date(Date.now() + DAY).toISOString(),
      timeZone: "Asia/Shanghai",
    });
    // 内存里挂着的权限申请（库里看不出来）
    const approval = t.say(t.rd, "申请", { daysAgo: 40 });
    pendingApproval.id = approval.id;
    const plain = t.say(t.rd, "普通的旧消息", { daysAgo: 40 });
    t.recent();

    const pruner = new RoomPruner({
      database: t.database,
      attachments: t.attachments,
      protectedMessageIds: () => [pendingApproval.id],
      noticeSender: () => t.rd,
      pause: async () => undefined,
    });
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    expect(await pruner.preview(request)).toMatchObject({ messages: 1, skipped: 5 });
    const outcome = await pruner.prune(request);
    expect(outcome).toMatchObject({ messages: 1, skipped: 5 });
    const left = t.ids();
    for (const kept of [waiting, question, parentTask, origin, approval])
      expect(left).toContain(kept.id);
    expect(left).not.toContain(plain.id);

    // 回答完、回执到了、定时任务取消了、申请批了：下次就删
    t.database.updateInvocation(waitingRun.id, { status: "completed" });
    t.db
      .prepare("UPDATE invocations SET continuation = 'delivered' WHERE id = ?")
      .run(parentRun.id);
    t.db.prepare("UPDATE schedules SET status = 'cancelled'").run();
    pendingApproval.id = "";
    expect((await pruner.prune(request)).messages).toBe(5);
  });

  it("还有东西指着的不删：没完成的待办、白板上进行中和阻塞的条目、被拦下等人确认的调用", async () => {
    const t = setup();
    const todoSource = t.say(t.rd, "记个待办", { daysAgo: 40 });
    const doneSource = t.say(t.rd, "做完的待办", { daysAgo: 40 });
    const working = t.say(t.helper, "开始做", { daysAgo: 40 });
    const stuck = t.say(t.helper, "卡住了", { daysAgo: 40 });
    const shipped = t.say(t.helper, "交付了", { daysAgo: 40 });
    const guest = t.say(t.rd, "@helper 访客派的活", { daysAgo: 40 });
    const guestReply = t.say(t.helper, "等批准", { parent: guest, daysAgo: 40 });
    const dismissed = t.say(t.rd, "@helper 被拦下又忽略了", { daysAgo: 40 });
    t.recent();

    t.database.addTodo(t.rd, {
      title: "没完成",
      notes: "",
      assigneeId: null,
      sourceMessageId: todoSource.id,
    });
    const done = t.database.addTodo(t.rd, {
      title: "完成了",
      notes: "",
      assigneeId: null,
      sourceMessageId: doneSource.id,
    });
    t.database.updateTodo("lab", done.id, { completed: true });
    const board = (key: string, slot: "in_progress" | "blocked" | "ready", source: ChatMessage) =>
      t.database.upsertWhiteboardEntry(t.helper, {
        key,
        slot,
        summary: key,
        source: { id: source.id, seq: source.seq },
      });
    board("doing", "in_progress", working);
    board("stuck", "blocked", stuck);
    board("shipped", "ready", shipped);
    t.database.createInvocation({
      message: guest,
      agent: t.helper,
      status: "blocked",
      blockReason: "guest_approval",
    });
    const ignored = t.database.createInvocation({
      message: dismissed,
      agent: t.helper,
      status: "blocked",
      blockReason: "ping_pong",
    }).invocation;
    t.database.dismissInvocations("lab", [ignored.id], "rd");

    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    expect(await t.pruner.preview(request)).toMatchObject({ messages: 3, skipped: 5 });
    const outcome = await t.pruner.prune(request);
    expect(outcome).toMatchObject({ messages: 3, skipped: 5 });
    const left = t.ids();
    for (const kept of [todoSource, working, stuck, guest, guestReply])
      expect(left).toContain(kept.id);
    for (const gone of [doneSource, shipped, dismissed]) expect(left).not.toContain(gone.id);
  });

  it("存的设置读不懂（新版本存的 365 天、写坏了的）：按永久，一条不删，房间设置里说暂不清理", async () => {
    for (const raw of ['{"days":365,"scope":"all"}', '{"days":30,"scope":"bots"}', "not json"]) {
      const t = setup();
      const old = Array.from({ length: 150 }, (_, index) =>
        t.say(t.rd, `60 天前 ${index}`, { daysAgo: 60 }),
      );
      t.recent();
      t.db.prepare("UPDATE rooms SET retention = ? WHERE id = 'lab'").run(raw);
      await t.service.runDaily();
      expect(t.pruned).toHaveLength(0);
      for (const message of old) expect(t.ids()).toContain(message.id);
      expect(t.service.storage("lab")).toMatchObject({
        retention: { days: null },
        custom: true,
        hold: "unrecognized",
      });
      expect(t.logs).toContain("room retention setting unrecognized, keeping all messages");
      // 房主在网页上重新选一次就按选的来
      t.service.setRetention("lab", { days: 30, scope: "all" });
      await t.service.runDaily();
      expect(t.pruned.at(-1)?.messages).toBe(150);
    }
  });

  it("自动删到一半改成永久、改长了、改成只删群里的：剩下的不删；改短了接着删", async () => {
    const run = async (change: RoomRetention) => {
      let batches = 0;
      // 删完第二批、让出主线程的时候房主改了设置
      const t: ReturnType<typeof setup> = setup({
        batchSize: 10,
        pause: async () => {
          batches += 1;
          if (batches === 2) t.database.setRoomRetention("lab", change);
        },
      });
      for (let index = 0; index < 50; index += 1) t.say(t.rd, `旧 ${index}`, { daysAgo: 40 });
      t.recent();
      t.database.setRoomRetention("lab", { days: 30, scope: "all" });
      return t.service.runRoom("lab");
    };
    expect(await run({ days: null, scope: "all" })).toBe(20);
    expect(await run({ days: 90, scope: "all" })).toBe(20);
    expect(await run({ days: 30, scope: "passive" })).toBe(20);
    expect(await run({ days: 7, scope: "all" })).toBe(50);
  });

  it("跨会话清理分别保留主对话和子会话的最新话题分隔", async () => {
    const t = setup({ batchSize: 2 });
    const a = t.database.createSession("lab", "A");
    const b = t.database.createSession("lab", "B");
    const topics = [a, undefined, a, b].map((sessionId, i) => {
      const { message } = t.database.createMessage(t.rd, {
        clientMessageId: "topic" + i,
        content: "new",
        kind: "topic",
        ...(sessionId ? { sessionId } : {}),
      });
      t.age(message.id, 60);
      return message.id;
    });
    t.recent();
    const outcome = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
    });
    expect(outcome.messages).toBe(1);
    expect(t.ids()).not.toContain(topics[0]);
    for (const id of topics.slice(1)) expect(t.ids()).toContain(id);
  });

  it("最近 100 条一律不删，开过新话题也一样；当前话题的分隔线不删，话题里的照常删", async () => {
    const t = setup();
    // 新话题之前的 60 条（都超过了期限）、分隔线、话题里的 50 条：最近 100 条横跨新话题前后
    const beforeTopic = Array.from({ length: 60 }, (_, index) =>
      t.say(t.rd, `话题前 ${index}`, { daysAgo: 60 }),
    );
    const topic = t.database.createMessage(t.rd, {
      content: "新话题",
      clientMessageId: "topic",
      kind: "topic",
    }).message;
    t.age(topic.id, 60);
    const afterTopic = Array.from({ length: 50 }, (_, index) =>
      t.say(t.rd, `话题里 ${index}`, { daysAgo: 60 }),
    );
    const request = {
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all" as const,
    };
    // 一共 111 条，最近 100 条（话题前 49 条、分隔线、话题里 50 条）留着，只删最早的 11 条
    expect((await t.pruner.preview(request)).messages).toBe(11);
    const outcome = await t.pruner.prune(request);
    expect(outcome.messages).toBe(11);
    const left = t.ids();
    for (const message of beforeTopic.slice(0, 11)) expect(left).not.toContain(message.id);
    for (const message of beforeTopic.slice(11)) expect(left).toContain(message.id);
    expect(left).toContain(topic.id);
    for (const message of afterTopic) expect(left).toContain(message.id);

    // 话题里又来了 150 条：话题前的、话题里早的都照常删（不因为在当前话题里就永远删不掉），分隔线留着
    for (let index = 0; index < 150; index += 1) t.say(t.rd, `又一条 ${index}`, { daysAgo: 60 });
    const second = await t.pruner.prune(request);
    expect(second.messages).toBe(49 + 50 + 50);
    const remaining = t.db
      .prepare(
        "SELECT COUNT(*) FROM messages WHERE room_id = 'lab' AND kind IS NOT 'notice' AND kind IS NOT 'topic'",
      )
      .pluck()
      .get();
    expect(remaining).toBe(RETENTION_KEEP_RECENT);
    expect(t.ids()).toContain(topic.id);
  });

  it("只删群里同步来的：网页里的对话、派活、@ 机器人发进来的都留着", async () => {
    const t = setup();
    const synced = Array.from({ length: 6 }, (_, index) =>
      t.say(t.rd, `群里闲聊 ${index}`, { daysAgo: 40, passive: true }),
    );
    const web = t.say(t.rd, "网页里说的", { daysAgo: 40 });
    const mention = t.database.createMessage(t.rd, {
      content: "@helper 群里 @ 了机器人",
      clientMessageId: "mention",
      via: { channel: "feishu" },
    }).message;
    t.age(mention.id, 40);
    t.recent();
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "passive" as const,
    };
    expect((await t.pruner.preview(request)).messages).toBe(6);
    const outcome = await t.pruner.prune(request);
    expect(outcome.messages).toBe(6);
    const left = t.ids();
    for (const message of synced) expect(left).not.toContain(message.id);
    expect(left).toContain(web.id);
    expect(left).toContain(mention.id);
    expect(outcome.notice?.content).toMatch(/飞书群里同步来的 6 条消息，原消息还在飞书里$/);
  });

  it("手动删：提示写操作的人；不在房间里的人不留提示也照删", async () => {
    const t = setup();
    for (let index = 0; index < 4; index += 1) t.say(t.rd, `旧 ${index}`, { daysAgo: 10 });
    t.recent();
    const outcome = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
      by: t.rd,
    });
    expect(outcome.notice?.content).toMatch(/^rd 删掉了 .+之前的 4 条消息$/);
    // 接着按设置自动删了 2 条：不把 rd 手动删的算进来，也不把自动删的算到 rd 头上；还是只有一行
    for (let index = 0; index < 2; index += 1) t.say(t.rd, `又旧 ${index}`, { daysAgo: 10 });
    t.recent();
    const auto = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
      days: 7,
    });
    expect(auto.notice?.content).toMatch(/^已按房间设置（保留 7 天）删掉 .+之前的 2 条消息$/);
    expect(auto.removedSeqs).toContain(outcome.notice!.seq);
    expect(t.db.prepare("SELECT COUNT(*) FROM messages WHERE kind = 'notice'").pluck().get()).toBe(
      1,
    );
    t.setSender(undefined);
    t.say(t.rd, "又一条旧的", { daysAgo: 10 });
    t.recent();
    const second = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(7, Date.now()),
      scope: "all",
    });
    expect(second.messages).toBe(1);
    expect(second.notice).toBeUndefined();
  });

  it.each([7, 30, 90] as const)(
    "%i 天前的附件保护可恢复的超时任务所在对话，人工收起后才可清理",
    async (days) => {
      const t = setup();
      const file = await t.upload("原始资料");
      const { message } = t.database.createMessage(t.rd, {
        content: "这份资料稍后要用",
        clientMessageId: file.id,
        attachments: t.attachments.claim([file.id], { roomId: "lab", uploader: "rd" }),
        onInsert: (id) => t.attachments.bind([file.id], id),
      });
      t.age(message.id, days + 1);
      const preview = () => t.pruner.previewAttachments("lab", days);
      const before = preview();
      expect(before.attachments).toBe(1);
      const followup = t.say(t.helper, "继续处理", { parent: message });
      expect(followup.traceId).toBe(message.traceId);
      const worker = t.database.upsertParticipant({
        roomId: "lab",
        username: "worker",
        type: "agent",
      });
      const { invocation } = t.database.createInvocation({
        message: followup,
        agent: worker,
        status: "queued",
      });
      t.database.updateInvocation(invocation.id, { status: "timed_out" });
      expect(() => t.pruner.pruneAttachments("lab", before)).toThrow(/重新预览/);
      expect(preview()).toMatchObject({ attachments: 0, skipped: 1 });

      // 自动收起只是推测之前的任务已结束，Agent 仍能上报进度。
      t.db
        .prepare(
          "UPDATE invocations SET resolution_kind = 'superseded', resolved_at = ? WHERE id = ?",
        )
        .run(new Date().toISOString(), invocation.id);
      expect(preview()).toMatchObject({ attachments: 0, skipped: 1 });
      expect(t.pruner.pruneAttachments("lab", preview()).count).toBe(0);
      t.database.updateInvocation(invocation.id, { status: "running" });
      expect(t.attachments.get(file.id)?.revokedAt).toBeUndefined();
      t.database.updateInvocation(invocation.id, { status: "timed_out" });
      t.database.dismissInvocations("lab", [invocation.id], "rd");
      expect(preview()).toMatchObject({ attachments: 1, skipped: 0 });
      expect(t.pruner.pruneAttachments("lab", preview()).count).toBe(1);
      expect(t.attachments.get(file.id)?.revokedAt).toBeTruthy();
    },
  );

  it("确认前收到任务会拒绝旧预览，重算后跳过仍在用的附件，写入失败全部回滚", async () => {
    const t = setup();
    const files = await Promise.all(["1", "2", "3"].map(t.upload));
    const messages = files.map((file) => {
      const { message } = t.database.createMessage(t.rd, {
        content: "任务资料",
        clientMessageId: file.id,
        attachments: t.attachments.claim([file.id], { roomId: "lab", uploader: "rd" }),
        onInsert: (id) => t.attachments.bind([file.id], id),
      });
      t.age(message.id, 20);
      return message;
    });
    const preview = t.pruner.previewAttachments("lab", 7);
    expect(preview.attachments).toBe(3);
    t.database.createInvocation({ message: messages[0]!, agent: t.helper, status: "queued" });
    expect(() => t.pruner.pruneAttachments("lab", preview)).toThrow(/重新预览/);
    const updated = t.pruner.previewAttachments("lab", 7);
    expect(updated).toMatchObject({ skipped: 1, attachments: 2 });
    t.db.exec(`CREATE TRIGGER fail_clear BEFORE UPDATE OF meta ON messages
      WHEN NEW.seq = ${messages[2]!.seq} BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
    expect(() => t.pruner.pruneAttachments("lab", updated)).toThrow("test rollback");
    expect(t.attachments.roomStats("lab").count).toBe(3);
    expect(t.database.getMessage(messages[1]!.id)?.attachmentsCleared).toBeUndefined();
    t.db.exec("DROP TRIGGER fail_clear");
    expect(t.pruner.pruneAttachments("lab", updated).count).toBe(2);
    expect(t.attachments.get(files[0]!.id)?.revokedAt).toBeUndefined();
  });

  it("单独清理附件跳过挂起权限申请，删除子话题同步释放房间附件额度", async () => {
    const approvals: string[] = [];
    const t = setup({ protectedIds: approvals });
    const guarded = await t.upload("待批附件");
    const childFile = await t.upload("子话题独占附件");
    const mainMsg = t.database.createMessage(t.rd, {
      content: "等放行",
      clientMessageId: guarded.id,
      attachments: t.attachments.claim([guarded.id], { roomId: "lab", uploader: "rd" }),
      onInsert: (id) => t.attachments.bind([guarded.id], id),
    }).message;
    t.age(mainMsg.id, 20);
    approvals.push(mainMsg.id);
    const child = t.database.createSession("lab", "临时话题", mainMsg.id);
    const childMsg = t.database.createMessage(t.rd, {
      content: "话题附件",
      clientMessageId: childFile.id,
      sessionId: child,
      attachments: t.attachments.claim([childFile.id], { roomId: "lab", uploader: "rd" }),
      onInsert: (id) => t.attachments.bind([childFile.id], id),
    }).message;
    t.age(childMsg.id, 20);

    expect(t.attachments.roomStats("lab").count).toBe(2);
    expect(t.pruner.previewAttachments("lab", 7)).toMatchObject({ attachments: 1, skipped: 1 });
    t.pruner.deleteSession("lab", child, childMsg.seq);
    expect(t.attachments.roomStats("lab")).toEqual({
      count: 1,
      bytes: Buffer.byteLength("待批附件"),
    });
    expect(t.pruner.previewAttachments("lab", 7)).toMatchObject({ attachments: 0, skipped: 1 });

    approvals.length = 0;
    const ready = t.pruner.previewAttachments("lab", 7);
    expect(ready).toMatchObject({ attachments: 1, skipped: 0 });
    expect(t.pruner.pruneAttachments("lab", ready).count).toBe(1);
    expect(t.attachments.roomStats("lab")).toEqual({ count: 0, bytes: 0 });
  });

  it("附件自定义范围支持按天、按小时、按截止时间和清理全部，跨模式和未来时间会被拒绝", async () => {
    const fixedNow = Date.parse("2026-12-31T10:00:00.000Z");
    const t = setup({ now: () => fixedNow });
    const postAt = async (label: string, iso: string) => {
      const file = await t.upload(label);
      const { message } = t.database.createMessage(t.rd, {
        content: label,
        clientMessageId: file.id,
        attachments: t.attachments.claim([file.id], { roomId: "lab", uploader: "rd" }),
        onInsert: (id) => t.attachments.bind([file.id], id),
      });
      t.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(iso, message.id);
      return { file, message };
    };
    const threeDaysAgo = await postAt("前天更早", "2026-12-28T09:00:00.000Z");
    const twoDaysAgo = await postAt("前天", "2026-12-29T08:00:00.000Z");
    const yesterdayEvening = await postAt("昨晚", "2026-12-30T20:00:00.000Z");
    const sixHoursAgo = await postAt("6小时前", "2026-12-31T03:00:00.000Z");
    const justNow = await postAt("此刻", "2026-12-31T10:00:00.000Z");
    const inUse = await postAt("任务在用", "2026-12-28T08:00:00.000Z");
    t.database.createInvocation({ message: inUse.message, agent: t.helper, status: "queued" });

    // 自定义 2 天前：包含 threeDaysAgo、twoDaysAgo，跳过 inUse
    const twoDays = t.pruner.previewAttachments("lab", { days: 2 });
    expect(twoDays).toMatchObject({ days: 2, attachments: 2, skipped: 1 });

    // 昨天以前（2026-12-30T00:00:00Z 以前）：包含前天及更早，不含昨晚
    const beforeYesterday = t.pruner.previewAttachments("lab", {
      before: "2026-12-30T00:00:00.000Z",
    });
    expect(beforeYesterday).toMatchObject({
      before: "2026-12-30T00:00:00.000Z",
      attachments: 2,
      skipped: 1,
    });

    // 今天以前（2026-12-31T00:00:00Z 以前）：包含昨晚（距今仅 14 小时），不含今天 03:00
    const beforeToday = t.pruner.previewAttachments("lab", {
      before: "2026-12-31T00:00:00.000Z",
    });
    expect(beforeToday).toMatchObject({
      before: "2026-12-31T00:00:00.000Z",
      attachments: 3,
      skipped: 1,
    });
    expect("days" in beforeToday).toBe(false);
    expect("hours" in beforeToday).toBe(false);

    // 跨模式复用 revision 必须拒绝
    expect(() =>
      t.pruner.pruneAttachments("lab", {
        before: twoDays.before,
        revision: twoDays.revision,
      }),
    ).toThrow(/重新预览/);
    expect(() =>
      t.pruner.pruneAttachments("lab", {
        hours: 48,
        before: twoDays.before,
        revision: twoDays.revision,
      }),
    ).toThrow(/重新预览/);

    // 未来时间超过时钟容差直接拒绝，容差内截断到当前时间；越界参数直接拒绝
    expect(() =>
      t.pruner.previewAttachments("lab", { before: "2026-12-31T10:05:00.000Z" }),
    ).toThrow();
    expect(() => t.pruner.previewAttachments("lab", { days: -1 })).toThrow();
    expect(() => t.pruner.previewAttachments("lab", { hours: 0 })).toThrow();
    expect(() =>
      t.pruner.pruneAttachments("lab", {
        days: -1,
        before: twoDays.before,
        revision: twoDays.revision,
      }),
    ).toThrow();
    const slightAhead = t.pruner.previewAttachments("lab", {
      before: "2026-12-31T10:00:30.000Z",
    });
    expect(slightAhead.before).toBe("2026-12-31T10:00:00.000Z");

    // 按截止时间清理昨晚及更早的 3 个附件
    expect(t.pruner.pruneAttachments("lab", beforeToday).count).toBe(3);
    expect(t.attachments.get(threeDaysAgo.file.id)?.revokedAt).toBeTruthy();
    expect(t.attachments.get(twoDaysAgo.file.id)?.revokedAt).toBeTruthy();
    expect(t.attachments.get(yesterdayEvening.file.id)?.revokedAt).toBeTruthy();
    expect(t.attachments.get(sixHoursAgo.file.id)?.revokedAt).toBeUndefined();
    expect(t.attachments.get(inUse.file.id)?.revokedAt).toBeUndefined();

    // 按小时清理（6 小时前）：清掉 03:00 的，保留 10:00 的
    const hoursPreview = t.pruner.previewAttachments("lab", { hours: 6 });
    expect(hoursPreview).toMatchObject({ hours: 6, attachments: 1, skipped: 1 });
    expect(t.pruner.pruneAttachments("lab", hoursPreview).count).toBe(1);
    expect(t.attachments.get(sixHoursAgo.file.id)?.revokedAt).toBeTruthy();
    expect(t.attachments.get(justNow.file.id)?.revokedAt).toBeUndefined();

    // 全部附件（days: 0）：同毫秒刚发的也能清掉，仍在用的依旧保留
    const allPreview = t.pruner.previewAttachments("lab", { days: 0 });
    expect(allPreview).toMatchObject({ days: 0, attachments: 1, skipped: 1 });
    expect(t.pruner.pruneAttachments("lab", allPreview).count).toBe(1);
    expect(t.attachments.get(justNow.file.id)?.revokedAt).toBeTruthy();
    expect(t.attachments.get(inUse.file.id)?.revokedAt).toBeUndefined();
  });

  it("附件记录和没人引用的文件一起删；别的消息还用着的同一个文件留着", async () => {
    const t = setup();
    const shared = await t.upload("同一个文件");
    const own = await t.upload("只有旧消息用");
    const oldMessage = t.say(t.rd, "带附件的旧消息", {
      daysAgo: 40,
      onInsert: (id) => t.attachments.bind([shared.id, own.id], id),
    });
    const again = await t.upload("同一个文件");
    t.say(t.rd, "新消息也带了同一个文件", { onInsert: (id) => t.attachments.bind([again.id], id) });
    t.recent();
    const sharedPath = t.attachments.get(shared.id)!.filePath;
    const ownPath = t.attachments.get(own.id)!.filePath;
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    expect(await t.pruner.preview(request)).toMatchObject({ messages: 1, attachments: 2 });
    const outcome = await t.pruner.prune(request);
    expect(outcome).toMatchObject({ messages: 1, attachments: 2 });
    expect(outcome.freedAttachmentBytes).toBe(Buffer.byteLength("只有旧消息用"));
    expect(t.ids()).not.toContain(oldMessage.id);
    expect(t.attachments.get(own.id)).toBeUndefined();
    expect(existsSync(ownPath)).toBe(false);
    expect(existsSync(sharedPath)).toBe(true);
    expect(t.attachments.get(again.id)).toBeDefined();
  });

  it("附件文件删不掉（Windows 上被别的程序占着）：同一批别的文件照删，这批照常收尾，删不掉的留给下次清理", async () => {
    const t = setup();
    const own = await t.upload("被占着的文件");
    const other = await t.upload("同一批里另一个文件");
    const oldMessage = t.say(t.rd, "带附件的旧消息", {
      daysAgo: 40,
      onInsert: (id) => t.attachments.bind([own.id, other.id], id),
    });
    t.recent();
    const file = t.attachments.get(own.id)!.filePath;
    const otherFile = t.attachments.get(other.id)!.filePath;
    expect(path.dirname(file)).not.toBe(path.dirname(otherFile));
    // 文件所在目录改成只读：挪不走也删不掉（同 Windows 上文件被打开时 rename、rm 报 EBUSY、EPERM）
    chmodSync(path.dirname(file), 0o555);
    cleanups.push(() => chmodSync(path.dirname(file), 0o755));
    const outcome = await t.pruner.prune({
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all",
    });
    expect(outcome).toMatchObject({
      messages: 1,
      attachments: 2,
      freedAttachmentBytes: Buffer.byteLength("同一批里另一个文件"),
    });
    expect(outcome.notice).toBeDefined();
    expect(t.ids()).not.toContain(oldMessage.id);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(otherFile)).toBe(false);
    expect(t.logs).toContain("attachment files left for sweep");
    // 不再被占着以后，定期清理把它删掉
    chmodSync(path.dirname(file), 0o755);
    expect(t.attachments.sweep().removedFiles).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it("默认只留 30 天、全部消息都删，新建的房间不用等；改成永久的不动；房间设置里看得到占用和默认值", async () => {
    const t = setup();
    for (let index = 0; index < 3; index += 1)
      t.say(t.rd, `旧 ${index}`, { daysAgo: 400, passive: true });
    t.say(t.rd, "旧的网页消息", { daysAgo: 400 });
    t.recent();
    const storage = t.service.storage("lab");
    expect(storage).toMatchObject({
      retention: { days: 30, scope: "all" },
      custom: false,
      defaultRetention: { days: 30, scope: "all" },
      groupSync: true,
      messages: 4 + RETENTION_KEEP_RECENT,
      passiveMessages: 3,
      attachmentQuotaBytes: 1024 * 1024,
    });
    // 升级以后新建的房间：没有缓冲
    expect(storage.startsAt).toBeUndefined();
    expect(t.database.retentionGrace("lab")).toBeUndefined();

    t.database.setRoomRetention("lab", { days: null, scope: "all" });
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    t.database.setRoomRetention("lab", null);
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(4);
  });
});

/** 升级前的库：先用这一版建好房间和消息，再把升级时才加的两列删掉，重新打开时就和从老版本升级一样 */
function legacyDatabase(
  build: (database: HiveDatabase) => void,
  extra?: (raw: InstanceType<typeof Database>) => void,
): () => HiveDatabase {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-grace-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hive.sqlite");
  const fresh = new HiveDatabase(file);
  build(fresh);
  fresh.close();
  const raw = new Database(file);
  raw.exec("ALTER TABLE rooms DROP COLUMN retention_from");
  raw.exec("ALTER TABLE rooms DROP COLUMN retention_notice");
  extra?.(raw);
  raw.close();
  return () => new HiveDatabase(file);
}

it("旧库升级不自动清理，滚动开关、提醒和暂缓决定分房间跨重启保留", () => {
  const open = legacyDatabase(
    (db) => {
      db.ensureRoom("lab", "rd");
      db.ensureRoom("other", "rd");
    },
    (raw) =>
      raw.exec(
        "ALTER TABLE rooms DROP COLUMN attachment_rolling; ALTER TABLE rooms DROP COLUMN attachment_notice",
      ),
  );
  function start() {
    const t = setup({ database: open() });
    const space = new AttachmentSpace({
      database: t.database,
      attachments: t.attachments,
      pruner: t.pruner,
      now: Date.now,
      publish: vi.fn(),
      pruned: vi.fn(),
    });
    return { ...t, space };
  }
  const first = start();
  expect(first.service.storage("lab").attachmentRolling).toBe(false);
  first.space.setRolling("lab", true);
  const full = first.space.refresh("lab", { blocked: 2 * 1024 * 1024 });
  expect(full.notice?.level).toBe("full");
  first.database.close();
  const second = start();
  expect(second.space.snapshot("lab")).toEqual(full);
  expect(second.space.snapshot("other").attachmentRolling).toBe(false);
  expect(second.space.snapshot("other").notice).toBeUndefined();
  second.space.dismiss("lab", full.notice!.id);
  second.database.close();
  const third = start();
  expect(third.space.snapshot("lab").notice).toBeUndefined();
  expect(third.attachments.rollingEnabled("lab")).toBe(true);
  third.db.exec("UPDATE rooms SET attachment_rolling=2,attachment_notice='invalid' WHERE id='lab'");
  expect(third.space.snapshot("lab").attachmentRolling).toBe(false);
});

it("旧库迁移后单房间上限跨重启保留，恢复默认后继续跟随服务器", () => {
  const open = legacyDatabase(
    (db) => {
      db.ensureRoom("lab", "rd");
      db.ensureRoom("other", "rd");
    },
    (raw) => raw.exec("ALTER TABLE rooms DROP COLUMN attachment_quota_bytes"),
  );
  const mb = 1024 * 1024;
  const first = setup({ database: open() });
  expect(first.attachments.roomQuota("lab")).toBe(mb);
  first.attachments.setRoomQuota("lab", 10 * mb);
  first.database.close();
  const second = setup({ database: open() });
  expect(second.service.storage("lab").attachmentQuotaBytes).toBe(10 * mb);
  expect(second.service.storage("other").attachmentQuotaBytes).toBe(mb);
  second.attachments.setRoomQuota("lab", null);
  second.database.close();
  const third = setup({ database: open() });
  expect(third.attachments.roomQuota("lab")).toBe(mb);
  expect(
    third.db.prepare("SELECT attachment_quota_bytes FROM rooms WHERE id='lab'").pluck().get(),
  ).toBeNull();
});

describe("大房间不卡", () => {
  it("查文件还有没有人用、当前话题从哪开始都走索引；话题起点一次删除只算一次；预览分批让出主线程", async () => {
    const pauses: number[] = [];
    const t = setup({ batchSize: 5, pause: async () => void pauses.push(1) });
    const plan = (sql: string) =>
      (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("x") as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join(" | ");
    expect(plan("SELECT 1 FROM attachments WHERE blob = ? LIMIT 1")).toMatch(
      /USING (COVERING )?INDEX attachments_blob/,
    );
    expect(
      plan(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE room_id = ? AND kind = 'topic'",
      ),
    ).toMatch(/USING (COVERING )?INDEX messages_room_topic/);

    for (let index = 0; index < 40; index += 1) t.say(t.rd, `旧 ${index}`, { daysAgo: 40 });
    t.recent();
    const request = {
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all" as const,
    };
    const topicSeq = vi.spyOn(t.database, "currentTopicSeq");
    expect((await t.pruner.preview(request)).messages).toBe(40);
    // 40 条、每批 5 条：8 批，每批之后都让出主线程
    expect(pauses.length).toBeGreaterThanOrEqual(8);
    expect(topicSeq).toHaveBeenCalledTimes(1);
    expect((await t.pruner.prune(request)).messages).toBe(40);
    expect(topicSeq).toHaveBeenCalledTimes(2);
  });
});

describe("升级前就有的房间先缓 7 天", () => {
  const oldRoom = (database: HiveDatabase) => {
    database.ensureRoom("lab", "rd");
    const rd = database.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
    for (let index = 0; index < 5; index += 1) {
      const { message } = database.createMessage(rd, {
        content: `40 天前 ${index}`,
        clientMessageId: `old-${index}`,
      });
      database
        .connection()
        .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 40 * DAY).toISOString(), message.id);
    }
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1)
      database.createMessage(rd, { content: `新消息 ${index}`, clientMessageId: `new-${index}` });
  };

  it("升级当天、第 6 天不删，第 8 天删；房间设置里写着哪天开始；提示只说一次，重启也不再说", async () => {
    const open = legacyDatabase(oldRoom);
    const upgradedAt = Date.now();
    let clock = upgradedAt;
    const t = setup({ database: open(), now: () => clock });
    expect(t.database.retentionGrace("lab")).toMatchObject({ noticed: false });
    // 提示发出去之前：按默认值不删，房间设置里写着还没提示
    expect(t.service.storage("lab")).toMatchObject({ hold: "notice" });

    t.service.announceGrace();
    const from = t.database.retentionGrace("lab")!.from;
    expect(Math.abs(Date.parse(from) - upgradedAt - 7 * DAY)).toBeLessThan(60_000);
    expect(t.service.storage("lab").hold).toBeUndefined();
    // 建库时就有的 general 也是老房间，这里只看 lab
    const labNotices = () => t.notices.filter((notice) => notice.roomId === "lab");
    expect(labNotices()).toEqual([
      {
        roomId: "lab",
        text: expect.stringMatching(
          /^这个房间从 ?(\d+年)?\d+月\d+日起只保留最近 30 天的消息，.+改成永久保留$/,
        ),
      },
    ]);
    expect(t.service.storage("lab").startsAt).toBe(new Date(from).toISOString());
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    // 再说一次、重启（重新打开库）都不再说
    t.service.announceGrace();
    expect(labNotices()).toHaveLength(1);
    t.database.close();
    const reopened = open();
    cleanups.push(() => reopened.close());
    expect(reopened.retentionNoticesDue()).toEqual([]);
    expect(reopened.retentionGrace("lab")).toEqual({ from, noticed: true });

    clock = upgradedAt + 6 * DAY;
    const later = setup({ database: reopened, now: () => clock });
    later.service.announceGrace();
    expect(later.notices).toHaveLength(0);
    await later.service.runDaily();
    expect(later.pruned).toHaveLength(0);

    clock = upgradedAt + 8 * DAY;
    expect(later.service.storage("lab").startsAt).toBeUndefined();
    await later.service.runDaily();
    expect(later.pruned).toHaveLength(1);
    expect(later.pruned[0]!.messages).toBe(5);
  });

  it("缓冲期里改成永久，到期也不删；改成别的天数就按改的来，不等到期", async () => {
    const open = legacyDatabase(oldRoom);
    const upgradedAt = Date.now();
    let clock = upgradedAt;
    const t = setup({ database: open(), now: () => clock });
    t.database.setRoomRetention("lab", { days: null, scope: "all" });
    expect(t.service.storage("lab").startsAt).toBeUndefined();
    clock = upgradedAt + 8 * DAY;
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);

    clock = upgradedAt;
    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runRoom("lab");
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(5);
  });

  it("归档的房间也说（不取消归档）；已经改过设置的不说，也不再说；新建的房间没有缓冲", () => {
    const open = legacyDatabase((database) => {
      oldRoom(database);
      database.ensureRoom("shelf", "rd");
      database.upsertParticipant({ roomId: "shelf", username: "rd", type: "human" });
      database.updateRoom("shelf", { archived: true });
      database.ensureRoom("custom", "rd");
      database.upsertParticipant({ roomId: "custom", username: "rd", type: "human" });
      database.setRoomRetention("custom", { days: 90, scope: "all" });
    });
    const t = setup({ database: open() });
    t.service.announceGrace();
    // general 是建库时就有的老房间，照样说
    expect(t.notices.map((notice) => notice.roomId).sort()).toEqual(["general", "lab", "shelf"]);
    expect(t.database.getRoom("shelf")?.archivedAt).toBeTruthy();
    expect(t.database.retentionNoticesDue()).toEqual([]);
    t.database.ensureRoom("fresh", "rd");
    expect(t.database.retentionGrace("fresh")).toBeUndefined();
    expect(t.service.storage("fresh").startsAt).toBeUndefined();
    expect(t.service.storage("fresh").hold).toBeUndefined();
  });

  it("提示发不出去（只有 Agent 和飞书访客）就一直不删；之后发出去了，从那天起再缓 7 天", async () => {
    const open = legacyDatabase(oldRoom);
    const upgradedAt = Date.now();
    let clock = upgradedAt;
    const t = setup({ database: open(), now: () => clock });
    t.setCanPost((roomId) => roomId !== "lab");
    t.service.announceGrace();
    expect(t.notices.filter((notice) => notice.roomId === "lab")).toHaveLength(0);
    expect(t.database.retentionNoticesDue().map((due) => due.roomId)).toEqual(["lab"]);

    // 过了第 8 天、第 20 天：提示没发出去，按默认值一条不删；每天删之前都再试一次
    for (const day of [8, 20]) {
      clock = upgradedAt + day * DAY;
      await t.service.runDaily();
      expect(t.pruned).toHaveLength(0);
      expect(t.service.storage("lab")).toMatchObject({ hold: "notice" });
      expect(t.service.storage("lab").startsAt).toBeUndefined();
    }

    // 第 20 天房间里来了人：这天的每天删先发提示，提示里写第 27 天，当天不删
    t.setCanPost(() => true);
    await t.service.runDaily();
    expect(t.notices.filter((notice) => notice.roomId === "lab")).toHaveLength(1);
    const from = t.database.retentionGrace("lab")!.from;
    expect(Date.parse(from)).toBe(upgradedAt + 27 * DAY);
    expect(t.pruned).toHaveLength(0);
    expect(t.service.storage("lab").startsAt).toBe(new Date(from).toISOString());

    clock = upgradedAt + 26 * DAY;
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(0);
    clock = upgradedAt + 28 * DAY;
    await t.service.runDaily();
    expect(t.pruned).toHaveLength(1);
    expect(t.pruned[0]!.messages).toBe(5);
  });
});

describe("老推送记录", () => {
  it("删 30 天前已有结果的；每个连接序号最大的、还没发的、卡片还要更新的留着", () => {
    const t = setup();
    const insert = (
      id: string,
      fields: {
        status?: string;
        daysAgo?: number;
        seq?: number;
        messageId?: string;
        check?: object;
      },
    ) =>
      t.db
        .prepare(
          `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at,
             check_json, created_at, updated_at, sent_seq)
           VALUES(?, 'c1', ?, ?, 'chat', 'x', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          `event-${id}`,
          fields.messageId ?? null,
          fields.status ?? "sent",
          new Date().toISOString(),
          fields.check ? JSON.stringify(fields.check) : null,
          new Date(Date.now() - (fields.daysAgo ?? 40) * DAY).toISOString(),
          new Date(Date.now() - (fields.daysAgo ?? 40) * DAY).toISOString(),
          fields.seq ?? null,
        );
    const trigger = t.say(t.rd, "@helper 还在跑");
    const running = t.database.createInvocation({
      message: trigger,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(running.id, { status: "running" });
    const asked = t.say(t.rd, "@helper 问问题");
    const askRun = t.database.createInvocation({
      message: asked,
      agent: t.helper,
      status: "queued",
    }).invocation;
    t.database.updateInvocation(askRun.id, { status: "waiting_human" });
    const question = t.say(t.helper, "选哪个", { parent: asked });

    insert("old-sent", { seq: 1 });
    insert("old-skipped", { status: "skipped" });
    insert("old-latest", { seq: 2 });
    insert("old-pending", { status: "pending" });
    insert("old-running-card", { messageId: trigger.id });
    insert("old-check-invocation", { check: { kind: "invocation", id: running.id } });
    insert("old-check-question", { check: { kind: "question", messageId: question.id } });
    insert("recent", { daysAgo: 3 });
    const removed = t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1000);
    expect(removed).toBe(2);
    const left = t.db.prepare("SELECT id FROM im_deliveries ORDER BY id").pluck().all();
    expect(left).toEqual([
      "old-check-invocation",
      "old-check-question",
      "old-latest",
      "old-pending",
      "old-running-card",
      "recent",
    ]);
    // 每批最多 limit 条
    t.database.updateInvocation(running.id, { status: "completed" });
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(1);
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(1);
    expect(t.im.pruneDeliveries(retentionCutoff(30, Date.now()), 1)).toBe(0);
  });

  it("消息删了，推它的记录一起删；每个连接序号最大的、还没发的留着", async () => {
    const t = setup();
    const first = t.say(t.rd, "旧消息一", { daysAgo: 40 });
    const second = t.say(t.rd, "旧消息二", { daysAgo: 40 });
    t.recent();
    const insert = (id: string, messageId: string, status: string, seq: number | null) =>
      t.db
        .prepare(
          `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at,
             created_at, updated_at, sent_seq)
           VALUES(?, 'c1', ?, ?, 'chat', 'x', ?, ?, ?, ?, ?)`,
        )
        .run(id, `event-${id}`, messageId, status, ...Array(3).fill(new Date().toISOString()), seq);
    insert("sent-1", first.id, "sent", 1);
    insert("skipped", first.id, "skipped", null);
    insert("pending", first.id, "pending", null);
    insert("sent-latest", second.id, "sent", 2);

    t.database.setRoomRetention("lab", { days: 30, scope: "all" });
    await t.service.runDaily();

    expect(t.database.getMessage(first.id)).toBeUndefined();
    expect(t.database.getMessage(second.id)).toBeUndefined();
    // 序号最大的那条删了，下一条推送的序号会从头数；还没发的是发送队列本身
    expect(t.db.prepare("SELECT id FROM im_deliveries ORDER BY id").pluck().all()).toEqual([
      "pending",
      "sent-latest",
    ]);
  });
});

describe("删了以后文件真的变小", () => {
  it("老库第一次打开时切到增量回收，删完按页还给磁盘", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-vacuum-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "hive.sqlite");
    // 改版前的库：auto_vacuum = 0
    const legacy = new Database(file);
    legacy.exec("CREATE TABLE filler(x TEXT)");
    legacy.close();
    const database = new HiveDatabase(file);
    cleanups.push(() => database.close());
    expect(database.vacuumMigration).toMatchObject({ ms: expect.any(Number) });
    expect(database.incrementalVacuum()).toBe(true);
    // 再打开不用再整理
    database.close();
    const reopened = new HiveDatabase(file);
    cleanups.push(() => reopened.close());
    expect(reopened.vacuumMigration).toBeUndefined();

    const attachments = new AttachmentStore(reopened.connection(), {
      dir: path.join(dir, "attachments"),
    });
    reopened.ensureRoom("lab", "rd");
    const rd = reopened.upsertParticipant({ roomId: "lab", username: "rd", type: "human" });
    const big = "长消息".repeat(2000);
    for (let index = 0; index < 400; index += 1) {
      const { message } = reopened.createMessage(rd, {
        content: `${big} ${index}`,
        clientMessageId: `m${index}`,
      });
      reopened
        .connection()
        .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 40 * DAY).toISOString(), message.id);
    }
    reopened.checkpoint();
    const pruner = new RoomPruner({
      database: reopened,
      attachments,
      noticeSender: () => rd,
      pause: async () => undefined,
    });
    const service = new RoomRetentionService({
      pruner,
      database: reopened,
      attachments,
      groupRoom: () => false,
      onPruned: () => undefined,
      log: { info: () => undefined, warn: () => undefined },
      pause: async () => undefined,
    });
    const before = statSync(file).size;
    const result = await service.prune({
      roomId: "lab",
      before: retentionCutoff(30, Date.now()),
      scope: "all",
      by: rd,
    });
    expect(result.messages).toBe(400 - RETENTION_KEEP_RECENT);
    expect(reopened.freeBytes()).toBe(0);
    const after = statSync(file).size;
    expect(after).toBeLessThan(before / 2);
    expect(result.freedBytes).toBeGreaterThan(before / 2);
    expect(statSync(`${file}-wal`).size).toBe(0);
  });

  it("老库太大、磁盘不够、上次整理失败过：启动时不整理，房主在「这台电脑」里手动整理，失败的原因看得到", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-compact-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "hive.sqlite");
    const legacy = new Database(file);
    legacy.exec("CREATE TABLE filler(x TEXT)");
    legacy.close();
    const service = (database: HiveDatabase) => {
      const attachments = new AttachmentStore(database.connection(), {
        dir: path.join(dir, "attachments"),
      });
      return new RoomRetentionService({
        pruner: new RoomPruner({ database, attachments, noticeSender: () => undefined }),
        database,
        attachments,
        groupRoom: () => false,
        onPruned: () => undefined,
        log: { info: () => undefined, warn: () => undefined },
      });
    };

    // 库超过启动时自动整理的上限：不整理，照常开始服务
    const big = new HiveDatabase(file, { startupCompactMaxBytes: 1 });
    expect(big.vacuumMigration).toBeUndefined();
    expect(big.vacuumMigrationSkipped).toMatch(/over the startup limit/);
    expect(big.incrementalVacuum()).toBe(false);
    const usage = await service(big).dataUsage(dir, file);
    expect(usage.database.compact).toMatchObject({
      seconds: 1,
      requiredBytes: Math.ceil(big.fileBytes() * 2.5),
    });
    big.close();

    // 磁盘空余不到库的 2.5 倍：启动时不整理，手动点也拒绝（不把磁盘写满）
    const cramped = new HiveDatabase(file, { availableDiskBytes: () => 1024 });
    expect(cramped.vacuumMigrationSkipped).toMatch(/free disk 1024 bytes/);
    await expect(service(cramped).compact()).rejects.toMatchObject({
      code: "STORAGE_COMPACT_SPACE",
    });
    expect(cramped.incrementalVacuum()).toBe(false);
    cramped.close();

    // 手动整理失败（别的进程正占着库在写）：原因记下来，之后启动不再自动重试，界面上看得到
    const busy = new HiveDatabase(file, { startupCompactMaxBytes: 1 });
    const busyService = service(busy);
    busy.connection().pragma("busy_timeout = 0");
    const other = new Database(file);
    other.exec("BEGIN EXCLUSIVE");
    await expect(busyService.compact()).rejects.toMatchObject({
      code: "STORAGE_COMPACT_FAILED",
      message: expect.stringMatching(/locked/),
    });
    other.exec("ROLLBACK");
    other.close();
    // 原因写不进库（库被锁着）也照样显示
    expect(busy.compactPlan()?.error).toMatchObject({ message: expect.stringMatching(/locked/) });
    // 失败原因写进库了的：之后启动不再自动整理
    busy.setSetting(
      "compact-error",
      JSON.stringify({ at: new Date().toISOString(), message: "disk I/O error" }),
    );
    busy.close();
    const failed = new HiveDatabase(file);
    expect(failed.vacuumMigrationSkipped).toMatch(/previous compaction failed: disk I\/O error/);
    expect(failed.incrementalVacuum()).toBe(false);
    failed.connection().prepare("DELETE FROM meta WHERE key = 'setting:compact-error'").run();
    // 上次整理到一半进程被结束了（启动等太久被关掉）：之后启动不再自动整理，不会每次启动都被关掉一遍
    failed.setSetting("compact-started", new Date().toISOString());
    failed.close();
    const retried = new HiveDatabase(file);
    expect(retried.vacuumMigration).toBeUndefined();
    expect(retried.vacuumMigrationSkipped).toBe("previous compaction was interrupted");
    expect(retried.compactPlan()?.error).toMatchObject({ interrupted: true });
    expect(retried.incrementalVacuum()).toBe(false);

    // 房主再点一次：整理成功、切到增量回收，失败记录清掉
    const done = service(retried);
    await expect(done.compact()).resolves.toMatchObject({ ms: expect.any(Number) });
    expect(retried.incrementalVacuum()).toBe(true);
    expect(retried.compactPlan()).toBeUndefined();
    expect((await done.dataUsage(dir, file)).database.compact).toBeUndefined();
    retried.close();
  });

  it("数据目录用量：数据库、附件、日志、其他分开算，各房间按附件大小排", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-usage-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "hive.sqlite");
    const database = new HiveDatabase(file);
    cleanups.push(() => database.close());
    const attachments = new AttachmentStore(database.connection(), {
      dir: path.join(dir, "attachments"),
    });
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(path.join(dir, "agent-logs"));
    writeFileSync(path.join(dir, "agent-logs", "a.log"), "x".repeat(1000));
    writeFileSync(path.join(dir, "models.json"), "y".repeat(300));
    database.ensureRoom("lab", "rd");
    await attachments.save({
      roomId: "lab",
      uploader: "rd",
      name: "a.bin",
      stream: Readable.from(Buffer.alloc(5000)),
      truncated: () => false,
    });
    const service = new RoomRetentionService({
      pruner: new RoomPruner({ database, attachments, noticeSender: () => undefined }),
      database,
      attachments,
      groupRoom: () => false,
      onPruned: () => undefined,
      log: { info: () => undefined, warn: () => undefined },
    });
    const usage = await service.dataUsage(dir, file);
    expect(usage.attachments).toEqual({ bytes: 5000, files: 1 });
    expect(usage.logs.bytes).toBe(1000);
    expect(usage.other.bytes).toBe(300);
    expect(usage.database.bytes).toBeGreaterThan(0);
    expect(usage.total).toBe(usage.database.bytes + 5000 + 1000 + 300);
    expect(usage.rooms[0]).toMatchObject({ id: "lab", attachmentBytes: 5000 });
  });
});

describe("提示里的日期", () => {
  it("今年的只写月日，往年的带上年份", () => {
    const now = new Date(2026, 11, 5).getTime();
    expect(renderServerText(dateText(new Date(2026, 2, 1).toISOString(), now), "zh-CN")).toBe(
      "3月1日",
    );
    expect(renderServerText(dateText(new Date(2026, 2, 1).toISOString(), now), "en")).toBe("Mar 1");
    expect(renderServerText(dateText(new Date(2025, 11, 31).toISOString(), now), "zh-CN")).toBe(
      "2025年12月31日",
    );
  });
});

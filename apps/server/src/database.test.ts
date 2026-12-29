import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS, serverText, type Participant } from "@superhive/protocol";
import Database from "better-sqlite3";
import { type CreateMessageInput, HiveDatabase, HiveError } from "./database.js";

describe("HiveDatabase", () => {
  let db: HiveDatabase;
  let human: Participant;
  let agentA: Participant;
  let agentB: Participant;

  beforeEach(() => {
    db = new HiveDatabase(":memory:");
    human = db.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    agentA = db.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
    agentB = db.upsertParticipant({ roomId: "general", username: "agent-b", type: "agent" });
  });

  afterEach(() => db.close());

  it("提问只核对本会话当前话题中派给自己的排队人类消息", () => {
    const queue = (
      content: string,
      input: Partial<CreateMessageInput> = {},
      sender = human,
      agent = agentA,
    ) => {
      const message = db.createMessage(sender, {
        clientMessageId: content,
        content,
        ...input,
      }).message;
      const { invocation } = db.createInvocation({ message, agent, status: "queued" });
      return { message, invocation };
    };
    const sessionId = db.createSession(human.roomId, "讨论");
    queue("上一话题");
    const sub = queue("子会话", { sessionId });
    db.createMessage(human, { content: "新话题", clientMessageId: "topic", kind: "topic" });
    queue("通知", { kind: "notice" });
    queue("定时任务", { kind: "schedule" });
    queue("邮件", { kind: "mail" });
    queue("飞书机器人", { via: { channel: "feishu", bot: true } });
    queue("群闲聊", { via: { channel: "feishu", passive: true } });
    queue("其他 Agent 的消息", {}, agentB);
    queue("其他 Agent 的任务", {}, human, agentB);
    db.deleteMessage(human, queue("已撤回").message.id);
    for (const status of ["running", "cancelled", "blocked", "completed"] as const)
      db.updateInvocation(queue(status).invocation.id, { status });
    const direct = queue("主 Agent 接话");
    const im = queue("飞书补充", { via: { channel: "feishu" } });
    expect(db.queuedHumanMessages(agentA, 0).map((m) => m.id)).toEqual([
      direct.message.id,
      im.message.id,
    ]);
    expect(db.queuedHumanMessages(agentA, direct.message.seq).map((m) => m.id)).toEqual([
      im.message.id,
    ]);
    expect(db.queuedHumanMessages(agentA, 0, sessionId).map((m) => m.id)).toEqual([sub.message.id]);
  });

  it("keeps sparse histories, source references and inbox positions scoped through archive and clear", () => {
    const source = db.createMessage(human, {
      clientMessageId: "original",
      content: "Brief",
    }).message;
    const other = db.upsertParticipant({ roomId: "other", username: "Other", type: "human" });
    expect(() => db.createSession(other.roomId, "copy", source.id)).toThrow(HiveError);
    const a = db.createSession(human.roomId, "A", source.id);
    const b = db.createSession(human.roomId, "B");
    expect(() =>
      db.createMessage(other, { clientMessageId: "bad", content: "hello", sessionId: a }),
    ).toThrow(HiveError);
    for (let i = 1; i <= 120; i++)
      db.createMessage(human, {
        clientMessageId: String(i),
        content: String(i),
        sessionId: i % 40 ? b : a,
      });
    expect(
      db.getMessagesBefore("general", Number.MAX_SAFE_INTEGER, 2, a).map((m) => m.content),
    ).toEqual(["80", "120"]);
    expect(db.getMessages("general", 0, 100, "main").map((m) => m.id)).toEqual([source.id]);
    expect(db.archiveSession("other", a, true)).toBe(false);
    expect(db.archiveSession("general", a, true)).toBe(true);
    expect(() =>
      db.createMessage(human, { clientMessageId: "archived", content: "hello", sessionId: a }),
    ).toThrow(HiveError);
    const parent = db.getMessages("general", 0, 1, a)[0]!;
    expect(() =>
      db.createMessage(agentA, {
        parentMessageId: parent.id,
        clientMessageId: "wrong",
        content: "reply",
        sessionId: b,
      }),
    ).toThrow(HiveError);
    expect(
      db.createMessage(agentA, {
        parentMessageId: parent.id,
        clientMessageId: "reply",
        content: "ok",
      }).message.sessionId,
    ).toBe(a);
    db.setInboxCursor(agentA.id, 120, a);
    expect(db.getInboxCursor(agentA.id, b)).toBeUndefined();
    expect(db.getInboxCursor(agentA.id, a)).toBe(120);
    db.deleteMessage(human, source.id);
    expect(db.sessions("general").find((item) => item.id === a)?.source).toBeUndefined();
    db.clearRoom("general");
    expect(db.sessions("general")).toEqual([]);
    expect(db.getInboxCursor(agentA.id, a)).toBeUndefined();
  });

  it("renames sub-sessions with title normalization and keeps history, source and archived state intact", () => {
    const source = db.createMessage(human, {
      clientMessageId: "rename-source",
      content: "Origin",
    }).message;
    const other = db.upsertParticipant({ roomId: "other", username: "Other", type: "human" });
    const a = db.createSession(human.roomId, "旧标题", source.id);
    const msg = db.createMessage(human, {
      clientMessageId: "rename-msg",
      content: "inside",
      sessionId: a,
    }).message;
    db.setInboxCursor(agentA.id, msg.seq, a);

    expect(db.renameSession("general", a, "新设计稿")).toBe(true);
    expect(db.sessions("general").find((item) => item.id === a)).toMatchObject({
      id: a,
      title: "新设计稿",
      archived: false,
      firstSeq: msg.seq,
      latestSeq: msg.seq,
      unreadSeq: msg.seq,
      source: { messageId: source.id, seq: source.seq, senderName: human.username },
    });
    expect(db.getMessages("general", 0, 10, a).map((m) => m.id)).toEqual([msg.id]);
    expect(db.getInboxCursor(agentA.id, a)).toBe(msg.seq);

    // 空白折叠、不可见危险字符清洗、同名幂等、80 字上限
    expect(db.renameSession("general", a, "  架构\u202e\n\t  评审  ")).toBe(true);
    expect(db.sessions("general").find((item) => item.id === a)?.title).toBe("架构 评审");
    expect(db.renameSession("general", a, "架构 评审")).toBe(true);
    const maxTitle = "字".repeat(80);
    expect(db.renameSession("general", a, maxTitle)).toBe(true);
    expect(db.sessions("general").find((item) => item.id === a)?.title).toBe(maxTitle);

    for (const invalid of ["", "   ", "\u202e\u202c", "\u0007\u200f", "字".repeat(81)]) {
      expect(() => db.renameSession("general", a, invalid)).toThrow(
        expect.objectContaining({ code: "INVALID_SESSION" }),
      );
    }

    // 跨房间、不存在的 ID、main 均返回 false 且不改动原标题
    expect(db.renameSession(other.roomId, a, "跨房")).toBe(false);
    expect(db.renameSession("general", "00000000-0000-4000-8000-000000000099", "不存在")).toBe(
      false,
    );
    expect(db.renameSession("general", "main", "改主对话")).toBe(false);
    expect(db.sessions("general").find((item) => item.id === a)?.title).toBe(maxTitle);

    // 已归档子会话也可安全重命名且保持归档状态
    expect(db.archiveSession("general", a, true)).toBe(true);
    expect(db.renameSession("general", a, "归档复盘")).toBe(true);
    expect(db.sessions("general").find((item) => item.id === a)).toMatchObject({
      title: "归档复盘",
      archived: true,
    });
  });

  it("pages backwards by seq within one room through the room/seq index", () => {
    const other = db.upsertParticipant({ roomId: "other", username: "Bob", type: "human" });
    const seqs: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      seqs.push(
        db.createMessage(human, { content: `g${index}`, clientMessageId: `g${index}` }).message.seq,
      );
      db.createMessage(other, { content: `o${index}`, clientMessageId: `o${index}` });
    }
    expect(db.firstSeq("general")).toBe(seqs[0]);
    expect(db.firstSeq("nowhere")).toBe(0);
    expect(db.getMessagesBefore("general", seqs[5]!, 3).map((m) => m.content)).toEqual([
      "g2",
      "g3",
      "g4",
    ]);
    expect(db.getMessagesBefore("general", seqs[0]!, 3)).toEqual([]);
    const plan = (db as unknown as { db: Database.Database }).db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
      )
      .all("general", seqs[5], 3) as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join("\n")).toMatch(/USING INDEX messages_room_seq/);
    expect(plan.map((row) => row.detail).join("\n")).not.toMatch(/TEMP B-TREE/);
  });

  it("keeps usernames unique case-insensitively", () => {
    const reconnect = db.upsertParticipant({
      roomId: "general",
      username: "alice",
      type: "human",
    });
    expect(reconnect.id).toBe(human.id);
    expect(
      db.listParticipants("general").filter((p) => p.username.toLowerCase() === "alice"),
    ).toHaveLength(1);
    expect(() =>
      db.upsertParticipant({ roomId: "general", username: "Alice", type: "agent" }),
    ).toThrowError(HiveError);
  });

  it("keeps an identity set in Hive over the persona an agent reports when it reconnects", () => {
    db.upsertParticipant({
      roomId: "general",
      username: "worker",
      type: "agent",
      persona: "通用协作 Agent",
    });
    const worker = db.listParticipants("general").find((p) => p.username === "worker")!;
    const set = db.setParticipantIdentity(worker.id, "  负责发版  ", "Alice");
    expect(set).toMatchObject({ persona: "负责发版", personaEdited: { by: "Alice" } });
    // 重连报的 persona 照常存下（清掉身份时回到它），但对外显示的仍是设好的身份
    const reconnect = db.upsertParticipant({
      roomId: "general",
      username: "worker",
      type: "agent",
      persona: "代码审查",
    });
    expect(reconnect).toMatchObject({ persona: "负责发版", personaEdited: { by: "Alice" } });
    const cleared = db.setParticipantIdentity(worker.id, "   ", "Alice");
    expect(cleared.persona).toBe("代码审查");
    expect(cleared.personaEdited).toBeUndefined();
    expect(() => db.setParticipantIdentity(crypto.randomUUID(), "x", "Alice")).toThrowError(
      HiveError,
    );
  });

  it("keeps an identity on one line whatever whitespace the request carried", () => {
    db.upsertParticipant({ roomId: "general", username: "worker", type: "agent" });
    const worker = db.listParticipants("general").find((p) => p.username === "worker")!;
    // 网页弹窗会把换行换成空格；REST、MCP 不经过弹窗，由这里兜住，身份不会分行写进提示词
    const set = db.setParticipantIdentity(worker.id, " 第一行 \n\n 第二行\t结尾 ", "Alice");
    expect(set.persona).toBe("第一行 第二行 结尾");
    expect(db.setParticipantIdentity(worker.id, " \n ", "Alice").persona).toBeUndefined();
  });

  it("stores the runtime provider independently from the Agent persona", () => {
    const claude = db.upsertParticipant({
      roomId: "general",
      username: "claude-agent",
      type: "agent",
      provider: "claude",
      persona: "代码审查",
    });
    expect(claude).toMatchObject({ provider: "claude", persona: "代码审查" });
  });

  it("lists participants by last activity regardless of status or type", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:00:00.000Z"));
      db.setParticipantStatus(agentA.id, "busy");
      vi.setSystemTime(new Date("2026-11-17T10:00:01.000Z"));
      db.createMessage(human, { content: "hi", clientMessageId: "order-human" });
      vi.setSystemTime(new Date("2026-11-17T10:00:02.000Z"));
      db.createMessage(agentB, { content: "hi", clientMessageId: "order-agent-b" });
      db.setParticipantStatus(agentB.id, "offline");
      db.upsertParticipant({ roomId: "other", username: "newest", type: "agent" });

      expect(db.listParticipants("general").map((entry) => entry.id)).toEqual([
        agentB.id,
        human.id,
        agentA.id,
      ]);

      // 重连、上下线只算在线，不改顺序
      vi.setSystemTime(new Date("2026-11-17T10:00:03.000Z"));
      db.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
      db.setParticipantStatus(human.id, "offline");
      db.setParticipantStatus(human.id, "online");
      expect(db.listParticipants("general").map((entry) => entry.id)).toEqual([
        agentB.id,
        human.id,
        agentA.id,
      ]);

      // 开始干活算活跃
      vi.setSystemTime(new Date("2026-11-17T10:00:04.000Z"));
      db.setParticipantStatus(agentA.id, "busy");
      expect(db.listParticipants("general").map((entry) => entry.id)).toEqual([
        agentA.id,
        agentB.id,
        human.id,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses case-insensitive names to break equal last activity timestamps", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:00:00.000Z"));
      db.createMessage(human, { content: "same", clientMessageId: "tie-human" });
      db.setParticipantStatus(agentB.id, "busy");
      db.setParticipantStatus(agentA.id, "busy");
      db.setParticipantStatus(agentA.id, "offline");

      expect(db.listParticipants("general").map((entry) => entry.username)).toEqual([
        "agent-a",
        "agent-b",
        "Alice",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("assigns strictly increasing seq values and supports afterSeq", () => {
    const first = db.createMessage(human, { content: "one", clientMessageId: "one" }).message;
    const second = db.createMessage(human, { content: "two", clientMessageId: "two" }).message;
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(db.getMessages("general", first.seq).map((message) => message.id)).toEqual([second.id]);
  });

  it("leaves system notices out of the unread seq and the room's last activity", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-30T01:00:00.000Z"));
      const said = db.createMessage(human, { content: "hi", clientMessageId: "hi" }).message;
      vi.setSystemTime(new Date("2026-11-30T02:00:00.000Z"));
      const notice = db.createMessage(agentA, {
        content: "agent-a 改名为 agent-c，之后找它请用新名字。",
        clientMessageId: "renamed",
        kind: "notice",
      }).message;
      const expected = {
        latestSeq: notice.seq,
        unreadSeq: said.seq,
        lastActivityAt: said.createdAt,
      };
      expect(db.latestSeq("general")).toBe(notice.seq);
      expect(db.unreadSeq("general")).toBe(said.seq);
      expect(db.lastActivityAt("general")).toBe(said.createdAt);
      expect(db.getRoom("general")).toMatchObject(expected);
      expect(db.listRooms().find((room) => room.id === "general")).toMatchObject(expected);

      // 之后再来普通消息：照常算未读
      vi.setSystemTime(new Date("2026-11-30T03:00:00.000Z"));
      const reply = db.createMessage(agentB, { content: "收到", clientMessageId: "ok" }).message;
      expect(db.getRoom("general")).toMatchObject({
        latestSeq: reply.seq,
        unreadSeq: reply.seq,
        lastActivityAt: reply.createdAt,
      });

      // 只有系统提示的房间：没有未读、没有最近活动，侧栏按创建时间排
      db.ensureRoom("quiet");
      const other = db.upsertParticipant({ roomId: "quiet", username: "agent-q", type: "agent" });
      db.createMessage(other, { content: "notice", clientMessageId: "q", kind: "notice" });
      const quiet = db.listRooms().find((room) => room.id === "quiet")!;
      expect(quiet.latestSeq).toBeGreaterThan(0);
      expect(quiet.unreadSeq).toBe(0);
      expect(quiet.lastActivityAt).toBeUndefined();
      expect(db.getRoom("quiet")).toMatchObject({ unreadSeq: 0 });
      expect(db.getRoom("quiet")?.lastActivityAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves feishu group chatter out of the unread seq and last activity, but not passive messages that mention the owner", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-05T01:00:00.000Z"));
      const said = db.createMessage(human, { content: "hi", clientMessageId: "c-hi" }).message;
      const guest = db.upsertParticipant({ roomId: "general", username: "张三", type: "human" });
      vi.setSystemTime(new Date("2026-12-05T02:00:00.000Z"));
      const chatter = db.createMessage(guest, {
        content: "中午吃啥",
        clientMessageId: "c-1",
        via: { channel: "feishu", passive: true, chatter: true },
      }).message;
      expect(db.latestSeq("general")).toBe(chatter.seq);
      expect(db.getRoom("general")).toMatchObject({
        unreadSeq: said.seq,
        lastActivityAt: said.createdAt,
      });
      expect(db.listRooms().find((room) => room.id === "general")).toMatchObject({
        unreadSeq: said.seq,
        lastActivityAt: said.createdAt,
      });
      // 同步进来但 @ 了房主的（没有 chatter）：照常算
      vi.setSystemTime(new Date("2026-12-05T03:00:00.000Z"));
      const atOwner = db.createMessage(guest, {
        content: "@rd 看下",
        clientMessageId: "c-2",
        via: { channel: "feishu", passive: true },
      }).message;
      expect(db.unreadSeq("general")).toBe(atOwner.seq);
      expect(db.lastActivityAt("general")).toBe(atOwner.createdAt);
      // 撤回的闲聊 meta 还留着：也不算
      vi.setSystemTime(new Date("2026-12-05T04:00:00.000Z"));
      db.createMessage(guest, {
        content: "又一条",
        clientMessageId: "c-3",
        via: { channel: "feishu", passive: true, chatter: true },
      });
      expect(db.getRoom("general")).toMatchObject({ unreadSeq: atOwner.seq });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks group chatter once for passive messages synced before the flag existed", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-chatter-"));
    const filename = path.join(directory, "hive.sqlite");
    let disk: HiveDatabase | undefined;
    try {
      disk = new HiveDatabase(filename);
      const rd = disk.upsertParticipant({ roomId: "zai", username: "rd", type: "human" });
      const li = disk.upsertParticipant({ roomId: "zai", username: "李四", type: "human" });
      disk.upsertParticipant({ roomId: "zai", username: "王五", type: "human" });
      const agent = disk.upsertParticipant({ roomId: "zai", username: "helper", type: "agent" });
      const passive = { channel: "feishu" as const, passive: true };
      let count = 0;
      const say = (who: Participant, content: string, extra: Record<string, unknown> = {}) =>
        disk!.createMessage(who, { content, clientMessageId: `bf-${(count += 1)}`, ...extra })
          .message;
      const plain = say(li, "中午吃啥", { via: passive });
      const fromOwner = say(rd, "下午开会", { via: passive });
      const atGuest = say(li, "@王五 你呢", { via: passive });
      // 房主在飞书里的名字不是房间成员：认不出是谁，宁可不折
      const atUnknown = say(li, "@汪某 看下", { via: passive });
      const atAgent = say(li, "@helper 看看", { via: passive });
      const answer = say(agent, "好的");
      const replyAgent = say(li, "> #6 · helper\n> 好的\n\n谢谢", {
        via: passive,
        quotedMessageId: answer.id,
      });
      const replyChatter = say(li, "> #1 · 李四\n> 中午吃啥\n\n随便", {
        via: passive,
        quotedMessageId: plain.id,
      });
      // 群里别的机器人（智能体）发的：照常显示
      const claw = disk.upsertParticipant({ roomId: "zai", username: "龙虾", type: "human" });
      const fromBot = say(claw, "今日日报已生成", { via: { ...passive, bot: true } });
      const web = say(li, "网页上说的");
      disk.close();
      disk = undefined;

      const legacy = new Database(filename);
      legacy.exec(
        "UPDATE messages SET meta = replace(meta, ',\"chatter\":true', ''); DELETE FROM meta WHERE key = 'group_chatter_backfilled'",
      );
      // 房主是谁看飞书连接（ImStore 建的表，这里只放用得到的一列）
      legacy.exec(
        "CREATE TABLE im_connections (owner_name TEXT NOT NULL); INSERT INTO im_connections VALUES ('rd')",
      );
      legacy.close();
      disk = new HiveDatabase(filename);
      const flags = Object.fromEntries(
        disk.getMessages("zai").map((message) => [message.id, message.via?.chatter ?? false]),
      );
      expect(flags).toEqual({
        [plain.id]: true,
        [fromOwner.id]: false,
        [atGuest.id]: true,
        [atUnknown.id]: false,
        [atAgent.id]: false,
        [answer.id]: false,
        [replyAgent.id]: false,
        [replyChatter.id]: true,
        [fromBot.id]: false,
        [web.id]: false,
      });
      expect(disk.unreadSeq("zai")).toBe(web.seq);
      // 只补一次：之后改回去不会再补
      disk.close();
      disk = undefined;
      const again = new Database(filename);
      again.exec("UPDATE messages SET meta = replace(meta, ',\"chatter\":true', '')");
      again.close();
      disk = new HiveDatabase(filename);
      expect(disk.getMessages("zai").some((message) => message.via?.chatter)).toBe(false);
    } finally {
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("updates last activity for new messages without changing participant status", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:00:00.000Z"));
      db.createMessage(human, { content: "earlier", clientMessageId: "activity-human-0" });
      db.setParticipantStatus(agentA.id, "busy");
      vi.setSystemTime(new Date("2026-11-17T10:01:00.000Z"));
      db.createMessage(agentB, { content: "earlier", clientMessageId: "activity-agent-b-0" });

      vi.setSystemTime(new Date("2026-11-17T10:05:00.000Z"));
      const first = db.createMessage(human, {
        content: "hello",
        clientMessageId: "activity-human",
      });
      expect(db.getParticipant(human.id)).toMatchObject({
        lastSeenAt: first.message.createdAt,
        lastActiveAt: first.message.createdAt,
      });
      expect(db.listParticipants("general")[0]?.id).toBe(human.id);

      vi.setSystemTime(new Date("2026-11-17T10:06:00.000Z"));
      const reply = db.createMessage(agentA, {
        content: "working",
        parentMessageId: first.message.id,
        clientMessageId: "activity-agent",
        kind: "progress",
      });
      expect(db.getParticipant(agentA.id)).toMatchObject({
        status: "busy",
        lastSeenAt: reply.message.createdAt,
      });
      expect(db.listParticipants("general")[0]?.id).toBe(agentA.id);

      vi.setSystemTime(new Date("2026-11-17T10:07:00.000Z"));
      expect(
        db.createMessage(human, { content: "retry", clientMessageId: "activity-human" }).created,
      ).toBe(false);
      expect(() =>
        db.createMessage(human, { content: "", clientMessageId: "activity-empty" }),
      ).toThrowError(HiveError);
      expect(db.getParticipant(human.id)?.lastSeenAt).toBe(first.message.createdAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the member order by activity when members reconnect after a server restart", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-05T03:18:00.000Z"));
      db.createMessage(agentB, { content: "older", clientMessageId: "order-b" });
      vi.setSystemTime(new Date("2026-12-05T03:19:00.000Z"));
      db.createMessage(agentA, { content: "newer", clientMessageId: "order-a" });
      vi.setSystemTime(new Date("2026-12-05T03:20:00.000Z"));
      const said = db.createMessage(human, { content: "newest", clientMessageId: "order-h" });
      const before = db.listParticipants("general").map((participant) => participant.username);
      expect(before).toEqual(["Alice", "agent-a", "agent-b"]);

      // Server 关闭时全部记成离线，重启后按相反的顺序陆续重连
      vi.setSystemTime(new Date("2026-12-05T03:25:00.000Z"));
      for (const participant of [human, agentA, agentB])
        db.setParticipantStatus(participant.id, "offline");
      for (const [index, username] of ["agent-b", "agent-a", "Alice"].entries()) {
        vi.setSystemTime(new Date(`2026-12-05T03:25:3${index}.000Z`));
        db.upsertParticipant({
          roomId: "general",
          username,
          type: username === "Alice" ? "human" : "agent",
        });
      }
      vi.setSystemTime(new Date("2026-12-05T03:25:40.000Z"));
      db.setParticipantStatus(agentB.id, "online");

      expect(db.listParticipants("general").map((participant) => participant.username)).toEqual(
        before,
      );
      // 在线状态照旧跟着连接走：离线多久按 lastSeenAt 算
      expect(db.getParticipant(agentB.id)).toMatchObject({
        lastSeenAt: "2026-12-05T03:25:40.000Z",
        lastActiveAt: "2026-12-05T03:18:00.000Z",
      });
      expect(db.getParticipant(human.id)?.lastActiveAt).toBe(said.message.createdAt);

      // 开始干活算活跃，干完回到在线不算
      vi.setSystemTime(new Date("2026-12-05T03:26:00.000Z"));
      db.setParticipantStatus(agentB.id, "busy");
      vi.setSystemTime(new Date("2026-12-05T03:27:00.000Z"));
      db.setParticipantStatus(agentB.id, "online");
      expect(db.getParticipant(agentB.id)?.lastActiveAt).toBe("2026-12-05T03:26:00.000Z");
      expect(db.listParticipants("general").map((participant) => participant.username)).toEqual([
        "agent-b",
        "Alice",
        "agent-a",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backfills last activity from history when the column is added to an older database", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-last-active-"));
    const filename = path.join(directory, "hive.sqlite");
    let disk: HiveDatabase | undefined;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-05T01:00:00.000Z"));
      disk = new HiveDatabase(filename);
      const rd = disk.upsertParticipant({ roomId: "build", username: "rd", type: "human" });
      const talker = disk.upsertParticipant({ roomId: "build", username: "talker", type: "agent" });
      const worker = disk.upsertParticipant({ roomId: "build", username: "worker", type: "agent" });
      const quiet = disk.upsertParticipant({ roomId: "build", username: "quiet", type: "agent" });
      vi.setSystemTime(new Date("2026-12-05T02:00:00.000Z"));
      const ask = disk.createMessage(rd, { content: "@worker 干活", clientMessageId: "bf-1" });
      vi.setSystemTime(new Date("2026-12-05T02:10:00.000Z"));
      disk.createMessage(talker, { content: "说过话", clientMessageId: "bf-2" });
      const work = disk.createInvocation({ message: ask.message, agent: worker, status: "queued" });
      disk.updateInvocation(work.invocation.id, {
        status: "running",
        startedAt: "2026-12-05T02:20:00.000Z",
      });
      // 回执、话题分隔、服务端代发的不算这个人活跃
      vi.setSystemTime(new Date("2026-12-05T02:30:00.000Z"));
      disk.createMessage(quiet, { content: "回执", clientMessageId: "bf-3", kind: "receipt" });
      disk.createMessage(rd, {
        content: "代发",
        text: serverText("topic.started", { name: "rd" }),
        clientMessageId: "bf-4",
      });
      // 之后大家重连：lastSeenAt 都是重连的时间
      vi.setSystemTime(new Date("2026-12-05T03:25:00.000Z"));
      for (const participant of [rd, talker, worker, quiet])
        disk.setParticipantStatus(participant.id, "offline");
      disk.close();
      disk = undefined;

      const legacy = new Database(filename);
      legacy.exec("ALTER TABLE participants DROP COLUMN last_active_at");
      legacy.close();
      disk = new HiveDatabase(filename);
      const active = Object.fromEntries(
        disk
          .listParticipants("build")
          .map((participant) => [participant.username, participant.lastActiveAt]),
      );
      expect(active).toEqual({
        rd: "2026-12-05T02:00:00.000Z",
        talker: "2026-12-05T02:10:00.000Z",
        worker: "2026-12-05T02:20:00.000Z",
        quiet: "2026-12-05T01:00:00.000Z",
      });
      expect(disk.listParticipants("build").map((participant) => participant.username)).toEqual([
        "worker",
        "talker",
        "rd",
        "quiet",
      ]);
    } finally {
      vi.useRealTimers();
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls back the message and last activity if attachment binding fails", () => {
    const before = db.getParticipant(human.id)?.lastSeenAt;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:05:00.000Z"));
      expect(() =>
        db.createMessage(human, {
          content: "attachment",
          clientMessageId: "activity-rollback",
          onInsert: () => {
            throw new Error("binding failed");
          },
        }),
      ).toThrowError("binding failed");
      expect(db.findMessageByClientId(human.id, "activity-rollback")).toBeUndefined();
      expect(db.getParticipant(human.id)?.lastSeenAt).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["receipt", "schedule", "topic"] as const)(
    "does not count server-generated %s messages as participant activity",
    (kind) => {
      const before = db.getParticipant(human.id)?.lastSeenAt;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-11-17T10:05:00.000Z"));
        db.createMessage(human, {
          content: "generated",
          clientMessageId: `activity-${kind}`,
          kind,
        });
        expect(db.getParticipant(human.id)?.lastSeenAt).toBe(before);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not attribute system-forwarded text to the participant's activity", () => {
    const before = db.getParticipant(human.id)?.lastSeenAt;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:05:00.000Z"));
      db.createMessage(human, {
        content: "generated",
        text: serverText("topic.started", { name: human.username }),
        clientMessageId: "activity-forwarded",
      });
      expect(db.getParticipant(human.id)?.lastSeenAt).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a room relay with its message in one transaction, once, and drops it when the room is cleared", () => {
    const relay = {
      roomId: "general",
      ownerId: human.id,
      ownerName: human.username,
      sourceRoomId: "other",
      sourceMessageId: "source-message",
      sourceInvocationId: "source-invocation",
      sourceOwnerId: "source-owner",
    };
    const forwarded = db.createMessage(agentA, {
      content: "@agent-b 转来的活",
      clientMessageId: "relay-1",
      onInsert: (messageId) => db.recordRoomRelay({ ...relay, messageId }),
    }).message;
    expect(db.getRoomRelay(forwarded.id)).toMatchObject({ ...relay, messageId: forwarded.id });
    // 同一条再记一次不覆盖
    db.recordRoomRelay({ ...relay, messageId: forwarded.id, ownerId: agentB.id });
    expect(db.getRoomRelay(forwarded.id)?.ownerId).toBe(human.id);
    expect(db.getRoomRelay("missing")).toBeUndefined();
    db.clearRoom("general");
    expect(db.getRoomRelay(forwarded.id)).toBeUndefined();
  });

  it("records who an invocation is on behalf of: the human, the relayed owner, or the upstream's", () => {
    const direct = db.createMessage(human, { content: "@agent-a go", clientMessageId: "obo-1" });
    const lead = db.createInvocation({ message: direct.message, agent: agentA, status: "queued" });
    expect(lead.invocation.onBehalfOf).toEqual({ id: human.id, name: "Alice" });
    // hive_invoke 委派下去的子任务沿用上游的
    const delegation = db.createMessage(agentA, {
      content: "@agent-b sub",
      clientMessageId: "obo-2",
      parentMessageId: direct.message.id,
      kind: "delegation",
    }).message;
    const sub = db.createInvocation({
      message: delegation,
      agent: agentB,
      status: "queued",
      parentInvocationId: lead.invocation.id,
    }).invocation;
    expect(sub).toMatchObject({ requesterType: "agent", onBehalfOf: { id: human.id } });
    // 替房主从别的房间转来的：发起方是 Agent，实际替房主做
    const relayed = db.createMessage(agentA, {
      content: "@agent-b 转来的活",
      clientMessageId: "obo-3",
      onInsert: (messageId) =>
        db.recordRoomRelay({
          messageId,
          roomId: "general",
          ownerId: human.id,
          ownerName: human.username,
          sourceRoomId: "other",
          sourceMessageId: "source-message",
          sourceInvocationId: "source-invocation",
          sourceOwnerId: "source-owner",
        }),
    }).message;
    const forwarded = db.createInvocation({ message: relayed, agent: agentB, status: "queued" });
    expect(forwarded.invocation).toMatchObject({
      requesterType: "agent",
      onBehalfOf: { id: human.id, name: "Alice" },
    });
    // 没有人发起的 Agent 对话：没有这一项
    const chat = db.createMessage(agentA, { content: "@agent-b hi", clientMessageId: "obo-4" });
    expect(
      db.createInvocation({ message: chat.message, agent: agentB, status: "queued" }).invocation
        .onBehalfOf,
    ).toBeUndefined();
  });

  it("backfills onBehalfOf for invocations written before the column existed", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-on-behalf-"));
    const filename = path.join(directory, "hive.sqlite");
    let disk: HiveDatabase | undefined;
    try {
      disk = new HiveDatabase(filename);
      const rd = disk.upsertParticipant({ roomId: "zai", username: "rd", type: "human" });
      const lead = disk.upsertParticipant({ roomId: "zai", username: "rd-claude", type: "agent" });
      const helper = disk.upsertParticipant({ roomId: "zai", username: "helper", type: "agent" });
      const courier = disk.upsertParticipant({ roomId: "zai", username: "courier", type: "agent" });
      const relayed = disk.createMessage(courier, {
        content: "@rd-claude 转来的活",
        clientMessageId: "legacy-relay",
        onInsert: (messageId) =>
          disk!.recordRoomRelay({
            messageId,
            roomId: "zai",
            ownerId: rd.id,
            ownerName: "rd",
            sourceRoomId: "build",
            sourceMessageId: "source-message",
            sourceInvocationId: "source-invocation",
            sourceOwnerId: "source-owner",
          }),
      }).message;
      const root = disk.createInvocation({ message: relayed, agent: lead, status: "queued" });
      const level1 = disk.createMessage(lead, {
        content: "@helper sub",
        clientMessageId: "legacy-sub",
        parentMessageId: relayed.id,
        kind: "delegation",
      }).message;
      const child = disk.createInvocation({
        message: level1,
        agent: helper,
        status: "queued",
        parentInvocationId: root.invocation.id,
      });
      const level2 = disk.createMessage(helper, {
        content: "@rd-claude back",
        clientMessageId: "legacy-sub-2",
        parentMessageId: level1.id,
      }).message;
      const grandchild = disk.createInvocation({
        message: level2,
        agent: lead,
        status: "queued",
        parentInvocationId: child.invocation.id,
      });
      const direct = disk.createMessage(rd, { content: "@helper x", clientMessageId: "legacy-h" });
      const human = disk.createInvocation({
        message: direct.message,
        agent: helper,
        status: "queued",
      });
      const chat = disk.createMessage(lead, { content: "@helper hi", clientMessageId: "legacy-a" });
      const agentsOnly = disk.createInvocation({
        message: chat.message,
        agent: helper,
        status: "queued",
      });
      disk.close();
      disk = undefined;
      const legacy = new Database(filename);
      legacy.exec(
        "ALTER TABLE invocations DROP COLUMN on_behalf_of_id; ALTER TABLE invocations DROP COLUMN on_behalf_of_name",
      );
      legacy.close();
      disk = new HiveDatabase(filename);
      const owner = { id: rd.id, name: "rd" };
      expect(disk.getInvocation(root.invocation.id)?.onBehalfOf).toEqual(owner);
      expect(disk.getInvocation(child.invocation.id)?.onBehalfOf).toEqual(owner);
      expect(disk.getInvocation(grandchild.invocation.id)?.onBehalfOf).toEqual(owner);
      expect(disk.getInvocation(human.invocation.id)?.onBehalfOf).toEqual(owner);
      expect(disk.getInvocation(agentsOnly.invocation.id)?.onBehalfOf).toBeUndefined();
    } finally {
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("makes clientMessageId idempotent", () => {
    const first = db.createMessage(human, { content: "hello", clientMessageId: "same" });
    const second = db.createMessage(human, { content: "changed", clientMessageId: "same" });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.message.id).toBe(first.message.id);
    expect(second.message.content).toBe("hello");
  });

  it("records a quote only for a live message in the same room and drops it on recall", () => {
    const original = db.createMessage(agentA, {
      content: "原回复",
      clientMessageId: "q-1",
    }).message;
    const quoting = db.createMessage(human, {
      content: "> #1 · agent-a\n> 原回复\n\n接着说",
      clientMessageId: "q-2",
      quotedMessageId: original.id,
    }).message;
    expect(quoting.quote).toEqual({
      messageId: original.id,
      seq: original.seq,
      senderName: "agent-a",
    });
    expect(db.getMessage(quoting.id)?.quote).toEqual(quoting.quote);

    // 别的房间的、已撤回的、不存在的：当作没引用，消息照常发出
    const elsewhere = db.upsertParticipant({ roomId: "other", username: "Bob", type: "human" });
    const foreign = db.createMessage(elsewhere, { content: "x", clientMessageId: "q-3" }).message;
    const gone = db.createMessage(human, { content: "gone", clientMessageId: "q-4" }).message;
    db.deleteMessage(human, gone.id);
    for (const [index, quotedMessageId] of [
      foreign.id,
      gone.id,
      "00000000-0000-4000-8000-000000000009",
    ].entries()) {
      const sent = db.createMessage(human, {
        content: "hi",
        clientMessageId: `q-skip-${index}`,
        quotedMessageId,
      });
      expect(sent.created).toBe(true);
      expect(sent.message.quote).toBeUndefined();
    }

    // 引用它的消息撤回后，引用关系一起清掉
    expect(db.deleteMessage(human, quoting.id).quote).toBeUndefined();
  });

  it("lets only the sender recall a message and purges its content", () => {
    const { message } = db.createMessage(human, {
      content: "@agent-a 密钥是 sk-secret",
      clientMessageId: "recall-1",
    });
    db.createMessage(agentA, { content: "after", clientMessageId: "recall-2" });

    expect(() => db.deleteMessage(agentA, message.id)).toThrowError(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() => db.deleteMessage(human, "00000000-0000-4000-8000-000000000000")).toThrowError(
      expect.objectContaining({ code: "MESSAGE_NOT_FOUND" }),
    );
    const other = db.upsertParticipant({ roomId: "other", username: "Alice", type: "human" });
    expect(() => db.deleteMessage(other, message.id)).toThrowError(
      expect.objectContaining({ code: "MESSAGE_NOT_FOUND" }),
    );

    const recalled = db.deleteMessage(human, message.id);
    expect(recalled).toMatchObject({ id: message.id, seq: message.seq, content: "", mentions: [] });
    expect(recalled.deletedAt).toBeTruthy();
    expect(db.deleteMessage(human, message.id).deletedAt).toBe(recalled.deletedAt);

    // seq 占位保留，正文已从库中清除
    expect(db.getMessages("general").map((entry) => [entry.seq, entry.content])).toEqual([
      [message.seq, ""],
      [message.seq + 1, "after"],
    ]);
    expect(db.latestSeq("general")).toBe(message.seq + 1);
  });

  it("does not cap how deep a reply chain can go", () => {
    vi.useFakeTimers();
    // 转交深度上限已取消（rd #6608）：分批推进时间避开每分钟条数，链条可以一直往下接
    let tail = db.createMessage(human, { content: "start", clientMessageId: "hop-root" }).message;
    for (let hop = 1; hop <= 120; hop += 1) {
      vi.advanceTimersByTime(10_000);
      tail = db.createMessage(hop % 2 ? agentA : agentB, {
        content: `hop ${hop}`,
        clientMessageId: `hop-${hop}`,
        parentMessageId: tail.id,
      }).message;
    }
    expect(tail.hopCount).toBe(120);
    vi.useRealTimers();
  });

  describe("pingPongRun", () => {
    const send = (sender: Participant, id: string, parent?: string, extra = {}) => {
      vi.advanceTimersByTime(10_000);
      return db.createMessage(sender, {
        content: id,
        clientMessageId: id,
        ...(parent ? { parentMessageId: parent } : {}),
        ...extra,
      }).message;
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("counts alternating messages between the same pair back to the human", () => {
      let tail = send(human, "pp-root");
      for (let index = 1; index <= 6; index += 1) {
        tail = send(index % 2 ? agentA : agentB, `pp-${index}`, tail.id);
      }
      expect(db.pingPongRun(tail, agentB.id, agentA.id, 100)).toBe(6);
      // cap 封顶，不会把整条链都走一遍
      expect(db.pingPongRun(tail, agentB.id, agentA.id, 4)).toBe(4);
    });

    it("breaks at a third agent, a delegation, a receipt or a message with attachments", () => {
      const agentC = db.upsertParticipant({
        roomId: "general",
        username: "agent-c",
        type: "agent",
      });
      const root = send(human, "br-root");
      const third = send(agentC, "br-c", root.id);
      let tail = send(agentA, "br-a1", third.id);
      tail = send(agentB, "br-b1", tail.id);
      expect(db.pingPongRun(tail, agentB.id, agentA.id, 100)).toBe(2);

      const delegation = send(agentA, "br-delegate", root.id, { kind: "delegation" });
      tail = send(agentB, "br-b2", delegation.id);
      expect(db.pingPongRun(tail, agentB.id, agentA.id, 100)).toBe(1);

      const withFile = send(agentA, "br-file", root.id, {
        attachments: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            name: "report.md",
            mime: "text/markdown",
            size: 10,
            kind: "text",
            sha256: "a".repeat(64),
          },
        ],
      });
      tail = send(agentB, "br-b3", withFile.id);
      tail = send(agentA, "br-a3", tail.id);
      expect(db.pingPongRun(tail, agentA.id, agentB.id, 100)).toBe(2);
    });

    it("treats a whiteboard update by either agent as real output", () => {
      let tail = send(human, "wb-root");
      for (let index = 1; index <= 4; index += 1) {
        tail = send(index % 2 ? agentA : agentB, `wb-${index}`, tail.id);
      }
      vi.advanceTimersByTime(10_000);
      db.upsertWhiteboardEntry(agentA, { key: "wb", slot: "in_progress", summary: "做到一半" });
      tail = send(agentA, "wb-5", tail.id);
      expect(db.pingPongRun(tail, agentA.id, agentB.id, 100)).toBe(1);
    });
  });

  it("claims a subtask receipt exactly once and lists receipts still owed", () => {
    const root = db.createMessage(human, {
      content: "@agent-a go",
      clientMessageId: "c-root",
    }).message;
    const delegation = db.createMessage(agentA, {
      content: "@agent-b sub",
      clientMessageId: "c-delegate",
      parentMessageId: root.id,
      kind: "delegation",
    }).message;
    expect(delegation.kind).toBe("delegation");
    const parent = db.createInvocation({
      message: root,
      agent: agentA,
      status: "queued",
    }).invocation;
    const child = db.createInvocation({
      message: delegation,
      agent: agentB,
      status: "queued",
      parentInvocationId: parent.id,
      continuation: "pending",
    }).invocation;
    expect(child).toMatchObject({
      requesterId: agentA.id,
      parentInvocationId: parent.id,
      continuation: "pending",
    });
    expect(db.invocationAncestors(child.id).map((invocation) => invocation.id)).toEqual([
      parent.id,
    ]);
    // 还没结束的子任务不欠回执
    expect(db.listPendingContinuations()).toEqual([]);
    db.updateInvocation(child.id, { status: "completed" });
    expect(db.listPendingContinuations().map((invocation) => invocation.id)).toEqual([child.id]);

    expect(db.claimContinuation(child.id, "consumed")).toBe(true);
    expect(db.claimContinuation(child.id, "delivered")).toBe(false);
    expect(db.listPendingContinuations()).toEqual([]);
  });

  it("assigns session lanes: delegations open a lane, rework and receipts reuse it", () => {
    const ask = (sender: Participant, content: string, extra: Record<string, unknown> = {}) =>
      db.createMessage(sender, { content, clientMessageId: `c-${content}`, ...extra }).message;
    const root = ask(human, "@agent-a build it");
    const lead = db.createInvocation({ message: root, agent: agentA, status: "queued" }).invocation;
    expect(lead.laneKey).toBe("main");

    const delegation = ask(agentA, "@agent-b part 1", {
      parentMessageId: root.id,
      kind: "delegation",
    });
    const sub = db.createInvocation({
      message: delegation,
      agent: agentB,
      status: "queued",
      parentInvocationId: lead.id,
    }).invocation;
    expect(sub.laneKey).toBe(sub.id);

    // 子任务回执回到委派方自己那一道（主道）
    const receipt = ask(agentB, "@agent-a receipt", {
      parentMessageId: delegation.id,
      kind: "receipt",
    });
    const back = db.createInvocation({
      message: receipt,
      agent: agentA,
      status: "queued",
      parentInvocationId: sub.id,
    }).invocation;
    expect(back.laneKey).toBe("main");

    // 委派方接着同一件活再派「返修」：沿用子任务原来那一道
    const rework = ask(agentA, "@agent-b fix it", {
      parentMessageId: receipt.id,
      kind: "delegation",
    });
    const again = db.createInvocation({
      message: rework,
      agent: agentB,
      status: "queued",
      parentInvocationId: back.id,
    }).invocation;
    expect(again.laneKey).toBe(sub.id);

    // 人另起一件活，再派出去的是新的一道
    const other = ask(human, "@agent-a another thing");
    const lead2 = db.createInvocation({
      message: other,
      agent: agentA,
      status: "queued",
    }).invocation;
    const fresh = db.createInvocation({
      message: ask(agentA, "@agent-b part 2", { parentMessageId: other.id, kind: "delegation" }),
      agent: agentB,
      status: "queued",
      parentInvocationId: lead2.id,
    }).invocation;
    expect(fresh.laneKey).toBe(fresh.id);

    // 人直接回复子任务里 Agent 发的消息：进那一道
    const delivered = ask(agentB, "done part 1", { parentMessageId: delegation.id });
    const followUp = db.createInvocation({
      message: ask(human, "@agent-b tweak", { replyToMessageId: delivered.id }),
      agent: agentB,
      status: "queued",
    }).invocation;
    expect(followUp.laneKey).toBe(sub.id);
    // 普通 @ 是主道
    const plain = db.createInvocation({
      message: ask(human, "@agent-b hi"),
      agent: agentB,
      status: "queued",
    }).invocation;
    expect(plain.laneKey).toBe("main");
  });

  it("keeps the usage ledger across retries and room clears, and splits it by agent, day and model", () => {
    const usage = (model: string, write: number, read: number) => ({
      model,
      inputTokens: 10,
      cacheWriteTokens: write,
      cacheReadTokens: read,
      outputTokens: 5,
      requests: 2,
      peakContextTokens: write + read + 10,
      peakCacheWriteTokens: write,
    });
    const first = db.createMessage(human, {
      content: "@agent-a a",
      clientMessageId: "u-1",
    }).message;
    const second = db.createMessage(human, {
      content: "@agent-b b",
      clientMessageId: "u-2",
    }).message;
    const a = db.createInvocation({ message: first, agent: agentA, status: "queued" }).invocation;
    const b = db.createInvocation({ message: second, agent: agentB, status: "queued" }).invocation;
    db.recordUsage(a, usage("claude-opus-5-5", 1_000, 0), "2026-10-30T10:00:00.000Z");
    // 同一调用再次上报（重试）覆盖而不是重复计数
    db.recordUsage(a, usage("claude-opus-5-5", 300_000, 0), "2026-10-31T10:00:00.000Z");
    db.recordUsage(b, usage("gpt-6-astra", 0, 50_000), "2026-10-31T11:00:00.000Z");
    expect(db.getInvocation(a.id)?.usage?.cacheWriteTokens).toBe(300_000);

    db.clearRoom("general");
    const summary = db.usageSummary("general", "2026-10-01T00:00:00.000Z", 200_000);
    expect(summary.totals).toMatchObject({
      turns: 2,
      cacheWriteTokens: 300_000,
      cacheReadTokens: 50_000,
      largeCacheWrites: 1,
    });
    expect(summary.agents.map((agent) => agent.agentName)).toEqual(["agent-b", "agent-a"]);
    expect(summary.cells.map((cell) => [cell.model, cell.turns])).toEqual([
      ["gpt-6-astra", 1],
      ["claude-opus-5-5", 1],
    ]);
    expect(summary.recent[0]?.invocationId).toBe(b.id);
    expect(db.usageSummary("general", "2026-11-01T00:00:00.000Z", 200_000).totals.turns).toBe(0);
    // 成员列表要的「最近一轮用的模型」：清空房间后照样查得到，没记过的是 undefined
    expect(db.latestUsageModel(agentA.id)).toEqual({
      id: "claude-opus-5-5",
      at: "2026-10-30T10:00:00.000Z",
    });
    expect(db.latestUsageModel(agentB.id)?.id).toBe("gpt-6-astra");
    expect(db.latestUsageModel("00000000-0000-4000-8000-00000000dead")).toBeUndefined();
  });

  it("finds an agent's latest turn with context in the current topic, to restore it after a restart", () => {
    const message = db.createMessage(human, {
      content: "@agent-a c",
      clientMessageId: "c-1",
    }).message;
    const invocation = db.createInvocation({ message, agent: agentA, status: "queued" }).invocation;
    const turn = (at: string, lastContextTokens?: number) => ({
      inputTokens: 1,
      cacheWriteTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 1,
      requests: 1,
      peakContextTokens: 101,
      peakCacheWriteTokens: 100,
      firstRequestAt: at,
      ...(lastContextTokens ? { lastContextTokens, lastRequestAt: at, cacheTtlMs: 3_600_000 } : {}),
    });
    db.recordUsage(
      invocation,
      turn("2026-10-31T10:00:00.000Z", 50_000),
      "2026-10-31T10:00:01.000Z",
    );
    // 后一轮没带上下文（旧版 Bridge）：取前面带了的那轮
    db.recordUsage(invocation, turn("2026-10-31T10:05:00.000Z"), "2026-10-31T10:05:01.000Z");
    expect(db.latestContextUsage(agentA.id, "general")).toMatchObject({
      lastContextTokens: 50_000,
      lastRequestAt: "2026-10-31T10:00:00.000Z",
    });
    expect(db.latestContextUsage(agentB.id, "general")).toBeUndefined();
    expect(db.latestContextUsage(agentA.id, "other")).toBeUndefined();

    // 开新话题：之前的属于旧会话，不再算
    db.createMessage(human, { content: "开启新话题", clientMessageId: "t-1", kind: "topic" });
    expect(db.latestContextUsage(agentA.id, "general")).toBeUndefined();
    const later = new Date(Date.now() + 60_000).toISOString();
    db.recordUsage(invocation, turn(later, 80_000), later);
    expect(db.latestContextUsage(agentA.id, "general")?.lastContextTokens).toBe(80_000);
  });

  it("keeps each retry of an invocation as its own ledger row and migrates the old ledger", () => {
    const message = db.createMessage(human, {
      content: "@agent-a r",
      clientMessageId: "r-1",
    }).message;
    const invocation = db.createInvocation({ message, agent: agentA, status: "queued" }).invocation;
    const turn = (firstRequestAt: string) => ({
      inputTokens: 1,
      cacheWriteTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 1,
      requests: 1,
      peakContextTokens: 101,
      peakCacheWriteTokens: 100,
      firstRequestAt,
      outcome: "failed" as const,
    });
    db.recordUsage(invocation, turn("2026-10-31T10:00:00.000Z"), "2026-10-31T10:00:01.000Z");
    // 同一回合断线重发：只记一次
    db.recordUsage(invocation, turn("2026-10-31T10:00:00.000Z"), "2026-10-31T10:00:02.000Z");
    db.recordUsage(invocation, turn("2026-10-31T10:01:00.000Z"), "2026-10-31T10:01:01.000Z");
    expect(db.usageSummary("general", "2026-10-01T00:00:00.000Z", 200_000).totals.turns).toBe(2);
  });

  it("migrates a ledger keyed by invocation to per-turn rows", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-usage-migrate-"));
    const file = path.join(directory, "hive.sqlite");
    const first = new HiveDatabase(file);
    const alice = first.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    const agent = first.upsertParticipant({ roomId: "general", username: "a", type: "agent" });
    const message = first.createMessage(alice, { content: "@a x", clientMessageId: "m" }).message;
    const invocation = first.createInvocation({ message, agent, status: "queued" }).invocation;
    first.close();
    // 模拟旧版账本：以调用 ID 为主键
    const raw = new Database(file);
    raw.exec(`DROP TABLE agent_usage;
      CREATE TABLE agent_usage (invocation_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
        message_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, model TEXT,
        usage TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX agent_usage_room ON agent_usage(room_id, created_at);`);
    raw.prepare("INSERT INTO agent_usage VALUES (?, 'general', ?, ?, 'a', NULL, ?, ?)").run(
      invocation.id,
      message.id,
      agent.id,
      JSON.stringify({
        inputTokens: 1,
        cacheWriteTokens: 0,
        cacheReadTokens: 2,
        outputTokens: 3,
        requests: 1,
        peakContextTokens: 3,
        peakCacheWriteTokens: 0,
      }),
      "2026-10-31T09:00:00.000Z",
    );
    raw.close();
    const reopened = new HiveDatabase(file);
    try {
      expect(
        reopened.usageSummary("general", "2026-10-01T00:00:00.000Z", 200_000).totals,
      ).toMatchObject({ turns: 1, cacheReadTokens: 2 });
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("treats agents created before the built-in Pi was renamed to Bee as bee", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-bee-rename-"));
    const file = path.join(directory, "hive.sqlite");
    const first = new HiveDatabase(file);
    const agent = first.createLocalAgent({
      provider: "bee",
      name: "worker",
      access: "read-only",
      cwd: null,
      model: null,
    });
    first.upsertParticipant({
      roomId: "general",
      username: "worker",
      type: "agent",
      provider: "bee",
    });
    first.close();
    // 改名前的库：provider、头像都写的是 pi
    const raw = new Database(file);
    raw
      .prepare("UPDATE local_agents SET provider = 'pi', avatar = 'pi' WHERE id = ?")
      .run(agent.id);
    raw.prepare("UPDATE participants SET provider = 'pi' WHERE username = 'worker'").run();
    raw.close();
    const reopened = new HiveDatabase(file);
    try {
      expect(reopened.listLocalAgents()).toEqual([
        expect.objectContaining({ id: agent.id, provider: "bee", avatar: "bee" }),
      ]);
      const check = new Database(file, { readonly: true });
      expect(
        check.prepare("SELECT provider FROM participants WHERE username = 'worker'").get(),
      ).toEqual({ provider: "bee" });
      check.close();
      // 改名前起的 Bridge 重连时还报 pi：新加入和再次加入都记成 bee
      expect(
        reopened.upsertParticipant({
          roomId: "general",
          username: "worker",
          type: "agent",
          provider: "pi",
        }).provider,
      ).toBe("bee");
      expect(
        reopened.upsertParticipant({
          roomId: "general",
          username: "worker-2",
          type: "agent",
          provider: "pi",
        }).provider,
      ).toBe("bee");
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("limits each agent's replies per minute", () => {
    const root = db.createMessage(human, { content: "root", clientMessageId: "rate-root" }).message;
    for (let index = 0; index < LIMITS.maxAgentRepliesPerMinute; index += 1) {
      db.createMessage(agentA, {
        content: `reply ${index}`,
        clientMessageId: `rate-${index}`,
        parentMessageId: root.id,
      });
    }
    expect(() =>
      db.createMessage(agentA, {
        content: "one too many",
        clientMessageId: "rate-over",
        parentMessageId: root.id,
      }),
    ).toThrowError(/每分钟上限/);
  });

  it("tells a rate-limited sender when the first counted reply leaves the inclusive window", () => {
    vi.useFakeTimers();
    try {
      const root = db.createMessage(human, { content: "root", clientMessageId: "root" }).message;
      const send = (id: string) =>
        db.createMessage(agentA, { content: id, clientMessageId: id, parentMessageId: root.id });
      send("oldest");
      vi.advanceTimersByTime(20_000);
      for (let i = 1; i < LIMITS.maxAgentRepliesPerMinute; i++) send(`msg-${i}`);
      const blocked = (retryAfterMs: number) =>
        expect(() => send("final")).toThrowError(
          expect.objectContaining({ code: "RATE_LIMIT", retryAfterMs }),
        );
      blocked(40_001);
      vi.advanceTimersByTime(40_000);
      blocked(1);
      vi.advanceTimersByTime(1);
      expect(send("final").created).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cap the agent messages in one trace", () => {
    vi.useFakeTimers();
    const root = db.createMessage(human, {
      content: "root",
      clientMessageId: "trace-root",
    }).message;
    // 旧版一条链最多 40 条 Agent 消息，长委派链会被拦下（rd #6608）
    for (let index = 0; index < 120; index += 1) {
      vi.advanceTimersByTime(10_000);
      db.createMessage(index % 2 ? agentA : agentB, {
        content: `reply ${index}`,
        clientMessageId: `trace-${index}`,
        parentMessageId: root.id,
      });
    }
    expect(db.getMessages("general").filter((m) => m.traceId === root.traceId)).toHaveLength(121);
    vi.useRealTimers();
  });

  it("does not count server-sent receipts toward the delegate's per-minute limit", () => {
    const root = db.createMessage(human, { content: "root", clientMessageId: "rr-root" }).message;
    for (let index = 0; index < LIMITS.maxAgentRepliesPerMinute; index += 1) {
      db.createMessage(agentB, {
        content: `receipt ${index}`,
        clientMessageId: `rr-receipt-${index}`,
        parentMessageId: root.id,
        kind: "receipt",
      });
    }
    // 回执不算 agent-b 自己发言：它仍能照常回复，回执本身也不受每分钟条数限制
    expect(() =>
      db.createMessage(agentB, {
        content: "own reply",
        clientMessageId: "rr-own",
        parentMessageId: root.id,
      }),
    ).not.toThrow();
  });

  it("preserves the token and message history across a database restart", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-db-test-"));
    const filename = path.join(directory, "hive.sqlite");
    const first = new HiveDatabase(filename);
    const member = first.upsertParticipant({
      roomId: "restart-room",
      username: "Restart User",
      type: "human",
    });
    const token = first.getOrCreateToken();
    first.createMessage(member, { content: "persistent", clientMessageId: "persistent-1" });
    first.close();

    const second = new HiveDatabase(filename);
    expect(second.getOrCreateToken()).toBe(token);
    expect(second.getMessages("restart-room").map((message) => message.content)).toEqual([
      "persistent",
    ]);
    expect(second.listParticipants("restart-room")[0]?.status).toBe("offline");
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps an Agent's MCP inbox cursor across a database restart", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-db-inbox-"));
    const filename = path.join(directory, "hive.sqlite");
    const first = new HiveDatabase(filename);
    const agent = first.upsertParticipant({ roomId: "general", username: "helper", type: "agent" });
    expect(first.getInboxCursor(agent.id)).toBeUndefined();
    first.setInboxCursor(agent.id, 42);
    first.close();

    // 重连时按房间 + 用户名复用同一个参与者 id，游标随之找回
    const second = new HiveDatabase(filename);
    const rejoined = second.upsertParticipant({
      roomId: "general",
      username: "helper",
      type: "agent",
    });
    expect(rejoined.id).toBe(agent.id);
    expect(second.getInboxCursor(rejoined.id)).toBe(42);
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("seeds the general room and registers implicit rooms from existing data", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-db-rooms-"));
    const filename = path.join(directory, "hive.sqlite");
    const first = new HiveDatabase(filename);
    const member = first.upsertParticipant({
      roomId: "implicit-room",
      username: "Old User",
      type: "human",
    });
    first.createMessage(member, { content: "legacy", clientMessageId: "legacy-1" });
    first.close();

    const second = new HiveDatabase(filename);
    const roomIds = second.listRooms().map((room) => room.id);
    expect(roomIds).toContain("general");
    expect(roomIds).toContain("implicit-room");
    const implicit = second.getRoom("implicit-room");
    expect(implicit).toMatchObject({ name: "implicit-room", latestSeq: 1, onlineCount: 0 });
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates rooms explicitly and rejects duplicate ids", () => {
    const room = db.createRoom({ id: "frontend", name: "前端协作", createdBy: "Alice" });
    expect(room).toMatchObject({
      id: "frontend",
      name: "前端协作",
      createdBy: "Alice",
      onlineCount: 0,
      latestSeq: 0,
    });
    expect(() => db.createRoom({ id: "frontend" })).toThrowError(HiveError);
    expect(db.ensureRoom("frontend")).toMatchObject({ created: false });
    expect(db.ensureRoom("backend", "Bob").created).toBe(true);
  });

  it("keeps same-id room creation times distinct across repeated recreation, restart and clock rollback", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-room-created-"));
    const filename = path.join(directory, "test.sqlite");
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    vi.setSystemTime(now);
    let disk = new HiveDatabase(filename);
    try {
      for (let generation = 0; generation < 4; generation++) {
        if (generation === 2) {
          disk.close();
          disk = new HiveDatabase(filename);
        }
        if (generation === 3) vi.setSystemTime(now - 1_000);
        const room = disk.createRoom({ id: "dev" });
        expect(room.createdAt).toBe(new Date(now + generation).toISOString());
        disk.deleteRoomRecords("dev");
      }
      expect(disk.createRoom({ id: "other" }).createdAt).toBe(new Date().toISOString());
      vi.setSystemTime(now + 1_000);
      expect(disk.createRoom({ id: "dev" }).createdAt).toBe(new Date().toISOString());
    } finally {
      vi.useRealTimers();
      disk.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("renames, archives, and restores rooms while protecting the default room", () => {
    db.createRoom({ id: "frontend" });
    expect(db.updateRoom("frontend", { name: "前端" }).name).toBe("前端");

    const archived = db.updateRoom("frontend", { archived: true });
    expect(archived.archivedAt).toBeTruthy();
    expect(db.listRooms().map((room) => room.id)).not.toContain("frontend");
    expect(db.listRooms(true).map((room) => room.id)).toContain("frontend");

    const restored = db.updateRoom("frontend", { archived: false });
    expect(restored.archivedAt).toBeUndefined();
    expect(db.listRooms().map((room) => room.id)).toContain("frontend");

    expect(() => db.updateRoom("missing-room", { name: "x" })).toThrowError(/房间不存在/);
    expect(() => db.updateRoom("general", { archived: true })).toThrowError(/默认房间不能归档/);
  });

  it("tracks online counts and latest seq per room", () => {
    expect(db.getRoom("general")).toMatchObject({ onlineCount: 3, latestSeq: 0 });
    db.createMessage(human, { content: "hi", clientMessageId: "room-stats-1" });
    expect(db.getRoom("general")?.latestSeq).toBeGreaterThan(0);
    db.setParticipantStatus(human.id, "offline");
    expect(db.onlineCount("general")).toBe(2);
    expect(db.getRoom("general")?.onlineCount).toBe(2);
  });

  it("strips control and bidi characters from message content", () => {
    const { message } = db.createMessage(human, {
      content: "hi\u202e @agent-a\u0007 go",
      clientMessageId: "unsafe-1",
    });
    expect(message.content).toBe("hi @agent-a go");
    expect(message.mentions).toEqual(["agent-a"]);
    expect(() =>
      db.createMessage(human, { content: "\u0000\u202e", clientMessageId: "unsafe-2" }),
    ).toThrowError(expect.objectContaining({ code: "EMPTY_MESSAGE" }));
  });

  it("counts consecutive agent turns since the last human message and honours extensions", () => {
    db.createMessage(human, { content: "start", clientMessageId: "h1" });
    db.createMessage(agentA, { content: "one", clientMessageId: "a1" });
    db.createMessage(agentB, { content: "two", clientMessageId: "b1" });
    // 进度和子任务回执不占轮数
    db.createMessage(agentA, { content: "进度", clientMessageId: "a-progress", kind: "progress" });
    db.createMessage(agentB, { content: "回执", clientMessageId: "b-receipt", kind: "receipt" });
    expect(db.agentTurnBudget("general")).toEqual({
      used: 2,
      limit: LIMITS.maxConsecutiveAgentTurns,
    });
    expect(db.extendAgentTurns("general", 3)).toBe(3);
    expect(db.extendAgentTurns("general", 2)).toBe(5);
    expect(db.agentTurnBudget("general").limit).toBe(LIMITS.maxConsecutiveAgentTurns + 5);
    // 人一发言，计数和追加额度都重新开始
    db.createMessage(human, { content: "继续", clientMessageId: "h2" });
    expect(db.agentTurnBudget("general")).toEqual({
      used: 0,
      limit: LIMITS.maxConsecutiveAgentTurns,
    });
  });

  it("Feishu group chatter synced without @ the bot doesn't reset agent turns or extensions", () => {
    db.createMessage(human, { content: "start", clientMessageId: "p-h1" });
    db.createMessage(agentA, { content: "one", clientMessageId: "p-a1" });
    expect(db.extendAgentTurns("general", 3)).toBe(3);
    // 群里没 @ 机器人的闲聊只是记下来：不算人在跟 Agent 说话
    db.createMessage(human, {
      content: "明天开会",
      clientMessageId: "p-h2",
      via: { channel: "feishu", passive: true },
    });
    expect(db.agentTurnBudget("general")).toEqual({
      used: 1,
      limit: LIMITS.maxConsecutiveAgentTurns + 3,
    });
    // 群里别的机器人在接 Agent 的话（唤醒了 Agent、不是 passive）：也不算人在场
    db.createMessage(human, {
      content: "@agent-a 留存降了 3%",
      clientMessageId: "p-bot",
      via: { channel: "feishu", bot: true },
    });
    expect(db.agentTurnBudget("general")).toEqual({
      used: 1,
      limit: LIMITS.maxConsecutiveAgentTurns + 3,
    });
    // 经飞书 @ 了机器人的照常算人发言
    db.createMessage(human, {
      content: "@agent-a 继续",
      clientMessageId: "p-h3",
      via: { channel: "feishu" },
    });
    expect(db.agentTurnBudget("general")).toEqual({
      used: 0,
      limit: LIMITS.maxConsecutiveAgentTurns,
    });
  });

  it("部分停止的调研题在重启和同轮恢复后仍失效，真正结束或换轮才释放旧键", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-deferred-stop-"));
    const filename = path.join(directory, "hive.sqlite");
    let disk = new HiveDatabase(filename);
    try {
      const user = disk.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
      const agent = disk.upsertParticipant({
        roomId: "general",
        username: "helper",
        type: "agent",
      });
      const start = (clientMessageId: string) => {
        const message = disk.createMessage(user, {
          clientMessageId,
          content: "@helper 评估",
        }).message;
        const { invocation } = disk.createInvocation({ message, agent, status: "queued" });
        return disk.updateInvocation(invocation.id, { status: "running" });
      };
      const first = start("request");
      const other = start("steer");
      const draft = {
        id: crypto.randomUUID(),
        clientMessageId: "original",
        question: "不再需要的题干",
      };
      disk.setDeferredQuestion(first, draft);
      disk.setDeferredQuestion(first, draft, "duplicate");
      disk.updateInvocation(first.id, { status: "cancelling" });
      disk.close();
      disk = new HiveDatabase(filename);
      const raw = () =>
        disk
          .connection()
          .prepare("SELECT deferred_question FROM invocations WHERE id = ?")
          .pluck()
          .get(first.id);
      expect(raw()).not.toContain(draft.question);
      for (const status of ["cancelling", "timed_out", "running"] as const) {
        const current = disk.updateInvocation(first.id, { status });
        expect(disk.questionStopped(current)).toBe(true);
        expect(disk.deferredQuestion(current)).toBeUndefined();
        for (const clientMessageId of ["original", "duplicate"]) {
          expect(() => disk.setDeferredQuestion(other, { ...draft, clientMessageId })).toThrow(
            expect.objectContaining({ code: "CLIENT_MESSAGE_ID_IN_USE" }),
          );
        }
      }
      const retry = disk.updateInvocation(first.id, {
        status: "running",
        attempts: first.attempts + 1,
      });
      expect(raw()).toBeNull();
      expect(disk.questionStopped(retry)).toBe(false);
      disk.setDeferredQuestion(retry, draft);
      disk.updateInvocation(retry.id, { status: "cancelled" });
      expect(raw()).toBeNull();
      disk.setDeferredQuestion(other, draft);
      expect(disk.deferredQuestion(other)?.id).toBe(draft.id);
    } finally {
      disk.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("creates one invocation per message and agent and counts pair turns", () => {
    const { message } = db.createMessage(agentA, {
      content: "@agent-b help",
      clientMessageId: "pair-1",
    });
    const first = db.createInvocation({ message, agent: agentB, status: "queued" });
    const again = db.createInvocation({ message, agent: agentB, status: "queued" });
    expect(first.created).toBe(true);
    expect(again).toEqual({ invocation: first.invocation, created: false });
    expect(db.pairTurnsToday("general", agentA.id, agentB.id)).toBe(1);
    const updated = db.updateInvocation(first.invocation.id, {
      status: "running",
      progress: "执行命令",
    });
    expect(updated).toMatchObject({ status: "running", progress: "执行命令" });
    expect(db.updateInvocation(first.invocation.id, { progress: null }).progress).toBeUndefined();
  });

  it("clears rooms by archiving the entire current board and preserves old history and other rooms", () => {
    const old = db.upsertWhiteboardEntry(agentA, {
      key: "old",
      slot: "ready",
      summary: "old history",
    }).entry;
    const oldHistory = db.changeWhiteboardArchive("general", [old], true);
    const other = db.upsertParticipant({ roomId: "other", username: "Alice", type: "human" });
    const foreign = db.upsertWhiteboardEntry(other, {
      key: "foreign",
      slot: "ready",
      summary: "other room",
    }).entry;
    for (let index = 0; index < 201; index += 1)
      db.upsertWhiteboardEntry(agentA, { key: `clear-${index}`, slot: "ready", summary: "done" });
    const message = db.createMessage(human, { content: "chat", clientMessageId: "clear" }).message;
    const queued = db.createInvocation({ message, agent: agentA, status: "queued" }).invocation;
    db.updateInvocation(queued.id, { status: "completed" });
    const current = db.listWhiteboard("general");
    const removed = db.clearRoom("general", human.username, {
      whiteboard: "archive",
      entries: current,
    });
    expect(removed).toMatchObject({ messages: 1, invocations: 1 });
    expect(removed.archivedEntries).toHaveLength(201);
    expect(db.listWhiteboard("general")).toEqual([]);
    expect(db.listWhiteboard("general", "archived")).toHaveLength(202);
    expect(db.listWhiteboard("general", "archived")).toContainEqual(oldHistory[0]);
    expect(db.listWhiteboard("other")).toEqual([foreign]);
    expect(db.changeWhiteboardArchive("general", removed.archivedEntries, false)).toHaveLength(201);
  });

  it("keeps every record on protected or stale room clears, and allows explicit chat-only clears", () => {
    const ready = db.upsertWhiteboardEntry(agentA, {
      key: "ready",
      slot: "ready",
      summary: "done",
    }).entry;
    const message = db.createMessage(human, {
      content: "chat",
      clientMessageId: "protected-clear",
    }).message;
    const queued = db.createInvocation({
      message,
      agent: agentA,
      status: "queued",
    }).invocation;
    const invocation = db.updateInvocation(queued.id, { status: "running" });
    // 还挂着已登记 worktree 的条目：整次清空拒绝，什么都不删
    db.connection().exec("CREATE TABLE managed_worktrees (id TEXT, repo TEXT, branch TEXT)");
    db.connection()
      .prepare("INSERT INTO managed_worktrees VALUES (?, ?, ?)")
      .run("managed", "/repo", "feat/task");
    const occupied = db.upsertWhiteboardEntry(agentA, {
      key: "worktree:managed",
      slot: "milestone",
      summary: "still registered",
    }).entry;
    const kept = db.listWhiteboard("general", "all");
    expect(() => db.clearRoom("general")).toThrowError(
      expect.objectContaining({ code: "WHITEBOARD_PROTECTED" }),
    );
    expect(db.listWhiteboard("general", "all")).toEqual(kept);
    expect(db.getMessage(message.id)).toEqual(message);
    expect(db.getInvocation(invocation.id)).toEqual(invocation);
    db.connection().exec("DELETE FROM managed_worktrees");
    expect(
      db.listWhiteboard("general").find((entry) => entry.id === occupied.id),
    ).not.toHaveProperty("archiveProtected");
    const finished = db.upsertWhiteboardEntry(agentA, {
      key: "protected",
      slot: "ready",
      summary: "finished",
    }).entry;
    for (const entries of [
      [],
      [ready],
      [ready, ready],
      [ready, { ...finished, updatedAt: "2000-01-01T00:00:00.000Z" }],
    ]) {
      expect(() =>
        db.clearRoom("general", "Alice", { whiteboard: "archive", entries }),
      ).toThrowError(expect.objectContaining({ code: "WHITEBOARD_CONFLICT" }));
      expect(db.getMessage(message.id)).toEqual(message);
      expect(db.getInvocation(invocation.id)).toEqual(invocation);
      expect(db.listWhiteboard("general", "archived")).toEqual([]);
    }
    const active = db.upsertWhiteboardEntry(agentA, {
      key: "protected",
      slot: "in_progress",
      summary: "still active",
      claim: { repo: "/repo", branch: "feat/active" },
    }).entry;
    const before = db.listWhiteboard("general", "all");
    expect(db.clearRoom("general", "Alice", { whiteboard: "keep" })).toEqual({
      messages: 1,
      invocations: 1,
      archivedEntries: [],
    });
    expect(db.listWhiteboard("general", "all")).toEqual(before);
    expect(db.listWhiteboard("general")).toContainEqual(active);
    expect(db.getMessage(message.id)).toBeUndefined();
  });

  it("rolls back archives and invocation deletion if chat deletion fails", () => {
    const entry = db.upsertWhiteboardEntry(agentA, {
      key: "done",
      slot: "ready",
      summary: "done",
    }).entry;
    const message = db.createMessage(human, {
      content: "chat",
      clientMessageId: "rollback-clear",
    }).message;
    const queued = db.createInvocation({
      message,
      agent: agentA,
      status: "queued",
    }).invocation;
    const invocation = db.updateInvocation(queued.id, { status: "completed" });
    db.connection().exec(
      "CREATE TRIGGER prevent_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    );
    expect(() => db.clearRoom("general")).toThrowError("test failure");
    expect(db.listWhiteboard("general")).toEqual([entry]);
    expect(db.getMessage(message.id)).toEqual(message);
    expect(db.getInvocation(invocation.id)).toEqual(invocation);
  });

  it("does not clear chat or release registered workspace claims", () => {
    db.connection().exec("CREATE TABLE managed_worktrees (id TEXT, repo TEXT, branch TEXT)");
    db.connection()
      .prepare("INSERT INTO managed_worktrees VALUES (?, ?, ?)")
      .run("managed", "/repo", "feat/task");
    const message = db.createMessage(human, {
      content: "chat",
      clientMessageId: "worktree-clear",
    }).message;
    db.upsertWhiteboardEntry(agentA, {
      key: "worktree:managed",
      slot: "milestone",
      summary: "registered",
    });
    expect(() => db.clearRoom("general")).toThrowError(
      expect.objectContaining({ code: "WHITEBOARD_PROTECTED" }),
    );
    expect(db.getMessage(message.id)).toEqual(message);
    expect(db.listWhiteboard("general", "archived")).toEqual([]);
    expect(
      db.connection().prepare("SELECT COUNT(*) AS count FROM managed_worktrees").get(),
    ).toEqual({ count: 1 });
  });

  it("retains whiteboard entries instead of silently deleting overflow", () => {
    for (let index = 0; index < 52; index += 1) {
      db.upsertWhiteboardEntry(agentA, {
        key: `task-${index}`,
        slot: "milestone",
        summary: `里程碑 ${index}`,
      });
    }
    const entries = db.listWhiteboard("general");
    expect(entries).toHaveLength(52);
    expect(entries.map((entry) => entry.key)).toContain("task-0");
    expect(db.removeWhiteboardEntry("general", entries[0]!.id)).toBe(true);
    expect(db.removeWhiteboardEntry("other", entries[1]!.id)).toBe(false);
  });

  it("classifies old directory records on read without rewriting or dropping any stored metadata", () => {
    const active = db.upsertWhiteboardEntry(agentA, {
      key: "worktree:active",
      slot: "in_progress",
      summary: "Original reservation",
      repo: "repo",
      branch: "feat/task",
      claim: { repo: "/repo", branch: "feat/task" },
      unblocks: ["review"],
    }).entry;
    const cleaned = db.upsertWhiteboardEntry(agentB, {
      key: "worktree:cleaned",
      slot: "milestone",
      summary: "Original cleanup record",
      commit: "abcdef0123456",
    }).entry;
    const task = db.upsertWhiteboardEntry(agentA, {
      key: "worktree-deps",
      slot: "in_progress",
      summary: "Real dependency task",
    }).entry;
    const stored = db.connection().prepare("SELECT * FROM whiteboard_entries ORDER BY key").all();
    expect(active.kind).toBe("task_directory");
    expect(cleaned.kind).toBe("task_directory");
    expect(task.kind).toBeUndefined();
    expect(db.listWhiteboard("general")).toEqual(expect.arrayContaining([active, cleaned, task]));
    expect(db.connection().prepare("SELECT * FROM whiteboard_entries ORDER BY key").all()).toEqual(
      stored,
    );
    const archived = db.changeWhiteboardArchive("general", [cleaned], true);
    expect(db.listWhiteboard("general", "archived")).toEqual(archived);
    expect(archived[0]).toMatchObject({
      id: cleaned.id,
      summary: cleaned.summary,
      commit: cleaned.commit,
      authorName: cleaned.authorName,
      kind: "task_directory",
    });
    expect(db.changeWhiteboardArchive("general", archived, false)[0]).toMatchObject({
      id: cleaned.id,
      summary: cleaned.summary,
      slot: cleaned.slot,
      authorName: cleaned.authorName,
      kind: "task_directory",
    });
  });

  it("archives and restores batches without losing their identities or authors", () => {
    const first = db.upsertWhiteboardEntry(agentA, {
      key: "first",
      slot: "ready",
      summary: "done",
      unblocks: ["ui"],
    }).entry;
    const second = db.upsertWhiteboardEntry(agentB, {
      key: "second",
      slot: "milestone",
      summary: "released",
    }).entry;
    const archived = db.changeWhiteboardArchive("general", [first, second], true);
    expect(archived.every((entry) => entry.archivedAt === entry.updatedAt)).toBe(true);
    expect(db.listWhiteboard("general")).toEqual([]);
    expect(db.listWhiteboard("general", "archived")).toHaveLength(2);
    expect(db.listWhiteboard("general", "all")).toHaveLength(2);
    const restored = db.changeWhiteboardArchive("general", archived, false);
    expect(restored.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(restored[0]).toMatchObject({
      authorId: agentA.id,
      unblocks: ["ui"],
      createdAt: first.createdAt,
    });
    expect(restored.every((entry) => !entry.archivedAt)).toBe(true);
    expect(db.listWhiteboard("general", "archived")).toEqual([]);
    expect(() =>
      db.removeWhiteboardEntry("general", first.id, archived[0]!.updatedAt),
    ).toThrowError("白板事项已变化");
  });

  it("rejects stale, duplicate and foreign-room batches atomically", () => {
    const first = db.upsertWhiteboardEntry(agentA, {
      key: "first",
      slot: "ready",
      summary: "old",
    }).entry;
    const second = db.upsertWhiteboardEntry(agentA, {
      key: "second",
      slot: "ready",
      summary: "old",
    }).entry;
    db.upsertWhiteboardEntry(agentA, { key: "second", slot: "ready", summary: "changed" });
    expect(() => db.changeWhiteboardArchive("general", [first, second], true)).toThrowError(
      "白板事项已变化",
    );
    expect(() => db.changeWhiteboardArchive("general", [first, first], true)).toThrowError(
      "白板事项已变化",
    );
    expect(() => db.changeWhiteboardArchive("other", [first], true)).toThrowError(
      "没有所选白板事项",
    );
    expect(db.listWhiteboard("general", "archived")).toEqual([]);
    const archived = db.changeWhiteboardArchive("general", [first], true);
    expect(() => db.changeWhiteboardArchive("general", [first], true)).toThrowError(
      "白板事项已变化",
    );
    expect(() => db.changeWhiteboardArchive("general", [first], false)).toThrowError(
      "白板事项已变化",
    );
    expect(db.listWhiteboard("general", "archived")).toEqual(archived);
  });

  it("lets stale active or blocked tasks be archived but protects registered worktree claims", () => {
    // Agent 崩了或忘了收尾留下的进行中/阻塞条目，房主得能清掉
    for (const slot of ["in_progress", "blocked"] as const) {
      const stale = db.upsertWhiteboardEntry(agentA, { key: slot, slot, summary: "stale" }).entry;
      expect(stale.archiveProtected).toBeUndefined();
      const [archived] = db.changeWhiteboardArchive("general", [stale], true);
      expect(archived!.archivedAt).toBeTruthy();
      db.removeWhiteboardEntry("general", stale.id);
    }
    db.connection().exec("CREATE TABLE managed_worktrees (id TEXT, repo TEXT, branch TEXT)");
    db.connection()
      .prepare("INSERT INTO managed_worktrees VALUES (?, ?, ?)")
      .run("managed", "/repo", "feat/task");
    const registered = db.upsertWhiteboardEntry(agentA, {
      key: "worktree:managed",
      slot: "milestone",
      summary: "still registered",
    }).entry;
    const claimed = db.upsertWhiteboardEntry(agentA, {
      key: "task",
      slot: "ready",
      summary: "review",
      claim: { repo: "/repo", branch: "feat/task" },
    }).entry;
    for (const entry of [registered, claimed]) {
      expect(entry.archiveProtected).toBe(true);
      expect(() => db.changeWhiteboardArchive("general", [entry], true)).toThrowError(
        "不能归档或删除",
      );
      expect(() => db.removeWhiteboardEntry("general", entry.id)).toThrowError("不能归档或删除");
    }
    expect(db.listWhiteboard("general", "archived")).toEqual([]);
    db.connection().exec("DELETE FROM managed_worktrees");
    expect(db.changeWhiteboardArchive("general", [registered, claimed], true)).toHaveLength(2);
  });

  it("records the source message and keeps it when a later update has none", () => {
    const source = { id: "00000000-0000-4000-8000-0000000000c1", seq: 42 };
    const first = db.upsertWhiteboardEntry(agentA, {
      key: "task",
      slot: "in_progress",
      summary: "做登录页",
      source,
    }).entry;
    expect(first).toMatchObject({ messageId: source.id, messageSeq: 42 });
    const later = db.upsertWhiteboardEntry(agentA, {
      key: "task",
      slot: "ready",
      summary: "登录页做完了",
    }).entry;
    expect(later).toMatchObject({ messageId: source.id, messageSeq: 42 });
  });

  it("turns open entries on a merged branch into milestones once per merged commit", () => {
    const ready = db.upsertWhiteboardEntry(agentA, {
      key: "review",
      slot: "ready",
      summary: "做完待 review",
      branch: "feat/a",
    }).entry;
    const working = db.upsertWhiteboardEntry(agentB, {
      key: "work",
      slot: "in_progress",
      summary: "还在做",
      claim: { repo: "/repo", branch: "feat/a" },
    }).entry;
    const blocked = db.upsertWhiteboardEntry(agentA, {
      key: "stuck",
      slot: "blocked",
      summary: "卡住了",
      branch: "feat/a",
    }).entry;
    const other = db.upsertWhiteboardEntry(agentA, {
      key: "other",
      slot: "ready",
      summary: "别的分支",
      branch: "feat/b",
    }).entry;
    // 目录不干净：进行中的不动
    const dirty = db.completeMergedWhiteboard("general", "feat/a", "c1", {
      includeInProgress: false,
    });
    expect(dirty.map((entry) => entry.id)).toEqual([ready.id]);
    expect(dirty[0]).toMatchObject({ slot: "milestone", mergedAt: expect.any(String) });
    const clean = db.completeMergedWhiteboard("general", "feat/a", "c1", {
      includeInProgress: true,
    });
    expect(clean.map((entry) => entry.id)).toEqual([working.id]);
    expect(clean[0]!.claim).toBeUndefined();
    // 同一个合入提交不再重复转；Agent 重新登记回进行中后，也不会被改回去
    db.upsertWhiteboardEntry(agentA, {
      key: "review",
      slot: "in_progress",
      summary: "接着做",
      branch: "feat/a",
    });
    expect(
      db.completeMergedWhiteboard("general", "feat/a", "c1", { includeInProgress: true }),
    ).toEqual([]);
    const reopened = db.listWhiteboard("general").find((entry) => entry.id === ready.id)!;
    expect(reopened).toMatchObject({ slot: "in_progress" });
    expect(reopened.mergedAt).toBeUndefined();
    // 新的提交合入后再转
    expect(
      db
        .completeMergedWhiteboard("general", "feat/a", "c2", { includeInProgress: true })
        .map((entry) => entry.id),
    ).toEqual([ready.id]);
    const current = new Map(db.listWhiteboard("general").map((entry) => [entry.id, entry]));
    expect(current.get(blocked.id)!.slot).toBe("blocked");
    expect(current.get(other.id)!.slot).toBe("ready");
  });

  it("archives milestones that have not changed for a while, except protected ones", () => {
    const old = db.upsertWhiteboardEntry(agentA, {
      key: "old",
      slot: "milestone",
      summary: "早就合入",
    }).entry;
    const fresh = db.upsertWhiteboardEntry(agentA, {
      key: "fresh",
      slot: "milestone",
      summary: "刚合入",
    }).entry;
    const working = db.upsertWhiteboardEntry(agentA, {
      key: "working",
      slot: "in_progress",
      summary: "还在做",
    }).entry;
    const protectedEntry = db.upsertWhiteboardEntry(agentA, {
      key: "worktree:managed",
      slot: "milestone",
      summary: "目录还在",
    }).entry;
    const past = "2026-01-01T00:00:00.000Z";
    db.connection()
      .prepare("UPDATE whiteboard_entries SET updated_at = ? WHERE id IN (?, ?, ?)")
      .run(past, old.id, working.id, protectedEntry.id);
    const archived = db.archiveStaleMilestones("2026-02-01T00:00:00.000Z");
    expect(archived.map((entry) => entry.id)).toEqual([old.id]);
    expect(archived[0]!.archivedAt).toBeTruthy();
    expect(
      db
        .listWhiteboard("general")
        .map((entry) => entry.id)
        .sort(),
    ).toEqual([fresh.id, working.id, protectedEntry.id].sort());
  });

  it("reactivates the same archived key even for an identical update within the throttle window", () => {
    const input = { key: "task", slot: "ready" as const, summary: "done" };
    const entry = db.upsertWhiteboardEntry(agentA, input).entry;
    const archived = db.changeWhiteboardArchive("general", [entry], true)[0]!;
    const updated = db.upsertWhiteboardEntry(agentA, input);
    expect(updated.changed).toBe(true);
    expect(updated.entry.id).toBe(entry.id);
    expect(updated.entry.archivedAt).toBeUndefined();
    expect(updated.entry.updatedAt > archived.updatedAt).toBe(true);
    expect(db.listWhiteboard("general")).toEqual([updated.entry]);
    expect(() => db.changeWhiteboardArchive("general", [archived], false)).toThrowError(
      "白板事项已变化",
    );
  });

  it("migrates legacy board rows and persists history across a restart", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-whiteboard-"));
    const filename = path.join(directory, "board.sqlite");
    let disk: HiveDatabase | undefined;
    try {
      disk = new HiveDatabase(filename);
      const entry = disk.upsertWhiteboardEntry(agentA, {
        key: "legacy",
        slot: "ready",
        summary: "preserved",
      }).entry;
      disk.close();
      disk = undefined;
      const legacy = new Database(filename);
      legacy.exec(
        "DROP INDEX whiteboard_archive; ALTER TABLE whiteboard_entries DROP COLUMN archived_at",
      );
      legacy.close();
      disk = new HiveDatabase(filename);
      expect(disk.listWhiteboard("general")).toEqual([entry]);
      const archived = disk.changeWhiteboardArchive("general", [entry], true);
      disk.close();
      disk = new HiveDatabase(filename);
      expect(disk.listWhiteboard("general")).toEqual([]);
      expect(disk.listWhiteboard("general", "archived")).toEqual(archived);
      expect(disk.changeWhiteboardArchive("general", archived, false)).toHaveLength(1);
    } finally {
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("adds the avatar column to an old local_agents table and reads unknown avatars as auto", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-avatar-"));
    const filename = path.join(directory, "agents.sqlite");
    let disk: HiveDatabase | undefined;
    try {
      disk = new HiveDatabase(filename);
      const glm = disk.createLocalAgent({
        provider: "omp",
        name: "GLM",
        access: "read-only",
        cwd: null,
        model: "zhipu-coding-plan/glm-5.4",
      });
      disk.close();
      disk = undefined;
      // 升级前的库：没有 avatar 这一列
      const legacy = new Database(filename);
      legacy.exec("ALTER TABLE local_agents DROP COLUMN avatar");
      legacy.close();
      disk = new HiveDatabase(filename);
      expect(disk.listLocalAgents()[0]).toMatchObject({ id: glm.id, avatar: null });
      expect(disk.setLocalAgentAvatar(glm.id, "zhipu")).toBe("zhipu");
      disk.close();
      disk = new HiveDatabase(filename);
      expect(disk.listLocalAgents()[0]?.avatar).toBe("zhipu");
      disk.close();
      disk = undefined;
      // 降级后又升级、手改过库、或选过后来去掉的图标（豆包）：认不出的值当作「自动」
      for (const stale of ["future-logo", "doubao"]) {
        const tampered = new Database(filename);
        tampered.prepare("UPDATE local_agents SET avatar = ?").run(stale);
        tampered.close();
        disk = new HiveDatabase(filename);
        expect(disk.listLocalAgents()[0]?.avatar).toBeNull();
        disk.close();
        disk = undefined;
      }
      disk = new HiveDatabase(filename);
      disk.setLocalAgentAvatar(glm.id, null);
      expect(disk.listLocalAgents()[0]?.avatar).toBeNull();
    } finally {
      disk?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("searches messages across rooms with the trigram index and keeps recalled text out", () => {
    const other = db.upsertParticipant({ roomId: "design", username: "Bob", type: "human" });
    db.createMessage(human, { content: "先把登录接口的契约定下来", clientMessageId: "s1" });
    db.createMessage(other, { content: "登录页草图在 Figma 里", clientMessageId: "s2" });
    const secret = db.createMessage(human, {
      content: "登录密钥是 sk-123",
      clientMessageId: "s3",
    }).message;
    db.deleteMessage(human, secret.id);

    const search = (query: string) =>
      db.searchMessages({ query }).messages.map((message) => message.content);
    expect(search("登录接口")).toEqual(["先把登录接口的契约定下来"]);
    // 少于 3 个字符走 LIKE，跨房间、按时间倒序
    expect(db.searchMessages({ query: "登录" }).messages.map((message) => message.roomId)).toEqual([
      "design",
      "general",
    ]);
    expect(search("sk-123")).toEqual([]);
    expect(search('"); DROP')).toEqual([]);
    expect(search("100%")).toEqual([]);
    // 关键词、房间、发送人都没给：不列全库
    expect(db.searchMessages({ query: "  " })).toEqual({ messages: [], hasMore: false });
  });

  it("filters search by room and sender on both the trigram and LIKE paths, without a keyword too", () => {
    const bob = db.upsertParticipant({ roomId: "design", username: "Bob", type: "human" });
    const bobHere = db.upsertParticipant({ roomId: "general", username: "bob", type: "human" });
    db.createMessage(human, { content: "登录接口第一版", clientMessageId: "f1" });
    db.createMessage(bob, { content: "登录接口草图", clientMessageId: "f2" });
    db.createMessage(bobHere, { content: "登录接口评审", clientMessageId: "f3" });
    db.createMessage(agentA, { content: "登录 ok", clientMessageId: "f4" });
    const contents = (search: Parameters<HiveDatabase["searchMessages"]>[0]) =>
      db.searchMessages(search).messages.map((message) => message.content);

    // 全文索引（≥3 个字）
    expect(contents({ query: "登录接口", roomId: "general" })).toEqual([
      "登录接口评审",
      "登录接口第一版",
    ]);
    // 发送人不分大小写，跨房间
    expect(contents({ query: "登录接口", sender: "BOB" })).toEqual([
      "登录接口评审",
      "登录接口草图",
    ]);
    expect(contents({ query: "登录接口", roomId: "design", sender: "bob" })).toEqual([
      "登录接口草图",
    ]);
    // LIKE（短词）
    expect(contents({ query: "登录", roomId: "general" })).toEqual([
      "登录 ok",
      "登录接口评审",
      "登录接口第一版",
    ]);
    expect(contents({ query: "登录", sender: "agent-A" })).toEqual(["登录 ok"]);
    // 不给关键词：只按房间、只按人列出，新的在前
    expect(contents({ sender: "bob" })).toEqual(["登录接口评审", "登录接口草图"]);
    expect(contents({ roomId: "design" })).toEqual(["登录接口草图"]);
    expect(contents({ roomId: "design", sender: "Alice" })).toEqual([]);
  });

  it("pages search results with beforeSeq and reports whether older ones remain", () => {
    const sent = Array.from(
      { length: 7 },
      (_, index) =>
        db.createMessage(index % 2 ? agentA : human, {
          content: `部署检查 ${index}`,
          clientMessageId: `p${index}`,
        }).message,
    );
    // 中间撤回一条：分页照样每页给满，不留空洞
    db.deleteMessage(human, sent[2]!.id);
    for (const search of [
      { query: "部署检查" },
      { query: "部署" },
      { roomId: "general" },
      { sender: "alice" },
    ]) {
      const pages: string[][] = [];
      let beforeSeq: number | undefined;
      for (;;) {
        const page = db.searchMessages({
          ...search,
          limit: 2,
          ...(beforeSeq ? { beforeSeq } : {}),
        });
        pages.push(page.messages.map((message) => message.content));
        if (!page.hasMore) break;
        beforeSeq = page.messages.at(-1)!.seq;
      }
      const expected = sent
        .filter((message, index) => index !== 2 && (!("sender" in search) || index % 2 === 0))
        .map((message) => message.content)
        .reverse();
      expect(pages.flat(), JSON.stringify(search)).toEqual(expected);
      expect(pages.slice(0, -1).every((page) => page.length === 2)).toBe(true);
    }
  });

  it("lists who has spoken, newest first, per room or across rooms", () => {
    const bob = db.upsertParticipant({ roomId: "design", username: "Bob", type: "human" });
    db.createMessage(agentA, { content: "早", clientMessageId: "w1" });
    db.createMessage(human, { content: "早", clientMessageId: "w2" });
    db.createMessage(bob, { content: "设计稿", clientMessageId: "w3" });
    db.createMessage(agentA, { content: "收到", clientMessageId: "w4" });
    expect(db.listMessageSenders().map(({ username, type }) => [username, type])).toEqual([
      ["agent-a", "agent"],
      ["Bob", "human"],
      ["Alice", "human"],
    ]);
    expect(db.listMessageSenders(["general"]).map(({ username }) => username)).toEqual([
      "agent-a",
      "Alice",
    ]);
    expect(db.listMessageSenders(["missing"])).toEqual([]);
  });

  it("lists mentions of a user across rooms, excluding their own messages", () => {
    const bob = db.upsertParticipant({ roomId: "design", username: "Bob", type: "human" });
    db.createMessage(bob, { content: "@Alice 看下草图", clientMessageId: "m1" });
    db.createMessage(agentA, { content: "@alice 已完成", clientMessageId: "m2" });
    db.createMessage(human, { content: "@Alice 提醒自己", clientMessageId: "m3" });
    db.createMessage(agentA, { content: "@Alicia 不是你", clientMessageId: "m4" });
    expect(db.listMentions("alice").map((message) => message.content)).toEqual([
      "@alice 已完成",
      "@Alice 看下草图",
    ]);
  });

  it("lists invocations that still need attention across rooms", () => {
    const { message } = db.createMessage(human, { content: "@agent-a go", clientMessageId: "i1" });
    const running = db.createInvocation({ message, agent: agentA, status: "queued" }).invocation;
    const done = db.createInvocation({ message, agent: agentB, status: "queued" }).invocation;
    db.updateInvocation(done.id, { status: "completed" });
    expect(db.listActiveInvocations().map((invocation) => invocation.id)).toEqual([running.id]);
    db.updateInvocation(running.id, { status: "failed" });
    expect(db.listActiveInvocations()[0]).toMatchObject({ id: running.id, status: "failed" });
  });

  describe("异常调用的收起", () => {
    let clock = Date.parse("2026-10-30T10:00:00.000Z");
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => vi.useRealTimers());
    const tick = () => {
      clock += 1_000;
      vi.setSystemTime(clock);
    };
    const invoke = (agent: Participant, text: string) => {
      tick();
      const { message } = db.createMessage(human, {
        content: `@${agent.username} ${text}`,
        clientMessageId: `m-${clock}`,
      });
      return db.createInvocation({ message, agent, status: "queued" }).invocation;
    };

    it("同一 Agent 之后正常完成任务，更早的失败与结果未知自动收起；访客待批准不收起", () => {
      const unknown = invoke(agentA, "a");
      db.updateInvocation(unknown.id, { status: "timed_out" });
      const failed = invoke(agentA, "b");
      db.updateInvocation(failed.id, { status: "failed" });
      const other = invoke(agentB, "c");
      db.updateInvocation(other.id, { status: "timed_out" });
      tick();
      const { message } = db.createMessage(human, { content: "@agent-a d", clientMessageId: "g" });
      const approval = db.createInvocation({
        message,
        agent: agentA,
        status: "blocked",
        blockReason: "guest_approval",
      }).invocation;
      expect(db.supersedeStaleInvocations()).toEqual([]);

      const done = invoke(agentA, "e");
      db.updateInvocation(done.id, { status: "completed" });
      const superseded = db.supersedeStaleInvocations("general");
      expect(superseded.map((item) => item.id).sort()).toEqual([unknown.id, failed.id].sort());
      expect(superseded[0]?.resolution).toMatchObject({
        kind: "superseded",
        note: "agent-a 之后的任务已正常完成",
      });
      expect(db.getInvocation(other.id)?.resolution).toBeUndefined();
      expect(db.getInvocation(approval.id)?.resolution).toBeUndefined();
      // 再跑一次不会重复收起
      expect(db.supersedeStaleInvocations()).toEqual([]);
    });

    it("开启新话题后收起之前的异常；人可以手动忽略，状态再变化时自动恢复", () => {
      const stale = invoke(agentB, "x");
      db.updateInvocation(stale.id, { status: "timed_out" });
      const kept = invoke(agentA, "y");
      db.updateInvocation(kept.id, { status: "failed" });
      const running = invoke(agentA, "z");
      expect(db.dismissInvocations("general", [kept.id, running.id], "Alice")).toHaveLength(1);
      expect(db.getInvocation(kept.id)?.resolution).toMatchObject({
        kind: "dismissed",
        by: "Alice",
      });
      expect(db.dismissInvocations("other-room", [stale.id], "Alice")).toEqual([]);

      // 重试会把状态改回 queued：之前的「已忽略」作废
      db.updateInvocation(kept.id, { status: "queued" });
      expect(db.getInvocation(kept.id)?.resolution).toBeUndefined();

      tick();
      db.createMessage(human, { content: "开启新话题", clientMessageId: "t", kind: "topic" });
      expect(db.supersedeStaleInvocations("general").map((item) => item.id)).toEqual([stale.id]);
      expect(db.getInvocation(stale.id)?.resolution?.note).toBe("之后开启了新话题");
    });
  });
});

describe("HiveDatabase.telemetryUsage", () => {
  let db: HiveDatabase;
  afterEach(() => db.close());

  it("counts one UTC day of messages people sent themselves and the tasks they started", () => {
    db = new HiveDatabase(":memory:");
    const human = db.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    const agentA = db.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
    const agentB = db.upsertParticipant({ roomId: "general", username: "agent-b", type: "agent" });
    let id = 0;
    const say = (
      who: Participant,
      extra: { kind?: "schedule" | "mail" | "notice" | "topic" | "receipt" | "delegation" } & {
        via?: { channel: "feishu"; passive?: boolean; bot?: boolean };
      } = {},
    ) =>
      db.createMessage(who, { content: `m${(id += 1)}`, clientMessageId: `m${id}`, ...extra })
        .message;
    const task = (message: ReturnType<typeof say>, agent: Participant) =>
      db.createInvocation({ message, agent, status: "queued" }).invocation;

    // 人亲手发的：两条（一条从飞书 @ 了机器人）；一条 @ 了两个 Agent 算两个任务
    const asked = say(human);
    task(asked, agentA);
    const failed = task(asked, agentB);
    db.updateInvocation(failed.id, { status: "failed" });
    task(say(human, { via: { channel: "feishu" } }), agentA);
    // 都不算人发的：飞书群里没 @ 机器人的闲聊、定时任务代发、邮件提醒、房间提示、新话题分隔
    say(human, { via: { channel: "feishu", passive: true } });
    // 群里别的机器人接 Agent 话的：唤醒了 Agent，但不是人发的、也不算人派的任务
    task(say(human, { via: { channel: "feishu", bot: true } }), agentA);
    const scheduled = say(human, { kind: "schedule" });
    const late = task(scheduled, agentA);
    db.updateInvocation(late.id, { status: "timed_out" });
    task(say(human, { kind: "mail" }), agentA);
    say(human, { kind: "notice" });
    say(human, { kind: "topic" });
    // Agent 之间：hive_invoke 委派、回复里 @ 别人都算；子任务回执唤醒委派方不算
    task(say(agentA, { kind: "delegation" }), agentB);
    task(say(agentB), agentA);
    task(say(agentB, { kind: "receipt" }), agentA);

    const now = Date.now();
    const start = new Date(now - (now % 86_400_000)).toISOString();
    const end = new Date(now - (now % 86_400_000) + 86_400_000).toISOString();
    expect(db.telemetryUsage(start, end)).toEqual({
      messages: 2,
      tasks: 3,
      delegations: 2,
      scheduled: 1,
      failed: 2,
    });
    // 别的日子一条都没有
    expect(db.telemetryUsage("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z")).toEqual({
      messages: 0,
      tasks: 0,
      delegations: 0,
      scheduled: 0,
      failed: 0,
    });
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBridge } from "./bridge.js";
import {
  CONCURRENT_SESSIONS_FEATURE,
  type ActiveTurnRef,
  type ChatMessage,
  type Invocation,
  type InvocationReport,
  type Participant,
} from "./hive-protocol.js";
import {
  AgentCancelledError,
  AgentUpstreamError,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";
import type { RoomClient, RoomClientHandlers, Snapshot } from "./room-client.js";
import { StateStore, type AgentState } from "./state-store.js";

const SELF = "00000000-0000-4000-8000-0000000000aa";
let seq = 0;

function chat(overrides: Partial<ChatMessage> = {}): ChatMessage {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    roomId: "general",
    seq,
    senderId: "00000000-0000-4000-8000-0000000000bb",
    senderName: "rd",
    senderType: "human",
    content: "@agent-a 做一件事",
    mentions: ["agent-a"],
    traceId: "00000000-0000-4000-8000-0000000000cc",
    hopCount: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const self: Participant = {
  id: SELF,
  roomId: "general",
  username: "agent-a",
  type: "agent",
  status: "online",
  joinedAt: new Date().toISOString(),
  lastSeenAt: new Date().toISOString(),
};

class DeferredResponder implements AgentResponder {
  readonly calls: Array<{
    input: AgentReplyInput;
    resolve: (reply: AgentReply) => void;
    reject: (error: unknown) => void;
    aborted: boolean;
  }> = [];
  closed = 0;

  constructor(readonly scope: string) {}

  reply(input: AgentReplyInput): Promise<AgentReply> {
    return new Promise<AgentReply>((resolve, reject) => {
      const entry = { input, resolve, reject, aborted: false };
      this.calls.push(entry);
      input.signal?.addEventListener(
        "abort",
        () => {
          entry.aborted = true;
          reject(new AgentCancelledError());
        },
        { once: true },
      );
    });
  }

  finish(index = 0, text = `ok-${this.scope}`, threadId = `thread-${this.scope}`): void {
    this.calls[index]!.resolve({ text, threadId });
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

class FakeConcurrentRoom {
  supportsUsageReceipts = false;
  supportsReportReceipts = false;
  supportsConcurrentSessions = true;
  handlers!: RoomClientHandlers;
  roomOptions: { features?: string[] } = {};
  messages: ChatMessage[] = [];
  reports: Array<Omit<InvocationReport, "type">> = [];
  sent: Array<{ content: string; clientMessageId: string; parentMessageId: string }> = [];
  sessions: Array<{ sessionId: string; cwd: string; roomSessionId?: string }> = [];
  newSessionAcks: Array<{ requestId: string; queued: boolean; sessionId?: string }> = [];
  newSessionApplied: Array<{ sessionId?: string }> = [];
  typingEvents: Array<{
    active: boolean;
    turn: ActiveTurnRef[];
    turnsBySession?: Record<string, ActiveTurnRef[]>;
  }> = [];

  async waitForSnapshot() {}
  start() {}
  stop() {}
  undeliveredReports() {
    return [];
  }
  reportSession(sessionId: string, cwd: string, roomSessionId?: string) {
    this.sessions.push({ sessionId, cwd, ...(roomSessionId ? { roomSessionId } : {}) });
  }
  reportQuota = vi.fn();
  reportHiveTools = vi.fn();
  reportModels = vi.fn();
  reportNewSessionAck(requestId: string, queued: boolean, sessionId?: string) {
    this.newSessionAcks.push({ requestId, queued, ...(sessionId ? { sessionId } : {}) });
  }
  reportNewSessionApplied(sessionId?: string) {
    this.newSessionApplied.push(sessionId ? { sessionId } : {});
  }
  setTyping(
    active: boolean,
    turn: ActiveTurnRef[] = [],
    turnsBySession?: Record<string, ActiveTurnRef[]>,
  ) {
    this.typingEvents.push({
      active,
      turn: [...turn],
      ...(turnsBySession ? { turnsBySession: { ...turnsBySession } } : {}),
    });
  }
  async fetchInstructions() {
    return "server rules";
  }
  async fetchMessages(afterSeq: number, sessionId = "all") {
    const filtered = this.messages.filter(
      (message) =>
        message.seq > afterSeq &&
        (sessionId === "all" ||
          (sessionId === "main" ? !message.sessionId : message.sessionId === sessionId)),
    );
    return { messages: filtered, latestSeq: this.messages.at(-1)?.seq ?? afterSeq };
  }
  async fetchMessageAt(targetSeq: number, id: string) {
    return this.messages.find((item) => item.id === id || item.seq === targetSeq);
  }
  async fetchMessageById(id: string) {
    return this.messages.find((item) => item.id === id);
  }
  async fetchWhiteboard() {
    return [];
  }
  async fetchParticipants() {
    return [self];
  }
  async sendMessage(payload: {
    content: string;
    clientMessageId: string;
    parentMessageId: string;
  }) {
    const parent = this.messages.find((item) => item.id === payload.parentMessageId);
    this.sent.push(payload);
    const reply = chat({
      senderId: SELF,
      senderName: "agent-a",
      senderType: "agent",
      content: payload.content,
      mentions: [],
      parentMessageId: payload.parentMessageId,
      ...(parent?.sessionId ? { sessionId: parent.sessionId } : {}),
    });
    this.messages.push(reply);
    return reply;
  }
  report(event: Omit<InvocationReport, "type">) {
    this.reports.push(event);
  }
  trace = vi.fn();
  requestApproval = vi.fn(() => false);
  cancelApproval = vi.fn();
  statuses(messageId: string) {
    return this.reports.filter((item) => item.messageId === messageId).map((item) => item.status);
  }
  async connect(invocations: Invocation[] = []) {
    const snapshot: Snapshot = {
      self,
      participants: [self],
      messages: [...this.messages],
      latestSeq: this.messages.at(-1)?.seq ?? 0,
      invocations,
    };
    await this.handlers.onSnapshot(snapshot);
  }
  mention(message: ChatMessage) {
    if (!this.messages.some((item) => item.id === message.id)) this.messages.push(message);
    this.handlers.onMention(message, message.seq);
  }
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const dirs: string[] = [];
const bridges: AgentBridge[] = [];
afterEach(async () => {
  while (bridges.length) await bridges.pop()!.stop();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makeBridge(
  options: {
    provider?: string;
    maxConcurrentSessions?: number;
    idleSlotMs?: number;
    serverConcurrent?: boolean;
    seedState?: Partial<AgentState>;
  } = {},
) {
  const stateDir = await mkdtemp(path.join(tmpdir(), "hive-concurrent-bridge-"));
  dirs.push(stateDir);
  const store = new StateStore(stateDir, {
    serverUrl: "http://127.0.0.1:8787",
    roomId: "general",
    username: "agent-a",
    provider: options.provider ?? "codex",
  });
  if (options.seedState) {
    await store.save({
      serverUrl: "http://127.0.0.1:8787",
      roomId: "general",
      username: "agent-a",
      lastProcessedSeq: 0,
      processedMessageIds: [],
      ...options.seedState,
    });
  }
  const mainResponder = new DeferredResponder("main");
  const responders = new Map<string, DeferredResponder[]>([["main", [mainResponder]]]);
  const room = new FakeConcurrentRoom();
  if (options.serverConcurrent === false) room.supportsConcurrentSessions = false;
  const provider = options.provider ?? "codex";
  const bridge = new AgentBridge(
    {
      serverUrl: "http://127.0.0.1:8787",
      roomId: "general",
      username: "agent-a",
      persona: "helper",
      provider,
      token: "token",
      cwd: stateDir,
      ...(provider !== "openclaw"
        ? {
            createResponder: (_cwd: string, sessionScope: string) => {
              const next = new DeferredResponder(sessionScope);
              const list = responders.get(sessionScope) ?? [];
              list.push(next);
              responders.set(sessionScope, list);
              return next;
            },
          }
        : {}),
      tuning: {
        batchWindowMs: 5,
        ...(options.maxConcurrentSessions !== undefined
          ? { maxConcurrentSessions: options.maxConcurrentSessions }
          : {}),
        ...(options.idleSlotMs !== undefined ? { idleSlotMs: options.idleSlotMs } : {}),
      },
    },
    store,
    mainResponder,
    () => undefined,
    (roomOptions, handlers) => {
      room.roomOptions = roomOptions;
      room.handlers = handlers;
      return room as unknown as RoomClient;
    },
  );
  bridges.push(bridge);
  await bridge.start();
  return { bridge, room, store, mainResponder, responders, stateDir };
}

describe("AgentBridge 跨子会话并行执行", () => {
  it("最多同时并行 3 个不同会话，第 4 个等待空槽，同一会话内严格串行并按会话上报 turnsBySession", async () => {
    const { room, mainResponder, responders } = await makeBridge({
      maxConcurrentSessions: 3,
    });
    expect(room.roomOptions.features).toContain(CONCURRENT_SESSIONS_FEATURE);
    await room.connect();

    const s1 = "11111111-1111-4111-8111-111111111111";
    const s2 = "22222222-2222-4222-8222-222222222222";
    const s3 = "33333333-3333-4333-8333-333333333333";
    const mMain = chat({ content: "@agent-a 主任务" });
    const mS1 = chat({ sessionId: s1, content: "@agent-a 子任务1" });
    const mS2 = chat({ sessionId: s2, content: "@agent-a 子任务2" });
    const mS3 = chat({ sessionId: s3, content: "@agent-a 子任务3" });

    room.mention(mMain);
    room.mention(mS1);
    room.mention(mS2);
    // 等前三个全部进入执行
    await waitUntil(
      () =>
        mainResponder.calls.length === 1 &&
        (responders.get(s1)?.[0]?.calls.length ?? 0) === 1 &&
        (responders.get(s2)?.[0]?.calls.length ?? 0) === 1,
    );

    // 同一会话（s1）再来一条消息：不得并发，必须排在 s1 后面
    const mS1Follow = chat({ sessionId: s1, content: "@agent-a 子任务1补充" });
    room.mention(mS1Follow);
    // 第 4 个会话（s3）到达：达到上限 3，必须等待有槽释放
    room.mention(mS3);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(responders.get(s1)![0]!.calls).toHaveLength(1);
    expect(responders.get(s3)?.[0]?.calls.length ?? 0).toBe(0);

    // 检查 turnsBySession 包含 3 个并发会话
    const latestTyping = room.typingEvents.at(-1)!;
    expect(latestTyping.active).toBe(true);
    expect(Object.keys(latestTyping.turnsBySession ?? {}).sort()).toEqual(["main", s1, s2].sort());

    // 结束 s2 -> s3 立刻获得许可开工
    responders.get(s2)![0]!.finish(0, "done-s2", "th-s2");
    await waitUntil(() => (responders.get(s3)?.[0]?.calls.length ?? 0) === 1);
    expect(room.statuses(mS2.id)).toContain("completed");

    // 结束 s1 第一轮 -> s1 续接自己的 threadId 执行补充消息
    responders.get(s1)![0]!.finish(0, "done-s1-1", "th-s1");
    await waitUntil(() => responders.get(s1)![0]!.calls.length === 2);
    expect(responders.get(s1)![0]!.calls[1]!.input.threadId).toBe("th-s1");

    // 全部收尾
    mainResponder.finish(0, "done-main", "th-main");
    responders.get(s1)![0]!.finish(1, "done-s1-2", "th-s1");
    responders.get(s3)![0]!.finish(0, "done-s3", "th-s3");
    await waitUntil(
      () =>
        room.statuses(mMain.id).includes("completed") &&
        room.statuses(mS1Follow.id).includes("completed") &&
        room.statuses(mS3.id).includes("completed"),
    );
    expect(room.typingEvents.at(-1)?.active).toBe(false);
    expect(room.sessions.some((item) => item.sessionId === "th-main" && !item.roomSessionId)).toBe(
      true,
    );
    expect(room.sessions).toContainEqual(
      expect.objectContaining({ sessionId: "th-s1", roomSessionId: s1 }),
    );
  });

  it("OpenClaw 与不支持 concurrent-sessions 的旧服务端强制降级为串行", async () => {
    const claw = await makeBridge({ provider: "openclaw", maxConcurrentSessions: 3 });
    expect(claw.room.roomOptions.features).not.toContain(CONCURRENT_SESSIONS_FEATURE);
    await claw.room.connect();
    const s1 = "11111111-1111-4111-8111-111111111112";
    const m1 = chat({ content: "@agent-a 主" });
    const m2 = chat({ sessionId: s1, content: "@agent-a 子" });
    claw.room.mention(m1);
    await waitUntil(() => claw.mainResponder.calls.length === 1);
    claw.room.mention(m2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(claw.mainResponder.calls).toHaveLength(1);
    claw.mainResponder.finish(0, "ok-1");
    await waitUntil(() => claw.mainResponder.calls.length === 2);
    claw.mainResponder.finish(1, "ok-2");
    await waitUntil(() => claw.room.statuses(m2.id).includes("completed"));
    // OpenClaw 未声明 concurrent-sessions，整个运行期间均不发送 turnsBySession
    expect(claw.room.typingEvents.every((event) => event.turnsBySession === undefined)).toBe(true);

    // maxConcurrentSessions = 1 同样不声明并发且不发 turnsBySession
    const serial = await makeBridge({ maxConcurrentSessions: 1 });
    expect(serial.room.roomOptions.features).not.toContain(CONCURRENT_SESSIONS_FEATURE);
    await serial.room.connect();
    const mSerial = chat({ content: "@agent-a 单槽串行" });
    serial.room.mention(mSerial);
    await waitUntil(() => serial.mainResponder.calls.length === 1);
    serial.mainResponder.finish(0, "ok-serial");
    await waitUntil(() => serial.room.statuses(mSerial.id).includes("completed"));
    expect(serial.room.typingEvents.every((event) => event.turnsBySession === undefined)).toBe(
      true,
    );

    // 旧版服务端（supportsConcurrentSessions = false）同样降级串行且不发 turnsBySession
    const legacy = await makeBridge({ maxConcurrentSessions: 3, serverConcurrent: false });
    await legacy.room.connect();
    const m3 = chat({ content: "@agent-a 旧服主" });
    const m4 = chat({ sessionId: s1, content: "@agent-a 旧服子" });
    legacy.room.mention(m3);
    await waitUntil(() => legacy.mainResponder.calls.length === 1);
    legacy.room.mention(m4);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(legacy.responders.get(s1)?.[0]?.calls.length ?? 0).toBe(0);
    legacy.mainResponder.finish(0, "ok-3");
    await waitUntil(() => (legacy.responders.get(s1)?.[0]?.calls.length ?? 0) === 1);
    legacy.responders.get(s1)![0]!.finish(0, "ok-4");
    await waitUntil(() => legacy.room.statuses(m4.id).includes("completed"));
    expect(legacy.room.typingEvents.every((event) => event.turnsBySession === undefined)).toBe(
      true,
    );
  });

  it("单会话取消与单会话换新会话互不干扰，换新后落盘清空对应槽位 threadId", async () => {
    const { room, mainResponder, responders, store } = await makeBridge({
      maxConcurrentSessions: 3,
    });
    await room.connect();
    const s1 = "44444444-4444-4444-8444-444444444444";

    // 先在 main 跑完一轮建立 threadId
    const mInit = chat({ content: "@agent-a 建主会话" });
    room.mention(mInit);
    await waitUntil(() => mainResponder.calls.length === 1);
    mainResponder.finish(0, "main-ready", "th-main-1");
    await waitUntil(() => room.statuses(mInit.id).includes("completed"));

    // 再同时在 main 和 s1 并行跑两轮，然后只取消 s1
    const mMain2 = chat({ content: "@agent-a 主对话长任务" });
    const mSub = chat({ sessionId: s1, content: "@agent-a 子会话待取消任务" });
    room.mention(mMain2);
    room.mention(mSub);
    await waitUntil(
      () => mainResponder.calls.length === 2 && (responders.get(s1)?.[0]?.calls.length ?? 0) === 1,
    );
    room.handlers.onCancel(mSub.id);
    await waitUntil(() => room.statuses(mSub.id).includes("cancelled"));
    // main 丝毫不受影响，正常完成
    expect(mainResponder.calls[1]!.aborted).toBe(false);
    mainResponder.finish(1, "main-finished", "th-main-1");
    await waitUntil(() => room.statuses(mMain2.id).includes("completed"));

    // s1 跑一轮建立 threadId，同时 main 处于空闲；给空闲的 main 换新会话立即生效，不打断正在跑的 s1
    const mSub2 = chat({ sessionId: s1, content: "@agent-a 子会话正常任务" });
    room.mention(mSub2);
    await waitUntil(() => responders.get(s1)![0]!.calls.length === 2);

    room.handlers.onNewSession?.("req-main", "main");
    await waitUntil(() => room.newSessionAcks.some((ack) => ack.requestId === "req-main"));
    expect(room.newSessionAcks.find((ack) => ack.requestId === "req-main")).toEqual({
      requestId: "req-main",
      queued: false,
      sessionId: "main",
    });
    expect(room.newSessionApplied).toContainEqual({ sessionId: "main" });

    // 给忙碌的 s1 换新会话：排队等待 s1 完成，完成后自动清空 s1 的 threadId
    room.handlers.onNewSession?.("req-sub", s1);
    await waitUntil(() => room.newSessionAcks.some((ack) => ack.requestId === "req-sub"));
    expect(room.newSessionAcks.find((ack) => ack.requestId === "req-sub")).toEqual({
      requestId: "req-sub",
      queued: true,
      sessionId: s1,
    });
    responders.get(s1)![0]!.finish(1, "sub-done", "th-sub-1");
    await waitUntil(
      () =>
        room.newSessionApplied.some((item) => item.sessionId === s1) &&
        room.statuses(mSub2.id).includes("completed"),
    );
    // runBatch finally 先触发 reportNewSessionApplied 再异步 store.save()，等落盘完成后核对磁盘状态
    await waitUntil(async () => {
      const saved = await store.load();
      return (
        saved?.threadId === undefined &&
        saved?.sessions?.[s1]?.threadId === undefined &&
        saved?.newSessionRequestedSessions?.[s1] === undefined
      );
    });

    // 换新后下一轮不再续接旧的 th-sub-1
    const mSub3 = chat({ sessionId: s1, content: "@agent-a 换新后重新开工" });
    room.mention(mSub3);
    await waitUntil(() => responders.get(s1)![0]!.calls.length === 3);
    expect(responders.get(s1)![0]!.calls[2]!.input.threadId).toBeUndefined();
    responders.get(s1)![0]!.finish(2, "sub-fresh", "th-sub-2");
    await waitUntil(() => room.statuses(mSub3.id).includes("completed"));
  });

  it("子会话退避只阻塞本会话和全房间换新，其他会话可以立即换新", async () => {
    const sub = "44444444-4444-4444-8444-444444444450";
    const { room, responders, store } = await makeBridge({
      seedState: { threadId: "main-old", sessions: { [sub]: { threadId: "sub-old" } } },
    });
    await room.connect();
    const message = chat({ sessionId: sub });
    room.mention(message);
    await waitUntil(() => responders.get(sub)?.[0]?.calls.length === 1);
    responders.get(sub)![0]!.calls[0]!.reject(new AgentUpstreamError("ECONNRESET", "sub-old"));
    await waitUntil(() => room.reports.some((r) => r.progress?.includes("自动继续")));

    for (const scope of ["main", sub, undefined]) {
      const id = scope ?? "all";
      room.handlers.onNewSession?.(id, scope);
      await waitUntil(() => room.newSessionAcks.some((ack) => ack.requestId === id));
    }
    expect(room.newSessionAcks).toEqual([
      { requestId: "main", sessionId: "main", queued: false },
      { requestId: sub, sessionId: sub, queued: true },
      { requestId: "all", queued: true },
    ]);
    expect(room.newSessionApplied).toEqual([{ sessionId: "main" }]);
    expect((await store.load())?.sessions?.[sub]?.threadId).toBe("sub-old");
    room.handlers.onCancel(message.id);
    await waitUntil(() => room.newSessionApplied.length === 3);
    expect(room.newSessionApplied).toEqual([{ sessionId: "main" }, { sessionId: sub }, {}]);
    expect((await store.load())?.processedMessageIds).toContain(message.id);
  });

  it("空闲非主槽位 Responder 超时自动关闭回收，再次唤醒时新建 Responder 且不影响主槽", async () => {
    const { room, mainResponder, responders } = await makeBridge({
      maxConcurrentSessions: 3,
      idleSlotMs: 50,
    });
    await room.connect();
    const s1 = "44444444-4444-4444-8444-444444444445";

    const mSub1 = chat({ sessionId: s1, content: "@agent-a 子会话首次任务" });
    room.mention(mSub1);
    await waitUntil(() => (responders.get(s1)?.[0]?.calls.length ?? 0) === 1);
    responders.get(s1)![0]!.finish(0, "sub-1-done", "th-sub-idle");
    await waitUntil(() => room.statuses(mSub1.id).includes("completed"));

    // 空闲超过 idleSlotMs 后，子会话的 Responder 自动关闭回收，主槽不关闭
    await waitUntil(() => responders.get(s1)![0]!.closed === 1);
    expect(mainResponder.closed).toBe(0);

    // 再次唤醒时新建 Responder 并续接保存的 threadId
    const mSub2 = chat({ sessionId: s1, content: "@agent-a 回收后重新唤醒" });
    room.mention(mSub2);
    await waitUntil(() => (responders.get(s1)?.length ?? 0) === 2);
    expect(responders.get(s1)![1]!.calls[0]!.input.threadId).toBe("th-sub-idle");
    responders.get(s1)![1]!.finish(0, "sub-reborn", "th-sub-idle-2");
    await waitUntil(() => room.statuses(mSub2.id).includes("completed"));
  });

  it("双会话并行期间崩溃重启后，各自从 inflight 与 inflights[sessionId] 独立恢复", async () => {
    const s1 = "55555555-5555-4555-8555-555555555555";
    const mMain = chat({ content: "@agent-a 崩前主任务" });
    const mSub = chat({ sessionId: s1, content: "@agent-a 崩前子任务" });
    const { room, mainResponder, responders, store } = await makeBridge({
      maxConcurrentSessions: 3,
      seedState: {
        lastProcessedSeq: mSub.seq,
        inflight: {
          executionId: "exec-main",
          messageIds: [mMain.id],
          attempts: { [mMain.id]: 1 },
          startedAt: new Date().toISOString(),
          minSeq: mMain.seq,
          runtimePids: [],
        },
        inflights: {
          [s1]: {
            executionId: "exec-sub",
            messageIds: [mSub.id],
            attempts: { [mSub.id]: 1 },
            startedAt: new Date().toISOString(),
            minSeq: mSub.seq,
            runtimePids: [],
            sessionScope: s1,
          },
        },
      },
    });
    room.messages.push(mMain, mSub);
    const inv = (msg: ChatMessage): Invocation => ({
      id: `inv-${msg.id}`,
      roomId: "general",
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      messageId: msg.id,
      agentId: SELF,
      agentName: "agent-a",
      requesterName: "rd",
      requesterType: "human",
      status: "running",
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await room.connect([inv(mMain), inv(mSub)]);
    // 两个会话的中断任务各自自动恢复并并行执行
    await waitUntil(
      () => mainResponder.calls.length === 1 && (responders.get(s1)?.[0]?.calls.length ?? 0) === 1,
    );
    mainResponder.finish(0, "recovered-main", "th-main-r");
    responders.get(s1)![0]!.finish(0, "recovered-sub", "th-sub-r");
    await waitUntil(
      () =>
        room.statuses(mMain.id).includes("completed") &&
        room.statuses(mSub.id).includes("completed"),
    );
    // 等待两槽收尾落盘后，磁盘 inflight 与 inflights 全部清空
    await waitUntil(async () => {
      const saved = await store.load();
      return saved?.inflight === undefined && saved?.inflights === undefined;
    });
  });

  it("跨会话自派活（roomPost.forwarded）抵达正在运行的子会话时，不误判为本轮 toolMessages 吞掉终稿", async () => {
    const { room, responders } = await makeBridge({ maxConcurrentSessions: 3 });
    await room.connect();
    const s1 = "66666666-6666-4666-8666-666666666666";

    // 1. Turn 1 正在运行期间，主对话 via hive_room_post 往 s1 自派活（senderId === SELF，text.key === roomPost.forwarded）
    const mTurn1 = chat({ sessionId: s1, content: "@agent-a 子会话第一轮" });
    room.mention(mTurn1);
    await waitUntil(() => (responders.get(s1)?.[0]?.calls.length ?? 0) === 1);
    const relayedTask = chat({
      sessionId: s1,
      senderId: SELF,
      senderName: "agent-a",
      senderType: "agent",
      content: "从主对话转来的任务：@agent-a 请核对配置",
      mentions: ["agent-a"],
      text: { key: "roomPost.forwarded", params: { from: "general", body: "@agent-a 请核对配置" } },
    });
    room.messages.push(relayedTask);

    // Turn 1 以短确认「已发送」收尾：不得误把 relayedTask 当作已发回复而吞掉终稿
    responders.get(s1)![0]!.finish(0, "已发送", "th-s1-a");
    await waitUntil(() => room.statuses(mTurn1.id).includes("completed"));
    expect(room.sent).toHaveLength(1);
    expect(room.sent[0]!.content).toBe("已发送");
    const completed1 = room.reports.find(
      (item) => item.messageId === mTurn1.id && item.status === "completed",
    );
    expect(completed1?.replyMessageId).toBeTruthy();
    expect(completed1?.replyMessageId).not.toBe(relayedTask.id);

    // 2. Turn 2 期间同样收到 roomPost.forwarded，Turn 2 输出 NO_REPLY：不污染 replyMessageId
    const mTurn2 = chat({ sessionId: s1, content: "@agent-a 子会话第二轮" });
    room.mention(mTurn2);
    await waitUntil(() => responders.get(s1)![0]!.calls.length === 2);
    const relayedTask2 = chat({
      sessionId: s1,
      senderId: SELF,
      senderName: "agent-a",
      senderType: "agent",
      content: "从主对话转来的第二条任务",
      mentions: ["agent-a"],
      text: { key: "roomPost.forwarded", params: { from: "general", body: "第二条任务" } },
    });
    room.messages.push(relayedTask2);

    responders.get(s1)![0]!.finish(1, "NO_REPLY", "th-s1-a");
    await waitUntil(() => room.statuses(mTurn2.id).includes("completed"));
    expect(room.sent).toHaveLength(1);
    const completed2 = room.reports.find(
      (item) => item.messageId === mTurn2.id && item.status === "completed",
    );
    expect(completed2?.replyMessageId).toBeUndefined();
  });

  it("旧版单槽在子会话崩溃后升级迁移，先迁移顶层 inflight 再删 lane，threadId 恢复到对应子会话槽", async () => {
    const s1 = "77777777-7777-4777-8777-777777777777";
    const mSub = chat({ sessionId: s1, content: "@agent-a 旧版子会话中断任务" });
    const { store } = await makeBridge({
      maxConcurrentSessions: 3,
      seedState: {
        lane: `session/${s1}/main`,
        lastProcessedSeq: mSub.seq,
        inflight: {
          executionId: "exec-legacy-sub",
          messageIds: [mSub.id],
          attempts: { [mSub.id]: 1 },
          startedAt: new Date().toISOString(),
          minSeq: mSub.seq,
          delivering: true,
          threadId: "th-sub-before-crash",
          runtimePids: [],
        },
      },
    });
    const saved = await store.load();
    expect(saved?.threadId).toBeUndefined();
    expect(saved?.lane).toBeUndefined();
    expect(saved?.inflight).toBeUndefined();
    expect(saved?.inflights).toBeUndefined();
    expect(saved?.sessions?.[s1]?.threadId).toBe("th-sub-before-crash");

    // 可自动继续的旧版单槽子会话中断同样恢复到子会话槽，不污染主对话 threadId
    const s2 = "88888888-8888-4888-8888-888888888888";
    const mSub2 = chat({ sessionId: s2, content: "@agent-a 旧版子会话可续接中断" });
    const resumable = await makeBridge({
      maxConcurrentSessions: 3,
      seedState: {
        lane: `session/${s2}/main`,
        lastProcessedSeq: mSub2.seq,
        inflight: {
          executionId: "exec-legacy-sub-resume",
          messageIds: [mSub2.id],
          attempts: { [mSub2.id]: 1 },
          startedAt: new Date().toISOString(),
          minSeq: mSub2.seq,
          mutated: true,
          toolUsed: true,
          threadId: "th-sub-resumable",
          runtimePids: [],
        },
      },
    });
    const savedResumable = await resumable.store.load();
    expect(savedResumable?.threadId).toBeUndefined();
    expect(savedResumable?.sessions?.[s2]?.threadId).toBe("th-sub-resumable");
  });
});

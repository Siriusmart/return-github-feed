import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import type { ChildHandle, SpawnAgent } from "./local-agents.js";
import { BridgeRequests } from "./bridge-requests.js";
import { Peer } from "./test-peer.js";

/** 不会真跑的假进程：本机 Agent 由它占位，Bridge 用测试里的 WebSocket 连接模拟 */
class FakeChild implements ChildHandle {
  private exitListeners: Array<(code: number | null) => void> = [];
  constructor(
    readonly pid: number,
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {}
  onOutput() {}
  onExit(listener: (code: number | null) => void) {
    this.exitListeners.push(listener);
  }
  kill(signal: NodeJS.Signals) {
    void signal;
    for (const listener of this.exitListeners) listener(0);
    this.exitListeners = [];
  }
}

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async () => ({ installed: true, version: null });
const usage = {
  model: "claude-opus-5-5",
  inputTokens: 10,
  cacheWriteTokens: 1_000,
  cacheReadTokens: 120_000,
  outputTokens: 50,
  requests: 2,
  peakContextTokens: 121_010,
  peakCacheWriteTokens: 1_000,
  lastContextTokens: 121_010,
  compactWindow: 400_000,
  contextWindow: 1_000_000,
  cacheTtlMs: 3_600_000,
  lastRequestAt: "2026-11-24T11:00:00.000Z",
};

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function start(options: { agentNewSessionTimeoutMs?: number } = {}) {
  const children: FakeChild[] = [];
  const app = await buildApp({
    databasePath: ":memory:",
    token: "join-token",
    staticDir: "/definitely-not-present",
    localAgents: {
      cli,
      serverUrl: "http://127.0.0.1:8787",
      spawn: vi.fn<SpawnAgent>((_command, args, spawnOptions) => {
        const child = new FakeChild(5000 + children.length, args, spawnOptions.env);
        children.push(child);
        return child;
      }),
      probe,
    },
    ...(options.agentNewSessionTimeoutMs
      ? { agentNewSessionTimeoutMs: options.agentNewSessionTimeoutMs }
      : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const join = async (
    username: string,
    participantType: "human" | "agent",
    features?: string[],
    roomId = "general",
  ) => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      participantType,
      roomId,
      token: "join-token",
      ...(features ? { features } : {}),
    });
    const snapshot = (await peer.next((event) => event.type === "room.snapshot")) as Extract<
      ServerEvent,
      { type: "room.snapshot" }
    >;
    return { peer, snapshot };
  };
  const localSecret = (app as unknown as { localSecret: string }).localSecret;
  const session = (
    await app.inject({
      method: "GET",
      url: "/api/local/session",
      headers: { "x-hive-owner": localSecret },
    })
  ).json() as {
    ownerToken: string;
  };
  const owner = { "x-hive-owner": session.ownerToken };
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only" },
    })
  ).json() as { agent: { id: string } };
  await vi.waitFor(() => expect(children).toHaveLength(1));
  const agentId = created.agent.id;
  const newSession = (payload: unknown, headers: Record<string, string> = owner) =>
    app.inject({
      method: "POST",
      url: `/api/local/agents/${agentId}/new-session`,
      headers,
      payload: payload as Record<string, unknown>,
    });
  const sessionInRoom = async () =>
    (
      await app.inject({
        method: "GET",
        url: `/api/local/agents/${agentId}/session?roomId=general`,
        headers: owner,
      })
    ).json() as { available: boolean; sessionId?: string };
  return { app, owner, join, agentId, newSession, sessionInRoom };
}

type Presence = Extract<ServerEvent, { type: "presence.changed" }>;
/** 把缓冲里这个成员旧的成员信息清掉：接下来等到的才是这次改动之后的那一条 */
function drainPresence(peer: Peer, username: string) {
  const kept = peer.events.filter(
    (event) => !(event.type === "presence.changed" && event.participant.username === username),
  );
  peer.events.splice(0, peer.events.length, ...kept);
}
const presenceOf = (peer: Peer, username: string, pick: (participant: Participant) => boolean) =>
  peer.next(
    (event) =>
      event.type === "presence.changed" &&
      event.participant.username === username &&
      pick(event.participant),
  ) as Promise<Presence>;

describe("给本机 Agent 换新会话", () => {
  it("空闲时：Bridge 收到请求并应答，旧会话不能再在终端里接着，成员里的上下文清掉", async () => {
    const { join, newSession, sessionInRoom } = await start();
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    const alice = await join("Alice", "human");
    // 快照里声明认 agent.new-session.applied：没连上时没发出去的那条，Bridge 据此才敢补发
    expect(bridge.snapshot.features).toContain("new-session");
    // 它报过会话和一轮用量：终端里能接着，成员里带着上下文
    bridge.peer.send({ type: "agent.session", sessionId: "sess-old", cwd: "/repo" });
    alice.peer.send({ type: "message.send", clientMessageId: "c1", content: "@rd-claude 看一下" });
    const mention = (await bridge.peer.next(
      (event) => event.type === "agent.mentioned",
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    bridge.peer.send({
      type: "invocation.report",
      messageId: mention.message.id,
      status: "completed",
      usage,
    });
    await presenceOf(alice.peer, "rd-claude", (participant) => participant.context !== undefined);
    expect(await sessionInRoom()).toMatchObject({ available: true, sessionId: "sess-old" });

    // 模拟 Bridge：收到请求，回「已换好」和生效通知
    const requests: Array<{ requestId: string }> = [];
    bridge.peer.socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as { type?: string; requestId?: string };
      if (event.type !== "agent.new-session" || !event.requestId) return;
      requests.push({ requestId: event.requestId });
      bridge.peer.send({
        type: "agent.new-session.applied",
      });
      bridge.peer.send({
        type: "agent.new-session.ack",
        requestId: event.requestId,
        queued: false,
      });
    });

    drainPresence(alice.peer, "rd-claude");
    const response = await newSession({ roomId: "general" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ queued: false, agent: { name: "rd-claude" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    // 旧会话的上下文不再适用；这一轮实际用的模型是另一回事，照旧带着
    const cleared = await presenceOf(
      alice.peer,
      "rd-claude",
      (participant) => participant.context === undefined && participant.lastModel !== undefined,
    );
    expect(cleared.participant.newSessionPending).toBeUndefined();
    expect(await sessionInRoom()).toEqual({ available: false });
  });

  it("正忙时：应答「已安排」后成员里标出来，旧会话还能接着；生效后才清掉", async () => {
    const { join, newSession, sessionInRoom } = await start();
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    const alice = await join("Alice", "human");
    bridge.peer.send({ type: "agent.session", sessionId: "sess-old", cwd: "/repo" });
    await vi.waitFor(async () =>
      expect(await sessionInRoom()).toMatchObject({ available: true, sessionId: "sess-old" }),
    );
    bridge.peer.socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as { type?: string; requestId?: string };
      if (event.type === "agent.new-session" && event.requestId)
        bridge.peer.send({
          type: "agent.new-session.ack",
          requestId: event.requestId,
          queued: true,
        });
    });

    drainPresence(alice.peer, "rd-claude");
    const response = await newSession({ roomId: "general" });
    expect(response.json()).toMatchObject({ queued: true });
    const pending = await presenceOf(
      alice.peer,
      "rd-claude",
      (participant) => participant.newSessionPending === true,
    );
    expect(pending.participant.id).toBe(
      bridge.snapshot.participants.find(
        (participant: Participant) => participant.username === "rd-claude",
      )?.id,
    );
    // 还没换：旧会话还在用，终端里照样能接着
    expect(await sessionInRoom()).toMatchObject({ available: true, sessionId: "sess-old" });

    // 手上的任务做完，Bridge 换好：标记清掉，旧会话不能再接着
    drainPresence(alice.peer, "rd-claude");
    bridge.peer.send({ type: "agent.new-session.applied" });
    await presenceOf(
      alice.peer,
      "rd-claude",
      (participant) => participant.newSessionPending === undefined,
    );
    expect(await sessionInRoom()).toEqual({ available: false });
  });

  it("已安排后它先断线、或者房间里开了新话题：不再标「已安排」", async () => {
    const { join, newSession } = await start();
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    const alice = await join("Alice", "human");
    bridge.peer.socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as { type?: string; requestId?: string };
      if (event.type === "agent.new-session" && event.requestId)
        bridge.peer.send({
          type: "agent.new-session.ack",
          requestId: event.requestId,
          queued: true,
        });
    });
    // 开新话题本来就要丢会话：不用再按「已安排换新会话」显示
    drainPresence(alice.peer, "rd-claude");
    expect((await newSession({ roomId: "general" })).json()).toMatchObject({ queued: true });
    await presenceOf(alice.peer, "rd-claude", (p) => p.newSessionPending === true);
    drainPresence(alice.peer, "rd-claude");
    alice.peer.send({ type: "topic.start" });
    await presenceOf(
      alice.peer,
      "rd-claude",
      (participant) =>
        participant.newSessionPending === undefined && participant.status !== "offline",
    );

    drainPresence(alice.peer, "rd-claude");
    expect((await newSession({ roomId: "general" })).json()).toMatchObject({ queued: true });
    await presenceOf(alice.peer, "rd-claude", (p) => p.newSessionPending === true);
    drainPresence(alice.peer, "rd-claude");
    const closed = bridge.peer.waitClosed();
    bridge.peer.socket.close();
    await closed;
    await presenceOf(alice.peer, "rd-claude", (participant) => participant.status === "offline");
    // 它重新连上来：不再带着「已安排」（Bridge 那边记着，做完照样会换）
    const back = await join("rd-claude", "agent", ["new-session"]);
    const again = back.snapshot.participants.find(
      (participant: Participant) => participant.username === "rd-claude",
    );
    expect(again?.status).toBe("online");
    expect(again?.newSessionPending).toBeUndefined();
  });

  it("不在线、还是旧版程序、不在这个房间：拒绝，什么都不发", async () => {
    const { app, owner, join, newSession } = await start();
    const alice = await join("Alice", "human");
    // 它在这个房间里还没出现过
    const stranger = await newSession({ roomId: "general" });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toMatchObject({ code: "MEMBER_NOT_FOUND" });
    expect(stranger.json().error).toContain("不在这个房间里");
    // 请求格式不对
    expect((await newSession({})).statusCode).toBe(400);
    expect((await newSession({ roomId: "bad room!" })).statusCode).toBe(400);
    // 房间不存在
    const noRoom = await newSession({ roomId: "no-such-room" });
    expect(noRoom.statusCode).toBe(404);
    expect(noRoom.json().code).toBe("ROOM_NOT_FOUND");
    // 房间在，它不是成员
    await join("Bob", "human", undefined, "other");
    const notMember = await newSession({ roomId: "other" });
    expect(notMember.statusCode).toBe(404);
    expect(notMember.json()).toMatchObject({ code: "MEMBER_NOT_FOUND" });

    // 在线，但 Bridge 是旧版（加入时没声明 new-session）：不发，也说明怎么办
    const old = await join("rd-claude", "agent");
    const outdated = await newSession({ roomId: "general" });
    expect(outdated.statusCode).toBe(409);
    expect(outdated.json()).toMatchObject({ code: "AGENT_NEW_SESSION_OUTDATED" });
    expect(outdated.json().error).toContain("旧版程序");
    expect(old.peer.events.some((event) => event.type === "agent.new-session")).toBe(false);

    // 它在这个房间里，但不在线
    const closed = old.peer.waitClosed();
    old.peer.socket.close();
    await closed;
    const offline = await newSession({ roomId: "general" });
    expect(offline.statusCode).toBe(409);
    expect(offline.json()).toMatchObject({ code: "AGENT_NEW_SESSION_OFFLINE" });
    expect(offline.json().error).toContain("现在不在线");
    expect(alice.peer.events.some((event) => event.type === "agent.new-session")).toBe(false);

    // 不是房主
    expect((await newSession({ roomId: "general" }, {})).statusCode).toBe(401);
    // 不认这个本机 Agent
    const missing = await app.inject({
      method: "POST",
      url: "/api/local/agents/00000000-0000-4000-8000-00000000dead/new-session",
      headers: owner,
      payload: { roomId: "general" },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe("LOCAL_AGENT_NOT_FOUND");
  });

  it("Bridge 不回应：按失败返回，不留「已安排」", async () => {
    const { join, newSession } = await start({ agentNewSessionTimeoutMs: 80 });
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    const alice = await join("Alice", "human");
    const response = await newSession({ roomId: "general" });
    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({ code: "AGENT_NEW_SESSION_NO_REPLY" });
    expect(response.json().error).toContain("没有回应");
    expect(bridge.peer.events.filter((event) => event.type === "agent.new-session")).toHaveLength(
      1,
    );
    expect(
      alice.peer.events.some(
        (event) =>
          event.type === "presence.changed" && event.participant.newSessionPending === true,
      ),
    ).toBe(false);
  });

  it("Bridge 收到请求后断线：同样按失败返回，不用等到超时", async () => {
    const { join, newSession } = await start({ agentNewSessionTimeoutMs: 10_000 });
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    bridge.peer.socket.on("message", (raw) => {
      if ((JSON.parse(raw.toString()) as { type?: string }).type === "agent.new-session")
        bridge.peer.socket.close();
    });
    const response = await newSession({ roomId: "general" });
    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({ code: "AGENT_NEW_SESSION_NO_REPLY" });
  });

  it("只认请求发给的那条连接的回答：别的 Agent 冒充应答不算", async () => {
    const { join, newSession } = await start({ agentNewSessionTimeoutMs: 5_000 });
    const bridge = await join("rd-claude", "agent", ["new-session"]);
    const other = await join("other-agent", "agent", ["new-session"]);
    let requestId: string | undefined;
    bridge.peer.socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString()) as { type?: string; requestId?: string };
      if (event.type === "agent.new-session" && event.requestId) requestId = event.requestId;
    });
    // 冒充的先到：说「已经换好」。真的那条后到：说「已安排」。以真的为准
    const pending = newSession({ roomId: "general" });
    await vi.waitFor(() => expect(requestId).toBeTruthy());
    other.peer.send({ type: "agent.new-session.ack", requestId, queued: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    bridge.peer.send({ type: "agent.new-session.ack", requestId, queued: true });
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ queued: true });
  });
});

describe("BridgeRequests", () => {
  it("只认发给的那条连接回的；断线、超时按失败收尾", async () => {
    vi.useFakeTimers();
    try {
      const requests = new BridgeRequests<string>("test", 1_000);
      const sent: string[] = [];
      const owner = {};
      const outsider = {};
      const answer = requests.request(owner, (requestId) => sent.push(requestId));
      expect(requests.resolve(outsider, sent[0]!, "forged")).toBe(false);
      expect(requests.resolve(owner, sent[0]!, "real")).toBe(true);
      expect(await answer).toBe("real");
      // 已经回过的 requestId 再回不认
      expect(requests.resolve(owner, sent[0]!, "late")).toBe(false);

      const dropped = requests.request(owner, () => undefined);
      const droppedAssertion = expect(dropped).rejects.toMatchObject({ reason: "disconnected" });
      requests.dropFor(outsider);
      requests.dropFor(owner);
      await droppedAssertion;

      const timedOut = requests.request(owner, () => undefined);
      const timeoutAssertion = expect(timedOut).rejects.toMatchObject({ reason: "timeout" });
      await vi.advanceTimersByTimeAsync(1_001);
      await timeoutAssertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Invocation } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

/**
 * 跨房间调用附带目标 Agent 的展示头像（agentAvatar）与运行时（agentProvider）：
 * 网页侧栏不需要打开目标房间或加载其成员快照，就能在房间行转圈与折叠分组头准确显示图标。
 */
describe("invocation agent appearance enrichment", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];

  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
  });

  async function start() {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const ownerHeaders = {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    };

    const join = async (
      username: string,
      participantType: "human" | "agent",
      options: { roomId?: string; provider?: string } = {},
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        token: "test-token",
        roomId: options.roomId ?? "general",
        ...(options.provider ? { provider: options.provider } : {}),
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      return { peer, snapshot };
    };

    const createRoom = (id: string) =>
      fetch(`${base}/api/rooms`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ id, name: id, createdBy: "rd" }),
      });

    return { base, ownerHeaders, join, createRoom };
  }

  it("跨房间接口、实时事件与快照都携带 agentProvider，并按模型厂商补齐 agentAvatar", async () => {
    const { base, ownerHeaders, join, createRoom } = await start();
    expect((await createRoom("frontend")).status).toBe(201);

    // 观察者停在 general，两个 Agent 都在未打开的 frontend 房间工作
    const { peer: observer } = await join("rd", "human", { roomId: "general" });
    const { peer: sender } = await join("rd-fe", "human", { roomId: "frontend" });
    const { peer: agyAgent } = await join("rd-agy", "agent", {
      roomId: "frontend",
      provider: "agy",
    });
    const { peer: glmAgent } = await join("glm", "agent", {
      roomId: "frontend",
      provider: "omp",
    });

    // 先让 glm 跑完一轮带智谱模型的调用，使服务端记录其最新模型 -> 自动头像解析为 zhipu
    sender.send({ type: "message.send", clientMessageId: "seed-glm", content: "@glm 热身" });
    const seedMention = await glmAgent.next((event) => event.type === "agent.mentioned");
    const seedMsgId = seedMention.type === "agent.mentioned" ? seedMention.message.id : "";
    glmAgent.send({
      type: "invocation.report",
      messageId: seedMsgId,
      status: "completed",
      usage: {
        model: "glm-5",
        inputTokens: 100,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 20,
        requests: 1,
        peakContextTokens: 100,
        peakCacheWriteTokens: 0,
        lastRequestAt: "2026-12-28T00:00:00.000Z",
      },
    });
    await observer.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === seedMsgId &&
        event.invocation.status === "completed",
    );

    // 两个 Agent 同时在 frontend 开始执行
    sender.send({
      type: "message.send",
      clientMessageId: "run-both",
      content: "@rd-agy @glm 一起排查",
    });
    const agyMention = await agyAgent.next((event) => event.type === "agent.mentioned");
    const glmMention = await glmAgent.next((event) => event.type === "agent.mentioned");
    const msgId = agyMention.type === "agent.mentioned" ? agyMention.message.id : "";
    expect(glmMention.type === "agent.mentioned" && glmMention.message.id).toBe(msgId);

    agyAgent.send({ type: "invocation.report", messageId: msgId, status: "running" });
    glmAgent.send({ type: "invocation.report", messageId: msgId, status: "running" });

    const seenRunning = new Map<string, Invocation>();
    while (seenRunning.size < 2) {
      const event = await observer.next(
        (item) =>
          item.type === "invocation.updated" &&
          item.invocation.messageId === msgId &&
          item.invocation.status === "running",
      );
      if (event.type === "invocation.updated") {
        seenRunning.set(event.invocation.agentName, event.invocation);
      }
    }

    // 实时跨房间事件：agy 沿用运行时图标（agentProvider="agy"，无需 agentAvatar 覆盖）；glm 识别出智谱头像
    expect(seenRunning.get("rd-agy")).toMatchObject({ agentProvider: "agy" });
    expect(seenRunning.get("rd-agy")?.agentAvatar).toBeUndefined();
    expect(seenRunning.get("glm")).toMatchObject({
      agentProvider: "omp",
      agentAvatar: "zhipu",
    });

    // GET /api/invocations 跨房间拉取同样附带头像与运行时
    const activeRes = await fetch(`${base}/api/invocations`, { headers: ownerHeaders });
    expect(activeRes.status).toBe(200);
    const activeBody = (await activeRes.json()) as { invocations: Invocation[] };
    expect(activeBody.invocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          roomId: "frontend",
          agentName: "rd-agy",
          agentProvider: "agy",
          status: "running",
        }),
        expect.objectContaining({
          roomId: "frontend",
          agentName: "glm",
          agentProvider: "omp",
          agentAvatar: "zhipu",
          status: "running",
        }),
      ]),
    );

    // GET /api/rooms/:roomId/invocations 和新加入者的 room.snapshot 同样一致
    const roomInvRes = await fetch(`${base}/api/rooms/frontend/invocations`, {
      headers: ownerHeaders,
    });
    const roomInvBody = (await roomInvRes.json()) as { invocations: Invocation[] };
    expect(roomInvBody.invocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentName: "glm",
          agentProvider: "omp",
          agentAvatar: "zhipu",
        }),
      ]),
    );

    const { snapshot } = await join("viewer", "human", { roomId: "frontend" });
    expect(snapshot.type).toBe("room.snapshot");
    if (snapshot.type === "room.snapshot") {
      expect(snapshot.invocations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentName: "rd-agy",
            agentProvider: "agy",
          }),
          expect.objectContaining({
            agentName: "glm",
            agentProvider: "omp",
            agentAvatar: "zhipu",
          }),
        ]),
      );
    }

    // HTTP 取消接口返回的调用对象同样保留外观字段
    const cancelRes = await fetch(`${base}/api/invocations/${seenRunning.get("glm")!.id}/cancel`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ by: "rd" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelled = (await cancelRes.json()) as { invocation: Invocation };
    expect(cancelled.invocation).toMatchObject({
      status: "cancelling",
      agentProvider: "omp",
      agentAvatar: "zhipu",
    });
  });

  it("GET /api/invocations 对已撤回消息的调用同样做脱敏并保留图标字段", async () => {
    const { base, ownerHeaders, join } = await start();
    const { peer: alice } = await join("Alice", "human");
    const { peer: helper } = await join("helper", "agent", { provider: "codex" });

    alice.send({ type: "message.send", clientMessageId: "rec-1", content: "@helper 机密任务" });
    const mention = await helper.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    helper.send({
      type: "invocation.report",
      messageId,
      status: "running",
      progress: "正在读取机密内容",
    });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );

    alice.send({ type: "message.delete", messageId });
    await alice.next((event) => event.type === "message.deleted");

    const activeRes = await fetch(`${base}/api/invocations`, { headers: ownerHeaders });
    const activeBody = (await activeRes.json()) as { invocations: Invocation[] };
    const found = activeBody.invocations.find((item) => item.messageId === messageId);
    expect(found).toMatchObject({
      agentName: "helper",
      agentProvider: "codex",
      messageRecalled: true,
    });
    expect(found?.progress).toBeUndefined();
  });
});

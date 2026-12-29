import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LIMITS,
  agentConfirmedEnded,
  type ChatMessage,
  type FeedbackDiagnostics,
  type Invocation,
  type Participant,
  type ServerEvent,
  type WhiteboardEntry,
} from "@superhive/protocol";
import WebSocket from "ws";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { ModelCatalog } from "./model-catalog.js";

class TestPeer {
  readonly socket: WebSocket;
  private readonly events: ServerEvent[] = [];
  private readonly listeners = new Set<() => void>();

  private constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (raw) => {
      this.events.push(JSON.parse(raw.toString()) as ServerEvent);
      for (const listener of this.listeners) listener();
    });
  }

  static async connect(url: string): Promise<TestPeer> {
    const peer = new TestPeer(url);
    await new Promise<void>((resolve, reject) => {
      peer.socket.once("open", resolve);
      peer.socket.once("error", reject);
    });
    return peer;
  }

  send(event: object): void {
    this.socket.send(JSON.stringify(event));
  }

  async next(predicate: (event: ServerEvent) => boolean, timeoutMs = 1_000): Promise<ServerEvent> {
    const existingIndex = this.events.findIndex(predicate);
    if (existingIndex >= 0) return this.events.splice(existingIndex, 1)[0]!;
    return new Promise<ServerEvent>((resolve, reject) => {
      const check = () => {
        const index = this.events.findIndex(predicate);
        if (index < 0) return;
        cleanup();
        resolve(this.events.splice(index, 1)[0]!);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for WebSocket event."));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.delete(check);
      };
      this.listeners.add(check);
      check();
    });
  }

  /** 取出（并移除）目前已收到、符合条件的全部事件，用来断言「没有收到」 */
  drain(predicate: (event: ServerEvent) => boolean): ServerEvent[] {
    const matched = this.events.filter(predicate);
    for (const event of matched) this.events.splice(this.events.indexOf(event), 1);
    return matched;
  }

  close(): void {
    this.socket.close();
  }

  async closeAndWait(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.socket.once("close", () => resolve());
      this.socket.close();
    });
  }
}

describe("Hive WebSocket protocol", () => {
  const peers: TestPeer[] = [];
  let closeApp: (() => Promise<void>) | undefined;

  afterEach(async () => {
    for (const peer of peers) peer.close();
    peers.length = 0;
    await closeApp?.();
    closeApp = undefined;
  });

  it("uses the configured public URL for HTTPS and WebSocket connection metadata", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      publicUrl: "https://hive.example.com/",
      staticDir: "/definitely-not-present",
    });
    closeApp = () => app.close();

    const response = await app.inject({
      method: "GET",
      url: "/api/meta",
      headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
    });
    expect(response.json()).toMatchObject({
      httpUrl: "https://hive.example.com",
      wsUrl: "wss://hive.example.com/ws",
      mcpUrl: "https://hive.example.com/mcp",
      agentCommand: expect.stringMatching(
        /^npx --yes superhive@latest join --server https:\/\/hive\.example\.com/,
      ),
    });
  });

  it("exposes a daemon instance id through the health check", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      instanceId: "test-instance",
      staticDir: "/definitely-not-present",
    });
    closeApp = () => app.close();

    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.json()).toEqual({
      status: "ok",
      version: expect.any(String),
      pid: process.pid,
      instanceId: "test-instance",
    });
  });

  it("tells hive restart it can hand local Agents over only when it manages them", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      handoverFile: "/definitely-not-present/agent-handover",
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    closeApp = () => app.close();
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toMatchObject({
      handover: true,
    });
    await app.close();

    // 没开本机 Agent：没有可交接的，不报这一项
    const plain = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      handoverFile: "/definitely-not-present/agent-handover",
    });
    closeApp = () => plain.close();
    expect((await plain.inject({ method: "GET", url: "/health" })).json()).not.toHaveProperty(
      "handover",
    );
  });

  it("can expose the workspace command during local development", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      publicUrl: "http://10.0.0.8:8787",
      agentCommandPrefix: "pnpm agent",
      staticDir: "/definitely-not-present",
    });
    closeApp = () => app.close();

    const response = await app.inject({
      method: "GET",
      url: "/api/meta",
      headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
    });
    expect(response.json().agentCommand).toBe(
      "pnpm agent join --server http://10.0.0.8:8787 --name my-agent --token test-token",
    );
  });

  it("exposes only allowlisted feedback build metadata to remote visitors", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "private-test-token",
      incidentRepo: false,
      staticDir: "/definitely-not-present",
    });
    closeApp = () => app.close();
    const response = await app.inject({
      method: "GET",
      url: "/api/meta",
      remoteAddress: "203.0.113.25",
    });
    const metadata = response.json();
    // install（怎么装的：npx / 全局 / 源码 / 桌面端自带）是个枚举，给客户端按它指升级命令；不带路径
    expect(metadata.feedback).toEqual({
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      runMode: "source",
      install: "source",
    });
    expect(metadata).not.toHaveProperty("joinToken");
    expect(metadata).not.toHaveProperty("agentCommand");
    expect(JSON.stringify(metadata.feedback)).not.toMatch(
      /private-test-token|Users|home|203\.0\.113/,
    );
  });

  it("reports the desktop app as the install when the entry point says it launched this Server", async () => {
    // index.ts 读完 HIVE_PUBLIC_URL_MANAGED 就把变量删了（不传给 Agent），所以这个事实经选项传进来
    const app = await buildApp({
      databasePath: ":memory:",
      token: "private-test-token",
      incidentRepo: false,
      staticDir: "/definitely-not-present",
      launchedByDesktop: true,
    });
    closeApp = () => app.close();
    const response = await app.inject({
      method: "GET",
      url: "/api/meta",
      remoteAddress: "203.0.113.25",
    });
    expect(response.json().feedback).toMatchObject({ install: "desktop" });
  });

  it("exposes authenticated Hive MCP tools for an online Agent", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const sender = await TestPeer.connect(wsUrl);
    const target = await TestPeer.connect(wsUrl);
    peers.push(sender, target);
    sender.send({
      type: "participant.join",
      username: "sender-agent",
      participantType: "agent",
      provider: "codex",
      roomId: "general",
      token: "test-token",
    });
    target.send({
      type: "participant.join",
      username: "target-agent",
      participantType: "agent",
      provider: "claude",
      roomId: "general",
      token: "test-token",
    });
    await sender.next((event) => event.type === "room.snapshot");
    await target.next((event) => event.type === "room.snapshot");

    const unauthorized = await app.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    expect(unauthorized.statusCode).toBe(401);

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": "sender-agent",
        },
      },
    });
    const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "hive_ask_human",
      "hive_attachment_read",
      "hive_board_read",
      "hive_board_update",
      "hive_identity_set",
      "hive_incident_report",
      "hive_invoke",
      "hive_members_list",
      "hive_message_send",
      "hive_question_withdraw",
      "hive_room_create",
      "hive_room_post",
      "hive_room_read",
      "hive_rule_propose",
      "hive_schedule_cancel",
      "hive_schedule_create",
      "hive_schedule_list",
      "hive_session_create",
      "hive_todo_add",
      "hive_todo_list",
      "hive_todo_update",
      "hive_wait",
      "hive_worktree_create",
      "hive_worktree_list",
      "hive_worktree_remove",
    ]);
    const members = await client.callTool({ name: "hive_members_list", arguments: {} });
    expect(JSON.stringify(members.structuredContent)).toContain("target-agent");

    const sent = await client.callTool({
      name: "hive_message_send",
      arguments: { content: "@target-agent 请检查", clientMessageId: "mcp-send-1" },
    });
    expect(sent.isError).not.toBe(true);
    const mention = await target.next((event) => event.type === "agent.mentioned");
    expect(mention.type === "agent.mentioned" && mention.message.senderName).toBe("sender-agent");

    const messages = await client.callTool({
      name: "hive_room_read",
      arguments: { afterSeq: 0, limit: 10 },
    });
    expect(JSON.stringify(messages.structuredContent)).toContain("请检查");
    await client.close();
  });

  it("broadcasts new message activity without counting heartbeats, replays or system messages", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-17T10:00:00.000Z"));
      const app = await buildApp({
        databasePath: ":memory:",
        token: "test-token",
        staticDir: "/definitely-not-present",
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      closeApp = () => app.close();
      const port = (app.server.address() as AddressInfo).port;
      const join = async (username: string) => {
        const peer = await TestPeer.connect(`ws://127.0.0.1:${port}/ws`);
        peers.push(peer);
        peer.send({
          type: "participant.join",
          username,
          participantType: "human",
          roomId: "general",
          token: "test-token",
        });
        await peer.next((event) => event.type === "room.snapshot");
        return peer;
      };
      const participants = async () => {
        const response = await app.inject({
          method: "GET",
          url: "/api/rooms/general/participants",
          headers: { Authorization: "Bearer test-token" },
        });
        return (response.json() as { participants: Participant[] }).participants;
      };
      const alice = await join("Alice");
      vi.setSystemTime(new Date("2026-11-17T10:01:00.000Z"));
      const bob = await join("Bob");
      expect((await participants()).map((member) => member.username)).toEqual(["Bob", "Alice"]);

      vi.setSystemTime(new Date("2026-11-17T10:05:00.000Z"));
      const message = { type: "message.send", clientMessageId: "new-activity", content: "hello" };
      alice.send(message);
      await alice.next((event) => event.type === "message.created");
      const changed = await bob.next(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "Alice" &&
          event.participant.lastSeenAt === "2026-11-17T10:05:00.000Z",
      );
      expect(changed.type === "presence.changed" && changed.participant.status).toBe("online");
      expect((await participants()).map((member) => member.username)).toEqual(["Alice", "Bob"]);

      vi.setSystemTime(new Date("2026-11-17T10:06:00.000Z"));
      alice.send({ type: "presence.heartbeat" });
      alice.send(message);
      await alice.next((event) => event.type === "message.created");
      await expect(
        bob.next(
          (event) =>
            event.type === "presence.changed" &&
            event.participant.username === "Alice" &&
            event.participant.lastSeenAt === "2026-11-17T10:06:00.000Z",
          50,
        ),
      ).rejects.toThrow(/timed out/i);

      vi.setSystemTime(new Date("2026-11-17T10:07:00.000Z"));
      alice.send({ type: "topic.start" });
      await alice.next(
        (event) => event.type === "message.created" && event.message.kind === "topic",
      );
      expect((await participants())[0]?.lastSeenAt).toBe("2026-11-17T10:05:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares a human identity across tabs while keeping Agent names unique", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const human = await TestPeer.connect(wsUrl);
    const duplicateHuman = await TestPeer.connect(wsUrl);
    const agentA = await TestPeer.connect(wsUrl);
    const agentB = await TestPeer.connect(wsUrl);
    const duplicateAgent = await TestPeer.connect(wsUrl);
    peers.push(human, duplicateHuman, agentA, agentB, duplicateAgent);

    human.send({
      type: "participant.join",
      username: "Alice",
      participantType: "human",
      roomId: "general",
      token: "test-token",
    });
    const humanSnapshot = await human.next((event) => event.type === "room.snapshot");

    duplicateHuman.send({
      type: "participant.join",
      username: "alice",
      participantType: "human",
      roomId: "general",
      token: "test-token",
    });
    const duplicateSnapshot = await duplicateHuman.next((event) => event.type === "room.snapshot");
    expect(
      humanSnapshot.type === "room.snapshot" &&
        duplicateSnapshot.type === "room.snapshot" &&
        duplicateSnapshot.self.id,
    ).toBe(humanSnapshot.type === "room.snapshot" ? humanSnapshot.self.id : undefined);
    expect(
      duplicateSnapshot.type === "room.snapshot"
        ? duplicateSnapshot.participants.filter(
            (participant) => participant.username.toLocaleLowerCase() === "alice",
          )
        : [],
    ).toHaveLength(1);

    agentA.send({
      type: "participant.join",
      username: "agent-a",
      participantType: "agent",
      provider: "claude",
      roomId: "general",
      token: "test-token",
    });
    const agentSnapshot = await agentA.next((event) => event.type === "room.snapshot");
    expect(agentSnapshot.type === "room.snapshot" && agentSnapshot.self.provider).toBe("claude");

    agentB.send({
      type: "participant.join",
      username: "agent-b",
      participantType: "agent",
      roomId: "general",
      token: "test-token",
    });
    await agentB.next((event) => event.type === "room.snapshot");

    duplicateAgent.send({
      type: "participant.join",
      username: "agent-a",
      participantType: "agent",
      provider: "claude",
      roomId: "general",
      token: "test-token",
    });
    const duplicateError = await duplicateAgent.next(
      (event) => event.type === "error" && event.code === "USERNAME_TAKEN",
    );
    expect(duplicateError.type).toBe("error");

    human.send({
      type: "message.send",
      clientMessageId: "human-1",
      content: "@agent-a please help",
    });
    const created = await human.next((event) => event.type === "message.created");
    expect(created.type === "message.created" && created.message.seq).toBe(1);
    const duplicateCreated = await duplicateHuman.next((event) => event.type === "message.created");
    expect(duplicateCreated.type === "message.created" && duplicateCreated.message.seq).toBe(1);
    const mention = await agentA.next((event) => event.type === "agent.mentioned");
    expect(mention.type === "agent.mentioned" && mention.message.mentions).toContain("agent-a");
    await expect(agentB.next((event) => event.type === "agent.mentioned", 150)).rejects.toThrow(
      /timed out/i,
    );

    await human.closeAndWait();
    const participantsResponse = await fetch(
      `http://127.0.0.1:${port}/api/rooms/general/participants`,
      { headers: { Authorization: "Bearer test-token" } },
    );
    const participantsPayload = (await participantsResponse.json()) as {
      participants: Array<{ username: string; status: string }>;
    };
    expect(
      participantsPayload.participants.find(
        (participant) => participant.username.toLocaleLowerCase() === "alice",
      )?.status,
    ).toBe("online");

    duplicateHuman.send({
      type: "message.send",
      clientMessageId: "human-2",
      content: "still connected from the second tab",
    });
    const secondCreated = await duplicateHuman.next(
      (event) => event.type === "message.created" && event.message.clientMessageId === "human-2",
    );
    expect(secondCreated.type === "message.created" && secondCreated.message.seq).toBe(2);

    const response = await fetch(`http://127.0.0.1:${port}/api/rooms/general/messages?afterSeq=0`, {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { messages: Array<{ content: string }> };
    expect(payload.messages.map((message) => message.content)).toEqual([
      "@agent-a please help",
      "still connected from the second tab",
    ]);
  });

  it("lets a sender recall a message and broadcasts the tombstone to everyone", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const alice = await TestPeer.connect(wsUrl);
    const bob = await TestPeer.connect(wsUrl);
    const agent = await TestPeer.connect(wsUrl);
    peers.push(alice, bob, agent);
    for (const [peer, username, participantType] of [
      [alice, "Alice", "human"],
      [bob, "Bob", "human"],
      [agent, "helper-agent", "agent"],
    ] as const) {
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId: "general",
        token: "test-token",
      });
      await peer.next((event) => event.type === "room.snapshot");
    }

    alice.send({
      type: "message.send",
      clientMessageId: "oops-1",
      content: "@helper-agent 密码是 hunter2",
    });
    const created = await alice.next((event) => event.type === "message.created");
    const original = created.type === "message.created" ? created.message : undefined;
    expect(original?.mentions).toEqual(["helper-agent"]);
    await bob.next((event) => event.type === "message.created");
    await agent.next((event) => event.type === "agent.mentioned");

    // 只有发送者能撤回
    bob.send({ type: "message.delete", messageId: original!.id });
    const forbidden = await bob.next((event) => event.type === "error");
    expect(forbidden.type === "error" && forbidden.code).toBe("FORBIDDEN");

    alice.send({ type: "message.delete", messageId: original!.id });
    for (const peer of [alice, bob, agent]) {
      const deleted = await peer.next((event) => event.type === "message.deleted");
      expect(deleted.type === "message.deleted" && deleted.message).toMatchObject({
        id: original!.id,
        seq: original!.seq,
        content: "",
        mentions: [],
        deletedAt: expect.any(String),
      });
    }

    // REST 增量同步保留 seq 占位但正文为空；MCP 读取直接看不到这条
    const history = (await app
      .inject({
        method: "GET",
        url: "/api/rooms/general/messages?afterSeq=0",
        headers: { Authorization: "Bearer test-token" },
      })
      .then((response) => response.json())) as { messages: Array<{ id: string; content: string }> };
    expect(history.messages).toEqual([
      expect.objectContaining({ id: original!.id, content: "", deletedAt: expect.any(String) }),
    ]);

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": "helper-agent",
        },
      },
    });
    const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    const read = await client.callTool({
      name: "hive_room_read",
      arguments: { afterSeq: 0, limit: 10 },
    });
    expect((read.structuredContent as { messages: unknown[] }).messages).toEqual([]);
    expect(JSON.stringify(read.structuredContent)).not.toContain("hunter2");
    await client.close();

    // 未知消息 id
    alice.send({ type: "message.delete", messageId: "00000000-0000-4000-8000-000000000000" });
    const missing = await alice.next((event) => event.type === "error");
    expect(missing.type === "error" && missing.code).toBe("MESSAGE_NOT_FOUND");
  });

  it("starts a new topic, scopes Agent reads to it, and lets the local owner clear the room", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const alice = await TestPeer.connect(wsUrl);
    const agent = await TestPeer.connect(wsUrl);
    peers.push(alice, agent);
    for (const [peer, username, participantType] of [
      [alice, "Alice", "human"],
      [agent, "helper-agent", "agent"],
    ] as const) {
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId: "general",
        token: "test-token",
      });
      await peer.next((event) => event.type === "room.snapshot");
    }

    alice.send({ type: "message.send", clientMessageId: "old-1", content: "@helper-agent 旧话题" });
    await agent.next((event) => event.type === "agent.mentioned");
    const old = await alice.next((event) => event.type === "message.created");

    // Agent 不能开启新话题
    agent.send({ type: "topic.start" });
    const forbidden = await agent.next((event) => event.type === "error");
    expect(forbidden.type === "error" && forbidden.code).toBe("TOPIC_FORBIDDEN");

    alice.send({ type: "topic.start" });
    const topicEvent = await alice.next((event) => event.type === "message.created");
    const topic = topicEvent.type === "message.created" ? topicEvent.message : undefined;
    expect(topic).toMatchObject({ kind: "topic", senderName: "Alice", mentions: [] });
    expect(topic!.content).toContain("开启了新话题");
    alice.send({ type: "message.send", clientMessageId: "new-1", content: "新话题的第一条" });
    await alice.next((event) => event.type === "message.created");

    // MCP 只读到当前话题（分隔本身及之后），即使 Agent 要求从头读
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": "helper-agent",
        },
      },
    });
    const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    const read = await client.callTool({
      name: "hive_room_read",
      arguments: { afterSeq: 0, limit: 50 },
    });
    const contents = (
      read.structuredContent as { messages: Array<{ content: string }> }
    ).messages.map((message) => message.content);
    expect(contents.some((content) => content.includes("旧话题"))).toBe(false);
    expect(contents.at(-1)).toBe("新话题的第一条");
    await client.close();

    // 清空房间：需要本机房主凭证，操作人必须是房间里的人类成员
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
      hostPlatform?: string;
    };
    // 本机 Agent 跑在 Server 所在电脑上：网页按这个平台说明工作区档有没有系统沙箱，不看浏览器平台
    expect(session.hostPlatform).toBe(process.platform);
    const clear = (username: string, owner = session.ownerToken) =>
      app.inject({
        method: "POST",
        url: "/api/local/rooms/general/clear",
        headers: { "x-hive-owner": owner },
        payload: { username },
      });
    expect((await clear("Alice", "test-token")).statusCode).toBe(401);
    expect((await clear("helper-agent")).statusCode).toBe(403);
    const cleared = await clear("Alice");
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().removed.messages).toBe(3);
    for (const peer of [alice, agent]) {
      const event = await peer.next((candidate) => candidate.type === "room.cleared");
      expect(event.type === "room.cleared" && event.message).toMatchObject({ kind: "topic" });
    }
    const history = (await app
      .inject({
        method: "GET",
        url: "/api/rooms/general/messages?afterSeq=0",
        headers: { Authorization: "Bearer test-token" },
      })
      .then((response) => response.json())) as {
      messages: Array<{ seq: number; content: string }>;
    };
    expect(history.messages).toHaveLength(1);
    expect(history.messages[0]!.content).toContain("清空了房间");
    // seq 继续递增，不复用：各 Agent 记录的处理进度不会因此错乱
    const oldSeq = old.type === "message.created" ? old.message.seq : 0;
    expect(history.messages[0]!.seq).toBeGreaterThan(oldSeq + 2);
    const invocations = (await app
      .inject({
        method: "GET",
        url: "/api/invocations?roomId=general",
        headers: { Authorization: "Bearer test-token" },
      })
      .then((response) => response.json())) as { invocations: unknown[] };
    expect(invocations.invocations).toEqual([]);
  });

  it("manages the room registry and broadcasts cross-room activity", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    const authHeaders = { Authorization: "Bearer test-token" };
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    expect((await fetch(`${baseUrl}/api/rooms`)).status).toBe(401);
    const initialList = (await (
      await fetch(`${baseUrl}/api/rooms`, { headers: authHeaders })
    ).json()) as { rooms: Array<{ id: string }> };
    expect(initialList.rooms.map((room) => room.id)).toEqual(["general"]);

    const created = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "frontend", name: "前端", createdBy: "Alice" }),
    });
    expect(created.status).toBe(201);
    // 建房间时写了是谁建的：那个人已经是成员（离线），网页切进去、飞书「切换房间」都认（rd #14855）
    const frontendMembers = (await (
      await fetch(`${baseUrl}/api/rooms/frontend/participants`, { headers: authHeaders })
    ).json()) as { participants: Array<{ username: string; type: string; status: string }> };
    expect(frontendMembers.participants).toEqual([
      expect.objectContaining({ username: "Alice", type: "human", status: "offline" }),
    ]);
    const duplicate = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "frontend" }),
    });
    expect(duplicate.status).toBe(409);

    const renamed = await fetch(`${baseUrl}/api/rooms/frontend`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "前端协作" }),
    });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { room: { name: string } }).room.name).toBe("前端协作");

    const protectedRoom = await fetch(`${baseUrl}/api/rooms/general`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(protectedRoom.status).toBe(400);

    const watcher = await TestPeer.connect(wsUrl);
    const roamer = await TestPeer.connect(wsUrl);
    peers.push(watcher, roamer);
    watcher.send({
      type: "participant.join",
      username: "Watcher",
      participantType: "human",
      roomId: "general",
      token: "test-token",
    });
    await watcher.next((event) => event.type === "room.snapshot");

    roamer.send({
      type: "participant.join",
      username: "Roamer",
      participantType: "human",
      roomId: "adhoc",
      token: "test-token",
    });
    await roamer.next((event) => event.type === "room.snapshot");
    const registered = await watcher.next(
      (event) => event.type === "rooms.changed" && event.room.id === "adhoc",
    );
    expect(registered.type === "rooms.changed" && registered.room.name).toBe("adhoc");

    roamer.send({ type: "message.send", clientMessageId: "adhoc-1", content: "hello from adhoc" });
    const activity = await watcher.next(
      (event) => event.type === "room.activity" && event.roomId === "adhoc" && event.latestSeq > 0,
    );
    expect(activity.type === "room.activity" && activity.onlineCount).toBe(1);
    // 带着最近一条消息的时间，侧栏按它排不置顶的房间
    const adhocActivityAt = activity.type === "room.activity" ? activity.lastActivityAt : undefined;
    expect(adhocActivityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await expect(watcher.next((event) => event.type === "message.created", 150)).rejects.toThrow(
      /timed out/i,
    );

    await roamer.closeAndWait();
    const archivedResponse = await fetch(`${baseUrl}/api/rooms/adhoc`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(archivedResponse.status).toBe(200);

    const blocked = await TestPeer.connect(wsUrl);
    peers.push(blocked);
    blocked.send({
      type: "participant.join",
      username: "Blocked",
      participantType: "human",
      roomId: "adhoc",
      token: "test-token",
    });
    const blockedError = await blocked.next(
      (event) => event.type === "error" && event.code === "ROOM_ARCHIVED",
    );
    expect(blockedError.type).toBe("error");
    await new Promise<void>((resolve) => blocked.socket.once("close", () => resolve()));

    const restoredResponse = await fetch(`${baseUrl}/api/rooms/adhoc`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ archived: false }),
    });
    expect(restoredResponse.status).toBe(200);
    const restored = await TestPeer.connect(wsUrl);
    peers.push(restored);
    restored.send({
      type: "participant.join",
      username: "Returning",
      participantType: "human",
      roomId: "adhoc",
      token: "test-token",
    });
    await restored.next((event) => event.type === "room.snapshot");

    const finalList = (await (
      await fetch(`${baseUrl}/api/rooms`, { headers: authHeaders })
    ).json()) as { rooms: Array<{ id: string; latestSeq: number }> };
    expect(finalList.rooms.map((room) => room.id).sort()).toEqual(["adhoc", "frontend", "general"]);
    expect(finalList.rooms.find((room) => room.id === "adhoc")?.latestSeq).toBeGreaterThan(0);

    // 置顶：房主整份写回顺序，存在服务端（换设备也一样），改动的房间广播给所有人
    const pinsBefore = (await (
      await fetch(`${baseUrl}/api/rooms`, { headers: authHeaders })
    ).json()) as { rooms: Array<{ id: string; pinned?: number; lastActivityAt?: string }> };
    expect(pinsBefore.rooms.every((room) => room.pinned === undefined)).toBe(true);
    expect(pinsBefore.rooms.find((room) => room.id === "adhoc")?.lastActivityAt).toBe(
      adhocActivityAt,
    );
    expect(pinsBefore.rooms.find((room) => room.id === "frontend")?.lastActivityAt).toBeUndefined();

    expect(
      (
        await fetch(`${baseUrl}/api/room-pins`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomIds: ["frontend"] }),
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    const pinned = await fetch(`${baseUrl}/api/room-pins`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ roomIds: ["frontend", "missing", "general", "frontend"] }),
    });
    expect(pinned.status).toBe(200);
    // 不存在的、重复的去掉
    expect(await pinned.json()).toEqual({ roomIds: ["frontend", "general"] });
    const pinnedFrontend = await restored.next(
      (event) => event.type === "rooms.changed" && event.room.id === "frontend",
    );
    expect(pinnedFrontend.type === "rooms.changed" && pinnedFrontend.room.pinned).toBe(0);
    const pinnedList = (await (
      await fetch(`${baseUrl}/api/rooms`, { headers: authHeaders })
    ).json()) as { rooms: Array<{ id: string; pinned?: number }> };
    expect(Object.fromEntries(pinnedList.rooms.map((room) => [room.id, room.pinned]))).toEqual({
      frontend: 0,
      general: 1,
      adhoc: undefined,
    });

    await fetch(`${baseUrl}/api/room-pins`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ roomIds: ["general"] }),
    });
    const unpinned = await restored.next(
      (event) =>
        event.type === "rooms.changed" &&
        event.room.id === "frontend" &&
        event.room.pinned === undefined,
    );
    expect(unpinned.type).toBe("rooms.changed");
    const generalMoved = await restored.next(
      (event) =>
        event.type === "rooms.changed" && event.room.id === "general" && event.room.pinned === 0,
    );
    expect(generalMoved.type).toBe("rooms.changed");
  });
});

describe("invocation lifecycle, budgets, whiteboard and inbox", () => {
  let closeApp: (() => Promise<void>) | undefined;
  const peers: TestPeer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const peer of peers.splice(0)) peer.close();
    await closeApp?.();
    closeApp = undefined;
  });

  async function startRoom(
    sweepMs?: number,
    now?: () => number,
    enableLocal = false,
    extra: { modelCatalog?: ModelCatalog; databasePath?: string } = {},
  ) {
    const app = await buildApp({
      databasePath: ":memory:",
      ...extra,
      token: "test-token",
      staticDir: "/definitely-not-present",
      ...(sweepMs ? { invocationSweepMs: sweepMs } : {}),
      ...(now ? { now } : {}),
      ...(enableLocal
        ? {
            localAgents: {
              cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
              serverUrl: "http://127.0.0.1:8787",
              probe: async () => ({ installed: false, version: null }),
            },
          }
        : {}),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const join = async (
      username: string,
      participantType: "human" | "agent",
      gitProject?: string,
      features?: string[],
    ) => {
      const peer = await TestPeer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        ...(gitProject ? { gitProject } : {}),
        roomId: "general",
        ...(features ? { features } : {}),
        token: "test-token",
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      return { peer, snapshot };
    };
    return { app, port, join };
  }

  const invocationOf = (event: ServerEvent): Invocation =>
    (event as Extract<ServerEvent, { type: "invocation.updated" }>).invocation;

  function mcpClient(port: number, agentName: string) {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": agentName,
        },
      },
    });
    const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
    return { client, connect: () => client.connect(transport as unknown as Transport) };
  }

  it.each(["main", "B", "A"])(
    "binds MCP to the active %s batch while a deeper delegation waits for retry",
    async (target) => {
      const { join, port, app } = await startRoom();
      const { peer: alice } = await join("Alice", "human");
      const { peer: lead } = await join("lead", "agent", undefined, ["room-sessions"]);
      const { peer: worker } = await join("worker", "agent", undefined, [
        "room-sessions",
        "active-turn",
      ]);
      const session = async (title: string): Promise<string> =>
        (
          await app.inject({
            method: "POST",
            url: "/api/rooms/general/sessions",
            headers: { authorization: "Bearer test-token" },
            payload: { title },
          })
        ).json().id;
      const a = await session("A");
      const targetId = target === "main" ? undefined : target === "A" ? a : await session("B");
      const mention = async (peer: TestPeer) => {
        const event = await peer.next((e) => e.type === "agent.mentioned");
        if (event.type !== "agent.mentioned") throw new Error("missing work");
        return event.message;
      };
      const running = async (message: ChatMessage, progress: string) => {
        worker.send({
          type: "invocation.report",
          messageId: message.id,
          status: "running",
          progress,
        });
        return invocationOf(
          await alice.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.messageId === message.id &&
              e.invocation.progress === progress,
          ),
        );
      };
      const bind = (...messages: ChatMessage[]) =>
        worker.send({
          type: "agent.typing",
          active: true,
          turn: messages.map((message) => ({ messageId: message.id, attempt: 1 })),
        });
      alice.send({
        type: "message.send",
        clientMessageId: randomUUID(),
        content: "@lead start",
        sessionId: a,
      });
      const source = await mention(lead);
      lead.send({
        type: "message.send",
        clientMessageId: randomUUID(),
        parentMessageId: source.id,
        content: "@worker delegated-A",
      });
      const waiting = await mention(worker);
      expect(waiting.hopCount).toBeGreaterThan(0);
      bind(waiting);
      const retry = await running(waiting, "original");
      const api = mcpClient(port, "worker");
      await api.connect();
      try {
        const read = () =>
          api.client.callTool({ name: "hive_room_read", arguments: { afterSeq: 0 } });
        const send = (args: Record<string, unknown>) =>
          api.client.callTool({
            name: "hive_message_send",
            arguments: { content: "result", ...args },
          });
        expect(JSON.stringify(await read())).toContain("delegated-A");
        bind();
        await running(waiting, "waiting");
        expect((await read()).isError).toBe(true);

        alice.send({
          type: "message.send",
          clientMessageId: randomUUID(),
          content: "@worker direct-task",
          sessionId: targetId,
        });
        const current = await mention(worker);
        bind(waiting, current);
        await running(current, "mixed");
        if (targetId === a) {
          // 同批次仍按最高传递深度选父消息，不能被序号更大的普通消息重置。
          expect((await send({ progress: true })).isError).not.toBe(true);
          expect(
            await alice.next((e) => e.type === "message.created" && e.message.kind === "progress"),
          ).toMatchObject({ message: { parentMessageId: waiting.id } });
        } else {
          expect((await read()).isError).toBe(true);
        }
        worker.send({
          type: "agent.typing",
          active: true,
          turn: [{ messageId: current.id, attempt: 2 }],
        });
        await running(current, "stale dispatch");
        expect((await read()).isError).toBe(true);
        bind(current);
        await running(waiting, "queued again");
        const history = JSON.stringify(await read());
        expect(history).toContain("direct-task");
        if (targetId !== a) expect(history).not.toContain("delegated-A");
        expect((await send({ parentMessageId: waiting.id })).isError).toBe(true);
        expect((await send({ progress: true })).isError).not.toBe(true);
        const progress = await alice.next(
          (e) => e.type === "message.created" && e.message.kind === "progress",
        );
        if (progress.type !== "message.created") throw new Error("missing progress");
        expect(progress.message.parentMessageId).toBe(current.id);
        expect(progress.message.sessionId).toBe(targetId);
        alice.send({ type: "invocation.cancel", invocationId: retry.id });
        await alice.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.id === retry.id &&
            e.invocation.status === "cancelling",
        );
        expect((await send({ parentMessageId: current.id, progress: true })).isError).not.toBe(
          true,
        );
      } finally {
        await api.client.close();
      }
    },
  );

  it("keeps session history, MCP tools, pending questions, receipts and read positions scoped", async () => {
    const { join, port, app } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: helper } = await join("helper", "agent", undefined, ["room-sessions"]);
    const { peer: worker } = await join("worker", "agent", undefined, ["room-sessions"]);
    const headers = { authorization: "Bearer test-token" };
    const url = "/api/rooms/general/sessions";
    const post = async (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url, headers, payload });
    const say = async (content: string, sessionId?: string, steer = false) => {
      const clientMessageId = randomUUID();
      alice.send({ type: "message.send", content, clientMessageId, sessionId, steer });
      const event = await alice.next(
        (e) => e.type === "message.created" && e.message.clientMessageId === clientMessageId,
      );
      if (event.type !== "message.created") throw new Error("missing message");
      return event.message;
    };
    const source = await say("source to continue");
    const a: string = (await post({ title: "A", sourceMessageId: source.id })).json().id;
    const b: string = (await post({ title: "B" })).json().id;
    expect((await post({ title: "nested", parentId: a })).statusCode).toBe(400);
    expect((await post({ title: "none", sourceMessageId: randomUUID() })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: "POST", url, payload: { title: "denied" } })).statusCode,
    ).toBe(401);
    const main = await say("main private");
    const first = await say("@helper first", a);
    expect(await helper.next((e) => e.type === "agent.mentioned")).toMatchObject({
      message: { sessionId: a },
    });
    helper.send({
      type: "invocation.report",
      messageId: first.id,
      status: "running",
      contextSeq: first.seq,
    });
    await alice.next((e) => e.type === "invocation.updated" && e.invocation.status === "running");
    const side = await say("@helper side private", b, true);
    const next = await helper.next((e) => e.type === "agent.mentioned");
    expect(next).toMatchObject({ message: { sessionId: b } });
    expect(next).not.toHaveProperty("steer");
    const get = async (query: string) =>
      (await app.inject({ url: "/api/rooms/general/messages?" + query, headers })).json();
    expect((await get("sessionId=" + a)).sessionSource.id).toBe(source.id);
    expect((await get("sessionId=" + b)).messages.map((m: ChatMessage) => m.id)).toEqual([side.id]);
    expect((await get("afterSeq=0")).messages.map((m: ChatMessage) => m.id)).toContain(main.id);
    expect((await get("afterSeq=0")).messages.map((m: ChatMessage) => m.id)).not.toContain(side.id);
    const rooms = {
      general: side.seq,
      ["general/" + a]: side.seq,
      ["general/" + randomUUID()]: side.seq,
    };
    expect(
      (
        await app.inject({ method: "PUT", url: "/api/read-state", headers, payload: { rooms } })
      ).json().rooms,
    ).toEqual({ general: main.seq, ["general/" + a]: first.seq });
    const api = mcpClient(port, "helper");
    await api.connect();
    try {
      const call = (name: string, args: Record<string, unknown>) =>
        api.client.callTool({ name, arguments: args });
      const result = await call("hive_room_read", { afterSeq: 0 });
      expect(JSON.stringify(result)).toContain("first");
      expect(JSON.stringify(result)).not.toContain("private");
      expect(JSON.stringify(await call("hive_room_read", { messageId: source.id }))).toContain(
        "source to continue",
      );
      expect((await call("hive_room_read", { messageId: main.id })).isError).toBe(true);
      expect((await call("hive_room_read", { messageId: side.id })).isError).toBe(true);
      const queued = await alice.next(
        (e) => e.type === "invocation.updated" && e.invocation.messageId === side.id,
      );
      if (queued.type !== "invocation.updated") throw new Error("missing queued task");
      expect(
        (await call("hive_wait", { invocationId: queued.invocation.id, timeoutSeconds: 1 }))
          .isError,
      ).toBe(true);
      expect(
        (await call("hive_message_send", { parentMessageId: side.id, content: "wrong thread" }))
          .isError,
      ).toBe(true);

      expect((await call("hive_invoke", { agent: "worker", task: "check" })).isError).not.toBe(
        true,
      );
      const work = await worker.next((e) => e.type === "agent.mentioned");
      if (work.type !== "agent.mentioned") throw new Error("missing work");
      expect(work.message.sessionId).toBe(a);
      worker.send({ type: "invocation.report", messageId: work.message.id, status: "running" });
      worker.send({ type: "invocation.report", messageId: work.message.id, status: "completed" });
      expect(
        await helper.next((e) => e.type === "agent.mentioned" && e.message.kind === "receipt"),
      ).toMatchObject({ message: { sessionId: a } });
      const ask = await call("hive_ask_human", { question: "choose", options: ["one", "two"] });
      expect(ask.isError).not.toBe(true);
      const question = await alice.next(
        (e) => e.type === "message.created" && e.message.kind === "question",
      );
      if (question.type !== "message.created") throw new Error("missing question");
      expect(question.message.sessionId).toBe(a);
      expect((await post({ id: a, archived: true })).statusCode).toBe(200);
      alice.send({
        type: "question.answer",
        questionMessageId: question.message.id,
        clientMessageId: "answer",
        selected: ["A"],
      });
      expect(
        await helper.next((e) => e.type === "agent.mentioned" && !!e.message.answer),
      ).toMatchObject({ message: { sessionId: a } });
      expect((await post({ id: a, archived: false })).statusCode).toBe(200);
      alice.send({ type: "topic.start", sessionId: a });
      await alice.next(
        (e) =>
          e.type === "message.created" && e.message.kind === "topic" && e.message.sessionId === a,
      );
      expect(await get("sessionId=" + a)).not.toHaveProperty("sessionSource");
      expect((await get("sessionId=" + b)).messages).toHaveLength(1);
    } finally {
      await api.client.close();
    }
  });

  it("托管 Agent 只加入所选房间，建房选择与编辑范围共用持久化规则", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-room-scope-"));
    const databasePath = path.join(directory, "hive.sqlite");
    const seed = new HiveDatabase(databasePath);
    seed.createRoom({ id: "other" });
    const config = {
      provider: "picli" as const,
      access: "workspace" as const,
      cwd: directory,
      model: null,
    };
    const one = seed.createLocalAgent({ ...config, name: "one" }, undefined, {
      mode: "selected",
      rooms: ["general"],
    });
    const all = seed.createLocalAgent({ ...config, name: "everyone" });
    for (const agent of [one, all]) seed.setLocalAgentAutostart(agent.id, false);
    seed.close();
    try {
      const { app, join, port } = await startRoom(undefined, undefined, true, { databasePath });
      const { ownerToken } = (
        await app.inject({
          url: "/api/local/session",
          headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
        })
      ).json();
      const headers = { authorization: "Bearer test-token", "x-hive-owner": ownerToken };
      const rooms = async (name: string) =>
        (
          (await app.inject({ url: "/api/rooms?agent=" + name, headers })).json().rooms as Array<{
            id: string;
          }>
        )
          .map((r) => r.id)
          .sort();
      expect(await rooms("ONE")).toEqual(["general"]);
      const { peer } = await join("one", "agent");
      const create = { method: "POST" as const, url: "/api/rooms", headers };
      expect(
        (
          await app.inject({
            ...create,
            payload: { id: "invalid", agentChanges: [{ id: randomUUID(), join: true }] },
          })
        ).statusCode,
      ).toBe(400);
      expect((await app.inject({ ...create, payload: { id: "future" } })).statusCode).toBe(201);
      const payload = {
        id: "team",
        agentChanges: [
          { id: one.id, join: true },
          { id: all.id, join: false },
        ],
      };
      expect(
        (
          await app.inject({
            ...create,
            headers: { authorization: headers.authorization },
            payload,
          })
        ).statusCode,
      ).toBe(401);
      expect((await app.inject({ ...create, payload })).statusCode).toBe(201);
      await peer.next((e) => e.type === "rooms.changed" && e.room.id === "team");
      expect(peer.drain((e) => e.type === "rooms.changed" && e.room.id === "future")).toHaveLength(
        0,
      );
      expect(await rooms("one")).toEqual(["general", "team"]);
      expect(await rooms("everyone")).toEqual(["future", "general", "other"]);
      const edit = {
        method: "PUT" as const,
        url: "/api/local/agents/" + one.id + "/rooms",
        headers,
      };
      expect(
        (await app.inject({ ...edit, payload: { mode: "selected", rooms: ["missing"] } }))
          .statusCode,
      ).toBe(400);
      expect(
        (await app.inject({ ...edit, payload: { mode: "selected", rooms: ["team"] } })).json().agent
          .roomScope,
      ).toEqual({ mode: "selected", rooms: ["team"] });
      expect(await peer.next((e) => e.type === "error")).toMatchObject({
        code: "ROOM_AGENT_EXCLUDED",
      });
      const retry = await TestPeer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(retry);
      retry.send({
        type: "participant.join",
        participantType: "agent",
        roomId: "general",
        username: "One",
        token: "test-token",
      });
      expect(await retry.next((e) => e.type === "error")).toMatchObject({
        code: "ROOM_AGENT_EXCLUDED",
      });
      await closeApp?.();
      closeApp = undefined;
      const reopened = new HiveDatabase(databasePath);
      try {
        expect(reopened.agentRoomScope("one")).toEqual({ mode: "selected", rooms: ["team"] });
        expect(reopened.agentRoomScope("everyone")).toEqual({ mode: "all", except: ["team"] });
        expect(reopened.findParticipant("general", "one")).toMatchObject({
          roomBlocked: true,
          hidden: true,
          status: "offline",
        });
      } finally {
        reopened.close();
      }
    } finally {
      await closeApp?.();
      closeApp = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("仅从本房间移除外部 Agent，清除主 Agent，恢复时不补做屏蔽期间的提及", async () => {
    const { app, join } = await startRoom();
    const { peer: owner } = await join("owner", "human");
    const { peer, snapshot } = await join("remote", "agent");
    if (snapshot.type !== "room.snapshot") throw new Error();
    const { ownerToken } = (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json().owner;
    const headers = { authorization: "Bearer test-token", "x-hive-owner": ownerToken };
    const update = (payload: object) =>
      app.inject({ method: "PATCH", url: "/api/rooms/general", headers, payload });
    const change = (join: boolean) => update({ agentChanges: [{ id: snapshot.self.id, join }] });
    expect((await update({ leadAgent: "remote" })).statusCode).toBe(200);
    expect((await change(false)).json().room.leadAgent).toBeFalsy();
    await peer.next((e) => e.type === "error" && e.code === "ROOM_AGENT_EXCLUDED");
    owner.send({ type: "message.send", clientMessageId: "ignore", content: "@remote hello" });
    await owner.next((e) => e.type === "message.created" && e.message.content.includes("hello"));
    expect((await change(true)).statusCode).toBe(200);
    const again = await join("remote", "agent");
    expect(again.snapshot).toMatchObject({
      self: { id: snapshot.self.id, roomSinceSeq: expect.any(Number) },
      invocations: [],
    });
    owner.send({ type: "message.send", clientMessageId: "active", content: "@remote now" });
    await again.peer.next((e) => e.type === "agent.mentioned");
    const rejected = await update({
      name: "rollback",
      agentChanges: [{ id: snapshot.self.id, join: false }],
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ code: "AGENT_ROOM_BUSY" });
    expect((await app.inject({ url: "/api/rooms", headers })).json().rooms[0].name).not.toBe(
      "rollback",
    );
  });

  it("tracks a mention from queued to running to completed and keeps it in snapshots", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");

    alice.send({ type: "message.send", clientMessageId: "m1", content: "@helper 看一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const message = mention.type === "agent.mentioned" ? mention.message : undefined;
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    expect(queued).toMatchObject({
      status: "queued",
      agentName: "helper",
      requesterName: "Alice",
      attempts: 1,
    });

    agent.send({ type: "invocation.report", messageId: message!.id, status: "received" });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "queued", receivedAt: expect.any(String) });

    agent.send({
      type: "invocation.report",
      messageId: message!.id,
      status: "running",
      progress: "执行命令：pnpm test",
    });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "running", progress: "执行命令：pnpm test" });

    // Agent 直接带 parentMessageId 回复，即使没有显式回报也会推进为 completed
    agent.send({
      type: "message.send",
      clientMessageId: "reply-1",
      content: "看完了",
      parentMessageId: message!.id,
    });
    const reply = await alice.next(
      (event) => event.type === "message.created" && event.message.senderName === "helper",
    );
    const completed = invocationOf(
      await alice.next((event) => event.type === "invocation.updated"),
    );
    expect(completed).toMatchObject({
      status: "completed",
      replyMessageId: reply.type === "message.created" ? reply.message.id : "",
    });
    expect(completed.progress).toBeUndefined();

    const { snapshot } = await join("Bob", "human");
    expect(snapshot.type === "room.snapshot" && snapshot.invocations).toEqual([
      expect.objectContaining({ id: queued.id, status: "completed" }),
    ]);
  });

  it("shows an agent's context size and cache expiry from its latest usage, until a new topic", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "c1", content: "@helper 看一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const message = mention.type === "agent.mentioned" ? mention.message : undefined;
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
    agent.send({ type: "invocation.report", messageId: message!.id, status: "completed", usage });
    const changed = await alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "helper" &&
        event.participant.context !== undefined,
    );
    expect(changed.type === "presence.changed" && changed.participant.context).toEqual({
      contextTokens: 121_010,
      compactWindow: 400_000,
      contextWindow: 1_000_000,
      cacheExpiresAt: "2026-11-24T12:00:00.000Z",
      at: "2026-11-24T11:00:00.000Z",
    });
    // 这一轮实际用的模型另外带着，开新话题也不丢
    expect(changed.type === "presence.changed" && changed.participant.lastModel).toEqual({
      id: "claude-opus-5-5",
      at: "2026-11-24T11:00:00.000Z",
    });
    // 开新话题：旧会话的上下文不再适用
    alice.send({ type: "topic.start" });
    const cleared = await alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "helper" &&
        event.participant.context === undefined &&
        event.participant.lastModel !== undefined,
    );
    expect(cleared.type === "presence.changed" && cleared.participant.lastModel?.id).toBe(
      "claude-opus-5-5",
    );
  });

  it("restores an agent's context and cache from the usage ledger after a restart, but not across a room clear", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-context-"));
    const databasePath = path.join(directory, "hive.sqlite");
    const seed = new HiveDatabase(databasePath);
    const human = seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    const helper = seed.upsertParticipant({ roomId: "general", username: "helper", type: "agent" });
    const message = seed.createMessage(human, {
      content: "@helper 看一下",
      clientMessageId: "c1",
    }).message;
    const invocation = seed.createInvocation({
      message,
      agent: helper,
      status: "queued",
    }).invocation;
    seed.recordUsage(
      invocation,
      {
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
        firstRequestAt: "2026-11-24T10:59:00.000Z",
        lastRequestAt: "2026-11-24T11:00:00.000Z",
      },
      "2026-11-24T11:00:01.000Z",
    );
    seed.close();

    // 上一轮的上下文只记在内存里：这里是新起的 Server，只能从用量账本补回
    const app = await buildApp({
      databasePath,
      token: "test-token",
      staticDir: "/definitely-not-present",
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closeApp = async () => {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    };
    const port = (app.server.address() as AddressInfo).port;
    const join = async (username: string, participantType: "human" | "agent") => {
      const peer = await TestPeer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId: "general",
        token: "test-token",
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      return {
        peer,
        helper:
          snapshot.type === "room.snapshot"
            ? snapshot.participants.find((participant) => participant.username === "helper")
            : undefined,
      };
    };
    await join("helper", "agent");
    const { peer: alice, helper: restored } = await join("Alice", "human");
    expect(restored?.context).toEqual({
      contextTokens: 121_010,
      compactWindow: 400_000,
      contextWindow: 1_000_000,
      cacheExpiresAt: "2026-11-24T12:00:00.000Z",
      at: "2026-11-24T11:00:00.000Z",
    });

    // 清空房间：话题分隔写进去之前就要把旧会话的去掉，之后也不能再从账本补回来
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const cleared = await app.inject({
      method: "POST",
      url: "/api/local/rooms/general/clear",
      headers: { "x-hive-owner": session.ownerToken },
      payload: { username: "Alice" },
    });
    expect(cleared.statusCode).toBe(200);
    const changed = await alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "helper" &&
        event.participant.context === undefined,
    );
    expect(changed.type === "presence.changed" && changed.participant.lastModel?.id).toBe(
      "claude-opus-5-5",
    );
    const { helper: afterClear } = await join("Bob", "human");
    expect(afterClear?.status).toBe("online");
    expect(afterClear?.context).toBeUndefined();
  });

  it("shows the model vendor's avatar for an agent, the same in every room it is in", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const joinAgent = async (roomId: string) => {
      const peer = await TestPeer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username: "glm2",
        participantType: "agent",
        provider: "omp",
        roomId,
        token: "test-token",
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      const self =
        snapshot.type === "room.snapshot"
          ? snapshot.participants.find((participant) => participant.username === "glm2")
          : undefined;
      return { peer, self };
    };
    const { peer: agent, self } = await joinAgent("general");
    // 还没跑过、也不是本机 Agent：不知道模型，界面按 provider 显示 omp 的图标
    expect(self?.avatar).toBeUndefined();

    alice.send({ type: "message.send", clientMessageId: "a1", content: "@glm2 看一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const message = mention.type === "agent.mentioned" ? mention.message : undefined;
    agent.send({
      type: "invocation.report",
      messageId: message!.id,
      status: "completed",
      usage: {
        model: "zhipu-coding-plan/glm-5.3",
        inputTokens: 10,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 5,
        requests: 1,
        peakContextTokens: 10,
        peakCacheWriteTokens: 0,
        lastRequestAt: "2026-11-30T06:00:00.000Z",
      },
    });
    const changed = await alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "glm2" &&
        event.participant.avatar !== undefined,
    );
    expect(changed.type === "presence.changed" && changed.participant.avatar).toBe("zhipu");
    // 按名字认最近用的模型：在没跑过的房间里也是智谱的图标
    const { self: elsewhere } = await joinAgent("adhoc");
    expect(elsewhere?.avatar).toBe("zhipu");
    // 人不带头像
    const { snapshot } = await join("Bob", "human");
    const bob =
      snapshot.type === "room.snapshot"
        ? snapshot.participants.find((participant) => participant.username === "Bob")
        : undefined;
    expect(bob?.avatar).toBeUndefined();
  });

  it("falls back to the models.dev vendor when the model name alone doesn't tell the maker", async () => {
    // Kimi Code 套餐里的 k3.1-pro 名字里没有 kimi 字样，按名字认不出；资料库说它出自 moonshotai
    const catalog = new ModelCatalog({
      fetch: async () =>
        new Response(
          JSON.stringify({
            "kimi-code-plan-cn": {
              models: {
                "k3.1-pro": {
                  id: "k3.1-pro",
                  name: "Kimi K3.1 Pro",
                  canonical_model_id: "moonshotai/kimi-k3.1-pro",
                },
              },
            },
          }),
        ),
    });
    expect(await catalog.refresh()).toBe(true);
    const { join } = await startRoom(undefined, undefined, false, { modelCatalog: catalog });
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("kimi-plan", "agent");
    alice.send({ type: "message.send", clientMessageId: "s1", content: "@kimi-plan 看一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const message = mention.type === "agent.mentioned" ? mention.message : undefined;
    agent.send({
      type: "invocation.report",
      messageId: message!.id,
      status: "completed",
      usage: {
        model: "k3.1-pro",
        inputTokens: 10,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 5,
        requests: 1,
        peakContextTokens: 10,
        peakCacheWriteTokens: 0,
        lastRequestAt: "2026-11-30T06:00:00.000Z",
      },
    });
    const changed = await alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "kimi-plan" &&
        event.participant.avatar !== undefined,
    );
    expect(changed.type === "presence.changed" && changed.participant.avatar).toBe("kimi");
  });

  it("acknowledges stale reports without ending a retry or replacing its usage", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent, snapshot } = await join("helper", "agent");
    expect(snapshot.type === "room.snapshot" && snapshot.features).toContain("report-ack");
    alice.send({ type: "message.send", clientMessageId: "work", content: "@helper 做一下" });
    const task = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    const messageId = task.messageId;
    expect(await agent.next((event) => event.type === "agent.mentioned")).toMatchObject({
      attempt: 1,
    });
    const report = { type: "invocation.report" as const, messageId, attempt: 1 };
    const ack = (attempt: number) =>
      agent.next(
        (event) =>
          event.type === "invocation.report-ack" &&
          event.messageId === messageId &&
          event.attempt === attempt,
      );
    agent.send({ ...report, status: "uncertain", detailText: { key: "bridge.reconnectedGone" } });
    await ack(1);
    alice.send({ type: "invocation.retry", invocationId: task.id });
    expect(await agent.next((event) => event.type === "agent.mentioned")).toMatchObject({
      attempt: 2,
      retry: true,
    });
    agent.send({ ...report, attempt: 2, status: "running", progress: "second" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    const usage = {
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5,
      requests: 1,
      peakContextTokens: 100,
      peakCacheWriteTokens: 0,
    };
    const old = randomUUID();
    agent.send({ ...report, status: "running", progress: "first" });
    for (const status of ["completed", "uncertain", "failed", "cancelled"] as const) {
      agent.send({ ...report, status, usage, usageId: old });
      await ack(1);
      await agent.next(
        (event) => event.type === "invocation.usage-recorded" && event.usageId === old,
      );
    }
    // 旧进程也可能在重连后直接投递公开回复。这条路径同样会自动结单。
    agent.send({
      type: "message.send",
      clientMessageId: "late",
      content: "old",
      parentMessageId: messageId,
      requireActiveParent: true,
      parentAttempt: 1,
    });
    expect(await agent.next((event) => event.type === "error")).toMatchObject({
      code: "REPLY_SUPERSEDED",
    });
    const { snapshot: running } = await join("Bob", "human");
    const current =
      running.type === "room.snapshot" && running.invocations?.find((i) => i.id === task.id);
    expect(current).toMatchObject({ attempts: 2, status: "running", progress: "second" });
    expect(current && current.usage).toBeUndefined();
    const latest = { ...usage, inputTokens: 200 };
    agent.send({
      ...report,
      status: "completed",
      attempt: 2,
      usage: latest,
      usageId: randomUUID(),
    });
    await ack(2);
    agent.send({ ...report, status: "uncertain", usage, usageId: old });
    await ack(1);
    const { snapshot: done } = await join("Carol", "human");
    expect(done.type === "room.snapshot" && done.invocations).toContainEqual(
      expect.objectContaining({ messageId, attempts: 2, status: "completed", usage: latest }),
    );
    const summary = await app.inject({
      method: "GET",
      url: "/api/rooms/general/usage?days=1",
      headers: { authorization: "Bearer test-token" },
    });
    expect(summary.json().totals).toMatchObject({ turns: 2, inputTokens: 300 });
    expect(alice.drain((event) => event.type === "invocation.report-ack")).toHaveLength(0);
    expect(agent.drain((event) => event.type === "invocation.report-ack")).toHaveLength(0);
  });

  it("acknowledges missing usage once without replaying the task or replacing a later turn", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "task", content: "@helper 看一下" });
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    const messageId = queued.messageId;
    const usage = {
      inputTokens: 200,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 5,
      requests: 1,
      peakContextTokens: 200,
      peakCacheWriteTokens: 0,
    };
    const report = async (usageId: string, inputTokens: number, usageOnly = false) => {
      agent.send({
        type: "invocation.report",
        messageId,
        status: usageOnly ? "received" : "completed",
        usageId,
        usageOnly,
        usage: { ...usage, inputTokens },
      });
      await agent.next(
        (event) => event.type === "invocation.usage-recorded" && event.usageId === usageId,
      );
    };
    const latest = randomUUID(),
      earlier = randomUUID();
    await report(latest, 200);
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
    );
    // 两个回合都没有 firstRequestAt。重复的回执和迟到的准备回合都不能覆盖执行回合。
    await report(latest, 999, true);
    await report(earlier, 100, true);
    await report(earlier, 100, true);
    const summary = await app.inject({
      method: "GET",
      url: "/api/rooms/general/usage?days=1",
      headers: { authorization: "Bearer test-token" },
    });
    expect(summary.json().totals).toMatchObject({ turns: 2, inputTokens: 300 });
    const { snapshot } = await join("Bob", "human");
    expect(snapshot.type === "room.snapshot" && snapshot.invocations).toContainEqual(
      expect.objectContaining({ messageId, status: "completed", usage }),
    );
    expect(alice.drain((event) => event.type === "invocation.usage-recorded")).toHaveLength(0);
  });

  it("records a turn's usage even after the invocation finished and summarizes it per agent and day", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");

    alice.send({ type: "message.send", clientMessageId: "u1", content: "@helper 看一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const message = mention.type === "agent.mentioned" ? mention.message : undefined;
    // 先带 parentMessageId 回复，调用已完成；随后到达的用量仍要记账
    agent.send({
      type: "message.send",
      clientMessageId: "u-reply",
      content: "好",
      parentMessageId: message!.id,
    });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
    );
    const usage = {
      model: "claude-opus-5-5",
      inputTokens: 100,
      cacheWriteTokens: 430_000,
      cacheReadTokens: 0,
      outputTokens: 50,
      requests: 1,
      firstRequest: { inputTokens: 100, cacheWriteTokens: 430_000, cacheReadTokens: 0 },
      peakContextTokens: 430_100,
      peakCacheWriteTokens: 430_000,
      reportedCostUsd: 2.2,
      session: "new" as const,
    };
    agent.send({ type: "invocation.report", messageId: message!.id, status: "completed", usage });
    const updated = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && Boolean(event.invocation.usage),
      ),
    );
    expect(updated).toMatchObject({ status: "completed", usage });

    const response = await app.inject({
      method: "GET",
      url: "/api/rooms/general/usage?days=1",
      headers: { authorization: "Bearer test-token" },
    });
    expect(response.statusCode).toBe(200);
    const summary = response.json();
    expect(summary.totals).toMatchObject({
      turns: 1,
      cacheWriteTokens: 430_000,
      largeCacheWrites: 1,
      reportedCostUsd: 2.2,
    });
    expect(summary.agents).toEqual([
      expect.objectContaining({
        agentName: "helper",
        models: ["claude-opus-5-5"],
        latest: expect.objectContaining({ invocationId: updated.id }),
      }),
    ]);
    expect(summary.cells).toEqual([
      expect.objectContaining({ model: "claude-opus-5-5", turns: 1, day: expect.any(String) }),
    ]);
    expect(summary.recent).toHaveLength(1);

    // 大额写入阈值由网页设置传入
    const relaxed = await app.inject({
      method: "GET",
      url: "/api/rooms/general/usage?days=1&alert=500000",
      headers: { authorization: "Bearer test-token" },
    });
    expect(relaxed.json()).toMatchObject({
      cacheWriteAlertTokens: 500_000,
      totals: { largeCacheWrites: 0 },
    });
  });

  it("queues mentions for offline agents and lets humans cancel and retry", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    agent.close();
    await alice.next(
      (event) => event.type === "presence.changed" && event.participant.status === "offline",
    );

    alice.send({ type: "message.send", clientMessageId: "m1", content: "@helper 离线也记下" });
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    expect(queued.status).toBe("queued");

    // Agent 不在线、也从没确认收到：一定还没开工，直接取消排队，不挂着「停止中」等它上线
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    const cancelled = invocationOf(
      await alice.next((event) => event.type === "invocation.updated"),
    );
    expect(cancelled).toMatchObject({
      status: "cancelled",
      detail: "Alice 取消了排队，没有执行",
    });

    // 重连后不会再派发取消掉的那条
    const { peer: back } = await join("helper", "agent");
    await expect(back.next((event) => event.type === "agent.mentioned", 200)).rejects.toThrow();
    alice.send({ type: "invocation.retry", invocationId: queued.id });
    const retried = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    expect(retried).toMatchObject({ status: "queued", attempts: 2 });
    const redelivered = await back.next((event) => event.type === "agent.mentioned");
    expect(redelivered.type === "agent.mentioned" && redelivered.retry).toBe(true);

    // 运行中被停止：进入 cancelling 并通知 Agent 中断，确认后才是终态
    back.send({ type: "invocation.report", messageId: queued.messageId, status: "running" });
    await alice.next((event) => event.type === "invocation.updated");
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    const cancel = await back.next((event) => event.type === "agent.cancel");
    expect(cancel.type === "agent.cancel" && cancel.messageId).toBe(queued.messageId);
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "cancelling" });
    back.send({ type: "invocation.report", messageId: queued.messageId, status: "cancelled" });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "cancelled", detail: "helper 已确认停止" });
    // 迟到的 completed 不会覆盖终态
    back.send({ type: "invocation.report", messageId: queued.messageId, status: "completed" });
    await expect(alice.next((event) => event.type === "invocation.updated", 200)).rejects.toThrow();

    // Agent 不能管理调用，人不能伪造回报
    back.send({ type: "invocation.retry", invocationId: queued.id });
    const forbidden = await back.next((event) => event.type === "error");
    expect(forbidden.type === "error" && forbidden.code).toBe("FORBIDDEN");
  });

  it("keeps a started run cancelling until the agent confirms and refuses retries meanwhile", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "m1", content: "@helper 长任务" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );

    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    expect(
      invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" && event.invocation.status === "cancelling",
        ),
      ).detail,
    ).toContain("等待 helper 确认");
    await agent.next((event) => event.type === "agent.cancel");

    // 停止未确认前的心跳/进度不会把调用冲回 running
    agent.send({ type: "invocation.report", messageId, status: "running", progress: "还在跑" });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "cancelling" });

    alice.send({ type: "invocation.retry", invocationId: queued.id });
    const refused = await alice.next((event) => event.type === "error");
    expect(refused.type === "error" && refused.code).toBe("INVOCATION_NOT_RETRYABLE");

    // 重复停止只重发请求；Agent 断线重连后也会再次收到停止请求
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    await agent.next((event) => event.type === "agent.cancel");
    await agent.closeAndWait();
    const { peer: back } = await join("helper", "agent");
    const resent = await back.next((event) => event.type === "agent.cancel");
    expect(resent.type === "agent.cancel" && resent.messageId).toBe(messageId);

    back.send({ type: "invocation.report", messageId, status: "cancelled" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "cancelled",
    );
    alice.send({ type: "invocation.retry", invocationId: queued.id });
    expect(
      invocationOf(
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "queued",
        ),
      ),
    ).toMatchObject({ attempts: 2 });
  });

  it("does not trust a missing start report or uncertain recovery as stop confirmation", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "race", content: "@helper work" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")).status,
    ).toBe("cancelling");
    agent.send({
      type: "invocation.report",
      messageId,
      status: "uncertain",
      detail: "old runtime unknown",
    });
    // 停止后只能确认结果未知：不再挂着「停止中」，改为结果未知，仍不许直接重试
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")).status,
    ).toBe("timed_out");
    alice.send({ type: "invocation.retry", invocationId: queued.id });
    const error = await alice.next((event) => event.type === "error");
    expect(error.type === "error" && error.code).toBe("INVOCATION_NOT_RETRYABLE");
  });

  it("stops forwarding a stop once the agent confirmed the turn already ended (#1202)", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "ended", content: "@helper work" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    await agent.next((event) => event.type === "agent.cancel");
    // 停下时只能报结果未知：Agent 还没被问过「还在跑吗」，照旧能再停
    agent.send({
      type: "invocation.report",
      messageId,
      status: "uncertain",
      detail: "停下后又接着处理排队的消息",
      detailText: { key: "bridge.uncertain", params: { reason: "停下后又接着处理排队的消息" } },
    });
    expect(
      agentConfirmedEnded(
        invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" && event.invocation.status === "timed_out",
          ),
        ),
      ),
    ).toBe(false);
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "cancelling",
    );
    await agent.next((event) => event.type === "agent.cancel");
    // Agent 回「这一轮早已结束，没有在跑的回合」
    agent.send({
      type: "invocation.report",
      messageId,
      status: "uncertain",
      detail: "这一轮在 Agent 这边早已结束",
      detailText: { key: "bridge.alreadyEnded" },
    });
    const ended = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
      ),
    );
    expect(agentConfirmedEnded(ended)).toBe(true);
    // 再点停止：不再改成停止中，也不再转给 Agent
    alice.drain((event) => event.type === "invocation.updated");
    agent.drain((event) => event.type === "agent.cancel");
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    await expect(alice.next((event) => event.type === "invocation.updated", 200)).rejects.toThrow();
    await expect(agent.next((event) => event.type === "agent.cancel", 200)).rejects.toThrow();
    // 「忽略」照旧能用
    alice.send({ type: "invocation.dismiss", invocationIds: [queued.id] });
    expect(
      invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.resolution?.kind === "dismissed",
        ),
      ),
    ).toMatchObject({ status: "timed_out" });
  });

  it("lets an agent resume its own interrupted call, but not one the human dismissed", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "resume", content: "@helper work" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    // 服务端判了超时（Agent 进程退出期间没有进度）
    agent.send({ type: "invocation.report", messageId, status: "uncertain", detail: "gone" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
    );
    // 同一 Agent 重启后确认那一轮没有副作用，自动重跑：回到执行中，人此时不能再点重试
    agent.send({
      type: "invocation.report",
      messageId,
      status: "running",
      detail: "中断后自动恢复",
      detailText: { key: "bridge.crashResumed", params: { count: 1, limit: 2 } },
    });
    expect(
      invocationOf(
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "running",
        ),
      ),
    ).toMatchObject({ detailText: { key: "bridge.crashResumed" } });
    alice.send({ type: "invocation.retry", invocationId: queued.id });
    const refused = await alice.next((event) => event.type === "error");
    expect(refused.type === "error" && refused.code).toBe("INVOCATION_NOT_RETRYABLE");

    // 人收起了结果未知之后，迟到的 running 不再把它冲回执行中
    agent.send({ type: "invocation.report", messageId, status: "uncertain", detail: "gone again" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
    );
    alice.send({ type: "invocation.dismiss", invocationIds: [queued.id] });
    await alice.next(
      (event) =>
        event.type === "invocation.updated" && event.invocation.resolution?.kind === "dismissed",
    );
    agent.send({ type: "invocation.report", messageId, status: "running", progress: "late" });
    await expect(
      alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
        200,
      ),
    ).rejects.toThrow();
  });

  it.each(["withdraw", "cancelling", "cancelled"])(
    "rejects new automatic replies after %s before insertion",
    async (action) => {
      const { join } = await startRoom();
      const { peer: alice } = await join("Alice", "human");
      const { peer: agent } = await join("helper", "agent");
      alice.send({ type: "message.send", clientMessageId: "start", content: "@helper 写一下" });
      const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
      const messageId = queued.messageId;
      agent.send({ type: "invocation.report", messageId, status: "running" });
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      );
      if (action === "withdraw") {
        alice.send({ type: "message.delete", messageId });
        await alice.next((event) => event.type === "message.deleted");
      } else {
        alice.send({ type: "invocation.cancel", invocationId: queued.id });
        await agent.next((event) => event.type === "agent.cancel");
        if (action === "cancelled") {
          agent.send({ type: "invocation.report", messageId, status: "cancelled" });
          await alice.next(
            (event) =>
              event.type === "invocation.updated" && event.invocation.status === "cancelled",
          );
        }
      }
      agent.send({
        type: "message.send",
        clientMessageId: "late",
        content: "不应送达",
        parentMessageId: messageId,
        requireActiveParent: true,
      });
      expect(await agent.next((event) => event.type === "error")).toMatchObject({
        code: action === "withdraw" ? "REPLY_RECALLED" : "REPLY_STOPPED",
        clientMessageId: "late",
      });
      const { snapshot } = await join("Bob", "human");
      expect(
        snapshot.type === "room.snapshot" &&
          snapshot.messages.some((m) => m.clientMessageId === "late"),
      ).toBe(false);
    },
  );

  it("acknowledges an already delivered automatic reply even after recall", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "start", content: "@helper 写一下" });
    const { messageId } = invocationOf(
      await alice.next((event) => event.type === "invocation.updated"),
    );
    const input = {
      type: "message.send",
      clientMessageId: "reply",
      content: "已送达",
      parentMessageId: messageId,
      requireActiveParent: true,
    };
    const ack = () =>
      agent.next(
        (event) => event.type === "message.created" && event.message.clientMessageId === "reply",
      );
    agent.send(input);
    const original = await ack();
    alice.send({ type: "message.delete", messageId });
    await agent.next((event) => event.type === "message.deleted");
    agent.send(input);
    expect(await ack()).toEqual(original);
    expect(
      alice.drain(
        (event) => event.type === "message.created" && event.message.clientMessageId === "reply",
      ),
    ).toHaveLength(1);
  });

  it("does not dispatch mentions from a reply that arrives after a stop request", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    const { peer: other } = await join("reviewer", "agent");
    alice.send({ type: "message.send", clientMessageId: "m1", content: "@helper 写完叫 reviewer" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    const queued = invocationOf(await alice.next((event) => event.type === "invocation.updated"));
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    alice.send({ type: "invocation.cancel", invocationId: queued.id });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "cancelling",
    );

    agent.send({
      type: "message.send",
      clientMessageId: "late-1",
      content: "@reviewer 写好了",
      parentMessageId: messageId,
    });
    await alice.next(
      (event) => event.type === "message.created" && event.message.senderName === "helper",
    );
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "cancelling", detail: expect.stringContaining("未再派发") });
    await expect(other.next((event) => event.type === "agent.mentioned", 200)).rejects.toThrow();

    // 已确认停止后的回复同样不再派发
    alice.send({ type: "message.send", clientMessageId: "m2", content: "@helper 再来一个" });
    const second = await agent.next((event) => event.type === "agent.mentioned");
    const secondId = second.type === "agent.mentioned" ? second.message.id : "";
    const secondInvocation = invocationOf(
      await alice.next((event) => event.type === "invocation.updated"),
    );
    alice.send({ type: "invocation.cancel", invocationId: secondInvocation.id });
    expect(
      invocationOf(await alice.next((event) => event.type === "invocation.updated")),
    ).toMatchObject({ status: "cancelling" });
    agent.send({ type: "invocation.report", messageId: secondId, status: "cancelled" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "cancelled",
    );
    agent.send({
      type: "message.send",
      clientMessageId: "late-2",
      content: "@reviewer 还是写好了",
      parentMessageId: secondId,
    });
    await alice.next(
      (event) => event.type === "message.created" && event.message.content.includes("还是"),
    );
    await expect(other.next((event) => event.type === "agent.mentioned", 200)).rejects.toThrow();
  });

  it("chains an executing agent's parentless MCP send to its trigger without completing it", async () => {
    const { app, port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agentA } = await join("agent-a", "agent");
    const { peer: agentB } = await join("agent-b", "agent");
    const mcpA = mcpClient(port, "agent-a");
    await mcpA.connect();

    alice.send({ type: "message.send", clientMessageId: "start", content: "@agent-a 开始" });
    const mention = await agentA.next((event) => event.type === "agent.mentioned");
    const trigger = mention.type === "agent.mentioned" ? mention.message : undefined;
    agentA.send({ type: "invocation.report", messageId: trigger!.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );

    // 执行中省略 parentMessageId：服务端补上触发消息，hop / trace 照常累计
    const sent = await mcpA.client.callTool({
      name: "hive_message_send",
      arguments: { content: "@agent-b 帮我看下接口" },
    });
    expect(sent.isError).not.toBe(true);
    const delegated = await agentB.next((event) => event.type === "agent.mentioned");
    expect(delegated.type === "agent.mentioned" && delegated.message).toMatchObject({
      parentMessageId: trigger!.id,
      traceId: trigger!.traceId,
      hopCount: trigger!.hopCount + 1,
    });

    // 中途的消息不代表这一轮结束：触发调用仍在执行，完成由 bridge 在轮末报告
    const invocations = await app.inject({
      method: "GET",
      url: "/api/rooms/general/invocations",
      headers: { authorization: "Bearer test-token" },
    });
    const own = (invocations.json() as { invocations: Invocation[] }).invocations.find(
      (invocation) => invocation.messageId === trigger!.id,
    );
    expect(own?.status).toBe("running");
    await mcpA.client.close();
  });

  it("refuses to post the attachment directive through hive_message_send", async () => {
    // rd #14740：最终回复用工具发，标记原样露在房间里，文件没发出
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    await join("agent-a", "agent");
    const mcpA = mcpClient(port, "agent-a");
    await mcpA.connect();

    for (const content of [
      "做好了\n\n<hive-attachments>\nout/a.png\n</hive-attachments>",
      "做好了\n\n< hive-attachments>\nout/a.png\n</hive-attachments>",
      "做好了\n\n<hive-attachment>\nout/a.png\n</hive-attachments>",
      "见 </hive-attachments>",
      "见 <hive_attachment>",
    ]) {
      const refused = await mcpA.client.callTool({
        name: "hive_message_send",
        arguments: { content },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("交给 Bridge 代发");
    }
    // 整条都没发出；去掉标记照常能发
    expect(
      alice.drain(
        (event) => event.type === "message.created" && event.message.senderType === "agent",
      ),
    ).toHaveLength(0);
    const sent = await mcpA.client.callTool({
      name: "hive_message_send",
      arguments: { content: "做好了，见图" },
    });
    expect(sent.isError).not.toBe(true);
    await alice.next(
      (event) => event.type === "message.created" && event.message.content === "做好了，见图",
    );
    await mcpA.client.close();
  });

  it("keeps a bridge-run invocation running when the agent sends an interim message with the trigger as parent", async () => {
    const { app, port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agentA } = await join("agent-a", "agent");
    const mcpA = mcpClient(port, "agent-a");
    await mcpA.connect();
    const invocationOf = async (messageId: string) =>
      (
        (
          await app.inject({
            method: "GET",
            url: "/api/rooms/general/invocations",
            headers: { authorization: "Bearer test-token" },
          })
        ).json() as { invocations: Invocation[] }
      ).invocations.find((invocation) => invocation.messageId === messageId)!;

    alice.send({ type: "message.send", clientMessageId: "long", content: "@agent-a 做个大任务" });
    const mention = await agentA.next((event) => event.type === "agent.mentioned");
    const trigger = mention.type === "agent.mentioned" ? mention.message : undefined;
    agentA.send({ type: "invocation.report", messageId: trigger!.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    // Agent 按规则带上触发消息 ID 先报一句进度：不能把这一轮当成结束
    await mcpA.client.callTool({
      name: "hive_message_send",
      arguments: { content: "收到，开始做", parentMessageId: trigger!.id },
    });
    const interim = await alice.next(
      (event) => event.type === "message.created" && event.message.content === "收到，开始做",
    );
    expect(await invocationOf(trigger!.id)).toMatchObject({
      status: "running",
      progress: expect.stringContaining("进行中的消息"),
    });
    expect((await invocationOf(trigger!.id)).replyMessageId).toBeUndefined();
    // 之后的进度照常更新，轮末 Bridge 代发最终回复并报完成
    agentA.send({
      type: "invocation.report",
      messageId: trigger!.id,
      status: "running",
      progress: "执行命令：pnpm test",
    });
    agentA.send({
      type: "message.send",
      clientMessageId: "agent-reply-x",
      content: "做完了，结果如下",
      parentMessageId: trigger!.id,
    });
    const final = await alice.next(
      (event) => event.type === "message.created" && event.message.content === "做完了，结果如下",
    );
    const done = await invocationOf(trigger!.id);
    expect(done).toMatchObject({
      status: "completed",
      replyMessageId: final.type === "message.created" ? final.message.id : "",
    });
    expect(done.replyMessageId).not.toBe(
      interim.type === "message.created" ? interim.message.id : "",
    );
    await mcpA.client.close();
  });

  it("still treats an MCP reply as the result when no bridge is running the invocation", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agentA } = await join("agent-a", "agent");
    const mcpA = mcpClient(port, "agent-a");
    await mcpA.connect();
    alice.send({ type: "message.send", clientMessageId: "plain", content: "@agent-a 你好" });
    const mention = await agentA.next((event) => event.type === "agent.mentioned");
    const trigger = mention.type === "agent.mentioned" ? mention.message : undefined;
    await mcpA.client.callTool({
      name: "hive_message_send",
      arguments: { content: "你好呀", parentMessageId: trigger!.id },
    });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
    );
    await mcpA.client.close();
  });

  it("blocks long agent-to-agent chains until a human extends the budget", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const names = ["agent-a", "agent-b", "agent-c"];
    const agents = [];
    for (const name of names) {
      const { peer } = await join(name, "agent");
      const mcp = mcpClient(port, name);
      await mcp.connect();
      agents.push({ name, peer, client: mcp.client });
    }

    alice.send({ type: "message.send", clientMessageId: "start", content: "@agent-a 开始" });
    let trigger = await agents[0]!.peer.next((event) => event.type === "agent.mentioned");
    // 三个 Agent 轮流 @ 下一个：没有哪一对在来回，只测试"连续轮数"预算（转交链本身不限深度）
    // 连续轮数上限比单 Agent 每分钟条数大：只假装时间在走（定时器照常），免得先撞上限流
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let turn = 1; turn <= LIMITS.maxConsecutiveAgentTurns; turn += 1) {
      vi.setSystemTime(Date.now() + 6_000);
      const speaker = agents[(turn - 1) % 3]!;
      const listener = agents[turn % 3]!;
      const parent = trigger.type === "agent.mentioned" ? trigger.message : undefined;
      const sent = await speaker.client.callTool({
        name: "hive_message_send",
        arguments: { content: `@${listener.name} 第 ${turn} 轮`, parentMessageId: parent!.id },
      });
      expect(sent.isError).not.toBe(true);
      // 回复没 @ 回请求方时也会送到请求方，只认这一轮 @ 给自己的那条
      trigger = await listener.peer.next(
        (event) =>
          event.type === "agent.mentioned" && event.message.content.endsWith(`第 ${turn} 轮`),
      );
    }
    const speaker = agents[LIMITS.maxConsecutiveAgentTurns % 3]!;
    const listener = agents[(LIMITS.maxConsecutiveAgentTurns + 1) % 3]!;
    const parent = trigger.type === "agent.mentioned" ? trigger.message : undefined;
    expect(parent!.hopCount).toBeGreaterThan(12);

    const sent = await speaker.client.callTool({
      name: "hive_message_send",
      arguments: { content: `@${listener.name} 再来一轮`, parentMessageId: parent!.id },
    });
    expect(sent.isError).not.toBe(true);
    const blocked = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
      ),
    );
    expect(blocked).toMatchObject({ blockReason: "consecutive_limit", agentName: listener.name });
    const again = (event: ServerEvent) =>
      event.type === "agent.mentioned" && event.message.content.endsWith("再来一轮");
    await expect(listener.peer.next(again, 200)).rejects.toThrow();

    alice.send({ type: "budget.extend", turns: 3 });
    const resumed = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.id === blocked.id,
      ),
    );
    expect(resumed).toMatchObject({ status: "queued", attempts: 2 });
    expect(resumed.blockReason).toBeUndefined();
    const delivered = await listener.peer.next(again);
    expect(delivered.type === "agent.mentioned" && delivered.retry).toBe(true);

    for (const agent of agents) await agent.client.close();
  });

  describe("replies to another agent's request", () => {
    async function requestRoom() {
      const room = await startRoom();
      const { peer: alice } = await room.join("Alice", "human");
      const { peer: lead } = await room.join("lead", "agent");
      const { peer: helper } = await room.join("helper", "agent");
      const leadMcp = mcpClient(room.port, "lead");
      const helperMcp = mcpClient(room.port, "helper");
      await leadMcp.connect();
      await helperMcp.connect();
      alice.send({ type: "message.send", clientMessageId: "root", content: "@lead 帮我看看" });
      const rooted = await lead.next((event) => event.type === "agent.mentioned");
      const root = rooted.type === "agent.mentioned" ? rooted.message : undefined;
      lead.send({ type: "invocation.report", messageId: root!.id, status: "running" });
      await leadMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "@helper 请改一下登录页", parentMessageId: root!.id },
      });
      const asked = await helper.next((event) => event.type === "agent.mentioned");
      const request = asked.type === "agent.mentioned" ? asked.message : undefined;
      helper.send({ type: "invocation.report", messageId: request!.id, status: "running" });
      return { ...room, alice, lead, helper, leadMcp, helperMcp, request: request! };
    }

    it("wakes the requester when the reply does not @ it, and only once per request", async () => {
      const { alice, lead, helperMcp, leadMcp, request } = await requestRoom();
      await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "lead，登录页改好了", parentMessageId: request.id },
      });
      const woken = await lead.next(
        (event) => event.type === "agent.mentioned" && event.message.content.includes("改好了"),
      );
      const reply = woken.type === "agent.mentioned" ? woken.message : undefined;
      expect(reply?.mentions).toEqual([]);
      const delivered = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.messageId === reply!.id &&
            event.invocation.agentName === "lead",
        ),
      );
      expect(delivered.parentInvocationId).toEqual(expect.any(String));

      // 同一个请求的第二条回复不再重复唤醒
      await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "补充：截图也更新了", parentMessageId: request.id },
      });
      const second = await alice.next(
        (event) =>
          event.type === "message.created" && event.message.content.includes("截图也更新了"),
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      const extra = lead.drain(
        (event) =>
          event.type === "agent.mentioned" &&
          second.type === "message.created" &&
          event.message.id === second.message.id,
      );
      expect(extra).toHaveLength(0);
      await leadMcp.client.close();
      await helperMcp.client.close();
    });

    it("does not deliver twice when the reply already @s the requester", async () => {
      const { alice, lead, helperMcp, leadMcp, request } = await requestRoom();
      await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "@lead 改好了", parentMessageId: request.id },
      });
      const woken = await lead.next((event) => event.type === "agent.mentioned");
      const reply = woken.type === "agent.mentioned" ? woken.message : undefined;
      expect(reply?.mentions).toEqual(["lead"]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const invocations = alice
        .drain(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.messageId === reply!.id &&
            event.invocation.agentName === "lead",
        )
        .map((event) => invocationOf(event).id);
      expect(new Set(invocations).size).toBe(1);
      await leadMcp.client.close();
      await helperMcp.client.close();
    });

    it("does not wake anyone extra when replying to a human", async () => {
      const { port, join } = await startRoom();
      const { peer: alice } = await join("Alice", "human");
      const { peer: helper } = await join("helper", "agent");
      const { peer: lead } = await join("lead", "agent");
      const helperMcp = mcpClient(port, "helper");
      await helperMcp.connect();
      alice.send({ type: "message.send", clientMessageId: "ask", content: "@helper 改一下" });
      const asked = await helper.next((event) => event.type === "agent.mentioned");
      const request = asked.type === "agent.mentioned" ? asked.message : undefined;
      helper.send({ type: "invocation.report", messageId: request!.id, status: "running" });
      await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "改好了", parentMessageId: request!.id },
      });
      await alice.next(
        (event) => event.type === "message.created" && event.message.content === "改好了",
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(lead.drain((event) => event.type === "agent.mentioned")).toHaveLength(0);
      expect(helper.drain((event) => event.type === "agent.mentioned")).toHaveLength(0);
      await helperMcp.client.close();
    });

    it("applies back-and-forth detection to reply delivery too", async () => {
      const { port, join } = await startRoom();
      const { peer: alice } = await join("Alice", "human");
      const { peer: agentA } = await join("agent-a", "agent");
      const { peer: agentB } = await join("agent-b", "agent");
      const mcpA = mcpClient(port, "agent-a");
      const mcpB = mcpClient(port, "agent-b");
      await mcpA.connect();
      await mcpB.connect();
      alice.send({ type: "message.send", clientMessageId: "start", content: "@agent-a 开始" });
      let trigger = await agentA.next((event) => event.type === "agent.mentioned");
      const route = [
        { client: mcpA.client, other: "agent-b", otherPeer: agentB },
        { client: mcpB.client, other: "agent-a", otherPeer: agentA },
      ];
      const limit = LIMITS.maxAgentPingPongMessages;
      for (let turn = 1; turn <= limit + 1; turn += 1) {
        const step = route[(turn - 1) % 2]!;
        const parent = trigger.type === "agent.mentioned" ? trigger.message : undefined;
        // 最后一条只回复、不 @ 对方：代为送达同样受来回检测约束
        const last = turn === limit + 1;
        await step.client.callTool({
          name: "hive_message_send",
          arguments: {
            content: last ? `第 ${turn} 条回复` : `@${step.other} 第 ${turn} 条`,
            parentMessageId: parent!.id,
          },
        });
        if (!last) trigger = await step.otherPeer.next((event) => event.type === "agent.mentioned");
      }
      const blocked = invocationOf(
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
        ),
      );
      expect(blocked.blockReason).toBe("ping_pong");
      await mcpA.client.close();
      await mcpB.client.close();
    });
  });

  it("pauses two agents bouncing @ back and forth until a human continues", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agentA } = await join("agent-a", "agent");
    const { peer: agentB } = await join("agent-b", "agent");
    const mcpA = mcpClient(port, "agent-a");
    const mcpB = mcpClient(port, "agent-b");
    await mcpA.connect();
    await mcpB.connect();

    alice.send({ type: "message.send", clientMessageId: "start", content: "@agent-a 开始" });
    let trigger = await agentA.next((event) => event.type === "agent.mentioned");
    const route = [
      { client: mcpA.client, other: "agent-b", otherPeer: agentB },
      { client: mcpB.client, other: "agent-a", otherPeer: agentA },
    ];
    const limit = LIMITS.maxAgentPingPongMessages;
    // 前 limit 条照常互相唤醒，第 limit + 1 条的唤醒被暂停
    for (let turn = 1; turn <= limit + 1; turn += 1) {
      const step = route[(turn - 1) % 2]!;
      const parent = trigger.type === "agent.mentioned" ? trigger.message : undefined;
      const sent = await step.client.callTool({
        name: "hive_message_send",
        arguments: { content: `@${step.other} 第 ${turn} 条`, parentMessageId: parent!.id },
      });
      expect(sent.isError).not.toBe(true);
      if (turn <= limit) {
        trigger = await step.otherPeer.next((event) => event.type === "agent.mentioned");
      }
    }
    const blocked = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
      ),
    );
    expect(blocked).toMatchObject({ blockReason: "ping_pong", agentName: "agent-b" });
    expect(blocked.detail).toContain("互相 @ 了 8 条");
    await expect(agentB.next((event) => event.type === "agent.mentioned", 200)).rejects.toThrow();

    // 人点「继续」后来回检测随追加轮数一起放宽，被暂停的唤醒恢复投递，还能再来回 turns 条
    alice.send({ type: "budget.extend", turns: 2 });
    const resumed = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.id === blocked.id,
      ),
    );
    expect(resumed).toMatchObject({ status: "queued", attempts: 2 });
    const delivered = await agentB.next(
      (event) => event.type === "agent.mentioned" && event.retry === true,
    );
    const last = delivered.type === "agent.mentioned" ? delivered.message : undefined;
    const reply = await mcpB.client.callTool({
      name: "hive_message_send",
      arguments: { content: "@agent-a 续上", parentMessageId: last!.id },
    });
    expect(reply.isError).not.toBe(true);
    await agentA.next((event) => event.type === "agent.mentioned");
    await mcpA.client.close();
    await mcpB.client.close();
  });

  it("resets back-and-forth detection when a human speaks", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agentA } = await join("agent-a", "agent");
    const { peer: agentB } = await join("agent-b", "agent");
    const mcpA = mcpClient(port, "agent-a");
    const mcpB = mcpClient(port, "agent-b");
    await mcpA.connect();
    await mcpB.connect();
    const route = [
      { client: mcpA.client, other: "agent-b", otherPeer: agentB },
      { client: mcpB.client, other: "agent-a", otherPeer: agentA },
    ];
    const limit = LIMITS.maxAgentPingPongMessages;
    // 两段对话各来回 limit 条，中间人插了一句话：都不会被暂停
    for (const round of [1, 2]) {
      alice.send({
        type: "message.send",
        clientMessageId: `start-${round}`,
        content: `@agent-a 第 ${round} 段`,
      });
      let trigger = await agentA.next((event) => event.type === "agent.mentioned");
      for (let turn = 1; turn <= limit; turn += 1) {
        const step = route[(turn - 1) % 2]!;
        const parent = trigger.type === "agent.mentioned" ? trigger.message : undefined;
        await step.client.callTool({
          name: "hive_message_send",
          arguments: { content: `@${step.other} ${round}-${turn}`, parentMessageId: parent!.id },
        });
        trigger = await step.otherPeer.next((event) => event.type === "agent.mentioned");
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      alice.drain(
        (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
      ),
    ).toHaveLength(0);
    await mcpA.client.close();
    await mcpB.client.close();
  });

  it("redelivers a mention the online agent never acknowledged before calling it unknown", async () => {
    const clock = { now: Date.now() };
    const { join } = await startRoom(20, () => clock.now);
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "lost", content: "@helper 干活" });
    await agent.next((event) => event.type === "agent.mentioned");
    // Agent 收到了却没确认（事件丢了、Bridge 没处理）：超过确认时限后先补发一次，而不是直接判结果未知
    clock.now = Date.now() + LIMITS.invocationUnacknowledgedMs + 1_000;
    const again = await agent.next((event) => event.type === "agent.mentioned");
    expect(again.type === "agent.mentioned" && again.message.content).toBe("@helper 干活");
    // 补发后仍不确认：才判为结果未知
    clock.now += LIMITS.invocationUnacknowledgedMs + 1_000;
    const timedOut = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
      ),
    );
    expect(timedOut.detail).toContain("没有确认收到");
  });

  it("lets the human continue a turn the agent itself reported as interrupted, resuming the session", async () => {
    const { join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "cut", content: "@helper 干活" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({ type: "invocation.report", messageId, status: "running" });
    agent.send({
      type: "invocation.report",
      messageId,
      status: "uncertain",
      detail: "执行中断",
      detailText: { key: "bridge.crashedMidTurn" },
    });
    const unknown = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
      ),
    );
    // Agent 自己说这一轮已经不在跑了：人点「继续」可以重新派发，并告诉 Agent 接着原会话核对现状
    alice.send({ type: "invocation.retry", invocationId: unknown.id });
    const again = await agent.next((event) => event.type === "agent.mentioned");
    expect(again).toMatchObject({ retry: true, resume: true });
  });

  it("times out silent invocations as unknown and still accepts a late result", async () => {
    const clock = { now: Date.now() };
    const { join } = await startRoom(20, () => clock.now);
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "m1", content: "@helper 慢任务" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    // 把扫描时钟拨到很久以后，模拟长时间没有回报
    clock.now = Date.now() + LIMITS.invocationStaleMs + 1_000;
    const timedOut = invocationOf(
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
      ),
    );
    expect(timedOut.detail).toContain("结果未知");
    // 结果未知时可能仍在执行，不允许直接重试
    alice.send({ type: "invocation.retry", invocationId: timedOut.id });
    const refused = await alice.next((event) => event.type === "error");
    expect(refused.type === "error" && refused.code).toBe("INVOCATION_NOT_RETRYABLE");
    agent.send({ type: "invocation.report", messageId, status: "completed" });
    expect(
      invocationOf(
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
        ),
      ),
    ).toMatchObject({ status: "completed", detail: "迟到的结果" });
  });

  it("gives running invocations a grace period after the machine wakes from sleep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now());
      const { join } = await startRoom(20);
      const { peer: alice } = await join("Alice", "human");
      const { peer: agent } = await join("helper", "agent");
      alice.send({ type: "message.send", clientMessageId: "sleep", content: "@helper 慢任务" });
      const mention = await agent.next((event) => event.type === "agent.mentioned");
      const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
      agent.send({ type: "invocation.report", messageId, status: "running" });
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      );
      // 合盖睡了很久：醒来时墙钟一下子跳过了超时阈值，扫描定时器补跑
      vi.setSystemTime(Date.now() + LIMITS.invocationStaleMs + 60_000);
      await expect(
        alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
          300,
        ),
      ).rejects.toThrow();
      // Agent 醒来后照常报心跳，调用一直是执行中
      agent.send({ type: "invocation.report", messageId, status: "running", progress: "醒了" });
      await expect(
        alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "timed_out",
          200,
        ),
      ).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("hive_invoke delegation", () => {
    /** Alice @ planner，planner 开工后用 hive_invoke 把子任务派给 worker */
    async function delegationRoom(sweepMs?: number, now?: () => number, gitProject?: string) {
      const room = await startRoom(sweepMs, now);
      const { peer: alice } = await room.join("Alice", "human");
      const { peer: planner } = await room.join("planner", "agent", gitProject);
      const { peer: worker } = await room.join("worker", "agent", gitProject);
      alice.send({ type: "message.send", clientMessageId: "root", content: "@planner 做个计划" });
      const mentioned = await planner.next((event) => event.type === "agent.mentioned");
      const trigger = mentioned.type === "agent.mentioned" ? mentioned.message : undefined;
      planner.send({ type: "invocation.report", messageId: trigger!.id, status: "running" });
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      );
      const plannerMcp = mcpClient(room.port, "planner");
      const workerMcp = mcpClient(room.port, "worker");
      await plannerMcp.connect();
      await workerMcp.connect();
      const invoke = async (args: Record<string, unknown>) => {
        const result = await plannerMcp.client.callTool({ name: "hive_invoke", arguments: args });
        return {
          result,
          data: result.structuredContent as Record<string, unknown> & { invocationId: string },
        };
      };
      return { ...room, alice, planner, worker, trigger: trigger!, plannerMcp, workerMcp, invoke };
    }

    it("requires both local Git grants, binds publication to the active sender and pins retries", async () => {
      const { planner, worker, alice, trigger, invoke } = await delegationRoom(
        undefined,
        undefined,
        "demo",
      );
      const args = {
        agent: "worker",
        task: "test",
        gitProject: "demo",
        clientMessageId: "task-one",
      };
      expect((await invoke({ ...args, gitProject: "other" })).result.isError).toBe(true);
      expect((await invoke({ ...args, task: "also @Alice" })).result.isError).toBe(true);
      const pending = invoke(args);
      const request = await planner.next((e) => e.type === "git.publish");
      if (request.type !== "git.publish") throw new Error("expected git.publish");
      expect(request.messageId).toBe(trigger.id);
      const gitHandoff = {
        project: "demo",
        sha: "a".repeat(40),
        branch: "hive/demo/" + "b".repeat(32),
        excluded: 1,
      };
      const result = { type: "git.published", requestId: request.requestId, handoff: gitHandoff };
      worker.send({ ...result, error: "not the publisher", handoff: undefined });
      planner.send(result);
      const { data } = await pending;
      expect(data.gitHandoff).toEqual(gitHandoff);
      expect((await invoke(args)).data.invocationId).toBe(data.invocationId);
      expect((await invoke({ ...args, task: "test a different revision" })).result.isError).toBe(
        true,
      );
      expect(await worker.next((e) => e.type === "agent.mentioned")).toMatchObject({
        message: { gitHandoff },
      });
      const report = { type: "invocation.report", messageId: data.messageId };
      worker.send({ ...report, status: "running", gitHead: gitHandoff.sha });
      await alice.next(
        (e) => e.type === "invocation.updated" && e.invocation.gitHead === gitHandoff.sha,
      );
      worker.send({ ...report, status: "failed", detail: "test failed" });
      await alice.next((e) => e.type === "invocation.updated" && e.invocation.status === "failed");
      const receipt = () =>
        planner.next((e) => e.type === "agent.mentioned" && e.message.kind === "receipt");
      expect(await receipt()).toMatchObject({
        message: { content: expect.stringContaining("失败") },
      });
      alice.send({ type: "invocation.retry", invocationId: data.invocationId });
      const retry = invocationOf(
        await alice.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.id === data.invocationId &&
            e.invocation.attempts === 2,
        ),
      );
      expect(retry.gitHead).toBeUndefined();
      expect(retry.gitHandoff).toEqual(gitHandoff);
      expect(await worker.next((e) => e.type === "agent.mentioned")).toMatchObject({
        retry: true,
        message: { gitHandoff },
      });
      worker.send({ ...report, status: "running", attempt: 2 });
      worker.send({ ...report, status: "completed", attempt: 2, gitHead: gitHandoff.sha });
      expect(await receipt()).toMatchObject({
        message: { content: expect.stringContaining("已完成") },
      });
      expect(
        invocationOf(
          await alice.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.id === data.invocationId &&
              e.invocation.status === "completed",
          ),
        ),
      ).toMatchObject({ gitHead: gitHandoff.sha, attempts: 2 });
    });

    it("shares a pending Git publication across simultaneous retries of the same delegation", async () => {
      const { planner, worker, invoke } = await delegationRoom(undefined, undefined, "demo");
      const args = { agent: "worker", task: "test", gitProject: "demo", clientMessageId: "shared" };
      const first = invoke(args);
      const request = await planner.next((e) => e.type === "git.publish");
      if (request.type !== "git.publish") throw new Error("expected git.publish");
      const retry = invoke(args);
      expect((await invoke({ ...args, gitProject: undefined })).result.isError).toBe(true);
      await expect(planner.next((e) => e.type === "git.publish", 150)).rejects.toThrow();
      const handoff = {
        project: "demo",
        sha: "a".repeat(40),
        branch: "hive/demo/" + "b".repeat(32),
        excluded: 0,
      };
      planner.send({ type: "git.published", requestId: request.requestId, handoff });
      const [a, b] = await Promise.all([first, retry]);
      expect(a.data.invocationId).toBeTruthy();
      expect(b.data.invocationId).toBe(a.data.invocationId);
      await worker.next((e) => e.type === "agent.mentioned");
      expect(worker.drain((e) => e.type === "agent.mentioned")).toHaveLength(0);
    });

    it("never dispatches an ordinary task after Git publication fails", async () => {
      const { planner, worker, invoke } = await delegationRoom(undefined, undefined, "demo");
      const pending = invoke({ agent: "worker", task: "test", gitProject: "demo" });
      const request = await planner.next((e) => e.type === "git.publish");
      if (request.type !== "git.publish") throw new Error("expected git.publish");
      planner.send({ type: "git.published", requestId: request.requestId, error: "push denied" });
      expect((await pending).result.isError).toBe(true);
      await expect(worker.next((e) => e.type === "agent.mentioned", 150)).rejects.toThrow();
    });

    it("delegates without completing the caller and returns the receipt to it", async () => {
      const { alice, planner, worker, trigger, plannerMcp, workerMcp, invoke } =
        await delegationRoom();
      const { data } = await invoke({
        agent: "worker",
        task: "统计一下测试数量\n细节不应该在公开回执重复出现",
      });
      expect(data).toMatchObject({ status: "queued", targetOnline: true });

      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      expect(delegation).toMatchObject({
        kind: "delegation",
        content: "@worker 统计一下测试数量\n细节不应该在公开回执重复出现",
        parentMessageId: trigger.id,
      });
      const child = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" && event.invocation.id === data.invocationId,
        ),
      );
      // 子调用记下了真实的上游，并登记了待回执
      expect(child).toMatchObject({ continuation: "pending", requesterName: "planner" });
      expect(child.parentInvocationId).toEqual(expect.any(String));

      // worker 回复并结束：planner 收到一条代发的回执，正文里的 @ 不会再唤醒别人
      const reply = await workerMcp.client.callTool({
        name: "hive_message_send",
        arguments: {
          content: `共 66 项，@Alice 请过目\n${"完整证据".repeat(1500)}\n末尾检查`,
          parentMessageId: delegation!.id,
        },
      });
      expect(reply.isError).not.toBe(true);
      const receiptEvent = await planner.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
      );
      const receipt = receiptEvent.type === "agent.mentioned" ? receiptEvent.message : undefined;
      expect(receipt?.content).toContain("子任务回执");
      expect(receipt?.text?.key).toBe("receipt.compact");
      expect(receipt?.content).toContain("委派：统计一下测试数量");
      expect(receipt?.content).toContain("[结果见 #");
      expect(receipt?.content).not.toContain("共 66 项");
      expect(receipt?.content).not.toContain("细节不应该");
      expect(receipt?.content).not.toContain("末尾检查");
      expect(receipt?.content.length).toBeLessThan(300);
      expect(receipt?.text?.params?.resultMessageId).toEqual(expect.any(String));
      expect(receipt?.mentions).toEqual(["planner"]);
      expect(receipt?.parentMessageId).toBe(delegation!.id);
      const delivered = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.continuation === "delivered",
        ),
      );
      expect(delivered.status).toBe("completed");

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });

    it("hands the result to hive_wait instead of sending a second receipt", async () => {
      const { planner, worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      const { data } = await invoke({ agent: "worker", task: "快速检查", clientMessageId: "d1" });
      const again = await invoke({ agent: "worker", task: "快速检查", clientMessageId: "d1" });
      expect(again.data.invocationId).toBe(data.invocationId);

      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      const pending = await plannerMcp.client.callTool({
        name: "hive_wait",
        arguments: { invocationId: data.invocationId, timeoutSeconds: 1 },
      });
      expect(pending.structuredContent).toMatchObject({ done: false, status: "queued" });

      const waiting = plannerMcp.client.callTool({
        name: "hive_wait",
        arguments: { invocationId: data.invocationId, timeoutSeconds: 10 },
      });
      await workerMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "检查通过", parentMessageId: delegation!.id },
      });
      const done = await waiting;
      expect(done.structuredContent).toMatchObject({
        done: true,
        status: "completed",
        reply: { content: "检查通过" },
      });
      await expect(
        planner.next(
          (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
          400,
        ),
      ).rejects.toThrow();

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });

    it("sends a receipt still owed from before a restart", async () => {
      const directory = mkdtempSync(path.join(tmpdir(), "hive-receipt-"));
      const databasePath = path.join(directory, "hive.sqlite");
      const seed = new HiveDatabase(databasePath);
      const human = seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
      const planner = seed.upsertParticipant({
        roomId: "general",
        username: "planner",
        type: "agent",
      });
      const worker = seed.upsertParticipant({
        roomId: "general",
        username: "worker",
        type: "agent",
      });
      const root = seed.createMessage(human, {
        content: "@planner go",
        clientMessageId: "r",
      }).message;
      const delegation = seed.createMessage(planner, {
        content: "@worker sub",
        clientMessageId: "d",
        parentMessageId: root.id,
        kind: "delegation",
      }).message;
      const child = seed.createInvocation({
        message: delegation,
        agent: worker,
        status: "queued",
        continuation: "pending",
      }).invocation;
      seed.updateInvocation(child.id, { status: "failed", detail: "命令退出码 1" });
      seed.close();

      const app = await buildApp({ databasePath, token: "test-token", staticDir: "/nope" });
      await app.ready();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await app.close();
      const after = new HiveDatabase(databasePath);
      const receipt = after
        .getMessages("general", 0, 50)
        .find((message) => message.kind === "receipt");
      expect(receipt).toMatchObject({ senderName: "worker", mentions: ["planner"] });
      expect(receipt?.content).toContain("命令退出码 1");
      expect(after.getInvocation(child.id)?.continuation).toBe("delivered");
      after.close();
      rmSync(directory, { recursive: true, force: true });
    });

    it("carries the receipt over to the answer when a subtask asks a human", async () => {
      const { alice, planner, worker, workerMcp, invoke } = await delegationRoom();
      const { data } = await invoke({ agent: "worker", task: "上线前确认" });
      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      worker.send({ type: "invocation.report", messageId: delegation!.id, status: "running" });
      const asked = await workerMcp.client.callTool({
        name: "hive_ask_human",
        arguments: { question: "可以上线吗？" },
      });
      const questionId = (asked.structuredContent as { questionMessageId: string })
        .questionMessageId;
      const question = await alice.next(
        (event) => event.type === "message.created" && event.message.id === questionId,
      );
      // 委派链上的子任务问的是链条源头的人
      expect(question.type === "message.created" && question.message.mentions).toEqual(["Alice"]);
      worker.send({ type: "invocation.report", messageId: delegation!.id, status: "completed" });

      alice.send({
        type: "message.send",
        clientMessageId: "go",
        content: "可以",
        replyToMessageId: questionId,
      });
      const woken = await worker.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "可以",
      );
      const answer = woken.type === "agent.mentioned" ? woken.message : undefined;
      const parked = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.status === "completed",
        ),
      );
      // 旧调用不再回执，回执交给回答触发的新调用
      expect(parked.continuation).toBeUndefined();
      const resumed = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" && event.invocation.messageId === answer!.id,
        ),
      );
      expect(resumed).toMatchObject({ continuation: "pending", requesterName: "planner" });

      await workerMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "已上线", parentMessageId: answer!.id },
      });
      const receiptEvent = await planner.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
      );
      expect(receiptEvent.type === "agent.mentioned" && receiptEvent.message.text?.key).toBe(
        "receipt.compact",
      );
    });

    it("sends one receipt, after the answer is handled, when a subtask's answer is steered into the asking turn", async () => {
      const { alice, planner, worker, workerMcp, invoke } = await delegationRoom();
      const { data } = await invoke({ agent: "worker", task: "上线前确认" });
      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      worker.send({ type: "invocation.report", messageId: delegation!.id, status: "running" });
      const asked = await workerMcp.client.callTool({
        name: "hive_ask_human",
        arguments: { question: "可以上线吗？" },
      });
      const questionId = (asked.structuredContent as { questionMessageId: string })
        .questionMessageId;
      // 提问后这一轮还在跑，人就回答了
      alice.send({
        type: "message.send",
        clientMessageId: "go-in-turn",
        content: "可以",
        replyToMessageId: questionId,
      });
      const woken = await worker.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "可以",
      );
      if (woken.type !== "agent.mentioned") throw new Error("No answer delivered");
      expect(woken.steer).toBe(true);
      const answer = woken.message;
      const resumed = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            Boolean(event.invocation.detailText?.key.startsWith("invocation.answered")),
        ),
      );
      // 原调用回到执行中，回执交给回答那条
      expect(resumed.status).toBe("running");
      expect(resumed.continuation).toBeUndefined();
      expect(
        invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" && event.invocation.messageId === answer.id,
          ),
        ),
      ).toMatchObject({ continuation: "pending", requesterName: "planner" });

      // Bridge 把回答并进这一轮；这一轮还没结束，不回执
      worker.send({ type: "invocation.report", messageId: answer.id, status: "running" });
      await alice.next(
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.messageId === answer.id &&
          event.invocation.status === "running",
      );
      const receipt = (timeoutMs?: number) =>
        planner.next(
          (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
          timeoutMs,
        );
      await expect(receipt(150)).rejects.toThrow(/timed out/i);

      // 轮末：Bridge 代发最终回复，再把这一轮的两条一起报完成
      worker.send({
        type: "message.send",
        clientMessageId: "final-reply",
        content: "已上线",
        parentMessageId: delegation!.id,
      });
      const reply = await alice.next(
        (event) => event.type === "message.created" && event.message.content === "已上线",
      );
      const replyId = reply.type === "message.created" ? reply.message.id : "";
      for (const messageId of [delegation!.id, answer.id]) {
        worker.send({
          type: "invocation.report",
          messageId,
          status: "completed",
          replyMessageId: replyId,
        });
      }
      const receiptEvent = await receipt();
      expect(receiptEvent.type === "agent.mentioned" && receiptEvent.message.text?.key).toBe(
        "receipt.compact",
      );
      // 只回执一次
      await expect(receipt(150)).rejects.toThrow(/timed out/i);
      const settled = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.status === "completed",
        ),
      );
      expect(settled.replyMessageId).toBe(replyId);
    });

    it("refuses self and upstream delegation", async () => {
      const { worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      const self = await invoke({ agent: "planner", task: "自己做" });
      expect(self.result.isError).toBe(true);

      await invoke({ agent: "worker", task: "子任务" });
      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      worker.send({ type: "invocation.report", messageId: delegation!.id, status: "running" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const cycle = await workerMcp.client.callTool({
        name: "hive_invoke",
        arguments: { agent: "planner", task: "反过来帮我" },
      });
      expect(cycle.isError).toBe(true);
      expect(JSON.stringify(cycle.content)).toContain("相互等待");

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });

    it("delegates again to an agent whose earlier subtask ended with an unknown result", async () => {
      const { planner, worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      await invoke({ agent: "worker", task: "第一次" });
      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      worker.send({ type: "invocation.report", messageId: delegation!.id, status: "running" });
      worker.send({
        type: "invocation.report",
        messageId: delegation!.id,
        status: "uncertain",
        detail: "gone",
      });
      // 结果未知的回执唤醒 planner；它在回执这一轮里再派给 worker，不能被当成相互等待
      const receiptEvent = await planner.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
      );
      const receipt = receiptEvent.type === "agent.mentioned" ? receiptEvent.message : undefined;
      planner.send({ type: "invocation.report", messageId: receipt!.id, status: "running" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const again = await invoke({ agent: "worker", task: "接着做", clientMessageId: "again" });
      expect(again.result.isError).not.toBe(true);
      const redelegated = await worker.next(
        (event) => event.type === "agent.mentioned" && event.message.content.includes("接着做"),
      );
      expect(redelegated.type).toBe("agent.mentioned");

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });

    it("tells the delegator right away when the target is offline or has not started", async () => {
      // 时钟拨快 6 秒：子任务一派出就已超过 5 秒的活动门闩
      const { worker, plannerMcp, workerMcp, invoke } = await delegationRoom(
        undefined,
        () => Date.now() + 6_000,
      );
      const { data } = await invoke({ agent: "worker", task: "在线但没开工" });
      expect(data.targetState).toContain("已派出");
      const started = Date.now();
      const undelivered = await plannerMcp.client.callTool({
        name: "hive_wait",
        arguments: { invocationId: data.invocationId, timeoutSeconds: 10 },
      });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(undelivered.structuredContent).toMatchObject({
        done: false,
        stalled: true,
        state: "queued_undelivered",
      });

      await workerMcp.client.close();
      worker.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const offline = await invoke({ agent: "worker", task: "离线时派活" });
      expect(offline.data).toMatchObject({ targetOnline: false });
      expect(offline.data.targetState).toContain("离线");
      const waited = await plannerMcp.client.callTool({
        name: "hive_wait",
        arguments: { invocationId: offline.data.invocationId, timeoutSeconds: 10 },
      });
      expect(waited.structuredContent).toMatchObject({
        done: false,
        stalled: true,
        state: "queued_offline",
      });
      expect(String((waited.structuredContent as { note: string }).note)).toContain("离线");

      await plannerMcp.client.close();
    });

    it("keeps delegating after the consecutive-turn budget for plain @ is used up", async () => {
      const { worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      // 两个 Agent 轮流发言，耗尽「人上次发言以来的 Agent 连续发言」预算（避开单 Agent 每分钟上限）
      vi.useFakeTimers({ toFake: ["Date"] });
      for (let index = 0; index <= LIMITS.maxConsecutiveAgentTurns; index += 1) {
        vi.setSystemTime(Date.now() + 6_000);
        const sent = await (index % 2 ? plannerMcp : workerMcp).client.callTool({
          name: "hive_message_send",
          arguments: { content: `进度 ${index}`, clientMessageId: `fill-${index}` },
        });
        expect(sent.isError).not.toBe(true);
      }
      // 派活是上游在等结果的结构化委派，不受这个费用刹车约束（rd #6608）
      const { data } = await invoke({ agent: "worker", task: "再做一件事" });
      expect(data).toMatchObject({ status: "queued" });
      await worker.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "delegation",
      );

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });

    // 180 条消息逐条走 WebSocket 往返，全量并行跑、机器负载高时默认 5 秒不够
    it("never blocks a long delegate → receipt → delegate chain", async () => {
      const { alice, planner, worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      vi.useFakeTimers({ toFake: ["Date"] });
      // 60 轮 = 60 条派活 + 60 条答复 + 60 条回执，远超旧版 12 跳 / 40 条的上限
      const rounds = 60;
      let lastReceipt: { id: string; hopCount: number } | undefined;
      for (let round = 1; round <= rounds; round += 1) {
        vi.setSystemTime(Date.now() + 6_000);
        const { data } = await invoke({
          agent: "worker",
          task: `第 ${round} 步`,
          clientMessageId: `step-${round}`,
        });
        expect(data).toMatchObject({ status: "queued" });
        const delegated = await worker.next(
          (event) => event.type === "agent.mentioned" && event.message.kind === "delegation",
        );
        const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
        const reply = await workerMcp.client.callTool({
          name: "hive_message_send",
          arguments: { content: `第 ${round} 步做完了`, parentMessageId: delegation!.id },
        });
        expect(reply.isError).not.toBe(true);
        const receiptEvent = await planner.next(
          (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
        );
        const receipt = receiptEvent.type === "agent.mentioned" ? receiptEvent.message : undefined;
        // 委派方收到回执后接着这条回执往下派活，链条越来越深
        planner.send({ type: "invocation.report", messageId: receipt!.id, status: "running" });
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.messageId === receipt!.id &&
            event.invocation.status === "running",
        );
        lastReceipt = receipt;
      }
      expect(lastReceipt!.hopCount).toBeGreaterThanOrEqual(rounds * 2);
      expect(
        alice.drain(
          (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
        ),
      ).toHaveLength(0);
      // 委派方最后的汇总照常发出
      const summary = await plannerMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "全部做完了", parentMessageId: lastReceipt!.id },
      });
      expect(summary.isError).not.toBe(true);

      await plannerMcp.client.close();
      await workerMcp.client.close();
    }, 30_000);

    it("tells the delegator when the subtask outcome is unknown", async () => {
      const { planner, worker, plannerMcp, workerMcp, invoke } = await delegationRoom();
      const { data } = await invoke({ agent: "worker", task: "可能会卡住" });
      const delegated = await worker.next((event) => event.type === "agent.mentioned");
      const delegation = delegated.type === "agent.mentioned" ? delegated.message : undefined;
      worker.send({
        type: "invocation.report",
        messageId: delegation!.id,
        status: "uncertain",
        detail: "进程中断，结果未知",
      });
      const receiptEvent = await planner.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "receipt",
      );
      const receipt = receiptEvent.type === "agent.mentioned" ? receiptEvent.message : undefined;
      expect(receipt?.content).toContain("结果未知");
      expect(receipt?.content).toContain(data.invocationId);

      await plannerMcp.client.close();
      await workerMcp.client.close();
    });
  });

  describe("hive_ask_human", () => {
    /** Alice @ helper，helper 开工后向人提问 */
    async function askRoom(content = "@helper 发布一下") {
      const room = await startRoom();
      const { peer: alice } = await room.join("Alice", "human");
      const { peer: helper } = await room.join("helper", "agent");
      alice.send({ type: "message.send", clientMessageId: "root", content });
      const mentioned = await helper.next((event) => event.type === "agent.mentioned");
      if (mentioned.type !== "agent.mentioned") throw new Error("Missing trigger");
      const trigger = mentioned.message;
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      );
      const helperMcp = mcpClient(room.port, "helper");
      await helperMcp.connect();
      const ask = async (question: string, extra: Record<string, unknown> = {}) => {
        const result = await helperMcp.client.callTool({
          name: "hive_ask_human",
          arguments: { question, ...extra },
        });
        return {
          result,
          data: result.structuredContent as Record<string, unknown> & {
            questionMessageId: string;
            invocationId: string;
          },
        };
      };
      const read = async (messageId: string) =>
        (await helperMcp.client.callTool({ name: "hive_room_read", arguments: { messageId } }))
          .structuredContent;
      const reply = async (content: string, requireActiveParent = false) => {
        const clientMessageId = randomUUID();
        helper.send({
          type: "message.send",
          clientMessageId,
          parentMessageId: trigger.id,
          requireActiveParent,
          content,
        });
        const event = await alice.next(
          (item) =>
            item.type === "message.created" && item.message.clientMessageId === clientMessageId,
        );
        if (event.type !== "message.created") throw new Error("Missing reply");
        return event.message;
      };
      const finish = async (
        status: "completed" | "failed",
        replyMessageId?: string,
        attempt = 1,
      ) => {
        helper.send({
          type: "invocation.report",
          messageId: trigger.id,
          status,
          replyMessageId,
          attempt,
        });
        await helper.next(
          (event) => event.type === "invocation.report-ack" && event.attempt === attempt,
        );
      };
      return { ...room, alice, helper, trigger, helperMcp, ask, read, reply, finish };
    }

    async function queueForHelper(alice: TestPeer, helper: TestPeer, content: string) {
      const clientMessageId = randomUUID();
      alice.send({ type: "message.send", clientMessageId, content });
      const event = await helper.next(
        (e) => e.type === "agent.mentioned" && e.message.clientMessageId === clientMessageId,
      );
      if (event.type !== "agent.mentioned") throw new Error("Missing queued message");
      helper.send({ type: "invocation.report", messageId: event.message.id, status: "received" });
      return event.message;
    }

    it("主 Agent 的补充指令还在排队时，首次调用也先核对，不发卡、不挂起、不消费排队任务", async () => {
      const { app, alice, helper, helperMcp, ask, trigger, finish } = await askRoom();
      try {
        const headers = { authorization: "Bearer test-token" };
        const lead = await app.inject({
          method: "PATCH",
          url: "/api/rooms/general",
          headers,
          payload: { leadAgent: "helper" },
        });
        expect(lead.statusCode).toBe(200);
        const next = await queueForHelper(alice, helper, "自行排查，先不要发布");
        expect(next.mentions).toEqual([]);
        const { data, result } = await ask("是否发布？");
        expect(data).toMatchObject({
          asked: false,
          status: "running",
          queueVersion: expect.any(String),
          queuedMessages: [{ id: next.id, seq: next.seq, content: next.content }],
        });
        expect(data).not.toHaveProperty("questionMessageId");
        expect(JSON.stringify(result.content)).toContain("未发出提问");
        expect(
          alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
        ).toEqual([]);
        await finish("completed");
        const response = await app.inject({ url: "/api/rooms/general/invocations", headers });
        const tasks = response.json().invocations as Invocation[];
        expect(tasks.find((i) => i.messageId === trigger.id)?.status).toBe("completed");
        expect(tasks.find((i) => i.messageId === next.id)?.status).toBe("queued");
      } finally {
        await helperMcp.client.close();
      }
    });

    it("工具已附过消息也须核对，重试不能跳过新补充，已发的同一提问仍幂等", async () => {
      const { alice, helper, helperMcp, ask, read } = await askRoom();
      try {
        const inbox = () => helperMcp.client.callTool({ name: "hive_members_list", arguments: {} });
        await inbox();
        const first = await queueForHelper(alice, helper, "@helper 允许反复验证测试环境");
        expect((await inbox()).structuredContent).toMatchObject({
          inbox: { messages: [{ id: first.id }] },
        });
        const question = "要给新账号授权吗？";
        const input = { clientMessageId: "account", options: ["授权", "暂不"] };
        const initial = (await ask(question, input)).data;
        expect(initial).toMatchObject({ asked: false, queuedMessages: [{ id: first.id }] });
        expect((await ask(question, input)).data).toMatchObject({
          asked: false,
          queueVersion: initial.queueVersion,
        });
        const next = await queueForHelper(
          alice,
          helper,
          "@helper " + "查".repeat(500) + "只查日志",
        );
        const changed = (
          await ask(question, { ...input, reviewedQueueVersion: initial.queueVersion })
        ).data;
        expect(changed).toMatchObject({
          asked: false,
          queuedMessages: [
            { id: first.id },
            { id: next.id, contentTruncated: true, nextOffset: 500 },
          ],
        });
        expect(changed.queueVersion).not.toBe(initial.queueVersion);
        expect(await read(next.id)).toMatchObject({ content: next.content });
        const sent = (await ask(question, { ...input, reviewedQueueVersion: changed.queueVersion }))
          .data;
        expect(sent).toMatchObject({ asked: true, status: "waiting_human" });
        await queueForHelper(alice, helper, "@helper 先做别的事");
        expect((await ask(question, input)).data).toMatchObject({
          asked: true,
          questionMessageId: sent.questionMessageId,
        });
        expect(
          alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
        ).toHaveLength(1);
      } finally {
        await helperMcp.client.close();
      }
    });

    it("撤回排队的补充后旧核对结果失效，新的必要提问可正常发出", async () => {
      const { alice, helper, helperMcp, ask } = await askRoom();
      try {
        const item = await queueForHelper(alice, helper, "@helper 已处理");
        const { data } = await ask("需要你扫码登录");
        expect(data.asked).toBe(false);
        alice.send({ type: "message.delete", messageId: item.id });
        await helper.next((e) => e.type === "message.deleted" && e.message.id === item.id);
        const stale = await ask("需要你扫码登录", { reviewedQueueVersion: data.queueVersion });
        expect(stale.data).toMatchObject({ asked: false, queuedMessages: [] });
        expect(JSON.stringify(stale.result)).not.toContain(item.content);
        expect((await ask("需要你扫码登录")).data.asked).toBe(true);
      } finally {
        await helperMcp.client.close();
      }
    });

    it("一条补充已经并入本轮时，仍核对夹在两次触发之间的排队消息", async () => {
      const { alice, helper, helperMcp, ask, trigger } = await askRoom();
      try {
        const waiting = await queueForHelper(alice, helper, "@helper 先不要发布");
        const joined = await queueForHelper(alice, helper, "@helper 补一份测试结果");
        helper.send({
          type: "agent.typing",
          active: true,
          turn: [trigger, joined].map((m) => ({ messageId: m.id, attempt: 1 })),
        });
        helper.send({ type: "invocation.report", messageId: joined.id, status: "running" });
        await alice.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.messageId === joined.id &&
            e.invocation.status === "running",
        );
        expect((await ask("准备发布？")).data).toMatchObject({
          asked: false,
          queuedMessages: [{ id: waiting.id }],
        });
      } finally {
        await helperMcp.client.close();
      }
    });

    it("长队列只预览最近 20 条，更早的消息仍参与核对且不推进工具收件箱", async () => {
      const { alice, helper, helperMcp, ask } = await askRoom();
      try {
        const inbox = () => helperMcp.client.callTool({ name: "hive_board_read", arguments: {} });
        await inbox();
        const first = await queueForHelper(alice, helper, "@helper 先不要发布");
        for (let i = 0; i < 20; i++) await queueForHelper(alice, helper, "@helper 补充 " + i);
        const { data } = await ask("需要发布吗？");
        expect(data.asked).toBe(false);
        expect(data.queuedMessages).toHaveLength(20);
        expect(data.note).toContain(`afterSeq=${first.seq - 1}`);
        expect((await inbox()).structuredContent).toMatchObject({
          inbox: { messages: expect.arrayContaining([expect.objectContaining({ id: first.id })]) },
        });
        alice.send({ type: "message.delete", messageId: first.id });
        await helper.next((e) => e.type === "message.deleted" && e.message.id === first.id);
        const changed = await ask("需要发布吗？", { reviewedQueueVersion: data.queueVersion });
        expect(changed.data.asked).toBe(false);
        expect(changed.data.queueVersion).not.toBe(data.queueVersion);
        expect(changed.data.queuedMessages).toEqual(data.queuedMessages);
      } finally {
        await helperMcp.client.close();
      }
    });

    it("调研先发完整答复，再发提问卡和等待通知，秒答后仍能回读", async () => {
      const { app, alice, helper, helperMcp, ask, read, reply, finish } = await askRoom(
        "@helper 现有插件接口够用吗？帮忙评估一下提案",
      );
      const rules = await app.inject({ method: "GET", url: "/agent.md" });
      const { tools } = await helperMcp.client.listTools();
      const description = tools.find((tool) => tool.name === "hive_ask_human")?.description;
      for (const guidance of [rules.body, description]) {
        expect(guidance).toContain("同一任务");
        expect(guidance).toContain("自行排查");
        expect(guidance).toContain("新增账号权限");
        expect(guidance).toContain("asked=false");
        expect(guidance).toContain("是否启动新工作");
        expect(guidance).toContain("已授权");
        expect(guidance).toContain("只问一次");
        expect(guidance).toContain("afterReply");
        expect(guidance).toContain("deferred=true 表示已登记");
      }

      const { data } = await ask("插件缺少共享记录。要先补这项能力吗？", {
        afterReply: true,
        options: ["让 helper 补共享记录（推荐）", "让 helper 只记待办", "暂不做"],
      });
      expect(data.note).toContain("调研结论和依据");
      expect(data).toMatchObject({ asked: false, deferred: true, status: "running" });
      expect(await read(data.questionMessageId)).toBeUndefined();
      const report = await reply(
        "当前接口只能读房间消息和成员，插件无法保存共享记录。建议先补读写接口。",
        true,
      );
      expect(
        alice.drain(
          (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
        ),
      ).toHaveLength(0);
      const card = await alice.next(
        (event) => event.type === "message.created" && event.message.kind === "question",
      );
      expect(card).toMatchObject({
        message: {
          id: data.questionMessageId,
          seq: report.seq + 1,
          replyToMessageId: report.id,
          parentMessageId: report.parentMessageId,
          mentions: ["Alice"],
        },
      });
      const parked = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            Boolean(event.invocation.finishedAt),
        ),
      );
      expect(parked).toMatchObject({
        status: "waiting_human",
        replyMessageId: report.id,
        questionMessageId: data.questionMessageId,
      });
      expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
      // 人可以在 Bridge 补报完成之前点选，稍后的上报不能重开等待或替换答复。
      alice.send({
        type: "question.answer",
        clientMessageId: "defer",
        questionMessageId: data.questionMessageId,
        selected: ["B"],
      });
      const resumed = await helper.next((event) => event.type === "agent.mentioned");
      expect(resumed).toMatchObject({
        message: {
          content: "选择 B：让 helper 只记待办",
          replyToMessageId: data.questionMessageId,
          answer: { questionSeq: parked.questionSeq, selected: ["B"] },
        },
      });
      await finish("completed", report.id);
      // 过后按提问 ID 补读就能找到同一轮的报告，不用从最近的消息里猜。
      expect(await read(data.questionMessageId)).toMatchObject({
        replyMessageId: report.id,
      });
      expect(await read(report.id)).toMatchObject({ content: report.content });
      // 只记待办时，能从待办的「来源」定位到完整答复。
      const added = await helperMcp.client.callTool({
        name: "hive_todo_add",
        arguments: { title: "补插件共享记录", sourceMessageId: report.id },
      });
      expect(added.structuredContent).toMatchObject({
        todo: { sourceMessageId: report.id, sourceMessageSeq: report.seq },
      });
      helper.send({ type: "message.delete", messageId: report.id });
      await alice.next(
        (event) => event.type === "message.deleted" && event.message.id === report.id,
      );
      expect(await read(data.questionMessageId)).not.toHaveProperty("replyMessageId");
      await helperMcp.client.close();
    });

    it("登记调研提问前也核对排队补充，核对后才登记，登记过的重试不再核对", async () => {
      const { alice, helper, helperMcp, ask, reply, finish } = await askRoom("@helper 评估一下");
      const cards = () =>
        alice.drain((e) => e.type === "message.created" && e.message.kind === "question");
      const input = { afterReply: true, clientMessageId: "plan", options: ["实施", "暂不做"] };
      try {
        const queued = await queueForHelper(alice, helper, "@helper 先只看成本");
        const { data: blocked } = await ask("要实施吗？", input);
        expect(blocked).toMatchObject({ asked: false, queuedMessages: [{ id: queued.id }] });
        expect(blocked).not.toHaveProperty("deferred");
        expect(blocked).not.toHaveProperty("questionMessageId");
        expect(blocked.note).toContain("afterReply=true");
        // 没登记就没有可收回的卡，旧版本号也不能放行后来的补充
        const later = await queueForHelper(alice, helper, "@helper 再看看工期");
        const stale = await ask("要实施吗？", {
          ...input,
          reviewedQueueVersion: blocked.queueVersion,
        });
        expect(stale.data).toMatchObject({
          asked: false,
          queuedMessages: [{ id: queued.id }, { id: later.id }],
        });
        const { data } = await ask("要实施吗？", {
          ...input,
          reviewedQueueVersion: stale.data.queueVersion,
        });
        expect(data).toMatchObject({ asked: false, deferred: true, status: "running" });
        await queueForHelper(alice, helper, "@helper 顺便看看风险");
        expect((await ask("要实施吗？", input)).data).toMatchObject({
          deferred: true,
          questionMessageId: data.questionMessageId,
        });
        expect(cards()).toHaveLength(0);
        const report = await reply("成本和工期分析", true);
        await finish("completed", report.id);
        expect(cards()).toMatchObject([
          { message: { id: data.questionMessageId, seq: report.seq + 1 } },
        ]);
      } finally {
        await helperMcp.client.close();
      }
    });

    it("登记被排队补充拦下时，正常交付答复不会带出提问卡", async () => {
      const { app, alice, helper, helperMcp, ask, reply, finish, trigger } = await askRoom();
      try {
        await queueForHelper(alice, helper, "@helper 已决定不做");
        expect((await ask("要实施吗？", { afterReply: true })).data).not.toHaveProperty("deferred");
        const report = await reply("分析", true);
        await finish("completed", report.id);
        expect(
          alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
        ).toHaveLength(0);
        const response = await app.inject({
          url: "/api/rooms/general/invocations",
          headers: { authorization: "Bearer test-token" },
        });
        const tasks = response.json().invocations as Invocation[];
        expect(tasks.find((i) => i.messageId === trigger.id)?.status).toBe("completed");
      } finally {
        await helperMcp.client.close();
      }
    });

    it("登记后不能用工具代发分析，免得最后静默时丢掉提问；进度和旧消息重试照常能发", async () => {
      const { alice, helper, helperMcp, ask, reply, trigger } = await askRoom();
      const send = (args: Record<string, unknown>) =>
        helperMcp.client.callTool({ name: "hive_message_send", arguments: args });
      const posted = () =>
        alice
          .drain((e) => e.type === "message.created" && e.message.senderType === "agent")
          .map((e) => (e.type === "message.created" ? e.message.content : ""));
      try {
        // 真实 Bridge 会报运行时：工具发的消息不结束这一轮
        helper.send({
          type: "invocation.report",
          messageId: trigger.id,
          status: "running",
          runtime: { provider: "claude" },
        });
        const early = { content: "先说一声", clientMessageId: "early" };
        expect((await send(early)).isError).not.toBe(true);
        const { data } = await ask("要实施吗？", { afterReply: true });
        expect(data).toMatchObject({ deferred: true });
        await alice.next(
          (e) => e.type === "message.created" && e.message.content === early.content,
        );
        for (const extra of [{}, { parentMessageId: trigger.id }]) {
          const refused = await send({ content: "完整分析", ...extra });
          expect(refused.isError).toBe(true);
          const text = JSON.stringify(refused.content);
          expect(text).toContain("最终回复");
          expect(text).toContain("进度不算交付分析");
          expect(text).toContain("省略 afterReply 直接提问");
          expect(text).toContain(data.questionMessageId);
        }
        expect((await send(early)).isError).not.toBe(true);
        expect((await send({ content: "还在查", progress: true })).isError).not.toBe(true);
        // 被拒的分析、重试的旧消息都排在这条进度之前，没出现就是没发出
        await alice.next((e) => e.type === "message.created" && e.message.content === "还在查");
        expect(posted()).toEqual([]);
        const report = await reply("完整分析", true);
        const card = await alice.next(
          (e) => e.type === "message.created" && e.message.kind === "question",
        );
        expect(card).toMatchObject({
          message: { id: data.questionMessageId, seq: report.seq + 1 },
        });
      } finally {
        await helperMcp.client.close();
      }
    });

    it("收回登记后可以用工具发分析，再直接提问", async () => {
      const { alice, helperMcp, ask } = await askRoom();
      try {
        const { data } = await ask("要实施吗？", { afterReply: true });
        const changed = await ask("换一个问题？", { afterReply: true });
        expect(changed.result.isError).toBe(true);
        expect(JSON.stringify(changed.result.content)).toContain(data.questionMessageId);
        await helperMcp.client.callTool({
          name: "hive_question_withdraw",
          arguments: { questionMessageId: data.questionMessageId, reason: "改用工具发" },
        });
        expect((await ask("要实施吗？")).data).toMatchObject({ asked: true });
        const sent = await helperMcp.client.callTool({
          name: "hive_message_send",
          arguments: { content: "完整分析" },
        });
        expect(sent.isError).not.toBe(true);
        await alice.next((e) => e.type === "message.created" && e.message.content === "完整分析");
      } finally {
        await helperMcp.client.close();
      }
    });

    it("最终回复只带附件、没有正文时，也带出登记的提问", async () => {
      const { port, alice, helper, helperMcp, ask, trigger } = await askRoom();
      try {
        const form = new FormData();
        form.append("file", new Blob(["完整分析"]), "report.md");
        const upload = await fetch(`http://127.0.0.1:${port}/api/rooms/general/attachments`, {
          method: "POST",
          headers: { Authorization: "Bearer test-token" },
          body: form,
        });
        const file = (await upload.json()) as { id: string };
        const { data } = await ask("要实施吗？", { afterReply: true });
        helper.send({
          type: "message.send",
          clientMessageId: "file-only",
          parentMessageId: trigger.id,
          content: "",
          attachmentIds: [file.id],
          requireActiveParent: true,
        });
        const report = await alice.next(
          (e) => e.type === "message.created" && e.message.clientMessageId === "file-only",
        );
        if (report.type !== "message.created") throw new Error("Missing reply");
        const card = await alice.next(
          (e) => e.type === "message.created" && e.message.kind === "question",
        );
        expect(card).toMatchObject({
          message: { id: data.questionMessageId, replyToMessageId: report.message.id },
        });
      } finally {
        await helperMcp.client.close();
      }
    });

    it("即时提问被排队补充拦下时，已登记的调研提问仍随答复发出", async () => {
      const { alice, helper, helperMcp, ask, reply } = await askRoom();
      try {
        const { data } = await ask("要实施吗？", { afterReply: true });
        await queueForHelper(alice, helper, "@helper 测试账号已经登录好了");
        expect((await ask("请先登录")).data).toMatchObject({
          asked: false,
          queuedMessages: [expect.objectContaining({ content: "@helper 测试账号已经登录好了" })],
        });
        await reply("完整分析", true);
        const card = await alice.next(
          (e) => e.type === "message.created" && e.message.kind === "question",
        );
        expect(card).toMatchObject({ message: { id: data.questionMessageId } });
      } finally {
        await helperMcp.client.close();
      }
    });

    it.each([true, false])(
      "首条触发撤回后，夹在引导之间的排队补充仍要核对（afterReply=%s）",
      async (afterReply) => {
        const room = await askRoom();
        const { alice, helper, helperMcp, ask, trigger } = room;
        try {
          const waiting = await queueForHelper(alice, helper, "@helper 先不要发布");
          await addSteer(room, "一起");
          await recallTrigger(room, alice, trigger.id, false);
          const { data } = await ask("准备发布？", { afterReply });
          expect(data).toMatchObject({ asked: false, queuedMessages: [{ id: waiting.id }] });
          expect(data).not.toHaveProperty("deferred");
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("调研登记与最终发送都能重试，进度不提前发卡，两个窗口顺序相同", async () => {
      const { alice, helper, helperMcp, trigger, ask, join, finish } = await askRoom();
      const { peer: other } = await join("Bob", "human");
      const input = { afterReply: true, clientMessageId: "ask-again", options: ["开发", "暂不做"] };
      const { data } = await ask("实施吗？", input);
      expect((await ask("实施吗？", input)).data.questionMessageId).toBe(data.questionMessageId);
      await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { progress: true, content: "检查完了" },
      });
      const delivery = {
        type: "message.send",
        parentMessageId: trigger.id,
        clientMessageId: "report",
        requireActiveParent: true,
        content: "完整分析",
      };
      helper.send(delivery);
      helper.send(delivery);
      await finish("completed");
      for (const peer of [alice, other]) {
        await peer.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.status === "waiting_human" &&
            !!e.invocation.finishedAt,
        );
        expect(
          peer.drain((e) => e.type === "message.created" && e.message.senderName === "helper"),
        ).toMatchObject([
          { message: { kind: "progress" } },
          { message: { content: delivery.content } },
          { message: { id: data.questionMessageId, kind: "question" } },
        ]);
      }
      await helperMcp.client.close();
    });

    type ResearchRoom = Awaited<ReturnType<typeof askRoom>>;

    async function addSteer(
      { helper, alice, trigger, join }: ResearchRoom,
      mode: "一起" | "另轮" | "旧轮次" | "撤回" | "另一人" = "一起",
    ) {
      const original = { messageId: trigger.id, attempt: 1 };
      helper.send({ type: "agent.typing", active: true, turn: [original] });
      const sender = mode === "另一人" ? (await join("Bob", "human")).peer : alice;
      sender.send({
        type: "message.send",
        content: "@helper 请再补充依据",
        clientMessageId: "more",
        steer: true,
      });
      const event = await helper.next((e) => e.type === "agent.mentioned");
      if (event.type !== "agent.mentioned" || !event.steer) throw new Error("Missing steer");
      const other = { messageId: event.message.id, attempt: 1 };
      helper.send({ type: "invocation.report", ...other, status: "running" });
      helper.send({
        type: "agent.typing",
        active: true,
        turn:
          mode === "另轮" ? [other] : [{ ...original, attempt: mode === "旧轮次" ? 2 : 1 }, other],
      });
      await alice.next(
        (e) =>
          e.type === "invocation.updated" &&
          e.invocation.messageId === other.messageId &&
          e.invocation.status === "running",
      );
      if (mode === "撤回") {
        alice.send({ type: "message.delete", messageId: trigger.id });
        await helper.next((e) => e.type === "message.deleted" && e.message.id === trigger.id);
      }
      const deliver = async () => {
        helper.send({
          type: "message.send",
          requireActiveParent: true,
          parentAttempt: 1,
          parentMessageId: other.messageId,
          clientMessageId: "report",
          content: "完整结论和新增依据",
        });
        const report = await alice.next(
          (e) => e.type === "message.created" && e.message.clientMessageId === "report",
        );
        if (report.type !== "message.created") throw new Error("Missing reply");
        for (const ref of [original, other]) {
          helper.send({
            type: "invocation.report",
            ...ref,
            status: "completed",
            replyMessageId: report.message.id,
          });
          await helper.next(
            (e) => e.type === "invocation.report-ack" && e.messageId === ref.messageId,
          );
        }
        return report.message;
      };
      return { sender, deliver, other };
    }

    async function steerAfterRegistration(mode: Parameters<typeof addSteer>[1] = "一起") {
      const room = await askRoom("@helper 评估方案");
      room.helper.send({
        type: "agent.typing",
        active: true,
        turn: [{ messageId: room.trigger.id, attempt: 1 }],
      });
      const register = () =>
        room.ask("要实施吗？", {
          afterReply: true,
          clientMessageId: "first",
          options: ["做", "暂不"],
        });
      const { data } = await register();
      expect(data.deferred).toBe(true);
      return { ...room, data, register, ...(await addSteer(room, mode)) };
    }

    async function recallTrigger(
      { helper }: ResearchRoom,
      sender: TestPeer,
      messageId: string,
      stop: boolean,
    ) {
      sender.send({ type: "message.delete", messageId, stop });
      await helper.next((e) => e.type === "message.deleted" && e.message.id === messageId);
      if (stop) await helper.next((e) => e.type === "agent.cancel" && e.messageId === messageId);
    }

    async function partialStop({ helper }: ResearchRoom, messageId: string) {
      const running = (e: ServerEvent) =>
        e.type === "invocation.updated" &&
        e.invocation.messageId === messageId &&
        e.invocation.status === "running";
      helper.drain(running);
      helper.send({ type: "invocation.report", messageId, status: "running", stopDeferred: true });
      await helper.next(running);
      // 普通心跳会覆盖说明文字，不能靠说明判断这条是否还能接收问题。
      helper.send({
        type: "invocation.report",
        messageId,
        status: "running",
        progress: "继续处理其余任务",
      });
      await helper.next(running);
    }

    async function dropDraft({ helperMcp }: ResearchRoom, questionMessageId: string) {
      const result = await helperMcp.client.callTool({
        name: "hive_question_withdraw",
        arguments: { questionMessageId, reason: "已有决定" },
      });
      expect(result.structuredContent).toMatchObject({ withdrawn: true });
    }

    it.each(["停止中", "继续", "已收回", "穿插登录", "只撤回"] as const)(
      "引导后撤回原消息，旧题与同题第二个键均不能转给补充者（%s）",
      async (scenario) => {
        const room = await askRoom();
        const { alice, helperMcp, trigger, ask } = room;
        const register = (clientMessageId: string) =>
          ask("原题", { afterReply: true, clientMessageId });
        try {
          const first = (await register("a")).data;
          expect((await register("b")).data.questionMessageId).toBe(first.questionMessageId);
          if (scenario === "已收回") await dropDraft(room, first.questionMessageId);
          if (scenario === "穿插登录")
            await dropDraft(room, (await ask("请先登录")).data.questionMessageId);
          const { deliver } = await addSteer(room, "另一人");
          await recallTrigger(room, alice, trigger.id, scenario !== "只撤回");
          if (scenario !== "只撤回" && scenario !== "停止中") await partialStop(room, trigger.id);
          for (const key of ["a", "b"]) expect((await register(key)).result.isError).toBe(true);
          if (scenario === "停止中") await partialStop(room, trigger.id);
          await deliver();
          expect(
            alice.drain(
              (e) =>
                e.type === "message.created" &&
                e.message.kind === "question" &&
                e.message.content.includes("原题"),
            ),
          ).toHaveLength(0);
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it.each([
      ["一起", "只撤回", false],
      ["另一人", "只撤回", true],
      ["一起", "停止中", true],
      ["另一人", "继续", false],
      ["一起", "继续", true],
    ] as const)(
      "引导补充撤回后新题跟随仍有效的原消息（%s，%s，换题 %s）",
      async (mode, scenario, replace) => {
        const room = await askRoom();
        const { trigger, helperMcp, ask, reply, alice } = room;
        try {
          const first = replace ? (await ask("旧题", { afterReply: true })).data : undefined;
          const { other, sender } = await addSteer(room, mode);
          await recallTrigger(room, sender, other.messageId, scenario !== "只撤回");
          if (scenario === "继续") await partialStop(room, other.messageId);
          if (first) await dropDraft(room, first.questionMessageId);
          const { data } = await ask("新题", { afterReply: true });
          expect(data).toMatchObject({ deferred: true, asked: false });
          const report = await reply("完整分析", true);
          await alice.next(
            (e) => e.type === "invocation.updated" && e.invocation.replyMessageId === report.id,
          );
          expect(
            alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
          ).toMatchObject([
            {
              message: {
                id: data.questionMessageId,
                mentions: ["Alice"],
                parentMessageId: trigger.id,
                replyToMessageId: report.id,
                seq: report.seq + 1,
              },
            },
          ]);
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("整轮触发消息都已撤回，明确拒绝暂存调研题", async () => {
      const room = await askRoom();
      try {
        const { sender, other } = await addSteer(room, "另一人");
        await recallTrigger(room, sender, other.messageId, false);
        await recallTrigger(room, room.alice, room.trigger.id, false);
        expect((await room.ask("还要做吗？", { afterReply: true })).result.isError).toBe(true);
      } finally {
        await room.helperMcp.client.close();
      }
    });

    it.each(["直接交付", "重试登记", "另一人"] as const)(
      "登记后接受引导，调研提问只发一次并能按原 ID 回读（%s）",
      async (scenario) => {
        const { alice, helper, helperMcp, read, data, register, deliver, other } =
          await steerAfterRegistration(scenario === "另一人" ? "另一人" : "一起");
        try {
          if (scenario === "重试登记")
            expect((await register()).data).toMatchObject({
              deferred: true,
              questionMessageId: data.questionMessageId,
            });
          const report = await deliver();
          if (scenario !== "另一人") expect(report.parentMessageId).toBe(other.messageId);
          expect(
            alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
          ).toMatchObject([
            {
              message: {
                id: data.questionMessageId,
                mentions: ["Alice"],
                seq: report.seq + 1,
                replyToMessageId: report.id,
                parentMessageId: report.parentMessageId,
              },
            },
          ]);
          alice.send({
            type: "question.answer",
            questionMessageId: data.questionMessageId,
            selected: ["A"],
            clientMessageId: "answer",
          });
          const answer = await helper.next((e) => e.type === "agent.mentioned");
          expect(answer).toMatchObject({
            message: { answer: { questionMessageId: data.questionMessageId, selected: ["A"] } },
          });
          if (answer.type !== "agent.mentioned") throw new Error("Missing answer");
          // 上一轮已结束，带批次的 MCP 要等回答真正唤醒下一轮再回读。
          const ref = { messageId: answer.message.id, attempt: 1 };
          helper.send({ type: "agent.typing", active: true, turn: [ref] });
          helper.send({ type: "invocation.report", ...ref, status: "running" });
          await alice.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.messageId === ref.messageId &&
              e.invocation.status === "running",
          );
          expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it.each(["另轮", "旧轮次", "撤回"] as const)(
      "引导后别的批次不带出提问，原任务自己正常结束才补发，已撤回的不补（%s）",
      async (mode) => {
        const { alice, helperMcp, data, trigger, deliver } = await steerAfterRegistration(mode);
        try {
          const report = await deliver();
          expect(
            alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
          ).toMatchObject(
            mode === "撤回"
              ? []
              : [
                  {
                    message: {
                      id: data.questionMessageId,
                      parentMessageId: trigger.id,
                      replyToMessageId: report.id,
                    },
                  },
                ],
          );
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("引导后改问即时问题再收回，不恢复原调研卡", async () => {
      const { alice, helperMcp, ask, register, deliver } = await steerAfterRegistration();
      try {
        const immediate = await ask("请先登录");
        expect(immediate.data.asked).toBe(true);
        const result = await helperMcp.client.callTool({
          name: "hive_question_withdraw",
          arguments: { questionMessageId: immediate.data.questionMessageId, reason: "已登录" },
        });
        expect(result.structuredContent).toMatchObject({ withdrawn: true, status: "running" });
        expect((await register()).result.isError).toBe(true);
        await deliver();
        expect(
          alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
        ).toMatchObject([{ message: { id: immediate.data.questionMessageId } }]);
      } finally {
        await helperMcp.client.close();
      }
    });

    it("调研只余一个发言名额时整体回滚，重试仍可交付附件和原卡", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { port, helper, alice, trigger, helperMcp, ask, read } = await askRoom();
      const form = new FormData();
      form.append("file", new Blob(["详细依据"]), "research.txt");
      const upload = await fetch(`http://127.0.0.1:${port}/api/rooms/general/attachments`, {
        method: "POST",
        headers: { Authorization: "Bearer test-token" },
        body: form,
      });
      expect(upload.ok).toBe(true);
      const file = (await upload.json()) as { id: string };
      for (let n = 1; n < LIMITS.maxAgentRepliesPerMinute; n++) {
        helper.send({
          type: "message.send",
          clientMessageId: "earlier-" + n,
          content: "先前的消息",
        });
      }
      const { data } = await ask("调研完成，选哪个？", {
        afterReply: true,
        options: ["开发", "暂不做"],
      });
      const input = {
        type: "message.send",
        clientMessageId: "research",
        parentMessageId: trigger.id,
        content: "分析",
        attachmentIds: [file.id],
        requireActiveParent: true,
        parentAttempt: 1,
      };
      helper.send(input);
      expect(await helper.next((e) => e.type === "error")).toMatchObject({
        code: "RATE_LIMIT",
        clientMessageId: "research",
      });
      expect(await read(data.questionMessageId)).toBeUndefined();
      expect(
        alice.drain((e) => e.type === "message.created" && e.message.content === input.content),
      ).toHaveLength(0);
      vi.setSystemTime(Date.now() + 60_001);
      helper.send(input);
      const report = await alice.next(
        (e) => e.type === "message.created" && e.message.content === input.content,
      );
      expect(report).toMatchObject({ message: { attachments: [{ id: file.id }] } });
      if (report.type !== "message.created") throw new Error("Missing reply");
      expect(await read(data.questionMessageId)).toMatchObject({
        replyMessageId: report.message.id,
      });
      await helperMcp.client.close();
    });

    it("调研登记以后停止任务，自动交付不会发卡", async () => {
      const { helper, alice, helperMcp, trigger, ask, read } = await askRoom();
      const { data } = await ask("实施吗？", { afterReply: true });
      alice.send({ type: "invocation.cancel", invocationId: data.invocationId });
      await helper.next((event) => event.type === "agent.cancel");
      helper.send({
        type: "message.send",
        parentMessageId: trigger.id,
        clientMessageId: "late-report",
        requireActiveParent: true,
        content: "迟到的报告",
      });
      expect(await helper.next((event) => event.type === "error")).toMatchObject({
        code: "REPLY_STOPPED",
      });
      expect(await read(data.questionMessageId)).toBeUndefined();
      await helperMcp.client.close();
    });

    it("暂存调研提问收回后，同键重试不会在交付时重新发卡", async () => {
      const { alice, helperMcp, ask, reply } = await askRoom();
      const register = () => ask("要实施吗？", { afterReply: true, clientMessageId: "dropped" });
      const { data } = await register();
      const drop = () =>
        helperMcp.client.callTool({
          name: "hive_question_withdraw",
          arguments: { questionMessageId: data.questionMessageId, reason: "已有决定" },
        });
      expect((await drop()).structuredContent).toMatchObject({
        withdrawn: true,
        status: "running",
      });
      expect((await drop()).structuredContent).toMatchObject({ withdrawn: true, already: true });
      expect((await register()).result.isError).toBe(true);
      const report = await reply("完整分析", true);
      expect(
        await alice.next(
          (e) => e.type === "invocation.updated" && e.invocation.replyMessageId === report.id,
        ),
      ).toMatchObject({ invocation: { status: "completed" } });
      expect(
        alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
      ).toHaveLength(0);
      await helperMcp.client.close();
    });

    it.each(["调研", "即时"] as const)(
      "先收回调研问题再收回%s提问，不能重试恢复第一张卡",
      async (kind) => {
        const { alice, helperMcp, ask, reply, read, finish } = await askRoom();
        const register = (clientMessageId = "first") =>
          ask("先实施吗？", { afterReply: true, clientMessageId });
        const drop = async (questionMessageId: string) =>
          (
            await helperMcp.client.callTool({
              name: "hive_question_withdraw",
              arguments: { questionMessageId, reason: "已有决定" },
            })
          ).structuredContent;
        try {
          const first = (await register()).data;
          expect((await register("duplicate")).data.questionMessageId).toBe(
            first.questionMessageId,
          );
          expect(await drop(first.questionMessageId)).toMatchObject({ withdrawn: true });
          const second = await ask("还需要登录吗？", {
            afterReply: kind === "调研",
            clientMessageId: "second",
          });
          expect(await drop(second.data.questionMessageId)).toMatchObject({ withdrawn: true });
          expect((await register()).result.isError).toBe(true);
          expect((await register("duplicate")).result.isError).toBe(true);
          expect(await drop(first.questionMessageId)).toMatchObject({ already: true });
          const third = await ask("需要其他支持吗？", {
            afterReply: true,
            clientMessageId: "third",
          });
          const report = await reply("分析", true);
          await finish("completed", report.id);
          expect(await read(first.questionMessageId)).toBeUndefined();
          expect(await read(third.data.questionMessageId)).toMatchObject({
            replyMessageId: report.id,
          });
          expect(
            alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
          ).toHaveLength(kind === "调研" ? 1 : 2);
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("调研登记后遇阻立即发卡，解释后只保留这个即时提问", async () => {
      const { alice, helperMcp, ask, reply, read, finish } = await askRoom();
      await ask("要实施吗？", { afterReply: true });
      const immediate = await ask("请先登录");
      expect(immediate.data).toMatchObject({ asked: true, status: "waiting_human" });
      expect(await read(immediate.data.questionMessageId)).toMatchObject({
        messageId: immediate.data.questionMessageId,
      });
      const explanation = await reply("已完成分析，等待登录。", true);
      await finish("completed", explanation.id);
      expect(await read(immediate.data.questionMessageId)).toMatchObject({
        replyMessageId: explanation.id,
      });
      expect(
        alice.drain((e) => e.type === "message.created" && e.message.kind === "question"),
      ).toHaveLength(1);
      await helperMcp.client.close();
    });

    const cards = (alice: TestPeer) =>
      alice
        .drain((e) => e.type === "message.created" && e.message.kind === "question")
        .map((e) => (e.type === "message.created" ? e.message : undefined));

    it.each(["旧 Bridge 的回复", "分析只用进度发", "登记后静默", "登记前用工具发过分析"] as const)(
      "正常结束时登记的提问还没发出，就补发一次并等人回答（%s）",
      async (scenario) => {
        const { alice, helper, helperMcp, trigger, ask, read, reply, finish } = await askRoom();
        const send = async (args: Record<string, unknown>) =>
          (await helperMcp.client.callTool({ name: "hive_message_send", arguments: args }))
            .structuredContent as { message: { id: string } };
        try {
          helper.send({
            type: "invocation.report",
            messageId: trigger.id,
            status: "running",
            runtime: { provider: "claude" },
          });
          let replyId: string | undefined;
          if (scenario === "登记前用工具发过分析")
            replyId = (await send({ content: "完整分析" })).message.id;
          const { data } = await ask("要实施吗？", { afterReply: true, options: ["做", "暂不"] });
          expect(data).toMatchObject({ deferred: true });
          if (scenario === "分析只用进度发") await send({ content: "完整分析", progress: true });
          if (scenario === "旧 Bridge 的回复") replyId = (await reply("完整分析")).id;
          await finish("completed", replyId);
          await finish("completed", replyId);
          const waiting = await alice.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.status === "waiting_human" &&
              !!e.invocation.finishedAt,
          );
          expect(waiting).toMatchObject({
            invocation: { id: data.invocationId, questionMessageId: data.questionMessageId },
          });
          const sent = cards(alice);
          expect(sent).toMatchObject([
            { id: data.questionMessageId, mentions: ["Alice"], parentMessageId: trigger.id },
          ]);
          expect(sent[0]?.replyToMessageId).toBe(replyId);
          const context = await read(data.questionMessageId);
          if (replyId) expect(context).toMatchObject({ replyMessageId: replyId });
          else expect(context).not.toHaveProperty("replyMessageId");
          alice.send({
            type: "question.answer",
            questionMessageId: data.questionMessageId,
            selected: ["A"],
            clientMessageId: "answer",
          });
          expect(await helper.next((e) => e.type === "agent.mentioned")).toMatchObject({
            message: { answer: { questionMessageId: data.questionMessageId, selected: ["A"] } },
          });
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("合批时旧 Bridge 把回复挂在后一条，提问仍补发给登记它的那条，也能回读答复", async () => {
      const room = await askRoom("@helper 评估方案");
      const { alice, helper, helperMcp, trigger, ask, read } = room;
      try {
        const { data } = await ask("要实施吗？", { afterReply: true });
        const { other } = await addSteer(room);
        helper.send({
          type: "message.send",
          clientMessageId: "report",
          parentMessageId: other.messageId,
          content: "完整分析",
        });
        const report = await alice.next(
          (e) => e.type === "message.created" && e.message.clientMessageId === "report",
        );
        if (report.type !== "message.created") throw new Error("Missing reply");
        for (const messageId of [other.messageId, trigger.id]) {
          helper.send({
            type: "invocation.report",
            messageId,
            attempt: 1,
            status: "completed",
            replyMessageId: report.message.id,
          });
          await helper.next((e) => e.type === "invocation.report-ack" && e.messageId === messageId);
        }
        expect(cards(alice)).toMatchObject([
          {
            id: data.questionMessageId,
            parentMessageId: trigger.id,
            replyToMessageId: report.message.id,
          },
        ]);
        // 带批次的 MCP 要等回答唤醒下一轮后再回读
        alice.send({
          type: "message.send",
          clientMessageId: "answer",
          content: "做",
          replyToMessageId: data.questionMessageId,
        });
        const answer = await helper.next((e) => e.type === "agent.mentioned");
        if (answer.type !== "agent.mentioned") throw new Error("Missing answer");
        const ref = { messageId: answer.message.id, attempt: 1 };
        helper.send({ type: "agent.typing", active: true, turn: [ref] });
        helper.send({ type: "invocation.report", ...ref, status: "running" });
        await alice.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.messageId === ref.messageId &&
            e.invocation.status === "running",
        );
        expect(await read(data.questionMessageId)).toMatchObject({
          replyMessageId: report.message.id,
        });
      } finally {
        await helperMcp.client.close();
      }
    });

    it("补发提问不受每分钟发言上限限制，任务照常落到等人回答", async () => {
      const { alice, helper, helperMcp, ask, finish } = await askRoom();
      try {
        const { data } = await ask("要实施吗？", { afterReply: true });
        for (let n = 0; n < LIMITS.maxAgentRepliesPerMinute; n++)
          helper.send({ type: "message.send", clientMessageId: "earlier-" + n, content: "先前的" });
        await finish("completed");
        expect(cards(alice)).toMatchObject([{ id: data.questionMessageId }]);
      } finally {
        await helperMcp.client.close();
      }
    });

    it.each(["失败", "停止", "撤回", "收回提问", "结果未知后被人收起"] as const)(
      "不是正常结束、或已不用问的，不补发（%s）",
      async (scenario) => {
        const room = await askRoom();
        const { alice, helper, helperMcp, trigger, ask, finish } = room;
        try {
          const { data } = await ask("要实施吗？", { afterReply: true });
          if (scenario === "停止") {
            alice.send({ type: "invocation.cancel", invocationId: data.invocationId });
            await helper.next((e) => e.type === "agent.cancel");
          }
          if (scenario === "撤回") await recallTrigger(room, alice, trigger.id, false);
          if (scenario === "收回提问") await dropDraft(room, data.questionMessageId);
          if (scenario === "结果未知后被人收起") {
            helper.send({ type: "invocation.report", messageId: trigger.id, status: "uncertain" });
            await alice.next(
              (e) => e.type === "invocation.updated" && e.invocation.status === "timed_out",
            );
            alice.send({ type: "invocation.dismiss", invocationIds: [data.invocationId] });
            await alice.next((e) => e.type === "invocation.updated" && !!e.invocation.resolution);
          }
          await finish(scenario === "失败" ? "failed" : "completed");
          expect(cards(alice)).toEqual([]);
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("先判结果未知、迟到才报完成的，也补发提问", async () => {
      const { alice, helper, helperMcp, trigger, ask, finish } = await askRoom();
      try {
        const { data } = await ask("要实施吗？", { afterReply: true });
        helper.send({ type: "invocation.report", messageId: trigger.id, status: "uncertain" });
        await alice.next(
          (e) => e.type === "invocation.updated" && e.invocation.status === "timed_out",
        );
        await finish("completed");
        expect(cards(alice)).toMatchObject([{ id: data.questionMessageId }]);
      } finally {
        await helperMcp.client.close();
      }
    });

    it.each(["共同答复", "后续补充"])(
      "合批提问只关联两条调用都确认的答复（%s）",
      async (scenario) => {
        const { alice, helper, helperMcp, ask, read, reply } = await askRoom();
        try {
          alice.send({
            type: "message.send",
            clientMessageId: "second",
            content: "@helper 也看一下兼容性",
          });
          const next = await helper.next((event) => event.type === "agent.mentioned");
          if (next.type !== "agent.mentioned") throw new Error("Missing second trigger");
          const messageId = next.message.id;
          helper.send({ type: "invocation.report", messageId, status: "running" });
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.messageId === messageId &&
              event.invocation.status === "running",
          );
          // 合批时提问挂在第二条消息上，最终答复明确回复第一条，Bridge 为两条调用报告同一个结果。
          const { data } = await ask("要按这个方案推进吗？");
          const report = await reply("完整方案和兼容性结论");
          const delivery =
            scenario === "共同答复" ? report : await reply("不属于合批结果的后续补充");
          helper.send({
            type: "invocation.report",
            messageId,
            status: "completed",
            replyMessageId: delivery.id,
          });
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === data.invocationId &&
              event.invocation.status === "waiting_human" &&
              event.invocation.replyMessageId === delivery.id &&
              Boolean(event.invocation.finishedAt),
          );
          const result = await read(data.questionMessageId);
          if (scenario === "共同答复") expect(result).toMatchObject({ replyMessageId: report.id });
          else expect(result).not.toHaveProperty("replyMessageId");
        } finally {
          await helperMcp.client.close();
        }
      },
    );

    it("交付后同一父消息下的补充和重复上报都不能覆盖调研报告", async () => {
      const { helperMcp, ask, read, reply, finish } = await askRoom();
      const { data } = await ask("要开始实施吗？");
      const report = await reply("完整调研报告");
      await finish("completed", report.id);
      const supplement = await reply("另补一条说明");
      expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
      await finish("completed", supplement.id);
      expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
      await helperMcp.client.close();
    });

    it("旧数据若指向交付之后的消息，补读时不把它当成报告", async () => {
      const { helperMcp, ask, read, reply, finish } = await askRoom();
      const { data } = await ask("是否采纳？");
      // 模拟旧版已写坏的记录，结束时间保留原值，答复 ID 却指向后来的一条消息。
      vi.useFakeTimers({ toFake: ["Date"] });
      const finishedAt = Date.now();
      vi.setSystemTime(finishedAt + 1_000);
      const supplement = await reply("单独的补充说明");
      vi.setSystemTime(finishedAt);
      await finish("completed", supplement.id);
      expect(await read(data.questionMessageId)).not.toHaveProperty("replyMessageId");
      await helperMcp.client.close();
    });

    /** 直接写入旧版留下的数据。重试沿用原调用，提问没有轮次，交付后补充还会覆盖答复 ID。 */
    async function legacyRoom(
      scenario: "single" | "supplement" | "retry" | "stale" | "old-attempt" | "already-answered",
    ) {
      const dir = mkdtempSync(path.join(tmpdir(), "hive-questions-"));
      const databasePath = path.join(dir, "hive.sqlite");
      const seed = new HiveDatabase(databasePath);
      const user = seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
      const agent = seed.upsertParticipant({
        roomId: "general",
        username: "helper",
        type: "agent",
      });
      const message = seed.createMessage(user, {
        content: "@helper 评估",
        clientMessageId: "root",
      }).message;
      const task = seed.createInvocation({ message, agent, status: "queued" }).invocation;
      const post = (content: string, question = false) =>
        seed.createMessage(agent, {
          clientMessageId: randomUUID(),
          parentMessageId: message.id,
          content,
          ...(question
            ? {
                kind: "question" as const,
                question: {
                  options: [
                    { key: "A", label: "做" },
                    { key: "B", label: "暂缓" },
                  ],
                  multiple: false,
                },
              }
            : {}),
        }).message;
      vi.useFakeTimers({ toFake: ["Date"] });
      const first = post("原方案", true);
      // 旧版收回后一个问题时，可能错误地把入口指回上次执行或已回答的首问。
      if (scenario === "already-answered") {
        const answer = seed.createMessage(user, {
          content: "同意",
          clientMessageId: "answered",
          replyToMessageId: first.id,
        }).message;
        const resumed = seed.createInvocation({
          message: answer,
          agent,
          status: "queued",
        }).invocation;
        seed.updateInvocation(resumed.id, { status: "completed", finishedAt: answer.createdAt });
      }
      if (scenario === "old-attempt" || scenario === "already-answered") {
        const later = post("后续提问", true);
        seed.withdrawQuestion(later.id, { at: later.createdAt, reason: "不用了" });
      }
      const current = scenario === "retry" ? post("新方案", true) : first;
      const report = post("正式答复");
      const recorded = scenario === "supplement" ? post("追加说明") : report;
      seed.updateInvocation(task.id, {
        status: scenario === "stale" ? "completed" : "waiting_human",
        attempts: ["retry", "stale", "old-attempt"].includes(scenario) ? 2 : 1,
        startedAt: first.createdAt,
        finishedAt: report.createdAt,
        questionMessageId: current.id,
        questionSeq: current.seq,
        replyMessageId: recorded.id,
      });
      seed.close();
      vi.useRealTimers();
      const { app, join, port } = await startRoom(undefined, undefined, false, { databasePath });
      closeApp = async () => {
        await app.close();
        rmSync(dir, { recursive: true, force: true });
      };
      const { peer: alice } = await join("Alice", "human");
      const { peer: helper } = await join("helper", "agent");
      const mcp = mcpClient(port, "helper");
      await mcp.connect();
      const read = async (messageId: string) =>
        (await mcp.client.callTool({ name: "hive_room_read", arguments: { messageId } }))
          .structuredContent;
      return { first, current, report, alice, helper, read, mcp };
    }

    it.each(["single", "supplement", "stale"] as const)(
      "旧库同毫秒的报告只在来源明确时可补读（%s）",
      async (scenario) => {
        const { first, report, read, mcp } = await legacyRoom(scenario);
        const result = await read(first.id);
        if (scenario === "single") expect(result).toMatchObject({ replyMessageId: report.id });
        else expect(result).not.toHaveProperty("replyMessageId");
        await mcp.client.close();
      },
    );

    it("新版同毫秒有多条答复，保留正式交付的那条", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { ask, reply, finish, read, helperMcp } = await askRoom();
      const { data } = await ask("要继续吗？");
      await reply("先说明一个限制");
      const report = await reply("正式报告");
      await finish("completed", report.id);
      await reply("补充说明");
      expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
      await helperMcp.client.close();
    });

    async function expectClosed(alice: TestPeer, questionMessageId: string, mode: string) {
      const clientMessageId = randomUUID();
      alice.send(
        mode === "点选"
          ? { type: "question.answer", clientMessageId, questionMessageId, selected: ["A"] }
          : {
              type: "message.send",
              content: "同意",
              clientMessageId,
              replyToMessageId: questionMessageId,
            },
      );
      expect(
        await alice.next(
          (event) =>
            event.type === "error" ||
            (event.type === "message.created" && event.message.clientMessageId === clientMessageId),
        ),
      ).toMatchObject({ type: "error", code: "QUESTION_CLOSED" });
    }

    it.each(["点选", "手打"])("旧库同毫秒重试，只接受当前卡片的%s", async (mode) => {
      const { alice, helper, first, current, report, read, mcp } = await legacyRoom("retry");
      await expectClosed(alice, first.id, mode);
      alice.send({
        type: "question.answer",
        clientMessageId: "current",
        questionMessageId: current.id,
        selected: ["A"],
      });
      expect(await helper.next((event) => event.type === "agent.mentioned")).toMatchObject({
        message: { replyToMessageId: current.id },
      });
      expect(await read(current.id)).toMatchObject({ replyMessageId: report.id });
      await mcp.client.close();
    });

    it.each(["old-attempt", "already-answered"] as const)(
      "升级前误挂回的提问不能再唤醒或关联报告（%s）",
      async (scenario) => {
        const { alice, first, read, mcp } = await legacyRoom(scenario);
        expect(await read(first.id)).not.toHaveProperty("replyMessageId");
        await expectClosed(alice, first.id, "点选");
        await expectClosed(alice, first.id, "手打");
        await mcp.client.close();
      },
    );

    it.each(["answered", "cancelled"])("手打回复已结束的提问不会再派活（%s）", async (reason) => {
      const { alice, helper, ask, finish, helperMcp } = await askRoom();
      const { data } = await ask("是否继续？");
      await finish("completed");
      if (reason === "answered") {
        alice.send({
          type: "message.send",
          clientMessageId: "first",
          content: "同意",
          replyToMessageId: data.questionMessageId,
        });
        await helper.next((event) => event.type === "agent.mentioned");
      } else {
        alice.send({ type: "invocation.cancel", invocationId: data.invocationId });
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "cancelled",
        );
      }
      await expectClosed(alice, data.questionMessageId, "手打");
      await helperMcp.client.close();
    });

    async function retryAfterQuestion(status: "failed" | "cancelled") {
      const room = await askRoom();
      const { alice, helper, trigger, ask, finish } = room;
      const { data: old } = await ask("按原计划做吗？", {
        options: ["执行", "不做"],
        clientMessageId: "first-ask",
      });
      await finish(status === "failed" ? "failed" : "completed");
      if (status === "cancelled") {
        alice.send({ type: "invocation.cancel", invocationId: old.invocationId });
      }
      await alice.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === status,
      );
      alice.send({ type: "invocation.retry", invocationId: old.invocationId });
      await helper.next((event) => event.type === "agent.mentioned" && event.attempt === 2);
      helper.send({
        type: "invocation.report",
        messageId: trigger.id,
        status: "running",
        attempt: 2,
      });
      const retried = invocationOf(
        await alice.next(
          (event) => event.type === "invocation.updated" && event.invocation.status === "running",
        ),
      );
      return { ...room, old, retried };
    }

    it.each(["failed", "cancelled"] as const)("%s 后重试，旧问题不能指向新报告", async (status) => {
      const { old, retried, reply, read, helperMcp } = await retryAfterQuestion(status);
      await reply("第二轮没有提问，只有这份报告");
      expect(await read(old.questionMessageId)).not.toHaveProperty("replyMessageId");
      expect(retried.questionMessageId).toBeUndefined();
      expect(retried.questionSeq).toBeUndefined();
      await helperMcp.client.close();
    });

    it.each([
      ["点选", true],
      ["手打", true],
      ["点选", false],
      ["手打", false],
    ] as const)(
      "重试后拒绝旧卡的迟到%s，新卡仍可回答（afterReply=%s）",
      async (mode, afterReply) => {
        // 两次开始时间完全相同，不能靠毫秒时间戳区分。
        vi.useFakeTimers({ toFake: ["Date"] });
        const { alice, helper, helperMcp, old, ask, finish, reply, read } =
          await retryAfterQuestion("failed");
        const { data } = await ask("按新计划做吗？", { options: ["执行", "不做"], afterReply });
        const report = await reply("新计划及依据", afterReply);
        await finish("completed", report.id, 2);
        await expectClosed(alice, old.questionMessageId, mode);
        alice.send({
          type: "question.answer",
          selected: ["A"],
          clientMessageId: "current",
          questionMessageId: data.questionMessageId,
        });
        expect(await helper.next((event) => event.type === "agent.mentioned")).toMatchObject({
          message: { replyToMessageId: data.questionMessageId },
        });
        expect(await read(old.questionMessageId)).not.toHaveProperty("replyMessageId");
        expect(await read(data.questionMessageId)).toMatchObject({ replyMessageId: report.id });
        await helperMcp.client.close();
      },
    );

    it("提问的幂等键不能跨轮重挂旧卡，撤回也只能回退到本轮", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { helperMcp, old, ask } = await retryAfterQuestion("cancelled");
      const first = await ask("先做第一步吗？", { clientMessageId: "second-ask" });
      const second = await ask("需要第三方复核吗？");
      const replay = await ask("先做第一步吗？", { clientMessageId: "second-ask" });
      expect(replay.data.questionMessageId).toBe(first.data.questionMessageId);
      expect((await ask("按原计划做吗？", { clientMessageId: "first-ask" })).result.isError).toBe(
        true,
      );
      const withdraw = (questionMessageId: string) =>
        helperMcp.client.callTool({
          name: "hive_question_withdraw",
          arguments: { questionMessageId, reason: "已决定" },
        });
      expect((await withdraw(old.questionMessageId)).isError).toBe(true);
      expect((await withdraw(second.data.questionMessageId)).structuredContent).toMatchObject({
        status: "waiting_human",
      });
      expect((await withdraw(first.data.questionMessageId)).structuredContent).toMatchObject({
        status: "running",
      });
      await helperMcp.client.close();
    });

    it("parks the invocation until a human replies, then wakes the agent with the answer", async () => {
      const { app, alice, helper, trigger, helperMcp, ask } = await askRoom();
      const { data } = await ask("发到 @worker 的测试环境还是正式环境？建议测试环境");
      expect(data).toMatchObject({ asked: true, status: "waiting_human" });

      const question = await alice.next(
        (event) => event.type === "message.created" && event.message.kind === "question",
      );
      const questionMessage = question.type === "message.created" ? question.message : undefined;
      // 问题发给人：@ 了发起人，问题里的 @ 被换成全角，不会唤醒别的 Agent
      expect(questionMessage).toMatchObject({
        parentMessageId: trigger.id,
        mentions: ["Alice"],
      });
      expect(questionMessage?.content).toContain("＠worker");

      // 这一轮的心跳与结束都不把调用冲回 running / completed
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
      const parked = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            Boolean(event.invocation.finishedAt),
        ),
      );
      expect(parked.status).toBe("waiting_human");
      expect(parked.detail).toContain("等人回答");
      // 调用上记下是哪条提问：网页「等你回答」的入口据此直接跳过去，提问没载入也能按 seq 补拉
      expect(parked).toMatchObject({
        questionMessageId: questionMessage!.id,
        questionSeq: questionMessage!.seq,
      });

      // 人直接回复提问（不必 @ helper）：旧调用完成，helper 被回答重新唤醒
      alice.send({
        type: "message.send",
        clientMessageId: "answer",
        content: "测试环境",
        replyToMessageId: questionMessage!.id,
      });
      const woken = await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "测试环境",
      );
      expect(woken.type).toBe("agent.mentioned");
      const done = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.status === "completed",
        ),
      );
      expect(done.detail).toContain("已回答");
      const answerMessage = woken.type === "agent.mentioned" ? woken.message : undefined;
      const port = (app.server.address() as AddressInfo).port;
      const invocations = (await (
        await fetch(`http://127.0.0.1:${port}/api/rooms/general/invocations`, {
          headers: { Authorization: "Bearer test-token" },
        })
      ).json()) as { invocations: Invocation[] };
      expect(
        invocations.invocations.find((item) => item.messageId === answerMessage?.id),
      ).toMatchObject({ agentName: "helper", status: "queued" });

      await helperMcp.client.close();
    });

    it("steers an answer into the asking turn when the agent kept working after asking (#12847)", async () => {
      const { alice, helper, trigger, helperMcp, ask } = await askRoom();
      const { data } = await ask("Chrome 弹框点了吗？");
      const question = await alice.next(
        (event) => event.type === "message.created" && event.message.kind === "question",
      );
      const questionId = question.type === "message.created" ? question.message.id : "";
      // 提问后没结束这一轮、接着在做（Bridge 还没报完），人这时回答
      alice.send({
        type: "message.send",
        clientMessageId: "in-turn",
        content: "点好了",
        replyToMessageId: questionId,
      });
      const woken = await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "点好了",
      );
      if (woken.type !== "agent.mentioned") throw new Error("No answer delivered");
      const answer = woken.message;
      // 回答插进正在跑的这一轮：不看「发送并引导」和自动引导设置
      expect(woken.steer).toBe(true);
      const resumed = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            Boolean(event.invocation.detailText?.key.startsWith("invocation.answered")),
        ),
      );
      // 提问的那条改回执行中，不当成做完了
      expect(resumed.status).toBe("running");
      expect(resumed.finishedAt).toBeFalsy();
      // 不再指着那条提问：网页「等你回答」不会再把它列出来
      expect(resumed.questionMessageId).toBeUndefined();
      expect(resumed.detailText).toEqual({
        key: "invocation.answeredInTurn",
        params: { name: "Alice", seq: answer.seq },
      });

      // 这一轮还能照常发进度（原来被拒：「只能在执行任务的过程中发进度」）
      const progress = await helperMcp.client.callTool({
        name: "hive_message_send",
        arguments: { content: "连上了，开始写", progress: true, parentMessageId: trigger.id },
      });
      expect(progress.isError).toBeFalsy();
      expect(
        invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === data.invocationId &&
              event.invocation.progress === "连上了，开始写",
          ),
        ).status,
      ).toBe("running");

      // Bridge 把回答并进这一轮，轮末一起上报：提问的那条这时才正常落定
      helper.send({ type: "invocation.report", messageId: answer.id, status: "running" });
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
      helper.send({ type: "invocation.report", messageId: answer.id, status: "completed" });
      const done = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.status === "completed",
        ),
      );
      expect(done.finishedAt).toBeTruthy();
      expect(done.detailText?.key).not.toBe("invocation.answered");
      await alice.next(
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.messageId === answer.id &&
          event.invocation.status === "completed",
      );

      await helperMcp.client.close();
    });

    it("keeps continuing in a new task when the asking turn has already ended or the agent is offline", async () => {
      const { alice, helper, trigger, helperMcp, ask } = await askRoom();
      const first = await ask("先发测试环境？");
      const firstQuestion = await alice.next(
        (event) =>
          event.type === "message.created" &&
          event.message.kind === "question" &&
          event.message.content.includes("先发测试环境"),
      );
      // 提问后这一轮正常结束了：回答续到新调用，不插进任何一轮
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
      const parked = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === first.data.invocationId &&
            Boolean(event.invocation.finishedAt),
        ),
      );
      alice.send({
        type: "message.send",
        clientMessageId: "after-turn",
        content: "先发测试",
        replyToMessageId: firstQuestion.type === "message.created" ? firstQuestion.message.id : "",
      });
      const woken = await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "先发测试",
      );
      expect(woken.type === "agent.mentioned" && woken.steer).toBeFalsy();
      const answered = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === first.data.invocationId &&
            event.invocation.status === "completed",
        ),
      );
      // 结束时间仍是这一轮报完的时间
      expect(answered.finishedAt).toBe(parked.finishedAt);
      expect(answered.detailText?.key).toBe("invocation.answered");
      if (woken.type !== "agent.mentioned") throw new Error("No answer delivered");

      // 这一轮还没报完、但 Agent 断线了（插不进去）：照旧续到新调用
      const answer = woken.message;
      helper.send({ type: "invocation.report", messageId: answer.id, status: "running" });
      const second = await ask("要推送吗？");
      const secondQuestion = await alice.next(
        (event) =>
          event.type === "message.created" &&
          event.message.kind === "question" &&
          event.message.content.includes("要推送吗"),
      );
      expect(second.data.invocationId).not.toBe(first.data.invocationId);
      helper.close();
      await alice.next(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "helper" &&
          event.participant.status === "offline",
      );
      alice.send({
        type: "message.send",
        clientMessageId: "offline",
        content: "推送",
        replyToMessageId:
          secondQuestion.type === "message.created" ? secondQuestion.message.id : "",
      });
      const offline = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === second.data.invocationId &&
            Boolean(event.invocation.detailText?.key.startsWith("invocation.answered")),
        ),
      );
      expect(offline.status).toBe("completed");
      expect(offline.detailText?.key).toBe("invocation.answered");
      await helperMcp.client.close();
    });

    it("renders options and turns a validated pick into a full-text answer exactly once", async () => {
      const { alice, helper, ask } = await askRoom();
      const { data } = await ask("先做哪个？", {
        options: ["提交改动", "先跑测试", "写文档"],
        multiple: true,
      });
      expect(data.options).toEqual([
        { key: "A", label: "提交改动" },
        { key: "B", label: "先跑测试" },
        { key: "C", label: "写文档" },
      ]);
      const created = await alice.next(
        (event) => event.type === "message.created" && event.message.id === data.questionMessageId,
      );
      const question = created.type === "message.created" ? created.message : undefined;
      // 正文同样列出选项，纯文本端也能看懂
      expect(question?.question).toEqual({ options: data.options, multiple: true });
      expect(question?.content).toContain("A. 提交改动");
      expect(question?.content).toContain("（可多选）");

      const errorOf = async (event: Record<string, unknown>) => {
        alice.send({ type: "question.answer", questionMessageId: question!.id, ...event });
        const error = await alice.next((item) => item.type === "error");
        return error.type === "error" ? error.code : undefined;
      };
      expect(await errorOf({ clientMessageId: "x1", selected: ["D"] })).toBe("INVALID_ANSWER");
      expect(await errorOf({ clientMessageId: "x2", selected: [] })).toBe("INVALID_ANSWER");
      expect(await errorOf({ clientMessageId: "x3", selected: ["A", "A"] })).toBe("INVALID_ANSWER");

      alice.send({
        type: "question.answer",
        clientMessageId: "pick",
        questionMessageId: question!.id,
        selected: ["C", "A"],
        other: "顺便推送",
      });
      const woken = await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.answer !== undefined,
      );
      const answer = woken.type === "agent.mentioned" ? woken.message : undefined;
      // 正文由服务端按题目顺序生成并带上选项原文；结构化字段只记下所选
      expect(answer).toMatchObject({
        content: "选择 A：提交改动；C：写文档；其它：顺便推送",
        replyToMessageId: question!.id,
        answer: {
          questionMessageId: question!.id,
          questionSeq: question!.seq,
          selected: ["A", "C"],
          other: "顺便推送",
        },
      });

      // 同一 clientMessageId 的重试拿回已发出的答案；换个标签页再答被拒绝
      alice.send({
        type: "question.answer",
        clientMessageId: "pick",
        questionMessageId: question!.id,
        selected: ["B"],
      });
      const replayed = await alice.next(
        (event) => event.type === "message.created" && event.message.id === answer!.id,
      );
      expect(replayed.type).toBe("message.created");
      expect(await errorOf({ clientMessageId: "pick-2", selected: ["B"] })).toBe("QUESTION_CLOSED");
    });

    it("keeps single choice to one pick and accepts other alone", async () => {
      const { alice, helper, ask } = await askRoom();
      const { data } = await ask("发到哪？", { options: ["测试环境", "正式环境"] });
      alice.send({
        type: "question.answer",
        clientMessageId: "two",
        questionMessageId: data.questionMessageId,
        selected: ["A"],
        other: "都不要",
      });
      const error = await alice.next((event) => event.type === "error");
      expect(error.type === "error" && error.code).toBe("INVALID_ANSWER");
      alice.send({
        type: "question.answer",
        clientMessageId: "other",
        questionMessageId: data.questionMessageId,
        selected: [],
        other: "先别发",
      });
      const woken = await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.content === "其它：先别发",
      );
      expect(woken.type).toBe("agent.mentioned");
    });

    it("rejects invalid option lists from the agent", async () => {
      const { ask } = await askRoom();
      const { result } = await ask("选一个", { options: ["同一个", "同一个"] });
      expect(result.isError).toBe(true);
    });

    it("refuses questions outside an executing invocation and lets a human stop waiting", async () => {
      const room = await startRoom();
      await room.join("helper", "agent");
      const idle = mcpClient(room.port, "helper");
      await idle.connect();
      const refused = await idle.client.callTool({
        name: "hive_ask_human",
        arguments: { question: "随便问问" },
      });
      expect(refused.isError).toBe(true);
      await idle.client.close();
      closeApp = undefined;
      await room.app.close();

      const { alice, helper, trigger, helperMcp, ask } = await askRoom();
      const { data } = await ask("要不要继续？");
      helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
      await alice.next(
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.id === data.invocationId &&
          Boolean(event.invocation.finishedAt),
      );
      alice.send({ type: "invocation.cancel", invocationId: data.invocationId });
      const cancelled = invocationOf(
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.status === "cancelled",
        ),
      );
      expect(cancelled.detail).toContain("不再回答");
      await helperMcp.client.close();
    });

    describe("hive_question_withdraw", () => {
      type Withdrawn = {
        withdrawn: boolean;
        already?: boolean;
        questionMessageId: string;
        reason: string;
        invocationId?: string;
        status?: string;
      };
      async function withdrawRoom() {
        const room = await askRoom();
        const withdraw = async (questionMessageId: string, reason: string) => {
          const result = await room.helperMcp.client.callTool({
            name: "hive_question_withdraw",
            arguments: { questionMessageId, reason },
          });
          return { result, data: result.structuredContent as Withdrawn };
        };
        const errorText = (result: Awaited<ReturnType<typeof withdraw>>["result"]) =>
          (result.content as Array<{ text: string }>)[0]!.text;
        return { ...room, withdraw, errorText };
      }

      it("withdraws from another task: the card closes, the wait ends and nobody is woken", async () => {
        const { app, alice, helper, trigger, helperMcp, ask, withdraw } = await withdrawRoom();
        const { data } = await ask("要发进群吗？", { options: ["发进群", "先不发"] });
        helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            Boolean(event.invocation.finishedAt),
        );
        // 人在别处另外交代了一次：helper 在那个新任务里收回之前的提问
        alice.send({ type: "message.send", clientMessageId: "again", content: "@helper 直接发吧" });
        const again = await helper.next(
          (event) =>
            event.type === "agent.mentioned" && event.message.content === "@helper 直接发吧",
        );
        const second = again.type === "agent.mentioned" ? again.message : undefined;
        helper.send({ type: "invocation.report", messageId: second!.id, status: "running" });
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.messageId === second!.id &&
            event.invocation.status === "running",
        );
        helper.drain(() => true);
        alice.drain(() => true);

        const { result, data: withdrawn } = await withdraw(
          data.questionMessageId,
          "你在新消息里已经交代，\n已经发进群了 @worker",
        );
        expect(result.isError).toBeFalsy();
        // 原因压成一行、@ 换成全角；等着的调用落定为已完成（不能重试，免得原来的事再做一遍）
        expect(withdrawn).toMatchObject({
          withdrawn: true,
          questionMessageId: data.questionMessageId,
          reason: "你在新消息里已经交代， 已经发进群了 ＠worker",
          invocationId: data.invocationId,
          status: "completed",
        });
        const updated = await alice.next(
          (event) =>
            event.type === "message.updated" && event.message.id === data.questionMessageId,
        );
        expect(updated.type === "message.updated" && updated.message.withdrawn).toMatchObject({
          reason: "你在新消息里已经交代， 已经发进群了 ＠worker",
          at: expect.any(String),
        });
        const done = invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === data.invocationId &&
              event.invocation.status === "completed",
          ),
        );
        expect(done.detail).toBe("helper 收回了提问：你在新消息里已经交代， 已经发进群了 ＠worker");
        // 不发新消息
        expect(alice.drain((event) => event.type === "message.created")).toEqual([]);

        // 点选、手打回复都拒，说清是谁收回的、为什么；helper 不会被唤醒
        const errorOf = async (event: Record<string, unknown>) => {
          alice.send(event);
          const error = await alice.next((item) => item.type === "error");
          return error.type === "error" ? error : undefined;
        };
        const picked = await errorOf({
          type: "question.answer",
          clientMessageId: "pick",
          questionMessageId: data.questionMessageId,
          selected: ["A"],
        });
        expect(picked).toMatchObject({ code: "QUESTION_WITHDRAWN" });
        expect(picked?.message).toContain("helper 已经收回这条提问");
        const typed = await errorOf({
          type: "message.send",
          clientMessageId: "typed",
          content: "A",
          replyToMessageId: data.questionMessageId,
        });
        expect(typed).toMatchObject({ code: "QUESTION_WITHDRAWN", clientMessageId: "typed" });
        await expect(helper.next((event) => event.type === "agent.mentioned", 300)).rejects.toThrow(
          /Timed out/,
        );

        // 重复收回：保持第一次的原因
        const repeated = await withdraw(data.questionMessageId, "换个说法");
        expect(repeated.data).toMatchObject({ withdrawn: true, already: true });
        expect(repeated.data.reason).toContain("已经发进群了");

        // 历史里带着收回的状态，网页刷新后照样显示「已收回」
        const port = (app.server.address() as AddressInfo).port;
        const history = (await (
          await fetch(`http://127.0.0.1:${port}/api/rooms/general/messages?afterSeq=0`, {
            headers: { Authorization: "Bearer test-token" },
          })
        ).json()) as { messages: ChatMessage[] };
        expect(
          history.messages.find((message) => message.id === data.questionMessageId)?.withdrawn,
        ).toMatchObject({ reason: expect.stringContaining("已经发进群了") });
        await helperMcp.client.close();
      });

      it("only lets the asker withdraw questions that are still waiting", async () => {
        const { alice, port, join, helperMcp, ask, withdraw, errorText } = await withdrawRoom();
        const { data } = await ask("继续吗？", { options: ["继续", "停止"] });
        // 别的 Agent 收不了
        await join("other", "agent");
        const otherMcp = mcpClient(port, "other");
        await otherMcp.connect();
        const foreign = await otherMcp.client.callTool({
          name: "hive_question_withdraw",
          arguments: { questionMessageId: data.questionMessageId, reason: "不用了" },
        });
        expect(foreign.isError).toBe(true);
        expect((foreign.content as Array<{ text: string }>)[0]!.text).toContain("自己");
        await otherMcp.client.close();
        // 找不到的提问
        const missing = await withdraw(randomUUID(), "不用了");
        expect(missing.result.isError).toBe(true);
        expect(errorText(missing.result)).toContain("找不到这条提问");
        // 已经回答过的不能再收（这一轮还在跑：回答插进这一轮，调用回到执行中）
        alice.send({
          type: "question.answer",
          clientMessageId: "answer",
          questionMessageId: data.questionMessageId,
          selected: ["A"],
        });
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === data.invocationId &&
            event.invocation.detailText?.key === "invocation.answeredInTurn",
        );
        const closed = await withdraw(data.questionMessageId, "不用了");
        expect(closed.result.isError).toBe(true);
        expect(errorText(closed.result)).toContain("已经不在等回答");
        await helperMcp.client.close();
      });

      it("puts the task back to running when withdrawn in the same turn", async () => {
        const { alice, helper, trigger, helperMcp, ask, withdraw } = await withdrawRoom();
        const { data } = await ask("要不要先备份？", { options: ["备份", "不备份"] });
        const { data: withdrawn } = await withdraw(data.questionMessageId, "查到已经有备份了");
        expect(withdrawn).toMatchObject({ withdrawn: true, status: "running" });
        const running = invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === data.invocationId &&
              event.invocation.status === "running",
          ),
        );
        expect(running.questionMessageId).toBeUndefined();
        // 这一轮结束时照常完成
        helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
        const done = invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === data.invocationId &&
              event.invocation.status === "completed",
          ),
        );
        expect(done.finishedAt).toEqual(expect.any(String));
        await helperMcp.client.close();
      });

      it("keeps waiting for another open question from the same turn", async () => {
        const { alice, helper, trigger, helperMcp, ask, withdraw } = await withdrawRoom();
        const first = await ask("发哪个环境？", { options: ["测试", "正式"] });
        const second = await ask("要不要通知群里？", { options: ["通知", "不通知"] });
        helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
        await alice.next(
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === first.data.invocationId &&
            Boolean(event.invocation.finishedAt),
        );
        // 收回后一条：调用接着等前一条，「等你回答」入口指回前一条
        const { data: withdrawn } = await withdraw(second.data.questionMessageId, "群里不用通知");
        expect(withdrawn).toMatchObject({ withdrawn: true, status: "waiting_human" });
        const pointed = invocationOf(
          await alice.next(
            (event) =>
              event.type === "invocation.updated" &&
              event.invocation.id === first.data.invocationId &&
              event.invocation.questionMessageId === first.data.questionMessageId,
          ),
        );
        expect(pointed.status).toBe("waiting_human");
        // 前一条照样能答，答了就续上
        alice.send({
          type: "question.answer",
          clientMessageId: "env",
          questionMessageId: first.data.questionMessageId,
          selected: ["A"],
        });
        const woken = await helper.next(
          (event) => event.type === "agent.mentioned" && event.message.answer !== undefined,
        );
        expect(woken.type).toBe("agent.mentioned");
        await helperMcp.client.close();
      });

      it("交付前已回答的问题不会在后续提问收回时重新出现", async () => {
        const { alice, helper, helperMcp, ask, withdraw } = await withdrawRoom();
        const first = await ask("现在实施吗？");
        alice.send({
          type: "message.send",
          clientMessageId: "answered",
          content: "同意",
          replyToMessageId: first.data.questionMessageId,
        });
        await helper.next((event) => event.type === "agent.mentioned");
        // 回答已送达，但 Bridge 还没确认把它并入正在执行的一轮。
        const check = await ask("还要提醒其他人吗？");
        expect(check.data).toMatchObject({ asked: false, queuedMessages: [{ content: "同意" }] });
        const second = await ask("还要提醒其他人吗？", {
          reviewedQueueVersion: check.data.queueVersion,
        });
        expect(second.data.asked).toBe(true);
        expect(second.data.invocationId).toBe(first.data.invocationId);
        const { data } = await withdraw(second.data.questionMessageId, "已收到补充");
        expect(data.status).toBe("running");
        await helperMcp.client.close();
      });
    });
  });

  it("links default room clears to recoverable archives, legacy events and current-only Agent reads", async () => {
    const { app, port, join } = await startRoom(undefined, undefined, true);
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    const mcp = mcpClient(port, "helper");
    await mcp.connect();
    const result = await mcp.client.callTool({
      name: "hive_board_update",
      arguments: { key: "done", slot: "ready", summary: "done" },
    });
    const entry = (result.structuredContent as { entry: WhiteboardEntry }).entry;
    await alice.next((event) => event.type === "whiteboard.updated");
    alice.send({ type: "message.send", clientMessageId: "room-clear-chat", content: "old chat" });
    await alice.next((event) => event.type === "message.created");
    const { ownerToken } = (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const response = await app.inject({
      method: "POST",
      url: "/api/local/rooms/general/clear",
      headers: { "x-hive-owner": ownerToken },
      payload: { username: "Alice" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().removed).toMatchObject({ messages: 1, whiteboard: 1 });
    expect(await alice.next((event) => event.type === "whiteboard.removed")).toMatchObject({
      entryId: entry.id,
      archivedEntry: { archivedAt: expect.any(String) },
    });
    expect(await alice.next((event) => event.type === "room.cleared")).toMatchObject({
      whiteboardArchived: true,
    });
    const headers = { authorization: "Bearer test-token" };
    const archived = (
      await app.inject({ url: "/api/rooms/general/whiteboard?view=archived", headers })
    ).json().entries;
    expect(archived).toHaveLength(1);
    expect(
      (await app.inject({ url: "/api/rooms/general/whiteboard", headers })).json().entries,
    ).toEqual([]);
    expect(
      (
        (await mcp.client.callTool({ name: "hive_board_read", arguments: {} }))
          .structuredContent as { entries: WhiteboardEntry[] }
      ).entries,
    ).toEqual([]);
    const { snapshot } = await join("Bob", "human");
    expect(snapshot.type === "room.snapshot" && snapshot.whiteboard).toEqual([]);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/rooms/general/whiteboard/restore",
          headers,
          payload: {
            entries: archived.map(({ id, updatedAt }: WhiteboardEntry) => ({ id, updatedAt })),
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(await alice.next((event) => event.type === "whiteboard.updated")).toMatchObject({
      entry: { id: entry.id },
    });
    await mcp.client.close();
  });

  it("rejects malformed, unauthorized, protected and stale clears before deleting records", async () => {
    const { app, port, join } = await startRoom(undefined, undefined, true);
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    const mcp = mcpClient(port, "helper");
    await mcp.connect();
    const update = async (slot: string, summary: string) =>
      (
        (
          await mcp.client.callTool({
            name: "hive_board_update",
            arguments: { key: "task", slot, summary },
          })
        ).structuredContent as { entry: WhiteboardEntry }
      ).entry;
    const entry = await update("ready", "old");
    alice.send({ type: "message.send", clientMessageId: "protected-chat", content: "keep chat" });
    await alice.next((event) => event.type === "message.created");
    const { ownerToken } = (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const clear = (payload: object, credential = ownerToken) =>
      app.inject({
        method: "POST",
        url: "/api/local/rooms/general/clear",
        headers: { "x-hive-owner": credential },
        payload,
      });
    expect((await clear({ username: "Alice" }, "test-token")).statusCode).toBe(401);
    expect((await clear({ username: "helper" })).statusCode).toBe(403);
    expect((await clear({ username: "absent" })).statusCode).toBe(403);
    expect((await clear({ username: "Alice", whiteboard: "delete" })).statusCode).toBe(400);
    await update("ready", "new");
    expect((await clear({ username: "Alice", entries: [entry] })).json().code).toBe(
      "WHITEBOARD_CONFLICT",
    );
    const headers = { authorization: "Bearer test-token" };
    expect(
      (await app.inject({ url: "/api/rooms/general/messages", headers })).json().messages,
    ).toHaveLength(1);
    expect(
      (await app.inject({ url: "/api/rooms/general/whiteboard?view=archived", headers })).json()
        .entries,
    ).toEqual([]);
    expect((await clear({ username: "Alice", whiteboard: "keep" })).statusCode).toBe(200);
    expect(await alice.next((event) => event.type === "room.cleared")).toMatchObject({
      whiteboardArchived: false,
    });
    expect(
      (await app.inject({ url: "/api/rooms/general/whiteboard", headers })).json().entries,
    ).toMatchObject([{ slot: "ready", summary: "new" }]);
    await mcp.client.close();
  });

  it("archives and restores batches while keeping legacy peers and Agent reads current-only", async () => {
    const { app, port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    const mcp = mcpClient(port, "helper");
    await mcp.connect();
    const entries: WhiteboardEntry[] = [];
    for (const key of ["first", "second"]) {
      const result = await mcp.client.callTool({
        name: "hive_board_update",
        arguments: { key, slot: "ready", summary: "done" },
      });
      entries.push((result.structuredContent as { entry: WhiteboardEntry }).entry);
      await alice.next((event) => event.type === "whiteboard.updated");
    }
    const request = (action: string, selected: WhiteboardEntry[]) =>
      app.inject({
        method: "POST",
        url: `/api/rooms/general/whiteboard/${action}`,
        headers: { authorization: "Bearer test-token" },
        payload: { entries: selected.map(({ id, updatedAt }) => ({ id, updatedAt })) },
      });
    const archive = await request("archive", entries);
    expect(archive.statusCode).toBe(200);
    const archived = archive.json<{ entries: WhiteboardEntry[] }>().entries;
    for (const entry of archived) {
      const event = await alice.next(
        (event) => event.type === "whiteboard.removed" && event.entryId === entry.id,
      );
      expect(event).toMatchObject({ archivedEntry: entry });
    }
    const read = async (query = "") =>
      (
        await app.inject({
          url: `/api/rooms/general/whiteboard${query}`,
          headers: { authorization: "Bearer test-token" },
        })
      ).json<{ entries: WhiteboardEntry[] }>().entries;
    expect(await read()).toEqual([]);
    expect(await read("?view=archived")).toHaveLength(2);
    expect(await read("?view=all")).toHaveLength(2);
    expect(
      (
        (await mcp.client.callTool({ name: "hive_board_read", arguments: {} }))
          .structuredContent as { entries: WhiteboardEntry[] }
      ).entries,
    ).toEqual([]);
    const { snapshot } = await join("Bob", "human");
    expect(snapshot.type === "room.snapshot" && snapshot.whiteboard).toEqual([]);
    const restoredResponse = await request("restore", archived);
    expect(restoredResponse.statusCode).toBe(200);
    const restored = restoredResponse.json<{ entries: WhiteboardEntry[] }>().entries;
    for (const entry of restored)
      await alice.next(
        (event) => event.type === "whiteboard.updated" && event.entry.id === entry.id,
      );
    expect(await read()).toHaveLength(2);
    expect((await request("restore", archived)).statusCode).toBe(409);
    alice.send({
      type: "whiteboard.remove",
      entryId: archived[0]!.id,
      updatedAt: archived[0]!.updatedAt,
    });
    expect(await alice.next((event) => event.type === "error")).toMatchObject({
      code: "WHITEBOARD_CONFLICT",
    });
    expect(await read()).toHaveLength(2);
    await mcp.client.close();
  });

  it("rejects unauthorized, malformed, protected, stale and foreign-room archive requests", async () => {
    const { app, port, join } = await startRoom();
    await join("helper", "agent");
    const mcp = mcpClient(port, "helper");
    await mcp.connect();
    const update = async (key: string, slot: string, summary = "task") =>
      (
        (
          await mcp.client.callTool({
            name: "hive_board_update",
            arguments: { key, slot, summary },
          })
        ).structuredContent as { entry: WhiteboardEntry }
      ).entry;
    const ready = await update("ready", "ready");
    const request = (
      selected: Array<{ id: string; updatedAt: string }>,
      room = "general",
      token = "test-token",
    ) =>
      app.inject({
        method: "POST",
        url: `/api/rooms/${room}/whiteboard/archive`,
        headers: { authorization: `Bearer ${token}` },
        payload: { entries: selected },
      });
    expect((await request([ready], "general", "wrong-token")).statusCode).toBe(401);
    expect((await request([])).statusCode).toBe(400);
    expect((await request([ready, ready])).statusCode).toBe(400);
    expect((await request([{ id: ready.id, updatedAt: "invalid" }])).statusCode).toBe(400);
    expect((await request([ready], "other")).statusCode).toBe(404);
    await update("ready", "ready", "changed");
    expect((await request([ready])).json().code).toBe("WHITEBOARD_CONFLICT");
    const headers = { authorization: "Bearer test-token" };
    expect(
      (await app.inject({ url: "/api/rooms/general/whiteboard?view=archived", headers })).json()
        .entries,
    ).toEqual([]);
    expect(
      (await app.inject({ url: "/api/rooms/general/whiteboard?view=invalid", headers })).statusCode,
    ).toBe(400);
    await mcp.client.close();
  });

  it("shares a throttled whiteboard and piggybacks new room messages on MCP results", async () => {
    const { port, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    const mcp = mcpClient(port, "helper");
    await mcp.connect();

    const update = (summary: string, slot = "in_progress") =>
      mcp.client.callTool({
        name: "hive_board_update",
        arguments: { key: "login-api", slot, summary, repo: "web", unblocks: ["frontend"] },
      });
    const first = await update("实现登录接口");
    expect((first.structuredContent as { changed: boolean }).changed).toBe(true);
    const broadcasted = await alice.next((event) => event.type === "whiteboard.updated");
    expect(broadcasted.type === "whiteboard.updated" && broadcasted.entry).toMatchObject({
      key: "login-api",
      slot: "in_progress",
      authorName: "helper",
      unblocks: ["frontend"],
    });
    expect(((await update("实现登录接口")).structuredContent as { changed: boolean }).changed).toBe(
      false,
    );
    const ready = await update("登录接口已合并", "ready");
    const entry = (ready.structuredContent as { entry: { id: string; slot: string } }).entry;
    expect(entry.slot).toBe("ready");

    // 第一次调用只建立游标；之后人发的消息会附在下一个工具结果里
    await mcp.client.callTool({ name: "hive_members_list", arguments: {} });
    alice.send({
      type: "message.send",
      clientMessageId: "m1",
      content: "@helper 顺便看下\u202e注入",
    });
    await alice.next((event) => event.type === "message.created");
    const read = await mcp.client.callTool({ name: "hive_board_read", arguments: {} });
    const inbox = (
      read.structuredContent as {
        inbox?: { messages: Array<{ content: string; mentionsYou: boolean }> };
      }
    ).inbox;
    expect(inbox?.messages).toEqual([
      expect.objectContaining({ content: "@helper 顺便看下注入", mentionsYou: true }),
    ]);
    expect(JSON.stringify(read.content)).toContain("你处理期间房间里的新消息");
    const again = await mcp.client.callTool({ name: "hive_board_read", arguments: {} });
    expect((again.structuredContent as { inbox?: unknown }).inbox).toBeUndefined();

    alice.send({ type: "whiteboard.remove", entryId: entry.id });
    const removed = await alice.next((event) => event.type === "whiteboard.removed");
    expect(removed.type === "whiteboard.removed" && removed.entryId).toBe(entry.id);
    await mcp.client.close();
  });

  it("serves cross-room search, mentions and active invocations", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "x1", content: "@helper 检查登录接口" });
    await alice.next((event) => event.type === "invocation.updated");
    const get = (url: string) =>
      app
        .inject({ method: "GET", url, headers: { Authorization: "Bearer test-token" } })
        .then((response) => ({ status: response.statusCode, body: response.json() }));

    expect((await get("/api/search?q=登录接口")).body.messages).toEqual([
      expect.objectContaining({ content: "@helper 检查登录接口" }),
    ]);
    expect((await get("/api/search?q=")).status).toBe(400);
    expect((await get("/api/mentions?username=helper")).body.messages).toHaveLength(1);
    const active = (await get("/api/invocations")).body;
    expect(active.invocations).toEqual([
      expect.objectContaining({ agentName: "helper", status: "queued" }),
    ]);
    expect(active.messages[0].content).toBe("@helper 检查登录接口");
    expect(active.onlineInvocationIds).toEqual([active.invocations[0].id]);
    const unauthorized = await app.inject({ method: "GET", url: "/api/search?q=x" });
    expect(unauthorized.statusCode).toBe(401);
  });

  it("反馈诊断：列最近失败的调用（报错原文，不带房间和消息），房主另带系统与 Node 版本", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    const { peer: agent } = await join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "f1", content: "@helper 跑一下" });
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    const messageId = mention.type === "agent.mentioned" ? mention.message.id : "";
    agent.send({
      type: "invocation.report",
      messageId,
      status: "failed",
      detail: "连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd",
    });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "failed",
    );
    const response = await app.inject({
      method: "GET",
      url: "/api/feedback/diagnostics",
      headers: { Authorization: "Bearer test-token" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as FeedbackDiagnostics;
    expect(body.host).toEqual({
      platform: process.platform,
      arch: process.arch,
      release: expect.any(String),
      node: process.version,
    });
    expect(body.failures).toEqual([
      {
        at: expect.any(String),
        agentName: "helper",
        status: "failed",
        attempts: 1,
        detail: "连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd",
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("跑一下");
    expect(JSON.stringify(body)).not.toContain("general");
    const unauthorized = await app.inject({ method: "GET", url: "/api/feedback/diagnostics" });
    expect(unauthorized.statusCode).toBe(401);
  });

  it("引号、引用行里举例的 @ 不派调用，引号在 @ 后面的照常派", async () => {
    const { app, join } = await startRoom();
    const { peer: alice } = await join("Alice", "human");
    await join("helper", "agent");
    alice.send({
      type: "message.send",
      clientMessageId: "quoted-1",
      content: "> @helper 原话\n\n开头写「@helper …」就行",
    });
    const quoted = await alice.next((event) => event.type === "message.created");
    expect(quoted.type === "message.created" && quoted.message.mentions).toEqual([]);
    alice.send({
      type: "message.send",
      clientMessageId: "quoted-2",
      content: "@helper 看「这个」",
    });
    const real = await alice.next((event) => event.type === "message.created");
    expect(real.type === "message.created" && real.message.mentions).toEqual(["helper"]);
    await alice.next((event) => event.type === "invocation.updated");
    const active = (
      await app.inject({
        method: "GET",
        url: "/api/invocations",
        headers: { Authorization: "Bearer test-token" },
      })
    ).json() as { invocations: Array<{ messageId: string }> };
    expect(active.invocations.map((invocation) => invocation.messageId)).toEqual([
      real.type === "message.created" ? real.message.id : "",
    ]);
  });
});

describe("网页安全响应头", () => {
  it("网页带内容安全策略，不允许内联脚本、不被嵌入、不带 Referer（链接里有登录票）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-static-"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=root></div>");
    const app = await buildApp({ databasePath: ":memory:", staticDir: dir });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: "10.0.0.8:8787" },
      });
      const policy = String(response.headers["content-security-policy"]);
      expect(policy).toContain("script-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      // iframe 只允许同源页面、PDF 预览和邀请页唤起客户端
      expect(policy.split("; ")).toContain("frame-src 'self' blob: superhive:");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("connect-src 'self' ws://10.0.0.8:8787 wss://10.0.0.8:8787");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      // 接口不受影响
      const meta = await app.inject({ method: "GET", url: "/api/meta" });
      expect(meta.headers["content-security-policy"]).toBeUndefined();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

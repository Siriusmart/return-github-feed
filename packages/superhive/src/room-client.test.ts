import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import {
  RoomClient,
  RoomClientError,
  fetchRooms,
  reconnectDelay,
  type RoomClientHandlers,
  type Snapshot,
} from "./room-client.js";
import type { ChatMessage, RoomSummary, ServerEvent } from "./hive-protocol.js";
import { isServerUnavailable } from "./bridge.js";

function waitFor<T>(
  register: (resolve: (value: T) => void) => void,
  timeoutMs = 2_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
    register((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

describe("RoomClient", () => {
  let server: WebSocketServer | undefined;
  let client: RoomClient | undefined;

  afterEach(async () => {
    client?.stop();
    client = undefined;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    vi.unstubAllGlobals();
  });

  it("only passes validated counts from a joined connection to MCP diagnostics", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const stats = { type: "agent.mcp-tool-stats", count: 27, bytes: 32000 };
    server.on("connection", (peer) => {
      peer.once("message", () => {
        for (const data of [
          stats,
          {
            type: "room.snapshot",
            self: { id: "self" },
            messages: [],
            participants: [],
            latestSeq: 0,
          },
          { ...stats, count: "private" },
          { ...stats, count: -1 },
          { ...stats, bytes: { value: "private" } },
          { ...stats, bytes: 5.2 },
          { ...stats, bytes: Number.MAX_SAFE_INTEGER + 1 },
          { ...stats, extra: "private" },
          { ...stats, bytes: 2, count: 0 },
        ])
          peer.send(JSON.stringify(data));
      });
    });
    const seen: number[][] = [];
    const done = waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "a",
          token: "t",
          provider: "agy",
          features: ["mcp-tool-stats"],
        },
        {
          onSnapshot: () => undefined,
          onMention: () => undefined,
          onError: () => undefined,
          onMcpToolStats: (count, bytes) => {
            seen.push([count, bytes]);
            if (count === 0) resolve();
          },
        },
      );
      client.start();
    });
    await done;
    expect(seen).toEqual([
      [27, 32000],
      [0, 2],
    ]);
  });

  it("reads a receipt result at its exact sequence without truncating the content", async () => {
    const message = {
      id: "00000000-0000-4000-8000-000000000001",
      seq: 43,
      content: "完整证据".repeat(2000) + "结果末尾",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [message], latestSeq: 50 })))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [{ ...message, seq: 44 }], latestSeq: 50 })),
      )
      .mockResolvedValueOnce(new Response("denied", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    client = new RoomClient(
      {
        serverUrl: "http://hive.test:8787",
        roomId: "general",
        username: "test-agent",
        token: "test-token",
      },
      { onSnapshot: () => undefined, onMention: () => undefined, onError: () => undefined },
    );
    expect(await client.fetchMessageAt(message.seq, message.id)).toEqual(message);
    const [requestUrl, requestOptions] = fetchMock.mock.calls[0]!;
    expect(String(requestUrl)).toBe(
      "http://hive.test:8787/api/rooms/general/messages?afterSeq=42&limit=1",
    );
    expect(requestOptions.headers).toEqual({ Authorization: "Bearer test-token" });
    expect(requestOptions.signal).toBeInstanceOf(AbortSignal);
    expect(await client.fetchMessageAt(message.seq, message.id)).toBeUndefined();
    await expect(client.fetchMessageAt(message.seq, message.id)).rejects.toThrow("403");
  });

  it.each([
    ["fetchMessages", (room: RoomClient) => room.fetchMessages(0)],
    ["fetchWhiteboard", (room: RoomClient) => room.fetchWhiteboard()],
    ["fetchParticipants", (room: RoomClient) => room.fetchParticipants()],
  ] as const)(
    "gives up on %s when the server accepts the request but never answers",
    async (_name, read) => {
      // Server 在、但卡住不回（机器负载很高时就这样）：按时限放弃并报超时，Bridge 当成连不上、等它恢复，
      // 而不是一直挂到 Node 默认的 5 分钟
      const fetchMock = vi.fn(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      client = new RoomClient(
        {
          serverUrl: "http://hive.test:8787",
          roomId: "general",
          username: "test-agent",
          token: "test-token",
          requestTimeoutMs: 30,
        },
        { onSnapshot: () => undefined, onMention: () => undefined, onError: () => undefined },
      );
      const failure = await read(client).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ name: "TimeoutError" });
      expect(isServerUnavailable(failure)).toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
    1_000,
  );

  it.each([
    [{ gitProject: "demo" }, "GIT_HANDOFF_UNSUPPORTED"],
    [{ requireCompactTools: true }, "COMPACT_TOOLS_UNSUPPORTED"],
  ] as const)("refuses an old server without a required capability %j", async (options, code) => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const onSnapshot = vi.fn();
    const onMention = vi.fn();
    server.on("connection", (socket) =>
      socket.once("message", () => {
        socket.send(
          JSON.stringify({ type: "room.snapshot", messages: [], features: ["report-ack"] }),
        );
        socket.send(JSON.stringify({ type: "agent.mentioned", message: { id: "m" } }));
      }),
    );
    const error = await waitFor<Error>((onError) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "a",
          token: "t",
          ...options,
        },
        { onSnapshot, onMention, onError },
      );
      client.start();
    });
    expect(error).toMatchObject({ code });
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(onMention).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for sync and acks usage, compact=%s", async (compact) => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    let release!: () => void;
    const sync = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recorded = vi.fn();
    const sent = vi.fn();
    const connected = waitFor<WebSocket>((resolve) => {
      server!.on("connection", (socket) =>
        socket.on("message", (raw) => {
          const event = JSON.parse(raw.toString());
          if (event.type === "participant.join") resolve(socket);
          if (event.type === "message.send") {
            sent(event);
            socket.send(JSON.stringify({ type: "invocation.usage-recorded", usageId: "turn" }));
            socket.send(JSON.stringify({ type: "message.created", message: event }));
          }
        }),
      );
    });
    const syncing = waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "a",
          token: "t",
          requireCompactTools: compact,
        },
        {
          onSnapshot: () => {
            resolve();
            return sync;
          },
          onMention: () => undefined,
          onError: () => undefined,
          onUsageRecorded: recorded,
        },
      );
      client.start();
    });
    const socket = await connected;
    const reply = { content: "ok", clientMessageId: "reply", parentMessageId: "parent" };
    await expect(client!.sendMessage(reply)).rejects.toThrow("聊天室连接");
    socket.send(
      JSON.stringify({
        type: "room.snapshot",
        self: { id: "self" },
        participants: [],
        messages: [],
        latestSeq: 0,
        features: compact ? ["usage-ack", "compact-hive-tools"] : ["usage-ack"],
      }),
    );
    await syncing;
    const delivery = client!.sendMessage(reply);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).not.toHaveBeenCalled();
    release();
    await expect(delivery).resolves.toMatchObject(reply);
    expect(sent).toHaveBeenCalledExactlyOnceWith({
      type: "message.send",
      ...reply,
      requireActiveParent: true,
    });
    expect(client!.supportsUsageReceipts).toBe(true);
    expect(recorded).toHaveBeenCalledExactlyOnceWith("turn");
  });

  it("only rejects the matching pending reply and forwards the server's retry delay", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    server.on("connection", (socket) =>
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type === "participant.join")
          socket.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
            }),
          );
        if (event.clientMessageId === "second") {
          socket.send(
            JSON.stringify({
              type: "error",
              code: "RATE_LIMIT",
              message: "wait",
              clientMessageId: "second",
              retryAfterMs: 3456,
            }),
          );
          socket.send(
            JSON.stringify({ type: "message.created", message: { clientMessageId: "first" } }),
          );
        }
      }),
    );
    await waitFor<void>((resolve) => {
      client = new RoomClient(
        { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
        { onSnapshot: () => resolve(), onMention: () => undefined, onError: () => undefined },
      );
      client.start();
    });
    const send = (id: string) =>
      client!.sendMessage({ clientMessageId: id, parentMessageId: "root", content: id });
    await Promise.all([
      expect(send("first")).resolves.toMatchObject({ clientMessageId: "first" }),
      expect(send("second")).rejects.toMatchObject({ code: "RATE_LIMIT", retryAfterMs: 3456 }),
    ]);
  });

  it("reports a failed snapshot catch-up instead of crashing, then reconnects for a fresh snapshot", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const self = {
      id: "00000000-0000-4000-8000-000000000001",
      roomId: "general",
      username: "test-agent",
      type: "agent" as const,
      status: "online" as const,
      joinedAt: "2026-07-18T00:00:00.000Z",
      lastSeenAt: "2026-07-18T00:00:00.000Z",
    };
    let connections = 0;
    server.on("connection", (socket) => {
      connections += 1;
      socket.on("message", () =>
        socket.send(
          JSON.stringify({
            type: "room.snapshot",
            self,
            participants: [self],
            messages: [],
            latestSeq: 1,
          }),
        ),
      );
    });
    const errors: Error[] = [];
    let snapshots = 0;
    const recovered = waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "test-agent",
          token: "t",
        },
        {
          // 第一次补拉时服务端正在重启：这个拒绝不能变成未处理的 Promise 把进程崩掉
          onSnapshot: async () => {
            snapshots += 1;
            if (snapshots === 1) throw new TypeError("fetch failed");
            resolve();
          },
          onMention: () => undefined,
          onError: (error) => errors.push(error),
        },
      );
      client.start();
    }, 5_000);
    await recovered;
    expect(errors.map((error) => error.message)).toContain("fetch failed");
    expect(connections).toBe(2);
  });

  it("被房主暂停（SESSION_PAUSED）后照常重连但拉长间隔，恢复后重新加入", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const self = {
      id: "00000000-0000-4000-8000-000000000001",
      roomId: "general",
      username: "guest-agent",
      type: "agent" as const,
      status: "online" as const,
      joinedAt: "2026-07-18T00:00:00.000Z",
      lastSeenAt: "2026-07-18T00:00:00.000Z",
    };
    let paused = true;
    const joinedAt: number[] = [];
    server.on("connection", (socket) => {
      socket.on("message", () => {
        joinedAt.push(Date.now());
        if (paused) {
          socket.send(JSON.stringify({ type: "error", code: "SESSION_PAUSED", message: "paused" }));
          socket.close(4401, "paused");
          return;
        }
        socket.send(
          JSON.stringify({
            type: "room.snapshot",
            self,
            participants: [self],
            messages: [],
            latestSeq: 1,
          }),
        );
      });
    });
    const codes: string[] = [];
    const rejoined = waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "guest-agent",
          token: "t",
          pausedRetryMs: 400,
        },
        {
          onSnapshot: () => resolve(),
          onMention: () => undefined,
          onError: (error) => {
            if (error instanceof RoomClientError) codes.push(error.code);
            // 被拒两次后房主恢复
            if (codes.length === 2) paused = false;
          },
        },
      );
      client.start();
    }, 5_000);
    await rejoined;
    expect(codes).toEqual(["SESSION_PAUSED", "SESSION_PAUSED"]);
    expect(joinedAt).toHaveLength(3);
    // 普通断线第一次只等 500ms；暂停时每次都按 pausedRetryMs 等，不按 500ms 起的指数退避
    expect(joinedAt[1]! - joinedAt[0]!).toBeGreaterThanOrEqual(380);
    expect(joinedAt[2]! - joinedAt[1]!).toBeGreaterThanOrEqual(380);
    expect(joinedAt[2]! - joinedAt[1]!).toBeLessThan(1_500);
  });

  it("dispatches snapshots, rooms.changed, message.deleted, and typed error codes", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const sockets: WebSocket[] = [];
    const sendEvent = (event: ServerEvent) => sockets[0]!.send(JSON.stringify(event));
    const joined = waitFor<unknown>((resolve) => {
      server!.on("connection", (socket) => {
        sockets.push(socket);
        socket.on("message", (raw) => resolve(JSON.parse(raw.toString())));
      });
    });

    let resolveSnapshot!: (snapshot: Snapshot) => void;
    let resolveRoom!: (room: RoomSummary) => void;
    let resolveDeleted!: (message: ChatMessage) => void;
    let resolveError!: (error: Error) => void;
    const onSnapshotLead = vi.fn();
    const handlers: RoomClientHandlers = {
      onSnapshotLead,
      onSnapshot: (snapshot) => resolveSnapshot(snapshot),
      onMention: () => undefined,
      onMessageDeleted: (message) => resolveDeleted(message),
      onRoomsChanged: (room) => resolveRoom(room),
      onError: (error) => resolveError(error),
    };
    client = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "test-agent",
        token: "test-token",
        localLaunchId: "00000000-0000-4000-8000-000000000070",
        provider: "echo",
      },
      handlers,
    );
    client.start();

    expect(await joined).toMatchObject({
      type: "participant.join",
      participantType: "agent",
      roomId: "general",
      token: "test-token",
      localLaunchId: "00000000-0000-4000-8000-000000000070",
      // 源码运行：包版本之外还带上启动时的提交和 Agent 代码指纹
      version: {
        package: expect.stringMatching(/^\d+\.\d+\.\d+/),
        commit: expect.stringMatching(/^[0-9a-f]{7,64}$/),
        fingerprint: expect.stringMatching(/^[0-9a-f]{16}\.[0-9a-f]{16}$/),
      },
    });

    const self = {
      id: "00000000-0000-4000-8000-000000000001",
      roomId: "general",
      username: "test-agent",
      type: "agent" as const,
      status: "online" as const,
      joinedAt: "2026-07-18T00:00:00.000Z",
      lastSeenAt: "2026-07-18T00:00:00.000Z",
    };
    const snapshotPromise = waitFor<Snapshot>((resolve) => (resolveSnapshot = resolve));
    sendEvent({ type: "room.snapshot", self, participants: [self], messages: [], latestSeq: 7 });
    expect((await snapshotPromise).latestSeq).toBe(7);
    expect(onSnapshotLead).not.toHaveBeenCalled();
    for (const leadAgent of ["new-lead", null]) {
      const next = waitFor<Snapshot>((resolve) => (resolveSnapshot = resolve));
      sendEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 7,
        leadAgent,
      });
      await next;
      expect(onSnapshotLead).toHaveBeenLastCalledWith(leadAgent ?? undefined);
    }

    const roomPromise = waitFor<RoomSummary>((resolve) => (resolveRoom = resolve));
    sendEvent({
      type: "rooms.changed",
      room: {
        id: "fresh",
        name: "新房间",
        createdAt: "2026-07-18T00:00:01.000Z",
        onlineCount: 0,
        latestSeq: 0,
      },
    });
    expect((await roomPromise).id).toBe("fresh");

    const deletedPromise = waitFor<ChatMessage>((resolve) => (resolveDeleted = resolve));
    sendEvent({
      type: "message.deleted",
      message: {
        id: "00000000-0000-4000-8000-000000000009",
        roomId: "general",
        seq: 8,
        senderId: "00000000-0000-4000-8000-000000000002",
        senderName: "Alice",
        senderType: "human",
        content: "",
        mentions: [],
        traceId: "00000000-0000-4000-8000-000000000003",
        hopCount: 0,
        createdAt: "2026-07-18T00:00:02.000Z",
        deletedAt: "2026-07-18T00:00:03.000Z",
      },
    });
    expect((await deletedPromise).deletedAt).toBe("2026-07-18T00:00:03.000Z");

    const errorPromise = waitFor<Error>((resolve) => (resolveError = resolve));
    sendEvent({ type: "error", code: "ROOM_ARCHIVED", message: "This room is archived." });
    const error = await errorPromise;
    expect(error).toBeInstanceOf(RoomClientError);
    expect((error as RoomClientError).code).toBe("ROOM_ARCHIVED");
  });
});

describe("RoomClient reports", () => {
  let server: WebSocketServer | undefined;
  let client: RoomClient | undefined;
  afterEach(async () => {
    client?.stop();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  it("keeps saved terminal reports replayable when an old Bridge stored oversized usage labels", () => {
    client = new RoomClient(
      { serverUrl: "http://hive.test", roomId: "general", username: "agent", token: "test" },
      { onSnapshot: vi.fn(), onMention: vi.fn(), onError: vi.fn() },
    );
    const counts = {
      inputTokens: 42,
      cacheReadTokens: 6,
      cacheWriteTokens: 3,
      outputTokens: 11,
      requests: 1,
      peakContextTokens: 51,
      peakCacheWriteTokens: 3,
    };
    const saved = {
      messageId: "silent",
      status: "completed" as const,
      attempt: 2,
      usageId: "ledger",
      usage: { ...counts, model: "m".repeat(111) + "[redacted]", effort: "high" },
    };
    client.report(saved);
    expect(client.undeliveredReports()).toEqual([
      { ...saved, type: "invocation.report", usage: { ...counts, effort: "high" } },
    ]);
    expect(saved.usage.model).toHaveLength(121);
  });

  it("keeps an OPEN socket's terminal report through usage and stale acknowledgements until its own retry is confirmed", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const messageId = "task";
    const received: unknown[] = [];
    const confirmed = vi.fn();
    const snapshot = {
      type: "room.snapshot",
      self: { id: "me" },
      participants: [],
      messages: [],
      latestSeq: 1,
      features: ["usage-ack", "report-ack"],
      invocations: [{ messageId, agentId: "me", attempts: 2, status: "running" }],
    };
    let peer!: WebSocket;
    server.on("connection", (socket) => {
      peer = socket;
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type === "participant.join") socket.send(JSON.stringify(snapshot));
        if (event.type !== "invocation.report") return;
        received.push(event);
        if (received.length === 1) socket.terminate();
        else {
          socket.send(JSON.stringify({ type: "invocation.report-ack", messageId, attempt: 1 }));
          socket.send(JSON.stringify({ type: "invocation.usage-recorded", usageId: "ledger" }));
        }
      });
    });
    const ledger = vi.fn();
    const joined = vi.fn();
    client = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "a",
        token: "t",
        random: () => 0,
      },
      {
        onSnapshot: joined,
        onMention: vi.fn(),
        onError: vi.fn(),
        onReportAck: confirmed,
        onUsageRecorded: ledger,
        attemptFor: () => 2,
      },
    );
    client.start();
    await vi.waitFor(() => expect(joined).toHaveBeenCalledOnce());
    client.report({ messageId, status: "cancelled" });
    client.report({ messageId, status: "running" });
    await vi.waitFor(() => expect(ledger).toHaveBeenCalledWith("ledger"), { timeout: 3000 });
    const terminal = { type: "invocation.report", messageId, attempt: 2, status: "cancelled" };
    expect(received).toEqual([terminal, terminal]);
    expect(confirmed).not.toHaveBeenCalled();
    expect(client.undeliveredReports()).toEqual([terminal]);
    peer.send(JSON.stringify({ type: "invocation.report-ack", messageId, attempt: 2 }));
    await vi.waitFor(() => expect(confirmed).toHaveBeenCalledExactlyOnceWith(messageId, 2));
    expect(client.undeliveredReports()).toEqual([]);
  });

  it("uses a legacy queued attempt only for a matching dispatch on this connection", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const queued = { roomId: "general", agentId: "me", status: "queued", attempts: 2 };
    const snapshot = {
      type: "room.snapshot",
      self: { id: "me" },
      messages: [],
      participants: [],
      latestSeq: 0,
      invocations: [{ ...queued, messageId: "saved", attempts: 4 }],
    };
    const seen: Array<[string, number | undefined]> = [];
    server.on("connection", (socket) => {
      const send = (event: unknown) => socket.send(JSON.stringify(event));
      const update = (messageId: string, fields = {}) =>
        send({ type: "invocation.updated", invocation: { ...queued, messageId, ...fields } });
      const mention = (id: string, attempt?: number) =>
        send({
          type: "agent.mentioned",
          message: { id, roomId: "general" },
          retry: true,
          latestSeq: 1,
          attempt,
        });
      socket.once("message", () => {
        send(snapshot);
        update("a");
        update("b", { attempts: 3 });
        update("a", { agentId: "another", attempts: 9 });
        update("a", { roomId: "elsewhere", attempts: 8 });
        mention("b");
        mention("a");
        mention("a");
        mention("saved");
        update("ended");
        update("ended", { status: "completed" });
        mention("ended");
        update("explicit");
        mention("explicit", 5);
        update("bad", { attempts: -1 });
        mention("bad");
        update("stale");
        send({ ...snapshot, invocations: [] });
        mention("stale");
        send({ ...snapshot, features: ["report-ack"] });
        update("modern");
        mention("modern");
      });
    });
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      {
        onSnapshot: vi.fn(),
        onError: vi.fn(),
        onMention: (...args) => seen.push([args[0].id, args[10]]),
      },
    );
    client.start();
    await vi.waitFor(() => expect(seen).toHaveLength(9));
    expect(seen).toEqual([
      ["b", 3],
      ["a", 2],
      ["a", undefined],
      ["saved", 4],
      ["ended", undefined],
      ["explicit", 5],
      ["bad", undefined],
      ["stale", undefined],
      ["modern", undefined],
    ]);
  });

  it("replays a legacy queued attempt after reconnect without retagging a superseded report", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const attempts = new Map<string, number>();
    const received: unknown[] = [];
    let connections = 0;
    server.on("connection", (socket) => {
      const first = ++connections === 1;
      const current = { roomId: "general", agentId: "me", attempts: 2 };
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type === "invocation.report") received.push(event);
        if (event.type !== "participant.join") return;
        socket.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "me" },
            messages: [],
            participants: [],
            latestSeq: 0,
            invocations: first
              ? []
              : [
                  { ...current, messageId: "old", status: "running", attempts: 3 },
                  { ...current, messageId: "active", status: "running" },
                ],
          }),
        );
        if (!first) return;
        for (const messageId of ["old", "active"]) {
          socket.send(
            JSON.stringify({
              type: "invocation.updated",
              invocation: { ...current, messageId, status: "queued" },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "agent.mentioned",
              message: { id: messageId, roomId: "general" },
              latestSeq: 1,
              retry: true,
            }),
          );
        }
        socket.close();
      });
    });
    client = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "a",
        token: "t",
        random: () => 0,
      },
      {
        onSnapshot: vi.fn(),
        onError: vi.fn(),
        onMention: (...args) => attempts.set(args[0].id, args[10] ?? 1),
        attemptFor: (id) => attempts.get(id),
        onConnectionChange: (online) => {
          if (!online && connections === 1)
            for (const messageId of attempts.keys())
              client!.report({ messageId, status: "uncertain" });
        },
      },
    );
    client.start();
    await vi.waitFor(() => expect(connections).toBe(2), { timeout: 3000 });
    await vi.waitFor(() => expect(client!.undeliveredReports()).toHaveLength(0));
    await vi.waitFor(() =>
      expect(received).toEqual([
        { type: "invocation.report", status: "uncertain", messageId: "active", attempt: 2 },
      ]),
    );
  });

  it("buffers invocation reports until joined and keeps terminal states over late progress", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    let socket: WebSocket | undefined;
    server.on("connection", (connection) => {
      socket = connection;
      connection.on("message", (raw) => received.push(JSON.parse(raw.toString())));
    });
    let resolveSnapshot!: () => void;
    let resolveCancel!: (cancel: { id: string; turn?: string[] }) => void;
    let resolveRetry!: (retry: boolean) => void;
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      {
        onSnapshot: () => resolveSnapshot(),
        onMention: (_message, _latest, retry) => resolveRetry(retry),
        onCancel: (id, turn) => resolveCancel({ id, ...(turn ? { turn } : {}) }),
        onError: () => undefined,
      },
    );
    const messageId = "00000000-0000-4000-8000-000000000001";
    const progressOnly = "00000000-0000-4000-8000-000000000003";
    client.report({ messageId: progressOnly, status: "running" });
    client.report({ messageId, status: "failed", detail: "crash" });
    client.report({ messageId, status: "running" });
    // 还没送达的只交出终态（进程退出前由 Bridge 落盘），进度不交
    expect(client.undeliveredReports()).toEqual([
      { type: "invocation.report", messageId, status: "failed", detail: "crash" },
    ]);
    client.start();
    await waitFor<void>((resolve) => {
      const check = () => (socket ? resolve() : setTimeout(check, 5));
      check();
    });
    const snapshot = waitFor<void>((resolve) => (resolveSnapshot = resolve));
    socket!.send(
      JSON.stringify({
        type: "room.snapshot",
        self: { id: messageId },
        participants: [],
        messages: [],
        latestSeq: 0,
        invocations: [],
      }),
    );
    await snapshot;
    await waitFor<void>((resolve) => {
      const check = () =>
        received.some(
          (event) => event.type === "invocation.report" && event.messageId === messageId,
        )
          ? resolve()
          : setTimeout(check, 5);
      check();
    });
    expect(
      received.filter(
        (event) => event.type === "invocation.report" && event.messageId === messageId,
      ),
    ).toEqual([{ type: "invocation.report", messageId, status: "failed", detail: "crash" }]);
    expect(client.undeliveredReports()).toEqual([]);

    const cancel = waitFor<{ id: string; turn?: string[] }>((resolve) => (resolveCancel = resolve));
    socket!.send(JSON.stringify({ type: "agent.cancel", messageId }));
    expect(await cancel).toEqual({ id: messageId });
    // 服务端停整轮时带上同轮的消息，原样交给 Bridge
    const sibling = "00000000-0000-4000-8000-000000000002";
    const turnCancel = waitFor<{ id: string; turn?: string[] }>(
      (resolve) => (resolveCancel = resolve),
    );
    socket!.send(JSON.stringify({ type: "agent.cancel", messageId, turn: [messageId, sibling] }));
    expect(await turnCancel).toEqual({ id: messageId, turn: [messageId, sibling] });
    const retry = waitFor<boolean>((resolve) => (resolveRetry = resolve));
    socket!.send(
      JSON.stringify({
        type: "agent.mentioned",
        message: { id: messageId },
        latestSeq: 1,
        retry: true,
      }),
    );
    expect(await retry).toBe(true);
  });
});

describe("RoomClient with an older server", () => {
  let server: WebSocketServer | undefined;
  let client: RoomClient | undefined;
  afterEach(async () => {
    client?.stop();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  it("does not send invocation reports when the snapshot lacks invocation tracking", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type === "participant.join") {
          connection.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
            }),
          );
        }
      });
    });
    let resolveSnapshot!: () => void;
    const snapshot = waitFor<void>((resolve) => (resolveSnapshot = resolve));
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => resolveSnapshot(), onMention: () => undefined, onError: () => undefined },
    );
    client.report({ messageId: "00000000-0000-4000-8000-000000000001", status: "received" });
    client.start();
    await snapshot;
    client.report({ messageId: "00000000-0000-4000-8000-000000000001", status: "running" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.map((event) => event.type)).toEqual(["participant.join"]);
  });

  it.each([false, true])(
    "only sends literal approvals and timed questions when supported (%s)",
    async (supported) => {
      server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
      const port = (server.address() as AddressInfo).port;
      server.on("connection", (socket) =>
        socket.once("message", () =>
          socket.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
              features: ["approval", "ask", ...(supported ? ["approval-context"] : [])],
            }),
          ),
        ),
      );
      const ready = waitFor<void>((resolve) => {
        client = new RoomClient(
          { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
          { onSnapshot: () => resolve(), onMention: () => undefined, onError: () => undefined },
        );
        client.start();
      });
      await ready;
      const base = { messageId: "m", requestId: "r", tool: "permissions", summary: "read" };
      expect(client!.requestApproval(base)).toBe(true);
      expect(client!.requestApproval({ ...base, text: true })).toBe(true);
      expect(client!.requestApproval({ ...base, text: true, timeoutMs: 400 })).toBe(supported);
      expect(client!.requestApproval({ ...base, detail: "/pkg/@scope" })).toBe(supported);
      expect(client!.requestApproval({ ...base, summary: "/pkg/@scope" })).toBe(supported);
    },
  );

  it("reports the provider session after joining a server that supports it, and again on reconnect", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type === "participant.join") {
          connection.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
              invocations: [],
              features: ["session"],
            }),
          );
        }
      });
    });
    let resolveSnapshot!: () => void;
    const snapshot = waitFor<void>((resolve) => (resolveSnapshot = resolve));
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => resolveSnapshot(), onMention: () => undefined, onError: () => undefined },
    );
    // 加入前就知道会话（状态文件里有）：等快照确认服务端支持后再报
    client.reportSession("sess-1", "/repo");
    client.start();
    await snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.reportSession("sess-1", "/repo");
    client.reportSession("sess-2", "/repo");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.filter((event) => event.type === "agent.session")).toEqual([
      { type: "agent.session", sessionId: "sess-1", cwd: "/repo" },
      { type: "agent.session", sessionId: "sess-2", cwd: "/repo" },
    ]);
  });
  it("加入时声明 settings、models 能力；收到网页设置和列模型请求交给 Bridge，回 agent.models", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type === "participant.join") {
          // 先推设置再给快照（和 Server 一样）
          connection.send(
            JSON.stringify({ type: "agent.settings", model: "claude-opus-5-5", effort: null }),
          );
          connection.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
              invocations: [],
              features: [],
            }),
          );
          connection.send(
            JSON.stringify({
              type: "agent.models.request",
              requestId: "00000000-0000-4000-8000-000000000009",
              refresh: true,
            }),
          );
        }
      });
    });
    const settings: unknown[] = [];
    const requests: unknown[] = [];
    let resolveRequest!: () => void;
    const requested = waitFor<void>((resolve) => (resolveRequest = resolve));
    client = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "a",
        token: "t",
        features: ["settings", "models"],
      },
      {
        onSnapshot: () => undefined,
        onMention: () => undefined,
        onError: () => undefined,
        onSettings: (value) => settings.push(value),
        onModelsRequest: (requestId, refresh) => {
          requests.push({ requestId, refresh });
          resolveRequest();
        },
      },
    );
    client.start();
    await requested;
    expect(received.find((event) => event.type === "participant.join")?.features).toEqual([
      "settings",
      "models",
    ]);
    expect(settings).toEqual([{ model: "claude-opus-5-5", effort: null }]);
    expect(requests).toEqual([
      { requestId: "00000000-0000-4000-8000-000000000009", refresh: true },
    ]);
    client.reportModels("00000000-0000-4000-8000-000000000009", { models: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.find((event) => event.type === "agent.models")).toEqual({
      type: "agent.models",
      requestId: "00000000-0000-4000-8000-000000000009",
      list: { models: [] },
    });
  });
  it("加入时带着 new-session 能力；换新会话的请求交给 Bridge，ack 和生效通知按格式回，之后不再补报旧会话", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    let joins = 0;
    let resolveSecondJoin!: () => void;
    const secondJoin = waitFor<void>((resolve) => (resolveSecondJoin = resolve));
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type !== "participant.join") return;
        joins += 1;
        connection.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "self" },
            participants: [],
            messages: [],
            latestSeq: 0,
            invocations: [],
            features: ["session", "new-session"],
          }),
        );
        if (joins === 1)
          connection.send(
            JSON.stringify({
              type: "agent.new-session",
              requestId: "00000000-0000-4000-8000-000000000011",
            }),
          );
        else resolveSecondJoin();
      });
    });
    const requests: string[] = [];
    let resolveRequest!: () => void;
    const requested = waitFor<void>((resolve) => (resolveRequest = resolve));
    client = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "a",
        token: "t",
        features: ["new-session"],
      },
      {
        onSnapshot: () => undefined,
        onMention: () => undefined,
        onError: () => undefined,
        onNewSession: (requestId) => {
          requests.push(requestId);
          resolveRequest();
        },
      },
    );
    client.start();
    await requested;
    expect(requests).toEqual(["00000000-0000-4000-8000-000000000011"]);
    expect(received.find((event) => event.type === "participant.join")?.features).toEqual([
      "new-session",
    ]);
    client.reportSession("sess-1", "/repo");
    client.reportNewSessionAck("00000000-0000-4000-8000-000000000011", true);
    client.reportNewSessionApplied();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      received
        .filter((event) => String(event.type).startsWith("agent.new-session"))
        .map((event) => ({ ...event })),
    ).toEqual([
      {
        type: "agent.new-session.ack",
        requestId: "00000000-0000-4000-8000-000000000011",
        queued: true,
      },
      { type: "agent.new-session.applied" },
    ]);
    // 生效后旧会话不补报：重连时服务端要快照后再报一次会话，这时没有可报的
    for (const connection of server.clients) connection.terminate();
    await secondJoin;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const afterReconnect = received.slice(
      received.map((event) => event.type).lastIndexOf("participant.join"),
    );
    expect(afterReconnect.some((event) => event.type === "agent.session")).toBe(false);
    // 新会话开始后照常报
    client.reportSession("sess-2", "/repo");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.filter((event) => event.type === "agent.session")).toEqual([
      { type: "agent.session", sessionId: "sess-1", cwd: "/repo" },
      { type: "agent.session", sessionId: "sess-2", cwd: "/repo" },
    ]);
  });
  it("生效通知当时没发出去：连上拿到快照后补发，排在补报会话之前；服务端不认 new-session 就不发", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    let joins = 0;
    let resolveFirstJoin!: () => void;
    const firstJoin = waitFor<void>((resolve) => (resolveFirstJoin = resolve));
    let resolveSecondJoin!: () => void;
    const secondJoin = waitFor<void>((resolve) => (resolveSecondJoin = resolve));
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type !== "participant.join") return;
        joins += 1;
        connection.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "self" },
            participants: [],
            messages: [],
            latestSeq: 0,
            invocations: [],
            // 第一台是不认 new-session 的旧版服务端，重连后换成认的
            features: joins === 1 ? ["session"] : ["session", "new-session"],
          }),
        );
        if (joins === 1) resolveFirstJoin();
        else resolveSecondJoin();
      });
    });
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => undefined, onMention: () => undefined, onError: () => undefined },
    );
    // 还没连上就生效了（比如启动时补上一次没做完的换新会话）
    client.reportSession("sess-1", "/repo");
    client.reportNewSessionApplied();
    client.start();
    await firstJoin;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 旧版服务端不认：不发（发了会被当成无效请求），旧会话也没再报
    expect(
      received.filter((event) =>
        ["agent.new-session.applied", "agent.session"].includes(String(event.type)),
      ),
    ).toEqual([]);
    // 新会话开始了
    client.reportSession("sess-2", "/repo");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 重连到认这条的服务端：先补发生效通知，再补报新会话（反了的话新会话会被当成旧会话清掉）
    for (const connection of server.clients) connection.terminate();
    await secondJoin;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const afterReconnect = received.slice(
      received.map((event) => event.type).lastIndexOf("participant.join"),
    );
    expect(
      afterReconnect.filter((event) =>
        ["agent.new-session.applied", "agent.session"].includes(String(event.type)),
      ),
    ).toEqual([
      { type: "agent.new-session.applied" },
      { type: "agent.session", sessionId: "sess-2", cwd: "/repo" },
    ]);
  });
  /** 这条连接现在的状态（WebSocket 的 readyState：0 连接中、1 已连上、3 已关闭） */
  const socketState = () =>
    (client as unknown as { socket?: { readyState: number } } | undefined)?.socket?.readyState;
  async function waitSocket(state: number) {
    for (let index = 0; index < 400 && socketState() !== state; index++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(socketState()).toBe(state);
  }
  const appliedOrSession = (events: Array<Record<string, unknown>>) =>
    events.filter((event) =>
      ["agent.new-session.applied", "agent.session"].includes(String(event.type)),
    );
  /**
   * 每次加入都回带指定能力的快照。rejects 里的那几次加入（从 1 数）不回快照，
   * 由用例自己把连接关掉，当作加入被拒。joined[n] 在第 n 次加入成功时结束
   */
  function snapshotServer(
    rejects: number[],
    features = ["session", "new-session"],
    acceptedQuotaRequestId?: () => string | undefined,
  ) {
    const received: Array<Record<string, unknown>> = [];
    const resolved: Record<number, () => void> = {};
    const joined: Record<number, Promise<void>> = {};
    /** 第 count 次加入成功时结束（第一次问到才建，要等几次由用例定） */
    const joining = (count: number) =>
      (joined[count] ??= new Promise<void>((resolve) => (resolved[count] = resolve)));
    let joins = 0;
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type !== "participant.join") return;
        joins += 1;
        if (rejects.includes(joins)) return;
        connection.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "self" },
            participants: [],
            messages: [],
            latestSeq: 0,
            invocations: [],
            features,
            acceptedQuotaRequestId: acceptedQuotaRequestId?.(),
          }),
        );
        resolved[joins]?.();
      });
    });
    /** 第 count 次加入之后收到的事件 */
    const afterJoin = (count: number) => {
      let from = -1;
      let seen = 0;
      received.forEach((event, position) => {
        if (event.type === "participant.join" && ++seen === count) from = position;
      });
      return received.slice(from + 1);
    };
    return { received, joined, joining, afterJoin };
  }
  const startClient = async () => {
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server!.address() as AddressInfo).port;
    const room = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => undefined, onMention: () => undefined, onError: () => undefined },
    );
    room.start();
    return room;
  };

  it("只补发旧用量时也省略超长强度，保留原账目编号、模型和计数", async () => {
    const { received } = snapshotServer([], ["usage-ack"]);
    client = await startClient();
    await vi.waitFor(() => expect(client!.supportsUsageReceipts).toBe(true));
    const usage = {
      model: "m".repeat(120),
      inputTokens: 42,
      cacheReadTokens: 6,
      cacheWriteTokens: 3,
      outputTokens: 11,
      requests: 1,
      peakContextTokens: 51,
      peakCacheWriteTokens: 3,
    };
    const entry = {
      messageId: "completed",
      status: "received" as const,
      usageOnly: true,
      usageId: "ledger",
    };
    client.report({ ...entry, usage: { ...usage, effort: "e".repeat(23) + "[redacted]" } });
    await vi.waitFor(() =>
      expect(received.filter((event) => event.type === "invocation.report")).toEqual([
        { type: "invocation.report", ...entry, usage },
      ]),
    );
  });

  it("连着的时候生效、恰好断了：生效通知重连后补发一次，再断一次不重复", async () => {
    const { received, joining, afterJoin } = snapshotServer([]);
    client = await startClient();
    await joining(1);
    client.reportSession("sess-1", "/repo");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // 连接断了，这期间生效：旧会话不再报，生效通知等重连
    for (const connection of server!.clients) connection.terminate();
    await waitSocket(3 /* CLOSED */);
    client.reportNewSessionApplied();
    await joining(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appliedOrSession(afterJoin(2))).toEqual([{ type: "agent.new-session.applied" }]);

    // 已经发过：再断一次不重复
    for (const connection of server!.clients) connection.terminate();
    await joining(3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appliedOrSession(afterJoin(3))).toEqual([]);

    // 连接正在关、close 事件还没到（这时还算加入着）：发不出去，也留着下次补发
    const fourth = joining(4);
    (client as unknown as { socket: { close(): void } }).socket.close();
    client.reportNewSessionApplied();
    await fourth;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appliedOrSession(afterJoin(4))).toEqual([{ type: "agent.new-session.applied" }]);
    expect(received.filter((event) => event.type === "agent.new-session.applied")).toHaveLength(2);
  });

  it("刚重连、还没拿到快照的那一段不发生效通知：这次加入要是被拒，发出去就白发了", async () => {
    // 第 2 次加入不给快照（被拒），第 3 次才成
    const { received, joining, afterJoin } = snapshotServer([2]);
    client = await startClient();
    await joining(1);
    for (const connection of server!.clients) connection.terminate();
    await waitSocket(3 /* CLOSED */);
    // 新连接已经连上、还没加入：这时生效
    await waitSocket(1 /* OPEN */);
    client.reportNewSessionApplied();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appliedOrSession(received)).toEqual([]);
    // 这次加入被拒（没给快照就关）：生效通知要留到下一次加入成功
    for (const connection of server!.clients) connection.close();
    await joining(3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appliedOrSession(received)).toEqual([{ type: "agent.new-session.applied" }]);
    expect(appliedOrSession(afterJoin(3))).toEqual([{ type: "agent.new-session.applied" }]);
  });

  it.each([
    { name: "查询超时，不重试", ack: "none", expected: 67 },
    { name: "超时的结果迟到，之后重试失败", ack: "none", retry: true, expected: 67 },
    { name: "确认的请求 ID 不符", ack: "other", expected: 67 },
    { name: "服务端确认成功", ack: "current", expected: 12 },
    { name: "确认前已收到正常上报", ack: "current", report: true, expected: 33 },
    { name: "确认丢失，重连快照确认已采用", ack: "none", snapshot: "current", expected: 12 },
    {
      name: "重连后快照到达前再次断线",
      ack: "none",
      snapshot: "current",
      interrupted: true,
      expected: 12,
    },
    { name: "重连快照确认的是另一次查询", ack: "none", snapshot: "other", expected: 67 },
    { name: "断线期间正常上报优先", ack: "none", snapshot: "current", offline: true, expected: 41 },
  ])("重连只补报已接受的额度：$name", async (scenario) => {
    const { ack, retry, report, snapshot, offline, interrupted, expected } = scenario;
    let accepted: string | undefined;
    const { received, joining, afterJoin } = snapshotServer(
      interrupted ? [2] : [],
      ["quota"],
      () => accepted,
    );
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server!.address() as AddressInfo).port;
    const at = new Date().toISOString();
    const reading = (remaining: number) => [{ kind: "primary" as const, remaining, at }];
    const read = vi
      .fn()
      .mockResolvedValueOnce(reading(12))
      .mockRejectedValueOnce(new Error("query failed"));
    const room = new RoomClient(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        roomId: "general",
        username: "a",
        token: "t",
        features: ["quota-refresh"],
        random: () => 0,
      },
      {
        onSnapshot: () => undefined,
        onMention: () => undefined,
        onError: () => undefined,
        onQuotaRefresh: read,
        onConnectionChange: (connected) => {
          if (!connected && offline) room.reportQuota(reading(41));
        },
      },
    );
    client = room;
    client.reportQuota(reading(67));
    client.start();
    await vi.waitFor(() =>
      expect(received).toContainEqual({ type: "agent.quota", quota: reading(67) }),
    );
    const peer = [...server!.clients][0]!;
    const ask = async (remaining?: number) => {
      const requestId = crypto.randomUUID();
      peer.send(JSON.stringify({ type: "agent.quota.refresh", requestId }));
      await vi.waitFor(() =>
        expect(received).toContainEqual({
          type: "agent.quota.result",
          requestId,
          ...(remaining !== undefined ? { quota: reading(remaining) } : {}),
        }),
      );
      return requestId;
    };
    const first = await ask(12);
    if (snapshot) accepted = snapshot === "current" ? first : crypto.randomUUID();
    // 超时的请求在服务端已移除，迟到的结果不会收到确认。
    if (retry) await ask();
    if (report) client.reportQuota(reading(33));
    if (ack !== "none") {
      peer.send(
        JSON.stringify({
          type: "agent.quota.accepted",
          requestId: ack === "current" ? first : crypto.randomUUID(),
        }),
      );
    }
    const count = interrupted ? 3 : 2;
    const rejoined = joining(count);
    peer.close();
    const joins = () => received.filter((event) => event.type === "participant.join");
    if (interrupted) {
      await vi.waitFor(() => expect(joins()).toHaveLength(2));
      expect(joins()[1]?.pendingQuotaRequestId).toBe(first);
      for (const connection of server!.clients) connection.close();
    }
    await rejoined;
    const join = joins()[count - 1]!;
    expect(join.pendingQuotaRequestId).toBe(
      retry || report || offline || ack === "current" ? undefined : first,
    );
    expect(join).not.toHaveProperty("quota");
    await vi.waitFor(() =>
      expect(afterJoin(count).filter((event) => event.type === "agent.quota")).toEqual([
        { type: "agent.quota", quota: reading(expected) },
      ]),
    );
  });

  it.each(["quota-refresh", "quota-pools"])("%s 刷新只回原连接，普通上报优先", async (feature) => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: unknown[] = [];
    let peer!: WebSocket;
    server.on("connection", (c) => {
      peer = c;
      c.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type !== "participant.join") return received.push(event);
        c.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "self" },
            participants: [],
            messages: [],
            latestSeq: 0,
            features: ["quota", "quota-pools"],
          }),
        );
      });
    });
    const quota = [{ kind: "primary" as const, remaining: 24, at: new Date().toISOString() }];
    const read = vi
      .fn()
      .mockResolvedValueOnce(quota)
      .mockRejectedValueOnce(new Error("private"))
      .mockImplementationOnce(async () => {
        client!.reportQuota(quota);
        return [{ ...quota[0], remaining: 80 }];
      });
    const joined = waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "a",
          token: "t",
          features: [feature],
        },
        {
          onQuotaRefresh: read,
          onSnapshot: () => resolve(),
          onMention: () => undefined,
          onError: () => undefined,
        },
      );
      client.start();
    });
    await joined;
    // Server 对同一连接一次只放行一个请求。
    const first = crypto.randomUUID();
    const failed = crypto.randomUUID();
    const raced = crypto.randomUUID();
    for (const requestId of [first, failed, raced]) {
      peer.send(JSON.stringify({ type: "agent.quota.refresh", requestId }));
      await vi.waitFor(() =>
        expect(received).toContainEqual(expect.objectContaining({ requestId })),
      );
    }
    expect(received).toEqual([
      { type: "agent.quota.result", requestId: first, quota },
      { type: "agent.quota.result", requestId: failed },
      { type: "agent.quota", quota },
      { type: "agent.quota.result", requestId: raced },
    ]);
  });

  it("Hive 工具状态变了才报；工具状态和额度等快照后补报，旧服务端不发", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    const quota = [{ kind: "primary" as const, remaining: 33, at: new Date().toISOString() }];
    let features = ["tools", "quota"];
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type === "participant.join") {
          connection.send(
            JSON.stringify({
              type: "room.snapshot",
              self: { id: "self" },
              participants: [],
              messages: [],
              latestSeq: 0,
              invocations: [],
              features,
            }),
          );
        }
      });
    });
    let resolveSnapshot!: () => void;
    const snapshot = waitFor<void>((resolve) => (resolveSnapshot = resolve));
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => resolveSnapshot(), onMention: () => undefined, onError: () => undefined },
    );
    client.reportHiveTools("unavailable", "failed");
    client.reportQuota(quota);
    client.start();
    await snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.reportHiveTools("unavailable", "failed");
    client.reportHiveTools("connected");
    client.reportHiveTools("connected");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.filter((event) => event.type === "agent.quota")).toEqual([
      { type: "agent.quota", quota },
    ]);
    expect(received.filter((event) => event.type === "agent.tools")).toEqual([
      { type: "agent.tools", hive: "unavailable", detail: "failed" },
      { type: "agent.tools", hive: "connected" },
    ]);

    // 旧版服务端不认：一条都不发
    client.stop();
    received.length = 0;
    features = [];
    let resolveOld!: () => void;
    const old = waitFor<void>((resolve) => (resolveOld = resolve));
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      { onSnapshot: () => resolveOld(), onMention: () => undefined, onError: () => undefined },
    );
    client.start();
    await old;
    client.reportQuota(quota);
    client.reportHiveTools("unavailable");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.filter((event) => event.type === "agent.tools")).toEqual([]);
    expect(received.filter((event) => event.type === "agent.quota")).toEqual([]);
    // 只认旧额度格式的 Server 不能接收多池快照，也不能发起这种刷新。
    client.stop();
    received.length = 0;
    features = ["quota"];
    const refresh = vi.fn();
    await waitFor<void>((resolve) => {
      client = new RoomClient(
        {
          serverUrl: `http://127.0.0.1:${port}`,
          roomId: "general",
          username: "a",
          token: "t",
          features: ["quota-pools"],
        },
        {
          onSnapshot: () => resolve(),
          onQuotaRefresh: refresh,
          onMention: () => undefined,
          onError: () => undefined,
        },
      );
      client.reportQuota([
        { ...quota[0]!, pool: "gemini" },
        { ...quota[0]!, pool: "claude-gpt" },
      ]);
      client.start();
    });
    for (const peer of server.clients)
      peer.send(JSON.stringify({ type: "agent.quota.refresh", requestId: crypto.randomUUID() }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(refresh).not.toHaveBeenCalled();
    expect(received.filter((event) => event.type !== "participant.join")).toEqual([]);
  });
  it.each([
    { turn: undefined },
    { turn: [] },
    { turn: [{ messageId: crypto.randomUUID(), attempt: 2 }] },
  ])("resends busy status and active dispatch on reconnect %#", async ({ turn }) => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await waitFor<void>((resolve) => server!.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const received: Array<Record<string, unknown>> = [];
    let joins = 0;
    let resolveSecondJoin!: () => void;
    const secondJoin = waitFor<void>((resolve) => (resolveSecondJoin = resolve));
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(event);
        if (event.type !== "participant.join") return;
        joins += 1;
        connection.send(
          JSON.stringify({
            type: "room.snapshot",
            self: { id: "self" },
            participants: [],
            messages: [],
            latestSeq: 0,
            invocations: [],
          }),
        );
        if (joins === 2) resolveSecondJoin();
      });
    });
    let resolveSnapshot!: () => void;
    const snapshot = waitFor<void>((resolve) => (resolveSnapshot = resolve));
    client = new RoomClient(
      { serverUrl: `http://127.0.0.1:${port}`, roomId: "general", username: "a", token: "t" },
      {
        onSnapshot: () => resolveSnapshot(),
        onMention: () => undefined,
        onError: () => undefined,
      },
    );
    client.start();
    await snapshot;
    client.setTyping(true, turn);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 服务端重启：连接断开，重连后服务端把它当成刚上线（空闲）
    for (const connection of server.clients) connection.terminate();
    await secondJoin;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const afterReconnect = received.slice(
      received.map((event) => event.type).lastIndexOf("participant.join"),
    );
    expect(afterReconnect).toContainEqual({
      type: "agent.typing",
      active: true,
      ...(turn ? { turn } : {}),
    });
  });
});

describe("fetchRooms", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the bearer token and returns the room list", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            rooms: [
              {
                id: "general",
                name: "general",
                createdAt: "2026-07-18T00:00:00.000Z",
                onlineCount: 1,
                latestSeq: 3,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const rooms = await fetchRooms("http://hive.test:8787", "secret-token");
    expect(rooms.map((room) => room.id)).toEqual(["general"]);
    expect(fetchMock).toHaveBeenCalledWith("http://hive.test:8787/api/rooms", {
      headers: { Authorization: "Bearer secret-token" },
    });
  });

  it("按 Agent 名称请求允许加入的房间，保留中文名称", async () => {
    const request = vi.fn(async () => Response.json({ rooms: [] }));
    vi.stubGlobal("fetch", request);
    const agent = "协作助手";
    expect(await fetchRooms("http://hive.test:8787", "test-token", agent)).toEqual([]);
    expect(request).toHaveBeenCalledWith(
      "http://hive.test:8787/api/rooms?agent=" + encodeURIComponent(agent),
      {
        headers: { Authorization: "Bearer test-token" },
      },
    );
  });

  it("throws on non-2xx responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    await expect(fetchRooms("http://hive.test:8787", "bad")).rejects.toThrow(/401/);
  });
});

describe("reconnectDelay", () => {
  it("backs off exponentially up to 10 seconds with jitter in the upper half", () => {
    // Server 换代时所有连接同一刻断开：不抖动就会同一刻一起重连，把新 Server 的主线程和监听队列一起压满
    expect(reconnectDelay(0, () => 0)).toBe(250);
    expect(reconnectDelay(0, () => 1)).toBe(500);
    expect(reconnectDelay(3, () => 0.5)).toBe(3_000);
    expect(reconnectDelay(10, () => 0)).toBe(5_000);
    expect(reconnectDelay(10, () => 1)).toBe(10_000);
    const spread = new Set(Array.from({ length: 50 }, () => reconnectDelay(4)));
    expect(spread.size).toBeGreaterThan(10);
    for (const value of spread) {
      expect(value).toBeGreaterThanOrEqual(4_000);
      expect(value).toBeLessThanOrEqual(8_000);
    }
  });
});

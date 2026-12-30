import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ServerEvent } from "@superhive/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { buildApp } from "./app.js";
import { guestFetch, GuestRoomsStore } from "./guest-rooms.js";
import {
  GuestPostError,
  postAsGuest,
  remoteText,
  type GuestSocketFactory,
} from "./guest-room-post.js";
import type { RemoteFetch } from "./remote-join-core.js";
import { Peer } from "./test-peer.js";

/**
 * hive_room_post 发到房主以访客身份加入的别的 Hive 上的房间：本机 Hive（A）用房主在那边的访客身份连上对方（B）发言。
 * 两台 Hive 都是真的；都在这台电脑上，所以 A 发出去的请求带转发头，B 按「别的电脑来的」对待（不然回环地址就是房主）
 */
describe("hive_room_post 发到别的 Hive 上的房间", () => {
  let dir: string;
  const closers: Array<() => Promise<void> | void> = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-guest-post-"));
  });
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });

  const FORWARDED = { "x-forwarded-for": "10.0.0.5" };
  const fromAnotherComputer: RemoteFetch = (url, init = {}) =>
    guestFetch(url, { ...init, headers: { ...init.headers, ...FORWARDED } });
  const socketFromAnotherComputer: GuestSocketFactory = (url) =>
    new WebSocket(url, { headers: FORWARDED, handshakeTimeout: 5_000 });

  async function listen(app: Awaited<ReturnType<typeof buildApp>>) {
    await app.listen({ host: "127.0.0.1", port: 0 });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await app.close();
    };
    closers.push(close);
    return { port: (app.server.address() as AddressInfo).port, close };
  }

  async function peer(
    port: number,
    username: string,
    type: "human" | "agent",
    room: string,
    token: string,
  ) {
    const connected = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    closers.push(() => connected.socket.close());
    connected.send({
      type: "participant.join",
      username,
      participantType: type,
      roomId: room,
      token,
    });
    await connected.next((event) => event.type === "room.snapshot");
    return connected;
  }

  async function mcp(port: number, token: string, room: string, agent: string) {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Hive-Room": room,
          "X-Hive-Agent-Name": agent,
        },
      },
    });
    const client = new Client({ name: "hive-guest-post-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    closers.push(() => client.close());
    return client;
  }

  type ToolResult = {
    isError?: boolean;
    structuredContent?: Record<string, any>;
    content: Array<{ text: string }>;
  };
  const post = async (client: Client, args: Record<string, unknown>) =>
    (await client.callTool({ name: "hive_room_post", arguments: args })) as ToolResult;

  /**
   * B：别人的 Hive，有个 design 房间，worker 在里面；A：本机，房主 Alice 在 general 里让 helper 干活，
   * 房主已经用 B 的邀请（allowAgents 决定访客 @ Agent 要不要批准）以 rd 的名字加入了 B 的 design
   */
  async function setup(
    options: {
      allowAgents?: boolean;
      socket?: GuestSocketFactory;
      postTimeoutMs?: number;
      platform?: NodeJS.Platform;
      logs?: string[];
    } = {},
  ) {
    const remote = await buildApp({
      databasePath: ":memory:",
      token: "b-token",
      staticDir: "/definitely-not-present",
    });
    const b = await listen(remote);
    const bOrigin = `http://127.0.0.1:${b.port}`;
    const bApi = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`${bOrigin}${url}`, {
        method,
        headers: {
          Authorization: "Bearer b-token",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    await bApi("POST", "/api/rooms", { id: "design", name: "设计评审" });
    const invite = await bApi("POST", "/api/rooms/design/invites", {
      expiresInMinutes: 60,
      allowAgents: options.allowAgents ?? true,
    });
    const worker = await peer(b.port, "worker", "agent", "design", "b-token");

    const local = await buildApp({
      databasePath: ":memory:",
      token: "a-token",
      staticDir: "/definitely-not-present",
      guestRoomsFile: path.join(dir, "guest-rooms.json"),
      guestRoomsFetch: fromAnotherComputer,
      guestRoomsSocket: options.socket ?? socketFromAnotherComputer,
      ...(options.postTimeoutMs ? { guestRoomsPostTimeoutMs: options.postTimeoutMs } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.logs
        ? {
            logger: {
              level: "info",
              stream: { write: (line: string) => void options.logs!.push(line) },
            },
          }
        : {}),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
    });
    const a = await listen(local);
    const localSecret = (local as unknown as { localSecret: string }).localSecret;
    const session = (
      await local.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      ownerToken?: string;
    };
    const joined = await local.inject({
      method: "POST",
      url: "/api/local/guest-rooms/join",
      headers: { "x-hive-owner": session.ownerToken ?? "" },
      payload: { url: `${bOrigin}/#design?invite=${invite.body.token as string}`, username: "rd" },
    });
    expect(joined.json().result).toMatchObject({ status: "joined" });

    // A 上房主 @helper 开工：之后 helper 的工具调用都在房主本人发起的任务里
    const alice = await peer(a.port, "Alice", "human", "general", "a-token");
    const helper = await peer(a.port, "helper", "agent", "general", "a-token");
    alice.send({
      type: "message.send",
      clientMessageId: "root",
      content: "@helper 去 B 那边叫 worker 干活",
    });
    const mentioned = (await helper.next((event) => event.type === "agent.mentioned")) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;
    helper.send({ type: "invocation.report", messageId: mentioned.message.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    const client = await mcp(a.port, "a-token", "general", "helper");
    const host = `127.0.0.1:${b.port}`;
    return { b, bOrigin, bApi, host, worker, client, local, a, remote };
  }

  it("用房主在那边的访客身份发出，正文前写明谁从哪替谁转来；那边的 Agent 被叫醒，回给 Agent 的是那边的序号和地址", async () => {
    const { client, worker, host, bOrigin } = await setup();
    const sent = await post(client, {
      room: `${host}#设计评审`,
      content: "@worker 把首页的截图换成深色的",
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toMatchObject({
      sent: true,
      hive: host,
      origin: bOrigin,
      room: "design",
      roomName: "设计评审",
      seq: expect.any(Number),
      url: `${bOrigin}/#design`,
    });
    expect(sent.structuredContent!.approvalRequired).toBeUndefined();
    const woken = (await worker.next((event) => event.type === "agent.mentioned")) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;
    // 对方看到的发送者是房主的访客身份
    expect(woken.message.senderName).toBe("rd");
    expect(woken.message.senderType).toBe("human");
    expect(woken.message.seq).toBe(sent.structuredContent!.seq);
    expect(woken.message.content).toMatch(
      /^由 helper 从 .+#general 代 Alice 转来：\n\n@worker 把首页的截图换成深色的$/,
    );
  });

  it("那边要批准访客 @ Agent：照样发出，告诉 Agent 要等那边房主批准，那边的 Agent 先不动", async () => {
    const { client, worker, host } = await setup({ allowAgents: false });
    const sent = await post(client, { room: `${host}#design`, content: "@worker 看一下" });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toMatchObject({ approvalRequired: true });
    expect(sent.structuredContent!.note).toContain("批准");
    await expect(worker.next((event) => event.type === "agent.mentioned", 300)).rejects.toThrow(
      /Timed out/,
    );
  });

  it("那边收到的是访客发的，不算那边房主本人发起：那边的 Agent 不能再转（只转一跳）", async () => {
    const { client, worker, host, b } = await setup();
    await post(client, { room: `${host}#design`, content: "@worker 接着转给别的房间" });
    const woken = (await worker.next((event) => event.type === "agent.mentioned")) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;
    worker.send({ type: "invocation.report", messageId: woken.message.id, status: "running" });
    const workerTools = await mcp(b.port, "b-token", "design", "worker");
    const bounce = await post(workerTools, { room: "general", content: "@someone 再转一次" });
    expect(bounce.isError).toBe(true);
    expect(bounce.content[0]!.text).toMatch(/房主本人/);
  });

  it("找不到时报错并列出候选：那台 Hive 上的房间；完全找不到时本机和别的 Hive 上的一起列", async () => {
    const { client, host } = await setup();
    const missing = await post(client, { room: `${host}#nope`, content: "@worker x" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain(`房主在 ${host} 上能进的房间里没有`);
    expect(missing.content[0]!.text).toContain("design（设计评审）");

    const nowhere = await post(client, { room: "完全没有", content: "@worker x" });
    expect(nowhere.isError).toBe(true);
    expect(nowhere.content[0]!.text).toContain("别的 Hive 上房主加入的房间");
    expect(nowhere.content[0]!.text).toContain(`${host}#design（设计评审）`);
  });

  it("那边没有在线的被 @ 的 Agent：不发，列出那边在线的 Agent", async () => {
    const { client, host, worker } = await setup();
    const absent = await post(client, { room: `${host}#design`, content: "@ghost 干活" });
    expect(absent.isError).toBe(true);
    expect(absent.content[0]!.text).toContain("没有在线的 ghost");
    expect(absent.content[0]!.text).toContain("worker");
    await expect(worker.next((event) => event.type === "message.created", 300)).rejects.toThrow(
      /Timed out/,
    );
  });

  it("那边不认这个身份了（被移出）：带回那边的原话，侧栏标成身份已失效", async () => {
    const { client, host, bApi, bOrigin } = await setup();
    // 房主在 B 上的访客身份：令牌只在本机 Hive 的文件里，拿它问 B 自己是谁，再让 B 的房主移出
    const token = new GuestRoomsStore(path.join(dir, "guest-rooms.json")).get(bOrigin)?.token;
    const me = await fetch(`${bOrigin}/api/access`, {
      headers: { Authorization: `Bearer ${token}`, ...FORWARDED },
    });
    const id = ((await me.json()) as { rooms: Array<{ sessionId: string }> }).rooms[0]!.sessionId;
    expect((await bApi("DELETE", `/api/guests/${id}`)).status).toBe(200);
    const ended = await post(client, { room: `${host}#design`, content: "@worker x" });
    expect(ended.isError).toBe(true);
    expect(ended.content[0]!.text).toContain("访客身份已经不能用了，这条没有发出去");
    // 对方的原话照样带回来
    expect(ended.content[0]!.text).toMatch(/对方的原话：「.*移出.*」$/);
    const store = new GuestRoomsStore(path.join(dir, "guest-rooms.json"));
    expect(store.list()[0]?.status).toBe("ended");
  });

  it("那边拒绝（房间归档了）：把那边的原话带回来，不静默失败", async () => {
    const { client, host, bApi } = await setup();
    expect((await bApi("PATCH", "/api/rooms/design", { archived: true })).status).toBe(200);
    const refused = await post(client, { room: `${host}#design`, content: "@worker x" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain(`${host} 拒绝了这条消息，没有发出去`);
    expect(refused.content[0]!.text).toMatch(/对方的原话：「.*归档.*」$/);
  });

  it("连不上：说清可能是没开、不在一个网络或本地网络权限，这条没发出去", async () => {
    const { client, host, b } = await setup({ platform: "darwin" });
    await b.close();
    const unreachable = await post(client, { room: `${host}#design`, content: "@worker x" });
    expect(unreachable.isError).toBe(true);
    expect(unreachable.content[0]!.text).toContain(`连不上 ${host}`);
    expect(unreachable.content[0]!.text).toContain("本地网络");
    expect(unreachable.content[0]!.text).toContain("没有发出去");
  });

  it("连不上、本机不是 Mac：不提 Mac 的本地网络权限（Windows、Linux 上没有这回事）", async () => {
    const { client, host, b } = await setup({ platform: "win32" });
    await b.close();
    const unreachable = await post(client, { room: `${host}#design`, content: "@worker x" });
    expect(unreachable.isError).toBe(true);
    expect(unreachable.content[0]!.text).toContain(`连不上 ${host}`);
    expect(unreachable.content[0]!.text).not.toMatch(/Mac|本地网络/);
    expect(unreachable.content[0]!.text).toContain("没有发出去");
  });

  it("对方迟迟不确认：报错里写明这次用的 clientMessageId（Agent 没传时是工具替它生成的），拿它重试那边不会多一条", async () => {
    // 对方其实收到了，只是确认在路上丢了
    let dropConfirm = true;
    const socket: GuestSocketFactory = (url) => {
      const ws = socketFromAnotherComputer(url);
      const emit = ws.emit.bind(ws);
      ws.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (dropConfirm && event === "message") {
          const data = JSON.parse(String(args[0])) as { type?: string };
          if (data.type === "message.created") return true;
        }
        return emit(event, ...args);
      }) as typeof ws.emit;
      return ws;
    };
    const { client, host, worker } = await setup({ socket, postTimeoutMs: 1_500 });
    const timedOut = await post(client, { room: `${host}#design`, content: "@worker 看一下" });
    expect(timedOut.isError).toBe(true);
    const id = /clientMessageId 填成 (\S+?)，/.exec(timedOut.content[0]!.text)?.[1];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const first = (await worker.next((event) => event.type === "agent.mentioned")) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;

    dropConfirm = false;
    const retried = await post(client, {
      room: `${host}#design`,
      content: "@worker 看一下",
      clientMessageId: id,
    });
    expect(retried.isError).toBeFalsy();
    expect(retried.structuredContent).toMatchObject({ seq: first.message.seq });
    await expect(worker.next((event) => event.type === "agent.mentioned", 300)).rejects.toThrow(
      /Timed out/,
    );
  });

  it("本机留一行记录：哪个 Agent、哪个任务、对方地址和房间、对方回的消息 ID；不记凭证和正文", async () => {
    const logs: string[] = [];
    const { client, host, bOrigin } = await setup({ logs });
    const sent = await post(client, { room: `${host}#design`, content: "@worker 机密的正文" });
    expect(sent.isError).toBeFalsy();
    const line = logs
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .find((entry) => String(entry.msg).startsWith("hive_room_post: posted"));
    expect(line).toMatchObject({
      agent: "helper",
      roomId: "general",
      requester: "Alice",
      invocationId: expect.any(String),
      origin: bOrigin,
      remoteRoomId: "design",
      remoteMessageId: sent.structuredContent!.messageId,
      remoteSeq: sent.structuredContent!.seq,
    });
    const all = logs.join("\n");
    expect(all).not.toContain("hvs_");
    expect(all).not.toContain("机密的正文");

    const failed = await post(client, { room: `${host}#design`, content: "@ghost x" });
    expect(failed.isError).toBe(true);
    expect(
      logs.some((entry) => {
        const parsed = JSON.parse(entry) as Record<string, unknown>;
        return (
          String(parsed.msg).startsWith("hive_room_post: posting to another Hive failed") &&
          parsed.code === "AGENTS_ABSENT" &&
          parsed.origin === bOrigin
        );
      }),
    ).toBe(true);
  });

  it("只记下了房间、没有身份（对方是老版本）：说清要先在对方页面上加入", async () => {
    const { client, local } = await setup();
    // 本机 Hive 记下一台只有房间、没有令牌的（网页版加入老版本对方时就是这样）
    const response = await local.inject({
      method: "GET",
      url: "/api/local/session",
      headers: { "x-hive-owner": (local as unknown as { localSecret: string }).localSecret },
    });
    const owner = { "x-hive-owner": (response.json() as { ownerToken?: string }).ownerToken ?? "" };
    const legacy = await buildApp({
      databasePath: ":memory:",
      token: "c-token",
      staticDir: "/definitely-not-present",
    });
    const c = await listen(legacy);
    const cOrigin = `http://127.0.0.1:${c.port}`;
    const created = await fetch(`${cOrigin}/api/rooms/general/invites`, {
      method: "POST",
      headers: { Authorization: "Bearer c-token", "Content-Type": "application/json" },
      body: JSON.stringify({ expiresInMinutes: 60 }),
    });
    const token = ((await created.json()) as { token: string }).token;
    const remembered = await local.inject({
      method: "POST",
      url: "/api/local/guest-rooms/remember",
      headers: owner,
      payload: { url: `${cOrigin}/#general?invite=${token}` },
    });
    expect(remembered.statusCode).toBe(200);
    const sent = await post(client, { room: `127.0.0.1:${c.port}#general`, content: "@worker x" });
    expect(sent.isError).toBe(true);
    expect(sent.content[0]!.text).toContain("没有能用的访客身份");
  });

  it("不在房主本人发起的任务里：和本机一样不能转", async () => {
    const { host, a } = await setup();
    const idle = await peer(a.port, "idler", "agent", "general", "a-token");
    void idle;
    const tools = await mcp(a.port, "a-token", "general", "idler");
    const refused = await post(tools, { room: `${host}#design`, content: "@worker x" });
    expect(refused.isError).toBe(true);
  });
});

describe("对方的原话", () => {
  it("只要字符串，去掉控制字符、限长", () => {
    expect(remoteText(42)).toBe("");
    expect(remoteText("房间\u0000已\n归档")).toBe("房间 已 归档");
    expect(remoteText("x".repeat(600))).toHaveLength(500);
  });
});

describe("postAsGuest：对方不是 Hive、不回话", () => {
  const base = {
    token: "hvs_abcdefghijkl",
    username: "rd",
    roomId: "design",
    content: "@worker x",
    clientMessageId: "c1",
    mentions: ["worker"],
  };
  const failure = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof GuestPostError) return error.failure;
      throw error;
    }
    throw new Error("expected failure");
  };

  it("/ws 不是 WebSocket（回 404、跳转）：当成不像 Hive，不跟着跳", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(302, { Location: "http://127.0.0.1:1/ws" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await failure(postAsGuest({ ...base, origin: `http://127.0.0.1:${port}` }))).toEqual({
        code: "NOT_A_HIVE",
        status: 302,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("连上了但一直不回：到点算超时（不知道发没发出去），不一直挂着", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(
        await failure(postAsGuest({ ...base, origin: `http://127.0.0.1:${port}`, timeoutMs: 300 })),
      ).toEqual({ code: "TIMEOUT" });
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("对方发来乱七八糟的东西：不认的事件、不是 JSON 的都跳过，只认带这条 clientMessageId 的确认", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.on("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    server.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as { type: string };
        if (event.type === "participant.join") {
          socket.send("不是 JSON");
          socket.send(JSON.stringify({ type: "whatever", message: "x" }));
          socket.send(
            JSON.stringify({
              type: "room.snapshot",
              participants: [{ username: "worker", type: "agent", status: "online" }],
            }),
          );
        }
        if (event.type === "message.send") {
          // 别人发的、别的房间的都不算
          socket.send(
            JSON.stringify({
              type: "message.created",
              message: { id: "other", seq: 1, roomId: "design", clientMessageId: "someone-else" },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "message.created",
              message: { id: "m2", seq: 2, roomId: "design", clientMessageId: "c1" },
            }),
          );
          socket.send(
            JSON.stringify({
              type: "invocation.updated",
              invocation: { messageId: "m2", agentName: "worker", status: "queued" },
            }),
          );
        }
      });
    });
    try {
      expect(await postAsGuest({ ...base, origin: `http://127.0.0.1:${port}` })).toEqual({
        seq: 2,
        messageId: "m2",
        approval: false,
      });
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

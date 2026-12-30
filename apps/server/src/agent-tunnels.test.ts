import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentTunnel, ServerEvent } from "@superhive/protocol";
import {
  CLOSE,
  TUNNEL_PATH,
  TUNNEL_PROTOCOL,
  TunnelMux,
  dialerMessageSchema,
  formatConnectionString,
  hashHiveKey,
  parseControl,
  type DialerMessage,
  type ListenerMessage,
} from "./agent-tunnel.js";
import { buildApp } from "./app.js";

type Cert = { cert: string; key: string; fingerprint: string };
let generate: (options: { commonName: string }) => Cert;

beforeAll(async () => {
  // 证书生成在 superhive 包里（远端用），Server 自己不需要；测试直接借来用
  const file = path.resolve(
    import.meta.dirname,
    "../../../packages/superhive/src/self-signed-cert.ts",
  );
  const module = (await import(pathToFileURL(file).href)) as {
    generateSelfSignedCert: typeof generate;
  };
  generate = module.generateSelfSignedCert;
});

/** 假的远端（hive join --listen）：配对、认密钥、记下 Hive 发来的控制消息，能经隧道开流请求 Hive */
class FakeListener {
  readonly hellos: Extract<DialerMessage, { type: "hello" }>[] = [];
  readonly controls: DialerMessage[] = [];
  code: string | undefined = "pair-code-0123456789";
  keyHash: string | undefined;
  socket: WebSocket | undefined;
  mux: TunnelMux | undefined;
  connections = 0;
  /** 测试用：先把 hello 扣住，等 releaseHello() 再回 welcome */
  holdHello = false;
  pendingHello:
    { socket: WebSocket; message: Extract<DialerMessage, { type: "hello" }> } | undefined;
  private waiters = new Set<() => void>();

  private constructor(
    readonly server: Server,
    readonly wss: WebSocketServer,
    readonly cert: Cert,
  ) {
    wss.on("connection", (socket) => {
      this.connections += 1;
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          if (socket === this.socket) this.mux?.receive(data as Buffer);
          return;
        }
        const message = parseControl(dialerMessageSchema, data.toString());
        if (!message) return socket.close(CLOSE.protocol);
        if (message.type === "hello") this.hello(socket, message);
        else this.controls.push(message);
        this.notify();
      });
      socket.on("close", () => {
        if (socket === this.socket) {
          this.mux?.close();
          this.socket = undefined;
          this.mux = undefined;
        }
        this.notify();
      });
    });
  }

  static async start(cert = generate({ commonName: "fake" })): Promise<FakeListener> {
    const server = createServer({ cert: cert.cert, key: cert.key });
    const wss = new WebSocketServer({ server, path: TUNNEL_PATH });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return new FakeListener(server, wss, cert);
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  connection(options: { code?: string; fingerprint?: string; name?: string } = {}): string {
    return formatConnectionString({
      host: "127.0.0.1",
      port: this.port,
      fingerprint: options.fingerprint ?? this.cert.fingerprint,
      code: options.code ?? this.code ?? "missing-code-000000",
      name: options.name ?? "cloud-claude",
      provider: "claude",
    });
  }

  private hello(socket: WebSocket, message: Extract<DialerMessage, { type: "hello" }>) {
    if (this.holdHello) {
      this.pendingHello = { socket, message };
      return;
    }
    this.hellos.push(message);
    const reject = (reason: string) => {
      this.send(socket, { type: "error", code: "unauthorized", message: reason });
      socket.close(CLOSE.unauthorized, "unauthorized");
    };
    let paired = false;
    if (message.pair !== undefined) {
      if (message.pair !== this.code) return reject("配对码不对或已经用过了");
      this.code = undefined;
      this.keyHash = hashHiveKey(message.key);
      paired = true;
    } else if (this.keyHash !== hashHiveKey(message.key)) {
      return reject("不认识这个 Hive");
    }
    if (this.socket && this.socket !== socket) this.socket.close(CLOSE.replaced, "replaced");
    this.socket = socket;
    this.mux = new TunnelMux({
      opener: true,
      send: (frame, done) => socket.send(frame, { binary: true }, done),
    });
    this.send(socket, {
      type: "welcome",
      protocol: TUNNEL_PROTOCOL,
      agent: {
        name: "cloud-claude",
        provider: "claude",
        access: "workspace",
        model: "opus",
        version: "9.9.9",
        host: "cloud-box",
      },
      paired,
      bridge: { state: "waiting" },
    });
  }

  releaseHello(): void {
    this.holdHello = false;
    const pending = this.pendingHello;
    this.pendingHello = undefined;
    if (pending) this.hello(pending.socket, pending.message);
  }

  send(socket: WebSocket, message: ListenerMessage) {
    socket.send(JSON.stringify(message));
  }

  private notify() {
    for (const waiter of this.waiters) waiter();
  }

  async until<T>(check: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
    const found = check();
    if (found) return found;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("timed out"));
      }, timeoutMs);
      const waiter = () => {
        const value = check();
        if (!value) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(value);
      };
      this.waiters.add(waiter);
    });
  }

  lastGrant(): Extract<DialerMessage, { type: "grant" }> | undefined {
    for (let index = this.controls.length - 1; index >= 0; index -= 1) {
      const item = this.controls[index]!;
      if (item.type === "grant") return item;
    }
    return undefined;
  }

  /** 经隧道发一个 HTTP 请求给 Hive（远端回环端口上的 Bridge 就是这样） */
  request(
    method: string,
    url: string,
    options: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: unknown }> {
    const mux = this.mux;
    if (!mux) throw new Error("not connected");
    return new Promise((resolve, reject) => {
      const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const request = httpRequest(
        {
          method,
          path: url,
          headers: {
            host: "127.0.0.1:41000",
            ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
            ...(payload ? { "content-type": "application/json" } : {}),
          },
          createConnection: () => mux.open() as never,
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            let body: unknown = text;
            try {
              body = JSON.parse(text);
            } catch {
              // 不是 JSON
            }
            resolve({ status: response.statusCode ?? 0, body });
          });
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
  }

  async websocket(): Promise<{ socket: WebSocket; events: ServerEvent[] }> {
    const mux = this.mux;
    if (!mux) throw new Error("not connected");
    const socket = new WebSocket("ws://127.0.0.1:41000/ws", {
      createConnection: () => mux.open() as never,
    });
    const events: ServerEvent[] = [];
    socket.on("message", (data) => events.push(JSON.parse(data.toString()) as ServerEvent));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return { socket, events };
  }

  async close() {
    for (const client of this.wss.clients) client.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
    await new Promise((resolve) => this.server.close(resolve));
  }
}

async function eventually<T>(check: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("agent tunnels", () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    cleanup.length = 0;
  });

  async function setup(directory?: string) {
    const dir = directory ?? mkdtempSync(path.join(tmpdir(), "hive-tunnel-test-"));
    if (!directory) cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const app = await buildApp({
      databasePath: path.join(dir, "hive.sqlite"),
      imKeyPath: path.join(dir, "im.key"),
      token: "join-token",
      staticDir: "/definitely-not-present",
      // 本机 Agent 开着才发得出房主凭证（/api/local/session）；这里不真的拉起进程
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
      agentTunnels: {
        retry: { minMs: 20, maxMs: 80 },
        pairTimeoutMs: 2_000,
        helloTimeoutMs: 2_000,
      },
    });
    await app.ready();
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await app.close();
    };
    cleanup.push(close);
    const admin = { authorization: "Bearer join-token" };
    for (const id of ["general", "other"]) {
      const created = await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: admin,
        payload: { id, createdBy: "rd" },
      });
      // 重启那条用例里第二次建：房间已经在了
      expect([200, 201, 409], created.body).toContain(created.statusCode);
    }
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      ownerToken?: string;
    };
    const owner = { "x-hive-owner": session.ownerToken ?? "" };
    const tunnels = async () =>
      (
        (
          await app.inject({ method: "GET", url: "/api/local/agent-tunnels", headers: owner })
        ).json() as { tunnels: AgentTunnel[] }
      ).tunnels;
    return { app, dir, owner, admin, tunnels, close };
  }

  async function startListener(cert?: Cert) {
    const listener = await FakeListener.start(cert);
    cleanup.push(() => listener.close());
    return listener;
  }

  it("pairs, hands the agent a room-scoped token and only lets agent routes through", async () => {
    const { app, owner, tunnels } = await setup();
    const listener = await startListener();

    expect((await app.inject({ method: "GET", url: "/api/local/agent-tunnels" })).statusCode).toBe(
      401,
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: owner,
      payload: { connection: listener.connection(), roomId: "general" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const tunnel = (created.json() as { tunnel: AgentTunnel }).tunnel;
    expect(tunnel).toMatchObject({
      address: `127.0.0.1:${listener.port}`,
      name: "cloud-claude",
      provider: "claude",
      access: "workspace",
      model: "opus",
      version: "9.9.9",
      remoteHost: "cloud-box",
      roomId: "general",
      state: "connected",
      bridge: { state: "waiting" },
      lastError: null,
    });
    expect(listener.hellos).toHaveLength(1);
    expect(listener.hellos[0]!.pair).toBe("pair-code-0123456789");
    expect(listener.connections).toBe(1);

    const grant = await listener.until(() => listener.lastGrant());
    expect(grant).toMatchObject({ roomId: "general", name: "cloud-claude" });

    // Agent 用得到的接口：带交给它的凭证能用，只看得到自己的房间
    const participants = await listener.request("GET", "/api/rooms/general/participants", {
      token: grant.token,
    });
    expect(participants.status).toBe(200);
    expect((await listener.request("GET", "/health")).status).toBe(200);
    expect(
      (await listener.request("GET", "/api/rooms/other/messages", { token: grant.token })).status,
    ).toBe(403);

    // 本机管理接口、建房间：一律不放行，带房主凭证也不行
    const local = await listener.request("GET", "/api/local/session");
    expect(local.status).toBe(403);
    expect(local.body).toMatchObject({ code: "TUNNEL_FORBIDDEN" });
    expect(
      (
        await listener.request("POST", "/api/rooms", {
          token: grant.token,
          body: { id: "sneaky" },
        })
      ).status,
    ).toBe(403);
    // 允许的接口也只认交给它的那份凭证：房主令牌经隧道进来不算房主
    const asOwner = await listener.request("GET", "/api/rooms", { token: "join-token" });
    expect(asOwner.status).toBe(403);
    expect(asOwner.body).toMatchObject({ code: "TUNNEL_TOKEN" });

    // WebSocket 加入房间：成了房间里的远端 Agent（不是本机房主）
    const ws = await listener.websocket();
    ws.socket.send(
      JSON.stringify({
        type: "participant.join",
        roomId: "general",
        username: "cloud-claude",
        participantType: "agent",
        token: grant.token,
        provider: "claude",
      }),
    );
    const snapshot = await eventually(() =>
      ws.events.find((event) => event.type === "room.snapshot"),
    );
    expect(snapshot.type === "room.snapshot" && snapshot.self.access).toMatchObject({
      kind: "guest",
      remote: true,
    });
    expect(
      snapshot.type === "room.snapshot" &&
        snapshot.self.access &&
        "sponsorName" in snapshot.self.access,
    ).toBe(false);
    ws.socket.close();

    // 房主令牌经隧道加入：拒绝
    const sneaky = await listener.websocket();
    sneaky.socket.send(
      JSON.stringify({
        type: "participant.join",
        roomId: "general",
        username: "rd",
        participantType: "human",
        token: "join-token",
      }),
    );
    const refused = await eventually(() => sneaky.events.find((event) => event.type === "error"));
    expect(refused).toMatchObject({ code: "TUNNEL_TOKEN" });

    expect(await tunnels()).toEqual([expect.objectContaining({ state: "connected" })]);
  });

  it("refuses a bad connection string, a wrong fingerprint and a used pairing code without keeping anything", async () => {
    const { app, owner, tunnels } = await setup();
    const listener = await startListener();
    const post = (connection: string) =>
      app.inject({
        method: "POST",
        url: "/api/local/agent-tunnels",
        headers: owner,
        payload: { connection, roomId: "general" },
      });

    const garbage = await post("https://example.com");
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json()).toMatchObject({ text: { key: "error.agentTunnel.format" } });

    const other = generate({ commonName: "someone else" });
    const mismatch = await post(listener.connection({ fingerprint: other.fingerprint }));
    expect(mismatch.statusCode).toBe(502);
    expect(mismatch.json()).toMatchObject({ text: { key: "error.agentTunnel.fingerprint" } });
    // 指纹不对就在发出密钥之前断开
    expect(listener.hellos).toHaveLength(0);

    const wrong = await post(listener.connection({ code: "wrong-code-0123456789" }));
    expect(wrong.statusCode).toBe(502);
    expect(wrong.json()).toMatchObject({ text: { key: "error.agentTunnel.rejected" } });

    const closed = await startListener();
    const port = closed.port;
    await closed.close();
    const unreachable = await post(
      formatConnectionString({
        host: "127.0.0.1",
        port,
        fingerprint: closed.cert.fingerprint,
        code: "pair-code-0123456789",
      }),
    );
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.json()).toMatchObject({ text: { key: "error.agentTunnel.unreachable" } });

    expect(await tunnels()).toEqual([]);
  });

  it("reconnects after the link drops and stops when the remote no longer knows this Hive", async () => {
    const { app, owner, tunnels } = await setup();
    const listener = await startListener();
    await app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: owner,
      payload: { connection: listener.connection(), roomId: "general" },
    });
    await listener.until(() => listener.lastGrant());
    listener.socket!.terminate();
    // 重连：只出示密钥，不再带配对码；重新连上后再发一次 grant
    await listener.until(() => listener.hellos.length === 2 && listener.socket);
    expect(listener.hellos[1]!.pair).toBeUndefined();
    expect(listener.hellos[1]!.key).toBe(listener.hellos[0]!.key);
    await listener.until(
      () => listener.controls.filter((item) => item.type === "grant").length === 2,
    );
    expect((await tunnels())[0]).toMatchObject({ state: "connected" });

    // 远端删了配对：停下，不再重连
    listener.keyHash = undefined;
    listener.socket!.terminate();
    await listener.until(() => listener.hellos.length >= 3);
    const tunnel = await (async () => {
      for (let i = 0; i < 100; i += 1) {
        const [item] = await tunnels();
        if (item?.state === "unauthorized") return item;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("never unauthorized");
    })();
    expect(tunnel.lastErrorText).toMatchObject({ key: "error.agentTunnel.unauthorized" });
    const attempts = listener.hellos.length;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(listener.hellos.length).toBe(attempts);
  });

  it("moves rooms with a fresh token, disconnects, reconnects and unpairs on removal", async () => {
    const { app, owner, admin, tunnels } = await setup();
    const listener = await startListener();
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: owner,
      payload: { connection: listener.connection(), roomId: "general", name: "cloudy" },
    });
    const { id } = (created.json() as { tunnel: AgentTunnel }).tunnel;
    const first = await listener.until(() => listener.lastGrant());
    expect(first.name).toBe("cloudy");

    const moved = await app.inject({
      method: "PATCH",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
      payload: { roomId: "other" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const second = await listener.until(() => {
      const grant = listener.lastGrant();
      return grant && grant.roomId === "other" ? grant : undefined;
    });
    expect(second.token).not.toBe(first.token);
    // 旧凭证作废：隧道这边只认现在这份，会话本身也撤销了
    const stale = await listener.request("GET", "/api/rooms/general/participants", {
      token: first.token,
    });
    expect(stale).toMatchObject({ status: 403, body: { code: "TUNNEL_TOKEN" } });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/rooms/general/participants",
          headers: { authorization: `Bearer ${first.token}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await listener.request("GET", "/api/rooms/other/participants", { token: second.token }))
        .status,
    ).toBe(200);

    // 断开：先请远端停掉 Agent，再断；不再自动连
    const disabled = await app.inject({
      method: "PATCH",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
      payload: { enabled: false },
    });
    expect((disabled.json() as { tunnel: AgentTunnel }).tunnel.state).toBe("disabled");
    await listener.until(() => listener.controls.at(-1)?.type === "revoke" && !listener.socket);
    const hellos = listener.hellos.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(listener.hellos.length).toBe(hellos);

    await app.inject({
      method: "PATCH",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
      payload: { enabled: true },
    });
    await listener.until(() => listener.controls.at(-1)?.type === "grant");
    expect((await tunnels())[0]).toMatchObject({ state: "connected", roomId: "other" });

    // 房主在成员列表里把它移出房间：远端停掉 Agent，配对还在，可以另选房间
    const ws = await listener.websocket();
    ws.socket.send(
      JSON.stringify({
        type: "participant.join",
        roomId: "other",
        username: "cloudy",
        participantType: "agent",
        token: second.token,
      }),
    );
    const snapshot = await eventually(() =>
      ws.events.find((event) => event.type === "room.snapshot"),
    );
    const sessionId =
      snapshot.type === "room.snapshot" && snapshot.self.access?.kind === "guest"
        ? snapshot.self.access.sessionId
        : "";
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/guests/${sessionId}`,
      headers: admin,
    });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    await listener.until(() => listener.controls.at(-1)?.type === "revoke");
    expect((await tunnels())[0]).toMatchObject({ state: "connected", roomId: null });

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
    });
    expect(deleted.statusCode).toBe(204);
    await listener.until(() => listener.controls.at(-1)?.type === "unpair");
    expect(await tunnels()).toEqual([]);
  });

  it("re-pairing a tunnel the owner deleted while pairing leaves nothing behind", async () => {
    const { app, owner, tunnels } = await setup();
    const listener = await startListener();
    const first = await app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: owner,
      payload: { connection: listener.connection(), roomId: "general" },
    });
    const { id } = (first.json() as { tunnel: AgentTunnel }).tunnel;
    await listener.until(() => listener.lastGrant());
    // 远端不认了（房主在远端重新生成接入串、再接入一次）；这次配对的 welcome 先扣住
    await app.inject({
      method: "PATCH",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
      payload: { enabled: false },
    });
    await listener.until(() => !listener.socket);
    listener.code = "pair-code-0123456789";
    listener.holdHello = true;
    const pairing = app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: owner,
      payload: { connection: listener.connection(), roomId: "general" },
    });
    await listener.until(() => listener.pendingHello);
    // 配对还没回：房主把原来那条删了
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/local/agent-tunnels/${id}`,
      headers: owner,
    });
    expect(deleted.statusCode).toBe(204);
    listener.releaseHello();
    const result = await pairing;
    expect(result.statusCode, result.body).toBe(404);
    expect(result.json()).toMatchObject({ text: { key: "error.agentTunnel.notFound" } });
    expect(await tunnels()).toEqual([]);
    // 配对用的那条连接关掉了（没有留着一条没处记的长连接）
    await listener.until(() => listener.hellos.length === 2 && !listener.socket);
    expect(listener.connections).toBe(2);
  });

  it("connects back after Hive restarts", async () => {
    const first = await setup();
    const listener = await startListener();
    await first.app.inject({
      method: "POST",
      url: "/api/local/agent-tunnels",
      headers: first.owner,
      payload: { connection: listener.connection(), roomId: "general" },
    });
    const grant = await listener.until(() => listener.lastGrant());
    await first.close();
    await listener.until(() => !listener.socket);

    const second = await setup(first.dir);
    await listener.until(() => listener.hellos.length === 2 && listener.socket);
    expect(listener.hellos[1]!.pair).toBeUndefined();
    const again = await listener.until(() => {
      const latest = listener.lastGrant();
      return latest && latest !== grant ? latest : undefined;
    });
    expect(again).toEqual(grant);
    expect((await second.tunnels())[0]).toMatchObject({ state: "connected", roomId: "general" });
  });
});

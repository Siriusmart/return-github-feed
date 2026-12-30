import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { GuestPostError, type GuestSocketFactory } from "./guest-room-post.js";
import {
  GuestRooms,
  GuestRoomsPostIdentityError,
  GuestRoomsStore,
  guestFetch,
} from "./guest-rooms.js";
import type { RemoteFetch } from "./remote-join-core.js";
import { Peer } from "./test-peer.js";
import { remoteKeyOf } from "./remote/remote-key.js";
import { guestServerSchema } from "@superhive/protocol";

/**
 * 网页版侧栏也列出「我以访客身份加入的别人的房间」：本机 Hive 替网页代查、代换邀请，访客身份存在 guest-rooms.json，
 * 点开时向对方要交接码，对方页面用码换回身份。两台 Hive 都是真的：A 是本机，B 是别人的。
 */
describe("我以访客身份加入的别人的房间", () => {
  let dir: string;
  const closers: Array<() => Promise<void>> = [];
  const peers: Peer[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-guest-rooms-"));
  });
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    for (const close of closers.splice(0).reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });

  const B_OWNER = { Authorization: "Bearer b-token", "Content-Type": "application/json" };

  /** 别人的 Hive：真的在一个端口上听着 */
  async function startRemote(now?: () => number) {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "b-token",
      staticDir: "/definitely-not-present",
      ...(now ? { now } : {}),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: unknown, headers: object = B_OWNER) => {
      const plain = { ...(headers as Record<string, string>) };
      if (body === undefined) delete plain["Content-Type"];
      const response = await fetch(`${origin}${url}`, {
        method,
        headers: plain,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const inviteLink = async (roomId = "general", extra: Record<string, unknown> = {}) => {
      if (roomId !== "general")
        await api("POST", "/api/rooms", { id: roomId, name: `${roomId} 房间` });
      const created = await api("POST", `/api/rooms/${roomId}/invites`, {
        expiresInMinutes: 60,
        ...extra,
      });
      return `${origin}/#${roomId}?invite=${created.body.token as string}`;
    };
    return { app, origin, port, api, inviteLink };
  }

  /**
   * 两台 Hive 都在这台电脑上：B 会把从本机回环地址来、不带凭证的请求当成房主。真的 A、B 在两台电脑上，
   * 这里让 A 发出去的请求带一个转发头，B 就按「别的电脑来的」对待
   */
  const fromAnotherComputer: RemoteFetch = (url, init = {}) =>
    guestFetch(url, { ...init, headers: { ...init.headers, "x-forwarded-for": "10.0.0.5" } });

  /** 本机 Hive：guest-rooms.json 放在临时目录里 */
  async function startLocal(options: { now?: () => number; fetch?: RemoteFetch } = {}) {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "a-token",
      staticDir: "/definitely-not-present",
      guestRoomsFile: path.join(dir, "guest-rooms.json"),
      guestRoomsFetch: options.fetch ?? fromAnotherComputer,
      ...(options.now ? { now: options.now } : {}),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
    });
    closers.push(() => app.close());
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
    const local = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown) => {
      const response = await app.inject({
        method,
        url,
        headers: owner,
        ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
      });
      return { status: response.statusCode, body: response.json() as Record<string, any> };
    };
    return { app, local };
  }

  it("网页版粘贴邀请链接：本机 Hive 查邀请、代加入，侧栏列出房间，点开换回身份不用再填名字；重启后还在", async () => {
    const remote = await startRemote();
    const { local } = await startLocal();
    const link = await remote.inviteLink();

    const inspected = await local("POST", "/api/local/guest-rooms/inspect", { url: link });
    expect(inspected.body.view).toMatchObject({
      origin: remote.origin,
      identity: { kind: "invite", state: "valid", roomId: "general" },
    });

    const joined = await local("POST", "/api/local/guest-rooms/join", {
      url: link,
      username: "rd",
    });
    const result = joined.body.result as {
      status: string;
      openUrl: string;
      identity: { kind: string; username: string; roomId: string };
    };
    expect(result.status).toBe("joined");
    expect(result.identity).toMatchObject({ kind: "guest", username: "rd", roomId: "general" });
    const code = /#general\?handoff=([A-Za-z0-9_-]+)$/.exec(result.openUrl)?.[1];
    expect(code).toBeTruthy();

    // 列表：房间名、未读都从对方拿到了，回给页面的没有令牌
    const listed = await local("GET", "/api/local/guest-rooms");
    expect(listed.body.servers).toEqual([
      expect.objectContaining({
        origin: remote.origin,
        // 编号：对方地址 SHA-256 的前 12 位，本机转接的地址用它（/remote/编号/…）
        key: remoteKeyOf(remote.origin),
        host: `127.0.0.1:${remote.port}`,
        username: "rd",
        status: "ok",
        rooms: [expect.objectContaining({ id: "general" })],
        pushMentions: true,
      }),
    ]);
    expect(guestServerSchema.safeParse(listed.body.servers[0]).success).toBe(true);
    const file = path.join(dir, "guest-rooms.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { servers: Array<{ token: string }> };
    const token = saved.servers[0]!.token;
    expect(token).toMatch(/^hvs_/);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect(JSON.stringify(joined.body)).not.toContain(token);
    // 凭证文件只有自己能读
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    // 对方页面用交接码换回的就是这份身份；码只能用一次
    const handed = await remote.api(
      "POST",
      "/api/guest-handoff/redeem",
      { code },
      { "Content-Type": "application/json" },
    );
    expect(handed.status).toBe(200);
    expect(handed.body).toMatchObject({ token, role: "guest", username: "rd", roomId: "general" });
    const again = await remote.api(
      "POST",
      "/api/guest-handoff/redeem",
      { code },
      { "Content-Type": "application/json" },
    );
    expect(again).toMatchObject({ status: 410, body: { code: "HANDOFF_INVALID" } });

    // 侧栏里点开：再要一个新的
    const opened = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
    });
    expect(opened.body).toMatchObject({ handoff: true });
    expect(opened.body.url).toMatch(new RegExp(`^${remote.origin}/#general\\?handoff=`));

    // 重启本机 Hive：房间还在
    const restarted = await startLocal();
    const after = await restarted.local("GET", "/api/local/guest-rooms");
    expect(after.body.servers).toEqual([
      expect.objectContaining({ origin: remote.origin, username: "rd" }),
    ]);
  });

  it("对方房间开启了子会话：透传精简 sessions、按房间/子会话粒度算未读，点开支持带 session / sessions 参数", async () => {
    let now = Date.now();
    const remote = await startRemote();
    const { local } = await startLocal({ now: () => now });
    await local("POST", "/api/local/guest-rooms/join", {
      url: await remote.inviteLink(),
      username: "rd",
    });
    const created = await remote.api("POST", "/api/rooms/general/sessions", {
      title: "并行排查",
    });
    expect(created.status).toBe(200);
    const subId = created.body.id as string;

    // 在子会话里发一条消息（主对话保持无新消息）
    const owner = await Peer.connect(`ws://127.0.0.1:${remote.port}/ws`);
    peers.push(owner);
    owner.send({
      type: "participant.join",
      username: "boss",
      participantType: "human",
      roomId: "general",
      token: "b-token",
    });
    await owner.next((event) => event.type === "room.snapshot");
    owner.send({
      type: "message.send",
      clientMessageId: "sub-msg-1",
      content: "子会话新进展",
      sessionId: subId,
    });
    await owner.next((event) => event.type === "message.created");

    now += 61_000;
    await local("GET", "/api/local/guest-rooms");
    await vi.waitFor(async () => {
      const listed = await local("GET", "/api/local/guest-rooms");
      const room = listed.body.servers[0]?.rooms[0];
      expect(room?.sessions).toEqual([
        expect.objectContaining({ id: "main", title: "", unread: false }),
        expect.objectContaining({ id: subId, title: "并行排查", unread: true, archived: false }),
      ]);
      expect(room?.unread).toBe(true);
      expect(guestServerSchema.safeParse(listed.body.servers[0]).success).toBe(true);
    });

    // 对方房主重命名该子会话后，本机拉取到的远程侧栏摘要随之更新
    expect(
      (await remote.api("PATCH", `/api/rooms/general/sessions/${subId}`, { title: "并发排查" }))
        .status,
    ).toBe(200);
    now += 61_000;
    await local("GET", "/api/local/guest-rooms");
    await vi.waitFor(async () => {
      const listed = await local("GET", "/api/local/guest-rooms");
      expect(listed.body.servers[0]?.rooms[0]?.sessions).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: subId, title: "并发排查" })]),
      );
    });

    // 重启后从 guest-rooms.json 还原 sessions
    const restarted = await startLocal({ now: () => now });
    const reloaded = await restarted.local("GET", "/api/local/guest-rooms");
    expect(reloaded.body.servers[0]?.rooms[0]?.sessions).toHaveLength(2);

    // 打开指定子会话 / 全部会话 / 新建会话 / 主对话
    const openSub = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
      sessionId: subId,
    });
    expect(openSub.body.url).toMatch(
      new RegExp(`^${remote.origin}/#general\\?handoff=[A-Za-z0-9_-]+&session=${subId}$`),
    );
    const openAll = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
      sessionAction: "all",
    });
    expect(openAll.body.url).toMatch(
      new RegExp(`^${remote.origin}/#general\\?handoff=[A-Za-z0-9_-]+&sessions=all$`),
    );
    const openCreate = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
      sessionAction: "create",
    });
    expect(openCreate.body.url).toMatch(
      new RegExp(`^${remote.origin}/#general\\?handoff=[A-Za-z0-9_-]+&sessions=new$`),
    );
    const openMain = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
      sessionId: "main",
    });
    expect(openMain.body.url).toMatch(
      new RegExp(`^${remote.origin}/#general\\?handoff=[A-Za-z0-9_-]+$`),
    );
  });

  it("同名再加入别的房间：加到原来的身份上，令牌不变，侧栏多一个房间", async () => {
    const remote = await startRemote();
    const { local } = await startLocal();
    await local("POST", "/api/local/guest-rooms/join", {
      url: await remote.inviteLink(),
      username: "rd",
    });
    const before = JSON.parse(readFileSync(path.join(dir, "guest-rooms.json"), "utf8")) as {
      servers: Array<{ token: string }>;
    };
    const second = await remote.inviteLink("build");
    const view = (await local("POST", "/api/local/guest-rooms/inspect", { url: second })).body
      .view as { identity: { kind: string; previous?: { username: string; multiRoom?: boolean } } };
    expect(view.identity).toMatchObject({
      kind: "invite",
      previous: { username: "rd", multiRoom: true },
    });
    const joined = await local("POST", "/api/local/guest-rooms/join", {
      url: second,
      username: "rd",
    });
    expect(joined.body.result).toMatchObject({
      status: "joined",
      identity: { roomId: "build" },
    });
    const after = JSON.parse(readFileSync(path.join(dir, "guest-rooms.json"), "utf8")) as {
      servers: Array<{ token: string; rooms: Array<{ id: string; name: string }> }>;
    };
    expect(after.servers[0]!.token).toBe(before.servers[0]!.token);
    expect(after.servers[0]!.rooms.map((room) => room.id).sort()).toEqual(["build", "general"]);
    expect(after.servers[0]!.rooms.find((room) => room.id === "build")?.name).toBe("build 房间");
  });

  it("对方有新消息：1 分钟内不再问，过了 1 分钟再拉列表时标未读", async () => {
    let now = Date.now();
    const clock = () => now;
    const remote = await startRemote();
    const { local } = await startLocal({ now: clock });
    const joined = (
      await local("POST", "/api/local/guest-rooms/join", {
        url: await remote.inviteLink(),
        username: "rd",
      })
    ).body.result as { status: string };
    expect(joined.status).toBe("joined");
    const owner = await Peer.connect(`ws://127.0.0.1:${remote.port}/ws`);
    peers.push(owner);
    owner.send({
      type: "participant.join",
      username: "boss",
      participantType: "human",
      roomId: "general",
      token: "b-token",
    });
    await owner.next((event) => event.type === "room.snapshot");
    owner.send({ type: "message.send", clientMessageId: "hello", content: "有人在吗" });
    await owner.next((event) => event.type === "message.created");

    // 1 分钟内不再问对方
    const soon = await local("GET", "/api/local/guest-rooms");
    expect(soon.body.servers[0].rooms[0].unread).toBe(false);
    now += 61_000;
    await local("GET", "/api/local/guest-rooms");
    await vi.waitFor(async () => {
      const listed = await local("GET", "/api/local/guest-rooms");
      expect(listed.body.servers[0].rooms[0]).toMatchObject({ id: "general", unread: true });
    });
  });

  it("对方的交接码：房主、带进来的 Agent 换不了；60 秒后过期；乱写的码不认", async () => {
    let now = Date.now();
    const remote = await startRemote(() => now);
    const link = await remote.inviteLink("general", { allowAgents: true });
    const token = /invite=([^&]+)/.exec(link)![1]!;
    const redeemed = await remote.api(
      "POST",
      "/api/invites/redeem",
      { token, username: "rd" },
      { "Content-Type": "application/json" },
    );
    const guest = {
      Authorization: `Bearer ${redeemed.body.token as string}`,
      "Content-Type": "application/json",
    };
    expect((await remote.api("POST", "/api/guest-handoff", {})).status).toBe(403);
    const agent = await remote.api("POST", "/api/guest-agents", { username: "rd-bot" }, guest);
    expect(agent.status).toBe(201);
    const asAgent = {
      Authorization: `Bearer ${agent.body.token as string}`,
      "Content-Type": "application/json",
    };
    expect(await remote.api("POST", "/api/guest-handoff", {}, asAgent)).toMatchObject({
      status: 403,
      body: { code: "GUEST_ONLY" },
    });
    expect((await remote.api("POST", "/api/guest-handoff", {})).status).toBe(403);

    const issued = await remote.api("POST", "/api/guest-handoff", {}, guest);
    expect(issued.status).toBe(200);
    now += 61_000;
    expect(
      await remote.api(
        "POST",
        "/api/guest-handoff/redeem",
        { code: issued.body.code },
        { "Content-Type": "application/json" },
      ),
    ).toMatchObject({ status: 410, body: { code: "HANDOFF_INVALID" } });
    expect(
      (
        await remote.api(
          "POST",
          "/api/guest-handoff/redeem",
          { code: "not a code" },
          { "Content-Type": "application/json" },
        )
      ).status,
    ).toBe(410);
    // 查邀请时告诉别人的 Hive：认得交接码
    const preview = await remote.api(
      "GET",
      `/api/invites/preview?token=${encodeURIComponent(token)}`,
    );
    expect(preview.body.handoff).toBe(true);
  });

  it("访客身份被对方移出：码换不了，本机 Hive 刷新后标「身份已失效」，点开照原来的地址打开", async () => {
    let now = Date.now();
    const remote = await startRemote();
    const { local } = await startLocal({ now: () => now });
    await local("POST", "/api/local/guest-rooms/join", {
      url: await remote.inviteLink(),
      username: "rd",
    });
    const saved = JSON.parse(readFileSync(path.join(dir, "guest-rooms.json"), "utf8")) as {
      servers: Array<{ token: string }>;
    };
    const me = await remote.api("GET", "/api/access", undefined, {
      Authorization: `Bearer ${saved.servers[0]!.token}`,
    });
    const sessionId = (me.body.rooms as Array<{ sessionId: string }>)[0]!.sessionId;
    expect((await remote.api("DELETE", `/api/guests/${sessionId}`)).status).toBe(200);
    const opened = await local("POST", "/api/local/guest-rooms/open", {
      origin: remote.origin,
      roomId: "general",
    });
    expect(opened.body).toEqual({ url: `${remote.origin}/#general`, handoff: false });
    now += 61_000;
    await local("GET", "/api/local/guest-rooms");
    await vi.waitFor(async () => {
      const listed = await local("GET", "/api/local/guest-rooms");
      expect(listed.body.servers[0]).toMatchObject({ status: "ended" });
    });
  });

  it("这台的人 @ 你时推不推飞书：只给房主，按台记在 guest-rooms.json，默认开；改了推给房主开着的页面", async () => {
    const remote = await startRemote();
    const { app, local } = await startLocal();
    await local("POST", "/api/local/guest-rooms/join", {
      url: await remote.inviteLink(),
      username: "rd",
    });
    const listed = (await local("GET", "/api/local/guest-rooms")).body.servers as Array<{
      key: string;
      pushMentions: boolean;
    }>;
    expect(listed[0]!.pushMentions).toBe(true);
    const key = listed[0]!.key;
    const PUSH = "/api/local/guest-rooms/push-mentions";

    // 没带本机凭证 401；写错 400；没有这台 404
    expect(
      (await app.inject({ method: "PUT", url: PUSH, payload: { key, enabled: false } })).statusCode,
    ).toBe(401);
    expect((await local("PUT", PUSH, { key, enabled: "no" })).status).toBe(400);
    expect((await local("PUT", PUSH, { key: "../etc", enabled: false })).status).toBe(400);
    const missing = await local("PUT", PUSH, { key: "0123456789ab", enabled: false });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("GUEST_SERVER_NOT_FOUND");

    // 房主开着的页面
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const page = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    peers.push(page);
    page.send({
      type: "participant.join",
      token: "a-token",
      username: "rd",
      participantType: "human",
      roomId: "general",
    });
    await page.next((event) => event.type === "room.snapshot");

    const off = await local("PUT", PUSH, { key, enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.server).toMatchObject({ key, pushMentions: false });
    expect(off.body.server.token).toBeUndefined();
    const changed = await page.next((event) => event.type === "guest-rooms.changed");
    expect(changed).toMatchObject({ server: { key, pushMentions: false } });
    expect(JSON.stringify(changed)).not.toContain("token");
    const file = () =>
      JSON.parse(readFileSync(path.join(dir, "guest-rooms.json"), "utf8")) as {
        servers: Array<{ pushMentions?: boolean }>;
      };
    expect(file().servers[0]!.pushMentions).toBe(false);
    expect((await local("GET", "/api/local/guest-rooms")).body.servers[0].pushMentions).toBe(false);

    // 重启后还是关着
    const again = await startLocal();
    expect((await again.local("GET", "/api/local/guest-rooms")).body.servers[0].pushMentions).toBe(
      false,
    );

    // 再打开：文件里不留这一项（默认就是开）
    const on = await local("PUT", PUSH, { key, enabled: true });
    expect(on.body.server.pushMentions).toBe(true);
    expect("pushMentions" in file().servers[0]!).toBe(false);
  });

  it("最近 @ 你的：只给房主；没有后台连接时是空的，编号写错 400", async () => {
    const { app, local } = await startLocal();
    expect(
      (await app.inject({ method: "GET", url: "/api/local/guest-rooms/mentions" })).statusCode,
    ).toBe(401);
    expect((await local("GET", "/api/local/guest-rooms/mentions")).body).toEqual({ mentions: [] });
    expect((await local("GET", "/api/local/guest-rooms/mentions?key=nope")).status).toBe(400);
  });

  it("只给房主：没带本机凭证的一律 401，乱写的地址 400", async () => {
    const { app, local } = await startLocal();
    for (const [method, url] of [
      ["GET", "/api/local/guest-rooms"],
      ["POST", "/api/local/guest-rooms/inspect"],
      ["POST", "/api/local/guest-rooms/join"],
      ["POST", "/api/local/guest-rooms/open"],
      ["POST", "/api/local/guest-rooms/forget"],
      ["POST", "/api/local/guest-rooms/sync"],
    ] as const) {
      const response = await app.inject({ method, url, payload: {} });
      expect(response.statusCode, url).toBe(401);
    }
    expect(
      (await local("POST", "/api/local/guest-rooms/open", { origin: "file:///etc", roomId: "x" }))
        .status,
    ).toBe(400);
    expect(
      (
        await local("POST", "/api/local/guest-rooms/open", {
          origin: "http://10.0.0.9:8787",
          roomId: "general",
        })
      ).status,
    ).toBe(404);
  });
});

/* ---------- 不起服务器：假的对方 ---------- */

type Route = (init: Parameters<RemoteFetch>[1]) => { status: number; body?: unknown } | "down";

/** 假的对方服务器：按「方法 路径」回包；没列的回 404，"down" 是连不上 */
function fakeRemote(routes: Record<string, Route>): RemoteFetch & { calls: string[] } {
  const calls: string[] = [];
  const fetcher = (async (url: string, init?: Parameters<RemoteFetch>[1]) => {
    const parsed = new URL(url);
    const key = `${init?.method ?? "GET"} ${parsed.pathname}`;
    calls.push(key);
    const route = routes[key];
    const answer = route ? route(init) : { status: 404, body: { code: "NOT_FOUND" } };
    if (answer === "down") throw new Error("connect ECONNREFUSED");
    return { status: answer.status, json: async () => answer.body };
  }) as RemoteFetch & { calls: string[] };
  fetcher.calls = calls;
  return fetcher;
}

describe("GuestRooms（假的对方）", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-guest-rooms-unit-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ORIGIN = "http://10.0.0.8:8787";
  const service = (fetcher: RemoteFetch, now = () => Date.now()) =>
    new GuestRooms({
      store: new GuestRoomsStore(path.join(dir, "guest-rooms.json"), now),
      fetch: fetcher,
      now,
    });
  const notLocal = () => false;

  it("只记带邀请的链接：随手粘贴的别的网址（比如 github 的 #readme）不记进侧栏", async () => {
    const fetcher = fakeRemote({});
    const rooms = service(fetcher);
    expect(await rooms.remember("https://github.com/x#readme")).toBeUndefined();
    expect(await rooms.remember(`${ORIGIN}/#kx001`)).toBeUndefined();
    expect(rooms.list()).toEqual([]);
  });

  it("刚换了令牌时碰上一次还没跑完的刷新：等它跑完再用新令牌问一遍，新房间马上出来", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const roomsFor = (token: string | undefined) =>
      token === "Bearer hvs_newtoken1"
        ? [{ id: "kx002", name: "新房间", latestSeq: 0 }]
        : [{ id: "kx001", name: "旧房间", latestSeq: 0 }];
    const fetcher = (async (url: string, init?: Parameters<RemoteFetch>[1]) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      const pathname = new URL(url).pathname;
      if (pathname === "/api/access") {
        // 旧令牌那次卡在这里，直到令牌换掉以后才回来
        if (auth === "Bearer hvs_oldtoken1") await gate;
        const room = auth === "Bearer hvs_newtoken1" ? "kx002" : "kx001";
        return {
          status: 200,
          json: async () => ({
            role: "guest",
            kind: "human",
            roomId: room,
            sessionId: "00000000-0000-4000-8000-000000000009",
            username: "rd",
            expiresAt: null,
            rooms: [{ roomId: room, sessionId: "00000000-0000-4000-8000-000000000009" }],
          }),
        };
      }
      if (pathname === "/api/rooms")
        return { status: 200, json: async () => ({ rooms: roomsFor(auth) }) };
      if (pathname === "/api/read-state") return { status: 200, json: async () => ({ reads: {} }) };
      return { status: 404, json: async () => ({}) };
    }) as RemoteFetch;
    const rooms = service(fetcher);
    rooms.store.update(ORIGIN, (current) => ({
      ...current,
      token: "hvs_oldtoken1",
      username: "rd",
    }));
    const stale = rooms.refresh(ORIGIN);
    // 加入换成了新令牌
    rooms.store.update(ORIGIN, (current) => ({
      ...current,
      token: "hvs_newtoken1",
      status: "pending",
    }));
    const fresh = rooms.refresh(ORIGIN, { fresh: true });
    release!();
    await Promise.all([stale, fresh]);
    expect(rooms.store.get(ORIGIN)).toMatchObject({
      status: "ok",
      rooms: [expect.objectContaining({ id: "kx002", name: "新房间" })],
    });
  });

  it("有令牌还没名字（桌面端同步过来、还没问过对方）：先问一次对方拿到名字再发，不说成「对方是老版本」", async () => {
    let role: "guest" | "none" = "guest";
    const fetcher = fakeRemote({
      "GET /api/access": () =>
        role === "guest"
          ? {
              status: 200,
              body: {
                role: "guest",
                kind: "human",
                username: "rd",
                roomId: "kx001",
                expiresAt: null,
                rooms: [{ roomId: "kx001" }],
              },
            }
          : { status: 200, body: { role: "none", reason: "revoked" } },
      "GET /api/rooms": () => ({
        status: 200,
        body: { rooms: [{ id: "kx001", name: "设计评审", latestSeq: 0 }] },
      }),
      "GET /api/read-state": () => ({ status: 200, body: { reads: {} } }),
    });
    // 对方的 /ws：记下加入时报的名字，照常确认
    const joinedAs: string[] = [];
    const socket: GuestSocketFactory = () => {
      const fake = new EventEmitter() as EventEmitter & {
        send(data: string): void;
        close(): void;
        terminate(): void;
      };
      const reply = (event: unknown) =>
        setImmediate(() => fake.emit("message", Buffer.from(JSON.stringify(event))));
      fake.send = (data) => {
        const event = JSON.parse(data) as Record<string, string>;
        if (event.type === "participant.join") {
          joinedAs.push(event.username!);
          reply({ type: "room.snapshot", participants: [] });
        }
        if (event.type === "message.send")
          reply({
            type: "message.created",
            message: {
              id: "m-1",
              seq: 7,
              roomId: "kx001",
              clientMessageId: event.clientMessageId,
            },
          });
      };
      fake.close = () => setImmediate(() => fake.emit("close"));
      fake.terminate = fake.close;
      setImmediate(() => fake.emit("open"));
      return fake as unknown as WebSocket;
    };
    const rooms = new GuestRooms({
      store: new GuestRoomsStore(path.join(dir, "guest-rooms.json")),
      fetch: fetcher,
      socket,
    });
    rooms.sync({ mode: "joined", servers: [{ origin: ORIGIN, token: "hvs_desktoptoken1" }] });
    // 同步时顺手起的那次刷新先跑完（它会写上名字），再把名字去掉，模拟还没问过对方
    await rooms.refresh(ORIGIN);
    const target = {
      origin: ORIGIN,
      label: "10.0.0.8:8787",
      room: { id: "kx001", name: "设计评审" },
    };
    const input = { content: "@worker x", clientMessageId: "c-1", mentions: [] };
    rooms.store.update(ORIGIN, (current) => {
      const copy = { ...current };
      delete copy.username;
      return copy;
    });
    expect(rooms.store.get(ORIGIN)?.username).toBeUndefined();
    await expect(rooms.post(target, input)).resolves.toMatchObject({ seq: 7, messageId: "m-1" });
    expect(joinedAs).toEqual(["rd"]);

    // 问了对方说身份没了：照身份没了说，不当成老版本
    await rooms.refresh(ORIGIN);
    rooms.store.update(ORIGIN, (current) => {
      const copy = { ...current, status: "pending" as const };
      delete copy.username;
      return copy;
    });
    role = "none";
    const ended = await rooms.post(target, input).catch((error: unknown) => error);
    expect(ended).toBeInstanceOf(GuestPostError);
    expect(ended).not.toBeInstanceOf(GuestRoomsPostIdentityError);
    expect((ended as GuestPostError).failure).toEqual({ code: "ENDED", remote: "" });
    expect(joinedAs).toEqual(["rd"]);
  });

  it("对方是老版本（查邀请不说认得交接码）：不在这里换邀请，面板照旧打开链接，房间照样记进侧栏", async () => {
    const fetcher = fakeRemote({
      "GET /api/access": () => ({ status: 200, body: { role: "none", reason: "no_invite" } }),
      "GET /api/invites/preview": () => ({
        status: 200,
        body: { roomId: "kx001", state: "valid", expiresAt: null, roomName: "设计​评审" },
      }),
    });
    const rooms = service(fetcher);
    const url = `${ORIGIN}/#kx001?invite=hvi_abcdefgh`;
    const view = await rooms.inspect(url, notLocal);
    expect(view?.identity).toEqual({ kind: "unknown", reason: "legacy" });
    const result = await rooms.join({ url, username: "rd" }, notLocal);
    expect(result).toEqual({ status: "failed", code: "UNSUPPORTED" });
    expect(fetcher.calls).not.toContain("POST /api/invites/redeem");
    expect(rooms.list()).toEqual([
      expect.objectContaining({
        origin: ORIGIN,
        status: "legacy",
        rooms: [{ id: "kx001", name: "设计 评审", unread: false }],
      }),
    ]);
    // 没有身份：点开就是原来的地址，不去要交接码
    expect(await rooms.open(ORIGIN, "kx001")).toEqual({ url: `${ORIGIN}/#kx001`, handoff: false });
    expect(fetcher.calls).not.toContain("POST /api/guest-handoff");
  });

  it("房主登录链接不在这里换：查的时候说 legacy（面板照旧在新标签页打开），加入回 UNSUPPORTED", async () => {
    const fetcher = fakeRemote({
      "GET /api/access": () => ({ status: 200, body: { role: "none", reason: "no_invite" } }),
    });
    const rooms = service(fetcher);
    const url = `${ORIGIN}/?login=hop_abcdefghijk`;
    expect((await rooms.inspect(url, notLocal))?.identity).toEqual({
      kind: "unknown",
      reason: "legacy",
    });
    expect(await rooms.join({ url, username: "rd" }, notLocal)).toEqual({
      status: "failed",
      code: "UNSUPPORTED",
    });
    expect(fetcher.calls).not.toContain("POST /api/owner-login");
  });

  it("粘贴的是本机 Hive 自己的链接：当房主直接打开，不加入", async () => {
    const fetcher = fakeRemote({});
    const rooms = service(fetcher);
    const url = `${ORIGIN}/#general?invite=hvi_abcdefgh`;
    const isLocal = (origin: string) => origin === ORIGIN;
    expect((await rooms.inspect(url, isLocal))?.identity).toEqual({ kind: "owner" });
    expect(await rooms.join({ url }, isLocal)).toMatchObject({
      status: "joined",
      identity: { kind: "owner" },
    });
    expect(fetcher.calls).toEqual([]);
    expect(rooms.list()).toEqual([]);
  });

  it("刷新：连不上标 unreachable、房间留着；回包不像 Hive 的字段一律不要", async () => {
    let up = true;
    let now = 1_000_000;
    const fetcher = fakeRemote({
      "GET /api/access": () =>
        up
          ? {
              status: 200,
              body: {
                role: "guest",
                kind: "human",
                username: "rd",
                roomId: "kx001",
                expiresAt: null,
                rooms: [{ roomId: "kx001" }, { roomId: "../etc" }],
              },
            }
          : "down",
      "GET /api/rooms": () => ({
        status: 200,
        body: {
          rooms: [
            {
              id: "kx001",
              name: "  评审\u0007 ",
              latestSeq: 9,
              unreadSeq: 7,
              lastActivityAt: "2026-12-14T10:00:00Z",
            },
            { id: "secret", name: "不是我的", latestSeq: 3 },
            { id: "../etc", name: "坏的", latestSeq: 3 },
          ],
        },
      }),
      "GET /api/read-state": () => ({ status: 200, body: { rooms: { kx001: 5 } } }),
      "GET /api/meta": () => ({ status: 200, body: { name: "王五的 Hive" } }),
    });
    const rooms = service(fetcher, () => now);
    rooms.sync({ mode: "joined", servers: [{ origin: ORIGIN, token: "hvg_abcdefghij" }] });
    await vi.waitFor(() => expect(rooms.list()[0]?.status).toBe("ok"));
    expect(rooms.list()[0]).toMatchObject({
      name: "王五的 Hive",
      username: "rd",
      expiresAt: null,
      rooms: [
        { id: "kx001", name: "评审", unread: true, lastActivityAt: "2026-12-14T10:00:00.000Z" },
      ],
    });
    up = false;
    // 1 分钟内不再问
    rooms.list();
    expect(fetcher.calls.filter((call) => call === "GET /api/access")).toHaveLength(1);
    now += 60_000;
    rooms.list();
    await vi.waitFor(() => expect(rooms.list()[0]?.status).toBe("unreachable"));
    expect(rooms.list()[0]?.rooms).toHaveLength(1);
  });

  it("桌面端同步：fill 只补没有的、不补忘掉过的；joined 照它覆盖，也不再算忘掉", async () => {
    const fetcher = fakeRemote({ "GET /api/access": () => "down" });
    const rooms = service(fetcher);
    const other = "http://10.0.0.9:8787";
    expect(
      rooms.sync({
        mode: "fill",
        servers: [
          { origin: ORIGIN, token: "hvg_first_one", username: "rd" },
          { origin: `${other}/path`, token: "hvg_bad_origin" },
        ],
      }),
    ).toMatchObject({ known: [ORIGIN], forgotten: [] });
    // fill 不覆盖已有的身份
    rooms.sync({ mode: "fill", servers: [{ origin: ORIGIN, token: "hvg_second_one" }] });
    const saved = () =>
      JSON.parse(readFileSync(path.join(dir, "guest-rooms.json"), "utf8")) as {
        servers: Array<{ origin: string; token?: string }>;
        forgotten: Array<{ origin: string }>;
      };
    expect(saved().servers[0]?.token).toBe("hvg_first_one");

    rooms.forget(ORIGIN);
    expect(rooms.list()).toEqual([]);
    const answer = rooms.sync({ mode: "fill", servers: [{ origin: ORIGIN, token: "hvg_again1" }] });
    expect(answer.known).toEqual([]);
    expect(answer.forgotten).toEqual([{ origin: ORIGIN, at: expect.any(String) }]);
    expect(rooms.list()).toEqual([]);

    rooms.sync({ mode: "joined", servers: [{ origin: ORIGIN, token: "hvg_rejoined" }] });
    expect(saved().servers[0]?.token).toBe("hvg_rejoined");
    expect(saved().forgotten).toEqual([]);
  });

  it("guest-rooms.json 读坏了当空的，字段不对的条目丢掉", async () => {
    const file = path.join(dir, "guest-rooms.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, "{not json");
    expect(new GuestRoomsStore(file).list()).toEqual([]);
    writeFileSync(
      file,
      JSON.stringify({
        servers: [
          { origin: "javascript:alert(1)", rooms: [] },
          { origin: ORIGIN, token: "short", rooms: [{ id: "a b" }, { id: "ok", name: "好" }] },
        ],
      }),
    );
    expect(new GuestRoomsStore(file).list()).toEqual([
      expect.objectContaining({
        origin: ORIGIN,
        status: "legacy",
        rooms: [{ id: "ok", name: "好", unread: false }],
      }),
    ]);
    expect(new GuestRoomsStore(file).list()[0]).not.toHaveProperty("token");
  });
});

describe("向对方服务器取东西（guestFetch）：对方的回包不可信", () => {
  let server: import("node:http").Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });
  async function serve(handler: import("node:http").RequestListener): Promise<string> {
    const http = await import("node:http");
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("不跟着跳转：对方让跳到别处（比如本机的其它端口）就当连不上", async () => {
    const base = await serve((request, response) => {
      if (request.url === "/api/access") {
        response.writeHead(302, { Location: "/elsewhere" }).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"role":"owner"}');
    });
    await expect(guestFetch(`${base}/api/access`)).rejects.toThrow();
  });

  it("回包太大不要：声明的长度超了直接不读，没声明长度的读到超了就断", async () => {
    const big = "x".repeat(600 * 1024);
    const base = await serve((request, response) => {
      if (request.url === "/declared") {
        response
          .writeHead(200, { "Content-Type": "application/json", "Content-Length": big.length + 2 })
          .end(`"${big}"`);
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('"');
      response.write(big);
      response.end('"');
    });
    await expect(guestFetch(`${base}/declared`)).rejects.toThrow("response too large");
    await expect(guestFetch(`${base}/chunked`)).rejects.toThrow("response too large");
  });

  it("正常的回包照常读出来", async () => {
    const base = await serve((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
    const response = await guestFetch(`${base}/api/meta`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

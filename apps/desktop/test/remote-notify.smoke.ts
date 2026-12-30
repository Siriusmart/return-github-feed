/**
 * 别人的服务器用局域网 http 地址打开时，系统通知由客户端替它弹（mac-book #775）：
 * - 这种页面不算安全页面，页面里的 Notification 权限一直是 denied，页面自己弹不出来；
 * - 客户端在别人服务器分区的 User-Agent 末尾加 SuperHiveRemote/1，页面看到就把要弹的经控制台交给主进程（toast）；
 * - 主进程用自己的 Notification 弹，标题前带服务器名；点了打开那个房间；
 * - 侧栏菜单里关掉这台服务器的通知后不再弹。
 * 「局域网 http 地址」用 Chromium 的 host-resolver-rules 把 lan.superhive.test 指到本机，再经一个加
 * X-Forwarded-For 的代理连对方 Hive：页面的地址不是 localhost（不安全），对方也把你当成别处来的访客。
 * 弹出来的系统通知截不了屏：在主进程里记下每次 Notification.show 的标题和正文，再照常弹出去。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, smokeEnv } from "./flows.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let joinsDir: string;
let remote: ChildProcess;
let proxy: http.Server;
const port = 19_500 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://127.0.0.1:${remotePort}`;
const guestPort = remotePort + 2;
const LAN_HOST = "lan.superhive.test";
const lanOrigin = `http://${LAN_HOST}:${guestPort}`;
/** 通知标题前的服务器名：对方 Hive 汇报的名字（默认 SuperHive）加地址 */
const LABEL = `SuperHive (${LAN_HOST}:${guestPort})`;
/** 访客用的名字：加入时就用本机现在的名字（enterRoom 填的） */
const GUEST = "smoke";

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

/** 转给对方 Hive，带上 X-Forwarded-For（WebSocket 也转）：对方当这是别处来的访客 */
function startGuestProxy(): Promise<http.Server> {
  const forwarded = { "x-forwarded-for": "203.0.113.5" };
  const server = http.createServer((request, response) => {
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: remotePort,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, ...forwarded },
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  server.on("upgrade", (request, socket, head) => {
    const upstream = net.connect(remotePort, "127.0.0.1", () => {
      const headers = { ...request.headers, ...forwarded };
      upstream.write(
        `${request.method} ${request.url} HTTP/1.1\r\n${Object.entries(headers)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
          .join("\r\n")}\r\n\r\n`,
      );
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return new Promise((resolve) => server.listen(guestPort, "127.0.0.1", () => resolve(server)));
}

/** 对方 Hive 的房主接口（直接连它是本机房主） */
async function ownerApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const meta = (await (await fetch(`${remoteOrigin}/api/meta`)).json()) as { joinToken: string };
  const response = await fetch(`${remoteOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${meta.joinToken}` },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  expect(response.ok, `${pathname} ${response.status}`).toBe(true);
  return (await response.json()) as T;
}

/** 以房主 bob 的身份在对方房间里说话 */
async function bobIn(roomId: string) {
  const meta = (await (await fetch(`${remoteOrigin}/api/meta`)).json()) as { joinToken: string };
  const socket = new WebSocket(`${remoteOrigin.replace(/^http/, "ws")}/ws`);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  const joined = new Promise<void>((resolve) => {
    socket.addEventListener("message", (event) => {
      if (JSON.parse(String(event.data)).type === "room.snapshot") resolve();
    });
  });
  socket.send(
    JSON.stringify({
      type: "participant.join",
      username: "bob",
      participantType: "human",
      roomId,
      token: meta.joinToken,
    }),
  );
  await joined;
  let count = 0;
  return {
    say: (content: string) =>
      socket.send(
        JSON.stringify({
          type: "message.send",
          clientMessageId: `m-${Date.now()}-${(count += 1)}`,
          content,
        }),
      ),
    close: () => socket.close(),
  };
}

/** 主进程里弹过的系统通知（标题、正文），见 beforeAll 里装的记录 */
const shownNotices = () =>
  app.evaluate(
    () =>
      (globalThis as { __smokeNotices?: Array<{ title: string; body: string }> }).__smokeNotices ??
      [],
  );

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-notify-"));
  const superhive = path.join(desktopDir, ".stage/app/superhive");
  remote = spawn(process.execPath, [path.join(superhive, "dist/server/index.js")], {
    env: smokeEnv({
      HIVE_HOST: "127.0.0.1",
      HIVE_PORT: String(remotePort),
      HIVE_DATABASE: path.join(remoteDir, "hive.sqlite"),
      HIVE_STATIC_DIR: path.join(superhive, "web"),
      HIVE_LOCAL_AGENTS: "0",
      // 不在真实局域网上广播、扫描
      HIVE_NEARBY: "0",
    }),
    stdio: "ignore",
  });
  await waitFor(async () => (await fetch(`${remoteOrigin}/health`)).ok);
  proxy = await startGuestProxy();

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-notify-"));
  // 不读这台机器真实的 ~/.superhive/remote-joins
  joinsDir = mkdtempSync(path.join(os.tmpdir(), "superhive-notify-joins-"));
  app = await electron.launch({
    args: [`--host-resolver-rules=MAP ${LAN_HOST} 127.0.0.1`, path.join(desktopDir, ".stage/app")],
    env: smokeEnv({
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      SUPERHIVE_TELEMETRY: "0",
      HIVE_NO_OPEN: "1",
      HIVE_NEARBY: "0",
      HIVE_REMOTE_JOINS_DIR: joinsDir,
    }),
  });
  // 记下主进程每次弹的系统通知，照常弹出去
  await app.evaluate(({ Notification }) => {
    const notices: Array<{ title: string; body: string }> = [];
    const instances: unknown[] = [];
    Object.assign(globalThis, { __smokeNotices: notices, __smokeInstances: instances });
    const show = Notification.prototype.show;
    Notification.prototype.show = function (this: InstanceType<typeof Notification>) {
      notices.push({ title: this.title, body: this.body });
      instances.push(this);
      return show.call(this);
    };
  });
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith(`http://127.0.0.1:${port}`));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page);
});

test.afterAll(async () => {
  await Promise.race([app?.close(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  remote?.kill();
  proxy?.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
  rmSync(joinsDir, { recursive: true, force: true });
});

test("someone else's server on a LAN http address: the app shows its notifications for the page", async () => {
  test.setTimeout(180_000);
  await ownerApi("/api/rooms", { method: "POST", body: { id: "kx001", name: "设计评审" } });
  const generalInvite = await ownerApi<{ token: string }>("/api/rooms/general/invites", {
    method: "POST",
    body: { expiresInMinutes: 60 },
  });
  const designInvite = await ownerApi<{ token: string }>("/api/rooms/kx001/invites", {
    method: "POST",
    body: { expiresInMinutes: 60 },
  });

  // 访客从侧栏「加入别人的房间」粘贴局域网 http 地址的邀请链接加入
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const panel = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await panel
    .getByRole("textbox")
    .first()
    .fill(`${lanOrigin}/#general?invite=${generalInvite.token}`);
  // 名字收着，就用本机现在的名字
  await expect(panel.getByText(GUEST, { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: /^(加入|Join)$/ }).click();
  await expect(panel).toHaveCount(0, { timeout: 30_000 });

  let other: Page | undefined;
  await waitFor(async () => {
    other = app.windows().find((win) => !win.isClosed() && win.url().startsWith(lanOrigin));
    return Boolean(other);
  });
  await expect(other!.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  // 这一页不是安全页面，自己的通知权限是 denied；User-Agent 里看得到客户端替它弹
  expect(
    await other!.evaluate(() => ({
      secure: window.isSecureContext,
      permission: Notification.permission,
      toast: navigator.userAgent.includes("SuperHiveRemote/1"),
      preload: "superhiveDesktop" in window,
    })),
  ).toEqual({ secure: false, permission: "denied", toast: true, preload: false });

  // 同一个访客身份再进 kx001：页面侧栏多出这个房间，汇报给主进程（等页面连上，「多了一个房间」是推给开着的连接的）
  await expect(other!.getByText(/^(Hive 已在线|Hive is online)$/)).toBeAttached({
    timeout: 30_000,
  });
  const guestToken = await other!.evaluate(() => localStorage.getItem("superhive.guest-token"));
  const added = await fetch(`http://127.0.0.1:${guestPort}/api/invites/redeem`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: designInvite.token,
      username: GUEST,
      currentToken: guestToken,
    }),
  });
  expect(added.status).toBe(200);
  const remoteRooms = () =>
    page.evaluate(async (origin) => {
      const servers = await (
        window as unknown as {
          superhiveDesktop: {
            remote: { list(): Promise<Array<{ origin: string; rooms: { id: string }[] }>> };
          };
        }
      ).superhiveDesktop.remote.list();
      return (servers.find((server) => server.origin === origin)?.rooms ?? []).map(
        (room) => room.id,
      );
    }, lanOrigin);
  await expect.poll(remoteRooms, { timeout: 20_000 }).toContain("kx001");

  // 人没在看：把主窗口缩到 Dock 里
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.minimize();
  });
  // 主进程这边：没有窗口有焦点（主进程按这个判断人在不在看）
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isFocused()),
      ),
    )
    .toBe(false);
  // 页面这边：Playwright 会模拟焦点，document.hasFocus() 一直是 true，这里照真实情况改成没焦点
  // （「可见但没焦点算没在看」在 attention-alerts / use-room-connection 的单元测试里测）
  await other!.evaluate(() => {
    document.hasFocus = () => false;
  });

  // 别的房间（kx001）里 @ 访客：对方 Server 推 mention，页面交给客户端弹
  const bob = await bobIn("kx001");
  bob.say(`@${GUEST} 帮我看一下这张图`);
  await expect.poll(shownNotices, { timeout: 20_000 }).toContainEqual({
    title: `${LABEL} · bob 在 # 设计评审 提到了你`,
    body: `@${GUEST} 帮我看一下这张图`,
  });

  // 当前房间（general）里 @ 访客也一样
  const bobHere = await bobIn("general");
  bobHere.say(`@${GUEST} general 这边也看下`);
  await expect.poll(shownNotices, { timeout: 20_000 }).toContainEqual({
    title: `${LABEL} · bob 在 SuperHive 提到了你`,
    body: `@${GUEST} general 这边也看下`,
  });

  // 点 kx001 那条通知：主进程打开那个房间
  await app.evaluate(() => {
    const { __smokeNotices: notices, __smokeInstances: instances } = globalThis as unknown as {
      __smokeNotices: Array<{ title: string }>;
      __smokeInstances: Array<{ emit(event: string): void }>;
    };
    const index = notices.findIndex((notice) => notice.title.includes("设计评审"));
    instances[index]!.emit("click");
  });
  await expect.poll(() => other!.url(), { timeout: 15_000 }).toContain("#kx001");

  // 侧栏菜单里关掉这台服务器的通知：再 @ 也不弹
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.minimize();
  });
  await page.evaluate(
    (origin) =>
      (
        window as unknown as {
          superhiveDesktop: { remote: { setNotify(o: string, on: boolean): Promise<boolean> } };
        }
      ).superhiveDesktop.remote.setNotify(origin, false),
    lanOrigin,
  );
  const before = (await shownNotices()).length;
  bobHere.say(`@${GUEST} 关掉以后不该弹`);
  await other!.waitForTimeout(3_000);
  expect((await shownNotices()).length).toBe(before);
  bob.close();
  bobHere.close();
});

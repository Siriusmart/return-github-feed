/**
 * 房主用另一台电脑上的客户端，以房主身份打开自己的服务器（mac-book #837）：
 * - 这台客户端已经用邀请链接在那边当了访客；房主在 Server 那台电脑上「在其他设备登录 → 显示登录二维码 → 复制链接」，
 *   贴进客户端的「加入别人的房间」：面板认出是房主登录链接，名字不让用当访客时的那个，点「以房主身份打开」；
 * - 客户端在主进程里拿票换成房主设备，换掉访客身份，打开的页面是房主；票不进页面地址、不进打开过的服务器列表；
 *   页面重新载入还是房主；同一个链接再贴一次，面板说已经是房主（票没再用）；
 * - 设了房主密码时：访客会话还在，页面直接进房间、没有「房主登录」；右键「忘掉这个服务器」以后再打开地址，
 *   「需要邀请」页上的「房主登录」能输密码。
 * 「局域网地址」和 remote-notify.smoke 一样：lan.superhive.test 经 host-resolver-rules 指到本机，再经一个加
 * X-Forwarded-For 的代理连对方 Hive，对方把客户端当成别处来的。对方 Hive 的 HOME、数据库都在临时目录里。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, shotDir, smokeEnv } from "./flows.js";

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
/** 客户端本机的名字，也是用邀请加入时的访客名字（加入时就用本机现在的名字） */
const GUEST = "smoke";
const PASSWORD = "owner-pass-1234";

test.describe.configure({ mode: "serial" });

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

/** 转给对方 Hive，带上 X-Forwarded-For（WebSocket 也转）：对方当这是别处来的 */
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

function remoteLocalSecret(): string {
  return readFileSync(path.join(remoteDir, "local-secret"), "utf8").trim();
}

/** 在对方 Hive 那台电脑上点的（本机会话的房主口令，和那边的网页一样） */
async function hostApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const session = (await (
    await fetch(`${remoteOrigin}/api/local/session`, {
      headers: { "x-hive-owner": remoteLocalSecret() },
    })
  ).json()) as {
    ownerToken: string;
  };
  const response = await fetch(`${remoteOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json", "x-hive-owner": session.ownerToken },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  expect(response.ok, `${pathname} ${response.status}`).toBe(true);
  return (await response.json()) as T;
}

async function invite(roomId = "general"): Promise<string> {
  const meta = (await (
    await fetch(`${remoteOrigin}/api/meta`, {
      headers: { "x-hive-owner": remoteLocalSecret() },
    })
  ).json()) as { joinToken: string };
  const response = await fetch(`${remoteOrigin}/api/rooms/${roomId}/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${meta.joinToken}` },
    body: JSON.stringify({ expiresInMinutes: 60 }),
  });
  return ((await response.json()) as { token: string }).token;
}

async function openJoinPanel(link: string) {
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const panel = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await panel.getByRole("textbox").first().fill(link);
  return panel;
}

/** 对方页面（嵌在主窗口里，或单独的窗口） */
async function remotePage(): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app.windows().find((win) => !win.isClosed() && win.url().startsWith(lanOrigin));
    return Boolean(found);
  });
  return found!;
}

/** 对方页面里存的身份，和拿它去问对方「我是谁」 */
async function identityOf(other: Page) {
  return other.evaluate(async () => {
    const guest = localStorage.getItem("superhive.guest-token");
    const owner = localStorage.getItem("superhive.owner-token");
    const response = await fetch("/api/access", {
      headers: guest || owner ? { Authorization: `Bearer ${guest ?? owner}` } : {},
    });
    return {
      guest: Boolean(guest),
      ownerDevice: (owner ?? "").startsWith("hod_"),
      username: localStorage.getItem("superhive.username"),
      role: ((await response.json()) as { role: string }).role,
    };
  });
}

const remoteServersFile = () =>
  readFileSync(path.join(dataDir, "desktop-user-data", "remote-servers.json"), "utf8");

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-owner-login-"));
  const superhive = path.join(desktopDir, ".stage/app/superhive");
  remote = spawn(process.execPath, [path.join(superhive, "dist/server/index.js")], {
    env: smokeEnv({
      // 对方 Hive 开着本机 Agent 管理（「在其他设备登录」要用），家目录放在临时目录里，不碰这台机器的 ~/.superhive
      HOME: remoteDir,
      USERPROFILE: remoteDir,
      HIVE_HOST: "127.0.0.1",
      HIVE_PORT: String(remotePort),
      HIVE_DATABASE: path.join(remoteDir, "hive.sqlite"),
      HIVE_STATIC_DIR: path.join(superhive, "web"),
      HIVE_REMOTE_JOINS_DIR: path.join(remoteDir, "remote-joins"),
      HIVE_NEARBY: "0",
      SUPERHIVE_TELEMETRY: "0",
    }),
    stdio: "ignore",
  });
  await waitFor(async () => (await fetch(`${remoteOrigin}/health`)).ok);
  proxy = await startGuestProxy();

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-owner-login-"));
  joinsDir = mkdtempSync(path.join(os.tmpdir(), "superhive-owner-login-joins-"));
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
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith(`http://127.0.0.1:${port}`));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page, GUEST);

  // 先用邀请链接当上访客（mac-book 当时就是这样进去的）
  const panel = await openJoinPanel(`${lanOrigin}/#general?invite=${await invite()}`);
  await panel.getByRole("button", { name: /^(加入|Join)$/ }).click();
  await expect(panel).toHaveCount(0, { timeout: 30_000 });
  const other = await remotePage();
  await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  expect(await identityOf(other)).toMatchObject({ guest: true, role: "guest", username: GUEST });
});

test.afterAll(async () => {
  await Promise.race([app?.close(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  remote?.kill();
  proxy?.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
  rmSync(joinsDir, { recursive: true, force: true });
});

test("a guest pastes the owner sign-in link into Join someone else's room and becomes the owner", async () => {
  test.setTimeout(180_000);
  // Server 那台电脑上：「在其他设备登录 → 显示登录二维码 → 复制链接」（地址是局域网地址）
  const pair = await hostApi<{ url: string }>("/api/local/owner-devices/pair", {
    method: "POST",
    body: { origin: lanOrigin },
  });
  expect(pair.url).toMatch(new RegExp(`^${lanOrigin}/\\?login=hop_`));
  const ticket = new URL(pair.url).searchParams.get("login")!;

  const panel = await openJoinPanel(pair.url);
  await expect(panel.getByText(/的房主登录链接。这台电脑现在在那边是访客 smoke/)).toBeVisible({
    timeout: 20_000,
  });
  const name = panel.getByRole("textbox", { name: /^你在那边用的名字/ });
  await expect(name).toHaveValue("");
  const open = panel.getByRole("button", { name: "以房主身份打开" });
  await expect(open).toBeDisabled();
  // 当访客时的名字：用它进去还算访客，点不了
  await name.fill(GUEST);
  await expect(open).toBeDisabled();
  await name.fill("rd");
  await panel.screenshot({ path: path.join(shotDir, "owner-login-panel.png") });
  await open.click();
  await expect(panel).toHaveCount(0, { timeout: 30_000 });

  const other = await remotePage();
  await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  expect(await identityOf(other)).toEqual({
    guest: false,
    ownerDevice: true,
    username: "rd",
    role: "owner",
  });
  // 票没进页面地址，也没记进打开过的服务器列表
  expect(other.url()).not.toContain("login=");
  expect(remoteServersFile()).not.toContain(ticket);
  expect(remoteServersFile()).not.toContain("login=");
  // Server 那边多了一台房主设备，名字是「系统 · SuperHive」
  const { devices } = await hostApi<{ devices: Array<{ name: string; source: string }> }>(
    "/api/local/owner-devices",
  );
  expect(devices).toEqual([expect.objectContaining({ source: "pair" })]);
  expect(devices[0]!.name).toMatch(/^(Mac|Windows|Linux) · SuperHive$/);

  // 侧栏照样列出那台服务器的房间（房主页面也汇报）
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
  await expect.poll(remoteRooms, { timeout: 20_000 }).toContain("general");

  // 重新载入还是房主
  await other.reload();
  await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  expect(await identityOf(other)).toMatchObject({ role: "owner", username: "rd" });

  // 同一个链接再贴一次：已经是房主，直接打开，票不再用
  const again = await openJoinPanel(pair.url);
  await expect(again.getByText("你是这台 Hive 的房主，会直接打开。")).toBeVisible({
    timeout: 20_000,
  });
  await again.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
});

test("with an owner password: forget the server, open its address, and sign in as owner on the page", async () => {
  test.setTimeout(180_000);
  await hostApi("/api/local/owner-password", { method: "PUT", body: { password: PASSWORD } });
  // 回到访客：忘掉这个服务器（右键「忘掉这个服务器…」做的就是这个），再用邀请链接加入
  const forget = () =>
    page.evaluate(
      (origin) =>
        (
          window as unknown as {
            superhiveDesktop: { remote: { remove(origin: string): Promise<boolean> } };
          }
        ).superhiveDesktop.remote.remove(origin),
      lanOrigin,
    );
  expect(await forget()).toBe(true);
  const join = await openJoinPanel(`${lanOrigin}/#general?invite=${await invite()}`);
  // 换成房主时，Server 上原来那个访客会话没被收回（只是这台客户端不再用它）：smoke 这个名字还占着，换个名字
  await join.getByRole("button", { name: "改名" }).click({ timeout: 20_000 });
  await join.getByRole("textbox", { name: /^你在对方房间里的名字/ }).fill("visitor");
  await join.getByRole("button", { name: /^(加入|Join)$/ }).click();
  await expect(join).toHaveCount(0, { timeout: 30_000 });
  let other = await remotePage();
  await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  // 访客会话还在：页面直接进房间，没有「需要邀请」页，也就没有「房主登录」
  expect(await identityOf(other)).toMatchObject({ role: "guest" });
  await expect(other.getByRole("button", { name: "房主登录" })).toHaveCount(0);

  // 忘掉以后打开服务器地址：「需要邀请」页上点「房主登录」输密码
  expect(await forget()).toBe(true);
  const address = await openJoinPanel(`${lanOrigin}/`);
  await expect(
    address.getByText("链接里没有邀请。打开后，对方的服务器会要求邀请或登录。"),
  ).toBeVisible({ timeout: 20_000 });
  await address.getByRole("button", { name: "打开" }).click();
  await expect(address).toHaveCount(0, { timeout: 30_000 });
  other = await remotePage();
  await other.getByRole("button", { name: "房主登录" }).click({ timeout: 30_000 });
  await other.getByLabel("房主密码").fill(PASSWORD);
  await other.getByRole("button", { name: "以房主身份进入" }).click();
  // 忘掉时名字也清了：页面问名字
  await enterRoom(other, "rd");
  expect(await identityOf(other)).toMatchObject({ role: "owner", username: "rd", guest: false });
});

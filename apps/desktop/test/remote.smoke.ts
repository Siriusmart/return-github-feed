/**
 * 加入别人的房间：本机页面经桌面端打开另一个 Hive，对方的页面嵌在主窗口右边（WebContentsView，不是单独的窗口）、
 * 拿不到桌面端能力；superhive:// 链接弹出同一个面板，点了才打开；忘掉后那一页收掉。连不上时嵌着的和单独的窗口里
 * 都换成本地出错页。邀请链接在面板里填好名字点一次「加入」就进去，对方页面上不用再填名字。
 * 侧栏里的房间、点房间切换、「在新窗口打开」见 remote-rooms.smoke.ts。
 * 「别人的 Hive」用同一个桌面端包里的 Server 再起一份（独立端口和数据目录）。直接连它算本机（房主）；
 * 要当访客，经一个加了 X-Forwarded-For 的小代理去连（Server 把转发来的请求当别处来的）。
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
import { desktopDir, enterRoom, shotDir, smokeEnv } from "./flows.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let remote: ChildProcess;
const port = 18_700 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;
/** 经代理连对方：对方当这是别处来的访客 */
const guestPort = remotePort + 2;
const guestOrigin = `http://localhost:${guestPort}`;
let proxy: http.Server;

/** 转给对方 Hive，带上 X-Forwarded-For（WebSocket 也转） */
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

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-smoke-"));
  const superhive = path.join(desktopDir, ".stage/app/superhive");
  remote = spawn(process.execPath, [path.join(superhive, "dist/server/index.js")], {
    env: smokeEnv({
      HIVE_HOST: "127.0.0.1",
      HIVE_PORT: String(remotePort),
      HIVE_DATABASE: path.join(remoteDir, "hive.sqlite"),
      HIVE_STATIC_DIR: path.join(superhive, "web"),
      HIVE_LOCAL_AGENTS: "0",
    }),
    stdio: "ignore",
  });
  await waitFor(async () => (await fetch(`${remoteOrigin}/health`)).ok);
  proxy = await startGuestProxy();

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-smoke-"));
  app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: smokeEnv({
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      HIVE_NO_OPEN: "1",
    }),
  });
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith("http://127.0.0.1:"));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page);
});

test.afterAll(async () => {
  await app?.close();
  proxy?.close();
  remote?.kill();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
});

async function remoteWindow(origin: string = remoteOrigin): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app.windows().find((win) => !win.isClosed() && win.url().startsWith(origin));
    return Boolean(found);
  });
  return found!;
}

const windowTitles = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()));

test("pasting someone else's link opens their room on the right of the main window without desktop powers", async () => {
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const dialog = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await dialog.getByRole("textbox").fill(`${remoteOrigin}/#general`);
  // 客户端先去对方那边查：直接连它的是本机，算房主，直接打开
  await expect(dialog).toContainText(/你是这台 Hive 的房主|You're the owner of this Hive/);
  await expect(dialog).toContainText(/这个窗口里|in this window/);
  await page.screenshot({ path: path.join(shotDir, "remote-paste.png") });
  await dialog.getByRole("button", { name: /^(打开|Open)$/ }).click();

  const other = await remoteWindow();
  await other.waitForLoadState("domcontentloaded");
  // 对方的页面拿不到终端、选文件这些本机能力
  expect(await other.evaluate(() => "superhiveDesktop" in window)).toBe(false);
  expect(await page.evaluate(() => "superhiveDesktop" in window)).toBe(true);
  // 不开单独的窗口：嵌在主窗口里，本机页面右边换成它
  expect(await windowTitles()).toHaveLength(1);
  expect(other.url()).toContain("superhive-embed=");
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await other.screenshot({ path: path.join(shotDir, "remote-window.png") });
});

test("superhive:// links open the room too, and forgetting a server closes it", async () => {
  const other = await remoteWindow();
  // 对方页面自己没了：从主窗口上拿下来，右边切回本机房间
  await other.close();
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);
  // 主窗口在：确认在网页里弹（和主题一致），不弹系统对话框。记下有没有人调系统对话框
  await app.evaluate(({ dialog }) => {
    const seen: string[] = [];
    (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs = seen;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string };
      seen.push(options.message);
      return { response: 1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const joinLink = `superhive://join?url=${encodeURIComponent(`${remoteOrigin}/#general`)}`;
  const openLink = () =>
    app.evaluate(({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    }, joinLink);
  // 链接唤起的是「加入别人的房间」面板，链接填好，写明是哪台服务器、哪个房间
  const panel = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  // 第一次点取消：什么都不做
  await openLink();
  await expect(panel).toContainText(/这是从链接打开的|This was opened from a link/);
  await expect(panel).toContainText(`localhost:${remotePort}`);
  await expect(panel).toContainText("# general");
  await page.screenshot({ path: path.join(shotDir, "remote-join-confirm.png") });
  await panel.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(app.windows().some((window) => window.url().startsWith(remoteOrigin))).toBe(false);
  // 第二次点打开：打开对方的页面
  await openLink();
  await panel.getByRole("button", { name: /^(打开|Open)$/ }).click();
  await remoteWindow();
  expect(
    await app.evaluate(() => (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs),
  ).toEqual([]);

  // 带 Agent 加入的链接让本机页面弹出选 Agent 的对话框
  await app.evaluate(
    ({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    },
    `superhive://agent-join?server=${encodeURIComponent(remoteOrigin)}&room=general&name=guest-bot&token=hvs_abcdefgh1234`,
  );
  const agentDialog = page.getByRole("dialog", { name: /带 Agent 加入|Bring an agent/ });
  await expect(agentDialog).toContainText("guest-bot");
  await page.screenshot({ path: path.join(shotDir, "remote-agent-join.png") });
  await agentDialog.getByRole("button", { name: /^(关闭|Close)$/ }).click();

  // 忘掉这个服务器：那一页收掉，右边切回本机房间
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await page.evaluate(
    (origin) =>
      (
        window as unknown as {
          superhiveDesktop: { remote: { remove(o: string): Promise<boolean> } };
        }
      ).superhiveDesktop.remote.remove(origin),
    remoteOrigin,
  );
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith(remoteOrigin)));
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);
});

test("an invite link joins in one click from the panel: no second name prompt on their page", async () => {
  // 对方房主发一个邀请（直接连它是本机房主，接入令牌从 /api/meta 拿）
  const meta = (await (await fetch(`${remoteOrigin}/api/meta`)).json()) as { joinToken: string };
  const created = (await (
    await fetch(`${remoteOrigin}/api/rooms/general/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${meta.joinToken}` },
      body: JSON.stringify({ expiresInMinutes: 60 }),
    })
  ).json()) as { token: string };
  expect(created.token).toMatch(/^hvi_/);
  const invite = `${guestOrigin}/#general?invite=${created.token}`;
  await app.evaluate(
    ({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    },
    `superhive://join?url=${encodeURIComponent(invite)}`,
  );
  const panel = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await expect(panel).toContainText(`localhost:${guestPort}`);
  await expect(panel).toContainText("# ");
  await expect(panel).toContainText(/到期|Expires/);
  const name = panel.getByRole("textbox", { name: /你在对方房间里的名字|Your name in their room/ });
  await name.fill("smoke-guest");
  await expect(panel.getByRole("button", { name: /^(加入|Join)$/ })).toBeEnabled();
  // 等弹窗淡入、按钮从「查询中」变过来的过渡走完再截
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shotDir, "remote-join-panel.png") });
  // 没点「加入」之前什么都没做
  expect(app.windows().some((win) => win.url().startsWith(guestOrigin))).toBe(false);
  await panel.getByRole("button", { name: /^(加入|Join)$/ }).click();
  await expect(panel).toHaveCount(0, { timeout: 30_000 });

  const other = await remoteWindow(guestOrigin);
  // 打开的地址不带邀请；对方页面直接进房间，不再问名字
  await waitFor(async () => !other.url().includes("invite="));
  await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
  await expect(other.getByRole("textbox", { name: /你的用户名|Your username/ })).toHaveCount(0);
  expect(await other.evaluate(() => localStorage.getItem("superhive.username"))).toBe(
    "smoke-guest",
  );
  expect(await other.evaluate(() => localStorage.getItem("superhive.guest-token"))).toMatch(
    /^hvs_/,
  );
  await other.screenshot({ path: path.join(shotDir, "remote-joined.png") });

  // 再点同一个邀请链接：认出已经是这个房间的访客，不再填名字
  await app.evaluate(
    ({ app: electronApp }, url) => {
      electronApp.emit("open-url", { preventDefault() {} }, url);
    },
    `superhive://join?url=${encodeURIComponent(invite)}`,
  );
  await expect(panel).toContainText(/smoke-guest/);
  await expect(
    panel.getByRole("textbox", { name: /你在对方房间里的名字|Your name in their room/ }),
  ).toHaveCount(0);
  await panel.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await page.evaluate(
    (origin) =>
      (
        window as unknown as {
          superhiveDesktop: { remote: { remove(o: string): Promise<boolean> } };
        }
      ).superhiveDesktop.remote.remove(origin),
    guestOrigin,
  );
});

test("an unreachable server shows an error page in place instead of a system dialog", async () => {
  // 一个没人监听的端口
  const deadOrigin = `http://127.0.0.1:${remotePort + 1}`;
  const errorPage = async () => {
    let found: Page | undefined;
    await waitFor(async () => {
      for (const win of app.windows()) {
        if (win.isClosed() || !win.url().startsWith("data:")) continue;
        if (await win.getByRole("alert").isVisible()) found = win;
      }
      return Boolean(found);
    });
    return found!;
  };
  const desktopRemote = (method: "open" | "openWindow" | "remove", value: string) =>
    page.evaluate(
      ({ method, value }) =>
        (
          window as unknown as {
            superhiveDesktop: { remote: Record<string, (value: string) => Promise<boolean>> };
          }
        ).superhiveDesktop.remote[method]!(value),
      { method, value },
    );
  // 放在主窗口右边的：出错页就在右边那块里
  await desktopRemote("open", `${deadOrigin}/#general`);
  const embedded = await errorPage();
  const alert = embedded.getByRole("alert");
  await expect(alert).toContainText(/连不上 127\.0\.0\.1:\d+|Couldn't reach 127\.0\.0\.1:\d+/);
  await expect(alert).toContainText("ERR_CONNECTION_REFUSED");
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await embedded.screenshot({ path: path.join(shotDir, "remote-unreachable.png") });
  expect(
    await app.evaluate(() => (globalThis as { __nativeDialogs?: string[] }).__nativeDialogs),
  ).toEqual([]);
  // 「重试」还是连不上：仍停在出错页
  await alert.getByRole("button", { name: /^(重试|Retry)$/ }).click();
  await embedded.waitForTimeout(800);
  await expect(embedded.getByRole("alert")).toBeVisible();
  // 「关闭」收掉这一页，右边切回本机房间
  await embedded
    .getByRole("alert")
    .getByRole("button", { name: /^(关闭|Close)$/ })
    .click();
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith("data:")));
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);

  // 「在新窗口打开」的：出错页在那个窗口里，窗口标题仍写明是哪台服务器，「关闭」关掉窗口
  await desktopRemote("openWindow", `${deadOrigin}/#general`);
  const separate = await errorPage();
  await expect(separate.getByRole("alert")).toContainText("ERR_CONNECTION_REFUSED");
  await expect.poll(windowTitles).toContainEqual(`SuperHive — 127.0.0.1:${remotePort + 1}`);
  await separate
    .getByRole("alert")
    .getByRole("button", { name: /^(关闭|Close)$/ })
    .click();
  await waitFor(async () => !app.windows().some((win) => win.url().startsWith("data:")));
  await expect.poll(windowTitles).toHaveLength(1);
  // 本机页面仍能拿到桌面端能力，忘掉这个服务器
  await desktopRemote("remove", deadOrigin);
});

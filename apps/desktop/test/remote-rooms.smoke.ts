/**
 * 本机侧栏里别人服务器上的房间：
 * - 对方的页面把房间汇报给主进程，你进得去的并进本机「房间列表」（名字右边带对方 Hive 的标签），
 *   带未读、有人 @ 你的标记；
 * - 点侧栏的房间：本机的左侧栏不变，右边（对话和右侧栏）换成那个房间——对方的页面嵌在主窗口里（WebContentsView，
 *   每个服务器一个，切回本机房间只藏起来不销毁，页面不重新载入），这一行标成当前房间；点系统通知走的也是这条通道；
 * - 右键「在新窗口打开」照旧开单独的窗口；
 * - 用接入命令带进第三个房间的 Agent 并在你进得去的那一行下面；忘掉这个服务器后它留在最下面「别人的服务器」里，
 *   点了打开设置里对应那一行。
 * - 主窗口已经没了、单独的窗口随后关掉：主进程不抛异常、不弹报错框；开着别人的页面时退出也很快退干净。
 * 「别人的 Hive」用同一个桌面端包里的 Server 再起一份（独立端口和数据目录），从本机打开时是房主，能看到多个房间。
 * 截图 remote-rooms-*.png：主窗口的截图是本机页面加上嵌着的对方页面拼起来的（见 mainShot）。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, shotDir, smokeEnv } from "./flows.js";
import { ROOMS_OPEN_MIN_GAP_MS } from "../src/remote-rooms.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let joinsDir: string;
let remote: ChildProcess;
const port = 19_100 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;
/** 同一个对方服务器的另一个地址：桌面端按 origin 区分，算另一个服务器 */
const secondOrigin = `http://127.0.0.1:${remotePort}`;
const localOrigin = `http://127.0.0.1:${port}`;

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
}

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-rooms-"));
  joinsDir = mkdtempSync(path.join(os.tmpdir(), "superhive-remote-joins-"));
  const superhive = path.join(desktopDir, ".stage/app/superhive");
  remote = spawn(process.execPath, [path.join(superhive, "dist/server/index.js")], {
    env: smokeEnv({
      HIVE_HOST: "127.0.0.1",
      HIVE_PORT: String(remotePort),
      HIVE_DATABASE: path.join(remoteDir, "hive.sqlite"),
      HIVE_STATIC_DIR: path.join(superhive, "web"),
      HIVE_LOCAL_AGENTS: "0",
      // 模拟的「对方 Hive」在这个用例里刻意以本机裸地址按房主身份打开；本机桌面端自己的 Hive 仍走默认密钥鉴权
      HIVE_TRUST_LOOPBACK: "1",
    }),
    stdio: "ignore",
  });
  await waitFor(async () => (await fetch(`${remoteOrigin}/health`)).ok);

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-rooms-"));
  app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: smokeEnv({
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      SUPERHIVE_TELEMETRY: "0",
      // 带 Agent 进别人房间的那份清单放临时目录，不碰 ~/.superhive
      HIVE_REMOTE_JOINS_DIR: joinsDir,
      HIVE_NO_OPEN: "1",
    }),
  });
  const deadline = Date.now() + 60_000;
  while (!page && Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().startsWith(localOrigin));
    if (found) page = found;
    else await app.waitForEvent("window", { timeout: 5_000 }).catch(() => undefined);
  }
  await enterRoom(page, "smoke");
});

test.afterAll(async () => {
  // 用例中途挂了时带进去的 Agent 还在（后台进程不随桌面端退出）：先让它退出，不留进程
  const cleanupErrors: string[] = [];
  const unexpectedHttpStatuses: string[] = [];
  if (dataDir) {
    try {
      const botLeave = await localApi(
        `/api/local/remote-joins/${encodeURIComponent("smoke-bot")}?leave=1`,
        { method: "DELETE" },
      );
      if (botLeave.status !== 200 && botLeave.status !== 404) {
        unexpectedHttpStatuses.push(
          `leave smoke-bot -> ${botLeave.status}: ${JSON.stringify(botLeave.body)}`,
        );
      }
      const listed = await localApi<{ joins?: { id: string }[] }>("/api/local/remote-joins");
      if (listed.status !== 200) {
        unexpectedHttpStatuses.push(
          `list remote-joins -> ${listed.status}: ${JSON.stringify(listed.body)}`,
        );
      } else {
        for (const join of Array.isArray(listed.body.joins) ? listed.body.joins : []) {
          const res = await localApi(
            `/api/local/remote-joins/${encodeURIComponent(join.id)}?leave=1`,
            { method: "DELETE" },
          );
          if (res.status !== 200 && res.status !== 404) {
            unexpectedHttpStatuses.push(
              `leave ${join.id} -> ${res.status}: ${JSON.stringify(res.body)}`,
            );
          }
        }
      }
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const allCleanupErrors = [...unexpectedHttpStatuses, ...cleanupErrors];
  if (allCleanupErrors.length > 0) {
    console.warn(`[remote-rooms.smoke] afterAll cleanup failed: ${allCleanupErrors.join("; ")}`);
  }
  // 等一会儿等不到 app.close() 就结束这个测试起的进程树（只在超时了才这样做）
  let closed = false;
  await Promise.race([
    app?.close().then(() => {
      closed = true;
    }),
    new Promise((resolve) => setTimeout(resolve, 15_000)),
  ]);
  // 已经关掉了就不再去问它的进程（连接没了，process() 会抛）
  const pid = closed ? undefined : app?.process().pid;
  if (pid) killTree(pid);
  remote?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  if (remoteDir) rmSync(remoteDir, { recursive: true, force: true });
  if (joinsDir) rmSync(joinsDir, { recursive: true, force: true });
  // 开着别人的页面（嵌着的、单独的窗口）也要很快退出：以前留着它们时主进程在 will-quit 之后卡住
  expect(unexpectedHttpStatuses).toEqual([]);
  if (app) expect(closed).toBe(true);
});

async function remoteApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${remoteOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as T };
}

function readLocalSecret(): string {
  return readFileSync(path.join(dataDir, "local-secret"), "utf8").trim();
}

/** 本机 Server 上以房主身份调 /api/local/*（带 local-secret 换房主口令） */
async function localApi<T = Record<string, unknown>>(
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const secret = readLocalSecret();
  const sessionResponse = await fetch(`${localOrigin}/api/local/session`, {
    headers: { "x-hive-owner": secret },
  });
  if (!sessionResponse.ok) {
    throw new Error(`/api/local/session failed: ${sessionResponse.status}`);
  }
  const session = (await sessionResponse.json()) as {
    ownerToken?: string;
  };
  if (!session.ownerToken) {
    throw new Error(`/api/local/session returned no ownerToken: ${JSON.stringify(session)}`);
  }
  const response = await fetch(`${localOrigin}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      "x-hive-owner": session.ownerToken,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as T };
}

/** 另开一个连接，以别人的名义在对方房间里说话（Node 自带的 WebSocket） */
async function anotherMember(username: string, roomId: string, token: string) {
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
    JSON.stringify({ type: "participant.join", username, participantType: "human", roomId, token }),
  );
  await joined;
  return {
    say: (content: string) =>
      socket.send(
        JSON.stringify({ type: "message.send", clientMessageId: `m-${Date.now()}`, content }),
      ),
    close: () => socket.close(),
  };
}

/** 结束这个测试自己起的 Electron 进程树（只在 app.close() 没等到时用）：按父子关系找，不按命令行匹配 */
function killTree(pid: number): void {
  let children: number[] = [];
  try {
    children = execFileSync("ps", ["-axo", "pid,ppid"], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts[1] === String(pid))
      .map((parts) => Number(parts[0]));
  } catch {
    // ps 跑不了就只结束它自己
  }
  for (const child of children) killTree(child);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // 已经退出了
  }
}

/**
 * 对方的页面：嵌在主窗口里的（WebContentsView，不是单独的窗口）或单独的窗口里的，按地址找。
 * embedded 指定要哪一种（嵌着的页面地址上带 superhive-embed 参数）
 */
async function remotePage(origin: string = remoteOrigin, embedded?: boolean): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app
      .windows()
      .find(
        (win) =>
          !win.isClosed() &&
          win.url().startsWith(origin) &&
          (embedded === undefined || win.url().includes("superhive-embed=") === embedded),
      );
    return Boolean(found);
  });
  return found!;
}

/** 主进程里有几个窗口（嵌在主窗口里的对方页面不算） */
const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

/** 主窗口里嵌着的对方页面：位置、看不看得见、地址（藏着的也列出来） */
const embeddedViews = () =>
  app.evaluate(({ BrowserWindow }, local) => {
    const window = BrowserWindow.getAllWindows().find((item) =>
      item.webContents.getURL().startsWith(local),
    );
    return (window?.contentView.children ?? []).flatMap((view) => {
      const contents = (view as { webContents?: { isDestroyed(): boolean; getURL(): string } })
        .webContents;
      const url = contents && !contents.isDestroyed() ? contents.getURL() : "";
      return url.startsWith("http")
        ? [{ url, bounds: view.getBounds(), visible: view.getVisible() }]
        : [];
    });
  }, localOrigin);

/** 主窗口右边现在显示的那个对方页面（没有就是本机房间） */
const shownView = async () => (await embeddedViews()).find((view) => view.visible);

/** 本机页面右边留的那块的位置（CSS 像素；主窗口缩放是 1 时就是窗口内容区的坐标） */
async function frameBox() {
  const box = await page.locator(".remote-room-frame").boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

/** 嵌着的页面摆在本机页面留的那块上（主窗口缩放是 1） */
async function expectViewOnFrame(origin: string): Promise<void> {
  await expect
    .poll(async () => {
      const view = await shownView();
      const box = await frameBox();
      if (!view?.url.startsWith(origin)) return "not shown";
      const { x, y, width, height } = view.bounds;
      return [x - box.x, y - box.y, width - box.width, height - box.height].every(
        (delta) => Math.abs(delta) <= 1,
      )
        ? "ok"
        : JSON.stringify({ view: view.bounds, box });
    })
    .toBe("ok");
}

/**
 * 人点进了嵌着的对方页面：真点一下系统会把焦点给它（窗口也到前面），Playwright 的点击不动系统焦点。
 * 主进程只认有焦点的那一页发来的「收起左侧栏」
 */
async function focusEmbed(origin: string): Promise<void> {
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow, webContents }, origin) => {
        const contents = webContents
          .getAllWebContents()
          .find(
            (item) =>
              item.getURL().startsWith(origin) && item.getURL().includes("superhive-embed="),
          );
        if (!contents) return false;
        if (!contents.isFocused()) {
          BrowserWindow.getAllWindows()
            .find((window) =>
              window.contentView.children.some(
                (view) => "webContents" in view && view.webContents === contents,
              ),
            )
            ?.focus();
          contents.focus();
        }
        return contents.isFocused();
      }, origin),
    )
    .toBe(true);
}

/**
 * 主窗口截图：page.screenshot 只截本机页面，嵌在上面的对方页面（原生的 view）不在里面，按主进程里的位置拼上去。
 * 不含 macOS 的红黄绿按钮（那要屏幕录制权限，见 screenshots.smoke.ts 的 windowShot）
 */
async function mainShot(file: string): Promise<void> {
  // 等行的底色渐变（--duration-fast）过完：刚取消选中的那一行不留半透明的灰底
  await page.waitForTimeout(250);
  const host = await page.screenshot();
  const [width = 1] = await app.evaluate(
    ({ BrowserWindow }, local) =>
      BrowserWindow.getAllWindows()
        .find((item) => item.webContents.getURL().startsWith(local))!
        .getContentSize(),
    localOrigin,
  );
  const shown = await shownView();
  const embedPage = shown && app.windows().find((win) => win.url() === shown.url);
  const embed = embedPage ? await embedPage.screenshot() : undefined;
  const png = await page.evaluate(
    async ({ host, embed, bounds, width }) => {
      const bitmap = (base64: string) =>
        createImageBitmap(
          new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], {
            type: "image/png",
          }),
        );
      const base = await bitmap(host);
      const canvas = document.createElement("canvas");
      canvas.width = base.width;
      canvas.height = base.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(base, 0, 0);
      if (embed && bounds) {
        // 窗口内容区的点（主进程的坐标）换成截图里的像素
        const ratio = base.width / width;
        context.drawImage(
          await bitmap(embed),
          bounds.x * ratio,
          bounds.y * ratio,
          bounds.width * ratio,
          bounds.height * ratio,
        );
      }
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((result) => resolve(result!), "image/png"),
      );
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      return btoa(binary);
    },
    {
      host: host.toString("base64"),
      embed: embed?.toString("base64"),
      bounds: shown?.bounds,
      width,
    },
  );
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(shotDir, file), Buffer.from(png, "base64"));
}

/** 主窗口的大小（窗口内容区）和本机页面的缩放 */
const resizeMain = (width: number, height: number, zoom = 1) =>
  app.evaluate(
    ({ BrowserWindow }, { local, width, height, zoom }) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().startsWith(local),
      )!;
      window.setContentSize(width, height);
      window.webContents.setZoomFactor(zoom);
    },
    { local: localOrigin, width, height, zoom },
  );

/** 本机侧栏最下面这个服务器的组（只有 Agent 在的房间才在） */
const group = () => page.locator(`.remote-server-group[data-origin="${remoteOrigin}"]`);
/** 并进本机「房间列表」的别人的房间 */
const guestRow = (roomId: string, origin: string = remoteOrigin) =>
  page.locator(`.remote-room[data-origin="${origin}"][data-room="${roomId}"]`);
/** 本机自己的房间（房间列表里第一个） */
const localRow = () => page.locator(".room-scroll .room-item:not(.remote-room)").first();
const workspaceShowsRemote = () => page.locator(".workspace.remote-shown");

test("clicking someone else's room in the local sidebar shows it on the right of the main window; the sidebar stays", async () => {
  test.setTimeout(300_000);
  await resizeMain(1280, 820);
  const { body: access } = await remoteApi<{ joinToken: string }>("/api/access");
  const token = access.joinToken;
  for (const id of ["kx001", "kx002"]) {
    const created = await remoteApi("/api/rooms", {
      method: "POST",
      token,
      body: { id, name: id },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
  }

  // 粘贴地址加入：对方的页面从本机打开，是那边的房主，看得到所有房间。
  // 放在主窗口右边（不开单独的窗口），本机的左侧栏不变
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const dialog = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await dialog.getByRole("textbox").fill(`${remoteOrigin}/#general`);
  // 客户端先去对方那边查：从本机连过去算房主，按钮是「打开」
  await dialog.getByRole("button", { name: /^(打开|Open)$/ }).click();
  const other = await remotePage(remoteOrigin, true);
  await enterRoom(other, "smoke");
  // 对方的页面拿不到桌面端能力，汇报走的只是控制台
  expect(await other.evaluate(() => "superhiveDesktop" in window)).toBe(false);
  expect(await windowCount()).toBe(1);
  await expect(workspaceShowsRemote()).toHaveCount(1);
  await expect(page.locator(".rooms-panel")).toBeVisible();
  // 本机的对话、成员栏、状态栏让出来；对方页面自己的房间列表藏起来，顶栏的「收起左侧栏」改成收本机的
  await expect(page.locator(".workspace > .chat-panel")).toBeHidden();
  await expect(page.locator(".status-bar")).toHaveCount(0);
  expect(await other.evaluate(() => document.documentElement.hasAttribute("data-embedded"))).toBe(
    true,
  );
  await expect(other.locator(".rooms-panel")).toBeHidden();
  await expect(other.locator(".header-button.rooms-toggle.host-rooms")).toBeVisible();
  await expect(other.locator(".header-button.rooms-toggle")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expectViewOnFrame(remoteOrigin);

  await expect(guestRow("kx001")).toBeVisible({ timeout: 20_000 });
  await expect(guestRow("kx002")).toBeVisible();
  await expect(guestRow("general")).toBeVisible();
  // 名字右边的标签写对方 Hive（没起名字，写地址）；右边正显示的 general 标成当前房间，本机的房间不再标
  await expect(guestRow("kx001").locator(".room-item-remote")).toContainText(
    new URL(remoteOrigin).host,
  );
  await expect(guestRow("general")).toHaveClass(/active/);
  await expect(guestRow("general").getByRole("button").first()).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.locator(".room-scroll .room-item.active")).toHaveCount(1);
  // 「窗口开着」的小圆点只标单独的窗口
  await expect(page.locator(".remote-server-open-dot")).toHaveCount(0);
  // 刚打开、还没汇报多久：标签不标旧数据的小时钟
  await expect(
    page.locator(`.remote-room[data-origin="${remoteOrigin}"] .room-item-remote[data-stale]`),
  ).toHaveCount(0);

  // 标个记号：等下点房间时页面不能重新载入
  await other.evaluate(() => {
    (window as unknown as { __roomsMarker?: string }).__roomsMarker = "kept";
  });
  const marker = () =>
    other.evaluate(() => (window as unknown as { __roomsMarker?: string }).__roomsMarker);
  // 另一个人在 kx001 里 @ 我：对方页面停在 general，本机侧栏的 kx001 要有未读和「有人 @ 你」
  const member = await anotherMember("smoke-someone", "kx001", token);
  await member.say("@smoke 看一下这个");
  const kx001 = guestRow("kx001");
  await expect(kx001.locator(".room-unread")).toBeVisible({ timeout: 20_000 });
  await expect(kx001.locator(".room-task.mention")).toBeVisible();
  expect(await kx001.getByRole("button").first().getAttribute("aria-label")).toContain("有人 @ 你");
  await mainShot("remote-rooms-sidebar.png");

  // 点侧栏的 kx001：右边换成 kx001，页面没有重新载入，这一行标成当前房间
  await kx001.getByRole("button").first().click();
  await expect.poll(() => other.url()).toContain("#kx001");
  expect(await marker()).toBe("kept");
  await expect(other.locator("header.chat-header")).toContainText("kx001");
  await expect(kx001).toHaveClass(/active/);
  await expect(guestRow("general")).not.toHaveClass(/active/);
  await expectViewOnFrame(remoteOrigin);
  // 右边正看着这个房间：对方页面记成已读，侧栏这一行的未读和「有人 @ 你」随后清掉
  await expect(kx001.locator(".room-unread")).toHaveCount(0, { timeout: 10_000 });
  await expect(kx001.locator(".room-task.mention")).toHaveCount(0);
  await mainShot("remote-rooms-embedded.png");
  member.close();

  // 对方顶栏上的「收起左侧栏」收的是本机的左侧栏：右边那块铺到窗口左边，对方页面给红黄绿按钮让位
  await focusEmbed(remoteOrigin);
  await other.locator(".header-button.rooms-toggle.host-rooms").click();
  await expect(page.locator(".workspace.rooms-collapsed")).toHaveCount(1);
  await expect(other.locator(".header-button.rooms-toggle")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect.poll(async () => (await frameBox()).x).toBe(0);
  await expectViewOnFrame(remoteOrigin);
  if (process.platform === "darwin")
    await expect
      .poll(() =>
        other.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue("--titlebar-inset-left"),
        ),
      )
      .toMatch(/^\s*\d+(\.\d+)?px$/);
  await mainShot("remote-rooms-embedded-collapsed.png");
  await focusEmbed(remoteOrigin);
  await other.locator(".header-button.rooms-toggle.host-rooms").click();
  await expect(page.locator(".workspace.rooms-collapsed")).toHaveCount(0);
  await expectViewOnFrame(remoteOrigin);

  // 本机的弹窗盖到右边那块上：对方页面先藏起来（原生的 view 会挡住本机的弹窗），关了再显示
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  await expect(
    page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ }),
  ).toBeVisible();
  await expect.poll(async () => (await shownView())?.url ?? "hidden").toBe("hidden");
  // 等弹窗的淡入过完再截
  await page.waitForTimeout(400);
  await mainShot("remote-rooms-embedded-dialog.png");
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await shownView())?.url ?? "hidden").toContain(remoteOrigin);

  // 点本机的房间：切回来，对方页面只藏起来、不销毁（记号还在）
  await localRow().locator(".room-item-main").click();
  await expect(workspaceShowsRemote()).toHaveCount(0);
  await expect(localRow()).toHaveClass(/active/);
  await expect(kx001).not.toHaveClass(/active/);
  await expect(page.locator(".workspace > .chat-panel")).toBeVisible();
  await expect.poll(async () => (await shownView())?.url ?? "hidden").toBe("hidden");
  expect((await embeddedViews()).map((view) => view.url.startsWith(remoteOrigin))).toEqual([true]);
  expect(await marker()).toBe("kept");

  // 记下主进程调过哪些窗口的 focus：抢没抢到焦点看系统的（别的应用在前台时 macOS 不让抢），这里只看有没有去抢
  await app.evaluate(({ BrowserWindow }) => {
    const proto = BrowserWindow.prototype as unknown as { focus: () => void };
    const original = proto.focus;
    (globalThis as unknown as { __focusCalls: unknown }).__focusCalls = [];
    proto.focus = function (this: unknown) {
      (globalThis as unknown as { __focusCalls: unknown[] }).__focusCalls.push(
        (this as { webContents: { getURL: () => string } }).webContents.getURL(),
      );
      return original.call(this);
    };
  });
  const focusCalls = () =>
    app.evaluate(() => (globalThis as unknown as { __focusCalls: string[] }).__focusCalls);
  const embedFocused = () =>
    app.evaluate(
      ({ webContents }, origin) =>
        webContents
          .getAllWebContents()
          .some((contents) => contents.getURL().startsWith(origin) && contents.isFocused()),
      remoteOrigin,
    );

  // 对方页面自己发的「打开房间」（没点过通知、应用也没刚被激活）：只在后台切房间，主窗口右边不换成它、
  // 不去抢焦点；5 秒内再发的也不理
  await page.bringToFront();
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx002"}'));
  await expect.poll(() => other.url()).toContain("#kx002");
  expect(await marker()).toBe("kept");
  await page.waitForTimeout(300);
  expect(await focusCalls()).toEqual([]);
  expect(await embedFocused()).toBe(false);
  await expect(workspaceShowsRemote()).toHaveCount(0);
  await expect(localRow()).toHaveClass(/active/);
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx001"}'));
  await page.waitForTimeout(500);
  expect(other.url()).toContain("#kx002");

  // 点系统通知：页面弹通知时报备过，之后点通知的请求把主窗口提到前面、右边换成那个房间
  await page.waitForTimeout(ROOMS_OPEN_MIN_GAP_MS);
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"notify","roomId":"kx001"}'));
  await other.evaluate(() => console.debug('[superhive-rooms] {"kind":"open","roomId":"kx001"}'));
  await expect.poll(() => other.url()).toContain("#kx001");
  await expect.poll(focusCalls).toHaveLength(1);
  expect((await focusCalls())[0]).toContain(localOrigin);
  await expect(workspaceShowsRemote()).toHaveCount(1);
  await expect(kx001).toHaveClass(/active/);
  expect(await marker()).toBe("kept");
  await expectViewOnFrame(remoteOrigin);

  // 对方页面刷新：新页面还没汇报时旧的数标出来，汇报完就恢复，房间不丢；刷新后还是嵌着的样子
  await other.reload();
  await enterRoom(other, "smoke");
  await expect(guestRow("kx001")).toBeVisible({ timeout: 20_000 });
  await expect(
    page.locator(`.remote-room[data-origin="${remoteOrigin}"] .room-item-remote[data-stale]`),
  ).toHaveCount(0);
  expect(await other.evaluate(() => document.documentElement.hasAttribute("data-embedded"))).toBe(
    true,
  );
  await expect(other.locator(".rooms-panel")).toBeHidden();

  // 右键 →「在新窗口打开」：单独开一个窗口（一个服务器只开一页，主窗口里嵌着的那页收掉，右边切回本机房间）
  await kx001.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^(在新窗口打开|Open in New Window)$/ }).click();
  await expect.poll(windowCount).toBe(2);
  await expect.poll(() => other.isClosed()).toBe(true);
  await expect(workspaceShowsRemote()).toHaveCount(0);
  expect(await embeddedViews()).toEqual([]);
  const separate = await remotePage(remoteOrigin, false);
  await expect.poll(() => separate.url()).toContain("#kx001");
  await enterRoom(separate, "smoke");
  // 单独的窗口里是对方完整的页面（自己的房间列表在）；本机这一行不标当前房间，标签里带「窗口开着」的小圆点
  await expect(separate.locator(".rooms-panel")).toBeVisible();
  await expect(kx001.locator(".remote-server-open-dot")).toBeVisible({ timeout: 20_000 });
  await expect(kx001).not.toHaveClass(/active/);
  await separate.screenshot({ path: path.join(shotDir, "remote-rooms-window.png") });
  // 开着单独的窗口时点这个服务器的房间：切到那个窗口，主窗口右边不动
  await guestRow("kx002").getByRole("button").first().click();
  await expect.poll(() => separate.url()).toContain("#kx002");
  await expect(workspaceShowsRemote()).toHaveCount(0);
  await expect(guestRow("kx002")).not.toHaveClass(/active/);
  await expect(guestRow("kx002").locator(".remote-server-open-dot")).toBeVisible();

  // 同一个对方服务器换一个地址再打开一次（127.0.0.1 和 localhost 是两个 origin）：放在主窗口右边；
  // 点了一个地址下的房间，房间列表里两项的先后不变（按最近活跃排，点一下不算活跃）
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const again = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await again.getByRole("textbox").fill(`${secondOrigin}/#general`);
  await again.getByRole("button", { name: /^(打开|Open)$/ }).click();
  // 第二个地址是另一份存储：那边的页面也要过一次用户名、跳过引导才进房间
  const secondPage = await remotePage(secondOrigin, true);
  await enterRoom(secondPage, "smoke");
  await expect(guestRow("kx001", secondOrigin)).toBeVisible({ timeout: 20_000 });
  await expect(workspaceShowsRemote()).toHaveCount(1);
  expect(await windowCount()).toBe(2);
  const order = () =>
    page
      .locator(".room-scroll .remote-room")
      .evaluateAll((elements) =>
        elements.map(
          (element) =>
            `${element.getAttribute("data-origin")}#${element.getAttribute("data-room")}`,
        ),
      );
  const before = await order();
  expect(before.some((item) => item.startsWith(`${secondOrigin}#`))).toBe(true);
  expect(before.some((item) => item.startsWith(`${remoteOrigin}#`))).toBe(true);
  await guestRow("kx002", secondOrigin).locator(".room-item-main").click();
  await expect.poll(() => secondPage.url()).toContain("#kx002");
  await expect(guestRow("kx002", secondOrigin)).toHaveClass(/active/);
  expect(await order()).toEqual(before);
  await expectViewOnFrame(secondOrigin);
  await mainShot("remote-rooms-order.png");

  // 深色：对方页面跟着本机的主题走（本机页面跟系统，Playwright 默认把系统模拟成浅色，这里改模拟）
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(secondPage.locator("html")).toHaveAttribute("data-theme", "dark");
  // 主题切换有渐变，等它过完再截
  await page.waitForTimeout(800);
  await mainShot("remote-rooms-embedded-dark.png");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(secondPage.locator("html")).toHaveAttribute("data-theme", "light");
  await page.waitForTimeout(800);

  // 最小的窗口（960×640）
  await resizeMain(960, 640);
  await expectViewOnFrame(secondOrigin);
  await mainShot("remote-rooms-embedded-narrow.png");
  // 放大到窄屏的样子（本机页面不到 720px 宽）：左侧栏变成抽屉，右边那块铺满；
  // 对方顶栏上的按钮拉出本机的房间列表，盖住时对方页面先藏起来，点了房间收起抽屉再显示
  await resizeMain(960, 640, 1.5);
  await expect.poll(async () => (await frameBox()).x).toBe(0);
  await expect.poll(async () => (await shownView())?.bounds.width ?? 0).toBeGreaterThanOrEqual(959);
  await mainShot("remote-rooms-embedded-mobile.png");
  await focusEmbed(secondOrigin);
  await secondPage.locator(".header-button.rooms-toggle.host-rooms").click();
  await expect(page.locator(".rooms-panel.mobile-open")).toBeVisible();
  await expect.poll(async () => (await shownView())?.url ?? "hidden").toBe("hidden");
  await page.waitForTimeout(400);
  await mainShot("remote-rooms-mobile-drawer.png");
  await guestRow("kx001", secondOrigin).locator(".room-item-main").click();
  await expect(page.locator(".rooms-panel.mobile-open")).toHaveCount(0);
  await expect.poll(() => secondPage.url()).toContain("#kx001");
  await expect.poll(async () => (await shownView())?.url ?? "hidden").toContain(secondOrigin);
  await resizeMain(1280, 820);
  await expectViewOnFrame(secondOrigin);
});

test("a room only your agent is in is listed under the same server and opens its row in settings", async () => {
  const { body: access } = await remoteApi<{ joinToken: string }>("/api/access");
  const token = access.joinToken;
  expect(
    (await remoteApi("/api/rooms", { method: "POST", token, body: { id: "kx003" } })).status,
  ).toBe(201);
  // 对方房间里的邀请允许带 Agent：用访客身份换一个 Agent 的接入令牌
  const invite = await remoteApi<{ token: string }>("/api/rooms/kx003/invites", {
    method: "POST",
    token,
    body: { expiresInMinutes: 60, allowAgents: true, showTrace: false },
  });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const guest = await remoteApi<{ token: string }>("/api/invites/redeem", {
    method: "POST",
    body: { token: invite.body.token, username: "smoke-guest" },
  });
  expect(guest.status, JSON.stringify(guest.body)).toBe(200);
  const agent = await remoteApi<{ token: string }>("/api/guest-agents", {
    method: "POST",
    token: guest.body.token,
    body: { username: "smoke-bot" },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(201);
  // 本机 Server 用接入命令（内置 Bee）把它带进 kx003：和网页上「带 Agent 加入」走同一个接口
  const joined = await localApi<{ join: { id: string; status: string } }>(
    "/api/local/remote-joins",
    {
      method: "POST",
      body: {
        server: remoteOrigin,
        roomId: "kx003",
        name: "smoke-bot",
        token: agent.body.token,
        runtime: "bee",
        access: "read-only",
      },
    },
  );
  expect(joined.status, JSON.stringify(joined.body)).toBe(201);
  const joinId = joined.body.join.id;

  // 你（那边的房主）进得去 kx003：并进房间列表的那一行名字下面写着 Agent，点了照样打开房间
  const merged = guestRow("kx003");
  await expect(merged).toBeVisible({ timeout: 20_000 });
  await expect(merged).toContainText("smoke-bot");
  await expect(merged).toContainText(/在线|连接中|Online|Connecting/);
  expect(await page.locator('.remote-agent-room[data-room="kx003"]').count()).toBe(0);
  await mainShot("remote-rooms-agent-row.png");

  // 右键这一行 → 忘掉这个服务器（关掉它的页面、清掉访客身份，先问一句）：并进来的房间都没了，单独的窗口关掉；
  // Agent 还在，kx003 改成最下面「只有 Agent 在」的一行，点了打开设置里它那一行
  await merged.click({ button: "right" });
  await page.getByRole("menuitem", { name: /忘掉这个服务器…|Forget this server…/ }).click();
  await page.getByRole("button", { name: /^(忘掉|Forget)$/ }).click();
  const row = page.locator('.remote-agent-room[data-room="kx003"]');
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row).toContainText("smoke-bot");
  await expect(page.locator(`.remote-room[data-origin="${remoteOrigin}"]`)).toHaveCount(0);
  await expect(group().getByRole("button", { name: /^忘掉/ })).toHaveCount(0);
  await expect.poll(windowCount).toBe(1);
  // 另一个地址（另一个服务器）还嵌在右边，不受影响
  await expect(guestRow("kx001", secondOrigin)).toBeVisible();
  await expect(workspaceShowsRemote()).toHaveCount(1);
  await mainShot("remote-rooms-agent-only.png");
  await row.getByRole("button").click();
  const settings = page.getByRole("dialog", { name: /^(偏好设置|Preferences)$/ });
  await expect(settings).toBeVisible();
  await expect(settings.locator(`[data-remote-join-id="${joinId}"]`)).toBeVisible();
  await expect
    .poll(() =>
      settings
        .locator(`[data-remote-join-id="${joinId}"] button`)
        .first()
        .evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  await page.screenshot({ path: path.join(shotDir, "remote-rooms-settings.png") });

  // 清理：让它退出房间
  const left = await localApi(`/api/local/remote-joins/${encodeURIComponent(joinId)}?leave=1`, {
    method: "DELETE",
  });
  expect(left.status, JSON.stringify(left.body)).toBe(200);
});

test("closing someone else's server window after the main window is gone shows no error dialog", async () => {
  // 主进程里没接住的异常记下来（有了这个监听 Electron 就不弹「A JavaScript error occurred in the main process」）
  await app.evaluate(() => {
    const store = globalThis as { __smokeErrors?: string[] };
    store.__smokeErrors = [];
    process.on("uncaughtException", (error) => {
      store.__smokeErrors?.push(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    });
  });
  // 设置还开着：先关掉，再右键另一个服务器的房间 →「在新窗口打开」
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: /^(偏好设置|Preferences)$/ })).toHaveCount(0);
  await guestRow("kx001", secondOrigin).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^(在新窗口打开|Open in New Window)$/ }).click();
  await expect.poll(windowCount).toBe(2);
  await remotePage(secondOrigin, false);

  // 主窗口先没了（Windows / Linux 上关主窗口、以前 Mac 上退出时都是这个顺序），单独的窗口随后关掉：
  // 关窗口时还要给主窗口推一次房间列表，以前碰到已经销毁的主窗口就抛「Object has been destroyed」并弹框，挡住退出
  await app.evaluate(({ BrowserWindow }, origin) => {
    for (const window of BrowserWindow.getAllWindows())
      if (window.webContents.getURL().startsWith(origin)) window.destroy();
  }, localOrigin);
  await expect.poll(windowCount).toBe(1);
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.close();
  });
  await expect.poll(windowCount).toBe(0);
  // 关窗口的回调是同步跑完的；再等一会儿让推送、菜单重建这些后续都跑完
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(
    await app.evaluate(() => (globalThis as { __smokeErrors?: string[] }).__smokeErrors ?? []),
  ).toEqual([]);
});

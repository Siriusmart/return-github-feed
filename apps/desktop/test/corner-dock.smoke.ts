/**
 * 主窗口右边放着别人的房间时，本机右下角那一列（任务提醒、更新卡片）照样在右下角：
 * - 本机页面开一个 about:blank 的 `superhive-corner-dock`，桌面端把它放进主窗口里透明的一小块，盖在对方页面上面，
 *   只占那一列那么大（四周留一圈阴影），没有提示时藏起来；整列 DOM 挪进去，点、关都照常；
 * - 本机的弹窗盖到右边那块时，连对方页面带这一块一起先藏起来；
 * - 点一条本机房间的提醒：切回本机房间、跳到那次任务，这一块跟着藏起来，那一列回到本机页面。
 * 「别人的 Hive」用同一个桌面端包里的 Server 再起一份（独立端口和数据目录）；本机房间里的任务由两个假 Agent 做
 * （Node 自带的 WebSocket 接进来，收到 @ 后报进行中、做完）。
 * 截图 corner-dock-*.png：本机页面、嵌着的对方页面和右下角那一块按主进程里的位置拼起来（见 mainShot）。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, shotDir, smokeEnv } from "./flows.js";

let app: ElectronApplication;
let page: Page;
let dataDir: string;
let remoteDir: string;
let remote: ChildProcess;
const port = 19_500 + Math.floor(Math.random() * 200);
const remotePort = port + 300;
const remoteOrigin = `http://localhost:${remotePort}`;
const localOrigin = `http://127.0.0.1:${port}`;
/** 和网页 corner-dock.tsx 的 DOCK_PAD、样式里的 --dock-pad 一致 */
const PAD = 14;

async function waitFor(predicate: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("timed out");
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

test.beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(os.tmpdir(), "superhive-corner-remote-"));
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

  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-corner-"));
  app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: smokeEnv({
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      SUPERHIVE_TELEMETRY: "0",
      HIVE_REMOTE_JOINS_DIR: path.join(dataDir, "remote-joins"),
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
  let closed = false;
  await Promise.race([
    app?.close().then(() => {
      closed = true;
    }),
    new Promise((resolve) => setTimeout(resolve, 15_000)),
  ]);
  const pid = closed ? undefined : app?.process().pid;
  if (pid) killTree(pid);
  remote?.kill();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(remoteDir, { recursive: true, force: true });
  expect(closed).toBe(true);
});

type Peer = {
  send(event: Record<string, unknown>): void;
  next(match: (event: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>;
  close(): void;
};

/** 接进本机 Hive 的一个连接（Node 自带的 WebSocket）：人或假 Agent */
async function join(
  username: string,
  participantType: "human" | "agent",
  token: string,
): Promise<Peer> {
  const socket = new WebSocket(`${localOrigin.replace(/^http/, "ws")}/ws`);
  const events: Record<string, unknown>[] = [];
  const waiting: Array<{
    match: (event: Record<string, unknown>) => boolean;
    resolve: (event: Record<string, unknown>) => void;
  }> = [];
  socket.addEventListener("message", (message) => {
    const event = JSON.parse(String(message.data)) as Record<string, unknown>;
    const index = waiting.findIndex((item) => item.match(event));
    if (index >= 0) waiting.splice(index, 1)[0]!.resolve(event);
    else events.push(event);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  const peer: Peer = {
    send: (event) => socket.send(JSON.stringify(event)),
    next: (match) => {
      const index = events.findIndex(match);
      if (index >= 0) return Promise.resolve(events.splice(index, 1)[0]!);
      return new Promise((resolve) => waiting.push({ match, resolve }));
    },
    close: () => socket.close(),
  };
  peer.send({ type: "participant.join", username, participantType, roomId: "general", token });
  await peer.next((event) => event.type === "room.snapshot");
  return peer;
}

/** 主窗口里的原生层：嵌着的对方页面、右下角那一块（藏着的也列出来） */
const views = () =>
  app.evaluate(({ BrowserWindow }, local) => {
    const window = BrowserWindow.getAllWindows().find((item) =>
      item.webContents.getURL().startsWith(local),
    );
    return (window?.contentView.children ?? []).flatMap((view) => {
      const contents = (view as { webContents?: { isDestroyed(): boolean; getURL(): string } })
        .webContents;
      if (!contents || contents.isDestroyed()) return [];
      const url = contents.getURL();
      return [{ url, bounds: view.getBounds(), visible: view.getVisible() }];
    });
  }, localOrigin);

const embedView = async () => (await views()).find((view) => view.url.includes("superhive-embed="));
/** 右下角那一块：不是对方页面、不是加载画面的那个（地址是 about:blank，或者本机页面 document.open 后的地址） */
const dockView = async () =>
  (await views()).find(
    (view) =>
      !view.url.includes("superhive-embed=") &&
      (view.url === "about:blank" || view.url.startsWith(localOrigin)),
  );

/** 右下角那一页（Playwright 里也是一个 Page） */
async function dockPage(): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    for (const win of app.windows()) {
      if (win.isClosed() || win === page) continue;
      if (
        await win.evaluate(() => document.documentElement.classList.contains("corner-dock-overlay"))
      )
        found = win;
    }
    return Boolean(found);
  });
  return found!;
}

async function remotePage(): Promise<Page> {
  let found: Page | undefined;
  await waitFor(async () => {
    found = app
      .windows()
      .find(
        (win) =>
          !win.isClosed() &&
          win.url().startsWith(remoteOrigin) &&
          win.url().includes("superhive-embed="),
      );
    return Boolean(found);
  });
  return found!;
}

const contentSize = () =>
  app.evaluate(
    ({ BrowserWindow }, local) =>
      BrowserWindow.getAllWindows()
        .find((item) => item.webContents.getURL().startsWith(local))!
        .getContentSize(),
    localOrigin,
  );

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

/**
 * 主窗口截图：page.screenshot 只截本机页面，嵌在上面的对方页面、右下角那一块（原生的 view）不在里面，
 * 按主进程里的位置依次拼上去（右下角那一块是透明底，叠在对方页面上面）。不含 macOS 的红黄绿按钮
 */
async function mainShot(file: string): Promise<void> {
  await page.waitForTimeout(400);
  const host = await page.screenshot();
  const [width = 1] = await contentSize();
  const layers: { png: string; bounds: { x: number; y: number; width: number; height: number } }[] =
    [];
  const embed = await embedView();
  if (embed?.visible) {
    const embedPage = await remotePage();
    layers.push({ png: (await embedPage.screenshot()).toString("base64"), bounds: embed.bounds });
  }
  const dock = await dockView();
  if (dock?.visible) {
    // 右下角那一块按主进程里画出来的样子截（透明底；Playwright 截放大过的那一页会再放大一次）
    const png = await app.evaluate(async ({ BrowserWindow }, local) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().startsWith(local),
      )!;
      const view = window.contentView.children.find((child) => {
        const contents = (child as { webContents?: { getURL(): string; isDestroyed(): boolean } })
          .webContents;
        if (!contents || contents.isDestroyed()) return false;
        const url = contents.getURL();
        return (
          !url.includes("superhive-embed=") && (url === "about:blank" || url.startsWith(local))
        );
      }) as { webContents: Electron.WebContents } | undefined;
      return view ? (await view.webContents.capturePage()).toPNG().toString("base64") : undefined;
    }, localOrigin);
    if (png) layers.push({ png, bounds: dock.bounds });
  }
  const png = await page.evaluate(
    async ({ host, layers, width }) => {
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
      const ratio = base.width / width;
      for (const layer of layers)
        context.drawImage(
          await bitmap(layer.png),
          layer.bounds.x * ratio,
          layer.bounds.y * ratio,
          layer.bounds.width * ratio,
          layer.bounds.height * ratio,
        );
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((result) => resolve(result!), "image/png"),
      );
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      return btoa(binary);
    },
    { host: host.toString("base64"), layers, width },
  );
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(shotDir, file), Buffer.from(png, "base64"));
}

test("someone else's room on the right: the local reminders stay in the bottom-right corner on top of it, and open the local task", async () => {
  test.setTimeout(240_000);
  await page.emulateMedia({ colorScheme: "dark" });
  await resizeMain(1280, 820);
  const access = (await (await fetch(`${localOrigin}/api/access`)).json()) as {
    joinToken: string;
  };
  const token = access.joinToken;

  // 两个假 Agent 接进本机的 general；本机的人（同一个名字，另一个连接）@ 它们各派一件活
  const agents = await Promise.all([
    join("release-bot", "agent", token),
    join("smoke-bot", "agent", token),
  ]);
  const me = await join("smoke", "human", token);
  me.send({
    type: "message.send",
    clientMessageId: "c1",
    content: "@release-bot 整理这周的发布说明",
  });
  me.send({ type: "message.send", clientMessageId: "c2", content: "@smoke-bot 跑一遍冒烟测试" });
  const mentions = await Promise.all(
    agents.map((agent) => agent.next((event) => event.type === "agent.mentioned")),
  );
  const messageIds = mentions.map((event) => (event as { message: { id: string } }).message.id);
  for (const [index, agent] of agents.entries())
    agent.send({ type: "invocation.report", messageId: messageIds[index], status: "running" });
  await expect(page.locator(".message-list")).toBeVisible();

  // 右边放上别人的房间
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  const dialog = page.getByRole("dialog", { name: /加入别人的房间|Join someone else's room/ });
  await dialog.getByRole("textbox").fill(`${remoteOrigin}/#general`);
  await dialog.getByRole("button", { name: /^(打开|Open)$/ }).click();
  const other = await remotePage();
  await enterRoom(other, "smoke");
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(1);
  await expect.poll(async () => (await embedView())?.visible).toBe(true);
  // 那一列已经挪进那一页，原位只留看不见的空列；不再放到左下角的侧栏上
  const overlay = await dockPage();
  await expect(page.locator(".corner-dock-ghost")).toHaveCount(1);
  await expect(page.locator(".corner-dock.beside-remote")).toHaveCount(0);
  // 还没有提示：那一块藏着，不占位
  await expect.poll(async () => (await dockView())?.visible).toBe(false);

  // 两件活做完：提醒出在右下角那一块里，盖在对方页面上面
  for (const [index, agent] of agents.entries())
    agent.send({ type: "invocation.report", messageId: messageIds[index], status: "completed" });
  await expect(overlay.locator(".attention-toast")).toHaveCount(2, { timeout: 20_000 });
  await expect(page.locator(".attention-toast")).toHaveCount(0);
  const [width, height] = await contentSize();
  await expect
    .poll(async () => {
      const dock = await dockView();
      const embed = await embedView();
      if (!dock?.visible || !embed?.visible) return "hidden";
      const { x, y, width: w, height: h } = dock.bounds;
      // 右边、下边贴着本机页面里右下角那一列的原位（右 16、下 96），四周多留一圈阴影；宽度就是那一列加两圈
      const right = width! - 16 + PAD;
      const bottom = height! - 96 + PAD;
      const ok =
        Math.abs(x + w - right) <= 1 &&
        Math.abs(y + h - bottom) <= 1 &&
        Math.abs(w - (360 + PAD * 2)) <= 1 &&
        h > 100 &&
        h < 260 &&
        // 盖在对方页面那块里面
        x >= embed.bounds.x &&
        y >= embed.bounds.y;
      return ok ? "ok" : JSON.stringify({ dock: dock.bounds, embed: embed.bounds, width, height });
    })
    .toBe("ok");
  // 那一页的样子跟本机页面：深色、透明底
  expect(await overlay.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  expect(await overlay.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgba(0, 0, 0, 0)",
  );
  await mainShot("corner-dock-over-remote-dark.png");

  // 浅色：那一页跟着换
  await page.emulateMedia({ colorScheme: "light" });
  await expect
    .poll(() => overlay.evaluate(() => document.documentElement.dataset.theme))
    .toBe("light");
  await expect
    .poll(() => other.evaluate(() => document.documentElement.dataset.theme))
    .toBe("light");
  await mainShot("corner-dock-over-remote-light.png");

  // 窄窗口（本机页面不到 720px 宽；窗口最窄 960，放大 1.5 倍才到）：那一列照窄窗口的规则左右各留 8px、
  // 离底 88px，盖在对方页面上的那一块跟着摆、跟着缩放，提示不偏
  await resizeMain(960, 800, 1.5);
  await expect
    .poll(async () => {
      const dock = await dockView();
      if (!dock?.visible) return "hidden";
      const zoom = await overlay.evaluate(() => window.devicePixelRatio / 2);
      const card = await overlay.evaluate(() => {
        const box = document.querySelector(".corner-dock")!.getBoundingClientRect();
        return { left: box.left, right: box.right, bottom: box.bottom };
      });
      const viewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      // 本机页面的 CSS 像素换成窗口内容区的点
      const scale = 1.5;
      const left = dock.bounds.x + card.left * scale;
      const right = dock.bounds.x + card.right * scale;
      const bottom = dock.bounds.y + card.bottom * scale;
      return viewport.width < 720 &&
        Math.abs(left - 8 * scale) <= 2 &&
        Math.abs(right - (viewport.width - 8) * scale) <= 2 &&
        Math.abs(bottom - (viewport.height - 88) * scale) <= 2
        ? "ok"
        : JSON.stringify({ dock: dock.bounds, card, viewport, zoom });
    })
    .toBe("ok");
  await mainShot("corner-dock-over-remote-narrow.png");
  await resizeMain(1280, 820);
  await expect
    .poll(async () => {
      const dock = await dockView();
      return dock ? Math.round(dock.bounds.x + dock.bounds.width) : 0;
    })
    .toBe(1280 - 16 + PAD);

  // 本机的弹窗盖到右边那块：对方页面和那一块一起先藏起来，关了再出来
  await page.getByRole("button", { name: /^(加入别人的房间|Join someone else's room)$/ }).click();
  await expect(dialog).toBeVisible();
  await expect.poll(async () => (await dockView())?.visible).toBe(false);
  await expect.poll(async () => (await embedView())?.visible).toBe(false);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await dockView())?.visible).toBe(true);

  // 点 × 关掉一条：那一块跟着变矮
  const before = (await dockView())!.bounds.height;
  await overlay
    .locator(".attention-toast", { hasText: "release-bot" })
    .getByRole("button", { name: /关闭提醒|Dismiss/ })
    .click();
  await expect(overlay.locator(".attention-toast")).toHaveCount(1);
  await expect.poll(async () => (await dockView())!.bounds.height).toBeLessThan(before);

  // 点剩下那条：切回本机房间、跳到那次任务；那一块藏起来，那一列回到本机页面
  await overlay.locator(".attention-toast-open", { hasText: "smoke-bot" }).click();
  await expect(page.locator(".workspace.remote-shown")).toHaveCount(0);
  await expect.poll(async () => (await embedView())?.visible).toBe(false);
  await expect.poll(async () => (await dockView())?.visible).toBe(false);
  await expect(page.locator(".corner-dock-anchor > .corner-dock")).toHaveCount(1);
  await expect(overlay.locator(".corner-dock")).toHaveCount(0);
  await expect(page.locator(".message-list")).toBeVisible();

  for (const agent of agents) agent.close();
  me.close();
});

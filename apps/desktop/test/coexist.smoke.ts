/**
 * CLI 和桌面端一起用同一份数据（rd #8909）：
 * - 桌面端起的 Hive 被终端里的 hive restart 换掉：窗口不盖出错页，网页自己连回新的 Server；
 * - 被 hive stop 停掉、没有新的接上：盖「本机 Hive 已停止」，点重试重新起；
 * - 桌面端和 hive start 同时启动：只起一个 Server，两边用的是同一个。
 * 顺带截「已停止」的浅色、深色画面（screenshots/ 在 gitignore 里）。
 */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { desktopDir, enterRoom, serverAlive, shotDir, smokeEnv } from "./flows.js";

const cli = path.join(desktopDir, ".stage/app/superhive/dist/cli.js");
const run = promisify(execFile);

type Health = { status?: string; instanceId?: string; pid?: number };
async function health(port: number): Promise<Health | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    return (await response.json()) as Health;
  } catch {
    return undefined;
  }
}

async function launch(
  dataDir: string,
  port: number,
  theme: "light" | "dark" = "light",
): Promise<ElectronApplication> {
  const app = await electron.launch({
    args: [path.join(desktopDir, ".stage/app")],
    env: smokeEnv({
      SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
      SUPERHIVE_DESKTOP_PORT: String(port),
      HIVE_NO_OPEN: "1",
      LANG: "zh_CN.UTF-8",
    }),
  });
  // 加载画面跟随系统配色：固定成浅色或深色截图
  await app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
  }, theme);
  return app;
}

async function mainPage(app: ElectronApplication): Promise<Page> {
  let page: Page | undefined;
  await expect
    .poll(() => (page = app.windows().find((win) => win.url().startsWith("http://127.0.0.1:"))), {
      timeout: 60_000,
    })
    .toBeTruthy();
  return page!;
}

function splashPage(app: ElectronApplication): Page | undefined {
  return app.windows().find((win) => win.url().startsWith("data:text/html"));
}

const cliEnv = smokeEnv({ HIVE_NO_OPEN: "1", HIVE_LOCAL_AGENTS: "0" });

test("hive restart replaces the app's Hive: the window reconnects; hive stop shows it was stopped", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-coexist-"));
  const port = 18_600 + Math.floor(Math.random() * 90);
  const app = await launch(dataDir, port);
  try {
    const page = await mainPage(app);
    await enterRoom(page);
    const connection = page.locator(".connection").first();
    await expect(connection).toHaveClass(/online/, { timeout: 30_000 });
    const before = await health(port);
    expect(before?.status).toBe("ok");

    // 终端里 hive restart：停掉桌面端起的 Server，用同一份数据和端口再起一个
    await run(process.execPath, [cli, "restart", "--data-dir", dataDir], { env: cliEnv });
    const after = await health(port);
    expect(after?.status).toBe("ok");
    expect(after?.instanceId).not.toBe(before?.instanceId);
    expect(after?.pid).not.toBe(before?.pid);
    // 窗口没盖出错页，网页自己连回去了
    await expect(connection).toHaveClass(/online/, { timeout: 30_000 });
    await page.waitForTimeout(1_000);
    const splash = splashPage(app);
    if (splash) expect(await splash.locator("body").getAttribute("data-state")).not.toBe("error");
    expect(new URL(page.url()).origin).toBe(`http://127.0.0.1:${port}`);
    await expect(page.locator("header.chat-header")).toBeVisible();

    // hive stop：没有新的接上，过一会儿盖「本机 Hive 已停止」
    await run(process.execPath, [cli, "stop", "--data-dir", dataDir], { env: cliEnv });
    let stopped: Page | undefined;
    await expect.poll(() => (stopped = splashPage(app)), { timeout: 40_000 }).toBeTruthy();
    await expect(stopped!.locator("body")).toHaveAttribute("data-state", "error", {
      timeout: 40_000,
    });
    await expect(stopped!.locator("#error-title")).toHaveText("本机 Hive 已停止");
    await expect(stopped!.locator("#error-detail")).toContainText("hive stop");
    await stopped!.screenshot({ path: path.join(shotDir, "coexist-stopped.png") });
    // 窗口缩到最窄
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const [width, height] = window.getMinimumSize();
      window.setSize(width!, height!);
    });
    await stopped!.waitForTimeout(300);
    await stopped!.screenshot({ path: path.join(shotDir, "coexist-stopped-narrow.png") });

    // 点「重试」：桌面端自己起一个
    await stopped!.getByRole("button", { name: "重试" }).click();
    await expect.poll(async () => (await health(port))?.status, { timeout: 60_000 }).toBe("ok");
    await expect(connection).toHaveClass(/online/, { timeout: 30_000 });
    const state = JSON.parse(readFileSync(path.join(dataDir, "server.json"), "utf8")) as {
      launcher?: string;
    };
    expect(state.launcher).toMatch(/SuperHive Desktop/);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the stopped screen in the dark theme", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-coexist-"));
  const port = 18_700 + Math.floor(Math.random() * 90);
  const app = await launch(dataDir, port, "dark");
  try {
    const page = await mainPage(app);
    await expect.poll(async () => (await health(port))?.status, { timeout: 30_000 }).toBe("ok");
    // 网页切到深色：顶栏外观同步给主进程，加载画面跟着用深色
    await enterRoom(page);
    await page.evaluate(() => localStorage.setItem("superhive.theme", "dark"));
    await page.reload();
    await expect(page.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(500);
    await run(process.execPath, [cli, "stop", "--data-dir", dataDir], { env: cliEnv });
    let stopped: Page | undefined;
    await expect.poll(() => (stopped = splashPage(app)), { timeout: 40_000 }).toBeTruthy();
    await expect(stopped!.locator("body")).toHaveAttribute("data-state", "error", {
      timeout: 40_000,
    });
    // Playwright 默认把页面当浅色系统：按深色系统截
    await stopped!.emulateMedia({ colorScheme: "dark" });
    console.log(`splash data-theme=${await stopped!.locator("html").getAttribute("data-theme")}`);
    await stopped!.screenshot({ path: path.join(shotDir, "coexist-stopped-dark.png") });
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("starting the app and hive start at the same moment brings up a single Hive", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-coexist-"));
  const port = 18_800 + Math.floor(Math.random() * 90);
  const cliStart = run(
    process.execPath,
    [cli, "start", "--data-dir", dataDir, "--port", String(port), "--no-open"],
    { env: cliEnv },
  );
  const app = await launch(dataDir, port);
  try {
    const page = await mainPage(app);
    await cliStart;
    expect(new URL(page.url()).port).toBe(String(port));
    // 只有一个 Server：server.json 记的就是端口上答话的那个；下一个端口上没有第二个
    const state = JSON.parse(readFileSync(path.join(dataDir, "server.json"), "utf8")) as {
      instanceId: string;
    };
    expect((await health(port))?.instanceId).toBe(state.instanceId);
    expect(await serverAlive(port + 1)).toBe(false);
  } finally {
    await app.close();
    execFileSync(process.execPath, [cli, "stop", "--data-dir", dataDir], {
      env: cliEnv,
      stdio: "ignore",
    });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

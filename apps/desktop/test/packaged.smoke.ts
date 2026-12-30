/**
 * 打包版冒烟：启动 electron-forge 打出来的应用（fuses 已开：不能 --inspect，也不能当 Node 用），
 * 用 Chromium 的远程调试端口连上窗口，走一遍进房间、开终端执行命令、接入本机 Agent，
 * 最后像别的程序那样发 SIGTERM 让它退出：本机 Agent 还在线，要先问「退出后 Hive 会停止」，点了才停。
 *
 *   SUPERHIVE_DESKTOP_APP=out/SuperHive-darwin-arm64/SuperHive.app/Contents/MacOS/SuperHive pnpm test:smoke
 *
 * 没设 SUPERHIVE_DESKTOP_APP 时跳过。
 */
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  confirmQuitUntilStopped,
  desktopDir,
  enterRoom,
  expectDefaultCwdIsHome,
  launchLocalAgent,
  localAgentStatus,
  QUIT_AND_STOP,
  quitPrompt,
  runTerminalCommand,
  serverAlive,
  shotDir,
  smokeEnv,
} from "./flows.js";

const executable = process.env.SUPERHIVE_DESKTOP_APP;
test.skip(!executable, "set SUPERHIVE_DESKTOP_APP to a packaged SuperHive executable");

let child: ChildProcess;
let browser: Browser;
let page: Page;
let dataDir: string;
/** 应用自己的 cwd：不是主目录，用来确认新建 Agent 的默认目录不会落在这里（打包版里是安装目录或 /） */
let launchCwd: string;
const port = 18_900 + Math.floor(Math.random() * 90);
const debugPort = 19_300 + Math.floor(Math.random() * 90);

test.beforeAll(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-packaged-"));
  launchCwd = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-cwd-"));
  const inherited = { ...process.env };
  delete inherited.HIVE_LAUNCH_DIR;
  child = spawn(path.resolve(desktopDir, executable!), [`--remote-debugging-port=${debugPort}`], {
    cwd: launchCwd,
    env: smokeEnv(
      {
        SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
        SUPERHIVE_DESKTOP_PORT: String(port),
        HIVE_NO_OPEN: "1",
      },
      inherited,
    ),
    stdio: "ignore",
  });
  await expect.poll(() => serverAlive(port), { timeout: 60_000 }).toBe(true);
  await expect
    .poll(
      () =>
        fetch(`http://127.0.0.1:${debugPort}/json/version`).then(
          () => true,
          () => false,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
  await expect
    .poll(
      () =>
        browser
          .contexts()
          .flatMap((context) => context.pages())
          .some((p) => p.url().startsWith(`http://127.0.0.1:${port}`)),
      { timeout: 30_000 },
    )
    .toBe(true);
  page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((p) => p.url().startsWith(`http://127.0.0.1:${port}`))!;
});

const running = () => Boolean(child) && child.exitCode === null && child.signalCode === null;

test.afterAll(async () => {
  // 最后一条用例已经退出了；它没走到那一步（前面挂了）时在这里退：照样发 SIGTERM，问了就点「退出并停止 Hive」
  if (running()) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await confirmQuitUntilStopped(page, port);
    await exited;
  }
  await browser?.close().catch(() => undefined);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(launchCwd, { recursive: true, force: true });
});

test("packaged app: terminal and local agents work with fuses on", async () => {
  expect(
    await page.evaluate(
      () => typeof (window as unknown as { superhiveDesktop?: unknown }).superhiveDesktop,
    ),
  ).toBe("object");
  await enterRoom(page);
  // 没有系统标题栏：网页内容就是整个窗口的高度，顶栏可拖动
  if (process.platform !== "linux") {
    const size = await page.evaluate(() => ({ inner: innerHeight, outer: outerHeight }));
    expect(size.inner).toBe(size.outer);
  }
  await expect(page.locator("html")).toHaveAttribute(
    "data-titlebar",
    process.platform === "darwin" ? "mac" : "overlay",
  );
  expect(
    await page
      .locator(".chat-header")
      .evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region")),
  ).toBe("drag");
  await expectDefaultCwdIsHome(page);
  await runTerminalCommand(page, "packaged-terminal.png");
  await launchLocalAgent(page, "packaged-agent");
});

test("packaged CLI starts a remote Agent in the background and can bring it back online", async () => {
  const server = `http://127.0.0.1:${port}`;
  const { joinToken } = (await page.evaluate(async () => (await fetch("/api/meta")).json())) as {
    joinToken?: string;
  };
  expect(joinToken).toBeTruthy();
  const name = `remote-agent-${port}`;
  // 在 Hive 拉起的 Agent 终端里跑时会继承 HIVE_SUPERVISOR_PID：带着它 join 会被当成本机 Server 管的 Agent，
  // --background 不生效、前台一直跑，这条用例就卡到超时
  const inherited = { ...process.env };
  delete inherited.HIVE_SUPERVISOR_PID;
  const runCli = (...args: string[]) =>
    promisify(execFile)(path.resolve(desktopDir, executable!), ["--superhive-cli", ...args], {
      cwd: launchCwd,
      env: smokeEnv(
        {
          SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
          HIVE_AGENT_TOKEN: joinToken,
          HIVE_REMOTE_JOINS_DIR: path.join(dataDir, "remote-joins"),
        },
        inherited,
      ),
      timeout: 45_000,
    });
  const expectOnline = async () => {
    const { stdout } = await runCli("agents", "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      joins: [
        {
          name,
          status: "online",
          background: true,
          rooms: [{ roomId: "general", connected: true }],
        },
      ],
    });
  };
  try {
    await runCli(
      "join",
      "--server",
      server,
      "--room",
      "general",
      "--name",
      name,
      "--provider",
      "echo",
      "--state-dir",
      path.join(dataDir, "remote-agent-state"),
      "--background",
    );
    await expectOnline();
    await runCli("leave", name);
    await runCli("agents", "start", name);
    await expectOnline();
  } finally {
    await runCli("leave", name).catch(() => undefined);
  }
});

test("SIGTERM from another program asks before stopping the Hive, then quits on confirm", async () => {
  // 第一条用例接入的本机 Agent 还在线：退出会让它下线，所以要先问
  expect(await localAgentStatus(page, "packaged-agent"), "agent from the first test").toBe(
    "running",
  );
  const exited = once(child, "exit");
  // 别的程序让它退出（kill、系统以外的程序叫它退）也按人主动退出算，先问（mac-book #716，见 main.ts 的 before-quit）
  child.kill("SIGTERM");
  const prompt = quitPrompt(page);
  await expect(prompt).toBeVisible({ timeout: 20_000 });
  await expect(prompt).toContainText(/1 个本机 Agent 会下线|1 local agent goes offline/);
  await page.screenshot({ path: path.join(shotDir, "packaged-quit-prompt.png") });
  // 在等人回答：Hive 和应用都还在
  expect(await serverAlive(port)).toBe(true);
  expect(running()).toBe(true);
  await prompt.getByRole("button", { name: QUIT_AND_STOP }).click();
  // 点了「退出并停止 Hive」：自己起的 Server 和本机 Agent 一起停掉，应用退出
  await expect.poll(() => serverAlive(port), { timeout: 20_000 }).toBe(false);
  await exited;
  if (process.platform !== "win32") {
    await expect
      .poll(
        () =>
          execFileSync("ps", ["-axo", "command"], { encoding: "utf8" })
            .split("\n")
            .some((cmd) => cmd.includes("--superhive-cli") && cmd.includes("packaged-agent")),
        { timeout: 20_000 },
      )
      .toBe(false);
  }
});

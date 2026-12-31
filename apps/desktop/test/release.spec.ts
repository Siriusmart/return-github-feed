/** release-assets 收集成品前运行。只打开临时目录里解出的应用，旧版和候选版共用测试数据。 */
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultExec, extractAndVerify, SWAP_SCRIPT } from "../src/mac-update.js";
import { compareVersions, macZipName, nupkgName } from "../src/update-check.js";
import { findReleaseEntry } from "../src/win-update.js";
import { enterRoom, serverAlive } from "./flows.js";
import { checkBee } from "./release-bee.js";

const assets = process.env.SUPERHIVE_RELEASE_DIR!;
const version = process.env.SUPERHIVE_RELEASE_VERSION!;
const previous = process.env.SUPERHIVE_PREVIOUS_VERSION!;
const oldArchive = process.env.SUPERHIVE_PREVIOUS_ARCHIVE!;
const mac = process.platform === "darwin";
const username = "release-smoke";

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return address.port;
}

async function runApp(
  exe: string,
  data: string,
  port: number,
  expected: string,
  kind: "connected" | "owned",
  run: (page: Page, pid: number) => Promise<void>,
) {
  const user = path.join(data, "desktop-user-data");
  mkdirSync(user, { recursive: true });
  writeFileSync(path.join(user, "lan-access.json"), '{"enabled":false}');
  const debug = path.join(user, "DevToolsActivePort");
  rmSync(debug, { force: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(HIVE_|SUPERHIVE_|GH_|GITHUB_|NODE_OPTIONS|NODE_PATH|ELECTRON_)/i.test(key))
      delete env[key];
  }
  const child = spawn(exe, ["--remote-debugging-port=0", "--deny-permission-prompts"], {
    cwd: data,
    stdio: "ignore",
    env: {
      ...env,
      SUPERHIVE_DESKTOP_DATA_DIR: data,
      SUPERHIVE_DESKTOP_PORT: String(port),
      SUPERHIVE_TELEMETRY: "0",
      SUPERHIVE_DESKTOP_UPDATE_CHECK: "0",
      HIVE_NO_OPEN: "1",
      HIVE_BEE_HOME: path.join(data, "bee"),
      HIVE_REMOTE_JOINS_DIR: path.join(data, "joins"),
      PI_OFFLINE: "1",
    },
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await once(child, "spawn");
  let browser: Browser | undefined;
  const running = () => child.exitCode === null && child.signalCode === null;
  let requested = false;
  async function quit() {
    requested = true;
    // Windows 上 kill 是直接杀进程。用 Chromium 的正常退出请求，由主进程执行 before-quit。
    if (mac) child.kill("SIGTERM");
    else if (browser) {
      const session = await browser.newBrowserCDPSession();
      void session.send("Browser.close").catch(() => undefined);
    }
    await expect
      .poll(running, {
        timeout: kind === "owned" ? 25_000 : 10_000,
        message: `PID ${child.pid} did not quit`,
      })
      .toBe(false);
    expect(child.exitCode).toBe(0);
  }
  try {
    await expect
      .poll(
        () => {
          if (!running()) return true;
          try {
            return existsSync(debug) && readFileSync(debug, "utf8").includes("/devtools/browser/");
          } catch {
            return false;
          }
        },
        { timeout: 40_000 },
      )
      .toBe(true);
    expect(running(), "desktop exited before opening a window").toBe(true);
    const [number, endpoint] = readFileSync(debug, "utf8").trim().split(/\r?\n/);
    // Electron 的调试端口会在主窗口创建之前就绪。过早连接时 Playwright 可能一直看不到主页面。
    // 先等调试端点列出应用自己的页面，再连接，后续仍检查实际页面、版本和服务来源。
    await expect
      .poll(
        async () => {
          try {
            const response = await fetch(`http://127.0.0.1:${number}/json/list`, {
              signal: AbortSignal.timeout(2_000),
            });
            const targets = (await response.json()) as { type: string; url: string }[];
            return targets.some(
              (target) =>
                target.type === "page" && target.url.startsWith(`http://127.0.0.1:${port}/`),
            );
          } catch {
            return false;
          }
        },
        { timeout: 60_000, message: "等待桌面主页面出现在调试端点" },
      )
      .toBe(true);
    browser = await chromium.connectOverCDP(`ws://127.0.0.1:${number}${endpoint}`, {
      timeout: 15_000,
    });
    const findPage = () =>
      browser
        ?.contexts()
        .flatMap((context) => context.pages())
        .find((page) => page.url().startsWith(`http://127.0.0.1:${port}/`));
    await expect.poll(() => Boolean(findPage()), { timeout: 60_000 }).toBe(true);
    const page = findPage()!;
    // 无显示器的 Windows 会话可能只有 800px 宽，成员栏默认收起。用能看见成员栏的桌面宽度。
    if (!mac) await page.setViewportSize({ width: 1440, height: 960 });
    const info = await page.evaluate(() =>
      (
        window as unknown as { superhiveDesktop: { server: { info(): Promise<unknown> } } }
      ).superhiveDesktop.server.info(),
    );
    expect(info).toMatchObject({ kind, appVersion: expected });
    await run(page, child.pid!);
    await quit();
    await expect.poll(() => serverAlive(port), { timeout: 10_000 }).toBe(kind === "connected");
    if (expected === version) {
      const lines = readFileSync(path.join(user, "quit.log"), "utf8");
      expect(lines).toContain(`pid=${child.pid} quit`);
      expect(lines).not.toMatch(/timeout|failed/);
    }
  } finally {
    if (!requested && running()) await quit().catch(() => undefined);
    if (running()) child.kill("SIGKILL");
    await exited;
    await browser?.close().catch(() => undefined);
  }
}

function fromDmg(root: string) {
  const mount = path.join(root, "mount");
  mkdirSync(mount);
  execFileSync("hdiutil", [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mount,
    path.join(assets, `SuperHive-${version}-arm64.dmg`),
  ]);
  const app = path.join(root, "clean", "SuperHive.app");
  try {
    execFileSync("ditto", [path.join(mount, "SuperHive.app"), app]);
  } finally {
    execFileSync("hdiutil", ["detach", mount]);
  }
  return app;
}

function fromNupkg(archive: string, dir: string) {
  mkdirSync(dir);
  execFileSync("tar.exe", ["-xf", archive, "-C", dir]);
  return path.join(dir, "lib", "net45");
}

const executable = (app: string) =>
  path.join(app, mac ? "Contents/MacOS/SuperHive" : "SuperHive.exe");

test("release packages: fresh install, Bee MCP, upgrade and 20 quit/reopen cycles", async () => {
  test.setTimeout(600_000);
  expect(compareVersions(version, previous)).toBeGreaterThan(0);
  const root = mkdtempSync(path.join(tmpdir(), "superhive-release-"));
  try {
    const port = await freePort();
    const archive = path.join(assets, mac ? macZipName(version) : nupkgName(version));
    if (!mac) {
      const entry = findReleaseEntry(
        readFileSync(path.join(assets, "RELEASES"), "utf8"),
        nupkgName(version),
      );
      const bytes = readFileSync(archive);
      expect(entry).toMatchObject({
        size: bytes.length,
        sha1: createHash("sha1").update(bytes).digest("hex"),
      });
    }
    const clean = mac ? fromDmg(root) : fromNupkg(archive, path.join(root, "clean"));
    const fresh = path.join(root, "fresh");
    await test.step("fresh profile and bundled Bee", () =>
      runApp(executable(clean), fresh, port, version, "owned", async (page) => {
        await enterRoom(page, username);
        await checkBee(page, path.join(fresh, "bee"));
      }));

    const data = path.join(root, "upgrade-data");
    const marker = "release-" + randomUUID();
    const old = mac
      ? await extractAndVerify(defaultExec, oldArchive, path.join(root, "old"), previous)
      : fromNupkg(oldArchive, path.join(root, "old"));
    let oldPid: number;
    await test.step(`write a message in ${previous}`, () =>
      runApp(executable(old), data, port, previous, "owned", async (page, pid) => {
        oldPid = pid;
        await enterRoom(page, username);
        await page
          .locator(".composer-input textarea, .composer-input [contenteditable=true]")
          .first()
          .fill(marker);
        await page.locator(".composer-send").click();
        await expect(page.getByText(marker, { exact: true }).first()).toBeVisible();
      }));
    if (mac) {
      const staged = await extractAndVerify(defaultExec, archive, path.join(root, "new"), version);
      // 进房间和调用 Bee 验的是 dmg。zip 也必须带上同一个应用包，不能混进同版本的旧构建。
      const asar = (app: string) => path.join(app, "Contents/Resources/app.asar");
      execFileSync("cmp", [asar(clean), asar(staged)]);
      // 使用应用内更新的替换脚本。用受控进程自动重开，避免 open 把测试指向真实用户目录。
      execFileSync(
        "/bin/sh",
        ["-c", SWAP_SCRIPT, "release-check", String(oldPid!), old, staged, "0"],
        { timeout: 130_000 },
      );
    }
    const exe = executable(mac ? old : clean);
    await test.step(`restart on ${version} with the same database and profile`, () =>
      runApp(exe, data, port, version, "owned", async (page) => {
        await expect(page.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
        expect(await page.evaluate(() => localStorage.getItem("superhive.username"))).toBe(
          username,
        );
        await expect(page.getByText(marker, { exact: true }).first()).toBeVisible({
          timeout: 20_000,
        });
        // 第二个数据目录的客户端连着外部 Hive，正是 SIGTERM 关了窗口却没有退出的场景。
        // 共享同一台本机 Hive 的 local-secret，模拟默认数据目录下桌面端连上外部 Hive。
        const connected = path.join(root, "connected");
        const localSecret = path.join(data, "local-secret");
        expect(existsSync(localSecret), "upgraded Hive local-secret").toBe(true);
        mkdirSync(connected, { recursive: true });
        copyFileSync(localSecret, path.join(connected, "local-secret"));
        for (let i = 0; i <= 20; i++) {
          await test.step(`connected desktop, reopen ${i}/20`, () =>
            runApp(exe, connected, port, version, "connected", async (other) => {
              if (i === 0) await enterRoom(other, username);
              await expect(other.locator("header.chat-header")).toBeVisible({ timeout: 30_000 });
              await expect(other.getByText(marker, { exact: true }).first()).toBeVisible({
                timeout: 20_000,
              });
            }));
        }
      }));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});

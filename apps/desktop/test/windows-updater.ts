/** 仅供 Desktop release assets 手动预检使用。每条路线独占一台全新的 GitHub 托管 Windows。 */
import { chromium, expect, type Browser } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { desktopDir, enterRoom, ownerFetch, serverAlive } from "./flows.js";
import type { DesktopUpdate } from "../src/update-install.js";

const route = process.argv[2];
assert.ok(route === "local" || route === "fallback");
assert.ok(
  process.platform === "win32" &&
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.SUPERHIVE_UPDATER_RUNNER === "github-hosted" &&
    process.env.LOCALAPPDATA,
  "只允许在 GitHub 托管的 Windows runner 上测试安装",
);
const root = path.join(process.env.LOCALAPPDATA, "SuperHive");
assert.ok(!existsSync(root), "已有 SuperHive，不能覆盖安装");
const data = mkdtempSync(path.join(tmpdir(), "superhive-updater-"));
const user = path.join(data, "desktop-user-data");
mkdirSync(user);
writeFileSync(path.join(user, "lan-access.json"), '{"enabled":false}');
// 查到更新再触发下载，确保测试有机会先接上进度监听器。
writeFileSync(path.join(user, "desktop-update-mode.json"), '{"mode":"prompt","autoSkipped":[]}');
const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const address = listener.address();
assert.ok(address && typeof address !== "string");
const port = address.port;
listener.close();
await once(listener, "close");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  SUPERHIVE_DESKTOP_DATA_DIR: data,
  SUPERHIVE_DESKTOP_PORT: String(port),
  SUPERHIVE_TELEMETRY: "0",
  HIVE_NO_OPEN: "1",
};
for (const key of Object.keys(env)) {
  if (/^(GITHUB_|GH_|ACTIONS_|NODE_OPTIONS|NODE_PATH|ELECTRON_)/i.test(key)) delete env[key];
}
const setup = path.join(
  desktopDir,
  "out/make/squirrel.windows/x64/SuperHive-0.0.1-win-x64-Setup.exe",
);
execFileSync(setup, ["-s"], { env, timeout: 120_000 });
const app = (version: string) => path.join(root, "app-" + version, "SuperHive.exe");
const child = spawn(app("0.0.1"), ["--remote-debugging-port=0", "--deny-permission-prompts"], {
  cwd: data,
  env,
  stdio: "ignore",
});
await once(child, "spawn");
let browser: Browser | undefined;
try {
  const debug = path.join(user, "DevToolsActivePort");
  const timeout = 60_000;
  await expect.poll(() => existsSync(debug) && serverAlive(port), { timeout }).toBe(true);
  const [number, endpoint] = readFileSync(debug, "utf8").trim().split(/\r?\n/);
  const origin = "http://127.0.0.1:" + port + "/";
  await expect
    .poll(
      async () => {
        const targets = (await fetch("http://127.0.0.1:" + number + "/json/list").then((r) =>
          r.json(),
        )) as { url: string }[];
        return targets.some((t) => t.url.startsWith(origin));
      },
      { timeout },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP("ws://127.0.0.1:" + number + endpoint);
  const page = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith(origin));
  assert.ok(page);
  await enterRoom(page, "update-smoke");

  type Updates = {
    checkNow(): Promise<{ status: string; currentVersion: string }>;
    get(): Promise<DesktopUpdate | null>;
    setMode(mode: "auto"): Promise<{ canAutoDownload: boolean }>;
    install(version: string): Promise<boolean>;
    cancel(): Promise<boolean>;
    restart(choice: "check"): Promise<unknown>;
    onChange(listener: (info: DesktopUpdate | null) => void): () => void;
  };
  type Client = typeof window & { superhiveDesktop: { updates: Updates } };
  const checked = await page.evaluate(() => (window as Client).superhiveDesktop.updates.checkNow());
  expect(checked).toMatchObject({ status: "available", currentVersion: "0.0.1" });
  const snapshot = () => page.evaluate(() => (window as Client).superhiveDesktop.updates.get());
  const info = await snapshot();
  assert.ok(info && info.install.available);
  assert.match(info.version, /^\d+\.\d+\.\d+$/);
  const version = info.version;

  if (route === "local") {
    // 在渲染端收到第一条有效进度时立即取消，避免测速快的 runner 在两次轮询之间就下载完成。
    const canceled = await page.evaluate(async () => {
      const updates = (window as Client).superhiveDesktop.updates;
      return new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("未收到后台下载进度")), 90_000);
        const stop = updates.onChange((item) => {
          const state = item?.install.state;
          if (state?.phase !== "downloading" || !state.auto || !state.received) return;
          stop();
          clearTimeout(timer);
          void updates.cancel().then(resolve, reject);
        });
        void updates.setMode("auto").catch(reject);
      });
    });
    assert.ok(canceled);
    expect((await snapshot())?.install.state.phase).toBe("idle");
    assert.ok(
      await page.evaluate((v) => (window as Client).superhiveDesktop.updates.install(v), version),
    );
  } else {
    // 只改本次隔离 Hive 的代理。Squirrel 经系统网络直连。
    const result = await ownerFetch(page, "/api/local/network-proxy", {
      method: "PUT",
      body: { mode: "manual", url: "http://127.0.0.1:9" },
    });
    assert.equal(result.status, 200);
    const settings = await page.evaluate(() =>
      (window as Client).superhiveDesktop.updates.setMode("auto"),
    );
    assert.ok(settings.canAutoDownload);
  }
  await expect
    .poll(
      async () => {
        const state = (await snapshot())?.install.state;
        if (state?.phase === "failed") throw new Error("更新失败 " + state.reason);
        return state?.phase;
      },
      { timeout: 300_000 },
    )
    .toBe("ready");
  assert.ok(existsSync(app(version)));
  const log = readFileSync(path.join(user, "updates/install.log"), "utf8");
  if (route === "local") {
    assert.match(log, /已从本地目录装好/);
    assert.doesNotMatch(log, /改用系统自带的下载方式/);
  } else {
    assert.match(log, /已改用系统自带的下载方式装好/);
    expect((await snapshot())?.install.state).toMatchObject({ phase: "ready", auto: true });
  }
  // 重启会断开 CDP。最终以旧进程退出、新版本进程和服务重新就绪为准。
  void page
    .evaluate(() => (window as Client).superhiveDesktop.updates.restart("check"))
    .catch(() => {});
  await expect.poll(() => child.exitCode, { timeout }).toBe(0);
  await expect
    .poll(
      async () => {
        const res = await fetch(origin + "health", { signal: AbortSignal.timeout(2000) }).catch(
          () => null,
        );
        if (!res?.ok) return null;
        return res.json();
      },
      { timeout },
    )
    .toMatchObject({ status: "ok", version });
  console.info("Windows installed update", route, "0.0.1 →", version, "OK");
} finally {
  await browser?.close().catch(() => undefined);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}

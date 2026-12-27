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
import { assertProxyFallback, startUpdateProxy, unreachableProxy } from "./update-proxy.js";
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
async function newProfile() {
  const data = mkdtempSync(path.join(tmpdir(), "superhive-updater-"));
  const user = path.join(data, "desktop-user-data");
  mkdirSync(user);
  writeFileSync(path.join(user, "lan-access.json"), '{"enabled":false}');
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  assert.ok(address && typeof address !== "string");
  return { data, user, port: address.port };
}
const { data, user, port } = await newProfile();
// 查到更新再触发下载，确保测试有机会先接上进度监听器。
writeFileSync(path.join(user, "desktop-update-mode.json"), '{"mode":"prompt","autoSkipped":[]}');
const env: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(SYSTEMROOT|COMSPEC|PATH|PATHEXT|TEMP|TMP|WINDIR|PROGRAMFILES(\(X86\))?|PROGRAMDATA|APPDATA|LOCALAPPDATA|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|PSMODULEPATH|ALLUSERSPROFILE|PUBLIC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(
      key,
    ),
  ),
);
Object.assign(env, {
  SUPERHIVE_DESKTOP_DATA_DIR: data,
  SUPERHIVE_DESKTOP_PORT: String(port),
  SUPERHIVE_TELEMETRY: "0",
  HIVE_NO_OPEN: "1",
});

async function verifyVersion(testPort: number, version: string) {
  await expect
    .poll(
      async () => {
        const res = await fetch("http://127.0.0.1:" + testPort + "/health", {
          signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        return res?.ok ? res.json() : null;
      },
      { timeout: 60_000 },
    )
    .toMatchObject({ status: "ok", version });
}

async function openShortcut(folder: "Programs" | "DesktopDirectory", version: string) {
  const profile = await newProfile();
  // 两个入口各用新数据和端口，避免已经打开的窗口或 Hive 让失效的快捷方式误过。
  const launch = `
    $ErrorActionPreference = "Stop"
    $dir = [Environment]::GetFolderPath('${folder}')
    $shell = New-Object -ComObject WScript.Shell
    $root = Join-Path $env:LOCALAPPDATA "SuperHive"
    $targets = @((Join-Path $root "SuperHive.exe"), (Join-Path $root "Update.exe"))
    $links = @(Get-ChildItem -LiteralPath $dir -Filter 'SuperHive*.lnk' -File -Recurse | Where-Object {
      $targets -contains $shell.CreateShortcut($_.FullName).TargetPath
    })
    if ($links.Count -ne 1) { throw "Missing or ambiguous SuperHive shortcut in ${folder}" }
    Start-Process -FilePath $links[0].FullName
  `;
  execFileSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", launch], {
    env: {
      ...env,
      SUPERHIVE_DESKTOP_DATA_DIR: profile.data,
      SUPERHIVE_DESKTOP_PORT: String(profile.port),
      SUPERHIVE_DESKTOP_UPDATE_CHECK: "0",
    },
    cwd: profile.data,
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 30_000,
  });
  await verifyVersion(profile.port, version);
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
let proxy: Awaited<ReturnType<typeof startUpdateProxy>> | undefined;
try {
  const debug = path.join(user, "DevToolsActivePort");
  const timeout = 60_000;
  await expect.poll(() => existsSync(debug) && serverAlive(port), { timeout }).toBe(true);
  await verifyVersion(port, "0.0.1");
  const [number, endpoint] = readFileSync(debug, "utf8").trim().split(/\r?\n/);
  const origin = "http://127.0.0.1:" + port + "/";
  await expect
    .poll(
      async () => {
        const targets = (await fetch("http://127.0.0.1:" + number + "/json/list", {
          signal: AbortSignal.timeout(2000),
        })
          .then((r) => r.json())
          .catch(() => [])) as { type: string; url: string }[];
        return targets.some((t) => t.type === "page" && t.url.startsWith(origin));
      },
      { timeout },
    )
    .toBe(true);
  browser = await chromium.connectOverCDP("ws://127.0.0.1:" + number + endpoint, {
    timeout: 15000,
  });
  const findPage = () =>
    browser
      ?.contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith(origin));
  await expect.poll(() => Boolean(findPage()), { timeout }).toBe(true);
  const page = findPage();
  assert.ok(page);
  await page.setViewportSize({ width: 1440, height: 960 });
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

  // 查到版本后才改本次测试的代理。兜底路线故意连不上，Squirrel 仍可使用系统网络。
  if (route === "local") proxy = await startUpdateProxy(info.install.size);
  const result = await ownerFetch(page, "/api/local/network-proxy", {
    method: "PUT",
    body: { mode: "manual", url: proxy?.url ?? unreachableProxy },
  });
  assert.equal(result.status, 200);
  if (proxy) {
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
    proxy.interruptNextDownload();
    assert.ok(
      await page.evaluate((v) => (window as Client).superhiveDesktop.updates.install(v), version),
    );
  } else {
    const settings = await page.evaluate(() =>
      (window as Client).superhiveDesktop.updates.setMode("auto"),
    );
    assert.ok(settings.canAutoDownload);
  }
  let received = 0;
  let stalled = false;
  let verifying = false;
  let fallback = false;
  await expect
    .poll(
      async () => {
        const state = (await snapshot())?.install.state;
        if (state?.phase === "failed") throw new Error("更新失败 " + state.reason);
        if (state?.phase === "downloading") {
          if (state.fallback) fallback = true;
          if (state.stalled && state.bytesPerSecond === 0) stalled = true;
          assert.ok(state.received >= received, "续传进度倒退");
          received = state.received;
        } else if (state?.phase === "verifying" && state.cancelable === false) {
          verifying = true;
        }
        return state?.phase;
      },
      { timeout: 300_000, intervals: [250] },
    )
    .toBe("ready");
  assert.ok(existsSync(app(version)));
  const log = readFileSync(path.join(user, "updates/install.log"), "utf8");
  if (route === "local") {
    assert.ok(proxy);
    proxy.verifyResumed();
    assert.ok(stalled && verifying, "缺少停传或安装阶段");
    assert.match(log, /\.nupkg 下载断了.*用 Range 接着下/);
    assert.match(log, /\.nupkg 下载卡住了.*用 Range 接着下/);
    assert.match(log, /已从本地目录装好/);
    assert.doesNotMatch(log, /改用系统自带的下载方式/);
  } else {
    assert.ok(fallback, "缺少系统下载状态");
    assertProxyFallback(log, version);
    expect((await snapshot())?.install.state).toMatchObject({ phase: "ready", auto: true });
  }
  // 重启会断开 CDP。最终以旧进程退出、新版本进程和服务重新就绪为准。
  void page
    .evaluate(() => (window as Client).superhiveDesktop.updates.restart("check"))
    .catch(() => {});
  await expect.poll(() => child.exitCode, { timeout }).toBe(0);
  await verifyVersion(port, version);
  if (route === "local") {
    await openShortcut("Programs", version);
    await openShortcut("DesktopDirectory", version);
  }
  console.info("Windows installed update", route, "0.0.1 →", version, "OK");
} finally {
  proxy?.close();
  await browser?.close().catch(() => undefined);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}

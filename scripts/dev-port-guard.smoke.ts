// 手动跑的真机验证（rd #8876）：隔离副本 + 临时 HOME + 临时端口里真起一个 pnpm dev，
// 在换代那几秒端口空着的时候启动桌面端的 discover() 和 `hive start`，确认它们等开发版起来，不自己起 Server 抢端口。
// 不碰正在用的 8787 和 ~/.superhive，也不动当前仓库和它的 Agent。
// 运行：pnpm --filter superhive exec tsx ../../scripts/dev-port-guard.smoke.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { devMarkerFor, type DevMarker } from "../apps/desktop/src/dev-marker.js";
import { discover } from "../apps/desktop/src/hive-server.js";
// @ts-expect-error 纯 JS 的开发脚本，没有类型声明
import { adoptProcess, startProcess } from "./dev-process.mjs";

type Child = {
  child: { pid: number; stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream };
  finished: boolean;
  stop(): Promise<void>;
};

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hive-port-guard-"));
const home = path.join(root, "home");
fs.mkdirSync(home);
const ownedPidLog = path.join(root, ".superhive-dev/owned-pids");
let child: Child | undefined;
let logs = "";
const started = Date.now();
const stamp = () => `${((Date.now() - started) / 1000).toFixed(2)}s`;
const log = (line: string) => console.log(`[${stamp()}] ${line}`);

function copy(relative: string) {
  const destination = path.join(root, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(path.join(checkout, relative), destination, { recursive: true });
}

function dependencies(pkg: string) {
  const source = path.join(checkout, pkg, "node_modules");
  const destination = path.join(root, pkg, "node_modules");
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    if (name === "@superhive") continue;
    fs.symlinkSync(path.join(source, name), path.join(destination, name));
  }
  fs.mkdirSync(path.join(destination, "@superhive"), { recursive: true });
  fs.symlinkSync(
    path.join(root, "packages/protocol"),
    path.join(destination, "@superhive/protocol"),
    "dir",
  );
}

async function freePort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as net.AddressInfo;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

function portFreeNow(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

function status(): { state: string; generation: number; error?: string } | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, ".superhive-dev/status.json"), "utf8"));
  } catch {
    return undefined;
  }
}

async function waitStatus(state: string, generation: number, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child?.finished) throw new Error("isolated dev process exited unexpectedly");
    const current = status();
    if (current?.state === state && current.generation === generation) return current;
    await delay(20);
  }
  throw new Error(
    `timed out waiting for ${state} generation ${generation}: ${JSON.stringify(status())}`,
  );
}

async function stopRecordedProcesses() {
  if (!fs.existsSync(ownedPidLog)) return;
  const roots = [root, fs.realpathSync(root)];
  const pids = new Set(fs.readFileSync(ownedPidLog, "utf8").trim().split(/\s+/).map(Number));
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    await adoptProcess(pid, {
      isOwn: (_pid: number, info?: { command: string }) =>
        roots.some((directory) => info?.command.includes(directory + path.sep)),
      stopGraceMs: 2_000,
    }).stop();
  }
}

/** 跑一次真的 `hive start`（当前任务线的源码，临时 HOME），拿到输出和退出码 */
function hiveStart(port: number): Promise<{ code: number | null; output: string; ms: number }> {
  const begin = Date.now();
  return new Promise((resolve) => {
    const tsx = path.join(checkout, "packages/superhive/node_modules/.bin/tsx");
    const cli = spawn(
      tsx,
      [
        path.join(checkout, "packages/superhive/src/cli.ts"),
        "start",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--no-open",
      ],
      {
        cwd: root,
        env: (() => {
          const env = { ...process.env, HOME: home, USERPROFILE: home, CI: "1", HIVE_NO_OPEN: "1" };
          delete env.HIVE_TRUST_LOOPBACK;
          return env;
        })(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    fs.appendFileSync(ownedPidLog, `${cli.pid}\n`, { mode: 0o600 });
    let output = "";
    cli.stdout.on("data", (data) => (output += data));
    cli.stderr.on("data", (data) => (output += data));
    cli.once("exit", (code) => resolve({ code, output: output.trim(), ms: Date.now() - begin }));
  });
}

try {
  for (const file of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "scripts/dev.mjs",
    "scripts/dev-process.mjs",
    "scripts/dev-reload.mjs",
    "scripts/dev-supervisor.mjs",
    "scripts/dev-marker.mjs",
    "scripts/dev-server-runtime.mjs",
    "scripts/dev-server-loader.mjs",
  ])
    copy(file);
  fs.symlinkSync(path.join(checkout, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const pkg of ["packages/protocol", "packages/superhive", "apps/server", "apps/web"]) {
    for (const file of ["package.json", "tsconfig.json", "src"]) copy(`${pkg}/${file}`);
    dependencies(pkg);
  }
  for (const file of [
    "index.html",
    "vite.config.ts",
    "dev-status-plugin.ts",
    "favicon-plugin.ts",
    "pptx-preview-plugin.ts",
    "tsconfig.node.json",
    "public",
  ])
    copy(`apps/web/${file}`);
  fs.mkdirSync(path.dirname(ownedPidLog), { recursive: true });
  fs.appendFileSync(
    path.join(root, "scripts/dev-server-runtime.mjs"),
    `\nimport smokeFs from 'node:fs'; smokeFs.appendFileSync(${JSON.stringify(ownedPidLog)}, String(process.pid)+'\\n', {mode:0o600});\n`,
  );
  const port = await freePort();
  let webPort = await freePort();
  while (webPort === port) webPort = await freePort();
  const markerFile = path.join(home, ".superhive/dev-supervisors", `${port}.json`);
  const readMarker = () => devMarkerFor(port, home);
  log(`isolated copy ${root}, HOME=${home}, Server port ${port}, Web port ${webPort}`);
  child = startProcess(process.execPath, [path.join(root, "scripts/dev.mjs")], {
    cwd: root,
    env: (() => {
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        HIVE_HOST: "127.0.0.1",
        HIVE_PORT: String(port),
        HIVE_DEV_WEB_PORT: String(webPort),
        HIVE_DATABASE: path.join(root, "test.sqlite"),
        HIVE_LOCAL_AGENTS: "0",
        VITE_HIVE_SERVER: `http://127.0.0.1:${port}`,
      };
      delete env.HIVE_TRUST_LOOPBACK;
      return env;
    })(),
    stdio: ["ignore", "pipe", "pipe"],
    stopGraceMs: 20_000,
  }) as Child;
  for (const stream of [child.child.stdout, child.child.stderr])
    stream.on("data", (data) => {
      logs = (logs + data).slice(-50_000);
    });
  const launcherPid = child.child.pid;
  await waitStatus("ready", 1);
  const json = (url: string) => globalThis.fetch(url).then((response) => response.json());
  const healthUrl = `http://127.0.0.1:${port}/health`;
  let marker = readMarker();
  assert.ok(marker, "marker written while pnpm dev runs");
  assert.equal(marker.pid, launcherPid, "marker pid is the stable launcher");
  assert.equal(marker.port, port);
  assert.equal(marker.state, "ready");
  assert.equal(fs.realpathSync(marker.repo!), fs.realpathSync(root));
  log(`PASS gen 1 ready; marker ${markerFile} pid=${marker.pid} state=${marker.state}`);

  // ---------- 1. 换代空窗里启动 discover 和 hive start ----------
  const before = (await json(healthUrl)).instanceId;
  fs.appendFileSync(path.join(root, "apps/server/src/index.ts"), "\n// port guard smoke swap\n");
  await waitStatus("restarting", 2);
  const gapDeadline = Date.now() + 30_000;
  while (!(await portFreeNow(port))) {
    if (Date.now() > gapDeadline) throw new Error("port never became free during the swap");
    await delay(5);
  }
  log(`swap gap: gen 2 restarting and port ${port} is free (marker state ${readMarker()?.state})`);
  // 对照：没有标记时（老逻辑）这一刻 discover 会决定自己起 Server 占这个端口
  const legacy = await discover({
    dataDir: path.join(home, ".superhive-desktop"),
    preferredPort: port,
    devMarker: () => undefined,
  });
  log(`without the marker discover would do: ${JSON.stringify(legacy)}`);
  const waits: DevMarker[] = [];
  const discoverStarted = Date.now();
  const [found, cli] = await Promise.all([
    discover({
      dataDir: path.join(home, ".superhive-desktop"),
      preferredPort: port,
      devMarker: () => readMarker(),
      onDevWait: (value) => {
        waits.push(value);
        log(`desktop discover: waiting for the dev Hive (marker state ${value.state})`);
      },
    }),
    hiveStart(port),
  ]);
  const discoverMs = Date.now() - discoverStarted;
  await waitStatus("ready", 2);
  const after = await json(healthUrl);
  assert.notEqual(after.instanceId, before, "gen 2 Server owns the port");
  assert.equal(legacy.kind, "start", "old logic would have started its own Server here");
  assert.equal(waits.length, 1, "discover really had to wait");
  assert.deepEqual(
    { kind: found.kind, source: found.kind === "existing" ? found.source : undefined },
    { kind: "existing", source: "dev" },
  );
  log(
    `PASS desktop discover waited ${discoverMs}ms and connected to the new dev Hive (${JSON.stringify(found.kind === "existing" ? { origin: found.origin, source: found.source } : found)})`,
  );
  assert.equal(cli.code, 1);
  assert.match(cli.output, /归开发版 Hive.*正在重启/);
  assert.match(cli.output, /上是开发版 Hive.*不另起一个/);
  assert.equal(
    fs.existsSync(path.join(home, ".superhive/server.json")),
    false,
    "hive start did not start a Server",
  );
  log(
    `PASS hive start waited ${cli.ms}ms, exit ${cli.code}:\n${cli.output.replace(/^/gm, "    ")}`,
  );

  // ---------- 2. 开发版一直起不来：discover 等到上限后换端口，不占开发版的端口 ----------
  const indexFile = path.join(root, "apps/server/src/index.ts");
  const original = fs.readFileSync(indexFile, "utf8");
  fs.appendFileSync(indexFile, '\nthrow new Error("port guard smoke: startup failure");\n');
  await waitStatus("failed", 3);
  const fallbackStarted = Date.now();
  const fallback = await discover({
    dataDir: path.join(home, ".superhive-desktop"),
    preferredPort: port,
    devMarker: () => readMarker(),
    devWaitMs: 4_000,
  });
  assert.equal(fallback.kind, "start");
  assert.ok(fallback.kind === "start" && fallback.port !== port, "never the dev port");
  assert.equal(fallback.kind === "start" && fallback.devFallback?.port, port);
  log(
    `PASS dev Hive down for ${Date.now() - fallbackStarted}ms: discover falls back to ${JSON.stringify(fallback)}`,
  );
  fs.writeFileSync(indexFile, original);
  await waitStatus("ready", 4);
  log("PASS fixed source recovers gen 4");

  // ---------- 3. supervisor 自更新：标记一刻不断，pid 还是启动器 ----------
  const firstSupervisor = readMarker()?.supervisorPid;
  let missing = 0;
  let polling = true;
  const watcher = (async () => {
    while (polling) {
      if (!readMarker()) missing += 1;
      await delay(20);
    }
  })();
  fs.appendFileSync(
    path.join(root, "scripts/dev-supervisor.mjs"),
    "\n// port guard smoke reload\n",
  );
  await waitStatus("ready", 5);
  polling = false;
  await watcher;
  marker = readMarker();
  assert.equal(missing, 0, "marker stayed while the supervisor reloaded");
  assert.equal(marker?.pid, launcherPid);
  assert.notEqual(
    marker?.supervisorPid,
    firstSupervisor,
    "the new supervisor took over the marker",
  );
  log(
    `PASS supervisor self-reload: marker never missing, supervisorPid ${firstSupervisor} -> ${marker?.supervisorPid}`,
  );

  // ---------- 4. 停掉 pnpm dev：标记删掉，端口交还 ----------
  await child.stop();
  await stopRecordedProcesses();
  assert.equal(fs.existsSync(markerFile), false, "marker removed on stop");
  const afterStop = await discover({
    dataDir: path.join(home, ".superhive-desktop"),
    preferredPort: port,
    devMarker: () => readMarker(),
  });
  assert.deepEqual(afterStop, { kind: "start", port });
  log(`PASS pnpm dev stopped: marker removed, discover may use port ${port} again`);
} catch (error) {
  console.error("Smoke failed:", (error as Error).message);
  fs.writeFileSync(path.join(root, "smoke.log"), logs, { mode: 0o600 });
  console.error(`Local diagnostics: ${path.join(root, "smoke.log")}`);
  process.exitCode = 1;
} finally {
  await child?.stop();
  await stopRecordedProcesses();
  if (!process.exitCode) fs.rmSync(root, { recursive: true, force: true });
}

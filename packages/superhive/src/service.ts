import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DOCS_URL } from "./docs-url.js";
import { superhiveHome } from "./home-dir.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { sqliteLoadError, sqliteMissingMessage } from "./server-deps.js";
import { spawnBackground } from "./background-process.js";
import { devMarkerFor, waitForDevHive, type DevMarker, type DevWait } from "./dev-marker.js";
import { acquireStartLock } from "./start-lock.js";
import { hostsToCheck, nextFreePort, portInUse } from "./port-check.js";
import {
  askBusyChoice,
  handoverBlocker,
  readLocalAgents,
  waitForIdle,
  type LocalAgentSnapshot,
} from "./restart-handover.js";

type ServiceStartOptions = {
  host: string;
  port: number;
  publicUrl?: string;
  /** 仅在关闭时记录 false，restart 时沿用 */
  localAgents?: false;
  /** 仅在开启时记录 true，restart / autostart 时沿用 */
  trustLoopback?: true;
};

export type ServiceState = {
  pid: number;
  instanceId: string;
  healthUrl: string;
  publicUrl: string;
  dataDir: string;
  logPath: string;
  startedAt: string;
  startOptions?: ServiceStartOptions;
  /** 请 Server 正常退出用的口令（POST /api/local/shutdown）；Windows 上没有 SIGTERM 可用 */
  shutdownToken?: string;
};

const startUsage = `
用法：
  hive start [选项]

选项：
  --host ADDRESS     监听地址（默认 0.0.0.0）
  --port PORT        监听端口（默认 8787）
  --data-dir PATH    数据、PID 和日志目录（默认 ~/.superhive）
  --public-url URL   对外访问地址；反向代理或多网卡时使用
  --token TOKEN      固定 Join Token；默认首次启动时自动生成
  --no-local-agents  关闭网页上的"在本机启动 Agent"
  --trust-loopback   恢复旧版"回环地址即认房主"（仅限无任何转发的纯单机环境；有代理/TCP 转发时切勿开启）
  --foreground       在前台运行，不启动后台进程
  --no-open          启动后不自动用默认浏览器打开网页
`;

const stopUsage = `
用法：
  hive stop [--data-dir PATH]
`;

const openUsage = `
用法：
  hive open [选项]

选项：
  --data-dir PATH    数据、PID 和日志目录（默认 ~/.superhive）
  --port PORT        指定端口（未指定时沿用正在运行的实例端口）
  --print            只打印带房主凭证的链接，不打开浏览器（此链接等同房主凭证，请勿发给他人）
`;

const restartUsage = `
用法：
  hive restart [选项]

说明：
  默认沿用上次启动时的 host、port 和 public-url；显式传入的选项会覆盖原配置。
  本机 Agent 不下线：旧 Server 把它们交给新 Server 接管，正在跑的任务继续做完，回复照常送达。
  交接不了时（正在运行的是旧版 Server、换了端口或 Join Token、关掉本机 Agent），有 Agent 正在干活
  就先问你：等它们做完再重启，还是立即重启（中断任务）；不在终端里运行时等它们做完。

选项：
  --host ADDRESS     监听地址
  --port PORT        监听端口
  --data-dir PATH    数据、PID 和日志目录（默认 ~/.superhive）
  --public-url URL   对外访问地址
  --token TOKEN      更新固定 Join Token
  --no-local-agents  关闭网页上的"在本机启动 Agent"
  --local-agents     重新开启网页上的"在本机启动 Agent"
  --trust-loopback   恢复旧版"回环地址即认房主"（仅限无任何转发的纯单机环境）
  --no-trust-loopback 关闭 --trust-loopback，恢复默认按本机密钥认房主
  --open             重启后用默认浏览器打开网页（默认不打开，已开着的页面刷新即可）
  --foreground       重启后在前台运行
  --wait             交接不了时不问，等本机 Agent 手上的任务做完再重启（最多 30 分钟）
  --force            交接不了时不问也不等，立即重启（会中断正在跑的任务）
`;

function pathsFor(dataDir?: string): {
  dataDir: string;
  statePath: string;
  databasePath: string;
  logPath: string;
} {
  const resolved = path.resolve(dataDir ?? superhiveHome());
  return {
    dataDir: resolved,
    statePath: path.join(resolved, "server.json"),
    databasePath: path.join(resolved, "hive.sqlite"),
    logPath: path.join(resolved, "server.log"),
  };
}

function readState(statePath: string): ServiceState | undefined {
  try {
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Partial<ServiceState>;
    if (
      typeof value.pid !== "number" ||
      !Number.isSafeInteger(value.pid) ||
      typeof value.instanceId !== "string" ||
      typeof value.healthUrl !== "string" ||
      typeof value.publicUrl !== "string" ||
      typeof value.dataDir !== "string" ||
      typeof value.logPath !== "string" ||
      typeof value.startedAt !== "string"
    ) {
      return undefined;
    }
    const rawStartOptions = value.startOptions as Partial<ServiceStartOptions> | undefined;
    const startOptions =
      rawStartOptions &&
      typeof rawStartOptions.host === "string" &&
      typeof rawStartOptions.port === "number" &&
      Number.isSafeInteger(rawStartOptions.port) &&
      rawStartOptions.port >= 1 &&
      rawStartOptions.port <= 65_535 &&
      (rawStartOptions.publicUrl === undefined || typeof rawStartOptions.publicUrl === "string")
        ? {
            host: rawStartOptions.host,
            port: rawStartOptions.port,
            ...(rawStartOptions.publicUrl ? { publicUrl: rawStartOptions.publicUrl } : {}),
            ...(rawStartOptions.localAgents === false ? { localAgents: false as const } : {}),
            ...(rawStartOptions.trustLoopback === true ? { trustLoopback: true as const } : {}),
          }
        : undefined;
    return {
      pid: value.pid,
      instanceId: value.instanceId,
      healthUrl: value.healthUrl,
      publicUrl: value.publicUrl,
      dataDir: value.dataDir,
      logPath: value.logPath,
      startedAt: value.startedAt,
      ...(startOptions ? { startOptions } : {}),
      ...(typeof value.shutdownToken === "string" ? { shutdownToken: value.shutdownToken } : {}),
    };
  } catch {
    return undefined;
  }
}

export function readServiceState(dataDir: string): ServiceState | undefined {
  return readState(pathsFor(dataDir).statePath);
}

function writeState(statePath: string, state: ServiceState): void {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/**
 * 只删这个实例的 server.json：桌面端、另一个 hive start 可能刚写了它们自己的（比如这边的 Server 没起来、
 * 那边的起来了），不能顺手删掉，否则 hive stop、桌面端都找不到正在运行的那个
 */
export function removeStateIf(statePath: string, instanceId: string): void {
  const current = readState(statePath);
  if (!current || current.instanceId === instanceId) rmSync(statePath, { force: true });
}

/**
 * server.json 记的 Server 进程在、一分钟内刚起，只是还没通过健康检查：多半正在启动，等它一会儿（最多 15 秒），
 * 不当成过期的删掉
 */
async function startingState(
  statePath: string,
  options: { waitMs?: number; now?: () => number } = {},
): Promise<ServiceState | undefined> {
  const now = options.now ?? Date.now;
  const state = readState(statePath);
  if (!state || !processExists(state.pid)) return undefined;
  const age = now() - Date.parse(state.startedAt);
  if (!(age >= 0 && age < 60_000)) return undefined;
  const deadline = now() + (options.waitMs ?? 15_000);
  while (now() < deadline && processExists(state.pid)) {
    if (await healthMatches(state.healthUrl, state.instanceId)) return state;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

/** server.json 记的 Server 还在、健康检查对得上：返回它 */
async function runningState(statePath: string): Promise<ServiceState | undefined> {
  const state = readState(statePath);
  return state &&
    processExists(state.pid) &&
    (await healthMatches(state.healthUrl, state.instanceId))
    ? state
    : undefined;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function healthMatches(url: string, instanceId: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return false;
    const payload = (await response.json()) as { status?: string; instanceId?: string };
    return payload.status === "ok" && payload.instanceId === instanceId;
  } catch {
    return false;
  }
}

/** 端口上是不是一个健康的 Hive（谁起的都算） */
async function healthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return false;
    return ((await response.json()) as { status?: string }).status === "ok";
  } catch {
    return false;
  }
}

/**
 * 端口归仓库里的 pnpm dev 管（dev-supervisor 留了标记）时不另起 Server：它换代时端口会空几秒，
 * 趁这时候起一个会把端口占走，开发版新一代就起不来了（rd #8876）。先等它起来（最多 60 秒），
 * 然后说明端口上是开发版、要另起就换 --port；等不到也不占它的端口。没有标记时什么都不做。
 */
export async function guardDevPort(options: {
  port: number;
  healthUrl: string;
  dataDir: string;
  read?: () => DevMarker | undefined;
  probe?: () => Promise<boolean>;
  alive?: (pid: number) => boolean;
  log?: (line: string) => void;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<void> {
  const alive = options.alive ?? processExists;
  const log = options.log ?? ((line: string) => console.log(line));
  const owner = (marker: DevMarker) =>
    `pnpm dev，pid ${marker.pid}${marker.repo ? `，${marker.repo}` : ""}`;
  const result: DevWait = await waitForDevHive({
    read: options.read ?? (() => devMarkerFor(options.port)),
    probe: options.probe ?? (() => healthy(options.healthUrl)),
    alive,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    onWait: (marker) =>
      log(
        `[hive] 端口 ${options.port} 归开发版 Hive（${owner(marker)}）管，它正在重启；等它起来，最多 60 秒…`,
      ),
  });
  if (result.kind === "ready")
    throw new Error(
      `端口 ${options.port} 上是开发版 Hive（${owner(result.marker)}），不另起一个：打开 ${new URL(options.healthUrl).origin} 就是它。要用 ${options.dataDir} 的数据另起一个，加 --port 换个端口。`,
    );
  if (result.kind === "timeout")
    throw new Error(
      `端口 ${options.port} 归开发版 Hive（${owner(result.marker)}）管，它 ${Math.round(result.waitedMs / 1_000)} 秒内没起来（状态：${result.marker.state ?? "未知"}）。不会占它的端口：请看本机 dev 终端，或先停掉那个 pnpm dev，或加 --port 换个端口。`,
    );
  if (result.kind === "gone")
    log(
      `[hive] 开发版 Hive（${owner(result.marker)}）已经停了，端口 ${options.port} 空出来了，接着启动。`,
    );
}

/**
 * 端口被别的程序占着时不起 Server：报一句人话，给一个现在空着的端口。命令行版不自动换端口：端口是用户定的，
 * hive restart、开机自启都沿用它，悄悄换了，别人手里的地址和邀请链接就打不开了。
 * 端口上是一个 Hive 时说明是它、该打开哪里（同一份数据的在这之前就认出来直接用了，到这里的用的是别的数据目录）
 */
export async function portTakenError(options: {
  port: number;
  /** 要试的地址，见 hostsToCheck */
  hosts: readonly string[];
  healthUrl: string;
  dataDir: string;
  /** hive restart 换端口：正在运行的 Hive 没停，还在这个端口上 */
  keptOn?: number;
  inUse?: typeof portInUse;
  isHive?: (healthUrl: string) => Promise<boolean>;
}): Promise<Error | undefined> {
  const { port, keptOn } = options;
  const inUse = options.inUse ?? portInUse;
  if (!(await inUse(port, options.hosts))) return undefined;
  const next = await nextFreePort(port, options.hosts, { inUse });
  const change = next ? `加 --port ${next} 换个端口（${next} 现在空着）` : "加 --port 换个端口";
  const kept = keptOn ? `没有重启，Hive 还在端口 ${keptOn} 上照常运行` : undefined;
  if (await (options.isHive ?? healthy)(options.healthUrl)) {
    const origin = new URL(options.healthUrl).origin;
    return new Error(
      kept
        ? `端口 ${port} 上已经有另一个 Hive 在跑（用的不是 ${options.dataDir} 的数据，打开 ${origin} 就是它），${kept}。${change}。`
        : `端口 ${port} 上已经有一个 Hive 在跑，用的不是 ${options.dataDir} 的数据，不另起一个：打开 ${origin} 就是它。要用这份数据另起一个，${change}。`,
    );
  }
  return new Error(
    `端口 ${port} 已经被别的程序占用了，${kept ?? "Hive 没有启动"}。${change}；想用 ${port}，先关掉占着它的程序。`,
  );
}

/** 健康检查和本机浏览器走的地址：听通配地址时走回环地址 */
function probeHostFor(host: string): string {
  return host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
}

function healthUrlFor(probeHost: string, port: number): string {
  return `http://${probeHost.includes(":") ? `[${probeHost}]` : probeHost}:${port}/health`;
}

/** Server 进程没等到健康检查就退了（多半是端口绑不上，日志里有原因） */
class ServerExitedEarly extends Error {}

async function waitUntilReady(healthUrl: string, instanceId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await healthMatches(healthUrl, instanceId)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Server 未能在 15 秒内启动，请查看日志。");
}

async function fetchPublicUrl(healthUrl: string, fallback: string): Promise<string> {
  try {
    const response = await fetch(new URL("/api/meta", healthUrl));
    if (!response.ok) return fallback;
    const payload = (await response.json()) as { httpUrl?: string };
    return payload.httpUrl ?? fallback;
  } catch {
    return fallback;
  }
}

function printStarted(state: ServiceState, alreadyRunning = false): void {
  const defaultDataDir = pathsFor().dataDir;
  const dataDirArgument =
    state.dataDir === defaultDataDir ? "" : ` --data-dir ${shellQuote(state.dataDir)}`;
  const restartCommand = `npx superhive restart${dataDirArgument}`;
  const stopCommand =
    state.dataDir === defaultDataDir
      ? "npx superhive stop"
      : `npx superhive stop${dataDirArgument}`;
  console.log(`[hive] ${alreadyRunning ? "服务已经在运行" : "服务已启动"}（PID ${state.pid}）`);
  console.log(`[hive] Web UI：${state.publicUrl}`);
  console.log(`[hive] 日志：${state.logPath}`);
  console.log(`[hive] 重启：${restartCommand}`);
  console.log(`[hive] 停止：${stopCommand}`);
  console.log(`[hive] 文档：${DOCS_URL}`);
}

/** 问正在运行的 Server 房主密码设了没有；没设时拿一次性设置链接的路径。旧版 Server、拿不到时为 undefined */
export async function ownerPasswordState(
  state: ServiceState,
): Promise<{ set: boolean; setupPath?: string } | undefined> {
  if (!state.shutdownToken) return undefined;
  try {
    const response = await fetch(new URL("/api/local/launcher/owner-password", state.healthUrl), {
      headers: { "x-hive-shutdown": state.shutdownToken },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { set?: unknown; setupPath?: unknown };
    return {
      set: payload.set === true,
      ...(typeof payload.setupPath === "string" ? { setupPath: payload.setupPath } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 还没设房主密码：打印一次性设置链接（像 Jupyter 的带 token 链接）。
 * 云服务器上没有本机浏览器，房主打开它设好密码，之后从任何地址输密码进入。
 */
async function printOwnerSetup(state: ServiceState): Promise<void> {
  const owner = await ownerPasswordState(state);
  if (!owner || owner.set || !owner.setupPath) return;
  console.log(`[hive] 设置房主密码（一次性链接）：${state.publicUrl}${owner.setupPath}`);
  console.log(
    "[hive]   在云服务器上：把地址换成你在浏览器里打开的地址（例如公网 IP），只有 ?setup= 后面那段要紧。",
  );
  console.log("[hive]   也可以运行 npx superhive owner password 直接在终端里设。");
}

/**
 * 用默认浏览器打开网页。打开的是本机地址（127.0.0.1）：在 Server 所在电脑上打开才是房主身份。
 * 没有图形界面（SSH、CI、Linux 无显示）或设置了 BROWSER=none / HIVE_NO_OPEN 时不打开；打不开也不影响启动。
 */
export function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CI || env.HIVE_NO_OPEN || env.BROWSER === "none") return false;
  let command: string;
  let args: string[];
  if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", '""', url];
  } else {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
    command = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export const LOCAL_SECRET_FILENAME = "local-secret";

/** 读取数据目录下的本机密钥文件；不存在或为空时返回 undefined */
export function readLocalSecret(dataDir: string): string | undefined {
  try {
    const value = readFileSync(path.join(dataDir, LOCAL_SECRET_FILENAME), "utf8").trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function localBrowserUrl(origin: string, dataDir: string): string {
  const secret = readLocalSecret(dataDir);
  return secret ? `${origin}/#local=${encodeURIComponent(secret)}` : origin;
}

function openWebUi(state: ServiceState, enabled: boolean): void {
  if (!enabled) return;
  const local = new URL(state.healthUrl).origin;
  if (openBrowser(localBrowserUrl(local, state.dataDir)))
    console.log(`[hive] 已在默认浏览器打开 ${local}（不想自动打开可加 --no-open）`);
}

export async function openService(
  args = process.argv.slice(3),
  deps: { openBrowser?: (url: string) => boolean } = {},
): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      "data-dir": { type: "string" },
      port: { type: "string" },
      print: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(openUsage);
    return;
  }

  let requestedPort: number | undefined;
  if (parsed.values.port !== undefined) {
    requestedPort = Number.parseInt(parsed.values.port, 10);
    if (!Number.isSafeInteger(requestedPort) || requestedPort < 1 || requestedPort > 65_535) {
      throw new Error(`端口无效：${parsed.values.port}`);
    }
  }

  const servicePaths = pathsFor(parsed.values["data-dir"]);
  const state = await runningState(servicePaths.statePath);
  if (!state) {
    throw new Error("没有找到正在运行的 Hive Server，请先运行 hive start。");
  }

  const originUrl = new URL(state.healthUrl);
  const runningPort = Number.parseInt(
    originUrl.port || (originUrl.protocol === "https:" ? "443" : "80"),
    10,
  );
  if (requestedPort !== undefined && requestedPort !== runningPort) {
    throw new Error(
      `指定端口 ${requestedPort} 与正在运行的 Hive 实例（${originUrl.origin}）不一致；如使用了自定义数据目录请加上 --data-dir。`,
    );
  }

  const origin = originUrl.origin;
  const secret = readLocalSecret(state.dataDir);
  if (!secret && !state.startOptions?.trustLoopback) {
    console.warn(
      `[hive] 警告：未找到本机密钥文件（${LOCAL_SECRET_FILENAME}），将不带本机凭证打开。`,
    );
  }
  const url = localBrowserUrl(origin, state.dataDir);
  if (parsed.values.print) {
    console.log(url);
    console.log("[hive] 提示：以上链接等同房主凭证，请勿发给他人。");
    return;
  }

  const launch = deps.openBrowser ?? openBrowser;
  if (launch(url)) {
    console.log(`[hive] 已在默认浏览器打开 ${origin}`);
    return;
  }
  console.log(`[hive] 无法自动打开浏览器，请在本机浏览器打开：${url}`);
  console.log("[hive] 提示：以上链接等同房主凭证，请勿发给他人。");
}

export async function startService(
  args = process.argv.slice(3),
  internal: {
    /** hive restart 已经拿着启动锁（停旧 Server 之前就拿了，桌面端据此知道马上会有新的） */
    startLockHeld?: boolean;
  } = {},
): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      host: { type: "string", default: "0.0.0.0" },
      port: { type: "string", default: "8787" },
      "data-dir": { type: "string" },
      "public-url": { type: "string" },
      token: { type: "string" },
      "no-local-agents": { type: "boolean", default: false },
      "trust-loopback": { type: "boolean", default: false },
      foreground: { type: "boolean", default: false },
      "no-open": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(startUsage);
    return;
  }
  const open = !parsed.values["no-open"];

  const port = Number.parseInt(parsed.values.port, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`端口无效：${parsed.values.port}`);
  }
  if (parsed.values["public-url"]) new URL(parsed.values["public-url"]);

  const servicePaths = pathsFor(parsed.values["data-dir"]);
  mkdirSync(servicePaths.dataDir, { recursive: true, mode: 0o700 });
  const alreadyRunning = async (state: ServiceState) => {
    printStarted(state, true);
    await printOwnerSetup(state);
    openWebUi(state, open);
  };
  const existing = await runningState(servicePaths.statePath);
  if (existing) return alreadyRunning(existing);
  if (internal.startLockHeld) return startLocked(parsed, servicePaths, open, alreadyRunning);

  // 和桌面端、另一个 hive start 共用一把启动锁：同时启动时后到的一方等前一个起好，连上它，不另起一个
  let found: ServiceState | undefined;
  const lock = await acquireStartLock({
    dataDir: servicePaths.dataDir,
    by: "hive start",
    alive: processExists,
    onBusy: async () => Boolean((found = await runningState(servicePaths.statePath))),
    onWait: (owner) =>
      console.log(
        `[hive] ${owner?.by || "另一个程序"}${owner ? `（PID ${owner.pid}）` : ""}正在启动 Hive Server，等它起好后直接用它…`,
      ),
  });
  if (!lock) return alreadyRunning(found!);
  try {
    await startLocked(parsed, servicePaths, open, alreadyRunning);
  } finally {
    lock.release();
  }
}

/** 拿着启动锁起 Server：这时不会有别人在起，server.json 里的要么是在跑的、要么是过期的 */
async function startLocked(
  parsed: {
    values: {
      host: string;
      port: string;
      "public-url"?: string | undefined;
      token?: string | undefined;
      "no-local-agents"?: boolean | undefined;
      "trust-loopback"?: boolean | undefined;
      foreground?: boolean | undefined;
    };
  },
  servicePaths: ReturnType<typeof pathsFor>,
  open: boolean,
  alreadyRunning: (state: ServiceState) => Promise<void>,
): Promise<void> {
  const port = Number.parseInt(parsed.values.port, 10);
  // 等锁的时候前一个刚好起好了；或者不认启动锁的旧版桌面端刚起了一个、还在等健康检查
  const existing =
    (await runningState(servicePaths.statePath)) ?? (await startingState(servicePaths.statePath));
  if (existing) return alreadyRunning(existing);
  const stale = readState(servicePaths.statePath);
  if (stale) removeStateIf(servicePaths.statePath, stale.instanceId);

  const probeHost = probeHostFor(parsed.values.host);
  const healthUrl = healthUrlFor(probeHost, port);
  await guardDevPort({ port, healthUrl, dataDir: servicePaths.dataDir });
  const portCheck = {
    port,
    hosts: hostsToCheck(parsed.values.host, probeHost),
    healthUrl,
    dataDir: servicePaths.dataDir,
  };
  const portError = await portTakenError(portCheck);
  if (portError) throw portError;

  const serverEntry = fileURLToPath(new URL("./server/index.js", import.meta.url));
  const staticDir = fileURLToPath(new URL("../web", import.meta.url));
  if (!existsSync(serverEntry) || !existsSync(path.join(staticDir, "index.html"))) {
    throw new Error(
      "当前安装包缺少 Server 或 Web UI 构建产物。仓库开发请使用 pnpm dev；发布前请重新构建 npm 包。",
    );
  }

  const sqliteError = sqliteLoadError();
  if (sqliteError) throw new Error(sqliteMissingMessage(sqliteError));

  const instanceId = randomUUID();
  const fallbackPublicUrl = parsed.values["public-url"] ?? new URL(healthUrl).origin;
  const shutdownToken = randomUUID();
  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HIVE_HOST: parsed.values.host,
    HIVE_PORT: String(port),
    HIVE_DATABASE: servicePaths.databasePath,
    HIVE_STATIC_DIR: staticDir,
    HIVE_INSTANCE_ID: instanceId,
    HIVE_SHUTDOWN_TOKEN: shutdownToken,
    HIVE_SERVICE_MODE: parsed.values.foreground ? "foreground" : "background",
    ...(parsed.values["public-url"] ? { HIVE_PUBLIC_URL: parsed.values["public-url"] } : {}),
    ...(parsed.values.token ? { HIVE_TOKEN: parsed.values.token } : {}),
    ...(parsed.values["no-local-agents"] ? { HIVE_LOCAL_AGENTS: "0" } : {}),
    ...(parsed.values["trust-loopback"] ? { HIVE_TRUST_LOOPBACK: "1" } : {}),
  };
  if (parsed.values["trust-loopback"]) {
    console.warn(
      "[hive] 警告：已开启 --trust-loopback，回环地址且无代理头的请求会被直接认作房主；前面有反向代理或纯 TCP 转发时请勿开启。",
    );
  }

  if (parsed.values.foreground) {
    Object.assign(process.env, serverEnv);
    const state: ServiceState = {
      pid: process.pid,
      instanceId,
      shutdownToken,
      healthUrl,
      publicUrl: fallbackPublicUrl,
      dataDir: servicePaths.dataDir,
      logPath: "标准输出（前台运行）",
      startedAt: new Date().toISOString(),
      startOptions: {
        host: parsed.values.host,
        port,
        ...(parsed.values["public-url"] ? { publicUrl: parsed.values["public-url"] } : {}),
        ...(parsed.values["no-local-agents"] ? { localAgents: false as const } : {}),
        ...(parsed.values["trust-loopback"] ? { trustLoopback: true as const } : {}),
      },
    };
    writeState(servicePaths.statePath, state);
    const cleanup = () => removeStateIf(servicePaths.statePath, instanceId);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
    await import(new URL("./server/index.js", import.meta.url).href);
    await waitUntilReady(healthUrl, instanceId);
    state.publicUrl = await fetchPublicUrl(healthUrl, fallbackPublicUrl);
    writeState(servicePaths.statePath, state);
    printStarted(state);
    await printOwnerSetup(state);
    openWebUi(state, open);
    return;
  }

  const logFd = openSync(servicePaths.logPath, "a", 0o600);
  let launched: ReturnType<typeof spawnBackground>;
  try {
    // 后台常驻：CLI 退出后 Server 照样运行；Windows 上给它一个看不见的控制台，它再拉起的命令不会弹窗
    launched = spawnBackground(process.execPath, [serverEntry], { env: serverEnv, logFd });
  } finally {
    closeSync(logFd);
  }
  let serverPid: number;
  try {
    serverPid = await launched.pid;
  } catch (error) {
    throw new Error(
      `无法创建 Hive Server 后台进程：${(error as Error).message}。日志：${servicePaths.logPath}`,
    );
  }
  const exitError = (detail: string) => new ServerExitedEarly(`Server 进程提前退出（${detail}）。`);
  const childExited = new Promise<void>((_resolve, reject) => {
    const child = launched.child;
    if (child) {
      child.once("exit", (code, signal) =>
        reject(exitError(signal ?? `exit ${code ?? "unknown"}`)),
      );
      return;
    }
    // Windows 上 Server 由 PowerShell 代为拉起，拿不到退出事件，只能轮询
    const poll = setInterval(() => {
      if (processExists(serverPid)) return;
      clearInterval(poll);
      reject(exitError("exit unknown"));
    }, 500);
    poll.unref();
  });
  childExited.catch(() => undefined);

  const state: ServiceState = {
    pid: serverPid,
    instanceId,
    healthUrl,
    shutdownToken,
    publicUrl: fallbackPublicUrl,
    dataDir: servicePaths.dataDir,
    logPath: servicePaths.logPath,
    startedAt: new Date().toISOString(),
    startOptions: {
      host: parsed.values.host,
      port,
      ...(parsed.values["public-url"] ? { publicUrl: parsed.values["public-url"] } : {}),
      ...(parsed.values["no-local-agents"] ? { localAgents: false as const } : {}),
      ...(parsed.values["trust-loopback"] ? { trustLoopback: true as const } : {}),
    },
  };
  writeState(servicePaths.statePath, state);
  try {
    await Promise.race([waitUntilReady(healthUrl, instanceId), childExited]);
  } catch (error) {
    if (processExists(serverPid)) process.kill(serverPid, "SIGTERM");
    removeStateIf(servicePaths.statePath, instanceId);
    // 没起来是因为这份数据已经有别的 Server 在用（不认启动锁的旧版桌面端恰好同时起了一个）：用它
    const other = await runningState(servicePaths.statePath);
    if (other) return alreadyRunning(other);
    // 检查完端口、起 Server 的这一会儿被别的程序抢先占了
    const taken = error instanceof ServerExitedEarly ? await portTakenError(portCheck) : undefined;
    if (taken) throw taken;
    throw new Error(`${(error as Error).message}日志：${servicePaths.logPath}`);
  }
  state.publicUrl = await fetchPublicUrl(healthUrl, fallbackPublicUrl);
  writeState(servicePaths.statePath, state);
  printStarted(state);
  await printOwnerSetup(state);
  openWebUi(state, open);
}

export async function stopService(args = process.argv.slice(3)): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      "data-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(stopUsage);
    return;
  }

  const servicePaths = pathsFor(parsed.values["data-dir"]);
  const state = readState(servicePaths.statePath);
  if (!state) {
    console.log("[hive] 没有找到正在运行的 Hive Server。");
    return;
  }
  if (!processExists(state.pid)) {
    removeStateIf(servicePaths.statePath, state.instanceId);
    console.log("[hive] Hive Server 已经停止，已清理过期状态。");
    return;
  }
  if (!(await healthMatches(state.healthUrl, state.instanceId))) {
    throw new Error(`PID ${state.pid} 与记录的 Hive 实例不匹配，为避免停止其他进程，已拒绝操作。`);
  }

  await stopRunning(servicePaths, state);
}

/**
 * 请正在运行的 Server 退出。handover 时请它把本机 Agent 交给下一个 Server（不结束进程），
 * 返回 Server 是否答应了交接。
 */
async function stopRunning(
  servicePaths: ReturnType<typeof pathsFor>,
  state: ServiceState,
  options: { handover?: boolean } = {},
): Promise<{ handedOver: boolean }> {
  // 先请 Server 自己退出（让本机 Agent 正常下线、IM 断开）；Windows 上信号就是强制结束，只能这样
  let handedOver = false;
  const asked = state.shutdownToken
    ? await fetch(new URL("/api/local/shutdown", state.healthUrl), {
        method: "POST",
        headers: {
          "x-hive-shutdown": state.shutdownToken,
          ...(options.handover ? { "content-type": "application/json" } : {}),
        },
        ...(options.handover ? { body: JSON.stringify({ handover: true }) } : {}),
        signal: AbortSignal.timeout(3_000),
      }).then(
        async (response) => {
          if (!response.ok) return false;
          const payload = (await response.json().catch(() => ({}))) as { handover?: unknown };
          handedOver = payload.handover === true;
          return true;
        },
        () => false,
      )
    : false;
  if (!asked) process.kill(state.pid, "SIGTERM");
  const deadline = Date.now() + (asked ? 10_000 : 5_000);
  while (processExists(state.pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (processExists(state.pid)) process.kill(state.pid, "SIGKILL");
  removeStateIf(servicePaths.statePath, state.instanceId);
  console.log(`[hive] 已停止 Hive Server（PID ${state.pid}）。`);
  return { handedOver };
}

/** 由 hive start 启动的 Server 是否还在运行（只看记录的进程在不在，不做健康检查） */
export function serviceRunning(dataDir?: string): boolean {
  const state = readState(pathsFor(dataDir).statePath);
  return Boolean(state && processExists(state.pid));
}

/** 上次 hive start 的启动参数（host、port、public-url、是否关闭本机 Agent），给开机自启沿用 */
export function savedStartArgs(dataDir?: string): string[] {
  const servicePaths = pathsFor(dataDir);
  const options = optionsFromLegacyState(readState(servicePaths.statePath));
  const args: string[] = [];
  if (options && options.host !== "0.0.0.0") args.push("--host", options.host);
  if (options && options.port !== 8787) args.push("--port", String(options.port));
  if (options?.publicUrl) args.push("--public-url", options.publicUrl);
  if (options?.localAgents === false) args.push("--no-local-agents");
  if (options?.trustLoopback) args.push("--trust-loopback");
  if (dataDir) args.push("--data-dir", servicePaths.dataDir);
  return args;
}

function optionsFromLegacyState(state: ServiceState | undefined): ServiceStartOptions | undefined {
  if (!state) return undefined;
  if (state.startOptions) return state.startOptions;
  try {
    const port = Number.parseInt(new URL(state.healthUrl).port, 10);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return undefined;
    return { host: "0.0.0.0", port };
  } catch {
    return undefined;
  }
}

export async function restartService(args = process.argv.slice(3)): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      "data-dir": { type: "string" },
      "public-url": { type: "string" },
      token: { type: "string" },
      "no-local-agents": { type: "boolean" },
      "local-agents": { type: "boolean" },
      "trust-loopback": { type: "boolean" },
      "no-trust-loopback": { type: "boolean" },
      foreground: { type: "boolean", default: false },
      open: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      wait: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(restartUsage);
    return;
  }

  const servicePaths = pathsFor(parsed.values["data-dir"]);
  const previousOptions = optionsFromLegacyState(readState(servicePaths.statePath));
  const host = parsed.values.host ?? previousOptions?.host ?? "0.0.0.0";
  const port = parsed.values.port ?? String(previousOptions?.port ?? 8787);
  const publicUrl = parsed.values["public-url"] ?? previousOptions?.publicUrl;
  const startArgs = ["--host", host, "--port", port];
  if (parsed.values["data-dir"]) startArgs.push("--data-dir", parsed.values["data-dir"]);
  if (publicUrl) startArgs.push("--public-url", publicUrl);
  if (parsed.values.token) startArgs.push("--token", parsed.values.token);
  const localAgentsOff = parsed.values["local-agents"]
    ? false
    : (parsed.values["no-local-agents"] ?? previousOptions?.localAgents === false);
  if (localAgentsOff) startArgs.push("--no-local-agents");
  const trustLoopback = parsed.values["no-trust-loopback"]
    ? false
    : (parsed.values["trust-loopback"] ?? previousOptions?.trustLoopback === true);
  if (trustLoopback) startArgs.push("--trust-loopback");
  if (parsed.values.foreground) startArgs.push("--foreground");
  // 重启时网页多半已经开着（刷新即可），默认不再新开一个标签页
  if (!parsed.values.open) startArgs.push("--no-open");

  const state = readState(servicePaths.statePath);
  const running =
    state && processExists(state.pid) && (await healthMatches(state.healthUrl, state.instanceId));
  if (!state || !running) {
    await stopService(parsed.values["data-dir"] ? ["--data-dir", parsed.values["data-dir"]] : []);
    console.log("[hive] 正在启动 Hive Server…");
    await startService(startArgs);
    return;
  }

  // 换端口重启：新端口被别的程序占着，就别先把正在跑的停了（停了再起不来，Hive 就没了）
  const nextPort = Number.parseInt(port, 10);
  const currentPort = previousOptions?.port ?? 8787;
  if (Number.isSafeInteger(nextPort) && nextPort !== currentPort) {
    const probeHost = probeHostFor(host);
    const taken = await portTakenError({
      port: nextPort,
      hosts: hostsToCheck(host, probeHost),
      healthUrl: healthUrlFor(probeHost, nextPort),
      dataDir: servicePaths.dataDir,
      keptOn: currentPort,
    });
    if (taken) throw taken;
  }

  // 能交接就交接：本机 Agent 不下线，正在跑的任务继续，由新 Server 接管
  const before = readLocalAgents(servicePaths.databasePath);
  const blocker = handoverBlocker({
    serverSupports: await healthSupportsHandover(state.healthUrl),
    canAskShutdown: Boolean(state.shutdownToken),
    previous: {
      host: previousOptions?.host ?? "0.0.0.0",
      port: previousOptions?.port ?? 8787,
      localAgentsOff: previousOptions?.localAgents === false,
    },
    next: { host, port: Number.parseInt(port, 10), localAgentsOff },
    tokenChanged: Boolean(parsed.values.token),
  });
  // 能交接就总是请求交接：Server 没开本机 Agent 时会忽略，读不到数据库也不影响
  const handover = !blocker;
  if (blocker && !parsed.values.force) {
    const proceed = await confirmInterruption(servicePaths.databasePath, blocker, {
      wait: Boolean(parsed.values.wait),
    });
    if (!proceed) {
      console.log("[hive] 已取消，Hive Server 没有重启。");
      return;
    }
  }

  // 停旧 Server 之前就拿启动锁：桌面端看到它的 Server 退了、启动锁有人拿着，就知道是换代重启，
  // 等新 Server 起来自动连回去，不盖「Server 已停止」；另一个 hive start 也不会趁空档另起一个
  const lock = await acquireStartLock({
    dataDir: servicePaths.dataDir,
    by: "hive restart",
    alive: processExists,
    onWait: (owner) =>
      console.log(
        `[hive] ${owner?.by || "另一个程序"}${owner ? `（PID ${owner.pid}）` : ""}正在启动 Hive Server，等它好了再重启…`,
      ),
  });
  let handedOver = false;
  try {
    ({ handedOver } = await stopRunning(servicePaths, state, { handover }));
    if (handover && !handedOver)
      console.warn("[hive] Server 没有接受交接，本机 Agent 已随旧 Server 下线，重启后会重新拉起。");
    console.log("[hive] 正在重新启动 Hive Server…");
    await startService(startArgs, { startLockHeld: true });
  } finally {
    lock?.release();
  }
  if (handedOver && before) reportHandover(servicePaths.databasePath, before);
}

/** 新版 Server 的 /health 带 handover: true，表示能把本机 Agent 交给下一个 Server */
export async function healthSupportsHandover(healthUrl: string): Promise<boolean> {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) return false;
    return ((await response.json()) as { handover?: unknown }).handover === true;
  } catch {
    return false;
  }
}

/** 交接不了：没人在忙就直接重启；有人在忙时，终端里让用户选，非终端（脚本）等它们空闲 */
async function confirmInterruption(
  databasePath: string,
  reason: string,
  options: { wait: boolean },
): Promise<boolean> {
  const snapshot = readLocalAgents(databasePath);
  if (!snapshot) {
    console.warn(
      `[hive] ${reason}；看不到本机 Agent 是否在忙，重启会让它们下线，进行中的任务会被中断。`,
    );
    return true;
  }
  if (snapshot.busy.length === 0) {
    if (snapshot.running.length > 0)
      console.log(`[hive] ${reason}；本机 Agent 都空闲，重启后会重新拉起。`);
    return true;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const choice = options.wait || !interactive ? "wait" : await askBusyChoice(snapshot.busy, reason);
  if (choice === "cancel") return false;
  if (choice === "now") return true;
  if (!interactive || options.wait)
    console.log(`[hive] ${reason}；${snapshot.busy.join("、")} 正在干活，等它们做完再重启。`);
  const still = await waitForIdle(() => readLocalAgents(databasePath)?.busy, {
    timeoutMs: WAIT_IDLE_TIMEOUT_MS,
  });
  if (still.length > 0) {
    throw new Error(
      `等了 ${WAIT_IDLE_TIMEOUT_MS / 60_000} 分钟，${still.join("、")} 还在忙，没有重启。确定要中断它们就运行 hive restart --force。`,
    );
  }
  console.log("[hive] 本机 Agent 都空闲了，开始重启。");
  return true;
}

/** 等忙的 Agent 空闲最多这么久 */
const WAIT_IDLE_TIMEOUT_MS = 30 * 60_000;

/** 新 Server 起来时已按进程号接管：进程号没变的就是接上了 */
function reportHandover(databasePath: string, before: LocalAgentSnapshot): void {
  const after = readLocalAgents(databasePath);
  if (!after) return;
  const pids = new Map(after.running.map((agent) => [agent.name, agent.pid]));
  const kept = before.running.filter((agent) => pids.get(agent.name) === agent.pid);
  const relaunched = before.running.length - kept.length;
  const busy = before.busy.filter((name) => kept.some((agent) => agent.name === name));
  console.log(
    `[hive] ${kept.length} 个本机 Agent 已由新 Server 接管，没有下线` +
      (busy.length ? `；${busy.join("、")} 手上的任务继续执行，回复照常送达` : "") +
      (relaunched ? `；另有 ${relaunched} 个没接上，已重新拉起` : "") +
      "。",
  );
  console.log("[hive] 它们跑的还是旧版本代码，空闲后会自动重启换成新版本（设置里可关自动更新）。");
}

/**
 * 给用户复制的命令里的路径加引号。不能用 JSON.stringify：它会把 Windows 路径的 \ 写成 \\，
 * 照抄到 PowerShell / cmd 里就是错的路径。
 */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return /^[\w@+=:,./\\-]+$/.test(value) ? value : `"${value.replace(/"/g, '""')}"`;
  }
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

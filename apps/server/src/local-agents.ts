import {
  agentCliVersionGap,
  serverText,
  isGoogleAgent,
  type GoogleAgentProvider,
} from "@superhive/protocol";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { spawnBackground } from "./background-process.js";
import { independentProcessEnv } from "./agent-session-env.js";
import { withoutServerOnlyEnv } from "./server-only-env.js";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  agentQuotaSchema,
  localAgentAccessSchema,
  maskProxyUrl,
  isAgentOutdated,
  runtimeMcpStatusSchema,
  runtimeReasoningEfforts,
  supportsReadOnlyAccess,
  supportsClaudeContextSettings,
  supportsReasoningEffort,
  type ClaudeCacheTtl,
  type ClaudeCompactWindow,
  type QuotaWindow,
} from "@superhive/protocol";
import type {
  AgentAvatar,
  AgentCliInstallation,
  AgentCliTool,
  AgentCodeVersion,
  CreateLocalAgentRequest,
  LocalAgent,
  LocalAgentAccess,
  LocalAgentMcpResponse,
  LocalAgentModelsResponse,
  ModelCatalogInfo,
  LocalAgentProvider,
  LocalAgentStatus,
  LocalProviderInfo,
  McpSignInState,
  RuntimeCredentialProvider,
  RuntimeMcpStatus,
} from "@superhive/protocol";
import type { RuntimeProfileStore } from "./runtime-profiles.js";
import { readCliEffort } from "./cli-effort.js";
import { codeVersionAt, packageRootOfCli } from "./code-version.js";
import {
  HiveError,
  type HiveDatabase,
  type LocalAgentConfig,
  type LocalAgentRename,
} from "./database.js";
import { expandHome, homeDirectory, isDesktopInstallDirectory } from "./local-directories.js";
import { slowOps } from "./slow-ops.js";
import { limiter, type Limiter } from "./limiter.js";
import { BeeStatusProbe } from "./bee-config.js";
import { applyProxyEnv, type ProxyEnvPatch } from "./network-proxy.js";
import { resolveCommand } from "./windows-command.js";

/**
 * 本机 Agent 管家：在 Hive Server 所在电脑上，按房主在网页上的选择拉起 `hive join` 子进程。
 * 只负责进程生命周期（启动、崩溃重启、停止、退出清理），Agent 的行为仍完全由 CLI 决定。
 * 鉴权与"是否本机请求"的判断在路由层（local-access.ts），这里假定调用方已通过校验。
 */

/** superhive CLI 的启动方式：打包后是 node + dist/cli.js，开发时是 node + tsx + src/cli.ts */
export type AgentCli = {
  command: string;
  args: string[];
  /**
   * 这份 superhive 的包目录（找随包的 pi、算代码版本）。不给时从 args 里的 cli 入口推；
   * 桌面端的命令只是程序本身加 --superhive-cli，入口在程序里面，参数里看不到，由 Server 补上
   */
  packageRoot?: string;
  /**
   * 跑 Agent 的 Node 和 Server 自己是同一个（桌面端：两者都跑在桌面端自带的 Electron 里），
   * Node 版本直接用 Server 的，不另起进程问
   */
  sameNodeAsServer?: boolean;
};

export type ChildHandle = {
  pid: number | undefined;
  /** pid 要稍后才知道时（Windows 上由 PowerShell 代为拉起）：拿到后 resolve；拉起失败时 resolve undefined */
  pidReady?: Promise<number | undefined>;
  onOutput(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null, error?: Error) => void): void;
  kill(signal: NodeJS.Signals): void;
  /** 交接给下一个 Server：停止跟踪输出和退出，但不结束进程 */
  release?(): void;
  /** 接管时读到的进程命令行（默认接管才有）：用它判断启动参数，不必再查一次进程 */
  commandLine?: string;
};

export type SpawnAgent = (
  command: string,
  args: string[],
  /** logFile：输出写到这个文件而不是管道，Server 退出后 Agent 仍能继续运行 */
  options: {
    env: Record<string, string>;
    /** 先从继承的环境里去掉的变量（不分大小写），例如「不用代理」时的 HTTPS_PROXY */
    unsetEnv?: readonly string[];
    cwd: string;
    logFile?: string;
  },
) => ChildHandle;

/** 接管上一个 Server 留下的 Agent 进程；进程已不在或不是这个 Agent 时返回 undefined */
export type AdoptAgent = (
  pid: number,
  options: { name: string; logFile?: string },
) => Promise<ChildHandle | undefined>;

/**
 * 一个运行时的命令探测结果：installed 是能选来起 Agent（找到了、`--version` 也跑得通）。
 * 找到了却跑不起来时 installed 为 false、带上 error（和「没装」分开）；path 是找到的命令，探测给得出时才带
 */
export type ProviderProbeResult = {
  installed: boolean;
  version: string | null;
  path?: string;
  error?: string;
};

/** 探测某个运行时的命令装没装、能不能跑；env 是找命令用的环境（不给就用 Server 自己的） */
export type ProviderProbe = (
  command: string,
  env?: NodeJS.ProcessEnv,
) => Promise<ProviderProbeResult>;

export type LocalAgentSupervisorOptions = {
  database: HiveDatabase;
  runtimeProfiles?: RuntimeProfileStore;
  onProfileChanged?: (name: string) => void;
  cli: AgentCli;
  /** Agent 连接 Hive 用的地址（本机回环） */
  serverUrl: string;
  joinToken: string;
  /** 该名字的 Agent 是否已在任一房间在线，用来区分"启动中"与"运行中" */
  isAgentOnline: (name: string) => boolean;
  /** 该名字是否已被其他在线成员占用（不含本机 Agent 自己） */
  isNameInUse: (name: string) => boolean;
  /** 经 WebSocket 请这个名字的 Agent 自行退出；发出了就返回 true（Windows 上用来代替结束信号） */
  requestShutdown?: (name: string) => boolean;
  /** 在线的这个名字的 Agent 上报的代码版本；不在线或旧版 Bridge 没报时为 undefined */
  runningVersion?: (name: string) => AgentCodeVersion | undefined;
  /** 手上有没结束调用的 Agent 名字（小写，跨所有房间）：忙的不重启 */
  busyAgentNames?: () => ReadonlySet<string>;
  /** 按模型名查 models.dev 资料库（兜底显示名、上下文窗口、参考档位）；runtime 是 Agent 的 provider */
  describeModel?: (model: string, runtime: string) => ModelCatalogInfo | undefined;
  /** 本机 Agent 那份代码现在的版本（测试注入）；默认按 cli 入口所在的包现算 */
  currentVersion?: () => Promise<AgentCodeVersion | undefined>;
  /** 隔多久检查一次要不要自动更新（默认 60 秒）；调用结束时另会尽快检查一次 */
  updateCheckMs?: number;
  /** 当前代码版本变了（合入、升级）：成员列表里谁是旧版本跟着变 */
  onCurrentVersionChange?: () => void;
  /**
   * Server 主动结束了这个 Agent 的进程（停止、重启、删除、Server 自己停下；交接给下一个 Server 不算）：
   * 它手上没做完的调用不会再有结果，交给调用方立即标为已中断，不等卡住超时判「结果未知」
   */
  onAgentEnded?: (name: string, reason: LocalAgentEndReason) => void;
  /** 改名已经落库（旧进程已结束、还没用新名字启动）：通知各房间、刷新成员列表 */
  onRenamed?: (rename: LocalAgentRename) => void;
  /**
   * 拉到的模型列表里运行时默认模型变了（包括 Server 启动后第一次拉到）：这些没设模型的 Agent 的「自动」头像
   * 可能跟着变（names 是它们的名字）
   */
  onDefaultModelChanged?: (names: string[]) => void;
  log?: (message: string) => void;
  spawn?: SpawnAgent;
  adopt?: AdoptAgent;
  /**
   * 找没被跟踪的同一个本机 Agent 进程（命令行里带着它的设置文件，测试注入）：Server 交接没接上时
   * 旧进程会留下来占着名字；默认按 ps / Win32_Process 的命令行找
   */
  findStrays?: (settingsFile: string) => Promise<number[]>;
  /** 残留进程是否还活着（测试注入）；默认 process.kill(pid, 0) */
  isStrayAlive?: (pid: number) => boolean;
  /** 结束找到的残留进程（测试注入）；默认 SIGTERM，Windows 上结束进程树 */
  killStray?: (pid: number, signal: NodeJS.Signals) => void;
  /** Agent 输出日志的目录；设置后 Agent 以独立进程组运行，Server 交接重启时不随之退出 */
  logDir?: string;
  /** Agent 设置文件目录（网页上勾选的 MCP 等）；Agent 每一轮读取，改动不必重启 */
  settingsDir?: string;
  /** 网络代理：启动 Agent 时要补上、去掉的环境变量（设置 → 这台电脑 → 网络代理） */
  proxyEnv?: () => ProxyEnvPatch | undefined;
  /** 列出 Agent 会加载的本机 MCP（测试注入）；默认运行 `hive mcp list` */
  listMcp?: McpLister;
  /** 测一个 MCP 能不能用（测试注入）；默认运行 `hive mcp check`，配置从标准输入传 */
  checkMcp?: McpChecker;
  /** 问某个 CLI 自己：要在浏览器里登录的 MCP 登录了没有（测试注入）；默认运行 `hive mcp signin` */
  checkMcpSignIn?: McpSignInChecker;
  /** 内置 Bee 的 MCP 逐个连一遍（测试注入）；默认运行 `hive mcp status --provider bee` */
  checkBeeMcp?: () => Promise<string>;
  /** 列出运行时能用的模型（测试注入）；默认运行 `hive models --provider X --json` */
  listModels?: ModelLister;
  /** 离线直接查本机支持供应商的剩余额度（测试注入）；默认运行 `hive quota --provider X --json` */
  readQuota?: OfflineQuotaReader;
  /** 读 CLI 配置里不指定强度时用的档位（测试注入）；默认读本机各 CLI 的配置文件 */
  readCliEffort?: typeof readCliEffort;
  probe?: ProviderProbe;
  /**
   * 设置里「Agent 运行时」那份检测（AgentCliManager.launchTargets）：每个 CLI 拉起时用的那一处、能不能跑。
   * 给了就照它回答「接入 Agent」装了哪些运行时，两处同一次探测、同一个判断，不再另跑一遍 `--version`；
   * 不给（或者它出错）时用 probe 按命令名探测
   */
  launchTargets?: () => Promise<Partial<Record<AgentCliTool, AgentCliInstallation>>>;
  /**
   * 运行时配置里自己填了 Claude Code 的 key（settings.json 的 env）：这时它用的是填的那个，
   * 环境里的 ANTHROPIC_API_KEY 不用再提示
   */
  claudeKeyConfigured?: () => boolean;
  /**
   * 找 Agent CLI 用的 PATH，和设置里「Agent 运行时」检测的是同一份（AgentCliManager.commandPath）：
   * 接入检测、拉起本机 Agent、带 Agent 进别人房间、问 CLI 模型和 MCP 都换上它。
   * 不给、或给出 undefined 时照原样用 Server 自己的 PATH
   */
  commandPath?: () => Promise<string | undefined>;
  /** 内置 Bee 的状态（测试注入）；默认按 cli 找随包的 pi、问跑 Agent 的 node 的版本 */
  beeStatus?: BeeStatusProbe;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => { cancel(): void };
  /** 工作目录用不了时退回的主目录（测试注入） */
  home?: () => string;
};

const LOG_LINES = 500;
const BACKOFF_MAX_MS = 60_000;
/** 10 分钟内意外退出 5 次即熔断，避免未登录等配置错误导致无限重启 */
const CRASH_WINDOW_MS = 10 * 60_000;
const CRASH_LIMIT = 5;
/** 连续运行超过 1 分钟视为稳定，之后再退出时退避从头计算 */
const STABLE_RUN_MS = 60_000;
export const STOP_GRACE_MS = 5_000;
/** 启动前等旧进程退出时，多久看一次 */
const STRAY_POLL_MS = 200;
/** 服务启动时要重新拉起多个 Agent：逐个错开，免得一下子起一堆 CLI 抢 CPU、同时去刷登录态 */
const RESTORE_STAGGER_MS = 2_000;
const PROBE_CACHE_MS = 60_000;
/** 按命令名探测时同时最多跑几个 `--version`（和 AgentCliManager 的 PROBE_CONCURRENCY 一样，理由也一样） */
const PROVIDER_PROBE_CONCURRENCY = 3;
const PROVIDER_PROBE_TIMEOUT_MS = 10_000;
/** 跑不起来时留输出的末几行 */
const PROVIDER_PROBE_ERROR_LINES = 4;
/** 单个 Agent 日志超过这个大小时，下次启动先轮转为 .1 */
const LOG_FILE_MAX_BYTES = 5 * 1024 * 1024;
const TAIL_INTERVAL_MS = 1_000;
/** 当前代码版本的缓存：合入后最多这么久就能看出 Agent 落后了 */
const VERSION_CACHE_MS = 10_000;
const UPDATE_CHECK_MS = 60_000;
/** 调用结束后稍等再查忙闲：同一轮里紧接着可能还有排队的调用被派出 */
const IDLE_CHECK_DELAY_MS = 3_000;
/** 同一个 Agent 两次自动重启至少隔这么久，免得版本判断出了岔子时反复重启 */
export const AUTO_RESTART_COOLDOWN_MS = 10 * 60_000;
/** 自动更新开关（设置项，默认开） */
export const AUTO_UPDATE_SETTING = "local-agents:auto-update";

/** `hive mcp list` 子进程失败时给人看的原因：超时单独说；否则取它 stderr 最后一行（不带命令行） */
export function mcpListError(error: unknown): HiveError {
  const failure = error as { killed?: boolean; signal?: string | null; stderr?: unknown };
  if (failure?.killed && failure.signal) {
    return new HiveError(
      "LOCAL_AGENT_MCP_LIST_FAILED",
      serverText("error.localAgent.mcpListTimedOut", { seconds: MCP_LIST_TIMEOUT_MS / 1000 }),
    );
  }
  const stderr = typeof failure?.stderr === "string" ? failure.stderr : "";
  const reason = stderr
    .replace(ANSI_PATTERN, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, 300);
  return new HiveError(
    "LOCAL_AGENT_MCP_LIST_FAILED",
    reason
      ? serverText("error.localAgent.mcpListFailedReason", { reason })
      : serverText("error.localAgent.mcpListFailed"),
  );
}

export type LocalAgentEndReason = "stopped" | "restarted" | "removed" | "serverStopped";

export type McpLister = (args: string[]) => Promise<string>;
/** input：`hive mcp check` 的标准输入（含密钥，不进命令行）；返回它的标准输出 */
export type McpChecker = (input: string) => Promise<string>;
/** 返回 `hive mcp signin --provider X --name N` 的标准输出 */
export type McpSignInChecker = (
  provider: RuntimeCredentialProvider,
  name: string,
) => Promise<string>;
export type McpSignInResult = { state: McpSignInState; reason?: string };
export type McpMeasurementResult =
  | { ok: true; tools: number; tokens: number }
  | { ok: false; error: string; problem?: "auth" | "unreachable" | "failed" };
/** cwd：Agent 的工作目录（Claude 的项目级配置会盖过全局配置，决定它实际用的接口和密钥） */
export type ModelLister = (
  provider: LocalAgentProvider,
  context: { cwd?: string; profileId?: string },
) => Promise<LocalAgentModelsResponse>;
export type OfflineQuotaProvider = "agy" | "codex" | "grok";
export type OfflineQuotaReader = (
  provider: OfflineQuotaProvider,
  context: { cwd?: string; profileId?: string },
) => Promise<QuotaWindow[] | undefined>;
export const OFFLINE_QUOTA_PROVIDERS: ReadonlySet<string> = new Set(["agy", "codex", "grok"]);
const OFFLINE_QUOTA_TIMEOUT_MS = 25_000;
/** 模型列表缓存：起 Codex app-server、跑 opencode models 都要几秒 */
const MODELS_CACHE_MS = 10 * 60_000;
/** 库里存各运行时默认模型的设置项（见 LocalAgentSupervisor.defaultModels） */
const DEFAULT_MODELS_SETTING = "runtime-default-models";

/** 支持按勾选加载 MCP 的 provider */
const MCP_SELECTABLE: ReadonlySet<LocalAgentProvider> = new Set(["claude", "codex"]);
/** 实测：Claude Code 不带任何 MCP 时开局约 4 万 token（系统提示与内置工具） */
const CLAUDE_BASELINE_TOKENS = 40_000;
const MCP_MEASURE_CACHE_MS = 10 * 60_000;
/** `hive mcp list`（测量时逐个连上 MCP）最多等这么久 */
const MCP_LIST_TIMEOUT_MS = 90_000;
/** `hive mcp check` 自己 60 秒放弃（第一次要下载包）；这里多留一些给进程启动和退出 */
const MCP_CHECK_TIMEOUT_SECONDS = 60;
const MCP_CHECK_KILL_MS = 80_000;
/** `hive mcp signin` 里每条 CLI 命令最多 45 秒（claude mcp get 要连一次那个服务）；多留些给进程启动 */
const MCP_SIGN_IN_KILL_MS = 60_000;
/** `hive mcp status`：pi 并发连所有服务，每个请求默认 60 秒超时（mcp.json 里的 timeout 可改），stdio 第一次还要下载 */
const BEE_MCP_STATUS_KILL_MS = 120_000;

function checkAgentEffort(provider: LocalAgentProvider, effort?: string | null) {
  if (effort && !supportsReasoningEffort(provider)) {
    throw new HiveError(
      "LOCAL_AGENT_EFFORT_UNSUPPORTED",
      serverText("error.localAgent.effortUnsupported"),
    );
  }
}

function checkAgentAccess(provider: LocalAgentProvider, access: LocalAgentAccess) {
  if (!supportsReadOnlyAccess(provider) && access === "read-only") {
    throw new HiveError(
      "LOCAL_AGENT_ACCESS_UNSUPPORTED",
      serverText("error.localAgent.readOnlyUnsupported"),
    );
  }
}

/** 各运行时的命令；内置的 Bee 没有单独的命令（在 hive run 进程里跑），状态看 BeeStatusProbe */
export const PROVIDER_COMMANDS: Record<LocalAgentProvider, string> = {
  bee: "",
  codex: "codex",
  claude: "claude",
  copilot: "copilot",
  opencode: "opencode",
  omp: "omp",
  openclaw: "openclaw",
  gemini: "gemini",
  agy: "agy",
  grok: "grok",
  qoder: "qodercli",
  qodercn: "qoderclicn",
  kimi: "kimi",
  dsh: "dsh",
  qwen: "qwen",
  codebuddy: "codebuddy",
  mcode: "mcode",
  hermes: "hermes",
  kiro: "kiro-cli",
  picli: "pi",
};

type Runtime = {
  config: LocalAgentConfig;
  /** 等当前任务结束再换来源，旧进程仍只读旧模型。撤销切换时也用它还原。 */
  previousModel?: { profile: string; model: string | null };
  child?: ChildHandle | undefined;
  pid: number | null;
  startedAt: number | null;
  lastExitCode: number | null;
  lastError: string | null;
  restarts: number;
  /** 近期意外退出的时间戳 */
  failures: number[];
  consecutiveFailures: number;
  phase: "running" | "restarting" | "stopped" | "crashed";
  /**
   * 启动前在查（占着名字的旧进程、找 CLI 用的 PATH）、或在等上一个 Server 留下的旧进程退出
   * （见 launch、launchAfterStrays），期间不再另起
   */
  waitingStrays?: boolean;
  /**
   * 正在进行的那次异步查询（查残留进程、接管旧进程）：查完对一下还是不是它，
   * 期间被停止、重启、删除过（terminate 会清掉）就作废，不再按查询结果启动
   */
  pendingQuery?: object | undefined;
  /** 主动停止中：退出不算失败 */
  stopping: boolean;
  timer?: { cancel(): void } | undefined;
  logs: string[];
  pendingLine: string;
  exited?: Promise<void> | undefined;
  /** 当前进程启动时带了设置文件：之后的勾选改动下一轮就生效；否则要重启一次 */
  settingsApplied: boolean;
  /** 正在重启（等旧进程退出）：这期间不接受设置改动，免得新进程用上没批准过的配置 */
  transitioning?: boolean;
  /** 人点了「重启」但它正忙：等手上的调用都结束再重启；guard 是批准单绑定的配置核对 */
  pendingRestart?:
    | {
        guard?: ((agent: LocalAgent) => boolean) | undefined;
        /** 只是为了换成新权限才等着重启：权限又改回启动时的样子就不用重启了 */
        forAccess?: boolean;
        /** 配置改回正在用的来源时，只取消自动排队的重启。 */
        forProfile?: boolean;
      }
    | undefined;
  /** 上次自动更新重启时的目标版本：同一个目标只自动重启一次，重启后仍判为旧就不再重试 */
  autoRestartedFor?: string | undefined;
  lastAutoRestartAt?: number | undefined;
  /** 从什么时候起判为旧版本、对的是哪个当前版本：当前代码换了或不再落后就重新计 */
  outdatedSince?: { key: string; at: number } | undefined;
  /** 这次启动没能用配置里的工作目录、退回了主目录（见 checkCwd） */
  cwdFallback?: CwdFallback | undefined;
  /**
   * 在跑的进程是按什么权限和工作目录启动的：设置里改了以后，和配置不一致就要重启才生效。
   * cwd 为 undefined：接管来的进程，认不出它的目录、只知道和配置不一样
   */
  launched?: { access: LocalAgentAccess; cwd: string | null | undefined } | undefined;
};

export type CwdFallback = NonNullable<LocalAgent["cwdFallback"]>;

/**
 * 配置里的工作目录还能不能用。桌面端早先把安装目录当成默认工作目录，Squirrel 升级后旧的 app-<版本>
 * 会被删掉，Agent 就起不来了，所以：
 * - 指向桌面端安装目录（不管还在不在）：换成主目录，并改掉配置——那里本来就不该是工作目录；
 * - 目录不在了（外接盘没插、网络盘没挂上也是这样）：这次先在主目录启动，不改配置，目录回来后重启即恢复。
 * 只读档没有工作目录，不检查。
 */
export function checkCwd(
  cwd: string | null,
  home: string = homeDirectory(),
): CwdFallback | undefined {
  if (!cwd) return undefined;
  if (isDesktopInstallDirectory(cwd)) return { reason: "installDir", from: cwd, to: home };
  try {
    if (statSync(cwd).isDirectory()) return undefined;
  } catch {
    /* 不存在或没权限：都当作用不了 */
  }
  return { reason: "missing", from: cwd, to: home };
}

/** 用来判断「同一个目标版本」的键 */
function versionKey(version: AgentCodeVersion): string {
  return version.fingerprint ?? version.package;
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** 持续读取日志文件新增的内容（从 offset 开始），返回停止函数 */
function tailFile(file: string, offset: number, listener: (chunk: string) => void): () => void {
  let position = offset;
  const buffer = Buffer.alloc(64 * 1024);
  const read = () => {
    let fd: number | undefined;
    try {
      if (statSync(file).size < position) position = 0;
      fd = openSync(file, "r");
      for (;;) {
        const bytes = readSync(fd, buffer, 0, buffer.length, position);
        if (bytes <= 0) break;
        position += bytes;
        listener(buffer.subarray(0, bytes).toString("utf8"));
      }
    } catch {
      /* 文件还没建好或已被轮转，下次再读 */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  const timer = setInterval(read, TAIL_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    read();
  };
}

function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

export const defaultSpawnAgent: SpawnAgent = (command, args, options) => {
  const logFile = options.logFile;
  // 不继承只给 Server 用的变量（数据库、端口、关停口令等，见 server-only-env.ts）
  const inherited = withoutServerOnlyEnv(
    options.unsetEnv?.length
      ? applyProxyEnv(process.env, { set: {}, unset: [...options.unsetEnv] })
      : process.env,
  );
  // Agent 是独立进程：不带拉起 Server 的那个 Claude Code / Codex 会话的印记，这次显式给的变量照样盖上去
  const env = independentProcessEnv(options.env, { base: inherited });
  if (!options.env.HIVE_CLAUDE_PROFILE) delete env.HIVE_CLAUDE_PROFILE;
  if (!logFile) {
    // 输出走管道：随 Server 一起结束；windowsHide 且不继承句柄，Windows 上得到一个看不见的控制台
    const child = spawn(command, args, {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return pipedChild(child);
  }
  if (fileSize(logFile) > LOG_FILE_MAX_BYTES) {
    try {
      renameSync(logFile, `${logFile}.1`);
    } catch {
      // Windows 上旧进程还开着这个文件时不能改名：本次接着追加，下次再轮转
    }
  }
  const fd = openSync(logFile, "a");
  const offset = fileSize(logFile);
  let launched: ReturnType<typeof spawnBackground>;
  try {
    // 写日志文件的 Agent 是后台常驻进程：Server 退出、交接重启时它照样活着，Windows 上也不弹窗
    launched = spawnBackground(command, args, { cwd: options.cwd, env, logFd: fd });
  } finally {
    closeSync(fd);
  }
  return backgroundChild(launched, logFile, offset);
};

function pipedChild(child: ChildProcess): ChildHandle {
  let exited = false;
  const exitListeners: Array<(code: number | null, error?: Error) => void> = [];
  const emitExit = (code: number | null, error?: Error) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) listener(code, error);
  };
  child.on("error", (error) => emitExit(null, error));
  child.on("close", (code) => emitExit(code));
  return {
    pid: child.pid,
    onOutput(listener) {
      child.stdout?.setEncoding("utf8").on("data", listener);
      child.stderr?.setEncoding("utf8").on("data", listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill(signal) {
      if (exited) return;
      if (child.pid && process.platform === "win32") killTree(child.pid);
      else child.kill(signal);
    },
    release() {
      exited = true;
      child.removeAllListeners();
    },
  };
}

/**
 * 后台常驻的 Agent：输出从日志文件末尾读。macOS / Linux 上能直接拿到子进程的退出码；
 * Windows 上进程由 PowerShell 代为拉起，pid 稍后才知道，退出靠轮询发现（同接管的进程）。
 */
function backgroundChild(
  launched: ReturnType<typeof spawnBackground>,
  logFile: string,
  offset: number,
): ChildHandle {
  const exitListeners: Array<(code: number | null, error?: Error) => void> = [];
  const outputListeners: Array<(chunk: string) => void> = [];
  let exited = false;
  let released = false;
  let pid: number | undefined;
  let pendingSignal: NodeJS.Signals | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const stopTail = tailFile(logFile, offset, (chunk) => {
    for (const listener of outputListeners) listener(chunk);
  });
  const emitExit = (code: number | null, error?: Error) => {
    if (exited || released) return;
    exited = true;
    if (poll) clearInterval(poll);
    stopTail();
    for (const listener of exitListeners) listener(code, error);
  };
  const signal = (value: NodeJS.Signals) => {
    if (!pid) return;
    if (process.platform === "win32") {
      killTree(pid);
      return;
    }
    try {
      process.kill(pid, value);
    } catch {
      /* 已经退出 */
    }
  };
  const child = launched.child;
  if (child) {
    pid = child.pid;
    child.on("error", (error) => emitExit(null, error));
    child.on("close", (code) => emitExit(code));
  }
  const pidReady = launched.pid.then(
    (value) => {
      pid = value;
      if (!child) {
        poll = setInterval(() => {
          if (!isAlive(value)) emitExit(null);
        }, 1_000);
        poll.unref();
      }
      if (pendingSignal && !exited) signal(pendingSignal);
      return value as number | undefined;
    },
    (error: Error) => {
      emitExit(null, error);
      return undefined;
    },
  );
  return {
    get pid() {
      return pid;
    },
    pidReady,
    onOutput(listener) {
      outputListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill(value) {
      if (exited) return;
      if (!pid) {
        pendingSignal = value;
        return;
      }
      if (child && process.platform !== "win32") child.kill(value);
      else signal(value);
    },
    release() {
      released = true;
      if (poll) clearInterval(poll);
      stopTail();
      child?.removeAllListeners();
    },
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 拉起 superhive CLI 时字符串选项一律写成 `--key=value`：桌面端在 Windows 上用 Electron 跑 CLI，
 * Electron 发现命令行里「像网址的参数后面还跟着 `--` 开关」会直接退出（防协议处理器注入），
 * `--server http://127.0.0.1:8787 --name x` 正好命中；写成一个参数就不会。node 的 parseArgs 两种都认。
 */
export function cliOption(key: string, value: string): string {
  return `--${key}=${value}`;
}

/** 从 `hive join` 命令行里取 Agent 名字：新的 `--name=X` 和老进程的 `--name X` 都认 */
export function joinArgumentName(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--name") return args[i + 1];
    if (arg.startsWith("--name=")) return arg.slice("--name=".length);
  }
  return undefined;
}

/**
 * 按 pid 接管：进程还在，并且命令行确实是这个名字的 `hive join`（防止 pid 被别的进程复用），
 * 之后靠轮询发现它退出、靠信号结束它，输出从日志文件末尾接着读。
 */
export const defaultAdoptAgent: AdoptAgent = async (pid, options) => {
  if (!isAlive(pid)) return undefined;
  const commandLine = await processCommandLine(pid);
  if (!commandLine || !isAlive(pid)) return undefined;
  const args = commandLine.trim().split(/\s+/);
  if (!args.includes("join") || joinArgumentName(args) !== options.name) return undefined;
  const exitListeners: Array<(code: number | null, error?: Error) => void> = [];
  const outputListeners: Array<(chunk: string) => void> = [];
  let exited = false;
  const stopTail = options.logFile
    ? tailFile(options.logFile, fileSize(options.logFile), (chunk) => {
        for (const listener of outputListeners) listener(chunk);
      })
    : undefined;
  const poll = setInterval(() => {
    if (isAlive(pid)) return;
    clearInterval(poll);
    if (exited) return;
    exited = true;
    stopTail?.();
    for (const listener of exitListeners) listener(null);
  }, 1_000);
  poll.unref();
  return {
    pid,
    commandLine,
    onOutput(listener) {
      outputListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill(signal) {
      if (exited) return;
      if (process.platform === "win32") {
        killTree(pid);
        return;
      }
      try {
        process.kill(pid, signal);
      } catch {
        /* 已经退出 */
      }
    },
    release() {
      exited = true;
      clearInterval(poll);
      stopTail?.();
    },
  };
};

/** 输出的末几行有内容的（去掉颜色），给跑不起来的原因用 */
function probeTail(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .split(/\r\n|\r|\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
      .slice(-PROVIDER_PROBE_ERROR_LINES)
      .join("\n")
  );
}

/**
 * 按命令名跑一次 `--version`：找不到命令（ENOENT）才算没装；找到了但退出码不是 0（坏掉的 asdf 垫片返回 126、
 * `#!/usr/bin/env node` 找不到 node 返回 127）、超时、没有执行权限，都是装了但跑不起来，带上原因
 */
export const defaultProbe: ProviderProbe = (command, env) =>
  new Promise((resolve) => {
    let probe;
    try {
      // Windows 上继承的 Path 可能排在指定的 PATH 前面，解析垫片和执行命令要用同一份环境。
      if (process.platform === "win32" && env?.PATH !== undefined) {
        env = { ...env, PATH: env.PATH };
        for (const key of Object.keys(env)) {
          if (key !== "PATH" && key.toUpperCase() === "PATH") delete env[key];
        }
      }
      probe = resolveCommand(command, env ? { env } : {});
    } catch (error) {
      // Windows：找到了垫片，却解析不出要运行的程序（比如要 bun、没装 bun）
      resolve({
        installed: false,
        version: null,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    execFile(
      probe.command,
      [...probe.args, "--version"],
      {
        timeout: PROVIDER_PROBE_TIMEOUT_MS,
        encoding: "utf8",
        windowsHide: true,
        ...(env ? { env } : {}),
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (failure?.code === "ENOENT") {
          resolve({ installed: false, version: null });
          return;
        }
        if (failure) {
          const reason =
            probeTail(`${stdout}\n${stderr}`) ||
            (failure.killed
              ? `--version timed out (${PROVIDER_PROBE_TIMEOUT_MS / 1000}s)`
              : typeof failure.code === "number"
                ? `exit code ${failure.code}`
                : (failure.code ?? failure.message));
          resolve({ installed: false, version: null, error: reason });
          return;
        }
        resolve({ installed: true, version: stdout.trim().split("\n")[0]?.trim() || null });
      },
    );
  });

/** 设置里「Agent 运行时」检测到的那一处 → 接入检测的结果 */
function probedInstall(install: AgentCliInstallation | undefined): ProviderProbeResult {
  if (!install) return { installed: false, version: null };
  return install.runnable
    ? { installed: true, version: install.version, path: install.path }
    : {
        installed: false,
        version: null,
        path: install.path,
        error: install.error || "--version failed",
      };
}

/**
 * Claude Code 用不用环境里的 API key 计费：非交互模式（Hive 拉起它用的 --print）下，环境里只要有
 * ANTHROPIC_API_KEY 就用它，不走订阅（交互模式会先问一次）。本机 Agent 继承 Server 的环境，所以看 env。
 * 这几种不算：运行时配置里自己填了 key（settings.json 的 env，盖过环境里的）；环境里有 ANTHROPIC_AUTH_TOKEN
 * （优先级更高，是特意配的网关）；用 Bedrock、Vertex、Foundry（走云厂商的账号）
 */
export function claudeApiKeyEnv(
  env: NodeJS.ProcessEnv,
  keyConfigured: boolean,
): "ANTHROPIC_API_KEY" | undefined {
  const set = (name: string) => Boolean(env[name]?.trim());
  if (!set("ANTHROPIC_API_KEY") || keyConfigured || set("ANTHROPIC_AUTH_TOKEN")) return undefined;
  const cloud = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
  if (cloud.some((name) => set(name) && !/^(0|false)$/i.test(env[name]!.trim()))) return undefined;
  return "ANTHROPIC_API_KEY";
}

/** 「人发的消息在它忙时自动引导」开关：按 Agent 名字存（各房间通用） */
export function autoSteerKey(name: string): string {
  return `auto-steer:${name.toLocaleLowerCase()}`;
}

export class LocalAgentSupervisor {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly spawnAgent: SpawnAgent;
  private readonly adoptAgent: AdoptAgent;
  private readonly probe: ProviderProbe;
  /** 按命令名探测的并发名额 */
  private readonly probeSlots: Limiter = limiter(PROVIDER_PROBE_CONCURRENCY);
  /** 内置 Bee 的状态（随包的版本、跑 Agent 的 Node 够不够新）；设置里的 Agent 运行时列表也用它 */
  readonly beeStatus: BeeStatusProbe;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<LocalAgentSupervisorOptions["setTimer"]>;
  private readonly log: (message: string) => void;
  private probeCache?: { at: number; result: Promise<LocalProviderInfo[]> } | undefined;
  private readonly measureCache = new Map<string, { at: number; result: LocalAgentMcpResponse }>();
  /**
   * 正在跑的 `hive mcp list`：同样参数的请求共用一个子进程。设置弹窗反复打开、网页重复请求时
   * 不会一次起好几个 CLI（桌面端每个都是一个 Electron 进程，issue #24）
   */
  private readonly mcpListInFlight = new Map<string, Promise<string>>();
  private readonly listMcp: McpLister;
  private readonly runMcpCheck: McpChecker;
  private readonly runMcpSignIn: McpSignInChecker;
  private readonly runBeeMcpStatus: () => Promise<string>;
  private readonly listModels: ModelLister;
  private readonly readQuota: OfflineQuotaReader;
  private readonly offlineQuotaInFlight = new Map<string, Promise<QuotaWindow[] | undefined>>();
  private codexModelsVersion = 0;
  /** 按 provider 缓存；Claude 再按工作目录分（项目配置可能换了接口和密钥） */
  private readonly modelsCache = new Map<
    string,
    { at: number; result: Promise<LocalAgentModelsResponse>; project: string }
  >();
  /**
   * 每个模型列表（同上的键）最近一次拉到的运行时默认模型。不随 10 分钟缓存过期、存进库里（Server 换代后
   * 不用等网页重新拉列表）：没设模型的 Agent 显示头像时按它认厂商，只用已经拉到的，不为头像去起 CLI
   */
  private defaultModelsLoaded: Map<string, string> | undefined;
  private shuttingDown = false;
  private readonly removingNames = new Set<string>();
  private current?: { at: number; version: AgentCodeVersion | undefined };
  private refreshing?: Promise<AgentCodeVersion | undefined> | undefined;
  private readonly currentVersion: () => Promise<AgentCodeVersion | undefined>;
  private updateTimer?: { cancel(): void } | undefined;
  private idleTimer?: { cancel(): void } | undefined;
  private checking = false;

  private previousDefault: string;
  constructor(private readonly options: LocalAgentSupervisorOptions) {
    this.previousDefault = options.runtimeProfiles?.hiveDefault() ?? "cli";
    this.spawnAgent = options.spawn ?? defaultSpawnAgent;
    this.adoptAgent = options.adopt ?? defaultAdoptAgent;
    this.probe = options.probe ?? defaultProbe;
    this.beeStatus = options.beeStatus ?? new BeeStatusProbe(options.cli);
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref();
        return { cancel: () => clearTimeout(timer) };
      });
    this.log = options.log ?? (() => undefined);
    const packageRoot = options.cli.packageRoot ?? packageRootOfCli(options.cli.args);
    this.currentVersion =
      options.currentVersion ??
      (() => (packageRoot ? codeVersionAt(packageRoot) : Promise.resolve(undefined)));
    this.listMcp =
      options.listMcp ??
      (async (args) => {
        // 测量时会照 Agent 的样子连上各个 MCP：和 Agent 用同一份 PATH，npx、uvx 这些才找得到
        const env = await this.commandEnv();
        return new Promise((resolve, reject) =>
          execFile(
            options.cli.command,
            [...options.cli.args, ...args],
            {
              timeout: MCP_LIST_TIMEOUT_MS,
              maxBuffer: 4 * 1024 * 1024,
              windowsHide: true,
              env,
            },
            (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
          ),
        );
      });
    this.runMcpCheck =
      options.checkMcp ??
      (async (input) => {
        const env = await this.commandEnv();
        return new Promise((resolve, reject) => {
          const child = execFile(
            options.cli.command,
            [
              ...options.cli.args,
              "mcp",
              "check",
              cliOption("timeout", String(MCP_CHECK_TIMEOUT_SECONDS)),
            ],
            {
              timeout: MCP_CHECK_KILL_MS,
              maxBuffer: 1024 * 1024,
              windowsHide: true,
              env,
            },
            (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
          );
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(input);
        });
      });
    this.runMcpSignIn =
      options.checkMcpSignIn ??
      (async (provider, name) => {
        // 和 Agent 启动时同样的网络代理：claude mcp get 会真的连一次那个服务
        let proxy: ProxyEnvPatch | undefined;
        try {
          proxy = options.proxyEnv?.();
        } catch {
          proxy = undefined;
        }
        // 要跑的是 claude 这些 CLI：和 Agent 用同一份 PATH
        const env = applyProxyEnv(await this.commandEnv(), proxy) as NodeJS.ProcessEnv;
        return new Promise((resolve, reject) =>
          execFile(
            options.cli.command,
            [
              ...options.cli.args,
              "mcp",
              "signin",
              cliOption("provider", provider),
              cliOption("name", name),
            ],
            { timeout: MCP_SIGN_IN_KILL_MS, maxBuffer: 1024 * 1024, windowsHide: true, env },
            (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
          ),
        );
      });
    this.runBeeMcpStatus =
      options.checkBeeMcp ??
      (async () => {
        // 和 Bee 跑起来时同样的网络代理：远程的 MCP 要真的连一次
        let proxy: ProxyEnvPatch | undefined;
        try {
          proxy = options.proxyEnv?.();
        } catch {
          proxy = undefined;
        }
        // stdio 的 MCP 要按 Bee 跑起来时的 PATH 找命令
        const env = applyProxyEnv(await this.commandEnv(), proxy) as NodeJS.ProcessEnv;
        return new Promise((resolve, reject) =>
          execFile(
            options.cli.command,
            [...options.cli.args, "mcp", "status", cliOption("provider", "bee")],
            { timeout: BEE_MCP_STATUS_KILL_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env },
            (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
          ),
        );
      });
    this.listModels =
      options.listModels ??
      (async (provider, context) => {
        const args = [
          ...options.cli.args,
          "models",
          cliOption("provider", provider),
          ...(context.cwd ? [cliOption("cwd", context.cwd)] : []),
          "--json",
        ];
        // 和 Agent 启动时同样的网络代理：Claude 要连它的接口地址
        let proxy: ProxyEnvPatch | undefined;
        try {
          proxy = options.proxyEnv?.();
        } catch {
          proxy = undefined;
        }
        // 有的运行时要起 CLI 问模型（kimi acp 等）：和 Agent 用同一份 PATH
        const profile = this.profileEnv(provider, context.profileId, context.cwd);
        if (profile && isGoogleAgent(provider)) {
          args.push(
            cliOption(
              "google-profile",
              this.launchStamp({ provider, profileId: context.profileId! }),
            ),
          );
        }
        const env = applyProxyEnv(
          applyProxyEnv(await this.commandEnv(), proxy),
          profile,
        ) as NodeJS.ProcessEnv;
        if (provider !== "claude" || !profile) delete env.HIVE_CLAUDE_PROFILE;
        const stdout = await new Promise<string>((resolve, reject) =>
          execFile(
            options.cli.command,
            args,
            { timeout: MCP_LIST_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env },
            (error, out, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(out),
          ),
        );
        const line = stdout.trim().split("\n").at(-1) ?? "";
        const parsed = JSON.parse(line) as LocalAgentModelsResponse;
        return {
          source: parsed.source === "runtime" ? "runtime" : "preset",
          models: Array.isArray(parsed.models) ? parsed.models : [],
          // 旧版 hive 不报思考强度：按 provider 用协议里的档位
          efforts: Array.isArray(parsed.efforts)
            ? parsed.efforts
            : [...runtimeReasoningEfforts(provider)],
          ...(parsed.error ? { error: parsed.error } : {}),
          ...(parsed.presetReason === "oauth" ||
          parsed.presetReason === "cloud" ||
          parsed.presetReason === "login"
            ? { presetReason: parsed.presetReason }
            : {}),
        };
      });
    this.readQuota =
      options.readQuota ??
      (async (provider, context) => {
        const args = [
          ...options.cli.args,
          "quota",
          cliOption("provider", provider),
          ...(context.cwd ? [cliOption("cwd", context.cwd)] : []),
          "--json",
        ];
        let proxy: ProxyEnvPatch | undefined;
        try {
          proxy = options.proxyEnv?.();
        } catch {
          proxy = undefined;
        }
        const profile =
          provider === "agy" &&
          context.profileId &&
          context.profileId !== "cli" &&
          this.options.runtimeProfiles
            ? this.profileEnv(provider, context.profileId, context.cwd)
            : undefined;
        if (provider === "agy" && context.profileId && context.profileId !== "cli") {
          args.push(
            cliOption(
              "google-profile",
              this.launchStamp({ provider, profileId: context.profileId }),
            ),
          );
        }
        const env = applyProxyEnv(
          applyProxyEnv(await this.commandEnv(), proxy),
          profile,
        ) as NodeJS.ProcessEnv;
        const stdout = await new Promise<string>((resolve, reject) =>
          execFile(
            options.cli.command,
            args,
            {
              timeout: OFFLINE_QUOTA_TIMEOUT_MS,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
              env,
            },
            (error, out, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve(out),
          ),
        );
        const line = stdout.trim().split("\n").at(-1) ?? "";
        const parsed = JSON.parse(line) as { quota?: unknown };
        return Array.isArray(parsed.quota) ? (parsed.quota as QuotaWindow[]) : undefined;
      });
  }

  /**
   * 服务启动时恢复上次保存的本机 Agent；手动停止过的保持停止。
   * 上一个 Server 交接时留下的进程还在跑的，直接接管（它手上的任务不中断），不再另起一个；
   * 需要重新拉起的按顺序错开 RESTORE_STAGGER_MS 逐个启动，排队期间显示「启动中」。
   */
  async start(): Promise<void> {
    const configs = this.options.database.listLocalAgents();
    // 先都登记上（列表里看得到），再并行查上次留下的进程：Windows 上每查一个要起一次 PowerShell，
    // 逐个同步查会把 Server 卡住好几秒；查询期间 launch 不会另起一个（waitingStrays）
    const entries = configs.map((config) => {
      const runtime = this.track(config);
      if (!config.pid) return { config, runtime, previous: undefined };
      // 接管查询也可能和设置保存并发，先保护仍在运行的进程使用的模型。
      if (isGoogleAgent(config.provider)) {
        const profile = this.runningProfile(config);
        if (profile !== this.profileStamp(config)) {
          const file = this.settingsFile(config);
          let model: string | null = null;
          try {
            const saved = file && JSON.parse(readFileSync(file, "utf8")).model;
            if (typeof saved === "string" && saved) model = saved;
          } catch {
            // 文件丢失或损坏时只用运行时默认，绝不从新配置借模型。
          }
          runtime.previousModel = { profile, model };
        }
      }
      const query = {};
      runtime.pendingQuery = query;
      runtime.waitingStrays = true;
      const previous = this.adoptAgent(config.pid, {
        name: config.name,
        ...(this.logFile(config) ? { logFile: this.logFile(config)! } : {}),
      })
        .catch(() => undefined)
        .then((handle) => {
          const current = runtime.pendingQuery === query;
          if (current) {
            runtime.pendingQuery = undefined;
            runtime.waitingStrays = false;
          }
          return { handle, current };
        });
      return { config, runtime, previous };
    });
    let queued = 0;
    for (const entry of entries) {
      const { config, runtime } = entry;
      const result = await entry.previous;
      const previous = result?.handle;
      if (this.shuttingDown) {
        previous?.release?.();
        continue;
      }
      // 查询期间这个 Agent 被停止、重启或删除过：按人最新的操作来，接管到的旧进程结束掉
      if (result && !result.current) {
        previous?.release?.();
        if (previous && runtime.child?.pid !== previous.pid) previous.kill("SIGTERM");
        continue;
      }
      if (previous && config.autostart) {
        this.appendLog(runtime, `[hive] 接管仍在运行的 ${config.name}（pid ${previous.pid}）\n`);
        this.attach(
          runtime,
          previous,
          config.pidStartedAt ? Date.parse(config.pidStartedAt) : this.now(),
        );
        runtime.settingsApplied =
          previous.commandLine !== undefined
            ? previous.commandLine.includes("--agent-settings")
            : await processHasArgument(previous.pid, "--agent-settings");
        runtime.launched = adoptedLaunch(config, previous.commandLine, this.options.home?.());
        // 上一个 Server 改了权限、还没等到它空闲就交接了：接着等它空闲再按新权限重启
        if (this.profilePending(runtime)) {
          runtime.pendingRestart = {
            forProfile: true,
            ...(runtime.launched.access !== config.access || runtime.launched.cwd !== config.cwd
              ? { forAccess: true }
              : {}),
          };
          this.checkSoon();
        } else if (
          runtime.launched.access !== config.access ||
          runtime.launched.cwd !== config.cwd
        ) {
          runtime.pendingRestart = { forAccess: true };
          this.appendLog(runtime, "[hive] 权限设置改过还没生效，手上的任务做完后按新权限重启\n");
          this.checkSoon();
        }
        continue;
      }
      // 不该再运行的（已手动停止）结束掉；已经不在的清掉记录
      previous?.kill("SIGTERM");
      if (config.pid) this.options.database.setLocalAgentProcess(config.id, null, null);
      if (!config.autostart) continue;
      const delay = queued * RESTORE_STAGGER_MS;
      queued += 1;
      if (delay === 0) {
        void this.launch(runtime);
        continue;
      }
      this.appendLog(runtime, `[hive] 恢复上次在运行的 Agent，${delay / 1000} 秒后启动\n`);
      // 停止、启动、重启、删除都会先取消这个定时器
      runtime.timer = this.setTimer(() => {
        runtime.timer = undefined;
        if (runtime.phase === "running") void this.launch(runtime);
      }, delay);
    }
    // 能拿到 Agent 上报的版本才做自动更新
    if (this.options.runningVersion) {
      void this.refreshVersion();
      this.scheduleUpdateCheck();
    }
  }

  /**
   * 交接给下一个 Server（开发时代码更新、Server 换代）：不结束 Agent 进程，只停止跟踪。
   * 进程号已经落库，新 Server 启动时接管；Agent 断线期间会自行重连，正在跑的任务继续做完。
   */
  detach(): void {
    this.shuttingDown = true;
    this.cancelUpdateTimers();
    for (const runtime of this.runtimes.values()) {
      runtime.timer?.cancel();
      runtime.timer = undefined;
      runtime.child?.release?.();
    }
  }

  /** 所有 provider 都有设置文件：模型每一轮从这里读；MCP 勾选只有 claude、codex 用得上 */
  private settingsFile(config: LocalAgentConfig): string | undefined {
    return this.options.settingsDir
      ? path.join(this.options.settingsDir, `${config.id}.json`)
      : undefined;
  }

  private writeSettings(config: LocalAgentConfig, launching = false): string | undefined {
    const runtime = this.runtimes.get(config.id);
    const model =
      !launching && runtime?.previousModel && (runtime.child || config.pid)
        ? runtime.previousModel.model
        : config.model;
    const file = this.settingsFile(config);
    if (!file) return undefined;
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({
        mcpDisabled: config.mcpDisabled ?? [],
        ...(model ? { model } : {}),
        ...(config.effort ? { effort: config.effort } : {}),
        // 只写 Claude 的：没设过就不写，Bridge 按默认 20 万压缩、缓存时长交给 Claude Code
        ...(config.compactWindow ? { compactWindow: config.compactWindow } : {}),
        ...(config.cacheTtl ? { cacheTtl: config.cacheTtl } : {}),
      }),
      { mode: 0o600 },
    );
    // 先写临时文件再改名：Agent 随时可能在读，不能读到写了一半的内容
    renameSync(tmp, file);
    return file;
  }

  /** 保存网页上的勾选；已带设置文件启动的 Agent 下一轮就按新的勾选加载 */
  updateSettings(
    id: string,
    settings: {
      profileId?: string | undefined;
      hiveTools?: "compact" | "full" | undefined;
      mcpDisabled?: string[] | undefined;
      autoSteer?: boolean | undefined;
      model?: string | null | undefined;
      expectedModel?: string | null | undefined;
      expectedDefaultModel?: string | null | undefined;
      expectedEffort?: string | null | undefined;
      effort?: string | null | undefined;
      compactWindow?: ClaudeCompactWindow | null | undefined;
      cacheTtl?: ClaudeCacheTtl | null | undefined;
      access?: LocalAgentAccess | undefined;
      cwd?: string | undefined;
      avatar?: AgentAvatar | null | undefined;
    },
  ): LocalAgent {
    const runtime = this.require(id);
    if (
      (settings.expectedModel !== undefined &&
        settings.expectedModel !== (runtime.config.model ?? null)) ||
      (settings.expectedEffort !== undefined &&
        settings.expectedEffort !== (runtime.config.effort ?? null)) ||
      (settings.expectedDefaultModel !== undefined &&
        runtime.config.provider === "codex" &&
        !this.matchesCodexDefault(
          this.modelsKey(runtime.config).cwd,
          settings.expectedDefaultModel,
        ))
    )
      throw new HiveError("LOCAL_AGENT_MODEL_CHANGED", serverText("error.localAgent.modelChanged"));
    // 权限和工作目录先整体核对：目录不对就整次不存，别的设置也不动
    const accessChange =
      settings.access !== undefined || settings.cwd !== undefined
        ? this.accessChange(runtime, settings.access, settings.cwd)
        : undefined;
    this.checkHiveTools(runtime.config.provider, settings.hiveTools);
    checkAgentEffort(runtime.config.provider, settings.effort);
    if (
      settings.profileId !== undefined ||
      settings.hiveTools !== undefined ||
      (accessChange && runtime.config.profileId)
    ) {
      if (runtime.transitioning)
        throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restartingSettings"));
      this.profileEnv(
        runtime.config.provider,
        settings.profileId ?? runtime.config.profileId,
        accessChange ? accessChange.cwd : runtime.config.cwd,
      );
    }
    // 自动压缩阈值、缓存时长：只有 Claude Code 有，写进设置文件，下一轮生效
    if (settings.compactWindow !== undefined || settings.cacheTtl !== undefined) {
      if (!supportsClaudeContextSettings(runtime.config.provider)) {
        throw new HiveError(
          "LOCAL_AGENT_CONTEXT_UNSUPPORTED",
          serverText("error.localAgent.contextUnsupported"),
        );
      }
      const compactWindow =
        settings.compactWindow !== undefined
          ? settings.compactWindow
          : (runtime.config.compactWindow ?? null);
      const cacheTtl =
        settings.cacheTtl !== undefined ? settings.cacheTtl : (runtime.config.cacheTtl ?? null);
      this.options.database.setLocalAgentContext(id, compactWindow, cacheTtl);
      runtime.config.compactWindow = compactWindow;
      runtime.config.cacheTtl = cacheTtl;
      this.writeSettings(runtime.config);
    }
    // 思考强度同样写进设置文件，下一轮生效；运行时不支持的不让设（网页上也不显示）
    if (settings.effort !== undefined) {
      const effort = settings.effort?.trim() || null;
      runtime.config.effort = this.options.database.setLocalAgentEffort(id, effort);
      this.writeSettings(runtime.config);
    }
    if (settings.hiveTools !== undefined) {
      this.options.database.setLocalAgentHiveTools(id, settings.hiveTools);
      runtime.config.hiveTools = settings.hiveTools;
    }
    let profileChanged = false;
    if (settings.profileId !== undefined) {
      const before = this.resolvedProfile(runtime.config.profileId);
      this.options.database.setLocalAgentProfile(id, settings.profileId);
      runtime.config.profileId = settings.profileId;
      this.resetProfileModel(runtime, before);
      profileChanged = before !== this.resolvedProfile(settings.profileId);
    }
    // 显式同时选择新来源和模型时，使用指定的新模型。
    if (settings.model !== undefined) {
      runtime.config.model = this.options.database.setLocalAgentModel(
        id,
        settings.model?.trim() || null,
      );
      this.writeSettings(runtime.config);
    }
    // 头像只影响显示，存下就生效，不写设置文件、不重启
    if (settings.avatar !== undefined) {
      runtime.config.avatar = this.options.database.setLocalAgentAvatar(id, settings.avatar);
    }
    // 自动引导由服务端在派发时判断，不影响进程，随时可改
    if (settings.autoSteer !== undefined) {
      this.options.database.setSetting(
        autoSteerKey(runtime.config.name),
        settings.autoSteer ? "1" : "0",
      );
    }
    if (settings.mcpDisabled !== undefined) {
      if (runtime.transitioning) {
        throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restartingSettings"));
      }
      if (!MCP_SELECTABLE.has(runtime.config.provider)) {
        throw new HiveError(
          "LOCAL_AGENT_MCP_UNSUPPORTED",
          serverText("error.localAgent.mcpUnsupported"),
        );
      }
      runtime.config.mcpDisabled = this.options.database.setLocalAgentMcpDisabled(
        id,
        settings.mcpDisabled,
      );
      this.writeSettings(runtime.config);
    }
    if (accessChange) this.applyAccess(runtime, accessChange);
    if (settings.profileId !== undefined || settings.hiveTools !== undefined)
      this.applyProfile(runtime);
    if (profileChanged && !runtime.child) {
      this.options.onProfileChanged?.(runtime.config.name);
    }
    return this.view(runtime);
  }

  /**
   * 算出要改成的权限和工作目录；和现在一样时返回 undefined。可写的档位必须有工作目录（和接入时一样
   * 核对：存在、是目录、不是根目录），没给就沿用原来的；改成只读时保留原目录，它照样在那里读代码。
   */
  private accessChange(
    runtime: Runtime,
    access: LocalAgentAccess | undefined,
    cwdInput: string | undefined,
  ): { access: LocalAgentAccess; cwd: string | null } | undefined {
    if (runtime.transitioning) {
      throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restartingSettings"));
    }
    const nextAccess = access ?? runtime.config.access;
    checkAgentAccess(runtime.config.provider, nextAccess);
    const cwd =
      cwdInput !== undefined
        ? resolveWorkspace(cwdInput)
        : nextAccess === "read-only"
          ? runtime.config.cwd
          : resolveWorkspace(runtime.config.cwd ?? undefined);
    if (nextAccess === runtime.config.access && cwd === runtime.config.cwd) return undefined;
    return { access: nextAccess, cwd };
  }

  /**
   * 存下新的权限和工作目录。权限是启动参数，要换进程才生效：在跑的空闲时马上按新权限重启，
   * 正忙就等这一轮结束（和「重启」按钮一样，不打断）；没在跑的下次启动时生效。
   */
  private applyAccess(runtime: Runtime, change: { access: LocalAgentAccess; cwd: string | null }) {
    const { id } = runtime.config;
    this.options.database.setLocalAgentAccess(id, change.access, change.cwd);
    runtime.config.access = change.access;
    runtime.config.cwd = change.cwd;
    if (!runtime.child) return;
    // 改回了进程启动时的样子：不用再重启，只为换权限等着的那次重启也取消
    if (
      runtime.launched &&
      runtime.launched.access === change.access &&
      runtime.launched.cwd === change.cwd
    ) {
      if (runtime.pendingRestart?.forAccess) {
        delete runtime.pendingRestart.forAccess;
        if (!runtime.pendingRestart.forProfile) {
          runtime.pendingRestart = undefined;
          this.appendLog(runtime, "[hive] 权限改回了原来的，不用重启了\n");
        }
      }
      return;
    }
    if (runtime.pendingRestart) {
      if (runtime.pendingRestart.forProfile) runtime.pendingRestart.forAccess = true;
      return;
    }
    this.appendLog(
      runtime,
      `[hive] 权限改成 ${change.access}${change.cwd ? `（${change.cwd}）` : ""}，空闲后按新权限重启\n`,
    );
    void this.restartWhenIdle(id).catch((error: unknown) => {
      this.appendLog(
        runtime,
        `[hive] 按新权限重启没有完成：${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    // 正忙、记下了空闲后重启（restartWhenIdle 同步记下）：人另外点过「重启」的不算只为权限
    this.notePendingReason(runtime, "forAccess");
  }

  private resolvedProfile(id: string | undefined) {
    if (id === "default") return this.options.runtimeProfiles?.hiveDefault() ?? "cli";
    return id ?? "cli";
  }

  private checkHiveTools(provider: LocalAgentProvider, tools?: string) {
    if (tools !== undefined && !isGoogleAgent(provider))
      throw new HiveError(
        "RUNTIME_PROFILE_UNAVAILABLE",
        serverText("error.runtimeProfiles.unavailable"),
      );
  }

  private profileEnv(provider: LocalAgentProvider, id?: string, cwd?: string | null) {
    if (id === undefined) return undefined;
    if (isGoogleAgent(provider) && id !== "default" && this.options.runtimeProfiles)
      return this.options.runtimeProfiles.googleLaunch(provider, id);
    if (provider !== "claude" || !this.options.runtimeProfiles)
      throw new HiveError(
        "RUNTIME_PROFILE_UNAVAILABLE",
        serverText("error.runtimeProfiles.unavailable"),
      );
    return this.options.runtimeProfiles.claudeLaunch(this.resolvedProfile(id), cwd);
  }

  private profileStamp(config: Pick<LocalAgentConfig, "provider" | "profileId">) {
    const id = this.resolvedProfile(config.profileId);
    if (id === "cli") return "cli";
    // 缺失的绑定仍然可见，用户可在设置中修复。启动时必须重新验证，绝不回退。
    try {
      return (
        this.options.runtimeProfiles?.profileStamp(
          isGoogleAgent(config.provider) ? config.provider : "claude",
          id,
        ) ?? "missing"
      );
    } catch {
      return "missing";
    }
  }

  // 工具清单在打开会话时确定。改档要重新启动，模型来源仍然相同。
  private launchStamp(config: Pick<LocalAgentConfig, "provider" | "profileId" | "hiveTools">) {
    const stamp = this.profileStamp(config);
    if (!isGoogleAgent(config.provider) || (stamp === "cli" && config.hiveTools !== "compact"))
      return stamp;
    return config.provider + ":" + stamp + (config.hiveTools === "compact" ? ":compact" : "");
  }

  // 启动标记还带有运行时和工具档，模型只和认证版本相关。
  private runningProfile(config: LocalAgentConfig): string {
    const stamp = config.launchedProfile ?? "cli";
    return stamp.startsWith(config.provider + ":")
      ? stamp.slice(config.provider.length + 1).replace(/:compact$/, "")
      : stamp;
  }

  // 停机也按上次启动的真实来源判断，不能把未切换的旧会话交给终端。
  private profilePending(runtime: Runtime) {
    return (runtime.config.launchedProfile ?? "cli") !== this.launchStamp(runtime.config);
  }

  private resetProfileModel(runtime: Runtime, before: string) {
    const { config } = runtime;
    const next = this.resolvedProfile(config.profileId);
    if (before === next) return;
    // 忙时从 A 切到 B 又撤回，只能恢复同一版 API 配置下的模型。
    const version = (profileId: string) =>
      isGoogleAgent(config.provider)
        ? this.profileStamp({ provider: config.provider, profileId })
        : profileId;
    runtime.previousModel ??= { profile: version(before), model: config.model };
    const undo = runtime.previousModel.profile === version(next);
    config.model = this.options.database.setLocalAgentModel(
      config.id,
      undo ? runtime.previousModel.model : null,
    );
    if (undo) delete runtime.previousModel;
    this.options.onDefaultModelChanged?.([config.name]);
  }

  private notePendingReason(runtime: Runtime, reason: "forProfile" | "forAccess") {
    if (runtime.pendingRestart) runtime.pendingRestart[reason] = true;
  }

  private applyProfile(runtime: Runtime) {
    if (runtime.transitioning) return;
    if (!runtime.child || !this.profilePending(runtime)) {
      if (runtime.pendingRestart?.forProfile) {
        delete runtime.pendingRestart.forProfile;
        if (!runtime.pendingRestart.forAccess) runtime.pendingRestart = undefined;
      }
      return;
    }
    if (runtime.pendingRestart) {
      if (runtime.pendingRestart.forAccess) runtime.pendingRestart.forProfile = true;
      return;
    }
    void this.restartWhenIdle(runtime.config.id).catch(() => {
      this.appendLog(runtime, "[hive] 切换接入配置失败，请重启 Agent\n");
    });
    this.notePendingReason(runtime, "forProfile");
  }

  /** 默认值和已绑定的网关都是共享配置。先核完全部工作目录，遇到冲突不写库、不重启。 */
  checkProfileChange(id: string, target: "default" | "bound"): boolean {
    const store = this.options.runtimeProfiles;
    const changingDefault = target === "default";
    if (!store || id === "cli" || (changingDefault && id === store.hiveDefault())) return false;
    let inUse = id === store.hiveDefault();
    const conflicts: string[] = [];
    for (const { config } of this.runtimes.values()) {
      if (config.provider !== "claude") continue;
      if (
        changingDefault
          ? config.profileId !== "default"
          : this.resolvedProfile(config.profileId) !== id
      )
        continue;
      inUse = true;
      const cwd = checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd;
      try {
        store.checkClaudeSettings(cwd);
      } catch (error) {
        if (!(error instanceof HiveError) || error.code !== "RUNTIME_PROFILE_CONFLICT") throw error;
        conflicts.push(config.name);
      }
    }
    if (conflicts.length)
      throw new HiveError(
        "RUNTIME_PROFILE_CONFLICT",
        serverText("error.runtimeProfiles.workspaceConflict", { names: conflicts.join(", ") }),
      );
    return inUse;
  }

  googleProfilesChanged(provider: GoogleAgentProvider, id: string, changed: boolean) {
    if (!changed) return;
    this.forgetModels(provider);
    for (const runtime of this.runtimes.values()) {
      const { config } = runtime;
      if (config.provider !== provider || config.profileId !== id) continue;
      // 旧进程完成手上的任务前仍用原模型。切换 API 地址或密钥后用新配置的默认值。
      runtime.previousModel ??= { profile: this.runningProfile(config), model: config.model };
      config.model = this.options.database.setLocalAgentModel(config.id, null);
      this.options.onDefaultModelChanged?.([config.name]);
      this.applyProfile(runtime);
    }
  }

  profilesChanged() {
    this.forgetModels("claude");
    const before = this.previousDefault;
    this.previousDefault = this.resolvedProfile("default");
    for (const runtime of this.runtimes.values()) {
      if (runtime.config.provider !== "claude") continue;
      if (runtime.config.profileId === "default") this.resetProfileModel(runtime, before);
      this.applyProfile(runtime);
    }
  }

  /** 接入向导按来源预览，不能让一个网关的模型漏到另一个选择里。 */
  async launchModels(
    provider: LocalAgentProvider,
    profileId?: string,
    refresh = false,
    workspace?: string,
    roomWorkspace?: string,
  ) {
    const id = this.resolvedProfile(profileId);
    let cwd: string | null = null;
    let roomWorkspaceUnavailable = false;
    if (
      provider === "claude" ||
      provider === "codex" ||
      provider === "copilot" ||
      (provider === "gemini" && id !== "cli")
    ) {
      cwd = previewWorkspace(roomWorkspace);
      roomWorkspaceUnavailable = !!roomWorkspace && !cwd;
      if (!cwd && workspace) cwd = resolveWorkspace(workspace);
    }
    this.profileEnv(provider, profileId, cwd);
    if (id === "cli") {
      const list = await this.cliModels({ provider, cwd }, refresh);
      return roomWorkspaceUnavailable ? { ...list, roomWorkspaceUnavailable: true } : list;
    }
    const target = this.modelsKey({ provider, profileId: id, cwd });
    return this.withCatalog(
      await this.cachedModels(provider, target.key, target.cwd, refresh, { profileId: id }),
      provider,
    );
  }

  /**
   * 这个 Agent 的运行时能用的模型（按 provider 缓存 10 分钟，refresh 时重新拉）。
   * 拉不到不报错：返回空列表和原因，网页上照样可以手填。
   */
  async models(
    id: string,
    refresh = false,
    roomWorkspace?: string,
  ): Promise<LocalAgentModelsResponse> {
    const { config } = this.require(id);
    const { provider } = config;
    const cli = this.resolvedProfile(config.profileId) === "cli";
    if (cli && !roomWorkspace) return this.cliModels(config, refresh);
    // 重试和接入用相同的房间目录解析及缓存。独立的 Claude 配置不跟随项目。
    const project = cli || provider === "gemini";
    return this.launchModels(
      provider,
      config.profileId,
      refresh,
      project
        ? (checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd ?? undefined)
        : undefined,
      project ? roomWorkspace : undefined,
    );
  }

  /**
   * 运行时全局配置（设置 → Agent 运行时）里选模型用的列表，不针对哪个 Agent：Claude、Codex 按主目录拉，
   * 和 Agent 工作目录用不了时的回退是同一份缓存。拉不到同样不报错，返回原因
   */
  async runtimeModels(
    provider: LocalAgentProvider,
    refresh = false,
  ): Promise<LocalAgentModelsResponse> {
    const cwd =
      provider === "claude" || provider === "codex"
        ? (this.options.home?.() ?? homeDirectory())
        : null;
    return this.cliModels({ provider, cwd }, refresh, false);
  }

  /**
   * 运行时的全局配置改了（地址、key、provider、模型，或切换了供应商）：这个运行时所有工作目录的缓存都作废，
   * 下次打开按新配置重新拉；不主动起 CLI
   */
  forgetModels(provider: LocalAgentProvider): void {
    // 配置写入和失败结果都会清缓存。单独标记前者，识别请求期间指定又清空模型的情况。
    if (provider === "codex") this.codexModelsVersion++;
    for (const key of [...this.modelsCache.keys()]) {
      if (key === provider || key.startsWith(`${provider}\u0000`)) this.modelsCache.delete(key);
    }
  }

  // 保留缓存中的 Promise 身份，等候方据此判断请求期间是否已刷新或作废。
  private cachedModels(
    provider: LocalAgentProvider,
    key: string,
    cwd: string | undefined,
    refresh: boolean,
    options: { profileId?: string; codexModel?: string | undefined },
  ): Promise<LocalAgentModelsResponse> {
    const { profileId } = options;
    // 模型列表会标记 Codex 当前的默认模型。清掉配置后也要重拉，不能沿用旧标记。
    let project = options.codexModel ?? "";
    // Gemini 项目的认证策略也会使预览失效，包括设置文件的创建、替换和删除。
    if (provider === "gemini" && profileId && cwd) {
      try {
        const info = statSync(path.join(cwd, ".gemini", "settings.json"), { bigint: true });
        project = [info.ino, info.mtimeNs, info.ctimeNs, info.size].join(":");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") refresh = true;
      }
    }
    const cached = this.modelsCache.get(key);
    if (
      cached &&
      cached.project === project &&
      !refresh &&
      this.now() - cached.at < MODELS_CACHE_MS
    )
      return cached.result;
    const result = this.listModels(provider, {
      ...(profileId ? { profileId } : {}),
      ...(cwd ? { cwd } : {}),
    }).catch((error: unknown): LocalAgentModelsResponse => ({
      source: "preset",
      models: [],
      efforts: [...runtimeReasoningEfforts(provider)],
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    }));
    this.modelsCache.set(key, { at: this.now(), result, project });
    // 拉取失败的不缓存：下次打开再试
    void result.then((value) => {
      if (value.error && this.modelsCache.get(key)?.result === result) {
        this.modelsCache.delete(key);
      }
      if (this.modelsCache.get(key)?.result === result) this.rememberDefaultModel(key, value);
    });
    return result;
  }

  private cliEffortAt(provider: LocalAgentProvider, cwd: string | undefined | null) {
    const home = this.options.home?.();
    return (this.options.readCliEffort ?? readCliEffort)(provider, {
      ...(cwd ? { cwd } : {}),
      ...(home ? { home } : {}),
    });
  }

  // 只读配置，不启动 CLI。没有显式模型和无法读取配置不能视为同一种情况。
  private matchesCodexDefault(cwd: string | null | undefined, expected: string | null): boolean {
    const current = this.cliEffortAt("codex", cwd);
    return (
      current?.fallback === "model" &&
      !current.problems?.length &&
      (current.defaultModel ?? null) === expected
    );
  }

  /**
   * 补上「不指定强度时 CLI 自己会用哪一档」的依据：每次现读 CLI 配置（几个小文件），不跟列表一起缓存，
   * 改完配置重新打开就能看到。按 Agent 的工作目录读项目级配置，目录用不了就按主目录，和启动时一样
   */
  private async cliModels(
    config: Pick<LocalAgentConfig, "provider" | "cwd">,
    refresh: boolean,
    includeEffort = true,
  ): Promise<LocalAgentModelsResponse> {
    const { provider } = config;
    const target = this.modelsKey(config);
    // Copilot 的模型目录共用，但默认思考强度可以由项目覆盖。
    const cwd =
      provider === "copilot"
        ? (checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd)
        : target.cwd;
    const readEffort = () =>
      provider === "codex" || (includeEffort && supportsReasoningEffort(provider))
        ? this.cliEffortAt(provider, cwd)
        : undefined;
    // CLI 子进程可能在另一个窗口保存配置之前或之后读到模型。等它返回后再读强度，
    // 默认模型变了或缓存已被替换时，跟随新请求，不能把旧配置和新列表拼在一起。
    let codexModel = provider === "codex" ? readEffort()?.defaultModel : undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = this.codexModelsVersion;
      const pending = this.cachedModels(provider, target.key, target.cwd, refresh && !attempt, {
        codexModel,
      });
      const response = await pending;
      const cliEffort = readEffort();
      if (provider === "codex") {
        const current = this.modelsCache.get(target.key)?.result;
        // 失败的列表不缓存，但其中可能仍有可用的预设档位。
        if (
          version !== this.codexModelsVersion ||
          codexModel !== cliEffort?.defaultModel ||
          (current !== pending && (current || !response.error))
        ) {
          codexModel = cliEffort?.defaultModel;
          continue;
        }
      }
      const list = this.withCatalog(response, provider);
      const result =
        includeEffort && cliEffort && list.efforts.length ? { ...list, cliEffort } : list;
      // 目录能列出模型，也不能据此推断损坏或不可读的配置层有没有覆盖默认模型。
      if (
        provider === "codex" &&
        (cliEffort?.problems?.length || cliEffort?.fallback === "unknown")
      )
        return {
          ...result,
          defaultModelUnknown: true,
          error: "Could not read the Codex default model configuration.",
        };
      // 网关名称列表可能可用，但 CLI 没有返回实际默认模型。不能从上一次读取中借用它。
      if (
        provider === "codex" &&
        list.error &&
        (cliEffort || list.models.length) &&
        !cliEffort?.defaultModel &&
        !list.models.some((item) => item.isDefault)
      ) {
        return { ...result, defaultModelUnknown: true };
      }
      return result;
    }
    return {
      source: "preset",
      models: [],
      efforts: [],
      configurationChanged: true,
      error: "Codex configuration changed while listing models.",
    };
  }

  /** 固定来源按配置版本区分，Gemini 还受项目认证策略约束。终端的 Claude、Codex 按工作目录。 */
  private modelsKey(config: Pick<LocalAgentConfig, "provider" | "cwd" | "profileId">): {
    key: string;
    cwd: string | undefined;
  } {
    const { provider } = config;
    if (this.resolvedProfile(config.profileId) !== "cli") {
      const cwd = provider === "gemini" ? (config.cwd ?? undefined) : undefined;
      return {
        key: provider + "\u0000profile:" + this.profileStamp(config) + (cwd ? "\u0000" + cwd : ""),
        cwd,
      };
    }
    const cwd =
      provider === "claude" || provider === "codex"
        ? (checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd ?? undefined)
        : undefined;
    return { key: cwd ? `${provider}\u0000${cwd}` : provider, cwd };
  }

  private get defaultModels(): Map<string, string> {
    if (this.defaultModelsLoaded) return this.defaultModelsLoaded;
    const loaded = new Map<string, string>();
    try {
      const stored = JSON.parse(
        this.options.database.getSetting(DEFAULT_MODELS_SETTING) ?? "{}",
      ) as unknown;
      if (stored && typeof stored === "object") {
        for (const [key, model] of Object.entries(stored)) {
          if (typeof model === "string" && model) loaded.set(key, model);
        }
      }
    } catch {
      // 坏了就当没有：等下次拉到列表
    }
    this.defaultModelsLoaded = loaded;
    return loaded;
  }

  /**
   * 已经拉到的运行时默认模型（头像每次下发成员信息都要算，这里不碰文件系统）：
   * 工作目录用得了时列表按它缓存，用不了时按主目录，两个都看
   */
  private knownDefaultModel(config: LocalAgentConfig): string | undefined {
    if (this.resolvedProfile(config.profileId) !== "cli")
      return this.defaultModels.get(this.modelsKey(config).key);
    const { provider, cwd } = config;
    if ((provider !== "claude" && provider !== "codex") || !cwd) {
      return this.defaultModels.get(provider);
    }
    return (
      this.defaultModels.get(`${provider}\u0000${cwd}`) ??
      this.defaultModels.get(`${provider}\u0000${this.options.home?.() ?? homeDirectory()}`)
    );
  }

  /** 记下列表里的运行时默认模型；变了就告诉调用方哪些没设模型的 Agent 受影响（它们的「自动」头像要重算） */
  private rememberDefaultModel(key: string, list: LocalAgentModelsResponse): void {
    const next = list.models.find((model) => model.isDefault)?.id;
    // 拉不到、列表里没标默认的：保留上次知道的
    if (!next || this.defaultModels.get(key) === next) return;
    this.defaultModels.set(key, next);
    this.options.database.setSetting(
      DEFAULT_MODELS_SETTING,
      JSON.stringify(Object.fromEntries(this.defaultModels)),
    );
    const names = [...this.runtimes.values()]
      .map((runtime) => runtime.config)
      .filter((config) => !config.model && this.modelsKey(config).key === key)
      .map((config) => config.name);
    if (names.length) this.options.onDefaultModelChanged?.(names);
  }

  /** 每个模型补上 models.dev 里对上的信息（每次现查：资料库刷新后马上生效，不跟模型列表一起缓存 10 分钟） */
  private withCatalog(list: LocalAgentModelsResponse, provider: string): LocalAgentModelsResponse {
    const describe = this.options.describeModel;
    if (!describe || list.models.length === 0) return list;
    return {
      ...list,
      models: list.models.map((model) => {
        const catalog = describe(model.id, provider);
        return catalog ? { ...model, catalog } : model;
      }),
    };
  }

  /** 这个 Agent 会加载的本机 MCP 及启用状态；measure 时逐个连上估算开局 token（结果缓存 10 分钟） */
  async mcpServers(id: string, measure: boolean): Promise<LocalAgentMcpResponse> {
    const { config } = this.require(id);
    // 和启动时一样：工作目录用不了就按主目录列，免得设置里的 MCP 列表直接报错
    const cwd = checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd;
    return this.listMcpFor(id, config.provider, cwd, this.writeSettings(config), measure);
  }

  /**
   * 照给的启动配置连上一个 MCP 读一遍工具列表，看它能不能用。在单独的 `hive mcp check` 进程里测：
   * stdio 会真的运行那条命令（第一次会下载包），调用方要先得到人的同意。配置走标准输入，不进命令行。
   * 测量进程自己出错（超时、输出读不懂）时按起不来报，不抛错
   */
  async checkMcp(launch: {
    transport: "stdio" | "http" | "sse";
    config: Record<string, unknown>;
  }): Promise<McpMeasurementResult> {
    let stdout: string;
    try {
      stdout = await this.runMcpCheck(JSON.stringify(launch));
    } catch (error) {
      const failure = error as { killed?: boolean; signal?: string | null };
      return {
        ok: false,
        problem: launch.transport === "stdio" ? "failed" : "unreachable",
        error:
          failure?.killed && failure.signal
            ? `${MCP_CHECK_KILL_MS / 1000} 秒内没有测完`
            : mcpListError(error).message,
      };
    }
    try {
      const line = stdout.trim().split("\n").at(-1) ?? "";
      const parsed = (JSON.parse(line) as { measurement?: McpMeasurementResult }).measurement;
      if (parsed && typeof parsed.ok === "boolean") return parsed;
    } catch {
      // 落到下面
    }
    return { ok: false, problem: "failed", error: "测量进程的输出读不懂" };
  }

  /**
   * 要在浏览器里登录的远程 MCP：问这个 CLI 自己登录了没有（`hive mcp signin`，只读状态，不打开浏览器）。
   * token 在 CLI 自己那里，Hive 自己连上去总是 401，所以要问 CLI。查不成时按 failed 报，不抛错
   */
  async mcpSignIn(provider: RuntimeCredentialProvider, name: string): Promise<McpSignInResult> {
    let stdout: string;
    try {
      stdout = await this.runMcpSignIn(provider, name);
    } catch (error) {
      const failure = error as { killed?: boolean; signal?: string | null };
      return {
        state: "failed",
        reason:
          failure?.killed && failure.signal
            ? `${MCP_SIGN_IN_KILL_MS / 1000} 秒内没有查完`
            : mcpListError(error).message,
      };
    }
    try {
      const line = stdout.trim().split("\n").at(-1) ?? "";
      const parsed = (JSON.parse(line) as { signIn?: McpSignInResult }).signIn;
      if (parsed && ["ok", "needed", "failed", "unknown"].includes(parsed.state)) {
        return {
          state: parsed.state,
          ...(typeof parsed.reason === "string" ? { reason: parsed.reason.slice(0, 300) } : {}),
        };
      }
    } catch {
      // 落到下面
    }
    // 老版本的 hive 没有 signin：查不了，不算问题
    return { state: "unknown" };
  }

  /**
   * 设置页「检查连接」：内置 Bee 的 mcp.json 里每个服务连不连得上（`hive mcp status`，跑的是 pi 自己的 mcp list，
   * stdio 会真的启动一次，所以只在人点了才调）。查不成时抛 HiveError，写明原因
   */
  async beeMcpStatus(): Promise<RuntimeMcpStatus> {
    let stdout: string;
    try {
      stdout = await this.runBeeMcpStatus();
    } catch (error) {
      const failure = error as { killed?: boolean; signal?: string | null };
      if (failure?.killed && failure.signal) {
        throw new HiveError(
          "LOCAL_AGENT_MCP_LIST_FAILED",
          serverText("error.localAgent.beeMcpStatusTimedOut", {
            seconds: BEE_MCP_STATUS_KILL_MS / 1000,
          }),
        );
      }
      const reason = mcpListError(error).text?.params?.reason;
      throw new HiveError(
        "LOCAL_AGENT_MCP_LIST_FAILED",
        serverText("error.localAgent.beeMcpStatusFailed", {
          reason: typeof reason === "string" ? reason : "hive mcp status",
        }),
      );
    }
    let parsed: { status?: Omit<RuntimeMcpStatus, "checkedAt">; error?: unknown } | undefined;
    try {
      parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as typeof parsed;
    } catch {
      parsed = undefined;
    }
    if (typeof parsed?.error === "string") {
      throw new HiveError(
        "LOCAL_AGENT_MCP_LIST_FAILED",
        serverText("error.localAgent.beeMcpStatusFailed", { reason: parsed.error.slice(0, 300) }),
      );
    }
    const status = runtimeMcpStatusSchema.safeParse({ ...parsed?.status, checkedAt: this.now() });
    if (!status.success) {
      throw new HiveError(
        "LOCAL_AGENT_MCP_LIST_FAILED",
        serverText("error.localAgent.beeMcpStatusFailed", { reason: "hive mcp status" }),
      );
    }
    return status.data;
  }

  /** 接入新 Agent 前预览：这个 provider 在该目录下会加载哪些本机 MCP（默认全部启用） */
  mcpCandidates(
    provider: LocalAgentProvider,
    cwd: string | undefined,
    measure: boolean,
  ): Promise<LocalAgentMcpResponse> {
    const resolved = cwd ? resolveWorkspace(cwd) : null;
    return this.listMcpFor(
      `new:${provider}:${resolved ?? ""}`,
      provider,
      resolved,
      undefined,
      measure,
    );
  }

  private async listMcpFor(
    cacheKey: string,
    provider: LocalAgentProvider,
    cwd: string | null,
    settingsFile: string | undefined,
    measure: boolean,
  ): Promise<LocalAgentMcpResponse> {
    if (!MCP_SELECTABLE.has(provider)) {
      return { supported: false, servers: [], baselineTokens: null };
    }
    const cachedEntry = this.measureCache.get(cacheKey);
    const cached =
      cachedEntry && this.now() - cachedEntry.at < MCP_MEASURE_CACHE_MS
        ? cachedEntry.result
        : undefined;
    const args = [
      "mcp",
      "list",
      cliOption("provider", provider),
      cliOption("cwd", cwd ?? homedir()),
      ...(settingsFile ? [cliOption("agent-settings", settingsFile)] : []),
      "--json",
      ...(measure && provider === "claude" ? ["--measure"] : []),
    ];
    const inFlightKey = args.join("\u0000");
    let running = this.mcpListInFlight.get(inFlightKey);
    if (!running) {
      running = this.listMcp(args).finally(() => this.mcpListInFlight.delete(inFlightKey));
      this.mcpListInFlight.set(inFlightKey, running);
    }
    let stdout: string;
    try {
      stdout = await running;
    } catch (error) {
      // 超时、某个 MCP 起不来、模型服务限流时测量失败：按设计会发生，告诉人原因，不当成 Server 故障
      throw mcpListError(error);
    }
    const line = stdout.trim().split("\n").at(-1) ?? "";
    let servers: LocalAgentMcpResponse["servers"];
    try {
      servers = (JSON.parse(line) as { servers: LocalAgentMcpResponse["servers"] }).servers;
    } catch {
      throw new HiveError(
        "LOCAL_AGENT_MCP_LIST_FAILED",
        serverText("error.localAgent.mcpListFailed"),
      );
    }
    // 没要求重新估算时沿用 10 分钟内的估算结果，启用状态以刚读到的为准
    if (!measure && cached) {
      const measured = new Map(cached.servers.map((server) => [server.name, server.measurement]));
      servers = servers.map((server) => {
        const measurement = measured.get(server.name);
        return measurement ? { ...server, measurement } : server;
      });
    }
    const result: LocalAgentMcpResponse = {
      supported: true,
      servers,
      baselineTokens: provider === "claude" ? CLAUDE_BASELINE_TOKENS : null,
    };
    if (measure) this.measureCache.set(cacheKey, { at: this.now(), result });
    return result;
  }

  private logFile(config: LocalAgentConfig): string | undefined {
    return this.options.logDir ? path.join(this.options.logDir, `${config.id}.log`) : undefined;
  }

  list(): LocalAgent[] {
    this.currentCodeVersion();
    const busy = this.busyNames();
    return [...this.runtimes.values()].map((runtime) => this.view(runtime, busy));
  }

  get(id: string): LocalAgent {
    return this.view(this.require(id));
  }

  logs(id: string): string[] {
    const runtime = this.require(id);
    return runtime.pendingLine ? [...runtime.logs, runtime.pendingLine] : [...runtime.logs];
  }

  /** 找 CLI 用的 PATH；没注入、查不到或出错时为 undefined（用 Server 自己的） */
  private async commandPath(): Promise<string | undefined> {
    try {
      return (await this.options.commandPath?.()) || undefined;
    } catch (error) {
      this.log(`[local-agents] 读取登录 shell 的 PATH 失败，用 Server 自己的：${String(error)}`);
      return undefined;
    }
  }

  /**
   * 起 CLI（探测、问模型、MCP 检查、带进别人房间）用的环境：Server 自己的环境去掉父会话印记和只给 Server 用的变量，
   * 换上找 CLI 用的 PATH（没有这份 PATH 时用 Server 自己的）。每次都是新对象，调用方可以接着改
   */
  private async commandEnv(): Promise<NodeJS.ProcessEnv> {
    const value = await this.commandPath();
    return independentProcessEnv(value ? { PATH: value } : undefined, {
      base: withoutServerOnlyEnv(process.env),
    });
  }

  /**
   * 后台运行官方订阅登录命令（目前支持 `claude auth login`）用的命令路径与环境：
   * 沿用登录 PATH 与 SuperHive 网络代理设置，去掉终端可能导出的 ANTHROPIC_* 等覆盖项，不改动 ~/.claude/settings.json。
   */
  async runtimeLoginLaunch(provider: "claude"): Promise<{
    provider: "claude";
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
  }> {
    let proxy: ProxyEnvPatch | undefined;
    try {
      proxy = this.options.proxyEnv?.();
    } catch {
      proxy = undefined;
    }
    const base = applyProxyEnv(await this.commandEnv(), proxy);
    const clean = this.options.runtimeProfiles?.claudeLoginEnv();
    const env = applyProxyEnv(base, clean) as NodeJS.ProcessEnv;
    if (process.platform === "win32" && env.PATH !== undefined) {
      for (const key of Object.keys(env)) {
        if (key !== "PATH" && key.toUpperCase() === "PATH") delete env[key];
      }
    }
    let binary = PROVIDER_COMMANDS[provider];
    if (this.options.launchTargets) {
      const targets = await this.options.launchTargets().catch(() => undefined);
      const found = targets?.[provider];
      if (found?.runnable && found.path) binary = found.path;
    }
    const resolved = resolveCommand(binary, { env });
    return {
      provider,
      command: resolved.command,
      args: [...resolved.args, "auth", "login"],
      env,
      cwd: homedir(),
    };
  }

  /**
   * 「接入 Agent」里装了哪些运行时。有设置里那份检测（launchTargets）时直接用它，不另外缓存：它自己缓存
   * 60 秒、装好升级完就作废，两处说法始终一致；没有时按命令名探测（最多同时 3 个），结果缓存 60 秒
   */
  providers(): Promise<LocalProviderInfo[]> {
    const shared = Boolean(this.options.launchTargets);
    const cached = this.probeCache;
    if (!shared && cached && this.now() - cached.at < PROBE_CACHE_MS) return cached.result;
    const result = this.detectProviders();
    if (!shared) this.probeCache = { at: this.now(), result };
    return result;
  }

  /** 本机 Agent 拉起的 Claude Code 会不会按环境里的 ANTHROPIC_API_KEY 计费（会就返回变量名） */
  claudeApiKeyEnv(): string | undefined {
    let configured = false;
    try {
      configured = this.options.claudeKeyConfigured?.() ?? false;
    } catch {
      // 读不懂运行时配置：按没填处理，提示宁可多给
    }
    return claudeApiKeyEnv(process.env, configured);
  }

  private async detectProviders(): Promise<LocalProviderInfo[]> {
    const shared = this.options.launchTargets;
    const targets = shared
      ? shared().catch((error: unknown) => {
          this.log(
            `[local-agents] 读取「Agent 运行时」的检测结果失败，改按命令名探测：${String(error)}`,
          );
          return undefined;
        })
      : Promise.resolve(undefined);
    // 和拉起 Agent 时同一份 PATH 找命令：这里说装了，起来就找得到
    let env: Promise<NodeJS.ProcessEnv> | undefined;
    const apiKeyEnv = this.claudeApiKeyEnv();
    return Promise.all(
      (Object.keys(PROVIDER_COMMANDS) as LocalAgentProvider[]).map(async (provider) => {
        const command = PROVIDER_COMMANDS[provider];
        if (provider === "bee") {
          // 内置：包里带着就算装了；跑 Agent 的 Node 太旧时用不了，带上 nodeGap，接入向导和设置里写明原因
          const status = await this.beeStatus.status();
          return {
            provider,
            command,
            installed: Boolean(status.version) && !status.nodeGap,
            version: status.version,
            ...(status.nodeGap ? { nodeGap: status.nodeGap } : {}),
          };
        }
        const detected = await targets;
        const probed: ProviderProbeResult = detected
          ? probedInstall(detected[provider])
          : await slowOps.track(`localAgents.probe ${provider}`, {}, async () => {
              env ??= this.commandEnv();
              const probeEnv = await env;
              return this.probeSlots(() => this.probe(command, probeEnv));
            });
        // 比 Hive 要求的最低版本还旧：installed 照旧是 true（命令在、跑得起来），接入向导里要先升级才能选。
        // 两条路（共享检测、按命令名探测）都在这里算，说法一致
        const tooOld = probed.installed ? agentCliVersionGap(provider, probed.version) : undefined;
        return {
          provider,
          command,
          installed: probed.installed,
          version: probed.version,
          ...(probed.path ? { path: probed.path } : {}),
          ...(probed.error ? { error: probed.error } : {}),
          ...(provider === "claude" && apiKeyEnv ? { apiKeyEnv } : {}),
          ...(tooOld ? { tooOld } : {}),
        };
      }),
    );
  }

  /** 刚装好、升级完或卸掉某个 CLI：下次问装了哪些运行时重新探测，接入向导里马上变成可选 */
  forgetProviders(): void {
    this.probeCache = undefined;
  }

  create(request: CreateLocalAgentRequest, roomWorkspace?: string): LocalAgent {
    checkAgentAccess(request.provider, request.access);
    checkAgentEffort(request.provider, request.effort);
    const name = request.name.trim();
    if (this.options.isNameInUse(name)) {
      throw new HiveError(
        "LOCAL_AGENT_NAME_TAKEN",
        serverText("error.localAgent.nameInUse", { name }),
      );
    }
    // 与 `hive join` 一致：可写的档位必须明确工作目录，避免授权到错误目录
    const cwd = request.access === "read-only" ? null : resolveWorkspace(request.cwd);
    const profileId =
      request.profileId ??
      (request.provider === "claude" && this.options.runtimeProfiles ? "default" : undefined);
    this.checkHiveTools(request.provider, request.hiveTools);
    this.profileEnv(request.provider, profileId, cwd);
    // 预览完成后、批量创建期间都可能换默认模型。落库前同步检查，不再启动 CLI。
    if (
      request.provider === "codex" &&
      !request.model &&
      request.effort &&
      request.expectedDefaultModel !== undefined &&
      !this.matchesCodexDefault(
        previewWorkspace(roomWorkspace) ?? cwd,
        request.expectedDefaultModel,
      )
    )
      throw new HiveError(
        "LOCAL_AGENT_MODEL_CHANGED",
        serverText("error.localAgent.previewChanged"),
      );
    const config = this.options.database.createLocalAgent(
      {
        provider: request.provider,
        name,
        access: request.access,
        cwd,
        model: request.model ?? null,
        effort: request.effort ?? null,
        ...(profileId ? { profileId } : {}),
        ...(request.hiveTools ? { hiveTools: request.hiveTools } : {}),
        ...(request.mcpDisabled && MCP_SELECTABLE.has(request.provider)
          ? { mcpDisabled: [...new Set(request.mcpDisabled)].sort() }
          : {}),
      },
      request.roomIdentity,
      request.roomScope,
    );
    const runtime = this.track(config);
    void this.launch(runtime);
    return this.view(runtime);
  }

  startAgent(id: string): LocalAgent {
    const runtime = this.require(id);
    if (runtime.transitioning)
      throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restarting"));
    if (!runtime.child) {
      runtime.timer?.cancel();
      runtime.failures = [];
      runtime.consecutiveFailures = 0;
      this.options.database.setLocalAgentAutostart(id, true);
      void this.launch(runtime);
    }
    return this.view(runtime);
  }

  async stop(id: string): Promise<LocalAgent> {
    const runtime = this.require(id);
    runtime.pendingRestart = undefined;
    this.options.database.setLocalAgentAutostart(id, false);
    await this.terminate(runtime, "stopped");
    await this.stopStrays(runtime);
    runtime.phase = "stopped";
    return this.view(runtime);
  }

  /**
   * 重启。guard 在真正启动前对最终配置再核对一次（例如批准单绑定的配置），不通过就不启动；
   * 等旧进程退出期间拒绝设置改动，保证核对过的就是要启动的。
   */
  async restart(id: string, guard?: (agent: LocalAgent) => boolean): Promise<LocalAgent> {
    const runtime = this.require(id);
    if (runtime.transitioning) {
      throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restarting"));
    }
    runtime.pendingRestart = undefined;
    runtime.transitioning = true;
    try {
      await this.terminate(runtime, "restarted");
      if (guard && !guard(this.view(runtime))) {
        runtime.phase = "stopped";
        throw new HiveError(
          "LOCAL_AGENT_CONFIG_CHANGED",
          serverText("error.localAgent.configChanged"),
        );
      }
      runtime.failures = [];
      runtime.consecutiveFailures = 0;
      this.options.database.setLocalAgentAutostart(id, true);
      // 等查完残留进程再放开设置改动：核对过的配置就是要启动的配置
      await this.launch(runtime);
    } finally {
      runtime.transitioning = false;
    }
    return this.view(runtime);
  }

  /**
   * 改名。名字是 Agent 进程的启动参数、也是它在各房间的身份，所以手上有任务（排队、执行中、等人回答）时
   * 不改，免得把正在做的事弄丢；空闲时结束旧进程 → 在一个事务里把按名字关联的都迁到新名字 → 用新名字
   * 启动（带上旧名字，让 Agent 把旧名字下的会话状态迁过来，会话接着用）。没在跑的只改记录，下次启动时迁。
   */
  async rename(id: string, input: string): Promise<LocalAgent> {
    const runtime = this.require(id);
    const name = input.trim();
    const previous = runtime.config.name;
    if (name === previous) return this.view(runtime);
    if (runtime.transitioning) {
      throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restartingSettings"));
    }
    if (this.isBusy(runtime)) {
      throw new HiveError(
        "LOCAL_AGENT_BUSY",
        serverText("error.localAgent.renameBusy", { name: previous }),
      );
    }
    const oldKey = previous.toLocaleLowerCase();
    // 先核对再停进程：重名时什么都不动
    if (
      name.toLocaleLowerCase() !== oldKey &&
      (this.options.isNameInUse(name) || this.options.database.localAgentNameTaken(name))
    ) {
      throw new HiveError(
        "LOCAL_AGENT_NAME_TAKEN",
        serverText("error.localAgent.renameTaken", { name }),
      );
    }
    const relaunch =
      runtime.child !== undefined || runtime.phase === "running" || runtime.phase === "restarting";
    runtime.transitioning = true;
    runtime.pendingRestart = undefined;
    try {
      // 和「重启」一样结束旧进程：核对之后、结束之前才派到的调用会标为已中断（和重启时一样）
      if (relaunch) await this.terminate(runtime, "restarted");
      // 自己的进程已经退出，这个名字还有人在线：是别的电脑用 join token 以同一个名字接进来的 Agent，
      // 它和这里共用各房间的成员记录，改了会把它一起改掉。进程刚退出时连接可能还没断，稍等一会再判断
      for (let waited = 0; this.options.isAgentOnline(previous); waited += STRAY_POLL_MS) {
        if (waited >= STOP_GRACE_MS)
          throw new HiveError(
            "LOCAL_AGENT_NAME_TAKEN",
            serverText("error.localAgent.renameSharedOnline", { name: previous }),
          );
        await new Promise((resolve) => setTimeout(resolve, STRAY_POLL_MS));
      }
      const result = this.options.database.renameLocalAgent(id, name);
      const stored = this.options.database.listLocalAgents().find((item) => item.id === id);
      runtime.config = {
        ...runtime.config,
        name,
        renamedFrom: stored?.renamedFrom ?? [],
      };
      this.appendLog(runtime, `[hive] 改名为 ${name}（原名 ${previous}）\n`);
      this.log(`[local-agents] ${previous} 改名为 ${name}`);
      try {
        this.options.onRenamed?.(result);
      } catch (error) {
        this.log(`[local-agents] ${name}：改名后通知房间失败：${String(error)}`);
      }
    } finally {
      if (relaunch) {
        runtime.failures = [];
        runtime.consecutiveFailures = 0;
        // 改名失败也照原样拉起来：不能因为改名把它停掉
        await this.launch(runtime).finally(() => {
          runtime.transitioning = false;
        });
      } else {
        runtime.transitioning = false;
      }
    }
    return this.view(runtime);
  }

  /**
   * 空闲后重启（「重启」按钮的默认做法）：手上没有排队或执行中的调用就马上重启；
   * 正忙就先记下，等调用都结束后由 checkUpdates 重启，正在做的任务不会被打断。
   */
  async restartWhenIdle(id: string, guard?: (agent: LocalAgent) => boolean): Promise<LocalAgent> {
    const runtime = this.require(id);
    if (runtime.child && this.isBusy(runtime)) {
      if (runtime.transitioning) {
        throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restarting"));
      }
      runtime.pendingRestart = { guard };
      this.appendLog(runtime, "[hive] 手上还有任务，做完后重启\n");
      return this.view(runtime);
    }
    return this.restart(id, guard);
  }

  /**
   * 把 Agent 带进别人的房间（hive join --server 别人的 Hive --background）用的命令和环境：
   * 和本机 Agent 同一份 CLI、同样的网络代理设置和 PATH；不带 HIVE_SUPERVISOR_PID（它不归本机 Server 管）。
   */
  async remoteJoinLauncher(): Promise<{
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  }> {
    let proxy: ProxyEnvPatch | undefined;
    try {
      proxy = this.options.proxyEnv?.();
    } catch {
      proxy = undefined;
    }
    // 和本机 Agent 同一份找 CLI 用的 PATH：不然接入时能选的运行时，带进别人房间却找不到命令
    const env = applyProxyEnv(await this.commandEnv(), proxy) as NodeJS.ProcessEnv;
    delete env.HIVE_SUPERVISOR_PID;
    delete env.HIVE_AGENT_TOKEN;
    delete env.HIVE_AGENT_LAUNCH_ID;
    return { command: this.options.cli.command, args: [...this.options.cli.args], env };
  }

  /** 本机 Agent 的配置（带 Agent 进别人房间时沿用它的运行时、模型、工作目录和权限档） */
  configOf(
    id: string,
  ): Pick<LocalAgentConfig, "provider" | "model" | "cwd" | "access"> | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    const { provider, model, cwd, access } = runtime.config;
    return { provider, model, cwd, access };
  }

  private quotaConfig(id: string, provider: string): LocalAgentConfig | undefined {
    const runtime = this.runtimes.get(id);
    const config = runtime?.config ?? this.options.database.getLocalAgent(id);
    if (!config || config.provider !== provider) return undefined;
    if (this.removingNames.has(config.name.toLocaleLowerCase())) return undefined;
    return config;
  }

  /** 判断已核实的本机离线 Agent 是否允许由 Server 按其配置直接查询额度（沙箱由调用方硬关闭）。 */
  canReadOfflineQuota(managedAgentId: string, provider: string): boolean {
    if (!OFFLINE_QUOTA_PROVIDERS.has(provider)) return false;
    const config = this.quotaConfig(managedAgentId, provider);
    if (!config) return false;
    if (provider === "agy") {
      const profile = this.resolvedProfile(config.profileId);
      if (profile !== "cli" && profile !== "official") return false;
    }
    return true;
  }

  /** 本机 Server 按配置脱机直查剩余额度，同配置并发请求自动去重。 */
  async readOfflineQuota(
    managedAgentId: string,
    provider: string,
  ): Promise<QuotaWindow[] | undefined> {
    if (!this.canReadOfflineQuota(managedAgentId, provider)) return undefined;
    const config = this.quotaConfig(managedAgentId, provider);
    if (!config) return undefined;
    const cwd = checkCwd(config.cwd, this.options.home?.())?.to ?? config.cwd ?? undefined;
    const profileId = provider === "agy" ? this.resolvedProfile(config.profileId) : undefined;
    const stamp =
      provider === "agy" && profileId && profileId !== "cli"
        ? this.launchStamp({ provider: "agy", profileId })
        : undefined;
    const key = JSON.stringify([provider, cwd ?? "", stamp ?? ""]);
    const running = this.offlineQuotaInFlight.get(key);
    if (running) return running;
    const promise = this.readQuota(provider as OfflineQuotaProvider, {
      ...(cwd ? { cwd } : {}),
      ...(profileId ? { profileId } : {}),
    })
      .then((raw) => {
        const parsed = agentQuotaSchema.safeParse(raw);
        return parsed.success ? parsed.data : undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.offlineQuotaInFlight.get(key) === promise) this.offlineQuotaInFlight.delete(key);
      });
    this.offlineQuotaInFlight.set(key, promise);
    return promise;
  }

  /** 自动更新开关：本机 Agent 落后于当前代码时，在空闲后自动重启（默认开） */
  autoUpdateEnabled(): boolean {
    return this.options.database.getSetting(AUTO_UPDATE_SETTING) !== "0";
  }

  setAutoUpdate(enabled: boolean): void {
    this.options.database.setSetting(AUTO_UPDATE_SETTING, enabled ? "1" : "0");
    if (enabled) this.checkSoon();
  }

  /** 最近算出的当前代码版本（过期了在后台重算，这次先用旧值）；判断不出时为 undefined */
  currentCodeVersion(): AgentCodeVersion | undefined {
    if (!this.current || this.now() - this.current.at >= VERSION_CACHE_MS) {
      void this.refreshVersion();
    }
    return this.current?.version;
  }

  private refreshVersion(): Promise<AgentCodeVersion | undefined> {
    if (this.current && this.now() - this.current.at < VERSION_CACHE_MS) {
      return Promise.resolve(this.current.version);
    }
    this.refreshing ??= this.currentVersion()
      .catch(() => undefined)
      .then((version) => {
        const changed =
          this.current !== undefined &&
          (this.current.version ? versionKey(this.current.version) : undefined) !==
            (version ? versionKey(version) : undefined);
        this.current = { at: this.now(), version };
        this.refreshing = undefined;
        if (changed) this.options.onCurrentVersionChange?.();
        return version;
      });
    return this.refreshing;
  }

  /** 有 Agent 可能刚变空闲（调用结束、忙碌状态解除）：稍等片刻再检查要不要重启 */
  checkSoon(): void {
    if (this.shuttingDown || this.idleTimer) return;
    if (
      !this.options.runningVersion &&
      ![...this.runtimes.values()].some((r) => r.pendingRestart)
    ) {
      return;
    }
    this.idleTimer = this.setTimer(() => {
      this.idleTimer = undefined;
      void this.checkUpdates();
    }, IDLE_CHECK_DELAY_MS);
  }

  private scheduleUpdateCheck(): void {
    this.updateTimer?.cancel();
    this.updateTimer = this.setTimer(() => {
      this.updateTimer = undefined;
      void this.checkUpdates().finally(() => {
        if (!this.shuttingDown) this.scheduleUpdateCheck();
      });
    }, this.options.updateCheckMs ?? UPDATE_CHECK_MS);
  }

  private cancelUpdateTimers(): void {
    this.updateTimer?.cancel();
    this.updateTimer = undefined;
    this.idleTimer?.cancel();
    this.idleTimer = undefined;
  }

  /**
   * 该重启的空闲 Agent 现在重启：人点过「重启」而当时正忙的；以及（自动更新开着时）落后于当前代码的。
   * 忙的跳过，下次检查再看。自动更新每次只重启一个（重启完再接着查下一个，免得一下子起一堆进程），
   * 同一个目标版本只自动重启一次，同一个 Agent 两次自动重启至少隔 AUTO_RESTART_COOLDOWN_MS。
   */
  async checkUpdates(): Promise<void> {
    if (this.shuttingDown || this.checking) return;
    this.checking = true;
    try {
      const current = this.options.runningVersion ? await this.refreshVersion() : undefined;
      if (this.shuttingDown) return;
      const autoUpdate = current !== undefined && this.autoUpdateEnabled();
      // 忙闲在决定重启的同一刻读：从这里到发出结束信号之间不让出事件循环，不会有新调用插进来
      const busy = this.busyNames();
      let updating = false;
      for (const runtime of this.runtimes.values()) {
        // 没人打开设置时也照常计时：落后了多久以检查时为准
        this.noteOutdated(runtime);
        if (!runtime.child || runtime.transitioning) continue;
        const manual = runtime.pendingRestart;
        const update = !manual && autoUpdate && !updating && this.updateDue(runtime, current!);
        if (!manual && !update) continue;
        if (busy.has(runtime.config.name.toLocaleLowerCase())) continue;
        if (update) {
          updating = true;
          runtime.autoRestartedFor = versionKey(current!);
          runtime.lastAutoRestartAt = this.now();
          this.appendLog(runtime, "[hive] 代码已更新，Agent 空闲，自动重启以用上新代码\n");
          this.log(`[local-agents] ${runtime.config.name} 运行的是旧代码，空闲后自动重启`);
        } else {
          this.appendLog(runtime, "[hive] 手上的任务做完了，按之前的要求重启\n");
        }
        void this.restart(runtime.config.id, manual?.guard)
          .catch((error: unknown) => {
            this.appendLog(
              runtime,
              `[hive] 重启没有完成：${error instanceof Error ? error.message : String(error)}\n`,
            );
          })
          .finally(() => {
            if (update) this.checkSoon();
          });
      }
    } finally {
      this.checking = false;
    }
  }

  private busyNames(): ReadonlySet<string> {
    return this.options.busyAgentNames?.() ?? new Set<string>();
  }

  private isBusy(runtime: Runtime, busy = this.busyNames()): boolean {
    return busy.has(runtime.config.name.toLocaleLowerCase());
  }

  /**
   * 在跑的进程落后于当前代码：上报的指纹或包版本旧，或者在线却没上报版本（还不会上报的旧版 Bridge）。
   * 还没上线、当前版本判断不出来时不算。
   */
  private outdated(runtime: Runtime): boolean {
    const current = this.current?.version;
    if (!runtime.child || !current || !this.options.runningVersion) return false;
    if (!this.options.isAgentOnline(runtime.config.name)) return false;
    const running = this.options.runningVersion(runtime.config.name);
    return running ? isAgentOutdated(running, current, true) : true;
  }

  /** 记下从什么时候起落后于当前代码（当前代码换了就重新计），返回这个时间；不落后时清掉 */
  private noteOutdated(runtime: Runtime, outdated = this.outdated(runtime)): number | undefined {
    const current = this.current?.version;
    if (!outdated || !current) {
      runtime.outdatedSince = undefined;
      return undefined;
    }
    const key = versionKey(current);
    if (runtime.outdatedSince?.key !== key) runtime.outdatedSince = { key, at: this.now() };
    return runtime.outdatedSince.at;
  }

  /**
   * 这个名字是本机 Agent 时，头像要用的设置（选的头像、设的模型，没设模型时已知的运行时默认模型）；
   * 不是本机 Agent 返回 undefined
   */
  appearanceByName(name: string):
    | (Pick<LocalAgentConfig, "provider" | "model" | "avatar"> & {
        /** 没设模型时：已经拉到的模型列表里运行时的默认模型（没拉到过就没有） */
        defaultModel?: string;
      })
    | undefined {
    const key = name.toLocaleLowerCase();
    for (const runtime of this.runtimes.values()) {
      const { config } = runtime;
      if (config.name.toLocaleLowerCase() === key) {
        const defaultModel = config.model ? undefined : this.knownDefaultModel(config);
        return {
          provider: config.provider,
          model: config.model,
          avatar: config.avatar ?? null,
          ...(defaultModel ? { defaultModel } : {}),
        };
      }
    }
    return undefined;
  }

  /** 这个名字是本机 Agent 时，它是否在跑旧代码；不是本机 Agent 返回 undefined */
  outdatedByName(name: string): boolean | undefined {
    const key = name.toLocaleLowerCase();
    for (const runtime of this.runtimes.values()) {
      if (runtime.config.name.toLocaleLowerCase() === key) return this.outdated(runtime);
    }
    return undefined;
  }

  /** 落后、这个目标版本还没自动重启过、也过了冷却期 */
  private updateDue(runtime: Runtime, current: AgentCodeVersion): boolean {
    if (!this.outdated(runtime)) return false;
    if (runtime.autoRestartedFor === versionKey(current)) return false;
    return (
      runtime.lastAutoRestartAt === undefined ||
      this.now() - runtime.lastAutoRestartAt >= AUTO_RESTART_COOLDOWN_MS
    );
  }

  isRemoving(name: string): boolean {
    return this.removingNames.has(name.toLocaleLowerCase());
  }

  async remove(id: string): Promise<void> {
    const runtime = this.require(id);
    if (runtime.transitioning)
      throw new HiveError("LOCAL_AGENT_BUSY", serverText("error.localAgent.restarting"));
    const key = runtime.config.name.toLocaleLowerCase();
    runtime.transitioning = true;
    this.removingNames.add(key);
    try {
      await this.terminate(runtime, "removed");
      await this.stopStrays(runtime);
      this.runtimes.delete(id);
      this.options.database.deleteLocalAgent(id);
    } finally {
      this.removingNames.delete(key);
      runtime.transitioning = false;
    }
  }

  /** 找到没被跟踪的同一 Agent 进程并发 SIGTERM，返回它们的 pid */
  private async signalStrays(runtime: Runtime): Promise<number[]> {
    const file = this.settingsFile(runtime.config);
    if (!file) return [];
    let strays: number[];
    try {
      strays = await (this.options.findStrays ?? defaultFindStrays)(file);
    } catch {
      // 列不出进程（超时、PowerShell 起不来）：按没找到处理
      return [];
    }
    // 自己的进程按查完时算：查询期间刚起来的那个不能当成残留结束掉
    const own = runtime.child?.pid;
    strays = strays.filter((pid) => pid !== own && pid !== process.pid);
    const kill = this.options.killStray ?? defaultKillStray;
    for (const pid of strays) {
      this.appendLog(runtime, `[hive] 结束没被跟踪的旧进程 ${runtime.config.name}（pid ${pid}）\n`);
      this.log(`[local-agents] ${runtime.config.name}：结束残留进程 pid ${pid}`);
      kill(pid, "SIGTERM");
    }
    return strays;
  }

  /**
   * 结束没被跟踪、却还在用这个 Agent 名字的进程（上一个 Server 交接时没接上留下的）：停止、删除、启动前都清，
   * 否则删掉的 Agent 还挂在在线列表里，新启动的那个也会一直报「名字已在线」。
   * 命令行找得到的先 SIGTERM、宽限期后 SIGKILL；找不到（比如列不出进程）也经连接请同名 Agent 自己退出
   */
  private async stopStrays(runtime: Runtime): Promise<void> {
    const strays = await this.signalStrays(runtime);
    const kill = this.options.killStray ?? defaultKillStray;
    if (!runtime.child) this.options.requestShutdown?.(runtime.config.name);
    if (!strays.length) return;
    await new Promise<void>((resolve) => {
      this.setTimer(() => {
        for (const pid of strays) if (this.strayAlive(pid)) kill(pid, "SIGKILL");
        resolve();
      }, STOP_GRACE_MS);
    });
  }

  private strayAlive(pid: number): boolean {
    return (this.options.isStrayAlive ?? isAlive)(pid);
  }

  /**
   * 启动前发现旧进程还活着：等它退出（最多 STOP_GRACE_MS，之后 SIGKILL）再起新进程。
   * 旧进程收到 SIGTERM 后还要停下回合、把没送达的停止回报写进状态文件；新进程同时起来会读到半截的
   * 状态文件、随后又把它覆盖掉，旧进程手上那条调用就一直挂在「执行中」，10 分钟后被判结果未知。
   * 旧进程退出后，它没来得及报的调用按「被重启」结束（和 Server 自己重启 Agent 一样）。
   */
  private launchAfterStrays(runtime: Runtime, strays: number[]): void {
    const kill = this.options.killStray ?? defaultKillStray;
    let polls = Math.ceil(STOP_GRACE_MS / STRAY_POLL_MS);
    runtime.waitingStrays = true;
    const check = () => {
      runtime.timer = undefined;
      runtime.waitingStrays = false;
      if (this.shuttingDown || runtime.phase !== "running" || runtime.child) return;
      const remaining = strays.filter((pid) => this.strayAlive(pid));
      if (remaining.length && --polls > 0) {
        runtime.waitingStrays = true;
        runtime.timer = this.setTimer(check, STRAY_POLL_MS);
        return;
      }
      for (const pid of remaining) kill(pid, "SIGKILL");
      try {
        this.options.onAgentEnded?.(runtime.config.name, "restarted");
      } catch (error) {
        this.log(`[local-agents] ${runtime.config.name}：标记中断的调用失败：${String(error)}`);
      }
      void this.launch(runtime, true);
    };
    runtime.timer = this.setTimer(check, STRAY_POLL_MS);
  }

  /** 服务关闭：先 SIGTERM 让 Agent 正常离线，宽限期后仍未退出再 SIGKILL */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.cancelUpdateTimers();
    await Promise.all(
      [...this.runtimes.values()].map((runtime) => this.terminate(runtime, "serverStopped")),
    );
  }

  private require(id: string): Runtime {
    const runtime = this.runtimes.get(id);
    if (!runtime)
      throw new HiveError("LOCAL_AGENT_NOT_FOUND", serverText("error.localAgent.notFound"));
    return runtime;
  }

  private track(config: LocalAgentConfig): Runtime {
    const runtime: Runtime = {
      config,
      pid: null,
      startedAt: null,
      lastExitCode: null,
      lastError: null,
      restarts: 0,
      failures: [],
      consecutiveFailures: 0,
      phase: config.autostart ? "running" : "stopped",
      stopping: false,
      logs: [],
      pendingLine: "",
      settingsApplied: false,
    };
    this.runtimes.set(config.id, runtime);
    return runtime;
  }

  private view(runtime: Runtime, busy?: ReadonlySet<string>): LocalAgent {
    const { config } = runtime;
    const roomScope = this.options.database.agentRoomScope(config.name);
    const running = runtime.child ? this.options.runningVersion?.(config.name) : undefined;
    const outdated = this.outdated(runtime);
    const current = this.current?.version;
    const outdatedSince = this.noteOutdated(runtime, outdated);
    let status: LocalAgentStatus;
    if (runtime.child) {
      status = this.options.isAgentOnline(config.name) ? "running" : "starting";
    } else {
      status = runtime.phase === "running" ? "starting" : runtime.phase;
    }
    return {
      id: config.id,
      ...(roomScope ? { roomScope } : {}),
      provider: config.provider,
      name: config.name,
      access: config.access,
      cwd: config.cwd,
      model: config.model,
      ...(isGoogleAgent(config.provider) &&
      (this.options.runtimeProfiles || config.hiveTools || config.profileId)
        ? {
            hiveTools: config.hiveTools ?? "full",
            profileRevision: this.profileStamp(config),
          }
        : {}),
      ...((config.provider === "claude" || isGoogleAgent(config.provider)) &&
      (config.profileId || this.options.runtimeProfiles)
        ? {
            profileId: config.profileId ?? "cli",
            resolvedProfileId: this.resolvedProfile(config.profileId),
            ...(this.profilePending(runtime) ? { profilePendingRestart: true } : {}),
          }
        : {}),
      effort: config.effort ?? null,
      compactWindow: config.compactWindow ?? null,
      cacheTtl: config.cacheTtl ?? null,
      avatar: config.avatar ?? null,
      status,
      pid: runtime.child ? runtime.pid : null,
      startedAt: runtime.startedAt ? new Date(runtime.startedAt).toISOString() : null,
      lastExitCode: runtime.lastExitCode,
      lastError: runtime.lastError,
      restarts: runtime.restarts,
      createdAt: config.createdAt,
      mcpDisabled: config.mcpDisabled ?? [],
      autoSteer: this.options.database.getSetting(autoSteerKey(config.name)) === "1",
      // 正在运行、但启动时没带设置文件（升级前就在跑的进程）：勾选、模型要重启一次才生效
      ...(runtime.child && !runtime.settingsApplied && this.settingsFile(config)
        ? { settingsPendingRestart: true }
        : {}),
      busy: runtime.child ? this.isBusy(runtime, busy) : false,
      ...(running ? { version: running } : {}),
      ...(runtime.cwdFallback ? { cwdFallback: runtime.cwdFallback } : {}),
      ...(runtime.child &&
      runtime.launched &&
      (runtime.launched.access !== config.access || runtime.launched.cwd !== config.cwd)
        ? { accessPendingRestart: true }
        : {}),
      ...(outdated ? { outdated: true } : {}),
      ...(outdatedSince !== undefined
        ? { outdatedSince: new Date(outdatedSince).toISOString() }
        : {}),
      // 点过「重启」在等它忙完，或自动更新会在它空闲后重启它
      ...(runtime.pendingRestart ||
      (outdated &&
        current &&
        this.autoUpdateEnabled() &&
        runtime.autoRestartedFor !== versionKey(current))
        ? { restartWhenIdle: true }
        : {}),
    };
  }

  /**
   * 启动。有设置文件时先异步查一遍占着名字的旧进程（不堵事件循环），查完才真正拉起；
   * 返回的 Promise 在查完、拉起（或转去等旧进程退出）后完成，不需要等的调用方直接 void
   */
  private async launch(runtime: Runtime, straysCleared = false): Promise<void> {
    try {
      await this.launchNow(runtime, straysCleared);
    } catch (error) {
      // 调用方大多是 void 掉的（定时器、接口里不等它）：拉起时同步抛错（写设置文件失败、spawn 报错等）
      // 不能变成没人接的 rejection 把 Server 带崩，按「无法启动」走和进程起不来一样的重试 / 停止
      const failure = error instanceof Error ? error : new Error(String(error));
      runtime.pendingQuery = undefined;
      runtime.waitingStrays = false;
      this.appendLog(runtime, `[hive] 无法启动：${failure.message}\n`);
      this.log(`[local-agents] ${runtime.config.name} 无法启动：${failure.message}`);
      if (runtime.child || this.runtimes.get(runtime.config.id) !== runtime) return;
      this.handleExit(runtime, null, failure);
    }
  }

  private async launchNow(runtime: Runtime, straysCleared: boolean): Promise<void> {
    if (this.shuttingDown || runtime.child || runtime.waitingStrays) return;
    // 旧进程还占着名字的话新进程上不了线（一直报「名字已在线」）：先请它退出，还活着就等它退出再启动
    const checkStrays = !straysCleared && Boolean(this.settingsFile(runtime.config));
    // 找 CLI 用的 PATH（注入了才查）：和接入检测同一份，Bridge 和它再拉起的 CLI 都按它找命令
    let commandPath: string | undefined;
    if (checkStrays || this.options.commandPath) {
      const query = {};
      runtime.pendingQuery = query;
      runtime.waitingStrays = true;
      // 查询期间显示「启动中」
      runtime.phase = "running";
      const [signalled, found] = await Promise.all([
        checkStrays ? this.signalStrays(runtime) : Promise.resolve([]),
        this.commandPath(),
      ]);
      // 查询期间被停止、重启、删除过（terminate 清掉了 pendingQuery）：作废，不再启动
      if (runtime.pendingQuery !== query) return;
      runtime.pendingQuery = undefined;
      runtime.waitingStrays = false;
      if (this.shuttingDown || runtime.child || this.runtimes.get(runtime.config.id) !== runtime)
        return;
      commandPath = found;
      const strays = signalled.filter((pid) => this.strayAlive(pid));
      if (strays.length) {
        this.launchAfterStrays(runtime, strays);
        return;
      }
    }
    const { config } = runtime;
    // 新进程跑的就是现在的代码：之前等着的重启不用再做了
    runtime.pendingRestart = undefined;
    const fallback = checkCwd(config.cwd, this.options.home?.());
    runtime.cwdFallback = fallback;
    if (fallback) {
      const message =
        fallback.reason === "installDir"
          ? `工作目录 ${fallback.from} 是桌面端的安装目录，升级后会被删掉，已改成 ${fallback.to}`
          : `工作目录 ${fallback.from} 不存在，这次先在 ${fallback.to} 启动；目录恢复后重启这个 Agent 即回到原目录`;
      this.appendLog(runtime, `[hive] ${message}\n`);
      this.options.log?.(`[local-agents] ${config.name}：${message}`);
      if (fallback.reason === "installDir") {
        this.options.database.setLocalAgentCwd(config.id, fallback.to);
        runtime.config = { ...config, cwd: fallback.to };
      }
    }
    const cwd = fallback ? fallback.to : config.cwd;
    runtime.launched = { access: runtime.config.access, cwd: runtime.config.cwd };
    const settingsFile = this.writeSettings(runtime.config, true);
    runtime.settingsApplied = settingsFile !== undefined;
    const args = [
      ...this.options.cli.args,
      "join",
      cliOption("server", this.options.serverUrl),
      cliOption("name", config.name),
      cliOption("provider", config.provider),
      cliOption("access", config.access),
      ...(cwd ? [cliOption("cwd", cwd)] : []),
      // 有设置文件时模型只从设置文件读（每一轮生效），不再作为启动参数：改回默认才能真的回到默认
      ...(config.model && !settingsFile ? [cliOption("model", config.model)] : []),
      ...(settingsFile ? [cliOption("agent-settings", settingsFile)] : []),
      // 本机拉起的 Agent 是房主自己的：房主在网页上给房间设的工作区直接跟随，不用再手动 --allow-root
      "--trust-room-workspace",
      // 改名后第一次启动：告诉它以前叫什么，它把旧名字下的会话状态迁过来（只这一次，之后旧名字可能归别人）
      ...(config.renamedFrom ?? []).map((previous) => cliOption("renamed-from", previous)),
    ];
    if (config.renamedFrom?.length) {
      this.options.database.setLocalAgentRenamedFrom(config.id, []);
      runtime.config = { ...runtime.config, renamedFrom: [] };
    }
    runtime.phase = "running";
    runtime.stopping = false;
    runtime.startedAt = this.now();
    this.appendLog(
      runtime,
      `[hive] 启动 ${config.name}（${config.provider} · ${config.access}）\n`,
    );
    const logFile = this.logFile(config);
    if (logFile) mkdirSync(path.dirname(logFile), { recursive: true });
    const proxy = this.proxyEnv(runtime);
    const proxyUrl = proxy?.set.HTTPS_PROXY;
    if (proxyUrl) this.appendLog(runtime, `[hive] 网络代理：${maskProxyUrl(proxyUrl)}\n`);
    else if (proxy?.unset.includes("HTTPS_PROXY"))
      this.appendLog(runtime, "[hive] 网络代理：不用代理\n");
    const profile = this.profileEnv(config.provider, config.profileId, cwd);
    const stamp = this.launchStamp(config);
    // 版本标记不含密钥。旧 Bridge 不识别参数会停止启动，避免按终端配置误跑。
    if (isGoogleAgent(config.provider) && stamp !== "cli")
      args.push(cliOption("google-profile", stamp));
    const unsetEnv = [...(proxy?.unset ?? []), ...(profile?.unset ?? [])];
    const child = this.spawnAgent(this.options.cli.command, args, {
      cwd: homedir(),
      env: {
        ...proxy?.set,
        ...profile?.set,
        ...(commandPath ? { PATH: commandPath } : {}),
        // token 走环境变量：命令行参数会被同机其他用户通过 ps 看到
        HIVE_AGENT_TOKEN: this.options.joinToken,
        HIVE_AGENT_LAUNCH_ID: this.options.database.beginLocalAgentLaunch(config.id),
        // 让子进程在 Hive Server 消失（包括被 kill -9）且一段时间内没有回来时自行退出，不留孤儿
        HIVE_SUPERVISOR_PID: String(process.pid),
      },
      ...(unsetEnv.length ? { unsetEnv } : {}),
      ...(logFile ? { logFile } : {}),
    });
    delete runtime.previousModel;
    if ((runtime.config.launchedProfile ?? "cli") !== stamp) {
      this.options.database.setLaunchedProfile(config.id, stamp);
      runtime.config.launchedProfile = stamp;
      this.options.onProfileChanged?.(config.name);
    }
    this.attach(runtime, child, runtime.startedAt);
  }

  /** 网络代理设置算出的环境变量；读系统代理出错不影响启动，按没设代理处理 */
  private proxyEnv(runtime: Runtime): ProxyEnvPatch | undefined {
    try {
      return this.options.proxyEnv?.();
    } catch (error) {
      this.appendLog(
        runtime,
        `[hive] 读取网络代理设置失败，这次不设代理：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return undefined;
    }
  }

  private attach(runtime: Runtime, child: ChildHandle, startedAt: number): void {
    runtime.phase = "running";
    runtime.stopping = false;
    runtime.startedAt = startedAt;
    runtime.child = child;
    runtime.pid = child.pid ?? null;
    const recordPid = (pid: number | undefined) => {
      if (!pid || runtime.child !== child) return;
      runtime.pid = pid;
      this.options.database.setLocalAgentProcess(
        runtime.config.id,
        pid,
        new Date(startedAt).toISOString(),
      );
    };
    if (child.pid) recordPid(child.pid);
    else void child.pidReady?.then(recordPid);
    let resolveExited!: () => void;
    runtime.exited = new Promise((resolve) => (resolveExited = resolve));
    child.onOutput((chunk) => this.appendLog(runtime, chunk));
    child.onExit((code, error) => {
      if (runtime.child === child) runtime.child = undefined;
      runtime.lastExitCode = code;
      if (!this.shuttingDown || runtime.stopping) {
        this.options.database.setLocalAgentProcess(runtime.config.id, null, null);
      }
      if (error) this.appendLog(runtime, `[hive] 无法启动：${error.message}\n`);
      resolveExited();
      this.handleExit(runtime, code, error);
    });
  }

  private handleExit(runtime: Runtime, code: number | null, error?: Error): void {
    if (runtime.stopping || this.shuttingDown) return;
    const now = this.now();
    const ranFor = runtime.startedAt ? now - runtime.startedAt : 0;
    if (ranFor >= STABLE_RUN_MS) runtime.consecutiveFailures = 0;
    runtime.consecutiveFailures += 1;
    runtime.failures = [...runtime.failures.filter((at) => now - at < CRASH_WINDOW_MS), now];
    runtime.lastError =
      error?.message ?? (this.tail(runtime, 5) || `进程退出，退出码 ${code ?? "未知"}`);
    if (runtime.failures.length >= CRASH_LIMIT) {
      runtime.phase = "crashed";
      this.log(`[local-agents] ${runtime.config.name} 连续崩溃，已停止自动重启`);
      this.appendLog(runtime, `[hive] 10 分钟内退出 ${CRASH_LIMIT} 次，已停止自动重启。\n`);
      return;
    }
    const delay = Math.min(BACKOFF_MAX_MS, 1_000 * 2 ** (runtime.consecutiveFailures - 1));
    runtime.phase = "restarting";
    this.appendLog(runtime, `[hive] 进程意外退出，${Math.round(delay / 1000)} 秒后重启。\n`);
    runtime.timer = this.setTimer(() => {
      runtime.timer = undefined;
      if (runtime.phase !== "restarting") return;
      runtime.restarts += 1;
      void this.launch(runtime);
    }, delay);
  }

  private async terminate(runtime: Runtime, reason?: LocalAgentEndReason): Promise<void> {
    runtime.timer?.cancel();
    runtime.timer = undefined;
    runtime.waitingStrays = false;
    runtime.pendingQuery = undefined;
    const child = runtime.child;
    if (!child) return;
    runtime.stopping = true;
    // Windows 上「信号」都是强制结束，Agent 来不及下线：先经连接请它自己退出，宽限期过了再结束进程树
    const asked =
      process.platform === "win32" &&
      (this.options.requestShutdown?.(runtime.config.name) ?? false);
    if (!asked) child.kill("SIGTERM");
    let forced: { cancel(): void } | undefined;
    await Promise.race([
      runtime.exited,
      new Promise<void>((resolve) => {
        forced = this.setTimer(() => {
          child.kill("SIGKILL");
          resolve();
        }, STOP_GRACE_MS);
      }),
    ]);
    forced?.cancel();
    if (runtime.child === child) runtime.child = undefined;
    // 进程已经退出：它来得及自己报的结果（停下、下线）已经收到，剩下还在进行的就不会再有结果了
    if (reason) {
      try {
        this.options.onAgentEnded?.(runtime.config.name, reason);
      } catch (error) {
        this.log(`[local-agents] ${runtime.config.name}：标记中断的调用失败：${String(error)}`);
      }
    }
  }

  private appendLog(runtime: Runtime, chunk: string): void {
    const text = runtime.pendingLine + chunk.replace(ANSI_PATTERN, "").replace(/\r/g, "");
    const lines = text.split("\n");
    runtime.pendingLine = lines.pop() ?? "";
    runtime.logs.push(...lines);
    if (runtime.logs.length > LOG_LINES) runtime.logs.splice(0, runtime.logs.length - LOG_LINES);
  }

  private tail(runtime: Runtime, count: number): string {
    return runtime.logs
      .filter((line) => line.trim() && !line.startsWith("[hive] 启动"))
      .slice(-count)
      .join("\n")
      .slice(-1_000);
  }
}

const execFileAsync = promisify(execFile);

/** 进程的命令行里是否带某个参数（读不到时按没有处理） */
async function processHasArgument(pid: number | undefined, argument: string): Promise<boolean> {
  return pid ? ((await processCommandLine(pid))?.includes(argument) ?? false) : false;
}

/**
 * 命令行里带着这个设置文件的进程（就是这个本机 Agent 的 hive join）。
 * 异步执行：Windows 上 PowerShell 冷启动加 Get-CimInstance 常要 1～3 秒，同步跑会堵住 Server 事件循环
 */
async function defaultFindStrays(settingsFile: string): Promise<number[]> {
  const marker = `--agent-settings=${settingsFile}`;
  const { stdout } =
    process.platform === "win32"
      ? await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
          ],
          { encoding: "utf8", timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        )
      : await execFileAsync("ps", ["-ax", "-o", "pid=,args="], {
          encoding: "utf8",
          timeout: 5_000,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
        });
  const pids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !match[2]!.includes(marker)) continue;
    // 命令行里的路径后面要么结束、要么是空格或引号，免得 a.json 匹配到 a.json.bak
    const after = match[2]!.charAt(match[2]!.indexOf(marker) + marker.length);
    if (after && !/[\s"']/.test(after)) continue;
    pids.push(Number(match[1]));
  }
  return pids;
}

function defaultKillStray(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    killTree(pid);
    return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* 已经退出 */
  }
}

/**
 * 读进程的完整命令行：macOS / Linux 用 ps，Windows 用 PowerShell 查 Win32_Process；
 * 读不到、超时返回 undefined。异步执行，原因同 defaultFindStrays
 */
async function processCommandLine(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}").CommandLine`,
        ],
        { encoding: "utf8", timeout: 10_000, windowsHide: true },
      );
      return stdout.trim() || undefined;
    }
    const { stdout } = await execFileAsync("ps", ["-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

/**
 * Windows 上结束整棵进程树：信号在 Windows 上一律是强制结束，而且只结束 Agent 自己，
 * 它起的 claude / codex 与工具命令会留下来。taskkill /T 连同子进程一起结束。
 */
function killTree(pid: number): void {
  execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
    /* 已经退出时 taskkill 报错，忽略 */
  });
}

/**
 * 接管上一个 Server 留下的进程时，看它是按什么权限和目录启动的：从命令行里认 `--access=` / `--cwd=`；
 * 读不到命令行就当和配置一致。目录不一致时 cwd 为 undefined（命令行按空格拆不准，只判断是不是同一个）。
 * 配置里的目录用不了、这次本来就会退回主目录的，不拿目录比（免得每次接管都重启）
 */
export function adoptedLaunch(
  config: Pick<LocalAgentConfig, "access" | "cwd">,
  commandLine: string | undefined,
  home?: string,
): NonNullable<Runtime["launched"]> {
  if (commandLine === undefined) return { access: config.access, cwd: config.cwd };
  const access =
    localAgentAccessSchema.options.find((value) =>
      commandLine.includes(cliOption("access", value)),
    ) ?? config.access;
  const cwdMatches = config.cwd
    ? checkCwd(config.cwd, home) !== undefined || commandLine.includes(cliOption("cwd", config.cwd))
    : !commandLine.includes("--cwd=");
  return { access, cwd: cwdMatches ? config.cwd : undefined };
}

// 预览和创建都跟随房间工作区，只读成员同样适用。失效目录回退到成员目录。
function previewWorkspace(roomWorkspace: string | undefined): string | null {
  if (!roomWorkspace) return null;
  try {
    return resolveWorkspace(roomWorkspace);
  } catch (error) {
    if (error instanceof HiveError && error.code === "LOCAL_AGENT_CWD_INVALID") return null;
    throw error;
  }
}

/** workspace / full 的目录必须真实存在且是绝对路径；取 realpath 存储，拒绝文件系统根目录 */
export function resolveWorkspace(input: string | undefined): string {
  if (!input?.trim())
    throw new HiveError("LOCAL_AGENT_CWD_REQUIRED", serverText("error.localAgent.cwdRequired"));
  const cwd = expandHome(input);
  if (!path.isAbsolute(cwd)) {
    throw new HiveError("LOCAL_AGENT_CWD_INVALID", serverText("error.localAgent.cwdAbsolute"));
  }
  let resolved: string;
  try {
    resolved = realpathSync(cwd);
  } catch {
    throw new HiveError(
      "LOCAL_AGENT_CWD_INVALID",
      serverText("error.localAgent.cwdMissing", { path: cwd }),
    );
  }
  if (!statSync(resolved).isDirectory()) {
    throw new HiveError(
      "LOCAL_AGENT_CWD_INVALID",
      serverText("error.localAgent.cwdNotDirectory", { path: cwd }),
    );
  }
  if (path.parse(resolved).root === resolved) {
    throw new HiveError("LOCAL_AGENT_CWD_INVALID", serverText("error.localAgent.cwdRoot"));
  }
  return resolved;
}

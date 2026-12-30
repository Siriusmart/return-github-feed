import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  agentCliVersionGap,
  serverText,
  zhText,
  type AgentCliAction,
  type AgentCliInfo,
  type AgentCliInstallation,
  type AgentCliJob,
  type AgentCliSource,
  type AgentCliTool,
  type AgentCliUpdatePlan,
  type ServerText,
} from "@superhive/protocol";
import { HiveError } from "./database.js";
import { applyProxyEnv, type ProxyEnvPatch } from "./network-proxy.js";
import { limiter, type Limiter } from "./limiter.js";
import { slowOps } from "./slow-ops.js";
import { findWindowsCommand, resolveCommand } from "./windows-command.js";
import { npmRenameCollision, recoverNpmRenameCollision } from "./npm-rename-recovery.js";

/**
 * 本机装了哪些 Agent CLI、版本、从哪装的，以及一键升级。做法参考 cc-switch
 * （commands/tool_version.rs、tool_discovery.rs、tool_lifecycle_command.rs、tool_node_requirement.rs）：
 * - 检测：用登录 shell 的 PATH（Server 若由 GUI / 后台进程拉起，PATH 很窄，看不到 nvm、Homebrew），
 *   再兜底扫常见安装目录；同一工具装了多处时按真实路径去重，各跑一次 `--version`。
 * - 来源：按入口路径和真实路径推断（nvm、Homebrew、volta、bun、pnpm、npm 全局前缀、官方安装器……）。
 * - 升级：命令锚定到命令行实际用的那一处（登录 shell PATH 里排第一的那处），用绝对路径加引号；
 *   认不出来源的不执行，提示用原来的方式升级。新版要求的 Node 本机不满足时不给升级。
 * - 卸载：只认桌面端专用目录里的 npm 包和入口，和 PATH 里谁排第一无关。
 * - 执行：最多同时跑 MAX_CONCURRENT 个，多出来的排队；同一个 CLI 同一时间只有一个任务。进度只留最近一行
 *   （节流、截断），失败给输出末几行和完整输出；连续 STALL_MS 没有任何输出判定卡住并停掉。
 * 工具名只来自 TOOLS 白名单，命令里拼进去的只有白名单里的包名和探测到的绝对路径。
 */

type ToolSpec = {
  name: string;
  /** npm 包名（查最新版、npm 安装升级用）；不在 npm 上发布的（agy）没有，最新版查不到、只用官方脚本 */
  package?: string;
  /** 工具自带的升级子命令 */
  officialUpdate?: string;
  /** 优先用自带的升级子命令（cc-switch 的 prefers_official_update）；Codex 的 update 断网时会假成功，不用 */
  prefersOfficial?: boolean;
  /** npm i -g 时追加的参数：放行包自己的 postinstall 与平台 optional 依赖 */
  npmArgs?: string;
  /** 内置的 Bee：随 Hive 一起装好，不在 PATH 上找、不给安装和升级 */
  builtin?: true;
  /** 命令名和工具 ID 不一样时写上（Qoder 国际版的命令是 qodercli） */
  command?: string;
};

export const TOOLS: Record<AgentCliTool, ToolSpec> = {
  claude: {
    name: "Claude Code",
    package: "@anthropic-ai/claude-code",
    officialUpdate: "update",
    prefersOfficial: true,
    npmArgs: " --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code",
  },
  codex: { name: "Codex", package: "@openai/codex", officialUpdate: "update" },
  copilot: { name: "GitHub Copilot CLI", package: "@github/copilot" },
  opencode: {
    name: "OpenCode",
    package: "opencode-ai",
    officialUpdate: "upgrade",
    prefersOfficial: true,
    npmArgs: " --ignore-scripts=false --include=optional --allow-scripts=opencode-ai",
  },
  // omp 的 npm 包入口是 bun 脚本：只有 bun 能装出能跑的 omp；`omp update` 自己认得安装渠道
  omp: {
    name: "Oh My Pi",
    package: "@oh-my-pi/pi-coding-agent",
    officialUpdate: "update",
    prefersOfficial: true,
  },
  openclaw: {
    name: "OpenClaw",
    package: "openclaw",
    officialUpdate: "update --yes",
    prefersOfficial: true,
  },
  gemini: { name: "Gemini CLI", package: "@google/gemini-cli" },
  // agy 不在 npm 上：官方脚本装单个原生程序到 ~/.local/bin，`agy update` 自升级
  agy: { name: "Antigravity CLI", officialUpdate: "update", prefersOfficial: true },
  // 内置的 Bee：包在 superhive 里（跑在 dist/vendor/pi 的 pi bundle 上），跟着 Hive 升级，没有自己的 npm 包；
  // 用户自己装的 pi 命令和它无关
  bee: { name: "Bee", builtin: true },
  // grok：官方脚本装原生程序到 ~/.grok/downloads、软链进 ~/.grok/bin，`grok update` 自升级；
  // npm 上的 @xai-official/grok 靠 postinstall 和平台 optional 依赖拿到原生程序，npm 装的就用 npm 升级
  grok: {
    name: "Grok Build",
    package: "@xai-official/grok",
    officialUpdate: "update",
    npmArgs: " --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok",
  },
  // Qoder 国际版、国内版是两个程序、两套账号：官方脚本装原生程序到 ~/.qoder(-cn)/bin/<命令>/<命令>-<版本>、
  // 软链进 ~/.local/bin，`<命令> update` 自升级；npm 包也有（官方不推荐），npm 装的就用 npm 升级
  qoder: {
    name: "Qoder CLI",
    package: "@qoder-ai/qodercli",
    officialUpdate: "update",
    command: "qodercli",
  },
  qodercn: {
    name: "Qoder CLI (CN)",
    package: "@qodercn-ai/qoderclicn",
    officialUpdate: "update",
    command: "qoderclicn",
  },
  // Kimi Code：官方脚本装单个原生程序到 ~/.kimi-code/bin/kimi，`kimi upgrade --yes` 自升级；npm 包要 Node 22.19+
  kimi: { name: "Kimi Code", package: "@moonshot-ai/kimi-code", officialUpdate: "upgrade --yes" },
  // DeepSeek Harness 只在 npm 上（latest 目前是预发布版）
  dsh: { name: "DeepSeek Harness", package: "@deepseek-ai/dsh" },
  // Qwen Code、CodeBuddy Code 官方就是 npm 装；`qwen update`、`codebuddy update` 内部也是 npm，npm 装的照旧锚定 npm 升级
  qwen: { name: "Qwen Code", package: "@qwen-code/qwen-code", officialUpdate: "update" },
  codebuddy: {
    name: "CodeBuddy Code",
    package: "@tencent-ai/codebuddy-code",
    officialUpdate: "update",
  },
  mcode: { name: "MiniMax Code", package: "@minimax-ai/code", officialUpdate: "update" },
  hermes: { name: "Hermes Agent", officialUpdate: "update", prefersOfficial: true },
  // Kiro CLI 不在 npm 上：官方脚本装单个原生程序到 ~/.local/bin/kiro-cli，`kiro-cli update` 自升级
  kiro: { name: "Kiro CLI", officialUpdate: "update", prefersOfficial: true, command: "kiro-cli" },
  // 用户自己装的 pi（命令 pi，和内置的 Bee 无关）：官方就是 npm 装（要 Node 22.19+）；`pi update` 自升级，
  // 还认得老包名 @mariozechner/pi-coding-agent 装的、换成新包名，所以优先用它
  picli: {
    name: "pi",
    package: "@earendil-works/pi-coding-agent",
    officialUpdate: "update",
    prefersOfficial: true,
    command: "pi",
  },
};

/** 在 PATH 上找的命令名 */
export function toolCommand(tool: AgentCliTool): string {
  return TOOLS[tool].command ?? tool;
}

export const AGENT_CLI_TOOLS = (Object.keys(TOOLS) as AgentCliTool[]).filter(
  (tool) => !TOOLS[tool].builtin,
);

/** 内置 Bee 的状态（随包带的 pi 版本、跑 Agent 的 Node 够不够新），见 bee-config.ts 的 BeeStatusProbe */
export type BuiltinBeeStatus = {
  version: string | null;
  nodeGap?: { required: string; current: string };
};

/**
 * 官方安装脚本（cc-switch 的 *_INSTALL_UNIX）：地址写死在这里，不拼任何外部输入。
 * 一律先下载到临时文件再交给 shell 执行，不用 `curl | sh`：curl 失败时整条命令稳定失败，
 * 不会把读到的空脚本当成成功。binDir 是脚本默认把命令放进的目录（相对家目录），装前提示 PATH 用。
 */
export const OFFICIAL_INSTALLERS = {
  claude: { url: "https://claude.ai/install.sh", shell: "bash", binDir: ".local/bin" },
  opencode: { url: "https://opencode.ai/install", shell: "bash", binDir: ".opencode/bin" },
  omp: { url: "https://omp.sh/install", shell: "sh", binDir: ".local/bin" },
  // 只用于升级独立安装版：它的 `codex update` 内部是 `curl | sh`，断网时也打印成功并 exit 0
  codex: { url: "https://chatgpt.com/codex/install.sh", shell: "sh", binDir: ".local/bin" },
  agy: { url: "https://antigravity.google/cli/install.sh", shell: "bash", binDir: ".local/bin" },
  // 脚本还会往 ~/.zshrc、~/.bashrc、fish 配置里加 ~/.grok/bin 的 PATH
  grok: { url: "https://x.ai/cli/install.sh", shell: "bash", binDir: ".grok/bin" },
  // Qoder 的脚本往 ~/.zshenv、~/.zprofile、~/.zshrc（bash 是 ~/.bashrc 等）加 ~/.local/bin 的 PATH
  qoder: { url: "https://qoder.com/install", shell: "bash", binDir: ".local/bin" },
  qodercn: {
    url: "https://static.qoder.com.cn/qoder-cli-cn/install.sh",
    shell: "bash",
    binDir: ".local/bin",
  },
  // 脚本往 ~/.zshrc 等加 ~/.kimi-code/bin 的 PATH
  kimi: {
    url: "https://code.kimi.ai/kimi-code/install.sh",
    shell: "bash",
    binDir: ".kimi-code/bin",
  },
  mcode: {
    url: "https://filecdn.minimax.chat/public/install.sh",
    shell: "bash",
    binDir: ".local/bin",
  },
  hermes: {
    url: "https://hermes-agent.nousresearch.com/install.sh",
    shell: "bash",
    binDir: ".local/bin",
  },
  // 不是 root 时装到 ~/.local/bin，脚本往 shell 配置里加这个目录的 PATH
  kiro: { url: "https://cli.kiro.dev/install", shell: "bash", binDir: ".local/bin" },
} as const satisfies Partial<
  Record<AgentCliTool, { url: string; shell: "bash" | "sh"; binDir: string }>
>;

export function installerCommand(tool: keyof typeof OFFICIAL_INSTALLERS): string {
  const { url, shell } = OFFICIAL_INSTALLERS[tool];
  // 比 cc-switch 多一步：下载到的必须是脚本（以 #! 开头）才执行。被墙、被重定向时这些地址可能返回
  // 200 的 HTML 页面（本机实测 claude.ai/install.sh 就是），交给 bash 会把 <、> 当重定向乱建文件
  return `bash -c 'tmp=$(mktemp) && curl -fsSL ${url} -o $tmp && head -c 2 $tmp | grep -q "#!" && ${shell} $tmp; status=$?; rm -f $tmp; exit $status'`;
}

/**
 * 这些工具新装时先跑官方脚本：claude、opencode、grok、Qoder、Kimi Code、MiniMax Code 失败再退回 npm，
 * omp、agy、Hermes、Kiro CLI 只用官方脚本
 */
const SCRIPT_FIRST_INSTALL: ReadonlySet<AgentCliTool> = new Set([
  "claude",
  "opencode",
  "omp",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "mcode",
  "hermes",
  "kiro",
]);

/** 只跑官方脚本、不退回 npm 的 */
function scriptOnly(tool: AgentCliTool): tool is "omp" | "agy" | "kiro" | "hermes" {
  return tool === "omp" || tool === "agy" || tool === "kiro" || tool === "hermes";
}

/** 先跑官方脚本、失败再退回 npm 的 */
function scriptThenNpm(
  tool: AgentCliTool,
): tool is "claude" | "opencode" | "grok" | "qoder" | "qodercn" | "kimi" | "mcode" {
  return SCRIPT_FIRST_INSTALL.has(tool) && !scriptOnly(tool);
}

const VERSION_RE = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
const DETECT_CACHE_MS = 60_000;
const LATEST_CACHE_MS = 10 * 60_000;
const LOGIN_PATH_CACHE_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const LOGIN_SHELL_TIMEOUT_MS = 8_000;
const REGISTRY_TIMEOUT_MS = 8_000;
const UPGRADE_TIMEOUT_MS = 15 * 60_000;
/** 同时最多跑几个安装 / 升级：npm 等包管理器各装各的包可以并行，再多容易抢带宽、互相拖慢 */
export const MAX_CONCURRENT = 3;
/**
 * 同时最多跑几个探测（各 CLI 的 `--version`、`node --version`、`npm prefix -g`）：每个都要起一个完整的 Node
 * （或别的运行时），十几个一起起 CPU 和内存会一下子飙高，慢的还会超时、被当成跑不起来（Orca 实测后限的也是 3）
 */
export const PROBE_CONCURRENCY = 3;
/**
 * 连续这么久既没有输出、也没有下载进展就算卡住（等交互输入、连接挂死），停掉。
 * npm 下载大包时一行不打，所以还要看缓存里的临时文件在不在变大（npmDownloadFingerprint）。
 */
const STALL_MS = 3 * 60_000;
const ACTIVITY_POLL_MS = 10_000;
/** 卡住或网络错误时最多跑几次（含第一次）：npm i -g 等命令重复跑是安全的 */
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;
const PROXY_CACHE_MS = 1_000;
/** 失败时保留的完整输出（去掉颜色，取末尾） */
const OUTPUT_MAX = 16_000;
const PROGRESS_MAX = 200;
const PROGRESS_THROTTLE_MS = 150;
const ERROR_TAIL_LINES = 8;
const PROBE_ERROR_LINES = 4;
const KNOWN_SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh"]);

/* ---------------- 纯函数：路径与来源、版本、命令 ---------------- */

const lower = (value: string) => value.replace(/\\/g, "/").toLowerCase();

/** POSIX 单引号：整段包起来，内部的 ' 写成 '\'' */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 能拼进命令的路径：绝对路径，没有换行和 NUL */
function safePath(value: string): boolean {
  return path.posix.isAbsolute(value) && !/[\0\n\r]/.test(value);
}

/** npm 全局前缀放命令的目录：Windows 直接放在前缀里，其余平台在 bin/ */
export function prefixBin(prefix: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.win32.join(prefix) : path.posix.join(prefix, "bin");
}

/** file 在不在 dir 里（Windows 不分大小写、认两种斜杠） */
export function isInside(file: string, dir: string, platform: NodeJS.Platform): boolean {
  const norm = (value: string) =>
    platform === "win32" ? lower(value).replace(/\/+$/, "") : value.replace(/\/+$/, "");
  const base = norm(dir);
  return Boolean(base) && norm(file).startsWith(`${base}/`);
}

/** PATH 里有没有 dir：Windows 用 ; 分隔、不分大小写、认两种斜杠，其余平台用 : 分隔 */
export function pathHasDir(pathValue: string, dir: string, platform: NodeJS.Platform): boolean {
  const win = platform === "win32";
  const norm = (value: string) =>
    win ? lower(value).replace(/\/+$/, "") : value.replace(/\/+$/, "");
  const target = norm(dir);
  return pathValue
    .split(win ? ";" : ":")
    .filter(Boolean)
    .some((item) => norm(item) === target);
}

/** cmd.exe 会改写的字符（引号里也照样改写）和换行：路径里有这些就不拼进命令 */
const CMD_UNSAFE = /["%!^\0\r\n]/;

/**
 * 能拼进 `cmd.exe /d /s /c` 命令行的 Windows 路径：盘符或 UNC 开头的绝对路径，没有 cmd 会改写的字符，
 * 结尾不是斜杠（`"C:\x\"` 里的 `\"` 会被程序当成转义的引号）。
 */
export function safeWindowsPath(value: string): boolean {
  return (
    /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(value) && !CMD_UNSAFE.test(value) && !/[\\/]$/.test(value)
  );
}

const cmdQuote = (value: string) => `"${value}"`;

/**
 * Windows 上 node.exe 直接跑 npm-cli.js、装到 prefix 的命令（不经 npm.cmd），交给 `cmd.exe /d /s /c` 跑。
 * 路径不安全（见 safeWindowsPath）就不拼，退回手动。
 */
function windowsNpmCommand(
  node: string,
  npmCli: string,
  prefix: string,
  spec: ToolSpec,
): string | undefined {
  if (!spec.package || ![node, npmCli, prefix].every(safeWindowsPath)) return undefined;
  return `${cmdQuote(node)} ${cmdQuote(npmCli)} i -g --prefix ${cmdQuote(prefix)} ${spec.package}@latest${spec.npmArgs ?? ""}`;
}

/** Windows 上用自带 npm 装到 agent-clis 的命令 */
export function windowsNpmInstall(bundled: BundledNpm, spec: ToolSpec): string | undefined {
  return windowsNpmCommand(bundled.node, bundled.npmCli, bundled.prefix, spec);
}

/** 环境变量里换掉 PATH；Windows 上先去掉 Path、path 等别的大小写写法，免得子进程里两个都在 */
export function withPath(
  env: NodeJS.ProcessEnv,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return { ...env, PATH: value };
  const next: NodeJS.ProcessEnv = {};
  for (const [key, item] of Object.entries(env)) if (key.toLowerCase() !== "path") next[key] = item;
  next.Path = value;
  return next;
}

// 只追加已知的 CLI 入口目录，位置在用户安装的命令之后。不要扫描整个 Applications。
const MAC_APP_CLIS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
];

/**
 * 由入口路径（launcher，命令行看到的那个）和真实路径（real）推断安装来源。
 * Homebrew 看真实路径（Intel Cask 入口在 /usr/local/bin）；node 版本管理器看入口（shim 在入口路径上）。
 */
export function inferSource(
  launcher: string,
  real: string,
  platform: NodeJS.Platform = process.platform,
): AgentCliSource {
  const l = lower(launcher);
  const r = lower(real);
  // 应用可能在 Homebrew 的 bin 里放了软链，升级归应用本身管理。
  if (platform === "darwin" && r.includes(".app/contents/")) return "app";
  if (r.includes("/cellar/") || r.includes("/caskroom/")) return "homebrew";
  if (r.startsWith("/nix/store/")) return "unknown";
  if (l.includes("/.nvm/")) return "nvm";
  if (l.includes("/.volta/") || l.includes("/volta/")) return "volta";
  if (l.includes("fnm_multishells") || l.includes("/fnm/")) return "fnm";
  if (l.includes("/mise/")) return "mise";
  if (l.includes("/.bun/")) return "bun";
  if (l.includes("/pnpm/")) return "pnpm";
  // Homebrew 的 node 装的 npm 全局包：/opt/homebrew/bin/x → /opt/homebrew/lib/node_modules/…
  if (l.includes("/homebrew/")) return "homebrew";
  if (r.includes("/.local/share/claude/") || r.includes("/claude/versions/")) return "native";
  if (r.includes("/packages/standalone/")) return "native";
  // agy 官方脚本放到 ~/.local/bin 的单个原生程序（不是指向 node_modules 的软链）
  if (/\/\.local\/bin\/agy(?:\.exe)?$/.test(r)) return "native";
  // grok 官方脚本：~/.grok/bin/grok 软链到 ~/.grok/downloads/grok-<版本>-<平台>
  if (/\/\.grok\/(?:bin|downloads)\/grok[^/]*$/.test(r)) return "native";
  // Qoder 官方脚本：~/.local/bin/qodercli 软链到 ~/.qoder/bin/qodercli/qodercli-<版本>（国内版是 .qoder-cn、qoderclicn）
  if (/\/\.qoder(?:-cn)?\/bin\/qodercli(?:cn)?\/qodercli(?:cn)?-[^/]+$/.test(r)) return "native";
  // Kimi Code 官方脚本：~/.kimi-code/bin/kimi 是单个原生程序
  if (/\/\.kimi-code\/bin\/kimi$/.test(r)) return "native";
  // Kiro CLI 官方脚本：~/.local/bin/kiro-cli 是单个原生程序
  if (/\/\.local\/bin\/kiro-cli$/.test(r)) return "native";
  if (r.includes("/lib/node_modules/")) return "npm";
  return "unknown";
}

/**
 * Windows 上推断安装来源。PATH 上找到的多是 npm 垫片（codex.cmd），真正的程序是垫片指向的脚本（target），
 * 装在 <前缀>\node_modules 下；real 是解开软链后的路径（nvm-windows 的 C:\nvm4w\nodejs 指向 …\nvm\v22.x）。
 * 桌面端用自带 npm 装进 agent-clis 的那份也是 npm 装的。
 */
export function inferWindowsSource(
  launcher: string,
  real: string,
  target: string,
  agentClisDir?: string,
): AgentCliSource {
  if (agentClisDir && isInside(launcher, agentClisDir, "win32")) return "npm";
  const l = lower(launcher);
  const r = lower(real);
  const has = (part: string) => l.includes(part) || r.includes(part);
  if (has("/volta/")) return "volta";
  if (has("/fnm_multishells/") || has("/fnm/")) return "fnm";
  if (has("/mise/")) return "mise";
  if (has("/.bun/")) return "bun";
  if (has("/pnpm/")) return "pnpm";
  if (has("/nvm/") || has("/nvm4w/")) return "nvm";
  // 官方脚本装的原生程序：Claude Code 在 %USERPROFILE%\.local\bin，agy 的 install.ps1 / install.cmd
  // 装到 %LOCALAPPDATA%\agy\bin（早先的说明里也写过 .local\bin）
  if (/\/\.local\/bin\/(?:claude|agy)\.exe$/.test(r)) return "native";
  if (/\/appdata\/local\/agy\/bin\/agy\.exe$/.test(r)) return "native";
  // grok 的 install.ps1 装到 %USERPROFILE%\.grok\bin（程序本体在 .grok\downloads）
  if (/\/\.grok\/(?:bin|downloads)\/grok[^/]*\.exe$/.test(r)) return "native";
  if (lower(target).includes("/node_modules/")) return "npm";
  return "unknown";
}

/** /opt/homebrew/Cellar/<formula>/… 或 /opt/homebrew/Caskroom/<cask>/… 里的名字 */
export function brewToken(real: string, marker: "Cellar" | "Caskroom"): string | undefined {
  const segments = real.split("/");
  const index = segments.findIndex((segment) => segment.toLowerCase() === marker.toLowerCase());
  const token = index >= 0 ? segments[index + 1] : undefined;
  return token && /^[\w@.+-]+$/.test(token) ? token : undefined;
}

/** 解析 x.y.z[-pre]；认不出时为 undefined */
export function parseVersion(
  value: string,
): { core: [number, number, number]; pre: string[] } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(value.trim());
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

/** a 比 b 新返回正数；认不出返回 undefined。预发布版比同号正式版旧 */
export function compareVersions(a: string, b: string): number | undefined {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return undefined;
  for (let i = 0; i < 3; i++) {
    const diff = left.core[i]! - right.core[i]!;
    if (diff) return Math.sign(diff);
  }
  if (!left.pre.length || !right.pre.length) return Math.sign(right.pre.length - left.pre.length);
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : undefined;
    const ny = /^\d+$/.test(y) ? Number(y) : undefined;
    if (nx !== undefined && ny !== undefined) {
      if (nx !== ny) return Math.sign(nx - ny);
    } else if (x !== y) {
      if (nx !== undefined) return -1;
      if (ny !== undefined) return 1;
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

type Core = [number, number, number];
type Bound = { op: ">=" | ">" | "<=" | "<"; v: Core };

function coreCompare(a: Core, b: Core): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** "18"、"18.2"、"18.x"、"*" → 已给出的数字段；x/* 截断 */
function partial(raw: string): number[] | undefined {
  if (raw === "" || raw === "*" || raw.toLowerCase() === "x") return [];
  const parts: number[] = [];
  for (const piece of raw.replace(/^v/, "").split(".")) {
    if (piece === "*" || piece.toLowerCase() === "x") break;
    if (!/^\d+$/.test(piece)) return undefined;
    parts.push(Number(piece));
  }
  return parts.length <= 3 ? parts : undefined;
}

const pad = (parts: number[]): Core => [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];

/** 部分版本号的上界（不含）：18 → 19.0.0，18.2 → 18.3.0 */
function bump(parts: number[]): Core | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return [parts[0]! + 1, 0, 0];
  if (parts.length === 2) return [parts[0]!, parts[1]! + 1, 0];
  return [parts[0]!, parts[1]!, parts[2]! + 1];
}

function comparator(token: string): Bound[] | undefined {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(token);
  if (!match) return undefined;
  const op = match[1] ?? "=";
  const parts = partial((match[2] ?? "").replace(/-.*$/, ""));
  if (!parts) return undefined;
  if (parts.length === 0) return op === "<" || op === ">" ? undefined : [];
  const v = pad(parts);
  switch (op) {
    case ">=":
      return [{ op: ">=", v }];
    case ">":
      return parts.length === 3 ? [{ op: ">", v }] : [{ op: ">=", v: bump(parts)! }];
    case "<":
      return [{ op: "<", v }];
    case "<=":
      return parts.length === 3 ? [{ op: "<=", v }] : [{ op: "<", v: bump(parts)! }];
    case "=":
      return parts.length === 3
        ? [
            { op: ">=", v },
            { op: "<=", v },
          ]
        : [
            { op: ">=", v },
            { op: "<", v: bump(parts)! },
          ];
    case "~":
      return [
        { op: ">=", v },
        { op: "<", v: parts.length === 1 ? [v[0] + 1, 0, 0] : [v[0], v[1] + 1, 0] },
      ];
    case "^": {
      const upper: Core =
        v[0] > 0 || parts.length === 1
          ? [v[0] + 1, 0, 0]
          : v[1] > 0 || parts.length === 2
            ? [0, v[1] + 1, 0]
            : [0, 0, v[2] + 1];
      return [
        { op: ">=", v },
        { op: "<", v: upper },
      ];
    }
  }
  return undefined;
}

/**
 * Node 版本 `version` 满不满足 npm 版本范围 `range`（engines.node）。
 * 支持比较符、^、~、x 通配、`a - b` 和 `||`；认不出的写法返回 undefined，调用方按「不确定」放行。
 */
export function nodeRangeSatisfied(range: string, version: string): boolean | undefined {
  const parsed = parseVersion(version);
  if (!parsed) return undefined;
  const v = parsed.core;
  let anyUnknown = false;
  for (const set of range.split("||")) {
    const text = set.trim();
    let bounds: Bound[] | undefined = [];
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    if (hyphen) {
      const low = comparator(`>=${hyphen[1]}`);
      const high = comparator(`<=${hyphen[2]}`);
      bounds = low && high ? [...low, ...high] : undefined;
    } else if (text) {
      for (const token of text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/)) {
        const next = comparator(token);
        if (!next) {
          bounds = undefined;
          break;
        }
        bounds.push(...next);
      }
    }
    if (!bounds) {
      anyUnknown = true;
      continue;
    }
    const ok = bounds.every((bound) => {
      const diff = coreCompare(v, bound.v);
      return bound.op === ">="
        ? diff >= 0
        : bound.op === ">"
          ? diff > 0
          : bound.op === "<="
            ? diff <= 0
            : diff < 0;
    });
    if (ok) return true;
  }
  return anyUnknown ? undefined : false;
}

/**
 * 桌面端自带的 Node 和 npm（环境变量 SUPERHIVE_BUNDLED_NODE / SUPERHIVE_AGENT_CLIS_DIR，见 apps/desktop/src/bundled-node.ts）。
 * 用它装的 CLI 一律装进 prefix（<userData>/agent-clis）：不用管理员权限，也不写进安装包或系统目录。
 */
/* ---------------- nvm 的兜底目录：default 那个版本排第一 ---------------- */

/** v22.12.0 → [22, 12, 0]；认不出的段当 0 */
function nvmVersionParts(name: string): number[] {
  return name
    .replace(/^v/i, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}

/** 按版本号从新到旧（不按字符串：v9 在 v10 后面）；版本号一样的按名字倒序，结果稳定 */
function newestNvmFirst(left: string, right: string): number {
  const a = nvmVersionParts(left);
  const b = nvmVersionParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0);
    if (diff) return diff;
  }
  return right.localeCompare(left);
}

/** alias 链最多跟几跳：default → lts/* → lts/krypton → v24.11.1 */
const NVM_ALIAS_HOPS = 10;

/**
 * nvm 的 default 指向哪个已装的版本目录：读 alias/default，像 nvm 一样顺着别名往下找（`lts/*` 存在
 * alias/lts/* 里，指向 lts/<代号>，再指向具体版本）。`22` 取已装的 v22.x.y 里最新的，`v22.12.0` 要一字不差；
 * `node`、`stable`（最新版，本来就排第一）、`system`（用系统的 Node）、绕成环、指向没装的版本，都返回 undefined
 */
function nvmDefaultVersion(
  nvmDir: string,
  installed: string[],
  readFile: (file: string) => string | undefined,
): string | undefined {
  const aliasDir = path.join(nvmDir, "alias");
  const read = (name: string) => {
    // 别名是文件名：带 .. 的不读（不会跳出 alias 目录）
    if (name.split("/").includes("..")) return undefined;
    return readFile(path.join(aliasDir, name))?.trim() || undefined;
  };
  let token = read("default");
  const seen = new Set<string>();
  for (let hop = 0; token && hop < NVM_ALIAS_HOPS; hop++) {
    if (seen.has(token)) return undefined;
    seen.add(token);
    const next = read(token);
    if (!next) break;
    token = next;
  }
  if (!token || token === "system" || token === "node" || token === "stable") return undefined;
  // 只认完整的十进制版本号（没有前导 0）：parseInt 会把 0x18、024 之类认成别的版本
  if (!/^v?(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,2}$/.test(token)) return undefined;
  const wanted = nvmVersionParts(token);
  return installed
    .filter((name) => {
      const parts = nvmVersionParts(name);
      return wanted.every((part, index) => parts[index] === part);
    })
    .sort(newestNvmFirst)[0];
}

/**
 * nvm 装的各版本 Node 的 bin 目录，登录 shell 读不到 PATH（超时、GUI 拉起）时兜底用：default 那个版本排第一，
 * 其余按版本号从新到旧。按目录名顺序排的话，先找到的常常是最旧、或者刚装还没装 CLI 的最新版，
 * 原生模块的 ABI 也可能对不上（Orca #10932）
 */
export function nvmBinDirs(
  nvmDir: string,
  readDir: (dir: string) => string[],
  readFile: (file: string) => string | undefined,
): string[] {
  const versionsDir = path.join(nvmDir, "versions", "node");
  const installed = readDir(versionsDir).sort(newestNvmFirst);
  const preferred = nvmDefaultVersion(nvmDir, installed, readFile);
  const ordered = preferred
    ? [preferred, ...installed.filter((name) => name !== preferred)]
    : installed;
  return ordered.map((name) => path.join(versionsDir, name, "bin"));
}

export type BundledNpm = {
  node: string;
  /** bin/npm（Mac / Linux 上的 `#!/usr/bin/env node` 脚本） */
  npm: string;
  /** npm-cli.js：Windows 上用 node.exe 直接跑它，不经 npm.cmd */
  npmCli: string;
  prefix: string;
};

type ManagedUninstall = {
  plan: NonNullable<AgentCliInfo["uninstall"]>;
  files: string[];
};

/** 退出码 0 仍要核对包和命令入口。断链、无权查看都不能当成卸载成功。 */
function removed(file: string): boolean {
  try {
    return !lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

export type PlanContext = {
  platform: NodeJS.Platform;
  /** 文件是否存在且可执行 */
  isExecutable: (file: string) => boolean;
  bundled?: BundledNpm | undefined;
  /** 登录 shell PATH 里的 npm（自定义前缀的 npm 全局安装用它，配 --prefix 写回原处） */
  npm?: string | undefined;
  /** Windows：按 PATH 和 PATHEXT 找命令（node.exe、volta.exe），返回绝对路径 */
  which?: ((name: string) => string | undefined) | undefined;
};

/** 要升级的那一处。target：Windows 上 npm 垫片（codex.cmd）真正运行的程序，不是垫片时就是它自己 */
export type PlanInstall = Pick<AgentCliInstallation, "path" | "realPath" | "source"> & {
  target?: string | undefined;
};

type PackageCommand = { command: string } | { missing: string } | undefined;

function manual(text: ServerText, url?: string, command?: string): AgentCliUpdatePlan {
  return {
    kind: "manual",
    reason: zhText(text),
    reasonText: text,
    ...(url ? { url } : {}),
    ...(command ? { command } : {}),
  };
}

/**
 * 只能手动升级时建议人自己跑的命令（只展示、不执行）：有自带升级子命令的用这一处自己的
 * （它认得自己的安装渠道），否则用 npm 装最新版；都没有就不给。
 */
function manualCommand(tool: AgentCliTool, bin: string | undefined) {
  const spec = TOOLS[tool];
  if (spec.officialUpdate)
    return `${bin ? shellQuote(bin) : toolCommand(tool)} ${spec.officialUpdate}`;
  return spec.package ? `npm i -g ${spec.package}@latest` : undefined;
}

function packageCommand(
  tool: AgentCliTool,
  bin: string,
  real: string,
  source: AgentCliSource,
  context: PlanContext,
): PackageCommand {
  const spec = TOOLS[tool];
  const dir = path.posix.dirname(bin);
  const sibling = (name: string): PackageCommand | string => {
    const file = path.posix.join(dir, name);
    return context.isExecutable(file) ? file : { missing: name };
  };
  if (tool === "omp" && source !== "bun") return undefined;
  const pkg = spec.package;
  if (!pkg) return undefined;
  const npmArgs = spec.npmArgs ?? "";
  switch (source) {
    case "volta": {
      const volta = sibling("volta");
      return typeof volta === "string" ? { command: `${shellQuote(volta)} install ${pkg}` } : volta;
    }
    case "bun": {
      const bun = sibling("bun");
      return typeof bun === "string" ? { command: `${shellQuote(bun)} add -g ${pkg}@latest` } : bun;
    }
    case "pnpm": {
      const pnpm = sibling("pnpm");
      return typeof pnpm === "string"
        ? { command: `${shellQuote(pnpm)} add -g ${pkg}@latest` }
        : pnpm;
    }
    case "nvm":
    case "fnm":
    case "mise":
    case "homebrew": {
      // npm 是 `#!/usr/bin/env node` 脚本：把同目录放到 PATH 最前，用的就是这一处的 node
      const npm = sibling("npm");
      return typeof npm === "string"
        ? {
            command: `PATH=${shellQuote(dir)}:"$PATH" ${shellQuote(npm)} i -g ${pkg}@latest${npmArgs}`,
          }
        : npm;
    }
    case "npm": {
      const index = lower(real).lastIndexOf("/lib/node_modules/");
      const prefix = index > 0 ? real.slice(0, index) : undefined;
      if (!prefix || !safePath(prefix)) return undefined;
      if (!context.npm) return { missing: "npm" };
      return {
        command: `${shellQuote(context.npm)} i -g --prefix ${shellQuote(prefix)} ${pkg}@latest${npmArgs}`,
      };
    }
    default:
      return undefined;
  }
}

/** Windows 上由 npm 管、命令垫片所在目录就是 npm 全局前缀的来源：系统 Node、nvm-windows、fnm、mise 的 Node 目录 */
const WINDOWS_NPM_SOURCES: ReadonlySet<AgentCliSource> = new Set(["npm", "nvm", "fnm", "mise"]);

export type WindowsNpm = { node: string; npmCli: string };

/**
 * Windows 上给 npm 全局前缀 prefix 里的包跑 npm，用哪个 node.exe 和 npm-cli.js：
 * - node：前缀里的 node.exe（nvm、fnm 的前缀就是 Node 目录本身）→ PATH 里的 node.exe
 *   （官方安装包：node.exe 在 Program Files，前缀是 %APPDATA%\npm，垫片也是用 PATH 里的 node 跑）；
 * - npm：前缀里自己装的 npm（`npm i -g npm` 升级过的，npm.cmd 自己也优先用它）→ 这个 node 自带的 npm。
 * 配上 `--prefix <前缀>` 写回原处；哪样都找不到就是 undefined。
 */
export function windowsNpmFor(prefix: string, context: PlanContext): WindowsNpm | undefined {
  const join = path.win32.join;
  const local = join(prefix, "node.exe");
  const node = context.isExecutable(local) ? local : context.which?.("node.exe");
  if (!node) return undefined;
  const cli = (dir: string) => join(dir, "node_modules", "npm", "bin", "npm-cli.js");
  const npmCli = [cli(prefix), cli(path.win32.dirname(node))].find((file) =>
    context.isExecutable(file),
  );
  return npmCli ? { node, npmCli } : undefined;
}

/**
 * Windows 上的升级命令，和 Mac 一样锚定到命令行实际用的那一处（PATH 里排第一的那处），宁可不做也不猜。
 * 命令交给 `cmd.exe /d /s /c` 跑：路径一律是盘符或 UNC 开头的绝对路径、加引号，不含 cmd 会改写的字符。
 * ① 桌面端用自带 npm 装进 agent-clis 的：同一个 npm、同一个前缀再装一次 latest；
 * ② 官方安装器装的原生程序（Claude Code、agy、grok）：`<绝对路径> update`；
 * ③ omp：`<绝对路径> update`，它自己认得是 npm、bun 还是独立程序装的（它的 npm 包要 bun 跑，不能交给 npm 重装）；
 * ④ npm 全局（系统 Node、nvm-windows、fnm、mise 的 Node 目录）：垫片目录就是前缀，确认垫片指向 <前缀>\node_modules\<包名> 后，
 *    用这个前缀的 node.exe 直接跑 npm-cli.js、`--prefix` 写回原处。不用 CLI 自带的 update：它们调 PATH 里的 npm、
 *    不带前缀，前缀和 npm 默认的不一样时（比如 %APPDATA%\npm 里的 claude 配 nvm 的 npm）会装到别处，命令行用的还是旧的；
 * ⑤ pnpm、bun：垫片同目录的 pnpm、bun.exe；Volta：Volta\bin 里的垫片配 volta.exe；
 * 认不出来源、找不到对应的包管理器 → 不执行，给出可以复制到终端的命令。
 */
function planWindowsUpdate(
  tool: AgentCliTool,
  install: PlanInstall,
  context: PlanContext,
): AgentCliUpdatePlan {
  const spec = TOOLS[tool];
  const bin = install.path;
  const copyable = manualCommand(tool, undefined);
  const anchored = (command: string): AgentCliUpdatePlan => ({ kind: "anchored", command });
  const unknown = () =>
    manual(
      serverText(
        spec.officialUpdate
          ? "agentCli.manual.windowsUnknown"
          : "agentCli.manual.windowsUnknownNpm",
        { path: bin },
      ),
      undefined,
      copyable,
    );
  if (context.bundled && tool !== "omp" && isInside(bin, context.bundled.prefix, "win32")) {
    const command = windowsNpmInstall(context.bundled, spec);
    if (command) return anchored(command);
  }
  if (CMD_UNSAFE.test(bin)) {
    return manual(
      serverText("agentCli.manual.windowsUnsafePath", { path: bin }),
      undefined,
      copyable,
    );
  }
  if (!safeWindowsPath(bin)) return unknown();
  const dir = path.win32.dirname(bin);
  const self = spec.officialUpdate ? `${cmdQuote(bin)} ${spec.officialUpdate}` : undefined;
  if (self && (tool === "omp" || install.source === "native")) return anchored(self);
  const pkg = spec.package;
  if (!pkg) return unknown();
  const target = install.target;
  const sibling = (...names: string[]) =>
    names.map((name) => path.win32.join(dir, name)).find((file) => context.isExecutable(file));
  const noManager = (manager: string, command: string) =>
    manual(serverText("agentCli.manual.noManager", { path: bin, manager }), undefined, command);

  if (WINDOWS_NPM_SOURCES.has(install.source)) {
    const pkgDir = path.win32.join(dir, "node_modules", ...pkg.split("/"));
    if (!target || !isInside(target, pkgDir, "win32")) return unknown();
    const npm = windowsNpmFor(dir, context);
    const command = npm && windowsNpmCommand(npm.node, npm.npmCli, dir, spec);
    return command
      ? anchored(command)
      : manual(
          serverText("agentCli.manual.windowsNoNpm", { path: bin }),
          undefined,
          `npm i -g${safeWindowsPath(dir) ? ` --prefix ${cmdQuote(dir)}` : ""} ${pkg}@latest${spec.npmArgs ?? ""}`,
        );
  }
  switch (install.source) {
    case "pnpm": {
      // pnpm 的垫片指向 <PNPM_HOME>\global\…\node_modules：同目录的 pnpm 管的就是这个全局目录
      if (!target || !isInside(target, dir, "win32")) return unknown();
      const pnpm = sibling("pnpm.exe", "pnpm.cmd");
      return pnpm
        ? anchored(`${cmdQuote(pnpm)} add -g ${pkg}@latest`)
        : noManager("pnpm", `pnpm add -g ${pkg}@latest`);
    }
    case "bun": {
      const bun = sibling("bun.exe");
      return bun
        ? anchored(`${cmdQuote(bun)} add -g ${pkg}@latest`)
        : noManager("bun", `bun add -g ${pkg}@latest`);
    }
    case "volta": {
      // 垫片在 <VOLTA_HOME>\bin，volta.exe 本身多半在 Program Files\Volta（安装包把它放进 PATH）
      const voltaBin = /\/volta\/bin$/.test(lower(dir));
      const volta = voltaBin ? (sibling("volta.exe") ?? context.which?.("volta.exe")) : undefined;
      return volta && safeWindowsPath(volta)
        ? anchored(`${cmdQuote(volta)} install ${pkg}`)
        : noManager("volta", `volta install ${pkg}`);
    }
    default:
      return unknown();
  }
}

/**
 * 升级命令锚定到 `install` 那一处（cc-switch 的 anchored_command_from_paths）：
 * ① 官方安装器装的（Claude、grok 原生、Codex 独立安装）→ 用那一处自己的升级方式；
 * ② Homebrew formula / cask → 同目录的 brew upgrade；
 * ③ 优先自升级的工具 → `<绝对路径> update || <锚定的包管理器命令>`；
 * ④ 其余 → 锚定到那一处的包管理器（nvm 等用同目录 npm，自定义前缀的 npm 全局用 --prefix）；
 * 认不出来源、或找不到同目录的包管理器 → 不执行，提示用原来的方式升级。
 * Windows 见 planWindowsUpdate。
 */
export function planUpdate(
  tool: AgentCliTool,
  install: PlanInstall,
  context: PlanContext,
): AgentCliUpdatePlan {
  if (context.platform === "win32") return planWindowsUpdate(tool, install, context);
  if (install.source === "app") return manual(serverText("agentCli.manual.app"));
  const spec = TOOLS[tool];
  const bin = install.path;
  const real = install.realPath;
  const unknown = () =>
    manual(
      serverText("agentCli.manual.unknownSource", { path: bin }),
      undefined,
      // 认不出来源：只建议它自带的升级命令，不猜包管理器
      TOOLS[tool].officialUpdate && safePath(bin) ? manualCommand(tool, bin) : undefined,
    );
  if (!safePath(bin) || !safePath(real)) return unknown();
  const r = lower(real);
  const official = spec.officialUpdate ? `${shellQuote(bin)} ${spec.officialUpdate}` : undefined;

  if (
    (tool === "claude" ||
      tool === "grok" ||
      tool === "qoder" ||
      tool === "qodercn" ||
      tool === "kimi") &&
    install.source === "native" &&
    official
  ) {
    return { kind: "anchored", command: official };
  }
  if (tool === "codex") {
    const index = r.indexOf("/packages/standalone/");
    if (index > 0) {
      const home = real.slice(0, index);
      return {
        kind: "anchored",
        command: `CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR=${shellQuote(path.posix.dirname(bin))} CODEX_HOME=${shellQuote(home)} ${installerCommand("codex")}`,
      };
    }
  }
  if (r.startsWith("/nix/store/")) return manual(serverText("agentCli.manual.nix"));

  const cask = brewToken(real, "Caskroom");
  const formula = cask ? undefined : brewToken(real, "Cellar");
  if (cask || formula) {
    const brew = path.posix.join(path.posix.dirname(bin), "brew");
    if (!context.isExecutable(brew)) {
      return manual(
        serverText("agentCli.manual.noManager", { path: bin, manager: "brew" }),
        undefined,
        cask ? `brew upgrade --cask ${cask}` : `brew upgrade ${formula}`,
      );
    }
    return {
      kind: "anchored",
      command: cask
        ? `${shellQuote(brew)} upgrade --cask ${cask}`
        : `${shellQuote(brew)} upgrade ${formula}`,
    };
  }

  const fallback = packageCommand(tool, bin, real, install.source, context);
  if (spec.prefersOfficial && official) {
    // npm 装的 Claude / OpenCode 自升级时内部再调 npm：放行这个包的 postinstall 和平台依赖
    const scripts =
      (tool === "claude" || (tool === "opencode" && !r.includes("/.bun/"))) &&
      r.includes(`/node_modules/${spec.package}/`)
        ? `npm_config_allow_scripts=${spec.package} npm_config_ignore_scripts=false npm_config_include=optional `
        : "";
    const update = `${scripts}${official}`;
    // omp、agy、Hermes、Kiro CLI：自带的 update 失败就重跑官方脚本（cc-switch 的 `omp update || <installer>`）
    const chained = scriptOnly(tool)
      ? installerCommand(tool)
      : fallback && "command" in fallback
        ? fallback.command
        : undefined;
    return { kind: "anchored", command: chained ? `${update} || ${chained}` : update };
  }
  if (fallback && "command" in fallback) return { kind: "anchored", command: fallback.command };
  if (fallback && "missing" in fallback) {
    return manual(
      serverText("agentCli.manual.noManager", { path: bin, manager: fallback.missing }),
      undefined,
      manualCommand(tool, bin),
    );
  }
  return unknown();
}

export type InstallContext = {
  platform: NodeJS.Platform;
  isExecutable: (file: string) => boolean;
  /** 登录 shell PATH 里的 npm（绝对路径）；系统里没有 npm 时是桌面端自带的那个 */
  npm?: string | undefined;
  bundled?: BundledNpm | undefined;
};

/**
 * 没装的工具怎么装（cc-switch 的 posix_install_command_for）：
 * - claude、opencode、grok、Qoder（两个版本）、Kimi Code、MiniMax Code：先跑官方安装脚本，失败再用 `||` 退回 npm；没有 npm 就只跑脚本；
 * - omp：只跑官方脚本（它有 bun 时用 bun 装，没有就下载校验预编译程序），不要求本机先有 bun；
 * - agy、Hermes、Kiro CLI：不在 npm 上，只跑官方脚本；
 * - codex、copilot、openclaw、gemini、dsh、Qwen Code、CodeBuddy Code：npm。
 * npm 用登录 shell PATH 里实际的那个（绝对路径），同目录有 node 时把这个目录放到 PATH 最前。
 * 系统里没有 npm、用的是桌面端自带的 npm 时，加 --prefix 装进 <userData>/agent-clis。
 * Windows：只有桌面端（自带 npm）能一键装 npm 上的工具，装进 agent-clis；omp、agy、Hermes、Kiro CLI 仍要手动。
 */
export function planInstall(tool: AgentCliTool, context: InstallContext): AgentCliUpdatePlan {
  const spec = TOOLS[tool];
  if (context.platform === "win32") {
    const command =
      context.bundled && tool !== "omp" ? windowsNpmInstall(context.bundled, spec) : undefined;
    // 还没装：说「安装」，不说「升级」
    return command
      ? { kind: "anchored", command }
      : manual(serverText("agentCli.manual.windowsInstall"));
  }
  let npm: string | undefined;
  if (spec.package && context.npm && safePath(context.npm)) {
    const dir = path.posix.dirname(context.npm);
    const pathPrefix = context.isExecutable(path.posix.join(dir, "node"))
      ? `PATH=${shellQuote(dir)}:"$PATH" `
      : "";
    const prefix =
      context.bundled && context.npm === context.bundled.npm && safePath(context.bundled.prefix)
        ? ` --prefix ${shellQuote(context.bundled.prefix)}`
        : "";
    npm = `${pathPrefix}${shellQuote(context.npm)} i -g${prefix} ${spec.package}@latest${spec.npmArgs ?? ""}`;
  }
  if (scriptOnly(tool)) {
    return { kind: "anchored", command: installerCommand(tool) };
  }
  if (scriptThenNpm(tool)) {
    const script = installerCommand(tool);
    return { kind: "anchored", command: npm ? `${script} || ${npm}` : script };
  }
  if (!npm) return manual(serverText("agentCli.manual.noNode"));
  return { kind: "anchored", command: npm };
}

/** 多处安装是否算冲突：版本不同，或者有的能跑有的跑不起来；同版本装两份都能跑不打扰 */
export function isConflicting(installs: Pick<AgentCliInstallation, "version" | "runnable">[]) {
  if (installs.length < 2) return false;
  const versions = new Set(installs.map((install) => install.version));
  const runnable = installs.some((install) => install.runnable);
  const broken = installs.some((install) => !install.runnable);
  return versions.size > 1 || (runnable && broken);
}

/** 从 `/usr/bin/env` 的输出里取 PATH（值必须以 / 开头，跳过 rc 打印的杂讯） */
export function pathFromEnvOutput(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("PATH=") && line.slice(5).startsWith("/")) return line.slice(5);
  }
  return undefined;
}

/** 环境变量里的 PATH（Windows 上不分大小写，常写作 Path） */
function envPath(env: NodeJS.ProcessEnv): string | undefined {
  const key = Object.keys(env).find((item) => item.toLowerCase() === "path");
  return key ? env[key] : undefined;
}

/** 合并两段 PATH：primary 在前，extra 里没出现过的按序追加，丢掉空段和相对路径 */
export function mergePath(primary: string, extra: string, delimiter = ":"): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const segment of [...primary.split(delimiter), ...extra.split(delimiter)]) {
    if (!segment || seen.has(segment)) continue;
    if (delimiter === ":" && !segment.startsWith("/")) continue;
    seen.add(segment);
    merged.push(segment);
  }
  return merged.join(delimiter);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** 一段输出里最后一行有内容的文字（去掉颜色，截到 200 字） */
export function lastLine(text: string): string | undefined {
  const lines = text
    .replace(ANSI, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.at(-1);
  return line === undefined
    ? undefined
    : line.length > PROGRESS_MAX
      ? `${line.slice(0, PROGRESS_MAX - 1)}…`
      : line;
}

/** 完整输出：去掉颜色和回车覆盖的半行、去掉空行 */
function cleanOutput(text: string): string {
  return text
    .replace(ANSI, "")
    .split(/\r\n|\n/)
    .map((line) => (line.split("\r").at(-1) ?? "").trimEnd())
    .filter((line) => line.trim())
    .join("\n");
}

function tailLines(text: string, count: number): string {
  return text
    .replace(ANSI, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .slice(-count)
    .join("\n");
}

/** 确定性错误：重试也一样（权限、包不存在、版本冲突、目录被占），直接报失败 */
const PERMANENT_ERROR =
  /\b(?:EACCES|EPERM|E40[0-9]|ETARGET|ERESOLVE|EEXIST|ENOTEMPTY|EBADENGINE|ENOSPC|EINTEGRITY)\b|\bnot found:/;
/** 网络错误：断网、DNS、超时、连接被重置（npm 的 code、Node 的 errno、curl 的退出码） */
const NETWORK_ERROR =
  /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|ERR_SOCKET_TIMEOUT|UND_ERR_[A-Z_]+)\b|socket hang up|network (?:request|timeout|error)|curl: \((?:5|6|7|18|28|35|52|56)\)|Could not resolve host/i;
/**
 * Windows 上文件被占用：正在运行的程序（Agent 或终端里开着的 claude.exe、codex.exe 等）不能被覆盖、
 * 所在目录也挪不走，npm 报 EBUSY，或者 EPERM（operation not permitted, rename / unlink / rmdir）
 */
const WINDOWS_FILE_BUSY =
  /\bEBUSY\b|resource busy or locked|\bEPERM\b[^\n]*\b(?:rename|unlink|rmdir)\b/i;

/** 命令出错退出的原因：Windows 上文件被占用时说清楚怎么办，其余报退出码 */
export function exitFailure(
  output: string,
  code: number | null,
  platform: NodeJS.Platform,
  tool: AgentCliTool,
): ServerText {
  return platform === "win32" && WINDOWS_FILE_BUSY.test(output.replace(ANSI, ""))
    ? serverText("error.agentCli.windowsBusy", { tool: TOOLS[tool].name })
    : serverText("error.agentCli.exitCode", { code: String(code) });
}

/**
 * 这次失败值不值得自动重试：卡住被停、或者输出里是网络错误才重试；
 * 权限、找不到包、版本冲突这类确定性错误不重试（同一段输出两种都有时按确定性算）。
 */
export function retryableFailure(output: string, stalled: boolean): boolean {
  const text = output.replace(ANSI, "");
  if (PERMANENT_ERROR.test(text)) return false;
  return stalled || NETWORK_ERROR.test(text);
}

/**
 * npm 的缓存目录：环境变量 npm_config_cache（不分大小写）→ ~/.npmrc 里的 cache= → 平台默认
 * （Windows %LocalAppData%\npm-cache，其余 ~/.npm）。下载中的包先流进它的 _cacache/tmp。
 */
export function npmCacheDir(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  readFile: (file: string) => string | undefined = (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const expand = (value: string) =>
    value === "~" || value.startsWith("~/") ? p.join(home, value.slice(1)) : value;
  const fromEnv = Object.entries(env).find(
    ([key]) => key.toLowerCase() === "npm_config_cache",
  )?.[1];
  if (fromEnv?.trim()) return expand(fromEnv.trim());
  const rc = readFile(p.join(home, ".npmrc"));
  const line = rc
    ?.split(/\r?\n/)
    .map((item) => /^\s*cache\s*=\s*(.+?)\s*$/.exec(item)?.[1])
    .filter(Boolean)
    .at(-1);
  if (line) return expand(line.replace(/^["']|["']$/g, ""));
  if (platform === "win32") {
    const local = Object.entries(env).find(([key]) => key.toLowerCase() === "localappdata")?.[1];
    return p.join(local || p.join(home, "AppData", "Local"), "npm-cache");
  }
  return p.join(home, ".npm");
}

/**
 * npm 正在下载的痕迹：_cacache/tmp 里每个文件的名字和大小。大包（比如 Copilot 的原生程序）
 * 下载的十几秒到几分钟里 npm 一行输出都没有，只有这里的临时文件在变大；指纹变了就算有进展。
 */
export function npmDownloadFingerprint(cacheDir: string): string {
  const dir = path.join(cacheDir, "_cacache", "tmp");
  return listDir(dir)
    .sort()
    .map((name) => {
      try {
        return `${name}:${statSync(path.join(dir, name)).size}`;
      } catch {
        return name;
      }
    })
    .join("|");
}

/** pnpm 跑 Server 时塞进环境的 npm_config_*：npm 不认识，每次都打一串 Unknown env config 警告 */
const PNPM_ONLY_NPM_CONFIG = new Set([
  "npm_config_npm_globalconfig",
  "npm_config_verify_deps_before_run",
  "npm_config__jsr_registry",
]);

/* ---------------- 有副作用的部分：探测、查最新版、执行 ---------------- */

export type ProbeResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 超时被结束、或者没能启动：只说明这次没探到，不能证明装坏了 */
  failedToRun?: string;
};

export type RunProbe = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<ProbeResult>;

export type UpgradeChild = {
  onOutput(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null, error?: Error) => void): void;
  kill(): void;
};

export type SpawnUpgrade = (command: string, env: NodeJS.ProcessEnv) => UpgradeChild;

/** 跑一个命令拿输出：独立进程组（交互式 rc 不能抢终端），stdin 关掉，超时连同子进程一起结束 */
export const defaultRunProbe: RunProbe = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, stdout, stderr, failedToRun: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish({ code: null, stdout, stderr, failedToRun: "timeout" });
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 64_000) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({ code: null, stdout, stderr, failedToRun: error.code ?? error.message }),
    );
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });

function killGroup(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM") {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      // cmd.exe 下面还有 node / npm：连同子进程树一起结束
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).on("error", () => process.kill(pid, signal));
    } else process.kill(-pid, signal);
  } catch {
    /* 已经退出 */
  }
}

/** 在 /bin/sh 里跑升级命令；独立进程组，结束时连同 npm 等子进程一起结束 */
export const defaultSpawnUpgrade: SpawnUpgrade = (command, env) => {
  // 在临时目录里跑：安装脚本出意外也不会在 Server 的工作目录里留下文件
  const child =
    process.platform === "win32"
      ? // Windows 只跑 windowsNpmInstall、planWindowsUpdate 拼好的单条命令：路径都已加引号、是绝对路径、
        // 没有 cmd 会改写的字符（safeWindowsPath），其余只有白名单里的包名和固定参数。/s 去掉外层引号后原样执行
        spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
          env,
          cwd: tmpdir(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments: true,
        })
      : spawn("/bin/sh", ["-c", command], {
          env,
          cwd: tmpdir(),
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
          windowsHide: true,
        });
  const outputs: Array<(chunk: string) => void> = [];
  const exits: Array<(code: number | null, error?: Error) => void> = [];
  let exited = false;
  const exit = (code: number | null, error?: Error) => {
    if (exited) return;
    exited = true;
    for (const listener of exits) listener(code, error);
  };
  const emit = (chunk: string) => outputs.forEach((listener) => listener(chunk));
  child.stdout.setEncoding("utf8").on("data", emit);
  child.stderr.setEncoding("utf8").on("data", emit);
  child.on("error", (error) => exit(null, error));
  child.on("close", (code) => exit(code));
  return {
    onOutput: (listener) => void outputs.push(listener),
    onExit: (listener) => void exits.push(listener),
    kill: () => {
      killGroup(child.pid);
      setTimeout(() => killGroup(child.pid, "SIGKILL"), 5_000).unref();
    },
  };
};

const defaultFetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    headers: { accept: "application/json" },
  });
  if (!response.ok) return undefined;
  return response.json();
};

function defaultIsExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultRealpath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readTextFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export type AgentCliManagerOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** 登录 shell 的 PATH；默认跑 `$SHELL -lic /usr/bin/env` 取 */
  loginPath?: () => Promise<string | undefined>;
  /** 除登录 PATH 外兜底扫描的目录；默认 nvm、volta、bun、Homebrew 等常见位置 */
  extraDirs?: string[];
  runProbe?: RunProbe;
  fetchJson?: (url: string) => Promise<unknown>;
  spawnUpgrade?: SpawnUpgrade;
  isExecutable?: (file: string) => boolean;
  realpath?: (file: string) => string;
  /** 读小文件（nvm 的 alias/default 等）；读不到返回 undefined */
  readFile?: (file: string) => string | undefined;
  now?: () => number;
  upgradeTimeoutMs?: number;
  /** 连续多久没有输出（也没有下载进展）算卡住；默认 3 分钟 */
  stallMs?: number;
  /** 下载进展的指纹：变了就算有进展、卡住重新计时；默认看 npm 缓存 _cacache/tmp 里的临时文件 */
  downloadActivity?: () => string;
  /** 多久看一次下载进展；默认 10 秒 */
  activityPollMs?: number;
  /** 卡住或网络错误时最多跑几次（含第一次）；默认 3 */
  maxAttempts?: number;
  /** 自动重试前等多久；默认 5 秒（等上一次的进程组退干净） */
  retryDelayMs?: number;
  /**
   * 底栏「网络代理」的环境变量改动（和本机 Agent 用同一份）：安装、升级、探测版本时套在子进程环境上。
   * 不给就只用 env 里原有的代理变量；也可以之后用 useProxyEnv 接上
   */
  proxyEnv?: () => ProxyEnvPatch | undefined;
  /** 同时最多跑几个；默认 MAX_CONCURRENT */
  maxConcurrent?: number;
  /** 同时最多跑几个探测（`--version` 等）；默认 PROBE_CONCURRENCY */
  probeConcurrency?: number;
  /** 桌面端自带的 node；默认读 SUPERHIVE_BUNDLED_NODE */
  bundledNode?: string | undefined;
  /** 用自带 npm 安装时的全局前缀；默认读 SUPERHIVE_AGENT_CLIS_DIR */
  agentClisDir?: string | undefined;
  /** 内置 Bee 的状态；不给时列表里不出现 Bee（沙箱预览、没有本机 Agent 时） */
  builtinBee?: () => Promise<BuiltinBeeStatus>;
};

type Detected = {
  installations: AgentCliInstallation[];
  /** 命令行默认那处 */
  primary: AgentCliInstallation | undefined;
};

/**
 * 拉起 Agent 时实际用的那一处：登录 PATH 上排第一的（命令行默认那处）；登录 PATH 上没有（读不到登录 PATH、
 * 只装在兜底目录里）就是兜底目录里排第一的。找命令的 PATH（commandPath）按检测的顺序接起来，Bridge 找到的就是它，
 * 所以它跑不起来就算跑不起来，后面别处还有能跑的也不算
 */
function launchInstall(detected: Detected): AgentCliInstallation | undefined {
  return detected.primary ?? detected.installations[0];
}

export class AgentCliManager {
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runProbe: RunProbe;
  private readonly fetchJson: (url: string) => Promise<unknown>;
  private readonly spawnUpgrade: SpawnUpgrade;
  private readonly isExecutable: (file: string) => boolean;
  private readonly realpath: (file: string) => string;
  private readonly now: () => number;
  private readonly upgradeTimeoutMs: number;
  private readonly stallMs: number;
  private readonly maxConcurrent: number;
  /** 探测（`--version` 等）的并发名额，检测全部、单个重新检测、升级后核对版本共用 */
  private readonly probeSlots: Limiter;
  private readonly downloadActivity: () => string;
  private readonly activityPollMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private proxyEnv: (() => ProxyEnvPatch | undefined) | undefined;
  private proxyCache: { at: number; patch: ProxyEnvPatch | undefined } | undefined;
  /** 升级前命令行默认那处的入口：失败后看它还在不在（npm 停在半路会把 bin 软链弄没） */
  private readonly binBefore = new Map<string, string>();
  /** 已核对的一处直接 npm 全局升级；仅允许一次保留原包的 rename 冲突恢复。 */
  private readonly npmRecovery = new Map<
    string,
    { root: string; real: string; bin: string; packageName: string }
  >();
  /** Windows：探测时解析出的垫片目标（入口路径 → 真正运行的程序），算升级命令时确认是哪个包管理器装的 */
  private readonly windowsTargets = new Map<string, string>();
  private loginPathCache?: { at: number; value: Promise<string> };
  private detectCache?: { at: number; value: Promise<Record<AgentCliTool, Detected>> } | undefined;
  private readonly latestCache = new Map<string, { at: number; value: Promise<string | null> }>();
  private readonly jobs = new Map<string, AgentCliJob>();
  /** 还没结束的任务（核对命令中、排队、在跑、核对版本中），一个 CLI 最多一个 */
  private readonly active = new Map<AgentCliTool, AgentCliJob>();
  /** 已经启动了命令、占着并发名额的任务 */
  private readonly spawned = new Set<string>();
  /** 核对通过、等名额的任务（先来先跑） */
  private readonly queue: Array<() => void> = [];

  constructor(private readonly options: AgentCliManagerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.home = options.home ?? homedir();
    this.env = options.env ?? process.env;
    this.runProbe = options.runProbe ?? defaultRunProbe;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.spawnUpgrade = options.spawnUpgrade ?? defaultSpawnUpgrade;
    this.isExecutable = options.isExecutable ?? defaultIsExecutable;
    this.realpath = options.realpath ?? defaultRealpath;
    this.now = options.now ?? Date.now;
    this.upgradeTimeoutMs = options.upgradeTimeoutMs ?? UPGRADE_TIMEOUT_MS;
    this.stallMs = options.stallMs ?? STALL_MS;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT);
    this.probeSlots = limiter(options.probeConcurrency ?? PROBE_CONCURRENCY);
    this.downloadActivity =
      options.downloadActivity ??
      (() => npmDownloadFingerprint(npmCacheDir(this.env, this.home, this.platform)));
    this.activityPollMs = options.activityPollMs ?? ACTIVITY_POLL_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? MAX_ATTEMPTS);
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.proxyEnv = options.proxyEnv;
  }

  /** 接上底栏「网络代理」：之后的安装、升级、探测都按它设置代理变量 */
  useProxyEnv(proxyEnv: () => ProxyEnvPatch | undefined) {
    this.proxyEnv = proxyEnv;
    this.proxyCache = undefined;
  }

  /**
   * 子进程环境套上代理设置：手动 → 换成手填的地址；跟随系统 → 系统代理；不用代理 → 去掉代理变量。
   * 读系统代理要跑 scutil / reg：一次探测会起好几个子进程，1 秒内复用同一份
   */
  private withProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!this.proxyEnv) return env;
    const cached = this.proxyCache;
    if (cached && this.now() - cached.at < PROXY_CACHE_MS) return applyProxyEnv(env, cached.patch);
    let patch: ProxyEnvPatch | undefined;
    try {
      patch = this.proxyEnv();
    } catch {
      // 读不到设置就按原环境跑，不因为代理挡住升级
    }
    this.proxyCache = { at: this.now(), patch };
    return applyProxyEnv(env, patch);
  }

  /** 登录 shell 的 PATH 合并本进程的 PATH（登录 shell 在前） */
  loginPath(): Promise<string> {
    const cached = this.loginPathCache;
    if (cached && this.now() - cached.at < LOGIN_PATH_CACHE_MS) return cached.value;
    const win = this.platform === "win32";
    const own = (win ? envPath(this.env) : this.env.PATH) ?? "";
    // 桌面端的 agent-clis 和自带 Node 排在最后：用户自己装的 node、CLI 优先
    const tail = this.bundledDirs().join(win ? ";" : ":");
    const withTail = (value: string) => (tail ? mergePath(value, tail, win ? ";" : ":") : value);
    const value = (this.options.loginPath ?? (() => this.readLoginPath()))().then(
      (login) => withTail(win ? own : mergePath(login ?? "", own || "/usr/bin:/bin")),
      () => withTail(own),
    );
    this.loginPathCache = { at: this.now(), value };
    return value;
  }

  /**
   * 找 Agent CLI 用的 PATH：登录 shell 的 PATH（已含本进程的）后面接上兜底目录，去重，顺序和这里检测时一样
   * （先登录 PATH、再兜底目录）。本机 Agent 的接入检测、拉起、带进别人房间都用它：GUI 拉起、或者在装 CLI
   * 之前就起来的 Server 自己的 PATH 里没有 ~/.kimi-code/bin 这类目录，不用这份就会这里显示装了、接入时说没装。
   * Windows 上没有登录 shell，检测用的就是本进程的 PATH（桌面端启动 Server 时已加上 agent-clis 和自带 Node）：
   * 返回 undefined，调用方照原样用本进程的环境
   */
  async commandPath(): Promise<string | undefined> {
    if (this.platform === "win32") return undefined;
    return mergePath(await this.loginPath(), this.extraDirs().join(":"));
  }

  private bundledNodePath(): string | undefined {
    const node = this.options.bundledNode ?? this.env.SUPERHIVE_BUNDLED_NODE;
    return node && (this.platform === "win32" ? path.win32 : path.posix).isAbsolute(node)
      ? node
      : undefined;
  }

  private agentClisDir(): string | undefined {
    const dir = this.options.agentClisDir ?? this.env.SUPERHIVE_AGENT_CLIS_DIR;
    return dir && (this.platform === "win32" ? path.win32 : path.posix).isAbsolute(dir)
      ? dir
      : undefined;
  }

  /** 追加到 PATH 末尾的目录：agent-clis 的命令目录、自带 node 所在目录 */
  private bundledDirs(): string[] {
    const p = this.platform === "win32" ? path.win32 : path.posix;
    const prefix = this.agentClisDir();
    const node = this.bundledNodePath();
    return [
      ...(prefix ? [prefixBin(prefix, this.platform)] : []),
      ...(node ? [p.dirname(node)] : []),
    ];
  }

  /** 自带的 node、npm 都在、也知道往哪装，才算有自带 npm */
  private bundledNpm(): BundledNpm | undefined {
    const node = this.bundledNodePath();
    const prefix = this.agentClisDir();
    if (!node || !prefix || !this.isExecutable(node)) return undefined;
    const win = this.platform === "win32";
    const p = win ? path.win32 : path.posix;
    const dir = p.dirname(node);
    const npmCli = win
      ? p.join(dir, "node_modules", "npm", "bin", "npm-cli.js")
      : p.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    const npm = win ? p.join(dir, "npm.cmd") : p.join(dir, "npm");
    // Windows 上 X_OK 等同于文件存在
    if (!this.isExecutable(npmCli)) return undefined;
    return { node, npm, npmCli, prefix };
  }

  /**
   * 直接核对桌面端自己的安装，不能从来源是 npm、PATH 命中或路径前缀推断归属。
   * 允许用户数据目录上层的系统别名（如 /var），agent-clis 起到包目录、bin 和清单都不能被重定向。
   * 还要确认入口（Windows 是 .cmd 垫片）实际指向这个白名单包声明的命令。
   */
  private managedUninstall(tool: AgentCliTool): ManagedUninstall | undefined {
    const pkg = TOOLS[tool].package;
    if (!pkg || scriptOnly(tool)) return undefined;
    const bundled = this.bundledNpm();
    if (!bundled) return undefined;
    const { prefix, node, npmCli } = bundled;
    const win = this.platform === "win32";
    const p = win ? path.win32 : path.posix;
    const safe = win ? safeWindowsPath : safePath;
    if (p.basename(prefix) !== "agent-clis" || ![prefix, node, npmCli].every(safe))
      return undefined;
    const bin = prefixBin(prefix, this.platform);
    const name = toolCommand(tool);
    const launcher = p.join(bin, win ? `${name}.cmd` : name);
    if (!this.isExecutable(launcher)) return undefined;
    const dir = p.join(prefix, win ? "" : "lib", "node_modules", pkg);
    const manifest = p.join(dir, "package.json");
    // 探测版本时允许 realpath 失败退回原路径；涉及删除一定要能解析真实路径。
    const real = this.options.realpath ?? realpathSync;
    const read = this.options.readFile ?? readTextFile;
    try {
      const root = p.join(real(p.dirname(prefix)), "agent-clis");
      const same = (a: string, b: string) => p.relative(a, b) === "";
      const direct = (file: string) => same(real(file), p.join(root, p.relative(prefix, file)));
      if (![prefix, bin, dir, manifest].every(direct) || (win && !direct(launcher)))
        return undefined;
      const data = JSON.parse(read(manifest) ?? "") as {
        name?: unknown;
        bin?: string | Record<string, string>;
      };
      if (data.name !== pkg) return undefined;
      const entry = typeof data.bin === "string" ? data.bin : data.bin?.[name];
      if (!entry || typeof entry !== "string") return undefined;
      const target = p.resolve(dir, entry);
      if (
        !isInside(target, dir, this.platform) ||
        !isInside(real(target), real(dir), this.platform)
      )
        return undefined;
      if (win) {
        const resolved = resolveCommand(launcher, {
          platform: "win32",
          env: {},
          nodePath: node,
          isFile: this.isExecutable,
          readFile: (file) => read(file) ?? "",
        });
        if (!same(resolved.args[0] ?? resolved.command, target)) return undefined;
      } else if (!same(real(launcher), real(target))) return undefined;
    } catch {
      return undefined;
    }
    const quote = win ? cmdQuote : shellQuote;
    const command = `${quote(node)} ${quote(npmCli)} uninstall -g --prefix ${quote(prefix)} --ignore-scripts --offline --no-audit ${pkg}`;
    return {
      plan: { path: launcher, command },
      files: [dir, launcher, ...(win ? [p.join(bin, name), p.join(bin, `${name}.ps1`)] : [])],
    };
  }

  private readLoginPath(): Promise<string | undefined> {
    return slowOps.track("agentClis.loginShell", {}, () => this.probeLoginPath());
  }

  private async probeLoginPath(): Promise<string | undefined> {
    if (this.platform === "win32") return undefined;
    const configured = this.env.SHELL;
    const shell =
      configured &&
      path.isAbsolute(configured) &&
      KNOWN_SHELLS.has(path.basename(configured)) &&
      this.isExecutable(configured)
        ? configured
        : "/bin/sh";
    const name = path.basename(shell);
    // -i 才会读 .zshrc / .bashrc（nvm 多半在那里初始化）；sh、dash 只认 -l
    const flags = name === "sh" || name === "dash" ? ["-l", "-c"] : ["-l", "-i", "-c"];
    const result = await this.runProbe(shell, [...flags, "/usr/bin/env"], {
      env: this.env,
      timeoutMs: LOGIN_SHELL_TIMEOUT_MS,
    });
    return pathFromEnvOutput(result.stdout);
  }

  /**
   * 兜底扫描的目录：GUI 拉起的 Server 看不到登录 PATH 时，常见的安装位置也要找得到。
   * commandPath 按这个顺序接在登录 PATH 后面，检测也按这个顺序找：排在前面的就是拉起时用的那个
   */
  private extraDirs(): string[] {
    if (this.options.extraDirs) return this.options.extraDirs;
    const home = this.home;
    const nvmDir =
      this.env.NVM_DIR && path.isAbsolute(this.env.NVM_DIR)
        ? this.env.NVM_DIR
        : path.join(home, ".nvm");
    return [
      ...nvmBinDirs(nvmDir, listDir, this.options.readFile ?? readTextFile),
      path.join(home, ".volta", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".local", "bin"),
      // grok 官方脚本的目录（脚本改的是 shell 配置里的 PATH，GUI 拉起的 Server 看不到）
      path.join(home, ".grok", "bin"),
      // Kimi Code 官方脚本的目录（同上）
      path.join(home, ".kimi-code", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, "Library", "pnpm"),
      path.join(home, ".local", "share", "pnpm"),
      path.join(home, ".local", "share", "mise", "shims"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...(this.platform === "darwin"
        ? MAC_APP_CLIS.filter((file) => this.isExecutable(file)).map((file) =>
            path.posix.dirname(file),
          )
        : []),
    ];
  }

  /** 跑一次探测，占一个探测名额（登录 shell 那一次不占：它只有一个，别的都在等它） */
  private probe(...args: Parameters<RunProbe>): Promise<ProbeResult> {
    return this.probeSlots(() => this.runProbe(...args));
  }

  /**
   * 跑 `--version` 时的 PATH：probePath 是 Agent 拉起时找命令的那份（非 Windows 是登录 PATH 再接兜底目录，
   * 和 commandPath 一样），这里能跑，拉起时就能跑。只给登录 PATH 的话，读不到登录 PATH（GUI 拉起、超时）时
   * 兜底目录里的 npm 全局 CLI（`#!/usr/bin/env node`）找不到同在兜底目录里的 node，会被误判成跑不起来
   */
  private async probeInstall(
    tool: AgentCliTool,
    file: string,
    real: string,
    probePath: string,
    pathDefault: boolean,
  ): Promise<AgentCliInstallation> {
    const dir = path.dirname(file);
    const delimiter = this.platform === "win32" ? ";" : ":";
    // 同目录放到 PATH 最前：nvm 装的 CLI 是 `#!/usr/bin/env node` 脚本，要用同一处的 node
    const env = this.withProxy({
      ...withPath(this.env, `${dir}${delimiter}${probePath}`, this.platform),
      NO_COLOR: "1",
    });
    let command = file;
    let args = ["--version"];
    let source = inferSource(file, real, this.platform);
    if (this.platform === "win32") {
      // 自带 Node、agent-clis 目录也可能是构造时传进来的（不一定在 env 里）
      const agentClisDir = this.agentClisDir();
      source = inferWindowsSource(file, real, file, agentClisDir);
      try {
        const bundledNode = this.bundledNodePath();
        const resolved = resolveCommand(file, {
          env,
          ...(bundledNode ? { bundledNode } : {}),
          ...(agentClisDir ? { agentClisDir } : {}),
        });
        command = resolved.command;
        args = [...resolved.args, "--version"];
        const target = resolved.args[0] ?? command;
        this.windowsTargets.set(file, target);
        source = inferWindowsSource(file, real, target, agentClisDir);
      } catch (error) {
        this.windowsTargets.delete(file);
        return {
          path: file,
          realPath: real,
          version: null,
          runnable: false,
          error: String(error),
          source,
          pathDefault,
        };
      }
    }
    let result = await this.probe(command, args, { env, timeoutMs: PROBE_TIMEOUT_MS });
    // Hermes 的 ACP 是单独的依赖，只有 hermes --version 成功还不够。
    let check = "--version";
    if (tool === "hermes" && result.code === 0 && !result.failedToRun) {
      const acp = await this.probe(command, [...args.slice(0, -1), "acp", "--check"], {
        env,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (acp.code !== 0 || acp.failedToRun) {
        result = acp;
        check = "hermes acp --check";
      }
    }
    const output = `${result.stdout}\n${result.stderr}`;
    const runnable = result.code === 0 && !result.failedToRun;
    const version = runnable ? (VERSION_RE.exec(output)?.[0] ?? null) : null;
    const error = runnable
      ? undefined
      : result.failedToRun === "timeout"
        ? `${check} timed out (${PROBE_TIMEOUT_MS / 1000}s)`
        : tailLines(output, PROBE_ERROR_LINES) ||
          (result.failedToRun ?? `exit code ${String(result.code)}`);
    return {
      path: file,
      realPath: real,
      version,
      runnable,
      ...(error ? { error } : {}),
      source,
      pathDefault,
    };
  }

  private detectTool(tool: AgentCliTool, loginPath: string): Promise<Detected> {
    return slowOps.track(`agentClis.detect ${tool}`, {}, () => this.findInstalls(tool, loginPath));
  }

  private async findInstalls(tool: AgentCliTool, loginPath: string): Promise<Detected> {
    if (this.platform === "win32") {
      const found = findWindowsCommand(
        toolCommand(tool),
        withPath(this.env, loginPath, "win32"),
        this.isExecutable,
      );
      if (!found) return { installations: [], primary: undefined };
      const install = await this.probeInstall(tool, found, this.realpath(found), loginPath, true);
      return { installations: [install], primary: install };
    }
    const pathDirs = loginPath.split(":").filter((dir) => dir.startsWith("/"));
    const onPath = new Set(pathDirs);
    const seen = new Set<string>();
    const candidates: Array<{ file: string; real: string; pathDefault: boolean }> = [];
    let defaultTaken = false;
    const extraDirs = this.extraDirs();
    // 和 commandPath 同一份：Agent 拉起时就按它找命令、找 node
    const probePath = mergePath(loginPath, extraDirs.join(":"));
    for (const dir of [...pathDirs, ...extraDirs]) {
      const file = path.posix.join(dir, toolCommand(tool));
      if (!this.isExecutable(file)) continue;
      const real = this.realpath(file);
      const isDefault = !defaultTaken && onPath.has(dir);
      if (isDefault) defaultTaken = true;
      if (seen.has(real)) continue;
      seen.add(real);
      candidates.push({ file, real, pathDefault: isDefault });
    }
    const installations = await Promise.all(
      candidates.map((candidate) =>
        this.probeInstall(tool, candidate.file, candidate.real, probePath, candidate.pathDefault),
      ),
    );
    return { installations, primary: installations.find((install) => install.pathDefault) };
  }

  private detectAll(refresh: boolean): Promise<Record<AgentCliTool, Detected>> {
    const cached = this.detectCache;
    if (!refresh && cached && this.now() - cached.at < DETECT_CACHE_MS) return cached.value;
    const value = this.loginPath().then(async (loginPath) => {
      const entries = await Promise.all(
        AGENT_CLI_TOOLS.map(
          async (tool) => [tool, await this.detectTool(tool, loginPath)] as const,
        ),
      );
      return Object.fromEntries(entries) as Record<AgentCliTool, Detected>;
    });
    this.detectCache = { at: this.now(), value };
    value.catch(() => {
      if (this.detectCache?.value === value) this.detectCache = undefined;
    });
    return value;
  }

  /** npm 上的最新版（dist-tags 的 latest）；查不到、不在 npm 上为 null */
  latest(tool: AgentCliTool, refresh = false): Promise<string | null> {
    const pkg = TOOLS[tool].package;
    if (!pkg) return Promise.resolve(null);
    const cached = this.latestCache.get(pkg);
    if (!refresh && cached && this.now() - cached.at < LATEST_CACHE_MS) return cached.value;
    const url = `https://registry.npmjs.org/-/package/${pkg.replace("/", "%2f")}/dist-tags`;
    const value = this.fetchJson(url).then(
      (json) => {
        const latest = (json as { latest?: unknown } | undefined)?.latest;
        return typeof latest === "string" && parseVersion(latest) ? latest : null;
      },
      () => null,
    );
    this.latestCache.set(pkg, { at: this.now(), value });
    return value;
  }

  /** 升级会用到的 node：只看由 node 运行的 npm 包（原生安装、Homebrew 管的、bun 装的都不看） */
  private nodeFor(
    tool: AgentCliTool,
    install: AgentCliInstallation,
    loginPath: string,
  ): string | undefined {
    if (this.platform === "win32") return this.windowsNodeFor(tool, install, loginPath);
    const real = lower(install.realPath);
    if (!real.includes("/node_modules/") || install.source === "bun") return undefined;
    if (brewToken(install.realPath, "Cellar") || brewToken(install.realPath, "Caskroom")) {
      return undefined;
    }
    const sibling = path.join(path.dirname(install.path), "node");
    return this.isExecutable(sibling) ? sibling : this.findOnPath("node", loginPath);
  }

  /**
   * Windows：和 planWindowsUpdate 用的是同一个 node.exe（agent-clis 里的用自带的，npm 全局的用 windowsNpmFor）；
   * omp 用它自己的 update、由 bun 跑，不看 Node
   */
  private windowsNodeFor(
    tool: AgentCliTool,
    install: AgentCliInstallation,
    loginPath: string,
  ): string | undefined {
    if (tool === "omp") return undefined;
    const context = this.planContext(loginPath);
    if (context.bundled && isInside(install.path, context.bundled.prefix, "win32")) {
      return context.bundled.node;
    }
    if (!WINDOWS_NPM_SOURCES.has(install.source)) return undefined;
    return windowsNpmFor(path.win32.dirname(install.path), context)?.node;
  }

  private async nodeVersion(node: string | undefined, loginPath: string) {
    if (!node) return undefined;
    const result = await this.probe(node, ["--version"], {
      env: this.withProxy(withPath(this.env, loginPath, this.platform)),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (result.code !== 0) return undefined;
    return VERSION_RE.exec(result.stdout)?.[0];
  }

  /** 新版的 engines.node 本机不满足时返回差距；认不出、查不到一律放行 */
  private async nodeGap(
    tool: AgentCliTool,
    node: string | undefined,
    latest: string,
    loginPath: string,
  ): Promise<{ required: string; current: string } | undefined> {
    const current = await this.nodeVersion(node, loginPath);
    if (!current) return undefined;
    const pkg = TOOLS[tool].package;
    if (!pkg) return undefined;
    const json = await this.fetchJson(
      `https://registry.npmjs.org/${pkg.replace("/", "%2f")}/${encodeURIComponent(latest)}`,
    ).catch(() => undefined);
    const required = (json as { engines?: { node?: unknown } } | undefined)?.engines?.node;
    if (typeof required !== "string" || !required.trim()) return undefined;
    return nodeRangeSatisfied(required.trim(), current) === false
      ? { required: required.trim(), current }
      : undefined;
  }

  private findOnPath(name: string, loginPath: string): string | undefined {
    for (const dir of loginPath.split(":")) {
      if (!dir.startsWith("/")) continue;
      const file = path.join(dir, name);
      if (this.isExecutable(file)) return file;
    }
    return undefined;
  }

  /**
   * 全局安装会把命令放进哪个目录：先跑官方脚本的看脚本默认目录（omp 的 PI_INSTALL_DIR 可改），
   * npm 用 `npm prefix -g`/bin。Windows 上一律用自带 npm 装进 agent-clis（planInstall），
   * Claude Code、OpenCode 也不跑官方脚本
   */
  private async globalBin(tool: AgentCliTool, context: InstallContext, loginPath: string) {
    if (this.platform === "win32") {
      return context.bundled ? prefixBin(context.bundled.prefix, this.platform) : undefined;
    }
    if (scriptOnly(tool) || scriptThenNpm(tool)) {
      const custom = tool === "omp" ? this.env.PI_INSTALL_DIR : undefined;
      return custom && path.isAbsolute(custom)
        ? custom
        : path.join(this.home, OFFICIAL_INSTALLERS[tool].binDir);
    }
    if (context.bundled && context.npm === context.bundled.npm) {
      return prefixBin(context.bundled.prefix, this.platform);
    }
    if (!context.npm) return undefined;
    const result = await this.probe(context.npm, ["prefix", "-g"], {
      env: this.withProxy({ ...this.env, PATH: `${path.dirname(context.npm)}:${loginPath}` }),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (result.code !== 0) return undefined;
    const prefix = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("/"))
      .at(-1);
    return prefix ? path.join(prefix, "bin") : undefined;
  }

  private installContext(loginPath: string): InstallContext {
    const bundled = this.bundledNpm();
    return {
      platform: this.platform,
      isExecutable: this.isExecutable,
      npm: this.platform === "win32" ? undefined : this.findOnPath("npm", loginPath),
      bundled,
    };
  }

  private async installInfo(
    tool: AgentCliTool,
    base: AgentCliInfo,
    loginPath: string,
    refresh: boolean,
  ): Promise<AgentCliInfo> {
    const context = this.installContext(loginPath);
    const plan = planInstall(tool, context);
    if (plan.kind !== "anchored") return { ...base, plan };
    const latest = await this.latest(tool, refresh);
    // 先跑官方脚本的装的是原生程序，不看 Node；npm 装的用 npm 同目录的 node，没有就用 PATH 里的
    const node =
      this.platform === "win32"
        ? context.bundled?.node
        : SCRIPT_FIRST_INSTALL.has(tool) || !context.npm
          ? undefined
          : this.isExecutable(path.join(path.dirname(context.npm), "node"))
            ? path.join(path.dirname(context.npm), "node")
            : this.findOnPath("node", loginPath);
    const [nodeGap, bin] = await Promise.all([
      latest ? this.nodeGap(tool, node, latest, loginPath) : undefined,
      this.globalBin(tool, context, loginPath),
    ]);
    return {
      ...base,
      latest,
      plan,
      ...(nodeGap ? { nodeGap } : {}),
      ...(bin && !pathHasDir(loginPath, bin, this.platform) ? { binNotOnPath: bin } : {}),
    };
  }

  private planContext(loginPath: string): PlanContext {
    const win = this.platform === "win32";
    const env = win ? withPath(this.env, loginPath, "win32") : undefined;
    return {
      platform: this.platform,
      isExecutable: this.isExecutable,
      npm: win ? undefined : this.findOnPath("npm", loginPath),
      bundled: this.bundledNpm(),
      ...(env ? { which: (name: string) => findWindowsCommand(name, env, this.isExecutable) } : {}),
    };
  }

  private planFor(tool: AgentCliTool, detected: Detected, loginPath: string): AgentCliUpdatePlan {
    if (!detected.primary) {
      return manual(serverText("agentCli.manual.notOnPath", { tool: TOOLS[tool].name }));
    }
    const target =
      this.platform === "win32" ? this.windowsTargets.get(detected.primary.path) : undefined;
    return planUpdate(
      tool,
      { ...detected.primary, ...(target ? { target } : {}) },
      this.planContext(loginPath),
    );
  }

  private async info(
    tool: AgentCliTool,
    detected: Detected,
    loginPath: string,
    refresh: boolean,
  ): Promise<AgentCliInfo> {
    const spec = TOOLS[tool];
    const { installations, primary } = detected;
    const launched = launchInstall(detected);
    const status = !launched ? "notInstalled" : launched.runnable ? "ok" : "broken";
    const version = launched?.version ?? null;
    const uninstall = this.managedUninstall(tool)?.plan;
    const base: AgentCliInfo = {
      tool,
      name: spec.name,
      package: spec.package ?? "",
      status,
      version,
      installations,
      ...(uninstall ? { uninstall } : {}),
      conflict: isConflicting(installations),
      latest: null,
      updateAvailable: false,
    };
    if (status === "notInstalled") return this.installInfo(tool, base, loginPath, refresh);
    // 应用内置的发行渠道可能与 npm 不同（如预发布版），不参与 npm 更新提示。
    if (launched?.source === "app") {
      const tooOld = status === "ok" ? agentCliVersionGap(tool, version) : undefined;
      return {
        ...base,
        plan: manual(serverText("agentCli.manual.app")),
        ...(tooOld ? { tooOld } : {}),
      };
    }
    const latest = await this.latest(tool, refresh);
    const newer = latest && version ? (compareVersions(latest, version) ?? 0) > 0 : false;
    // 比 Hive 要求的最低版本还旧：能跑也接不进来，要先升级（Kiro 不在 npm 上，查不到最新版也给升级）
    const tooOld = status === "ok" ? agentCliVersionGap(tool, version) : undefined;
    const updateAvailable = (Boolean(latest) && (newer || status === "broken")) || Boolean(tooOld);
    const plan = this.planFor(tool, detected, loginPath);
    const nodeGap =
      updateAvailable && latest && primary && plan.kind === "anchored"
        ? await this.nodeGap(tool, this.nodeFor(tool, primary, loginPath), latest, loginPath)
        : undefined;
    return {
      ...base,
      latest,
      updateAvailable,
      plan,
      ...(nodeGap ? { nodeGap } : {}),
      ...(tooOld ? { tooOld } : {}),
    };
  }

  /** 各 CLI 的安装情况；refresh 时重新探测、重新查最新版 */
  async list(refresh = false): Promise<AgentCliInfo[]> {
    return slowOps.track("agentClis.list", {}, async () => {
      const [detected, loginPath, bee] = await Promise.all([
        this.detectAll(refresh),
        this.loginPath(),
        this.builtinBeeInfo(),
      ]);
      const external = await Promise.all(
        AGENT_CLI_TOOLS.map((tool) => this.info(tool, detected[tool], loginPath, refresh)),
      );
      return bee ? [bee, ...external] : external;
    });
  }

  /**
   * 接入检测用（「接入 Agent」、带 Agent 进别人房间）：每个 CLI 拉起时实际会用的那一处，和设置里「Agent 运行时」
   * 同一次探测、同一个判断（launchInstall）；没找到的不在里面
   */
  async launchTargets(): Promise<Partial<Record<AgentCliTool, AgentCliInstallation>>> {
    const detected = await this.detectAll(false);
    const targets: Partial<Record<AgentCliTool, AgentCliInstallation>> = {};
    for (const tool of AGENT_CLI_TOOLS) {
      const found = launchInstall(detected[tool]);
      if (found) targets[tool] = found;
    }
    return targets;
  }

  /**
   * 内置的 Bee：没有安装位置，版本是随包带的 pi 的，不查 npm 最新版、不给安装和升级（跟着 Hive 一起升级）。
   * 包里缺了它算 broken；跑 Agent 的 Node 太旧时带 nodeGap
   */
  private async builtinBeeInfo(): Promise<AgentCliInfo | undefined> {
    if (!this.options.builtinBee) return undefined;
    let status: BuiltinBeeStatus;
    try {
      status = await this.options.builtinBee();
    } catch {
      status = { version: null };
    }
    const spec = TOOLS.bee;
    return {
      tool: "bee",
      name: spec.name,
      package: spec.package ?? "",
      status: status.version && !status.nodeGap ? "ok" : "broken",
      version: status.version,
      installations: [],
      conflict: false,
      latest: null,
      updateAvailable: false,
      builtin: true,
      ...(status.nodeGap ? { nodeGap: status.nodeGap } : {}),
    };
  }

  job(id: string): AgentCliJob | undefined {
    return this.jobs.get(id);
  }

  /** 正在进行（含还在核对命令、排队）或最近一次的操作 */
  current(): AgentCliJob | undefined {
    return [...this.active.values()][0] ?? [...this.jobs.values()].at(-1);
  }

  /** 每个 CLI 最近一个任务（进行中的优先）：页面刷新后恢复每一行的进度和结果 */
  jobsByTool(): AgentCliJob[] {
    const latest = new Map<AgentCliTool, AgentCliJob>();
    for (const job of this.jobs.values()) latest.set(job.tool, job);
    for (const [tool, job] of this.active) latest.set(tool, job);
    return [...latest.values()].map((job) => ({ ...job }));
  }

  /**
   * 执行页面确认过的安装、升级或卸载：重新算命令，和确认的那条一字不差才执行。
   * 不同 CLI 可以同时进行，最多同时跑 maxConcurrent 个，多出来的排队（state: queued）；
   * 同一个 CLI 已经有任务没结束时拒绝。返回刚开始的任务，进度经 job(id) 取。
   */
  async start(
    tool: AgentCliTool,
    action: AgentCliAction,
    confirmed: string,
    inUse?: () => boolean,
  ): Promise<AgentCliJob> {
    const spec = TOOLS[tool];
    if (spec.builtin && action !== "uninstall") {
      throw new HiveError(
        action === "install" ? "AGENT_CLI_NOT_INSTALLABLE" : "AGENT_CLI_NOT_UPGRADABLE",
        serverText(
          action === "install" ? "error.agentCli.notInstallable" : "error.agentCli.notUpgradable",
          { tool: spec.name, reason: zhText(serverText("agentCli.manual.builtin")) },
        ),
      );
    }
    if (this.active.has(tool)) {
      throw new HiveError("AGENT_CLI_BUSY", serverText("error.agentCli.busy", { tool: spec.name }));
    }
    // 先占住并登记，免得两个请求同时探测完都去执行；核对期间刷新页面也能看到它在进行
    const job: AgentCliJob = {
      id: randomUUID(),
      tool,
      action,
      command: confirmed,
      state: "running",
      progress: "",
      startedAt: new Date(this.now()).toISOString(),
    };
    this.active.set(tool, job);
    this.jobs.set(job.id, job);
    try {
      if (action === "uninstall") {
        // 卸载只用自带 Node 和 npm 的绝对路径，不启动登录 shell、不联网查版本，也不运行待卸载的 CLI。
        const check = () => {
          const managed = this.managedUninstall(tool);
          if (!managed) {
            throw new HiveError(
              "AGENT_CLI_NOT_UNINSTALLABLE",
              serverText("error.agentCli.notUninstallable", { tool: spec.name }),
            );
          }
          if (managed.plan.command !== confirmed) {
            throw new HiveError(
              "AGENT_CLI_PLAN_CHANGED",
              serverText("error.agentCli.planChanged", { tool: spec.name }),
            );
          }
          if (inUse?.()) {
            throw new HiveError(
              "AGENT_CLI_IN_USE",
              serverText("error.agentCli.inUse", { tool: spec.name }),
            );
          }
          job.command = managed.plan.command;
          return managed.files;
        };
        return this.schedule(job, envPath(this.env) ?? "", check);
      }
      const loginPath = await this.loginPath();
      const detected = await this.detectTool(tool, loginPath);
      const info = await this.info(tool, detected, loginPath, true);
      if (action === "install" && info.status !== "notInstalled") {
        throw new HiveError(
          "AGENT_CLI_ALREADY_INSTALLED",
          serverText("error.agentCli.alreadyInstalled", { tool: spec.name }),
        );
      }
      const plan = info.plan;
      if (
        !plan ||
        plan.kind !== "anchored" ||
        (action === "upgrade" && info.status === "notInstalled")
      ) {
        const reason =
          plan?.kind === "manual"
            ? plan.reason
            : zhText(serverText("agentCli.manual.notOnPath", { tool: spec.name }));
        throw new HiveError(
          action === "install" ? "AGENT_CLI_NOT_INSTALLABLE" : "AGENT_CLI_NOT_UPGRADABLE",
          serverText(
            action === "install" ? "error.agentCli.notInstallable" : "error.agentCli.notUpgradable",
            { tool: spec.name, reason },
          ),
        );
      }
      if (plan.command !== confirmed) {
        throw new HiveError(
          "AGENT_CLI_PLAN_CHANGED",
          serverText("error.agentCli.planChanged", { tool: spec.name }),
        );
      }
      if (action === "upgrade" && info.latest && !info.updateAvailable && info.version) {
        throw new HiveError(
          "AGENT_CLI_UP_TO_DATE",
          serverText("error.agentCli.upToDate", { tool: spec.name, version: info.version }),
        );
      }
      if (info.nodeGap && info.latest) {
        throw new HiveError(
          "AGENT_CLI_NODE_TOO_OLD",
          serverText("error.agentCli.nodeTooOld", {
            tool: spec.name,
            latest: info.latest,
            required: info.nodeGap.required,
            current: info.nodeGap.current,
          }),
        );
      }
      job.versionBefore = info.version;
      // 升级命令是照着命令行默认那处算的：失败后就看这一处的入口还在不在
      if (action === "upgrade" && detected.primary) {
        this.binBefore.set(job.id, detected.primary.path);
        const primary = detected.primary;
        const pkg = spec.package;
        // 只处理直接的 POSIX npm 全局升级。不猜其他包管理器、自升级脚本或 Windows 的文件占用。
        if (
          this.platform !== "win32" &&
          pkg &&
          primary.runnable &&
          ["npm", "nvm", "fnm", "mise", "homebrew"].includes(primary.source) &&
          job.command.includes("/npm' i -g ") &&
          !job.command.includes(" || ") &&
          job.command.endsWith(`${pkg}@latest${spec.npmArgs ?? ""}`)
        ) {
          const marker = `/lib/node_modules/${pkg}/`;
          const index = primary.realPath.lastIndexOf(marker);
          if (index > 0) {
            this.npmRecovery.set(job.id, {
              root: primary.realPath.slice(0, index + marker.length - 1),
              real: primary.realPath,
              bin: primary.path,
              packageName: pkg,
            });
          }
        }
      }
      return this.schedule(job, loginPath);
    } catch (error) {
      if (this.active.get(tool) === job) this.active.delete(tool);
      this.jobs.delete(job.id);
      throw error;
    }
  }

  private readonly finishedListeners = new Set<(job: AgentCliJob) => void>();

  /** 安装、升级、卸载任务结束（成功或失败）时通知；返回取消订阅 */
  onJobFinished(listener: (job: AgentCliJob) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  /** 任务结束：放开这个 CLI 和并发名额，排队的接着跑 */
  private release(job: AgentCliJob) {
    if (job.action === "uninstall") this.detectCache = undefined;
    this.npmRecovery.delete(job.id);
    for (const listener of this.finishedListeners) {
      try {
        listener({ ...job });
      } catch {
        // 订阅方出错不影响队列
      }
    }
    if (this.active.get(job.tool) === job) this.active.delete(job.tool);
    this.spawned.delete(job.id);
    while (this.spawned.size < this.maxConcurrent && this.queue.length) {
      this.queue.shift()!();
    }
  }

  /** 升级（start 的简写，保留给已有调用） */
  upgrade(tool: AgentCliTool, confirmed: string): Promise<AgentCliJob> {
    return this.start(tool, "upgrade", confirmed);
  }

  /** 入队前先核对一次，卸载若排过队，真正启动时重新核对，防止期间安装被替换或 Agent 上线。 */
  private schedule(
    job: AgentCliJob,
    loginPath: string,
    checkUninstall?: () => string[],
  ): AgentCliJob {
    const files = checkUninstall?.();
    if (this.spawned.size >= this.maxConcurrent) {
      job.state = "queued";
      this.queue.push(() => {
        job.state = "running";
        job.startedAt = new Date(this.now()).toISOString();
        this.spawned.add(job.id);
        this.attempt(job, loginPath, 1, checkUninstall);
      });
    } else {
      this.spawned.add(job.id);
      this.attempt(job, loginPath, 1, files ? () => files : undefined);
    }
    return { ...job };
  }

  /** 跑一次命令；卡住或网络错误时隔 retryDelayMs 再跑同一条，最多 maxAttempts 次 */
  private attempt(
    job: AgentCliJob,
    loginPath: string,
    attempt: number,
    checkUninstall?: () => string[],
  ) {
    if (attempt > 1) job.attempt = attempt;
    let output = "";
    let pending: string | undefined;
    let lastPush = 0;
    let flush: ReturnType<typeof setTimeout> | undefined;
    const push = () => {
      flush = undefined;
      if (pending === undefined) return;
      job.progress = pending;
      pending = undefined;
      lastPush = this.now();
    };
    let child: UpgradeChild;
    let uninstallFiles: string[] | undefined;
    let settled = false;
    const fail = (text: ServerText, tail: string, retryable = false) => {
      if (job.action !== "uninstall" && retryable && attempt < this.maxAttempts) {
        // 这一次的输出留着：最后还是失败时一起给
        job.progress = "";
        delete job.finishedAt;
        setTimeout(() => this.attempt(job, loginPath, attempt + 1), this.retryDelayMs);
        return;
      }
      const reason =
        attempt > 1
          ? serverText("error.agentCli.afterRetries", { reason: text, count: attempt - 1 })
          : text;
      job.state = "failed";
      job.reason = zhText(reason);
      job.reasonText = reason;
      if (tail) job.error = tail;
      const full = cleanOutput(output);
      if (full && full !== tail) job.output = full;
      this.checkBin(job);
      this.release(job);
    };
    const finish = (code: number | null, error?: Error | ServerText, stalled = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stall);
      clearInterval(poll);
      if (flush) clearTimeout(flush);
      push();
      job.finishedAt = new Date(this.now()).toISOString();
      const tail = tailLines(output, ERROR_TAIL_LINES);
      if (code === 0 && !error) {
        if (job.action === "uninstall") {
          // 只核对这一份。用户另装的同名程序可能一直是 PATH 默认项，或刚好在卸载后接替它。
          if (!uninstallFiles?.every(removed)) {
            fail(
              serverText("error.agentCli.uninstallIncomplete", { tool: TOOLS[job.tool].name }),
              tail,
            );
            return;
          }
          job.versionAfter = null;
          job.state = "succeeded";
          this.release(job);
          return;
        }
        this.detectCache = undefined;
        // 退出码 0 不算数：重新探测这一处的版本再定成败（自带升级命令断网、装到别处时也会 exit 0）。
        // 核对完之前任务仍算进行中，锁也不放
        void this.detectTool(job.tool, loginPath)
          .then(
            (detected) => {
              const found = launchInstall(detected);
              return { after: found?.version ?? null, broken: Boolean(found && !found.runnable) };
            },
            () => ({ after: null, broken: false }),
          )
          .then(({ after, broken }) => {
            job.versionAfter = after;
            const name = TOOLS[job.tool].name;
            if (job.action === "install" && broken) {
              // npm 下载平台相关的可选依赖失败时只记一笔、照样退出 0（实测网络慢时 Claude Code 的原生程序包就这样丢了）
              fail(serverText("error.agentCli.installBroken", { tool: name }), tail);
            } else if (job.action === "upgrade" && after === null) {
              fail(serverText("error.agentCli.versionUnknown", { tool: name }), tail);
            } else if (
              job.action === "upgrade" &&
              after &&
              job.versionBefore &&
              (compareVersions(after, job.versionBefore) ??
                (after === job.versionBefore ? 0 : 1)) <= 0
            ) {
              fail(
                serverText("error.agentCli.versionUnchanged", { tool: name, version: after }),
                tail,
              );
            } else {
              job.state = "succeeded";
              this.binBefore.delete(job.id);
              this.release(job);
            }
          });
        return;
      }
      const collision =
        job.action !== "uninstall" &&
        !error &&
        code !== null &&
        code !== 0 &&
        this.platform !== "win32"
          ? npmRenameCollision(output.replace(ANSI, ""))
          : undefined;
      if (collision) {
        const recovery = this.npmRecovery.get(job.id);
        // 无论是否成功，一次任务最多尝试一次恢复；只有 CLI 入口仍指向升级前原处才移动备份。
        this.npmRecovery.delete(job.id);
        if (
          recovery &&
          attempt < this.maxAttempts &&
          this.isExecutable(recovery.bin) &&
          this.realpath(recovery.bin) === recovery.real
        ) {
          const backup = recoverNpmRenameCollision(collision, recovery.root, recovery.packageName);
          if (backup) {
            job.recoveryBackup = backup;
            fail(serverText("error.agentCli.npmRenameCollision"), tail, true);
            return;
          }
        }
      }
      const text: ServerText =
        error && "key" in error
          ? error
          : error
            ? serverText("error.agentCli.spawnFailed", { reason: error.message })
            : collision
              ? serverText("error.agentCli.npmRenameCollision")
              : exitFailure(output, code, this.platform, job.tool);
      // 整体超时、没能启动不重试；卡住被停、网络错误重试
      const timedOut = Boolean(error && "key" in error && error.key === "error.agentCli.timeout");
      fail(text, tail, !timedOut && !(error instanceof Error) && retryableFailure(output, stalled));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(
        null,
        serverText("error.agentCli.timeout", {
          minutes: Math.round(this.upgradeTimeoutMs / 60_000),
        }),
      );
    }, this.upgradeTimeoutMs);
    // 卡住：连续 stallMs 既没有输出、也没有下载进展（每来一段输出、下载指纹每变一次重新计时）
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        child.kill();
        finish(
          null,
          serverText("error.agentCli.stalled", {
            minutes: Math.max(1, Math.round(this.stallMs / 60_000)),
          }),
          true,
        );
      }, this.stallMs);
    };
    const fingerprint = () => {
      try {
        return this.downloadActivity();
      } catch {
        return "";
      }
    };
    let lastActivity = fingerprint();
    const poll = setInterval(() => {
      const next = fingerprint();
      if (next === lastActivity) return;
      lastActivity = next;
      if (!settled) watch();
    }, this.activityPollMs);
    try {
      uninstallFiles = checkUninstall?.();
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(withPath(this.env, loginPath, this.platform))) {
        if (!PNPM_ONLY_NPM_CONFIG.has(key.toLowerCase())) env[key] = value;
      }
      child = this.spawnUpgrade(job.command, {
        ...this.withProxy(env),
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        npm_config_yes: "true",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
        // 每拉一个包打一行（npm http fetch GET 200 …）：下载之间也有进度，不会被当成卡住
        npm_config_loglevel: "http",
      });
    } catch (error) {
      finish(
        null,
        error instanceof HiveError && error.text
          ? error.text
          : error instanceof Error
            ? error
            : new Error(String(error)),
      );
      return;
    }
    watch();
    child.onOutput((chunk) => {
      if (!settled) watch();
      output = (output + chunk).slice(-OUTPUT_MAX);
      const line = lastLine(chunk);
      if (line === undefined) return;
      pending = line;
      const wait = PROGRESS_THROTTLE_MS - (this.now() - lastPush);
      if (wait <= 0) push();
      else flush ??= setTimeout(push, wait);
    });
    child.onExit((code, error) => finish(code, error));
  }

  /**
   * 升级失败后看升级前那处的入口还在不在：npm 停在半路时新文件已经换进去、bin 软链还没建，
   * CLI 直接用不了。没了就把同一条命令作为修复命令给出去（同一处、同一个包管理器再装一次）。
   */
  private checkBin(job: AgentCliJob) {
    const bin = this.binBefore.get(job.id);
    this.binBefore.delete(job.id);
    if (!bin || this.isExecutable(bin)) return;
    this.detectCache = undefined;
    job.repairCommand = job.command;
    const lost = serverText("error.agentCli.binLost", { tool: TOOLS[job.tool].name, path: bin });
    job.reason = `${job.reason ?? ""}${zhText(lost)}`;
    job.reasonText = serverText("error.agentCli.withBinLost", {
      reason: job.reasonText ?? "",
      lost,
    });
  }
}

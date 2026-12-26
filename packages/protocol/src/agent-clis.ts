import { z } from "zod";
import { serverTextSchema } from "./server-text.js";

/**
 * 本机装了哪些 Agent CLI、版本、从哪装的，以及一键升级（只限本机房主）。
 * 检测用登录 shell 的 PATH；升级命令锚定到命令行实际用的那一处安装，认不出来源的不执行。
 */
export const agentCliToolSchema = z.enum([
  "claude",
  "codex",
  "copilot",
  "opencode",
  "omp",
  "openclaw",
  "gemini",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "dsh",
  "qwen",
  "codebuddy",
  "mcode",
  "hermes",
  "kiro",
  "picli",
  "bee",
]);

/**
 * 安装来源：node 版本管理器（nvm、fnm、mise、volta）、包管理器（homebrew、bun、pnpm）、
 * npm（自定义前缀的 npm 全局安装）、native（官方安装器）、app（随 macOS 应用更新）；unknown 表示认不出，不给一键升级。
 */
export const agentCliSourceSchema = z.enum([
  "nvm",
  "fnm",
  "mise",
  "volta",
  "homebrew",
  "bun",
  "pnpm",
  "npm",
  "native",
  "app",
  "unknown",
]);

export const agentCliInstallationSchema = z.object({
  /** 命令行里看到的入口（未解析符号链接） */
  path: z.string(),
  /** 解析符号链接后的真实文件 */
  realPath: z.string(),
  version: z.string().nullable(),
  /** `--version` 能正常退出 */
  runnable: z.boolean(),
  /** 跑不起来时输出的末几行 */
  error: z.string().optional(),
  source: agentCliSourceSchema,
  /** 登录 shell 里输入命令时用的就是这一处，升级也作用在这一处 */
  pathDefault: z.boolean(),
});

/** 安装或升级计划：anchored 可以执行（command 原样展示给人确认）；manual 不能一键做，reason 说明原因 */
export const agentCliUpdatePlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("anchored"), command: z.string() }),
  z.object({
    kind: z.literal("manual"),
    reason: z.string(),
    reasonText: serverTextSchema.optional(),
    /** 官方安装说明 */
    url: z.string().optional(),
    /** 建议人自己在终端里跑的命令（只展示、可复制，服务端不执行）；拿不准的不给 */
    command: z.string().optional(),
  }),
]);

export const agentCliInfoSchema = z.object({
  tool: agentCliToolSchema,
  name: z.string(),
  /** npm 上的包名（查最新版用） */
  package: z.string(),
  /** notInstalled：哪里都没找到；broken：拉起时用的那处（命令行默认那处，没有就是兜底目录里排第一的）跑不起来 */
  status: z.enum(["ok", "broken", "notInstalled"]),
  /** 命令行默认那处的版本 */
  version: z.string().nullable(),
  installations: z.array(agentCliInstallationSchema),
  /** 装了不止一处，并且版本不同或有的跑不起来 */
  conflict: z.boolean(),
  /** npm 上的最新版；查不到时为 null */
  latest: z.string().nullable(),
  updateAvailable: z.boolean(),
  /** 新版要求的 Node 本机不满足：不给升级 */
  nodeGap: z.object({ required: z.string(), current: z.string() }).optional(),
  /** 命令行默认那处的版本低于 Hive 能接的最低版本（AGENT_CLI_MIN_VERSIONS）：先升级才能用 */
  tooOld: z.object({ required: z.string(), current: z.string() }).optional(),
  /** 按钮做什么：没装时是安装计划，装了是升级计划 */
  plan: agentCliUpdatePlanSchema.optional(),
  /** 仅桌面端自带 npm 托管的那份可以卸载，可能和 PATH 上优先使用的不是同一份 */
  uninstall: z.object({ path: z.string(), command: z.string() }).optional(),
  /** 安装用的全局 bin 目录不在登录 shell 的 PATH 里：装完命令行找不到 */
  binNotOnPath: z.string().optional(),
  /**
   * 内置运行时（Bee）：随 Hive 一起装好、跟着 Hive 升级，没有安装位置、不给安装和升级；
   * nodeGap 在这里表示这台电脑的 Node 跑不了它
   */
  builtin: z.boolean().optional(),
  /**
   * 只有 Claude Code 会带：本机 Agent 继承的环境里有这个变量（ANTHROPIC_API_KEY），运行时配置里又没自己填 key，
   * Hive 拉起的 Claude Code（非交互模式）会按它计费，不走订阅
   */
  apiKeyEnv: z.string().optional(),
});

export const agentCliJobSchema = z.object({
  id: z.string(),
  tool: agentCliToolSchema,
  action: z.enum(["install", "upgrade", "uninstall"]),
  command: z.string(),
  /** queued：核对通过，等别的 CLI 跑完腾出名额 */
  state: z.enum(["queued", "running", "succeeded", "failed"]),
  /** 最近一行输出（节流、截断） */
  progress: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  /** 失败原因（中文；reasonText 供网页按语言渲染） */
  reason: z.string().optional(),
  reasonText: serverTextSchema.optional(),
  /** 失败时输出的末几行 */
  error: z.string().optional(),
  /** 失败时的完整输出（去掉颜色，最多末尾 16000 字）；和末几行一样时不带 */
  output: z.string().optional(),
  /** 第几次跑（卡住、网络错误或安全恢复后自动重试）；第一次不带 */
  attempt: z.number().int().positive().optional(),
  /** npm rename 冲突恢复时保留的旧包路径（不删除旧文件） */
  recoveryBackup: z.string().optional(),
  /** 失败后发现 CLI 的命令入口没了：在终端里跑这条就能装回来 */
  repairCommand: z.string().optional(),
  /** 升级前命令行默认那处的版本 */
  versionBefore: z.string().nullable().optional(),
  /** 升级后重新探测到的版本；卸载完成是 null，即使另有用户自行安装的版本 */
  versionAfter: z.string().nullable().optional(),
});

/** 确认安装、升级或卸载：带上页面展示过的命令，服务端重新算一遍，对不上就不执行 */
export const upgradeAgentCliRequestSchema = z.object({ command: z.string().min(1).max(4096) });

export type AgentCliTool = z.infer<typeof agentCliToolSchema>;
export type AgentCliSource = z.infer<typeof agentCliSourceSchema>;
export type AgentCliInstallation = z.infer<typeof agentCliInstallationSchema>;
export type AgentCliUpdatePlan = z.infer<typeof agentCliUpdatePlanSchema>;
export type AgentCliInfo = z.infer<typeof agentCliInfoSchema>;
export type AgentCliJob = z.infer<typeof agentCliJobSchema>;
export type AgentCliAction = AgentCliJob["action"];
export type UpgradeAgentCliRequest = z.infer<typeof upgradeAgentCliRequestSchema>;

import { userFs } from "./user-fs.js";
import { createRequire } from "node:module";
import path from "node:path";
import { acpHiveMcpServer, type HiveMcpConnection } from "./hive-mcp-config.js";
import type { AgentUsage, QuotaWindow, TraceStep } from "./hive-protocol.js";
import { ThinkingTrace } from "./trace.js";
import { omitOversizedUsageLabels } from "./usage.js";
import { classifyAcp, classifyText } from "./failure.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentUpstreamError,
  classifiedFailure,
  type AgentAccessMode,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";
import {
  spawnStdioTransport,
  type StdioExit,
  type StdioTransport,
  type StdioTransportFactory,
} from "./stdio-transport.js";
import { verifyFixedAuth, type FixedAuth } from "./google-profile.js";
import { stderrHeadline } from "./runtime-stderr.js";

const { lstatSync, readlinkSync } = userFs;

/**
 * 基于 Agent Client Protocol（ACP，stdio 上的换行分隔 JSON-RPC）的通用 Responder。
 * opencode（`opencode acp`）、omp（`omp --mode acp`）、Gemini CLI（`gemini --acp`）、agy（`agy acp`）
 * 与 Grok Build（`grok agent stdio`）都实现了 ACP 的 Agent 端，相比逐次调用 CLI：
 * - Hive MCP 随 session/new 按会话注入，不写入任何配置文件，也不受用户全局 MCP 影响（omp）
 * - Agent 发起的 session/request_permission 由本客户端按 --access 档位逐次裁决
 * - 停止走 session/cancel，工具调用通过 session/update 实时上报为进度
 * - 进程常驻，会话可在进程重启后通过 session/resume 或 session/load 恢复
 */

export const ACP_PROTOCOL_VERSION = 1;

export type AcpToolCall = {
  title?: string;
  kind?: string;
  /** 工具名（agy 等会带，如 mcp_hive_hive_board_update） */
  name?: string;
  /** Agent 自己的扩展信息（Gemini CLI 在这里写 MCP 的 server_name、tool_name；grok 写 x.ai/tool） */
  _meta?: unknown;
  /** 工具调用的 ID（权限请求和执行前钩子里都有），用来认出钩子已经放行过的调用 */
  toolCallId?: string;
  locations?: Array<{ path?: string }>;
  rawInput?: unknown;
};

/** 权限请求本身（不是其中 toolCall）带的 _meta：Kiro 把 MCP 工具的服务名、工具名放在这里 */
export type AcpPermissionRequestMeta = { _meta?: unknown };

/** 只需启动一个 ACP 子进程的运行时共享的入口参数。 */
export type AcpClientOptions = {
  command: string;
  cwd: string;
  hive: HiveMcpConnection;
  access?: AgentAccessMode;
  model?: string;
  log?: (message: string) => void;
};

/** 运行时内部的观测值。字段可能含有私有数据，只能由各自的白名单转换后输出。 */
export type AcpObservation = {
  stage: string;
  authenticated: boolean;
  model: string | undefined;
  effort: string | undefined;
  error?: unknown;
};

export type AcpResponderOptions = {
  /** 启用时取代原始日志及 stderr 透传。错误要先按原文分类、处理完认证和会话恢复，再交给 Bridge。 */
  diagnostics?: {
    report: (observation: AcpObservation) => void;
    redact: (error: unknown, stage: string, rpcError?: Error) => Error;
  };
  /** 只在房主点击刷新时查询。可用 CLI 子命令或无会话的 ACP 扩展。 */
  readQuota?: (query: (method: string) => Promise<unknown>) => Promise<Omit<QuotaWindow, "at">[]>;
  /** 个别 CLI 会把内部重试提示（如 agy 的空回复重试提示）混进 agent_message_chunk，拼好每段正文前先过滤。 */
  sanitizeReply?: (text: string) => string;
  /** 个别 CLI 会把执行错误当作正常回复发来，在拼好最后一段文本后识别。 */
  replyError?: (text: string, sessionId: string, executed?: boolean) => Error | undefined;
  /** 日志与错误里显示的名称，如 "OpenCode" */
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
  hive: HiveMcpConnection;
  access?: AgentAccessMode;
  log?: (message: string) => void;
  /**
   * 认出随会话注入的 Hive MCP 的工具调用：会为 MCP 工具发权限请求的 Agent（Gemini CLI、agy）提供，
   * 这些调用一律放行（只作用于聊天室本身，服务端另有预算与权限限制），否则只读档连 hive_message_send 都会被拒
   */
  isHiveTool?: (toolCall: AcpToolCall, request?: AcpPermissionRequestMeta) => boolean;
  /**
   * Agent 要求先登录（session/new 等返回 Authentication required）时：
   * apiKeyMethod 是 initialize 返回的 authMethods 里用 API key 登录的那一项，环境里有 key（hasApiKey）就自动
   * authenticate 后重试；否则以 hint 提示人去终端登录，不自动重试
   */
  auth?: { hint: string; apiKeyMethod?: string; hasApiKey?: boolean };
  fixedAuth?: FixedAuth;
  /** 没指定模型的回合用的模型：启动参数里没法指定模型的 Agent（agy）用它，按会话切换 */
  defaultModel?: string;
  /**
   * 能把规则放进会话系统提示的 Agent（agy 的 _meta.antigravity.systemPrompt.append）：返回打开会话时带的 _meta。
   * 有它时规则随 session/new、resume、load 进系统提示，不再拼进用户消息——否则每次完整上下文的回合都把整套规则
   * 再塞进会话历史一次，越聊越长，之后模型的每一步都要带着它们
   */
  systemPromptMeta?: (instructions: string) => Record<string, unknown>;
  /**
   * 每次打开会话（new、resume、load）都并进 _meta 的固定内容，和 systemPromptMeta、执行前钩子的同名对象键合并一层
   * （都写 _meta.kiro 时各自的字段都留着）。Kiro 用它带上 Hive 的自定义 agent（权限规则全部改成来问），
   * 冷启动后 load 回来的会话也要重新带
   */
  sessionMeta?: Record<string, unknown>;
  /**
   * 打开会话时就把这一轮的模型写进 _meta（同样和别的 _meta 合并一层）。Kiro 的模型列表在 session/new 返回之后
   * 才用 config_option_update 推来，新进程第一轮来不及按列表切，就在开会话时用 _meta.kiro.modelId 直接定
   */
  modelMeta?: (model: string) => Record<string, unknown>;
  /**
   * 工具执行前的客户端钩子：有的 Agent 改文件、调 MCP 工具都不发权限请求（grok 只在跑命令时问），只读、工作区档
   * 只能在执行前拦。打开会话时把 sessionMeta 并进 _meta 登记钩子，Agent 每次执行工具前回调 method，
   * 按和权限请求同一套规则裁决；工作区档超出范围的交给人批，最多等 approvalTimeoutMs（要短于 Agent 那边的超时，
   * 超时 Agent 会当没意见直接执行），等不到按拒绝。
   */
  preToolHook?: AcpPreToolHook;
  /**
   * 会话里模型选项的值和 Hive 里写的模型名不一样时双向换算：dsh 的值是 JSON 串 `["deepseek-official","deepseek-v4-flash"]`，
   * Hive 里写成 `deepseek-official/deepseek-v4-flash`。fromAcp 换出来的名字就是 Agent 设置里存的、用量里记的模型
   */
  modelIds?: AcpModelIds;
  /**
   * 换掉按工具类别裁决权限请求的默认规则（decideAcpPermission）。dsh 自己按档位开沙箱，只有沙箱外的操作
   * （只读档改文件、工作区档改工作区外的文件）才来问，这时类别都是 other，默认规则在工作区档会直接放行。
   * 返回 reject 时照旧：只读档拒绝，工作区档交给人批。cancel 用于不能代答的非权限问题。
   */
  decidePermission?: (
    access: AgentAccessMode,
    cwd: string,
    toolCall: AcpToolCall,
  ) => "allow" | "reject" | "cancel";
  /**
   * 会话要处在的模式（ACP 的 session modes）：Kimi Code 会把人在 config.toml 里设的默认模式（如 yolo，常规改动、
   * 命令不再来问）带进新会话，档位就管不住了。打开会话后不是这个模式就用 session/set_mode 切过去，切不了这一轮不执行
   */
  sessionMode?: string;
  /** 独立于 session mode 的工具权限选项。不能确认生效时不得发出 prompt。 */
  permissionConfig?: { id: string; value: string };
  /**
   * Agent 发来的自家扩展请求（不是 session/request_permission）怎么答：返回应答的 result，返回 undefined 照旧回
   * 「不支持」。Qwen Code 每次调完工具都问有没有排队的消息（craft/drainMidTurnQueue），答不上来它会提前结束这一轮
   */
  answerRequest?: (method: string, params: unknown) => unknown;
  /**
   * 并发 session/prompt 交接式运行中引导（如 agy 1.6+）：回合进行中发来新的 session/prompt 时，
   * 不中断正在执行的工具，旧请求立即返回作为接管确认，后续输出与最终回答归新请求；
   * 若当前正停在权限审批或提问等待，新请求会被干净以 RPC 错误拒绝、原回合不受影响。
   * 仅在 initialize 未声明 _session/steering 时启用。
   */
  promptSteer?: boolean;
};

export type AcpModelIds = {
  fromAcp: (value: string) => string;
  /** values：会话里这一项的全部原值（Qwen Code 的值带服务商后缀，要按它们换回去） */
  toAcp: (id: string, values: readonly string[]) => string;
};

export type AcpPreToolHook = {
  /** 打开会话（new / resume / load）时并进 _meta 的登记内容 */
  sessionMeta: Record<string, unknown>;
  /** Agent 回调客户端的方法名 */
  method: string;
  /** 回调参数换成要裁决的工具调用；返回 undefined 表示不是工具调用，直接放行 */
  toolCall: (params: unknown) => AcpToolCall | undefined;
  /** 裁决换成回调的应答；reason 是拒绝时给模型看的原因 */
  reply: (allow: boolean, reason?: string) => unknown;
  /** 工作区档等人批的上限，超过按拒绝 */
  approvalTimeoutMs: number;
  /**
   * 按 initialize 的返回看这个版本支不支持能拦截的执行前钩子：不支持时不开会话，直接报不重试的错，
   * unsupported 是给人看的原因和办法（只有只读、工作区档登记钩子，完全访问不检查）
   */
  supported: (initializeResult: any) => boolean;
  unsupported: string;
  /** 钩子没起作用、中断回合时告诉人怎么办 */
  remedy: string;
};

export type AcpResponderDependencies = {
  /** 自定义传输（测试用）；默认 spawn 真实的 Agent 进程 */
  createTransport?: StdioTransportFactory;
  /** 握手类请求（initialize / session/new / load / steering）的超时，默认 120s */
  requestTimeoutMs?: number;
  /** 发出 session/cancel 后等待 prompt 结束的宽限时间，超时则结束进程，默认 10s */
  cancelGraceMs?: number;
  clientVersion?: string;
  /** 空闲多久结束 Agent 进程（下次被叫到再拉起，会话照常恢复），默认 10 分钟；0 表示不结束 */
  idleTimeoutMs?: number;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
/** 每个用过的房间都有一个 Agent 进程：空闲这么久就结束，免得挂着一堆进程占内存 */
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
/** 估算模型请求次数时，相隔不到这么久的工具调用算同一次请求并行发出的 */
const PARALLEL_TOOL_GAP_MS = 1_000;

function idleText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

function packageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require("../package.json") as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Agent 返回的 JSON-RPC 错误 */
export class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    /** 运行时的原话（不带方法名前缀），分类用 */
    readonly reason: string,
    /** JSON-RPC error.data（opencode 把错误类别放在 errorName） */
    readonly data?: unknown,
  ) {
    super(`${method} 失败：${reason}`);
    this.name = "AcpRpcError";
  }
}

class RequestTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`${method} 超时（${timeoutMs}ms）。`);
    this.name = "RequestTimeoutError";
  }
}

/** ACP 规定 -32000 是 auth_required；各家的文案不同（agy：Authentication required；Gemini CLI：API key is missing） */
function isAuthRequired(error: AcpRpcError): boolean {
  return error.code === -32000 && classifyText(error.reason) === "auth";
}

function isAuthStatus(value: unknown): boolean {
  return value === 401 || value === 403 || value === "401" || value === "403";
}

/** Windows 上 path.relative 不分大小写，盘符不同时返回绝对路径，都按目录外处理 */
export function isInsideDir(
  root: string,
  target: string,
  paths: path.PlatformPath = path,
): boolean {
  const relative = paths.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !paths.isAbsolute(relative));
}

/** 符号链接最多跟这么多次，超过当成循环（和 Linux 的 ELOOP 上限一致） */
const MAX_SYMLINK_HOPS = 40;

/** POSIX 上反斜杠是普通文件名字符，只有 Windows 两种分隔符都认 */
function segments(input: string): string[] {
  return input
    .split(path.sep === "\\" ? /[\\/]+/ : "/")
    .filter((part) => part !== "" && part !== ".");
}

/**
 * 按操作系统实际访问的方式逐段解析路径，得到真实路径；不能只按字面 path.resolve，否则：
 * - cwd 里指向外面的软链（link → /etc），写 link/x 实际落在 /etc/x；
 * - 末段是悬空软链时 realpath 报不存在，但写它会在链接指向处新建文件；
 * - link/.. 在系统里是链接目标的上一级，按字面却折回了 cwd。
 * 已存在的部分逐段 lstat、遇到软链就把链接内容展开进待解析的段；从第一个不存在的段起，剩下的按字面拼接
 * （新建的目录不会是软链），剩下的段里还有 .. 时不拼。软链循环、无权限、这种 .. 都返回 undefined，
 * 调用方按目录外处理。
 */
function resolveRealPath(cwd: string, target: string): string | undefined {
  const absolute = path.isAbsolute(target) ? target : `${cwd}${path.sep}${target}`;
  const root = path.parse(path.resolve(absolute)).root;
  const pending = segments(absolute.slice(path.parse(absolute).root.length));
  let resolved = root;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "..") {
      // resolved 一直是真实路径，取上一级就是系统里的上一级
      resolved = path.dirname(resolved);
      continue;
    }
    const next = path.join(resolved, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      // 剩下的段里还有 ..：写文件工具会先 mkdir -p，newdir/../link 实际经过已存在的 link，
      // 按字面拼接会消掉它；正常写法极少这样，直接按目录外处理
      return pending.includes("..") ? undefined : path.join(next, ...pending);
      return undefined;
    }
    if (!isLink) {
      resolved = next;
      continue;
    }
    if (++hops > MAX_SYMLINK_HOPS) return undefined;
    let link: string;
    try {
      link = readlinkSync(next);
    } catch {
      return undefined;
    }
    if (path.isAbsolute(link)) resolved = path.parse(path.resolve(link)).root;
    pending.unshift(
      ...segments(path.isAbsolute(link) ? link.slice(path.parse(link).root.length) : link),
    );
  }
  return resolved;
}

/**
 * 路径在 cwd 内：两边都先解析成真实路径再比较。cwd 本身经过符号链接时（macOS 的 /tmp → /private/tmp）
 * Agent 报上来的常是真实路径，照常算在内；cwd 里指向外面的软链、悬空软链、link/.. 都按实际落点算。
 * 解析不了（软链循环、无权限）一律算在外，工作区档会转给人批，不会放行
 */
export function isInside(cwd: string, target: string): boolean {
  const root = resolveRealPath(cwd, ".");
  const real = resolveRealPath(cwd, target);
  return root !== undefined && real !== undefined && isInsideDir(root, real);
}

/** 从工具调用里收集涉及的文件路径：locations 优先，rawInput 里常见的路径字段兜底 */
function toolCallPaths(toolCall: AcpToolCall): string[] {
  const paths = (toolCall.locations ?? [])
    .map((location) => location.path)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  const input = toolCall.rawInput;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const key of ["path", "filePath", "file_path", "from", "to", "destination"]) {
      const value = (input as Record<string, unknown>)[key];
      if (typeof value === "string" && value) paths.push(value);
    }
  }
  // locations 和 rawInput 常写着同一个路径（grok 的 write 两处都是 file_path），批准单里只列一次
  return [...new Set(paths)];
}

/** Claude Code 写法的 Hive 工具名 mcp__hive__hive_<工具>：整串都得是工具名，后面不能再带空格、参数或别的字 */
const MCP_HIVE_TOOL_NAME = /^mcp__hive__hive_[a-z0-9_]+$/;

export function isMcpHiveToolName(value: unknown): boolean {
  return typeof value === "string" && MCP_HIVE_TOOL_NAME.test(value);
}

/**
 * 认出 Hive 自己的工具（各档都放行）。有结构化的工具名（name）就只认它；没有时才看标题——
 * dsh、Kimi Code 的权限请求和 tool_call 通知里只有标题，标题就是工具名（dsh 是 event.data.name，Kimi 是 req.toolName）。
 * 标题本是给人看的说明，所以按工具名整串匹配，不认前缀：「mcp__hive__hive_x; rm -rf ~」这类不算
 */
export function isMcpHiveTool(toolCall: AcpToolCall): boolean {
  if (typeof toolCall.name === "string") return isMcpHiveToolName(toolCall.name);
  return isMcpHiveToolName(toolCall.title);
}

/**
 * 把几份打开会话时要带的 _meta 合成一份：后面的盖前面的，两边都是对象的键（如 kiro）再合并一层。
 * 都没有时返回 undefined（请求里不带 _meta）
 */
export function mergeSessionMeta(
  ...parts: (Record<string, unknown> | undefined)[]
): Record<string, unknown> | undefined {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  let merged: Record<string, unknown> | undefined;
  for (const part of parts) {
    if (!part) continue;
    merged ??= {};
    for (const [key, value] of Object.entries(part)) {
      const previous = merged[key];
      merged[key] = isObject(previous) && isObject(value) ? { ...previous, ...value } : value;
    }
  }
  return merged;
}

/**
 * 按 --access 档位裁决一次权限请求。Hive 代理无人值守，没有"询问用户"这一选项：
 * - read-only：只放行读取、搜索、思考类工具
 * - workspace：文件改动必须全部落在 cwd 之内（无法判断路径时拒绝），命令执行放行
 * - full：全部放行
 */
export function decideAcpPermission(
  access: AgentAccessMode,
  cwd: string,
  toolCall: AcpToolCall,
): "allow" | "reject" {
  if (access === "full") return "allow";
  const kind = toolCall.kind ?? "other";
  if (access === "read-only")
    return ["read", "search", "think"].includes(kind) ? "allow" : "reject";
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const paths = toolCallPaths(toolCall);
    return paths.length > 0 && paths.every((target) => isInside(cwd, target)) ? "allow" : "reject";
  }
  return "allow";
}

/** MiniMax Code 和 Hermes 自己会放行常规操作。额外询问的命令、未知操作在工作区档交给人确认。 */
export function decideGuardedAcpPermission(
  access: AgentAccessMode,
  cwd: string,
  tool: AcpToolCall,
): "allow" | "reject" {
  if (
    access === "workspace" &&
    !["read", "search", "think", "edit", "move", "delete"].includes(tool.kind ?? "")
  )
    return "reject";
  return decideAcpPermission(access, cwd, tool);
}

function accessLabel(access: AgentAccessMode): string {
  return access === "read-only" ? "只读" : access === "workspace" ? "工作区" : "完全访问";
}

/** 执行前钩子拒绝时告诉模型的原因：说清是 Hive 的权限挡的，别换个法子绕 */
function hookDenyReason(access: AgentAccessMode, cwd: string, asked: boolean): string {
  if (access === "read-only")
    return "SuperHive 只读权限：只能读文件和搜索，不能改文件、跑命令或调用外部工具。需要的话在回复里说明，请人调高这个 Agent 的权限";
  return asked
    ? `超出 SuperHive 工作区权限（只能改 ${cwd} 里的文件），人没有批准这次操作`
    : `超出 SuperHive 工作区权限：只能改 ${cwd} 里的文件`;
}

type PermissionOption = { optionId: string; kind?: string };

/** 只用一次性选项，避免 "always" 把单次裁决扩大成会话级授权 */
function pickPermissionOption(
  options: PermissionOption[],
  decision: "allow" | "reject",
): PermissionOption | undefined {
  const preferred =
    decision === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of preferred) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) return option;
  }
  return undefined;
}

/** 没经过钩子就执行时要中断回合的工具类别（读、搜、想不算） */
const HOOK_GUARDED_KINDS = new Set(["edit", "delete", "move", "execute", "other"]);

function decidedKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\n${toolCallId}`;
}

/** 记进有上限的集合：满了先丢最早的 */
function remember(set: Set<string>, key: string, limit = 4096) {
  set.delete(key);
  set.add(key);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function progressForToolCall(toolCall: AcpToolCall): string | undefined {
  const title = toolCall.title ? truncate(toolCall.title, 80) : "";
  if (!title) return undefined;
  switch (toolCall.kind) {
    case "execute":
      return `执行命令：${title}`;
    case "edit":
    case "delete":
    case "move":
      return `修改文件：${title}`;
    case "read":
      return `读取：${title}`;
    case "search":
      return `搜索：${title}`;
    case "fetch":
      return `获取：${title}`;
    case "think":
      return undefined;
    default:
      return `调用工具：${title}`;
  }
}

const acpToolCategories: Record<string, NonNullable<TraceStep["tool"]>> = {
  execute: "command",
  edit: "write",
  delete: "write",
  move: "write",
  read: "read",
  search: "search",
  fetch: "search",
};

/**
 * select 型 configOption 的全部可选值：ACP 允许把选项分组（{ group, name, options: [...] }，dsh 按服务商分组列模型），
 * 分组的展开成一层
 */
export function configOptionValues(option: any): string[] {
  const values: string[] = [];
  for (const item of Array.isArray(option?.options) ? option.options : []) {
    if (Array.isArray(item?.options)) values.push(...configOptionValues(item));
    else if (typeof item?.value === "string") values.push(item.value);
  }
  return values;
}

/**
 * 会话的思考强度选项：configOptions 里 category 为 thought_level 的那项（omp 的 thinking）。
 * opencode、Gemini CLI 目前没有这一项，返回 undefined
 */
export function sessionEffortChoices(
  result: any,
): { configId: string; current?: string; options: string[] } | undefined {
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const option = configOptions.find((item: any) => item?.category === "thought_level");
  if (!option || typeof option.id !== "string" || !option.id) return undefined;
  const options = configOptionValues(option);
  const current = typeof option.currentValue === "string" ? option.currentValue : undefined;
  return { configId: option.id, ...(current ? { current } : {}), options };
}

/**
 * 会话打开时返回的可选模型：configOptions 里的 model 优先，没有再看 models（Gemini CLI 只给这个）。
 * 给了 ids 时把运行时的值换成 Hive 里的模型名（dsh）
 */
export function sessionModelChoices(
  result: any,
  ids?: AcpModelIds,
): { current?: string; options: string[]; values: string[]; via: "config" | "model" } | undefined {
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const model = configOptions.find(
    (option: any) => option?.id === "model" || option?.category === "model",
  );
  const name = (value: string) => (ids ? ids.fromAcp(value) : value);
  if (model) {
    const values = configOptionValues(model);
    const options = values.map(name);
    const current = typeof model.currentValue === "string" ? name(model.currentValue) : undefined;
    return { ...(current ? { current } : {}), options, values, via: "config" };
  }
  const models = result?.models;
  if (!models || !Array.isArray(models.availableModels)) return undefined;
  const options = models.availableModels
    .map((option: any) => option?.modelId)
    .filter((value: unknown): value is string => typeof value === "string");
  const current = typeof models.currentModelId === "string" ? models.currentModelId : undefined;
  return { ...(current ? { current } : {}), options, values: options, via: "model" };
}

function offersAuth(agent: { authMethods: Array<{ id?: unknown }> }, methodId: string): boolean {
  return agent.authMethods.some((method) => method?.id === methodId);
}

type PendingRequest = {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type AgentProcess = {
  transport: StdioTransport;
  /** 控制逻辑里 current 在切换成功后会设成请求值。诊断只采用 CLI 明确回报的值，重启即清空。 */
  observed?: {
    authenticated: boolean;
    settings: Map<string, Pick<AcpObservation, "model" | "effort">>;
  };
  nextId: number;
  pending: Map<number, PendingRequest>;
  /** 本进程已创建或恢复过的会话 */
  loadedSessions: Set<string>;
  /**
   * 会话能切的模型（session/new、load、resume 返回的 configOptions 里 id 为 model 的那项，
   * 没有时用 models.availableModels，如 Gemini CLI）：initial 是会话打开时的模型，没指定模型的回合切回它，
   * 「换个模型重试」才只管这一次；via 是切换用的方法
   */
  sessionModels: Map<
    string,
    {
      initial?: string;
      current?: string;
      options: string[];
      /** 会话给的原值（和 options 一一对应；给了 modelIds 时 options 是换算后的名字） */
      values: string[];
      via: "config" | "model";
    }
  >;
  /**
   * 会话的思考强度选项（configOptions 里 category 为 thought_level 的那项）：initial 是会话打开时的值，
   * 没指定强度的回合切回它；options 随模型变，切模型后按返回的 configOptions 更新
   */
  sessionEfforts: Map<
    string,
    { configId: string; initial?: string; current?: string; options: string[] }
  >;
  /** 打开会话时放进系统提示的规则（systemPromptMeta）：和这一轮的规则相同就不用再拼进消息 */
  sessionInstructions: Map<string, string>;
  /** 执行前钩子已经放行的工具调用：Agent 随后为它发的权限请求照样放行（grok 跑命令时先过钩子再问权限） */
  hookAllowed: Set<string>;
  /**
   * 经过 Hive 裁决的工具调用（执行前钩子或权限请求，按 sessionId + toolCallId 记，子 Agent 的会话 ID 不同）：
   * 改动类工具的执行更新不在这里面，就是钩子没起作用，见 checkHookBypass
   */
  decided: Set<string>;
  /** 钩子没起作用过：这一轮停下后结束进程，下次重新拉起、重新登记钩子 */
  retire: boolean;
  /** 这个进程已用 API key 登录过（authenticate） */
  authenticated: boolean;
  /** initialize 返回的登录方式 */
  authMethods: Array<{ id?: unknown }>;
  capabilities: any;
  steering: boolean;
  ready: Promise<void>;
  initialized: boolean;
  dead: boolean;
};

type AccumulatedUsage = {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalInput: number;
  peakCacheWriteTokens: number;
  modelCalls: number;
  /** 仅当每段都上报了 modelCalls 时按累加值计；任一段缺省则退回估算 */
  hasModelCalls: boolean;
  segments: number;
};

type PromptHandoff = {
  prev: PromptCall;
  resolve: (accepted: boolean) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type PromptCall = {
  seq: number;
  done: boolean;
  handoff?: PromptHandoff | undefined;
};

type ActiveTurn = {
  process?: AgentProcess;
  sessionId?: string;
  /** 仅握手占位期间记录当前阶段，不把正在恢复的会话当成已开始的回合。 */
  preparing?: string;
  /** 恢复或登录失败时，交给 Bridge 的异常决定后续动作；原 RPC 错误只供本次脱敏诊断。 */
  preparingRpcError?: AcpRpcError;
  /**
   * 这一轮最后被拒的操作（给人看的标题）和谁拒的（按档位直接拒、人没批准）：
   * Agent 被拒后自己结束整轮时（CodeBuddy）据此说明原因
   */
  rejected?: { what: string; by: "access" | "human" } | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: string) => void) | undefined;
  onTrace?: ((step: TraceStep) => void) | undefined;
  onUsage?: ((usage: AgentUsage) => void) | undefined;
  /** session/prompt 发出的时间：用量里的第一次请求时间 */
  promptAt: number;
  /**
   * 模型请求次数的估计：ACP 只在回合结束时给总用量，不报请求次数。一次请求可以并行发出几个工具调用：
   * 中间没有文字、和上一个工具调用相隔不到 1 秒的算同一次，最后出回答再算一次
   */
  toolRounds: number;
  lastToolAt?: number | undefined;
  /** 工作区档超出范围的权限请求交给人批 */
  requestApproval?: AgentReplyInput["requestApproval"];
  /** 已开始的执行过程条目（按 toolCallId），更新与完成时据此补全 */
  traceSteps: Map<string, TraceStep>;
  /** 正在进行的思考的步骤 id（收到思考片段时开始，开始说话或调用工具时结束） */
  thinkingStep?: string | undefined;
  /** 思考正文的累积、节流与段数上限 */
  thinking: ThinkingTrace;
  /** 按工具调用或引导交接切分的回复片段：最后一个非空片段即最终回答 */
  segments: string[];
  toolTitles: Map<string, string>;
  /**
   * 本回合宣布过的工具调用的标题和参数（按 toolCallId）：dsh 的权限请求里只有 toolCallId，
   * 裁决、给人看的批准单要从这里补上是什么操作、涉及哪些文件
   */
  toolCalls: Map<string, AcpToolCall>;
  /** 本回合内递增的 session/prompt 序号 */
  promptSeq: number;
  /** 当前仍在途的 session/prompt 请求集合（交接式引导期间短暂为 2 个） */
  prompts: Set<PromptCall>;
  /** 当前代表本回合主线的 session/prompt */
  currentPrompt?: PromptCall | undefined;
  /** 多个并发 prompt 乱序返回时，保留序号最大的终态结果或错误 */
  finalOutcome?: { seq: number; result: any } | { seq: number; error: Error };
  /** 串行化并发交接式引导，确保前一次交接落定后再发下一次 */
  steerChain?: Promise<void> | undefined;
  /** 累计本回合各段 session/prompt 上报的用量 */
  usageTotal?: AccumulatedUsage;
  usageReported: boolean;
  thinkingReported: boolean;
  cancelled: boolean;
  /** 取消回合的原因：没有就是人取消的（AgentCancelledError） */
  abortError?: Error;
  graceTimer?: ReturnType<typeof setTimeout>;
  resolve: (reply: AgentReply) => void;
  reject: (error: Error) => void;
  settled: boolean;
};

export class AcpResponder implements AgentResponder {
  readonly refreshQuota?: NonNullable<AgentResponder["refreshQuota"]>;
  private agent: AgentProcess | undefined;
  private active: ActiveTurn | undefined;
  private readonly log: (message: string) => void;
  private readonly createTransport: StdioTransportFactory;
  private readonly requestTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly idleTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly clientVersion: string;
  /** 已知要用 API key 登录：之后拉起的进程握手后先 authenticate，免得恢复旧会话时才被拒 */
  private useApiKeyAuth = false;

  constructor(
    private readonly options: AcpResponderOptions,
    dependencies: AcpResponderDependencies = {},
  ) {
    const log = options.diagnostics ? () => {} : (options.log ?? console.warn);
    this.log = options.fixedAuth ? (message) => log(this.redact(message)) : log;
    this.createTransport = dependencies.createTransport ?? spawnStdioTransport;
    this.requestTimeoutMs = dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.cancelGraceMs = dependencies.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.idleTimeoutMs = dependencies.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.clientVersion = dependencies.clientVersion ?? packageVersion();
    const read = options.readQuota;
    if (read) {
      this.refreshQuota = async () => {
        if (this.active) return;
        // Server 25 秒后不再接收结果。复用握手，不开会话，也不缩短并发正常回合的握手时限。
        const deadline = Date.now() + 23_000;
        const readings = await read(async (method) => {
          const agent = await this.ensureAgent();
          try {
            const left = deadline - Date.now();
            if (this.active || this.agent !== agent || left <= 0) return;
            const result = await this.request(
              agent,
              method,
              {},
              true,
              Math.min(left, this.requestTimeoutMs),
            );
            if (this.agent === agent) return result;
          } finally {
            if (this.agent === agent && !this.active) this.scheduleIdleRetire();
          }
        });
        if (this.active || !readings.length || Date.now() >= deadline) return;
        const at = new Date().toISOString();
        return readings.map((r) => ({ ...r, at }));
      };
    }
  }

  private observe(stage: string, agent?: AgentProcess, sessionId?: string, error?: unknown) {
    if (!this.options.diagnostics) return;
    try {
      const settings = sessionId ? agent?.observed?.settings.get(sessionId) : undefined;
      this.options.diagnostics.report({
        stage,
        authenticated: agent?.observed?.authenticated === true,
        model: settings?.model,
        effort: settings?.effort,
        error,
      });
    } catch {
      // 日志不可写不应改变请求、取消或错误处理。
    }
  }

  private observeSettings(agent: AgentProcess, sessionId: string, result: unknown) {
    const settings = agent.observed?.settings;
    if (!settings) return;
    try {
      const previous = settings.get(sessionId);
      const model = sessionModelChoices(result);
      const effort = sessionEffortChoices(result);
      const current = model ? model.current : previous?.model;
      settings.set(sessionId, {
        model: current,
        effort: effort
          ? effort.current
          : current === previous?.model
            ? previous?.effort
            : undefined,
      });
    } catch {
      // 不让异常选项的诊断影响已经成功的切换。
      settings.delete(sessionId);
    }
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    if (input.signal?.aborted) throw new AgentCancelledError();
    if (this.active) {
      throw new Error(`${this.options.label} 已有进行中的回合，请等待其结束后再发起新回合。`);
    }

    // 先占位，防止并发调用在握手期间重复进入
    const placeholder = { settled: false, preparing: "startup" } as ActiveTurn;
    this.active = placeholder;
    this.cancelIdleRetire();
    let agent: AgentProcess;
    let session: { sessionId: string; fresh: boolean };
    let preparedSession: string | undefined;
    try {
      agent = await this.ensureAgent();
      this.throwIfAborted(input.signal);
      placeholder.preparing = "session/open";
      session = await this.openSession(
        agent,
        input.threadId,
        Boolean(input.refreshInstructions),
        input.instructions,
        input.model ?? this.options.defaultModel,
      );
      preparedSession = session.sessionId;
      this.observe(placeholder.preparing, agent, session.sessionId);
      input.onSession?.(session.sessionId);
      this.throwIfAborted(input.signal);
      placeholder.preparing = "model";
      await this.useModel(agent, session.sessionId, input.model ?? this.options.defaultModel);
      placeholder.preparing = "effort";
      await this.useEffort(agent, session.sessionId, input.effort, input.onEffortIgnored);
      this.throwIfAborted(input.signal);
    } catch (error) {
      if (this.active === placeholder) {
        this.active = undefined;
        this.scheduleIdleRetire();
      }
      const stage = placeholder.preparing ?? "unknown";
      const source = placeholder.preparingRpcError;
      this.observe(stage, this.agent, preparedSession, source ?? error);
      throw (
        this.options.diagnostics?.redact(error, stage, source) ??
        (error instanceof Error ? this.redactFailure(error) : error)
      );
    }

    // ACP 没有系统提示词字段：新会话或需要刷新时把规则拼进本轮消息；
    // 规则已随打开会话放进系统提示（systemPromptMeta）且没变时不再拼
    const inSystemPrompt = agent.sessionInstructions.get(session.sessionId) === input.instructions;
    const text =
      !inSystemPrompt && (session.fresh || input.refreshInstructions)
        ? `${input.instructions}\n\n---\n\n${input.prompt}`
        : input.prompt;

    return new Promise<AgentReply>((resolve, reject) => {
      const initial: PromptCall = { seq: 1, done: false };
      const turn: ActiveTurn = {
        process: agent,
        sessionId: session.sessionId,
        signal: input.signal,
        onProgress: input.onProgress,
        onTrace: input.onTrace,
        onUsage: input.onUsage,
        promptAt: Date.now(),
        toolRounds: 0,
        requestApproval: input.requestApproval,
        traceSteps: new Map(),
        thinking: new ThinkingTrace((step) => this.traceStep(turn, step)),
        segments: [""],
        toolTitles: new Map(),
        toolCalls: new Map(),
        promptSeq: 1,
        prompts: new Set([initial]),
        currentPrompt: initial,
        usageReported: false,
        thinkingReported: false,
        cancelled: false,
        settled: false,
        resolve,
        reject,
      };
      this.active = turn;

      const onAbort = () => this.cancelTurn(turn);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => input.signal?.removeEventListener("abort", onAbort);
      turn.resolve = (reply) => {
        cleanup();
        resolve(reply);
      };
      turn.reject = (error) => {
        cleanup();
        reject(error);
      };

      this.sendPrompt(agent, turn, initial, text);
    });
  }

  private sendPrompt(agent: AgentProcess, turn: ActiveTurn, call: PromptCall, text: string) {
    this.request(
      agent,
      "session/prompt",
      { sessionId: turn.sessionId, prompt: [{ type: "text", text }] },
      false,
    ).then(
      (result) => this.onPromptResolved(turn, call, result),
      (error: Error) => this.onPromptRejected(turn, call, error),
    );
  }

  async steer(prompt: string): Promise<boolean> {
    const turn = this.active;
    const agent = this.agent;
    if (!turn || turn.settled || turn.cancelled || !turn.sessionId) return false;
    if (!agent || agent.dead || turn.process !== agent) return false;
    if (agent.steering) {
      try {
        const result = await this.request(
          agent,
          "_session/steering",
          { sessionId: turn.sessionId, prompt: [{ type: "text", text: prompt }] },
          true,
        );
        return result?.outcome === "injected";
      } catch (error) {
        this.observe("_session/steering", agent, turn.sessionId, error);
        if (!(error instanceof AcpRpcError)) {
          this.log(`[hive] ${this.options.label} 注入消息失败：${(error as Error).message}`);
        }
        return false;
      }
    }
    if (!this.options.promptSteer) return false;
    // 串行化交接：同时到达的多条引导按顺序一次只交接一条，避免分不清旧请求交给了哪条新请求
    const previous = turn.steerChain ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    turn.steerChain = current;
    await previous;
    try {
      return await this.steerWithPrompt(agent, turn, prompt);
    } finally {
      release();
      if (turn.steerChain === current) turn.steerChain = undefined;
    }
  }

  private steerWithPrompt(agent: AgentProcess, turn: ActiveTurn, prompt: string): Promise<boolean> {
    if (
      this.active !== turn ||
      turn.settled ||
      turn.cancelled ||
      !turn.sessionId ||
      agent.dead ||
      turn.process !== agent
    ) {
      return Promise.resolve(false);
    }
    const prev = turn.currentPrompt;
    if (!prev || prev.done) return Promise.resolve(false);

    const next: PromptCall = { seq: ++turn.promptSeq, done: false };
    turn.prompts.add(next);
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!next.handoff) return;
        this.settleHandoff(
          next,
          new AgentExecutionUncertainError(
            `${this.options.label} 引导请求未在时限内确认；不能将同一消息退回队列重放。`,
          ),
        );
      }, this.requestTimeoutMs);
      timer.unref?.();
      next.handoff = { prev, resolve, reject, timer };
      this.sendPrompt(agent, turn, next, prompt);
    });
  }

  private settleHandoff(call: PromptCall, outcome: boolean | Error) {
    const handoff = call.handoff;
    if (!handoff) return;
    call.handoff = undefined;
    if (handoff.timer) clearTimeout(handoff.timer);
    if (outcome instanceof Error) handoff.reject(outcome);
    else handoff.resolve(outcome);
  }

  private pendingHandoffFrom(turn: ActiveTurn, prev: PromptCall): PromptCall | undefined {
    for (const candidate of turn.prompts) {
      if (candidate.handoff?.prev === prev) return candidate;
    }
    return undefined;
  }

  private recordFinalOutcome(
    turn: ActiveTurn,
    call: PromptCall,
    outcome: { result: any } | { error: Error },
  ) {
    if (!turn.finalOutcome || call.seq >= turn.finalOutcome.seq) {
      turn.finalOutcome = { seq: call.seq, ...outcome };
    }
  }

  private onPromptResolved(turn: ActiveTurn, call: PromptCall, result: any) {
    if (turn.settled) return;
    call.done = true;
    turn.prompts.delete(call);
    this.accumulateUsage(turn, result?.usage ?? result?._meta?.usage);
    this.recordFinalOutcome(turn, call, { result });

    if (call.handoff) {
      // 极端情况：新请求先于旧请求返回，说明新请求已执行
      turn.currentPrompt = call;
      this.settleHandoff(
        call,
        turn.cancelled
          ? new AgentExecutionUncertainError(
              `${this.options.label} 引导请求与停止并发，无法确认是否已执行。`,
              { settled: true },
            )
          : true,
      );
    }

    const next = this.pendingHandoffFrom(turn, call);
    if (next) {
      if (!turn.cancelled) {
        // 标准交接路径：旧请求返回，控制权平滑移交新请求
        turn.currentPrompt = next;
        turn.rejected = undefined;
        this.endThinking(turn);
        this.sealSegment(turn);
        this.settleHandoff(next, true);
      }
      // 取消中暂不决断 next.handoff，等 next 自己返回或报错后再判定能否安全退回排队
    } else if (turn.prompts.size > 0 && !turn.cancelled) {
      // 交接超时后旧请求才返回：仍有新请求在途，封存旧段并切主线给剩余最新请求
      this.endThinking(turn);
      this.sealSegment(turn);
      if (turn.currentPrompt === call) {
        turn.currentPrompt = [...turn.prompts].at(-1);
      }
    }

    if (turn.prompts.size === 0) {
      this.finishAllPrompts(turn);
    }
  }

  private onPromptRejected(turn: ActiveTurn, call: PromptCall, error: Error) {
    if (turn.settled) return;
    call.done = true;
    turn.prompts.delete(call);

    if (call.handoff) {
      // 引导请求在接管前直接报错（例如正在等权限审批或提问时的 -32603）
      const prev = call.handoff.prev;
      const agent = turn.process;
      this.observe("_session/steering", agent, turn.sessionId, error);
      if (!(error instanceof AcpRpcError)) {
        this.log(`[hive] ${this.options.label} 引导消息失败：${error.message}`);
      }
      if (error instanceof AcpRpcError) {
        this.settleHandoff(call, false);
        if (turn.prompts.size === 0) {
          this.finishAllPrompts(turn);
        } else if (!prev.done) {
          turn.currentPrompt = prev;
        }
        return;
      }
      this.settleHandoff(
        call,
        new AgentExecutionUncertainError(
          `${this.options.label} 引导请求已发送但未确认是否接收；不能将同一消息退回队列重放。`,
        ),
      );
      if (turn.prompts.size === 0) {
        this.recordFinalOutcome(turn, call, { error });
        this.finishAllPrompts(turn);
      } else if (!prev.done) {
        turn.currentPrompt = prev;
      }
      return;
    }

    const next = this.pendingHandoffFrom(turn, call);
    if (next) {
      // 旧请求在交接期间报错，新请求已在途：不能提前结束回合，移交给新请求
      this.recordFinalOutcome(turn, call, { error });
      if (!turn.cancelled) {
        turn.currentPrompt = next;
        turn.rejected = undefined;
        this.endThinking(turn);
        this.sealSegment(turn);
        this.settleHandoff(next, true);
      }
      if (turn.prompts.size === 0) this.finishAllPrompts(turn);
      return;
    }

    // 交接超时后被运行时用 RPC 错误拒收的引导，不覆盖仍在运行的原回合
    if (turn.prompts.size > 0 && call !== turn.currentPrompt && error instanceof AcpRpcError) {
      this.observe("_session/steering", turn.process, turn.sessionId, error);
      return;
    }

    this.recordFinalOutcome(turn, call, { error });
    if (turn.prompts.size > 0 && call === turn.currentPrompt) {
      turn.currentPrompt = [...turn.prompts].at(-1);
    }
    if (turn.prompts.size === 0) {
      this.finishAllPrompts(turn);
    }
  }

  private finishAllPrompts(turn: ActiveTurn) {
    if (turn.settled) return;
    if (turn.cancelled) {
      this.finishTurn(turn, this.cancelledError(turn));
      return;
    }
    const outcome = turn.finalOutcome;
    if (!outcome) {
      this.finishTurn(turn, new Error(`${this.options.label} 回合异常结束。`));
      return;
    }
    if ("error" in outcome) {
      this.finishTurn(
        turn,
        this.classifyPromptError(turn, outcome.error),
        "session/prompt",
        outcome.error,
      );
      return;
    }
    this.completeTurn(turn, outcome.result);
  }

  async close(): Promise<void> {
    this.cancelIdleRetire();
    const agent = this.agent;
    if (!agent) return;
    this.teardown(agent, new Error(`${this.options.label} 已关闭。`));
    agent.transport.kill();
  }

  private throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new AgentCancelledError();
  }

  /** 取消回合；error 是取消的原因，回合以它结束（不给就是人取消的） */
  private cancelTurn(turn: ActiveTurn, error?: Error) {
    if (turn.settled || turn.cancelled) return;
    turn.cancelled = true;
    if (error) turn.abortError = error;
    const agent = turn.process;
    if (!agent || agent.dead || !turn.sessionId) {
      this.finishTurn(turn, this.cancelledError(turn));
      return;
    }
    this.notify(agent, "session/cancel", { sessionId: turn.sessionId });
    // 等待 prompt 以 stopReason=cancelled 结束；Agent 卡住时结束进程，下次回合会恢复会话
    turn.graceTimer = setTimeout(() => {
      this.log(`[hive] ${this.options.label} 未在宽限期内停止，结束进程。`);
      this.finishTurn(turn, this.cancelledError(turn));
      this.teardown(agent, this.cancelledError(turn));
      agent.transport.kill();
    }, this.cancelGraceMs);
  }

  private cancelledError(turn: ActiveTurn): Error {
    return turn.abortError ?? new AgentCancelledError();
  }

  private cancelIdleRetire(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** 回合结束后开始计时：一直没人叫就结束进程，下次 reply 重新拉起并 session/resume（或 load）续接 */
  private scheduleIdleRetire(): void {
    this.cancelIdleRetire();
    if (this.idleTimeoutMs <= 0 || !this.agent || this.agent.dead) return;
    this.idleTimer = setTimeout(() => this.retireIdleAgent(), this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private retireIdleAgent(): void {
    this.idleTimer = undefined;
    const agent = this.agent;
    if (!agent || agent.dead || this.active || agent.pending.size > 0) return;
    this.log(
      `[hive] ${this.options.label} 已空闲 ${idleText(this.idleTimeoutMs)}，先结束进程；下次被叫到再启动并恢复会话`,
    );
    this.teardown(agent, new Error(`${this.options.label} 空闲已结束`));
    agent.transport.kill();
  }

  private finishTurn(
    turn: ActiveTurn,
    outcome: AgentReply | Error,
    stage = "session/prompt",
    rpcError?: Error,
  ) {
    if (turn.settled) return;
    this.endThinking(turn);
    this.flushUsage(turn);
    turn.settled = true;
    for (const call of turn.prompts) {
      if (call.handoff) {
        this.settleHandoff(
          call,
          new AgentExecutionUncertainError(
            `${this.options.label} 引导请求已发送但未确认是否接收；不能将同一消息退回队列重放。`,
          ),
        );
      }
    }
    turn.prompts.clear();
    if (turn.graceTimer) clearTimeout(turn.graceTimer);
    if (this.active === turn) {
      this.active = undefined;
      this.scheduleIdleRetire();
    }
    const agent = turn.process;
    if (agent?.retire && !agent.dead) {
      this.teardown(agent, new Error(`${this.options.label} 的执行前钩子没有起作用，已结束进程`));
      agent.transport.kill();
    }
    if (outcome instanceof Error) {
      // 会话失效后立刻清掉本进程里的缓存：同一进程后续再带这个旧 ID 时必须走恢复/重建，不能继续 session/reuse
      if (outcome instanceof AgentSessionInvalidError && turn.sessionId && agent) {
        agent.loadedSessions.delete(turn.sessionId);
        agent.sessionModels.delete(turn.sessionId);
        agent.sessionEfforts.delete(turn.sessionId);
        agent.sessionInstructions.delete(turn.sessionId);
      }
      const source = turn.cancelled ? undefined : rpcError;
      const failedStage = turn.cancelled ? "session/cancel" : stage;
      this.observe(failedStage, agent, turn.sessionId, source ?? outcome);
      // 记完本次失败诊断后再清掉失效会话的诊断缓存，避免同进程残留旧条目
      if (outcome instanceof AgentSessionInvalidError && turn.sessionId && agent) {
        agent.observed?.settings.delete(turn.sessionId);
      }
      turn.reject(
        this.options.diagnostics?.redact(outcome, failedStage, source) ??
          this.redactFailure(outcome),
      );
    } else {
      this.observe(stage, agent, turn.sessionId);
      turn.resolve(outcome);
    }
  }

  private completeTurn(turn: ActiveTurn, result: any) {
    const stopReason = typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
    const label = this.options.label;
    if (turn.cancelled || (stopReason === "cancelled" && turn.signal?.aborted)) {
      this.finishTurn(turn, this.cancelledError(turn));
      return;
    }
    const clean = (segment: string) => (this.options.sanitizeReply?.(segment) ?? segment).trim();
    // 先定位最后一个非空原始段再清洗：工具后仅输出被剥离的无效重试提示时，绝不静默回退发出工具前的过渡话
    const lastRaw = turn.segments.filter((segment) => segment.trim()).at(-1) ?? "";
    const text = this.redact(clean(lastRaw));
    if (stopReason === "cancelled") {
      // grok 在权限请求被拒后直接结束整轮，原因写在 _meta.cancellationContext；
      // CodeBuddy 被拒后也直接结束整轮、不给原因，就说明是 Hive 拒绝了哪一步
      const reason = result?._meta?.cancellationContext?.reason;
      const detail =
        typeof reason === "string" && reason
          ? `：${truncate(reason, 200)}`
          : turn.rejected
            ? turn.rejected.by === "human"
              ? `：「${turn.rejected.what}」超出${accessLabel(this.options.access ?? "read-only")}权限、没有批准，${label} 随即结束了这一轮`
              : `：Hive 按${accessLabel(this.options.access ?? "read-only")}权限拒绝了「${turn.rejected.what}」，${label} 随即结束了这一轮。需要做这一步的话，请人调高这个 Agent 的权限`
            : "。";
      this.finishTurn(turn, new Error(`${label} 回合被中断${detail}`));
      return;
    }
    if (stopReason === "refusal") {
      // 模型拒答：原样重跑还是拒绝，不自动重试，交给人改说法
      this.finishTurn(
        turn,
        new AgentUpstreamError(`${label} 的模型拒绝回答这次请求`, turn.sessionId, "refused"),
      );
      return;
    }
    if (!text) {
      const reason = stopReason === "end_turn" ? "" : `（${stopReason}）`;
      this.finishTurn(turn, new Error(`${label} 没有返回可发送的文本${reason}。`));
      return;
    }
    const error = this.options.replyError?.(text, turn.sessionId!, turn.toolTitles.size > 0);
    if (error) {
      this.finishTurn(turn, error, "executor");
      return;
    }
    // max_tokens / max_turn_requests 时仍把已生成的回答发出去，比整轮失败更有用
    this.finishTurn(turn, { text, threadId: turn.sessionId! });
  }

  /**
   * 累加 ACP 的 session/prompt 返回的用量（ACP 的 usage 字段；agy 1.5.14 实测 inputTokens 含缓存读写，totalTokens 是输入加输出；
   * grok 放在 _meta.usage，缓存写叫 cacheCreationTokens、思考叫 reasoningTokens，modelCalls 是确切的请求次数）。
   * 交接式引导时旧请求与新请求会各带一段用量，在回合结束时合并后一次性报给 Bridge。
   */
  private accumulateUsage(turn: ActiveTurn, raw: any): void {
    if (!turn.onUsage || !raw || typeof raw !== "object") return;
    const count = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    const input = count(raw.inputTokens);
    const cacheRead = count(raw.cachedReadTokens);
    const cacheWrite = count(raw.cachedWriteTokens ?? raw.cacheCreationTokens);
    const thought = count(raw.thoughtTokens ?? raw.reasoningTokens);
    let output = count(raw.outputTokens);
    // 思考 token 单独报、而且没算进输出时（总数 = 输入 + 输出 + 思考）补进输出
    if (thought && count(raw.totalTokens) === input + output + thought) output += thought;
    if (!input && !output && !cacheRead && !cacheWrite) return;
    const modelCalls = count(raw.modelCalls);
    const total = (turn.usageTotal ??= {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalInput: 0,
      peakCacheWriteTokens: 0,
      modelCalls: 0,
      hasModelCalls: true,
      segments: 0,
    });
    total.inputTokens += Math.max(0, input - cacheRead - cacheWrite);
    total.cacheReadTokens += cacheRead;
    total.cacheWriteTokens += cacheWrite;
    total.outputTokens += output;
    total.totalInput += input;
    total.peakCacheWriteTokens = Math.max(total.peakCacheWriteTokens, cacheWrite);
    if (modelCalls > 0) total.modelCalls += modelCalls;
    else total.hasModelCalls = false;
    total.segments += 1;
  }

  /** 把累计好的本轮用量换成 Hive 的四个互斥桶报给 Bridge，带上会话当前的模型和思考强度 */
  private flushUsage(turn: ActiveTurn): void {
    if (turn.usageReported || !turn.onUsage || !turn.usageTotal) return;
    turn.usageReported = true;
    const total = turn.usageTotal;
    const agent = turn.process;
    const sessionId = turn.sessionId ?? "";
    const model = agent?.sessionModels.get(sessionId)?.current;
    const effort = agent?.sessionEfforts.get(sessionId)?.current;
    const requests =
      total.hasModelCalls && total.modelCalls > 0
        ? total.modelCalls
        : Math.max(turn.toolRounds + 1, total.segments);
    const usage: AgentUsage = {
      ...(model ? { model: this.redact(model) } : {}),
      ...(effort ? { effort: this.redact(effort) } : {}),
      inputTokens: total.inputTokens,
      cacheReadTokens: total.cacheReadTokens,
      cacheWriteTokens: total.cacheWriteTokens,
      outputTokens: total.outputTokens,
      requests,
      // 只有总数，没有每次请求的上下文：按平均值估
      peakContextTokens: Math.round(total.totalInput / requests),
      peakCacheWriteTokens: total.peakCacheWriteTokens,
      firstRequestAt: new Date(turn.promptAt).toISOString(),
      lastRequestAt: new Date().toISOString(),
    };
    try {
      turn.onUsage(omitOversizedUsageLabels(usage));
    } catch {
      // 用量回调异常不影响回合
    }
  }

  /** 固定来源下，结构化认证拒绝优先于“会话失效”等可能触发重试的文案。 */
  private rpcFailureKind(error: AcpRpcError) {
    const status = (error.data as { http_status?: unknown } | null)?.http_status;
    if (
      this.options.fixedAuth &&
      (error.code === -32000 || isAuthStatus(error.code) || isAuthStatus(status))
    ) {
      return "auth";
    }
    return classifyAcp({ code: error.code, message: error.reason, data: error.data });
  }

  /** 准备会话时，认证拒绝不能当作可忽略的换模错误或恢复失败。 */
  private checkAuthFailure(error: unknown) {
    const fixed = this.options.fixedAuth;
    if (fixed && error instanceof AcpRpcError && this.rpcFailureKind(error) === "auth") {
      if (this.active?.preparing) this.active.preparingRpcError = error;
      throw new AgentNonRetryableError(fixed.hint);
    }
  }

  /** session/prompt 被拒：按 HTTP 状态码、错误类别和原文分类，会话坏了开新会话，上游出错按分类等待或交给人 */
  private classifyPromptError(turn: ActiveTurn, error: Error): Error {
    const kind =
      error instanceof AcpRpcError ? this.rpcFailureKind(error) : classifyText(error.message);
    return (
      classifiedFailure(
        kind,
        this.options.fixedAuth && kind === "auth"
          ? this.options.fixedAuth.hint
          : error.message.slice(0, 240),
        turn.sessionId,
        turn.toolTitles.size > 0,
      ) ?? error
    );
  }

  /**
   * 按轮切模型：ACP 的会话在 configOptions 里列出能选的模型（opencode、omp、agy 都有），
   * 用 session/set_config_option 切换当前会话；只给 models 的（Gemini CLI）用 session/set_model。
   * 人指定的模型不在候选里时明确报错。固定认证的候选标识可能包含接口回显，不发到房间。
   */
  private async useModel(
    agent: AgentProcess,
    sessionId: string,
    requested: string | undefined,
  ): Promise<void> {
    const known = agent.sessionModels.get(sessionId);
    const model = requested ?? known?.initial;
    if (!known || !model || known.current === model) return;
    if (!known.options.includes(model)) {
      // 人指定的模型这个运行时没有：明说，别悄悄用原模型跑
      if (requested) {
        throw new AgentUpstreamError(
          this.options.fixedAuth
            ? `${this.options.label} 当前配置不支持所选模型`
            : `${this.options.label} 没有模型 ${model}（可选：${known.options.slice(0, 8).join("、")}）`,
          sessionId,
          "model_unavailable",
        );
      }
      return;
    }
    // 切模型可能同时改变档位。先清掉，随后只看 config_option_update 或切换回包。
    agent.observed?.settings.delete(sessionId);
    try {
      if (known.via === "model") {
        const result = await this.request(
          agent,
          "session/set_model",
          { sessionId, modelId: model },
          true,
        );
        this.observeSettings(agent, sessionId, result);
      } else {
        const result = await this.request(
          agent,
          "session/set_config_option",
          {
            sessionId,
            configId: "model",
            value: this.options.modelIds ? this.options.modelIds.toAcp(model, known.values) : model,
          },
          true,
        );
        // 换了模型，能选的思考强度可能跟着变：按返回的 configOptions 更新
        this.rememberEfforts(agent, sessionId, result);
        this.observeSettings(agent, sessionId, result);
      }
    } catch (error) {
      this.checkAuthFailure(error);
      if (requested) throw error;
      this.observe("model", agent, sessionId, error);
      // 只是切回会话原来的模型：切不回去不影响这一轮，记一笔照常跑
      this.log(`[hive] ${this.options.label} 切回模型 ${model} 失败：${(error as Error).message}`);
      return;
    }
    agent.sessionModels.set(sessionId, { ...known, current: model });
  }

  /**
   * 按轮切思考强度：会话 configOptions 里有 thought_level（omp 的 thinking）才能切，用 session/set_config_option。
   * 没指定的回合切回会话打开时的强度；指定的档位当前模型没有就不切，告诉 Bridge 这一轮按原强度跑（不让整轮失败，
   * 设置是长期的，换了模型可能就不支持了）。
   */
  private async useEffort(
    agent: AgentProcess,
    sessionId: string,
    requested: string | undefined,
    onIgnored: ((effort: string, options: string[]) => void) | undefined,
  ): Promise<void> {
    const known = agent.sessionEfforts.get(sessionId);
    const reportIgnored = (value: string) =>
      onIgnored?.(this.redact(value), known?.options.map((option) => this.redact(option)) ?? []);
    let effort = requested ?? known?.initial;
    if (requested && (!known || !known.options.includes(requested))) {
      reportIgnored(requested);
      effort = known?.initial;
    }
    if (!known || !effort || known.current === effort || !known.options.includes(effort)) return;
    const observed = agent.observed?.settings.get(sessionId);
    if (observed) observed.effort = undefined;
    try {
      const result = await this.request(
        agent,
        "session/set_config_option",
        { sessionId, configId: known.configId, value: effort },
        true,
      );
      this.observeSettings(agent, sessionId, result);
    } catch (error) {
      this.checkAuthFailure(error);
      // 切不了强度不影响这一轮：记一笔照常跑
      this.observe("effort", agent, sessionId, error);
      this.log(
        `[hive] ${this.options.label} 切换思考强度 ${effort} 失败：${(error as Error).message}`,
      );
      if (requested === effort) reportIgnored(requested);
      return;
    }
    agent.sessionEfforts.set(sessionId, { ...known, current: effort });
  }

  private rememberEfforts(agent: AgentProcess, sessionId: string, result: any): void {
    const found = sessionEffortChoices(result);
    if (!found) {
      // 切到不支持思考强度的模型（如 agy 的 Orchestrator）时，回包的 configOptions 数组里不再有 thought_level：
      // 清掉旧模型的档位记录，免得下一轮按旧选项继续发 set_config_option 报错或上报错误的 effort
      if (Array.isArray(result?.configOptions)) agent.sessionEfforts.delete(sessionId);
      return;
    }
    const initial = agent.sessionEfforts.get(sessionId)?.initial ?? found.current;
    agent.sessionEfforts.set(sessionId, {
      configId: found.configId,
      ...(initial ? { initial } : {}),
      ...(found.current ? { current: found.current } : {}),
      options: found.options,
    });
  }

  /**
   * 会话的选项变了（config_option_update）就照新的记：Kiro 打开会话时还没有模型列表，过一会儿才推来，
   * 不记的话这个会话之后的回合都切不了模型、读不到当前模型
   */
  private trackConfigOptions(agent: AgentProcess, params: any) {
    const update = params?.update;
    if (update?.sessionUpdate !== "config_option_update" || !Array.isArray(update.configOptions))
      return;
    if (typeof params?.sessionId !== "string" || !params.sessionId) return;
    this.rememberModels(agent, params.sessionId, { configOptions: update.configOptions });
  }

  private rememberModels(agent: AgentProcess, sessionId: string, result: any): void {
    this.observeSettings(agent, sessionId, result);
    this.rememberEfforts(agent, sessionId, result);
    const found = sessionModelChoices(result, this.options.modelIds);
    if (!found) return;
    const initial = agent.sessionModels.get(sessionId)?.initial ?? found.current;
    agent.sessionModels.set(sessionId, {
      ...(initial ? { initial } : {}),
      ...(found.current ? { current: found.current } : {}),
      options: found.options,
      values: found.values,
      via: found.via,
    });
  }

  private async openSession(
    agent: AgentProcess,
    threadId: string | undefined,
    fullPrompt = true,
    instructions?: string,
    model?: string,
  ): Promise<{ sessionId: string; fresh: boolean }> {
    const promptMeta =
      instructions && this.options.systemPromptMeta
        ? this.options.systemPromptMeta(instructions)
        : undefined;
    // 执行前钩子、固定的会话登记随每次打开会话重新带上：resume / load 回来的会话不带上次的登记
    const meta = mergeSessionMeta(
      this.options.preToolHook?.sessionMeta,
      this.options.sessionMeta,
      model && this.options.modelMeta ? this.options.modelMeta(model) : undefined,
      promptMeta,
    );
    const params = {
      cwd: this.options.cwd,
      mcpServers: [acpHiveMcpServer(this.options.hive)],
      ...(meta ? { _meta: meta } : {}),
    };
    const remember = (sessionId: string) => {
      if (promptMeta && instructions) agent.sessionInstructions.set(sessionId, instructions);
    };
    if (threadId) {
      if (agent.loadedSessions.has(threadId)) {
        if (this.active) this.active.preparing = "session/reuse";
        return { sessionId: threadId, fresh: false };
      }
      // session/resume 不回放历史，优先使用；否则退回 session/load（回放的 session/update 会被忽略）
      const method = agent.capabilities?.sessionCapabilities?.resume
        ? "session/resume"
        : agent.capabilities?.loadSession
          ? "session/load"
          : undefined;
      // 接不上旧会话的 Agent（initialize 里既没有 resume 也没有 load）：这一轮只带了新消息时交给 Bridge 带完整上下文重来，
      // 不悄悄开个看不到房间上下文的新会话
      if (!method && !fullPrompt) {
        throw new AgentSessionInvalidError(
          `${this.options.label} 不能接着进程重启前的会话 ${threadId}，开新会话`,
        );
      }
      if (method) {
        try {
          const resumed = await this.sessionRequest(agent, method, {
            sessionId: threadId,
            ...params,
          });
          await this.ensureSessionMode(agent, threadId, resumed);
          agent.loadedSessions.add(threadId);
          this.rememberModels(agent, threadId, resumed);
          remember(threadId);
          return { sessionId: threadId, fresh: false };
        } catch (error) {
          if (!(error instanceof AcpRpcError)) throw error;
          // 这一轮的提示只带了新消息（续接旧会话用的）：新会话看不到房间上下文，交给 Bridge 带完整上下文重来
          if (!fullPrompt) {
            if (this.active?.preparing) this.active.preparingRpcError = error;
            throw new AgentSessionInvalidError(error.message.slice(0, 240));
          }
          // 恢复期间可能需要先 authenticate，失败阶段以最后实际发送的请求为准。
          this.observe(this.active?.preparing ?? method, agent, undefined, error);
          this.log(
            `[hive] ${this.options.label} 旧会话 ${threadId} 已失效（${error.message}），自动创建新会话继续处理。`,
          );
        }
      }
    }
    const result = await this.sessionRequest(agent, "session/new", params);
    const sessionId = result?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      throw new Error(`${this.options.label} session/new 没有返回会话 ID。`);
    }
    await this.ensureSessionMode(agent, sessionId, result);
    agent.loadedSessions.add(sessionId);
    this.rememberModels(agent, sessionId, result);
    remember(sessionId);
    return { sessionId, fresh: true };
  }

  /** 会话不在 sessionMode 要的模式就切过去；切不了按不重试的错误结束，免得在管不住的模式里跑 */
  private async ensureSessionMode(agent: AgentProcess, sessionId: string, result: any) {
    const permission = this.options.permissionConfig;
    if (permission) {
      const { id, value } = permission;
      const option = (settings: any) =>
        Array.isArray(settings?.configOptions)
          ? settings.configOptions.find((item: { id?: string } | null) => item?.id === id)
          : undefined;
      const current = option(result);
      if (current?.currentValue !== value) {
        try {
          if (!configOptionValues(current).includes(value))
            throw new Error("运行时不支持这个权限选项");
          const updated = await this.request(
            agent,
            "session/set_config_option",
            {
              sessionId,
              configId: id,
              value,
            },
            true,
          );
          if (option(updated)?.currentValue !== value) throw new Error("运行时没有确认权限变更");
        } catch (error) {
          throw new AgentNonRetryableError(
            `${this.options.label} 无法设置 ${id}=${value}（${(error as Error).message}），这一轮没有执行`,
          );
        }
      }
    }
    const mode = this.options.sessionMode;
    if (!mode || result?.modes?.currentModeId === mode) return;
    // 列出的模式里没有它就别切：Kiro 切到不存在的模式也回成功，会话照旧留在原来的模式
    const available: unknown = result?.modes?.availableModes;
    if (
      Array.isArray(available) &&
      available.length > 0 &&
      !available.some((item) => item?.id === mode)
    ) {
      const ids = available.map((item) => item?.id).filter((id) => typeof id === "string");
      throw new AgentNonRetryableError(
        `${this.options.label} 的会话里没有 ${mode} 模式（只有 ${ids.slice(0, 10).join("、")}），权限档位管不住它，这一轮没有执行`,
      );
    }
    try {
      await this.request(agent, "session/set_mode", { sessionId, modeId: mode }, true);
    } catch (error) {
      throw new AgentNonRetryableError(
        `${this.options.label} 没能切到 ${mode} 模式（${(error as Error).message}），权限档位管不住它，这一轮没有执行`,
      );
    }
  }

  /** 打开会话的请求：Agent 说要先登录时，能用 API key 就 authenticate 后重试一次，否则提示人去登录 */
  private async sessionRequest(agent: AgentProcess, method: string, params: unknown): Promise<any> {
    const fixed = this.options.fixedAuth;
    fixed?.check?.();
    try {
      return await this.request(agent, method, params, true);
    } catch (error) {
      this.checkAuthFailure(error);
      const auth = this.options.auth;
      if (!auth || !(error instanceof AcpRpcError) || !isAuthRequired(error)) throw error;
      const methodId = auth.apiKeyMethod;
      if (agent.authenticated || !methodId || !auth.hasApiKey || !offersAuth(agent, methodId)) {
        if (this.active?.preparing) this.active.preparingRpcError = error;
        throw new AgentNonRetryableError(`${this.options.label} 还没有登录：${auth.hint}`);
      }
      this.observe(method, agent, undefined, error);
      this.log(`[hive] ${this.options.label} 未登录账号，改用环境里的 API key 登录（${methodId}）`);
      await this.authenticate(agent, methodId);
      return this.request(agent, method, params, true);
    }
  }

  private async authenticate(agent: AgentProcess, methodId: string) {
    const result = await this.request(agent, "authenticate", { methodId }, true);
    agent.authenticated = true;
    this.useApiKeyAuth = true;
    if (agent.observed)
      agent.observed.authenticated =
        result != null && typeof result === "object" && !Array.isArray(result);
    this.observe("authenticate", agent);
  }

  private ensureAgent(): Promise<AgentProcess> {
    const existing = this.agent;
    if (existing && !existing.dead) return existing.ready.then(() => existing);

    this.options.fixedAuth?.check?.();
    const transport = this.createTransport(this.options.command, this.options.args, {
      ...(this.options.fixedAuth ? { silentStderr: true } : {}),
      cwd: this.options.cwd,
      ...(this.options.diagnostics ? { forwardStderr: false } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    });
    const agent: AgentProcess = {
      transport,
      ...(this.options.diagnostics
        ? { observed: { authenticated: false, settings: new Map() } }
        : {}),
      nextId: 1,
      pending: new Map(),
      loadedSessions: new Set(),
      sessionModels: new Map(),
      sessionEfforts: new Map(),
      sessionInstructions: new Map(),
      hookAllowed: new Set(),
      decided: new Set(),
      retire: false,
      authenticated: false,
      authMethods: [],
      capabilities: undefined,
      steering: false,
      ready: Promise.resolve(),
      initialized: false,
      dead: false,
    };
    this.agent = agent;
    transport.onLine((line) => this.handleLine(agent, line));
    transport.onExit((exit) => this.handleExit(agent, exit));

    agent.ready = (async () => {
      let result: any;
      try {
        result = await this.request(
          agent,
          "initialize",
          {
            protocolVersion: ACP_PROTOCOL_VERSION,
            // 不提供文件系统与终端能力：Agent 用自己的工具，权限由 request_permission 裁决
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "superhive", title: "SuperHive", version: this.clientVersion },
          },
          true,
        );
      } catch (error) {
        this.teardown(agent, error as Error);
        transport.kill();
        throw error;
      }
      if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) {
        const error = new Error(
          `${this.options.label} 的 ACP 协议版本为 ${String(result?.protocolVersion)}，SuperHive 仅支持版本 ${ACP_PROTOCOL_VERSION}。`,
        );
        this.teardown(agent, error);
        transport.kill();
        throw error;
      }
      const hook = this.options.preToolHook;
      if (hook && !hook.supported(result)) {
        // 拦不住改动就不开会话：只读、工作区档靠这个钩子挡写文件，没有它等于完全访问
        const error = new AgentNonRetryableError(hook.unsupported);
        this.teardown(agent, error);
        transport.kill();
        throw error;
      }
      agent.capabilities = result.agentCapabilities ?? {};
      this.observe("initialize", agent);
      agent.authMethods = Array.isArray(result.authMethods) ? result.authMethods : [];
      agent.steering = result._meta?.steering?.supported === true;
      if (this.options.fixedAuth) {
        try {
          await verifyFixedAuth(this.options.fixedAuth, agent.authMethods, async (methodId) => {
            try {
              await this.authenticate(agent, methodId);
            } catch (error) {
              if (this.active?.preparing && error instanceof AcpRpcError)
                this.active.preparingRpcError = error;
              throw error;
            }
          });
          agent.authenticated = true;
        } catch (error) {
          this.teardown(agent, error as Error);
          transport.kill();
          throw error;
        }
      }
      const methodId = this.options.auth?.apiKeyMethod;
      if (this.useApiKeyAuth && methodId && offersAuth(agent, methodId)) {
        try {
          await this.authenticate(agent, methodId);
        } catch (error) {
          this.observe("authenticate", agent, undefined, error);
          // 登录不上时照常握手，打开会话时会再按未登录处理
          this.log(`[hive] ${this.options.label} API key 登录失败：${(error as Error).message}`);
        }
      }
      agent.initialized = true;
    })();
    return agent.ready.then(() => agent);
  }

  private request(
    agent: AgentProcess,
    method: string,
    params: unknown,
    withTimeout: boolean,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<any> {
    if (this.active?.preparing) this.active.preparing = method;
    if (agent.dead) return Promise.reject(new Error(`${this.options.label} 未运行。`));
    const id = agent.nextId++;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { method, resolve, reject };
      if (withTimeout) {
        pending.timer = setTimeout(() => {
          agent.pending.delete(id);
          reject(new RequestTimeoutError(`${this.options.label} ${method}`, timeoutMs));
        }, timeoutMs);
      }
      agent.pending.set(id, pending);
      agent.transport.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private notify(agent: AgentProcess, method: string, params: unknown) {
    agent.transport.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  private respond(agent: AgentProcess, id: unknown, result: unknown) {
    agent.transport.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private respondError(agent: AgentProcess, id: unknown, code: number, message: string) {
    agent.transport.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  private handleLine(agent: AgentProcess, line: string) {
    if (agent.dead) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let message: any;
    try {
      const key = this.options.fixedAuth && this.options.env?.GEMINI_API_KEY;
      // 一些本机接口使用很短的占位 key，不能改写 ACP 的方法、ID 或权限类型。
      message = key
        ? JSON.parse(trimmed, (field, value) =>
            typeof value === "string" &&
            !/^(id|method|sessionId|sessionUpdate|type|kind|optionId|toolCallId)$/.test(field) &&
            (key.length >= 8 || /^(text|message|data|details|description|title)$/.test(field)) &&
            value.includes(key)
              ? value.replaceAll(key, "[redacted]")
              : value,
          )
        : JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === "string") {
      this.handleAgentRequest(agent, message.id, message.method, message.params);
      return;
    }
    if (hasId) {
      const pending = agent.pending.get(message.id);
      if (!pending) return;
      agent.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        // grok 把原因写成字符串 data（Rate limited：API error (status 429 …)…），别的运行时放在 data.message / details
        const data = message.error.data;
        const detail = typeof data === "string" ? data : (data?.message ?? data?.details);
        // 非字符串（比如自带 toString 字段的对象）不能安全转成错误说明。
        const reason =
          typeof message.error.message === "string" ? message.error.message : "未知错误";
        const code = message.error.code;
        pending.reject(
          new AcpRpcError(
            `${this.options.label} ${pending.method}`,
            typeof code === "number"
              ? code
              : this.options.fixedAuth && isAuthStatus(code)
                ? Number(code)
                : undefined,
            `${reason}${typeof detail === "string" && detail ? `：${detail}` : ""}`,
            message.error.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method === "session/update") {
      this.checkHookBypass(agent, message.params);
      this.trackConfigOptions(agent, message.params);
      this.handleUpdate(message.params);
    }
  }

  private handleAgentRequest(agent: AgentProcess, id: unknown, method: string, params: any) {
    const hook = this.options.preToolHook;
    if (hook && method === hook.method) {
      this.handlePreToolHook(agent, hook, id, params);
      return;
    }
    if (method !== "session/request_permission") {
      const answer = this.options.answerRequest?.(method, params);
      if (answer !== undefined) {
        this.respond(agent, id, answer);
        return;
      }
      // 未声明 fs / terminal 能力，其余客户端方法一律不支持
      this.respondError(agent, id, -32601, `SuperHive 不支持的请求：${method}`);
      return;
    }
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
    // 权限请求总是同步答复；回合取消后到达的请求按规范答复 cancelled
    const turn = this.active;
    if (turn?.cancelled && turn.sessionId === sessionId) {
      this.respond(agent, id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const requested: AcpToolCall = params?.toolCall ?? {};
    // 请求里没写的（dsh 只给 toolCallId）用宣布工具调用时的标题、类别和参数补上
    const announced =
      typeof requested.toolCallId === "string" && turn && turn.sessionId === sessionId
        ? turn.toolCalls.get(requested.toolCallId)
        : undefined;
    const toolCall: AcpToolCall = announced ? { ...announced, ...requested } : requested;
    if (typeof toolCall.toolCallId === "string") {
      remember(agent.decided, decidedKey(sessionId, toolCall.toolCallId));
    }
    const hookAllowed =
      typeof toolCall.toolCallId === "string" && agent.hookAllowed.delete(toolCall.toolCallId);
    const decide = this.options.decidePermission ?? decideAcpPermission;
    const decision =
      hookAllowed || this.options.isHiveTool?.(toolCall, { _meta: params?._meta })
        ? "allow"
        : decide(this.options.access ?? "read-only", this.options.cwd, toolCall);
    if (decision === "cancel") {
      this.respond(agent, id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const option = pickPermissionOption(
      Array.isArray(params?.options) ? params.options : [],
      decision,
    );
    // 工作区档超出范围（改工作区外的文件）：不直接拒绝，交给人批；只读档照旧拒绝，完全权限档本来就放行
    const ask =
      decision === "reject" && this.options.access === "workspace" && turn && !turn.settled
        ? turn.requestApproval
        : undefined;
    if (ask) {
      const options: PermissionOption[] = Array.isArray(params?.options) ? params.options : [];
      void ask({
        tool: toolCall.kind ?? "tool",
        summary: truncate(toolCall.title ?? toolCall.kind ?? "未知操作", 300),
        ...(toolCallPaths(toolCall).length
          ? { detail: `涉及：${toolCallPaths(toolCall).slice(0, 5).join("、")}` }
          : {}),
      }).then(
        (allow) => {
          if (!allow && turn) {
            turn.rejected = {
              what: truncate(toolCall.title ?? toolCall.kind ?? "未知操作", 120),
              by: "human",
            };
          }
          const picked = pickPermissionOption(options, allow ? "allow" : "reject");
          this.respond(
            agent,
            id,
            picked
              ? { outcome: { outcome: "selected", optionId: picked.optionId } }
              : { outcome: { outcome: "cancelled" } },
          );
        },
        () => this.respond(agent, id, { outcome: { outcome: "cancelled" } }),
      );
      return;
    }
    if (decision === "reject") {
      const what = truncate(toolCall.title ?? toolCall.kind ?? "unknown", 120);
      if (turn && turn.sessionId === sessionId) turn.rejected = { what, by: "access" };
      this.observe("session/request_permission", agent, sessionId, "permission_denied");
      this.log(
        `[hive] ${this.options.label} 请求的操作超出 --access ${this.options.access ?? "read-only"}，已拒绝：${what}`,
      );
    }
    if (!option) {
      this.respond(agent, id, { outcome: { outcome: "cancelled" } });
      return;
    }
    this.respond(agent, id, { outcome: { outcome: "selected", optionId: option.optionId } });
  }

  /**
   * 执行前钩子：和权限请求同一套裁决。放行的记下 toolCallId（随后的权限请求直接放行）；工作区档超出范围的交给人批，
   * 限时等，等不到、人拒绝都回拒绝，原因写给模型看。钩子总要及时应答：Agent 等超时会当没意见直接执行
   */
  private handlePreToolHook(
    agent: AgentProcess,
    hook: AcpPreToolHook,
    id: unknown,
    params: unknown,
  ) {
    const toolCall = hook.toolCall(params);
    const access = this.options.access ?? "read-only";
    // 收到就记下（不等裁决）：Agent 在钩子答复之后才报工具调用的执行，按行顺序处理不会先看到执行再看到钩子
    const rawSessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
    const sessionId = typeof rawSessionId === "string" ? rawSessionId : this.active?.sessionId;
    if (toolCall?.toolCallId && sessionId) {
      remember(agent.decided, decidedKey(sessionId, toolCall.toolCallId));
    }
    const allow = () => {
      // 权限请求紧跟在钩子后面，只留最近的一批
      if (toolCall?.toolCallId) remember(agent.hookAllowed, toolCall.toolCallId, 256);
      this.respond(agent, id, hook.reply(true));
    };
    if (!toolCall || this.options.isHiveTool?.(toolCall)) {
      allow();
      return;
    }
    if (
      (this.options.decidePermission ?? decideAcpPermission)(access, this.options.cwd, toolCall) ===
      "allow"
    ) {
      allow();
      return;
    }
    const summary = truncate(toolCall.title ?? toolCall.name ?? toolCall.kind ?? "未知操作", 300);
    const turn = this.active;
    const ask =
      access === "workspace" && turn && !turn.settled && !turn.cancelled
        ? turn.requestApproval
        : undefined;
    if (!ask) {
      this.log(
        `[hive] ${this.options.label} 请求的操作超出 --access ${access}，已拒绝：${truncate(summary, 120)}`,
      );
      this.respond(agent, id, hook.reply(false, hookDenyReason(access, this.options.cwd, false)));
      return;
    }
    const paths = toolCallPaths(toolCall);
    let answered = false;
    const answer = (allowed: boolean) => {
      if (answered || agent.dead) return;
      answered = true;
      clearTimeout(timer);
      if (allowed) allow();
      else
        this.respond(agent, id, hook.reply(false, hookDenyReason(access, this.options.cwd, true)));
    };
    const timer = setTimeout(() => answer(false), hook.approvalTimeoutMs);
    timer.unref?.();
    void ask({
      tool: toolCall.kind ?? "tool",
      summary,
      ...(paths.length ? { detail: `涉及：${paths.slice(0, 5).join("、")}` } : {}),
    }).then(answer, () => answer(false));
  }

  /**
   * 运行中兜底：只读、工作区档下 Agent 报了改动类工具（kind 是 edit / delete / move / execute / other）的调用，
   * 这个调用却没经过执行前钩子、也没发权限请求，说明钩子没起作用，档位拦不住它。立刻取消这一轮，
   * 按不重试的错误结束，进程随后结束。grok 先报 tool_call（不带 kind）、再回调钩子、钩子答复后才用
   * tool_call_update 补上 kind 和执行状态；没登记钩子时 tool_call 之后直接是带 kind 的更新。
   * 不认识的工具直接报失败，更新里没有 kind，不算。子 Agent 的工具调用用子 Agent 自己的会话 ID 报，一样检查。
   */
  private checkHookBypass(agent: AgentProcess, params: any) {
    const hook = this.options.preToolHook;
    const turn = this.active;
    if (!hook || !turn || turn.settled || turn.cancelled || !turn.sessionId) return;
    if (turn.process !== agent) return;
    const update = params?.update;
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || typeof update?.toolCallId !== "string") return;
    // 刚宣布的调用（tool_call，还没开始执行）可以带 kind，钩子在它之后才来
    if (update.sessionUpdate === "tool_call") {
      if (update.status === undefined || update.status === "pending") return;
    } else if (update.sessionUpdate !== "tool_call_update") return;
    if (typeof update.kind !== "string" || !HOOK_GUARDED_KINDS.has(update.kind)) return;
    if (agent.decided.has(decidedKey(sessionId, update.toolCallId))) return;
    const access = this.options.access ?? "read-only";
    const what = truncate(
      typeof update.title === "string" && update.title ? update.title : update.kind,
      120,
    );
    this.log(
      `[hive] ${this.options.label} 的工具调用没经过执行前钩子（${update.kind}：${what}，会话 ${sessionId}，调用 ${update.toolCallId}），--access ${access} 拦不住，已中断这一轮`,
    );
    agent.retire = true;
    // 子 Agent 的会话单独取消一次，主会话由 cancelTurn 取消
    if (sessionId !== turn.sessionId) this.notify(agent, "session/cancel", { sessionId });
    this.cancelTurn(
      turn,
      new AgentNonRetryableError(
        `${this.options.label} 的「${what}」没经过执行前钩子，可能已经执行；${access === "workspace" ? "工作区" : "只读"}权限拦不住，已中断这一轮。${hook.remedy}`,
      ),
    );
  }

  private handleUpdate(params: any) {
    const turn = this.active;
    // 只处理当前回合的更新；session/load 回放的历史在回合开始前到达，会被忽略
    if (!turn || turn.settled || !turn.sessionId || params?.sessionId !== turn.sessionId) return;
    const update = params.update;
    if (update?.sessionUpdate === "tool_call") {
      const now = Date.now();
      if (turn.lastToolAt === undefined || now - turn.lastToolAt > PARALLEL_TOOL_GAP_MS)
        turn.toolRounds += 1;
      turn.lastToolAt = now;
    } else if (
      update?.sessionUpdate === "agent_message_chunk" ||
      update?.sessionUpdate === "agent_thought_chunk"
    ) {
      turn.lastToolAt = undefined;
    }
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          this.endThinking(turn);
          turn.segments[turn.segments.length - 1] += update.content.text;
        }
        return;
      case "agent_thought_chunk":
        turn.thinkingStep ??= `thinking:${turn.traceSteps.size}:${Date.now()}`;
        turn.thinking.start(turn.thinkingStep);
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          turn.thinking.append(turn.thinkingStep, update.content.text);
        }
        if (!turn.thinkingReported) {
          turn.thinkingReported = true;
          this.reportProgress(turn, "思考中");
        }
        return;
      case "tool_call": {
        this.endThinking(turn);
        // 工具调用前说的那段话是中途的话，放进执行过程（先过滤内部重试提示，避免噪声进 trace）
        this.sealSegment(turn);
        const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
        if (typeof update.title === "string") turn.toolTitles.set(id, update.title);
        if (id && turn.toolCalls.size < 1024) {
          turn.toolCalls.set(id, {
            toolCallId: id,
            ...(typeof update.title === "string" ? { title: update.title } : {}),
            ...(typeof update.kind === "string" ? { kind: update.kind } : {}),
            ...(Array.isArray(update.locations) ? { locations: update.locations } : {}),
            ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          });
        }
        if (id && turn.traceSteps.size < 1024) {
          const step: TraceStep = {
            id,
            kind: "tool",
            tool: acpToolCategories[update.kind] ?? "other",
            ...(typeof update.kind === "string" ? { name: update.kind } : {}),
            summary: typeof update.title === "string" ? update.title : "",
            status: update.status === "failed" ? "error" : "running",
            startedAt: new Date().toISOString(),
          };
          turn.traceSteps.set(id, step);
          this.traceStep(turn, step);
        }
        this.reportProgress(turn, progressForToolCall(update));
        return;
      }
      case "tool_call_update": {
        // opencode 先以工具名创建调用，执行时才更新为具体命令/路径；标题变化时再上报一次
        const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
        const started = turn.traceSteps.get(id);
        if (started) {
          const finished = update.status === "completed" || update.status === "failed";
          const next: TraceStep = {
            ...started,
            ...(typeof update.title === "string" && update.title ? { summary: update.title } : {}),
            ...(finished
              ? {
                  status: update.status === "failed" ? "error" : "ok",
                  endedAt: new Date().toISOString(),
                }
              : {}),
          };
          if (finished) turn.traceSteps.delete(id);
          else turn.traceSteps.set(id, next);
          if (finished || next.summary !== started.summary) this.traceStep(turn, next);
        }
        if (
          typeof update.title !== "string" ||
          !update.title ||
          turn.toolTitles.get(id) === update.title
        ) {
          return;
        }
        turn.toolTitles.set(id, update.title);
        if (update.status === "in_progress") this.reportProgress(turn, progressForToolCall(update));
        return;
      }
      default:
        return;
    }
  }

  /** Bridge 会将 reason 和 message 分别用于房间、重试上下文和日志。保留错误分类，不转发原始 RPC 数据。 */
  private redactFailure(error: Error): Error {
    if (!this.options.fixedAuth || !this.options.env?.GEMINI_API_KEY) return error;
    if (error instanceof AcpRpcError)
      return new AcpRpcError(error.method, error.code, this.redact(error.reason));
    const message = this.redact(error.message);
    if (message === error.message) return error;
    if (error instanceof AgentUpstreamError)
      return new AgentUpstreamError(
        this.redact(error.reason),
        error.threadId,
        error.kind,
        error.executed,
      );
    if (error instanceof AgentSessionInvalidError)
      return new AgentSessionInvalidError(this.redact(error.reason), error.executed);
    if (error instanceof AgentNonRetryableError) return new AgentNonRetryableError(message);
    if (error instanceof AgentCancelledError) return new AgentCancelledError(message);
    return new Error(message);
  }

  // ACP 可以把同一段文字分成任意多个事件。输出时再检查拼好的正文和过程快照。
  private redact(value: string, streaming = false): string {
    const key = this.options.fixedAuth && this.options.env?.GEMINI_API_KEY;
    if (!key) return value;
    const text = value.replaceAll(key, "[redacted]");
    if (streaming) {
      // 后续快照会带完整正文。暂缓发出末尾可能尚未收齐的密钥。
      for (let n = Math.min(text.length, key.length - 1); n > 0; n--)
        if (text.endsWith(key.slice(0, n))) return text.slice(0, -n);
    }
    return text;
  }

  private traceStep(turn: ActiveTurn, step: TraceStep) {
    try {
      if (this.options.fixedAuth) {
        step = { ...step };
        if (step.text) step.text = this.redact(step.text, step.status === "running");
        if (step.summary) step.summary = this.redact(step.summary);
        if (step.name) step.name = this.redact(step.name);
      }
      turn.onTrace?.(step);
    } catch {
      // 进度回调异常不影响回合
    }
  }

  private sealSegment(turn: ActiveTurn) {
    const rawSaid = turn.segments.at(-1) ?? "";
    const said = (this.options.sanitizeReply?.(rawSaid) ?? rawSaid).trim();
    if (said) {
      const at = new Date().toISOString();
      this.traceStep(turn, {
        id: `text:${turn.segments.length}`,
        kind: "text",
        text: said,
        startedAt: at,
        endedAt: at,
      });
      turn.segments.push("");
    } else if (rawSaid.trim()) {
      // 这一段只有被过滤掉的内部提示：清空以免污染后续回复
      turn.segments[turn.segments.length - 1] = "";
    }
  }

  private endThinking(turn: ActiveTurn) {
    if (!turn.thinkingStep) return;
    turn.thinking.end(turn.thinkingStep);
    turn.thinkingStep = undefined;
  }

  private reportProgress(turn: ActiveTurn, progress: string | undefined) {
    if (!progress || !turn.onProgress) return;
    try {
      turn.onProgress(this.redact(progress));
    } catch {
      // 进度回调异常不影响回合
    }
  }

  private handleExit(agent: AgentProcess, exit: StdioExit) {
    // close() 或握手失败时已经收尾过
    if (agent.dead) return;
    let error: Error;
    if ((exit.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      error = Object.assign(
        new Error(
          `找不到 ${this.options.label} 命令 “${this.options.command}”。请先安装 CLI 并完成登录或模型配置。`,
        ),
        { code: "ENOENT" },
      );
    } else {
      const detail = exit.error
        ? this.redact(exit.error.message)
        : `code=${exit.code ?? "null"}${exit.signal ? `, signal=${exit.signal}` : ""}`;
      // 最能说明原因的那行放在最前（调用详情只显示开头几百字），后面再附 stderr 末尾；日志里有完整的 stderr
      const stderr = this.options.fixedAuth ? "" : exit.stderr;
      const headline = stderrHeadline(stderr);
      const tail = stderr.trim().slice(-1_000);
      const rest = tail && tail !== headline ? `\n${tail}` : "";
      error = new Error(
        `${this.options.label} 意外退出（${detail}）${headline ? `：${headline}` : "。"}${rest}`,
      );
    }
    this.teardown(agent, error);
  }

  /** 进程失效：拒绝所有挂起请求和进行中的回合，下次 reply 会重新启动并恢复会话 */
  private teardown(agent: AgentProcess, error: Error) {
    agent.dead = true;
    if (this.agent === agent) this.agent = undefined;
    for (const pending of agent.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    agent.pending.clear();
    const turn = this.active;
    if (turn && turn.process === agent) {
      this.finishTurn(turn, turn.cancelled ? this.cancelledError(turn) : error);
    }
  }
}

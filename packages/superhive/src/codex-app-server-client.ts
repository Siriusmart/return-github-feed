import { UsageAccumulator, codexBuckets, codexUsageKey } from "./usage.js";
import { ThinkingTrace, isHiveProgress, redactTrace, TRACE_TEXT_MAX } from "./trace.js";
import type { AgentUsage, TraceStep } from "./hive-protocol.js";
import { codexStartupFailure, isMissingCodexThread } from "./codex-errors.js";
import { codexQuota, codexQuotaReporter } from "./quota.js";
import { CodexRequests, declinedRequest } from "./codex-requests.js";
import { classifyCodex } from "./failure.js";
import { createRequire } from "node:module";
import {
  CODEX_HIVE_TOOLS_APPROVAL_OVERRIDE,
  codexHiveMcpEnv,
  codexHiveMcpOverrides,
  type HiveMcpConnection,
} from "./hive-mcp-config.js";
import { codexMcpDisableOverrides, readAgentSettings } from "./mcp-servers.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentSessionInvalidError,
  classifiedFailure,
  AgentNonRetryableError,
  AgentTransientError,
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

/**
 * 基于常驻 `codex app-server` 进程（stdio 上的换行分隔 JSON-RPC）的 Codex Responder。
 * 它支持：
 * - 向进行中的回合注入新消息（turn/steer）
 * - 中断回合（turn/interrupt）
 * - 流式进度（item/started 通知）
 */

export type AppServerExit = StdioExit;
export type AppServerTransport = StdioTransport;
export type AppServerTransportFactory = StdioTransportFactory;

export type CodexAppServerResponderOptions = {
  command: string;
  cwd: string;
  hive: HiveMcpConnection;
  access?: AgentAccessMode;
  model?: string;
  log?: (message: string) => void;
  /** 本机 Hive Server 写入的 Agent 设置文件：关闭勾选掉的 MCP，改动在下一轮换新的 app-server 进程生效 */
  settingsFile?: string;
};

export type CodexAppServerResponderDependencies = {
  /** 自定义传输（测试用）；默认 spawn 真实的 codex 进程 */
  createTransport?: AppServerTransportFactory;
  /** 握手类请求（initialize / thread / turn start / steer 等）的超时，默认 60s */
  requestTimeoutMs?: number;
  /** 发出 turn/interrupt 后等待 turn/completed 的宽限时间，默认 10s */
  interruptGraceMs?: number;
  /** initialize 中上报的客户端版本 */
  clientVersion?: string;
  /** 空闲多久关掉 app-server（下次被叫到再拉起，线程照常续接），默认 10 分钟；0 表示不关 */
  idleTimeoutMs?: number;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_EARLY_NOTIFICATIONS = 512;
/** 每个用过的房间都有一个 app-server：空闲这么久就关掉，免得 Agent 挂着一堆进程占内存 */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

function idleText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}
/** 这几种条目不算「执行了工具」；没见过的类型一律按工具算（宁可不自动重跑） */
const NON_TOOL_ITEMS = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "contextCompaction",
]);
const TURN_NOTIFICATIONS = new Set([
  "turn/started",
  "model/rerouted",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "thread/tokenUsage/updated",
  "turn/completed",
]);
const DEFAULT_INTERRUPT_GRACE_MS = 10_000;

function packageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require("../package.json") as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * 沙箱与审批策略。codex 0.162 起 approval_policy="untrusted" 已不再被接受（进程直接报错退出）。
 * - 只读：on-request，模型若申请越权，本客户端一律拒绝，仍保持只读；
 * - 工作区：on-request，沙箱外的操作（联网、写工作区外的文件）由 Codex 申请，转给人批；
 * - 完全权限：never，不申请。
 */
function codexAccess(access: AgentAccessMode = "read-only") {
  if (access === "workspace") {
    return { sandbox: "workspace-write", approvalPolicy: "on-request" } as const;
  }
  if (access === "full") {
    return { sandbox: "danger-full-access", approvalPolicy: "never" } as const;
  }
  return { sandbox: "read-only", approvalPolicy: "on-request" } as const;
}

/** app-server 返回的 JSON-RPC 错误 */
export class AppServerRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`Codex app-server ${method} 失败：${message}`);
    this.name = "AppServerRpcError";
  }
}

/** 请求在超时时间内没有响应 */
class RequestTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Codex app-server ${method} 超时（${timeoutMs}ms）。`);
    this.name = "CodexRequestTimeoutError";
  }
}

/** Explicit capability rejection only. It is not permission to try a different protocol. */
export class CodexAppServerUnsupportedError extends AgentNonRetryableError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexAppServerUnsupportedError";
  }
}

export function isAppServerUnsupported(error: unknown): boolean {
  return error instanceof CodexAppServerUnsupportedError;
}

export const spawnAppServerTransport: AppServerTransportFactory = spawnStdioTransport;

type PendingRequest = {
  method: string;
  /** 在读取到响应的同一时刻同步调用，避免与紧随其后的通知产生竞态 */
  onResult?: ((result: any) => void) | undefined;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type Session = {
  transport: AppServerTransport;
  nextId: number;
  pending: Map<number, PendingRequest>;
  /** 本进程已加载（start/resume 过）的线程，避免重复 resume */
  loadedThreads: Set<string>;
  /** 续接时旧用量可能紧跟在 thread/resume 响应后，此时尚未创建本轮。 */
  resuming?: { threadId: string; usageKeys: Set<string> };
  openAIThreads: Set<string>;
  modelDefaults?: Map<string, string>;
  defaultModel?: string;
  quotaReadAt?: number;
  quotaReaders: number;
  ready: Promise<void>;
  initialized: boolean;
  dead: boolean;
  /** 启动这个进程时关闭的 MCP；设置变了就换新进程 */
  mcpDisabled: string;
  /** app-server 报的 hive MCP 启动状态（mcpServer/startupStatus/updated），每一轮开始时转告 Bridge */
  hiveMcp?: { status: "connected" | "unavailable"; detail?: string };
};

type AgentMessage = { text: string; phase: string | null };

type ActiveTurn = {
  session?: Session;
  threadId: string;
  turnId?: string;
  /** 这一轮已经开始执行工具（命令、改文件、MCP 调用……）：会话坏了也不能自动重跑 */
  toolStarted?: boolean;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: string) => void) | undefined;
  onTrace?: ((step: TraceStep) => void) | undefined;
  onHiveTools?: AgentReplyInput["onHiveTools"];
  quota: ReturnType<typeof codexQuotaReporter>;
  requests: CodexRequests;
  /** 已开始的执行过程条目（按 item id），完成时据此补全 */
  traceSteps: Map<string, TraceStep>;
  /** 推理摘要：按条目 id 累积成思考正文 */
  thinking: ThinkingTrace;
  /** 每个推理条目当前写到第几段摘要（换段时空一行） */
  summaryIndex: Map<string, number>;
  /** turn/start 的应答才确认本轮 ID；resume 可能在这之前回放上一轮的通知。 */
  early: Array<{ method: string; params: any }>;
  earlySize: number;
  messages: Map<string | symbol, AgentMessage>;
  draft?: { id: string; startedAt: string; preview?: string; length: number; reportedAt: number };
  reasoningReported: boolean;
  /** 这一轮里出现过 contextCompaction：交给 Bridge，下一轮改发全量成员和白板 */
  compacted?: boolean;
  cancelled: boolean;
  interruptSent: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
  resolve: (reply: AgentReply) => void;
  reject: (error: Error) => void;
  settled: boolean;
  usage: UsageAccumulator;
  previousUsageKey: string | undefined;
  resumedUsageKeys: Set<string> | undefined;
  usageSequence: number;
  onUsage?: ((usage: AgentUsage) => void) | undefined;
};

/** 冷续接可能回放多个旧回合，不能把最先到达的旧通知直接当作最近一轮。 */
function rememberResumedUsage(keys: Set<string>, total: unknown) {
  if (keys.size >= MAX_EARLY_NOTIFICATIONS) return;
  const key = codexUsageKey(total);
  if (key) keys.add(key);
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function progressForItem(item: any, turn: ActiveTurn): string | undefined {
  switch (item?.type) {
    case "commandExecution":
      return typeof item.command === "string" && item.command
        ? `执行命令：${truncate(item.command, 80)}`
        : "执行命令";
    case "fileChange": {
      const path = Array.isArray(item.changes) ? item.changes[0]?.path : undefined;
      return typeof path === "string" && path ? `修改文件：${path}` : "修改文件";
    }
    case "mcpToolCall":
      return `调用工具：${item.server}.${item.tool}`;
    case "webSearch":
      return "搜索网页";
    case "contextCompaction":
      return "压缩上下文";
    case "reasoning":
      if (turn.reasoningReported) return undefined;
      turn.reasoningReported = true;
      return "思考中";
    default:
      return undefined;
  }
}

/** Codex 条目对应的执行过程一步；不展示的条目（用户消息、最终回复等）返回 undefined */
function traceForItem(item: any, startedAt: string): TraceStep | undefined {
  if (typeof item?.id !== "string") return undefined;
  const base = { id: item.id, startedAt };
  switch (item.type) {
    case "commandExecution":
      return {
        ...base,
        kind: "tool",
        tool: "command",
        name: "command",
        summary: typeof item.command === "string" ? item.command : "",
        status: "running",
      };
    case "fileChange": {
      const paths = Array.isArray(item.changes)
        ? item.changes
            .map((change: any) => change?.path)
            .filter((path: unknown) => typeof path === "string")
        : [];
      return {
        ...base,
        kind: "tool",
        tool: "write",
        name: "fileChange",
        summary: paths.length > 1 ? `${paths[0]} 等 ${paths.length} 个文件` : (paths[0] ?? ""),
        status: "running",
      };
    }
    case "mcpToolCall":
      return {
        ...base,
        kind: "tool",
        tool: item.server === "hive" ? "collaboration" : "other",
        name: `${item.server}.${item.tool}`,
        ...(isHiveProgress(`${item.server}.${item.tool}`, item.arguments)
          ? { hiveProgress: true as const }
          : {}),
        summary: `${item.server}.${item.tool}`,
        status: "running",
      };
    case "webSearch":
      return {
        ...base,
        kind: "tool",
        tool: "search",
        name: "webSearch",
        summary: typeof item.query === "string" ? item.query : "",
        status: "running",
      };
    case "reasoning":
      return { ...base, kind: "thinking", status: "running" };
    // 用户消息、回复正文另有处理；压缩上下文没有副作用
    case "userMessage":
    case "agentMessage":
    case "contextCompaction":
      return undefined;
    default:
      // 认不出的条目（动态工具、协作、图片……）照样列出来，并按「可能有副作用」处理
      return {
        ...base,
        kind: "tool",
        tool: "other",
        name: typeof item.type === "string" ? item.type : "item",
        summary: typeof item.type === "string" ? item.type : "",
        status: "running",
      };
  }
}

function traceStatus(item: any): NonNullable<TraceStep["status"]> {
  if (item?.status === "failed" || item?.status === "declined") return "error";
  if (typeof item?.exitCode === "number" && item.exitCode !== 0) return "error";
  return "ok";
}

function visibleMessage(item: any): boolean {
  const display = item.moderation?.display;
  return item.delivery == null && (display == null || display.mode === "show");
}

/** 终态可能修正同一条消息的可见性和阶段。先撤掉旧版本，即使新版本不能展示。 */
function recordMessage(turn: ActiveTurn, item: any): AgentMessage | undefined {
  if (item?.type !== "agentMessage") return;
  const id = typeof item.id === "string" && item.id ? item.id : Symbol();
  turn.messages.delete(id);
  if (
    typeof item.text !== "string" ||
    !visibleMessage(item) ||
    (item.phase != null && typeof item.phase !== "string")
  )
    return;
  const message = { text: item.text, phase: item.phase ?? null };
  turn.messages.set(id, message);
  return message;
}

/** 只有未标注阶段的旧模型可以用普通消息兜底；进度和部分答案不能交付。 */
function pickReplyText(messages: AgentMessage[]): string {
  const final = messages.filter((message) => message.phase === "final_answer").at(-1);
  if (final) return final.text.trim();
  const last = messages.filter((message) => message.text.trim()).at(-1);
  return last?.phase === null ? last.text.trim() : "";
}

function textInput(text: string) {
  return [{ type: "text", text, text_elements: [] }];
}

export class CodexAppServerResponder implements AgentResponder {
  private session: Session | undefined;
  private readonly idleTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | undefined;
  /** thread/start、thread/resume 返回的实际模型，用于用量归属 */
  private readonly threadModels = new Map<string, string>();
  /** CLI 进程空闲回收后仍保留每个线程最后一个累计值。 */
  private readonly threadUsage = new Map<string, string>();
  /** thread/start、thread/resume 返回的思考强度（null：配置里没设，按模型默认） */
  private readonly threadEfforts = new Map<string, string | null>();
  /** 这一轮之前用 turn/start 改过思考强度、还没改回去的会话 */
  private readonly effortChanged = new Set<string>();
  private active: ActiveTurn | undefined;
  private executionUncertain = false;
  private readonly log: (message: string) => void;
  private readonly createTransport: AppServerTransportFactory;
  private readonly requestTimeoutMs: number;
  private readonly interruptGraceMs: number;
  private readonly clientVersion: string;

  constructor(
    private readonly options: CodexAppServerResponderOptions,
    dependencies: CodexAppServerResponderDependencies = {},
  ) {
    this.log = options.log ?? console.warn;
    this.createTransport = dependencies.createTransport ?? spawnAppServerTransport;
    this.requestTimeoutMs = dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.interruptGraceMs = dependencies.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.idleTimeoutMs = dependencies.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.clientVersion = dependencies.clientVersion ?? packageVersion();
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    if (input.signal?.aborted) throw new AgentCancelledError();
    if (this.executionUncertain)
      throw new AgentNonRetryableError(
        "上次 Codex 执行结果尚未确认，当前会话已锁定；请核对执行与工具进程，不能直接重放任务。",
      );
    if (this.active)
      throw new AgentTransientError("Codex 已有进行中的回合，未发送新的执行请求；稍后自动重试。");

    // 先占位，防止并发调用在握手期间重复进入
    const placeholder = { settled: false } as ActiveTurn;
    this.active = placeholder;
    let threadId: string;
    let session: Session;
    let effort: string | undefined;
    let prompt = input.prompt;
    let confirmStart: (() => void) | undefined;
    try {
      this.cancelIdleRetire();
      this.retireSessionIfMcpChanged();
      session = await this.ensureSession();
      this.throwIfAborted(input.signal);
      threadId = await this.openThread(session, input);
      this.throwIfAborted(input.signal);
      effort = input.effort;
      if (!effort && this.effortChanged.has(threadId)) {
        const model = input.model ?? this.options.model ?? this.threadModels.get(threadId);
        effort =
          this.threadEfforts.get(threadId) ??
          (model ? (await this.defaultEfforts(session)).get(model) : undefined);
        this.throwIfAborted(input.signal);
        if (!effort) {
          // 传 null 也会保留上次的 effort。只在无法确定默认值时，用原模型从磁盘恢复同一线程。
          if (!this.threadModels.get(threadId) && !this.options.model) {
            throw new AgentNonRetryableError(
              "Codex 没有返回原模型，无法恢复默认思考强度。请在 Agent 设置中指定思考强度。",
            );
          }
          this.log("[hive] 模型没有公布默认思考强度，重新续接同一会话以恢复 CLI 设置。");
          this.teardown(session, new Error("恢复 Codex 默认思考强度"));
          session.transport.kill();
          session = await this.ensureSession();
          this.throwIfAborted(input.signal);
          threadId = await this.openThread(session, input);
        }
      }
      if (input.instructionsChanged && input.threadId === threadId) {
        this.throwIfAborted(input.signal);
        prompt = await this.updateInstructions(session, threadId, input);
        this.throwIfAborted(input.signal);
      }
      input.onSession?.(threadId);
      input.onRuntimeEvent?.({ kind: "capabilities", usage: true });
      // 启动期间的 MCP 通知可能早于当前回合。
      if (session.hiveMcp) input.onHiveTools?.(session.hiveMcp.status, session.hiveMcp.detail);
      this.throwIfAborted(input.signal);
      if (input.beforeTurnStart) {
        confirmStart = await input.beforeTurnStart();
        this.throwIfAborted(input.signal);
      }
    } catch (error) {
      if (this.active === placeholder) {
        this.active = undefined;
        this.scheduleIdleRetire();
      }
      if (error instanceof AgentCancelledError || error instanceof AgentSessionInvalidError) {
        throw error;
      }
      throw codexStartupFailure("app-server 会话准备", error);
    }

    return new Promise<AgentReply>((resolve, reject) => {
      const previousUsageKey = this.threadUsage.get(threadId);
      const turn: ActiveTurn = {
        session,
        threadId,
        signal: input.signal,
        onProgress: input.onProgress,
        onTrace: input.onTrace,
        onHiveTools: input.onHiveTools,
        quota: codexQuotaReporter(input.onQuota),
        requests: new CodexRequests(
          this.options.access === "workspace",
          input.requestApproval,
          input.askHuman,
        ),
        traceSteps: new Map(),
        thinking: new ThinkingTrace((step) => this.emitTrace(turn, step)),
        summaryIndex: new Map(),
        early: [],
        earlySize: 0,
        messages: new Map(),
        reasoningReported: false,
        cancelled: false,
        interruptSent: false,
        settled: false,
        resolve,
        reject,
        usage: new UsageAccumulator(),
        previousUsageKey,
        resumedUsageKeys:
          !previousUsageKey && session.resuming?.threadId === threadId
            ? session.resuming.usageKeys
            : undefined,
        usageSequence: 0,
        onUsage: input.onUsage,
      };
      delete session.resuming;
      this.active = turn;

      const onAbort = () => {
        turn.cancelled = true;
        turn.requests.clear();
        this.sendInterrupt(turn);
        // Only a terminal event acknowledges stop; an elapsed grace period is not proof.
        turn.graceTimer = setTimeout(() => {
          this.finishTurn(
            turn,
            new AgentExecutionUncertainError(
              "Codex 停止请求尚未收到结束确认，执行结果未知；禁止自动重放。",
            ),
          );
        }, this.interruptGraceMs);
      };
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

      const params: Record<string, unknown> = { threadId, input: textInput(prompt) };
      // turn/start 能按轮指定模型：Agent 设置里改的、「换个模型重试」选的都在这里生效。
      // 指定后会一直沿用到这个会话的后续回合，所以没指定时显式传回会话原来的模型，「换个模型重试」才只管这一次
      const model = input.model ?? this.options.model ?? this.threadModels.get(threadId);
      if (model) params.model = model;
      if (model) turn.usage.setModel(model);
      if (effort) params.effort = effort;
      // 用量里记下这一轮实际的强度：传了就是传的；没传、会话也没被改过时是会话原来的（Codex 按配置定的，
      // 没配是 null、按模型默认，不知道是哪一档就不记），网页拿它对照「跟随 CLI」读出来的档位
      turn.usage.setEffort(effort ?? this.threadEfforts.get(threadId));
      const onResult = (result: any) => {
        const turnId = result?.turn?.id;
        if (typeof turnId !== "string" || !turnId) {
          this.finishTurn(
            turn,
            new AgentExecutionUncertainError("Codex turn/start 返回缺少回合标识，执行结果未知。"),
          );
          return;
        }
        if (turn.settled || this.active !== turn) return;
        turn.turnId = turnId;
        // 只有请求被接受后才改变基线的恢复状态。显式传过模型默认值后，换模型也要重新取默认值。
        if (effort && effort !== this.threadEfforts.get(threadId)) this.effortChanged.add(threadId);
        else this.effortChanged.delete(threadId);
        for (const event of turn.early) {
          this.handleNotification(event.method, event.params);
          if (turn.settled) return;
        }
        turn.early.length = 0;
        // 先让本轮的真实工具步骤排入写盘队列，再清除启动保护。旧轮事件始终不进入 trace。
        confirmStart?.();
        if (turn.cancelled) this.sendInterrupt(turn);
        // 只在官方线程、已有进程上读；不阻塞请求，通知先到时不能被较早的快照覆盖。
        if (
          input.onQuota &&
          session.openAIThreads.has(threadId) &&
          !turn.cancelled &&
          Date.now() - (session.quotaReadAt ?? 0) >= 300_000
        ) {
          session.quotaReadAt = Date.now();
          void this.request(
            session,
            "account/rateLimits/read",
            { threadId, excludeResetCreditDetails: true },
            true,
            // 同一批输出的下一行可能就是 turn/completed。读取应答时同步合并，不能等到 Promise 回调。
            (reply) =>
              this.reportQuota(
                turn,
                reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits,
                "fill",
              ),
          ).catch(() => undefined);
        }
      };
      this.request(session, "turn/start", params, true, onResult).then(
        () => undefined,
        (error) => {
          // JSON-RPC 明确拒绝了请求本身，且未见执行事件。resume 返回的上轮用量不代表已开始。
          if (
            error instanceof AppServerRpcError &&
            [-32600, -32601, -32602].includes(error.code ?? 0) &&
            !turn.early.some((event) => event.method !== "thread/tokenUsage/updated")
          ) {
            this.finishTurn(
              turn,
              new AgentNonRetryableError(
                `Codex 拒绝了本轮请求（错误码 ${error.code}），请检查 CLI 版本、模型和思考强度。`,
              ),
            );
            return;
          }
          this.finishTurn(
            turn,
            new AgentExecutionUncertainError(
              "Codex turn/start 已发送但未取得可信执行结果，可能仍在运行；禁止自动重放。",
            ),
          );
        },
      );
    });
  }

  async steer(prompt: string): Promise<boolean> {
    const turn = this.active;
    const session = this.session;
    if (!turn || turn.settled || !turn.turnId || turn.cancelled || !session || session.dead) {
      return false;
    }
    try {
      const result = await this.request(
        session,
        "turn/steer",
        { threadId: turn.threadId, expectedTurnId: turn.turnId, input: textInput(prompt) },
        true,
      );
      if (result?.turnId !== turn.turnId) throw new Error("引导回执的回合不匹配");
    } catch (error) {
      if (error instanceof AppServerRpcError) return false;
      const uncertain = new AgentExecutionUncertainError(
        "Codex turn/steer 已发送但未确认是否接收；不能将同一消息退回队列重放。",
      );
      this.finishTurn(turn, uncertain);
      throw uncertain;
    }
    // 同一批数据可以同时带来回合结束和追加回执，Bridge 的 await 可能尚未恢复。
    if (turn.settled || this.active !== turn)
      throw new AgentExecutionUncertainError("追加输入与回合结束同时到达，无法确认是否处理。", {
        settled: true,
      });
    return true;
  }

  /** 房主手动刷新。只读账号级快照，不创建线程，也不提交用户消息。 */
  async refreshQuota() {
    if (this.active || this.executionUncertain) return;
    const session = await this.ensureSession();
    session.quotaReaders++;
    try {
      if (this.active || (session.loadedThreads.size && !session.openAIThreads.size)) return;
      const reply = await this.request(
        session,
        "account/rateLimits/read",
        { excludeResetCreditDetails: true },
        true,
      );
      if (this.active || this.session !== session) return;
      const at = new Date().toISOString();
      return codexQuota(reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits).map((reading) => ({
        ...reading,
        at,
      }));
    } finally {
      // 页面超时重试时，前一次查询可能还在等 CLI；最后一个读者才回收查询专用进程。
      session.quotaReaders--;
      if (!session.quotaReaders && !this.active && this.session === session) {
        if (!session.loadedThreads.size) await this.close();
        else this.scheduleIdleRetire();
      }
    }
  }

  async close(): Promise<void> {
    this.cancelIdleRetire();
    const session = this.session;
    if (!session) return;
    this.teardown(session, new Error("Codex app-server 已关闭。"));
    session.transport.kill();
  }

  private throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new AgentCancelledError();
  }

  private sendInterrupt(turn: ActiveTurn) {
    const session = turn.session;
    if (turn.interruptSent || !turn.turnId || !session || session.dead) return;
    turn.interruptSent = true;
    this.request(
      session,
      "turn/interrupt",
      { threadId: turn.threadId, turnId: turn.turnId },
      true,
    ).catch(() => this.log("[hive] Codex turn/interrupt 未获确认，仍需等待可信结束事件。"));
  }

  private finishTurn(turn: ActiveTurn, outcome: AgentReply | Error) {
    if (turn.settled) return;
    if (turn.onTrace) turn.thinking.endAll();
    turn.settled = true;
    turn.requests.clear();
    if (turn.graceTimer) clearTimeout(turn.graceTimer);
    if (this.active === turn) {
      this.active = undefined;
      this.scheduleIdleRetire();
    }
    // 有可信终态的（回合报告失败、被中断）会话没坏，不锁；没有终态的要等人核对
    if (outcome instanceof AgentExecutionUncertainError && !outcome.settled)
      this.executionUncertain = true;
    // 成功、失败、停止都交出已观测到的用量
    const history = turn.resumedUsageKeys;
    const lastKey =
      turn.usage.lastRequestId ?? (history?.size === 1 ? history.values().next().value : undefined);
    // 没有累计读数时使用的本轮序号不能当作下次续接的基线。
    if (lastKey?.startsWith("update-")) this.threadUsage.delete(turn.threadId);
    else if (lastKey) this.threadUsage.set(turn.threadId, lastKey);
    const usage = turn.usage.finish(history);
    try {
      turn.onUsage?.(usage);
    } catch {
      // 用量回调异常不影响回合
    }
    if (outcome instanceof Error) turn.reject(outcome);
    else
      turn.resolve({
        ...outcome,
        ...(usage.requests > 0 ? { usage } : {}),
        ...(turn.compacted ? { compacted: true } : {}),
      });
  }

  /**
   * thread/resume 传了 developerInstructions 仍会回放旧的开发者消息，已加载的线程更不会再 resume。
   * 在 turn/start 前用同一角色更新一次。这里只能放 Bridge 的规则，绝不能把聊天正文提到开发者级。
   */
  private async updateInstructions(
    session: Session,
    threadId: string,
    input: AgentReplyInput,
  ): Promise<string> {
    const text = `以下为最新的完整工作规则，替换旧规则。之前记录的主 Agent 身份和 review 人选已失效。\n${input.instructions}`;
    try {
      await this.request(
        session,
        "thread/inject_items",
        {
          threadId,
          items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }],
        },
        true,
      );
      return input.prompt;
    } catch (error) {
      // 旧 CLI 明确不认识该方法时保留原会话和原有补发方式。超时或其他错误不能当成不支持。
      const unsupported =
        error instanceof AppServerRpcError &&
        (error.code === -32601 ||
          (error.code === -32600 &&
            error.message.includes("unknown variant `thread/inject_items`")));
      if (!unsupported) throw error;
      this.log(
        "[hive] 当前 Codex 不支持更新开发者指令，已在本轮提示中补发。旧身份若仍生效，请在成员菜单选择「换新会话」。",
      );
      return `<updated_rules>\n${text}\n</updated_rules>\n\n${input.prompt}`;
    }
  }

  private async openThread(session: Session, input: AgentReplyInput): Promise<string> {
    delete session.resuming;
    const access = codexAccess(this.options.access);
    const common: Record<string, unknown> = {
      cwd: this.options.cwd,
      sandbox: access.sandbox,
      approvalPolicy: access.approvalPolicy,
      developerInstructions: input.instructions,
    };
    // 会话按启动时的模型开（记作会话原来的模型）；这一轮要换的模型在 turn/start 里指定，
    // 这样「换个模型重试」碰上新开的会话，之后的回合也能回到原来的模型
    if (this.options.model) common.model = this.options.model;

    if (input.threadId) {
      if (session.loadedThreads.has(input.threadId)) return input.threadId;
      // resume 默认会带回上一次临时选的模型和强度。显式给原模型，让 CLI 重新应用配置。
      const model =
        this.options.model ??
        this.threadModels.get(input.threadId) ??
        (await this.configuredModel(session));
      if (model) common.model = model;
      this.throwIfAborted(input.signal);
      try {
        session.resuming = { threadId: input.threadId, usageKeys: new Set() };
        const result = await this.request(
          session,
          "thread/resume",
          { threadId: input.threadId, ...common, excludeTurns: true },
          true,
        );
        const threadId = input.threadId;
        if (result?.thread?.id !== threadId)
          throw new AgentNonRetryableError("Codex 续接返回的会话不匹配，未发送本轮请求。");
        session.loadedThreads.add(threadId);
        if (result?.modelProvider === "openai") session.openAIThreads.add(threadId);
        if (typeof result?.model === "string") this.threadModels.set(threadId, result.model);
        this.rememberThreadEffort(threadId, result);
        return threadId;
      } catch (error) {
        delete session.resuming;
        // 旧会话不存在、或恢复时文件坏了：还没发执行请求，直接开新会话
        if (!(error instanceof AppServerRpcError) || !isMissingCodexThread(error)) {
          throw error;
        }
        // 这一轮的提示只带了新消息（续接旧会话用的）：新会话看不到房间上下文，交给 Bridge 带完整上下文重来
        if (!input.refreshInstructions || input.preventSessionReset) {
          throw new AgentSessionInvalidError(redactTrace(truncate(error.message, 240)));
        }
        if (!this.options.model) delete common.model;
        this.log("[hive] Codex 旧会话恢复不了，在发送执行请求前创建新会话。");
      }
    }

    const result = await this.request(session, "thread/start", common, true);
    const threadId = result?.thread?.id;
    if (typeof threadId !== "string" || !threadId) {
      throw new Error("Codex app-server thread/start 没有返回线程 ID。");
    }
    session.loadedThreads.add(threadId);
    this.threadUsage.delete(threadId);
    if (result.modelProvider === "openai") session.openAIThreads.add(threadId);
    if (typeof result?.model === "string") this.threadModels.set(threadId, result.model);
    this.rememberThreadEffort(threadId, result);
    return threadId;
  }

  private rememberThreadEffort(threadId: string, result: any): void {
    const effort = result?.reasoningEffort;
    this.threadEfforts.set(threadId, typeof effort === "string" && effort ? effort : null);
    this.effortChanged.delete(threadId);
  }

  /** Bridge 自己也重启过时没有内存基线。只取当前工作目录的模型名，不记录配置正文。 */
  private async configuredModel(session: Session): Promise<string | undefined> {
    try {
      const { config } = await this.request(
        session,
        "config/read",
        { cwd: this.options.cwd, includeLayers: false },
        true,
      );
      if (typeof config?.model === "string" && config.model) return config.model;
      if (config?.model === null) {
        await this.defaultEfforts(session);
        return session.defaultModel;
      }
    } catch {
      // 旧 CLI 没有 config/read 时仍可按原有行为续接。
    }
    return undefined;
  }

  private async defaultEfforts(session: Session): Promise<Map<string, string>> {
    if (session.modelDefaults) return session.modelDefaults;
    const defaults = new Map<string, string>();
    try {
      const result = await this.request(session, "model/list", { includeHidden: true }, true);
      for (const item of Array.isArray(result?.data) ? result.data : []) {
        if (item?.isDefault && typeof item.model === "string") session.defaultModel = item.model;
        const effort = item?.defaultReasoningEffort;
        if (typeof effort !== "string" || !effort) continue;
        for (const name of [item?.model, item?.id])
          if (typeof name === "string" && name) defaults.set(name, effort);
      }
      session.modelDefaults = defaults;
    } catch {
      // 未知的模型和暂时拿不到列表时都交给 CLI 重新读取配置。
    }
    return defaults;
  }

  private mcpDisabled(): string[] {
    return readAgentSettings(this.options.settingsFile).mcpDisabled;
  }

  private cancelIdleRetire(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** 回合结束后开始计时：一直没人叫就关掉 app-server，下次 reply 重新拉起并 thread/resume 续接 */
  private scheduleIdleRetire(): void {
    this.cancelIdleRetire();
    if (this.idleTimeoutMs <= 0 || !this.session || this.session.dead) return;
    this.idleTimer = setTimeout(() => this.retireIdleSession(), this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private retireIdleSession(): void {
    this.idleTimer = undefined;
    const session = this.session;
    // 期间又有回合或请求在跑（比如正在引导）：不动，等它结束再重新计时
    if (!session || session.dead || this.active) return;
    if (session.pending.size > 0) {
      this.scheduleIdleRetire();
      return;
    }
    this.log(
      `[hive] Codex app-server 已空闲 ${idleText(this.idleTimeoutMs)}，先关掉；下次被叫到再启动并续接会话`,
    );
    this.teardown(session, new Error("Codex app-server 空闲已关闭"));
    session.transport.kill();
  }

  /** MCP 勾选变了：app-server 只在启动时读配置，空闲时换一个新进程（线程照常续接） */
  private retireSessionIfMcpChanged(): void {
    const session = this.session;
    if (!session || session.dead || session.mcpDisabled === this.mcpDisabled().join(",")) return;
    this.log("[hive] MCP 设置已变更，重启 Codex app-server 以加载新的工具");
    this.teardown(session, new Error("MCP 设置已变更"));
    session.transport.kill();
  }

  private ensureSession(): Promise<Session> {
    const existing = this.session;
    if (existing && !existing.dead) return existing.ready.then(() => existing);

    const access = codexAccess(this.options.access);
    const mcpDisabled = this.mcpDisabled();
    const args = [
      "app-server",
      "-c",
      `sandbox_mode="${access.sandbox}"`,
      "-c",
      `approval_policy="${access.approvalPolicy}"`,
      ...codexHiveMcpOverrides(this.options.hive).flatMap((override) => ["-c", override]),
      "-c",
      CODEX_HIVE_TOOLS_APPROVAL_OVERRIDE,
      ...codexMcpDisableOverrides(mcpDisabled).flatMap((override) => ["-c", override]),
    ];
    const transport = this.createTransport(this.options.command, args, {
      cwd: this.options.cwd,
      env: codexHiveMcpEnv(this.options.hive),
    });
    const session: Session = {
      transport,
      nextId: 1,
      pending: new Map(),
      loadedThreads: new Set(),
      openAIThreads: new Set(),
      quotaReaders: 0,
      ready: Promise.resolve(),
      initialized: false,
      dead: false,
      mcpDisabled: mcpDisabled.join(","),
    };
    this.session = session;
    transport.onLine((line) => this.handleLine(session, line));
    transport.onExit((exit) => this.handleExit(session, exit));

    session.ready = (async () => {
      try {
        await this.request(
          session,
          "initialize",
          {
            clientInfo: { name: "superhive", title: "SuperHive", version: this.clientVersion },
            capabilities: null,
          },
          true,
        );
      } catch (error) {
        this.teardown(session, error as Error);
        transport.kill();
        if (error instanceof AppServerRpcError && error.code === -32601) {
          throw new CodexAppServerUnsupportedError(
            "Codex app-server initialize 不受支持（JSON-RPC -32601）；请检查 CLI 版本，不会自动降级。",
            { cause: error },
          );
        }
        throw codexStartupFailure("app-server initialize", error);
      }
      this.notify(session, "initialized");
      session.initialized = true;
    })();
    return session.ready.then(() => session);
  }

  private request(
    session: Session,
    method: string,
    params: unknown,
    withTimeout: boolean,
    onResult?: (result: any) => void,
  ): Promise<any> {
    if (session.dead) return Promise.reject(new Error("Codex app-server 未运行。"));
    const id = session.nextId++;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { method, resolve, reject, onResult };
      if (withTimeout) {
        pending.timer = setTimeout(() => {
          session.pending.delete(id);
          reject(new RequestTimeoutError(method, this.requestTimeoutMs));
        }, this.requestTimeoutMs);
      }
      session.pending.set(id, pending);
      try {
        session.transport.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        session.pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        reject(error);
      }
    });
  }

  private notify(session: Session, method: string, params?: unknown) {
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    session.transport.write(JSON.stringify(message));
  }

  private respond(session: Session, id: unknown, result: unknown) {
    session.transport.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private reportQuota(turn: ActiveTurn, limits: unknown, mode: "fill" | "update") {
    if (turn.settled || this.active !== turn) return;
    try {
      turn.quota(limits, mode);
    } catch {
      // 上报异常不能中断 RPC 应答或后续终态的处理。
    }
  }

  private handleLine(session: Session, line: string) {
    if (session.dead) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let message: any;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === "string") {
      this.handleServerRequest(session, message.id, message.method, message.params);
      return;
    }
    if (hasId) {
      const pending = session.pending.get(message.id);
      if (!pending) return;
      session.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new AppServerRpcError(
            pending.method,
            typeof message.error.code === "number" ? message.error.code : undefined,
            String(message.error.message ?? "未知错误"),
          ),
        );
      } else {
        pending.onResult?.(message.result);
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      if (message.method === "account/rateLimits/updated") {
        // 账号级通知没有 threadId，只接受当前进程的读数。
        const turn = this.active;
        if (turn?.session === session) this.reportQuota(turn, message.params?.rateLimits, "update");
        return;
      }
      if (message.method === "mcpServer/startupStatus/updated") {
        this.noteMcpStartup(session, message.params);
        return;
      }
      if (
        message.method === "thread/tokenUsage/updated" &&
        session.resuming &&
        session.resuming.threadId === message.params?.threadId
      ) {
        rememberResumedUsage(session.resuming.usageKeys, message.params.tokenUsage?.total);
        return;
      }
      const turn = this.active;
      if (
        !turn ||
        turn.settled ||
        turn.session !== session ||
        message.params?.threadId !== turn.threadId
      )
        return;
      if (message.method === "serverRequest/resolved") {
        turn.requests.withdraw(message.params.requestId);
        return;
      }
      if (!turn.turnId) {
        // turn/started 也可能属于旧回合。等待本次 RPC 回执后再按 ID 处理，不能提前结束或审批。
        if (!TURN_NOTIFICATIONS.has(message.method)) return;
        turn.earlySize += line.length;
        if (turn.early.length >= MAX_EARLY_NOTIFICATIONS || turn.earlySize > 4_000_000) {
          this.finishTurn(
            turn,
            new AgentExecutionUncertainError("Codex 确认回合前返回过多事件，执行结果未知。"),
          );
          return;
        }
        turn.early.push({ method: message.method, params: message.params });
        return;
      }
      this.handleNotification(message.method, message.params);
    }
  }

  private handleServerRequest(session: Session, id: string | number, method: string, params: any) {
    const denied = declinedRequest(method);
    if (denied === undefined) {
      session.transport.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `SuperHive 不支持的请求：${method}` },
        }),
      );
      return;
    }
    const turn = this.active;
    // v1 审批只有 conversationId；MCP 的 turnId 按协议可空。其余请求必须匹配到本轮。
    const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
    const optionalTurn = legacy || method === "mcpServer/elicitation/request";
    if (
      !turn?.turnId ||
      turn.session !== session ||
      turn.settled ||
      turn.cancelled ||
      (legacy ? params?.conversationId : params?.threadId) !== turn.threadId ||
      (params?.turnId !== turn.turnId && !(optionalTurn && params?.turnId == null))
    ) {
      this.respond(session, id, denied);
      return;
    }
    turn.requests.handle(id, method, params, denied, (result) => {
      if (!session.dead && this.active === turn && !turn.cancelled && !turn.settled)
        this.respond(session, id, result);
    });
  }

  /** hive MCP 的启动状态：ready 记为连上，failed 记为连不上（带 app-server 给的原因）；其余状态不管 */
  private noteMcpStartup(session: Session, params: any) {
    if (params?.name !== "hive") return;
    const status =
      params.status === "ready"
        ? "connected"
        : params.status === "failed"
          ? "unavailable"
          : undefined;
    if (!status) return;
    const detail =
      status === "unavailable" && typeof params.error === "string" && params.error.trim()
        ? params.error.trim().slice(0, 300)
        : undefined;
    session.hiveMcp = { status, ...(detail ? { detail } : {}) };
    const turn = this.active;
    if (turn && !turn.settled && turn.session === session) {
      try {
        turn.onHiveTools?.(status, detail);
      } catch {
        // MCP 状态回调异常不影响执行。
      }
    }
  }

  private handleNotification(method: string, params: any) {
    const turn = this.active;
    if (!turn?.turnId || turn.settled || turn.threadId !== params?.threadId) return;
    if (method === "turn/completed") {
      if (params.turn?.id != null && params.turn.id !== turn.turnId) return;
      this.completeTurn(turn, params.turn);
      return;
    }
    if (params.turnId !== turn.turnId) {
      // 冷续接的旧轮读数、压缩重报和压缩标记可能乱序。只在结算时与本轮首笔比对。
      if (method === "thread/tokenUsage/updated" && params.turnId && turn.resumedUsageKeys)
        rememberResumedUsage(turn.resumedUsageKeys, params.tokenUsage?.total);
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      if (!NON_TOOL_ITEMS.has(params.item?.type)) turn.toolStarted = true;
      if (params.item?.type === "contextCompaction") turn.compacted = true;
    }
    switch (method) {
      case "model/rerouted":
        turn.usage.setModel(params.toModel);
        return;
      case "item/started": {
        const item = params.item;
        const reasoning = item?.type === "reasoning" && typeof item.id === "string";
        if (turn.onTrace && reasoning) turn.thinking.start(item.id);
        if (item?.type === "agentMessage" && typeof item.id === "string" && visibleMessage(item)) {
          // 只在过程里逐段显示明确标记的中间消息。最终回复须通过 Bridge 的发送和附件检查。
          const preview = item.phase === "commentary" || item.phase === "partial_answer";
          turn.draft = {
            id: item.id,
            startedAt: new Date().toISOString(),
            length: 0,
            reportedAt: 0,
            ...(preview ? { preview: "" } : {}),
          };
        }
        const step =
          turn.onTrace && !reasoning ? traceForItem(item, new Date().toISOString()) : undefined;
        if (step && turn.traceSteps.size < 1024) {
          turn.traceSteps.set(step.id, step);
          this.emitTrace(turn, step);
        }
        const progress = progressForItem(item, turn);
        if (progress) this.emitProgress(turn, redactTrace(progress));
        return;
      }
      case "item/agentMessage/delta": {
        const draft = turn.draft;
        if (
          !draft ||
          draft.id !== params.itemId ||
          typeof params.delta !== "string" ||
          !params.delta ||
          turn.cancelled
        )
          return;
        draft.length += params.delta.length;
        if (draft.preview !== undefined && draft.preview.length < TRACE_TEXT_MAX)
          draft.preview = (draft.preview + params.delta).slice(0, TRACE_TEXT_MAX);
        const now = Date.now();
        if (now - draft.reportedAt < 1000) return;
        draft.reportedAt = now;
        if (draft.preview !== undefined) {
          this.emitTrace(turn, {
            kind: "text",
            id: draft.id,
            startedAt: draft.startedAt,
            text: redactTrace(draft.preview),
          });
        } else {
          this.emitProgress(turn, `正在生成回复（${draft.length} 字）`);
        }
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        if (!turn.onTrace || typeof params.itemId !== "string" || typeof params.delta !== "string")
          return;
        const index = typeof params.summaryIndex === "number" ? params.summaryIndex : 0;
        const previous = turn.summaryIndex.get(params.itemId);
        turn.summaryIndex.set(params.itemId, index);
        turn.thinking.append(
          params.itemId,
          previous !== undefined && previous !== index ? `\n\n${params.delta}` : params.delta,
        );
        return;
      }
      case "item/completed": {
        const item = params.item;
        if (turn.onTrace && item?.type === "reasoning" && typeof item.id === "string") {
          const summary = Array.isArray(item.summary)
            ? item.summary.filter((part: unknown) => typeof part === "string").join("\n\n")
            : "";
          turn.thinking.end(item.id, summary);
          turn.summaryIndex.delete(item.id);
        }
        const at = new Date().toISOString();
        const started = turn.traceSteps.get(item?.id);
        const latest =
          turn.onTrace && item?.type !== "reasoning"
            ? traceForItem(item, started?.startedAt ?? at)
            : undefined;
        if (started || latest) {
          turn.traceSteps.delete(item.id);
          this.emitTrace(turn, {
            ...(started ?? latest!),
            ...(latest?.summary ? { summary: latest.summary } : {}),
            status: traceStatus(item),
            endedAt: at,
          });
        }
        if (item?.type !== "agentMessage") return;
        const draft = turn.draft?.id === item.id ? turn.draft : undefined;
        if (draft) delete turn.draft;
        const message = recordMessage(turn, item);
        if (!message) return;
        if (message.phase !== "final_answer" && message.text.trim()) {
          this.emitTrace(turn, {
            id: typeof item.id === "string" ? item.id : `text:${at}`,
            kind: "text",
            text: message.text,
            startedAt: draft?.startedAt ?? at,
            endedAt: at,
          });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        // 压缩会用新 turnId 重报上一轮的 last。只排除累计值未变的重报，保留压缩本身的请求。
        const usage = params.tokenUsage;
        const buckets = codexBuckets(usage?.last);
        if (!buckets) return;
        const key = codexUsageKey(usage?.total);
        if (key && key === turn.previousUsageKey) return;
        turn.usage.request(key ?? `update-${turn.usageSequence++}`, buckets);
        turn.usage.setContextWindow(usage?.modelContextWindow);
        return;
      }
    }
  }

  private emitTrace(turn: ActiveTurn, step: TraceStep) {
    try {
      turn.onTrace?.(step);
    } catch {
      // 进度回调异常不影响回合。
    }
  }

  private emitProgress(turn: ActiveTurn, text: string) {
    try {
      turn.onProgress?.(text);
    } catch {
      // 进度回调异常不影响回合。
    }
  }

  private completeTurn(turn: ActiveTurn, result: any) {
    const status = result?.status;
    if (!["completed", "failed", "interrupted"].includes(status)) {
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError("Codex 未返回可信终态，结果未知；禁止自动重放。"),
      );
      return;
    }
    if (!turn.turnId || result?.id !== turn.turnId) {
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError("Codex 结束事件缺少匹配的回合标识，不能确认执行结果。"),
      );
      return;
    }
    if (turn.cancelled || (status === "interrupted" && turn.signal?.aborted)) {
      this.finishTurn(turn, new AgentCancelledError());
      return;
    }
    const items: any[] = Array.isArray(result.items) ? result.items : [];
    if (items.some((item) => !NON_TOOL_ITEMS.has(item?.type))) turn.toolStarted = true;
    if (items.some((item) => item?.type === "contextCompaction")) turn.compacted = true;
    if (status === "failed" && result?.error) {
      const message =
        typeof result.error.message === "string" && result.error.message.trim()
          ? result.error.message
          : JSON.stringify(result.error);
      // 按 codexErrorInfo 等结构化字段分类：会话坏了开新会话，限流、断网等一会儿，额度、认证等交给人
      const failure = classifiedFailure(
        classifyCodex(result.error),
        redactTrace(truncate(message, 240)),
        turn.threadId,
        Boolean(turn.toolStarted),
      );
      if (failure) {
        this.finishTurn(turn, failure);
        return;
      }
    }
    if (status === "failed") {
      // 带上 Codex 给的失败原因（限流、额度、上下文超长……），不然只看得到「失败」不知道为什么
      const reason =
        typeof result?.error?.message === "string" && result.error.message.trim()
          ? `：${redactTrace(truncate(result.error.message, 240))}`
          : "";
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError(
          `Codex 回合已报告失败${reason}；可能已执行部分操作，不会自动重放。`,
          { settled: true },
        ),
      );
      return;
    }
    if (status === "interrupted") {
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError("Codex 回合被中断，可能已执行部分操作；不会自动重放。", {
          settled: true,
        }),
      );
      return;
    }
    for (const item of items) recordMessage(turn, item);
    const text = pickReplyText([...turn.messages.values()]);
    if (!text) {
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError("Codex 已结束本轮，但没有返回最终回复。", {
          settled: true,
        }),
      );
      return;
    }
    this.finishTurn(turn, { text, threadId: turn.threadId });
  }

  private handleExit(session: Session, exit: AppServerExit) {
    // close() 或握手失败时已经收尾过
    if (session.dead) return;
    let error: Error;
    if ((exit.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      error = Object.assign(
        new Error(`找不到 Codex 命令 “${this.options.command}”。请先安装 Codex CLI 并完成登录。`),
        { code: "ENOENT" },
      );
    } else {
      const detail = `code=${exit.code ?? "null"}${exit.signal ? `, signal=${exit.signal}` : ""}`;
      error = codexStartupFailure(`app-server 退出（${detail}）`, exit.error, exit.stderr);
    }
    this.teardown(session, error);
  }

  /** A dead transport is not proof that submitted execution had no side effects. */
  private teardown(session: Session, error: Error) {
    session.dead = true;
    if (this.session === session) this.session = undefined;
    for (const pending of session.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pending.clear();
    const turn = this.active;
    if (turn && turn.session === session) {
      this.finishTurn(
        turn,
        new AgentExecutionUncertainError(
          "Codex app-server 连接关闭，已发送回合的执行结果未知；禁止自动重放。",
        ),
      );
    }
  }
}

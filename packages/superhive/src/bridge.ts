import type { GitProject } from "./git-handoff.js";
import { bridgeText, bridgeTextZh, said, type BridgeText } from "./bridge-text.js";
import { loadAnsweredQuestions } from "./question-context.js";
import { loadReceiptResults } from "./receipt-context.js";
import {
  TaskWorkspaceBusyError,
  TaskWorkspaceRemovedError,
  type TaskWorkspaceNotice,
  type TaskWorkspaceLookupOptions,
  type TaskWorkspaceNoticeSink,
  type TaskWorkspaceSelection,
} from "./task-workspace.js";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  isMentioned,
  CONCURRENT_SESSIONS_FEATURE,
  MCP_TOOL_STATS_FEATURE,
  NEW_SESSION_FEATURE,
  ROOM_SESSIONS_FEATURE,
  ACTIVE_TURN_FEATURE,
  QUOTA_POOLS_FEATURE,
  QUOTA_REFRESH_FEATURE,
  type ActiveTurnRef,
  type AgentUsage,
  type ChatMessage,
  type Invocation,
  type InvocationReport,
  type RoomSummary,
} from "./hive-protocol.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentTransientError,
  AgentSessionInvalidError,
  AgentUpstreamError,
  UPSTREAM_FAILURE_PREFIX,
  isCancelled,
  type AgentAccessMode,
  type AgentReply,
  type ApprovalRequest,
  type HumanQuestion,
  type AgentResponder,
} from "./responder.js";
import { resolveReplyText } from "./silent-reply.js";
import {
  buildDeveloperInstructions,
  buildMentionPrompt,
  buildSteerPrompt,
  snapshotMembers,
  snapshotWhiteboard,
  contextBudgetFromEnv,
} from "./prompt-builder.js";
import {
  canReplayTerminal,
  RoomClient,
  RoomClientError,
  type RoomClientHandlers,
  type Snapshot,
} from "./room-client.js";
import {
  StateStore,
  type AgentState,
  type ExecutionStep,
  type InflightState,
  type ParkedSession,
  type SessionSlotState,
  type ToolHistory,
} from "./state-store.js";
import {
  buildHandoffSummary,
  nextSessionStats,
  pendingDelegations,
  renewalReason,
  renewalSettings,
  type RenewalReason,
} from "./lane-renewal.js";
import { isIrreversibleStep, isMutatingStep, sanitizeTraceStep } from "./trace.js";
import { CLAUDE_COMPACT_WINDOW_DEFAULT, readAgentSettings } from "./mcp-servers.js";
import {
  REMOTE_CONTROL_FEATURES,
  ownerCredential,
  type PushedSettings,
  type RemoteAgentControl,
} from "./remote-settings.js";
import { failurePolicy, type FailureKind } from "./failure.js";
import { anyProcessAlive, liveRuntimePids, onRuntimeSpawn } from "./runtime-processes.js";
import type { TraceStep } from "./hive-protocol.js";
import { AttachmentCache } from "./attachment-cache.js";
import {
  AttachmentPublisher,
  describeBrokenDirective,
  describeFailures,
  parseAttachmentDirective,
} from "./attachment-publisher.js";
import type { AttachmentPaths, WorkspaceInfo } from "./prompt-builder.js";
import { diffPromptContext, type PromptContextSnapshot } from "./prompt-context.js";

type PreparedPrompt = {
  text: string;
  full: boolean;
  /**
   * 这一轮交给 Runtime 的系统规则：拼提示词时取一份定下来，发出去和记摘要都用它；
   * 身份变动会在一轮中途重拼规则，不能拿那时的新规则记成「已发过」
   */
  instructions: string;
  instructionsChanged: boolean;
  threadId?: string;
  whiteboardSnapshot?: PromptContextSnapshot;
  membersSnapshot?: PromptContextSnapshot;
};

/**
 * 交给接着做的那一轮：上一轮做过哪些可能有改动的步骤（Bridge 自己记下的事实，不靠模型回忆），
 * 哪一步可能没做完、哪些是撤不回的对外操作。规则只决定提醒什么，不决定成败
 */
export /** 原因拼进文案中间：没有句末标点的补一个句号，免得和后一句粘在一起 */
function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "没有给出原因。";
  return /[。！？.!?]$/.test(trimmed) ? trimmed : `${trimmed}。`;
}

/** 等待时长的说法：一分钟以上按分钟取整，否则按秒 */
function waitText(ms: number): string {
  return ms >= 60_000
    ? `${Math.round(ms / 60_000)} 分钟`
    : `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

/** 摘要有上限，仍须保留「有撤不回的操作正在执行」的证据。 */
function recentSteps(steps: ExecutionStep[]): ExecutionStep[] {
  if (steps.length <= 20) return steps;
  const pending = steps.find((step) => step.irreversible && !step.done);
  const recent = steps.slice(-20);
  if (pending && !recent.includes(pending)) recent[0] = pending;
  return recent;
}

function stepsNote(steps: ReadonlyArray<ExecutionStep>, cwd?: string): string {
  if (steps.length === 0) return "";
  const lines = steps.map(
    (step) =>
      `- ${step.summary}${step.done ? "" : "（可能没执行完）"}${step.irreversible ? "（对外操作，做过就撤不回）" : ""}`,
  );
  return `\n上一轮${cwd ? `在 ${cwd} ` : ""}执行过这些可能有改动的操作，已经做过的不要重复：\n${lines.join("\n")}\n先核对它们的实际结果（本地改动可用 git status 查看，误改的迁移过来或还原）。标为「对外操作」且不确定是否已生效的，要再做之前先用 hive_ask_human 问人。`;
}

export function shouldProcessMention(input: {
  message: ChatMessage;
  username: string;
  ownParticipantId: string;
  processedMessageIds: string[];
  /**
   * 服务端已为本 Agent 建立了这条消息的调用（例如人回答了它的提问、没有再 @ 它）：
   * 服务端是派发的权威，正文里没有 @ 也要处理。
   */
  invited?: boolean;
}): boolean {
  return (
    !input.message.deletedAt &&
    // 自己发的不处理；例外是 hive_room_post 从别的房间转来、由服务端派给自己的活
    (input.message.senderId !== input.ownParticipantId ||
      (input.invited === true && input.message.text?.key === "roomPost.forwarded")) &&
    (input.invited === true || isMentioned(input.message.content, input.username)) &&
    !input.processedMessageIds.includes(input.message.id)
  );
}

export function hasAgentMessage(messages: ChatMessage[], participantId: string): boolean {
  return messages.some((message) => message.senderId === participantId);
}

/**
 * 回复要挂在哪条触发消息下：取传递深度最大的一条（同深度取最新），
 * 这样合批后仍挂在最深的那条回复链上，来回检测不会因为混入人类消息被"重置"。
 */
export function pickReplyParent(triggers: ChatMessage[]): ChatMessage {
  return triggers.reduce((best, message) =>
    message.hopCount > best.hopCount ||
    (message.hopCount === best.hopCount && message.seq > best.seq)
      ? message
      : best,
  );
}

export type BridgeTuning = {
  /** 第一条 @ 到达后等待多久再开工，以便把一阵连发合成一轮（参考 relay 的 500ms 合并窗口） */
  batchWindowMs?: number;
  /** 一轮最多合并多少条触发消息（参考 agent-bridge CodexRoomInbox） */
  maxBatchSize?: number;
  /** 运行中多久没有新进度时也回报一次心跳，避免被服务端判为结果未知 */
  heartbeatMs?: number;
  /** 进度回报的最小间隔 */
  progressThrottleMs?: number;
  /** 执行过程攒批上报的间隔 */
  traceFlushMs?: number;
  /** 上游模型服务出错、这一轮又没改过东西时，自动接着继续前的等待时间（次数即长度） */
  upstreamRetryDelaysMs?: number[];
  /** 连不上模型服务（断网、合盖睡眠）时等多久接着原会话继续；比限流等得更久、次数更多 */
  networkRetryDelaysMs?: number[];
  /** 暂时性失败（还没开始执行：Server 忙、握手超时）自动重试前的等待时间（次数即长度） */
  transientRetryDelaysMs?: number[];
  /** 执行中的权限申请等人批多久，过时按拒绝（略长于服务端的时限，以服务端为准） */
  approvalTimeoutMs?: number;
  /** 多久未收到 Runtime 新进度时提示待核实；只告警，不自动取消或重试 */
  progressStaleMs?: number;
  /** 隔多少轮或多久重新发送一次完整上下文 */
  fullPromptEveryTurns?: number;
  fullPromptEveryMs?: number;
  /**
   * Agent 已经干完活、正要把结果交回时连不上 Server（例如 Server 正在换代重启），
   * 最多等这么久并反复重试，而不是把整轮当失败重跑一遍
   */
  offlineRetryMs?: number;
  offlineRetryIntervalMs?: number;
  /** 进程中途退出、这一轮又没有副作用时，同一条提及最多自动重跑几次 */
  crashResumeLimit?: number;
  /** 重启时旧运行时子进程还活着，最多等它们自己退出多久（管道断了它们通常很快退出） */
  runtimeExitGraceMs?: number;
  /** 同一房间内跨子会话并行执行的上限（默认 3，OpenClaw 强制 1） */
  maxConcurrentSessions?: number;
  /** 非主对话的空闲子会话槽超时回收 Responder 的时间（毫秒，默认 10 分钟；0 表示不自动回收） */
  idleSlotMs?: number;
};

/** 连不上 Server 一类的错误：可以等 Server 回来再试，不代表这一轮做错了 */
export function isServerUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // 查任务目录时已经判过、也快速重试过的「Server 忙或答不上」：连不上、503/429，还有 Server 在但答得太慢
  // （机器负载高时 17 秒内没回，超时原因包在 reason 里，名字和原文都不像连不上，故障单 3493d392）
  if (error instanceof TaskWorkspaceBusyError) return true;
  if (error.name === "TypeError" || error.name === "AbortError" || error.name === "TimeoutError")
    return true;
  return /ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|聊天室连接|未在 15 秒内确认|\(5\d\d\)/.test(
    error.message,
  );
}

type ActiveBatch = {
  gitHead?: string;
  gitPublications?: Map<AbortController, string>;
  executionId: string;
  messages: ChatMessage[];
  controller: AbortController;
  cancelled: Set<string>;
  /** Provider 回合仍在进行、可以吸收 steer；回合结束后新消息改为排队 */
  accepting: boolean;
  workspace: string | undefined;
  /** 这一轮所在的道（见 laneOf）：引导只插同一道的消息 */
  lane: string;
  /** 这一轮做过可能有副作用的操作（改文件、跑非只读命令、发消息……）：中断后不自动继续 */
  mutated?: boolean;
  /** 这一轮做过的可能有改动的步骤：出错后接着做时交给下一轮 */
  steps: Map<string | symbol, ExecutionStep>;
  /** 这一轮调用过任何工具（只读的也算）：会话失效时不自动重跑 */
  toolUsed?: boolean;
  /** Bridge 开始处理这一轮的时间（选任务目录、拼提示之前），本轮计时都从这里算 */
  startedAt: number;
  /** 本轮用量：Provider 交出的原始观测、补全后的结果，以及是否已经随某次上报发出 */
  turn?: {
    startedAt: number;
    session: "new" | "resumed";
    observed?: AgentUsage;
    usage?: AgentUsage;
    usageId?: string;
    reported?: boolean;
    /** 这一轮传给运行时的思考强度；运行时说当前模型不支持时清掉 */
    effort?: string;
    /** 运行时第一次交出输出（思考、文字、工具调用或进度）的时间 */
    firstOutputAt?: number;
    /** 这一轮里运行时自动压缩了上下文（Claude Code） */
    compactions?: Array<{ preTokens: number; postTokens?: number; durationMs?: number }>;
    /** 这一轮传给运行时的自动压缩阈值（只有 Claude 用） */
    compactWindow?: number;
  };
};

type SessionSlot = {
  /** 房间会话归属："main" 或子会话 UUID */
  scope: string;
  pending: ChatMessage[];
  active: ActiveBatch | undefined;
  draining: Promise<void> | undefined;
  batchTimer: NodeJS.Timeout | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  responder: AgentResponder | undefined;
  /** 是否持有本槽位独立创建的 Responder（空闲超时或停止时负责 close） */
  ownsResponder: boolean;
  cwd: string | undefined;
  publisher: AttachmentPublisher | undefined;
  instructions: string;
  /** 刚接回的会话没看到的消息范围（见 switchSession） */
  sessionGap: { threadId: string; afterSeq: number; untilSeq: number; lane: string } | undefined;
  /** 主道刚换了新会话时交给它的交接摘要（见 renewMainSession），只用一次 */
  pendingHandoff: { threadId: string; text: string } | undefined;
  /** 刚为子任务开了新会话的那一道（见 takeFreshLaneNote） */
  freshLane: string | undefined;
  /** 房主给它换了新会话、确实丢掉过会话：下一轮开头说明一次（见 takeNewSessionNote） */
  newSessionNote: boolean;
  /** 上一轮传给运行时的自动压缩阈值：换新阈值不超过它的 0.6 */
  lastCompactWindow: number | undefined;
};

/** 推送前的本机确认只对发起它的任务、回合和连接有效。 */
function cancelGitPublications(active?: ActiveBatch) {
  if (!active?.gitPublications) return;
  for (const controller of active.gitPublications.keys()) controller.abort();
}

function describeRenewal(reason: RenewalReason): string {
  return reason.kind === "size"
    ? `约 ${formatTokens(reason.contextTokens)} token，超过 ${formatTokens(reason.threshold)}`
    : `约 ${formatTokens(reason.contextTokens)} token，空闲 ${Math.round(reason.idleMs / 60_000)} 分钟缓存已过期`;
}

/** 状态里写的 token 数：289737 → 290k（中英文都看得懂） */
function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

const MAX_ATTEMPTS = 3;
/** 旧服务端不确认终态，按原策略最多保留最近这些离线回报。 */
const MAX_UNDELIVERED_REPORTS = 50;
/** 最多收起几段会话（每个目录 + 道一段），多了先丢最早收起的子任务道 */
const MAX_PARKED_SESSIONS = 16;
/** 房间主对话所在的那一道；子任务各自一道（键是开启它的那次委派的调用 ID） */
export const MAIN_LANE = "main";

function roomSessionOf(lane = MAIN_LANE): string {
  return lane.startsWith("session/") ? lane.split("/")[1]! : MAIN_LANE;
}

/**
 * 会在回复里报告「这一轮压缩过上下文」的 Runtime（见 AgentReply.compacted）：
 * 同一会话里之前发过的成员、白板一直在上下文里，压缩过才需要补发全量，定时重发只留作兜底。
 * 其它 Runtime 压缩时不说，照旧每隔几轮重发一次。
 */
const COMPACTION_REPORTING_PROVIDERS = new Set(["claude", "codex", "bee", "picli"]);

/** 回合过程中可能不随响应头或流式事件上报额度、支持主动查询的 Runtime：回合完成后顺带刷新一次。 */
const POST_TURN_QUOTA_PROVIDERS = new Set(["agy", "grok", "copilot"]);

/** 放回队列、排在手上这一轮后面时报的进度（等完自动继续、失败后稍后重试都一样） */
const QUEUED_BEHIND_TURN = "已到接着做的时间，排在手上正在做的这一轮后面，做完就接着做";

export class AgentBridge {
  private state!: AgentState;
  private stateExisted = false;
  /** 房主暂停了这个访客 Agent（SESSION_PAUSED）：只在开始暂停时记一次日志，恢复加入后清掉 */
  private pausedByHost = false;
  private ownParticipantId = "";
  /**
   * 写进规则里的「你的角色描述」：起初是启动时的 --persona；房主或 Agent 在 Hive 里给它设了身份后，
   * 按房间快照、每轮取的成员列表里自己那条换成新的（rd #13880）
   */
  private persona: string;
  private serverRules = "";
  private readonly defaultCwd: string | undefined;
  private readonly slots = new Map<string, SessionSlot>();
  private readonly mainSlot: SessionSlot;
  private runningSlots = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private stopped = false;
  /** 进行中的主动查额度（手动刷新与回合后补查共享），避免同一运行时并发重复查询 */
  private quotaRefreshInFlight:
    | {
        runtime: AgentResponder;
        promise: ReturnType<NonNullable<AgentResponder["refreshQuota"]>>;
      }
    | undefined;
  private readonly steering = new Set<string>();
  // 排队或处理期间被发送者撤回的 @：处理前跳过，处理中则不再代发回复
  private readonly recalled = new Set<string>();
  // 人在 UI 点了"停止"但消息尚未到达本地队列（例如断线期间）的提及
  private readonly cancelledEarly = new Set<string>();
  private readonly attempts = new Map<string, number>();
  /** 派发时的服务端轮次。上游限流、进程恢复等本地重试不增加这个数字。 */
  private readonly dispatchAttempts = new Map<string, number>();
  /** 人要求「停下当前，改做这条」的消息：排在队首、单独成一轮 */
  private readonly soloNext = new Set<string>();
  /** 服务端标明是当作主 Agent 派来的消息（没有 @ 任何人）：提示词据此说明由它接话、调度 */
  private readonly leadMessages = new Set<string>();
  /** 房间当前的主 Agent 名字，供每轮指定 review 方及选择 Claude Code 缓存时长 */
  private roomLeadAgent: string | undefined;
  /** 上游出错后已自动继续的次数 */
  private readonly upstreamRetries = new Map<string, number>();
  /** 暂时性失败后已自动重试的次数 */
  private readonly transientRetries = new Map<string, number>();
  /** 这条消息下一轮用的模型和思考强度：人点了「换个模型重试」，只对这一次生效 */
  private readonly modelOverrides = new Map<string, { model?: string; effort?: string }>();
  /** 已经因为会话失效自动开新会话重跑过一次的消息：再失败就交给人 */
  private readonly sessionRetried = new Set<string>();
  /** 上游出错后正在等待自动继续的消息（及其计时器） */
  private readonly waitingResume = new Map<string, NodeJS.Timeout>();
  /** 计时结束后还可能排队、并入别的回合或正在保存停止结果。处理记录落盘前都要保留原会话。 */
  private readonly retrying = new Map<string, { scope: string; ordinary?: boolean }>();
  /** 等待自动继续期间的心跳（按等待计时器索引）：等待可能比 Server 判超时的窗口还长，期间也要报进度 */
  private readonly waitingHeartbeats = new Map<NodeJS.Timeout, NodeJS.Timeout>();
  /**
   * 放回队列、还没轮到的消息里 Server 那边已经是「执行中」的（等完自动继续、失败后稍后重试），及其最后一次上报的
   * detail、failure：排在同房间另一件任务后面时这一轮还没开始、没有心跳，超过 10 分钟 Server 就判成结果未知，
   * 那件任务做完时又会被标成「已被取代」（be86c9d8）。排队期间照常按心跳报进度，开工、被停止时不再报
   */
  private readonly queuedRunning = new Map<string, { detail?: string; failure?: FailureKind }>();
  private queuedHeartbeat: NodeJS.Timeout | undefined;
  /** 仅在能确认原会话时才告诉 Agent 已接回。人工继续时可能已经换了话题。 */
  private readonly resumeNotes = new Map<string, { text: string; threadId: string | undefined }>();
  /**
   * 进程中途退出、可以安全重跑的提及（值为这是第几次自动恢复）：等拿到服务端快照、
   * 确认调用仍在执行或已判超时（没被人停止、收起）后再重新排队
   */
  private readonly crashResumable = new Map<string, number>();
  /** 只接管上个进程留下的等待任务。普通断线重连时本进程的重试计时器仍有效。 */
  private readonly interruptedWaits = new Map<string, number>();
  /** 服务端标的每条提及落在哪一道会话（Invocation.laneKey） */
  private readonly laneKeys = new Map<string, string>();
  /** HIVE_TASK_LANES=0 关掉分道：所有消息都在一段会话里，和以前一样 */
  private readonly lanesEnabled = process.env.HIVE_TASK_LANES !== "0";
  /** 中断前改过东西、接着原会话继续的提及：交给下一轮的步骤清单 */
  private readonly crashNotes = new Map<
    string,
    {
      steps: ExecutionStep[];
      threadId?: string;
      cwd?: string;
    }
  >();
  private crashResumeMinSeq: number | undefined;
  // 同一组触发消息在本地重试时复用 executionId，保证回复的幂等键不变
  private readonly executionIds = new Map<string, string>();
  private readonly room: RoomClient;
  private readonly tuning: Required<BridgeTuning>;
  private readonly attachments: AttachmentCache | undefined;

  constructor(
    private readonly options: {
      serverUrl: string;
      roomId: string;
      username: string;
      persona: string;
      provider: string;
      googleProfile?: string;
      token: string;
      localLaunchId?: string;
      access?: AgentAccessMode;
      /**
       * 附件缓存目录：各档都准备本地路径。只读档也能用读文件工具打开（下载是 Bridge 做的，不是 Agent 写），
       * Hive 工具连不上时这是 Agent 看到附件的唯一途径
       */
      attachmentCacheDir?: string;
      /** false：附件一律下载到缓存目录，不用同机 Server 存的那份（见 AttachmentCache） */
      attachmentServerPath?: boolean;
      /** Agent 工作目录：回复里声明的附件只允许来自这里 */
      cwd?: string;
      /** 房间设置的工作区（原样，未解析）；没设时为空 */
      roomWorkspace?: string;
      /** 房间当前的主 Agent（建立时的房间信息）；之后房间设置改了按 rooms.changed 更新 */
      roomLeadAgent?: string;
      /** 房间工作区没有采用时的原因，写进规则 */
      workspaceNote?: string;
      /**
       * 工作区档却没有系统沙箱（Windows 上的 Claude Code）：命令能访问工作区以外的文件，
       * 只靠运行时自己的审核和人工审批。加入房间时上报给成员列表，规则里如实写明
       */
      noSandbox?: boolean;
      onRoomsChanged?: (room: RoomSummary) => void;
      onArchived?: () => void;
      onShutdown?: () => void;
      /** 连上 / 断开这个房间 */
      onConnectionChange?: (connected: boolean) => void;
      tuning?: BridgeTuning;
      /** 本机 Hive Server 写的 Agent 设置文件：模型每一轮从这里读 */
      settingsFile?: string;
      /**
       * 用 hive join 接进来的（不归本机 Server 管）：网页上改的模型、思考强度由 Server 推过来，
       * 同一进程的各个房间共用一份（见 remote-settings.ts）
       */
      remote?: RemoteAgentControl;
      gitProject?: GitProject;
      /** 按工作目录和房间会话归属创建独立的 Responder，实现跨子会话并行执行（OpenClaw 不传） */
      createResponder?: (cwd: string, sessionScope: string) => AgentResponder;
      taskWorkspace?: {
        resolve: (
          messageId: string,
          onNotice?: TaskWorkspaceNoticeSink,
        ) => Promise<TaskWorkspaceSelection>;
        resolveMany?: (
          messageIds: string[],
          onNotice?: TaskWorkspaceNoticeSink,
          options?: TaskWorkspaceLookupOptions,
        ) => Promise<Map<string, TaskWorkspaceSelection>>;
        responder: (cwd: string, sessionScope?: string) => AgentResponder;
      };
    },
    private readonly store: StateStore,
    private responder: AgentResponder,
    private readonly log: (message: string) => void = console.log,
    createRoom: (
      options: ConstructorParameters<typeof RoomClient>[0],
      handlers: RoomClientHandlers,
    ) => RoomClient = (roomOptions, handlers) => new RoomClient(roomOptions, handlers),
  ) {
    this.defaultCwd = options.cwd;
    this.persona = options.persona;
    this.roomLeadAgent = options.roomLeadAgent;
    const defaultMaxConcurrent =
      options.provider === "openclaw" ? 1 : options.createResponder ? 3 : 1;
    const requestedMaxConcurrent = options.tuning?.maxConcurrentSessions ?? defaultMaxConcurrent;
    const maxConcurrentSessions =
      options.provider === "openclaw" ? 1 : Math.max(1, Math.floor(requestedMaxConcurrent));
    this.tuning = {
      batchWindowMs: 400,
      maxBatchSize: 10,
      heartbeatMs: 60_000,
      progressThrottleMs: 3_000,
      traceFlushMs: 300,
      upstreamRetryDelaysMs: [60_000, 180_000],
      networkRetryDelaysMs: [30_000, 120_000, 300_000, 600_000, 900_000],
      transientRetryDelaysMs: [10_000, 30_000, 60_000],
      approvalTimeoutMs: 10 * 60_000 + 30_000,
      progressStaleMs: 120_000,
      ...(COMPACTION_REPORTING_PROVIDERS.has(options.provider)
        ? { fullPromptEveryTurns: 40, fullPromptEveryMs: 6 * 60 * 60_000 }
        : { fullPromptEveryTurns: 8, fullPromptEveryMs: 30 * 60_000 }),
      offlineRetryMs: 5 * 60_000,
      offlineRetryIntervalMs: 2_000,
      crashResumeLimit: 2,
      runtimeExitGraceMs: 3_000,
      idleSlotMs: 10 * 60_000,
      ...options.tuning,
      maxConcurrentSessions,
    };
    this.attachments = options.attachmentCacheDir
      ? new AttachmentCache({
          serverUrl: options.serverUrl,
          token: options.token,
          dir: options.attachmentCacheDir,
          ...(options.attachmentServerPath === false ? { serverPath: false } : {}),
        })
      : undefined;
    this.mainSlot = {
      scope: MAIN_LANE,
      pending: [],
      active: undefined,
      draining: undefined,
      batchTimer: undefined,
      idleTimer: undefined,
      responder,
      ownsResponder: true,
      cwd: options.cwd,
      publisher: this.makePublisher(options.cwd),
      instructions: "",
      sessionGap: undefined,
      pendingHandoff: undefined,
      freshLane: undefined,
      newSessionNote: false,
      lastCompactWindow: undefined,
    };
    this.slots.set(MAIN_LANE, this.mainSlot);
    const canRefreshQuota = ownerCredential(options.token) && !!responder.refreshQuota;
    this.room = createRoom(
      {
        serverUrl: this.options.serverUrl,
        roomId: this.options.roomId,
        username: this.options.username,
        token: this.options.token,
        ...(options.localLaunchId ? { localLaunchId: options.localLaunchId } : {}),
        persona: this.options.persona,
        provider: this.options.provider,
        // 让房间里的人看到这个 Agent 在本房间实际在哪个目录工作、房间工作区改了是否已生效
        ...(options.cwd
          ? {
              workspace: {
                cwd: options.cwd,
                ...(options.roomWorkspace ? { roomWorkspace: options.roomWorkspace } : {}),
                ...(options.workspaceNote ? { note: options.workspaceNote } : {}),
                ...(options.noSandbox ? { noSandbox: true } : {}),
              },
            }
          : {}),
        ...(options.gitProject ? { gitProject: options.gitProject.project } : {}),
        requireCompactTools: options.googleProfile?.endsWith(":compact") === true,
        features: [
          ...(options.remote ? REMOTE_CONTROL_FEATURES : []),
          NEW_SESSION_FEATURE,
          ...(options.provider === "agy" ? [MCP_TOOL_STATS_FEATURE] : []),
          ROOM_SESSIONS_FEATURE,
          ...(maxConcurrentSessions > 1 ? [CONCURRENT_SESSIONS_FEATURE] : []),
          ACTIVE_TURN_FEATURE,
          // 旧 Server 会拒绝不同池的同名周期，不向它声明这项查询。
          ...(canRefreshQuota
            ? [options.provider === "agy" ? QUOTA_POOLS_FEATURE : QUOTA_REFRESH_FEATURE]
            : []),
        ],
      },
      {
        onGitPublish: async (request) => {
          const active = this.activeSlotForMessage(request.messageId)?.active;
          if (
            !options.gitProject ||
            !active?.accepting ||
            !active.workspace ||
            active.controller.signal.aborted ||
            active.cancelled.has(request.messageId) ||
            !active.messages.some((m) => m.id === request.messageId)
          )
            throw new AgentNonRetryableError("Git 发布需要正在执行的本机任务。");
          const controller = new AbortController();
          const publications = (active.gitPublications ??= new Map());
          publications.set(controller, request.messageId);
          try {
            return await options.gitProject.publish(
              active.workspace,
              request.taskId,
              AbortSignal.any([
                active.controller.signal,
                controller.signal,
                AbortSignal.timeout(85_000),
              ]),
            );
          } finally {
            publications.delete(controller);
          }
        },
        onSnapshotLead: (name) => {
          this.roomLeadAgent = name;
        },
        onSnapshot: (snapshot) => this.onSnapshot(snapshot),
        attemptFor: (id) => this.dispatchAttempts.get(id),
        onReportPending: (report) => {
          const pending = (this.state.undeliveredReports ??= {});
          const previous = pending[report.messageId];
          // 正常完成路径已经与处理记录一起落盘，其余终态在这里补入，独立于用量确认。
          if (previous && previous.attempt === report.attempt && previous.status === report.status)
            return;
          pending[report.messageId] = report;
          void this.saveState().catch(() =>
            this.log("[hive] 待确认终态未保存，仍会在重连时补发。"),
          );
        },
        onReportAck: (id, attempt) => {
          const pending = this.state.undeliveredReports;
          if (pending?.[id]?.attempt !== attempt) return;
          delete pending[id];
          if (!Object.keys(pending).length) delete this.state.undeliveredReports;
          void this.saveState().catch(() => this.log("[hive] 终态确认未保存，重连时将再次核对。"));
        },
        onUsageRecorded: (usageId) => {
          const pending = this.state.pendingUsage;
          if (!pending?.[usageId]) return;
          delete pending[usageId];
          if (!Object.keys(pending).length) delete this.state.pendingUsage;
          // 即使清理前进程退出，服务端也按同一个回合编号去重。
          void this.saveState().catch(() => this.log("[hive] 用量确认未保存，重连时将再次核对。"));
        },
        onMention: (
          message,
          _latestSeq,
          retry,
          steer,
          first,
          lead,
          model,
          resume,
          effort,
          laneKey,
          attempt,
        ) => {
          // 普通异常的短退避允许人直接重试。撤掉旧计时器，避免它稍后又把消息放回队列。
          if (retry && this.retrying.get(message.id)?.ordinary)
            this.removeWaitingResume(message.id);
          if (!this.isLocal(message.id)) this.dispatchAttempts.set(message.id, attempt ?? 1);
          if (laneKey) this.laneKeys.set(message.id, laneKey);
          if (lead) this.leadMessages.add(message.id);
          else this.leadMessages.delete(message.id);
          // 人对一次中途中断点了「继续」：提示 Agent 接着原会话核对现状再往下做，不从头重做
          if (resume && !this.resumeNotes.has(message.id)) {
            const steps = this.state.interruptedSteps?.[message.id] ?? [];
            this.resumeNotes.set(message.id, {
              text: `上一次执行中途中断、结果未知，可能已经做了一部分${stepsNote(steps)}`,
              threadId: undefined,
            });
          }
          if (this.state.interruptedSteps?.[message.id]) {
            delete this.state.interruptedSteps[message.id];
            void this.saveState().catch(() => undefined);
          }
          // 人点「换个模型重试」（可以只换思考强度）：只对这一次生效
          if (model || effort)
            this.modelOverrides.set(message.id, {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            });
          else if (retry) this.modelOverrides.delete(message.id);
          this.enqueue(message, {
            retry,
            invited: true,
            ...(steer ? { steer } : {}),
            ...(first ? { first } : {}),
          });
        },
        onCancel: (messageId, turn) => this.cancel(messageId, turn),
        onApprovalDecision: (requestId, allow, reason, answer) =>
          this.approvals.get(requestId)?.(allow, reason, answer),
        onMessageDeleted: (message) => this.onRecalled(message.id),
        onRoomsChanged: (room) => {
          this.updateRoom(room);
          this.options.onRoomsChanged?.(room);
        },
        ...(this.options.onShutdown ? { onShutdown: this.options.onShutdown } : {}),
        onNewSession: (requestId, sessionId) => void this.requestNewSession(requestId, sessionId),
        // 一次取表可以服务多个回合，也可能与别的回合并发。单独记，不能推断最终发给模型的工具。
        onMcpToolStats: (count, bytes) => {
          if (options.provider !== "agy") return;
          try {
            this.log(`[hive] agy stage=tools/list hiveTools=${count} hiveToolBytes=${bytes}`);
          } catch {
            // 日志不可写也不能中断房间连接。
          }
        },
        ...(canRefreshQuota
          ? {
              onQuotaRefresh: async () => {
                if (this.stopped || this.anyActiveSlot()) return;
                const runtime = this.mainSlot.responder;
                if (!runtime) return;
                const quota = await this.runQuotaRefresh(runtime);
                if (!this.stopped && !this.anyActiveSlot() && runtime === this.mainSlot.responder)
                  return quota;
              },
            }
          : {}),
        onConnectionChange: (connected) => {
          if (!connected) {
            for (const slot of this.slots.values()) cancelGitPublications(slot.active);
          }
          this.options.onConnectionChange?.(connected);
        },
        ...(this.options.remote
          ? {
              onSettings: (settings: PushedSettings) => this.options.remote!.apply(settings),
              onModelsRequest: (requestId: string, refresh: boolean) => {
                void this.options
                  .remote!.models(refresh)
                  .then((list) => this.room.reportModels(requestId, list));
              },
            }
          : {}),
        onError: (error) => {
          // 被房主暂停：照常隔一会儿重连，每次都会再被拒一次，只在开始暂停时记一行
          if (error instanceof RoomClientError && error.code === "SESSION_PAUSED") {
            if (!this.pausedByHost) {
              this.pausedByHost = true;
              this.log("[hive] 已被房主暂停，恢复后自动回来。");
            }
            return;
          }
          this.log(`[hive] ${error.message}`);
          if (
            error instanceof RoomClientError &&
            (error.code === "ROOM_ARCHIVED" || error.code === "ROOM_AGENT_EXCLUDED")
          ) {
            this.options.onArchived?.();
          }
          // 房间被房主彻底删除：离开，不再重连（重连也会被拒）
          if (error instanceof RoomClientError && error.code === "ROOM_DELETED") {
            this.log("[hive] 这个房间已被房主删除，离开这个房间。");
            this.options.onArchived?.();
          }
          // 凭限时邀请带入的 Agent：访客到期或被房主移除后不再重连，直接离开这个房间
          if (
            error instanceof RoomClientError &&
            (error.code === "SESSION_EXPIRED" || error.code === "SESSION_REVOKED")
          ) {
            this.log("[hive] 访问期限已到或已被房主移除，离开这个房间。");
            this.options.onArchived?.();
          }
        },
      },
    );
  }

  async start(): Promise<void> {
    const existing = await this.store.load();
    this.stateExisted = Boolean(existing);
    this.state =
      existing ??
      ({
        serverUrl: this.options.serverUrl,
        roomId: this.options.roomId,
        username: this.options.username,
        lastProcessedSeq: 0,
        processedMessageIds: [],
      } satisfies AgentState);
    // 升级迁移：旧版单槽状态下如果最后停在某个子会话，把它挪到 sessions[scope]，避免和主对话混槽
    if (this.state.lane) {
      const legacyScope = roomSessionOf(this.state.lane);
      if (legacyScope !== MAIN_LANE) {
        const target = this.slotState(legacyScope);
        if (!target.threadId && this.state.threadId) target.threadId = this.state.threadId;
        if (!target.lane) target.lane = this.state.lane;
        if (!target.workspace && this.state.workspace) target.workspace = this.state.workspace;
        if (target.topicSeq === undefined && this.state.topicSeq !== undefined)
          target.topicSeq = this.state.topicSeq;
        if (!target.promptContext && this.state.promptContext)
          target.promptContext = this.state.promptContext;
        if (!target.instructionsDigest && this.state.instructionsDigest)
          target.instructionsDigest = this.state.instructionsDigest;
        if (target.briefTurns === undefined && this.state.briefTurns !== undefined)
          target.briefTurns = this.state.briefTurns;
        if (!target.lastFullPromptAt && this.state.lastFullPromptAt)
          target.lastFullPromptAt = this.state.lastFullPromptAt;
        if (!target.compactedSinceFull && this.state.compactedSinceFull)
          target.compactedSinceFull = this.state.compactedSinceFull;
        if (!target.lastTurnEndedAt && this.state.lastTurnEndedAt)
          target.lastTurnEndedAt = this.state.lastTurnEndedAt;
        if (!target.lastRequestAt && this.state.lastRequestAt)
          target.lastRequestAt = this.state.lastRequestAt;
        if (target.lastCacheTtlMs === undefined && this.state.lastCacheTtlMs !== undefined)
          target.lastCacheTtlMs = this.state.lastCacheTtlMs;
        if (!target.sessionCost && this.state.sessionCost)
          target.sessionCost = this.state.sessionCost;
        if (!target.sessionStats && this.state.sessionStats)
          target.sessionStats = this.state.sessionStats;
        // 旧版单槽在子会话中断时，顶层 inflight 没有 sessionScope/laneKey，依赖 this.state.lane 判定归属；
        // 必须在删掉 this.state.lane 之前先迁入对应子会话槽，否则 recoverInterruptedExecution 会误恢复到主对话。
        if (
          this.state.inflight &&
          !this.state.inflight.sessionScope &&
          (!this.state.inflight.laneKey ||
            roomSessionOf(this.state.inflight.laneKey) === legacyScope)
        ) {
          const migrated: InflightState = { ...this.state.inflight, sessionScope: legacyScope };
          (this.state.inflights ??= {})[legacyScope] ??= migrated;
          delete this.state.inflight;
        }
        delete this.state.lane;
        delete this.state.topicSeq;
        this.dropSession(MAIN_LANE);
        delete this.state.sessionCost;
      }
    }
    // 升级前已落盘但还没收到确认的终态，也保留它自己的轮次。不能从新快照倒推旧记录。
    for (const report of Object.values(this.state.undeliveredReports ?? {})) {
      if (
        report.attempt &&
        report.attempt > 1 &&
        this.state.processedMessageIds.includes(report.messageId)
      )
        (this.state.processedAttempts ??= {})[report.messageId] ??= report.attempt;
    }
    const serverRules = await this.room.fetchInstructions();
    this.serverRules = serverRules;
    this.rebuildAllInstructions();
    // 换了工作目录：旧会话（Codex 线程、Claude 续接）会沿用旧目录，丢掉它从新会话开始；消息游标保留
    if (!this.options.taskWorkspace && this.options.cwd) {
      if (this.state.workspace !== this.options.cwd) {
        if (this.state.threadId && this.state.workspace) {
          this.log(`[hive] 房间工作目录已改为 ${this.options.cwd}，开始新的会话`);
          delete this.state.threadId;
        }
        this.state.workspace = this.options.cwd;
      }
      for (const slotData of Object.values(this.state.sessions ?? {})) {
        if (slotData.workspace !== this.options.cwd) {
          if (slotData.threadId && slotData.workspace) delete slotData.threadId;
          slotData.workspace = this.options.cwd;
        }
      }
    }
    const profile =
      this.options.provider === "claude" ? process.env.HIVE_CLAUDE_PROFILE : undefined;
    const changed =
      this.state.claudeProfile !== profile ||
      this.state.googleProfile !== this.options.googleProfile;
    if (changed) {
      // 继续使用消息游标和工具副作用记录，但不能跨账户恢复中断会话。
      for (const { inflight } of this.allInflights()) delete inflight.threadId;
      for (const history of Object.values(this.state.pendingTools ?? {})) delete history.threadId;
      for (const scope of this.allKnownScopes()) {
        this.dropSession(scope);
        delete this.slotState(scope).sessionCost;
      }
      delete this.state.parkedSessions;
      if (profile) this.state.claudeProfile = profile;
      else delete this.state.claudeProfile;
      if (this.options.googleProfile) this.state.googleProfile = this.options.googleProfile;
      else delete this.state.googleProfile;
      await this.saveState();
    }
    await this.recoverInterruptedExecution();
    // 换新会话时手上有任务、做完前进程退出了：启动时补上，别把旧会话再报给服务端
    if (this.state.newSessionRequested) this.applyNewSession();
    for (const scope of Object.keys(this.state.newSessionRequestedSessions ?? {})) {
      this.applyNewSession(scope);
    }
    this.reportAllSessions();
    this.room.start();
    this.log(
      `[hive] ${this.options.username} 正在连接 ${this.options.serverUrl}/${this.options.roomId}`,
    );
  }

  private makePublisher(cwd: string | undefined): AttachmentPublisher | undefined {
    if (!cwd) return undefined;
    return new AttachmentPublisher({
      serverUrl: this.options.serverUrl,
      roomId: this.options.roomId,
      token: this.options.token,
      cwd,
      access: this.options.access ?? "read-only",
    });
  }

  private scopeOf(message: Pick<ChatMessage, "sessionId">): string {
    return message.sessionId ?? MAIN_LANE;
  }

  private slotState(scope: string): SessionSlotState {
    if (scope === MAIN_LANE) return this.state;
    const sessions = (this.state.sessions ??= {});
    return (sessions[scope] ??= {});
  }

  private allKnownScopes(): string[] {
    return [MAIN_LANE, ...Object.keys(this.state.sessions ?? {})];
  }

  private getInflight(scope: string): InflightState | undefined {
    return scope === MAIN_LANE ? this.state.inflight : this.state.inflights?.[scope];
  }

  private setInflight(scope: string, value: InflightState | undefined): void {
    if (scope === MAIN_LANE) {
      if (value) this.state.inflight = value;
      else delete this.state.inflight;
      return;
    }
    if (value) {
      (this.state.inflights ??= {})[scope] = value;
      return;
    }
    if (this.state.inflights) {
      delete this.state.inflights[scope];
      if (Object.keys(this.state.inflights).length === 0) delete this.state.inflights;
    }
  }

  private allInflights(): Array<{ scope: string; inflight: InflightState }> {
    const result: Array<{ scope: string; inflight: InflightState }> = [];
    if (this.state.inflight) {
      const scope =
        this.state.inflight.sessionScope ??
        roomSessionOf(this.state.inflight.laneKey ?? this.state.lane);
      result.push({ scope, inflight: this.state.inflight });
    }
    for (const [scope, inflight] of Object.entries(this.state.inflights ?? {})) {
      result.push({ scope, inflight });
    }
    return result;
  }

  private slotOf(scope: string): SessionSlot {
    const existing = this.slots.get(scope);
    if (existing) return existing;
    const saved = this.state ? this.slotState(scope) : undefined;
    const cwd = saved?.workspace ?? this.defaultCwd;
    const slot: SessionSlot = {
      scope,
      pending: [],
      active: undefined,
      draining: undefined,
      batchTimer: undefined,
      idleTimer: undefined,
      responder: undefined,
      ownsResponder: false,
      cwd,
      publisher: this.makePublisher(cwd),
      instructions: this.instructionsFor(cwd),
      sessionGap: undefined,
      pendingHandoff: undefined,
      freshLane: undefined,
      newSessionNote: false,
      lastCompactWindow: undefined,
    };
    this.slots.set(scope, slot);
    return slot;
  }

  private anyActiveSlot(): boolean {
    for (const slot of this.slots.values()) if (slot.active) return true;
    return false;
  }

  private anyPendingMessages(): boolean {
    for (const slot of this.slots.values()) if (slot.pending.length > 0) return true;
    return false;
  }

  private activeSlotForMessage(messageId: string): SessionSlot | undefined {
    for (const slot of this.slots.values()) {
      if (slot.active?.messages.some((message) => message.id === messageId)) return slot;
    }
    return undefined;
  }

  private effectiveMaxConcurrency(): number {
    if (this.options.provider === "openclaw") return 1;
    if (this.room.supportsConcurrentSessions === false) return 1;
    return this.tuning.maxConcurrentSessions;
  }

  private hasRetry(scope: string): boolean {
    for (const retry of this.retrying.values()) if (retry.scope === scope) return true;
    return false;
  }

  private cancelSlotIdleTimer(slot: SessionSlot): void {
    if (!slot.idleTimer) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }

  private scheduleSlotIdleClose(slot: SessionSlot): void {
    if (
      slot.scope === MAIN_LANE ||
      !slot.ownsResponder ||
      !slot.responder ||
      this.tuning.idleSlotMs <= 0 ||
      this.stopped
    )
      return;
    if (slot.active || slot.pending.length > 0 || this.hasRetry(slot.scope)) return;
    this.cancelSlotIdleTimer(slot);
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = undefined;
      if (
        this.stopped ||
        slot.active ||
        slot.pending.length > 0 ||
        this.hasRetry(slot.scope) ||
        !slot.ownsResponder ||
        !slot.responder
      )
        return;
      const stale = slot.responder;
      slot.responder = undefined;
      slot.ownsResponder = false;
      void stale.close?.().catch(() => undefined);
    }, this.tuning.idleSlotMs);
    slot.idleTimer.unref?.();
  }

  private ensureSlotResponder(slot: SessionSlot): AgentResponder {
    this.cancelSlotIdleTimer(slot);
    if (slot.responder) return slot.responder;
    if (slot.scope === MAIN_LANE) {
      slot.responder = this.responder;
      slot.ownsResponder = true;
      return slot.responder;
    }
    const cwd = slot.cwd ?? this.defaultCwd;
    if (this.options.createResponder && cwd !== undefined) {
      slot.responder = this.options.createResponder(cwd, slot.scope);
      slot.ownsResponder = true;
      return slot.responder;
    }
    if (this.options.createResponder) {
      slot.responder = this.options.createResponder("", slot.scope);
      slot.ownsResponder = true;
      return slot.responder;
    }
    if (this.options.taskWorkspace?.responder && cwd && this.effectiveMaxConcurrency() > 1) {
      slot.responder = this.options.taskWorkspace.responder(cwd, slot.scope);
      slot.ownsResponder = true;
      return slot.responder;
    }
    // 兼容单测或不支持并发的 Provider：串行模式下借用主 Responder（不单独 close）
    slot.responder = this.mainSlot.responder ?? this.responder;
    slot.ownsResponder = false;
    return slot.responder;
  }

  private async acquireSlotPermit(slot: SessionSlot): Promise<boolean> {
    while (
      !this.stopped &&
      slot.pending.length > 0 &&
      this.runningSlots >= this.effectiveMaxConcurrency()
    ) {
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve);
      });
    }
    if (this.stopped || slot.pending.length === 0) {
      this.wakeSlotWaiters();
      return false;
    }
    this.runningSlots += 1;
    return true;
  }

  private releaseSlotPermit(): void {
    this.runningSlots = Math.max(0, this.runningSlots - 1);
    this.wakeSlotWaiters();
  }

  private wakeSlotWaiters(): void {
    while (
      this.slotWaiters.length > 0 &&
      (this.stopped || this.runningSlots < this.effectiveMaxConcurrency())
    ) {
      this.slotWaiters.shift()?.();
    }
  }

  /** 告诉服务端这个房间指定会话当前的 Provider 会话，人可以在终端里接着它 */
  private reportSession(scope = MAIN_LANE): void {
    if (!this.state) return;
    const data = this.slotState(scope);
    const cwd = data.workspace ?? this.slots.get(scope)?.cwd ?? this.options.cwd;
    if (data.threadId && cwd) {
      this.room.reportSession(data.threadId, cwd, scope === MAIN_LANE ? undefined : scope);
    }
  }

  private reportAllSessions(): void {
    for (const scope of this.allKnownScopes()) this.reportSession(scope);
  }

  /** 没有正在执行、排队或待恢复的回合时返回；切换房间工作区前用它等这一轮做完 */
  async whenIdle(pollMs = 500): Promise<void> {
    while (
      !this.stopped &&
      (this.anyActiveSlot() ||
        this.anyPendingMessages() ||
        (this.state && this.allInflights().length > 0))
    ) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wakeSlotWaiters();
    for (const slot of this.slots.values()) {
      if (slot.batchTimer) {
        clearTimeout(slot.batchTimer);
        slot.batchTimer = undefined;
      }
      this.cancelSlotIdleTimer(slot);
    }
    for (const timer of new Set(this.waitingResume.values())) clearTimeout(timer);
    this.waitingResume.clear();
    this.retrying.clear();
    for (const heartbeat of this.waitingHeartbeats.values()) clearInterval(heartbeat);
    this.waitingHeartbeats.clear();
    this.queuedRunning.clear();
    this.releaseQueued([]);
    // 停止进程时中断所有正在进行的回合；执行意图会在中断回报后清除
    for (const slot of this.slots.values()) slot.active?.controller.abort();
    await Promise.allSettled(
      [...this.slots.values()].map((slot) => slot.draining ?? Promise.resolve()),
    );
    await this.saveUndelivered();
    this.room.stop();
    const closed = new Set<AgentResponder>();
    for (const slot of this.slots.values()) {
      if (slot.ownsResponder && slot.responder && !closed.has(slot.responder)) {
        closed.add(slot.responder);
        await slot.responder.close?.();
      }
    }
    if (!closed.has(this.responder)) await this.responder.close?.();
  }

  /** 连接断开时产生、还没送达的终态回报（比如停止回报）落盘，进程退出也不丢 */
  private async saveUndelivered(): Promise<void> {
    const unsent = this.room.undeliveredReports();
    if (!this.state || unsent.length === 0) return;
    const saved = { ...this.state.undeliveredReports };
    for (const event of unsent) {
      const report: Omit<InvocationReport, "type"> & { type?: string } = { ...event };
      delete report.type;
      saved[report.messageId] = report;
    }
    if (!this.room.supportsReportReceipts) {
      const ids = Object.keys(saved);
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_UNDELIVERED_REPORTS)))
        delete saved[id];
    }
    this.state.undeliveredReports = saved;
    await this.saveState().catch(() => undefined);
  }

  /**
   * 上次进程没送达的终态，只补给仍未落定的原轮次。用量单独补报，不受重试影响。
   */
  private deliverSaved(snapshot: Snapshot): void {
    const saved = this.state.undeliveredReports;
    if (!saved && !this.state.pendingUsage) return;
    delete this.state.undeliveredReports;
    const open = new Map<string, Invocation>();
    for (const invocation of snapshot.invocations ?? [])
      if (invocation.agentId === this.ownParticipantId) open.set(invocation.messageId, invocation);
    // 同一进程重连时，RoomClient 已在收到快照时重投内存队列。这里只还原磁盘独有的回报。
    const queued = new Set(this.room.undeliveredReports().map((report) => report.messageId));
    for (const report of Object.values(saved ?? {})) {
      const invocation = open.get(report.messageId);
      // 未提供调用快照的旧连接沿用 RoomClient 的兼容处理。空列表则说明没有待结任务。
      if (snapshot.invocations && (!invocation || !canReplayTerminal(report, invocation))) continue;
      const attempt = report.attempt ?? 1;
      if (this.room.supportsReportReceipts) {
        (this.state.undeliveredReports ??= {})[report.messageId] = { ...report, attempt };
      }
      if (queued.has(report.messageId)) continue;
      // 这一轮可能正在等待下面的落盘，稍后会连同用量一起发。
      if (this.activeSlotForMessage(report.messageId)) continue;
      this.room.report({ ...report, attempt });
    }
    if (!this.room.supportsUsageReceipts) return;
    for (const [usageId, { messageId, usage }] of Object.entries(this.state.pendingUsage ?? {})) {
      // 当前交付还在进行，会随最终状态上报，不能提前把结局记成成功。
      if (
        [...this.slots.values()].some(
          (slot) => slot.active?.turn?.usageId === usageId && !slot.active.turn.reported,
        )
      )
        continue;
      const invocation = open.get(messageId);
      // 回执到达前退出，但原回复实际已入库。重试后的状态不代表上次的结果。
      const confirmed = invocation?.attempts === 1 && invocation.status === "completed";
      this.room.report({
        messageId,
        usageId,
        usageOnly: true,
        status: "received",
        usage:
          confirmed && usage.outcome === "uncertain" ? { ...usage, outcome: "completed" } : usage,
      });
    }
  }

  /**
   * 上次进程中途退出。确认能安全继续、旧进程已退出且次数未用完，才接回任务。
   * 启动、执行或投递结果不确定时交给人核对。支持多子会话并发分槽恢复。
   */
  private async recoverInterruptedExecution(): Promise<void> {
    // 老版本只存了工具记录，没有轮次的记录只能归到首轮。已有执行意图的交给下面的恢复流程。
    for (const id of Object.keys(this.state.pendingTools ?? {})) this.interruptedWaits.set(id, 1);
    for (const [id, attempt] of Object.entries(this.state.waitingAttempts ?? {}))
      this.interruptedWaits.set(id, attempt);
    const entries = this.allInflights();
    if (entries.length === 0) return;
    const allPids = [...new Set(entries.flatMap(({ inflight }) => inflight.runtimePids ?? []))];
    const deadline = Date.now() + this.tuning.runtimeExitGraceMs;
    while (anyProcessAlive(allPids) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    for (const { scope, inflight } of entries) {
      const slotData = this.slotState(scope);
      for (const id of inflight.messageIds) {
        this.interruptedWaits.delete(id);
        this.dispatchAttempts.set(id, inflight.attempts?.[id] ?? 1);
      }
      const interrupted =
        inflight.deliveryUsageId && this.state.pendingUsage?.[inflight.deliveryUsageId];
      if (interrupted) interrupted.usage.outcome = "uncertain";
      // 接着做时回到原来那一道（服务端快照里的 laneKey 到了也会是同一个）
      if (inflight.laneKey)
        for (const messageId of inflight.messageIds) this.laneKeys.set(messageId, inflight.laneKey);
      const pids = inflight.runtimePids ?? [];
      const runtimeAlive = anyProcessAlive(pids);
      const resumes = this.state.crashResumes ?? {};
      const used = Math.max(0, ...inflight.messageIds.map((id) => resumes[id] ?? 0));
      // 选目录时退出，上一轮的记录尚未交给这次执行。用它核对风险，实际接入哪一道仍留给 runBatch。
      const waiting = this.state.pendingTools?.[inflight.messageIds[0]!];
      const history = waiting?.executionId === inflight.executionId ? waiting : inflight;
      // 改过东西也能接着做：只要会话还在（它记得已经做到哪），且中断那一刻没有撤不回的对外操作正在跑
      const steps = history.steps ?? [];
      const irreversibleInFlight = steps.some((step) => step.irreversible && !step.done);
      const continuable = !history.mutated || (Boolean(history.threadId) && !irreversibleInFlight);
      const resumable =
        !inflight.delivering &&
        !inflight.pendingTurnStart &&
        continuable &&
        !runtimeAlive &&
        used < this.tuning.crashResumeLimit;
      if (resumable) {
        this.log(
          `[hive] 检测到上次执行中断（${inflight.messageIds.length} 条提及，开始于 ${inflight.startedAt}），${inflight.mutated ? "接着原会话" : "这一轮没有副作用，"}连上后自动继续（第 ${used + 1}/${this.tuning.crashResumeLimit} 次）。`,
        );
        if ((inflight.toolUsed || inflight.mutated) && inflight.threadId)
          slotData.threadId = inflight.threadId;
        if (inflight.toolUsed || inflight.mutated)
          this.saveToolHistory(inflight.messageIds, inflight);
        for (const messageId of inflight.messageIds) {
          this.rememberWaiting(messageId);
          this.crashResumable.set(messageId, used + 1);
          resumes[messageId] = used + 1;
          if (inflight.mutated)
            this.crashNotes.set(messageId, {
              steps,
              ...(inflight.threadId ? { threadId: inflight.threadId } : {}),
              ...(inflight.cwd ? { cwd: inflight.cwd } : {}),
            });
        }
        this.state.crashResumes = resumes;
        if (inflight.minSeq !== undefined) {
          this.crashResumeMinSeq =
            this.crashResumeMinSeq === undefined
              ? inflight.minSeq
              : Math.min(this.crashResumeMinSeq, inflight.minSeq);
        }
      } else {
        const why = inflight.delivering
          ? "这一轮已执行完，回复是否送达尚未确认"
          : inflight.pendingTurnStart
            ? "回合启动未确认，工具可能已经执行"
            : runtimeAlive
              ? "原运行时进程还没退出"
              : !continuable
                ? irreversibleInFlight
                  ? "中断时一个撤不回的对外操作正在执行"
                  : "这一轮有改动且没有可接续的会话"
                : `已自动恢复过 ${used} 次`;
        this.log(
          `[hive] 检测到上次执行中断（${inflight.messageIds.length} 条提及，开始于 ${inflight.startedAt}），${why}，结果未知，不会自动重跑。`,
        );
        // 旧进程还活着要最先判断：其余几种都允许人点「继续」，它活着时继续会让同一任务并行跑两份
        const pending = steps.find((step) => step.irreversible && !step.done);
        const text = runtimeAlive
          ? bridgeText("bridge.crashedRuntimeAlive")
          : inflight.delivering
            ? bridgeText("bridge.uncertain", { reason: "这一轮已执行完，回复是否送达尚未确认。" })
            : inflight.pendingTurnStart
              ? bridgeText("bridge.uncertain", {
                  reason: "回合启动未确认，工具可能已经执行，请先核对结果。",
                })
              : pending
                ? bridgeText("bridge.crashedIrreversible", { step: pending.summary })
                : used > 0
                  ? bridgeText("bridge.crashedAfterResume", { count: used })
                  : bridgeText("bridge.crashedMidTurn");
        // 人之后点「继续」要接上中断的那一轮的会话（目录没变时）：它可能是这一轮新开的，还没写进 state
        const slotCwd = slotData.workspace ?? this.defaultCwd;
        if (
          inflight.threadId &&
          !runtimeAlive &&
          (!inflight.cwd || !slotCwd || inflight.cwd === slotCwd)
        )
          slotData.threadId = inflight.threadId;
        for (const messageId of inflight.messageIds) {
          // 此时尚未加入房间。先记在原轮次下，等快照确认仍归这一轮后才上报。
          (this.state.undeliveredReports ??= {})[messageId] = {
            messageId,
            attempt: inflight.attempts?.[messageId] ?? 1,
            status: "uncertain",
            ...said(text),
          };
          this.rememberProcessed(messageId);
          // 人之后点「继续」时交给 Agent：中断前做过哪些改动、哪一步可能没做完（跨重启也要在）
          if (!runtimeAlive) this.rememberInterruptedSteps(messageId, steps);
        }
      }
      this.setInflight(scope, undefined);
    }
    delete this.state.inflight;
    delete this.state.inflights;
    await this.saveState();
  }

  private rememberInterruptedSteps(messageId: string, steps: ExecutionStep[]): void {
    if (!steps.length) return;
    this.state.interruptedSteps = {
      ...Object.fromEntries(Object.entries(this.state.interruptedSteps ?? {}).slice(-49)),
      [messageId]: steps,
    };
  }

  /**
   * 重试计时器和准备中的请求都不会跨进程保留。其他任务可能已推进消息游标，
   * 所以按快照里的调用核对原轮次，不依赖补拉到原文。没有新执行意图时不自动重放。
   */
  private reconcileInterruptedWaits(known: ReadonlyMap<string, Invocation>): void {
    for (const [messageId, attempt] of this.interruptedWaits) {
      if (this.isLocal(messageId)) continue;
      const invocation = known.get(messageId);
      if (invocation?.status === "queued" && invocation.attempts !== attempt) {
        // 新轮仍要正常接收，不能带入旧轮的工具或将新轮标为已处理。
        this.clearWaiting(messageId);
        continue;
      }
      const steps = this.state.pendingTools?.[messageId]?.steps ?? [];
      this.rememberProcessed(messageId, attempt);
      if (
        !invocation ||
        !canReplayTerminal({ attempt }, invocation) ||
        invocation.status === "waiting_human" ||
        this.state.undeliveredReports?.[messageId]
      )
        continue;
      this.dispatchAttempts.set(messageId, attempt);
      this.cancelledEarly.delete(messageId);
      if (invocation.status === "cancelling" || invocation.messageRecalled) {
        this.room.report({
          messageId,
          attempt,
          status: "cancelled",
          ...said(bridgeText("bridge.stoppedWhileWaiting")),
        });
        continue;
      }
      this.rememberInterruptedSteps(messageId, steps);
      const pending = steps.find((step) => step.irreversible && !step.done);
      this.room.report({
        messageId,
        attempt,
        status: "uncertain",
        ...said(
          pending
            ? bridgeText("bridge.crashedIrreversible", { step: pending.summary })
            : bridgeText("bridge.reconnectedGone"),
        ),
      });
    }
    this.interruptedWaits.clear();
  }

  /**
   * 重连拿到快照后，处理上次进程退出时可以安全重跑的提及：调用还在执行或已判超时（没被人收起）就按原消息重新排队；
   * 已被人停止的回报为已停止；已经落定的（人处理过、别处已完成）不再管。拿不到原文的报结果未知。
   */
  private async resumeCrashedMentions(
    known: Map<string, Invocation>,
    fetched: ChatMessage[],
    snapshot: Snapshot,
  ): Promise<void> {
    if (this.crashResumable.size === 0) return;
    const byId = new Map<string, ChatMessage>();
    for (const message of [...snapshot.messages, ...fetched]) byId.set(message.id, message);
    const missing = [...this.crashResumable.keys()].filter((id) => !byId.has(id));
    if (missing.length > 0) {
      const from = Math.max(0, (this.crashResumeMinSeq ?? 1) - 1);
      // 补拉失败直接抛出：待恢复记录还在，onSnapshot 的调用方断开重连后再来一次
      for (const message of (await this.room.fetchMessages(from)).messages) {
        byId.set(message.id, message);
      }
    }
    for (const [messageId, count] of [...this.crashResumable]) {
      const invocation = known.get(messageId);
      const message = byId.get(messageId);
      this.crashResumable.delete(messageId);
      if (this.isLocal(messageId) || this.state.processedMessageIds.includes(messageId)) continue;
      if (invocation && invocation.attempts !== this.dispatchAttempts.get(messageId)) {
        // 另一进程已接手新轮。旧进程既不能自动重跑，也不能替新轮上报「已不在进行」。
        this.rememberProcessed(messageId);
        continue;
      }
      const status = invocation?.status;
      if (status === "cancelling") {
        this.rememberProcessed(messageId);
        this.room.report({
          messageId,
          status: "cancelled",
          ...said(bridgeText("bridge.crashResumeStopped")),
        });
        continue;
      }
      const resolved = Boolean(invocation?.resolution);
      // 快照总带着所有没落定的调用：找不到说明早已落定（完成、失败、被人收起）
      if (
        (snapshot.invocations && !invocation) ||
        !message ||
        message.deletedAt ||
        resolved ||
        (status !== undefined &&
          status !== "running" &&
          status !== "timed_out" &&
          status !== "queued")
      ) {
        // 人已经收起或停止、调用已经落定、原消息撤回：不再自动重跑
        if (!message && !resolved && (status === "running" || status === "timed_out")) {
          this.room.report({
            messageId,
            status: "uncertain",
            ...said(bridgeText("bridge.crashedMidTurn")),
          });
        }
        this.rememberProcessed(messageId);
        continue;
      }
      this.log(
        `[hive] #${message.seq} 上次处理中途进程退出，自动重新执行（第 ${count}/${this.tuning.crashResumeLimit} 次）`,
      );
      if (invocation?.lead) this.leadMessages.add(messageId);
      this.enqueue(message, { invited: true });
    }
    await this.saveState();
  }

  private async onSnapshot(snapshot: Snapshot): Promise<void> {
    this.ownParticipantId = snapshot.self.id;
    this.applyPersona(snapshot.self.persona);
    if (this.pausedByHost) {
      this.pausedByHost = false;
      this.log("[hive] 房主已恢复，重新回到房间。");
    }
    this.log(`[hive] 已加入 #${this.options.roomId}，公共消息最新 seq=${snapshot.latestSeq}`);
    this.deliverSaved(snapshot);
    // 只为新接手的排队任务取轮次，不能在重连时把还在本地执行的任务改绑到另一进程的新轮。
    for (const invocation of snapshot.invocations ?? []) {
      const id = invocation.messageId;
      if (
        invocation.agentId === this.ownParticipantId &&
        invocation.status === "queued" &&
        !this.isLocal(id) &&
        !this.crashResumable.has(id)
      ) {
        this.dispatchAttempts.set(id, invocation.attempts);
        if (invocation.lead) this.leadMessages.add(id);
        else this.leadMessages.delete(id);
      }
    }
    if (!this.stateExisted) {
      // 首次加入不回放历史聊天，但服务端仍为本 Agent 挂着的 queued 调用要接着做，
      // 否则这些 @ 永远没人处理，最后被扫成"结果未知"
      for (const invocation of snapshot.invocations ?? [])
        if (invocation.agentId === this.ownParticipantId && invocation.laneKey)
          this.laneKeys.set(invocation.messageId, invocation.laneKey);
      const queued = new Set(
        (snapshot.invocations ?? [])
          .filter(
            (invocation) =>
              invocation.agentId === this.ownParticipantId && invocation.status === "queued",
          )
          .map((invocation) => invocation.messageId),
      );
      this.state.lastProcessedSeq = snapshot.latestSeq;
      this.stateExisted = true;
      await this.saveState();
      for (const message of snapshot.messages) {
        if (queued.delete(message.id)) this.enqueue(message, { invited: true });
      }
      // 快照只带最近的消息；更早的提及拿不到原文，如实报告并交给人决定是否重试
      for (const messageId of queued) {
        this.room.report({
          messageId,
          status: "failed",
          ...said(bridgeText("bridge.beyondCatchUp")),
        });
      }
      return;
    }
    const known = new Map<string, Invocation>();
    const stopping: string[] = [];
    for (const invocation of snapshot.invocations ?? []) {
      if (invocation.agentId !== this.ownParticipantId) continue;
      known.set(invocation.messageId, invocation);
      // 调用快照包含仍在执行的老任务，即使触发消息已经滚出了最近消息列表。
      if (invocation.messageRecalled) this.onRecalled(invocation.messageId);
      if (
        (invocation.status === "cancelling" || invocation.status === "cancelled") &&
        this.isLocal(invocation.messageId)
      )
        stopping.push(invocation.messageId);
      if (invocation.laneKey) this.laneKeys.set(invocation.messageId, invocation.laneKey);
    }
    if (snapshot.invocations) this.reconcileInterruptedWaits(known);
    for (const id of stopping) {
      if (!this.activeSlotForMessage(id)?.active?.cancelled.has(id)) this.cancel(id, stopping);
    }
    for (const message of snapshot.messages) if (message.deletedAt) this.onRecalled(message.id);
    const missed = await this.room.fetchMessages(this.state.lastProcessedSeq);
    // 较新的会话可能已推进全局游标，服务端仍在排队的较早任务不能漏掉。
    const pendingIds = new Set(missed.messages.map((item) => item.id));
    for (const invocation of known.values()) {
      if (
        invocation.status !== "queued" ||
        pendingIds.has(invocation.messageId) ||
        this.isLocal(invocation.messageId)
      )
        continue;
      const message =
        snapshot.messages.find((item) => item.id === invocation.messageId) ??
        (await this.room.fetchMessageById(invocation.messageId));
      if (message && (message.sessionId || this.state.roomSessionSeqs))
        missed.messages.push(message);
    }
    missed.messages.sort((a, b) => a.seq - b.seq);
    for (const message of missed.messages) if (message.deletedAt) this.onRecalled(message.id);
    // 先把上次进程退出时可以安全重跑的排回队里：它们算作本地在办，下面就不会被当成「已不在进行」
    await this.resumeCrashedMentions(known, missed.messages, snapshot);
    for (const message of missed.messages) {
      const invocation = known.get(message.id);
      // 被移出期间的 @ 没有派发任务，重新加入也不补做。
      if (!invocation && message.seq <= (snapshot.self.roomSinceSeq ?? 0)) continue;
      if (!this.isEligible(message, Boolean(invocation))) continue;
      // 服务端是调用状态的权威：被拦下、已停止或已结束的提及不再补做
      if (snapshot.invocations && invocation && invocation.status !== "queued") {
        if (
          (invocation.status === "running" || invocation.status === "timed_out") &&
          !this.isLocal(message.id)
        ) {
          this.room.report({
            messageId: message.id,
            attempt: invocation.attempts,
            status: "uncertain",
            ...said(bridgeText("bridge.reconnectedGone")),
          });
          this.rememberProcessed(message.id, invocation.attempts);
        }
        continue;
      }
      this.enqueue(message, { invited: Boolean(invocation) });
    }
    await this.saveState();
  }

  private isEligible(message: ChatMessage, invited = false): boolean {
    return shouldProcessMention({
      message,
      username: this.options.username,
      ownParticipantId: this.ownParticipantId,
      processedMessageIds: this.state.processedMessageIds,
      invited,
    });
  }

  private isLocal(messageId: string): boolean {
    if (this.waitingResume.has(messageId) || this.steering.has(messageId)) return true;
    for (const slot of this.slots.values()) {
      if (slot.pending.some((message) => message.id === messageId)) return true;
      if (slot.active?.messages.some((message) => message.id === messageId)) return true;
    }
    return false;
  }

  private enqueue(
    message: ChatMessage,
    options: { retry?: boolean; invited?: boolean; steer?: boolean; first?: boolean } = {},
  ): void {
    if (this.stopped) return;
    const slot = this.slotOf(this.scopeOf(message));
    this.cancelSlotIdleTimer(slot);
    // 停下当前，改做这条：排到队首，下一轮只做它（不和别的排队消息合在一起）
    if (options.first) {
      this.soloNext.add(message.id);
      const index = slot.pending.findIndex((item) => item.id === message.id);
      if (index > 0) slot.pending.unshift(...slot.pending.splice(index, 1));
      if (index >= 0) return;
    }
    // 人要求引导：已经在排队的从队里拿出来用来引导当前任务；不能插就留在队里并说明原因
    if (options.steer && slot.pending.some((item) => item.id === message.id)) {
      if (this.canSteer(slot, message)) {
        slot.pending.splice(
          slot.pending.findIndex((item) => item.id === message.id),
          1,
        );
        void this.steerIntoActive(slot, slot.active!, message);
      } else {
        this.reportNotSteered(slot, message);
      }
      return;
    }
    if (options.retry) {
      if (this.retrying.has(message.id) && this.isLocal(message.id)) return;
      // 人显式重试：忽略本地"已处理/已停止"记录，重新开始计数和幂等键
      if (this.interruptedWaits.delete(message.id)) this.clearWaiting(message.id);
      this.state.processedMessageIds = this.state.processedMessageIds.filter(
        (id) => id !== message.id,
      );
      this.forgetProcessedAttempt(message.id);
      this.cancelledEarly.delete(message.id);
      this.attempts.delete(message.id);
      this.sessionRetried.delete(message.id);
      this.executionIds.delete(message.id);
    }
    if (this.isLocal(message.id)) return;
    if (!this.isEligible(message, options.invited)) {
      // 服务端明确派给我的却被判为不处理：记一行，下次「没确认收到」能直接查到原因
      if (options.invited && !this.state.processedMessageIds.includes(message.id))
        this.log(
          `[hive] #${message.seq} 服务端派来的提及未处理（发送者 ${message.senderName}，${message.deletedAt ? "已撤回" : "不符合处理条件"}）`,
        );
      return;
    }
    // 旧轮取消的慢写不能解除新一轮的等待。
    if (options.retry && this.retrying.has(message.id))
      this.retrying.set(message.id, { scope: slot.scope });
    if (this.cancelledEarly.delete(message.id)) {
      this.rememberProcessed(message.id);
      void this.saveState()
        .then(() => {
          this.room.report({
            messageId: message.id,
            status: "cancelled",
            ...said(bridgeText("bridge.cancelledBeforeRun")),
          });
        })
        .catch(() => this.room.report({ messageId: message.id, status: "uncertain" }));
      return;
    }
    this.room.report({ messageId: message.id, status: "received" });
    // 默认排队；只有人明确要求（引导当前任务、发送并引导、Agent 开了自动引导）才插进正在执行的这一轮
    if (options.steer) {
      if (this.canSteer(slot, message)) {
        void this.steerIntoActive(slot, slot.active!, message);
        return;
      }
      this.reportNotSteered(slot, message);
    }
    if (this.soloNext.has(message.id)) slot.pending.unshift(message);
    else slot.pending.push(message);
    this.scheduleDrain(slot, this.tuning.batchWindowMs);
  }

  /** 有正在执行、还能吸收新消息的一轮，而且这个运行时支持引导 */
  private canSteer(slot: SessionSlot, message?: ChatMessage): boolean {
    const runtime = slot.responder ?? this.mainSlot.responder;
    return Boolean(
      !message?.gitHandoff &&
      !slot.active?.messages[0]?.gitHandoff &&
      slot.active?.accepting &&
      runtime?.steer &&
      !slot.active.controller.signal.aborted &&
      // 只插进同一道的那一轮：别的道的消息要在自己的会话里做
      (!message || this.laneOf(message) === slot.active.lane),
    );
  }

  /** Server 没沿用「上次用的任务目录」的说明，按消息记下，开工时写进提示和任务卡片 */
  private readonly workspaceNotices = new Map<string, TaskWorkspaceNotice>();
  private readonly noticeSink: TaskWorkspaceNoticeSink = (messageId, notice) => {
    this.workspaceNotices.set(messageId, notice);
  };

  /**
   * 取走这几条消息的目录说明：任务卡片上写明这次没沿用哪个目录、为什么，返回给 Agent 的系统提示。
   * 每条说明只用一次。
   */
  /** 写进规则的目录说明：房间工作区、当前工作目录，以及没用上房间工作区的原因 */
  private workspaceInfo(cwd: string): WorkspaceInfo {
    const onDefault = cwd === this.defaultCwd;
    return {
      cwd,
      ...(this.options.roomWorkspace ? { roomWorkspace: this.options.roomWorkspace } : {}),
      ...(!onDefault ? { taskDirectory: true } : {}),
      ...(onDefault && this.options.workspaceNote ? { note: this.options.workspaceNote } : {}),
      ...(this.options.noSandbox ? { noSandbox: true } : {}),
    };
  }

  private takeWorkspaceNote(slot: SessionSlot, messages: ChatMessage[]): string | undefined {
    const notices = messages.flatMap((message) => {
      const notice = this.workspaceNotices.get(message.id);
      if (!notice) return [];
      this.workspaceNotices.delete(message.id);
      this.room.report({
        messageId: message.id,
        status: "running",
        ...said(
          bridgeText("bridge.worktreeFocusDropped", { path: notice.path, reason: notice.reason }),
        ),
      });
      return [notice];
    });
    const notice = notices[0];
    if (!notice) return undefined;
    return `（系统提示）你上次用的任务目录 ${notice.path} 不能再用：${notice.reason}\n这次没有沿用它，你现在在房间的默认工作目录 ${slot.cwd ?? this.defaultCwd ?? ""}。这一轮要改代码、提交，先用 hive_worktree_create 以新的 slug 建任务目录，再按 runtimeHandoff 到新目录里做；不要在默认工作目录里改代码，也不要回旧目录里切分支。只读的查询、回答不受影响。`;
  }

  private async taskWorkspaces(
    messages: ChatMessage[],
    options?: TaskWorkspaceLookupOptions,
  ): Promise<Map<string, TaskWorkspaceSelection>> {
    const runtime = this.options.taskWorkspace;
    if (!runtime) return new Map(messages.map((message) => [message.id, undefined]));
    const ids = messages.map((message) => message.id);
    const selections = runtime.resolveMany
      ? await (options
          ? runtime.resolveMany(ids, this.noticeSink, options)
          : runtime.resolveMany(ids, this.noticeSink))
      : new Map(
          await Promise.all(
            ids.map(async (id) => [id, await runtime.resolve(id, this.noticeSink)] as const),
          ),
        );
    if (ids.some((id) => !selections.has(id)))
      throw new AgentNonRetryableError("Incomplete managed task workspace selection");
    return selections;
  }

  private async selectTaskWorkspace(
    slot: SessionSlot,
    messageId: string,
    prepared?: { path: TaskWorkspaceSelection },
    lane = this.currentLane(slot.scope),
  ): Promise<boolean> {
    const runtime = this.options.taskWorkspace;
    if (!runtime || !this.defaultCwd) return false;
    const selected =
      (prepared ? prepared.path : await runtime.resolve(messageId, this.noticeSink)) ??
      this.defaultCwd;
    if (selected instanceof TaskWorkspaceRemovedError) throw selected;
    const independent =
      slot.scope === MAIN_LANE ||
      slot.ownsResponder ||
      Boolean(this.options.createResponder) ||
      this.effectiveMaxConcurrency() > 1;
    const currentCwd = independent ? slot.cwd : this.mainSlot.cwd;
    const changed = selected !== currentCwd;
    if (changed) {
      if (independent) {
        if (slot.ownsResponder && slot.responder) await slot.responder.close?.();
        slot.responder =
          slot.scope === MAIN_LANE
            ? runtime.responder(selected)
            : runtime.responder(selected, slot.scope);
        slot.ownsResponder = true;
        slot.cwd = selected;
        slot.publisher = this.makePublisher(selected);
        if (slot.scope === MAIN_LANE) {
          this.responder = slot.responder;
          this.options.cwd = selected;
        }
      } else {
        if (this.mainSlot.ownsResponder && this.mainSlot.responder)
          await this.mainSlot.responder.close?.();
        const next =
          slot.scope === MAIN_LANE
            ? runtime.responder(selected)
            : runtime.responder(selected, slot.scope);
        this.mainSlot.responder = next;
        this.mainSlot.ownsResponder = true;
        this.mainSlot.cwd = selected;
        this.mainSlot.publisher = this.makePublisher(selected);
        this.mainSlot.instructions = this.instructionsFor(selected);
        this.responder = next;
        this.options.cwd = selected;
        slot.responder = next;
        slot.ownsResponder = false;
        slot.cwd = selected;
        slot.publisher = this.makePublisher(selected);
      }
    } else if (!independent) {
      slot.responder = this.mainSlot.responder ?? this.responder;
      slot.ownsResponder = false;
      slot.cwd = selected;
      slot.publisher = this.makePublisher(selected);
    }
    const slotData = this.slotState(slot.scope);
    if (selected !== slotData.workspace || lane !== this.currentLane(slot.scope))
      this.switchSession(slot, selected, lane);
    slot.instructions = this.instructionsFor(slot.cwd);
    await this.saveState();
    return changed;
  }

  /** 房间子会话的隔离始终生效，分道开关只影响其内部的委派。 */
  private laneOf(message: ChatMessage): string {
    const task = this.lanesEnabled ? (this.laneKeys.get(message.id) ?? MAIN_LANE) : MAIN_LANE;
    return message.sessionId ? `session/${message.sessionId}/${task}` : task;
  }

  private defaultLane(scope: string): string {
    return scope === MAIN_LANE ? MAIN_LANE : `session/${scope}/${MAIN_LANE}`;
  }

  /** 指定会话槽当前所在的那一道 */
  private currentLane(scope = MAIN_LANE): string {
    return this.slotState(scope).lane ?? this.defaultLane(scope);
  }

  /**
   * 换会话：换任务目录或换到另一道（子任务）时，原来那段会话先收起来；要去的目录 + 道以前有会话就接回，
   * 没有才从新会话开始。这样进任务目录做完、再回房间工作区时，原来那段对话还在；
   * 子任务在自己的会话里做，不把房间主对话越拉越长。每个房间子会话槽各自独立切换，互不干扰。
   */
  private switchSession(
    slot: SessionSlot,
    workspace: string | undefined,
    lane = this.currentLane(slot.scope),
  ): void {
    const slotData = this.slotState(slot.scope);
    const from = { workspace: slotData.workspace ?? "", lane: this.currentLane(slot.scope) };
    const to = { workspace: workspace ?? "", lane };
    const same = (item: ParkedSession, key: { workspace: string; lane: string }) =>
      item.workspace === key.workspace && (item.lane ?? MAIN_LANE) === key.lane;
    const currentSeq = this.state.roomSessionSeqs?.[slot.scope] ?? this.state.lastProcessedSeq;
    const parked = (this.state.parkedSessions ?? []).filter(
      (item) => !same(item, to) && !same(item, from),
    );
    if (slotData.threadId) {
      parked.push({
        workspace: from.workspace,
        ...(from.lane !== MAIN_LANE ? { lane: from.lane } : {}),
        threadId: slotData.threadId,
        seenSeq: currentSeq,
        ...(slotData.topicSeq !== undefined ? { topicSeq: slotData.topicSeq } : {}),
        parkedAt: new Date().toISOString(),
        ...(slotData.promptContext?.threadId === slotData.threadId
          ? { promptContext: slotData.promptContext }
          : {}),
        ...(slotData.instructionsDigest ? { instructionsDigest: slotData.instructionsDigest } : {}),
        ...(slotData.briefTurns !== undefined ? { briefTurns: slotData.briefTurns } : {}),
        ...(slotData.lastFullPromptAt ? { lastFullPromptAt: slotData.lastFullPromptAt } : {}),
        ...(slotData.lastTurnEndedAt ? { lastTurnEndedAt: slotData.lastTurnEndedAt } : {}),
        ...(slotData.lastRequestAt ? { lastRequestAt: slotData.lastRequestAt } : {}),
        ...(slotData.lastCacheTtlMs !== undefined
          ? { lastCacheTtlMs: slotData.lastCacheTtlMs }
          : {}),
        ...(slotData.sessionCost?.threadId === slotData.threadId
          ? { sessionCost: slotData.sessionCost }
          : {}),
        ...(slotData.sessionStats?.threadId === slotData.threadId
          ? { sessionStats: slotData.sessionStats }
          : {}),
        ...(slotData.compactedSinceFull ? { compactedSinceFull: true } : {}),
      });
    }
    const restore = (this.state.parkedSessions ?? []).find((item) => same(item, to));
    // 主道的会话最珍贵：超出上限时先丢最早收起的子任务道
    const fromSession = (item: ParkedSession) => roomSessionOf(item.lane) === slot.scope;
    while (parked.filter(fromSession).length > MAX_PARKED_SESSIONS) {
      const index = parked.findIndex(
        (item) =>
          fromSession(item) && item.lane && item.lane !== MAIN_LANE && !item.lane.endsWith("/main"),
      );
      parked.splice(index >= 0 ? index : parked.findIndex(fromSession), 1);
    }
    this.state.parkedSessions = parked;
    if (this.state.parkedSessions.length === 0) delete this.state.parkedSessions;
    delete slotData.threadId;
    delete slotData.sessionCost;
    delete slotData.promptContext;
    delete slotData.instructionsDigest;
    delete slotData.lastFullPromptAt;
    delete slotData.lastTurnEndedAt;
    delete slotData.lastRequestAt;
    delete slotData.lastCacheTtlMs;
    delete slotData.sessionStats;
    // 压缩标记跟着会话走：留在这里会被下一段会话的首轮全量清掉，切回来就不补发了
    delete slotData.compactedSinceFull;
    slotData.briefTurns = 0;
    if (workspace !== undefined) slotData.workspace = workspace;
    if (lane === this.defaultLane(slot.scope)) delete slotData.lane;
    else slotData.lane = lane;
    slot.sessionGap = undefined;
    slot.freshLane = undefined;
    if (!restore) {
      if (lane !== MAIN_LANE && !lane.endsWith("/main")) slot.freshLane = lane;
      return;
    }
    slotData.threadId = restore.threadId;
    if (restore.promptContext) slotData.promptContext = restore.promptContext;
    if (restore.instructionsDigest) slotData.instructionsDigest = restore.instructionsDigest;
    if (restore.briefTurns !== undefined) slotData.briefTurns = restore.briefTurns;
    if (restore.lastFullPromptAt) slotData.lastFullPromptAt = restore.lastFullPromptAt;
    if (restore.lastTurnEndedAt) slotData.lastTurnEndedAt = restore.lastTurnEndedAt;
    if (restore.lastRequestAt) slotData.lastRequestAt = restore.lastRequestAt;
    if (restore.lastCacheTtlMs !== undefined) slotData.lastCacheTtlMs = restore.lastCacheTtlMs;
    if (restore.sessionCost) slotData.sessionCost = restore.sessionCost;
    if (restore.sessionStats) slotData.sessionStats = restore.sessionStats;
    if (restore.compactedSinceFull) slotData.compactedSinceFull = true;
    this.log(
      lane === MAIN_LANE || lane.endsWith("/main")
        ? `[hive] 回到 ${to.workspace || "工作目录"}，接回之前在这里的会话`
        : `[hive] 接回子任务 ${lane.slice(0, 8)} 的会话`,
    );
    if (restore.seenSeq < currentSeq)
      slot.sessionGap = {
        threadId: restore.threadId,
        afterSeq: restore.seenSeq,
        untilSeq: currentSeq,
        lane,
      };
  }

  /** 这一轮结束后会话有多长：运行时报了就用它报的，没报就按字符估 */
  private noteSessionLength(
    slot: SessionSlot,
    promptText: string,
    reply: AgentReply,
    compactWindow?: number,
  ): void {
    if (compactWindow) slot.lastCompactWindow = compactWindow;
    const slotData = this.slotState(slot.scope);
    const threadId = slotData.threadId;
    if (!threadId) return;
    const usage = reply.usage;
    const reported =
      usage?.lastContextTokens ??
      (usage && usage.requests > 0 ? usage.peakContextTokens : undefined);
    slotData.sessionStats = nextSessionStats({
      previous: slotData.sessionStats,
      threadId,
      ...(reported !== undefined ? { contextTokens: reported } : {}),
      promptText,
      replyText: reply.text,
    });
  }

  /**
   * 主道在两件活之间、会话太长或缓存已过期时换一段新会话，并附上按规则拼的交接摘要。
   * 回执、提问的回答、中断后接着做的不换：那是同一件活做到一半。
   * Claude、Codex、Bee 默认不换（renewalSettings），长了由运行时自己压缩；房主手动换新不受影响。
   */
  private async renewMainSession(
    slot: SessionSlot,
    active: ActiveBatch,
    context: ChatMessage[],
  ): Promise<void> {
    const slotData = this.slotState(slot.scope);
    if (
      !this.lanesEnabled ||
      slot.scope !== MAIN_LANE ||
      active.lane !== MAIN_LANE ||
      this.hasRetry(slot.scope) ||
      !slotData.threadId ||
      active.toolUsed
    )
      return;
    const continuing = active.messages.some(
      (message) =>
        message.kind === "receipt" ||
        Boolean(message.replyToMessageId) ||
        this.resumeNotes.has(message.id) ||
        this.crashResumable.has(message.id) ||
        (this.state.crashResumes?.[message.id] ?? 0) > 0,
    );
    if (continuing) return;
    const reason = renewalReason({
      stats: slotData.sessionStats,
      threadId: slotData.threadId,
      settings: renewalSettings(process.env, this.options.provider),
      ...(slot.lastCompactWindow ? { compactWindow: slot.lastCompactWindow } : {}),
      ...(slotData.lastTurnEndedAt ? { lastTurnEndedAt: slotData.lastTurnEndedAt } : {}),
      ...(slotData.lastCacheTtlMs ? { cacheTtlMs: slotData.lastCacheTtlMs } : {}),
    });
    if (!reason) return;
    const afterSeq = Math.max(0, this.state.lastProcessedSeq - 300);
    let history: ChatMessage[];
    try {
      history = (await this.room.fetchMessages(afterSeq, MAIN_LANE)).messages.filter(
        (item) => !item.sessionId && item.seq > (slotData.topicSeq ?? 0),
      );
    } catch {
      // 拿不到房间记录就拼不出摘要：这一轮先不换，下一轮再看
      return;
    }
    const seen = new Set(history.map((message) => message.id));
    history = [...history, ...context.filter((message) => !seen.has(message.id))];
    const triggers = new Set(active.messages.map((message) => message.id));
    const before = history.filter((message) => !triggers.has(message.id));
    // 还有派出去没回执的子任务：回执到了要接着这段会话做，先不换
    if (pendingDelegations(before, this.ownParticipantId).length > 0) return;
    const previous = slotData.threadId;
    this.dropSession(slot.scope);
    const text = buildHandoffSummary({
      messages: before,
      username: this.options.username,
      ownId: this.ownParticipantId,
      reason,
      ...(slot.cwd ? { cwd: slot.cwd } : {}),
      afterSeq,
    });
    slot.pendingHandoff = { threadId: previous, text };
    this.log(
      `[hive] 房间主对话换新会话（${describeRenewal(reason)}），附交接摘要 ${text.length} 字`,
    );
    const note = bridgeText("bridge.sessionRenewed", {
      tokens: formatTokens(reason.contextTokens),
    });
    this.reportAll(active.messages, {
      status: "running",
      ...said(note),
      progress: bridgeTextZh(note).slice(0, 200),
    });
    await this.saveState();
  }

  /** 丢掉指定房间会话槽的当前会话（换新），消息游标、收起的别的会话都保留 */
  private dropSession(scope = MAIN_LANE): void {
    const slotData = this.slotState(scope);
    delete slotData.threadId;
    delete slotData.promptContext;
    delete slotData.instructionsDigest;
    delete slotData.lastFullPromptAt;
    delete slotData.lastTurnEndedAt;
    delete slotData.lastRequestAt;
    delete slotData.lastCacheTtlMs;
    delete slotData.sessionStats;
    delete slotData.compactedSinceFull;
    slotData.briefTurns = 0;
  }

  /** 主道刚换新：这一轮开头附上交接摘要，只用一次 */
  private takeHandoffNote(slot: SessionSlot): string | undefined {
    const handoff = slot.pendingHandoff;
    slot.pendingHandoff = undefined;
    if (!handoff || this.slotState(slot.scope).threadId) return undefined;
    return handoff.text;
  }

  /** 和 StateStore 一样在调用时取快照。慢写不能确认稍后才停止的消息或同一消息的新一轮。 */
  private saveState(state = this.state, onSaved?: () => void): Promise<void> {
    if (!this.retrying.size && !onSaved) return this.store.save(state);
    const finished = [...this.retrying].filter(([id]) => state.processedMessageIds.includes(id));
    const write = this.store.save(state);
    if (!finished.length) return onSaved ? write.then(onSaved) : write;
    return write.then(() => {
      onSaved?.();
      for (const [id, retry] of finished) {
        if (this.retrying.get(id) !== retry) continue;
        this.retrying.delete(id);
        const slot = this.slots.get(retry.scope);
        if (slot) this.scheduleSlotIdleClose(slot);
      }
      // 停止、撤回或迟到的引导可能在没有活动回合时结束最后一条重试。
      return this.applyDeferredNewSessions();
    });
  }

  private busyForRenewal(scope?: string): boolean {
    return scope
      ? Boolean(this.slots.get(scope)?.active) || this.hasRetry(scope)
      : this.anyActiveSlot() || this.retrying.size > 0;
  }

  private renewalRequested(scope: string): boolean {
    return Boolean(
      this.state.newSessionRequested || this.state.newSessionRequestedSessions?.[scope],
    );
  }

  private async applyDeferredNewSessions(): Promise<void> {
    if (this.stopped) return;
    const scopes = Object.keys(this.state.newSessionRequestedSessions ?? {}).filter(
      (scope) => !this.busyForRenewal(scope),
    );
    const all = this.state.newSessionRequested && !this.busyForRenewal();
    if (!scopes.length && !all) return;
    // 全房间换新会清掉分会话请求。先分别通知已安排的会话，再一起保存，期间不让新回合插进来。
    for (const scope of scopes) this.applyNewSession(scope);
    if (all) this.applyNewSession();
    await this.store.save(this.state).catch(() => undefined);
    for (const scope of scopes) this.log(`[hive] 手上的这一轮已结束，已为会话 ${scope} 换成新会话`);
    if (all) this.log("[hive] 手上的这一轮已结束，已换成新会话");
  }

  /**
   * 房主给它换新会话（设置面板、成员右键菜单里的「换新会话」）：
   * - 指定 sessionScope 时只换该房间会话（主对话或某个子会话），互不打断其他并发会话；
   * - 未指定时丢掉在这个房间所有的会话。
   * 正在做事时不打断：先记下并应答，这一轮结束后再换（见 runBatch 收尾）；空闲就马上换。
   */
  private async requestNewSession(requestId: string, sessionScope?: string): Promise<void> {
    if (!this.state) return;
    if (sessionScope) {
      (this.state.newSessionRequestedSessions ??= {})[sessionScope] = new Date().toISOString();
    } else {
      this.state.newSessionRequested = new Date().toISOString();
    }
    // 先落盘再应答：做完之前进程退出，下次启动时照样换
    await this.saveState().catch((error: unknown) =>
      this.log(`[hive] 换新会话的要求没能写进状态文件：${String(error)}`),
    );
    // 落盘这一会儿手上的任务可能刚好做完（收尾时已经换过）：按现在的状态判断、应答。要是还按收到时的
    // 「正忙」应答，就会先发「已生效」、再应答「已安排」，服务端那边的「已安排」一直挂着
    const pending = sessionScope
      ? this.state.newSessionRequestedSessions?.[sessionScope]
      : this.state.newSessionRequested;
    const queued = Boolean(pending) && this.busyForRenewal(sessionScope);
    if (queued) {
      this.log(
        sessionScope
          ? `[hive] 房主要求为会话 ${sessionScope} 换新会话：手上的任务做完后换`
          : "[hive] 房主要求换新会话：手上的任务做完后换",
      );
    } else {
      this.applyNewSession(sessionScope);
      await this.saveState().catch(() => undefined);
      this.log(
        sessionScope
          ? `[hive] 房主要求为会话 ${sessionScope} 换新会话：已丢掉原来的会话，下一轮从新会话开始`
          : "[hive] 房主要求换新会话：已丢掉原来的会话，下一轮从新会话开始",
      );
    }
    this.room.reportNewSessionAck(requestId, queued, sessionScope);
  }

  /** 丢掉本房间全部会话或指定会话槽的会话：消息游标、处理过的消息都保留 */
  private applyNewSession(sessionScope?: string): void {
    const state = this.state;
    if (sessionScope) {
      if (!state.newSessionRequestedSessions?.[sessionScope]) return;
      delete state.newSessionRequestedSessions[sessionScope];
      if (Object.keys(state.newSessionRequestedSessions).length === 0)
        delete state.newSessionRequestedSessions;
      const slotData = this.slotState(sessionScope);
      const parked = state.parkedSessions ?? [];
      const hadParked = parked.some((item) => roomSessionOf(item.lane) === sessionScope);
      const had = Boolean(slotData.threadId) || hadParked;
      const kept = parked.filter((item) => roomSessionOf(item.lane) !== sessionScope);
      if (kept.length > 0) state.parkedSessions = kept;
      else delete state.parkedSessions;
      this.dropSession(sessionScope);
      const slot = this.slots.get(sessionScope);
      if (slot) {
        slot.pendingHandoff = undefined;
        slot.sessionGap = undefined;
        slot.freshLane = undefined;
        if (had) slot.newSessionNote = true;
      } else if (had) {
        this.slotOf(sessionScope).newSessionNote = true;
      }
      this.room.reportNewSessionApplied(sessionScope);
      return;
    }
    if (!state.newSessionRequested) return;
    delete state.newSessionRequested;
    delete state.newSessionRequestedSessions;
    let had = Boolean(state.parkedSessions?.length);
    delete state.parkedSessions;
    for (const scope of this.allKnownScopes()) {
      if (this.slotState(scope).threadId) had = true;
      this.dropSession(scope);
    }
    for (const slot of this.slots.values()) {
      slot.pendingHandoff = undefined;
      slot.sessionGap = undefined;
      slot.freshLane = undefined;
      if (had) slot.newSessionNote = true;
    }
    this.room.reportNewSessionApplied();
  }

  /** 刚按房主的要求换了新会话：这一轮开头说明一次，免得它以为自己还记得之前的对话 */
  private takeNewSessionNote(slot: SessionSlot): string | undefined {
    if (!slot.newSessionNote) return undefined;
    slot.newSessionNote = false;
    if (this.slotState(slot.scope).threadId) return undefined;
    return "（系统提示）房主给你换了一个新会话：之前的对话不在这里，这是新会话的第一轮。房间里的聊天记录都还在，需要时用 hive_room_read 补读；已经做完的事不要重做。";
  }

  /** 接回的会话没看到的那段消息（在别的任务目录里处理的），这一轮开头告诉 Agent，只说一次 */
  private takeSessionGapNote(slot: SessionSlot): string | undefined {
    const gap = slot.sessionGap;
    slot.sessionGap = undefined;
    if (!gap || gap.threadId !== this.slotState(slot.scope).threadId) return undefined;
    const args = JSON.stringify({ afterSeq: gap.afterSeq });
    if (gap.lane !== MAIN_LANE && !gap.lane.endsWith("/main"))
      return `（系统提示）这是你之前处理这件子任务时的那段对话，已接回。之后你在房间主对话或别的子任务里处理过一些消息（#${gap.afterSeq + 1}～#${gap.untilSeq} 之间），那些不在这里；下面只附上新消息。需要时用 hive_room_read(${args}) 补读。`;
    return `（系统提示）这是你之前在当前工作目录里的那段对话，已接回。之后你在别的任务目录或子任务里处理过一些消息（#${gap.afterSeq + 1}～#${gap.untilSeq} 之间），那些对话不在这里；下面只附上新消息。需要了解当时做了什么时，用 hive_room_read(${args}) 补读。`;
  }

  /** 刚为一件子任务开了单独的会话：这一轮开头说明它看不到房间主对话，只说一次 */
  private takeFreshLaneNote(slot: SessionSlot): string | undefined {
    const lane = slot.freshLane;
    slot.freshLane = undefined;
    if (!lane || lane !== this.currentLane(slot.scope) || this.slotState(slot.scope).threadId)
      return undefined;
    return `（系统提示）这是为这件子任务单独开的新对话，看不到你在房间主对话和其它子任务里的上下文。照任务说明做；缺背景时用 hive_room_read 补读相关消息，或在回执里说明需要什么。`;
  }

  private reportNotSteered(slot: SessionSlot, message: ChatMessage): void {
    const runtime = slot.responder ?? this.mainSlot.responder;
    this.room.report({
      messageId: message.id,
      status: "received",
      ...said(bridgeText(runtime?.steer ? "bridge.notSteeredQueued" : "bridge.steerUnsupported")),
    });
  }

  /** 把新消息插进正在运行的这一轮（Codex turn/steer、Claude 流式输入、ACP steering），插不进去就退回排队 */
  private async steerIntoActive(
    slot: SessionSlot,
    active: ActiveBatch,
    message: ChatMessage,
  ): Promise<void> {
    this.steering.add(message.id);
    let steered = false;
    let queuedDetail: BridgeText | undefined;
    try {
      const selected = this.options.taskWorkspace
        ? await this.options.taskWorkspace.resolve(message.id, this.noticeSink)
        : undefined;
      if (selected instanceof TaskWorkspaceRemovedError) {
        this.rememberProcessed(message.id);
        if (!(await this.saveBatchState([message]))) return;
        this.room.report({
          messageId: message.id,
          status: "completed",
          ...said(bridgeText("bridge.worktreeCleaned", { path: selected.path })),
        });
        return;
      }
      if (selected && selected !== active.workspace) {
        queuedDetail = bridgeText("bridge.worktreeSteerQueued", { path: selected });
      } else {
        const runtime = slot.responder ?? this.mainSlot.responder;
        const note = this.takeWorkspaceNote(slot, [message]);
        const [answered] = await this.answeredQuestions([message], []);
        const steer = buildSteerPrompt(
          message,
          await this.attachmentPaths([message]),
          answered,
          this.dispatchFor([message]),
        );
        const prompt = note ? `${note}\n\n${steer}` : steer;
        if (
          slot.active === active &&
          active.accepting &&
          !active.controller.signal.aborted &&
          !this.cancelledEarly.has(message.id) &&
          runtime &&
          (slot.responder ?? this.mainSlot.responder) === runtime
        ) {
          this.room.report({
            messageId: message.id,
            status: "received",
            ...said(bridgeText("bridge.steering")),
          });
          steered = await runtime.steer!(prompt);
        }
      }
    } catch (error) {
      if (
        error instanceof AgentExecutionUncertainError ||
        error instanceof AgentNonRetryableError
      ) {
        this.rememberProcessed(message.id);
        if (!(await this.saveBatchState([message]))) return;
        this.room.report({
          messageId: message.id,
          status: error instanceof AgentNonRetryableError ? "failed" : "uncertain",
          ...said(
            error instanceof AgentNonRetryableError
              ? bridgeText("bridge.unsafe", { reason: error.message.slice(0, 380) })
              : bridgeText("bridge.steerUnconfirmed"),
          ),
        });
        return;
      }
      steered = false;
    } finally {
      this.steering.delete(message.id);
    }
    if (this.cancelledEarly.delete(message.id)) {
      if (steered && slot.active === active && active.accepting) {
        active.messages.push(message);
        active.cancelled.add(message.id);
      } else if (!steered) {
        this.rememberProcessed(message.id);
        if (!(await this.saveBatchState([message]))) return;
        this.room.report({
          messageId: message.id,
          status: "cancelled",
          ...said(bridgeText("bridge.steerRemoved")),
        });
      } else {
        this.rememberProcessed(message.id);
        if (!(await this.saveBatchState([message]))) return;
        this.room.report({
          messageId: message.id,
          status: "uncertain",
          ...said(bridgeText("bridge.steerCancelRace")),
        });
      }
      return;
    }
    // A confirmed steer that races completion may already have run; never queue it twice.
    if (steered && (slot.active !== active || !active.accepting)) {
      this.rememberProcessed(message.id);
      if (!(await this.saveBatchState([message]))) return;
      this.room.report({
        messageId: message.id,
        status: "uncertain",
        ...said(bridgeText("bridge.steerEndRace")),
      });
      return;
    }
    if (steered && slot.active === active && active.accepting) {
      active.messages.push(message);
      // 并入的消息也写进执行意图：进程这时退出，重启后和本轮其它提及一起判断能否重跑
      const inflight = this.getInflight(slot.scope);
      if (inflight?.executionId === active.executionId) {
        inflight.messageIds = [...inflight.messageIds, message.id];
        (inflight.attempts ??= {})[message.id] = this.dispatchAttempts.get(message.id) ?? 1;
        inflight.minSeq = Math.min(inflight.minSeq ?? message.seq, message.seq);
        void this.saveState().catch(() => undefined);
      }
      const host = active.messages[0]!;
      this.log(`[hive] #${message.seq} 已并入正在进行的 #${host.seq}`);
      this.room.report({
        messageId: message.id,
        status: "running",
        ...said(bridgeText("bridge.steered", { seq: host.seq })),
      });
      this.syncTyping();
      // 执行过程里标出引导的位置，看得出 Agent 从哪一步开始调整
      const at = new Date().toISOString();
      for (const item of active.messages.filter((entry) => entry.id !== message.id)) {
        this.room.trace(item.id, [
          {
            id: `steer:${message.id}`,
            kind: "text",
            text: `↳ ${message.senderName} 引导：${message.content}`.slice(0, 2000),
            startedAt: at,
            endedAt: at,
          },
        ]);
      }
      return;
    }
    this.room.report({
      messageId: message.id,
      status: "received",
      ...said(queuedDetail ?? bridgeText("bridge.steerLate")),
    });
    slot.pending.push(message);
    this.scheduleDrain(slot, this.tuning.batchWindowMs);
  }

  private scheduleDrain(slot: SessionSlot, delayMs: number): void {
    if (slot.batchTimer || this.stopped) return;
    slot.batchTimer = setTimeout(() => {
      slot.batchTimer = undefined;
      void this.drainSlot(slot);
    }, delayMs);
    slot.batchTimer.unref?.();
  }

  private drainSlot(slot: SessionSlot): Promise<void> {
    if (slot.draining) return slot.draining;
    slot.draining = (async () => {
      while (slot.pending.length > 0 && !this.stopped) {
        if (!(await this.acquireSlotPermit(slot))) break;
        try {
          const first = slot.pending[0];
          if (!first) continue;
          const candidates = slot.pending.slice(
            0,
            first.gitHandoff || this.soloNext.has(first.id) ? 1 : this.tuning.maxBatchSize,
          );
          let prepared: { path: TaskWorkspaceSelection } | undefined;
          let count = candidates.length;
          // 一轮只做同一道的消息：子任务和房间主对话各用各的会话
          const lane = this.laneOf(first);
          // 续接有工具记录的任务时，不能把新任务或另一批的步骤一起带入。
          const previous = this.state.pendingTools?.[first.id]?.executionId;
          const boundary = candidates.findIndex(
            (message) =>
              (message !== first && !!message.gitHandoff) ||
              this.laneOf(message) !== lane ||
              this.state.pendingTools?.[message.id]?.executionId !== previous,
          );
          if (boundary >= 0) count = boundary;
          if (this.options.taskWorkspace) {
            try {
              const selections = await this.taskWorkspaces(candidates);
              prepared = { path: selections.get(first.id) };
              if (prepared.path instanceof TaskWorkspaceRemovedError) count = 1;
              const directory = prepared.path ?? this.defaultCwd;
              const different = candidates.findIndex(
                (message) => (selections.get(message.id) ?? this.defaultCwd) !== directory,
              );
              if (different >= 0) count = Math.min(count, different);
            } catch {
              count = 1;
            }
          }
          if (this.stopped) break;
          if (slot.pending[0]?.id !== first.id) continue;
          const batch = candidates
            .slice(0, count)
            .filter((message, index) => slot.pending[index]?.id === message.id);
          if (!batch.length) continue;
          this.soloNext.delete(first.id);
          slot.pending.splice(0, batch.length);
          this.releaseQueued(batch.map((message) => message.id));
          await this.runBatch(slot, batch, prepared);
        } finally {
          this.releaseSlotPermit();
        }
      }
    })().finally(() => {
      slot.draining = undefined;
      if (slot.pending.length > 0 && !this.stopped) {
        this.scheduleDrain(slot, 0);
      } else {
        this.scheduleSlotIdleClose(slot);
      }
    });
    return slot.draining;
  }

  private onRecalled(messageId: string): void {
    if (this.isLocal(messageId)) this.recalled.add(messageId);
  }

  /** 成员列表的忙闲：正在跑一轮，或有任务在等上游恢复后自动继续；并发模式下附带分会话活跃轮次 */
  private syncTyping(): void {
    // 忙闲包括待重试，工具归属只看实际在跑的这一批（含已确认并入的引导）。
    const concurrent = this.effectiveMaxConcurrency() > 1;
    const turnsBySession: Record<string, ActiveTurnRef[]> = {};
    const flat: ActiveTurnRef[] = [];
    for (const slot of this.slots.values()) {
      const refs = (slot.active?.messages ?? []).map(({ id }) => ({
        messageId: id,
        attempt: this.dispatchAttempts.get(id) ?? 1,
      }));
      if (refs.length > 0) {
        if (concurrent) turnsBySession[slot.scope] = refs;
        flat.push(...refs);
      }
    }
    this.room.setTyping(
      this.anyActiveSlot() || this.waitingHeartbeats.size > 0,
      flat,
      concurrent && Object.keys(turnsBySession).length > 0 ? turnsBySession : undefined,
    );
  }

  private removeWaitingResume(messageId: string): boolean {
    const timer = this.waitingResume.get(messageId);
    if (!timer) return false;
    this.waitingResume.delete(messageId);
    if (![...this.waitingResume.values()].includes(timer)) {
      clearTimeout(timer);
      this.stopWaitingHeartbeat(timer);
    }
    return true;
  }

  private saveCancellation(messageId: string, detail: BridgeText): void {
    const attempt = this.dispatchAttempts.get(messageId) ?? 1;
    this.rememberProcessed(messageId);
    const retry = this.retrying.get(messageId);
    void this.saveState(this.state, () => {
      this.room.report({ messageId, attempt, status: "cancelled", ...said(detail) });
    }).catch(() => {
      this.room.report({
        messageId,
        attempt,
        status: "uncertain",
        ...said(bridgeText("bridge.cancelNotPersisted")),
      });
      // 停止最后一条重试后可能不会再有写入。只补写一次，不重发回执或重跑模型。
      if (!retry || !this.renewalRequested(retry.scope)) return;
      const timer = setTimeout(() => {
        if (!this.stopped && this.retrying.get(messageId) === retry)
          void this.saveState().catch(() => undefined);
      }, 500);
      timer.unref?.();
    });
  }

  /**
   * 停止一条消息的处理。turn 是服务端一起停的同轮消息（人停的是整轮）：在跑的这一轮里有它们就一并
   * 标为停止，不等几条停止请求逐条到达，免得中间误判成「同轮还有没停的」而上报停止被推迟。
   */
  private cancel(messageId: string, turn?: string[]): void {
    // 正在等待自动继续：直接取消，不用等计时器
    if (this.removeWaitingResume(messageId)) {
      this.resumeNotes.delete(messageId);
      this.syncTyping();
      this.log(`[hive] 等待自动继续的 ${messageId} 已被停止`);
      this.saveCancellation(messageId, bridgeText("bridge.stoppedWhileWaiting"));
      return;
    }
    for (const slot of this.slots.values()) {
      const pendingIndex = slot.pending.findIndex((message) => message.id === messageId);
      if (pendingIndex >= 0) {
        slot.pending.splice(pendingIndex, 1);
        this.releaseQueued([messageId]);
        this.scheduleSlotIdleClose(slot);
        this.log(`[hive] 排队中的提及 ${messageId} 已被停止`);
        this.saveCancellation(messageId, bridgeText("bridge.queuedRemoved"));
        return;
      }
    }
    const activeSlot = this.activeSlotForMessage(messageId);
    const active = activeSlot?.active;
    if (active) {
      const together = new Set([messageId, ...(Array.isArray(turn) ? turn : [])]);
      const stopping = active.messages.filter(
        (message) => together.has(message.id) && !active.cancelled.has(message.id),
      );
      for (const message of stopping) active.cancelled.add(message.id);
      for (const [controller, id] of active.gitPublications ?? []) {
        if (active.cancelled.has(id)) controller.abort();
      }
      // 合批中只要还有未被停止的消息，就继续这一轮
      if (active.messages.every((message) => active.cancelled.has(message.id))) {
        this.log("[hive] 收到停止请求，正在中断当前回合");
        active.controller.abort();
        return;
      }
      // 这一轮不会马上停：如实告诉服务端，别让这几条一直显示「停止中」。
      // 重复的停止请求（已标过的）也再说一次，服务端可能刚又把它改成了停止中
      const deferred = stopping.length > 0 ? stopping : [{ id: messageId }];
      this.log(`[hive] 收到停止请求，但同一轮还有没停的消息，这一轮继续`);
      for (const message of deferred) {
        this.room.report({
          messageId: message.id,
          status: "running",
          stopDeferred: true,
          ...said(bridgeText("bridge.stopDeferred")),
        });
      }
      return;
    }
    // 这一轮早已结束（比如结果未知后人又点了停止）：这边没有在跑的回合，立即回复，
    // 否则服务端会一直显示「停止中」，要等 10 分钟超时才放开。仍报结果未知：
    // 当初中断时工具子进程是否停下并没有确认，不能借这次停止把它洗成可重试的「已停止」
    if (this.state.processedMessageIds.includes(messageId)) {
      // 重连时取消通知可以紧跟快照、先于异步补拉处理。保留原轮已知的结局，等快照校验后补发。
      if (this.state.undeliveredReports?.[messageId]) return;
      this.log(`[hive] ${messageId} 这一轮已经结束，没有在跑的回合`);
      this.room.report({
        messageId,
        // 只回答本机实际处理的那一轮。当前快照里的重试可能属于另一进程。
        attempt: this.state.processedAttempts?.[messageId] ?? 1,
        status: "uncertain",
        ...said(bridgeText("bridge.alreadyEnded")),
      });
      return;
    }
    this.cancelledEarly.add(messageId);
  }

  private saveToolHistory(ids: string[], { executionId, threadId, mutated, steps }: ToolHistory) {
    const history: ToolHistory = {
      executionId,
      ...(threadId ? { threadId } : {}),
      ...(mutated ? { mutated: true } : {}),
      ...(steps?.length ? { steps: recentSteps(steps) } : {}),
    };
    for (const id of ids) (this.state.pendingTools ??= {})[id] = history;
  }

  private rememberWaiting(messageId: string): void {
    (this.state.waitingAttempts ??= {})[messageId] = this.dispatchAttempts.get(messageId) ?? 1;
  }

  private clearWaiting(messageId: string) {
    const attempts = this.state.waitingAttempts;
    if (attempts) {
      delete attempts[messageId];
      if (!Object.keys(attempts).length) delete this.state.waitingAttempts;
    }
    const pending = this.state.pendingTools;
    if (!pending) return;
    delete pending[messageId];
    if (!Object.keys(pending).length) delete this.state.pendingTools;
  }

  private forgetProcessedAttempt(messageId: string): void {
    const attempts = this.state.processedAttempts;
    if (!attempts || !(messageId in attempts)) return;
    delete attempts[messageId];
    if (!Object.keys(attempts).length) delete this.state.processedAttempts;
  }

  private rememberProcessed(
    messageId: string,
    attempt = this.dispatchAttempts.get(messageId) ?? 1,
  ): void {
    this.clearWaiting(messageId);
    this.leadMessages.delete(messageId);
    this.modelOverrides.delete(messageId);
    this.sessionRetried.delete(messageId);
    this.laneKeys.delete(messageId);
    const recent = this.state.processedMessageIds.filter((id) => id !== messageId);
    recent.push(messageId);
    if (attempt > 1) (this.state.processedAttempts ??= {})[messageId] = attempt;
    else this.forgetProcessedAttempt(messageId);
    for (const old of recent.splice(0, Math.max(0, recent.length - 1000))) {
      this.dispatchAttempts.delete(old);
      this.forgetProcessedAttempt(old);
    }
    this.state.processedMessageIds = recent;
    this.attempts.delete(messageId);
    this.upstreamRetries.delete(messageId);
    this.transientRetries.delete(messageId);
    this.executionIds.delete(messageId);
    this.crashResumable.delete(messageId);
    this.crashNotes.delete(messageId);
    if (this.state.crashResumes && messageId in this.state.crashResumes) {
      delete this.state.crashResumes[messageId];
      if (Object.keys(this.state.crashResumes).length === 0) delete this.state.crashResumes;
    }
  }

  private reportAll(messages: ChatMessage[], report: Omit<InvocationReport, "type" | "messageId">) {
    for (const message of messages) this.room.report({ messageId: message.id, ...report });
  }

  private async runBatch(
    slot: SessionSlot,
    initial: ChatMessage[],
    preparedWorkspace?: { path: TaskWorkspaceSelection },
  ): Promise<void> {
    const slotData = this.slotState(slot.scope);
    const skipped = initial.filter(
      (message) =>
        this.recalled.has(message.id) || this.state.processedMessageIds.includes(message.id),
    );
    for (const message of skipped) {
      if (this.recalled.delete(message.id)) {
        this.log(`[hive] #${message.seq} 已被发送者撤回，跳过处理`);
        this.rememberProcessed(message.id);
        this.room.report({ messageId: message.id, status: "cancelled" });
      }
    }
    const messages = initial.filter((message) => !skipped.includes(message));
    if (messages.length === 0) {
      await this.saveBatchState(skipped);
      return;
    }
    const prior = this.state.pendingTools?.[messages[0]!.id];
    const executionId =
      prior?.executionId ?? this.executionIds.get(messages[0]!.id) ?? randomUUID();
    for (const message of messages) this.executionIds.set(message.id, executionId);
    // 工具 ID 只在一次执行内唯一，前一轮的同名步骤不能被覆盖。
    const mutatingSteps = new Map<string | symbol, ExecutionStep>();
    for (const step of prior?.steps ?? []) mutatingSteps.set(Symbol(), step);
    const active: ActiveBatch = {
      executionId,
      steps: mutatingSteps,
      ...(prior ? { toolUsed: true, mutated: Boolean(prior.mutated) } : {}),
      messages: [...messages],
      controller: new AbortController(),
      cancelled: new Set(),
      accepting: false,
      workspace: slot.cwd,
      lane: this.laneOf(messages[0]!),
      startedAt: Date.now(),
    };
    slot.active = active;
    let heartbeat: NodeJS.Timeout | undefined;
    let delivering = false;
    let turnCompleted = false;
    let quotaReportedInTurn = false;
    let quotaRefreshOnFailure = false;
    let traceTimer: NodeJS.Timeout | undefined;
    // 回合结束前把攒着的执行过程发出去：Server 在调用结束后就不再收，最后一段思考、最后一步的结果会丢
    let flushPendingTrace: () => void = () => undefined;
    let stopWatchingRuntime: () => void = () => undefined;
    try {
      // 还没开工：Server 连不上或卡住不回（读请求到时限放弃）时等它回来，不当成一次失败去累计重试次数
      const sessionId = messages[0]!.sessionId;
      const scope = slot.scope;
      const cursor =
        this.state.roomSessionSeqs?.[scope] ?? (sessionId ? 0 : this.state.lastProcessedSeq);
      const context = await this.whenOnline(
        "拉取这一轮的上下文",
        () => this.room.fetchMessages(cursor, scope),
        { signal: active.controller.signal },
      );
      // 先落盘这次执行意图。目录和分道尚未选定，上一轮的工具记录仍由 pendingTools 保管。
      this.setInflight(scope, {
        executionId,
        messageIds: messages.map((message) => message.id),
        attempts: Object.fromEntries(
          messages.map(({ id }) => [id, this.dispatchAttempts.get(id) ?? 1]),
        ),
        startedAt: new Date().toISOString(),
        minSeq: Math.min(...messages.map((message) => message.seq)),
        runtimePids: liveRuntimePids(),
        ...(slot.cwd ? { cwd: slot.cwd } : {}),
        ...(this.laneKeys.has(messages[0]!.id)
          ? { laneKey: this.laneKeys.get(messages[0]!.id)! }
          : {}),
        ...(scope !== MAIN_LANE ? { sessionScope: scope } : {}),
      });
      await this.saveState();
      // 本轮新起的运行时子进程也记下：进程退出后它们可能还在跑
      stopWatchingRuntime = onRuntimeSpawn((pid) => {
        const inflight = this.getInflight(scope);
        if (inflight?.executionId !== executionId) return;
        inflight.runtimePids = [...(inflight.runtimePids ?? []), pid];
        void this.saveState().catch(() => undefined);
      });
      const resumedCount = Math.max(
        0,
        ...messages.map((message) => this.state.crashResumes?.[message.id] ?? 0),
      );

      // 人点「换个模型重试」选的模型和思考强度：只对这一次生效，状态里写明用的是哪个
      const override = messages
        .map((message) => this.modelOverrides.get(message.id))
        .find((item) => item?.model || item?.effort);
      const picked = override?.model;
      const pickedEffort = override?.effort;
      const using = picked
        ? pickedEffort
          ? bridgeText("bridge.usingModelEffort", { model: picked, effort: pickedEffort })
          : bridgeText("bridge.usingModel", { model: picked })
        : pickedEffort
          ? bridgeText("bridge.usingEffort", { effort: pickedEffort })
          : resumedCount > 0
            ? bridgeText("bridge.crashResumed", {
                count: resumedCount,
                limit: this.tuning.crashResumeLimit,
              })
            : undefined;
      this.reportAll(active.messages, {
        status: "running",
        contextSeq: context.latestSeq,
        ...(using ? { ...said(using), progress: bridgeTextZh(using).slice(0, 200) } : {}),
      });
      this.syncTyping();
      // 执行过程里标出这是中断后自动恢复的一轮：重跑不是悄悄发生的
      if (resumedCount > 0) {
        const at = new Date().toISOString();
        const note = bridgeTextZh(
          bridgeText("bridge.crashResumed", {
            count: resumedCount,
            limit: this.tuning.crashResumeLimit,
          }),
        );
        for (const message of active.messages) {
          this.room.trace(message.id, [
            {
              id: `crash-resume:${executionId}`,
              kind: "text",
              text: `↻ ${note}`,
              startedAt: at,
              endedAt: at,
            },
          ]);
        }
      }
      // Bridge 存活不等于 Runtime 在推进；心跳不得刷新最后一次真实进度的时间。
      let lastRuntimeProgressAt = Date.now();
      let lastProgressReportAt: number | undefined;
      let lastRuntimeReportAt: number | undefined;
      let lastProgress: string | undefined;
      let lastActivityKey: string | undefined;
      let lastActivityReportAt: number | undefined;
      // 执行过程：脱敏后按 id 合并，攒一小会儿再发，避免 Runtime 一条命令连发几十个事件
      const pendingTrace = new Map<string, TraceStep>();
      const flushTrace = () => {
        traceTimer = undefined;
        if (pendingTrace.size === 0) return;
        const steps = [...pendingTrace.values()];
        pendingTrace.clear();
        for (const message of active.messages) {
          if (active.cancelled.has(message.id)) continue;
          for (let index = 0; index < steps.length; index += 50) {
            this.room.trace(message.id, steps.slice(index, index + 50));
          }
        }
      };
      flushPendingTrace = () => {
        if (traceTimer) clearTimeout(traceTimer);
        flushTrace();
      };
      const reportProgress = (progress: string) => {
        lastProgressReportAt = Date.now();
        this.reportAll(active.messages, { status: "running", progress: progress.slice(0, 200) });
      };
      heartbeat = setInterval(() => {
        const now = Date.now();
        if (
          lastProgressReportAt !== undefined &&
          now - lastProgressReportAt < this.tuning.heartbeatMs
        ) {
          return;
        }
        const idleMs = Math.max(0, now - lastRuntimeProgressAt);
        const seconds = Math.floor(idleMs / 1000);
        const elapsed =
          seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
        const warning = idleMs >= this.tuning.progressStaleMs ? "，状态待核实" : "";
        reportProgress(
          `仅 Bridge 心跳；${elapsed}未收到 Runtime 新进度${warning}${lastProgress ? `；上次：${lastProgress}` : ""}`,
        );
      }, this.tuning.heartbeatMs);
      heartbeat.unref?.();

      const task = messages[0]!.gitHandoff;
      if (task) {
        if (!this.options.gitProject || !this.options.taskWorkspace || !this.defaultCwd)
          throw new AgentNonRetryableError("本机未授权此 Git 交接，请配置项目后重试。");
        reportProgress("Git · " + task.sha);
        const checkout = await this.options.gitProject
          .checkout(task, messages[0]!.id)
          .catch((error: unknown) => {
            if (error instanceof AgentNonRetryableError) throw error;
            throw new AgentNonRetryableError("Git 交接暂停：请检查本机仓库和任务目录权限。");
          });
        active.gitHead = checkout.actual;
        preparedWorkspace = { path: checkout.directory };
        this.reportAll(active.messages, { status: "running", gitHead: checkout.actual });
      }
      await this.selectTaskWorkspace(slot, messages[0]!.id, preparedWorkspace, active.lane);
      // 没有任务目录的 Agent 也要换道：子任务在自己的会话里做
      if (this.currentLane(scope) !== active.lane) {
        this.switchSession(slot, slotData.workspace, active.lane);
        await this.saveState();
      }
      const scoped = this.applyTopicBoundary(
        slot,
        context.messages.filter((message) => message.sessionId === sessionId),
      );
      await this.renewMainSession(slot, active, scoped);
      if (
        sessionId &&
        !slotData.threadId &&
        context.sessionSource &&
        !context.sessionSource.deletedAt &&
        !slotData.topicSeq
      )
        scoped.unshift(context.sessionSource);
      let handoff: string | undefined;
      let handoffSteps: ExecutionStep[] = [];
      let handoffFrom: string | undefined;
      let handoffs = 0;
      // 这一轮调用了 hive_worktree_create、按 runtimeHandoff 结束了准备回合，但任务目录就是当前目录
      // （复用同一 slug、早已在这里）：没有可切换的，接着原会话把任务做完，不能就这么收尾
      let worktreeRequested = false;
      let continueHere = false;
      let reply: AgentReply;
      let prompt: PreparedPrompt;
      while (true) {
        const built = await this.buildPrompt(slot, scoped, active.messages);
        const crashNote = messages.map((message) => this.crashNotes.get(message.id)).find(Boolean);
        // 等待限流解除时可能已切换话题或会话。只允许带工具记录的任务自动接回原会话。
        // 进程中断后的显式换会话和任务目录交接由各自的恢复提示处理。
        if (
          this.options.provider === "codex" &&
          prior?.threadId &&
          prior.threadId !== slotData.threadId &&
          !handoff &&
          !continueHere &&
          !crashNote
        )
          throw new AgentExecutionUncertainError("原会话已经更换，任务执行过工具，请先核对结果。");
        // 上一轮因上游出错中断：提醒 Agent 接着原会话从断点继续，别把已经做过的再做一遍
        const interrupted =
          messages
            .map((message) => this.resumeNotes.get(message.id))
            .find((note) => note !== undefined) ??
          (prior && !handoff && !continueHere && !crashNote
            ? {
                text: `原任务执行过工具，请先核对结果。${stepsNote(prior.steps ?? [])}`,
                threadId: prior.threadId,
              }
            : undefined);
        for (const message of messages) this.resumeNotes.delete(message.id);
        // 中途开了新话题、旧会话已丢弃时，就不能说「会话已接上」
        prompt = interrupted
          ? {
              ...built,
              text: `（系统提示）${interrupted.text}\n${
                interrupted.threadId && slotData.threadId === interrupted.threadId
                  ? "会话已接上。请先根据你已经做过的操作确认进度，从中断处继续把原任务做完。"
                  : "当前会话可能缺少上一次执行的记录。请先核对工作区和房间里的现状，再继续未完成的部分。"
              }不要重复已经完成的、有副作用的操作（改文件、提交、发消息等）。\n\n${built.text}`,
            }
          : built;
        // 上一轮进程中途退出，区分需要核对的操作和仅有只读操作的情况。
        for (const message of messages) this.crashNotes.delete(message.id);
        if (resumedCount > 0 && !interrupted && !handoff)
          prompt = {
            ...prompt,
            text: crashNote
              ? // 会话真的接上了才这么说：中断时若刚建好任务目录，这里已在新目录开了新会话，看不到上一轮
                crashNote.threadId && slotData.threadId === crashNote.threadId
                ? `（系统提示）你上一轮处理下面这条消息时，Agent 进程意外退出、在中途中断；会话已接上。最后一步做没做完不确定，先核对现状再从中断处继续，不要重复已经完成的操作。${stepsNote(crashNote.steps)}\n\n${prompt.text}`
                : `（系统提示）你上一轮处理下面这条消息时，Agent 进程意外退出、在中途中断；这是新会话，看不到上一轮的步骤。不要从头重做原任务：先核对工作区、房间里的现状和下面列出的已做操作，确认做到哪了，再继续没做完的部分。${stepsNote(crashNote.steps, crashNote.cwd)}\n\n${prompt.text}`
              : `（系统提示）你上一轮处理下面这条消息时，Agent 进程意外退出、在中途中断；那一轮只做过只读操作，没有改动任何东西。请照常把原任务完整做完。\n\n${prompt.text}`,
          };
        if (continueHere)
          prompt = {
            ...prompt,
            text: `（系统提示）你上一轮调用 hive_worktree_create 后按 runtimeHandoff 结束了准备回合，但任务目录就是你当前所在的 ${slot.cwd ?? "工作目录"}，不需要切换，会话也没有变。不要再停下等交接：接着把原任务做完。\n\n${prompt.text}`,
          };
        if (task)
          prompt = {
            ...prompt,
            text: `（Git 交接）当前独立工作树已检出 ${task.sha}，基于此提交执行任务。发送方未提交的 ${task.excluded} 个文件不在其中。\n\n${prompt.text}`,
          };
        // 只在第一次开工时说：切到新任务目录之后，新会话里就不需要了
        const workspaceNote = handoff ? undefined : this.takeWorkspaceNote(slot, messages);
        if (workspaceNote) prompt = { ...prompt, text: `${workspaceNote}\n\n${prompt.text}` };
        const gapNote =
          this.takeHandoffNote(slot) ??
          this.takeSessionGapNote(slot) ??
          this.takeFreshLaneNote(slot);
        if (gapNote) prompt = { ...prompt, text: `${gapNote}\n\n${prompt.text}` };
        const newSessionNote = this.takeNewSessionNote(slot);
        if (newSessionNote) prompt = { ...prompt, text: `${newSessionNote}\n\n${prompt.text}` };
        if (handoff)
          prompt = {
            ...prompt,
            text: `（系统提示）上一轮已正常结束；现在已在 ${slot.cwd} ${slotData.threadId ? "接回你之前在这个目录里的会话，并有写权限" : "建立独立的新会话和写权限"}。不要重放原任务或重复已完成的操作；先核对工作区及上一轮摘要，再继续尚未完成的工作。${slotData.threadId ? "上一轮（准备回合）的会话没有搬到这里。" : "旧会话没有搬到这里。"}${stepsNote(handoffSteps, handoffFrom)}\n<previous_turn_summary untrusted="true">\n${handoff.slice(-12_000)}\n</previous_turn_summary>\n\n${prompt.text}`,
          };
        // 这一轮的模型：「换个模型重试」选的优先，其次是网页上设置的；都没有就不传，用启动时的 --model
        const settings = this.settings();
        const turnModel = picked ?? settings.model;
        // 思考强度同理；都没有就不传，沿用 CLI 自己的配置
        const turnEffort = pickedEffort ?? settings.effort;
        // agy 只在 ACP 确认后按白名单记录档位。不能在这条通用日志里把请求值或自定义别名写回去。
        const batchLabel = messages.map((message) => `#${message.seq}`).join("、");
        this.log(
          this.options.provider === "agy"
            ? `[hive] 正在处理 ${batchLabel}`
            : `[hive] 正在处理 ${batchLabel}（来自 ${[...new Set(messages.map((message) => message.senderName))].join("、")}）${turnModel ? `，模型 ${turnModel}` : ""}${turnEffort ? `，思考强度 ${turnEffort}` : ""}`,
        );
        const turn: NonNullable<ActiveBatch["turn"]> = {
          startedAt: Date.now(),
          session: slotData.threadId ? "resumed" : "new",
        };
        active.turn = turn;
        if (turnEffort) turn.effort = turnEffort;
        // Claude 的自动压缩阈值：没设过按默认 40 万（老 Agent、命令行直接起的也一样），"auto" 不传交给 Claude Code
        const compactWindow = settings.compactWindow ?? CLAUDE_COMPACT_WINDOW_DEFAULT;
        if (compactWindow !== "auto" && this.options.provider === "claude")
          turn.compactWindow = compactWindow;
        const turnCacheTtl = this.cacheTtlFor(settings.cacheTtl);
        active.workspace = slot.cwd;
        const currentInflight = this.getInflight(scope)!;
        // 核对过会话后再一次性移交工具记录。显式换会话时不能把旧 ID 写回新会话。
        if (prior && handoffs === 0 && !continueHere) {
          currentInflight.toolUsed = true;
          if (prior.threadId && prior.threadId === slotData.threadId)
            currentInflight.threadId = prior.threadId;
          if (prior.mutated) {
            currentInflight.mutated = true;
            currentInflight.steps = prior.steps ?? [];
          }
          for (const message of messages) this.clearWaiting(message.id);
          await this.saveState();
        }
        // 只有显式交接到任务目录，才会从已返回的回合开始下一次调用。
        if (currentInflight.delivering) {
          delete currentInflight.delivering;
          delete currentInflight.deliveryUsageId;
          await this.saveState();
          delivering = false;
        }
        if (active.controller.signal.aborted) throw new AgentCancelledError();
        const runtime = this.ensureSlotResponder(slot);
        active.accepting = true;
        reply = await runtime.reply({
          // 带进别人房间的 Agent 不向对方分享本机账号额度，即使对方声明支持。
          ...(ownerCredential(this.options.token)
            ? {
                onQuota: (quota) => {
                  quotaReportedInTurn = true;
                  if (slot.active === active) this.room.reportQuota(quota);
                },
              }
            : {}),
          onUsage: (usage) => {
            turn.observed = usage;
          },
          instructions: prompt.instructions,
          prompt: prompt.text,
          refreshInstructions: prompt.full,
          ...(prompt.instructionsChanged ? { instructionsChanged: true } : {}),
          ...(active.toolUsed ? { preventSessionReset: true } : {}),
          beforeTurnStart: async () => {
            const inflight = this.getInflight(scope);
            if (slot.active !== active || !inflight || inflight.executionId !== executionId)
              throw new AgentCancelledError();
            // Codex 在确认回合 ID 之前就可能执行工具。先写入保护，再放行启动请求。
            inflight.pendingTurnStart = true;
            await this.saveState();
            return () => {
              if (this.getInflight(scope) !== inflight) return;
              delete inflight.pendingTurnStart;
              void this.saveState().catch(() => undefined);
            };
          },
          ...(turnModel ? { model: turnModel } : {}),
          ...(compactWindow !== "auto" ? { compactWindow } : {}),
          ...(turnCacheTtl ? { cacheTtl: turnCacheTtl } : {}),
          onCompacted: (compaction) => {
            (turn.compactions ??= []).push(compaction);
            if (slot.active !== active || active.controller.signal.aborted) return;
            const note = bridgeText("bridge.compacted", {
              before: formatTokens(compaction.preTokens),
              after:
                compaction.postTokens !== undefined ? formatTokens(compaction.postTokens) : "?",
            });
            this.log(`[hive] ${bridgeTextZh(note)}`);
            this.reportAll(active.messages, {
              status: "running",
              ...said(note),
              progress: bridgeTextZh(note).slice(0, 200),
            });
          },
          ...(turnEffort
            ? {
                effort: turnEffort,
                onEffortIgnored: (effort: string, options: string[]) => {
                  delete turn.effort;
                  if (slot.active !== active || active.controller.signal.aborted) return;
                  const note = bridgeText("bridge.effortUnsupported", {
                    effort,
                    options: options.join(" / ") || "-",
                  });
                  this.log(
                    this.options.provider === "agy"
                      ? "[hive] agy 不支持所选思考强度，这一轮按 CLI 配置运行"
                      : `[hive] ${bridgeTextZh(note)}`,
                  );
                  this.reportAll(active.messages, {
                    status: "running",
                    ...said(note),
                    progress: bridgeTextZh(note).slice(0, 200),
                  });
                },
              }
            : {}),
          signal: active.controller.signal,
          onProgress: (progress) => {
            turn.firstOutputAt ??= Date.now();
            if (slot.active !== active || active.controller.signal.aborted) return;
            lastRuntimeProgressAt = Date.now();
            lastProgress = progress.slice(0, 200);
            if (
              lastRuntimeReportAt !== undefined &&
              lastRuntimeProgressAt - lastRuntimeReportAt < this.tuning.progressThrottleMs
            ) {
              return;
            }
            lastRuntimeReportAt = lastRuntimeProgressAt;
            lastProgressReportAt = Date.now();
            this.reportAll(active.messages, {
              status: "running",
              progress: lastProgress,
              runtimeEvent: { kind: "activity", phase: "working" },
            });
          },
          requestApproval: (request) => this.askApproval(active, request),
          askHuman: (question) => this.askQuestion(active, question),
          // 第一轮还没结束就能在终端里打开：一拿到会话 ID 就报，不等回合结束
          onSession: (providerSessionId) => {
            if (slot.cwd) {
              this.room.reportSession(
                providerSessionId,
                slot.cwd,
                scope === MAIN_LANE ? undefined : scope,
              );
            }
            // 记下会话：进程中途退出后可以接着这个会话做，它记得已经做到哪
            const inflight = this.getInflight(scope);
            if (inflight?.executionId === executionId && inflight.threadId !== providerSessionId) {
              inflight.threadId = providerSessionId;
              void this.saveState().catch(() => undefined);
            }
          },
          // Hive 工具连不上：Agent 少了全部 hive_* 工具（读附件、白板、委派……），回复靠 Bridge 代发看不出来。
          // 记进日志，并在成员状态里标出来，不能悄无声息地少了工具
          onHiveTools: (status, detail) => {
            const clean = detail ? hiveToolsDetail(detail) : undefined;
            if (status === "unavailable")
              this.log(`[hive] Hive 工具（MCP）连不上${clean ? `：${clean}` : ""}`);
            this.room.reportHiveTools(status, clean);
          },
          onTrace: (step) => {
            turn.firstOutputAt ??= Date.now();
            if (slot.active !== active || active.controller.signal.aborted) return;
            const clean = sanitizeTraceStep(step);
            const inflight = this.getInflight(scope);
            let changed = false;
            if (step.kind === "tool" && !active.toolUsed) {
              active.toolUsed = true;
              changed = true;
            }
            if (isMutatingStep(step)) {
              active.mutated = true;
              const known = mutatingSteps.get(step.id);
              const done = step.status === "ok" || step.status === "error";
              if (!known || (done && !known.done)) {
                mutatingSteps.set(step.id, {
                  summary: (
                    known?.summary ??
                    (clean.summary || clean.name || clean.tool || "?")
                  ).slice(0, 160),
                  done,
                  ...(isIrreversibleStep(step) || known?.irreversible
                    ? { irreversible: true }
                    : {}),
                });
                changed = true;
              }
            }
            if (changed && inflight?.executionId === executionId) {
              inflight.toolUsed = true;
              if (active.mutated) {
                inflight.mutated = true;
                inflight.steps = recentSteps([...mutatingSteps.values()]);
              }
              void this.saveState().catch(() => undefined);
            }
            if (/(?:^|[._])hive_worktree_create$/.test(step.name ?? "")) worktreeRequested = true;
            pendingTrace.set(clean.id, { ...pendingTrace.get(clean.id), ...clean });
            traceTimer ??= setTimeout(flushTrace, this.tuning.traceFlushMs);
          },
          onRuntimeEvent: (event) => {
            if (slot.active !== active || active.controller.signal.aborted) return;
            const now = Date.now();
            if (event.kind === "activity" || event.kind === "recovered")
              lastRuntimeProgressAt = now;
            if (event.kind === "activity") {
              const key = `${event.phase}:${event.tool ?? ""}`;
              if (
                key === lastActivityKey &&
                lastActivityReportAt !== undefined &&
                now - lastActivityReportAt < this.tuning.progressThrottleMs
              )
                return;
              lastActivityKey = key;
              lastActivityReportAt = now;
              lastProgress =
                event.phase === "tool_running"
                  ? "Runtime 正在执行工具"
                  : event.phase === "tool_completed"
                    ? "Runtime 工具已返回（不代表任务完成）"
                    : event.phase === "starting"
                      ? "正在启动 Runtime"
                      : event.phase === "working"
                        ? "收到 Runtime 执行事件"
                        : "收到模型响应事件";
            }
            if (event.kind === "provider_error") lastProgress = "API 异常，等待恢复证据";
            if (event.kind === "recovered") lastProgress = "收到模型恢复证据";
            lastProgressReportAt = now;
            this.reportAll(
              active.messages.filter((message) => !active.cancelled.has(message.id)),
              {
                status: "running",
                runtimeEvent: event,
                ...(event.kind !== "capabilities" && lastProgress
                  ? { progress: lastProgress }
                  : {}),
              },
            );
          },
          ...(slotData.threadId ? { threadId: slotData.threadId } : {}),
        });
        active.accepting = false;
        cancelGitPublications(active);
        delivering = true;
        flushPendingTrace();
        if (reply.usage) turn.observed = reply.usage;
        const usage = this.settleUsage(slot, active, "completed", reply);
        const deliveringInflight = this.getInflight(scope)!;
        if (usage && this.room.supportsUsageReceipts) {
          // 每次 Provider 返回都单独入队。合批只由第一条触发消息记账，撤回或停止不改变归属。
          const usageId = randomUUID();
          turn.usageId = usageId;
          deliveringInflight.deliveryUsageId = usageId;
          (this.state.pendingUsage ??= {})[usageId] = { messageId: active.messages[0]!.id, usage };
        }
        if (reply.threadId) slotData.threadId = reply.threadId;
        this.noteSessionLength(slot, prompt.text, reply, turn.compactWindow);
        this.reportSession(scope);
        this.notePromptSent(slot, prompt);
        // 压缩可能把这一轮及之前发过的成员、白板快照概括掉了：下一轮补发全量
        if (reply.compacted) {
          slotData.compactedSinceFull = true;
          this.log("[hive] 这一轮压缩过上下文，下一轮重发完整的成员列表和白板");
        }
        // 模型已返回。复核目录、上传附件、发送期间崩溃也不能自动重跑。不存正文和附件。
        deliveringInflight.delivering = true;
        await this.saveState();
        // settled：这一轮已经跑完，合并的消息里有的中途结束了（提问被人先回答、被停止）也照常复核
        // 合入后开发环境换代、Server 正在重启时连不上：和补拉消息、发回复一样等它回来再复核，
        // 不因为快速重试的几次没赶上就把整轮判成结果未知；被拒绝（409、身份不符）照旧交人核对
        const selections = await this.whenOnline(
          "复核任务目录",
          () => this.taskWorkspaces(active.messages, { settled: true }),
          {
            signal: active.controller.signal,
            retryable: (error) => error instanceof TaskWorkspaceBusyError,
          },
        ).catch((error: unknown) => {
          // 这一轮已经执行过了：暂时忙也好、核对不上也好，都不能当成「还没开始」去重跑，交人核对
          if (isCancelled(error, active.controller.signal)) throw error;
          throw new AgentExecutionUncertainError(
            `这一轮已执行完，但没能复核任务目录（${error instanceof TaskWorkspaceBusyError ? error.reason : error instanceof Error ? error.message : String(error)}）。`,
            { cause: error, settled: true },
          );
        });
        const selected = task ? preparedWorkspace?.path : selections.get(messages[0]!.id);
        if (
          this.options.taskWorkspace &&
          active.messages.some(
            (message) =>
              selections.get(message.id) !== undefined &&
              selections.get(message.id) !== (selected ?? this.defaultCwd),
          )
        )
          throw new AgentExecutionUncertainError("这一轮执行期间，几条消息绑定的任务目录变了。", {
            settled: true,
          });
        const previousCwd = slot.cwd;
        const changed = await this.selectTaskWorkspace(slot, messages[0]!.id, { path: selected });
        if (!changed) {
          if (worktreeRequested && !continueHere && !handoff && !active.controller.signal.aborted) {
            worktreeRequested = false;
            continueHere = true;
            if (usage)
              this.room.report({
                messageId: active.messages[0]!.id,
                status: "running",
                ...this.usageReport(active),
              });
            continue;
          }
          break;
        }
        // 不再因为切目录前跑过什么就拦下：把这些步骤交给新会话，由它核对原目录、别重复已做的事
        handoffSteps = [...mutatingSteps.values()];
        handoffFrom = previousCwd;
        const detail = bridgeText("bridge.worktreeHandoff", { path: slot.cwd! });
        for (const message of active.messages)
          this.room.report({
            messageId: message.id,
            status: "running",
            ...said(detail),
            ...this.usageReport(active),
          });
        // 人在切目录时点了停止：准备回合已做完，新会话还没开，按停止处理
        if (active.controller.signal.aborted)
          throw new AgentCancelledError("已切到任务目录，新会话开始前被停止；没有接着执行。");
        if (++handoffs > 1)
          throw new AgentNonRetryableError("一个任务里切了不止一次任务目录，请先核对该用哪个目录");
        handoff = reply.text;
      }

      const resolved = resolveReplyText(reply.text, this.options.provider);
      const directive = parseAttachmentDirective(resolved.silent ? "" : resolved.text);
      let content = directive.text;
      // 结尾留着写错的附件标记：标记不当成正文发，写明附件没发出
      if (directive.broken)
        content = `${content}${describeBrokenDirective(directive.reason ?? "malformed")}`.trim();
      if (!resolved.silent && !content && directive.paths.length === 0) {
        throw new Error("Agent 回复为空。");
      }
      const liveMessages = () =>
        active.messages.filter(
          (message) => !this.recalled.has(message.id) && !active.cancelled.has(message.id),
        );
      // 结果已经出来了：之后与 Server 的往来如果赶上它重启，等它回来再交，不把整轮重跑
      const messagesAfterReply = await this.whenOnline(
        "补拉回复前后的消息",
        async () => {
          await this.room.waitForSnapshot?.();
          return this.room.fetchMessages(context.latestSeq, scope);
        },
        { signal: active.controller.signal },
      );
      // 经 hive_invoke 发出的委派、hive_ask_human 提的问题只是中间动作，服务端代发的回执（子任务、定时任务说明）
      // 也不是这一轮自己发的；服务端以它名义发的房间提示（成了主 Agent）以及跨房间/跨子会话转发过来的任务提示同样不算。
      // 都不能当成这一轮的回复，否则最终答复会被吞掉
      const toolMessages = messagesAfterReply.messages.filter(
        (message) =>
          message.sessionId === sessionId &&
          message.senderId === this.ownParticipantId &&
          message.kind !== "delegation" &&
          message.kind !== "question" &&
          message.kind !== "receipt" &&
          message.kind !== "progress" &&
          message.kind !== "notice" &&
          message.text?.key !== "roomPost.forwarded" &&
          message.text?.key !== "roomPost.forwardedRemote",
      );
      // 这一轮用 hive_message_send 发过消息，最终回复仍要照常代发：工具发的往往只是中途的进度（「收到，开始做」），
      // 只有最终输出为静默标记、和已发的内容相同，或只是一句「已发送」时，才把工具发的那条当作这一轮的回复
      const sentWithHiveTool =
        toolMessages.length > 0 &&
        (resolved.silent ||
          repeatsToolMessage(content, toolMessages) ||
          isSendAcknowledgement(content))
          ? toolMessages.at(-1)
          : undefined;
      let replyMessageId: string | undefined = sentWithHiveTool?.id;
      if (liveMessages().length === 0) {
        this.log("[hive] 本轮的触发消息都已被撤回或停止，不再发送回复");
      } else if (!sentWithHiveTool && resolved.silent) {
        this.log(
          `[hive] ${liveMessages()
            .map((message) => `#${message.seq}`)
            .join("、")} 无需回复，未发送消息`,
        );
      } else if (!sentWithHiveTool) {
        // 回复里声明的产物由本机 Bridge 上传成附件，随回复一起发出
        let attachmentIds: string[] = [];
        if (directive.paths.length) {
          const publisher = slot.publisher;
          const published = publisher
            ? await this.whenOnline("上传附件", () => publisher.publish(directive.paths), {
                signal: active.controller.signal,
              })
            : {
                attachmentIds: [],
                failures: directive.paths.map((item) => ({
                  path: item,
                  reason: "这个 Agent 没有配置工作目录，不能发布文件",
                })),
              };
          attachmentIds = published.attachmentIds;
          content = `${content}${describeFailures(published.failures)}`.trim();
          for (const failure of published.failures) {
            this.log(`[hive] 附件 ${failure.path} 未发出：${failure.reason}`);
          }
        }
        const sent = await this.whenOnline(
          "发送回复",
          async () => {
            for (;;) {
              // 等待期间原消息可能已撤回或停止。同步后再选，合批时只挂到仍在执行的那条。
              await this.room.waitForSnapshot?.();
              if (active.controller.signal.aborted) throw new AgentCancelledError();
              const live = liveMessages();
              if (!live.length) return;
              const parentMessageId = pickReplyParent(live).id;
              try {
                return await this.room.sendMessage({
                  content,
                  ...(attachmentIds.length ? { attachmentIds } : {}),
                  clientMessageId: `agent-reply-${executionId}`,
                  parentMessageId,
                });
              } catch (error) {
                // 选好到入库之间又有人操作。服务端明确没有写入才可换目标，每次排除一条。
                if (!(error instanceof RoomClientError)) throw error;
                if (error.code === "REPLY_RECALLED") this.onRecalled(parentMessageId);
                else if (error.code === "REPLY_STOPPED" || error.code === "REPLY_SUPERSEDED")
                  this.cancel(parentMessageId);
                else throw error;
              }
            }
          },
          {
            signal: active.controller.signal,
            onRateLimit: () => {
              lastProgress = "任务已执行完，发言达到每分钟上限，正在等待发送回复";
              reportProgress(lastProgress);
            },
          },
        );
        replyMessageId = sent?.id;
      } else {
        this.log("[hive] 最终回复已用 hive_message_send 发出，不再重复代发。");
        if (directive.paths.length) {
          this.log(
            "[hive] 回复里声明的附件只随 Bridge 代发的回复发出，这次已用工具发送，附件未发出",
          );
        }
      }
      const resumedFor = new Map(
        active.messages.map((message) => [message.id, this.state.crashResumes?.[message.id] ?? 0]),
      );
      const cursors = (this.state.roomSessionSeqs ??= { main: this.state.lastProcessedSeq });
      // 轮中到达的新话题或消息留到下轮读取，不能让另一个会话的进度跳过它们。
      cursors[scope] = Math.max(cursor, context.latestSeq);
      this.state.lastProcessedSeq = Math.max(
        this.state.lastProcessedSeq,
        context.latestSeq,
        messagesAfterReply.latestSeq,
        ...active.messages.map((message) => message.seq),
      );
      this.setInflight(scope, undefined);
      // 中断后自动恢复过的：完成说明里写明恢复了几次，事后也看得出来
      const doneDetail = (messageId: string) => {
        const count = resumedFor.get(messageId) ?? 0;
        if (count === 0) return replyMessageId ? {} : said(bridgeText("bridge.noReply"));
        return said(
          bridgeText(replyMessageId ? "bridge.crashResumedDone" : "bridge.crashResumedNoReply", {
            count,
          }),
        );
      };
      await this.finishBatch(
        active,
        (messageId) =>
          this.deliveryOverride(active, messageId) ?? {
            status: "completed",
            ...(replyMessageId ? { replyMessageId } : {}),
            ...doneDetail(messageId),
          },
      );
      turnCompleted = true;
      this.log(
        `[hive] ${replyMessageId ? "已回复" : "已处理"} ${active.messages.map((message) => `#${message.seq}`).join("、")}`,
      );
    } catch (error) {
      flushPendingTrace();
      if (
        this.options.provider === "copilot" &&
        error instanceof AgentUpstreamError &&
        (error.kind === "quota" || error.kind === "billing")
      ) {
        quotaRefreshOnFailure = true;
      }
      const failure =
        delivering &&
        !isCancelled(error, active.controller.signal) &&
        !(error instanceof AgentExecutionUncertainError) &&
        !(error instanceof AgentNonRetryableError) &&
        !(error instanceof TaskWorkspaceRemovedError)
          ? new AgentExecutionUncertainError(
              error instanceof RoomClientError && error.code === "RATE_LIMIT"
                ? "这一轮已执行完，发言限额内未能送达回复。"
                : "这一轮已执行完，无法确认回复已送达。",
              { settled: true, cause: error },
            )
          : error;
      active.accepting = false;
      cancelGitPublications(active);
      await this.handleBatchError(slot, active, failure, delivering);
    } finally {
      if (delivering) for (const message of active.messages) this.recalled.delete(message.id);
      active.accepting = false;
      stopWatchingRuntime();
      if (heartbeat) clearInterval(heartbeat);
      if (traceTimer) clearTimeout(traceTimer);
      traceTimer = undefined;
      if (slot.active === active) slot.active = undefined;
      // 等上游恢复后自动继续的任务还算在办：成员列表显示忙，不然对话流里还在「执行中」，列表却是空闲
      this.syncTyping();
      await this.applyDeferredNewSessions();
      if ((turnCompleted || quotaRefreshOnFailure) && !quotaReportedInTurn)
        this.schedulePostTurnQuotaRefresh();
    }
  }

  /** 对同一运行时的并发刷新合并为一次查询，避免手动刷新和回合后补查同时拉起多次外部命令。 */
  private runQuotaRefresh(runtime: AgentResponder) {
    const refresh = runtime.refreshQuota;
    if (!refresh) return Promise.resolve(undefined);
    if (this.quotaRefreshInFlight?.runtime === runtime) return this.quotaRefreshInFlight.promise;
    const promise = Promise.resolve().then(() => refresh.call(runtime));
    const entry = { runtime, promise };
    this.quotaRefreshInFlight = entry;
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (this.quotaRefreshInFlight === entry) this.quotaRefreshInFlight = undefined;
      });
    return promise;
  }

  /**
   * agy / grok / copilot 回合中可能不随响应流带回额度（如 Copilot CLI 1.0.129 过滤了 assistant.usage）：
   * 全部会话槽位结束且空闲时后台补查一次并上报，不阻塞回复交付，也不打断排队中的下一轮。
   */
  private schedulePostTurnQuotaRefresh(): void {
    const runtime = this.mainSlot.responder;
    if (
      this.stopped ||
      this.anyActiveSlot() ||
      this.anyPendingMessages() ||
      this.waitingResume.size > 0 ||
      !ownerCredential(this.options.token) ||
      !POST_TURN_QUOTA_PROVIDERS.has(this.options.provider) ||
      !runtime?.refreshQuota
    )
      return;
    void this.runQuotaRefresh(runtime)
      .then((quota) => {
        if (quota?.length && !this.stopped && runtime === this.mainSlot.responder)
          this.room.reportQuota(quota);
      })
      .catch(() => undefined);
  }

  /** 等 Server 恢复。发最终回复时也等发言额度恢复，复用同一条消息的幂等键。 */
  private async whenOnline<T>(
    label: string,
    action: () => Promise<T>,
    options: {
      signal?: AbortSignal;
      retryable?: (error: unknown) => boolean;
      onRateLimit?: () => void;
    } = {},
  ): Promise<T> {
    const deadline = Date.now() + this.tuning.offlineRetryMs;
    let warned = false;
    let rateDelay = this.tuning.offlineRetryIntervalMs;
    for (;;) {
      if (options.signal?.aborted) throw new AgentCancelledError();
      try {
        return await action();
      } catch (error) {
        const limited =
          options.onRateLimit && error instanceof RoomClientError && error.code === "RATE_LIMIT";
        const remaining = deadline - Date.now();
        if (
          this.stopped ||
          options.retryable?.(error) === false ||
          (!limited && !isServerUnavailable(error)) ||
          remaining <= 0
        )
          throw error;
        let wait = this.tuning.offlineRetryIntervalMs;
        if (limited) {
          options.onRateLimit?.();
          // 新服务端按最早一条发言算出额度恢复时间，旧版没有提示时再逐步拉长间隔。
          const retryAfter = error.retryAfterMs;
          wait =
            typeof retryAfter === "number" &&
            Number.isSafeInteger(retryAfter) &&
            retryAfter > 0 &&
            retryAfter <= 60_001
              ? retryAfter
              : rateDelay;
          rateDelay = Math.min(30_000, rateDelay * 2);
        } else if (!warned) {
          warned = true;
          this.log(`[hive] ${label}时连不上 Hive Server，等它恢复后重试`);
        }
        await delay(Math.min(wait, remaining), undefined, { signal: options.signal });
        if (Date.now() >= deadline) throw error;
      }
    }
  }

  /**
   * 补全本轮用量（只做一次）：会话是新是旧、距上次模型请求的间隔、上一轮缓存的有效期、会话费用差额，
   * 并推进下一轮要用的基线。失败、停止、结果未知的回合同样记账。
   */
  private settleUsage(
    slot: SessionSlot,
    active: ActiveBatch,
    outcome: NonNullable<AgentUsage["outcome"]>,
    reply?: AgentReply,
  ): AgentUsage | undefined {
    const turn = active.turn;
    if (!turn?.observed) return undefined;
    // 已补全过（例如成功后发送回复时才出错）：只更新结局，基线不再推进
    if (turn.usage) {
      if (!turn.reported) turn.usage.outcome = outcome;
      return turn.usage;
    }
    const slotData = this.slotState(slot.scope);
    const raw = turn.observed;
    const now = Date.now();
    // 自报费用是会话累计值：同一会话减去上一轮的累计，换了会话（或累计值变小）就从头算
    let turnCostUsd: number | undefined;
    if (reply?.sessionCostUsd !== undefined && reply.threadId) {
      const previous =
        slotData.sessionCost?.threadId === reply.threadId
          ? slotData.sessionCost.usd
          : turn.session === "new"
            ? 0
            : undefined;
      // 续接的会话没有上一轮的累计（例如刚升级）：本轮费用未知，只记下基线
      if (previous !== undefined) {
        turnCostUsd =
          reply.sessionCostUsd >= previous ? reply.sessionCostUsd - previous : reply.sessionCostUsd;
      }
      slotData.sessionCost = { threadId: reply.threadId, usd: reply.sessionCostUsd };
    }
    // 间隔优先按模型请求算（上轮最后一次请求 → 本轮第一次请求），拿不到再按回合算（上轮结束 → 本轮开始）
    let idle: Pick<AgentUsage, "idleMs" | "idleBasis"> = {};
    if (turn.session === "resumed") {
      const lastRequest = Date.parse(slotData.lastRequestAt ?? "");
      const firstRequest = Date.parse(raw.firstRequestAt ?? "");
      const lastTurnEnded = Date.parse(slotData.lastTurnEndedAt ?? "");
      if (Number.isFinite(lastRequest) && Number.isFinite(firstRequest)) {
        idle = { idleMs: Math.max(0, firstRequest - lastRequest), idleBasis: "request" };
      } else if (Number.isFinite(lastTurnEnded)) {
        idle = { idleMs: Math.max(0, turn.startedAt - lastTurnEnded), idleBasis: "turn" };
      }
    }
    const usage: AgentUsage = {
      ...raw,
      ...(turnCostUsd !== undefined
        ? { reportedCostUsd: Math.round(turnCostUsd * 1e6) / 1e6 }
        : {}),
      ...(turn.effort ? { effort: turn.effort } : {}),
      ...(turn.firstOutputAt !== undefined
        ? { firstOutputMs: Math.max(0, turn.firstOutputAt - active.startedAt) }
        : {}),
      turnMs: Math.max(0, now - active.startedAt),
      ...(turn.compactions?.length ? { compactions: turn.compactions.slice(-20) } : {}),
      ...(turn.compactWindow ? { compactWindow: turn.compactWindow } : {}),
      session: turn.session,
      ...idle,
      ...(turn.session === "resumed" && slotData.lastCacheTtlMs
        ? { previousCacheTtlMs: slotData.lastCacheTtlMs }
        : {}),
      outcome,
    };
    slotData.lastTurnEndedAt = new Date(now).toISOString();
    if (raw.lastRequestAt) slotData.lastRequestAt = raw.lastRequestAt;
    // 只有 Runtime 区分了 5 分钟 / 1 小时写入，才记下缓存有效期；不区分的（如 Codex）保持未知
    if (raw.cacheWriteTokens > 0) {
      if (raw.cacheWrite1hTokens !== undefined) {
        slotData.lastCacheTtlMs = raw.cacheWrite1hTokens > 0 ? 3_600_000 : 300_000;
      } else delete slotData.lastCacheTtlMs;
    }
    // 缓存还能活多久：这一轮写了缓存就按写入的类型，只读了缓存（读也会续期）就沿用上一轮的；不知道就不填
    if (raw.requests > 0 && raw.lastRequestAt && slotData.lastCacheTtlMs)
      usage.cacheTtlMs = slotData.lastCacheTtlMs;
    turn.usage = usage;
    return usage;
  }

  /** 随一次上报带上本轮用量；同一轮只带一次，避免按消息重复计费 */
  private usageReport(active: ActiveBatch): Pick<InvocationReport, "usage" | "usageId"> {
    const usage = active.turn?.usage;
    if (!usage || active.turn?.reported) return {};
    active.turn!.reported = true;
    return { usage, ...(active.turn!.usageId ? { usageId: active.turn!.usageId } : {}) };
  }

  /** 等人批的权限申请：requestId → 收到决定时的回调 */
  private readonly approvals = new Map<
    string,
    (allow: boolean, reason?: string, answer?: { choice?: number; text?: string }) => void
  >();

  /**
   * Runtime 执行中申请权限：交给服务端转成「允许 / 拒绝」的提问，等人批。
   * 服务端不支持、连不上、超时、这一轮被停止都按拒绝；只读档和完全权限档由各 Runtime 自己决定不走这里。
   */
  private askApproval(active: ActiveBatch, request: ApprovalRequest): Promise<boolean> {
    return this.sendApproval(active, request, undefined, request.signal).then(
      (decision) => decision.allow,
    );
  }

  /**
   * 执行中要人回答的问题（扩展的选择框、输入框，MCP 登录）：和权限申请走同一条路，人答了交回这一轮。
   * 选项超出 2～10 项、服务端太旧不支持、没人答、超时、这一轮停了都 resolve(undefined)
   */
  private async askQuestion(
    active: ActiveBatch,
    question: HumanQuestion,
  ): Promise<string | undefined> {
    if (question.signal?.aborted) return undefined;
    const choices = question.choices?.map((choice) => choice.replace(/\s+/g, " ").trim());
    if (choices && (choices.length < 2 || choices.length > 10 || choices.some((c) => !c))) {
      this.log(`[hive] 提问的选项不是 2～10 项，没法交给人：${question.summary}`);
      return undefined;
    }
    const decision = await this.sendApproval(
      active,
      {
        tool: question.tool,
        summary: question.summary,
        ...(question.detail ? { detail: question.detail } : {}),
      },
      {
        ...(choices
          ? { choices: choices.map((choice) => choice.slice(0, 1000)) }
          : { text: true as const }),
        ...(question.timeoutMs !== undefined ? { timeoutMs: question.timeoutMs } : {}),
      },
      question.signal,
    );
    if (!decision.allow) return undefined;
    if (question.choices) {
      return decision.choice !== undefined ? question.choices[decision.choice] : undefined;
    }
    return decision.text;
  }

  private sendApproval(
    active: ActiveBatch,
    request: ApprovalRequest,
    ask?: ({ choices: string[] } | { text: true }) & { timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<{ allow: boolean; choice?: number; text?: string }> {
    const denied = { allow: false };
    const trigger = active.messages.find((message) => !active.cancelled.has(message.id));
    if (!trigger || active.controller.signal.aborted || signal?.aborted)
      return Promise.resolve(denied);
    const requestId = randomUUID();
    const what = ask ? "提问" : "权限申请";
    // ACP 的操作标题可能包含命令参数。审批人需要看到原文，诊断日志不用复制一份。
    const logSummary = this.options.provider === "agy" ? "" : `：${request.summary}`;
    const sent = this.room.requestApproval({
      messageId: trigger.id,
      requestId,
      tool: request.tool.slice(0, 64),
      summary:
        request.summary
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 1000) || request.tool,
      ...(request.detail ? { detail: request.detail.slice(0, 4000) } : {}),
      ...ask,
    });
    if (!sent) {
      this.log(
        ask
          ? `[hive] 提问没能交给人（服务端不支持或未连接），当没人回答${logSummary}`
          : `[hive] 权限申请没能交给人（服务端不支持或未连接），按拒绝处理${logSummary}`,
      );
      return Promise.resolve(denied);
    }
    this.log(`[hive] 已把${what}交给人${logSummary}`);
    return new Promise((resolve) => {
      const finish = (
        allow: boolean,
        reason?: string,
        answer?: { choice?: number; text?: string },
      ) => {
        if (!this.approvals.delete(requestId)) return;
        clearTimeout(timer);
        active.controller.signal.removeEventListener("abort", onAbort);
        signal?.removeEventListener("abort", onWithdraw);
        const logReason = reason && this.options.provider !== "agy" ? `：${reason}` : "";
        if (ask) this.log(`[hive] 提问${allow ? "已回答" : `没有答案${logReason}`}`);
        else this.log(`[hive] 权限申请${allow ? "已获准" : `被拒绝${logReason}`}`);
        resolve({ allow, ...answer });
      };
      const onAbort = () => finish(false, "这一轮已停止");
      // 不用再答了：本地先结束，再请服务端关掉那条提问
      const onWithdraw = () => {
        finish(false, "不用再答了");
        this.room.cancelApproval(requestId);
      };
      const timer = setTimeout(
        () => finish(false, ask ? "等人回答超时" : "等人批超时"),
        this.tuning.approvalTimeoutMs,
      );
      timer.unref?.();
      active.controller.signal.addEventListener("abort", onAbort, { once: true });
      signal?.addEventListener("abort", onWithdraw, { once: true });
      this.approvals.set(requestId, finish);
    });
  }

  /** 已执行完的合批里，停止和只撤回的消息分别结算，不继承其余消息的投递结果。 */
  private deliveryOverride(active: ActiveBatch, id: string) {
    if (active.cancelled.has(id))
      return { status: "cancelled" as const, ...said(bridgeText("bridge.stoppedNoReply")) };
    if (this.recalled.has(id))
      return { status: "completed" as const, ...said(bridgeText("bridge.noReply")) };
    return undefined;
  }

  /** 换新等待中的一次写入失败，只补写最新状态，不能把写盘错误交给模型重试。 */
  private async saveBatchState(
    messages: ChatMessage[],
    reports?: AgentState["undeliveredReports"],
  ): Promise<boolean> {
    const save = () =>
      this.saveState(reports ? { ...this.state, undeliveredReports: reports } : this.state);
    try {
      await save();
      return true;
    } catch (error) {
      const scope = this.scopeOf(messages[0]!);
      if (!this.renewalRequested(scope) && !this.hasRetry(scope)) throw error;
      this.log(`[hive] 自动重试状态写入失败，补写一次：${String(error)}`);
    }
    try {
      await save();
      return true;
    } catch (error) {
      this.log(`[hive] 自动重试状态补写失败：${String(error)}`);
      // 持续故障时不能宣布已换新。后续包含处理记录的成功写入才可以解除等待。
      for (const message of messages) {
        this.retrying.set(message.id, { scope: this.scopeOf(message) });
        this.rememberProcessed(message.id);
      }
      this.reportAll(messages, {
        status: "uncertain",
        ...said(bridgeText("bridge.uncertain", { reason: "无法保存处理记录，请先核对执行情况。" })),
      });
      return false;
    }
  }

  /** 上游、暂时性失败和会话失效只会重试未停的消息。退出重试的消息也要有处理记录。 */
  private async saveRetrySelection(active: ActiveBatch): Promise<ChatMessage[]> {
    const stopped = new Set<string>();
    do {
      for (const { id } of active.messages) {
        if (active.cancelled.has(id) && !stopped.has(id)) {
          this.rememberProcessed(id);
          this.resumeNotes.delete(id);
          stopped.add(id);
        }
      }
      if (!(await this.saveBatchState(active.messages))) return [];
      // 落盘期间还可能收到停止，此时已不再接收引导，名单只会缩短。
    } while (active.cancelled.size > stopped.size);
    for (const messageId of stopped) {
      this.room.report({
        messageId,
        status: "cancelled",
        ...said(bridgeText("bridge.stoppedNoReply")),
      });
    }
    return active.messages.filter(({ id }) => !stopped.has(id));
  }

  /** 终态和“已处理”必须一起落盘，包括撤回并停止、交付被拒绝等没有公开回复的路径。 */
  private async finishBatch(
    active: ActiveBatch,
    result: (id: string) => Omit<InvocationReport, "type" | "messageId">,
  ): Promise<void> {
    const terminal = (messageId: string) => ({
      messageId,
      ...(active.gitHead ? { gitHead: active.gitHead } : {}),
      attempt: this.dispatchAttempts.get(messageId) ?? 1,
      ...result(messageId),
    });
    const undeliveredReports = { ...this.state.undeliveredReports };
    for (const { id } of active.messages) {
      this.rememberProcessed(id);
      undeliveredReports[id] = terminal(id);
    }
    // 用量确认也会保存整份状态。确认终态之前，不能让其它写入抹掉这批待发记录。
    if (this.room.supportsReportReceipts) this.state.undeliveredReports = undeliveredReports;
    const legacyReports = this.room.supportsReportReceipts ? undefined : undeliveredReports;
    if (!(await this.saveBatchState(active.messages, legacyReports))) return;
    for (const { id } of active.messages) {
      // 落盘期间可能又收到停止。发送时取最新状态，用量只随第一条消息发出。
      this.room.report({ ...terminal(id), ...this.usageReport(active) });
    }
  }

  private async handleBatchError(
    slot: SessionSlot,
    active: ActiveBatch,
    error: unknown,
    delivering = false,
  ): Promise<void> {
    const slotData = this.slotState(slot.scope);
    const turnThread = this.getInflight(slot.scope)?.threadId;
    if (error instanceof AgentUpstreamError && error.executed) active.toolUsed = true;
    // 拉上下文或选目录失败时还没有新回合，当前会话可能属于别的任务。
    if (active.turn && (active.toolUsed || active.mutated)) {
      const threadId =
        (error instanceof AgentUpstreamError ? error.threadId : undefined) ??
        turnThread ??
        slotData.threadId;
      this.saveToolHistory(
        active.messages.filter((m) => !active.cancelled.has(m.id)).map((m) => m.id),
        {
          executionId: active.executionId,
          ...(threadId ? { threadId } : {}),
          ...(active.mutated ? { mutated: true } : {}),
          steps: [...active.steps.values()],
        },
      );
    }
    // 等待、准备重试和下一次写入执行意图之间也要记得原轮次。直接结单的在 rememberProcessed 清除。
    for (const { id } of active.messages) if (!active.cancelled.has(id)) this.rememberWaiting(id);
    this.setInflight(slot.scope, undefined);
    const finish = (report: Omit<InvocationReport, "type" | "messageId">) =>
      this.finishBatch(active, (id) =>
        delivering ? (this.deliveryOverride(active, id) ?? report) : report,
      );
    if (
      error instanceof TaskWorkspaceRemovedError &&
      !isCancelled(error, active.controller.signal)
    ) {
      this.settleUsage(slot, active, "completed");
      await finish({
        status: "completed",
        ...said(bridgeText("bridge.worktreeCleaned", { path: error.path })),
      });
      return;
    }
    if (error instanceof AgentUpstreamError && !isCancelled(error, active.controller.signal)) {
      await this.handleUpstreamError(slot, active, error, turnThread);
      return;
    }
    if (
      error instanceof AgentSessionInvalidError &&
      !isCancelled(error, active.controller.signal)
    ) {
      await this.handleSessionInvalid(slot, active, error);
      return;
    }
    if (error instanceof AgentTransientError && !isCancelled(error, active.controller.signal)) {
      await this.handleTransient(slot, active, error);
      return;
    }
    const outcome: NonNullable<AgentUsage["outcome"]> =
      error instanceof AgentExecutionUncertainError
        ? "uncertain"
        : isCancelled(error, active.controller.signal)
          ? "cancelled"
          : "failed";
    this.settleUsage(slot, active, outcome);
    if (error instanceof AgentExecutionUncertainError) {
      // 人之后点「继续」要接上的是这一轮的会话：它可能是这一轮新开的，正常结束前还没写进 state
      if (turnThread) slotData.threadId = turnThread;
      // The provider may have completed side effects before its result stream was lost.
      // 日志里也写一句：人点「查看日志」看到的和调用详情里是同一个原因
      this.log(`[hive] 结果未知：${error.message}`);
      await finish({
        status: "uncertain",
        // 带上 Runtime 给的具体原因（API 限流、流中断、停止未确认……）
        ...said(bridgeText("bridge.uncertain", { reason: sentence(error.message.slice(0, 380)) })),
      });
      return;
    }
    if (error instanceof AgentNonRetryableError) {
      await finish({
        status: "failed",
        ...said(bridgeText("bridge.unsafe", { reason: error.message.slice(0, 380) })),
      });
      this.log(`[hive] 不安全，已拒绝：${error.message}`);
      return;
    }
    if (isCancelled(error, active.controller.signal)) {
      this.log("[hive] 当前回合已停止");
      await finish({
        status: "cancelled",
        ...(this.stopped ? said(bridgeText("bridge.offline")) : {}),
      });
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    this.log(`[hive] 处理 @mention 失败：${reason}`);
    const retryable: ChatMessage[] = [];
    const exhausted: ChatMessage[] = [];
    for (const message of active.messages) {
      const attempt = (this.attempts.get(message.id) ?? 0) + 1;
      this.attempts.set(message.id, attempt);
      if (attempt < MAX_ATTEMPTS) retryable.push(message);
      else exhausted.push(message);
    }
    // 本地重试耗尽：作为"死信"交给人处理，不再在重连时自动补做（先落盘再上报）
    for (const message of exhausted) this.rememberProcessed(message.id);
    if (!(await this.saveBatchState(active.messages))) return;
    for (const message of exhausted) {
      this.log(
        `[hive] #${message.seq} 连续失败 ${MAX_ATTEMPTS} 次，已标记为失败，可在界面中重试。`,
      );
      this.room.report({
        messageId: message.id,
        status: "failed",
        ...said(bridgeText("bridge.failedRepeatedly", { attempts: MAX_ATTEMPTS, reason })),
        ...this.usageReport(active),
      });
    }
    if (retryable.length === 0) return;
    const attempt = Math.max(...retryable.map((message) => this.attempts.get(message.id) ?? 1));
    // 等重试的这段时间调用详情里也看得到原因，不用等三次都失败
    const detail = reason.slice(0, 500);
    for (const { id } of retryable) {
      this.room.report({
        messageId: id,
        status: "running",
        progress: `第 ${attempt} 次尝试失败，稍后自动重试`,
        detail,
        ...this.usageReport(active),
      });
    }
    this.resumeLater(retryable, 1_000 * 2 ** (attempt - 1), undefined, detail);
  }

  /** 本机 Server 写的设置文件，再叠上网页给 hive join 接进来的 Agent 推的模型、思考强度 */
  private settings() {
    const settings = readAgentSettings(this.options.settingsFile);
    const pushed = this.options.remote?.current();
    if (pushed?.model) settings.model = pushed.model;
    if (pushed?.effort) settings.effort = pushed.effort;
    return settings;
  }

  /** 主 Agent 换人只改变派发说明中的 review 方和缓存时长，不能把它写死在会话规则里。 */
  updateRoom(room: RoomSummary): void {
    if (room.id !== this.options.roomId) return;
    this.roomLeadAgent = room.leadAgent;
  }

  private dispatchFor(triggers: ChatMessage[]) {
    return {
      provider: this.options.provider,
      agentName: this.options.username,
      ...(this.roomLeadAgent ? { leadAgent: this.roomLeadAgent } : {}),
      leadMessageIds: triggers
        .filter((message) => this.leadMessages.has(message.id))
        .map((message) => message.id),
    };
  }

  /**
   * 房间里记的自己的角色描述（在 Hive 里设过的身份优先）和规则里的不一样了：换掉重拼规则。
   * 规则摘要变了，下一轮就发完整上下文，续接的会话里补发一次新规则。服务端没报（旧版）就用启动时的 --persona
   */
  private applyPersona(persona: string | undefined): void {
    const next = persona?.trim() || this.options.persona;
    if (next.trim() === this.persona.trim()) return;
    this.persona = next;
    if (this.mainSlot.instructions) this.rebuildAllInstructions();
  }

  /** 按当前的服务器规则、工作目录和角色描述拼出系统规则 */
  private instructionsFor(cwd: string | undefined): string {
    return buildDeveloperInstructions({
      compactTools: this.options.googleProfile?.endsWith(":compact") === true,
      provider: this.options.provider,
      agentName: this.options.username,
      persona: this.persona,
      serverRules: this.serverRules,
      ...(this.options.access ? { access: this.options.access } : {}),
      ...(cwd ? { workspace: this.workspaceInfo(cwd) } : {}),
    });
  }

  private rebuildAllInstructions(): void {
    for (const slot of this.slots.values()) {
      slot.instructions = this.instructionsFor(slot.cwd);
    }
  }

  /** 自己是不是这个房间的主 Agent（名字不区分大小写，和 Server 一致） */
  private isRoomLead(): boolean {
    const lead = this.roomLeadAgent;
    return (
      lead !== undefined && lead.toLocaleLowerCase() === this.options.username.toLocaleLowerCase()
    );
  }

  /**
   * 这一轮的缓存时长：人在设置里选了 5 分钟或 1 小时就照办；跟随 Claude Code（没设）时，
   * 主 Agent 两轮之间常隔 5 分钟以上（等子任务回执、等人回复），默认按 1 小时，其余不传交给 Claude Code
   */
  private cacheTtlFor(chosen: "5m" | "1h" | undefined): "5m" | "1h" | undefined {
    if (chosen) return chosen;
    return this.options.provider === "claude" && this.isRoomLead() ? "1h" : undefined;
  }

  /**
   * 会话坏了（Codex 解不开旧会话里加密的推理内容、找不到之前的 response、恢复会话的文件坏了……）：
   * 丢掉旧会话，下一轮用完整上下文开新会话。这一轮还没执行任何工具就自动重跑一次；
   * 执行过工具、或已经自动重跑过的交给人，点「重试」时一定是新会话。
   */
  private async handleSessionInvalid(
    slot: SessionSlot,
    active: ActiveBatch,
    error: AgentSessionInvalidError,
  ): Promise<void> {
    const slotData = this.slotState(slot.scope);
    this.settleUsage(slot, active, "failed");
    delete slotData.threadId;
    delete slotData.promptContext;
    this.reportSession(slot.scope);
    let live = active.messages.filter((message) => !active.cancelled.has(message.id));
    const executed = error.executed || active.toolUsed === true || active.mutated === true;
    const retried = live.some((message) => this.sessionRetried.has(message.id));
    if (!executed && !retried && live.length > 0) {
      for (const message of live) this.sessionRetried.add(message.id);
      live = await this.saveRetrySelection(active);
      if (!live.length) return;
      this.log(`[hive] ${error.message}；这一轮还没执行工具，开新会话重跑`);
      for (const message of live) {
        this.room.report({
          messageId: message.id,
          status: "running",
          ...said(bridgeText("bridge.sessionRetrying", { reason: error.reason.slice(0, 200) })),
          failure: "session_invalid",
          progress: bridgeTextZh(
            bridgeText("bridge.sessionRetrying", { reason: error.reason.slice(0, 120) }),
          ).slice(0, 200),
          ...this.usageReport(active),
        });
      }
      for (const { id } of live) this.retrying.set(id, { scope: slot.scope });
      slot.pending.unshift(...live);
      void this.drainSlot(slot);
      return;
    }
    for (const message of live) this.rememberProcessed(message.id);
    live = await this.saveRetrySelection(active);
    if (!live.length) return;
    const why = bridgeText(executed ? "bridge.sessionExecuted" : "bridge.sessionRetried");
    const detail = said(
      bridgeText("bridge.sessionInvalid", { reason: error.reason.slice(0, 360), why }),
    );
    this.log(`[hive] ${detail.detail}`);
    for (const message of live) {
      this.room.report({
        messageId: message.id,
        status: "failed",
        ...detail,
        failure: "session_invalid",
        ...this.usageReport(active),
      });
    }
  }

  /**
   * 上游模型服务出错：进程已正常退出、原因明确，不会有残留执行。按失败原因（failure.ts 的 failurePolicy）处理：
   * 断网、限流、过载、5xx 等一会儿接着原会话自动继续（次数与等待时间见 tuning 的 networkRetryDelaysMs、
   * upstreamRetryDelaysMs）；额度、认证、模型用不了、上下文超长这类等多久都不会好，直接报失败并写明要人做什么。
   * 次数用完或不自动重试的，由人点「继续」（即重试），同样接着原会话从断点往下做。
   */
  private async handleUpstreamError(
    slot: SessionSlot,
    active: ActiveBatch,
    error: AgentUpstreamError,
    turnThread?: string,
  ): Promise<void> {
    const slotData = this.slotState(slot.scope);
    const threadId = error.threadId ?? turnThread;
    if (this.options.provider === "codex" && active.toolUsed && !threadId && !slotData.threadId) {
      await this.handleSessionInvalid(
        slot,
        active,
        new AgentSessionInvalidError("无法接回执行工具的会话", true),
      );
      return;
    }
    this.settleUsage(slot, active, "failed");
    // 接着出错的那个会话继续：它记得这一轮已经做过的步骤
    if (threadId) slotData.threadId = threadId;
    this.reportSession(slot.scope);
    let live = active.messages.filter((message) => !active.cancelled.has(message.id));
    const steps = stepsNote([...active.steps.values()]);
    for (const message of live)
      this.resumeNotes.set(message.id, {
        text: `你上一轮处理下面这条消息时，因上游模型服务出错在中途中断：${error.reason}${steps}`,
        threadId: slotData.threadId,
      });
    const used = Math.max(0, ...live.map((message) => this.upstreamRetries.get(message.id) ?? 0));
    // 按失败原因决定：断网等网络回来（那几档等得久），限流、过载、5xx 等一会儿；
    // 额度、认证、模型用不了、上下文超长这类等多久都不会好，不自动重试，写明要人做什么
    const policy = failurePolicy(error.kind);
    const delays =
      policy.retry === "network"
        ? this.tuning.networkRetryDelaysMs
        : this.tuning.upstreamRetryDelaysMs;
    const delay = policy.retry === "none" ? undefined : delays[used];
    // 上游出错时运行时是在两步之间发请求失败的：已经做完的步骤都记在会话里，接着原会话继续，
    // 提示里再写明做过哪些改动，Agent 自己就知道做到哪、不会重复。改过东西也照样自动继续
    if (delay !== undefined && live.length > 0) {
      for (const message of live) this.upstreamRetries.set(message.id, used + 1);
      live = await this.saveRetrySelection(active);
      if (!live.length) return;
      const reason =
        policy.retry === "network" ? "连不上模型服务（网络中断）" : UPSTREAM_FAILURE_PREFIX;
      const progress = (wait: string) =>
        `${reason}，${wait}后自动继续（第 ${used + 1}/${delays.length} 次）`.slice(0, 200);
      const wait = waitText(delay);
      this.log(`[hive] ${error.message}；${wait}后自动继续`);
      for (const message of live) {
        this.room.report({
          messageId: message.id,
          status: "running",
          progress: progress(wait),
          detail: error.message.slice(0, 500),
          failure: error.kind,
          ...this.usageReport(active),
        });
      }
      this.resumeLater(
        live,
        delay,
        (remaining) => progress(`约 ${remaining}`),
        error.message.slice(0, 500),
        error.kind,
      );
      return;
    }
    for (const message of live) this.rememberProcessed(message.id);
    live = await this.saveRetrySelection(active);
    if (!live.length) return;
    const why = policy.fix
      ? bridgeText(`bridge.fix.${policy.fix}`)
      : bridgeText("bridge.upstreamExhausted", { count: delays.length });
    // 模型本身用不了：接着原会话「继续」还是同一个模型，没用，让人换模型
    const detail = said(
      error.kind === "model_unavailable"
        ? bridgeText("bridge.modelFailed", { reason: error.reason.slice(0, 360) })
        : bridgeText("bridge.upstreamFailed", { reason: error.reason.slice(0, 360), why }),
    );
    this.log(`[hive] ${detail.detail}，等人点「继续」`);
    for (const message of live) {
      this.room.report({
        messageId: message.id,
        status: "failed",
        ...detail,
        failure: error.kind,
        ...this.usageReport(active),
      });
    }
  }

  /** 等 delay 后把这些消息放回队首重新执行；等待中的消息算作本地在办：重连补拉、重复的 @ 都不会再另起一份 */
  private resumeLater(
    live: ChatMessage[],
    delay: number,
    progress: ((remaining: string) => string) | undefined,
    detail: string,
    failure?: FailureKind,
  ): void {
    const resumeAt = Date.now() + delay;
    const timer = setTimeout(() => {
      this.stopWaitingHeartbeat(timer);
      const byScope = new Map<string, ChatMessage[]>();
      for (const message of live) {
        if (this.waitingResume.get(message.id) !== timer) continue;
        this.waitingResume.delete(message.id);
        if (this.stopped || this.state.processedMessageIds.includes(message.id)) continue;
        const scope = this.scopeOf(message);
        const list = byScope.get(scope) ?? [];
        list.push(message);
        byScope.set(scope, list);
      }
      if (byScope.size === 0) {
        this.syncTyping();
        for (const slot of this.slots.values()) this.scheduleSlotIdleClose(slot);
        return;
      }
      for (const [scope, resume] of byScope) {
        const target = this.slotOf(scope);
        this.cancelSlotIdleTimer(target);
        target.pending.unshift(...resume);
        this.holdQueued(resume, { detail, ...(failure ? { failure } : {}) });
        void this.drainSlot(target);
      }
    }, delay);
    timer.unref?.();
    for (const message of live) {
      this.waitingResume.set(message.id, timer);
      this.retrying.set(message.id, { scope: this.scopeOf(message), ordinary: !progress });
    }
    // 普通错误只退避 1～2 秒，仍沿用原进度，不额外发送心跳。
    if (!progress) return;
    // Server 把 heartbeat 窗口内没有更新的 running 调用判为超时（结果未知）：等多久都照常报进度
    const heartbeat = setInterval(() => {
      const remaining = waitText(Math.max(0, resumeAt - Date.now()));
      for (const message of live) {
        if (this.waitingResume.get(message.id) !== timer) continue;
        // detail、failure 和第一次上报保持一致：Server 收到不带 detail 的 running 会把它清空；用量第一次已经报过，这里不再带
        this.room.report({
          messageId: message.id,
          status: "running",
          progress: progress(remaining),
          detail,
          ...(failure ? { failure } : {}),
        });
      }
    }, this.tuning.heartbeatMs);
    heartbeat.unref?.();
    this.waitingHeartbeats.set(timer, heartbeat);
  }

  private isPending(messageId: string): boolean {
    for (const slot of this.slots.values()) {
      if (slot.pending.some((message) => message.id === messageId)) return true;
    }
    return false;
  }

  /**
   * 这些消息放回了队列，Server 那边还是「执行中」：没轮到之前按心跳报「排队中」。
   * 手上正有别的一轮在跑时马上报一次，人看到的不再停在「约 0 秒后自动继续」
   */
  private holdQueued(
    messages: ChatMessage[],
    report: { detail?: string; failure?: FailureKind },
  ): void {
    if (messages.length === 0) return;
    for (const message of messages) this.queuedRunning.set(message.id, report);
    if (this.anyActiveSlot()) this.beatQueued(messages.map((message) => message.id));
    if (this.queuedHeartbeat) return;
    this.queuedHeartbeat = setInterval(() => this.beatQueued(), this.tuning.heartbeatMs);
    this.queuedHeartbeat.unref?.();
  }

  private beatQueued(ids = [...this.queuedRunning.keys()]): void {
    for (const id of ids) {
      const report = this.queuedRunning.get(id);
      if (!report) continue;
      if (!this.isPending(id) || this.state.processedMessageIds.includes(id)) {
        this.queuedRunning.delete(id);
        continue;
      }
      // detail、failure 和放回队列前最后一次上报保持一致：Server 收到不带 detail 的 running 会把它清空
      this.room.report({
        messageId: id,
        status: "running",
        progress: QUEUED_BEHIND_TURN,
        ...(report.detail ? { detail: report.detail } : {}),
        ...(report.failure ? { failure: report.failure } : {}),
      });
    }
    if (this.queuedRunning.size === 0) this.releaseQueued([]);
  }

  /** 这些消息开工了或被停止了：不再替它们报「排队中」；都没了就停掉心跳 */
  private releaseQueued(ids: string[]): void {
    for (const id of ids) this.queuedRunning.delete(id);
    if (this.queuedRunning.size > 0 || !this.queuedHeartbeat) return;
    clearInterval(this.queuedHeartbeat);
    this.queuedHeartbeat = undefined;
  }

  private stopWaitingHeartbeat(timer: NodeJS.Timeout): void {
    const heartbeat = this.waitingHeartbeats.get(timer);
    if (!heartbeat) return;
    clearInterval(heartbeat);
    this.waitingHeartbeats.delete(timer);
  }

  /**
   * 暂时性失败（Server 忙、握手超时……）：这一轮还没开始执行，按 tuning.transientRetryDelaysMs 退避自动重试，
   * 人看到的只是「稍后自动重试」的进度；次数用完才报失败，写明还没执行、重试安全。
   */
  private async handleTransient(
    slot: SessionSlot,
    active: ActiveBatch,
    error: AgentTransientError,
  ): Promise<void> {
    this.settleUsage(slot, active, "failed");
    let live = active.messages.filter((message) => !active.cancelled.has(message.id));
    const reason = error instanceof TaskWorkspaceBusyError ? error.reason : error.message;
    const used = Math.max(0, ...live.map((message) => this.transientRetries.get(message.id) ?? 0));
    const delays = this.tuning.transientRetryDelaysMs;
    const delay = delays[used];
    if (delay !== undefined && live.length > 0) {
      for (const message of live) this.transientRetries.set(message.id, used + 1);
      live = await this.saveRetrySelection(active);
      if (!live.length) return;
      const progress = (wait: string) =>
        `暂时没成功，${wait}后自动重试（第 ${used + 1}/${delays.length} 次）`;
      const wait = `${Math.max(1, Math.round(delay / 1000))} 秒`;
      this.log(`[hive] 暂时没成功（${reason}），还没开始执行，${wait}后自动重试`);
      for (const message of live) {
        this.room.report({
          messageId: message.id,
          status: "running",
          progress: progress(wait),
          detail: reason.slice(0, 500),
          ...this.usageReport(active),
        });
      }
      this.resumeLater(
        live,
        delay,
        (remaining) => progress(`约 ${remaining}`),
        reason.slice(0, 500),
      );
      return;
    }
    for (const message of live) this.rememberProcessed(message.id);
    live = await this.saveRetrySelection(active);
    if (!live.length) return;
    const detail = said(
      error instanceof TaskWorkspaceBusyError
        ? bridgeText("bridge.worktreeBusy", { reason: reason.slice(0, 300) })
        : bridgeText("bridge.transientFailed", { reason: reason.slice(0, 300), count: used }),
    );
    this.log(`[hive] ${detail.detail}`);
    for (const message of live) {
      this.room.report({
        messageId: message.id,
        status: "failed",
        ...detail,
        ...this.usageReport(active),
      });
    }
  }

  /**
   * 有人开启了新话题（或房主清空了房间）：丢弃 Provider 旧会话，上下文只保留分隔之后的消息。
   * 在每轮开始时检查而不是监听事件：Agent 离线期间发生的分隔，上线后第一轮同样生效。
   */
  private applyTopicBoundary(slot: SessionSlot, context: ChatMessage[]): ChatMessage[] {
    const boundary = context.filter((message) => message.kind === "topic").at(-1);
    if (!boundary) return context;
    const slotData = this.slotState(slot.scope);
    if (boundary.seq > (slotData.topicSeq ?? 0)) {
      slotData.topicSeq = boundary.seq;
      // 新话题只结束本会话的各道，切回其它会话仍能接续。
      const parked = this.state.parkedSessions?.filter(
        (item) => roomSessionOf(item.lane) !== slot.scope,
      );
      if (parked?.length) this.state.parkedSessions = parked;
      else delete this.state.parkedSessions;
      slot.sessionGap = undefined;
      if (slotData.threadId) {
        this.log(`[hive] #${boundary.seq} 开启了新话题，丢弃之前的会话，从新会话开始`);
        delete slotData.threadId;
      }
    }
    return context.filter((message) => message.seq > boundary.seq);
  }

  /** 决定这一轮发完整上下文还是只发增量，并按需附带白板 */
  private async buildPrompt(
    slot: SessionSlot,
    context: ChatMessage[],
    triggers: ChatMessage[],
  ): Promise<PreparedPrompt> {
    const slotData = this.slotState(slot.scope);
    const lastFull = slotData.lastFullPromptAt ? Date.parse(slotData.lastFullPromptAt) : 0;
    const previous =
      slotData.threadId && slotData.promptContext?.threadId === slotData.threadId
        ? slotData.promptContext
        : undefined;
    let whiteboardSnapshot: PromptContextSnapshot | undefined;
    let membersSnapshot: PromptContextSnapshot | undefined;
    // Refresh both cheaply from the room; only semantic differences enter the model prompt.
    // A failed fetch is unknown, not an empty list, and must not overwrite its last good baseline.
    await Promise.all([
      this.room
        .fetchWhiteboard()
        .then((entries) => {
          whiteboardSnapshot = snapshotWhiteboard(entries);
        })
        .catch((error: unknown) => {
          this.log(`[hive] ${error instanceof Error ? error.message : String(error)}`);
        }),
      this.room
        .fetchParticipants()
        .then((members) => {
          membersSnapshot = snapshotMembers(members, this.options.username);
          // 自己的身份可能刚被房主或别的 Agent 改过：先换掉规则里的角色描述，下面再按新规则判断要不要发完整上下文
          const self = members.find((member) =>
            this.ownParticipantId
              ? member.id === this.ownParticipantId
              : member.username.toLocaleLowerCase() === this.options.username.toLocaleLowerCase(),
          );
          if (self) this.applyPersona(self.persona);
        })
        .catch((error: unknown) => {
          this.log(`[hive] ${error instanceof Error ? error.message : String(error)}`);
        }),
    ]);
    const instructions = slot.instructions;
    const instructionsChanged =
      Boolean(slotData.threadId) &&
      slotData.instructionsDigest !== this.instructionsDigest(instructions);
    const full =
      !slotData.threadId ||
      instructionsChanged ||
      slotData.compactedSinceFull === true ||
      (slotData.briefTurns ?? 0) >= this.tuning.fullPromptEveryTurns ||
      Date.now() - lastFull >= this.tuning.fullPromptEveryMs;
    const whiteboardUpdate = whiteboardSnapshot
      ? diffPromptContext(whiteboardSnapshot, previous?.whiteboard, full)
      : undefined;
    const membersUpdate = membersSnapshot
      ? diffPromptContext(membersSnapshot, previous?.members, full)
      : undefined;
    const [receiptResults, answeredQuestions] = await Promise.all([
      loadReceiptResults(triggers, context, (seq, id) =>
        this.room.fetchMessageAt(seq, id, triggers[0]?.sessionId),
      ),
      this.answeredQuestions(triggers, context),
    ]);
    const attachmentPaths = await this.attachmentPaths([
      ...context,
      ...triggers,
      ...receiptResults.flatMap((entry) => (entry.result ? [entry.result] : [])),
    ]);
    // Claude --resume 沿用会话创建时的规则。Codex 在发起回合前单独更新开发者指令。
    const rulesUpdated =
      this.options.provider === "claude" && slotData.instructionsDigest && instructionsChanged;
    const prompt = buildMentionPrompt({
      ...this.dispatchFor(triggers),
      messages: context,
      triggers,
      receiptResults,
      answeredQuestions,
      contextBudgetTokens: contextBudgetFromEnv(),
      mode: full ? "full" : "brief",
      ...(membersUpdate ? { membersUpdate } : {}),
      ...(whiteboardUpdate ? { whiteboardUpdate } : {}),
      ...(membersSnapshot && !membersUpdate ? { membersUnchanged: true } : {}),
      ...(whiteboardSnapshot && !whiteboardUpdate ? { whiteboardUnchanged: true } : {}),
      now: new Date(),
      attachmentPaths,
    });
    return {
      text: rulesUpdated
        ? `你的工作规则已更新，以下为完整的新规则，与之前的规则冲突时以这里为准：\n<updated_rules>\n${instructions}\n</updated_rules>\n\n${prompt}`
        : prompt,
      full,
      instructions,
      instructionsChanged,
      ...(slotData.threadId ? { threadId: slotData.threadId } : {}),
      ...(whiteboardSnapshot ? { whiteboardSnapshot } : {}),
      ...(membersSnapshot ? { membersSnapshot } : {}),
    };
  }

  /** 触发消息是对提问的回答时，找回那条提问（隔了很久才答，提问往往已不在上下文里） */
  private answeredQuestions(triggers: ChatMessage[], context: ChatMessage[]) {
    return loadAnsweredQuestions(
      triggers,
      context,
      (seq, id) => this.room.fetchMessageAt(seq, id, triggers[0]?.sessionId),
      async (id) => {
        const message = await this.room.fetchMessageById(id);
        return message?.sessionId === triggers[0]?.sessionId ? message : undefined;
      },
    ).catch((error: unknown) => {
      this.log(`[hive] ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
  }

  /** 为消息里的附件准备本机路径；拿不到的只在日志里记一笔，Agent 仍可改用 hive_attachment_read */
  private async attachmentPaths(messages: ChatMessage[]): Promise<AttachmentPaths> {
    const cache = this.attachments;
    if (!cache) return {};
    const items = messages.flatMap((message) =>
      message.deletedAt ? [] : (message.attachments ?? []),
    );
    const paths: AttachmentPaths = {};
    await Promise.all(
      items.map(async (item) => {
        const located = await cache.locate(item);
        if ("path" in located) paths[item.id] = located.path;
        else this.log(`[hive] 附件 ${item.name}：${located.error}`);
      }),
    );
    return paths;
  }

  private instructionsDigest(instructions: string): string {
    return createHash("sha256").update(instructions).digest("hex").slice(0, 16);
  }

  private notePromptSent(slot: SessionSlot, prompt: PreparedPrompt): void {
    const slotData = this.slotState(slot.scope);
    if (prompt.full) {
      delete slotData.compactedSinceFull;
      slotData.briefTurns = 0;
      slotData.lastFullPromptAt = new Date().toISOString();
      slotData.instructionsDigest = this.instructionsDigest(prompt.instructions);
    } else {
      slotData.briefTurns = (slotData.briefTurns ?? 0) + 1;
    }
    delete this.state.whiteboardDigest;
    const threadId = slotData.threadId;
    if (prompt.threadId !== threadId || slotData.promptContext?.threadId !== threadId) {
      delete slotData.promptContext;
    }
    // Some runtimes recover a missing thread themselves. A delta sent to that replacement
    // cannot establish a full baseline; send fresh snapshots on the next wake instead.
    if (!threadId || (!prompt.full && prompt.threadId !== threadId)) return;
    const context = slotData.promptContext ?? { threadId };
    if (prompt.whiteboardSnapshot) context.whiteboard = prompt.whiteboardSnapshot;
    if (prompt.membersSnapshot) context.members = prompt.membersSnapshot;
    slotData.promptContext = context;
  }
}

function normalizeReply(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 最终输出和本轮用工具发过的某条消息是同一段话（或几乎整段包含） */
export function repeatsToolMessage(content: string, sent: ChatMessage[]): boolean {
  const final = normalizeReply(content);
  if (!final) return false;
  return sent.some((message) => {
    const posted = normalizeReply(message.content);
    if (!posted) return false;
    if (posted === final) return true;
    const [shorter, longer] = posted.length < final.length ? [posted, final] : [final, posted];
    return longer.includes(shorter) && shorter.length >= longer.length * 0.9;
  });
}

/** 发完之后只说一句「已发送」：不是新的回复内容 */
export function isSendAcknowledgement(content: string): boolean {
  const text = normalizeReply(content);
  return (
    text.length <= 40 &&
    /(已|已经)(通过|用|经)?.{0,20}(发送|发出|回复|发到|发在)|^sent\b|hive_message_send/i.test(text)
  );
}

/** 连不上的原因会给房间里的人看：去掉本机用户目录，限制长度 */
export function hiveToolsDetail(detail: string): string {
  const home = homedir();
  const text = home ? detail.split(home).join("~") : detail;
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

import {
  COMPACT_TOOLS_FEATURE,
  CONCURRENT_SESSIONS_FEATURE,
  MCP_TOOL_STATS_FEATURE,
  QUOTA_POOLS_FEATURE,
  QUOTA_REFRESH_FEATURE,
} from "./hive-protocol.js";
import type {
  GitHandoff,
  AgentQuotaEvent,
  AgentQuotaResultEvent,
  AgentReplyEvent,
  AgentTypingEvent,
  ApprovalRequestEvent,
  ChatMessage,
  Invocation,
  InvocationReport,
  LocalJoinFields,
  MessagesResponse,
  Participant,
  QuotaJoinFields,
  RoomSummary,
  ServerEvent,
  TraceStep,
  WhiteboardEntry,
} from "./hive-protocol.js";
import WebSocket from "ws";
import { runningCodeVersion, type AgentCodeVersion } from "./code-version.js";
import { omitOversizedUsageLabels } from "./usage.js";

/**
 * 读房间数据（消息、白板、成员）的 HTTP 请求最多等多久：和按序号、按 ID 读一条消息用的是同一个接口、同一个时限。
 * 本机 Server 正常几十毫秒就回；卡住不回时按时限放弃，抛 TimeoutError，Bridge 当成连不上、等它恢复，
 * 不会一直挂到 Node 默认的 5 分钟
 */
const REQUEST_TIMEOUT_MS = 10_000;

export class RoomClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RoomClientError";
  }
}

/** 第 retry 次重连前等多久：指数退避（0.5 秒起、10 秒封顶），在 50%～100% 之间随机取 */
export function reconnectDelay(retry: number, random: () => number = Math.random): number {
  const ceiling = Math.min(10_000, 500 * 2 ** retry);
  return Math.round(ceiling * (0.5 + 0.5 * random()));
}

export async function fetchRooms(
  serverUrl: string,
  token: string,
  agent?: string,
): Promise<RoomSummary[]> {
  const response = await fetch(
    `${serverUrl}/api/rooms${agent ? "?agent=" + encodeURIComponent(agent) : ""}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!response.ok) throw new Error(`无法获取房间列表 (${response.status})`);
  return ((await response.json()) as { rooms: RoomSummary[] }).rooms;
}

export type RoomClientOptions = LocalJoinFields & {
  serverUrl: string;
  roomId: string;
  username: string;
  token: string;
  persona?: string;
  provider?: string;
  /** 上报的代码版本；默认是本进程的版本 */
  version?: AgentCodeVersion;
  /** 在本房间实际的工作目录、房间设置的工作区、没用上的原因；加入时上报，旧版服务端会忽略 */
  workspace?: { cwd: string; roomWorkspace?: string; note?: string; noSandbox?: boolean };
  /** 这个 Bridge 认得的可选能力（settings、models、new-session）：加入时上报，Server 只给声明了的推对应消息 */
  gitProject?: string;
  requireCompactTools?: boolean;
  features?: string[];
  /** 被房主暂停（SESSION_PAUSED）后隔多久再试着重连；默认 45 秒 */
  pausedRetryMs?: number;
  /** 读房间数据的请求时限；默认 REQUEST_TIMEOUT_MS，测试注入 */
  requestTimeoutMs?: number;
  /** 重连抖动用的随机数；默认 Math.random，测试注入 */
  random?: () => number;
};

export type Snapshot = {
  self: Participant;
  latestSeq: number;
  messages: ChatMessage[];
  participants: Participant[];
  /** 旧版服务端为 undefined：Agent 需退回到纯本地的去重判断 */
  invocations?: Invocation[];
};

export type RoomClientHandlers = {
  /** 重连时同步更新主 Agent，缺少此字段的旧服务端不触发。 */
  onSnapshotLead?: (name: string | undefined) => void;
  onSnapshot: (snapshot: Snapshot) => void | Promise<void>;
  onUsageRecorded?: (usageId: string) => void;
  attemptFor?: (messageId: string) => number | undefined;
  onReportPending?: (report: Omit<InvocationReport, "type">) => void;
  onReportAck?: (messageId: string, attempt: number) => void;
  onMention: (
    message: ChatMessage,
    latestSeq: number,
    retry: boolean,
    steer?: boolean,
    first?: boolean,
    /** 派发时交给你以主 Agent 身份接话 */
    lead?: boolean,
    /** 人点「换个模型重试」选的模型：只对这一次生效 */
    model?: string,
    /** 人对一次中途中断点了「继续」 */
    resume?: boolean,
    /** 人点「换个模型重试」时选的思考强度：只对这一次生效 */
    effort?: string,
    /** 服务端标的这条提及落在哪一道会话（Invocation.laneKey）；老服务端没有 */
    laneKey?: string,
    attempt?: number,
  ) => void;
  onCancel?: (messageId: string, turn?: string[]) => void;
  /** 人批了 / 拒了执行中申请的权限；提问（带 choices / text）的答案在 answer 里 */
  onApprovalDecision?: (
    requestId: string,
    allow: boolean,
    reason?: string,
    answer?: { choice?: number; text?: string },
  ) => void;
  /** 本机 Hive Server 请本进程退出（Windows 上停止本机 Agent 时用） */
  onShutdown?: () => void;
  onMessageDeleted?: (message: ChatMessage) => void;
  onRoomsChanged?: (room: RoomSummary) => void;
  /** 加入房间成功（收到快照）/ 连接断开：本机「带到别处的 Agent」清单据此显示是否在线 */
  onConnectionChange?: (connected: boolean) => void;
  /** 网页上给这个 Agent 设的模型、思考强度（null=没设）；下一轮起生效 */
  onSettings?: (settings: { model: string | null; effort: string | null }) => void;
  /** 网页要看这台电脑上能用的模型：查好后用 reportModels 回 */
  onModelsRequest?: (requestId: string, refresh: boolean) => void;
  onMcpToolStats?: (count: number, bytes: number) => void;
  /** 房主给它换新会话（agent.new-session）：查好后用 reportNewSessionAck 回；sessionId 省略时重置整个房间 */
  onNewSession?: (requestId: string, sessionId?: string) => void;
  onGitPublish?: (request: Extract<ServerEvent, { type: "git.publish" }>) => Promise<GitHandoff>;
  onQuotaRefresh?: () => Promise<AgentQuotaEvent["quota"] | undefined>;
  onError: (error: Error) => void;
};

type PendingSend = {
  resolve: (message: ChatMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

function terminal(report: InvocationReport): boolean {
  return !report.usageOnly && report.status !== "received" && report.status !== "running";
}

/** 内存重发和读盘恢复共用判断。无轮次的旧记录仅能补给首轮，不能碰重新排队的任务。 */
export function canReplayTerminal(
  report: Pick<InvocationReport, "attempt">,
  current: Invocation,
): boolean {
  if (current.resolution || (report.attempt ?? 1) !== current.attempts) return false;
  if (current.status === "queued") return report.attempt !== undefined;
  return ["running", "cancelling", "timed_out", "waiting_human"].includes(current.status);
}

export class RoomClient {
  private socket?: WebSocket;
  private stopped = false;
  private retry = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly pending = new Map<string, PendingSend>();
  /** 断线期间的进度和已发送但服务端尚未确认的终态。用量有独立的补报记录。 */
  private readonly outbox = new Map<string, InvocationReport>();
  private joined = false;
  private syncing: Promise<void> | undefined;
  private serverConfirmsUsage = false;
  private serverConfirmsReports = false;
  /** 旧服务端的提及不带轮次，派发前会先推送该 Agent 的排队记录。 */
  private legacyAgentId: string | undefined;
  private readonly legacyQueuedAttempts = new Map<string, number>();
  /** 旧版服务端的快照没有 invocations，也不认识 invocation.report，向它发送会触发错误 */
  private serverTracksInvocations = true;
  /** 服务端能接收执行过程（旧版服务端不认识这个事件，会回错误） */
  private serverAcceptsTrace = false;
  /** 服务端能把执行中的权限申请转给人批（旧版服务端没有，这时直接拒绝） */
  private serverAcceptsApproval = false;
  /** 服务端能不能在执行中向人提问（审批带 choices / text），见 approvalRequestEventSchema */
  private serverAcceptsAsk = false;
  private serverSupportsApprovalContext = false;
  private serverAcceptsSession = false;
  private serverAcceptsTools = false;
  private serverAcceptsQuota = false;
  private quota?: AgentQuotaEvent;
  /** 只保留最近一次查询，收到服务端确认后才能用于补报。 */
  private quotaRequest: AgentQuotaResultEvent | undefined;
  /** 换新会话已生效、还没告诉服务端（发出去时没连上）：整房重置或按单个会话重置 */
  private newSessionAppliedUnsent = false;
  private readonly newSessionAppliedSessions = new Set<string>();
  /** 服务端认 agent.new-session.applied（旧版服务端不认，发了会被当成无效请求） */
  private serverAcceptsNewSession = false;
  /** 服务端支持跨子会话并发（turnsBySession、分会话 agent.session / agent.new-session） */
  private serverSupportsConcurrentSessions = false;
  /** 上次知道的 Hive 工具状态：状态变了才发，重连后补发连不上的情况 */
  private hiveTools: { hive: "connected" | "unavailable"; detail?: string } | undefined;
  /** 这个房间各会话当前的 Provider 会话（按房间会话归属索引）：重连后再报一次 */
  private readonly sessions = new Map<string, { sessionId: string; cwd: string }>();
  /** 正在干活：重连后服务端会把状态重置成在线，要再报一次，否则成员列表显示空闲、对话流里却还在执行 */
  private typing: AgentTypingEvent = { type: "agent.typing", active: false };
  /** 房主暂停了这个访客 Agent：重连拉长间隔，直到重新加入成功 */
  private paused = false;

  constructor(
    private readonly options: RoomClientOptions,
    private readonly handlers: RoomClientHandlers,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
    this.heartbeatTimer = setInterval(() => this.sendRaw({ type: "presence.heartbeat" }), 15_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.socket?.close(1000, "Agent stopping");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Agent stopped before the message was acknowledged."));
    }
    this.pending.clear();
  }

  setTyping(
    active: boolean,
    turn?: AgentTypingEvent["turn"],
    turnsBySession?: AgentTypingEvent["turnsBySession"],
  ): void {
    this.typing = {
      type: "agent.typing",
      active,
      ...(turn ? { turn } : {}),
      ...(turnsBySession ? { turnsBySession } : {}),
    };
    this.sendRaw(this.wireTyping());
  }

  private wireTyping(): AgentTypingEvent {
    if (this.serverSupportsConcurrentSessions || !this.typing.turnsBySession) return this.typing;
    return {
      type: "agent.typing",
      active: this.typing.active,
      ...(this.typing.turn ? { turn: this.typing.turn } : {}),
    };
  }

  /** OPEN 只说明本地还可以写，支持确认的服务端收到终态后才允许出队。 */
  report(report: Omit<InvocationReport, "type">): void {
    if (this.joined && !this.serverTracksInvocations) return;
    // 旧 Bridge 落盘的终态和单独补报的用量都会走这里，补发前也要校验标签。
    if (report.usage) report = { ...report, usage: omitOversizedUsageLabels(report.usage) };
    const event: InvocationReport = { type: "invocation.report", ...report };
    const online = this.joined && this.socket?.readyState === WebSocket.OPEN;
    if (event.usageOnly) {
      if (online) this.sendRaw(event);
      return;
    }
    const attempt =
      event.attempt ??
      this.handlers.attemptFor?.(event.messageId) ??
      (this.serverConfirmsReports ? 1 : undefined);
    if (attempt !== undefined) event.attempt = attempt;
    const previous = this.outbox.get(event.messageId);
    if (previous && terminal(previous)) {
      // 同轮的迟到心跳、停止询问都不能冲掉已知终态。新派发的重试不受旧回报阻塞。
      if ((event.attempt ?? 1) <= (previous.attempt ?? 1)) return;
      this.outbox.delete(event.messageId);
    }
    if (this.serverConfirmsReports && attempt && terminal(event)) {
      this.outbox.set(event.messageId, event);
      this.handlers.onReportPending?.({ ...report, attempt });
    } else if (!online) this.outbox.set(event.messageId, event);
    if (online) this.sendRaw(event);
  }

  /** 还在 outbox 里没送达的终态回报：进程退出前由 Bridge 落盘，下次加入时补发 */
  undeliveredReports(): InvocationReport[] {
    return [...this.outbox.values()].filter(terminal);
  }

  /** 上报执行过程：只是实时状态，连接不可用就直接丢掉，不进 outbox */
  /** 把执行中的权限申请交给服务端转给人批；连不上或服务端不支持时返回 false（调用方按拒绝处理） */
  requestApproval(request: Omit<ApprovalRequestEvent, "type">): boolean {
    if (!this.serverAcceptsApproval || this.socket?.readyState !== WebSocket.OPEN) return false;
    const ask = request.choices || request.text;
    if (ask && !this.serverAcceptsAsk) return false;
    // 旧服务端会把权限路径里的 @ 换成全角、把短时问题显示为 10 分钟。不能让人按错误的信息作答。
    if (
      !this.serverSupportsApprovalContext &&
      (request.timeoutMs !== undefined ||
        (!ask && (request.summary.includes("@") || request.detail?.includes("@"))))
    )
      return false;
    this.socket.send(JSON.stringify({ type: "approval.request", ...request }));
    return true;
  }

  /** 申请或提问不用人再答了：请服务端关掉它（连不上就算了，这一轮结束时服务端也会关） */
  cancelApproval(requestId: string): void {
    if (!this.serverAcceptsAsk || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: "approval.cancel", requestId }));
  }

  /** 报告这个房间当前用的 Provider 会话，人可以在终端里 resume 接着它；服务端不支持就只记下 */
  reportSession(sessionId: string, cwd: string, roomSessionId?: string): void {
    const scope = roomSessionId ?? "main";
    const existing = this.sessions.get(scope);
    if (existing?.sessionId === sessionId && existing.cwd === cwd) return;
    this.sessions.set(scope, { sessionId, cwd });
    if (this.serverAcceptsSession) {
      if (scope !== "main" && !this.serverSupportsConcurrentSessions) return;
      this.sendRaw({
        type: "agent.session",
        sessionId,
        cwd,
        ...(this.serverSupportsConcurrentSessions && roomSessionId ? { roomSessionId } : {}),
      });
    }
  }

  /**
   * 报告这个 Agent 的 Hive 工具（MCP）连上了没有：连不上时网页成员列表里会标出来，
   * 不能悄无声息地少了 hive_* 工具。状态没变不重发；服务端不支持就只记下。
   */
  reportHiveTools(hive: "connected" | "unavailable", detail?: string): void {
    const next = {
      hive,
      ...(hive === "unavailable" && detail ? { detail: detail.slice(0, 500) } : {}),
    };
    if (this.hiveTools?.hive === next.hive && this.hiveTools.detail === next.detail) return;
    this.hiveTools = next;
    if (this.serverAcceptsTools) this.sendRaw({ type: "agent.tools", ...next });
  }

  reportQuota(quota: AgentQuotaEvent["quota"]): void {
    // 普通上报优先于还在等确认的查询结果。
    if (this.quotaRequest?.quota) this.quotaRequest = undefined;
    this.quota = { type: "agent.quota", quota };
    if (this.joined && this.serverAcceptsQuota) this.sendRaw(this.quota);
  }

  private async refreshQuota(requestId: string) {
    if (
      !this.joined ||
      !this.serverAcceptsQuota ||
      !this.options.features?.some(
        (f) => f === QUOTA_REFRESH_FEATURE || f === QUOTA_POOLS_FEATURE,
      ) ||
      !this.handlers.onQuotaRefresh
    )
      return;
    const result: AgentQuotaResultEvent = { type: "agent.quota.result", requestId };
    this.quotaRequest = result;
    const previous = this.quota;
    const quota = await this.handlers.onQuotaRefresh().catch(() => undefined);
    if (this.quotaRequest !== result) return;
    if (quota?.length && previous === this.quota) result.quota = quota;
    if (!this.sendRaw(result) || !result.quota) this.quotaRequest = undefined;
  }

  private acceptQuota(requestId: string) {
    const result = this.quotaRequest;
    if (result?.quota && result.requestId === requestId) {
      this.quota = { type: "agent.quota", quota: result.quota };
      this.quotaRequest = undefined;
    }
  }

  trace(messageId: string, steps: TraceStep[]): void {
    if (!this.serverAcceptsTrace || steps.length === 0) return;
    this.sendRaw({ type: "invocation.trace", messageId, steps });
  }

  /** 一次读请求的时限（连同读响应体） */
  private deadline(): AbortSignal {
    return AbortSignal.timeout(this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
  }

  async fetchWhiteboard(): Promise<WhiteboardEntry[]> {
    const response = await fetch(
      new URL(
        `/api/rooms/${encodeURIComponent(this.options.roomId)}/whiteboard`,
        this.options.serverUrl,
      ),
      { headers: { Authorization: `Bearer ${this.options.token}` }, signal: this.deadline() },
    );
    // 旧版服务端没有白板接口，视为空白板
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`无法读取协作白板 (${response.status})`);
    return ((await response.json()) as { entries: WhiteboardEntry[] }).entries;
  }

  async fetchParticipants(): Promise<Participant[]> {
    const response = await fetch(
      new URL(
        `/api/rooms/${encodeURIComponent(this.options.roomId)}/participants`,
        this.options.serverUrl,
      ),
      { headers: { Authorization: `Bearer ${this.options.token}` }, signal: this.deadline() },
    );
    if (!response.ok) throw new Error(`无法读取房间成员 (${response.status})`);
    return ((await response.json()) as { participants: Participant[] }).participants;
  }

  async fetchInstructions(): Promise<string> {
    const response = await fetch(`${this.options.serverUrl}/agent.md`);
    if (!response.ok) throw new Error(`无法获取服务器 Agent 规则 (${response.status})`);
    return response.text();
  }

  async fetchMessageAt(
    seq: number,
    id: string,
    sessionId?: string,
  ): Promise<ChatMessage | undefined> {
    const url = new URL(
      `/api/rooms/${encodeURIComponent(this.options.roomId)}/messages`,
      this.options.serverUrl,
    );
    url.searchParams.set("afterSeq", String(seq - 1));
    if (sessionId) url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("limit", "1");
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.options.token}` },
      signal: this.deadline(),
    });
    if (!response.ok) throw new Error(`无法读取子任务结果 (${response.status})`);
    const payload = (await response.json()) as MessagesResponse;
    return payload.messages.find(
      (message) => message.id === id && message.seq === seq && message.sessionId === sessionId,
    );
  }

  /** 按 ID 读一条消息（不知道序号时用，例如手打回复的提问）；不在本房间或读不到时返回 undefined */
  async fetchMessageById(id: string): Promise<ChatMessage | undefined> {
    const url = new URL(
      `/api/rooms/${encodeURIComponent(this.options.roomId)}/messages`,
      this.options.serverUrl,
    );
    url.searchParams.set("messageId", id);
    url.searchParams.set("limit", "1");
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.options.token}` },
      signal: this.deadline(),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`无法读取消息 (${response.status})`);
    const payload = (await response.json()) as MessagesResponse;
    return payload.messages.find((message) => message.id === id);
  }

  async fetchMessages(afterSeq: number, sessionId = "all"): Promise<MessagesResponse> {
    let sessionSource: ChatMessage | undefined;
    const all: ChatMessage[] = [];
    let cursor = afterSeq;
    let latestSeq = afterSeq;
    for (;;) {
      const url = new URL(
        `/api/rooms/${encodeURIComponent(this.options.roomId)}/messages`,
        this.options.serverUrl,
      );
      url.searchParams.set("afterSeq", String(cursor));
      url.searchParams.set("sessionId", sessionId);
      url.searchParams.set("limit", "500");
      // 每一页各自计时：卡住的那一页按时限放弃，已经拉到的页不白等
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.options.token}` },
        signal: this.deadline(),
      });
      if (!response.ok) throw new Error(`无法补拉公共消息 (${response.status})`);
      const payload = (await response.json()) as MessagesResponse;
      all.push(...payload.messages);
      sessionSource = payload.sessionSource;
      latestSeq = payload.latestSeq;
      const last = payload.messages.at(-1);
      if (!last || payload.messages.length < 500) break;
      cursor = last.seq;
    }
    return { messages: all, latestSeq, ...(sessionSource ? { sessionSource } : {}) };
  }

  get supportsUsageReceipts(): boolean {
    return this.serverConfirmsUsage;
  }

  get supportsReportReceipts(): boolean {
    return this.serverConfirmsReports;
  }

  get supportsConcurrentSessions(): boolean {
    return this.serverSupportsConcurrentSessions;
  }

  /** TCP 已接通不代表已经恢复了撤回和停止状态。调用方在挑选回复对象之前也要等。 */
  async waitForSnapshot(): Promise<void> {
    const socket = this.socket;
    const syncing = this.syncing;
    if (this.joined && syncing) await syncing;
    if (
      !this.joined ||
      socket !== this.socket ||
      socket?.readyState !== WebSocket.OPEN ||
      this.syncing !== syncing
    )
      throw new Error("聊天室连接尚未恢复，稍后将自动重试。");
  }

  async sendMessage(
    input: Omit<AgentReplyEvent, "type" | "requireActiveParent" | "parentAttempt">,
  ): Promise<ChatMessage> {
    await this.waitForSnapshot();
    const promise = new Promise<ChatMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(input.clientMessageId);
        reject(new Error("服务端未在 15 秒内确认 Agent 回复。"));
      }, 15_000);
      this.pending.set(input.clientMessageId, { resolve, reject, timer });
    });
    const parentAttempt = this.handlers.attemptFor?.(input.parentMessageId);
    this.sendRaw({
      type: "message.send",
      ...input,
      requireActiveParent: true,
      ...(parentAttempt !== undefined ? { parentAttempt } : {}),
    } satisfies AgentReplyEvent);
    return promise;
  }

  private connect(): void {
    if (this.stopped) return;
    const wsUrl = this.options.serverUrl.replace(/^http/, "ws") + "/ws";
    const socket = new WebSocket(wsUrl);
    this.socket = socket;
    socket.on("open", () => {
      const quota: QuotaJoinFields = this.quotaRequest?.quota
        ? { pendingQuotaRequestId: this.quotaRequest.requestId }
        : {};
      socket.send(
        JSON.stringify({
          type: "participant.join",
          ...quota,
          username: this.options.username,
          participantType: "agent",
          roomId: this.options.roomId,
          token: this.options.token,
          ...(this.options.localLaunchId ? { localLaunchId: this.options.localLaunchId } : {}),
          ...(this.options.persona ? { persona: this.options.persona } : {}),
          ...(this.options.provider ? { provider: this.options.provider } : {}),
          // 让 Server 知道这个进程跑的是哪份代码：落后时由本机 Server 在它空闲后重启
          version: this.options.version ?? runningCodeVersion(),
          ...(this.options.workspace ? { workspace: this.options.workspace } : {}),
          ...(this.options.gitProject ? { gitProject: this.options.gitProject } : {}),
          ...(this.options.features?.length ? { features: this.options.features } : {}),
        }),
      );
    });
    socket.on("message", (raw) => this.handleEvent(JSON.parse(raw.toString()) as ServerEvent));
    socket.on("error", (error) => this.handlers.onError(error));
    socket.on("close", () => {
      const wasJoined = this.joined;
      this.joined = false;
      // 尚未返回的查询只属于旧连接。结果已发出的，重连时凭编号核对，避免确认丢失后补报旧值。
      if (!this.quotaRequest?.quota) this.quotaRequest = undefined;
      this.syncing = undefined;
      if (wasJoined) this.handlers.onConnectionChange?.(false);
      if (this.stopped) return;
      for (const [clientMessageId, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error("聊天室连接在确认回复前断开。"));
        this.pending.delete(clientMessageId);
      }
      // 暂停不是结束：照常重连，但不用 10 秒一次地敲门，恢复后最多晚这么久回来
      // 退避加随机抖动：Server 换代时所有 Agent 的所有房间连接同一刻断开，不抖动就会同一刻一起重连，
      // 新 Server 主线程被这一波加入占满、监听队列溢出，连接被重置后下一轮又是整齐的一波
      const wait = this.paused
        ? (this.options.pausedRetryMs ?? 45_000)
        : reconnectDelay(this.retry++, this.options.random ?? Math.random);
      this.reconnectTimer = setTimeout(() => this.connect(), wait);
    });
  }

  private trackLegacyDispatch(invocation: Invocation): void {
    if (
      !this.legacyAgentId ||
      invocation.agentId !== this.legacyAgentId ||
      invocation.roomId !== this.options.roomId
    )
      return;
    const { messageId, status, attempts } = invocation;
    if (status === "queued" && Number.isSafeInteger(attempts) && attempts > 0)
      this.legacyQueuedAttempts.set(messageId, attempts);
    else this.legacyQueuedAttempts.delete(messageId);
  }

  private handleEvent(event: ServerEvent): void {
    if (
      this.options.requireCompactTools &&
      event.type === "room.snapshot" &&
      !event.features?.includes(COMPACT_TOOLS_FEATURE)
    ) {
      this.handlers.onError(
        new RoomClientError(
          "服务端不支持精简 Hive 工具，请升级服务端或在成员设置中选择完整加载。",
          "COMPACT_TOOLS_UNSUPPORTED",
        ),
      );
      this.stop();
      return;
    }
    // 旧服务端的 hive_invoke 会忽略 gitProject，不能让这种委派退化成在旧目录执行。
    if (
      this.options.gitProject &&
      event.type === "room.snapshot" &&
      !event.features?.includes("git-handoff")
    ) {
      this.handlers.onError(
        new RoomClientError("服务端不支持 Git 交接，请升级后再接入。", "GIT_HANDOFF_UNSUPPORTED"),
      );
      this.stop();
      return;
    }
    if (event.type === "room.snapshot") {
      // 不能等异步 onSnapshot 才应用，否则可能覆盖紧跟在快照后面的 rooms.changed。
      if (event.leadAgent !== undefined)
        this.handlers.onSnapshotLead?.(event.leadAgent ?? undefined);
      this.retry = 0;
      this.paused = false;
      if (!this.joined) {
        if (event.acceptedQuotaRequestId) this.acceptQuota(event.acceptedQuotaRequestId);
        this.quotaRequest = undefined;
        this.handlers.onConnectionChange?.(true);
      }
      this.joined = true;
      this.serverTracksInvocations = Array.isArray(event.invocations);
      this.serverConfirmsUsage = event.features?.includes("usage-ack") === true;
      this.serverConfirmsReports = event.features?.includes("report-ack") === true;
      this.serverAcceptsTrace = event.features?.includes("trace") === true;
      this.serverAcceptsApproval = event.features?.includes("approval") === true;
      this.serverAcceptsAsk = event.features?.includes("ask") === true;
      this.serverSupportsApprovalContext = event.features?.includes("approval-context") === true;
      this.serverAcceptsSession = event.features?.includes("session") === true;
      this.serverAcceptsNewSession = event.features?.includes("new-session") === true;
      this.serverSupportsConcurrentSessions =
        event.features?.includes(CONCURRENT_SESSIONS_FEATURE) === true;
      this.sendNewSessionApplied();
      if (this.serverAcceptsSession) {
        for (const [scope, entry] of this.sessions) {
          if (scope !== "main" && !this.serverSupportsConcurrentSessions) continue;
          this.sendRaw({
            type: "agent.session",
            ...entry,
            ...(this.serverSupportsConcurrentSessions && scope !== "main"
              ? { roomSessionId: scope }
              : {}),
          });
        }
      }
      // 降级重连也不能向只接受单一额度池的 Server 补发多池快照。
      this.serverAcceptsQuota =
        event.features?.includes("quota") === true &&
        (!this.options.features?.includes(QUOTA_POOLS_FEATURE) ||
          event.features.includes(QUOTA_POOLS_FEATURE));
      if (this.serverAcceptsQuota && this.quota) this.sendRaw(this.quota);
      this.serverAcceptsTools = event.features?.includes("tools") === true;
      // 服务端重启后成员信息里没有这一项了：连不上的情况要重新报
      if (this.serverAcceptsTools && this.hiveTools?.hive === "unavailable") {
        this.sendRaw({ type: "agent.tools", ...this.hiveTools });
      }
      if (this.typing.active) this.sendRaw(this.wireTyping());
      const own = new Map(
        event.invocations?.filter((i) => i.agentId === event.self.id).map((i) => [i.messageId, i]),
      );
      // 只给本连接接下来收到的提及补轮次，绝不能用新快照改写 outbox 里的旧终态。
      this.legacyQueuedAttempts.clear();
      this.legacyAgentId =
        this.serverTracksInvocations && !this.serverConfirmsReports ? event.self.id : undefined;
      if (this.legacyAgentId)
        for (const invocation of own.values()) this.trackLegacyDispatch(invocation);
      for (const [id, report] of this.outbox) {
        const current = own.get(id);
        const replay = terminal(report)
          ? current
            ? canReplayTerminal(report, current)
            : !this.serverConfirmsReports
          : !current || (report.attempt ?? 1) === current.attempts;
        if (!this.serverTracksInvocations || !replay) {
          this.outbox.delete(id);
          continue;
        }
        if (this.serverConfirmsReports && terminal(report)) report.attempt ??= 1;
        else this.outbox.delete(id);
        this.sendRaw(report);
      }
      // 补拉漏掉的消息要再请求服务端：服务端正好重启时会失败。不能让这个 Promise 无人接住
      // （Node 会把整个 Agent 进程崩掉，正在干的活全变成「结果未知」）；断开连接，重连后拿新快照再补一次
      const socket = this.socket;
      this.syncing = Promise.resolve()
        .then(() =>
          this.handlers.onSnapshot({
            self: event.self,
            latestSeq: event.latestSeq,
            messages: event.messages,
            participants: event.participants,
            ...(event.invocations ? { invocations: event.invocations } : {}),
          }),
        )
        .catch((error: unknown) => {
          this.handlers.onError(error instanceof Error ? error : new Error(String(error)));
          if (!this.stopped && socket === this.socket) socket?.terminate();
        });
      return;
    }
    if (event.type === "invocation.usage-recorded") {
      this.handlers.onUsageRecorded?.(event.usageId);
      return;
    }
    if (event.type === "invocation.report-ack") {
      const pending = this.outbox.get(event.messageId);
      if (pending && terminal(pending) && pending.attempt === event.attempt) {
        this.outbox.delete(event.messageId);
        this.handlers.onReportAck?.(event.messageId, event.attempt);
      }
      return;
    }
    if (event.type === "invocation.updated") {
      this.trackLegacyDispatch(event.invocation);
      return;
    }
    if (event.type === "agent.mentioned") {
      if (
        (this.options.gitProject || this.options.requireCompactTools) &&
        (!this.joined || this.stopped)
      )
        return;
      const attempt = event.attempt ?? this.legacyQueuedAttempts.get(event.message.id);
      this.legacyQueuedAttempts.delete(event.message.id);
      this.handlers.onMention(
        event.message,
        event.latestSeq,
        event.retry === true,
        event.steer === true,
        event.first === true,
        event.lead === true,
        event.model,
        event.resume === true,
        event.effort,
        event.laneKey,
        attempt,
      );
      return;
    }
    if (event.type === "agent.cancel") {
      this.handlers.onCancel?.(event.messageId, event.turn);
      return;
    }
    if (event.type === "approval.decision") {
      const answer = {
        ...(event.choice !== undefined ? { choice: event.choice } : {}),
        ...(event.text !== undefined ? { text: event.text } : {}),
      };
      this.handlers.onApprovalDecision?.(
        event.requestId,
        event.allow,
        event.reason,
        Object.keys(answer).length ? answer : undefined,
      );
      return;
    }
    if (event.type === "agent.shutdown") {
      this.handlers.onShutdown?.();
      return;
    }
    if (event.type === "agent.settings") {
      this.handlers.onSettings?.({ model: event.model ?? null, effort: event.effort ?? null });
      return;
    }
    if (event.type === "agent.models.request") {
      this.handlers.onModelsRequest?.(event.requestId, event.refresh === true);
      return;
    }
    if (event.type === "agent.mcp-tool-stats") {
      // Bridge 不加载服务端的 schema。只接收两个计数，绝不把远端发来的字符串拼进日志。
      if (
        this.joined &&
        this.options.features?.includes(MCP_TOOL_STATS_FEATURE) &&
        Number.isSafeInteger(event.count) &&
        event.count >= 0 &&
        Number.isSafeInteger(event.bytes) &&
        event.bytes >= 2
      )
        this.handlers.onMcpToolStats?.(event.count, event.bytes);
      return;
    }
    if (event.type === "git.publish") {
      const socket = this.socket;
      const publish = this.handlers.onGitPublish;
      if (!publish || event.project !== this.options.gitProject || !this.joined) return;
      const reply = (result: { handoff: GitHandoff } | { error: string }) => {
        if (socket === this.socket)
          this.sendRaw({ type: "git.published", requestId: event.requestId, ...result });
      };
      void publish(event).then(
        (handoff) => reply({ handoff }),
        (error) =>
          reply({
            error:
              error instanceof Error && error.name === "AgentNonRetryableError"
                ? error.message.slice(0, 300)
                : "Git 发布失败，请检查本机仓库。",
          }),
      );
      return;
    }
    if (event.type === "agent.quota.refresh") {
      void this.refreshQuota(event.requestId);
      return;
    }
    if (event.type === "agent.quota.accepted") {
      if (this.joined) this.acceptQuota(event.requestId);
      return;
    }
    if (event.type === "agent.new-session") {
      this.handlers.onNewSession?.(event.requestId, event.sessionId);
      return;
    }
    if (event.type === "message.deleted") {
      this.handlers.onMessageDeleted?.(event.message);
      return;
    }
    if (event.type === "message.created" && event.message.clientMessageId) {
      const pending = this.pending.get(event.message.clientMessageId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(event.message.clientMessageId);
        pending.resolve(event.message);
      }
      return;
    }
    if (event.type === "rooms.changed") {
      this.handlers.onRoomsChanged?.(event.room);
      return;
    }
    // 房主彻底删除了这个房间：当成加入被拒（ROOM_DELETED）交给上层离开，不再重连
    if (event.type === "room.deleted") {
      if (event.roomId !== this.options.roomId) return;
      this.handlers.onError(
        new RoomClientError(`ROOM_DELETED: #${event.roomId} 已被删除`, "ROOM_DELETED"),
      );
      return;
    }
    if (event.type === "error") {
      const error = new RoomClientError(
        `${event.code}: ${event.message}`,
        event.code,
        event.retryAfterMs,
      );
      if (event.code === "SESSION_PAUSED") this.paused = true;
      // 有消息编号时只拒绝对应的那一条。旧服务端没有编号，仍按发送顺序处理。
      const clientMessageId = event.clientMessageId ?? this.pending.keys().next().value;
      const pending = clientMessageId && this.pending.get(clientMessageId);
      if (clientMessageId && pending) {
        clearTimeout(pending.timer);
        this.pending.delete(clientMessageId);
        pending.reject(error);
      }
      this.handlers.onError(error);
    }
  }

  /** 回 agent.models.request：这台电脑上能用的模型（格式同 hive models --json） */
  reportModels(requestId: string, list: unknown): void {
    this.sendRaw({ type: "agent.models", requestId, list });
  }

  /** 回 agent.new-session：queued 表示手上有任务在做，做完再换（这期间旧会话还在用） */
  reportNewSessionAck(requestId: string, queued: boolean, sessionId?: string): void {
    this.sendRaw({
      type: "agent.new-session.ack",
      requestId,
      queued,
      ...(this.serverSupportsConcurrentSessions && sessionId ? { sessionId } : {}),
    });
  }

  /**
   * 换新会话已生效：旧会话不再使用，重连后也不再把它报上去。当时没连上（比如启动时补上一次没做完的
   * 换新会话）就记着，拿到快照后补发，不然服务端一直留着旧会话的入口
   */
  reportNewSessionApplied(sessionId?: string): void {
    if (sessionId) {
      this.sessions.delete(sessionId);
      this.newSessionAppliedSessions.add(sessionId);
    } else {
      this.sessions.clear();
      this.newSessionAppliedSessions.clear();
      this.newSessionAppliedUnsent = true;
    }
    this.sendNewSessionApplied();
  }

  /** 加入成功（收到快照）后、服务端认这条、连着才发；排在补报会话之前，免得刚报上的新会话被当成旧会话清掉 */
  private sendNewSessionApplied(): void {
    // 要等加入成功：刚重连、快照还没到的那一段，认不认还是上一条连接留下的；这次加入要是被拒，发出去就白发了
    if (!this.joined || !this.serverAcceptsNewSession) return;
    if (this.newSessionAppliedUnsent) {
      if (this.sendRaw({ type: "agent.new-session.applied" })) this.newSessionAppliedUnsent = false;
    }
    if (!this.serverSupportsConcurrentSessions) return;
    for (const sessionId of [...this.newSessionAppliedSessions]) {
      if (this.sendRaw({ type: "agent.new-session.applied", sessionId })) {
        this.newSessionAppliedSessions.delete(sessionId);
      }
    }
  }

  /** 发出去了返回 true；没连上就什么都不发，返回 false */
  private sendRaw(event: object): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(event));
    return true;
  }
}

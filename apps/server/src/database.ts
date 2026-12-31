import {
  type AgentRoomScope,
  type RoomSession,
  agentRoomScopeSchema,
  agentJoinsRoom,
  withAgentRoom,
  agentAvatarSchema,
  type AgentAvatar,
  agentQuotaSchema,
  type QuotaWindow,
  agentUsageSchema,
  claudeCacheTtlSchema,
  claudeCompactWindowSchema,
  type ClaudeCacheTtl,
  type ClaudeCompactWindow,
  failureKindSchema,
  runtimeObservationSchema,
  type FailureKind,
  type AgentLastModel,
  type AgentUsage,
  type RuntimeObservation,
  type UsageRecord,
  type UsageSummary,
  type UsageTotals,
  serverText,
  isTaskDirectoryEntry,
  serverTextSchema,
  renderServerText,
  zhText,
  type ServerText,
  type WireServerText,
  type RoomClearOptions,
  type RoomDeletionCounts,
  roomRetentionSchema,
  type RoomRetention,
  RETENTION_GRACE_DAYS,
  localAgentProviderSchema,
  type RemovedLocalAgent,
  type Todo,
  type TodoInput,
  type TodoUpdate,
  gitHandoffSchema,
  todoHandoffSchema,
  mailNoticeSchema,
  messageQuoteSchema,
} from "@superhive/protocol";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import { userFs } from "./user-fs.js";
import {
  LIMITS,
  sortParticipantsByLastSeen,
  parseMentions,
  stripUnsafeCharacters,
  messageViaSchema,
  groupChatterOf,
  mentionsEveryone,
  questionAnswerSchema,
  approvalRefSchema,
  questionSpecSchema,
  questionWithdrawalSchema,
  attachmentSchema,
  type ChatMessage,
  type QuestionAnswer,
  type QuestionWithdrawal,
  type QuestionSpec,
  type ApprovalRef,
  type Invocation,
  type InvocationBlockReason,
  type InvocationStatus,
  type LocalAgentAccess,
  type CreateLocalAgentRequest,
  type LocalAgentProvider,
  type Participant,
  type AgentProvider,
  type ParticipantStatus,
  type ParticipantType,
  type RoomSummary,
  type Schedule,
  type ScheduleStatus,
  type WhiteboardEntry,
  type WhiteboardSlot,
} from "@superhive/protocol";

type ParticipantRow = {
  id: string;
  room_id: string;
  username: string;
  type: ParticipantType;
  status: ParticipantStatus;
  persona: string | null;
  /** 房主在网页上、或 Agent 用 hive_identity_set 设的身份；有就替代接入时报的 persona，重连不覆盖 */
  identity: string | null;
  identity_by: string | null;
  identity_at: string | null;
  provider: string | null;
  joined_at: string;
  last_seen_at: string;
  /** 最近活跃（发消息、开始干活）；迁移前的老库补数前可能是 NULL */
  last_active_at: string | null;
  room_blocked?: number;
  room_since_seq?: number;
  managed_revision?: string | null;
  hidden: number;
};

type MessageRow = {
  session_id?: string | null;
  id: string;
  room_id: string;
  seq: number;
  sender_id: string;
  sender_name: string;
  sender_type: ParticipantType;
  content: string;
  mentions: string;
  reply_to_message_id: string | null;
  trace_id: string;
  parent_message_id: string | null;
  hop_count: number;
  client_message_id: string | null;
  created_at: string;
  deleted_at: string | null;
  kind: string | null;
  meta: string | null;
};

type LocalAgentRow = {
  id: string;
  provider: LocalAgentProvider;
  name: string;
  access: LocalAgentAccess;
  cwd: string | null;
  model: string | null;
  autostart: number;
  created_at: string;
  pid?: number | null;
  pid_started_at?: string | null;
  mcp_disabled?: string | null;
  effort?: string | null;
  compact_window?: string | null;
  cache_ttl?: string | null;
  hive_tools?: "compact" | "full" | null;
  profile_id?: string | null;
  launched_profile?: string | null;
  renamed_from?: string | null;
  avatar?: string | null;
};

export type StoredParticipantQuota = {
  roomId: string;
  provider?: string;
  quota: QuotaWindow[];
  requestId?: string;
};

export type LocalAgentConfig = {
  hiveTools?: "full" | "compact";
  profileId?: string;
  /** 实际运行的进程所用版本，用于 Server 交接后继续等待空闲切换。 */
  launchedProfile?: string;
  id: string;
  provider: LocalAgentProvider;
  name: string;
  access: LocalAgentAccess;
  cwd: string | null;
  model: string | null;
  autostart: boolean;
  createdAt: string;
  /** 上一个 Server 留下、可能仍在运行的进程：Server 交接重启后据此接管，而不是另起一个 */
  pid?: number | null;
  pidStartedAt?: string | null;
  /** 网页上关掉的本机 MCP 名称 */
  mcpDisabled?: string[];
  /** 思考强度；null 表示不传参数，沿用 CLI 自己的配置 */
  effort?: string | null;
  /** Claude 自动压缩阈值；null 表示没设过（按默认 20 万），"auto" 表示交给 Claude Code 自己定 */
  compactWindow?: ClaudeCompactWindow | null;
  /** Claude 缓存时长；null 表示不传，由 Claude Code 自动选 */
  cacheTtl?: ClaudeCacheTtl | null;
  /**
   * 改名后还没用新名字启动过：之前用过的名字（新的在前）。下一次启动时交给 Agent，
   * 让它把旧名字下的会话状态迁过来，启动后清空
   */
  renamedFrom?: string[];
  /** 设置里选的头像；null 表示「自动」 */
  avatar?: AgentAvatar | null;
};

/** 改名的结果：迁到新名字的各房间成员（已是新名字），以及主 Agent 跟着改了的房间 */
export type LocalAgentRename = {
  previous: string;
  name: string;
  participants: Participant[];
  leadRooms: string[];
};

/** 库里存的是文本："auto" 或 token 数；认不出的当没设过 */
function parseCompactWindow(value: string | null | undefined): ClaudeCompactWindow | null {
  if (!value) return null;
  const parsed = claudeCompactWindowSchema.safeParse(value === "auto" ? value : Number(value));
  return parsed.success ? parsed.data : null;
}

function parseCacheTtl(value: string | null | undefined): ClaudeCacheTtl | null {
  const parsed = claudeCacheTtlSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** 库里认不出的头像（比如降级到旧版本后）当作「自动」 */
function parseAvatar(value: string | null | undefined): AgentAvatar | null {
  const parsed = agentAvatarSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseNameList(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapLocalAgent(row: LocalAgentRow): LocalAgentConfig {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    access: row.access,
    cwd: row.cwd,
    model: row.model,
    autostart: row.autostart === 1,
    createdAt: row.created_at,
    pid: row.pid ?? null,
    pidStartedAt: row.pid_started_at ?? null,
    ...(row.hive_tools ? { hiveTools: row.hive_tools } : {}),
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.launched_profile ? { launchedProfile: row.launched_profile } : {}),
    mcpDisabled: parseNameList(row.mcp_disabled),
    effort: row.effort ?? null,
    compactWindow: parseCompactWindow(row.compact_window),
    cacheTtl: parseCacheTtl(row.cache_ttl),
    renamedFrom: parseNameList(row.renamed_from),
    avatar: parseAvatar(row.avatar),
  };
}

type RoomRow = {
  id: string;
  name: string;
  created_at: string;
  created_by: string | null;
  archived_at: string | null;
  workspace: string | null;
  lead_agent: string | null;
  lead_mode: string | null;
  online_count: number;
  latest_seq: number;
  unread_seq: number;
  last_activity_at: string | null;
};

type InvocationRow = {
  session_id?: string | null;
  id: string;
  room_id: string;
  message_id: string;
  agent_id: string;
  agent_name: string;
  requester_id: string;
  requester_name: string;
  requester_type: ParticipantType;
  status: InvocationStatus;
  block_reason: InvocationBlockReason | null;
  detail: string | null;
  detail_text: string | null;
  failure?: string | null;
  progress: string | null;
  progress_text: string | null;
  runtime: string | null;
  usage: string | null;
  reply_message_id: string | null;
  parent_invocation_id: string | null;
  continuation: InvocationContinuation | null;
  git_handoff?: string | null;
  git_head?: string | null;
  lane_key?: string | null;
  dispatched_as_lead?: number | null;
  question_message_id?: string | null;
  question_seq?: number | null;
  on_behalf_of_id?: string | null;
  on_behalf_of_name?: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  received_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  resolution_kind: "dismissed" | "superseded" | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  resolution_note_text: string | null;
};

type WhiteboardRow = {
  id: string;
  room_id: string;
  key: string;
  slot: WhiteboardSlot;
  summary: string;
  repo: string | null;
  branch: string | null;
  claim_repo: string | null;
  claim_branch: string | null;
  commit_ref: string | null;
  unblocks: string;
  author_id: string;
  author_name: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  message_id: string | null;
  message_seq: number | null;
  merged_at: string | null;
  merged_commit: string | null;
};

type ScheduleRow = {
  id: string;
  room_id: string;
  agent_id: string;
  agent_name: string;
  requester_id: string;
  requester_name: string;
  origin_message_id: string;
  origin_seq: number;
  client_id: string;
  task: string;
  run_at: string;
  time_zone: string;
  every_minutes: number | null;
  until_at: string | null;
  series_id: string | null;
  occurrence: number | null;
  status: ScheduleStatus;
  detail: string | null;
  detail_text: string | null;
  trigger_message_id: string | null;
  invocation_id: string | null;
  fired_at: string | null;
  reported_at: string | null;
  cancelled_by: string | null;
  created_at: string;
  updated_at: string;
};

export type SchedulePatch = {
  status?: ScheduleStatus;
  /** 恢复暂停的周期任务时往后排到下一个间隔点 */
  runAt?: string;
  detail?: DetailInput;
  triggerMessageId?: string | null;
  invocationId?: string | null;
  firedAt?: string | null;
  reportedAt?: string | null;
  cancelledBy?: string | null;
};

export type InvocationContinuation = NonNullable<Invocation["continuation"]>;

/** 没落定的调用只取判断占用要用的几列，见 listOpenInvocationRefs */
export type OpenInvocationRef = Pick<Invocation, "id" | "roomId" | "agentName" | "status">;

/** 子任务进入这些状态即可把结果回执给委派方；blocked 还可能被人放行，不算结束 */
export const CONTINUATION_READY_STATUSES: readonly InvocationStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "timed_out",
];

export type InvocationPatch = {
  gitHead?: string | null;
  continuation?: "pending";
  status?: InvocationStatus;
  blockReason?: InvocationBlockReason | null;
  detail?: DetailInput;
  /** 失败原因：属于 detail，改 detail 时一起写入（省略即清掉） */
  failure?: FailureKind | null | undefined;
  progress?: DetailInput;
  runtime?: RuntimeObservation | null;
  replyMessageId?: string | null;
  /** 等人回答时那条提问（见 Invocation.questionMessageId），与 questionSeq 一起写 */
  questionMessageId?: string | null;
  questionSeq?: number | null;
  attempts?: number;
  receivedAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
};

export type WhiteboardInput = {
  key: string;
  slot: WhiteboardSlot;
  summary: string;
  repo?: string | undefined;
  branch?: string | undefined;
  claim?: { repo: string; branch: string } | undefined;
  commit?: string | undefined;
  unblocks?: string[] | undefined;
  /** 登记时 Agent 正在处理的消息；不给就沿用上次的 */
  source?: { id: string; seq: number } | undefined;
};

export const TERMINAL_INVOCATION_STATUSES: readonly InvocationStatus[] = [
  "completed",
  "failed",
  "blocked",
  "cancelled",
];

export class HiveError extends Error {
  /** 给人看的结构化文案（见 protocol 的 server-text.ts）；message 是它的中文 */
  readonly text: ServerText | undefined;
  constructor(
    public readonly code: string,
    message: string | ServerText,
    public readonly retryAfterMs?: number,
  ) {
    super(typeof message === "string" ? message : zhText(message));
    this.name = "HiveError";
    this.text = typeof message === "string" ? undefined : message;
  }
}

/** 状态说明：结构化文案同时写中文兼容字段与 *_text；只给字符串时清掉旧的结构化文案 */
export type DetailInput = string | ServerText | WireServerText | null;

function detailColumns(detail: DetailInput, limit = 500): [string | null, string | null] {
  if (detail === null) return [null, null];
  if (typeof detail === "string") return [detail, null];
  return [(renderServerText(detail, "zh-CN") ?? "").slice(0, limit), JSON.stringify(detail)];
}

function parseText(raw: string | null | undefined): WireServerText | undefined {
  if (!raw) return undefined;
  try {
    const parsed = serverTextSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** 搜索消息的条件：关键词、房间、发送人至少给一样；beforeSeq 往前翻页 */
export type MessageSearch = {
  query?: string;
  roomId?: string;
  /** 限定在单个房间的某个会话里查（"main" 为主对话，其余为子会话 ID）；仅与 roomId 同用 */
  sessionId?: string;
  /** 只在这几个房间里查（访客能进的房间） */
  roomIds?: string[];
  /** 发送人名字，不分大小写 */
  sender?: string;
  /** 只要 seq 比它小的（上一页最后一条的 seq） */
  beforeSeq?: number;
  limit?: number;
};

export type CreateMessageInput = {
  sessionId?: string;
  content: string;
  clientMessageId: string;
  /** 服务端暂存调研问题时预留的 ID，发卡前也能据此收回 */
  reservedQuestionId?: string;
  /** 任务结束时由服务端补发的提问：满了每分钟条数也要发，否则任务落不下来、提问也丢了 */
  skipRateLimit?: boolean;
  replyToMessageId?: string;
  parentMessageId?: string;
  /** 只由服务端设置（开启新话题、清空房间、委派与回执），客户端的普通消息没有 kind */
  kind?: NonNullable<ChatMessage["kind"]>;
  /** 带选项的提问的题目定义 */
  question?: QuestionSpec;
  /** 提问所属的执行轮次。只存入服务端元数据，不随消息下发 */
  questionAttempt?: number;
  /** 权限申请（kind=question 时） */
  approval?: ApprovalRef;
  /** 点选提交的答案（由服务端校验后生成） */
  answer?: QuestionAnswer;
  /** 经外部 IM 发来的消息（由服务端的 IM 连接设置） */
  via?: NonNullable<ChatMessage["via"]>;
  /** 已校验过的待发附件；有附件时正文可以为空 */
  attachments?: NonNullable<ChatMessage["attachments"]>;
  /** 服务端代发的系统消息的结构化正文（网页按语言渲染；content 是中文给 Agent 读） */
  text?: ServerText;
  gitHandoff?: NonNullable<ChatMessage["gitHandoff"]>;
  todoHandoff?: NonNullable<ChatMessage["todoHandoff"]>;
  /** kind=mail 的结构化内容（网页画邮件卡片） */
  mail?: NonNullable<ChatMessage["mail"]>;
  /** 引用回复的原消息；不在同一房间或已撤回时当作没引用 */
  quotedMessageId?: string;
  /** 与写消息在同一事务里执行（把附件绑定到这条消息）；抛错则整条消息不写入 */
  onInsert?: (messageId: string) => void;
};

/** 尚未公开的调研问题。只跟随本次执行，不进入 Invocation 或房间快照。 */
export type DeferredQuestion = {
  id: string;
  clientMessageId: string;
  question: string;
  spec?: QuestionSpec;
};
// 每轮至多一张待发卡。已收回的各张卡只保留 ID 和幂等键，直到这一轮结束。
type WithdrawnDraft = Pick<DeferredQuestion, "id" | "clientMessageId"> & { withdrawn: true };
type QuestionDraft = (DeferredQuestion | WithdrawnDraft) & { retryKeys?: string[] };
type QuestionState = { drafts: QuestionDraft[]; stopped?: true };

function hasDraftKey(item: QuestionDraft, key: string) {
  return item.clientMessageId === key || item.retryKeys?.includes(key);
}

function readQuestionState(value: string | null): QuestionState {
  if (!value) return { drafts: [] };
  const state = JSON.parse(value) as QuestionState | QuestionDraft | QuestionDraft[];
  // 兼容升级前正在执行的调用，原先只存了单张卡或卡片列表。
  if (Array.isArray(state)) return { drafts: state };
  return "drafts" in state ? state : { drafts: [state] };
}

function retiredDraft(item: QuestionDraft): QuestionDraft {
  return {
    id: item.id,
    clientMessageId: item.clientMessageId,
    ...(item.retryKeys ? { retryKeys: item.retryKeys } : {}),
    withdrawn: true,
  };
}

/**
 * hive_room_post 替房主转到别的房间的派活：转发时那边的调用源头是 Agent，靠这条记录在那个房间也算房主本人发起。
 * 只记在服务端，不进协议。owner 是目标房间里的同一个人（每个房间各有成员 ID），source 是转出的房间、触发消息、调用
 */
export type RoomRelay = {
  messageId: string;
  roomId: string;
  ownerId: string;
  ownerName: string;
  sourceRoomId: string;
  sourceMessageId: string;
  sourceInvocationId: string;
  sourceOwnerId: string;
  createdAt: string;
};

export type CreateMessageResult = {
  message: ChatMessage;
  created: boolean;
  participant?: Participant;
};

function mapParticipant(row: ParticipantRow): Participant {
  return {
    id: row.id,
    roomId: row.room_id,
    username: row.username,
    type: row.type,
    status: row.status,
    ...(row.identity ? { persona: row.identity } : row.persona ? { persona: row.persona } : {}),
    ...(row.identity && row.identity_by && row.identity_at
      ? { personaEdited: { by: row.identity_by, at: row.identity_at } }
      : {}),
    ...(row.provider ? { provider: row.provider } : {}),
    joinedAt: row.joined_at,
    lastSeenAt: row.last_seen_at,
    lastActiveAt: row.last_active_at ?? row.joined_at,
    ...(row.hidden || row.room_blocked ? { hidden: true } : {}),
    ...(row.room_since_seq ? { roomSinceSeq: row.room_since_seq } : {}),
    ...(row.room_blocked ? { roomBlocked: true } : {}),
    ...(row.managed_revision ? { managedRevision: row.managed_revision } : {}),
  };
}

function mapMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    seq: row.seq,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderType: row.sender_type,
    content: row.content,
    mentions: JSON.parse(row.mentions) as string[],
    ...(row.reply_to_message_id ? { replyToMessageId: row.reply_to_message_id } : {}),
    traceId: row.trace_id,
    ...(row.parent_message_id ? { parentMessageId: row.parent_message_id } : {}),
    hopCount: row.hop_count,
    ...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
    createdAt: row.created_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    ...(row.kind === "topic" ||
    row.kind === "delegation" ||
    row.kind === "receipt" ||
    row.kind === "question" ||
    row.kind === "schedule" ||
    row.kind === "progress" ||
    row.kind === "notice" ||
    row.kind === "mail"
      ? { kind: row.kind as NonNullable<ChatMessage["kind"]> }
      : {}),
    ...(row.deleted_at ? {} : parseMessageMeta(row.meta)),
  };
}

/** 损坏或不认识的元数据只当作没有：消息正文仍是唯一的语义来源 */
function parseMessageMeta(
  raw: string | null,
): Pick<
  ChatMessage,
  | "question"
  | "answer"
  | "approval"
  | "via"
  | "attachments"
  | "attachmentsCleared"
  | "text"
  | "gitHandoff"
  | "todoHandoff"
  | "quote"
  | "mail"
  | "withdrawn"
> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as {
      question?: unknown;
      answer?: unknown;
      approval?: unknown;
      via?: unknown;
      attachments?: unknown;
      attachmentsCleared?: unknown;
      text?: unknown;
      gitHandoff?: unknown;
      todoHandoff?: unknown;
      quote?: unknown;
      mail?: unknown;
      withdrawn?: unknown;
    };
    const text = serverTextSchema.safeParse(value.text);
    const gitHandoff = gitHandoffSchema.safeParse(value.gitHandoff);
    const todoHandoff = todoHandoffSchema.safeParse(value.todoHandoff);
    const quote = messageQuoteSchema.safeParse(value.quote);
    const mail = mailNoticeSchema.safeParse(value.mail);
    const question = questionSpecSchema.safeParse(value.question);
    const answer = questionAnswerSchema.safeParse(value.answer);
    const approval = approvalRefSchema.safeParse(value.approval);
    const withdrawn = questionWithdrawalSchema.safeParse(value.withdrawn);
    const via = messageViaSchema.safeParse(value.via);
    const attachments = attachmentSchema.array().min(1).safeParse(value.attachments);
    return {
      ...(question.success ? { question: question.data } : {}),
      ...(answer.success ? { answer: answer.data } : {}),
      ...(approval.success ? { approval: approval.data } : {}),
      ...(withdrawn.success ? { withdrawn: withdrawn.data } : {}),
      ...(via.success ? { via: via.data } : {}),
      ...(attachments.success ? { attachments: attachments.data } : {}),
      ...(value.attachmentsCleared === true ? { attachmentsCleared: true } : {}),
      ...(text.success ? { text: text.data } : {}),
      ...(gitHandoff.success ? { gitHandoff: gitHandoff.data } : {}),
      ...(todoHandoff.success ? { todoHandoff: todoHandoff.data } : {}),
      ...(quote.success ? { quote: quote.data } : {}),
      ...(mail.success ? { mail: mail.data } : {}),
    };
  } catch {
    return {};
  }
}

function parseUsage(value: string | null | undefined): AgentUsage | undefined {
  try {
    const parsed = agentUsageSchema.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function emptyTotals(): UsageTotals {
  return {
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    turns: 0,
    requests: 0,
    reportedCostUsd: 0,
    largeCacheWrites: 0,
  };
}

function addUsage(totals: UsageTotals, usage: AgentUsage, alertTokens: number): void {
  totals.inputTokens += usage.inputTokens;
  totals.cacheWriteTokens += usage.cacheWriteTokens;
  totals.cacheReadTokens += usage.cacheReadTokens;
  totals.outputTokens += usage.outputTokens;
  totals.turns += 1;
  totals.requests += usage.requests;
  totals.reportedCostUsd += usage.reportedCostUsd ?? 0;
  if (usage.peakCacheWriteTokens >= alertTokens) totals.largeCacheWrites += 1;
}

/** 服务端本地时区的日期，用作按天汇总的键 */
function localDay(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function mapInvocation(row: InvocationRow): Invocation {
  let runtime: RuntimeObservation | undefined;
  try {
    const parsed = runtimeObservationSchema.safeParse(JSON.parse(row.runtime ?? "null"));
    if (parsed.success) runtime = parsed.data;
  } catch {
    /* A corrupt optional diagnostic field must not hide the invocation. */
  }
  const usage = parseUsage(row.usage);
  return {
    ...(runtime ? { runtime } : {}),
    ...(usage ? { usage } : {}),
    id: row.id,
    roomId: row.room_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    messageId: row.message_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    requesterType: row.requester_type,
    ...(row.on_behalf_of_id && row.on_behalf_of_name
      ? { onBehalfOf: { id: row.on_behalf_of_id, name: row.on_behalf_of_name } }
      : {}),
    ...(row.parent_invocation_id ? { parentInvocationId: row.parent_invocation_id } : {}),
    ...(row.continuation ? { continuation: row.continuation } : {}),
    ...(row.git_handoff ? { gitHandoff: gitHandoffSchema.parse(JSON.parse(row.git_handoff)) } : {}),
    ...(row.git_head ? { gitHead: row.git_head } : {}),
    ...(row.lane_key ? { laneKey: row.lane_key } : {}),
    ...(row.dispatched_as_lead != null ? { lead: row.dispatched_as_lead === 1 } : {}),
    status: row.status,
    ...(row.block_reason ? { blockReason: row.block_reason } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    ...(row.detail && parseText(row.detail_text)
      ? { detailText: parseText(row.detail_text)! }
      : {}),
    ...(row.detail && failureKindSchema.safeParse(row.failure).success
      ? { failure: failureKindSchema.parse(row.failure) }
      : {}),
    ...(row.progress ? { progress: row.progress } : {}),
    ...(row.progress && parseText(row.progress_text)
      ? { progressText: parseText(row.progress_text)! }
      : {}),
    ...(row.reply_message_id ? { replyMessageId: row.reply_message_id } : {}),
    ...(row.question_message_id && row.question_seq
      ? { questionMessageId: row.question_message_id, questionSeq: row.question_seq }
      : {}),
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.received_at ? { receivedAt: row.received_at } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    ...(row.resolution_kind && row.resolved_at
      ? {
          resolution: {
            kind: row.resolution_kind,
            at: row.resolved_at,
            ...(row.resolved_by ? { by: row.resolved_by } : {}),
            ...(row.resolution_note ? { note: row.resolution_note } : {}),
            ...(row.resolution_note && parseText(row.resolution_note_text)
              ? { noteText: parseText(row.resolution_note_text)! }
              : {}),
          },
        }
      : {}),
  };
}

function mapSchedule(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    roomId: row.room_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    originMessageId: row.origin_message_id,
    originSeq: row.origin_seq,
    task: row.task,
    runAt: row.run_at,
    timeZone: row.time_zone,
    ...(row.every_minutes ? { everyMinutes: row.every_minutes } : {}),
    ...(row.until_at ? { until: row.until_at } : {}),
    ...(row.series_id ? { seriesId: row.series_id } : {}),
    ...(row.occurrence ? { occurrence: row.occurrence } : {}),
    status: row.status,
    ...(row.detail ? { detail: row.detail } : {}),
    ...(row.detail && parseText(row.detail_text)
      ? { detailText: parseText(row.detail_text)! }
      : {}),
    ...(row.trigger_message_id ? { triggerMessageId: row.trigger_message_id } : {}),
    ...(row.invocation_id ? { invocationId: row.invocation_id } : {}),
    ...(row.fired_at ? { firedAt: row.fired_at } : {}),
    ...(row.cancelled_by ? { cancelledBy: row.cancelled_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWhiteboard(row: WhiteboardRow): WhiteboardEntry {
  return {
    id: row.id,
    roomId: row.room_id,
    key: row.key,
    ...(isTaskDirectoryEntry(row) ? { kind: "task_directory" as const } : {}),
    slot: row.slot,
    summary: row.summary,
    ...(row.repo ? { repo: row.repo } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.claim_repo && row.claim_branch
      ? { claim: { repo: row.claim_repo, branch: row.claim_branch } }
      : {}),
    ...(row.commit_ref ? { commit: row.commit_ref } : {}),
    unblocks: JSON.parse(row.unblocks) as string[],
    authorId: row.author_id,
    authorName: row.author_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    ...(row.message_id && row.message_seq
      ? { messageId: row.message_id, messageSeq: row.message_seq }
      : {}),
    ...(row.merged_at ? { mergedAt: row.merged_at } : {}),
  };
}

function mapRoom(row: RoomRow): RoomSummary {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    ...(row.workspace ? { workspace: row.workspace } : {}),
    ...(row.lead_agent ? { leadAgent: row.lead_agent } : {}),
    ...(row.lead_mode === "auto" || row.lead_mode === "manual" ? { leadMode: row.lead_mode } : {}),
    onlineCount: row.online_count,
    latestSeq: row.latest_seq,
    unreadSeq: row.unread_seq,
    ...(row.last_activity_at ? { lastActivityAt: row.last_activity_at } : {}),
  };
}

/**
 * 哪些消息算「有新消息」：kind=notice 的系统提示（改名、自动设主 Agent、飞书群绑定……）不 @ 任何人，
 * 飞书群里别人的闲聊（via.passive 且 via.chatter，见 protocol 的 isGroupChatter）不是冲着房主和 Agent 的，
 * 房间里照常显示（闲聊折成一行），但不点亮未读、不把房间顶到侧栏前面。和 protocol 的 countsAsUnread 同一口径。
 * 先用 instr 筛掉绝大多数不带标记的消息，侧栏汇总要扫全部消息，不能每条都解析 JSON
 */
function countsAsUnreadSql(alias?: string): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  const meta = column("meta");
  const chatter = `CASE WHEN ${meta} IS NOT NULL AND instr(${meta}, '"chatter":true') > 0 AND json_valid(${meta})
    THEN COALESCE(json_extract(${meta}, '$.via.passive'), 0) AND COALESCE(json_extract(${meta}, '$.via.chatter'), 0)
    ELSE 0 END`;
  return `((${column("kind")} IS NULL OR ${column("kind")} <> 'notice') AND NOT (${chatter}))`;
}
const COUNTS_AS_UNREAD = countsAsUnreadSql();

/**
 * 房间存的保留设置：undefined 是没改过（列是 NULL，按默认值走）；"unrecognized" 是存了但读不懂
 * （新版本加了别的天数或范围、旧版本读同一个数据目录，或者值写坏了），按永久处理，不能当成没改过按默认值删
 */
export type StoredRetention = RoomRetention | "unrecognized" | undefined;

function parseRetention(value: string | null | undefined): StoredRetention {
  if (value === null || value === undefined) return undefined;
  try {
    const parsed = roomRetentionSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : "unrecognized";
  } catch {
    return "unrecognized";
  }
}

/** 启动时自动整理（VACUUM）的上限：再大就可能超过 hive start 等 Server 就绪的 15 秒，留给房主手动点 */
export const STARTUP_COMPACT_MAX_BYTES = 300 * 1024 * 1024;
/** 整理要把整个库写一份新的（还有 -wal）：空余磁盘至少是库的这么多倍才整理 */
export const COMPACT_SPACE_FACTOR = 2.5;
/** 估算整理要多久：按每秒 50 MB 算（真实库 125 MB 约 1.4 秒，慢盘留出余量） */
const COMPACT_BYTES_PER_SECOND = 50 * 1024 * 1024;
const COMPACT_ERROR_KEY = "compact-error";
/** 整理开始前写下、做完删掉：启动时还在，说明上次整理到一半进程被结束了（等太久被关掉、断电） */
const COMPACT_STARTED_KEY = "compact-started";

export type CompactResult = { ms: number; bytesBefore: number; bytesAfter: number };
/** 上次整理失败的时间和原因；interrupted 是整理到一半进程被结束了（没有原因） */
export type CompactError = { at: string; message: string; interrupted?: boolean };

const roomSummarySelect = `
  SELECT r.id, r.name, r.created_at, r.created_by, r.archived_at, r.workspace, r.lead_agent, r.lead_mode,
         COALESCE(p.online_count, 0) AS online_count,
         COALESCE(m.latest_seq, 0) AS latest_seq,
         COALESCE(m.unread_seq, 0) AS unread_seq,
         lm.created_at AS last_activity_at
  FROM rooms r
  LEFT JOIN (
    SELECT room_id, COUNT(*) AS online_count FROM participants
    WHERE status != 'offline' GROUP BY room_id
  ) p ON p.room_id = r.id
  LEFT JOIN (
    SELECT room_id, MAX(seq) AS latest_seq, MAX(CASE WHEN ${COUNTS_AS_UNREAD} THEN seq END) AS unread_seq
    FROM messages GROUP BY room_id
  ) m ON m.room_id = r.id
  LEFT JOIN messages lm ON lm.seq = m.unread_seq
`;

/**
 * 只查一个房间时用：roomSummarySelect 的两个 GROUP BY 子查询会先把所有房间的成员、所有消息聚合一遍
 * （SQLite 不会把 WHERE r.id = ? 推进去），getRoom 几乎每个请求、每次加入房间都要调，消息一多就成了热点。
 * 这里换成按房间走索引的相关子查询，结果列和 roomSummarySelect 一致
 */
const singleRoomSelect = `
  SELECT r.id, r.name, r.created_at, r.created_by, r.archived_at, r.workspace, r.lead_agent, r.lead_mode,
         (SELECT COUNT(*) FROM participants p WHERE p.room_id = r.id AND p.status != 'offline') AS online_count,
         COALESCE((SELECT MAX(seq) FROM messages m WHERE m.room_id = r.id), 0) AS latest_seq,
         COALESCE((SELECT MAX(seq) FROM messages m WHERE m.room_id = r.id AND ${COUNTS_AS_UNREAD}), 0) AS unread_seq,
         (SELECT lm.created_at FROM messages lm WHERE lm.room_id = r.id AND ${countsAsUnreadSql("lm")}
          ORDER BY lm.seq DESC LIMIT 1) AS last_activity_at
  FROM rooms r
`;

export class HiveDatabase {
  private readonly db: Database.Database;

  /** 启动时把老库切到增量回收用了多久（只有第一次）；新库、已经切过的、这次没整理的为 undefined */
  vacuumMigration: CompactResult | undefined;
  /** 整理失败的原因（磁盘满了、别的进程占着库）：记在库里，之后启动不再自动重试，留给房主手动点 */
  vacuumMigrationError: string | undefined;
  /** 老库这次启动没自动整理的原因（库太大、磁盘不够、上次失败过）：房主在「这台电脑」里手动整理 */
  vacuumMigrationSkipped: string | undefined;

  constructor(
    private readonly filename: string,
    private readonly options: {
      /** 启动时自动整理的上限（测试里调小） */
      startupCompactMaxBytes?: number;
      /** 数据库所在磁盘空余多少（测试里换掉）；默认读文件系统 */
      availableDiskBytes?: () => number | undefined;
    } = {},
  ) {
    this.db = new Database(filename);
    // 删掉的数据要能还给磁盘：auto_vacuum=0 时删了文件也不变小。新库建表前直接设成增量回收；
    // 老库要整理一次（VACUUM），在构造函数最后决定这次启动做不做（见 compactOnStartup）
    const fresh = !this.db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    if (fresh && this.db.pragma("auto_vacuum", { simple: true }) === 0)
      this.db.pragma("auto_vacuum = INCREMENTAL");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    // 撤回会清空正文；secure_delete 让被覆盖的旧内容在页内被清零，而不是留在空闲空间里
    this.db.pragma("secure_delete = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_todos (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_todos_room ON room_todos(room_id);

      CREATE TABLE IF NOT EXISTS participants (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        username TEXT NOT NULL,
        username_key TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('human', 'agent')),
        status TEXT NOT NULL CHECK(status IN ('online', 'offline', 'busy')),
        persona TEXT,
        provider TEXT,
        joined_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        UNIQUE(room_id, username_key)
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_type TEXT NOT NULL CHECK(sender_type IN ('human', 'agent')),
        content TEXT NOT NULL,
        mentions TEXT NOT NULL,
        reply_to_message_id TEXT,
        trace_id TEXT NOT NULL,
        parent_message_id TEXT,
        hop_count INTEGER NOT NULL,
        client_message_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(sender_id) REFERENCES participants(id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS messages_sender_client_id
        ON messages(sender_id, client_message_id)
        WHERE client_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS messages_room_seq ON messages(room_id, seq);
      CREATE INDEX IF NOT EXISTS messages_trace ON messages(trace_id, sender_type);
      -- 搜索按发送人筛（不分大小写）：只按人、按人加房间都从索引倒着取一页，不扫全表
      CREATE INDEX IF NOT EXISTS messages_sender_seq ON messages(lower(sender_name), seq);
      CREATE INDEX IF NOT EXISTS messages_room_sender_seq
        ON messages(room_id, lower(sender_name), seq);

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT,
        archived_at TEXT
      );

      CREATE TABLE IF NOT EXISTS managed_worktree_preferences (
        room_id TEXT PRIMARY KEY, auto_cleanup INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS invocations (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        requester_type TEXT NOT NULL CHECK(requester_type IN ('human', 'agent')),
        status TEXT NOT NULL,
        block_reason TEXT,
        detail TEXT,
        progress TEXT,
        reply_message_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        received_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        UNIQUE(message_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS invocations_room ON invocations(room_id, created_at);
      CREATE INDEX IF NOT EXISTS invocations_agent_status ON invocations(agent_id, status);
      CREATE INDEX IF NOT EXISTS invocations_status ON invocations(status);
      CREATE INDEX IF NOT EXISTS invocations_pair
        ON invocations(room_id, requester_id, agent_id, created_at);

      CREATE TABLE IF NOT EXISTS whiteboard_entries (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        key TEXT NOT NULL,
        slot TEXT NOT NULL CHECK(slot IN ('ready', 'in_progress', 'blocked', 'milestone')),
        summary TEXT NOT NULL,
        repo TEXT,
        branch TEXT,
        commit_ref TEXT,
        unblocks TEXT NOT NULL DEFAULT '[]',
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(room_id, key)
      );

      -- 用量账本：每个 Agent 回合一行（同一调用重试会有多行）。清空房间不删除，费用统计不会因开新话题而丢失
      CREATE TABLE IF NOT EXISTS agent_usage (
        turn_key TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        model TEXT,
        usage TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_usage_room ON agent_usage(room_id, created_at);
      -- 按名字找 Agent 最近用的模型（「自动」头像按它认厂商，各房间一致）
      CREATE INDEX IF NOT EXISTS agent_usage_agent_name
        ON agent_usage(agent_name COLLATE NOCASE, created_at);
      -- 成员列表里的「最近用的模型」按 Agent 取最新一条用量：没有这个索引每个 Agent 都要扫整张表再排序
      CREATE INDEX IF NOT EXISTS agent_usage_agent ON agent_usage(agent_id, created_at);

      -- 定时任务：到点由服务端代发起人发出触发消息（见 Schedule）；执行状态记在 invocation_id 对应的调用上。
      -- reported_at：没有正常回复、错过或无法发出时，服务端补发说明后记下，补发靠扫描重试且只发一次
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        origin_message_id TEXT NOT NULL,
        origin_seq INTEGER NOT NULL,
        client_id TEXT NOT NULL,
        task TEXT NOT NULL,
        run_at TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        trigger_message_id TEXT,
        invocation_id TEXT,
        fired_at TEXT,
        reported_at TEXT,
        cancelled_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(agent_id, client_id)
      );
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(status, run_at);
      CREATE INDEX IF NOT EXISTS schedules_room ON schedules(room_id, created_at);
      CREATE INDEX IF NOT EXISTS schedules_invocation ON schedules(invocation_id);

      CREATE TABLE IF NOT EXISTS local_agents (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        access TEXT NOT NULL,
        cwd TEXT,
        model TEXT,
        autostart INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      -- 已读位置：reader 是「人」（房主为 owner，访客按房间与名字），每个房间读到的最大 seq
      CREATE TABLE IF NOT EXISTS read_positions (
        reader TEXT NOT NULL,
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(reader, room_id)
      );
      CREATE TABLE IF NOT EXISTS removed_local_agents (
        name_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        cwd TEXT
      );
      -- 删除日志：房主彻底删除房间时记一条（谁、什么时候、删了哪个房间、各删了多少条）。
      -- 同一个 ID 有过删除记录时，加入房间不会再自动建出这个房间
      CREATE TABLE IF NOT EXISTS room_deletions (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        room_name TEXT NOT NULL,
        deleted_by TEXT NOT NULL,
        via TEXT NOT NULL,
        counts TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_deletions_room ON room_deletions(room_id, deleted_at);
      -- 替房主转来的派活（见 RoomRelay）：hive_room_post 从房主本人发起的任务里转到 room_id 的那条消息
      -- （以及由这种任务登记的定时任务到点发出的消息），链条以它为根时在这个房间也算 owner_id 本人发起；
      -- source_* 记下是从哪个房间、哪条触发消息、哪一轮调用转来的
      CREATE TABLE IF NOT EXISTS room_relays (
        message_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        source_room_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        source_invocation_id TEXT NOT NULL,
        source_owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_relays_room ON room_relays(room_id);
      -- 成员最近一次有效额度读数（仅房主 Agent，不含原始账号/密钥），跨重启与离线保留
      CREATE TABLE IF NOT EXISTS participant_quotas (
        participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
        room_id TEXT NOT NULL,
        provider TEXT,
        quota TEXT NOT NULL,
        request_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS participant_quotas_room ON participant_quotas(room_id);
    `);
    const localAgentColumns = this.db.pragma("table_info(local_agents)") as Array<{ name: string }>;
    if (!localAgentColumns.some((column) => column.name === "launch_hash"))
      this.db.exec("ALTER TABLE local_agents ADD COLUMN launch_hash TEXT");
    if (!localAgentColumns.some((column) => column.name === "hive_tools")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN hive_tools TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "profile_id")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN profile_id TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "launched_profile")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN launched_profile TEXT");
    }
    if (!localAgentColumns.some((c) => c.name === "room_scope"))
      this.db.exec("ALTER TABLE local_agents ADD COLUMN room_scope TEXT");
    if (!localAgentColumns.some((column) => column.name === "pid")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN pid INTEGER");
      this.db.exec("ALTER TABLE local_agents ADD COLUMN pid_started_at TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "mcp_disabled")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN mcp_disabled TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "effort")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN effort TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "compact_window")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN compact_window TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "cache_ttl")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN cache_ttl TEXT");
    }
    if (!localAgentColumns.some((column) => column.name === "renamed_from")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN renamed_from TEXT");
    }
    // 设置里选的头像；NULL 表示「自动」
    if (!localAgentColumns.some((column) => column.name === "avatar")) {
      this.db.exec("ALTER TABLE local_agents ADD COLUMN avatar TEXT");
    }
    const participantColumns = this.db.pragma("table_info(participants)") as Array<{
      name: string;
    }>;
    // 老记录不能按名字推测归属，等本机 Bridge 下次接入时再绑定。
    if (!participantColumns.some((c) => c.name === "managed_agent_id"))
      this.db.exec("ALTER TABLE participants ADD COLUMN managed_agent_id TEXT");
    if (!participantColumns.some((c) => c.name === "managed_revision"))
      this.db.exec("ALTER TABLE participants ADD COLUMN managed_revision TEXT");
    if (!participantColumns.some((column) => column.name === "provider")) {
      this.db.exec("ALTER TABLE participants ADD COLUMN provider TEXT");
    }
    if (!participantColumns.some((c) => c.name === "room_since_seq"))
      this.db.exec("ALTER TABLE participants ADD COLUMN room_since_seq INTEGER");
    if (!participantColumns.some((c) => c.name === "room_blocked"))
      this.db.exec("ALTER TABLE participants ADD COLUMN room_blocked INTEGER NOT NULL DEFAULT 0");
    if (!participantColumns.some((column) => column.name === "hidden")) {
      this.db.exec("ALTER TABLE participants ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
    }
    // 内置 Agent 从 Pi 改名为 Bee：改名前建的 Agent、选的头像、成员的运行时照样认（provider pi → bee）
    this.db.exec(`
      UPDATE local_agents SET provider = 'bee' WHERE provider = 'pi';
      UPDATE local_agents SET avatar = 'bee' WHERE avatar = 'pi';
      UPDATE removed_local_agents SET provider = 'bee' WHERE provider = 'pi';
      UPDATE participants SET provider = 'bee' WHERE provider = 'pi';
    `);
    const boardColumns = this.db.pragma("table_info(whiteboard_entries)") as Array<{
      name: string;
    }>;
    if (!boardColumns.some((column) => column.name === "archived_at")) {
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN archived_at TEXT");
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS whiteboard_archive
      ON whiteboard_entries(room_id, archived_at, updated_at)`);
    if (!boardColumns.some((column) => column.name === "claim_repo")) {
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN claim_repo TEXT");
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN claim_branch TEXT");
    }
    if (!boardColumns.some((column) => column.name === "message_id")) {
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN message_id TEXT");
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN message_seq INTEGER");
    }
    if (!boardColumns.some((column) => column.name === "merged_at")) {
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN merged_at TEXT");
      this.db.exec("ALTER TABLE whiteboard_entries ADD COLUMN merged_commit TEXT");
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS whiteboard_branch_claim
      ON whiteboard_entries(claim_repo, claim_branch)
      WHERE slot = 'in_progress' AND claim_repo IS NOT NULL AND claim_branch IS NOT NULL`);
    const invocationColumns = this.db.pragma("table_info(invocations)") as Array<{ name: string }>;
    if (!invocationColumns.some((column) => column.name === "runtime")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN runtime TEXT");
    }
    // 这一次执行已发的进度条数（重试清零，提问后续上的调用接着算）
    if (!invocationColumns.some((column) => column.name === "progress_count")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN progress_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!invocationColumns.some((column) => column.name === "resolution_kind")) {
      this.db.exec(`
        ALTER TABLE invocations ADD COLUMN resolution_kind TEXT;
        ALTER TABLE invocations ADD COLUMN resolved_at TEXT;
        ALTER TABLE invocations ADD COLUMN resolved_by TEXT;
        ALTER TABLE invocations ADD COLUMN resolution_note TEXT;
      `);
    }
    const usageColumns = this.db.pragma("table_info(agent_usage)") as Array<{ name: string }>;
    if (!usageColumns.some((column) => column.name === "turn_key")) {
      // 早期账本按调用 ID 唯一，重试会覆盖上一次的用量：改为按回合记账
      this.db.exec(`
        ALTER TABLE agent_usage RENAME TO agent_usage_v1;
        CREATE TABLE agent_usage (
          turn_key TEXT PRIMARY KEY,
          invocation_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_name TEXT NOT NULL,
          model TEXT,
          usage TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO agent_usage SELECT invocation_id, invocation_id, room_id, message_id, agent_id,
          agent_name, model, usage, created_at FROM agent_usage_v1;
        DROP TABLE agent_usage_v1;
        DROP INDEX IF EXISTS agent_usage_room;
        CREATE INDEX agent_usage_room ON agent_usage(room_id, created_at);
        CREATE INDEX IF NOT EXISTS agent_usage_agent ON agent_usage(agent_id, created_at);
      `);
    }
    if (!invocationColumns.some((column) => column.name === "detail_text")) {
      // detail 的结构化文案（JSON，见 protocol 的 server-text.ts），网页按用户语言渲染
      this.db.exec("ALTER TABLE invocations ADD COLUMN detail_text TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "failure")) {
      // 失败原因（protocol 的 failureKindSchema），随 detail 一起写入、一起清掉
      this.db.exec("ALTER TABLE invocations ADD COLUMN failure TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "resolution_note_text")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN resolution_note_text TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "progress_text")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN progress_text TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "usage")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN usage TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "parent_invocation_id")) {
      // 委派关系与子任务回执状态（见 Invocation.parentInvocationId / continuation）
      this.db.exec("ALTER TABLE invocations ADD COLUMN parent_invocation_id TEXT");
      this.db.exec("ALTER TABLE invocations ADD COLUMN continuation TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "git_handoff")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN git_handoff TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "git_head")) {
      this.db.exec("ALTER TABLE invocations ADD COLUMN git_head TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "lane_key")) {
      // 这次调用属于 Agent 的哪一道会话（见 Invocation.laneKey）；老数据为空，按主道处理
      this.db.exec("ALTER TABLE invocations ADD COLUMN lane_key TEXT");
    }
    if (!invocationColumns.some((column) => column.name === "dispatched_as_lead")) {
      // NULL 表示旧调用没有记下派发原因。新调用写 0 或 1，重连、重试时不再根据当时的成员猜测。
      this.db.exec("ALTER TABLE invocations ADD COLUMN dispatched_as_lead INTEGER");
    }
    if (!invocationColumns.some((column) => column.name === "question_message_id")) {
      // 等人回答时 Agent 发的那条提问（见 Invocation.questionMessageId）；老数据为空，网页按旧办法找
      this.db.exec("ALTER TABLE invocations ADD COLUMN question_message_id TEXT");
      this.db.exec("ALTER TABLE invocations ADD COLUMN question_seq INTEGER");
    }
    if (!invocationColumns.some((column) => column.name === "deferred_question"))
      this.db.exec("ALTER TABLE invocations ADD COLUMN deferred_question TEXT");
    if (!invocationColumns.some((column) => column.name === "on_behalf_of_id")) {
      // 这件活实际替谁做（见 Invocation.onBehalfOf）：新调用建时写入，老数据按同样的规则补一遍
      this.db.exec("ALTER TABLE invocations ADD COLUMN on_behalf_of_id TEXT");
      this.db.exec("ALTER TABLE invocations ADD COLUMN on_behalf_of_name TEXT");
      this.backfillOnBehalfOf();
    }
    const messageColumns = this.db.pragma("table_info(messages)") as Array<{ name: string }>;
    if (!messageColumns.some((column) => column.name === "deleted_at")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN deleted_at TEXT");
    }
    if (!messageColumns.some((column) => column.name === "kind")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN kind TEXT");
    }
    if (!messageColumns.some((column) => column.name === "meta")) {
      // 提问的题目定义 / 点选答案（JSON，见 ChatMessage.question / answer）
      this.db.exec("ALTER TABLE messages ADD COLUMN meta TEXT");
    }
    if (!messageColumns.some((column) => column.name === "session_id"))
      this.db.exec("ALTER TABLE messages ADD COLUMN session_id TEXT");
    if (!invocationColumns.some((column) => column.name === "session_id"))
      this.db.exec("ALTER TABLE invocations ADD COLUMN session_id TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room_sessions (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        title TEXT NOT NULL, source_message_id TEXT, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS room_sessions_room ON room_sessions(room_id);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(room_id, session_id, seq);
      CREATE TABLE IF NOT EXISTS session_inbox (
        agent_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES room_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, PRIMARY KEY(agent_id, session_id)
      );
    `);
    this.backfillGroupChatter();
    // 当前话题从哪条开始（currentTopicSeq）：分隔线很少，部分索引很小，不用扫整个房间
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS messages_room_topic ON messages(room_id, seq) WHERE kind = 'topic'",
    );
    const scheduleColumns = this.db.pragma("table_info(schedules)") as Array<{ name: string }>;
    if (!scheduleColumns.some((column) => column.name === "detail_text")) {
      this.db.exec("ALTER TABLE schedules ADD COLUMN detail_text TEXT");
    }
    if (!scheduleColumns.some((column) => column.name === "every_minutes")) {
      // 周期任务：同一个周期的每一次各占一行，到点时登记下一次
      this.db.exec(`
        ALTER TABLE schedules ADD COLUMN every_minutes INTEGER;
        ALTER TABLE schedules ADD COLUMN until_at TEXT;
        ALTER TABLE schedules ADD COLUMN series_id TEXT;
        ALTER TABLE schedules ADD COLUMN occurrence INTEGER;
      `);
    }
    const roomColumns = this.db.pragma("table_info(rooms)") as Array<{ name: string }>;
    if (!roomColumns.some((column) => column.name === "workspace")) {
      this.db.exec("ALTER TABLE rooms ADD COLUMN workspace TEXT");
    }
    if (!roomColumns.some((column) => column.name === "lead_agent")) {
      this.db.exec("ALTER TABLE rooms ADD COLUMN lead_agent TEXT");
    }
    if (!roomColumns.some((column) => column.name === "lead_mode")) {
      // 主 Agent 是谁定的：auto=服务端自动设的（被删时顺延），manual=房主手动设或手动取消的（自动逻辑不再碰）。
      // 旧库里已经设了的主 Agent 都是房主手动设的
      this.db.exec("ALTER TABLE rooms ADD COLUMN lead_mode TEXT");
      this.db.exec("UPDATE rooms SET lead_mode = 'manual' WHERE lead_agent IS NOT NULL");
    }
    if (!roomColumns.some((column) => column.name === "workspace_files_guests")) {
      // 原来按房间设的「允许访客只读查看工作区文件与 git 变更」（默认关）。现在按每次邀请设，
      // 这一列不再读写，只留给 access-store 迁移老的邀请和访客会话时取原值
      this.db.exec(
        "ALTER TABLE rooms ADD COLUMN workspace_files_guests INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!roomColumns.some((column) => column.name === "attachment_quota_bytes")) {
      this.db.exec("ALTER TABLE rooms ADD COLUMN attachment_quota_bytes INTEGER");
    }
    if (!roomColumns.some((column) => column.name === "attachment_rolling")) {
      this.db.exec("ALTER TABLE rooms ADD COLUMN attachment_rolling INTEGER NOT NULL DEFAULT 0");
    }
    if (!roomColumns.some((column) => column.name === "attachment_notice")) {
      this.db.exec("ALTER TABLE rooms ADD COLUMN attachment_notice TEXT");
    }
    if (!roomColumns.some((column) => column.name === "retention")) {
      // 消息保留（JSON：days、scope）；NULL 表示没手动改过，按默认值走（见 protocol 的 DEFAULT_ROOM_RETENTION）
      this.db.exec("ALTER TABLE rooms ADD COLUMN retention TEXT");
    }
    if (!roomColumns.some((column) => column.name === "retention_from")) {
      // 默认只留 30 天（DEFAULT_ROOM_RETENTION）：升级时已经有的房间先缓 RETENTION_GRACE_DAYS 天，
      // 到这天之前按默认值一条不删；retention_notice=1 是还没在房间里说一声（RoomRetentionService 启动时说，只说一次）。
      // 之后新建的房间两列都是空的，直接按默认值删
      this.db.exec("ALTER TABLE rooms ADD COLUMN retention_from TEXT");
      this.db.exec("ALTER TABLE rooms ADD COLUMN retention_notice INTEGER NOT NULL DEFAULT 0");
      this.db
        .prepare("UPDATE rooms SET retention_from = ?, retention_notice = 1")
        .run(new Date(Date.now() + RETENTION_GRACE_DAYS * 24 * 60 * 60_000).toISOString());
    }
    if (!roomColumns.some((column) => column.name === "agent_turn_allowance")) {
      // 人为 Agent 互相对话追加的轮数；只在授予时的那条人类消息之后有效
      this.db.exec("ALTER TABLE rooms ADD COLUMN agent_turn_allowance INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE rooms ADD COLUMN allowance_after_seq INTEGER NOT NULL DEFAULT 0");
    }
    if (!participantColumns.some((column) => column.name === "inbox_seq")) {
      // Hive MCP 未读游标；NULL 表示该 Agent 还没建立过游标
      this.db.exec("ALTER TABLE participants ADD COLUMN inbox_seq INTEGER");
    }
    if (!participantColumns.some((column) => column.name === "identity")) {
      // 在 Hive 里设的身份（rd #13880）：单独存，Agent 重连时报的 --persona 只写 persona，不冲掉它
      this.db.exec("ALTER TABLE participants ADD COLUMN identity TEXT");
      this.db.exec("ALTER TABLE participants ADD COLUMN identity_by TEXT");
      this.db.exec("ALTER TABLE participants ADD COLUMN identity_at TEXT");
    }
    if (!participantColumns.some((column) => column.name === "last_active_at")) {
      // 成员列表按最近活跃排序：last_seen_at 连上、重连也会改，Server 一重启顺序就成了重连先后（rd #12485）
      this.db.exec("ALTER TABLE participants ADD COLUMN last_active_at TEXT");
      this.backfillLastActiveAt();
    }
    // 全文索引：trigram 分词可直接按子串匹配中文；外部内容表随 messages 触发器同步（撤回会清空正文）
    const ftsExists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get();
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content, content='messages', content_rowid='seq', tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
      END;
    `);
    if (!ftsExists) this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
    if (fresh) {
      this.createRoom({ id: "general" });
    } else {
      // 从老库恢复的房间沿用原设置，不能因为升级就开始清理历史任务目录。
      this.db
        .prepare(
          `INSERT OR IGNORE INTO rooms(id, name, created_at)
           SELECT room_id, room_id, ? FROM (
             SELECT 'general' AS room_id UNION SELECT room_id FROM participants UNION SELECT room_id FROM messages
           )`,
        )
        .run(new Date().toISOString());
    }
    this.db.prepare("UPDATE participants SET status = 'offline'").run();
    this.compactOnStartup();
  }

  /**
   * 老库（auto_vacuum=0）第一次用新版本打开时整理一次，之后删完的空间才能按页还给磁盘（见 releaseFreePages）。
   * 整理是同步的、在开始服务之前，会拖慢启动：库超过 STARTUP_COMPACT_MAX_BYTES、空余磁盘不到库的
   * COMPACT_SPACE_FACTOR 倍、上次整理失败过，这次就不整理，留给房主在「这台电脑」里手动点（compact）
   */
  private compactOnStartup(): void {
    const plan = this.compactPlan();
    if (!plan) return;
    const bytes = this.fileBytes();
    if (plan.error)
      this.vacuumMigrationSkipped = plan.error.interrupted
        ? "previous compaction was interrupted"
        : `previous compaction failed: ${plan.error.message}`;
    else if (bytes > (this.options.startupCompactMaxBytes ?? STARTUP_COMPACT_MAX_BYTES))
      this.vacuumMigrationSkipped = `database is ${bytes} bytes, over the startup limit`;
    else if (plan.availableBytes !== undefined && plan.availableBytes < plan.requiredBytes)
      this.vacuumMigrationSkipped = `free disk ${plan.availableBytes} bytes, needs ${plan.requiredBytes}`;
    if (this.vacuumMigrationSkipped) return;
    try {
      this.vacuumMigration = this.compact();
    } catch (error) {
      this.vacuumMigrationError = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * 还没切到增量回收的老库：整理要多久、要多少空余磁盘、现在有多少、上次失败的原因。
   * 已经切过（或新库）为 undefined
   */
  compactPlan():
    | {
        seconds: number;
        requiredBytes: number;
        availableBytes?: number;
        error?: CompactError;
      }
    | undefined {
    if (this.incrementalVacuum()) return undefined;
    const bytes = this.fileBytes();
    const availableBytes = this.availableDiskBytes();
    const error = this.compactError();
    return {
      seconds: Math.max(1, Math.ceil(bytes / COMPACT_BYTES_PER_SECOND)),
      requiredBytes: Math.ceil(bytes * COMPACT_SPACE_FACTOR),
      ...(availableBytes !== undefined ? { availableBytes } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** 这个进程里整理失败、又没能记进库里的（库被别的进程锁着、磁盘满了）：界面上照样看得到 */
  private compactFailure: CompactError | undefined;

  /**
   * 整理数据库（VACUUM）并切到增量回收：整个过程同步、锁住库，期间 Hive 不响应。
   * 开始前先记一笔「开始了」，做到一半进程被结束（启动太久被关掉、断电），下次启动看到它就不再自动整理。
   * 失败时把时间和原因记在库里（之后启动不再自动重试）并抛出；成功清掉这些记录
   */
  compact(): CompactResult {
    const bytesBefore = this.fileBytes();
    const started = Date.now();
    try {
      this.setSetting(COMPACT_STARTED_KEY, new Date(started).toISOString());
      this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM");
      // 库原来就是 WAL：整理是把整个库写进 -wal，不截掉的话 -wal 一直和库一样大（磁盘占用翻倍）
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      const failure = {
        at: new Date().toISOString(),
        message: error instanceof Error ? error.message : String(error),
      };
      this.compactFailure = failure;
      try {
        this.db.transaction(() => {
          this.setSetting(COMPACT_ERROR_KEY, JSON.stringify(failure));
          this.deleteSetting(COMPACT_STARTED_KEY);
        })();
      } catch {
        // 库写不进去：这个进程里照样显示（compactFailure），下次启动会再自动试一次
      }
      throw error;
    }
    this.compactFailure = undefined;
    this.deleteSetting(COMPACT_ERROR_KEY);
    this.deleteSetting(COMPACT_STARTED_KEY);
    return { ms: Date.now() - started, bytesBefore, bytesAfter: this.fileBytes() };
  }

  private compactError(): CompactError | undefined {
    if (this.compactFailure) return this.compactFailure;
    try {
      const raw = this.getSetting(COMPACT_ERROR_KEY);
      const parsed = raw ? (JSON.parse(raw) as { at?: unknown; message?: unknown }) : undefined;
      if (parsed && typeof parsed.at === "string" && typeof parsed.message === "string")
        return { at: parsed.at, message: parsed.message };
      const interrupted = this.getSetting(COMPACT_STARTED_KEY);
      return interrupted ? { at: interrupted, message: "", interrupted: true } : undefined;
    } catch {
      return undefined;
    }
  }

  /** 数据库所在磁盘的空余空间；内存库、读不到时为 undefined */
  private availableDiskBytes(): number | undefined {
    if (this.options.availableDiskBytes) return this.options.availableDiskBytes();
    if (this.filename === ":memory:" || !this.filename) return undefined;
    try {
      const stats = userFs.statfsSync(path.dirname(path.resolve(this.filename)));
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      return undefined;
    }
  }

  /** 供同库的其他存储（如限时邀请）建表与读写 */
  connection(): Database.Database {
    return this.db;
  }

  private writeVersionStatement: Database.Statement | undefined;

  /**
   * 库的写入版本：本连接累计改动的行数，加上别的连接提交的次数（data_version）。两次读到一样，说明中间
   * 库里什么都没改过，从库里算出来的结果可以原样复用。主线程上一轮同步循环里要反复问同一件事时用它做缓存键
   */
  writeVersion(): string {
    this.writeVersionStatement ??= this.db.prepare("SELECT total_changes() AS changes");
    const { changes } = this.writeVersionStatement.get() as { changes: number };
    return `${changes}:${this.db.pragma("data_version", { simple: true }) as number}`;
  }

  close(): void {
    this.db.close();
  }

  /** 库文件按页算多大（不含 -wal） */
  fileBytes(): number {
    const pages = this.db.pragma("page_count", { simple: true }) as number;
    return pages * (this.db.pragma("page_size", { simple: true }) as number);
  }

  /** 删掉的数据留下的空闲页 */
  freeBytes(): number {
    const pages = this.db.pragma("freelist_count", { simple: true }) as number;
    return pages * (this.db.pragma("page_size", { simple: true }) as number);
  }

  /** 是不是增量回收（老库切换失败时仍是 0，空闲页留在文件里，下次启动再切） */
  incrementalVacuum(): boolean {
    return this.db.pragma("auto_vacuum", { simple: true }) === 2;
  }

  /**
   * 把最多 pages 个空闲页还给磁盘，返回还剩多少空闲页。每次只做一小段（2048 页约 8 MB，几毫秒），
   * 调用方在两段之间让出主线程，不会一次锁库太久
   */
  releaseFreePages(pages: number): number {
    if (!this.incrementalVacuum()) return 0;
    this.db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
    return this.db.pragma("freelist_count", { simple: true }) as number;
  }

  /** WAL 里删掉的旧页也清掉，-wal 文件截回 0 */
  checkpoint(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
  }

  /** 房间手动设的消息保留；没设过（按默认走）为 undefined，存了但读不懂为 "unrecognized" */
  roomRetention(roomId: string): StoredRetention {
    const row = this.db.prepare("SELECT retention FROM rooms WHERE id = ?").get(roomId) as
      { retention: string | null } | undefined;
    return parseRetention(row?.retention);
  }

  /**
   * 升级前就有的房间：按默认值从 from 起才开始删；noticed 是房间里已经发出过那行提示（没发出去之前一条不删）。
   * 新建的房间没有
   */
  retentionGrace(roomId: string): { from: string; noticed: boolean } | undefined {
    const row = this.db
      .prepare("SELECT retention_from, retention_notice FROM rooms WHERE id = ?")
      .get(roomId) as { retention_from: string | null; retention_notice: number } | undefined;
    return row?.retention_from
      ? { from: row.retention_from, noticed: row.retention_notice === 0 }
      : undefined;
  }

  /** 还没在房间里说过「从哪天起只留 30 天」的房间 */
  retentionNoticesDue(): Array<{ roomId: string; from: string; archived: boolean }> {
    const rows = this.db
      .prepare(
        "SELECT id, retention_from, archived_at FROM rooms WHERE retention_notice = 1 AND retention_from IS NOT NULL",
      )
      .all() as Array<{ id: string; retention_from: string; archived_at: string | null }>;
    return rows.map((row) => ({
      roomId: row.id,
      from: row.retention_from,
      archived: Boolean(row.archived_at),
    }));
  }

  /** 房间里说过了：从 from 起开始删（提示里写的那天），重启不再说 */
  markRetentionNoticed(roomId: string, from: string): void {
    this.db
      .prepare("UPDATE rooms SET retention_notice = 0, retention_from = ? WHERE id = ?")
      .run(from, roomId);
  }

  /**
   * 按保留设置或手动删旧消息删到了哪条：留下的那行提示的 seq（一个房间只有一行，见 RoomPruner.placeNotice）；
   * 没删过、或清空房间连提示一起删了时是 undefined
   */
  prunedThrough(roomId: string): number | undefined {
    return (
      (this.db
        .prepare(
          `SELECT MAX(seq) FROM messages WHERE room_id = ? AND kind = 'notice'
             AND meta IS NOT NULL AND instr(meta, '"retention":') > 0`,
        )
        .pluck()
        .get(roomId) as number | null) ?? undefined
    );
  }

  /** 改房间的消息保留；null 回到默认 */
  setRoomRetention(roomId: string, retention: RoomRetention | null): void {
    const changed = this.db
      .prepare("UPDATE rooms SET retention = ? WHERE id = ?")
      .run(retention ? JSON.stringify(retention) : null, roomId).changes;
    if (!changed) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
  }

  /**
   * 按保留设置删掉一批消息（调用方已经挑好、排除了还用得着的）：连同以它们为触发的调用、
   * 替房主转来的记录一起删，全文索引随触发器删。用量账本（agent_usage）不删，费用统计要留着。
   * 返回这批消息的正文和元数据大约多少字节。调用方把它和附件、IM 记录的删除放进同一个事务
   */
  deleteMessagesById(ids: string[]): { messages: number; invocations: number; textBytes: number } {
    if (!ids.length) return { messages: 0, invocations: 0, textBytes: 0 };
    const list = ids.map(() => "?").join(", ");
    const textBytes = this.db
      .prepare(
        `SELECT COALESCE(SUM(length(CAST(content AS BLOB)) + COALESCE(length(CAST(meta AS BLOB)), 0)), 0)
           FROM messages WHERE id IN (${list})`,
      )
      .pluck()
      .get(...ids) as number;
    const invocations = this.db
      .prepare(`DELETE FROM invocations WHERE message_id IN (${list})`)
      .run(...ids).changes;
    this.db.prepare(`DELETE FROM room_relays WHERE message_id IN (${list})`).run(...ids);
    const messages = this.db
      .prepare(`DELETE FROM messages WHERE id IN (${list})`)
      .run(...ids).changes;
    return { messages, invocations, textBytes };
  }

  /** 一个人在各房间读到的最大 seq */
  readPositions(reader: string): Record<string, number> {
    const rows = this.db
      .prepare("SELECT room_id, seq FROM read_positions WHERE reader = ?")
      .all(reader) as Array<{ room_id: string; seq: number }>;
    return Object.fromEntries(rows.map((row) => [row.room_id, row.seq]));
  }

  /**
   * 把已读位置往前推：比已有的小或相等的忽略（只进不退），超过房间最新 seq 的按最新 seq 记，
   * 不存在的房间跳过。返回真正往前走了的那些房间和新值
   */
  advanceReadPositions(
    reader: string,
    positions: Record<string, number>,
    at: string,
  ): Record<string, number> {
    const current = this.db.prepare(
      "SELECT seq FROM read_positions WHERE reader = ? AND room_id = ?",
    );
    const upsert = this.db.prepare(
      `INSERT INTO read_positions(reader, room_id, seq, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(reader, room_id) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at
       WHERE excluded.seq > read_positions.seq`,
    );
    const roomExists = this.db.prepare("SELECT 1 FROM rooms WHERE id = ?");
    const changed: Record<string, number> = {};
    this.db.transaction(() => {
      for (const [roomId, requested] of Object.entries(positions)) {
        if (!Number.isSafeInteger(requested) || requested <= 0) continue;
        const [id, sessionId] = roomId.split("/");
        if (!id || !roomExists.get(id) || (sessionId && !this.session(id, sessionId))) continue;
        const seq = Math.min(requested, this.latestSeq(id, sessionId ?? "main"));
        const before = current.get(reader, roomId) as { seq: number } | undefined;
        if (seq <= (before?.seq ?? 0)) continue;
        upsert.run(reader, roomId, seq, at);
        changed[roomId] = seq;
      }
    })();
    return changed;
  }

  /** 服务端的小设置（存在 meta 表里，JSON） */
  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(`setting:${key}`) as
      { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(`setting:${key}`, value);
  }

  deleteSetting(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(`setting:${key}`);
  }

  getOrCreateToken(configuredToken?: string): string {
    if (configuredToken) {
      this.db
        .prepare(
          "INSERT INTO meta(key, value) VALUES('join_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(configuredToken);
      return configuredToken;
    }
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'join_token'").get() as
      { value: string } | undefined;
    if (row) return row.value;
    const token = randomUUID().replaceAll("-", "");
    this.db.prepare("INSERT INTO meta(key, value) VALUES('join_token', ?)").run(token);
    return token;
  }

  listRooms(includeArchived = false): RoomSummary[] {
    const rows = this.db
      .prepare(
        `${roomSummarySelect} WHERE (? = 1 OR r.archived_at IS NULL) ORDER BY r.created_at, r.id`,
      )
      .all(includeArchived ? 1 : 0) as RoomRow[];
    return rows.map(mapRoom);
  }

  /** IM 菜单还要在成员变化时刷新，只读可用房间的名称，避免聚合整张消息表。 */
  listRoomNames(): Array<{ id: string; name: string }> {
    return this.db
      .prepare("SELECT id, name FROM rooms WHERE archived_at IS NULL ORDER BY created_at, id")
      .all() as Array<{ id: string; name: string }>;
  }

  /**
   * 设了工作区的房间，默认跳过归档房间，只读 id 和工作区。定时看各房间分支变没变只要这两列：listRooms 要把所有消息
   * 按房间聚合一遍（几千条消息时要几十到几百毫秒），每 10 秒在主线程上跑一次不值
   */
  listRoomWorkspaces(includeArchived = false): Array<{ id: string; workspace: string }> {
    return this.db
      .prepare(
        "SELECT id, workspace FROM rooms WHERE (? OR archived_at IS NULL) AND workspace IS NOT NULL AND workspace <> '' ORDER BY created_at, id",
      )
      .all(includeArchived ? 1 : 0) as Array<{ id: string; workspace: string }>;
  }

  getRoom(id: string): RoomSummary | undefined {
    const row = this.db.prepare(`${singleRoomSelect} WHERE r.id = ?`).get(id) as
      RoomRow | undefined;
    return row ? mapRoom(row) : undefined;
  }

  createRoom(input: {
    id: string;
    name?: string | undefined;
    createdBy?: string | undefined;
    workspace?: string | undefined;
  }): RoomSummary {
    const existing = this.db.prepare("SELECT id FROM rooms WHERE id = ?").get(input.id);
    if (existing) throw new HiveError("ROOM_EXISTS", serverText("error.room.exists"));
    this.db.transaction(() => {
      // 创建时间区分同 ID 的不同房间，即使在同一毫秒重建或系统时间回拨也不能复用。
      const previous = this.db
        .prepare("DELETE FROM meta WHERE key = ? RETURNING value")
        .get(`deleted-room-created-at:${input.id}`) as { value: string } | undefined;
      const previousTime = previous ? Date.parse(previous.value) : NaN;
      const now = Date.now();
      const createdAt = new Date(previousTime >= now ? previousTime + 1 : now);
      this.db
        .prepare(
          "INSERT INTO rooms(id, name, created_at, created_by, workspace) VALUES(?, ?, ?, ?, ?)",
        )
        .run(
          input.id,
          input.name ?? input.id,
          createdAt.toISOString(),
          input.createdBy ?? null,
          input.workspace ?? null,
        );
      // 仅新房间默认开启。旧房间没有偏好行时仍然关闭。
      this.db
        .prepare("INSERT INTO managed_worktree_preferences(room_id, auto_cleanup) VALUES(?, 1)")
        .run(input.id);
    })();
    return this.getRoom(input.id)!;
  }

  /**
   * 加入时按需建房间。被删除过的 ID 不再自动建：断线重连的旧标签页、只认这个房间的 Agent 会把刚删掉的房间
   * 悄悄建回来；要再用这个 ID 由房主明确新建（createRoom 不受影响）
   */
  ensureRoom(id: string, createdBy?: string): { room: RoomSummary; created: boolean } {
    const room = this.getRoom(id);
    if (room) return { room, created: false };
    if (this.roomWasDeleted(id))
      throw new HiveError("ROOM_DELETED", serverText("error.room.deleted", { room: id }));
    return { room: this.createRoom({ id, createdBy }), created: true };
  }

  roomWasDeleted(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM room_deletions WHERE room_id = ?").get(id));
  }

  /** 删除前预览：这个房间在主库各表里有多少条（附件、访客链接、IM 由各自的存储另算） */
  roomRecordCounts(
    roomId: string,
  ): Pick<
    RoomDeletionCounts,
    "messages" | "invocations" | "whiteboard" | "todos" | "schedules" | "members"
  > & { active: number } {
    const count = (sql: string) => (this.db.prepare(sql).get(roomId) as { count: number }).count;
    return {
      messages: count("SELECT COUNT(*) AS count FROM messages WHERE room_id = ?"),
      invocations: count("SELECT COUNT(*) AS count FROM invocations WHERE room_id = ?"),
      whiteboard: count("SELECT COUNT(*) AS count FROM whiteboard_entries WHERE room_id = ?"),
      todos: count("SELECT COUNT(*) AS count FROM room_todos WHERE room_id = ?"),
      schedules: count("SELECT COUNT(*) AS count FROM schedules WHERE room_id = ?"),
      members: count("SELECT COUNT(*) AS count FROM participants WHERE room_id = ?"),
      active: count(
        `SELECT COUNT(*) AS count FROM invocations WHERE room_id = ? AND status IN ('queued', 'running', 'cancelling')`,
      ),
    };
  }

  /**
   * 彻底删除房间在主库里的记录：消息（全文索引随触发器删）、调用、成员、已读位置、白板（含已归档的）、待办、
   * 定时任务、用量账本、置顶，以及访客在这个房间的个人设置。调用方把它和其它存储的删除放进同一个事务。
   * 消息要先于成员删（messages.sender_id 外键指向 participants）
   */
  deleteRoomRecords(
    roomId: string,
  ): Pick<
    RoomDeletionCounts,
    "messages" | "invocations" | "whiteboard" | "todos" | "schedules" | "members"
  > {
    const run = (sql: string, ...params: unknown[]) =>
      this.db.prepare(sql).run(roomId, ...params).changes;
    const guestPrefix = `guest:${roomId}:`;
    const invocations = run("DELETE FROM invocations WHERE room_id = ?");
    const messages = run("DELETE FROM messages WHERE room_id = ?");
    const schedules = run("DELETE FROM schedules WHERE room_id = ?");
    run("DELETE FROM room_relays WHERE room_id = ?");
    const whiteboard = run("DELETE FROM whiteboard_entries WHERE room_id = ?");
    const todos = run("DELETE FROM room_todos WHERE room_id = ?");
    run("DELETE FROM agent_usage WHERE room_id = ?");
    run("DELETE FROM participant_quotas WHERE room_id = ?");
    run("DELETE FROM managed_worktree_preferences WHERE room_id = ?");
    this.deleteSetting(`manual-worktree-workspace:${roomId}`);
    run(
      "DELETE FROM read_positions WHERE room_id = ? OR substr(room_id,1,?) = ? OR substr(reader, 1, ?) = ?",
      roomId.length + 1,
      roomId + "/",
      guestPrefix.length,
      guestPrefix,
    );
    const members = run("DELETE FROM participants WHERE room_id = ?");
    // 访客的个人设置（定时任务看到哪了、看过哪些任务提醒）按「guest:房间:名字」存；LIKE 会把 ID 里的 _ 当通配符，按前缀比
    for (const setting of ["schedules-seen-at", "seen-invocations"]) {
      const settingPrefix = `setting:${setting}:${guestPrefix}`;
      this.db
        .prepare("DELETE FROM meta WHERE substr(key, 1, ?) = ?")
        .run(settingPrefix.length, settingPrefix);
    }
    const pins = this.getSetting("room-pins");
    if (pins) {
      try {
        const parsed = JSON.parse(pins) as unknown;
        if (Array.isArray(parsed) && parsed.includes(roomId))
          this.setSetting("room-pins", JSON.stringify(parsed.filter((id) => id !== roomId)));
      } catch {
        // 置顶读不出来就不动它：只影响侧栏顺序
      }
    }
    // 同 ID 重建的房间不能继承旧房间的显式选中或排除。
    for (const row of this.db
      .prepare("SELECT name, room_scope FROM local_agents WHERE room_scope IS NOT NULL")
      .all() as Array<{ name: string; room_scope: string }>) {
      const scope = agentRoomScopeSchema.parse(JSON.parse(row.room_scope));
      this.writeRoomScope(row.name, withAgentRoom(scope, roomId, scope.mode === "all"));
    }
    // 只保留上一次创建时间，供重启后重建同 ID 房间时核对。
    run(
      "INSERT OR REPLACE INTO meta(key, value) SELECT 'deleted-room-created-at:' || id, created_at FROM rooms WHERE id = ?",
    );
    this.db.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
    return { messages, invocations, whiteboard, todos, schedules, members };
  }

  /**
   * 访客的已读位置和个人设置换一个键：身份第一次加入的房间被删、改记到别的房间时用，
   * 得在 deleteRoomRecords 按前缀清掉被删房间的访客之前调用。新键上同一房间已有的位置以搬过来的为准
   */
  moveReader(from: string, to: string): void {
    if (from === to) return;
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE OR REPLACE read_positions SET reader = ? WHERE reader = ?")
        .run(to, from);
      for (const setting of ["schedules-seen-at", "seen-invocations"]) {
        const value = this.getSetting(`${setting}:${from}`);
        if (value === undefined) continue;
        this.setSetting(`${setting}:${to}`, value);
        this.db.prepare("DELETE FROM meta WHERE key = ?").run(`setting:${setting}:${from}`);
      }
    })();
  }

  /** 删除日志：一个房间删干净以后记一条 */
  recordRoomDeletion(entry: {
    roomId: string;
    roomName: string;
    deletedBy: string;
    via: string;
    counts: Record<string, number>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO room_deletions(id, room_id, room_name, deleted_by, via, counts, deleted_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        entry.roomId,
        entry.roomName,
        entry.deletedBy,
        entry.via,
        JSON.stringify(entry.counts),
        new Date().toISOString(),
      );
  }

  listRoomDeletions(limit = 50): Array<{
    roomId: string;
    roomName: string;
    deletedBy: string;
    via: string;
    counts: Record<string, number>;
    deletedAt: string;
  }> {
    const rows = this.db
      .prepare("SELECT * FROM room_deletions ORDER BY deleted_at DESC LIMIT ?")
      .all(limit) as Array<{
      room_id: string;
      room_name: string;
      deleted_by: string;
      via: string;
      counts: string;
      deleted_at: string;
    }>;
    return rows.map((row) => ({
      roomId: row.room_id,
      roomName: row.room_name,
      deletedBy: row.deleted_by,
      via: row.via,
      counts: JSON.parse(row.counts) as Record<string, number>,
      deletedAt: row.deleted_at,
    }));
  }

  /** 手工目录预览后，工作区从 A 换到 B 又换回 A 也得重新确认。只在实际换路径时换一版。 */
  manualWorkspaceRevision(roomId: string) {
    return this.getSetting(`manual-worktree-workspace:${roomId}`);
  }

  updateRoom(
    id: string,
    patch: {
      name?: string | undefined;
      archived?: boolean | undefined;
      workspace?: string | null | undefined;
      leadAgent?: string | null | undefined;
      /** 和 leadAgent 一起改；只给 leadMode 时只改方式（例如房主改回「自动」） */
      leadMode?: "auto" | "manual" | null | undefined;
    },
  ): RoomSummary {
    const room = this.getRoom(id);
    if (!room) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    if (patch.archived === true && id === "general") {
      throw new HiveError("ROOM_PROTECTED", serverText("error.room.defaultProtected"));
    }
    if (patch.name !== undefined) {
      this.db.prepare("UPDATE rooms SET name = ? WHERE id = ?").run(patch.name, id);
    }
    if (patch.workspace !== undefined && patch.workspace !== (room.workspace ?? null)) {
      this.db.transaction(() => {
        this.db.prepare("UPDATE rooms SET workspace = ? WHERE id = ?").run(patch.workspace, id);
        this.setSetting(`manual-worktree-workspace:${id}`, randomUUID());
      })();
    }
    if (patch.leadAgent !== undefined) {
      this.db.prepare("UPDATE rooms SET lead_agent = ? WHERE id = ?").run(patch.leadAgent, id);
    }
    if (patch.leadMode !== undefined) {
      this.db.prepare("UPDATE rooms SET lead_mode = ? WHERE id = ?").run(patch.leadMode, id);
    }
    if (patch.archived === true) {
      this.db
        .prepare("UPDATE rooms SET archived_at = COALESCE(archived_at, ?) WHERE id = ?")
        .run(new Date().toISOString(), id);
    } else if (patch.archived === false) {
      this.db.prepare("UPDATE rooms SET archived_at = NULL WHERE id = ?").run(id);
    }
    return this.getRoom(id)!;
  }

  onlineCount(roomId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM participants WHERE room_id = ? AND status != 'offline'",
      )
      .get(roomId) as { count: number };
    return row.count;
  }

  upsertParticipant(input: {
    roomId: string;
    username: string;
    type: ParticipantType;
    persona?: string;
    provider?: AgentProvider;
    /** 只由服务端核实本机启动标记后传入，不能从客户端字段直接取。 */
    managedAgentId?: string;
  }): Participant {
    const usernameKey = input.username.toLocaleLowerCase();
    // 内置 Agent 改名前（pi）起的 Bridge 重连时还报旧名：记成 bee，成员列表照样显示 Bee 和蜜蜂头像
    const provider = input.provider === "pi" ? "bee" : (input.provider ?? null);
    // 重连复用成员 ID，但不能复用上一次连接的确认。手动接入同时清掉先前绑定。
    const managedId = input.type === "agent" ? (input.managedAgentId ?? null) : null;
    const revision = managedId ? randomUUID() : null;
    const existing = this.db
      .prepare("SELECT * FROM participants WHERE room_id = ? AND username_key = ?")
      .get(input.roomId, usernameKey) as ParticipantRow | undefined;
    const now = new Date().toISOString();
    if (existing) {
      if (existing.type !== input.type) {
        throw new HiveError("USERNAME_TAKEN", serverText("error.name.otherType"));
      }
      // 重连只算在线，不算活跃：last_active_at 不动
      this.db
        .prepare(
          "UPDATE participants SET username = ?, persona = ?, provider = ?, managed_agent_id = ?, managed_revision = ?, status = 'online', hidden = 0, last_seen_at = ? WHERE id = ?",
        )
        .run(
          input.username,
          input.persona ?? null,
          provider,
          managedId,
          revision,
          now,
          existing.id,
        );
      return this.getParticipant(existing.id)!;
    }

    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO participants(id, room_id, username, username_key, type, status, persona, provider, managed_agent_id, managed_revision, joined_at, last_seen_at, last_active_at) VALUES(?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.roomId,
        input.username,
        usernameKey,
        input.type,
        input.persona ?? null,
        provider,
        managedId,
        revision,
        now,
        now,
        now,
      );
    return this.getParticipant(id)!;
  }

  /** Hive MCP 未读游标：未建立过时返回 undefined */
  getInboxCursor(participantId: string, sessionId?: string): number | undefined {
    if (sessionId)
      return (
        this.db
          .prepare("SELECT seq FROM session_inbox WHERE agent_id=? AND session_id=?")
          .get(participantId, sessionId) as { seq: number } | undefined
      )?.seq;
    const row = this.db
      .prepare("SELECT inbox_seq FROM participants WHERE id = ?")
      .get(participantId) as { inbox_seq: number | null } | undefined;
    return row?.inbox_seq ?? undefined;
  }

  setInboxCursor(participantId: string, seq: number, sessionId?: string): void {
    if (sessionId) {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO session_inbox(agent_id,session_id,seq) SELECT ?,id,? FROM room_sessions WHERE id=?",
        )
        .run(participantId, seq, sessionId);
      return;
    }
    this.db.prepare("UPDATE participants SET inbox_seq = ? WHERE id = ?").run(seq, participantId);
  }

  getParticipant(id: string): Participant | undefined {
    const row = this.db.prepare("SELECT * FROM participants WHERE id = ?").get(id) as
      ParticipantRow | undefined;
    return row ? mapParticipant(row) : undefined;
  }

  getParticipantManagedAgentId(id: string): string | undefined {
    const row = this.db
      .prepare("SELECT managed_agent_id FROM participants WHERE id = ?")
      .get(id) as { managed_agent_id: string | null } | undefined;
    return row?.managed_agent_id ?? undefined;
  }

  getParticipantQuota(participantId: string): StoredParticipantQuota | undefined {
    const row = this.db
      .prepare(
        "SELECT room_id, provider, quota, request_id FROM participant_quotas WHERE participant_id = ?",
      )
      .get(participantId) as
      | { room_id: string; provider: string | null; quota: string; request_id: string | null }
      | undefined;
    if (!row) return undefined;
    try {
      const parsed = agentQuotaSchema.safeParse(JSON.parse(row.quota));
      if (!parsed.success) return undefined;
      return {
        roomId: row.room_id,
        ...(row.provider ? { provider: row.provider } : {}),
        quota: parsed.data,
        ...(row.request_id ? { requestId: row.request_id } : {}),
      };
    } catch {
      return undefined;
    }
  }

  saveParticipantQuota(input: {
    participantId: string;
    roomId: string;
    provider?: string;
    quota: QuotaWindow[];
    requestId?: string;
  }): void {
    const parsed = agentQuotaSchema.safeParse(input.quota);
    if (!parsed.success) return;
    const exists = this.db
      .prepare("SELECT 1 FROM participants WHERE id = ?")
      .get(input.participantId);
    if (!exists) return;
    this.db
      .prepare(
        `INSERT INTO participant_quotas (participant_id, room_id, provider, quota, request_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(participant_id) DO UPDATE SET
           room_id = excluded.room_id,
           provider = excluded.provider,
           quota = excluded.quota,
           request_id = excluded.request_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.participantId,
        input.roomId,
        input.provider ?? null,
        JSON.stringify(parsed.data),
        input.requestId ?? null,
        new Date().toISOString(),
      );
  }

  deleteParticipantQuota(participantId: string): void {
    this.db.prepare("DELETE FROM participant_quotas WHERE participant_id = ?").run(participantId);
  }

  listParticipants(roomId: string): Participant[] {
    const rows = this.db
      .prepare("SELECT * FROM participants WHERE room_id = ?")
      .all(roomId) as ParticipantRow[];
    return sortParticipantsByLastSeen(rows.map(mapParticipant));
  }

  /**
   * 这个 Hive 接过 Agent 没有：任何房间里有过 Agent 成员，或配置过、删除过本机 Agent。
   * 给首次使用引导判断「已经在用」（见 onboarding.ts）；只看有没有，不加载列表
   */
  hasAgents(): boolean {
    const exists = (sql: string) => this.db.prepare(sql).get() !== undefined;
    return (
      exists("SELECT 1 FROM participants WHERE type = 'agent' LIMIT 1") ||
      exists("SELECT 1 FROM local_agents LIMIT 1") ||
      exists("SELECT 1 FROM removed_local_agents LIMIT 1")
    );
  }

  /**
   * 设或清掉某个成员在这个房间的身份（擅长什么、负责什么）。identity 为空时清掉，回到它接入时报的角色描述；
   * by 记谁改的。只存这一列，Agent 重连时 upsertParticipant 写的是 persona，不动它。
   * 身份是一行字：REST、MCP 里带了换行或连续空白的压成一个空格（网页弹窗里也是这么做的），不让它分行写进提示词
   */
  setParticipantIdentity(id: string, identity: string | undefined, by: string): Participant {
    const value = identity?.trim().replace(/\s+/g, " ") || null;
    this.db
      .prepare(
        "UPDATE participants SET identity = ?, identity_by = ?, identity_at = ? WHERE id = ?",
      )
      .run(value, value ? by : null, value ? new Date().toISOString() : null, id);
    const participant = this.getParticipant(id);
    if (!participant)
      throw new HiveError("PARTICIPANT_NOT_FOUND", serverText("error.member.notFound"));
    return participant;
  }

  setParticipantStatus(id: string, status: ParticipantStatus): Participant {
    const now = new Date().toISOString();
    // 开始干活（变成忙碌）算活跃；上线、下线、干完回到在线只算在线
    this.db
      .prepare(
        "UPDATE participants SET status = ?, last_seen_at = ?, last_active_at = CASE WHEN ? = 'busy' THEN ? ELSE last_active_at END WHERE id = ?",
      )
      .run(status, now, status, now, id);
    const participant = this.getParticipant(id);
    if (!participant)
      throw new HiveError("PARTICIPANT_NOT_FOUND", serverText("error.member.notFound"));
    return participant;
  }

  /** 房间最近一条算未读的消息（不含系统提示、群闲聊）的时间（seq 递增，最大 seq 那条就是最新的） */
  lastActivityAt(roomId: string): string | undefined {
    return this.latestUnreadMessage(roomId)?.created_at;
  }

  /** 房间最近一条算未读的消息 seq（不含 kind=notice 的系统提示、群闲聊），没有时是 0 */
  unreadSeq(roomId: string): number {
    return this.latestUnreadMessage(roomId)?.seq ?? 0;
  }

  private latestUnreadMessage(roomId: string): { seq: number; created_at: string } | undefined {
    return this.db
      .prepare(
        `SELECT seq, created_at FROM messages WHERE room_id = ? AND ${COUNTS_AS_UNREAD} ORDER BY seq DESC LIMIT 1`,
      )
      .get(roomId) as { seq: number; created_at: string } | undefined;
  }

  session(roomId: string, id: string) {
    return this.db
      .prepare(
        "SELECT title, archived, source_message_id FROM room_sessions WHERE room_id=? AND id=?",
      )
      .get(roomId, id) as
      { title: string; archived: number; source_message_id: string | null } | undefined;
  }

  /** 发送卡片只需知道是否还有子会话或同名会话，无需加载列表。 */
  hasActiveSession(roomId: string, otherThan?: { id: string; title: string }): boolean {
    return !!(otherThan
      ? this.db
          .prepare(
            "SELECT 1 FROM room_sessions WHERE room_id=? AND archived=0 AND title=? AND id<>? LIMIT 1",
          )
          .get(roomId, otherThan.title, otherThan.id)
      : this.db
          .prepare("SELECT 1 FROM room_sessions WHERE room_id=? AND archived=0 LIMIT 1")
          .get(roomId));
  }

  /** IM 会话选择只需子会话名称和归档状态，不必逐个统计消息序号。 */
  listSessionNames(roomId: string): Array<Pick<RoomSession, "id" | "title" | "archived">> {
    const rows = this.db
      .prepare("SELECT id, title, archived FROM room_sessions WHERE room_id=? ORDER BY rowid DESC")
      .all(roomId) as Array<{ id: string; title: string; archived: number }>;
    return rows.map((row) => ({ ...row, archived: !!row.archived }));
  }

  private normalizeSessionTitle(title: string): string {
    const name = stripUnsafeCharacters(title).replace(/\s+/g, " ").trim();
    if (!name || name.length > 80)
      throw new HiveError("INVALID_SESSION", serverText("error.session.titleInvalid"));
    return name;
  }

  createSession(roomId: string, title: string, sourceMessageId?: string): string {
    const name = this.normalizeSessionTitle(title);
    const source = sourceMessageId ? this.getMessage(sourceMessageId) : undefined;
    if (sourceMessageId && (!source || source.roomId !== roomId || source.deletedAt))
      throw new HiveError("INVALID_SESSION", serverText("error.request.invalid"));
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO room_sessions(id,room_id,title,source_message_id) VALUES(?,?,?,?)")
      .run(id, roomId, name, sourceMessageId ?? null);
    return id;
  }

  renameSession(roomId: string, id: string, title: string): boolean {
    const name = this.normalizeSessionTitle(title);
    return (
      this.db
        .prepare("UPDATE room_sessions SET title=? WHERE room_id=? AND id=?")
        .run(name, roomId, id).changes > 0
    );
  }

  archiveSession(roomId: string, id: string, archived: boolean): boolean {
    return (
      this.db
        .prepare("UPDATE room_sessions SET archived=? WHERE room_id=? AND id=?")
        .run(archived ? 1 : 0, roomId, id).changes > 0
    );
  }

  /** 列表只带定位信息。源消息撤回后，客户端与 Agent 都不再得到其内容。 */
  sessions(roomId: string): RoomSession[] {
    const rows = this.db
      .prepare(
        `SELECT s.id,s.title,s.archived,m.id AS source_id,m.seq,m.sender_name
      FROM room_sessions s LEFT JOIN messages m ON m.id=s.source_message_id AND m.room_id=s.room_id AND m.deleted_at IS NULL
      WHERE s.room_id=? ORDER BY s.rowid DESC`,
      )
      .all(roomId) as Array<{
      id: string;
      title: string;
      archived: number;
      source_id: string | null;
      seq: number;
      sender_name: string;
    }>;
    if (!rows.length) return [];
    const edges = this.db.prepare(`SELECT
      COALESCE((SELECT MIN(seq) FROM messages WHERE room_id=@room AND session_id IS @id),0) firstSeq,
      COALESCE((SELECT MAX(seq) FROM messages WHERE room_id=@room AND session_id IS @id),0) latestSeq,
      COALESCE((SELECT MAX(seq) FROM messages WHERE room_id=@room AND session_id IS @id AND ${COUNTS_AS_UNREAD}),0) unreadSeq`);
    const bounds = (id: string | null) =>
      edges.get({ room: roomId, id }) as Pick<RoomSession, "firstSeq" | "latestSeq" | "unreadSeq">;
    return [
      { id: "main", title: "", archived: false, ...bounds(null) },
      ...rows.map((row) => ({
        id: row.id,
        title: row.title,
        archived: !!row.archived,
        ...bounds(row.id),
        ...(row.source_id
          ? { source: { messageId: row.source_id, seq: row.seq, senderName: row.sender_name } }
          : {}),
      })),
    ];
  }

  /** 不传时用于全房间同步；传 main 时只看旧消息及主对话。 */
  private sessionFilter(sessionId?: string) {
    return sessionId === undefined
      ? { sql: "", args: [] }
      : { sql: " AND session_id IS ?", args: [sessionId === "main" ? null : sessionId] };
  }

  latestSeq(roomId: string, sessionId?: string): number {
    const filter = this.sessionFilter(sessionId);
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS latest FROM messages WHERE room_id = ?${filter.sql}`,
      )
      .get(roomId, ...filter.args) as { latest: number };
    return row.latest;
  }

  getMessages(roomId: string, afterSeq = 0, limit = 200, sessionId?: string): ChatMessage[] {
    const filter = this.sessionFilter(sessionId);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE room_id = ?${filter.sql} AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(roomId, ...filter.args, afterSeq, limit) as MessageRow[];
    return rows.map(mapMessage);
  }

  /**
   * 往前翻页：seq 小于 beforeSeq 的最近 limit 条，按 seq 升序返回。走 (room_id, seq) 索引，
   * 只扫要返回的这几行，几千条的房间翻到最早也不慢
   */
  getMessagesBefore(
    roomId: string,
    beforeSeq: number,
    limit = 100,
    sessionId?: string,
  ): ChatMessage[] {
    const filter = this.sessionFilter(sessionId);
    const rows = this.db
      .prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE room_id = ?${filter.sql} AND seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`,
      )
      .all(roomId, ...filter.args, beforeSeq, limit) as MessageRow[];
    return rows.map(mapMessage);
  }

  /** 房间现存最早一条消息的 seq，没有消息为 0；网页据此判断往上还有没有更早的 */
  firstSeq(roomId: string, sessionId?: string): number {
    const filter = this.sessionFilter(sessionId);
    const row = this.db
      .prepare(`SELECT COALESCE(MIN(seq), 0) AS first FROM messages WHERE room_id = ?${filter.sql}`)
      .get(roomId, ...filter.args) as { first: number };
    return row.first;
  }

  getRecentMessages(roomId: string, limit = 100, sessionId?: string): ChatMessage[] {
    const filter = this.sessionFilter(sessionId);
    const rows = this.db
      .prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE room_id = ?${filter.sql} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`,
      )
      .all(roomId, ...filter.args, limit) as MessageRow[];
    return rows.map(mapMessage);
  }

  /** 当前话题的起点：最近一条话题分隔的 seq，没有则为 0 */
  currentTopicSeq(roomId: string, sessionId?: string): number {
    const filter = this.sessionFilter(sessionId);
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE room_id = ?${filter.sql} AND kind = 'topic'`,
      )
      .get(roomId, ...filter.args) as { seq: number };
    return row.seq;
  }

  /**
   * 清空房间的消息和调用记录，默认同时归档当前白板。
   * seq 由 AUTOINCREMENT 保证继续递增，Agent 记录的处理进度不会因此错乱。
   */
  clearRoom(
    roomId: string,
    by?: string,
    options: RoomClearOptions = { whiteboard: "archive" },
  ): { messages: number; invocations: number; archivedEntries: WhiteboardEntry[] } {
    return this.db.transaction(() => {
      let archivedEntries: WhiteboardEntry[] = [];
      if (options.whiteboard === "archive") {
        const current = this.listWhiteboard(roomId);
        const protectedCount = current.filter((entry) => entry.archiveProtected).length;
        if (protectedCount)
          throw new HiveError(
            "WHITEBOARD_PROTECTED",
            serverText("error.room.whiteboardProtected", { count: protectedCount }),
          );
        const currentVersions = new Map(current.map((entry) => [entry.id, entry.updatedAt]));
        if (
          options.entries &&
          (options.entries.length !== current.length ||
            new Set(options.entries.map((entry) => entry.id)).size !== current.length ||
            options.entries.some((entry) => currentVersions.get(entry.id) !== entry.updatedAt))
        )
          throw new HiveError("WHITEBOARD_CONFLICT", serverText("error.whiteboard.conflict"));
        if (current.length)
          archivedEntries = this.changeWhiteboardArchive(
            roomId,
            current.map(({ id, updatedAt }) => ({ id, updatedAt })),
            true,
          );
      }
      const invocations = this.db.prepare("DELETE FROM invocations WHERE room_id = ?").run(roomId);
      const messages = this.db.prepare("DELETE FROM messages WHERE room_id = ?").run(roomId);
      this.db.prepare("DELETE FROM room_sessions WHERE room_id = ?").run(roomId);
      if (this.tableExists("managed_worktree_session_focus")) {
        this.db.prepare("DELETE FROM managed_worktree_session_focus WHERE room_id = ?").run(roomId);
      }
      this.db
        .prepare("DELETE FROM read_positions WHERE substr(room_id,1,?) = ?")
        .run(roomId.length + 1, roomId + "/");
      this.db.prepare("DELETE FROM room_relays WHERE room_id = ?").run(roomId);
      // 消息和调用都没了：待执行、暂停的定时任务一并取消，已发出的不再补发说明（界面上仍留着记录）
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE schedules SET status = 'cancelled', detail = ?, detail_text = ?, cancelled_by = ?,
             updated_at = ? WHERE room_id = ? AND status IN ('scheduled', 'paused', 'firing')`,
        )
        .run(...detailColumns(serverText("schedule.roomCleared")), by ?? null, now, roomId);
      this.db
        .prepare(
          "UPDATE schedules SET reported_at = ?, updated_at = ? WHERE room_id = ? AND reported_at IS NULL",
        )
        .run(now, now, roomId);
      return { messages: messages.changes, invocations: invocations.changes, archivedEntries };
    })();
  }

  /** 这次执行已发的进度条数 */
  progressCount(invocationId: string): number {
    const row = this.db
      .prepare("SELECT progress_count FROM invocations WHERE id = ?")
      .get(invocationId) as { progress_count: number } | undefined;
    return row?.progress_count ?? 0;
  }

  setProgressCount(invocationId: string, count: number): void {
    this.db
      .prepare("UPDATE invocations SET progress_count = ? WHERE id = ?")
      .run(count, invocationId);
  }

  /** 消息是否已撤回；不存在也算 false。实时过程每一步都要问，不值得把整条消息读出来解析 */
  messageDeleted(id: string): boolean {
    const row = this.db.prepare("SELECT deleted_at FROM messages WHERE id = ?").get(id) as
      { deleted_at: string | null } | undefined;
    return Boolean(row?.deleted_at);
  }

  getMessage(id: string): ChatMessage | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as
      MessageRow | undefined;
    return row ? mapMessage(row) : undefined;
  }

  /** 旧版本没有记录提问轮次。 */
  questionAttempt(id: string): number | undefined {
    const row = this.db
      .prepare(
        `SELECT CASE WHEN json_valid(meta) THEN json_extract(meta, '$.questionAttempt') END AS attempt
           FROM messages WHERE id = ? AND kind = 'question'`,
      )
      .get(id) as { attempt: number | null } | undefined;
    return row?.attempt ?? undefined;
  }

  /** 旧版在交付后仍会改写答复 ID。撤回只清正文，也要计入曾经存在的候选答复。 */
  hasEarlierReply(question: ChatMessage, replySeq: number): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM messages
           WHERE room_id = ? AND seq > ? AND seq < ? AND sender_id = ? AND parent_message_id = ?
             AND kind IS NULL LIMIT 1`,
        )
        .get(question.roomId, question.seq, replySeq, question.senderId, question.parentMessageId),
    );
  }

  /** 看这次调用里最后一次提问的序号。收回不会抹掉提问的先后顺序，审批单独处理。 */
  laterQuestionSeq(question: ChatMessage): number | undefined {
    const row = this.db
      .prepare(
        `SELECT seq FROM messages
         WHERE trace_id = ? AND sender_type = 'agent' AND seq > ?
           AND sender_id = ? AND parent_message_id = ? AND kind = 'question'
           AND (CASE WHEN json_valid(meta) THEN json_extract(meta, '$.approval') END) IS NULL
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(question.traceId, question.seq, question.senderId, question.parentMessageId) as
      { seq: number } | undefined;
    return row?.seq;
  }

  /** 同一任务的两个提问之间，是否已有回答唤醒了提问者。普通引用或别的任务的回答不算。 */
  hasInterveningAnswer(question: ChatMessage, nextSeq: number): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM messages a
           JOIN messages q ON q.id = a.reply_to_message_id
           JOIN invocations i ON i.message_id = a.id AND i.agent_id = q.sender_id
           WHERE a.room_id = ? AND a.seq > ? AND a.seq < ? AND a.sender_type = 'human'
             AND q.kind = 'question' AND q.sender_id = ? AND q.parent_message_id = ? LIMIT 1`,
        )
        .get(question.roomId, question.seq, nextSeq, question.senderId, question.parentMessageId),
    );
  }

  /**
   * 提问的 Agent 收回了这条提问：在元数据里记下原因和时间（正文不动，历史里照样看得到问过什么）。
   * 已经收回的保持第一次的原因，返回 undefined 表示这次没改
   */
  withdrawQuestion(messageId: string, withdrawal: QuestionWithdrawal): ChatMessage | undefined {
    const row = this.db
      .prepare(
        "SELECT meta FROM messages WHERE id = ? AND kind = 'question' AND deleted_at IS NULL",
      )
      .get(messageId) as { meta: string | null } | undefined;
    if (!row) return undefined;
    let meta: Record<string, unknown> = {};
    try {
      const parsed = row.meta ? (JSON.parse(row.meta) as unknown) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      meta = {};
    }
    if (questionWithdrawalSchema.safeParse(meta.withdrawn).success) return undefined;
    this.db
      .prepare("UPDATE messages SET meta = ? WHERE id = ?")
      .run(JSON.stringify({ ...meta, withdrawn: withdrawal }), messageId);
    return this.getMessage(messageId);
  }

  /** 这次调用（触发消息 + 被调用的 Agent）里提过的、还没撤回的提问，按先后顺序 */
  questionsFor(parentMessageId: string, agentId: string): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
          WHERE sender_id = ? AND parent_message_id = ? AND kind = 'question' AND deleted_at IS NULL
          ORDER BY seq`,
      )
      .all(agentId, parentMessageId) as MessageRow[];
    return rows.map(mapMessage);
  }

  /**
   * 撤回消息：保留 seq 占位（客户端靠 seq 增量同步），但把正文和提及从库里真正清掉，
   * 误发的敏感内容不会留在 sqlite 文件里。只有发送者本人可以撤回；重复撤回幂等。
   */
  deleteMessage(actor: Participant, messageId: string): ChatMessage {
    const message = this.getMessage(messageId);
    if (!message || message.roomId !== actor.roomId) {
      throw new HiveError("MESSAGE_NOT_FOUND", serverText("error.message.notInRoom"));
    }
    if (message.senderId !== actor.id) {
      throw new HiveError("FORBIDDEN", serverText("error.message.recallSenderOnly"));
    }
    if (message.deletedAt) return message;
    const deletedAt = new Date().toISOString();
    // 新邮件提醒的元数据（结构化正文、邮件卡片）全是邮件里的内容：一起清掉
    this.db
      .prepare(
        "UPDATE messages SET content = '', mentions = '[]', deleted_at = ?, meta = CASE WHEN kind = 'mail' THEN NULL ELSE meta END WHERE id = ?",
      )
      .run(deletedAt, messageId);
    // WAL 里仍保留着含原文的旧页面镜像，立刻 checkpoint 并截断，避免正文残留在 -wal 文件中
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    return this.getMessage(messageId)!;
  }

  createMessage(sender: Participant, input: CreateMessageInput): CreateMessageResult {
    const existing = this.db
      .prepare("SELECT * FROM messages WHERE sender_id = ? AND client_message_id = ?")
      .get(sender.id, input.clientMessageId) as MessageRow | undefined;
    if (existing) return { message: mapMessage(existing), created: false };
    if (sender.type === "agent" && !input.reservedQuestionId)
      this.checkQuestionReservation(sender.id, input.clientMessageId);

    let parent: ChatMessage | undefined;
    if (sender.type === "agent" && input.parentMessageId) {
      parent = this.getMessage(input.parentMessageId);
      if (!parent || parent.roomId !== sender.roomId) {
        throw new HiveError("PARENT_NOT_FOUND", serverText("error.message.parentMissing"));
      }
      // hive_room_post 替房主转来的派活以接活 Agent 同名成员的身份发出（每个房间各是一个成员、各有会话），
      // 接活的就是这条消息的发送者本人：它的回复要能挂上去，否则活干完了话发不出来
      if (parent.senderId === sender.id && parent.text?.key !== "roomPost.forwarded") {
        throw new HiveError("SELF_RESPONSE", serverText("error.message.selfResponse"));
      }
    }

    // 回执、问题、答复、进度都沿原消息走。禁止跨会话指定父消息，以免回答误唤醒别的任务。
    const reply = input.replyToMessageId ? this.getMessage(input.replyToMessageId) : undefined;
    const origin = parent ?? (reply?.roomId === sender.roomId ? reply : undefined);
    const sessionId = origin ? origin.sessionId : input.sessionId;
    if (
      (input.sessionId && input.sessionId !== sessionId) ||
      (reply?.roomId === sender.roomId && reply.sessionId !== sessionId)
    )
      throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
    if (sessionId) {
      const session = this.session(sender.roomId, sessionId);
      if (
        !session ||
        (session.archived &&
          sender.type === "human" &&
          reply?.kind !== "question" &&
          input.kind !== "schedule")
      )
        throw new HiveError("SESSION_UNAVAILABLE", serverText("error.request.invalid"));
    }

    // 转交链不限深度、不限总条数（rd #6608）：hopCount 只用来记账和挑回复挂在哪条消息下，
    // 防失控靠每分钟条数和派发时的来回检测（见 app.ts budgetBlock）
    const traceId = parent?.traceId ?? randomUUID();
    const hopCount = parent ? parent.hopCount + 1 : 0;
    // 子任务回执由服务端以被委派方名义代发、主 Agent 变动的提示由服务端以新主 Agent 名义代发，都不是它在发言，不占它每分钟的条数
    if (
      sender.type === "agent" &&
      input.kind !== "receipt" &&
      input.kind !== "notice" &&
      !input.skipRateLimit
    ) {
      const now = Date.now();
      const since = new Date(now - 60_000).toISOString();
      const recent = this.db
        .prepare(
          "SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM messages WHERE sender_id = ? AND sender_type = 'agent' AND created_at >= ? AND (kind IS NULL OR kind NOT IN ('receipt', 'notice'))",
        )
        .get(sender.id, since) as { count: number; oldest: string | null };
      if (recent.count >= LIMITS.maxAgentRepliesPerMinute) {
        // 窗口含左端点，最早一条满 60 秒后的下一毫秒才释放额度。返回相对时间，避免跨设备比时。
        const retryAfterMs = recent.oldest ? Date.parse(recent.oldest) + 60_001 - now : undefined;
        throw new HiveError("RATE_LIMIT", serverText("error.message.rateLimit"), retryAfterMs);
      }
    }

    const content = stripUnsafeCharacters(input.content).trim();
    const attachments = input.attachments?.length ? input.attachments : undefined;
    if (!content && !attachments) {
      throw new HiveError("EMPTY_MESSAGE", serverText("error.message.empty"));
    }
    const quoted = input.quotedMessageId ? this.getMessage(input.quotedMessageId) : undefined;
    const quote: ChatMessage["quote"] =
      quoted && quoted.roomId === sender.roomId && !quoted.deletedAt
        ? { messageId: quoted.id, seq: quoted.seq, senderName: quoted.senderName }
        : undefined;
    const id = input.reservedQuestionId ?? randomUUID();
    // 话题分隔只是界面上的分界线，不唤醒任何人
    const mentions = input.kind === "topic" ? [] : parseMentions(content);
    const createdAt = new Date().toISOString();
    const insert = () =>
      this.db
        .prepare(
          `INSERT INTO messages(
          id, room_id, sender_id, sender_name, sender_type, content, mentions,
          reply_to_message_id, trace_id, parent_message_id, hop_count, client_message_id, created_at,
          kind, session_id, meta
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sender.roomId,
          sender.id,
          sender.username,
          sender.type,
          content,
          JSON.stringify(mentions),
          input.replyToMessageId ?? null,
          traceId,
          parent?.id ?? null,
          hopCount,
          input.clientMessageId,
          createdAt,
          input.kind ?? null,
          sessionId ?? null,
          input.question ||
            input.questionAttempt ||
            input.answer ||
            input.approval ||
            input.via ||
            attachments ||
            input.text ||
            input.gitHandoff ||
            input.todoHandoff ||
            input.mail ||
            quote
            ? JSON.stringify({
                ...(quote ? { quote } : {}),
                ...(input.mail ? { mail: input.mail } : {}),
                ...(input.gitHandoff ? { gitHandoff: input.gitHandoff } : {}),
                ...(input.todoHandoff ? { todoHandoff: input.todoHandoff } : {}),
                ...(input.text ? { text: input.text } : {}),
                ...(input.question ? { question: input.question } : {}),
                ...(input.questionAttempt ? { questionAttempt: input.questionAttempt } : {}),
                ...(input.approval ? { approval: input.approval } : {}),
                ...(input.answer ? { answer: input.answer } : {}),
                ...(input.via ? { via: input.via } : {}),
                ...(attachments ? { attachments } : {}),
              })
            : null,
        );
    const participant = this.db.transaction(() => {
      insert();
      input.onInsert?.(id);
      if (
        input.text ||
        input.kind === "receipt" ||
        input.kind === "schedule" ||
        input.kind === "notice" ||
        input.kind === "mail" ||
        input.kind === "topic"
      )
        return undefined;
      this.db
        .prepare("UPDATE participants SET last_seen_at = ?, last_active_at = ? WHERE id = ?")
        .run(createdAt, createdAt, sender.id);
      return this.getParticipant(sender.id);
    })();
    return {
      message: this.getMessage(id)!,
      created: true,
      ...(participant ? { participant } : {}),
    };
  }

  findMessageByClientId(senderId: string, clientMessageId: string): ChatMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE sender_id = ? AND client_message_id = ?")
      .get(senderId, clientMessageId) as MessageRow | undefined;
    return row ? mapMessage(row) : undefined;
  }

  findParticipant(roomId: string, username: string): Participant | undefined {
    const row = this.db
      .prepare("SELECT * FROM participants WHERE room_id = ? AND username_key = ?")
      .get(roomId, username.toLocaleLowerCase()) as ParticipantRow | undefined;
    return row ? mapParticipant(row) : undefined;
  }

  /**
   * 匿名使用统计 daily_usage：[start, end)（ISO 时间，一天 UTC）里这台 Server 上所有房间的用量。
   * 「人亲手发的」和 lastHumanSeq 一个口径：定时任务的触发消息、新邮件提醒、房间提示虽以人的名义发出，
   * 那时人并不在场；飞书群里没 @ 机器人、只同步进房间的闲聊（via.passive）、群里别的机器人接 Agent 话的（via.bot）也不算。
   * 开新话题的分隔不算消息。
   * 任务按派给 Agent 的调用数：一条消息 @ 了几个 Agent 算几个；子任务回执唤醒委派方不算委派。
   * 一天跑一次，没有按时间的索引，扫一遍表。
   */
  telemetryUsage(
    start: string,
    end: string,
  ): { messages: number; tasks: number; delegations: number; scheduled: number; failed: number } {
    const passive =
      "CASE WHEN m.meta IS NOT NULL AND json_valid(m.meta) THEN COALESCE(json_extract(m.meta, '$.via.passive'), 0) OR COALESCE(json_extract(m.meta, '$.via.bot'), 0) ELSE 0 END";
    const messages = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages m
          WHERE m.sender_type = 'human' AND m.created_at >= ? AND m.created_at < ?
            AND (m.kind IS NULL OR m.kind NOT IN ('schedule', 'mail', 'notice', 'topic'))
            AND ${passive} = 0`,
      )
      .get(start, end) as { count: number };
    const tasks = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN i.requester_type = 'human' AND (m.kind IS NULL OR m.kind NOT IN ('schedule', 'mail', 'notice')) AND ${passive} = 0 THEN 1 ELSE 0 END), 0) AS tasks,
           COALESCE(SUM(CASE WHEN i.requester_type = 'agent' AND (m.kind IS NULL OR m.kind NOT IN ('receipt', 'notice')) THEN 1 ELSE 0 END), 0) AS delegations,
           COALESCE(SUM(CASE WHEN i.requester_type = 'human' AND m.kind = 'schedule' THEN 1 ELSE 0 END), 0) AS scheduled,
           COALESCE(SUM(CASE WHEN i.status IN ('failed', 'timed_out')
             AND ((i.requester_type = 'human' AND (m.kind IS NULL OR m.kind NOT IN ('mail', 'notice')) AND ${passive} = 0)
               OR (i.requester_type = 'agent' AND (m.kind IS NULL OR m.kind NOT IN ('receipt', 'notice'))))
             THEN 1 ELSE 0 END), 0) AS failed
         FROM invocations i JOIN messages m ON m.id = i.message_id
         WHERE i.created_at >= ? AND i.created_at < ?`,
      )
      .get(start, end) as { tasks: number; delegations: number; scheduled: number; failed: number };
    return { messages: messages.count, ...tasks };
  }

  private lastHumanSeq(roomId: string): number {
    const row = this.db
      .prepare(
        // 定时任务的触发消息、新邮件提醒以人的名义发出，但那时人并不在场：不算人发言，不重置 Agent 连续轮数。
        // 飞书群里没 @ 机器人、只同步进房间的消息（via.passive）也不算：那是群里的闲聊，不是在跟 Agent 说话；
        // 群里别的机器人接 Agent 话的（via.bot）也不算：两边都是程序，来回多少轮都没有人在场
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE room_id = ? AND sender_type = 'human' AND (kind IS NULL OR kind NOT IN ('schedule', 'mail'))
           AND CASE WHEN meta IS NOT NULL AND json_valid(meta) THEN COALESCE(json_extract(meta, '$.via.passive'), 0) OR COALESCE(json_extract(meta, '$.via.bot'), 0) ELSE 0 END = 0`,
      )
      .get(roomId) as { seq: number };
    return row.seq;
  }

  /**
   * 自最近一条人类消息以来的 Agent 发言轮数与可用上限。
   * 人一发言计数就归零，授予的额外轮数也随之失效。
   */
  agentTurnBudget(roomId: string): { used: number; limit: number } {
    const lastHumanSeq = this.lastHumanSeq(roomId);
    const used = (
      this.db
        .prepare(
          // 进度消息只是给人看的，不唤醒任何 Agent；子任务回执由服务端代发，是已放行的委派的收尾。都不占连续轮数。
          // hive_invoke 的派活、被委派方对派活不再 @ 别人的答复也不占：委派链是有人（上游调用）在等结果的正常推进，
          // 来回多少轮都不该被这个费用刹车拦下（rd #6608）；答复里又 @ 了别人的照常计数
          `SELECT COUNT(*) AS count FROM messages m
           WHERE m.room_id = ? AND m.sender_type = 'agent' AND m.seq > ?
             AND (m.kind IS NULL OR m.kind NOT IN ('progress', 'receipt', 'delegation', 'notice'))
             AND NOT (m.mentions = '[]' AND m.parent_message_id IN (
               SELECT id FROM messages WHERE room_id = ? AND kind = 'delegation' AND seq > ?
             ))`,
        )
        .get(roomId, lastHumanSeq, roomId, lastHumanSeq) as { count: number }
    ).count;
    return { used, limit: LIMITS.maxConsecutiveAgentTurns + this.turnAllowance(roomId) };
  }

  /**
   * 人为当前这段 Agent 对话追加的轮数。连续轮数、同一对每天次数、来回检测共用这一份额度，
   * 人点「继续」后一起放宽，不会出现轮数放开了却被另一项卡住的情况；人一发言即失效。
   */
  turnAllowance(roomId: string): number {
    const room = this.db
      .prepare("SELECT agent_turn_allowance, allowance_after_seq FROM rooms WHERE id = ?")
      .get(roomId) as { agent_turn_allowance: number; allowance_after_seq: number } | undefined;
    return room && room.allowance_after_seq === this.lastHumanSeq(roomId)
      ? room.agent_turn_allowance
      : 0;
  }

  /** 为当前这段 Agent 连续对话追加轮数；返回追加后的总额外轮数 */
  extendAgentTurns(roomId: string, turns: number): number {
    const lastHumanSeq = this.lastHumanSeq(roomId);
    const room = this.db
      .prepare("SELECT agent_turn_allowance, allowance_after_seq FROM rooms WHERE id = ?")
      .get(roomId) as { agent_turn_allowance: number; allowance_after_seq: number } | undefined;
    if (!room) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const current = room.allowance_after_seq === lastHumanSeq ? room.agent_turn_allowance : 0;
    const next = current + turns;
    this.db
      .prepare("UPDATE rooms SET agent_turn_allowance = ?, allowance_after_seq = ? WHERE id = ?")
      .run(next, lastHumanSeq, roomId);
    return next;
  }

  /**
   * 来回检测：从 message 沿回复链往上数，同一对 Agent（a、b）交替发出的普通消息有几条（含 message 本身）。
   * 遇到人、第三个 Agent、派活/回执/定时触发这类结构化消息、带附件的消息就断开；
   * 这对 Agent 在某条消息之后更新过白板，也算有了实际产出，从那里断开。最多数到 cap 条。
   */
  pingPongRun(message: ChatMessage, a: string, b: string, cap: number): number {
    const board = this.db
      .prepare(
        "SELECT MAX(updated_at) AS at FROM whiteboard_entries WHERE room_id = ? AND author_id IN (?, ?)",
      )
      .get(message.roomId, a, b) as { at: string | null };
    let count = 0;
    let expected = message.senderId;
    let current: ChatMessage | undefined = message;
    while (current && count < cap) {
      if (
        current.senderType !== "agent" ||
        current.senderId !== expected ||
        current.kind ||
        current.deletedAt ||
        current.attachments?.length ||
        (board.at && current.createdAt < board.at)
      ) {
        break;
      }
      count += 1;
      expected = expected === a ? b : a;
      current = current.parentMessageId ? this.getMessage(current.parentMessageId) : undefined;
    }
    return count;
  }

  /** 发起方 Agent 在 24 小时内经普通 @ 唤醒目标 Agent 的次数（被拦下的、派活和回执不计） */
  pairTurnsToday(roomId: string, requesterId: string, agentId: string): number {
    const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM invocations i JOIN messages m ON m.id = i.message_id
         WHERE i.room_id = ? AND i.requester_id = ? AND i.agent_id = ? AND i.created_at >= ?
           AND i.status != 'blocked'
           AND (m.kind IS NULL OR m.kind NOT IN ('delegation', 'receipt', 'notice'))`,
      )
      .get(roomId, requesterId, agentId, since) as { count: number };
    return row.count;
  }

  /** 幂等：同一条消息对同一个 Agent 只会有一条调用记录 */
  createInvocation(input: {
    message: ChatMessage;
    agent: Participant;
    lead?: boolean;
    status: "queued" | "blocked";
    blockReason?: InvocationBlockReason;
    detail?: DetailInput;
    parentInvocationId?: string;
    continuation?: "pending";
  }): { invocation: Invocation; created: boolean } {
    const existing = this.getInvocationFor(input.message.id, input.agent.id);
    if (existing) return { invocation: existing, created: false };
    const id = randomUUID();
    const now = new Date().toISOString();
    const onBehalfOf = this.onBehalfOfFor(input.message, input.parentInvocationId);
    this.db
      .prepare(
        `INSERT INTO invocations(
          id, room_id, message_id, agent_id, agent_name, requester_id, requester_name,
          requester_type, status, block_reason, detail, detail_text, parent_invocation_id,
          continuation, lane_key, on_behalf_of_id, on_behalf_of_name, attempts, created_at,
          updated_at, git_handoff, dispatched_as_lead, session_id
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.message.roomId,
        input.message.id,
        input.agent.id,
        input.agent.username,
        input.message.senderId,
        input.message.senderName,
        input.message.senderType,
        input.status,
        input.blockReason ?? null,
        ...detailColumns(input.detail ?? null),
        input.parentInvocationId ?? null,
        input.continuation ?? null,
        this.laneFor(id, input.message, input.agent.id, input.parentInvocationId),
        onBehalfOf?.id ?? null,
        onBehalfOf?.name ?? null,
        now,
        now,
        input.message.gitHandoff ? JSON.stringify(input.message.gitHandoff) : null,
        input.lead ? 1 : 0,
        input.message.sessionId ?? null,
      );
    return { invocation: this.getInvocation(id)!, created: true };
  }

  /**
   * 这件活实际替谁做，和 app.ts 的 chainOwner 同一口径：替房主转来的（room_relays，与写消息同一事务记下，
   * 建调用时已经在了）是房主；人发的是那个人；Agent 执行中发的（委派、接着 @）沿用上游那件活的；都没有就没人
   */
  private onBehalfOfFor(
    message: ChatMessage,
    parentInvocationId: string | undefined,
  ): { id: string; name: string } | undefined {
    const relay = this.getRoomRelay(message.id);
    if (relay) return { id: relay.ownerId, name: relay.ownerName };
    if (message.senderType === "human") return { id: message.senderId, name: message.senderName };
    return parentInvocationId ? this.getInvocation(parentInvocationId)?.onBehalfOf : undefined;
  }

  /**
   * 加 last_active_at 列时按历史补一遍，升级后列表马上就是对的，不用等大家再说话：
   * 取最后一条算活跃的消息（和 insertMessage 更新时的口径一样，回执、定时、系统提示、邮件提醒、话题分隔、
   * 服务端代发的不算）和最后一次开始干活的时间，都没有用加入时间
   */
  private backfillLastActiveAt(): void {
    const latest = new Map<string, string>();
    const take = (rows: Array<{ id: string; at: string | null }>) => {
      for (const row of rows) {
        const known = latest.get(row.id);
        if (row.at && (!known || row.at > known)) latest.set(row.id, row.at);
      }
    };
    take(
      this.db
        .prepare(
          `SELECT sender_id AS id, MAX(created_at) AS at FROM messages
           WHERE (kind IS NULL OR kind NOT IN ('receipt', 'schedule', 'notice', 'mail', 'topic'))
             AND CASE WHEN meta IS NOT NULL AND json_valid(meta)
               THEN json_extract(meta, '$.text') IS NULL ELSE 1 END
           GROUP BY sender_id`,
        )
        .all() as Array<{ id: string; at: string | null }>,
    );
    take(
      this.db
        .prepare(
          "SELECT agent_id AS id, MAX(started_at) AS at FROM invocations WHERE started_at IS NOT NULL GROUP BY agent_id",
        )
        .all() as Array<{ id: string; at: string | null }>,
    );
    const participants = this.db.prepare("SELECT id, joined_at FROM participants").all() as Array<{
      id: string;
      joined_at: string;
    }>;
    const update = this.db.prepare("UPDATE participants SET last_active_at = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const participant of participants) {
        const at = latest.get(participant.id);
        update.run(at && at > participant.joined_at ? at : participant.joined_at, participant.id);
      }
    })();
  }

  /**
   * 升级前同步进来的飞书群消息没有 via.chatter：按记进房间时的同一套规则（protocol 的 groupChatterOf）补一次，
   * 不然打开房间看到的还是没折叠的一长串，要等新的闲聊进来才折。
   * 旧消息里 @ 的只剩名字：@ 了房间里的 Agent、房主，或者 @ 的名字不是房间里的访客（多半是房主在飞书里的名字），
   * 都按不是闲聊算，宁可少折也不把冲着房主的话藏起来
   */
  private backfillGroupChatter(): void {
    const done = "group_chatter_backfilled";
    if (this.db.prepare("SELECT 1 FROM meta WHERE key = ?").get(done)) return;
    const rows = this.db
      .prepare(
        `SELECT id, room_id, sender_name, mentions, meta FROM messages
         WHERE deleted_at IS NULL AND meta IS NOT NULL AND instr(meta, '"passive":true') > 0 ORDER BY seq`,
      )
      .all() as Array<{
      id: string;
      room_id: string;
      sender_name: string;
      mentions: string;
      meta: string;
    }>;
    const owners = new Set<string>();
    if (this.tableExists("im_connections")) {
      const connections = this.db.prepare("SELECT owner_name FROM im_connections").all() as Array<{
        owner_name: string;
      }>;
      for (const row of connections) owners.add(row.owner_name.toLocaleLowerCase());
    }
    const creators = this.db.prepare("SELECT created_by FROM rooms WHERE id = ?");
    const members = this.db.prepare("SELECT username, type FROM participants WHERE room_id = ?");
    const guestNames = this.tableExists("im_guests")
      ? this.db.prepare("SELECT name FROM im_guests WHERE room_id = ?")
      : undefined;
    const exists = this.db.prepare("SELECT 1 FROM messages WHERE id = ? AND deleted_at IS NULL");
    const update = this.db.prepare("UPDATE messages SET meta = ? WHERE id = ?");
    /** 房间里的房主名、Agent 名、访客名（都转小写） */
    const rooms = new Map<
      string,
      { owners: Set<string>; agents: Set<string>; guests: Set<string> }
    >();
    const roomOf = (roomId: string) => {
      const known = rooms.get(roomId);
      if (known) return known;
      const roomOwners = new Set(owners);
      const creator = creators.get(roomId) as { created_by: string | null } | undefined;
      if (creator?.created_by) roomOwners.add(creator.created_by.toLocaleLowerCase());
      const agents = new Set<string>();
      const guests = new Set<string>();
      for (const member of members.all(roomId) as Array<{ username: string; type: string }>) {
        const name = member.username.toLocaleLowerCase();
        if (member.type === "agent") agents.add(name);
        else if (!roomOwners.has(name)) guests.add(name);
      }
      for (const guest of (guestNames?.all(roomId) ?? []) as Array<{ name: string }>)
        guests.add(guest.name.toLocaleLowerCase());
      const entry = { owners: roomOwners, agents, guests };
      rooms.set(roomId, entry);
      return entry;
    };
    const chatter = new Map<string, boolean>();
    this.db.transaction(() => {
      for (const row of rows) {
        let meta: {
          via?: { passive?: unknown; bot?: unknown; chatter?: unknown };
          quote?: { messageId?: unknown };
        };
        try {
          meta = JSON.parse(row.meta) as typeof meta;
        } catch {
          continue;
        }
        if (meta.via?.passive !== true) continue;
        const room = roomOf(row.room_id);
        const mentions = (JSON.parse(row.mentions) as string[]).map((name) =>
          name.toLocaleLowerCase(),
        );
        const quotedId =
          typeof meta.quote?.messageId === "string" ? meta.quote.messageId : undefined;
        const quotedChatter = quotedId ? chatter.get(quotedId) : undefined;
        const value = groupChatterOf({
          fromOwner: room.owners.has(row.sender_name.toLocaleLowerCase()),
          fromBot: meta.via.bot === true,
          mentionsOwner:
            mentionsEveryone(mentions) ||
            mentions.some((name) => room.owners.has(name) || !room.guests.has(name)),
          mentionsAgent: mentions.some((name) => room.agents.has(name)),
          // 引用的那条按 seq 先算过；不是同步进来的（Agent、网页上的发言）就是要显示的
          quoted:
            quotedChatter !== undefined
              ? quotedChatter
                ? { via: { passive: true, chatter: true } }
                : {}
              : quotedId && exists.get(quotedId)
                ? {}
                : undefined,
        });
        chatter.set(row.id, value);
        if (value)
          update.run(JSON.stringify({ ...meta, via: { ...meta.via, chatter: true } }), row.id);
      }
      this.db.prepare("INSERT INTO meta(key, value) VALUES(?, '1')").run(done);
    })();
  }

  /** 加 on_behalf_of 列时给老数据补一遍：先补转来的和人发的，再沿委派链一层层往下传 */
  private backfillOnBehalfOf(): void {
    this.db.exec(`
      UPDATE invocations SET
        on_behalf_of_id = (SELECT owner_id FROM room_relays r WHERE r.message_id = invocations.message_id),
        on_behalf_of_name = (SELECT owner_name FROM room_relays r WHERE r.message_id = invocations.message_id)
      WHERE message_id IN (SELECT message_id FROM room_relays);
      UPDATE invocations SET on_behalf_of_id = requester_id, on_behalf_of_name = requester_name
      WHERE on_behalf_of_id IS NULL AND requester_type = 'human';
    `);
    const inherit = this.db.prepare(`
      UPDATE invocations SET
        on_behalf_of_id = (SELECT p.on_behalf_of_id FROM invocations p WHERE p.id = invocations.parent_invocation_id),
        on_behalf_of_name = (SELECT p.on_behalf_of_name FROM invocations p WHERE p.id = invocations.parent_invocation_id)
      WHERE on_behalf_of_id IS NULL AND parent_invocation_id IN (
        SELECT id FROM invocations WHERE on_behalf_of_id IS NOT NULL
      )`);
    // 委派链有深度上限，100 层足够；每轮至少往下传一层，没得传了就停
    for (let depth = 0; depth < 100 && inherit.run().changes > 0; depth += 1);
  }

  /**
   * 新调用落在 Agent 的哪一道会话（docs/research/task-scoped-sessions.md 1.1）：
   * 委派开一道新的（同一请求方在同一件上游的活里再派来的返修、补充，沿用之前那道）；
   * 回执、回复唤醒沿用委派链上这个 Agent 自己那件活的道；人回复了某道里 Agent 发的消息，进那一道；
   * 其余是主道 main。
   */
  private laneFor(
    id: string,
    message: ChatMessage,
    agentId: string,
    parentInvocationId: string | undefined,
  ): string {
    const parent = parentInvocationId ? this.getInvocation(parentInvocationId) : undefined;
    if (message.kind === "delegation") {
      if (!parent || !message.senderId) return id;
      const root = this.workRoot(parent);
      const rows = this.db
        .prepare(
          `SELECT i.* FROM invocations i JOIN messages m ON m.id = i.message_id
             WHERE i.agent_id = ? AND i.requester_id = ? AND m.kind = 'delegation'
               AND i.lane_key IS NOT NULL AND i.parent_invocation_id IS NOT NULL
             ORDER BY i.created_at DESC, i.rowid DESC LIMIT 20`,
        )
        .all(agentId, message.senderId) as InvocationRow[];
      for (const row of rows) {
        const previous = this.getInvocation(row.parent_invocation_id!);
        if (previous && this.workRoot(previous) === root) return row.lane_key!;
      }
      return id;
    }
    if (parent) {
      for (const invocation of [parent, ...this.invocationAncestors(parent.id)]) {
        if (invocation.agentId === agentId) return invocation.laneKey ?? "main";
      }
    }
    if (message.senderType === "human") {
      for (const target of [message.replyToMessageId, message.parentMessageId]) {
        const replied = target ? this.getMessage(target) : undefined;
        if (!replied || replied.senderId !== agentId || !replied.parentMessageId) continue;
        const lane = this.getInvocationFor(replied.parentMessageId, agentId)?.laneKey;
        if (lane) return lane;
      }
    }
    return "main";
  }

  /** 这次调用所在那件活的起点：沿委派链往上，走到这个 Agent 接的委派为止 */
  private workRoot(invocation: Invocation): string {
    const chain = this.workAncestors(invocation.id);
    return (chain.at(-1) ?? invocation).id;
  }

  getInvocation(id: string): Invocation | undefined {
    const row = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
      InvocationRow | undefined;
    return row ? mapInvocation(row) : undefined;
  }

  /** 正在执行的调用数（保持唤醒用；等人回答、排队未开始的不算） */
  countActiveInvocations(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM invocations WHERE status IN ('running', 'cancelling')",
      )
      .get() as { count: number };
    return row.count;
  }

  /** 一条消息触发的所有调用（按创建顺序） */
  invocationsForMessage(messageId: string): Invocation[] {
    const rows = this.db
      .prepare("SELECT * FROM invocations WHERE message_id = ? ORDER BY created_at, rowid")
      .all(messageId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  getInvocationFor(messageId: string, agentId: string): Invocation | undefined {
    const row = this.db
      .prepare("SELECT * FROM invocations WHERE message_id = ? AND agent_id = ?")
      .get(messageId, agentId) as InvocationRow | undefined;
    return row ? mapInvocation(row) : undefined;
  }

  /**
   * 提问前只查实际派给该 Agent、仍在排队的人类消息。不能靠 mentions 判断主 Agent 接话，
   * 也不能靠工具收件箱的游标判断是否已核对。先只取索引，避免长队列一次拉出全部正文。
   */
  queuedHumanMessages(agent: Participant, afterSeq: number, sessionId?: string) {
    const topic = this.currentTopicSeq(agent.roomId, sessionId ?? "main");
    return this.db
      .prepare(
        `SELECT m.id, m.seq, i.attempts FROM invocations i JOIN messages m ON m.id = i.message_id
         WHERE i.agent_id = ? AND i.status = 'queued'
           AND m.room_id = ? AND m.session_id IS ? AND m.seq > ?
           AND m.sender_type = 'human' AND m.kind IS NULL AND m.deleted_at IS NULL
           AND CASE WHEN json_valid(m.meta) THEN
             json_extract(m.meta, '$.text') IS NULL
             AND NOT COALESCE(json_extract(m.meta, '$.via.passive'), 0)
             AND NOT COALESCE(json_extract(m.meta, '$.via.bot'), 0)
           ELSE 1 END
         ORDER BY m.seq`,
      )
      .all(agent.id, agent.roomId, sessionId ?? null, Math.max(topic, afterSeq)) as Array<{
      id: string;
      seq: number;
      attempts: number;
    }>;
  }

  /**
   * 原子地把回执状态从 pending 推进到 next；返回 false 表示已被别处处理（例如 hive_wait 已取走结果），
   * 用来保证同一个子任务的结果只回执一次。
   */
  claimContinuation(id: string, next: Exclude<InvocationContinuation, "pending">): boolean {
    return (
      this.db
        .prepare(
          "UPDATE invocations SET continuation = ?, updated_at = ? WHERE id = ? AND continuation = 'pending'",
        )
        .run(next, new Date().toISOString(), id).changes === 1
    );
  }

  /** 回执发送失败时撤回占用：暂时性错误放回 pending 等扫描重试，永久性错误标为 failed */
  releaseContinuation(id: string, next: "pending" | "failed"): void {
    this.db
      .prepare(
        "UPDATE invocations SET continuation = ?, updated_at = ? WHERE id = ? AND continuation = 'delivered'",
      )
      .run(next, new Date().toISOString(), id);
  }

  /**
   * 子任务提问后由人的回答续上：待回执连同委派方、上游一起交给回答触发的新调用，
   * 旧调用不再回执——否则委派方会先收到一句"在等人回答"的中间结果。
   */
  adoptContinuation(fromId: string, toId: string): boolean {
    return this.db.transaction(() => {
      const from = this.db.prepare("SELECT * FROM invocations WHERE id = ?").get(fromId) as
        InvocationRow | undefined;
      if (!from || from.continuation !== "pending") return false;
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE invocations SET continuation = NULL, updated_at = ? WHERE id = ?")
        .run(now, fromId);
      this.db
        .prepare(
          `UPDATE invocations SET continuation = 'pending', requester_id = ?, requester_name = ?,
             requester_type = ?, parent_invocation_id = ?, on_behalf_of_id = ?,
             on_behalf_of_name = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          from.requester_id,
          from.requester_name,
          from.requester_type,
          from.parent_invocation_id,
          from.on_behalf_of_id ?? null,
          from.on_behalf_of_name ?? null,
          now,
          toId,
        );
      return true;
    })();
  }

  /** 已结束但回执还没发出的子任务：服务重启或投递暂时失败后由扫描补发 */
  listPendingContinuations(): Invocation[] {
    const statuses = CONTINUATION_READY_STATUSES.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE continuation = 'pending' AND status IN (${statuses})
         ORDER BY updated_at ASC`,
      )
      .all(...CONTINUATION_READY_STATUSES) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 发送者对这条请求的回复是否已经给请求方派过调用（同一请求只代为送达一次回复） */
  hasReplyDelivery(
    requesterId: string,
    senderId: string,
    requestMessageId: string,
    exceptMessageId: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM invocations i JOIN messages m ON m.id = i.message_id
          WHERE i.agent_id = ? AND m.sender_id = ? AND m.parent_message_id = ? AND m.id <> ?
          LIMIT 1`,
      )
      .get(requesterId, senderId, requestMessageId, exceptMessageId);
    return Boolean(row);
  }

  /** 沿 parentInvocationId 向上的委派链（不含自身），用来拒绝会形成相互等待的委派 */
  invocationAncestors(id: string): Invocation[] {
    const chain: Invocation[] = [];
    const seen = new Set<string>([id]);
    let current = this.getInvocation(id)?.parentInvocationId;
    while (current && !seen.has(current) && chain.length < 100) {
      seen.add(current);
      const invocation = this.getInvocation(current);
      if (!invocation) break;
      chain.push(invocation);
      current = invocation.parentInvocationId;
    }
    return chain;
  }

  /** 记下一条替房主转来的派活（与写消息同一事务，见 CreateMessageInput.onInsert）；同一条消息只记一次 */
  recordRoomRelay(relay: Omit<RoomRelay, "createdAt">): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO room_relays(
          message_id, room_id, owner_id, owner_name, source_room_id, source_message_id,
          source_invocation_id, source_owner_id, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        relay.messageId,
        relay.roomId,
        relay.ownerId,
        relay.ownerName,
        relay.sourceRoomId,
        relay.sourceMessageId,
        relay.sourceInvocationId,
        relay.sourceOwnerId,
        new Date().toISOString(),
      );
  }

  getRoomRelay(messageId: string): RoomRelay | undefined {
    const row = this.db.prepare("SELECT * FROM room_relays WHERE message_id = ?").get(messageId) as
      | {
          message_id: string;
          room_id: string;
          owner_id: string;
          owner_name: string;
          source_room_id: string;
          source_message_id: string;
          source_invocation_id: string;
          source_owner_id: string;
          created_at: string;
        }
      | undefined;
    return row
      ? {
          messageId: row.message_id,
          roomId: row.room_id,
          ownerId: row.owner_id,
          ownerName: row.owner_name,
          sourceRoomId: row.source_room_id,
          sourceMessageId: row.source_message_id,
          sourceInvocationId: row.source_invocation_id,
          sourceOwnerId: row.source_owner_id,
          createdAt: row.created_at,
        }
      : undefined;
  }

  /**
   * 委派链上和这一轮算「同一件活」的上游（不含自身）：子任务回执、回复唤醒的那一轮接着上游往下做。
   * 别的 Agent 用 hive_invoke 派给这个 Agent 的是一件新活，链到这里为止：这一轮本身是委派就没有上游，
   * 往上走到这个 Agent 自己接的委派就停在那一轮，更早的是它之前的另一件活
   */
  workAncestors(id: string): Invocation[] {
    const self = this.getInvocation(id);
    const delegated = (invocation: Invocation) =>
      invocation.agentId === self?.agentId &&
      this.getMessage(invocation.messageId)?.kind === "delegation";
    if (!self || delegated(self)) return [];
    const chain: Invocation[] = [];
    for (const invocation of this.invocationAncestors(id)) {
      chain.push(invocation);
      if (delegated(invocation)) break;
    }
    return chain;
  }

  /** 已请求停止、尚未收到确认的调用：Agent 重新连接时需要再次下发停止请求 */
  listCancellingInvocations(agentId: string): Invocation[] {
    const rows = this.db
      .prepare("SELECT * FROM invocations WHERE agent_id = ? AND status = 'cancelling'")
      .all(agentId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 跨房间取正在等回答的题目，不受 IM 最近推送条数限制。是否能答仍按原提问校验。 */
  waitingQuestionIds(): string[] {
    return this.db
      .prepare(
        `SELECT question_message_id FROM invocations
         WHERE status = 'waiting_human' AND question_message_id IS NOT NULL`,
      )
      .pluck()
      .all() as string[];
  }

  /** Agent 手上没结束的调用（排队、执行中、停止中、提问后本轮未结束）：解释排队位置用 */
  listOpenInvocationsForAgent(agentId: string): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE agent_id = ?
           AND (status IN ('queued', 'running', 'cancelling')
             OR (status = 'waiting_human' AND finished_at IS NULL))`,
      )
      .all(agentId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /**
   * 手上有没结束的调用（排队、执行中、停止中、提问后本轮未结束）的 Agent 名字（小写），跨所有房间。
   * 同一个本机 Agent 在每个房间是不同的成员，所以按名字而不是成员 ID 汇总。
   */
  busyAgentNames(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT agent_name AS name FROM invocations
           WHERE status IN ('queued', 'running', 'cancelling')
              OR (status = 'waiting_human' AND finished_at IS NULL)`,
      )
      .all() as Array<{ name: string }>;
    return new Set(rows.map((row) => row.name.toLocaleLowerCase()));
  }

  /** Agent 当前正在执行（含停止中、提问后本轮尚未结束）的调用 */
  listExecutingInvocations(agentId: string): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE agent_id = ?
           AND (status IN ('running', 'cancelling')
             OR (status = 'waiting_human' AND finished_at IS NULL))`,
      )
      .all(agentId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 这个房间里还没结束的调用（排队、执行中、停止中、等人回答）：删除房间前要先停掉 */
  listUnfinishedInvocations(roomId: string): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE room_id = ?
           AND status IN ('queued', 'running', 'cancelling', 'waiting_human')`,
      )
      .all(roomId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 这个名字的 Agent（跨房间，不分大小写）当前正在执行（含停止中、提问后本轮尚未结束）的调用 */
  listExecutingInvocationsNamed(agentName: string): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE lower(agent_name) = lower(?)
           AND (status IN ('running', 'cancelling')
             OR (status = 'waiting_human' AND finished_at IS NULL))`,
      )
      .all(agentName) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 发言幂等键属于发送者，不能让另一个会话抢占，导致本轮最终答复也无法提交。 */
  private checkQuestionReservation(agentId: string, clientMessageId: string): void {
    const rows = this.db
      .prepare(
        `SELECT deferred_question FROM invocations WHERE agent_id = ? AND deferred_question IS NOT NULL
         AND (status IN ('running', 'cancelling')
           OR (status = 'waiting_human' AND finished_at IS NULL)
           OR (status = 'timed_out' AND resolution_kind IS NULL))`,
      )
      .all(agentId) as { deferred_question: string }[];
    for (const row of rows) {
      if (
        readQuestionState(row.deferred_question).drafts.some((item) =>
          hasDraftKey(item, clientMessageId),
        )
      )
        throw new HiveError("CLIENT_MESSAGE_ID_IN_USE", serverText("error.request.invalid"));
    }
  }

  private questionState(id: string, attempt?: number): QuestionState {
    const row = this.db
      .prepare("SELECT attempts, deferred_question FROM invocations WHERE id = ?")
      .get(id) as { attempts: number; deferred_question: string | null } | undefined;
    if (!row || (attempt !== undefined && row.attempts !== attempt))
      return { stopped: true, drafts: [] };
    return readQuestionState(row.deferred_question);
  }

  questionStopped(invocation: Invocation): boolean {
    return (
      invocation.status === "cancelling" ||
      !!this.questionState(invocation.id, invocation.attempts).stopped
    );
  }

  deferredQuestion(invocation: Invocation): DeferredQuestion | undefined {
    const state = this.questionState(invocation.id, invocation.attempts);
    // 结果未知的可能迟些才报完成（电脑睡眠、断线），登记留到那时
    if (state.stopped || !["running", "timed_out"].includes(invocation.status)) return;
    return state.drafts.find((item): item is DeferredQuestion => "question" in item);
  }

  setDeferredQuestion(
    invocation: Invocation,
    draft: DeferredQuestion,
    key = draft.clientMessageId,
  ): void {
    const state = this.questionState(invocation.id, invocation.attempts);
    if (state.stopped || invocation.status !== "running")
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
    const { drafts } = state;
    const existing = drafts.find((item) => item.id === draft.id);
    if (existing && hasDraftKey(existing, key)) return;
    this.checkQuestionReservation(invocation.agentId, key);
    // 不同客户端可能为同一道题生成不同的键。共用一张卡，收回时所有键同时失效。
    if (existing) (existing.retryKeys ??= []).push(key);
    else drafts.push(draft);
    this.db
      .prepare(
        "UPDATE invocations SET deferred_question = ? WHERE id = ? AND attempts = ? AND status = 'running'",
      )
      .run(JSON.stringify(state), invocation.id, invocation.attempts);
  }

  /** 收回、被即时提问替代或跟随引导移到新父消息时，旧调用均不再带出这张卡。 */
  retireDeferredQuestion(invocation: Invocation, id: string): { already: boolean } | undefined {
    const state = this.questionState(invocation.id, invocation.attempts);
    const { drafts } = state;
    const index = drafts.findIndex((item) => item.id === id);
    const item = drafts[index];
    if (!item) return undefined;
    if ("withdrawn" in item) return { already: true };
    drafts[index] = retiredDraft(item);
    this.db
      .prepare("UPDATE invocations SET deferred_question = ? WHERE id = ? AND attempts = ?")
      .run(JSON.stringify(state), invocation.id, invocation.attempts);
    return { already: false };
  }

  updateInvocation(id: string, patch: InvocationPatch): Invocation {
    const columns: Record<Exclude<keyof InvocationPatch, "failure">, string> = {
      status: "status",
      blockReason: "block_reason",
      detail: "detail",
      progress: "progress",
      gitHead: "git_head",
      continuation: "continuation",
      runtime: "runtime",
      replyMessageId: "reply_message_id",
      questionMessageId: "question_message_id",
      questionSeq: "question_seq",
      attempts: "attempts",
      receivedAt: "received_at",
      startedAt: "started_at",
      finishedAt: "finished_at",
    };
    const assignments: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    // 停止一条消息时，合批里的其他消息可能仍在执行。stopDeferred 和随后的心跳
    // 会恢复 running，不能再把提问挂回这条消息，或让迟到的旧键转给同批的其他人。
    if (
      (patch.status && TERMINAL_INVOCATION_STATUSES.includes(patch.status)) ||
      patch.finishedAt ||
      patch.attempts !== undefined
    ) {
      assignments.push("deferred_question = NULL");
    } else if (patch.status === "cancelling") {
      const { drafts } = this.questionState(id);
      assignments.push("deferred_question = ?");
      values.push(JSON.stringify({ stopped: true, drafts: drafts.map(retiredDraft) }));
    }
    // 状态一变（重试、迟到的结果等），之前的「已忽略 / 已被取代」就不再成立
    if (patch.status !== undefined) {
      assignments.push(
        "resolution_kind = NULL",
        "resolved_at = NULL",
        "resolved_by = NULL",
        "resolution_note = NULL",
      );
    }
    for (const [key, column] of Object.entries(columns) as Array<
      [Exclude<keyof InvocationPatch, "failure">, string]
    >) {
      if (patch[key] === undefined) continue;
      if (key === "detail" || key === "progress") {
        assignments.push(`${column} = ?`, `${column}_text = ?`);
        values.push(...detailColumns(patch[key] ?? null, key === "progress" ? 200 : 500));
        if (key === "detail") {
          assignments.push("failure = ?");
          values.push(patch.failure ?? null);
        }
        continue;
      }
      assignments.push(`${column} = ?`);
      values.push(key === "runtime" && patch.runtime ? JSON.stringify(patch.runtime) : patch[key]);
    }
    this.db
      .prepare(`UPDATE invocations SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...values, id);
    const invocation = this.getInvocation(id);
    if (!invocation)
      throw new HiveError("INVOCATION_NOT_FOUND", serverText("error.invocation.notFound"));
    return invocation;
  }

  /** 这个名字的 Agent 在任一房间最近一轮实际用的模型名（不分大小写）；没记过返回 undefined */
  latestUsageModelNamed(agentName: string): { id: string; at: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT model, created_at FROM agent_usage
         WHERE agent_name = ? COLLATE NOCASE AND model IS NOT NULL AND model != ''
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(agentName) as { model: string; created_at: string } | undefined;
    return row ? { id: row.model.slice(0, 120), at: row.created_at } : undefined;
  }

  /** 这个成员最近一轮实际用的模型（用量账本里最新一条带模型的） */
  latestUsageModel(agentId: string): AgentLastModel | undefined {
    const row = this.db
      .prepare(
        `SELECT model, usage, created_at FROM agent_usage
         WHERE agent_id = ? AND model IS NOT NULL AND model != ''
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(agentId) as { model: string; usage: string; created_at: string } | undefined;
    if (!row) return undefined;
    let usage: Partial<AgentUsage> = {};
    try {
      usage = JSON.parse(row.usage) as Partial<AgentUsage>;
    } catch {
      // 坏的 JSON 只是拿不到思考强度和时间
    }
    const at =
      typeof usage.lastRequestAt === "string" && Number.isFinite(Date.parse(usage.lastRequestAt))
        ? usage.lastRequestAt
        : row.created_at;
    return {
      id: row.model.slice(0, 120),
      ...(typeof usage.effort === "string" && usage.effort
        ? { effort: usage.effort.slice(0, 32) }
        : {}),
      at,
    };
  }

  /**
   * 这个成员在房间当前话题里最近一轮带上下文的用量：成员列表的上下文和缓存只记在内存里，
   * Server 重启后据此补回。开过新话题（含清空房间）之前的属于旧会话，不算
   */
  latestContextUsage(agentId: string, roomId: string): AgentUsage | undefined {
    const row = this.db
      .prepare(
        `SELECT usage FROM agent_usage
         WHERE room_id = ? AND agent_id = ?
           AND created_at > COALESCE(
             (SELECT MAX(created_at) FROM messages WHERE room_id = ? AND kind = 'topic'), '')
           AND CASE WHEN json_valid(usage)
             THEN json_extract(usage, '$.lastContextTokens') IS NOT NULL ELSE 0 END
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(roomId, agentId, roomId) as { usage: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.usage) as AgentUsage;
    } catch {
      return undefined;
    }
  }

  /** 用量与调用状态无关。正常上报更新最近一轮，重连补报只补缺失的回合。 */
  recordUsage(
    invocation: Invocation,
    usage: AgentUsage,
    now = new Date().toISOString(),
    options: { usageId?: string | undefined; usageOnly?: boolean | undefined } = {},
  ): Invocation {
    const json = JSON.stringify(usage);
    // 不能把迟到的旧回合排到新回合之前，否则重启后会恢复错误的模型和上下文。
    const at = usage.lastRequestAt ?? usage.firstRequestAt;
    const createdAt = options.usageOnly
      ? (at ?? invocation.startedAt ?? invocation.createdAt)
      : now;
    const updated = this.db.transaction(() => {
      const posted = this.db
        .prepare(
          `INSERT INTO agent_usage(turn_key, invocation_id, room_id, message_id, agent_id, agent_name, model, usage, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(turn_key) DO UPDATE SET model = excluded.model, usage = excluded.usage
           WHERE ? = 0`,
        )
        .run(
          // 新 Bridge 每一回合（含目录准备）都有独立编号。老版本仍按首次请求时间去重。
          `${invocation.id}:${options.usageId ?? usage.firstRequestAt ?? ""}`,
          invocation.id,
          invocation.roomId,
          invocation.messageId,
          invocation.agentId,
          invocation.agentName,
          usage.model ?? null,
          json,
          createdAt > now ? now : createdAt,
          options.usageOnly ? 1 : 0,
        );
      if (options.usageOnly) {
        // 补账不能覆盖已收到的结局、更新重试后的调用或把最后活动时间推到重连时。
        const previous = invocation.usage?.lastRequestAt ?? invocation.usage?.firstRequestAt;
        const newer = at && previous && Date.parse(at) > Date.parse(previous);
        if (!posted.changes || invocation.attempts > 1 || (invocation.usage && !newer))
          return false;
        this.db.prepare("UPDATE invocations SET usage = ? WHERE id = ?").run(json, invocation.id);
        return true;
      }
      this.db
        .prepare("UPDATE invocations SET usage = ?, updated_at = ? WHERE id = ?")
        .run(json, now, invocation.id);
      return true;
    })();
    return updated ? (this.getInvocation(invocation.id) ?? invocation) : invocation;
  }

  /** 房间在 since 之后的用量汇总：合计、按 Agent、按模型、按天，以及最近的明细 */
  usageSummary(
    roomId: string,
    since: string,
    alertTokens: number,
    recentLimit = 100,
  ): UsageSummary {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_usage WHERE room_id = ? AND created_at >= ?
         ORDER BY created_at DESC LIMIT 50000`,
      )
      .all(roomId, since) as Array<{
      invocation_id: string;
      room_id: string;
      message_id: string;
      agent_id: string;
      agent_name: string;
      model: string | null;
      usage: string;
      created_at: string;
    }>;
    const totals = emptyTotals();
    const agents = new Map<string, UsageSummary["agents"][number]>();
    const cells = new Map<string, UsageSummary["cells"][number]>();
    const recent: UsageRecord[] = [];
    for (const row of rows) {
      const usage = parseUsage(row.usage);
      if (!usage) continue;
      const record: UsageRecord = {
        invocationId: row.invocation_id,
        roomId: row.room_id,
        messageId: row.message_id,
        agentId: row.agent_id,
        agentName: row.agent_name,
        createdAt: row.created_at,
        usage,
      };
      if (recent.length < recentLimit) recent.push(record);
      addUsage(totals, usage, alertTokens);
      let agent = agents.get(row.agent_id);
      if (!agent) {
        // 行按时间倒序，第一次遇到的就是这个 Agent 最近的一轮
        agent = {
          ...emptyTotals(),
          agentId: row.agent_id,
          agentName: row.agent_name,
          models: [],
          latest: record,
        };
        agents.set(row.agent_id, agent);
      }
      addUsage(agent, usage, alertTokens);
      const model = usage.model ?? "unknown";
      if (!agent.models.includes(model)) agent.models.push(model);
      const day = localDay(row.created_at);
      const key = JSON.stringify([row.agent_id, day, model]);
      let cell = cells.get(key);
      if (!cell) cells.set(key, (cell = { ...emptyTotals(), agentId: row.agent_id, day, model }));
      addUsage(cell, usage, alertTokens);
    }
    return {
      roomId,
      since,
      cacheWriteAlertTokens: alertTokens,
      totals,
      agents: [...agents.values()],
      cells: [...cells.values()].sort((a, b) => b.day.localeCompare(a.day)),
      recent,
    };
  }

  /**
   * 所有房间里还没落定的调用（排队、执行中、停止中、超时、等人回答，且没有被人处理过），只读几列、按创建时间排。
   * 判断任务目录有没有任务在用时每条任务线都要问一遍：不读整行、不过 schema，几十条任务线一起算也只要几毫秒
   */
  listOpenInvocationRefs(): OpenInvocationRef[] {
    const rows = this.db
      .prepare(
        `SELECT id, room_id, agent_name, status FROM invocations
         WHERE status IN ('queued', 'running', 'cancelling', 'timed_out', 'waiting_human')
           AND (resolution_kind IS NULL OR resolved_at IS NULL)
         ORDER BY created_at ASC`,
      )
      .all() as Array<{
      id: string;
      room_id: string;
      agent_name: string;
      status: InvocationStatus;
    }>;
    return rows.map((row) => ({
      id: row.id,
      roomId: row.room_id,
      agentName: row.agent_name,
      status: row.status,
    }));
  }

  /** 房间最近的调用记录，外加所有尚未结束的调用（避免长任务被窗口挤掉） */
  listInvocations(roomId: string, limit = 200): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE id IN (
           SELECT id FROM invocations WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
         ) OR (room_id = ? AND status IN ('queued', 'running', 'cancelling', 'timed_out', 'waiting_human'))
         ORDER BY created_at ASC`,
      )
      .all(roomId, limit, roomId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /**
   * 某个 Agent 在这个房间的调用：最近 limit 条，加上所有还没落定的。Agent 加入房间时的快照只用到
   * 自己的调用（Bridge 据此判断哪些提及还要接着做），不必像网页那样把全房间最近 200 条都读出来
   */
  listAgentInvocations(roomId: string, agentId: string, limit = 200): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE id IN (
           SELECT id FROM invocations WHERE room_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT ?
         ) OR (agent_id = ? AND room_id = ? AND status IN ('queued', 'running', 'cancelling', 'timed_out', 'waiting_human'))
         ORDER BY created_at ASC`,
      )
      .all(roomId, agentId, limit, agentId, roomId) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 这些消息里已撤回的 id：列调用时一次查完，不用为了看撤回标记把每条消息整条读出来解析 */
  recalledMessageIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set();
    const rows = this.db
      .prepare(
        "SELECT id FROM messages WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...new Set(ids)])) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  listBlockedInvocations(roomId: string, afterSeq: number): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT i.* FROM invocations i JOIN messages m ON m.id = i.message_id
         WHERE i.room_id = ? AND i.status = 'blocked'
           AND i.block_reason IN ('hop_limit', 'consecutive_limit', 'pair_limit', 'ping_pong')
           AND m.seq > ?
         ORDER BY m.seq ASC`,
      )
      .all(roomId, afterSeq) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  lastHumanMessageSeq(roomId: string): number {
    return this.lastHumanSeq(roomId);
  }

  /** 人点「忽略」：只收起失败、被拦、结果未知且尚未收起的调用，返回实际改动的 */
  dismissInvocations(roomId: string | null, ids: string[], by: string): Invocation[] {
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `UPDATE invocations SET resolution_kind = 'dismissed', resolved_at = ?, resolved_by = ?,
         resolution_note = NULL
       WHERE id = ? AND (? IS NULL OR room_id = ?) AND resolved_at IS NULL
         AND status IN ('failed', 'blocked', 'timed_out')`,
    );
    const changed: Invocation[] = [];
    this.db.transaction(() => {
      for (const id of new Set(ids)) {
        if (statement.run(now, by, id, roomId, roomId).changes === 1) {
          changed.push(this.getInvocation(id)!);
        }
      }
    })();
    return changed;
  }

  supersedeCompletedInvocation(id: string, note: ServerText): Invocation {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE invocations SET resolution_kind = 'superseded', resolved_at = ?, resolution_note = ?, resolution_note_text = ? WHERE id = ? AND status = 'completed' AND resolved_at IS NULL",
      )
      .run(now, ...detailColumns(note, 200), id);
    return this.getInvocation(id)!;
  }

  /**
   * 自动收起已经过时的异常：之后同一 Agent 在同一房间又正常完成了任务，或房间开启了新话题。
   * 等房主批准的访客请求（guest_approval）是待决事项，不自动收起。
   */
  supersedeStaleInvocations(roomId?: string): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT c.*,
           EXISTS (SELECT 1 FROM invocations d WHERE d.room_id = c.room_id AND d.agent_id = c.agent_id AND d.session_id IS c.session_id
             AND d.status = 'completed' AND d.created_at > c.created_at) AS later_completed
         FROM invocations c
         WHERE c.resolved_at IS NULL
           AND (? IS NULL OR c.room_id = ?)
           AND (c.status IN ('failed', 'timed_out')
             OR (c.status = 'blocked' AND COALESCE(c.block_reason, '') <> 'guest_approval'))
           AND (
             EXISTS (SELECT 1 FROM invocations d WHERE d.room_id = c.room_id AND d.agent_id = c.agent_id AND d.session_id IS c.session_id
               AND d.status = 'completed' AND d.created_at > c.created_at)
             OR EXISTS (SELECT 1 FROM messages m WHERE m.room_id = c.room_id AND m.session_id IS c.session_id AND m.kind = 'topic'
               AND m.created_at > c.created_at)
           )`,
      )
      .all(roomId ?? null, roomId ?? null) as Array<InvocationRow & { later_completed: number }>;
    if (rows.length === 0) return [];
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `UPDATE invocations SET resolution_kind = 'superseded', resolved_at = ?, resolution_note = ?,
         resolution_note_text = ? WHERE id = ? AND resolved_at IS NULL`,
    );
    this.db.transaction(() => {
      for (const row of rows) {
        statement.run(
          now,
          ...detailColumns(
            row.later_completed
              ? serverText("invocation.supersededCompleted", { agent: row.agent_name })
              : serverText("invocation.supersededTopic"),
            200,
          ),
          row.id,
        );
      }
    })();
    return rows.map((row) => this.getInvocation(row.id)!);
  }

  /** 停止请求发出后迟迟没有确认的调用（Agent 已离开、进程丢失等） */
  listStaleCancelling(now = Date.now()): Invocation[] {
    const stale = new Date(now - LIMITS.invocationStaleMs).toISOString();
    const rows = this.db
      .prepare("SELECT * FROM invocations WHERE status = 'cancelling' AND updated_at < ?")
      .all(stale) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** queued 且未确认送达、或 running 但长时间没有回报的调用 */
  listStaleInvocations(now = Date.now()): Invocation[] {
    const staleRunning = new Date(now - LIMITS.invocationStaleMs).toISOString();
    const unacknowledged = new Date(now - LIMITS.invocationUnacknowledgedMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations
         WHERE (status = 'running' AND updated_at < ?)
            OR (status = 'queued' AND received_at IS NULL AND updated_at < ?)`,
      )
      .all(staleRunning, unacknowledged) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 幂等：同一个 Agent 用同一个 clientId 重试创建，返回已有的那条 */
  createSchedule(input: {
    roomId: string;
    agent: Participant;
    requester: Participant;
    origin: ChatMessage;
    clientId: string;
    task: string;
    runAt: string;
    timeZone: string;
    recurrence?: { everyMinutes: number; until: string; seriesId: string; occurrence: number };
  }): { schedule: Schedule; created: boolean } {
    const existing = this.db
      .prepare("SELECT * FROM schedules WHERE agent_id = ? AND client_id = ?")
      .get(input.agent.id, input.clientId) as ScheduleRow | undefined;
    if (existing) return { schedule: mapSchedule(existing), created: false };
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO schedules(
          id, room_id, agent_id, agent_name, requester_id, requester_name, origin_message_id,
          origin_seq, client_id, task, run_at, time_zone, every_minutes, until_at, series_id,
          occurrence, status, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        input.agent.id,
        input.agent.username,
        input.requester.id,
        input.requester.username,
        input.origin.id,
        input.origin.seq,
        input.clientId,
        input.task,
        input.runAt,
        input.timeZone,
        input.recurrence?.everyMinutes ?? null,
        input.recurrence?.until ?? null,
        input.recurrence?.seriesId ?? null,
        input.recurrence?.occurrence ?? null,
        now,
        now,
      );
    return { schedule: this.getSchedule(id)!, created: true };
  }

  /** 同一个周期任务的每一次 */
  listSeriesSchedules(seriesId: string): Schedule[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules WHERE series_id = ? ORDER BY occurrence ASC")
      .all(seriesId) as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  createScheduleLookup(agentId: string, clientId: string): Schedule | undefined {
    const row = this.db
      .prepare("SELECT * FROM schedules WHERE agent_id = ? AND client_id = ?")
      .get(agentId, clientId) as ScheduleRow | undefined;
    return row ? mapSchedule(row) : undefined;
  }

  isScheduleUnreported(id: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM schedules WHERE id = ? AND reported_at IS NULL").get(id),
    );
  }

  getSchedule(id: string): Schedule | undefined {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
      ScheduleRow | undefined;
    return row ? mapSchedule(row) : undefined;
  }

  /** 房间的定时任务：待执行和已暂停的全部在前（按原定时间），之后是最近结束的 */
  listSchedules(roomId: string, limit = 50): Schedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM schedules WHERE room_id = ?
         ORDER BY CASE WHEN status IN ('scheduled', 'paused', 'firing') THEN 0 ELSE 1 END,
           CASE WHEN status IN ('scheduled', 'paused', 'firing') THEN run_at END ASC,
           updated_at DESC
         LIMIT ?`,
      )
      .all(roomId, limit) as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  /** 还占着名额的：待执行、正在发出和暂停的（暂停的随时会恢复，不能靠暂停绕过上限） */
  countActiveSchedules(roomId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM schedules WHERE room_id = ? AND status IN ('scheduled', 'paused', 'firing')",
      )
      .get(roomId) as { count: number };
    return row.count;
  }

  /** 所有房间里还会到点发出的定时任务（待执行、正在发出的；暂停的不算）：停掉 Server 它们就不会按时执行 */
  countPendingSchedules(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM schedules WHERE status IN ('scheduled', 'firing')")
      .get() as { count: number };
    return row.count;
  }

  /** 到点（run_at 不晚于 now）还没发出的定时任务 */
  listDueSchedules(now: number): Schedule[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedules WHERE status = 'scheduled' AND run_at <= ? ORDER BY run_at ASC",
      )
      .all(new Date(now).toISOString()) as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  /** 最近一个待执行定时任务的时间（毫秒）；没有返回 undefined */
  nextScheduleRunAt(): number | undefined {
    const row = this.db
      .prepare("SELECT MIN(run_at) AS runAt FROM schedules WHERE status = 'scheduled'")
      .get() as { runAt: string | null };
    return row.runAt ? Date.parse(row.runAt) : undefined;
  }

  /** 发出途中被中断（服务崩溃、重启）的定时任务，由扫描按幂等键补完 */
  listFiringSchedules(): Schedule[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules WHERE status = 'firing' ORDER BY run_at ASC")
      .all() as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  /** 已发出、错过或无法发出、还没确认是否需要补发说明的定时任务 */
  listUnreportedSchedules(): Schedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM schedules WHERE reported_at IS NULL
           AND status IN ('fired', 'missed', 'failed') ORDER BY updated_at ASC`,
      )
      .all() as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  scheduleForInvocation(invocationId: string): Schedule | undefined {
    const row = this.db
      .prepare("SELECT * FROM schedules WHERE invocation_id = ?")
      .get(invocationId) as ScheduleRow | undefined;
    return row ? mapSchedule(row) : undefined;
  }

  /**
   * 原子地把状态从 from 之一推进到 next，同时写入 patch；返回 undefined 表示已被别处处理
   * （同一个定时任务只会被认领发出一次，取消与到点同时发生时只有一方生效）。
   */
  transitionSchedule(
    id: string,
    from: readonly ScheduleStatus[],
    next: ScheduleStatus,
    patch: SchedulePatch = {},
  ): Schedule | undefined {
    const { sets, values } = this.schedulePatchSql({ ...patch, status: next });
    const placeholders = from.map(() => "?").join(", ");
    const changed = this.db
      .prepare(`UPDATE schedules SET ${sets} WHERE id = ? AND status IN (${placeholders})`)
      .run(...values, id, ...from).changes;
    return changed === 1 ? this.getSchedule(id) : undefined;
  }

  updateSchedule(id: string, patch: SchedulePatch): Schedule {
    const { sets, values } = this.schedulePatchSql(patch);
    this.db.prepare(`UPDATE schedules SET ${sets} WHERE id = ?`).run(...values, id);
    const schedule = this.getSchedule(id);
    if (!schedule) throw new HiveError("SCHEDULE_NOT_FOUND", serverText("error.schedule.missing"));
    return schedule;
  }

  /** 原子地标记已补发说明；返回 false 表示已经标记过 */
  markScheduleReported(id: string): boolean {
    const now = new Date().toISOString();
    return (
      this.db
        .prepare(
          "UPDATE schedules SET reported_at = ?, updated_at = ? WHERE id = ? AND reported_at IS NULL",
        )
        .run(now, now, id).changes === 1
    );
  }

  private schedulePatchSql(patch: SchedulePatch): { sets: string; values: unknown[] } {
    const columns: Record<keyof SchedulePatch, string> = {
      status: "status",
      runAt: "run_at",
      detail: "detail",
      triggerMessageId: "trigger_message_id",
      invocationId: "invocation_id",
      firedAt: "fired_at",
      reportedAt: "reported_at",
      cancelledBy: "cancelled_by",
    };
    const sets = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    for (const [key, column] of Object.entries(columns) as Array<[keyof SchedulePatch, string]>) {
      if (patch[key] === undefined) continue;
      if (key === "detail") {
        sets.push("detail = ?", "detail_text = ?");
        values.push(...detailColumns(patch.detail ?? null));
        continue;
      }
      sets.push(`${column} = ?`);
      values.push(patch[key]);
    }
    return { sets: sets.join(", "), values };
  }

  listTodos(roomId: string): Todo[] {
    const rows = this.db
      .prepare("SELECT data FROM room_todos WHERE room_id = ?")
      .all(roomId) as Array<{ data: string }>;
    return rows
      .map((row) => JSON.parse(row.data) as Todo)
      .sort(
        (first, second) =>
          Number(first.completed) - Number(second.completed) ||
          (first.sortOrder ?? 0) - (second.sortOrder ?? 0) ||
          second.createdAt.localeCompare(first.createdAt),
      );
  }

  getTodo(roomId: string, id: string): Todo {
    const row = this.db
      .prepare("SELECT data FROM room_todos WHERE room_id = ? AND id = ?")
      .get(roomId, id) as { data: string } | undefined;
    if (!row) throw new HiveError("TODO_NOT_FOUND", serverText("error.todo.notFound"));
    return JSON.parse(row.data) as Todo;
  }

  private todoAssignee(roomId: string, id: string | null): Participant | undefined {
    if (!id) return undefined;
    const assignee = this.getParticipant(id);
    if (!assignee || assignee.roomId !== roomId)
      throw new HiveError("TODO_ASSIGNEE_INVALID", serverText("error.todo.assignee"));
    return assignee;
  }

  addTodo(creator: Participant, input: TodoInput): Todo {
    const count = this.db
      .prepare("SELECT COUNT(*) AS count FROM room_todos WHERE room_id = ?")
      .get(creator.roomId) as { count: number };
    if (count.count >= LIMITS.maxTodosPerRoom)
      throw new HiveError("TODO_LIMIT", serverText("error.todo.limit"));
    const assignee = this.todoAssignee(creator.roomId, input.assigneeId);
    const source = input.sourceMessageId ? this.getMessage(input.sourceMessageId) : undefined;
    if (input.sourceMessageId && (!source || source.roomId !== creator.roomId || source.deletedAt))
      throw new HiveError("MESSAGE_NOT_FOUND", serverText("error.message.unreadable"));
    const now = new Date().toISOString();
    const todo: Todo = {
      ...input,
      id: randomUUID(),
      roomId: creator.roomId,
      creatorId: creator.id,
      creatorName: creator.username,
      creatorType: creator.type,
      assigneeName: assignee?.username ?? null,
      sourceMessageSeq: source?.seq ?? null,
      completed: false,
      sortOrder:
        Math.min(0, ...this.listTodos(creator.roomId).map((item) => item.sortOrder ?? 0)) - 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.db
      .prepare("INSERT INTO room_todos (id, room_id, data) VALUES (?, ?, ?)")
      .run(todo.id, todo.roomId, JSON.stringify(todo));
    return todo;
  }

  moveTodo(roomId: string, id: string, direction: "up" | "down"): Todo[] {
    return this.db.transaction(() => {
      const current = this.getTodo(roomId, id);
      if (current.completed)
        throw new HiveError("TODO_COMPLETED", serverText("error.todo.completed"));
      const items = this.listTodos(roomId).filter((item) => !item.completed);
      const index = items.findIndex((item) => item.id === id);
      const next = index + (direction === "up" ? -1 : 1);
      if (next < 0 || next >= items.length) return [];
      [items[index], items[next]] = [items[next]!, items[index]!];
      const statement = this.db.prepare(
        "UPDATE room_todos SET data = ? WHERE room_id = ? AND id = ?",
      );
      const changed: Todo[] = [];
      for (const [position, item] of items.entries()) {
        if (item.sortOrder === position) continue;
        const updated = { ...item, sortOrder: position, updatedAt: new Date().toISOString() };
        statement.run(JSON.stringify(updated), roomId, item.id);
        changed.push(updated);
      }
      return changed;
    })();
  }

  updateTodo(roomId: string, id: string, input: TodoUpdate): Todo {
    const current = this.getTodo(roomId, id);
    const assignee =
      input.assigneeId !== undefined ? this.todoAssignee(roomId, input.assigneeId) : undefined;
    const now = new Date().toISOString();
    const todo: Todo = {
      ...current,
      title: input.title ?? current.title,
      notes: input.notes ?? current.notes,
      assigneeId: input.assigneeId === undefined ? current.assigneeId : input.assigneeId,
      completed: input.completed ?? current.completed,
      ...(input.assigneeId !== undefined ? { assigneeName: assignee?.username ?? null } : {}),
      updatedAt: now,
      completedAt:
        input.completed === undefined
          ? current.completedAt
          : input.completed
            ? (current.completedAt ?? now)
            : null,
    };
    this.db
      .prepare("UPDATE room_todos SET data = ? WHERE room_id = ? AND id = ?")
      .run(JSON.stringify(todo), roomId, id);
    return todo;
  }

  removeTodo(roomId: string, id: string): void {
    this.getTodo(roomId, id);
    this.db.prepare("DELETE FROM room_todos WHERE room_id = ? AND id = ?").run(roomId, id);
  }

  listWhiteboard(
    roomId: string,
    view: "current" | "archived" | "all" = "current",
  ): WhiteboardEntry[] {
    const filter =
      view === "all" ? "" : ` AND archived_at IS ${view === "archived" ? "NOT " : ""}NULL`;
    const rows = this.db
      .prepare(
        `SELECT * FROM whiteboard_entries WHERE room_id = ?${filter} ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(roomId) as WhiteboardRow[];
    return rows.map((row) => this.mapWhiteboardEntry(row));
  }

  /**
   * 只有还挂着已登记 worktree（目录或分支占用）的条目不能归档或删除：归档会让占用从白板上消失。
   * 单纯的进行中/阻塞不算：Agent 崩了、换了 key 或忘了收尾，留下的旧条目房主得能清掉。
   */
  private whiteboardProtected(row: WhiteboardRow): boolean {
    if (!row.key.startsWith("worktree:") && !row.claim_repo) return false;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'managed_worktrees'").get())
      return false;
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM managed_worktrees WHERE id = ? OR (repo = ? AND branch = ?)")
        .get(row.key.slice("worktree:".length), row.claim_repo, row.claim_branch),
    );
  }

  private mapWhiteboardEntry(row: WhiteboardRow): WhiteboardEntry {
    return {
      ...mapWhiteboard(row),
      ...(this.whiteboardProtected(row) ? { archiveProtected: true } : {}),
    };
  }

  changeWhiteboardArchive(
    roomId: string,
    entries: Array<{ id: string; updatedAt: string }>,
    archive: boolean,
  ): WhiteboardEntry[] {
    return this.db.transaction(() => {
      if (!entries.length || new Set(entries.map((entry) => entry.id)).size !== entries.length)
        throw new HiveError("WHITEBOARD_CONFLICT", serverText("error.whiteboard.conflict"));
      const rows = entries.map((entry) => {
        const row = this.db
          .prepare("SELECT * FROM whiteboard_entries WHERE room_id = ? AND id = ?")
          .get(roomId, entry.id) as WhiteboardRow | undefined;
        if (!row)
          throw new HiveError("WHITEBOARD_NOT_FOUND", serverText("error.whiteboard.notFound"));
        if (row.updated_at !== entry.updatedAt || Boolean(row.archived_at) === archive)
          throw new HiveError("WHITEBOARD_CONFLICT", serverText("error.whiteboard.conflict"));
        if (archive && this.whiteboardProtected(row))
          throw new HiveError("WHITEBOARD_PROTECTED", serverText("error.whiteboard.protected"));
        if (!archive && row.slot === "in_progress" && row.claim_repo && row.claim_branch)
          this.assertBranchClaimAvailable(row.claim_repo, row.claim_branch, row.id);
        return row;
      });
      return rows.map((row) => {
        const updatedAt = new Date(
          Math.max(Date.now(), Date.parse(row.updated_at) + 1),
        ).toISOString();
        const archivedAt = archive ? updatedAt : null;
        this.db
          .prepare("UPDATE whiteboard_entries SET archived_at = ?, updated_at = ? WHERE id = ?")
          .run(archivedAt, updatedAt, row.id);
        return this.mapWhiteboardEntry({ ...row, archived_at: archivedAt, updated_at: updatedAt });
      });
    })();
  }

  /**
   * 按 key 写入白板：同一事项从"进行中"移到"已就绪"只需复用 key。
   * 60 秒内内容完全相同的重复发布视为节流，不产生更新；不按数量自动删除。
   */
  assertBranchClaimAvailable(repo: string, branch: string, entryId?: string): void {
    const claimed = this.db
      .prepare(
        `SELECT * FROM whiteboard_entries
      WHERE slot = 'in_progress' AND claim_repo = ? AND claim_branch = ?
      AND (? IS NULL OR id != ?) LIMIT 1`,
      )
      .get(repo, branch, entryId ?? null, entryId ?? null) as WhiteboardRow | undefined;
    if (claimed) {
      throw new HiveError(
        "WORKTREE_CLAIM_CONFLICT",
        serverText("error.worktree.claim", {
          branch,
          agent: claimed.author_name,
          key: claimed.key,
        }),
      );
    }
  }

  upsertWhiteboardEntry(
    author: Participant,
    input: WhiteboardInput,
  ): { entry: WhiteboardEntry; changed: boolean; evicted: string[] } {
    const now = new Date();
    const unblocks = [...new Set(input.unblocks ?? [])];
    const existingRow = this.db
      .prepare("SELECT * FROM whiteboard_entries WHERE room_id = ? AND key = ?")
      .get(author.roomId, input.key) as WhiteboardRow | undefined;
    if (
      existingRow?.slot === "in_progress" &&
      existingRow.claim_repo &&
      existingRow.author_id !== author.id
    ) {
      throw new HiveError(
        "WORKTREE_CLAIM_CONFLICT",
        serverText("error.worktree.claim", {
          branch: existingRow.claim_branch ?? "",
          agent: existingRow.author_name,
          key: existingRow.key,
        }),
      );
    }
    const claim =
      input.claim ??
      (existingRow?.author_id === author.id && existingRow.claim_repo && existingRow.claim_branch
        ? { repo: existingRow.claim_repo, branch: existingRow.claim_branch }
        : undefined);
    if (claim && input.slot === "in_progress") {
      this.assertBranchClaimAvailable(claim.repo, claim.branch, existingRow?.id);
    }
    if (existingRow) {
      const existing = this.mapWhiteboardEntry(existingRow);
      const unchanged =
        !existing.archivedAt &&
        existing.slot === input.slot &&
        existing.summary === input.summary &&
        (existing.repo ?? undefined) === input.repo &&
        (existing.branch ?? undefined) === input.branch &&
        JSON.stringify(existing.claim) === JSON.stringify(claim) &&
        (existing.commit ?? undefined) === input.commit &&
        JSON.stringify(existing.unblocks) === JSON.stringify(unblocks);
      if (unchanged && now.getTime() - Date.parse(existing.updatedAt) < 60_000) {
        return { entry: existing, changed: false, evicted: [] };
      }
      this.db
        .prepare(
          `UPDATE whiteboard_entries SET slot = ?, summary = ?, repo = ?, branch = ?, claim_repo = ?, claim_branch = ?, commit_ref = ?,
             unblocks = ?, author_id = ?, author_name = ?, updated_at = ?, archived_at = NULL, merged_at = NULL,
             message_id = COALESCE(?, message_id), message_seq = COALESCE(?, message_seq) WHERE id = ?`,
        )
        .run(
          input.slot,
          input.summary,
          input.repo ?? null,
          input.branch ?? null,
          claim?.repo ?? null,
          claim?.branch ?? null,
          input.commit ?? null,
          JSON.stringify(unblocks),
          author.id,
          author.username,
          new Date(Math.max(now.getTime(), Date.parse(existing.updatedAt) + 1)).toISOString(),
          input.source?.id ?? null,
          input.source?.seq ?? null,
          existing.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO whiteboard_entries(
            id, room_id, key, slot, summary, repo, branch, claim_repo, claim_branch, commit_ref, unblocks,
            author_id, author_name, created_at, updated_at, message_id, message_seq
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          author.roomId,
          input.key,
          input.slot,
          input.summary,
          input.repo ?? null,
          input.branch ?? null,
          claim?.repo ?? null,
          claim?.branch ?? null,
          input.commit ?? null,
          JSON.stringify(unblocks),
          author.id,
          author.username,
          now.toISOString(),
          now.toISOString(),
          input.source?.id ?? null,
          input.source?.seq ?? null,
        );
    }
    const row = this.db
      .prepare("SELECT * FROM whiteboard_entries WHERE room_id = ? AND key = ?")
      .get(author.roomId, input.key) as WhiteboardRow;
    return { entry: this.mapWhiteboardEntry(row), changed: true, evicted: [] };
  }

  removeWhiteboardEntry(roomId: string, entryId: string, updatedAt?: string): boolean {
    const row = this.db
      .prepare("SELECT * FROM whiteboard_entries WHERE room_id = ? AND id = ?")
      .get(roomId, entryId) as WhiteboardRow | undefined;
    if (row && updatedAt && (row.updated_at !== updatedAt || !row.archived_at))
      throw new HiveError("WHITEBOARD_CONFLICT", serverText("error.whiteboard.conflict"));
    if (row && this.whiteboardProtected(row))
      throw new HiveError("WHITEBOARD_PROTECTED", serverText("error.whiteboard.protected"));
    return (
      this.db
        .prepare("DELETE FROM whiteboard_entries WHERE room_id = ? AND id = ?")
        .run(roomId, entryId).changes > 0
    );
  }

  /**
   * 分支已合入目标分支：这条分支上还没收尾的条目（进行中、已就绪）转成里程碑，「进展」里归到最近完成。
   * 同一个合入提交只转一次：Agent 之后又把它登记回进行中（比如在同一分支上接着做），不再反复改回去。
   * 进行中的条目只在目录干净时转（mergedClean），免得把合入后还在改的活当成做完了。
   */
  completeMergedWhiteboard(
    roomId: string,
    branch: string,
    headCommit: string,
    options: { includeInProgress: boolean },
  ): WhiteboardEntry[] {
    return this.db.transaction(() => {
      const slots = options.includeInProgress ? ["ready", "in_progress"] : ["ready"];
      const rows = this.db
        .prepare(
          `SELECT * FROM whiteboard_entries
          WHERE room_id = ? AND archived_at IS NULL AND key NOT LIKE 'worktree:%'
          AND slot IN (${slots.map(() => "?").join(", ")})
          AND (branch = ? OR claim_branch = ?)
          AND (merged_commit IS NULL OR merged_commit != ?)`,
        )
        .all(roomId, ...slots, branch, branch, headCommit) as WhiteboardRow[];
      return rows.map((row) => {
        const updatedAt = new Date(
          Math.max(Date.now(), Date.parse(row.updated_at) + 1),
        ).toISOString();
        // 占用只对进行中有意义；转成里程碑后清掉，几天后才能自动归档
        this.db
          .prepare(
            `UPDATE whiteboard_entries SET slot = 'milestone', claim_repo = NULL, claim_branch = NULL,
            merged_at = ?, merged_commit = ?, updated_at = ? WHERE id = ?`,
          )
          .run(updatedAt, headCommit, updatedAt, row.id);
        return this.mapWhiteboardEntry({
          ...row,
          slot: "milestone",
          claim_repo: null,
          claim_branch: null,
          merged_at: updatedAt,
          merged_commit: headCommit,
          updated_at: updatedAt,
        });
      });
    })();
  }

  /** 超过 olderThan 没再更新的里程碑自动归档（仍占着任务目录的除外）；历史里照样能看到、能恢复 */
  archiveStaleMilestones(olderThan: string): WhiteboardEntry[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM whiteboard_entries
          WHERE slot = 'milestone' AND archived_at IS NULL AND key NOT LIKE 'worktree:%' AND updated_at < ?`,
        )
        .all(olderThan) as WhiteboardRow[];
      return rows
        .filter((row) => !this.whiteboardProtected(row))
        .map((row) => {
          const updatedAt = new Date(
            Math.max(Date.now(), Date.parse(row.updated_at) + 1),
          ).toISOString();
          this.db
            .prepare("UPDATE whiteboard_entries SET archived_at = ?, updated_at = ? WHERE id = ?")
            .run(updatedAt, updatedAt, row.id);
          return this.mapWhiteboardEntry({ ...row, archived_at: updatedAt, updated_at: updatedAt });
        });
    })();
  }

  /* ---------- 本机 Agent 配置（只存配置，进程状态由 LocalAgentSupervisor 维护） ---------- */

  listLocalAgents(): LocalAgentConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM local_agents ORDER BY created_at ASC, rowid ASC")
      .all() as LocalAgentRow[];
    return rows.map(mapLocalAgent);
  }

  getLocalAgent(id: string): LocalAgentConfig | undefined {
    const row = this.db.prepare("SELECT * FROM local_agents WHERE id = ?").get(id) as
      LocalAgentRow | undefined;
    return row ? mapLocalAgent(row) : undefined;
  }

  participantsNamed(name: string): Participant[] {
    return (
      this.db
        .prepare("SELECT * FROM participants WHERE username_key = ?")
        .all(name.toLocaleLowerCase()) as ParticipantRow[]
    ).map(mapParticipant);
  }

  listRemovedLocalAgents(): RemovedLocalAgent[] {
    const current = new Set(this.listLocalAgents().map((agent) => agent.name.toLocaleLowerCase()));
    const removed = new Map<string, RemovedLocalAgent>();
    const rows = this.db
      .prepare("SELECT name, provider, cwd FROM removed_local_agents")
      .all() as RemovedLocalAgent[];
    for (const agent of rows) removed.set(agent.name.toLocaleLowerCase(), agent);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'managed_worktrees'").get()) {
      const legacy = this.db
        .prepare(
          "SELECT agent_name AS name, repo AS cwd FROM managed_worktrees ORDER BY rowid DESC",
        )
        .all() as Array<{ name: string; cwd: string }>;
      for (const record of legacy) {
        const key = record.name.toLocaleLowerCase();
        if (removed.has(key) || current.has(key)) continue;
        for (const member of this.participantsNamed(record.name)) {
          const provider = localAgentProviderSchema.safeParse(member.provider);
          if (member.type === "agent" && provider.success) {
            removed.set(key, { name: member.username, cwd: record.cwd, provider: provider.data });
            break;
          }
        }
      }
    }
    return [...removed.values()].filter((agent) => !current.has(agent.name.toLocaleLowerCase()));
  }

  agentRoomScope(name: string): AgentRoomScope | undefined {
    const row = this.db
      .prepare("SELECT room_scope FROM local_agents WHERE name_key = ?")
      .get(name.toLocaleLowerCase()) as { room_scope: string | null } | undefined;
    if (!row?.room_scope) return undefined;
    return agentRoomScopeSchema.parse(JSON.parse(row.room_scope));
  }

  agentAllowed(roomId: string, name: string, guest = false): boolean {
    const scope = guest ? undefined : this.agentRoomScope(name);
    if (scope) return agentJoinsRoom(scope, roomId);
    return !this.findParticipant(roomId, name)?.roomBlocked;
  }

  private writeRoomScope(name: string, scope: AgentRoomScope) {
    this.db
      .prepare("UPDATE local_agents SET room_scope = ? WHERE name_key = ?")
      .run(
        scope.mode === "all" && !scope.except.length ? null : JSON.stringify(scope),
        name.toLocaleLowerCase(),
      );
  }

  setRoomBlocked(member: Participant, blocked: boolean) {
    if (blocked === !!member.roomBlocked) return;
    if (blocked && (member.status === "busy" || this.listOpenInvocationsForAgent(member.id).length))
      throw new HiveError(
        "AGENT_ROOM_BUSY",
        serverText("error.room.busyAgent", { name: member.username, room: member.roomId }),
      );
    this.db
      .prepare("UPDATE participants SET room_blocked = ?, room_since_seq = ? WHERE id = ?")
      .run(blocked ? 1 : 0, blocked ? null : this.latestSeq(member.roomId), member.id);
  }

  setAgentRoomScope(name: string, scope: AgentRoomScope): string[] {
    return this.db.transaction(() => {
      const rooms = this.db.prepare("SELECT id FROM rooms").all() as Array<{ id: string }>;
      const ids = scope.mode === "all" ? scope.except : scope.rooms;
      const known = new Set(rooms.map((room) => room.id));
      if (ids.some((id) => !known.has(id)))
        throw new HiveError("ROOM_SCOPE_INVALID", serverText("error.room.invalidScope"));
      const previous = this.agentRoomScope(name);
      const changed = rooms
        .filter((room) => agentJoinsRoom(previous, room.id) !== agentJoinsRoom(scope, room.id))
        .map((room) => room.id);
      const guest = this.tableExists("access_sessions")
        ? this.db.prepare(
            "SELECT 1 FROM access_sessions WHERE kind='agent' AND room_id=? AND username_key=?",
          )
        : undefined;
      for (const member of this.participantsNamed(name)) {
        if (member.type !== "agent" || guest?.get(member.roomId, name.toLocaleLowerCase()))
          continue;
        const blocked = !agentJoinsRoom(scope, member.roomId);
        this.setRoomBlocked(member, blocked);
      }
      this.writeRoomScope(name, scope);
      return changed;
    })();
  }

  hideParticipant(id: string): Participant {
    this.db.prepare("UPDATE participants SET hidden = 1 WHERE id = ?").run(id);
    return this.getParticipant(id)!;
  }

  createLocalAgent(
    input: Omit<LocalAgentConfig, "id" | "createdAt" | "autostart">,
    roomIdentity?: CreateLocalAgentRequest["roomIdentity"],
    scope?: AgentRoomScope,
  ): LocalAgentConfig {
    // 配置和身份一起落库，再启动 Bridge。首次快照直接带上身份，重连仍走原来的覆盖规则。
    return this.db.transaction(() => {
      if (roomIdentity && !agentJoinsRoom(scope, roomIdentity.roomId))
        throw new HiveError("ROOM_SCOPE_INVALID", serverText("error.room.identityScope"));
      const config = this.insertLocalAgent(input);
      this.setAgentRoomScope(config.name, scope ?? { mode: "all", except: [] });
      if (roomIdentity) {
        const { roomId, identity, ownerName } = roomIdentity;
        let member = this.findParticipant(roomId, input.name);
        if (!member) {
          // 首次接入还没建立连接。事务外只能看到离线成员，真正上线交给 participant.join。
          member = this.upsertParticipant({
            roomId,
            username: input.name,
            type: "agent",
            provider: input.provider,
          });
          this.setParticipantStatus(member.id, "offline");
        }
        if (member.type !== "agent")
          throw new HiveError("NOT_AN_AGENT", serverText("error.identity.agentOnly"));
        this.setParticipantIdentity(member.id, identity, ownerName);
      }
      return config;
    })();
  }

  private insertLocalAgent(
    input: Omit<LocalAgentConfig, "id" | "createdAt" | "autostart">,
  ): LocalAgentConfig {
    const existing = this.db
      .prepare("SELECT id FROM local_agents WHERE name_key = ?")
      .get(input.name.toLocaleLowerCase());
    if (existing)
      throw new HiveError(
        "LOCAL_AGENT_NAME_TAKEN",
        serverText("error.localAgent.nameExists", { name: input.name }),
      );
    // 这个名字是别的 Agent 改名前用的：现在归新接入的这个了，别让那个 Agent 下次启动时把它的会话状态当成自己的迁走
    this.forgetRenamedFrom(input.name);
    const config: LocalAgentConfig = {
      ...input,
      id: randomUUID(),
      autostart: true,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO local_agents(id, provider, name, name_key, access, cwd, model, effort, autostart, created_at, mcp_disabled, profile_id, hive_tools)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        config.id,
        config.provider,
        config.name,
        config.name.toLocaleLowerCase(),
        config.access,
        config.cwd,
        config.model,
        config.effort ?? null,
        1,
        config.createdAt,
        JSON.stringify(config.mcpDisabled ?? []),
        config.profileId ?? null,
        config.hiveTools ?? null,
      );
    return config;
  }

  setLocalAgentHiveTools(id: string, tools: "full" | "compact"): void {
    this.db.prepare("UPDATE local_agents SET hive_tools = ? WHERE id = ?").run(tools, id);
  }

  setLocalAgentProfile(id: string, profile: string): void {
    this.db.prepare("UPDATE local_agents SET profile_id = ? WHERE id = ?").run(profile, id);
  }

  setLaunchedProfile(id: string, stamp: string): void {
    this.db.prepare("UPDATE local_agents SET launched_profile = ? WHERE id = ?").run(stamp, id);
  }

  /** 手动停止的 Agent 不随服务重启自动拉起，再次启动后恢复 */
  setLocalAgentAutostart(id: string, autostart: boolean): void {
    this.db
      .prepare("UPDATE local_agents SET autostart = ? WHERE id = ?")
      .run(autostart ? 1 : 0, id);
  }

  /** 每次启动使用独立标记。只存摘要，交接后仍能识别被接管的 Bridge。 */
  beginLocalAgentLaunch(id: string): string {
    const launchId = randomUUID();
    this.db
      .prepare("UPDATE local_agents SET launch_hash = ? WHERE id = ?")
      .run(createHash("sha256").update(launchId).digest("hex"), id);
    return launchId;
  }

  matchLocalLaunch(name: string, provider: string, launchId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT id FROM local_agents WHERE name_key = ? AND provider = ? AND launch_hash = ?",
      )
      .get(
        name.toLocaleLowerCase(),
        provider,
        createHash("sha256").update(launchId).digest("hex"),
      ) as { id: string } | undefined;
    return row?.id;
  }

  isManagedMember(memberId: string, agentId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM participants WHERE id = ? AND managed_agent_id = ?")
      .get(memberId, agentId);
  }

  /** 记下本机 Agent 当前的进程；null 表示已退出 */
  setLocalAgentProcess(id: string, pid: number | null, startedAt: string | null): void {
    this.db
      .prepare(
        "UPDATE local_agents SET pid = ?, pid_started_at = ?, launch_hash = CASE WHEN ? IS NULL THEN NULL ELSE launch_hash END WHERE id = ?",
      )
      .run(pid, startedAt, pid, id);
  }

  /** 工作目录用不了时由 Supervisor 改成主目录（见 local-agents.ts checkCwd） */
  setLocalAgentCwd(id: string, cwd: string | null): void {
    this.db.prepare("UPDATE local_agents SET cwd = ? WHERE id = ?").run(cwd, id);
  }

  /** 这个名字（不分大小写）从所有本机 Agent 的「改名前的名字」里去掉 */
  private forgetRenamedFrom(name: string): void {
    const key = name.toLocaleLowerCase();
    const rows = this.db
      .prepare("SELECT id, renamed_from FROM local_agents WHERE renamed_from IS NOT NULL")
      .all() as Array<{ id: string; renamed_from: string }>;
    for (const row of rows) {
      const names = parseNameList(row.renamed_from);
      const kept = names.filter((item) => item.toLocaleLowerCase() !== key);
      if (kept.length !== names.length) this.setLocalAgentRenamedFrom(row.id, kept);
    }
  }

  /** 改名后的那次启动已经把旧名字交给了 Agent：清空，之后不再迁 */
  setLocalAgentRenamedFrom(id: string, names: string[]): void {
    this.db
      .prepare("UPDATE local_agents SET renamed_from = ? WHERE id = ?")
      .run(names.length ? JSON.stringify(names) : null, id);
  }

  tableExists(name: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  }

  /**
   * 本机 Agent 能不能改叫这个名字（不分大小写）：别的本机 Agent、已删除的本机 Agent、任何房间里现有
   * 或留下的成员记录（含已隐藏的、人、访客）用过的都不行——成员按房间和名字唯一，改过去会和那条记录撞上，
   * 也会把别人的历史当成它的。exceptKey 是它自己现在的名字：只改大小写不算占用
   */
  localAgentNameTaken(name: string, exceptKey?: string): boolean {
    const key = name.toLocaleLowerCase();
    if (key === exceptKey) return false;
    // 访客的访问会话按房间和名字认人：撞上了会被当成那个访客
    const sessions = this.tableExists("access_sessions")
      ? "UNION ALL SELECT 1 FROM access_sessions WHERE username_key = ?"
      : "";
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM local_agents WHERE name_key = ?
           UNION ALL SELECT 1 FROM removed_local_agents WHERE name_key = ?
           UNION ALL SELECT 1 FROM participants WHERE username_key = ?
           ${sessions}
           LIMIT 1`,
        )
        .get(key, key, key, ...(sessions ? [key] : [])),
    );
  }

  /**
   * 给本机 Agent 改名，在一个事务里把「当前状态」按名字关联的都迁到新名字：
   * - 它在各房间的成员记录（成员 ID 不变，所以消息、调用、未读游标、会话都还是它的）；
   * - 按成员 ID 关联的显示名：历史消息的发送者、调用、定时任务、用量、白板作者、待办的创建人，跟着新名字显示；
   * - 按名字存的：房间主 Agent、待办负责人、自动引导开关、任务线登记和焦点、故障单派单和经验、规则提议、
   *   故障处理设置里的修复人和 review 人。
   * 消息正文和 mentions 里的旧 @名字是当时说的话，不改写。
   */
  renameLocalAgent(id: string, name: string): LocalAgentRename {
    return this.db.transaction((): LocalAgentRename => {
      const row = this.db.prepare("SELECT * FROM local_agents WHERE id = ?").get(id) as
        LocalAgentRow | undefined;
      if (!row)
        throw new HiveError("LOCAL_AGENT_NOT_FOUND", serverText("error.localAgent.notFound"));
      const previous = row.name;
      const oldKey = previous.toLocaleLowerCase();
      const key = name.toLocaleLowerCase();
      if (this.localAgentNameTaken(name, oldKey))
        throw new HiveError(
          "LOCAL_AGENT_NAME_TAKEN",
          serverText("error.localAgent.renameTaken", { name }),
        );
      // 只改大小写时状态文件的键不变（按小写算），不用迁
      const renamedFrom =
        key === oldKey
          ? parseNameList(row.renamed_from)
          : [previous, ...parseNameList(row.renamed_from)]
              .filter((item) => item.toLocaleLowerCase() !== key)
              .filter(
                (item, index, list) =>
                  list.findIndex(
                    (other) => other.toLocaleLowerCase() === item.toLocaleLowerCase(),
                  ) === index,
              )
              .slice(0, 5);
      this.db
        .prepare("UPDATE local_agents SET name = ?, name_key = ?, renamed_from = ? WHERE id = ?")
        .run(name, key, renamedFrom.length ? JSON.stringify(renamedFrom) : null, id);

      // 访客 Agent（凭邀请进来的）不是这台电脑上的这个 Agent：不动
      const guestFilter = this.tableExists("access_sessions")
        ? `AND NOT EXISTS (SELECT 1 FROM access_sessions s WHERE s.kind = 'agent'
             AND s.room_id = participants.room_id AND s.username_key = participants.username_key)`
        : "";
      const ids = (
        this.db
          .prepare(
            `SELECT id FROM participants WHERE username_key = ? AND type = 'agent' ${guestFilter}`,
          )
          .all(oldKey) as Array<{ id: string }>
      ).map((item) => item.id);
      const idList = ids.map(() => "?").join(", ");
      if (ids.length) {
        this.db
          .prepare(`UPDATE participants SET username = ?, username_key = ? WHERE id IN (${idList})`)
          .run(name, key, ...ids);
        for (const statement of [
          `UPDATE messages SET sender_name = ? WHERE sender_id IN (${idList})`,
          `UPDATE invocations SET agent_name = ? WHERE agent_id IN (${idList})`,
          `UPDATE invocations SET requester_name = ? WHERE requester_id IN (${idList})`,
          `UPDATE schedules SET agent_name = ? WHERE agent_id IN (${idList})`,
          `UPDATE schedules SET requester_name = ? WHERE requester_id IN (${idList})`,
          `UPDATE agent_usage SET agent_name = ? WHERE agent_id IN (${idList})`,
          `UPDATE whiteboard_entries SET author_name = ? WHERE author_id IN (${idList})`,
        ])
          this.db.prepare(statement).run(name, ...ids);
      }
      const participants = ids.map((item) => this.getParticipant(item)!);
      const roomIds = new Set(participants.map((participant) => participant.roomId));

      const leadRooms = (
        this.db.prepare("SELECT id FROM rooms WHERE lower(lead_agent) = ?").all(oldKey) as Array<{
          id: string;
        }>
      ).map((item) => item.id);
      this.db
        .prepare("UPDATE rooms SET lead_agent = ? WHERE lower(lead_agent) = ?")
        .run(name, oldKey);

      // 待办存成 JSON：它所在房间里负责人是它的、它建的
      if (roomIds.size) {
        const todoRows = this.db
          .prepare(
            `SELECT id, data FROM room_todos WHERE room_id IN (${[...roomIds].map(() => "?").join(", ")})`,
          )
          .all(...roomIds) as Array<{ id: string; data: string }>;
        const update = this.db.prepare("UPDATE room_todos SET data = ? WHERE id = ?");
        for (const todoRow of todoRows) {
          const todo = JSON.parse(todoRow.data) as Todo;
          let changed = false;
          if (todo.assigneeName?.toLocaleLowerCase() === oldKey) {
            todo.assigneeName = name;
            changed = true;
          }
          if (ids.includes(todo.creatorId)) {
            todo.creatorName = name;
            changed = true;
          }
          if (changed) update.run(JSON.stringify(todo), todoRow.id);
        }
      }

      if (key !== oldKey) {
        const steer = this.getSetting(`auto-steer:${oldKey}`);
        this.deleteSetting(`auto-steer:${oldKey}`);
        if (steer !== undefined) this.setSetting(`auto-steer:${key}`, steer);
      }
      const incidents = this.getSetting("incidents");
      if (incidents) {
        try {
          const settings = JSON.parse(incidents) as Record<string, unknown>;
          let changed = false;
          for (const field of ["fixer", "reviewer"]) {
            const value = settings[field];
            if (typeof value === "string" && value.toLocaleLowerCase() === oldKey) {
              settings[field] = name;
              changed = true;
            }
          }
          if (changed) this.setSetting("incidents", JSON.stringify(settings));
        } catch {
          // 设置坏了交给故障处理自己按默认处理
        }
      }

      // 其他存储建在同一个库里的表：没建过（没开这些功能）就跳过
      if (this.tableExists("managed_worktrees"))
        this.db
          .prepare(
            `UPDATE managed_worktrees SET agent_name = ?, record = json_set(record, '$.agentName', ?)
             WHERE lower(agent_name) = ?`,
          )
          .run(name, name, oldKey);
      if (this.tableExists("managed_worktree_removals"))
        this.db
          .prepare(
            `UPDATE managed_worktree_removals SET record = json_set(record, '$.agentName', ?)
             WHERE lower(json_extract(record, '$.agentName')) = ?`,
          )
          .run(name, oldKey);
      for (const table of [
        "managed_worktree_focus",
        "managed_worktree_session_focus",
        "incident_dispatches",
        "incident_lessons",
        "rule_proposals",
      ]) {
        if (!this.tableExists(table)) continue;
        this.db
          .prepare(`UPDATE ${table} SET agent_name = ? WHERE lower(agent_name) = ?`)
          .run(name, oldKey);
      }
      return { previous, name, participants, leadRooms };
    })();
  }

  /** 设置里改权限档位（和工作目录）：下次启动按新的传给 Agent 进程 */
  setLocalAgentAccess(id: string, access: LocalAgentAccess, cwd: string | null): void {
    this.db
      .prepare("UPDATE local_agents SET access = ?, cwd = ? WHERE id = ?")
      .run(access, cwd, id);
  }

  /** 网页上勾掉的本机 MCP；名称排序去重后保存 */
  setLocalAgentModel(id: string, model: string | null): string | null {
    this.db.prepare("UPDATE local_agents SET model = ? WHERE id = ?").run(model, id);
    return model;
  }

  /** 网页上选的思考强度；null 表示沿用 CLI 自己的配置 */
  setLocalAgentEffort(id: string, effort: string | null): string | null {
    this.db.prepare("UPDATE local_agents SET effort = ? WHERE id = ?").run(effort, id);
    return effort;
  }

  /** Claude 的自动压缩阈值和缓存时长；null 表示恢复默认 */
  setLocalAgentContext(
    id: string,
    compactWindow: ClaudeCompactWindow | null,
    cacheTtl: ClaudeCacheTtl | null,
  ): void {
    this.db
      .prepare("UPDATE local_agents SET compact_window = ?, cache_ttl = ? WHERE id = ?")
      .run(compactWindow === null ? null : String(compactWindow), cacheTtl, id);
  }

  /** 设置里选的头像；null 表示「自动」 */
  setLocalAgentAvatar(id: string, avatar: AgentAvatar | null): AgentAvatar | null {
    this.db.prepare("UPDATE local_agents SET avatar = ? WHERE id = ?").run(avatar, id);
    return avatar;
  }

  setLocalAgentMcpDisabled(id: string, names: string[]): string[] {
    const normalized = [...new Set(names)].sort();
    this.db
      .prepare("UPDATE local_agents SET mcp_disabled = ? WHERE id = ?")
      .run(JSON.stringify(normalized), id);
    return normalized;
  }

  deleteLocalAgent(id: string): boolean {
    return this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE participants SET managed_agent_id = NULL, managed_revision = NULL WHERE managed_agent_id = ?",
        )
        .run(id);
      this.db
        .prepare(
          `INSERT INTO removed_local_agents(name_key, name, provider, cwd)
           SELECT name_key, name, provider, cwd FROM local_agents WHERE id = ?
           ON CONFLICT(name_key) DO UPDATE SET name = excluded.name, provider = excluded.provider,
             cwd = excluded.cwd`,
        )
        .run(id);
      return this.db.prepare("DELETE FROM local_agents WHERE id = ?").run(id).changes > 0;
    })();
  }

  /**
   * 搜索公共消息（不含已撤回），新的在前，一次最多 limit 条；hasMore 表示还有更早的。
   * 关键词、房间、发送人（名字不分大小写）可以任意组合，都不给时返回空。关键词 3 个字符以上走 trigram
   * 全文索引：按全文索引的 rowid 倒着取、带上 beforeSeq，能边取边停，不用把所有命中先排一遍序；
   * 更短的退回 LIKE，按房间、发送人的索引或主键倒着扫。房间由调用方按权限给定（访客只能是自己的房间），
   * 这里筛完才数条数，每页都给满。
   */
  searchMessages(search: MessageSearch): { messages: ChatMessage[]; hasMore: boolean } {
    const text = search.query?.trim() ?? "";
    const sender = search.sender?.trim() ?? "";
    const roomId = search.roomId ?? "";
    const roomIds = search.roomIds;
    if (roomIds && roomIds.length === 0) return { messages: [], hasMore: false };
    if (!text && !sender && !roomId && !roomIds) return { messages: [], hasMore: false };
    const limit = search.limit ?? 50;
    const fts = [...text].length >= 3;
    const where: string[] = [];
    const params: Array<string | number> = [];
    const add = (condition: string, value?: string | number) => {
      where.push(condition);
      if (value !== undefined) params.push(value);
    };
    if (fts) add("messages_fts MATCH ?", `"${text.replaceAll('"', '""')}"`);
    else if (text)
      add("m.content LIKE ? ESCAPE '\\'", `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    // 全文索引那条路径上游标要落在 f.rowid 上，全文索引才能自己按 rowid 倒序边取边停
    if (search.beforeSeq !== undefined) add(fts ? "f.rowid < ?" : "m.seq < ?", search.beforeSeq);
    add("m.deleted_at IS NULL");
    if (roomId) {
      add("m.room_id = ?", roomId);
      if (search.sessionId === "main") add("m.session_id IS NULL");
      else if (search.sessionId) add("m.session_id = ?", search.sessionId);
    }
    if (roomIds) {
      add(`m.room_id IN (${roomIds.map(() => "?").join(", ")})`);
      params.push(...roomIds);
    }
    if (sender) add("lower(m.sender_name) = lower(?)", sender);
    const sql = fts
      ? `SELECT m.* FROM messages_fts f JOIN messages m ON m.seq = f.rowid
         WHERE ${where.join(" AND ")} ORDER BY f.rowid DESC LIMIT ?`
      : `SELECT m.* FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.seq DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as MessageRow[];
    return { messages: rows.slice(0, limit).map(mapMessage), hasMore: rows.length > limit };
  }

  /**
   * 发过消息的人和 Agent（按名字不分大小写去重，含已撤回的那几条），最近说过话的在前；给了房间只看这几个房间。
   * 名字和类型取最近一条消息上的：改过大小写的以现在的为准。只走 (房间,)发送人,seq 索引，不读消息正文
   */
  listMessageSenders(
    roomIds?: string[],
  ): Array<{ username: string; type: ParticipantType; lastSeq: number }> {
    if (roomIds?.length === 0) return [];
    const where = roomIds ? `WHERE room_id IN (${roomIds.map(() => "?").join(", ")})` : "";
    const rows = this.db
      .prepare(
        `SELECT m.sender_name, m.sender_type, m.seq FROM (
           SELECT MAX(seq) AS last_seq FROM messages ${where}
           GROUP BY lower(sender_name)
         ) g JOIN messages m ON m.seq = g.last_seq
         ORDER BY m.seq DESC`,
      )
      .all(...(roomIds ?? [])) as Array<{
      sender_name: string;
      sender_type: ParticipantType;
      seq: number;
    }>;
    return rows.map((row) => ({
      username: row.sender_name,
      type: row.sender_type,
      lastSeq: row.seq,
    }));
  }

  /** 跨房间列出 @ 了某人的消息（不含撤回与本人发送），按时间倒序 */
  listMentions(username: string, limit = 100): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE deleted_at IS NULL AND lower(sender_name) != lower(?)
           AND EXISTS (SELECT 1 FROM json_each(messages.mentions) WHERE lower(value) = lower(?))
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(username, username, limit) as MessageRow[];
    return rows.map(mapMessage);
  }

  /** 跨房间最近失败、结果未知的调用（新的在前），反馈弹窗的诊断用；忽略过的也算 */
  listRecentFailedInvocations(limit = 50): Invocation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations WHERE status IN ('failed', 'timed_out')
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(limit) as InvocationRow[];
    return rows.map(mapInvocation);
  }

  /** 跨房间列出仍需关注的调用：进行中，以及最近 7 天内失败、被拦截或结果未知的 */
  listActiveInvocations(limit = 200): Invocation[] {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM invocations
         WHERE status IN ('queued', 'running', 'cancelling', 'waiting_human')
            OR (status IN ('failed', 'blocked', 'timed_out') AND updated_at >= ?
                AND resolved_at IS NULL)
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(since, limit) as InvocationRow[];
    return rows.map(mapInvocation);
  }
}

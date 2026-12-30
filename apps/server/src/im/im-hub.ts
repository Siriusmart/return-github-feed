import { createHash, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import type {
  Attachment,
  ChatMessage,
  ImChannel,
  ImChannelsInfo,
  ImConnection,
  ImDeliveryLevel,
  ImLoginView,
  Invocation,
  MailNotice,
  Participant,
  QuestionSpec,
  RemoteMention,
  RoomAttachmentSpace,
  ServerText,
  WireServerText,
} from "@superhive/protocol";
import {
  LIMITS,
  defaultImDeliveryLevel,
  groupChatterOf,
  mailOpenQuery,
  mentionsEveryone,
  parseMentions,
  renderServerText,
  runtimeAvatar,
  serverText,
  zhText,
} from "@superhive/protocol";
import { HiveError, type CreateMessageInput } from "../database.js";
import type { WorktreeCleanupBatch } from "../worktrees.js";
import type { AttachmentSpace } from "../attachment-space.js";
import { attachmentCard, AttachmentCardActions } from "./attachment-card.js";
import {
  TRANSIENT_EVENT_PREFIX,
  publicConnection,
  type ImStore,
  type OutboxCheck,
  type OutboxItem,
  type SentDelivery,
  type StoredConnection,
  type StoredGroup,
} from "./im-store.js";
import {
  FEISHU_SELECT_MAX_OPTIONS,
  OPTION_FIELD_PREFIX,
  OTHER_FIELD,
  SESSION_TITLE_FIELD,
  cardTitle,
} from "./feishu-card.js";
import {
  RESURFACE_DEBOUNCE_MS,
  RESURFACE_MARKS_MARGIN_MS,
  RESURFACE_MAX,
  RESURFACE_WINDOW_MS,
  buriedForHint,
  countAfter,
  dueForResurface,
  groupWaiting,
  invocationWaitsForHuman,
  type WaitingCard,
} from "./im-resurface.js";
import { applyChoice, matchAgents, resolveAliases } from "./im-routing.js";
import { sessionPage, sessionTitle, type SessionRef } from "./im-sessions.js";
import { buildBotMenu, isBotMenuChoice } from "./im-bot-menu.js";
import { decideImDelivery } from "./im-policy.js";
import { mailNoticeRich, mailNoticeText } from "./mail-card.js";
import {
  remoteMentionRich,
  remoteMentionText,
  type RemoteMentionContext,
} from "./remote-mention-card.js";
import { CONTEXT_THREAD_ITEMS, formatContext, formatReplyLine, roomQuote } from "./im-context.js";
import {
  AUTO_ROUTE_CONFIDENCE,
  MIN_GUESS_LENGTH,
  STICKY_MS,
  keywordGuess,
  parseDirective,
  type Directive,
  type RoomGuess,
  type RouteRoom,
} from "./im-auto-route.js";
import type { RoomGuessInput, RoomGuesser } from "./im-room-guess.js";
import {
  GUEST_RATE,
  GuestRateLimiter,
  decideGroupDelivery,
  guestBaseName,
  guestNameCandidates,
  redactForGroup,
  redactRichForGroup,
  roomIdForGroup,
  stripHiveTickets,
} from "./im-groups.js";
import {
  imLocaleOf,
  imText,
  parseImLocale,
  type ImLocale,
  renderImMessage,
  type ImMessage,
  type ImTextKey,
  type ImTextParams,
} from "./im-texts.js";
import type {
  ImGroup,
  ImGroupLevel,
  ImGroupMemberPolicy,
  ImGroupsResponse,
  ImScope,
} from "@superhive/protocol";
import {
  USER_TARGET,
  type ImChannelDriver,
  type ImContextRequest,
  type ImInbound,
  type ImMentionCheck,
  type ImQuoteStamp,
  type ImAction,
  type ImActionResult,
  BOT_MENU_CONFIG,
  CARD_CALLBACKS_CONFIG,
  GROUP_ALL_MESSAGES_CONFIG,
  GROUP_BOT_MESSAGES_CONFIG,
  GROUP_EVENTS_CONFIG,
  ImHistoryDeniedError,
  type ImGroupEvent,
  type ImKeyValue,
  type ImRich,
  type ImRichSender,
  type ImTransport,
  ImTextError,
} from "./types.js";
import { IM_AVATAR_IMAGES } from "./avatar-images.js";
import {
  dropBrokenAt,
  escapeTextAt,
  feishuTextAt,
  linkMentions,
  plainExcept,
  trimMentionToken,
  type ImMention,
} from "./im-mentions.js";

export type ImHubDeps = {
  attachmentSpace?: AttachmentSpace;
  requestWorktreeCleanup?: (batchId: string, ownerName: string) => boolean;
  store: ImStore;
  drivers: Partial<Record<ImChannel, ImChannelDriver>>;
  getRoom(roomId: string):
    | {
        id: string;
        name: string;
        archivedAt?: string | undefined;
        workspace?: string | undefined;
        branch?: string | undefined;
        lastActivityAt?: string | undefined;
        /** 主 Agent：私聊里没选对话对象时，不带 @ 的消息交给它 */
        leadAgent?: string | undefined;
      }
    | undefined;
  /** 未归档的房间，按创建时间排列。 */
  listRoomNames(): Array<{ id: string; name: string }>;
  listSessions?(roomId: string): Array<{ id: string; title: string; archived: boolean }>;
  hasSession?(roomId: string, otherThan?: { id: string; title: string }): boolean;
  getSession?(roomId: string, id: string): { title: string; archived: boolean } | undefined;
  createSession?(owner: Participant, title: string): string;
  waitingQuestionIds?(): string[];
  findParticipant(roomId: string, username: string): Participant | undefined;
  /** 这个成员是不是经邀请链接进来的访客（同名不等于房主本人） */
  isGuest?(participant: Participant): boolean;
  getMessage(id: string): ChatMessage | undefined;
  getInvocation(id: string): Invocation | undefined;
  /** 沿委派链向上的调用（不含自身，最近的在前） */
  invocationAncestors(id: string): Invocation[];
  /** 以房主身份发消息，走与网页发送相同的入库与派发 */
  post(owner: Participant, input: CreateMessageInput): ChatMessage;
  /** 撤回房主发的一条消息并停掉它派出的任务（和网页上的撤回同一套）：飞书里「改投」时撤回原来那条 */
  recall?(owner: Participant, messageId: string): void;
  /** 房间最近几条消息（从早到晚）：智能分配给小模型看各房间在聊什么 */
  recentMessages?(roomId: string, limit: number): ChatMessage[];
  /**
   * 智能分配用的小模型（见 im-room-guess.ts）；不给就只用关键词匹配。
   * guessTimeoutMs：等它多久，超时按关键词匹配，再对不上就进当前房间（默认 GUESS_TIMEOUT_MS）
   */
  guessRoom?: RoomGuesser;
  guessTimeoutMs?: number;
  /** 点选式回答：按提问里保存的题目校验后生成完整答案 */
  choose(
    owner: Participant,
    questionId: string,
    selected: string[],
    clientMessageId: string,
    other?: string,
  ): ChatMessage;
  /** 卡片按钮：重试 / 批准、忽略、追加对话轮数（与网页上的同名操作同一套校验） */
  retry(owner: Participant, invocationId: string): void;
  /** 卡片上的「停止」：与网页上的停止同一套校验 */
  cancel(owner: Participant, invocationId: string): void;
  dismiss(owner: Participant, invocationId: string): void;
  extendBudget(owner: Participant, turns: number): void;
  /** 一条消息触发的调用（进度卡片按它们画） */
  invocationsFor(messageId: string): Invocation[];
  /** 读出房间附件的内容，转发到 IM */
  readAttachment(
    id: string,
  ): Promise<{ name: string; mime: string; kind: string; data: Buffer } | undefined>;
  /**
   * 把 IM 发来的文件存成房主的待发附件，返回发消息时要带上的附件字段。
   * 存不下的（房间附件满了、一条消息带太多）不抛错，记进 failed（index 是 files 里的下标），
   * 存下了几个就带几个：文字照样进房间
   */
  saveFiles(
    owner: Participant,
    files: Array<{ name: string; data: Buffer }>,
    guest: boolean,
  ): Promise<
    Pick<CreateMessageInput, "attachments" | "onInsert"> & {
      failed?: Array<{ index: number; error: unknown }>;
    }
  >;
  /** 房间成员（/who 用） */
  participants(roomId: string): Participant[];
  /** 房间里进行中、等人回答的任务数（房间卡片上显示） */
  roomTasks(roomId: string): { running: number; waiting: number };
  /** 这条提问是否还在等人回答 */
  isWaiting(questionId: string): boolean;
  /** 网页地址，用于截断长消息时附上全文链接；query 是地址里额外带的参数（比如直接打开某封邮件） */
  webUrl(roomId: string, query?: Record<string, string>): string | undefined;
  /** 卡片按钮上的网页地址：带房主登录票，在没登录过的设备上点开也能直接进 */
  loginUrl?(
    connectionId: string,
    roomId: string,
    query?: Record<string, string>,
  ): string | undefined;
  onConnectionsChanged(roomId: string): void;
  /** 扫码连上了一个新的 IM 账号（匿名使用统计记「第一次用到」） */
  onConnected?(channel: string): void;
  /**
   * 飞书群自动建房：按新建房间的现有逻辑（本机 Agent 照常加入），并把房主加成成员。
   * 返回新房间；id 已被占用时抛 ROOM_EXISTS
   */
  createRoom?(input: { id: string; name: string; ownerName: string }): { id: string; name: string };
  /**
   * 房主是自己 Hive 里每个房间的成员：还没进过的房间（旧版本里 Agent 建的）补成离线成员，
   * 房间卡片、推送、切换房间才看得到；同名的是访客或 Agent 的房间不动。连上时调，重复调没有副作用
   */
  ensureOwnerRooms?(ownerName: string): void;
  /** 群改名同步房间显示名 */
  renameRoom?(roomId: string, name: string): void;
  /**
   * 群成员在房间里的访客身份：建一个离线的人类成员，并登记一个没有令牌的访客会话
   * （现有访客规则全部生效；网页拿不到令牌，没法冒充登录）。已存在就直接返回
   */
  ensureGuest?(roomId: string, username: string): Participant | undefined;
  /** 绑定、解绑这类变化：侧栏的飞书群标记要刷新 */
  onRoomGroupsChanged?(roomId: string): void;
  /** 审计（另记一份到 Server 日志） */
  audit?(action: string, detail: Record<string, string>): void;
  log(message: string, detail?: unknown): void;
  now?: () => number;
};

type LoginSession = {
  view: ImLoginView;
  abort: AbortController;
  codeWaiter?: ((code: string) => void) | undefined;
  ownerName: string;
  /** 新连接的语言：房主发起扫码时网页的语言 */
  locale?: ImLocale;
  /** 更新授权：给这条已有连接补开新功能，扫完保留它的默认房间和全部设置 */
  upgradeId?: string;
};

/** 一条私聊消息进哪个房间、怎么定的 */
type RouteDecision = {
  /** 引用/二次确认时锁定的会话。main 是显式主对话，省略时才读房间记忆。 */
  sessionId?: string;
  /** 选房时锁定的对象。null 表示按当时的房间默认规则发送。 */
  pickedTarget?: string | null;
  roomId: string;
  /** 发进去的正文（开头的 #房间 已去掉、@简写 已换成全名） */
  text: string;
  /** current：当前房间；directive：开头写的去处；reply：引用了那个房间的推送；sticky：最近一直在和它说话；auto：智能分配；reroute：改投 */
  how: "current" | "directive" | "reply" | "sticky" | "auto" | "reroute";
  /** 写了去处但没对上（照常进当前房间，回一句没找到） */
  missing?: { sigil: "#" | "@"; token: string };
  guess?: RoomGuess;
};

/** 文字可同步入库，附件需等下载、保存及最终入库结果。 */
const WAITING_FOR_AGENT = Symbol("waiting for agent");
type InboundResult =
  ChatMessage | Promise<ChatMessage | undefined> | typeof WAITING_FOR_AGENT | undefined;

type RouteNote = {
  /** 定房间时连接的当前房间 */
  home: string;
  how: RouteDecision["how"];
  missing?: RouteDecision["missing"];
  version: number;
  /** 这条带的、收下了的图片和文件（改投时重新下载） */
  files: NonNullable<ImInbound["files"]>;
};

/**
 * 自动分过去的消息：改投时撤回原消息、按原样重发。
 * notAnswer：那个房间有提问在等房主回答，这条没当成回答（卡片上说一声怎么作答）
 */
type RerouteEntry = {
  home: string;
  how: RouteDecision["how"];
  at: number;
  inbound: ImInbound;
  notAnswer?: true;
};
/** #前缀 对上几个房间时挂起的那条：选好房间再发 */
type RoutePick = {
  at: number;
  content: string;
  inbound: ImInbound;
  quote?: string | null | undefined;
  sessions?: Array<SessionRef & { recipient?: string; mentions?: string }>;
};

const MAX_ATTEMPTS = 8;
/** 补群里的历史消息：最近 7 天、最多 200 条（飞书消息列表一页最多 50 条，翻 4 页） */
export const BACKFILL_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const BACKFILL_LIMIT = 200;
/** 申请了读群里全部消息、飞书说还没权限（敏感权限等企业管理员批）：记在连接上，网页提示「等管理员批准」 */
const ALL_MESSAGES_DENIED_KEY = "allMessages:denied";
/** 申请了收群里别的机器人的消息、飞书上还没批（查「租户授权状态」得知）：网页提示「等管理员批准」 */
const BOT_MESSAGES_DENIED_KEY = "botMessages:denied";
/** 还没批时，打开群面板顺带再查一次授权状态：最多这么久查一次 */
const PENDING_RECHECK_MS = 60_000;
/** 推送暂停期间，待发的往后放这么久（收到你的消息就立刻补发，不用等到点） */
const HELD_POSTPONE_MS = 7 * 24 * 60 * 60_000;
/** 连接报错时说明「要重新扫码」的那几种 */
const RELOGIN_KEYS = new Set(["error.im.wechatExpired", "error.im.wechatSignedOut"]);
/** 「全部 Agent 消息」档的合并窗口 */
export const DIGEST_WINDOW_MS = 3 * 60_000;
/**
 * Agent 照房主要求发进群时等第一次发送结果的上限：图片多时要先一张张传（整张卡片最多 25 秒），
 * 再留出发卡片的时间；和 hive_wait 一样不超过 30 秒，免得撞上各 CLI 的工具调用超时
 */
export const GROUP_POST_WAIT_MS = 30_000;

/**
 * 群里别的机器人（智能体）接话：房间里的 Agent 在群里真 @ 了它（记成 botAsk:群:open_id），
 * 之后这么久之内它回复我们的消息或 @ 我们，就唤醒那个 Agent 接着聊；超时的只同步进房间
 */
export const BOT_ASK_WINDOW_MS = 30 * 60_000;
const BOT_ASK_KEY = "botAsk:";
type BotAsk = { agent: string; roomId: string; at: number };
/**
 * 同一个群里同一个机器人，自上次有人在房间里说话以来最多唤醒 Agent 这么多次：
 * 两边都是程序，互相回复会刷个不停（它们的消息不受 Agent 互相 @ 的防循环预算管）。
 * 到数就停下、在房间里说一声，等人在房间里说句话再重新计数；隔了 BOT_WAKE_IDLE_MS 没来回也重新计数
 */
export const BOT_WAKE_LIMIT = 10;
export const BOT_WAKE_IDLE_MS = 60 * 60_000;
const BOT_WAKE_KEY = "botWake:";
type BotWake = { count: number; at: number; paused?: true };
/**
 * 群里的名字对应谁（groupName:群:小写名字 → { id, name }）、反过来平台 ID 叫什么（groupIdName:ID → 名字）、
 * 哪些是别的机器人（groupBot:ID）：从群消息的 @ 和别的机器人的发言里记下（见 rememberGroupNames）
 */
const GROUP_NAME_KEY = "groupName:";
const GROUP_ID_NAME_KEY = "groupIdName:";
const GROUP_BOT_KEY = "groupBot:";

/** 发进一个群的结果：sent 刚发出；already_sent 之前发过（自动推送或上次调用）；sending 还在传图片、发完照常进群 */
export type ImGroupPostResult = {
  group: string;
  status: "sent" | "already_sent" | "sending" | "failed";
  error?: string;
};
const LOGIN_TTL_MS = 10 * 60_000;
const LEVELS: readonly ImDeliveryLevel[] = ["mine", "im", "agents", "all"];

function levelName(locale: ImLocale, level: ImDeliveryLevel): string {
  return imText(locale, `im.level.${level}.name`);
}

/** 档位的完整说明，如「全部消息（默认）：默认房间的普通消息……」；「（默认）」按渠道标（飞书 all、个人微信 mine） */
function levelText(locale: ImLocale, level: ImDeliveryLevel, channel: ImChannel): string {
  const fallback = level === defaultImDeliveryLevel(channel);
  return imText(locale, "im.level.full", {
    name: `${levelName(locale, level)}${fallback ? imText(locale, "im.level.default") : ""}`,
    desc: imText(locale, `im.level.${level}.desc`),
  });
}

function describe(error: unknown, locale: ImLocale = "zh-CN"): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; msg?: unknown; code?: unknown };
    const text = value.message ?? value.msg;
    if (typeof text === "string" && text) return text;
    if (value.code !== undefined)
      return imText(locale, "im.error.code", { code: String(value.code) });
  }
  return String(error);
}

/** 服务端自己抛的错误码（HiveError）；别的错误没有 */
function hiveCode(error: unknown): string | undefined {
  return error instanceof HiveError ? error.code : undefined;
}

/** 没存进房间的一个附件：是图还是文件、为什么 */
type UnsavedFile = { kind: "image" | "file"; error: unknown };

/** 错误的结构化文案（服务端自己的提示）；平台、网络原样返回的错误没有 */
function errorTextOf(error: unknown): ServerText | undefined {
  if (error instanceof ImTextError) return error.text;
  if (error instanceof HiveError) return error.text;
  return undefined;
}

/** 扫码会话的失败原因：中文给旧网页，errorText 给网页按语言显示 */
function loginError(error: unknown): Pick<ImLoginView, "error" | "errorText"> {
  const text = errorTextOf(error);
  return { error: describe(error), ...(text ? { errorText: text } : {}) };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 40);
}

/**
 * 收到的消息（连同读出的上下文）去掉 Hive 签发的房主登录票，不管是谁发的：
 * 单条转发 Hive 发的文字时，平台上看不出原来是机器人发的；人贴进来排查也不该留在房间里
 */
function withoutHiveTickets(message: ImInbound): ImInbound {
  const { context } = message;
  return {
    ...message,
    text: stripHiveTickets(message.text),
    ...(context
      ? {
          context: {
            ...context,
            items: context.items.map((item) => ({ ...item, text: stripHiveTickets(item.text) })),
          },
        }
      : {}),
  };
}

/** 正文里的 @ 换成全角：推到 IM 的内容只是转述，不能在 IM 侧被当成提及 */
function plain(text: string): string {
  return text.replace(/@/g, "＠");
}

/** 房间指令接受开头的全角 ＠，私聊实际选人也要认同一个名字。不转换引用和正文里的全角示例。 */
function privateText(text: string): string {
  return text.trim().replace(/^＠(?=[\p{L}\p{N}_.-])/u, "@");
}

/**
 * IM 中枢：管理房间的 IM 连接，把房主在 IM 里发的消息以房主本人身份送进房间，
 * 再把由此发起的任务结果、@ 房主的消息和需要房主回答的提问送回原来的 IM 会话。
 * - 身份：只认扫码的那个人；其他人发来的消息不进房间。
 * - 去重：平台重推的同一条消息只处理一次（入站去重表 + 消息的 clientMessageId）。
 * - 出站：先入持久化队列再发，失败按退避重试，重启后继续；自己发出的消息不会再被收回来。
 */
export class ImHub {
  private readonly attachmentActions = new AttachmentCardActions();
  private readonly transports = new Map<string, ImTransport>();
  private readonly logins = new Map<string, LoginSession>();
  private pumpTimer: NodeJS.Timeout | undefined;
  private pumping = false;
  /** 上次清掉待发太久的「只发一次」推送（见 ImStore.expireTransient）的时间 */
  private transientSweptAt = 0;
  private closed = false;
  /** 正在把这个连接收到的 IM 消息发进房间：它产生的房间消息不再推回同一个连接 */
  private posting: string | undefined;
  /** 正在处理这个连接的卡片作答：卡片由回调应答直接更新 */
  private answeringFromCard: { connectionId: string; externalId: string } | undefined;
  /** 每个私聊会话里正在等小模型判断的消息：后面来的排在它后面，按到达顺序进房间 */
  private readonly routeChains = new Map<string, Promise<void>>();
  /** 只跟踪还在自动选房队列中的原输入。等待人工选择或附件下载的输入仍按未投递处理。 */
  private readonly queuedInputs = new Map<string, { chatId: string; posted: string | null }>();
  /** 同一张私聊卡片上的进度和改投结果按顺序写回飞书。 */
  private readonly routeUpdates = new Map<string, Promise<void>>();
  /** 这条 IM 消息是怎么定的房间（发进房间之后 afterInbound 取走：记粘性、给提示、留改投） */
  private readonly routeNotes = new Map<string, RouteNote>();
  /** 小模型连续失败几次后先歇一阵，这段时间只用关键词匹配 */
  private guessFailures = 0;
  private guessPausedUntil = 0;

  constructor(private readonly deps: ImHubDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 这个连接用的语言：扫码时跟随房主网页的语言，之后用 /lang 或控制面板切换 */
  private localeOf(connection: StoredConnection): ImLocale {
    return imLocaleOf(connection.config.locale);
  }

  private t(connection: StoredConnection, key: ImTextKey, params?: ImTextParams): string {
    return imText(this.localeOf(connection), key, params);
  }

  /** 服务端给的结构化文案（调用状态说明、代发的系统消息）按连接的语言渲染；没有或不认识时用中文原文 */
  private serverText(
    connection: StoredConnection,
    text: WireServerText | undefined,
    fallback: string,
  ): string {
    return renderServerText(text, this.localeOf(connection)) ?? fallback;
  }

  /**
   * 代发邮件的申请：批准时必须看得到全部内容（审批是唯一的关）。IM 里放不下全文时不给「允许」，
   * 卡片上、文字里都写「请到网页上批准」，在 IM 里回复、点选也不算批准
   */
  private mailApprovalFits(connection: StoredConnection, message: ChatMessage): boolean {
    if (message.approval?.tool !== "hive_mail_send") return true;
    const driver = this.deps.drivers[connection.channel];
    const limit = this.cardsEnabled(connection)
      ? (driver?.richTextLength ?? 4000)
      : (driver?.maxTextLength ?? 1800);
    // 留出房间名、发送者、作答提示这些的位置
    return plain(this.messageText(connection, message)).length + 300 <= limit;
  }

  /**
   * 推到 IM 的正文：服务端代发的消息（回执、定时任务……）有结构化文案时按连接语言渲染；
   * 提问的问题和选项是 Agent 写的，仍从原文里取（再按连接语言重排提示），人和 Agent 写的照原文
   */
  private messageText(connection: StoredConnection, message: ChatMessage): string {
    if (message.kind === "question") return message.content;
    return this.serverText(connection, message.text, message.content);
  }

  setLocale(id: string, locale: ImLocale): ImConnection {
    return this.view(this.setLocaleOf(this.require(id), locale));
  }

  private setLocaleOf(connection: StoredConnection, locale: ImLocale): StoredConnection {
    const updated =
      this.deps.store.update(connection.id, { config: { ...connection.config, locale } }) ??
      connection;
    this.refreshBotMenu(connection.id);
    this.deps.onConnectionsChanged(connection.roomId);
    return updated;
  }

  channels(): ImChannelsInfo {
    return {
      feishu: { enabled: Boolean(this.deps.drivers.feishu) },
      wechat: { enabled: Boolean(this.deps.drivers.wechat) },
    };
  }

  list(roomId: string): ImConnection[] {
    return this.deps.store.listConnections(roomId).map((connection) => this.view(connection));
  }

  /** 房主的全部连接：连接不再属于某个房间，房间只是「默认发到哪」 */
  listAll(): ImConnection[] {
    return this.deps.store.listConnections().map((connection) => this.view(connection));
  }

  /** 网页上改默认房间：和 /room 同一套校验（房间存在、没归档、房主本人在里面） */
  setRoom(id: string, roomId: string): ImConnection {
    const connection = this.require(id);
    const room = this.deps.getRoom(roomId);
    if (!room || room.archivedAt) {
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.im.roomNotFound"));
    }
    if (!this.ownerOf(connection, room.id)) {
      throw new HiveError("NOT_A_MEMBER", serverText("error.im.notRoomMember"));
    }
    this.switchRoom(connection, room.id);
    return this.view(this.require(id));
  }

  /** 连接状态说明的结构化文案：只在内存里（状态说明本来就是暂时的，重启后会重新连接、重新报） */
  private readonly detailTexts = new Map<string, ServerText>();

  private view(connection: StoredConnection): ImConnection {
    const view = publicConnection(connection, this.deps.store.deliveryStats(connection.id));
    const text = this.detailTexts.get(connection.id);
    const detailText = text && connection.detail === zhText(text) ? text : undefined;
    const held = this.heldSince(connection);
    const attention: ImConnection["attention"] =
      connection.status === "error" && detailText && RELOGIN_KEYS.has(detailText.key)
        ? "relogin"
        : held
          ? "needs_message"
          : connection.status === "connected" &&
              view.delivery.lastStatus &&
              view.delivery.lastStatus !== "sent"
            ? "push_failing"
            : undefined;
    const missing = this.missingCapabilities(connection);
    return {
      ...view,
      roomName: this.roomName(connection.roomId),
      ...(detailText ? { detailText } : {}),
      ...(attention ? { attention } : {}),
      ...(held ? { heldSince: held } : {}),
      ...(missing.length ? { missingCapabilities: missing } : {}),
    };
  }

  /**
   * 现在扫码会开通、这个连接扫码时还没有的能力（见各渠道驱动的 capabilities）。
   * config 里没有这一项才算缺；"0" 是房主自己关掉的（/cards off），不催他
   */
  private missingCapabilities(connection: StoredConnection): string[] {
    const driver = this.deps.drivers[connection.channel];
    const capabilities = driver?.capabilitiesFor?.(connection.config) ?? driver?.capabilities ?? [];
    return capabilities.filter((key) => connection.config[key] === undefined);
  }

  /** 上次查授权状态的时间（按连接）：群面板顺带再查时限频 */
  private readonly pendingCheckedAt = new Map<string, number>();

  /**
   * 查一次哪些能力申请了还没批（目前只有收群里别的机器人的消息），记在连接上给群面板看。
   * 查不了（接口报错）时沿用上次的结果
   */
  private async refreshPending(connectionId: string): Promise<void> {
    const connection = this.requireConnection(connectionId);
    const transport = this.transports.get(connectionId);
    if (!connection || !transport?.pendingCapabilities) return;
    if (connection.config[GROUP_BOT_MESSAGES_CONFIG] !== "1") return;
    this.pendingCheckedAt.set(connectionId, this.now());
    const pending = await transport.pendingCapabilities().catch(() => undefined);
    if (!pending || this.transports.get(connectionId) !== transport) return;
    if (pending.includes(GROUP_BOT_MESSAGES_CONFIG)) {
      if (!this.deps.store.kvGet(connectionId, BOT_MESSAGES_DENIED_KEY)) {
        this.deps.store.kvSet(connectionId, BOT_MESSAGES_DENIED_KEY, String(this.now()));
      }
    } else {
      this.botMessagesGranted(connection);
    }
  }

  /** 收得到群里别的机器人的消息了：去掉「等管理员批准」 */
  private botMessagesGranted(connection: StoredConnection): void {
    if (this.deps.store.kvGet(connection.id, BOT_MESSAGES_DENIED_KEY)) {
      this.deps.store.kvDelete(connection.id, BOT_MESSAGES_DENIED_KEY);
    }
  }

  /* ---------- 个人微信：要你先发一条消息才能继续推 ---------- */

  /**
   * 个人微信（iLink）只能在你给机器人发过消息之后推送：没收到过消息时 SDK 报 NoContextError；
   * 发过一阵之后服务端返回「prepare failed」（实测在你最后一次发消息后推了 10 条，第 11 条起全部失败）。
   * 这两种都不是重试能好的，暂停这个连接的推送、等你下一条消息到了再补发，不悄悄重试 8 次再放弃。
   */
  private needsUserMessage(connection: StoredConnection, error: unknown): boolean {
    if (connection.channel !== "wechat") return false;
    const value = error as { name?: unknown; code?: unknown; message?: unknown } | undefined;
    return (
      value?.name === "NoContextError" ||
      value?.code === "NO_CONTEXT" ||
      (typeof value?.message === "string" && /prepare failed/i.test(value.message))
    );
  }

  private heldSince(connection: StoredConnection): string | undefined {
    return this.deps.store.kvGet(connection.id, "held:needsMessage");
  }

  /** 暂停推送：待发的都往后放，不占发送队列；用别的 IM 提醒一次（微信这边已经发不出去了） */
  private hold(connection: StoredConnection, error: unknown): void {
    if (!this.heldSince(connection)) {
      this.deps.store.kvSet(connection.id, "held:needsMessage", new Date(this.now()).toISOString());
      this.deps.log("im push held until the owner sends a message", describe(error));
      this.notifyOwner(
        { key: "im.held.otherChannel", params: { label: connection.label } },
        (other) => other.id !== connection.id && other.ownerName === connection.ownerName,
      );
    }
    this.deps.store.postponePending(connection.id, this.now() + HELD_POSTPONE_MS);
    this.deps.onConnectionsChanged(connection.roomId);
  }

  /**
   * 你发来了消息：恢复推送，把暂停期间攒下的合成一条补发。
   * 合成一条而不是逐条补发：微信每收到你一条消息后能推的条数有限，逐条补发会很快又被卡住。
   * 已经过时的（问题已回答、任务状态已变）不再补；放不下的只给条数，到网页看。
   */
  private async release(connection: StoredConnection, chatId: string): Promise<void> {
    if (!this.heldSince(connection)) return;
    this.deps.store.kvDelete(connection.id, "held:needsMessage");
    const transport = this.transports.get(connection.id);
    const driver = this.deps.drivers[connection.channel];
    const items = this.deps.store.pendingFor(connection.id).filter((item) => {
      if (this.stillRelevant(item)) return true;
      this.deps.store.markSkipped(item.id);
      return false;
    });
    this.deps.onConnectionsChanged(connection.roomId);
    if (!transport || !items.length) return;
    const limit = driver?.maxTextLength ?? 1800;
    const separator = "\n\n———\n\n";
    const header = this.t(connection, "im.held.caughtUp", { count: items.length });
    // 从最新的往前放，放不下的较早几条只在开头说一声
    const kept: OutboxItem[] = [];
    let length = header.length + 80;
    for (const item of [...items].reverse()) {
      const next = length + item.text.length + separator.length;
      if (kept.length && next > limit) break;
      kept.unshift(item);
      length = next;
    }
    // 微信合并补发只容得下提问、放不下它紧前面的分析时，整组留到网页查看。
    const first = kept[0];
    const before = items[items.length - kept.length - 1];
    if (
      first?.check?.kind === "question" &&
      before?.messageId &&
      this.deps.getMessage(first.check.messageId)?.replyToMessageId === before.messageId
    )
      kept.shift();
    const dropped = items.length - kept.length;
    const text = this.clip(
      connection,
      [
        header,
        ...(dropped ? [this.t(connection, "im.held.older", { count: dropped })] : []),
        kept.map((item) => item.text).join(separator),
      ].join("\n\n"),
      connection.roomId,
      limit,
    );
    try {
      await transport.sendText(chatId, text);
      for (const item of items) {
        if (kept.includes(item)) this.deps.store.markSent(item.id);
        else this.deps.store.markSkipped(item.id);
      }
    } catch (error) {
      if (this.needsUserMessage(connection, error)) this.hold(connection, error);
      else this.deps.log("im catch-up failed", error);
    } finally {
      this.deps.onConnectionsChanged(connection.roomId);
    }
  }

  setLevel(id: string, level: ImDeliveryLevel): ImConnection {
    const connection = this.require(id);
    this.deps.store.setLevel(id, level);
    this.deps.onConnectionsChanged(connection.roomId);
    return this.view(this.require(id));
  }

  start(): void {
    for (const connection of this.deps.store.listConnections()) {
      if (connection.status !== "paused") void this.connect(connection);
    }
    this.pumpTimer = setInterval(() => void this.pump(), 3_000);
    this.pumpTimer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    if (this.botMenuTimer) clearTimeout(this.botMenuTimer);
    this.botMenus.clear();
    // 还没到点的任务卡片刷新不再发：Server 关了以后数据库也关了
    for (const timer of this.taskTimers.values()) clearTimeout(timer);
    this.taskTimers.clear();
    for (const login of this.logins.values()) login.abort.abort();
    await Promise.allSettled([...this.transports.values()].map((transport) => transport.close()));
    this.transports.clear();
  }

  /* ---------- 扫码连接 ---------- */

  startLogin(
    roomId: string,
    channel: ImChannel,
    ownerName: string,
    options: { locale?: ImLocale; upgradeId?: string } = {},
  ): ImLoginView {
    const driver = this.deps.drivers[channel];
    if (!driver) throw new HiveError("IM_DISABLED", serverText("error.im.channelDisabled"));
    const owner = this.deps.findParticipant(roomId, ownerName);
    if (!owner || owner.type !== "human") {
      throw new HiveError("NOT_A_MEMBER", serverText("error.im.notMember"));
    }
    if (options.upgradeId && this.require(options.upgradeId).channel !== channel) {
      throw new HiveError("IM_NOT_FOUND", serverText("error.im.connectionNotFound"));
    }
    // 同一个房间同一渠道同时只跑一个扫码流程
    for (const [id, login] of this.logins) {
      if (login.view.roomId === roomId && login.view.channel === channel && this.isOpen(login)) {
        login.abort.abort();
        this.logins.delete(id);
      }
    }
    const id = randomUUID();
    const login: LoginSession = {
      view: { id, channel, roomId, status: "starting" },
      abort: new AbortController(),
      ownerName: owner.username,
      ...(options.locale ? { locale: options.locale } : {}),
      ...(options.upgradeId ? { upgradeId: options.upgradeId } : {}),
    };
    this.logins.set(id, login);
    void this.runLogin(login, driver);
    const timer = setTimeout(() => {
      if (this.isOpen(login))
        this.finishLogin(login, {
          status: "failed",
          ...loginError(new ImTextError(serverText("error.im.loginTimeout"))),
        });
      login.abort.abort();
      setTimeout(() => this.logins.delete(id), 60_000).unref();
    }, LOGIN_TTL_MS);
    timer.unref();
    return login.view;
  }

  getLogin(id: string): ImLoginView | undefined {
    return this.logins.get(id)?.view;
  }

  cancelLogin(id: string): ImLoginView | undefined {
    const login = this.logins.get(id);
    if (!login) return undefined;
    if (this.isOpen(login)) {
      login.abort.abort();
      this.finishLogin(login, { status: "cancelled" });
    }
    return login.view;
  }

  submitCode(id: string, code: string): ImLoginView | undefined {
    const login = this.logins.get(id);
    if (!login) return undefined;
    if (login.view.status !== "need_code" || !login.codeWaiter) {
      throw new HiveError("IM_NO_CODE", serverText("error.im.noCodeNeeded"));
    }
    const resolve = login.codeWaiter;
    login.codeWaiter = undefined;
    this.updateLogin(login, { status: "connecting" });
    resolve(code);
    return login.view;
  }

  private isOpen(login: LoginSession): boolean {
    return !["succeeded", "failed", "cancelled"].includes(login.view.status);
  }

  private updateLogin(login: LoginSession, patch: Partial<ImLoginView>): void {
    login.view = { ...login.view, ...patch };
  }

  private finishLogin(login: LoginSession, patch: Partial<ImLoginView>): void {
    const rest: ImLoginView = { ...login.view };
    delete rest.qrDataUrl;
    delete rest.qrUrl;
    delete rest.expiresAt;
    login.view = { ...rest, ...patch };
    login.codeWaiter = undefined;
  }

  private loginKv(loginId: string): ImKeyValue {
    const namespace = `login:${loginId}`;
    return {
      get: (key) => this.deps.store.kvGet(namespace, key),
      set: (key, value) => this.deps.store.kvSet(namespace, key, value),
      delete: (key) => this.deps.store.kvDelete(namespace, key),
    };
  }

  private async runLogin(login: LoginSession, driver: ImChannelDriver): Promise<void> {
    const namespace = `login:${login.view.id}`;
    const upgrade = login.upgradeId ? this.deps.store.getConnection(login.upgradeId) : undefined;
    try {
      const result = await driver.login({
        signal: login.abort.signal,
        kv: this.loginKv(login.view.id),
        ...(login.locale ? { locale: login.locale } : {}),
        ...(upgrade ? { upgrade: { config: upgrade.config } } : {}),
        onQr: (url, expiresIn) => {
          if (!this.isOpen(login)) return;
          void QRCode.toDataURL(url, { margin: 1, width: 240 }).then((qrDataUrl) => {
            if (!this.isOpen(login)) return;
            this.updateLogin(login, {
              status: "waiting_scan",
              qrUrl: url,
              qrDataUrl,
              ...(expiresIn
                ? { expiresAt: new Date(this.now() + expiresIn * 1_000).toISOString() }
                : {}),
            });
          });
        },
        onScanned: () => {
          if (this.isOpen(login)) this.updateLogin(login, { status: "scanned" });
        },
        requestCode: (isRetry) =>
          new Promise<string>((resolve, reject) => {
            if (!this.isOpen(login))
              return reject(new ImTextError(serverText("error.im.cancelled")));
            login.codeWaiter = resolve;
            this.updateLogin(login, {
              status: "need_code",
              ...(isRetry ? loginError(new ImTextError(serverText("error.im.wrongCode"))) : {}),
            });
            login.abort.signal.addEventListener(
              "abort",
              () => reject(new ImTextError(serverText("error.im.cancelled"))),
              {
                once: true,
              },
            );
          }),
      });
      if (!this.isOpen(login)) {
        this.deps.store.kvDelete(namespace);
        return;
      }
      this.updateLogin(login, { status: "connecting" });
      const connection = this.saveConnection(login, driver, result);
      this.deps.store.kvMove(namespace, connection.id);
      this.finishLogin(login, { status: "succeeded", connectionId: connection.id });
      this.deps.onConnectionsChanged(connection.roomId);
      this.deps.onConnected?.(connection.channel);
      void this.connect(connection);
    } catch (error) {
      this.deps.store.kvDelete(namespace);
      if (!this.isOpen(login)) return;
      this.finishLogin(login, {
        status: login.abort.signal.aborted ? "cancelled" : "failed",
        ...loginError(error),
      });
    }
  }

  private saveConnection(
    login: LoginSession,
    driver: ImChannelDriver,
    result: Awaited<ReturnType<ImChannelDriver["login"]>>,
  ): StoredConnection {
    const identity = result.config[result.identityKey];
    const existing = identity
      ? this.deps.store.findByIdentity(driver.channel, result.identityKey, identity)
      : undefined;
    // 更新授权只更新原来那条连接：扫码时换成了别的应用，什么都不改，免得多出一条连接
    if (login.upgradeId && existing?.id !== login.upgradeId) {
      const target = this.deps.store.getConnection(login.upgradeId);
      throw new ImTextError(
        target
          ? serverText("error.im.upgradeMismatch", { label: target.label })
          : serverText("error.im.connectionNotFound"),
      );
    }
    if (existing) {
      // 已经连过的同一个机器人 / 账号：换了扫码人就拒绝，避免别人顶替房主身份
      if (existing.ownerActorId !== result.ownerActorId) {
        throw new ImTextError(serverText("error.im.takenByOther"));
      }
      void this.disconnectTransport(existing.id);
      this.deps.store.updateSecret(existing.id, result.secret);
      // 换了凭据，SDK 的旧状态作废；我们自己记的私聊 / 群、选过的对象、补历史与防重复提醒记录留着，
      // 否则扫完码私聊里点出来的卡片会被当成群卡片、去掉只有房主能点的按钮，
      // 已经补过历史的群也会再翻一遍历史（见 KV_KEPT_ON_RESCAN）
      this.deps.store.kvDelete(existing.id, undefined, KV_KEPT_ON_RESCAN);
      // 重新扫码保留之前的设置（语言、接收范围等都在 config 里），扫码结果里的应用信息和新开通的能力覆盖上去
      const locale = existing.config.locale ?? login.locale;
      // 房主自己关掉的能力（"0"，比如 /cards off）扫完码仍然关着，不被扫码结果里的 "1" 盖回去
      const turnedOff = Object.fromEntries(
        (driver.capabilities ?? [])
          .filter((key) => existing.config[key] === "0")
          .map((key) => [key, "0"]),
      );
      const upgrade = login.upgradeId === existing.id;
      const moved = this.deps.store.update(existing.id, {
        // 更新授权不挪默认房间；重新扫码沿用以前的做法，挪到发起扫码的房间
        ...(upgrade ? {} : { roomId: login.view.roomId, ownerName: login.ownerName }),
        label: result.label,
        config: {
          ...existing.config,
          ...result.config,
          ...turnedOff,
          ...(locale ? { locale } : {}),
        },
      })!;
      if (moved.roomId !== existing.roomId) this.deps.onConnectionsChanged(existing.roomId);
      return this.deps.store.setStatus(moved.id, "connecting")!;
    }
    return this.deps.store.createConnection({
      roomId: login.view.roomId,
      channel: driver.channel,
      ownerName: login.ownerName,
      ownerActorId: result.ownerActorId,
      label: result.label,
      config: { ...result.config, ...(login.locale ? { locale: login.locale } : {}) },
      secret: result.secret,
    });
  }

  /* ---------- 连接生命周期 ---------- */

  private kvOf(connectionId: string): ImKeyValue {
    return {
      get: (key) => this.deps.store.kvGet(connectionId, key),
      set: (key, value) => this.deps.store.kvSet(connectionId, key, value),
      delete: (key) => this.deps.store.kvDelete(connectionId, key),
    };
  }

  private setStatus(
    id: string,
    status: ImConnection["status"],
    detailInput?: string | ServerText,
  ): void {
    const detail = typeof detailInput === "object" ? zhText(detailInput) : detailInput;
    if (typeof detailInput === "object") this.detailTexts.set(id, detailInput);
    else this.detailTexts.delete(id);
    const current = this.deps.store.getConnection(id);
    if (!current || (current.status === status && current.detail === detail)) return;
    // 暂停是房主的决定，传输层迟到的状态不能把它改回来
    if (current.status === "paused" && status !== "paused") return;
    this.deps.store.setStatus(id, status, detail);
    this.deps.onConnectionsChanged(current.roomId);
  }

  private async connect(connection: StoredConnection): Promise<void> {
    if (this.closed) return;
    const driver = this.deps.drivers[connection.channel];
    if (!driver) {
      this.setStatus(connection.id, "error", serverText("error.im.channelOff"));
      return;
    }
    await this.disconnectTransport(connection.id);
    let transport: ImTransport;
    try {
      transport = driver.createTransport({
        config: connection.config,
        secret: this.deps.store.secretOf(connection.id) ?? "",
        kv: this.kvOf(connection.id),
        // /lang 随时会改：每次用时按连接现在的语言
        locale: () => this.localeOf(this.deps.store.getConnection(connection.id) ?? connection),
      });
    } catch (error) {
      this.setStatus(connection.id, "error", errorTextOf(error) ?? describe(error));
      return;
    }
    this.transports.set(connection.id, transport);
    this.setStatus(connection.id, "connecting");
    try {
      await transport.start({
        sessionVersion: () => this.sessionVersion(connection.id),
        quoteStamp: (externalId, chatId) => {
          try {
            return this.receivedStamp(connection, externalId, chatId);
          } catch (error) {
            this.deps.log("im quote lookup failed", error);
            return null;
          }
        },
        watchMentions: (message, pendingCard) => {
          try {
            const current = this.deps.store.getConnection(connection.id);
            return current && this.watchMentions(current, message, pendingCard);
          } catch (error) {
            this.deps.log("im mention lookup failed", error);
            return () => false;
          }
        },
        onMessage: (message, version, quote, checkMentions) => {
          try {
            this.handleInbound(connection.id, message, version, quote, checkMentions);
          } catch (error) {
            this.deps.log("im inbound failed", error);
          }
        },
        contextWanted: (message) => {
          try {
            return this.contextWanted(connection.id, message);
          } catch (error) {
            this.deps.log("im context policy failed", error);
            return undefined;
          }
        },
        nameOf: (userId) => this.nameOf(connection.id, userId),
        onStatus: (status, detail) => {
          if (this.transports.get(connection.id) !== transport) return;
          this.setStatus(connection.id, status, detail);
          if (status === "connected") this.refreshBotMenu(connection.id);
        },
        onGroupEvent: (event) => {
          void this.handleGroupEvent(connection.id, event).catch((error: unknown) => {
            this.deps.log("im group event failed", error);
          });
        },
        onAction: (action) => {
          try {
            return this.handleAction(connection.id, action);
          } catch (error) {
            this.deps.log("im card action failed", error);
            const current = this.deps.store.getConnection(connection.id) ?? connection;
            return {
              toast: {
                type: "error",
                text: this.t(current, "im.action.failed", {
                  error: describe(error, this.localeOf(current)),
                }),
              },
            };
          }
        },
      });
      if (this.transports.get(connection.id) === transport) {
        this.setStatus(connection.id, "connected");
        void this.pump();
        // 旧版本里 Agent 建的房间没把房主加成成员：连上时补齐，房间卡片里才列得出、切得过去
        try {
          this.deps.ensureOwnerRooms?.(connection.ownerName);
        } catch (error) {
          this.deps.log("im ensure owner rooms failed", describe(error));
        }
        // 扫码时申请了机器人菜单：把那排按钮下发给扫码的人（飞书默认收在单聊输入框左边的菜单里）
        if (connection.config[BOT_MENU_CONFIG] === "1" && transport.setBotMenu) {
          this.botMenus.set(connection.id, { queued: false, roomId: connection.roomId });
          this.refreshBotMenu(connection.id);
        }
        // 申请了还要管理员批的权限：查一次批没批，群面板据此提示「等管理员批准」
        void this.refreshPending(connection.id);
        // 刚补上读全部消息的权限（更新授权后重连）、或上次还没批下来：把还没补过的群补一遍
        for (const group of this.deps.store.boundGroupsOf(connection.id)) {
          void this.queuePassive(connection.id, group.chatId, () =>
            this.backfillOnce(connection.id, group.chatId),
          );
        }
      }
    } catch (error) {
      if (this.transports.get(connection.id) === transport) {
        this.botMenus.delete(connection.id);
        this.transports.delete(connection.id);
        this.setStatus(connection.id, "error", errorTextOf(error) ?? describe(error));
      }
    }
  }

  private readonly botMenus = new Map<
    string,
    {
      roomId: string;
      queued: boolean;
      sent?: string;
      failure?: { signature: string; retryAt: number; attempts: number };
    }
  >();
  private readonly botMenuWrites = new Map<string, Promise<void>>();
  private botMenuTimer: NodeJS.Timeout | undefined;

  /** 房间、成员可能同时变化很多次（比如一批 Agent 重连），合并刷新。不在每次发消息时下发菜单。 */
  scheduleBotMenus(agentRoomId?: string): void {
    if (this.closed || !this.botMenus.size || this.botMenuTimer) return;
    // 其它房间的 Agent 上下线不会影响当前成员菜单。
    if (agentRoomId && ![...this.botMenus.values()].some((menu) => menu.roomId === agentRoomId))
      return;
    this.botMenuTimer = setTimeout(() => {
      this.botMenuTimer = undefined;
      for (const id of this.botMenus.keys()) this.refreshBotMenu(id);
    }, 500);
    this.botMenuTimer.unref();
  }

  /** 菜单每次整份覆盖。同一连接的下发、重连和收回按顺序执行，旧请求不能最后才生效。 */
  private queueBotMenuWrite(id: string, write: () => Promise<void>): void {
    const pending = (this.botMenuWrites.get(id) ?? Promise.resolve())
      .then(write)
      .catch((error: unknown) => {
        // SDK 的错误对象可能含请求头，日志只记一句原因。
        this.deps.log("im bot menu failed", describe(error));
      })
      .finally(() => {
        if (this.botMenuWrites.get(id) === pending) this.botMenuWrites.delete(id);
      });
    this.botMenuWrites.set(id, pending);
  }

  private refreshBotMenu(id: string): void {
    const state = this.botMenus.get(id);
    if (!state || state.queued) return;
    state.queued = true;
    this.queueBotMenuWrite(id, async () => {
      state.queued = false;
      // 等待期间可能暂停、重扫或切了好几次，按现在的连接和选择生成。
      if (this.closed || this.botMenus.get(id) !== state) return;
      const connection = this.requireConnection(id);
      const transport = this.transports.get(id);
      if (!connection || !transport?.setBotMenu) return;
      state.roomId = connection.roomId;
      const { items } = this.botMenu(connection);
      const signature = JSON.stringify(items);
      if (state.sent === signature) return;
      const failure = state.failure?.signature === signature ? state.failure : undefined;
      if (failure && this.now() < failure.retryAt) return;
      // 请求超时时飞书可能已收到，旧的成功记录也不能再用于去重。
      delete state.sent;
      delete state.failure;
      try {
        await transport.setBotMenu(connection.ownerActorId, items);
        state.sent = signature;
      } catch (error) {
        const attempts = (failure?.attempts ?? 0) + 1;
        const delay = attempts === 1 ? 3_000 : attempts === 2 ? 30_000 : 300_000;
        state.failure = { signature, attempts, retryAt: this.now() + delay };
        throw error;
      }
    });
  }

  private botMenu(connection: StoredConnection) {
    const rooms = this.memberRooms(connection);
    const agents = rooms.some((room) => room.id === connection.roomId)
      ? this.targetAgents(connection.roomId)
      : [];
    return buildBotMenu({
      connectionId: connection.id,
      locale: this.localeOf(connection),
      roomId: connection.roomId,
      rooms,
      recent: this.recentRooms(connection),
      sessions: this.hasSessions(connection),
      agents,
      target: this.targetOf(connection, connection.roomId, agents),
    });
  }

  private chooseFromBotMenu(connection: StoredConnection, message: ImInbound, key: string): void {
    if (message.chatType !== "p2p" || connection.config[BOT_MENU_CONFIG] !== "1") return;
    const choice = this.botMenu(connection).choices.get(key);
    if (choice?.kind === "target") {
      this.setTarget(connection, choice.agent);
      return;
    }
    if (choice && !this.switchRoom(connection, choice.roomId)) {
      const current = this.require(connection.id);
      if (choice.roomId === connection.roomId || this.hasSessions(current))
        this.showSessions(current, message);
      return;
    }
    this.refreshBotMenu(connection.id);
    this.reply(
      connection,
      message.chatId,
      this.t(connection, "im.botMenu.stale"),
      message.externalId,
    );
  }

  private async disconnectTransport(id: string): Promise<void> {
    this.botMenus.delete(id);
    // 换了连接（可能换了应用）：传过的图片 key 不一定还能用
    this.imageKeys.delete(id);
    const transport = this.transports.get(id);
    if (!transport) return;
    this.transports.delete(id);
    await transport.close().catch(() => undefined);
  }

  async pause(id: string): Promise<ImConnection> {
    const connection = this.require(id);
    await this.disconnectTransport(id);
    this.deps.store.setStatus(id, "paused");
    this.deps.store.dropPending(id);
    this.deps.onConnectionsChanged(connection.roomId);
    return this.view(this.require(id));
  }

  async resume(id: string): Promise<ImConnection> {
    this.require(id);
    const connection = this.deps.store.setStatus(id, "connecting")!;
    this.deps.onConnectionsChanged(connection.roomId);
    void this.connect(connection);
    return this.view(connection);
  }

  async remove(id: string): Promise<void> {
    const connection = this.require(id);
    // 断开后这个机器人绑的群都没了：侧栏的飞书群标记要跟着刷新
    const rooms = this.deps
      .listRoomNames()
      .map((room) => room.id)
      .filter((roomId) =>
        this.deps.store.groupsOfRoom(roomId).some((group) => group.connectionId === id),
      );
    const transport = this.transports.get(id);
    await this.disconnectTransport(id);
    this.deps.store.deleteConnection(id);
    this.sessionChanges.delete(id);
    this.deps.onConnectionsChanged(connection.roomId);
    for (const roomId of rooms) this.deps.onRoomGroupsChanged?.(roomId);
    // 机器人菜单按钮是下发给房主本人的：连接删了就一并收掉，别在飞书里留一排点了没反应的按钮。
    // 尽力而为，不耽误删连接；暂停着的连接没有传输层，留到下次用同一个应用连上时被新菜单覆盖。
    // 同一个飞书应用、同一个房主接在两台 Hive 上时，这里收掉的是那个人在这个应用下的整份菜单（另一台重新连上时会再下发）
    if (transport?.deleteBotMenu && connection.config[BOT_MENU_CONFIG] === "1")
      this.queueBotMenuWrite(id, () => transport.deleteBotMenu!(connection.ownerActorId));
  }

  connectionRoom(id: string): string | undefined {
    return this.deps.store.getConnection(id)?.roomId;
  }

  private require(id: string): StoredConnection {
    const connection = this.deps.store.getConnection(id);
    if (!connection) throw new HiveError("IM_NOT_FOUND", serverText("error.im.connectionNotFound"));
    return connection;
  }

  /* ---------- 入站：IM → 房间 ---------- */

  /** roomId：这句话属于哪个房间（「已发到 #房间」这类），引用回复它时进那个房间 */
  private reply(
    connection: StoredConnection,
    chatId: string,
    text: string,
    replyTo?: string,
    roomId?: string,
    sessionId?: string,
    inputId?: string,
  ): void {
    const transport = this.transports.get(connection.id);
    void transport?.sendText(chatId, text, replyTo).then(
      (externalId) => {
        if (externalId && roomId)
          this.deps.store.noteExternalRoom(
            connection.id,
            externalId,
            roomId,
            sessionId,
            connection.channel === "feishu" && inputId ? { inputId } : undefined,
          );
      },
      (error: unknown) => {
        this.deps.log("im reply failed", error);
      },
    );
  }

  handleInbound(
    connectionId: string,
    received: ImInbound,
    version?: number,
    quote?: ImQuoteStamp,
    checkMentions?: ImMentionCheck,
  ): void {
    const message = withoutHiveTickets(received);
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection || connection.status === "paused") return;
    const inGroup = message.chatType === "group" && connection.channel === "feishu";
    // 这个机器人自己发的：本来就是 Hive 推出去的，不再记一遍
    if (message.fromSelf) return;
    if (inGroup) this.rememberGroupNames(connection, message);
    // 别的机器人发的：房间里的 Agent 刚在群里 @ 过它、它回复或 @ 了这个机器人时唤醒那个 Agent 接着聊（有次数上限）；
    // 其余的在开了「同步群里全部消息」的群里只记进房间、不派活，免得两个机器人互相 @ 来回刷；私聊里不理
    if (message.fromBot) {
      if (inGroup && !this.wakeByBot(connection, message)) this.passiveInbound(connection, message);
      return;
    }
    // 群里只有 @ 机器人、或回复机器人发出的消息才派活；其余的开了「同步群里全部消息」时只记进房间，否则不处理、也不记
    if (inGroup && !this.addressedToBot(connection, message)) {
      this.passiveInbound(connection, message);
      return;
    }
    if (!this.deps.store.claimInbound(connection.id, message.externalId)) return;
    if (inGroup) {
      this.handleGroupInbound(connection, message);
      return;
    }
    if (message.senderId !== connection.ownerActorId) {
      // 私聊里别人发来的提示一次即可
      if (message.chatType === "p2p") {
        this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.inbound.notOwner"),
          message.externalId,
        );
      }
      return;
    }
    if (connection.channel === "wechat" && message.chatType !== "p2p") return;
    if (connection.channel === "feishu" && message.chatType === "p2p") {
      const store = this.deps.store;
      if (
        message.mergedForwardId &&
        !store.claimInbound(connection.id, message.mergedForwardId, message.externalId)
      )
        return;
      // 记录与留言共用一次投递。两条输入都登记后再拒收，引用其中任何一条都不能补投。
      if (message.placeholderOnly || message.context?.foreignChat)
        return this.reply(
          connection,
          message.chatId,
          this.t(
            connection,
            message.placeholderOnly ? "im.inbound.noMaterial" : "im.session.quote",
          ),
          message.externalId,
        );
      if (
        message.unsupported &&
        message.unsupportedKind === "forward" &&
        (message.replyToExternalId ||
          message.rootExternalId ||
          message.threadId ||
          message.mergedForwardId)
      )
        return this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.session.forwardFailed"),
          message.externalId,
        );
      for (const field of ["replyToExternalId", "rootExternalId"] as const) {
        const ref = message[field];
        if (ref) message[field] = store.inboundId(connection.id, ref) ?? ref;
      }
    }
    if (version !== undefined && version !== this.sessionVersion(connectionId))
      return this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.session.changed"),
        message.externalId,
      );
    const files = this.acceptedFiles(connection, message);
    if (!files) return;
    this.deps.store.touchInbound(connection.id, message.chatId);
    // 个人微信等你发消息才能继续推：这条就是，先把攒下的补上
    if (this.heldSince(connection)) void this.release(connection, message.chatId);
    // 记下会话是私聊还是群：带房主登录票的链接只发到私聊
    this.deps.store.kvSet(connection.id, `chatType:${message.chatId}`, message.chatType);
    const text = connection.channel === "feishu" ? privateText(message.text) : message.text.trim();
    if (text.startsWith("/") && !files.length) {
      if (message.externalId.startsWith("menu:") && isBotMenuChoice(text.slice(1))) {
        this.chooseFromBotMenu(connection, message, text.slice(1));
        return;
      }
      this.handleCommand(connection, message, text);
      return;
    }
    if (connection.channel === "feishu" && !files.length && /^(切换会话|会话)$/.test(text)) {
      this.showSessions(connection, message);
      return;
    }
    // 只发「菜单」两个字：弹出控制面板（不当成消息发进房间）
    if (!files.length && /^(菜单|menu|控制面板)$/i.test(text)) {
      this.handleCommand(connection, message, "/menu");
      return;
    }
    // 只发「待处理」：被冲上去的等人卡片重新放到最下面（微信没有卡片，照常当消息发进房间）
    if (!files.length && this.richCapable(connection) && /^(待处理|pending)$/i.test(text)) {
      this.handleCommand(connection, message, "/pending");
      return;
    }
    // 进哪个房间：开头写的 #房间、@Agent → 引用了哪条推送 → 智能分配（连接上可关）→ 当前房间
    this.routeOwnerInbound(connection, message, text, files, quote, checkMentions);
  }

  /**
   * 能收的附件；语音、文件夹、读不出字的卡片这类收不了的回一句说清是哪一类，表情包不回话；
   * 空消息也回一句。收不了时返回 undefined
   */
  private acceptedFiles(
    connection: StoredConnection,
    message: ImInbound,
  ): NonNullable<ImInbound["files"]> | undefined {
    const files = this.transports.get(connection.id)?.download ? (message.files ?? []) : [];
    if ((message.unsupported && !files.length) || (!message.text && !files.length)) {
      if (message.unsupportedKind === "sticker") return undefined;
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          message.unsupportedKind
            ? `im.inbound.unsupported.${message.unsupportedKind}`
            : files.length || message.files?.length
              ? "im.inbound.unsupportedFiles"
              : "im.inbound.unsupportedText",
        ),
        message.externalId,
      );
      return undefined;
    }
    return files;
  }

  /* ---------- 回复、话题的上下文 ---------- */

  /** IM 消息在房间里对应的那条（推送的、发进来的、被动同步进来的）；不在 roomId 这个房间或撤回了不算 */
  private roomMessageOf(
    connection: StoredConnection,
    externalId: string | undefined,
    roomId: string,
    privateMentions?: string[],
  ): ChatMessage | undefined {
    if (!externalId) return undefined;
    if (privateMentions) {
      // 引用「已发到房间」的回执等同于引用对应输入。这样后续的回复也能沿 quote 找到原文。
      const source = this.deps.store.externalRoute(connection.id, externalId);
      if (source?.pruned) return undefined;
      externalId = source?.inputId ?? externalId;
      const ids = this.deps.store.linkedMessageIds(connection.id, externalId);
      if (ids.length > 1) {
        // 整张合并卡不代表某一节。只有点名能定位到唯一一条发言时才补摘要。
        const matches = ids
          .map((id) => this.deps.getMessage(id))
          .filter(
            (item) =>
              item &&
              item.roomId === roomId &&
              !item.deletedAt &&
              privateMentions.includes(item.senderName.toLocaleLowerCase()),
          );
        return matches.length === 1 ? matches[0] : undefined;
      }
    }
    const id = this.deps.store.roomMessageForExternal(connection.id, externalId);
    const message = id ? this.deps.getMessage(id) : undefined;
    return message && message.roomId === roomId && !message.deletedAt ? message : undefined;
  }

  /** Hive 认得这条 IM 消息：推出去的卡片（含进度卡、菜单）、中枢回的文字，或发进来、同步进来的消息 */
  private knownExternal(connection: StoredConnection, externalId: string): boolean {
    return Boolean(
      this.deps.store.roomMessageForExternal(connection.id, externalId) ||
      this.deps.store.deliveryByExternal(connection.id, externalId) ||
      // 中枢直接回的文字（「已发到房间」、切换房间的回执）：自己说的话，不用再去读
      this.deps.store.externalRoom(connection.id, externalId),
    );
  }

  /**
   * 回复了别的消息、或在话题里的 IM 消息要读哪些上下文（渠道交出消息前问）：
   * 冲着机器人来的（私聊里房主发的、群里 @ 机器人或回复机器人的）读被回复的那条、最开始那条和话题里最近几条；
   * 群里同步进房间的只要被回复那条的一行摘要。房间里已经有的不读，直接引用房间里那条
   */
  private contextWanted(connectionId: string, message: ImInbound): ImContextRequest | undefined {
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection || connection.status === "paused" || message.fromSelf) return undefined;
    // 私聊带附件的斜杠配文也会作为普通消息投递，必须先核对原引用。
    if (
      message.text.trim().startsWith("/") &&
      !(connection.channel === "feishu" && message.chatType === "p2p" && message.files?.length)
    )
      return undefined;
    const known = (id: string | undefined) => {
      if (!id) return true;
      // 合并转发的记录和留言指向同一条输入。下载中、待选或失败的输入不取回原件，
      // 也不能影响另一条引用（尤其是直接父消息）的独立核验。
      if (
        connection.channel === "feishu" &&
        message.chatType === "p2p" &&
        this.deps.store.inboundId(connection.id, id)
      )
        return true;
      return this.knownExternal(connection, id);
    };
    const inGroup = message.chatType === "group" && connection.channel === "feishu";
    if (inGroup) {
      if (!this.boundRoom(this.deps.store.getGroup(connection.id, message.chatId)))
        return undefined;
      // 别的机器人的消息和群里的闲聊一样只同步：只要被回复那条的一行摘要
      if (message.fromBot || !this.addressedToBot(connection, message)) {
        if (!this.syncsAll(connection, message.chatId)) return undefined;
        return known(message.replyToExternalId) ? undefined : { parent: true };
      }
    } else if (message.fromBot || message.senderId !== connection.ownerActorId) {
      return undefined;
    }
    const parent = !known(message.replyToExternalId);
    const root =
      message.rootExternalId !== message.replyToExternalId && !known(message.rootExternalId);
    const thread = message.threadId ? CONTEXT_THREAD_ITEMS : 0;
    if (!parent && !root && !thread) return undefined;
    return {
      ...(parent ? { parent: true, files: true } : {}),
      ...(root ? { root: true } : {}),
      ...(thread ? { thread } : {}),
    };
  }

  /** 平台上的用户对应房间里的谁：房主、记过名字的群成员（转发记录、上下文里写这个名字，Agent 认得） */
  private nameOf(connectionId: string, userId: string): string | undefined {
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection) return undefined;
    if (userId === connection.ownerActorId) return connection.ownerName;
    return this.deps.store.guestNameByOpenId(connection.id, userId);
  }

  /** 引用房间里那条时的摘要：没有正文的（只发了图片、文件）写个占位 */
  private quoteOf(connection: StoredConnection, quoted: ChatMessage, maxLines?: number): string {
    return roomQuote(quoted.seq, quoted.senderName, quoted.content, {
      codeLabel: this.t(connection, "im.content.code"),
      ...(maxLines ? { maxLines } : {}),
      ...(quoted.attachments?.length
        ? {
            empty: quoted.attachments
              .map((file) =>
                file.kind === "image" ? this.t(connection, "im.content.image") : file.name,
              )
              .join(" "),
          }
        : {}),
    });
  }

  private sessionContext(
    connection: StoredConnection,
    message: ImInbound,
    lookup: (id: string) => ChatMessage | undefined,
  ) {
    // 同一个飞书话题可以包含跨房间的指令、下载中的文件和未投递的留言。
    // 历史必须有同会话的实际入库记录。单独引用的外部材料仍允许正常补全。
    let context = message.context;
    if (context) {
      context = {
        ...context,
        items: context.items.filter((item) => {
          if (this.deps.store.belongsToOtherChat(connection, item.externalId, message.chatId))
            return false;
          if (lookup(item.externalId)) return true;
          return (
            (item.relation === "parent" ||
              (item.relation === "root" &&
                item.externalId === (message.replyToExternalId ?? message.rootExternalId))) &&
            !item.fromSelf &&
            !this.deps.store.inboundId(connection.id, item.externalId) &&
            !this.knownExternal(connection, item.externalId)
          );
        }),
      };
    }
    return context;
  }

  /**
   * 冲着机器人来的消息发进房间时的正文：回复的是房间里已有的那条时开头引用它（和网页「引用回复」同一格式，
   * 网页显示成引用卡片），读到的上下文放在后面并写明只作参考
   */
  private composeInbound(
    connection: StoredConnection,
    message: ImInbound,
    content: string,
    sessionId?: string,
  ): { content: string; quotedMessageId?: string } {
    const roomId = connection.roomId;
    const mentions =
      connection.channel === "feishu" && message.chatType === "p2p"
        ? parseMentions(content).map((name) => name.toLocaleLowerCase())
        : undefined;
    const lookup = (id?: string) => {
      const key = id && sessionId ? (this.deps.store.inboundId(connection.id, id) ?? id) : id;
      const found = this.roomMessageOf(connection, key, roomId, mentions);
      return !sessionId || (found?.sessionId ?? "main") === sessionId ? found : undefined;
    };
    const quoted =
      lookup(message.replyToExternalId) ??
      (message.threadId &&
      !(
        mentions &&
        message.replyToExternalId &&
        this.knownExternal(connection, message.replyToExternalId)
      )
        ? lookup(message.rootExternalId)
        : undefined);
    const context = sessionId ? this.sessionContext(connection, message, lookup) : message.context;
    const block = formatContext(context, (key, params) => this.t(connection, key, params), {
      inThread: Boolean(message.threadId),
      roomRef: (id) => {
        const found = lookup(id);
        return found ? { seq: found.seq, senderName: found.senderName } : undefined;
      },
      now: this.now(),
    });
    const parts = [quoted ? this.quoteOf(connection, quoted) : "", content, block].filter(Boolean);
    return { content: parts.join("\n\n"), ...(quoted ? { quotedMessageId: quoted.id } : {}) };
  }

  /**
   * 以 sender（房主本人，或群里的访客）的身份把消息发进 connection.roomId。
   * group：来自绑定的群，不用私聊里的「当前对话对象」和文字编号菜单；
   * guest：发消息的是访客，只能回答发给自己的提问；
   * guessed：房间是自动分配猜的（粘住的房间、关键词、小模型），作答要更明确，见下
   */
  private deliverInbound(
    connection: StoredConnection,
    message: ImInbound,
    sender: Participant,
    text: string,
    files: NonNullable<ImInbound["files"]>,
    /** clientMessageId：改投时换一个，免得和撤回的原消息算成同一条 */
    options: {
      group?: boolean;
      guest?: boolean;
      clientMessageId?: string;
      guessed?: boolean;
      sessionId?: string;
      skipRecent?: boolean;
      pickedTarget?: string | null;
    },
  ): InboundResult {
    const clientMessageId =
      options.clientMessageId ?? `im-${digest(`${connection.id}:${message.externalId}`)}`;
    const sessionId = options.sessionId;
    // 话题里只有根消息可识别时，用根消息定位提问和发言者。普通引用永远不猜最近的问题。
    if (
      sessionId &&
      message.rootExternalId &&
      (!message.replyToExternalId || !this.knownExternal(connection, message.replyToExternalId))
    ) {
      message = { ...message, replyToExternalId: message.rootExternalId };
    }
    // 回提问卡片或同一轮的 Agent 说明时先尝试作答，否则按卡片、简写、当前对话对象派发。
    const shared =
      sessionId &&
      message.replyToExternalId &&
      (this.deps.store.linkedMessageIds(connection.id, message.replyToExternalId).length > 1 ||
        this.deps.store.sharedExternal(connection.id, message.replyToExternalId));
    // 合并卡没有指明其中哪条说明，不能拿第一条说明替某道提问作答。
    const quotedAny = shared
      ? undefined
      : this.quotedQuestion(connection, message, files.length ? "" : text);
    // 明确引用旧题的回答不能再按「最近的提问」猜，否则重试后会替新题作答。
    if (quotedAny === "closed" || quotedAny === "otherRoom") {
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          quotedAny === "closed" ? "im.inbound.questionClosed" : "im.inbound.quoteOtherRoom",
        ),
        message.externalId,
      );
      return;
    }
    if (
      sessionId &&
      !options.skipRecent &&
      !files.length &&
      !message.replyToExternalId &&
      !message.rootExternalId &&
      !parseMentions(text).length &&
      this.needsQuestionChoice(connection, message, text, sessionId)
    ) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.session.ambiguous"),
        message.externalId,
      );
      return;
    }
    // 回的是已经收回的提问（引用了它的卡片，或只回了它的选项字母）：不当回答、也不当新消息发进去，说明已收回
    const withdrawn =
      shared || (options.skipRecent && !message.replyToExternalId) || quotedAny || files.length
        ? undefined
        : this.withdrawnAnswer(connection, message, text, {
            // 指定了对话对象时，没引用提问的消息一律发给对象（见下），只回个字母也不算作答
            recent: Boolean(options.group) || !this.targetOf(connection),
            ...(sessionId ? { sessionId } : {}),
          });
    if (withdrawn?.withdrawn) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.questionWithdrawn", {
          agent: withdrawn.senderName,
          seq: withdrawn.seq,
          reason: plain(oneLine(withdrawn.withdrawn.reason, 200)),
        }),
        message.externalId,
      );
      return;
    }
    const quoted =
      quotedAny && this.mayAnswer(connection, sender, quotedAny, options.guest)
        ? quotedAny
        : undefined;
    let content = text;
    let routed = false;
    // 纯附件同样要按私聊引用定位发言人，不能跳过选择而误派给房间主 Agent。
    if (!quoted && (text || sessionId)) {
      const route = this.route(
        connection,
        sessionId && files.length ? { ...message, files } : message,
        text,
        Boolean(options.group),
        sessionId,
        options.pickedTarget,
        options.clientMessageId,
      );
      if (!route || route === WAITING_FOR_AGENT) return route;
      content = route.content;
      routed = route.routed;
    }
    if (files.length) {
      return this.inboundWithFiles(
        connection,
        sender,
        message,
        content,
        files,
        clientMessageId,
        sessionId,
      );
    }
    let posted: ChatMessage;
    let notAnswer = false;
    this.posting = connection.id;
    try {
      // 指定了对话对象时，没有引用提问的消息一律发给对象，不再猜是在回答哪个提问
      const recent =
        quoted ??
        (options.skipRecent || routed || (!options.group && this.targetOf(connection))
          ? undefined
          : this.recentQuestion(connection, message, content, sessionId));
      let question =
        recent && this.mayAnswer(connection, sender, recent, options.guest) ? recent : undefined;
      // 房间是猜的，再猜它在回答那个房间的提问就是两次猜叠在一起（错了会把任务错派出去）：
      // 只有引用了那条提问、或回的是它的选项字母才算作答，其余当普通消息发进去
      if (question && !quoted && options.guessed && !parseChoice(text, question.question)) {
        question = undefined;
        notAnswer = true;
      }
      posted = question
        ? this.answer(sender, question, text, clientMessageId, connection.channel)
        : this.deps.post(sender, {
            ...this.composeInbound(connection, message, content, sessionId),
            ...(sessionId && sessionId !== "main" ? { sessionId } : {}),
            clientMessageId,
            via: { channel: connection.channel },
          });
    } catch (error) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.postFailed", {
          error: describe(error, this.localeOf(connection)),
        }),
        message.externalId,
      );
      return;
    } finally {
      this.posting = undefined;
    }
    this.afterInbound(connection, message, posted, notAnswer);
    return posted;
  }

  /** 带图片 / 文件的消息：房主和群访客都走这里，只有房主上传可以触发滚动清理。 */
  private async inboundWithFiles(
    connection: StoredConnection,
    owner: Participant,
    message: ImInbound,
    text: string,
    files: NonNullable<ImInbound["files"]>,
    clientMessageId: string,
    sessionId?: string,
  ): Promise<ChatMessage | undefined> {
    const transport = this.transports.get(connection.id);
    // 下载和写附件期间，明确点名的人可能已被移出或替换，未点名的消息也可能换了主 Agent。
    const names = sessionId ? parseMentions(text).map((name) => name.toLocaleLowerCase()) : [];
    const recipients = () => {
      const agents = this.targetAgents(connection.roomId);
      const ids = agents
        .filter((agent) => names.includes(agent.username.toLocaleLowerCase()))
        .map((agent) => agent.id);
      if (ids.length) return ids.sort().join(",");
      const lead = this.leadOf(connection.roomId);
      return `default:${agents.find((agent) => agent.username === lead)?.id ?? ""}`;
    };
    const before = sessionId ? recipients() : undefined;
    const quote = sessionId ? this.quoteStamp(connection, message) : undefined;
    const downloaded: Array<{ name: string; data: Buffer; kind: "image" | "file" }> = [];
    const failures: string[] = [];
    for (const file of files) {
      try {
        downloaded.push({
          ...(await transport!.download!(message.externalId, file)),
          kind: file.kind === "image" ? "image" : "file",
        });
      } catch (error) {
        failures.push(
          this.t(connection, "im.inbound.fileFailure", {
            name:
              file.name ??
              this.t(connection, file.kind === "image" ? "im.file.image" : "im.file.file"),
            error: describe(error, this.localeOf(connection)),
          }),
        );
      }
    }
    if (!downloaded.length && (!text || (sessionId && !message.text.trim()))) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.filesFailed", {
          failures: failures.join(this.t(connection, "im.sep.clause")),
        }),
        message.externalId,
      );
      return;
    }
    let posted: ChatMessage;
    let unsaved: UnsavedFile[] = [];
    const expired = () => {
      if (!sessionId) return false;
      const active =
        this.liveRoom(connection.roomId) &&
        this.ownerOf(connection)?.id === owner.id &&
        this.validSession({ roomId: connection.roomId, sessionId });
      const staleQuote = active && this.quoteExpired(connection, message, quote);
      if (active && !staleQuote && before === recipients()) return false;
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          !active ? "im.session.missing" : staleQuote ? "im.session.quote" : "im.session.changed",
        ),
        message.externalId,
      );
      return true;
    };
    if (expired()) return;
    try {
      const { failed, ...attachments } = downloaded.length
        ? await this.deps.saveFiles(owner, downloaded, message.senderId !== connection.ownerActorId)
        : {};
      unsaved = (failed ?? []).map(({ index, error }) => ({
        kind: downloaded[index]?.kind ?? "file",
        error,
      }));
      // 图存不下（房间附件满了）：文字照样发进房间、照样派活，消息里写一句为什么没有图
      const note = unsaved.length ? this.unsavedNote(connection, unsaved, "notSaved") : "";
      if (expired()) return;
      const inbound = this.composeInbound(connection, message, text, sessionId);
      posted = this.postAsImBridge(connection, () =>
        this.deps.post(owner, {
          ...inbound,
          ...(sessionId && sessionId !== "main" ? { sessionId } : {}),
          ...(note ? { content: [inbound.content, note].filter(Boolean).join("\n\n") } : {}),
          clientMessageId,
          via: { channel: connection.channel },
          ...attachments,
        }),
      );
    } catch (error) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.postFailed", {
          error: describe(error, this.localeOf(connection)),
        }),
        message.externalId,
      );
      return;
    }
    if (failures.length) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.someFilesFailed", {
          failures: failures.join(this.t(connection, "im.sep.clause")),
        }),
        message.externalId,
      );
    }
    // 在群里（私聊）也告诉一声：文字进去了、图没存下，满了的说清在哪腾地方
    if (unsaved.length) {
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          unsaved.some((item) => hiveCode(item.error) === "ROOM_ATTACHMENT_QUOTA")
            ? "im.inbound.notSaved.roomFull"
            : "im.inbound.notSaved.reply",
          {
            what: this.unsavedWhat(connection, unsaved),
            reason: this.unsavedReasons(connection, unsaved),
          },
        ),
        message.externalId,
      );
    }
    this.afterInbound(connection, message, posted);
    return posted;
  }

  /** 以 IM 中枢的身份发进房间（posting 标记让广播不再推回这个连接） */
  private postAsImBridge(connection: StoredConnection, post: () => ChatMessage): ChatMessage {
    this.posting = connection.id;
    try {
      return post();
    } finally {
      this.posting = undefined;
    }
  }

  /** 「图片」「3 张图片」「1 张图片、2 个文件」：没存下 / 没收下的是什么 */
  private unsavedWhat(connection: StoredConnection, items: UnsavedFile[]): string {
    const images = items.filter((item) => item.kind === "image").length;
    const files = items.length - images;
    if (items.length === 1)
      return this.t(connection, images ? "im.unsaved.image" : "im.unsaved.file");
    return [
      images ? this.t(connection, "im.unsaved.images", { count: images }) : "",
      files ? this.t(connection, "im.unsaved.files", { count: files }) : "",
    ]
      .filter(Boolean)
      .join(this.t(connection, "im.unsaved.and"));
  }

  /** 没存下的原因，同样的只说一次：房间附件满了、一条带太多、文件太大，其余照错误原文 */
  private unsavedReasons(connection: StoredConnection, items: UnsavedFile[]): string {
    const reasons = items.map(({ error }) => {
      switch (hiveCode(error)) {
        case "ROOM_ATTACHMENT_QUOTA":
          return this.t(connection, "im.inbound.reason.roomFull");
        case "TOO_MANY_ATTACHMENTS":
          return this.t(connection, "im.inbound.reason.tooMany", {
            max: LIMITS.maxAttachmentsPerMessage,
          });
        case "ATTACHMENT_TOO_LARGE":
        case "ATTACHMENTS_TOO_LARGE":
          return this.t(connection, "im.inbound.reason.tooLarge");
        default:
          return describe(error, this.localeOf(connection));
      }
    });
    return [...new Set(reasons)].join(this.t(connection, "im.sep.clause"));
  }

  /** 写进房间消息里的那一句：「（图片没存下：房间附件已满）」「（2 张图片没收下：…）」 */
  private unsavedNote(
    connection: StoredConnection,
    items: UnsavedFile[],
    key: "notSaved" | "notReceived",
  ): string {
    return this.t(connection, `im.inbound.${key}`, {
      what: this.unsavedWhat(connection, items),
      reason: this.unsavedReasons(connection, items),
    });
  }

  /**
   * 发进房间之后：记下来源；派了活的回一张进度卡片并标上「处理中」，否则提示用法。
   * notAnswer：自动分过去的房间里有提问在等回答，这条没当成回答
   */
  private afterInbound(
    connection: StoredConnection,
    message: ImInbound,
    posted: ChatMessage,
    notAnswer = false,
  ): void {
    this.deps.store.link({
      messageId: posted.id,
      connectionId: connection.id,
      chatId: message.chatId,
      externalId: message.externalId,
      direction: "in",
    });
    // 只在第一次实际入库时确认。后续改投不能改写已排队追问指向的原件。
    const pending = this.queuedInputs.get(`${connection.id}\u0000${message.externalId}`);
    if (pending && pending.chatId === message.chatId && pending.posted === null)
      pending.posted = this.cardStamp(connection, message.externalId) ?? null;
    // 私聊里定房间的那条：记下在和哪个房间说话，自动分过去的留「改投」
    const route = this.settleRoute(connection, message, posted, notAnswer);
    const tasks = this.deps.invocationsFor(posted.id);
    if (tasks.length) {
      this.setReaction(connection, posted.id, "Typing");
      const quiet = this.deps.store.getGroup(connection.id, message.chatId)?.level === "quiet";
      const card = this.cardsEnabled(connection) && !quiet;
      if (card) {
        // 自动分过去的：进度卡片上写明分到了哪、「…」里有「改投」，不另发提示
        const rich = this.taskRich(connection, message.chatId, posted, tasks);
        this.deps.store.enqueue({
          connectionId: connection.id,
          eventKey: `task:${posted.id}`,
          chatId: message.chatId,
          ...(connection.channel === "feishu" ? { replyToExternalId: message.externalId } : {}),
          text: rich.summary,
          rich,
        });
        this.schedulePump();
      }
      this.routeHint(connection, message, posted, route, card, notAnswer);
      return;
    }
    if (posted.replyToMessageId) {
      // 回答了提问：标个「完成」
      this.setReaction(connection, posted.id, "DONE");
      this.routeHint(connection, message, posted, route, true);
      return;
    }
    if (this.routeHint(connection, message, posted, route, false, notAnswer)) return;
    if (posted.mentions.length === 0) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.posted", {
          room:
            message.chatType === "p2p"
              ? this.destination(connection, posted.roomId, posted.sessionId)
              : this.roomName(connection.roomId),
        }),
        message.externalId,
        connection.roomId,
        posted.sessionId,
        message.chatType === "p2p" ? message.externalId : undefined,
      );
    }
  }

  /** 引用提问本身，或引用同一轮里 Agent 发的说明时，从任务关系定位提问。 */
  private quotedQuestion(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
  ): ChatMessage | "closed" | "otherRoom" | undefined {
    if (!message.replyToExternalId) return undefined;
    const id = this.deps.store.messageForExternal(connection.id, message.replyToExternalId);
    const quoted = id ? this.deps.getMessage(id) : undefined;
    if (!quoted) return undefined;
    // 群换绑后，旧卡或旧说明仍有平台 ID。私聊里显式指定的目标房间仍按普通消息路由。
    if (quoted.roomId !== connection.roomId) {
      return message.chatType === "group" &&
        text &&
        (quoted.kind === "question" || quoted.senderType === "agent") &&
        !parseMentions(text).length
        ? "otherRoom"
        : undefined;
    }
    if (quoted.kind === "question") {
      if (!quoted.deletedAt && this.deps.isWaiting(quoted.id)) return quoted;
      // 收回的卡片由 withdrawnAnswer 给出具体原因。附件和另行指定对象的消息照常路由。
      return !text || quoted.withdrawn || parseMentions(text).length ? undefined : "closed";
    }
    if (
      !text ||
      quoted.deletedAt ||
      quoted.senderType !== "agent" ||
      !quoted.parentMessageId ||
      (quoted.kind && quoted.kind !== "progress") ||
      parseMentions(text).some(
        (name) => name.toLocaleLowerCase() !== quoted.senderName.toLocaleLowerCase(),
      )
    ) {
      return undefined;
    }
    const invocation = this.deps
      .invocationsFor(quoted.parentMessageId)
      .find((item) => item.agentId === quoted.senderId);
    if (invocation?.status !== "waiting_human" || !invocation.questionMessageId) return undefined;
    const question = this.deps.getMessage(invocation.questionMessageId);
    // 引用普通说明只续接普通问答，不把它当成权限审批。
    if (question?.kind !== "question" || question.approval || !this.deps.isWaiting(question.id))
      return undefined;
    // 调研题明确引用本轮的分析，即使与重试开始同毫秒也能按该分析作答。
    if (question.replyToMessageId === quoted.id) return question;
    // 重试沿用原触发消息。旧轮的说明也不能作为新题的答案入口；同毫秒用提问序号兜底。
    if (
      invocation.attempts > 1 &&
      quoted.seq < question.seq &&
      (!invocation.startedAt || quoted.createdAt <= invocation.startedAt)
    )
      return "closed";
    return question;
  }

  /** 查看确实推到这个人私聊里的未答题，不受最近 20 条消息的窗口影响。
   * 只有一题但不在当前会话时，普通消息留在当前会话，选项字母则提醒引用。 */
  private needsQuestionChoice(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    sessionId: string,
  ): boolean {
    const sessions = new Set<string>();
    for (const id of this.deps.waitingQuestionIds?.() ?? []) {
      if (
        !this.deps.store
          .linksOf(id)
          .some(
            (link) =>
              link.connectionId === connection.id &&
              link.direction === "out" &&
              (link.chatId === message.chatId || link.chatId === USER_TARGET + message.senderId),
          )
      )
        continue;
      const question = this.deps.getMessage(id);
      if (!question || question.deletedAt || question.withdrawn || !this.deps.isWaiting(id))
        continue;
      const ref = question.sessionId ?? "main";
      sessions.add(`${question.roomId}/${ref}`);
      if (
        (ref !== sessionId || question.roomId !== connection.roomId) &&
        parseChoice(text, question.question)
      )
        return true;
    }
    return (
      sessions.size > 1 &&
      !this.targetOf(connection) &&
      resolveAliases(text, this.agentNames(connection.roomId), true).kind === "none"
    );
  }

  /** 没有引用、也没 @ 任何人：会话里最近一条还在等回答的提问 */
  private recentQuestion(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    sessionId?: string,
  ): ChatMessage | undefined {
    // 有引用就只认引用目标。普通消息、无权回答或无法解析的引用也不能改答最近的提问。
    if (message.replyToExternalId || /@[\p{L}\p{N}_.-]/u.test(text)) return undefined;
    // 网页任务的提问是按人发到私聊的（user: 目标），在私聊里作答时两种会话标识都要查
    const recent = [
      ...this.deps.store.recentOutboundMessages(connection.id, message.chatId, 20),
      ...(message.chatType === "p2p"
        ? this.deps.store.recentOutboundMessages(
            connection.id,
            `${USER_TARGET}${message.senderId}`,
            20,
          )
        : []),
    ];
    for (const id of recent) {
      const candidate = this.deps.getMessage(id);
      if (
        candidate?.kind === "question" &&
        candidate.roomId === connection.roomId &&
        (!sessionId || (candidate.sessionId ?? "main") === sessionId) &&
        this.deps.isWaiting(candidate.id)
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  /**
   * 这条 IM 消息是在回答一条已经收回的提问：引用了那条提问的卡片（没另 @ 谁），
   * 或没引用、只回了选项字母而会话里最近的那条提问已经收回（微信这类改不了卡片的渠道常见）
   */
  private withdrawnAnswer(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    options: { recent: boolean; sessionId?: string },
  ): ChatMessage | undefined {
    if (/@[\p{L}\p{N}_.-]/u.test(text)) return undefined;
    if (message.replyToExternalId) {
      const id = this.deps.store.messageForExternal(connection.id, message.replyToExternalId);
      const quoted = id ? this.deps.getMessage(id) : undefined;
      return quoted?.kind === "question" &&
        quoted.roomId === connection.roomId &&
        quoted.withdrawn &&
        !quoted.deletedAt
        ? quoted
        : undefined;
    }
    if (!options.recent) return undefined;
    const recent = [
      ...this.deps.store.recentOutboundMessages(connection.id, message.chatId, 20),
      ...(message.chatType === "p2p"
        ? this.deps.store.recentOutboundMessages(
            connection.id,
            `${USER_TARGET}${message.senderId}`,
            20,
          )
        : []),
    ];
    for (const id of recent) {
      const candidate = this.deps.getMessage(id);
      if (candidate?.kind !== "question" || candidate.roomId !== connection.roomId) continue;
      if (options.sessionId && (candidate.sessionId ?? "main") !== options.sessionId) continue;
      // 最近那条提问还在等：照常作答；已收回且回的正是它的选项：拦下
      return candidate.withdrawn && !candidate.deletedAt && parseChoice(text, candidate.question)
        ? candidate
        : undefined;
    }
    return undefined;
  }

  private answer(
    owner: Participant,
    question: ChatMessage,
    text: string,
    clientMessageId: string,
    channel: ImChannel,
  ): ChatMessage {
    const keys = parseChoice(text, question.question);
    if (keys) return this.deps.choose(owner, question.id, keys, clientMessageId);
    return this.deps.post(owner, {
      content: text,
      clientMessageId,
      replyToMessageId: question.id,
      via: { channel },
    });
  }

  private roomName(roomId: string): string {
    return this.deps.getRoom(roomId)?.name ?? roomId;
  }

  private handleCommand(connection: StoredConnection, message: ImInbound, text: string): void {
    const [command, ...args] = text.split(/\s+/);
    const say = (reply: string) =>
      this.reply(connection, message.chatId, reply, message.externalId);
    const help = this.t(connection, "im.help.text");
    switch (command?.toLowerCase()) {
      case "/":
      case "/menu":
      case "/m":
        if (this.richCapable(connection)) {
          this.enqueueCard(
            connection,
            message.chatId,
            "menu",
            message.externalId,
            this.menuCard(connection),
          );
          return;
        }
        return say(help);
      case "/help":
        if (this.richCapable(connection)) {
          this.enqueueCard(
            connection,
            message.chatId,
            "help",
            message.externalId,
            this.helpCard(connection),
          );
          return;
        }
        return say(help);
      case "/worktree": {
        const accepted =
          args[0] === "clean" &&
          Boolean(args[1]) &&
          this.deps.requestWorktreeCleanup?.(args[1]!, connection.ownerName);
        return say(this.t(connection, accepted ? "im.worktree.queued" : "im.worktree.unavailable"));
      }
      case "/status":
        return say(
          this.t(connection, "im.command.status", {
            label: connection.label,
            room: this.roomName(connection.roomId),
            owner: connection.ownerName,
          }),
        );
      case "/scope":
      case "/范围": {
        const arg = args.join(" ").trim().toLowerCase();
        const scopeName = (scope: ImScope) =>
          this.t(connection, scope === "all" ? "im.scope.all" : "im.scope.current");
        if (!arg) {
          return say(
            this.t(connection, "im.scope.status", { scope: scopeName(this.scopeOf(connection)) }),
          );
        }
        const scope: ImScope | undefined = ["all", "所有", "全部", "所有房间"].includes(arg)
          ? "all"
          : ["current", "当前", "当前房间", "仅当前房间", "this"].includes(arg)
            ? "current"
            : undefined;
        if (!scope) return say(this.t(connection, "im.scope.invalid"));
        this.setScopeOf(connection, scope);
        return say(this.t(connection, "im.scope.switched", { scope: scopeName(scope) }));
      }
      case "/auto":
      case "/自动": {
        const arg = args.join(" ").trim().toLowerCase();
        if (!arg) {
          return say(
            this.t(
              connection,
              this.autoRouteOn(connection) ? "im.auto.statusOn" : "im.auto.statusOff",
            ),
          );
        }
        const on = ["on", "开", "打开", "开启"].includes(arg)
          ? true
          : ["off", "关", "关闭", "关掉"].includes(arg)
            ? false
            : undefined;
        if (on === undefined) return say(this.t(connection, "im.auto.invalid"));
        this.setAutoRouteOf(connection, on);
        return say(this.t(connection, on ? "im.auto.on" : "im.auto.off"));
      }
      case "/lang":
      case "/language":
      case "/语言": {
        const arg = args.join(" ").trim();
        if (!arg) return say(this.t(connection, "im.lang.current"));
        const locale = parseImLocale(arg);
        if (!locale) return say(this.t(connection, "im.lang.invalid"));
        const current = this.setLocaleOf(connection, locale);
        return say(this.t(current, "im.lang.switched"));
      }
      case "/会话":
      case "/session": {
        if (connection.channel !== "feishu") return say(help);
        if (!args.length) return this.showSessions(connection, message);
        const room = connection.roomId;
        if (args[0] === "page" && /^\d+$/.test(args[1] ?? ""))
          return this.showSessions(connection, message, Number(args[1]) - 1);
        const title = args.join(" ");
        const sessions = this.sessions(connection);
        const matches = sessions.filter((item) => item.title === title);
        const id =
          args[0] === "new"
            ? undefined
            : (sessions.find((item) => item.id === title)?.id ??
              (matches.length === 1 ? matches[0]!.id : undefined));
        if (!id && args[0] !== "new") return say(this.t(connection, "im.session.invalid"));
        const result = this.selectSession(connection, room, id, args.slice(1).join(" "));
        if (result.error) return say(result.error);
        return this.reply(
          connection,
          message.chatId,
          this.currentSessionText(connection),
          message.externalId,
          room,
          this.selectedSession(connection),
        );
      }
      case "/room": {
        const target = args[0];
        if (!target) {
          if (this.cardsEnabled(connection)) {
            this.enqueueCard(
              connection,
              message.chatId,
              "room",
              message.externalId,
              this.roomPicker(connection),
            );
            return;
          }
          const rooms = this.memberRooms(connection);
          this.saveTextMenu(connection, { kind: "room", items: rooms.map((room) => room.id) });
          return say(
            [
              this.t(connection, "im.room.current", { room: this.roomName(connection.roomId) }),
              ...rooms.map(
                (room, index) =>
                  `${index + 1}. ${room.name}${room.id === connection.roomId ? this.t(connection, "im.room.currentMark") : ""}`,
              ),
              this.t(connection, "im.room.textHint"),
            ].join("\n"),
          );
        }
        const failure = this.switchRoom(connection, target);
        return this.replySwitched(connection, message, failure);
      }
      case "/to": {
        const arg = args.join(" ").trim();
        if (arg) {
          if (["off", "none", "nobody", "0", "无", "不指定", "取消"].includes(arg.toLowerCase())) {
            this.setTarget(connection, undefined);
            return say(this.t(connection, "im.to.cleared"));
          }
          const hits = matchAgents(
            arg.replace(/^@/, ""),
            this.targetAgents(connection.roomId).map((agent) => agent.username),
            "loose",
          );
          if (hits.length !== 1) {
            return say(
              hits.length
                ? this.t(connection, "im.to.ambiguous", {
                    names: hits.join(this.t(connection, "im.sep.list")),
                  })
                : this.t(connection, "im.to.notFound", { name: arg }),
            );
          }
          this.setTarget(connection, hits[0]);
          return say(this.t(connection, "im.to.set", { name: hits[0]! }));
        }
        if (this.cardsEnabled(connection)) {
          this.enqueueCard(
            connection,
            message.chatId,
            "to",
            message.externalId,
            this.agentPicker(connection),
          );
          return;
        }
        const agents = this.targetAgents(connection.roomId);
        this.saveTextMenu(connection, {
          kind: "target",
          items: agents.map((agent) => agent.username),
          ...(connection.channel === "feishu" ? { agentIds: agents.map((agent) => agent.id) } : {}),
        });
        const current = this.targetOf(connection);
        return say(
          [
            this.t(connection, "im.to.current", {
              name: current ?? this.t(connection, "im.nobody"),
            }),
            ...agents.map((agent, index) => `${index + 1}. ${agent.username}`),
            this.t(connection, "im.to.none"),
            this.t(connection, "im.to.textHint"),
          ].join("\n"),
        );
      }
      case "/web": {
        if (message.chatType !== "p2p") {
          return say(this.t(connection, "im.web.privateOnly"));
        }
        const url = this.currentCardUrl(connection);
        if (!url) return say(this.t(connection, "im.web.noUrl"));
        if (this.richCapable(connection)) {
          this.enqueueCard(connection, message.chatId, "web", message.externalId, {
            title: this.t(connection, "im.web.title"),
            subtitle: this.roomName(connection.roomId),
            tone: "reply",
            body: this.t(connection, "im.web.body"),
            note: this.t(connection, "im.web.note"),
            link: { label: this.t(connection, "im.web.button"), url, button: true },
            summary: this.t(connection, "im.web.title"),
          });
          return;
        }
        return say(this.t(connection, "im.web.text", { url }));
      }
      case "/who": {
        const agents = this.deps
          .participants(connection.roomId)
          .filter((participant) => participant.type === "agent");
        if (this.richCapable(connection)) {
          this.enqueueCard(
            connection,
            message.chatId,
            "who",
            message.externalId,
            this.whoCard(connection),
          );
          return;
        }
        if (!agents.length) return say(this.t(connection, "im.who.none"));
        const icon = { online: "🟢", busy: "🔄", offline: "⚪" } as const;
        return say(
          [
            this.t(connection, "im.who.header", { room: this.roomName(connection.roomId) }),
            ...agents.map(
              (agent) =>
                `${icon[agent.status]} ${this.t(connection, `im.status.${agent.status}`)}\u3000${agent.username}`,
            ),
          ].join("\n"),
        );
      }
      case "/level": {
        const target = args[0]?.toLowerCase() as ImDeliveryLevel | undefined;
        if (!target && this.richCapable(connection)) {
          this.enqueueCard(
            connection,
            message.chatId,
            "level",
            message.externalId,
            this.levelCard(connection),
          );
          return;
        }
        if (!target) {
          return say(
            [
              this.t(connection, "im.level.current", {
                level: levelText(
                  this.localeOf(connection),
                  connection.level ?? defaultImDeliveryLevel(connection.channel),
                  connection.channel,
                ),
              }),
              this.t(connection, "im.level.hint"),
            ].join("\n"),
          );
        }
        if (!LEVELS.includes(target)) return say(this.t(connection, "im.level.invalid"));
        this.deps.store.setLevel(connection.id, target);
        this.deps.onConnectionsChanged(connection.roomId);
        return say(
          this.t(connection, "im.level.switched", {
            level: levelText(this.localeOf(connection), target, connection.channel),
          }),
        );
      }
      case "/pending":
      case "/待处理": {
        if (!this.richCapable(connection)) return say(this.t(connection, "im.resurface.textOnly"));
        const result = this.resurface(connection);
        // 放下来了：卡片就是回话，不另说
        if (result.moved) return;
        return say(
          this.t(connection, result.waiting ? "im.resurface.already" : "im.resurface.none"),
        );
      }
      case "/cards": {
        const on = args[0]?.toLowerCase() !== "off";
        if (!this.deps.drivers[connection.channel]?.richTextLength) {
          return say(this.t(connection, "im.cards.unsupported"));
        }
        this.deps.store.update(connection.id, {
          config: { ...connection.config, [CARD_CALLBACKS_CONFIG]: on ? "1" : "0" },
        });
        return say(this.t(connection, on ? "im.cards.on" : "im.cards.off"));
      }
      default:
        return say(
          `${this.t(connection, "im.command.unknown", { command: command ?? "" })}\n${help}`,
        );
    }
  }

  /* ---------- 群：一个群对应一个房间（docs/research/feishu-group-room.md） ---------- */

  private readonly guestRate = new GuestRateLimiter();
  /** 超限提示每人每分钟最多回一次 */
  private readonly rateNoticeAt = new Map<string, number>();
  /** 同一个人同时来了几条：起名、建成员只做一次 */
  private readonly guestLocks = new Map<string, Promise<Participant | undefined>>();

  /**
   * 群消息是不是冲着机器人来的：@ 了机器人，或回复了机器人发出的、发进房间派了活的消息。
   * 回复群里别的机器人接话的那条（唤醒了 Agent，见 wakeByBot）不算：那是说给那个机器人的
   */
  private addressedToBot(connection: StoredConnection, message: ImInbound): boolean {
    if (message.mentionsBot) return true;
    const quoted = message.replyToExternalId;
    if (!quoted) return false;
    const id = this.deps.store.messageForExternal(connection.id, quoted);
    if (id) return !this.deps.getMessage(id)?.via?.bot;
    return Boolean(this.deps.store.deliveryByExternal(connection.id, quoted));
  }

  /** 群绑定的房间；房间被归档、删除了就当没绑 */
  private boundRoom(group: StoredGroup | undefined): string | undefined {
    return group?.status === "bound" && group.roomId && this.liveRoom(group.roomId)
      ? group.roomId
      : undefined;
  }

  private audit(
    connection: StoredConnection,
    action: string,
    detail: Record<string, string>,
    chatId?: string,
    actorId?: string,
  ): void {
    this.deps.store.audit({
      connectionId: connection.id,
      ...(chatId ? { chatId } : {}),
      ...(actorId ? { actorId } : {}),
      action,
      detail,
    });
    this.deps.audit?.(action, {
      connection: connection.id,
      ...(chatId ? { chat: chatId } : {}),
      ...(actorId ? { actor: actorId } : {}),
      ...detail,
    });
  }

  private sayOnce(
    connection: StoredConnection,
    message: ImInbound,
    key: string,
    text: string,
    windowMs = 10 * 60_000,
  ): void {
    const kvKey = `said:${key}`;
    const last = Number(this.deps.store.kvGet(connection.id, kvKey) ?? 0);
    if (this.now() - last < windowMs) return;
    this.deps.store.kvSet(connection.id, kvKey, String(this.now()));
    this.reply(connection, message.chatId, text, message.externalId);
  }

  private handleGroupInbound(connection: StoredConnection, message: ImInbound): void {
    this.deps.store.kvSet(connection.id, `chatType:${message.chatId}`, "group");
    const group = this.deps.store.getGroup(connection.id, message.chatId);
    const roomId = this.boundRoom(group);
    const isOwner = message.senderId === connection.ownerActorId;
    const text = message.text.trim();
    const hasFiles = Boolean(message.files?.length);
    if (!roomId) {
      if (isOwner) {
        if (text.startsWith("/") && !hasFiles) {
          this.groupCommand(connection, message, group, text, true);
          return;
        }
        void this.requestGroupDecision(connection, message.chatId, { replyTo: message });
        return;
      }
      // 没登记过的群（旧应用没订阅进群事件）：有人 @ 机器人时补登记，私聊问房主
      if (!group || group.status === "pending") {
        void this.requestGroupDecision(connection, message.chatId, {});
        this.sayOnce(
          connection,
          message,
          `pending:${message.chatId}`,
          this.t(connection, "im.group.pending.member"),
        );
      }
      return;
    }
    const view: StoredConnection = { ...connection, roomId };
    if (text.startsWith("/") && !hasFiles) {
      this.groupCommand(view, message, group, text, isOwner);
      return;
    }
    if (!hasFiles && /^(菜单|menu|控制面板|帮助|help)$/i.test(text)) {
      this.groupCommand(view, message, group, "/help", isOwner);
      return;
    }
    if (!isOwner) {
      this.guestInbound(view, group!, message);
      return;
    }
    const files = this.acceptedFiles(connection, message);
    if (!files) return;
    const owner = this.ownerOf(view);
    if (!owner) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.ownerMissing", {
          room: roomId,
          owner: connection.ownerName,
        }),
        message.externalId,
      );
      return;
    }
    this.deliverInbound(view, message, owner, text, files, { group: true });
  }

  /** 群里的命令：/bind、/unbind 只有房主能用；私聊里管连接的命令在群里一律不执行 */
  private groupCommand(
    connection: StoredConnection,
    message: ImInbound,
    group: StoredGroup | undefined,
    text: string,
    isOwner: boolean,
  ): void {
    const [command = "", ...args] = text.split(/\s+/);
    const arg = args.join(" ").trim();
    const say = (reply: string) =>
      this.reply(connection, message.chatId, reply, message.externalId);
    const roomId = this.boundRoom(group);
    const name = command.toLowerCase();
    if (["/", "/help", "/menu", "/m"].includes(name)) {
      if (!roomId) return say(this.t(connection, "im.group.unbound.ownerText"));
      return say(this.t(connection, "im.group.help", { room: this.roomName(roomId) }));
    }
    if (name === "/who") {
      if (!roomId) return say(this.t(connection, "im.group.notBound"));
      const view = { ...connection, roomId };
      if (this.richCapable(connection)) {
        this.enqueueCard(view, message.chatId, "who", message.externalId, this.whoCard(view));
        return;
      }
      const agents = this.agentNames(roomId);
      return say(agents.length ? agents.join("\n") : this.t(connection, "im.who.none"));
    }
    if (name === "/status") {
      if (!roomId || !group) return say(this.t(connection, "im.group.notBound"));
      return say(
        this.t(connection, "im.group.status", {
          room: this.roomName(roomId),
          level: this.t(connection, `im.group.level.${group.level}`),
          policy: this.t(connection, `im.group.policy.${group.memberPolicy}`),
        }),
      );
    }
    if (!isOwner) return say(this.t(connection, "im.group.ownerOnlyCommand"));
    if (name === "/bind") {
      if (!arg) {
        void this.requestGroupDecision(connection, message.chatId, {
          replyTo: message,
          force: true,
        });
        return;
      }
      void this.bindFromCommand(connection, message, arg);
      return;
    }
    if (name === "/unbind") {
      if (!roomId) return say(this.t(connection, "im.group.notBound"));
      this.unbindGroup(connection, message.chatId, "owner", message.senderId);
      return say(this.t(connection, "im.group.unbound", { room: this.roomName(roomId) }));
    }
    const known = [
      "/room",
      "/to",
      "/level",
      "/scope",
      "/范围",
      "/lang",
      "/language",
      "/语言",
      "/web",
      "/cards",
      "/worktree",
    ];
    if (known.includes(name)) {
      return say(this.t(connection, "im.group.privateOnlyCommand", { command }));
    }
    return say(
      `${this.t(connection, "im.command.unknown", { command })}\n${this.t(connection, "im.group.help", { room: roomId ? this.roomName(roomId) : "-" })}`,
    );
  }

  /** /bind 房间：ID、名字都认；new 用群名新建 */
  private async bindFromCommand(
    connection: StoredConnection,
    message: ImInbound,
    arg: string,
  ): Promise<void> {
    const say = (reply: string) =>
      this.reply(connection, message.chatId, reply, message.externalId);
    const base = this.requireConnection(connection.id);
    if (!base) return;
    const group = await this.ensureGroup(base, message.chatId);
    if (["new", "新建"].includes(arg.toLowerCase())) {
      const result = this.createRoomForGroup(base, group, message.senderId);
      if (!result.ok) return say(result.reason);
      return say(this.t(base, "im.group.bound", { room: this.roomName(result.roomId) }));
    }
    const rooms = this.memberRooms(base);
    const lower = arg.toLowerCase();
    const byId = rooms.filter((room) => room.id.toLowerCase() === lower);
    const hits = byId.length ? byId : rooms.filter((room) => room.name.toLowerCase() === lower);
    if (hits.length > 1) {
      return say(
        this.t(base, "im.group.roomAmbiguous", {
          room: arg,
          ids: hits.map((room) => room.id).join(this.t(base, "im.sep.list")),
        }),
      );
    }
    if (!hits.length) return say(this.t(base, "im.group.roomNotFound", { room: arg }));
    const failure = this.bindGroup(base, message.chatId, hits[0]!.id, message.senderId);
    say(failure ?? this.t(base, "im.group.bound", { room: hits[0]!.name }));
  }

  private requireConnection(id: string): StoredConnection | undefined {
    const connection = this.deps.store.getConnection(id);
    return connection && connection.status !== "paused" ? connection : undefined;
  }

  /** 群的登记：没有就按群名补登记一条「等房主决定」 */
  private async ensureGroup(
    connection: StoredConnection,
    chatId: string,
    name?: string,
  ): Promise<StoredGroup> {
    const existing = this.deps.store.getGroup(connection.id, chatId);
    if (existing && !name) return existing;
    const fetched =
      name ??
      existing?.name ??
      (await this.transports
        .get(connection.id)
        ?.chatName?.(chatId)
        .catch(() => undefined)) ??
      this.t(connection, "im.group.unnamed");
    if (existing) {
      return this.deps.store.updateGroup(connection.id, chatId, { name: fetched }) ?? existing;
    }
    return this.deps.store.upsertGroup({
      connectionId: connection.id,
      chatId,
      name: fetched,
      status: "pending",
    });
  }

  /**
   * 私聊房主一张卡片：这个群要接到哪个房间（新建 / 绑定到当前房间 / 选别的 / 忽略）。
   * 同一个群 30 分钟内只问一次（force：房主自己在群里发 /bind 时照问）
   */
  private async requestGroupDecision(
    connection: StoredConnection,
    chatId: string,
    options: { replyTo?: ImInbound; actorId?: string; force?: boolean },
  ): Promise<void> {
    const group = await this.ensureGroup(connection, chatId);
    const current = this.requireConnection(connection.id);
    if (!current) return;
    if (options.replyTo) {
      this.reply(
        current,
        chatId,
        this.t(current, "im.group.unbound.ownerText"),
        options.replyTo.externalId,
      );
    }
    const askedKey = `groupAsk:${chatId}`;
    const asked = Number(this.deps.store.kvGet(current.id, askedKey) ?? 0);
    if (!options.force && this.now() - asked < 30 * 60_000) return;
    this.deps.store.kvSet(current.id, askedKey, String(this.now()));
    const actor = options.actorId
      ? ((await this.transports
          .get(current.id)
          ?.memberName?.(chatId, options.actorId)
          .catch(() => undefined)) ?? this.t(current, "im.group.someone"))
      : undefined;
    const card = this.groupDecisionCard(current, group, actor);
    this.enqueueCard(current, `${USER_TARGET}${current.ownerActorId}`, "group", undefined, {
      ...card,
      ...this.upgradeHintOnce(current, card.note),
    });
  }

  /**
   * 旧应用没订阅群事件，走到这里是因为有人在群里 @ 了机器人才补登记的：在给房主的这张卡上说一次
   * 为什么拉进群时没动静、怎么改成自动。每个连接只说一次，更新授权以后就不再走这条路
   */
  private upgradeHintOnce(
    connection: StoredConnection,
    note: string | undefined,
  ): { note?: string } {
    if (!this.missingCapabilities(connection).includes(GROUP_EVENTS_CONFIG)) return {};
    const key = "hint:groupEventsUpgrade";
    if (this.deps.store.kvGet(connection.id, key)) return {};
    this.deps.store.kvSet(connection.id, key, String(this.now()));
    const hint = this.t(connection, "im.group.upgradeHint", { label: connection.label });
    return { note: note ? `${note}\n${hint}` : hint };
  }

  private groupDecisionCard(
    connection: StoredConnection,
    group: StoredGroup,
    actor: string | undefined,
  ): ImRich {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const current = this.liveRoom(connection.roomId) ? connection.roomId : undefined;
    const value = (decision: string, room?: string) => ({
      do: "group",
      chat: group.chatId,
      decision,
      ...(room ? { room } : {}),
    });
    return {
      title: actor
        ? t("im.group.request.title", { actor, group: group.name })
        : t("im.group.request.titleNoActor", { group: group.name }),
      tone: "approval",
      body: t("im.group.request.body"),
      // 新建、绑到当前房间放按钮；选别的房间、忽略收进「…」（没有当前房间时「选房间」放按钮）
      actions: [
        {
          label: t("im.group.button.new", { name: oneLine(group.name, 16) }),
          value: value("new"),
          style: "primary",
        },
        current
          ? {
              label: t("im.group.button.bindCurrent", {
                room: oneLine(this.roomName(current), 16),
              }),
              value: value("bind", current),
              style: "default",
            }
          : { label: t("im.group.button.pickRoom"), value: value("pick"), style: "default" },
      ],
      menu: [
        ...(current ? [{ label: t("im.group.button.pickRoom"), value: value("pick") }] : []),
        { label: t("im.group.button.ignore"), value: value("ignore") },
      ],
      summary: t("im.group.request.summary", { group: group.name }),
    };
  }

  private groupPickerCard(connection: StoredConnection, group: StoredGroup): ImRich {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    return {
      title: t("im.group.picker.title", { group: group.name }),
      tone: "approval",
      note: t("im.group.picker.note"),
      picker: true,
      actions: this.memberRooms(connection)
        .slice(0, 10)
        .map((room) => ({
          label: room.name,
          value: { do: "group", chat: group.chatId, decision: "bind", room: room.id },
          style: "default" as const,
        })),
      summary: t("im.group.picker.title", { group: group.name }),
    };
  }

  /** 卡片上处理一个群：新建房间 / 绑定 / 选房间 / 忽略（只有房主能点，调用前已校验） */
  private groupFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const chatId = action.value.chat ?? "";
    const group = this.deps.store.getGroup(connection.id, chatId);
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const settle = (text: string, ok: boolean): ImActionResult => {
      const rich = delivery?.rich ? { ...delivery.rich, resolved: { text, ok } } : undefined;
      if (delivery && rich) this.deps.store.setRich(delivery.id, rich);
      return { toast: { type: ok ? "success" : "info", text }, ...(rich ? { rich } : {}) };
    };
    if (!group) return settle(t("im.guest.expired"), false);
    const bound = this.boundRoom(group);
    const decision = action.value.decision;
    if (decision === "pick") {
      this.enqueueCard(
        connection,
        action.chatId,
        "group-pick",
        undefined,
        this.groupPickerCard(connection, group),
      );
      return { toast: { type: "info", text: t("im.toast.roomCard") } };
    }
    if (decision === "ignore") {
      if (bound) return settle(t("im.group.alreadyBound", { room: this.roomName(bound) }), false);
      this.deps.store.upsertGroup({
        connectionId: connection.id,
        chatId,
        name: group.name,
        status: "ignored",
      });
      this.audit(connection, "group_ignore", { group: group.name }, chatId, action.operatorId);
      return settle(t("im.group.resolved.ignored"), false);
    }
    if (decision === "new") {
      const result = this.createRoomForGroup(connection, group, action.operatorId);
      if (!result.ok) return { toast: { type: "error", text: result.reason } };
      return settle(t("im.group.resolved.bound", { room: this.roomName(result.roomId) }), true);
    }
    if (decision === "bind") {
      const roomId = action.value.room ?? "";
      const failure = this.bindGroup(connection, chatId, roomId, action.operatorId);
      if (failure) return { toast: { type: "error", text: failure } };
      return settle(t("im.group.resolved.bound", { room: this.roomName(roomId) }), true);
    }
    return { toast: { type: "error", text: t("im.guest.expired") } };
  }

  /** 用群名新建房间并绑定；房间 ID 撞了加后缀 */
  private createRoomForGroup(
    connection: StoredConnection,
    group: StoredGroup,
    actorId: string,
  ): { ok: true; roomId: string } | { ok: false; reason: string } {
    if (!this.deps.createRoom) {
      return {
        ok: false,
        reason: this.t(connection, "im.group.createFailed", { error: "unsupported" }),
      };
    }
    const name = group.name.slice(0, 64) || this.t(connection, "im.group.unnamed");
    const base = roomIdForGroup(name, group.chatId);
    let created: { id: string; name: string } | undefined;
    let lastError: unknown;
    for (let index = 1; index <= 20 && !created; index += 1) {
      const id = index === 1 ? base : `${base}-${index}`;
      if (this.deps.getRoom(id)) continue;
      try {
        created = this.deps.createRoom({ id, name, ownerName: connection.ownerName });
      } catch (error) {
        lastError = error;
        if (!(error instanceof HiveError && error.code === "ROOM_EXISTS")) break;
      }
    }
    if (!created) {
      return {
        ok: false,
        reason: this.t(connection, "im.group.createFailed", {
          error: describe(lastError ?? "ROOM_EXISTS", this.localeOf(connection)),
        }),
      };
    }
    this.audit(
      connection,
      "group_room_created",
      { room: created.id, group: group.name },
      group.chatId,
      actorId,
    );
    const failure = this.bindGroup(connection, group.chatId, created.id, actorId, {
      created: true,
    });
    return failure ? { ok: false, reason: failure } : { ok: true, roomId: created.id };
  }

  /** 把群绑定到房间；失败返回给人看的原因 */
  private bindGroup(
    connection: StoredConnection,
    chatId: string,
    roomId: string,
    actorId: string,
    options: { created?: boolean } = {},
  ): string | undefined {
    const room = this.deps.getRoom(roomId);
    if (!room || room.archivedAt)
      return this.t(connection, "im.group.roomNotFound", { room: roomId });
    if (!this.ownerOf(connection, roomId)) {
      return this.t(connection, "im.room.notMember", { room: room.name });
    }
    const before = this.deps.store.getGroup(connection.id, chatId);
    const previous = this.boundRoom(before);
    if (previous === roomId) return undefined;
    const name = before?.name ?? room.name;
    // 房间名本来就是群名（包括刚用群名建的）才跟着群改名；绑到别的名字的已有房间不改它的名字
    const sync = options.created || room.name === name;
    this.deps.store.upsertGroup({
      connectionId: connection.id,
      chatId,
      name,
      status: "bound",
      roomId,
    });
    this.deps.store.updateGroup(connection.id, chatId, {
      syncName: sync,
      ...(sync ? { syncedName: room.name } : {}),
    });
    this.audit(connection, "group_bind", { room: roomId, group: name }, chatId, actorId);
    if (previous) {
      this.roomNotice(connection, previous, {
        key: "im.group.removedNotice",
        params: { group: name, reason: { key: "im.group.reason.owner" } },
      });
      this.deps.onRoomGroupsChanged?.(previous);
    }
    this.roomNotice(
      connection,
      roomId,
      options.created
        ? { key: "im.group.createdNotice", params: { group: name } }
        : { key: "im.group.boundNotice", params: { group: name } },
    );
    this.deps.onRoomGroupsChanged?.(roomId);
    // 补群里最近的消息：换了房间也重新补（已经记进别的房间的不会重复）；群里静默，不发欢迎或同步提示卡片
    this.deps.store.kvDelete(connection.id, `backfill:${chatId}`);
    void this.queuePassive(connection.id, chatId, () => this.backfillOnce(connection.id, chatId));
    return undefined;
  }

  /** 解绑：房间、消息、访客成员都保留；房间里留一条系统提示 */
  private unbindGroup(
    connection: StoredConnection,
    chatId: string,
    reason: "owner" | "removed" | "disbanded",
    actorId?: string,
  ): void {
    const group = this.deps.store.getGroup(connection.id, chatId);
    if (!group) return;
    const roomId = group.status === "bound" ? group.roomId : undefined;
    this.deps.store.upsertGroup({
      connectionId: connection.id,
      chatId,
      name: group.name,
      status: reason === "owner" ? "unbound" : "removed",
    });
    this.audit(
      connection,
      reason === "owner" ? "group_unbind" : `group_${reason}`,
      { group: group.name, ...(roomId ? { room: roomId } : {}) },
      chatId,
      actorId,
    );
    if (!roomId) return;
    if (this.liveRoom(roomId)) {
      this.roomNotice(connection, roomId, {
        key: "im.group.removedNotice",
        params: { group: group.name, reason: { key: `im.group.reason.${reason}` } },
      });
    }
    this.deps.onRoomGroupsChanged?.(roomId);
  }

  /** 房间里一条系统提示（以房主身份、只给网页看，不推 IM、不唤醒 Agent） */
  private roomNotice(connection: StoredConnection, roomId: string, text: ImMessage): void {
    const owner = this.ownerOf(connection, roomId);
    if (!owner) return;
    this.posting = connection.id;
    try {
      this.deps.post(owner, {
        content: renderImMessage(this.localeOf(connection), text),
        clientMessageId: `im-notice-${randomUUID()}`,
        kind: "notice",
      });
    } catch (error) {
      this.deps.log("im room notice failed", error);
    } finally {
      this.posting = undefined;
    }
  }

  /* ---------- 同步群里全部消息 ---------- */

  /** 这个群现在要不要同步全部消息：绑定了房间、开关开着、机器人扫码时申请了读全部消息的权限 */
  private syncsAll(connection: StoredConnection, chatId: string): boolean {
    if (connection.config[GROUP_ALL_MESSAGES_CONFIG] !== "1") return false;
    const group = this.deps.store.getGroup(connection.id, chatId);
    return Boolean(group?.syncAll && this.boundRoom(group));
  }

  /** 同一个群的同步按到达顺序一条条做（要等群成员名字、下载图片，不能让后到的先写进房间） */
  private readonly passiveQueues = new Map<string, Promise<void>>();

  private queuePassive(
    connectionId: string,
    chatId: string,
    task: () => Promise<unknown>,
  ): Promise<void> {
    const key = `${connectionId}:${chatId}`;
    const next = (this.passiveQueues.get(key) ?? Promise.resolve()).then(task).then(
      () => undefined,
      (error: unknown) => this.deps.log("im group sync failed", error),
    );
    this.passiveQueues.set(key, next);
    void next.then(() => {
      if (this.passiveQueues.get(key) === next) this.passiveQueues.delete(key);
    });
    return next;
  }

  /**
   * 群里没 @ 机器人的消息：要同步的群里按发送人身份记进房间（只记、不派活）。
   * 收到这种消息说明读全部消息的权限已经批下来了：这个群还没补过历史的先补，再记这一条
   */
  private passiveInbound(connection: StoredConnection, message: ImInbound): void {
    if (message.fromSelf || !this.syncsAll(connection, message.chatId)) return;
    this.allMessagesGranted(connection);
    // 实时收到别的机器人的消息：说明那项权限批下来了
    if (message.fromBot) this.botMessagesGranted(connection);
    void this.queuePassive(connection.id, message.chatId, async () => {
      await this.backfillOnce(connection.id, message.chatId, message.externalId);
      await this.recordPassive(connection.id, message);
    });
  }

  /**
   * 把一条群消息按发送人身份写进绑定的房间，标成 passive：不唤醒任何 Agent、不推回 IM。
   * 房主照旧以房主身份；其他人是访客（第一次来时记下名字），房主拒绝过的人不记。返回有没有写进去。
   * wake：群里别的机器人在接房间里这个 Agent 的话（见 wakeByBot）。没超次数时不标 passive、开头 @ 那个 Agent 唤醒它
   * （没开同步全部消息也记）；超了照旧按同步记
   */
  private async recordPassive(
    connectionId: string,
    message: ImInbound,
    options: { wake?: BotAsk } = {},
  ): Promise<boolean> {
    const connection = this.requireConnection(connectionId);
    if (!connection || message.fromSelf) return false;
    if (!options.wake && !this.syncsAll(connection, message.chatId)) return false;
    const chatId = message.chatId;
    const roomId = this.boundRoom(this.deps.store.getGroup(connection.id, chatId));
    if (!roomId || (options.wake && options.wake.roomId !== roomId)) return false;
    const view: StoredConnection = { ...connection, roomId };
    const isOwner = message.senderId === connection.ownerActorId;
    if (
      !isOwner &&
      this.deps.store.memberStatus(connection.id, chatId, message.senderId) === "denied"
    )
      return false;
    const transport = this.transports.get(connection.id);
    const files = transport?.download ? (message.files ?? []) : [];
    const text = message.text.trim();
    // 语音、表情这类不支持的没有可记的内容
    if (!text && !files.length) return false;
    // 平台重推、补历史和实时消息重叠的同一条只记一次
    if (!this.deps.store.claimInbound(connection.id, message.externalId)) return false;
    // 认领之后再算次数：平台重推的同一条不多算一轮
    const wake =
      options.wake && this.takeBotWake(view, chatId, message, options.wake)
        ? options.wake
        : undefined;
    if (!wake && !this.syncsAll(connection, chatId)) return false;
    let sender: Participant | undefined;
    try {
      sender = isOwner
        ? this.ownerOf(view)
        : await this.guestParticipant(
            view,
            chatId,
            message.senderId,
            message.fromBot ? { bot: true, name: message.senderName } : undefined,
          );
    } catch (error) {
      this.deps.log("im guest member failed", error);
    }
    const downloaded: Array<{ name: string; data: Buffer; kind: "image" | "file" }> = [];
    const missed: UnsavedFile[] = [];
    for (const file of files) {
      const kind = file.kind === "image" ? "image" : "file";
      try {
        downloaded.push({ ...(await transport!.download!(message.externalId, file)), kind });
      } catch (error) {
        this.deps.log("im group file download failed", describe(error));
        missed.push({ kind, error });
      }
    }
    // 等名字、下载的这一会儿群可能被解绑或换了房间
    const current = this.requireConnection(connection.id);
    const group = current ? this.deps.store.getGroup(current.id, chatId) : undefined;
    if (!sender || !current || this.boundRoom(group) !== roomId) return false;
    if (!text && !downloaded.length) return false;
    // 回复了房间里已有的那条：开头引用它（话题里的回复都在回复话题开头，只摘一行）；
    // 房间里没有的，后面跟一行「回复 某人：摘要」
    const quoted = this.roomMessageOf(current, message.replyToExternalId, roomId);
    const agent = wake ? this.deps.findParticipant(roomId, wake.agent) : undefined;
    const woken = agent?.type === "agent" ? agent.username : undefined;
    const chatter = !woken && this.isChatter(current, roomId, message, isOwner, quoted);
    let posted: ChatMessage;
    try {
      const { failed, ...attachments } = downloaded.length
        ? await this.deps.saveFiles(sender, downloaded, !isOwner)
        : {};
      // 图存不下（房间附件满了）、没下载下来：文字照样记进房间，写一句为什么没有图；存下了几个就带几个
      const unsaved: UnsavedFile[] = (failed ?? []).map(({ index, error }) => ({
        kind: downloaded[index]?.kind ?? "file",
        error,
      }));
      const content = [
        quoted ? this.quoteOf(current, quoted, message.threadId ? 1 : undefined) : "",
        // 唤醒接话的 Agent：开头 @ 它；机器人正文里的其余 @ 换成全角，它叫不醒房间里别的 Agent
        woken ? `@${woken} ${text.replace(/@/g, "＠")}`.trim() : text,
        quoted
          ? ""
          : formatReplyLine(message.context, (key, params) => this.t(current, key, params)),
        missed.length ? this.unsavedNote(current, missed, "notReceived") : "",
        unsaved.length ? this.unsavedNote(current, unsaved, "notSaved") : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      posted = this.postAsImBridge(connection, () =>
        this.deps.post(sender, {
          content,
          ...(quoted ? { quotedMessageId: quoted.id } : {}),
          clientMessageId: `im-${digest(`${connection.id}:${message.externalId}`)}`,
          via: {
            channel: connection.channel,
            ...(woken ? {} : { passive: true }),
            ...(message.fromBot ? { bot: true } : {}),
            ...(chatter ? { chatter } : {}),
            ...(message.sentAt ? { sentAt: message.sentAt } : {}),
          },
          ...attachments,
        }),
      );
    } catch (error) {
      this.deps.log("im group sync post failed", describe(error));
      return false;
    }
    // 记下对应关系：之后有人回复这条时能引用房间里的它（不算冲着机器人，见 messageForExternal）。
    // 唤醒了 Agent 的按发进来的消息记：Agent 的回复照群里发起的任务推回群里、回复在这条下面
    this.deps.store.link({
      messageId: posted.id,
      connectionId: connection.id,
      chatId,
      externalId: message.externalId,
      direction: woken ? "in" : "passive",
    });
    if (woken) {
      this.audit(
        current,
        "bot_wake",
        { room: roomId, member: sender.username, agent: woken, message: message.externalId },
        chatId,
        message.senderId,
      );
      // 只加「处理中」表情，不发进度卡片：卡片回复在它的消息下面，它可能又当成冲着它的话来回
      if (this.deps.invocationsFor(posted.id).length)
        this.setReaction(current, posted.id, "Typing");
    }
    return true;
  }

  /**
   * 群里别的机器人（智能体）回复了这个机器人的消息、或 @ 了它，并且房间里的 Agent 最近 BOT_ASK_WINDOW_MS 内
   * 在这个群里真 @ 过它（rememberBotAsks）：以它的访客身份发进房间、@ 那个 Agent 唤醒它接着聊（次数见 takeBotWake）。
   * 接手了返回 true；不是在接话的返回 false，照旧按同步处理
   */
  private wakeByBot(connection: StoredConnection, message: ImInbound): boolean {
    const ask = this.botAskOf(connection, message);
    if (!ask) return false;
    // 收到别的机器人的消息：说明那项权限批下来了
    this.botMessagesGranted(connection);
    void this.queuePassive(connection.id, message.chatId, async () => {
      if (this.syncsAll(connection, message.chatId))
        await this.backfillOnce(connection.id, message.chatId, message.externalId);
      await this.recordPassive(connection.id, message, { wake: ask });
    });
    return true;
  }

  /** 别的机器人这条是不是在接房间里 Agent 的话：回复或 @ 了这个机器人，那个 Agent 不久前在群里真 @ 过它 */
  private botAskOf(connection: StoredConnection, message: ImInbound): BotAsk | undefined {
    const roomId = this.boundRoom(this.deps.store.getGroup(connection.id, message.chatId));
    if (!roomId || !this.addressedToBot(connection, message)) return undefined;
    const key = `${BOT_ASK_KEY}${message.chatId}:${message.senderId}`;
    const raw = this.deps.store.kvGet(connection.id, key);
    if (!raw) return undefined;
    let ask: BotAsk | undefined;
    try {
      ask = JSON.parse(raw) as BotAsk;
    } catch {
      ask = undefined;
    }
    if (
      !ask ||
      ask.roomId !== roomId ||
      this.now() - ask.at > BOT_ASK_WINDOW_MS ||
      this.deps.findParticipant(roomId, ask.agent)?.type !== "agent"
    ) {
      this.deps.store.kvDelete(connection.id, key);
      return undefined;
    }
    if (this.deps.store.memberStatus(connection.id, message.chatId, message.senderId) === "denied")
      return undefined;
    return ask;
  }

  /**
   * 别的机器人又接了一次话：同一个群、同一个机器人自上次有人在房间里说话以来唤醒了几次 Agent。
   * 没到 BOT_WAKE_LIMIT 记一次、返回 true；到了就停下（之后它的消息只同步进房间），在房间里说一声，
   * 等人在房间里说句话（onMessageCreated 清掉计数）再接着来。隔 BOT_WAKE_IDLE_MS 没来回的从头算
   */
  private takeBotWake(
    connection: StoredConnection,
    chatId: string,
    message: ImInbound,
    ask: BotAsk,
  ): boolean {
    const key = `${BOT_WAKE_KEY}${chatId}:${message.senderId}`;
    const now = this.now();
    let state: BotWake | undefined;
    try {
      const raw = this.deps.store.kvGet(connection.id, key);
      state = raw ? (JSON.parse(raw) as BotWake) : undefined;
    } catch {
      state = undefined;
    }
    if (state && !state.paused && now - state.at > BOT_WAKE_IDLE_MS) state = undefined;
    if (state?.paused) return false;
    const count = (state?.count ?? 0) + 1;
    if (count > BOT_WAKE_LIMIT) {
      this.deps.store.kvSet(
        connection.id,
        key,
        JSON.stringify({ count: BOT_WAKE_LIMIT, at: now, paused: true } satisfies BotWake),
      );
      const bot =
        this.deps.store.guestOf(connection.id, ask.roomId, message.senderId)?.username ??
        message.senderName ??
        this.t(connection, "im.content.bot");
      this.audit(
        connection,
        "bot_wake_paused",
        { room: ask.roomId, agent: ask.agent, count: String(BOT_WAKE_LIMIT) },
        chatId,
        message.senderId,
      );
      this.roomNotice(connection, ask.roomId, {
        key: "im.group.botWakePaused",
        params: { bot, agent: ask.agent, count: BOT_WAKE_LIMIT },
      });
      return false;
    }
    this.deps.store.kvSet(connection.id, key, JSON.stringify({ count, at: now } satisfies BotWake));
    return true;
  }

  /**
   * 人在房间里说了话（网页、私聊、群里 @ 机器人都算；群里只同步的、别的机器人发的、定时触发、提示不算）：
   * 这个房间绑定的群里，别的机器人接话的次数从头算，停下的也接着来
   */
  private resetBotWakes(message: ChatMessage): void {
    if (message.senderType !== "human" || message.kind || message.via?.passive || message.via?.bot)
      return;
    for (const group of this.deps.store.groupsOfRoom(message.roomId)) {
      for (const key of this.deps.store.kvKeys(
        group.connectionId,
        `${BOT_WAKE_KEY}${group.chatId}:`,
      ))
        this.deps.store.kvDelete(group.connectionId, key);
    }
  }

  /**
   * 记下群里的名字对应谁：这条 @ 到的人和机器人（平台上的名字和 ID）、发这条的别的机器人。
   * Agent 之后在群里写 @名字 时据此换成真提及（群成员接口不返回机器人，只能从消息里认，见 groupMentions）；
   * 机器人另记一笔：推送时不自动 @ 它（见 requesterAt），要不要接着问由 Agent 自己写 @ 决定。
   * 按 ID 也记一份名字：别的机器人发言时平台常常不带名字，它第一次进房间时用这份起名（见 guestParticipant）
   */
  private rememberGroupNames(connection: StoredConnection, message: ImInbound): void {
    const put = (key: string, value: string) => {
      if (this.deps.store.kvGet(connection.id, key) !== value)
        this.deps.store.kvSet(connection.id, key, value);
    };
    const entries = [
      ...(message.mentioned ?? []),
      ...(message.fromBot && message.senderName
        ? [{ id: message.senderId, name: message.senderName, bot: true }]
        : []),
    ];
    for (const entry of entries) {
      const name = entry.name.trim();
      if (!name || !entry.id || entry.id === "all" || entry.id === connection.ownerActorId)
        continue;
      put(
        `${GROUP_NAME_KEY}${message.chatId}:${name.toLocaleLowerCase()}`,
        JSON.stringify({ id: entry.id, name }),
      );
      put(`${GROUP_ID_NAME_KEY}${entry.id}`, name);
      if (entry.bot) put(`${GROUP_BOT_KEY}${entry.id}`, "1");
    }
    if (message.fromBot) put(`${GROUP_BOT_KEY}${message.senderId}`, "1");
  }

  /** 群里别的机器人（智能体）：发过言或被 @ 过时认出来的 */
  private isGroupBot(connection: StoredConnection, openId: string): boolean {
    return Boolean(this.deps.store.kvGet(connection.id, `${GROUP_BOT_KEY}${openId}`));
  }

  /**
   * 群里这条没 @ 机器人的消息是不是闲聊（网页折叠、不算未读，见 protocol 的 groupChatterOf）：
   * 房主发的、群里别的机器人发的、@ 了房主（按平台 ID 认，正文里也可能直接写房主在房间里的名字）或 @所有人、
   * @ 了房间里的 Agent 或群里别的机器人、回复的是房间里不算闲聊的那条，都不算
   */
  private isChatter(
    connection: StoredConnection,
    roomId: string,
    message: ImInbound,
    isOwner: boolean,
    quoted: ChatMessage | undefined,
  ): boolean {
    const owner = connection.ownerName.toLocaleLowerCase();
    const names = parseMentions(message.text);
    return groupChatterOf({
      fromOwner: isOwner,
      fromBot: message.fromBot,
      mentionsOwner:
        (message.mentionedIds ?? []).includes(connection.ownerActorId) ||
        names.some((name) => name.toLocaleLowerCase() === owner) ||
        mentionsEveryone(names),
      mentionsAgent:
        Boolean(message.mentionsOtherBot) ||
        names.some((name) => this.deps.findParticipant(roomId, name)?.type === "agent"),
      quoted,
    });
  }

  /** 这个群还没补过历史：补一次（skip：正在处理的那条实时消息，由它自己按实时消息记） */
  private async backfillOnce(connectionId: string, chatId: string, skip?: string): Promise<void> {
    const connection = this.requireConnection(connectionId);
    if (!connection || !this.syncsAll(connection, chatId)) return;
    if (this.deps.store.kvGet(connection.id, `backfill:${chatId}`)) return;
    const transport = this.transports.get(connection.id);
    if (!transport?.groupHistory) return;
    let history: ImInbound[];
    try {
      history = await transport.groupHistory(
        chatId,
        this.now() - BACKFILL_WINDOW_MS,
        BACKFILL_LIMIT,
      );
    } catch (error) {
      if (error instanceof ImHistoryDeniedError) {
        // 敏感权限还没批：网页提示等管理员批准；批下来后第一条不 @ 的消息、或下次连上时再补
        if (!this.deps.store.kvGet(connection.id, ALL_MESSAGES_DENIED_KEY)) {
          this.deps.store.kvSet(connection.id, ALL_MESSAGES_DENIED_KEY, String(this.now()));
          this.deps.log("im group history denied", error.message);
        }
        return;
      }
      this.deps.log("im group backfill failed", describe(error));
      return;
    }
    const current = this.requireConnection(connection.id);
    if (!current || !this.syncsAll(current, chatId)) return;
    this.allMessagesGranted(current);
    this.deps.store.kvSet(current.id, `backfill:${chatId}`, new Date(this.now()).toISOString());
    let count = 0;
    let since: string | undefined;
    for (const item of history.map(withoutHiveTickets)) {
      if (item.externalId === skip) continue;
      if (await this.recordPassive(current.id, item)) {
        count += 1;
        since ??= item.sentAt;
      }
    }
    const roomId = this.boundRoom(this.deps.store.getGroup(current.id, chatId));
    const group = this.deps.store.getGroup(current.id, chatId);
    if (count && roomId && group) {
      this.roomNotice(current, roomId, {
        key: "im.group.backfilledNotice",
        params: {
          group: group.name,
          count,
          since: since ? formatSince(since) : "-",
        },
      });
    }
  }

  /** 收得到全部消息了：去掉「等管理员批准」 */
  private allMessagesGranted(connection: StoredConnection): void {
    if (this.deps.store.kvGet(connection.id, ALL_MESSAGES_DENIED_KEY)) {
      this.deps.store.kvDelete(connection.id, ALL_MESSAGES_DENIED_KEY);
    }
  }

  /** 机器人进群 / 被移出、群解散、群改名 */
  async handleGroupEvent(connectionId: string, event: ImGroupEvent): Promise<void> {
    const connection = this.requireConnection(connectionId);
    if (!connection) return;
    this.deps.store.kvSet(connection.id, `chatType:${event.chatId}`, "group");
    const before = this.deps.store.getGroup(connection.id, event.chatId);
    if (event.kind === "bot_added") {
      const group = await this.ensureGroup(connection, event.chatId, event.name);
      const current = this.requireConnection(connection.id);
      if (!current) return;
      this.audit(current, "bot_added", { group: group.name }, event.chatId, event.operatorId);
      if (this.boundRoom(group)) return;
      if (event.operatorId && event.operatorId === current.ownerActorId) {
        // 房主拉的：被移出过、原来的房间还在 → 接回原来的房间；否则用群名新建一个
        const previous =
          before?.status === "removed" &&
          before.roomId &&
          this.liveRoom(before.roomId) &&
          this.ownerOf(current, before.roomId)
            ? before.roomId
            : undefined;
        if (previous) {
          this.bindGroup(current, event.chatId, previous, event.operatorId);
          return;
        }
        const result = this.createRoomForGroup(current, group, event.operatorId);
        if (!result.ok) {
          this.deps.log("im group room create failed", result.reason);
          await this.requestGroupDecision(current, event.chatId, { force: true });
        }
        return;
      }
      this.deps.store.upsertGroup({
        connectionId: current.id,
        chatId: event.chatId,
        name: group.name,
        status: "pending",
        ...(event.operatorId ? { addedBy: event.operatorId } : {}),
      });
      await this.requestGroupDecision(current, event.chatId, {
        force: true,
        ...(event.operatorId ? { actorId: event.operatorId } : {}),
      });
      return;
    }
    if (!before) return;
    if (event.kind === "bot_removed" || event.kind === "disbanded") {
      this.unbindGroup(
        connection,
        event.chatId,
        event.kind === "bot_removed" ? "removed" : "disbanded",
        event.operatorId,
      );
      return;
    }
    // 改名
    const name = (event.name ?? "").slice(0, 64);
    if (!name || name === before.name) return;
    this.deps.store.updateGroup(connection.id, event.chatId, { name });
    const roomId = this.boundRoom(before);
    if (!roomId || !before.syncName || !this.deps.renameRoom) return;
    const room = this.deps.getRoom(roomId);
    if (!room) return;
    // 房主手动改过房间名：以后都不再同步
    if (before.syncedName && room.name !== before.syncedName) {
      this.deps.store.updateGroup(connection.id, event.chatId, { syncName: false });
      return;
    }
    this.deps.renameRoom(roomId, name);
    this.deps.store.updateGroup(connection.id, event.chatId, { syncedName: name });
    this.audit(connection, "group_renamed", { room: roomId, group: name }, event.chatId);
  }

  /* ---------- 群里的访客 ---------- */

  private guestInbound(connection: StoredConnection, group: StoredGroup, message: ImInbound): void {
    const files = this.acceptedFiles(connection, message);
    if (!files) return;
    const rateKey = `${connection.id}:${message.senderId}`;
    if (!this.guestRate.take(rateKey, this.now())) {
      const last = this.rateNoticeAt.get(rateKey) ?? 0;
      if (this.now() - last > 60_000) {
        this.rateNoticeAt.set(rateKey, this.now());
        this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.guest.rateLimited", { ...GUEST_RATE }),
          message.externalId,
        );
      }
      return;
    }
    const status = this.deps.store.memberStatus(connection.id, group.chatId, message.senderId);
    if (status === "denied") {
      this.audit(
        connection,
        "guest_blocked",
        { message: message.externalId },
        group.chatId,
        message.senderId,
      );
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.guest.denied"),
        message.externalId,
      );
      return;
    }
    if (group.memberPolicy !== "open" && status !== "approved") {
      void this.holdGuest(connection, group, message);
      return;
    }
    void this.postAsGuest(connection, group.chatId, message);
  }

  /**
   * 群成员在房间里的访客身份（按 open_id 找；第一次来时起名、建成员）。
   * 群里别的机器人（bot）：群成员接口不返回机器人，用平台给的名字；
   * 平台没给、或查不到群成员名字时，用群里 @ 它时记下的名字，都没有才叫「机器人-末 4 位」
   */
  private guestParticipant(
    connection: StoredConnection,
    chatId: string,
    openId: string,
    hint?: { bot: true; name: string | undefined },
  ): Promise<Participant | undefined> {
    const key = `${connection.id}:${connection.roomId}:${openId}`;
    const running = this.guestLocks.get(key);
    if (running) return running;
    const task = (async () => {
      if (!this.deps.ensureGuest) return undefined;
      const known = this.deps.store.guestOf(connection.id, connection.roomId, openId);
      if (known) return this.deps.ensureGuest(connection.roomId, known.username);
      const name =
        (hint
          ? hint.name
          : await this.transports
              .get(connection.id)
              ?.memberName?.(chatId, openId)
              .catch(() => undefined)) ||
        this.deps.store.kvGet(connection.id, `${GROUP_ID_NAME_KEY}${openId}`) ||
        undefined;
      const base = guestBaseName(
        name ??
          (hint
            ? `${this.t(connection, "im.content.bot")}-${openId.replace(/[^\w]/g, "").slice(-4)}`
            : undefined),
        openId,
      );
      const owner = connection.ownerName.toLocaleLowerCase();
      const username = guestNameCandidates(base, openId).find(
        (candidate) =>
          candidate.toLocaleLowerCase() !== owner &&
          !this.deps.findParticipant(connection.roomId, candidate),
      );
      if (!username) return undefined;
      this.deps.store.saveGuest({
        connectionId: connection.id,
        roomId: connection.roomId,
        openId,
        username,
        name: name ?? username,
      });
      return this.deps.ensureGuest(connection.roomId, username);
    })().finally(() => this.guestLocks.delete(key));
    this.guestLocks.set(key, task);
    return task;
  }

  private async postAsGuest(
    connection: StoredConnection,
    chatId: string,
    message: ImInbound,
  ): Promise<void> {
    let guest: Participant | undefined;
    try {
      guest = await this.guestParticipant(connection, chatId, message.senderId);
    } catch (error) {
      this.deps.log("im guest member failed", error);
    }
    // 等名字的这一会儿群可能被解绑或换了房间
    const current = this.requireConnection(connection.id);
    const group = current ? this.deps.store.getGroup(current.id, chatId) : undefined;
    if (!current || this.boundRoom(group) !== connection.roomId) return;
    const view = { ...current, roomId: connection.roomId };
    if (!guest) {
      this.reply(view, chatId, this.t(view, "im.guest.denied"), message.externalId);
      return;
    }
    this.audit(
      view,
      "guest_message",
      { room: view.roomId, member: guest.username, message: message.externalId },
      chatId,
      message.senderId,
    );
    const files = this.transports.get(view.id)?.download ? (message.files ?? []) : [];
    this.deliverInbound(view, message, guest, message.text.trim(), files, {
      group: true,
      guest: true,
    });
  }

  /** 没批准的群成员：消息先扣下（每人只留最新一条），私聊房主卡片 */
  private async holdGuest(
    connection: StoredConnection,
    group: StoredGroup,
    message: ImInbound,
  ): Promise<void> {
    const key = `hold:${group.chatId}:${message.senderId}`;
    const existing = this.deps.store.kvGet(connection.id, key);
    const id = existing ? (JSON.parse(existing) as { id: string }).id : randomUUID();
    this.deps.store.kvSet(
      connection.id,
      key,
      JSON.stringify({ id, roomId: connection.roomId, message, at: this.now() }),
    );
    if (!this.deps.store.memberStatus(connection.id, group.chatId, message.senderId)) {
      this.deps.store.setMemberStatus(connection.id, group.chatId, message.senderId, "pending");
    }
    this.audit(
      connection,
      "guest_held",
      { room: connection.roomId, message: message.externalId },
      group.chatId,
      message.senderId,
    );
    this.reply(
      connection,
      message.chatId,
      this.t(connection, existing ? "im.guest.stillWaiting" : "im.guest.waiting"),
      message.externalId,
    );
    if (existing) return;
    const name =
      (await this.transports
        .get(connection.id)
        ?.memberName?.(group.chatId, message.senderId)
        .catch(() => undefined)) ?? guestBaseName(undefined, message.senderId);
    const t = (k: ImTextKey, params?: ImTextParams) => this.t(connection, k, params);
    const value = (decision: string) => ({
      do: "guest",
      id,
      chat: group.chatId,
      user: message.senderId,
      decision,
    });
    const preview = oneLine(message.text || (message.files?.length ? "📎" : ""), 200);
    const rich: ImRich = {
      title: t("im.guest.request.title", { name, group: group.name }),
      tone: "approval",
      body: t("im.guest.request.body", {
        text: plain(preview),
        name,
        room: this.roomName(connection.roomId),
      }),
      // 允许一次、允许此人、拒绝放按钮；放开整个群的影响大，收进「…」
      actions: [
        { label: t("im.guest.button.once"), value: value("once"), style: "primary" },
        { label: t("im.guest.button.person"), value: value("person"), style: "default" },
        { label: t("im.guest.button.deny"), value: value("deny"), style: "danger" },
      ],
      menu: [{ label: t("im.guest.button.group"), value: value("group") }],
      summary: t("im.guest.request.summary", { name, group: group.name }),
    };
    const current = this.requireConnection(connection.id);
    if (!current) return;
    this.enqueueCard(current, `${USER_TARGET}${current.ownerActorId}`, "guest", undefined, rich);
  }

  /** 房主在私聊卡片上处理访客：允许一次 / 允许此人 / 允许本群所有成员 / 拒绝 */
  private guestFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const chatId = action.value.chat ?? "";
    const user = action.value.user ?? "";
    const decision = action.value.decision ?? "";
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const settle = (text: string, ok: boolean): ImActionResult => {
      const rich = delivery?.rich ? { ...delivery.rich, resolved: { text, ok } } : undefined;
      if (delivery && rich) this.deps.store.setRich(delivery.id, rich);
      return { toast: { type: ok ? "success" : "info", text }, ...(rich ? { rich } : {}) };
    };
    const group = this.deps.store.getGroup(connection.id, chatId);
    const roomId = this.boundRoom(group);
    if (!group || !roomId || !["once", "person", "group", "deny"].includes(decision)) {
      return settle(t("im.guest.expired"), false);
    }
    const holdKey = `hold:${chatId}:${user}`;
    const raw = this.deps.store.kvGet(connection.id, holdKey);
    const hold = raw
      ? (JSON.parse(raw) as { id: string; roomId: string; message: ImInbound })
      : undefined;
    const view = { ...connection, roomId };
    this.audit(
      connection,
      decision === "deny" ? "guest_denied" : "guest_allowed",
      { decision, room: roomId },
      chatId,
      action.operatorId,
    );
    if (decision === "deny") {
      this.deps.store.setMemberStatus(connection.id, chatId, user, "denied");
      this.deps.store.kvDelete(connection.id, holdKey);
      if (hold) this.reply(view, chatId, t("im.guest.denied"), hold.message.externalId);
      return settle(t("im.guest.resolved.deny"), false);
    }
    if (decision === "once" && hold?.id !== action.value.id) {
      return settle(t("im.guest.expired"), false);
    }
    if (decision === "person")
      this.deps.store.setMemberStatus(connection.id, chatId, user, "approved");
    if (decision === "group") {
      this.deps.store.updateGroup(connection.id, chatId, { memberPolicy: "open" });
    }
    // 放行扣下的消息：允许本群所有成员时，群里其他人扣下的也一起放
    const keys =
      decision === "group" ? this.deps.store.kvKeys(connection.id, `hold:${chatId}:`) : [holdKey];
    for (const key of keys) {
      const item = this.deps.store.kvGet(connection.id, key);
      this.deps.store.kvDelete(connection.id, key);
      if (!item) continue;
      const parsed = JSON.parse(item) as { roomId: string; message: ImInbound };
      if (parsed.roomId !== roomId) continue;
      void this.postAsGuest(view, chatId, parsed.message);
    }
    return settle(t(`im.guest.resolved.${decision as "once" | "person" | "group"}`), true);
  }

  /**
   * 访客能不能回答这个提问：权限申请不行，执行中的提问（approval.ask）也不行——MCP 登录贴的是房主账号的登录地址，
   * 扩展的选择也作用在房主的 Agent 上，和服务端 canApprove 一致（这类卡片也只推房主私聊）；只能回答自己任务里的提问
   */
  private mayAnswer(
    connection: StoredConnection,
    sender: Participant,
    question: ChatMessage,
    guest: boolean | undefined,
  ): boolean {
    if (!this.mailApprovalFits(connection, question)) return false;
    if (!guest) return true;
    if (question.approval || question.roomId !== connection.roomId) return false;
    if (
      question.mentions.some(
        (name) => name.toLocaleLowerCase() === sender.username.toLocaleLowerCase(),
      )
    ) {
      return true;
    }
    return this.requesterOf(question) === sender.id;
  }

  /** 这条 Agent 消息所在任务最初是谁派的（沿委派链到最上游的人） */
  private requesterOf(message: ChatMessage): string | undefined {
    if (!message.parentMessageId) return undefined;
    const invocation = this.deps
      .invocationsFor(message.parentMessageId)
      .find((item) => item.agentId === message.senderId);
    return invocation ? this.rootRequesterId(invocation) : undefined;
  }

  /** 群里的卡片上，房主以外的人点了作答：只能答发给自己的提问 */
  private guestAnswerFromCard(
    connection: StoredConnection,
    action: ImAction,
  ): ImActionResult | undefined {
    const group = this.deps.store.getGroup(connection.id, action.chatId);
    const roomId = this.boundRoom(group);
    if (!roomId) return undefined;
    const view = { ...connection, roomId };
    const questionId = this.deps.store.messageForExternal(connection.id, action.externalId);
    const question = questionId ? this.deps.getMessage(questionId) : undefined;
    if (question?.kind !== "question" || question.roomId !== roomId) return undefined;
    const known = this.deps.store.guestOf(connection.id, roomId, action.operatorId);
    const guest = known ? this.deps.findParticipant(roomId, known.username) : undefined;
    if (!guest || !this.mayAnswer(view, guest, question, true)) {
      return { toast: { type: "error", text: this.t(connection, "im.toast.notYourQuestion") } };
    }
    this.audit(
      view,
      "guest_answer",
      { room: roomId, member: guest.username, question: question.id },
      action.chatId,
      action.operatorId,
    );
    return this.answerFromCard(view, guest, action);
  }

  /* ---------- 群：网页上的管理 ---------- */

  /** 房间绑定的飞书群（房间设置里的「飞书群」） */
  listGroups(roomId: string): ImGroupsResponse {
    const groups = this.deps.store.groupsOfRoom(roomId).flatMap((group) => {
      const connection = this.deps.store.getConnection(group.connectionId);
      if (!connection) return [];
      return [
        {
          connectionId: group.connectionId,
          chatId: group.chatId,
          name: group.name,
          ...(group.roomId ? { roomId: group.roomId } : {}),
          status: group.status,
          level: group.level,
          memberPolicy: group.memberPolicy,
          syncName: group.syncName,
          syncAll: group.syncAll,
          ...this.allMessagesState(connection),
          ...this.botMessagesState(connection),
          connectionLabel: connection.label,
          approvedMembers: this.deps.store.approvedCount(group.connectionId, group.chatId),
          createdAt: group.createdAt,
          updatedAt: group.updatedAt,
        },
      ];
    });
    const feishu = this.deps.store
      .listConnections()
      .filter((connection) => connection.channel === "feishu");
    const rescan = feishu.find((connection) =>
      this.missingCapabilities(connection).includes(GROUP_EVENTS_CONFIG),
    );
    return {
      groups,
      feishu: feishu.length > 0,
      needsRescan: Boolean(rescan),
      ...(rescan ? { rescanConnectionId: rescan.id } : {}),
    };
  }

  /**
   * 收群里别的机器人的消息现在能不能用：扫码时没申请（要更新授权）、申请了还没批（等管理员）。
   * 不适用的连接（Lark）不提示。还没批时顺带再查一次（限频），批下来后下次打开就不提示了
   */
  private botMessagesState(connection: StoredConnection): Pick<ImGroup, "botMessages"> {
    const driver = this.deps.drivers[connection.channel];
    const applies = (
      driver?.capabilitiesFor?.(connection.config) ??
      driver?.capabilities ??
      []
    ).includes(GROUP_BOT_MESSAGES_CONFIG);
    if (!applies) return {};
    if (connection.config[GROUP_BOT_MESSAGES_CONFIG] !== "1")
      return { botMessages: "needs_upgrade" };
    if (!this.deps.store.kvGet(connection.id, BOT_MESSAGES_DENIED_KEY)) return {};
    const checked = this.pendingCheckedAt.get(connection.id) ?? 0;
    if (this.now() - checked >= PENDING_RECHECK_MS) void this.refreshPending(connection.id);
    return { botMessages: "awaiting_approval" };
  }

  /** 读群里全部消息现在能不能用：扫码时没申请（要更新授权）、申请了还没批（等管理员） */
  private allMessagesState(connection: StoredConnection): Pick<ImGroup, "allMessages"> {
    if (connection.config[GROUP_ALL_MESSAGES_CONFIG] !== "1")
      return { allMessages: "needs_upgrade" };
    return this.deps.store.kvGet(connection.id, ALL_MESSAGES_DENIED_KEY)
      ? { allMessages: "awaiting_approval" }
      : {};
  }

  updateGroupSettings(
    connectionId: string,
    chatId: string,
    patch: {
      level?: ImGroupLevel;
      memberPolicy?: ImGroupMemberPolicy;
      syncName?: boolean;
      syncAll?: boolean;
    },
  ): ImGroup {
    const connection = this.require(connectionId);
    const group = this.deps.store.getGroup(connectionId, chatId);
    if (!group || group.status !== "bound") {
      throw new HiveError("IM_NOT_FOUND", serverText("error.im.connectionNotFound"));
    }
    const room = group.roomId ? this.deps.getRoom(group.roomId) : undefined;
    this.deps.store.updateGroup(connectionId, chatId, {
      ...patch,
      // 重新打开同步：以房间现在的名字为准，之后群改名就跟着改
      ...(patch.syncName && room ? { syncedName: room.name } : {}),
    });
    // 重新打开全部消息同步时，没补过历史的补上；群里静默，不发启停提示
    if (patch.syncAll === true && !group.syncAll) {
      const updated = this.require(connectionId);
      if (this.syncsAll(updated, chatId)) {
        void this.queuePassive(updated.id, chatId, () => this.backfillOnce(updated.id, chatId));
      }
    }
    this.audit(
      connection,
      "group_settings",
      Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, String(value)])),
      chatId,
    );
    const view = this.listGroups(group.roomId!).groups.find((item) => item.chatId === chatId);
    return view!;
  }

  unbindFromWeb(connectionId: string, chatId: string): void {
    const connection = this.require(connectionId);
    const group = this.deps.store.getGroup(connectionId, chatId);
    if (!group || group.status !== "bound") {
      throw new HiveError("IM_NOT_FOUND", serverText("error.im.connectionNotFound"));
    }
    this.unbindGroup(connection, chatId, "owner");
  }

  /* ---------- 房间被彻底删除 ---------- */

  /**
   * 默认发到要删除的房间的连接，删除后改发到哪：最近切过的、房主在的房间优先，再是 fallback，再是房主在的任意房间。
   * 都没有时也用 fallback：房主进去之前发来的消息会收到「你不在这个房间」的说明，比指着一个不存在的房间清楚
   */
  private homeAfterDeletion(
    connection: StoredConnection,
    roomId: string,
    fallback: string,
  ): string {
    const usable = (id: string) =>
      id !== roomId && this.liveRoom(id) && Boolean(this.ownerOf(connection, id));
    return (
      this.recentRooms(connection).find(usable) ??
      (usable(fallback) ? fallback : undefined) ??
      this.memberRooms(connection).find((room) => usable(room.id))?.id ??
      fallback
    );
  }

  /** 删除前预览：有几个连接默认发到这个房间、删除后改发到哪（取第一个连接的去处） */
  roomDeletionPreview(roomId: string, fallback: string): { count: number; movedTo?: string } {
    const homes = this.deps.store
      .listConnections()
      .filter((connection) => connection.roomId === roomId)
      .map((connection) => this.homeAfterDeletion(connection, roomId, fallback));
    return { count: homes.length, ...(homes[0] ? { movedTo: homes[0] } : {}) };
  }

  /**
   * 房间要被彻底删除（删之前调），之后飞书等 IM 里的消息不会再投进这个房间：
   * - 绑在这个房间的群静默解绑，不往群里发提示；
   * - 默认发到这个房间的连接改发到 homeAfterDeletion 选的房间；
   * - 最近在聊的房间（15 分钟粘性）、改投记录、最近切过的房间、在这个房间选的对象、文字菜单里指向它的都清掉。
   * 推送记录、消息对应这些表里的行由 ImStore.deleteRoom 在删除事务里删
   */
  roomDeleting(roomId: string, fallback: string): void {
    for (const group of this.deps.store.groupsOfRoom(roomId)) {
      const connection = this.deps.store.getConnection(group.connectionId);
      if (!connection) continue;
      this.unbindGroup(connection, group.chatId, "owner");
    }
    const store = this.deps.store;
    for (const connection of store.listConnections()) {
      try {
        const sticky = JSON.parse(store.kvGet(connection.id, STICKY_KEY) ?? "null") as {
          roomId?: unknown;
        } | null;
        if (sticky?.roomId === roomId) store.kvDelete(connection.id, STICKY_KEY);
      } catch {
        store.kvDelete(connection.id, STICKY_KEY);
      }
      const reroutes = this.reroutes(connection);
      const kept = Object.entries(reroutes).filter(
        ([messageId, entry]) =>
          entry.home !== roomId && this.deps.getMessage(messageId)?.roomId !== roomId,
      );
      if (kept.length !== Object.keys(reroutes).length) {
        if (kept.length)
          store.kvSet(connection.id, REROUTE_KEY, JSON.stringify(Object.fromEntries(kept)));
        else store.kvDelete(connection.id, REROUTE_KEY);
      }
      const recent = this.recentRooms(connection);
      if (recent.includes(roomId)) {
        store.kvSet(
          connection.id,
          RECENT_ROOMS_KEY,
          JSON.stringify(recent.filter((id) => id !== roomId)),
        );
      }
      store.kvDelete(connection.id, `target:${roomId}`);
      store.kvDelete(connection.id, `targetId:${roomId}`);
      store.kvDelete(connection.id, `session:${roomId}`);
      store.kvDelete(connection.id, `sessionAuto:${roomId}`);
      try {
        const menu = JSON.parse(store.kvGet(connection.id, "menu") ?? "null") as {
          kind?: unknown;
          items?: unknown;
        } | null;
        if (menu?.kind === "room" && Array.isArray(menu.items) && menu.items.includes(roomId))
          store.kvDelete(connection.id, "menu");
      } catch {
        store.kvDelete(connection.id, "menu");
      }
      if (connection.roomId === roomId) {
        const next = this.homeAfterDeletion(connection, roomId, fallback);
        store.update(connection.id, { roomId: next });
        this.deps.onConnectionsChanged(roomId);
        this.deps.onConnectionsChanged(next);
      }
    }
    for (const [key, note] of this.routeNotes) {
      if (note.home === roomId) this.routeNotes.delete(key);
    }
  }

  /* ---------- 出站：房间 → IM ---------- */

  /** 沿 parent 链往上找这条消息是不是由这个 IM 连接发起的 */
  private originOf(message: ChatMessage, connectionId: string) {
    let current: ChatMessage | undefined = message;
    for (let depth = 0; current && depth < 64; depth += 1) {
      const link = this.deps.store
        .linksOf(current.id)
        .find((item) => item.connectionId === connectionId && item.direction === "in");
      if (link) return link;
      current = current.parentMessageId ? this.deps.getMessage(current.parentMessageId) : undefined;
    }
    return undefined;
  }

  /** 卡片按钮能回调、卡片能原地更新：扫码时申请了卡片回调（或用 /cards on 声明已在后台开通） */
  private cardsEnabled(connection: StoredConnection): boolean {
    return (
      Boolean(this.deps.drivers[connection.channel]?.richTextLength) &&
      connection.config[CARD_CALLBACKS_CONFIG] === "1"
    );
  }

  /* ---------- 表情回应：处理中 → 完成 ---------- */

  /** 这些连接的应用没有表情权限，不再尝试 */
  private readonly noReactions = new Set<string>();

  private inboundExternalId(connection: StoredConnection, messageId: string): string | undefined {
    return this.deps.store
      .linksOf(messageId)
      .find((link) => link.connectionId === connection.id && link.direction === "in")?.externalId;
  }

  private setReaction(connection: StoredConnection, messageId: string, emoji: string): void {
    const transport = this.transports.get(connection.id);
    const externalId = this.inboundExternalId(connection, messageId);
    if (!transport?.react || !externalId || this.noReactions.has(connection.id)) return;
    void transport.react(externalId, emoji).then(
      (reactionId) => {
        if (reactionId) {
          this.deps.store.kvSet(connection.id, `reaction:${messageId}:${emoji}`, reactionId);
        }
      },
      (error: unknown) => {
        this.noReactions.add(connection.id);
        this.deps.log("im reaction failed（重新扫码可开通表情权限）", error);
      },
    );
  }

  private clearReaction(connection: StoredConnection, messageId: string, emoji: string): void {
    const transport = this.transports.get(connection.id);
    const externalId = this.inboundExternalId(connection, messageId);
    const key = `reaction:${messageId}:${emoji}`;
    const reactionId = this.deps.store.kvGet(connection.id, key);
    if (!transport?.unreact || !externalId || !reactionId) return;
    this.deps.store.kvDelete(connection.id, key);
    void transport.unreact(externalId, reactionId).catch(() => undefined);
  }

  /* ---------- 飞书派的任务：进度卡片 ---------- */

  private readonly taskTimers = new Map<string, NodeJS.Timeout>();

  private taskRich(
    connection: StoredConnection,
    chatId: string,
    message: ChatMessage,
    tasks: Invocation[],
  ): ImRich {
    const steps = tasks.map((task) => {
      // 调研正文或提问在重试时，房间已可查看，但这里还不能提示人作答。
      if (
        task.status === "waiting_human" &&
        task.questionMessageId &&
        task.replyMessageId &&
        this.deps.getMessage(task.questionMessageId)?.replyToMessageId === task.replyMessageId
      ) {
        const delivery = this.deps.store.deliveryByKey(
          connection.id,
          `msg:${task.questionMessageId}`,
        );
        if (delivery?.chatId === chatId && delivery.status !== "sent") {
          return {
            label: task.agentName,
            state: "running" as const,
            detail: this.t(connection, "im.link.viewAll"),
          };
        }
      }
      const state: NonNullable<ImRich["steps"]>[number]["state"] =
        task.status === "queued"
          ? "queued"
          : task.status === "running" || task.status === "cancelling"
            ? "running"
            : task.status === "waiting_human"
              ? "waiting"
              : task.status === "completed"
                ? "done"
                : "failed";
      const reply = task.replyMessageId ? this.deps.getMessage(task.replyMessageId) : undefined;
      const statusKey = TASK_STATUS_TEXT[task.status];
      const status = statusKey ? this.t(connection, statusKey) : task.status;
      const detail =
        state === "queued"
          ? this.t(connection, task.receivedAt ? "im.task.queuedDelivered" : "im.task.queued")
          : state === "running"
            ? (task.progress ?? this.t(connection, "im.task.running"))
            : state === "waiting"
              ? this.t(connection, "im.task.waiting")
              : state === "done"
                ? reply
                  ? this.t(connection, "im.task.replied", { seq: reply.seq })
                  : this.t(connection, "im.task.done")
                : task.detail
                  ? this.t(connection, "im.task.withDetail", {
                      status,
                      detail: oneLine(
                        this.serverText(connection, task.detailText, task.detail),
                        60,
                      ),
                    })
                  : status;
      return { label: task.agentName, state, detail };
    });
    const agents = tasks.map((task) => task.agentName).join(this.t(connection, "im.sep.list"));
    const finished = steps.every((step) => step.state === "done" || step.state === "failed");
    const reroute = finished ? undefined : this.rerouteOf(connection, message.id);
    const failed = steps.some((step) => step.state === "failed");
    const url = this.cardUrl(connection, message.roomId);
    return {
      title: this.t(connection, "im.task.title", { agents }),
      room: this.roomName(message.roomId),
      source: { roomId: message.roomId, sessionId: message.sessionId ?? "main" },
      subtitle: `#${message.seq}`,
      tone: "reply",
      tag: this.t(
        connection,
        finished ? (failed ? "im.task.tag.partial" : "im.task.tag.done") : "im.task.tag.running",
      ),
      body: `> ${plain(oneLine(message.content, 120))}`,
      steps,
      ...(finished && !failed
        ? { resolved: { text: this.t(connection, "im.resolved.done"), ok: true } }
        : {}),
      note: [
        // 自动分过去的：写明分到了哪，分错了在「…」里改投
        reroute?.how === "auto"
          ? this.t(connection, "im.route.taskNote", { room: this.roomName(message.roomId) })
          : "",
        reroute?.notAnswer
          ? this.t(connection, "im.route.notAnswer", { room: this.roomName(message.roomId) })
          : "",
        this.t(connection, finished ? "im.task.note.finished" : "im.task.note.running"),
      ]
        .filter(Boolean)
        .join("\n"),
      // 底部「直接打字会发给谁」：只派给一个 Agent、它又是对话对象时写「直接打字就是接着问它」
      ...this.footerFor(connection, {
        roomId: message.roomId,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        ...(tasks.length === 1 ? { agent: tasks[0]!.agentName } : {}),
      }),
      ...(this.cardsEnabled(connection)
        ? {
            // 还有在跑或排队的：可以直接停；换对象、菜单收进「…」
            actions: finished
              ? []
              : [
                  {
                    label: this.t(connection, "im.button.stop"),
                    value: { do: "stop", message: message.id },
                    style: "danger" as const,
                  },
                ],
            menu: [
              ...(reroute
                ? [
                    {
                      label: this.t(connection, "im.route.button"),
                      value: { do: "reroute", message: message.id },
                    },
                  ]
                : []),
              { label: this.t(connection, "im.button.switchAgent"), value: { do: "to" } },
              { label: this.t(connection, "im.button.menu"), value: { do: "menu" } },
            ],
          }
        : {}),
      ...(url ? { link: { label: this.t(connection, "im.link.view"), url } } : {}),
      summary: this.t(connection, "im.task.title", { agents }),
    };
  }

  /** 进度变化时更新卡片（同一张卡片 2 秒内最多改一次，结束状态立即改）并收尾表情 */
  private trackTask(connection: StoredConnection, messageId: string): void {
    if (!this.inboundExternalId(connection, messageId)) return;
    const message = this.deps.getMessage(messageId);
    if (!message) return;
    const tasks = this.deps.invocationsFor(messageId);
    const settled = (task: Invocation) =>
      ["completed", "failed", "cancelled", "timed_out", "blocked"].includes(task.status);
    if (tasks.length && tasks.every(settled)) {
      const finalKey = `reaction:${messageId}:final`;
      if (!this.deps.store.kvGet(connection.id, finalKey)) {
        this.deps.store.kvSet(connection.id, finalKey, "1");
        this.clearReaction(connection, messageId, "Typing");
        this.setReaction(
          connection,
          messageId,
          tasks.every((task) => task.status === "completed") ? "DONE" : "CrossMark",
        );
      }
    }
    if (!this.cardsEnabled(connection)) return;
    const key = `${connection.id}:${messageId}`;
    const flush = () => {
      this.taskTimers.delete(key);
      // 计时器排队期间可能已经改投，不能再把旧任务状态写回结果卡。
      if (!this.inboundExternalId(connection, messageId)) return;
      const delivery = this.deps.store.deliveryByKey(connection.id, `task:${messageId}`);
      if (!delivery) return;
      const rich = this.taskRich(
        connection,
        delivery.chatId,
        message,
        this.deps.invocationsFor(messageId),
      );
      if (delivery.status === "pending") {
        this.deps.store.setRich(delivery.id, rich, rich.summary);
        return;
      }
      const transport = this.transports.get(connection.id);
      if (delivery.status !== "sent" || !delivery.externalId || !transport?.updateRich) return;
      this.deps.store.setRich(delivery.id, rich);
      if (this.isRouteCard(connection, delivery)) {
        this.updateRouteCard(connection, delivery, rich);
        return;
      }
      void transport
        .updateRich(delivery.externalId, this.forChat(connection, delivery.chatId, rich))
        .catch((error: unknown) => {
          this.deps.log("im task card update failed", error);
        });
    };
    if (tasks.length && tasks.every(settled)) {
      clearTimeout(this.taskTimers.get(key));
      flush();
    } else if (!this.taskTimers.has(key)) {
      const timer = setTimeout(flush, TASK_CARD_THROTTLE_MS);
      timer.unref?.();
      this.taskTimers.set(key, timer);
    }
  }

  /* ---------- 发给谁：当前对话对象、简写、回复卡片 ---------- */

  /** 移出房间的 Agent 仍有成员记录，不能再选为对话对象。离线的仍可选。 */
  private targetAgents(roomId: string): Participant[] {
    return this.deps
      .participants(roomId)
      .filter((p) => p.type === "agent" && !p.roomBlocked && !p.hidden && !p.access?.ended);
  }

  private canTarget(roomId: string, name: string, id?: string): boolean {
    return this.targetAgents(roomId).some(
      (agent) => agent.username === name && (!id || agent.id === id),
    );
  }

  private agentNames(roomId: string): string[] {
    return this.deps
      .participants(roomId)
      .filter((participant) => participant.type === "agent")
      .map((participant) => participant.username);
  }

  /** 这个连接在当前房间选定的对话对象（每个房间各记一个，一直有效直到手动更换） */
  private targetOf(
    connection: StoredConnection,
    roomId = connection.roomId,
    agents?: Participant[],
  ): string | undefined {
    return this.targetChoice(connection, roomId, agents) ?? undefined;
  }

  /** 和 pickedTarget 一样，null 表示没选人，undefined 表示原对象已失效，不能改派给主 Agent。 */
  private targetChoice(
    connection: StoredConnection,
    roomId = connection.roomId,
    agents?: Participant[],
  ): string | null | undefined {
    const store = this.deps.store;
    const feishu = connection.channel === "feishu";
    const key = `targetId:${roomId}`;
    const id = feishu && store.kvGet(connection.id, key);
    if (id) return (agents ?? this.targetAgents(roomId)).find((agent) => agent.id === id)?.username;
    // 旧连接只有名字。第一次找到原配置对应的成员后就按 ID 跟随改名，保留名字供旧版本读取。
    const name = store.kvGet(connection.id, `target:${roomId}`);
    if (!name) return null;
    const match = (agents ?? this.targetAgents(roomId)).find((agent) => agent.username === name);
    if (match && feishu) store.kvSet(connection.id, key, match.id);
    return match?.username ?? null;
  }

  /** 选房、改投和选人都可能隔很久才完成。只核对正文点名（包括简写）能匹配的成员，
   * 不能把旧名字重新解释成另一位 Agent，也不因无关成员进出房间而拒收。 */
  private mentionStamp(
    roomId: string,
    text: string,
    agents: Pick<Participant, "id" | "username">[] = this.targetAgents(roomId),
  ): string | undefined {
    const names = agents.map((agent) => agent.username);
    const tokens = parseMentions(text);
    const hits = new Set(tokens.flatMap((token) => matchAgents(token, names, "loose")));
    if (!tokens.length) {
      const alias = resolveAliases(text, names, true);
      if (alias.kind === "resolved") {
        for (const name of parseMentions(alias.content)) hits.add(name);
      } else if (alias.kind === "ambiguous") {
        for (const name of alias.candidates) hits.add(name);
      }
    }
    if (!hits.size) return undefined;
    return digest(
      JSON.stringify(
        agents
          .filter((agent) => hits.has(agent.username))
          .map(({ username, id }) => [username, id])
          .sort(),
      ),
    );
  }

  /** 补读、拼接附言和排队都发生在选出房间之前。按收到的原文核对可选房间里的点名，
   * 后来读到的转发正文和引用内容不参与判断。 */
  private watchMentions(
    connection: StoredConnection,
    message: ImInbound,
    pendingCard = false,
  ): ImMentionCheck | undefined {
    if (
      connection.channel !== "feishu" ||
      message.chatType !== "p2p" ||
      message.senderId !== connection.ownerActorId ||
      message.fromBot
    )
      return undefined;
    if (pendingCard) {
      // 简化事件只有升级提示，入队前还不知道原卡点了谁。保留各房间当时的名字和 ID，
      // 不保留可变的成员对象。卡片以「[卡片]」开头，选房后只比对该房间内正文实际点到的人。
      const members = new Map(
        this.memberRooms(connection).map(({ id }) => [
          id,
          this.targetAgents(id).map(({ username, id }) => ({ username, id })),
        ]),
      );
      return (target) => {
        if (!target) return true;
        const { roomId, text } = target;
        const original = members.get(roomId);
        return (
          original !== undefined &&
          this.mentionStamp(roomId, text, original) === this.mentionStamp(roomId, text)
        );
      };
    }
    // 附言后会拼上换行和转发正文，单独一个名字也可能因此成为行首点名。
    const text =
      privateText(stripHiveTickets(message.text)) + (message.mergedForwardId ? "\n" : "");
    if (!/^[A-Za-z#＃]/u.test(text) && !parseMentions(text).length) return undefined;
    // 父消息可能尚未入库，且目的地未必是话题根所在房间。先分房记下点名，再按实际去处核对。
    const directive = /^[#＃@]/u.test(text) ? this.directive(connection, text) : undefined;
    const body =
      directive && "content" in directive && !(directive.kind === "ambiguous" && directive.agents)
        ? directive.content
        : text;
    const rooms =
      directive?.kind === "agent" || directive?.kind === "room"
        ? [directive.roomId]
        : this.memberRooms(connection).map(({ id }) => id);
    const stamps = new Map(rooms.map((id) => [id, this.mentionStamp(id, body)]));
    const matches = (id: string) =>
      stamps.has(id) && stamps.get(id) === this.mentionStamp(id, body);
    return (target) => {
      if (target) return matches(target.roomId);
      if (!directive) return true;
      const current = this.directive(connection, text);
      // 同房间里新增的完整姓名也可能抢先匹配原简写，必须确认展开后的点名没有变。
      if (
        current.kind !== directive.kind ||
        ("content" in current && "content" in directive && current.content !== directive.content)
      )
        return false;
      if (current.kind === "room" || current.kind === "agent") return matches(current.roomId);
      // 选房卡列出的每个去处都仍可能被选中，不能给换过人的候选项生成新卡。
      if (current.kind === "ambiguous") {
        const candidates = current.roomIds.length
          ? current.roomIds
          : this.memberRooms(connection).map(({ id }) => id);
        return candidates.every(matches);
      }
      return true;
    };
  }

  /** 按成员 ID 记住打开选房或改投卡时的对象。没选人时也锁住房间默认设置。 */
  private pickerRecipient(connection: StoredConnection, roomId: string, text: string) {
    const agents = this.targetAgents(roomId);
    const target = this.targetChoice(connection, roomId, agents);
    const name = target ?? this.leadOf(roomId);
    const id = agents.find((agent) => agent.username === name)?.id;
    const mentions = this.mentionStamp(roomId, text, agents);
    return {
      recipient: target === undefined ? "stale" : target && id ? id : `default:${id ?? ""}`,
      ...(mentions ? { mentions } : {}),
    };
  }

  /** null 代表仍可按默认设置发。失效或缺少记录时不能改用后来选择的人。 */
  private pickedTarget(roomId: string, recipient?: string): string | null | undefined {
    const agents = this.targetAgents(roomId);
    if (recipient?.startsWith("default:")) {
      const lead = this.leadOf(roomId);
      const id = agents.find((agent) => agent.username === lead)?.id;
      return (!lead || id) && recipient === `default:${id ?? ""}` ? null : undefined;
    }
    return agents.find((agent) => agent.id === recipient)?.username;
  }

  /** 本机 Agent 改了名：各连接里选定它做对话对象的，换成新名字（不然下次就悄悄变成没选） */
  agentRenamed(previous: string, name: string): void {
    const key = previous.toLocaleLowerCase();
    for (const connection of this.deps.store.listConnections()) {
      for (const entry of this.deps.store.kvKeys(connection.id, "target:")) {
        const value = this.deps.store.kvGet(connection.id, entry);
        if (value?.toLocaleLowerCase() === key) this.deps.store.kvSet(connection.id, entry, name);
      }
    }
  }

  private setTarget(connection: StoredConnection, agent: string | undefined): void {
    if (connection.channel === "feishu") {
      const agents = this.targetAgents(connection.roomId);
      const selected = agents.find((item) => item.username === agent);
      if (agent && !selected) return;
      if (this.targetChoice(connection, connection.roomId, agents) !== (agent ?? null))
        this.sessionChanges.set(connection.id, this.sessionVersion(connection.id) + 1);
      const key = `targetId:${connection.roomId}`;
      if (selected) this.deps.store.kvSet(connection.id, key, selected.id);
      else this.deps.store.kvDelete(connection.id, key);
    }
    if (!agent) {
      this.deps.store.kvDelete(connection.id, `target:${connection.roomId}`);
    } else {
      this.deps.store.kvSet(connection.id, `target:${connection.roomId}`, agent);
      // 选了这个房间的对象就是要和它说话：智能分配粘在别的房间时，没写去处的消息接下来也先进这里（和 switchRoom 一样）
      this.rememberRoom(connection, connection.roomId);
    }
    this.refreshBotMenu(connection.id);
  }

  private isRouteCard(connection: StoredConnection, card: SentDelivery): boolean {
    return (
      connection.channel === "feishu" &&
      this.isPrivateChat(connection, card.chatId) &&
      /^(?:task:|ui:(?:pick|route-pick|route|reroute):)/.test(card.eventKey)
    );
  }

  /** 这些卡片都回指同一条私聊输入。改投后只认新入库的消息，不再用旧进度卡的任务 ID。
   * null 表示去处尚未确定或已失效，undefined 表示不是这类卡片。 */
  private routeCardMessage(
    connection: StoredConnection,
    card?: SentDelivery,
    source?: ReturnType<ImStore["externalRoute"]>,
  ): ChatMessage | null | undefined {
    // 文字投递回执与进度卡一样回指原输入。切房等操作的回执只有会话，没有原输入。
    let id: string | undefined;
    if (card && this.isRouteCard(connection, card)) {
      if (!card.replyToExternalId || card.rich?.resolved?.ok === false) return null;
      id = this.deps.store.messageForExternal(connection.id, card.replyToExternalId);
    } else {
      if (source?.inputId) id = this.deps.store.messageForExternal(connection.id, source.inputId);
      else if (source?.messageId) id = source.messageId;
      else return undefined;
    }
    const message = id && this.deps.getMessage(id);
    return message && !message.deletedAt ? message : null;
  }

  /** 飞书可以把回执或后续回复作为父消息，同时保留第一条输入作为话题根。
   * 只接受实际引用链上的普通文字，不能因为两个 ID 恰好在同一会话就把它们接起来。 */
  private sameNoteChain(connection: StoredConnection, input: ChatMessage, rootId: string): boolean {
    const store = this.deps.store;
    const externalId = store.externalRoute(connection.id, rootId)?.inputId ?? rootId;
    const root = store.messageForExternal(connection.id, externalId);
    if (!root) return false;
    let note: ChatMessage | undefined = input;
    while (
      note &&
      note.senderId === input.senderId &&
      note.roomId === input.roomId &&
      note.sessionId === input.sessionId &&
      !note.deletedAt &&
      !note.kind &&
      !note.replyToMessageId &&
      !note.attachments?.length &&
      !note.mentions.length &&
      (note === input || !this.deps.invocationsFor(note.id).length)
    ) {
      if (note.id === root) return true;
      if (!note.quote || note.quote.seq >= note.seq) return false;
      note = this.deps.getMessage(note.quote.messageId);
    }
    return false;
  }

  /** 回复的是哪张卡片：Agent 的回复 / 提到你 → 它；进度卡片 → 这次派到的 Agent；提醒卡片 → 那个 Agent */
  private agentsOfCard(connection: StoredConnection, externalId: string): string[] {
    const agents = this.agentNames(connection.roomId);
    const messageId = this.deps.store.messageForExternal(connection.id, externalId);
    const message = messageId ? this.deps.getMessage(messageId) : undefined;
    if (message?.senderType === "agent" && message.kind !== "question") {
      return agents.includes(message.senderName) ? [message.senderName] : [];
    }
    const delivery = this.deps.store.deliveryByExternal(connection.id, externalId);
    if (delivery?.eventKey.startsWith("task:")) {
      const names = this.deps
        .invocationsFor(delivery.eventKey.slice("task:".length))
        .map((invocation) => invocation.agentName);
      return [...new Set(names)].filter((name) => agents.includes(name));
    }
    if (delivery?.check?.kind === "invocation") {
      const invocation = this.deps.getInvocation(delivery.check.id);
      return invocation && agents.includes(invocation.agentName) ? [invocation.agentName] : [];
    }
    return [];
  }

  /**
   * 决定这条消息发给谁，返回改写后的正文；简写对上多个 Agent 时先发一张选择卡片，等待选择。
   * routed=消息里的 @ 是这里补上的（不再按「最近的提问」猜它是在作答）。
   */
  private route(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    group = false,
    sessionId?: string,
    pickedTarget?: string | null,
    clientMessageId?: string,
  ): { content: string; routed: boolean } | typeof WAITING_FOR_AGENT | undefined {
    const hasMention = sessionId ? parseMentions(text).length > 0 : /@[\p{L}\p{N}_.-]/u.test(text);
    const agents = this.agentNames(connection.roomId);
    const alias = resolveAliases(text, agents, Boolean(sessionId));
    // 行首引用、代码块前面加人名不能改变 Markdown 语义，否则示例里的 @ 也会派活。
    const addressed = (names: string[]) => ({
      content:
        names.map((name) => `@${name}`).join(" ") +
        (sessionId && /^(?:>|```|~~~)/.test(text) ? "\n" : " ") +
        text,
      routed: true,
    });
    if (message.replyToExternalId && (sessionId || !hasMention)) {
      // 回复的那条看不出发给谁（话题里别人的消息）：看话题 / 回复链最开始那条
      const fromCard = (id: string) => {
        if (sessionId) {
          // 关联比短期投递记录保留得久，旧合并卡也不能任选一位发言人。
          const refs = this.cardReferences(connection, id);
          const source = this.sessionOfCard(connection, id, refs);
          if (source === "ambiguous") {
            this.reply(
              connection,
              message.chatId,
              this.t(connection, "im.session.quote"),
              message.externalId,
            );
            return undefined;
          }
          if (new Set(refs.messages.map((item) => item.senderId)).size > 1) {
            const names = parseMentions(alias.kind === "resolved" ? alias.content : text);
            if (
              alias.kind === "ambiguous" ||
              this.targetAgents(connection.roomId).some((agent) =>
                names.some(
                  (name) => agent.username.toLocaleLowerCase() === name.toLocaleLowerCase(),
                ),
              )
            )
              return [];
            this.reply(
              connection,
              message.chatId,
              this.t(connection, "im.session.digest"),
              message.externalId,
            );
            return undefined;
          }
          if (!source || source.roomId !== connection.roomId || source.sessionId !== sessionId)
            return [];
          // 直接写出人名时按简写解析，不再从旧进度卡的任务 ID 补上另一位 Agent。
          if (hasMention || alias.kind !== "none") {
            const names = parseMentions(alias.kind === "resolved" ? alias.content : text);
            if (
              alias.kind === "ambiguous" ||
              mentionsEveryone(names) ||
              this.deps
                .participants(connection.roomId)
                .some(
                  (member) =>
                    (member.type !== "human" || member.username !== connection.ownerName) &&
                    !member.roomBlocked &&
                    !member.hidden &&
                    !member.access?.ended &&
                    names.some(
                      (name) => name.toLocaleLowerCase() === member.username.toLocaleLowerCase(),
                    ),
                )
            )
              return [];
            // 未匹配到成员的 @ 会让房间主 Agent 接管，不能用它绕过引用的收件人校验。
            this.reply(
              connection,
              message.chatId,
              this.t(connection, "im.session.invalidRecipient"),
              message.externalId,
            );
            return undefined;
          }
          // 同一人连发多段、任务失败提醒都按原成员 ID 核对，不能把已移出成员的追问交给主 Agent。
          const input = refs.routed ?? refs.messages.find((item) => !item.deletedAt);
          const sender =
            input?.senderType === "agent"
              ? { agentId: input.senderId, agentName: input.senderName }
              : refs.notice;
          if (sender) {
            if (this.canTarget(source.roomId, sender.agentName, sender.agentId))
              return input?.kind === "question" ? [] : [sender.agentName];
            this.reply(
              connection,
              message.chatId,
              this.t(connection, "im.session.quote"),
              message.externalId,
            );
            return undefined;
          }
          if (input?.senderType === "human") {
            const tasks = this.deps.invocationsFor(input.id);
            if (!tasks.length) {
              // 没有收件人的普通文字仍可原地记一条回复。不能借话题根、后来选的人或主 Agent 派活。
              if (
                !message.files?.length &&
                !input.attachments?.length &&
                !refs.delivery &&
                !pickedTarget &&
                !this.targetOf(connection) &&
                !this.leadOf(connection.roomId) &&
                (!message.rootExternalId ||
                  message.rootExternalId === id ||
                  this.sameNoteChain(connection, input, message.rootExternalId))
              )
                return [];
              this.reply(
                connection,
                message.chatId,
                this.t(connection, "im.session.noRecipient"),
                message.externalId,
              );
              return undefined;
            }
            if (tasks.some((task) => !this.canTarget(input.roomId, task.agentName, task.agentId))) {
              this.reply(
                connection,
                message.chatId,
                this.t(connection, "im.session.quote"),
                message.externalId,
              );
              return undefined;
            }
            return [...new Set(tasks.map((task) => task.agentName))];
          }
          return [];
        }
        return hasMention ? [] : this.agentsOfCard(connection, id);
      };
      let names = fromCard(message.replyToExternalId);
      if (!names) return undefined;
      if (
        !hasMention &&
        (!sessionId || alias.kind === "none") &&
        !names.length &&
        message.rootExternalId &&
        message.rootExternalId !== message.replyToExternalId
      ) {
        names = fromCard(message.rootExternalId);
        if (!names) return undefined;
      }
      if (names.length) return addressed(names);
    }
    if (alias.kind === "resolved") return { content: alias.content, routed: true };
    if (alias.kind === "ambiguous") {
      // 群里的选择卡片只有房主能点：直接说清有哪几个，让发消息的人用全名再发
      if (group) {
        this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.to.ambiguous", {
            names: alias.candidates.join(this.t(connection, "im.sep.list")),
          }),
          message.externalId,
        );
        return undefined;
      }
      this.askWhichAgent(
        connection,
        message,
        text,
        alias.token,
        alias.candidates,
        sessionId,
        clientMessageId,
      );
      return WAITING_FOR_AGENT;
    }
    // 「当前对话对象」是房主私聊里的设置，群里不用（没 @ 谁的交给房间的主 Agent）
    if (hasMention || group) return { content: text, routed: false };
    const target = pickedTarget !== undefined ? pickedTarget : this.targetChoice(connection);
    if (target === undefined) {
      this.reply(connection, message.chatId, this.t(connection, "im.to.stale"), message.externalId);
      return undefined;
    }
    return target ? addressed([target]) : { content: text, routed: false };
  }

  /** 简写对上多个 Agent：记下原消息，让人点一个（或回编号） */
  private askWhichAgent(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    token: string,
    candidates: string[],
    sessionId?: string,
    clientMessageId?: string,
  ): void {
    // 同一条输入多次改投时会重复选人。每轮独立消费，旧按钮不能确认后一次选择。
    const id = randomUUID();
    this.deps.store.kvSet(
      connection.id,
      `pending:${id}`,
      JSON.stringify({
        text,
        token,
        ...(sessionId
          ? {
              sessionId,
              mentions: this.mentionStamp(connection.roomId, text),
              quote: this.quoteStamp(connection, message),
              candidates: this.targetAgents(connection.roomId)
                .filter((agent) => candidates.includes(agent.username))
                .map(({ id, username }) => ({ id, username })),
              ...(clientMessageId ? { clientMessageId } : {}),
              ...(message.files?.length ? { files: message.files } : {}),
              ...(message.replyToExternalId
                ? { replyToExternalId: message.replyToExternalId }
                : {}),
              ...(message.rootExternalId ? { rootExternalId: message.rootExternalId } : {}),
              threadId: message.threadId,
              // 挂起时先筛一次，选人完成后再由 composeInbound 核对是否已撤回、改投。
              context: this.sessionContext(connection, message, (externalId) => {
                const key = this.deps.store.inboundId(connection.id, externalId) ?? externalId;
                const found = this.roomMessageOf(connection, key, connection.roomId, []);
                return (found?.sessionId ?? "main") === sessionId ? found : undefined;
              }),
            }
          : {}),
        externalId: message.externalId,
        chatId: message.chatId,
        chatType: message.chatType,
        senderId: message.senderId,
        roomId: connection.roomId,
      }),
    );
    const prompt = this.t(connection, "im.pick.prompt", { token, count: candidates.length });
    if (this.cardsEnabled(connection)) {
      this.enqueueCard(connection, message.chatId, `pick:${id}`, message.externalId, {
        title: prompt,
        subtitle: this.destination(connection, connection.roomId, sessionId),
        tone: "question",
        tag: this.t(connection, "im.pick.tag"),
        body: `> ${plain(oneLine(text, 120))}`,
        picker: true,
        actions: candidates.map((agent, index) => ({
          label: agent,
          value: { do: "pick", agent, id },
          style: index === 0 ? "primary" : "default",
        })),
        note: this.t(connection, "im.pick.note"),
        summary: prompt,
      });
      return;
    }
    this.saveTextMenu(connection, {
      kind: "pick",
      items: candidates,
      id,
      inputId: message.externalId,
    });
    this.reply(
      connection,
      message.chatId,
      [
        prompt,
        ...candidates.map((agent, index) => `${index + 1}. ${agent}`),
        this.t(connection, "im.pick.textHint"),
      ].join("\n"),
      message.externalId,
    );
  }

  /** 点击按钮和回复编号都要结算前一步的卡片，包括文件尚在处理、选人失败的情况。 */
  private finishAgentPick(
    connection: StoredConnection,
    owner: Participant,
    id: string,
    agent: string,
    action?: ImAction,
    menuInputId?: string,
  ): ImActionResult {
    const delivery = action && this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (action && !delivery?.eventKey.startsWith(`ui:pick:${id}:`))
      return { toast: { type: "error", text: this.t(connection, "im.botMenu.stale") } };
    if (delivery?.rich && !delivery.rich.picker)
      return {
        toast: { type: "info", text: delivery.rich.resolved?.text ?? delivery.rich.summary },
      };
    // 先取回旧卡，不能覆盖这一次派活新生成的进度卡。
    const inputId = delivery?.replyToExternalId ?? menuInputId;
    const related = inputId
      ? this.deps.store
          .cardsForInput(connection.id, inputId)
          .filter((card) => card.id !== delivery?.id && this.isRouteCard(connection, card))
      : [];
    const moved = related.some((card) => card.eventKey.startsWith("ui:reroute:"));
    const result = this.sendPending(connection, owner, id, agent);
    if (!result.ok) {
      if (result.duplicate)
        return { toast: { type: "info", text: delivery?.rich?.resolved?.text ?? result.reason } };
      if (inputId && related.length) {
        const failed = this.resolveRouteCards(connection, action, inputId, undefined, "", {
          related,
          moved,
        });
        return { ...failed, toast: { type: "info", text: result.reason } };
      }
      if (delivery) return this.rejectPicker(connection, delivery, result.reason);
      return { toast: { type: "error", text: result.reason } };
    }
    return this.resolveRouteCards(
      connection,
      action,
      result.inputId,
      result.result,
      (posted) => {
        // 选中的成员可能已离线并由主 Agent 接手。等附件也入库后按实际派发写回所有选择卡。
        const tasks = this.deps.invocationsFor(posted.id);
        if (!tasks.length)
          return this.t(connection, "im.route.sentTo", {
            room: this.destination(connection, posted.roomId, posted.sessionId),
          });
        return this.t(connection, "im.pick.sentTo", {
          name: tasks.map((task) => task.agentName).join(this.t(connection, "im.sep.list")),
        });
      },
      { toast: this.t(connection, "im.pick.sent"), related, moved },
    );
  }

  /** 把挂起的那条消息按选中的 Agent 发出 */
  private sendPending(
    connection: StoredConnection,
    owner: Participant,
    id: string,
    agent: string,
  ):
    | { ok: true; inputId: string; result: InboundResult }
    | { ok: false; duplicate?: boolean; reason: string } {
    const raw = this.deps.store.kvGet(connection.id, `pending:${id}`);
    if (!raw) return { ok: false, duplicate: true, reason: this.t(connection, "im.pick.handled") };
    const pending = JSON.parse(raw) as {
      text: string;
      token: string;
      externalId: string;
      chatId: string;
      chatType: "p2p" | "group";
      senderId: string;
      sessionId?: string;
      mentions?: string;
      quote?: string | null;
      candidates?: Array<{ id: string; username: string }>;
      clientMessageId?: string;
      files?: ImInbound["files"];
      replyToExternalId?: string;
      rootExternalId?: string;
      threadId?: string;
      context?: ImInbound["context"];
      /** 挂起时要发去的房间（回复了其他房间的卡片时不是当前房间） */
      roomId?: string;
    };
    // 选人失败也会结束这次操作。恢复会话后重放旧按钮不能把先前的附件重新发出。
    if (pending.sessionId) this.deps.store.kvDelete(connection.id, `pending:${id}`);
    if (pending.roomId && pending.roomId !== connection.roomId) {
      const scoped = { ...connection, roomId: pending.roomId };
      const member = this.ownerOf(scoped);
      if (!member) return { ok: false, reason: this.t(connection, "im.botMenu.stale") };
      owner = member;
      connection = scoped;
    }
    const sessionId = pending.sessionId;
    if (
      !this.liveRoom(connection.roomId) ||
      (sessionId && !this.validSession({ roomId: connection.roomId, sessionId }))
    )
      return { ok: false, reason: this.t(connection, "im.session.missing") };
    if (sessionId && this.quoteExpired(connection, pending, pending.quote))
      return { ok: false, reason: this.t(connection, "im.session.quote") };
    if (sessionId && pending.mentions !== this.mentionStamp(connection.roomId, pending.text))
      return { ok: false, reason: this.t(connection, "im.session.changed") };
    const candidate = pending.candidates?.find((item) => item.username === agent);
    if ((sessionId && !candidate) || !this.canTarget(connection.roomId, agent, candidate?.id)) {
      return { ok: false, reason: this.t(connection, "im.pick.notInRoom", { name: agent }) };
    }
    const inbound: ImInbound = {
      externalId: pending.externalId,
      chatId: pending.chatId,
      chatType: pending.chatType,
      senderId: pending.senderId,
      text: pending.text,
      ...(pending.threadId ? { threadId: pending.threadId } : {}),
      ...(pending.context ? { context: pending.context } : {}),
      ...(pending.replyToExternalId ? { replyToExternalId: pending.replyToExternalId } : {}),
      ...(pending.rootExternalId ? { rootExternalId: pending.rootExternalId } : {}),
    };
    const content = applyChoice(pending.text, pending.token, agent, Boolean(sessionId));
    const inputId = pending.externalId;
    // 与原消息直接发进房间时同一个幂等键：重复点击只发一次。
    const clientMessageId =
      pending.clientMessageId ?? `im-${digest(`${connection.id}:${inputId}`)}`;
    if (pending.files?.length && sessionId) {
      return {
        ok: true,
        inputId,
        result: this.inboundWithFiles(
          connection,
          owner,
          inbound,
          content,
          pending.files,
          clientMessageId,
          sessionId,
        ),
      };
    }
    let posted: ChatMessage;
    try {
      posted = this.postAsImBridge(connection, () =>
        this.deps.post(owner, {
          ...this.composeInbound(connection, inbound, content, sessionId),
          ...(sessionId && sessionId !== "main" ? { sessionId } : {}),
          clientMessageId,
          via: { channel: connection.channel },
        }),
      );
    } catch (error) {
      return { ok: false, reason: describe(error, this.localeOf(connection)) };
    }
    if (!sessionId) this.deps.store.kvDelete(connection.id, `pending:${id}`);
    this.afterInbound(connection, inbound, posted);
    return { ok: true, inputId, result: posted };
  }

  /* ---------- 飞书私聊：每个房间独立选择会话 ---------- */

  private sessions(connection: StoredConnection) {
    return [
      { id: "main", title: this.t(connection, "im.session.main") },
      ...(this.deps.listSessions?.(connection.roomId) ?? []).filter((item) => !item.archived),
    ];
  }

  private hasSessions(connection: StoredConnection, roomId = connection.roomId): boolean {
    return (
      connection.channel === "feishu" &&
      Boolean(
        this.deps.store.kvGet(connection.id, `session:${roomId}`) || this.deps.hasSession?.(roomId),
      )
    );
  }

  /** 失效的 ID 保留到人重选为止。缺失才是默认主对话。 */
  private selectedSession(connection: StoredConnection, roomId = connection.roomId): string {
    return this.deps.store.kvGet(connection.id, `session:${roomId}`) ?? "main";
  }

  private validSession({ roomId, sessionId }: SessionRef): boolean {
    return sessionId === "main" || this.deps.getSession?.(roomId, sessionId)?.archived === false;
  }

  private destination(connection: StoredConnection, roomId: string, sessionId = "main"): string {
    const room = this.roomName(roomId);
    if (
      connection.channel !== "feishu" ||
      (sessionId === "main" && !this.hasSessions(connection, roomId))
    )
      return room;
    const title =
      sessionId === "main"
        ? this.t(connection, "im.session.main")
        : this.deps.getSession?.(roomId, sessionId)?.title;
    if (!title) return `${room} › ${this.t(connection, "im.session.missing")}`;
    const item = { id: sessionId, title };
    const duplicate =
      sessionId !== "main" &&
      (title === this.t(connection, "im.session.main") || !!this.deps.hasSession?.(roomId, item));
    return `${room} › ${sessionTitle(item, duplicate)}`;
  }

  private currentSessionText(connection: StoredConnection): string {
    const sessionId = this.selectedSession(connection);
    if (!this.validSession({ roomId: connection.roomId, sessionId }))
      return this.t(connection, "im.session.missing");
    return this.t(connection, "im.session.current", {
      room: this.destination(connection, connection.roomId, sessionId),
    });
  }

  private sessionPicker(connection: StoredConnection, page = 0) {
    return sessionPage(
      this.sessions(connection),
      this.selectedSession(connection),
      page,
      this.localeOf(connection),
      connection.roomId,
      this.roomName(connection.roomId),
    );
  }

  private showSessions(connection: StoredConnection, message: ImInbound, page = 0): void {
    if (!this.liveRoom(connection.roomId) || !this.ownerOf(connection))
      return this.handleCommand(connection, message, "/room");
    const picker = this.sessionPicker(connection, page);
    if (this.cardsEnabled(connection))
      return this.enqueueCard(
        connection,
        message.chatId,
        "sessions",
        message.externalId,
        picker.rich,
      );
    this.saveTextMenu(connection, { kind: "session", items: picker.ids });
    this.reply(connection, message.chatId, picker.text, message.externalId);
  }

  /** 会话按钮只作用在打开卡片的房间。跨房间的来源卡片另走 switchRoom。 */
  private selectSession(
    connection: StoredConnection,
    roomId: string,
    id?: string,
    title?: string,
  ): { error?: string } {
    if (connection.channel !== "feishu" || roomId !== connection.roomId || !this.liveRoom(roomId))
      return { error: this.t(connection, "im.botMenu.stale") };
    const owner = this.ownerOf(connection);
    if (!owner) return { error: this.t(connection, "im.botMenu.stale") };
    if (id === undefined) {
      if (!this.deps.createSession || !title?.trim())
        return { error: this.t(connection, "im.session.placeholder") };
      try {
        id = this.deps.createSession(owner, title);
      } catch (error) {
        return { error: describe(error, this.localeOf(connection)) };
      }
    }
    if (!this.validSession({ roomId, sessionId: id }))
      return { error: this.t(connection, "im.session.missing") };
    this.rememberSession(connection, roomId, id);
    return {};
  }

  private readonly sessionChanges = new Map<string, number>();

  private sessionVersion(id: string): number {
    return this.sessionChanges.get(id) ?? 0;
  }

  private rememberSession(connection: StoredConnection, roomId: string, id: string): void {
    this.deps.store.kvSet(connection.id, `session:${roomId}`, id);
    this.deps.store.kvDelete(connection.id, `sessionAuto:${roomId}`);
    this.sessionChanges.set(connection.id, this.sessionVersion(connection.id) + 1);
    this.deps.store.kvDelete(connection.id, "menu");
    this.rememberRoom(connection, roomId);
    this.refreshBotMenu(connection.id);
  }

  private sessionFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const error = (text: string) => ({ toast: { type: "error" as const, text } });
    const stale = () => error(this.t(connection, "im.botMenu.stale"));
    if (
      connection.channel !== "feishu" ||
      !delivery ||
      !this.isPrivateChat(connection, delivery.chatId) ||
      !this.liveRoom(connection.roomId) ||
      !this.ownerOf(connection)
    )
      return stale();
    const op = action.value.do;
    if (op === "sessions" && !action.value.room) {
      this.enqueueCard(
        connection,
        delivery.chatId,
        "sessions",
        undefined,
        this.sessionPicker(connection).rich,
      );
      return { toast: { type: "info", text: this.t(connection, "im.session.title") } };
    }
    const room = delivery.rich?.sessionForm?.roomId;
    if (!room || room !== connection.roomId) return stale();
    if (op === "sessions") {
      if (action.value.room !== room) return stale();
      return { rich: this.sessionPicker(connection, Number(action.value.page)).rich };
    }
    const create = op === "session_create";
    if (!create && (action.value.room !== room || !action.value.session)) return stale();
    const title = action.form?.[SESSION_TITLE_FIELD];
    const result = this.selectSession(
      connection,
      room,
      create ? undefined : action.value.session,
      typeof title === "string" ? title : "",
    );
    if (result.error) return error(result.error);
    const text = this.currentSessionText(connection);
    // 新建成功原地收起表单。重复提交到同一张卡不会再创建。
    const rich = create ? this.agentPicker(connection, text) : this.sessionPicker(connection).rich;
    this.deps.store.setRich(delivery.id, rich);
    return { toast: { type: "success", text }, rich };
  }

  /* ---------- 选择卡片：对话对象、房间 ---------- */

  private agentPicker(
    connection: StoredConnection,
    title = this.t(connection, "im.agents.title"),
  ): ImRich {
    const agents = this.targetAgents(connection.roomId);
    const current = this.targetOf(connection, connection.roomId, agents);
    const currentName = current ?? this.t(connection, "im.nobody");
    // Agent 多了：当前对象和忙着、在线的放按钮，其余收进下拉框；「不指定」一直是按钮
    const rank = (agent: Participant) =>
      agent.username === current
        ? 0
        : agent.status === "busy"
          ? 1
          : agent.status === "offline"
            ? 3
            : 2;
    const { shown, rest } = splitPicker(
      agents,
      [...agents].sort((a, b) => rank(a) - rank(b)),
      PICKER_INLINE - 1,
    );
    // 空闲的只写名字；忙碌、离线才标出来，一排小按钮不至于每个都拖一条尾巴
    const action = (agent: Participant) => ({
      label:
        agent.status === "online"
          ? agent.username
          : `${agent.username} · ${this.t(connection, `im.status.${agent.status}`)}`,
      value: { do: "target", room: connection.roomId, agent: agent.username, agentId: agent.id },
      style: agent.username === current ? ("primary" as const) : ("default" as const),
    });
    const note = [
      this.t(connection, "im.agents.note"),
      ...(rest.length > FEISHU_SELECT_MAX_OPTIONS
        ? [
            this.t(connection, "im.agents.overflow", {
              count: rest.length - FEISHU_SELECT_MAX_OPTIONS,
            }),
          ]
        : []),
    ].join("\n");
    return {
      title,
      subtitle: this.roomName(connection.roomId),
      tone: "reply",
      tag: this.t(connection, "im.agents.current", { name: currentName }),
      ...(agents.length ? {} : { body: this.t(connection, "im.who.none") }),
      picker: true,
      actions: [
        ...shown.map(action),
        {
          label: this.t(connection, "im.agents.nobody"),
          value: { do: "target", room: connection.roomId, agent: "" },
          style: current ? ("default" as const) : ("primary" as const),
        },
      ],
      ...(rest.length
        ? {
            more: {
              placeholder: this.t(connection, "im.agents.more", { count: rest.length }),
              actions: rest.map(action),
            },
          }
        : {}),
      note,
      summary: this.t(connection, "im.agents.summary", { title, name: currentName }),
    };
  }

  private memberRooms(connection: StoredConnection) {
    return this.deps.listRoomNames().flatMap((room) => {
      const owner = this.ownerOf(connection, room.id);
      return owner ? [{ ...room, ownerId: owner.id }] : [];
    });
  }

  private roomPicker(connection: StoredConnection): ImRich {
    const rooms = this.memberRooms(connection).map((room) => ({
      ...room,
      online: this.deps
        .participants(room.id)
        .filter((participant) => participant.status !== "offline").length,
      tasks: this.deps.roomTasks(room.id),
    }));
    // 房间多了：当前房间、最近切过的、有任务等你或在跑的放按钮，其余收进下拉框
    const recent = this.recentRooms(connection);
    const rank = (room: (typeof rooms)[number]) => {
      if (room.id === connection.roomId) return 0;
      const index = recent.indexOf(room.id);
      if (index >= 0) return 1 + index / 100;
      if (room.tasks.waiting) return 2;
      if (room.tasks.running) return 3;
      return 4;
    };
    const { shown, rest } = splitPicker(
      rooms,
      [...rooms].sort((a, b) => rank(a) - rank(b)),
      PICKER_INLINE,
    );
    // 只写有区别的：等你回答、进行中的任务数，没人在线时写一句；人人都在线的人数不写
    const action = (room: (typeof rooms)[number]) => {
      const extra = [
        ...(room.tasks.waiting
          ? [this.t(connection, "im.rooms.waiting", { count: room.tasks.waiting })]
          : []),
        ...(room.tasks.running
          ? [this.t(connection, "im.rooms.running", { count: room.tasks.running })]
          : []),
        ...(room.online ? [] : [this.t(connection, "im.rooms.nobody")]),
      ];
      return {
        label: [`${room.id === connection.roomId ? "● " : ""}${room.name}`, ...extra].join(" · "),
        value: { do: "room", room: room.id },
        style: room.id === connection.roomId ? ("primary" as const) : ("default" as const),
      };
    };
    const note = [
      this.t(connection, "im.rooms.note"),
      ...(rest.length > FEISHU_SELECT_MAX_OPTIONS
        ? [
            this.t(connection, "im.rooms.overflow", {
              count: rest.length - FEISHU_SELECT_MAX_OPTIONS,
            }),
          ]
        : []),
    ].join("\n");
    return {
      title: this.t(connection, "im.rooms.title"),
      subtitle: this.t(connection, "im.rooms.current", { room: this.roomName(connection.roomId) }),
      tone: "reply",
      tag: this.t(connection, "im.rooms.count", { count: rooms.length }),
      picker: true,
      actions: shown.map(action),
      ...(rest.length
        ? {
            more: {
              placeholder: this.t(connection, "im.rooms.more", { count: rest.length }),
              actions: rest.map(action),
            },
          }
        : {}),
      note,
      summary: this.t(connection, "im.rooms.summary", { room: this.roomName(connection.roomId) }),
    };
  }

  /** 最近切过的房间，新的在前（房间卡片把它们排在按钮里） */
  private recentRooms(connection: StoredConnection): string[] {
    try {
      const parsed = JSON.parse(this.deps.store.kvGet(connection.id, RECENT_ROOMS_KEY) ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  /** 切换房间；返回失败原因 */
  private switchRoom(connection: StoredConnection, roomId: string): string | undefined {
    const room = this.deps.getRoom(roomId);
    if (!room || room.archivedAt) return this.t(connection, "im.room.notFound", { room: roomId });
    if (!this.ownerOf(connection, room.id)) {
      return this.t(connection, "im.room.notMember", { room: room.name });
    }
    const previous = connection.roomId;
    // 切过去就是要和它说话：没写去处的消息接下来先进这里
    this.rememberRoom(connection, room.id);
    if (previous === room.id) return undefined;
    if (connection.channel === "feishu")
      this.sessionChanges.set(connection.id, this.sessionVersion(connection.id) + 1);
    this.deps.store.kvSet(
      connection.id,
      RECENT_ROOMS_KEY,
      JSON.stringify(
        [...new Set([room.id, previous, ...this.recentRooms(connection)])].slice(
          0,
          RECENT_ROOMS_MAX,
        ),
      ),
    );
    this.deps.store.update(connection.id, { roomId: room.id });
    this.refreshBotMenu(connection.id);
    this.deps.onConnectionsChanged(previous);
    this.deps.onConnectionsChanged(room.id);
    return undefined;
  }

  /** roomId：卡片属于哪个房间（引用回复它时进那个房间）；控制面板这类不属于哪个房间的不填 */
  private enqueueCard(
    connection: StoredConnection,
    chatId: string,
    key: string,
    replyTo: string | undefined,
    rich: ImRich,
    roomId?: string,
  ): void {
    this.deps.store.enqueue({
      connectionId: connection.id,
      eventKey: `ui:${key}:${randomUUID()}`,
      chatId,
      ...(replyTo && connection.channel === "feishu" && !replyTo.startsWith("menu:")
        ? { replyToExternalId: replyTo }
        : {}),
      text: rich.summary,
      rich,
      ...(roomId ? { roomId } : {}),
    });
    this.schedulePump();
  }

  /* ---------- 文字菜单：没开卡片按钮的连接回编号 ---------- */

  private saveTextMenu(
    connection: StoredConnection,
    menu: {
      kind: "room" | "target" | "pick" | "session";
      items: string[];
      agentIds?: string[];
      inputId?: string;
      id?: string;
    },
  ): void {
    this.deps.store.kvSet(
      connection.id,
      "menu",
      JSON.stringify({ ...menu, roomId: connection.roomId, at: this.now() }),
    );
  }

  private pickFromTextMenu(
    connection: StoredConnection,
    owner: Participant,
    message: ImInbound,
    index: number,
  ): boolean {
    const raw = this.deps.store.kvGet(connection.id, "menu");
    if (!raw) return false;
    const menu = JSON.parse(raw) as {
      kind: "room" | "target" | "pick" | "session";
      roomId?: string;
      items: string[];
      agentIds?: string[];
      inputId?: string;
      id?: string;
      at: number;
    };
    if (this.now() - menu.at > TEXT_MENU_TTL_MS) return false;
    const item = index === 0 && menu.kind === "target" ? "" : menu.items[index - 1];
    if (item === undefined) return false;
    this.deps.store.kvDelete(connection.id, "menu");
    const say = (text: string) => this.reply(connection, message.chatId, text, message.externalId);
    if (menu.kind === "session") {
      const result = this.selectSession(connection, menu.roomId ?? "", item);
      this.replySwitched(connection, message, result.error, true);
    } else if (menu.kind === "room") {
      const failure = this.switchRoom(connection, item);
      this.replySwitched(connection, message, failure);
    } else if (menu.kind === "target") {
      const agentId = menu.agentIds?.[index - 1];
      if (
        (menu.roomId && menu.roomId !== connection.roomId) ||
        !this.liveRoom(connection.roomId) ||
        (item && connection.channel === "feishu" && !agentId) ||
        (item && !this.canTarget(connection.roomId, item, agentId))
      ) {
        say(this.t(connection, "im.botMenu.stale"));
        return true;
      }
      this.setTarget(connection, item || undefined);
      say(
        item
          ? this.t(connection, "im.to.set", { name: item })
          : this.t(connection, "im.to.cleared"),
      );
    } else {
      const result = this.finishAgentPick(
        connection,
        owner,
        menu.id!,
        item,
        undefined,
        menu.inputId,
      );
      if (result.toast && (result.toast.type === "error" || result.rich?.resolved?.ok === false))
        say(result.toast.text);
    }
    return true;
  }

  private replySwitched(
    connection: StoredConnection,
    message: ImInbound,
    failure?: string,
    session = false,
  ): void {
    const current = this.deps.store.getConnection(connection.id) ?? connection;
    const bind = !failure && current.channel === "feishu" && message.chatType === "p2p";
    this.reply(
      current,
      message.chatId,
      failure ?? (session ? this.currentSessionText(current) : this.roomSwitchedText(current)),
      message.externalId,
      bind ? current.roomId : undefined,
      bind ? this.selectedSession(current) : undefined,
    );
  }

  private roomSwitchedText(connection: StoredConnection): string {
    const current = this.deps.store.getConnection(connection.id) ?? connection;
    const target = this.targetOf(current);
    if (this.hasSessions(current)) return this.currentSessionText(current);
    return `${this.t(current, "im.room.switched", { room: this.roomName(current.roomId) })}${
      target
        ? this.t(current, "im.room.switchedTarget", { name: target })
        : this.t(current, "im.room.switchedNoTarget")
    }`;
  }

  /** 发给房主本人的会话：私聊推送（user: 目标），或入站时记下的私聊 */
  private isPrivateChat(connection: StoredConnection, chatId: string): boolean {
    return (
      chatId.startsWith(USER_TARGET) ||
      this.deps.store.kvGet(connection.id, `chatType:${chatId}`) === "p2p"
    );
  }

  /**
   * 本地没记下这个会话是私聊还是群（比如重新扫码前的老会话、只点过卡片没打过字）：
   * 问一下平台再记下。拿不到就照旧按群处理，宁可少几个按钮也不把房主的票据发进群
   */
  private async learnChatType(
    connection: StoredConnection,
    transport: ImTransport,
    chatId: string,
  ): Promise<void> {
    if (!transport.chatType || chatId.startsWith(USER_TARGET)) return;
    if (this.deps.store.kvGet(connection.id, `chatType:${chatId}`)) return;
    const type = await transport.chatType(chatId).catch(() => undefined);
    if (type) this.deps.store.kvSet(connection.id, `chatType:${chatId}`, type);
  }

  /** 发到群里的卡片去掉链接里的房主登录票：群里谁点都会以房主身份进入 */
  private forChat(connection: StoredConnection, chatId: string, card: ImRich): ImRich {
    // 卡片里固定的字（提交按钮、附件标题）按连接的语言画；发送者的头像填上这个连接传过的图片 key
    const rich: ImRich = {
      ...this.withAvatarKeys(connection, card),
      locale: this.localeOf(connection),
    };
    // 底部「直接打字会发给谁」只在房主私聊里有：按现在的对话对象重写
    if (this.isPrivateChat(connection, chatId))
      return this.withFooter(connection, this.withSession(connection, rich));
    // 群里谁都能点、谁都看得到：去掉登录票 / 设置链接、本机路径和只有房主能点的按钮
    return redactRichForGroup(rich);
  }

  /** 群聊复用同一份卡片，只有发到私聊时才写会话标题、网页定位与切换按钮。 */
  private withSession(connection: StoredConnection, rich: ImRich): ImRich {
    if (!rich.source || connection.channel !== "feishu") return rich;
    const { roomId, sessionId } = rich.source;
    if (sessionId === "main" && !this.hasSessions(connection, roomId)) return rich;
    const room = this.destination(connection, roomId, sessionId);
    const actions = rich.actions?.filter((item) => item.value.do !== "goto") ?? [];
    if (
      this.cardsEnabled(connection) &&
      !rich.resolved &&
      (rich.sender || rich.tone === "digest" || rich.steps || rich.otherRoom)
    ) {
      actions.push({
        label: this.t(connection, "im.session.goto"),
        value: { do: "goto", room: roomId, session: sessionId },
        style: "default",
      });
    }
    return {
      ...rich,
      room,
      ...(rich.sender
        ? { sender: { ...rich.sender, meta: [room, rich.subtitle].filter(Boolean).join(" · ") } }
        : {}),
      ...(rich.footerOf ? { footerOf: { ...rich.footerOf, sessionId } } : {}),
      ...(rich.link
        ? { link: { ...rich.link, url: this.sessionUrl(rich.link.url, roomId, sessionId) } }
        : {}),
      ...(actions.length ? { actions } : {}),
    };
  }

  private sessionUrl(url: string, roomId: string, sessionId: string): string {
    return url.endsWith(`#${roomId}`) ? `${url}?session=${encodeURIComponent(sessionId)}` : url;
  }

  /** 卡片按钮的网页地址：带登录票；发到群里时由 forChat 去掉 */
  private cardUrl(
    connection: StoredConnection,
    roomId: string,
    query?: Record<string, string>,
  ): string | undefined {
    return this.deps.loginUrl?.(connection.id, roomId, query) ?? this.deps.webUrl(roomId, query);
  }

  private currentCardUrl(connection: StoredConnection): string | undefined {
    const url = this.cardUrl(connection, connection.roomId);
    return url && this.hasSessions(connection)
      ? this.sessionUrl(url, connection.roomId, this.selectedSession(connection))
      : url;
  }

  /** 能发卡片（不要求按钮回调）：飞书都行，微信只能发文字 */
  private richCapable(connection: StoredConnection): boolean {
    return Boolean(this.deps.drivers[connection.channel]?.richTextLength);
  }

  /** Agent 回复卡片底部：「继续问它」是按钮；换对象、换房间、控制面板收进「…」 */
  private replyActions(
    connection: StoredConnection,
    agent: string,
    agentId: string,
    message: string,
  ): Pick<ImRich, "actions" | "menu"> {
    return {
      actions: [
        {
          label: this.t(connection, "im.button.follow"),
          value: { do: "follow", agent, agentId, message },
          style: "primary",
        },
      ],
      menu: [
        { label: this.t(connection, "im.button.switchAgent"), value: { do: "to" } },
        { label: this.t(connection, "im.button.switchRoom"), value: { do: "room" } },
        { label: this.t(connection, "im.button.menu"), value: { do: "menu" } },
      ],
    };
  }

  /** 控制面板：当前房间、对象、档位和忙闲一览，常用操作都在按钮上，不用记命令 */
  private menuCard(connection: StoredConnection): ImRich {
    const target = this.targetOf(connection);
    const agents = this.deps
      .participants(connection.roomId)
      .filter((participant) => participant.type === "agent");
    const busy = agents.filter((agent) => agent.status === "busy").length;
    const tasks = this.deps.roomTasks(connection.roomId);
    const url = this.currentCardUrl(connection);
    const buttons = this.cardsEnabled(connection);
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const other = this.localeOf(connection) === "en" ? "zh-CN" : "en";
    return {
      title: t("im.menu.title"),
      room: this.destination(connection, connection.roomId, this.selectedSession(connection)),
      tone: "reply",
      body: [
        target ? t("im.menu.target", { name: target }) : t("im.menu.noTarget"),
        t("im.menu.level", {
          level: levelText(
            this.localeOf(connection),
            connection.level ?? defaultImDeliveryLevel(connection.channel),
            connection.channel,
          ),
        }),
        t("im.menu.scope", {
          scope: t(this.scopeOf(connection) === "all" ? "im.scope.all" : "im.scope.current"),
        }),
        t("im.menu.autoRoute", {
          state: t(this.autoRouteOn(connection) ? "im.auto.stateOn" : "im.auto.stateOff"),
        }),
        t("im.menu.agents", {
          count: agents.length,
          state: busy ? t("im.menu.busy", { count: busy }) : t("im.menu.idle"),
        }) +
          (tasks.running || tasks.waiting
            ? t("im.menu.tasks", { count: tasks.running }) +
              (tasks.waiting ? t("im.menu.waiting", { count: tasks.waiting }) : "")
            : ""),
      ].join("\n"),
      ...(buttons
        ? {
            // 最常用的三个放按钮，其余设置收进「…」
            actions: [
              { label: t("im.button.pickAgent"), value: { do: "to" }, style: "primary" },
              { label: t("im.session.title"), value: { do: "sessions" }, style: "default" },
              { label: t("im.button.who"), value: { do: "who" }, style: "default" },
            ],
            menu: [
              { label: t("im.button.switchRoom"), value: { do: "room" } },
              { label: t("im.button.level"), value: { do: "level" } },
              { label: t("im.button.help"), value: { do: "help" } },
              this.scopeOf(connection) === "all"
                ? { label: t("im.button.scopeCurrent"), value: { do: "scope", scope: "current" } }
                : { label: t("im.button.scopeAll"), value: { do: "scope", scope: "all" } },
              this.autoRouteOn(connection)
                ? { label: t("im.button.autoOff"), value: { do: "auto_route", on: "0" } }
                : { label: t("im.button.autoOn"), value: { do: "auto_route", on: "1" } },
              { label: t("im.button.otherLanguage"), value: { do: "lang", locale: other } },
            ],
          }
        : { note: t("im.menu.commands") }),
      ...(url ? { link: { label: t("im.link.open"), url } } : {}),
      summary: t("im.menu.summary", { room: this.roomName(connection.roomId) }),
    };
  }

  /** 常用操作按钮（需要卡片回调） */
  private quickActions(connection: StoredConnection): Pick<ImRich, "actions" | "menu"> {
    if (!this.cardsEnabled(connection)) return {};
    const t = (key: ImTextKey) => this.t(connection, key);
    return {
      actions: [
        { label: t("im.button.pickAgent"), value: { do: "to" }, style: "primary" },
        { label: t("im.button.switchRoom"), value: { do: "room" }, style: "default" },
        { label: t("im.button.who"), value: { do: "who" }, style: "default" },
      ],
      menu: [
        { label: t("im.button.level"), value: { do: "level" } },
        { label: t("im.button.menu"), value: { do: "menu" } },
      ],
    };
  }

  private helpCard(connection: StoredConnection): ImRich {
    const target = this.targetOf(connection);
    const buttons = this.cardsEnabled(connection);
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    return {
      title: t("im.helpCard.title"),
      subtitle: t("im.helpCard.subtitle", {
        room: this.roomName(connection.roomId),
        name: target ?? t("im.helpCard.noTarget"),
      }),
      tone: "reply",
      tag: t(buttons ? "im.helpCard.tag.buttons" : "im.helpCard.tag.text"),
      sections: [
        {
          title: t("im.helpCard.send.title"),
          body: [
            t("im.helpCard.send.basic"),
            target
              ? t("im.helpCard.send.target", { name: target })
              : t("im.helpCard.send.noTarget"),
            t("im.helpCard.send.alias"),
            t("im.helpCard.send.reply"),
            t("im.helpCard.send.where"),
            ...(connection.channel === "feishu" ? [t("im.session.help")] : []),
          ].join("\n"),
        },
        {
          title: t("im.helpCard.route.title"),
          body: [
            t("im.helpCard.route.body"),
            t(
              this.autoRouteOn(connection)
                ? "im.helpCard.route.autoOn"
                : "im.helpCard.route.autoOff",
            ),
          ].join("\n"),
          fold: true,
        },
        // 发消息最常用，直接展开；其余话题收起，点开看
        {
          title: t("im.helpCard.answer.title"),
          body: t(buttons ? "im.helpCard.answer.buttons" : "im.helpCard.answer.text"),
          fold: true,
        },
        {
          title: t("im.helpCard.commands.title"),
          body: [
            t("im.helpCard.commands.body"),
            ...(buttons ? [] : [t("im.helpCard.commands.cards")]),
          ].join("\n"),
          fold: true,
        },
        // 说明卡片只有飞书发（个人微信退回纯文字的命令清单），这一节说的菜单按钮也是飞书的机器人菜单
        { title: t("im.helpCard.menu.title"), body: t("im.helpCard.menu.body"), fold: true },
      ],
      ...(buttons ? {} : { note: t("im.helpCard.note") }),
      ...this.quickActions(connection),
      summary: t("im.helpCard.title"),
    };
  }

  private whoCard(connection: StoredConnection): ImRich {
    const agents = this.deps
      .participants(connection.roomId)
      .filter((participant) => participant.type === "agent");
    const target = this.targetOf(connection);
    const order = { busy: 0, online: 1, offline: 2 } as const;
    const icon = { online: "🟢", busy: "🔄", offline: "⚪" } as const;
    const busy = agents.filter((agent) => agent.status === "busy").length;
    return {
      title: this.t(connection, "im.whoCard.title"),
      subtitle: this.roomName(connection.roomId),
      tone: "reply",
      tag: busy
        ? this.t(connection, "im.whoCard.busy", { count: busy })
        : this.t(connection, "im.whoCard.idle"),
      body: agents.length
        ? [...agents]
            .sort(
              (a, b) => order[a.status] - order[b.status] || a.username.localeCompare(b.username),
            )
            .map(
              (agent) =>
                // 正文会转义尖括号，这里只用 Markdown，不用 <font>
                `${icon[agent.status]} **${agent.username}**\u3000${this.t(connection, `im.status.${agent.status}`)}${
                  agent.username === target ? this.t(connection, "im.whoCard.target") : ""
                }`,
            )
            .join("\n")
        : this.t(connection, "im.who.none"),
      ...(this.cardsEnabled(connection)
        ? {
            actions: [
              {
                label: this.t(connection, "im.button.pickAgent"),
                value: { do: "to" },
                style: "primary" as const,
              },
            ],
          }
        : {}),
      summary: this.t(connection, "im.whoCard.summary", { count: busy }),
    };
  }

  private levelCard(connection: StoredConnection): ImRich {
    const current = connection.level ?? defaultImDeliveryLevel(connection.channel);
    const locale = this.localeOf(connection);
    return {
      title: this.t(connection, "im.levelCard.title"),
      subtitle: this.roomName(connection.roomId),
      tone: "reply",
      tag: this.t(connection, "im.levelCard.current", { name: levelName(locale, current) }),
      body: LEVELS.map(
        (level) =>
          `${level === current ? "✅" : "▫️"} **${levelName(locale, level)}**\n${imText(locale, `im.level.${level}.desc`)}`,
      ).join("\n"),
      ...(this.cardsEnabled(connection)
        ? {
            picker: true,
            actions: LEVELS.map((level) => ({
              label: levelName(locale, level),
              value: { do: "level", level },
              style: level === current ? ("primary" as const) : ("default" as const),
            })),
          }
        : { note: this.t(connection, "im.level.hint") }),
      summary: this.t(connection, "im.levelCard.summary", { name: levelName(locale, current) }),
    };
  }

  /**
   * 回复、进度卡片底部那行：你接着直接打字会发给谁。只写「当前：房间 → 对象」容易被看成这张卡片是谁发的，
   * 所以写成一句话；卡片的 Agent 就是对话对象时写「直接打字就是接着问它」。
   * 按连接真正的状态写（消息被分到别的房间时传进来的 connection 是临时站过去的视图，不用它的房间）
   */
  private footerFor(
    connection: StoredConnection,
    of: NonNullable<ImRich["footerOf"]>,
  ): Pick<ImRich, "footer" | "footerOf"> {
    const state = this.footerState(connection, of);
    return state ? { footer: state.text, footerOf: of } : {};
  }

  private footerState(
    connection: StoredConnection,
    of: NonNullable<ImRich["footerOf"]>,
  ): { text: string; same: boolean } | undefined {
    if (!this.cardsEnabled(connection)) return undefined;
    const current = this.deps.store.getConnection(connection.id) ?? connection;
    // 智能分配开着时，没写去处的消息先进最近一直在说话的那个房间（见 decideRoom），按它写
    const roomId = (this.autoRouteOn(current) && this.stickyRoom(current)) || current.roomId;
    const sessionId = this.selectedSession(current, roomId);
    if (!this.validSession({ roomId, sessionId }))
      return { text: this.t(current, "im.session.missing"), same: false };
    const target = this.targetChoice(current, roomId);
    if (target === undefined) return { text: this.t(current, "im.to.stale"), same: false };
    // 没选对话对象：不带 @ 的消息交给房间的主 Agent（见 app 的 implicitTarget），没设主 Agent 才没人接
    const lead = target ? undefined : this.leadOf(roomId);
    const name = target ?? lead;
    const room = this.destination(current, roomId, sessionId);
    const sameRoom = of.roomId === roomId && (of.sessionId ?? "main") === sessionId;
    if (!name) return { text: this.t(current, "im.footer.none", { room }), same: false };
    if (sameRoom && of.agent === name) {
      return { text: this.t(current, "im.footer.same"), same: true };
    }
    const key = lead
      ? sameRoom
        ? "im.footer.lead"
        : "im.footer.leadIn"
      : sameRoom
        ? "im.footer.target"
        : "im.footer.targetIn";
    return { text: this.t(current, key, { room, name }), same: false };
  }

  /** 房间设了主 Agent、它还在房间里时返回它的名字 */
  private leadOf(roomId: string): string | undefined {
    const name = this.deps.getRoom(roomId)?.leadAgent;
    return name && this.agentNames(roomId).includes(name) ? name : undefined;
  }

  /**
   * 发出、更新卡片前把底部那行换成现在的：对话对象、房间换过之后再碰到这张卡片（进度更新、改成已处理、点「继续问它」）
   * 就不会还写着原来的人。卡片的 Agent 已经是对话对象时，「继续问它」收进「…」，排在次要操作前面（别的房间的卡片上「切到 #房间 继续」仍在它前面；存着的卡片不动，换走了照旧是按钮）
   */
  private withFooter(connection: StoredConnection, rich: ImRich): ImRich {
    if (!rich.footerOf || !rich.footer) return rich;
    const state = this.footerState(connection, rich.footerOf);
    if (!state) return rich;
    const next: ImRich = { ...rich, footer: state.text };
    const agent = rich.footerOf.agent;
    const follow = rich.actions?.find(
      (action) => action.value.do === "follow" && action.value.agent === agent,
    );
    if (!state.same || !follow) return next;
    return {
      ...next,
      actions: rich.actions!.filter((action) => action !== follow),
      menu: [{ label: follow.label, value: follow.value }, ...(rich.menu ?? [])],
    };
  }

  /* ---------- 卡片交互 ---------- */

  /** 已发出的提醒卡片：调用之后被重试、忽略、恢复或完成，就把卡片改成已处理、去掉按钮 */
  private settleNotices(connection: StoredConnection, invocation: Invocation): void {
    const transport = this.transports.get(connection.id);
    if (!transport?.updateRich || !this.cardsEnabled(connection)) return;
    for (const delivery of this.deps.store.sentInvocationNotices(connection.id, invocation.id)) {
      const check = delivery.check;
      if (!delivery.rich || delivery.rich.resolved || check?.kind !== "invocation") continue;
      if (
        !invocation.resolution &&
        invocation.status === check.status &&
        invocation.attempts === check.attempts
      ) {
        continue;
      }
      // 已经重新发到下面的原卡片（「已移到下方」）也一起改成结论；副本的推送键和原卡片同前缀，也在这里。
      // 「可以直接重试」这类操作说明已经没用了，去掉
      const rich: ImRich = {
        ...withoutMoved(delivery.rich),
        resolved: settledLabel(this.localeOf(connection), invocation),
      };
      delete rich.note;
      this.deps.store.setRich(delivery.id, rich);
      void transport
        .updateRich(delivery.externalId!, this.forChat(connection, delivery.chatId, rich))
        .catch((error: unknown) => {
          this.deps.log("im notice card update failed", error);
        });
    }
  }

  /**
   * 提问被回答（网页点选、手打回复、另一个 IM、另一张卡片）：把已推出去的提问卡片改成已回答。
   * 重新发到下面过的，原卡片和每张副本都改；clicked 是正在回调里作答的那张（回调自己更新）
   */
  private settleQuestion(
    connection: StoredConnection,
    answer: ChatMessage,
    clicked?: string,
  ): void {
    const questionId = answer.answer?.questionMessageId ?? answer.replyToMessageId;
    const question = questionId ? this.deps.getMessage(questionId) : undefined;
    if (question?.kind !== "question") return;
    const transport = this.transports.get(connection.id);
    if (!transport?.updateRich || !this.cardsEnabled(connection)) return;
    const updateRich = transport.updateRich.bind(transport);
    const update = () => {
      const rich = this.answeredQuestion(connection, question, answer);
      for (const card of this.questionCards(connection, question.id)) {
        if (card.externalId === clicked) continue;
        if (card.deliveryId) this.deps.store.setRich(card.deliveryId, rich);
        void updateRich(card.externalId, this.forChat(connection, card.chatId, rich)).catch(
          (error: unknown) => {
            this.deps.log("im question card update failed", error);
          },
        );
      }
    };
    if (!question.approval) return update();
    // 权限申请、执行中的提问：这条回复要等服务端认出是哪一项才算数（同一次派发里、在这之后才落定）。
    // 认不出的（「可以，但先别删」、选择题回了选项以外的话）当普通消息，申请还在等，卡片不改、按钮留着；
    // 已经过期、作废的也不改（卡片上写着已过期，回复只是普通消息）
    if (!this.deps.isWaiting(question.id)) return;
    queueMicrotask(() => {
      if (!this.deps.isWaiting(question.id)) update();
    });
  }

  /**
   * 这个连接上推这条提问的卡片：原来那张（im_links 记的），加上重新发到下面的副本和已改成「已移到下方」的。
   * deliveryId 有值的把新内容也存回推送记录（之后翻图片、再重发都按新的画）
   */
  private questionCards(
    connection: StoredConnection,
    questionId: string,
  ): Array<{ externalId: string; chatId: string; deliveryId?: string }> {
    const cards = new Map<string, { externalId: string; chatId: string; deliveryId?: string }>();
    const link = this.deps.store
      .linksOf(questionId)
      .find((item) => item.connectionId === connection.id && item.direction === "out");
    if (link?.externalId) {
      cards.set(link.externalId, { externalId: link.externalId, chatId: link.chatId });
    }
    for (const delivery of this.deps.store.sentForMessage(connection.id, questionId)) {
      if (!delivery.externalId || !(delivery.copyOf || delivery.rich?.moved)) continue;
      cards.set(delivery.externalId, {
        externalId: delivery.externalId,
        chatId: delivery.chatId,
        deliveryId: delivery.id,
      });
    }
    return [...cards.values()];
  }

  /**
   * 提问不用再回答了（提问的 Agent 收回了、房主停止了等待；执行中的提问过了时限、这一轮结束了、Agent 不用再等）：
   * 已推出去的提问卡片（私聊和群里）就地改成已收回 / 已停止 / 已过期 / 已结束、去掉按钮。只改原卡片，不另发消息；
   * 没开卡片回调的连接（微信、纯文字）改不了，那边再回答会收到「已收回」的说明。
   * 真正的权限申请不在这里改：过期按拒绝处理，卡片照旧
   */
  onQuestionClosed(question: ChatMessage, outcome: QuestionClosed = "stopped"): void {
    if (question.kind !== "question" || question.deletedAt) return;
    if (question.approval && !question.approval.ask) return;
    const connections = new Set(
      this.deps.store
        .linksOf(question.id)
        .filter((link) => link.direction === "out" && link.externalId)
        .map((link) => link.connectionId),
    );
    for (const id of connections) {
      const connection = this.deps.store.getConnection(id);
      const transport = connection ? this.transports.get(connection.id) : undefined;
      if (!connection || !transport?.updateRich || !this.cardsEnabled(connection)) continue;
      const rich = this.closedQuestion(connection, question, outcome);
      // 重新发到下面过的：原卡片和每张副本都改
      for (const card of this.questionCards(connection, question.id)) {
        if (card.deliveryId) this.deps.store.setRich(card.deliveryId, rich);
        void transport
          .updateRich(card.externalId, this.forChat(connection, card.chatId, rich))
          .catch((error: unknown) => {
            this.deps.log("im question card update failed", error);
          });
      }
    }
  }

  /** 不再等回答的提问卡片：收回的写明原因，其余按为什么不等了写已停止、已过期、已结束 */
  private closedQuestion(
    connection: StoredConnection,
    question: ChatMessage,
    outcome: QuestionClosed = "stopped",
  ): ImRich {
    const driver = this.deps.drivers[connection.channel];
    const view: StoredConnection = { ...connection, roomId: question.roomId };
    const base = this.richMessage(view, question, driver?.richTextLength ?? 4000);
    if (base.resolved) return base;
    // 作答说明（「点选项直接作答」）已经没用了
    const next: ImRich = {
      ...base,
      resolved: { text: this.t(connection, QUESTION_CLOSED_LABELS[outcome]), ok: false },
    };
    delete next.note;
    return next;
  }

  private answeredQuestion(
    connection: StoredConnection,
    question: ChatMessage,
    answer: ChatMessage | { selected: string[]; other?: string; by: string },
  ): ImRich {
    const driver = this.deps.drivers[connection.channel];
    const base = this.richMessage(connection, question, driver?.richTextLength ?? 4000);
    const selected = "selected" in answer ? answer.selected : (answer.answer?.selected ?? []);
    const text =
      "selected" in answer
        ? [
            ...selected.map((key) =>
              this.t(connection, "im.answer.option", {
                key,
                label: question.question?.options.find((item) => item.key === key)?.label ?? "",
              }),
            ),
            ...(answer.other
              ? [this.t(connection, "im.answer.other", { text: answer.other })]
              : []),
          ].join(this.t(connection, "im.sep.clause"))
        : plain(oneLine(answer.content, 200));
    const by = "selected" in answer ? answer.by : answer.senderName;
    // 权限申请：结论直接写允许了还是拒绝了。执行中的提问也带 approval，选第 1、2 项不是允许、拒绝
    const permission = question.approval && !question.approval.ask;
    const resolved =
      permission && selected.includes("A")
        ? { text: this.t(connection, "im.resolved.allowed"), ok: true }
        : permission && selected.includes("B")
          ? { text: this.t(connection, "im.resolved.denied"), ok: false }
          : { text: this.t(connection, "im.resolved.answered"), ok: true };
    return {
      ...base,
      selected,
      resolved,
      note: this.t(connection, "im.answer.note", { by, text }),
    };
  }

  /** 人在卡片上点了按钮：校验是房主本人，再走与网页相同的操作；返回即时提示与更新后的卡片 */
  private handleAction(connectionId: string, action: ImAction): ImActionResult | undefined {
    const result = this.handleActionInner(connectionId, action);
    const connection = this.deps.store.getConnection(connectionId);
    if (!result?.rich || !connection) return result;
    // 被点的卡片发在哪个会话：按推送记录找（私聊推送的目标是 user:），找不到按回调里的会话
    const chatId =
      this.deps.store.deliveryByExternal(connection.id, action.externalId)?.chatId ??
      this.deps.store
        .linksOf(this.deps.store.messageForExternal(connection.id, action.externalId) ?? "")
        .find((link) => link.connectionId === connection.id)?.chatId ??
      action.chatId;
    return { ...result, rich: this.forChat(connection, chatId, result.rich) };
  }

  private handleActionInner(connectionId: string, action: ImAction): ImActionResult | undefined {
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection)
      return { toast: { type: "warning", text: imText("zh-CN", "im.toast.paused") } };
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    if (connection.status === "paused") {
      return { toast: { type: "warning", text: t("im.toast.paused") } };
    }
    // 旧卡片的图片翻页谁都能点（群里的访客也要能看下一组），只换这张卡片的排法，不碰房间
    if (action.value.do === "img_page") return this.imagePageFromCard(connection, action);
    if (action.operatorId !== connection.ownerActorId) {
      // 群里的访客只能回答发给自己的提问；其余按钮（审批、重试、停止、绑定……）一律按操作人拒绝
      const op = action.value.do;
      if (op === "answer" || op === "answer_form") {
        const answered = this.guestAnswerFromCard(connection, action);
        if (answered) return answered;
      }
      this.audit(connection, "action_denied", { op: op ?? "" }, action.chatId, action.operatorId);
      return { toast: { type: "error", text: t("im.toast.notOwner") } };
    }
    if (["session", "sessions", "session_create"].includes(action.value.do ?? ""))
      return this.sessionFromCard(connection, action);
    if (action.value.do === "storage") {
      const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
      const storage = this.deps.attachmentSpace;
      const stale = { toast: { type: "warning" as const, text: t("im.space.stale") } };
      if (!storage || !this.cardsEnabled(connection) || delivery?.status !== "sent") return stale;
      const space = this.currentAttachmentSpace(connection, delivery);
      if (!space) return stale;
      const locale = this.localeOf(connection);
      try {
        return this.attachmentActions.handle(
          storage,
          space,
          delivery.id,
          locale,
          action.value,
          this.now(),
          (detail) =>
            this.audit(
              connection,
              "attachment_space",
              {
                room: space.roomId,
                op: action.value.op!,
                ...detail,
              },
              delivery.chatId,
              action.operatorId,
            ),
        );
      } catch (error) {
        this.deps.log("attachment space action failed", error);
        return { ...stale, rich: attachmentCard(space, locale, true).rich };
      }
    }
    // 群和群成员的处理卡片只发房主私聊，和房间无关
    if (action.value.do === "group") return this.groupFromCard(connection, action);
    if (action.value.do === "guest") return this.guestFromCard(connection, action);
    // 卡片底部「放到下面」：把房主私聊里被冲上去、还停着等人的卡片重新发到底部，不针对某个房间
    if (action.value.do === "resurface") return this.resurfaceFromCard(connection, action);
    // 作答、重试、停止这些作用在卡片所在的房间（可能不是当前房间），用那个房间里的房主身份
    const scoped = this.scopedToCard(connection, action.externalId);
    const owner = this.ownerOf(scoped);
    if (!owner) {
      return {
        toast: { type: "error", text: t("im.toast.ownerMissing", { owner: connection.ownerName }) },
      };
    }
    const op = action.value.do;
    if (op === "worktree_cleanup") {
      const accepted =
        this.deps.requestWorktreeCleanup?.(action.value.batch ?? "", connection.ownerName) ?? false;
      const text = t(accepted ? "im.worktree.queued" : "im.worktree.unavailable");
      const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
      return {
        toast: { type: accepted ? "info" : "error", text },
        ...(delivery?.rich ? { rich: { ...delivery.rich, resolved: { text, ok: accepted } } } : {}),
      };
    }
    if (op === "goto") return this.gotoFromCard(connection, action);
    if (op === "reroute") {
      const picker = this.reroutePicker(connection, action.value.message ?? "");
      if (!picker) return { toast: { type: "info", text: t("im.route.expired") } };
      this.enqueueCard(connection, action.chatId, "reroute", undefined, picker);
      return { toast: { type: "info", text: t("im.route.pickToast") } };
    }
    if (op === "reroute_to") return this.rerouteFromCard(connection, action);
    if (op === "route_pick") return this.routePickFromCard(connection, action);
    if (op === "auto_route") {
      const current = this.setAutoRouteOf(connection, action.value.on === "1");
      return {
        toast: {
          type: "success",
          text: this.t(current, this.autoRouteOn(current) ? "im.auto.on" : "im.auto.off"),
        },
        rich: this.menuCard(current),
      };
    }
    if (op === "answer" || op === "answer_form") return this.answerFromCard(scoped, owner, action);
    if (op === "retry" || op === "dismiss" || op === "continue") {
      return this.invocationFromCard(connection, owner, action, op);
    }
    // 旧版推出去的「批准其他设备管理这台电脑」卡片：现在不用批准了，点了就把卡片收起来说明
    if (op === "host_approval") {
      const text = t("im.host.gone");
      const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
      const base = delivery?.rich;
      const rich: ImRich | undefined = base ? { ...base, resolved: { text, ok: true } } : undefined;
      if (delivery && rich) this.deps.store.setRich(delivery.id, rich);
      return { toast: { type: "info", text }, ...(rich ? { rich } : {}) };
    }
    if (op === "target") {
      const agent = action.value.agent ?? "";
      // 回调缺少成员 ID 时只认原卡片上的选项，名字相同不代表是同一个成员。
      let agentId = action.value.agentId;
      if (agent && !agentId && connection.channel === "feishu") {
        const card = this.deps.store.deliveryByExternal(connection.id, action.externalId)?.rich;
        agentId = [...(card?.actions ?? []), ...(card?.more?.actions ?? [])].find(
          ({ value }) =>
            value.do === "target" && value.room === connection.roomId && value.agent === agent,
        )?.value.agentId;
        if (!agentId) return { toast: { type: "error", text: t("im.botMenu.stale") } };
      }
      if (
        (action.value.room && action.value.room !== connection.roomId) ||
        !this.liveRoom(connection.roomId)
      ) {
        return { toast: { type: "error", text: t("im.botMenu.stale") } };
      }
      if (agent && !this.canTarget(connection.roomId, agent, agentId)) {
        return { toast: { type: "error", text: t("im.pick.notInRoom", { name: agent }) } };
      }
      this.setTarget(connection, agent || undefined);
      return {
        toast: {
          type: "success",
          text: agent ? t("im.to.setShort", { name: agent }) : t("im.to.clearedShort"),
        },
        rich: this.agentPicker(connection),
      };
    }
    if (op === "room" && !action.value.room) {
      this.enqueueCard(connection, action.chatId, "room", undefined, this.roomPicker(connection));
      return { toast: { type: "info", text: t("im.toast.roomCard") } };
    }
    if (op === "who") {
      this.enqueueCard(connection, action.chatId, "who", undefined, this.whoCard(connection));
      return { toast: { type: "info", text: t("im.toast.whoCard") } };
    }
    if (op === "level") {
      const level = action.value.level as ImDeliveryLevel | undefined;
      if (!level) {
        this.enqueueCard(connection, action.chatId, "level", undefined, this.levelCard(connection));
        return { toast: { type: "info", text: t("im.toast.levelCard") } };
      }
      if (!LEVELS.includes(level)) return { toast: { type: "error", text: t("im.toast.noLevel") } };
      this.deps.store.setLevel(connection.id, level);
      this.deps.onConnectionsChanged(connection.roomId);
      const current = this.deps.store.getConnection(connection.id) ?? connection;
      return {
        toast: { type: "success", text: this.t(current, "im.toast.levelSwitched") },
        rich: this.levelCard(current),
      };
    }
    if (op === "scope") {
      const scope = action.value.scope === "current" ? "current" : "all";
      const current = this.setScopeOf(connection, scope);
      return {
        toast: {
          type: "success",
          text: this.t(current, "im.scope.switched", {
            scope: this.t(current, scope === "all" ? "im.scope.all" : "im.scope.current"),
          }),
        },
        rich: this.menuCard(current),
      };
    }
    if (op === "lang") {
      const locale = parseImLocale(action.value.locale ?? "");
      if (!locale) return { toast: { type: "error", text: t("im.lang.invalid") } };
      const current = this.setLocaleOf(connection, locale);
      // 被点的是控制面板：原地换成新语言的面板
      return {
        toast: { type: "success", text: this.t(current, "im.toast.languageSwitched") },
        rich: this.menuCard(current),
      };
    }
    if (op === "room") {
      const failure = this.switchRoom(connection, action.value.room ?? "");
      if (failure) return { toast: { type: "error", text: failure } };
      const current = this.deps.store.getConnection(connection.id) ?? connection;
      const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
      if (delivery && this.isPrivateChat(current, delivery.chatId) && this.hasSessions(current)) {
        const rich = this.sessionPicker(current).rich;
        this.deps.store.setRich(delivery.id, rich);
        return { toast: { type: "success", text: this.currentSessionText(current) }, rich };
      }
      const switched = this.t(current, "im.room.switchedShort", {
        room: this.roomName(current.roomId),
      });
      return {
        toast: { type: "success", text: switched },
        // 卡片原地变成新房间的对象选择
        rich: this.agentPicker(current, switched),
      };
    }
    if (op === "follow") {
      const agent = action.value.agent ?? "";
      const refs = this.cardReferences(connection, action.externalId);
      const source = this.sessionOfCard(connection, action.externalId, refs, action.value.message);
      if (
        !source ||
        source === "ambiguous" ||
        !this.validSession(source) ||
        !this.liveRoom(source.roomId) ||
        !this.ownerOf(connection, source.roomId) ||
        !this.isPrivateChat(connection, refs.delivery?.chatId ?? action.chatId)
      )
        return { toast: { type: "error", text: t("im.session.missing") } };
      // 同一个人也可能有几段。旧卡无法区分是哪一段时，只要该成员有撤回就拒绝。
      const agentId =
        action.value.agentId ??
        (refs.messages.length === 1 &&
        !this.deps.store.sharedExternal(connection.id, action.externalId)
          ? refs.messages[0]?.senderId
          : undefined);
      const sections = refs.messages.filter(
        (item) =>
          item.senderType === "agent" &&
          item.senderId === agentId &&
          (!action.value.message || item.id === action.value.message),
      );
      if (!sections.length || sections.some((item) => item.deletedAt))
        return { toast: { type: "error", text: t("im.session.quote") } };
      if (!agentId || !this.canTarget(source.roomId, agent, agentId)) {
        return { toast: { type: "error", text: t("im.pick.notInRoom", { name: agent }) } };
      }
      // 所有校验通过才改选择，不能切房失败后再试当前房间的同名 Agent。
      const failure = this.switchRoom(connection, source.roomId);
      if (failure) return { toast: { type: "error", text: failure } };
      const current = this.require(connection.id);
      if (source.sessionId !== "main" || this.hasSessions(current))
        this.rememberSession(current, source.roomId, source.sessionId);
      this.setTarget(current, agent);
      const text =
        source.roomId !== connection.roomId || this.hasSessions(current)
          ? t("im.toast.followSwitched", {
              room: this.destination(current, source.roomId, source.sessionId),
              name: agent,
            })
          : t("im.to.setShort", { name: agent });
      if (refs.incomplete) return { toast: { type: "success", text } };
      return { toast: { type: "success", text }, ...this.followedCard(current, action) };
    }
    if (op === "menu") {
      this.enqueueCard(connection, action.chatId, "menu", undefined, this.menuCard(connection));
      return { toast: { type: "info", text: t("im.toast.menuCard") } };
    }
    if (op === "help") {
      this.enqueueCard(connection, action.chatId, "help", undefined, this.helpCard(connection));
      return { toast: { type: "info", text: t("im.toast.helpCard") } };
    }
    if (op === "stop") {
      const tasks = this.deps
        .invocationsFor(action.value.message ?? "")
        .filter((task) => ["queued", "running", "waiting_human", "blocked"].includes(task.status));
      if (!tasks.length) return { toast: { type: "info", text: t("im.toast.allFinished") } };
      let failed = 0;
      for (const task of tasks) {
        try {
          this.deps.cancel(owner, task.id);
        } catch {
          failed += 1;
        }
      }
      return {
        toast: failed
          ? {
              type: "warning",
              text: t("im.toast.stopPartial", { ok: tasks.length - failed, failed }),
            }
          : { type: "success", text: t("im.toast.stopped", { count: tasks.length }) },
      };
    }
    if (op === "to") {
      this.enqueueCard(connection, action.chatId, "to", undefined, this.agentPicker(connection));
      return { toast: { type: "info", text: t("im.toast.pickerCard") } };
    }
    if (op === "pick") {
      return this.finishAgentPick(
        connection,
        owner,
        action.value.id ?? "",
        action.value.agent ?? "",
        action,
      );
    }
    return undefined;
  }

  private answerFromCard(
    connection: StoredConnection,
    owner: Participant,
    action: ImAction,
  ): ImActionResult {
    const questionId = this.deps.store.messageForExternal(connection.id, action.externalId);
    const question = questionId ? this.deps.getMessage(questionId) : undefined;
    if (question?.kind !== "question") {
      return { toast: { type: "error", text: this.t(connection, "im.toast.noQuestion") } };
    }
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const privateChat = this.isPrivateChat(connection, delivery?.chatId ?? action.chatId);
    if (
      privateChat &&
      connection.channel === "feishu" &&
      (question.roomId !== connection.roomId ||
        !this.liveRoom(question.roomId) ||
        !this.validSession({ roomId: question.roomId, sessionId: question.sessionId ?? "main" }))
    )
      return { toast: { type: "error", text: this.t(connection, "im.session.missing") } };
    if (!this.mailApprovalFits(connection, question)) {
      return {
        toast: {
          type: "warning",
          text: this.t(connection, "im.approval.webOnly", { seq: question.seq }),
        },
      };
    }
    if (question.withdrawn) {
      return {
        toast: {
          type: "info",
          text: this.t(connection, "im.toast.withdrawn", { agent: question.senderName }),
        },
        rich: this.closedQuestion(connection, question),
      };
    }
    if (!this.deps.isWaiting(question.id)) {
      const driver = this.deps.drivers[connection.channel];
      return {
        toast: { type: "info", text: this.t(connection, "im.toast.answered") },
        rich: {
          ...this.richMessage(connection, question, driver?.richTextLength ?? 4000),
          resolved: { text: this.t(connection, "im.resolved.closed"), ok: false },
        },
      };
    }
    const form = action.form ?? {};
    const keys =
      action.value.do === "answer"
        ? [action.value.key ?? ""]
        : Object.entries(form)
            .filter(
              ([name, value]) =>
                name.startsWith(OPTION_FIELD_PREFIX) && (value === true || value === "true"),
            )
            .map(([name]) => name.slice(OPTION_FIELD_PREFIX.length));
    const other = typeof form[OTHER_FIELD] === "string" ? form[OTHER_FIELD].trim() : "";
    const picked = keys.filter(Boolean);
    if (!picked.length && !other) {
      return { toast: { type: "warning", text: this.t(connection, "im.toast.pickFirst") } };
    }
    const clientMessageId = `im-card-${digest(
      `${connection.id}:${action.externalId}:${picked.join(",")}:${other}`,
    )}`;
    this.posting = connection.id;
    this.answeringFromCard = { connectionId: connection.id, externalId: action.externalId };
    try {
      const posted = question.question
        ? this.deps.choose(owner, question.id, picked, clientMessageId, other || undefined)
        : this.deps.post(owner, {
            content: other,
            clientMessageId,
            replyToMessageId: question.id,
            via: { channel: connection.channel },
          });
      // 在群里的卡片上作答：这条回答记成从群里来的，Agent 接着的回复回到群里
      if (!privateChat) {
        this.deps.store.link({
          messageId: posted.id,
          connectionId: connection.id,
          // 不记卡片的消息 ID：那个 ID 已经对应这条提问，卡片回调要靠它找回提问
          chatId: action.chatId,
          direction: "in",
        });
      }
    } catch (error) {
      return { toast: { type: "error", text: describe(error, this.localeOf(connection)) } };
    } finally {
      this.posting = undefined;
      this.answeringFromCard = undefined;
    }
    return {
      toast: { type: "success", text: this.t(connection, "im.toast.submitted") },
      rich: this.answeredQuestion(connection, question, {
        selected: picked,
        ...(other ? { other } : {}),
        by: owner.username,
      }),
    };
  }

  private invocationFromCard(
    connection: StoredConnection,
    owner: Participant,
    action: ImAction,
    op: "retry" | "dismiss" | "continue",
  ): ImActionResult {
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const check = delivery?.check;
    if (!delivery?.rich || check?.kind !== "invocation") {
      return { toast: { type: "error", text: this.t(connection, "im.toast.noTask") } };
    }
    // 已处理过（重复点击、飞书超时重投同一回调，或已在网页上处理）：不再执行，
    // 尤其「继续」每执行一次都会再追加轮数
    if (delivery.rich.resolved) {
      return {
        toast: { type: "info", text: this.t(connection, "im.toast.taskHandled") },
        rich: delivery.rich,
      };
    }
    const kind =
      op === "dismiss"
        ? "dismiss"
        : op === "continue"
          ? "continue"
          : delivery.rich.tone === "approval"
            ? "approve"
            : "retry";
    const params = { turns: BUDGET_EXTEND_TURNS, owner: owner.username };
    const label = this.t(connection, RESOLVED_LABEL[kind], params);
    try {
      if (op === "retry") this.deps.retry(owner, check.id);
      else if (op === "dismiss") this.deps.dismiss(owner, check.id);
      else this.deps.extendBudget(owner, BUDGET_EXTEND_TURNS);
    } catch (error) {
      return { toast: { type: "error", text: describe(error, this.localeOf(connection)) } };
    }
    const rich: ImRich = {
      ...withoutMoved(delivery.rich),
      resolved: { text: label, ok: op !== "dismiss" },
      note: this.t(connection, `im.byOwner.${kind}`, params),
    };
    this.deps.store.setRich(delivery.id, rich);
    return { toast: { type: "success", text: label }, rich };
  }

  /** 房主在某个房间里的成员身份（默认当前房间）；其他房间的事要按那个房间算 */
  private ownerOf(
    connection: StoredConnection,
    roomId = connection.roomId,
  ): Participant | undefined {
    const owner = this.deps.findParticipant(roomId, connection.ownerName);
    // 名字只在各个房间里各自查重：房主没进过的房间里，访客也可以叫这个名字。访客不是房主本人，
    // 不能拿来收那个房间的推送、以它的身份发言或点按钮
    if (owner?.type !== "human" || this.deps.isGuest?.(owner)) return undefined;
    return owner;
  }

  /* ---------- 接收所有房间 ---------- */

  /** 接收范围：默认所有房间（房主所在的、没归档的）；可以改成只收当前房间 */
  private scopeOf(connection: StoredConnection): ImScope {
    return connection.config.scope === "current" ? "current" : "all";
  }

  setScope(id: string, scope: ImScope): ImConnection {
    return this.view(this.setScopeOf(this.require(id), scope));
  }

  setCrossRoomAll(id: string, crossRoomAll: boolean): ImConnection {
    const connection = this.require(id);
    const updated =
      this.deps.store.update(id, {
        config: { ...connection.config, crossRoomAll: String(crossRoomAll) },
      }) ?? connection;
    this.deps.onConnectionsChanged(connection.roomId);
    return this.view(updated);
  }

  private setScopeOf(connection: StoredConnection, scope: ImScope): StoredConnection {
    const updated =
      this.deps.store.update(connection.id, { config: { ...connection.config, scope } }) ??
      connection;
    this.deps.onConnectionsChanged(connection.roomId);
    return updated;
  }

  private liveRoom(roomId: string): boolean {
    const room = this.deps.getRoom(roomId);
    return Boolean(room && !room.archivedAt);
  }

  /**
   * 这个房间里发生的事和哪些连接有关。
   * - all：绑定在这个房间的，加上房主也在这个房间里的（不管接收范围）。用来更新已经推出去的卡片：
   *   回复其他房间卡片派出的任务、在那边作答的提问，进度和结论都要回到原来那张卡片上。
   * - push：要推新消息的。绑定在这个房间的，加上「接收所有房间」的；房间已归档的不推；
   *   同一个 IM 账号接了几个连接时只推一次（优先绑定在这个房间的）。
   */
  private connectionsFor(roomId: string): { all: StoredConnection[]; push: StoredConnection[] } {
    const all = this.deps.store
      .listConnections()
      .filter(
        (connection) =>
          connection.status !== "paused" &&
          (connection.roomId === roomId || Boolean(this.ownerOf(connection, roomId))),
      );
    if (!this.liveRoom(roomId)) return { all, push: [] };
    const ordered = [
      ...all.filter((connection) => connection.roomId === roomId),
      ...all.filter(
        (connection) => connection.roomId !== roomId && this.scopeOf(connection) === "all",
      ),
    ];
    const seen = new Set<string>();
    const push = ordered.filter((connection) => {
      const key = `${connection.channel}:${connection.ownerActorId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { all, push };
  }

  /**
   * 一条推出去（或发进来）的 IM 消息属于哪个房间：消息卡片、进度卡片、提醒卡片、随卡片转发的图片和文件、
   * 「已发到 #房间」这类回话，以及自己发进房间的那条都能对上
   */
  private roomOfCard(connection: StoredConnection, externalId: string): string | undefined {
    const messageId = this.deps.store.messageForExternal(connection.id, externalId);
    const message = messageId ? this.deps.getMessage(messageId) : undefined;
    if (message) return message.roomId;
    const delivery = this.deps.store.deliveryByExternal(connection.id, externalId);
    if (!delivery) return this.deps.store.externalRoom(connection.id, externalId);
    const routed = this.routeCardMessage(connection, delivery);
    if (routed !== undefined) return routed?.roomId;
    if (delivery.roomId) return delivery.roomId;
    if (delivery.messageId) return this.deps.getMessage(delivery.messageId)?.roomId;
    if (delivery.eventKey.startsWith("task:")) {
      return this.deps.getMessage(delivery.eventKey.slice("task:".length))?.roomId;
    }
    if (delivery.check?.kind === "invocation") {
      return this.deps.getInvocation(delivery.check.id)?.roomId;
    }
    if (delivery.check?.kind === "question") {
      return this.deps.getMessage(delivery.check.messageId)?.roomId;
    }
    return undefined;
  }

  /** 从第一次等待开始记住引用对应的原件。改投后新旧会话可能都有效，不能只看是否还在。
   * 外部材料没有本地来源，返回 undefined。null 表示已知失效。 */
  private quoteStamp(
    connection: StoredConnection,
    message: Pick<ImInbound, "replyToExternalId" | "rootExternalId">,
  ): string | null | undefined {
    const { replyToExternalId: parent, rootExternalId: root } = message;
    const direct = parent ? this.cardStamp(connection, parent) : undefined;
    return direct === undefined && root && root !== parent
      ? this.cardStamp(connection, root)
      : direct;
  }

  /** 只有同一连接、同一私聊里尚在排队的输入可以等它的入库结果。 */
  private receivedStamp(
    connection: StoredConnection,
    externalId: string,
    chatId?: string,
  ): ImQuoteStamp | undefined {
    const id = this.deps.store.inboundId(connection.id, externalId) ?? externalId;
    const pending = this.queuedInputs.get(`${connection.id}\u0000${id}`);
    if (pending) return pending.chatId === chatId ? pending : null;
    if (chatId && this.deps.store.belongsToOtherChat(connection, id, chatId)) return null;
    return this.cardStamp(connection, id);
  }

  private cardStamp(connection: StoredConnection, externalId: string): string | null | undefined {
    // 补全前还没有经过 handleInbound 的转发 ID 归一化。
    const id = this.deps.store.inboundId(connection.id, externalId) ?? externalId;
    const refs = this.cardReferences(connection, id);
    const source = this.sessionOfCard(connection, id, refs);
    if (!source) return undefined;
    if (source === "ambiguous" || !this.validSession(source)) return null;
    return JSON.stringify([
      id,
      source.roomId,
      source.sessionId,
      refs.routed?.id ?? refs.notice?.messageId ?? refs.messages.map((item) => item.id),
    ]);
  }

  private quoteExpired(
    connection: StoredConnection,
    message: Pick<ImInbound, "chatId" | "replyToExternalId" | "rootExternalId">,
    expected?: string | null,
  ): boolean {
    // 转发或附言可能在另一个聊天补读期间才入库。直接引用和话题根均按此刻的关联核对。
    const { replyToExternalId: parent, rootExternalId: root, chatId } = message;
    const store = this.deps.store;
    if (
      (parent && store.belongsToOtherChat(connection, parent, chatId)) ||
      (root && root !== parent && store.belongsToOtherChat(connection, root, chatId))
    )
      return true;
    const current = this.quoteStamp(connection, message);
    return current === null || (expected !== undefined && current !== expected);
  }

  /** 统一读取原卡的全部关联。 */
  private cardReferences(connection: StoredConnection, externalId: string) {
    const store = this.deps.store;
    const delivery = store.deliveryByExternal(connection.id, externalId);
    const external = store.externalRoute(connection.id, externalId);
    const routed = this.routeCardMessage(connection, delivery, external);
    const ids = store.linkedMessageIds(connection.id, externalId);
    const messages = ids.map((id) => this.deps.getMessage(id)).filter((item) => item !== undefined);
    const check = delivery?.check;
    const notice = check?.kind === "invocation" ? this.deps.getInvocation(check.id) : undefined;
    // 失败提醒属于原调用。改投会撤回原输入，调用记录却仍可能存在。
    const trigger = notice && this.deps.getMessage(notice.messageId);
    const missingNotice =
      check?.kind === "invocation" &&
      (!notice ||
        notice.messageRecalled ||
        !trigger ||
        trigger.deletedAt ||
        trigger.roomId !== notice.roomId ||
        (trigger.sessionId ?? "main") !== (notice.sessionId ?? "main"));
    const incomplete =
      messages.length !== ids.length ||
      external?.pruned ||
      (external?.needsDelivery && (!delivery || ids.length > 0));
    return { delivery, external, routed, messages, notice, missingNotice, incomplete };
  }

  /** 定位原消息而非当前选择。合并卡片、已删除的子会话都不能按当前房间猜。 */
  private sessionOfCard(
    connection: StoredConnection,
    externalId: string,
    refs = this.cardReferences(connection, externalId),
    sectionId?: string,
  ): SessionRef | "ambiguous" | undefined {
    const store = this.deps.store;
    const { delivery, external, routed, messages } = refs;
    // 缺段的合并卡不能按剩下的作者猜整卡收件人。仅允许带原消息 ID 的存留段落按钮。
    if (refs.incomplete && !messages.some((item) => item.id === sectionId && !item.deletedAt))
      return "ambiguous";
    if (routed !== undefined)
      return routed
        ? { roomId: routed.roomId, sessionId: routed.sessionId ?? "main" }
        : "ambiguous";
    if (refs.missingNotice || (messages.length && messages.every((item) => item.deletedAt)))
      return "ambiguous";
    // 入站去重在异步补全、下载和等待选择之前登记。没有入库关联就不能沿当前选择补投。
    if (!messages.length && store.inboundId(connection.id, externalId)) return "ambiguous";
    let source: SessionRef | undefined;
    for (const message of messages) {
      const sessionId = message.sessionId ?? "main";
      if (source && (source.roomId !== message.roomId || source.sessionId !== sessionId))
        return "ambiguous";
      source = { roomId: message.roomId, sessionId };
    }
    if (
      source &&
      external &&
      (source.roomId !== external.roomId || source.sessionId !== external.sessionId)
    )
      return "ambiguous";
    if (source || external) return source ?? external;
    if (!delivery) return undefined;
    if (delivery.rich?.source) return delivery.rich.source;
    const check = delivery.check;
    const id =
      delivery.messageId ??
      (delivery.eventKey.startsWith("task:")
        ? delivery.eventKey.slice(5)
        : check?.kind === "question"
          ? check.messageId
          : undefined);
    const ref = id ? this.deps.getMessage(id) : refs.notice;
    if (ref) return { roomId: ref.roomId, sessionId: ref.sessionId ?? "main" };
    if (id) return "ambiguous";
    return delivery.roomId ? { roomId: delivery.roomId, sessionId: "main" } : undefined;
  }

  /**
   * 卡片在其他房间时，返回一个「临时站在那个房间」的连接视图（不改连接本身）：
   * 引用回复、作答、重试、停止都落在卡片所在的房间
   */
  private scopedToCard(connection: StoredConnection, externalId: string): StoredConnection {
    const roomId = this.roomOfCard(connection, externalId);
    if (!roomId || roomId === connection.roomId || !this.liveRoom(roomId)) return connection;
    return this.ownerOf(connection, roomId) ? { ...connection, roomId } : connection;
  }

  /* ---------- 免切房间：开头写去处、回复哪条进哪、智能分配 ---------- */

  /** 选定会话后，未指定去处的私聊固定发到这里。人主动恢复自动分配时仍保留该房间的会话。 */
  private autoRouteOn(connection: StoredConnection): boolean {
    if (connection.config.autoRoute === "off") return false;
    if (connection.channel !== "feishu") return true;
    const { id, roomId } = connection;
    const sessionId = this.deps.store.kvGet(id, `session:${roomId}`);
    return (
      !sessionId ||
      (this.deps.store.kvGet(id, `sessionAuto:${roomId}`) === "1" &&
        this.validSession({ roomId, sessionId }))
    );
  }

  setAutoRoute(id: string, enabled: boolean): ImConnection {
    return this.view(this.setAutoRouteOf(this.require(id), enabled));
  }

  private setAutoRouteOf(connection: StoredConnection, enabled: boolean): StoredConnection {
    if (
      enabled &&
      connection.channel === "feishu" &&
      this.deps.store.kvGet(connection.id, `session:${connection.roomId}`)
    ) {
      this.deps.store.kvSet(connection.id, `sessionAuto:${connection.roomId}`, "1");
    }
    const updated =
      this.deps.store.update(connection.id, {
        config: { ...connection.config, autoRoute: enabled ? "on" : "off" },
      }) ?? connection;
    this.deps.onConnectionsChanged(connection.roomId);
    return updated;
  }

  /**
   * 私聊里房主发来的一条消息：定下进哪个房间再发进去。要问小模型时是异步的，
   * 同一会话后面来的消息排在它后面，保证按到达顺序进房间
   */
  private routeOwnerInbound(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    files: NonNullable<ImInbound["files"]>,
    receivedQuote?: ImQuoteStamp,
    receivedMentions?: ImMentionCheck,
  ): void {
    const key = `${connection.id}\u0000${message.chatId}`;
    const previous = this.routeChains.get(key);
    const version = this.sessionVersion(connection.id);
    // 选房队列与飞书补全队列相互独立。保留第一次看到的原件，不能用出队时的去处覆盖它。
    let quote = receivedQuote;
    let checkMentions = receivedMentions;
    if (previous && connection.channel === "feishu") {
      const { replyToExternalId: parent, rootExternalId: root, chatId } = message;
      if (quote === undefined && parent) quote = this.receivedStamp(connection, parent, chatId);
      if (quote === undefined && root && root !== parent)
        quote = this.receivedStamp(connection, root, chatId);
      checkMentions ??= this.watchMentions(connection, message);
    }
    const run = () => {
      if (version !== this.sessionVersion(connection.id) || (checkMentions && !checkMentions()))
        return this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.session.changed"),
          message.externalId,
        );
      const expected = quote && typeof quote === "object" ? quote.posted : quote;
      return this.routeAndDeliver(connection.id, message, text, files, expected, checkMentions);
    };
    const next = previous ? previous.then(run) : run();
    if (!next) return;
    const input = `${connection.id}\u0000${message.externalId}`;
    if (connection.channel === "feishu")
      this.queuedInputs.set(input, { chatId: message.chatId, posted: null });
    const tracked: Promise<void> = next
      .catch((error: unknown) => this.deps.log("im route failed", describe(error)))
      .finally(() => {
        this.queuedInputs.delete(input);
        if (this.routeChains.get(key) === tracked) this.routeChains.delete(key);
      });
    this.routeChains.set(key, tracked);
  }

  private routeAndDeliver(
    connectionId: string,
    message: ImInbound,
    text: string,
    files: NonNullable<ImInbound["files"]>,
    quote?: string | null,
    checkMentions?: ImMentionCheck,
  ): Promise<void> | undefined {
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection || connection.status === "paused") return undefined;
    // 只回了一个数字：先当作选上一条文字菜单（选房间、选对象），不去猜房间
    if (
      !files.length &&
      !message.replyToExternalId &&
      !message.rootExternalId &&
      !(connection.channel === "feishu" && message.threadId) &&
      /^\d{1,2}$/.test(text)
    ) {
      const owner = this.ownerOf(connection);
      if (owner && this.pickFromTextMenu(connection, owner, message, Number(text)))
        return undefined;
    }
    const decided = this.decideRoom(connection, message, text, files, quote);
    if (!decided) return undefined;
    const version = this.sessionVersion(connection.id);
    const deliver = (decision: RouteDecision) => {
      if (
        version !== this.sessionVersion(connection.id) ||
        (checkMentions && !checkMentions(decision))
      )
        return this.reply(
          connection,
          message.chatId,
          this.t(connection, "im.session.changed"),
          message.externalId,
        );
      this.deliverRouted(connectionId, message, files, decision);
    };
    if (decided instanceof Promise) {
      // 可能已经等过补读或前一条选房，沿用第一次收到消息时的成员身份。
      checkMentions ??= this.watchMentions(connection, message);
      return decided.then((decision) => {
        if (connection.channel === "feishu" && this.quoteExpired(connection, message, quote))
          return this.reply(
            connection,
            message.chatId,
            this.t(connection, "im.session.quote"),
            message.externalId,
          );
        deliver(decision);
      });
    }
    deliver(decided);
    return undefined;
  }

  private directive(connection: StoredConnection, text: string) {
    return parseDirective(
      text,
      this.routeRooms(connection),
      connection.roomId,
      this.deps
        .participants(connection.roomId)
        .filter((participant) => participant.type === "human")
        .map((participant) => participant.username),
    );
  }

  /**
   * 按优先级定房间：开头写的去处 > 引用了哪条 > 智能分配（最近在聊的房间、小模型、关键词）> 当前房间。
   * 已经处理掉的（只写了 #房间 就切过去、对上几个房间要人选）返回 undefined
   */
  private decideRoom(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    files: NonNullable<ImInbound["files"]>,
    quote?: string | null,
  ): RouteDecision | Promise<RouteDecision> | undefined {
    const current = connection.roomId;
    let missing: RouteDecision["missing"];
    const feishu = connection.channel === "feishu" && message.chatType === "p2p";
    const parent =
      feishu && message.replyToExternalId
        ? this.sessionOfCard(connection, message.replyToExternalId)
        : undefined;
    const source =
      parent ??
      (feishu && message.rootExternalId && message.rootExternalId !== message.replyToExternalId
        ? this.sessionOfCard(connection, message.rootExternalId)
        : undefined);
    // 已知话题根不能证明本次直接引用的父消息也属于它。只接受确实读到的外部材料。
    const unknown = message.replyToExternalId ?? message.rootExternalId;
    const unknownPush =
      feishu &&
      ((message.threadId && !source) ||
        (unknown &&
          !(message.replyToExternalId ? parent : source) &&
          (!message.context ||
            message.context.unavailable ||
            !message.context.items.some(
              (item) =>
                item.externalId === unknown &&
                item.relation !== "thread" &&
                !item.fromSelf &&
                !item.unavailable &&
                item.text.trim(),
            ))));
    if (
      unknownPush ||
      source === "ambiguous" ||
      (source &&
        (!this.liveRoom(source.roomId) ||
          !this.ownerOf(connection, source.roomId) ||
          !this.validSession(source)))
    ) {
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          unknownPush || source === "ambiguous" ? "im.session.quote" : "im.session.missing",
        ),
        message.externalId,
      );
      return undefined;
    }
    if (feishu && this.quoteExpired(connection, message, quote)) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.session.quote"),
        message.externalId,
      );
      return undefined;
    }
    if (text && /^[#＃@＠]/u.test(text.trimStart())) {
      const directive = this.directive(connection, text);
      if (directive.kind === "room" || directive.kind === "agent") {
        // 只写了「#房间」、没有内容：就是要切过去
        if (directive.kind === "room" && !directive.content && !files.length) {
          const failure = this.switchRoom(connection, directive.roomId);
          this.replySwitched(connection, message, failure);
          return undefined;
        }
        if (source && directive.roomId === source.roomId)
          return { ...source, text: directive.content, how: "reply" };
        return { roomId: directive.roomId, text: directive.content, how: "directive" };
      }
      if (directive.kind === "ambiguous") {
        this.askWhichRoom(connection, message, files, directive, source);
        return undefined;
      }
      if (directive.kind === "missing")
        missing = { sigil: directive.sigil, token: directive.token };
    }
    // 引用回复了推送（卡片、文字、文件）或自己发过的消息：进那条所在的房间；
    // 在话题里接着说（回复的是话题里别的消息、或 Hive 不认得那条）就看话题最开始那条
    if (source) return { ...source, text, how: "reply", ...(missing ? { missing } : {}) };
    const quoted = feishu
      ? undefined
      : ((message.replyToExternalId
          ? this.roomOfReply(connection, message.replyToExternalId)
          : undefined) ??
        (message.rootExternalId && message.rootExternalId !== message.replyToExternalId
          ? this.roomOfReply(connection, message.rootExternalId)
          : undefined));
    if (quoted) return { roomId: quoted, text, how: "reply", ...(missing ? { missing } : {}) };
    const stay: RouteDecision = { roomId: current, text, how: "current" };
    if (missing) return { ...stay, missing };
    if (message.chatType !== "p2p" || !this.autoRouteOn(connection)) return stay;
    const sticky = this.stickyRoom(connection);
    // 「好」「继续」「1」这种短消息、只发了图片文件的，不猜
    const guessable = text.trim().length >= MIN_GUESS_LENGTH;
    const rooms = guessable ? this.routeRooms(connection) : [];
    if (sticky) {
      // 一直在和某个房间说话：留在那里，不问小模型；只有消息里直接写到了别的房间（房间名、只在那里的 Agent）才换
      const named = rooms.length >= 2 ? keywordGuess(text, rooms, sticky) : undefined;
      if (named && named.roomId !== current)
        return { roomId: named.roomId, text, how: "auto", guess: named };
      if (named) return stay;
      return { roomId: sticky, text, how: sticky === current ? "current" : "sticky" };
    }
    if (!guessable || rooms.length < 2) return stay;
    const pick = (guess: RoomGuess | "unsure" | undefined): RouteDecision =>
      guess &&
      guess !== "unsure" &&
      guess.confidence >= AUTO_ROUTE_CONFIDENCE &&
      guess.roomId !== current &&
      rooms.some((room) => room.id === guess.roomId)
        ? { roomId: guess.roomId, text, how: "auto", guess }
        : stay;
    const guessed = this.guessRoom(connection, message, text, rooms);
    return guessed instanceof Promise ? guessed.then(pick) : pick(guessed);
  }

  /** 定好房间后以那个房间里的房主身份发进去（不改连接的当前房间） */
  private deliverRouted(
    connectionId: string,
    message: ImInbound,
    files: NonNullable<ImInbound["files"]>,
    decision: RouteDecision,
    clientMessageId?: string,
  ): InboundResult {
    const connection = this.deps.store.getConnection(connectionId);
    if (!connection || connection.status === "paused") return;
    const privateFeishu = connection.channel === "feishu" && message.chatType === "p2p";
    const sessionId = privateFeishu
      ? (decision.sessionId ?? this.selectedSession(connection, decision.roomId))
      : undefined;
    if (
      sessionId &&
      (!this.liveRoom(decision.roomId) ||
        !this.validSession({ roomId: decision.roomId, sessionId }))
    ) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.session.missing"),
        message.externalId,
      );
      return;
    }
    const room = this.liveRoom(decision.roomId) ? decision.roomId : connection.roomId;
    const scoped = room === connection.roomId ? connection : { ...connection, roomId: room };
    const owner = this.ownerOf(scoped);
    if (!owner) {
      this.reply(
        connection,
        message.chatId,
        this.t(connection, "im.inbound.ownerMissing", {
          room: scoped.roomId,
          owner: connection.ownerName,
        }),
        message.externalId,
      );
      return;
    }
    if (message.chatType === "p2p") {
      if (this.routeNotes.size > 200) this.routeNotes.clear();
      this.routeNotes.set(`${connection.id}\u0000${message.externalId}`, {
        home: connection.roomId,
        version: this.sessionVersion(connection.id),
        how: decision.how,
        files,
        ...(decision.missing ? { missing: decision.missing } : {}),
      });
    }
    // 第 3 层（粘住的房间、关键词、小模型）分到别的房间的：房间是猜的。
    // 开头写的去处、引用的推送、改投时人选的房间不算猜，作答规则照旧
    const guessed = room !== connection.roomId && ["auto", "sticky"].includes(decision.how);
    return this.deliverInbound(scoped, message, owner, decision.text, files, {
      ...(sessionId ? { sessionId } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(guessed ? { guessed } : {}),
      ...(privateFeishu && decision.pickedTarget !== undefined
        ? { skipRecent: true, pickedTarget: decision.pickedTarget }
        : {}),
    });
  }

  /** 房主能去的房间：在里面、没归档；带上 Agent 名，问小模型时再带工作区、最近几条 */
  private routeRooms(connection: StoredConnection, detail = false): RouteRoom[] {
    return this.memberRooms(connection).map((room) => {
      const info = this.deps.getRoom(room.id);
      const lastActivity = info?.lastActivityAt ? Date.parse(info.lastActivityAt) : NaN;
      return {
        id: room.id,
        name: room.name,
        agents: this.agentNames(room.id),
        ...(info?.workspace ? { workspace: info.workspace } : {}),
        ...(info?.branch ? { branch: info.branch } : {}),
        ...(Number.isFinite(lastActivity) ? { lastActivityAt: lastActivity } : {}),
        ...(detail ? { recent: this.recentSnippets(room.id) } : {}),
      };
    });
  }

  /** 房间最近几条人和 Agent 说的话（一行摘要）：给小模型看这个房间在聊什么 */
  private recentSnippets(roomId: string): string[] {
    return (this.deps.recentMessages?.(roomId, 12) ?? [])
      .filter(
        (message) =>
          !message.deletedAt &&
          message.content.trim() &&
          message.kind !== "notice" &&
          message.kind !== "topic" &&
          message.kind !== "progress",
      )
      .slice(-3)
      .map((message) => `${message.senderName}: ${oneLine(message.content, 80)}`);
  }

  /** 引用回复的那条属于哪个房间：要房间还在、房主在里面 */
  private roomOfReply(connection: StoredConnection, externalId: string): string | undefined {
    const roomId = this.roomOfCard(connection, externalId);
    if (!roomId || !this.liveRoom(roomId) || !this.ownerOf(connection, roomId)) return undefined;
    return roomId;
  }

  /** 最近 STICKY_MS 内一直在和哪个房间说话（发过消息、切过去） */
  private stickyRoom(connection: StoredConnection): string | undefined {
    try {
      const raw = this.deps.store.kvGet(connection.id, STICKY_KEY);
      const sticky = raw ? (JSON.parse(raw) as { roomId?: unknown; at?: unknown }) : undefined;
      if (typeof sticky?.roomId !== "string" || typeof sticky.at !== "number") return undefined;
      if (this.now() - sticky.at > STICKY_MS) return undefined;
      return this.liveRoom(sticky.roomId) && this.ownerOf(connection, sticky.roomId)
        ? sticky.roomId
        : undefined;
    } catch {
      return undefined;
    }
  }

  private rememberRoom(connection: StoredConnection, roomId: string): void {
    this.deps.store.kvSet(connection.id, STICKY_KEY, JSON.stringify({ roomId, at: this.now() }));
  }

  /**
   * 智能分配的判断：有小模型就问它（限时，超时、失败退回关键词匹配；连续失败几次先歇一阵），没有就只用关键词
   */
  private guessRoom(
    connection: StoredConnection,
    message: ImInbound,
    text: string,
    rooms: RouteRoom[],
  ): RoomGuess | "unsure" | undefined | Promise<RoomGuess | "unsure" | undefined> {
    const fallback = () => keywordGuess(text, rooms, connection.roomId);
    const guesser = this.deps.guessRoom;
    if (!guesser || this.now() < this.guessPausedUntil) return fallback();
    const input: RoomGuessInput = {
      text,
      currentRoomId: connection.roomId,
      rooms: rooms.map((room) => ({ ...room, recent: this.recentSnippets(room.id) })),
      pushes: this.recentPushes(connection, message.chatId),
    };
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.deps.guessTimeoutMs ?? GUESS_TIMEOUT_MS,
    );
    timer.unref?.();
    const failed = () => {
      this.guessFailures += 1;
      if (this.guessFailures >= GUESS_MAX_FAILURES) {
        this.guessFailures = 0;
        this.guessPausedUntil = this.now() + GUESS_PAUSE_MS;
        this.deps.log("im auto-route: local model unavailable, using keyword matching for a while");
      }
      return fallback();
    };
    return guesser(input, controller.signal).then(
      (guess) => {
        clearTimeout(timer);
        if (guess === undefined) return failed();
        this.guessFailures = 0;
        return guess;
      },
      () => {
        clearTimeout(timer);
        return failed();
      },
    );
  }

  /** 最近半小时推到这个会话的几条：属于哪个房间、多久以前、摘要 */
  private recentPushes(connection: StoredConnection, chatId: string): RoomGuessInput["pushes"] {
    const since = this.now() - 30 * 60_000;
    return this.deps.store
      .recentSent(connection.id, [chatId, `${USER_TARGET}${connection.ownerActorId}`], since, 8)
      .flatMap((delivery) => {
        const roomId = delivery.externalId
          ? this.roomOfCard(connection, delivery.externalId)
          : undefined;
        if (!roomId) return [];
        const at = Date.parse(delivery.createdAt ?? "");
        // 推的是提问：标出来，小模型不该因为「刚推来一条提问」就往那个房间分
        const question =
          delivery.rich?.tone === "question" ||
          (delivery.messageId
            ? this.deps.getMessage(delivery.messageId)?.kind === "question"
            : false);
        return [
          {
            roomId,
            minutesAgo: Number.isFinite(at)
              ? Math.max(0, Math.round((this.now() - at) / 60_000))
              : 0,
            summary: oneLine(delivery.rich?.summary ?? delivery.text, 80),
            ...(question ? { question: true } : {}),
          },
        ];
      });
  }

  /**
   * 发进房间之后：记下这次在和哪个房间说话（粘性）；自动分过去、或按粘性留在别的房间的，记下原消息供「改投」；
   * 写了对不上的去处，回一句没找到。返回怎么定的房间（afterInbound 据此给提示）
   */
  private settleRoute(
    connection: StoredConnection,
    message: ImInbound,
    posted: ChatMessage,
    notAnswer = false,
  ): RouteNote | undefined {
    const key = `${connection.id}\u0000${message.externalId}`;
    const note = this.routeNotes.get(key);
    if (!note) return undefined;
    this.routeNotes.delete(key);
    if (
      connection.channel !== "feishu" ||
      (note.how !== "reply" && note.version === this.sessionVersion(connection.id))
    )
      this.rememberRoom(connection, posted.roomId);
    if (posted.roomId !== note.home && ["auto", "sticky", "reroute"].includes(note.how)) {
      this.saveReroute(connection, posted.id, {
        home: note.home,
        how: note.how,
        at: this.now(),
        inbound: { ...message, files: note.files },
        ...(notAnswer ? { notAnswer: true as const } : {}),
      });
    }
    return note;
  }

  /** 自动分配、改投留下的原消息（新的在前，最多 REROUTE_MAX 条、REROUTE_TTL_MS 内） */
  private reroutes(connection: StoredConnection): Record<string, RerouteEntry> {
    try {
      const parsed = JSON.parse(this.deps.store.kvGet(connection.id, REROUTE_KEY) ?? "{}");
      return parsed && typeof parsed === "object" ? (parsed as Record<string, RerouteEntry>) : {};
    } catch {
      return {};
    }
  }

  private rerouteOf(connection: StoredConnection, messageId: string): RerouteEntry | undefined {
    const entry = this.reroutes(connection)[messageId];
    return entry && this.now() - entry.at <= REROUTE_TTL_MS ? entry : undefined;
  }

  private saveReroute(
    connection: StoredConnection,
    messageId: string,
    entry: RerouteEntry | undefined,
  ): void {
    const entries = Object.entries(this.reroutes(connection)).filter(
      ([id, item]) => id !== messageId && this.now() - item.at <= REROUTE_TTL_MS,
    );
    const next = Object.fromEntries(
      [...(entry ? [[messageId, entry] as const] : []), ...entries]
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, REROUTE_MAX),
    );
    if (Object.keys(next).length) {
      this.deps.store.kvSet(connection.id, REROUTE_KEY, JSON.stringify(next));
    } else this.deps.store.kvDelete(connection.id, REROUTE_KEY);
  }

  /**
   * 发进房间后的提示：写了对不上的去处、自动分到了别的房间（没有进度卡片时才单独说）。
   * notAnswer：那个房间有提问在等回答、这条没当成回答——粘住的房间平时不提示，这时也说一声
   */
  private routeHint(
    connection: StoredConnection,
    message: ImInbound,
    posted: ChatMessage,
    note: RouteNote | undefined,
    taskCard: boolean,
    notAnswer = false,
  ): boolean {
    if (!note) return false;
    const room = this.destination(connection, posted.roomId, posted.sessionId);
    if (note.missing) {
      this.reply(
        connection,
        message.chatId,
        this.t(
          connection,
          note.missing.sigil === "#" ? "im.route.missingRoom" : "im.route.missingAgent",
          { token: note.missing.token, room },
        ),
        message.externalId,
        posted.roomId,
        posted.sessionId,
        message.externalId,
      );
      return true;
    }
    if ((note.how !== "auto" && !notAnswer) || taskCard) return false;
    const notAnswerText = notAnswer ? this.t(connection, "im.route.notAnswer", { room }) : "";
    // 自动分过去、又没有进度卡片：说一声去了哪，能点的连接附「改投」
    if (this.cardsEnabled(connection)) {
      const title = this.t(connection, "im.route.autoTitle", { room });
      this.enqueueCard(
        connection,
        message.chatId,
        "route",
        message.externalId,
        {
          title,
          room,
          source: { roomId: posted.roomId, sessionId: posted.sessionId ?? "main" },
          tone: "reply",
          body: `> ${plain(oneLine(posted.content, 120))}`,
          note: [notAnswerText, this.t(connection, "im.route.autoNote")].filter(Boolean).join("\n"),
          actions: [
            {
              label: this.t(connection, "im.route.button"),
              value: { do: "reroute", message: posted.id },
              style: "default",
            },
          ],
          summary: title,
        },
        posted.roomId,
      );
      return true;
    }
    this.reply(
      connection,
      message.chatId,
      [this.t(connection, "im.route.autoText", { room }), notAnswerText].filter(Boolean).join("\n"),
      message.externalId,
      posted.roomId,
      posted.sessionId,
      message.externalId,
    );
    return true;
  }

  /** #前缀 对上几个房间、@Agent 在几个房间里：记下这条，让人点一个房间（文字渠道直接说清有哪几个） */
  private askWhichRoom(
    connection: StoredConnection,
    message: ImInbound,
    files: NonNullable<ImInbound["files"]>,
    directive: Extract<Directive, { kind: "ambiguous" }>,
    source?: SessionRef,
  ): void {
    const say = (text: string) => this.reply(connection, message.chatId, text, message.externalId);
    const token = `${directive.sigil}${directive.token}`;
    if (directive.agents?.length) {
      say(
        this.t(connection, "im.route.ambiguousAgents", {
          token,
          names: directive.agents.join(this.t(connection, "im.sep.list")),
        }),
      );
      return;
    }
    const names = directive.roomIds.map((id) => this.roomName(id));
    if (!this.cardsEnabled(connection)) {
      say(
        this.t(connection, "im.route.ambiguousRooms", {
          token,
          rooms: names.join(this.t(connection, "im.sep.list")),
        }),
      );
      return;
    }
    const id = digest(`${connection.id}:${message.externalId}:route`).slice(0, 16);
    const picks = this.routePicks(connection);
    const sessions = directive.roomIds.map((roomId) => ({
      roomId,
      sessionId:
        roomId === source?.roomId ? source.sessionId : this.selectedSession(connection, roomId),
      ...this.pickerRecipient(connection, roomId, directive.content),
    }));
    picks[id] = {
      sessions,
      at: this.now(),
      content: directive.content,
      inbound: { ...message, files },
      quote: source && this.quoteStamp(connection, message),
    };
    this.saveRoutePicks(connection, picks);
    const title = this.t(connection, "im.route.pickTitle", { token });
    this.enqueueCard(connection, message.chatId, `route-pick:${id}`, message.externalId, {
      title,
      tone: "question",
      body: `> ${plain(oneLine(message.text, 120))}`,
      picker: true,
      actions: sessions.map(({ roomId, sessionId }, index) => ({
        label: this.destination(connection, roomId, sessionId),
        value: { do: "route_pick", id, room: roomId },
        style: index === 0 ? ("primary" as const) : ("default" as const),
      })),
      note: directive.agent
        ? this.t(connection, "im.route.pickAgentNote", { name: directive.agent })
        : this.t(connection, "im.route.pickNote"),
      summary: title,
    });
  }

  private routePicks(connection: StoredConnection): Record<string, RoutePick> {
    try {
      const parsed = JSON.parse(this.deps.store.kvGet(connection.id, ROUTE_PICK_KEY) ?? "{}");
      return parsed && typeof parsed === "object" ? (parsed as Record<string, RoutePick>) : {};
    } catch {
      return {};
    }
  }

  private saveRoutePicks(connection: StoredConnection, picks: Record<string, RoutePick>): void {
    const kept = Object.entries(picks)
      .filter(([, pick]) => this.now() - pick.at <= TEXT_MENU_TTL_MS * 6)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 10);
    if (kept.length) {
      this.deps.store.kvSet(
        connection.id,
        ROUTE_PICK_KEY,
        JSON.stringify(Object.fromEntries(kept)),
      );
    } else this.deps.store.kvDelete(connection.id, ROUTE_PICK_KEY);
  }

  /** 终止本张选择卡，保留失败原因。改投还没有撤回原件，不改写原任务及其进度卡。 */
  private rejectPicker(
    connection: StoredConnection,
    card: SentDelivery,
    text: string,
  ): ImActionResult {
    const rich: ImRich = {
      title: this.t(connection, "im.route.receipt"),
      tone: "reply",
      summary: text,
      resolved: { ok: false, text },
    };
    this.deps.store.setRich(card.id, rich, text);
    return { toast: { type: "error", text }, rich };
  }

  /** 选房间卡片上点了一个：把挂起的那条发进去 */
  private routePickFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const id = action.value.id ?? "";
    const roomId = action.value.room ?? "";
    const picks = this.routePicks(connection);
    const pick = picks[id];
    if (!pick) {
      const card = this.deps.store.deliveryByExternal(connection.id, action.externalId)?.rich;
      const text = card?.resolved?.ok
        ? this.t(connection, "im.pick.alreadySent")
        : (card?.resolved?.text ??
          (card && !card.picker ? card.summary : this.t(connection, "im.pick.handled")));
      return { toast: { type: "info", text } };
    }
    const card = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (
      !card ||
      card.replyToExternalId !== pick.inbound.externalId ||
      !card.eventKey.startsWith("ui:route-pick:")
    )
      return { toast: { type: "error", text: this.t(connection, "im.botMenu.stale") } };
    // 首次点击就消费选择，包括校验未通过的情况。恢复旧会话不能让重试的回调突然发出消息。
    delete picks[id];
    this.saveRoutePicks(connection, picks);
    if (!this.liveRoom(roomId) || !this.ownerOf(connection, roomId))
      return this.rejectPicker(
        connection,
        card,
        this.t(connection, "im.room.notMember", { room: this.roomName(roomId) }),
      );
    const selected = pick.sessions?.find((item) => item.roomId === roomId);
    const sessionId = selected?.sessionId;
    if (!sessionId || !this.validSession({ roomId, sessionId }))
      return this.rejectPicker(connection, card, this.t(connection, "im.session.missing"));
    if (this.quoteExpired(connection, pick.inbound, pick.quote))
      return this.rejectPicker(connection, card, this.t(connection, "im.session.quote"));
    const pickedTarget = this.pickedTarget(roomId, selected.recipient);
    if (pickedTarget === undefined || selected.mentions !== this.mentionStamp(roomId, pick.content))
      return this.rejectPicker(connection, card, this.t(connection, "im.session.changed"));
    const { files = [], ...inbound } = pick.inbound;
    const result = this.deliverRouted(connection.id, inbound, files, {
      roomId,
      text: pick.content,
      sessionId,
      pickedTarget,
      how: pick.inbound.replyToExternalId || pick.inbound.rootExternalId ? "reply" : "directive",
    });
    return this.resolveRouteCards(
      connection,
      action,
      inbound.externalId,
      result,
      this.t(connection, "im.route.sentTo", {
        room: this.destination(connection, roomId, sessionId),
      }),
    );
  }

  /** 进度卡片、提示卡片上点「改投」：发一张选房间的卡片 */
  private reroutePicker(connection: StoredConnection, messageId: string): ImRich | undefined {
    const original = this.deps.getMessage(messageId);
    const entry = this.rerouteOf(connection, messageId);
    if (!original || original.deletedAt || !entry) return undefined;
    const recent = this.recentRooms(connection);
    const rooms = this.memberRooms(connection).filter((room) => room.id !== original.roomId);
    const rank = (room: { id: string }) => {
      if (room.id === entry.home) return 0;
      const index = recent.indexOf(room.id);
      return index >= 0 ? 1 + index / 100 : 2;
    };
    const { shown, rest } = splitPicker(
      rooms,
      [...rooms].sort((a, b) => rank(a) - rank(b)),
      PICKER_INLINE,
    );
    const action = (room: { id: string; name: string }) => ({
      label: this.destination(connection, room.id, this.selectedSession(connection, room.id)),
      value: {
        do: "reroute_to",
        message: messageId,
        room: room.id,
        session: this.selectedSession(connection, room.id),
      },
      style: room.id === entry.home ? ("primary" as const) : ("default" as const),
    });
    const title = this.t(connection, "im.route.rerouteTitle");
    return {
      title,
      rerouteRecipients: Object.fromEntries(
        rooms.map((room) => [
          room.id,
          this.pickerRecipient(connection, room.id, entry.inbound.text.trim()),
        ]),
      ),
      subtitle: this.t(connection, "im.route.rerouteFrom", {
        room: this.roomName(original.roomId),
      }),
      tone: "question",
      body: `> ${plain(oneLine(original.content, 120))}`,
      picker: true,
      actions: shown.map(action),
      ...(rest.length
        ? {
            more: {
              placeholder: this.t(connection, "im.rooms.more", { count: rest.length }),
              actions: rest.map(action),
            },
          }
        : {}),
      note: this.t(connection, "im.route.rerouteNote"),
      summary: title,
    };
  }

  /**
   * 改投：撤回原房间里那条（一并停掉它派出的任务），按原样发到选中的房间；
   * 原来的进度卡片标上「已改投」，IM 里那条以后对应新房间里的消息
   */
  private rerouteFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const messageId = action.value.message ?? "";
    const roomId = action.value.room ?? "";
    const card = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (
      card?.eventKey.startsWith("ui:reroute:") &&
      card.rich &&
      !card.rich.picker &&
      !card.rich.resolved?.ok
    )
      return { toast: { type: "info", text: card.rich.resolved?.text ?? card.rich.summary } };
    const entry = this.rerouteOf(connection, messageId);
    const original = this.deps.getMessage(messageId);
    if (!entry || !original || original.deletedAt || !this.deps.recall) {
      return { toast: { type: "info", text: t("im.route.expired") } };
    }
    if (!card?.eventKey.startsWith("ui:reroute:"))
      return { toast: { type: "error", text: t("im.botMenu.stale") } };
    const option = [...(card.rich?.actions ?? []), ...(card.rich?.more?.actions ?? [])].find(
      ({ value }) => value.message === messageId && value.room === roomId,
    );
    if (!option) return this.rejectPicker(connection, card, t("im.botMenu.stale"));
    if (roomId === original.roomId)
      return this.rejectPicker(connection, card, t("im.route.sameRoom"));
    if (!this.liveRoom(roomId) || !this.ownerOf(connection, roomId))
      return this.rejectPicker(
        connection,
        card,
        t("im.room.notMember", { room: this.roomName(roomId) }),
      );
    const sessionId = option.value.session;
    if (!sessionId || !this.validSession({ roomId, sessionId }))
      return this.rejectPicker(connection, card, t("im.session.missing"));
    const saved = card.rich?.rerouteRecipients?.[roomId] ?? option.value;
    const pickedTarget = this.pickedTarget(roomId, saved.recipient);
    if (
      pickedTarget === undefined ||
      saved.mentions !== this.mentionStamp(roomId, entry.inbound.text.trim())
    )
      return this.rejectPicker(connection, card, t("im.session.changed"));
    const from = this.ownerOf(connection, original.roomId);
    if (!from) return this.rejectPicker(connection, card, t("im.route.expired"));
    // 先断开 IM 消息和原消息的对应：撤回引起的任务变化不再去动表情和进度卡片
    const oldCards = this.deps.store
      .cardsForInput(connection.id, entry.inbound.externalId)
      .filter((card) => this.isRouteCard(connection, card));
    this.deps.store.unlink(messageId, connection.id);
    try {
      this.deps.recall(from, messageId);
    } catch (error) {
      this.deps.store.link({
        messageId,
        connectionId: connection.id,
        chatId: entry.inbound.chatId,
        externalId: entry.inbound.externalId,
        direction: "in",
      });
      return this.rejectPicker(connection, card, describe(error, this.localeOf(connection)));
    }
    this.saveReroute(connection, messageId, undefined);
    const { files = [], ...inbound } = entry.inbound;
    const result = this.deliverRouted(
      connection.id,
      inbound,
      files,
      { roomId, sessionId, pickedTarget, text: inbound.text.trim(), how: "reroute" },
      `im-${digest(`${connection.id}:${inbound.externalId}:${roomId}:${this.now()}`)}`,
    );
    const moved = t("im.route.moved", { room: this.destination(connection, roomId, sessionId) });
    return this.resolveRouteCards(connection, action, inbound.externalId, result, moved, {
      related: oldCards,
      moved: true,
    });
  }

  /** 先前的进度请求可能还在网络中，不能让它比「已改投」更晚生效。 */
  private updateRouteCard(connection: StoredConnection, card: SentDelivery, rich: ImRich): void {
    const externalId = card.externalId;
    if (card.status !== "sent" || !externalId) return;
    const patch = async () => {
      if (this.closed) return;
      const transport = this.transports.get(connection.id);
      await transport?.updateRich?.(externalId, this.forChat(connection, card.chatId, rich));
    };
    const previous = this.routeUpdates.get(card.id);
    const update = (previous ? previous.then(patch) : patch())
      .catch((error: unknown) =>
        this.deps.log(
          card.eventKey.startsWith("task:")
            ? "im task card update failed"
            : "im route card update failed",
          error,
        ),
      )
      .finally(() => {
        if (this.routeUpdates.get(card.id) === update) this.routeUpdates.delete(card.id);
      });
    this.routeUpdates.set(card.id, update);
  }

  /** 选人、选房和改投都以实际入库结果为准。附件异步完成后，更新选择卡以及改投前的所有回执。 */
  private resolveRouteCards(
    connection: StoredConnection,
    action: ImAction | undefined,
    inputId: string,
    result: InboundResult,
    success: string | ((posted: ChatMessage) => string),
    {
      toast,
      moved = false,
      related = [],
    }: { toast?: string; moved?: boolean; related?: SentDelivery[] } = {},
  ): ImActionResult {
    const clicked = action && this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const cards = [...related];
    if (clicked) cards.push(clicked);
    const update = (rich: ImRich, asyncUpdate: boolean) => {
      for (const card of cards) {
        this.deps.store.setRouteResult(card, inputId, rich);
        if (card !== clicked || asyncUpdate) this.updateRouteCard(connection, card, rich);
      }
    };
    if (result === WAITING_FOR_AGENT) {
      const text = this.t(
        connection,
        this.cardsEnabled(connection) ? "im.session.selectAgent" : "im.pick.textHint",
      );
      // 第二步选人时会按原输入 ID 找回这些卡片，一起写入最终结果。
      update({ title: text, summary: text, tone: "question" }, true);
      return { toast: { type: "info", text } };
    }
    const finish = (posted: ChatMessage | undefined, asyncUpdate: boolean): ImActionResult => {
      const text = !posted
        ? this.t(connection, moved ? "im.route.moveFailed" : "im.session.notSent")
        : typeof success === "string"
          ? success
          : success(posted);
      const url = posted && this.cardUrl(connection, posted.roomId);
      // 重建结果，避免旧房间的操作按钮、网页链接和任务对象残留。
      const rich: ImRich = {
        title: this.t(connection, "im.route.receipt"),
        ...(url ? { link: { label: this.t(connection, "im.link.view"), url } } : {}),
        tone: "reply",
        summary: text,
        resolved: { text, ok: !!posted },
        ...(posted
          ? {
              source: { roomId: posted.roomId, sessionId: posted.sessionId ?? "main" },
              room: this.destination(connection, posted.roomId, posted.sessionId ?? "main"),
              subtitle: `#${posted.seq}`,
            }
          : {}),
      };
      update(rich, asyncUpdate);
      return {
        toast: posted ? { type: "success", text: toast ?? text } : { type: "warning", text },
        rich,
      };
    };
    if (!(result instanceof Promise)) return finish(result, false);
    // 回调只送提示。若同时返回「处理中」的卡片，飞书可能用它覆盖更早完成的异步更新。
    void result
      .then(
        (posted) => {
          if (!this.closed) finish(posted, true);
        },
        (error: unknown) => {
          this.deps.log("im attachment delivery failed", error);
          if (!this.closed) finish(undefined, true);
        },
      )
      .catch((error: unknown) => this.deps.log("im route result failed", error));
    const text = this.t(connection, "im.session.uploading");
    // 先记下处理中的状态，重放同一按钮时只提示进度，不提前报告成功。
    for (const card of cards)
      this.deps.store.setRouteResult(card, inputId, { title: text, summary: text, tone: "reply" });
    return { toast: { type: "info", text } };
  }

  /** 推到 IM 的东西不在当前房间：卡片标上「#房间名」、换成橙色，底部加「切到 #房间 继续」；文字前面加 [#房间名] */
  private markOtherRoom(
    connection: StoredConnection,
    roomId: string,
    item: { text: string; rich?: ImRich | undefined },
  ): { text: string; rich?: ImRich } {
    if (roomId === connection.roomId) {
      return { text: item.text, ...(item.rich ? { rich: item.rich } : {}) };
    }
    const name = this.roomName(roomId);
    const text = `${this.t(connection, "im.otherRoom.prefix", { room: name })} ${item.text}`;
    if (!item.rich) return { text };
    const goto = {
      label: this.t(connection, "im.button.gotoRoom", { room: name }),
      value: { do: "goto", room: roomId },
      style: "default" as const,
    };
    return {
      text,
      rich: {
        ...item.rich,
        otherRoom: { id: roomId, name },
        ...(this.cardsEnabled(connection)
          ? { actions: [...(item.rich.actions ?? []), goto] }
          : {
              note: [item.rich.note, this.t(connection, "im.otherRoom.textHint", { room: roomId })]
                .filter(Boolean)
                .join(this.t(connection, "im.sep.clause")),
            }),
      },
    };
  }

  /**
   * 只给旧卡片用：以前多于 4 张图的卡片底下有「‹ 1 / 3 ›」翻页按钮（回调 img_page），要我们的服务
   * 换图，服务一挂就翻不了。新卡片改成「还有 N 张图」折叠面板，不再生成这个按钮。
   * 旧卡片上点了翻页，就把这张卡片原地换成新排法：往后翻（page > 0）时面板直接展开，看到的就是后面的图；
   * 翻回第一页时收起。换过之后展开收起都由飞书客户端自己完成，不再经过服务
   */
  private imagePageFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (!delivery?.rich?.images?.length) {
      return { toast: { type: "info", text: this.t(connection, "im.card.imagesGone") } };
    }
    // 旧推送里记着的翻页字段已经没用了，换排法时去掉
    const rich: ImRich & { imagePager?: unknown; imagePage?: unknown } = { ...delivery.rich };
    delete rich.imagePager;
    delete rich.imagePage;
    delete rich.imagesExpanded;
    const wanted = Number.parseInt(action.value.page ?? "", 10);
    if (Number.isFinite(wanted) && wanted > 0) rich.imagesExpanded = true;
    this.deps.store.setRich(delivery.id, rich);
    return { rich };
  }

  /** 卡片上点「切到 #房间 继续」：连接的当前房间切过去，卡片保留内容、去掉这个按钮并注明已切换 */
  private gotoFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const roomId = action.value.room ?? "";
    const source = this.sessionOfCard(connection, action.externalId);
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (!this.ownerOf(connection, roomId))
      return {
        toast: {
          type: "error",
          text: this.t(connection, "im.room.notMember", { room: this.roomName(roomId) }),
        },
      };
    if (
      !source ||
      source === "ambiguous" ||
      source.roomId !== roomId ||
      (action.value.session && action.value.session !== source.sessionId) ||
      !this.validSession(source) ||
      !this.isPrivateChat(connection, delivery?.chatId ?? action.chatId)
    )
      return { toast: { type: "error", text: this.t(connection, "im.session.missing") } };
    const failure = this.switchRoom(connection, roomId);
    if (failure) return { toast: { type: "error", text: failure } };
    const current = this.deps.store.getConnection(connection.id) ?? connection;
    if (source.sessionId !== "main" || this.hasSessions(current))
      this.rememberSession(current, roomId, source.sessionId);
    const text = this.roomSwitchedText(current);
    if (this.deps.store.sharedExternal(connection.id, action.externalId))
      return { toast: { type: "success", text } };
    const base = delivery?.rich;
    if (!delivery || !base) return { toast: { type: "success", text } };
    // 底部那行：回复、进度卡片按切过去之后的房间和对象重写（withFooter），其它卡片写明已切换
    const rich: ImRich = {
      ...base,
      actions: (base.actions ?? []).filter((item) => item.value.do !== "goto"),
      ...(base.footerOf && base.footer ? {} : { footer: text }),
    };
    this.deps.store.setRich(delivery.id, rich);
    return { toast: { type: "success", text }, rich };
  }

  /**
   * 点了「继续问它」的那张卡片原地重画：底部那行跟着改成「直接打字就是接着问它」（见 withFooter）。
   * 合并推送的卡片上有好几条，不能换成其中一条，只弹提示
   */
  private followedCard(
    connection: StoredConnection,
    action: ImAction,
  ): Pick<ImActionResult, "rich"> {
    const delivery = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    if (!delivery?.rich?.footerOf || delivery.rich.resolved) return {};
    if (this.deps.store.sharedExternal(connection.id, action.externalId)) return {};
    return { rich: delivery.rich };
  }

  /** 这条调用最初是谁派的：沿委派链走到最上游 */
  private rootRequesterId(invocation: Invocation): string | undefined {
    const chain = this.deps.invocationAncestors(invocation.id);
    return (chain.at(-1) ?? invocation).requesterId;
  }

  /** 推送目标：由这个连接发起的回到原会话；其余一律发到房主私聊，不猜「最近说过话的会话」 */
  private target(connection: StoredConnection, origin?: { chatId: string; externalId?: string }) {
    if (origin) {
      return {
        chatId: origin.chatId,
        ...(origin.externalId && connection.channel === "feishu"
          ? { replyToExternalId: origin.externalId }
          : {}),
      };
    }
    return { chatId: `${USER_TARGET}${connection.ownerActorId}` };
  }

  private mentionsOwner(message: ChatMessage, connection: StoredConnection): boolean {
    const name = connection.ownerName.toLocaleLowerCase();
    return message.mentions.some((mention) => mention.toLocaleLowerCase() === name);
  }

  private enqueueMessage(
    connection: StoredConnection,
    message: ChatMessage,
    options: { batch?: boolean; check?: OutboxCheck } = {},
  ): void {
    const origin = this.privateOrigin(message, connection);
    const eventKey = `msg:${message.id}`;
    const created = this.deps.store.enqueue({
      connectionId: connection.id,
      eventKey,
      messageId: message.id,
      ...this.target(connection, origin),
      ...this.messagePayload(connection, message),
      ...(options.batch ? { batch: true } : {}),
      ...(options.check ? { check: options.check } : {}),
    });
    // 同一条消息已作为合并项排队：现在要求立即发（例如它就是房主任务的最终结果）
    if (!created && !options.batch) this.deps.store.promote(connection.id, eventKey);
  }

  /** 一条房间消息推到 IM 的内容：文字版和卡片，其他房间的标上「#房间」 */
  private messagePayload(
    connection: StoredConnection,
    message: ChatMessage,
  ): { text: string; rich?: ImRich } {
    const driver = this.deps.drivers[connection.channel];
    return this.markOtherRoom(connection, message.roomId, {
      text: this.format(connection, message, driver?.maxTextLength ?? 1800, [], true),
      rich: driver?.richTextLength
        ? this.richMessage(connection, message, driver.richTextLength)
        : undefined,
    });
  }

  /* ---------- 被冲上去的等人卡片：底部提示、重新放到下面（im-resurface.ts） ---------- */

  /** 连接 + 件 → 上次重新发到下面的时间：一分钟内不重发第二次 */
  private readonly resurfacedAt = new Map<string, number>();

  /**
   * 推出去的这张卡片还停着等房主亲自动手：提问还在等回答（没收回），或调用还是推送时的状态、
   * 且是被拦下等放行 / 中断等人决定（口径同网页的 waitsForHuman）
   */
  private waitsOnOwner(delivery: SentDelivery): boolean {
    const check = delivery.check;
    if (check?.kind === "question") {
      const question = this.deps.getMessage(check.messageId);
      return Boolean(
        question?.kind === "question" &&
        !question.withdrawn &&
        !question.deletedAt &&
        this.deps.isWaiting(question.id),
      );
    }
    if (check?.kind !== "invocation") return false;
    const invocation = this.deps.getInvocation(check.id);
    return Boolean(
      invocation &&
      !invocation.resolution &&
      !invocation.messageRecalled &&
      invocation.status === check.status &&
      invocation.attempts === check.attempts &&
      invocationWaitsForHuman(invocation),
    );
  }

  /** 房主私聊里还停着等人的卡片（每件一项，最早的在前），带上每件之后这个会话里又发了几条 */
  private waitingCards(connection: StoredConnection): WaitingCard[] {
    const known = new Map<string, boolean>();
    const inConversation = (chatId: string) => {
      let value = known.get(chatId);
      if (value === undefined) {
        value = this.isPrivateChat(connection, chatId);
        known.set(chatId, value);
      }
      return value;
    };
    const items = groupWaiting({
      rows: this.deps.store.waitingCards(
        connection.id,
        new Date(this.now() - RESURFACE_WINDOW_MS).toISOString(),
      ),
      root: (id) => this.deps.store.deliveryById(id),
      inConversation,
      waiting: (root) => this.waitsOnOwner(root),
    });
    if (!items.length) return [];
    const oldest = Math.min(...items.map((item) => Date.parse(item.live.createdAt ?? "") || 0));
    const marks = this.deps.store.sentMarks(
      connection.id,
      new Date(Math.max(0, oldest - RESURFACE_MARKS_MARGIN_MS)).toISOString(),
    );
    return countAfter(items, marks, inConversation);
  }

  /** 推送对应的房间：消息、调用、或推送上记的房间 */
  private deliveryRoom(delivery: SentDelivery): string | undefined {
    if (delivery.roomId) return delivery.roomId;
    if (delivery.messageId) return this.deps.getMessage(delivery.messageId)?.roomId;
    const check = delivery.check;
    if (check?.kind === "invocation") return this.deps.getInvocation(check.id)?.roomId;
    if (check?.kind === "question") return this.deps.getMessage(check.messageId)?.roomId;
    return undefined;
  }

  /**
   * 发往房主私聊的新卡片底部要不要加「还有 N 件等你处理」：这个会话里有还停着等人、之后又发了
   * RESURFACE_AFTER 条以上的卡片才加。正在发的这几件本身、排着副本的不算；进度卡片会原地刷新，不加
   */
  private pendingHint(
    connection: StoredConnection,
    chatId: string,
    sending: OutboxItem[],
  ): ImRich["pending"] | undefined {
    if (!this.isPrivateChat(connection, chatId)) return undefined;
    if (sending.some((item) => item.eventKey.startsWith("task:"))) return undefined;
    const sendingIds = new Set(sending.map((item) => item.copyOf ?? item.id));
    const items = this.waitingCards(connection);
    // 刚点了「放到下面」、后面还排着别的副本：提示留给最后一张，不在每张上重复
    if (items.some((item) => item.queued && !sendingIds.has(item.id))) return undefined;
    const buried = buriedForHint(items, sendingIds);
    if (!buried.length) return undefined;
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const first = buried[0]!;
    const hint =
      buried.length === 1 && first.live.rich
        ? t("im.resurface.hintOne", { title: cardTitle(first.live.rich) })
        : t("im.resurface.hint", { count: buried.length });
    const buttons = this.cardsEnabled(connection);
    // 一次放不完的（多于 RESURFACE_MAX 件，或这张就是放下来的最后一张、还剩几件）：也给个去网页看的入口
    const room =
      buried.length > RESURFACE_MAX || sending.some((item) => item.copyOf)
        ? this.deliveryRoom(first.root)
        : undefined;
    const url = room ? this.cardUrl(connection, room) : undefined;
    return {
      text: buttons ? hint : t("im.resurface.hintSend", { hint }),
      ...(buttons
        ? { action: { label: t("im.resurface.button"), value: { do: "resurface" } } }
        : {}),
      ...(url ? { link: { label: t("im.resurface.web"), url } } : {}),
    };
  }

  /**
   * 把房主私聊里被冲上去、还停着等人的卡片原样重新发到底部（最多 RESURFACE_MAX 件，最早的在前）。
   * 已经是最后一条、一分钟内刚发过的不发。副本和原卡片对应同一条提问 / 同一次调用；
   * 副本发出后原来那张改成「已移到下方」（见 moveOlderCopies）
   */
  private resurface(connection: StoredConnection): { moved: number; waiting: number } {
    const items = this.waitingCards(connection);
    const now = this.now();
    for (const [key, at] of this.resurfacedAt) {
      if (now - at >= RESURFACE_DEBOUNCE_MS) this.resurfacedAt.delete(key);
    }
    const due = dueForResurface(
      items,
      (id) => this.resurfacedAt.get(`${connection.id}:${id}`),
      now,
    );
    let moved = 0;
    for (const item of due) {
      const payload = this.cardPayload(connection, item.root) ?? {
        text: item.live.text,
        ...(item.live.rich ? { rich: item.live.rich } : {}),
      };
      // 它就是现在能点的那张：不带「已移到下方」
      const rich = payload.rich ? withoutMoved(payload.rich) : undefined;
      const created = this.deps.store.enqueue({
        connectionId: connection.id,
        // 和原卡片同前缀：调用提醒按前缀找已发出的卡片，副本一起随状态更新
        eventKey: `${item.root.eventKey}:re:${randomUUID()}`,
        ...(item.root.messageId ? { messageId: item.root.messageId } : {}),
        chatId: item.root.chatId,
        text: payload.text,
        ...(rich ? { rich } : {}),
        ...(item.root.check ? { check: item.root.check } : {}),
        ...(item.root.roomId ? { roomId: item.root.roomId } : {}),
        copyOf: item.id,
      });
      if (!created) continue;
      this.resurfacedAt.set(`${connection.id}:${item.id}`, now);
      moved += 1;
    }
    if (moved) this.schedulePump();
    return { moved, waiting: items.length };
  }

  /** 按现在的状态重新画一件的卡片（当前房间可能换了，其他房间的标记跟着变）；画不出来返回 undefined */
  private cardPayload(
    connection: StoredConnection,
    root: SentDelivery,
  ): { text: string; rich?: ImRich } | undefined {
    const check = root.check;
    if (check?.kind === "question") {
      const message = this.deps.getMessage(check.messageId);
      return message ? this.messagePayload(connection, message) : undefined;
    }
    if (check?.kind === "invocation") {
      const invocation = this.deps.getInvocation(check.id);
      if (!invocation) return undefined;
      return this.noticePayload(connection, invocation, this.deps.getMessage(invocation.messageId));
    }
    return undefined;
  }

  /** 卡片底部点了「放到下面」：重新发，回一句提示；点的这张去掉底部提示（发出时算的，点完就过时了） */
  private resurfaceFromCard(connection: StoredConnection, action: ImAction): ImActionResult {
    const result = this.resurface(connection);
    const text = this.t(
      connection,
      result.moved
        ? "im.resurface.done"
        : result.waiting
          ? "im.resurface.already"
          : "im.resurface.none",
    );
    const clicked = this.deps.store.deliveryByExternal(connection.id, action.externalId);
    const rich =
      clicked?.rich &&
      !clicked.rich.resolved &&
      !clicked.rich.moved &&
      !clicked.eventKey.startsWith("task:") &&
      !this.deps.store.sharedExternal(connection.id, action.externalId)
        ? clicked.rich
        : undefined;
    return {
      toast: { type: result.moved ? "success" : "info", text },
      ...(rich ? { rich } : {}),
    };
  }

  /**
   * 副本发出去了：同一件事更早的卡片（原卡片、之前的副本）原地改成「已移到下方」、收掉按钮，
   * 同一件事只留一张能点的。合并推送里的一节不改（那张卡片上还有别的条目）；没开卡片回调的连接改不了卡片
   */
  private moveOlderCopies(
    connection: StoredConnection,
    transport: ImTransport,
    copy: OutboxItem,
    externalId: string | undefined,
  ): void {
    if (!copy.copyOf || !transport.updateRich || !this.cardsEnabled(connection)) return;
    const text = this.t(connection, "im.resurface.moved");
    for (const older of this.deps.store.sentCopies(connection.id, copy.copyOf)) {
      if (older.id === copy.id || !older.externalId || older.externalId === externalId) continue;
      if (!older.rich || older.rich.resolved || older.rich.moved) continue;
      if (this.deps.store.sharedExternal(connection.id, older.externalId)) continue;
      const rich: ImRich = { ...older.rich, moved: { text } };
      this.deps.store.setRich(older.id, rich);
      void transport
        .updateRich(older.externalId, this.forChat(connection, older.chatId, rich))
        .catch((error: unknown) => {
          this.deps.log("im moved card update failed", error);
        });
    }
  }

  /* ---------- 其他设备管理 Server 所在电脑：通知与批准 ---------- */

  /** 每个房主 IM 账号一个连接（同一账号接了几个房间只推一次） */
  private ownerConnections(filter?: (connection: StoredConnection) => boolean) {
    const seen = new Set<string>();
    return this.deps.store.listConnections().filter((connection) => {
      if (connection.status === "paused" || (filter && !filter(connection))) return false;
      const key = `${connection.channel}:${connection.ownerActorId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** 房间、收件人和提醒编号都按私聊投递记录核对，不能用回调里传来的房间或当前选中的房间。 */
  private currentAttachmentSpace(connection: StoredConnection, item: OutboxItem) {
    const roomId = item.roomId;
    if (
      !roomId ||
      connection.channel !== "feishu" ||
      connection.status === "paused" ||
      item.chatId !== USER_TARGET + connection.ownerActorId ||
      !this.liveRoom(roomId) ||
      !this.ownerOf(connection, roomId) ||
      (connection.roomId !== roomId && this.scopeOf(connection) !== "all")
    )
      return;
    const space = this.deps.attachmentSpace?.snapshot(roomId);
    if (space?.notice && item.eventKey === "storage:" + space.notice.id) return space;
  }

  notifyAttachmentSpace(space: RoomAttachmentSpace): void {
    const { roomId, notice } = space;
    if (!notice) return;
    for (const connection of this.connectionsFor(roomId).push) {
      if (connection.channel !== "feishu" || !this.ownerOf(connection, roomId)) continue;
      const eventKey = "storage:" + notice.id;
      if (this.deps.store.deliveryByKey(connection.id, eventKey)) continue;
      const { text, rich } = attachmentCard(
        space,
        this.localeOf(connection),
        this.cardsEnabled(connection),
      );
      if (
        this.deps.store.enqueue({
          connectionId: connection.id,
          roomId,
          eventKey,
          chatId: USER_TARGET + connection.ownerActorId,
          text,
          ...(this.richCapable(connection) ? { rich } : {}),
        })
      )
        this.schedulePump();
    }
  }

  notifyWorktreeCleanup(batch: WorktreeCleanupBatch): void {
    if (batch.state === "expired") return;
    for (const connection of this.ownerConnections(
      (item) => item.ownerName === batch.ownerName && Boolean(this.ownerOf(item)),
    )) {
      const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
      const complete = batch.state === "completed";
      const count = complete
        ? (batch.results ?? []).filter((item) => item.removed).length
        : batch.items.length;
      const title = t(complete ? "im.worktree.completed" : "im.worktree.ready", { count });
      const body = complete
        ? (batch.results ?? [])
            .map(
              (item) =>
                `${item.path}: ${item.removed ? t("im.worktree.removed") : t("im.worktree.retained")}${item.error ? ` — ${item.error}` : ""}`,
            )
            .join("\n")
        : batch.items.map((item) => `${item.branch}\n${item.path}`).join("\n\n");
      const rows = complete ? (batch.results ?? []).length : batch.items.length;
      const rich: ImRich = {
        title,
        tone: "reply",
        ...(rows > WORKTREE_INLINE
          ? { details: [{ title: t("im.worktree.list", { count: rows }), body }] }
          : { body }),
        summary: title,
        note: t("im.worktree.safety"),
        ...(!complete && this.cardsEnabled(connection)
          ? {
              actions: [
                {
                  label: t("im.worktree.cleanAll"),
                  value: { do: "worktree_cleanup", batch: batch.id },
                  style: "primary" as const,
                },
              ],
            }
          : {}),
      };
      const url =
        this.deps.loginUrl?.(connection.id, batch.roomId) ?? this.deps.webUrl(batch.roomId);
      if (url) rich.link = { label: t("im.worktree.open"), url };
      const text = `${title}\n\n${body}\n\n${t("im.worktree.safety")}${!complete && !this.cardsEnabled(connection) ? `\n${t("im.worktree.command", { batch: batch.id })}` : ""}`;
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `worktree:${batch.id}:${batch.state}`,
        chatId: `${USER_TARGET}${connection.ownerActorId}`,
        text,
        rich,
      });
    }
    this.schedulePump();
  }

  /** 推一条文字到房主私聊（安全提醒等，不挂在任何房间消息上）；按每个连接的语言渲染 */
  notifyOwner(
    text: ImMessage | string,
    filter?: (connection: StoredConnection) => boolean,
  ): number {
    const targets = this.ownerConnections(filter);
    for (const connection of targets) {
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `notice:${randomUUID()}`,
        chatId: `${USER_TARGET}${connection.ownerActorId}`,
        text: plain(renderImMessage(this.localeOf(connection), text)),
      });
    }
    if (targets.length) this.schedulePump();
    return targets.length;
  }

  /**
   * 新邮件提醒推到这个房主的私聊：飞书是邮件卡片（底部按钮去网页看），微信是文字，
   * 都按连接的语言写、开头标上房间，不带写给 Agent 的那句
   */
  notifyOwnerMail(ownerName: string, room: { id: string; name: string }, mail: MailNotice): number {
    const targets = this.ownerConnections((connection) => connection.ownerName === ownerName);
    // 只有一封：卡片按钮「在网页看全文」直接打开这封的阅读视图；几封的照旧打开房间（卡片在那里逐封能看）
    const single = mail.mails.length === 1 && !mail.more ? mail.mails[0] : undefined;
    const query = single
      ? mailOpenQuery({
          mailbox: mail.mailbox,
          id: single.id,
          ...(mail.validity ? { validity: mail.validity } : {}),
        })
      : undefined;
    for (const connection of targets) {
      const locale = this.localeOf(connection);
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `notice:${randomUUID()}`,
        chatId: `${USER_TARGET}${connection.ownerActorId}`,
        text: mailNoticeText(locale, room.name, mail),
        ...(this.richCapable(connection)
          ? {
              rich: mailNoticeRich(
                locale,
                room.name,
                mail,
                this.cardUrl(connection, room.id, query),
              ),
            }
          : {}),
      });
    }
    if (targets.length) this.schedulePump();
    return targets.length;
  }

  /**
   * 别人的 Hive 上有人 @ 你（后台连接实时收到的，见 remote/links.ts）：推到房主自己的飞书私聊，返回推给了几个连接。
   * - 只推飞书：个人微信在你最后一次说话后只能推十条左右，别人房间的 @ 不占等你回答、等你放行的名额；
   * - 在任何档位都推：本机房间里 @ 房主的也是在每个档位都马上推（decideImDelivery 的 mentionsOwner）；
   * - 按「对方编号 + 消息 ID」去重：断线重连、本机重启都不推第二次；
   * - 卡片按钮打开本机网页的 `#@编号/房间?message=…`，带房主登录票（和别的卡片一样）；网页照点 @ 提醒的方式
   *   开对方页面（见网页 native-remote-view.ts 的 NATIVE_REMOTE_VIEW）；
   * - 正文是别人的聊天内容：发出去以后清掉，1 小时还没发出去的不再补发（ImStore 的 TRANSIENT_EVENT_PREFIX）
   */
  notifyOwnerRemoteMention(mention: RemoteMention, context: RemoteMentionContext): number {
    const targets = this.ownerConnections((connection) => connection.channel === "feishu");
    for (const connection of targets) {
      const locale = this.localeOf(connection);
      const url = this.cardUrl(connection, `@${mention.key}/${mention.roomId}`, {
        message: mention.messageId,
      });
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `${TRANSIENT_EVENT_PREFIX}${mention.key}:${mention.messageId}`,
        chatId: `${USER_TARGET}${connection.ownerActorId}`,
        text: remoteMentionText(locale, mention, context, url),
        ...(this.richCapable(connection)
          ? { rich: remoteMentionRich(locale, mention, context, url) }
          : {}),
      });
    }
    if (targets.length) this.schedulePump();
    return targets.length;
  }

  /** 那台别人的 Hive 不再连了（忘掉、身份结束）：排着还没发出去的 @ 推送删掉 */
  dropRemoteMentions(key: string): number {
    return this.deps.store.dropTransient(`${TRANSIENT_EVENT_PREFIX}${key}:`);
  }

  /** 房间里有新消息：按每个连接的档位决定推不推。调研正文附带紧随其后的提问所属调用。 */
  onMessageCreated(message: ChatMessage, beforeQuestion?: Invocation): void {
    // 群里没 @ 机器人、只同步进房间的消息：不推回任何 IM（群里本来就看得到），也不算回答了提问
    if (message.via?.passive) return;
    this.resetBotWakes(message);
    const { all, push } = this.connectionsFor(message.roomId);
    for (const connection of all) {
      // 提问被回答了：推出去的提问卡片（连同重新发到下面的副本）改成已回答；卡片上点的那张由回调自己更新
      if ((message.answer || message.replyToMessageId) && message.senderType === "human") {
        const clicked =
          this.answeringFromCard?.connectionId === connection.id
            ? this.answeringFromCard.externalId
            : undefined;
        this.settleQuestion(connection, message, clicked);
      }
    }
    for (const connection of push) {
      // 从这个连接发进来的消息不再推回去
      if (this.posting === connection.id) continue;
      // 群里发起的任务：由下面按群的档位推回群里，不再推房主私聊；权限申请例外，只有房主能批
      if (!message.approval && this.groupOrigin(connection, message)) continue;
      const decision = this.decide(connection, message, beforeQuestion);
      if (decision === "skip") {
        if (message.senderType === "agent") this.deps.store.countFiltered(connection.id);
        continue;
      }
      this.enqueueMessage(connection, message, {
        ...(decision === "batch" && !beforeQuestion ? { batch: true } : {}),
        ...(message.kind === "question"
          ? { check: { kind: "question" as const, messageId: message.id } }
          : {}),
      });
    }
    this.pushToGroups(message, Boolean(beforeQuestion));
    this.schedulePump();
  }

  /** 这条消息（沿 parent 链）是从这个连接绑定在消息所在房间的某个群里发起的 */
  private groupOrigin(
    connection: StoredConnection,
    message: Pick<ChatMessage, "id" | "roomId" | "parentMessageId">,
  ): { group: StoredGroup; externalId?: string } | undefined {
    const origin = this.originOf(message as ChatMessage, connection.id);
    if (!origin || this.isPrivateChat(connection, origin.chatId)) return undefined;
    const group = this.deps.store.getGroup(connection.id, origin.chatId);
    if (!group || this.boundRoom(group) !== message.roomId) return undefined;
    return { group, ...(origin.externalId ? { externalId: origin.externalId } : {}) };
  }

  /** 推房主私聊时的「源头」：只认私聊；从群里来的（包括已解绑的群）推私聊，不再发回群 */
  private privateOrigin(message: ChatMessage, connection: StoredConnection) {
    const origin = this.originOf(message, connection.id);
    return origin && this.isPrivateChat(connection, origin.chatId) ? origin : undefined;
  }

  /** 推送里 @ 发起人：房主或群里的访客（按 open_id，不按名字） */
  private requesterAt(
    connection: StoredConnection,
    roomId: string,
    requesterId: string | undefined,
  ): Array<{ id: string; name: string }> {
    if (!requesterId) return [];
    const participant = this.deps.participants(roomId).find((item) => item.id === requesterId);
    if (!participant) return [];
    const owner = this.ownerOf(connection, roomId);
    if (owner?.id === participant.id) {
      return [{ id: connection.ownerActorId, name: connection.ownerName }];
    }
    const guest = this.deps.store.guestByUsername(connection.id, roomId, participant.username);
    // 群里别的机器人（智能体）发起的不自动 @ 它：@ 了它就会叫醒它接着回，要不要接着问由 Agent 在正文里写 @ 决定
    if (!guest || this.isGroupBot(connection, guest.openId)) return [];
    return [{ id: guest.openId, name: guest.name }];
  }

  /** 按每个绑定群自己的档位推（和房主私聊档位无关）；去重规则见设计说明 */
  private pushToGroups(message: ChatMessage, beforeQuestion: boolean): void {
    if (message.senderType !== "agent") return;
    for (const group of this.deps.store.groupsOfRoom(message.roomId)) {
      const connection = this.requireConnection(group.connectionId);
      if (!connection || this.posting === connection.id || !this.liveRoom(message.roomId)) continue;
      const origin = this.groupOrigin(connection, message);
      const fromGroup = origin?.group.chatId === group.chatId;
      const parent = message.parentMessageId
        ? this.deps.getMessage(message.parentMessageId)
        : undefined;
      const decision = decideGroupDelivery(group.level, message, {
        fromGroup,
        pushedPrivately: Boolean(this.deps.store.deliveryByKey(connection.id, `msg:${message.id}`)),
        mentionsAgent: message.mentions.some(
          (name) => this.deps.findParticipant(message.roomId, name)?.type === "agent",
        ),
        parentSenderType: parent?.senderType,
        reportsBack: this.reportsBackMessage(message, parent),
      });
      if (decision === "skip") continue;
      // 调研正文之后的提问才 @ 发起人，避免连着提醒两次。
      const at =
        fromGroup && !beforeQuestion
          ? this.requesterAt(connection, message.roomId, this.requesterOf(message))
          : [];
      this.enqueueGroupMessage(connection, group, message, {
        // 群里发起的：和私聊用同一个去重键，同一条只推一个地方；其余的每个群各推一次
        eventKey: groupEventKey(group, message, fromGroup),
        ...(fromGroup && origin?.externalId ? { replyToExternalId: origin.externalId } : {}),
        at,
        batch: decision === "batch",
      });
    }
  }

  /** 一条房间消息推进一个群：和自动推送同一套文字、卡片（群里去掉登录票、本机路径和只有房主能点的按钮） */
  private enqueueGroupMessage(
    connection: StoredConnection,
    group: StoredGroup,
    message: ChatMessage,
    options: {
      eventKey: string;
      replyToExternalId?: string;
      at: Array<{ id: string; name: string }>;
      batch: boolean;
    },
  ): boolean {
    const view: StoredConnection = { ...connection, roomId: message.roomId };
    const driver = this.deps.drivers[connection.channel];
    const { at } = options;
    // 开头已经 @ 了的发起人，正文里的不再换成真 @（提问开头的「@发起人 ❓」照旧是字）
    const mentions = this.groupMentions(view, group, message).filter(
      (mention) => !at.some((user) => user.id === mention.id),
    );
    const rich = driver?.richTextLength
      ? this.richMessage(view, message, driver.richTextLength, mentions)
      : undefined;
    // 群聊不参与私聊的会话切换或合并分组。
    if (rich) delete rich.source;
    const queued = this.deps.store.enqueue({
      connectionId: connection.id,
      eventKey: options.eventKey,
      messageId: message.id,
      chatId: group.chatId,
      ...(options.replyToExternalId ? { replyToExternalId: options.replyToExternalId } : {}),
      text: `${at.map((user) => `${feishuTextAt(user)} `).join("")}${this.format(view, message, driver?.maxTextLength ?? 1800, mentions)}`,
      ...(rich ? { rich: at.length ? { ...rich, atUsers: at } : rich } : {}),
      ...(options.batch ? { batch: true } : {}),
      ...(message.kind === "question"
        ? { check: { kind: "question" as const, messageId: message.id } }
        : {}),
    });
    if (queued) this.rememberBotAsks(view, group.chatId, message, mentions);
    return queued;
  }

  /** 这个群里有人 @ 过、或说过话的别的机器人叫这个名字（不分大小写）：它的平台 ID 和名字 */
  private groupName(
    connection: StoredConnection,
    chatId: string,
    key: string,
  ): { id: string; name: string } | undefined {
    const raw = this.deps.store.kvGet(connection.id, `${GROUP_NAME_KEY}${chatId}:${key}`);
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as { id?: unknown; name?: unknown };
      return typeof value.id === "string" && typeof value.name === "string"
        ? { id: value.id, name: value.name }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Agent 在群里真 @ 了群成员：记下是谁 @ 的（每个群、每个成员只留最近一次）。
   * 对方若是群里别的机器人（智能体），之后它回复我们的消息或 @ 我们时，就唤醒这个 Agent 接着聊（见 wakeByBot）
   */
  private rememberBotAsks(
    connection: StoredConnection,
    chatId: string,
    message: ChatMessage,
    mentions: ImMention[],
  ): void {
    for (const mention of mentions) {
      if (mention.id === connection.ownerActorId) continue;
      const ask: BotAsk = { agent: message.senderName, roomId: message.roomId, at: this.now() };
      this.deps.store.kvSet(
        connection.id,
        `${BOT_ASK_KEY}${chatId}:${mention.id}`,
        JSON.stringify(ask),
      );
    }
  }

  /**
   * 推进群的这条 Agent 消息正文里，哪些 @名字 要变成飞书里真正的 @：对得上房主（名字或房间里的成员名），
   * 或这个房间记下的群成员（访客，包括群里说过话的别的机器人，按成员名或显示名，不分大小写）。
   * 对上房间里 Agent 的、@all、房主拒绝过的人都不算；代码、引号、引用行里的不算（和 Hive 认提及同一套规则）。
   * 只有飞书有群
   */
  private groupMentions(
    connection: StoredConnection,
    group: StoredGroup,
    message: ChatMessage,
  ): ImMention[] {
    if (connection.channel !== "feishu" || message.senderType !== "agent") return [];
    const tokens = [...new Set(parseMentions(message.content))];
    if (!tokens.length) return [];
    const owner = this.ownerOf(connection, message.roomId);
    const ownerNames = new Set(
      [connection.ownerName, owner?.username]
        .filter(Boolean)
        .map((name) => name!.toLocaleLowerCase()),
    );
    const guests = this.deps.store.guestsOfRoom(connection.id, message.roomId);
    // 对上的群成员（null：明确不算，比如房间里的 Agent、@all、被拒的人；undefined：没这个名字）
    const resolve = (token: string): ImMention | null | undefined => {
      const key = token.toLocaleLowerCase();
      if (key === "all" || key === "everyone") return null;
      if (this.deps.findParticipant(message.roomId, token)?.type === "agent") return null;
      if (ownerNames.has(key))
        return { id: connection.ownerActorId, name: connection.ownerName, token };
      const guest =
        guests.find((item) => item.username.toLocaleLowerCase() === key) ??
        guests.find((item) => item.name.toLocaleLowerCase() === key);
      const target = guest
        ? { id: guest.openId, name: guest.name }
        : this.groupName(connection, group.chatId, key);
      if (!target) return undefined;
      if (
        !target.id.replace(/[^\w-]/g, "") ||
        target.id === connection.ownerActorId ||
        this.deps.store.memberStatus(connection.id, group.chatId, target.id) === "denied"
      )
        return null;
      return { ...target, token };
    };
    const mentions = new Map<string, ImMention>();
    for (const token of tokens) {
      // 名字后面紧跟英文句点、连字符（@zwork.）：整个对不上时去掉再认一次
      const trimmed = trimMentionToken(token);
      for (const candidate of trimmed && trimmed !== token ? [token, trimmed] : [token]) {
        const mention = resolve(candidate);
        if (mention === null) break;
        if (mention) {
          mentions.set(mention.token.toLocaleLowerCase(), mention);
          break;
        }
      }
    }
    return [...mentions.values()];
  }

  /**
   * Agent 照房主要求把消息发进群（hive_message_send toImGroup）之前：房间绑定的群里至少有一个现在能发。
   * 没绑过、已解绑、机器人被移出、连接断了，都抛出说清原因的错，这时房间里也不发这条
   */
  checkGroupPost(roomId: string): void {
    const bound = this.liveRoom(roomId) ? this.deps.store.groupsOfRoom(roomId) : [];
    if (!bound.length) {
      const past = this.deps.store
        .groupsEverInRoom(roomId)
        .filter((group) => group.status !== "bound");
      if (past.length) {
        throw new HiveError(
          "IM_GROUP_UNBOUND",
          serverText("error.imGroupPost.unbound", {
            room: roomId,
            groups: past
              .slice(0, 3)
              .map((group) =>
                zhText(
                  serverText(
                    group.status === "removed"
                      ? "imGroupPost.groupRemoved"
                      : group.status === "unbound"
                        ? "imGroupPost.groupUnbound"
                        : "imGroupPost.groupPending",
                    { group: group.name },
                  ),
                ),
              )
              .join("、"),
          }),
        );
      }
      throw new HiveError("IM_GROUP_NONE", serverText("error.imGroupPost.none", { room: roomId }));
    }
    const usable = bound.filter((group) => this.groupPostBlocker(group) === undefined);
    if (!usable.length) {
      throw new HiveError(
        "IM_GROUP_OFFLINE",
        serverText("error.imGroupPost.offline", {
          reason: this.groupPostBlocker(bound[0]!)!,
        }),
      );
    }
  }

  /** 这个群现在为什么发不了（连接暂停、断开、在重连）；能发时返回 undefined */
  private groupPostBlocker(group: StoredGroup): string | undefined {
    const connection = this.deps.store.getConnection(group.connectionId);
    if (!connection) return zhText(serverText("imGroupPost.connectionGone"));
    if (connection.status === "connected" && this.transports.has(connection.id)) return undefined;
    return zhText(
      serverText(
        connection.status === "paused"
          ? "imGroupPost.connectionPaused"
          : "imGroupPost.connectionDown",
        { label: connection.label },
      ),
    );
  }

  /**
   * 把房间里的一条 Agent 消息推进房间绑定的每个群，不看群的推送档位，作为群里的新消息发（不回复哪条）。
   * 自动推送已经在推这条的（群里发起的任务的回复、room 档的合并推送）沿用那一条、改成马上发，同一条不在群里出现两次；
   * 用同一条消息再调一次（Agent 重试）：发出过的不再发，没发出的重新发。
   * 等第一次发送有结果（最多 waitMs），失败的不再自动重试——原因交还给 Agent，由它决定重发还是告诉人。
   * 每个群记一条审计
   */
  async postToGroups(
    message: ChatMessage,
    actor: { agent: string; requester: string },
    waitMs = GROUP_POST_WAIT_MS,
  ): Promise<ImGroupPostResult[]> {
    type Target = {
      group: StoredGroup;
      connection?: StoredConnection;
      eventKey?: string;
      result?: ImGroupPostResult;
    };
    const targets: Target[] = [];
    const groups = this.liveRoom(message.roomId)
      ? this.deps.store.groupsOfRoom(message.roomId)
      : [];
    for (const group of groups) {
      const blocker = this.groupPostBlocker(group);
      const connection = this.deps.store.getConnection(group.connectionId);
      if (blocker || !connection) {
        targets.push({
          group,
          ...(connection ? { connection } : {}),
          result: { group: group.name, status: "failed", error: blocker ?? "" },
        });
        continue;
      }
      const fromGroup = this.groupOrigin(connection, message)?.group.chatId === group.chatId;
      // 自动推送用过的键（群里发起的用 msg:，其余 g:群:msg:）；没推过的用 g:群:msg:，之后的自动推送也认这个键
      const keys = [
        ...(fromGroup ? [groupEventKey(group, message, true)] : []),
        groupEventKey(group, message, false),
      ];
      const existing = keys
        .map((key) => this.deps.store.deliveryByKey(connection.id, key))
        .find(Boolean);
      if (existing?.status === "sent") {
        targets.push({
          group,
          connection,
          result: { group: group.name, status: "already_sent" },
        });
      } else if (existing) {
        this.deps.store.sendNow(existing.id, this.now());
        targets.push({ group, connection, eventKey: existing.eventKey });
      } else {
        const eventKey = groupEventKey(group, message, false);
        this.enqueueGroupMessage(connection, group, message, { eventKey, at: [], batch: false });
        targets.push({ group, connection, eventKey });
      }
    }
    // 同一条不在群里和房主私聊各推一次：同一个机器人要把它发进群（或已经发过），还没发出的私聊推送就不发了
    const reaching = new Map(
      targets.flatMap((target) =>
        target.connection && target.result?.status !== "failed"
          ? [[target.connection.id, target.connection] as const]
          : [],
      ),
    );
    for (const connection of reaching.values()) {
      const own = this.deps.store.deliveryByKey(connection.id, `msg:${message.id}`);
      if (own?.status === "pending" && this.isPrivateChat(connection, own.chatId))
        this.deps.store.markSkipped(own.id);
    }
    const sending = targets.flatMap((target) =>
      target.connection && target.eventKey
        ? [{ connection: target.connection, eventKey: target.eventKey }]
        : [],
    );
    if (sending.length) await this.flushGroupPosts(sending, waitMs);
    const results: ImGroupPostResult[] = [];
    for (const target of targets) {
      const { group, connection, eventKey } = target;
      let result = target.result;
      if (!result) {
        const delivery = this.deps.store.deliveryByKey(connection!.id, eventKey!);
        if (delivery?.status === "sent") {
          result = { group: group.name, status: "sent" };
        } else if (delivery?.status === "pending" && delivery.attempts === 0) {
          // 还在发（图片多时要先一张张传上去）：发完照常进群
          result = { group: group.name, status: "sending" };
        } else {
          const error = delivery?.error ?? zhText(serverText("imGroupPost.notSent"));
          // 只试这一次：原因交给 Agent，不在背后自己再发（之后又冒出来，人会以为发了两遍）
          if (delivery?.status === "pending") {
            this.deps.store.markRetry(delivery.id, delivery.attempts, this.now(), error, true);
          }
          result = { group: group.name, status: "failed", error };
        }
      }
      results.push(result);
      // 连接已经删掉的群没处记（审计按连接存）
      if (connection) {
        this.audit(
          connection,
          "agent_group_post",
          {
            room: message.roomId,
            group: group.name,
            message: message.id,
            agent: actor.agent,
            requester: actor.requester,
            result: result.status,
            ...(result.error ? { error: result.error.slice(0, 200) } : {}),
          },
          group.chatId,
        );
      }
    }
    return results;
  }

  /** 让这几条马上发出去，等到每条都有了第一次结果（发出、失败）或到点 */
  private async flushGroupPosts(
    tracked: Array<{ connection: StoredConnection; eventKey: string }>,
    waitMs: number,
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    const settled = () =>
      tracked.every(({ connection, eventKey }) => {
        const delivery = this.deps.store.deliveryByKey(connection.id, eventKey);
        return !delivery || delivery.status !== "pending" || delivery.attempts > 0;
      });
    for (;;) {
      // 发送一律经 pump（同一时间只有一个在发），不会和自动推送各发一次
      await this.pump();
      if (settled() || this.closed || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private decide(
    connection: StoredConnection,
    message: ChatMessage,
    beforeQuestion?: Invocation,
  ): "now" | "batch" | "skip" {
    const owner = this.ownerOf(connection, message.roomId);
    const task =
      beforeQuestion ??
      (owner && message.parentMessageId
        ? this.deps
            .invocationsFor(message.parentMessageId)
            .find((item) => item.agentId === message.senderId)
        : undefined);
    const ownersTask = Boolean(owner && task && this.rootRequesterId(task) === owner.id);
    // 「与我相关」通常等任务完成才推最终结果。调研答复已交付但任务还在等回答，
    // 这里按 onInvocationUpdated 的最终结果范围提前推，同一条仍按 msg:id 去重。
    if (
      beforeQuestion &&
      connection.level !== "im" &&
      owner &&
      this.finalForOwner(beforeQuestion, owner.id, ownersTask)
    )
      return "now";
    const parent = message.parentMessageId
      ? this.deps.getMessage(message.parentMessageId)
      : undefined;
    return decideImDelivery(connection, message, {
      ownerId: owner?.id,
      mentionsOwner: this.mentionsOwner(message, connection),
      ownersTask,
      fromIm: Boolean(this.originOf(message, connection.id)),
      mentionsAgent: message.mentions.some(
        (name) => this.deps.findParticipant(message.roomId, name)?.type === "agent",
      ),
      parentSenderType: parent?.senderType,
      reportsBack: this.reportsBackMessage(message, parent),
    });
  }

  /**
   * 子任务回执唤醒的这一轮，是不是被人直接派活的那个 Agent 在接着做：沿委派链到最上游，是人派给它自己的那一轮。
   * 这时它的回复是交给那位人的汇报，和直接派的最终结果一样推。中间 Agent（A→B→C 里 B 收到 C 的回执后回给 A）、
   * 子 Agent 回给上游的、Agent 之间互相 @ 的都不算。
   * 子 Agent 收尾时 @ 回委派方的那条也会唤醒一轮，Bridge 和回执合成一轮、报同一条回复，这里只认回执那一轮
   */
  private reportsBack(invocation: Invocation): boolean {
    if (this.deps.getMessage(invocation.messageId)?.kind !== "receipt") return false;
    const root = this.deps.invocationAncestors(invocation.id).at(-1);
    return root?.requesterType === "human" && root.agentId === invocation.agentId;
  }

  private finalForOwner(invocation: Invocation, ownerId: string, ownersTask: boolean): boolean {
    return invocation.requesterId === ownerId || (ownersTask && this.reportsBack(invocation));
  }

  /** 这条 Agent 消息挂在回执下，是回执唤醒的那一轮交给人的汇报（见 reportsBack） */
  private reportsBackMessage(message: ChatMessage, parent: ChatMessage | undefined): boolean {
    if (message.senderType !== "agent" || parent?.kind !== "receipt") return false;
    const invocation = this.deps
      .invocationsFor(parent.id)
      .find((item) => item.agentId === message.senderId);
    return Boolean(invocation && this.reportsBack(invocation));
  }

  /**
   * 调用状态变化：房主任务的最终结果，以及需要房主知道或处理的状态（失败、结果未知、被拦下、等批准）。
   * 这些往往没有对应的聊天消息，只看新消息会漏掉。
   */
  onInvocationUpdated(invocation: Invocation): void {
    const { all, push } = this.connectionsFor(invocation.roomId);
    for (const connection of all) {
      // 飞书派的任务：进度卡片、处理中/完成表情；已发出的提醒卡片随状态改成已处理
      this.trackTask(connection, invocation.messageId);
      this.settleNotices(connection, invocation);
    }
    // 房主停止了等人回答的任务：推出去的提问卡片改成已停止，免得还能点（收回的由收回那边改）
    if (invocation.status === "cancelled" && invocation.questionMessageId) {
      const question = this.deps.getMessage(invocation.questionMessageId);
      if (question && !question.withdrawn) this.onQuestionClosed(question);
    }
    // 提问被收回而结束的：之前那一轮的回复早就推过了，这里不再当作最终结果补推
    const withdrawn = invocation.detailText?.key === "invocation.questionWithdrawn";
    for (const connection of push) {
      if (connection.level === "im") continue;
      const owner = this.ownerOf(connection, invocation.roomId);
      if (!owner) continue;
      const ownTask = this.rootRequesterId(invocation) === owner.id;
      // 最终结果：房主直接派的这一轮交付的回复；委派出去的子任务回执唤醒它接着做、交给房主的汇报也算
      // （子任务的回复、回执本身、中间 Agent 收到回执后回给上游的都给 Agent，不推）。
      // 同一条回复可能被两轮都报（回执和子 Agent 收尾时的 @），按消息去重，只推一次
      const trigger = this.deps.getMessage(invocation.messageId);
      const fromGroup = trigger ? this.groupOrigin(connection, trigger) : undefined;
      if (
        invocation.status === "completed" &&
        invocation.replyMessageId &&
        this.finalForOwner(invocation, owner.id, ownTask)
      ) {
        if (withdrawn) continue;
        // 群里发起的：结果由群的推送回到群里
        if (fromGroup) continue;
        const reply = this.deps.getMessage(invocation.replyMessageId);
        if (reply && !reply.deletedAt) this.enqueueMessage(connection, reply);
        continue;
      }
      const approval =
        invocation.status === "blocked" && invocation.blockReason === "guest_approval";
      // 群里发起的任务出了问题也要房主处理（重试、追加轮数这些按钮只在私聊）
      if (!approval && !ownTask && !fromGroup) continue;
      const payload = this.noticePayload(connection, invocation, trigger);
      if (!payload) continue;
      const origin = trigger ? this.privateOrigin(trigger, connection) : undefined;
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `inv:${invocation.id}:${invocation.attempts}:${invocation.status}`,
        ...this.target(connection, origin),
        ...payload,
        check: {
          kind: "invocation",
          id: invocation.id,
          status: invocation.status,
          attempts: invocation.attempts,
        },
      });
    }
    this.noticeGroups(invocation);
    this.schedulePump();
  }

  /** 调用状态提醒推到房主私聊的内容：文字版和卡片（失败、结果未知、被拦下、等批准）；不用提醒时返回 undefined */
  private noticePayload(
    connection: StoredConnection,
    invocation: Invocation,
    trigger: ChatMessage | undefined,
  ): { text: string; rich?: ImRich } | undefined {
    const notice = this.statusNotice(connection, invocation);
    if (!notice) return undefined;
    const driver = this.deps.drivers[connection.channel];
    const rich = driver?.richTextLength
      ? this.richNotice(connection, invocation, trigger, this.cardsEnabled(connection))
      : undefined;
    return this.markOtherRoom(connection, invocation.roomId, {
      rich,
      text: this.clip(
        connection,
        `${this.destination(connection, invocation.roomId, invocation.sessionId)} - ${invocation.agentName}\n${notice}`,
        invocation.roomId,
        driver?.maxTextLength ?? 1800,
      ),
    });
  }

  /** 群里发起的任务失败、超时、被拦下：群里只收一句不带按钮的说明，处理按钮在房主私聊 */
  private noticeGroups(invocation: Invocation): void {
    if (!["failed", "timed_out", "blocked"].includes(invocation.status)) return;
    const trigger = this.deps.getMessage(invocation.messageId);
    if (!trigger) return;
    for (const group of this.deps.store.groupsOfRoom(invocation.roomId)) {
      const connection = this.requireConnection(group.connectionId);
      if (!connection) continue;
      const origin = this.groupOrigin(connection, trigger);
      if (origin?.group.chatId !== group.chatId) continue;
      const at = this.requesterAt(connection, invocation.roomId, this.rootRequesterId(invocation));
      const text = this.t(connection, "im.notice.groupFailed", {
        agent: invocation.agentName,
        ref: `#${trigger.seq}`,
      });
      this.deps.store.enqueue({
        connectionId: connection.id,
        eventKey: `g:inv:${invocation.id}:${invocation.attempts}:${invocation.status}`,
        chatId: group.chatId,
        ...(origin.externalId ? { replyToExternalId: origin.externalId } : {}),
        text: `${at.map((user) => `<at user_id="${user.id}">${user.name}</at> `).join("")}${text}`,
        check: {
          kind: "invocation",
          id: invocation.id,
          status: invocation.status,
          attempts: invocation.attempts,
        },
      });
    }
  }

  private statusNotice(connection: StoredConnection, invocation: Invocation): string | undefined {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const trigger = this.deps.getMessage(invocation.messageId);
    const ref = trigger ? `#${trigger.seq}` : t("im.notice.thisTask");
    const detail = invocation.detail
      ? plain(
          this.serverText(connection, invocation.detailText, invocation.detail).replace(
            /\s+/g,
            " ",
          ),
        )
      : "";
    switch (invocation.status) {
      case "failed":
        return t("im.notice.failed", {
          ref,
          detail: detail ? t("im.notice.detail", { detail }) : "",
        });
      case "timed_out":
        return t("im.notice.timedOut", { ref });
      case "blocked":
        return invocation.blockReason === "guest_approval"
          ? t("im.notice.guest", {
              guest: plain(invocation.requesterName),
              agent: invocation.agentName,
              ref,
            })
          : t("im.notice.paused", { ref, reason: detail || t("im.notice.turnLimit") });
      default:
        return undefined;
    }
  }

  /**
   * 调用状态提醒的卡片：失败、结果未知、被拦下、等批准。任务原文放进灰底块，原因、谁发的、交给谁
   * 放成字段；操作按钮带图标，右边「到网页处理」
   */
  private richNotice(
    connection: StoredConnection,
    invocation: Invocation,
    trigger: ChatMessage | undefined,
    interactive: boolean,
  ): ImRich | undefined {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const ref = trigger ? `#${trigger.seq}` : t("im.notice.thisTask");
    const fullDetail = invocation.detail
      ? this.serverText(connection, invocation.detailText, invocation.detail).trim()
      : "";
    const detail = fullDetail.replace(/\s+/g, " ");
    const agent = invocation.agentName;
    const url = this.cardUrl(connection, invocation.roomId);
    const subtitle = trigger ? `#${trigger.seq}` : "";
    const room = this.roomName(invocation.roomId);
    const task = trigger ? plain(oneLine(trigger.content, 120)) : "";
    const quote = (label: ImTextKey, afterFields = false): Pick<ImRich, "quote"> =>
      task
        ? { quote: { label: t(label), text: task, ...(afterFields ? { afterFields } : {}) } }
        : {};
    const act = (
      ...items: Array<[ImTextKey, string, "primary" | "default" | "danger", string?]>
    ): Pick<ImRich, "actions"> =>
      interactive
        ? {
            actions: items.map(([label, op, style, icon]) => ({
              label: t(label),
              value: { do: op },
              style,
              ...(icon ? { icon } : {}),
            })),
          }
        : {};
    const ignore: [ImTextKey, string, "default"] = ["im.button.dismiss", "dismiss", "default"];
    // 原因很长（报错、堆栈）：卡片上只写前面一句，原文收进折叠面板
    const reason = (text: string) => ({
      label: t("im.field.reason"),
      value: plain(oneLine(text, NOTICE_REASON_INLINE)),
    });
    const fullReason: Pick<ImRich, "details"> =
      detail.length > NOTICE_REASON_INLINE
        ? { details: [{ title: t("im.notice.fullReason"), body: plain(fullDetail) }] }
        : {};
    const base = (rich: Omit<ImRich, "subtitle" | "link" | "summary">): ImRich => ({
      ...rich,
      room,
      source: { roomId: invocation.roomId, sessionId: invocation.sessionId ?? "main" },
      ...(subtitle ? { subtitle } : {}),
      summary: `${rich.title}${detail ? t("im.notice.detail", { detail }) : ""}`,
      ...(url ? { link: { label: t("im.link.handle"), url } } : {}),
    });
    switch (invocation.status) {
      case "failed":
        return base({
          title: t("im.notice.failedTitle", { agent }),
          tone: "danger",
          tag: t("im.task.failed"),
          ...quote("im.field.task"),
          ...(detail ? { fields: [reason(detail)] } : {}),
          ...fullReason,
          note: interactive ? t("im.notice.failedNote") : t("im.notice.failedNoteText", { ref }),
          ...act(["im.button.retry", "retry", "primary", "replace_outlined"], ignore),
        });
      case "timed_out":
        return base({
          title: t("im.notice.timedOutTitle", { agent }),
          tone: "warning",
          tag: t("im.task.timedOut"),
          ...quote("im.field.task"),
          note: t("im.notice.timedOutNote"),
          ...act(ignore),
        });
      case "blocked":
        return invocation.blockReason === "guest_approval"
          ? base({
              title: t("im.notice.guestTitle"),
              tone: "approval",
              tag: t("im.host.tag"),
              fields: [
                {
                  label: t("im.field.from"),
                  value: t("im.notice.guestName", { guest: plain(invocation.requesterName) }),
                },
                { label: t("im.field.assignee"), value: agent },
              ],
              ...quote("im.field.request", true),
              note: interactive
                ? t("im.notice.guestNote", { agent })
                : t("im.notice.guestNoteText"),
              ...act(["im.button.approve", "retry", "primary", "succeed_filled"], ignore),
            })
          : base({
              title: t("im.notice.pausedTitle", { agent }),
              tone: "warning",
              tag: t("im.task.blocked"),
              ...quote("im.field.task"),
              fields: [reason(detail || t("im.notice.turnLimit"))],
              ...fullReason,
              note: interactive
                ? t("im.notice.pausedNote", { turns: BUDGET_EXTEND_TURNS })
                : t("im.notice.pausedNoteText"),
              ...act(["im.button.continue", "continue", "primary"], ignore),
            });
      default:
        return undefined;
    }
  }

  /**
   * 房间消息的卡片：Agent 回复、@ 房主、提问（选项单独列出）。
   * mentions：正文里要变成真提及的 @名字（推进群时认出来的），这几处留着半角 @，由卡片换成平台的提及
   */
  private richMessage(
    connection: StoredConnection,
    message: ChatMessage,
    limit: number,
    mentions: ImMention[] = [],
  ): ImRich {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const sender_ = message.senderName;
    const url = this.cardUrl(connection, message.roomId);
    const tokens = mentions.map((mention) => mention.token);
    let body = plainExcept(this.messageText(connection, message), tokens);
    let options: ImRich["options"];
    let note: string | undefined;
    // Agent 执行中要人回答的问题（Bee 扩展的选择框、输入框，MCP 登录贴地址）：带着 approval，但不是申请权限，
    // 和普通提问一样画；只认选项、过时不候
    const ask = message.kind === "question" ? askOf(message) : undefined;
    if (message.kind === "question") {
      // 正文开头是「@提问对象 ❓ 问题」，后面跟（单选）和逐行选项、作答提示：卡片里分开展示。
      // 执行中的提问正文开头还有「谁执行中要你回答（工具）」，标题已经说了，只留问的内容
      body = ask?.text ? plainExcept(ask.text, tokens) : questionText(body);
      if (message.question) {
        options = message.question.options.map((option) => ({
          key: option.key,
          label: plain(option.label),
        }));
      }
      const cards = this.cardsEnabled(connection);
      // 没有选项的提问卡片上没有可点的，只能回复这张卡片作答
      note = ask
        ? t(
            ask.kind === "text"
              ? "im.ask.textReply"
              : cards
                ? "im.ask.choiceCards"
                : "im.ask.choiceReply",
            {
              duration: ask.seconds
                ? t("im.ask.seconds", { seconds: ask.seconds })
                : t("im.ask.minutes", { minutes: ask.minutes }),
            },
          )
        : t(
            !message.question
              ? "im.question.open"
              : cards
                ? "im.question.cards"
                : message.question.multiple
                  ? "im.question.multiple"
                  : "im.question.single",
          );
    }
    if (body.length > limit) {
      body = `${body.slice(0, limit)}…`;
      note = [note, t("im.message.truncated", { seq: message.seq })]
        .filter(Boolean)
        .join(t("im.sep.clause"));
    }
    const webOnly = !this.mailApprovalFits(connection, message);
    if (webOnly) note = t("im.approval.webOnly", { seq: message.seq });
    // 提问的 Agent 收回了：卡片照样展示问过什么，但去掉按钮、写明原因（不管是重画还是第一次画）
    const withdrawn =
      message.kind === "question" && message.withdrawn
        ? {
            resolved: { text: t("im.resolved.withdrawn"), ok: false },
            note: t("im.question.withdrawnNote", {
              agent: sender_,
              reason: plain(oneLine(message.withdrawn.reason, 200)),
            }),
          }
        : undefined;
    if (withdrawn) note = withdrawn.note;
    const mentioned = this.mentionsOwner(message, connection);
    const question = message.kind === "question";
    // 权限申请、代发邮件：申请的内容挪进字段和灰底块，选项换成「允许」「拒绝」按钮
    const approval =
      question && message.approval && !ask && !webOnly ? approvalLayout(t, message) : undefined;
    const interactive = this.cardsEnabled(connection) && !webOnly;
    if (approval && interactive) note = approval.note;
    const title = t(
      question
        ? message.approval && !ask
          ? "im.message.approval"
          : "im.message.question"
        : message.kind === "progress"
          ? "im.message.progress"
          : message.senderType === "human"
            ? "im.message.human"
            : mentioned
              ? "im.message.mention"
              : "im.message.reply",
      { sender: sender_ },
    );
    const attachments = (message.attachments ?? []).map((item) => ({
      name: item.name,
      size: formatSize(item.size),
    }));
    const room = this.roomName(message.roomId);
    const subtitle = `#${message.seq} · ${clock(message.createdAt)}`;
    // 房间消息（提问、申请之外）：卡片不画标题栏，第一行是头像、名字和「房间 · 序号 · 时间」
    const tags = [
      ...(message.kind === "progress"
        ? [{ text: t("im.message.tag.progress"), color: "blue" }]
        : []),
      ...(mentioned ? [{ text: t("im.message.tag.mention"), color: "wathet" }] : []),
    ];
    const sender: ImRich["sender"] = question
      ? undefined
      : {
          name: sender_,
          avatar: this.avatarOf(message.roomId, sender_, message.senderType),
          meta: `${room} · ${subtitle}`,
          time: clock(message.createdAt),
          ...(tags.length ? { tags } : {}),
        };
    return {
      title,
      room,
      source: { roomId: message.roomId, sessionId: message.sessionId ?? "main" },
      subtitle,
      ...(sender ? { sender } : {}),
      tone: approval ? "approval" : question ? "question" : mentioned ? "mention" : "reply",
      ...(approval
        ? { tag: t("im.host.tag") }
        : question
          ? {
              tag: t(
                message.question
                  ? message.question.multiple
                    ? "im.message.tag.multiple"
                    : "im.message.tag.single"
                  : "im.message.tag.open",
              ),
            }
          : message.kind === "progress"
            ? { tag: t("im.message.tag.progress") }
            : {}),
      ...(approval
        ? {
            fields: approval.fields,
            ...(approval.quote ? { quote: approval.quote } : {}),
            // 不能在卡片上点：照旧列出 A / B，回复字母或「允许 / 拒绝」作答
            ...(interactive ? { actions: approval.actions } : options ? { options } : {}),
          }
        : {
            ...(body ? { body } : {}),
            ...(options ? { options } : {}),
            ...(question && interactive
              ? {
                  choice: {
                    multiple: Boolean(message.question?.multiple),
                    ...(ask?.kind === "choice" ? { other: false } : {}),
                  },
                }
              : {}),
          }),
      ...(!question && message.senderType === "agent" && this.cardsEnabled(connection)
        ? {
            ...this.footerFor(connection, { roomId: message.roomId, agent: sender_ }),
            ...this.replyActions(connection, sender_, message.senderId, message.id),
          }
        : {}),
      ...(note ? { note } : {}),
      ...(mentions.length && body.includes("@") ? { mentions } : {}),
      ...(withdrawn ? { resolved: withdrawn.resolved } : {}),
      ...(attachments.length ? { attachments } : {}),
      // 申请卡片右边写「到网页处理」，和其它要你动手的提醒一样
      ...(url ? { link: { label: t(approval ? "im.link.handle" : "im.link.view"), url } } : {}),
      summary: t("im.message.summary", {
        sender: sender_,
        text: oneLine(body || attachments[0]?.name || "", 60),
      }),
    };
  }

  private formatAttachments(connection: StoredConnection, message: ChatMessage): string[] {
    const t = (key: ImTextKey, params?: ImTextParams) => this.t(connection, key, params);
    const attachments = message.attachments ?? [];
    if (!attachments.length) return [];
    const url = this.deps.webUrl(message.roomId);
    return [
      t("im.message.attachments", { count: attachments.length }),
      ...attachments.map((item) =>
        t("im.message.attachment", { name: item.name, size: formatSize(item.size) }),
      ),
      t("im.message.attachmentsLink", { seq: message.seq }) +
        (url ? `${t("im.sep.label")}${url}` : ""),
    ];
  }

  /**
   * 消息顶部统一标注「房间名 - 发送者」。
   * mentions：正文里要变成真提及的 @名字（推进飞书群时认出来的），换成飞书文字消息的 <at user_id>
   */
  private format(
    connection: StoredConnection,
    message: ChatMessage,
    limit: number,
    mentions: ImMention[] = [],
    privatePush = false,
  ): string {
    const t = (key: ImTextKey) => this.t(connection, key);
    const room = privatePush
      ? this.destination(connection, message.roomId, message.sessionId)
      : this.roomName(message.roomId);
    const header = `${room} - ${message.senderName}`;
    // 原文里写的 <at> 标签不生效，只有认出来的 @名字 换成飞书的提及
    let body = linkMentions(
      plainExcept(
        escapeTextAt(this.messageText(connection, message)),
        mentions.map((mention) => mention.token),
      ),
      mentions,
      feishuTextAt,
    );
    if (message.kind === "question") {
      const hint = t(
        message.question
          ? message.question.multiple
            ? "im.question.hintMultiple"
            : "im.question.hintSingle"
          : "im.question.hintOpen",
      );
      body =
        message.question && this.localeOf(connection) !== "zh-CN"
          ? // 正文里的「（单选）」、作答提示是中文：按连接的语言重新排一遍，只保留问题和选项原文
            [
              `❓ ${questionText(body)}`,
              t(message.question.multiple ? "im.question.textMultiple" : "im.question.textSingle"),
              ...message.question.options.map((option) => `${option.key}. ${plain(option.label)}`),
              hint,
            ].join("\n")
          : body.replace(/（(点选选项|回复这条消息)[^）]*）\s*$/u, hint);
    }
    const extra = this.formatAttachments(connection, message);
    const tail = extra.length ? `\n\n${extra.join("\n")}` : "";
    // 放不下全文的代发邮件申请：开头先说清要到网页上批（正文后面会被截断）
    if (!this.mailApprovalFits(connection, message))
      body = `${this.t(connection, "im.approval.webOnly", { seq: message.seq })}\n${body}`;
    const head = body ? `${header}\n${body}` : header;
    return this.clip(connection, head, message.roomId, limit - tail.length, message.seq) + tail;
  }

  private clip(
    connection: StoredConnection,
    text: string,
    roomId: string,
    limit: number,
    seq?: number,
  ): string {
    if (text.length <= limit) return text;
    const url = this.deps.webUrl(roomId);
    const where = `${seq ? ` #${seq}` : ""}${url ? `${this.t(connection, "im.sep.label")}${url}` : ""}`;
    const suffix = `\n${this.t(connection, "im.message.clipped", { where })}`;
    return dropBrokenAt(text.slice(0, Math.max(0, limit - suffix.length))) + suffix;
  }

  /** 发送前复核：问题已被回答、调用已经变了状态，就不再发过时的提醒 */
  private stillRelevant(item: OutboxItem): boolean {
    if (item.eventKey.startsWith("storage:")) {
      const connection = this.deps.store.getConnection(item.connectionId);
      return Boolean(connection && this.currentAttachmentSpace(connection, item));
    }
    const check = item.check;
    if (!check) return true;
    if (check.kind === "question") return this.deps.isWaiting(check.messageId);
    const current = this.deps.getInvocation(check.id);
    // 已被人忽略或被之后的正常任务收起的异常，也不再提醒
    return Boolean(
      current &&
      !current.resolution &&
      current.status === check.status &&
      current.attempts === check.attempts,
    );
  }

  /**
   * 放到下一拍再发：新消息入队时，产生它的那次操作（例如提问把调用转为等人回答）还没做完，
   * 立即复核会把刚入队的提醒误判为过时
   */
  private schedulePump(): void {
    setImmediate(() => void this.pump());
  }

  async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      // 菜单下发失败时最多自动补两次。权限一直没开则等下次变化，避免成员上线时反复请求。
      for (const [id, { failure }] of this.botMenus) {
        if (failure && failure.attempts <= 2 && this.now() >= failure.retryAt)
          this.refreshBotMenu(id);
      }
      // 别人房间的 @：飞书断了一个小时还没发出去的，不再补发（正文也跟着从库里删掉）
      if (this.now() - this.transientSweptAt >= 60_000) {
        this.transientSweptAt = this.now();
        this.deps.store.expireTransient(this.now());
      }
      const due = this.deps.store.duePending(this.now());
      // 合并项：同一会话攒满一个窗口后合成一条（或按长度切成几条）发
      const batches = new Map<string, OutboxItem[]>();
      for (const item of due) {
        if (!item.batch) continue;
        const message = item.messageId ? this.deps.getMessage(item.messageId) : undefined;
        const roomId = message?.roomId ?? item.rich?.source?.roomId;
        const session = item.rich?.source?.sessionId ?? "main";
        const key = `${item.connectionId}\u0000${item.chatId}\u0000${roomId ?? ""}\u0000${session}`;
        batches.set(key, [...(batches.get(key) ?? []), item]);
      }
      for (const item of due) {
        if (item.batch) continue;
        await this.sendItems([item]);
      }
      for (const items of batches.values()) {
        const oldest = Date.parse(items[0]!.createdAt ?? new Date(this.now()).toISOString());
        if (this.now() - oldest < DIGEST_WINDOW_MS) continue;
        const connection = this.deps.store.getConnection(items[0]!.connectionId);
        const driver = connection ? this.deps.drivers[connection.channel] : undefined;
        const limit =
          (items.every((item) => item.rich) ? driver?.richTextLength : undefined) ??
          driver?.maxTextLength ??
          1800;
        for (const group of chunk(items, limit)) await this.sendItems(group);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** 卡片发送者行的头像：Agent 用和网页一样的厂商 / 运行时标识，认不出的写「AI」，人类用中性人像 */
  private avatarOf(roomId: string, name: string, type: string): string {
    if (type !== "agent") return "human";
    const participant = this.deps
      .participants(roomId)
      .find((item) => item.type === "agent" && item.username === name);
    // 没有自己图标的运行时（Qoder 国内版、dsh）用别名，和网页一致
    const id = participant?.avatar ?? runtimeAvatar(participant?.provider) ?? participant?.provider;
    return id && Object.hasOwn(IM_AVATAR_IMAGES, id) ? id : "agent";
  }

  /** 头像图在这个连接上传过的 key：按图的内容记，换了图会重新传 */
  private avatarKeyName(avatar: string): string | undefined {
    const data = IM_AVATAR_IMAGES[avatar];
    if (!data) return undefined;
    return `avatar:${avatar}:${createHash("sha256").update(data).digest("hex").slice(0, 12)}`;
  }

  /** 卡片里用到的头像（发送者行、合并推送每节）：填上传过的 key；没传过、传不上去的不放头像 */
  private withAvatarKeys(connection: StoredConnection, rich: ImRich): ImRich {
    const fill = <T extends ImRichSender>(sender: T): T => {
      if (!sender.avatar || sender.avatarKey) return sender;
      const name = this.avatarKeyName(sender.avatar);
      const key = name ? this.deps.store.kvGet(connection.id, name) : undefined;
      return key ? { ...sender, avatarKey: key } : sender;
    };
    if (!rich.sender && !rich.sections?.some((section) => section.sender)) return rich;
    return {
      ...rich,
      ...(rich.sender ? { sender: fill(rich.sender) } : {}),
      ...(rich.sections
        ? {
            sections: rich.sections.map((section) =>
              section.sender ? { ...section, sender: fill(section.sender) } : section,
            ),
          }
        : {}),
    };
  }

  /** 头像传失败过的连接（多半是没开图片权限）：隔一阵再试，不每张卡片都卡在上传上 */
  private readonly avatarFailedAt = new Map<string, number>();

  /**
   * 发卡片前把用到的头像传到平台（每个连接每张图只传一次，key 记在连接的 kv 里）。
   * 传不上去、超时都只记日志：这张卡片照发，只是不放头像
   */
  private async uploadAvatars(
    connection: StoredConnection,
    transport: ImTransport,
    riches: ImRich[],
  ): Promise<void> {
    if (!transport.uploadImage) return;
    const failedAt = this.avatarFailedAt.get(connection.id);
    if (failedAt && this.now() - failedAt < AVATAR_RETRY_MS) return;
    const wanted = new Set<string>();
    for (const rich of riches) {
      for (const sender of [
        rich.sender,
        ...(rich.sections ?? []).map((section) => section.sender),
      ]) {
        if (sender?.avatar && !sender.avatarKey) wanted.add(sender.avatar);
      }
    }
    for (const avatar of wanted) {
      const name = this.avatarKeyName(avatar);
      if (!name || this.deps.store.kvGet(connection.id, name)) continue;
      try {
        const key = await withTimeout(
          transport.uploadImage({
            name: `${avatar}.png`,
            mime: "image/png",
            data: Buffer.from(IM_AVATAR_IMAGES[avatar]!, "base64"),
          }),
          CARD_IMAGE_TIMEOUT_MS,
        );
        this.deps.store.kvSet(connection.id, name, key);
      } catch (error) {
        this.avatarFailedAt.set(connection.id, this.now());
        this.deps.log("im card avatar upload failed（这张卡片不放头像）", error);
        return;
      }
    }
  }

  /** 传过的图片：同一个连接上同一张图（按内容）只传一次。连接 → 附件内容的 sha256 → 平台图片 key */
  private readonly imageKeys = new Map<string, Map<string, string>>();

  /**
   * 带图片的消息卡片：先把图片传到平台拿 key，放进卡片（images），卡片里的附件清单只留没放进去的。
   * 传不上去的（没权限、超时、太大、格式不对）照旧只列名字、发完卡片另外发。
   * 结果记回推送：重试不用再传，按钮回调原地更新卡片时图片还在
   */
  private async embedImages(
    connection: StoredConnection,
    transport: ImTransport,
    items: OutboxItem[],
  ): Promise<OutboxItem[]> {
    if (!transport.uploadImage) return items;
    const result: OutboxItem[] = [];
    for (const item of items) {
      const rich = item.rich;
      const message =
        rich?.attachments?.length && !rich.images && item.messageId
          ? this.deps.getMessage(item.messageId)
          : undefined;
      const attachments = message?.attachments ?? [];
      const candidates = attachments.filter(
        (attachment) =>
          attachment.kind === "image" &&
          CARD_IMAGE_MIMES.has(attachment.mime) &&
          attachment.size <= CARD_IMAGE_MAX_BYTES,
      );
      if (!rich || item.eventKey.startsWith("task:") || !candidates.length) {
        result.push(item);
        continue;
      }
      const keys = await this.uploadImages(connection.id, transport, candidates);
      const images = candidates.flatMap((attachment) => {
        const key = keys.get(attachment.id);
        return key
          ? [
              {
                key,
                name: attachment.name,
                size: formatSize(attachment.size),
                attachmentId: attachment.id,
                ...(attachment.width && attachment.height
                  ? { width: attachment.width, height: attachment.height }
                  : {}),
              },
            ]
          : [];
      });
      if (!images.length) {
        result.push(item);
        continue;
      }
      const inCard = new Set(images.map((image) => image.attachmentId));
      const rest = attachments
        .filter((attachment) => !inCard.has(attachment.id))
        .map((attachment) => ({ name: attachment.name, size: formatSize(attachment.size) }));
      // 多了收进折叠面板，飞书客户端本地展开，卡片回调开没开都一样
      const next: ImRich = { ...rich, attachments: rest, images };
      if (!rest.length) delete next.attachments;
      this.deps.store.setRich(item.id, next);
      result.push({ ...item, rich: next });
    }
    return result;
  }

  /**
   * 把图片传到平台，返回 附件 ID → 图片 key。同时传 3 张；一张失败（多半是没开权限）后剩下的不再传，
   * 单张等 CARD_IMAGE_TIMEOUT_MS、整张卡片等 CARD_IMAGES_BUDGET_MS，超时的按文件另外发
   */
  private async uploadImages(
    connectionId: string,
    transport: ImTransport,
    attachments: Attachment[],
  ): Promise<Map<string, string>> {
    const cache = this.imageKeys.get(connectionId) ?? new Map<string, string>();
    this.imageKeys.set(connectionId, cache);
    const remember = (hash: string, key: string) => {
      cache.delete(hash);
      cache.set(hash, key);
      if (cache.size > IMAGE_KEY_CACHE_MAX) cache.delete(cache.keys().next().value!);
    };
    const keys = new Map<string, string>();
    const deadline = Date.now() + CARD_IMAGES_BUDGET_MS;
    const queue = [...attachments];
    let failed = false;
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const attachment = next;
        const cached = cache.get(attachment.sha256);
        if (cached) {
          remember(attachment.sha256, cached);
          keys.set(attachment.id, cached);
          continue;
        }
        const left = deadline - Date.now();
        if (failed || left <= 0) continue;
        try {
          const file = await this.deps.readAttachment(attachment.id);
          if (!file) continue;
          const upload = transport.uploadImage!({
            name: file.name,
            mime: file.mime,
            data: file.data,
          });
          // 等不及也让它传完：传上去的记下来，下次同一张图不用再传
          upload.then(
            (key) => remember(attachment.sha256, key),
            () => undefined,
          );
          keys.set(attachment.id, await withTimeout(upload, Math.min(CARD_IMAGE_TIMEOUT_MS, left)));
        } catch (error) {
          failed = true;
          this.deps.log("im card image upload failed（卡片里改列名字、图片另外发）", error);
        }
      }
    };
    await Promise.all(Array.from({ length: CARD_IMAGE_UPLOADS }, worker));
    return keys;
  }

  /**
   * 把附件以图片或文件发到同一会话，回复在卡片下面；失败只记日志（卡片里有名字和网页入口）。
   * 单条推送发没放进卡片的；合并推送照旧只列名字。放进卡片的图片只在没放成（imagesDropped）时才发
   */
  private async forwardFiles(
    connection: StoredConnection,
    transport: ImTransport,
    items: OutboxItem[],
    cardExternalId: string | undefined,
    imagesDropped: boolean,
  ): Promise<void> {
    if (!transport.sendFile) return;
    const single = items.length === 1;
    const queue = items.flatMap((item) => {
      const message = item.messageId ? this.deps.getMessage(item.messageId) : undefined;
      if (!message) return [];
      const inCard = new Set((item.rich?.images ?? []).map((image) => image.attachmentId));
      return (message.attachments ?? [])
        .filter((attachment) => (inCard.has(attachment.id) ? imagesDropped : single))
        .map((attachment) => ({ item, message, attachment }));
    });
    for (const { item, message, attachment } of queue.slice(0, MAX_FORWARDED_FILES)) {
      if (attachment.size > MAX_FORWARDED_FILE_BYTES) continue;
      try {
        const file = await this.deps.readAttachment(attachment.id);
        if (!file) continue;
        const externalId = await transport.sendFile(
          item.chatId,
          {
            name: file.name,
            mime: file.mime,
            // 飞书图片上限 10 MB，超了按文件发
            kind:
              file.kind === "image" && file.data.length <= CARD_IMAGE_MAX_BYTES ? "image" : "file",
            data: file.data,
          },
          cardExternalId ?? item.replyToExternalId,
        );
        // 引用回复这张图、这个文件时，也进消息所在的房间
        if (externalId) {
          this.deps.store.noteExternalRoom(
            item.connectionId,
            externalId,
            message.roomId,
            message.sessionId,
            connection.channel === "feishu" && this.isPrivateChat(connection, item.chatId)
              ? { messageId: message.id }
              : undefined,
          );
        }
      } catch (error) {
        this.deps.log("im file forward failed（重新扫码可开通文件权限）", error);
        return;
      }
    }
  }

  /** 一条或多条（合并推送）一起发：有卡片版本就发卡片，否则发纯文本 */
  private async sendItems(items: OutboxItem[]): Promise<void> {
    const first = items[0]!;
    const transport = this.transports.get(first.connectionId);
    const connection = this.deps.store.getConnection(first.connectionId);
    if (!transport || !connection || connection.status !== "connected") return;
    // 推送暂停中（个人微信等你发消息）：不发、不算失败，等你的消息到了一起补
    if (this.heldSince(connection)) {
      this.deps.store.postponePending(connection.id, this.now() + HELD_POSTPONE_MS);
      return;
    }
    // 同一批属于同一会话。上传图片、头像期间也可能有人删掉它。
    const source = first.rich?.source;
    const deleted = () =>
      source &&
      source.sessionId !== "main" &&
      this.isPrivateChat(connection, first.chatId) &&
      !this.deps.getSession?.(source.roomId, source.sessionId);
    const gone = deleted();
    const live = items.filter((item) => {
      if (!gone && this.stillRelevant(item)) return true;
      this.deps.store.markSkipped(item.id);
      return false;
    });
    if (!live.length) return;
    // 调研正文可能发失败后在退避。只等同一会话实际入队的正文，不能越过它先发选项。
    // 档位过滤掉正文时保持原提问策略；正文最终失败时也不单发这张题。
    const question =
      first.check?.kind === "question" && !first.copyOf
        ? this.deps.getMessage(first.check.messageId)
        : undefined;
    if (question?.replyToMessageId) {
      const reply = this.deps.store.deliveryByKey(
        connection.id,
        `msg:${question.replyToMessageId}`,
      );
      if (reply && reply.chatId === first.chatId && reply.status !== "sent") {
        if (reply.status !== "pending") this.deps.store.markSkipped(first.id);
        return;
      }
    }
    await this.learnChatType(connection, transport, first.chatId);
    const joined = live.map((item) => item.text).join("\n\n———\n\n");
    const text = this.isPrivateChat(connection, first.chatId) ? joined : redactForGroup(joined);
    const asCard = Boolean(transport.sendRich) && live.every((item) => item.rich);
    // 发卡片：先把图片传上去放进卡片（传不上去的照旧另外发），用到的头像也传上去
    const ready = asCard ? await this.embedImages(connection, transport, live) : live;
    if (asCard)
      await this.uploadAvatars(
        connection,
        transport,
        ready.map((item) => item.rich!),
      );
    if (deleted()) {
      for (const item of live) this.deps.store.markSkipped(item.id);
      return;
    }
    const card = asCard
      ? this.forChat(
          connection,
          first.chatId,
          combineRich(
            this.localeOf(connection),
            ready.map((item) => item.rich!),
          ),
        )
      : undefined;
    // 房主私聊里有等人的卡片被冲上去了：这张底部提示一句，能点「放到下面」（只加在发出的这张上，不存）
    const pending = card ? this.pendingHint(connection, first.chatId, live) : undefined;
    const rich = card && pending ? { ...card, pending } : card;
    let imagesDropped = false;
    try {
      const externalId =
        rich && transport.sendRich
          ? await transport.sendRich(first.chatId, rich, text, first.replyToExternalId, {
              onImagesDropped: () => {
                imagesDropped = true;
              },
            })
          : await transport.sendText(first.chatId, text, first.replyToExternalId);
      const sentSeq = this.deps.store.nextSentSeq(connection.id);
      // 任务和提醒没有消息链接。投递记录过期前可按来源精确引用。
      if (externalId && rich?.source && rich.source.sessionId !== "main" && !first.messageId)
        this.deps.store.noteExternalRoom(
          connection.id,
          externalId,
          rich.source.roomId,
          rich.source.sessionId,
          { delivery: true },
        );
      for (const item of live) {
        this.deps.store.markSent(item.id, externalId, sentSeq);
        if (!item.messageId) continue;
        // 重新发到下面的副本：im_links 仍记原卡片（一条消息只记一个平台 ID），副本由推送记录找回；
        // 这个会话里「最近一条提问」改认它
        if (item.copyOf) {
          this.deps.store.touchLink(item.messageId, item.connectionId);
          continue;
        }
        this.deps.store.link({
          messageId: item.messageId,
          connectionId: item.connectionId,
          chatId: item.chatId,
          ...(externalId ? { externalId } : {}),
          direction: "out",
        });
      }
      for (const item of live) this.moveOlderCopies(connection, transport, item, externalId);
      // 重试成功不会再改变房间里的任务状态，主动刷新来源会话的进度卡。
      if (
        question?.replyToMessageId &&
        question.parentMessageId &&
        this.deps.isWaiting(question.id)
      )
        this.trackTask(connection, question.parentMessageId);
      // 附件真的发过去：单条推送发没放进卡片的文件、图片；图片没能放进卡片时也补发（合并推送只补图片）。
      // 副本不再发一遍文件（原卡片那时已经发过）
      const withFiles = ready.filter(
        (item) => item.messageId && !item.eventKey.startsWith("task:") && !item.copyOf,
      );
      if (withFiles.length === ready.length) {
        void this.forwardFiles(connection, transport, ready, externalId, imagesDropped);
      }
    } catch (error) {
      if (this.needsUserMessage(connection, error)) {
        this.hold(connection, error);
        return;
      }
      for (const item of live) {
        const attempts = item.attempts + 1;
        this.deps.store.markRetry(
          item.id,
          attempts,
          this.now() + Math.min(5 * 60_000, 5_000 * 2 ** attempts),
          describe(error),
          attempts >= MAX_ATTEMPTS,
        );
      }
    } finally {
      this.deps.onConnectionsChanged(connection.roomId);
    }
  }
}

/** 一条消息推进一个群的去重键：群里发起的和私聊共用 msg:（同一条只推一个地方），其余每个群各一个 */
function groupEventKey(group: StoredGroup, message: ChatMessage, fromGroup: boolean): string {
  return fromGroup ? `msg:${message.id}` : `g:${group.chatId}:msg:${message.id}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 合并项按单条长度上限切组 */
const MAX_FORWARDED_FILES = 5;
const MAX_FORWARDED_FILE_BYTES = 20 * 1024 * 1024;
/** 放进卡片的图片：飞书图片上限 10 MB、格式和房间附件认的图片一致；超了按文件另外发 */
const CARD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const CARD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** 传图片：同时传几张、单张等多久、一张卡片总共等多久（等不及的按文件另外发） */
const CARD_IMAGE_UPLOADS = 3;
const CARD_IMAGE_TIMEOUT_MS = 15_000;
const CARD_IMAGES_BUDGET_MS = 25_000;
/** 每个连接记多少张传过的图片 */
const IMAGE_KEY_CACHE_MAX = 300;

/** 等一个 Promise，超时就当失败（原 Promise 照常跑完） */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
/** 文字编号菜单的有效期 */
const TEXT_MENU_TTL_MS = 10 * 60_000;
/** 最近在和哪个房间说话（智能分配的粘性） */
const STICKY_KEY = "route:last";
/** 自动分配的消息能改投多久、最多记几条 */
const REROUTE_KEY = "route:reroutes";
const REROUTE_TTL_MS = 24 * 60 * 60_000;
const REROUTE_MAX = 20;
/** #前缀 对上几个房间时挂起的消息 */
const ROUTE_PICK_KEY = "route:picks";
/**
 * 等小模型判断多久；连续失败几次后歇多久（这段时间只用关键词）。失败一次消息就要多等到超时，
 * 而粘住的 15 分钟里本来就不问，所以歇得比粘住长才有意义
 */
export const GUESS_TIMEOUT_MS = 8_000;
const GUESS_MAX_FAILURES = 2;
const GUESS_PAUSE_MS = 60 * 60_000;
/**
 * 选房间、选对象的卡片：不超过这么多项就全部铺成按钮；再多就只放 PICKER_INLINE 个按钮，
 * 其余收进下拉框。一屏全宽按钮又长又难找，项数一多还会碰到卡片的组件上限
 */
const PICKER_ALL_BUTTONS = 8;
const PICKER_INLINE = 6;
const RECENT_ROOMS_KEY = "recentRooms";
const RECENT_ROOMS_MAX = 10;
/**
 * 重新扫码 / 更新授权时保留的状态。扫码只是换凭据，不该往群里、别人那里发任何东西，
 * 所以「已经做过、记录没了就会再做一遍」的都留着：
 * - 会话是私聊还是群、每个房间选的对象、最近切过的房间；
 * - backfill：群里的历史补过了。清掉的话重连后每个群重新补 7 天，房主关掉同步那段时间的消息
 *   也会被补进房间；
 * - said：回过群成员的那句（「这个群还没绑定」等），清掉的话 10 分钟内 @ 一次又回一遍；
 * - reaction：在别人消息上加的「处理中」表情的 ID，清掉的话任务做完摘不掉；
 * - botAsk / botWake：Agent 在群里 @ 过哪个机器人、它接了几轮话，清掉的话正在来回的对话接不上、停下的又会接着刷；
 * - groupName / groupIdName / groupBot：群里的名字对应谁、反过来平台 ID 叫什么、哪些是机器人（只能从群消息里认），
 *   清掉的话 Agent 写的 @名字 要等对方再出现才认得，@ 过的别的机器人第一次进房间又退回「机器人-末 4 位」
 */
const KV_KEPT_ON_RESCAN = [
  "chatType:",
  "target:",
  "targetId:",
  "session:",
  "sessionAuto:",
  RECENT_ROOMS_KEY,
  "backfill:",
  "said:",
  "reaction:",
  BOT_ASK_KEY,
  BOT_WAKE_KEY,
  GROUP_NAME_KEY,
  GROUP_ID_NAME_KEY,
  GROUP_BOT_KEY,
];

/**
 * 选择卡片的项分成按钮和下拉框两部分：项少时全是按钮（原顺序）；
 * 项多时按 priority 取前 inline 个当按钮（按 priority 的顺序），其余按原顺序进下拉框
 */
export function splitPicker<T>(
  items: T[],
  priority: T[],
  inline: number,
): { shown: T[]; rest: T[] } {
  if (items.length <= PICKER_ALL_BUTTONS) return { shown: items, rest: [] };
  const shown = priority.slice(0, inline);
  const picked = new Set(shown);
  return { shown, rest: items.filter((item) => !picked.has(item)) };
}
/** 提醒卡片上的失败原因超过这么长：只写前面一句，原文收进折叠面板 */
const NOTICE_REASON_INLINE = 160;
/** 头像传失败后隔多久再试（毫秒） */
const AVATAR_RETRY_MS = 10 * 60_000;
/** 任务目录清理卡片：超过这么多项，清单收进折叠面板 */
const WORKTREE_INLINE = 3;
/** 进度卡片 2 秒内最多改一次，避免频繁调接口 */
const TASK_CARD_THROTTLE_MS = 2_000;
/** 卡片上「继续」追加的对话轮数（与网页一致） */
const BUDGET_EXTEND_TURNS = 10;
const TASK_STATUS_TEXT: Partial<Record<Invocation["status"], ImTextKey>> = {
  failed: "im.task.failed",
  timed_out: "im.task.timedOut",
  cancelled: "im.task.cancelled",
  blocked: "im.task.blocked",
};
/** 卡片上点了重试 / 忽略 / 继续 / 批准之后的结论 */
const RESOLVED_LABEL = {
  dismiss: "im.resolved.dismissed",
  continue: "im.resolved.extended",
  approve: "im.resolved.approved",
  retry: "im.resolved.retried",
} as const satisfies Record<string, ImTextKey>;

/** 提问正文开头是「@提问对象 ❓ 问题」，后面跟（单选）和逐行选项、作答提示：只取问题本身 */
function questionText(body: string): string {
  const lines = body.split("\n");
  const marker = lines.findIndex((line) => /^（(单选|可多选)）$/u.test(line.trim()));
  return (marker >= 0 ? lines.slice(0, marker) : lines)
    .join("\n")
    .replace(/^(＠\S+\s+)?❓\s*/u, "")
    .replace(/\s*（(点选选项|回复这条消息)[^）]*）\s*$/u, "")
    .trim();
}

/** 提醒卡片被别处处理后的结论 */
function settledLabel(locale: ImLocale, invocation: Invocation): { text: string; ok: boolean } {
  const label = (key: ImTextKey, ok: boolean) => ({ text: imText(locale, key), ok });
  if (invocation.resolution) return label("im.resolved.dismissed", false);
  switch (invocation.status) {
    case "queued":
    case "running":
      return label("im.resolved.restarted", true);
    case "completed":
      return label("im.resolved.done", true);
    case "cancelled":
      return label("im.resolved.stopped", false);
    case "waiting_human":
      return label("im.resolved.waiting", true);
    default:
      return label("im.resolved.changed", false);
  }
}

/** 卡片上的发送时间：今天只显示时分 */
function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

/** 补历史提示里的「从什么时候起」：本机时区的 月-日 时:分 */
function formatSince(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function oneLine(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/** 去掉「已移到下方」：被冲上去后重新发过的卡片处理完时照常改成结论 */
function withoutMoved(rich: ImRich): ImRich {
  const next = { ...rich };
  delete next.moved;
  return next;
}

/** 提问为什么不用再答了：房主停止了等待、执行中的提问过了时限、这一轮结束了、Agent 不用再等（收回） */
export type QuestionClosed = "stopped" | "expired" | "ended" | "withdrawn";

const QUESTION_CLOSED_LABELS: Record<QuestionClosed, ImTextKey> = {
  stopped: "im.resolved.stopped",
  expired: "im.resolved.expired",
  ended: "im.resolved.closed",
  withdrawn: "im.resolved.withdrawn",
};

/**
 * Agent 执行中要人回答的问题（approval.ask：Bee 扩展的选择框、输入框，MCP 登录贴地址）：choice 只认选项，
 * text 回复写答案。text 是问的内容（摘要和补充说明，认不出写法时为空），minutes 是等多久
 */
function askOf(
  message: ChatMessage,
): { kind: "choice" | "text"; text: string; minutes: string; seconds: string } | undefined {
  const kind = message.approval?.ask;
  if (!kind) return undefined;
  const params =
    message.text?.key === "approval.ask" || message.text?.key === "approval.askTimed"
      ? (message.text.params ?? {})
      : {};
  const value = (name: string) => {
    const item = params[name];
    return typeof item === "string" || typeof item === "number" ? String(item) : "";
  };
  return {
    kind,
    text: `${value("summary")}${value("detail")}`.trim(),
    seconds: value("seconds"),
    minutes: value("minutes") || String(Math.round(LIMITS.approvalTimeoutMs / 60_000)),
  };
}

/**
 * 权限申请、代发邮件申请的卡片内容：申请的工具、邮件放成字段和灰底块，选项换成「允许」「拒绝」按钮。
 * 认不出申请的写法（旧消息、以后新加的申请）时返回 undefined，照旧按提问画。
 * 代发邮件的整段围栏原样放进灰底块（代码块不按 Markdown 渲染、不截断），批准时看到的就是发出去的
 */
function approvalLayout(
  t: (key: ImTextKey, params?: ImTextParams) => string,
  message: ChatMessage,
):
  | {
      fields: NonNullable<ImRich["fields"]>;
      quote?: ImRich["quote"];
      actions: NonNullable<ImRich["actions"]>;
      note: string;
    }
  | undefined {
  const params = message.text?.params ?? {};
  const value = (name: string) => {
    const item = params[name];
    return typeof item === "string" || typeof item === "number" ? String(item) : "";
  };
  const actions: NonNullable<ImRich["actions"]> = [
    {
      label: t("im.button.allow"),
      value: { do: "answer", key: "A" },
      style: "primary",
      icon: "succeed_filled",
    },
    {
      label: t("im.button.deny"),
      value: { do: "answer", key: "B" },
      style: "danger",
      icon: "close_outlined",
    },
  ];
  if (message.text?.key === "approval.request" || message.text?.key === "approval.requestLiteral") {
    const raw = `${value("summary")}${value("detail")}`;
    // 灰底引用不走卡片的真提及替换。保留原围栏以便与网页逐字核对权限目标。
    const fence = value("fence");
    const details = fence ? `${fence}\n${raw}\n${fence}` : plain(raw.trim());
    return {
      fields: [{ label: t("im.field.action"), value: plain(value("tool")) }],
      ...(details
        ? { quote: { label: t("im.field.details"), text: details, afterFields: true } }
        : {}),
      actions,
      note: t("im.approval.note", { minutes: value("minutes") }),
    };
  }
  if (message.text?.key === "mail.sendApproval") {
    const fence = value("fence");
    const content = message.content;
    const start = fence ? content.indexOf(`${fence}\n`) : -1;
    const end = fence ? content.lastIndexOf(`\n${fence}`) : -1;
    if (start < 0 || end <= start) return undefined;
    return {
      fields: [
        { label: t("im.field.action"), value: t("im.field.mailAction") },
        // 邮件地址里的 @ 照原样：卡片里只有 <at> 才是提及
        { label: t("im.field.mailbox"), value: value("mailbox") },
      ],
      quote: {
        label: t("im.field.mail"),
        text: content.slice(start, end + 1 + fence.length),
        afterFields: true,
      },
      actions,
      note: t("im.approval.mailNote", { hours: value("hours") }),
    };
  }
  // 改邮件已读（hive_mail_mark 整箱、多封、撤销）：申请内容很短，整段放进灰底块，卡片上照样能批
  if (
    message.text?.key === "mail.markAllApproval" ||
    message.text?.key === "mail.markIdsApproval" ||
    message.text?.key === "mail.markUndoApproval"
  ) {
    const details = message.content
      .split("\n\n")[0]!
      .replace(/^@\S+\s+/, "")
      .trim();
    return {
      fields: [
        { label: t("im.field.action"), value: t("im.field.markAction") },
        { label: t("im.field.markMailbox"), value: value("mailbox") },
      ],
      // 全是服务端按模板写的（Agent 名、邮箱地址、封数、邮件 id），邮件地址里的 @ 照原样：卡片里只有 <at> 才是提及
      quote: { label: t("im.field.details"), text: details, afterFields: true },
      actions,
      note: t("im.approval.markNote", { hours: value("hours") }),
    };
  }
  return undefined;
}

/** 合并推送：多条卡片合成一张，每条一节 */
function combineRich(locale: ImLocale, items: ImRich[]): ImRich {
  if (items.length === 1) return items[0]!;
  const rooms = [...new Set(items.map((item) => item.room).filter(Boolean))] as string[];
  const link = items.find((item) => item.link)?.link;
  const otherRoom = items[0]!.otherRoom;
  const actions = items[0]!.actions?.filter((action) => action.value.do === "goto");
  // 底部那行「直接打字会发给谁」和「…」（换对象、换房间、菜单）：各条都一样，取第一条有的。
  // 合并的卡片上有好几条，不说「接着问它」：不带 agent，几个房间混在一起时也不带房间（发出前按这个重写，见 withFooter）
  const footer = items.find((item) => item.footer)?.footer;
  const footerRooms = [
    ...new Set(items.filter((item) => item.footerOf).map((item) => item.footerOf!.roomId)),
  ];
  const footerOf = footerRooms.length
    ? rooms.length <= 1 && footerRooms.length === 1 && footerRooms[0]
      ? { roomId: footerRooms[0] }
      : {}
    : undefined;
  const menu = items
    .find((item) => item.menu?.length)
    ?.menu?.filter((action) => action.value.do !== "follow");
  // 顶上右边写时间范围：「19:30 – 19:36」
  const times = items.map((item) => item.sender?.time).filter(Boolean) as string[];
  const range =
    times.length && times[0] !== times.at(-1) ? `${times[0]} – ${times.at(-1)}` : times[0];
  // 各条正文里的真提及合在一起（同一个 @名字 只留一份）：每一节的正文照样换成平台的提及
  const mentions = [
    ...new Map(
      items
        .flatMap((item) => item.mentions ?? [])
        .reverse()
        .map((mention) => [mention.token.toLocaleLowerCase(), mention] as const),
    ).values(),
  ];
  return {
    title: imText(locale, "im.digest.title", { count: items.length }),
    ...(mentions.length ? { mentions } : {}),
    ...(rooms.length ? { room: rooms.join(imText(locale, "im.sep.list")) } : {}),
    ...(range ? { subtitle: range } : {}),
    tone: "digest",
    ...(items[0]!.source ? { source: items[0]!.source } : {}),
    ...(otherRoom ? { otherRoom } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(footer ? { footer, ...(footerOf ? { footerOf } : {}) } : {}),
    ...(menu?.length ? { menu } : {}),
    sections: items.map((item) => {
      // 每条回复右侧自己的「继续问它」
      const follow = [...(item.actions ?? []), ...(item.menu ?? [])].filter(
        (action) => action.value.do === "follow",
      );
      // 发送者那一行：几个房间混在一起时序号前写上房间
      const meta =
        rooms.length > 1 && item.room && item.subtitle
          ? `${item.room} · ${item.subtitle}`
          : (item.subtitle ?? "");
      return {
        title: rooms.length > 1 && item.room ? `${item.room}｜${item.title}` : item.title,
        ...(item.subtitle ? { subtitle: item.subtitle } : {}),
        ...(item.sender ? { sender: { ...item.sender, meta } } : {}),
        ...(follow.length
          ? { menu: follow.map((action) => ({ label: action.label, value: action.value })) }
          : {}),
        // 每条的图片跟在它自己的正文后面
        ...(item.images?.length ? { images: item.images } : {}),
        body: [
          item.body ?? "",
          ...(item.options ?? []).map((option) => `**${option.key}**\u3000${option.label}`),
          ...(item.attachments ?? []).map(
            (file) =>
              `📎 ${imText(locale, "im.message.attachment", { name: file.name, size: file.size }).replace(/^· /, "")}`,
          ),
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }),
    ...(link ? { link: { label: imText(locale, "im.link.viewAll"), url: link.url } } : {}),
    summary: items.map((item) => item.summary).join(imText(locale, "im.sep.clause")),
  };
}

function chunk(items: OutboxItem[], limit: number): OutboxItem[][] {
  const groups: OutboxItem[][] = [];
  let current: OutboxItem[] = [];
  let length = 0;
  for (const item of items) {
    const next = length + item.text.length + 9;
    if (current.length && next > limit) {
      groups.push(current);
      current = [];
      length = 0;
    }
    current.push(item);
    length += item.text.length + 9;
  }
  if (current.length) groups.push(current);
  return groups;
}

/** 「A」「a,c」「A、C」这类回复解析成选项；不像选项或与题目不符时返回 undefined，按文字回答 */
export function parseChoice(text: string, spec: QuestionSpec | undefined): string[] | undefined {
  if (!spec) return undefined;
  const trimmed = text.trim();
  if (!/^[A-Za-z](\s*[,，、;；\s]\s*[A-Za-z])*$/.test(trimmed)) return undefined;
  const keys = [...new Set(trimmed.toUpperCase().match(/[A-Z]/g) ?? [])];
  if (!keys.length || keys.some((key) => !spec.options.some((option) => option.key === key))) {
    return undefined;
  }
  if (!spec.multiple && keys.length > 1) return undefined;
  return keys;
}

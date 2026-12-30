import * as lark from "@larksuiteoapi/node-sdk";
import type { ImConfig } from "./im-store.js";
import {
  CARD_ACTION_KEY,
  FEISHU_CARD_BODY_LIMIT,
  SESSION_SUBMIT,
  SESSION_TITLE_FIELD,
  renderFeishuCard,
  renderFeishuCardInfo,
  richHasImages,
} from "./feishu-card.js";
import { Readable } from "node:stream";
import { serverText } from "@superhive/protocol";
import { imLocaleOf, imText, type ImLocale } from "./im-texts.js";
import { FEISHU_MENU_CHILDREN, isBotMenuChoice } from "./im-bot-menu.js";
import {
  FORWARD_LIMITS,
  SenderNames,
  itemContent,
  itemMentions,
  parseFeishuContent,
  renderForward,
  type FeishuContent,
  type FeishuItem,
  type FeishuMention,
  type ForwardEntry,
} from "./feishu-content.js";
import {
  BOT_MENU_CONFIG,
  CARD_CALLBACKS_CONFIG,
  GROUP_ALL_MESSAGES_CONFIG,
  GROUP_BOT_MESSAGES_CONFIG,
  GROUP_EVENTS_CONFIG,
  ImHistoryDeniedError,
  ImTextError,
  USER_TARGET,
  type ImChannelDriver,
  type ImAction,
  type ImBotMenuItem,
  type ImContext,
  type ImContextItem,
  type ImContextRequest,
  type ImGroupEvent,
  type ImInbound,
  type ImInboundFile,
  type ImMentionCheck,
  type ImRich,
  type ImLoginCallbacks,
  type ImLoginResult,
  type ImTransport,
  type ImTransportEvents,
} from "./types.js";

/**
 * 飞书（含 Lark）：扫码时由官方 SDK 的 registerApp 引导创建或选择一个企业自建应用，
 * 返回应用凭据和扫码人的 open_id；之后用 WSClient 长连接收消息，本机不需要公网回调地址。
 * 只申请收发消息、群和房间对应所需的权限。
 */
const GROUP_EVENTS = [
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.chat.disbanded_v1",
  "im.chat.updated_v1",
];

/**
 * 「获取群组中用户和机器人发送的消息」。飞书「接收消息 v2.0」文档：只有 im:message.group_msg 时
 * 「仅接收群聊中所有用户消息，不包含机器人消息」，要收别的机器人发的得有这一项
 */
const BOT_MESSAGES_SCOPE = "im:message.group_msg.include_bot:read";

/**
 * 「创建、更新、删除机器人菜单」：给扫码的人下发那排机器人菜单按钮（bot/v3/bot_menu，千人千面菜单）。
 * 只有飞书有这个接口，Lark 国际版的文档里没有，Lark 的应用不申请
 */
const BOT_MENU_SCOPE = "application:bot.menu:write";

/**
 * 飞书机器人菜单的上限跟着应用在飞书后台选的「菜单展示形式」走。我们不改它，新应用默认是「可切换」
 * （按钮收在输入框左边的菜单里，点开才出来）：一级最多 3 项，每项最多 5 个子按钮。
 * 超出的飞书不报错、直接不显示（真机上下发 5 个一级只出了前 3 个），所以发之前自己挡住。
 * 每个菜单项名字 2～60 个字符
 */
const FEISHU_MENU_ITEMS = 3;

const ADDONS: lark.AppAddons = {
  scopes: {
    tenant: [
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message:send_as_bot",
      "im:message:readonly",
      "im:chat:read",
      // 卡片原地更新、处理中/完成的表情回应、收发图片和文件
      "im:message:update",
      "im:message.reactions:write_only",
      "im:resource",
      // 一个群对应一个房间：群名、群成员的名字
      "im:chat.members:read",
      // 群里没 @ 机器人的消息也收、能补群里的历史消息（敏感权限，扫完要企业管理员批准）
      "im:message.group_msg",
      // 群里别的机器人（智能体）发的消息也收（只有企业自建应用能申请，也要管理员批准；不含这个机器人自己发的）
      BOT_MESSAGES_SCOPE,
      // 机器人菜单按钮（切换房间、选对话对象、更多……）：连上后下发给扫码的人
      BOT_MENU_SCOPE,
    ],
  },
  events: {
    items: {
      tenant: [
        "im.message.receive_v1",
        "application.bot.menu_v6",
        // 机器人进群 / 被移出、群解散、群改名：自动绑定房间、解绑、同步房间名
        ...GROUP_EVENTS,
      ],
    },
  },
  // 卡片上的按钮回调经同一条长连接送达
  callbacks: { items: ["card.action.trigger"] },
};

/**
 * 现在扫码会开通的能力。以后 ADDONS 里加了要新权限或新事件的功能，就在这里加一项：
 * 新扫码的连接自动记上，旧连接在网页上自动显示「更新授权」（网页 im-capabilities.ts 写这项缺了什么、怎么替代）
 */
export const FEISHU_CAPABILITIES = [
  GROUP_EVENTS_CONFIG,
  CARD_CALLBACKS_CONFIG,
  GROUP_ALL_MESSAGES_CONFIG,
  GROUP_BOT_MESSAGES_CONFIG,
  BOT_MENU_CONFIG,
] as const;

/** Lark 国际版没有的能力：收群里别的机器人的消息（文档里没有这项权限）、机器人菜单（没有这个接口） */
const LARK_MISSING = new Set<string>([GROUP_BOT_MESSAGES_CONFIG, BOT_MENU_CONFIG]);

/**
 * 这个连接适用的能力：Lark 国际版的「接收消息」文档没有收机器人消息的权限（发送者类型「目前只支持用户」），
 * Lark 的连接不要求它，不催更新授权
 */
export function feishuCapabilitiesFor(config: ImConfig): readonly string[] {
  return config.domain === "lark"
    ? FEISHU_CAPABILITIES.filter((key) => !LARK_MISSING.has(key))
    : FEISHU_CAPABILITIES;
}

/** 扫码时这次申请的权限：更新 Lark 的应用时不带 Lark 没有的那项 */
function addonsFor(domain: string | undefined): lark.AppAddons {
  if (domain !== "lark") return ADDONS;
  return {
    ...ADDONS,
    scopes: {
      tenant: (ADDONS.scopes?.tenant ?? []).filter(
        (scope) => scope !== BOT_MESSAGES_SCOPE && scope !== BOT_MENU_SCOPE,
      ),
    },
  };
}

/**
 * 菜单接口失败的原因：带上飞书的错误码和说明。只取 code 和 msg，不带 SDK 错误对象里的其它东西
 * （里面有请求头，带着 token）
 */
function botMenuFailure(error: unknown): Error {
  const value = error as { msg?: unknown; response?: { data?: { msg?: unknown } } } | undefined;
  const nested = value?.response?.data?.msg;
  const code = feishuErrorCode(error);
  const text =
    typeof nested === "string" && nested
      ? nested
      : typeof value?.msg === "string" && value.msg
        ? value.msg
        : error instanceof Error
          ? error.message
          : String(error);
  return new Error(code === undefined ? text : `${text}（${code}）`);
}

/**
 * 给飞书 SDK 的日志里一句话：SDK 遇到接口 4xx / 5xx 会把它拿到的错误交给 logger，axios 的错误对象里带着请求头
 * （Authorization 里有 token）。这里只挑一句说明、地址、HTTP 状态码、飞书的错误码和 log_id，别的一律不带。
 * SDK 交来的可能是它整理过的数组、单个 axios 错误对象，或一句文字
 */
export function feishuSdkLogText(value: unknown): string {
  return feishuSdkLogParts(value).join(" · ");
}

function feishuSdkLogParts(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(feishuSdkLogParts))];
  if (typeof value === "string") return value ? [value] : [];
  if (!value || typeof value !== "object") return [String(value)];
  const item = value as {
    message?: unknown;
    msg?: unknown;
    code?: unknown;
    config?: { url?: unknown };
    /** SDK 整理过的形状把飞书返回里的 error 摊平了，log_id 在最外层 */
    log_id?: unknown;
    response?: {
      status?: unknown;
      data?: { code?: unknown; msg?: unknown; error?: { log_id?: unknown } } | string;
    };
  };
  const text = (part: unknown) =>
    part === undefined || part === null || part === "" ? undefined : String(part);
  const data = typeof item.response?.data === "object" ? item.response.data : undefined;
  return [
    text(item.message ?? item.msg),
    text(data?.msg),
    text(item.config?.url)?.replace(/^https?:\/\/[^/]+/, ""),
    item.response?.status === undefined ? undefined : `HTTP ${String(item.response.status)}`,
    text(data?.code ?? item.code),
    // 找飞书排查要这个 ID；不敏感
    text(item.log_id ?? data?.error?.log_id),
  ].filter((part): part is string => part !== undefined);
}

/**
 * 交给飞书 SDK 的 logger：只打 error 和 warn，而且只打上面那句（loggerLevel 本来就是 error）。
 * 不能靠调低 loggerLevel 来躲：fatal 是 0，SDK 把 0 当成没传，反而退回 info
 */
const SDK_LOGGER: lark.Logger = {
  error: (...messages: unknown[]) =>
    console.error(`[im] 飞书 SDK：${messages.map(feishuSdkLogText).join(" ")}`),
  warn: (...messages: unknown[]) =>
    console.warn(`[im] 飞书 SDK：${messages.map(feishuSdkLogText).join(" ")}`),
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
};

/** 机器人菜单的一项换成飞书要的形状：点了发事件（命令名或选择标识），带子按钮的不带动作 */
function feishuMenuItem(item: ImBotMenuItem): Record<string, unknown> {
  return {
    name: item.name,
    i18n_name: item.i18nName,
    ...(item.children?.length
      ? { children: item.children.map(feishuMenuItem) }
      : { behaviors: [{ type: "event_key", event_key: item.command ?? "" }] }),
  };
}

/** 要等平台批的能力对应哪项权限：连上后查一次批没批（GET /open-apis/application/v6/scopes） */
const CAPABILITY_SCOPES: Record<string, string> = {
  [GROUP_BOT_MESSAGES_CONFIG]: BOT_MESSAGES_SCOPE,
};

function sdkDomain(domain: string | undefined): lark.Domain {
  return domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
}

type ReceiveEvent = Parameters<NonNullable<lark.EventHandles["im.message.receive_v1"]>>[0];

export type FeishuNormalizeOptions = {
  locale?: ImLocale;
  /** 这个机器人的应用 ID：补历史时发送人是 app_id，靠它认出自己发的 */
  appId?: string;
  /** 个人名片上的人、转发记录里的人：平台 ID 对应的名字（房主、记过名字的群成员） */
  nameOf?: (userId: string) => string | undefined;
};

/** 归一后的消息，连同还要调接口补全的标记（合并转发、新版卡片、群名片） */
type Normalized = { inbound: ImInbound; content: FeishuContent; mentions: FeishuMention[] };
type ForwardWindow = {
  original: ImInbound;
  until: number;
  quoted: boolean;
  comment?: ImInbound;
  checkComment?: ImMentionCheck | undefined;
  version: number | undefined;
};

/**
 * 发送人：收消息事件里人和机器人都给 open_id（机器人的是 ou_ 开头的 open_id），sender_type 是
 * user、app（文档写的是 bot，两个都认）。补历史时换成同样的形状：机器人多带 app_id 和名字
 */
type FeishuSender = {
  sender_id?: { open_id?: string; union_id?: string; user_id?: string; app_id?: string };
  sender_type?: string;
  sender_name?: string;
};

function normalizeFeishu(
  event: ReceiveEvent,
  botOpenId: string | undefined,
  options: FeishuNormalizeOptions = {},
): Normalized | undefined {
  const message = event.message;
  const sender = event.sender as FeishuSender | undefined;
  const ids = sender?.sender_id ?? {};
  const fromBot = sender?.sender_type === "app" || sender?.sender_type === "bot";
  // 人和机器人以外的（匿名、未知）不记
  if (sender?.sender_type && sender.sender_type !== "user" && !fromBot) return undefined;
  const senderId = ids.open_id ?? (fromBot ? (ids.app_id ?? ids.union_id) : undefined);
  if (!message?.message_id || !message.chat_id || !senderId) return undefined;
  const fromSelf =
    fromBot &&
    Boolean(
      (options.appId && ids.app_id === options.appId) || (botOpenId && ids.open_id === botOpenId),
    );
  const senderName = fromBot && !fromSelf ? sender?.sender_name?.trim() : undefined;
  const locale = options.locale ?? "zh-CN";
  const mentions: FeishuMention[] = [];
  let mentionsBot = false;
  const mentionedIds: string[] = [];
  const mentioned: NonNullable<ImInbound["mentioned"]> = [];
  let mentionsOtherBot = false;
  for (const mention of message.mentions ?? []) {
    // 拿不到机器人自己的 open_id 时：按 @ 的是不是机器人算；平台没说时沿用老办法（只收 @ 它的消息时，有 @ 就是 @ 它）
    const isBot = botOpenId
      ? mention.id?.open_id === botOpenId
      : mention.mentioned_type
        ? mention.mentioned_type === "bot"
        : true;
    if (isBot) mentionsBot = true;
    else {
      if (mention.mentioned_type === "bot") mentionsOtherBot = true;
      if (mention.id?.open_id && !mentionedIds.includes(mention.id.open_id))
        mentionedIds.push(mention.id.open_id);
      if (mention.id?.open_id && mention.name?.trim())
        mentioned.push({
          id: mention.id.open_id,
          name: mention.name.trim(),
          ...(mention.mentioned_type === "bot" ? { bot: true } : {}),
        });
    }
    mentions.push({
      key: mention.key,
      name: mention.name ?? "",
      omit: isBot,
      ...(mention.id?.open_id ? { id: mention.id.open_id } : {}),
      ...(mention.id?.user_id ? { userId: mention.id.user_id } : {}),
      ...(mention.id?.union_id ? { unionId: mention.id.union_id } : {}),
    });
  }
  const content = parseFeishuContent(message.message_type, message.content, {
    locale,
    mentions,
    botOpenId: message.chat_type === "p2p" ? botOpenId : undefined,
  });
  // 谁进群了、谁改了群名之类的系统消息不记
  if (content.skip) return undefined;
  let text = content.text;
  if (content.shareUserId) {
    const name = options.nameOf?.(content.shareUserId);
    if (name) text = imText(locale, "im.content.shareUser", { name });
  }
  const files = content.files;
  const unsupportedKind = content.unsupportedKind;
  const inbound: ImInbound = {
    externalId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type === "p2p" ? "p2p" : "group",
    senderId,
    text: text.trim(),
    ...(message.chat_type === "p2p" && content.placeholderOnly ? { placeholderOnly: true } : {}),
    ...(message.parent_id ? { replyToExternalId: message.parent_id } : {}),
    ...(message.root_id ? { rootExternalId: message.root_id } : {}),
    ...(message.thread_id ? { threadId: message.thread_id } : {}),
    ...(files.length ? { files: files.slice(0, 10) } : {}),
    ...(unsupportedKind ? { unsupported: true, unsupportedKind } : {}),
    ...(mentionsBot ? { mentionsBot } : {}),
    ...(mentionedIds.length ? { mentionedIds } : {}),
    ...(mentioned.length ? { mentioned } : {}),
    ...(mentionsOtherBot ? { mentionsOtherBot } : {}),
    ...(fromBot ? { fromBot } : {}),
    ...(fromSelf ? { fromSelf } : {}),
    ...(senderName ? { senderName } : {}),
  };
  return { inbound, content, mentions };
}

/** 把飞书消息事件归一成纯文字（+ 图片、文件）；机器人自己的 @ 去掉，提到的其他人换成 @名字 */
export function normalizeFeishuMessage(
  event: ReceiveEvent,
  botOpenId: string | undefined,
  options: FeishuNormalizeOptions = {},
): ImInbound | undefined {
  return normalizeFeishu(event, botOpenId, options)?.inbound;
}

/** 消息列表接口（获取会话历史消息）返回的一条 */
export type FeishuHistoryItem = FeishuItem;

function historyEvent(item: FeishuItem, chatId: string): ReceiveEvent {
  const sender = item.sender;
  // 机器人发的：id 是 app_id，open_bot_id 才是和收消息事件、@ 里一样的 open_id（2026-12-05 真机核对）
  const ids: NonNullable<FeishuSender["sender_id"]> = {};
  if (sender?.id && sender.id_type === "open_id") ids.open_id = sender.id;
  if (sender?.id && sender.id_type === "app_id") {
    ids.app_id = sender.id;
    if (sender.open_bot_id) ids.open_id = sender.open_bot_id;
  }
  const fields: FeishuSender = {
    sender_id: ids,
    sender_type: sender?.sender_type ?? "user",
    ...(sender?.sender_name ? { sender_name: sender.sender_name } : {}),
  };
  return {
    sender: fields,
    message: {
      message_id: item.message_id!,
      ...(item.parent_id ? { parent_id: item.parent_id } : {}),
      ...(item.root_id ? { root_id: item.root_id } : {}),
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      create_time: item.create_time ?? "",
      chat_id: item.chat_id ?? chatId,
      chat_type: "group",
      message_type: item.msg_type!,
      content: item.body?.content ?? "{}",
      mentions: itemMentions(item)
        .filter(({ key }) => key)
        .map(({ key, id, userId, unionId, name }) => ({
          key,
          id: { open_id: id, user_id: userId, union_id: unionId },
          name: name ?? "",
        })),
    },
  } as ReceiveEvent;
}

function normalizeHistory(
  item: FeishuItem,
  chatId: string,
  botOpenId: string | undefined,
  options: FeishuNormalizeOptions = {},
): Normalized | undefined {
  if (item.deleted || !item.message_id || !item.msg_type) return undefined;
  const sentAt = Number(item.create_time);
  // 认不出机器人时谁都不当成机器人：被 @ 的人照样换成 @名字（补进来的反正都不派活）
  const normalized = normalizeFeishu(historyEvent(item, chatId), botOpenId ?? "-", options);
  if (!normalized) return undefined;
  return Number.isFinite(sentAt) && sentAt > 0
    ? {
        ...normalized,
        inbound: { ...normalized.inbound, sentAt: new Date(sentAt).toISOString() },
      }
    : normalized;
}

/** 历史消息归一：字段换成和收消息事件一样的形状再走同一套归一；撤回的、拿不到发送人的不要 */
export function normalizeHistoryMessage(
  item: FeishuHistoryItem,
  chatId: string,
  botOpenId: string | undefined,
  options: FeishuNormalizeOptions = {},
): ImInbound | undefined {
  return normalizeHistory(item, chatId, botOpenId, options)?.inbound;
}

/** 飞书说没权限的错误码：应用缺权限（含敏感权限还没批下来） */
const HISTORY_DENIED_CODES = new Set([230027, 99991672, 99991679]);

function feishuErrorCode(error: unknown): number | undefined {
  const value = error as { code?: unknown; response?: { data?: { code?: unknown } } } | undefined;
  const code = value?.response?.data?.code ?? value?.code;
  return typeof code === "number" ? code : undefined;
}

type ChatEvent = {
  chat_id?: string;
  operator_id?: { open_id?: string };
  name?: string;
  after_change?: { name?: string };
};

/** 群事件归一：只要群 ID，其余尽量带上 */
export function normalizeGroupEvent(
  kind: ImGroupEvent["kind"],
  data: ChatEvent,
): ImGroupEvent | undefined {
  if (!data.chat_id) return undefined;
  const name = kind === "renamed" ? data.after_change?.name : data.name;
  if (kind === "renamed" && !name) return undefined;
  return {
    kind,
    chatId: data.chat_id,
    ...(data.operator_id?.open_id ? { operatorId: data.operator_id.open_id } : {}),
    ...(name ? { name } : {}),
  };
}

type CardActionEvent = {
  context?: { open_message_id?: string; open_chat_id?: string };
  open_message_id?: string;
  open_chat_id?: string;
  operator?: { open_id?: string };
  action?: {
    value?: unknown;
    form_value?: unknown;
    name?: string;
    tag?: string;
    /** 下拉框选中的那一项的 value */
    option?: unknown;
  };
};

function parseOption(option: unknown): Record<string, string> | undefined {
  if (typeof option !== "string") return undefined;
  try {
    const parsed = JSON.parse(option) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value: Record<string, string> = {};
    for (const [key, item] of Object.entries(parsed as Record<string, unknown>)) {
      // 标记字段只认按钮自己的，不让选项值改写
      if (key !== CARD_ACTION_KEY && typeof item === "string") value[key] = item.slice(0, 200);
    }
    return value.do ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 卡片回调归一：只认带我们标记的按钮 / 表单 / 下拉框 */
export function normalizeCardAction(event: CardActionEvent): ImAction | undefined {
  const externalId = event.context?.open_message_id ?? event.open_message_id;
  const chatId = event.context?.open_chat_id ?? event.open_chat_id;
  const operatorId = event.operator?.open_id;
  if (!externalId || !chatId || !operatorId) return undefined;
  const raw = event.action?.value;
  const value: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof item === "string") value[key] = item.slice(0, 200);
    }
  }
  // 「更多」下拉框：选项的 value 是按钮原本的回传值，还原成点了那个按钮
  if (value[CARD_ACTION_KEY] && value.do === "more") {
    const picked = parseOption(event.action?.option);
    if (!picked) return undefined;
    delete value.do;
    Object.assign(value, picked);
  }
  const form =
    event.action?.form_value && typeof event.action.form_value === "object"
      ? (event.action.form_value as Record<string, unknown>)
      : undefined;
  // 表单里的提交按钮没有 value，靠表单字段识别
  if (!value[CARD_ACTION_KEY] && !form) return undefined;
  if (form && !value.do) {
    value.do =
      event.action?.name === SESSION_SUBMIT || Object.hasOwn(form, SESSION_TITLE_FIELD)
        ? "session_create"
        : "answer_form";
  }
  return { externalId, chatId, operatorId, value, ...(form ? { form } : {}) };
}

/**
 * 转发记录里的图片、文件也下载。要按最外层那条转发消息的 ID 下（2026-12-01 真机核对：
 * 拿子消息或里层记录的 ID 都回 234003 File not in msg.，拿最外层的 ID 配里外层的 key 都能下）；
 * 哪天下载不了时改成 false：只在文字里写占位并注明
 */
const FORWARD_FILES = true;

/** 补全一条消息（拉转发记录、原始卡片、上下文）最多等多久；超时就按读到的先交出去，不卡住后面的消息 */
const COMPLETE_TIMEOUT_MS = 10_000;
/** 私聊里转发聊天记录时附的留言（飞书紧接着另发一条文字）：这么久之内到的并进同一条 */
const FORWARD_COMMENT_WINDOW_MS = 1_500;

function timeout<T>(promise: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback()), ms);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback());
      },
    );
  });
}

/** 读上下文时被拒的原因：没权限、撤回了、其它 */
function unavailableOf(error: unknown): NonNullable<ImContext["unavailable"]> {
  const code = feishuErrorCode(error);
  if (
    code !== undefined &&
    (HISTORY_DENIED_CODES.has(code) || code === 230002 || code === 230050)
  ) {
    return "denied";
  }
  if (code === 230110 || code === 230011) return "deleted";
  return "failed";
}

class ForeignChatError extends Error {}

/** 一般读取失败可按原有方式降级。明确属于别的聊天时，不能把附言拆出去继续投递。 */
function missingUnlessForeign(error: unknown): undefined {
  if (error instanceof ForeignChatError) throw error;
  return undefined;
}

class FeishuTransport implements ImTransport {
  private readonly client: lark.Client;
  private socket: lark.WSClient | undefined;
  private botOpenId: string | undefined;
  private events: ImTransportEvents | undefined;
  /** 每个会话还在补全的消息：后到的排在它后面，按到达顺序交出 */
  private readonly chains = new Map<string, Promise<void>>();
  /** 私聊里刚转发的聊天记录：等一下紧跟着的留言 */
  private readonly openForwards = new Map<string, ForwardWindow>();
  /**
   * 群里别的机器人的名字（open_id → 名字；null 是查过、没查到）：群成员接口不返回机器人，
   * 收消息事件也不带名字，补历史时、或拉一次这条消息时记下（每次启动每个机器人只拉一次）
   */
  private readonly botNames = new Map<string, string | null>();

  constructor(
    private readonly config: ImConfig,
    private readonly appSecret: string,
    private readonly locale: () => ImLocale = () => imLocaleOf(config.locale),
  ) {
    this.client = new lark.Client({
      appId: config.appId!,
      appSecret,
      domain: sdkDomain(config.domain),
      loggerLevel: lark.LoggerLevel.error,
      logger: SDK_LOGGER,
    });
  }

  private normalizeOptions(): FeishuNormalizeOptions {
    const nameOf = this.events?.nameOf;
    return {
      locale: this.locale(),
      ...(this.config.appId ? { appId: this.config.appId } : {}),
      ...(nameOf ? { nameOf: (id: string) => nameOf(id) } : {}),
    };
  }

  /**
   * 别的机器人发的消息：名字记过的直接带上；没记过时返回 true，补全时拉一次这条消息拿名字。
   * 某个房间里已经有它也照样要拉：访客按房间记，它第一次进别的房间时要用名字起名，
   * 不然只能叫「机器人-末 4 位」（每次启动每个机器人最多拉一次）
   */
  private botNameWanted(inbound: ImInbound): { inbound: ImInbound; wanted: boolean } {
    if (!inbound.fromBot || inbound.fromSelf) return { inbound, wanted: false };
    if (inbound.senderName) {
      this.botNames.set(inbound.senderId, inbound.senderName);
      return { inbound, wanted: false };
    }
    const known = this.botNames.get(inbound.senderId);
    if (known) return { inbound: { ...inbound, senderName: known }, wanted: false };
    return { inbound, wanted: known === undefined };
  }

  /**
   * 收到一条消息：不用再调接口的直接交出；要拉转发记录、原始卡片、上下文的先补全再交出。
   * 同一个会话里有还没交出的，后到的一律排在后面，交出的顺序和到达顺序一致
   */
  private accept(normalized: Normalized, events: ImTransportEvents): void {
    const { content } = normalized;
    const { inbound, wanted: nameWanted } = this.botNameWanted(normalized.inbound);
    const chatId = inbound.chatId;
    const version = inbound.chatType === "p2p" ? events.sessionVersion?.() : undefined;
    const open = this.openForwards.get(chatId);
    if (
      open &&
      !open.comment &&
      open.original.senderId === inbound.senderId &&
      // 引用转发和附言之间切换了会话或对象，仍以原版本一起交给中枢拒收。
      (open.quoted || open.version === version) &&
      Date.now() <= open.until &&
      inbound.text &&
      !inbound.text.trimStart().startsWith("/") &&
      !/^(切换会话|会话|菜单|控制面板|menu|待处理|pending)$/i.test(inbound.text.trim()) &&
      !inbound.files?.length &&
      !inbound.placeholderOnly &&
      !content.rawCard &&
      !inbound.unsupported &&
      !inbound.replyToExternalId &&
      !inbound.rootExternalId &&
      !inbound.threadId &&
      !content.mergeForward
    ) {
      // 转发聊天记录时附的留言：和记录并成一条交出（留言在前，记录在后）
      open.comment = inbound;
      open.checkComment = events.watchMentions?.({
        ...open.original,
        ...inbound,
        mergedForwardId: open.original.externalId,
      });
      return;
    }
    // 附言只能紧跟引用转发。命令、另一条引用等已经独立处理，后续文字不能再并回去。
    if (
      open &&
      (open.quoted || inbound.placeholderOnly || content.rawCard) &&
      open.original.senderId === inbound.senderId
    )
      this.openForwards.delete(chatId);
    const previous = this.chains.get(chatId);
    const hasRef =
      !inbound.placeholderOnly &&
      !(inbound.chatType === "p2p" && inbound.unsupported) &&
      (inbound.replyToExternalId ||
        inbound.threadId ||
        (inbound.chatType === "p2p" && inbound.rootExternalId));
    // 私聊里前一条可能正是被引用的原件。等它交给中枢并登记后，再判断是否需要补全。
    const deferContext = previous && inbound.chatType === "p2p" && hasRef;
    let request = hasRef && !deferContext ? events.contextWanted?.(inbound) : undefined;
    const pending = Boolean(
      content.mergeForward || content.rawCard || content.shareChatId || request || nameWanted,
    );
    if (!pending && !previous) {
      events.onMessage(inbound);
      return;
    }
    // 前一条还在补全时已经认出的原件不能被替换。若原件就是前一条，等它登记后再认一次。
    const capture = (id?: string) =>
      id && inbound.chatType === "p2p" ? events.quoteStamp?.(id, chatId) : undefined;
    const checkText =
      inbound.chatType === "p2p" ? events.watchMentions?.(inbound, content.rawCard) : undefined;
    const { replyToExternalId: parent, rootExternalId: root } = inbound;
    let direct = capture(parent);
    let fallback = direct === undefined && root !== parent ? capture(root) : undefined;
    const forwardWindow: ForwardWindow | undefined =
      content.mergeForward && inbound.chatType === "p2p"
        ? {
            original: inbound,
            until: Date.now() + FORWARD_COMMENT_WINDOW_MS,
            quoted: Boolean(hasRef),
            version,
          }
        : undefined;
    if (forwardWindow) this.openForwards.set(chatId, forwardWindow);
    const next = (previous ?? Promise.resolve())
      .then(async () => {
        if (deferContext) {
          if (direct === undefined) direct = capture(parent);
          if (direct === undefined && fallback === undefined && root !== parent)
            fallback = capture(root);
          request = events.contextWanted?.(inbound);
        }
        let complete =
          pending || request
            ? await timeout(
                this.complete(inbound, content, request, normalized.mentions).catch(
                  (error: unknown) => {
                    if (!(error instanceof ForeignChatError)) throw error;
                    // 整条拒收，不保留另一次补读的材料，也不能沿本地父消息或话题根继续处理。
                    return {
                      ...this.degraded(inbound, content, request),
                      context: { items: [], foreignChat: true, unavailable: "denied" as const },
                    };
                  },
                ),
                COMPLETE_TIMEOUT_MS,
                () => this.degraded(inbound, content, request),
              )
            : inbound;
        if (forwardWindow) {
          const wait = forwardWindow.until - Date.now();
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          if (this.openForwards.get(chatId) === forwardWindow) this.openForwards.delete(chatId);
          const comment = forwardWindow.comment;
          if (
            comment &&
            (!complete.unsupported || forwardWindow.quoted || complete.context?.foreignChat)
          ) {
            // 引用转发失败时也保留两个 ID 和原引用，避免附言或对它的追问被当成新会话的输入。
            complete = {
              ...complete,
              externalId: comment.externalId,
              mergedForwardId: complete.externalId,
              text: complete.unsupported ? complete.text : `${comment.text}\n\n${complete.text}`,
            };
          } else if (comment) {
            // 没带引用的记录读不出来时，留言照常单独交出。
            events.onMessage(complete, version);
            complete = comment;
          }
        }
        // null 表示直接引用已经失效，不能沿根消息派发。
        const quote = direct === undefined ? fallback : direct;
        const checkMentions = forwardWindow?.comment ? forwardWindow.checkComment : checkText;
        if (checkMentions) events.onMessage(complete, version, quote, checkMentions);
        else if (quote === undefined) events.onMessage(complete, version);
        else events.onMessage(complete, version, quote);
      })
      .catch((error: unknown) => {
        console.warn(
          `[im] 飞书消息补全失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    this.chains.set(chatId, next);
    void next.then(() => {
      if (this.chains.get(chatId) === next) this.chains.delete(chatId);
    });
  }

  /** 补全超时：按没补全的样子交出（转发记录、卡片标成读不出来，上下文标成没读到） */
  private degraded(
    inbound: ImInbound,
    content: FeishuContent,
    request: ImContextRequest | undefined,
  ): ImInbound {
    return {
      ...inbound,
      ...(content.mergeForward
        ? { unsupported: true, unsupportedKind: "forward" as const }
        : content.rawCard
          ? { unsupported: true, unsupportedKind: "card" as const }
          : {}),
      ...(request ? { context: { items: [], unavailable: "failed" as const } } : {}),
    };
  }

  /** 调接口补全：转发的聊天记录、新版卡片里的字、群名片的群名、回复和话题的上下文 */
  private async complete(
    inbound: ImInbound,
    content: FeishuContent,
    request: ImContextRequest | undefined,
    mentions: FeishuMention[] = [],
  ): Promise<ImInbound> {
    let result = inbound;
    const privateChatId = inbound.chatType === "p2p" ? inbound.chatId : undefined;
    if (inbound.placeholderOnly) return inbound;
    /** 拉卡片原文时顺带拿到的这条消息（带发送人名字） */
    let fetched: FeishuItem | undefined;
    if (content.mergeForward) {
      const forward = await this.readForward(inbound.externalId, privateChatId).catch(
        missingUnlessForeign,
      );
      result = forward
        ? {
            ...result,
            text: forward.text,
            ...(forward.files.length ? { files: forward.files } : {}),
          }
        : { ...result, unsupported: true, unsupportedKind: "forward" };
      // 私聊转发无法读取时就此结束，不能把父消息的附件带进失败的输入。
      if (!forward && inbound.chatType === "p2p") return result;
    } else if (content.rawCard) {
      const item = await this.getMessage(inbound.externalId, privateChatId)
        .then((items) => items.find((entry) => entry.message_id === inbound.externalId))
        .catch(missingUnlessForeign);
      fetched = item;
      // 简化事件和原卡可能只一侧带有姓名。保留入站时认出的机器人，不能把它当成用户输入。
      const names = new Map(mentions.filter((m) => m.key).map((m) => [m.key, m]));
      const byIdOnly = mentions.filter((m) => !m.key);
      for (const entry of item ? itemMentions(item) : []) {
        if (!entry.key) {
          byIdOnly.push(entry);
          continue;
        }
        const original = names.get(entry.key);
        names.set(entry.key, {
          ...original,
          ...entry,
          name: entry.name?.trim() || original?.name || "",
          omit: Boolean(original?.omit || (entry.id && entry.id === this.botOpenId)),
        });
      }
      const card =
        item && !(privateChatId && item.deleted)
          ? parseFeishuContent("interactive", item.body?.content, {
              locale: this.locale(),
              ...(privateChatId
                ? { mentions: [...names.values(), ...byIdOnly], botOpenId: this.botOpenId }
                : {}),
            })
          : undefined;
      if (privateChatId && card?.placeholderOnly)
        return { ...result, text: card.text, placeholderOnly: true };
      result =
        card && !card.rawCard && !card.unsupportedKind
          ? { ...result, text: card.text }
          : {
              ...result,
              text: imText(this.locale(), "im.content.cardUnreadable"),
              unsupported: true,
              unsupportedKind: "card",
            };
      if (privateChatId && result.unsupported) return result;
    } else if (content.shareChatId) {
      const name = await this.chatName(content.shareChatId);
      if (name)
        result = { ...result, text: imText(this.locale(), "im.content.shareChat", { name }) };
    }
    if (this.botNameWanted(result).wanted) {
      // 别的机器人第一次说话：拉一次这条消息拿它的名字（with_sender_name 对机器人也返回名字，2026-12-05 真机核对）
      const item =
        fetched ??
        (await this.getMessage(inbound.externalId, privateChatId)
          .then((items) => items.find((entry) => entry.message_id === inbound.externalId))
          .catch(() => undefined));
      const name = item?.sender?.sender_name?.trim();
      this.botNames.set(inbound.senderId, name || null);
      if (name) result = { ...result, senderName: name };
    }
    if (request) {
      const context = await this.readContext(result, request);
      result = {
        ...result,
        ...(context.context.items.length ||
        context.context.unavailable ||
        (inbound.chatType === "p2p" && (request.parent || request.root))
          ? { context: context.context }
          : {}),
        ...(context.files.length
          ? { files: [...(result.files ?? []), ...context.files].slice(0, 10) }
          : {}),
      };
    }
    return result;
  }

  /** 获取指定消息：带发送人名字，卡片按发送时的原始 JSON 返回（新版卡片才读得出字） */
  private async getMessage(messageId: string, privateChatId?: string): Promise<FeishuItem[]> {
    const result = (await this.client.request({
      method: "GET",
      url: `/open-apis/im/v1/messages/${messageId}`,
      params: { with_sender_name: true, card_msg_content_type: "user_card_content" },
    })) as { code?: number; msg?: string; data?: { items?: FeishuItem[] } };
    if (result.code !== undefined && result.code !== 0) throw result;
    const items = result.data?.items ?? [];
    // 只核对最外层原件。用户转发的子消息可以来自其他群，旧接口也可能没有 chat_id。
    if (
      privateChatId &&
      items.some(
        (item) => item.message_id === messageId && item.chat_id && item.chat_id !== privateChatId,
      )
    )
      throw new ForeignChatError();
    return items;
  }

  private names(): SenderNames {
    const nameOf = this.events?.nameOf;
    return new SenderNames(this.locale(), (id) => nameOf?.(id));
  }

  /** 私聊引用要能读到原件。图片等即使没有资源键也会生成显示用的占位，不能仅凭显示文本判断。 */
  private hasQuoteMaterial(parsed: FeishuContent): boolean {
    return (
      !parsed.unsupportedKind &&
      !parsed.rawCard &&
      !parsed.skip &&
      !parsed.mergeForward &&
      !parsed.placeholderOnly &&
      Boolean(parsed.text.trim())
    );
  }

  /**
   * 合并转发：拉出里面的每一条（接口一次返回合并转发本身和它的子消息，子消息带 upper_message_id），
   * 套着的转发记录在没一起返回时再拉一次；超过层数、条数上限的不再拉。图片、文件随子消息一起收下
   */
  private async readForward(
    messageId: string,
    privateChatId?: string,
  ): Promise<{ text: string; files: ImInboundFile[] }> {
    const locale = this.locale();
    const names = this.names();
    const files: ImInboundFile[] = [];
    let fetched = 0;
    let readable = !privateChatId;
    const build = async (
      id: string,
      depth: number,
      preset?: FeishuItem[],
    ): Promise<ForwardEntry[]> => {
      const items = preset ?? (await this.getMessage(id, depth === 1 ? privateChatId : undefined));
      const children = new Map<string, FeishuItem[]>();
      for (const item of items) {
        if (privateChatId && item.message_id === id && item.deleted)
          throw new Error("deleted forward");
        if (!item.message_id || item.message_id === id || !item.upper_message_id) continue;
        children.set(item.upper_message_id, [...(children.get(item.upper_message_id) ?? []), item]);
      }
      const list = (children.get(id) ?? []).sort(
        (a, b) => Number(a.create_time ?? 0) - Number(b.create_time ?? 0),
      );
      const entries: ForwardEntry[] = [];
      for (const item of list) {
        fetched += 1;
        const sentAt = Number(item.create_time);
        const entry: ForwardEntry = {
          id: item.message_id!,
          sender: names.of(item),
          ...(Number.isFinite(sentAt) && sentAt > 0 ? { sentAt } : {}),
          text: "",
        };
        if (item.deleted) {
          entry.text = imText(locale, "im.context.deleted");
        } else if (item.msg_type === "merge_forward") {
          if (depth >= FORWARD_LIMITS.depth || fetched >= FORWARD_LIMITS.items) {
            entry.nested = "deep";
          } else {
            // 套着的记录：同一次返回里带了它的子消息就直接用，没带再拉一次
            const nested = children.has(item.message_id!)
              ? await build(item.message_id!, depth + 1, items)
              : await build(item.message_id!, depth + 1).catch(() => undefined);
            entry.nested = nested?.length ? nested : "unreadable";
          }
        } else {
          // 套几层都按最外层那条（收到的、或被回复的那段记录）下载
          const parsed = itemContent(item, {
            locale,
            fileMessageId: messageId,
            botOpenId: privateChatId ? this.botOpenId : undefined,
          });
          // 必须有实际的子消息，转发标题、已撤回提示和嵌套读取失败提示都不算。
          readable ||= fetched <= FORWARD_LIMITS.items && this.hasQuoteMaterial(parsed);
          entry.text = parsed.text;
          for (const file of parsed.files) if (files.length < 10) files.push(file);
        }
        entries.push(entry);
      }
      return entries;
    };
    const entries = await build(messageId, 1);
    if (!entries.length || !readable) throw new Error("empty forward");
    return {
      text: renderForward(entries, locale, { filesSkipped: files.length > 0 && !FORWARD_FILES }),
      files: FORWARD_FILES ? files : [],
    };
  }

  /**
   * 回复和话题的上下文：被回复的那条、回复链 / 话题最开始那条、话题里最近几条。读得到多少给多少，
   * 读不到的写明原因（群消息要「获取群组中所有消息」权限，没开通或还没批时飞书拒绝）
   */
  private async readContext(
    inbound: ImInbound,
    request: ImContextRequest,
  ): Promise<{ context: ImContext; files: ImInboundFile[] }> {
    const locale = this.locale();
    const names = this.names();
    const items: ImContextItem[] = [];
    const privateChatId = inbound.chatType === "p2p" ? inbound.chatId : undefined;
    const files: ImInboundFile[] = [];
    let unavailable: ImContext["unavailable"];
    let omitted = 0;
    const toItem = async (
      item: FeishuItem,
      relation: ImContextItem["relation"],
    ): Promise<ImContextItem> => {
      const sentAt = Number(item.create_time);
      let text: string;
      let long = false;
      const quoted = inbound.chatType === "p2p" && relation !== "thread";
      let missing = false;
      if (item.deleted) text = imText(locale, "im.context.deleted");
      else if (item.msg_type === "merge_forward" && relation !== "thread") {
        // 回复的是一段转发的聊天记录（「@机器人 总结一下」）：整段展开
        const forward = await this.readForward(item.message_id!, privateChatId).catch(
          missingUnlessForeign,
        );
        text = forward?.text ?? imText(locale, "im.content.forwardUnreadable");
        long = Boolean(forward);
        missing = quoted && !forward;
      } else {
        const parsed = itemContent(item, {
          locale,
          botOpenId: privateChatId ? this.botOpenId : undefined,
        });
        text = parsed.text;
        missing = quoted && !this.hasQuoteMaterial(parsed);
        if (relation === "parent" && request.files) files.push(...parsed.files);
      }
      return {
        externalId: item.message_id!,
        relation,
        sender: names.of(item),
        ...(item.sender?.id && item.sender.id_type === "open_id"
          ? { senderId: item.sender.id }
          : {}),
        ...(item.sender?.sender_type === "app" && item.sender.id === this.config.appId
          ? { fromSelf: true }
          : {}),
        ...(Number.isFinite(sentAt) && sentAt > 0
          ? { sentAt: new Date(sentAt).toISOString() }
          : {}),
        text,
        ...(missing ? { unavailable: true } : {}),
        ...(long ? { long } : {}),
      };
    };
    const one = async (id: string, relation: ImContextItem["relation"]) => {
      try {
        const item = (await this.getMessage(id, privateChatId)).find(
          (entry) => entry.message_id === id,
        );
        if (item?.deleted && inbound.chatType === "p2p") unavailable ??= "deleted";
        else if (item) items.push(await toItem(item, relation));
      } catch (error) {
        if (error instanceof ForeignChatError) throw error;
        unavailable ??= unavailableOf(error);
      }
    };
    const parent = request.parent ? inbound.replyToExternalId : undefined;
    const root =
      request.root && inbound.rootExternalId !== inbound.replyToExternalId
        ? inbound.rootExternalId
        : undefined;
    if (parent) await one(parent, "parent");
    if (root) await one(root, "root");
    if (request.thread && inbound.threadId) {
      try {
        const result = (await this.client.request({
          method: "GET",
          url: "/open-apis/im/v1/messages",
          params: {
            container_id_type: "thread",
            container_id: inbound.threadId,
            sort_type: "ByCreateTimeDesc",
            page_size: Math.min(50, request.thread + 10),
            with_sender_name: true,
            card_msg_content_type: "user_card_content",
          },
        })) as {
          code?: number;
          data?: { items?: FeishuItem[]; has_more?: boolean };
        };
        if (result.code !== undefined && result.code !== 0) throw result;
        const skip = new Set(
          [inbound.externalId, inbound.replyToExternalId, inbound.rootExternalId].filter(Boolean),
        );
        // 从新到旧排：这条之后才发的不算上下文（列表里还没有这条时就全算）
        const listed = result.data?.items ?? [];
        const self = listed.findIndex((item) => item.message_id === inbound.externalId);
        const others = listed
          .slice(self + 1)
          .filter(
            (item) =>
              item.message_id &&
              !skip.has(item.message_id) &&
              !item.deleted &&
              (!privateChatId || !item.chat_id || item.chat_id === privateChatId),
          );
        const picked = others.slice(0, request.thread);
        omitted = others.length - picked.length;
        for (const item of picked) items.push(await toItem(item, "thread"));
      } catch (error) {
        unavailable ??= unavailableOf(error);
      }
    }
    return {
      context: {
        items,
        ...(omitted > 0 ? { omitted } : {}),
        ...(unavailable ? { unavailable } : {}),
      },
      files: files.slice(0, 10),
    };
  }

  async start(events: ImTransportEvents): Promise<void> {
    this.events = events;
    this.botOpenId = await this.fetchBotOpenId();
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": (data) => {
        // 开着「群里全部消息」时要靠它分辨是不是 @ 了机器人：启动时没拿到就再试一次（这条先按 mentioned_type 判断）
        if (!this.botOpenId) {
          void this.fetchBotOpenId().then((id) => {
            this.botOpenId ??= id;
          });
        }
        const normalized = normalizeFeishu(data, this.botOpenId, this.normalizeOptions());
        // 平台要求 3 秒内确认：要调接口补全的放到后面做，这里立即返回
        if (normalized) this.accept(normalized, events);
      },
      // 动态选项只透传短标识，中枢重新校验。旧版和房主在开发者后台配置的纯字母命令照常支持。
      "application.bot.menu_v6": (data: {
        event_key?: string;
        timestamp?: number | string;
        operator?: { operator_id?: { open_id?: string } };
      }) => {
        const openId = data.operator?.operator_id?.open_id;
        const key = data.event_key?.trim().replace(/^\//, "");
        if (!openId || !key || (!/^[a-z]+$/i.test(key) && !isBotMenuChoice(key))) return;
        events.onMessage({
          externalId: `menu:${key}:${String(data.timestamp ?? Date.now())}`,
          chatId: `${USER_TARGET}${openId}`,
          chatType: "p2p",
          senderId: openId,
          text: `/${key}`,
        });
      },
      ...Object.fromEntries(
        (
          [
            ["im.chat.member.bot.added_v1", "bot_added"],
            ["im.chat.member.bot.deleted_v1", "bot_removed"],
            ["im.chat.disbanded_v1", "disbanded"],
            ["im.chat.updated_v1", "renamed"],
          ] as const
        ).map(([key, kind]) => [
          key,
          (data: ChatEvent) => {
            const event = normalizeGroupEvent(kind, data);
            if (event) events.onGroupEvent?.(event);
          },
        ]),
      ),
      // 返回值就是给飞书的应答：弹提示，并把卡片原地换成处理后的样子
      "card.action.trigger": (data: CardActionEvent) => {
        const action = normalizeCardAction(data);
        const result = action ? events.onAction?.(action) : undefined;
        if (!result) return undefined;
        return {
          ...(result.toast
            ? { toast: { type: result.toast.type, content: result.toast.text } }
            : {}),
          ...(result.rich ? { card: { type: "raw", data: renderFeishuCard(result.rich) } } : {}),
        };
      },
    } as Record<string, (data: never) => unknown>);
    this.socket = new lark.WSClient({
      appId: this.config.appId!,
      appSecret: this.appSecret,
      domain: sdkDomain(this.config.domain),
      loggerLevel: lark.LoggerLevel.error,
      logger: SDK_LOGGER,
      source: "superhive",
      onReady: () => events.onStatus("connected"),
      onReconnected: () => events.onStatus("connected"),
      onError: (error) => events.onStatus("error", error.message),
    });
    await this.socket.start({ eventDispatcher: dispatcher });
  }

  private async fetchBotOpenId(): Promise<string | undefined> {
    try {
      const result = (await this.client.request({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      })) as { bot?: { open_id?: string } };
      return result.bot?.open_id;
    } catch {
      return undefined;
    }
  }

  async chatType(chatId: string): Promise<"p2p" | "group" | undefined> {
    try {
      const result = await this.client.im.chat.get({ path: { chat_id: chatId } });
      const mode = (result.data as { chat_mode?: string } | undefined)?.chat_mode;
      if (mode === "p2p") return "p2p";
      return mode ? "group" : undefined;
    } catch {
      return undefined;
    }
  }

  async chatName(chatId: string): Promise<string | undefined> {
    try {
      const result = await this.client.im.chat.get({ path: { chat_id: chatId } });
      return result.data?.name || undefined;
    } catch {
      return undefined;
    }
  }

  /** 群成员的名字：翻群成员列表（最多翻 10 页），拿不到就算了，由调用方起个默认名 */
  async memberName(chatId: string, userId: string): Promise<string | undefined> {
    try {
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await this.client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: {
            member_id_type: "open_id",
            page_size: 100,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
        const hit = result.data?.items?.find((item) => item.member_id === userId);
        if (hit?.name) return hit.name;
        if (!result.data?.has_more || !result.data.page_token) return undefined;
        pageToken = result.data.page_token;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** 群里最近的消息（补历史）：从新往旧翻页，拿够 limit 条或翻到 sinceMs 为止，再按时间从早到晚返回 */
  async groupHistory(chatId: string, sinceMs: number, limit: number): Promise<ImInbound[]> {
    const items: FeishuHistoryItem[] = [];
    let pageToken: string | undefined;
    try {
      while (items.length < limit) {
        const result = (await this.client.request({
          method: "GET",
          url: "/open-apis/im/v1/messages",
          params: {
            container_id_type: "chat",
            container_id: chatId,
            start_time: String(Math.floor(sinceMs / 1000)),
            sort_type: "ByCreateTimeDesc",
            page_size: 50,
            with_sender_name: true,
            card_msg_content_type: "user_card_content",
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        })) as {
          code?: number;
          msg?: string;
          data?: { items?: FeishuHistoryItem[]; has_more?: boolean; page_token?: string };
        };
        if (result.code !== undefined && result.code !== 0) throw result;
        items.push(...(result.data?.items ?? []));
        if (!result.data?.has_more || !result.data.page_token) break;
        pageToken = result.data.page_token;
      }
    } catch (error) {
      const code = feishuErrorCode(error);
      const message =
        (error as { msg?: string; message?: string } | undefined)?.msg ??
        (error instanceof Error ? error.message : String(error));
      if (code !== undefined && HISTORY_DENIED_CODES.has(code)) {
        throw new ImHistoryDeniedError(`${code} ${message}`);
      }
      throw error instanceof Error ? error : new Error(message);
    }
    const options = this.normalizeOptions();
    const normalized = items
      .slice(0, limit)
      .reverse()
      .flatMap((item) => normalizeHistory(item, chatId, this.botOpenId, options) ?? []);
    // 转发的聊天记录、新版卡片照样展开（机器人自己的卡片反正不记，不用拉；别的机器人的照样展开）；
    // 一条一条来，不挤占接口频率。别的机器人的名字记下来，之后它在群里说话时不用再拉
    const result: ImInbound[] = [];
    for (const { inbound, content } of normalized) {
      if (inbound.fromBot && !inbound.fromSelf && inbound.senderName) {
        this.botNames.set(inbound.senderId, inbound.senderName);
      }
      const pending =
        !inbound.fromSelf && (content.mergeForward || content.rawCard || content.shareChatId);
      result.push(
        pending
          ? await timeout(this.complete(inbound, content, undefined), COMPLETE_TIMEOUT_MS, () =>
              this.degraded(inbound, content, undefined),
            )
          : inbound,
      );
    }
    return result;
  }

  /**
   * 机器人菜单按钮：飞书的「千人千面菜单」，只给 ownerActorId 这个人看。按飞书文档，这种按用户下发的菜单
   * 不用去开发者后台配、不用发版（应用级的全局菜单才要）。
   * 每次调都整份覆盖。点了按钮平台推 application.bot.menu_v6（事件 key 就是我们写的 command），
   * start 里把它变成这个人发来的一条 /命令
   */
  async setBotMenu(ownerActorId: string, items: ImBotMenuItem[]): Promise<void> {
    if (!items.length || items.length > FEISHU_MENU_ITEMS)
      throw new Error(`机器人菜单一级要放 1～${FEISHU_MENU_ITEMS} 项，收到 ${items.length} 项`);
    // 每一项要么点了有命令，要么点得开子按钮，不然发出去是个空按钮
    const blank = [...items, ...items.flatMap((item) => item.children ?? [])].find(
      (item) => !(item.children?.length || item.command),
    );
    if (blank) throw new Error(`机器人菜单的「${blank.name}」既没有命令也没有子按钮`);
    // 子按钮超出的飞书照样不报错、直接不显示；菜单最多两层，子按钮下面不能再分
    for (const item of items) {
      const children = item.children ?? [];
      if (children.length > FEISHU_MENU_CHILDREN)
        throw new Error(
          `机器人菜单的「${item.name}」最多放 ${FEISHU_MENU_CHILDREN} 个子按钮，收到 ${children.length} 个`,
        );
    }
    const nested = items
      .flatMap((item) => item.children ?? [])
      .find((child) => child.children?.length);
    if (nested) throw new Error(`机器人菜单的「${nested.name}」是子按钮，下面不能再分一层`);
    await this.botMenuRequest("POST", {
      user_id: ownerActorId,
      bot_menu: { bot_menu_items: items.map(feishuMenuItem) },
    });
  }

  /** 收回这个人的机器人菜单按钮（连接删掉时）；本来就没有（40000027）也算收掉了 */
  async deleteBotMenu(ownerActorId: string): Promise<void> {
    await this.botMenuRequest("DELETE", { user_id: ownerActorId }, [40000027]);
  }

  /**
   * 机器人菜单接口（bot/v3/bot_menu）：Lark 国际版没有，什么都不发。飞书回了错误码就抛出，消息里带上
   * 飞书的错误码和说明（okCodes 里的算成功）。这个接口的错误多数是 HTTP 400 带回来的，SDK 对 4xx 直接抛错、
   * 不会返回 { code }，所以抛出来的也要认
   */
  private async botMenuRequest(
    method: "POST" | "DELETE",
    data: Record<string, unknown>,
    okCodes: number[] = [],
  ): Promise<void> {
    if (this.config.domain === "lark") return;
    let result: { code?: number; msg?: string };
    try {
      result = (await this.client.request({
        method,
        url: "/open-apis/bot/v3/bot_menu",
        params: { user_id_type: "open_id" },
        data,
      })) as { code?: number; msg?: string };
    } catch (error) {
      if (okCodes.includes(feishuErrorCode(error) ?? -1)) return;
      throw botMenuFailure(error);
    }
    if (result.code === 0 || okCodes.includes(result.code!)) return;
    throw new Error(
      result.msg
        ? `${result.msg}（${String(result.code)}）`
        : imText(this.locale(), "im.error.code", { code: String(result.code) }),
    );
  }

  /**
   * 记着开通了、飞书上还没批下来的能力：查「租户授权状态」（不需要额外权限），没列出、或列出没授予的都算没批
   */
  async pendingCapabilities(): Promise<string[] | undefined> {
    const wanted = Object.entries(CAPABILITY_SCOPES).filter(([key]) => this.config[key] === "1");
    if (!wanted.length) return [];
    try {
      const result = (await this.client.request({
        method: "GET",
        url: "/open-apis/application/v6/scopes",
      })) as {
        code?: number;
        data?: {
          scopes?: Array<{ scope_name?: string; grant_status?: number; scope_type?: string }>;
        };
      };
      if (result.code !== undefined && result.code !== 0) return undefined;
      const granted = new Set(
        (result.data?.scopes ?? [])
          .filter(
            (scope) => scope.grant_status === 1 && (scope.scope_type ?? "tenant") === "tenant",
          )
          .map((scope) => scope.scope_name),
      );
      return wanted.filter(([, scope]) => !granted.has(scope)).map(([key]) => key);
    } catch {
      return undefined;
    }
  }

  async sendText(chatId: string, text: string, replyTo?: string): Promise<string | undefined> {
    return this.send(chatId, "text", JSON.stringify({ text }), replyTo);
  }

  /**
   * 发消息卡片；卡片被拒（客户端或格式不支持等）时退回纯文本，消息不丢。
   * 带图片的卡片被拒时先去掉图片（只列名字）再发一次，绝不因为图片发不出卡片；
   * 图片没放进卡片（放不下、去掉了、改发了文字）时告诉调用方，由它另外发图
   */
  async sendRich(
    chatId: string,
    rich: ImRich,
    fallback: string,
    replyTo?: string,
    hooks?: { onImagesDropped?(): void },
  ): Promise<string | undefined> {
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
    const first = renderFeishuCardInfo(rich);
    try {
      const id = await this.send(chatId, "interactive", JSON.stringify(first.card), replyTo);
      if (first.imagesDropped) hooks?.onImagesDropped?.();
      return id;
    } catch (error) {
      const images = richHasImages(rich) && !first.imagesDropped;
      if (images) {
        try {
          const plain = renderFeishuCardInfo(rich, true);
          const id = await this.send(chatId, "interactive", JSON.stringify(plain.card), replyTo);
          console.warn(`[im] 飞书带图片的卡片发送失败，已去掉图片重发：${reason(error)}`);
          hooks?.onImagesDropped?.();
          return id;
        } catch {
          // 去掉图片也发不出：下面改发文字
        }
      }
      console.warn(`[im] 飞书卡片发送失败，已改发文字：${reason(error)}`);
      if (richHasImages(rich)) hooks?.onImagesDropped?.();
      return this.sendText(chatId, fallback, replyTo);
    }
  }

  private async send(
    chatId: string,
    msgType: "text" | "interactive" | "image" | "file",
    content: string,
    replyTo?: string,
  ): Promise<string | undefined> {
    // 菜单点击等没有原消息可引用
    if (replyTo && !replyTo.startsWith("menu:")) {
      try {
        const result = await this.client.im.message.reply({
          path: { message_id: replyTo },
          data: { msg_type: msgType, content },
        });
        if (result.code === 0) return result.data?.message_id;
      } catch {
        // 原消息被撤回等情况下退回到直接发到会话；内容本身有问题时下面会再报错
      }
    }
    // user: 前缀表示发到这个人的私聊：按 open_id 直接发，不要求对方先在私聊里说过话
    const toUser = chatId.startsWith(USER_TARGET);
    const result = await this.client.im.message.create({
      params: { receive_id_type: toUser ? "open_id" : "chat_id" },
      data: {
        receive_id: toUser ? chatId.slice(USER_TARGET.length) : chatId,
        msg_type: msgType,
        content,
      },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
    return result.data?.message_id;
  }

  async updateRich(externalId: string, rich: ImRich): Promise<void> {
    const result = await this.client.im.message.patch({
      path: { message_id: externalId },
      data: { content: JSON.stringify(renderFeishuCard(rich)) },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
  }

  async react(externalId: string, emoji: string): Promise<string | undefined> {
    const result = await this.client.im.messageReaction.create({
      path: { message_id: externalId },
      data: { reaction_type: { emoji_type: emoji } },
    });
    if (result.code !== 0)
      throw result.msg
        ? new Error(result.msg)
        : new ImTextError(serverText("error.im.feishuCode", { code: String(result.code) }));
    return result.data?.reaction_id;
  }

  async unreact(externalId: string, reactionId: string): Promise<void> {
    await this.client.im.messageReaction.delete({
      path: { message_id: externalId, reaction_id: reactionId },
    });
  }

  /** 上传图片拿 image_key：发图片消息、放进卡片都用它（需要 im:resource 权限，图片不超过 10 MB） */
  async uploadImage(file: { name: string; mime: string; data: Buffer }): Promise<string> {
    const uploaded = (await this.client.im.image.create({
      data: { image_type: "message", image: file.data },
    })) as {
      code?: number;
      msg?: string;
      image_key?: string;
      data?: { image_key?: string };
    } | null;
    const key = uploaded?.image_key ?? uploaded?.data?.image_key;
    if (!key) {
      if (uploaded?.msg) throw new Error(uploaded.msg);
      throw new ImTextError(serverText("error.im.feishuNoImageKey"));
    }
    return key;
  }

  async sendFile(
    chatId: string,
    file: { name: string; mime: string; kind: "image" | "file"; data: Buffer },
    replyTo?: string,
  ): Promise<string | undefined> {
    if (file.kind === "image") {
      const key = await this.uploadImage(file);
      return this.send(chatId, "image", JSON.stringify({ image_key: key }), replyTo);
    }
    const uploaded = (await this.client.im.file.create({
      data: {
        file_type: feishuFileType(file.name),
        file_name: file.name,
        // 上传用流的 path 作为文件名
        file: Object.assign(Readable.from(file.data), { path: file.name }) as unknown as Buffer,
      },
    })) as { file_key?: string; data?: { file_key?: string } } | null;
    const key = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!key) throw new ImTextError(serverText("error.im.feishuNoFileKey"));
    return this.send(chatId, "file", JSON.stringify({ file_key: key }), replyTo);
  }

  async download(externalId: string, file: ImInboundFile): Promise<{ name: string; data: Buffer }> {
    const resource = await this.client.im.messageResource.get({
      params: { type: file.kind === "image" ? "image" : "file" },
      path: { message_id: file.messageId ?? externalId, file_key: file.key },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of resource.getReadableStream()) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > 20 * 1024 * 1024) throw new ImTextError(serverText("error.im.fileTooLarge"));
      chunks.push(buffer);
    }
    return {
      name: file.name ?? (file.kind === "image" ? `飞书图片-${file.key.slice(-8)}.png` : file.key),
      data: Buffer.concat(chunks),
    };
  }

  async close(): Promise<void> {
    this.socket?.close({ force: true });
    this.socket = undefined;
  }
}

async function botName(
  appId: string,
  appSecret: string,
  domain: string,
): Promise<string | undefined> {
  try {
    const client = new lark.Client({
      appId,
      appSecret,
      domain: sdkDomain(domain),
      loggerLevel: lark.LoggerLevel.error,
      logger: SDK_LOGGER,
    });
    const result = (await client.request({ method: "GET", url: "/open-apis/bot/v3/info" })) as {
      bot?: { app_name?: string };
    };
    return result.bot?.app_name;
  } catch {
    return undefined;
  }
}

/** 飞书文件上传要求的类型：常见办公格式按扩展名，其余一律 stream */
function feishuFileType(name: string): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf") return "pdf";
  if (ext === "doc" || ext === "docx") return "doc";
  if (ext === "xls" || ext === "xlsx" || ext === "csv") return "xls";
  if (ext === "ppt" || ext === "pptx") return "ppt";
  if (ext === "mp4") return "mp4";
  if (ext === "opus") return "opus";
  return "stream";
}

export const feishuDriver: ImChannelDriver = {
  channel: "feishu",
  maxTextLength: 4000,
  richTextLength: FEISHU_CARD_BODY_LIMIT,
  capabilities: FEISHU_CAPABILITIES,
  capabilitiesFor: feishuCapabilitiesFor,
  async login(callbacks: ImLoginCallbacks): Promise<ImLoginResult> {
    let domain = "feishu";
    const upgradeAppId = callbacks.upgrade?.config.appId;
    const result = await lark.registerApp({
      source: "superhive",
      signal: callbacks.signal,
      // 新扫码时还不知道是飞书还是 Lark，一律按飞书申请；更新 Lark 的应用时不带 Lark 没有的权限
      addons: addonsFor(callbacks.upgrade?.config.domain),
      // 更新授权：扫码后更新这个已有应用（确认页列出新增的权限和事件），不新建、也不用自己选应用
      ...(upgradeAppId ? { appId: upgradeAppId } : {}),
      appPreset: {
        name: imText(imLocaleOf(callbacks.locale), "im.feishu.appName"),
        desc: imText(imLocaleOf(callbacks.locale), "im.feishu.appDesc"),
      },
      onQRCodeReady: (info) => callbacks.onQr(info.url, info.expireIn),
      onStatusChange: (info) => {
        if (info.status === "domain_switched") domain = "lark";
      },
    });
    const ownerActorId = result.user_info?.open_id;
    if (!ownerActorId) throw new ImTextError(serverText("error.im.noIdentity"));
    if (result.user_info?.tenant_brand === "lark") domain = "lark";
    const name = await botName(result.client_id, result.client_secret, domain);
    return {
      ownerActorId,
      label: name ?? imText(imLocaleOf(callbacks.locale), "im.feishu.label"),
      config: {
        appId: result.client_id,
        domain,
        ...Object.fromEntries(feishuCapabilitiesFor({ domain }).map((key) => [key, "1"])),
      },
      secret: result.client_secret,
      identityKey: "appId",
    };
  },
  createTransport({ config, secret, locale }) {
    return new FeishuTransport(config, secret, locale);
  },
};

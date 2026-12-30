import { createHash } from "node:crypto";
import type { ChatMessage, ImGroupLevel } from "@superhive/protocol";
import type { ImRich } from "./types.js";

/**
 * 一个飞书群对应一个房间：和平台无关的纯规则（推不推、群里能出现什么、房间 ID 和成员名怎么取）。
 * 设计说明见 docs/research/feishu-group-room.md。
 */

export type GroupDeliveryContext = {
  /** 这条消息所在的任务是从这个群里发起的 */
  fromGroup: boolean;
  /** 同一条已经按房主私聊档位推给房主了 */
  pushedPrivately: boolean;
  mentionsAgent: boolean;
  parentSenderType: ChatMessage["senderType"] | undefined;
  /** 上一条是子任务回执，但这是被人直接派活的那个 Agent 在回执唤醒后交给这位人的汇报：按直接回复推 */
  reportsBack: boolean;
};

/** 房间里的新消息推不推进绑定的群；只看群自己的档位，和房主私聊档位无关 */
export function decideGroupDelivery(
  level: ImGroupLevel,
  message: ChatMessage,
  context: GroupDeliveryContext,
): "now" | "batch" | "skip" {
  if (message.senderType !== "agent") return "skip";
  if (message.kind && !["progress", "question"].includes(message.kind)) return "skip";
  // 权限申请、执行中的提问（approval.ask）只给房主（私聊卡片），群里谁都不能批、不能答
  if (message.approval) return "skip";
  if (message.via) return "skip";
  if (message.kind === "progress") return context.fromGroup && level !== "quiet" ? "now" : "skip";
  if (message.kind === "question") return context.fromGroup ? "now" : "skip";
  // Agent 之间的往来不推（委派、子任务的回复、中间 Agent 收到回执后回给上游的）
  if (context.mentionsAgent || (context.parentSenderType === "agent" && !context.reportsBack)) {
    return "skip";
  }
  if (context.fromGroup) return "now";
  if (level === "room" && !context.pushedPrivately) return "batch";
  return "skip";
}

/** 只有房主能点的按钮：群里的卡片一律去掉（服务端另外按操作人校验） */
const GROUP_SAFE_ACTIONS = new Set(["answer"]);

const HOME_PATH = /(?:\/Users|\/home)\/[^/\s"'`)]+|[A-Za-z]:\\Users\\[^\\\s"'`)]+/g;
/** 网址里的登录票、设置令牌：群里谁点都会以房主身份进入 */
const SECRET_PARAMS = ["login", "setup", "token", "ticket"];

/** 推进群的文字：本机的用户目录换成 ~，网址里的票据参数去掉 */
export function redactForGroup(text: string): string {
  return stripSecretUrls(text.replace(HOME_PATH, "~"));
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`)]+/g;

/** 文字里每个网址都去掉登录票、设置令牌这类参数（其余字原样） */
export function stripSecretUrls(text: string): string {
  return text.replace(URL_PATTERN, (raw) => stripSecretParams(raw));
}

/**
 * Hive 自己签发的房主凭据（owner-devices.ts）：飞书登录票 hoi_<载荷>.<签名>、配对登录票 hop_、房主设备令牌 hod_。
 * 前后不能紧挨着 base64url 字符，免得把更长的一串截一半
 */
const HIVE_OWNER_TOKEN =
  /(?<![A-Za-z0-9_-])(?:hoi_[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{43}|ho[pd]_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g;
const HIVE_OWNER_TOKEN_ONLY = new RegExp(`^(?:${HIVE_OWNER_TOKEN.source})$`);

/**
 * 是不是 Hive 签发的房主凭据。飞书票再看载荷是不是「连接.签发时间.到期时间.随机数」；
 * 签名不按本机密钥校验：别的 Hive（另一台电脑、换过密钥的）签的票一样能以房主身份登录那边，同样要去掉
 */
export function isHiveOwnerToken(value: string): boolean {
  if (!HIVE_OWNER_TOKEN_ONLY.test(value)) return false;
  if (!value.startsWith("hoi_")) return true;
  const payload = Buffer.from(value.slice(4, value.indexOf(".")), "base64url").toString();
  return /^[^.\s]+\.\d{10,}\.\d{10,}\.[A-Za-z0-9_-]+$/.test(payload);
}

/**
 * 进房间的文字里去掉 Hive 签发的房主登录票，不管是谁发的（人单条转发 Hive 发的文字、贴登录链接来排查）：
 * 进了房间 Agent 和访客都看得到、都能拿去以房主身份登录，排查看网址的其余部分就够了。
 * 网址参数里的整个参数去掉，别处单独出现的换成「hoi_***」；别的应用的 token / ticket 参数不动
 */
export function stripHiveTickets(text: string): string {
  if (!/ho[ipd]_/.test(text)) return text;
  return text
    .replace(URL_PATTERN, (raw) => dropQueryParams(raw, (_key, value) => isHiveOwnerToken(value)))
    .replace(HIVE_OWNER_TOKEN, (token) =>
      isHiveOwnerToken(token) ? `${token.slice(0, 4)}***` : token,
    );
}

export function stripSecretParams(raw: string): string {
  return dropQueryParams(raw, (key) => SECRET_PARAMS.includes(key));
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/**
 * 去掉网址查询串里的某些参数，其余字一个不改：不经 URL 对象重新拼，免得网址后面紧跟的中文
 * （「…#build，看看」）被转成 %E7… 改乱了原话；参数名、值按解码后的比
 */
function dropQueryParams(raw: string, drop: (key: string, value: string) => boolean): string {
  const queryAt = raw.indexOf("?");
  const hashAt = raw.indexOf("#");
  if (queryAt < 0 || (hashAt >= 0 && hashAt < queryAt)) return raw;
  const end = hashAt < 0 ? raw.length : hashAt;
  const parts = raw.slice(queryAt + 1, end).split("&");
  const kept = parts.filter((part) => {
    const eq = part.indexOf("=");
    if (eq < 0) return true;
    return !drop(decoded(part.slice(0, eq)), decoded(part.slice(eq + 1)));
  });
  if (kept.length === parts.length) return raw;
  const query = kept.filter(Boolean).join("&");
  return `${raw.slice(0, queryAt)}${query ? `?${query}` : ""}${raw.slice(end)}`;
}

/** 发到群里的卡片：去掉只有房主能点的按钮、票据参数和本机路径 */
export function redactRichForGroup(rich: ImRich): ImRich {
  const next: ImRich = { ...rich, summary: redactForGroup(rich.summary) };
  if (next.body) next.body = redactForGroup(next.body);
  if (next.note) next.note = redactForGroup(next.note);
  if (next.quote) next.quote = { ...next.quote, text: redactForGroup(next.quote.text) };
  if (next.fields) {
    next.fields = next.fields.map((field) => ({ ...field, value: redactForGroup(field.value) }));
  }
  if (next.sender) next.sender = { ...next.sender, meta: redactForGroup(next.sender.meta) };
  delete next.footer;
  delete next.footerOf;
  delete next.sessionForm;
  delete next.source;
  // 「还有 N 件等你处理」只给房主私聊：群里谁都看得到，按钮也只有房主能点
  delete next.pending;
  const safe = <T extends { value: Record<string, string> }>(items: T[] | undefined) =>
    (items ?? []).filter((item) => GROUP_SAFE_ACTIONS.has(item.value.do ?? ""));
  if (next.sections) {
    next.sections = next.sections.map((section) => {
      const { menu, ...rest } = section;
      const kept = safe(menu);
      return {
        ...rest,
        ...(section.sender
          ? { sender: { ...section.sender, meta: redactForGroup(section.sender.meta) } }
          : {}),
        body: redactForGroup(section.body),
        ...(kept.length ? { menu: kept } : {}),
      };
    });
  }
  if (next.details) {
    next.details = next.details.map((detail) => ({ ...detail, body: redactForGroup(detail.body) }));
  }
  if (next.steps) {
    next.steps = next.steps.map((step) => ({
      ...step,
      ...(step.detail ? { detail: redactForGroup(step.detail) } : {}),
    }));
  }
  if (next.actions) {
    const actions = safe(next.actions);
    if (actions.length) next.actions = actions;
    else delete next.actions;
  }
  if (next.menu) {
    const menu = safe(next.menu);
    if (menu.length) next.menu = menu;
    else delete next.menu;
  }
  if (next.more) {
    const actions = safe(next.more.actions);
    if (actions.length) next.more = { ...next.more, actions };
    else delete next.more;
  }
  if (next.link) next.link = { ...next.link, url: stripSecretParams(next.link.url) };
  return next;
}

/** 房间 ID：群名能转成 ASCII 的用转写，中文等用 feishu-<群 ID 摘要>；撞了由调用方加后缀 */
export function roomIdForGroup(name: string, chatId: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  if (ascii.length >= 3) return ascii;
  return `feishu-${createHash("sha256").update(chatId).digest("hex").slice(0, 8)}`;
}

/** 房间成员名：飞书名字去掉不能用的字符；空了用「飞书用户-末 4 位」 */
export function guestBaseName(name: string | undefined, openId: string): string {
  const cleaned = (name ?? "")
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .slice(0, 24);
  return cleaned || `feishu-${openId.slice(-4)}`;
}

/** 同名时区分：加 open_id 末 4 位（还撞就再加序号） */
export function guestNameCandidates(base: string, openId: string): string[] {
  const tail = openId.replace(/[^\w]/g, "").slice(-4) || "user";
  return [
    base,
    `${base}-${tail}`.slice(0, 32),
    ...[2, 3, 4, 5].map((n) => `${base}-${tail}${n}`.slice(0, 32)),
  ];
}

/** 每个访客的发言频率上限：每分钟 6 条、每小时 60 条 */
export const GUEST_RATE = { perMinute: 6, perHour: 60 } as const;

export class GuestRateLimiter {
  private readonly hits = new Map<string, number[]>();

  /** 记一次；超限返回 false（超限的那次不计入） */
  take(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < 60 * 60_000);
    const lastMinute = recent.filter((at) => now - at < 60_000).length;
    if (lastMinute >= GUEST_RATE.perMinute || recent.length >= GUEST_RATE.perHour) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

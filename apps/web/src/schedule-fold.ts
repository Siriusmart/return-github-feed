import { isGroupChatter, type ChatMessage, type Invocation } from "@superhive/protocol";
import { t } from "./i18n";
import { scheduleTitle } from "./schedules";
import { serverString } from "./server-text";
import {
  canMergeReceiptInto,
  compactReceiptMeta,
  isSameAgentTurn,
  isTurnProcessMessage,
  isTurnReplyHost,
  type DisplayItem,
  type InvocationsByMessage,
  type MergedEntryItem,
} from "./turn-fold";

/** 单条定时触发消息的结构化信息：优先读服务端 text.params，旧数据退回正文解析 */
export type ScheduleTriggerMeta = {
  agent: string;
  title: string;
  task: string;
  originSeq?: number;
  originMessageId?: string;
  runAt?: string;
  requester?: string;
  everyMinutes?: number;
  occurrence?: number;
  until?: string;
  scheduleId?: string;
  /** 是否成功拆出了任务正文与系统提示；为 false 时展开态直接显示原消息正文 */
  structured: boolean;
};

export type ScheduleBadgeTone = "active" | "pending" | "attention" | "done" | "muted";

/** 一轮已结束、可安全收拢进定时批次的定时执行（触发消息 + 0 或多条常规 Agent 汇报） */
export type ScheduleRun = {
  trigger: MergedEntryItem;
  replies: MergedEntryItem[];
  hasReply: boolean;
  /** 这一轮包含的所有消息 id（含触发、回复以及回复并入的同轮过程/回执） */
  ids: string[];
};

/** 连续 ≥ 2 轮同日已结束常规定时执行折成的批次 */
export type ScheduleFoldItem = {
  type: "schedule-fold";
  /** 这批第一条触发消息 id：作 React key 和默认展开键 */
  key: string;
  runs: ScheduleRun[];
  /** 这批里全部消息 id：跳转任一条时都能自动展开这一批 */
  ids: string[];
  /** 第一轮是否跨天（日期分隔线画在折叠条上方） */
  newDay: boolean;
};

export type TimelineDisplayItem = DisplayItem | ScheduleFoldItem;

const MIN_FOLD_RUNS = 2;

const LEGACY_SCHEDULE_BODY =
  /^⏰\s*(?:定时任务|Scheduled task)[^\n]*\n[^\n]*\n([\s\S]+?)(?:\n[（(](?:服务端到点|Sent by the server)[\s\S]*)?$/u;
const LEGACY_ORIGIN_SEQ = /(?:于\s*#(\d+)\s*设定|in\s*#(\d+))/i;
const LEGACY_RUN_AT = /(?:计划\s*([^；;）)]+)|due\s+([^;)]+))/i;
const LEGACY_OCCURRENCE = /(?:第\s*(\d+)\s*次|run\s+(\d+))/i;
const LEGACY_EVERY_MINUTES = /(?:每\s*(\d+)\s*分钟|every\s+(\d+)\s*min)/i;
const LEGACY_UNTIL = /(?:到\s*([^；;）)]+?)\s*为止|until\s+([^;)]+))/i;
const LEGACY_REQUESTER = /(?:Hive\s*代\s*(\S+)\s*发出|sent by Hive for\s+([^)]+))/i;
const LEGACY_SCHEDULE_ID = /(?:定时任务\s*ID[：:]\s*([^\s）)]+)|Schedule ID:\s*([^\s)]+))/i;
const LEADING_MENTIONS = /^(?:\s*@[^\s@]+)+\s*/u;
const LEADING_AGENT = /^\s*@([^\s@]+)/u;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/** 解析定时触发消息（kind="schedule"）的短标题、目标 Agent、计划时间、周期、原设定序号和任务备忘 */
export function scheduleTriggerMeta(message: ChatMessage): ScheduleTriggerMeta | undefined {
  if (message.kind !== "schedule" || message.deletedAt) return undefined;

  if (message.text?.key === "schedule.trigger") {
    const params = message.text.params;
    const agent =
      nonEmptyString(params?.agent) ??
      message.mentions[0] ??
      LEADING_AGENT.exec(message.content)?.[1] ??
      "";
    const task = nonEmptyString(params?.task) ?? "";
    const originSeq = positiveInt(params?.originSeq);
    const runAt = params?.runAt
      ? serverString(params.runAt, typeof params.runAt === "string" ? params.runAt : "").trim()
      : undefined;
    const requester = nonEmptyString(params?.requester) ?? message.senderName;
    const scheduleId = nonEmptyString(params?.id);
    const rawRecurrence = params?.recurrence;
    const recurrence =
      rawRecurrence &&
      typeof rawRecurrence === "object" &&
      rawRecurrence.key === "schedule.recurrence"
        ? rawRecurrence.params
        : undefined;
    const everyMinutes = positiveInt(recurrence?.minutes);
    const occurrence = positiveInt(recurrence?.occurrence);
    const until = recurrence?.until
      ? serverString(
          recurrence.until,
          typeof recurrence.until === "string" ? recurrence.until : "",
        ).trim()
      : undefined;
    return {
      agent,
      title: task ? scheduleTitle(task) : t("定时触发"),
      task,
      ...(originSeq !== undefined ? { originSeq } : {}),
      ...(message.replyToMessageId ? { originMessageId: message.replyToMessageId } : {}),
      ...(runAt ? { runAt } : {}),
      ...(requester ? { requester } : {}),
      ...(everyMinutes !== undefined ? { everyMinutes } : {}),
      ...(occurrence !== undefined ? { occurrence } : {}),
      ...(until ? { until } : {}),
      ...(scheduleId ? { scheduleId } : {}),
      structured: Boolean(task),
    };
  }

  const normalized = message.content.replace(/\r\n?/g, "\n");
  const agent = message.mentions[0] ?? LEADING_AGENT.exec(normalized)?.[1] ?? "";
  const stripped = normalized.replace(LEADING_MENTIONS, "").trim();
  const bodyMatch = LEGACY_SCHEDULE_BODY.exec(stripped);
  const task = bodyMatch?.[1]?.trim() ?? "";
  const headerLine = stripped.split("\n", 1)[0] ?? "";
  const originMatch = LEGACY_ORIGIN_SEQ.exec(headerLine);
  const originSeq = positiveInt(originMatch?.[1] ?? originMatch?.[2]);
  const runAtMatch = LEGACY_RUN_AT.exec(headerLine);
  const runAt = nonEmptyString(runAtMatch?.[1] ?? runAtMatch?.[2]);
  const occMatch = LEGACY_OCCURRENCE.exec(headerLine);
  const occurrence = positiveInt(occMatch?.[1] ?? occMatch?.[2]);
  const everyMatch = LEGACY_EVERY_MINUTES.exec(headerLine);
  const everyMinutes = positiveInt(everyMatch?.[1] ?? everyMatch?.[2]);
  const untilMatch = LEGACY_UNTIL.exec(headerLine);
  const until = nonEmptyString(untilMatch?.[1] ?? untilMatch?.[2]);
  const reqMatch = LEGACY_REQUESTER.exec(headerLine);
  const requester = nonEmptyString(reqMatch?.[1] ?? reqMatch?.[2]) ?? message.senderName;
  const idMatch = LEGACY_SCHEDULE_ID.exec(stripped);
  const scheduleId = nonEmptyString(idMatch?.[1] ?? idMatch?.[2]);

  const fallbackText = stripped.replace(/^⏰\s*(?:定时任务|Scheduled task)[：:\s]*/u, "").trim();
  const titleSource = task || fallbackText;
  return {
    agent,
    title: titleSource ? scheduleTitle(titleSource) : t("定时触发"),
    task: task || fallbackText,
    ...(originSeq !== undefined ? { originSeq } : {}),
    ...(message.replyToMessageId ? { originMessageId: message.replyToMessageId } : {}),
    ...(runAt ? { runAt } : {}),
    ...(requester ? { requester } : {}),
    ...(everyMinutes !== undefined ? { everyMinutes } : {}),
    ...(occurrence !== undefined ? { occurrence } : {}),
    ...(until ? { until } : {}),
    ...(scheduleId ? { scheduleId } : {}),
    structured: Boolean(bodyMatch?.[1]),
  };
}

/** 周期规则的简短展示（展开详情里使用）：「每 15 分钟 · 第 3 次 · 到 …」 */
export function formatScheduleMetaRepeat(meta: ScheduleTriggerMeta): string | undefined {
  if (!meta.everyMinutes && !meta.occurrence) return undefined;
  const every = meta.everyMinutes
    ? meta.everyMinutes % 60 === 0
      ? t("每 {0} 小时", { 0: meta.everyMinutes / 60 })
      : t("每 {0} 分钟", { 0: meta.everyMinutes })
    : undefined;
  const parts = [
    every,
    meta.occurrence !== undefined ? t("第 {0} 轮", { 0: meta.occurrence }) : undefined,
    meta.until ? t("到 {0}", { 0: meta.until }) : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** 引用定时触发消息时的简洁摘录行（不带大段系统防注入模板） */
export function scheduleQuoteExcerpt(message: ChatMessage): string[] | undefined {
  const meta = scheduleTriggerMeta(message);
  if (!meta) return undefined;
  return [
    meta.agent
      ? `⏰ ${t("定时触发")} · ${meta.title} · @${meta.agent}`
      : `⏰ ${t("定时触发")} · ${meta.title}`,
  ];
}

/** 单条定时触发卡片上的精简状态标签；与左侧定时面板口径一致 */
export function scheduleTriggerStatus(
  invocations: readonly Invocation[] | undefined,
  agentOnline: boolean,
  fallbackOutcome: "reply" | "abnormal" | "no_reply" | "none" = "none",
): { label: string; tone: ScheduleBadgeTone } | undefined {
  const invocation = invocations?.[0];
  if (invocation) {
    switch (invocation.status) {
      case "queued":
        return agentOnline
          ? { label: t("排队中"), tone: "active" }
          : { label: t("等待 Agent 上线"), tone: "pending" };
      case "running":
      case "cancelling":
        return { label: t("执行中"), tone: "active" };
      case "waiting_human":
        return { label: t("等人处理"), tone: "attention" };
      case "blocked":
        return { label: t("等待批准"), tone: "attention" };
      case "completed":
        return invocation.replyMessageId || fallbackOutcome === "reply"
          ? { label: t("已完成"), tone: "done" }
          : { label: t("无新动态"), tone: "muted" };
      case "failed":
        return { label: t("失败"), tone: "attention" };
      case "timed_out":
        return { label: t("结果未知"), tone: "attention" };
      case "cancelled":
        return { label: t("已停止"), tone: "muted" };
    }
  }
  if (fallbackOutcome === "reply") return { label: t("已完成"), tone: "done" };
  if (fallbackOutcome === "no_reply") return { label: t("无新动态"), tone: "muted" };
  if (fallbackOutcome === "abnormal") return { label: t("未正常完成"), tone: "attention" };
  return undefined;
}

/** 定时触发卡片收起时，哪些调用仍必须露出操作条（非正常完成或有待处理状态） */
export function needsSurfacedScheduleChip(invocation: Invocation): boolean {
  return invocation.status !== "completed";
}

function mentionsAnyHuman(
  message: ChatMessage,
  triggerRequester: string,
  isHuman?: (name: string) => boolean,
): boolean {
  const requesterLower = triggerRequester.toLocaleLowerCase();
  return message.mentions.some(
    (name) => name.toLocaleLowerCase() === requesterLower || Boolean(isHuman?.(name)),
  );
}

/** 某条消息上是否挂着尚未正常结束的调用（执行中、排队、失败、超时、待决定、已停止） */
function hasNonCompletedInvocation(messageId: string, byMessage?: InvocationsByMessage): boolean {
  const list = byMessage?.get(messageId);
  if (!list?.length) return false;
  return list.some((invocation) => invocation.status !== "completed");
}

function itemMessageIds(item: MergedEntryItem): string[] {
  return [
    ...item.processEntries.map((step) => step.message.id),
    item.entry.message.id,
    ...item.receiptEntries.map((receipt) => receipt.message.id),
  ];
}

function mergedEntryHasUnsurfacedInvocation(
  item: MergedEntryItem,
  byMessage?: InvocationsByMessage,
): boolean {
  if (!byMessage) return false;
  for (const id of itemMessageIds(item)) {
    if (hasNonCompletedInvocation(id, byMessage)) return true;
  }
  return false;
}

/** 判断一条紧跟定时触发的消息是否属于可安全折叠的「常规 Agent 汇报」 */
function isFoldableScheduleReply(
  item: MergedEntryItem,
  trigger: ChatMessage,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): boolean {
  const { message } = item.entry;
  if (message.deletedAt || message.parentMessageId !== trigger.id) return false;
  if (message.senderType !== "agent" || message.kind) return false;
  if (message.approval || message.question) return false;
  if (mentionsAnyHuman(message, trigger.senderName, isHuman)) return false;
  if (mergedEntryHasUnsurfacedInvocation(item, byMessage)) return false;
  // 过程消息或回执里如果提到了人，也不能悄悄折掉
  for (const step of item.processEntries) {
    if (step.message.deletedAt || mentionsAnyHuman(step.message, trigger.senderName, isHuman))
      return false;
  }
  for (const receipt of item.receiptEntries) {
    if (receipt.message.deletedAt || mentionsAnyHuman(receipt.message, trigger.senderName, isHuman))
      return false;
  }
  return true;
}

/**
 * 尝试从 items[start] 开始匹配一轮可安全折叠的定时执行。
 * 只要出现执行中/排队/失败/超时/已停止/提问/审批/异常说明/@人汇报/缺失已交付回复，就返回 undefined（整轮保留在主时间线）。
 */
function matchFoldableRun(
  items: readonly DisplayItem[],
  start: number,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): { run: ScheduleRun; nextIndex: number } | undefined {
  const first = items[start];
  if (!first || first.type !== "entry") return undefined;
  const trigger = first.entry.message;
  if (trigger.kind !== "schedule" || trigger.deletedAt) return undefined;
  if (first.processEntries.length > 0 || first.receiptEntries.length > 0) return undefined;

  const triggerInvocations = byMessage?.get(trigger.id) ?? [];
  if (triggerInvocations.some((invocation) => invocation.status !== "completed")) return undefined;

  const replies: MergedEntryItem[] = [];
  let cursor = start + 1;
  while (cursor < items.length) {
    const next = items[cursor]!;
    if (next.type !== "entry") break;
    if (next.entry.message.parentMessageId !== trigger.id) break;
    // 跨天的回复不能并进前一天，也不能把触发消息单独折进前一天的批次
    if (next.newDay) return undefined;
    if (!isFoldableScheduleReply(next, trigger, isHuman, byMessage)) return undefined;
    replies.push(next);
    cursor += 1;
  }

  // 如果调用记录明确交付了某条回复（且未撤回），该回复必须就在紧邻的常规汇报里；
  // 否则说明回复被插话隔开、跨天或未落入当前窗口，这轮不折叠
  const replyIds = new Set(replies.map((item) => item.entry.message.id));
  for (const invocation of triggerInvocations) {
    if (
      invocation.replyMessageId &&
      !invocation.messageRecalled &&
      !replyIds.has(invocation.replyMessageId)
    ) {
      return undefined;
    }
  }

  const ids = [trigger.id, ...replies.flatMap(itemMessageIds)];
  return {
    run: {
      trigger: first,
      replies,
      hasReply: replies.length > 0,
      ids,
    },
    nextIndex: cursor,
  };
}

/**
 * 连续定时批次自动折叠（接在 foldTimeline + mergeTurnEntries 之后）：
 * 同一天内连续出现 ≥ 2 轮已结束的常规定时执行（无新动态空转 + 未 @人 的常规巡检汇报）自动收拢成一行摘要；
 * 执行中、失败/超时/异常说明、提问/审批、@人 汇报、跨天分隔与普通协作对话均不折叠。
 */
export function foldScheduleItems(
  items: readonly DisplayItem[],
  options: {
    isHuman?: (name: string) => boolean;
    byMessage?: InvocationsByMessage;
  } = {},
): TimelineDisplayItem[] {
  const { isHuman, byMessage } = options;
  const result: TimelineDisplayItem[] = [];
  let index = 0;

  while (index < items.length) {
    const firstMatch = matchFoldableRun(items, index, isHuman, byMessage);
    if (!firstMatch) {
      result.push(items[index]!);
      index += 1;
      continue;
    }

    const runs: ScheduleRun[] = [firstMatch.run];
    let cursor = firstMatch.nextIndex;
    while (cursor < items.length) {
      const candidate = items[cursor]!;
      // 跨天在日期分隔线处断开，不跨日合并
      if (candidate.type !== "entry" || candidate.newDay) break;
      const nextMatch = matchFoldableRun(items, cursor, isHuman, byMessage);
      if (!nextMatch) break;
      runs.push(nextMatch.run);
      cursor = nextMatch.nextIndex;
    }

    if (runs.length >= MIN_FOLD_RUNS) {
      result.push({
        type: "schedule-fold",
        key: runs[0]!.trigger.entry.message.id,
        runs,
        ids: runs.flatMap((run) => run.ids),
        newDay: runs[0]!.trigger.newDay,
      });
    } else {
      result.push(firstMatch.run.trigger, ...firstMatch.run.replies);
    }
    index = cursor;
  }

  return result;
}

/** 这一批定时折叠是否处于展开状态：批里任一条消息 id 在展开集合里就算展开 */
export function scheduleFoldExpanded(
  item: { ids: readonly string[] },
  expanded: ReadonlySet<string>,
): boolean {
  return item.ids.some((id) => expanded.has(id));
}

/** 定时批次折叠行上的摘要：总轮次、无新动态数、常规汇报数、涉及任务标题、Agent 与起止时间 */
export function scheduleFoldSummary(runs: readonly ScheduleRun[]): {
  runCount: number;
  noReplyCount: number;
  replyCount: number;
  titles: string[];
  totalTitles: number;
  agents: string[];
  from: string;
  to: string;
} {
  let noReplyCount = 0;
  let replyCount = 0;
  const titles: string[] = [];
  const agents: string[] = [];
  for (const run of runs) {
    if (run.hasReply) replyCount += run.replies.length;
    else noReplyCount += 1;
    const meta = scheduleTriggerMeta(run.trigger.entry.message);
    if (meta?.title && !titles.includes(meta.title)) titles.push(meta.title);
    if (meta?.agent && !agents.includes(meta.agent)) agents.push(meta.agent);
  }
  const first = runs[0]!.trigger.entry.message;
  const lastRun = runs.at(-1)!;
  const last = (lastRun.replies.at(-1) ?? lastRun.trigger).entry.message;
  return {
    runCount: runs.length,
    noReplyCount,
    replyCount,
    titles: titles.slice(0, 2),
    totalTitles: titles.length,
    agents,
    from: first.createdAt,
    to: last.createdAt,
  };
}

/** 跳转目标是否可能被折进某段定时批次（触发、定时回复，或其过程/紧凑回执） */
export function mayBeInScheduleFold(
  message: ChatMessage,
  messages: readonly ChatMessage[],
): boolean {
  if (message.kind === "schedule") return true;
  if (message.senderType !== "agent") return false;
  const byId = new Map(messages.map((item) => [item.id, item]));
  if (message.parentMessageId) {
    const parent = byId.get(message.parentMessageId);
    if (!parent || parent.kind === "schedule") return true;
  }
  const receipt = compactReceiptMeta(message);
  if (receipt) {
    const result = byId.get(receipt.resultMessageId);
    if (!result) return true;
    if (result.parentMessageId) {
      const parent = byId.get(result.parentMessageId);
      if (!parent || parent.kind === "schedule") return true;
    }
  }
  return false;
}

/* ---------- 供 windowStart 使用的逆向同口径匹配 ---------- */

type RawMergedSpan = {
  start: number;
  end: number;
  hostIndex: number;
  host: ChatMessage;
  processStart: number;
  receiptStart: number;
  day: string;
};

function dayKeyOf(message: ChatMessage): string {
  return new Date(message.createdAt).toDateString();
}

/**
 * 从 end 往前消费恰好一个「同轮合并后的消息项」（与 mergeTurnEntries 规则完全一致）。
 * 调用前假定 messages[end - 1] 不是群闲聊（由 windowStart 先处理群闲聊）。
 */
function consumeMergedEntryBackwards(
  messages: readonly ChatMessage[],
  end: number,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): RawMergedSpan | undefined {
  if (end <= 0) return undefined;
  let index = end;
  const last = messages[index - 1]!;
  let receiptStart = end;

  const meta = compactReceiptMeta(last);
  if (meta) {
    let first = index - 1;
    while (
      first > 0 &&
      compactReceiptMeta(messages[first - 1]!)?.resultMessageId === meta.resultMessageId
    ) {
      first -= 1;
    }
    const result = messages[first - 1];
    let mergedEnd = first;
    if (result?.id === meta.resultMessageId) {
      const day = dayKeyOf(result);
      while (
        mergedEnd < index &&
        dayKeyOf(messages[mergedEnd]!) === day &&
        canMergeReceiptInto(result, messages[mergedEnd]!, isHuman)
      ) {
        mergedEnd += 1;
      }
    }
    // 末尾紧挨着不可合并的回执：最后一条单独算一个独立项
    if (mergedEnd < index) {
      return {
        start: index - 1,
        end: index,
        hostIndex: index - 1,
        host: last,
        processStart: index - 1,
        receiptStart: index,
        day: dayKeyOf(last),
      };
    }
    receiptStart = first;
    index = first;
  }

  const hostIndex = index - 1;
  const host = messages[hostIndex]!;
  let processStart = hostIndex;
  if (isTurnReplyHost(host, byMessage)) {
    while (
      processStart > 0 &&
      isTurnProcessMessage(messages[processStart - 1]!) &&
      isSameAgentTurn(messages[processStart - 1]!, host)
    ) {
      processStart -= 1;
    }
  }
  return {
    start: processStart,
    end,
    hostIndex,
    host,
    processStart,
    receiptStart,
    day: dayKeyOf(host),
  };
}

function spanMentionsHumanOrHasUnsafeInvocation(
  messages: readonly ChatMessage[],
  span: RawMergedSpan,
  triggerRequester: string,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): boolean {
  for (let i = span.start; i < span.end; i += 1) {
    const msg = messages[i]!;
    if (msg.deletedAt) return true;
    if (mentionsAnyHuman(msg, triggerRequester, isHuman)) return true;
    if (hasNonCompletedInvocation(msg.id, byMessage)) return true;
  }
  return false;
}

/** 从 cursor 往前匹配一轮位于 day 内的可折叠定时执行，与 matchFoldableRun 保持 100% 同口径 */
function matchFoldableRunBackwards(
  messages: readonly ChatMessage[],
  cursor: number,
  windowEnd: number,
  day: string,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): number | undefined {
  if (cursor <= 0 || isGroupChatter(messages[cursor - 1]!)) return undefined;
  const tail = consumeMergedEntryBackwards(messages, cursor, isHuman, byMessage);
  if (!tail) return undefined;

  // 情形 1：无回复的定时触发本身在末尾
  if (tail.host.kind === "schedule") {
    const trigger = tail.host;
    if (trigger.deletedAt) return undefined;
    if (tail.processStart !== tail.hostIndex || tail.receiptStart !== tail.end) return undefined;
    if (tail.day !== day) return undefined;
    // 右侧（windowEnd 以内）不能存在属于该触发但没被消费的子消息（如 @人汇报、提问、异常说明或跨天回复）
    if (cursor < windowEnd && messages[cursor]!.parentMessageId === trigger.id) return undefined;
    const invs = byMessage?.get(trigger.id) ?? [];
    if (invs.some((invocation) => invocation.status !== "completed")) return undefined;
    if (invs.some((invocation) => invocation.replyMessageId && !invocation.messageRecalled))
      return undefined;
    return tail.start;
  }

  // 情形 2：末尾是一条或多条紧跟定时触发的常规 Agent 回复
  const parentId = tail.host.parentMessageId;
  if (!parentId || tail.host.deletedAt || tail.host.senderType !== "agent" || tail.host.kind) {
    return undefined;
  }
  // 右侧（windowEnd 以内）不能还有同触发的未消费子消息（例如后面紧跟着一条 @人 汇报或异常说明）
  if (cursor < windowEnd && messages[cursor]!.parentMessageId === parentId) return undefined;

  const replySpans: RawMergedSpan[] = [];
  let scan = cursor;
  while (scan > 0) {
    const span = consumeMergedEntryBackwards(messages, scan, isHuman, byMessage);
    if (!span) break;
    if (span.host.parentMessageId !== parentId) break;
    // 任一步跨天都破坏同日归属
    if (span.day !== day || dayKeyOf(messages[span.start]!) !== day) return undefined;
    if (
      span.host.deletedAt ||
      span.host.senderType !== "agent" ||
      span.host.kind ||
      span.host.approval ||
      span.host.question
    ) {
      return undefined;
    }
    replySpans.push(span);
    scan = span.start;
  }
  if (replySpans.length === 0) return undefined;

  const triggerSpan = consumeMergedEntryBackwards(messages, scan, isHuman, byMessage);
  if (!triggerSpan) return undefined;
  const trigger = triggerSpan.host;
  if (
    trigger.id !== parentId ||
    trigger.kind !== "schedule" ||
    trigger.deletedAt ||
    triggerSpan.processStart !== triggerSpan.hostIndex ||
    triggerSpan.receiptStart !== triggerSpan.end ||
    triggerSpan.day !== day
  ) {
    return undefined;
  }

  const invs = byMessage?.get(trigger.id) ?? [];
  if (invs.some((invocation) => invocation.status !== "completed")) return undefined;

  const replyIds = new Set<string>();
  for (const span of replySpans) {
    if (
      spanMentionsHumanOrHasUnsafeInvocation(messages, span, trigger.senderName, isHuman, byMessage)
    )
      return undefined;
    replyIds.add(span.host.id);
  }
  for (const invocation of invs) {
    if (
      invocation.replyMessageId &&
      !invocation.messageRecalled &&
      !replyIds.has(invocation.replyMessageId)
    ) {
      return undefined;
    }
  }
  return triggerSpan.start;
}

/**
 * 供 windowStart 调用：若 messages[..index] 末尾构成 ≥ 2 轮同日可折叠定时批次，
 * 返回整批起始下标（整批只计 1 行）；否则返回 undefined。
 */
export function scheduleBatchStartBackwards(
  messages: readonly ChatMessage[],
  index: number,
  windowEnd: number,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): number | undefined {
  if (index <= 0) return undefined;
  const day = dayKeyOf(messages[index - 1]!);
  let cursor = index;
  let runCount = 0;
  while (cursor > 0) {
    const start = matchFoldableRunBackwards(messages, cursor, windowEnd, day, isHuman, byMessage);
    if (start === undefined) break;
    runCount += 1;
    cursor = start;
  }
  return runCount >= MIN_FOLD_RUNS ? cursor : undefined;
}

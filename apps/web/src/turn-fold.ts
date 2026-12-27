import type { ChatMessage, Invocation } from "@superhive/protocol";
import type { FoldedItem } from "./chatter-fold";
import { serverString } from "./server-text";
import type { TimelineEntry } from "./timeline";

/** 紧凑子任务回执的结构化元数据：指向紧邻结果消息、接收回执的委派方与状态 */
export type CompactReceiptMeta = {
  resultMessageId: string;
  resultSeq?: number;
  requester: string;
  status?: string;
  statusKey?: string;
  task?: string;
};

/** 合并后的单条消息展示项：可能前置折叠了本轮进度/委派，也可能后置并入了紧邻紧凑回执 */
export type MergedEntryItem = {
  type: "entry";
  entry: TimelineEntry;
  /** 本轮最终回复之前的进度与委派消息（按时间正序）；无折叠过程时为空数组 */
  processEntries: TimelineEntry[];
  /** 紧跟在本条回复之后、指向本条结果的紧凑子任务回执 */
  receiptEntries: TimelineEntry[];
  /** 整块是否跨天（任一过程消息或主回复处于新的一天） */
  newDay: boolean;
};

export type DisplayItem = MergedEntryItem | Extract<FoldedItem, { type: "fold" }>;

const LEGACY_COMPACT_LINK = /\[(?:结果见|Result:)\s*#(\d+)\]\(#message\/([^/\s)]+)\/\d+\)/i;
const LEGACY_COMPACT_HEADER = /^@(\S+)\s+📬\s*(?:子任务回执|Subtask receipt)(?:\s*·\s*(.+))?$/m;
const LEGACY_COMPACT_TASK = /^(?:委派：|Task:\s*)(.+)$/m;

/**
 * 解析紧凑子任务回执（receipt.compact）：优先读服务端结构化 text.params，
 * 旧数据无 text 字段时退回解析单行紧凑回执格式（排除完整版 receipt.delegation）。
 */
export function compactReceiptMeta(message: ChatMessage): CompactReceiptMeta | undefined {
  if (message.deletedAt || message.kind !== "receipt") return undefined;
  if (message.text?.key === "receipt.compact") {
    const params = message.text.params;
    const resultMessageId =
      typeof params?.resultMessageId === "string" ? params.resultMessageId : undefined;
    if (!resultMessageId) return undefined;
    const requester =
      typeof params?.requester === "string" && params.requester.trim()
        ? params.requester.trim()
        : (message.mentions[0] ?? "");
    if (!requester) return undefined;
    const rawStatus = params?.status;
    const statusKey =
      rawStatus && typeof rawStatus === "object" && typeof rawStatus.key === "string"
        ? rawStatus.key
        : undefined;
    const status = rawStatus
      ? serverString(rawStatus, typeof rawStatus === "string" ? rawStatus : "")
      : undefined;
    const resultSeq = typeof params?.seq === "number" ? params.seq : undefined;
    const task =
      typeof params?.task === "string" && params.task.trim() ? params.task.trim() : undefined;
    return {
      resultMessageId,
      requester,
      ...(resultSeq !== undefined ? { resultSeq } : {}),
      ...(status ? { status } : {}),
      ...(statusKey ? { statusKey } : {}),
      ...(task ? { task } : {}),
    };
  }
  if (message.text) return undefined;
  // 旧数据无 text 时：完整回执带「子任务 ID：」/「Subtask ID:」，不按紧凑回执并入
  if (/^(?:子任务 ID：|Subtask ID:)/m.test(message.content)) return undefined;
  const link = LEGACY_COMPACT_LINK.exec(message.content);
  const header = LEGACY_COMPACT_HEADER.exec(message.content);
  if (!link?.[2] || !header?.[1]) return undefined;
  const resultSeq = Number(link[1]);
  const status = header[2]?.trim();
  const task = LEGACY_COMPACT_TASK.exec(message.content)?.[1]?.trim();
  return {
    resultMessageId: link[2],
    requester: message.mentions[0] ?? header[1],
    ...(Number.isFinite(resultSeq) && resultSeq > 0 ? { resultSeq } : {}),
    ...(status ? { status } : {}),
    ...(task ? { task } : {}),
  };
}

/** 属于 Agent 本轮执行过程中的中间消息（进度、委派），交付最终回复后可自动折叠收拢 */
export function isTurnProcessMessage(message: ChatMessage): boolean {
  if (message.deletedAt || message.senderType !== "agent" || !message.parentMessageId) return false;
  if (message.kind === "delegation") return true;
  // 带附件的进度消息包含直观可见的中间产物，不自动收起
  if (message.kind === "progress") return !message.attachments?.length;
  return false;
}

export type InvocationsByMessage = ReadonlyMap<string, readonly Invocation[]>;

/** 工具发送的普通中途消息和最终回复都带 parentMessageId。
 * 有本轮调用时只认它交付的回复，历史页没有对应调用时才按相邻关系回退。 */
export function isTurnReplyHost(message: ChatMessage, byMessage?: InvocationsByMessage): boolean {
  if (
    message.deletedAt ||
    message.senderType !== "agent" ||
    message.kind ||
    !message.parentMessageId
  )
    return false;
  let known = false;
  for (const invocation of byMessage?.get(message.parentMessageId) ?? []) {
    if (invocation.agentId !== message.senderId) continue;
    known = true;
    if (!invocation.messageRecalled && invocation.replyMessageId === message.id) return true;
  }
  return !known;
}

/** 两条消息是否属于同一 Agent 处理同一触发消息的同一轮 */
export function isSameAgentTurn(a: ChatMessage, b: ChatMessage): boolean {
  return (
    Boolean(a.parentMessageId) &&
    a.parentMessageId === b.parentMessageId &&
    a.senderId === b.senderId
  );
}

/** 紧跟在结果消息之后的紧凑回执是否可以并入该结果消息 */
export function canMergeReceiptInto(
  result: ChatMessage,
  receipt: ChatMessage,
  isHuman?: (name: string) => boolean,
): boolean {
  if (result.deletedAt || result.senderType !== "agent" || result.kind) return false;
  if (receipt.deletedAt || receipt.senderId !== result.senderId) return false;
  const meta = compactReceiptMeta(receipt);
  if (!meta || meta.resultMessageId !== result.id) return false;
  if (isHuman && (isHuman(meta.requester) || receipt.mentions.some(isHuman))) return false;
  return true;
}

/**
 * 在群闲聊折叠之后执行同轮 Agent 消息合并：
 * 1. 同一 Agent 对同一触发消息连续发出的进度与委派，在紧接着交付最终回复后收拢进最终回复上方的过程栏；
 *    任务尚未交付、中间有人/其他 Agent 插话、或存在提问/撤回消息时保持自然时间线不强并；
 * 2. 紧跟结果消息且指向它的紧凑子任务回执（receipt.compact）并入该结果消息下方状态标。
 */
export function mergeTurnEntries(
  items: readonly FoldedItem[],
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
): DisplayItem[] {
  const result: DisplayItem[] = [];
  let buffer: TimelineEntry[] = [];

  const flushBuffer = () => {
    for (const buffered of buffer) {
      result.push({
        type: "entry",
        entry: buffered,
        processEntries: [],
        receiptEntries: [],
        newDay: buffered.newDay,
      });
    }
    buffer = [];
  };

  for (const item of items) {
    if (item.type === "fold") {
      flushBuffer();
      result.push(item);
      continue;
    }

    const { entry } = item;
    const { message } = entry;

    if (isTurnProcessMessage(message)) {
      if (buffer.length > 0 && !isSameAgentTurn(buffer[0]!.message, message)) {
        flushBuffer();
      }
      buffer.push(entry);
      continue;
    }

    if (
      buffer.length > 0 &&
      isTurnReplyHost(message, byMessage) &&
      isSameAgentTurn(buffer[0]!.message, message)
    ) {
      const processEntries = buffer;
      buffer = [];
      result.push({
        type: "entry",
        entry,
        processEntries,
        receiptEntries: [],
        newDay: processEntries.some((step) => step.newDay) || entry.newDay,
      });
      continue;
    }

    flushBuffer();

    const previous = result.at(-1);
    if (
      previous?.type === "entry" &&
      !entry.newDay &&
      canMergeReceiptInto(previous.entry.message, message, isHuman)
    ) {
      previous.receiptEntries.push(entry);
      continue;
    }

    result.push({
      type: "entry",
      entry,
      processEntries: [],
      receiptEntries: [],
      newDay: entry.newDay,
    });
  }

  flushBuffer();
  return result;
}

/** 折叠过程栏的统计摘要与时间范围 */
export function turnProcessSummary(entries: readonly TimelineEntry[]): {
  progressCount: number;
  delegationCount: number;
  from: string;
  to: string;
  ids: string[];
} {
  let progressCount = 0;
  let delegationCount = 0;
  const ids: string[] = [];
  for (const { message } of entries) {
    if (message.kind === "progress") progressCount += 1;
    else if (message.kind === "delegation") delegationCount += 1;
    ids.push(message.id);
  }
  return {
    progressCount,
    delegationCount,
    from: entries[0]?.message.createdAt ?? "",
    to: entries.at(-1)?.message.createdAt ?? "",
    ids,
  };
}

/** 这组折叠消息（同轮过程或并入回执）是否展开：组里任一条在展开集合里就算展开 */
export function turnExpanded(ids: readonly string[], expanded: ReadonlySet<string>): boolean {
  return ids.some((id) => expanded.has(id));
}

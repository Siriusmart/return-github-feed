import { isGroupChatter, type ChatMessage } from "@superhive/protocol";
import type { TimelineEntry } from "./timeline";
import {
  canMergeReceiptInto,
  compactReceiptMeta,
  isSameAgentTurn,
  isTurnProcessMessage,
  isTurnReplyHost,
} from "./turn-fold";

/**
 * 飞书群闲聊折叠（docs/research/feishu-group-room.md）：连续的群闲聊（protocol 的 isGroupChatter）在消息流里
 * 收成一行「群聊 N 条」，就地展开。不是闲聊的消息、跨天都会把它隔成两段
 */

/** 消息流里的一行：一条消息，或一段连续的闲聊 */
export type FoldedItem =
  | { type: "entry"; entry: TimelineEntry }
  | {
      type: "fold";
      /** 这段的第一条：展开状态、React key 都按它；往上加载出更早的闲聊并进来时用 ids 认 */
      key: string;
      entries: TimelineEntry[];
      /** 这段里所有消息的 id */
      ids: string[];
    };

const foldable = (message: ChatMessage) => !message.deletedAt && isGroupChatter(message);

/** 把时间线里连续的闲聊并成一段；跨天的在日期分隔线那里断开 */
export function foldTimeline(timeline: readonly TimelineEntry[]): FoldedItem[] {
  const items: FoldedItem[] = [];
  for (const entry of timeline) {
    const last = items.at(-1);
    if (!foldable(entry.message)) {
      items.push({ type: "entry", entry });
    } else if (last?.type === "fold" && !entry.newDay) {
      last.entries.push(entry);
      last.ids.push(entry.message.id);
    } else {
      items.push({
        type: "fold",
        key: entry.message.id,
        entries: [entry],
        ids: [entry.message.id],
      });
    }
  }
  return items;
}

/** 这段展开着没有：段里任何一条记在展开集合里都算（跳转到段里某条时只记那一条） */
export function foldExpanded(item: { ids: readonly string[] }, expanded: ReadonlySet<string>) {
  return item.ids.some((id) => expanded.has(id));
}

/** 折叠行上写的：几条、谁说的（按出现先后，最多列两个名字）、从几点到几点 */
export function foldSummary(entries: readonly TimelineEntry[]): {
  count: number;
  names: string[];
  people: number;
  from: string;
  to: string;
} {
  const names: string[] = [];
  for (const { message } of entries) {
    if (!names.includes(message.senderName)) names.push(message.senderName);
  }
  return {
    count: entries.length,
    names: names.slice(0, 2),
    people: names.length,
    from: entries[0]!.message.createdAt,
    to: entries.at(-1)!.message.createdAt,
  };
}

/** 判断第 index 条消息是否会随它后面紧邻的最终回复一起折叠进同一行 */
function foldsIntoLaterReply(messages: readonly ChatMessage[], index: number): boolean {
  const message = messages[index];
  if (!message || !isTurnProcessMessage(message)) return false;
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    const next = messages[cursor]!;
    if (isTurnProcessMessage(next) && isSameAgentTurn(message, next)) continue;
    return isTurnReplyHost(next) && isSameAgentTurn(message, next);
  }
  return false;
}

/** 判断第 index 条紧凑回执是否会并入紧邻的前一条结果消息（且同一天） */
function mergesIntoPreviousResult(messages: readonly ChatMessage[], index: number): boolean {
  if (index <= 0) return false;
  const current = messages[index]!;
  const meta = compactReceiptMeta(current);
  if (!meta) return false;
  const currentDay = new Date(current.createdAt).toDateString();
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = messages[cursor]!;
    if (new Date(candidate.createdAt).toDateString() !== currentDay) return false;
    if (candidate.id === meta.resultMessageId) return canMergeReceiptInto(candidate, current);
    if (compactReceiptMeta(candidate)?.resultMessageId === meta.resultMessageId) continue;
    return false;
  }
  return false;
}

/**
 * 渲染窗口从哪条开始：从最新往前数，一条消息算一行、一段连续的闲聊（折起来只占一行）也算一行、
 * 同轮折叠进最终回复的过程消息和并入结果消息的紧凑回执不另占行数；
 * 数够 rows 行为止，停在折叠段或同轮合并组中间时往前补齐，避免截断分组。
 */
export function windowStart(messages: readonly ChatMessage[], rows: number): number {
  let counted = 0;
  let index = messages.length;
  while (index > 0 && counted < rows) {
    index -= 1;
    const message = messages[index]!;
    const later = messages[index + 1];
    // 紧邻紧凑回执并入前一条结果消息，不单独占行
    if (mergesIntoPreviousResult(messages, index)) continue;
    // 同轮进度/委派折入后面的最终回复，不单独占行
    if (foldsIntoLaterReply(messages, index)) continue;
    // 一段闲聊在它最后一条（最新的那条）那里算一行
    if (!foldable(message) || !later || !foldable(later)) counted += 1;
  }
  while (index > 0 && index < messages.length) {
    if (foldable(messages[index]!) && foldable(messages[index - 1]!)) {
      index -= 1;
      continue;
    }
    if (mergesIntoPreviousResult(messages, index)) {
      index -= 1;
      continue;
    }
    if (
      (isTurnReplyHost(messages[index]!) || foldsIntoLaterReply(messages, index)) &&
      isTurnProcessMessage(messages[index - 1]!) &&
      isSameAgentTurn(messages[index - 1]!, messages[index]!)
    ) {
      index -= 1;
      continue;
    }
    break;
  }
  return index;
}

import { isGroupChatter, type ChatMessage } from "@superhive/protocol";
import { scheduleBatchStartBackwards } from "./schedule-fold";
import type { TimelineEntry } from "./timeline";
import {
  canMergeReceiptInto,
  compactReceiptMeta,
  isSameAgentTurn,
  isTurnProcessMessage,
  isTurnReplyHost,
  type InvocationsByMessage,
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

/** 一条可见行从后往前依次可能带有紧凑回执、结果、同轮过程。只走到窗口边界，
 * 不在每条进度上反复向后扫描。同日连续的群聊也只算一行。 */
export function windowStart(
  messages: readonly ChatMessage[],
  rows: number,
  isHuman?: (name: string) => boolean,
  byMessage?: InvocationsByMessage,
  end = messages.length,
): number {
  let index = end;
  while (index > 0 && rows > 0) {
    const last = messages[index - 1]!;
    if (foldable(last)) {
      const day = new Date(last.createdAt).toDateString();
      do {
        index -= 1;
      } while (
        index > 0 &&
        foldable(messages[index - 1]!) &&
        new Date(messages[index - 1]!.createdAt).toDateString() === day
      );
      rows -= 1;
      continue;
    }

    // 同日连续 ≥ 2 轮已结束的常规定时执行折成一行，不挤占首屏正常协作对话
    const scheduleBatchStart = scheduleBatchStartBackwards(
      messages,
      index,
      end,
      isHuman,
      byMessage,
    );
    if (scheduleBatchStart !== undefined) {
      index = scheduleBatchStart;
      rows -= 1;
      continue;
    }

    // 多条紧凑回执连续指向同一个结果时，第一条不能合并的回执也会隔开后面的回执。
    const meta = compactReceiptMeta(last);
    if (meta) {
      let first = index - 1;
      while (
        first > 0 &&
        compactReceiptMeta(messages[first - 1]!)?.resultMessageId === meta.resultMessageId
      )
        first -= 1;
      const result = messages[first - 1];
      let mergedEnd = first;
      if (result?.id === meta.resultMessageId) {
        const day = new Date(result.createdAt).toDateString();
        while (
          mergedEnd < index &&
          new Date(messages[mergedEnd]!.createdAt).toDateString() === day &&
          canMergeReceiptInto(result, messages[mergedEnd]!, isHuman)
        )
          mergedEnd += 1;
      }
      const separate = index - mergedEnd;
      if (separate >= rows) return index - rows;
      rows -= separate;
      index = first;
      if (mergedEnd === first) continue;
    }

    const host = messages[--index]!;
    rows -= 1;
    if (!isTurnReplyHost(host, byMessage)) continue;
    while (
      index > 0 &&
      isTurnProcessMessage(messages[index - 1]!) &&
      isSameAgentTurn(messages[index - 1]!, host)
    )
      index -= 1;
  }
  return index;
}

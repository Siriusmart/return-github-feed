import type { ChatMessage } from "@superhive/protocol";
import { mergeMessages } from "./timeline";

/**
 * 跳到很久以前的消息时只取它前后各一小段，和其它已载入的消息之间会留一段没载入的「断档」。
 * 每个会话记一组，从小到大，每个数是断档前最后一条的 seq。断档把已载入的消息分成几段，
 * 每段各自连续，最后一段是最近的消息。没有断档的会话不在表里。
 */
export type HistoryGaps = ReadonlyMap<string, readonly number[]>;

export const NO_GAPS: HistoryGaps = new Map();

export const gapKey = (sessionId: string | undefined) => sessionId ?? "main";

export type LoadedHistory = { messages: ChatMessage[]; gaps: HistoryGaps };

/** 从服务器取回的一页，按 seq 升序 */
export type HistoryPage = {
  sessionId: string | undefined;
  messages: ChatMessage[];
  /** 这一页补齐了哪一段（含两端）：这个会话在 from 到 to 之间的消息已经不缺。取到最新为止时 to 是 Infinity */
  from: number;
  to: number;
};

/** 取 seq 所在的那一段，不给 seq 就是最近的一段。end 是这一段后面的断档，最近的一段没有 */
export function loadedRun(
  messages: ChatMessage[],
  gaps: readonly number[] = [],
  seq = Infinity,
): { messages: ChatMessage[]; end: number | undefined } {
  if (!gaps.length) return { messages, end: undefined };
  const start = gaps.filter((gap) => gap < seq).at(-1) ?? 0;
  const end = gaps.find((gap) => gap >= seq);
  return {
    messages: messages.filter(
      (message) => message.seq > start && (end === undefined || message.seq <= end),
    ),
    end,
  };
}

/** 各会话最近的那一段，不含跳转取回的旧段 */
export function recentMessages(messages: ChatMessage[], gaps: HistoryGaps): ChatMessage[] {
  if (!gaps.size) return messages;
  return messages.filter(
    (message) => message.seq > (gaps.get(gapKey(message.sessionId))?.at(-1) ?? 0),
  );
}

/** 这个位置在不在已载入的某一段里。不在的单条消息不能放进列表，放了会让没载入的那段看起来是连着的 */
export function isLoadedAt(
  { messages, gaps }: LoadedHistory,
  { seq, sessionId }: { seq: number; sessionId?: string | undefined },
): boolean {
  const key = gapKey(sessionId);
  let previous: number | undefined;
  let next = Infinity;
  for (const message of messages) {
    if (gapKey(message.sessionId) !== key) continue;
    if (message.seq > seq) {
      next = message.seq;
      break;
    }
    previous = message.seq;
  }
  if (previous === undefined || previous === seq) return previous !== undefined;
  const before = previous;
  return !gaps.get(key)?.some((gap) => gap >= before && gap < next);
}

/** 把取回的一页并进已载入的消息，它补齐了的断档去掉，后面还没接上的记一处新断档 */
export function addHistoryPage(history: LoadedHistory, page: HistoryPage): LoadedHistory {
  const key = gapKey(page.sessionId);
  const current = history.gaps.get(key) ?? [];
  const next = new Set(current.filter((gap) => gap < page.from || gap >= page.to));
  if (page.to !== Infinity && !isLoadedAt(history, { seq: page.to, sessionId: page.sessionId }))
    next.add(page.to);
  const changed = next.size !== current.length || current.some((gap) => !next.has(gap));
  if (!changed && !page.messages.length) return history;
  let { gaps } = history;
  if (changed) {
    const updated = new Map(gaps);
    if (next.size)
      updated.set(
        key,
        [...next].sort((a, b) => a - b),
      );
    else updated.delete(key);
    gaps = updated;
  }
  return { messages: mergeMessages(history.messages, page.messages), gaps };
}

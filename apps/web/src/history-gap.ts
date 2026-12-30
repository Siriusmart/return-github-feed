import type { ChatMessage } from "@superhive/protocol";
import { mergeMessages } from "./timeline";

/**
 * 跳到很久以前的消息时只取它前后各一小段，和最近的消息之间会留一段没载入的「断档」。
 * 每个会话最多一处，记的是断档前最后一条的 seq：不大于它的是跳转取回的旧段，大于它的是最近的消息，
 * 两边各自连续。没有断档的会话不在表里。
 */
export type HistoryGaps = ReadonlyMap<string, number>;

export const NO_GAPS: HistoryGaps = new Map();

export const gapKey = (sessionId: string | undefined) => sessionId ?? "main";

export type LoadedHistory = { messages: ChatMessage[]; gaps: HistoryGaps };

/** 从服务器取回的一页，按 seq 升序，中间不缺 */
export type HistoryPage = {
  sessionId: string | undefined;
  messages: ChatMessage[];
} & (
  | {
      /** 跳转目标前后的一段：替换这个会话上次跳转取回的那段 */
      kind: "around";
      /** 已经取到会话的最新一条，后面没有断档 */
      reachesLatest: boolean;
      /** 会话最近的一页。这个会话一条都没载入时一起取，免得回到最新时是空的 */
      latest?: ChatMessage[];
    }
  | {
      /** 从断档往后接的一页 */
      kind: "newer";
      after: number;
      reachesLatest: boolean;
    }
  | {
      /** 从某一段的第一条往前接的一页 */
      kind: "earlier";
      before: number;
    }
);

/** 去掉跳转取回的旧段，只留各会话最近那段连续的消息 */
export function recentMessages(messages: ChatMessage[], gaps: HistoryGaps): ChatMessage[] {
  if (!gaps.size) return messages;
  return messages.filter((message) => message.seq > (gaps.get(gapKey(message.sessionId)) ?? 0));
}

/** 落在断档里、还没载入的消息：放进列表会让断档两头看起来是连着的 */
export function insideGap(message: ChatMessage, { messages, gaps }: LoadedHistory): boolean {
  const key = gapKey(message.sessionId);
  const gap = gaps.get(key);
  if (gap === undefined || message.seq <= gap) return false;
  const next = messages.find((item) => gapKey(item.sessionId) === key && item.seq > gap);
  return next !== undefined && message.seq < next.seq;
}

/** 把取回的一页并进已载入的消息，同时更新断档。等的时候又跳去了别处、接不上了的页直接丢掉。 */
export function addHistoryPage(history: LoadedHistory, page: HistoryPage): LoadedHistory {
  const key = gapKey(page.sessionId);
  const gap = history.gaps.get(key);
  const withGap = (messages: ChatMessage[], next: number | undefined): LoadedHistory => {
    if (next === gap) return { messages, gaps: history.gaps };
    const gaps = new Map(history.gaps);
    if (next === undefined) gaps.delete(key);
    else gaps.set(key, next);
    return { messages, gaps };
  };
  const own = history.messages.filter((message) => gapKey(message.sessionId) === key);
  const recentFirst = own.find((message) => message.seq > (gap ?? 0))?.seq;
  const last = page.messages.at(-1)?.seq;

  if (page.kind === "earlier") {
    if (page.before === (recentFirst ?? Number.MAX_SAFE_INTEGER)) {
      const first = page.messages[0]?.seq;
      const joined = gap !== undefined && (first === undefined || first <= gap);
      return withGap(mergeMessages(history.messages, page.messages), joined ? undefined : gap);
    }
    if (gap === undefined || page.before !== own[0]?.seq) return history;
    return withGap(mergeMessages(history.messages, page.messages), gap);
  }

  const joined = (first: number | undefined) =>
    page.reachesLatest || (first !== undefined && last !== undefined && last >= first);
  if (page.kind === "newer") {
    if (gap === undefined || page.after !== gap) return history;
    return withGap(
      mergeMessages(history.messages, page.messages),
      joined(recentFirst) ? undefined : (last ?? gap),
    );
  }

  if (last === undefined) return history;
  const kept =
    gap === undefined
      ? history.messages
      : history.messages.filter(
          (message) => gapKey(message.sessionId) !== key || message.seq > gap,
        );
  const recent = page.latest?.length ? mergeMessages(kept, page.latest) : kept;
  return withGap(
    mergeMessages(recent, page.messages),
    joined(recentFirst ?? page.latest?.[0]?.seq) ? undefined : last,
  );
}

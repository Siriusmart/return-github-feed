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

/** 一页里是各个会话的消息，不只某一个会话的 */
export const ALL_SESSIONS = "all";

/** 某个会话里的一个位置，消息本身也算 */
export type Place = { seq: number; sessionId?: string | undefined };

/** 界面上还在用的一段（含两端），只用到一条时两头相同 */
export type UsedRange = { sessionId?: string | undefined; from: number; to: number };

/** 用着的那段前后各多留几条，跳回来看得到上下文 */
const KEEP_BEFORE = 20;
const KEEP_AFTER = 50;
/** 每个会话最近的留多少条，和房间快照一样多 */
const KEEP_RECENT = 100;

/** 核对时一次向服务器要多少条，也是它一次最多给的 */
export const CHECK_PAGE_LIMIT = 500;

/** 断线前载入、重连后还没和服务器核对过的一段（含两端）：里面可能有断线期间撤回、清理掉的 */
export type UncheckedRange = { key: string; from: number; to: number };

export type LoadedHistory = {
  messages: ChatMessage[];
  gaps: HistoryGaps;
  unchecked: readonly UncheckedRange[];
};

/**
 * 从服务器取回的一页，按 seq 升序。它就是这个会话从 from 到 to（含两端）现在的全部消息：
 * 这一段从此不缺，已载入却不在里面的是删掉了的。取到最新为止时 to 是 Infinity，取到最早为止时 from 是 0
 */
export type HistoryPage = {
  sessionId: string | undefined;
  messages: ChatMessage[];
  from: number;
  to: number;
};

/**
 * 取 seq 所在的那一段，不给 seq 就是最近的一段。end 是这一段后面的断档；后面一条都没载入时不给，
 * 那里缺的由重连后的补拉接上，不用在列表里显示
 */
export function loadedRun(
  messages: ChatMessage[],
  gaps: readonly number[] = [],
  seq = messages.at(-1)?.seq ?? Infinity,
): { messages: ChatMessage[]; end: number | undefined } {
  if (!gaps.length) return { messages, end: undefined };
  const start = gaps.filter((gap) => gap < seq).at(-1) ?? 0;
  const end = gaps.find((gap) => gap >= seq);
  return {
    messages: messages.filter(
      (message) => message.seq > start && (end === undefined || message.seq <= end),
    ),
    end: end !== undefined && (messages.at(-1)?.seq ?? 0) > end ? end : undefined,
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
  { messages, gaps }: Pick<LoadedHistory, "messages" | "gaps">,
  { seq, sessionId }: Place,
): boolean {
  const key = gapKey(sessionId);
  const start =
    gaps
      .get(key)
      ?.filter((gap) => gap < seq)
      .at(-1) ?? 0;
  return messages.some(
    (message) => message.seq > start && message.seq <= seq && gapKey(message.sessionId) === key,
  );
}

/** 重连后还没核对过，不能当成现在的内容发出去 */
export function isUnchecked(unchecked: readonly UncheckedRange[], { seq, sessionId }: Place) {
  const key = gapKey(sessionId);
  return unchecked.some((range) => range.key === key && range.from <= seq && seq <= range.to);
}

/** 这个位置在哪一段；最近的那段没有断档，返回 undefined */
function oldRun(gaps: HistoryGaps, { seq, sessionId }: Place): string | undefined {
  const key = gapKey(sessionId);
  const end = gaps.get(key)?.find((gap) => gap >= seq);
  return end === undefined ? undefined : `${key}/${end}`;
}

/** 换上新的消息列表，一条都不剩的段连同它后面的断档一起去掉 */
export function withMessages(history: LoadedHistory, messages: ChatMessage[]): LoadedHistory {
  if (messages === history.messages) return history;
  const used = new Set(history.gaps.size ? messages.map((item) => oldRun(history.gaps, item)) : []);
  const gaps = new Map<string, readonly number[]>();
  for (const [key, ends] of history.gaps) {
    const kept = ends.filter((end) => used.has(`${key}/${end}`));
    if (kept.length) gaps.set(key, kept);
  }
  return { ...history, messages, gaps };
}

/** 第一条 seq 不小于 from 的下标 */
function firstIndex(rows: readonly ChatMessage[], from: number): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.seq < from) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * 只留 inUse 附近的和各会话最近的，其余去掉，再看时重新取。连着跳几次取回的可能接成几千条的一大段，
 * 所以按条裁，不按段；从一段中间裁掉的地方记一处新断档
 */
export function trimHistory(history: LoadedHistory, inUse: readonly UsedRange[]): LoadedHistory {
  const sessions = new Map<string, ChatMessage[]>();
  for (const message of history.messages) {
    const key = gapKey(message.sessionId);
    const rows = sessions.get(key);
    if (rows) rows.push(message);
    else sessions.set(key, [message]);
  }
  const kept = new Set<ChatMessage>();
  const gaps = new Map<string, readonly number[]>();
  for (const [key, rows] of sessions) {
    const used = inUse.filter((range) => gapKey(range.sessionId) === key);
    const next: number[] = [];
    let start = 0;
    for (const gap of [...(history.gaps.get(key) ?? []), undefined]) {
      const end = gap === undefined ? rows.length : firstIndex(rows, gap + 1);
      const keep = new Set<number>();
      const mark = (from: number, to: number) => {
        for (let index = Math.max(start, from); index < Math.min(end, to); index++) keep.add(index);
      };
      for (const range of used) {
        const first = Math.max(start, firstIndex(rows, range.from));
        const last = Math.min(end, firstIndex(rows, range.to + 1));
        if (first < last) mark(first - KEEP_BEFORE, last + KEEP_AFTER);
      }
      if (end === rows.length) mark(end - KEEP_RECENT, end);
      for (let index = start; index < end; index++) {
        if (!keep.has(index)) continue;
        kept.add(rows[index]!);
        const cut = index + 1 === end ? gap : keep.has(index + 1) ? undefined : rows[index]!.seq;
        if (cut !== undefined) next.push(cut);
      }
      start = end;
    }
    if (next.length) gaps.set(key, next);
  }
  if (kept.size === history.messages.length) return history;
  return { ...history, messages: history.messages.filter((message) => kept.has(message)), gaps };
}

/**
 * 把取回的一页并进已载入的消息：这一段里删掉了的去掉，补齐了的断档去掉，后面还没接上的记一处新断档。
 * live 是发出请求之后实时收到的，响应里没有也留着
 */
export function addHistoryPages(
  history: LoadedHistory,
  pages: readonly HistoryPage[],
  live: ReadonlySet<string> = new Set(),
): LoadedHistory {
  return pages.reduce((current, page) => addHistoryPage(current, page, live), history);
}

function addHistoryPage(
  history: LoadedHistory,
  page: HistoryPage,
  live: ReadonlySet<string>,
): LoadedHistory {
  if (page.sessionId === ALL_SESSIONS) return addAllSessions(history, page, live);
  const { from, to } = page;
  const key = gapKey(page.sessionId);
  const present = new Set(page.messages.map((message) => message.id));
  const kept = history.messages.filter(
    (message) =>
      message.seq < from ||
      message.seq > to ||
      present.has(message.id) ||
      live.has(message.id) ||
      gapKey(message.sessionId) !== key,
  );
  const current = history.gaps.get(key) ?? [];
  const next = new Set(current.filter((gap) => gap < from - 1 || gap >= to));
  const at = (seq: number) => isLoadedAt(history, { seq, sessionId: page.sessionId });
  if (to !== Infinity && !at(to) && !at(to + 1)) next.add(to);
  const gaps = new Map(history.gaps).set(
    key,
    [...next].sort((a, b) => a - b),
  );
  const unchecked = history.unchecked.flatMap((range) =>
    range.key === key
      ? [
          { ...range, to: Math.min(range.to, from - 1) },
          { ...range, from: Math.max(range.from, to + 1) },
        ].filter((rest) => rest.from <= rest.to && rest.from !== Infinity)
      : [range],
  );
  return withMessages({ ...history, gaps, unchecked }, mergeMessages(kept, page.messages));
}

/** 一页里有各个会话的：已载入的和这一页里有的会话都补齐了这一段 */
function addAllSessions(
  history: LoadedHistory,
  page: HistoryPage,
  live: ReadonlySet<string>,
): LoadedHistory {
  const sessions = new Map<string, ChatMessage[]>();
  for (const { sessionId } of history.messages) sessions.set(gapKey(sessionId), []);
  for (const message of page.messages) {
    const key = gapKey(message.sessionId);
    sessions.set(key, [...(sessions.get(key) ?? []), message]);
  }
  return addHistoryPages(
    history,
    [...sessions].map(([key, messages]) => ({
      ...page,
      sessionId: key === gapKey(undefined) ? undefined : key,
      messages,
    })),
    live,
  );
}

/** 重连后要向服务器取的一段，各取各的。count 是这一段里已载入多少条，断线期间漏掉的那段不知道有多少 */
export type HistoryCheck = UncheckedRange & { count?: number };

/**
 * 收到房间快照（最近一段，各会话的都在里面）：并进断线前载入的消息，并列出还要向服务器取的几段。
 * through 是断线前收到了哪条，它到快照之间可能漏了一段，先记成断档，补上之前不和后面的连在一起；
 * 头一次进房间时不给，没有要核对的。inUse 是界面上还在用的几段，要紧的在前：按这个先后核对，其余的旧消息去掉，
 * 免得每次重连都核对一遍；不给就都留着。behind 是上次断线漏掉的还没补完时补到了哪条，这次从那里接着补
 */
export function addSnapshot(
  history: LoadedHistory,
  {
    messages: rows,
    firstSeq = 0,
    prunedThrough,
  }: {
    messages: ChatMessage[];
    firstSeq?: number | undefined;
    prunedThrough?: number | undefined;
  },
  through: number | undefined,
  inUse?: readonly UsedRange[],
  behind = through ?? 0,
): { history: LoadedHistory; checks: HistoryCheck[] } {
  const low = rows[0]?.seq ?? Infinity;
  const high = rows.at(-1)?.seq ?? Infinity;
  let next = inUse ? trimHistory(history, inUse) : history;
  next = withMessages(
    next,
    next.messages.filter((message) => message.seq >= firstSeq),
  );
  if (through !== undefined && missesBetween(through, rows)) {
    const gaps = new Map(next.gaps);
    for (const { seq, sessionId } of next.messages) {
      const key = gapKey(sessionId);
      const ends = gaps.get(key) ?? [];
      if (seq <= through && (ends.at(-1) ?? 0) < through) gaps.set(key, [...ends, through]);
    }
    next = { ...next, gaps };
  }
  const runs = new Map<string, UncheckedRange>();
  for (const { seq, sessionId } of next.messages) {
    const key = gapKey(sessionId);
    const to = next.gaps.get(key)?.find((gap) => gap >= seq) ?? Infinity;
    if (!runs.has(`${key}/${to}`)) runs.set(`${key}/${to}`, { key, from: seq, to });
  }
  next = { ...next, unchecked: through === undefined ? [] : [...runs.values()] };
  if (rows.length) {
    const newer = next.messages.filter((message) => message.seq > high);
    next = addHistoryPages(
      next,
      [{ sessionId: ALL_SESSIONS, messages: rows, from: low, to: Infinity }],
      new Set(newer.map((message) => message.id)),
    );
  }
  if (through === undefined) return { history: next, checks: [] };
  const urgency = ({ key, from, to }: UncheckedRange) => {
    const index = (inUse ?? []).findIndex(
      (used) => gapKey(used.sessionId) === key && used.from <= to && from <= used.to,
    );
    return index < 0 ? Infinity : index;
  };
  const checks = next.unchecked
    .flatMap((range) => splitCheck(range, next.messages))
    .map((check) => ({ check, urgency: urgency(check) }))
    .sort((a, b) => (a.urgency === b.urgency ? 0 : a.urgency - b.urgency))
    .map(({ check }) => check);
  // 清理提示复用了最后一条被删消息的序号。快照已经确认原文不在了，不能用它
  // 续上阅读窗口。先列好核对范围，仍要取回提示；更早的消息可能受保护，不能一并删。
  if (prunedThrough !== undefined) {
    next = withMessages(
      next,
      next.messages.filter((message) => message.seq !== prunedThrough || message.kind === "notice"),
    );
  }
  return {
    history: next,
    checks: [{ key: ALL_SESSIONS, from: behind + 1, to: Infinity }, ...checks],
  };
}

/** 一段一次要不完时分成几块，不用等前面的取完才轮到后面 */
function splitCheck(range: UncheckedRange, messages: readonly ChatMessage[]): HistoryCheck[] {
  const rows = messages.filter((message) => isUnchecked([range], message));
  const size = CHECK_PAGE_LIMIT - 1;
  const checks: HistoryCheck[] = [];
  let { from } = range;
  for (let index = 0; index === 0 || index < rows.length; index += size) {
    const part = rows.slice(index, index + size);
    const to = index + size < rows.length ? part.at(-1)!.seq : range.to;
    checks.push({ key: range.key, from, to, count: part.length });
    from = to + 1;
  }
  return checks;
}

/** 断线前收到的最后一条和快照之间是不是还隔着没收到的 */
export function missesBetween(through: number, snapshot: readonly ChatMessage[]): boolean {
  return through > 0 && snapshot.length > 0 && snapshot[0]!.seq > through + 1;
}

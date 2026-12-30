import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import {
  addHistoryPages,
  addSnapshot,
  ALL_SESSIONS,
  dropUnusedRuns,
  isLoadedAt,
  isUnchecked,
  loadedRun,
  recentMessages,
  type HistoryPage,
  type LoadedHistory,
} from "./history-gap";

const message = (seq: number, sessionId?: string) =>
  ({ id: `${sessionId ?? ""}${seq}`, seq, ...(sessionId && { sessionId }) }) as ChatMessage;
const range = (from: number, to: number, sessionId?: string) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index, sessionId));
const page = (from: number, to: number, extra: Partial<HistoryPage> = {}): HistoryPage => ({
  sessionId: undefined,
  messages: range(from, to),
  from,
  to,
  ...extra,
});
const seqs = (messages: ChatMessage[]) => messages.map((item) => item.seq);
const loaded = (messages: ChatMessage[], gaps: [string, number[]][] = []): LoadedHistory => ({
  messages,
  gaps: new Map(gaps),
  unchecked: [],
});
const recent = loaded(range(91, 100));
const jumped = addHistoryPages(recent, [page(20, 30)]);
const twice = addHistoryPages(jumped, [page(50, 60)]);
const mainGaps = (history: LoadedHistory) => history.gaps.get("main");

describe("history gap", () => {
  it("跳到远处记下断档；再跳去别处时前一段留着，各段各自连续", () => {
    expect([...jumped.gaps]).toEqual([["main", [30]]]);
    expect(recentMessages(jumped.messages, jumped.gaps)).toEqual(recent.messages);
    expect([...twice.gaps]).toEqual([["main", [30, 60]]]);
    const run = (seq?: number) => {
      const { messages, end } = loadedRun(twice.messages, mainGaps(twice), seq);
      return [messages[0]?.seq, messages.at(-1)?.seq, end];
    };
    expect(run(30)).toEqual([20, 30, 30]);
    expect(run(50)).toEqual([50, 60, 60]);
    expect(run(91)).toEqual([91, 100, undefined]);
    expect(run()).toEqual([91, 100, undefined]);
    expect(loadedRun(recent.messages).messages).toBe(recent.messages);
    expect(loadedRun([], [30], 20)).toEqual({ messages: [], end: undefined });
  });

  it("取回的一段碰到最近的消息，或已经到最新，就没有断档", () => {
    expect(addHistoryPages(recent, [page(80, 90)]).gaps.size).toBe(0);
    expect(addHistoryPages(recent, [page(80, 91)]).gaps.size).toBe(0);
    const latest = page(80, 85, { messages: [...range(80, 85), ...range(91, 100)], to: Infinity });
    expect(addHistoryPages(recent, [latest]).gaps.size).toBe(0);
  });

  it("往下接：断档往后移，越过中间那段时一起接上", () => {
    const next = addHistoryPages(twice, [page(31, 45)]);
    expect(mainGaps(next)).toEqual([45, 60]);
    const joined = addHistoryPages(next, [page(46, 70)]);
    expect(mainGaps(joined)).toEqual([70]);
    const done = addHistoryPages(joined, [page(71, 95)]);
    expect(done.gaps.size).toBe(0);
    expect(seqs(done.messages)).toEqual(seqs(range(20, 100)));
    // 取到的刚好停在另一段前面或中间：后面那段照旧连着
    expect(mainGaps(addHistoryPages(twice, [page(31, 49)]))).toEqual([60]);
    expect(addHistoryPages(jumped, [page(31, 93)]).gaps.size).toBe(0);
  });

  it("往上接：没碰到更早那段时断档照旧，碰到了就接上", () => {
    const up = (from: number, to: number) => mainGaps(addHistoryPages(twice, [page(from, to)]));
    expect(up(81, 90)).toEqual([30, 60]);
    expect(up(55, 90)).toEqual([30]);
    expect(up(25, 90)).toBeUndefined();
    expect(up(10, 19)).toEqual([30, 60]);
    expect(up(28, 49)).toEqual([60]);
  });

  it("等的时候又跳走了，晚到的页照样并进它那一段；取到空页就是后面没有了", () => {
    expect(mainGaps(addHistoryPages(twice, [page(31, 40)]))).toEqual([40, 60]);
    const none = page(1, 0, { from: 101, to: Infinity });
    expect(addHistoryPages(jumped, [none])).toEqual(jumped);
  });

  it("各会话分开记；会话一条都没载入时把最近一页一起放进来", () => {
    const next = addHistoryPages(jumped, [
      page(1, 5, { sessionId: "a", messages: range(1, 5, "a") }),
      page(70, 75, { sessionId: "a", messages: range(70, 75, "a"), to: Infinity }),
    ]);
    expect([...next.gaps]).toEqual([
      ["main", [30]],
      ["a", [5]],
    ]);
    expect(seqs(recentMessages(next.messages, next.gaps))).toEqual(
      seqs([...range(70, 75), ...recent.messages]),
    );
  });

  it("只有落在某一段里的才算已载入", () => {
    const at = (seq: number, sessionId?: string) => isLoadedAt(twice, { seq, sessionId });
    expect([13, 20, 25, 30, 31, 49, 55, 61, 90, 91, 101].filter((seq) => at(seq))).toEqual([
      20, 25, 30, 55, 91, 101,
    ]);
    expect(at(25, "a")).toBe(false);
  });

  it("一页就是那一段现在的全部：里面没有的是删掉了的，请求发出后才收到的和别的会话的不动", () => {
    const history = loaded(
      [...range(20, 30), message(25.5, "a"), ...range(91, 100)],
      [["main", [30]]],
    );
    const notice = { ...message(24), id: "notice" };
    const cleaned = page(20, 30, { messages: [message(21), notice, ...range(25, 29)] });
    const next = addHistoryPages(history, [cleaned], new Set(["30"]));
    expect(next.messages.slice(0, 9).map((item) => item.id)).toEqual([
      "21",
      "notice",
      "25",
      "a25.5",
      "26",
      "27",
      "28",
      "29",
      "30",
    ]);
    expect(mainGaps(next)).toEqual([30]);
    // 整段都删了：连同断档一起去掉
    const gone = addHistoryPages(history, [page(20, 30, { messages: [] })]);
    expect(seqs(gone.messages)).toEqual([25.5, ...seqs(range(91, 100))]);
    expect(gone.gaps.size).toBe(0);
  });

  it("用不着的旧段去掉，还在用的和最近的留着", () => {
    const kept = dropUnusedRuns(twice, [{ seq: 55 }, { seq: 25, sessionId: "a" }]);
    expect(seqs(kept.messages)).toEqual(seqs([...range(50, 60), ...range(91, 100)]));
    expect(mainGaps(kept)).toEqual([60]);
    expect(dropUnusedRuns(recent, [])).toBe(recent);
  });
});

describe("重连后的快照", () => {
  const checksOf = ({ checks }: ReturnType<typeof addSnapshot>) =>
    checks.map(({ key, from, to, count }) => [key, from, to, count]);

  it("和断线前接得上：快照那一段以快照为准，更早的逐段核对，用不着的旧段不留", () => {
    const history = loaded([...twice.messages, message(94, "a")], [["main", [30, 60]]]);
    const rows = [...range(96, 97), ...range(99, 105)];
    const result = addSnapshot(history, { messages: rows }, 100, [{ seq: 52 }]);
    expect(seqs(result.history.messages)).toEqual([
      ...seqs([...range(50, 60), ...range(91, 94)]),
      94,
      95,
      ...seqs(rows),
    ]);
    expect(checksOf(result)).toEqual([
      [ALL_SESSIONS, 101, Infinity, undefined],
      ["main", 50, 60, 11],
      ["main", 91, 95, 5],
      ["a", 94, 95, 1],
    ]);
    const { unchecked } = result.history;
    expect([50, 60, 91, 95, 96, 105].filter((seq) => isUnchecked(unchecked, { seq }))).toEqual([
      50, 60, 91, 95,
    ]);
    // 核对过一段就只剩另一段；取到一半时只算核对了前一半
    const half = addHistoryPages(result.history, [page(50, 55), page(91, 95)]);
    expect(half.unchecked).toEqual([
      { key: "main", from: 56, to: 60 },
      { key: "a", from: 94, to: 95 },
    ]);
    expect(mainGaps(half)).toEqual([60]);
  });

  it("中间漏了一段：先记成断档，补上了才连起来；补到一半时断档跟着往后移", () => {
    const history = loaded([message(90, "a"), ...range(91, 100)]);
    const { history: next, checks } = addSnapshot(history, { messages: range(211, 220) }, 100, []);
    expect(Object.fromEntries(next.gaps)).toEqual({ a: [100], main: [100] });
    expect(checks.map(({ key }) => key)).toEqual([ALL_SESSIONS, "a", "main"]);
    // 没补上之前，看最近的只有快照那一段；这个会话后面一条都没有时照常看它最后的几条
    expect(loadedRun(next.messages, mainGaps(next)).messages[0]?.seq).toBe(211);
    expect(loadedRun([message(90, "a")], next.gaps.get("a"))).toEqual({
      messages: [message(90, "a")],
      end: undefined,
    });
    const missed = (from: number, to: number, end = to) =>
      page(from, to, { sessionId: ALL_SESSIONS, to: end });
    const half = addHistoryPages(next, [missed(101, 150)]);
    expect(Object.fromEntries(half.gaps)).toEqual({ a: [150], main: [150] });
    const done = addHistoryPages(half, [
      { ...missed(151, 220), messages: [...range(151, 220)], to: Infinity },
    ]);
    expect(done.gaps.size).toBe(0);
    expect(seqs(done.messages)).toEqual([90, ...seqs(range(91, 220))]);
  });

  it("头一次进房间没有要核对的；没说哪些还在用就都留着；早于房间第一条的去掉", () => {
    const first = addSnapshot(loaded([]), { messages: range(1, 5) }, undefined);
    expect(first.checks).toEqual([]);
    expect(first.history).toEqual(loaded(range(1, 5)));
    const all = addSnapshot(twice, { messages: range(96, 100), firstSeq: 25 }, 100);
    expect(checksOf(all).slice(1)).toEqual([
      ["main", 25, 30, 6],
      ["main", 50, 60, 11],
      ["main", 91, 95, 5],
    ]);
    // 房间已经空了，快照里一条都没有：已载入的照样要核对
    expect(checksOf(addSnapshot(recent, { messages: [] }, 100, []))).toEqual([
      [ALL_SESSIONS, 101, Infinity, undefined],
      ["main", 91, Infinity, 10],
    ]);
  });
});

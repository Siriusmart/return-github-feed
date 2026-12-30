import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import {
  addHistoryPage,
  isLoadedAt,
  loadedRun,
  NO_GAPS,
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
const recent: LoadedHistory = { messages: range(91, 100), gaps: NO_GAPS };
const jumped = addHistoryPage(recent, page(20, 30));
const twice = addHistoryPage(jumped, page(50, 60));

describe("history gap", () => {
  it("跳到远处记下断档；再跳去别处时前一段留着，各段各自连续", () => {
    expect([...jumped.gaps]).toEqual([["main", [30]]]);
    expect(recentMessages(jumped.messages, jumped.gaps)).toEqual(recent.messages);
    expect([...twice.gaps]).toEqual([["main", [30, 60]]]);
    const gaps = twice.gaps.get("main");
    const run = (seq?: number) => {
      const { messages, end } = loadedRun(twice.messages, gaps, seq);
      return [messages[0]?.seq, messages.at(-1)?.seq, end];
    };
    expect(run(30)).toEqual([20, 30, 30]);
    expect(run(50)).toEqual([50, 60, 60]);
    expect(run(91)).toEqual([91, 100, undefined]);
    expect(run()).toEqual([91, 100, undefined]);
    expect(loadedRun(recent.messages).messages).toBe(recent.messages);
  });

  it("取回的一段碰到最近的消息，或已经到最新，就没有断档", () => {
    expect(addHistoryPage(recent, page(80, 91)).gaps.size).toBe(0);
    expect(addHistoryPage(recent, page(80, 85, { to: Infinity })).gaps.size).toBe(0);
  });

  it("往下接：断档往后移，越过中间那段时一起接上", () => {
    const next = addHistoryPage(twice, page(31, 45, { from: 30 }));
    expect([...next.gaps]).toEqual([["main", [45, 60]]]);
    const joined = addHistoryPage(next, page(46, 70, { from: 45 }));
    expect([...joined.gaps]).toEqual([["main", [70]]]);
    const done = addHistoryPage(joined, page(71, 95, { from: 70 }));
    expect(done.gaps.size).toBe(0);
    expect(seqs(done.messages)).toEqual(seqs(range(20, 100)));
    // 取到的刚好停在另一段中间：后面那段照旧连着
    expect([...addHistoryPage(jumped, page(31, 93, { from: 30 })).gaps]).toEqual([]);
  });

  it("往上接：没碰到更早那段时断档照旧，碰到了就接上", () => {
    const up = (from: number, to: number) =>
      addHistoryPage(twice, page(from, to, { to: to + 1 })).gaps.get("main");
    expect(up(81, 90)).toEqual([30, 60]);
    expect(up(55, 90)).toEqual([30]);
    expect(up(25, 90)).toBeUndefined();
    expect(up(10, 19)).toEqual([30, 60]);
    expect(up(28, 49)).toEqual([60]);
  });

  it("等的时候又跳走了，晚到的页照样并进它那一段；空页不改列表", () => {
    const late = addHistoryPage(twice, page(31, 40, { from: 30 }));
    expect([...late.gaps]).toEqual([["main", [40, 60]]]);
    expect(addHistoryPage(jumped, page(1, 0, { from: 91, to: Infinity }))).toBe(jumped);
    expect(addHistoryPage(jumped, page(1, 0, { from: 30, to: Infinity })).gaps.size).toBe(0);
  });

  it("各会话分开记；会话一条都没载入时把最近一页一起放进来", () => {
    const next = [
      page(1, 5, { sessionId: "a", messages: range(1, 5, "a") }),
      page(70, 75, { sessionId: "a", messages: range(70, 75, "a"), to: Infinity }),
    ].reduce(addHistoryPage, jumped);
    expect([...next.gaps]).toEqual([
      ["main", [30]],
      ["a", [5]],
    ]);
    expect(seqs(recentMessages(next.messages, next.gaps))).toEqual(
      seqs([...range(70, 75), ...recent.messages]),
    );
  });

  it("只有落在某一段里的才算已载入", () => {
    const loaded = (seq: number, sessionId?: string) => isLoadedAt(twice, { seq, sessionId });
    expect([13, 20, 25, 30, 31, 49, 55, 61, 90, 91, 101].filter((seq) => loaded(seq))).toEqual([
      20, 25, 30, 55, 91, 101,
    ]);
    expect(loaded(25, "a")).toBe(false);
  });
});

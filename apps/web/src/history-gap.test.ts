import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import {
  addHistoryPage,
  insideGap,
  NO_GAPS,
  recentMessages,
  type LoadedHistory,
} from "./history-gap";

const message = (seq: number, sessionId?: string) =>
  ({ id: `${seq}`, seq, ...(sessionId && { sessionId }) }) as ChatMessage;
const range = (from: number, to: number, sessionId?: string) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index, sessionId));
const seqs = (history: LoadedHistory) => history.messages.map((item) => item.seq);
const recent: LoadedHistory = { messages: range(91, 100), gaps: NO_GAPS };
const jumped = addHistoryPage(recent, {
  kind: "around",
  sessionId: undefined,
  messages: range(20, 30),
  reachesLatest: false,
});

describe("history gap", () => {
  it("跳到远处记下断档；再跳去别处时丢掉上一段，最近的消息不动", () => {
    expect([...jumped.gaps]).toEqual([["main", 30]]);
    expect(recentMessages(jumped.messages, jumped.gaps)).toEqual(recent.messages);
    const next = addHistoryPage(jumped, {
      kind: "around",
      sessionId: undefined,
      messages: range(50, 60),
      reachesLatest: false,
    });
    expect([...next.gaps]).toEqual([["main", 60]]);
    expect(seqs(next)).toEqual([...range(50, 60), ...recent.messages].map((item) => item.seq));
  });

  it("取回的一段碰到最近的消息，或已经到最新，就没有断档", () => {
    for (const page of [
      { messages: range(80, 91), reachesLatest: false },
      { messages: range(80, 85), reachesLatest: true },
    ]) {
      const next = addHistoryPage(recent, { kind: "around", sessionId: undefined, ...page });
      expect(next.gaps.size).toBe(0);
    }
  });

  it("往下接：断档往后移，接上后消失", () => {
    const next = addHistoryPage(jumped, {
      kind: "newer",
      sessionId: undefined,
      after: 30,
      messages: range(31, 60),
      reachesLatest: false,
    });
    expect([...next.gaps]).toEqual([["main", 60]]);
    const done = addHistoryPage(next, {
      kind: "newer",
      sessionId: undefined,
      after: 60,
      messages: range(61, 95),
      reachesLatest: false,
    });
    expect(done.gaps.size).toBe(0);
    expect(seqs(done)).toEqual(range(20, 100).map((item) => item.seq));
  });

  it("从最近的一段往上翻：越过断档时接上，没碰到时断档照旧", () => {
    const page = (messages: ChatMessage[]) =>
      addHistoryPage(jumped, { kind: "earlier", sessionId: undefined, before: 91, messages });
    expect([...page(range(61, 90)).gaps]).toEqual([["main", 30]]);
    expect(page(range(25, 90)).gaps.size).toBe(0);
  });

  it("在旧段里往上翻不影响断档；等的时候又跳走了，接不上的页丢掉", () => {
    const earlier = addHistoryPage(jumped, {
      kind: "earlier",
      sessionId: undefined,
      before: 20,
      messages: range(10, 19),
    });
    expect(earlier.messages[0]?.seq).toBe(10);
    expect([...earlier.gaps]).toEqual([["main", 30]]);
    expect(
      addHistoryPage(jumped, {
        kind: "earlier",
        sessionId: undefined,
        before: 70,
        messages: range(60, 69),
      }),
    ).toBe(jumped);
    expect(
      addHistoryPage(jumped, {
        kind: "newer",
        sessionId: undefined,
        after: 40,
        messages: range(41, 60),
        reachesLatest: false,
      }),
    ).toBe(jumped);
  });

  it("各会话分开记；会话一条都没载入时把最近一页一起放进来", () => {
    const next = addHistoryPage(jumped, {
      kind: "around",
      sessionId: "a",
      messages: range(1, 5, "a"),
      reachesLatest: false,
      latest: range(70, 75, "a"),
    });
    expect([...next.gaps]).toEqual([
      ["main", 30],
      ["a", 5],
    ]);
    expect(recentMessages(next.messages, next.gaps).map((item) => item.seq)).toEqual(
      [...range(70, 75), ...range(91, 100)].map((item) => item.seq),
    );
  });

  it("只有落在断档里的才算没载入", () => {
    expect([25, 30, 31, 90, 91, 101].filter((seq) => insideGap(message(seq), jumped))).toEqual([
      31, 90,
    ]);
    expect(insideGap(message(50, "a"), jumped)).toBe(false);
    expect(insideGap(message(50), recent)).toBe(false);
  });
});

// @vitest-environment jsdom

import { useRef, useState } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { addHistoryPage, NO_GAPS, type LoadedHistory } from "./history-gap";
import { useEarlierMessages } from "./use-earlier-messages";

const at = "2026-12-02T00:00:00.000Z";
const message = (seq: number): ChatMessage => ({
  id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  roomId: "build",
  seq,
  senderId: "00000000-0000-4000-8000-000000000999",
  senderName: "rd",
  senderType: "human",
  content: `第 ${seq} 条`,
  mentions: [],
  traceId: "00000000-0000-4000-8000-000000000998",
  hopCount: 0,
  createdAt: at,
});
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
const respond = (messages: ChatMessage[], firstSeq?: number) =>
  new Response(
    JSON.stringify({ messages, latestSeq: 1000, ...(firstSeq === undefined ? {} : { firstSeq }) }),
    { status: 200 },
  );

const captureScrollAnchor = vi.fn();
const order: string[] = [];

function setup(
  options: {
    snapshot?: ChatMessage[];
    firstSeq?: number | undefined;
    hiddenCount?: number;
    earlierTopicCount?: number;
  } = {},
) {
  const { snapshot = range(901, 1000), hiddenCount = 0, earlierTopicCount = 0 } = options;
  // 显式传 undefined 表示旧服务端（快照不带 firstSeq），不能被默认值盖掉
  const firstSeq = "firstSeq" in options ? options.firstSeq : 1;
  return renderHook(
    (props: { roomId: string; hiddenCount: number; earlierTopicCount: number }) => {
      const [messages, setMessagesState] = useState(snapshot);
      const [first, setFirst] = useState(firstSeq);
      const [visibleLimit, setVisibleLimit] = useState(100);
      const roomEpochRef = useRef(0);
      const earlier = useEarlierMessages({
        roomId: props.roomId,
        base: "",
        authToken: "test",
        messages,
        messagesLoaded: true,
        addHistory: (page) => {
          order.push("merge");
          setMessagesState(
            (current) => addHistoryPage({ messages: current, gaps: NO_GAPS }, page).messages,
          );
        },
        firstSeq: first,
        setFirstSeq: setFirst,
        roomEpochRef,
        hiddenCount: props.hiddenCount,
        earlierTopicCount: props.earlierTopicCount,
        setVisibleLimit,
        captureScrollAnchor: () => {
          order.push("anchor");
          captureScrollAnchor();
        },
      });
      return { earlier, messages, first, visibleLimit, roomEpochRef };
    },
    { initialProps: { roomId: "build", hiddenCount, earlierTopicCount } },
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  order.length = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("useEarlierMessages", () => {
  it("shows the hidden part of the loaded messages before asking the server", () => {
    const { result } = setup({ hiddenCount: 75 });
    act(() => result.current.earlier.loadEarlier());
    expect(fetch).not.toHaveBeenCalled();
    expect(captureScrollAnchor).toHaveBeenCalledTimes(1);
    expect(result.current.visibleLimit).toBe(200);
  });

  it("fetches the previous page before the earliest loaded message and keeps the reading position", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respond(range(801, 900), 1));
    const { result } = setup();
    expect(result.current.earlier).toMatchObject({ moreOnServer: true, status: "idle" });
    act(() => result.current.earlier.loadEarlier());
    expect(result.current.earlier.status).toBe("loading");
    await waitFor(() => expect(result.current.messages).toHaveLength(200));
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(
      "/api/rooms/build/messages?beforeSeq=901&limit=100",
    );
    expect(result.current.messages[0]!.seq).toBe(801);
    expect(result.current.messages.at(-1)!.seq).toBe(1000);
    // 先记下阅读位置再插入；插进来的都放进渲染窗口
    expect(order).toEqual(["anchor", "merge"]);
    expect(result.current.visibleLimit).toBe(200);
    expect(result.current.earlier).toMatchObject({
      moreOnServer: true,
      status: "idle",
      reachedStart: false,
    });
  });

  it("says it reached the start once the first message of the room is loaded", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respond(range(851, 900), 851));
    const { result } = setup({ firstSeq: 851 });
    act(() => result.current.earlier.loadEarlier());
    await waitFor(() => expect(result.current.earlier.reachedStart).toBe(true));
    expect(result.current.earlier.moreOnServer).toBe(false);
    act(() => result.current.earlier.loadEarlier());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops asking when the server has nothing earlier even though firstSeq said otherwise", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respond([], 1));
    const { result } = setup();
    act(() => result.current.earlier.loadEarlier());
    await waitFor(() => expect(result.current.earlier.reachedStart).toBe(true));
    expect(result.current.first).toBe(901);
    expect(result.current.earlier.moreOnServer).toBe(false);
    expect(captureScrollAnchor).not.toHaveBeenCalled();
  });

  it("marks a failed page so it can be retried, and retries from the same cursor", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response("{}", { status: 500 }))
      .mockResolvedValueOnce(respond(range(801, 900), 1));
    const { result } = setup();
    act(() => result.current.earlier.loadEarlier());
    await waitFor(() => expect(result.current.earlier.status).toBe("failed"));
    expect(result.current.messages).toHaveLength(100);
    act(() => result.current.earlier.loadEarlier());
    await waitFor(() => expect(result.current.messages).toHaveLength(200));
    expect(result.current.earlier.status).toBe("idle");
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      "/api/rooms/build/messages?beforeSeq=901&limit=100",
      "/api/rooms/build/messages?beforeSeq=901&limit=100",
    ]);
  });

  it("does not send a second request while one is in flight", () => {
    vi.mocked(fetch).mockReturnValue(new Promise(() => undefined));
    const { result } = setup();
    act(() => {
      result.current.earlier.loadEarlier();
      result.current.earlier.loadEarlier();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("drops a page that arrives after switching rooms or clearing the room", async () => {
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result, rerender } = setup();
    act(() => result.current.earlier.loadEarlier());
    result.current.roomEpochRef.current += 1;
    rerender({ roomId: "other", hiddenCount: 0, earlierTopicCount: 0 });
    await act(async () => finish(respond(range(801, 900), 1)));
    expect(result.current.messages).toHaveLength(100);
    expect(captureScrollAnchor).not.toHaveBeenCalled();
    rerender({ roomId: "build", hiddenCount: 0, earlierTopicCount: 0 });
    expect(result.current.earlier.status).toBe("idle");
  });

  it("leaves folded earlier topics to their own button and never asks an old server", () => {
    const folded = setup({ earlierTopicCount: 3 });
    act(() => folded.result.current.earlier.loadEarlier());
    expect(fetch).not.toHaveBeenCalled();
    folded.unmount();
    // 旧服务端的快照不带 firstSeq，也不认 beforeSeq：不显示、不请求
    const old = setup({ firstSeq: undefined });
    expect(old.result.current.earlier.moreOnServer).toBe(false);
    act(() => old.result.current.earlier.loadEarlier());
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("跳到很久以前后往下翻", () => {
    function setupDetached() {
      const extendWindow = vi.fn();
      const hook = renderHook(
        ({ roomId }: { roomId: string }) => {
          const [history, setHistory] = useState<LoadedHistory>({
            messages: [...range(201, 300), ...range(901, 1000)],
            gaps: new Map([["main", 300]]),
          });
          const roomEpochRef = useRef(0);
          const gap = history.gaps.get("main");
          const earlier = useEarlierMessages({
            roomId,
            base: "",
            authToken: "test",
            messages: gap === undefined ? history.messages : history.messages.slice(0, -100),
            messagesLoaded: true,
            addHistory: (page) => setHistory((current) => addHistoryPage(current, page)),
            detachedAt: gap,
            extendWindow,
            firstSeq: 1,
            setFirstSeq: vi.fn(),
            roomEpochRef,
            hiddenCount: 0,
            earlierTopicCount: 0,
            setVisibleLimit: vi.fn(),
            captureScrollAnchor,
          });
          return { earlier, history, roomEpochRef };
        },
        { initialProps: { roomId: "build" } },
      );
      return { ...hook, extendWindow };
    }

    it("一页页往后接，失败可从原处重试，接上最近的消息后不再给", async () => {
      const server = range(1, 1000);
      let failNext = true;
      vi.mocked(fetch).mockImplementation(async (input) => {
        if (failNext) {
          failNext = false;
          return new Response("{}", { status: 500 });
        }
        const after = Number(
          new URL(String(input), "http://hive.test").searchParams.get("afterSeq"),
        );
        return respond(server.slice(after, after + 100), 1);
      });
      const { result, extendWindow } = setupDetached();
      expect(result.current.earlier.newer?.status).toBe("idle");
      act(() => {
        result.current.earlier.newer!.load();
        result.current.earlier.newer!.load();
      });
      expect(result.current.earlier.newer?.status).toBe("loading");
      await waitFor(() => expect(result.current.earlier.newer?.status).toBe("failed"));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result.current.history.messages).toHaveLength(200);
      act(() => result.current.earlier.newer!.load());
      await waitFor(() => expect(result.current.history.gaps.get("main")).toBe(400));
      expect(result.current.earlier.newer?.status).toBe("idle");
      expect(extendWindow).toHaveBeenCalledTimes(1);
      for (let count = 0; count < 5; count += 1)
        await act(async () => result.current.earlier.newer!.load());
      // 第 801 到 900 条接上后和第 901 条之间已经不缺，再取一页确认
      while (result.current.earlier.newer)
        await act(async () => result.current.earlier.newer!.load());
      expect(result.current.history.messages.map((item) => item.seq)).toEqual(
        range(201, 1000).map((item) => item.seq),
      );
    });

    it("等的时候换了房间：迟到的一页不放进来", async () => {
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const { result, rerender, extendWindow } = setupDetached();
      act(() => result.current.earlier.newer!.load());
      result.current.roomEpochRef.current += 1;
      rerender({ roomId: "other" });
      await act(async () => finish(respond(range(301, 400), 1)));
      expect(result.current.history.messages).toHaveLength(200);
      expect(extendWindow).not.toHaveBeenCalled();
    });
  });
});

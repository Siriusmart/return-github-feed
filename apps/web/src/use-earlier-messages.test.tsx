// @vitest-environment jsdom

import { useRef, useState } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { addHistoryPages, loadedRun, NO_GAPS, type LoadedHistory } from "./history-gap";
import { MessageChanges } from "./message-changes";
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
      const [changes] = useState(() => new MessageChanges());
      const [visibleLimit, setVisibleLimit] = useState(100);
      const roomEpochRef = useRef(0);
      const earlier = useEarlierMessages({
        roomId: props.roomId,
        base: "",
        authToken: "test",
        messages,
        messagesLoaded: true,
        changes,
        addHistory: (pages) => {
          order.push("merge");
          setMessagesState(
            (current) =>
              addHistoryPages({ messages: current, gaps: NO_GAPS, unchecked: [] }, pages).messages,
          );
          return true;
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
        ({ roomId, epoch }: { roomId: string; epoch: number }) => {
          const [history, setHistory] = useState<LoadedHistory>({
            messages: [...range(201, 300), ...range(901, 1000)],
            gaps: new Map([["main", [300]]]),
            unchecked: [],
          });
          const [reading, read] = useState<number | undefined>(250);
          const [changes] = useState(() => new MessageChanges());
          const roomEpochRef = useRef(epoch);
          roomEpochRef.current = epoch;
          const run = loadedRun(history.messages, history.gaps.get("main"), reading);
          const earlier = useEarlierMessages({
            roomId,
            base: "",
            authToken: "test",
            messages: run.messages,
            messagesLoaded: true,
            changes,
            addHistory: (pages, since) => {
              const fresh = pages.map((page) => ({
                ...page,
                messages: changes.apply(page.messages, since),
              }));
              setHistory((current) =>
                addHistoryPages(current, fresh, changes.recordedSince(since)),
              );
              return true;
            },
            detachedAt: run.end,
            extendWindow,
            firstSeq: 1,
            setFirstSeq: vi.fn(),
            roomEpochRef,
            hiddenCount: 0,
            earlierTopicCount: 0,
            setVisibleLimit,
            captureScrollAnchor,
          });
          return { earlier, history, changes, read };
        },
        { initialProps: { roomId: "build", epoch: 1 } },
      );
      return { ...hook, extendWindow };
    }
    const setVisibleLimit = vi.fn();
    /** 每次请求都挂着，按顺序放行 */
    function holdRequests() {
      const waiting: ((response: Response) => void)[] = [];
      vi.mocked(fetch).mockImplementation(
        () => new Promise((resolve) => void waiting.push(resolve)),
      );
      return waiting;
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
      await waitFor(() => expect(result.current.history.gaps.get("main")).toEqual([400]));
      expect(result.current.earlier.newer?.status).toBe("idle");
      expect(extendWindow).toHaveBeenCalledTimes(1);
      // 第 801 到 900 条接上后和第 901 条之间已经不缺，再取一页确认
      for (let count = 0; result.current.earlier.newer && count < 10; count += 1)
        await act(async () => result.current.earlier.newer!.load());
      expect(result.current.earlier.newer).toBeUndefined();
      expect(result.current.history.messages.map((item) => item.seq)).toEqual(
        range(201, 1000).map((item) => item.seq),
      );
    });

    it.each([200, 503])(
      "等的时候换了房间：迟到的一页（%s）不放进来，回来能从原处重新取",
      async (status) => {
        const waiting = holdRequests();
        const { result, rerender, extendWindow } = setupDetached();
        act(() => result.current.earlier.newer!.load());
        rerender({ roomId: "other", epoch: 2 });
        rerender({ roomId: "build", epoch: 3 });
        expect(result.current.earlier.newer?.status).toBe("idle");
        // 回来后又取了一次，前一次才到：不能把后一次的「正在加载」清掉
        act(() => result.current.earlier.newer!.load());
        await act(async () =>
          waiting[0]!(
            status === 200 ? respond(range(301, 400), 1) : new Response("{}", { status }),
          ),
        );
        expect(result.current.history.messages).toHaveLength(200);
        expect(extendWindow).not.toHaveBeenCalled();
        expect(result.current.earlier.newer?.status).toBe("loading");
        await act(async () => waiting[1]!(respond(range(301, 400), 1)));
        expect(result.current.history.gaps.get("main")).toEqual([400]);
        expect(result.current.earlier.newer?.status).toBe("idle");
      },
    );

    it("等的时候跳去别处或换了会话：取到的并进原来那段，窗口和位置不动", async () => {
      const waiting = holdRequests();
      const { result, extendWindow } = setupDetached();
      act(() => result.current.earlier.newer!.load());
      act(() => result.current.earlier.loadEarlier());
      act(() => result.current.read(950));
      expect(result.current.earlier.status).toBe("idle");
      await act(async () => {
        waiting[0]!(respond(range(301, 400), 1));
        waiting[1]!(respond(range(101, 200), 1));
      });
      expect(result.current.history.messages).toHaveLength(400);
      expect(result.current.history.gaps.get("main")).toEqual([400]);
      expect(extendWindow).not.toHaveBeenCalled();
      expect(setVisibleLimit).not.toHaveBeenCalled();
      expect(captureScrollAnchor).not.toHaveBeenCalled();
      act(() => result.current.read(250));
      expect(result.current.earlier.newer?.status).toBe("idle");
    });

    it("等的时候有人撤回：晚到的旧页按撤回后的放", async () => {
      const waiting = holdRequests();
      const { result } = setupDetached();
      act(() => result.current.earlier.newer!.load());
      result.current.changes.record({ ...message(305), content: "", deletedAt: at });
      await act(async () => waiting[0]!(respond(range(301, 400), 1)));
      expect(result.current.history.messages.find((item) => item.seq === 305)).toMatchObject({
        content: "",
        deletedAt: at,
      });
    });
  });
});

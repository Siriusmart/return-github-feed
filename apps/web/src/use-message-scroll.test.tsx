// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { useShareSelection } from "./share-bar";
import type { RoomScrollPosition } from "./room-cache";
import { useMessageScroll } from "./use-message-scroll";
import { buildTimeline } from "./timeline";

let resize: ResizeObserverCallback;
let observed: Element[];

beforeEach(() => {
  observed = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe = (element: Element) => observed.push(element);
      disconnect = vi.fn();
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 一个 1000px 高的内容放在 400px 高的列表里，滚在最底下 */
function setup() {
  const { result } = renderHook(() =>
    useMessageScroll({ messages: [], username: "rd", timeline: [] }),
  );
  const list = document.createElement("div");
  const box = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 };
  Object.defineProperty(list, "scrollHeight", { get: () => box.scrollHeight });
  Object.defineProperty(list, "clientHeight", { get: () => box.clientHeight });
  Object.defineProperty(list, "scrollTop", {
    get: () => box.scrollTop,
    set: (value: number) => (box.scrollTop = value),
  });
  const scrollTo = vi.fn(({ top }: { top: number }) => {
    box.scrollTop = Math.min(top, box.scrollHeight - box.clientHeight);
  });
  list.scrollTo = scrollTo as unknown as typeof list.scrollTo;
  result.current.messageListRef.current = list;
  const content = document.createElement("div");
  act(() => result.current.setScrollContentElement(content));
  return { result, list, box, scrollTo, content };
}

describe("正在看跳转去的旧消息", () => {
  const message = (seq: number) =>
    ({ id: `${seq}`, seq, senderName: "helper", createdAt: "2026-12-30T00:00:00Z" }) as ChatMessage;
  type Props = Parameters<typeof useMessageScroll>[0];

  it("会话最近的一页晚一步补上：不算新消息，也不把人拉走；之后真来的才算", () => {
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: [], username: "rd", timeline: [] } as Props,
    });
    const show = (...seqs: number[]) => {
      rerender({ messages: seqs.map(message), username: "rd", timeline: [], historyThrough: 103 });
      return result.current.pendingNewMessages;
    };
    show(1, 2);
    act(() => result.current.releaseBottomPin());
    expect(show(1, 2, 101, 102, 103)).toBe(0);
    expect(show(1, 2, 101, 102, 103, 104)).toBe(1);
    // 看过了；重连后最近的没留着，往下翻又取回来，还是不算
    act(() => result.current.setPendingNewMessages(0));
    expect(show(1, 2)).toBe(0);
    expect(show(1, 2, 101, 102, 103, 104)).toBe(0);
    expect(show(1, 2, 101, 102, 103, 104, 105)).toBe(1);
  });

  it("往下翻先取到断线期间漏掉的：不管哪边先取到，都算新消息", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: [], username: "rd", timeline: [] } as Props,
    });
    const show = (...rows: ChatMessage[][]) => {
      rerender({ messages: rows.flat(), username: "rd", timeline: [], historyThrough: 540 });
      return result.current.pendingNewMessages;
    };
    const seen = range(150, 300);
    show(seen, range(441, 540));
    act(() => result.current.releaseBottomPin());
    expect(show(seen, range(611, 710))).toBe(100);
    // 往下翻：先是早就有的，再是漏掉的
    expect(show(range(150, 500), range(611, 710))).toBe(100);
    expect(show(range(150, 710))).toBe(170);
    expect(show(range(150, 711))).toBe(171);
  });

  it("换到另一个来源的房间：序号比原来的小，来了新消息照样贴底、照样算", () => {
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: [], username: "rd", timeline: [] } as Props,
    });
    const show = (historyThrough: number, ...seqs: number[]) => {
      rerender({ messages: seqs.map(message), username: "rd", timeline: [], historyThrough });
      return result.current.pendingNewMessages;
    };
    show(9000, 8999, 9000);
    act(() => result.current.releaseBottomPin());
    expect(show(9000, 8999, 9000, 9001)).toBe(1);
    act(() => result.current.setPendingNewMessages(0));
    expect(show(50, 49, 50)).toBe(0);
    expect(show(50, 49, 50, 51)).toBe(1);
  });

  it("打开会话之前房间里已经收到的，后来翻到也不算新消息", () => {
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: {
        messages: [message(540)],
        username: "rd",
        timeline: [],
        historyThrough: 540,
      } as Props,
    });
    act(() =>
      result.current.restoreRoomScroll({ scrollTop: 0, nearBottom: false, visibleLimit: 25 }, 600),
    );
    Object.assign(result.current.messageListRef, { current: setup().list });
    const content = document.createElement("div");
    document.body.append(content);
    act(() => result.current.setScrollContentElement(content));
    const show = (...seqs: number[]) => {
      rerender({ messages: seqs.map(message), username: "rd", timeline: [], historyThrough: 540 });
      return result.current.pendingNewMessages;
    };
    show(150);
    expect(show(150, 590)).toBe(0);
    expect(show(150, 590, 601)).toBe(1);
    content.remove();
  });

  it.each(["notice", "message"])(
    "切回旧位置时快照末条是 %s，补回更早的来信仍从收齐处数",
    (kind) => {
      const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
        initialProps: {
          messages: [message(201)],
          username: "rd",
          timeline: [],
          historyThrough: 540,
        } as Props,
      });
      const list = document.createElement("div");
      const content = document.createElement("div");
      list.append(content);
      list.scrollTo = vi.fn();
      document.body.append(list);
      result.current.messageListRef.current = list;
      act(() => result.current.setScrollContentElement(content));
      const rows = [
        message(201),
        kind === "notice" ? { ...message(710), kind: "notice" as const } : message(710),
      ];
      const show = () => {
        rerender({ messages: [...rows], username: "rd", timeline: [], historyThrough: 540 });
        return result.current.pendingNewMessages;
      };
      act(() =>
        result.current.restoreRoomScroll(
          { scrollTop: 130, nearBottom: false, visibleLimit: 25 },
          540,
        ),
      );
      const tail = kind === "notice" ? 0 : 1;
      expect(show()).toBe(tail);
      rows.splice(1, 0, ...Array.from({ length: 70 }, (_, i) => message(541 + i)));
      expect(show()).toBe(70 + tail);
      rows.push(message(711));
      expect(show()).toBe(71 + tail);
      list.remove();
    },
  );

  it("断线漏掉的分几批补上：后补的在前面也算新消息，去掉过的、补过的不重复算；看过就重新数", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: range(501, 540), username: "rd", timeline: [] } as Props,
    });
    const show = (messages: ChatMessage[]) => {
      rerender({ messages, username: "rd", timeline: [] });
      return result.current.pendingNewMessages;
    };
    act(() => result.current.releaseBottomPin());
    expect(show([...range(501, 540), ...range(611, 710)])).toBe(100);
    expect(show(range(501, 710))).toBe(170);
    // 又重连了一次，前面的没留着
    expect(show(range(640, 711))).toBe(171);
    expect(show(range(541, 711))).toBe(171);
    act(() => result.current.setPendingNewMessages(0));
    expect(show(range(541, 712))).toBe(1);
  });

  it("切回来时停在离开时屏幕上的那条；它被清理了就停在后面还在的第一条，都没了从最新的看起", () => {
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: [], username: "rd", timeline: [] } as Props,
    });
    const box = { scrollHeight: 4000, clientHeight: 400, scrollTop: 0 };
    const list = document.createElement("div");
    const content = document.createElement("div");
    list.append(content);
    document.body.append(list);
    Object.defineProperties(list, {
      scrollHeight: { get: () => box.scrollHeight },
      clientHeight: { get: () => box.clientHeight },
      scrollTop: { get: () => box.scrollTop },
    });
    list.scrollTo = (({ top }: ScrollToOptions) => {
      box.scrollTop = top!;
    }) as typeof list.scrollTo;
    /** 每条 100px 高，从 first 开始往下排 */
    const mount = (first: number, last: number) => {
      const heights = Array.from({ length: last - first + 1 }, () => 100);
      content.replaceChildren(
        ...heights.map((_, index) => {
          const row = document.createElement("div");
          row.setAttribute("data-message-id", String(first + index));
          row.getBoundingClientRect = () => {
            const top = heights.slice(0, index).reduce((sum, height) => sum + height, 0);
            return new DOMRect(0, top - box.scrollTop, 300, heights[index]);
          };
          return row;
        }),
      );
      return heights;
    };
    Object.assign(result.current.messageListRef, { current: list });
    Object.assign(result.current.messageScrollContentRef, { current: content });
    act(() => result.current.setScrollContentElement(content));
    const range = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, index) => message(first + index));
    const show = (messages: ChatMessage[]) =>
      rerender({ messages, username: "rd", timeline: buildTimeline(messages) });
    const back = (first: number, last: number, position: RoomScrollPosition) => {
      act(() => result.current.restoreRoomScroll(position));
      mount(first, last);
      show(range(first, last));
      return result.current.rowsInView()[0];
    };
    mount(182, 251);
    box.scrollTop = 1330;
    expect(result.current.rowsInView()[0]).toEqual({ id: "195", offset: -30 });
    // 要紧的在前：屏幕中间的，再往两头，只露出半截的排在看得全的后面
    const rows = result.current.currentPlace();
    expect(rows.slice(0, 5).map(({ id }) => id)).toEqual(["197", "196", "198", "199", "195"]);
    const position = {
      scrollTop: 1330,
      nearBottom: false,
      visibleLimit: 25,
      mounted: { from: 182, to: 251 },
      rows,
    };
    expect(back(182, 251, position)).toEqual({ id: "195", offset: -30 });
    expect(back(190, 251, position)).toEqual({ id: "195", offset: -30 });
    // 195、196 清理掉了，197 还在它原来的地方
    expect(back(197, 251, position)).toEqual({ id: "197", offset: 170 });
    expect(result.current.nearBottomRef.current).toBe(false);
    back(900, 940, position);
    expect(box.scrollTop).toBe(4000);
    expect(result.current.nearBottomRef.current).toBe(true);
    // 正好清理到这一段的最后一条，留下的那行提示用的是它的序号，不算还在
    const notice = { ...message(251), id: "notice", kind: "notice" } as ChatMessage;
    back(251, 251, position);
    expect(result.current.nearBottomRef.current).toBe(false);
    act(() => result.current.restoreRoomScroll(position));
    show([notice, ...range(900, 940)]);
    expect(box.scrollTop).toBe(4000);
    expect(result.current.nearBottomRef.current).toBe(true);
    // 跳过来还停在目标上就切走：屏幕下面的也记着，眼前的都清理了就停在它们中还在的第一条
    act(() => result.current.restoreRoomScroll(position));
    mount(182, 251);
    show(range(182, 251));
    act(() => result.current.releaseBottomPin());
    box.scrollTop = 1700;
    act(() => result.current.holdTarget("201"));
    const jumped = { ...position, scrollTop: 1700, rows: result.current.currentPlace() };
    expect(jumped.rows[0]).toEqual({ id: "201", offset: 200 });
    expect(back(251, 251, jumped)).toMatchObject({ id: "251" });
    expect(box.scrollTop).toBeLessThanOrEqual(0);
    // 没切走，当着面清理掉也一样
    back(182, 251, position);
    expect(result.current.nearBottomRef.current).toBe(false);
    show([notice, ...range(900, 940)]);
    expect(result.current.nearBottomRef.current).toBe(true);
    list.remove();
  });

  it("停在原处以后正文才排好：目标不被挤走，人自己滚动了就不再管", () => {
    const { result, box, content, list } = setup();
    Object.assign(result.current.messageScrollContentRef, { current: content });
    const heights = [1000, 100, 1000];
    heights.forEach((_, index) => {
      const row = document.createElement("div");
      row.setAttribute("data-message-id", `m${index}`);
      row.getBoundingClientRect = () => {
        const top = heights.slice(0, index).reduce((sum, height) => sum + height, 0);
        return new DOMRect(0, top - box.scrollTop, 300, heights[index]);
      };
      content.append(row);
    });
    const settle = (height: number) => {
      heights[0] = height;
      box.scrollHeight = height + 1100;
      act(() => resize([], {} as ResizeObserver));
      return heights[0] - box.scrollTop;
    };
    box.scrollHeight = 2100;
    box.scrollTop = 800;
    act(() => result.current.releaseBottomPin());
    // 没有要停住的：交给浏览器
    expect(settle(600)).toBe(-200);
    box.scrollTop = 400;
    act(() => result.current.holdTarget("m1"));
    expect(settle(1500)).toBe(200);
    // 正文暂时很矮、已经到底了，也不当成人滚到了底
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(false);
    expect(settle(300)).toBe(200);
    // 在输入框里打字不算滚动
    const input = document.createElement("textarea");
    document.body.append(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(settle(900)).toBe(200);
    input.remove();
    for (const stop of [
      () => list.dispatchEvent(new Event("wheel")),
      () => list.dispatchEvent(new Event("touchstart")),
      () => list.dispatchEvent(new Event("pointerdown")),
      () => document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true })),
      () => result.current.releaseBottomPin(),
      () => result.current.releasePlace(),
    ]) {
      box.scrollTop = heights[0]! - 200;
      act(() => result.current.holdTarget("m1"));
      expect(settle(700)).toBe(200);
      act(stop);
      expect(settle(900)).toBe(400);
    }
  });

  it("停在这一段的末尾、没有滚动事件时也接着往下取，离末尾还远就不取", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const loadNewer = vi.fn();
    const { result, rerender } = renderHook((props: Props) => useMessageScroll(props), {
      initialProps: { messages: [], username: "rd", timeline: [] } as Props,
    });
    const list = document.createElement("div");
    let scrollTop = 600;
    Object.defineProperties(list, {
      scrollHeight: { get: () => 1000 },
      clientHeight: { get: () => 400 },
      scrollTop: { get: () => scrollTop },
    });
    result.current.messageListRef.current = list;
    const settle = () => act(() => frames.splice(0).forEach((run) => run(0)));
    rerender({ messages: [], username: "rd", timeline: [], loadNewer });
    settle();
    expect(loadNewer).toHaveBeenCalledTimes(1);
    scrollTop = 100;
    rerender({ messages: [], username: "rd", timeline: [], loadNewer });
    settle();
    expect(loadNewer).toHaveBeenCalledTimes(1);
  });
});

describe("进出分享模式", () => {
  function setupShare() {
    const scroll = setup();
    const { result: share } = renderHook(() =>
      useShareSelection({
        messages: [],
        currentRoomId: "general",
        currentRoomName: "general",
        captureShareScroll: scroll.result.current.captureShareScroll,
      }),
    );
    return { ...scroll, share };
  }

  it("贴底时消息换行和操作条同时改变高度，先收到 scroll 也不丢末条", () => {
    const { result, box, share } = setupShare();
    box.scrollTop -= 0.25;
    act(() => {
      share.current.setShareMode(true);
      box.clientHeight -= 129;
      box.scrollHeight += 82;
      box.scrollTop += 48;
      result.current.handleMessageListScroll();
    });
    expect(box.scrollTop).toBe(811);
    act(() => {
      share.current.exitShareMode();
      box.clientHeight = 400;
      box.scrollHeight = 1000;
      box.scrollTop = 551;
    });
    expect(box.scrollTop).toBe(600);
    expect(result.current.nearBottomRef.current).toBe(true);
  });

  it("上翻不到 120px 也保留首条可见消息，退出时以分享期间的新位置为准", () => {
    const { result, list, content, box, share } = setupShare();
    const row = document.createElement("article");
    content.append(row);
    list.attachShadow({ mode: "open" }).append(content);
    document.body.append(list);
    result.current.messageScrollContentRef.current = content;
    let rowTop = 520;
    row.getBoundingClientRect = () => new DOMRect(0, rowTop - box.scrollTop, 320, 100);
    try {
      box.scrollTop = 545;
      act(() => result.current.handleMessageListScroll());
      act(() => {
        share.current.setShareMode(true);
        box.clientHeight -= 129;
        rowTop += 50;
        box.scrollHeight += 50;
      });
      act(() => resize([], {} as ResizeObserver));
      expect(row.getBoundingClientRect().top).toBe(-25);
      box.scrollTop -= 40;
      act(() => result.current.handleMessageListScroll());
      act(() => {
        share.current.exitShareMode();
        box.clientHeight += 129;
        rowTop -= 50;
        box.scrollHeight -= 50;
      });
      act(() => resize([], {} as ResizeObserver));
      expect(row.getBoundingClientRect().top).toBe(15);
    } finally {
      list.remove();
    }
  });

  it.each([
    { name: "分享栏让原本可见的末尾移出视口", height: 1930, extra: 1234, wrapBelow: 50 },
    { name: "进出分享时屏幕中央是不同段落", height: 619, extra: 370, otherParagraph: true },
    { name: "浏览器无法定位文字时按原末尾定位", height: 1930, extra: 1234, noCaret: true },
    { name: "分享时在同一条消息内主动上翻", height: 1930, extra: 1234, move: 48 },
  ])("$name，退出时保留阅读位置", (sample) => {
    const { height, extra, move = 0, wrapBelow = 0, otherParagraph, noCaret } = sample;
    const { result, list, content, box, share } = setupShare();
    const row = document.createElement("article");
    row.dataset.messageId = "m8";
    const body = document.createElement("div");
    body.className = "message-body";
    body.textContent = "正在读的这句话";
    row.append(body);
    content.append(row);
    list.attachShadow({ mode: "open" }).append(content);
    document.body.append(list);
    result.current.messageScrollContentRef.current = content;
    // 末尾在 401px，正在读的行在 194px。换行可发生在这行的前后两侧。
    Object.assign(box, { scrollTop: 800 + height - 401, scrollHeight: 4000, clientHeight: 407 });
    let shared = false;
    row.getBoundingClientRect = () =>
      new DOMRect(0, 800 - box.scrollTop, 320, shared ? height + extra : height);
    const line = (fromBottom = 207 + (shared ? wrapBelow : 0)) =>
      new DOMRect(0, row.getBoundingClientRect().bottom - fromBottom, 1, 22);
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => {
        if (noCaret) return null;
        // 23 行会议记录的分享视口中央落在另一段，退出时那段到末尾少了一行。
        const shifted = shared && otherParagraph;
        return {
          offsetNode: body.firstChild,
          getClientRect: () => (shifted ? line(shared ? 272 : 247) : line()),
        };
      },
    });
    try {
      act(() => result.current.handleMessageListScroll());
      const initial = line().top;
      act(() => {
        share.current.setShareMode(true);
        shared = true;
        box.scrollHeight += extra;
        box.clientHeight = 278;
      });
      expect(line().top).toBe(initial);
      box.scrollTop -= move;
      act(() => result.current.handleMessageListScroll());
      act(() => {
        share.current.exitShareMode();
        box.scrollHeight -= extra;
        shared = false;
        box.clientHeight = 407;
      });
      expect(line().top).toBe(initial + move);
    } finally {
      Reflect.deleteProperty(document, "caretPositionFromPoint");
      list.remove();
    }
  });

  it.each(["缺失", "返回空", "命中正文外", "量不到行高", "抛错"])(
    "分享中主动上翻后，原生文字定位%s也能保住跨屏段落中正在读的那一行",
    (mode) => {
      const { result, list, content, box, share } = setupShare();
      const row = document.createElement("article");
      row.dataset.messageId = "m8";
      const body = document.createElement("div");
      body.className = "message-body";
      const paragraph = document.createTextNode("文".repeat(1024));
      const bold = document.createElement("strong");
      bold.textContent = "重点";
      body.append("上文", paragraph, bold, "下文");
      row.append(body);
      content.append(row);
      list.attachShadow({ mode: "open" }).append(content);
      document.body.append(list);
      result.current.messageScrollContentRef.current = content;
      let shared = false;
      Object.assign(box, { scrollTop: 800 + 1930 - 395, scrollHeight: 4000, clientHeight: 407 });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 320, box.clientHeight);
      row.getBoundingClientRect = () =>
        new DOMRect(0, 800 - box.scrollTop, 320, shared ? 3164 : 1930);
      // 重排多出的行都在上文。主动上翻 48px 后，读到的行离列表顶部 138px。
      const line = () => row.getBoundingClientRect().bottom - 305;
      const measure = vi.fn(function (this: Range) {
        // 同一行的行首在重排后挪到上一行，要跟住居中的加粗文字。
        if (this.startContainer === bold.firstChild) return new DOMRect(145, line(), 30, 22);
        if (this.startContainer !== paragraph) return new DOMRect();
        const y = (i: number) => line() + (Math.floor(i / 16) - (shared ? 63 : 64)) * 25;
        const top = y(this.startOffset);
        return new DOMRect(0, top, 15, y(this.endOffset - 1) + 22 - top);
      });
      const measureDescriptor = Object.getOwnPropertyDescriptor(
        Range.prototype,
        "getBoundingClientRect",
      );
      const caretDescriptor = Object.getOwnPropertyDescriptor(document, "caretPositionFromPoint");
      const locate = () => {
        if (mode === "返回空") return null;
        if (mode === "抛错") throw new TypeError("caretPositionFromPoint");
        return {
          offsetNode: mode === "命中正文外" ? document.createTextNode("正文外") : paragraph,
          getClientRect: () => (mode === "量不到行高" ? new DOMRect() : new DOMRect(0, 138, 1, 22)),
        };
      };
      Object.defineProperty(document, "caretPositionFromPoint", {
        configurable: true,
        value: mode === "缺失" ? undefined : locate,
      });
      Object.defineProperty(Range.prototype, "getBoundingClientRect", {
        configurable: true,
        value: measure,
      });
      try {
        act(() => {
          share.current.setShareMode(true);
          shared = true;
          box.clientHeight = 278;
          box.scrollHeight += 1234;
        });
        box.scrollTop -= 48;
        act(() => result.current.handleMessageListScroll());
        expect(line()).toBe(138);
        measure.mockClear();
        act(() => {
          share.current.exitShareMode();
          shared = false;
          box.clientHeight = 407;
          box.scrollHeight -= 1234;
        });
        expect(line()).toBe(138);
        expect(measure.mock.calls.length).toBeLessThan(24);
        expect(result.current.nearBottomRef.current).toBe(false);
      } finally {
        if (measureDescriptor)
          Object.defineProperty(Range.prototype, "getBoundingClientRect", measureDescriptor);
        else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
        if (caretDescriptor)
          Object.defineProperty(document, "caretPositionFromPoint", caretDescriptor);
        else Reflect.deleteProperty(document, "caretPositionFromPoint");
        list.remove();
      }
    },
  );

  it.each([
    { name: "保留正在读的末行", top: -446, height: 541, next: 297, bottom: 95 },
    { name: "保留可见的末段", top: -380, height: 541, next: 297, bottom: 161 },
    { name: "避免只剩消息头", top: -281, height: 541, next: 297, bottom: 260 },
    { name: "缩短后整条能放下时最多移到顶部", top: -60, height: 280, next: 180, bottom: 180 },
    { name: "量不到中间的文字时仍读到三分之一处", top: -300, height: 900, next: 600, bottom: 400 },
    {
      name: "前半段换行更多时保留屏内文字",
      top: -300,
      height: 900,
      next: 600,
      bottom: 450,
      anchor: true,
    },
    { name: "消息顶部可见时沿用顶部", top: 15, height: 240, next: 130, bottom: 145 },
    { name: "变动不到一行时沿用顶部", top: -60, height: 96, next: 75, bottom: 15 },
    { name: "只少一行也不能移出视口", top: -80, height: 96, next: 75, bottom: 16 },
  ])("退出分享后，$name", ({ top, height, next, bottom, anchor }) => {
    const { result, list, content, box, share } = setupShare();
    const row = document.createElement("article");
    row.style.lineHeight = "25px";
    content.append(row);
    list.attachShadow({ mode: "open" }).append(content);
    document.body.append(list);
    result.current.messageScrollContentRef.current = content;
    let rowHeight = height;
    row.getBoundingClientRect = () => new DOMRect(0, 800 - box.scrollTop, 320, rowHeight);
    if (anchor) {
      const body = document.createElement("div");
      body.className = "message-body";
      body.textContent = "正在读的这句话";
      row.append(body);
      // 原来屏内 140px 处的文字，重排后相对消息顶部从 440px 变为 290px。
      Object.defineProperty(document, "caretPositionFromPoint", {
        configurable: true,
        value: () => ({
          offsetNode: body.firstChild,
          getClientRect: () =>
            new DOMRect(
              0,
              row.getBoundingClientRect().top + (rowHeight === height ? 440 : 290),
              1,
              25,
            ),
        }),
      });
    }
    try {
      act(() => {
        share.current.setShareMode(true);
        box.scrollHeight = 2500;
        box.clientHeight = 278;
      });
      box.scrollTop = 800 - top;
      act(() => result.current.handleMessageListScroll());
      act(() => {
        share.current.exitShareMode();
        rowHeight = next;
        box.scrollHeight += next - height;
        box.clientHeight = 407;
      });
      act(() => resize([], {} as ResizeObserver));
      expect(row.getBoundingClientRect().bottom).toBe(bottom);
      expect(result.current.nearBottomRef.current).toBe(false);
    } finally {
      if (anchor) Reflect.deleteProperty(document, "caretPositionFromPoint");
      list.remove();
    }
  });
});

describe("展开和收起过程", () => {
  it("收起时 scrollTop 不变也能恢复贴底，继续跟随新回复", () => {
    const { result, box, scrollTo } = setup();
    act(() => result.current.releaseBottomPin());
    box.scrollHeight += 280;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    box.scrollHeight -= 280;
    act(() => resize([], {} as ResizeObserver));
    expect(result.current.nearBottomRef.current).toBe(true);
    box.scrollHeight += 81;
    act(() => resize([], {} as ResizeObserver));
    expect(box.scrollTop).toBe(681);
  });

  it("展开时上翻，收起后即使距底部不足 120px 也不抢阅读位置", () => {
    const { result, box, scrollTo } = setup();
    act(() => result.current.releaseBottomPin());
    box.scrollHeight += 46;
    box.scrollTop -= 60;
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(false);
    box.scrollHeight -= 46;
    act(() => resize([], {} as ResizeObserver));
    box.scrollHeight += 118;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(540);
    box.scrollTop = box.scrollHeight - box.clientHeight;
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(true);
  });
});

describe("列表自己变矮（输入框上方的胶囊冒出来、输入框变高）", () => {
  it("贴底时照常贴底：最后一条不被压到下面", () => {
    const { list, box, scrollTo, content } = setup();
    expect(observed).toEqual([content, list]);
    // 胶囊冒出来，列表矮了 34px：不跟上的话最后一条有 34px 被压在输入框后面
    box.clientHeight = 366;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "instant" });
    expect(box.scrollTop).toBe(634);
  });

  it("往上翻着看的时候不动：正在看的位置不跳", () => {
    const { result, box, scrollTo } = setup();
    box.scrollTop = 100;
    result.current.nearBottomRef.current = false;
    box.clientHeight = 366;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(100);
  });
});

it("「回到底部」与新消息提示在输入框上方等高占位，不浮在消息操作上", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(path.join(import.meta.dirname, "styles/composer.css"), "utf8");
  const main = document.createElement("div");
  main.className = "chat-main";
  const composer = document.createElement("div");
  composer.className = "composer";
  const jump = document.createElement("button");
  jump.className = "jump-to-bottom";
  const pill = document.createElement("button");
  pill.className = "jump-pill";
  document.head.append(style);
  main.append(composer);
  document.body.append(main);
  try {
    composer.append(jump);
    const arrow = getComputedStyle(jump);
    expect(arrow.position).not.toMatch(/absolute|fixed/);
    // jsdom 保留 var(...)，从消息列表和输入区共同的父级读取实际尺寸。
    const size = getComputedStyle(main).getPropertyValue("--jump-button-size");
    expect(parseFloat(size)).toBeGreaterThan(0);
    expect(arrow.height.replace("var(--jump-button-size)", size)).toBe(size);
    composer.append(pill);
    expect(getComputedStyle(jump).display).toBe("none");
    expect(getComputedStyle(pill).position).not.toMatch(/absolute|fixed/);
    expect(getComputedStyle(pill).height).toBe(arrow.height);
  } finally {
    main.remove();
    style.remove();
  }
});

it("翻到尾部附近收起「回到底部」，多出的空间不能把正在操作的消息推走", () => {
  const { result, list, box, scrollTo, content } = setup();
  box.scrollTop = 100;
  act(() => result.current.handleMessageListScroll());
  expect(result.current.showJumpToBottom).toBe(true);
  // 键盘定位到倒数几条，距底 56px。收起 48px 的按钮行后，仍有 8px 没读到底。
  box.scrollTop = 544;
  act(() => result.current.handleMessageListScroll());
  expect(result.current.showJumpToBottom).toBe(false);
  box.clientHeight += 48;
  const entry = (target: Element): ResizeObserverEntry => ({
    target,
    borderBoxSize: [],
    contentBoxSize: [],
    devicePixelContentBoxSize: [],
    contentRect: target.getBoundingClientRect(),
  });
  act(() => resize([entry(list)], {} as ResizeObserver));
  expect(scrollTo).not.toHaveBeenCalled();
  expect(box.scrollTop).toBe(544);
  expect(result.current.nearBottomRef.current).toBe(true);
  // 正文和视口同时长高时仍按原策略跟随。
  box.scrollHeight += 50;
  box.clientHeight += 12;
  act(() => resize([entry(list), entry(content)], {} as ResizeObserver));
  expect(box.scrollTop).toBe(590);
});

// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { useRef, type MutableRefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invocation } from "@superhive/protocol";
import { useAttention } from "./attention-alerts";
import { seenDwellMs, useSeenOnScreen } from "./seen-on-screen";

/** jsdom 没有 IntersectionObserver：替身记下盯着哪些元素，露出多少由测试直接喂给回调，不靠真实布局 */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observed = new Set<Element>();
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit | undefined,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
  }
}

function observer(): FakeIntersectionObserver {
  const current = FakeIntersectionObserver.instances.at(-1);
  if (!current) throw new Error("没有建 IntersectionObserver");
  return current;
}

/** 元素在对话流里露出 share（0~1）；height 是元素自己的高，rootHeight 是对话流可见区域的高 */
function show(element: Element, share: number, { height = 120, rootHeight = 600 } = {}) {
  const io = observer();
  expect(io.observed.has(element)).toBe(true);
  act(() =>
    io.callback(
      [
        {
          target: element,
          isIntersecting: share > 0,
          boundingClientRect: { height } as DOMRectReadOnly,
          intersectionRect: { height: height * share } as DOMRectReadOnly,
          rootBounds: { height: rootHeight } as DOMRectReadOnly,
        } as IntersectionObserverEntry,
      ],
      io as unknown as IntersectionObserver,
    ),
  );
}

function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

const at = "2026-12-05T01:00:00.000Z";
const room = "frontend";
const invocation = (index: number, extra: Partial<Invocation> = {}) =>
  ({
    id: `00000000-0000-4000-8000-00000000030${index}`,
    roomId: room,
    messageId: `trigger-${index}`,
    agentId: "00000000-0000-4000-8000-000000000105",
    agentName: `agent-${index}`,
    requesterName: "Alice",
    requesterType: "human",
    status: "completed",
    attempts: 1,
    createdAt: at,
    updatedAt: at,
    finishedAt: at,
    ...extra,
  }) as Invocation;
// 第 1、2 条有回复，看回复那条消息；第 3 条没有回复，看触发消息下面那条调用状态
const results = [
  invocation(1, { replyMessageId: "reply-1" }),
  invocation(2, { replyMessageId: "reply-2" }),
  invocation(3),
];

type Attention = ReturnType<typeof useAttention>;

/** 对话流的最小替身：一个滚动容器，里面是三条结果；提醒和「看过」接在一起，和 App 里一样 */
function Flow({
  currentRoomId,
  attentionRef,
  onSeen,
}: {
  currentRoomId: string;
  attentionRef: MutableRefObject<Attention | undefined>;
  onSeen: (keys: string[]) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const attention = useAttention({
    username: "Alice",
    isOwner: true,
    currentRoomId,
    activeInvocations: new Map(),
    preferences: { delivery: "page", sound: false },
    roomName: (id) => id,
    onOpen: () => undefined,
    onSeen,
  });
  attentionRef.current = attention;
  useSeenOnScreen({
    rootRef,
    targets: attention.seenTargets,
    onSeen: attention.markSeenOnScreen,
  });
  return (
    <div ref={rootRef} className="message-list">
      <article data-message-id="trigger-1" />
      <article data-message-id="reply-1" />
      <article data-message-id="reply-2" />
      <article data-message-id="trigger-3">
        <div className="invocation-chip" data-invocation-id={results[2]!.id} />
      </article>
    </div>
  );
}

function mount() {
  const attentionRef: MutableRefObject<Attention | undefined> = { current: undefined };
  const onSeen = vi.fn();
  const view = render(<Flow currentRoomId="general" attentionRef={attentionRef} onSeen={onSeen} />);
  const attention = () => attentionRef.current!;
  // 不在那个房间时三条都做完了，产生三条提示和三条「完成未看」记录
  act(() => {
    attention().seed(results.map((item) => ({ ...item, status: "running" }) as Invocation));
    for (const item of results) attention().observe(item);
  });
  const agents = () =>
    attention()
      .toasts.map((item) => item.invocation.agentName)
      .sort();
  const element = (selector: string) => view.container.querySelector(selector)!;
  return {
    view,
    attention,
    agents,
    onSeen,
    switchTo: (roomId: string) =>
      view.rerender(<Flow currentRoomId={roomId} attentionRef={attentionRef} onSeen={onSeen} />),
    reply1: () => element('[data-message-id="reply-1"]'),
    reply2: () => element('[data-message-id="reply-2"]'),
    chip3: () => element(".invocation-chip"),
  };
}

describe("对话流里真看到结果才算看过", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    localStorage.clear();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("点开第一条跳过去：另外两条还在；滚过去、只露一角的不收，露出大半停够时间才收", () => {
    const flow = mount();
    expect(flow.agents()).toEqual(["agent-1", "agent-2", "agent-3"]);
    // 不在那个房间时什么都不盯
    expect(FakeIntersectionObserver.instances).toHaveLength(0);

    act(() => flow.attention().open(results[0]!));
    flow.switchTo(room);
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
    expect(flow.onSeen).toHaveBeenCalledTimes(1);
    // 盯的是第 2 条的回复和第 3 条的调用状态，在对话流这个滚动容器里看
    const io = observer();
    expect(io.options?.root).toBe(flow.view.container.querySelector(".message-list"));
    expect([...io.observed]).toEqual([flow.reply2(), flow.chip3()]);

    // 跳转时一路滚过第 2 条：露了 1 秒就滚走了，不算
    show(flow.reply2(), 0.8);
    act(() => vi.advanceTimersByTime(1_000));
    show(flow.reply2(), 0);
    act(() => vi.advanceTimersByTime(seenDwellMs * 2));
    // 第 3 条只露出四成，停多久都不算
    show(flow.chip3(), 0.4);
    act(() => vi.advanceTimersByTime(seenDwellMs * 2));
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
    expect(flow.attention().unseenByRoom.get(room)).toBe(2);
    expect(flow.onSeen).toHaveBeenCalledTimes(1);

    // 停在第 2 条的回复上，停够了才收起提示和对应的「完成未看」记录
    show(flow.reply2(), 0.8);
    act(() => vi.advanceTimersByTime(seenDwellMs - 1));
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
    act(() => vi.advanceTimersByTime(1));
    expect(flow.agents()).toEqual(["agent-3"]);
    expect(flow.attention().unseenByRoom.get(room)).toBe(1);
    expect(flow.onSeen).toHaveBeenLastCalledWith([`${results[1]!.id}:unseen:1`]);
    // 看过的不再盯
    expect([...io.observed]).toEqual([flow.chip3()]);

    // 页面在后台：露着也不算；回到前台从头计时
    setVisibility("hidden");
    show(flow.chip3(), 1);
    act(() => vi.advanceTimersByTime(seenDwellMs * 2));
    expect(flow.agents()).toEqual(["agent-3"]);
    setVisibility("visible");
    act(() => vi.advanceTimersByTime(seenDwellMs - 1));
    expect(flow.agents()).toEqual(["agent-3"]);
    act(() => vi.advanceTimersByTime(1));
    expect(flow.agents()).toEqual([]);
    expect(flow.attention().unseenByRoom.get(room)).toBeUndefined();
  });

  it("计时中切到后台就停：回到前台后要重新停够", () => {
    const flow = mount();
    flow.switchTo(room);
    show(flow.reply1(), 1);
    act(() => vi.advanceTimersByTime(seenDwellMs - 100));
    setVisibility("hidden");
    act(() => vi.advanceTimersByTime(seenDwellMs));
    setVisibility("visible");
    act(() => vi.advanceTimersByTime(seenDwellMs - 100));
    expect(flow.agents()).toEqual(["agent-1", "agent-2", "agent-3"]);
    act(() => vi.advanceTimersByTime(100));
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
  });

  it("比视口还高的长回复：占了大半个视口也算露出大半", () => {
    const flow = mount();
    flow.switchTo(room);
    // 回复 2000 高、视口 600 高：露出 400 只占回复的两成，但占了视口的三分之二
    show(flow.reply1(), 0.2, { height: 2_000, rootHeight: 600 });
    act(() => vi.advanceTimersByTime(seenDwellMs));
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
    // 只露出 200，占视口三分之一：不算
    show(flow.reply2(), 0.1, { height: 2_000, rootHeight: 600 });
    act(() => vi.advanceTimersByTime(seenDwellMs * 2));
    expect(flow.agents()).toEqual(["agent-2", "agent-3"]);
  });

  it("消息渲染在对话流的 shadow root 里也找得到", () => {
    const flow = mount();
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<article data-message-id="reply-1"></article>';
    function ShadowFlow({ attention }: { attention: Attention }) {
      const rootRef = useRef<HTMLElement | null>(host);
      useSeenOnScreen({
        rootRef,
        targets: attention.seenTargets,
        onSeen: attention.markSeenOnScreen,
      });
      return null;
    }
    flow.switchTo(room);
    FakeIntersectionObserver.instances = [];
    render(<ShadowFlow attention={flow.attention()} />);
    const target = shadow.querySelector('[data-message-id="reply-1"]')!;
    expect([...observer().observed]).toEqual([target]);
    host.remove();
  });
});

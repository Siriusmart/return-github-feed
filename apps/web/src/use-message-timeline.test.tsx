// @vitest-environment jsdom

import { useRef, useState, type SetStateAction } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, MetaResponse } from "@superhive/protocol";
import { useMessageJump, useMessageWindow } from "./use-message-timeline";
import {
  addHistoryPages,
  gapKey,
  NO_GAPS,
  type HistoryGaps,
  type LoadedHistory,
} from "./history-gap";
import { MessageChanges } from "./message-changes";
import type { MessageScroll } from "./use-message-scroll";

const at = "2026-11-26T00:00:00.000Z";
const invocation = {
  id: crypto.randomUUID(),
  roomId: "other",
  messageId: crypto.randomUUID(),
  agentId: crypto.randomUUID(),
  agentName: "helper",
  requesterName: "rd",
  requesterType: "human",
  status: "waiting_human",
  attempts: 1,
  createdAt: at,
  updatedAt: at,
} as Invocation;
const message = (seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: crypto.randomUUID(),
  roomId: "other",
  seq,
  senderId: invocation.agentId,
  senderName: "helper",
  senderType: "agent",
  content: `消息 ${seq}`,
  mentions: [],
  traceId: crypto.randomUUID(),
  hopCount: 0,
  createdAt: at,
  ...extra,
});
const trigger = message(10, { id: invocation.messageId, senderType: "human" });
const question = message(20, { kind: "question", parentMessageId: trigger.id });
const meta = {} as MetaResponse;
const setError = vi.fn();
const setGotoNotice = vi.fn();
const closeMobilePanel = vi.fn();
let jump: ReturnType<typeof useMessageJump>;
let latestMessages: ChatMessage[];
let latestGaps: HistoryGaps;
let changes = new MessageChanges();
const scrollIntoView = vi.fn();
const holdTarget = vi.fn();
const nearBottomRef = { current: false };

function Harness({
  snapshot,
  roomId = "other",
  ready = true,
  sessionId,
  switchSession,
  firstSeq,
}: {
  snapshot: ChatMessage[];
  firstSeq?: number | undefined;
  roomId?: string;
  ready?: boolean;
  sessionId?: string | undefined;
  switchSession?: (id?: string) => void;
}) {
  const [{ messages, gaps }, setHistory] = useState<LoadedHistory>({
    messages: snapshot,
    gaps: NO_GAPS,
    unchecked: [],
  });
  const setMessages = (next: SetStateAction<ChatMessage[]>) =>
    setHistory((current) => ({
      ...current,
      messages: typeof next === "function" ? next(current.messages) : next,
    }));
  const previousSnapshot = useRef(snapshot);
  if (previousSnapshot.current !== snapshot) {
    previousSnapshot.current = snapshot;
    setMessages(snapshot);
  }
  latestMessages = messages;
  const visibleMessages = messages.filter((item) => item.sessionId === sessionId);
  const window = useMessageWindow({
    messages: visibleMessages,
    gaps: gaps.get(gapKey(sessionId)),
  });
  latestGaps = gaps;
  const messageListRef = useRef<HTMLDivElement>(null);
  const currentRoomIdRef = useRef(roomId);
  currentRoomIdRef.current = roomId;
  const scroll = {
    messageListRef,
    nearBottomRef,
    bottomAnimationRef: useRef(0),
    detachAnimationCancelRef: useRef(undefined),
    releaseBottomPin: vi.fn(),
    releasePlace: vi.fn(),
    holdTarget,
    releaseWindow: window.releaseWindow,
  } as unknown as MessageScroll;
  jump = useMessageJump({
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(switchSession ? { switchSession } : {}),
    messages,
    gaps,
    messagesLoaded: ready,
    changes,
    addHistory: (pages, since) => {
      if (changes.expired(since)) return false;
      const fresh = pages.map((page) => ({
        ...page,
        messages: changes.apply(page.messages, since),
      }));
      setHistory((current) => addHistoryPages(current, fresh, changes.recordedSince(since)));
      return true;
    },
    firstSeq,
    meta,
    authToken: "test",
    base: "",
    currentRoomId: roomId,
    currentRoomIdRef,
    ...window,
    setOpenMachineIds: vi.fn(),
    setExpandedChatterIds: vi.fn(),
    closeMobilePanel,
    setError,
    setGotoNotice,
    scroll,
  });
  return (
    <>
      <button>保持焦点</button>
      <textarea aria-label="输入消息" />
      <div ref={messageListRef}>
        {window.timeline.map(({ message: item }) => (
          <article
            key={item.id}
            data-message-id={item.id}
            className={jump.highlightedMessageId === item.id ? "highlighted" : ""}
          >
            {item.content}
            {item.id === trigger.id && (
              <>
                <div className="invocation-chip" data-invocation-id="another" />
                <div className="invocation-chip" data-invocation-id={invocation.id}>
                  继续或忽略
                </div>
              </>
            )}
            {item.kind === "question" && !item.deletedAt && (
              <div className="question-options">
                <button>选项</button>
              </div>
            )}
          </article>
        ))}
      </div>
    </>
  );
}

beforeEach(() => {
  nearBottomRef.current = false;
  changes = new MessageChanges();
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function respond(messages: ChatMessage[], latestSeq = messages.at(-1)?.seq ?? 0) {
  return new Response(JSON.stringify({ messages, latestSeq }), { status: 200 });
}

function delayNextPage() {
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  return finish;
}

describe("attention message navigation", () => {
  it("从弹窗跳到已有的子话题消息，弹窗卸载时仍能聚焦原文", async () => {
    const child = message(8, { sessionId: crypto.randomUUID() });
    const snapshot = [child, trigger];
    const controller = new AbortController();
    const onError = vi.fn();
    const switchSession = vi.fn((sessionId?: string) => {
      controller.abort();
      view.rerender(<Harness snapshot={snapshot} sessionId={sessionId} />);
    });
    const view = render(<Harness snapshot={snapshot} switchSession={switchSession} />);
    await act(async () =>
      jump.locateMessage(
        { messageId: child.id },
        {
          focus: true,
          dialog: { signal: controller.signal, onError },
        },
      ),
    );
    expect(switchSession).toHaveBeenCalledWith(child.sessionId);
    expect(document.activeElement?.getAttribute("data-message-id")).toBe(child.id);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "从输出面板查看任务，取消或请求失败都不跳走（取消 %s）",
    async (cancel) => {
      render(<Harness snapshot={[trigger]} />);
      const controller = new AbortController();
      const onError = vi.fn();
      const finish = delayNextPage();
      act(() =>
        jump.locateAttention(invocation, undefined, {
          focus: true,
          dialog: { signal: controller.signal, onError },
        }),
      );
      if (cancel) controller.abort();
      await act(async () =>
        finish(cancel ? respond([question]) : new Response(null, { status: 503 })),
      );
      expect(jump.highlightedMessageId).toBeUndefined();
      expect(latestMessages).toEqual([trigger]);
      if (cancel) expect(onError).not.toHaveBeenCalled();
      else expect(onError).toHaveBeenCalledWith(expect.stringContaining("503"));
      expect(setError).not.toHaveBeenCalled();
    },
  );

  it.each([200, 500])("新的定位优先，忽略旧请求的内容和错误 (%s)", async (status) => {
    const older = message(1);
    render(<Harness snapshot={[trigger]} />);
    const finish = delayNextPage();
    let pending!: Promise<void>;
    act(() => {
      pending = jump.locateMessage({ messageId: older.id, messageSeq: older.seq });
    });
    act(() => jump.jumpToMessage(trigger.id));
    await act(async () => {
      finish(status === 200 ? respond([older]) : new Response(null, { status }));
      await pending;
    });
    expect(latestMessages).toEqual([trigger]);
    expect(jump.highlightedMessageId).toBe(trigger.id);
    expect(setError).not.toHaveBeenCalled();
    expect(setGotoNotice).not.toHaveBeenCalled();
  });

  it("切走又切回时不再恢复旧的提醒定位，重新点提醒仍可定位", async () => {
    render(<Harness snapshot={[trigger]} />);
    const finish = delayNextPage();
    act(() => jump.locateAttention(invocation));
    act(() => {
      jump.beginNavigation("other");
      jump.beginNavigation("other");
    });
    await act(async () => finish(respond([question])));
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(latestMessages).toEqual([trigger]);
    vi.mocked(fetch).mockResolvedValueOnce(respond([question]));
    act(() => jump.locateAttention(invocation));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
  });

  it("从详情跳出时等目标挂载后聚焦消息，不选中可提交的选项，普通定位不抢焦点", async () => {
    const snapshot = [
      trigger,
      question,
      message(21, { kind: "topic" }),
      ...Array.from({ length: 40 }, (_, i) => message(30 + i)),
    ];
    render(<Harness snapshot={snapshot} />);
    const entry = screen.getByRole("button", { name: "保持焦点" });
    entry.focus();
    act(() => jump.jumpToMessage(question.id, { focus: true }));
    const target = screen.getByText(question.content);
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(target.tabIndex).toBe(-1);
    entry.focus();
    act(() => jump.jumpToMessage(question.id));
    expect(document.activeElement).toBe(entry);
    act(() => jump.jumpToMessage(trigger.id, { focus: true }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText(trigger.content)));
  });

  it("详情里的查看提问补拉旧消息后也把焦点交给问题正文", async () => {
    render(<Harness snapshot={[message(21)]} />);
    vi.mocked(fetch).mockResolvedValueOnce(respond([question]));
    screen.getByRole("button", { name: "保持焦点" }).focus();
    act(() =>
      jump.locateAttention(
        { ...invocation, questionMessageId: question.id, questionSeq: question.seq },
        undefined,
        { focus: true },
      ),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(document.activeElement).toBe(screen.getByText(question.content));
  });

  it.each([
    { name: "提问载入", success: true },
    { name: "加载失败回退原消息", success: false },
  ])("补拉期间已移到输入框，$name时只定位不抢焦点", async ({ success }) => {
    const tail = Array.from({ length: 100 }, (_, i) => message(24 + i));
    render(<Harness snapshot={[trigger, ...tail]} />);
    const finish = delayNextPage();
    act(() =>
      jump.locateAttention(
        { ...invocation, questionMessageId: question.id, questionSeq: question.seq },
        undefined,
        { focus: true },
      ),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    const composer = screen.getByRole("textbox");
    composer.focus();
    finish(
      success
        ? respond([question, message(21), message(22), message(23), ...tail])
        : new Response(null, { status: 500 }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(success ? question.id : trigger.id));
    expect(document.activeElement).toBe(composer);
  });

  it("等房间快照时已聚焦别处，快照到达仍保留用户选择的焦点", async () => {
    const snapshot = [trigger];
    const view = render(<Harness snapshot={snapshot} ready={false} />);
    act(() => jump.locateAttention(invocation, undefined, { focus: true }));
    const other = screen.getByRole("button", { name: "保持焦点" });
    other.focus();
    view.rerender(<Harness snapshot={[trigger, question]} />);
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(document.activeElement).toBe(other);
  });

  it("补拉时从详情改跳原消息，迟到的提问不能把人带回去", async () => {
    render(<Harness snapshot={[trigger]} />);
    const finish = delayNextPage();
    act(() => jump.locateAttention(invocation, trigger.seq, { focus: true }));
    screen.getByRole("button", { name: "保持焦点" }).focus();
    act(() => jump.jumpToMessage(trigger.id, { focus: true }));
    await act(async () => finish(respond([trigger, question])));
    expect(jump.highlightedMessageId).toBe(trigger.id);
    expect(document.activeElement).toBe(screen.getByText(trigger.content));
  });

  it("回底按钮挤小列表时重新对准被裁的原消息，用户开始翻阅后不再跟随", () => {
    let resize!: ResizeObserverCallback;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = callback;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    render(<Harness snapshot={[trigger]} />);
    const target = screen.getByText(trigger.content);
    const list = target.parentElement!;
    let height = 115;
    Object.defineProperty(list, "clientHeight", { get: () => height });
    list.getBoundingClientRect = () => new DOMRect(0, 85, 720, height);
    target.getBoundingClientRect = () => new DOMRect(0, 115, 710, 54.5);
    act(() => jump.jumpToMessage(trigger.id));
    expect(observe).toHaveBeenCalledWith(list);
    const before = scrollIntoView.mock.calls.length;
    const notify = () => act(() => resize([], {} as ResizeObserver));
    notify();
    height = 100;
    notify();
    expect(scrollIntoView).toHaveBeenCalledTimes(before);
    height = 67;
    notify();
    expect(scrollIntoView).toHaveBeenCalledTimes(before + 1);
    expect(scrollIntoView.mock.instances.at(-1)).toBe(target);
    fireEvent.wheel(list);
    expect(disconnect).toHaveBeenCalled();
  });

  it("原文居中会被顶部提醒遮住时贴下沿，提醒在成员栏时仍居中", () => {
    const { container } = render(
      <div className="workspace">
        <Harness snapshot={[trigger]} />
        <div className="corner-dock-anchor">
          <div className="attention-toasts" />
        </div>
      </div>,
    );
    const message = screen.getByText(trigger.content);
    const list = message.parentElement!;
    list.getBoundingClientRect = () => new DOMRect(0, 85, 720, 67);
    message.getBoundingClientRect = () => new DOMRect(4, 91, 712, 55);
    const body = document.createElement("div");
    body.className = "message-body";
    body.getBoundingClientRect = () => new DOMRect(52, 119, 650, 25);
    message.append(body);
    let left = 252;
    container.querySelector(".attention-toasts")!.getBoundingClientRect = () =>
      new DOMRect(left, 85, 456, 36);
    act(() => jump.jumpToMessage(trigger.id));
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "end", behavior: "smooth" });
    left = 730;
    act(() => jump.jumpToMessage(trigger.id));
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "smooth" });
  });

  it("keeps options centered through delayed layout and stops tracking on user input", async () => {
    let resize!: ResizeObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    render(<Harness snapshot={[trigger, question]} />);
    act(() => jump.locateAttention(invocation));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    const before = scrollIntoView.mock.calls.length;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollIntoView.mock.calls.length).toBe(before + 1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "auto" });
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(disconnect).toHaveBeenCalled();
  });

  it("expands an old topic and centers the options without taking keyboard focus", async () => {
    const snapshot = [
      trigger,
      question,
      message(21, { kind: "topic" }),
      ...Array.from({ length: 40 }, (_, index) => message(30 + index)),
    ];
    render(<Harness snapshot={snapshot} />);
    const focus = screen.getByRole("button", { name: "保持焦点" });
    focus.focus();
    expect(screen.queryByText(question.content)).toBeNull();
    act(() => jump.locateAttention(invocation));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(scrollIntoView.mock.instances.at(-1)).toBe(
      screen.getByRole("button", { name: "选项" }).parentElement,
    );
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
    expect(document.activeElement).toBe(focus);
    expect(fetch).not.toHaveBeenCalled();
    vi.useFakeTimers();
    act(() => jump.setHighlightedMessageId(undefined));
    act(() => jump.setHighlightedMessageId(question.id));
    act(() => vi.advanceTimersByTime(2300));
    expect(jump.highlightedMessageId).toBeUndefined();
  });

  it("waits for the destination snapshot, even when an unrelated message arrives first", async () => {
    const view = render(
      <Harness snapshot={[message(1, { roomId: "general" })]} roomId="general" />,
    );
    act(() => jump.locateAttention(invocation, trigger.seq));
    expect(fetch).not.toHaveBeenCalled();
    view.rerender(<Harness snapshot={[message(100)]} roomId="other" ready={false} />);
    expect(fetch).not.toHaveBeenCalled();
    view.rerender(<Harness snapshot={[trigger, question]} roomId="other" />);
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads an older question by the trigger sequence and picks the latest non-recalled question", async () => {
    const newer = message(25, { kind: "question", parentMessageId: trigger.id });
    const recalled = message(26, { kind: "question", parentMessageId: trigger.id, deletedAt: at });
    vi.mocked(fetch)
      .mockResolvedValueOnce(respond([trigger, question], 200))
      .mockResolvedValueOnce(respond([newer, recalled, message(200)], 200));
    render(<Harness snapshot={[message(200)]} />);
    act(() => jump.locateAttention(invocation, trigger.seq));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(newer.id));
    expect(vi.mocked(fetch).mock.calls[0]![0]).toContain(
      "/api/rooms/other/messages?afterSeq=9&limit=500",
    );
    expect(vi.mocked(fetch).mock.calls[1]![0]).toContain("afterSeq=20");
    expect(latestMessages.some((item) => item.id === question.id)).toBe(true);
  });

  it("resolves an unloaded trigger by ID before using the existing sequence context", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respond([trigger, question, message(200)], 200));
    render(<Harness snapshot={[message(200)]} />);
    act(() => jump.locateProgress({ messageId: trigger.id, invocation }));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(vi.mocked(fetch).mock.calls[0]![0]).toContain(`messageId=${trigger.id}&limit=500`);
  });

  it("jumps to the question recorded on the invocation when it is loaded, without fetching", async () => {
    const newer = message(25, { kind: "question", parentMessageId: trigger.id });
    render(<Harness snapshot={[trigger, question, newer]} />);
    act(() =>
      jump.locateAttention({ ...invocation, questionMessageId: question.id, questionSeq: 20 }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads an unloaded recorded question from its own sequence instead of paging from the trigger", async () => {
    const loaded = message(200);
    vi.mocked(fetch).mockResolvedValueOnce(
      respond([question, message(21), loaded, message(300)], 300),
    );
    render(<Harness snapshot={[loaded, message(300)]} />);
    act(() =>
      jump.locateAttention({ ...invocation, questionMessageId: question.id, questionSeq: 20 }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(question.id));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toContain(
      "/api/rooms/other/messages?afterSeq=19&limit=100",
    );
    // 取回的这一页已经接上已载入的最早一条，列表里不留空档
    expect(latestMessages.map((item) => item.seq)).toEqual([20, 21, 200, 300]);
  });

  it.each([true, false])(
    "从等你回答跳到调研卡时一并载入前面的分析（卡已载入 %s）",
    async (loaded) => {
      const reply = message(19, { parentMessageId: trigger.id });
      const card = { ...question, replyToMessageId: reply.id };
      const newer = message(21);
      vi.mocked(fetch).mockImplementation(async (url) => {
        const query = new URL(String(url), "http://localhost").searchParams;
        const before = query.get("beforeSeq");
        const items = [reply, card, newer].filter((item) =>
          before ? item.seq < Number(before) : item.seq > Number(query.get("afterSeq")),
        );
        return respond(items.slice(0, Number(query.get("limit"))), 21);
      });
      render(<Harness snapshot={loaded ? [card, newer] : [newer]} firstSeq={1} />);
      act(() =>
        jump.locateAttention({
          ...invocation,
          questionMessageId: card.id,
          questionSeq: card.seq,
          replyMessageId: reply.id,
        }),
      );
      await waitFor(() => expect(jump.highlightedMessageId).toBe(card.id));
      expect(latestMessages.map((item) => item.id)).toEqual([reply.id, card.id, newer.id]);
      expect(fetch).toHaveBeenCalledTimes(loaded ? 1 : 2);
    },
  );

  it("falls back to the trigger when the recorded question was recalled", async () => {
    render(<Harness snapshot={[trigger, { ...question, deletedAt: at }]} />);
    vi.mocked(fetch).mockResolvedValue(respond([trigger, { ...question, deletedAt: at }], 20));
    act(() =>
      jump.locateAttention({ ...invocation, questionMessageId: question.id, questionSeq: 20 }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
  });

  it("falls back rather than selecting an unproven old question after the context limit", async () => {
    vi.mocked(fetch).mockImplementation(async () => respond([trigger, question], 10000));
    render(<Harness snapshot={[trigger]} />);
    act(() => jump.locateAttention(invocation));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it("falls back to the trigger when every matching question was recalled", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(respond([trigger, { ...question, deletedAt: at }], 20));
    render(<Harness snapshot={[trigger, { ...question, deletedAt: at }]} />);
    act(() => jump.locateAttention(invocation));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
    expect(screen.queryByRole("button", { name: "选项" })).toBeNull();
  });

  it.each(["blocked", "failed"] as const)(
    "keeps %s actions on the trigger card",
    async (status) => {
      render(<Harness snapshot={[trigger, question]} />);
      act(() => jump.locateAttention({ ...invocation, status }));
      await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("跨房间点等你决定的提醒：补拉长委派后对准指定任务的按钮，普通跳转仍对准消息", async () => {
    const view = render(<Harness snapshot={[]} roomId="general" />);
    act(() =>
      jump.locateAttention({
        ...invocation,
        status: "timed_out",
        detailText: { key: "bridge.crashedMidTurn" },
      }),
    );
    const recent = Array.from({ length: 30 }, (_, index) => message(trigger.seq + 1 + index));
    vi.mocked(fetch).mockImplementation(async () => respond([trigger]));
    view.rerender(<Harness snapshot={recent} />);
    await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
    expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByText("继续或忽略"));
    act(() => jump.jumpToMessage(trigger.id));
    expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByText(trigger.content));
  });

  it.each([false, true])(
    "定位待决定的操作行时保留补拉期间的焦点选择（转到输入框：%s）",
    async (moved) => {
      render(<Harness snapshot={[message(trigger.seq + 1)]} />);
      const finish = delayNextPage();
      act(() =>
        jump.locateAttention(
          { ...invocation, status: "timed_out", detailText: { key: "bridge.crashedMidTurn" } },
          undefined,
          { focus: true },
        ),
      );
      const composer = screen.getByRole("textbox");
      if (moved) composer.focus();
      vi.mocked(fetch).mockImplementation(async () => respond([trigger]));
      finish(respond([trigger]));
      await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
      expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByText("继续或忽略"));
      expect(document.activeElement).toBe(moved ? composer : screen.getByText(trigger.content));
    },
  );

  it("loads an unseen result instead of its trigger, and falls back if the result is recalled", async () => {
    const reply = message(30);
    let current: ChatMessage = reply;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      if (query.get("messageId") === reply.id) return respond([current], 200);
      return respond(query.get("afterSeq") === "29" ? [current] : [trigger], 200);
    });
    const view = render(<Harness snapshot={[trigger]} />);
    act(() =>
      jump.locateAttention({ ...invocation, status: "completed", replyMessageId: reply.id }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(reply.id));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      `/api/rooms/other/messages?messageId=${reply.id}&limit=1`,
      "/api/rooms/other/messages?afterSeq=29&limit=100",
    ]);
    current = { ...reply, deletedAt: at };
    view.rerender(<Harness snapshot={[trigger, current]} />);
    act(() =>
      jump.locateAttention({
        ...invocation,
        status: "completed",
        replyMessageId: reply.id,
      }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(trigger.id));
  });

  it("提醒指着很久以前的结果：只取它附近的，和最近的消息之间记下断档，不往后一路补", async () => {
    const history = Array.from({ length: 900 }, (_, index) => message(index + 1));
    const reply = history[299]!;
    const loaded = message(1000);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      if (query.get("messageId")) return respond([reply], 1000);
      const before = query.get("beforeSeq");
      const rows = before
        ? history.filter((item) => item.seq < Number(before)).slice(-Number(query.get("limit")))
        : [...history, loaded]
            .filter((item) => item.seq > Number(query.get("afterSeq")))
            .slice(0, Number(query.get("limit")));
      return respond(rows, 1000);
    });
    render(<Harness snapshot={[loaded]} firstSeq={1} />);
    act(() =>
      jump.locateAttention({ ...invocation, status: "completed", replyMessageId: reply.id }),
    );
    await waitFor(() => expect(jump.highlightedMessageId).toBe(reply.id));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      `/api/rooms/other/messages?messageId=${reply.id}&limit=1`,
      "/api/rooms/other/messages?beforeSeq=300&limit=50",
      "/api/rooms/other/messages?afterSeq=299&limit=100",
    ]);
    expect(latestMessages.map((item) => item.seq)).toEqual([
      ...Array.from({ length: 150 }, (_, index) => index + 250),
      1000,
    ]);
    expect([...latestGaps]).toEqual([["main", [399]]]);
    // 只挂目标附近一段，断档后面那条不会接着画出来
    expect(document.querySelectorAll("article")).toHaveLength(70);
    expect(screen.queryByText("消息 1000")).toBeNull();
  });

  it("does not merge or scroll stale results after switching rooms", async () => {
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(<Harness snapshot={[message(200)]} />);
    act(() => jump.locateAttention(invocation, trigger.seq));
    view.rerender(<Harness snapshot={[message(1, { roomId: "general" })]} roomId="general" />);
    await act(async () => finish(respond([trigger, question], 20)));
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(latestMessages.some((item) => item.id === question.id)).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("locating an old message", () => {
  it("目标再远也只取它前后各一页，只挂几十条，直接定位", async () => {
    // 以前会从目标一路补到已载入的最早一条，再全部挂上滚过去：离得远时整个页面卡死好几秒
    const history = Array.from({ length: 5500 }, (_, index) => message(index + 1));
    const recent = Array.from({ length: 100 }, (_, index) => message(index + 9901));
    const target = history[999]!;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      const limit = Number(query.get("limit"));
      const before = query.get("beforeSeq");
      const rows = [...history, ...recent];
      return respond(
        before
          ? rows.filter((item) => item.seq < Number(before)).slice(-limit)
          : rows.filter((item) => item.seq > Number(query.get("afterSeq"))).slice(0, limit),
        10000,
      );
    });
    render(<Harness snapshot={recent} firstSeq={1} />);
    await act(async () => jump.locateMessage({ messageId: target.id, messageSeq: target.seq }));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(target.id));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      "/api/rooms/other/messages?beforeSeq=1000&limit=50",
      "/api/rooms/other/messages?afterSeq=999&limit=100",
    ]);
    expect([...latestGaps]).toEqual([["main", [1099]]]);
    expect(latestMessages).toHaveLength(250);
    expect(document.querySelectorAll("article")).toHaveLength(70);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "instant" });

    // 就在这一段里的另一条：不再请求、不换内容，照常平滑滚过去
    scrollIntoView.mockClear();
    act(() => jump.jumpToMessage(history[1009]!.id));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(history[1009]!.id));
    expect(document.querySelectorAll("article")).toHaveLength(70);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });

    // 再跳到更早的地方：换成那一段来看，之前取回的旧段留着，再跳回去不用重新取
    await act(async () => jump.locateMessage({ messageId: history[499]!.id, messageSeq: 500 }));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(history[499]!.id));
    expect([...latestGaps]).toEqual([["main", [599, 1099]]]);
    expect(latestMessages).toHaveLength(400);
    expect(document.querySelectorAll("article")).toHaveLength(70);
    await act(async () => jump.locateMessage({ messageId: target.id, messageSeq: target.seq }));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(target.id));
    expect(document.querySelectorAll("article")).toHaveLength(70);
    expect(screen.queryByText("消息 500")).toBeNull();

    // 从旧段跳回最近的一条：列表换回最近那段，也是直接定位
    scrollIntoView.mockClear();
    act(() => jump.jumpToMessage(recent[90]!.id));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(recent[90]!.id));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
    expect(screen.queryByText("消息 500")).toBeNull();
    expect(screen.getByText("消息 10000")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("直接定位后正文才排好：当场对准，不等下一帧；用户一动就不再跟", async () => {
    let resize!: ResizeObserverCallback;
    const observed: Element[] = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = callback;
        }
        observe = (target: Element) => observed.push(target);
        disconnect = disconnect;
      },
    );
    const nextFrame = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", nextFrame);
    const history = Array.from({ length: 400 }, (_, index) => message(index + 1));
    render(<Harness snapshot={history} />);
    act(() => jump.jumpToMessage(history[99]!.id));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(history[99]!.id));
    const target = screen.getByText("消息 100");
    expect(observed).toContain(target);
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
      top: -40,
      bottom: 1500,
      height: 1540,
    } as DOMRect);
    scrollIntoView.mockClear();
    nextFrame.mockClear();
    act(() => resize([], {} as ResizeObserver));
    expect(scrollIntoView.mock.calls).toEqual([[{ block: "center", behavior: "instant" }]]);
    expect(nextFrame).not.toHaveBeenCalled();
    // 在输入框里打字不滚动列表，接着对准
    disconnect.mockClear();
    const input = document.body.appendChild(document.createElement("textarea"));
    fireEvent.keyDown(input, { key: "a" });
    input.remove();
    expect(disconnect).not.toHaveBeenCalled();
    fireEvent.wheel(target);
    expect(disconnect).toHaveBeenCalled();
  });

  it.each(["立即排版", "交接时排版", "主动滚动", "回到最新"])(
    "附近二跳后正文挤走目标：%s",
    (mode) => {
      vi.useFakeTimers();
      let resize!: ResizeObserverCallback;
      const observe = vi.fn();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: ResizeObserverCallback) {
            resize = callback;
          }
          observe = observe;
          disconnect = vi.fn();
        },
      );
      const history = Array.from({ length: 400 }, (_, index) => message(index + 1));
      render(<Harness snapshot={history} />);
      act(() => jump.jumpToMessage(history[193]!.id));
      const target = screen.getByText("消息 201");
      const list = target.parentElement!;
      Object.defineProperty(list, "clientHeight", { value: 600 });
      let height = 4000;
      Object.defineProperty(list, "scrollHeight", { get: () => height });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
      target.getBoundingClientRect = () => new DOMRect(0, 4200 - height, 800, 70);
      act(() => jump.jumpToMessage(history[200]!.id));
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "smooth" });
      scrollIntoView.mockClear();
      act(() => resize([], {} as ResizeObserver));
      expect(scrollIntoView).not.toHaveBeenCalled();
      if (mode === "主动滚动") fireEvent.wheel(list);
      if (mode === "回到最新") nearBottomRef.current = true;
      height += 500;
      if (mode === "立即排版" || mode === "回到最新") act(() => resize([], {} as ResizeObserver));
      if (mode !== "立即排版") act(() => vi.advanceTimersByTime(2200));
      if (mode === "主动滚动" || mode === "回到最新") {
        expect(scrollIntoView).not.toHaveBeenCalled();
        expect(holdTarget).not.toHaveBeenCalled();
      } else {
        expect(observe).toHaveBeenCalledWith(target);
        expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "center", behavior: "instant" });
      }
    },
  );

  it("高亮结束后接着停在目标上；高亮期间自己滚动过就不停", async () => {
    vi.useFakeTimers();
    const history = Array.from({ length: 400 }, (_, index) => message(index + 1));
    render(<Harness snapshot={history} />);
    const target = history[99]!.id;
    act(() => jump.jumpToMessage(target));
    act(() => vi.advanceTimersByTime(2300));
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(holdTarget.mock.calls).toEqual([[target]]);
    act(() => jump.jumpToMessage(target));
    fireEvent.wheel(screen.getByText("消息 100"));
    act(() => vi.advanceTimersByTime(2300));
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(holdTarget).toHaveBeenCalledTimes(1);
  });

  it("旧服务端不认 beforeSeq：只往后取一页，不拿它从头给的那页当目标之前的", async () => {
    const history = Array.from({ length: 900 }, (_, index) => message(index + 1));
    vi.mocked(fetch).mockImplementation(async (input) => {
      const after = Number(new URL(String(input), "http://hive.test").searchParams.get("afterSeq"));
      return respond(history.slice(after, after + 100), 2000);
    });
    render(<Harness snapshot={[message(2000)]} />);
    await act(async () => jump.locateMessage({ messageId: history[299]!.id, messageSeq: 300 }));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(history[299]!.id));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      "/api/rooms/other/messages?afterSeq=299&limit=100",
    ]);
    expect([...latestGaps]).toEqual([["main", [399]]]);
  });

  it("jumps to a mention newer than the cached messages of a room switched back to, filling the gap", async () => {
    // 切回有缓存的房间（本机的、别人的都一样）：缓存停在 5，后来 @ 你的是 6，之后又来了 15 条。
    // 快照、补拉还没回来时就要跳：以前只往更早的方向补，判成「已经不在了」
    const cached = Array.from({ length: 5 }, (_, index) => message(index + 1));
    const mention = message(6, { content: "@rd 看这里" });
    const later = Array.from({ length: 15 }, (_, index) => message(index + 7));
    const server = [...cached, mention, ...later];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const after = Number(new URL(String(input), "http://hive.test").searchParams.get("afterSeq"));
      return respond(
        server.filter((item) => item.seq > after),
        21,
      );
    });
    const view = render(
      <Harness snapshot={[message(1, { roomId: "general" })]} roomId="general" />,
    );
    act(() => jump.setCrossRoomJump({ roomId: "other", messageId: mention.id, messageSeq: 6 }));
    view.rerender(<Harness snapshot={cached} roomId="other" />);
    await waitFor(() => expect(jump.highlightedMessageId).toBe(mention.id));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      "/api/rooms/other/messages?afterSeq=5&limit=500",
    ]);
    expect(setGotoNotice).not.toHaveBeenCalled();
    expect(latestMessages.map((item) => item.seq)).toEqual(server.map((item) => item.seq));
  });

  it("keeps paging forward to a newer target and says it is gone when it was recalled", async () => {
    const cached = [message(1)];
    const newer = Array.from({ length: 700 }, (_, index) => message(index + 2));
    const target = newer[600]!;
    const server = newer.filter((item) => item.id !== target.id);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const after = Number(new URL(String(input), "http://hive.test").searchParams.get("afterSeq"));
      return respond(server.filter((item) => item.seq > after).slice(0, 500), 701);
    });
    render(<Harness snapshot={cached} />);
    await act(async () => jump.locateMessage({ messageId: target.id, messageSeq: target.seq }));
    // 第一页到 501，没到目标 602，再取一页；第二页越过了它还没有，就是不在了，不再往后取
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      "/api/rooms/other/messages?afterSeq=1&limit=500",
      "/api/rooms/other/messages?afterSeq=501&limit=500",
    ]);
    expect(setGotoNotice).toHaveBeenCalledWith("这条消息已经不在了，可能被撤回或房间被清空。");
    expect(jump.highlightedMessageId).toBeUndefined();
  });
});

describe("reading an old segment", () => {
  it("先往上翻、再展开过程、接上最近的消息：不折叠正在读的更早话题，回到最新还是原来的条数", () => {
    const history = Array.from({ length: 540 }, (_, index) =>
      message(index + 1, [180, 280, 483].includes(index + 1) ? { kind: "topic" } : {}),
    );
    const old = history.slice(150, 300);
    const recent = history.slice(440);
    const { result, rerender } = renderHook(
      (props: { messages: ChatMessage[]; gaps?: number[] }) => useMessageWindow(props),
      { initialProps: { messages: [...old, ...recent], gaps: [300] } },
    );
    const shown = () => result.current.timeline.map((entry) => entry.message.seq);
    const latest = shown();
    act(() => void result.current.readAround(history[200]!.id));
    expect(shown()[0]).toBeLessThan(201);
    act(() => result.current.setVisibleLimit((limit) => limit + 100));
    const first = shown()[0];
    act(() => result.current.holdWindow());
    expect(shown()[0]).toBe(first);
    for (let count = 0; result.current.loadNewer && count < 10; count += 1)
      act(() => result.current.loadNewer!());
    expect(result.current.detachedAt).toBe(300);
    // 接上了最近的一段
    rerender({ messages: history.slice(150), gaps: [] });
    act(() => result.current.extendWindow());
    act(() => result.current.extendWindow());
    act(() => result.current.extendWindow());
    expect(result.current.detachedAt).toBeUndefined();
    expect(result.current.earlierTopicCount).toBe(0);
    expect(shown()).toEqual(Array.from({ length: 540 - first! + 1 }, (_, index) => first! + index));
    act(() => result.current.releaseWindow());
    expect(shown()).toEqual(latest);
  });

  it("旧数据没记下提问的位置，子会话又一条都没载入：最近的一页一起取回，中间记下断档", async () => {
    const sessionId = "session-a";
    const history = Array.from({ length: 900 }, (_, index) =>
      message(index + 1, {
        sessionId,
        ...(index + 1 === 180 && { id: trigger.id }),
        ...(index + 1 === 337 && { kind: "question", parentMessageId: trigger.id }),
      }),
    );
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      const limit = Number(query.get("limit"));
      const before = query.get("beforeSeq");
      return respond(
        before
          ? history.filter((item) => item.seq < Number(before)).slice(-limit)
          : history.filter((item) => item.seq > Number(query.get("afterSeq"))).slice(0, limit),
        900,
      );
    });
    render(<Harness snapshot={[]} sessionId={sessionId} firstSeq={1} />);
    act(() => jump.locateAttention({ ...invocation, sessionId }, 180));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(history[336]!.id));
    expect([...latestGaps]).toEqual([[sessionId, [436]]]);
    expect(latestMessages.at(-1)?.seq).toBe(900);
    expect(latestMessages).toHaveLength(250);
  });

  it("等目标附近的消息时它被撤回或清理了：不显示原文，清理掉的写明原因", async () => {
    const history = Array.from({ length: 900 }, (_, index) => message(index + 1));
    const target = history[199]!;
    for (const change of ["recall", "prune"] as const) {
      const finish = delayNextPage();
      const view = render(<Harness snapshot={[message(1000)]} />);
      act(() => void jump.locateMessage({ messageId: target.id, messageSeq: 200 }));
      if (change === "recall") changes.record({ ...target, content: "", deletedAt: at });
      else changes.prune([200, 201]);
      await act(async () => finish(respond(history.slice(199, 299), 1000)));
      expect(screen.queryByText(target.content)).toBeNull();
      if (change === "recall") {
        await waitFor(() => expect(jump.highlightedMessageId).toBe(target.id));
        expect(latestMessages[0]?.deletedAt).toBe(at);
      } else {
        expect(setGotoNotice).toHaveBeenCalledWith("这条消息已经不在了，可能被撤回或房间被清空。");
        expect(latestMessages).toHaveLength(1);
      }
      view.unmount();
    }
  });
});

describe("locating an agent's latest message", () => {
  it("jumps immediately without fetching when the agent's latest message is already loaded", async () => {
    const first = message(10, { senderName: "helper", content: "第一条" });
    const second = message(12, { senderName: "helper", content: "最新一条" });
    const receipt = message(13, { senderName: "helper", kind: "receipt", content: "回执" });
    render(<Harness snapshot={[first, second, receipt]} />);

    await act(async () =>
      jump.locateLatestBySender("helper", { roomFirstSeq: 1, roomLatestSeq: 13 }),
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(jump.highlightedMessageId).toBe(second.id);
  });

  it("queries /api/search and fills history when the latest message predates loaded snapshot", async () => {
    const oldReply = message(5, { senderName: "codex", content: "早前的分析" });
    const bridge = message(6, { senderName: "helper", content: "中间消息" });
    const recent = message(7, { senderName: "helper", content: "当前最新" });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input), "http://hive.test");
      if (url.pathname === "/api/search") {
        expect(url.searchParams.get("roomId")).toBe("other");
        expect(url.searchParams.get("sender")).toBe("codex");
        return new Response(JSON.stringify({ messages: [oldReply], hasMore: false }), {
          status: 200,
        });
      }
      return respond([oldReply, bridge, recent], 7);
    });
    render(<Harness snapshot={[recent]} />);

    await act(async () =>
      jump.locateLatestBySender("codex", { roomFirstSeq: 1, roomLatestSeq: 7 }),
    );

    await waitFor(() => expect(jump.highlightedMessageId).toBe(oldReply.id));
    expect(latestMessages.map((item) => item.seq)).toEqual([5, 6, 7]);
  });

  it("skips network requests when all room messages are already loaded and reports no message", async () => {
    const onlyOther = message(1, { senderName: "helper" });
    render(<Harness snapshot={[onlyOther]} />);

    await act(async () =>
      jump.locateLatestBySender("silent-bot", { roomFirstSeq: 1, roomLatestSeq: 1 }),
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(setGotoNotice).toHaveBeenCalledWith("@silent-bot 在这个房间还没有发过消息。");
  });

  it("checks current session first and switches session when agent only spoke elsewhere", async () => {
    const subId = "00000000-0000-4000-8000-0000000000a1";
    const subMsg = message(8, { senderName: "codex", sessionId: subId, content: "子会话里的结论" });
    const mainMsg = message(9, { senderName: "helper", content: "主对话里的消息" });
    const switchSession = vi.fn();
    let currentSession: string | undefined = undefined;
    const view = render(
      <Harness
        snapshot={[subMsg, mainMsg]}
        sessionId={currentSession}
        switchSession={(next) => {
          switchSession(next);
          currentSession = next;
          view.rerender(
            <Harness
              snapshot={[subMsg, mainMsg]}
              sessionId={currentSession}
              switchSession={switchSession}
            />,
          );
        }}
      />,
    );
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [subMsg], hasMore: false }), { status: 200 }),
    );

    await act(async () =>
      jump.locateLatestBySender("codex", {
        hasSessions: true,
        sessionFirstSeq: 9,
        roomFirstSeq: 8,
        roomLatestSeq: 9,
      }),
    );

    expect(switchSession).toHaveBeenCalledWith(subId);
    await waitFor(() => expect(jump.highlightedMessageId).toBe(subMsg.id));
  });

  it("cancels an in-flight latest-message search when a newer navigation starts", async () => {
    const recent = message(20, { senderName: "helper" });
    const oldA = message(3, { senderName: "bot-a" });
    render(<Harness snapshot={[recent]} />);
    const finishSearch = delayNextPage();

    let pending!: Promise<void>;
    act(() => {
      pending = jump.locateLatestBySender("bot-a", { roomFirstSeq: 1, roomLatestSeq: 20 });
    });
    act(() => jump.jumpToMessage(recent.id));
    await act(async () => {
      finishSearch(
        new Response(JSON.stringify({ messages: [oldA], hasMore: false }), { status: 200 }),
      );
      await pending;
    });

    expect(jump.highlightedMessageId).toBe(recent.id);
    expect(latestMessages).toEqual([recent]);
    expect(setError).not.toHaveBeenCalled();
  });

  it("stays local in remote read-only rooms and reports unloaded-history notice when missing", async () => {
    const recent = message(50, { senderName: "helper" });
    render(<Harness snapshot={[recent]} />);

    await act(async () =>
      jump.locateLatestBySender("distant-bot", {
        remote: true,
        roomFirstSeq: 1,
        roomLatestSeq: 50,
      }),
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(setGotoNotice).toHaveBeenCalledWith("@distant-bot 在已加载的消息里还没有发过消息。");
  });

  it("does not silently dead-click in remote read-only rooms without switchSession when agent only spoke in a sub-session", async () => {
    const subId = "00000000-0000-4000-8000-0000000000a1";
    const subMsg = message(8, { senderName: "codex", sessionId: subId, content: "子会话发言" });
    const mainMsg = message(9, { senderName: "helper", content: "主对话发言" });
    render(<Harness snapshot={[subMsg, mainMsg]} />);

    await act(async () =>
      jump.locateLatestBySender("codex", {
        remote: true,
        hasSessions: true,
        roomFirstSeq: 1,
        roomLatestSeq: 9,
      }),
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(jump.pendingJumpId).toBeUndefined();
    expect(setGotoNotice).toHaveBeenCalledWith("@codex 在已加载的消息里还没有发过消息。");
  });

  it("ignores cross-session search hits when switchSession is unavailable", async () => {
    const subId = "00000000-0000-4000-8000-0000000000a1";
    const subMsg = message(2, {
      senderName: "codex",
      sessionId: subId,
      content: "旧服务端跨会话结果",
    });
    const mainMsg = message(20, { senderName: "helper", content: "主对话发言" });
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [subMsg], hasMore: false }), { status: 200 }),
    );
    render(<Harness snapshot={[mainMsg]} />);

    await act(async () =>
      jump.locateLatestBySender("codex", {
        hasSessions: true,
        roomFirstSeq: 1,
        roomLatestSeq: 20,
      }),
    );

    expect(jump.highlightedMessageId).toBeUndefined();
    expect(setGotoNotice).toHaveBeenCalledWith("@codex 在这个房间还没有发过消息。");
  });

  it("does not jump to a stale cached cross-session message recalled while /api/search is in flight", async () => {
    const subId = "00000000-0000-4000-8000-0000000000a1";
    const subMsg = message(8, { senderName: "codex", sessionId: subId, content: "即将撤回" });
    const mainMsg = message(9, { senderName: "helper", content: "主对话" });
    const switchSession = vi.fn();
    const view = render(<Harness snapshot={[subMsg, mainMsg]} switchSession={switchSession} />);
    const finishSearch = delayNextPage();

    let pending!: Promise<void>;
    act(() => {
      pending = jump.locateLatestBySender("codex", {
        hasSessions: true,
        sessionFirstSeq: 9,
        roomFirstSeq: 8,
        roomLatestSeq: 9,
      });
    });

    // 请求期间该子会话消息被撤回，快照更新带 deletedAt 且服务端搜索返回空
    view.rerender(
      <Harness
        snapshot={[{ ...subMsg, content: "", deletedAt: at }, mainMsg]}
        switchSession={switchSession}
      />,
    );
    await act(async () => {
      finishSearch(new Response(JSON.stringify({ messages: [], hasMore: false }), { status: 200 }));
      await pending;
    });

    expect(switchSession).not.toHaveBeenCalled();
    expect(jump.highlightedMessageId).toBeUndefined();
    expect(setGotoNotice).toHaveBeenCalledWith("@codex 在这个房间还没有发过消息。");
  });

  it("aborts an in-flight search when a subsequent click enters the local !needServer notice branch", async () => {
    const recent = message(20, { senderName: "helper" });
    const oldA = message(3, { senderName: "bot-a" });
    let capturedSignal: AbortSignal | undefined;
    let finishSearch!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce((_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        finishSearch = resolve;
      });
    });
    render(<Harness snapshot={[recent]} />);

    let pending!: Promise<void>;
    act(() => {
      pending = jump.locateLatestBySender("bot-a", { roomFirstSeq: 1, roomLatestSeq: 20 });
    });
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () =>
      jump.locateLatestBySender("quiet-bot", { roomFirstSeq: 20, roomLatestSeq: 20 }),
    );
    expect(capturedSignal?.aborted).toBe(true);
    expect(setGotoNotice).toHaveBeenCalledWith("@quiet-bot 在这个房间还没有发过消息。");

    await act(async () => {
      finishSearch(
        new Response(JSON.stringify({ messages: [oldA], hasMore: false }), { status: 200 }),
      );
      await pending;
    });

    expect(jump.highlightedMessageId).toBeUndefined();
    expect(latestMessages).toEqual([recent]);
  });

  it("treats roomFirstSeq === 0 with no messages as an empty room even when roomLatestSeq is non-zero", async () => {
    render(<Harness snapshot={[]} />);

    await act(async () =>
      jump.locateLatestBySender("ghost-bot", {
        remote: true,
        roomFirstSeq: 0,
        roomLatestSeq: 50,
      }),
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(setGotoNotice).toHaveBeenCalledWith("@ghost-bot 在这个房间还没有发过消息。");
  });
});

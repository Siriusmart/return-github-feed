// @vitest-environment jsdom
import { useRef, useState, type ComponentProps, type ReactNode } from "react";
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
import type { ChatMessage, MetaResponse } from "@superhive/protocol";
import { foldExpanded, foldSummary, foldTimeline, windowStart } from "./chatter-fold";
import { buildTimeline } from "./timeline";
import { MessageList } from "./message-list";
import { useMessageJump, useMessageWindow } from "./use-message-timeline";
import { NO_GAPS } from "./history-gap";
import { MessageChanges } from "./message-changes";
import { useMessageScroll, type MessageScroll } from "./use-message-scroll";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./message-markdown-lazy", () => ({
  MessageMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

let seq = 0;
const base = Date.parse("2026-12-05T06:00:00.000Z");
function say(
  senderName: string,
  content: string,
  extra: Partial<ChatMessage> & { chatter?: boolean } = {},
): ChatMessage {
  seq += 1;
  const { chatter, ...rest } = extra;
  return {
    id: `m-${seq}`,
    roomId: "zai",
    seq,
    senderId: `u-${senderName}`,
    senderName,
    senderType: "human",
    content,
    mentions: [],
    traceId: `t-${seq}`,
    hopCount: 0,
    createdAt: new Date(base + seq * 60_000).toISOString(),
    ...(chatter ? { via: { channel: "feishu" as const, passive: true, chatter: true } } : {}),
    ...rest,
  };
}
const chat = (name: string, content: string, extra: Partial<ChatMessage> = {}) =>
  say(name, content, { ...extra, chatter: true });

beforeEach(() => {
  seq = 0;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("foldTimeline", () => {
  it("连续的闲聊并成一段，被不折叠的消息隔开就分成两段", () => {
    const messages = [
      chat("张三", "中午吃啥"),
      chat("李四", "食堂"),
      say("rd", "下午两点开会", { via: { channel: "feishu", passive: true } }),
      chat("王五", "收到"),
      say("李四", "@rd 看下", { via: { channel: "feishu", passive: true } }),
      say("helper", "好的", { senderType: "agent" }),
      chat("张三", "哈哈"),
      chat("张三", "笑死"),
    ];
    const items = foldTimeline(buildTimeline(messages));
    expect(items.map((item) => (item.type === "fold" ? item.ids : item.entry.message.id))).toEqual([
      ["m-1", "m-2"],
      "m-3",
      ["m-4"],
      "m-5",
      "m-6",
      ["m-7", "m-8"],
    ]);
    expect(items[0]).toMatchObject({ type: "fold", key: "m-1" });
  });

  it("跨天、撤回的不并进同一段", () => {
    // 按本地时间造：测试机在哪个时区都是前一天深夜、第二天早上
    const local = (day: number, hour: number, minute: number) =>
      new Date(2026, 11, day, hour, minute).toISOString();
    const first = chat("张三", "晚安", { createdAt: local(4, 23, 50) });
    const next = chat("李四", "早", { createdAt: local(5, 9, 0) });
    const recalled = chat("李四", "", { createdAt: local(5, 9, 1), deletedAt: local(5, 9, 2) });
    const after = chat("王五", "早上好", { createdAt: local(5, 9, 3) });
    const items = foldTimeline(buildTimeline([first, next, recalled, after]));
    expect(items.map((item) => item.type)).toEqual(["fold", "fold", "entry", "fold"]);
  });

  it("段里任何一条记着展开就算展开", () => {
    expect(foldExpanded({ ids: ["a", "b"] }, new Set(["b"]))).toBe(true);
    expect(foldExpanded({ ids: ["a", "b"] }, new Set(["c"]))).toBe(false);
  });

  it("折叠行的摘要：条数、按出现先后的前两个名字、人数和起止时间", () => {
    const entries = buildTimeline([
      chat("张三", "1"),
      chat("李四", "2"),
      chat("张三", "3"),
      chat("王五", "4"),
    ]);
    expect(foldSummary(entries)).toEqual({
      count: 4,
      names: ["张三", "李四"],
      people: 3,
      from: entries[0]!.message.createdAt,
      to: entries[3]!.message.createdAt,
    });
  });
});

describe("windowStart", () => {
  it("一段闲聊只算一行：最近 25 条全是闲聊时，窗口照样露出前面的正经消息", () => {
    const talk = Array.from({ length: 30 }, (_, index) => say("rd", `讨论 ${index}`));
    const flood = Array.from({ length: 60 }, (_, index) => chat("张三", `闲聊 ${index}`));
    const messages = [...talk, ...flood];
    // 25 行 = 那段闲聊 1 行 + 24 条讨论
    expect(windowStart(messages, 25)).toBe(6);
    // 没有闲聊时和按条数切一样
    expect(windowStart(talk, 25)).toBe(5);
    expect(windowStart(talk, 40)).toBe(0);
  });

  it("停在一段闲聊中间时把这段补齐", () => {
    const messages = [
      chat("张三", "a"),
      chat("张三", "b"),
      chat("张三", "c"),
      say("rd", "x"),
      say("rd", "y"),
    ];
    expect(windowStart(messages, 3)).toBe(0);
    expect(windowStart(messages, 2)).toBe(3);
  });
});

function listProps(
  messages: ChatMessage[],
  expanded: ReadonlySet<string>,
  setExpanded: ComponentProps<typeof MessageList>["setExpandedChatterIds"],
): ComponentProps<typeof MessageList> {
  type Props = ComponentProps<typeof MessageList>;
  return {
    scroll: {
      messageListRef: { current: null },
      messageScrollContentRef: { current: null },
      messagesEndRef: { current: null },
      setShadowHost: vi.fn(),
      setScrollContentElement: vi.fn(),
      handleMessageListScroll: vi.fn(),
      captureScrollAnchor: vi.fn(),
    } as unknown as Props["scroll"],
    win: {
      hiddenCount: 0,
      earlierTopicCount: 0,
      timeline: buildTimeline(messages),
    } as Props["win"],
    jump: {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(),
      locateMessage: vi.fn(),
      flashOrigin: vi.fn(),
      flash: { messageIds: new Set(), invocationIds: new Set() },
    } as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: { textareaRef: { current: null } } as Props["composer"],
    actions: {
      pendingAnswers: new Set(),
      cancelInvocation: vi.fn(),
    } as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "zai",
    currentRoomId: "zai",
    currentRoomWorkspace: undefined,
    username: "rd",
    guest: undefined,
    isOwner: true,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants: [],
    invocations: new Map(),
    traces: new Map(),
    pendingApprovals: new Set(),
    agentAvatarByName: new Map(),
    timeFormat: "24h",
    openMachineIds: new Set(),
    setOpenMachineIds: vi.fn(),
    expandedChatterIds: expanded,
    setExpandedChatterIds: setExpanded,
    openSenderMenu: vi.fn(),
    openContextMenu: vi.fn(),
    locateMessageFromMarkdown: vi.fn(),
    dockPreview: vi.fn(),
    setRetryModelFor: vi.fn(),
    localAgentFor: () => undefined,
    openAgentTerminal: vi.fn(),
    canViewWorkspace: false,
    openWorkspaceFor: vi.fn(),
  };
}

const releaseBottomPin = vi.fn();
function List({ messages }: { messages: ChatMessage[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const props = listProps(messages, expanded, setExpanded);
  return <MessageList {...props} scroll={{ ...props.scroll, releaseBottomPin }} />;
}

const foldRow = () => document.querySelector<HTMLButtonElement>(".chatter-fold-toggle");

describe("消息流里的群闲聊折叠", () => {
  // 折叠行上今天的时间只写时分：把「现在」定在这些消息的同一天，哪天跑都一样
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(base + 30 * 60_000);
  });
  afterEach(() => vi.useRealTimers());

  it("折成一行，点了就地展开，顶上那行变成收起，再点收回去", () => {
    const messages = [
      say("rd", "大家看下这个"),
      chat("张三", "中午吃啥"),
      chat("李四", "食堂"),
      chat("王五", "随便"),
      say("helper", "好的", { senderType: "agent" }),
    ];
    render(<List messages={messages} />);
    expect(screen.getByText("大家看下这个")).toBeTruthy();
    expect(screen.getByText("好的")).toBeTruthy();
    expect(screen.queryByText("中午吃啥")).toBeNull();
    expect(foldRow()!.textContent).toMatch(/^群聊 3 条· 张三、李四等 3 人· \d\d:02–\d\d:04展开$/);
    expect(foldRow()!.getAttribute("aria-expanded")).toBe("false");

    releaseBottomPin.mockClear();
    fireEvent.click(foldRow()!);
    // 在底部点了展开：不被贴底拉走
    expect(releaseBottomPin).toHaveBeenCalledTimes(1);
    expect(screen.getByText("中午吃啥")).toBeTruthy();
    expect(screen.getByText("随便")).toBeTruthy();
    expect(foldRow()!.getAttribute("aria-expanded")).toBe("true");
    expect(foldRow()!.textContent).toContain("收起");
    // 展开的消息在细线框里，紧跟在折叠行后面
    expect(document.querySelectorAll(".chatter-fold-body [data-message-id]")).toHaveLength(3);

    fireEvent.click(foldRow()!);
    expect(screen.queryByText("中午吃啥")).toBeNull();
    expect(foldRow()!.textContent).toContain("展开");
    expect(releaseBottomPin).toHaveBeenCalledTimes(1);
  });

  it("新的闲聊并进最后一段：同一行只改条数和时间，展开状态还在", () => {
    const messages = [say("rd", "开会"), chat("张三", "1"), chat("李四", "2")];
    const view = render(<List messages={messages} />);
    const row = foldRow()!;
    expect(row.textContent).toContain("群聊 2 条");
    view.rerender(<List messages={[...messages, chat("王五", "3")]} />);
    expect(foldRow()).toBe(row);
    expect(row.textContent).toMatch(/^群聊 3 条· 张三、李四等 3 人· \d\d:02–\d\d:04展开$/);
    fireEvent.click(row);
    view.rerender(<List messages={[...messages, chat("王五", "3"), chat("赵六", "4")]} />);
    expect(foldRow()).toBe(row);
    expect(screen.getByText("4")).toBeTruthy();
  });

  it("只有一个人说的、同一分钟的：不写「等几人」，只写一个时间", () => {
    const at = "2026-12-05T06:30:00.000Z";
    render(
      <List
        messages={[chat("张三", "a", { createdAt: at }), chat("张三", "b", { createdAt: at })]}
      />,
    );
    expect(foldRow()!.textContent).toMatch(/^群聊 2 条· 张三· \d\d:30展开$/);
  });
});

describe("跳到折起来的消息", () => {
  const scrollIntoView = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
  });

  let jump: ReturnType<typeof useMessageJump>;
  function Harness({ messages }: { messages: ChatMessage[] }) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
    const window = useMessageWindow({ messages });
    const messageListRef = useRef<HTMLDivElement>(null);
    const currentRoomIdRef = useRef("zai");
    const scroll = {
      messageListRef,
      bottomAnimationRef: useRef(0),
      detachAnimationCancelRef: useRef(undefined),
      releaseBottomPin: vi.fn(),
    } as unknown as MessageScroll;
    jump = useMessageJump({
      gaps: NO_GAPS,
      addHistory: vi.fn(),
      firstSeq: undefined,
      messages,
      messagesLoaded: true,
      changes: new MessageChanges(),
      mergeFetched: vi.fn(),
      meta: {} as MetaResponse,
      authToken: "test",
      base: "",
      currentRoomId: "zai",
      currentRoomIdRef,
      ...window,
      setOpenMachineIds: vi.fn(),
      setExpandedChatterIds: setExpanded,
      closeMobilePanel: vi.fn(),
      setError: vi.fn(),
      setGotoNotice: vi.fn(),
      scroll,
    });
    return (
      <div ref={messageListRef}>
        {foldTimeline(window.timeline).map((item) =>
          item.type === "entry" ? (
            <p key={item.entry.message.id} data-message-id={item.entry.message.id}>
              {item.entry.message.content}
            </p>
          ) : foldExpanded(item, expanded) ? (
            item.entries.map(({ message }) => (
              <p key={message.id} data-message-id={message.id}>
                {message.content}
              </p>
            ))
          ) : (
            <span key={item.key}>群聊 {item.entries.length} 条</span>
          ),
        )}
      </div>
    );
  }

  it("搜索结果、引用、#message 链接指到折起来的那条：先展开那一段，再滚过去高亮", async () => {
    const messages = [
      say("rd", "开会"),
      ...Array.from({ length: 30 }, (_, index) => chat("张三", `闲聊 ${index}`)),
      say("helper", "好的", { senderType: "agent" }),
    ];
    const target = messages[12]!;
    render(<Harness messages={messages} />);
    expect(screen.queryByText(target.content)).toBeNull();
    expect(screen.getByText("群聊 30 条")).toBeTruthy();
    act(() => jump.jumpToMessage(target.id));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(target.id));
    expect(screen.getByText(target.content)).toBeTruthy();
    expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByText(target.content));
    // 同一段的其它消息也一起展开了
    expect(screen.getByText("闲聊 0")).toBeTruthy();
  });

  it("跳到不是闲聊的消息不碰折叠", async () => {
    const messages = [chat("张三", "a"), say("rd", "开会"), chat("李四", "b")];
    render(<Harness messages={messages} />);
    act(() => jump.jumpToMessage(messages[1]!.id));
    await waitFor(() => expect(jump.highlightedMessageId).toBe(messages[1]!.id));
    expect(screen.queryByText("a")).toBeNull();
    expect(screen.queryByText("b")).toBeNull();
  });
});

describe("新的闲聊进来时的滚动", () => {
  it("不在底部：不贴底、不计「↓ N 条新消息」；@ 了人的才计", () => {
    const list = document.createElement("div");
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 5000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 800 });
    list.scrollTop = 1000;
    list.scrollTo = vi.fn();
    const first = [say("rd", "开会"), chat("张三", "1")];
    const { result, rerender } = renderHook(
      ({ messages }: { messages: ChatMessage[] }) =>
        useMessageScroll({ messages, username: "rd", timeline: buildTimeline(messages) }),
      { initialProps: { messages: first } },
    );
    result.current.messageListRef.current = list;
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(false);
    vi.mocked(list.scrollTo).mockClear();

    const more = [...first, chat("李四", "2"), chat("王五", "3")];
    rerender({ messages: more });
    expect(result.current.pendingNewMessages).toBe(0);
    expect(list.scrollTo).not.toHaveBeenCalled();

    rerender({
      messages: [...more, say("李四", "@rd 看下", { via: { channel: "feishu", passive: true } })],
    });
    expect(result.current.pendingNewMessages).toBe(1);
    expect(list.scrollTo).not.toHaveBeenCalled();
  });
});

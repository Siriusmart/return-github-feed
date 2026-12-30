// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  act,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { RunningChips } from "./running-chips";
import { useMessageJump } from "./use-message-timeline";
import { NO_GAPS } from "./history-gap";
import { MessageChanges } from "./message-changes";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./message-markdown-lazy", () => ({
  MessageMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

afterEach(cleanup);
const at = "2026-11-26T04:00:00.000Z";
const question: ChatMessage = {
  id: "question",
  roomId: "general",
  seq: 6370,
  senderId: "alice",
  senderName: "Alice",
  senderType: "human",
  content: "过程卡片和原问题之间要能双向跳转",
  mentions: ["worker"],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};
const reply: ChatMessage = {
  ...question,
  id: "reply",
  seq: 6400,
  senderId: "worker",
  senderName: "worker",
  senderType: "agent",
  content: "做完了",
  mentions: [],
  parentMessageId: question.id,
};
const running: Invocation = {
  id: "task",
  roomId: "general",
  messageId: question.id,
  agentId: "worker",
  agentName: "worker",
  requesterName: "Alice",
  requesterType: "human",
  status: "running",
  attempts: 1,
  createdAt: at,
  updatedAt: at,
  startedAt: at,
};

type Props = ComponentProps<typeof MessageList>;
/** 输入框上方那一排胶囊：名字加状态（头像、悬停提示、量宽度用的那一排不算） */
const pills = (bar: HTMLElement) =>
  [...bar.querySelectorAll("ul .typing-agent")].map((pill) =>
    [pill.querySelector("strong"), pill.querySelector(".typing-agent-state")]
      .map((part) => part?.textContent)
      .filter(Boolean)
      .join(" "),
  );
function setup(
  messages: ChatMessage[],
  tasks: Invocation[],
  flash: { messageIds?: string[]; invocationIds?: string[] } = {},
  participants: Props["participants"] = [],
  viewer: Pick<Props, "username" | "isOwner"> = { username: "Alice", isOwner: true },
  /** 时间线里除第一条以外都按「和上一条并在一起」排 */
  grouped = false,
) {
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(() => true),
    locateMessage: vi.fn(),
    locateAttention: vi.fn(),
    flashOrigin: vi.fn(),
    flash: {
      messageIds: new Set(flash.messageIds),
      invocationIds: new Set(flash.invocationIds),
    },
  };
  const props: Props = {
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
      timeline: messages.map((message, index) => ({
        message,
        grouped: grouped && index > 0,
        newDay: false,
      })),
    } as Props["win"],
    jump: jump as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: {
      textareaRef: { current: null },
      answerQuestion: vi.fn(),
    } as unknown as Props["composer"],
    actions: {
      pendingAnswers: new Set(),
      cancelInvocation: vi.fn(),
      submitChoice: vi.fn(),
    } as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "general",
    currentRoomId: "general",
    currentRoomWorkspace: undefined,
    ...viewer,
    guest: undefined,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants,
    invocations: new Map(tasks.map((task) => [task.id, task])),
    traces: new Map(),
    pendingApprovals: new Set(),
    agentAvatarByName: new Map(),
    timeFormat: "24h",
    openMachineIds: new Set(),
    setOpenMachineIds: vi.fn(),
    setExpandedChatterIds: vi.fn(),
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
  // 和 App 里一样：胶囊不在消息列表里，在输入框那一层（Composer 的 status）
  const view = render(
    <>
      <MessageList {...props} />
      <RunningChips
        participants={participants}
        invocations={props.invocations}
        messages={messages}
        roomId="general"
        username={viewer.username}
        isOwner={viewer.isOwner}
        jump={props.jump}
      />
    </>,
  );
  return { view, jump, props };
}

const busyWorker: Props["participants"][number] = {
  id: "worker",
  roomId: "general",
  username: "worker",
  type: "agent",
  status: "busy",
  joinedAt: at,
  lastSeenAt: at,
};

describe("详情只取本轮可见的信息", () => {
  const inspect = () => {
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    return screen.getByRole("dialog", { name: "调用详情" });
  };
  it("优先显示自己的任务正文、最新进度和对应的消息入口", () => {
    const trigger = {
      ...question,
      content: "> #6320 · Bob\n> 旧内容\n\n@worker **修复回焦**，再测试。",
    };
    const progress = { ...reply, kind: "progress" as const, content: "已修复，正在回归" };
    const messages = [
      trigger,
      progress,
      ...[
        { senderId: "same-name" },
        { parentMessageId: "other" },
        { createdAt: "2026-11-25T00:00:00.000Z" },
        { deletedAt: at },
      ].map((extra, i) => ({
        ...progress,
        ...extra,
        id: "other-" + i,
        seq: 6410 + i,
        content: "不要串进详情",
      })),
    ];
    const { jump } = setup(messages, [running]);
    const dialog = inspect();
    expect(within(dialog).getByRole("heading").textContent).toBe("修复回焦，再测试。");
    expect(dialog.textContent).toContain("Alice 发起");
    expect(dialog.textContent).toContain(progress.content);
    expect(dialog.textContent).not.toContain("不要串进详情");
    fireEvent.click(within(dialog).getByRole("button", { name: "原消息 #6370" }));
    expect(jump.jumpToMessage).toHaveBeenCalledWith(question.id, { focus: true });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("重试的新步骤比服务端开工时间早 120ms 也要显示，撤回进度不能从调用缓存重现", () => {
    const removed: ChatMessage = { ...reply, kind: "progress", content: "", deletedAt: at };
    const retry = { ...running, attempts: 2, progress: "旧的摘要" };
    const { view, props } = setup([question, removed], [retry]);
    const dialog = inspect();
    expect(dialog.textContent).not.toMatch(/旧的摘要|完整执行过程/);
    const traces: Props["traces"] = new Map([
      [
        running.id,
        [
          {
            id: "new",
            kind: "tool",
            tool: "command",
            startedAt: new Date(Date.parse(at) - 120).toISOString(),
            endedAt: new Date(Date.parse(at) + 80).toISOString(),
            summary: "pnpm test second-pass",
          },
        ],
      ],
    ]);
    view.rerender(<MessageList {...props} traces={traces} />);
    expect(dialog.textContent).toContain("pnpm test second-pass");
    expect(dialog.textContent).toContain("完整执行过程（1 步）");
    expect(dialog.textContent).not.toContain("旧的摘要");
  });

  it.each(["choice", "text", undefined] as const)(
    "执行中 %s 等待消息不被心跳覆盖，处理后移除",
    (ask) => {
      const summary = ask ? "复核哪个平台？" : "运行滚动回归测试";
      const request: ChatMessage = {
        ...reply,
        kind: "question",
        approval: { requestId: "request", tool: "Bash", ask },
        text: { key: ask ? "approval.ask" : "approval.request", params: { summary } },
        content: "@Alice " + summary + "（10 分钟内有效）",
      };
      const pending: Invocation = {
        ...running,
        progress: "等待中：" + summary,
        progressText: {
          key: ask ? "invocation.askWaiting" : "invocation.approvalWaiting",
          params: { summary },
        },
      };
      const { view, props, jump } = setup([question, request], [pending], {}, [busyWorker]);
      const renderFor = (task: Invocation, open: boolean) =>
        view.rerender(
          <MessageList
            {...props}
            invocations={new Map([[task.id, task]])}
            pendingApprovals={new Set(open ? [request.id] : [])}
          />,
        );
      renderFor(pending, true);
      const dialog = inspect();
      expect(dialog.textContent!.split(summary)).toHaveLength(2);
      renderFor({ ...running, progress: "仅 Bridge 心跳；未上报步骤" }, true);
      expect(within(dialog).getByText(summary)).toBeTruthy();
      expect(dialog.textContent).not.toMatch(/进度未知|判断执行进度|10 分钟内有效/);
      expect(dialog.textContent).toContain(ask ? "等你回答" : "等待确认");
      const label = ask ? "查看提问" : "查看申请";
      fireEvent.click(within(dialog).getByRole("button", { name: label }));
      expect(jump.jumpToMessage).toHaveBeenCalledWith(request.id, { focus: true });
      const reopened = inspect();
      renderFor(pending, false);
      expect(reopened.textContent).not.toContain(summary);
      expect(reopened.textContent).not.toContain(label);
    },
  );

  it("只显示本轮有效申请，旧版消息没有结构化摘要时用可见正文", () => {
    const request: ChatMessage = {
      ...reply,
      kind: "question",
      approval: { requestId: "req", tool: "Bash" },
      content: "运行桌面测试",
    };
    const invalid = [
      { withdrawn: { at, reason: "取消" } },
      { deletedAt: at },
      { createdAt: "2026-11-24T00:00:00.000Z" },
      { senderId: "someone-else" },
      { parentMessageId: "unrelated" },
    ].map((patch, i) => ({
      ...request,
      ...patch,
      id: "other" + i,
      seq: 6410 + i,
      content: "旧申请",
    }));
    const messages = [question, request, ...invalid];
    const { view, props } = setup(messages, [running]);
    view.rerender(<MessageList {...props} pendingApprovals={new Set(messages.map((m) => m.id))} />);
    const dialog = inspect();
    expect(dialog.textContent).toContain(request.content);
    expect(dialog.textContent).not.toContain("旧申请");
  });

  it("过程中收回访客权限时立即移除操作预览和完整过程，撤回任务时关掉详情", () => {
    const { view, props } = setup([question], [{ ...running, progress: "读取 file-one.ts" }]);
    const traces: Props["traces"] = new Map([
      [
        running.id,
        [{ id: "s", kind: "tool", tool: "read", summary: "file-one.ts", startedAt: at }],
      ],
    ]);
    const renderFor = (showTrace: boolean, recalled = false) =>
      view.rerender(
        <MessageList
          {...props}
          isOwner={false}
          guest={{ showTrace } as Props["guest"]}
          traces={traces}
          messages={recalled ? [{ ...question, deletedAt: at, content: "" }] : [question]}
        />,
      );
    renderFor(true);
    const dialog = inspect();
    expect(dialog.textContent).toContain("file-one.ts");
    expect(dialog.textContent).toContain("完整执行过程");
    renderFor(false);
    expect(dialog.textContent).not.toMatch(/file-one.ts|完整执行过程|在终端打开会话|看改动/);
    expect(within(dialog).getByText(question.content)).toBeTruthy();
    renderFor(false, true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("打开本机会话时先退出模态详情，避免挡住忙碌确认", () => {
    const { view, props } = setup([question], [running]);
    const agent = { name: "worker" } as NonNullable<ReturnType<Props["localAgentFor"]>>;
    view.rerender(<MessageList {...props} localAgentFor={() => agent} />);
    const dialog = inspect();
    fireEvent.click(within(dialog).getByRole("button", { name: "在终端打开会话" }));
    expect(props.openAgentTerminal).toHaveBeenCalledWith(agent);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("已完成时展示回复，撤回后清除摘录和跳转入口", () => {
    const { view, props } = setup(
      [question, reply],
      [{ ...running, status: "completed", replyMessageId: reply.id }],
    );
    const dialog = inspect();
    expect(within(dialog).getByText(reply.content)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "查看回复" })).toBeTruthy();
    view.rerender(<MessageList {...props} messages={[question, { ...reply, deletedAt: at }]} />);
    expect(dialog.textContent).not.toMatch(/做完了|查看回复/);
  });
});

describe("原消息 → 过程卡", () => {
  it("查看中的调用结束后详情继续更新，关闭后焦点跟随原消息的新入口", () => {
    const { view, props } = setup([question], [running]);
    const trigger = screen.getByRole("button", { name: /查看调用详情/ });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    const done: Invocation = { ...running, status: "completed", finishedAt: at };
    view.rerender(
      <>
        <MessageList {...props} invocations={new Map([[running.id, done]])} />
      </>,
    );
    expect(screen.getByRole("dialog", { name: "调用详情" })).toBe(dialog);
    expect(within(dialog).getByText("已完成")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭调用详情" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /查看调用详情/ }));
  });
  it("过程卡就挂在触发消息正下方：进行中、等你回答的状态条不用再给「查看过程」", () => {
    const later: ChatMessage = { ...question, id: "later", seq: 6380, content: "后来又聊了别的" };
    for (const status of ["running", "waiting_human"] as const) {
      const { view } = setup([question, later], [{ ...running, status }]);
      const nodes = [
        ...view.container.querySelectorAll<HTMLElement>("[data-message-id], .thinking-card"),
      ];
      expect(nodes.map((node) => node.dataset.messageId ?? node.className.split(" ")[0])).toEqual([
        "question",
        "thinking-card",
        "later",
      ]);
      expect(screen.queryByRole("button", { name: /跳到执行过程/ })).toBeNull();
      view.unmount();
    }
  });

  it("排队中的指向同一个 Agent 正在做的那张卡", () => {
    const other: ChatMessage = { ...question, id: "other", seq: 6371, content: "另一件事" };
    const queued: Invocation = {
      ...running,
      id: "queued",
      messageId: other.id,
      status: "queued",
      startedAt: undefined,
    };
    const { jump } = setup([question, other], [running, queued]);
    // 在跑的那张卡就在原消息下面；排队的那条挂在另一条消息上，跳过去看它在忙什么
    const buttons = screen.getAllByRole("button", { name: /跳到执行过程/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task", { invocationIds: ["queued"] });
  });

  it("合在一轮里的几条：卡片挂在最早那条下面，其余几条的状态条跳过去，卡片认得出它们", () => {
    const other: ChatMessage = { ...question, id: "other", seq: 6371, content: "另一件事" };
    const second: Invocation = { ...running, id: "second", messageId: other.id };
    const { view, jump } = setup([question, other], [running, second], {
      invocationIds: ["second"],
    });
    const cards = view.container.querySelectorAll<HTMLElement>(".thinking-card");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.dataset.batchIds).toBe("task second");
    expect(cards[0]!.previousElementSibling?.getAttribute("data-message-id")).toBe("question");
    // 从合批里的另一条跳过来，这张卡也闪
    expect(cards[0]!.className).toContain("jump-flash");
    fireEvent.click(screen.getByRole("button", { name: /跳到执行过程/ }));
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task", { invocationIds: ["second"] });
  });

  it("挂着过程卡的消息后面，下一条同一人的消息重新带上头像和名字", () => {
    const followUp: ChatMessage = { ...question, id: "follow", seq: 6371, content: "补充一句" };
    const { view } = setup([question, followUp], [running], {}, [], undefined, true);
    expect(view.container.querySelector('[data-message-id="follow"]')?.className).not.toContain(
      "grouped",
    );
  });

  it("完成后只留「查看回复」，跳过去时状态条也闪", () => {
    const { jump } = setup(
      [question, reply],
      [{ ...running, status: "completed", replyMessageId: reply.id, finishedAt: at }],
    );
    expect(screen.queryByRole("button", { name: /跳到执行过程/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /跳到回复/ }));
    expect(jump.jumpToMessage).toHaveBeenCalledWith("reply");
    expect(jump.flashOrigin).toHaveBeenCalledWith({ invocationIds: ["task"] });
  });

  it("被跳到的状态条和过程卡带高亮", () => {
    const { view } = setup([question], [running], { invocationIds: ["task"] });
    const flashed = view.container.querySelectorAll(".jump-flash");
    expect([...flashed].map((element) => element.className.split(" ")[0])).toEqual([
      "thinking-card",
      "invocation-chip",
    ]);
  });
});

describe("过程卡 → 原消息", () => {
  it("卡片就在原消息下面，不再重复引用「回应 #N」；右键菜单里照样能跳回原消息", () => {
    const { view } = setup([question], [{ ...running, status: "waiting_human" }]);
    expect(screen.queryByRole("button", { name: /跳到原消息 #6370/ })).toBeNull();
    expect(view.container.querySelector(".thinking-card-trigger")).toBeNull();
  });
});

describe("对话流底部只留小胶囊", () => {
  const worker = busyWorker;

  it("在跑的 Agent：底部一个「worker 正在处理」小胶囊，点了跳到它的过程卡", () => {
    const { view, jump } = setup([question], [running], {}, [worker]);
    const bar = screen.getByRole("status");
    expect(bar.className).toBe("typing");
    expect(pills(bar)).toEqual(["worker"]);
    expect(bar.lastElementChild?.textContent).toBe("正在处理");
    // 底部不再有过程卡：卡片在原消息下面
    expect(bar.querySelector(".thinking-card")).toBeNull();
    expect(view.container.querySelector(".message-list .thinking-card")).toBeTruthy();
    // 胶囊不在消息列表（滚动容器）里：翻到哪里都在
    expect(bar.closest(".message-list")).toBeNull();
    expect(view.container.querySelector(".message-list .typing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "worker" }));
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task", { invocationIds: ["task"] });
  });

  it("卡片还没挂上（原消息在渲染窗口外）：先跳到原消息，卡片跟着闪", () => {
    const { jump } = setup([question], [running], {}, [worker]);
    jump.jumpToProcess.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "worker" }));
    expect(jump.jumpToMessage).toHaveBeenCalledWith("question");
    expect(jump.flashOrigin).toHaveBeenCalledWith({ invocationIds: ["task", "task"] });
  });

  it("原消息没载入：过程卡没有位置，胶囊照样在，点了交给 locateAttention 补拉再跳", () => {
    const { view, jump } = setup([], [running], {}, [worker]);
    expect(view.container.querySelector(".thinking-card")).toBeNull();
    jump.jumpToProcess.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "worker" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(expect.objectContaining({ id: "task" }));
  });

  it("中途中断等你决定：只给房主一个「等你决定」胶囊，点了跳到带「继续」的状态条", () => {
    const interrupted: Invocation = {
      ...running,
      status: "timed_out",
      finishedAt: at,
      detailText: { key: "bridge.crashedMidTurn" },
    };
    const idle = { ...worker, status: "online" } as Props["participants"][number];
    const { view, jump } = setup([question], [interrupted], {}, [idle]);
    // 等你决定不再单独出卡片：继续、忽略在原消息下的状态条里
    expect(view.container.querySelector(".thinking-card")).toBeNull();
    const pill = screen.getByRole("button", { name: "worker 等你决定" });
    expect(pill.className).toContain("decide");
    // 没人在跑：不写「正在处理」，也没有跳动的点
    expect(screen.queryByText("正在处理")).toBeNull();
    fireEvent.click(pill);
    expect(jump.locateAttention).toHaveBeenCalledWith(expect.objectContaining({ id: "task" }));
    expect(jump.flashOrigin).toHaveBeenCalledWith({ invocationIds: ["task"] });
    view.unmount();
    setup([question], [interrupted], {}, [idle], { username: "Alice", isOwner: false });
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("回复 → 原问题", () => {
  it("Agent 的最终回复有「回应 #N」，跳回原问题并闪回复和状态条", () => {
    const { jump } = setup(
      [question, reply],
      [{ ...running, status: "completed", replyMessageId: reply.id, finishedAt: at }],
    );
    const link = screen.getByRole("button", { name: /^跳到原消息 #6370/ });
    expect(link.textContent).toBe("回应 #6370");
    fireEvent.click(link);
    expect(jump.jumpToMessage).toHaveBeenCalledWith("question");
    expect(jump.flashOrigin).toHaveBeenCalledWith({
      messageIds: ["reply"],
      invocationIds: ["task"],
    });
  });

  it("没有调用记录时按 parentMessageId；原消息不在已加载范围就按 seq 往前补拉", () => {
    const { jump } = setup([reply], []);
    fireEvent.click(screen.getByRole("button", { name: "跳到它回应的那条消息" }));
    expect(jump.jumpToMessage).not.toHaveBeenCalled();
    expect(jump.locateMessage).toHaveBeenCalledWith({ messageId: "question", messageSeq: 1400 });
  });

  it("原消息撤回了不给入口；进度消息也不给", () => {
    setup(
      [
        { ...question, deletedAt: at, content: "" },
        reply,
        { ...reply, id: "p", seq: 6401, kind: "progress" },
      ],
      [],
    );
    expect(screen.queryByRole("button", { name: /跳到原消息|跳到它回应/ })).toBeNull();
  });
});

describe("jumpToProcess", () => {
  it("滚到过程卡并让两头都闪；找不到卡片时返回 false", () => {
    vi.useFakeTimers();
    const list = document.createElement("div");
    const card = document.createElement("article");
    card.className = "thinking-card";
    card.dataset.invocationId = "task";
    card.scrollIntoView = vi.fn();
    list.append(card);
    const scroll = {
      messageListRef: { current: list },
      bottomAnimationRef: { current: 0 },
      detachAnimationCancelRef: { current: undefined },
      nearBottomRef: { current: true },
    };
    const { result } = renderHook(() =>
      useMessageJump({
        messages: [],
        messagesLoaded: true,
        changes: new MessageChanges(),
        mergeFetched: vi.fn(),
        meta: undefined,
        authToken: undefined,
        base: "",
        currentRoomId: "general",
        currentRoomIdRef: { current: "general" },
        gaps: NO_GAPS,
        addHistory: vi.fn(),
        firstSeq: undefined,
        readAround: () => ({ placed: false, instant: false }),
        setVisibleLimit: vi.fn(),
        setExpandedTopicId: vi.fn(),
        setOpenMachineIds: vi.fn(),
        setExpandedChatterIds: vi.fn(),
        closeMobilePanel: vi.fn(),
        setError: vi.fn(),
        setGotoNotice: vi.fn(),
        scroll: scroll as never,
        timeline: [],
      }),
    );
    let found = false;
    act(() => {
      found = result.current.jumpToProcess("task", { invocationIds: ["chip"] });
    });
    expect(found).toBe(true);
    expect(card.scrollIntoView).toHaveBeenCalled();
    expect([...result.current.flash.invocationIds]).toEqual(["task", "chip"]);
    act(() => {
      vi.advanceTimersByTime(2300);
    });
    expect(result.current.flash.invocationIds.size).toBe(0);
    act(() => {
      found = result.current.jumpToProcess("missing");
    });
    expect(found).toBe(false);
    vi.useRealTimers();
  });
});

describe("底部「等你回答」卡片 → 具体那条提问", () => {
  const waiting: Invocation = { ...running, status: "waiting_human" };
  const asked: ChatMessage = {
    ...reply,
    id: "asked",
    seq: 6410,
    kind: "question",
    content: "@Alice ❓ 要不要顺手把旧数据也迁过去？",
    parentMessageId: question.id,
  };

  it("提问已载入：在提问处保留详情和回答，不再另画过程卡和状态条", () => {
    const { view } = setup(
      [question, asked],
      [{ ...waiting, questionMessageId: asked.id, questionSeq: asked.seq }],
    );
    const card = view.container.querySelector<HTMLElement>('[data-message-id="asked"]')!;
    expect(within(card).getByRole("button", { name: "回答 worker 的提问" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: /查看调用详情/ })).toBeTruthy();
    expect(card.dataset.activityId).toBe("task");
    expect(view.container.querySelector(".thinking-card")).toBeNull();
    expect(view.container.querySelector('[data-message-id="question"] .invocation-row')).toBeNull();
  });

  it("详情显示等待中的提问，点查看提问回到答题处", () => {
    const item = { ...waiting, questionMessageId: asked.id, questionSeq: asked.seq };
    const { jump } = setup([question, asked], [item]);
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    expect(within(dialog).getByText("要不要顺手把旧数据也迁过去？")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "查看提问" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(item, undefined, { focus: true });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  const choice: ChatMessage = {
    ...asked,
    id: "choice",
    seq: asked.seq - 1,
    question: {
      options: [
        { key: "A", label: "迁移" },
        { key: "B", label: "跳过" },
      ],
      multiple: false,
    },
  };

  it("只撤回派活后，提问仍可选答，但不再暴露原调用详情", () => {
    const { view, props } = setup(
      [{ ...question, deletedAt: at, content: "" }, choice],
      [{ ...waiting, questionMessageId: choice.id }],
    );
    fireEvent.click(screen.getByRole("button", { name: /迁移/ }));
    expect(props.actions.submitChoice).toHaveBeenCalledWith(choice, ["A"], undefined);
    expect(view.container.querySelector(".thinking-card")).toBeNull();
    expect(screen.queryByRole("button", { name: /查看调用详情/ })).toBeNull();
    expect(screen.queryByText("已通过文字回答或已停止等待")).toBeNull();
  });

  it("重连只载入提问且派活已撤回时，仍可以文字回答，已收回的提问除外", () => {
    const task = { ...waiting, messageRecalled: true, questionMessageId: asked.id, finishedAt: at };
    const { view, props } = setup([asked], [task]);
    fireEvent.click(screen.getByRole("button", { name: "回答 worker 的提问" }));
    expect(props.composer.answerQuestion).toHaveBeenCalledWith(asked);
    expect(view.container.querySelector("article.awaiting")?.getAttribute("data-activity-id")).toBe(
      task.id,
    );
    expect(screen.queryByRole("button", { name: /查看调用详情/ })).toBeNull();
    view.unmount();
    setup([{ ...asked, withdrawn: { reason: "已解决", at } }], [task]);
    expect(screen.queryByRole("button", { name: "回答 worker 的提问" })).toBeNull();
  });

  it("同一次调用的两条提问都能回答，只有跳转目标显示调用操作并标记可见性", () => {
    const previous = { ...asked, id: "previous", seq: asked.seq - 1 };
    const { view, props } = setup(
      [question, previous, asked],
      [{ ...waiting, questionMessageId: asked.id }],
    );
    const cards = view.container.querySelectorAll<HTMLElement>("article.awaiting");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.dataset.activityId).toBeUndefined();
    expect(cards[1]!.dataset.activityId).toBe(waiting.id);
    expect(screen.getAllByRole("button", { name: /查看调用详情/ })).toEqual([
      within(cards[1]!).getByRole("button", { name: /查看调用详情/ }),
    ]);
    const answers = screen.getAllByRole("button", { name: "回答 worker 的提问" });
    expect(answers).toHaveLength(2);
    fireEvent.click(answers[0]!);
    expect(props.composer.answerQuestion).toHaveBeenCalledWith(previous);
  });

  it("只撤回派活并重连后，先问的选择题和后问的文字题仍能作答", () => {
    const { props } = setup(
      [choice, asked],
      [{ ...waiting, messageRecalled: true, finishedAt: at, questionMessageId: asked.id }],
    );
    expect(screen.queryByRole("button", { name: /查看调用详情/ })).toBeNull();
    expect(screen.getByRole("button", { name: "回答 worker 的提问" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /迁移/ }));
    expect(props.actions.submitChoice).toHaveBeenCalledWith(choice, ["A"], undefined);
  });

  it("最新提问尚未载入时，前一问可答且不替代跳转目标", () => {
    const { props, view, jump } = setup(
      [question, choice],
      [{ ...waiting, questionMessageId: asked.id, questionSeq: asked.seq }],
    );
    expect(view.container.querySelector("article.awaiting[data-activity-id]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "跳到 worker 的提问 #6410" }));
    expect(jump.locateAttention).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /迁移/ }));
    expect(props.actions.submitChoice).toHaveBeenCalledWith(choice, ["A"], undefined);
  });

  it("收回末问后只有前一问可答，等待结束后两问都关闭", () => {
    const messages = [question, choice, { ...asked, withdrawn: { at, reason: "已解决" } }];
    const { view, props } = setup(messages, [{ ...waiting, questionMessageId: choice.id }]);
    expect(screen.queryByRole("button", { name: "回答 worker 的提问" })).toBeNull();
    expect(view.container.querySelector<HTMLElement>("article.awaiting")?.dataset.activityId).toBe(
      waiting.id,
    );
    fireEvent.click(screen.getByRole("button", { name: /迁移/ }));
    expect(props.actions.submitChoice).toHaveBeenCalledWith(choice, ["A"], undefined);
    view.unmount();
    const ended = setup([question, choice, asked], [{ ...waiting, status: "completed" }]);
    expect(ended.view.container.querySelector("article.awaiting")).toBeNull();
    expect(screen.queryByRole("button", { name: "回答 worker 的提问" })).toBeNull();
    expect(screen.getByRole("button", { name: /迁移/ }).hasAttribute("disabled")).toBe(true);
  });

  it("提问没载入：按调用上记下的序号显示，点了交给 locateAttention 补拉再跳", () => {
    const { jump } = setup(
      [question],
      [{ ...waiting, questionMessageId: asked.id, questionSeq: 9 }],
    );
    const button = screen.getByRole("button", { name: "跳到 worker 的提问 #9" });
    fireEvent.click(button);
    expect(jump.locateAttention).toHaveBeenCalledTimes(1);
  });

  it("查看未载入的提问后不把焦点交回详情按钮，普通关闭仍恢复入口", () => {
    const item = { ...waiting, questionMessageId: asked.id, questionSeq: asked.seq };
    const { jump } = setup([question], [item]);
    const entry = screen.getByRole("button", { name: /查看调用详情/ });
    entry.focus();
    fireEvent.click(entry);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(entry);
    fireEvent.click(entry);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "查看提问" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(item, undefined, { focus: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).not.toBe(entry);
  });

  it("旧调用没有记下提问：已载入的按父消息找到，没载入时只写「看提问」，照样能点", () => {
    const first = setup([question, asked], [waiting]);
    expect(screen.getByRole("button", { name: "回答 worker 的提问" })).toBeTruthy();
    first.view.unmount();
    const { jump } = setup([question], [waiting]);
    const button = screen.getByRole("button", { name: "跳到 worker 的提问" });
    expect(button.textContent).toBe("看提问");
    fireEvent.click(button);
    expect(jump.locateAttention).toHaveBeenCalledTimes(1);
  });

  it("只有等你回答的卡片有这个入口", () => {
    setup([question], [running]);
    expect(screen.queryByRole("button", { name: /的提问/ })).toBeNull();
  });

  it("这一轮已经结束、只剩等你回答：底部一个「等你回答」小胶囊，点了跳到提问", () => {
    const worker = {
      id: "worker",
      roomId: "general",
      username: "worker",
      type: "agent",
      status: "online",
    } as Props["participants"][number];
    const parked: Invocation = {
      ...waiting,
      finishedAt: at,
      questionMessageId: asked.id,
      questionSeq: 9,
      detail: "等人回答：要不要顺手把旧数据也迁过去？",
      detailText: {
        key: "invocation.waitingAnswer",
        params: { question: "要不要顺手把旧数据也迁过去？" },
      },
    };
    const { view, jump } = setup([question], [parked], {}, [worker]);
    const bar = screen.getByRole("status");
    expect(bar.className).toBe("typing");
    expect(pills(bar)).toEqual(["worker 等你回答"]);
    // 底部不再单独一大行，也没有卡片；提问本身在对话流里，带回答选项
    expect(view.container.querySelector(".thinking-card")).toBeNull();
    expect(screen.queryByText("正在处理")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "worker 等你回答" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(expect.objectContaining({ id: "task" }));
    expect(jump.flashOrigin).toHaveBeenCalledWith({ invocationIds: ["task"] });
  });
});

describe("访客、成员看到别人的提问：写明在等谁", () => {
  const worker = {
    id: "worker",
    roomId: "general",
    username: "worker",
    type: "agent",
    status: "online",
  } as Props["participants"][number];
  // Alice 派的活，worker 停下来问 Alice
  const parked: Invocation = { ...running, status: "waiting_human", finishedAt: at };
  const live: Invocation = { ...running, status: "waiting_human" };
  const guest = { username: "guozhijian", isOwner: false };

  it("底部的胶囊：访客看到的是「等 Alice 回答」，照样能点", () => {
    const { jump } = setup([question], [parked], {}, [worker], guest);
    const bar = screen.getByRole("status");
    expect(bar.querySelector(".typing-agent-state")?.textContent).toBe("等 Alice 回答");
    fireEvent.click(screen.getByRole("button", { name: "worker 等 Alice 回答" }));
    expect(jump.locateAttention).toHaveBeenCalledTimes(1);
  });

  it("成员 Alice 自己的、房主看别人的：照旧「等你回答」", () => {
    const own = setup([question], [parked], {}, [worker], { username: "Alice", isOwner: false });
    expect(document.querySelector(".typing-agent-state")?.textContent).toBe("等你回答");
    own.view.unmount();
    setup([question], [parked], {}, [worker], { username: "rd", isOwner: true });
    expect(document.querySelector(".typing-agent-state")?.textContent).toBe("等你回答");
  });

  it("这一轮还没结束的过程卡、原消息下面的调用状态：和那一行同一个说法", () => {
    setup([question], [live], {}, [worker], guest);
    const card = screen.getByRole("article", { name: "worker 在等 Alice 回答" });
    expect(card.querySelector(".thinking-card-state")?.textContent).toBe("等 Alice 回答");
    const chips = screen.getByRole("list", { name: "Agent 调用状态" });
    expect(within(chips).getByRole("button", { name: /等 Alice 回答.*查看调用详情/ })).toBeTruthy();
    expect(chips.textContent).not.toContain("等你回答");
    expect(within(chips).queryByRole("button", { name: "停止 @worker" })).toBeNull();
  });
});

describe("收回了的提问", () => {
  const asked: ChatMessage = {
    ...reply,
    id: "asked",
    seq: 6410,
    kind: "question",
    content: "@Alice ❓ 要发进群吗？",
    parentMessageId: question.id,
  };
  const withdrawn = { reason: "你在 #6420 已经交代，已经发进群了", at };
  const waiting: Invocation = {
    ...running,
    status: "waiting_human",
    finishedAt: at,
    questionMessageId: asked.id,
    questionSeq: asked.seq,
  };

  it("自由回答的提问：不再有「回答」按钮，写明「已收回：原因」，左边的线不再是蓝的", () => {
    setup([question, asked], [waiting]);
    expect(screen.getByRole("button", { name: "回答 worker 的提问" })).toBeTruthy();
    cleanup();
    // 卡片先收到收回（调用的更新还没到）也不再能答
    setup([question, { ...asked, withdrawn }], [waiting]);
    expect(screen.queryByRole("button", { name: "回答 worker 的提问" })).toBeNull();
    expect(screen.getByText("已收回：你在 #6420 已经交代，已经发进群了")).toBeTruthy();
    expect(document.querySelector('[data-message-id="asked"]')?.className).toContain("withdrawn");
  });

  it("带选项的提问：选项锁住，不写「等你回答」", () => {
    setup(
      [
        question,
        {
          ...asked,
          withdrawn,
          question: {
            options: [
              { key: "A", label: "发进群" },
              { key: "B", label: "先不发" },
            ],
            multiple: false,
          },
        },
      ],
      [
        {
          ...waiting,
          status: "completed",
          detail: "worker 收回了提问：你在 #6420 已经交代，已经发进群了",
        },
      ],
    );
    expect(screen.getByRole("button", { name: /^A\s*发进群$/ })).toHaveProperty("disabled", true);
    expect(screen.getByText("已收回：你在 #6420 已经交代，已经发进群了")).toBeTruthy();
    expect(screen.queryByText("等你回答")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("房主停止了等待的提问：选项同样锁住，不再写「等你回答」", () => {
    setup(
      [
        question,
        {
          ...asked,
          question: {
            options: [
              { key: "A", label: "发进群" },
              { key: "B", label: "先不发" },
            ],
            multiple: false,
          },
        },
      ],
      [{ ...waiting, status: "cancelled" }],
    );
    expect(screen.getByRole("button", { name: /^A\s*发进群$/ })).toHaveProperty("disabled", true);
    expect(screen.queryByText("等你回答")).toBeNull();
    expect(screen.getByText("已通过文字回答或已停止等待")).toBeTruthy();
  });
});

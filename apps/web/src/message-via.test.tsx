// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { hoverTooltip } from "./test-hover";
import { buildTimeline } from "./timeline";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);
const at = "2026-12-05T06:00:00.000Z";
const base: ChatMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  seq: 1,
  senderId: "li",
  senderName: "Li",
  senderType: "human",
  content: "明天的会改到下午三点",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};

function props(
  messages: ChatMessage[],
  overrides: Partial<ComponentProps<typeof MessageList>> = {},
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
      timeline: messages.map((message) => ({ message, grouped: false, newDay: false })),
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
    currentRoomName: "general",
    currentRoomId: "general",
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
    openSenderMenu: vi.fn(),
    openContextMenu: vi.fn(),
    locateMessageFromMarkdown: vi.fn(),
    dockPreview: vi.fn(),
    setRetryModelFor: vi.fn(),
    localAgentFor: () => undefined,
    openAgentTerminal: vi.fn(),
    canViewWorkspace: false,
    openWorkspaceFor: vi.fn(),
    ...overrides,
  };
}

describe("对话流里的人类发言", () => {
  it.each([
    { username: "rd", isOwner: true, mine: [2, 3] },
    { username: "li", isOwner: false, mine: [1] },
  ])(
    "所有人类都有气泡，只有 $username 自己的发言靠右，连发也一样",
    ({ username, isOwner, mine }) => {
      const rd = { ...base, senderName: "rd", senderId: "rd" };
      const messages: ChatMessage[] = [
        { ...base, via: { channel: "feishu" } },
        { ...rd, id: "m2", seq: 2 },
        { ...rd, id: "m3", seq: 3, content: "我来通知大家" },
        { ...rd, id: "m4", seq: 4, kind: "mail" },
        { ...base, id: "m5", seq: 5, senderType: "agent", senderId: "bot", senderName: "helper" },
      ];
      const model = props(messages, { username, isOwner });
      model.win.timeline = buildTimeline(messages);
      const { container } = render(<MessageList {...model} />);
      const rows = [...container.querySelectorAll(".message")];
      expect(rows.filter((row) => row.matches(".with-bubble"))).toEqual(rows.slice(0, 3));
      expect(rows.filter((row) => row.matches(".own"))).toEqual(mine.map((seq) => rows[seq - 1]));
      expect(rows[2]!.matches(".grouped")).toBe(true);
      expect(container.querySelector(".own header b")?.textContent).toBe("你");
    },
  );

  it("发送中的消息和确认后的自己发言用相同的气泡和方向", () => {
    const pending = {
      clientMessageId: "pending",
      roomId: base.roomId,
      payload: { type: "message.send" as const, clientMessageId: "pending", content: "好的" },
      attachments: [],
      state: "sending" as const,
      createdAt: at,
    };
    const { container } = render(
      <MessageList {...props([base], { username: "Li", pendingMessages: [pending] })} />,
    );
    expect(container.querySelectorAll(".message.own.with-bubble")).toHaveLength(2);
    expect(container.querySelector(".pending.grouped")).toBeTruthy();
  });
});

describe("飞书群同步进来的消息", () => {
  it("群里别的机器人发的：「来自飞书群」后面标「机器人」，悬停写明只同步、不派活；人发的不标", async () => {
    const chatter: ChatMessage = { ...base, via: { channel: "feishu", passive: true } };
    const fromBot: ChatMessage = {
      ...base,
      id: "00000000-0000-4000-8000-000000000002",
      seq: 2,
      senderId: "daily",
      senderName: "日报助手",
      content: "@helper 今天的日报已生成",
      via: { channel: "feishu", passive: true, bot: true },
    };
    const backfilled: ChatMessage = {
      ...fromBot,
      id: "00000000-0000-4000-8000-000000000003",
      seq: 3,
      content: "昨天的日报",
      via: { channel: "feishu", passive: true, bot: true, sentAt: "2026-12-04T01:00:00.000Z" },
    };
    const view = render(<MessageList {...props([chatter, fromBot, backfilled])} />);
    const [human, bot, history] = [...view.container.querySelectorAll(".message-via")];
    expect(human!.closest(".message")?.classList.contains("with-bubble")).toBe(true);
    expect(bot!.closest(".message")?.classList.contains("with-bubble")).toBe(false);
    expect(history!.closest(".message")?.classList.contains("with-bubble")).toBe(false);
    expect(human!.textContent).toBe("来自飞书群");
    expect(human!.querySelector(".message-via-bot")).toBeNull();
    expect(await hoverTooltip(human!)).toBe("群里没 @机器人 的消息，只同步进房间、不派活");
    expect(bot!.querySelector(".message-via-bot")?.textContent).toBe("机器人");
    expect(await hoverTooltip(bot!)).toBe("群里别的机器人发的，只同步进房间、不派活");
    expect(await hoverTooltip(history!)).toMatch(
      /^群里别的机器人发的，只同步进房间、不派活；在飞书里发于 /,
    );
  });

  it("群里别的机器人在接 Agent 的话（唤醒了 Agent）：照样标「来自飞书群」「机器人」，悬停写明叫醒了 Agent", async () => {
    const replying: ChatMessage = {
      ...base,
      senderId: "zwork",
      senderName: "ZWork",
      content: "@helper 留存降了 3%",
      via: { channel: "feishu", bot: true },
    };
    const view = render(<MessageList {...props([replying])} />);
    const via = view.container.querySelector(".message-via")!;
    expect(via.textContent).toBe("来自飞书群机器人");
    expect(via.querySelector(".message-via-bot")?.textContent).toBe("机器人");
    expect(await hoverTooltip(via)).toBe(
      "群里别的机器人在回 Agent 在群里 @ 它的话，叫醒了那个 Agent",
    );
  });
});

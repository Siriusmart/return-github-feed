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
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatMessage,
  Invocation,
  MetaResponse,
  Participant,
  TraceStep,
} from "@superhive/protocol";
import { foldTimeline, windowStart } from "./chatter-fold";
import { ContextMenu, type ContextMenuState } from "./context-menu";
import { setLocalePreference } from "./i18n";
import { MessageList } from "./message-list";
import { buildTimeline } from "./timeline";
import {
  canMergeReceiptInto,
  compactReceiptMeta,
  isTurnProcessMessage,
  mergeTurnEntries,
  turnExpanded,
  turnProcessSummary,
} from "./turn-fold";
import { useMessageScroll, type MessageScroll } from "./use-message-scroll";
import { useMessageJump, useMessageWindow } from "./use-message-timeline";
import { NO_GAPS } from "./history-gap";
import { MessageChanges } from "./message-changes";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./message-markdown-lazy", () => ({
  MessageMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

let seq = 0;
const baseTime = Date.parse("2026-12-27T18:02:00.000Z");

function makeMsg(
  senderName: string,
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  seq += 1;
  const senderType = extra.senderType ?? (senderName === "rd" ? "human" : "agent");
  return {
    id: `msg-${seq}`,
    roomId: "build",
    seq,
    senderId: `id-${senderName}`,
    senderName,
    senderType,
    content,
    mentions: [],
    traceId: `trace-${seq}`,
    hopCount: senderType === "agent" ? 1 : 0,
    createdAt: new Date(baseTime + seq * 60_000).toISOString(),
    ...extra,
  };
}

function makeCompactReceipt(
  delegate: string,
  requester: string,
  result: ChatMessage,
  extra: Partial<ChatMessage> & {
    statusKey?: string;
    statusText?: string;
    task?: string;
    legacy?: boolean;
  } = {},
): ChatMessage {
  const {
    statusKey = "receipt.status.completed",
    statusText,
    task = "请复验改动",
    legacy,
    ...rest
  } = extra;
  const statusLabel = statusText ?? (statusKey === "receipt.status.completed" ? "已完成" : "失败");
  return makeMsg(
    delegate,
    `@${requester} 📬 子任务回执 · ${statusLabel}\n委派：${task}\n[结果见 #${result.seq}](#message/${result.id}/${result.seq})`,
    {
      senderType: "agent",
      senderId: result.senderId,
      kind: "receipt",
      mentions: [requester],
      parentMessageId: result.parentMessageId,
      createdAt: new Date(Date.parse(result.createdAt) + 50).toISOString(),
      ...(legacy
        ? {}
        : {
            text: {
              key: "receipt.compact",
              params: {
                requester,
                delegate,
                status: statusText ? statusText : { key: statusKey },
                task,
                seq: result.seq,
                resultMessageId: result.id,
              },
            },
          }),
      ...rest,
    },
  );
}

function makeInvocation(
  messageId: string,
  agentName: string,
  extra: Partial<Invocation> = {},
): Invocation {
  const created = new Date(baseTime + 10_000).toISOString();
  return {
    id: `inv-${messageId}-${agentName}`,
    roomId: "build",
    messageId,
    agentId: `id-${agentName}`,
    agentName,
    requesterName: "rd",
    requesterType: "human",
    status: "completed",
    attempts: 1,
    createdAt: created,
    updatedAt: new Date(baseTime + 22 * 60_000 + 25_000).toISOString(),
    startedAt: created,
    finishedAt: new Date(baseTime + 22 * 60_000 + 25_000).toISOString(),
    ...extra,
  };
}

beforeEach(() => {
  seq = 0;
  setLocalePreference("zh-CN");
});

afterEach(() => {
  cleanup();
  setLocalePreference("zh-CN");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("turn-fold 纯逻辑", () => {
  it("同 Agent 同触发消息的进度与委派在交付最终回复后自动收拢", () => {
    const ask = makeMsg("rd", "把飞书机器人进群改成完全静默");
    const progress = makeMsg("rd-agy2", "收到，已建独立分支开始实施", {
      kind: "progress",
      parentMessageId: ask.id,
    });
    const delegation = makeMsg("rd-agy2", "@rd-agy 请复验改动", {
      kind: "delegation",
      mentions: ["rd-agy"],
      parentMessageId: ask.id,
      createdAt: new Date(baseTime + 22 * 60_000).toISOString(),
    });
    const reply = makeMsg("rd-agy2", "已按要求改好并交 rd-agy 复验", {
      parentMessageId: ask.id,
      createdAt: new Date(baseTime + 23 * 60_000).toISOString(),
    });

    const items = mergeTurnEntries(foldTimeline(buildTimeline([ask, progress, delegation, reply])));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: "entry", entry: { message: ask }, processEntries: [] });
    expect(items[1]).toMatchObject({
      type: "entry",
      entry: { message: reply },
      receiptEntries: [],
    });
    const merged = items[1]!;
    if (merged.type !== "entry") throw new Error("expected entry");
    expect(merged.processEntries.map((item) => item.message.id)).toEqual([
      progress.id,
      delegation.id,
    ]);
    expect(turnProcessSummary(merged.processEntries)).toMatchObject({
      progressCount: 1,
      delegationCount: 1,
      ids: [progress.id, delegation.id],
    });
    expect(turnExpanded([progress.id, delegation.id], new Set([delegation.id]))).toBe(true);
    expect(turnExpanded([progress.id, delegation.id], new Set(["other"]))).toBe(false);
  });

  it("运行中普通消息不能替代最终回复，窗口和渲染都按同一 Agent 的交付记录判断", () => {
    const ask = makeMsg("rd", "任务");
    const parent = { parentMessageId: ask.id };
    const progress = makeMsg("Codex", "进度", { ...parent, kind: "progress" });
    const mid = makeMsg("Codex", "中途说明", parent);
    const reply = makeMsg("Codex", "交付", parent);
    const active = makeInvocation(ask.id, "Codex", { status: "running", finishedAt: undefined });
    const other = makeInvocation(ask.id, "rd-agy");
    const done = makeInvocation(ask.id, "Codex", { replyMessageId: reply.id });
    const check = (host: ChatMessage, calls: Invocation[], merged: boolean) => {
      const messages = [ask, progress, host];
      const byMessage = new Map([[ask.id, calls]]);
      const rows = mergeTurnEntries(foldTimeline(buildTimeline(messages)), undefined, byMessage);
      expect(rows).toHaveLength(merged ? 2 : 3);
      expect(windowStart(messages, 1, undefined, byMessage)).toBe(merged ? 1 : 2);
    };
    check(mid, [active, other], false);
    check(mid, [done], false);
    check(reply, [active], false);
    check(reply, [other, done], true);
    check(reply, [other], true);
    check(reply, [{ ...done, messageRecalled: true }], false);
  });

  it("紧凑回执被人类收件人或日期隔开时，窗口只合并连续的有效前缀", () => {
    const result = makeMsg("Codex", "已完成");
    const receipt = makeCompactReceipt("Codex", "rd-agy", result);
    const human = makeCompactReceipt("Codex", "rd", result);
    const later = makeCompactReceipt("Codex", "rd-agy", result);
    const nextDay = { ...later, createdAt: new Date(baseTime + 86_400_000).toISOString() };
    const isHuman = (name: string) => name === "rd";
    for (const messages of [
      [result, human],
      [result, receipt, later],
      [result, receipt, human, later],
      [result, receipt, nextDay],
    ]) {
      const rows = mergeTurnEntries(foldTimeline(buildTimeline(messages)), isHuman);
      for (let count = 1; count <= rows.length; count++) {
        const row = rows.at(-count)!;
        if (row.type !== "entry") throw new Error("expected entry");
        expect(messages[windowStart(messages, count, isHuman)]!.id).toBe(row.entry.message.id);
      }
    }
  });

  it("执行中（尚未交付最终回复）不折叠，中间有人插话、换触发消息或出现提问/撤回时不强并", () => {
    const ask1 = makeMsg("rd", "任务 1");
    const prog1 = makeMsg("rd-agy2", "进行中 1", { kind: "progress", parentMessageId: ask1.id });
    const interrupt = makeMsg("rd", "顺便看下另一个问题");
    const reply1 = makeMsg("rd-agy2", "任务 1 做好了", { parentMessageId: ask1.id });

    const interrupted = mergeTurnEntries(
      foldTimeline(buildTimeline([ask1, prog1, interrupt, reply1])),
    );
    expect(interrupted).toHaveLength(4);
    expect(
      interrupted.every((item) => item.type === "entry" && item.processEntries.length === 0),
    ).toBe(true);

    // 仍在执行中：只有进度和委派，没有最终回复
    const inFlight = mergeTurnEntries(
      foldTimeline(
        buildTimeline([
          ask1,
          makeMsg("rd-agy2", "刚开工", { kind: "progress", parentMessageId: ask1.id }),
          makeMsg("rd-agy2", "@Codex 帮看", {
            kind: "delegation",
            mentions: ["Codex"],
            parentMessageId: ask1.id,
          }),
        ]),
      ),
    );
    expect(inFlight).toHaveLength(3);
    expect(
      inFlight.every((item) => item.type === "entry" && item.processEntries.length === 0),
    ).toBe(true);

    // 不同 parentMessageId 不混并
    const ask2 = makeMsg("rd", "任务 2");
    const diffParent = mergeTurnEntries(
      foldTimeline(
        buildTimeline([
          ask1,
          makeMsg("rd-agy2", "任务 1 进度", { kind: "progress", parentMessageId: ask1.id }),
          makeMsg("rd-agy2", "任务 2 回复", { parentMessageId: ask2.id }),
        ]),
      ),
    );
    expect(diffParent).toHaveLength(3);
    expect(
      diffParent.every((item) => item.type === "entry" && item.processEntries.length === 0),
    ).toBe(true);

    // 提问消息绝不折叠，且带附件的进度消息不隐藏
    const q = makeMsg("rd-agy2", "选哪个方案？", { kind: "question", parentMessageId: ask1.id });
    const withAtt = makeMsg("rd-agy2", "中间截图", {
      kind: "progress",
      parentMessageId: ask1.id,
      attachments: [
        {
          id: "att-1",
          name: "shot.png",
          mime: "image/png",
          size: 1234,
          kind: "image",
          sha256: "abc",
        },
      ],
    });
    expect(isTurnProcessMessage(q)).toBe(false);
    expect(isTurnProcessMessage(withAtt)).toBe(false);
    const keepVisible = mergeTurnEntries(
      foldTimeline(
        buildTimeline([
          ask1,
          withAtt,
          q,
          makeMsg("rd-agy2", "最终回复", { parentMessageId: ask1.id }),
        ]),
      ),
    );
    expect(keepVisible).toHaveLength(4);
  });

  it("跨天长任务仍能折叠，并把日期分隔线保留在合并后的回复前", () => {
    const local = (day: number, hour: number, minute: number) =>
      new Date(2026, 11, day, hour, minute).toISOString();
    const ask = makeMsg("rd", "通宵跑一轮", { createdAt: local(27, 23, 50) });
    const progress = makeMsg("rd-agy2", "开工", {
      kind: "progress",
      parentMessageId: ask.id,
      createdAt: local(27, 23, 55),
    });
    const reply = makeMsg("rd-agy2", "跑完了", {
      parentMessageId: ask.id,
      createdAt: local(28, 0, 15),
    });
    const items = mergeTurnEntries(foldTimeline(buildTimeline([ask, progress, reply])));
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ type: "entry", newDay: true });
    if (items[1]!.type !== "entry") throw new Error("expected entry");
    expect(items[1]!.processEntries).toHaveLength(1);
  });

  it("撤回过程消息或回复消息时优雅退回，不吞掉撤回记录", () => {
    const ask = makeMsg("rd", "开始");
    const recalledProg = makeMsg("rd-agy2", "", {
      kind: "progress",
      parentMessageId: ask.id,
      deletedAt: new Date(baseTime + 300_000).toISOString(),
    });
    const del = makeMsg("rd-agy2", "@Codex 复验", {
      kind: "delegation",
      mentions: ["Codex"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "完成", { parentMessageId: ask.id });
    const items = mergeTurnEntries(foldTimeline(buildTimeline([ask, recalledProg, del, reply])));
    expect(items).toHaveLength(3);
    expect(items[1]).toMatchObject({ type: "entry", entry: { message: recalledProg } });
    expect(items[2]).toMatchObject({ type: "entry", entry: { message: reply } });
    if (items[2]!.type !== "entry") throw new Error("expected entry");
    expect(items[2]!.processEntries.map((e) => e.message.id)).toEqual([del.id]);

    // 回复撤回时，前面的进度/委派恢复独立展示
    const recalledReply = {
      ...reply,
      content: "",
      deletedAt: new Date(baseTime + 400_000).toISOString(),
    };
    const afterRecall = mergeTurnEntries(foldTimeline(buildTimeline([ask, del, recalledReply])));
    expect(afterRecall).toHaveLength(3);
  });

  it("紧邻结果消息的紧凑回执（结构化与旧版正文）并入结果消息，非紧邻、完整版或指向人类时不并入", () => {
    const del = makeMsg("rd-agy2", "@rd-agy 请复验", { kind: "delegation", mentions: ["rd-agy"] });
    const result = makeMsg("rd-agy", "@rd-agy2 复验通过", {
      parentMessageId: del.id,
      mentions: ["rd-agy2"],
    });
    const receipt = makeCompactReceipt("rd-agy", "rd-agy2", result);
    expect(compactReceiptMeta(receipt)).toMatchObject({
      resultMessageId: result.id,
      resultSeq: result.seq,
      requester: "rd-agy2",
      statusKey: "receipt.status.completed",
    });
    expect(canMergeReceiptInto(result, receipt)).toBe(true);

    const merged = mergeTurnEntries(foldTimeline(buildTimeline([del, result, receipt])));
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({ type: "entry", entry: { message: result } });
    if (merged[1]!.type !== "entry") throw new Error("expected entry");
    expect(merged[1]!.receiptEntries.map((e) => e.message.id)).toEqual([receipt.id]);

    // 旧版无 text 字段的紧凑回执也能识别并并入
    const legacyReceipt = makeCompactReceipt("rd-agy", "rd-agy2", result, { legacy: true });
    expect(compactReceiptMeta(legacyReceipt)).toMatchObject({
      resultMessageId: result.id,
      requester: "rd-agy2",
    });
    const mergedLegacy = mergeTurnEntries(
      foldTimeline(buildTimeline([del, result, legacyReceipt])),
    );
    expect(mergedLegacy).toHaveLength(2);

    // 完整版 receipt.delegation 不按紧凑回执并入
    const fullReceipt = makeMsg(
      "rd-agy",
      "@rd-agy2 📬 子任务回执（Hive 代 rd-agy 发出）\n状态：失败\n委派内容：请复验\n说明：超时\n子任务 ID：sub-1",
      { kind: "receipt", mentions: ["rd-agy2"], parentMessageId: del.id },
    );
    expect(compactReceiptMeta(fullReceipt)).toBeUndefined();

    // 中间有人插话时，非紧邻回执保持独立以保留「结果见 #N」入口
    const mid = makeMsg("rd", "插一句");
    const nonAdjacent = mergeTurnEntries(foldTimeline(buildTimeline([del, result, mid, receipt])));
    expect(nonAdjacent).toHaveLength(4);

    // 指向人类的回执不并入
    expect(canMergeReceiptInto(result, receipt, (name) => name === "rd-agy2")).toBe(false);
  });

  it("同一条消息可同时前置折叠同轮过程、后置并入紧邻紧凑回执", () => {
    const del = makeMsg("rd-agy2", "@Codex 复验", { kind: "delegation", mentions: ["Codex"] });
    const prog = makeMsg("Codex", "发现一个边界，正在核实", {
      kind: "progress",
      parentMessageId: del.id,
    });
    const result = makeMsg("Codex", "@rd-agy2 复验结论如下", {
      parentMessageId: del.id,
      mentions: ["rd-agy2"],
    });
    const receipt = makeCompactReceipt("Codex", "rd-agy2", result);
    const items = mergeTurnEntries(foldTimeline(buildTimeline([del, prog, result, receipt])));
    expect(items).toHaveLength(2);
    if (items[1]!.type !== "entry") throw new Error("expected entry");
    expect(items[1]!.processEntries.map((e) => e.message.id)).toEqual([prog.id]);
    expect(items[1]!.receiptEntries.map((e) => e.message.id)).toEqual([receipt.id]);
  });

  it("windowStart 计行时不把折叠过程与并入回执多算行，且截断边界不拆开同轮合并组", () => {
    const ask = makeMsg("rd", "修一下");
    const p1 = makeMsg("rd-agy2", "进度 1", { kind: "progress", parentMessageId: ask.id });
    const d1 = makeMsg("rd-agy2", "@rd-agy 复验", {
      kind: "delegation",
      mentions: ["rd-agy"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "好了", { parentMessageId: ask.id });
    const review = makeMsg("rd-agy", "通过", { parentMessageId: d1.id, mentions: ["rd-agy2"] });
    const receipt = makeCompactReceipt("rd-agy", "rd-agy2", review);
    const tail = makeMsg("rd", "收到");
    const all = [ask, p1, d1, reply, review, receipt, tail];

    // 末尾 3 行 = tail(1) + [review+receipt](1) + [p1+d1+reply](1) => 从 p1(索引 1)开始，不会在 d1 或 receipt 处切断
    expect(windowStart(all, 3)).toBe(1);
    // 末尾 2 行 = tail(1) + [review+receipt](1) => 从 review(索引 4)开始
    expect(windowStart(all, 2)).toBe(4);
    expect(windowStart(all, 1)).toBe(6);
  });
});

const participants: Participant[] = [
  {
    id: "id-rd",
    roomId: "build",
    username: "rd",
    type: "human",
    status: "online",
    joinedAt: new Date(baseTime).toISOString(),
    lastSeenAt: new Date(baseTime).toISOString(),
  },
  {
    id: "id-rd-agy2",
    roomId: "build",
    username: "rd-agy2",
    type: "agent",
    status: "online",
    joinedAt: new Date(baseTime).toISOString(),
    lastSeenAt: new Date(baseTime).toISOString(),
  },
  {
    id: "id-rd-agy",
    roomId: "build",
    username: "rd-agy",
    type: "agent",
    status: "busy",
    joinedAt: new Date(baseTime).toISOString(),
    lastSeenAt: new Date(baseTime).toISOString(),
  },
  {
    id: "id-Codex",
    roomId: "build",
    username: "Codex",
    type: "agent",
    status: "online",
    joinedAt: new Date(baseTime).toISOString(),
    lastSeenAt: new Date(baseTime).toISOString(),
  },
];

const releaseBottomPin = vi.fn();

function makeListProps(
  messages: ChatMessage[],
  overrides: Partial<ComponentProps<typeof MessageList>> & {
    invocationList?: Invocation[];
  } = {},
): ComponentProps<typeof MessageList> {
  const { invocationList = [], ...rest } = overrides;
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
      releaseBottomPin,
    } as unknown as Props["scroll"],
    win: {
      invocationsByMessage: undefined,
      visibleLimit: 25,
      setVisibleLimit: vi.fn(),
      holdWindow: vi.fn(),
      releaseWindow: vi.fn(),
      loadNewer: undefined,
      loaded: messages,
      detachedAt: undefined,
      readAround: vi.fn(),
      reading: undefined,
      restoreReading: vi.fn(),
      extendWindow: vi.fn(),
      currentTopic: undefined,
      expandedTopicId: undefined,
      setExpandedTopicId: vi.fn(),
      hiddenCount: 0,
      earlierTopicCount: 0,
      timeline: buildTimeline(messages),
    },
    jump: {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(),
      locateMessage: vi.fn(),
      locateAttention: vi.fn(),
      flashOrigin: vi.fn(),
      flash: { messageIds: new Set(), invocationIds: new Set() },
    } as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: {
      textareaRef: { current: null },
      appendMention: vi.fn(),
      quoteMessage: vi.fn(),
    } as unknown as Props["composer"],
    actions: {
      pendingAnswers: new Set(),
      copyMessageContent: vi.fn(),
      copySeqReference: vi.fn(),
      copyPlainText: vi.fn(),
      setRecallCandidateId: vi.fn(),
      retryInvocation: vi.fn(),
      cancelInvocation: vi.fn(),
      dismissInvocations: vi.fn(),
    } as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "build",
    currentRoomId: "build",
    currentRoomWorkspace: undefined,
    username: "rd",
    guest: undefined,
    isOwner: true,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants,
    invocations: new Map(invocationList.map((inv) => [inv.id, inv])),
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
    ...rest,
  };
}

describe("MessageList 同轮折叠与紧邻回执交互", () => {
  beforeEach(() => {
    releaseBottomPin.mockClear();
  });

  it("中途工具发言和真正回复先后到达，进度不挂到中途发言上", () => {
    const ask = makeMsg("rd", "任务");
    const parent = { parentMessageId: ask.id };
    const progress = makeMsg("Codex", "开始分析", { ...parent, kind: "progress" });
    const mid = makeMsg("Codex", "普通说明", parent);
    const reply = makeMsg("Codex", "真正的交付", parent);
    const running = makeInvocation(ask.id, "Codex", { status: "running", finishedAt: undefined });
    const done = makeInvocation(ask.id, "Codex", { replyMessageId: reply.id });
    const view = (messages: ChatMessage[], call: Invocation) => (
      <MessageList {...makeListProps(messages, { invocationList: [call] })} />
    );
    const { rerender } = render(view([ask, progress, mid], running));
    expect(screen.getByText("开始分析")).toBeTruthy();
    expect(document.querySelector(".turn-fold")).toBeNull();
    rerender(view([ask, progress, mid, reply], done));
    expect(screen.getByText("普通说明")).toBeTruthy();
    expect(document.querySelector(`[data-turn-host="${mid.id}"]`)).toBeNull();
    rerender(view([ask, progress, reply], done));
    expect(document.querySelector(".turn-fold-toggle")).toBeTruthy();
    expect(screen.queryByText("开始分析")).toBeNull();
  });

  it("委派完成但无回复时，收起、展开和再次收起都保留唯一的状态条", () => {
    const ask = makeMsg("rd", "任务");
    const delegation = makeMsg("rd-agy2", "@Codex 请检查", {
      kind: "delegation",
      mentions: ["Codex"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "已交检查", { parentMessageId: ask.id });
    const silent = makeInvocation(delegation.id, "Codex", {
      requesterName: "rd-agy2",
      requesterType: "agent",
    });
    render(
      <MessageList {...makeListProps([ask, delegation, reply], { invocationList: [silent] })} />,
    );
    const toggle = document.querySelector(".turn-fold-toggle")!;
    for (const open of [false, true, false]) {
      const chips = document.querySelectorAll(
        `.invocation-chip[data-invocation-id="${silent.id}"]`,
      );
      expect(chips).toHaveLength(1);
      expect(Boolean(chips[0]!.closest(".turn-fold-body"))).toBe(open);
      fireEvent.click(toggle);
    }
  });

  it.each([".turn-fold-toggle", ".message-receipt-toggle"])(
    "手动开合 %s 时恢复状态条换位导致的滚动偏移，不干预之后的滚动",
    (selector) => {
      const ask = makeMsg("rd", "任务");
      const delegation = makeMsg("Nova", "@Raven 检查", {
        kind: "delegation",
        parentMessageId: ask.id,
        mentions: ["Raven"],
      });
      const result = makeMsg("Nova", "已交检查", { parentMessageId: ask.id });
      const receipt = makeCompactReceipt("Nova", "Raven", result);
      const props = makeListProps([ask, delegation, result, receipt], {
        invocationList: [
          makeInvocation(delegation.id, "Raven", { status: "timed_out" }),
          makeInvocation(receipt.id, "Nova", { status: "timed_out" }),
        ],
      });
      const { rerender } = render(<MessageList {...props} />);
      const list = props.scroll.messageListRef.current!;
      const toggle = list.querySelector(selector)!;
      // jsdom 没有布局。在状态条移出旧位置后模拟浏览器按临时高度限制滚动位置。
      let top = 1549;
      let previous = toggle.getAttribute("aria-expanded");
      Object.defineProperty(list, "scrollTop", {
        get() {
          const expanded = toggle.getAttribute("aria-expanded");
          if (expanded !== previous) top -= 39;
          previous = expanded;
          return top;
        },
      });
      list.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
        if (typeof options === "object" && options.behavior === "instant") top = options.top ?? top;
      });
      for (const open of ["true", "false"]) {
        const before = list.scrollTop;
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe(open);
        expect(list.scrollTop).toBe(before);
        top -= 180;
        rerender(<MessageList {...props} />);
        expect(list.scrollTop).toBe(before - 180);
      }
      expect(list.scrollTo).toHaveBeenCalledTimes(2);
      expect(releaseBottomPin).toHaveBeenCalledTimes(1);
    },
  );

  it.each([".turn-fold-toggle", ".message-receipt-toggle"])(
    "两次点击 %s 之间收到新消息时保留窗口首行，回到底部后恢复跟随",
    (selector) => {
      function Chat({ messages }: { messages: ChatMessage[] }) {
        const win = useMessageWindow({ messages, participants });
        const scroll = useMessageScroll({
          messages,
          username: "rd",
          timeline: win.timeline,
          releaseWindow: win.releaseWindow,
          loadNewer: win.loadNewer,
        });
        return <MessageList {...makeListProps(messages, { win, scroll })} />;
      }
      const history = Array.from({ length: 25 }, (_, i) =>
        makeMsg("rd", i === 2 ? "长消息\n".repeat(8) : `历史 ${i}`),
      );
      const ask = makeMsg("rd", "任务");
      const parent = { parentMessageId: ask.id };
      const progress = makeMsg("Codex", "进度", { ...parent, kind: "progress" });
      const result = makeMsg("Codex", "已完成", parent);
      const receipt = makeCompactReceipt("Codex", "rd-agy", result);
      const messages = [...history, ask, progress, result, receipt];
      const { rerender } = render(<Chat messages={messages} />);
      const list = document.querySelector<HTMLDivElement>(".message-list")!;
      const toggle = list.querySelector(selector)!;
      const first = () =>
        list.querySelector("article[data-message-id]")?.getAttribute("data-message-id");
      expect(first()).toBe(history[2]!.id);
      Object.defineProperty(list, "scrollHeight", { value: 3000 });
      list.scrollTop = 2200;
      fireEvent.click(toggle);
      const incoming = Array.from({ length: 30 }, (_, i) => makeMsg("rd-agy", `新消息 ${i}`));
      for (const count of [1, 2, 30]) {
        rerender(<Chat messages={[...messages, ...incoming.slice(0, count)]} />);
        expect(first()).toBe(history[2]!.id);
        expect(toggle.isConnected).toBe(true);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByText(`新消息 ${count - 1}`)).toBeTruthy();
      }
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(first()).toBe(history[2]!.id);
      list.scrollTop = list.scrollHeight;
      fireEvent.scroll(list);
      expect(first()).toBe(incoming[5]!.id);
      rerender(<Chat messages={[...messages, ...incoming, makeMsg("rd-agy", "最新")]} />);
      expect(first()).toBe(incoming[6]!.id);
    },
  );

  it("只有末条收起的回执为新消息提示留位，来信后收起仍保持原按钮焦点", () => {
    const result = makeMsg("Codex", "复验完成");
    const receipt = makeCompactReceipt("Codex", "rd-agy", result);
    const stopped = makeInvocation(receipt.id, "rd-agy", { status: "cancelled" });
    const messages = [result, receipt];
    const view = (items: ChatMessage[]) => (
      <MessageList {...makeListProps(items, { invocationList: [stopped] })} />
    );
    const { rerender } = render(view(messages));
    const reserved = () => document.querySelector(".message-receipt-fold[data-tail]");
    const toggle = document.querySelector<HTMLButtonElement>(".message-receipt-toggle")!;
    expect(reserved()?.contains(toggle)).toBe(true);
    toggle.focus();
    fireEvent.click(toggle);
    expect(reserved()).toBeNull();
    rerender(view([...messages, makeMsg("rd", "下一条")]));
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(reserved()).toBeNull();
  });

  it("阅读期间向上翻仍能加载整页，保留的首行不跨话题或会话", () => {
    const history = Array.from({ length: 180 }, () => makeMsg("rd", "历史"));
    const { result, rerender } = renderHook(
      (messages: ChatMessage[]) => {
        const win = useMessageWindow({ messages });
        const scroll = useMessageScroll({
          messages,
          username: "rd",
          timeline: win.timeline,
          releaseWindow: win.releaseWindow,
          loadNewer: win.loadNewer,
        });
        return { win, scroll };
      },
      { initialProps: history },
    );
    act(() => {
      result.current.scroll.releaseBottomPin();
      result.current.win.holdWindow();
    });
    const incoming = Array.from({ length: 101 }, () => makeMsg("Codex", "新消息"));
    rerender([...history, ...incoming.slice(0, 100)]);
    expect(result.current.win.hiddenCount).toBe(155);
    act(() => result.current.win.setVisibleLimit((n) => n + 100));
    expect(result.current.win.hiddenCount).toBe(55);
    const all = [...history, ...incoming];
    rerender(all);
    expect(result.current.win.hiddenCount).toBe(55);
    expect(result.current.win.timeline.at(-1)?.message).toBe(incoming[99]);
    expect(result.current.scroll.pendingNewMessages).toBe(101);
    const list = document.createElement("div");
    result.current.scroll.messageListRef.current = list;
    Object.defineProperty(list, "scrollHeight", { value: 3000 });
    list.scrollTop = 1500;
    act(() => result.current.scroll.handleMessageListScroll());
    expect(result.current.win.timeline.at(-1)?.message).toBe(incoming[99]);
    list.scrollTop = 2900;
    act(() => result.current.scroll.handleMessageListScroll());
    expect(result.current.win.timeline.at(-1)?.message).toBe(incoming[100]);
    expect(result.current.scroll.pendingNewMessages).toBe(101);
    expect(result.current.win.loadNewer).toBeUndefined();
    const topic = makeMsg("rd", "新话题", { kind: "topic" });
    rerender([...all, topic]);
    expect(result.current.win.timeline.map((entry) => entry.message)).toEqual([topic]);
    act(() => result.current.scroll.restoreRoomScroll(undefined));
    rerender(all);
    expect(result.current.win.hiddenCount).toBe(all.length - 125);
  });

  it("无结构化字段的旧紧凑回执点一次就显示原文", () => {
    const reply = makeMsg("Codex", "完成");
    const legacy = makeCompactReceipt("Codex", "rd-agy", reply, { legacy: true });
    render(<MessageList {...makeListProps([reply, legacy])} />);
    fireEvent.click(document.querySelector(".message-receipt-toggle")!);
    const body = document.querySelector(".message-receipt-body")!;
    expect(body.textContent).toContain("请复验改动");
    expect(body.textContent).toContain("结果见 #");
    expect(body.querySelector(".machine-message")).toBeNull();
  });

  it("将同轮进度、委派与内存过程合为回复上方一行折叠栏，主回复保留头像标题，展开/收起正常且支持右键查看过程", () => {
    const ask = makeMsg("rd", "把飞书群自动消息静默");
    const progress = makeMsg("rd-agy2", "收到，开始静默改造", {
      kind: "progress",
      parentMessageId: ask.id,
    });
    const delegation = makeMsg("rd-agy2", "@rd-agy 请复验静默改动", {
      kind: "delegation",
      mentions: ["rd-agy"],
      parentMessageId: ask.id,
      createdAt: new Date(baseTime + 21 * 60_000).toISOString(),
    });
    // 紧跟委派 37 秒后回复：buildTimeline 会把 reply 标成 grouped=true，折叠后主回复必须恢复显示头像和名字
    const reply = makeMsg("rd-agy2", "已按要求改好并交 rd-agy 复验", {
      parentMessageId: ask.id,
      createdAt: new Date(baseTime + 21 * 60_000 + 37_000).toISOString(),
    });
    const mainInv = makeInvocation(ask.id, "rd-agy2", { replyMessageId: reply.id });
    const traceSteps: TraceStep[] = [
      {
        id: "step-1",
        kind: "tool",
        tool: "command",
        summary: "pnpm test",
        status: "ok",
        startedAt: mainInv.startedAt!,
        endedAt: new Date(baseTime + 15_000).toISOString(),
      },
    ];

    function Harness() {
      const [menu, setMenu] = useState<ContextMenuState>();
      const [openMachineIds, setOpenMachineIds] = useState<ReadonlySet<string>>(new Set());
      return (
        <>
          <MessageList
            {...makeListProps([ask, progress, delegation, reply], {
              invocationList: [mainInv],
              traces: new Map([[mainInv.id, traceSteps]]),
              openMachineIds,
              setOpenMachineIds,
              openContextMenu: setMenu,
            })}
          />
          {menu && <ContextMenu menu={menu} onClose={() => setMenu(undefined)} />}
        </>
      );
    }

    render(<Harness />);

    // 默认折叠：不另画重复的 .trace-recap，进度与委派正文收进折叠栏
    expect(document.querySelector(".trace-recap")).toBeNull();
    expect(screen.queryByText("收到，开始静默改造")).toBeNull();
    expect(screen.getByText("已按要求改好并交 rd-agy 复验")).toBeTruthy();

    // 主回复恢复独立消息头（不因原 grouped=true 丢失头像与发送人）
    const hostArticle = document.querySelector<HTMLElement>(
      `article[data-message-id="${reply.id}"]`,
    )!;
    expect(hostArticle.classList.contains("grouped")).toBe(false);
    expect(hostArticle.querySelector("header strong")?.textContent).toBe("rd-agy2");

    // 折叠栏一行涵盖进度、委派、步骤与耗时
    const toggle = document.querySelector<HTMLButtonElement>(".turn-fold-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("rd-agy2 的过程");
    expect(toggle.textContent).toContain("1 条进度");
    expect(toggle.textContent).toContain("1 次委派");
    expect(toggle.textContent).toContain("运行 1 条命令");
    expect(toggle.textContent).toContain("用时 22 分 15 秒");

    // 点开：解除贴底，原地露出进度消息、委派卡和执行过程
    fireEvent.click(toggle);
    expect(releaseBottomPin).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("收到，开始静默改造")).toBeTruthy();
    expect(document.querySelector(`[data-message-id="${delegation.id}"]`)).toBeTruthy();
    expect(document.querySelector(".turn-fold-trace summary")?.textContent).toContain(
      "运行 1 条命令",
    );

    // 再点收起
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("收到，开始静默改造")).toBeNull();

    // 右键最终回复 → 「看这一轮过程」也能展开折叠栏
    fireEvent.contextMenu(hostArticle, { clientX: 40, clientY: 50 });
    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", { name: "看这一轮过程" }),
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("收到，开始静默改造")).toBeTruthy();
  });

  it("刷新后无内存 trace 时仍保留进度与委派摘要，并能右键展开", () => {
    const ask = makeMsg("rd", "改完交复验");
    const progress = makeMsg("rd-agy2", "开工进度", { kind: "progress", parentMessageId: ask.id });
    const reply = makeMsg("rd-agy2", "改好了", { parentMessageId: ask.id });
    function Harness() {
      const [menu, setMenu] = useState<ContextMenuState>();
      return (
        <>
          <MessageList
            {...makeListProps([ask, progress, reply], {
              openContextMenu: setMenu,
            })}
          />
          {menu && <ContextMenu menu={menu} onClose={() => setMenu(undefined)} />}
        </>
      );
    }
    render(<Harness />);
    const toggle = document.querySelector<HTMLButtonElement>(".turn-fold-toggle")!;
    expect(toggle.textContent).toContain("1 条进度");
    expect(toggle.textContent).not.toContain("用时");
    const hostArticle = document.querySelector<HTMLElement>(
      `article[data-message-id="${reply.id}"]`,
    )!;
    fireEvent.contextMenu(hostArticle, { clientX: 40, clientY: 50 });
    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", { name: "看这一轮过程" }),
    );
    expect(screen.getByText("开工进度")).toBeTruthy();
  });

  it("折叠委派下正在执行的子任务过程卡保持挂在最终回复下方，不重复挂载；失败/排队状态在收起态直接露出", () => {
    const ask = makeMsg("rd", "请改代码");
    const delegation = makeMsg("rd-agy2", "@rd-agy 请复验", {
      kind: "delegation",
      mentions: ["rd-agy"],
      parentMessageId: ask.id,
    });
    const delegation2 = makeMsg("rd-agy2", "@Codex 同步检查", {
      kind: "delegation",
      mentions: ["Codex"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "已交复验与检查", { parentMessageId: ask.id });

    const runningSub = makeInvocation(delegation.id, "rd-agy", {
      status: "running",
      finishedAt: undefined,
      requesterName: "rd-agy2",
      requesterType: "agent",
    });
    const failedSub = makeInvocation(delegation2.id, "Codex", {
      status: "failed",
      detail: "连接超时",
      requesterName: "rd-agy2",
      requesterType: "agent",
    });

    render(
      <MessageList
        {...makeListProps([ask, delegation, delegation2, reply], {
          invocationList: [runningSub, failedSub],
          traces: new Map([
            [
              runningSub.id,
              [
                {
                  id: "s1",
                  kind: "text",
                  text: "正在核对 im-hub.ts",
                  startedAt: runningSub.startedAt!,
                },
              ],
            ],
          ]),
        })}
      />,
    );

    // 正在执行的子任务卡片保持可见，且紧跟在宿主回复后面
    const cardsBefore = document.querySelectorAll(
      `.thinking-card[data-invocation-id="${runningSub.id}"]`,
    );
    expect(cardsBefore).toHaveLength(1);
    expect(screen.getByText("正在核对 im-hub.ts")).toBeTruthy();

    // 失败的子任务 chip 在收起态直接露出，不需展开就能重试
    expect(
      document.querySelectorAll(`.invocation-chip[data-invocation-id="${failedSub.id}"]`),
    ).toHaveLength(1);

    // 展开过程栏后：过程卡不重复、失败 chip 移到委派消息下且仍只有 1 个（无重复 data-invocation-id）
    fireEvent.click(document.querySelector<HTMLButtonElement>(".turn-fold-toggle")!);
    expect(
      document.querySelectorAll(`.thinking-card[data-invocation-id="${runningSub.id}"]`),
    ).toHaveLength(1);
    expect(
      document.querySelectorAll(`.invocation-chip[data-invocation-id="${failedSub.id}"]`),
    ).toHaveLength(1);
    expect(
      document
        .querySelector(`[data-message-id="${delegation2.id}"]`)!
        .querySelector(`.invocation-chip[data-invocation-id="${failedSub.id}"]`),
    ).toBeTruthy();
  });

  it("紧邻结果消息的紧凑回执并入原回复状态标，点击原地展开，且下游运行卡与异常状态不丢失", () => {
    const del = makeMsg("rd-agy2", "@rd-agy 请复验", { kind: "delegation", mentions: ["rd-agy"] });
    const result = makeMsg("rd-agy", "@rd-agy2 复验通过，建议合入", {
      parentMessageId: del.id,
      mentions: ["rd-agy2"],
    });
    const receipt = makeCompactReceipt("rd-agy", "rd-agy2", result);
    const followUp = makeInvocation(receipt.id, "rd-agy2", {
      status: "failed",
      detail: "需要重试",
      requesterName: "rd-agy",
      requesterType: "agent",
    });

    const toggleSelected = vi.fn();
    const { rerender } = render(
      <MessageList
        {...makeListProps([del, result, receipt], {
          invocationList: [followUp],
          share: {
            shareMode: true,
            selectedMessageIds: new Set(),
            toggleMessageSelected: toggleSelected,
          } as unknown as ComponentProps<typeof MessageList>["share"],
        })}
      />,
    );

    // 默认收起：只见结果消息 + 紧凑状态标，不见独立回执正文；失败下游 chip 直接露出
    expect(screen.getByText("@rd-agy2 复验通过，建议合入")).toBeTruthy();
    expect(document.querySelector(`[data-message-id="${receipt.id}"]`)).toBeNull();
    const receiptToggle = document.querySelector<HTMLButtonElement>(".message-receipt-toggle")!;
    expect(receiptToggle.textContent).toContain("已交回给 @rd-agy2");
    expect(receiptToggle.textContent).toContain(`#${receipt.seq}`);
    expect(
      document.querySelectorAll(`.invocation-chip[data-invocation-id="${followUp.id}"]`),
    ).toHaveLength(1);

    // 分享模式下点击展开回执不会误选宿主消息
    fireEvent.click(receiptToggle);
    expect(toggleSelected).not.toHaveBeenCalled();
    expect(releaseBottomPin).toHaveBeenCalledTimes(1);
    const receiptArticle = document.querySelector<HTMLElement>(
      `[data-message-id="${receipt.id}"]`,
    )!;
    expect(receiptArticle).toBeTruthy();
    expect(
      document.querySelectorAll(`.invocation-chip[data-invocation-id="${followUp.id}"]`),
    ).toHaveLength(1);

    // 展开后可单独选中该回执消息
    fireEvent.click(receiptArticle);
    expect(toggleSelected).toHaveBeenCalledWith(receipt.id);

    // 切到英文环境时复数与状态文案正确
    setLocalePreference("en");
    rerender(
      <MessageList
        {...makeListProps(
          [
            del,
            makeMsg("rd-agy", "p1", { kind: "progress", parentMessageId: del.id }),
            makeMsg("rd-agy", "p2", { kind: "progress", parentMessageId: del.id }),
            result,
            receipt,
          ],
          { invocationList: [followUp] },
        )}
      />,
    );
    expect(document.querySelector(".turn-fold-toggle")?.textContent).toContain(
      "2 progress updates",
    );
    expect(document.querySelector(".message-receipt-toggle")?.textContent).toContain(
      "Delivered to @rd-agy2",
    );
  });
});

describe("跳到折叠的同轮消息与并入回执自动展开并高亮", () => {
  const scrollIntoView = vi.fn();
  beforeEach(() => {
    scrollIntoView.mockClear();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
  });

  it("jumpToMessage 定位到进度、委派、紧凑回执时自动展开对应折叠块并高亮定位", async () => {
    const ask = makeMsg("rd", "请处理");
    const progress = makeMsg("rd-agy2", "进度 1", { kind: "progress", parentMessageId: ask.id });
    const delegation = makeMsg("rd-agy2", "@rd-agy 请复验", {
      kind: "delegation",
      mentions: ["rd-agy"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "已处理", { parentMessageId: ask.id });
    const review = makeMsg("rd-agy", "复验通过", {
      parentMessageId: delegation.id,
      mentions: ["rd-agy2"],
    });
    const receipt = makeCompactReceipt("rd-agy", "rd-agy2", review);
    const messages = [ask, progress, delegation, reply, review, receipt];

    let jumpApi!: ReturnType<typeof useMessageJump>;

    function JumpHarness() {
      const [list] = useState(messages);
      const [openMachineIds, setOpenMachineIds] = useState<ReadonlySet<string>>(new Set());
      const [expandedChatterIds, setExpandedChatterIds] = useState<ReadonlySet<string>>(new Set());
      const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<string>>(new Set());
      const messageListRef = useRef<HTMLDivElement>(null);
      const currentRoomIdRef = useRef("build");
      const win = useMessageWindow({ messages: list });
      const scroll = {
        messageListRef,
        messageScrollContentRef: { current: null },
        messagesEndRef: { current: null },
        setShadowHost: vi.fn(),
        setScrollContentElement: vi.fn(),
        handleMessageListScroll: vi.fn(),
        captureScrollAnchor: vi.fn(),
        bottomAnimationRef: useRef(0),
        detachAnimationCancelRef: useRef(undefined),
        releaseBottomPin: vi.fn(),
      } as unknown as MessageScroll;
      jumpApi = useMessageJump({
        gaps: NO_GAPS,
        addHistory: vi.fn(),
        firstSeq: undefined,
        messages: list,
        messagesLoaded: true,
        changes: new MessageChanges(),
        mergeFetched: vi.fn(),
        meta: {} as MetaResponse,
        authToken: "t",
        base: "",
        currentRoomId: "build",
        currentRoomIdRef,
        ...win,
        setOpenMachineIds,
        setExpandedChatterIds,
        setExpandedTurnIds,
        closeMobilePanel: vi.fn(),
        setError: vi.fn(),
        setGotoNotice: vi.fn(),
        scroll,
      });
      return (
        <MessageList
          {...makeListProps(list, {
            scroll,
            win,
            jump: jumpApi,
            openMachineIds,
            setOpenMachineIds,
            expandedChatterIds,
            setExpandedChatterIds,
            expandedTurnIds,
            setExpandedTurnIds,
          })}
        />
      );
    }

    render(<JumpHarness />);

    // 初始都处于折叠态
    expect(document.querySelector(`[data-message-id="${progress.id}"]`)).toBeNull();
    expect(document.querySelector(`[data-message-id="${delegation.id}"]`)).toBeNull();
    expect(document.querySelector(`[data-message-id="${receipt.id}"]`)).toBeNull();

    // 跳到进度消息：自动展开同轮折叠栏并高亮
    act(() => jumpApi.jumpToMessage(progress.id));
    await waitFor(() => {
      const target = document.querySelector(`[data-message-id="${progress.id}"]`);
      expect(target?.classList.contains("highlighted")).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenCalled();

    // 跳到委派消息：同时展开委派全文（openMachineIds）
    act(() => jumpApi.jumpToMessage(delegation.id));
    await waitFor(() => {
      const target = document.querySelector(`[data-message-id="${delegation.id}"]`);
      expect(target?.classList.contains("highlighted")).toBe(true);
      expect(target?.textContent).toContain("@rd-agy 请复验");
    });

    // 跳到并入结果消息的紧凑回执：自动展开原回执并高亮
    act(() => jumpApi.jumpToMessage(receipt.id));
    await waitFor(() => {
      const target = document.querySelector(`[data-message-id="${receipt.id}"]`);
      expect(target?.classList.contains("highlighted")).toBe(true);
    });
  });

  it("locateAttention 带 decisionId 跳到折叠委派或并入回执下的待决定调用时自动展开并对准该调用", async () => {
    const ask = makeMsg("rd", "请处理");
    const delegation = makeMsg("rd-agy2", "@Codex 请复验", {
      kind: "delegation",
      mentions: ["Codex"],
      parentMessageId: ask.id,
    });
    const reply = makeMsg("rd-agy2", "已交 Codex 复验", { parentMessageId: ask.id });
    const failedDel = makeInvocation(delegation.id, "Codex", {
      status: "failed",
      detail: "上游模型服务出错：需要决定",
      requesterName: "rd-agy2",
      requesterType: "agent",
    });
    const messages = [ask, delegation, reply];
    let jumpApi!: ReturnType<typeof useMessageJump>;

    function AttentionHarness() {
      const [list] = useState(messages);
      const [openMachineIds, setOpenMachineIds] = useState<ReadonlySet<string>>(new Set());
      const [expandedChatterIds, setExpandedChatterIds] = useState<ReadonlySet<string>>(new Set());
      const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<string>>(new Set());
      const messageListRef = useRef<HTMLDivElement>(null);
      const currentRoomIdRef = useRef("build");
      const win = useMessageWindow({ messages: list });
      const scroll = {
        messageListRef,
        messageScrollContentRef: { current: null },
        messagesEndRef: { current: null },
        setShadowHost: vi.fn(),
        setScrollContentElement: vi.fn(),
        handleMessageListScroll: vi.fn(),
        captureScrollAnchor: vi.fn(),
        bottomAnimationRef: useRef(0),
        detachAnimationCancelRef: useRef(undefined),
        releaseBottomPin: vi.fn(),
      } as unknown as MessageScroll;
      jumpApi = useMessageJump({
        gaps: NO_GAPS,
        addHistory: vi.fn(),
        firstSeq: undefined,
        messages: list,
        messagesLoaded: true,
        changes: new MessageChanges(),
        mergeFetched: vi.fn(),
        meta: {} as MetaResponse,
        authToken: "t",
        base: "",
        currentRoomId: "build",
        currentRoomIdRef,
        ...win,
        setOpenMachineIds,
        setExpandedChatterIds,
        setExpandedTurnIds,
        closeMobilePanel: vi.fn(),
        setError: vi.fn(),
        setGotoNotice: vi.fn(),
        scroll,
      });
      return (
        <MessageList
          {...makeListProps(list, {
            scroll,
            win,
            jump: jumpApi,
            invocationList: [failedDel],
            openMachineIds,
            setOpenMachineIds,
            expandedChatterIds,
            setExpandedChatterIds,
            expandedTurnIds,
            setExpandedTurnIds,
          })}
        />
      );
    }

    render(<AttentionHarness />);
    expect(document.querySelector(`[data-message-id="${delegation.id}"]`)).toBeNull();

    act(() => jumpApi.locateAttention(failedDel, delegation.seq, { focus: true }));
    await waitFor(() => {
      const target = document.querySelector<HTMLElement>(`[data-message-id="${delegation.id}"]`);
      expect(target?.classList.contains("highlighted")).toBe(true);
      expect(
        target?.querySelector(`.invocation-chip[data-invocation-id="${failedDel.id}"]`),
      ).toBeTruthy();
    });
    expect(scrollIntoView).toHaveBeenCalled();
  });
});

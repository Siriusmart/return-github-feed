// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation } from "@superhive/protocol";
import {
  AttentionRoomGroup,
  AttentionToasts,
  useAttention,
  type AttentionToast,
} from "./attention-alerts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const at = "2026-11-11T10:00:00.000Z";

function toast(index: number): AttentionToast {
  const invocation = {
    id: `00000000-0000-4000-8000-00000000030${index}`,
    roomId: "frontend",
    messageId: "00000000-0000-4000-8000-000000000201",
    agentId: "00000000-0000-4000-8000-000000000105",
    agentName: `agent-${index}`,
    requesterName: "Alice",
    requesterType: "human",
    status: "completed",
    attempts: 1,
    createdAt: at,
    updatedAt: at,
  } as Invocation;
  return { id: `t${index}`, kind: "unseen", invocation };
}

describe("attention opening", () => {
  it("resolves notification and toast clicks using the latest invocation and messages", () => {
    const onOpen = vi.fn();
    const initial = { ...toast(1).invocation, status: "running" } as Invocation;
    const waiting = {
      ...initial,
      status: "waiting_human",
      updatedAt: "2026-11-11T10:01:00.000Z",
    } as Invocation;
    const question = {
      id: "question",
      seq: 30,
      roomId: waiting.roomId,
      senderId: waiting.agentId,
      parentMessageId: waiting.messageId,
      kind: "question",
    } as ChatMessage;
    const notifications: Array<{ onclick?: () => void; close: () => void }> = [];
    class NotificationMock {
      static permission = "granted";
      onclick?: () => void;
      close = vi.fn();
      constructor() {
        notifications.push(this);
      }
    }
    vi.stubGlobal("Notification", NotificationMock);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    const { result, rerender } = renderHook(
      ({ messages }: { messages: ChatMessage[] }) =>
        useAttention({
          username: "Alice",
          isOwner: true,
          currentRoomId: "general",
          activeInvocations: new Map([[waiting.id, waiting]]),
          messages,
          preferences: { delivery: "system", sound: false },
          roomName: (id) => id,
          onOpen,
        }),
      { initialProps: { messages: [] as ChatMessage[] } },
    );
    act(() => {
      result.current.seed([initial]);
      result.current.observe(waiting);
    });
    expect(notifications).toHaveLength(1);
    rerender({ messages: [question] });
    act(() => notifications[0]!.onclick?.());
    expect(onOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: question.id, messageSeq: 30, invocation: waiting }),
    );
    act(() => result.current.open(initial));
    expect(onOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: question.id, invocation: waiting }),
    );
    focus.mockRestore();
    visibility.mockRestore();
  });
});

it("filters task alerts by Agent and restores still-pending alerts when cleared", () => {
  localStorage.clear();
  const selected = { ...toast(1).invocation, status: "waiting_human" } as const;
  const other = { ...toast(2).invocation, status: "waiting_human" } as const;
  const stranger = {
    ...toast(3).invocation,
    agentName: selected.agentName,
    requesterName: "Bob",
    status: "waiting_human",
  } as const;
  const { result, rerender } = renderHook(
    ({ agent }: { agent?: string }) =>
      useAttention({
        username: "Alice",
        isOwner: false,
        currentRoomId: "general",
        activeInvocations: new Map([selected, other, stranger].map((item) => [item.id, item])),
        preferences: { delivery: "page", sound: false, agent },
        roomName: (id) => id,
        onOpen: vi.fn(),
      }),
    { initialProps: { agent: selected.agentName.toUpperCase() } as { agent?: string } },
  );
  act(() => result.current.seed([selected, other, stranger]));
  expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([selected.id]);
  expect(result.current.items.map((item) => item.invocation.id)).toEqual([selected.id]);
  act(() => result.current.dismissAllToasts());
  rerender({});
  expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([other.id]);
  expect(result.current.items.map((item) => item.invocation.id)).toEqual([selected.id, other.id]);
});

describe("「需要你处理」按身份列", () => {
  // 同一个房间里四件停下来的活：成员 Bob 的提问、访客 ddd 等房主放行、Bob 那条派下去的子任务失败、Alice 自己的失败
  const bobQuestion = {
    ...toast(1).invocation,
    agentName: "agent-alpha",
    requesterName: "Bob",
    status: "waiting_human",
  } as Invocation;
  const guestApproval = {
    ...toast(2).invocation,
    agentName: "agent-beta",
    requesterName: "ddd",
    status: "blocked",
    blockReason: "guest_approval",
  } as Invocation;
  const subtaskFailed = {
    ...toast(3).invocation,
    agentName: "agent-gamma",
    requesterName: "agent-alpha",
    requesterType: "agent",
    parentInvocationId: bobQuestion.id,
    onBehalfOf: { id: "00000000-0000-4000-8000-000000000450", name: "Bob" },
    status: "failed",
  } as Invocation;
  const aliceFailed = {
    ...toast(4).invocation,
    agentName: "agent-alpha",
    requesterName: "Alice",
    status: "failed",
  } as Invocation;
  const all = [bobQuestion, guestApproval, subtaskFailed, aliceFailed];
  const view = (me: { username: string; isOwner: boolean; agent?: string }) =>
    renderHook(() =>
      useAttention({
        username: me.username,
        isOwner: me.isOwner,
        currentRoomId: "general",
        activeInvocations: new Map(all.map((item) => [item.id, item])),
        preferences: { delivery: "page", sound: false, agent: me.agent },
        roomName: (id) => id,
        onOpen: vi.fn(),
      }),
    );
  const ids = (items: readonly { invocation: Invocation }[]) =>
    items.map((item) => item.invocation.id).sort();
  const idsOf = (invocations: readonly Invocation[]) => invocations.map((item) => item.id).sort();

  it("房主照旧列出所有待处理的：成员、访客的任务和子任务失败都在，房间上的数字和「Agent 任务」一样", () => {
    localStorage.clear();
    const { result } = view({ username: "Alice", isOwner: true });
    expect(ids(result.current.items)).toEqual(idsOf(all));
    expect(result.current.byRoom.get("frontend")?.count).toBe(4);
    // 弹提示照旧只提醒和房主有关的：等房主放行的那条
    act(() => result.current.seed(all));
    expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([guestApproval.id]);
  });

  it("成员、访客只列和自己有关的", () => {
    localStorage.clear();
    const bob = view({ username: "Bob", isOwner: false });
    // Bob 自己的提问；子任务失败由委派它的 Agent 接着处理，不算 Bob 的；别人的不列
    expect(ids(bob.result.current.items)).toEqual([bobQuestion.id]);
    expect(bob.result.current.byRoom.get("frontend")?.count).toBe(1);
    bob.unmount();
    // 访客自己的任务在等房主放行：访客自己点不了，不列
    const guest = view({ username: "ddd", isOwner: false });
    expect(guest.result.current.items).toEqual([]);
    expect(guest.result.current.byRoom.get("frontend")).toBeUndefined();
  });

  it("选了 Agent：房主也只列那个 Agent 的", () => {
    localStorage.clear();
    const { result } = view({ username: "Alice", isOwner: true, agent: "Agent-Alpha" });
    expect(ids(result.current.items)).toEqual(idsOf([bobQuestion, aliceFailed]));
    expect(result.current.byRoom.get("frontend")?.count).toBe(2);
  });

  it("选了 Agent：报出筛掉了几条，只数按身份本该列出的", () => {
    localStorage.clear();
    const owner = view({ username: "Alice", isOwner: true, agent: "agent-alpha" });
    // 访客等放行（agent-beta）、子任务失败（agent-gamma）被筛掉
    expect(owner.result.current.filteredOut).toBe(2);
    owner.unmount();
    // Bob 本来就只列自己那条 agent-alpha 的提问：选 agent-beta 筛掉的就是这一条，别人的不算
    const bob = view({ username: "Bob", isOwner: false, agent: "agent-beta" });
    expect(bob.result.current.items).toEqual([]);
    expect(bob.result.current.filteredOut).toBe(1);
    bob.unmount();
    // 没选 Agent 时什么都没筛
    expect(view({ username: "Alice", isOwner: true }).result.current.filteredOut).toBe(0);
  });
});

describe("侧栏「需要你处理」的筛选标记", () => {
  const item = (id: string, agentName: string) => ({
    invocation: { ...toast(Number(id)).invocation, agentName } as Invocation,
    kind: "question" as const,
    roomId: "frontend",
    messageId: `m${id}`,
    at: new Date().toISOString(),
  });
  const renderGroup = (props: Partial<Parameters<typeof AttentionRoomGroup>[0]>) =>
    render(
      <AttentionRoomGroup
        items={[item("1", "agent-alpha")]}
        roomName={(id) => id}
        onOpen={vi.fn()}
        {...props}
      />,
    );

  it("没开筛选：标题行和原来一样，只有标题和数字", () => {
    renderGroup({});
    const group = screen.getByRole("region", { name: "需要你处理" });
    expect(group.querySelector(".attention-group-heading")?.textContent).toBe("需要你处理1");
    expect(within(group).queryByRole("button", { name: /只看/ })).toBeNull();
  });

  it("开着筛选：标题行写明只看谁，说明里写藏了几条、几张故障单，点了清除", () => {
    const onClear = vi.fn();
    renderGroup({ filter: { agent: "agent-alpha", hidden: 3, hiddenIncidents: 1, onClear } });
    const group = screen.getByRole("region", { name: "需要你处理" });
    const chip = within(group).getByRole("button", { name: "只看 agent-alpha" });
    expect(chip.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(chip.getAttribute("aria-describedby")!)?.textContent).toBe(
      "另有 3 条不是 agent-alpha 的，含 1 张故障单；点了看全部 Agent",
    );
    act(() => chip.click());
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("开着筛选、那个 Agent 没有待处理的：标题照样留着，数字是 0，免得以为别的都没了", () => {
    renderGroup({
      items: [],
      filter: { agent: "agent-beta", hidden: 2, hiddenIncidents: 0, onClear: vi.fn() },
    });
    const group = screen.getByRole("region", { name: "需要你处理" });
    expect(within(group).getByRole("button", { name: "只看 agent-beta" })).toBeTruthy();
    expect(group.querySelector(".attention-group-heading .panel-meta")?.textContent).toBe("0");
    expect(group.querySelectorAll("li")).toHaveLength(0);
  });

  it("开着筛选但什么都没筛掉、也没有待处理的：整块不出", () => {
    renderGroup({
      items: [],
      filter: { agent: "agent-beta", hidden: 0, hiddenIncidents: 0, onClear: vi.fn() },
    });
    expect(screen.queryByRole("region", { name: "需要你处理" })).toBeNull();
  });
});

describe("房间被删", () => {
  it("那个房间的「完成未看」和提示一起收起，别的房间不动", () => {
    localStorage.clear();
    const running = { ...toast(1).invocation, status: "running" } as Invocation;
    const done = { ...running, status: "completed", finishedAt: new Date().toISOString() };
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const { result } = renderHook(() =>
      useAttention({
        username: "Alice",
        isOwner: true,
        currentRoomId: "general",
        activeInvocations: new Map(),
        preferences: { delivery: "page", sound: false },
        roomName: (id) => id,
        onOpen: vi.fn(),
      }),
    );
    act(() => {
      result.current.seed([running]);
      result.current.observe(done as Invocation);
    });
    expect(result.current.unseenByRoom.get("frontend")).toBe(1);
    expect(result.current.toasts).toHaveLength(1);
    act(() => result.current.markRoomsSeen(["design"]));
    expect(result.current.unseenByRoom.get("frontend")).toBe(1);
    const child = { ...running, id: "child", sessionId: "child-session" };
    act(() => {
      result.current.seed([child]);
      result.current.observe({ ...child, status: "completed", finishedAt: done.finishedAt });
    });
    expect(result.current.unseenByRoom.get("frontend")).toBe(2);
    act(() => result.current.markRoomsSeen([], new Set(["child-session"])));
    expect(result.current.unseenByRoom.get("frontend")).toBe(1);
    expect(result.current.toasts.map((toast) => toast.invocation.id)).toEqual([done.id]);
    act(() => result.current.markRoomsSeen(["frontend"]));
    expect(result.current.unseenByRoom.get("frontend")).toBeUndefined();
    expect(result.current.toasts).toHaveLength(0);
    visibility.mockRestore();
  });
});

describe("AttentionToasts", () => {
  it("等你决定的提示显示房间和 Agent，普通完成不顶掉，点开定位不关掉", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    const decision = { ...toast(1), kind: "decide" } as const;
    render(
      <AttentionToasts
        toasts={[decision, toast(2), toast(3), toast(4)]}
        roomName={() => "Qbar"}
        onOpen={onOpen}
        onDismiss={onDismiss}
        onDismissAll={() => {}}
      />,
    );
    act(() => vi.advanceTimersByTime(60_000));
    const open = screen.getByRole("button", { name: /agent-1.*等你决定.*Qbar/ });
    act(() => open.click());
    expect(onOpen).toHaveBeenCalledWith(decision.invocation);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("keeps completed toasts until dismissed and folds older ones", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onDismissAll = vi.fn();
    render(
      <AttentionToasts
        toasts={[1, 2, 3, 4, 5].map(toast)}
        roomName={() => "frontend"}
        onOpen={() => {}}
        onDismiss={onDismiss}
        onDismissAll={onDismissAll}
      />,
    );
    // 不点就不消失：过一分钟还在，也没有被自动关掉
    act(() => vi.advanceTimersByTime(60_000));
    expect(onDismiss).not.toHaveBeenCalled();
    const region = screen.getByRole("region", { name: "任务提醒" });
    // 只摆最新三条，更早的折成「还有 n 条」
    expect(within(region).getAllByRole("status")).toHaveLength(3);
    expect(within(region).getByText("agent-5 做完了")).toBeTruthy();
    expect(within(region).queryByText("agent-1 做完了")).toBeNull();
    expect(within(region).getByText("还有 2 条")).toBeTruthy();
    act(() => within(region).getByRole("button", { name: "全部关闭" }).click());
    expect(onDismissAll).toHaveBeenCalledTimes(1);
  });

  it("shows no bar for a single toast", () => {
    render(
      <AttentionToasts
        toasts={[toast(1)]}
        roomName={() => "frontend"}
        onOpen={() => {}}
        onDismiss={() => {}}
        onDismissAll={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "全部关闭" })).toBeNull();
  });
});

describe("停下来等人的提醒一直留着", () => {
  const ids = {
    question: "00000000-0000-4000-8000-000000000401",
    done: "00000000-0000-4000-8000-000000000402",
    rd: "00000000-0000-4000-8000-000000000501",
    zaiAgent: "00000000-0000-4000-8000-000000000502",
  };
  /** zai 房间里，rd-claude 替 rd 转过去的活：发起方记成 Agent，服务端带出实际替 rd 做 */
  const relayed = (status: Invocation["status"], extra: Partial<Invocation> = {}) =>
    ({
      id: ids.question,
      roomId: "zai",
      messageId: "00000000-0000-4000-8000-000000000601",
      agentId: ids.zaiAgent,
      agentName: "rd-claude",
      requesterId: ids.zaiAgent,
      requesterName: "rd-claude",
      requesterType: "agent",
      onBehalfOf: { id: ids.rd, name: "rd" },
      status,
      attempts: 1,
      createdAt: at,
      updatedAt: at,
      ...extra,
    }) as Invocation;
  const running = relayed("running");
  const waiting = relayed("waiting_human", { updatedAt: "2026-11-11T10:01:00.000Z" });
  const answered = relayed("completed", {
    updatedAt: "2026-11-11T10:02:00.000Z",
    finishedAt: "2026-11-11T10:02:00.000Z",
    detail: "rd 已回答",
    detailText: { key: "invocation.answered", params: { name: "rd" } },
  });

  type Props = { username: string; currentRoomId: string; delivery?: "system" | "page" };
  function mount(initial: Props) {
    return renderHook(
      ({ username, currentRoomId, delivery = "page" }: Props) =>
        useAttention({
          username,
          isOwner: username === "rd",
          currentRoomId,
          activeInvocations: new Map(),
          preferences: { delivery, sound: false },
          roomName: (id) => id,
          onOpen: vi.fn(),
        }),
      { initialProps: initial },
    );
  }

  /** visible 当作人正看着（页面可见、窗口有焦点）；hidden 是切到后台 */
  function setVisibility(state: DocumentVisibilityState) {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    vi.spyOn(document, "hasFocus").mockReturnValue(state === "visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("转过去的活在等回答：提醒房主，访客收不到", () => {
    setVisibility("visible");
    const owner = mount({ username: "rd", currentRoomId: "build" });
    const guest = mount({ username: "ddd", currentRoomId: "build" });
    act(() => {
      for (const hook of [owner, guest]) {
        hook.result.current.seed([running]);
        hook.result.current.observe(waiting);
      }
    });
    expect(owner.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    expect(guest.result.current.toasts).toHaveLength(0);
  });

  it("别的房间委派的子任务等你决定：房主收到常驻提醒，切房、点开和重连都保留，处理后收起", () => {
    setVisibility("visible");
    const interrupted = relayed("timed_out", {
      agentName: "worker",
      parentInvocationId: "upstream",
      continuation: "delivered",
      detailText: { key: "bridge.crashedMidTurn" },
    });
    const owner = mount({ username: "rd", currentRoomId: "build" });
    act(() => {
      owner.result.current.observe(interrupted);
      owner.result.current.observe(interrupted);
    });
    expect(owner.result.current.toasts.map((item) => item.kind)).toEqual(["decide"]);
    act(() => owner.result.current.open(interrupted));
    owner.rerender({ username: "rd", currentRoomId: "zai" });
    act(() => owner.result.current.clearRooms(["zai"]));
    expect(owner.result.current.seenTargets).toHaveLength(0);
    expect(owner.result.current.toasts).toHaveLength(1);
    owner.unmount();

    const reloaded = mount({ username: "rd", currentRoomId: "build" });
    const waitingForAnswer = { ...waiting, id: ids.done };
    act(() => reloaded.result.current.seed([interrupted, waitingForAnswer]));
    expect(reloaded.result.current.toasts.map((item) => item.kind)).toEqual(["decide", "question"]);
    act(() => reloaded.result.current.observe({ ...interrupted, status: "running", attempts: 2 }));
    expect(reloaded.result.current.toasts.map((item) => item.kind)).toEqual(["question"]);
  });

  it("断线时子任务重试又中断，手动关闭记在最新一次，之后再次中断仍提醒，忽略后收起", () => {
    setVisibility("visible");
    const interrupted = relayed("failed", {
      parentInvocationId: "upstream",
      detailText: { key: "bridge.upstreamFailed" },
    });
    const hook = mount({ username: "rd", currentRoomId: "zai" });
    act(() => hook.result.current.seed([interrupted]));
    const latest = { ...interrupted, attempts: 2 };
    act(() => hook.result.current.seed([latest]));
    expect(hook.result.current.toasts.map((item) => item.kind)).toEqual(["decide"]);
    expect(hook.result.current.toasts[0]?.invocation.attempts).toBe(2);
    act(() => hook.result.current.dismissToast(hook.result.current.toasts[0]!.id));
    act(() => hook.result.current.seed([latest]));
    expect(hook.result.current.toasts).toHaveLength(0);
    const retry = { ...interrupted, attempts: 3 };
    act(() => hook.result.current.observe(retry));
    expect(hook.result.current.toasts.map((item) => item.kind)).toEqual(["decide"]);
    act(() => hook.result.current.observe({ ...retry, resolution: { kind: "dismissed", at } }));
    expect(hook.result.current.toasts).toHaveLength(0);
  });

  it("切到那个房间、页面切回前台、点开看过都不消失；答完就收起，不算「做完了」", () => {
    setVisibility("visible");
    const hook = mount({ username: "rd", currentRoomId: "build" });
    act(() => {
      hook.result.current.seed([running]);
      hook.result.current.observe(waiting);
    });
    hook.rerender({ username: "rd", currentRoomId: "zai" });
    setVisibility("hidden");
    setVisibility("visible");
    act(() => hook.result.current.markRoomsSeen(["zai"]));
    act(() => hook.result.current.open(waiting));
    expect(hook.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    hook.rerender({ username: "rd", currentRoomId: "build" });
    act(() => hook.result.current.observe(answered));
    expect(hook.result.current.toasts).toHaveLength(0);
    expect(hook.result.current.unseenByRoom.get("zai")).toBeUndefined();
  });

  it("正看着那个房间时等你回答也弹；完成类在当前房间照旧不弹，切过去不收、要真看到结果", () => {
    setVisibility("visible");
    const hook = mount({ username: "rd", currentRoomId: "zai" });
    const doneRunning = relayed("running", { id: ids.done });
    const done = relayed("completed", { id: ids.done, finishedAt: new Date().toISOString() });
    act(() => {
      hook.result.current.seed([running, doneRunning]);
      hook.result.current.observe(waiting);
      hook.result.current.observe(done);
    });
    expect(hook.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    // 不在那个房间时完成照旧弹；回到那个房间收起，等你回答的留着
    hook.rerender({ username: "rd", currentRoomId: "build" });
    act(() => hook.result.current.observe({ ...done, attempts: 2, status: "running" }));
    act(() => hook.result.current.observe({ ...done, attempts: 2 }));
    expect(hook.result.current.toasts.map((toast) => toast.kind).sort()).toEqual([
      "question",
      "unseen",
    ]);
    hook.rerender({ username: "rd", currentRoomId: "zai" });
    expect(hook.result.current.toasts.map((toast) => toast.kind).sort()).toEqual([
      "question",
      "unseen",
    ]);
    // 回到那个房间后，对话流盯着的只有完成这一条，等人的不在里面
    expect(hook.result.current.seenTargets.map((target) => target.invocationId)).toEqual([
      ids.done,
    ]);
  });

  it("手动关掉的刷新后不再出来；没关过的刷新后重新出来", () => {
    setVisibility("visible");
    const first = mount({ username: "rd", currentRoomId: "build" });
    act(() => {
      first.result.current.seed([running]);
      first.result.current.observe(waiting);
    });
    first.unmount();
    // 刷新：快照里还在等回答，提醒重新摆出来
    const reloaded = mount({ username: "rd", currentRoomId: "build" });
    act(() => reloaded.result.current.seed([waiting]));
    expect(reloaded.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    act(() => reloaded.result.current.dismissToast(reloaded.result.current.toasts[0]!.id));
    expect(reloaded.result.current.toasts).toHaveLength(0);
    reloaded.unmount();
    const again = mount({ username: "rd", currentRoomId: "build" });
    act(() => again.result.current.seed([waiting]));
    expect(again.result.current.toasts).toHaveLength(0);
    // 同一条调用重试后又问了：照样提醒
    act(() => again.result.current.observe({ ...waiting, attempts: 2 }));
    expect(again.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    // 答完了：手动关过的记录也清掉，不会一直攒着
    act(() => again.result.current.seed([]));
    expect(again.result.current.toasts).toHaveLength(0);
    expect(localStorage.getItem("superhive.attention-dismissed.rd")).toBe("[]");
  });

  it("快照比提示旧时不动；断线时别处答完了，重连后的快照里不在等了就收起", () => {
    setVisibility("visible");
    const hook = mount({ username: "rd", currentRoomId: "build" });
    act(() => {
      hook.result.current.seed([running]);
      hook.result.current.observe(waiting);
    });
    // 拉取途中刚推来「等你回答」，晚到的快照还是执行中：留着
    act(() => hook.result.current.seed([running]));
    expect(hook.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    // 重连：快照里这条已经不在了（别的设备上答完了）
    act(() => hook.result.current.seed([]));
    expect(hook.result.current.toasts).toHaveLength(0);
  });

  it("系统通知：等你回答的带 requireInteraction，答完用同一个 tag 收掉；完成的不带", () => {
    const created: Array<{ title: string; options: NotificationOptions; close: () => void }> = [];
    class NotificationMock {
      static permission = "granted";
      onclick?: () => void;
      onclose?: () => void;
      close = vi.fn();
      constructor(
        public title: string,
        public options: NotificationOptions,
      ) {
        created.push(this);
      }
    }
    vi.stubGlobal("Notification", NotificationMock);
    setVisibility("hidden");
    const hook = mount({ username: "rd", currentRoomId: "build", delivery: "system" });
    const doneRunning = relayed("running", { id: ids.done });
    act(() => {
      hook.result.current.seed([running, doneRunning]);
      hook.result.current.observe(waiting);
      hook.result.current.observe(
        relayed("completed", { id: ids.done, finishedAt: new Date().toISOString() }),
      );
    });
    expect(created.map((item) => [item.options.tag, item.options.requireInteraction])).toEqual([
      [`superhive-attention-${ids.question}`, true],
      [`superhive-attention-${ids.done}`, undefined],
    ]);
    // 等你回答的页面里也留一条，人回到页面时还在；完成的有系统通知就够了
    expect(hook.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    act(() => hook.result.current.observe(answered));
    expect(created[0]!.close).toHaveBeenCalled();
    expect(created[1]!.close).not.toHaveBeenCalled();
    expect(hook.result.current.toasts).toHaveLength(0);
  });

  it("页面可见但窗口没焦点（被别的窗口盖着、露出一角）：不算在看，照样弹系统通知", () => {
    const created: Array<{ title: string }> = [];
    class NotificationMock {
      static permission = "granted";
      onclick?: () => void;
      close = vi.fn();
      constructor(public title: string) {
        created.push(this);
      }
    }
    vi.stubGlobal("Notification", NotificationMock);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const hook = mount({ username: "rd", currentRoomId: "zai", delivery: "system" });
    const doneRunning = relayed("running", { id: ids.done });
    act(() => {
      hook.result.current.seed([running, doneRunning]);
      hook.result.current.observe(
        relayed("completed", { id: ids.done, finishedAt: new Date().toISOString() }),
      );
    });
    // 做完的就在开着的这个房间里，但人没在看：弹系统通知
    expect(created).toHaveLength(1);
    // 窗口有焦点了才算在看：同一个房间再做完一次不弹
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    act(() => {
      hook.result.current.observe({ ...doneRunning, attempts: 2 });
      hook.result.current.observe(
        relayed("completed", {
          id: ids.done,
          attempts: 2,
          finishedAt: new Date().toISOString(),
        }),
      );
    });
    expect(created).toHaveLength(1);
  });

  it("开在客户端「别人的服务器」里：页面没有通知权限也交给客户端弹，答完让客户端收掉", () => {
    class NotificationMock {
      static permission = "denied";
      constructor() {
        throw new Error("不该由页面自己弹");
      }
    }
    vi.stubGlobal("Notification", NotificationMock);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 Chrome/140 Electron/45.4.1 SuperHiveRemote/1",
    );
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const lines = () =>
      debug.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[superhive-rooms] "))
        .map(
          (line) => JSON.parse(line.slice("[superhive-rooms] ".length)) as Record<string, unknown>,
        );
    setVisibility("hidden");
    const hook = mount({ username: "rd", currentRoomId: "build", delivery: "system" });
    const doneRunning = relayed("running", { id: ids.done });
    act(() => {
      hook.result.current.seed([running, doneRunning]);
      hook.result.current.observe(waiting);
      hook.result.current.observe(
        relayed("completed", { id: ids.done, finishedAt: new Date().toISOString() }),
      );
    });
    expect(lines()).toEqual([
      {
        kind: "toast",
        roomId: waiting.roomId,
        title: `${waiting.agentName} 在等你回答`,
        body: expect.stringContaining(`# ${waiting.roomId}`),
        tag: `attention-${ids.question}`,
        waiting: true,
      },
      expect.objectContaining({ kind: "toast", tag: `attention-${ids.done}`, waiting: false }),
    ]);
    // 和页面自己弹时一样：等你回答的页面里也留一条，完成的交给系统通知
    expect(hook.result.current.toasts.map((toast) => toast.kind)).toEqual(["question"]);
    debug.mockClear();
    act(() => hook.result.current.observe(answered));
    expect(lines()).toEqual([
      { kind: "toast-close", roomId: waiting.roomId, tag: `attention-${ids.question}` },
    ]);
  });

  it("待答和待放行混排时，短标题区分状态，跳转按钮仍读出完整姓名、状态和详情", () => {
    const question = { ...toast(1), kind: "question" as const };
    const approval = { ...toast(2), kind: "approval" as const };
    question.invocation.agentName = "Mira";
    question.invocation.detail = "请确认素材";
    approval.invocation.agentName = "Lin";
    approval.invocation.detail = "请核对请求";
    const onOpen = vi.fn();
    render(
      <AttentionToasts
        toasts={[approval, question]}
        roomName={() => "web"}
        onOpen={onOpen}
        onDismiss={() => {}}
        onDismissAll={() => {}}
      />,
    );
    const openQuestion = screen.getByRole("button", { name: "Mira 在等你回答 # web · 请确认素材" });
    const openApproval = screen.getByRole("button", {
      name: "Lin 的任务等你放行 # web · 请核对请求",
    });
    expect(openQuestion.querySelector(".attention-toast-short")?.textContent).toBe("Mira 等回答");
    expect(openApproval.querySelector(".attention-toast-short")?.textContent).toBe("Lin 等放行");
    openApproval.click();
    expect(onOpen).toHaveBeenCalledWith(approval.invocation);
  });

  it("堆多了：等你回答的排最前，不会被后来的完成提醒顶掉", () => {
    const question = { ...toast(9), kind: "question" as const, id: "q" };
    render(
      <AttentionToasts
        toasts={[question, ...[1, 2, 3, 4, 5].map(toast)]}
        roomName={() => "frontend"}
        onOpen={() => {}}
        onDismiss={() => {}}
        onDismissAll={() => {}}
      />,
    );
    const shown = within(screen.getByRole("region", { name: "任务提醒" })).getAllByRole("status");
    expect(shown.map((item) => item.querySelector("strong")?.textContent)).toEqual([
      "agent-9 在等你回答",
      "agent-4 做完了",
      "agent-5 做完了",
    ]);
    expect(screen.getByText("还有 3 条")).toBeTruthy();
  });

  it("超过上限时只收起最早的完成提醒，等你回答的留着", () => {
    setVisibility("visible");
    const hook = mount({ username: "rd", currentRoomId: "build" });
    act(() => {
      hook.result.current.seed([running]);
      hook.result.current.observe(waiting);
      for (let index = 0; index < 25; index += 1) {
        const id = `00000000-0000-4000-8000-0000000007${String(index).padStart(2, "0")}`;
        hook.result.current.observe(relayed("running", { id }));
        hook.result.current.observe(
          relayed("completed", { id, finishedAt: new Date().toISOString() }),
        );
      }
    });
    const kinds = hook.result.current.toasts.map((toast) => toast.kind);
    expect(kinds).toHaveLength(20);
    expect(kinds[0]).toBe("question");
  });
});

describe("完成类提醒真看到了才收起（rd #12422）", () => {
  const room = "frontend";
  const done = (index: number, extra: Partial<Invocation> = {}) =>
    ({
      ...toast(index).invocation,
      roomId: room,
      agentName: `agent-${index}`,
      replyMessageId: `reply-${index}`,
      finishedAt: new Date().toISOString(),
      ...extra,
    }) as Invocation;
  const running = (index: number) => ({ ...done(index), status: "running" }) as Invocation;
  const key = (index: number, kind = "unseen", attempts = 1) =>
    `${toast(index).invocation.id}:${kind}:${attempts}`;

  type Props = { currentRoomId: string; seen?: ReadonlySet<string> };
  function mount(onSeen = vi.fn()) {
    localStorage.clear();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const hook = renderHook(
      ({ currentRoomId, seen }: Props) =>
        useAttention({
          username: "Alice",
          isOwner: true,
          currentRoomId,
          activeInvocations: new Map(),
          preferences: { delivery: "page", sound: false },
          roomName: (id) => id,
          onOpen: vi.fn(),
          ...(seen ? { seen } : {}),
          onSeen,
        }),
      { initialProps: { currentRoomId: "general" } as Props },
    );
    // 同一个房间里做完了三条
    act(() => {
      hook.result.current.seed([running(1), running(2), running(3)]);
      for (const index of [1, 2, 3]) hook.result.current.observe(done(index));
    });
    return { hook, onSeen };
  }
  const toastAgents = (hook: ReturnType<typeof mount>["hook"]) =>
    hook.result.current.toasts.map((item) => item.invocation.agentName).sort();

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("点一条只收这一条：同一个房间别的完成提示和「完成未看」还在，看过的那条记进已读状态", () => {
    const { hook, onSeen } = mount();
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-2", "agent-3"]);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(3);
    act(() => hook.result.current.open(done(1)));
    // open 会切到那个房间
    hook.rerender({ currentRoomId: room });
    expect(toastAgents(hook)).toEqual(["agent-2", "agent-3"]);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(2);
    expect(onSeen).toHaveBeenCalledTimes(1);
    expect(onSeen).toHaveBeenLastCalledWith([key(1)]);
    // 剩下两条交给对话流盯着：看回复那条消息
    expect(hook.result.current.seenTargets).toEqual([
      { key: key(2), invocationId: done(2).id, replyMessageId: "reply-2" },
      { key: key(3), invocationId: done(3).id, replyMessageId: "reply-3" },
    ]);
  });

  it("切到那个房间、页面切到后台再回来都不收", () => {
    const { hook, onSeen } = mount();
    hook.rerender({ currentRoomId: room });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-2", "agent-3"]);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(3);
    expect(onSeen).not.toHaveBeenCalled();
  });

  it("别的设备上看过哪条收哪条；同一条重试后又做完是新的，以前看过的收不掉它", () => {
    const { hook } = mount();
    hook.rerender({ currentRoomId: "general", seen: new Set([key(2)]) });
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-3"]);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(2);
    // 第 2 条重试后又做完：键里的第几次执行变了，照样提醒
    act(() => {
      hook.result.current.observe({ ...done(2), attempts: 2, status: "running" } as Invocation);
      hook.result.current.observe({ ...done(2), attempts: 2 });
    });
    hook.rerender({ currentRoomId: "general", seen: new Set([key(2), key(3)]) });
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-2"]);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(2);
    // 推送先到、完成后到：不再提醒
    act(() => {
      hook.result.current.observe(running(4));
      hook.result.current.observe(done(4));
    });
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-2", "agent-4"]);
    hook.rerender({ currentRoomId: "general", seen: new Set([key(2), key(3), key(5)]) });
    act(() => {
      hook.result.current.observe(running(5));
      hook.result.current.observe(done(5));
    });
    expect(toastAgents(hook)).toEqual(["agent-1", "agent-2", "agent-4"]);
  });

  it("点 ×、「全部关闭」也算看过：「完成未看」一起收起，记进已读状态；失败的一样", () => {
    const { hook, onSeen } = mount();
    const first = hook.result.current.toasts.find(
      (item) => item.invocation.agentName === "agent-1",
    );
    act(() => hook.result.current.dismissToast(first!.id));
    expect(hook.result.current.unseenByRoom.get(room)).toBe(2);
    expect(onSeen).toHaveBeenLastCalledWith([key(1)]);
    act(() => {
      hook.result.current.observe(running(4));
      hook.result.current.observe({ ...done(4), status: "failed" } as Invocation);
    });
    expect(hook.result.current.toasts.map((item) => item.kind).sort()).toEqual([
      "failed",
      "unseen",
      "unseen",
    ]);
    act(() => hook.result.current.dismissAllToasts());
    expect(hook.result.current.toasts).toEqual([]);
    expect(hook.result.current.unseenByRoom.get(room)).toBeUndefined();
    expect([...(onSeen.mock.lastCall?.[0] ?? [])].sort()).toEqual(
      [key(2), key(3), key(4, "failed")].sort(),
    );
  });
});

describe("房间「标为已看」（rd-mini #1494）", () => {
  const room = "frontend";
  const done = (index: number, finishedAt: string, roomId = room) =>
    ({
      ...toast(index).invocation,
      roomId,
      agentName: `agent-${index}`,
      replyMessageId: `reply-${index}`,
      finishedAt,
    }) as Invocation;
  const running = (index: number, roomId = room) =>
    ({ ...done(index, at, roomId), status: "running" }) as Invocation;
  const key = (index: number) => `${toast(index).invocation.id}:unseen:1`;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  type Props = { clearedAt?: Record<string, string>; agent?: string };
  function mount() {
    localStorage.clear();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const onSeen = vi.fn();
    const onClearRooms = vi.fn();
    const hook = renderHook(
      ({ clearedAt, agent }: Props) =>
        useAttention({
          username: "Alice",
          isOwner: true,
          currentRoomId: "general",
          activeInvocations: new Map(),
          preferences: { delivery: "page", sound: false, agent },
          roomName: (id) => id,
          onOpen: vi.fn(),
          onSeen,
          ...(clearedAt ? { clearedAt } : {}),
          onClearRooms,
        }),
      { initialProps: {} as Props },
    );
    // frontend 做完了三条（最早的是 agent-2），别的房间做完了一条
    act(() => {
      hook.result.current.seed([running(1), running(2), running(3), running(4, "backend")]);
      hook.result.current.observe(done(1, minutesAgo(5)));
      hook.result.current.observe(done(2, minutesAgo(9)));
      hook.result.current.observe(done(3, minutesAgo(1)));
      hook.result.current.observe(done(4, minutesAgo(2), "backend"));
    });
    const unseenAgents = () =>
      hook.result.current.items
        .filter((item) => item.kind === "unseen" && item.roomId === room)
        .map((item) => item.invocation.agentName);
    return { hook, onSeen, onClearRooms, unseenAgents };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("「跳转」的完成未看结果按完成时间排序，菜单按房间计数，待处理计数不包含这些结果", () => {
    const { hook, unseenAgents } = mount();
    expect(unseenAgents()).toEqual(["agent-2", "agent-1", "agent-3"]);
    expect(hook.result.current.byRoom.size).toBe(0);
    expect(hook.result.current.unseenByRoom.get(room)).toBe(3);
    expect(hook.result.current.unseenByRoom.get("backend")).toBe(1);
  });

  it("按 Agent 筛选时，菜单计数跟随「跳转」的未看结果，取消筛选后其他结果还在", () => {
    const { hook, unseenAgents, onSeen } = mount();
    hook.rerender({ agent: "agent-2" });
    expect(unseenAgents()).toEqual(["agent-2"]);
    expect([...hook.result.current.unseenByRoom]).toEqual([[room, 1]]);
    hook.rerender({});
    expect(hook.result.current.unseenByRoom.get(room)).toBe(3);
    expect(hook.result.current.unseenByRoom.get("backend")).toBe(1);
    expect(onSeen).not.toHaveBeenCalled();
  });

  it("一次清掉这个房间的：「完成未看」和完成提示都收起，按条记进已读状态，再记下时间；别的房间不动", () => {
    const { hook, onSeen, onClearRooms } = mount();
    const before = new Date().toISOString();
    act(() => hook.result.current.clearRooms([room]));
    expect(hook.result.current.unseenByRoom.get(room)).toBeUndefined();
    expect(hook.result.current.unseenByRoom.get("backend")).toBe(1);
    expect(hook.result.current.toasts.map((item) => item.invocation.agentName)).toEqual([
      "agent-4",
    ]);
    expect([...(onSeen.mock.lastCall?.[0] ?? [])].sort()).toEqual([key(1), key(2), key(3)].sort());
    expect(onClearRooms).toHaveBeenCalledTimes(1);
    const cleared = onClearRooms.mock.lastCall?.[0] as Record<string, string>;
    expect(Object.keys(cleared)).toEqual([room]);
    expect(cleared[room]! >= before).toBe(true);
  });

  it("时钟慢了也盖得住：记的时间不早于这个房间最后做完的那条", () => {
    const { hook, onClearRooms } = mount();
    const late = new Date(Date.now() + 10 * 60_000).toISOString();
    act(() => {
      hook.result.current.observe(running(5));
      hook.result.current.observe(done(5, late));
    });
    act(() => hook.result.current.clearRooms([room]));
    expect(onClearRooms).toHaveBeenLastCalledWith({ [room]: late });
  });

  it("别的设备上标为已看：这台记着、那台不知道的也收起，之后才做完的照样挂上", () => {
    const { hook, onSeen, unseenAgents } = mount();
    // 那台设备 3 分钟前点的：这台的 agent-2、agent-1 在那之前做完，agent-3 在那之后
    hook.rerender({ clearedAt: { [room]: minutesAgo(3) } });
    expect(unseenAgents()).toEqual(["agent-3"]);
    expect(hook.result.current.toasts.map((item) => item.invocation.agentName).sort()).toEqual([
      "agent-3",
      "agent-4",
    ]);
    // 别的设备推来的不再写回去
    expect(onSeen).not.toHaveBeenCalled();
    // 推送晚到、那条在标为已看之前就做完了：不再挂上；之后做完的照常
    act(() => {
      hook.result.current.observe(running(6));
      hook.result.current.observe(done(6, minutesAgo(4)));
      hook.result.current.observe(running(7));
      hook.result.current.observe(done(7, minutesAgo(0)));
    });
    expect(unseenAgents()).toEqual(["agent-3", "agent-7"]);
  });
});

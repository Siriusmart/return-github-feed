// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import AgentRoom from "./agent-room";
import { drawSeat } from "./agent-room-art";
import { roomScene, type RoomSceneData } from "./agent-room-state";

vi.mock("./agent-room-art", () => ({ drawSeat: vi.fn(), drawWall: vi.fn(), drawTable: vi.fn() }));

const stamp = "2026-12-28T01:00:00Z";
const now = Date.parse(stamp);
function bot(name: string, extra: Partial<Participant> = {}): Participant {
  return {
    id: name,
    username: name,
    roomId: "build",
    type: "agent",
    status: "online",
    joinedAt: stamp,
    lastSeenAt: stamp,
    ...extra,
  };
}
function msg(seq: number, name: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: String(seq),
    seq,
    senderId: name,
    senderName: name,
    senderType: name === "Alice" ? "human" : "agent",
    content: "发言 " + seq,
    roomId: "build",
    mentions: [],
    traceId: "a",
    hopCount: 0,
    createdAt: stamp,
    ...extra,
  };
}
function job(name: string, extra: Partial<Invocation> = {}): Invocation {
  return {
    id: "job-" + name,
    messageId: "1",
    agentId: name,
    agentName: name,
    roomId: "build",
    requesterName: "Alice",
    requesterType: "human",
    status: "running",
    createdAt: stamp,
    updatedAt: stamp,
    attempts: 1,
    ...extra,
  };
}
function data(
  jobs: Invocation[] = [],
  messages: ChatMessage[] = [],
  extra: Partial<RoomSceneData> = {},
): RoomSceneData {
  return {
    roomId: "build",
    username: "Alice",
    isOwner: true,
    participants: [bot("Bot")],
    messages,
    invocations: new Map(jobs.map((item) => [item.id, item])),
    tasks: new Map(),
    busyElsewhere: new Set(),
    pendingApprovals: new Set(),
    ...extra,
  };
}

describe("3D 房间投影", () => {
  it("只显示当前房间可见的 Agent 和当前会话的任务，不用房间级忙碌覆盖其它会话", () => {
    const scene = roomScene(
      data(
        [job("Bot", { sessionId: "x" }), job("Z", { roomId: "other" })],
        [msg(1, "Bot", { sessionId: "x" }), msg(2, "Bot", { roomId: "other" })],
        {
          participants: [
            bot("Bot", { status: "busy" }),
            bot("Z"),
            bot("Alice", { type: "human" }),
            bot("H", { hidden: true }),
            bot("A", { roomId: "other" }),
          ],
          busyElsewhere: new Set(["bot"]),
        },
      ),
      now,
    );
    expect(scene.seats.map((s) => [s.agent.id, s.mode, s.task, s.output])).toEqual([
      ["Bot", "lounge", undefined, undefined],
      ["Z", "lounge", undefined, undefined],
    ]);
    const child = data(
      [job("Bot", { sessionId: "x" })],
      [msg(1, "Bot"), msg(2, "Bot", { sessionId: "x" })],
      { sessionId: "x" },
    );
    expect(roomScene(child, now).seats[0]).toMatchObject({ mode: "desk", output: { seq: 2 } });
  });
  it("重新加入的同名 Agent 不继承旧输出、屏幕或待办", () => {
    const old = job("Bot", { status: "waiting_human" });
    const room = data([old], [msg(1, "Bot")], {
      participants: [bot("Bot", { id: "new" })],
      tasks: new Map([["bot", [old]]]),
    });
    expect(roomScene(room, now).seats[0]).toMatchObject({
      mode: "lounge",
      attention: false,
      task: undefined,
      output: undefined,
    });
  });
  it("同一条派发及其后续接话围桌，按消息序号突出发言者，其它并行任务仍在工位", () => {
    const room = data(
      [
        job("Bot", { status: "completed" }),
        job("C", { messageId: "2" }),
        job("D", { messageId: "3" }),
      ],
      [
        msg(1, "Alice"),
        msg(2, "Bot"),
        msg(3, "Alice", { traceId: "b" }),
        msg(5, "C"),
        msg(4, "C"),
        msg(6, "Bot", { kind: "receipt" }),
      ],
      { participants: [bot("D"), bot("C"), bot("Bot")] },
    );
    const scene = roomScene(room, now);
    expect(scene.tables).toHaveLength(1);
    expect(scene.tables[0]?.speech?.seq).toBe(5);
    expect(scene.tables[0]?.seats.map((s) => [s.agent.id, s.label, s.speaker])).toEqual([
      ["Bot", "讨论中", false],
      ["C", "发言", true],
    ]);
    expect(scene.singles[0]).toMatchObject({ agent: { id: "D" }, mode: "desk" });
    expect(scene.expires).toBe(Infinity);
    const split = roomScene(
      { ...room, messages: [...room.messages, msg(7, "Alice", { kind: "topic" })] },
      now,
    );
    expect(split.tables).toHaveLength(0);
  });
  it("派发已翻出消息窗口时仍可围桌，回执或委派不串入原讨论", () => {
    const room = data([job("Bot"), job("C")], [], { participants: [bot("Bot"), bot("C")] });
    expect(roomScene(room, now).tables).toHaveLength(1);
    for (const kind of ["receipt", "delegation"] as const) {
      expect(roomScene({ ...room, messages: [msg(1, "Bot", { kind })] }, now).tables).toHaveLength(
        0,
      );
    }
  });
  it("讨论结束只留最后一句 45 秒，随后回到空闲状态", () => {
    const room = data(
      [job("Bot", { status: "completed" }), job("C", { status: "completed" })],
      [msg(1, "Alice"), msg(2, "Bot")],
      { participants: [bot("Bot"), bot("C")] },
    );
    expect(roomScene(room, now + 44999).expires).toBe(now + 45000);
    const after = roomScene(room, now + 45000);
    expect(after.tables).toHaveLength(0);
    expect(after.singles.map((s) => s.mode)).toEqual(["lounge", "lounge"]);
  });
  it("撤回、删除、服务端回执都不能成为屏幕输出，已撤回派发不显示过程", () => {
    const room = data(
      [job("Bot")],
      [
        msg(1, "Alice", { deletedAt: stamp }),
        msg(2, "Bot"),
        msg(3, "Bot", { kind: "question", withdrawn: { reason: "解决", at: stamp } }),
        msg(4, "Bot", { deletedAt: stamp }),
        msg(5, "Bot", { kind: "receipt" }),
        msg(6, "Bot", { kind: "schedule" }),
      ],
    );
    expect(roomScene(room, now).seats[0]).toMatchObject({ task: undefined, output: { seq: 2 } });
    const question = job("Bot", { status: "waiting_human" });
    expect(
      roomScene({ ...room, invocations: new Map([[question.id, question]]) }, now).seats[0],
    ).toMatchObject({
      task: { messageRecalled: true },
      attention: true,
      label: "待回答",
    });
  });
  it.each([
    [job("Bot", { status: "waiting_human" }), "待回答", true],
    [job("Bot", { status: "waiting_human", requesterName: "Bob" }), "等待回复", false],
    [job("Bot", { status: "blocked", blockReason: "guest_approval" }), "空闲", false],
    [job("Bot", { status: "failed", detail: "上游模型服务出错" }), "等你决定", true],
    [job("Bot", { status: "failed" }), "失败", false],
    [job("Bot", { status: "cancelling" }), "停止中", false],
    [job("Bot", { status: "queued" }), "排队中", false],
  ] as const)("按查看者身份显示 %s 的状态", (task, label, attention) => {
    const scene = roomScene(data([task], [], { isOwner: false }), now);
    expect(scene.seats[0]).toMatchObject({ label, attention });
  });
  it("有阻塞提问的任务优先于同名当前执行和旧失败", () => {
    const question = job("Bot", { status: "waiting_human", id: "ask" });
    const other = job("Bot");
    const scene = roomScene(
      data([job("Bot", { status: "failed" })], [], {
        tasks: new Map([["bot", [question, other]]]),
      }),
      now,
    );
    expect(scene.seats[0]?.task).toBe(question);
  });
});

function renderRoom(input: RoomSceneData) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const callbacks = { onMessage: vi.fn(), onTask: vi.fn() };
  const view = render(<AgentRoom {...input} {...callbacks} />);
  return {
    ...view,
    ...callbacks,
    update: (next: RoomSceneData) => view.rerender(<AgentRoom {...next} {...callbacks} />),
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("3D 房间操作与绘制", () => {
  it("同一成员的最新输出可更新，撤回时立即移除，关闭后焦点回到屏幕", () => {
    const initial = data([job("Bot")], [msg(2, "Bot")]);
    const view = renderRoom(initial);
    const button = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByText("发言 2")).toBeTruthy();
    view.update({ ...initial, messages: [msg(2, "Bot", { deletedAt: stamp })] });
    expect(screen.queryByText("发言 2")).toBeNull();
    expect(screen.getByText("（暂无输出）")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("点头顶标记定位执行中的授权或提问，处理后不再显示，对话流中的任务仍可定位", () => {
    const approval = msg(2, "Bot", {
      kind: "question",
      approval: { requestId: "req", tool: "test" },
    });
    const base = data([job("Bot")], [approval]);
    const view = renderRoom({ ...base, pendingApprovals: new Set(["2"]) });
    fireEvent.click(screen.getByRole("button", { name: "Bot · 待放行" }));
    expect(view.onMessage).toHaveBeenCalledWith(approval);
    view.update(base);
    expect(screen.queryByText(/待放行/)).toBeNull();
    view.update(data([job("Bot", { status: "waiting_human" })]));
    fireEvent.click(screen.getByRole("button", { name: "Bot · 待回答" }));
    expect(view.onTask).toHaveBeenCalledWith(expect.objectContaining({ status: "waiting_human" }));
  });
  it("超过八人可搜索、只看待处理和恢复全员", () => {
    const participants = Array.from({ length: 16 }, (_, i) => bot("A" + i));
    const view = renderRoom(data([job("A7", { status: "waiting_human" })], [], { participants }));
    const count = () => view.container.querySelectorAll(".office-screen").length;
    fireEvent.click(screen.getByText("1 个待处理"));
    expect(count()).toBe(1);
    fireEvent.click(screen.getByText("1 个待处理"));
    expect(count()).toBe(16);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "a14" } });
    expect(count()).toBe(1);
    expect(screen.getByText("A14")).toBeTruthy();
    view.update(data());
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
  });
  it("花圃排在前面，筛选空闲只看休息中的蜂，开工和离线时自动移出", () => {
    const participants = [bot("A"), bot("B"), bot("C"), bot("D", { status: "offline" })];
    const initial = data([job("A")], [], { participants });
    const view = renderRoom(initial);
    const visible = () =>
      [...view.container.querySelectorAll<HTMLElement>(".office-screen")].map(
        (el) => el.dataset.agentId,
      );
    expect(visible()).toEqual(["B", "A", "C", "D"]);
    fireEvent.click(screen.getByText("2 个空闲"));
    expect(visible()).toEqual(["B", "C"]);
    view.update(data([job("A"), job("B", { messageId: "2" })], [], { participants }));
    expect(visible()).toEqual(["C"]);
    view.update({ ...initial, participants: [bot("A"), bot("B", { status: "offline" })] });
    expect(visible()).toEqual(["A", "B"]);
  });

  it("同桌筛选只显示匹配成员，不展示其他人的发言", () => {
    const participants = Array.from({ length: 10 }, (_, i) => bot("A" + i));
    renderRoom(data([job("A4"), job("A8")], [msg(1, "Alice"), msg(2, "A8")], { participants }));
    expect(screen.getByText(/发言 2/)).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "A4" } });
    expect(screen.getAllByRole("button", { name: /的输出/ })).toHaveLength(1);
    expect(screen.queryByText(/发言 2/)).toBeNull();
  });

  it("提问撤回移除当前按钮时留在弹窗里，工位退出筛选后回到筛选按钮", () => {
    const participants = [bot("Bot"), bot("Z")];
    const task = job("Bot", { status: "waiting_human" });
    const second = job("Z", { status: "waiting_human", messageId: "2" });
    const output = msg(3, "Bot", { kind: "question" });
    const view = renderRoom(data([task, second], [output], { participants }));
    fireEvent.click(screen.getByText("2 个待处理"));
    const station = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    station.focus();
    fireEvent.click(station);
    const action = screen.getByRole("button", { name: /查看消息/ });
    action.focus();
    expect(document.activeElement).toBe(action);
    view.update(
      data([second], [{ ...output, withdrawn: { reason: "解决", at: stamp } }], { participants }),
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "1 个待处理" }));
  });

  it("可见席位共用时钟，减动、滚出、打开输出、切走都停止更新", async () => {
    const listeners = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(public notify: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          listeners.set(target, (visible) => this.notify([{ isIntersecting: visible }]));
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const draw = vi.fn();
    vi.mocked(drawSeat).mockImplementation(() => (time) => draw(time));
    vi.useFakeTimers();
    try {
      const view = renderRoom(data([job("Bot")], [], { participants: [bot("Bot"), bot("Z")] }));
      const show = (visible: boolean) => listeners.forEach((notify) => notify(visible));
      const step = () => vi.advanceTimersByTime(70);
      show(true);
      step();
      expect(draw).toHaveBeenCalledTimes(2);
      show(false);
      step();
      expect(draw).toHaveBeenCalledTimes(2);
      show(true);
      fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
      show(true);
      step();
      expect(draw).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      show(true);
      step();
      expect(draw).toHaveBeenCalledTimes(4);
      await act(async () => {
        document.documentElement.dataset.reduceMotion = "true";
      });
      show(true);
      step();
      expect(draw).toHaveBeenCalledTimes(4);
      await act(async () => {
        delete document.documentElement.dataset.reduceMotion;
      });
      show(true);
      step();
      expect(draw).toHaveBeenCalledTimes(6);
      view.unmount();
      step();
      expect(draw).toHaveBeenCalledTimes(6);
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      vi.mocked(drawSeat).mockReset();
      vi.useRealTimers();
    }
  });

  it("进度文字、静止和后台不重新绘制，前台仅补画发生变化的工位，卸载时释放位图", () => {
    const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const initial = data([job("Bot")], [], { participants: [bot("Bot"), bot("Z")] });
    const view = renderRoom(initial);
    expect(drawSeat).toHaveBeenCalledTimes(2);
    view.update({ ...initial, messages: [msg(2, "Bot")] });
    expect(drawSeat).toHaveBeenCalledTimes(2);
    const change = (hidden: boolean) =>
      act(() => {
        visible.mockReturnValue(hidden);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    change(true);
    view.update({ ...initial, invocations: new Map() });
    expect(drawSeat).toHaveBeenCalledTimes(2);
    change(false);
    expect(drawSeat).toHaveBeenCalledTimes(3);
    const art = view.container.querySelector("canvas.lounge")!;
    expect(art.getAttribute("width")).not.toBe("0");
    view.unmount();
    expect(art.getAttribute("width")).toBe("0");
  });
});

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, Participant, TraceStep } from "@superhive/protocol";
import AgentRoom from "./agent-room";
import { drawSeat } from "./agent-room-art";
import { floorPlan } from "./agent-room-layout";
import { roomScene, type RoomSceneData } from "./agent-room-state";
import { mergeTraceSteps } from "./live-trace";

vi.mock("./agent-room-art", () => ({ drawSeat: vi.fn(), drawTable: vi.fn() }));
// Vitest 默认清空 CSS，用一条布局规则检查样式随模块一起挂载、卸载。
vi.mock("./styles/agent-room.css?inline", () => ({ default: ".office-floor { overflow: auto }" }));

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
  it("工作室、大厅及多层房间的席位不丢失、不重复、不越界", () => {
    const participants = Array.from({ length: 96 }, (_, i) => bot("A" + i));
    const { seats } = roomScene(data([], [], { participants }), now);
    for (const count of [0, 1, 4, 5, 7, 8, 12, 13, 18, 19, 30, 31, 48, 49, 96]) {
      for (const group of [0, 2, 3, 4, 5, 6, 7, 48, 55, 96].filter((n) => n <= count)) {
        const speakers = seats.slice(0, group);
        const speech = msg(2, "A0");
        const tables = group ? [{ id: "task", seats: speakers, speech }] : [];
        if (seats[0]) seats[0].speaker = group > 0;
        const plan = floorPlan(tables, seats.slice(group, count));
        const meetings = plan.levels.flatMap((level) => level.meetings);
        expect(meetings.filter((meeting) => meeting.speech)).toHaveLength(group ? 1 : 0);
        expect(meetings.every((meeting) => meeting.stations.length > 1)).toBe(true);
        if (group >= 4 && group <= 6 && count - group <= 6) {
          expect(meetings).toHaveLength(1);
          expect(meetings[0]!.stations.filter((s) => s.nearSide)).toHaveLength(group - 4);
        }
        const all = plan.levels.flatMap((level) => [
          ...level.stations,
          ...level.meetings.flatMap((meeting) => meeting.stations),
        ]);
        expect(all).toHaveLength(count);
        expect(new Set(all.map((s) => s.seat))).toEqual(new Set(seats.slice(0, count)));
        expect(
          all.every(
            ({ spot: [x, y, size] }) =>
              x > size / 2 && x < 1000 - size / 2 && y > size && y < (plan.large ? 850 : 720),
          ),
        ).toBe(true);
      }
    }
  });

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

type RoomInput = RoomSceneData & { traces?: ReadonlyMap<string, TraceStep[]> };
function renderRoom(input: RoomInput) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const callbacks = { onMessage: vi.fn(), onTask: vi.fn() };
  const view = render(<AgentRoom {...input} {...callbacks} />);
  return {
    ...view,
    ...callbacks,
    update: (next: RoomInput) => view.rerender(<AgentRoom {...next} {...callbacks} />),
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function captureImages() {
  const images: HTMLImageElement[] = [];
  vi.stubGlobal(
    "Image",
    class {
      constructor() {
        const image = document.createElement("img");
        images.push(image);
        return image;
      }
    },
  );
  return images;
}

describe("3D 房间操作与绘制", () => {
  it("等待房间和动作图集都到齐，失败可从名单查看输出，重试和切换房型忽略旧资源", () => {
    const images = captureImages();
    const view = renderRoom(data());
    const scene = () => view.container.querySelector<HTMLElement>(".agent-room")!.dataset.scenery;
    expect(images).toHaveLength(2);
    fireEvent.load(images[0]!);
    expect(scene()).toBe("loading");
    fireEvent.error(images[1]!);
    expect(scene()).toBe("error");
    expect(view.container.querySelector(".office-avatar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(images).toHaveLength(4);
    view.update(data([], [], { participants: Array.from({ length: 16 }, (_, i) => bot("A" + i)) }));
    expect(images).toHaveLength(6);
    fireEvent.error(images[2]!);
    fireEvent.load(images[3]!);
    fireEvent.load(images[5]!);
    expect(scene()).toBe("loading");
    fireEvent.load(images[4]!);
    expect(scene()).toBe("ready");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(images[4]!.src).not.toBe(images[0]!.src);
    expect(images[3]!.src).toBe(images[5]!.src);
    expect(new URL(images[1]!.src).pathname).toBe(new URL(images[5]!.src).pathname);
  });

  it.each([0, 1])("素材 %i 连续损坏，点击重试和退出再进入都只更新失败地址", (bad) => {
    const images = captureImages();
    const view = renderRoom(data());
    const good = 1 - bad;
    fireEvent.load(images[good]!);
    fireEvent.error(images[bad]!);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    fireEvent.error(images[bad + 2]!);
    view.unmount();
    const reopened = renderRoom(data());
    const urls = [0, 2, 4].map((i) => images[bad + i]!.src);
    expect(new Set(urls).size).toBe(3);
    expect(new Set(urls.map((url) => new URL(url).pathname)).size).toBe(1);
    expect([images[good + 2]!.src, images[good + 4]!.src]).toEqual([
      images[good]!.src,
      images[good]!.src,
    ]);
    fireEvent.load(images[4]!);
    fireEvent.load(images[5]!);
    expect(reopened.container.querySelector(".agent-room")?.getAttribute("data-scenery")).toBe(
      "ready",
    );
  });

  it.each([0, 1])("素材 %i 在离开房间后才报错，首次重进直接绕过损坏的缓存", (bad) => {
    const images = captureImages();
    const good = 1 - bad;
    renderRoom(data()).unmount();
    fireEvent.error(images[bad]!);
    const reopened = renderRoom(data());
    expect(images[bad + 2]!.src).not.toBe(images[bad]!.src);
    expect(images[good + 2]!.src).toBe(images[good]!.src);
    fireEvent.load(images[2]!);
    fireEvent.load(images[3]!);
    expect(reopened.container.querySelector(".agent-room")?.getAttribute("data-scenery")).toBe(
      "ready",
    );
  });

  it.each([0, 1])("素材 %i 触发 load 但解码失败，保留名单和重试入口", async (bad) => {
    const images = captureImages();
    const good = 1 - bad;
    const view = renderRoom(data());
    const scene = () => view.container.querySelector<HTMLElement>(".agent-room")!.dataset.scenery;
    images[bad]!.decode = vi.fn().mockRejectedValue(new Error("truncated WebP"));
    await act(async () => {
      fireEvent.load(images[good]!);
      fireEvent.load(images[bad]!);
    });
    expect(scene()).toBe("error");
    expect(view.container.querySelector(".office-avatar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(images[bad + 2]!.src).not.toBe(images[bad]!.src);
    expect(images[good + 2]!.src).toBe(images[good]!.src);
    let decoded!: () => void;
    images[bad + 2]!.decode = () =>
      new Promise((resolve) => {
        decoded = resolve;
      });
    fireEvent.load(images[good + 2]!);
    fireEvent.load(images[bad + 2]!);
    expect(scene()).toBe("loading");
    await act(async () => decoded());
    expect(scene()).toBe("ready");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("重进后旧请求才解码失败，不改变新房间或已经可用的地址", async () => {
    const images = captureImages();
    const first = renderRoom(data());
    let fail!: () => void;
    images[0]!.decode = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          fail = () => reject(new Error("stale image"));
        }),
    );
    fireEvent.load(images[0]!);
    expect(images[0]!.decode).toHaveBeenCalledOnce();
    first.unmount();
    const second = renderRoom(data());
    fireEvent.load(images[2]!);
    fireEvent.load(images[3]!);
    await act(async () => fail());
    expect(screen.queryByRole("alert")).toBeNull();
    second.unmount();
    renderRoom(data());
    expect(images[4]!.src).toBe(images[2]!.src);
  });

  it("矮屏已在全景档再次复位，第一只蜂仍在可见区域", () => {
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const bee = area.querySelector<HTMLCanvasElement>(".office-screen canvas")!;
    Object.defineProperties(area, {
      clientHeight: { value: 90 },
      clientWidth: { value: 568 },
      scrollWidth: { value: 568 },
    });
    Object.defineProperty(bee, "offsetHeight", { value: 48 });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 88, 568, 90));
    vi.spyOn(bee, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(230, 212 - area.scrollTop, 48, 48),
    );
    for (const position of [101, 0, 220]) {
      area.scrollTop = position;
      fireEvent.click(screen.getByRole("button", { name: "房间全景" }));
      const rect = bee.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(88);
      expect(rect.bottom).toBeLessThanOrEqual(178);
    }
  });

  it("放大后聚焦、关闭回焦只补足房间内被裁掉的范围", () => {
    const view = renderRoom(data());
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 320 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 100, 320, 300));
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(291 - area.scrollLeft, 373 - area.scrollTop, 70, 70),
    );
    const check = () => {
      expect(document.activeElement).toBe(seat);
      expect(seat.getBoundingClientRect().right).toBeLessThanOrEqual(330);
      expect(seat.getBoundingClientRect().bottom).toBeLessThanOrEqual(400);
      expect(area.scrollLeft).toBeLessThan(50);
      expect(area.scrollTop).toBeLessThan(60);
    };
    seat.focus();
    check();
    fireEvent.click(seat);
    area.scrollLeft = area.scrollTop = 0;
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    check();
  });

  function mockPointerFocus(seat: HTMLElement) {
    // jsdom 不区分键盘与触屏焦点。保持实际 focus/blur 事件，只模拟浏览器的伪类匹配。
    const matches = seat.matches.bind(seat);
    vi.spyOn(seat, "matches").mockImplementation(
      (selector) => !selector.includes(":focus-visible") && matches(selector),
    );
  }

  it.each([
    ["转屏后末席在下方", 100, 881, 34, true],
    ["工位在视口底部只露出 16px", 100, 155, 44, true],
    ["放大后工位在右侧", 637, 100, 44, true],
    ["工位高于横屏可视区", 100, 210, 180, false],
  ] as const)("触屏关闭时恢复工位中心，%s", (_, x, y, size, focusFirst) => {
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    mockPointerFocus(seat);
    // 触屏若先聚焦工位，AppDialog 会自行还焦点。未聚焦时由房间按成员 ID 还焦点。
    if (focusFirst) seat.focus();
    fireEvent.click(seat);
    Object.defineProperties(area, { clientHeight: { value: 83 }, clientWidth: { value: 640 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 88, 640, 83));
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(x - area.scrollLeft, y - area.scrollTop, size, size),
    );
    fireEvent.click(screen.getByRole("dialog").querySelector<HTMLElement>(".app-dialog-close")!);
    expect(document.activeElement).toBe(seat);
    const rect = seat.getBoundingClientRect();
    expect(rect.left + size / 2).toBeGreaterThanOrEqual(0);
    expect(rect.left + size / 2).toBeLessThan(640);
    expect(rect.top + size / 2).toBeGreaterThanOrEqual(88);
    expect(rect.top + size / 2).toBeLessThan(171);
  });

  it("触屏按下部分露出的工位不挪动目标，关闭时中心可见也不补滚", () => {
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    mockPointerFocus(seat);
    Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 320 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 300));
    const box = vi
      .spyOn(seat, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(10, 284, 44, 44));
    seat.focus();
    expect(area.scrollTop).toBe(0);
    fireEvent.click(seat);
    box.mockReturnValue(new DOMRect(10, 270, 44, 44));
    fireEvent.click(screen.getByRole("dialog").querySelector<HTMLElement>(".app-dialog-close")!);
    expect(document.activeElement).toBe(seat);
    expect(area.scrollTop).toBe(0);
  });

  it("窄屏点场景里的电脑不跳到下方名单，再点同一成员的名单仍按名单定位", () => {
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    const art = seat.querySelector("canvas")!;
    mockPointerFocus(seat);
    Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 320 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 300));
    vi.spyOn(art, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(180, 100 - area.scrollTop, 32, 32),
    );
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(160, 900 - area.scrollTop, 140, 44),
    );
    const close = () => {
      fireEvent.click(screen.getByRole("dialog").querySelector<HTMLElement>(".app-dialog-close")!);
      expect(document.activeElement).toBe(seat);
    };
    seat.focus();
    fireEvent.click(art);
    close();
    expect(area.scrollTop).toBe(0);
    area.scrollTop = 700;
    fireEvent.click(seat);
    area.scrollTop = 0;
    close();
    expect(seat.getBoundingClientRect().bottom).toBeLessThanOrEqual(300);
  });

  it.each(["键盘", "触屏"])("改变窗口大小后，仍将%s选中的工位留在视口里", (input) => {
    let resize!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(update: () => void) {
          resize = update;
        }
        observe() {}
        disconnect() {}
      },
    );
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 680 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 680, 300));
    if (input === "触屏") mockPointerFocus(seat);
    seat.focus();
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(45, 440 - area.scrollTop, 56, 56),
    );
    act(() => resize());
    expect(document.activeElement).toBe(seat);
    expect(seat.getBoundingClientRect().bottom).toBeLessThanOrEqual(300);
  });

  it("空房和筛选无匹配时，提示独立于可平移和缩放的楼层", () => {
    const view = renderRoom(data([], [], { participants: [] }));
    const floor = view.container.querySelector(".office-floor")!;
    expect(floor.contains(screen.getByText("房间里还没有 Agent"))).toBe(false);
    view.update(
      data([], [], { participants: Array.from({ length: 48 }, (_, i) => bot("Bee" + i)) }),
    );
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nobody" } });
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(floor.contains(screen.getByText("没有匹配的 Agent"))).toBe(false);
  });

  it("可放大和恢复全景，筛选成员时退出局部视图，保留手动设置的名牌状态", () => {
    const participants = Array.from({ length: 18 }, (_, i) => bot("A" + i));
    const view = renderRoom(data([], [], { participants }));
    const camera = view.container.querySelector<HTMLElement>(".agent-room")!.dataset;
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("隐藏名牌");
    click("放大");
    click("放大");
    expect(camera.zoom).toBe("2");
    click("缩小");
    expect(camera.zoom).toBe("1");
    click("房间全景");
    expect(camera.zoom).toBe("0");
    click("放大");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "A17" } });
    expect(camera.zoom).toBe("0");
    expect(camera.labels).toBe("false");
    click("显示名牌");
    expect(camera.labels).toBe("true");
  });
  it("房间模块自带滚动样式，反复进入无需单独加载样式表", () => {
    const count = document.styleSheets.length;
    for (let i = 0; i < 2; i++) {
      const view = renderRoom(data());
      const floor = view.container.querySelector(".office-floor")!;
      expect(getComputedStyle(floor).overflow).toBe("auto");
      view.unmount();
      expect(document.styleSheets.length).toBe(count);
    }
  });

  it("从关闭和查看任务都能用 Tab 到达读取组标题", () => {
    const task = job("Bot");
    const steps: TraceStep[] = ["a", "b"].map((id) => ({
      id,
      kind: "tool",
      tool: "read",
      summary: id,
      status: "ok",
      startedAt: stamp,
    }));
    renderRoom({ ...data([task]), traces: new Map([[task.id, steps]]) });
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    const close = screen.getByRole("dialog").querySelector<HTMLElement>(".app-dialog-close")!;
    const details = screen.getByText("读取 2 个文件").closest("summary");
    const jump = screen.getByRole("button", { name: "查看任务" });
    close.focus();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(details);
    jump.focus();
    fireEvent.keyDown(jump, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(details);
  });

  it.each(["内容缩短", "移出最近 300 步"])("%s后展开按钮消失，Esc 仍关闭并回到原工位", (reason) => {
    const task = job("Bot");
    const base = data([task]);
    const trace = (steps: TraceStep[]) => ({ ...base, traces: new Map([[task.id, steps]]) });
    const step: TraceStep = {
      id: "first",
      kind: "text",
      text: "第一行\n第二行\n第三行\n第四行",
      startedAt: stamp,
    };
    const view = renderRoom(trace([step]));
    const station = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    station.focus();
    fireEvent.click(station);
    const expand = screen.getByRole("button", { name: "展开全文" });
    expand.focus();
    view.update(trace([{ ...step, text: step.text + "更新" }]));
    expect(document.activeElement).toBe(expand);
    const incoming: TraceStep[] =
      reason === "内容缩短"
        ? [{ ...step, text: "完成" }]
        : Array.from({ length: 300 }, (_, i) => ({
            id: String(i),
            kind: "tool",
            tool: "read",
            status: "ok",
            startedAt: stamp,
          }));
    view.update(trace(mergeTraceSteps([step], incoming)));
    expect(expand.isConnected).toBe(false);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(station);
  });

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
  it("休息中的蜂排在前面，筛选空闲时开工和离线的蜂自动移出", () => {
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

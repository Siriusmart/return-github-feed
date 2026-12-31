// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatMessage, Invocation, Participant, TraceStep } from "@superhive/protocol";
import AgentRoom from "./agent-room";
import { drawSeat } from "./agent-room-art";
import type { OpenBoard } from "./agent-room-extras";
import type { ActivityHistory } from "./agent-room-history";
import { floorPlan } from "./agent-room-layout";
import { roomScene, type RoomSceneData } from "./agent-room-state";
import { mergeTraceSteps } from "./live-trace";
import { SheetPanel } from "./sheet-panel";

vi.mock("./agent-room-art", () => ({ drawSeat: vi.fn(), drawTable: vi.fn() }));
// Vitest 默认清空 CSS，用一条布局规则检查样式随模块一起挂载、卸载。
vi.mock("./styles/agent-room.css?inline", () => ({ default: ".office-floor { overflow: auto }" }));

const stamp = "2026-12-28T01:00:00Z";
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

function workingRoom(count: number) {
  const participants = Array.from({ length: count }, (_, i) => bot("A" + i));
  const jobs = participants.map(({ username }) => job(username, { messageId: "task-" + username }));
  return data(jobs, [], { participants });
}

describe("3D 房间投影", () => {
  it("工作室、大厅及多层房间的席位不丢失、不重复、不越界", () => {
    const { seats } = roomScene(workingRoom(96));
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

  it.each([
    [6, 0],
    [12, 0],
    [12, 3],
    [12, 6],
    [12, 12],
  ])("横屏 %i 人中 %i 人围桌，名牌避开其它工位中心和姓名", (count, group) => {
    const { seats } = roomScene(workingRoom(count));
    const tables = group ? [{ id: "task", seats: seats.slice(0, group) }] : [];
    const level = floorPlan(tables, seats.slice(group)).levels[0]!;
    // 按横屏起草时最小的 240px 画幅，取紧凑名牌的最大宽度和实际行高（含边框）。
    const scale = 240 / 1000;
    const height = 12;
    const stations = [...level.stations, ...level.meetings.flatMap((table) => table.stations)];
    const boxes = stations.map(({ spot: [x, y, size] }) => ({
      x: x * scale,
      center: (y - size / 2) * scale,
      bottom: (y - size * 0.82) * scale,
      width: size * 0.94 * scale,
    }));
    for (const tag of boxes) {
      for (const other of boxes) {
        if (tag === other) continue;
        const distance = Math.abs(tag.x - other.x);
        if (distance < (tag.width + other.width) / 2) {
          expect(Math.abs(tag.bottom - other.bottom)).toBeGreaterThanOrEqual(height);
        }
        // 触屏坐标取整时，两个方向都有最多半个像素的偏差。
        if (distance < tag.width / 2 + 0.5) {
          expect(Math.abs(tag.bottom - height / 2 - other.center)).toBeGreaterThan(
            height / 2 + 0.5,
          );
        }
      }
    }
  });

  it("大厅缩到下限时，末排圆桌和散席的名牌不挡住其它工位中心", () => {
    const { seats } = roomScene(workingRoom(48));
    // 640px 场地，最窄全景取 99%，缩到 75%。密集名牌为 9px 单行加上下边框。
    const scale = (640 * 0.99 * 0.75) / 1000;
    for (let n = 31; n <= 48; n++) {
      for (let group = 0; group <= n; group += 3) {
        const tables = group ? [{ id: "task", seats: seats.slice(0, group) }] : [];
        const level = floorPlan(tables, seats.slice(group, n)).levels[0]!;
        const spots = [...level.stations, ...level.meetings.flatMap((m) => m.stations)];
        for (const {
          spot: [x, y, size],
        } of spots) {
          const center = (y - size / 2) * scale;
          const blocked = spots.some(({ spot: [tx, ty, width] }) => {
            if (Math.abs(tx - x) * scale > 32.4 * scale + 0.5) return false;
            const tagBottom = (ty - width * 0.9) * scale;
            return center >= tagBottom - 11.5 && center <= tagBottom + 0.5;
          });
          expect(blocked, `${n} 人中 ${group} 人围桌，工位 (${x}, ${y})`).toBe(false);
        }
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
    );
    expect(scene.seats).toHaveLength(0);
    expect([...scene.details.keys()]).toEqual(["Bot", "Z"]);
    expect(scene.details.get("Bot")?.output).toBeUndefined();
    expect(scene.details.get("Z")?.task).toBeUndefined();
    const child = data(
      [job("Bot", { sessionId: "x" })],
      [msg(1, "Bot"), msg(2, "Bot", { sessionId: "x" })],
      { sessionId: "x" },
    );
    expect(roomScene(child).seats[0]).toMatchObject({ mode: "desk", output: { seq: 2 } });
  });
  it("重新加入的同名 Agent 不继承旧输出、屏幕或待办", () => {
    const old = job("Bot", { status: "waiting_human" });
    const room = data([old], [msg(1, "Bot")], {
      participants: [bot("Bot", { id: "new" })],
      tasks: new Map([["bot", [old]]]),
    });
    expect(roomScene(room).seats).toHaveLength(0);
    expect(roomScene(room).details.get("new")).toMatchObject({
      attention: false,
      task: undefined,
      output: undefined,
    });
  });
  it("同一条派发及其后续接话围桌，按消息序号突出发言者，其它并行任务仍在工位", () => {
    const room = data(
      [job("Bot"), job("C", { messageId: "2" }), job("D", { messageId: "3" })],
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
    const scene = roomScene(room);
    expect(scene.tables).toHaveLength(1);
    expect(scene.tables[0]?.speech?.seq).toBe(5);
    expect(scene.tables[0]?.seats.map((s) => [s.agent.id, s.label, s.speaker])).toEqual([
      ["Bot", "讨论中", false],
      ["C", "发言", true],
    ]);
    expect(scene.singles[0]).toMatchObject({ agent: { id: "D" }, mode: "desk" });
    expect(scene.seats).toHaveLength(3);
    const split = roomScene({
      ...room,
      messages: [...room.messages, msg(7, "Alice", { kind: "topic" })],
    });
    expect(split.tables).toHaveLength(0);
  });
  it("派发已翻出消息窗口时仍可围桌，回执或委派不串入原讨论", () => {
    const room = data([job("Bot"), job("C")], [], { participants: [bot("Bot"), bot("C")] });
    expect(roomScene(room).tables).toHaveLength(1);
    for (const kind of ["receipt", "delegation"] as const) {
      expect(roomScene({ ...room, messages: [msg(1, "Bot", { kind })] }).tables).toHaveLength(0);
    }
  });
  it("讨论结束立即收桌，仍在执行的成员回到自己的电脑", () => {
    const participants = [bot("Bot"), bot("C")];
    const ended = job("Bot", { status: "completed" });
    const latest = [msg(1, "Alice"), msg(2, "Bot")];
    const one = roomScene(data([ended, job("C")], latest, { participants }));
    expect(one.tables).toHaveLength(0);
    expect(one.singles.map((s) => s.agent.id)).toEqual(["C"]);
    const done = roomScene(
      data([ended, job("C", { status: "completed" })], latest, { participants }),
    );
    expect(done.tables).toHaveLength(0);
    expect(done.seats).toHaveLength(0);
  });
  it("只将本会话执行和停止中的在线成员安排到工位，旧版忙碌只在主会话兜底", () => {
    const participants = [
      bot("Run"),
      bot("Stopping"),
      bot("Legacy", { status: "busy" }),
      bot("Idle"),
      bot("Pending"),
      bot("Paused"),
      bot("Failed"),
      bot("Finished", { status: "busy" }),
      bot("Away", { status: "offline" }),
      bot("Hidden", { hidden: true }),
      bot("Person", { type: "human" }),
    ];
    const jobs = [
      job("Run"),
      job("Stopping", { status: "cancelling" }),
      job("Pending", { status: "queued" }),
      job("Paused", { status: "waiting_human" }),
      job("Failed", { status: "failed" }),
      job("Finished", { status: "completed" }),
      job("Away"),
      job("Hidden"),
      job("Person"),
    ];
    const input = data(jobs, [], { participants });
    const live = roomScene(input);
    expect(live.seats.map((s) => s.agent.id).sort()).toEqual(["Legacy", "Run", "Stopping"]);
    expect(live.waiting.map((s) => s.agent.id)).toEqual(["Paused"]);
    expect(live.singles.find((s) => s.agent.id === "Stopping")).toMatchObject({
      label: "停止中",
      working: false,
    });
    expect(roomScene({ ...input, sessionId: "child" }).seats).toHaveLength(0);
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
    expect(roomScene(room).seats).toHaveLength(0);
    expect(roomScene(room).details.get("Bot")).toMatchObject({
      task: undefined,
      output: { seq: 2 },
    });
    const question = job("Bot", { status: "waiting_human" });
    expect(
      roomScene({ ...room, invocations: new Map([[question.id, question]]) }).waiting[0],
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
    const scene = roomScene(data([task], [], { isOwner: false }));
    expect(scene.details.get("Bot")).toMatchObject({ label, attention });
  });
  it("有阻塞提问的任务优先于同名当前执行和旧失败", () => {
    const question = job("Bot", { status: "waiting_human", id: "ask" });
    const other = job("Bot");
    const scene = roomScene(
      data([job("Bot", { status: "failed" })], [], {
        tasks: new Map([["bot", [question, other]]]),
      }),
    );
    expect(scene.seats[0]?.task).toBe(question);
  });
});

type RoomInput = RoomSceneData & {
  onBoard?: OpenBoard;
  traces?: ReadonlyMap<string, TraceStep[]>;
  messageOpen?: boolean;
  activityHistory?: ActivityHistory;
};
function renderRoom(input: RoomInput, container?: HTMLElement) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const callbacks = { onMessage: vi.fn(), onTask: vi.fn(), onLocateMessage: vi.fn() };
  const view = render(<AgentRoom {...input} {...callbacks} />, container && { container });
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
    const view = renderRoom(data([job("Bot")]));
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
    view.update(workingRoom(16));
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
    const view = renderRoom(data([job("Bot")]));
    const good = 1 - bad;
    fireEvent.load(images[good]!);
    fireEvent.error(images[bad]!);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    fireEvent.error(images[bad + 2]!);
    view.unmount();
    const reopened = renderRoom(data([job("Bot")]));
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
    renderRoom(data([job("Bot")])).unmount();
    fireEvent.error(images[bad]!);
    const reopened = renderRoom(data([job("Bot")]));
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
    const view = renderRoom(data([job("Bot")]));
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
    const first = renderRoom(data([job("Bot")]));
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
    const second = renderRoom(data([job("Bot")]));
    fireEvent.load(images[2]!);
    fireEvent.load(images[3]!);
    await act(async () => fail());
    expect(screen.queryByRole("alert")).toBeNull();
    second.unmount();
    renderRoom(data([job("Bot")]));
    expect(images[4]!.src).toBe(images[2]!.src);
  });

  it("矮屏空房首次开工自动取景，同一工位进度更新不改变手动滚动位置", () => {
    const view = renderRoom(data());
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    Object.defineProperties(area, {
      clientHeight: { value: 120 },
      clientWidth: { value: 520 },
    });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 88, 520, 120));
    vi.spyOn(HTMLCanvasElement.prototype, "offsetHeight", "get").mockReturnValue(96);
    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(230, 221 - area.scrollTop, 96, 96),
    );
    view.update(data([job("Bot")]));
    const bee = area.querySelector(".office-station .office-art")!;
    expect(bee.getBoundingClientRect().top).toBeGreaterThanOrEqual(88);
    expect(bee.getBoundingClientRect().bottom).toBeLessThanOrEqual(208);
    area.scrollTop = 54;
    view.update(data([job("Bot")], [msg(2, "Bot")]));
    expect(area.scrollTop).toBe(54);
  });

  it("横屏圆桌复位同时保留后排名牌和前排电脑，不能只对准第一席", () => {
    const participants = ["A", "B", "C", "D"].map((name) => bot(name));
    const view = renderRoom(
      data([job("A"), job("B"), job("C"), job("D", { messageId: "4" })], [], { participants }),
    );
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    Object.defineProperties(area, { clientHeight: { value: 120 }, clientWidth: { value: 520 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 75, 520, 120));
    const positions = new Map([
      ["A", 213],
      ["B", 213],
      ["C", 183],
      ["D", 248],
    ]);
    for (const station of area.querySelectorAll<HTMLElement>(".office-station")) {
      const agent = station.querySelector<HTMLElement>(".office-screen")!.dataset.agentId!;
      const art = station.querySelector<HTMLElement>(".office-art")!;
      const tag = station.querySelector<HTMLElement>(".office-tag")!;
      const y = positions.get(agent)!;
      Object.defineProperty(art, "offsetHeight", { value: 46 });
      vi.spyOn(art, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(150, y - area.scrollTop, 46, 46),
      );
      vi.spyOn(tag, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(150, y - area.scrollTop - 16, 46, 16),
      );
    }
    fireEvent.click(screen.getByRole("button", { name: "房间全景" }));
    expect(positions.get("C")! - area.scrollTop - 16).toBeGreaterThanOrEqual(75);
    expect(positions.get("D")! - area.scrollTop + 23).toBeLessThan(195);
  });

  it("矮屏已在全景档再次复位，第一只蜂仍在可见区域", () => {
    const view = renderRoom(data([job("Bot")]));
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
    const view = renderRoom(data([job("Bot")]));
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

  it("放大后键盘聚焦墙上入口、从房间动态返回时避开浮层", () => {
    const images = captureImages();
    const view = renderRoom({ ...data([job("Bot")]), onBoard: vi.fn() });
    images.forEach((image) => fireEvent.load(image));
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const frame = view.container.querySelector<HTMLElement>(".office-viewfinder")!;
    Object.defineProperties(area, { clientWidth: { value: 960 }, clientHeight: { value: 562 } });
    Object.defineProperties(frame, { clientWidth: { value: 658 }, clientHeight: { value: 450 } });
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 50, 658, 450));
    for (const label of ["电视 · 房间动态", "墙上便签 · 待办", "墙上白板"]) {
      const control = screen.getByRole("button", { name: label });
      // 整个按钮仍在场景内，但中心和焦点短线已落入右侧和底部浮层。
      vi.spyOn(control, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(648 - area.scrollLeft, 490 - area.scrollTop, 60, 48),
      );
      const check = () => {
        expect(document.activeElement).toBe(control);
        expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(668);
        expect(control.getBoundingClientRect().bottom).toBeLessThanOrEqual(500);
      };
      area.scrollLeft = area.scrollTop = 0;
      control.focus();
      check();
      if (label === "电视 · 房间动态") {
        fireEvent.click(control);
        area.scrollLeft = area.scrollTop = 0;
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        check();
      }
    }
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
    const view = renderRoom(data([job("Bot")]));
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
    const view = renderRoom(data([job("Bot")]));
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
    const view = renderRoom(data([job("Bot")]));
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

  it("三档放大时四人变五人再回来，键盘工位跟着重排，自己横竖滚走都不抢回", () => {
    const view = renderRoom(workingRoom(4));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    Object.defineProperties(area, { clientHeight: { value: 400 }, clientWidth: { value: 600 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 400));
    for (let n = 0; n < 3; n++) fireEvent.click(screen.getByRole("button", { name: "放大" }));
    const desk = area.querySelector<HTMLElement>(".office-screen")!;
    vi.spyOn(desk, "getBoundingClientRect").mockImplementation(() => {
      const four = area.querySelectorAll(".office-screen").length === 4;
      return new DOMRect(
        (four ? 110 : 920) - area.scrollLeft,
        (four ? 120 : 610) - area.scrollTop,
        80,
        80,
      );
    });
    act(() => desk.focus());
    for (const n of [5, 4]) {
      view.update(workingRoom(n));
      expect(document.activeElement).toBe(desk);
      const box = desk.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(4);
      expect(box.top).toBeGreaterThanOrEqual(4);
      expect(box.right).toBeLessThanOrEqual(596);
      expect(box.bottom).toBeLessThanOrEqual(396);
    }
    area.scrollLeft = 1150;
    area.scrollTop = 0;
    view.update(workingRoom(5));
    expect([area.scrollLeft, area.scrollTop]).toEqual([1150, 0]);
    area.scrollLeft = 400;
    area.scrollTop = 900;
    view.update(workingRoom(4));
    expect([area.scrollLeft, area.scrollTop]).toEqual([400, 900]);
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
        unobserve() {}
        disconnect() {}
      },
    );
    const view = renderRoom(data([job("Bot")]));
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

  it("选着工位时输入栏长高：刚被盖住的让出来，人自己滚走的不拉回来", () => {
    const observers: { target?: Element; update: () => void }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private entry: (typeof observers)[number];
        constructor(update: () => void) {
          observers.push((this.entry = { update }));
        }
        observe(target: Element) {
          this.entry.target ??= target;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const view = renderRoom(data([job("Bot")]));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const clearance = view.container.querySelector<HTMLElement>(".office-clearance")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 320 } });
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 300));
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(10, 440 - area.scrollTop, 140, 44),
    );
    let covered = 0;
    Object.defineProperty(clearance, "offsetHeight", { get: () => covered });
    const grow = (height: number) => {
      covered = height;
      act(() => observers.find((observer) => observer.target === clearance)!.update());
    };
    seat.focus();
    expect(seat.getBoundingClientRect().bottom).toBe(296);
    grow(46);
    expect(seat.getBoundingClientRect().bottom).toBe(250);
    // 又矮回去：原地不动
    grow(0);
    expect(seat.getBoundingClientRect().bottom).toBe(250);
    // 已经滚到别处看别的了
    for (const top of [0, 700]) {
      area.scrollTop = top;
      grow(46);
      expect(area.scrollTop).toBe(top);
      grow(0);
    }
    // 输入栏已经高着时再选工位，一开始就避开
    seat.blur();
    area.scrollTop = 0;
    grow(66);
    seat.focus();
    expect(seat.getBoundingClientRect().bottom).toBe(230);
  });

  it.each(["键盘", "触屏"])(
    "用%s选着工位时窗口变小、取景框没变：刚到屏幕外的补回来，人自己滚走的不拉回来",
    (input) => {
      const observers: { targets: Element[]; update: () => void }[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          private entry: (typeof observers)[number];
          constructor(update: () => void) {
            observers.push((this.entry = { targets: [], update }));
          }
          observe(target: Element) {
            this.entry.targets.push(target);
          }
          unobserve() {}
          disconnect() {}
        },
      );
      const root = document.createElement("div");
      root.id = "root";
      let height = 400;
      Object.defineProperties(root, {
        clientHeight: { get: () => height },
        clientWidth: { value: 320 },
      });
      document.body.append(root);
      const view = renderRoom(data([job("Bot")]), root);
      const area = view.container.querySelector<HTMLElement>(".office-floor")!;
      const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
      Object.defineProperties(area, { clientHeight: { value: 300 }, clientWidth: { value: 320 } });
      vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 300));
      vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(10, 440 - area.scrollTop, 140, 44),
      );
      const shrink = (to: number) => {
        height = to;
        act(() => {
          for (const observer of observers) if (observer.targets.includes(root)) observer.update();
        });
      };
      if (input === "触屏") mockPointerFocus(seat);
      seat.focus();
      area.scrollTop = 200;
      shrink(270);
      // 键盘要看得见底部短线；点选的中心还在屏幕里，不动
      expect(seat.getBoundingClientRect().bottom).toBe(input === "键盘" ? 266 : 284);
      shrink(200);
      expect(seat.getBoundingClientRect().bottom).toBeLessThanOrEqual(200);
      shrink(400);
      for (const top of [0, 700]) {
        area.scrollTop = top;
        shrink(200);
        expect(area.scrollTop).toBe(top);
        shrink(400);
      }
      root.remove();
    },
  );

  /** 放大后选着工位，屏幕、取景框能分开变 */
  function zoomedRoom(input: string, size: { width: number; height: number }) {
    const updates = new Set<(entries: ResizeObserverEntry[]) => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private update: (entries: ResizeObserverEntry[]) => void) {
          updates.add(update);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          updates.delete(this.update);
        }
      },
    );
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    onTestFinished(() => root.remove());
    const page = { width: 640, height: 400, top: 0, reach: 1_000 };
    const view = renderRoom(data([job("Bot")]), root);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    let scrolled = 0;
    Object.defineProperties(area, {
      clientWidth: { get: () => page.width },
      // 取景框最矮 300
      clientHeight: { get: () => Math.max(300, page.height) },
      scrollTop: {
        get: () => scrolled,
        set: (y: number) => (scrolled = Math.max(0, Math.min(y, page.reach))),
      },
    });
    Object.defineProperties(root, {
      clientWidth: { get: () => page.width },
      clientHeight: { get: () => page.height },
      scrollTop: { get: () => page.top, set: (y: number) => (page.top = y) },
    });
    vi.spyOn(area, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, -page.top, page.width, area.clientHeight),
    );
    vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
      () =>
        new DOMRect(
          300 - area.scrollLeft,
          200 - area.scrollTop - page.top,
          size.width,
          size.height,
        ),
    );
    if (input === "触屏") mockPointerFocus(seat);
    const resize = (next: Partial<typeof page>) => {
      Object.assign(page, next);
      act(() => {
        for (const update of updates) update([]);
      });
    };
    resize({});
    seat.focus();
    const scroll = (x: number, y: number) => {
      area.scrollLeft = x;
      area.scrollTop = y;
      fireEvent.scroll(area);
    };
    return { area, seat, page, resize, scroll };
  }

  it.each(["键盘", "触屏"])(
    "放大后用%s选着工位，人横着、竖着滚走都不拉回来；又露出来了就接着跟",
    (input) => {
      const { area, seat, resize, scroll } = zoomedRoom(input, { width: 60, height: 60 });
      // 横着滚走，窗口只变矮；竖着滚走，窗口只变窄
      for (const [x, y, next] of [
        [500, 0, { height: 220 }],
        [0, 700, { width: 320 }],
      ] as const) {
        scroll(x, y);
        resize(next);
        expect([area.scrollLeft, area.scrollTop]).toEqual([x, y]);
        resize({ width: 640, height: 400 });
        expect([area.scrollLeft, area.scrollTop]).toEqual([x, y]);
      }
      // 自己滚回来，窗口再变小：留在看得见的地方
      scroll(0, 0);
      resize({ height: 200 });
      expect(seat.getBoundingClientRect().bottom).toBeLessThanOrEqual(200);
      resize({ height: 400 });
      resize({ width: 320 });
      expect(seat.getBoundingClientRect().right).toBeLessThanOrEqual(320);
      // 滚到右边看不见，窗口变宽又露出来，再变窄就跟着
      resize({ width: 280 });
      scroll(0, 0);
      resize({ width: 640 });
      expect(area.scrollLeft).toBe(0);
      resize({ width: 280 });
      expect(seat.getBoundingClientRect().right).toBeLessThanOrEqual(280);
    },
  );

  it.each(["键盘", "触屏"])("用%s选着的工位重新露出一截后，只缩屏幕高度也保住焦点", (input) => {
    const { seat, resize, scroll } = zoomedRoom(input, { width: 60, height: 60 });
    // 取景框停在最小高度 300，工位顶边在 200。主动滚走时不跟。
    resize({ height: 180 });
    for (const visible of [3, 29, 35]) {
      scroll(0, 0);
      resize({ height: 170 });
      expect(seat.getBoundingClientRect().top).toBe(200);
      scroll(0, 30 + visible);
      expect(seat.getBoundingClientRect().top).toBe(170 - visible);
      resize({ height: 125 });
      const { top, bottom } = seat.getBoundingClientRect();
      expect((top + bottom) / 2).toBeLessThan(125);
      if (input === "键盘") expect(bottom).toBeLessThanOrEqual(125);
      resize({ height: 180 });
    }
  });

  it.each([
    ["场景能滚", 1_000],
    ["场景滚不动，由外层补上", 0],
  ])("点选的工位比露出来的一截还高：窗口变矮后中心仍看得见，%s", (_, reach) => {
    const { seat, page, resize } = zoomedRoom("触屏", { width: 150, height: 190 });
    page.reach = reach;
    resize({ height: 180 });
    const { top, bottom } = seat.getBoundingClientRect();
    expect((top + bottom) / 2).toBeGreaterThanOrEqual(0);
    expect((top + bottom) / 2).toBeLessThan(180);
  });

  it.each([
    ["场景能滚，在露出来的一截里放好", 1_000, 0, 440, 60, [264, 0]],
    ["全景滚不动，由外层补上", 0, 0, 230, 60, [0, 54]],
    ["回头选到屏幕上方的，外层往回滚", 0, 60, 30, 60, [0, 26]],
    ["比露出来的一截还高，先放进取景框再由外层滚", 1_000, 0, 440, 170, [314, 60]],
    ["本来就看得见", 1_000, 0, 120, 60, [0, 0]],
  ] as const)(
    "矮屏上取景框有一截在屏幕外，键盘选中的工位连短线都看得见：%s",
    (_, reach, start, top, size, [scene, page]) => {
      // 屏幕高 240，取景框从 80 到 300
      const root = document.createElement("div");
      root.id = "root";
      document.body.append(root);
      const room = renderRoom(data([job("Bot")]));
      root.append(room.container);
      const area = room.container.querySelector<HTMLElement>(".office-floor")!;
      const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
      let scrolled = 0;
      let outer: number = start;
      Object.defineProperties(area, {
        clientHeight: { value: 220 },
        clientWidth: { value: 320 },
        scrollTop: {
          get: () => scrolled,
          set: (y: number) => (scrolled = Math.max(0, Math.min(y, reach))),
        },
      });
      Object.defineProperties(root, {
        clientHeight: { value: 240 },
        clientWidth: { value: 320 },
        scrollTop: { get: () => outer, set: (y: number) => (outer = y) },
      });
      vi.spyOn(area, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, 80 - outer, 320, 220),
      );
      vi.spyOn(seat, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(10, top - scrolled - outer, 60, size),
      );
      seat.focus();
      expect([scrolled, outer]).toEqual([scene, page]);
      root.remove();
    },
  );

  it("空房和筛选无匹配时，提示独立于可平移和缩放的楼层", () => {
    const view = renderRoom(data([], [], { participants: [] }));
    const floor = view.container.querySelector(".office-floor")!;
    expect(floor.contains(screen.getByText("房间里还没有 Agent"))).toBe(false);
    view.update(workingRoom(48));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nobody" } });
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(floor.contains(screen.getByText("没有匹配的 Agent"))).toBe(false);
  });

  it("在第二层连续张合经过原比例时保持指针落点，主动点全景才回首层", () => {
    const view = renderRoom(workingRoom(96));
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const camera = view.container.querySelector<HTMLElement>(".agent-room")!.dataset;
    Object.defineProperties(area, { clientWidth: { value: 800 }, clientHeight: { value: 400 } });
    const houses = area.querySelectorAll(".office-house");
    for (const [i, house] of houses.entries()) {
      vi.spyOn(house, "getBoundingClientRect").mockImplementation(() => {
        const height = camera.zoom === "0" ? 500 : 550;
        return new DOMRect(0, i * (height + 32) - area.scrollTop, 800, height);
      });
    }
    area.scrollTop = 582;
    for (const deltaY of [-12, 12]) {
      fireEvent.wheel(houses[1]!, { ctrlKey: true, deltaY, clientX: 400, clientY: 200 });
      const rect = houses[1]!.getBoundingClientRect();
      expect(rect.top + rect.height / 2).toBeCloseTo(200);
    }
    expect(camera.zoom).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "房间全景" }));
    expect(area.scrollTop).toBe(0);
  });

  it("可放大和恢复全景，筛选成员时退出局部视图，保留手动设置的名牌状态", () => {
    const view = renderRoom(workingRoom(18));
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
      const view = renderRoom(data([job("Bot")]));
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

  it("输出复用对话流排版，引用消息和代码都有原操作，不重复展示上一层回复", async () => {
    const messageId = "00000000-0000-4000-8000-000000000001";
    const content = [
      "> #1 · Alice",
      "> 旧的引用",
      "",
      "## **进展**",
      "",
      "| 名称 | 结果 |",
      "| --- | --- |",
      "| 手机 | 通过 |",
      "",
      "- [x] 已核",
      "",
      "```ts",
      "const n = 1",
      "```",
      "",
      `[原消息](#message/${messageId}/1)`,
    ].join("\n");
    const view = renderRoom(data([job("Bot")], [msg(2, "Bot", { content })]));
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    const heading = await screen.findByRole("heading", { name: "进展" });
    expect(heading.querySelector("strong")).toBeTruthy();
    expect(screen.queryByText(/旧的引用/)).toBeNull();
    expect(screen.getByRole("cell", { name: "通过" })).toBeTruthy();
    expect(screen.getByRole("checkbox")).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "原消息" }));
    expect(view.onLocateMessage).toHaveBeenCalledWith(
      { messageId, messageSeq: 1 },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("外链图要点开才加载，替换按钮后 Esc 仍回到原工位，新消息不能沿用加载状态", async () => {
    const output = (seq: number) =>
      data([job("Bot")], [msg(seq, "Bot", { content: `![示意图](https://example.test/${seq})` })]);
    const view = renderRoom(output(2));
    const station = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    station.focus();
    fireEvent.click(station);
    const load = await screen.findByRole("button", { name: /点一下加载/ });
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("img")).toBeNull();
    load.focus();
    fireEvent.click(load);
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe("https://example.test/2");
    expect(document.activeElement).toBe(dialog);
    view.update(output(3));
    expect(dialog.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: /点一下加载/ })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(station);
  });

  it("执行中的发言有排版，图和链接不可用，折叠时 Tab 跳过复制按钮，命令按原文显示", async () => {
    const task = job("Bot");
    const steps: TraceStep[] = [
      {
        id: "s",
        kind: "text",
        startedAt: stamp,
        text: "**进度** [说明](https://example.test) ![图](https://example.test/p)\n\n```js\nlet i = 1\n```",
      },
      { id: "t", kind: "tool", tool: "command", startedAt: stamp, summary: "**命令**" },
    ];
    renderRoom({ ...data([task]), traces: new Map([[task.id, steps]]) });
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    const dialog = screen.getByRole("dialog");
    const toggle = screen.getByRole("button", { name: "展开全文" });
    expect((await screen.findByText("进度")).tagName).toBe("STRONG");
    expect(dialog.querySelector("img, a")).toBeNull();
    expect(dialog.querySelector(".trace-summary")?.textContent).toBe("**命令**");
    const close = dialog.querySelector<HTMLButtonElement>(".app-dialog-close")!;
    close.focus();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "复制代码" }));
  });

  it("工位输出在当前房间读图，预览可切图，Esc 逐层返回，文件可预览或下载", async () => {
    const get = vi.fn(async () => new Response(new Blob(["room"])));
    vi.stubGlobal("fetch", get);
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = () => "blob:studio-output";
      },
    );
    const image = {
      id: "first",
      name: "日间.png",
      kind: "image" as const,
      mime: "image/png",
      size: 16,
      sha256: "0".repeat(64),
    };
    const output = msg(2, "Bot", {
      content: "",
      attachments: [
        image,
        { ...image, id: "second", name: "夜间.png" },
        { ...image, id: "zip", name: "原稿.zip", kind: "file", mime: "application/zip" },
        { ...image, id: "notes", name: "说明.txt", kind: "text", mime: "text/plain" },
      ],
    });
    const activityHistory = { base: "/remote/team", authToken: "fixture", ready: true, epoch: 0 };
    const view = renderRoom({ ...data([job("Bot")], [output]), activityHistory });
    expect(get).not.toHaveBeenCalled();
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    seat.focus();
    fireEvent.click(seat);
    const dialog = screen.getByRole("dialog");
    const open = screen.getByRole("button", { name: "查看图片 日间.png" });
    await screen.findByAltText("日间.png");
    expect(open.closest("[data-office-reply]")).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith("/remote/team/api/attachments/first", {
      headers: { Authorization: "Bearer fixture" },
    });
    expect(screen.getByRole("button", { name: "下载 原稿.zip" })).toBeTruthy();
    open.focus();
    fireEvent.click(open);
    expect(screen.getByRole("dialog", { name: "日间.png" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "夜间.png" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(open);
    const preview = screen.getByRole("button", { name: "预览 说明.txt" });
    preview.focus();
    fireEvent.click(preview);
    expect(screen.getByRole("dialog", { name: "预览 说明.txt" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(preview);
    expect(view.onLocateMessage).not.toHaveBeenCalled();
    expect(view.onMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(preview, { key: "Escape" });
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(seat);
  });

  it("仅有图片时等当前房间连接就绪才读取，过期后提示并保留查看消息入口", async () => {
    const get = vi.fn(async () => new Response(null, { status: 410 }));
    vi.stubGlobal("fetch", get);
    const room = data(
      [job("Bot")],
      [
        msg(2, "Bot", {
          content: "",
          attachments: [
            {
              id: "expired",
              name: "原图.png",
              kind: "image",
              mime: "image/png",
              size: 16,
              sha256: "0".repeat(64),
            },
          ],
        }),
      ],
    );
    const view = renderRoom(room);
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    expect(screen.getByText("连接中…")).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
    view.update({
      ...room,
      activityHistory: { base: "/remote/demo", authToken: "fixture", ready: true, epoch: 1 },
    });
    const expired = screen.getByRole("button", { name: "查看图片 原图.png" });
    expect(await within(expired).findByText("附件已撤回或过期")).toBeTruthy();
    expect(expired).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "查看消息 #2" })).toBeTruthy();
  });

  it("工位发言替换或附件清理时，预览不会串到下一条，焦点仍留在输出内", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("text")),
    );
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = () => "blob:studio-update";
      },
    );
    const room = (n: number, cleared = false) => ({
      ...data(
        [job("Bot")],
        [
          msg(n, "Bot", {
            attachmentsCleared: cleared || undefined,
            attachments: cleared
              ? []
              : [
                  {
                    id: "picture-" + n,
                    name: n + ".png",
                    kind: "image",
                    mime: "image/png",
                    size: 16,
                    sha256: "0".repeat(64),
                  },
                ],
          }),
        ],
      ),
      activityHistory: { base: "", authToken: "fixture", ready: true, epoch: 0 },
    });
    const view = renderRoom(room(2));
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    const dialog = screen.getByRole("dialog");
    for (const n of [2, 3]) {
      const img = await screen.findByAltText(n + ".png");
      fireEvent.click(img);
      expect(screen.getAllByRole("dialog")).toHaveLength(2);
      view.update(n === 2 ? room(3) : room(3, true));
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(document.activeElement).toBe(dialog);
    }
    expect(screen.getByText("附件已清理")).toBeTruthy();
    expect(dialog.querySelector(".message-attachments")).toBeNull();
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
    expect(view.container.querySelector(".office-station")).toBeNull();
    fireEvent.click(screen.getByText("1 个待处理"));
    fireEvent.click(screen.getByRole("button", { name: "Bot · 待回答" }));
    expect(view.onTask).toHaveBeenCalledWith(expect.objectContaining({ status: "waiting_human" }));
  });
  it("提问者离线仍可定位当前会话的待回答和放行，处理后撤掉入口，始终不占工位", () => {
    const task = job("Bot", { status: "waiting_human" });
    const offline = { participants: [bot("Bot", { status: "offline" })] };
    const view = renderRoom(data([task]));
    view.update(data([task], [], offline));
    expect(view.container.querySelector(".office-screen")).toBeNull();
    fireEvent.click(screen.getByText("1 个待处理"));
    fireEvent.click(screen.getByRole("button", { name: "Bot · 待回答" }));
    expect(view.onTask).toHaveBeenCalledWith(task);
    view.update(data([task], [], { ...offline, sessionId: "child" }));
    expect(screen.queryByText("1 个待处理")).toBeNull();
    const request = msg(2, "Bot", {
      kind: "question",
      approval: { requestId: "req", tool: "test" },
    });
    const base = data([job("Bot")], [request], offline);
    view.update({ ...base, pendingApprovals: new Set([request.id]) });
    expect(view.container.querySelector(".office-screen")).toBeNull();
    fireEvent.click(screen.getByText("1 个待处理"));
    fireEvent.click(screen.getByRole("button", { name: "Bot · 待放行" }));
    expect(view.onMessage).toHaveBeenCalledWith(request);
    view.update(base);
    expect(screen.queryByText("1 个待处理")).toBeNull();
    expect(view.container.querySelector(".office-screen")).toBeNull();
  });

  it("键盘聚焦的铃铛或电脑消失时落到全景按钮，已经离开则不抢焦点", () => {
    const view = renderRoom(data([job("Bot", { status: "waiting_human" })]));
    const reset = screen.getByRole("button", { name: "房间全景" });
    screen.getByRole("button", { name: "1 个待处理" }).focus();
    view.update(data([job("Bot")]));
    expect(document.activeElement).toBe(reset);
    screen.getByRole("button", { name: /查看 Bot 的输出/ }).focus();
    view.update(data());
    expect(document.activeElement).toBe(reset);
    view.update(data([job("Bot")]));
    const screenButton = screen.getByRole("button", { name: /查看 Bot 的输出/ });
    screenButton.focus();
    screenButton.blur();
    view.update(data());
    expect(document.activeElement).toBe(document.body);
  });

  it("超过八人可搜索，待处理面板单独打开，不改变原场景", () => {
    const input = workingRoom(16);
    const ask = msg(2, "A7", { kind: "question", approval: { requestId: "req", tool: "test" } });
    const view = renderRoom({ ...input, messages: [ask], pendingApprovals: new Set([ask.id]) });
    const count = () => view.container.querySelectorAll(".office-screen").length;
    fireEvent.click(screen.getByText("1 个待处理"));
    expect(count()).toBe(16);
    expect(screen.getByRole("dialog").querySelectorAll(".office-requests > div")).toHaveLength(1);
    fireEvent.click(screen.getByText("1 个待处理"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count()).toBe(16);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "a14" } });
    expect(count()).toBe(1);
    expect(screen.getByText("A14")).toBeTruthy();
    view.update(data([job("Bot")]));
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
  });
  it("51 个成员只有一个在执行时只画一个居中的大工位和可见姓名，完成后不再占位", () => {
    const participants = [
      bot("Codex"),
      ...Array.from({ length: 50 }, (_, i) =>
        bot("Bee" + i, { status: i < 11 ? "online" : "offline" }),
      ),
    ];
    const running = job("Codex");
    const view = renderRoom(data([running], [], { participants }));
    const room = view.container.querySelector<HTMLElement>(".agent-room")!;
    expect(room.dataset.labels).toBe("true");
    expect(room.dataset.hall).toBe("false");
    expect(room.querySelectorAll(".office-screen")).toHaveLength(1);
    expect(room.querySelector(".office-tag b")?.textContent).toBe("Codex");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(room.textContent).not.toContain("空闲");
    const [spot] = floorPlan([], roomScene(data([running], [], { participants })).singles)
      .levels[0]!.stations;
    expect(spot!.spot[0]).toBe(500);
    expect(spot!.spot[2]).toBeGreaterThanOrEqual(200);
    fireEvent.click(screen.getByRole("button", { name: /查看 Codex 的输出/ }));
    view.update(data([{ ...running, status: "completed" }], [msg(3, "Codex")], { participants }));
    expect(room.querySelector(".office-station")).toBeNull();
    expect(screen.getByText("当前没有 Agent 在工作")).toBeTruthy();
    expect(screen.getByText("发言 3")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "隐藏名牌" }));
    view.update(data([job("Bee1")], [], { participants }));
    expect(room.querySelector(".office-tag b")?.textContent).toBe("Bee1");
  });
  it("房间够大时左上角列进展，提醒不重复，收起对话后提醒改到右上角，按钮合成一条", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
    const jobs = [job("Bee1"), job("Bee2", { status: "waiting_human" })];
    const view = renderRoom(
      data(jobs, [msg(1, "Alice", { content: "@Bee1 核对证书。" }), msg(2, "Bee1")], {
        participants: [bot("Bee1"), bot("Bee2")],
      }),
    );
    const room = view.container.querySelector<HTMLElement>(".agent-room")!;
    const tracker = () => room.querySelector<HTMLElement>(".office-tracker");
    expect(room.dataset.dock).toBe("open");
    expect(room.querySelectorAll(".office-bar .office-camera button")).toHaveLength(3);
    expect(room.querySelector(".studio-chat-toggle")).toBeNull();
    expect(screen.queryByText("1 个待处理")).toBeNull();
    const rows = tracker()!.querySelectorAll<HTMLButtonElement>("button");
    expect([...rows].map((row) => row.querySelector("bdi")?.textContent)).toEqual(["Bee2", "Bee1"]);
    act(() => rows[1]!.focus());
    fireEvent.click(rows[1]!);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.click(rows[0]!);
    expect(view.onTask).toHaveBeenCalledWith(expect.objectContaining({ id: "job-Bee2" }));
    fireEvent.click(screen.getByRole("button", { name: "收起房间对话" }));
    expect(room.dataset.dock).toBe("folded");
    expect(tracker()).toBeNull();
    fireEvent.click(screen.getByText("1 个待处理"));
    expect(screen.getByRole("dialog", { name: "待处理" })).toBeTruthy();
    // 待处理的弹层开着时重新展开，弹层随按钮一起收起，不留空弹层。
    fireEvent.click(screen.getByRole("button", { name: "展开房间对话" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(tracker()).toBeTruthy();
  });
  it("长稿把对话窗口顶高，进展放不下两行时换成右上角的提醒，收稿后换回来", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
    let top = 380;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.matches(".studio-chat")) return new DOMRect(14, top, 460, 680 - top);
      if (this.matches(".office-dock")) return new DOMRect(14, 380, 460, 300);
      return new DOMRect(0, 0, 1200, 700);
    });
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(el: Element) {
          if (el.matches(".studio-chat")) resize = this.notify;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const jobs = [job("Bee1"), job("Bee2", { status: "waiting_human" })];
    const view = renderRoom(data(jobs, [], { participants: [bot("Bee1"), bot("Bee2")] }));
    const shown = () => [
      Boolean(view.container.querySelector(".office-tracker")),
      Boolean(screen.queryByText("1 个待处理")),
    ];
    const grow = (to: number) => {
      top = to;
      act(() => resize());
      return shown();
    };
    expect(shown()).toEqual([true, false]);
    expect(grow(170)).toEqual([true, false]);
    expect(grow(160)).toEqual([false, true]);
    expect(grow(380)).toEqual([true, false]);
    // 逐像素缩矮窗口时，窗口上沿会来回差不到 1px，只换一次。
    expect([168.6, 167.8, 168, 167.2].map((n) => grow(n)[0])).toEqual([true, false, false, false]);
    expect(grow(176)).toEqual([true, false]);
  });
  it("悬浮对话调宽、调高和收起都不挤压或重算底层 3D 房间，全景可直接拖拽平移并一键复位", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.matches(".office-viewfinder") ? 1368 : 1440;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.matches(".office-viewfinder") ? 840 : 860;
    });
    let dockWidth = 460;
    let dockHeight = 360;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.matches(".office-dock") || this.matches(".studio-chat"))
        return new DOMRect(14, 846 - dockHeight, dockWidth, dockHeight);
      if (this.matches(".office-viewfinder")) return new DOMRect(10, 10, 1368, 840);
      if (this.matches(".office-level")) return new DOMRect(120, 20, 1140, 820);
      return new DOMRect(0, 0, 1440, 860);
    });
    const chatCallbacks: (() => void)[] = [];
    const dockCallbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(el: Element) {
          if (el.matches(".studio-chat")) chatCallbacks.push(this.notify);
          if (el.matches(".office-dock")) dockCallbacks.push(this.notify);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const view = renderRoom(workingRoom(2));
    const room = view.container.querySelector<HTMLElement>(".agent-room")!;
    const area = view.container.querySelector<HTMLElement>(".office-floor")!;
    const resetBtn = screen.getByRole("button", { name: "房间全景" });
    // 只由 DockGrips 自己量尺寸更新无障碍属性，不再触发 3D 房间重算
    expect(room.dataset.pannable).toBe("true");
    expect(area.style.getPropertyValue("--pan-pad-x")).toBe("1168px");
    expect(area.style.getPropertyValue("--pan-pad-y")).toBe("660px");
    expect(area.style.getPropertyValue("--fit-width")).toBe("");
    expect(area.style.getPropertyValue("--fit-insets")).toBe("");
    expect(resetBtn.dataset.moved).toBeUndefined();

    // 在全景档（zoom=0）拖拽平移 3D 房间
    area.scrollLeft = 900;
    area.scrollTop = 500;
    const pointer = (target: Element | Window, type: string, clientX: number, clientY: number) =>
      fireEvent(
        target,
        Object.assign(
          new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, buttons: 1 }),
          { pointerId: 1, pointerType: "mouse" },
        ),
      );
    pointer(area, "pointerdown", 600, 400);
    pointer(window, "pointermove", 780, 320);
    pointer(window, "pointerup", 780, 320);
    expect([area.scrollLeft, area.scrollTop]).toEqual([720, 580]);
    expect(resetBtn.dataset.moved).toBe("true");

    // 调宽、调高和收起悬浮对话窗口，底层房间平移位置和参数完全不变
    dockWidth = 860;
    dockHeight = 520;
    act(() => {
      dockCallbacks.forEach((cb) => cb());
      chatCallbacks.forEach((cb) => cb());
    });
    expect([area.scrollLeft, area.scrollTop]).toEqual([720, 580]);
    expect(area.style.getPropertyValue("--pan-pad-x")).toBe("1168px");
    expect(area.style.getPropertyValue("--pan-pad-y")).toBe("660px");
    expect(area.style.getPropertyValue("--frame-width")).toBe("1368px");
    fireEvent.click(screen.getByRole("button", { name: "收起房间对话" }));
    expect(room.dataset.dock).toBe("folded");
    expect([area.scrollLeft, area.scrollTop]).toEqual([720, 580]);

    // 点击「房间全景」复位，回到居中状态并清掉已移动标记
    fireEvent.click(resetBtn);
    expect(resetBtn.dataset.moved).toBeUndefined();
    expect(area.scrollLeft).not.toBe(720);
  });
  it("键盘选好工位后，工位或对话窗口挪动而被挡住时收稿，鼠标点的不收", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
    let [top, seat] = [500, 300];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains("studio-chat")) return new DOMRect(14, top, 460, 680 - top);
      if (this.classList.contains("office-dock")) return new DOMRect(14, 500, 460, 180);
      if (this.classList.contains("office-screen")) return new DOMRect(300, seat, 120, 120);
      return new DOMRect(0, 0, 1200, 700);
    });
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(el: Element) {
          if (el.matches(".studio-chat")) resize = this.notify;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const view = renderRoom(workingRoom(2));
    view.container.classList.add("chat-main");
    const composer = document.createElement("div");
    composer.className = "composer";
    composer.dataset.studio = "editing";
    view.container.append(composer);
    const covered = () => {
      const on = composer.hasAttribute("data-floor-focus");
      composer.removeAttribute("data-floor-focus");
      return on;
    };
    const desk = view.container.querySelector<HTMLElement>(".office-screen")!;
    const keyboard = vi.spyOn(desk, "matches").mockReturnValue(true);
    act(() => desk.focus());
    act(() => resize());
    expect(covered()).toBe(false);
    top = 400;
    act(() => resize());
    expect(covered()).toBe(true);
    [top, seat] = [500, 420];
    view.update(workingRoom(3));
    expect(covered()).toBe(true);
    keyboard.mockReturnValue(false);
    act(() => resize());
    expect(covered()).toBe(false);
  });
  it("大厅密集时也默认显示姓名，手动隐藏才隐藏，待处理列表无角色", () => {
    const view = renderRoom(workingRoom(48));
    const room = view.container.querySelector<HTMLElement>(".agent-room")!;
    expect(room.dataset.dense).toBe("true");
    expect(room.dataset.labels).toBe("true");
    expect(room.querySelectorAll(".office-tag b")).toHaveLength(48);
    fireEvent.click(screen.getByRole("button", { name: "隐藏名牌" }));
    expect(room.dataset.labels).toBe("false");
    const pending = workingRoom(10);
    const paused = [...pending.invocations.values()].map((item) => ({
      ...item,
      status: "waiting_human" as const,
    }));
    view.update(data(paused, [], { participants: pending.participants }));
    expect(room.querySelectorAll(".office-station")).toHaveLength(0);
    fireEvent.click(screen.getByText("10 个待处理"));
    const dialog = screen.getByRole("dialog");
    expect(room.querySelectorAll(".office-station")).toHaveLength(0);
    expect(dialog.querySelectorAll(".office-requests > div")).toHaveLength(10);
    expect(dialog.querySelector("canvas")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "A9" } });
    expect(dialog.querySelectorAll(".office-requests > div")).toHaveLength(1);
    expect(screen.getByText("A9")).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "10 个待处理" }));
    expect(room.querySelector(".office-station")).toBeNull();
  });
  it("另一窗口处理了当前项，筛选无结果时焦点回到输入框，最后一项消失后回到房间", () => {
    const { participants, invocations } = workingRoom(10);
    const paused = [...invocations.values()].map((item) => ({
      ...item,
      status: "waiting_human" as const,
    }));
    const view = renderRoom(data(paused, [], { participants }));
    fireEvent.click(screen.getByText("10 个待处理"));
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "A9" } });
    screen.getByRole("button", { name: "A9 · 待回答" }).focus();
    view.update(
      data(
        paused.filter((item) => item.agentName !== "A9"),
        [],
        { participants },
      ),
    );
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
    expect(document.activeElement).toBe(search);
    view.update(data([], [], { participants }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "隐藏名牌" }));
  });
  it("最后一项处理完还有工位时，关掉消息回到工具栏，不把焦点移给其它人", () => {
    const participants = [bot("Bot"), bot("Bee1")];
    const rest = data([job("Bee1")], [], { participants });
    const view = renderRoom(
      data([job("Bot", { status: "waiting_human" }), job("Bee1")], [], { participants }),
    );
    fireEvent.click(screen.getByText("1 个待处理"));
    screen.getByRole("button", { name: "Bot · 待回答" }).focus();
    view.update({ ...rest, messageOpen: true });
    view.update(rest);
    expect(view.container.querySelector(".office-screen")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "隐藏名牌" }));
  });
  it("点空白收起待处理后回焦，点其它按钮不阻止它获取焦点", () => {
    const view = renderRoom(data([job("Bot", { status: "waiting_human" })]));
    const bell = screen.getByRole("button", { name: "1 个待处理" });
    const blank = view.container.querySelector(".office-house")!;
    const hide = screen.getByRole("button", { name: "隐藏名牌" });
    const press = (el: Element) =>
      fireEvent(el, new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    fireEvent.click(bell);
    expect(press(blank)).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(bell);
    fireEvent.click(bell);
    expect(press(hide)).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("同桌筛选只显示匹配成员，不展示其他人的发言", () => {
    const participants = Array.from({ length: 10 }, (_, i) => bot("A" + i));
    renderRoom(
      data(
        participants.map(({ username }) => job(username)),
        [msg(1, "Alice"), msg(2, "A8")],
        { participants },
      ),
    );
    expect(screen.getByText(/发言 2/)).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "A4" } });
    expect(screen.getAllByRole("button", { name: /的输出/ })).toHaveLength(1);
    expect(screen.queryByText(/发言 2/)).toBeNull();
  });

  it("提问撤回移除当前按钮时留在弹窗里，关闭后回到待处理入口", () => {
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
        constructor(
          public notify: (
            entries: { target: Element; isIntersecting: boolean; boundingClientRect: DOMRect }[],
          ) => void,
        ) {}
        observe(target: Element) {
          listeners.set(target, (visible) =>
            this.notify([
              {
                target,
                isIntersecting: visible,
                boundingClientRect: target.getBoundingClientRect(),
              },
            ]),
          );
        }
        unobserve(target: Element) {
          listeners.delete(target);
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const draw = vi.fn();
    vi.mocked(drawSeat).mockImplementation(() => (time) => draw(time));
    vi.useFakeTimers();
    try {
      const view = renderRoom(
        data([job("Bot"), job("Z", { messageId: "2" })], [], {
          participants: [bot("Bot"), bot("Z")],
        }),
      );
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

  it("全局搜索等房间外的遮罩打开时停画，关闭后继续，进入前已有遮罩则先不动画", async () => {
    const listeners = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          public notify: (
            entries: { target: Element; isIntersecting: boolean; boundingClientRect: DOMRect }[],
          ) => void,
        ) {}
        observe(target: Element) {
          listeners.set(target, (visible) =>
            this.notify([
              {
                target,
                isIntersecting: visible,
                boundingClientRect: target.getBoundingClientRect(),
              },
            ]),
          );
        }
        unobserve(target: Element) {
          listeners.delete(target);
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const draws: number[] = [];
    vi.mocked(drawSeat).mockImplementation(() => (time) => draws.push(time));
    vi.useFakeTimers();
    const cover = document.createElement("div");
    cover.setAttribute("aria-modal", "true");
    document.body.append(cover);
    try {
      const view = renderRoom(data([job("Bot")]));
      const show = (visible: boolean) => listeners.forEach((notify) => notify(visible));
      // 返回这一段里新增的绘制次数。
      const step = () => {
        const before = draws.length;
        vi.advanceTimersByTime(120);
        return draws.length - before;
      };
      // 遮罩先于房间存在：进入视口也不订阅时钟。
      show(true);
      expect(step()).toBe(0);
      // 关掉搜索：从原位继续。
      await act(async () => cover.remove());
      show(true);
      expect(step()).toBeGreaterThan(0);
      // 再开遮罩：立即停画，不再有时钟回调。
      await act(async () => document.body.append(cover));
      expect(step()).toBe(0);
      await act(async () => cover.remove());
      show(true);
      expect(step()).toBeGreaterThan(0);
      // 侧栏遮罩和最大化的终端同样算遮挡。
      cover.removeAttribute("aria-modal");
      cover.className = "panel-scrim";
      await act(async () => document.body.append(cover));
      expect(step()).toBe(0);
      await act(async () => cover.remove());
      show(true);
      expect(step()).toBeGreaterThan(0);
      // 房间自己的输出弹窗仍由组件状态停画，和外部遮罩互不影响。
      fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
      show(true);
      await act(async () => document.body.append(cover));
      await act(async () => cover.remove());
      show(true);
      expect(step()).toBe(0);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      show(true);
      expect(step()).toBeGreaterThan(0);
      view.unmount();
    } finally {
      cover.remove();
      vi.mocked(drawSeat).mockReset();
      vi.useRealTimers();
    }
  });

  it("全屏大面板和窄屏大面板盖住时停画，还原为侧边抽屉或关闭后恢复，切远程房间时仅隐藏本机背景 3D", async () => {
    const listeners = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          public notify: (
            entries: { target: Element; isIntersecting: boolean; boundingClientRect: DOMRect }[],
          ) => void,
        ) {}
        observe(target: Element) {
          listeners.set(target, (visible) =>
            this.notify([
              {
                target,
                isIntersecting: visible,
                boundingClientRect: target.getBoundingClientRect(),
              },
            ]),
          );
        }
        unobserve(target: Element) {
          listeners.delete(target);
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      scale: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const draws: number[] = [];
    vi.mocked(drawSeat).mockImplementation(() => (time) => draws.push(time));
    const originalWidth = window.innerWidth;
    const setWidth = (width: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      window.dispatchEvent(new Event("resize"));
    };
    setWidth(1440);
    localStorage.clear();
    vi.useFakeTimers();
    const callbacks = { onMessage: vi.fn(), onTask: vi.fn() };
    try {
      const show = (visible: boolean) => listeners.forEach((notify) => notify(visible));
      const step = () => {
        const before = draws.length;
        vi.advanceTimersByTime(120);
        return draws.length - before;
      };

      // 1. 真实 SheetPanel：默认全屏铺满时停画；还原为侧边抽屉后恢复；切回全屏再停；窄屏下抽屉同样铺满停画。
      const sheetView = render(
        <div className="workspace">
          <div className="chat-panel">
            <AgentRoom {...data([job("Bot")])} {...callbacks} />
          </div>
          <SheetPanel
            storageKey="test-studio-cover"
            icon={<span />}
            title="产物"
            closeLabel="关闭产物"
            onClose={vi.fn()}
          >
            <div>内容</div>
          </SheetPanel>
        </div>,
      );
      show(true);
      expect(step()).toBe(0);
      const sheet = sheetView.container.querySelector(".sheet-panel")!;
      expect(sheet.hasAttribute("data-maximized")).toBe(true);

      // 还原为侧边面板（宽屏）：左侧 3D 露出，恢复动画。
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "还原为侧边面板" }));
      });
      expect(sheet.hasAttribute("data-maximized")).toBe(false);
      show(true);
      expect(step()).toBeGreaterThan(0);

      // 宽屏抽屉收窄到 <= 900px（CSS 铺满 100vw）：立即停画，拉宽回 1440px 后恢复。
      await act(async () => setWidth(860));
      expect(step()).toBe(0);
      await act(async () => setWidth(1440));
      show(true);
      expect(step()).toBeGreaterThan(0);

      // 再次点击「占满整个窗口」：立即停画。
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "占满整个窗口" }));
      });
      expect(sheet.hasAttribute("data-maximized")).toBe(true);
      expect(step()).toBe(0);

      // 卸载 SheetPanel 后恢复动画。
      await act(async () => {
        sheetView.rerender(
          <div className="workspace">
            <div className="chat-panel">
              <AgentRoom {...data([job("Bot")])} {...callbacks} />
            </div>
          </div>,
        );
      });
      show(true);
      expect(step()).toBeGreaterThan(0);

      // 2. 纯 class 切换 .sheet-panel.maximized 同样停画与恢复。
      const plainSheet = document.createElement("aside");
      plainSheet.className = "sheet-panel";
      await act(async () => document.body.append(plainSheet));
      show(true);
      expect(step()).toBeGreaterThan(0);
      await act(async () => plainSheet.classList.add("maximized"));
      expect(step()).toBe(0);
      await act(async () => plainSheet.classList.remove("maximized"));
      show(true);
      expect(step()).toBeGreaterThan(0);
      await act(async () => plainSheet.remove());

      // 3. 切远程房间：本机 workspace 挂 remote-shown / remote-native-shown 时停画，切回恢复。
      const workspace = sheetView.container.querySelector(".workspace")!;
      await act(async () => workspace.classList.add("remote-shown"));
      expect(step()).toBe(0);
      await act(async () => workspace.classList.remove("remote-shown"));
      show(true);
      expect(step()).toBeGreaterThan(0);

      await act(async () => workspace.classList.add("remote-native-shown"));
      expect(step()).toBe(0);
      await act(async () => workspace.classList.remove("remote-native-shown"));
      show(true);
      expect(step()).toBeGreaterThan(0);
      sheetView.unmount();

      // 4. 原生远程房间自己的前景 3D 不受 remote-native-shown 影响，但被 remote-shown 盖住时停画。
      const remoteView = render(
        <div className="workspace remote-native-shown">
          <div className="remote-native-room">
            <div className="chat-panel">
              <AgentRoom {...data([job("Bot")])} {...callbacks} />
            </div>
          </div>
        </div>,
      );
      show(true);
      expect(step()).toBeGreaterThan(0);
      const remoteWorkspace = remoteView.container.querySelector(".workspace")!;
      await act(async () => remoteWorkspace.classList.add("remote-shown"));
      expect(step()).toBe(0);
      await act(async () => remoteWorkspace.classList.remove("remote-shown"));
      show(true);
      expect(step()).toBeGreaterThan(0);
      remoteView.unmount();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      localStorage.clear();
      vi.mocked(drawSeat).mockReset();
      vi.useRealTimers();
    }
  });

  it("工位位图按显示像素分档，放大跨档才重建并沿用当前姿态", () => {
    const resized = new Map<Element, (width: number) => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(public callback: ResizeObserverCallback) {}
        observe(target: Element) {
          resized.set(target, (width) =>
            this.callback(
              [{ target, contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            ),
          );
        }
        unobserve(target: Element) {
          resized.delete(target);
        }
        disconnect() {
          resized.clear();
        }
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 56, 56),
    );
    const poses: number[] = [];
    vi.mocked(drawSeat).mockImplementation(() => (time) => poses.push(time));
    vi.useFakeTimers();
    try {
      const images = captureImages();
      const view = renderRoom(data([job("Bot")]));
      fireEvent.load(images[0]!);
      Object.defineProperty(images[1]!, "naturalWidth", { value: 3024 });
      fireEvent.load(images[1]!);
      const art = view.container.querySelector<HTMLCanvasElement>("canvas.desk")!;
      // 单人房间在 1 倍屏上约 56 像素宽：334 → 167。
      expect(art.width).toBe(167);
      vi.advanceTimersByTime(120);
      expect(poses.length).toBeGreaterThan(0);
      // 同档内的尺寸变化不重建。
      vi.mocked(drawSeat).mockClear();
      act(() => resized.get(art)!(60));
      expect(art.width).toBe(167);
      expect(drawSeat).not.toHaveBeenCalled();
      // 放大到超过 180 像素：补回原始清晰度，并从当前姿态继续。
      act(() => resized.get(art)!(200));
      expect(art.width).toBe(334);
      expect(drawSeat).toHaveBeenCalledTimes(1);
      expect(vi.mocked(drawSeat).mock.calls[0]!.at(-1)).toBe(poses.at(-1));
    } finally {
      vi.mocked(drawSeat).mockReset();
      vi.useRealTimers();
    }
  });

  it("进度文字、静止和后台不重新绘制，前台仅补画发生变化的工位，卸载时释放位图", () => {
    const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const initial = data([job("Bot"), job("Z", { messageId: "2" })], [], {
      participants: [bot("Bot"), bot("Z")],
    });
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
    const stopping = job("Bot", { status: "cancelling" });
    view.update({
      ...initial,
      invocations: new Map(initial.invocations).set(stopping.id, stopping),
    });
    expect(drawSeat).toHaveBeenCalledTimes(2);
    change(false);
    expect(drawSeat).toHaveBeenCalledTimes(3);
    const art = view.container.querySelector("canvas.desk")!;
    expect(art.getAttribute("width")).not.toBe("0");
    view.unmount();
    expect(art.getAttribute("width")).toBe("0");
  });
});

describe("工位菜单、房间动态与布景", () => {
  it.each(["更换工位形象…", "设置…"])(
    "Shift+F10 后静止的指针落在%s上，下箭头回车仍打开工位形象",
    (hovered) => {
      const settings = vi.fn();
      const mention = vi.fn();
      const input = {
        ...data([job("Bot")]),
        memberActions: () => [
          { label: "设置…", onSelect: settings },
          { label: "提及", onSelect: mention },
        ],
      };
      renderRoom(input);
      const seat = screen.getByRole("button", { name: /查看 Bot 的输出/ });
      seat.focus();
      fireEvent.keyDown(seat, { key: "F10", shiftKey: true });
      const menu = screen.getByRole("menu");
      fireEvent.pointerOver(screen.getByText(hovered));
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      fireEvent.keyDown(menu, { key: "Enter" });
      expect(settings).not.toHaveBeenCalled();
      expect(mention).not.toHaveBeenCalled();
      const panel = screen.getByRole("dialog", { name: "Bot 的工位形象" });
      fireEvent.keyDown(panel, { key: "Escape" });
      expect(document.activeElement).toBe(seat);
    },
  );

  it("键盘浏览形象时把选项完整滚入弹窗，指针聚焦不挪动选项", () => {
    renderRoom(data([job("Bot")]));
    fireEvent.contextMenu(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    fireEvent.click(screen.getByText("更换工位形象…"));
    const option = screen.getByText("赤狐");
    const scroll = vi.fn();
    option.scrollIntoView = scroll;
    const matches = vi.spyOn(option, "matches");
    matches.mockReturnValue(false);
    fireEvent.focus(option);
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.blur(option);
    matches.mockReturnValue(true);
    fireEvent.focus(option);
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("离线交付被场景筛选隐藏后，成员仍打开这一轮结果，保留筛选，撤回后不再能打开", () => {
    const openDeskRef = { current: null as ((id: string) => boolean) | null };
    const onDesks = vi.fn();
    const group = Array.from({ length: 9 }, (_, i) => bot("Peer" + i));
    const jobs = group.map((p) => job(p.username));
    const start = {
      ...data([job("Bot"), ...jobs], [msg(1, "Alice")], { participants: [bot("Bot"), ...group] }),
      onDesks,
      openDeskRef,
      activityScope: "filter-28462",
    };
    const view = renderRoom(start);
    const done = job("Bot", { status: "completed", replyMessageId: "2" });
    const result = msg(2, "Bot", { content: "交付的结果" });
    const latest = msg(3, "Bot", { content: "后续发言" });
    const update = (message: ChatMessage) => ({
      ...data([done, ...jobs], [msg(1, "Alice"), message, latest], {
        participants: [bot("Bot", { status: "offline" }), ...group],
      }),
      onDesks,
      openDeskRef,
      activityScope: start.activityScope,
    });
    view.update(update(result));
    const filter = screen.getByRole("searchbox", { name: "筛选 Agent" }) as HTMLInputElement;
    fireEvent.change(filter, { target: { value: "Peer5" } });
    expect(view.container.querySelector('.office-screen[data-agent-id="Bot"]')).toBeNull();
    expect(onDesks.mock.calls.at(-1)?.[0]?.rows.has("Bot")).toBe(true);
    act(() => {
      expect(openDeskRef.current?.("Bot")).toBe(true);
    });
    expect(screen.getByRole("dialog").textContent).toContain("交付的结果");
    expect(screen.getByRole("dialog").textContent).not.toContain("后续发言");
    expect(filter.value).toBe("Peer5");
    view.update(update({ ...result, deletedAt: stamp }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openDeskRef.current?.("Bot")).toBe(false);
    expect(onDesks.mock.calls.at(-1)?.[0]?.rows.has("Bot")).toBe(false);
    expect(filter.value).toBe("Peer5");
  });

  it("九款形象跟随成员标识，手选后保留，恢复自动采用最新标识", () => {
    localStorage.clear();
    const build = (avatar: "deepseek" | "claude") =>
      data([job("Bot")], [], { participants: [bot("Bot", { avatar, provider: "codex" })] });
    const view = renderRoom(build("deepseek"));
    const seat = () => screen.getByRole("button", { name: /查看 Bot 的输出/ });
    function choose() {
      fireEvent.contextMenu(seat());
      fireEvent.click(screen.getByText("更换工位形象…"));
    }
    expect(seat().dataset.look).toBe("6");
    choose();
    expect(screen.getByText("按标识自动匹配 · 蓝鲸")).toBeTruthy();
    expect(screen.getByRole("dialog").querySelectorAll(".office-look")).toHaveLength(9);
    const filter = screen.getByRole("searchbox", { name: "搜索形象或标识" });
    fireEvent.change(filter, { target: { value: "no-such-logo" } });
    expect(screen.getByText("没有匹配的形象")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "  DeEpSeEk " } });
    expect(screen.getByRole("dialog").querySelectorAll(".office-look")).toHaveLength(1);
    expect(screen.getByText("蓝鲸").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(screen.getByRole("dialog").querySelectorAll(".office-look")).toHaveLength(9);
    fireEvent.change(filter, { target: { value: "蜂" } });
    fireEvent.click(screen.getByText("蜂王"));
    fireEvent.click(screen.getByText("保存"));
    view.update(build("claude"));
    expect(seat().dataset.look).toBe("8");
    choose();
    expect(screen.getByText("手动选择 · 蜂王")).toBeTruthy();
    fireEvent.click(screen.getByText("恢复自动"));
    expect(screen.getByText("按标识自动匹配 · 赤狐")).toBeTruthy();
    fireEvent.click(screen.getByText("保存"));
    expect(seat().dataset.look).toBe("4");
    expect(document.activeElement).toBe(seat());
    localStorage.clear();
  });

  it("允许在工位右击、按菜单键，取消不改外观，保存后重进仍保留", () => {
    localStorage.clear();
    const start = () => renderRoom(data([job("Bot")]));
    const open = () => screen.getByRole("button", { name: /查看 Bot 的输出/ });
    const view = start();
    fireEvent.contextMenu(open());
    expect(screen.queryByText("设置…")).toBeNull();
    fireEvent.click(screen.getByText("更换工位形象…"));
    fireEvent.click(screen.getByText("耳机"));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(open());
    fireEvent.keyDown(open(), { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByText("更换工位形象…"));
    expect(screen.getByText("耳机").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByText("花朵"));
    fireEvent.click(screen.getByText("保存"));
    view.unmount();
    start();
    fireEvent.keyDown(open(), { key: "ContextMenu" });
    fireEvent.click(screen.getByText("更换工位形象…"));
    expect(screen.getByText("花朵").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByText("恢复自动"));
    fireEvent.click(screen.getByText("保存"));
    expect(screen.queryByRole("dialog")).toBeNull();
    localStorage.clear();
  });

  it("电视、墙上的待办和白板连接真实入口，讨论状态可见", () => {
    const images = captureImages();
    const onBoard = vi.fn();
    const input = {
      ...data([job("B"), job("C")], [msg(1, "Alice")], { participants: [bot("B"), bot("C")] }),
      onBoard,
    };
    renderRoom(input);
    images.forEach((image) => fireEvent.load(image));
    expect(screen.getByText("讨论中 · 2 人")).toBeTruthy();
    const tv = screen.getByRole("button", { name: "电视 · 房间动态" });
    fireEvent.click(tv);
    expect(screen.getByRole("dialog", { name: "房间动态" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(tv);
    for (const [label, page] of [
      ["墙上便签 · 待办", "todos"],
      ["墙上白板", "board"],
    ] as const) {
      const action = screen.getByRole("button", { name: label });
      fireEvent.click(action);
      expect(onBoard).toHaveBeenLastCalledWith(page, action);
    }
  });

  it("运行中打开输出并停在过程区，最终答复未露出时两种打开方式都保留待查看", () => {
    const active = job("Bot", { id: "viewing-progress" });
    const view = renderRoom(data([active]));
    fireEvent.click(screen.getByRole("button", { name: /查看 Bot 的输出/ }));
    const scroll = document.querySelector<HTMLElement>(".office-output .app-dialog-body")!;
    scroll.scrollTop = 410;
    view.update(data([{ ...active, status: "completed", replyMessageId: "7" }], [msg(7, "Bot")]));
    expect(scroll.scrollTop).toBe(410);
    for (let i = 0; i < 2; i++) {
      const dialog = screen.getByRole("dialog");
      const body = dialog.querySelector<HTMLElement>(".app-dialog-body")!;
      const reply = body.querySelector<HTMLElement>("[data-office-reply]")!;
      vi.spyOn(body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 70, 300, 150));
      vi.spyOn(reply, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -210, 300, 30));
      fireEvent.scroll(body);
      fireEvent.keyDown(dialog, { key: "Escape" });
      const retained = screen.getByRole("button", { name: /查看 Bot 的输出.*待查看/ });
      if (!i) fireEvent.click(retained);
    }
  });

  it("查看后才移除已完成工位，按本轮回复查看，不展示之后无关发言", () => {
    const active = job("Bot", { id: "job-active" });
    const view = renderRoom(data([active]));
    const done = { ...active, status: "completed", replyMessageId: "7" } as const;
    view.update(data([done], [msg(7, "Bot"), msg(8, "Bot")]));
    const seat = screen.getByRole("button", { name: /查看 Bot 的输出.*待查看/ });
    fireEvent.click(seat);
    expect(screen.getByText("发言 7")).toBeTruthy();
    expect(screen.queryByText("发言 8")).toBeNull();
    const body = document.querySelector<HTMLElement>(".office-output .app-dialog-body")!;
    const reply = body.querySelector<HTMLElement>("[data-office-reply]")!;
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 70, 300, 150));
    vi.spyOn(reply, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 300, 30));
    fireEvent.scroll(body);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(view.container.querySelector(".office-screen")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "房间动态" }));
    expect(screen.getByText("当前没有 Agent 在工作")).toBeTruthy();
  });

  it("动态中键盘聚焦的成员消失时仍留在弹窗，末条关闭可回到动态入口", () => {
    const view = renderRoom(data([job("Bot")]));
    const activity = screen.getByRole("button", { name: "房间动态" });
    fireEvent.click(activity);
    const row = document.querySelector<HTMLElement>(".office-result")!;
    row.focus();
    view.update(data([]));
    const dialog = screen.getByRole("dialog", { name: "房间动态" });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(document.activeElement).toBe(activity);
  });
});

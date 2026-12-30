// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROOMS_PREFIX,
  announceNotification,
  announceOpenRoom,
  announceSidebarToggle,
  announceToast,
  announceToastClose,
  buildRoomsReport,
  desktopToastAvailable,
  roomsMessage,
  useDesktopRoomsReport,
} from "./desktop-rooms-report";

const room = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `房间 ${id}`,
  latestSeq: 10,
  ...extra,
});

describe("buildRoomsReport", () => {
  it("和本机侧栏的房间行同一个口径：当前房间不标未读，已归档的不列，@ 我按已读位置算，转圈来自任务、等你处理按身份算", () => {
    expect(
      buildRoomsReport({
        name: " 小明的 Hive ",
        rooms: [
          room("kx001", { unreadSeq: 12 }),
          room("general"),
          room("old", { archivedAt: "2026-12-01T00:00:00Z" }),
        ],
        currentRoomId: "general",
        readSeqs: { general: 10, kx001: 5 },
        mentionMessages: [
          { roomId: "kx001", seq: 11 },
          { roomId: "general", seq: 3 },
        ],
        taskCounts: new Map([["kx001", { running: 1 }]]),
        attentionCounts: new Map([["kx001", { count: 3 }]]),
      }),
    ).toEqual({
      name: "小明的 Hive",
      rooms: [
        {
          id: "kx001",
          name: "房间 kx001",
          unread: true,
          mention: true,
          attention: 3,
          running: 1,
          current: false,
        },
        {
          id: "general",
          name: "房间 general",
          unread: false,
          mention: false,
          attention: 0,
          running: 0,
          current: true,
        },
      ],
    });
  });

  it("最近活跃的时间：最近一条消息的时间，没有消息的用创建时间（和本机侧栏排序同一个口径）；算不出来的不带", () => {
    const report = buildRoomsReport({
      name: undefined,
      rooms: [
        room("kx001", {
          createdAt: "2026-12-01T00:00:00Z",
          lastActivityAt: "2026-12-05T10:20:30Z",
        }),
        room("general", { createdAt: "2026-12-01T00:00:00Z" }),
        room("weird", {}),
      ],
      currentRoomId: "",
      readSeqs: {},
      mentionMessages: [],
      taskCounts: new Map(),
      attentionCounts: new Map(),
    });
    expect(report.rooms.map((item) => item.lastActivityAt)).toEqual([
      "2026-12-05T10:20:30.000Z",
      "2026-12-01T00:00:00.000Z",
      undefined,
    ]);
    expect("lastActivityAt" in report.rooms[2]!).toBe(false);
  });

  it("最多 60 个房间；没有名字就不带", () => {
    const rooms = Array.from({ length: 70 }, (_, index) => room(`r${index}`));
    const report = buildRoomsReport({
      name: "   ",
      rooms,
      currentRoomId: "",
      readSeqs: {},
      mentionMessages: [],
      taskCounts: new Map(),
      attentionCounts: new Map(),
    });
    expect(report.name).toBeUndefined();
    expect(report.rooms).toHaveLength(60);
  });

  it("等你处理只报按身份算过的数：房间里别人的待答（任务计数里有）不报给本机侧栏", () => {
    const report = buildRoomsReport({
      name: undefined,
      rooms: [room("kx001"), room("general")],
      currentRoomId: "general",
      readSeqs: {},
      mentionMessages: [],
      // 整个房间：kx001 两个等人回答、一个失败，在跑一个
      taskCounts: new Map([["kx001", { waiting: 2, attention: 1, running: 1 }]]),
      // 访客自己的只有一条
      attentionCounts: new Map([["kx001", { count: 1 }]]),
    });
    expect(report.rooms.map((item) => [item.id, item.attention, item.running])).toEqual([
      ["kx001", 1, 1],
      ["general", 0, 0],
    ]);
  });

  it("开启子会话的房间透传精简 sessions（含当前会话、未读、状态），并控制体积不超过老版本桌面端 16KB 上限", () => {
    const subA = "11111111-2222-4333-8444-55555555555a";
    const subB = "22222222-2222-4333-8444-55555555555b";
    const report = buildRoomsReport({
      name: "小明的 Hive",
      rooms: [
        room("kx001", {
          sessions: [
            { id: "main", title: "", archived: false, firstSeq: 0, latestSeq: 10, unreadSeq: 10 },
            {
              id: subA,
              title: "设计评审",
              archived: false,
              firstSeq: 11,
              latestSeq: 25,
              unreadSeq: 25,
            },
            {
              id: subB,
              title: "旧话题",
              archived: true,
              firstSeq: 3,
              latestSeq: 8,
              unreadSeq: 8,
            },
          ],
        }),
        room("general"),
      ],
      currentRoomId: "kx001",
      currentSessionId: subA,
      readSeqs: { kx001: 10, [`kx001/${subA}`]: 20, [`kx001/${subB}`]: 8 },
      mentionMessages: [],
      taskCounts: new Map(),
      attentionCounts: new Map(),
      sessionStatus: new Map([[`kx001/${subA}`, { kind: "running" }]]),
    });
    expect(report.rooms[0]?.sessions).toEqual([
      { id: "main", firstSeq: 0, latestSeq: 10 },
      {
        id: subA,
        title: "设计评审",
        firstSeq: 11,
        latestSeq: 25,
        unread: true,
        current: true,
        status: "running",
      },
      { id: subB, title: "旧话题", archived: true, firstSeq: 3, latestSeq: 8 },
    ]);
    expect(report.rooms[1]).not.toHaveProperty("sessions");

    // 60 个房间各带大量子会话时，自动裁剪以兼容老版本 16KB 单行限制
    const bigRooms = Array.from({ length: 60 }, (_, r) =>
      room(`r${r}`, {
        sessions: [
          { id: "main", title: "", archived: false, firstSeq: 0, latestSeq: 1, unreadSeq: 1 },
          ...Array.from({ length: 12 }, (_, s) => ({
            id: `00000000-0000-4000-8000-${String(r * 100 + s).padStart(12, "0")}`,
            title: `很长的子会话名称用于测试体积裁剪-${r}-${s}`,
            archived: false,
            firstSeq: s + 1,
            latestSeq: s + 10,
            unreadSeq: s + 10,
          })),
        ],
      }),
    );
    const bounded = buildRoomsReport({
      name: "大 Hive",
      rooms: bigRooms,
      currentRoomId: "r0",
      readSeqs: {},
      mentionMessages: [],
      taskCounts: new Map(),
      attentionCounts: new Map(),
    });
    expect(roomsMessage({ kind: "rooms", ...bounded }).length).toBeLessThanOrEqual(16_000);
    expect(bounded.rooms).toHaveLength(60);
  });
});

describe("汇报走控制台", () => {
  let debug: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
  });
  afterEach(() => {
    cleanup();
    debug.mockRestore();
    vi.useRealTimers();
  });

  it("打出来的一行带前缀、只有显示要用的字段；点通知打开房间的请求也是一行", () => {
    expect(roomsMessage({ kind: "open", roomId: "kx001" })).toBe(
      `${ROOMS_PREFIX} {"kind":"open","roomId":"kx001"}`,
    );
    expect(roomsMessage({ kind: "rooms", rooms: [] })).toBe(
      `${ROOMS_PREFIX} {"kind":"rooms","rooms":[]}`,
    );
    announceOpenRoom("kx001");
    expect(debug).toHaveBeenCalledWith(`${ROOMS_PREFIX} {"kind":"open","roomId":"kx001"}`);
    announceOpenRoom("../x");
    announceOpenRoom("http://evil");
    expect(debug).toHaveBeenCalledTimes(1);
    // 弹了通知的报备也是一行；房间 id 不合法的不打
    expect(roomsMessage({ kind: "notify", roomId: "kx001" })).toBe(
      `${ROOMS_PREFIX} {"kind":"notify","roomId":"kx001"}`,
    );
    announceNotification("kx001");
    announceNotification("../x");
    expect(debug).toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenLastCalledWith(`${ROOMS_PREFIX} {"kind":"notify","roomId":"kx001"}`);
    // 嵌在别人的桌面端主窗口里：顶栏「收起左侧栏」切的是那边的左侧栏，也是一行，什么都不带
    announceSidebarToggle();
    expect(debug).toHaveBeenLastCalledWith(`${ROOMS_PREFIX} {"kind":"sidebar"}`);
  });

  it("房间拉到以后才汇报；连着的变化合成一行；内容没变不打", () => {
    const base = {
      name: "小明的 Hive",
      rooms: [] as { id: string; name: string; latestSeq: number }[],
      currentRoomId: "",
      readSeqs: {} as Record<string, number>,
      mentionMessages: [] as { roomId: string; seq: number }[],
      taskCounts: new Map<string, { running: number }>(),
      attentionCounts: new Map<string, { count: number }>(),
    };
    const { rerender, unmount } = renderHook((props: typeof base) => useDesktopRoomsReport(props), {
      initialProps: base,
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(debug).not.toHaveBeenCalled();
    const rooms = [room("kx001"), room("general")];
    rerender({ ...base, rooms });
    rerender({ ...base, rooms, readSeqs: { kx001: 3 } });
    rerender({ ...base, rooms, currentRoomId: "general" });
    act(() => vi.advanceTimersByTime(300));
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith(
      `${ROOMS_PREFIX} {"kind":"rooms","name":"小明的 Hive","rooms":[${JSON.stringify({
        id: "kx001",
        name: "房间 kx001",
        unread: true,
        mention: false,
        attention: 0,
        running: 0,
        current: false,
      })},${JSON.stringify({
        id: "general",
        name: "房间 general",
        unread: false,
        mention: false,
        attention: 0,
        running: 0,
        current: true,
      })}]}`,
    );
    // 之后真的被移出了所有房间：汇报空的
    rerender({ ...base, rooms: [], currentRoomId: "general" });
    act(() => vi.advanceTimersByTime(300));
    expect(debug).toHaveBeenLastCalledWith(
      `${ROOMS_PREFIX} {"kind":"rooms","name":"小明的 Hive","rooms":[]}`,
    );
    unmount();
  });
});

describe("请客户端替页面弹通知", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { superhiveDesktop?: unknown }).superhiveDesktop;
  });

  it("只有客户端在别人服务器的页面 User-Agent 末尾加了那一段才算；客户端自己的本机页面、浏览器、老客户端都不算", () => {
    const electron =
      "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140 Electron/45.4.1 Safari/537.36";
    expect(desktopToastAvailable(`${electron} SuperHiveRemote/1`)).toBe(true);
    expect(desktopToastAvailable(electron)).toBe(false);
    expect(desktopToastAvailable("Mozilla/5.0 Chrome/140 Safari/537.36")).toBe(false);
    (window as { superhiveDesktop?: unknown }).superhiveDesktop = {};
    expect(desktopToastAvailable(`${electron} SuperHiveRemote/1`)).toBe(false);
  });

  it("打一行 toast / toast-close；房间、tag 不像样的不打，太长的先截掉", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    expect(
      announceToast({
        roomId: "kx001",
        title: "标".repeat(300),
        body: "正",
        tag: "mention-kx001",
        waiting: false,
      }),
    ).toBe(true);
    const sent = JSON.parse(String(debug.mock.calls[0]![0]).slice(ROOMS_PREFIX.length)) as {
      title: string;
    };
    expect(sent).toMatchObject({
      kind: "toast",
      roomId: "kx001",
      body: "正",
      tag: "mention-kx001",
    });
    expect(Array.from(sent.title)).toHaveLength(200);
    expect(announceToast({ roomId: "../x", title: "t", body: "", tag: "t", waiting: false })).toBe(
      false,
    );
    expect(
      announceToast({ roomId: "kx001", title: "t", body: "", tag: "有 空格", waiting: false }),
    ).toBe(false);
    announceToastClose("kx001", "attention-1");
    announceToastClose("kx001", "坏 tag");
    expect(debug.mock.calls.map(([line]) => String(line))).toEqual([
      expect.any(String),
      roomsMessage({ kind: "toast-close", roomId: "kx001", tag: "attention-1" }),
    ]);
  });

  it("@ 我带上那一条的 ID 和序号，客户端点了打开房间以后让这一页跳过去；ID 不像样就不带，序号不像样只丢序号", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const id = "6b9567d7-89f0-4568-a5b2-112bb44b117e";
    const base = { roomId: "kx001", title: "t", body: "", tag: "mention-kx001", waiting: false };
    announceToast({ ...base, messageId: id, messageSeq: 205 });
    announceToast({ ...base, messageId: id, messageSeq: 0 });
    announceToast({ ...base, messageId: "不像样", messageSeq: 3 });
    const sent = debug.mock.calls.map(
      ([line]) => JSON.parse(String(line).slice(ROOMS_PREFIX.length)) as Record<string, unknown>,
    );
    expect(sent[0]).toMatchObject({ messageId: id, messageSeq: 205 });
    expect(sent[1]).toMatchObject({ messageId: id });
    expect(sent[1]).not.toHaveProperty("messageSeq");
    expect(sent[2]).not.toHaveProperty("messageId");
    expect(sent[2]).not.toHaveProperty("messageSeq");
  });
});

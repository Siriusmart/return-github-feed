// @vitest-environment jsdom

import { useRef, useState } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, MetaResponse, Participant } from "@superhive/protocol";
import { useRoomConnection } from "./use-room-connection";
import { onMailFlagsChanged } from "./mail-api";
import { onRemoteRoomsEvent } from "./remote-rooms-events";
import { useRoomData } from "./use-room-data";
import { RoomCache } from "./room-cache";
import { RoomTimelineLoading } from "./room-timeline-loading";
import { useMessageScroll } from "./use-message-scroll";
import { buildTimeline, mergeMessages } from "./timeline";
import { render, screen } from "@testing-library/react";

const notify = vi.hoisted(() => ({ tone: vi.fn(), show: vi.fn() }));
vi.mock("./browser-notify", () => ({
  playNotificationTone: notify.tone,
  showBrowserNotification: notify.show,
}));
/** 各用例可以改：默认不响不弹 */
const harnessPreferences: {
  messageNotifications: "off" | "mentions" | "all";
  notificationSound: boolean;
  presenceNotifications: boolean;
} = { messageNotifications: "off", notificationSound: false, presenceNotifications: false };

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(event: Event) => void>>();
  constructor() {
    FakeSocket.instances.push(this);
  }
  addEventListener(type: string, callback: (event: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  emit(type: string, event: Event) {
    for (const callback of this.listeners.get(type) ?? []) callback(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open", new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.emit("close", new Event("close"));
  }
  receive(event: object) {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

const meta = { wsUrl: "ws://localhost/ws" } as MetaResponse;
const person = (roomId: string): Participant => ({
  id: roomId,
  roomId,
  username: "Alice",
  type: "human",
  status: "online",
  joinedAt: "2026-11-26T00:00:00Z",
  lastSeenAt: "2026-11-26T00:00:00Z",
});
const message = (roomId: string, seq: number): ChatMessage => ({
  id: `${roomId}-${seq}`,
  roomId,
  seq,
  senderId: roomId,
  senderName: "Alice",
  senderType: "human",
  content: `${roomId} ${seq}`,
  mentions: [],
  traceId: roomId,
  hopCount: 0,
  createdAt: "2026-11-26T00:00:00Z",
});
const snapshot = (
  roomId: string,
  messages: ChatMessage[] = [],
  features = ["room.switch"],
): object => ({
  type: "room.snapshot",
  self: person(roomId),
  participants: [person(roomId)],
  messages,
  latestSeq: messages.at(-1)?.seq ?? 0,
  invocations: [],
  whiteboard: [],
  approvals: [],
  features,
});
const noOp = () => undefined;
const pluginsChanged = vi.fn();
const removeRoom = vi.fn();
const roomDeleted = vi.fn();

function useHarness() {
  const [currentRoomId, setRoomId] = useState("general");
  const [state, setConnectionState] = useState<"connecting" | "online" | "offline">("connecting");
  const [error, setError] = useState<string>();
  const room = useRoomData({ base: "", authToken: "test-token", currentRoomId });
  const switchRoom = (roomId: string) => {
    room.activateRoom(roomId, { scrollTop: 240, nearBottom: false, visibleLimit: 50 });
    setRoomId(roomId);
  };
  useRoomConnection({
    meta,
    username: "Alice",
    authToken: "test-token",
    base: "",
    currentRoomId,
    room,
    refreshRooms: async () => undefined,
    switchRoom,
    upsertRoom: noOp,
    removeRoom,
    onAccessLost: noOp,
    setConnectionState,
    setError,
    setArtifactsEpoch: noOp,
    setPendingNewMessages: noOp,
    setRecallCandidateId: noOp,
    setWorktreeNotices: noOp,
    worktreeNoticeVersion: useRef(0),
    setPendingAnswers: noOp,
    notificationPreferencesRef: useRef(harnessPreferences),
    slowOpsRef: useRef(undefined),
    setIncidentAttention: noOp,
    onPluginsChanged: pluginsChanged,
    attentionRef: useRef(undefined),
    globalEventsRef: useRef({
      onInvocation: noOp,
      onSchedule: noOp,
      onWhiteboard: noOp,
      onRoomActivity: noOp,
      onRoomDeleted: roomDeleted,
      onReadState: noOp,
      onSnapshot: noOp,
    }),
  });
  return { room, switchRoom, state, error, currentRoomId };
}

describe("single connection room navigation", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ messages: [], latestSeq: 0 }))),
    );
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function start(features = ["room.switch"], messages = [message("general", 1)]) {
    const hook = renderHook(useHarness);
    const socket = FakeSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.receive(snapshot("general", messages, features));
    });
    return { ...hook, socket };
  }

  it("同一调用重试先清掉上轮步骤，保留本轮步骤，不比较 Agent 和服务端的时钟", () => {
    const { result, socket } = start();
    const roomId = "general";
    const id = "retry";
    const startedAt = "2026-11-26T00:00:05.000Z";
    const update = (attempts: number, status: string) =>
      socket.receive({
        type: "invocation.updated",
        invocation: { id, roomId, attempts, status, startedAt, updatedAt: startedAt },
      });
    const trace = { type: "invocation.trace", roomId, invocationId: id };
    const first = {
      id: "step",
      kind: "tool",
      summary: "first",
      startedAt: "2026-11-26T00:00:09.000Z",
    };
    const second = { ...first, summary: "second", startedAt: "2026-11-26T00:00:04.880Z" };
    act(() => {
      update(1, "running");
      socket.receive({ ...trace, steps: [first] });
      update(1, "failed");
      socket.receive({ ...trace, ended: true, steps: [] });
    });
    expect(result.current.room.traces.get(id)).toEqual([first]);
    act(() => update(2, "queued"));
    expect(result.current.room.traces.has(id)).toBe(false);
    act(() => update(2, "running"));
    expect(result.current.room.traces.has(id)).toBe(false);
    act(() => {
      socket.receive({ ...trace, steps: [second] });
      update(2, "running");
      update(1, "failed");
    });
    expect(result.current.room.invocations.get(id)?.attempts).toBe(2);
    expect(result.current.room.traces.get(id)).toEqual([second]);
    // 即使缺失结束事件，下一轮的第一批步骤和轮次更新在同一次渲染中到达也不混轮。
    act(() => {
      update(3, "running");
      socket.receive({ ...trace, steps: [{ ...first, id: "third" }] });
    });
    expect(result.current.room.traces.get(id)).toEqual([{ ...first, id: "third" }]);
  });

  it("断线期间重试并结束，快照只保留同轮的过程汇总", () => {
    const { result, socket } = start();
    const roomId = "general";
    const task = { roomId, status: "completed", attempts: 1 };
    const current = { ...task, id: "same" };
    const retry = { ...task, id: "retry" };
    const step = { id: "original", kind: "text", startedAt: "2026-11-26T00:00:00Z", text: "进展" };
    act(() => {
      socket.receive({ ...snapshot(roomId), invocations: [current, retry] });
      for (const invocationId of [current.id, retry.id]) {
        socket.receive({
          type: "invocation.trace",
          roomId,
          invocationId,
          steps: [step],
          ended: true,
        });
      }
    });
    expect(result.current.room.traces.size).toBe(2);
    act(() =>
      socket.receive({ ...snapshot(roomId), invocations: [current, { ...retry, attempts: 2 }] }),
    );
    expect([...result.current.room.traces]).toEqual([[current.id, [step]]]);
  });

  it("switches without reconnecting, restores cached data immediately, and catches up", async () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    expect(FakeSocket.instances).toHaveLength(1);
    expect(socket.sent.at(-1)).toEqual({ type: "room.switch", roomId: "second" });
    expect(result.current.state).toBe("online");
    expect(result.current.room.socketRef.current).toBeUndefined();
    act(() => socket.receive(snapshot("second", [message("second", 2)])));
    act(() => result.current.switchRoom("general"));
    expect(result.current.room.messagesLoaded).toBe(true);
    expect(result.current.room.messages).toEqual([message("general", 1)]);
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ messages: [message("general", 2)], latestSeq: 2 })),
    );
    await act(async () => socket.receive(snapshot("general", [message("general", 2)])));
    expect(fetch).toHaveBeenCalledWith(
      "/api/rooms/general/messages?afterSeq=1&limit=500",
      expect.anything(),
    );
    expect(result.current.room.messages.map((item) => item.seq)).toEqual([1, 2]);
    expect(socket.sent.filter((event) => event.type === "participant.join")).toHaveLength(1);
  });

  it("does not chime or notify for a system notice, but still does for a normal message", () => {
    Object.assign(harnessPreferences, { messageNotifications: "all", notificationSound: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      const { socket } = start();
      const fromBob = (seq: number, kind?: ChatMessage["kind"]): ChatMessage => ({
        ...message("general", seq),
        senderName: "Bob",
        ...(kind ? { kind } : {}),
      });
      act(() => socket.receive({ type: "message.created", message: fromBob(2, "notice") }));
      expect(notify.tone).not.toHaveBeenCalled();
      expect(notify.show).not.toHaveBeenCalled();
      act(() => socket.receive({ type: "message.created", message: fromBob(3) }));
      expect(notify.tone).toHaveBeenCalledTimes(1);
      expect(notify.show).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(harnessPreferences, { messageNotifications: "off", notificationSound: false });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      notify.tone.mockClear();
      notify.show.mockClear();
    }
  });

  it("别的房间里 @ 我：按「消息通知」设置弹，写明是哪个房间；关了、正看着、自己 @ 自己都不弹", () => {
    Object.assign(harnessPreferences, {
      messageNotifications: "mentions",
      notificationSound: true,
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      const { socket } = start();
      const mention = (patch: object = {}) => ({
        type: "mention",
        roomId: "design",
        messageId: "design-7",
        seq: 7,
        senderName: "Bob",
        preview: "@Alice 看一下",
        ...patch,
      });
      // 页面露着但窗口没焦点：不算在看，弹
      act(() => socket.receive(mention()));
      expect(notify.show).toHaveBeenCalledTimes(1);
      expect(notify.show).toHaveBeenLastCalledWith(
        "Bob 在 # design 提到了你",
        "@Alice 看一下",
        expect.any(Function),
      );
      expect(notify.tone).toHaveBeenCalledTimes(1);
      // 只有附件
      act(() => socket.receive(mention({ preview: "", attachmentCount: 2 })));
      expect(notify.show).toHaveBeenLastCalledWith(
        "Bob 在 # design 提到了你",
        "[2 个附件]",
        expect.any(Function),
      );
      notify.show.mockClear();
      notify.tone.mockClear();
      // 正看着（可见又有焦点）：只响一声，不弹
      focused.mockReturnValue(true);
      act(() => socket.receive(mention()));
      expect(notify.show).not.toHaveBeenCalled();
      expect(notify.tone).toHaveBeenCalledTimes(1);
      focused.mockReturnValue(false);
      // 自己 @ 自己、当前房间的（照常走 message.created）不弹
      act(() => socket.receive(mention({ senderName: "alice" })));
      act(() => socket.receive(mention({ roomId: "general" })));
      expect(notify.show).not.toHaveBeenCalled();
      // 消息通知关了：不响也不弹
      Object.assign(harnessPreferences, { messageNotifications: "off" });
      notify.tone.mockClear();
      act(() => socket.receive(mention()));
      expect(notify.show).not.toHaveBeenCalled();
      expect(notify.tone).not.toHaveBeenCalled();
    } finally {
      Object.assign(harnessPreferences, { messageNotifications: "off", notificationSound: false });
      visibility.mockRestore();
      focused.mockRestore();
      notify.tone.mockClear();
      notify.show.mockClear();
    }
  });

  it("开在客户端「别人的服务器」里：@ 我交给客户端弹（toast），页面自己不弹", () => {
    Object.assign(harnessPreferences, { messageNotifications: "mentions" });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 Chrome/140 Electron/45.4.1 SuperHiveRemote/1");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      const { socket } = start();
      act(() =>
        socket.receive({
          type: "mention",
          roomId: "design",
          messageId: "00000000-0000-4000-9000-000000000007",
          seq: 7,
          senderName: "Bob",
          preview: "@Alice 看一下",
        }),
      );
      act(() =>
        socket.receive({
          type: "message.created",
          message: {
            ...message("general", 3),
            id: "00000000-0000-4000-9000-000000000003",
            senderName: "Bob",
            mentions: ["Alice"],
          },
        }),
      );
      expect(notify.show).not.toHaveBeenCalled();
      const toasts = debug.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[superhive-rooms] "))
        .map((line) => JSON.parse(line.slice("[superhive-rooms] ".length)) as unknown);
      expect(toasts).toEqual([
        {
          kind: "toast",
          roomId: "design",
          title: "Bob 在 # design 提到了你",
          body: "@Alice 看一下",
          tag: "mention-design",
          waiting: false,
          // 点了通知，客户端打开房间以后让这一页跳到这一条
          messageId: "00000000-0000-4000-9000-000000000007",
          messageSeq: 7,
        },
        {
          kind: "toast",
          roomId: "general",
          title: "Bob 在 SuperHive 提到了你",
          body: "general 3",
          tag: "mention-general",
          waiting: false,
          messageId: "00000000-0000-4000-9000-000000000003",
          messageSeq: 3,
        },
      ]);
    } finally {
      Object.assign(harnessPreferences, { messageNotifications: "off" });
      visibility.mockRestore();
      agent.mockRestore();
      debug.mockRestore();
      notify.show.mockClear();
    }
  });

  it("still delivers plugins.changed after switching rooms on the same connection", () => {
    pluginsChanged.mockClear();
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    // 切换中（新房间快照还没到）也要收：插件列表按房间取，版本号只负责触发重取
    act(() => socket.receive({ type: "plugins.changed" }));
    act(() => socket.receive(snapshot("second", [message("second", 1)])));
    act(() => socket.receive({ type: "plugins.changed" }));
    expect(FakeSocket.instances).toHaveLength(1);
    expect(pluginsChanged).toHaveBeenCalledTimes(2);
  });

  it("passes mail.flags.changed on to mail cards and the connectors panel, even mid-switch", () => {
    const changed: string[] = [];
    const stop = onMailFlagsChanged((mailbox) => changed.push(mailbox));
    try {
      const { result, socket } = start();
      act(() => socket.receive({ type: "mail.flags.changed", mailbox: "rd@qq.com" }));
      act(() => result.current.switchRoom("second"));
      act(() => socket.receive({ type: "mail.flags.changed", mailbox: "rd@gmail.com" }));
      expect(changed).toEqual(["rd@qq.com", "rd@gmail.com"]);
    } finally {
      stop();
    }
  });

  it("别人的房间：本机 Hive 推的 guest-rooms.changed、remote.mention 转给侧栏和右下角提示，切房间中途也转", () => {
    const got: string[] = [];
    const stop = onRemoteRoomsEvent((event) => got.push(event.type));
    try {
      const { result, socket } = start();
      const server = {
        origin: "http://10.0.0.2:8787",
        key: "6c67d0d5187e",
        host: "10.0.0.2:8787",
        rooms: [{ id: "design", name: "设计评审", unread: true }],
        status: "ok",
        addedAt: "2026-12-01T00:00:00Z",
        mentions: 1,
        pushMentions: true,
      };
      act(() => socket.receive({ type: "guest-rooms.changed", server }));
      act(() => result.current.switchRoom("second"));
      act(() =>
        socket.receive({
          type: "remote.mention",
          mention: {
            key: "6c67d0d5187e",
            roomId: "design",
            messageId: "00000000-0000-4000-8000-000000000001",
            seq: 3,
            senderName: "小明",
            preview: "@Alice 看一下",
            createdAt: "2026-12-15T08:00:00.000Z",
          },
          roomName: "设计评审",
        }),
      );
      expect(got).toEqual(["guest-rooms.changed", "remote.mention"]);
      // 本机房间的提示音、系统通知不因为它们响
      expect(notify.show).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("falls back to reconnecting when the snapshot advertises no switch support", () => {
    const { result, socket } = start([]);
    act(() => result.current.switchRoom("second"));
    expect(socket.readyState).toBe(3);
    expect(socket.sent.some((event) => event.type === "room.switch")).toBe(false);
    expect(FakeSocket.instances).toHaveLength(2);
    const next = FakeSocket.instances[1]!;
    act(() => next.open());
    expect(next.sent[0]).toMatchObject({ type: "participant.join", roomId: "second" });
  });

  it("reconnects to the latest selected room, then resumes afterSeq catch-up", async () => {
    const { result, socket } = start();
    act(() => {
      result.current.switchRoom("second");
      socket.close();
    });
    act(() => vi.advanceTimersByTime(500));
    const next = FakeSocket.instances[1]!;
    act(() => next.open());
    expect(next.sent[0]?.roomId).toBe("second");
    act(() => next.receive(snapshot("second", [message("second", 3)])));
    act(() => next.close());
    act(() => vi.advanceTimersByTime(500));
    const reconnected = FakeSocket.instances[2]!;
    await act(async () => {
      reconnected.open();
      reconnected.receive(snapshot("second", [message("second", 4)]));
    });
    expect(fetch).toHaveBeenCalledWith(
      "/api/rooms/second/messages?afterSeq=3&limit=500",
      expect.anything(),
    );
    expect(result.current.state).toBe("online");
  });

  it("serializes rapid switches and ignores a stale snapshot and foreign presence", () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    act(() => result.current.switchRoom("general"));
    expect(result.current.room.socketRef.current).toBeUndefined();
    act(() => socket.receive(snapshot("second", [message("second", 5)])));
    expect(result.current.room.messages.map((item) => item.roomId)).toEqual(["general"]);
    expect(socket.sent.at(-1)).toEqual({ type: "room.switch", roomId: "general" });
    act(() => socket.receive({ type: "presence.changed", participant: person("second") }));
    expect(result.current.room.participants.map((item) => item.roomId)).toEqual(["general"]);
  });

  it("discards a catch-up response after switching away and back", async () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second")));
    act(() => result.current.switchRoom("general"));
    let finish: (response: Response) => void = noOp;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    act(() => socket.receive(snapshot("general")));
    act(() => result.current.switchRoom("second"));
    await act(async () =>
      finish(new Response(JSON.stringify({ messages: [message("general", 99)], latestSeq: 99 }))),
    );
    expect(result.current.room.messages).toEqual([]);
    expect(result.current.room.latestSeqRef.current).toBe(0);
  });

  it("continues catch-up beyond one server page and also catches up an empty cached room", async () => {
    const { result, socket } = start(["room.switch"], []);
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second")));
    act(() => result.current.switchRoom("general"));
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [message("general", 500)], latestSeq: 501 })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [message("general", 501)], latestSeq: 501 })),
      );
    await act(async () => socket.receive(snapshot("general", [message("general", 501)])));
    expect(fetch).toHaveBeenCalledWith(
      "/api/rooms/general/messages?afterSeq=0&limit=500",
      expect.anything(),
    );
    expect(fetch).toHaveBeenCalledWith(
      "/api/rooms/general/messages?afterSeq=500&limit=500",
      expect.anything(),
    );
    expect(result.current.room.messages.map((item) => item.seq)).toEqual([500, 501]);
  });

  it("returns to the subscribed room after a rejected switch without closing the connection", () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("missing"));
    act(() => socket.receive({ type: "error", code: "ROOM_NOT_FOUND", message: "Missing room" }));
    expect(result.current.currentRoomId).toBe("general");
    expect(result.current.room.messagesLoaded).toBe(true);
    expect(result.current.error).toBe("Missing room");
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it.each(["USERNAME_TAKEN", "ROOM_FORBIDDEN", "ROOM_ARCHIVED", "ROOM_NOT_FOUND"])(
    "没进成别的房间（%s）退回来：重新取一次快照，核对完才算数，为什么没进成一直写着",
    async (code) => {
      const seqs = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, index) => message("general", from + index));
      const { result, socket } = start(["room.switch"], seqs(1, 3));
      const room = () => result.current.room;
      const recalled = { ...message("general", 2), content: "", deletedAt: "now" };
      const server = [message("general", 1), recalled, ...seqs(3, 6)];
      vi.mocked(fetch).mockImplementation(
        async () => new Response(JSON.stringify({ messages: server.slice(3), latestSeq: 6 })),
      );
      act(() => result.current.switchRoom("taken"));
      // 切房期间撤回的、新来的都不归这边收
      act(() => socket.receive({ type: "error", code, message: "进不去" }));
      expect(result.current.currentRoomId).toBe("general");
      expect(result.current.state).toBe("online");
      expect(result.current.error).toBe("进不去");
      expect(socket.sent.at(-1)).toEqual({ type: "room.switch", roomId: "general" });
      expect(room().socketRef.current).toBe(socket);
      expect(room().checks).toBeUndefined();
      // 快照还没到，这时来的先不放：中间缺的 4、5 还没补
      act(() => socket.receive({ type: "message.created", message: message("general", 6) }));
      expect(room().messages.map((item) => item.seq)).toEqual([1, 2, 3]);
      await act(async () => {
        socket.receive(snapshot("general", server));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(room().messages.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(room().messages[1]?.deletedAt).toBe("now");
      expect(room().checks).toBeDefined();
      expect(room().unchecked).toEqual([]);
      expect(result.current.error).toBe("进不去");
      expect(FakeSocket.instances).toHaveLength(1);
      act(() => socket.receive({ type: "message.created", message: message("general", 7) }));
      expect(room().messages).toHaveLength(7);
    },
  );

  it.each(["断线", "超时", "已点回原房"])(
    "切房中途%s，重连加入目标被拒也要重新核对原房",
    async (mode) => {
      const { result, socket } = start();
      const room = () => result.current.room;
      act(() => result.current.switchRoom("taken"));
      if (mode !== "超时") act(() => socket.close());
      await act(() => vi.advanceTimersByTimeAsync(mode === "超时" ? 10_500 : 500));
      const joining = FakeSocket.instances[1]!;
      act(() => joining.open());
      expect(joining.sent[0]).toMatchObject({ type: "participant.join", roomId: "taken" });
      if (mode === "已点回原房") act(() => result.current.switchRoom("general"));
      act(() => joining.receive({ type: "error", code: "USERNAME_TAKEN", message: "占用" }));
      expect(result.current.currentRoomId).toBe("general");
      expect(room().checks).toBeUndefined();
      expect(room().socketRef.current).toBeUndefined();
      const back = FakeSocket.instances[2]!;
      act(() => back.open());
      expect(back.sent[0]).toMatchObject({ type: "participant.join", roomId: "general" });
      expect(room().checks).toBeUndefined();
      const recalled = { ...message("general", 1), content: "", deletedAt: "now" };
      vi.mocked(fetch).mockImplementation(
        async (input) =>
          new Response(
            JSON.stringify({
              messages: [recalled, message("general", 2)].slice(
                String(input).includes("afterSeq=0") ? 0 : 1,
              ),
              latestSeq: 2,
            }),
          ),
      );
      act(() => back.receive(snapshot("general", [message("general", 2)])));
      expect(room().unchecked).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current.state).toBe("online");
      expect(result.current.error).toBe(mode === "已点回原房" ? undefined : "占用");
      expect(room().socketRef.current).toBe(back);
      expect(room().messages[0]).toEqual(recalled);
      expect(room().unchecked).toEqual([]);
      act(() => back.receive({ type: "message.created", message: message("general", 3) }));
      expect(room().messages.map((item) => item.seq)).toEqual([1, 2, 3]);
    },
  );

  it("原房重连也同名时停下，不反复尝试", async () => {
    const { result, socket } = start();
    act(() => socket.close());
    await act(() => vi.advanceTimersByTimeAsync(500));
    const joining = FakeSocket.instances[1]!;
    act(() => joining.open());
    act(() => joining.receive({ type: "error", code: "USERNAME_TAKEN", message: "占用" }));
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(result.current.state).toBe("offline");
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("还没等到被拒就自己点回来了：照样重新取快照，不当成这个房间也进不去；一直没等到就重连", async () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("taken"));
    act(() => result.current.switchRoom("general"));
    act(() => socket.receive({ type: "error", code: "USERNAME_TAKEN", message: "占用" }));
    expect(result.current.state).toBe("online");
    expect(result.current.error).toBeUndefined();
    expect(socket.sent.at(-1)).toEqual({ type: "room.switch", roomId: "general" });
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(FakeSocket.instances).toHaveLength(2);
    act(() => FakeSocket.instances[1]!.open());
    expect(FakeSocket.instances[1]!.sent[0]).toMatchObject({ roomId: "general" });
  });

  it("drops a deleted room from the list and moves off it when it was the open one", () => {
    removeRoom.mockClear();
    roomDeleted.mockClear();
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second", [message("second", 2)])));
    // 删的是别的房间：只从列表里拿掉，不切房间
    act(() => socket.receive({ type: "room.deleted", roomId: "old", fallbackRoomId: "general" }));
    expect(result.current.currentRoomId).toBe("second");
    expect(roomDeleted).toHaveBeenCalledWith("old");
    expect(removeRoom).toHaveBeenCalledWith("old");
    // 删的是正看着的：切到 Server 给的去处并说明
    act(() =>
      socket.receive({ type: "room.deleted", roomId: "second", fallbackRoomId: "general" }),
    );
    expect(result.current.currentRoomId).toBe("general");
    expect(result.current.error).toBe("房间 # second 已被删除，已切换到 # general。");
  });

  it("moves a guest off a room whose access ended and reconnects right away into the fallback", () => {
    removeRoom.mockClear();
    roomDeleted.mockClear();
    const { result, socket } = start();
    act(() => result.current.switchRoom("design"));
    act(() => socket.receive(snapshot("design", [message("design", 2)])));
    // 别的房间结束了：只从侧栏拿掉，连接照旧
    act(() =>
      socket.receive({
        type: "room.access-ended",
        roomId: "ops",
        reason: "expired",
        fallbackRoomId: "general",
      }),
    );
    expect(result.current.currentRoomId).toBe("design");
    expect(roomDeleted).toHaveBeenCalledWith("ops");
    expect(removeRoom).toHaveBeenCalledWith("ops");
    // 正看着的房间结束了：换到还能进的房间并说明；Server 断开后不等退避，马上按新房间重连
    act(() =>
      socket.receive({
        type: "room.access-ended",
        roomId: "design",
        reason: "revoked",
        fallbackRoomId: "general",
      }),
    );
    expect(result.current.currentRoomId).toBe("general");
    expect(result.current.error).toBe("你已经不在 # design 里了，已切换到 # general。");
    act(() => socket.close());
    expect(FakeSocket.instances).toHaveLength(2);
    const next = FakeSocket.instances[1]!;
    act(() => next.open());
    expect(next.sent[0]).toMatchObject({ type: "participant.join", roomId: "general" });
  });

  it("returns to the subscribed room when switching to a room that was deleted", () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("gone"));
    act(() =>
      socket.receive({ type: "error", code: "ROOM_DELETED", message: "房间 #gone 已被删除。" }),
    );
    expect(result.current.currentRoomId).toBe("general");
    expect(result.current.error).toBe("房间 #gone 已被删除。");
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("joins the latest room if navigation happens before the socket opens", () => {
    const { result } = renderHook(useHarness);
    act(() => result.current.switchRoom("second"));
    const socket = FakeSocket.instances[0]!;
    act(() => socket.open());
    expect(socket.sent[0]?.roomId).toBe("second");
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("refreshes cached recalls outside the recent snapshot and drops messages removed by a clear", async () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second")));
    act(() => result.current.switchRoom("general"));
    const deleted = { ...message("general", 1), content: "", deletedAt: "2026-11-26T01:00:00Z" };
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [message("general", 3)], latestSeq: 3 })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ messages: [deleted, message("general", 3)], latestSeq: 3 })),
      );
    await act(async () =>
      socket.receive({
        ...(snapshot("general", [message("general", 3)]) as Record<string, unknown>),
        firstSeq: 1,
      }),
    );
    expect(result.current.room.messages[0]?.deletedAt).toBe(deleted.deletedAt);
    act(() =>
      socket.receive({
        ...(snapshot("general", [message("general", 4)]) as Record<string, unknown>),
        firstSeq: 4,
      }),
    );
    expect(result.current.room.messages.map((item) => item.seq)).toEqual([4]);
  });

  it("跳去看过旧消息后重连：旧段只核对已有的，从最近那段补到最新，断档里的不插进来", async () => {
    const { result, socket } = start(
      ["room.switch"],
      [message("general", 91), message("general", 92)],
    );
    act(
      () =>
        void result.current.room.addHistory(
          [
            {
              sessionId: undefined,
              messages: [20, 21, 22].map((seq) => message("general", seq)),
              from: 20,
              to: 22,
            },
          ],
          result.current.room.changes.mark(),
        ),
    );
    // 断档里的撤回通知、清理提示都不放进列表
    const recalled = (seq: number) => ({
      ...message("general", seq),
      content: "",
      deletedAt: "2026-11-26T01:00:00Z",
    });
    act(() => {
      socket.receive({ type: "message.deleted", message: recalled(50) });
      socket.receive({
        type: "messages.pruned",
        roomId: "general",
        seqs: [40, 41],
        notice: message("general", 41),
        firstSeq: 1,
      });
    });
    const seqs = () => result.current.room.messages.map((item) => item.seq);
    expect(seqs()).toEqual([20, 21, 22, 91, 92]);
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second")));
    act(() => result.current.switchRoom("general"));
    expect(seqs()).toEqual([20, 21, 22, 91, 92]);
    expect([...result.current.room.gaps]).toEqual([["main", [22]]]);
    // 离开时第 21 条被撤回；断档里还有 23 到 90 条
    const server = Array.from({ length: 95 }, (_, index) =>
      index + 1 === 21 ? recalled(21) : message("general", index + 1),
    );
    const queries: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      queries.push(`${query.get("afterSeq")}/${query.get("limit")}`);
      const after = Number(query.get("afterSeq"));
      const rows = server.filter((item) => item.seq > after).slice(0, Number(query.get("limit")));
      return new Response(JSON.stringify({ messages: rows, latestSeq: 95 }));
    });
    await act(async () =>
      socket.receive({
        ...(snapshot("general", server.slice(-2)) as Record<string, unknown>),
        firstSeq: 1,
      }),
    );
    expect(seqs()).toEqual([20, 21, 22, 91, 92, 93, 94, 95]);
    expect(result.current.room.messages[1]?.deletedAt).toBeTruthy();
    expect([...result.current.room.gaps]).toEqual([["main", [22]]]);
    // 每段只取自己那几条，多要一条确认后面没有漏的
    expect(queries).toEqual(["92/500", "19/4", "90/3"]);
  });

  describe("撤回、更新、清理和取旧消息同时发生", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => message("general", from + index));
    const recall = (seq: number) => ({
      ...message("general", seq),
      content: "",
      deletedAt: "2026-11-26T01:00:00Z",
    });
    const setup = () => {
      const view = start(["room.switch"], range(941, 1040));
      const room = () => view.result.current.room;
      const place = (rows: ChatMessage[], from: number, to: number, since: number) =>
        act(
          () => void room().addHistory([{ sessionId: undefined, messages: rows, from, to }], since),
        );
      const seqs = () => room().messages.map((item) => item.seq);
      return { ...view, room, place, seqs };
    };

    it("撤回还没载入的旧消息：不插进列表，跳转后断档还在，翻到时是撤回后的样子", () => {
      const { socket, room, place, seqs } = setup();
      act(() => socket.receive({ type: "message.deleted", message: recall(13) }));
      expect(seqs()[0]).toBe(941);
      place(range(151, 300), 151, 300, room().changes.mark());
      expect(room().gaps.get("main")).toEqual([300]);
      // 先跳再撤回也一样：不成为这一段的第一条，往上翻仍从 151 接
      act(() => socket.receive({ type: "message.deleted", message: recall(14) }));
      expect(seqs()[0]).toBe(151);
      // 已经载入的当场换成撤回占位
      act(() => socket.receive({ type: "message.deleted", message: recall(203) }));
      expect(room().messages.find((item) => item.seq === 203)?.deletedAt).toBeTruthy();
      expect(seqs()).toHaveLength(250);
    });

    it("等旧页的时候撤回、收回提问或清理了：晚到的正文不再显示出来", () => {
      const { socket, room, place, seqs } = setup();
      const since = room().changes.mark();
      const withdrawn = { reason: "已经发进群了", at: "2026-12-03T03:00:00Z" };
      const notice = {
        ...message("general", 160),
        id: "notice",
        kind: "notice",
        content: "已删除",
      };
      act(() => {
        socket.receive({ type: "message.deleted", message: recall(203) });
        socket.receive({
          type: "message.updated",
          message: { ...message("general", 204), kind: "question", withdrawn },
        });
        // 第 155 条受保留规则保护，没有删
        socket.receive({
          type: "messages.pruned",
          roomId: "general",
          seqs: range(100, 160)
            .map((item) => item.seq)
            .filter((seq) => seq !== 155),
          notice,
          firstSeq: 155,
        });
      });
      expect(seqs()[0]).toBe(941);
      place(range(151, 300), 151, 300, since);
      expect(seqs().slice(0, 3)).toEqual([155, 160, 161]);
      const find = (seq: number) => room().messages.find((item) => item.seq === seq);
      expect(find(160)?.content).toBe("已删除");
      expect(find(203)).toMatchObject({ content: "" });
      expect(find(203)?.deletedAt).toBeTruthy();
      expect(find(204)?.withdrawn).toEqual(withdrawn);
    });

    it("等的时候房间被清空：晚到的旧页作废", () => {
      const { socket, room, place, seqs } = setup();
      const since = room().changes.mark();
      act(() => socket.receive({ type: "room.cleared", message: message("general", 1041) }));
      place(range(151, 300), 151, 300, since);
      expect(seqs()).toEqual([1041]);
      expect(room().gaps.size).toBe(0);
    });
  });

  describe("重连后核对断线前载入的消息", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => message("general", from + index));
    /** 跳去看过 201–250、401–450 两段，最近的是 501–600；之后断线。server 是断线期间服务器上的样子 */
    const offline = () => {
      const view = start(["room.switch"], range(501, 600));
      const room = () => view.result.current.room;
      const since = room().changes.mark();
      const page = (from: number, to: number) => ({
        sessionId: undefined,
        messages: range(from, to),
        from,
        to,
      });
      act(() => void room().addHistory([page(201, 250), page(401, 450)], since));
      let server = range(1, 600);
      const queries: string[] = [];
      const failing = new Map<string, number>();
      vi.mocked(fetch).mockImplementation(async (input) => {
        const query = new URL(String(input), "http://hive.test").searchParams;
        const after = Number(query.get("afterSeq"));
        queries.push(`${after}/${query.get("limit")}`);
        const status = failing.get(String(after));
        if (status) return new Response("{}", { status });
        const messages = server
          .filter((item) => item.seq > after)
          .slice(0, Number(query.get("limit")));
        return new Response(JSON.stringify({ messages, latestSeq: server.at(-1)!.seq }));
      });
      /** 收到快照，还没等到补拉和核对的响应 */
      const receive = () =>
        act(() =>
          view.socket.receive({
            ...(snapshot("general", server.slice(-100)) as Record<string, unknown>),
            firstSeq: server[0]!.seq,
          }),
        );
      const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
      const reconnect = () => {
        receive();
        return settle();
      };
      return {
        ...view,
        room,
        queries,
        failing,
        receive,
        settle,
        reconnect,
        change: (next: (rows: ChatMessage[]) => ChatMessage[]) => {
          server = next(server);
        },
        seqs: () => room().messages.map((item) => item.seq),
        find: (seq: number) => room().messages.find((item) => item.seq === seq),
      };
    };

    it("断线期间清理掉的核对后去掉，受保护留下的和那行提示照常显示；等的时候收到的新消息不丢", async () => {
      const { room, seqs, find, receive, settle, change, socket } = offline();
      const notice = { ...message("general", 240), id: "notice", kind: "notice" as const };
      change((rows) => [
        rows[219]!,
        notice,
        ...rows.filter((item) => item.seq > 240 && item.seq !== 445),
      ]);
      receive();
      // 还没核对完：清理掉的可能还在，都标着没核对过
      expect(room().unchecked).toEqual([
        { key: "main", from: 220, to: 250 },
        { key: "main", from: 401, to: 450 },
      ]);
      act(() => socket.receive({ type: "message.created", message: message("general", 601) }));
      await settle();
      expect(seqs().filter((seq) => seq < 401)).toEqual([
        220,
        240,
        ...range(241, 250).map((item) => item.seq),
      ]);
      expect(find(240)?.id).toBe("notice");
      expect(find(445)).toBeUndefined();
      expect(find(601)).toBeTruthy();
      expect(room().unchecked).toEqual([]);
      expect(room().gaps.get("main")).toEqual([250, 450]);
    });

    it("有一段没核对成功：别的段照常核对，这一段隔一会自动再试，成功后收起提示", async () => {
      const { result, room, find, reconnect, change, failing, queries } = offline();
      const recalled = (seq: number) => ({
        ...message("general", seq),
        content: "",
        deletedAt: "now",
      });
      change((rows) =>
        rows.map((item) => ([205, 405].includes(item.seq) ? recalled(item.seq) : item)),
      );
      failing.set("200", 503);
      await reconnect();
      expect(find(405)?.deletedAt).toBeTruthy();
      expect(find(205)?.deletedAt).toBeUndefined();
      expect(room().unchecked).toEqual([{ key: "main", from: 201, to: 250 }]);
      expect(result.current.error).toContain("503");
      queries.length = 0;
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(queries).toEqual(["200/51"]);
      expect(result.current.error).toContain("503");
      failing.clear();
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(queries).toEqual(["200/51", "200/51"]);
      expect(find(205)?.deletedAt).toBeTruthy();
      expect(room().unchecked).toEqual([]);
      expect(result.current.error).toBeUndefined();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(queries).toHaveLength(2);
    });

    it("断线期间漏掉的没取到：留着断档，不和后面的连在一起，自动再试时补上；又断线几次也从那里接着补", async () => {
      const { room, seqs, reconnect, change, failing, queries } = offline();
      change((rows) => [...rows, ...range(601, 770)]);
      failing.set("600", 503);
      await reconnect();
      expect(seqs().slice(-101)).toEqual([600, ...range(671, 770).map((item) => item.seq)]);
      expect(room().gaps.get("main")).toEqual([250, 450, 600]);
      await reconnect();
      expect(room().gaps.get("main")).toEqual([250, 450, 600]);
      failing.clear();
      change((rows) => [...rows, ...range(771, 900)]);
      await reconnect();
      // 这次漏了 771–800，上次的 601–670 也还没补上，一起补
      expect(room().gaps.get("main")).toEqual([250, 450]);
      expect(seqs().slice(-301)).toEqual(range(600, 900).map((item) => item.seq));
      queries.length = 0;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(queries).toEqual([]);
      // 补完了，下次只从收到的最后一条补
      await reconnect();
      expect(queries).toContain("900/500");
    });

    it("只核对还在用的旧段，其余的去掉；旧段攒得太多时也只留还在用的", async () => {
      const { room, seqs, reconnect, queries } = offline();
      room().viewRef.current = { inUse: () => [{ from: 420, to: 420 }], holdPlace: noOp };
      await reconnect();
      expect(seqs()[0]).toBe(401);
      expect(room().gaps.get("main")).toEqual([450]);
      expect(queries).toEqual(["600/500", "400/51"]);
    });

    it("跳过的地方太多时，只留还在用的、刚取到的和最近的", () => {
      const { result } = start(["room.switch"], [message("general", 90_000)]);
      const room = () => result.current.room;
      room().viewRef.current = { inUse: () => [{ from: 5010, to: 5010 }], holdPlace: noOp };
      const jumpTo = (from: number) =>
        act(() => {
          const to = from + 99;
          const page = { sessionId: undefined, messages: range(from, to), from, to };
          room().addHistory([page], room().changes.mark());
        });
      const starts = Array.from({ length: 29 }, (_, index) => (index + 1) * 1000);
      starts.forEach(jumpTo);
      expect(room().messages).toHaveLength(2901);
      jumpTo(40_000);
      // 在看的只留附近：上面到这一段的头，下面 50 条
      expect(room().gaps.get("main")).toEqual([5060, 40_099]);
      expect(room().messages).toHaveLength(162);
      expect(room().messages.at(-1)?.seq).toBe(90_000);
    });

    it("跳过的地方连成几千条的一段时，也只留还在用的，重连只核对这些", async () => {
      const { result, socket } = start(["room.switch"], range(8901, 9000));
      const room = () => result.current.room;
      room().viewRef.current = { inUse: () => [{ from: 5900, to: 5969 }], holdPlace: noOp };
      for (let from = 151; from <= 6001; from += 150) {
        const to = from + 149;
        const page = { sessionId: undefined, messages: range(from, to), from, to };
        act(() => void room().addHistory([page], room().changes.mark()));
      }
      expect(room().messages.length).toBeLessThanOrEqual(3000);
      const queries: string[] = [];
      vi.mocked(fetch).mockImplementation(async (input) => {
        const query = new URL(String(input), "http://hive.test").searchParams;
        const [after, limit] = [Number(query.get("afterSeq")), Number(query.get("limit"))];
        queries.push(`${after}/${limit}`);
        const messages = range(after + 1, Math.min(after + limit, 9000));
        return new Response(JSON.stringify({ messages, latestSeq: 9000 }));
      });
      await act(async () => socket.receive(snapshot("general", range(8901, 9000))));
      expect(queries).toEqual(["9000/500", "5879/141"]);
      expect(room().messages.map((item) => item.seq)).toEqual(
        [...range(5880, 6019), ...range(8901, 9000)].map((item) => item.seq),
      );
      expect(room().gaps.get("main")).toEqual([6019]);
    });

    it("两段都没取到时，先恢复的那段不收起提示，都取到了才收起；人关掉的不再弹出来", async () => {
      const { result, room, reconnect, failing, queries } = offline();
      failing.set("200", 503).set("400", 503);
      await reconnect();
      expect(result.current.error).toContain("503");
      failing.delete("400");
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(room().unchecked).toEqual([{ key: "main", from: 201, to: 250 }]);
      expect(result.current.error).toContain("503");
      failing.clear();
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(room().unchecked).toEqual([]);
      expect(result.current.error).toBeUndefined();
      expect(queries.filter((query) => query === "200/51")).toHaveLength(3);
    });

    it.each([
      [500, 503],
      [503, 500],
    ])(
      "两段因为不同的原因没取到（%s、%s）：好了一段，提示换成另一段的，都好了才收起",
      async (...codes) => {
        const { result, room, reconnect, failing } = offline();
        failing.set("200", codes[0]).set("400", codes[1]);
        await reconnect();
        expect(result.current.error).toContain(String(codes[0]));
        failing.delete("200");
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(room().unchecked).toEqual([{ key: "main", from: 401, to: 450 }]);
        expect(result.current.error).toContain(String(codes[1]));
        failing.clear();
        await act(() => vi.advanceTimersByTimeAsync(4000));
        expect(room().unchecked).toEqual([]);
        expect(result.current.error).toBeUndefined();
      },
    );

    it("一断线就算没核对过，正在取的停下；连上、收到快照后才重新核对", async () => {
      const { room, reconnect, queries, failing, socket } = offline();
      failing.set("200", 503);
      await reconnect();
      expect(room().checks).toBeDefined();
      queries.length = 0;
      act(() => socket.close());
      expect(room().checks).toBeUndefined();
      // 重连已经连上，还没收到快照
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(FakeSocket.instances).toHaveLength(2);
      expect(room().checks).toBeUndefined();
      expect(queries).toEqual([]);
    });
  });

  it("几个会话的消息隔得很远时重连：各会话只核对自己载入的，不把中间整段读回来", async () => {
    const inSession = (seq: number, sessionId?: string) => ({
      ...message("general", seq),
      ...(sessionId && { sessionId }),
    });
    const sessionOf = (seq: number) => (seq <= 400 ? "a" : seq <= 840 ? "b" : undefined);
    const server = Array.from({ length: 6485 }, (_, index) =>
      inSession(index + 1, sessionOf(index + 1)),
    );
    const features = ["room.switch", "room-sessions"];
    const { result, socket } = start(features, server.slice(-100));
    act(() => {
      for (const [sessionId, from, to] of [
        ["a", 301, 400],
        ["b", 741, 840],
        [undefined, 931, 1080],
      ] as const)
        result.current.room.addHistory(
          [
            {
              sessionId,
              messages: server.slice(from - 1, to),
              from,
              to: sessionId ? Infinity : to,
            },
          ],
          result.current.room.changes.mark(),
        );
    });
    const loaded = result.current.room.messages.length;
    expect(loaded).toBe(450);
    server[981] = { ...server[981]!, content: "", deletedAt: "2026-11-26T01:00:00Z" };
    server.push(inSession(6486));
    let rows = 0;
    const queries: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const query = new URL(String(input), "http://hive.test").searchParams;
      const session = query.get("sessionId");
      const found = server
        .filter(
          (item) =>
            item.seq > Number(query.get("afterSeq")) &&
            (session === "all" || (item.sessionId ?? "main") === session),
        )
        .slice(0, Number(query.get("limit")));
      rows += found.length;
      queries.push([query.get("afterSeq"), query.get("limit"), session].join("/"));
      return new Response(JSON.stringify({ messages: found, latestSeq: 6486 }));
    });
    await act(async () =>
      socket.receive({
        ...(snapshot("general", server.slice(-100), features) as Record<string, unknown>),
        firstSeq: 1,
      }),
    );
    expect(queries).toEqual([
      "6485/500/all",
      "300/101/a",
      "740/101/b",
      "930/151/main",
      "6385/2/main",
    ]);
    expect(rows).toBeLessThan(loaded + 5);
    expect(result.current.room.messages.find((item) => item.seq === 982)?.deletedAt).toBeTruthy();
    expect(result.current.room.messages).toHaveLength(loaded + 1);
    expect([...result.current.room.gaps]).toEqual([["main", [1080]]]);
  });

  it("does not undo a recall with an older in-flight HTTP response", async () => {
    const { result, socket } = start();
    act(() => result.current.switchRoom("second"));
    act(() => socket.receive(snapshot("second")));
    act(() => result.current.switchRoom("general"));
    let finish: (response: Response) => void = noOp;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    act(() => socket.receive(snapshot("general", [message("general", 2)])));
    const deleted = { ...message("general", 1), content: "", deletedAt: "2026-11-26T01:00:00Z" };
    act(() => socket.receive({ type: "message.deleted", message: deleted }));
    await act(async () =>
      finish(
        new Response(
          JSON.stringify({
            messages: [message("general", 1), message("general", 2)],
            latestSeq: 2,
          }),
        ),
      ),
    );
    expect(result.current.room.messages[0]?.deletedAt).toBe(deleted.deletedAt);
  });

  it("只更新本房间已加载消息的附件，保留正文，迟到的消息不能放回附件", () => {
    const original = {
      ...message("general", 1),
      attachments: [
        {
          id: "00000000-0000-4000-8000-000000000000",
          name: "a.png",
          mime: "image/png",
          size: 50,
          kind: "image" as const,
          sha256: "a".repeat(64),
        },
      ],
    };
    const { result, socket } = start([], [original, message("general", 2)]);
    act(() => socket.receive({ type: "attachments.pruned", roomId: "other", seqs: [1] }));
    expect(result.current.room.messages[0]?.attachments).toEqual(original.attachments);
    act(() => socket.receive({ type: "attachments.pruned", roomId: "general", seqs: [1, 99] }));
    act(() => socket.receive({ type: "message.updated", message: original }));
    expect(result.current.room.messages).toHaveLength(2);
    expect(result.current.room.messages[0]).toMatchObject({
      content: original.content,
      attachmentsCleared: true,
    });
    expect(result.current.room.messages[0]?.attachments).toBeUndefined();
  });

  it("上翻和跳转的旧响应晚到时保留未加载消息正文，清理标记不跨房间", () => {
    const { result, socket } = start(["room.switch"], [message("general", 51)]);
    const file = {
      id: "expired",
      name: "a.txt",
      mime: "text/plain",
      kind: "file" as const,
      size: 8,
      sha256: "a".repeat(64),
    };
    const page = [15, 16, 17, 18].map((seq) => ({
      ...message("general", seq),
      content: seq === 16 ? "" : "保留正文",
      attachments: [file],
    }));
    act(() => {
      socket.receive({ type: "attachments.pruned", roomId: "general", seqs: [15, 16] });
      socket.receive({ type: "attachments.pruned", roomId: "general", seqs: [17] });
      result.current.room.setMessages((current) => mergeMessages(current, page));
    });
    const check = () => {
      const rows = result.current.room.messages;
      expect(rows.slice(0, 3).map((row) => row.content)).toEqual(["保留正文", "", "保留正文"]);
      expect(rows.slice(0, 3).every((row) => row.attachmentsCleared && !row.attachments)).toBe(
        true,
      );
      expect(rows[3]?.attachments).toEqual([file]);
    };
    check();
    act(() => result.current.room.setMessages(page));
    check();
    act(() => result.current.switchRoom("other"));
    act(() =>
      socket.receive(snapshot("other", [{ ...message("other", 15), attachments: [file] }])),
    );
    expect(result.current.room.messages[0]?.attachments).toEqual([file]);
  });

  it("applies message.updated (a withdrawn question) only to messages already loaded", () => {
    const { result, socket } = start();
    act(() => socket.receive(snapshot("general", [message("general", 1), message("general", 2)])));
    const withdrawn = { reason: "已经发进群了", at: "2026-12-03T03:00:00Z" };
    act(() =>
      socket.receive({
        type: "message.updated",
        message: { ...message("general", 2), kind: "question", withdrawn },
      }),
    );
    expect(result.current.room.messages.map((item) => item.seq)).toEqual([1, 2]);
    expect(result.current.room.messages[1]?.withdrawn).toEqual(withdrawn);
    // 没载入的旧提问不塞进时间线，免得中间出现断档
    act(() =>
      socket.receive({
        type: "message.updated",
        message: { ...message("general", 0), id: "old", kind: "question", withdrawn },
      }),
    );
    expect(result.current.room.messages.map((item) => item.id)).toEqual(["general-1", "general-2"]);
  });
});

describe("room loading and cache", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });
  it("keeps only five recently used rooms and promotes cache hits", () => {
    const cache = new RoomCache<number>();
    for (let index = 0; index < 5; index++) cache.set(String(index), index);
    cache.get("0");
    cache.set("5", 5);
    expect(cache.get("1")).toBeUndefined();
    expect(cache.get("0")).toBe(0);
  });
  it("does not flash a logo or skeleton before 300ms", () => {
    vi.useFakeTimers();
    const { container } = render(<RoomTimelineLoading />);
    expect(container.innerHTML).toBe("");
    act(() => vi.advanceTimersByTime(299));
    expect(container.innerHTML).toBe("");
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status").className).toBe("room-timeline-skeleton");
    expect(container.querySelector("svg")).toBeNull();
  });
  it("restores reading position instead of scrolling cached messages to the bottom", () => {
    const messages = [message("general", 1)];
    const { result, rerender } = renderHook(
      ({ messages }: { messages: ChatMessage[] }) =>
        useMessageScroll({ messages, username: "Reader", timeline: buildTimeline(messages) }),
      { initialProps: { messages } },
    );
    const list = document.createElement("div");
    const content = document.createElement("div");
    list.append(content);
    document.body.append(list);
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo;
    Object.defineProperties(list, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
    result.current.messageListRef.current = list;
    act(() => result.current.setScrollContentElement(content));
    scrollTo.mockClear();
    act(() =>
      result.current.restoreRoomScroll({ scrollTop: 240, nearBottom: false, visibleLimit: 50 }),
    );
    rerender({ messages: [...messages] });
    expect(scrollTo).toHaveBeenCalledWith({ top: 240, behavior: "instant" });
    expect(result.current.nearBottomRef.current).toBe(false);
    scrollTo.mockClear();
    rerender({ messages: [...messages, message("general", 2)] });
    expect(scrollTo).not.toHaveBeenCalled();
    list.remove();
  });
  it("does not count system notices as new messages while reading earlier ones", () => {
    const first = [message("general", 1)];
    const { result, rerender } = renderHook(
      ({ messages }: { messages: ChatMessage[] }) =>
        useMessageScroll({ messages, username: "Reader", timeline: buildTimeline(messages) }),
      { initialProps: { messages: first } },
    );
    result.current.nearBottomRef.current = false;
    const notice: ChatMessage = { ...message("general", 2), kind: "notice" };
    rerender({ messages: [...first, notice] });
    expect(result.current.pendingNewMessages).toBe(0);
    rerender({ messages: [...first, notice, message("general", 3)] });
    expect(result.current.pendingNewMessages).toBe(1);
  });
  it("does not reuse cached room data across credentials", () => {
    const { result, rerender } = renderHook(
      ({ authToken }) => useRoomData({ base: "", authToken, currentRoomId: "general" }),
      { initialProps: { authToken: "first" } },
    );
    act(() => {
      result.current.setMessages([message("general", 1)]);
      result.current.setMessagesLoaded(true);
    });
    act(() =>
      result.current.activateRoom("second", { scrollTop: 0, nearBottom: true, visibleLimit: 25 }),
    );
    rerender({ authToken: "second" });
    act(() =>
      result.current.activateRoom("general", { scrollTop: 0, nearBottom: true, visibleLimit: 25 }),
    );
    expect(result.current.messages).toEqual([]);
    expect(result.current.messagesLoaded).toBe(false);
  });
});

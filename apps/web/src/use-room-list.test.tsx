// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MetaResponse, RoomSummary } from "@superhive/protocol";
import type { ReadStateApi } from "./read-state";
import type { RemoteGuestRoom } from "./remote-servers-model";
import { useRoomList } from "./use-room-list";

const at = (minutesAgo: number) =>
  new Date(Date.parse("2026-12-07T12:00:00Z") - minutesAgo * 60_000).toISOString();

const room = (id: string, minutesAgo: number): RoomSummary =>
  ({
    id,
    name: id,
    createdAt: at(600),
    lastActivityAt: at(minutesAgo),
    onlineCount: 0,
    latestSeq: 0,
  }) as RoomSummary;

const guest = (id: string, minutesAgo: number): RemoteGuestRoom => ({
  kind: "remote",
  id: `remote:http://x:1#${id}`,
  origin: "http://x:1",
  host: "x:1",
  serverName: "小明的 Hive",
  open: true,
  window: true,
  reportedAt: undefined,
  stale: undefined,
  room: {
    id,
    name: id,
    unread: false,
    mention: false,
    attention: 0,
    running: 0,
    current: false,
    lastActivityAt: at(minutesAgo),
  },
});

const meta = { name: "Hive" } as MetaResponse;
const setError = vi.fn();
const readState = {
  readSeqs: {},
  advance: vi.fn(),
  sync: vi.fn(async () => undefined),
} as unknown as ReadStateApi;

type Props = { remote?: readonly RemoteGuestRoom[]; remoteReady?: boolean };

/** 拉房间接口回什么：一组房间，或者一个由用例决定什么时候到的 Promise */
function installRooms(response: RoomSummary[] | Promise<RoomSummary[]> | Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/rooms?includeArchived")) {
        if (response instanceof Response) return response;
        return new Response(JSON.stringify({ rooms: await response }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${String(input)}`);
    }),
  );
}

function renderList(initial: Props) {
  return renderHook(
    (props: Props) =>
      useRoomList({
        base: "http://hive",
        authToken: "token",
        meta,
        isOwner: true,
        username: "rd",
        latestSeqRef: { current: 0 },
        readState,
        setError,
        ...props,
      }),
    { initialProps: initial },
  );
}

const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id);
/** 不在悬停、里面也没有焦点的列表元素 */
const detached = () => document.createElement("div");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setError.mockClear();
});

it("房间写入只更新提交的字段，迟到的创建或设置回包不还原已删话题和旧活动", async () => {
  const earlier = {
    ...room("general", 3),
    sessions: [
      { id: "gone", title: "旧话题", archived: false, firstSeq: 1, latestSeq: 2, unreadSeq: 2 },
    ],
  };
  installRooms([earlier]);
  const { result } = renderList({});
  await waitFor(() => expect(result.current.rooms).toEqual([earlier]));
  const pending = result.current.applyRoomWrite;
  const latest = { ...room("general", 1), name: "新的名字", onlineCount: 8, latestSeq: 5 };
  act(() =>
    result.current.upsertRoom({ type: "rooms.changed", room: latest, deletedSessionId: "gone" }),
  );
  act(() => pending(earlier, "POST", {}));
  act(() =>
    pending({ ...earlier, name: "旧的名字", leadAgent: "worker", leadMode: "manual" }, "PATCH", {
      name: "旧的名字",
      leadAgent: "worker",
    }),
  );
  expect(result.current.rooms).toEqual([{ ...latest, leadAgent: "worker", leadMode: "manual" }]);
  act(() => result.current.removeRoom("general"));
  act(() => pending(earlier, "PATCH", { archived: true }));
  expect(result.current.rooms).toEqual([]);
});

describe("重连期间房间列表迟到", () => {
  const old = room("dev", 3);
  const next = { ...old, name: "新房间", createdAt: at(1), workspace: "/work/new" };
  const other = room("other", 2);

  async function refreshing(initial: RoomSummary[]) {
    installRooms(initial);
    const { result } = renderList({});
    await waitFor(() => expect(result.current.rooms).toEqual(initial));
    let resolve!: (rooms: RoomSummary[]) => void;
    installRooms(new Promise((done) => (resolve = done)));
    const request = result.current.refreshRooms();
    const finish = (rooms: RoomSummary[]) =>
      act(async () => {
        resolve(rooms);
        await request;
      });
    return { result, finish };
  }

  it.each(["推送新建", "同 ID 重建", "漏收删除后重建", "本地新建"])(
    "%s后保留新房间及其设置入口，同时接收其他房间",
    async (change) => {
      const initial = change.endsWith("重建") ? [old] : [];
      const { result, finish } = await refreshing(initial);
      if (change === "同 ID 重建")
        act(() => result.current.setRooms((rooms) => rooms.filter((item) => item.id !== old.id)));
      act(() => {
        if (change === "本地新建") result.current.applyRoomWrite(next, "POST", {});
        else result.current.upsertRoom({ type: "rooms.changed", room: next });
      });
      await finish([...initial, other]);
      expect(result.current.rooms).toEqual([other, next]);
    },
  );

  it("重建时不把旧房间的话题带到新房间", async () => {
    const sessions = [
      { id: "topic", title: "旧话题", archived: false, firstSeq: 1, latestSeq: 2, unreadSeq: 2 },
    ];
    const { result, finish } = await refreshing([{ ...old, sessions }]);
    act(() => result.current.upsertRoom({ type: "rooms.changed", room: next }));
    expect(result.current.rooms).toEqual([next]);
    await finish([{ ...old, sessions }]);
    expect(result.current.rooms).toEqual([next]);
  });

  it("迟到的删除回执、旧摘要及创建时间不符的修改回执不能覆盖新房间", async () => {
    const { result, finish } = await refreshing([old]);
    act(() => result.current.applyRoomWrite(next, "PATCH", { name: next.name }));
    expect(result.current.rooms).toEqual([old]);
    act(() => result.current.upsertRoom({ type: "rooms.changed", room: next }));
    act(() => result.current.removeRoom(old.id, old.createdAt));
    expect(result.current.rooms).toEqual([next]);
    act(() => result.current.upsertRoom({ type: "rooms.changed", room: old }));
    await finish([old]);
    expect(result.current.rooms).toEqual([next]);
    act(() => result.current.removeRoom(next.id, next.createdAt));
    expect(result.current.rooms).toEqual([]);
  });

  it("重连列表能纠正推送遗漏的重建，即使期间收到旧房间摘要", async () => {
    const { result, finish } = await refreshing([old]);
    act(() => result.current.upsertRoom({ type: "rooms.changed", room: { ...old, name: "旧" } }));
    await finish([next]);
    expect(result.current.rooms).toEqual([next]);
  });

  it("不复活已删除的房间，不回退已更新的房间设置", async () => {
    const { result, finish } = await refreshing([old, other]);
    const renamed = { ...other, name: "已改名" };
    act(() => {
      result.current.setRooms((rooms) => rooms.filter((item) => item.id !== old.id));
      result.current.removeRoom("unseen");
      result.current.applyRoomWrite(renamed, "PATCH", { name: renamed.name });
    });
    await finish([old, other, room("unseen", 1)]);
    expect(result.current.rooms).toEqual([renamed]);
  });

  it("整份新快照覆盖在途请求，后续重连仍可确认删除", async () => {
    const { result, finish } = await refreshing([old]);
    act(() => result.current.setRooms([next]));
    await finish([old, other]);
    expect(result.current.rooms).toEqual([next]);
    installRooms([other]);
    await act(() => result.current.refreshRooms());
    expect(result.current.rooms).toEqual([other]);
  });

  it("两个重连请求先后发起，第二个先返回时第一个不再覆盖", async () => {
    const { result, finish } = await refreshing([old]);
    installRooms([next]);
    await act(() => result.current.refreshRooms());
    await finish([old]);
    expect(result.current.rooms).toEqual([next]);
  });
});

it("拉列表期间新建或删除子话题，迟到的响应不覆盖新目录，其他房间仍正常加载", async () => {
  const empty = room("general", 1);
  const full = {
    ...empty,
    sessions: [{ id: "one", title: "A", archived: false, firstSeq: 1, latestSeq: 1, unreadSeq: 1 }],
  };
  installRooms([empty]);
  const { result } = renderList({});
  await waitFor(() => expect(result.current.rooms).toEqual([empty]));
  for (const [old, next] of [
    [empty, full],
    [full, empty],
  ] as const) {
    let finish!: (rooms: RoomSummary[]) => void;
    installRooms(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = result.current.refreshRooms();
    act(() =>
      result.current.upsertRoom({
        type: "rooms.changed",
        room: next,
        ...(next === empty ? { deletedSessionId: "one" } : {}),
      }),
    );
    const other = room("other", 3);
    await act(async () => {
      finish([old, other]);
      await pending;
    });
    expect(result.current.rooms).toContainEqual(next);
    expect(result.current.rooms).toContainEqual(other);
  }
});

describe("跨 HTTP 和推送确认话题删除", () => {
  const empty = room("general", 0);
  const sessions = ["main", "a", "b"].map((id) => ({
    id,
    title: id,
    archived: false,
    firstSeq: 0,
    latestSeq: 0,
    unreadSeq: 0,
  }));
  const full = { ...empty, sessions };

  it("旧服务端只发目录，补查确认前保留所有话题，确认后只移除消失的那项", async () => {
    installRooms([full]);
    const { result } = renderList({});
    await waitFor(() => expect(result.current.rooms).toEqual([full]));
    let finish!: (rooms: RoomSummary[]) => void;
    installRooms(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    act(() => result.current.upsertRoom({ type: "rooms.changed", room: empty }));
    expect(result.current.rooms).toEqual([full]);
    const remaining = { ...empty, sessions: sessions.slice(0, 2) };
    await act(async () => finish([remaining]));
    expect(result.current.rooms).toEqual([remaining]);
  });

  it("删除 A 的通知早于 B 的创建通知，缺失的 B 在补查失败时仍然保留", async () => {
    installRooms([full]);
    const { result } = renderList({});
    await waitFor(() => expect(result.current.rooms).toEqual([full]));
    installRooms(new Response(null, { status: 503 }));
    await act(async () =>
      result.current.upsertRoom({
        type: "rooms.changed",
        room: empty,
        deletedSessionId: "a",
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.rooms[0]?.sessions?.map((s) => s.id)).toEqual(["main", "b"]);
    expect(setError).not.toHaveBeenCalled();
  });

  it("积压推送合并补查，旧查询晚于明确删除时不复活话题", async () => {
    installRooms([full]);
    const { result } = renderList({});
    await waitFor(() => expect(result.current.rooms).toEqual([full]));
    let finish!: (rooms: RoomSummary[]) => void;
    installRooms(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const old = { type: "room.activity", roomId: "general", latestSeq: 0, onlineCount: 1 } as const;
    for (let i = 0; i < 12; i++) act(() => result.current.upsertRoom(old));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.rooms[0]?.sessions).toEqual(sessions);
    let finishLast!: (rooms: RoomSummary[]) => void;
    installRooms(
      new Promise((resolve) => {
        finishLast = resolve;
      }),
    );
    await act(async () => finish([empty]));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.rooms[0]?.sessions).toEqual(sessions);
    const remaining = { ...empty, sessions: sessions.slice(0, 2) };
    act(() =>
      result.current.upsertRoom({ type: "rooms.changed", room: remaining, deletedSessionId: "b" }),
    );
    await act(async () => finishLast([full]));
    expect(result.current.rooms).toEqual([remaining]);
  });
});

describe("useRoomList 冻结顺序：数据没到齐时鼠标已经在列表里", () => {
  it("本机房间还没到、别人的房间先到了：不把别人的那一半记成冻结顺序；本机房间到了再冻，先后是合在一起按活跃排的", async () => {
    let arrive: (rooms: RoomSummary[]) => void = () => undefined;
    installRooms(new Promise<RoomSummary[]>((resolve) => (arrive = resolve)));
    const r1 = "remote:http://x:1#r1";
    const r2 = "remote:http://x:1#r2";
    const { result, rerender } = renderList({
      remote: [guest("r1", 40), guest("r2", 50)],
      remoteReady: true,
    });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1, r2]));
    act(() => result.current.freezeRoomList());
    // 没冻：别人的房间新来了消息照样按活跃重排
    rerender({ remote: [guest("r1", 40), guest("r2", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r2, r1]);

    // 本机房间到了（a、b 都比 r2 旧、比 r1 新）：这时鼠标还在列表里，按合在一起的先后冻住
    act(() => arrive([room("a", 3), room("b", 30)]));
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual([r2, "a", "b", r1]),
    );
    rerender({ remote: [guest("r1", 0), guest("r2", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r2, "a", "b", r1]);
    // 移开以后按活跃重排
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, r2, "a", "b"]);
  });

  it("整份还没到，先来了一条零星事件（room.activity 这类函数式更新）：不算到，仍然不冻", async () => {
    let arrive: (rooms: RoomSummary[]) => void = () => undefined;
    installRooms(new Promise<RoomSummary[]>((resolve) => (arrive = resolve)));
    const r1 = "remote:http://x:1#r1";
    const { result, rerender } = renderList({ remote: [guest("r1", 40)], remoteReady: true });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1]));
    act(() => result.current.freezeRoomList());
    // 页面一连上，自己的在线状态就换来一条 room.activity（函数式更新）：这时整份还没到
    act(() => result.current.setRooms((current) => [...current, room("c", 2)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["c", r1]);
    // 没冻：别人的房间新来了消息照样排到最前
    rerender({ remote: [guest("r1", 1)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "c"]);

    // 整份到了（把零星那条换掉）：这时鼠标还在列表里，按合在一起的先后冻住
    act(() => arrive([room("a", 3), room("b", 30)]));
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "a", "b"]));
    rerender({ remote: [guest("r1", 90)], remoteReady: true });
    expect(ids(result.current.sidebarRooms.others)).toEqual([r1, "a", "b"]);
  });

  it("本机房间先到、别人的服务器那份还没到：也不冻；那份到了再冻", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result, rerender } = renderList({ remote: [], remoteReady: false });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.freezeRoomList());
    // 没冻：b 来了新消息排到最前
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a"]);

    rerender({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]),
    );
    act(() => result.current.setRooms([room("a", 0), room("b", 30)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]);
  });

  it("数据到齐前鼠标就移开了：不冻，到齐以后也不会突然冻住", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result, rerender } = renderList({ remote: [], remoteReady: false });
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.freezeRoomList());
    act(() => result.current.thawRoomList(detached()));
    rerender({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "remote:http://x:1#r1", "b"]),
    );
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a", "remote:http://x:1#r1"]);
  });

  it("数据本来就齐（平时把鼠标移进列表）：马上冻，后来的排最后，移开再按活跃排", async () => {
    installRooms([room("a", 3), room("b", 30)]);
    const { result } = renderList({ remote: [guest("r1", 5)], remoteReady: true });
    await waitFor(() =>
      expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "remote:http://x:1#r1", "b"]),
    );
    act(() => result.current.freezeRoomList());
    // b 来了新消息、又新建了 c：冻结期间顺序不动，新来的排在最后
    act(() => result.current.setRooms([room("a", 3), room("b", 0), room("c", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual([
      "a",
      "remote:http://x:1#r1",
      "b",
      "c",
    ]);
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual([
      "b",
      "c",
      "a",
      "remote:http://x:1#r1",
    ]);
  });

  it("房间拉取失败、后来服务端推来了：推来的那一刻才算到，这时鼠标还在列表里就冻", async () => {
    installRooms(new Response("nope", { status: 500 }));
    const { result } = renderList({ remote: [], remoteReady: true });
    await waitFor(() => expect(setError).toHaveBeenCalled());
    act(() => result.current.freezeRoomList());
    act(() => result.current.setRooms([room("a", 3), room("b", 30)]));
    await waitFor(() => expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]));
    act(() => result.current.setRooms([room("a", 3), room("b", 0)]));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["a", "b"]);
    act(() => result.current.thawRoomList(detached()));
    expect(ids(result.current.sidebarRooms.others)).toEqual(["b", "a"]);
  });
});

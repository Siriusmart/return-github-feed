import { sessionReadKey } from "@superhive/protocol";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { MetaResponse, RoomSummary, RoomsResponse, ServerEvent } from "@superhive/protocol";
import {
  sortRoomsForSidebar,
  orderRooms,
  storedRoomOrderKey,
  useRoomReorder,
} from "./room-reorder";
import { serverError } from "./server-text";
import type { ReadStateApi } from "./read-state";
import { sortRooms } from "./rooms";
import { applyPinOrder, roomGroupOf, sidebarEntries } from "./room-groups";
import { mergeSidebarEntries } from "./sidebar-remote-rooms";
import type { RemoteGuestRoom } from "./remote-servers-model";
import { t } from "./i18n";

/** 没有别人的房间（浏览器里打开、或没加入过） */
const NO_REMOTE: readonly RemoteGuestRoom[] = [];

type RoomPush = Extract<ServerEvent, { type: "rooms.changed" | "room.activity" }>;
type RoomList = { rooms: RoomSummary[]; recheck: number };

// HTTP 创建可能先于整批推送到达。新建空话题不会推进 latestSeq，不能靠序号判断删除。
// 只有带删除 ID 的通知才直接移除目标，其他缺项先保留，等下一次完整查询确认。
function applyRoomPush(list: RoomList, event: RoomPush): RoomList {
  const changed = event.type === "rooms.changed";
  const id = changed ? event.room.id : event.roomId;
  const live = list.rooms.find((item) => item.id === id);
  if (!live) return changed ? { ...list, rooms: sortRooms([...list.rooms, event.room]) } : list;
  // 服务端重建同 ID 时递增创建时间。漏收删除通知也不能继承旧话题或被迟到的旧摘要替换。
  if (changed && live.createdAt > event.room.createdAt) return list;
  if (changed && live.createdAt !== event.room.createdAt)
    return {
      ...list,
      rooms: sortRooms(list.rooms.map((item) => (item === live ? event.room : item))),
    };
  const next = changed
    ? event.room
    : {
        ...live,
        latestSeq: event.latestSeq,
        sessions: event.sessions,
        ...(event.unreadSeq !== undefined ? { unreadSeq: event.unreadSeq } : {}),
        onlineCount: event.onlineCount,
        ...(event.lastActivityAt ? { lastActivityAt: event.lastActivityAt } : {}),
      };
  const deletedId = changed ? event.deletedSessionId : undefined;
  const present = new Set(next.sessions?.map((item) => item.id));
  const missing = live.sessions?.filter(
    (item) => item.id !== "main" && item.id !== deletedId && !present.has(item.id),
  );
  let updated = next;
  if (missing?.length) {
    const main = live.sessions?.find((item) => item.id === "main");
    const announced = next.sessions?.length ? next.sessions : main ? [main] : [];
    updated = { ...next, sessions: [...announced, ...missing] };
  }
  const rooms = list.rooms.map((item) => (item === live ? updated : item));
  return {
    rooms: changed ? sortRooms(rooms) : rooms,
    recheck: list.recheck + (missing?.length ? 1 : 0),
  };
}

/**
 * 房间列表：各房间摘要、已读位置、侧栏排序与置顶。
 * @param remote 别人的服务器上你进得去的房间：并进房间列表，和本机房间一起按最近活跃排（见 sidebar-remote-rooms.ts）
 * @param remoteReady 别人的服务器那份到了没有；没到时鼠标停进列表也不冻结顺序，两份都到了再冻（见 freezeRoomList）
 */
export function useRoomList({
  base,
  authToken,
  meta,
  isOwner,
  username,
  latestSeqRef,
  readState,
  sessionRemoved,
  setError,
  remote = NO_REMOTE,
  remoteReady = true,
}: {
  base: string;
  authToken: string | undefined;
  meta: MetaResponse | undefined;
  isOwner: boolean;
  username: string;
  latestSeqRef: RefObject<number>;
  readState: ReadStateApi;
  sessionRemoved?: (id: string) => boolean;
  setError: Dispatch<SetStateAction<string | undefined>>;
  remote?: readonly RemoteGuestRoom[] | undefined;
  remoteReady?: boolean | undefined;
}) {
  const [{ rooms, recheck }, setList] = useState<RoomList>({ rooms: [], recheck: 0 });
  const setRooms = useCallback<Dispatch<SetStateAction<RoomSummary[]>>>((value) => {
    setList((list) => {
      const next = typeof value === "function" ? value(list.rooms) : value;
      return next === list.rooms ? list : { ...list, rooms: next };
    });
  }, []);
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  // 只跟踪最新一次列表请求期间明确新增、修改或删除的房间，包含首次加载前的删除。
  const refreshing = useRef<Set<string>>(undefined);
  /** 本机房间到过一次（拉取回来、或重连后服务端推来整份；有没有房间都算，空列表也是到了） */
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  /**
   * 只有整份（值）才算到了；连接里的增量通知、写请求的局部更新不能代替首次拉取。
   */
  const setRoomsFromServer = useCallback<Dispatch<SetStateAction<RoomSummary[]>>>((value) => {
    setRooms(value);
    if (typeof value !== "function") {
      refreshing.current = undefined;
      setRoomsLoaded(true);
    }
  }, []);
  const { readSeqs, advance: advanceReadSeqs, sync: syncReadState } = readState;
  const [showArchivedRooms, setShowArchivedRooms] = useState(false);
  // 房间顺序：置顶的在最前（顺序存在服务端，跟着房主走），其余按最近活跃倒序。
  // 鼠标停在列表上或焦点在列表里时，不置顶区暂停重排，免得正要点的房间被新消息顶走
  // 冻结的是不单独置顶的房间一个个的先后（含整组置顶的组里那些），组的位置跟着组里最前的房间走，所以组也一起不动；
  // 并进来的别人的房间（见 sidebar-remote-rooms.ts）也记在里面，鼠标停着时一样不被新消息顶走。
  // 打开、刷新时鼠标可能已经停在列表上，而本机房间和别人的服务器还没到齐：这时不能把已有的那一半记成冻结顺序
  // （后到的会整批排到最后，移开才恢复），先记下「要冻」，两份都到了再冻；鼠标在到齐前移开就不冻了
  const [roomListFrozen, setRoomListFrozen] = useState<string[]>();
  const [freezeWanted, setFreezeWanted] = useState(false);
  const ready = roomsLoaded && remoteReady;
  const orderedRooms = useMemo(() => {
    const sorted = sortRoomsForSidebar(
      rooms
        .filter((room) => showArchivedRooms || !room.archivedAt)
        // 访客看不到房主的置顶
        .map((room) => {
          if (isOwner || (room.pinned === undefined && room.groupPinned === undefined)) return room;
          const { pinned: _pinned, groupPinned: _groupPinned, ...rest } = room;
          void _pinned;
          void _groupPinned;
          return rest;
        }),
    );
    return roomListFrozen
      ? { pinned: sorted.pinned, others: orderRooms(sorted.others, roomListFrozen) }
      : sorted;
  }, [isOwner, roomListFrozen, rooms, showArchivedRooms]);
  /** 侧栏的一项项：房间，或绑了飞书群的房间合成的一组（见 sidebarEntries），再加上别人的服务器上你进得去的房间 */
  const sidebarRooms = useMemo(
    () => mergeSidebarEntries(sidebarEntries(orderedRooms), remote, roomListFrozen),
    [orderedRooms, remote, roomListFrozen],
  );
  /** 置顶区里的先后：房间 ID 和整组置顶的组（group:feishu）排在一起，拖动、上移下移都按它 */
  const pinnedIds = useMemo(
    () => sidebarRooms.pinned.map((entry) => entry.id),
    [sidebarRooms.pinned],
  );
  const frozenIds = useCallback(
    () => [
      // 合在一起以后的一项项（本机房间、飞书组、别人的房间）
      ...sidebarRooms.others.map((entry) => entry.id),
      // 飞书组里的房间也要定住先后：上面记的是整组，这里再按房间 ID 记一遍（orderRooms 认房间 ID）
      ...orderedRooms.others.filter((room) => roomGroupOf(room)).map((room) => room.id),
    ],
    [orderedRooms.others, sidebarRooms.others],
  );
  const freezeRoomList = () => {
    if (!ready) {
      setFreezeWanted(true);
      return;
    }
    setRoomListFrozen((current) => current ?? frozenIds());
  };
  // 数据到齐时鼠标还在列表里（移开时 thawRoomList 会把「要冻」清掉）：这时再冻
  useEffect(() => {
    if (!freezeWanted || !ready) return;
    setRoomListFrozen((current) => current ?? frozenIds());
    setFreezeWanted(false);
  }, [freezeWanted, frozenIds, ready]);
  const thawRoomList = (element: HTMLElement) => {
    if (element.matches(":hover") || element.contains(document.activeElement)) return;
    setRoomListFrozen(undefined);
    setFreezeWanted(false);
  };
  const refreshRoomsRef = useRef<() => Promise<unknown>>(undefined);
  /**
   * 整份写回置顶列表（房间 ID 和整组置顶的组排在一起）：先在本地改好，服务端确认后会广播新的房间摘要。
   * 组的位置记在组里每个房间的 groupPinned 上，和服务端推来的一样
   */
  const savePinnedRooms = useCallback(
    (next: string[]) => {
      setRooms((current) => applyPinOrder(current, next));
      void fetch(`${base}/api/room-pins`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ roomIds: next }),
      })
        .then(async (response) => {
          if (!response.ok) {
            const failure: unknown = await response.json().catch(() => ({}));
            throw new Error(
              serverError(failure) ?? t("置顶没保存上（{0}）", { 0: response.status }),
            );
          }
        })
        .catch((reason: unknown) => {
          setError(reason instanceof Error ? reason.message : String(reason));
          // 没存上就以服务端为准重新拉一遍
          void refreshRoomsRef.current?.().catch(() => undefined);
        });
    },
    [authToken, base],
  );
  // 拖动和 Alt+↑/↓ 只在置顶区里排序
  const roomReorder = useRoomReorder(pinnedIds, savePinnedRooms);
  useEffect(() => {
    try {
      localStorage.removeItem(storedRoomOrderKey);
    } catch {
      // 清不掉也无妨：已经不再读取
    }
  }, []);
  const activeRoomCount = useMemo(() => rooms.filter((room) => !room.archivedAt).length, [rooms]);

  /**
   * 正看着的房间读到最新：页面在后台时不算（不然开着没看的那台设备会把别的设备上的未读也清掉），
   * 回到前台时再补记
   */
  const markRoomRead = useCallback(
    (roomId: string, seq = latestSeqRef.current) => {
      if (seq <= 0 || document.visibilityState !== "visible") return;
      advanceReadSeqs({ [roomId]: seq });
    },
    [advanceReadSeqs],
  );

  function upsertRoom(event: RoomPush) {
    if (event.type === "rooms.changed") refreshing.current?.add(event.room.id);
    // 反过来，删除响应也可能先于较早的推送到达，不能复活已确认删除的 UUID。
    const source = event.type === "rooms.changed" ? event.room : event;
    if (sessionRemoved && source.sessions?.some((item) => sessionRemoved(item.id))) {
      const kept = source.sessions.filter((item) => !sessionRemoved(item.id));
      const sessions = kept.length > 1 ? kept : undefined;
      event =
        event.type === "rooms.changed"
          ? { ...event, room: { ...event.room, sessions } }
          : { ...event, sessions };
    }
    setList((list) => applyRoomPush(list, event));
  }

  // 写请求的响应可能比 rooms.changed 晚。它只确认本次写的字段，不是新的会话目录。
  // 这里用发起请求时的 rooms 比对，推送已经改过的字段也不回退。
  function applyRoomWrite(
    room: RoomSummary,
    method: "POST" | "PATCH",
    fields: Record<string, unknown>,
  ) {
    const before = rooms.find((item) => item.id === room.id);
    if (method === "PATCH" && room.createdAt !== before?.createdAt) return;
    refreshing.current?.add(room.id);
    setRooms((current) => {
      const live = current.find((item) => item.id === room.id);
      if (method === "POST") return live ? current : sortRooms([...current, room]);
      if (!live || !before || live.createdAt !== before.createdAt) return current;
      const updated = { ...live };
      if ("name" in fields && live.name === before.name) updated.name = room.name;
      if ("workspace" in fields && live.workspace === before.workspace) {
        updated.workspace = room.workspace;
        updated.branch = room.branch;
      }
      if (
        ("leadAgent" in fields || "leadMode" in fields) &&
        live.leadAgent === before.leadAgent &&
        live.leadMode === before.leadMode
      ) {
        updated.leadAgent = room.leadAgent;
        updated.leadMode = room.leadMode;
      }
      if ("archived" in fields && live.archivedAt === before.archivedAt)
        updated.archivedAt = room.archivedAt;
      return current.map((item) => (item === live ? updated : item));
    });
  }

  /** 房间被彻底删除：从列表里拿掉（置顶的位置由服务端随后推来的摘要更新） */
  const removeRoom = useCallback((roomId: string, expectedCreatedAt?: string) => {
    refreshing.current?.add(roomId);
    setRooms((current) =>
      current.filter(
        (room) => room.id !== roomId || (expectedCreatedAt && room.createdAt !== expectedCreatedAt),
      ),
    );
  }, []);

  const refreshRooms = useCallback(async () => {
    if (!meta || !authToken) return;
    const changed = new Set<string>();
    refreshing.current = changed;
    const before = roomsRef.current;
    let payload: RoomsResponse;
    try {
      const response = await fetch(`${base}/api/rooms?includeArchived=true`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("房间列表拉取失败 ({0})", { 0: response.status }));
      payload = (await response.json()) as RoomsResponse;
    } catch (error) {
      if (refreshing.current !== changed) return;
      refreshing.current = undefined;
      throw error;
    }
    if (refreshing.current !== changed) return;
    refreshing.current = undefined;
    setRooms((current) => {
      if (before === current && !changed.size) return sortRooms(payload.rooms);
      // 旧列表可能缺少新房间，也可能带回已删房间。按 ID 合并，只用它刷新未变的项。
      const initial = new Map(before.map((item) => [item.id, item]));
      const merged = new Map(payload.rooms.map((item) => [item.id, item]));
      const present = new Set<string>();
      for (const live of current) {
        present.add(live.id);
        const previous = initial.get(live.id);
        const room = merged.get(live.id);
        if (
          (changed.has(live.id) && (!room || live.createdAt >= room.createdAt)) ||
          (room?.createdAt === live.createdAt &&
            (live.sessions !== previous?.sessions || (!previous && room.sessions)))
        )
          merged.set(live.id, live);
      }
      for (const id of merged.keys())
        if (!present.has(id) && (initial.has(id) || changed.has(id))) merged.delete(id);
      return sortRooms([...merged.values()]);
    });
    setRoomsLoaded(true);
    // 已读位置和 Server 对齐（打开页面、重连时）；对不上只影响未读标记，不报错
    void syncReadState(
      payload.rooms.flatMap((room) =>
        room.sessions?.length
          ? room.sessions.map((item) => sessionReadKey(room.id, item.id))
          : [room.id],
      ),
    ).catch(() => undefined);
  }, [authToken, base, meta, syncReadState]);
  refreshRoomsRef.current = refreshRooms;

  // 积压通知分批到达时合并补查。一次最多一个在途请求，之后只为最后一批再查一次。
  // 补查失败保留原选择和草稿，后续通知或重连仍会同步目录。
  const checking = useRef<Promise<unknown>>(undefined);
  useEffect(() => {
    if (!recheck) return;
    let superseded = false;
    const check = () => {
      if (!superseded) checking.current = refreshRoomsRef.current?.().catch(() => undefined);
    };
    if (checking.current) void checking.current.then(check);
    else check();
    return () => {
      superseded = true;
    };
  }, [recheck]);

  useEffect(() => {
    if (!meta || !username) return;
    void refreshRooms().catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message : String(reason)),
    );
  }, [meta, refreshRooms, username]);

  /** 「标为已读」：房间菜单是一个，分组菜单是组里所有房间 */
  function markRoomReadNow(...targets: RoomSummary[]) {
    advanceReadSeqs(
      Object.fromEntries(
        targets.flatMap((room) =>
          room.sessions?.length
            ? room.sessions.map((item) => [sessionReadKey(room.id, item.id), item.latestSeq])
            : [[room.id, room.latestSeq]],
        ),
      ),
    );
  }

  return {
    rooms,
    setRooms: setRoomsFromServer,
    readSeqs,
    showArchivedRooms,
    setShowArchivedRooms,
    sidebarRooms,
    pinnedIds,
    freezeRoomList,
    thawRoomList,
    savePinnedRooms,
    roomReorder,
    activeRoomCount,
    markRoomRead,
    upsertRoom,
    applyRoomWrite,
    removeRoom,
    refreshRooms,
    markRoomReadNow,
  };
}

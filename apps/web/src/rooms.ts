import type { RoomSummary } from "@superhive/protocol";
import { storedRoomKey } from "./app-storage";
import { t } from "./i18n";

/** 房间 ID 还在，用户打开设置时的那个房间却可能已经不存在了。 */
export function isRoomChanged(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ROOM_CHANGED";
}

export function roomChangedError() {
  return Object.assign(new Error(t("原房间已删除或重建，请重新打开当前房间的设置。")), {
    code: "ROOM_CHANGED",
  });
}

export const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const sessionHashIdPattern =
  /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** 地址 hash 里的房间与可选会话定位：`#roomId`、`#roomId?session=<id>`、`#roomId?sessions=all|new` */
export type RoomHashRoute = {
  roomId: string;
  sessionId?: string;
  sessionAction?: "all" | "create";
};

export function roomRouteFromHash(hash = window.location.hash): RoomHashRoute | undefined {
  const value = hash.replace(/^#/, "");
  const [roomPart = "", query] = value.split("?", 2);
  if (!roomIdPattern.test(roomPart)) return undefined;
  if (query === undefined) return { roomId: roomPart };
  const params = new URLSearchParams(query);
  const rawSession = params.get("session");
  const sessionId =
    rawSession && sessionHashIdPattern.test(rawSession)
      ? rawSession === "main"
        ? "main"
        : rawSession.toLowerCase()
      : undefined;
  const rawAction = params.get("sessions");
  const sessionAction = rawAction === "all" ? "all" : rawAction === "new" ? "create" : undefined;
  return {
    roomId: roomPart,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionAction ? { sessionAction } : {}),
  };
}

export function roomIdFromHash(): string | undefined {
  return roomRouteFromHash()?.roomId;
}

/**
 * 地址里的别人的房间：`#@编号/房间ID`。编号是对方地址的 SHA-256 前 12 位（见 protocol 的 REMOTE_KEY_PATTERN）。
 * 本机界面关着（native-remote-view.ts 的 NATIVE_REMOTE_VIEW，第 2 步之前）时网页照点侧栏那一行的方式开对方页面，打开以后用本机界面打开。
 * messageId：打开后跳到这一条（提醒、飞书卡片点进来的）；
 * messageSeq 有的话，不在最近记录里的旧消息也找得到
 */
export type RemoteRoute = { key: string; roomId: string; messageId?: string; messageSeq?: number };

const remoteRoutePattern = /^@([0-9a-f]{12})\/([A-Za-z0-9_-]{1,64})(?:\?message=([^&]*))?$/;
const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 地址里的别人的房间（`#@编号/房间ID`）；不是这种写法就没有。和本机房间的 `#房间ID` 分开认：
 * roomIdFromHash 不认它，它也不认本机的。要跳到的那一条写在 `#@编号/房间?message=ID`，
 * 或者地址的查询串 `?message=ID`（飞书卡片的「打开」按钮是 `/?login=…&message=ID#@编号/房间`）
 */
export function remoteRouteFromHash(
  hash = window.location.hash,
  search = window.location.search,
): RemoteRoute | undefined {
  const match = remoteRoutePattern.exec(hash.replace(/^#/, ""));
  if (!match) return undefined;
  const messageId = match[3] ?? new URLSearchParams(search).get("message") ?? undefined;
  return {
    key: match[1]!,
    roomId: match[2]!,
    ...(messageId && messageIdPattern.test(messageId) ? { messageId } : {}),
  };
}

/** 地址里只写房间，不写要跳的那条：刷新后停在这个房间，不再跳一次 */
export function remoteRouteHash(route: RemoteRoute): string {
  return `#@${route.key}/${route.roomId}`;
}

export function initialRoomId(): string {
  const value = roomIdFromHash() ?? localStorage.getItem(storedRoomKey);
  return value && roomIdPattern.test(value) ? value : "general";
}

export function sortRooms(rooms: RoomSummary[]): RoomSummary[] {
  return [...rooms].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

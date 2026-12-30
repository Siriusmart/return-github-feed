import { sessionReadKey } from "@superhive/protocol";
/**
 * 页面把自己知道的房间汇报给桌面端主进程：别人服务器窗口里的页面 → 本机侧栏「别人的服务器」那一组。
 *
 * 那个窗口里没有 preload（别人的页面拿不到本机能力），页面和主进程之间没有 IPC，所以走控制台：
 * console.debug 一行 `[superhive-rooms] {...}`，主进程只认自己开的远程窗口主框架打出的这种行
 * （见 apps/desktop/src/remote-rooms.ts）。在浏览器里打开时没有人听，这一行也只在 DevTools 的
 * verbose 级别里才看得到。汇报的只有显示要用的几项：房间名、有没有未读、有没有人 @ 我、等你处理的条数
 * （按这个页面登录的身份算，和它自己侧栏房间行上的数一样）、当前开着的房间、最近一条消息的时间
 * （对方本机侧栏把自己的房间和这些排在一起）；没有消息内容。
 */
import { useEffect, useMemo, useRef } from "react";
import { roomHasUnread } from "./read-state";
import { roomActivity } from "./room-reorder";
import type { SessionStatusKind } from "./room-sessions";

/** 和 apps/desktop/src/remote-rooms.ts 的 ROOMS_PREFIX 一致 */
export const ROOMS_PREFIX = "[superhive-rooms]";
/** 主进程那边最多收 60 个房间 */
const ROOMS_MAX = 60;
/** 每个房间最多上报多少个子会话（优先主对话、当前会话与最近活跃会话） */
const ROOM_SESSIONS_MAX = 12;
/** 兼容旧版桌面端的单行上限（16_384），超出时自动收紧 sessions 数量，保证整份房间列表不丢 */
const LEGACY_REPORT_MAX_CHARS = 16_000;

export type RoomsReportSession = {
  id: string;
  title?: string;
  archived?: boolean;
  firstSeq: number;
  latestSeq: number;
  unread?: boolean;
  current?: boolean;
  status?: SessionStatusKind;
};

export type RoomsReportRoom = {
  id: string;
  name: string;
  unread: boolean;
  mention: boolean;
  attention: number;
  running: number;
  current: boolean;
  /** 最近活跃的时间（见 buildRoomsReport）；算不出来就不带 */
  lastActivityAt?: string;
  /** 开启了子会话的房间带上精简会话摘要（主对话 + 子会话） */
  sessions?: RoomsReportSession[];
};

export type RoomsReport = { name?: string; rooms: RoomsReportRoom[] };

export type RoomsReportInput = {
  /** 这个 Hive 的名字（/api/meta 的 name） */
  name: string | undefined;
  rooms: readonly {
    id: string;
    name: string;
    archivedAt?: string;
    latestSeq: number;
    unreadSeq?: number;
    sessions?: import("@superhive/protocol").RoomSession[];
    /** 最近一条消息的时间；没有消息的房间用创建时间（和本机侧栏排序同一个口径，见 roomActivity） */
    lastActivityAt?: string;
    createdAt?: string;
  }[];
  currentRoomId: string;
  /** 当前房间的当前子会话 ID；主对话时省略或 "main" */
  currentSessionId?: string | undefined;
  readSeqs: Readonly<Record<string, number>>;
  /** @ 我的消息（已经拉到的那份） */
  mentionMessages: readonly { roomId: string; seq: number; sessionId?: string | undefined }[];
  /** 每个房间进行中的任务数（转圈），和侧栏房间行同一个口径 */
  taskCounts: ReadonlyMap<string, { running: number }>;
  /**
   * 每个房间等你处理的条数，和侧栏房间行、「需要你处理」同一个口径（useAttention 的 byRoom）：
   * 房主是整个房间的，访客、成员只算和自己有关的，本机选了 Agent 时只算那个 Agent 的
   */
  attentionCounts: ReadonlyMap<string, { count: number }>;
  /** 每个会话的运行/待处理状态（sessionStatuses 的结果），按 sessionReadKey 索引 */
  sessionStatus?: ReadonlyMap<string, { kind: SessionStatusKind }> | undefined;
};

function selectRoomSessions(
  roomId: string,
  sessions: readonly import("@superhive/protocol").RoomSession[],
  isCurrentRoom: boolean,
  activeSessionId: string,
  readSeqs: Readonly<Record<string, number>>,
  sessionStatus: ReadonlyMap<string, { kind: SessionStatusKind }> | undefined,
  limit: number,
): RoomsReportSession[] {
  const ordered = [...sessions].sort(
    (a, b) =>
      Number(b.id === "main") - Number(a.id === "main") ||
      Number(isCurrentRoom && b.id === activeSessionId) -
        Number(isCurrentRoom && a.id === activeSessionId) ||
      Number(a.archived) - Number(b.archived) ||
      b.latestSeq - a.latestSeq,
  );
  return ordered.slice(0, limit).map((item) => {
    const key = sessionReadKey(roomId, item.id);
    const current = isCurrentRoom && item.id === activeSessionId;
    const unread = item.unreadSeq > (readSeqs[key] ?? 0);
    const status = sessionStatus?.get(key)?.kind;
    return {
      id: item.id,
      ...(item.id !== "main" && item.title ? { title: item.title } : {}),
      ...(item.archived ? { archived: true } : {}),
      firstSeq: item.firstSeq,
      latestSeq: item.latestSeq,
      ...(unread ? { unread: true } : {}),
      ...(current ? { current: true } : {}),
      ...(status ? { status } : {}),
    };
  });
}

function withoutSessions(room: RoomsReportRoom): RoomsReportRoom {
  if (!room.sessions) return room;
  const copy: RoomsReportRoom = { ...room };
  delete copy.sessions;
  return copy;
}

function fitReportBudget(report: RoomsReport): RoomsReport {
  if (roomsMessage({ kind: "rooms", ...report }).length <= LEGACY_REPORT_MAX_CHARS) return report;
  const trimmed: RoomsReport = {
    ...report,
    rooms: report.rooms.map((room) =>
      room.sessions && room.sessions.length > 4
        ? { ...room, sessions: room.sessions.slice(0, 4) }
        : room,
    ),
  };
  if (roomsMessage({ kind: "rooms", ...trimmed }).length <= LEGACY_REPORT_MAX_CHARS) return trimmed;
  const currentOnly: RoomsReport = {
    ...trimmed,
    rooms: trimmed.rooms.map((room) => (room.current ? room : withoutSessions(room))),
  };
  if (roomsMessage({ kind: "rooms", ...currentOnly }).length <= LEGACY_REPORT_MAX_CHARS)
    return currentOnly;
  return {
    ...currentOnly,
    rooms: currentOnly.rooms.map((room) => withoutSessions(room)),
  };
}

/** 一份汇报：口径和本机侧栏的房间行一样（见 App 的 roomStatusOf）——当前房间不标未读，已归档的不列 */
export function buildRoomsReport(input: RoomsReportInput): RoomsReport {
  const mentioned = new Set(
    input.mentionMessages
      .filter(
        (message) =>
          message.seq > (input.readSeqs[sessionReadKey(message.roomId, message.sessionId)] ?? 0),
      )
      .map((message) => message.roomId),
  );
  const activeSessionId = input.currentSessionId || "main";
  const rooms: RoomsReportRoom[] = [];
  for (const room of input.rooms) {
    if (room.archivedAt) continue;
    const activity = roomActivity({
      lastActivityAt: room.lastActivityAt,
      createdAt: room.createdAt ?? "",
    });
    const isCurrentRoom = room.id === input.currentRoomId;
    const sessions = room.sessions?.length
      ? selectRoomSessions(
          room.id,
          room.sessions,
          isCurrentRoom,
          activeSessionId,
          input.readSeqs,
          input.sessionStatus,
          ROOM_SESSIONS_MAX,
        )
      : undefined;
    rooms.push({
      id: room.id,
      name: room.name,
      unread: (!isCurrentRoom || !!room.sessions?.length) && roomHasUnread(room, input.readSeqs),
      mention: mentioned.has(room.id),
      attention: input.attentionCounts.get(room.id)?.count ?? 0,
      running: input.taskCounts.get(room.id)?.running ?? 0,
      current: isCurrentRoom,
      // 和本机侧栏房间行同一个口径：最近一条消息的时间，没有消息的是创建时间
      ...(activity > 0 ? { lastActivityAt: new Date(activity).toISOString() } : {}),
      ...(sessions?.length ? { sessions } : {}),
    });
    if (rooms.length >= ROOMS_MAX) break;
  }
  const name = input.name?.trim();
  return fitReportBudget({ ...(name ? { name } : {}), rooms });
}

/** 打到控制台的那一行 */
export function roomsMessage(
  payload:
    | ({ kind: "rooms" } & RoomsReport)
    | { kind: "open"; roomId: string }
    | { kind: "notify"; roomId: string }
    | { kind: "sidebar" }
    | ({ kind: "agent" } & BringAgentAnnouncement)
    | ({ kind: "toast" } & ToastAnnouncement)
    | { kind: "toast-close"; roomId: string; tag: string },
): string {
  return `${ROOMS_PREFIX} ${JSON.stringify(payload)}`;
}

/**
 * 点了系统通知要打开某个房间：页面自己切过去之外，再告诉桌面端打开这个房间、把窗口提到前面
 * （页面里的 window.focus() 抢不到别的窗口的焦点）。桌面端只在本应用刚被激活、或这个房间刚弹过通知时才抢焦点，
 * 所以弹通知时先报备一声（announceNotification）。浏览器里没有人听。
 */
export function announceOpenRoom(roomId: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) return;
  console.debug(roomsMessage({ kind: "open", roomId }));
}

/** 页面真的弹出了某个房间的系统通知：告诉桌面端一声，之后点通知打开这个房间时它才肯把窗口提到前面 */
export function announceNotification(roomId: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) return;
  console.debug(roomsMessage({ kind: "notify", roomId }));
}

/** 和 apps/desktop/src/remote-toast.ts 的 REMOTE_UA_TOKEN 一致：桌面端给别人服务器的页面加在 User-Agent 末尾 */
const REMOTE_UA_TOKEN = /\bSuperHiveRemote\/\d+/;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TOAST_TAG = /^[A-Za-z0-9:._-]{1,128}$/;

/**
 * 这一页开在 SuperHive 客户端「别人的服务器」里（单独的窗口，或嵌在主窗口右边），客户端替它弹系统通知：
 * 对方多半是局域网 IP 加 http 打开的，页面自己的 Notification 权限一直是 denied。
 * 有 preload 的是客户端自己的本机页面，自己弹，不算；老版本客户端不加这一段，也不算
 */
export function desktopToastAvailable(
  userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent,
): boolean {
  if (typeof window !== "undefined" && (window as { superhiveDesktop?: unknown }).superhiveDesktop)
    return false;
  return REMOTE_UA_TOKEN.test(userAgent);
}

/** 请客户端弹的一条：标题前客户端会加服务器名；同一个房间、同一个 tag 只留一条 */
export type ToastAnnouncement = {
  roomId: string;
  title: string;
  body: string;
  tag: string;
  /** 停下来等人的（等你回答、要放行）：系统允许的话一直留在屏幕上 */
  waiting: boolean;
  /** @ 我的那一条：点了通知客户端打开房间以后让这一页跳过去（见 desktop-jump.ts）；老版本客户端不认，只打开房间 */
  messageId?: string;
  messageSeq?: number;
};

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 请客户端替这一页弹一条系统通知（见 desktopToastAvailable）。人正看着那个房间时客户端不弹；点了通知客户端自己打开这个房间，
 * 带着 messageId 的再让这一页跳到那一条。房间、tag 不像样时不发，返回 false；消息 ID 不像样只是不带
 */
export function announceToast(toast: ToastAnnouncement): boolean {
  if (!ROOM_ID.test(toast.roomId) || !TOAST_TAG.test(toast.tag)) return false;
  console.debug(
    roomsMessage({
      kind: "toast",
      roomId: toast.roomId,
      // 客户端那边还会再截一次（标题 120、正文 240 个字），这里先截掉明显过长的
      title: Array.from(toast.title).slice(0, 200).join(""),
      body: Array.from(toast.body).slice(0, 400).join(""),
      tag: toast.tag,
      waiting: toast.waiting,
      ...(toast.messageId && MESSAGE_ID.test(toast.messageId)
        ? {
            messageId: toast.messageId,
            ...(Number.isSafeInteger(toast.messageSeq) && toast.messageSeq! > 0
              ? { messageSeq: toast.messageSeq }
              : {}),
          }
        : {}),
    }),
  );
  return true;
}

/** 请客户端收掉替这一页弹的那条（答完了、放行了、看过了） */
export function announceToastClose(roomId: string, tag: string): void {
  if (!ROOM_ID.test(roomId) || !TOAST_TAG.test(tag)) return;
  console.debug(roomsMessage({ kind: "toast-close", roomId, tag }));
}

/** 嵌在别人的桌面端主窗口里时，顶栏的「收起左侧栏」切的是主窗口的左侧栏：告诉桌面端一声（见 embed-mode.ts） */
export function announceSidebarToggle(): void {
  console.debug(roomsMessage({ kind: "sidebar" }));
}

/** 「带入我的 Agent」时告诉桌面端的：带进哪个房间，再加几样只给它显示用的（不带令牌） */
export type BringAgentAnnouncement = {
  roomId: string;
  roomName?: string;
  username?: string;
  /** 你在这里的期限：null 是永久有效 */
  expiresAt?: string | null;
};

/**
 * 嵌在别人的桌面端主窗口里、桌面端说它接着（embed-mode.ts 的 bringAgent）：点了「带入我的 Agent」，
 * 由桌面端弹一个面板选本机 Agent 带进来，这一页不弹自己的对话框。访客令牌不往外给，桌面端自己去读
 */
export function announceBringAgent(input: BringAgentAnnouncement): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.roomId)) return;
  console.debug(
    roomsMessage({
      kind: "agent",
      roomId: input.roomId,
      ...(input.roomName ? { roomName: input.roomName } : {}),
      ...(input.username ? { username: input.username } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    }),
  );
}

/** 汇报节奏：连续变化（未读、@ 我接连到了）合成一次，不一条消息打一行 */
const REPORT_EVERY_MS = 300;

/** 房间、未读、等你处理有变化时打一行汇报；房间还没拉到时不打（刷新后主进程留着上次的） */
export function useDesktopRoomsReport(input: RoomsReportInput): void {
  const {
    rooms,
    currentRoomId,
    currentSessionId,
    readSeqs,
    mentionMessages,
    taskCounts,
    attentionCounts,
    sessionStatus,
    name,
  } = input;
  const json = useMemo(
    () => JSON.stringify(buildRoomsReport(input)),
    [
      rooms,
      currentRoomId,
      currentSessionId,
      readSeqs,
      mentionMessages,
      taskCounts,
      attentionCounts,
      sessionStatus,
      name,
    ],
  );
  /** 拉到过房间以后，列表真空了（被移出房间）也要汇报空列表 */
  const everLoaded = useRef(false);
  useEffect(() => {
    const report = JSON.parse(json) as RoomsReport;
    // 房间列表还没到（刚打开、刷新中）：先不打，免得把主进程记着的上次的房间清掉
    if (report.rooms.length === 0 && !everLoaded.current) return;
    everLoaded.current = true;
    const timer = window.setTimeout(
      () => console.debug(roomsMessage({ kind: "rooms", ...report })),
      REPORT_EVERY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [json]);
}

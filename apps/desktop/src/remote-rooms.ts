/**
 * 别人的服务器窗口里的页面 → 主进程：房间列表的汇报、点系统通知后「打开这个房间」的请求，和
 * 「我刚弹了这个房间的通知」的报备。
 *
 * 对方窗口不给 preload（见 remote-servers.ts 开头），页面和主进程之间没有 IPC；主进程能从对方页面拿到的
 * 只有它打到控制台的日志（webContents 的 console-message）。所以约定：页面用 console.debug 打一行
 *   `[superhive-rooms] {"kind":"rooms", …}`、`[superhive-rooms] {"kind":"open","roomId":"kx001"}`
 *   、`[superhive-rooms] {"kind":"notify","roomId":"kx001"}`，嵌在主窗口里时还有 `{"kind":"sidebar"}`
 *   和 `{"kind":"agent","roomId":"kx001",…}`（点了「带入我的 Agent」，见 BringAgentAsk）；
 *   页面自己弹不了系统通知时还有 `{"kind":"toast",…}` 和 `{"kind":"toast-close",…}`（主进程替它弹、收，见 remote-toast.ts）
 * 主进程这边只认：自己开的远程窗口（按 origin 登记）的主框架、debug 级别、带前缀、总长不超限、
 * 每个字段都过校验的数据；其余一律丢掉。房间汇报和通知报备是对方说什么是什么，但最多让自己那一组
 * 显示不对。「打开这个房间」会让主进程切那个窗口的房间；页面在通知的 onclick 里自己调的 window.focus()
 * 在 Chromium 里抢不到别的窗口的焦点，所以要不要把窗口提到前面也由主进程决定（见 RemoteOpenGate）：
 * 每个服务器 5 秒内只受理一次打开请求、30 秒内最多抢一次焦点，而且抢的那次要么是本应用 3 秒内刚被人激活
 * （点了 Dock、点了系统通知把应用叫到前面），要么是这个房间有一条还没用过的通知报备，用掉就作废。
 * 对方页面伪造报备、循环请求，最多让自己窗口的房间来回切、半分钟里抢到一次焦点。房间名只当纯文本显示。
 */
import { cleanRoomName } from "./remote-join-core.js";
import type { RemoteServer } from "./remote-servers.js";
import {
  parseToast,
  parseToastClose,
  type RemoteToast,
  type RemoteToastClose,
} from "./remote-toast.js";

export const ROOMS_PREFIX = "[superhive-rooms]";
/** 一条汇报最多多长（字符）：页面刷出一大段也不去解析 */
export const ROOMS_MAX_CHARS = 65_536;
/** 一个服务器最多列多少个房间；再多的丢掉 */
export const ROOMS_MAX = 60;
/** 一个房间最多列多少个子会话；再多的丢掉 */
export const ROOMS_SESSIONS_MAX = 20;
/** 两次汇报之间的最小间隔：页面连着推几份时，后面几份合成一份最后再记 */
export const ROOMS_REPORT_MIN_GAP_MS = 300;
/** 「打开这个房间」的请求每个服务器两次受理之间至少隔多久（不管抢没抢焦点） */
export const ROOMS_OPEN_MIN_GAP_MS = 5_000;
/** 每个服务器两次把窗口提到前面之间至少隔多久：页面怎么刷，上限都是这个 */
export const ROOMS_FOCUS_MIN_GAP_MS = 30_000;
/** 本应用被人激活（点了 Dock、点了系统通知把应用叫到前面）后多久以内，打开房间的请求可以抢一次焦点 */
export const ROOMS_ACTIVATE_WINDOW_MS = 3_000;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** 房间里的名字：和对方服务器的规则一致（字母、数字、_ . -，最多 32 个字） */
const USERNAME = /^[\p{L}\p{N}_.-]{1,32}$/u;
const COUNT_MAX = 999;

/** 子会话允许上报的状态枚举（只认固定词，不透传对方任意文本） */
export const REMOTE_SESSION_STATUSES = [
  "question",
  "approval",
  "decide",
  "running",
  "cancelling",
  "queued",
  "busy",
  "failed",
  "unknown",
] as const;
export type RemoteSessionStatus = (typeof REMOTE_SESSION_STATUSES)[number];
const SESSION_STATUS_SET: ReadonlySet<string> = new Set(REMOTE_SESSION_STATUSES);

/** 侧栏折叠树里一个远程房间的子会话摘要 */
export type RemoteSessionView = {
  id: string;
  /** 子会话标题（已去控制字符）；主对话是空串 */
  title: string;
  archived: boolean;
  firstSeq: number;
  latestSeq: number;
  unread: boolean;
  /** 对方窗口里这个房间当前选中的会话 */
  current: boolean;
  status?: RemoteSessionStatus;
};

/** 侧栏里一个别人的房间：只有显示要用的几项，名字是纯文本 */
export type RemoteRoomView = {
  id: string;
  /** 对方给的房间名，去掉了控制字符、压掉多余空白；空的就是「# id」 */
  name: string;
  /** 有未读消息 */
  unread: boolean;
  /** 未读里有人 @ 你 */
  mention: boolean;
  /** 等你回答、需要你处理的条数 */
  attention: number;
  /** 正在执行的任务数 */
  running: number;
  /** 对方窗口里正开着的房间 */
  current: boolean;
  /**
   * 最近一条消息的时间（还没有消息的是创建时间），对方页面报的；本机侧栏并进房间列表时按它和本机房间一起排。
   * 旧版本的对方网页不报这一项，就没有
   */
  lastActivityAt?: string;
  /** 房间开启了子会话时才有（主对话 + 子会话摘要）；旧版本或没有子会话时没有 */
  sessions?: RemoteSessionView[];
};

/** 一份汇报：对方 Hive 的名字（可选）和房间 */
export type RemoteRoomsReport = { name?: string; rooms: RemoteRoomView[] };

export type LegacySession = { roomId: string; sessionId: string; overflow?: RemoteSessionView };

export type RemoteRoomsMessage =
  | { kind: "rooms"; report: RemoteRoomsReport }
  /** 旧页面没有会话汇报，兼容脚本只回传当前选择。 */
  | ({ kind: "legacy-session" } & LegacySession)
  /** 点了系统通知：打开这个房间（要不要把窗口提到前面由 RemoteOpenGate 决定） */
  | { kind: "open"; roomId: string }
  /** 页面弹了这个房间的系统通知：之后点通知打开这个房间时可以抢一次焦点 */
  | { kind: "notify"; roomId: string }
  /**
   * 嵌在主窗口里的对方页面，顶栏上「收起左侧栏」被点了：切的是本机的左侧栏
   * （主进程只认正显示着、有焦点的那个嵌入页面发的，见 main.ts）
   */
  | { kind: "sidebar" }
  /**
   * 嵌在主窗口里的对方页面点了「带入我的 Agent」：本机页面弹出选本机 Agent 的面板，一个面板带进去
   * （主进程只认正显示着、有焦点的那个嵌入页面发的，见 main.ts）
   */
  | ({ kind: "agent" } & BringAgentAsk)
  /** 页面自己弹不了系统通知（局域网 http 页面）：请主进程替它弹一条（见 remote-toast.ts） */
  | ({ kind: "toast" } & RemoteToast)
  /** 替它弹的那条不用了（答完了、看过了）：收掉 */
  | ({ kind: "toast-close" } & RemoteToastClose);

/**
 * 「带入我的 Agent」时对方页面说的：带进哪个房间，再加几样只用来显示的（房间名、你在那边的名字、期限）。
 * 对方页面说什么都不作数：真带进去时主进程拿对方页面存的访客身份去对方服务器上重新查（见 remote-join.ts 的 runJoin）
 */
export type BringAgentAsk = {
  roomId: string;
  roomName?: string;
  username?: string;
  /** 你在那边的期限：null 是永久有效，没报就不写 */
  expiresAt?: string | null;
};

/** 房间名：去掉控制字符和零宽字符，压掉多余空白，太长的截掉（和本机 Hive 那边共用一份，见 remote-join-core.ts） */
export { cleanRoomName };

function count(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > COUNT_MAX)
    return undefined;
  return value;
}

function flag(value: unknown): boolean | undefined {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : undefined;
}

/** 可选的时间：写成标准的时间串；没报、或写得不像时间的当没报（只影响本机侧栏的排序，不丢房间） */
function timestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

function seq(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function parseSession(value: unknown): RemoteSessionView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const session = value as Record<string, unknown>;
  if (typeof session.id !== "string" || !SESSION_ID.test(session.id)) return undefined;
  if (session.title !== undefined && typeof session.title !== "string") return undefined;
  const archived = flag(session.archived);
  const unread = flag(session.unread);
  const current = flag(session.current);
  const firstSeq = seq(session.firstSeq);
  const latestSeq = seq(session.latestSeq);
  if (
    archived === undefined ||
    unread === undefined ||
    current === undefined ||
    firstSeq === undefined ||
    latestSeq === undefined
  )
    return undefined;
  const id = session.id === "main" ? "main" : session.id.toLowerCase();
  const title =
    id === "main" ? "" : cleanRoomName(typeof session.title === "string" ? session.title : "");
  const status =
    typeof session.status === "string" && SESSION_STATUS_SET.has(session.status)
      ? (session.status as RemoteSessionStatus)
      : undefined;
  return {
    id,
    title: id === "main" ? "" : title || id.slice(-6),
    archived,
    firstSeq,
    latestSeq,
    unread,
    current,
    ...(status ? { status } : {}),
  };
}

function parseSessions(value: unknown): RemoteSessionView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.length) return []; // 显式清空不能当成旧版缺字段
  const sessions: RemoteSessionView[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const parsed = parseSession(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    sessions.push(parsed);
    if (sessions.length >= ROOMS_SESSIONS_MAX) break;
  }
  return sessions.length ? sessions : undefined;
}

function parseRoom(value: unknown): RemoteRoomView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const room = value as Record<string, unknown>;
  if (typeof room.id !== "string" || !ROOM_ID.test(room.id)) return undefined;
  if (room.name !== undefined && typeof room.name !== "string") return undefined;
  const unread = flag(room.unread);
  const mention = flag(room.mention);
  const current = flag(room.current);
  const attention = count(room.attention);
  const running = count(room.running);
  if (
    unread === undefined ||
    mention === undefined ||
    current === undefined ||
    attention === undefined ||
    running === undefined
  )
    return undefined;
  const name = cleanRoomName(typeof room.name === "string" ? room.name : "");
  const lastActivityAt = timestamp(room.lastActivityAt);
  const sessions = parseSessions(room.sessions);
  return {
    id: room.id,
    name: name || `# ${room.id}`,
    unread,
    mention,
    attention,
    running,
    current,
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(sessions ? { sessions } : {}),
  };
}

/** 一份汇报（页面刚打出来的、或 remote-servers.json 里存的）：字段不对就整份不要 */
export function parseRoomsReport(value: unknown): RemoteRoomsReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const report = value as Record<string, unknown>;
  if (!Array.isArray(report.rooms)) return undefined;
  if (report.name !== undefined && typeof report.name !== "string") return undefined;
  const rooms: RemoteRoomView[] = [];
  const seen = new Set<string>();
  for (const item of report.rooms) {
    const room = parseRoom(item);
    if (!room || seen.has(room.id)) continue;
    seen.add(room.id);
    rooms.push(room);
    if (rooms.length >= ROOMS_MAX) break;
  }
  const name = report.name === undefined ? "" : cleanRoomName(report.name);
  return { ...(name ? { name } : {}), rooms };
}

/** 主进程从一条控制台日志里能拿到的东西；origin 是发日志的 webContents 所属的远程服务器，不是远程窗口就没有 */
export type RoomsConsoleInput = {
  origin: string | undefined;
  level: string;
  mainFrame: boolean;
  message: string;
};

function roomIdOf(value: unknown): string | undefined {
  return typeof value === "string" && ROOM_ID.test(value) ? value : undefined;
}

/**
 * 解析对方页面打到控制台的一行：不是远程窗口、不是主框架、不是 debug 级别、没有前缀、太长、不是 JSON、
 * 字段不对的都返回 undefined
 */
export function parseRoomsMessage(input: RoomsConsoleInput): RemoteRoomsMessage | undefined {
  if (!input.origin || !input.mainFrame || input.level !== "debug") return undefined;
  if (input.message.length > ROOMS_MAX_CHARS || !input.message.startsWith(ROOMS_PREFIX))
    return undefined;
  let value: unknown;
  try {
    value = JSON.parse(input.message.slice(ROOMS_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const parsed = value as Record<string, unknown>;
  if (parsed.kind === "legacy-session") {
    const roomId = roomIdOf(parsed.roomId);
    const id = parsed.sessionId;
    if (!roomId || typeof id !== "string" || !SESSION_ID.test(id)) return undefined;
    const sessionId = id.toLowerCase();
    const overflow = parseSession(parsed.overflow);
    return {
      kind: parsed.kind,
      roomId,
      sessionId,
      ...(sessionId !== "main" && overflow?.id === sessionId ? { overflow } : {}),
    };
  }
  if (parsed.kind === "open" || parsed.kind === "notify") {
    const roomId = roomIdOf(parsed.roomId);
    return roomId ? { kind: parsed.kind, roomId } : undefined;
  }
  if (parsed.kind === "sidebar") return { kind: "sidebar" };
  if (parsed.kind === "toast") {
    const toast = parseToast(parsed);
    return toast ? { kind: "toast", ...toast } : undefined;
  }
  if (parsed.kind === "toast-close") {
    const close = parseToastClose(parsed);
    return close ? { kind: "toast-close", ...close } : undefined;
  }
  if (parsed.kind === "agent") {
    const ask = parseBringAgentAsk(parsed);
    return ask ? { kind: "agent", ...ask } : undefined;
  }
  if (parsed.kind !== "rooms") return undefined;
  const report = parseRoomsReport(parsed);
  return report ? { kind: "rooms", report } : undefined;
}

/** 「带入我的 Agent」：房间不对就不要；只用来显示的几样不对就丢掉那一样 */
export function parseBringAgentAsk(value: Record<string, unknown>): BringAgentAsk | undefined {
  const roomId = roomIdOf(value.roomId);
  if (!roomId) return undefined;
  const roomName = typeof value.roomName === "string" ? cleanRoomName(value.roomName) : "";
  const username =
    typeof value.username === "string" && USERNAME.test(value.username)
      ? value.username
      : undefined;
  const expiresAt = value.expiresAt === null ? null : timestamp(value.expiresAt);
  return {
    roomId,
    ...(roomName ? { roomName } : {}),
    ...(username ? { username } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/** 这份汇报和服务器上记着的是不是同一份房间（名字、顺序、每个标记都一样） */
export function sameRoomsReport(
  server: Pick<RemoteServer, "rooms" | "name"> | undefined,
  report: RemoteRoomsReport,
): boolean {
  if (!server) return false;
  return (
    (server.name ?? "") === (report.name ?? "") &&
    JSON.stringify(server.rooms ?? []) === JSON.stringify(report.rooms)
  );
}

/**
 * 把一份汇报记到这个服务器上：顺序、地址、打开时间都不动，只换房间、名字和汇报时间；没这个服务器就原样返回
 */
export function applyRoomsReport(
  servers: readonly RemoteServer[],
  origin: string,
  report: RemoteRoomsReport,
  now: Date,
): RemoteServer[] {
  if (!servers.some((server) => server.origin === origin)) return servers as RemoteServer[];
  const reportedAt = now.toISOString();
  return servers.map((server) =>
    server.origin === origin
      ? {
          ...server,
          rooms: report.rooms,
          ...(report.name ? { name: report.name } : {}),
          reportedAt,
        }
      : server,
  );
}

/**
 * 「打开这个房间」的请求要不要受理、能不能把窗口提到前面（对方页面是不可信的，不能让它随便抢焦点）。
 * 时间都由调用方传进来，方便测。
 */
export class RemoteOpenGate {
  /** 每个服务器上一次受理打开请求的时间 */
  private readonly lastOpen = new Map<string, number>();
  /** 每个服务器上一次把窗口提到前面的时间 */
  private readonly lastFocus = new Map<string, number>();
  /** 每个服务器上，各房间最近一次通知报备的时间；用过就删 */
  private readonly notified = new Map<string, Map<string, number>>();
  private activatedAt: number | undefined;

  /** 本应用刚被人激活（点了 Dock、点了系统通知把应用叫到前面）：只够抢一次焦点 */
  noteUserActivation(now: number): void {
    this.activatedAt = now;
  }

  /** 页面说它弹了某个房间的通知：按房间记最近一次，用一次就删；不限频率，先后弹两条点后一条也要能提到前面 */
  noteNotification(origin: string, roomId: string, now: number): void {
    let rooms = this.notified.get(origin);
    if (!rooms) {
      rooms = new Map();
      this.notified.set(origin, rooms);
    }
    if (rooms.size >= ROOMS_MAX && !rooms.has(roomId)) rooms.delete(rooms.keys().next().value!);
    rooms.set(roomId, now);
  }

  /** 受理一次打开请求：ROOMS_OPEN_MIN_GAP_MS 内同一服务器再来的一律不理 */
  takeOpen(origin: string, now: number): boolean {
    const last = this.lastOpen.get(origin);
    if (last !== undefined && now - last < ROOMS_OPEN_MIN_GAP_MS) return false;
    this.lastOpen.set(origin, now);
    return true;
  }

  /**
   * 这次打开请求能不能把窗口提到前面。每个服务器 ROOMS_FOCUS_MIN_GAP_MS 内只抢一次；而且那一次要么是本应用
   * ROOMS_ACTIVATE_WINDOW_MS 内刚被人激活，要么是这个房间有一条还没用过的通知报备——两者都是用一次就作废
   */
  takeFocus(origin: string, roomId: string, now: number): boolean {
    const last = this.lastFocus.get(origin);
    if (last !== undefined && now - last < ROOMS_FOCUS_MIN_GAP_MS) return false;
    const byActivation =
      this.activatedAt !== undefined && now - this.activatedAt <= ROOMS_ACTIVATE_WINDOW_MS;
    const byNotification = this.notified.get(origin)?.has(roomId) === true;
    if (!byActivation && !byNotification) return false;
    this.lastFocus.set(origin, now);
    if (byActivation) this.activatedAt = undefined;
    if (byNotification) this.notified.get(origin)!.delete(roomId);
    return true;
  }

  forget(origin: string): void {
    this.lastOpen.delete(origin);
    this.lastFocus.delete(origin);
    this.notified.delete(origin);
  }
}

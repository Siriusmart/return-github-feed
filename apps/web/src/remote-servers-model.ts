/**
 * 本机侧栏里别人的房间：桌面端记着的服务器（你去过、有访客身份的房间）、本机 Hive 记着的你以访客身份加入的房间
 * （网页版也有，见 apps/server/src/guest-rooms.ts），加上本机 Hive 记着的「带到别处的 Agent」（只有你的 Agent 在的房间），
 * 按服务器合成一组组的。桌面端和本机 Hive 都记着的按地址合并：同一个房间用桌面端的（对方页面开着时数更全），
 * 只有本机 Hive 记着的房间另外列上（via: "hive"，点开要先向本机 Hive 要交接码）。纯函数，组件和测试共用。
 *
 * 这些房间在侧栏里分两处：
 * - 你自己进去过的（有访客身份的）并进「房间列表」，和本机房间一起按最近活跃排（见 sidebar-remote-rooms.ts），
 *   名字右边一个小标签写对方 Hive 的名字；组里只留下它的数据（guest），不在这个组里显示。
 * - 只有你的 Agent 在的（用接入命令带进去的）留在最下面「别人的服务器」里，按服务器分组，组里一行一个房间。
 */
import type { GuestServer, GuestServerStatus, RemoteJoin, RemoteTier } from "@superhive/protocol";
import type {
  DesktopRemoteRoom,
  DesktopRemoteServer,
  DesktopRemoteSession,
} from "./desktop-bridge";
import { getLocale, t } from "./i18n";

/**
 * 显示的是旧的数的两种情况：对方页面没开着（没有单独的窗口、主窗口里也没放着）；或者开着但这次页面载入后还没汇报过房间
 * （刷新中、停在登录页、老版本网页）。对方页面安静多久都不算旧——它的房间没变就不用再报
 */
export type RemoteStaleKind = "closed" | "silent";

/** 别人的服务器上你进得去的房间：房间列表里的一项（见 sidebar-remote-rooms.ts） */
export type RemoteGuestRoom = {
  kind: "remote";
  /** remote:<origin>#<roomId>；本机房间 ID 里没有冒号，不会撞 */
  id: string;
  origin: string;
  host: string;
  /** 标签上写的：对方 Hive 的名字，没有就是地址 */
  serverName: string;
  /** 对方页面现在开着（单独的窗口，或放在主窗口右边） */
  open: boolean;
  /** 开着单独的窗口 */
  window: boolean;
  reportedAt: string | undefined;
  /** 显示的是旧的数（见 RemoteStaleKind）；对方窗口开着、这次载入后汇报过就不旧 */
  stale: RemoteStaleKind | undefined;
  room: DesktopRemoteRoom;
  /** 客户端替这台服务器的页面弹系统通知；老版本桌面端没有（菜单里不给开关） */
  notify?: boolean;
  /**
   * 你的 Agent 也在这个房间（你进得去，就不另列一行只有 Agent 的）：不另占一行，是谁写在悬停里，
   * 不在线时右边有个小标记，右键菜单里能管它们
   */
  agents?: readonly RemoteJoin[];
  /**
   * 这一行是本机 Hive 记着的（网页版，或桌面端分区里没有这个房间）：点开先向本机 Hive 要交接码，
   * 数是本机 Hive 每分钟向对方问的（reportedAt 是问到的时间），没有 @ 你、等你处理、进行中
   */
  via?: "hive";
  /** 本机 Hive 上次问对方的结果（via 为 hive 时有）：连不上、身份没了、对方老版本时悬停说明跟着写 */
  hiveStatus?: GuestServerStatus;
  /**
   * 本机 Hive 记着这台时：它的编号（本机转接 /remote/编号/…）和档位。有编号、档位不是 legacy / too-new 的，
   * 右键能「用本机界面打开（预览）」；本机 Hive 比网页旧、没报编号时没有
   */
  remoteKey?: string;
  remoteTier?: RemoteTier;
};

/** 只有你的 Agent 在的房间（你本人没有访客身份）：留在最下面，点一下打开设置里对应那一行 */
export type RemoteAgentRoom = {
  key: string;
  roomId: string | null;
  agents: readonly RemoteJoin[];
};

export type RemoteServerGroup = {
  origin: string;
  host: string;
  /** 组头写的名字：对方 Hive 的名字，没有就是地址 */
  name: string;
  /** 桌面端或本机 Hive 记着这个服务器：能忘掉；只有 Agent 在的服务器不算 */
  known: boolean;
  /** 对方页面现在开着（单独的窗口，或放在主窗口右边） */
  open: boolean;
  /** 开着单独的窗口：组头带小圆点 */
  window: boolean;
  reportedAt: string | undefined;
  /** 显示的是旧的数（见 RemoteStaleKind）；对方窗口开着、这次载入后汇报过就不旧 */
  stale: RemoteStaleKind | undefined;
  /** 你进得去的房间：并进房间列表，不在这个组里显示 */
  guest: RemoteGuestRoom[];
  /** 只有你的 Agent 在的房间：这个组里一行一个 */
  agents: RemoteAgentRoom[];
};

/** 接入命令里的服务器地址 → 规范的 origin；不是 http(s) 的不要 */
export function remoteJoinOrigin(server: string): string | undefined {
  try {
    const url = new URL(server);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** 点房间时让桌面端或浏览器打开的地址：对方的网页按 # 房间 id 进房间，可选带子会话或全部/新建会话定位 */
export function remoteRoomUrl(
  origin: string,
  roomId: string,
  session?: { sessionId?: string | undefined; sessionAction?: "all" | "create" | undefined },
): string {
  const params = new URLSearchParams();
  if (session?.sessionAction === "all") params.set("sessions", "all");
  else if (session?.sessionAction === "create") params.set("sessions", "new");
  else if (session?.sessionId && session.sessionId !== "main")
    params.set("session", session.sessionId);
  const query = params.toString();
  return `${origin}/#${roomId}${query ? `?${query}` : ""}`;
}

/** 房间列表里这一项的 ID（鼠标停在列表上时冻结顺序按它认） */
export function remoteGuestRoomId(origin: string, roomId: string): string {
  return `remote:${origin}#${roomId}`;
}

function hiveSessions(
  sessions: GuestServer["rooms"][number]["sessions"],
): DesktopRemoteSession[] | undefined {
  if (!sessions?.length) return undefined;
  return sessions.map((item) => ({
    id: item.id,
    title: item.title,
    archived: item.archived,
    firstSeq: item.firstSeq,
    latestSeq: item.latestSeq,
    unread: item.unread,
    current: false,
  }));
}

/** 本机 Hive 记着的一个房间 → 侧栏那一行要的样子：@ 你、等你处理、进行中只有对方页面开着时才知道，这里都没有 */
function hiveRoom(room: GuestServer["rooms"][number]): DesktopRemoteRoom {
  const sessions = hiveSessions(room.sessions);
  return {
    id: room.id,
    name: room.name,
    unread: room.unread,
    mention: false,
    attention: 0,
    running: 0,
    current: false,
    ...(room.lastActivityAt ? { lastActivityAt: room.lastActivityAt } : {}),
    ...(sessions ? { sessions } : {}),
  };
}

/** 本机 Hive 这么久之内刚问过、对方好好的：数是新的，不挂小时钟（列表 30 秒拉一次、本机 Hive 每分钟问一次） */
export const HIVE_FRESH_MS = 2 * 60_000;

/** 本机 Hive 记着的这台：刚问过、好好的不算旧；连不上、身份没了、老版本、好久没问过的算旧（对方页面没开着） */
function hiveStale(server: GuestServer, now: number): RemoteStaleKind | undefined {
  if (server.status !== "ok" || !server.refreshedAt) return "closed";
  const at = Date.parse(server.refreshedAt);
  return Number.isFinite(at) && now - at < HIVE_FRESH_MS ? undefined : "closed";
}

/** 本机 Hive 记的编号和档位，「用本机界面打开」看它们（编号是空串的是本机 Hive 太旧，不给） */
export function hiveRemote(server: GuestServer): Pick<RemoteGuestRoom, "remoteKey" | "remoteTier"> {
  return {
    ...(server.key ? { remoteKey: server.key } : {}),
    ...(server.tier ? { remoteTier: server.tier } : {}),
  };
}

/** 能「用本机界面打开（预览）」：本机 Hive 报了编号，对方不是太旧、太新，身份没结束 */
export function canOpenNatively(entry: RemoteGuestRoom): entry is RemoteGuestRoom & {
  remoteKey: string;
} {
  return (
    Boolean(entry.remoteKey) &&
    entry.remoteTier !== "legacy" &&
    entry.remoteTier !== "too-new" &&
    entry.hiveStatus !== "ended" &&
    entry.hiveStatus !== "legacy"
  );
}

export function buildRemoteGroups(
  servers: readonly DesktopRemoteServer[],
  joins: readonly RemoteJoin[] | undefined,
  hive: readonly GuestServer[] = [],
  now = Date.now(),
): RemoteServerGroup[] {
  /** 只带 Agent 进的服务器按 origin 归在一起 */
  const agentsByServer = new Map<string, RemoteJoin[]>();
  for (const join of joins ?? []) {
    const origin = remoteJoinOrigin(join.server);
    if (!origin) continue;
    const list = agentsByServer.get(origin);
    if (list) list.push(join);
    else agentsByServer.set(origin, [join]);
  }

  /** 这个服务器上你的 Agent 所在的房间，一行一个（按房间 ID 排，一行里的 Agent 按名字排） */
  const agentRooms = (origin: string): RemoteAgentRoom[] => {
    const byRoom = new Map<string, RemoteJoin[]>();
    for (const join of agentsByServer.get(origin) ?? []) {
      const key = join.roomId ?? "";
      const list = byRoom.get(key);
      if (list) list.push(join);
      else byRoom.set(key, [join]);
    }
    return [...byRoom]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([roomId, agents]) => ({
        key: `${origin}#${roomId}`,
        roomId: roomId || null,
        agents: [...agents].sort((a, b) => a.name.localeCompare(b.name)),
      }));
  };

  const hiveByOrigin = new Map(hive.map((server) => [server.origin, server]));
  /** 本机 Hive 记着、这一组里还没有的房间：via hive，旧的数标「本机 Hive 几点问到的」 */
  const hiveRows = (
    server: GuestServer,
    listed: ReadonlySet<string>,
    agents: RemoteAgentRoom[],
    serverName: string,
  ): RemoteGuestRoom[] =>
    server.rooms
      .filter((room) => !listed.has(room.id))
      .map((room) => {
        const inRoom = agents.find((row) => row.roomId === room.id);
        return {
          kind: "remote",
          id: remoteGuestRoomId(server.origin, room.id),
          origin: server.origin,
          host: server.host,
          serverName,
          open: false,
          window: false,
          reportedAt: server.refreshedAt,
          stale: hiveStale(server, now),
          room: hiveRoom(room),
          via: "hive",
          hiveStatus: server.status,
          ...hiveRemote(server),
          ...(inRoom ? { agents: inRoom.agents } : {}),
        };
      });

  const groups: RemoteServerGroup[] = servers.map((server) => {
    const agents = agentRooms(server.origin);
    const fromHive = hiveByOrigin.get(server.origin);
    const hiveRoomsById = new Map(fromHive?.rooms.map((item) => [item.id, item]) ?? []);
    const stale = staleKind(server.open, server.reportedAt);
    // 新版删掉最后一个子会话时也不带 sessions。仅在桌面端确认本次载入的页面
    // 不支持会话汇报时，才用同一台、同一房间的有效同步结果补在线汇报。
    const legacy = server.legacySession;
    const canSupplement =
      fromHive?.status === "ok" &&
      (!fromHive.expiresAt || Date.parse(fromHive.expiresAt) > now) &&
      (stale !== undefined || (legacy && !hiveStale(fromHive, now)));
    // 你的 Agent 也在你去过的房间里：并到那一行上，剩下的才是「只有 Agent 在」的
    const desktopRooms: RemoteGuestRoom[] = (server.rooms ?? []).map((room) => {
      const inRoom = agents.find((row) => row.roomId === room.id);
      const fallbackSessions =
        canSupplement && !room.sessions
          ? hiveSessions(hiveRoomsById.get(room.id)?.sessions)
          : undefined;
      if (fallbackSessions && legacy?.roomId === room.id) {
        const selected = fallbackSessions.find((item) => item.id === legacy.sessionId);
        if (selected) selected.current = true;
        // 仅在同步列表已达上限时临时展示当前项。不写回同步数据，也不能补回删空的列表。
        else if (
          !stale &&
          fallbackSessions.length === 30 &&
          legacy.overflow?.id === legacy.sessionId
        )
          fallbackSessions.push({ ...legacy.overflow, current: true });
      }
      return {
        kind: "remote",
        id: remoteGuestRoomId(server.origin, room.id),
        origin: server.origin,
        host: server.host,
        serverName: displayName(server.name, server.host),
        open: server.open,
        window: server.window === true,
        reportedAt: server.reportedAt,
        stale,
        room: fallbackSessions ? { ...room, sessions: fallbackSessions } : room,
        ...(server.notify !== undefined ? { notify: server.notify } : {}),
        ...(fromHive ? hiveRemote(fromHive) : {}),
        ...(inRoom ? { agents: inRoom.agents } : {}),
      };
    });
    const guest = fromHive
      ? [
          ...desktopRooms,
          ...hiveRows(
            fromHive,
            new Set((server.rooms ?? []).map((room) => room.id)),
            agents,
            displayName(server.name ?? fromHive.name, server.host),
          ),
        ]
      : desktopRooms;
    return {
      origin: server.origin,
      host: server.host,
      name: displayName(server.name, server.host),
      known: true,
      open: server.open,
      window: server.window === true,
      reportedAt: server.reportedAt,
      stale: staleKind(server.open, server.reportedAt),
      guest,
      agents: agents.filter((row) => !guest.some((entry) => entry.room.id === row.roomId)),
    };
  });
  const listed = new Set(servers.map((server) => server.origin));
  // 只有本机 Hive 记着的服务器（网页版里全是这种）：桌面端的分区里没有，点开都走交接码
  for (const server of hive) {
    if (listed.has(server.origin)) continue;
    listed.add(server.origin);
    const agents = agentRooms(server.origin);
    const name = displayName(server.name, server.host);
    const guest = hiveRows(server, new Set(), agents, name);
    groups.push({
      origin: server.origin,
      host: server.host,
      name,
      known: true,
      open: false,
      window: false,
      reportedAt: server.refreshedAt,
      stale: hiveStale(server, now),
      guest,
      agents: agents.filter((row) => !guest.some((entry) => entry.room.id === row.roomId)),
    });
  }
  const agentOnly = [...agentsByServer]
    .filter(([origin]) => !listed.has(origin))
    .sort(([, a], [, b]) => (b[0]?.startedAt ?? "").localeCompare(a[0]?.startedAt ?? ""))
    .map(([origin]) => {
      const rooms = agentRooms(origin);
      return {
        origin,
        host: hostOf(origin),
        name: hostOf(origin),
        known: false,
        open: false,
        window: false,
        reportedAt: undefined,
        stale: undefined,
        guest: [],
        agents: rooms,
      };
    });
  return [...groups, ...agentOnly];
}

/** 并进房间列表的：所有服务器上你进得去的房间，按服务器记着的先后、房间里记着的先后 */
export function remoteGuestRooms(groups: readonly RemoteServerGroup[]): RemoteGuestRoom[] {
  return groups.flatMap((group) => group.guest);
}

/** 最下面那一组组里还留着的：只有你的 Agent 在的房间（你进得去的都并进房间列表了，没有的不列） */
export function remoteAgentGroups(groups: readonly RemoteServerGroup[]): RemoteServerGroup[] {
  return groups.filter((group) => group.agents.length > 0);
}

/** 组头的名字：对方 Hive 的名字；没起过名字的都叫 SuperHive（默认名），几个放在一起分不清，就写地址 */
function displayName(name: string | undefined, host: string): string {
  return name && name !== "SuperHive" ? name : host;
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** 对方页面没开着（没有窗口、主窗口里也没放着）是 closed；开着但桌面端说这次页面载入后还没汇报过是 silent；否则不旧 */
function staleKind(open: boolean, reportedAt: string | undefined): RemoteStaleKind | undefined {
  if (!open) return "closed";
  return reportedAt ? undefined : "silent";
}

/**
 * 旧数据的说明，跟在一个小时钟后面：「刚刚」「5 分钟前」「14:05」「昨天 14:05」「11/25」。
 * 写短是因为一行里还有服务器名字；时间按界面语言排
 */
export function reportedTimeText(reportedAt: string | undefined, now: number): string {
  if (!reportedAt) return t("没汇报过");
  const at = Date.parse(reportedAt);
  if (Number.isNaN(at)) return t("没汇报过");
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return t("刚刚");
  if (diff < 3_600_000) return t("{0} 分钟前", { 0: Math.floor(diff / 60_000) });
  const date = new Date(at);
  const time = date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  const day = new Date(now);
  const sameDay = (value: Date) => value.toDateString() === day.toDateString();
  if (sameDay(date)) return time;
  day.setDate(day.getDate() - 1);
  if (sameDay(date)) return t("昨天 {0}", { 0: time });
  return date.toLocaleDateString(getLocale(), { month: "numeric", day: "numeric" });
}

/**
 * 别人的服务器上的房间，在本机侧栏里分两处：
 * - 你自己进去过的（有访客身份的）：并进「房间列表」，和本机房间一起按最近活跃排（见 sidebar-remote-rooms.ts）；
 *   一行，和本机房间一样高：名字右边一个 ↗ 小图标（对方 Hive 是谁在悬停里，同名时才写短服务器名），
 *   未读、有人 @ 你、等你处理的标记和本机的房间行同一套；你带进去的 Agent 不另占一行，不在线时右边才有个小标记；
 *   点一下在主窗口右边打开（左侧栏不变，这一行标成当前房间）；右键（触屏是「⋯」、长按）的菜单里有「在新窗口打开」、
 *   管你在这个房间的 Agent、「忘掉这个服务器」。
 * - 只有你的 Agent 在的（用接入命令带进去的）：留在最下面「你的 Agent 在别人的服务器上」里，按服务器分组，
 *   房间名下面写哪个 Agent（在线的只写名字，不在线的写状态）；点一下（或右键、长按）弹出菜单：让它离线 / 重新上线、退出房间、在设置里查看，
 *   不用去终端。你本人没有访客身份，不假装能进房间。
 * 组能折叠；开着单独窗口的服务器带小圆点；对方页面没打开、或打开了还没汇报时显示的是上次记下的数，标明时间。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  sessionReadKey,
  type GuestServer,
  type RemoteJoin,
  type RemoteMention,
  type RoomSummary,
} from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { Tooltip } from "./tooltip";
import { Chevron } from "./select";
import {
  desktopBridge,
  sanitizeRemoteServers,
  type DesktopRemoteApi,
  type DesktopRemoteServer,
} from "./desktop-bridge";
import {
  buildRemoteGroups,
  remoteAgentGroups,
  remoteGuestRooms,
  remoteRoomUrl,
  reportedTimeText,
  type RemoteAgentRoom,
  type RemoteGuestRoom,
  type RemoteServerGroup,
  type RemoteStaleKind,
} from "./remote-servers-model";
import type { LocalAgentsState } from "./local-agents";
import { storedRemoteGroupsCollapsedKey, storedRemoteSessionPinsKey } from "./app-storage";
import { Pressable } from "./pressable";
import { useLongPress } from "./long-press";
import { onGuestRoomsChanged, sanitizeGuestServers } from "./guest-rooms-api";
import { onRemoteRoomsEvent } from "./remote-rooms-events";
import {
  hiveAllLinked,
  mergeRemoteMentions,
  replaceGuestServer,
  withRemoteMentions,
} from "./remote-mentions-model";
import { openPendingTab } from "./pending-tab";
import { ProviderLogo, providerLogoName } from "./provider-logos";
import {
  SessionBranch,
  SessionChevron,
  sessionStatusView,
  type SessionDirectory,
  type SessionStatus,
} from "./room-sessions";

/** 「带到别处的 Agent」清单多久拉一次（和设置里那一块一样） */
const JOINS_POLL_MS = 5_000;
/** 本机 Hive 记着的别人的房间多久拉一次（本机 Hive 每台对方服务器最多 1 分钟问一次） */
const GUEST_ROOMS_POLL_MS = 30_000;
/** 本机 Hive 会推 guest-rooms.changed（有后台连接）时：变了它会推，轮询只是兜底 */
export const GUEST_ROOMS_LIVE_POLL_MS = 2 * 60_000;
/** 旧数据的时间说明每分钟换一次 */
const CLOCK_TICK_MS = 60_000;

/** 圆点沿用本机 Agent 列表的样式：在线绿、连接中黄、离线灰；文字另写，不只靠颜色 */
const agentDotClass: Record<RemoteJoin["status"], string> = {
  online: "running",
  connecting: "starting",
  stopped: "stopped",
};

function statusText(status: RemoteJoin["status"]): string {
  switch (status) {
    case "online":
      return t("在线");
    case "connecting":
      return t("连接中");
    case "stopped":
      return t("已离线");
  }
}

/** 现在的时间：显示着旧的数的时候每分钟换一次（「5 分钟前」要跟着变），不用标旧数据时不计时 */
function useClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

/**
 * 显示的是旧的数的原因：没打开和打开了但页面没汇报（登录页、老版本网页）是两回事；
 * 本机 Hive 记着的房间（via hive）按本机 Hive 上次问对方的结果说
 */
function staleReason(
  stale: RemoteStaleKind | undefined,
  hive?: Pick<RemoteGuestRoom, "via" | "hiveStatus" | "host">,
): string | undefined {
  if (hive?.via === "hive") {
    switch (hive.hiveStatus) {
      case "unreachable":
        return t("本机 Hive 现在连不上 {0}，显示的是上次问到的", { 0: hive.host });
      case "ended":
        return t("你在那边的访客身份已到期或被移出，显示的是上次问到的");
      case "legacy":
        return t("对方是旧版本，只记下了房间；未读要打开房间才看得到");
      case "pending":
        return t("本机 Hive 正在向对方问这个房间的情况");
      default:
        // 刚问过的不算旧：不挂小时钟
        return stale ? t("本机 Hive 每分钟问一次；@ 你、等你处理要打开房间才看得到") : undefined;
    }
  }
  switch (stale) {
    case "closed":
      return t("还没打开，显示的是对方页面上次汇报的");
    case "silent":
      return t("已经打开，但对方页面还没汇报房间：可能停在登录页，或是旧版本的网页");
    default:
      return undefined;
  }
}

function readCollapsed(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(storedRemoteGroupsCollapsedKey) ?? "[]",
    );
    return Array.isArray(parsed)
      ? (parsed as unknown[]).filter((item) => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** 哪些服务器折叠着：存在这台设备上，刷新后保持；默认都展开 */
function useCollapsedRemoteServers() {
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed);
  const toggle = useCallback((origin: string) => {
    setCollapsed((current) => {
      const next = current.includes(origin)
        ? current.filter((item) => item !== origin)
        : [...current, origin];
      try {
        localStorage.setItem(storedRemoteGroupsCollapsedKey, JSON.stringify(next));
      } catch {
        // 存不上（隐私模式、配额满）只影响刷新后的状态
      }
      return next;
    });
  }, []);
  return { isCollapsed: (origin: string) => collapsed.includes(origin), toggle };
}

/** 主窗口右边正显示的别人的房间（以及当前选中的子会话） */
export type RemoteShown = { origin: string; roomId?: string; sessionId?: string };

/** 打开别人的房间以后要跳到的那一条（点了 @ 你的提示、系统通知、飞书卡片） */
export type RemoteRoomJump = { messageId: string; messageSeq?: number };

/**
 * 打开别人的房间时多给的：
 * - jump：桌面端打开对方页面以后让它跳到那一条（0.9.8 起的对方页面认，老版本页面、老版本桌面端停在房间里）；
 *   浏览器里开的新标签页跳不了，只打开房间；
 * - sessionId / sessionAction：切到指定子会话或打开「全部会话 / 新建子会话」弹窗；
 * - sameTab：浏览器里就在这一页打开。飞书卡片刚开的这一页没有点击，开新标签页会被拦
 */
export type RemoteOpenOptions = {
  jump?: RemoteRoomJump;
  sameTab?: boolean;
  sessionId?: string;
  sessionAction?: "all" | "create";
};

export type RemoteServersState = {
  /** 桌面端「别人的服务器」的能力；浏览器里打开、或老版本桌面端没有 */
  remote: DesktopRemoteApi | undefined;
  /**
   * 主窗口右边正显示着别人的房间（新版桌面端）：左侧栏还是本机的，右边是对方的页面；没有就是本机房间。
   * 点了以后、桌面端回话之前先按点的显示，免得闪一下
   */
  shown: RemoteShown | undefined;
  /**
   * 侧栏点了别人的房间、点了它里面 @ 你的提示：放在主窗口右边（老版本桌面端、或那个服务器开着单独的窗口时
   * 切到那个窗口），浏览器里开新标签页
   */
  openRoom: (entry: RemoteGuestRoom, options?: RemoteOpenOptions) => void;
  /** 主窗口右边切回本机房间 */
  showLocal: () => void;
  /** 右键「在新窗口打开」：在单独的窗口里打开（老版本桌面端本来就是单独的窗口） */
  openWindow: (url: string) => void;
  /** 右键「在新窗口打开」这一行：本机 Hive 记着的先要交接码；浏览器里没有窗口可开，什么都不做 */
  openEntryWindow: (entry: RemoteGuestRoom) => void;
  /**
   * 桌面端记着的服务器拉回来了（浏览器里没有桌面端，一直是）。没到之前房间列表不冻结顺序：
   * 鼠标在数据到齐前就停进了列表的话，冻住的只是当时已有的那一半（见 useRoomList 的 freezeRoomList）
   */
  ready: boolean;
  /** 按服务器合好的：你进得去的房间（guest，并进房间列表）和只有 Agent 在的房间（留在最下面） */
  groups: RemoteServerGroup[];
  /** 并进房间列表的：所有服务器上你进得去的房间 */
  guest: RemoteGuestRoom[];
  /** 马上重新拉一次「带到别处的 Agent」：侧栏菜单里让它离线、退出房间以后不用等下一次轮询 */
  refreshJoins: () => void;
  /**
   * 忘掉一台服务器：桌面端（关页面、清分区里的身份）和本机 Hive（删记着的身份和房间）两边一起删；
   * 两边都没有时什么都不做
   */
  forget: (origin: string) => Promise<void>;
  /** 有能忘掉的东西：桌面端或本机 Hive 记着别人的服务器 */
  canForget: boolean;
  /** 本机 Hive 记着的别人的服务器（undefined：还没拉到、不是房主、旧版 Server） */
  hive: GuestServer[] | undefined;
  /** 本机 Hive 的后台连接记的最近 @ 你的（含看过的，新的在前）：侧栏的 @ 角标按它和每台的条数认 */
  mentions: RemoteMention[];
  /** 这台的人 @ 你时推不推到飞书私聊（只有本机 Hive 能用时有）；做不成时抛错 */
  setPushMentions: ((key: string, enabled: boolean) => Promise<void>) | undefined;
};

type LocalAgentsStateLite = Pick<LocalAgentsState, "enabled" | "remoteJoins"> &
  Partial<Pick<LocalAgentsState, "ownerAccess" | "guestRooms">>;

/**
 * 桌面端记着的别人的服务器（对方页面汇报的房间）和本机 Hive 记着的「带到别处的 Agent」，合成侧栏要的两份：
 * 并进房间列表的你进得去的房间（给 useRoomList）、最下面按服务器分组的只有 Agent 在的房间（给 RemoteServerList）。
 * 只在桌面端的本机页面上有东西；浏览器里打开时两份都是空的
 */
export function useRemoteServers(local: LocalAgentsStateLite | undefined): RemoteServersState {
  const remote = desktopBridge()?.remote;
  const [servers, setServers] = useState<DesktopRemoteServer[]>([]);
  const [joins, setJoins] = useState<RemoteJoin[]>();
  const [listed, setListed] = useState(false);

  useEffect(() => {
    if (!remote) return;
    let alive = true;
    let pushed = false;
    void remote.list().then(
      (list) => {
        if (!alive) return;
        if (!pushed) setServers(sanitizeRemoteServers(list));
        setListed(true);
      },
      // 拉不到也不一直等着：当作到了，列表照常
      () => alive && setListed(true),
    );
    const off = remote.onChange((list) => {
      pushed = true;
      setServers(sanitizeRemoteServers(list));
    });
    return () => {
      alive = false;
      off();
    };
  }, [remote]);

  const fetchJoins = local?.enabled ? local.remoteJoins : undefined;
  const refreshRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!fetchJoins) return;
    let alive = true;
    const refresh = () =>
      fetchJoins().then(
        (list) => alive && setJoins(list),
        (reason: unknown) => {
          // 旧版 Server 没有这个接口：这一块不显示
          if ((reason as { status?: number }).status === 404 && alive) setJoins([]);
        },
      );
    refreshRef.current = () => void refresh();
    void refresh();
    const timer = window.setInterval(() => void refresh(), JOINS_POLL_MS);
    return () => {
      alive = false;
      refreshRef.current = () => undefined;
      window.clearInterval(timer);
    };
  }, [fetchJoins]);
  const refreshJoins = useCallback(() => refreshRef.current(), []);

  // 本机 Hive 记着的你以访客身份加入的房间：网页版只有这一份，桌面端和自己记的按地址合并
  const guestApi = local?.ownerAccess ? local.guestRooms : undefined;
  /** undefined：还没拉到（或旧版 Server 没有这一块） */
  const [hive, setHive] = useState<GuestServer[]>();
  const [mentions, setMentions] = useState<RemoteMention[]>([]);
  /** 本机 Hive 有 @ 摘要的接口（会推 guest-rooms.changed）：每一台都连着后台连接时轮询放宽到 2 分钟 */
  const [live, setLive] = useState(false);
  const hiveRefresh = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!guestApi) {
      setHive(undefined);
      setMentions([]);
      setLive(false);
      return;
    }
    let alive = true;
    /** 旧版 Server 没有 @ 你的摘要（404）：以后不再问 */
    let mentionsMissing = false;
    // 列表请求发出后收到的变更优先，尤其是删除最后一个子会话时的空列表。
    let inflight: Map<string, GuestServer> | undefined;
    const refresh = () => {
      const changes = new Map<string, GuestServer>();
      inflight = changes;
      return Promise.all([
        guestApi.list().then(
          (list) => {
            if (!alive || inflight !== changes) return;
            inflight = undefined;
            let next = sanitizeGuestServers(list);
            for (const server of changes.values()) next = replaceGuestServer(next, server);
            setHive(next);
          },
          // 拉不到（旧版 Server、一时连不上）：有上次的就留着，没有就当空的，房间列表照常
          () => {
            if (!alive || inflight !== changes) return;
            inflight = undefined;
            setHive((current) => current ?? [...changes.values()]);
          },
        ),
        // 后台连接记的最近 @ 你的：断线期间漏掉的 remote.mention 也补回来
        mentionsMissing
          ? undefined
          : guestApi.mentions().then(
              (list) => {
                if (!alive) return;
                setMentions((current) => mergeRemoteMentions(current, list));
                setLive(true);
              },
              (reason: unknown) => {
                if ((reason as { status?: number }).status === 404) mentionsMissing = true;
              },
            ),
      ]);
    };
    hiveRefresh.current = () => void refresh();
    void refresh();
    // 回到这一页时马上拉一次：刚在别的标签页里看过对方的房间，未读变了
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const offChanged = onGuestRoomsChanged(() => void refresh());
    // 本机 Hive 推来的：一台的全量直接换上，@ 你的记下（右下角提示在 remote-mentions.tsx）
    const offEvents = onRemoteRoomsEvent((event) => {
      if (!alive) return;
      setLive(true);
      if (event.type === "remote.mention") {
        setMentions((current) => mergeRemoteMentions(current, [event.mention]));
        return;
      }
      const [server] = sanitizeGuestServers([event.server]);
      // 列表还没到时不先放一台进去：免得列表到齐前就当到齐了
      if (server) {
        inflight?.set(server.origin, server);
        setHive((current) => current && replaceGuestServer(current, server));
      }
    });
    return () => {
      alive = false;
      hiveRefresh.current = () => undefined;
      document.removeEventListener("visibilitychange", onVisible);
      offChanged();
      offEvents();
    };
  }, [guestApi]);
  // 有一台没有后台连接（太旧、太新的档位，沙箱预览）：它的未读只能靠轮询，照旧 30 秒
  // 旧页面的会话树只来自本机同步。两分钟的兜底间隔正好会跨过同步有效期，
  // 让它和没有后台连接时一样按常规间隔取数，避免下一次同步前先收起整棵树。
  const relaxed = live && hiveAllLinked(hive ?? []) && !servers.some((s) => s.legacySession);
  useEffect(() => {
    if (!guestApi) return;
    const timer = window.setInterval(
      () => hiveRefresh.current(),
      relaxed ? GUEST_ROOMS_LIVE_POLL_MS : GUEST_ROOMS_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [guestApi, relaxed]);
  const setPushMentions = useMemo(
    () =>
      guestApi
        ? async (key: string, enabled: boolean) => {
            const server = await guestApi.setPushMentions(key, enabled);
            if (server) setHive((current) => replaceGuestServer(current, server));
          }
        : undefined,
    [guestApi],
  );

  const groups = useMemo(
    () =>
      withRemoteMentions(
        buildRemoteGroups(servers, joins, hive ?? [], Date.now()),
        hive ?? [],
        mentions,
      ),
    [servers, joins, hive, mentions],
  );
  const guest = useMemo(() => remoteGuestRooms(groups), [groups]);

  // 告诉桌面端这一页能把别人的房间放在右边：之后「加入别人的房间」、菜单、链接都放在主窗口里，
  // 不再开单独的窗口（老版本网页不说，桌面端照旧开窗口）
  useEffect(() => {
    remote?.frame?.(null);
  }, [remote]);

  /** 点了、桌面端还没回话时先按点的显示（null 是点了本机房间）；undefined 是没在等，按桌面端说的 */
  const [optimistic, setOptimistic] = useState<RemoteShown | null>();
  /**
   * 刚点击了远程房间的某个子会话时，等对方页面 300ms 汇报回来之前先稳住选中高亮，避免闪回旧会话；
   * 汇报追上或换了房间即自动清除
   */
  const [pendingSession, setPendingSession] = useState<{
    origin: string;
    roomId: string;
    sessionId: string;
  }>();
  const pending = useRef(0);
  const fromDesktop = useMemo(() => {
    const server = servers.find((item) => item.shown);
    if (!server) return undefined;
    // 对方页面地址里没有房间（停在登录页）时用它汇报的当前房间
    const currentRoom =
      (server.shownRoom ? server.rooms?.find((room) => room.id === server.shownRoom) : undefined) ??
      server.rooms?.find((room) => room.current);
    const roomId = server.shownRoom ?? currentRoom?.id;
    const selected = server.legacySession
      ? guest.find((entry) => entry.origin === server.origin && entry.room.id === roomId)?.room
      : currentRoom;
    const sessionId = selected?.sessions?.find((session) => session.current)?.id;
    return {
      origin: server.origin,
      ...(roomId ? { roomId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }, [servers, guest]);
  useEffect(() => {
    if (!pendingSession) return;
    if (
      !fromDesktop ||
      fromDesktop.origin !== pendingSession.origin ||
      fromDesktop.roomId !== pendingSession.roomId ||
      fromDesktop.sessionId === pendingSession.sessionId
    ) {
      setPendingSession(undefined);
      return;
    }
    const timer = window.setTimeout(() => setPendingSession(undefined), 1_500);
    return () => window.clearTimeout(timer);
  }, [fromDesktop, pendingSession]);
  const baseShown = optimistic === undefined ? fromDesktop : (optimistic ?? undefined);
  const shown = useMemo(() => {
    if (!baseShown) return undefined;
    if (
      pendingSession &&
      baseShown.origin === pendingSession.origin &&
      baseShown.roomId === pendingSession.roomId
    )
      return { ...baseShown, sessionId: pendingSession.sessionId };
    return baseShown;
  }, [baseShown, pendingSession]);
  const request = useCallback(
    (
      target: RemoteShown | null,
      options: { jump?: RemoteRoomJump; sessionAction?: "all" | "create" } = {},
    ) => {
      if (!remote?.show) return;
      pending.current += 1;
      setOptimistic(target);
      if (target?.roomId && target.sessionId)
        setPendingSession({
          origin: target.origin,
          roomId: target.roomId,
          sessionId: target.sessionId,
        });
      else setPendingSession(undefined);
      const payload =
        target === null
          ? null
          : {
              origin: target.origin,
              ...(target.roomId ? { roomId: target.roomId } : {}),
              ...(options.jump ? options.jump : {}),
              ...(target.sessionId ? { sessionId: target.sessionId } : {}),
              ...(options.sessionAction ? { sessionAction: options.sessionAction } : {}),
            };
      void remote
        .show(payload)
        .catch(() => undefined)
        .finally(() => {
          pending.current -= 1;
          if (pending.current === 0) setOptimistic(undefined);
        });
    },
    [remote],
  );
  const openRoom = useCallback(
    (entry: RemoteGuestRoom, options: RemoteOpenOptions = {}) => {
      const { jump, sameTab, sessionId, sessionAction } = options;
      const sessionOpt =
        sessionId || sessionAction
          ? {
              ...(sessionId ? { sessionId } : {}),
              ...(sessionAction ? { sessionAction } : {}),
            }
          : undefined;
      const sessionTarget = sessionOpt
        ? {
            roomId: entry.room.id,
            ...(sessionId ? { sessionId } : {}),
            ...(sessionAction ? { action: sessionAction } : {}),
          }
        : undefined;
      const url = remoteRoomUrl(entry.origin, entry.room.id, sessionOpt);
      /** 桌面端打开这个地址；要跳到某一条或切子会话时一起交过去（老版本桌面端不认，只打开房间） */
      const openOnDesktop = (target: string) => {
        const jumpPayload = jump ? { roomId: entry.room.id, ...jump } : undefined;
        if (sessionTarget) return remote!.open(target, jumpPayload, sessionTarget);
        return jumpPayload ? remote!.open(target, jumpPayload) : remote!.open(target);
      };
      // 本机 Hive 记着的：先向本机 Hive 要一个带交接码的地址，对方页面凭它换回身份，不用再填名字
      if (entry.via === "hive" && guestApi) {
        const openViaHive = () =>
          sessionOpt
            ? guestApi.open(entry.origin, entry.room.id, sessionOpt)
            : guestApi.open(entry.origin, entry.room.id);
        if (!remote) {
          if (sameTab) {
            void openViaHive().then(
              (result) => window.location.assign(result.url),
              () => window.location.assign(url),
            );
            return;
          }
          // 浏览器：新标签页要在点的这一刻开（等地址回来再开会被拦），拿到地址再跳过去
          const tab = openPendingTab();
          void openViaHive().then(
            (result) => tab.navigate(result.url),
            () => tab.navigate(url),
          );
          return;
        }
        const show = remote.show
          ? {
              origin: entry.origin,
              roomId: entry.room.id,
              ...(sessionId ? { sessionId } : {}),
            }
          : undefined;
        if (show) {
          setOptimistic(show);
          if (sessionId)
            setPendingSession({ origin: entry.origin, roomId: entry.room.id, sessionId });
          else setPendingSession(undefined);
        }
        void openViaHive()
          .then(
            (result) => openOnDesktop(result.url),
            () => openOnDesktop(url),
          )
          .catch(() => undefined)
          .finally(() => {
            if (show && pending.current === 0) setOptimistic(undefined);
          });
        return;
      }
      if (!remote) return;
      if (!remote.show) {
        void openOnDesktop(url);
        return;
      }
      const target: RemoteShown = {
        origin: entry.origin,
        roomId: entry.room.id,
        ...(sessionId ? { sessionId } : {}),
      };
      // 开着单独的窗口：桌面端切到那个窗口，主窗口右边不动
      if (servers.find((server) => server.origin === entry.origin)?.window) {
        void remote.show({
          origin: target.origin,
          roomId: target.roomId,
          ...(jump ? jump : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(sessionAction ? { sessionAction } : {}),
        });
        return;
      }
      request(target, {
        ...(jump ? { jump } : {}),
        ...(sessionAction ? { sessionAction } : {}),
      });
    },
    [remote, request, servers, guestApi],
  );
  const showLocal = useCallback(() => {
    if (shown) request(null);
  }, [request, shown]);
  const openWindow = useCallback(
    (url: string) => {
      if (!remote) return;
      void (remote.openWindow ? remote.openWindow(url) : remote.open(url));
    },
    [remote],
  );
  /** 右键「在新窗口打开」：本机 Hive 记着的先要交接码 */
  const openEntryWindow = useCallback(
    (entry: RemoteGuestRoom) => {
      const url = remoteRoomUrl(entry.origin, entry.room.id);
      if (entry.via !== "hive" || !guestApi) return openWindow(url);
      void guestApi.open(entry.origin, entry.room.id).then(
        (result) => openWindow(result.url),
        () => openWindow(url),
      );
    },
    [guestApi, openWindow],
  );
  const forget = useCallback(
    async (origin: string) => {
      const hiveKnows = hive?.some((server) => server.origin === origin) === true;
      const desktopKnows = servers.some((server) => server.origin === origin);
      await Promise.all([
        desktopKnows ? remote?.remove(origin) : undefined,
        hiveKnows ? guestApi?.forget(origin) : undefined,
      ]);
      if (hiveKnows) hiveRefresh.current();
    },
    [hive, servers, remote, guestApi],
  );
  return {
    remote,
    // 桌面端的列表、本机 Hive 的列表都到了才算到齐（拉不到的当到了）
    ready: (!remote || listed) && (!guestApi || hive !== undefined),
    forget,
    canForget: Boolean(remote || guestApi),
    groups,
    guest,
    shown,
    openRoom,
    showLocal,
    openWindow,
    openEntryWindow,
    refreshJoins,
    hive,
    mentions,
    setPushMentions,
  };
}

/** 只有 Agent 在的那一行的菜单（菜单由 App 画：让它离线 / 重新上线、退出房间、在设置里查看） */
export type RemoteAgentRoomMenu = (
  event: ReactMouseEvent<HTMLElement>,
  row: RemoteAgentRoom,
  anchor?: HTMLElement,
) => void;

export type RemoteServerListProps = {
  state: RemoteServersState;
  /** 没给菜单时点了只有 Agent 在的房间：打开设置 → 这台电脑 → 带到别处的 Agent，定位到这一行 */
  openRemoteJoins?: ((joinId: string) => void) | undefined;
  /** 点一下、右键、长按只有 Agent 在的房间：弹出这一行的菜单 */
  onAgentMenu?: RemoteAgentRoomMenu | undefined;
  /** 这台设备能不能管本机（别的设备上登录的房主菜单项是灰的）：悬停说明跟着写；默认能 */
  canManage?: boolean | undefined;
};

/**
 * 最下面的「你的 Agent 在别人的服务器上」：只有你的 Agent 在的房间，按服务器分组；
 * 你进得去的都并进房间列表了，没有的不列
 */
export function RemoteServerList({
  state,
  openRemoteJoins,
  onAgentMenu,
  canManage = true,
}: RemoteServerListProps) {
  const groups = remoteAgentGroups(state.groups);
  const collapsed = useCollapsedRemoteServers();
  const now = useClock(groups.some((group) => group.stale !== undefined));
  if (!state.remote || groups.length === 0) return null;
  const title = t("你的 Agent 在别人的服务器上");
  return (
    <div className="remote-servers" role="group" aria-label={title}>
      <Tooltip content={t("这台电脑上的 Agent 被带进了别人的 Hive，你本人没进去的房间列在这里")}>
        <div className="remote-servers-title">{title}</div>
      </Tooltip>
      {groups.map((group) => (
        <RemoteServerSection
          key={group.origin}
          group={group}
          now={now}
          collapsed={collapsed.isCollapsed(group.origin)}
          onToggle={() => collapsed.toggle(group.origin)}
          forget={group.known ? () => void state.forget(group.origin) : undefined}
          openRemoteJoins={openRemoteJoins}
          onAgentMenu={onAgentMenu}
          canManage={canManage}
        />
      ))}
    </div>
  );
}

function RemoteServerSection({
  group,
  now,
  collapsed,
  onToggle,
  forget,
  openRemoteJoins,
  onAgentMenu,
  canManage,
}: {
  group: RemoteServerGroup;
  now: number;
  collapsed: boolean;
  onToggle: () => void;
  /** 桌面端记着的服务器才能忘掉；只有 Agent 在的不在桌面端的列表里 */
  forget: (() => void) | undefined;
  openRemoteJoins: RemoteServerListProps["openRemoteJoins"];
  onAgentMenu: RemoteServerListProps["onAgentMenu"];
  canManage: boolean;
}) {
  const listId = useId();
  const [confirm, setConfirm] = useState(false);
  const removeRef = useRef<HTMLButtonElement>(null);
  const wasConfirm = useRef(false);
  // 「取消」以后焦点回到忘掉那个按钮上（第一次挂载时不抢焦点；忘掉了整组都没了，就什么都不做）
  useEffect(() => {
    if (confirm) {
      wasConfirm.current = true;
      return;
    }
    if (!wasConfirm.current) return;
    wasConfirm.current = false;
    removeRef.current?.focus({ preventScroll: true });
  }, [confirm]);
  const staleText = group.stale ? reportedTimeText(group.reportedAt, now) : undefined;
  const staleTitle = staleReason(group.stale);
  const name = t("{0}，{1} 个房间只有你的 Agent 在", { 0: group.name, 1: group.agents.length });
  // 组头悬停说清这是哪儿：地址，本机端口再说一句一般是转到别的电脑的隧道
  const where = loopbackPort(group.host)
    ? t("{0} 是这台电脑上的端口，一般是转到别的电脑上的 Hive（比如 SSH 隧道）", { 0: group.host })
    : group.name === group.host
      ? undefined
      : group.host;
  const openDot = group.window ? (
    <span className="remote-server-open-dot" role="img" aria-label={t("窗口已打开")} />
  ) : undefined;
  return (
    <div
      className={`remote-server-group ${collapsed ? "collapsed" : ""}`}
      role="group"
      aria-label={group.name}
      data-origin={group.origin}
    >
      <div className="remote-server-head">
        <Pressable
          className="remote-server-toggle"
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={name}
          onClick={onToggle}
        >
          <span className="room-group-chevron" aria-hidden="true">
            <Chevron />
          </span>
          <span className="remote-server-title" aria-hidden="true">
            <Icon name="external" size={12} />
            <Tooltip content={where}>
              <span className="remote-server-name">{group.name}</span>
            </Tooltip>
            {openDot}
            {staleText && staleTitle ? (
              <Tooltip content={staleTitle}>
                <span className="remote-server-stale">
                  <Icon name="clock" size={11} />
                  {staleText}
                </span>
              </Tooltip>
            ) : (
              <span className="panel-meta">{group.agents.length}</span>
            )}
          </span>
        </Pressable>
        {forget &&
          (confirm ? (
            <span className="remote-server-confirm">
              <Button size="sm" onClick={() => setConfirm(false)}>
                {t("取消")}
              </Button>
              <Button size="sm" variant="danger" onClick={forget}>
                {t("忘掉")}
              </Button>
            </span>
          ) : (
            <IconButton
              ref={removeRef}
              className="remote-server-remove"
              label={t("忘掉 {0}（关掉窗口，清掉在那里的访客身份）", { 0: group.host })}
              onClick={() => setConfirm(true)}
            >
              <Icon name="close" size={13} />
            </IconButton>
          ))}
      </div>
      <div id={listId} className="remote-server-rooms">
        {collapsed
          ? null
          : group.agents.map((row) => (
              <RemoteAgentRoomRow
                key={row.key}
                row={row}
                canManage={canManage}
                onMenu={onAgentMenu}
                onOpen={openRemoteJoins ? () => openRemoteJoins(row.agents[0]!.id) : undefined}
              />
            ))}
      </div>
    </div>
  );
}

function readRemoteSessionPins(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storedRemoteSessionPinsKey) ?? "[]");
    return new Set(
      Array.isArray(parsed) ? (parsed as unknown[]).filter((item) => typeof item === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/** 侧栏远程房间子会话的置顶列表（按 `${origin}#${sessionId}` 隔离存储，不与本机房间置顶混用） */
export function useRemoteSessionPins() {
  const [pins, setPins] = useState<Set<string>>(readRemoteSessionPins);
  const toggle = useCallback((origin: string, sessionId: string) => {
    const key = `${origin}#${sessionId}`;
    setPins((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(storedRemoteSessionPinsKey, JSON.stringify([...next]));
      } catch {
        // 存不上只影响刷新后的置顶状态
      }
      return next;
    });
  }, []);
  const pinsFor = useCallback(
    (origin: string): ReadonlySet<string> => {
      const prefix = `${origin}#`;
      const out = new Set<string>();
      for (const key of pins) {
        if (key.startsWith(prefix)) out.add(key.slice(prefix.length));
      }
      return out;
    },
    [pins],
  );
  return { pinsFor, toggle };
}

/**
 * 房间列表里别人的房间：和本机房间行一样高、同一套标记；对方房间开启了子会话时，复用左侧 20px 展开箭头与
 * `.session-branch` 缩进折叠树（支持主对话/子会话切换、状态、未读、置顶与「查看全部会话」，访客不展示归档和删除）。
 * 名字右边一个 ↗ 小图标表示这是别人的房间，对方 Hive 的名字和地址在悬停里；列表里另有同名的房间时图标后才写短服务器名。
 * 对方页面没打开、或页面没汇报时图标后带个小时钟，显示的是上次记下的数；对方开着单独的窗口、窗口里正开着这个房间时带个小圆点。
 * 你带进来的 Agent 也在这个房间时不另占一行：都在线就什么都不显示，有不在线的在右边放一个小而淡的头像带状态点。
 */
export function RemoteRoomRow({
  entry,
  active = false,
  activeSessionId,
  expanded: expandedProp,
  onToggleExpand,
  pinnedSessions,
  onTogglePinSession,
  inWindow = false,
  showServer = false,
  canManage = true,
  onOpen,
  onMenu,
}: {
  entry: RemoteGuestRoom;
  /** 主窗口右边正显示着这个房间 */
  active?: boolean;
  /** 正显示这个房间时的当前会话 ID（"main" 或子会话 UUID） */
  activeSessionId?: string | undefined;
  /** 是否展开子会话树；省略时由组件按「当前打开的房间默认展开」管理 */
  expanded?: boolean | undefined;
  onToggleExpand?: (() => void) | undefined;
  /** 当前服务器上已置顶的子会话 ID 集合 */
  pinnedSessions?: ReadonlySet<string> | undefined;
  onTogglePinSession?: ((sessionId: string) => void) | undefined;
  /** 点了会在单独的窗口里打开（老版本桌面端，或开着单独的窗口） */
  inWindow?: boolean;
  /** 列表里另有同名的房间（见 sidebar-remote-rooms 的 remoteNameClashes）：图标后写短服务器名才分得清 */
  showServer?: boolean | undefined;
  /** 这台设备能不能管本机：你的 Agent 不在线时那个小标记的悬停说明跟着写（管不了的只能去设置里看）；默认能 */
  canManage?: boolean | undefined;
  onOpen: (entry: RemoteGuestRoom, options?: RemoteOpenOptions) => void;
  /** 右键、触屏的「⋯」和长按打开的菜单（菜单由 App 画：在新窗口打开、你的 Agent、忘掉这个服务器） */
  onMenu:
    | ((event: ReactMouseEvent<HTMLElement>, entry: RemoteGuestRoom, anchor?: HTMLElement) => void)
    | undefined;
}) {
  const longPress = useLongPress();
  const now = useClock(entry.stale !== undefined);
  const { room } = entry;
  const [localExpanded, setLocalExpanded] = useState<boolean>();
  const [localPins, setLocalPins] = useState<Set<string>>(() => new Set());
  const marks = [
    room.attention ? t("{0} 个任务需要处理", { 0: room.attention }) : undefined,
    room.mention ? t("有人 @ 你") : undefined,
    room.unread ? t("有未读消息") : undefined,
    room.running ? t("{0} 个任务进行中", { 0: room.running }) : undefined,
  ].filter((part): part is string => Boolean(part));
  // 本机 Hive 记的身份到期、被移出了：点开只会到对方的「需要邀请」页，改为弹出菜单（重新加入、忘掉）
  const ended = entry.via === "hive" && entry.hiveStatus === "ended";
  const hasSessions = !ended && !!room.sessions?.length;
  const expanded = hasSessions && (expandedProp ?? localExpanded ?? active);
  const currentSession = active
    ? (activeSessionId ?? room.sessions?.find((session) => session.current)?.id ?? "main")
    : undefined;
  const rowActive =
    active && !expanded && (!hasSessions || !currentSession || currentSession === "main");
  const open = ended
    ? t("你在那边的访客身份已到期或被移出")
    : inWindow
      ? t("在单独的窗口里打开 # {0}", { 0: room.name })
      : t("打开 # {0}", { 0: room.name });
  const reason = staleReason(entry.stale, entry);
  const server = serverLabel(entry);
  // 图标的悬停提示：在谁的 Hive 上；显示的是旧的数时说清原因和是什么时候的
  const tag = [server, ...(reason ? [reason, reportedTimeText(entry.reportedAt, now)] : [])].join(
    t("，"),
  );
  const showing = Boolean(entry.window && room.current);
  const agents = entry.agents ?? [];
  // 你的 Agent 是谁写在悬停和读屏的名字里，只有不在线的才写状态
  const yours = agents.length
    ? t("你的 Agent：{0} 在这个房间里", { 0: agentNames(agents) })
    : undefined;
  const away = agents.filter((join) => join.status !== "online");
  const awayText = away.length ? awayHint(away, canManage) : undefined;
  const where = t("在 {0} 上", { 0: server });
  const toggleExpand = () => {
    if (onToggleExpand) onToggleExpand();
    else setLocalExpanded((current) => !(current ?? active));
  };
  const pins = pinnedSessions ?? localPins;
  const pinSession = (sessionId: string) => {
    if (onTogglePinSession) {
      onTogglePinSession(sessionId);
      return;
    }
    setLocalPins((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };
  const directory = useMemo<SessionDirectory | undefined>(() => {
    if (!hasSessions || !room.sessions) return undefined;
    const summary: RoomSummary = {
      id: room.id,
      name: room.name,
      createdAt: "",
      latestSeq: 0,
      onlineCount: 0,
      sessions: room.sessions.map((item) => ({
        id: item.id,
        title: item.title,
        archived: item.archived,
        firstSeq: item.firstSeq,
        latestSeq: item.latestSeq,
        unreadSeq: item.unread ? 1 : 0,
      })),
    };
    const status = new Map<string, SessionStatus>();
    for (const item of room.sessions) {
      if (item.status) status.set(sessionReadKey(room.id, item.id), sessionStatusView(item.status));
    }
    return {
      room: summary,
      readSeqs: {},
      status,
      pins,
      current: currentSession,
      select: (id) => {
        if (id !== "main" && expandedProp === undefined) setLocalExpanded(true);
        onOpen(entry, { sessionId: id });
      },
      // 访客不展示房主专属的归档和删除
      canManage: false,
      canCreate: false,
      pin: pinSession,
      write: async () => "",
    };
  }, [hasSessions, room, pins, currentSession, expandedProp, onOpen, entry]);
  return (
    <div
      className={`room-item remote-room ${rowActive ? "active" : ""} ${ended ? "ended" : ""}`}
      data-origin={entry.origin}
      data-room={room.id}
      {...longPress}
      onPointerDown={(event) => {
        if (
          (event.target as Element).closest(
            ".session-branch,.session-expand,.room-item-actions,.room-item-more",
          )
        )
          return;
        longPress.onPointerDown(event);
      }}
      onContextMenu={(event) => onMenu?.(event, entry)}
    >
      <div className="room-item-row">
        {hasSessions && (
          <IconButton
            size="sm"
            className="session-expand"
            label={
              expanded
                ? t("收起 {0} 的会话", { 0: room.name })
                : t("展开 {0} 的会话", { 0: room.name })
            }
            aria-expanded={expanded}
            onClick={toggleExpand}
          >
            <SessionChevron />
          </IconButton>
        )}
        {/* 悬停分行写：打开哪个房间；在谁的 Hive 上；有什么标记；你的 Agent */}
        <Tooltip
          content={[open, where, marks.join(t("，")), yours ?? ""].filter(Boolean).join("\n")}
        >
          <Pressable
            className="room-item-main"
            aria-current={rowActive}
            aria-label={[
              `# ${room.name}`,
              server,
              ...(showing ? [t("窗口已打开")] : []),
              ...(ended ? [t("访客身份已到期")] : []),
              ...marks,
              ...(yours ? [yours] : []),
            ].join(t("，"))}
            {...(ended && onMenu ? { "aria-haspopup": "menu" as const } : {})}
            onClick={(event) =>
              ended && onMenu
                ? onMenu(event, entry, event.currentTarget)
                : hasSessions
                  ? onOpen(entry, { sessionId: "main" })
                  : onOpen(entry)
            }
          >
            <span className="room-item-label">
              <span className="room-item-title">
                <span className="room-item-name"># {room.name}</span>
                <Tooltip content={tag}>
                  <span
                    className={`room-item-remote ${showServer ? "named" : ""}`}
                    role="img"
                    aria-label={tag}
                    {...(entry.stale ? { "data-stale": entry.stale } : {})}
                  >
                    <Icon name="external" size={12} />
                    {showServer && (
                      <span className="room-item-remote-name" aria-hidden="true">
                        {shortServerName(entry)}
                      </span>
                    )}
                    {showing && <span className="remote-server-open-dot" aria-hidden="true" />}
                    {reason && <Icon name="clock" size={11} />}
                  </span>
                </Tooltip>
              </span>
            </span>
            {awayText && (
              <Tooltip content={awayText}>
                <span
                  className={`room-agents-away local-agent ${away.some((join) => join.status === "stopped") ? agentDotClass.stopped : agentDotClass.connecting}`}
                  role="img"
                  aria-label={awayText}
                >
                  <span className="room-agents-away-avatar" aria-hidden="true">
                    <AgentGlyph join={away[0]!} />
                    <span className="local-agent-dot" />
                  </span>
                  {away.length > 1 && (
                    <span className="room-agents-away-count" aria-hidden="true">
                      {away.length}
                    </span>
                  )}
                </span>
              </Tooltip>
            )}
            {room.running > 0 && (
              <span className="room-task running" aria-hidden="true">
                <span className="room-task-spinner" />
                {room.running > 1 && room.running}
              </span>
            )}
            {room.attention > 0 && (
              <span className="room-task attention" aria-hidden="true">
                {room.attention > 99 ? "99+" : room.attention}
              </span>
            )}
            {room.mention && <span className="room-task mention">@</span>}
            {room.unread && <span className="room-unread" aria-hidden="true" />}
          </Pressable>
        </Tooltip>
        {hasSessions && (
          <div className="room-item-actions" data-no-long-press="">
            <IconButton
              size="sm"
              className="session-add"
              label={t("在 {0} 新建子会话", { 0: room.name })}
              aria-haspopup="dialog"
              onClick={() => onOpen(entry, { sessionAction: "create" })}
            >
              <Icon name="plus" size={14} />
            </IconButton>
          </div>
        )}
        {/* 触屏没有右键：和本机房间行一样给一个「⋯」打开同一份菜单 */}
        {onMenu && (
          <IconButton
            className="room-item-more"
            label={t("{0} 房间的更多操作", { 0: room.name })}
            tooltip={false}
            aria-haspopup="menu"
            onClick={(event) => onMenu(event, entry, event.currentTarget)}
          >
            <Icon name="more" size={16} />
          </IconButton>
        )}
      </div>
      {expanded && directory && (
        <SessionBranch directory={directory} open={() => onOpen(entry, { sessionAction: "all" })} />
      )}
    </div>
  );
}

/** 对方 Hive 是谁：有名字写「名字（地址）」，没有就是地址 */
function serverLabel(entry: Pick<RemoteGuestRoom, "serverName" | "host">): string {
  return entry.serverName === entry.host
    ? entry.host
    : t("{0}（{1}）", { 0: entry.serverName, 1: entry.host });
}

/** SuperHive 默认的端口：只有地址的服务器，同名时图标后写的短名字去掉它 */
const DEFAULT_HIVE_PORT = ":8787";

/**
 * 同名房间时图标后写的短服务器名：对方 Hive 有名字写名字；只有地址时去掉默认端口（10.253.210.185:8787 → 10.253.210.185），
 * 换了端口的留着。还是太长就由样式截断，全名在悬停里
 */
function shortServerName(entry: Pick<RemoteGuestRoom, "serverName" | "host">): string {
  if (entry.serverName !== entry.host) return entry.serverName;
  return entry.host.endsWith(DEFAULT_HIVE_PORT)
    ? entry.host.slice(0, -DEFAULT_HIVE_PORT.length)
    : entry.host;
}

/** 几个 Agent 的名字：在线的只写名字，不在线的后面括上状态 */
function agentNames(agents: readonly RemoteJoin[]): string {
  return agents
    .map((join) =>
      join.status === "online"
        ? join.name
        : t("{0}（{1}）", { 0: join.name, 1: statusText(join.status) }),
    )
    .join(t("、"));
}

/** 你带进来的 Agent 有不在线的：右边那个小标记的悬停说明——谁、怎么了、右键能做什么（和菜单里给的项一致） */
function awayHint(away: readonly RemoteJoin[], canManage: boolean): string {
  const names = (list: readonly RemoteJoin[]) => list.map((join) => join.name).join(t("、"));
  const stopped = away.filter((join) => join.status === "stopped");
  const connecting = away.filter((join) => join.status === "connecting");
  const restartable = stopped.filter((join) => join.canRestart);
  const action = !stopped.length
    ? undefined
    : !canManage
      ? t("这台设备管不了，右键可以到设置里看")
      : restartable.length > 1
        ? t("右键可以让它们重新上线")
        : restartable.length
          ? t("右键可以让它重新上线")
          : t("右键可以让它退出房间");
  return [
    stopped.length ? t("你带进来的 {0} 离线了", { 0: names(stopped) }) : undefined,
    connecting.length
      ? stopped.length
        ? t("{0} 正在连接", { 0: names(connecting) })
        : t("你带进来的 {0} 正在连接", { 0: names(connecting) })
      : undefined,
    action,
  ]
    .filter((part): part is string => Boolean(part))
    .join(t("，"));
}

/** Agent 的小头像：认得出运行时用它的标识，认不出用人形图标 */
function AgentGlyph({ join }: { join: RemoteJoin }) {
  const logo = providerLogoName(join.runtime);
  return logo ? <ProviderLogo provider={logo} /> : <Icon name="user" size={10} />;
}

/**
 * 只有你的 Agent 在的房间，房间名下面一行写哪几个 Agent：在线的只写点和名字，不在线的才写状态。
 * 几个 Agent 一行放不下时不把每个名字都截成「boo…」，改写「rd-bee 等 3 个」（挑不在线的那个出来写），全部名字在这一行的悬停里
 */
function AgentLine({ agents }: { agents: readonly RemoteJoin[] }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [summary, setSummary] = useState(false);
  /** 整排写下要多宽：缩写以后侧栏拉宽到放得下时换回整排 */
  const needed = useRef(0);
  const signature = agents.map((join) => `${join.id}:${join.name}:${join.status}`).join("|");
  const many = agents.length > 1;
  // 换了 Agent、状态变了：先按整排画出来再量
  useLayoutEffect(() => {
    setSummary(false);
    needed.current = 0;
  }, [signature]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !many) return;
    const check = () => {
      if (!summary) {
        if (element.scrollWidth > element.clientWidth) {
          needed.current = element.scrollWidth;
          setSummary(true);
        }
      } else if (element.clientWidth >= needed.current) setSummary(false);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [summary, signature, many]);
  if (summary) {
    const lead =
      agents.find((join) => join.status === "stopped") ??
      agents.find((join) => join.status === "connecting") ??
      agents[0]!;
    const offline = agents.filter((join) => join.status === "stopped").length;
    const connecting = agents.filter((join) => join.status === "connecting").length;
    const status = [
      offline ? t("{0} 个离线", { 0: offline }) : undefined,
      connecting ? t("{0} 个连接中", { 0: connecting }) : undefined,
    ].filter((part): part is string => Boolean(part));
    return (
      <span ref={ref} className="remote-agents summary">
        <span className={`remote-agent local-agent ${agentDotClass[lead.status]}`}>
          <span className="local-agent-dot" aria-hidden="true" />
          <span className="remote-agent-name">
            {t("{0} 等 {1} 个", { 0: lead.name, 1: agents.length })}
          </span>
          {status.length > 0 && <span className="remote-agent-status">{status.join(t("、"))}</span>}
        </span>
      </span>
    );
  }
  return (
    <span ref={ref} className={`remote-agents ${many ? "full" : ""}`}>
      {agents.map((join) => (
        <span key={join.id} className={`remote-agent local-agent ${agentDotClass[join.status]}`}>
          <span className="local-agent-dot" aria-hidden="true" />
          <span className="remote-agent-name">{join.name}</span>
          {join.status !== "online" && (
            <span className="remote-agent-status">{statusText(join.status)}</span>
          )}
        </span>
      ))}
    </span>
  );
}

/**
 * 只有你的 Agent 在的房间：房间名下面一行写哪个 Agent（见 AgentLine）。
 * 点一下在这一行下面弹出菜单（让它离线 / 重新上线、退出房间、在设置里查看），右键、长按弹出同一份；
 * 没有菜单时点一下打开设置里那一行
 */
function RemoteAgentRoomRow({
  row,
  canManage,
  onMenu,
  onOpen,
}: {
  row: RemoteAgentRoom;
  canManage: boolean;
  onMenu: RemoteAgentRoomMenu | undefined;
  onOpen: (() => void) | undefined;
}) {
  const longPress = useLongPress();
  const title = row.roomId ? `# ${row.roomId}` : t("所有房间");
  const agents = row.agents
    .map((join) => `${join.name} · ${statusText(join.status)}`)
    .join(t("、"));
  // 都离线时说明里已经写了「现在离线」，名字后面不再一个个括上
  const names = row.agents.every((join) => join.status === "stopped")
    ? row.agents.map((join) => join.name).join(t("、"))
    : agentNames(row.agents);
  const hint = agentRoomHint(row, names, Boolean(onMenu), canManage);
  return (
    <Tooltip content={hint}>
      <div
        className="room-item remote-agent-room"
        data-room={row.roomId ?? "*"}
        {...(onMenu ? longPress : {})}
        onContextMenu={onMenu ? (event) => onMenu(event, row) : undefined}
      >
        <Pressable
          className="room-item-main"
          aria-label={[title, agents, onMenu ? t("更多操作") : t("打开设置")].join(t("，"))}
          aria-haspopup={onMenu ? "menu" : "dialog"}
          onClick={onMenu ? (event) => onMenu(event, row, event.currentTarget) : onOpen}
        >
          <span className="room-item-label">
            <span className="room-item-title">
              <span className="room-item-name">{title}</span>
            </span>
            <AgentLine agents={row.agents} />
          </span>
        </Pressable>
      </div>
    </Tooltip>
  );
}

/** 那一行的悬停说明：点了菜单里能做什么跟着状态写（和 remoteAgentRoomMenu 给的项一致） */
function agentRoomHint(
  row: RemoteAgentRoom,
  names: string,
  menu: boolean,
  canManage: boolean,
): string {
  if (!menu)
    return t("你的 {0} 在这个房间里，你本人没进去。点一下到设置里看它、让它离线", { 0: names });
  if (!canManage)
    return t("你的 {0} 在这个房间里，你本人没进去。这台设备管不了它，点一下可以到设置里看它", {
      0: names,
    });
  if (row.agents.some((join) => join.status !== "stopped"))
    return t("你的 {0} 在这个房间里，你本人没进去。点一下可以让它离线、退出房间", { 0: names });
  if (row.agents.some((join) => join.canRestart))
    return t("你的 {0} 在这个房间里，现在离线，你本人没进去。点一下可以让它重新上线、退出房间", {
      0: names,
    });
  return t("你的 {0} 在这个房间里，现在离线，你本人没进去。点一下可以让它退出房间", { 0: names });
}

/** 127.0.0.1、localhost 这类本机地址：带进去的服务器其实在别处，中间隔着端口转发 */
function loopbackPort(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127\./.test(name);
}

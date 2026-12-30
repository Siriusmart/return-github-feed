import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./styles/remote-native-room.css";
import type { RemoteSource, RoomSummary } from "@superhive/protocol";
import { t } from "./i18n";
import { messageTimeLabel } from "./message-time";
import type { TimeFormat } from "./app-storage";
import { Button } from "./button";
import type { RemoteRoute } from "./rooms";
import {
  loadRemoteSource,
  remoteEnded,
  remoteExpiryText,
  remoteRoomBase,
  remoteSourceId,
  type RemoteRoomSource,
} from "./remote-room-source";
import {
  RoomWorkspace,
  useRoomWorkspace,
  type RoomSource,
  type RoomWorkspaceOptions,
  type RoomWorkspaceProps,
} from "./room-workspace";
import { useRoomConnection, type GlobalEvents } from "./use-room-connection";
import { useRoomData } from "./use-room-data";
import { hiveLabel } from "./remote-mentions-model";

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/**
 * 用本机界面画的别人的房间（第一步只能看，docs/research/remote-rooms-native-ui.md「块 E」）。
 *
 * - 来源：本机 Hive 的 /remote/编号/source、/api/meta、/api/access（remote-room-source.ts，页面里记住）；
 * - 数据：自己的一份 useRoomData（缓存按「来源 + 房间」记），打开过的房间切回来马上显示，再补新的；
 * - 实时：另开一条 useRoomConnection({ scope: "room" }) 连 /remote/编号/ws，只在显示时连着，
 *   本机那条照旧连着、全局事件还从它来；
 * - App 第一次打开别人的房间后就一直挂着它（active 为 false 时不画、不连），数据留在页面里。
 */
export type RemoteRoomHostProps = {
  route: RemoteRoute;
  /** 正显示着：不显示时断开实时连接、什么都不画，已经拉到的留着 */
  active: boolean;
  /** 本机 Hive 的地址（serverBase） */
  localBase: string;
  /** 本机房主凭据（LocalAgentsState.remoteToken）：/remote 只认它 */
  token: string | undefined;
  /** 侧栏里这台的名字；没有时用对方 Hive 的名字或地址 */
  serverName?: string | undefined;
  /** 房间名（侧栏里记的）；没有就是房间 ID */
  roomName?: string | undefined;
  /** 「在对方页面打开」 */
  openOnPeer: (target: { origin: string; roomId: string }) => void;
  /** 身份结束时：「用新的邀请链接重新加入…」 */
  rejoin?: () => void;
  /** 侧栏里这台的状态（本机 Hive 记的）：从「身份结束」变回来（用新的邀请链接重新加入了）时重新打开 */
  hiveStatus?: string | undefined;
  options: Omit<
    RoomWorkspaceOptions,
    "source" | "room" | "currentRoomId" | "currentRoom" | "setError"
  >;
  view: Omit<
    RoomWorkspaceProps,
    | "workspace"
    | "remoteView"
    | "progressOverview"
    | "error"
    | "setError"
    | "connectionState"
    | "loadingStatus"
    | "showNotificationPrompt"
    | "worktreeNotices"
    | "setWorktreeNotices"
    | "openProgressOverview"
    | "openMemberMenu"
    | "openSenderMenu"
  >;
};

/** 这台对方现在的情况：不是 ok 的在房间顶上放一条 */
type RemoteStatus =
  | { kind: "ok" }
  /** 本机这台开的连接超过 4 条，本机 Hive 断了最早的（4409）：点一下继续 */
  | { kind: "paused" }
  /** 访客身份结束（4401、/api/access 回 none、SESSION_*） */
  | { kind: "ended" }
  /** 打不开（编号不对、不是房主……）：只写原因 */
  | { kind: "failed"; message: string };

const noop = () => undefined;
const quietGlobals: GlobalEvents = {
  onInvocation: noop,
  onSchedule: noop,
  onWhiteboard: noop,
  onRoomActivity: noop,
  onRoomDeleted: noop,
  onReadState: noop,
  onSnapshot: noop,
};

function placeholderRemote(key: string): RemoteSource {
  return { key, origin: "", username: "", tier: "basic", features: [] };
}

/** 黄条上「下面是 几点 以前的消息」：照设置里的 12/24 小时制，不是今天的带上日子 */
function clockText(at: number, timeFormat: TimeFormat): string {
  return messageTimeLabel(new Date(at).toISOString(), {
    now: new Date(),
    timeFormat,
    inSentence: true,
  });
}

export function RemoteRoomHost({
  route,
  active,
  localBase,
  token,
  serverName,
  roomName,
  openOnPeer,
  rejoin,
  hiveStatus,
  options,
  view,
}: RemoteRoomHostProps) {
  // 显示的是哪个房间：换房间时先 enterRoom（记下当前的、换上要去的缓存），再换过去
  const [shown, setShown] = useState(route);
  const key = shown.key;
  const base = remoteRoomBase(localBase, key);

  // ---- 来源 ----
  const [retryNonce, setRetryNonce] = useState(0);
  const [loaded, setLoaded] = useState<{
    key: string;
    source?: RemoteRoomSource;
    error?: unknown;
  }>();
  const refreshNext = useRef(false);
  useEffect(() => {
    if (!active || !token) return;
    let alive = true;
    const refresh = refreshNext.current;
    refreshNext.current = false;
    loadRemoteSource(localBase, token, key, { refresh }).then(
      (source) => alive && setLoaded({ key, source }),
      (error: unknown) => alive && setLoaded({ key, error }),
    );
    return () => {
      alive = false;
    };
  }, [active, token, localBase, key, retryNonce]);
  const info = loaded?.key === key ? loaded.source : undefined;
  const loadError = loaded?.key === key ? loaded.error : undefined;

  const source = useMemo<RoomSource>(
    () => ({
      id: remoteSourceId(key),
      base,
      authToken: token,
      meta: info?.meta,
      self: { username: info?.remote.username ?? "", isOwner: false, guest: info?.guest },
      readOnly: true,
      remote: info?.remote ?? placeholderRemote(key),
    }),
    [key, base, token, info],
  );

  // ---- 房间数据和工作区 ----
  const [error, setError] = useState<string>();
  const [connectionState, setConnectionState] = useState<"connecting" | "online" | "offline">(
    "connecting",
  );
  const room = useRoomData({
    base,
    authToken: token,
    currentRoomId: shown.roomId,
    sourceId: source.id,
  });
  const currentRoom = useMemo<RoomSummary>(
    () => ({
      id: shown.roomId,
      name: roomName ?? shown.roomId,
      createdAt: new Date(0).toISOString(),
      latestSeq: 0,
      onlineCount: 0,
    }),
    [shown.roomId, roomName],
  );
  const workspace = useRoomWorkspace({
    ...options,
    active,
    source,
    room,
    currentRoomId: shown.roomId,
    currentRoom,
    setError,
  });

  // 换房间、换服务器：渲染里就换（和 App 的 switchRoom 一样先 enterRoom 再换），不先画一帧旧房间的
  const enteringRef = useRef(`${route.key}/${route.roomId}`);
  const target = `${route.key}/${route.roomId}`;
  if (enteringRef.current !== target) {
    enteringRef.current = target;
    workspace.enterRoom(route.roomId, remoteSourceId(route.key));
    setShown(route);
  }

  // 提醒、飞书卡片点进来的：换到那个房间、消息到了以后跳到那一条（每次打开只跳一次，切走再切回来不再跳）
  const jumpedRef = useRef<RemoteRoute | undefined>(undefined);
  const { setCrossRoomJump } = workspace.jump;
  useEffect(() => {
    if (!active || !route.messageId || jumpedRef.current === route) return;
    jumpedRef.current = route;
    setCrossRoomJump({
      roomId: route.roomId,
      messageId: route.messageId,
      ...(route.messageSeq === undefined ? {} : { messageSeq: route.messageSeq }),
    });
  }, [active, route, setCrossRoomJump]);

  // ---- 状态：暂停、身份结束、被移出 ----
  const [status, setStatus] = useState<RemoteStatus>({ kind: "ok" });
  /** 被移出、房间删了的那个房间（换了房间就不算） */
  const [goneRoom, setGoneRoom] = useState<string>();
  const gone = goneRoom === `${key}/${shown.roomId}`;
  useEffect(() => {
    setStatus((current) => (current.kind === "paused" ? current : { kind: "ok" }));
  }, [key]);
  const ended = status.kind === "ended" || (loadError !== undefined && remoteEnded(loadError));

  // ---- 实时连接：只在显示时连 ----
  const connectMeta = useMemo(
    () =>
      active && info && !gone && status.kind === "ok"
        ? { ...info.meta, retry: retryNonce }
        : undefined,
    [active, info, gone, status.kind, retryNonce],
  );
  const markGone = useCallback(() => setGoneRoom(`${key}/${shown.roomId}`), [key, shown.roomId]);
  const onClosed = useCallback(
    (code: number) => {
      if (code === 4401) setStatus({ kind: "ended" });
      else if (code === 4409) setStatus({ kind: "paused" });
      else if (code === 4400) markGone();
      else if (code === 4403 || code === 4404)
        setStatus({ kind: "failed", message: t("本机 Hive 不让打开这台的房间") });
      else return true;
      return false;
    },
    [markGone],
  );
  const onRemoteError = useCallback(
    (code: string, message: string) => {
      if (code === "REMOTE_ENDED") setStatus({ kind: "ended" });
      else if (code !== "REMOTE_UNREACHABLE" && code !== "REMOTE_TIMEOUT") setError(message);
    },
    [setError],
  );
  useRoomConnection({
    scope: "room",
    meta: connectMeta,
    username: source.self.username,
    authToken: token,
    base,
    currentRoomId: shown.roomId,
    room,
    refreshRooms: async () => undefined,
    // 对方把这个房间删了、归档了、把你移出了：不换房间、不说「已切换到」，就地写「你已经不在这个房间了」
    switchRoom: markGone,
    onRoomGone: markGone,
    upsertRoom: noop,
    removeRoom: noop,
    onAccessLost: () => setStatus({ kind: "ended" }),
    setConnectionState,
    setError,
    setArtifactsEpoch: workspace.setArtifactsEpoch,
    setPendingNewMessages: workspace.scroll.setPendingNewMessages,
    setRecallCandidateId: workspace.actions.setRecallCandidateId,
    setWorktreeNotices: noop,
    worktreeNoticeVersion: useRef(0),
    setPendingAnswers: workspace.actions.setPendingAnswers,
    notificationPreferencesRef: useRef({
      messageNotifications: "off" as const,
      notificationSound: false,
      presenceNotifications: false,
    }),
    slowOpsRef: useRef(undefined),
    pendingRef: workspace.pendingRef,
    setIncidentAttention: noop,
    onPluginsChanged: noop,
    attentionRef: useRef(undefined),
    globalEventsRef: useRef(quietGlobals),
    onRemoteError,
    onClosed,
  });

  // 上次连着是什么时候：黄条上写「下面是几点以前的消息」
  const [lastOnlineAt, setLastOnlineAt] = useState<number>();
  const wasOnline = useRef(false);
  useEffect(() => {
    if (connectionState === "online") wasOnline.current = true;
    else if (wasOnline.current) {
      wasOnline.current = false;
      setLastOnlineAt(Date.now());
    }
  }, [connectionState]);
  // 连不上的是哪一台：之后每次重试都先回到 connecting，接上之前一直算连不上，黄条不跟着闪；换到别的一台不算
  const [downKey, setDownKey] = useState<string>();
  if (connectionState === "offline" && downKey !== key) setDownKey(key);
  else if (connectionState === "online" && downKey !== undefined) setDownKey(undefined);
  const peerDown = downKey === key;

  // ---- 已读：看着、页面在前台时把最新的 seq 写回对方（和本机房间一样，攒一下再写） ----
  const latestSeq = workspace.roomViewOpen ? 0 : (room.messages.at(-1)?.seq ?? 0);
  const writtenRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (!active || !token || !info || !room.messagesLoaded || latestSeq === 0) return;
    if (document.visibilityState !== "visible") return;
    const roomKey = `${key}/${shown.roomId}`;
    if ((writtenRef.current.get(roomKey) ?? 0) >= latestSeq) return;
    const timer = window.setTimeout(() => {
      writtenRef.current.set(roomKey, latestSeq);
      void fetch(`${base}/api/read-state`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ rooms: { [shown.roomId]: latestSeq } }),
        keepalive: true,
      }).catch(() => writtenRef.current.delete(roomKey));
    }, 800);
    return () => window.clearTimeout(timer);
  }, [active, token, info, room.messagesLoaded, latestSeq, key, shown.roomId, base]);

  // ---- 打开到第一屏消息的耗时（开发版里看，验收 0.5 秒） ----
  const openedAt = useRef<{ target: string; at: number } | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    openedAt.current = { target, at: performance.now() };
    performance.mark?.("superhive:remote-room-open");
  }, [active, target]);
  useEffect(() => {
    const opened = openedAt.current;
    if (!active || !opened || opened.target !== target || !room.messagesLoaded) return;
    openedAt.current = undefined;
    performance.mark?.("superhive:remote-room-messages");
    try {
      performance.measure?.(
        "superhive:remote-room-first-messages",
        "superhive:remote-room-open",
        "superhive:remote-room-messages",
      );
    } catch {
      // 浏览器不支持就算了
    }
  }, [active, target, room.messagesLoaded]);

  const retry = useCallback(() => {
    refreshNext.current = loadError !== undefined;
    setStatus({ kind: "ok" });
    setError(undefined);
    setRetryNonce((value) => value + 1);
  }, [loadError]);

  // 重新加入了：身份结束的黄条收起，重新拿来源、连上（不然要切走再切回来才好）
  const lastHiveStatus = useRef(hiveStatus);
  useEffect(() => {
    const previous = lastHiveStatus.current;
    lastHiveStatus.current = hiveStatus;
    if (previous === "ended" && hiveStatus !== undefined && hiveStatus !== "ended") retry();
  }, [hiveStatus, retry]);

  // 侧栏里没有这台（刚忘掉）时：没起过名字的（默认的 SuperHive）写地址，和侧栏一样
  const hive =
    serverName ??
    (info ? hiveLabel(info.remote.hiveName, hostOf(info.remote.origin)) : undefined) ??
    t("对方");
  const peerOrigin = info?.remote.origin;
  const openPeer = useCallback(() => {
    if (peerOrigin) openOnPeer({ origin: peerOrigin, roomId: shown.roomId });
  }, [openOnPeer, peerOrigin, shown.roomId]);

  let banner: ReactNode;
  if (ended)
    banner = (
      <RemoteBanner text={t("你在 {0} 的访客身份已经结束", { 0: hive })}>
        {rejoin && (
          <Button size="sm" onClick={rejoin}>
            {t("用新的邀请链接重新加入…")}
          </Button>
        )}
      </RemoteBanner>
    );
  else if (status.kind === "failed") banner = <RemoteBanner text={status.message} />;
  else if (status.kind === "paused")
    banner = (
      <RemoteBanner text={t("已暂停实时更新")}>
        <Button size="sm" onClick={retry}>
          {t("点一下继续")}
        </Button>
      </RemoteBanner>
    );
  else if (loadError !== undefined || (peerDown && !gone)) {
    const since = lastOnlineAt ?? Date.parse(room.messages.at(-1)?.createdAt ?? "");
    banner = (
      <RemoteBanner
        text={
          room.messages.length > 0 && Number.isFinite(since)
            ? t("连不上 {0} 的 Hive，下面是 {1} 以前的消息", {
                0: hive,
                1: clockText(since, view.timeFormat),
              })
            : t("连不上 {0} 的 Hive", { 0: hive })
        }
      >
        <Button size="sm" onClick={retry}>
          {t("重试")}
        </Button>
      </RemoteBanner>
    );
  }

  const expiry = remoteExpiryText(info?.guest.expiresAt);
  const details = (
    <span className="chat-title-remote-details">
      <span>{t("地址：{0}", { 0: info?.remote.origin ?? "…" })}</span>
      <span>{t("你在那边叫：{0}", { 0: info?.remote.username ?? "…" })}</span>
      {expiry && <span>{t("到期：{0}", { 0: expiry })}</span>}
    </span>
  );
  const remoteView = {
    label: t("{0} 的 Hive · 访客", { 0: hive }),
    details,
    openOnPeer: openPeer,
    banner,
    gone,
  };

  if (!active) return null;
  return (
    <div className="remote-native-room" data-remote-key={key}>
      <RoomWorkspace
        {...view}
        workspace={workspace}
        remoteView={remoteView}
        error={error}
        setError={setError}
        connectionState={connectionState}
        loadingStatus={undefined}
        showNotificationPrompt={false}
        worktreeNotices={emptyNotices}
        setWorktreeNotices={noop}
        openProgressOverview={undefined}
        openMemberMenu={(event) => event.preventDefault()}
        openSenderMenu={noop}
      />
    </div>
  );
}

const emptyNotices = new Map<string, { batchId: string; count: number }>();

function RemoteBanner({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="remote-room-banner" role="status">
      <span>{text}</span>
      {children}
    </div>
  );
}

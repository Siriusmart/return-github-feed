import { sessionReadKey } from "@superhive/protocol";
import {
  SessionBranch,
  SessionChevron,
  SessionDialog,
  saveSession,
  type SessionDirectory,
  sessionStatuses,
  type SessionPanel,
} from "./room-sessions";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { confirmAction, ConfirmChoice, type ConfirmOptions } from "./confirm-dialog";
import { useDesktopTerminal } from "./terminal-dock";
import { useSlowOps } from "./slow-ops";
import { incidentAttentionForAgent, incidentsAvailable, useIncidents } from "./incidents-panel";
import { IncidentsDialog, type IncidentsTab } from "./incidents-dialog";
import { FeedbackDialog } from "./feedback-dialog";
import { contributionAgents, type FeedbackTarget } from "./feedback";
import { DiagnosticsContext, type DiagnosticsActions } from "./diagnostics-context";
import { sendContribution } from "./contribution-send";
import { installErrorReporter } from "./error-report";
import { WorkspaceRefsContext } from "./workspace-refs";
import { agentJoinsRoom } from "@superhive/protocol";
import type {
  AgentCliTool,
  Attachment,
  ChatMessage,
  FeedbackDiagnostics,
  Invocation,
  Incident,
  LocalAgent,
  MetaResponse,
  Participant,
  RemoteJoin,
  RoomSummary,
  WhiteboardEntry,
} from "@superhive/protocol";
import { localizeServerPayload, serverError } from "./server-text";
import { canCancelInvocation, guestCanStopTurn, invocationStatusLabel } from "./invocations";
import { SchedulesDialog } from "./schedules";
import { moveRoom } from "./room-reorder";
import { ActivityPanel, isInFlight, type ActivityView } from "./activity";
import { ProgressOverviewPanel, overviewCounts } from "./progress-overview";
import { buildGoToItems } from "./goto";
import { GoToPalette } from "./goto-palette";
import { matchShortcut, type ShortcutId } from "./shortcuts";
import { ShortcutsHelp } from "./shortcuts-help";
import {
  anchoredMenuPoint,
  ContextMenu,
  contextMenuPoint,
  type ContextMenuItem,
  type ContextMenuState,
} from "./context-menu";
import { isPortalBubble } from "./message-selection";
import { useLongPress } from "./long-press";
import { effectiveSendShortcut, useFingerTyping } from "./touch-input";
import { AttentionToasts, useAttention, type AttentionDelivery } from "./attention-alerts";
import { attentionLabels, concernsMe, nextAttention } from "./attention";
import { useFaviconBadge } from "./favicon-badge";
import {
  OnboardingGuide,
  finishOnboarding,
  finishOnboardingOnServer,
  markOnboardingIfNew,
  onboardingPending,
  type OnboardingStep,
} from "./onboarding";
import { useLocalAgents, type OwnerPasswordStatus } from "./local-agents";
import type { SelectableAgentProvider } from "./agent-name";
import { copyTextToClipboard } from "./clipboard";
import type { GuestAccess } from "./access-gate";
import {
  fetchAccess,
  guestRoomsOf,
  liveGuestAccess,
  setGuestAgentPaused,
  updateGuestPermissions,
} from "./access-api";
import { GuestAgentDialog, InviteDialog } from "./invite-dialog";
import { NearbyOfferCards, useNearbyOffers } from "./nearby";
import { JoinRemoteHost, openJoinDialog } from "./join-remote";
import { ImDialog } from "./im-dialog";
import { RoomFeishuTag } from "./feishu-logo";
import type { RoomRowStatus } from "./room-groups";
import { ConnectorsDialog, useConnectorIssues } from "./connectors-dialog";
import { MailReaderProvider } from "./mail-reader";
import { OwnerDevicesDialog } from "./owner-devices-dialog";
import { AgentIdentitySettings, identityValue } from "./agent-identity";
import {
  GuestMemberDialog,
  guestMemberMenuItems,
  type GuestMemberAction,
} from "./guest-member-dialog";
import { independentSession } from "./agent-profile";
import { AgentSettingsDialog, SettingsGlyph } from "./agent-settings-dialog";
import { RemoteAgentSettingsDialog } from "./remote-agent-settings-dialog";
import { RetryModelDialog } from "./model-picker";
import { AttachmentLocalOpenContext, FilePreview } from "./attachments";
import { listImConnections } from "./im-api";
import { resolveShareBase } from "./server-url";
import { ShareAddressContext, useShareAddressState } from "./share-address";
import { getLocalePreference, t, useLocale } from "./i18n";
import { usePanelWidths, type CollapsiblePanel } from "./panel-resizer";
import {
  draftStorageKey,
  storedUsernameKey,
  storedRoomKey,
  storedAutoSaveDraftKey,
  storedRichComposerKey,
  storedTimeFormatKey,
  storedMessageNotificationsKey,
  storedMessageNotificationsChosenKey,
  storedNotificationPromptDismissedKey,
  storedNotificationSoundKey,
  storedPresenceNotificationsKey,
  storedThemeKey,
  storedStatusBarKey,
  storedDensityKey,
  storedThreadWidthKey,
  storedMessageSizeKey,
  storedMembersCollapsedKey,
  storedRoomsCollapsedKey,
  storedReduceMotionKey,
  storedAttentionDeliveryKey,
  storedAttentionSoundKey,
  storedAttentionGroupKey,
  storedAttentionAgentKey,
  MessageNotificationMode,
  SendShortcut,
  SettingsTab,
  TimeFormat,
  ThemePreference,
  InterfaceDensity,
  ThreadWidth,
  MessageSize,
  MobilePanel,
  settingsTabs,
  storedSendShortcut,
  storedBoolean,
  storedChoice,
  storedMessageNotificationMode,
} from "./app-storage";
import {
  isRoomChanged,
  roomChangedError,
  roomRouteFromHash,
  initialRoomId,
  remoteRouteFromHash,
  remoteRouteHash,
  type RemoteRoute,
} from "./rooms";
import { useDesktopJump, useDesktopSession } from "./desktop-jump";
import { RemoteRoomHost } from "./remote-room-host";
import { BrowserNotificationPermission, browserNotificationPermission } from "./browser-notify";
import { systemNoticeSource } from "./system-notify";
import { AgentAccessMode, AgentSetupStep } from "./agent-setup";
import { trapTab } from "./app-dialog";
import { DragDotsGlyph, Icon } from "./app-icons";
import {
  RoomRunningMark,
  resolveRunningAgentLogo,
  runningTasksLabel,
  type RunningAgentItem,
} from "./room-running";
import { serverBase } from "./server-base";
import {
  lanBlocksSharing,
  revealLanSwitch,
  revealOwnerPassword,
  useDesktopLan,
} from "./host-settings";
import { LoginDialog } from "./login-dialog";
import { RoomDialog } from "./room-dialog";
import { cleanupSettings } from "./worktree-auto-cleanup";
import { isAutoLead, leadChoiceOf, leadPatchOf } from "./lead-agent";
import { SettingsDialog } from "./settings-dialog";
import { RuntimeHubDialog } from "./runtime-hub";
import { AgentSetupDialog } from "./agent-setup-dialog";
import { returnFocus, useReturnFocusOnClose } from "./focus-return";
import { RoomSidebar, type RoomGroupMenuTarget } from "./room-sidebar";
import { useRoomData } from "./use-room-data";
import { useRoomList } from "./use-room-list";
import { useRoomConnection, type GlobalEvents } from "./use-room-connection";
import { roomHasUnread, useReadState } from "./read-state";
import { TimeFormatContext } from "./message-time";
import { useActivityData } from "./use-activity-data";
import {
  announceBringAgent,
  announceSidebarToggle,
  useDesktopRoomsReport,
} from "./desktop-rooms-report";
import { useRemoteServers, type RemoteOpenOptions } from "./remote-servers-list";
import {
  RemoteMentionToasts,
  listedRemoteEntry,
  remoteMentionEntry,
  remoteMentionMenuItems,
  useRemoteMentionAlerts,
} from "./remote-mentions";
import { NATIVE_REMOTE_VIEW } from "./native-remote-view";
import {
  confirmLeaveRemoteJoin,
  remoteAgentRoomMenu,
  remoteJoinActionError,
  runRemoteJoinAction,
  type RemoteJoinActionKind,
} from "./remote-join-actions";
import { RemoteRoomFrame, remoteFrameLabel } from "./remote-room-frame";
import { CornerDock, type DockRect } from "./corner-dock";
import { embedMode, useEmbedHost } from "./embed-mode";
import { animateLayout } from "./ui-utils";
import {
  canOpenNatively,
  remoteRoomUrl,
  type RemoteAgentRoom,
  type RemoteGuestRoom,
} from "./remote-servers-model";
import { stopActivationKeys } from "./ui-utils";
import { Tooltip } from "./tooltip";
import { useAppLoadingStatus, useAppReady } from "./boot-splash";
import type { LoadingStatus } from "./loading-status";
import { Button, IconButton } from "./button";
import { StatusBar } from "./status-bar";
import { UpdateCorner } from "./update-corner";
import { useMainTour } from "./tour";
import { TelemetryNotice, configureTelemetryReporter, reportTelemetryLocale } from "./telemetry";
import { Pressable } from "./pressable";
import {
  LOCAL_SOURCE_ID,
  RoomWorkspace,
  useRoomWorkspace,
  type RoomSource,
} from "./room-workspace";

/** 房主页面核对「可清理任务目录」提醒数量的间隔，见下面的 useEffect */
const WORKTREE_NOTICE_POLL_MS = 60_000;

// 同名手动接入时成员 ID 也会复用，必须有服务端核实的这次接入版本。
function matchesLocalMember(
  member: Participant | undefined,
  agent: LocalAgent,
  roomId: string,
): member is Participant & { managedRevision: string } {
  return (
    member?.roomId === roomId &&
    member.type === "agent" &&
    !!member.managedRevision &&
    !member.access &&
    !member.hidden &&
    !member.roomBlocked &&
    member.provider === agent.provider &&
    member.username.toLocaleLowerCase() === agent.name.toLocaleLowerCase() &&
    agentJoinsRoom(agent.roomScope, roomId) &&
    (member.status === "offline" || agent.status === "running")
  );
}

type MemberRemoval = {
  agent: LocalAgent;
  member: Participant & { managedRevision: string };
  trigger: HTMLElement;
  openingClick?: ConfirmOptions["openingClick"];
};

// 与 Server 的未结束任务判断一致。当前房间已收到的结束事件优先于跨房间列表。
function busyInRoom(
  member: Participant,
  invocations: ReadonlyMap<string, Invocation>,
  active: ReadonlyMap<string, Invocation>,
) {
  if (member.status === "busy") return true;
  const blocksRemoval = (task: Invocation) =>
    task.roomId === member.roomId &&
    task.agentId === member.id &&
    (isInFlight(task) || (task.status === "waiting_human" && !task.finishedAt));
  for (const task of invocations.values()) if (blocksRemoval(task)) return true;
  for (const task of active.values()) {
    if (!invocations.has(task.id) && blocksRemoval(task)) return true;
  }
  return false;
}

// 在线、离线两组切换会重建成员行。按成员 ID 找回同一个入口，已移出时回到「成员」。
function focusMember(id: string, trigger: HTMLElement) {
  const row = document.getElementById(`side-member-${id}`);
  const selector = trigger.classList.contains("member-more") ? ".member-more" : ".member";
  const target = row?.querySelector<HTMLElement>(selector);
  target?.focus({ preventScroll: true });
  if (!row || !target || document.activeElement !== target) {
    returnFocus(document.getElementById("side-tab-members"));
    return;
  }
  // 换组后入口可能移到长名单另一端。只滚动名单，保留页面和抽屉位置。
  const list = target.closest<HTMLElement>(".member-list");
  if (!list) return;
  const bounds = list.getBoundingClientRect();
  const entry = row.getBoundingClientRect();
  // 触屏的「⋯」比成员行矮，换组时也要让名字和状态一同可见。
  const item =
    target !== trigger && entry.height <= bounds.height ? entry : target.getBoundingClientRect();
  if (item.top < bounds.top) list.scrollTop += Math.floor(item.top - bounds.top);
  else if (item.bottom > bounds.bottom) list.scrollTop += Math.ceil(item.bottom - bounds.bottom);
}

export function App({
  guest,
  ownerToken,
  onAccessLost,
}: {
  /** 凭限时邀请进入的访客：只能在这个房间、以这个名字活动 */
  guest?: GuestAccess;
  /** 远程房主手动填入的共享接入令牌；本机房主不需要 */
  ownerToken?: string;
  onAccessLost?: (reason: "expired" | "revoked") => void;
} = {}) {
  // 语言切换后整棵界面重新渲染，t() 取到新语言
  const locale = useLocale();
  const localePreference = getLocalePreference();
  const [meta, setMeta] = useState<MetaResponse>();
  // 第一次打开（本机还没有昵称）的标成待引导；必须在读昵称之前判断
  const [onboardingWanted, setOnboardingWanted] = useState(() => {
    if (guest) return false;
    markOnboardingIfNew(localStorage, storedUsernameKey);
    return onboardingPending(localStorage);
  });
  const [onboardingOpen, setOnboardingOpen] = useState(true);
  // Hive 上已经做过引导（任意设备点过、或已经接过 Agent / 配过飞书微信连接）：换设备、换浏览器也不再弹。
  // 弹不弹在渲染时按服务端说的推导（见 showOnboarding），不靠 effect 事后收：meta 比人慢时（远程网络差，
  // 名字先填完）也不会先挂一次再收起。这个 effect 只负责把本机也记一笔，下次首屏不用等接口就知道
  const onboardingDoneOnServer = meta?.onboarding === "done";
  useEffect(() => {
    if (!onboardingDoneOnServer || !onboardingWanted) return;
    finishOnboarding(localStorage);
    setOnboardingWanted(false);
  }, [onboardingDoneOnServer, onboardingWanted]);
  const [imConnected, setImConnected] = useState(false);
  const [username, setUsername] = useState(
    () => guest?.username ?? localStorage.getItem(storedUsernameKey) ?? "",
  );
  /**
   * 访客能进的房间，各房间的期限和权限各管各的。在别的页面兑换了新房间、房主让他也进、某个房间结束时跟着刷新。
   * 换房间的判断读 ref：刚兑换完就要切过去，等不到这一轮渲染
   */
  const [guestRooms, setGuestRooms] = useState(() => (guest ? guestRoomsOf(guest) : []));
  const guestRoomsRef = useRef(guestRooms);
  guestRoomsRef.current = guestRooms;
  /** 访客要去、但这里还不知道能进的房间（刚在别处加入的）：重新取一遍能进的房间，能进再切过去 */
  const pendingGuestRoomRef = useRef<string | undefined>(undefined);
  const [guestRefresh, setGuestRefresh] = useState(0);
  const [currentRoomId, setCurrentRoomId] = useState(() => {
    if (!guest) return initialRoomId();
    const wanted = initialRoomId();
    return guestRooms.some((item) => item.roomId === wanted) ? wanted : guest.roomId;
  });
  const currentRoomIdRef = useRef(currentRoomId);
  currentRoomIdRef.current = currentRoomId;
  /** 当前房间的访客身份（会话里的）：期限、能不能调 Agent、能不能看执行过程按这个房间的 */
  const sessionGuest = useMemo(() => {
    if (!guest) return undefined;
    const access = guestRooms.find((item) => item.roomId === currentRoomId);
    return access ? { ...guest, ...access } : guest;
  }, [guest, guestRooms, currentRoomId]);
  // 访客用兑换得到的会话令牌；房主用共享 join token（只在 Server 所在电脑或填入令牌时拿得到）
  const authToken = meta?.joinToken ?? guest?.token;
  const isOwner = Boolean(meta?.joinToken);
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [imDialogOpen, setImDialogOpen] = useState(false);
  /** 从状态栏角标打开时要定位的 IM 连接；imUpgrade：直接进它的「更新授权」页 */
  const [imFocus, setImFocus] = useState<string>();
  const [imUpgrade, setImUpgrade] = useState(false);
  // 关上就忘掉这次的定位：下次从侧栏等别处打开是普通的连接列表
  useEffect(() => {
    if (imDialogOpen) return;
    setImFocus(undefined);
    setImUpgrade(false);
  }, [imDialogOpen]);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const [ownerDevicesOpen, setOwnerDevicesOpen] = useState(false);
  const [guestAgentDialogOpen, setGuestAgentDialogOpen] = useState(false);
  const [accessNow, setAccessNow] = useState(() => Date.now());
  useEffect(() => {
    // 成员列表的剩余时间每分钟刷新一次
    const timer = window.setInterval(() => setAccessNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const base = useMemo(serverBase, []);
  /** 授权码失效的连接器个数：侧栏入口上的计数，平时是 0 不显示 */
  const connectorIssues = useConnectorIssues(
    isOwner && authToken ? base : undefined,
    authToken,
    connectorsOpen,
  );
  // 发链接用哪个地址（局域网 / Tailscale / 对外地址）：只有房主有候选，见 share-address.tsx
  const shareAddress = useShareAddressState({
    base,
    authToken: meta?.joinToken,
    enabled: isOwner && !guest,
  });
  const [error, setError] = useState<string>();
  const room = useRoomData({ base, authToken, currentRoomId, sourceId: LOCAL_SOURCE_ID });
  const readState = useReadState({ base, authToken, meta });
  const initialHashRouteRef = useRef(roomRouteFromHash());
  const externalSessionRef = useRef<{ roomId: string; sessionId: string } | undefined>(
    initialHashRouteRef.current?.sessionId && initialHashRouteRef.current.sessionId !== "main"
      ? {
          roomId: initialHashRouteRef.current.roomId,
          sessionId: initialHashRouteRef.current.sessionId,
        }
      : undefined,
  );
  const [sessionId, setSessionId] = useState<string | undefined>(() => {
    const initial = initialHashRouteRef.current;
    return initial &&
      initial.roomId === currentRoomId &&
      initial.sessionId &&
      initial.sessionId !== "main"
      ? initial.sessionId
      : undefined;
  });
  const [sessionPanel, setSessionPanel] = useState<SessionPanel>();
  const sessionTitleButton = (roomId: string) =>
    roomId === currentRoomId
      ? document.querySelector<HTMLButtonElement>("#main-content .session-trigger")
      : null;
  const rememberSessionTitle = useReturnFocusOnClose(!!sessionPanel, sessionTitleButton);
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>(() => {
    const initial = initialHashRouteRef.current;
    return initial &&
      initial.roomId === currentRoomId &&
      initial.sessionId &&
      initial.sessionId !== "main"
      ? { [currentRoomId]: true }
      : {};
  });
  const [sessionPins, setSessionPins] = useState<Set<string>>(() => {
    try {
      return new Set(
        JSON.parse(localStorage.getItem("superhive.session-pins") ?? "[]") as string[],
      );
    } catch {
      return new Set();
    }
  });
  const readKey = sessionReadKey(currentRoomId, sessionId);

  const { participants, messages, setMessages, setInvocations, latestSeqRef } = room;
  /**
   * 当前房间的访客身份。四项权限以成员列表里自己那一行为准：房主在成员菜单「改权限…」里改了，Server 推来这一行，
   * 执行过程、「代码」面板、「邀请成员」马上跟着变，不用等刷新（会话里的要下次取 /api/access 才变）
   */
  const guestSelfAccess = sessionGuest
    ? participants.find(
        (participant) =>
          participant.roomId === currentRoomId &&
          participant.type === "human" &&
          participant.username.toLocaleLowerCase() === sessionGuest.username.toLocaleLowerCase(),
      )?.access
    : undefined;
  const currentGuest = useMemo(
    () => sessionGuest && liveGuestAccess(sessionGuest, guestSelfAccess),
    [guestSelfAccess, sessionGuest],
  );
  // 房主关掉了他在这个房间「再邀请别人」：开着的邀请弹窗关上（只是不画的话，再打开开关时会自己弹出来）
  const guestCanInvite = !sessionGuest || Boolean(currentGuest?.allowInvite);
  useEffect(() => {
    if (!guestCanInvite) setInviteDialogOpen(false);
  }, [guestCanInvite]);
  // 接入向导开没开：本机 Agent 管家要在它关掉时收尾；放在房间列表前面，因为下面两样都要用到本机 Agent 管家
  const [agentDialogOpen, setAgentDialogOpen] = useState(false);
  // Hive Server 就在这台电脑上时，可以直接在网页上拉起 Agent
  const local = useLocalAgents(base, agentDialogOpen, authToken);
  // 桌面端里别人的服务器上的房间：你进得去的并进房间列表（下面传给 useRoomList），只有 Agent 在的留在最下面
  const remote = useRemoteServers(isOwner && !guest ? local : undefined);
  // 主窗口右边正放着别人的房间（桌面端）：本机的对话区、右侧栏藏起来（不卸掉，切回来照旧），
  // 本机的当前房间这时不算正看着——不标已读、侧栏不高亮、来消息照常提醒
  const remoteShown = remote.shown;
  // 用本机界面打开的别人的房间（#@编号/房间，第一步只能看）：叠在本机对话区上面，本机的藏起来不卸掉。
  // 打开过一次以后 RemoteRoomHost 一直挂着（打开过的房间留在页面里，切回来马上显示），不显示时断开实时连接
  // 刷新时 meta 还没回来、不知道是不是房主：先照地址记下要看的房间，知道是房主了才真的显示。
  // 本机界面的总开关 NATIVE_REMOTE_VIEW 关着（第 2 步能发消息之前）时一律不进来，地址里的房间见下面 remoteLink
  const [nativeWanted, setNativeRemote] = useState<RemoteRoute | undefined>(() =>
    NATIVE_REMOTE_VIEW && !guest ? remoteRouteFromHash() : undefined,
  );
  /**
   * 地址里的别人的房间（`#@编号/房间`：刷新、地址栏换过去、飞书卡片的「打开」带着要跳的那一条）还没打开的：
   * 本机界面关着时等知道是房主、别人的服务器列表到了，照点侧栏那一行的方式开对方页面（见下面 remoteLink 那段）。
   * sameTab：浏览器里就在这一页打开（刚载入、地址栏换过去都没有点击，开新标签页会被拦）
   */
  const [remoteLink, setRemoteLink] = useState<
    { route: RemoteRoute; sameTab: boolean } | undefined
  >(() => {
    const route = NATIVE_REMOTE_VIEW || guest ? undefined : remoteRouteFromHash();
    return route ? { route, sameTab: true } : undefined;
  });
  const [nativeHostWanted, setNativeHostRoute] = useState<RemoteRoute | undefined>(nativeWanted);
  /** 地址里的别人的房间认不认：本机页面上的房主（别人的服务器列表、/remote 转接都只给房主） */
  const remoteRoutesAllowed = isOwner && !guest;
  /** 能用本机界面看别人的房间：总开关开着（第 2 步），且是本机页面上的房主 */
  const nativeAllowed = NATIVE_REMOTE_VIEW && remoteRoutesAllowed;
  const metaLoaded = Boolean(meta);
  const nativeRemote = nativeAllowed ? nativeWanted : undefined;
  const nativeHostRoute = nativeAllowed ? nativeHostWanted : undefined;
  /** 右边放着别人的房间（嵌页面或本机界面）：本机的当前房间这时不算正看着 */
  const awayFromLocal = Boolean(remoteShown || nativeRemote);
  const showRemoteLocal = remote.showLocal;
  const showLocalRoom = useCallback(() => {
    setNativeRemote(undefined);
    showRemoteLocal();
  }, [showRemoteLocal]);
  // 新版桌面端能把右下角那一列盖到对方页面上面（见 corner-dock.tsx；老版本没有，照旧放到左下角的侧栏上）
  const remoteDock = remote.remote?.frame ? remote.remote.dock : undefined;
  const reportDock = useCallback((rect: DockRect | null) => remoteDock?.(rect), [remoteDock]);
  const viewingRoomId = awayFromLocal ? "" : currentRoomId;
  const {
    rooms,
    setRooms,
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
  } = useRoomList({
    base,
    authToken,
    meta,
    isOwner,
    username,
    latestSeqRef,
    readState,
    sessionRemoved: room.sessionRemoved,
    setError,
    remote: remote.guest,
    remoteReady: remote.ready,
  });
  const currentRoom = useMemo(
    () => rooms.find((room) => room.id === currentRoomId),
    [currentRoomId, rooms],
  );
  const currentRoomCreatedAt = currentRoom?.createdAt;
  // 跨房间入口：搜索、提及我、Agent 任务
  const [activityView, setActivityView] = useState<ActivityView>();
  const [gotoOpen, setGotoOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** 从用户菜单打开快捷键帮助时记下头像那一栏，关上后焦点回去（菜单项已经随菜单收起了） */
  const shortcutsTriggerRef = useRef<HTMLElement | null>(null);
  // 按快捷键打开的，关上后由弹窗自己把焦点还给打开前的位置
  const closeShortcuts = () => {
    setShortcutsOpen(false);
    const trigger = shortcutsTriggerRef.current;
    shortcutsTriggerRef.current = null;
    if (trigger) returnFocus(trigger);
  };
  // 房间列表、成员列表的右键菜单
  const [contextMenu, setContextMenu] = useState<ContextMenuState>();
  const closeContextMenu = useCallback(() => setContextMenu(undefined), []);
  const activityTriggerRef = useRef<HTMLElement | null>(null);
  const attentionRef = useRef<ReturnType<typeof useAttention> | undefined>(undefined);
  const slowOpsRef = useRef<ReturnType<typeof useSlowOps> | undefined>(undefined);
  const globalEventsRef = useRef<GlobalEvents>({
    onInvocation: () => undefined,
    onSchedule: () => undefined,
    onWhiteboard: () => undefined,
    onRoomActivity: () => undefined,
    onRoomDeleted: () => undefined,
    onReadState: () => undefined,
    onSnapshot: () => undefined,
  });
  const [connectionState, setConnectionState] = useState<"connecting" | "online" | "offline">(
    "connecting",
  );
  const [copiedCommand, setCopiedCommand] = useState<string>();
  const [copyError, setCopyError] = useState<string>();
  const [agentProvider, setAgentProvider] = useState<SelectableAgentProvider>("codex");
  // 默认完全访问（和 Orca 一样）：工作区档的沙箱常常拦住装依赖、跑测试、git 推送，接进来还得再改
  const [agentAccess, setAgentAccess] = useState<AgentAccessMode>("full");
  // 第一步先让人选 Agent，选了才能下一步（不默认替人选一个）
  const [agentProviderChosen, setAgentProviderChosen] = useState(false);
  // 真的启动了或复制了命令才显示「完成」，免得点了「完成」却什么也没发生
  const [agentConnected, setAgentConnected] = useState(false);
  const [agentStep, setAgentStep] = useState<AgentSetupStep>(1);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>();
  const [rejoinAgent, setRejoinAgent] = useState<
    import("@superhive/protocol").RemovedLocalAgent & { participantId: string; identity: string }
  >();
  const [roomDialog, setRoomDialog] = useState<
    { mode: "create" } | { mode: "manage"; room: RoomSummary }
  >();
  const [roomDialogId, setRoomDialogId] = useState("");
  const [roomDialogName, setRoomDialogName] = useState("");
  const [roomDialogWorkspace, setRoomDialogWorkspace] = useState("");
  const [otherRoomAgents, setOtherRoomAgents] = useState<Participant[]>([]);
  const [roomAgentChanges, setRoomAgentChanges] = useState<Record<string, boolean>>({});
  const [roomDialogLead, setRoomDialogLead] = useState("");
  const [roomDialogError, setRoomDialogError] = useState<string>();
  const [roomDialogBusy, setRoomDialogBusy] = useState(false);
  const [roomDialogStale, setRoomDialogStale] = useState(false);
  const invalidateRoomDialog = useCallback(() => setRoomDialogStale(true), []);
  const [worktreeNotices, setWorktreeNotices] = useState<
    Map<string, { batchId: string; count: number }>
  >(new Map());
  const worktreeNoticeVersion = useRef(0);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [clearWhiteboard, setClearWhiteboard] = useState(true);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("chat");
  /** 从接入 Agent 弹窗跳到「Agent 运行时」时要看的 CLI；关掉设置后回到接入弹窗 */
  const [runtimesFocus, setRuntimesFocus] = useState<SelectableAgentProvider>();
  /** 侧栏「别人的服务器」里点了只有 Agent 在的房间：打开设置并定位到那一行 */
  const [remoteJoinFocus, setRemoteJoinFocus] = useState<string>();
  const openRemoteJoinsSettings = useCallback((joinId?: string) => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    setRemoteJoinFocus(joinId);
  }, []);
  const clearRemoteJoinFocus = useCallback(() => setRemoteJoinFocus(undefined), []);
  /** 「MCP 与技能」大面板：状态栏入口、设置里的按钮打开 */
  const [runtimeHubOpen, setRuntimeHubOpen] = useState(false);
  /** 从状态栏角标打开时要定位的 MCP */
  const [runtimeHubFocus, setRuntimeHubFocus] = useState<string>();
  const returnToAgentDialogRef = useRef(false);
  /** 从接入弹窗跳去设置的那个按钮（CSS 选择器）：回到接入弹窗时焦点放回它上面 */
  const agentDialogReturnFocusRef = useRef<string>(undefined);
  const [sendShortcut, setSendShortcut] = useState<SendShortcut>(storedSendShortcut);
  // 只用手指打字时回车换行、点按钮发送；设置里的选择照旧保留，接上实体键盘后生效
  const fingerTyping = useFingerTyping();
  const composerSendShortcut = effectiveSendShortcut(sendShortcut, fingerTyping);
  const [autoSaveDraft, setAutoSaveDraft] = useState(() =>
    storedBoolean(storedAutoSaveDraftKey, true),
  );
  /** 输入框边写边渲染 Markdown；关掉就是纯文本输入框 + 预览。单元测试里默认关（jsdom 跑不了编辑器的选区） */
  const [richComposer, setRichComposer] = useState(() =>
    storedBoolean(storedRichComposerKey, import.meta.env.MODE !== "test"),
  );
  const [timeFormat, setTimeFormat] = useState<TimeFormat>(() =>
    storedChoice(storedTimeFormatKey, ["system", "24h", "12h"], "system"),
  );
  const [messageNotifications, setMessageNotifications] = useState<MessageNotificationMode>(
    storedMessageNotificationMode,
  );
  const [notificationSound, setNotificationSound] = useState(() =>
    storedBoolean(storedNotificationSoundKey, false),
  );
  const [presenceNotifications, setPresenceNotifications] = useState(() =>
    storedBoolean(storedPresenceNotificationsKey, false),
  );
  const [attentionDelivery, setAttentionDelivery] = useState<AttentionDelivery>(() =>
    storedChoice(storedAttentionDeliveryKey, ["system", "page", "off"], "system"),
  );
  const [attentionSound, setAttentionSound] = useState(() =>
    storedBoolean(storedAttentionSoundKey, true),
  );
  // 侧栏「需要你处理」分组默认不显示（rd #12410）：每一类别处都看得到——「Agent 任务」、房间行上的数字、
  // 右下角提示、「故障」入口；主动打开过的人照旧开着
  const [attentionGroup, setAttentionGroup] = useState(() =>
    storedBoolean(storedAttentionGroupKey, false),
  );
  const [attentionAgent, setAttentionAgent] = useState(
    () => localStorage.getItem(storedAttentionAgentKey) ?? "",
  );
  /** 设置里选、侧栏「只看 xx ×」清除：只存在这台设备上 */
  const updateAttentionAgent = (agent: string) => {
    setAttentionAgent(agent);
    if (agent) localStorage.setItem(storedAttentionAgentKey, agent);
    else localStorage.removeItem(storedAttentionAgentKey);
  };
  const [notificationPermission, setNotificationPermission] =
    useState<BrowserNotificationPermission>(browserNotificationPermission);
  const [notificationPromptDismissed, setNotificationPromptDismissed] = useState(() =>
    storedBoolean(storedNotificationPromptDismissedKey, false),
  );
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    storedChoice(storedThemeKey, ["system", "dark", "light"], "system"),
  );
  const [interfaceDensity, setInterfaceDensity] = useState<InterfaceDensity>(() =>
    storedChoice(storedDensityKey, ["comfortable", "compact"], "comfortable"),
  );
  const [threadWidth, setThreadWidth] = useState<ThreadWidth>(() =>
    storedChoice(storedThreadWidthKey, ["standard", "wide", "full"], "wide"),
  );
  const [membersCollapsed, setMembersCollapsed] = useState(() =>
    storedBoolean(storedMembersCollapsedKey, false),
  );
  const [roomsCollapsed, setRoomsCollapsed] = useState(() =>
    storedBoolean(storedRoomsCollapsedKey, false),
  );
  // 这一页嵌在别人的桌面端主窗口里（见 embed-mode.ts）：左侧栏是那边的本机房间，这一页不画自己的；
  // 顶栏的「收起左侧栏」切那边的左侧栏，深浅色跟那边
  const embedded = Boolean(embedMode());
  const embedHost = useEmbedHost();
  const [messageSize, setMessageSize] = useState<MessageSize>(() =>
    storedChoice(storedMessageSizeKey, ["small", "standard", "large"], "standard"),
  );
  const [reduceMotion, setReduceMotion] = useState(() =>
    storedBoolean(storedReduceMotionKey, false),
  );
  const [statusBarVisible, setStatusBarVisibleState] = useState(() =>
    storedBoolean(storedStatusBarKey, true),
  );
  const setStatusBarVisible = useCallback((visible: boolean) => {
    setStatusBarVisibleState(visible);
    localStorage.setItem(storedStatusBarKey, String(visible));
  }, []);
  const notificationPreferencesRef = useRef({
    messageNotifications,
    notificationSound,
    presenceNotifications,
  });
  // 别人房间里 @ 你的（本机 Hive 推来的 remote.mention）：右下角提示、提示音、系统通知，见 remote-mentions.tsx
  const remoteMentions = useRemoteMentionAlerts({
    remote,
    preferencesRef: notificationPreferencesRef,
    onOpen: (mention) =>
      openRemoteRoute({
        key: mention.key,
        roomId: mention.roomId,
        messageId: mention.messageId,
        ...(mention.seq === undefined ? {} : { messageSeq: mention.seq }),
      }),
  });
  const membersCloseRef = useRef<HTMLButtonElement>(null);
  const remoteMembersCloseRef = useRef<HTMLButtonElement>(null);
  const roomsCloseRef = useRef<HTMLButtonElement>(null);
  const agentDialogRef = useRef<HTMLDivElement>(null);
  const agentDialogCloseRef = useRef<HTMLButtonElement>(null);
  const agentDialogTriggerRef = useRef<HTMLButtonElement>(null);
  const agentStepHeadingRef = useRef<HTMLHeadingElement>(null);
  const roomDialogRef = useRef<HTMLDivElement>(null);
  const roomDialogCloseRef = useRef<HTMLButtonElement>(null);
  const roomDialogTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsDialogRef = useRef<HTMLDivElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const userMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const lastPanelTriggerRef = useRef<HTMLButtonElement>(null);
  // 最近慢操作：服务端只给这台电脑上的房主页面发（连上时 slow-op.snapshot，之后逐条 slow-op.recorded）
  const slowOpsState = useSlowOps();
  slowOpsRef.current = slowOpsState;
  // 故障单：服务端只给这台电脑上的房主页面推 incidents.changed，每次都换个 version 让详情重新拉
  const [incidentSignal, setIncidentSignal] = useState<{ attention: number; version: number }>();
  const setIncidentAttention = useCallback(
    (attention: number) =>
      setIncidentSignal((current) => ({ attention, version: (current?.version ?? 0) + 1 })),
    [],
  );
  // 左侧「故障」入口：条件和顶栏任务目录下拉一样，只给这台电脑上的房主
  const incidents = useIncidents(local, incidentsAvailable(isOwner, local), incidentSignal);
  /** 派修设置里按房间列出可选的 Agent */
  const loadRoomAgents = useCallback(
    async (roomId: string) => {
      const response = await fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/participants`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("无法加载房间成员。"));
      const payload = (await response.json()) as { participants: Participant[] };
      return payload.participants.filter((participant) => participant.type === "agent");
    },
    [authToken, base],
  );
  // 从侧栏直接管理另一间房时，当前连接的成员快照不包含那里的外部 Agent。
  useEffect(() => {
    if (roomDialog?.mode !== "manage" || roomDialog.room.id === currentRoomId || !local.ownerAccess)
      return;
    let cancelled = false;
    void loadRoomAgents(roomDialog.room.id)
      .then((members) => {
        if (!cancelled) setOtherRoomAgents(members);
      })
      .catch((reason) => {
        if (!cancelled)
          setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [roomDialog, currentRoomId, local.ownerAccess, loadRoomAgents]);

  const [incidentsView, setIncidentsView] = useState<{ tab: IncidentsTab; focusId?: string }>();
  const [feedbackView, setFeedbackView] = useState<{
    incident?: Incident;
    contribute?: boolean;
    /** 从调用详情、Agent 设置点的「反馈这个问题」 */
    target?: FeedbackTarget;
  }>();
  // 左侧「定时任务」面板：和「Agent 任务」「故障」同一时间只开一个
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const schedulesTriggerRef = useRef<HTMLElement | null>(null);
  const incidentsTriggerRef = useRef<HTMLElement | null>(null);
  // 房主页面上的报错交给 Server 归档成故障单
  useEffect(() => {
    if (!isOwner || !authToken) return;
    return installErrorReporter({
      base,
      token: authToken,
      roomId: () => currentRoomIdRef.current,
      dev: import.meta.env.DEV,
    });
  }, [base, authToken, isOwner]);
  // 匿名使用统计：Server 在记录时，房主页面把产物、代码面板第一次打开等交给自己的 Server，由它统一上报
  const telemetryReady = Boolean(meta?.telemetry && isOwner && authToken);
  useEffect(() => {
    configureTelemetryReporter(
      telemetryReady && authToken ? { base, token: authToken } : undefined,
    );
    return () => configureTelemetryReporter(undefined);
  }, [base, authToken, telemetryReady]);
  // 公共字段里的界面语言：只听这台电脑上本机房主的
  useEffect(() => {
    if (telemetryReady && local.mode === "local") reportTelemetryLocale(locale);
  }, [telemetryReady, local.mode, locale]);
  // 「Agent 运行时」只给能管本机 Agent 的房主；「设备」「插件」给所有房主（本机 Agent 关着时也能用）
  const visibleSettingsTabs = settingsTabs.filter((tab) =>
    tab.id === "runtimes"
      ? local.enabled
      : tab.id === "devices" || tab.id === "plugins"
        ? (local.ownerAccess ?? local.enabled)
        : true,
  );
  useEffect(() => {
    if (!isOwner || !local.enabled || !currentRoomCreatedAt) return;
    let cancelled = false;
    const settings = cleanupSettings(
      { worktrees: local.worktrees, configureWorktreeCleanup: local.configureWorktreeCleanup },
      currentRoomId,
      currentRoomCreatedAt,
    );
    // 重试房间设置也会更新顶栏。回读失败先撤下旧批次，避免按过期提醒清理。
    const unsubscribe = settings.subscribe({
      saving() {
        worktreeNoticeVersion.current++;
      },
      async read(result, _error, conflict) {
        const version = ++worktreeNoticeVersion.current;
        if (conflict)
          setWorktreeNotices((current) => {
            if (!current.has(currentRoomId)) return current;
            const next = new Map(current);
            next.delete(currentRoomId);
            return next;
          });
        const inventory = await result.catch(() => undefined);
        if (cancelled || version !== worktreeNoticeVersion.current) return;
        const batch = inventory && !inventory.autoCleanup ? inventory.cleanupBatch : undefined;
        setWorktreeNotices((current) => {
          if (!batch && !current.has(currentRoomId)) return current;
          const next = new Map(current);
          if (batch) next.set(currentRoomId, { batchId: batch.id, count: batch.count });
          else next.delete(currentRoomId);
          return next;
        });
      },
    });
    const onVisible = () => {
      if (!document.hidden) settings.refresh();
    };
    const timer = window.setInterval(onVisible, WORKTREE_NOTICE_POLL_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    currentRoomId,
    currentRoomCreatedAt,
    isOwner,
    local.enabled,
    local.worktrees,
    local.configureWorktreeCleanup,
  ]);
  // 本机进程名单跨房间，访客在当前房间可以带入同名 Agent。按名字查设置、日志或模型前，
  // 先排除这些访客，避免把两个成员的操作放在一起。
  const roomLocalAgents = useMemo(() => {
    const guestNames = new Set(
      participants
        .filter((member) => member.roomId === currentRoomId && member.access)
        .map((member) => member.username.toLocaleLowerCase()),
    );
    return guestNames.size
      ? local.agents.filter((agent) => !guestNames.has(agent.name.toLocaleLowerCase()))
      : local.agents;
  }, [currentRoomId, participants, local.agents]);
  const localAgentNames = useMemo(
    () => new Set(roomLocalAgents.map((agent) => agent.name.toLocaleLowerCase())),
    [roomLocalAgents],
  );
  const [settingsAgentId, setSettingsAgentId] = useState<string | undefined>();
  const removingAgents = useRef(new Map<string, string>());
  const [pendingRemoval, setPendingRemoval] = useState<MemberRemoval>();
  /** 从报错的「查看日志」打开设置：日志先展开 */
  const [settingsLogsOpen, setSettingsLogsOpen] = useState(false);
  /** 「换个模型重试」正在选模型的那条调用 */
  const [retryModelFor, setRetryModelFor] = useState<Invocation | undefined>();
  const retryModelAgent = retryModelFor ? localAgentFor(retryModelFor.agentName) : undefined;
  const settingsAgent = roomLocalAgents.find((agent) => agent.id === settingsAgentId);
  function localAgentFor(name: string) {
    const key = name.toLocaleLowerCase();
    return roomLocalAgents.find((agent) => agent.name.toLocaleLowerCase() === key);
  }
  /**
   * 房主自己用 hive join 接进来的 Agent（别的电脑上的，或服务器上用命令行、systemd 跑的）：不是本机 Agent，
   * 除了身份还能改模型和思考强度（Server 推给它的 Bridge）。拿到本机 Agent 列表之后才判断得了；访客带进来的不算
   */
  function joinedAgent(participant: Participant | undefined): participant is Participant {
    return Boolean(
      isOwner &&
      local.enabled &&
      local.agentsLoaded &&
      participant?.type === "agent" &&
      !participant.access &&
      !localAgentFor(participant.username),
    );
  }
  /** 远端和访客的 Agent 都可以由房主设置当前房间的身份。 */
  const [remoteSettingsId, setRemoteSettingsId] = useState<string>();
  const remoteMember =
    isOwner && remoteSettingsId
      ? participants.find((item) => item.id === remoteSettingsId && item.roomId === currentRoomId)
      : undefined;
  const localMember =
    settingsAgent &&
    participants.find(
      (item) =>
        item.type === "agent" &&
        !item.access &&
        item.roomId === currentRoomId &&
        item.username.toLocaleLowerCase() === settingsAgent.name.toLocaleLowerCase(),
    );
  /** 房主从成员右键菜单打开的访客操作（续期、也让他进别的房间、移出）：对哪位、做哪个 */
  const [guestDialog, setGuestDialog] = useState<{
    participant: Participant;
    action: GuestMemberAction;
  }>();
  /** 成员行的设置入口。Safari 点按钮时不一定聚焦，打开设置前先记准回焦的齿轮。 */
  function agentSettingsButton(participant: Participant) {
    if (participant.access) return null;
    const agent = localAgentFor(participant.username);
    if (!agent) {
      if (participant.status === "offline" || !joinedAgent(participant)) return null;
      return (
        <span className="guest-actions">
          <Tooltip content={t("设置（身份、模型、思考强度）")}>
            <Pressable
              className="guest-actions-trigger agent-settings-trigger"
              aria-label={t("{0} 的设置", { 0: participant.username })}
              onClick={(event) => {
                event.stopPropagation();
                event.currentTarget.focus({ preventScroll: true });
                setRemoteSettingsId(participant.id);
              }}
              onKeyDown={stopActivationKeys}
            >
              <SettingsGlyph />
            </Pressable>
          </Tooltip>
        </span>
      );
    }
    return (
      <span className="guest-actions">
        <Tooltip content={t("设置（重启、停止、MCP 等）")}>
          <Pressable
            className="guest-actions-trigger agent-settings-trigger"
            aria-label={t("{0} 的设置", { 0: agent.name })}
            onClick={(event) => {
              event.stopPropagation();
              event.currentTarget.focus({ preventScroll: true });
              setSettingsAgentId(agent.id);
            }}
            onKeyDown={stopActivationKeys}
          >
            <SettingsGlyph />
          </Pressable>
        </Tooltip>
      </span>
    );
  }
  // 触屏长按房间行打开右键菜单（成员行、消息各自在面板里接）
  const longPress = useLongPress();
  // 接入默认名要避开房间现有成员（含离线）：服务端按房间大小写不敏感查重，撞名直接 409
  const takenAgentNames = useMemo(
    () =>
      new Set([
        ...participants
          .filter(
            (participant) =>
              participant.id !== rejoinAgent?.participantId || participant.status !== "offline",
          )
          .map((participant) => participant.username.toLocaleLowerCase()),
        ...local.agents.map((agent) => agent.name.toLocaleLowerCase()),
      ]),
    [participants, local.agents, rejoinAgent],
  );
  const showNotificationPrompt =
    messageNotifications !== "off" &&
    notificationPermission === "default" &&
    !notificationPromptDismissed;
  const currentRoomWorkspace = currentRoom?.workspace;
  /** 没归档的房间：设置里「接入远端 Agent」选进哪个房间 */
  const liveRooms = useMemo(
    () =>
      rooms.filter((room) => !room.archivedAt).map((room) => ({ id: room.id, name: room.name })),
    [rooms],
  );
  // 桌面端内置终端；浏览器里是 undefined，不显示入口
  const desktopTerminal = useDesktopTerminal();
  /*
   * 「进展」大面板：所有房间白板上的事项排成看板，从左侧栏「进展」图标、右侧「进展」顶上的「所有房间」打开，
   * 和「代码」「产物」「任务目录」同一种外壳、同时只开一个。两个入口都从全部房间看起（当前房间的在右侧栏就能看，rd #11057）；
   * nonce 让每次打开都从头来
   */
  const [progressPanel, setProgressPanel] = useState<{ nonce: number }>();
  const progressTriggerRef = useRef<HTMLElement | null>(null);
  // 产物和聊天附件「用本机应用打开」「在访达中显示」：只给页面开在 Server 那台电脑上的本机房主
  const { enabled: localEnabled, mode: localMode, openAttachment } = local;
  const openAttachmentLocally = useMemo(
    () =>
      localEnabled && localMode === "local"
        ? (attachment: Attachment, mode: "open" | "reveal") =>
            openAttachment(currentRoomId, attachment.id, mode)
        : undefined,
    [currentRoomId, localEnabled, localMode, openAttachment],
  );

  useEffect(() => {
    notificationPreferencesRef.current = {
      messageNotifications,
      notificationSound,
      presenceNotifications,
    };
  }, [messageNotifications, notificationSound, presenceNotifications]);

  useEffect(() => {
    if (notificationPermission !== "denied" && notificationPermission !== "unsupported") return;
    // 局域网 http 这类地址浏览器一直拒绝，不是人关的：不改人的设置。开在客户端里时客户端替页面弹，
    // 在浏览器里设置页写明为什么收不到（见 system-notify.ts）
    if (systemNoticeSource() !== "page") return;
    setMessageNotifications("off");
    setPresenceNotifications(false);
    localStorage.setItem(storedMessageNotificationsKey, "off");
    localStorage.setItem(storedPresenceNotificationsKey, "false");
  }, [notificationPermission]);

  const hostTheme = embedHost?.theme;
  useEffect(() => {
    const root = document.documentElement;
    // 嵌在别人的桌面端里：跟那边的深浅色走（不改这里存着的主题设置）
    if (hostTheme) {
      root.dataset.theme = hostTheme;
      return;
    }
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      root.dataset.theme =
        themePreference === "system" ? (media?.matches ? "dark" : "light") : themePreference;
    };
    applyTheme();
    media?.addEventListener?.("change", applyTheme);
    return () => media?.removeEventListener?.("change", applyTheme);
  }, [hostTheme, themePreference]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.density = interfaceDensity;
    root.dataset.threadWidth = threadWidth;
    root.dataset.messageSize = messageSize;
    root.dataset.reduceMotion = String(reduceMotion);
  }, [interfaceDensity, messageSize, reduceMotion, threadWidth]);

  // 桌面端换了监听地址（开关「允许局域网设备访问」）或对外访问地址后 Server 重启、页面不刷新：
  // 切换完成时重取一次 meta 和候选地址，邀请链接和接入命令跟着换成新地址
  const desktopLan = useDesktopLan();
  const lanSettled =
    desktopLan && !desktopLan.state.restarting
      ? `${desktopLan.state.enabled}|${desktopLan.state.publicUrl ?? ""}`
      : undefined;
  const lastLanSettled = useRef(lanSettled);
  const [metaEpoch, setMetaEpoch] = useState(0);
  const refreshShareAddress = shareAddress.refresh;
  useEffect(() => {
    if (lanSettled === undefined) return;
    if (lastLanSettled.current !== undefined && lastLanSettled.current !== lanSettled) {
      setMetaEpoch((value) => value + 1);
      refreshShareAddress();
    }
    lastLanSettled.current = lanSettled;
  }, [lanSettled, refreshShareAddress]);
  // npm、开发模式在设置里改了对外访问地址（马上生效，Server 不重启）：同样重取 meta 和候选地址
  const runtimePublicUrl = local.publicUrl ? (local.publicUrl.url ?? "") : undefined;
  const lastRuntimePublicUrl = useRef(runtimePublicUrl);
  useEffect(() => {
    if (runtimePublicUrl === undefined) return;
    if (
      lastRuntimePublicUrl.current !== undefined &&
      lastRuntimePublicUrl.current !== runtimePublicUrl
    ) {
      setMetaEpoch((value) => value + 1);
      refreshShareAddress();
    }
    lastRuntimePublicUrl.current = runtimePublicUrl;
  }, [runtimePublicUrl, refreshShareAddress]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    fetch(`${base}/api/meta`, {
      credentials: "include",
      signal: controller.signal,
      ...(ownerToken ? { headers: { Authorization: `Bearer ${ownerToken}` } } : {}),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Server returned ${response.status}`);
        return (await response.json()) as MetaResponse;
      })
      .then((next) => {
        if (!cancelled) setMeta(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setConnectionState("offline");
        setError(
          controller.signal.aborted
            ? t("等待 Hive Server 响应超时，请确认服务已启动并检查网络。")
            : t("无法连接 Hive Server。请确认服务已启动并检查网络：{0}", {
                0: reason instanceof Error ? reason.message : String(reason),
              }),
        );
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [base, ownerToken, metaEpoch]);
  // 这个页面里发出过消息：统计的首次告知等到这时（或页面开了一会儿）再出
  const [messageSent, setMessageSent] = useState(false);
  const markMessageSent = useCallback(() => setMessageSent(true), []);
  // 工作室里的二级面板会收起抽屉。关闭时优先回到打开抽屉的按钮，
  // 若窗口变窄收起了左侧导航，就回到仍能操作的顶栏入口。
  const panelTrigger = useCallback((origin: HTMLElement | null) => {
    if (!origin || origin.getClientRects().length) return origin;
    const studio = document.querySelector(".chat-panel[data-studio]");
    if (!studio || !origin.closest(".rooms-panel, .members-panel, .studio-rail")) return origin;
    const previous = lastPanelTriggerRef.current;
    if (previous?.getClientRects().length) return previous;
    return [
      ...studio.querySelectorAll<HTMLElement>(
        ".rooms-toggle, .members-drawer-toggle, .room-view-toggle",
      ),
    ].find((item) => item.getClientRects().length);
  }, []);
  const closeMobilePanel = useCallback(
    (restoreFocus = true) => {
      setMobilePanel(undefined);
      if (restoreFocus) {
        window.requestAnimationFrame(() => returnFocus(panelTrigger(lastPanelTriggerRef.current)));
      }
    },
    [panelTrigger],
  );

  const openMobilePanel = useCallback((panel: MobilePanel, trigger: HTMLButtonElement) => {
    lastPanelTriggerRef.current = trigger;
    setMobilePanel(panel);
  }, []);

  const [gotoNotice, setGotoNotice] = useState<string>();
  // 跨房间的提及、任务、定时、进展；放在房间工作区前面：成员名旁的计时要用在办调用
  const {
    mentionMessages,
    activeInvocations,
    setActiveInvocations,
    invocationMessages,
    setInvocationMessages,
    mergeInvocation,
    onlineInvocationIds,
    loadUsage,
    dropSessionActivity,
    refreshMentions,
    refreshTasks,
    searchMessages,
    loadSearchMembers,
    unreadMentionCount,
    taskCounts,
    roomTaskCounts,
    roomRunningInvocations,
    markMentionsRead,
    schedules,
    whiteboardOverview,
  } = useActivityData({
    base,
    meta,
    authToken,
    username,
    currentRoomId: readKey,
    readState,
    attentionRef,
    globalEventsRef,
  });
  // 确认后再读两份名单期间仍可能收到任务事件。
  const removalState = { participants, invocations: room.invocations, activeInvocations };
  const removalStateRef = useRef(removalState);
  removalStateRef.current = removalState;
  // 本机房间的来源：右边那一块按它去问接口、认身份（别人的房间另传一份，见 room-workspace.tsx）
  const localSource = useMemo<RoomSource>(
    () => ({
      id: LOCAL_SOURCE_ID,
      base,
      authToken,
      meta,
      self: { username, isOwner, guest: currentGuest },
    }),
    [authToken, base, currentGuest, isOwner, meta, username],
  );
  // 右边那一块（对话流、输入框、右侧栏、代码 / 产物 / 任务目录面板）按房间的状态
  const workspace = useRoomWorkspace({
    active: !awayFromLocal,
    sessionNav: {
      id: sessionId,
      select: setSessionId,
      browse: (trigger, archived = false) => {
        // 恢复归档或删掉最后一个子话题时，底部入口或计数会消失。
        rememberSessionTitle(currentRoomId);
        setSessionPanel({ roomId: currentRoomId, trigger, archived });
      },
      create: (source) => setSessionPanel({ roomId: currentRoomId, create: true, source }),
    },
    source: localSource,
    room,
    currentRoomId,
    currentRoom,
    local,
    telemetryReady,
    activeInvocations,
    invocationMessages,
    autoSaveDraft,
    composerSendShortcut,
    richComposer,
    markMessageSent,
    setError,
    setGotoNotice,
    closeMobilePanel,
    setMobilePanel,
    setMembersCollapsed,
  });
  const {
    agentAvatarByName,
    setSidePanelTab,
    setDockedPreview,
    dockedPreview,
    previewDocked,
    closeDockedPreview,
    dockedGoneText,
    dockedNewerNotice,
    setArtifactsEpoch,
    artifactsOpen,
    setArtifactsOpen,
    pendingRef,
    guestExpiresAt,
    guestShowFiles,
    workspaceOpen,
    setWorkspaceOpen,
    worktreesOpen,
    setWorktreesOpen,
    canViewWorkspace,
    openWorkspaceFor,
    workspaceRefs,
    isLeadAgent,
    scroll,
    composer,
    jump,
    actions,
    onPluginsChanged,
    taskMessageSeq,
    enterRoom,
  } = workspace;
  const { setPendingNewMessages } = scroll;
  const { draft, setComposerPreview, appendMention } = composer;
  const { setCrossRoomJumpId, setCrossRoomJump, jumpToMessage, locateAttention, locateMessage } =
    jump;
  const {
    setPendingAnswers,
    setRecallCandidateId,
    retryInvocation,
    dismissInvocations,
    stopInvocation,
    startNewTopic,
  } = actions;
  // 两侧栏可拖宽：默认宽度即最小宽度，记在本机。右边那一列没了成员栏（收起了、也没停着预览）时房间栏不用给它让位置，
  // 条件同下面 workspace 的 members-collapsed
  const {
    widths: panelWidths,
    resize: resizePanel,
    restore: restorePanelWidth,
  } = usePanelWidths({
    membersColumnHidden: membersCollapsed && !previewDocked,
  });
  /**
   * 侧栏拖过头松手收起（rd-mini #1728）：和顶栏「隐藏房间列表」「隐藏成员与白板」一样改状态、记进 localStorage，
   * 动画由分隔线包在 animateLayout 里；宽度放回这次拖动前的，再展开还是原来那么宽
   */
  const collapsePanel = useCallback(
    (panel: CollapsiblePanel, widthBefore: number) => {
      restorePanelWidth(panel, widthBefore);
      if (panel === "rooms") {
        localStorage.setItem(storedRoomsCollapsedKey, "true");
        setRoomsCollapsed(true);
        return;
      }
      localStorage.setItem(storedMembersCollapsedKey, "true");
      setMembersCollapsed(true);
    },
    [restorePanelWidth],
  );
  /**
   * 访客点了「带入我的 Agent」：嵌在别人的桌面端里、桌面端接着这件事时交给它，由它弹一个面板选本机 Agent
   * 一步带进来；浏览器里、老版本桌面端里弹这一页自己的对话框（生成接入命令）
   */
  const bringAgentToDesktop = embedHost?.bringAgent === true;
  const openGuestAgentDialog = useCallback(() => {
    if (!currentGuest) return;
    if (bringAgentToDesktop) {
      announceBringAgent({
        roomId: currentRoomId,
        ...(currentRoom?.name ? { roomName: currentRoom.name } : {}),
        username: currentGuest.username,
        expiresAt: guestExpiresAt,
      });
      return;
    }
    setGuestAgentDialogOpen(true);
  }, [currentGuest, bringAgentToDesktop, currentRoomId, currentRoom?.name, guestExpiresAt]);
  useEffect(() => {
    if (workspaceOpen || artifactsOpen || worktreesOpen) setProgressPanel(undefined);
  }, [workspaceOpen, artifactsOpen, worktreesOpen]);

  useEffect(() => {
    if (!mobilePanel) return;
    const frame = window.requestAnimationFrame(() => {
      if (mobilePanel === "members")
        (nativeRemote ? remoteMembersCloseRef : membersCloseRef).current?.focus();
      if (mobilePanel === "rooms") roomsCloseRef.current?.focus();
    });
    const closeOnEscape = (event: KeyboardEvent) => {
      // 内层弹窗处理完按键时可能已经卸载，只查 DOM 会把下面的抽屉也关掉。
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // 从抽屉里打开的弹窗盖在上面时，Esc 先交给弹窗关：抽屉这时收起会让弹窗重渲染、
      // 它自己的 Esc 监听在这次按键里被换掉，弹窗就关不上了
      if (
        document.querySelector(
          "dialog[open], [aria-modal='true'], .app-dialog-layer, .sheet-panel, .rooms-panel.mobile-open .user-menu",
        )
      )
        return;
      closeMobilePanel();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [closeMobilePanel, mobilePanel, nativeRemote]);

  // 附近的 SuperHive 发来的邀请和申请：只给房主页面，右上角弹卡片
  const nearbyOffers = useNearbyOffers(
    base,
    isOwner && !guest ? authToken : undefined,
    isOwner && !guest ? username : undefined,
  );

  const sharingBlocked = lanBlocksSharing({
    localMode: local.mode,
    lan: desktopLan,
    advertisedUrl: meta?.httpUrl,
  });
  /** 邀请 / 接入弹窗里的「去打开局域网访问」：关掉弹窗，打开设置「设备」页，开关在最上面 */
  const lanBlocked = sharingBlocked
    ? {
        openSettings: () => {
          setInviteDialogOpen(false);
          setAgentDialogOpen(false);
          setImDialogOpen(false);
          setSettingsTab("devices");
          setSettingsOpen(true);
          revealLanSwitch();
        },
      }
    : undefined;

  const closeAgentDialog = useCallback(() => {
    setAgentDialogOpen(false);
    window.requestAnimationFrame(() => agentDialogTriggerRef.current?.focus());
  }, []);

  const openAgentDialog = useCallback((trigger: HTMLButtonElement) => {
    setRejoinAgent(undefined);
    agentDialogTriggerRef.current = trigger;
    agentDialogReturnFocusRef.current = undefined;
    setAgentStep(1);
    setAgentProviderChosen(false);
    setAgentConnected(false);
    setCopiedCommand(undefined);
    setCopyError(undefined);
    setAgentDialogOpen(true);
  }, []);

  function removedAgentFor(participant: Participant) {
    if (
      !isOwner ||
      !local.enabled ||
      participant.type !== "agent" ||
      participant.status !== "offline" ||
      participant.access ||
      localAgentFor(participant.username)
    )
      return undefined;
    return local.removedAgents?.find(
      (agent) => agent.name.toLocaleLowerCase() === participant.username.toLocaleLowerCase(),
    );
  }

  function openRejoinAgent(participant: Participant, trigger?: HTMLButtonElement) {
    const removed = removedAgentFor(participant);
    if (!removed || !local.canManage) return;
    if (trigger) agentDialogTriggerRef.current = trigger;
    agentDialogReturnFocusRef.current = undefined;
    setRejoinAgent({
      ...removed,
      name: participant.username,
      participantId: participant.id,
      identity: identityValue(participant),
    });
    setAgentProvider(removed.provider);
    setAgentProviderChosen(true);
    setAgentAccess(removed.cwd ? "full" : "read-only");
    setAgentStep(2);
    setAgentConnected(false);
    setCopiedCommand(undefined);
    setCopyError(undefined);
    setAgentDialogOpen(true);
  }

  async function hideRemovedMember(participant: Participant) {
    try {
      await local.hideMember(participant.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function memberRecoveryActions(participant: Participant) {
    if (
      !isOwner ||
      !local.canManage ||
      participant.type !== "agent" ||
      participant.status !== "offline" ||
      participant.access
    )
      return null;
    const agent = localAgentFor(participant.username);
    const removed = removedAgentFor(participant);
    const startable = agent && (agent.status === "stopped" || agent.status === "crashed");
    return agent ? (
      startable ? (
        <span className="member-recovery-actions">
          <Button
            size="sm"
            aria-label={t("启动 {0}", { 0: participant.username })}
            onClick={(event) => {
              event.stopPropagation();
              void local
                .act(agent.id, "start")
                .catch((reason: unknown) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
                );
            }}
            onKeyDown={stopActivationKeys}
          >
            {t("启动")}
          </Button>
        </span>
      ) : (
        // 正在启动：一直显示一行小字，不用悬停才看得到，也不是一个点不了的按钮
        <span className="member-recovery-actions pending">{t("正在启动…")}</span>
      )
    ) : removed ? (
      <span className="member-recovery-actions">
        <Button
          size="sm"
          aria-label={t("重新接入 {0}", { 0: participant.username })}
          onClick={(event) => {
            event.stopPropagation();
            openRejoinAgent(participant, event.currentTarget);
          }}
          onKeyDown={stopActivationKeys}
        >
          {t("重新接入")}
        </Button>
        <IconButton
          size="sm"
          label={t("从列表隐藏 {0}", { 0: participant.username })}
          tooltip={t("从列表隐藏")}
          onClick={(event) => {
            event.stopPropagation();
            void hideRemovedMember(participant);
          }}
          onKeyDown={stopActivationKeys}
        >
          <Icon name="close" size={14} />
        </IconButton>
      </span>
    ) : null;
  }

  const goToAgentStep = useCallback((step: AgentSetupStep) => {
    setAgentStep(step);
    setAgentConnected(false);
    setCopiedCommand(undefined);
    setCopyError(undefined);
    window.requestAnimationFrame(() => agentStepHeadingRef.current?.focus());
  }, []);

  const chooseAgentAccess = useCallback((access: AgentAccessMode) => setAgentAccess(access), []);
  useEffect(() => {
    if (!agentDialogOpen) return;
    window.requestAnimationFrame(() => {
      // 从设置回来的：焦点回到当时点的按钮（例如卡片上的齿轮），找不到再落在「关闭」上
      const back = agentDialogReturnFocusRef.current;
      agentDialogReturnFocusRef.current = undefined;
      const trigger = back ? document.querySelector<HTMLElement>(`.agent-dialog ${back}`) : null;
      (trigger ?? agentDialogCloseRef.current)?.focus();
    });

    const handleDialogKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key !== "Tab") return;

      const focusable = agentDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], details, [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleDialogKeyDown);
    return () => window.removeEventListener("keydown", handleDialogKeyDown);
  }, [agentDialogOpen]);

  const closeRoomDialog = useCallback(() => {
    if (roomDialogStale) void refreshRooms().catch(() => undefined);
    setRoomDialog(undefined);
    setArchiveConfirmOpen(false);
    setClearConfirmOpen(false);
    setDeleteConfirmOpen(false);
    window.requestAnimationFrame(() => roomDialogTriggerRef.current?.focus());
  }, [refreshRooms, roomDialogStale]);

  const openRoomDialog = useCallback(
    (
      dialog: { mode: "create" } | { mode: "manage"; room: RoomSummary },
      trigger: HTMLButtonElement,
    ) => {
      roomDialogTriggerRef.current = trigger;
      setRoomDialogBusy(false);
      setRoomDialogStale(false);
      setRoomDialogError(undefined);
      setArchiveConfirmOpen(false);
      setClearConfirmOpen(false);
      setDeleteConfirmOpen(false);
      setRoomDialogId(dialog.mode === "manage" ? dialog.room.id : "");
      setRoomDialogName(dialog.mode === "manage" ? dialog.room.name : "");
      setRoomDialogWorkspace(dialog.mode === "manage" ? (dialog.room.workspace ?? "") : "");
      setOtherRoomAgents([]);
      setRoomAgentChanges({});
      setRoomDialogLead(dialog.mode === "manage" ? leadChoiceOf(dialog.room) : "");
      setRoomDialog(dialog);
    },
    [],
  );

  // 侧栏可以管理另一个房间。房间删除或同 ID 重建时，不能把旧草稿、确认气泡交给新房间。
  useLayoutEffect(() => {
    if (roomDialog?.mode !== "manage") return;
    const original = roomDialog.room;
    const live = rooms.find((room) => room.id === original.id);
    if (!live || live.createdAt !== original.createdAt) closeRoomDialog();
  }, [closeRoomDialog, roomDialog, rooms]);

  useEffect(() => {
    if (!roomDialog) return;
    window.requestAnimationFrame(() => roomDialogCloseRef.current?.focus());

    const handleRoomDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.defaultPrevented || event.isComposing || event.repeat) return;
        event.preventDefault();
        closeRoomDialog();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = roomDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input, [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleRoomDialogKeyDown);
    return () => window.removeEventListener("keydown", handleRoomDialogKeyDown);
  }, [closeRoomDialog, roomDialog]);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    // 上次从侧栏点过来定位的那一行不再记着：下次正常打开设置不滚过去、不抢焦点
    setRemoteJoinFocus(undefined);
    if (returnToAgentDialogRef.current) {
      // 从接入弹窗跳过来的：回到接入弹窗原来那一步，刚装好、改好的 Agent 接着接入
      returnToAgentDialogRef.current = false;
      setAgentDialogOpen(true);
      return;
    }
    window.requestAnimationFrame(() => returnFocus(panelTrigger(settingsTriggerRef.current)));
  }, [panelTrigger]);

  /** 接入 Agent 弹窗里的「安装、升级或调整配置」：先收起接入弹窗，打开设置的「Agent 运行时」 */
  const openRuntimeSettings = useCallback(
    (provider: SelectableAgentProvider | undefined, returnFocus?: string) => {
      setAgentDialogOpen(false);
      returnToAgentDialogRef.current = true;
      agentDialogReturnFocusRef.current = returnFocus;
      setRuntimesFocus(provider);
      setSettingsTab("runtimes");
      setSettingsOpen(true);
    },
    [],
  );

  /** 设置里的「打开 MCP 与技能管理」：关掉设置，打开大面板 */
  const openRuntimeHub = useCallback(() => {
    returnToAgentDialogRef.current = false;
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    setRuntimeHubFocus(undefined);
    setRuntimeHubOpen(true);
  }, []);

  /** 设置里的「查看全部 Agent」：关掉设置，打开成员面板（本机 Agent 在那里管理） */
  const openMembersFromSettings = useCallback(() => {
    returnToAgentDialogRef.current = false;
    setSettingsOpen(false);
    setRuntimesFocus(undefined);
    setSidePanelTab("members");
    const studioTrigger = document.querySelector<HTMLButtonElement>(
      ".chat-panel[data-studio] .members-drawer-toggle",
    );
    if (studioTrigger) openMobilePanel("members", studioTrigger);
    else {
      setMembersCollapsed(false);
      if (window.matchMedia?.("(max-width: 1100px)").matches) setMobilePanel("members");
    }
  }, []);

  /** 大面板里点 CLI 名字：去设置「Agent 运行时」里那个 CLI 的配置 */
  const jumpFromRuntimeHub = useCallback((provider: SelectableAgentProvider) => {
    setRuntimeHubOpen(false);
    setRuntimesFocus(provider);
    setSettingsTab("runtimes");
    setSettingsOpen(true);
  }, []);

  /** 输入框下的「发送 · 换行」提示：打开设置「聊天与输入」，定位到「发送消息」 */
  const openSendSettings = useCallback(() => {
    setSettingsTab("chat");
    setSettingsOpen(true);
    const focusShortcut = (tries: number) => {
      const target = document.querySelector<HTMLElement>(
        '#settings-send-shortcut [role="radio"][aria-checked="true"]',
      );
      if (target) {
        // 等设置弹窗自己的「打开时聚焦」做完，再把焦点放到当前选中的发送方式上
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusShortcut(tries - 1));
    };
    window.requestAnimationFrame(() => focusShortcut(10));
  }, []);

  /** 调用状态里的「可能需要配置代理」：打开设置「这台电脑」，定位到「网络代理」 */
  const openProxySettings = useCallback(() => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    const focusProxy = (tries: number) => {
      const target = document.querySelector<HTMLElement>(
        '#settings-network-proxy [role="radio"][aria-checked="true"]',
      );
      if (target) {
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusProxy(tries - 1));
    };
    // 网络代理的设置要先从 Server 读回来才显示，多等几帧
    window.requestAnimationFrame(() => focusProxy(60));
  }, []);

  /** 统计首次告知里的「去设置里关闭」：打开设置「这台电脑」，定位到「匿名使用统计」开关 */
  const openTelemetrySettings = useCallback(() => {
    setSettingsTab("computer");
    setSettingsOpen(true);
    const focusSwitch = (tries: number) => {
      const target = document.querySelector<HTMLElement>('#settings-telemetry [role="switch"]');
      if (target) {
        window.setTimeout(() => {
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }, 30);
      } else if (tries > 0) window.requestAnimationFrame(() => focusSwitch(tries - 1));
    };
    // 统计状态要先从 Server 读回来才显示，多等几帧
    window.requestAnimationFrame(() => focusSwitch(60));
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    window.requestAnimationFrame(() => settingsCloseRef.current?.focus());

    const handleSettingsKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSettings();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = settingsDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleSettingsKeyDown);
    return () => window.removeEventListener("keydown", handleSettingsKeyDown);
  }, [closeSettings, settingsOpen]);

  // 三维视图仍接收实时消息，但被盖住的正文不能推进会话已读位置。
  const seenSeq = workspace.roomViewOpen ? 0 : (workspace.messages.at(-1)?.seq ?? 0);
  const markSessionRead = useCallback(
    () => markRoomRead(readKey, seenSeq),
    [markRoomRead, readKey, seenSeq],
  );
  /** 换本机的当前房间；主窗口右边放着别人的房间时不动它（房间被归档、删掉时自动换的走这个） */
  const switchRoomInPlace = useCallback(
    (roomId: string) => {
      if (roomId === currentRoomId) return;
      // 访客只能待在他能进的房间；这里还不知道的先问一遍 Server
      if (guest && !guestRoomsRef.current.some((item) => item.roomId === roomId)) {
        pendingGuestRoomRef.current = roomId;
        setGuestRefresh((value) => value + 1);
        return;
      }
      // 右边放着别人的房间时本机的当前房间没在看，不算读过
      if (!awayFromLocal) markSessionRead();
      enterRoom(roomId);
      setError(undefined);
      setCurrentRoomId(roomId);
      closeMobilePanel(false);
      // 设置里的身份和重新接入时的草稿都属于原房间，切走就关。
      setContextMenu(undefined);
      setPendingRemoval(undefined);
      setRetryModelFor(undefined);
      setAgentDialogOpen(false);
      setRejoinAgent(undefined);
      returnToAgentDialogRef.current = false;
      setSettingsAgentId(undefined);
      setRemoteSettingsId(undefined);
    },
    [awayFromLocal, closeMobilePanel, currentRoomId, enterRoom, markSessionRead],
  );
  /** 人点了本机的房间（侧栏、搜索、提醒、通知）：右边放着别人的房间时先切回本机 */
  const switchRoom = useCallback(
    (roomId: string) => {
      showLocalRoom();
      switchRoomInPlace(roomId);
    },
    [showLocalRoom, switchRoomInPlace],
  );
  /**
   * 开别人房间的对方页面（侧栏左键、右键菜单、提醒退回去的、「在对方页面打开」都走这里）：
   * 桌面端放到右边时本机界面那一层先收起，不和对方页面叠在一起、也不留着它的实时连接；
   * 浏览器是开新标签页，这边照旧
   */
  const desktopRemote = remote.remote;
  const openRemotePage = remote.openRoom;
  const openRemoteRoom = useCallback(
    (entry: RemoteGuestRoom, options?: RemoteOpenOptions) => {
      if (desktopRemote) setNativeRemote(undefined);
      openRemotePage(entry, options);
    },
    [desktopRemote, openRemotePage],
  );
  /** 能用本机界面看别人的房间：总开关开着，本机页面上的房主（/remote 只认房主凭据） */
  const canOpenNativeRemote = nativeAllowed;
  /** 用本机界面打开别人的房间：桌面端右边嵌着的对方页面先收起来 */
  const openNativeRemote = useCallback(
    (route: RemoteRoute) => {
      showRemoteLocal();
      setNativeRemote(route);
      setNativeHostRoute(route);
      closeMobilePanel(false);
      setContextMenu(undefined);
    },
    [closeMobilePanel, showRemoteLocal],
  );

  // 房主给访客「也让他进…」时能选的房间
  const guestRoomChoices = useMemo(
    () =>
      isOwner
        ? rooms
            .filter((item) => !item.archivedAt)
            .map((item) => ({ id: item.id, name: item.name || item.id }))
        : [],
    [isOwner, rooms],
  );

  // 访客在这个页面里又兑换了一个房间（地址栏换成别的邀请链接）：入口页给了新的身份，切到刚加入的房间
  const guestPropRef = useRef(guest);
  useEffect(() => {
    if (!guest || guestPropRef.current === guest) return;
    guestPropRef.current = guest;
    const next = guestRoomsOf(guest);
    guestRoomsRef.current = next;
    setGuestRooms(next);
    if (guest.roomId !== currentRoomIdRef.current) switchRoom(guest.roomId);
  }, [guest, switchRoom]);

  // 侧栏的房间变了（别处加了房间、某个房间结束了）：重新取一遍各房间的期限和权限
  const switchRoomRef = useRef(switchRoom);
  switchRoomRef.current = switchRoom;
  const guestToken = guest?.token;
  const guestRoomKey = guestToken
    ? rooms
        .map((item) => item.id)
        .sort()
        .join(",")
    : "";
  useEffect(() => {
    if (!guestToken || !guestRoomKey) return;
    const controller = new AbortController();
    void fetchAccess(base, guestToken, controller.signal)
      .then((access) => {
        // 一个房间都进不了时实时通道会说（SESSION_EXPIRED / SESSION_REVOKED），这里不管
        if (access.role !== "guest") return;
        const next = guestRoomsOf(access);
        guestRoomsRef.current = next;
        setGuestRooms(next);
        const pending = pendingGuestRoomRef.current;
        pendingGuestRoomRef.current = undefined;
        if (pending && next.some((item) => item.roomId === pending)) switchRoomRef.current(pending);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [base, guestRefresh, guestRoomKey, guestToken]);

  useEffect(() => {
    localStorage.setItem(storedRoomKey, currentRoomId);
    // 显示着别人的房间时地址是 #@编号/房间，刷新后还回到它；meta 没回来前先不动地址。
    // 要跳的那一条（?message=）已经记在状态里，地址里去掉，刷新后不再跳一次
    const shownRemote = metaLoaded ? nativeRemote : nativeWanted;
    if (shownRemote) {
      const url = new URL(window.location.href);
      url.searchParams.delete("message");
      url.hash = remoteRouteHash(shownRemote);
      if (url.href !== window.location.href)
        window.history.replaceState(
          window.history.state,
          "",
          `${url.pathname}${url.search}${url.hash}`,
        );
      return;
    }
    if (window.location.hash === `#${currentRoomId}`) return;
    window.history.replaceState(window.history.state, "", `#${currentRoomId}`);
  }, [currentRoomId, metaLoaded, nativeRemote, nativeWanted]);

  // 首次载入时带了 #roomId?sessions=all|new（网页版点侧栏「查看全部会话 / 新建子会话」打开）：消费一次并清理 hash
  useEffect(() => {
    const initial = initialHashRouteRef.current;
    if (!initial) return;
    initialHashRouteRef.current = undefined;
    if (initial.roomId === currentRoomId) {
      if (initial.sessionAction === "all") setSessionPanel({ roomId: initial.roomId });
      else if (initial.sessionAction === "create")
        setSessionPanel({ roomId: initial.roomId, create: true });
    }
    if (
      (initial.sessionId || initial.sessionAction) &&
      window.location.hash !== `#${currentRoomId}`
    ) {
      window.history.replaceState(window.history.state, "", `#${currentRoomId}`);
    }
  }, [currentRoomId]);

  // 从外部链接或宿主侧栏切到某个子会话时，等房间列表到位后核对它是否还在；不在（已被删）则退回主对话
  useEffect(() => {
    const pending = externalSessionRef.current;
    if (!pending) return;
    if (pending.roomId !== currentRoomId || sessionId !== pending.sessionId) {
      externalSessionRef.current = undefined;
      return;
    }
    const targetRoom = rooms.find((item) => item.id === currentRoomId);
    if (!targetRoom) return;
    externalSessionRef.current = undefined;
    if (!targetRoom.sessions?.some((item) => item.id === pending.sessionId))
      workspace.switchSession();
  }, [rooms, currentRoomId, sessionId]);

  useEffect(() => {
    const handleHashChange = () => {
      // #@编号/房间（地址栏换过去、点了这样的链接）：本机界面关着时照点侧栏那一行的方式开对方页面，
      // 带着要跳的那一条的跳过去；本机界面打开以后（第 2 步）用本机界面打开。
      // 浏览器里就在这一页换过去：地址栏换的没有点击，开新标签页会被拦，结果什么都没发生
      const route = remoteRouteFromHash();
      if (route && remoteRoutesAllowed) {
        if (canOpenNativeRemote) openNativeRemote(route);
        else setRemoteLink({ route, sameTab: true });
        return;
      }
      const hashRoute = roomRouteFromHash();
      if (hashRoute) {
        if (hashRoute.sessionAction === "all") {
          switchRoom(hashRoute.roomId);
          setSessionPanel({ roomId: hashRoute.roomId });
          window.history.replaceState(window.history.state, "", `#${hashRoute.roomId}`);
        } else if (hashRoute.sessionAction === "create") {
          switchRoom(hashRoute.roomId);
          setSessionPanel({ roomId: hashRoute.roomId, create: true });
          window.history.replaceState(window.history.state, "", `#${hashRoute.roomId}`);
        } else if (hashRoute.sessionId) {
          if (hashRoute.sessionId !== "main")
            externalSessionRef.current = {
              roomId: hashRoute.roomId,
              sessionId: hashRoute.sessionId,
            };
          selectSession(hashRoute.roomId, hashRoute.sessionId);
          window.history.replaceState(window.history.state, "", `#${hashRoute.roomId}`);
        } else {
          switchRoom(hashRoute.roomId);
        }
      } else
        window.history.replaceState(
          window.history.state,
          "",
          nativeRemote ? remoteRouteHash(nativeRemote) : `#${currentRoomId}`,
        );
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, [
    canOpenNativeRemote,
    currentRoomId,
    nativeRemote,
    openNativeRemote,
    remoteRoutesAllowed,
    switchRoom,
  ]);

  // 地址里的别人的房间（刷新、地址栏换过去、飞书卡片的「打开」）：知道是房主、本机 Hive 和桌面端记着的别人的服务器
  // 都到了以后，照点侧栏那一行的方式开对方页面，带着要跳的那一条的跳过去（mac-book #1781/#1808、rd-mini #1821）。
  // 侧栏里没有这台、这个房间时回本机房间提示一句，不进只读的本机界面
  const localSessionKnown = local.enabled !== undefined;
  const remoteListsReady = remote.ready;
  useEffect(() => {
    if (!remoteLink || !metaLoaded) return;
    if (!remoteRoutesAllowed) {
      setRemoteLink(undefined);
      return;
    }
    if (!localSessionKnown || !remoteListsReady) return;
    setRemoteLink(undefined);
    // 地址里的 ?message= 和 #@编号/房间 用过就去掉：刷新后不再开一次
    const url = new URL(window.location.href);
    url.searchParams.delete("message");
    if (remoteRouteFromHash(url.hash, ""))
      url.hash = nativeRemote ? remoteRouteHash(nativeRemote) : `#${currentRoomIdRef.current}`;
    if (url.href !== window.location.href)
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    openRemoteRoute(remoteLink.route, { sameTab: remoteLink.sameTab });
    // openRemoteRoute 每次渲染都是新的；它用到的别人的服务器列表跟着 remoteListsReady 到齐
  }, [remoteLink, metaLoaded, remoteRoutesAllowed, localSessionKnown, remoteListsReady]);

  useEffect(() => {
    if (!awayFromLocal) markSessionRead();
  }, [awayFromLocal, markSessionRead]);
  // 页面在后台时来的消息不算读过（见 markRoomRead），回到前台正看着这个房间时补记
  useEffect(() => {
    if (awayFromLocal) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") markSessionRead();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [awayFromLocal, markSessionRead]);
  // 切到右边别人的房间：本机铺在对话区上的面板（代码、产物、任务目录、进度总览）和右侧栏抽屉收起来，
  // 不然它们一直盖在那一块上，桌面端只好一直藏着对方的页面
  const remoteShownOrigin =
    remoteShown?.origin ?? (nativeRemote ? `native:${nativeRemote.key}` : undefined);
  // 桌面端从别处把对方页面放到了右边（它自己的菜单、通知、链接）：本机界面那一层也收起，右边只放一样
  const remoteShownKey = remoteShown
    ? `${remoteShown.origin}#${remoteShown.roomId ?? ""}`
    : undefined;
  useEffect(() => {
    if (remoteShownKey) setNativeRemote(undefined);
  }, [remoteShownKey]);
  useEffect(() => {
    if (!remoteShownOrigin) return;
    setRetryModelFor(undefined);
    setWorkspaceOpen(false);
    setArtifactsOpen(false);
    setWorktreesOpen(false);
    setProgressPanel(undefined);
    setMobilePanel((current) => (current === "members" ? undefined : current));
  }, [remoteShownOrigin]);
  // 对方页面顶栏的「收起左侧栏」：切的是这边的左侧栏；窄窗口里左侧栏是抽屉，打开 / 关上抽屉
  const onRemoteSidebarToggle = remote.remote?.onSidebarToggle;
  useEffect(() => {
    if (!onRemoteSidebarToggle) return;
    return onRemoteSidebarToggle(() => {
      if (window.matchMedia?.("(max-width: 720px)").matches) {
        setMobilePanel((current) => (current === "rooms" ? undefined : "rooms"));
        return;
      }
      animateLayout(() =>
        setRoomsCollapsed((current) => {
          localStorage.setItem(storedRoomsCollapsedKey, String(!current));
          return !current;
        }),
      );
    });
  }, [onRemoteSidebarToggle]);
  useRoomConnection({
    meta,
    username,
    authToken,
    base,
    currentRoomId,
    room,
    refreshRooms,
    // 房间被归档、删掉时自动换房间：不把人从右边别人的房间拉回来；点了通知才切回本机
    switchRoom: switchRoomInPlace,
    showRoom: switchRoom,
    onAttachmentSpace: local.roomStorageUpdates?.publishSpace,
    onRoomCleared: () => {
      workspace.jump.beginNavigation(currentRoomId);
      setSessionId(undefined);
      setSessionPanel(undefined);
    },
    showMessage: (roomId, id, seq) => {
      showLocalRoom();
      openRoomMessage(roomId, id, seq);
    },
    roomName: roomNameOf,
    currentSessionId: sessionId,
    upsertRoom,
    removeRoom,
    onAccessLost,
    setConnectionState,
    setError,
    setArtifactsEpoch,
    setPendingNewMessages,
    setRecallCandidateId,
    setWorktreeNotices,
    worktreeNoticeVersion,
    setPendingAnswers,
    notificationPreferencesRef,
    slowOpsRef,
    pendingRef,
    setIncidentAttention,
    onPluginsChanged,
    attentionRef,
    globalEventsRef,
  });
  // useRoomList 已保留待补查的缺项。只清理明确删除或完整查询确认消失的子话题，
  // 不因删除请求迟到把用户从已经切到的其它会话拉回主对话。
  const previousRooms = useRef(rooms);
  useLayoutEffect(() => {
    const before = previousRooms.current;
    previousRooms.current = rooms;
    const removed = new Set<string>();
    const byId = new Map(rooms.map((item) => [item.id, item]));
    // 断线重连时可能只拿到完整列表，没有单独的删房事件。旧批次不能出现在同名新房间。
    const gone = before.filter((item) => byId.get(item.id)?.createdAt !== item.createdAt);
    if (gone.length) {
      if (gone.some((item) => item.id === currentRoomId)) worktreeNoticeVersion.current++;
      setWorktreeNotices((current) => {
        if (!gone.some((item) => current.has(item.id))) return current;
        const next = new Map(current);
        for (const item of gone) next.delete(item.id);
        return next;
      });
    }
    for (const old of before) {
      const next = byId.get(old.id);
      if (!next || !old.sessions || next.sessions === old.sessions) continue;
      const present = new Set(next.sessions?.map((item) => item.id));
      for (const { id } of old.sessions) {
        if (id === "main" || present.has(id)) continue;
        removed.add(id);
        localStorage.removeItem(draftStorageKey(username, sessionReadKey(old.id, id)));
      }
    }
    if (!removed.size) return;
    if (sessionId && removed.has(sessionId)) {
      // 另一窗口删除当前话题后，编辑器和发送按钮的按键都不能落到主对话草稿上。
      if (document.activeElement?.closest("#main-content :is(.composer-input, .composer-actions)"))
        sessionTitleButton(currentRoomId)?.focus({ preventScroll: true });
      workspace.switchSession();
    }
    if (sessionPanel?.source?.sessionId && removed.has(sessionPanel.source.sessionId))
      closeSessionPanel();
    if (currentRoom?.sessions !== before.find((item) => item.id === currentRoomId)?.sessions)
      setArtifactsEpoch((value) => value + 1);
    room.dropSessions(removed);
    dropSessionActivity(removed);
    attentionRef.current?.markRoomsSeen([], removed);
    for (const pending of pendingRef.current?.pending ?? [])
      if (pending.payload.sessionId && removed.has(pending.payload.sessionId))
        pendingRef.current?.take(pending.clientMessageId);
    if ([...sessionPins].some((id) => removed.has(id)))
      saveSessionPins(new Set([...sessionPins].filter((id) => !removed.has(id))));
    void refreshMentions().catch(() => undefined);
    void refreshTasks().catch(() => undefined);
  }, [rooms]);

  // 切换语言：已经收到的消息、任务、定时按新语言重新显示服务端写的文字
  useEffect(() => {
    const relocalize = <T,>(map: ReadonlyMap<string, T>) =>
      new Map([...map].map(([id, value]) => [id, localizeServerPayload(value)]));
    setMessages((current) => localizeServerPayload(current));
    setInvocations(relocalize);
    setActiveInvocations(relocalize);
    schedules.relocalize();
    setInvocationMessages(relocalize);
  }, [locale]);

  function openActivity(view: ActivityView, trigger?: HTMLElement | null) {
    activityTriggerRef.current = trigger ?? null;
    closeMobilePanel(false);
    setIncidentsView(undefined);
    setSchedulesOpen(false);
    setActivityView(view);
    if (view === "mentions") void refreshMentions().catch(() => undefined);
    if (view === "tasks") void refreshTasks().catch(() => undefined);
  }

  /** 打开「进展」大面板（开着时再点入口就关上）；关上后焦点回到点的那个按钮 */
  function toggleProgress(trigger: HTMLElement | null) {
    if (progressPanel) {
      closeProgress();
      return;
    }
    progressTriggerRef.current = trigger;
    closeMobilePanel(false);
    setWorkspaceOpen(false);
    setArtifactsOpen(false);
    setWorktreesOpen(false);
    setProgressPanel({ nonce: Date.now() });
    void whiteboardOverview.refresh().catch(() => undefined);
  }

  function closeProgress() {
    setProgressPanel(undefined);
    const trigger = progressTriggerRef.current;
    // 工作室里跳原文时，先把入口交给接下来打开的弹窗，方便关上后回焦。
    // 延迟到下一帧会从消息详情或进展抽屉抢走焦点。
    if (workspace.roomViewOpen) {
      returnFocus(panelTrigger(trigger));
      return;
    }
    window.requestAnimationFrame(() => panelTrigger(trigger)?.focus());
  }

  /** 侧栏「进展」入口上的数：所有没归档房间的阻塞、进行中 */
  const progressCounts = useMemo(
    () => overviewCounts(whiteboardOverview.entries.values(), rooms),
    [rooms, whiteboardOverview.entries],
  );

  const boardDestination = useRef<string | undefined>(undefined);
  useEffect(() => {
    const room = boardDestination.current;
    boardDestination.current = undefined;
    if (!room || room !== currentRoomId || awayFromLocal) return;
    if (previewDocked) closeDockedPreview();
    setSidePanelTab("whiteboard");
    if (workspace.roomViewOpen || window.matchMedia?.("(max-width: 1100px)").matches) {
      lastPanelTriggerRef.current = document.querySelector<HTMLButtonElement>(
        "#main-content .members-drawer-toggle",
      );
      setMobilePanel("members");
    } else setMembersCollapsed(false);
  }, [
    currentRoomId,
    workspace.roomViewOpen,
    awayFromLocal,
    setSidePanelTab,
    previewDocked,
    closeDockedPreview,
  ]);

  /** 「进展」里点一条：跳到那个房间里登记它的那条消息；没记消息的打开那个房间右侧栏的「进展」 */
  function openWhiteboardEntry(entry: WhiteboardEntry) {
    if (entry.messageId) {
      openRoomMessage(entry.roomId, entry.messageId, entry.messageSeq);
      return;
    }
    if (workspace.roomViewOpen && entry.roomId !== currentRoomId) {
      // 换房会收起原来的抽屉，等目标工作室就绪再打开它的进展页。
      boardDestination.current = entry.roomId;
      switchRoom(entry.roomId);
      return;
    }
    if (entry.roomId !== currentRoomId) switchRoom(entry.roomId);
    setSidePanelTab("whiteboard");
    if (workspace.roomViewOpen) {
      const origin = progressTriggerRef.current;
      lastPanelTriggerRef.current =
        origin instanceof HTMLButtonElement && origin.getClientRects().length
          ? origin
          : document.querySelector<HTMLButtonElement>("#main-content .members-drawer-toggle");
      setMobilePanel("members");
    } else if (window.matchMedia?.("(max-width: 1100px)").matches) setMobilePanel("members");
  }

  function closeActivity() {
    setActivityView(undefined);
    panelTrigger(activityTriggerRef.current)?.focus();
  }

  /** 搜索、提及里点一条：带着序号，没载入的旧消息先补拉再跳（以前同房间的直接没反应） */
  function openMessage(message: ChatMessage) {
    openRoomMessage(message.roomId, message.id, message.seq);
  }

  function openRoomMessage(roomId: string, messageId: string, messageSeq?: number) {
    if (roomId === currentRoomId) {
      if (messageSeq !== undefined && !messages.some((message) => message.id === messageId))
        void locateMessage({ messageId, messageSeq });
      else jumpToMessage(messageId);
      return;
    }
    if (messageSeq === undefined) setCrossRoomJumpId(messageId, roomId);
    else setCrossRoomJump({ roomId, messageId, messageSeq });
    switchRoom(roomId);
  }

  // 开在客户端「别人的服务器」里、人点了客户端替这一页弹的 @ 我：客户端打开房间以后让这里跳到那一条。
  // 一律等那个房间的消息到了再跳（刚整页载入时还没连上，同一个房间也一样等）
  useDesktopJump(({ roomId, messageId, messageSeq }) => {
    setCrossRoomJump({ roomId, messageId, ...(messageSeq === undefined ? {} : { messageSeq }) });
    switchRoom(roomId);
  });

  // 开在客户端「别人的服务器」里、人在宿主侧栏点了指定子会话或「查看全部会话 / 新建子会话」：直接同页切换，不重载
  useDesktopSession(({ roomId, sessionId: nextSession, action }) => {
    if (action === "all") {
      switchRoom(roomId);
      setSessionPanel({ roomId });
      return;
    }
    if (action === "create") {
      switchRoom(roomId);
      setSessionPanel({ roomId, create: true });
      return;
    }
    if (nextSession) {
      if (nextSession !== "main") externalSessionRef.current = { roomId, sessionId: nextSession };
      else externalSessionRef.current = undefined;
      selectSession(roomId, nextSession);
    }
  });

  function openSchedules(trigger?: HTMLElement | null) {
    schedulesTriggerRef.current = trigger ?? null;
    closeMobilePanel(false);
    setActivityView(undefined);
    setIncidentsView(undefined);
    setSchedulesOpen(true);
    schedules.markSeen();
    void schedules.refresh().catch(() => undefined);
  }

  function closeSchedules(restoreFocus = true) {
    setSchedulesOpen(false);
    if (restoreFocus) panelTrigger(schedulesTriggerRef.current)?.focus();
  }

  // 全局快捷键：⌘K 搜索、⌘P 跳转、⌘J 下一个要处理的、? 或 ⌘/ 快捷键帮助（定义见 shortcuts.ts）
  const lastAttentionIdRef = useRef<string | undefined>(undefined);
  function jumpToNextAttention() {
    const items = attentionRef.current?.items ?? [];
    const next = nextAttention(items, lastAttentionIdRef.current);
    if (!next) {
      setGotoNotice(t("现在没有要你处理的任务。"));
      return;
    }
    lastAttentionIdRef.current = next.invocation.id;
    setGotoNotice(
      t("要处理的第 {0}/{1} 条 · @{2} · {3}", {
        0: items.indexOf(next) + 1,
        1: items.length,
        2: next.invocation.agentName,
        3: attentionLabels[next.kind],
      }),
    );
    attentionRef.current?.open(next.invocation);
  }
  useEffect(() => {
    if (!gotoNotice) return;
    const timer = window.setTimeout(() => setGotoNotice(undefined), 2_500);
    return () => window.clearTimeout(timer);
  }, [gotoNotice]);
  const shortcutActionsRef = useRef<Record<ShortcutId, () => void> | undefined>(undefined);
  shortcutActionsRef.current = {
    search: () => {
      setGotoOpen(false);
      setActivityView((current) => (current === "search" ? undefined : "search"));
    },
    goto: () => {
      setActivityView(undefined);
      setGotoOpen((open) => !open);
    },
    "next-attention": () => {
      setGotoOpen(false);
      jumpToNextAttention();
    },
    help: () => {
      if (shortcutsOpen) {
        closeShortcuts();
        return;
      }
      shortcutsTriggerRef.current = null;
      setShortcutsOpen(true);
    },
  };
  const studioDialogOpen =
    workspace.roomViewOpen && Boolean(jump.studioMessage || workspace.share.shareMode);
  useEffect(() => {
    const foregroundDialogSelector = [
      ".studio-message-dialog",
      ".studio-chat-dialog",
      ".office-output",
      ".office-overview",
      ".office-appearance",
      ".office-pending",
      ".attachment-lightbox",
      ".file-preview-backdrop",
      ".confirm-dialog",
      "dialog[open]",
    ].join(", ");
    const onKeyDown = (event: KeyboardEvent) => {
      const id = matchShortcut(event);
      if (!id) return;
      // 单键 ? 不打断别的弹窗（它们自己处理按键）
      if (event.key === "?" && document.querySelector("dialog[open], [aria-modal='true']")) return;
      event.preventDefault();
      // 工作室弹层（消息详情、分享、工位输出、窄屏房间对话、房间动态、工位形象、待处理）
      // 以及挂在顶层的预览和确认弹窗开着时，不在背后唤起全局面板，也不把 ⌘P 等按键留给浏览器。
      if (studioDialogOpen || document.querySelector(foregroundDialogSelector)) return;
      shortcutActionsRef.current?.[id]();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [studioDialogOpen]);

  function roomNameOf(roomId: string, id?: string) {
    const room = rooms.find((item) => item.id === roomId);
    const title = id && room?.sessions?.find((item) => item.id === id)?.title;
    const name = room?.name ?? roomId;
    return title ? name + " / " + title : name;
  }
  const attentionAgents = useMemo(() => {
    const names = new Map<string, string>();
    const add = (name: string) => {
      const key = name.toLocaleLowerCase();
      if (!names.has(key)) names.set(key, name);
    };
    // 即使暂时离线或切到别的房间，仍能看到和清除已经选中的 Agent。
    if (attentionAgent) add(attentionAgent);
    for (const participant of participants) {
      if (participant.type === "agent" && !participant.hidden) add(participant.username);
    }
    for (const invocation of activeInvocations.values()) add(invocation.agentName);
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [activeInvocations, attentionAgent, participants]);
  // 侧栏「需要你处理」里的故障单和规则提议：选了只看某个 Agent 时故障单藏起来、规则提议按提的 Agent 筛
  const incidentAttention = incidentAttentionForAgent(incidents.attentionItems, attentionAgent);
  const attention = useAttention({
    username,
    isOwner,
    // 右边放着别人的房间时本机没有正看着的房间：当前房间的提醒照常弹
    currentRoomId: viewingRoomId,
    currentSessionId: sessionId,
    activeInvocations,
    messages: room.messages,
    preferences: { delivery: attentionDelivery, sound: attentionSound, agent: attentionAgent },
    roomName: roomNameOf,
    onOpen: ({ roomId, invocation }) => {
      locateAttention(invocation, taskMessageSeq(invocation));
      // 同一个房间不换（switchRoom 自己会跳过），右边放着别人的房间时切回本机
      switchRoom(roomId);
    },
    seen: readState.seenInvocations,
    onSeen: readState.markInvocationsSeen,
    clearedAt: readState.unseenClearedAt,
    onClearRooms: readState.markRoomsUnseenCleared,
  });
  const sessionStatus = useMemo(
    () =>
      sessionStatuses(new Map([...activeInvocations, ...room.invocations]).values(), {
        username,
        isOwner,
      }),
    [activeInvocations, room.invocations, username, isOwner],
  );
  // 这个页面开在桌面端「别人的服务器」窗口里时，把房间汇报给主进程：本机侧栏据此列出别人的房间
  // （见 desktop-rooms-report.ts；在浏览器里打开时没有人听）。等你处理的数用 attention.byRoom，
  // 和这个窗口自己侧栏房间行上的数一样按身份算：访客、成员不会在本机侧栏看到别人的待答数（#28）
  useDesktopRoomsReport({
    name: meta?.name,
    rooms,
    currentRoomId,
    currentSessionId: sessionId,
    readSeqs,
    mentionMessages,
    taskCounts: roomTaskCounts,
    attentionCounts: attention.byRoom,
    sessionStatus,
  });
  attentionRef.current = attention;

  // 标签页图标的小圆点和标题前缀：需要你处理 > 有任务在跑（你派的或当前房间的） > 做完未看。
  // 和侧栏标记一样是被动显示，不受「任务提醒」开关影响
  useFaviconBadge({
    attention: attention.items.filter((item) => item.kind !== "unseen").length,
    running: [...activeInvocations.values()].filter(
      (invocation) =>
        isInFlight(invocation) &&
        (invocation.roomId === currentRoomId || concernsMe(invocation, { username, isOwner })),
    ).length,
    unseen: [...attention.unseenByRoom.values()].reduce((sum, count) => sum + count, 0),
  });

  const localAgentsByName = useMemo(
    () => new Map(local.agents.map((agent) => [agent.name.toLocaleLowerCase(), agent])),
    [local.agents],
  );
  const localAppearanceKey = useMemo(
    () =>
      local.agents
        .map(
          (agent) => `${agent.name}:${agent.avatar ?? ""}:${agent.model ?? ""}:${agent.provider}`,
        )
        .join("|"),
    [local.agents],
  );
  const prevLocalAppearanceRef = useRef(localAppearanceKey);
  useEffect(() => {
    const prev = prevLocalAppearanceRef.current;
    prevLocalAppearanceRef.current = localAppearanceKey;
    if (prev && prev !== localAppearanceKey && activeInvocations.size > 0) {
      void refreshTasks().catch(() => undefined);
    }
  }, [localAppearanceKey, activeInvocations.size, refreshTasks]);
  const runningAgentsByRoom = useMemo(() => {
    const map = new Map<string, RunningAgentItem[]>();
    for (const [roomId, list] of roomRunningInvocations) {
      map.set(
        roomId,
        list.map((invocation) => ({
          id: invocation.id,
          name: invocation.agentName,
          startedAt: invocation.startedAt ?? invocation.createdAt ?? "",
          logo: resolveRunningAgentLogo(invocation, {
            currentRoomId: viewingRoomId,
            currentRoomAvatars: agentAvatarByName,
            localAgents: localAgentsByName,
          }),
        })),
      );
    }
    return map;
  }, [agentAvatarByName, localAgentsByName, roomRunningInvocations, viewingRoomId]);

  // 首次引导的「连 IM」一步：看这个房间有没有连上飞书或微信。
  // 服务端说这个 Hive 做过引导了就一次都不挂（挂上再收起会闪）；isOwner 本来就要等 /api/meta 回来
  const showOnboarding =
    onboardingWanted && isOwner && Boolean(username) && !onboardingDoneOnServer;
  useEffect(() => {
    if (!showOnboarding || !authToken || imDialogOpen) return;
    let cancelled = false;
    listImConnections(base, authToken, currentRoomId)
      .then((connections) => {
        if (!cancelled) setImConnected(connections.length > 0);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authToken, base, currentRoomId, imDialogOpen, showOnboarding]);

  // 首次引导的「设房主密码」一步：只有 Hive 所在电脑和房主设备上有（别处改不了）；设置弹窗关上时重新查，刚设好就打勾
  const ownerPasswordStepEnabled = Boolean(
    (local.ownerAccess ?? local.enabled) && local.ownerPasswordStatus,
  );
  const { ownerPasswordStatus } = local;
  const [ownerPassword, setOwnerPassword] = useState<OwnerPasswordStatus>();
  useEffect(() => {
    if (!showOnboarding || !ownerPasswordStepEnabled || settingsOpen) return;
    let cancelled = false;
    ownerPasswordStatus().then(
      (next) => {
        if (!cancelled) setOwnerPassword(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [ownerPasswordStatus, ownerPasswordStepEnabled, settingsOpen, showOnboarding]);

  /** 反馈弹窗的诊断：最近失败的调用（能看到的房间）、Server 所在电脑的环境 */
  const loadFeedbackDiagnostics = useCallback(async (): Promise<FeedbackDiagnostics> => {
    const response = await fetch(`${base}/api/feedback/diagnostics`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
    return localizeServerPayload((await response.json()) as FeedbackDiagnostics);
  }, [authToken, base]);

  // 主界面导览（tour.ts）：首屏到了、第一次用的清单做完或关掉之后自动出一次；状态栏最右边的「导览」随时重看。
  // 沙箱预览、嵌在别人桌面端里、右边放着别人的房间时不自动出
  const mainTour = useMainTour({
    base,
    token: authToken,
    role: guest ? "guest" : isOwner ? "owner" : undefined,
    serverSeen: meta?.toursSeen,
    ready:
      Boolean(username && meta) &&
      room.messagesLoaded &&
      !showOnboarding &&
      !meta?.sandbox &&
      !embedded &&
      !remoteShown &&
      !nativeRemote,
    reduceMotion,
  });

  // 首屏：消息快照到了，或者停在填用户名的页面上，就收起启动加载画面
  useAppReady(!username || room.messagesLoaded);
  const loadingStatus: LoadingStatus = {
    phase: !meta ? "connecting" : room.loadingPhase,
    error:
      error ??
      (connectionState === "offline"
        ? t("与 Hive Server 的连接已中断，正在自动重试。")
        : undefined),
    retrying: !error && connectionState === "offline",
  };
  useAppLoadingStatus(loadingStatus);

  if (!username) {
    return (
      <LoginDialog
        reduceMotion={reduceMotion}
        onJoin={(nextUsername) => {
          localStorage.setItem(storedUsernameKey, nextUsername);
          setUsername(nextUsername);
          if (messageNotifications !== "off") void ensureNotificationPermission();
        }}
      />
    );
  }

  async function ensureNotificationPermission(): Promise<boolean> {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      return false;
    }
    const permission =
      Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
    setNotificationPermission(permission);
    return permission === "granted";
  }

  function dismissNotificationPrompt() {
    setNotificationPromptDismissed(true);
    localStorage.setItem(storedNotificationPromptDismissedKey, "true");
  }

  async function updateMessageNotifications(mode: MessageNotificationMode) {
    // 客户端替页面弹、或者浏览器根本不让这个地址弹时，不用等页面自己的授权：人选什么就记什么
    const next =
      mode !== "off" && systemNoticeSource() === "page" && !(await ensureNotificationPermission())
        ? "off"
        : mode;
    setMessageNotifications(next);
    localStorage.setItem(storedMessageNotificationsKey, next);
    localStorage.setItem(storedMessageNotificationsChosenKey, "true");
  }

  async function updateAttentionDelivery(next: AttentionDelivery) {
    // 选系统通知时顺便请求授权；没授权也照样生效，退回页面内提示
    if (next === "system") await ensureNotificationPermission();
    setAttentionDelivery(next);
    localStorage.setItem(storedAttentionDeliveryKey, next);
  }

  function closeOnboarding() {
    finishOnboarding(localStorage);
    setOnboardingWanted(false);
    // 也记到 Hive 上：换设备、换浏览器登录不再弹。没记成不影响这次（本机已经记了），只是换设备时还会再弹一次
    if (authToken) void finishOnboardingOnServer(base, authToken).catch(() => undefined);
  }

  const onboardingSteps: OnboardingStep[] = [
    {
      id: "agent",
      title: t("接入一个 Agent"),
      description: t(
        "选 Claude Code、Codex CLI 等命令行 Agent，在这台电脑上一键启动，或复制命令到别的电脑运行。",
      ),
      action: t("接入 Agent"),
      done: participants.some((participant) => participant.type === "agent"),
      onAction: (trigger) => {
        setOnboardingOpen(false);
        openAgentDialog(trigger);
      },
    },
    {
      id: "notifications",
      title: t("打开通知"),
      description: t("Agent 等你回答、失败或做完时，切到别的页面也能收到提醒。"),
      action: t("允许通知"),
      done: notificationPermission === "granted" || systemNoticeSource() === "desktop",
      ...(systemNoticeSource() === "insecure"
        ? {
            unavailable: t(
              "这个地址不是 https，浏览器不让弹系统通知，用 SuperHive 客户端打开能收到；页面内照样会提醒。",
            ),
          }
        : systemNoticeSource() === "page" &&
            (notificationPermission === "unsupported" || notificationPermission === "denied")
          ? {
              unavailable:
                notificationPermission === "unsupported"
                  ? t("当前浏览器不支持系统通知，页面内照样会提醒。")
                  : t("通知被浏览器阻止了，可以在站点权限里重新允许；页面内照样会提醒。"),
            }
          : {}),
      onAction: () => void ensureNotificationPermission(),
    },
    ...(ownerPasswordStepEnabled
      ? [
          {
            id: "password" as const,
            title: t("设个房主密码"),
            description: t("手机、iPad、别的电脑打开地址输密码就能进，不用每次扫码。"),
            action: t("去设置"),
            done: ownerPassword?.set === true,
            onAction: () => {
              setOnboardingOpen(false);
              setSettingsTab("devices");
              setSettingsOpen(true);
              void revealOwnerPassword();
            },
          },
        ]
      : []),
    {
      id: "im",
      title: t("连上飞书或微信"),
      description: t("扫码后，在手机上就能给房间发消息、收结果、回答提问。"),
      action: t("连接 IM"),
      done: imConnected,
      onAction: () => {
        setOnboardingOpen(false);
        setImFocus(undefined);
        setImDialogOpen(true);
      },
    },
  ];

  async function updatePresenceNotifications(next: boolean) {
    const enabled = next && (await ensureNotificationPermission());
    setPresenceNotifications(enabled);
    localStorage.setItem(storedPresenceNotificationsKey, String(enabled));
  }

  /**
   * 邀请链接直接指向当前房间的 Web UI：生产环境由 Hive Server 托管页面，用对外地址；
   * 开发环境页面由 Vite 提供，沿用当前页面地址。
   */
  function inviteLink(): string {
    const origin = resolveShareBase({
      development: import.meta.env.DEV,
      location: window.location,
      advertisedUrl: shareAddress.selected?.url ?? meta?.httpUrl,
      chosen: shareAddress.chosen,
      external: shareAddress.selected?.kind === "public",
    });
    return `${origin}/#${currentRoomId}`;
  }

  async function copyCommand(command: string) {
    if (!meta) return;
    setCopyError(undefined);
    try {
      await copyTextToClipboard(command);
      setCopiedCommand(command);
      setAgentConnected(true);
      window.setTimeout(() => setCopiedCommand(undefined), 1500);
    } catch {
      setCopiedCommand(undefined);
      setCopyError(t("浏览器未允许自动复制，请选中上方命令后手动复制。"));
    }
  }

  function agentChanges() {
    const changes = Object.entries(roomAgentChanges).map(([id, join]) => ({ id, join }));
    return changes.length ? { agentChanges: changes } : {};
  }

  async function roomRequest(
    path: string,
    method: "POST" | "PATCH",
    body: Record<string, unknown>,
  ): Promise<RoomSummary> {
    if (!meta) throw new Error(t("尚未连接 Hive Server。"));
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body.agentChanges && local.localOwnerToken
          ? { "X-Hive-Owner": local.localOwnerToken }
          : {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 409 && method === "POST")
      throw new Error(t("房间 ID 已存在，请换一个。"));
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => ({}));
      if (response.status === 409 && isRoomChanged(failure)) throw roomChangedError();
      throw new Error(serverError(failure) ?? t("房间操作失败 ({0})", { 0: response.status }));
    }
    const payload = (await response.json()) as { room: RoomSummary };
    applyRoomWrite(payload.room, method, body);
    if (body.agentChanges && local.enabled) void local.refreshAgents().catch(() => undefined);
    return payload.room;
  }

  /**
   * 写入可能在弹窗关闭、切房或同名重建后才返回。回执只更新当初发起请求的弹窗，
   * 弹窗是否还开着交给 afterSave 判断要不要继续。
   */
  async function submitRoomDialog<T>(
    save: () => Promise<T>,
    afterSave?: (result: T, dialogOpen: boolean) => void,
  ) {
    const dialog = roomDialogRef.current;
    if (!dialog || roomDialogStale || roomDialogBusy) return;
    setRoomDialogBusy(true);
    setRoomDialogError(undefined);
    try {
      const result = await save();
      const dialogOpen = roomDialogRef.current === dialog;
      if (dialogOpen) closeRoomDialog();
      afterSave?.(result, dialogOpen);
    } catch (reason) {
      if (roomDialogRef.current !== dialog) return;
      if (isRoomChanged(reason)) invalidateRoomDialog();
      else setRoomDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (roomDialogRef.current === dialog) setRoomDialogBusy(false);
    }
  }

  async function submitCreateRoom() {
    const id = roomDialogId.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      setRoomDialogError(t("房间 ID 只能包含字母、数字、下划线和连字符。"));
      return;
    }
    await submitRoomDialog(
      () =>
        roomRequest("/api/rooms", "POST", {
          ...agentChanges(),
          id,
          name: roomDialogName.trim() || id,
          createdBy: username,
          ...(roomDialogWorkspace.trim() ? { workspace: roomDialogWorkspace.trim() } : {}),
        }),
      (room, dialogOpen) => {
        if (dialogOpen) switchRoom(room.id);
      },
    );
  }

  /** 能设为主 Agent 的：当前房间里的 Agent（别的房间的成员这里拿不到） */
  function leadCandidates(room: RoomSummary): string[] {
    if (room.id !== currentRoomId) return [];
    return participants
      .filter((participant) => participant.type === "agent" && !participant.hidden)
      .map((participant) => participant.username)
      .sort((a, b) => a.localeCompare(b));
  }

  async function copyForMenu(text: string) {
    try {
      await copyTextToClipboard(text);
    } catch {
      setError(t("浏览器未允许自动复制。"));
    }
  }

  /**
   * 侧栏房间行右边的状态：转圈只算进行中（排队的不算），和「Agent 任务」弹窗同一个口径；
   * 计数和「需要你处理」同一个口径（见 useAttention 的 lists）：房主是整个房间等人回答和需要处理的，
   * 和弹窗里的数一样；访客、成员只算和自己有关的；本机选了 Agent 时只算那个 Agent 的。
   * 当前房间不标未读，已归档的什么都不标。分组折叠后组头按它汇总
   */
  function roomStatusOf(room: RoomSummary): RoomRowStatus {
    if (room.archivedAt) return { running: 0, attention: 0, unread: false };
    const counts = roomTaskCounts.get(room.id);
    const runningAgents = runningAgentsByRoom.get(room.id);
    return {
      running: counts?.running ?? 0,
      ...(runningAgents?.length ? { runningAgents } : {}),
      attention: attention.byRoom.get(room.id)?.count ?? 0,
      unread:
        (room.id !== viewingRoomId || !!room.sessions?.length) && roomHasUnread(room, readSeqs),
    };
  }

  const panelRoom = rooms.find((item) => item.id === sessionPanel?.roomId && !item.archivedAt);
  function closeSessionPanel() {
    setSessionPanel(undefined);
    if (sessionPanel?.trigger)
      returnFocus(
        sessionPanel.trigger.isConnected
          ? sessionPanel.trigger
          : (sessionPanel.fallback ?? sessionTitleButton(sessionPanel.roomId)),
      );
  }
  function selectSession(roomId: string, id: string) {
    if (room.sessionRemoved(id)) return;
    closeSessionPanel();
    if (mobilePanel === "rooms") closeMobilePanel();
    switchRoom(roomId);
    workspace.switchSession(id === "main" ? undefined : id, roomId);
    if (id !== "main") setExpandedSessions((current) => ({ ...current, [roomId]: true }));
  }
  function saveSessionPins(pins: Set<string>) {
    setSessionPins(pins);
    localStorage.setItem("superhive.session-pins", JSON.stringify([...pins]));
  }
  function directoryOf(item: RoomSummary): SessionDirectory {
    return {
      room: item,
      readSeqs,
      status: sessionStatus,
      pins: sessionPins,
      current: item.id === viewingRoomId ? (sessionId ?? "main") : undefined,
      select: (id: string) => selectSession(item.id, id),
      canManage: isOwner,
      canCreate: !!authToken,
      pin: (id) => {
        const pins = new Set(sessionPins);
        if (pins.has(id)) pins.delete(id);
        else pins.add(id);
        saveSessionPins(pins);
      },
      write: async (change) => {
        const result = await saveSession(base, authToken, item, change);
        if (room.sessionRemoved(result.id)) return result.id;
        setRooms((current) =>
          current.map((room) => {
            if (room.id !== item.id) return room;
            if (room.sessions !== item.sessions) {
              // 写入期间有新通知时，只合并本次创建、改名或删除的目标，不覆盖并发变动。
              if (!("id" in change) && !room.sessions?.some((s) => s.id === result.id)) {
                const created = result.sessions?.find((s) => s.id === result.id);
                const main = result.sessions?.find((s) => s.id === "main");
                if (created && main)
                  return { ...room, sessions: [...(room.sessions ?? [main]), created] };
              }
              if ("id" in change && "title" in change) {
                const before = item.sessions?.find((s) => s.id === change.id);
                const renamed = result.sessions?.find((s) => s.id === change.id);
                if (before && renamed && room.sessions?.some((s) => s.id === change.id)) {
                  return {
                    ...room,
                    sessions: room.sessions.map((s) =>
                      s.id === change.id && s.title === before.title
                        ? { ...s, title: renamed.title }
                        : s,
                    ),
                  };
                }
                return room;
              }
              if (!("confirm" in change) || !room.sessions?.some((s) => s.id === change.id))
                return room;
              const kept = room.sessions.filter((s) => s.id !== change.id);
              return { ...room, sessions: kept.length > 1 ? kept : undefined };
            }
            return result.room ?? { ...room, sessions: result.sessions };
          }),
        );
        return result.id;
      },
    };
  }

  /** 侧栏里的一个房间：置顶的放进「已置顶」区块并可拖动排序；其余的按活跃度排，不能拖 */
  function renderRoomItem(room: RoomSummary, index: number, pinned: boolean) {
    const placement = pinned ? roomReorder.itemStyle(room.id, index) : undefined;
    const reorderProps = pinned ? roomReorder.itemProps(room.id) : undefined;
    const status = roomStatusOf(room);
    const hasSessions = !room.archivedAt && !!room.sessions?.length;
    const expanded = hasSessions && (expandedSessions[room.id] ?? room.id === viewingRoomId);
    const active = room.id === viewingRoomId && !expanded && !sessionId;
    const hasStatus = Boolean(
      room.archivedAt || status.running > 0 || status.attention > 0 || status.unread,
    );
    const hasActions = !room.archivedAt || isOwner;
    const hasTaskPair = status.running > 0 && status.attention > 0;
    return (
      <div
        key={room.id}
        {...reorderProps}
        {...longPress}
        onPointerDown={(event) => {
          if (
            isPortalBubble(event) ||
            (event.target as Element).closest(
              ".session-branch,.session-expand,.room-item-actions,.room-item-more",
            )
          )
            return;
          reorderProps?.onPointerDown(event);
          longPress.onPointerDown(event);
        }}
        onContextMenu={(event) => openRoomMenu(event, room)}
        style={placement?.style}
        className={`room-item ${pinned ? "pinned" : ""} ${active ? "active" : ""} ${room.archivedAt ? "archived" : ""} ${placement?.dragging ? "dragging" : ""}`}
      >
        <div className={hasTaskPair ? "room-item-row has-task-pair" : "room-item-row"}>
          {pinned && (
            <span className="room-drag-handle" aria-hidden="true" data-no-long-press="">
              <DragDotsGlyph />
            </span>
          )}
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
              onClick={() =>
                setExpandedSessions((current) => ({ ...current, [room.id]: !expanded }))
              }
            >
              <SessionChevron />
            </IconButton>
          )}
          <Tooltip
            title={room.name}
            content={[
              !room.archivedAt && t("{0} 在线", { 0: room.onlineCount }),
              room.branch &&
                t("工作区 {0} 当前分支：{1}", { 0: room.workspace ?? "", 1: room.branch }),
              pinned && t("已置顶，拖动可调整顺序（Alt + ↑/↓ 也可以）"),
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            <Pressable
              className="room-item-main"
              aria-current={active}
              {...(pinned ? { "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown" } : {})}
              onClick={() => {
                // 再选当前房间时不会触发切房，抽屉也要关上并还回焦点。
                if (mobilePanel === "rooms") closeMobilePanel();
                selectSession(room.id, "main");
              }}
            >
              <span className="room-item-label">
                <span className="room-item-title">
                  <span className="room-item-name"># {room.name}</span>
                  {room.imGroups && <RoomFeishuTag count={room.imGroups} />}
                </span>
              </span>
              {hasStatus && (
                <span className="room-item-status">
                  {room.archivedAt && <span className="room-item-meta">{t("已归档")}</span>}
                  {!room.archivedAt && status.running > 0 && (
                    <RoomRunningMark
                      count={status.running}
                      agents={status.runningAgents}
                      tooltip={runningTasksLabel(status.running, status.runningAgents)}
                      label={t("# {0}：{1} 个任务进行中", {
                        0: room.name,
                        1: status.running,
                      })}
                    />
                  )}
                  {!room.archivedAt && status.attention > 0 && (
                    <Tooltip content={t("{0} 个任务需要处理", { 0: status.attention })}>
                      <span
                        className="room-task attention"
                        role="img"
                        aria-label={t("# {0}：{1} 个任务需要处理", {
                          0: room.name,
                          1: status.attention,
                        })}
                      >
                        {status.attention}
                      </span>
                    </Tooltip>
                  )}
                  {status.unread && (
                    <span
                      className="room-unread"
                      aria-label={t("# {0} 有未读消息", { 0: room.name })}
                    />
                  )}
                </span>
              )}
            </Pressable>
          </Tooltip>
          {hasActions && (
            <div className="room-item-actions" data-no-long-press="">
              {!room.archivedAt && (
                <IconButton
                  size="sm"
                  className="session-add"
                  label={t("在 {0} 新建子会话", { 0: room.name })}
                  aria-haspopup="dialog"
                  onClick={(event) =>
                    setSessionPanel({ roomId: room.id, create: true, trigger: event.currentTarget })
                  }
                >
                  <Icon name="plus" size={14} />
                </IconButton>
              )}
              {isOwner && (
                <IconButton
                  size="sm"
                  className="room-item-manage"
                  label={t("管理房间 {0}", { 0: room.name })}
                  aria-haspopup="dialog"
                  onClick={(event) => openRoomDialog({ mode: "manage", room }, event.currentTarget)}
                >
                  <Icon name="settings" size={14} />
                </IconButton>
              )}
            </div>
          )}
          {/* 触屏和显示多个状态的窄行共用这个入口，菜单保留「新建子会话」和「管理房间…」。 */}
          <div className="room-item-menu-slot" data-no-long-press="">
            <IconButton
              className="room-item-more"
              label={t("{0} 房间的更多操作", { 0: room.name })}
              tooltip={false}
              aria-haspopup="menu"
              aria-expanded={false}
              onClick={(event) => openRoomMenu(event, room, event.currentTarget)}
            >
              <Icon name="more" size={16} />
            </IconButton>
          </div>
        </div>
        {expanded && (
          <SessionBranch
            directory={directoryOf(room)}
            open={(trigger) =>
              setSessionPanel({
                roomId: room.id,
                trigger,
                fallback: trigger
                  .closest(".room-item")
                  ?.querySelector<HTMLElement>(".room-item-main"),
              })
            }
          />
        )}
      </div>
    );
  }

  /** 房间和分组共用「标为已看」，只清完成提醒，消息未读由「标为已读」处理。 */
  function markSeenMenuItems(rooms: readonly RoomSummary[], label: string): ContextMenuItem[] {
    const roomIds: string[] = [];
    let total = 0;
    for (const room of rooms) {
      const count = attention.unseenByRoom.get(room.id);
      if (room.archivedAt || !count) continue;
      roomIds.push(room.id);
      total += count;
    }
    if (!total) return [];
    return [
      {
        label,
        hint: t("{0} 个做完的任务", { 0: total }),
        onSelect: () => attention.clearRooms(roomIds),
      },
    ];
  }

  /** anchor：从触屏上的「⋯」按钮打开时传入，菜单贴着按钮弹出 */
  function openRoomMenu(
    event: ReactMouseEvent<HTMLElement>,
    room: RoomSummary,
    anchor?: HTMLElement,
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    if (anchor && contextMenu?.anchor === anchor) {
      closeContextMenu();
      return;
    }
    const row = event.currentTarget.closest<HTMLElement>(".room-item") ?? event.currentTarget;
    const index = pinnedIds.indexOf(room.id);
    const move = (to: number) => savePinnedRooms(moveRoom(pinnedIds, room.id, to));
    const origin = resolveShareBase({
      development: import.meta.env.DEV,
      location: window.location,
      advertisedUrl: shareAddress.selected?.url ?? meta?.httpUrl,
      chosen: shareAddress.chosen,
      external: shareAddress.selected?.kind === "public",
    });
    setContextMenu({
      ...(anchor
        ? {
            ...anchoredMenuPoint(anchor),
            onTriggerExpanded: (open: boolean) =>
              anchor.setAttribute("aria-expanded", String(open)),
            onReturnFocus: () => {
              // 菜单打开期间任务可能已结束，此时窄栏恢复两个独立按钮。
              const target =
                getComputedStyle(anchor).display === "none"
                  ? row.querySelector<HTMLElement>(".room-item-main")
                  : anchor;
              target?.focus({ preventScroll: true });
            },
          }
        : contextMenuPoint(event)),
      scrollable: true,
      title: `# ${room.name}`,
      items: [
        {
          label: t("打开"),
          hint: t("{0} 在线", { 0: room.onlineCount }),
          disabled: room.id === currentRoomId,
          onSelect: () => switchRoom(room.id),
        },
        ...(!room.archivedAt
          ? [
              {
                label: t("新建子会话"),
                onSelect: () => {
                  const trigger = row.querySelector<HTMLElement>(".room-item-main") ?? undefined;
                  setSessionPanel({
                    roomId: room.id,
                    create: true,
                    ...(trigger ? { trigger } : {}),
                  });
                },
              },
            ]
          : []),
        {
          label: t("标为已读"),
          disabled:
            !roomHasUnread(room, readSeqs) || (room.id === viewingRoomId && !room.sessions?.length),
          onSelect: () => markRoomReadNow(room),
        },
        ...markSeenMenuItems([room], t("标为已看")),
        "separator",
        {
          label: t("复制房间链接"),
          // 局域网关着时链接是 127.0.0.1，只有这台电脑能打开，标出来免得发给别人
          ...(sharingBlocked ? { hint: t("仅本机可打开") } : {}),
          onSelect: () => void copyForMenu(`${origin}/#${room.id}`),
        },
        { label: t("复制房间 ID"), onSelect: () => void copyForMenu(room.id) },
        ...(isOwner
          ? [
              "separator" as const,
              index < 0
                ? {
                    label: t("置顶"),
                    onSelect: () => savePinnedRooms([room.id, ...pinnedIds]),
                  }
                : {
                    label: t("取消置顶"),
                    onSelect: () => savePinnedRooms(pinnedIds.filter((id) => id !== room.id)),
                  },
              // 只有置顶区里能手动排顺序
              ...(index < 0
                ? []
                : [
                    { label: t("移到最前"), disabled: index <= 0, onSelect: () => move(0) },
                    {
                      label: t("上移"),
                      shortcut: "Alt+↑",
                      disabled: index <= 0,
                      onSelect: () => move(index - 1),
                    },
                    {
                      label: t("下移"),
                      shortcut: "Alt+↓",
                      disabled: index >= pinnedIds.length - 1,
                      onSelect: () => move(index + 1),
                    },
                  ]),
              "separator" as const,
              {
                label: t("管理房间…"),
                onSelect: () => {
                  const trigger = row.querySelector<HTMLButtonElement>(".room-item-main");
                  if (trigger) openRoomDialog({ mode: "manage", room }, trigger);
                },
              },
              // 不用先归档，默认房间除外：打开房间设置并展开删除确认（在那里输入房间名）
              ...(room.id !== "general" && local.enabled
                ? [
                    {
                      label: t("删除房间…"),
                      danger: true,
                      disabled: !local.canManage,
                      onSelect: () => {
                        const trigger = row.querySelector<HTMLButtonElement>(".room-item-main");
                        if (!trigger) return;
                        openRoomDialog({ mode: "manage", room }, trigger);
                        setDeleteConfirmOpen(true);
                      },
                    },
                  ]
                : []),
            ]
          : []),
      ],
    });
  }

  /**
   * 房间列表里别人的房间（你进得去的）的右键菜单（触屏是「⋯」和长按）：在新窗口打开（单独的窗口，
   * 点这一行是放在主窗口右边）；你带进这个房间的 Agent（让它离线 / 重新上线、退出房间、在设置里查看，
   * 和「你的 Agent 在别人的服务器上」那一行同一套，菜单项带上名字）；忘掉这个服务器。
   * 标为已读、置顶这些是本机房间的，别人的房间不行，不给
   */
  function openRemoteRoomMenu(
    event: ReactMouseEvent<HTMLElement>,
    entry: RemoteGuestRoom,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    // 菜单项被点掉时它自己就没了，确认弹窗关上后找不到该把焦点还给谁：记下这一行的按钮
    const trigger =
      (anchor ?? event.currentTarget)
        .closest(".room-item")
        ?.querySelector<HTMLElement>(".room-item-main") ?? undefined;
    // 你带进这个房间的 Agent：一段，前面隔一条线；不用去设置页也能管它们（这台设备管不了的置灰）
    const agentItems: ContextMenuItem[] = entry.agents?.length
      ? [
          "separator",
          ...remoteAgentRoomMenu(
            { key: entry.id, roomId: entry.room.id, agents: entry.agents },
            {
              canManage: local.canManage,
              act: (join, action) => void actOnRemoteJoin(join, action, trigger),
              openSettings: openRemoteJoinsSettings,
              named: true,
            },
          ).items,
        ]
      : [];
    // 本机 Hive 记的访客身份到期、被移出了：打开只会到对方的「需要邀请」页，只给重新加入和忘掉（你的 Agent 可能还在里面，照样能管）
    if (entry.via === "hive" && entry.hiveStatus === "ended") {
      setContextMenu({
        ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
        title: t("# {0} · 身份已到期", { 0: entry.room.name }),
        items: [
          { label: t("用新的邀请链接重新加入…"), onSelect: () => openJoinDialog() },
          ...agentItems,
          "separator",
          {
            label: t("忘掉这个服务器…"),
            danger: true,
            onSelect: () => void forgetRemoteServer(entry, trigger),
          },
        ],
      });
      return;
    }
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: `# ${entry.room.name}`,
      items: [
        // 浏览器里点这一行就是在新标签页打开，没有单独的窗口可开
        ...(remote.remote
          ? [{ label: t("在新窗口打开"), onSelect: () => remote.openEntryWindow(entry) }]
          : [
              {
                label: t("在新标签页打开"),
                onSelect: () => openRemoteRoom(entry),
              },
            ]),
        ...(entry.room.sessions?.length
          ? [
              {
                label: t("新建子会话"),
                onSelect: () => openRemoteRoom(entry, { sessionAction: "create" }),
              },
            ]
          : []),
        // 本机界面的开法：总开关 NATIVE_REMOTE_VIEW 关着（第 2 步能发消息之前）时没有这一项
        ...(canOpenNativeRemote && canOpenNatively(entry)
          ? [
              {
                label: t("用本机界面打开（预览）"),
                onSelect: () => openNativeRemote({ key: entry.remoteKey, roomId: entry.room.id }),
              },
            ]
          : []),
        // 客户端替这台服务器的页面弹的系统通知（@ 我、等我回答、我的任务做完）：老版本桌面端没有这个开关
        ...(entry.notify !== undefined && remote.remote?.setNotify
          ? [
              {
                label: entry.notify
                  ? t("不再弹 {0} 的系统通知", { 0: entry.serverName })
                  : t("弹 {0} 的系统通知", { 0: entry.serverName }),
                hint: entry.notify ? t("现在：开") : t("现在：关"),
                onSelect: () => void remote.remote?.setNotify?.(entry.origin, !entry.notify),
              },
            ]
          : []),
        // 本机 Hive 记着这台：@ 我时推到飞书私聊（remote-mentions.tsx）
        ...remoteMentionMenuItems(entry, remote, setError),
        ...agentItems,
        "separator",
        {
          label: t("忘掉这个服务器…"),
          danger: true,
          onSelect: () => void forgetRemoteServer(entry, trigger),
        },
      ],
    });
  }

  /**
   * 打开 `#@编号/房间` 指的别人的房间：点了别人房间里 @ 你的提示、系统通知、飞书卡片（带着要跳的那一条），
   * 刷新、地址栏换过去的（只写房间）。照侧栏点那一行的打开方式开对方页面（主窗口右边、新标签页，
   * 本机 Hive 记着的先要交接码），带着那一条的桌面端再让那一页跳过去，进去就能回（mac-book #1781/#1808）。
   * NATIVE_REMOTE_VIEW 打开以后（第 2 步能发消息），能用本机界面的又到 `#@编号/房间`，带着那一条的跳过去。
   * 侧栏里找不到这台、这个房间时回本机房间，提示一句（rd-mini #1821：不进只读的本机界面）
   */
  function openRemoteRoute(route: RemoteRoute, options: { sameTab?: boolean } = {}) {
    const jump =
      route.messageId === undefined
        ? undefined
        : {
            messageId: route.messageId,
            ...(route.messageSeq === undefined ? {} : { messageSeq: route.messageSeq }),
          };
    // 刚 @ 过你的房间侧栏里可能还没列上（刚被拉进去），按本机 Hive 记着的那台补一行；只写房间的要侧栏里列着
    const entry = jump
      ? remoteMentionEntry(remote, route.key, route.roomId)
      : listedRemoteEntry(remote, route.key, route.roomId);
    if (!entry) {
      showLocalRoom();
      setGotoNotice(t("这个房间已经不在侧栏里了，要回去得用邀请链接重新加入。"));
      return;
    }
    if (canOpenNativeRemote && canOpenNatively(entry)) {
      openNativeRemote(route);
      return;
    }
    openRemoteRoom(entry, {
      ...(jump ? { jump } : {}),
      ...(options.sameTab ? { sameTab: true } : {}),
    });
  }

  /**
   * 「你的 Agent 在别人的服务器上」里只有你的 Agent 在的那一行：点一下、右键（触屏长按）弹出菜单，
   * 直接让它离线 / 重新上线、退出房间，或者到设置里看它。人在客户端里点就行，不用去终端
   */
  function openRemoteAgentMenu(
    event: ReactMouseEvent<HTMLElement>,
    row: RemoteAgentRoom,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    // 确认弹窗关上后焦点回到这一行（菜单项点掉时菜单自己就没了）
    const trigger =
      (anchor ?? event.currentTarget)
        .closest(".room-item")
        ?.querySelector<HTMLElement>(".room-item-main") ?? undefined;
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      ...remoteAgentRoomMenu(row, {
        canManage: local.canManage,
        act: (join, action) => void actOnRemoteJoin(join, action, trigger),
        openSettings: openRemoteJoinsSettings,
      }),
    });
  }

  /**
   * 侧栏菜单里点了：退出房间先问一句；做成了在底下提示一句（一会儿自己消失），没做成的、只做成一半的
   * （退出房间时对方没让它退出）用聊天区上面的红条，要人自己关掉。都马上刷新这一块
   */
  async function actOnRemoteJoin(
    join: RemoteJoin,
    action: RemoteJoinActionKind,
    trigger: HTMLElement | undefined,
  ) {
    if (action === "leave") {
      const confirmed = await confirmLeaveRemoteJoin(join);
      returnFocus(trigger);
      if (!confirmed) return;
    }
    try {
      const result = await runRemoteJoinAction(local, join, action);
      if (result.partial) setError(result.text);
      else setGotoNotice(result.text);
    } catch (reason) {
      setError(remoteJoinActionError(join, action, reason));
    } finally {
      remote.refreshJoins();
    }
  }

  /** 忘掉一个别人的服务器：关掉它的页面、清掉你在那边的访客身份（要回去得重新用邀请链接加入），先问一句 */
  async function forgetRemoteServer(entry: RemoteGuestRoom, trigger: HTMLElement | undefined) {
    const confirmed = await confirmAction({
      title: t("忘掉 {0}？", { 0: entry.serverName }),
      message: remote.remote
        ? t(
            "会关掉它的页面，清掉你在那边的访客身份；要回去得重新用邀请链接加入。只有你的 Agent 还在的房间留在下面。",
          )
        : t(
            "会从侧栏里拿掉它的房间，本机 Hive 不再记着你在那边的访客身份；要回去得重新用邀请链接加入。已经打开的标签页不受影响。",
          ),
      confirmLabel: t("忘掉"),
      danger: true,
    });
    // 关上后焦点回到这一行（真忘掉了这一行已经不在，focus 什么都不做）
    returnFocus(trigger);
    if (!confirmed) return;
    const forgotten = await remote.forget(entry.origin).then(
      () => true,
      (reason: unknown) => {
        setError(String(reason instanceof Error ? reason.message : reason));
        return false;
      },
    );
    // 正用本机界面看着这台的房间：连接已经断了、侧栏也没了这一行，回到本机房间
    if (forgotten && entry.remoteKey && nativeRemote?.key === entry.remoteKey) showLocalRoom();
  }

  /**
   * 分组的右键菜单（触屏是组头的「⋯」和长按）：收起 / 展开、组里全部标为已读；房主还能整组置顶，
   * 置顶后和置顶的房间一样能移到最前、上移、下移（顺序和房间存在同一份置顶里）
   */
  function openRoomGroupMenu(
    event: ReactMouseEvent<HTMLElement>,
    group: RoomGroupMenuTarget,
    anchor?: HTMLElement,
  ) {
    if (isPortalBubble(event)) return;
    event.preventDefault();
    const index = pinnedIds.indexOf(group.id);
    const move = (to: number) => savePinnedRooms(moveRoom(pinnedIds, group.id, to));
    const unread = group.rooms.filter(
      (room) =>
        (room.id !== viewingRoomId || !!room.sessions?.length) && roomHasUnread(room, readSeqs),
    );
    setContextMenu({
      ...(anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event)),
      title: group.label,
      items: [
        { label: group.collapsed ? t("展开") : t("收起"), onSelect: group.toggle },
        {
          label: t("全部标为已读"),
          disabled: unread.length === 0,
          onSelect: () => markRoomReadNow(...unread),
        },
        ...markSeenMenuItems(group.rooms, t("全部标为已看")),
        ...(isOwner
          ? [
              "separator" as const,
              index < 0
                ? {
                    label: t("置顶"),
                    onSelect: () => savePinnedRooms([group.id, ...pinnedIds]),
                  }
                : {
                    label: t("取消置顶"),
                    onSelect: () => savePinnedRooms(pinnedIds.filter((id) => id !== group.id)),
                  },
              ...(index < 0
                ? []
                : [
                    { label: t("移到最前"), disabled: index <= 0, onSelect: () => move(0) },
                    {
                      label: t("上移"),
                      shortcut: "Alt+↑",
                      disabled: index <= 0,
                      onSelect: () => move(index - 1),
                    },
                    {
                      label: t("下移"),
                      shortcut: "Alt+↓",
                      disabled: index >= pinnedIds.length - 1,
                      onSelect: () => move(index + 1),
                    },
                  ]),
            ]
          : []),
      ],
    });
  }

  /** 当前操作所指向的房间会话：房间有子会话时按当前视图精确到主对话或子会话，没有子会话时沿用整房请求 */
  const activeSessionScope = sessionId ?? (currentRoom?.sessions?.length ? "main" : undefined);
  const currentSessionKey = sessionId ?? "main";
  const isNewSessionPending = (participant: Participant | undefined) =>
    participant?.newSessionPending === true ||
    Boolean(participant?.newSessionPendingSessions?.includes(currentSessionKey));
  const isBusyInCurrentSession = (participant: Participant) => {
    if (!activeSessionScope || participant.provider === "openclaw")
      return participant.status === "busy";
    return [...room.invocations.values()].some(
      (item) =>
        item.roomId === currentRoomId &&
        item.agentId === participant.id &&
        item.sessionId === sessionId &&
        (item.status === "running" ||
          item.status === "cancelling" ||
          (item.status === "waiting_human" && !item.finishedAt)),
    );
  };

  /**
   * 在终端里接着本机 Agent 在当前房间的会话：本机直接弹出终端；在别的设备上把命令复制下来。
   * 打不开时（正在执行、只限本机）错误里带着命令的，也复制下来方便手动运行。
   */
  async function openAgentTerminal(agent: LocalAgent) {
    try {
      if (local.mode === "device") {
        const command = await local.sessionCommand(agent.id, currentRoomId, activeSessionScope);
        if (!command) {
          setError(t("{0} 在这个房间还没有可以接着的会话。", { 0: agent.name }));
          return;
        }
        await copyTextToClipboard(command);
        setGotoNotice(t("已复制命令，在 Server 所在电脑的终端里运行：{0}", { 0: command }));
        return;
      }
      try {
        await local.openTerminal(agent.id, currentRoomId, false, activeSessionScope);
      } catch (reason) {
        // 正在执行：提醒一次，确认了照样打开
        if ((reason as { code?: string }).code !== "AGENT_BUSY") throw reason;
        const open = await confirmAction({
          // 正文是 Server 的说明，已经写了「正在执行任务」，标题不再重复
          title: t("仍要在终端打开 {0} 的会话？", { 0: agent.name }),
          message: (reason as Error).message,
          confirmLabel: t("仍要打开"),
        });
        if (!open) return;
        await local.openTerminal(agent.id, currentRoomId, true, activeSessionScope);
      }
      setGotoNotice(t("已在终端打开 {0} 的会话；用完退出后再在房间里 @ 它。", { 0: agent.name }));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      const command = (reason as { body?: { command?: unknown } }).body?.command;
      if (typeof command === "string") {
        await copyTextToClipboard(command).catch(() => undefined);
        setError(t("{0}（命令已复制：{1}）", { 0: message, 1: command }));
      } else {
        setError(message);
      }
    }
  }

  /**
   * 成员右键菜单里的「换新会话」：丢掉本机 Agent 在当前会话的上下文，下一轮带完整上下文从新会话开始，
   * 聊天记录不动。成功写一行提示（已安排 = 手上有任务，做完再换），失败的原因照常弹出
   */
  async function newAgentSession(agent: LocalAgent) {
    try {
      const { queued, scoped } = await local.newSession(
        agent.id,
        currentRoomId,
        activeSessionScope,
      );
      const scopeLabel =
        scoped && sessionId
          ? currentRoom?.sessions?.find((item) => item.id === sessionId)?.title
          : undefined;
      setGotoNotice(
        queued
          ? scopeLabel
            ? t("已安排：{0} 在「{1}」的任务做完就换新会话。", { 0: agent.name, 1: scopeLabel })
            : t("已安排：{0} 手上的任务做完就换新会话。", { 0: agent.name })
          : scopeLabel
            ? t("已给 {0} 在「{1}」换新会话，下一轮从新会话开始。", {
                0: agent.name,
                1: scopeLabel,
              })
            : t("已给 {0} 换新会话，下一轮从新会话开始。", { 0: agent.name }),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function setLeadAgent(name: string | null) {
    try {
      await roomRequest(`/api/rooms/${encodeURIComponent(currentRoomId)}`, "PATCH", {
        leadAgent: name,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  /** 房主改 Agent 在这个房间的身份；成功后 Server 广播 presence.changed，成员栏、@ 补全跟着更新 */
  async function saveAgentIdentity(participant: Participant, identity: string) {
    if (!meta) throw new Error(t("尚未连接 Hive Server。"));
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(participant.roomId)}/participants/${encodeURIComponent(participant.id)}/identity`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ identity, ownerName: username }),
      },
    );
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => ({}));
      throw new Error(serverError(failure) ?? t("保存失败：{0}", { 0: `HTTP ${response.status}` }));
    }
    // 响应可能先于广播到达。只补仍是提交时那条的成员，避免覆盖更新的在线状态或身份。
    const { participant: updated } = (await response.json()) as { participant: Participant };
    room.setParticipants((current) =>
      current.map((item) => (item === participant ? updated : item)),
    );
  }

  function identitySettings(member: Participant | undefined) {
    if (!isOwner || !member || removedAgentFor(member)) return null;
    return (
      <AgentIdentitySettings
        key={member.id}
        participant={member}
        onSave={(value) => saveAgentIdentity(member, value)}
      />
    );
  }

  /**
   * 成员的右键菜单项：成员列表和对话流里的头像、名字共用这一套。
   * 已经不在这个房间的成员（participant 为空）只给复制名字和 @ 它；@ 一个不在场的名字会交给主 Agent。
   * Agent 的菜单第一项是设 / 取消主 Agent（只有房主看得到）。
   */
  function memberMenuItems(
    participant: Participant | undefined,
    name: string,
    studio = false,
  ): ContextMenuItem[] {
    const self = name.toLocaleLowerCase() === username.toLocaleLowerCase();
    if (!participant) {
      return [
        ...(!self ? [{ label: t("@ {0}", { 0: name }), onSelect: () => appendMention(name) }] : []),
        { label: t("复制名字"), onSelect: () => void copyForMenu(name) },
      ];
    }
    const agent =
      participant.type === "agent" && !participant.access
        ? localAgentFor(participant.username)
        : undefined;
    const lead = isLeadAgent(participant);
    const act = (action: "start" | "stop" | "restart") =>
      void local.act(agent!.id, action).catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    const live = agent && agent.status !== "stopped" && agent.status !== "crashed";
    const removed = removedAgentFor(participant);
    // 房主管理访客（凭邀请进来的人、访客带的 Agent、远端 Agent）：续期、也让他进别的房间、改权限、暂停、移出，放最后
    const guestItems =
      isOwner && authToken && participant.access
        ? guestMemberMenuItems({
            participant,
            now: Date.now(),
            canAddRoom: guestRoomChoices.length > 1,
            onOpen: (action) => setGuestDialog({ participant, action }),
            onPause: (paused) =>
              void setGuestAgentPaused(
                base,
                authToken,
                participant.access!.sessionId,
                paused,
              ).catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : String(reason));
              }),
            // 0.9.6 的 Server 只能改这一项：菜单里直接切（新的 Server 收进「改权限…」）
            onShowFiles: (showFiles) =>
              void updateGuestPermissions(base, authToken, participant.access!.sessionId, {
                showFiles,
              }).catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : String(reason));
              }),
          })
        : [];
    // 设 / 取消主 Agent 放最上面（rd #13883）：整个菜单里唯一改房间设置的项，不用在任务、反馈里找；
    // 身份统一放在「设置」里，已移除的 Agent 在「重新接入」时改。
    const memberSettings: ContextMenuItem[] =
      participant.type === "agent" && isOwner && !removed
        ? [
            {
              label: t("设置…"),
              onSelect: () =>
                agent ? setSettingsAgentId(agent.id) : setRemoteSettingsId(participant.id),
            },
            "separator",
          ]
        : [];
    const leadItems: ContextMenuItem[] =
      participant.type === "agent" && isOwner && !studio
        ? [
            lead
              ? { label: t("取消主 Agent"), onSelect: () => void setLeadAgent(null) }
              : {
                  label: t("设为本房间的主 Agent"),
                  onSelect: () => void setLeadAgent(participant.username),
                },
            ...(removed ? ["separator" as const] : memberSettings),
          ]
        : [];
    const common: ContextMenuItem[] = [
      ...(studio ? memberSettings : leadItems),
      ...(!self
        ? [
            {
              label: t("@ {0}", { 0: participant.username }),
              onSelect: () => appendMention(participant.username),
            },
          ]
        : []),
      { label: t("复制名字"), onSelect: () => void copyForMenu(participant.username) },
    ];
    // 工位只复用身份设置和交流操作。接入、终端、重启和删除仍在成员栏。
    if (studio) return common;
    return [
      ...common,
      ...(removed && local.canManage
        ? [
            { label: t("重新接入"), onSelect: () => openRejoinAgent(participant) },
            { label: t("从列表隐藏"), onSelect: () => void hideRemovedMember(participant) },
          ]
        : []),
      ...(participant.type === "agent"
        ? [
            "separator" as const,
            { label: t("查看 Agent 任务"), onSelect: () => openActivity("tasks") },
            {
              label: t("反馈这个 Agent 的问题"),
              onSelect: () =>
                setFeedbackView({ target: { kind: "agent", agentName: participant.username } }),
            },
            ...(canViewWorkspace && currentRoomWorkspace
              ? [
                  {
                    label: t("看它的改动"),
                    onSelect: () => openWorkspaceFor(participant.username),
                  },
                ]
              : []),
            ...(agent
              ? [
                  "separator" as const,
                  {
                    label: local.mode === "device" ? t("复制会话命令") : t("在终端打开会话"),
                    ...(independentSession(agent)
                      ? { disabled: true, hint: t("终端使用本机配置，无法接续独立配置的会话。") }
                      : {}),
                    onSelect: () => void openAgentTerminal(agent),
                  },
                  ...(live
                    ? [
                        {
                          // 丢掉它在这个会话当前的上下文，下一轮从新会话开始；正在做事时做完再换
                          label: isNewSessionPending(participant)
                            ? t("已安排换新会话")
                            : t("换新会话"),
                          ...(isBusyInCurrentSession(participant) &&
                          !isNewSessionPending(participant)
                            ? { hint: t("做完任务后") }
                            : {}),
                          disabled: !local.canManage || isNewSessionPending(participant),
                          onSelect: () => void newAgentSession(agent),
                        },
                        {
                          // 等手上的任务做完再重启；要立即重启到「设置…」里确认
                          label: agent.restartWhenIdle ? t("已安排空闲后重启") : t("重启"),
                          ...(agent.busy && !agent.restartWhenIdle
                            ? { hint: t("做完任务后") }
                            : {}),
                          disabled: !local.canManage || agent.restartWhenIdle === true,
                          onSelect: () => act("restart"),
                        },
                        {
                          // 叫「下线」不叫「停止」：和「停止这一轮」分开，一看就知道是让 Agent 离线
                          label: t("下线"),
                          danger: true,
                          disabled: !local.canManage,
                          onSelect: () => act("stop"),
                        },
                      ]
                    : [
                        {
                          label: t("启动"),
                          disabled: !local.canManage,
                          onSelect: () => act("start"),
                        },
                      ]),
                ]
              : []),
          ]
        : []),
      ...(guestItems.length > 0 ? ["separator" as const, ...guestItems] : []),
    ];
  }

  function memberRemovalDialog({ agent, member: original, trigger, openingClick }: MemberRemoval) {
    // 菜单只锁定操作对象。同一连接可以在忙碌和空闲间切换，断线、重连或换人不能沿用旧确认。
    const current = participants.find((p) => p.id === original.id);
    const member =
      original.status !== "offline" &&
      current?.status !== "offline" &&
      current?.managedRevision === original.managedRevision &&
      matchesLocalMember(current, agent, currentRoomId)
        ? current
        : original;
    const live = agent.status !== "stopped" && agent.status !== "crashed";
    const busyHere = busyInRoom(member, room.invocations, activeInvocations);
    return (
      <ConfirmChoice
        title={t("移出或删除 {0}？", { 0: agent.name })}
        message={t("历史消息和白板都会保留。")}
        {...(openingClick ? { openingClick } : {})}
        choices={[
          {
            value: "room",
            label: t("仅移出当前房间"),
            description: busyHere
              ? t("请先完成或停止 #{0} 的任务，再移出。", { 0: currentRoomId })
              : t("退出 #{0}，保留配置和其他房间。", { 0: currentRoomId }),
            disabled: busyHere,
            confirmLabel: t("移出本房间"),
          },
          {
            value: "all",
            label: t("从所有房间删除"),
            description: live
              ? t("中断正在执行的任务，删除本机接入配置。")
              : t("删除本机接入配置，之后需重新接入。"),
            confirmLabel: live ? t("下线并删除") : t("删除"),
            danger: true,
          },
        ]}
        onClose={(scope) => {
          setPendingRemoval(undefined);
          focusMember(member.id, trigger);
          if (scope) void removeMemberAgent(agent, member, trigger, scope);
        }}
      />
    );
  }

  async function removeMemberAgent(
    agent: LocalAgent,
    member: MemberRemoval["member"],
    trigger: HTMLElement,
    scope: "room" | "all",
  ) {
    if (currentRoomIdRef.current !== currentRoomId) return;
    if (removingAgents.current.has(agent.id)) return;
    const roomOnly = scope === "room";
    const progress = roomOnly ? t("正在移出…") : t("正在删除…");
    removingAgents.current.set(agent.id, progress);
    setGotoNotice(progress);
    try {
      // 操作前重新读取两份名单，按各自的 ID 核对。弹窗期间换人、重新上线或移出均需重选。
      const [current, roster] = await Promise.all([
        local.refreshAgent(agent.id),
        loadRoomAgents(currentRoomId),
      ]);
      const latest = removalStateRef.current;
      const sameMember = (item: Participant) =>
        item.id === member.id &&
        item.managedRevision === member.managedRevision &&
        item.status === member.status &&
        matchesLocalMember(item, agent, currentRoomId);
      if (
        currentRoomIdRef.current !== currentRoomId ||
        !current ||
        current.name !== agent.name ||
        current.provider !== agent.provider ||
        current.status !== agent.status ||
        current.pid !== agent.pid ||
        current.startedAt !== agent.startedAt ||
        !matchesLocalMember(member, current, currentRoomId) ||
        !roster.some(sameMember) ||
        !latest.participants.some(sameMember)
      ) {
        throw new Error(t("Agent 状态已变化，请重新打开成员菜单确认。"));
      }
      if (roomOnly && busyInRoom(member, latest.invocations, latest.activeInvocations)) {
        throw new Error(t("请先完成或停止 #{0} 的任务，再移出。", { 0: currentRoomId }));
      }
      // GET 后仍可能发生重连。两种范围都让 Server 在真正操作时核对原确认。
      await local.remove(agent.id, {
        scope,
        roomId: currentRoomId,
        memberId: member.id,
        revision: member.managedRevision,
        memberStatus: member.status,
        status: agent.status,
        pid: agent.pid,
        startedAt: agent.startedAt,
      });
      if (document.activeElement === trigger || document.activeElement === document.body)
        returnFocus(document.getElementById("side-tab-members"));
      setGotoNotice(roomOnly ? t("已移出当前房间。") : t("Agent 已删除。"));
    } catch (reason) {
      setGotoNotice(undefined);
      // 窄屏上成员抽屉盖着聊天区的错误条。
      await confirmAction({
        title: roomOnly
          ? t("没能移出 {0}", { 0: agent.name })
          : t("没能删除 {0}", { 0: agent.name }),
        message: reason instanceof Error ? reason.message : String(reason),
        confirmLabel: t("关闭"),
        acknowledge: true,
      });
      if (currentRoomIdRef.current === currentRoomId) focusMember(member.id, trigger);
    } finally {
      removingAgents.current.delete(agent.id);
    }
  }

  /**
   * 成员右键：@ 它、复制名字；Agent 还能设为主 Agent、看任务、打开设置、重启 / 停止 / 启动；
   * 房主对访客还能续期、让他进别的房间、暂停、移出。
   * anchor：从触屏上的「⋯」按钮打开时传入，菜单贴着按钮弹出
   */
  function openMemberMenu(
    event: ReactMouseEvent<HTMLElement>,
    participant: Participant,
    anchor?: HTMLElement,
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    if (anchor && contextMenu?.anchor === anchor) {
      closeContextMenu();
      return;
    }
    const trigger = anchor ?? event.currentTarget.querySelector<HTMLElement>(".member");
    const items = memberMenuItems(participant, participant.username);
    // 只从成员栏删除，聊天记录里点头像不提供跨房间的删除操作。
    const agent =
      isOwner && !guest && local.canManage && participant.type === "agent" && !participant.access
        ? localAgentFor(participant.username)
        : undefined;
    if (trigger && agent && matchesLocalMember(participant, agent, currentRoomId)) {
      const removing = removingAgents.current.get(agent.id);
      items.push("separator", {
        label: removing ?? t("移出或删除…"),
        disabled: !!removing,
        onSelect: (click) =>
          setPendingRemoval({
            agent,
            member: participant,
            trigger,
            openingClick:
              click && (click.clientX || click.clientY)
                ? { clientX: click.clientX, clientY: click.clientY, timeStamp: click.timeStamp }
                : undefined,
          }),
      });
    }
    setContextMenu({
      ...(anchor
        ? {
            ...anchoredMenuPoint(anchor),
            onTriggerExpanded: (open: boolean) =>
              anchor.setAttribute("aria-expanded", String(open)),
          }
        : contextMenuPoint(event)),
      title: participant.username,
      items,
      scrollable: true,
    });
  }

  /** 对话流里右击头像或名字：和成员列表同一套菜单，按发送者现在在不在房间算 */
  function openSenderMenu(
    event: ReactMouseEvent<HTMLElement>,
    sender: { id?: string; name: string },
  ) {
    // 预览弹窗等 portal 里的右击会冒泡到这里，那不是在对它右击
    if (isPortalBubble(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const participant =
      participants.find((item) => item.id === sender.id) ??
      participants.find(
        (item) => item.username.toLocaleLowerCase() === sender.name.toLocaleLowerCase(),
      );
    const items = memberMenuItems(participant, participant?.username ?? sender.name);
    setContextMenu({
      ...contextMenuPoint(event),
      title: participant?.username ?? sender.name,
      // 成员菜单可把焦点交给输入框、任务或设置。先关闭消息，避免挡住真正接收按键的界面。
      items: jump.studioMessage
        ? items.map((item): ContextMenuItem =>
            item === "separator"
              ? item
              : {
                  ...item,
                  onSelect: (click) => {
                    jump.closeStudioMessage();
                    item.onSelect(click);
                  },
                },
          )
        : items,
    });
  }

  async function submitRenameRoom(room: RoomSummary) {
    const name = roomDialogName.trim();
    if (!name) {
      setRoomDialogError(t("显示名称不能为空。"));
      return;
    }
    const workspace = roomDialogWorkspace.trim();
    await submitRoomDialog(() =>
      roomRequest(`/api/rooms/${encodeURIComponent(room.id)}`, "PATCH", {
        expectedCreatedAt: room.createdAt,
        name,
        ...(workspace !== (room.workspace ?? "") ? { workspace: workspace || null } : {}),
        ...leadPatchOf(room, roomDialogLead),
        ...agentChanges(),
      }),
    );
  }

  async function clearRoom(room: RoomSummary) {
    await submitRoomDialog(async () => {
      if (clearWhiteboard) {
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(room.id)}/whiteboard`,
          { headers: { Authorization: `Bearer ${authToken}` } },
        );
        if (!response.ok) {
          const failure: unknown = await response.json().catch(() => ({}));
          throw new Error(serverError(failure) ?? t("无法加载白板历史。"));
        }
        const payload = (await response.json()) as { entries: WhiteboardEntry[] };
        await local.clearRoom(room.id, username, {
          expectedCreatedAt: room.createdAt,
          whiteboard: "archive",
          entries: payload.entries.map(({ id, updatedAt }) => ({ id, updatedAt })),
        });
      } else {
        await local.clearRoom(room.id, username, {
          expectedCreatedAt: room.createdAt,
          whiteboard: "keep",
        });
      }
    });
  }

  /** 彻底删除房间（归档没归档都行）：成功后从列表里拿掉；正看着它时去默认房间（其余房间都归档了就去第一个没归档的） */
  async function deleteRoom(room: RoomSummary, confirmName: string) {
    await submitRoomDialog(
      async () => {
        await local.deleteRoom(room.id, username, confirmName, room.createdAt);
        removeRoom(room.id, room.createdAt);
      },
      () => {
        // 等待期间可能关了弹窗，或已经去了别的房间
        if (room.id === currentRoomIdRef.current) {
          const live = rooms.filter((item) => item.id !== room.id && !item.archivedAt);
          switchRoom((live.find((item) => item.id === "general") ?? live[0])?.id ?? "general");
        }
      },
    );
  }

  async function setRoomArchived(room: RoomSummary, archived: boolean) {
    await submitRoomDialog(
      () =>
        roomRequest(`/api/rooms/${encodeURIComponent(room.id)}`, "PATCH", {
          expectedCreatedAt: room.createdAt,
          archived,
        }),
      () => {
        if (archived && room.id === currentRoomIdRef.current) switchRoom("general");
      },
    );
  }

  // 外面包一层：消息、白板里的提交号要能拿到「代码」面板的上下文（不改下面的缩进）
  /** 调用详情、Agent 设置里报错的处理入口：反馈、网络代理、运行时设置、日志、换模型、CLI 一键升级 */
  const diagnosticsActions: DiagnosticsActions = {
    report: (target) => setFeedbackView({ target }),
    ...(local.enabled ? { openProxySettings } : {}),
    ...(isOwner && !guest && local.enabled && local.canManage
      ? {
          managedAgentFor: (invocation: Invocation) => {
            const member = participants.find((item) => item.id === invocation.agentId);
            const agent = localAgentFor(invocation.agentName);
            return invocation.roomId === currentRoomId &&
              agent &&
              matchesLocalMember(member, agent, currentRoomId)
              ? agent
              : undefined;
          },
        }
      : {}),
    ...(local.enabled && local.canManage
      ? {
          local: { ...local, agents: roomLocalAgents },
          openRuntimeSettings: (tool: AgentCliTool) => {
            returnToAgentDialogRef.current = false;
            setRuntimesFocus(tool);
            setSettingsTab("runtimes");
            setSettingsOpen(true);
          },
        }
      : {}),
    ...(local.enabled
      ? {
          openAgentLogs: (agentName: string) => {
            const agent = localAgentFor(agentName);
            if (!agent) return;
            setSettingsLogsOpen(true);
            setSettingsAgentId(agent.id);
          },
        }
      : {}),
    ...(isOwner ? { retryWithModel: setRetryModelFor } : {}),
  };

  /**
   * 主窗口右边放着别人的房间（桌面端，本机页面）：对话区、右侧栏藏起来，那一块交给桌面端摆对方的页面。
   * 老版本桌面端没有 frame，照旧（它开的是单独的窗口）
   */
  // 用本机界面开着的别人的房间在侧栏里的那一行：名字、房间名，「在对方页面打开」照它开
  const nativeEntry = nativeHostRoute
    ? remote.guest.find(
        (entry) =>
          entry.remoteKey === nativeHostRoute.key && entry.room.id === nativeHostRoute.roomId,
      )
    : undefined;
  // 这里在提前 return 之后，不能用 hook：每次渲染给一个新的函数
  const openNativeOnPeer = (target: { origin: string; roomId: string }) => {
    const entry = remote.guest.find(
      (item) => item.origin === target.origin && item.room.id === target.roomId,
    );
    if (!entry) {
      window.open(remoteRoomUrl(target.origin, target.roomId), "_blank", "noopener,noreferrer");
      return;
    }
    // 桌面端：对方页面嵌在右边（或切到它的窗口），本机界面这一层收起来；浏览器在新标签页打开，这边照旧
    openRemoteRoom(entry);
  };
  const remoteFrameApi = remote.remote?.frame ? remote.remote : undefined;
  const remoteFrameEntry = remoteShown
    ? remote.guest.find(
        (entry) => entry.origin === remoteShown.origin && entry.room.id === remoteShown.roomId,
      )
    : undefined;
  const remoteFrameServer = remoteShown
    ? remote.groups.find((group) => group.origin === remoteShown.origin)
    : undefined;
  const remoteFrame =
    remoteShown && remoteFrameApi
      ? {
          api: remoteFrameApi,
          label: remoteFrameLabel(
            remoteFrameEntry?.room.name,
            remoteFrameServer?.name ?? remoteShown.origin,
          ),
        }
      : undefined;

  const page = (
    <main className="app-shell">
      <a className="skip-link" href="#main-content">
        {t("跳到消息区")}
      </a>

      {mobilePanel && (
        <Pressable
          className="panel-scrim"
          aria-label={t("关闭侧栏")}
          onClick={() => closeMobilePanel()}
        />
      )}

      <section
        onKeyDown={(event) => {
          if (
            !mobilePanel ||
            event.key !== "Tab" ||
            event.defaultPrevented ||
            !(event.target instanceof Element)
          )
            return;
          const drawer = event.target.closest<HTMLElement>(".mobile-open");
          if (drawer && event.currentTarget.querySelector(".chat-panel[data-studio]"))
            trapTab(event, drawer, true, true);
        }}
        className={`workspace ${membersCollapsed && !previewDocked ? "members-collapsed" : ""} ${roomsCollapsed || embedded ? "rooms-collapsed" : ""} ${previewDocked ? "preview-docked" : ""} ${remoteFrame ? "remote-shown" : ""} ${nativeRemote ? "remote-native-shown" : ""}`}
        style={
          {
            "--sidebar-width": `${panelWidths.rooms}px`,
            // 停靠预览时右侧栏换成预览栏自己的宽度（默认更宽），收起预览恢复成员栏宽度
            "--panel-width": `${previewDocked ? panelWidths.preview : panelWidths.members}px`,
          } as CSSProperties
        }
      >
        {workspace.roomViewOpen && !embedded && (
          <nav className="studio-rail" aria-label={t("快捷操作")}>
            <IconButton
              label={t("房间列表")}
              onClick={(event) => openMobilePanel("rooms", event.currentTarget)}
            >
              <Icon name="hash" size={18} />
            </IconButton>
            <IconButton
              label={t("搜索消息")}
              onClick={(event) => openActivity("search", event.currentTarget)}
            >
              <Icon name="search" size={18} />
            </IconButton>
            <IconButton
              label={
                unreadMentionCount
                  ? t("提及我，{0} 条未读", { 0: unreadMentionCount })
                  : t("提及我")
              }
              onClick={(event) => openActivity("mentions", event.currentTarget)}
            >
              <Icon name="at" size={18} />
              {unreadMentionCount > 0 && <span className="studio-dot" aria-hidden="true" />}
            </IconButton>
            <IconButton
              label={t("Agent 任务")}
              onClick={(event) => openActivity("tasks", event.currentTarget)}
            >
              <Icon name="activity" size={18} />
            </IconButton>
            <IconButton label={t("进展")} onClick={(event) => toggleProgress(event.currentTarget)}>
              <Icon name="board" size={18} />
            </IconButton>
          </nav>
        )}
        <RoomSidebar
          activeRoomCount={activeRoomCount}
          attention={attention}
          attentionGroup={attentionGroup}
          closeMobilePanel={closeMobilePanel}
          connectionState={connectionState}
          currentRoomId={viewingRoomId}
          freezeRoomList={freezeRoomList}
          incidentAttention={incidentAttention}
          attentionFilter={
            attentionAgent
              ? {
                  agent: attentionAgent,
                  // 分组开着时故障单、规则提议也列在里面，被筛掉的一起算；
                  // 关着时侧栏只有房间行上的数字，被筛掉的只有别的 Agent 的任务
                  ...(attentionGroup
                    ? {
                        hidden:
                          attention.filteredOut +
                          incidents.attentionItems.length -
                          incidentAttention.length,
                        hiddenIncidents: incidents.attentionItems.filter(
                          (item) => item.kind === "incident",
                        ).length,
                      }
                    : { hidden: attention.filteredOut, hiddenIncidents: 0 }),
                  onClear: () => updateAttentionAgent(""),
                }
              : undefined
          }
          openOwnerDevices={
            (local.ownerAccess ?? local.enabled) ? () => setOwnerDevicesOpen(true) : undefined
          }
          incidentEntry={
            incidents.enabled
              ? {
                  count: incidents.unhandled,
                  open: (trigger, focusId) => {
                    incidentsTriggerRef.current = trigger ?? null;
                    closeMobilePanel(false);
                    setActivityView(undefined);
                    setSchedulesOpen(false);
                    setIncidentsView({ tab: "incidents", focusId });
                  },
                }
              : undefined
          }
          isOwner={isOwner}
          mobilePanel={mobilePanel}
          fingerTyping={fingerTyping}
          scheduleCounts={schedules.counts}
          progressCounts={progressCounts}
          openSchedules={openSchedules}
          openActivity={openActivity}
          openGoto={() => {
            setActivityView(undefined);
            setGotoOpen(true);
          }}
          openProgress={toggleProgress}
          openRoomDialog={openRoomDialog}
          openRoomGroupMenu={openRoomGroupMenu}
          openFeedback={() => {
            setUserMenuOpen(false);
            closeMobilePanel(false);
            setFeedbackView({});
          }}
          openShortcuts={(trigger) => {
            shortcutsTriggerRef.current = trigger;
            setShortcutsOpen(true);
          }}
          panelWidths={panelWidths}
          renderRoomItem={renderRoomItem}
          resizePanel={resizePanel}
          collapsePanel={collapsePanel}
          roomNameOf={roomNameOf}
          roomReorder={roomReorder}
          roomStatusOf={roomStatusOf}
          roomsCloseRef={roomsCloseRef}
          remote={{
            ...remote,
            // 左键点别人的房间：桌面端放到右边时本机界面那一层先收起
            openRoom: openRemoteRoom,
            // 用本机界面开着的别人的房间：侧栏那一行照样亮起来（右边正放着对方页面时亮那一行）
            ...(nativeRemote && nativeEntry && !remoteShown
              ? { shown: { origin: nativeEntry.origin, roomId: nativeEntry.room.id } }
              : {}),
          }}
          openRemoteJoins={openRemoteJoinsSettings}
          openRemoteRoomMenu={openRemoteRoomMenu}
          openRemoteAgentMenu={openRemoteAgentMenu}
          remoteAgentsManageable={local.canManage}
          setImDialogOpen={setImDialogOpen}
          setConnectorsOpen={setConnectorsOpen}
          connectorIssues={connectorIssues}
          setMobilePanel={setMobilePanel}
          setSettingsOpen={setSettingsOpen}
          setShowArchivedRooms={setShowArchivedRooms}
          setThemePreference={setThemePreference}
          setUserMenuOpen={setUserMenuOpen}
          setUsername={setUsername}
          settingsTriggerRef={settingsTriggerRef}
          showArchivedRooms={showArchivedRooms}
          sidebarRooms={sidebarRooms}
          taskCounts={taskCounts}
          thawRoomList={thawRoomList}
          themePreference={themePreference}
          unreadMentionCount={unreadMentionCount}
          userMenuOpen={userMenuOpen}
          userMenuTriggerRef={userMenuTriggerRef}
          username={username}
        />

        <RoomWorkspace
          workspace={workspace}
          progressOverview={
            progressPanel && (
              <ProgressOverviewPanel
                key={progressPanel.nonce}
                entries={whiteboardOverview.entries}
                rooms={rooms}
                currentRoomId={currentRoomId}
                status={whiteboardOverview.status}
                onOpen={(entry) => {
                  closeProgress();
                  openWhiteboardEntry(entry);
                }}
                onRetry={() => void whiteboardOverview.refresh().catch(() => undefined)}
                onClose={closeProgress}
              />
            )
          }
          roomsCollapsed={roomsCollapsed}
          setRoomsCollapsed={setRoomsCollapsed}
          hostRooms={
            embedded
              ? { collapsed: embedHost?.roomsCollapsed ?? false, toggle: announceSidebarToggle }
              : undefined
          }
          mobilePanel={mobilePanel}
          openMobilePanel={openMobilePanel}
          closeMobilePanel={closeMobilePanel}
          membersCollapsed={membersCollapsed}
          setMembersCollapsed={setMembersCollapsed}
          panelWidths={panelWidths}
          resizePanel={resizePanel}
          collapsePanel={collapsePanel}
          membersCloseRef={membersCloseRef}
          error={error}
          setError={setError}
          showNotificationPrompt={showNotificationPrompt}
          dismissNotificationPrompt={dismissNotificationPrompt}
          ensureNotificationPermission={ensureNotificationPermission}
          worktreeNotices={worktreeNotices}
          setWorktreeNotices={setWorktreeNotices}
          setGotoNotice={setGotoNotice}
          connectionState={connectionState}
          loadingStatus={loadingStatus}
          timeFormat={timeFormat}
          composerSendShortcut={composerSendShortcut}
          fingerTyping={fingerTyping}
          richComposer={richComposer}
          openSendSettings={openSendSettings}
          setSettingsTab={setSettingsTab}
          setSettingsOpen={setSettingsOpen}
          accessNow={accessNow}
          agentDialogOpen={agentDialogOpen}
          openAgentDialog={openAgentDialog}
          setInviteDialogOpen={setInviteDialogOpen}
          openGuestAgentDialog={openGuestAgentDialog}
          openProgressOverview={activeRoomCount > 1 ? toggleProgress : undefined}
          local={local}
          desktopTerminal={desktopTerminal}
          localAgentNames={localAgentNames}
          localAgentFor={localAgentFor}
          agentSettingsButton={agentSettingsButton}
          isRemovedMember={(participant) => Boolean(removedAgentFor(participant))}
          memberRecoveryActions={memberRecoveryActions}
          openAgentTerminal={openAgentTerminal}
          openProxySettings={openProxySettings}
          setRetryModelFor={setRetryModelFor}
          openRoomDialog={openRoomDialog}
          openSenderMenu={openSenderMenu}
          openMemberMenu={openMemberMenu}
          studioActions={(member) => memberMenuItems(member, member.username, true)}
          setContextMenu={setContextMenu}
          attention={attention}
        />
        {remoteFrame && (
          <RemoteRoomFrame
            remote={remoteFrame.api}
            roomsCollapsed={roomsCollapsed}
            label={remoteFrame.label}
          />
        )}
        {nativeHostRoute && (
          <RemoteRoomHost
            route={nativeHostRoute}
            active={Boolean(nativeRemote)}
            localBase={base}
            token={local.remoteToken}
            serverName={nativeEntry?.serverName}
            roomName={nativeEntry?.room.name}
            openOnPeer={openNativeOnPeer}
            rejoin={() => openJoinDialog()}
            hiveStatus={nativeEntry?.hiveStatus}
            options={{
              local,
              telemetryReady,
              activeInvocations,
              invocationMessages,
              autoSaveDraft,
              composerSendShortcut,
              richComposer,
              markMessageSent,
              setGotoNotice,
              closeMobilePanel,
              setMobilePanel,
              setMembersCollapsed,
            }}
            view={{
              roomsCollapsed,
              setRoomsCollapsed,
              hostRooms: embedded
                ? { collapsed: embedHost?.roomsCollapsed ?? false, toggle: announceSidebarToggle }
                : undefined,
              mobilePanel,
              openMobilePanel,
              closeMobilePanel,
              membersCollapsed,
              setMembersCollapsed,
              panelWidths,
              resizePanel,
              collapsePanel,
              membersCloseRef: remoteMembersCloseRef,
              dismissNotificationPrompt,
              ensureNotificationPermission,
              setGotoNotice,
              timeFormat,
              composerSendShortcut,
              fingerTyping,
              richComposer,
              openSendSettings,
              setSettingsTab,
              setSettingsOpen,
              accessNow,
              agentDialogOpen,
              openAgentDialog,
              setInviteDialogOpen,
              openGuestAgentDialog,
              local,
              desktopTerminal,
              localAgentNames,
              localAgentFor,
              agentSettingsButton,
              isRemovedMember: () => false,
              memberRecoveryActions: () => null,
              openAgentTerminal,
              openProxySettings,
              setRetryModelFor,
              openRoomDialog,
              setContextMenu,
              attention,
            }}
          />
        )}
        {/* 提醒悬浮在工作区上，不参与网格排版。桌面端嵌入别人的房间时见 corner-dock.tsx。 */}
        <CornerDock
          messageList={attention.toasts.length > 0 && !awayFromLocal ? scroll.shadowHost : null}
          over={remoteFrame && remoteDock ? reportDock : undefined}
          besideWidth={remoteFrame && !roomsCollapsed ? panelWidths.rooms - 24 : undefined}
        >
          <AttentionToasts
            toasts={attention.toasts}
            roomName={roomNameOf}
            onOpen={attention.open}
            onDismiss={attention.dismissToast}
            onDismissAll={attention.dismissAllToasts}
          />
          <RemoteMentionToasts
            toasts={remoteMentions.toasts}
            onOpen={remoteMentions.open}
            onDismiss={remoteMentions.dismiss}
            onDismissAll={remoteMentions.dismissAll}
          />
          <UpdateCorner
            {...(local.enabled ? { openProxySettings } : {})}
            whatsNew={{
              base,
              token: authToken,
              role: guest ? "guest" : isOwner ? "owner" : undefined,
              hiveVersion: meta?.version ?? meta?.feedback?.version,
              ownerPending: meta?.whatsNew,
              // 第一次用（首次引导还在）不出；沙箱不出；界面导览马上要出、正在看时先让位，看完再出
              suppressed:
                Boolean(meta?.sandbox) ||
                showOnboarding ||
                meta?.onboarding === "pending" ||
                mainTour.upcoming ||
                mainTour.active,
            }}
          />
          <TelemetryNotice
            local={local}
            paused={settingsOpen}
            sent={messageSent}
            onOpenSettings={openTelemetrySettings}
          />
        </CornerDock>
      </section>
      {/* 右边放着别人的房间时（嵌页面或本机界面），底栏说的是本机当前房间的事，先藏起来 */}
      {statusBarVisible && !remoteFrame && !nativeRemote && (
        <StatusBar
          refreshQuota={actions.refreshQuota}
          connectionState={connectionState}
          meta={meta}
          participants={participants}
          leadAgentName={currentRoom?.leadAgent ?? undefined}
          leadAuto={isAutoLead(currentRoom)}
          setLeadAgent={isOwner ? (name) => void setLeadAgent(name) : undefined}
          isOwner={isOwner}
          local={local}
          im={
            isOwner && authToken && !meta?.sandbox
              ? {
                  base,
                  token: authToken,
                  dialogOpen: imDialogOpen,
                  open: (focusId, options) => {
                    setImFocus(focusId);
                    setImUpgrade(Boolean(focusId && options?.upgrade));
                    setImDialogOpen(true);
                  },
                }
              : undefined
          }
          incidents={
            incidents.enabled
              ? {
                  count: incidents.unhandled,
                  open: (trigger) => {
                    incidentsTriggerRef.current = trigger;
                    setActivityView(undefined);
                    setSchedulesOpen(false);
                    setIncidentsView({ tab: "incidents" });
                  },
                }
              : undefined
          }
          openAgentTasks={(trigger) => openActivity("tasks", trigger)}
          openSettings={(tab) => {
            setSettingsTab(tab);
            setSettingsOpen(true);
          }}
          openRuntimeHub={(focusMcp) => {
            setRuntimeHubFocus(focusMcp);
            setRuntimeHubOpen(true);
          }}
          runtimeHubOpen={runtimeHubOpen}
          openProxySettings={openProxySettings}
          settingsOpen={settingsOpen}
          messageNotifications={messageNotifications}
          updateMessageNotifications={updateMessageNotifications}
          sendShortcut={sendShortcut}
          setSendShortcut={setSendShortcut}
          themePreference={themePreference}
          setThemePreference={setThemePreference}
          interfaceDensity={interfaceDensity}
          setInterfaceDensity={setInterfaceDensity}
          localePreference={localePreference}
          hide={() => setStatusBarVisible(false)}
          replayTour={mainTour.start}
        />
      )}
      {dockedPreview?.popped && (
        <FilePreview
          key={dockedPreview.attachment.id}
          attachment={dockedPreview.attachment}
          base={base}
          token={authToken}
          onClose={closeDockedPreview}
          onUnavailable={dockedPreview.restored ? closeDockedPreview : undefined}
          goneText={dockedGoneText}
          onDock={() => setDockedPreview((current) => current && { ...current, popped: false })}
          notice={dockedNewerNotice}
        />
      )}

      {activityView && (
        <ActivityPanel
          view={activityView}
          rooms={rooms}
          mentions={mentionMessages}
          readSeqs={readSeqs}
          invocations={[...activeInvocations.values()]}
          invocationMessages={invocationMessages}
          isAgentOnline={(invocation) =>
            invocation.roomId === currentRoomId
              ? participants.some(
                  (participant) =>
                    participant.username === invocation.agentName &&
                    participant.status !== "offline",
                )
              : onlineInvocationIds.has(invocation.id)
          }
          participants={participants}
          search={searchMessages}
          loadSearchMembers={loadSearchMembers}
          currentRoomId={currentRoomId}
          onOpenMessage={openMessage}
          onOpenTask={attention.open}
          onMarkMentionsRead={markMentionsRead}
          onDismiss={dismissInvocations}
          // 房主能停任何房间的；访客只能停全是自己发起的一轮（服务端同样这么判）
          canStop={(invocation) =>
            canCancelInvocation(invocation) &&
            (isOwner || guestCanStopTurn(invocation, activeInvocations.values(), username))
          }
          onStop={async (invocation) => {
            const updated = await stopInvocation(invocation);
            if (updated) mergeInvocation(updated);
            return updated;
          }}
          usageRoomId={currentRoomId}
          loadUsage={loadUsage}
          onStartTopic={async () => {
            const confirmed = await confirmAction({
              title: t("开启新话题？"),
              message: currentRoom?.sessions?.length
                ? t("在当前对话开启新话题，Agent 从头开始，历史消息保留")
                : t("房间里的 Agent 都会丢掉之前的会话，从头开始；历史消息保留。"),
              confirmLabel: t("开启新话题"),
            });
            if (confirmed) {
              startNewTopic();
              closeActivity();
            }
          }}
          onClose={closeActivity}
        />
      )}

      {schedulesOpen && (
        <SchedulesDialog
          schedules={schedules.schedules}
          invocations={schedules.invocations}
          isAgentOnline={(schedule, invocation) =>
            schedule.roomId === currentRoomId
              ? participants.some(
                  (participant) =>
                    participant.type === "agent" &&
                    participant.username.toLocaleLowerCase() ===
                      schedule.agentName.toLocaleLowerCase() &&
                    participant.status !== "offline",
                )
              : Boolean(invocation && schedules.onlineInvocationIds.has(invocation.id))
          }
          roomName={roomNameOf}
          currentRoomId={currentRoomId}
          onCancel={schedules.cancel}
          onPause={schedules.pause}
          onResume={schedules.resume}
          onJump={(roomId, messageId) => {
            closeSchedules(false);
            openRoomMessage(roomId, messageId);
          }}
          onOpenRoom={(roomId) => {
            closeSchedules(false);
            switchRoom(roomId);
          }}
          onClose={() => closeSchedules()}
        />
      )}

      {incidentsView && !feedbackView && incidents.enabled && (
        <IncidentsDialog
          tab={incidentsView.tab}
          focusId={incidentsView.focusId}
          incidents={incidents}
          slowOps={slowOpsState}
          rooms={rooms}
          currentRoomId={currentRoomId}
          username={username}
          loadAgents={loadRoomAgents}
          onFeedback={(incident, contribute) => {
            setFeedbackView({ incident, contribute });
          }}
          onTab={(tab) => setIncidentsView({ tab })}
          onClose={() => {
            setIncidentsView(undefined);
            panelTrigger(incidentsTriggerRef.current)?.focus();
          }}
        />
      )}

      {feedbackView && (
        <FeedbackDialog
          local={local}
          meta={meta}
          participants={participants}
          recentIncident={
            feedbackView.incident ??
            incidents.data?.incidents
              .slice()
              .sort(
                (first, second) => Date.parse(second.lastSeenAt) - Date.parse(first.lastSeenAt),
              )[0]
          }
          startContributing={feedbackView.contribute}
          prefillIncident={Boolean(feedbackView.incident)}
          target={feedbackView.target}
          loadDiagnostics={loadFeedbackDiagnostics}
          canContribute={isOwner && local.enabled === true && local.mode === "local"}
          onContribute={(agent, task) => {
            if (
              !isOwner ||
              !local.enabled ||
              local.mode !== "local" ||
              !contributionAgents(local.agents, participants).some((item) => item.name === agent)
            ) {
              return Promise.reject(new Error(t("当前 Agent 不可用于本机贡献任务。")));
            }
            return sendContribution(room.socketRef.current, agent, task);
          }}
          onClose={() => setFeedbackView(undefined)}
        />
      )}

      {gotoOpen && (
        <GoToPalette
          items={buildGoToItems({
            rooms,
            currentRoomId,
            participants,
            invocations: activeInvocations.values(),
            attention: attention.items,
            messages: invocationMessages,
            statusLabel: (invocation) =>
              invocationStatusLabel(
                invocation,
                invocation.roomId === currentRoomId
                  ? participants.some(
                      (participant) =>
                        participant.id === invocation.agentId && participant.status !== "offline",
                    )
                  : onlineInvocationIds.has(invocation.id),
              ),
          })}
          onSelect={(item) => {
            closeMobilePanel(mobilePanel === "rooms" && item.kind === "room");
            if (item.kind === "room") switchRoom(item.room.id);
            else if (item.kind === "task") attention.open(item.invocation);
            else if (item.task) attention.open(item.task);
            else appendMention(item.participant.username);
          }}
          onNextAttention={jumpToNextAttention}
          onClose={() => setGotoOpen(false)}
        />
      )}
      {shortcutsOpen && <ShortcutsHelp onClose={closeShortcuts} />}
      {sessionPanel && panelRoom && (
        <SessionDialog
          panel={sessionPanel}
          directory={directoryOf(panelRoom)}
          close={closeSessionPanel}
        />
      )}
      {contextMenu && <ContextMenu menu={contextMenu} onClose={closeContextMenu} />}
      {pendingRemoval && memberRemovalDialog(pendingRemoval)}
      {gotoNotice && (
        <div className="goto-toast" role="status">
          {gotoNotice}
        </div>
      )}

      {isOwner && !guest && (
        <JoinRemoteHost local={local} {...(authToken ? { nearby: { base, authToken } } : {})} />
      )}
      {isOwner && !guest && (
        <NearbyOfferCards
          offers={nearbyOffers.offers}
          onResolve={(offer, action) => void nearbyOffers.resolve(offer, action)}
          knocks={nearbyOffers.knocks}
          rooms={liveRooms}
          currentRoomId={currentRoomId}
          onApprove={nearbyOffers.approve}
          onReject={(knock, block) => void nearbyOffers.reject(knock, block)}
        />
      )}
      {/* 房主，或者房主允许在这个房间再邀请别人的访客（用他自己的令牌发，Server 会压期限和权限） */}
      {inviteDialogOpen && authToken && (isOwner || currentGuest?.allowInvite) && (
        <InviteDialog
          base={base}
          adminToken={authToken}
          inviter={username}
          roomId={currentRoomId}
          linkFor={(token) => `${inviteLink()}?invite=${token}`}
          lanBlocked={isOwner ? lanBlocked : undefined}
          guest={
            !isOwner && currentGuest
              ? {
                  expiresAt: guestExpiresAt,
                  allowAgents: currentGuest.allowAgents,
                  showTrace: currentGuest.showTrace !== false,
                  showFiles: guestShowFiles,
                }
              : undefined
          }
          onClose={() => setInviteDialogOpen(false)}
        />
      )}
      {retryModelFor?.roomId === viewingRoomId && (
        <RetryModelDialog
          key={
            retryModelAgent
              ? JSON.stringify([
                  retryModelFor.id,
                  retryModelAgent.id,
                  retryModelAgent.profileRevision,
                  retryModelAgent.cwd,
                  rooms.find((room) => room.id === retryModelFor.roomId)?.workspace,
                ])
              : retryModelFor.id
          }
          agentName={retryModelFor.agentName}
          currentModel={retryModelAgent?.model}
          currentEffort={retryModelAgent?.effort}
          load={
            retryModelAgent
              ? (refresh) => local.models(retryModelAgent.id, refresh, retryModelFor.roomId)
              : undefined
          }
          onRetry={(model, effort) => {
            // 重试走当前房间的连接，不能把旧弹窗的调用发到新房间。
            if (retryModelFor.roomId === currentRoomIdRef.current)
              retryInvocation(retryModelFor, model || undefined, effort || undefined);
            setRetryModelFor(undefined);
          }}
          onClose={() => setRetryModelFor(undefined)}
        />
      )}
      {settingsAgent && (
        <AgentSettingsDialog
          rooms={rooms}
          currentRoomId={currentRoomId}
          key={settingsAgent.id}
          agent={settingsAgent}
          lead={
            currentRoom?.leadAgent?.toLocaleLowerCase() === settingsAgent.name.toLocaleLowerCase()
          }
          identity={identitySettings(localMember)}
          lastModel={localMember?.lastModel}
          local={local}
          takenNames={
            new Set([
              ...participants.map((participant) => participant.username.toLocaleLowerCase()),
              ...local.agents.map((agent) => agent.name.toLocaleLowerCase()),
            ])
          }
          roomWorkspace={currentRoomWorkspace ?? undefined}
          newSessionPending={isNewSessionPending(localMember)}
          onNewSession={() =>
            local
              .newSession(settingsAgent.id, currentRoomId, activeSessionScope)
              .then((res) => res.queued)
          }
          onOpenTerminal={() => void openAgentTerminal(settingsAgent)}
          initialLogsOpen={settingsLogsOpen}
          onReport={() => {
            setSettingsAgentId(undefined);
            setFeedbackView({ target: { kind: "agent", agentName: settingsAgent.name } });
          }}
          onClose={() => {
            setSettingsAgentId(undefined);
            setSettingsLogsOpen(false);
          }}
        />
      )}
      {remoteMember && !removedAgentFor(remoteMember) && (
        <RemoteAgentSettingsDialog
          key={remoteMember.id}
          roomId={currentRoomId}
          name={remoteMember.username}
          identity={identitySettings(remoteMember)}
          lastModel={remoteMember.lastModel}
          local={joinedAgent(remoteMember) ? local : undefined}
          onClose={() => setRemoteSettingsId(undefined)}
        />
      )}
      {guestDialog && guestDialog.participant.roomId === currentRoomId && isOwner && authToken && (
        <GuestMemberDialog
          key={`${guestDialog.participant.id}:${guestDialog.action}`}
          action={guestDialog.action}
          participant={
            participants.find((participant) => participant.id === guestDialog.participant.id) ??
            guestDialog.participant
          }
          base={base}
          adminToken={authToken}
          now={accessNow}
          rooms={guestRoomChoices}
          onClose={() => setGuestDialog(undefined)}
        />
      )}
      {imDialogOpen && isOwner && authToken && (
        <ImDialog
          base={base}
          adminToken={authToken}
          roomId={currentRoomId}
          ownerName={username}
          {...(imFocus ? { focusId: imFocus, upgrade: imUpgrade } : {})}
          rooms={rooms
            .filter((room) => !room.archivedAt)
            .map((room) => ({ id: room.id, name: room.name }))}
          lanBlocked={lanBlocked}
          onClose={() => setImDialogOpen(false)}
        />
      )}
      {connectorsOpen && isOwner && authToken && (
        <ConnectorsDialog
          base={base}
          adminToken={authToken}
          roomId={currentRoomId}
          ownerName={username}
          rooms={rooms
            .filter((room) => !room.archivedAt)
            .map((room) => ({ id: room.id, name: room.name, createdAt: room.createdAt }))}
          initialSection={connectorIssues > 0 ? "connected" : "all"}
          onClose={() => setConnectorsOpen(false)}
        />
      )}
      {guestAgentDialogOpen && currentGuest && (
        <GuestAgentDialog
          base={base}
          guestToken={currentGuest.token}
          roomId={currentRoomId}
          username={currentGuest.username}
          expiresAt={guestExpiresAt}
          onClose={() => setGuestAgentDialogOpen(false)}
        />
      )}

      {agentDialogOpen && (
        <AgentSetupDialog
          rooms={rooms}
          rejoin={rejoinAgent}
          agentAccess={agentAccess}
          agentConnected={agentConnected}
          agentDialogCloseRef={agentDialogCloseRef}
          agentDialogRef={agentDialogRef}
          agentProvider={agentProvider}
          agentProviderChosen={agentProviderChosen}
          agentStep={agentStep}
          agentStepHeadingRef={agentStepHeadingRef}
          base={base}
          chooseAgentAccess={chooseAgentAccess}
          closeAgentDialog={closeAgentDialog}
          copiedCommand={copiedCommand}
          copyCommand={copyCommand}
          copyError={copyError}
          goToAgentStep={goToAgentStep}
          local={local}
          meta={meta}
          openRuntimeSettings={openRuntimeSettings}
          roomId={currentRoomId}
          setAgentConnected={setAgentConnected}
          setAgentProvider={setAgentProvider}
          setAgentProviderChosen={setAgentProviderChosen}
          takenAgentNames={takenAgentNames}
          username={username}
          lanBlocked={lanBlocked}
        />
      )}

      {ownerDevicesOpen && (local.ownerAccess ?? local.enabled) && (
        <OwnerDevicesDialog
          local={local}
          onClose={() => {
            setOwnerDevicesOpen(false);
            returnFocus(userMenuTriggerRef.current);
          }}
        />
      )}

      {runtimeHubOpen && local.enabled && (
        <RuntimeHubDialog
          api={local}
          {...(runtimeHubFocus ? { focusMcp: runtimeHubFocus } : {})}
          onJump={jumpFromRuntimeHub}
          onClose={() => setRuntimeHubOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          attentionAgent={attentionAgent}
          attentionAgents={attentionAgents}
          attentionDelivery={attentionDelivery}
          attentionGroup={attentionGroup}
          attentionSound={attentionSound}
          autoSaveDraft={autoSaveDraft}
          closeSettings={closeSettings}
          openRuntimeHub={openRuntimeHub}
          openMembers={openMembersFromSettings}
          pluginsVersion={workspace.pluginsVersion}
          openPlugin={(pluginId, target) => {
            const room = target ? rooms.find((item) => item.id === target.id) : currentRoom;
            if (
              !isOwner ||
              !room ||
              room.archivedAt ||
              (target && room.createdAt !== target.createdAt)
            ) {
              return false;
            }
            returnToAgentDialogRef.current = false;
            setSettingsOpen(false);
            setRuntimesFocus(undefined);
            setRemoteJoinFocus(undefined);
            setWorkspaceOpen(false);
            setArtifactsOpen(false);
            setWorktreesOpen(false);
            setProgressPanel(undefined);
            switchRoom(room.id);
            workspace.openRoomPlugin(pluginId, room);
            return true;
          }}
          currentRoomId={currentRoomId}
          draft={draft}
          ensureNotificationPermission={ensureNotificationPermission}
          interfaceDensity={interfaceDensity}
          local={local}
          localePreference={localePreference}
          messageNotifications={messageNotifications}
          messageSize={messageSize}
          notificationPermission={notificationPermission}
          notificationSound={notificationSound}
          presenceNotifications={presenceNotifications}
          reduceMotion={reduceMotion}
          richComposer={richComposer}
          rooms={liveRooms}
          remoteJoinFocus={remoteJoinFocus}
          clearRemoteJoinFocus={clearRemoteJoinFocus}
          runtimesFocus={runtimesFocus}
          sendShortcut={sendShortcut}
          setAttentionGroup={setAttentionGroup}
          setAttentionSound={setAttentionSound}
          updateAttentionAgent={updateAttentionAgent}
          setAutoSaveDraft={setAutoSaveDraft}
          setComposerPreview={setComposerPreview}
          setInterfaceDensity={setInterfaceDensity}
          setMessageSize={setMessageSize}
          setNotificationSound={setNotificationSound}
          setReduceMotion={setReduceMotion}
          statusBarVisible={statusBarVisible}
          setStatusBarVisible={setStatusBarVisible}
          setRichComposer={setRichComposer}
          setSendShortcut={setSendShortcut}
          setSettingsTab={setSettingsTab}
          setThemePreference={setThemePreference}
          setThreadWidth={setThreadWidth}
          setTimeFormat={setTimeFormat}
          settingsCloseRef={settingsCloseRef}
          settingsDialogRef={settingsDialogRef}
          settingsTab={settingsTab}
          themePreference={themePreference}
          threadWidth={threadWidth}
          timeFormat={timeFormat}
          updateAttentionDelivery={updateAttentionDelivery}
          updateMessageNotifications={updateMessageNotifications}
          updatePresenceNotifications={updatePresenceNotifications}
          username={username}
          visibleSettingsTabs={visibleSettingsTabs}
          nearby={isOwner && !guest && authToken ? { base, authToken, lanBlocked } : undefined}
        />
      )}

      {roomDialog && (
        <RoomDialog
          participants={
            roomDialog.mode === "manage" && roomDialog.room.id !== currentRoomId
              ? otherRoomAgents
              : participants
          }
          agentChanges={roomAgentChanges}
          setAgentChanges={setRoomAgentChanges}
          agentAvatarByName={agentAvatarByName}
          archiveConfirmOpen={archiveConfirmOpen}
          authToken={authToken ?? ""}
          serverBase={base}
          clearConfirmOpen={clearConfirmOpen}
          clearRoom={clearRoom}
          clearWhiteboard={clearWhiteboard}
          closeRoomDialog={closeRoomDialog}
          currentRoomId={currentRoomId}
          deleteConfirmOpen={deleteConfirmOpen}
          deleteRoom={deleteRoom}
          isOwner={isOwner}
          leadCandidates={leadCandidates}
          local={local}
          {...(isOwner && authToken
            ? {
                openImConnection: (connectionId: string) => {
                  closeRoomDialog();
                  setImFocus(connectionId);
                  setImUpgrade(false);
                  setImDialogOpen(true);
                },
              }
            : {})}
          roomDialog={roomDialog}
          roomDialogBusy={roomDialogBusy || roomDialogStale}
          roomChanged={roomDialogStale}
          onRoomChanged={invalidateRoomDialog}
          roomDialogCloseRef={roomDialogCloseRef}
          roomDialogError={roomDialogError}
          roomDialogId={roomDialogId}
          roomDialogLead={roomDialogLead}
          roomDialogName={roomDialogName}
          roomDialogRef={roomDialogRef}
          roomDialogWorkspace={roomDialogWorkspace}
          setArchiveConfirmOpen={setArchiveConfirmOpen}
          setClearConfirmOpen={setClearConfirmOpen}
          setClearWhiteboard={setClearWhiteboard}
          setDeleteConfirmOpen={setDeleteConfirmOpen}
          setRoomArchived={setRoomArchived}
          setRoomDialogId={setRoomDialogId}
          setRoomDialogLead={setRoomDialogLead}
          setRoomDialogName={setRoomDialogName}
          setRoomDialogWorkspace={setRoomDialogWorkspace}
          submitCreateRoom={submitCreateRoom}
          submitRenameRoom={submitRenameRoom}
          username={username}
        />
      )}
      {showOnboarding && onboardingOpen && (
        <OnboardingGuide steps={onboardingSteps} onClose={closeOnboarding} />
      )}
      {showOnboarding && !onboardingOpen && !agentDialogOpen && !imDialogOpen && (
        <Button className="onboarding-resume" onClick={() => setOnboardingOpen(true)}>
          {t("继续上手引导（{0}/{1}）", {
            0: onboardingSteps.filter((step) => step.done).length,
            1: onboardingSteps.length,
          })}
        </Button>
      )}
    </main>
  );
  return (
    // 设置里的 12/24 小时制：Agent 任务、调用详情、邮件提醒、连接器这些面板都从这里读
    <TimeFormatContext.Provider value={timeFormat}>
      <WorkspaceRefsContext.Provider value={workspaceRefs}>
        <AttachmentLocalOpenContext.Provider value={openAttachmentLocally}>
          <DiagnosticsContext.Provider value={diagnosticsActions}>
            <ShareAddressContext.Provider value={shareAddress}>
              {/* 邮件卡片的看全文、已读 / 星标：只给房主本人 */}
              <MailReaderProvider base={base} token={authToken} enabled={isOwner && !guest}>
                {page}
              </MailReaderProvider>
            </ShareAddressContext.Provider>
          </DiagnosticsContext.Provider>
        </AttachmentLocalOpenContext.Provider>
      </WorkspaceRefsContext.Provider>
    </TimeFormatContext.Provider>
  );
}

import { sessionReadKey } from "@superhive/protocol";
import "./styles/agent-room-shell.css";
import { prepareActors, type PreparedActors } from "./agent-room-scenery";
import type { StudioDesks } from "./agent-room-members";
import { RoomCache, type RoomScrollPosition } from "./room-cache";
import { SessionSummary, SessionTitle } from "./room-sessions";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  Attachment,
  ChatMessage,
  Invocation,
  MetaResponse,
  Participant,
  RemoteSource,
  RoomSummary,
  Todo,
  WorkspaceOverview,
} from "@superhive/protocol";
import { RemoteContentProvider } from "./remote-content";
import { WorkspaceRefsContext } from "./workspace-refs";
import type { GuestAccess } from "./access-gate";
import { agentAvatarKey } from "./avatar";
import { previewGone, useRoomSide } from "./room-side-state";
import { usePendingMessages, type PendingMessages } from "./pending-messages";
import type { ContextMenuItem } from "./context-menu";
import { ShareBar, StudioShareDialog, useShareSelection } from "./share-bar";
import { WorkspacePanel, workspaceApi, type WorkspaceFocus } from "./workspace-panel";
import { RefResolver, type RefTarget } from "./workspace-refs";
import { reportTelemetryFeature } from "./telemetry";
import { type JumpDialog, useMessageJump, useMessageWindow } from "./use-message-timeline";
import { buildProgress, type ProgressPage } from "./progress";
import { useMessageScroll } from "./use-message-scroll";
import { useEarlierMessages } from "./use-earlier-messages";
import { gapKey, recentMessages, type UsedRange } from "./history-gap";
import {
  PluginSidePanel,
  pluginLayout,
  pluginPanelKey,
  useRoomPlugins,
  type PluginCommandDispatch,
  type PluginPanelKey,
} from "./plugins";
import { pluginChannel } from "./plugin-channel";
import { matchPluginCommand } from "./plugin-host";
import type { MobilePanel, SendShortcut, SidePanelTab } from "./app-storage";
import { useComposer } from "./use-composer";
import { Tooltip } from "./tooltip";
import { Button } from "./button";
import { Icon } from "./app-icons";
import { Pressable } from "./pressable";
import { getLocale, t } from "./i18n";
import { TodoPanel, useTodoHandoffs } from "./todos";
import { todoApi, todoFromMessage } from "./todo-api";
import { useMessageActions } from "./use-message-actions";
import { splitMentions } from "./machine-message";
import { plainPreview } from "./activity";
import {
  agentsActiveInOtherSessions,
  agentTaskAttention,
  agentTasks,
  isRunningTask,
  nextAgentTaskIndex,
} from "./agent-tasks";
import { indexLatestAgentMessages } from "./agent-latest-message";
import { answerAwaits, attentionLabels, awaitingAnswerLabel } from "./attention";
import { ArtifactsPanel, useArtifactCount } from "./artifacts";
import type { RoomData } from "./use-room-data";
import type { LocalAgentsState } from "./local-agents";
import { ChatHeader, ChatNotices } from "./chat-header";
import { canHandleApproval } from "./attention";
import { MessageList } from "./message-list";
import { Composer } from "./composer";
import { RunningChips } from "./running-chips";
import { TerminalDock } from "./terminal-dock";
import { WorktreePanel } from "./worktree-panel";
import { SidePanel } from "./side-panel";
import type { useAttention } from "./attention-alerts";

/** 本机房间的来源编号 */
export const LOCAL_SOURCE_ID = "local";

// 收回访客权限后，对话流和 3D 消息详情都不能继续显示已缓存的执行步骤。
const EMPTY_TRACES: RoomData["traces"] = new Map();

/**
 * 右边那一块（对话流、输入框、右侧成员和白板、任务卡片，以及盖在上面的代码、产物、任务目录面板）
 * 画的是哪台 Hive 的房间、用谁的身份去问。本机房间传本机的；别人的房间（见
 * docs/research/remote-rooms-native-ui.md「本机网页怎么画」）传本机 Hive 转接的那一份。
 * RoomWorkspace 里的接口地址、令牌、是不是房主、访客权限一律从这里取，不直接用 App 的变量
 */
export type RoomSource = {
  /** 本机房间是 "local"，别人的是 "remote:编号"：房间缓存按它分开记 */
  id: string;
  /** 接口和实时连接的地址前缀：本机是 serverBase()；别人的是 `${serverBase()}/remote/${key}` */
  base: string;
  /** 本机照旧是 joinToken 或访客令牌；还没拿到 meta 时为空 */
  authToken: string | undefined;
  /**
   * 这台 Hive 的 /api/meta：实时连接地址、版本等；还没取到时为空。身份没变时保持同一个对象，换了对象实时连接会重连。
   * 实时连接走 `${base}/ws`，除非 wsUrl 和 base 同一个主机（那时直接用 wsUrl）：别人的房间别把 wsUrl 填成本机的
   */
  meta: MetaResponse | undefined;
  /** 你在这个房间里的身份：isOwner 为 false 时照 guest 的权限画（和 App 的 currentGuest 一样） */
  self: { username: string; isOwner: boolean; guest?: GuestAccess | undefined };
  /** 第一步别人的房间都是只读；本机房间不设 */
  readOnly?: boolean;
  /**
   * 别人的房间：本机 Hive 回的 RemoteSource（对方地址、你在那边的名字、档位、能力）。有它时本机特有的东西
   * （终端、代码 / 产物 / 任务目录面板、插件、邀请、带 Agent、本机 Agent 设置）一律不出现，只在这里按它判断
   */
  remote?: RemoteSource;
};

export type RoomWorkspaceOptions = {
  /** 远端与本机共用页面，切走时卸载场景，保留对话窗口。 */
  active?: boolean;
  sessionNav?: {
    id: string | undefined;
    select: (id: string | undefined) => void;
    browse: (trigger: HTMLElement, archived?: boolean) => void;
    create: (message: ChatMessage) => void;
  };
  source: RoomSource;
  /** 这个来源的房间数据（useRoomData）：App 的房间列表要用它的 latestSeqRef 记已读，所以由外面建好传进来 */
  room: RoomData;
  currentRoomId: string;
  /** 侧栏里这个房间的摘要：名字、仓库、主 Agent、访客能不能看文件 */
  currentRoom: RoomSummary | undefined;
  /** 本机 Agent 管家：任务目录、本机打开文件这些本机特有的入口用它 */
  local: LocalAgentsState;
  /** 匿名使用统计开着：代码、产物面板第一次打开时上报 */
  telemetryReady: boolean;
  /** 跨房间的在办调用和它们的触发消息（useActivityData）：成员名旁的计时、点 Agent 跳到它在做的事 */
  activeInvocations: ReadonlyMap<string, Invocation>;
  invocationMessages: ReadonlyMap<string, ChatMessage>;
  autoSaveDraft: boolean;
  composerSendShortcut: SendShortcut;
  richComposer: boolean;
  /** 这个页面里发出过消息（统计的首次告知等到这时再出） */
  markMessageSent: () => void;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setGotoNotice: Dispatch<SetStateAction<string | undefined>>;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  setMobilePanel: Dispatch<SetStateAction<MobilePanel | undefined>>;
  setMembersCollapsed: Dispatch<SetStateAction<boolean>>;
};

/**
 * 一个房间工作区按房间的状态：消息窗口和滚动、输入框、跳转、右侧栏、停靠的预览、代码 / 产物 / 任务目录面板、
 * 插件、待办、消息操作、按名字找任务。App 用本机的来源调一次；返回值交给 <RoomWorkspace>，
 * App 里全局的东西（⌘K、右下角提示、各个对话框）也从这里取当前房间的
 */
export function useRoomWorkspace({
  active = true,
  sessionNav,
  source,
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
}: RoomWorkspaceOptions) {
  const { base, authToken, meta, remote } = source;
  const { username, isOwner, guest: currentGuest } = source.self;
  /** 按来源分开记的键：本机照旧是房间 ID（存着的右侧栏标签页不变），别人的带上来源 */
  const sourceRoomKey =
    source.id === LOCAL_SOURCE_ID ? currentRoomId : `${source.id}/${currentRoomId}`;
  const currentRoomIdRef = useRef(currentRoomId);
  currentRoomIdRef.current = currentRoomId;
  const currentRoomName = currentRoom?.name ?? currentRoomId;
  const currentRoomWorkspace = currentRoom?.workspace;
  const {
    participants,
    whiteboard,
    whiteboardEpochRef,
    loadWhiteboardHistory,
    changeWhiteboardArchive,
  } = room;
  const sessionId = sessionNav?.id;
  const [roomView, setRoomView] = useState<{
    sourceId: string;
    initialActors: PreparedActors;
    chatHeight: number;
    chatWidth: number;
  }>();
  // 同一来源中只有顶部按钮切换视图。换房或话题只重置场景和详情。
  const roomViewOpen = active && roomView?.sourceId === source.id;
  if (roomView !== undefined && !roomViewOpen) setRoomView(undefined);
  const showConversation = useCallback(() => setRoomView(undefined), []);
  // 按需下载，首次进入不等 Suspense 的占位界面停留时间。切走后迟到的结果不能打开房间。
  const [AgentRoom, setAgentRoom] = useState<typeof import("./agent-room").default>();
  const roomLoadError = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!roomViewOpen || AgentRoom) return;
    let cancelled = false;
    import("./agent-room").then(
      (module) => {
        if (cancelled) return;
        const previous = roomLoadError.current;
        if (previous) setError((error) => (error === previous ? undefined : error));
        roomLoadError.current = undefined;
        setAgentRoom(() => module.default);
      },
      () => {
        if (cancelled) return;
        showConversation();
        roomLoadError.current = t("3D 房间加载失败，请重试");
        setError(roomLoadError.current);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [roomViewOpen, AgentRoom, setError, showConversation]);
  const session = currentRoom?.sessions?.find((item) => item.id === (sessionId ?? "main"));
  // 连接、缓存、成员和提醒仍属房间。时间线、输入和任务卡只接收当前会话。
  const messages = useMemo(
    () => room.messages.filter((item) => item.sessionId === sessionId),
    [room.messages, sessionId],
  );
  const invocations = useMemo(
    () => new Map([...room.invocations].filter(([, item]) => item.sessionId === sessionId)),
    [room.invocations, sessionId],
  );
  // 消息本身不带头像：按发送者名到成员表里查（服务端算好的头像，没有用 provider），离开房间的 Agent 回退为 "AI"
  const agentAvatarByName = useMemo(
    () =>
      new Map(
        participants
          .filter((participant) => participant.type === "agent")
          .map((participant) => [
            participant.username.toLocaleLowerCase(),
            agentAvatarKey(participant),
          ]),
      ),
    [participants],
  );
  /* 右侧栏按房间记住：当前标签页、停靠的文件预览，切回来照旧（见 room-side-state） */
  const roomSide = useRoomSide(username, sourceRoomKey);
  const [pluginTarget, setPluginTarget] = useState<{
    pluginId: string;
    roomId: string;
    createdAt: string;
  }>();
  // 工作室用临时抽屉，不覆盖普通聊天记住的标签、文件预览和折叠偏好。
  const [studioTab, setStudioTab] = useState<SidePanelTab>("members");
  const studioProgress = useState<ProgressPage>("summary");
  const chatProgress = useState<ProgressPage>("summary");
  const [progressPage, setProgressPage] = roomViewOpen ? studioProgress : chatProgress;
  const studioOpen = useRef(roomViewOpen);
  studioOpen.current = roomViewOpen;
  const activeSideTab = roomViewOpen ? studioTab : roomSide.tab;
  const [, setStudioProgress] = studioProgress;
  const [, setChatProgress] = chatProgress;
  useEffect(() => {
    if (!roomViewOpen) return;
    return () => closeMobilePanel(false);
  }, [roomViewOpen, closeMobilePanel]);
  const setTab = roomSide.setTab;
  const setSidePanelTab = useCallback(
    (tab: SetStateAction<SidePanelTab>) => {
      setPluginTarget(undefined);
      if (studioOpen.current) {
        setStudioProgress("summary");
        setStudioTab(tab);
      } else {
        setChatProgress("summary");
        setTab(tab);
      }
    },
    [setTab, setStudioProgress, setChatProgress],
  );
  const setDockedPreview = roomSide.setPreview;
  /** 有新附件或撤回时加一，产物面板和入口角标据此刷新 */
  const [artifactsEpoch, setArtifactsEpoch] = useState(0);
  /* 「产物」大面板：和「代码」一样从头部打开，默认铺满窗口；两个面板同时只开一个 */
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const artifactsButtonRef = useRef<HTMLButtonElement>(null);
  /*
   * 停靠在右侧栏的文件预览：占用成员栏的位置（成员栏收起时也会露出来），对话和输入框照常能用；
   * popped 时临时放大回弹窗。senderId、seq 用来认新版本：同一个人在本房间后来又发了同名文件。
   * 来源消息被撤回、不再带这个附件时当它没了
   */
  const storedDockedPreview = roomSide.preview;
  const dockedPreview =
    storedDockedPreview && !previewGone(storedDockedPreview, messages)
      ? storedDockedPreview
      : undefined;
  useEffect(() => {
    if (storedDockedPreview && !dockedPreview) setDockedPreview(undefined);
  }, [dockedPreview, setDockedPreview, storedDockedPreview]);
  // Agent 之间的委派、回执默认收成一行；点开的记在这里
  const [openMachineIds, setOpenMachineIds] = useState<ReadonlySet<string>>(new Set());
  // 飞书群闲聊默认折成一行；展开的那几段记下段里的消息 id（换房间回来还展开着，刷新后收起）
  const [expandedChatterIds, setExpandedChatterIds] = useState<ReadonlySet<string>>(new Set());
  // 同轮 Agent 过程与紧邻紧凑回执默认收拢；点开或跳转展开的记下其中消息 id
  const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<string>>(new Set());
  // 连续已结束的常规定时批次默认折成一行；点开或跳转展开的记下其中消息 id
  const [expandedScheduleIds, setExpandedScheduleIds] = useState<ReadonlySet<string>>(new Set());
  const pendingRef = useRef<PendingMessages | undefined>(undefined);
  /** 访客在这个房间自己那一行（成员列表里的）：期限、能不能看工作区文件以它为准，房主改了马上跟着变 */
  const guestSelfAccess = currentGuest
    ? participants.find(
        (participant) =>
          participant.username.toLocaleLowerCase() === currentGuest.username.toLocaleLowerCase(),
      )?.access
    : undefined;
  /** 访客在这个房间的期限：成员列表里自己那一行是最新的，没有就用会话里的 */
  const guestExpiresAt = currentGuest
    ? (guestSelfAccess?.expiresAt ?? currentGuest.expiresAt)
    : null;
  /**
   * 访客能不能看这个房间的工作区文件：按每次邀请设（成员列表里自己那一行最新，其次是会话里的）；
   * 对方是老版本 Server、两处都没有时，按房间设置里原来的「允许访客查看」
   */
  const guestShowFiles = currentGuest
    ? (guestSelfAccess?.showFiles ??
      currentGuest.showFiles ??
      Boolean(currentRoom?.workspaceFilesGuests))
    : false;
  /* 工作区面板（文件与 git 变更，只读）：房主总能打开；访客要邀请时允许了（房主可单独收回），服务端同样校验 */
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceCounts, setWorkspaceCounts] = useState<ReadonlyMap<string, number>>(new Map());
  const workspaceButtonRef = useRef<HTMLButtonElement>(null);
  /** 从任务卡片、成员菜单「看改动」打开时要切到的 Agent；nonce 让同一个 Agent 再点一次也生效 */
  const [workspaceFocus, setWorkspaceFocus] = useState<WorkspaceFocus>();
  // 别人的房间：「代码」面板是本机的，不出现
  const canViewWorkspace =
    !remote && Boolean(authToken) && (isOwner || Boolean(guestShowFiles && currentRoomWorkspace));
  /**
   * 看的人知不知道房间工作区，成员栏能不能拿它和 Agent 上报的比（mac-book #1782）：
   * 用本机界面看别人的房间时 currentRoom 是照侧栏拼的、没有工作区；房间列表还没到时也没有；
   * 访客没有「查看工作区文件」时 Server 不给。这几种都不挂「工作区待生效」「未用工作区」
   */
  const roomWorkspaceKnown =
    !remote && Boolean(currentRoom) && (isOwner || Boolean(guestShowFiles));
  useEffect(() => {
    if (telemetryReady && workspaceOpen && canViewWorkspace) reportTelemetryFeature("code_panel");
  }, [telemetryReady, workspaceOpen, canViewWorkspace]);
  useEffect(() => {
    if (telemetryReady && artifactsOpen) reportTelemetryFeature("artifacts_panel");
  }, [telemetryReady, artifactsOpen]);
  const workspaceRequest = useMemo(
    () => workspaceApi(base, currentRoomId, authToken),
    [base, currentRoomId, authToken],
  );
  const recordWorkspaceOverview = useCallback(
    (overview: WorkspaceOverview) =>
      setWorkspaceCounts((current) => {
        const count = overview.changeCount ?? 0;
        if (current.get(sourceRoomKey) === count) return current;
        return new Map(current).set(sourceRoomKey, count);
      }),
    [sourceRoomKey],
  );
  useEffect(() => {
    if (!canViewWorkspace) setWorkspaceOpen(false);
  }, [canViewWorkspace]);
  /** 「看改动」：打开「代码」面板并切到这个 Agent 最近的任务线（没有就看工作区） */
  function openWorkspaceFor(agent: string) {
    setArtifactsOpen(false);
    setWorkspaceFocus({ agent, nonce: Date.now() });
    setWorkspaceOpen(true);
  }
  // 顶栏「⎇ 分支」下拉：列这个仓库的任务目录，点一行在「代码」面板里打开
  const loadRoomWorktrees = useCallback(
    () => local.worktrees(currentRoomId),
    [local.worktrees, currentRoomId],
  );
  const loadWorkspaceDetail = useCallback(
    () => workspaceRequest("", { detail: "1" }) as Promise<WorkspaceOverview>,
    [workspaceRequest],
  );
  // 「任务目录」面板：从「⎇ 分支」下拉底部打开，和「代码」「产物」一样是大面板，同时只开一个
  // 工作区切换后立即卸载原面板，不能让它以新房间或新工作区的名义再读一次清单。
  const worktreeKey = JSON.stringify([currentRoomId, currentRoom?.createdAt, currentRoomWorkspace]);
  const [worktreesFor, setWorktreesFor] = useState<string>();
  const worktreesOpen = worktreesFor === worktreeKey;
  const setWorktreesOpen = useCallback(
    (open: boolean) => setWorktreesFor(open ? worktreeKey : undefined),
    [worktreeKey],
  );
  const worktreesTriggerRef = useRef<HTMLButtonElement | null>(null);
  const canManageWorktrees = !remote && isOwner && local.enabled && Boolean(currentRoomWorkspace);
  const openWorktrees = useCallback(
    (trigger: HTMLButtonElement) => {
      worktreesTriggerRef.current = trigger;
      setArtifactsOpen(false);
      setWorkspaceOpen(false);
      setWorktreesOpen(true);
    },
    [setWorktreesOpen],
  );
  useEffect(() => {
    if (workspaceOpen || artifactsOpen) setWorktreesOpen(false);
  }, [workspaceOpen, artifactsOpen, setWorktreesOpen]);
  // 换房间、或这个房间不再满足条件（不是本机房主、仓库被去掉）时收起
  useEffect(() => {
    setWorktreesOpen(false);
  }, [setWorktreesOpen, canManageWorktrees]);
  const openWorkspaceSource = useCallback((source: string) => {
    setArtifactsOpen(false);
    setWorkspaceFocus({ source, nonce: Date.now() });
    setWorkspaceOpen(true);
  }, []);
  // 消息、白板里的提交号和任务分支名：能看代码的人才变成链接，点了打开「代码」面板定位过去
  const workspaceRefs = useMemo(
    () =>
      canViewWorkspace && currentRoomWorkspace
        ? {
            resolver: new RefResolver(workspaceRequest),
            open: (target: RefTarget) => {
              setArtifactsOpen(false);
              setWorkspaceFocus(
                target.kind === "commit"
                  ? { source: "workspace", commit: target.hash, nonce: Date.now() }
                  : { source: target.source, nonce: Date.now() },
              );
              setWorkspaceOpen(true);
            },
          }
        : undefined,
    [canViewWorkspace, currentRoomWorkspace, workspaceRequest],
  );
  // 头部入口上的改动数：面板关着时不轮询，只在进房间和有新消息（Agent 多半刚改完）后查一次，最快 10 秒一次
  const workspaceCountFetched = useRef<{ roomId?: string; at: number }>({ at: 0 });
  const currentLatestSeq = currentRoom?.latestSeq;
  useEffect(() => {
    if (!canViewWorkspace || !currentRoomWorkspace || workspaceOpen) return;
    const last = workspaceCountFetched.current;
    const wait =
      last.roomId === currentRoomId ? Math.max(1500, last.at + 10_000 - Date.now()) : 300;
    const timer = window.setTimeout(() => {
      workspaceCountFetched.current = { roomId: currentRoomId, at: Date.now() };
      workspaceRequest("").then(
        (value) => recordWorkspaceOverview(value as WorkspaceOverview),
        () => undefined,
      );
    }, wait);
    return () => window.clearTimeout(timer);
  }, [
    canViewWorkspace,
    currentRoomId,
    currentRoomWorkspace,
    currentLatestSeq,
    recordWorkspaceOverview,
    workspaceOpen,
    workspaceRequest,
  ]);
  const workspaceChangeCount = currentRoomWorkspace ? (workspaceCounts.get(sourceRoomKey) ?? 0) : 0;
  const isLeadAgent = (participant: Participant) =>
    participant.type === "agent" &&
    currentRoom?.leadAgent?.toLocaleLowerCase() === participant.username.toLocaleLowerCase();
  // 主 Agent 被删掉后服务端不再派给它：输入框不再这么提示
  const currentLeadAgent = participants.find(isLeadAgent)?.username;
  const messageWindow = useMessageWindow({
    messages,
    gaps: room.gaps.get(gapKey(sessionId)),
    invocations,
    participants,
  });
  const { visibleLimit, setVisibleLimit, setExpandedTopicId, timeline } = messageWindow;
  // 「在做」超过 1 天没更新要标灰：房间整天没动静时也得重算，每 10 分钟走一次
  const [progressNow, setProgressNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setProgressNow(Date.now()), 10 * 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const progressGroups = useMemo(
    () =>
      buildProgress({
        roomId: currentRoomId,
        entries: whiteboard.values(),
        invocations: room.invocations.values(),
        messages: room.messages,
        viewer: { username, isOwner },
        now: progressNow,
      }),
    [currentRoomId, whiteboard, room.invocations, room.messages, username, isOwner, progressNow],
  );
  // 往下翻：先放出已载入的，再接着向服务器取。上次没取到时等人点重试，不自动反复取。
  const loadNewerRef = useRef<() => void>(() => undefined);
  const loadNewerFromServer = useCallback(() => loadNewerRef.current(), []);
  const scroll = useMessageScroll({
    messages,
    username,
    timeline,
    releaseWindow: messageWindow.releaseWindow,
    loadNewer:
      messageWindow.loadNewer ??
      (messageWindow.detachedAt === undefined ? undefined : loadNewerFromServer),
    historyThrough: room.historyThrough,
  });
  const { setPendingNewMessages, setShowJumpToBottom, nearBottomRef } = scroll;
  const closeStudioMessageRef = useRef<(() => void) | undefined>(undefined);
  const share = useShareSelection({
    messages,
    currentRoomId,
    currentRoomName,
    captureShareScroll: scroll.captureShareScroll,
    unchecked: room.unchecked,
    synced: room.checks !== undefined,
    studioScope: roomViewOpen ? sessionReadKey(sourceRoomKey, sessionId) : undefined,
    onStudioEnter: () => closeStudioMessageRef.current?.(),
  });
  const earlierMessages = useEarlierMessages({
    sessionId: session?.id ?? sessionId,
    roomId: currentRoomId,
    base,
    authToken,
    messages: messageWindow.loaded,
    messagesLoaded: room.messagesLoaded,
    changes: room.changes,
    addHistory: room.addHistory,
    detachedAt: messageWindow.detachedAt,
    extendWindow: messageWindow.loadNewer ? undefined : messageWindow.extendWindow,
    firstSeq: session?.firstSeq ?? room.firstSeq,
    setFirstSeq: room.setFirstSeq,
    roomEpochRef: room.roomEpochRef,
    hiddenCount: messageWindow.hiddenCount,
    earlierTopicCount: messageWindow.earlierTopicCount,
    setVisibleLimit,
    captureScrollAnchor: scroll.captureScrollAnchor,
  });
  loadNewerRef.current = () => {
    // 断线了、换回有缓存的房间，快照到了再接着取：在那之前取的还得重取一遍
    if (room.checks && earlierMessages.newer?.status === "idle") earlierMessages.newer.load();
  };

  // 插件：当前房间能用的面板和 / 命令；批准、撤销后 Server 推 plugins.changed，重新取并卸掉失效的面板
  const [pluginsVersion, setPluginsVersion] = useState(0);
  const onPluginsChanged = useCallback(() => setPluginsVersion((value) => value + 1), []);
  const { plugins, ready: pluginsReady } = useRoomPlugins({
    base,
    // 别人的房间不取插件（本机转接不放行这个接口）
    authToken: remote ? undefined : authToken,
    roomId: currentRoomId,
    version: pluginsVersion,
  });
  const pluginsRef = useRef(plugins);
  pluginsRef.current = plugins;
  const { pinned, rest } = pluginLayout(plugins);
  const chatPlugin = useState<PluginPanelKey>();
  const studioPlugin = useState<PluginPanelKey>();
  const [activePluginPanel, setActivePluginPanel] = roomViewOpen ? studioPlugin : chatPlugin;
  const [, setStudioPlugin] = studioPlugin;
  const [, setChatPlugin] = chatPlugin;
  const [pluginCommand, setPluginCommand] = useState<PluginCommandDispatch>();
  const pluginCommandNonce = useRef(0);
  // 切房间后才能改目标房间的侧栏。刷新期间不挂载之前选中的面板，也不回退到列表第一项。
  const openRoomPlugin = (pluginId: string, room: RoomSummary) => {
    setPluginCommand(undefined);
    setPluginTarget({ pluginId, roomId: room.id, createdAt: room.createdAt });
    onPluginsChanged();
    if (!studioOpen.current) setMembersCollapsed(false);
    if (studioOpen.current || window.matchMedia?.("(max-width: 1100px)").matches)
      setMobilePanel("members");
  };
  useEffect(() => {
    if (!pluginTarget) return;
    if (remote || !isOwner || !authToken || currentRoomId !== pluginTarget.roomId) {
      setPluginTarget(undefined);
      return;
    }
    if (!pluginsReady) return;
    const plugin = plugins.find((item) => item.id === pluginTarget.pluginId);
    const pin = pinned?.plugin.id === pluginTarget.pluginId;
    const first = plugin?.panels[0];
    if (!first || currentRoom?.archivedAt || currentRoom?.createdAt !== pluginTarget.createdAt) {
      setSidePanelTab("members");
      setGotoNotice(t("这个房间暂时无法打开该插件，请在「设置 → 插件」检查授权。"));
      return;
    }
    setDockedPreview(undefined);
    const nextPanel = pin ? pinned.key : pluginPanelKey(pluginTarget.pluginId, first.id);
    if (studioOpen.current) setStudioPlugin(nextPanel);
    else setChatPlugin(nextPanel);
    setSidePanelTab(pin ? "pinned" : "plugins");
  }, [
    pluginTarget,
    remote,
    isOwner,
    authToken,
    currentRoomId,
    currentRoom,
    pluginsReady,
    plugins,
    pinned,
    setDockedPreview,
    setStudioPlugin,
    setChatPlugin,
    setSidePanelTab,
    setGotoNotice,
  ]);

  // 唯一的面板被固定时，「插件」页签仍给出转到固定页签的入口。
  const sidePanelTab: SidePanelTab = pluginTarget
    ? "plugins"
    : (activeSideTab === "pinned" && !pinned) ||
        (activeSideTab === "plugins" && !rest.length && !pinned)
      ? "members"
      : activeSideTab;
  /** 输入框里的 /命令：认出是插件声明的就交给它的面板，不当消息发出去 */
  const interceptPluginCommand = useCallback((content: string) => {
    const match = matchPluginCommand(content, pluginsRef.current);
    if (!match) return false;
    const key = pluginPanelKey(match.plugin.id, match.panel);
    const nonce = ++pluginCommandNonce.current;
    if (studioOpen.current) setStudioPlugin(key);
    else setChatPlugin(key);
    setPluginCommand({
      key,
      name: match.name,
      args: match.args,
      nonce,
      roomId: currentRoomIdRef.current,
      onDelivered: () =>
        setPluginCommand((current) => (current?.nonce === nonce ? undefined : current)),
    });
    setSidePanelTab(pluginLayout(pluginsRef.current).pinned?.key === key ? "pinned" : "plugins");
    if (!studioOpen.current) setMembersCollapsed(false);
    if (studioOpen.current || window.matchMedia?.("(max-width: 1100px)").matches)
      setMobilePanel("members");
    return true;
  }, []);
  // 自己发的消息先显示在列表末尾，等 Server 确认后换成正式消息
  const pendingMessages = usePendingMessages({
    socketRef: room.socketRef,
    messages: room.messages,
    username,
    roomId: currentRoomId,
  });
  pendingRef.current = pendingMessages;
  const actionableApprovals = useMemo(() => {
    if (isOwner || !room.pendingApprovals.size) return room.pendingApprovals;
    return new Set(
      messages
        .filter(
          (m) =>
            room.pendingApprovals.has(m.id) &&
            canHandleApproval(m, participants, username, isOwner),
        )
        .map((m) => m.id),
    );
  }, [room.pendingApprovals, isOwner, messages, participants, username]);
  const composer = useComposer({
    active,
    actionableApprovals,
    sessionId,
    currentRoomName: session?.title ? currentRoomName + " / " + session.title : currentRoomName,
    username,
    currentRoomId,
    participants,
    messages,
    invocations,
    autoSaveDraft,
    sendShortcut: composerSendShortcut,
    richComposer,
    currentLeadAgent,
    base,
    authToken,
    socketRef: room.socketRef,
    pending: pendingMessages,
    interceptCommand: interceptPluginCommand,
    onSent: markMessageSent,
  });
  const { setMentionContext } = composer;
  /** 插件的 composer.insert：接在已有草稿后面另起一行，不替人发送 */
  const { setDraft: setComposerDraft, textareaRef: composerTextareaRef } = composer;
  const insertPluginText = useCallback(
    (text: string) => {
      setComposerDraft((current) => (current.trim() ? `${current.trimEnd()}\n${text}` : text));
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [setComposerDraft, composerTextareaRef],
  );
  const positions = useRef(
    new RoomCache<RoomScrollPosition & { roomKey: string; sessionId: string | undefined }>(32),
  );
  const mounted = timeline.length
    ? { from: timeline[0]!.message.seq, to: timeline.at(-1)!.message.seq }
    : undefined;
  const currentPosition = (): RoomScrollPosition => {
    const nearBottom = nearBottomRef.current;
    return {
      scrollTop: scroll.messageListRef.current?.scrollTop ?? 0,
      nearBottom,
      visibleLimit,
      // 往上翻着时固定住眼前这一段：离开期间来了新消息、断线漏了一段，回来看到的还是它
      reading: nearBottom ? messageWindow.reading : messageWindow.heldWindow(true),
      mounted,
      rows: scroll.currentPlace(),
    };
  };
  const received = () => room.behindRef.current ?? room.latestSeqRef.current;
  const rememberScroll = () =>
    positions.current.set(sessionReadKey(sourceRoomKey, sessionId), {
      ...currentPosition(),
      roomKey: sourceRoomKey,
      sessionId,
    });
  function switchSession(id?: string, nextRoom = currentRoomId) {
    beginNavigation(nextRoom);
    selectSession(id, nextRoom);
  }
  function selectSession(id?: string, nextRoom = currentRoomId) {
    if (!sessionNav || (id === sessionId && nextRoom === currentRoomId)) return;
    if (nextRoom === currentRoomId) rememberScroll();
    const saved = positions.current.get(sessionReadKey(nextRoom, id));
    scroll.restoreRoomScroll(saved, received());
    messageWindow.restoreReading(saved?.reading);
    setVisibleLimit(saved?.visibleLimit ?? 25);
    setExpandedTopicId(undefined);
    sessionNav.select(id);
    setMentionContext(undefined);
    setHighlightedMessageId(undefined);
    setGotoNotice(undefined);
  }
  const jump = useMessageJump({
    studio: roomViewOpen,
    onOpenStudioMessage: () => {
      if (share.shareMode) share.exitShareMode();
    },
    sessionId,
    ...(sessionNav &&
    (currentRoom?.sessions?.length ||
      sessionId ||
      room.messages.some((message) => !!message.sessionId))
      ? { switchSession: selectSession }
      : {}),
    messages: room.messages,
    gaps: room.gaps,
    messagesLoaded: room.messagesLoaded,
    changes: room.changes,
    addHistory: room.addHistory,
    firstSeq: room.firstSeq,
    meta,
    authToken,
    base,
    currentRoomId,
    currentRoomIdRef,
    readAround: messageWindow.readAround,
    setVisibleLimit,
    setExpandedTopicId,
    setOpenMachineIds,
    setExpandedChatterIds,
    setExpandedTurnIds,
    setExpandedScheduleIds,
    closeMobilePanel,
    setError,
    setGotoNotice,
    scroll,
    timeline,
    prunedThrough: room.prunedThrough,
  });
  const {
    setHighlightedMessageId,
    beginNavigation,
    enteringRoom,
    jumpToMessage,
    locateAttention,
    locateMessage,
    locateLatestBySender,
  } = jump;
  closeStudioMessageRef.current = jump.closeStudioMessage;
  room.viewRef.current = {
    inUse: () => {
      const placesOf = (ids: ReadonlySet<string | null | undefined>): UsedRange[] =>
        room.messages
          .filter((message) => ids.has(message.id))
          .map(({ seq, sessionId }) => ({ sessionId, from: seq, to: seq }));
      const height = scroll.messageListRef.current?.clientHeight ?? 0;
      const onScreen = scroll.rowsInView().filter(({ offset }) => offset < height);
      return [
        ...placesOf(new Set(onScreen.map(({ id }) => id))),
        ...placesOf(
          new Set<string | undefined>(share.selectedMessageIds)
            .add(jump.studioMessage?.id)
            .add(jump.pendingLocateId)
            .add(jump.pendingJumpId),
        ),
        ...(mounted ? [{ sessionId, ...mounted }] : []),
        ...placesOf(composer.answerTargets()),
        ...[...positions.current.values()].flatMap((position) =>
          position.roomKey === sourceRoomKey &&
          position.sessionId !== sessionId &&
          !position.nearBottom &&
          position.mounted
            ? [{ sessionId: position.sessionId, ...position.mounted }]
            : [],
        ),
      ];
    },
    holdPlace: () => {
      if (!nearBottomRef.current) messageWindow.holdWindow(true);
    },
  };
  const locateMessageRef = useRef(locateMessage);
  locateMessageRef.current = locateMessage;
  const locateMessageFromMarkdown = useCallback(
    (target: { messageId: string; messageSeq: number }) => {
      void locateMessageRef.current(target);
    },
    [],
  );
  const locateMessageFromOutput = useCallback(
    (target: { messageId: string; messageSeq: number }, dialog: JumpDialog) => {
      void locateMessageRef.current(target, { focus: true, dialog });
    },
    [],
  );
  const dockPreview = useCallback(
    (attachment: Attachment, origin: { senderId: string; seq: number }) => {
      // 窄屏右侧栏是抽屉：停靠着预览时由样式让它一直显示，不走抽屉的开关
      setDockedPreview({ roomId: currentRoomIdRef.current, attachment, ...origin });
    },
    [],
  );
  const closeDockedPreview = useCallback(() => setDockedPreview(undefined), []);
  const previewDocked = !roomViewOpen && Boolean(dockedPreview && !dockedPreview.popped);
  // 停靠的文件出了新版本：同一个人在本房间后来又发了同名文件，取最新那份
  const dockedNewerVersion = useMemo(() => {
    if (!dockedPreview) return undefined;
    let newest: { attachment: Attachment; seq: number } | undefined;
    for (const message of messages) {
      if (
        message.roomId !== dockedPreview.roomId ||
        message.senderId !== dockedPreview.senderId ||
        message.seq <= (newest?.seq ?? dockedPreview.seq) ||
        message.deletedAt
      )
        continue;
      const match = message.attachments?.find(
        (item) => item.name === dockedPreview.attachment.name,
      );
      if (match) newest = { attachment: match, seq: message.seq };
    }
    return newest;
  }, [dockedPreview, messages]);
  // 停靠着的文件所在的消息被保留设置删了：附件跟着删，预览里说清楚，不报「无法读取」
  const dockedGoneText =
    dockedPreview &&
    dockedPreview.roomId === currentRoomId &&
    room.prunedThrough !== undefined &&
    dockedPreview.seq <= room.prunedThrough
      ? t("附件已按保留设置删除。")
      : undefined;
  const dockedNewerNotice = dockedNewerVersion && (
    <Tooltip content={t("换成最新发的 {0}", { 0: dockedPreview?.attachment.name ?? "" })}>
      <Button
        size="sm"
        className="file-preview-newer"
        onClick={() =>
          setDockedPreview(
            (current) =>
              current && {
                ...current,
                attachment: dockedNewerVersion.attachment,
                seq: dockedNewerVersion.seq,
              },
          )
        }
      >
        {t("有新版本")}
      </Button>
    </Tooltip>
  );
  // 切回房间：停靠的预览按房间记着，照旧停靠在右侧栏（放大的弹窗收回侧栏，不突然盖住页面）。
  // 窄屏的右侧栏是盖在对话上的抽屉，切回来不自动弹出，和以前一样收起
  useEffect(() => {
    const narrow = window.matchMedia?.("(max-width: 1100px)").matches;
    setDockedPreview((current) =>
      !current || narrow ? undefined : current.popped ? { ...current, popped: false } : current,
    );
  }, [currentRoomId, setDockedPreview]);
  const todosApi = useMemo(
    () => todoApi(base, authToken, currentRoomId, username),
    [base, authToken, currentRoomId, username],
  );
  const [recordTodoEpoch, setRecordTodoEpoch] = useState(0);
  const recordingTodoRef = useRef(new Set<string>());
  async function recordMessageTodo(message: ChatMessage) {
    if (recordingTodoRef.current.has(message.id)) return;
    recordingTodoRef.current.add(message.id);
    try {
      await todosApi.add(todoFromMessage(message));
      if (currentRoomIdRef.current === message.roomId) {
        setSidePanelTab("whiteboard");
        setRecordTodoEpoch((epoch) => epoch + 1);
        if (studioOpen.current) setStudioProgress("todos");
        else {
          setChatProgress("todos");
          setMembersCollapsed(false);
        }
        if (studioOpen.current || window.matchMedia?.("(max-width: 1100px)").matches)
          setMobilePanel("members");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      recordingTodoRef.current.delete(message.id);
    }
  }
  const actions = useMessageActions({
    sessionId,
    socketRef: room.socketRef,
    setError,
    authToken,
    base,
    username,
  });
  // 成员列表里点 Agent：有等你回答、等你放行、等你决定的先跳过去，否则跳到它在做的事；短时间内再点同一个，循环到下一条。
  // 名字旁的计时、忙碌状态和点击跳转都严格按当前房间当前会话隔离：别的房间或别的子会话在干活，不代表当前会话忙
  const { agentTasksByName, otherSessionActiveAgents } = useMemo(() => {
    // 在办调用里当前房间的 + 当前房间实时的（后者更新，同一条以它为准）
    const all = [...activeInvocations.values(), ...room.invocations.values()].filter(
      (invocation) => invocation.roomId === currentRoomId,
    );
    const byName = new Map<string, Invocation[]>();
    for (const name of new Set(all.map((invocation) => invocation.agentName.toLocaleLowerCase()))) {
      const tasks = agentTasks(all, name, currentRoomId, { username, isOwner, sessionId });
      if (tasks.length) byName.set(name, tasks);
    }
    return {
      agentTasksByName: byName,
      otherSessionActiveAgents: agentsActiveInOtherSessions(all, currentRoomId, sessionId),
    };
  }, [activeInvocations, room.invocations, currentRoomId, username, isOwner, sessionId]);
  const lastAgentTaskRef = useRef<{ agent: string; id: string; at: number } | undefined>(undefined);
  /**
   * 房间级 participant.status === "busy" 的兜底判断：仅在主对话且其它子会话没有活跃任务时
   * 才视为当前会话忙（兼容无 invocation 记录的旧版 Bridge），避免别的子会话在忙时把当前会话里的成员标蓝点或置顶。
   */
  function isAgentBusy(participant: Participant) {
    return (
      participant.type === "agent" &&
      participant.status === "busy" &&
      sessionId === undefined &&
      !otherSessionActiveAgents.has(participant.username.toLocaleLowerCase())
    );
  }
  function agentTaskSummary(name: string) {
    const tasks = agentTasksByName.get(name.toLocaleLowerCase());
    if (!tasks) return undefined;
    const first = tasks[0]!;
    const attention = agentTaskAttention(first, { username, isOwner });
    const awaits =
      attention === "question" ? answerAwaits(first, { username, isOwner }) : undefined;
    const trigger =
      room.messages.find((message) => message.id === first.messageId) ??
      invocationMessages.get(first.messageId);
    // 一条消息分派给多个人时，优先展示这个名字之后的文字。
    const parts =
      trigger && !trigger.deletedAt && !first.messageRecalled
        ? splitMentions(trigger.content.slice(0, 300))
        : [];
    const index = parts.findIndex(
      (part) => part.mention && part.text.slice(1).toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
    const next = index >= 0 ? parts[index + 1] : undefined;
    const brief =
      next && !next.mention && next.text.trim()
        ? next.text
        : parts.find((part) => !part.mention && part.text.trim())?.text;
    return {
      count: tasks.length,
      seq: trigger?.seq,
      preview: brief ? plainPreview(brief).trim() : undefined,
      status:
        first.status === "queued"
          ? t("排队中")
          : first.status === "cancelling"
            ? t("停止中")
            : t("执行中"),
      // 停下在等人：悬停提示写明是等你回答、等你放行还是等你决定（访客看别人的提问写「等 Bob 回答」）
      ...(attention
        ? {
            attention: awaits ? awaitingAnswerLabel(awaits) : attentionLabels[attention],
            shortAttention: awaits
              ? awaits.me
                ? t("待回答")
                : t("等待回复")
              : attention === "approval"
                ? t("待放行")
                : t("等你决定"),
          }
        : {}),
      // 名字旁的计时：正在执行的那一轮从开始算起
      runningSince: (() => {
        const running = tasks.find(isRunningTask);
        return running ? (running.startedAt ?? running.createdAt) : undefined;
      })(),
    };
  }
  function taskMessageSeq(invocation: Invocation) {
    return (
      room.messages.find((message) => message.id === invocation.messageId)?.seq ??
      invocationMessages.get(invocation.messageId)?.seq
    );
  }
  function openAgentTask(name: string) {
    const key = name.toLocaleLowerCase();
    const tasks = agentTasksByName.get(key);
    if (!tasks) return;
    const last = lastAgentTaskRef.current;
    const index = nextAgentTaskIndex(
      tasks,
      last?.agent === key && Date.now() - last.at < 30_000 ? last.id : undefined,
    );
    const task = tasks[index]!;
    lastAgentTaskRef.current = { agent: key, id: task.id, at: Date.now() };
    if (tasks.length > 1) {
      setGotoNotice(t("@{0} 在办的第 {1}/{2} 条", { 0: name, 1: index + 1, 2: tasks.length }));
    }
    const messageSeq = taskMessageSeq(task);
    // 等你回答跳到提问，等你放行、等你决定跳到触发消息下带按钮的那条状态，都会高亮
    if (agentTaskAttention(task, { username, isOwner })) {
      locateAttention(task, messageSeq);
      return;
    }
    // 正在执行：直接跳到当前会话里的过程卡；卡片还没挂上时跳到触发消息，卡片跟着闪
    if (isRunningTask(task)) {
      if (task.sessionId === sessionId && jump.jumpToProcess(task.id)) return;
      jump.flashOrigin({ invocationIds: [task.id] });
    }
    if (
      messageSeq !== undefined &&
      !room.messages.some((message) => message.id === task.messageId)
    ) {
      void locateMessage({ messageId: task.messageId, messageSeq });
    } else {
      jumpToMessage(task.messageId);
    }
  }
  const hasSessions = Boolean(
    currentRoom?.sessions?.length || sessionId || room.messages.some((item) => !!item.sessionId),
  );
  const latestAgentMessages = useMemo(
    () =>
      indexLatestAgentMessages(recentMessages(room.messages, room.gaps), currentRoomId, sessionId),
    [room.messages, room.gaps, currentRoomId, sessionId],
  );
  function latestAgentMessageSeq(name: string): number | undefined {
    return latestAgentMessages.get(name.toLocaleLowerCase())?.seq;
  }
  function openAgentLatestMessage(name: string) {
    void locateLatestBySender(name, {
      remote: Boolean(remote),
      hasSessions,
      sessionFirstSeq: session?.firstSeq,
      roomFirstSeq: room.firstSeq,
      roomLatestSeq: room.latestSeqRef.current,
    });
  }
  const { count: artifactCount, setCounts: setArtifactCounts } = useArtifactCount({
    base,
    token: authToken,
    roomId: currentRoomId,
    epoch: artifactsEpoch,
    // 面板开着时由面板顺带报数，不重复查
    // 别人的房间没有「产物」入口，不查
    enabled: Boolean(meta) && !artifactsOpen && !remote,
  });

  /**
   * 换房间时这一块要做的：记下当前房间的滚动位置、换上新房间的缓存，清掉高亮、待跳转、新消息数、@ 的上下文。
   * App 换当前房间时调（先记已读，再调它，再换 currentRoomId）。
   * nextSourceId：要去的房间在另一个来源时给（之后再把 source 换成那个来源），缓存按「来源 + 房间」存取
   */
  const enterRoom = useCallback(
    (roomId: string, nextSourceId?: string) => {
      if (sessionNav) {
        rememberScroll();
        sessionNav.select(undefined);
      }
      const cachedScroll = room.activateRoom(roomId, currentPosition(), nextSourceId);
      const mainScroll = sessionNav ? positions.current.get(roomId) : cachedScroll;
      scroll.restoreRoomScroll(mainScroll, received());
      messageWindow.restoreReading(mainScroll?.reading);
      setProgressPage("summary");
      setHighlightedMessageId(undefined);
      enteringRoom(roomId);
      setPendingNewMessages(0);
      setMentionContext(undefined);
      setVisibleLimit(mainScroll?.visibleLimit ?? 25);
      setShowJumpToBottom(false);
    },
    [
      room.activateRoom,
      enteringRoom,
      scroll.restoreRoomScroll,
      timeline,
      messageWindow.reading,
      messageWindow.restoreReading,
      visibleLimit,
      sourceRoomKey,
      sessionId,
      sessionNav?.select,
    ],
  );

  return {
    source,
    sourceRoomKey,
    AgentRoom,
    initialActors: roomView?.initialActors,
    roomViewOpen,
    // 工作室会收起两侧栏和忙碌名单。保持原阅读宽高，避免重新换行或吸到底部。
    coveredWidth: roomViewOpen ? roomView.chatWidth : undefined,
    coveredHeight: roomViewOpen ? roomView.chatHeight : undefined,
    setRoomViewOpen: (open: boolean) => {
      beginNavigation(currentRoomId);
      if (open) closeMobilePanel(false);
      // 阅读历史时也固定首条消息，避免在房间里收信后上方的消息被滑动窗口裁掉。
      if (open && !nearBottomRef.current) messageWindow.holdWindow();
      const rect = open ? scroll.messageListRef.current?.getBoundingClientRect() : undefined;
      setRoomView(
        open
          ? {
              sourceId: source.id,
              initialActors: prepareActors(),
              chatHeight: rect?.height ?? 0,
              chatWidth: rect?.width ?? 0,
            }
          : undefined,
      );
    },
    actionableApprovals,
    canShowRoomTrace: currentGuest?.showTrace !== false && guestSelfAccess?.showTrace !== false,
    agentTasksByName,
    otherSessionActiveAgents,
    remote,
    readOnly: Boolean(source.readOnly),
    room,
    base,
    authToken,
    meta,
    username,
    isOwner,
    currentGuest,
    currentRoomId,
    currentRoom,
    sessionNav,
    session,
    switchSession,
    currentRoomName,
    currentRoomWorkspace,
    participants,
    messages,
    invocations,
    whiteboard,
    whiteboardEpochRef,
    loadWhiteboardHistory,
    changeWhiteboardArchive,
    agentAvatarByName,
    roomSide,
    setSidePanelTab,
    sidePanelTab,
    setDockedPreview,
    dockedPreview,
    previewDocked,
    dockPreview,
    closeDockedPreview,
    dockedGoneText,
    dockedNewerNotice,
    artifactsEpoch,
    setArtifactsEpoch,
    artifactsOpen,
    setArtifactsOpen,
    artifactsButtonRef,
    artifactCount,
    setArtifactCounts,
    openMachineIds,
    setOpenMachineIds,
    expandedChatterIds,
    setExpandedChatterIds,
    expandedTurnIds,
    setExpandedTurnIds,
    expandedScheduleIds,
    setExpandedScheduleIds,
    pendingRef,
    pendingMessages,
    share,
    guestExpiresAt,
    guestShowFiles,
    roomWorkspaceKnown,
    workspaceOpen,
    setWorkspaceOpen,
    workspaceButtonRef,
    workspaceFocus,
    canViewWorkspace,
    workspaceRequest,
    recordWorkspaceOverview,
    openWorkspaceFor,
    openWorkspaceSource,
    loadRoomWorktrees,
    loadWorkspaceDetail,
    workspaceChangeCount,
    workspaceRefs,
    worktreesOpen,
    setWorktreesOpen,
    worktreesTriggerRef,
    canManageWorktrees,
    openWorktrees,
    isLeadAgent,
    messageWindow,
    progressGroups,
    progressPage,
    setProgressPage,
    scroll,
    earlierMessages,
    pinned,
    rest,
    activePluginPanel,
    setActivePluginPanel,
    pluginCommand,
    pluginsVersion,
    onPluginsChanged,
    openingPlugin: Boolean(pluginTarget),
    openRoomPlugin,
    insertPluginText,
    composer,
    jump,
    locateMessage,
    locateMessageFromMarkdown,
    locateMessageFromOutput,
    todosApi,
    recordTodoEpoch,
    recordMessageTodo,
    actions,
    isAgentBusy,
    agentTaskSummary,
    openAgentTask,
    latestAgentMessageSeq,
    openAgentLatestMessage,
    taskMessageSeq,
    enterRoom,
  };
}

export type RoomWorkspaceState = ReturnType<typeof useRoomWorkspace>;

type ChatHeaderProps = ComponentProps<typeof ChatHeader>;
type ChatNoticesProps = ComponentProps<typeof ChatNotices>;
type MessageListProps = ComponentProps<typeof MessageList>;
type SidePanelProps = ComponentProps<typeof SidePanel>;

/**
 * App 给右边那一块的东西：布局（两侧栏收没收、宽度、窄屏抽屉）、全局的状态和设置、
 * 本机特有的入口（终端、本机 Agent 的设置和恢复、代码面板里的房间设置）、菜单和提醒
 */
/** 别人的房间（本机界面画）在 RoomWorkspace 上多出来的：标题旁的标签、出口、顶上的黄条、被移出时的提示 */
export type RemoteWorkspaceView = {
  /** 标题旁的「小明的 Hive · 访客」 */
  label: string;
  /** 悬停标签看到的：对方地址、你在那边的名字、到期时间 */
  details: ReactNode;
  /** 「在对方页面打开」：桌面端嵌页面或新窗口，浏览器用交接码开新标签页 */
  openOnPeer: () => void;
  /** 房间顶上的黄条（连不上、暂停实时更新、身份结束） */
  banner?: ReactNode;
  /** 你已经不在这个房间了（被移出、房间删了）：输入框收起，只写这一句 */
  gone?: boolean;
};

export type RoomWorkspaceProps = {
  workspace: RoomWorkspaceState;
  /** 别人的房间才给（workspace.remote 有值时）：见 RemoteWorkspaceView */
  remoteView?: RemoteWorkspaceView;
  /** 「进展」大面板（所有房间的，App 管）：放在产物和任务目录面板之间，层叠顺序和原来一样 */
  progressOverview?: ReactNode;
  // 布局
  roomsCollapsed: boolean;
  setRoomsCollapsed: ChatHeaderProps["setRoomsCollapsed"];
  /** 嵌在别人的桌面端里时，顶栏的「收起左侧栏」切那边的 */
  hostRooms: ChatHeaderProps["hostRooms"];
  mobilePanel: MobilePanel | undefined;
  openMobilePanel: ChatHeaderProps["openMobilePanel"];
  closeMobilePanel: (restoreFocus?: boolean) => void;
  membersCollapsed: boolean;
  setMembersCollapsed: ChatHeaderProps["setMembersCollapsed"];
  panelWidths: SidePanelProps["panelWidths"];
  resizePanel: SidePanelProps["resizePanel"];
  collapsePanel: SidePanelProps["collapsePanel"];
  membersCloseRef: RefObject<HTMLButtonElement | null>;
  // App 的状态和设置
  error: string | undefined;
  setError: Dispatch<SetStateAction<string | undefined>>;
  showNotificationPrompt: boolean;
  dismissNotificationPrompt: () => void;
  ensureNotificationPermission: ChatNoticesProps["ensureNotificationPermission"];
  worktreeNotices: ChatNoticesProps["worktreeNotices"];
  setWorktreeNotices: ChatNoticesProps["setWorktreeNotices"];
  setGotoNotice: Dispatch<SetStateAction<string | undefined>>;
  connectionState: "connecting" | "online" | "offline";
  loadingStatus: MessageListProps["loadingStatus"];
  timeFormat: MessageListProps["timeFormat"];
  composerSendShortcut: SendShortcut;
  fingerTyping: boolean;
  richComposer: boolean;
  openSendSettings: () => void;
  setSettingsTab: ChatHeaderProps["setSettingsTab"];
  setSettingsOpen: ChatHeaderProps["setSettingsOpen"];
  accessNow: number;
  agentDialogOpen: boolean;
  openAgentDialog: SidePanelProps["openAgentDialog"];
  setInviteDialogOpen: SidePanelProps["setInviteDialogOpen"];
  openGuestAgentDialog: () => void;
  /** 右侧「进展」顶上的「所有房间」：只有一个房间时不给 */
  openProgressOverview: SidePanelProps["openProgressOverview"];
  // 本机特有
  local: LocalAgentsState;
  desktopTerminal: ReturnType<typeof import("./terminal-dock").useDesktopTerminal>;
  localAgentNames: Set<string>;
  localAgentFor: MessageListProps["localAgentFor"];
  agentSettingsButton: SidePanelProps["agentSettingsButton"];
  isRemovedMember: SidePanelProps["isRemovedMember"];
  memberRecoveryActions: SidePanelProps["memberRecoveryActions"];
  openAgentTerminal: MessageListProps["openAgentTerminal"];
  openProxySettings: () => void;
  setRetryModelFor: MessageListProps["setRetryModelFor"];
  openRoomDialog: (
    dialog: { mode: "create" } | { mode: "manage"; room: RoomSummary },
    trigger: HTMLButtonElement,
  ) => void;
  // 菜单和提醒
  openSenderMenu: MessageListProps["openSenderMenu"];
  studioActions?: (participant: Participant) => ContextMenuItem[];
  studioNavigation?: ReactNode;
  openMemberMenu: (
    event: ReactMouseEvent<HTMLElement>,
    participant: Participant,
    anchor?: HTMLElement,
  ) => void;
  setContextMenu: MessageListProps["openContextMenu"];
  attention: Pick<ReturnType<typeof useAttention>, "seenTargets" | "markSeenOnScreen">;
};

/** 右边那一块：对话栏、盖在上面的代码 / 产物 / 任务目录面板、右侧栏。状态都在 useRoomWorkspace 里 */
export function RoomWorkspace({
  workspace,
  remoteView,
  progressOverview,
  roomsCollapsed,
  setRoomsCollapsed,
  hostRooms,
  mobilePanel,
  openMobilePanel,
  closeMobilePanel,
  membersCollapsed,
  setMembersCollapsed,
  panelWidths,
  resizePanel,
  collapsePanel,
  membersCloseRef,
  error,
  setError,
  showNotificationPrompt,
  dismissNotificationPrompt,
  ensureNotificationPermission,
  worktreeNotices,
  setWorktreeNotices,
  setGotoNotice,
  connectionState,
  loadingStatus,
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
  openProgressOverview,
  local,
  desktopTerminal,
  localAgentNames,
  localAgentFor,
  agentSettingsButton,
  isRemovedMember,
  memberRecoveryActions,
  openAgentTerminal,
  openProxySettings,
  setRetryModelFor,
  openRoomDialog,
  openSenderMenu,
  openMemberMenu,
  studioActions,
  studioNavigation,
  setContextMenu,
  attention,
}: RoomWorkspaceProps) {
  const {
    room,
    base,
    authToken,
    username,
    isOwner,
    currentGuest,
    currentRoomId,
    currentRoom,
    sessionNav,
    session,
    switchSession,
    currentRoomName,
    currentRoomWorkspace,
    participants,
    messages,
    invocations,
    whiteboard,
    whiteboardEpochRef,
    loadWhiteboardHistory,
    changeWhiteboardArchive,
    agentAvatarByName,
    setSidePanelTab,
    sidePanelTab,
    setDockedPreview,
    dockedPreview,
    previewDocked,
    dockPreview,
    closeDockedPreview,
    dockedGoneText,
    dockedNewerNotice,
    artifactsEpoch,
    artifactsOpen,
    setArtifactsOpen,
    artifactsButtonRef,
    artifactCount,
    setArtifactCounts,
    openMachineIds,
    setOpenMachineIds,
    expandedChatterIds,
    setExpandedChatterIds,
    expandedTurnIds,
    setExpandedTurnIds,
    expandedScheduleIds,
    setExpandedScheduleIds,
    pendingMessages,
    share,
    workspaceOpen,
    setWorkspaceOpen,
    workspaceButtonRef,
    workspaceFocus,
    canViewWorkspace,
    workspaceRequest,
    recordWorkspaceOverview,
    openWorkspaceFor,
    openWorkspaceSource,
    loadRoomWorktrees,
    loadWorkspaceDetail,
    workspaceChangeCount,
    worktreesOpen,
    setWorktreesOpen,
    worktreesTriggerRef,
    canManageWorktrees,
    openWorktrees,
    isLeadAgent,
    messageWindow,
    progressGroups,
    progressPage,
    setProgressPage,
    scroll,
    earlierMessages,
    pinned,
    rest,
    activePluginPanel,
    setActivePluginPanel,
    pluginCommand,
    openingPlugin,
    insertPluginText,
    composer,
    jump,
    locateMessage,
    locateMessageFromMarkdown,
    todosApi,
    recordTodoEpoch,
    recordMessageTodo,
    actions,
    isAgentBusy,
    agentTaskSummary,
    openAgentTask,
    latestAgentMessageSeq,
    openAgentLatestMessage,
    remote,
    readOnly,
  } = workspace;
  const { appendMention } = composer;
  const { roomViewOpen, setRoomViewOpen, AgentRoom } = workspace;
  const SharePanel = roomViewOpen ? StudioShareDialog : ShareBar;
  const studioRosterOpen = roomViewOpen && mobilePanel === "members" && sidePanelTab === "members";
  const [studioDesks, setStudioDesks] = useState<StudioDesks>();
  const openDeskRef = useRef<((id: string) => boolean) | null>(null);
  const { extendAgentBudget, removeWhiteboardEntry, startNewTopic } = actions;
  const { locateProgress } = jump;
  const online = participants.filter((participant) => participant.status !== "offline");
  const offline = participants.filter(
    (participant) => participant.status === "offline" && !participant.hidden,
  );
  const openOnPeer = remoteView?.openOnPeer;
  const remoteContent = useMemo(() => (openOnPeer ? { openOnPeer } : undefined), [openOnPeer]);
  const todoProps = {
    todos: [...room.todos.values()],
    members: participants,
    recordTodoEpoch,
    viewerId: participants.find(
      (member) => member.username.toLocaleLowerCase() === username.toLocaleLowerCase(),
    )?.id,
    canManage: isOwner && !readOnly && connectionState === "online",
    actions: todosApi,
    onLocate: (todo: Todo) => {
      if (todo.sourceMessageId && todo.sourceMessageSeq)
        locateMessageFromMarkdown({
          messageId: todo.sourceMessageId,
          messageSeq: todo.sourceMessageSeq,
        });
    },
  };
  const handoffs = useTodoHandoffs(todoProps, room);
  const renderPlugin = (panels: typeof rest) => (
    <PluginSidePanel
      plugins={panels}
      channel={pluginChannel(room.socketRef)}
      active={activePluginPanel}
      setActive={setActivePluginPanel}
      command={pluginCommand}
      base={base}
      authToken={authToken}
      roomId={currentRoomId}
      context={{
        roomId: currentRoomId,
        memberId: todoProps.viewerId,
        locale: getLocale(),
        theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
        viewer: isOwner ? "owner" : "guest",
      }}
      api={{
        messages: (limit) =>
          recentMessages(messages, room.gaps)
            .filter((message) => !message.deletedAt)
            .slice(-limit)
            .map((message) => ({
              seq: message.seq,
              sender: message.senderName,
              content: message.content,
              createdAt: message.createdAt,
            })),
        members: () =>
          participants
            .filter((p) => !p.hidden && !p.access?.ended && !p.access?.paused && !p.access?.revoked)
            .map((participant) => ({
              id: participant.id,
              status: participant.status,
              name: participant.username,
              type: participant.type,
              online: participant.status !== "offline",
            })),
        insertIntoComposer: insertPluginText,
      }}
    />
  );
  const view = (
    <>
      <section
        className="chat-panel panel"
        data-studio={roomViewOpen ? "" : undefined}
        // 别人的房间叠在本机房间上面：跳到正文的链接、焦点还认本机那一块
        {...(remote ? { "data-source": "remote" } : { id: "main-content" })}
        tabIndex={-1}
      >
        <ChatHeader
          roomView={{ open: roomViewOpen, setOpen: setRoomViewOpen }}
          sessionTitle={
            sessionNav ? (
              <SessionTitle
                roomName={currentRoomName}
                session={session}
                onOpen={sessionNav.browse}
              />
            ) : undefined
          }
          roomsCollapsed={roomsCollapsed}
          setRoomsCollapsed={setRoomsCollapsed}
          hostRooms={hostRooms}
          mobilePanel={mobilePanel}
          openMobilePanel={(panel, trigger) => {
            if (roomViewOpen && panel === "members") setSidePanelTab("members");
            openMobilePanel(panel, trigger);
          }}
          currentRoomName={currentRoomName}
          online={online}
          messages={messages}
          currentRoomWorkspace={currentRoomWorkspace}
          currentRoom={currentRoom}
          isOwner={isOwner}
          local={local}
          loadRoomWorktrees={loadRoomWorktrees}
          loadWorkspaceDetail={loadWorkspaceDetail}
          openWorkspaceSource={openWorkspaceSource}
          openWorktrees={openWorktrees}
          setSettingsTab={setSettingsTab}
          setSettingsOpen={setSettingsOpen}
          startNewTopic={startNewTopic}
          artifactsButtonRef={artifactsButtonRef}
          artifactsOpen={artifactsOpen}
          setArtifactsOpen={setArtifactsOpen}
          artifactCount={artifactCount}
          canViewWorkspace={canViewWorkspace}
          workspaceButtonRef={workspaceButtonRef}
          workspaceOpen={workspaceOpen}
          setWorkspaceOpen={setWorkspaceOpen}
          workspaceChangeCount={workspaceChangeCount}
          share={share}
          previewDocked={previewDocked}
          membersCollapsed={membersCollapsed}
          setMembersCollapsed={setMembersCollapsed}
          setDockedPreview={setDockedPreview}
          {...(desktopTerminal && !remote
            ? { terminal: { open: desktopTerminal.open, toggle: desktopTerminal.toggle } }
            : {})}
          {...(remoteView
            ? {
                remote: {
                  label: remoteView.label,
                  details: remoteView.details,
                  openOnPeer: remoteView.openOnPeer,
                },
              }
            : {})}
        />
        {/* 桌面端：对话和终端面板放在一起，终端可以在底部、右侧或铺满；浏览器里这两层是 display: contents */}
        <div
          className="chat-body"
          data-terminal={desktopTerminal ? "" : undefined}
          data-terminal-maximized={
            desktopTerminal?.open && desktopTerminal.layout.maximized ? "" : undefined
          }
        >
          <div
            className="chat-main"
            // 终端最大化时对话还在下面排着（滚动位置、草稿都不动），但不能被 Tab 到、也不读给读屏
            inert={desktopTerminal?.open && desktopTerminal.layout.maximized ? true : undefined}
          >
            <ChatNotices
              error={error}
              setError={setError}
              showNotificationPrompt={showNotificationPrompt}
              invocations={invocations}
              messages={messages}
              worktreeNotices={worktreeNotices}
              setWorktreeNotices={setWorktreeNotices}
              isOwner={isOwner}
              local={local}
              currentRoomId={currentRoomId}
              setGotoNotice={setGotoNotice}
              extendAgentBudget={extendAgentBudget}
              dismissNotificationPrompt={dismissNotificationPrompt}
              ensureNotificationPermission={ensureNotificationPermission}
            />
            {remoteView?.banner}
            {sessionNav && currentRoom?.sessions?.length ? (
              <SessionSummary
                sessions={currentRoom.sessions}
                current={session}
                select={switchSession}
                onOpen={sessionNav.browse}
                jump={locateMessageFromMarkdown}
              />
            ) : null}
            <div className={roomViewOpen ? "chat-views in-room" : "chat-views"}>
              <MessageList
                coveredHeight={workspace.coveredHeight}
                coveredWidth={workspace.coveredWidth}
                scroll={scroll}
                win={messageWindow}
                earlier={earlierMessages}
                jump={jump}
                share={roomViewOpen && share.shareMode ? { ...share, shareMode: false } : share}
                composer={composer}
                actions={actions}
                messages={messages}
                pendingMessages={pendingMessages.visible.filter(
                  (item) => item.payload.sessionId === sessionNav?.id,
                )}
                onRetryPending={pendingMessages.retry}
                messagesLoaded={room.messagesLoaded}
                initialLoading={!room.hasLoadedRoomRef.current}
                loadingStatus={loadingStatus}
                readOnly={readOnly}
                currentRoomName={currentRoomName}
                currentRoomId={currentRoomId}
                currentRoomWorkspace={currentRoomWorkspace}
                username={username}
                guest={currentGuest}
                isOwner={isOwner}
                base={base}
                authToken={authToken}
                connectionState={connectionState}
                participants={participants}
                invocations={invocations}
                canShowRoomTrace={workspace.canShowRoomTrace}
                traces={workspace.canShowRoomTrace ? room.traces : EMPTY_TRACES}
                pendingApprovals={room.pendingApprovals}
                agentAvatarByName={agentAvatarByName}
                timeFormat={timeFormat}
                openMachineIds={openMachineIds}
                setOpenMachineIds={setOpenMachineIds}
                expandedChatterIds={expandedChatterIds}
                setExpandedChatterIds={setExpandedChatterIds}
                expandedTurnIds={expandedTurnIds}
                setExpandedTurnIds={setExpandedTurnIds}
                expandedScheduleIds={expandedScheduleIds}
                setExpandedScheduleIds={setExpandedScheduleIds}
                openSenderMenu={openSenderMenu}
                openContextMenu={setContextMenu}
                locateMessageFromMarkdown={locateMessageFromMarkdown}
                onContinueSession={sessionNav?.create}
                onQuoteInMain={
                  sessionNav?.id
                    ? (source) => {
                        composer.quoteInMain(source);
                        switchSession();
                      }
                    : undefined
                }
                onRecordTodo={
                  isOwner && !readOnly && connectionState === "online"
                    ? recordMessageTodo
                    : undefined
                }
                dockPreview={dockPreview}
                setRetryModelFor={setRetryModelFor}
                localAgentFor={localAgentFor}
                openAgentTerminal={openAgentTerminal}
                {...(local.enabled && !remote ? { openProxySettings } : {})}
                canViewWorkspace={canViewWorkspace}
                openWorkspaceFor={openWorkspaceFor}
                seenTargets={attention.seenTargets}
                onSeenOnScreen={attention.markSeenOnScreen}
              />
              {roomViewOpen &&
                (AgentRoom ? (
                  <AgentRoom
                    key={sessionReadKey(workspace.sourceRoomKey, sessionNav?.id)}
                    messageOpen={Boolean(jump.studioMessage || share.shareMode)}
                    initialActors={workspace.initialActors}
                    roomId={currentRoomId}
                    activityScope={workspace.sourceRoomKey}
                    activityHistory={{
                      base,
                      authToken,
                      ready: room.messagesLoaded,
                      epoch: artifactsEpoch,
                    }}
                    navigation={studioNavigation}
                    memberActions={studioActions}
                    onDesks={studioRosterOpen ? setStudioDesks : undefined}
                    openDeskRef={openDeskRef}
                    onBoard={(page, trigger) => {
                      setSidePanelTab("whiteboard");
                      setProgressPage(page);
                      openMobilePanel("members", trigger);
                    }}
                    sessionId={sessionNav?.id}
                    participants={participants}
                    messages={messages}
                    invocations={invocations}
                    tasks={workspace.agentTasksByName}
                    busyElsewhere={workspace.otherSessionActiveAgents}
                    pendingApprovals={workspace.actionableApprovals}
                    traces={workspace.canShowRoomTrace ? room.traces : undefined}
                    onLocateMessage={workspace.locateMessageFromOutput}
                    username={username}
                    isOwner={isOwner}
                    onMessage={(message) => jump.jumpToMessage(message.id, { focus: true })}
                    onTask={(task, dialog) =>
                      jump.locateAttention(task, workspace.taskMessageSeq(task), {
                        focus: true,
                        dialog,
                      })
                    }
                  />
                ) : (
                  <div className="chat-room-loading" role="status">
                    {t("正在加载 3D 房间")}
                  </div>
                ))}
            </div>
            <SharePanel
              share={share}
              messages={roomViewOpen ? messages : messageWindow.loaded}
              currentRoomName={currentRoomName}
              agentAvatarByName={agentAvatarByName}
            />
            {session?.archived && !composer.answering && !composer.answerNotice && sessionNav ? (
              <div className="session-archived">
                <Button onClick={(event) => sessionNav.browse(event.currentTarget, true)}>
                  {t("会话已归档，打开列表恢复")}
                </Button>
              </div>
            ) : readOnly ? (
              <ReadOnlyComposer
                gone={Boolean(remoteView?.gone)}
                openOnPeer={remoteView?.openOnPeer}
                showJumpToBottom={!roomViewOpen && scroll.showJumpToBottom}
                pendingNewMessages={roomViewOpen ? 0 : scroll.pendingNewMessages}
                jumpToLatest={scroll.jumpToLatest}
              />
            ) : (
              <Composer
                composer={composer}
                studio={roomViewOpen}
                {...(isOwner && !currentGuest && local.ownerAccess && !remote
                  ? { storageOwner: local, roomCreatedAt: currentRoom?.createdAt }
                  : {})}
                showJumpToBottom={!roomViewOpen && scroll.showJumpToBottom}
                pendingNewMessages={roomViewOpen ? 0 : scroll.pendingNewMessages}
                jumpToLatest={scroll.jumpToLatest}
                connectionState={connectionState}
                sendShortcut={composerSendShortcut}
                fingerTyping={fingerTyping}
                richComposer={richComposer}
                currentRoomId={currentRoomId}
                onOpenSendSettings={openSendSettings}
                status={
                  !roomViewOpen && (
                    <RunningChips
                      messageList={scroll.shadowHost}
                      participants={participants}
                      invocations={invocations}
                      roomInvocations={room.invocations}
                      messages={messages}
                      roomId={currentRoomId}
                      sessionId={sessionNav?.id}
                      username={username}
                      isOwner={isOwner}
                      jump={jump}
                    />
                  )
                }
              />
            )}
          </div>
          {!remote && <TerminalDock state={desktopTerminal} cwd={currentRoomWorkspace} />}
        </div>
      </section>

      {workspaceOpen && canViewWorkspace && (
        <WorkspacePanel
          api={workspaceRequest}
          roomId={currentRoomId}
          workspaceConfigured={Boolean(currentRoomWorkspace)}
          isOwner={isOwner}
          onOverview={recordWorkspaceOverview}
          focus={workspaceFocus}
          revealFile={
            local.enabled && local.mode === "local"
              ? (source, path) => local.revealWorkspaceFile(currentRoomId, source, path)
              : undefined
          }
          onClose={() => {
            setWorkspaceOpen(false);
            window.requestAnimationFrame(() => workspaceButtonRef.current?.focus());
          }}
          onOpenSettings={() => {
            if (!currentRoom || !workspaceButtonRef.current) return;
            setWorkspaceOpen(false);
            openRoomDialog({ mode: "manage", room: currentRoom }, workspaceButtonRef.current);
          }}
        />
      )}

      {artifactsOpen && (
        <ArtifactsPanel
          base={base}
          token={authToken}
          roomId={currentRoomId}
          epoch={artifactsEpoch}
          onCounts={setArtifactCounts}
          onLocate={(item) => {
            // 先关面板再跳：面板铺满时挡着聊天
            setArtifactsOpen(false);
            void locateMessage(item);
          }}
          {...(!roomViewOpen && {
            onDock: (item) => {
              // 关掉铺满的产物面板，露出对话，文件停在右侧栏
              setArtifactsOpen(false);
              dockPreview(item, { senderId: item.senderId, seq: item.messageSeq });
            },
          })}
          onClose={() => {
            setArtifactsOpen(false);
            window.requestAnimationFrame(() => artifactsButtonRef.current?.focus());
          }}
        />
      )}

      {progressOverview}

      {worktreesOpen && canManageWorktrees && currentRoom && (
        <WorktreePanel
          roomId={currentRoomId}
          roomCreatedAt={currentRoom.createdAt}
          roomWorkspace={currentRoomWorkspace}
          roomName={currentRoomName}
          api={local}
          onClose={() => {
            setWorktreesOpen(false);
            window.requestAnimationFrame(() => worktreesTriggerRef.current?.focus());
          }}
        />
      )}

      <SidePanel
        studio={studioRosterOpen}
        desks={studioRosterOpen ? studioDesks : undefined}
        openDesk={(id) => openDeskRef.current?.(id) ?? false}
        readOnly={readOnly}
        viewerId={todoProps.viewerId}
        openProgressOverview={openProgressOverview}
        todoCount={todoProps.todos.filter((todo) => !todo.completed).length}
        todoPanel={
          <TodoPanel
            key={JSON.stringify([currentRoomId, todoProps.viewerId])}
            {...todoProps}
            handoffs={handoffs}
          />
        }
        roomWorkspace={currentRoom?.workspace}
        roomWorkspaceKnown={workspace.roomWorkspaceKnown}
        accessNow={accessNow}
        agentDialogOpen={agentDialogOpen}
        agentSettingsButton={agentSettingsButton}
        agentTaskSummary={agentTaskSummary}
        isAgentBusy={isAgentBusy}
        appendMention={appendMention}
        authToken={authToken}
        base={base}
        changeWhiteboardArchive={changeWhiteboardArchive}
        closeDockedPreview={closeDockedPreview}
        closeMobilePanel={closeMobilePanel}
        currentRoomId={currentRoomId}
        dockedNewerNotice={dockedNewerNotice}
        dockedGoneText={dockedGoneText}
        dockedPreview={dockedPreview}
        guest={currentGuest}
        isLeadAgent={isLeadAgent}
        isOwner={isOwner}
        loadWhiteboardHistory={loadWhiteboardHistory}
        local={local}
        localAgentNames={localAgentNames}
        isRemovedMember={isRemovedMember}
        memberRecoveryActions={memberRecoveryActions}
        locateProgress={locateProgress}
        membersCloseRef={membersCloseRef}
        mobilePanel={mobilePanel}
        offline={offline}
        online={online}
        openAgentDialog={openAgentDialog}
        openAgentTask={openAgentTask}
        latestAgentMessageSeq={latestAgentMessageSeq}
        openAgentLatestMessage={openAgentLatestMessage}
        openMemberMenu={openMemberMenu}
        panelWidths={panelWidths}
        previewDocked={previewDocked}
        progressGroups={progressGroups}
        progressPage={progressPage}
        setProgressPage={setProgressPage}
        removeWhiteboardEntry={removeWhiteboardEntry}
        resizePanel={resizePanel}
        collapsePanel={collapsePanel}
        setDockedPreview={setDockedPreview}
        openGuestAgentDialog={openGuestAgentDialog}
        setInviteDialogOpen={setInviteDialogOpen}
        setSidePanelTab={setSidePanelTab}
        sidePanelTab={sidePanelTab}
        whiteboard={whiteboard}
        whiteboardEpochRef={whiteboardEpochRef}
        pinnedPlugin={
          pinned ? { title: pinned.title, panel: renderPlugin([pinned.plugin]) } : undefined
        }
        pluginPanel={
          openingPlugin ? (
            <p className="plugin-side-empty" role="status">
              {t("正在打开插件面板…")}
            </p>
          ) : rest.length ? (
            renderPlugin(rest)
          ) : pinned ? (
            <div className="plugin-side-empty">
              <p>{t("「{0}」已固定在侧栏。", { 0: pinned.title })}</p>
              <Button size="sm" onClick={() => setSidePanelTab("pinned")}>
                {t("打开「{0}」", { 0: pinned.title })}
              </Button>
            </div>
          ) : undefined
        }
      />
    </>
  );
  if (!remote) return view;
  // 别人的房间：提交号、分支名不变成链接（指的是对方的仓库），外链图片点了才加载
  return (
    <WorkspaceRefsContext.Provider value={undefined}>
      <RemoteContentProvider value={remoteContent}>{view}</RemoteContentProvider>
    </WorkspaceRefsContext.Provider>
  );
}

/**
 * 只能看的房间里输入框的位置：一行说明和「在对方页面打开」；被移出、房间没了时只写「你已经不在这个房间了」。
 * 回到最新、新消息数照常有
 */
function ReadOnlyComposer({
  gone,
  openOnPeer,
  showJumpToBottom,
  pendingNewMessages,
  jumpToLatest,
}: {
  gone: boolean;
  openOnPeer: (() => void) | undefined;
  showJumpToBottom: boolean;
  pendingNewMessages: number;
  jumpToLatest: () => void;
}) {
  return (
    <div className="composer composer-readonly">
      {showJumpToBottom && (
        <Tooltip content={t("回到最新消息")}>
          <Pressable className="jump-to-bottom" aria-label={t("滚动到底部")} onClick={jumpToLatest}>
            <Icon name="arrow-down" size={16} />
          </Pressable>
        </Tooltip>
      )}
      {pendingNewMessages > 0 && (
        <Pressable className="jump-pill" onClick={jumpToLatest}>
          {t("↓ {0} 条新消息", { 0: pendingNewMessages })}
        </Pressable>
      )}
      <div className="readonly-note" role="note">
        {gone ? (
          <span>{t("你已经不在这个房间了")}</span>
        ) : (
          <>
            <span>{t("这一版只能看。要说话，点『在对方页面打开』")}</span>
            {openOnPeer && (
              <Button size="sm" onClick={openOnPeer}>
                {t("在对方页面打开")}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

import { getLocale, t } from "./i18n";
import { PanelResizer, type CollapsiblePanel, type ResizablePanel } from "./panel-resizer";
import { DragDotsGlyph, HiveLogo, Icon, PinGlyph, ThemeSwitcher } from "./app-icons";
import { SidebarToolsBar, badgeCount } from "./sidebar-tools";
import {
  AttentionFilterChip,
  AttentionRoomGroup,
  type AttentionGroupFilter,
  type useAttention,
} from "./attention-alerts";
import {
  storedThemeKey,
  storedUsernameKey,
  type MobilePanel,
  type ThemePreference,
} from "./app-storage";
import { avatarHueStyle } from "./avatar";
import { docsHref } from "./docs-link";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import type { RoomSummary } from "@superhive/protocol";
import type { ActivityView } from "./activity";
import type { TaskCounts } from "./activity-tasks";
import type { IncidentAttentionItem } from "./incidents-panel";
import type { useRoomReorder } from "./room-reorder";
import { Tooltip } from "./tooltip";
import { KeyCombo } from "./key-combo";
import { shortcutOf } from "./shortcuts";
import { Button, IconButton } from "./button";
import { DesktopUpdateEntry } from "./desktop-update";
import { desktopBridge } from "./desktop-bridge";
import { SUPERHIVE_REPOSITORY } from "./feedback";
import { returnFocus } from "./focus-return";
import { openJoinDialog } from "./join-remote";
import {
  RemoteRoomRow,
  RemoteServerList,
  useRemoteSessionPins,
  type RemoteServerListProps,
  type RemoteServersState,
} from "./remote-servers-list";
import { remoteNameClashes, type SidebarListEntry } from "./sidebar-remote-rooms";
import type { RemoteGuestRoom } from "./remote-servers-model";
import { FeishuLogo } from "./feishu-logo";
import { Chevron } from "./select";
import { useLongPress } from "./long-press";
import {
  summarizeRoomGroup,
  useCollapsedRoomGroups,
  visibleGroupRooms,
  type RoomGroupKey,
  type RoomRowStatus,
  type SidebarEntry,
} from "./room-groups";
import { Pressable } from "./pressable";
import { RoomRunningMark, runningTasksLabel } from "./room-running";
import { UnseenDoneMark, isUnseenDoneClick, unseenDoneTitle } from "./unseen-done";

/** 浏览器里「下载客户端」指向的地方：GitHub Releases 最新版（有 Windows 安装包和 macOS dmg） */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/wangrongding/SuperHive/releases/latest";

/** 分组的右键菜单（和「⋯」）要用到的：组在置顶顺序里的写法、组里的房间、折叠没有和折叠开关 */
export type RoomGroupMenuTarget = {
  id: Extract<SidebarEntry<RoomSummary>, { kind: "group" }>["id"];
  label: string;
  rooms: readonly RoomSummary[];
  collapsed: boolean;
  toggle: () => void;
};

/** 左侧栏：房间列表、需要处理的事项与当前用户 */
export function RoomSidebar({
  activeRoomCount,
  attention,
  attentionFilter,
  attentionGroup,
  closeMobilePanel,
  connectionState,
  currentRoomId,
  freezeRoomList,
  incidentAttention,
  incidentEntry,
  fingerTyping,
  isOwner,
  mobilePanel,
  openActivity,
  openGoto,
  openProgress,
  openOwnerDevices,
  openRoomDialog,
  openRoomGroupMenu,
  openFeedback,
  openShortcuts,
  panelWidths,
  renderRoomItem,
  resizePanel,
  collapsePanel,
  roomNameOf,
  roomReorder,
  roomStatusOf,
  openUnseenDone,
  roomsCloseRef,
  remote,
  openRemoteJoins,
  openRemoteRoomMenu,
  openRemoteAgentMenu,
  remoteAgentsManageable,
  scheduleCounts,
  progressCounts = { blocked: 0, inProgress: 0 },
  openSchedules,
  setImDialogOpen,
  setConnectorsOpen,
  connectorIssues = 0,
  setMobilePanel,
  setSettingsOpen,
  setShowArchivedRooms,
  setThemePreference,
  setUserMenuOpen,
  setUsername,
  settingsTriggerRef,
  showArchivedRooms,
  sidebarRooms,
  taskCounts,
  thawRoomList,
  themePreference,
  unreadMentionCount,
  userMenuOpen,
  userMenuTriggerRef,
  username,
}: {
  activeRoomCount: number;
  attention: ReturnType<typeof useAttention>;
  /** 本机在设置里选了只看某个 Agent：「需要你处理」标题行（分组没开时是「房间列表」标题行）标出来，能一点清除 */
  attentionFilter?: AttentionGroupFilter | undefined;
  attentionGroup: boolean;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  connectionState: "connecting" | "online" | "offline";
  /** 当前打开的房间：它在折叠的分组里时，这一行照样显示在组头下面 */
  currentRoomId: string;
  freezeRoomList: () => void;
  /** 升级给人的故障单和待批准的规则提议，排在「需要你处理」里任务的后面 */
  incidentAttention: readonly IncidentAttentionItem[];
  /** 左侧「故障」入口：只给这台电脑上的房主，排在最后一行的第一个；count 是还没人管的故障单和规则提议 */
  incidentEntry:
    { count: number; open: (trigger?: HTMLElement, focusId?: string) => void } | undefined;
  /** 只用手指操作（touch-input）：没有实体键盘，快捷键提示和「快捷键」入口都不出 */
  fingerTyping: boolean;
  isOwner: boolean;
  mobilePanel: MobilePanel | undefined;
  openGoto: () => void;
  openActivity: (view: ActivityView, trigger?: HTMLElement | null) => void;
  /** 打开（开着时关上）「进展」大面板；trigger 是关上后焦点要回去的地方 */
  openProgress: (trigger: HTMLElement) => void;
  /** 用户菜单「在其他设备登录」：只在这台电脑（或已登录的设备）上给房主 */
  openOwnerDevices?: (() => void) | undefined;
  openFeedback?: (() => void) | undefined;
  /** 打开快捷键帮助；trigger 是关上后焦点要回去的地方 */
  openShortcuts: (trigger: HTMLElement | null) => void;
  openRoomDialog: (
    dialog: { mode: "create" } | { mode: "manage"; room: RoomSummary },
    trigger: HTMLButtonElement,
  ) => void;
  /** 分组的右键菜单：anchor 是触屏上的「⋯」，菜单贴着它弹出 */
  openRoomGroupMenu: (
    event: ReactMouseEvent<HTMLElement>,
    group: RoomGroupMenuTarget,
    anchor?: HTMLElement,
  ) => void;
  panelWidths: { rooms: number; members: number; preview: number };
  renderRoomItem: (room: RoomSummary, index: number, pinned: boolean) => ReactNode;
  resizePanel: (panel: ResizablePanel, width: number) => void;
  /** 分隔线拖过头松手：收起房间栏（同顶栏「隐藏房间列表」），宽度放回拖动前的 */
  collapsePanel: (panel: CollapsiblePanel, widthBefore: number) => void;
  roomNameOf: (roomId: string) => string;
  roomReorder: ReturnType<typeof useRoomReorder>;
  /** 房间行右边的状态（和 renderRoomItem 同一个口径）：分组折叠后在组头上汇总 */
  roomStatusOf: (room: RoomSummary) => RoomRowStatus;
  /** 点了折叠的分组标题上的 ✓：跳到这些房间里最早做完、你还没看的那条回复 */
  openUnseenDone?: (roomIds: readonly string[]) => void;
  roomsCloseRef: RefObject<HTMLButtonElement | null>;
  /**
   * 别人的服务器上的房间：你进得去的已经并进 sidebarRooms，只有你的 Agent 在的留在最下面；
   * 浏览器里打开时没有
   */
  remote?: RemoteServersState | undefined;
  /** 没有菜单时点了只有 Agent 在的房间：打开设置 → 这台电脑 → 带到别处的 Agent，定位到那一行 */
  openRemoteJoins?: RemoteServerListProps["openRemoteJoins"];
  /** 点一下、右键、长按只有 Agent 在的房间：让它离线 / 重新上线、退出房间、在设置里查看 */
  openRemoteAgentMenu?: RemoteServerListProps["onAgentMenu"];
  /** 这台设备能不能管本机：管不了时那一行的悬停说明不说「让它离线」（菜单项是灰的） */
  remoteAgentsManageable?: boolean;
  /** 并进房间列表的别人的房间的右键菜单（触屏是「⋯」和长按）：在新窗口打开、忘掉这个服务器 */
  openRemoteRoomMenu?:
    | ((event: ReactMouseEvent<HTMLElement>, entry: RemoteGuestRoom, anchor?: HTMLElement) => void)
    | undefined;
  /** 左侧「定时任务」入口：pending 是所有房间里待执行的，attention 是上次打开面板后才失败、错过的 */
  scheduleCounts: { pending: number; attention: number };
  /** 左侧「进展」入口：所有没归档房间白板上的阻塞、进行中（见 activity-progress 的 overviewCounts） */
  progressCounts?: { blocked: number; inProgress: number };
  openSchedules: (trigger?: HTMLElement | null) => void;
  setImDialogOpen: Dispatch<SetStateAction<boolean>>;
  setConnectorsOpen: Dispatch<SetStateAction<boolean>>;
  /** 授权码失效的连接器个数；有才在「连接器」上标出来 */
  connectorIssues?: number;
  setMobilePanel: Dispatch<SetStateAction<MobilePanel | undefined>>;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  setShowArchivedRooms: Dispatch<SetStateAction<boolean>>;
  setThemePreference: Dispatch<SetStateAction<ThemePreference>>;
  setUserMenuOpen: Dispatch<SetStateAction<boolean>>;
  setUsername: Dispatch<SetStateAction<string>>;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  showArchivedRooms: boolean;
  /** 置顶区和其余的一项项：房间，或绑了飞书群的房间合成的一组（见 room-groups 的 sidebarEntries），再加上别人的服务器上你进得去的房间 */
  sidebarRooms: { pinned: SidebarEntry<RoomSummary>[]; others: SidebarListEntry<RoomSummary>[] };
  /** 「Agent 任务」弹窗每段的条数（见 activity-tasks 的 countTasks） */
  taskCounts: TaskCounts;
  thawRoomList: (element: HTMLElement) => void;
  themePreference: ThemePreference;
  unreadMentionCount: number;
  userMenuOpen: boolean;
  userMenuTriggerRef: RefObject<HTMLButtonElement | null>;
  username: string;
}) {
  const userMenuRef = useRef<HTMLDivElement>(null);
  const roomGroups = useCollapsedRoomGroups();
  const [expandedRemoteSessions, setExpandedRemoteSessions] = useState<Record<string, boolean>>({});
  const remoteSessionPins = useRemoteSessionPins();
  /** 鼠标停着、焦点在里面时冻结不置顶的房间顺序：其余房间的列表和整组置顶的组都挂这一套 */
  const freezeProps: FreezeProps = {
    onPointerEnter: freezeRoomList,
    onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => thawRoomList(event.currentTarget),
    onFocus: freezeRoomList,
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const list = event.currentTarget;
      // 焦点还在列表里（用 Tab 换到下一个房间）就继续保持
      if (!list.contains(event.relatedTarget as Node | null)) {
        window.setTimeout(() => thawRoomList(list));
      }
    },
  };
  /** 和别的房间撞名的别人的房间：↗ 图标后写短服务器名 */
  const remoteClashes = useMemo(() => remoteNameClashes(sidebarRooms), [sidebarRooms]);
  const renderEntry = (entry: SidebarListEntry<RoomSummary>, index: number, pinned: boolean) => {
    if (entry.kind === "remote") {
      const isShowing =
        remote?.shown?.origin === entry.origin && remote.shown.roomId === entry.room.id;
      const expanded =
        !!entry.room.sessions?.length && (expandedRemoteSessions[entry.id] ?? isShowing);
      return (
        <RemoteRoomRow
          key={entry.id}
          entry={entry}
          active={isShowing}
          activeSessionId={isShowing ? remote?.shown?.sessionId : undefined}
          expanded={expanded}
          onToggleExpand={() =>
            setExpandedRemoteSessions((current) => ({ ...current, [entry.id]: !expanded }))
          }
          pinnedSessions={remoteSessionPins.pinsFor(entry.origin)}
          onTogglePinSession={(sessionId) => remoteSessionPins.toggle(entry.origin, sessionId)}
          // 浏览器里点了是开新标签页，不写「在单独的窗口里打开」
          inWindow={Boolean(remote?.remote) && (!remote?.remote?.show || entry.window)}
          onOpen={(target, options) => {
            if (options?.sessionId && options.sessionId !== "main")
              setExpandedRemoteSessions((current) => ({ ...current, [target.id]: true }));
            if (options) remote?.openRoom(target, options);
            else remote?.openRoom(target);
            // 窄窗口里左侧栏是抽屉：放到右边以后收起来，露出那个房间
            closeMobilePanel(false);
          }}
          showServer={remoteClashes.has(entry.id)}
          canManage={remoteAgentsManageable}
          onMenu={openRemoteRoomMenu}
        />
      );
    }
    return entry.kind === "room" ? (
      renderRoomItem(entry.room, index, pinned)
    ) : (
      <RoomGroupSection
        key={entry.id}
        id={entry.id}
        group={entry.key}
        rooms={entry.rooms}
        collapsed={roomGroups.isCollapsed(entry.key)}
        onToggle={() => roomGroups.toggle(entry.key)}
        currentRoomId={currentRoomId}
        renderRoomItem={renderRoomItem}
        roomStatusOf={roomStatusOf}
        {...(openUnseenDone ? { openUnseenDone } : {})}
        openMenu={openRoomGroupMenu}
        {...(pinned ? { pinned: { index, reorder: roomReorder, freezeProps } } : {})}
      />
    );
  };
  /** 「房间列表」右边的数：没归档的本机房间，加上并进来的别人的房间 */
  const listedCount =
    activeRoomCount + sidebarRooms.others.filter((entry) => entry.kind === "remote").length;
  const search = shortcutOf("search");
  const goto = shortcutOf("goto");
  // 菜单只靠点击开关：点头像栏切换，点菜单外任何地方、按 Esc 关上
  useEffect(() => {
    if (!userMenuOpen) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (!userMenuRef.current?.contains(event.target as Node)) setUserMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setUserMenuOpen(false);
      returnFocus(userMenuTriggerRef.current);
    };
    document.addEventListener("mousedown", closeOnOutside);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutside);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [setUserMenuOpen, userMenuOpen, userMenuTriggerRef]);
  return (
    <aside
      className={`rooms-panel panel ${mobilePanel === "rooms" ? "mobile-open" : ""}`}
      aria-label={t("房间列表")}
    >
      <PanelResizer
        panel="rooms"
        width={panelWidths.rooms}
        onResize={resizePanel}
        onCollapse={(widthBefore) => collapsePanel("rooms", widthBefore)}
      />
      <div className="sidebar-header">
        <div className="brand">
          <HiveLogo compact />
          <strong>SuperHive</strong>
        </div>
        <Tooltip
          content={
            connectionState === "online"
              ? t("Hive 已在线")
              : connectionState === "connecting"
                ? t("正在连接")
                : t("连接已中断")
          }
        >
          <div className={`connection ${connectionState}`} role="status" aria-live="polite">
            <span aria-hidden="true" />
            <span className="connection-label">
              {connectionState === "online"
                ? t("Hive 已在线")
                : connectionState === "connecting"
                  ? t("正在连接")
                  : t("连接已中断")}
            </span>
          </div>
        </Tooltip>
        <IconButton
          ref={roomsCloseRef}
          className="panel-close"
          label={t("关闭房间列表")}
          onClick={() => closeMobilePanel()}
        >
          <Icon name="close" />
        </IconButton>
      </div>
      <nav className="sidebar-actions" aria-label={t("快捷操作")}>
        <div className="sidebar-action-row sidebar-search">
          <Tooltip
            content={t(search.label)}
            shortcut={search.keys}
            hints={[{ label: t(goto.label), keys: goto.keys }]}
          >
            <Pressable
              className="sidebar-action"
              aria-label={t("搜索消息")}
              aria-haspopup="dialog"
              onClick={(event) => openActivity("search", event.currentTarget)}
            >
              <Icon name="search" size={16} />
              <span>{getLocale() === "en" ? t("搜索") : t("搜索消息")}</span>
              {!fingerTyping && <KeyCombo keys={search.keys} className="sidebar-shortcut quiet" />}
            </Pressable>
          </Tooltip>
          <Tooltip content={t(goto.label)} shortcut={goto.keys}>
            <Pressable
              className="sidebar-action sidebar-goto"
              aria-label={t(goto.label)}
              aria-haspopup="dialog"
              onClick={openGoto}
            >
              <span>{t("跳转")}</span>
              <Icon name="arrow-right" size={14} />
            </Pressable>
          </Tooltip>
        </div>
        <Pressable
          className="sidebar-action"
          aria-label={
            unreadMentionCount > 0
              ? t("提及我，{0} 条未读", { 0: unreadMentionCount })
              : t("提及我")
          }
          aria-haspopup="dialog"
          onClick={(event) => openActivity("mentions", event.currentTarget)}
        >
          <Icon name="at" size={16} />
          <span>{t("提及我")}</span>
          {unreadMentionCount > 0 && (
            <span className="sidebar-badge accent" aria-hidden="true">
              {unreadMentionCount > 99 ? "99+" : unreadMentionCount}
            </span>
          )}
        </Pressable>
        <TaskEntry counts={taskCounts} onOpen={(trigger) => openActivity("tasks", trigger)} />
        {/* 访客没有并进最后一行的那几个入口：定时任务照旧整行带字，不留一个孤零零的图标 */}
        {!isOwner && <ScheduleEntry counts={scheduleCounts} onOpen={openSchedules} />}
      </nav>
      {attentionGroup && (
        <AttentionRoomGroup
          items={attention.items}
          incidents={incidentAttention}
          filter={attentionFilter}
          roomName={roomNameOf}
          onOpen={attention.open}
          onOpenIncident={(item) => incidentEntry?.open(undefined, item.id)}
        />
      )}
      <div className="sidebar-section-label">
        <span>{t("房间列表")}</span>
        {/* 分组没开、又选了只看某个 Agent：房间行上的数字是筛过的，「只看 xx ×」挪到房间列表的标题行，
            贴着被筛的数字；不放「Agent 任务」那行，它的数字和弹窗不按 Agent 筛 */}
        {!attentionGroup && attentionFilter && <AttentionFilterChip filter={attentionFilter} />}
        <span className="panel-meta">{listedCount}</span>
        {isOwner && (
          <div className="room-actions">
            <Tooltip content={t("新建房间")}>
              <Pressable
                className="sidebar-action room-create"
                aria-label={t("新建房间")}
                aria-haspopup="dialog"
                onClick={(event) => openRoomDialog({ mode: "create" }, event.currentTarget)}
              >
                <Icon name="plus" size={14} />
                <span>{t("新建")}</span>
              </Pressable>
            </Tooltip>
            <Tooltip content={t("粘贴对方发来的邀请链接或接入命令")}>
              <Pressable
                className="sidebar-action"
                data-entry="join"
                aria-label={t("加入别人的房间")}
                aria-haspopup="dialog"
                onClick={() => openJoinDialog()}
              >
                <Icon name="login" size={14} />
                <span>{t("加入")}</span>
              </Pressable>
            </Tooltip>
          </div>
        )}
      </div>
      {/* 置顶区和其余房间一起滚动：置顶多了也不会把下面挤得只剩一小块 */}
      <div className="room-scroll" ref={roomReorder.scrollRef}>
        {sidebarRooms.pinned.length > 0 && (
          <div
            className={`room-list pinned ${roomReorder.dragging ? "reordering" : ""}`}
            ref={roomReorder.listRef}
            role="group"
            aria-label={t("已置顶")}
          >
            <div className="room-pinned-heading" aria-hidden="true">
              <span className="room-pinned-heading-icon">
                <PinGlyph />
              </span>
              <span>{t("已置顶")}</span>
              <span className="panel-meta">{sidebarRooms.pinned.length}</span>
            </div>
            {sidebarRooms.pinned.map((entry, index) => renderEntry(entry, index, true))}
          </div>
        )}
        {/* 绑了飞书群的房间（不含单独置顶的）合成一组，当成一项和别的房间一起按活跃度排，能折叠 */}
        <div className="room-list" {...freezeProps}>
          {sidebarRooms.others.map((entry, index) => renderEntry(entry, index, false))}
        </div>
        {/* 别人的服务器上你进得去的房间并在这个列表里，和本机房间一起按活跃排；只有你的 Agent 在的留在最下面按服务器分组 */}
        {remote && (
          <RemoteServerList
            state={remote}
            openRemoteJoins={openRemoteJoins}
            onAgentMenu={openRemoteAgentMenu}
            canManage={remoteAgentsManageable}
          />
        )}
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="room-archived-toggle"
        onClick={() => setShowArchivedRooms((current) => !current)}
      >
        {showArchivedRooms ? t("隐藏已归档房间") : t("显示已归档房间")}
      </Button>
      {isOwner && (
        <SidebarToolsBar
          incidentEntry={incidentEntry}
          scheduleCounts={scheduleCounts}
          openSchedules={openSchedules}
          progressCounts={progressCounts}
          openProgress={openProgress}
          setImDialogOpen={setImDialogOpen}
          setConnectorsOpen={setConnectorsOpen}
          connectorIssues={connectorIssues}
        />
      )}
      <DesktopUpdateEntry />
      <div className="sidebar-user" ref={userMenuRef}>
        {userMenuOpen && (
          <div className="user-menu" role="menu" aria-label={t("用户菜单")}>
            <div className="user-menu-theme">
              <span>{t("主题")}</span>
              <ThemeSwitcher
                value={themePreference}
                onChange={(value) => {
                  setThemePreference(value);
                  localStorage.setItem(storedThemeKey, value);
                }}
              />
            </div>
            {openOwnerDevices && (
              <Pressable
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  setMobilePanel(undefined);
                  openOwnerDevices();
                }}
              >
                <Icon name="devices" size={15} />
                <span>{t("在其他设备登录")}</span>
              </Pressable>
            )}
            {!fingerTyping && (
              <Pressable
                role="menuitem"
                className="user-menu-shortcuts"
                aria-label={t("快捷键")}
                onClick={() => {
                  setUserMenuOpen(false);
                  openShortcuts(userMenuTriggerRef.current);
                }}
              >
                <Icon name="keyboard" size={15} />
                <span>{t("快捷键")}</span>
                <KeyCombo keys={shortcutOf("help").keys} className="quiet" />
              </Pressable>
            )}
            <a
              role="menuitem"
              className="user-menu-docs"
              href={docsHref("home")}
              target="_blank"
              rel="noreferrer"
              onClick={() => {
                setUserMenuOpen(false);
                setMobilePanel(undefined);
              }}
            >
              <Icon name="help" size={15} />
              <span>{t("帮助与文档")}</span>
              <Icon name="external" size={13} />
            </a>
            <a
              role="menuitem"
              className="user-menu-external"
              href={SUPERHIVE_REPOSITORY}
              target="_blank"
              rel="noreferrer"
              onClick={() => {
                setUserMenuOpen(false);
                setMobilePanel(undefined);
              }}
            >
              <Icon name="github" size={15} />
              <span>GitHub</span>
              <Icon name="external" size={13} />
            </a>
            {/* 桌面客户端里不出：客户端自己有 DesktopUpdateEntry 管更新 */}
            {!desktopBridge() && (
              <a
                role="menuitem"
                className="user-menu-external"
                href={DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => {
                  setUserMenuOpen(false);
                  setMobilePanel(undefined);
                }}
              >
                <Icon name="download" size={15} />
                <span>{t("下载客户端")}</span>
                <Icon name="external" size={13} />
              </a>
            )}
            {openFeedback && (
              <Pressable
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  openFeedback();
                }}
              >
                <Icon name="message" size={15} />
                <span>{t("反馈问题 / 建议功能")}</span>
              </Pressable>
            )}
            <Pressable
              role="menuitem"
              className="user-menu-logout"
              onClick={() => {
                setUserMenuOpen(false);
                localStorage.removeItem(storedUsernameKey);
                setUsername("");
              }}
            >
              <Icon name="logout" size={15} />
              <span>{t("退出")}</span>
            </Pressable>
          </div>
        )}
        <div className="sidebar-identity-row">
          <Pressable
            ref={userMenuTriggerRef}
            className="sidebar-user-chip"
            aria-label={t("用户菜单")}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
            onClick={() => setUserMenuOpen((current) => !current)}
          >
            <span className="identity-avatar" style={avatarHueStyle(username)} aria-hidden="true">
              {username.slice(0, 1).toUpperCase()}
            </span>
            <span className="identity-copy">
              <strong>{username}</strong>
            </span>
          </Pressable>
          {openFeedback && (
            <IconButton
              className="sidebar-feedback"
              label={t("反馈问题 / 建议功能")}
              aria-haspopup="dialog"
              onClick={openFeedback}
            >
              <Icon name="message" size={18} />
            </IconButton>
          )}
          <IconButton
            ref={settingsTriggerRef}
            className="sidebar-settings"
            label={t("设置")}
            aria-haspopup="dialog"
            onClick={() => {
              setUserMenuOpen(false);
              setMobilePanel(undefined);
              setSettingsOpen(true);
            }}
          >
            <Icon name="settings" size={18} />
          </IconButton>
        </div>
      </div>
    </aside>
  );
}

/** 鼠标停着、焦点在里面时冻结顺序的那几个事件 */
type FreezeProps = Pick<
  HTMLAttributes<HTMLElement>,
  "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur"
>;

/** 分组的名字和图标：按平台 */
function roomGroupLabel(group: RoomGroupKey): string {
  switch (group) {
    case "feishu":
      return t("飞书");
  }
}

function RoomGroupLogo({ group }: { group: RoomGroupKey }) {
  switch (group) {
    case "feishu":
      return <FeishuLogo size={12} />;
  }
}

/**
 * 一个 IM 平台的房间分组：组头写平台和房间数，点一下（或 Enter、空格）折叠、展开，右键（触屏是「⋯」、长按）打开分组菜单。
 * 组里的房间比组头缩进一级。折叠后只留当前打开的房间那一行；藏起来的房间里有任务在跑、要处理、有未读时，
 * 汇总显示在组头右边，和房间行同一套标记，不会把新消息藏掉。
 * 整组置顶时（pinned）它是置顶区里的一项：组头带图钉，能和置顶的房间一起拖动、Alt + ↑/↓ 排序
 */
function RoomGroupSection({
  id,
  group,
  rooms,
  collapsed,
  onToggle,
  currentRoomId,
  renderRoomItem,
  roomStatusOf,
  openUnseenDone,
  openMenu,
  pinned,
}: {
  id: RoomGroupMenuTarget["id"];
  group: RoomGroupKey;
  rooms: readonly RoomSummary[];
  collapsed: boolean;
  onToggle: () => void;
  currentRoomId: string;
  renderRoomItem: (room: RoomSummary, index: number, pinned: boolean) => ReactNode;
  roomStatusOf: (room: RoomSummary) => RoomRowStatus;
  openUnseenDone?: (roomIds: readonly string[]) => void;
  openMenu: (
    event: ReactMouseEvent<HTMLElement>,
    group: RoomGroupMenuTarget,
    anchor?: HTMLElement,
  ) => void;
  /** 整组置顶：在置顶区里的位置、拖动排序，和冻结组里房间先后的那套事件 */
  pinned?: {
    index: number;
    reorder: ReturnType<typeof useRoomReorder>;
    freezeProps: FreezeProps;
  };
}) {
  const listId = useId();
  const longPress = useLongPress();
  const label = roomGroupLabel(group);
  const shown = visibleGroupRooms(rooms, collapsed, currentRoomId);
  const hidden = collapsed ? rooms.filter((room) => room.id !== currentRoomId) : [];
  const hiddenStatuses = hidden.map((room) => ({ room, status: roomStatusOf(room) }));
  const summary = summarizeRoomGroup(hiddenStatuses.map(({ status }) => status));
  const badge = (count: number) => (count > 99 ? "99+" : count);
  const placement = pinned?.reorder.itemStyle(id, pinned.index);
  const reorderProps = pinned?.reorder.itemProps(id);
  const menu = (event: ReactMouseEvent<HTMLElement>, anchor?: HTMLElement) =>
    openMenu(event, { id, label, rooms, collapsed, toggle: onToggle }, anchor);
  // 和房间行同一个规则：有要处理的就不再标做完没看的 ✓
  const text = {
    running: summary.running
      ? summary.runningAgents.length === summary.running
        ? runningTasksLabel(summary.running, summary.runningAgents)
        : t("{0} 个任务进行中", { 0: summary.running })
      : undefined,
    attention: summary.attention ? t("{0} 个任务需要处理", { 0: summary.attention }) : undefined,
    done:
      !summary.attention && summary.unseenDone
        ? summary.unseenAgents.length === summary.unseenDone
          ? unseenDoneTitle(summary.unseenAgents)
          : t("{0} 个任务做完了，你还没看结果", { 0: summary.unseenDone })
        : undefined,
    unread: summary.unread ? t("{0} 个房间有未读消息", { 0: summary.unread }) : undefined,
  };
  const parts = [text.running, text.attention, text.done, text.unread].filter(
    (part): part is string => Boolean(part),
  );
  return (
    <div
      className={`room-group ${collapsed ? "collapsed" : ""} ${pinned ? "pinned" : ""} ${placement?.dragging ? "dragging" : ""}`}
      role="group"
      aria-label={label}
      data-group={group}
      {...pinned?.freezeProps}
      {...reorderProps}
      style={placement?.style}
    >
      <div className="room-group-head" {...longPress} onContextMenu={(event) => menu(event)}>
        {pinned && (
          <span className="room-drag-handle" aria-hidden="true" data-no-long-press="">
            <DragDotsGlyph />
          </span>
        )}
        <Tooltip content={pinned ? t("已置顶，拖动可调整顺序（Alt + ↑/↓ 也可以）") : undefined}>
          <Pressable
            className="room-group-toggle"
            aria-expanded={!collapsed}
            aria-controls={listId}
            aria-label={[t("{0}，{1} 个房间", { 0: label, 1: rooms.length }), ...parts].join(
              t("，"),
            )}
            {...(pinned ? { "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown" } : {})}
            onClick={(event) => {
              // 点的是 ✓：跳到藏起来的房间里最早那条没看的回复，分组不动
              if (text.done && openUnseenDone && isUnseenDoneClick(event)) {
                openUnseenDone(
                  hiddenStatuses
                    .filter(({ status }) => status.unseenDone > 0)
                    .map(({ room }) => room.id),
                );
                return;
              }
              onToggle();
            }}
          >
            <span className="room-group-chevron" aria-hidden="true">
              <Chevron />
            </span>
            <span className="room-group-title" aria-hidden="true">
              <RoomGroupLogo group={group} />
              <span className="room-group-name">{label}</span>
              <span className="panel-meta">{rooms.length}</span>
            </span>
            {parts.length > 0 && (
              // 名字里已经念过这些数，标记本身不再给读屏；鼠标停上去看说明，和房间行一样
              <span className="room-group-status" aria-hidden="true">
                {text.running && (
                  <RoomRunningMark
                    count={summary.running}
                    agents={summary.runningAgents.length > 0 ? summary.runningAgents : undefined}
                    tooltip={text.running}
                  />
                )}
                {text.attention && (
                  <Tooltip content={text.attention}>
                    <span className="room-task attention">{badge(summary.attention)}</span>
                  </Tooltip>
                )}
                {text.done && (
                  <Tooltip
                    title={text.done}
                    content={
                      openUnseenDone
                        ? t("点 ✓ 从最早那条看起，再点跳下一条；右键分组「全部标为已看」一次清掉")
                        : t("右键分组「全部标为已看」一次清掉")
                    }
                  >
                    <UnseenDoneMark count={summary.unseenDone} />
                  </Tooltip>
                )}
                {text.unread && (
                  <Tooltip content={text.unread}>
                    <span className="room-group-unread">{badge(summary.unread)}</span>
                  </Tooltip>
                )}
              </span>
            )}
          </Pressable>
        </Tooltip>
        {/* 触屏没有右键：和房间行一样给一个「⋯」打开分组菜单 */}
        <IconButton
          className="room-group-more"
          label={t("{0} 分组的更多操作", { 0: label })}
          tooltip={false}
          aria-haspopup="menu"
          onClick={(event) => menu(event, event.currentTarget)}
        >
          <Icon name="more" size={16} />
        </IconButton>
      </div>
      <div id={listId} className="room-group-rooms">
        {shown.map((room, index) => renderRoomItem(room, index, false))}
      </div>
    </div>
  );
}

/**
 * 侧栏「Agent 任务」：和弹窗分段同一个口径。绿点数字是进行中，黄色数字是要你处理的（等你回答 + 需要处理）；
 * 排队的还没开始，不上角标，悬停的说明里和各段一起列出
 */
function TaskEntry({
  counts,
  onOpen,
}: {
  counts: TaskCounts;
  onOpen: (trigger: HTMLElement) => void;
}) {
  const needsYou = counts.waiting + counts.attention;
  const parts = [
    counts.running ? t("{0} 个进行中", { 0: counts.running }) : undefined,
    counts.waiting ? t("{0} 个等你回答", { 0: counts.waiting }) : undefined,
    counts.attention ? t("{0} 个需要处理", { 0: counts.attention }) : undefined,
    counts.queued ? t("{0} 个排队", { 0: counts.queued }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const next = shortcutOf("next-attention");
  return (
    <Tooltip
      content={parts.length ? parts.join(" · ") : t("所有房间的 Agent 任务")}
      hints={[{ label: t(next.label), keys: next.keys }]}
    >
      <Pressable
        className="sidebar-action"
        data-entry="tasks"
        aria-label={[t("Agent 任务"), ...parts].join(t("，"))}
        aria-haspopup="dialog"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <Icon name="activity" size={16} />
        <span>{t("Agent 任务")}</span>
        {counts.running > 0 && (
          <span className="sidebar-badge running" aria-hidden="true">
            {badgeCount(counts.running)}
          </span>
        )}
        {needsYou > 0 && (
          <span className="sidebar-badge warning" aria-hidden="true">
            {badgeCount(needsYou)}
          </span>
        )}
      </Pressable>
    </Tooltip>
  );
}

/**
 * 访客的「定时任务」整行入口（房主的在底部工具栏 sidebar-tools.tsx 里）：
 * 地方够，待执行（灰）、没正常完成（黄）两个数并排在名字后面
 */
function ScheduleEntry({
  counts,
  onOpen,
}: {
  counts: { pending: number; attention: number };
  onOpen: (trigger: HTMLElement) => void;
}) {
  const parts = [
    counts.pending ? t("{0} 个待执行", { 0: counts.pending }) : undefined,
    counts.attention ? t("{0} 个没有正常完成", { 0: counts.attention }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const name = [t("定时任务"), ...parts].join(t("，"));
  return (
    <Tooltip content={t("所有房间的定时任务")}>
      <Pressable
        className="sidebar-action"
        data-entry="schedules"
        aria-label={name}
        aria-haspopup="dialog"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <Icon name="clock" size={16} />
        <span>{t("定时任务")}</span>
        {counts.pending > 0 && (
          <span className="sidebar-badge" aria-hidden="true">
            {badgeCount(counts.pending)}
          </span>
        )}
        {counts.attention > 0 && (
          <span className="sidebar-badge warning" aria-hidden="true">
            {badgeCount(counts.attention)}
          </span>
        )}
      </Pressable>
    </Tooltip>
  );
}

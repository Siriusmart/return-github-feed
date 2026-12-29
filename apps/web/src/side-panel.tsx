import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { t } from "./i18n";
import { PanelResizer, type CollapsiblePanel, type ResizablePanel } from "./panel-resizer";
import { FilePreview } from "./attachments";
import { fitSideTabs, stopActivationKeys } from "./ui-utils";
import { sidePanelTabs, type MobilePanel, type SidePanelTab } from "./app-storage";
import { Icon } from "./app-icons";
import { Tooltip } from "./tooltip";
import { customPersona } from "./persona";
import {
  ProgressPanel,
  type ProgressPage,
  type ProgressGroup,
  type ProgressItem,
  type ProgressTarget,
} from "./progress";
import { WhiteboardPanel } from "./whiteboard";
import { avatarHueStyle, AvatarGlyph } from "./avatar";
import { OutdatedBadge } from "./local-agent-updates";
import { MemberWorkspaceBadge, memberWorkspaceCwdHint } from "./member-workspace";
import {
  contentWidth,
  LeadMark,
  MemberBusyDot,
  MemberElapsed,
  MemberName,
  MemberNameRow,
} from "./member-badge";
import { MemberHiveToolsBadge } from "./member-hive-tools";
import { MemberContextBadge, effectiveCompactWindow } from "./member-context";
import { memberModel, shortMemberModel, useRuntimeModels } from "./agent-models";
import { MemberSandboxBadge } from "./member-sandbox";
import { GuestAccessBadge } from "./invite-dialog";
import { agentProviderLabel } from "./agent-setup";
import { agentJoinsRoom, type Participant, type WhiteboardEntry } from "@superhive/protocol";
import type {
  Dispatch,
  SetStateAction,
  ReactNode,
  RefObject,
  MouseEvent as ReactMouseEvent,
} from "react";
import type { LocalAgentsState } from "./local-agents";
import type { GuestAccess } from "./access-gate";
import { Button, IconButton } from "./button";
import type { DockedPreview } from "./room-side-state";
import { useLongPress } from "./long-press";
import { Pressable } from "./pressable";
import { useStudioMembers, DeskPortrait, type StudioDesks } from "./agent-room-members";
import "./styles/agent-room-members.css";

/** 右侧栏：成员、进展、定时三个标签页，或停靠在这里的文件预览 */
export function SidePanel({
  studio = false,
  desks,
  openDesk,
  roomWorkspace,
  roomWorkspaceKnown,
  accessNow,
  agentDialogOpen,
  agentSettingsButton,
  agentTaskSummary,
  isAgentBusy,
  appendMention,
  authToken,
  base,
  changeWhiteboardArchive,
  closeDockedPreview,
  closeMobilePanel,
  currentRoomId,
  dockedNewerNotice,
  dockedGoneText,
  dockedPreview,
  guest,
  isLeadAgent,
  isOwner,
  loadWhiteboardHistory,
  local,
  localAgentNames,
  isRemovedMember,
  memberRecoveryActions,
  locateProgress,
  membersCloseRef,
  mobilePanel,
  offline,
  online,
  openAgentDialog,
  openAgentTask,
  latestAgentMessageSeq,
  openAgentLatestMessage,
  openMemberMenu,
  panelWidths,
  previewDocked,
  progressGroups,
  progressPage,
  setProgressPage,
  removeWhiteboardEntry,
  resizePanel,
  collapsePanel,
  setDockedPreview,
  openGuestAgentDialog,
  setInviteDialogOpen,
  readOnly = false,
  setSidePanelTab,
  sidePanelTab,
  viewerId,
  whiteboard,
  whiteboardEpochRef,
  pluginPanel,
  pinnedPlugin,
  todoPanel,
  todoCount = 0,
  openProgressOverview,
}: {
  studio?: boolean;
  desks?: StudioDesks | undefined;
  openDesk?: (id: string) => boolean;
  todoPanel?: ReactNode;
  todoCount?: number;
  /** 「进展」顶上的「所有房间」：打开「进展」看板大面板、从全部房间看起；只能看一个房间时不给 */
  openProgressOverview?: ((trigger: HTMLElement) => void) | undefined;
  accessNow: number;
  /** 当前房间有已批准的插件面板时传入：多出一个「插件」标签页 */
  pluginPanel?: ReactNode;
  pinnedPlugin?: { title: string; panel: ReactNode } | undefined;
  agentDialogOpen: boolean;
  agentSettingsButton: (participant: Participant) => ReactNode;
  /**
   * Agent 手上在当前会话在办的事：有的话点成员行跳过去，而不是 @ 它。attention 是停下在等人处理的那类（「等你回答」等），
   * 会先跳到那里；runningSince 是正在执行的那一轮的开始时间，名字旁显示已经跑了多久
   */
  agentTaskSummary: (name: string) => AgentTaskSummary | undefined;
  /**
   * 没有当前会话调用记录时，是否把房间级 participant.status === "busy" 兜底视为当前会话忙（默认跟随 participant.status === "busy"）。
   * 按当前子会话隔离时，只在主对话且其它子会话无活跃任务时回退，避免其它子会话的忙碌把当前会话成员标蓝点或置顶。
   */
  isAgentBusy?: ((participant: Participant) => boolean) | undefined;
  appendMention: (usernameToMention: string) => void;
  authToken: string | undefined;
  base: string;
  changeWhiteboardArchive: (entries: WhiteboardEntry[], archive: boolean) => Promise<void>;
  closeDockedPreview: () => void;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  currentRoomId: string;
  dockedNewerNotice: ReactNode | undefined;
  /** 停靠的文件已按保留设置删除时显示的一句 */
  dockedGoneText?: string | undefined;
  dockedPreview: DockedPreview | undefined;
  guest: GuestAccess | undefined;
  isLeadAgent: (participant: Participant) => boolean;
  isOwner: boolean;
  /** 当前房间设置的工作区：和成员上报的对比，看工作区变更是否已生效 */
  roomWorkspace: string | undefined;
  /**
   * 看的人知不知道房间工作区（见 member-workspace.tsx）：不知道时 roomWorkspace 的 undefined 不是「房间没设」，
   * 不挂「工作区待生效」「未用工作区」
   */
  roomWorkspaceKnown: boolean;
  loadWhiteboardHistory: () => Promise<void>;
  local: LocalAgentsState;
  localAgentNames: Set<string>;
  isRemovedMember: (participant: Participant) => boolean;
  memberRecoveryActions: (participant: Participant) => ReactNode;
  locateProgress: (target: ProgressTarget) => void;
  membersCloseRef: RefObject<HTMLButtonElement | null>;
  mobilePanel: MobilePanel | undefined;
  offline: Participant[];
  online: Participant[];
  openAgentDialog: (trigger: HTMLButtonElement) => void;
  openAgentTask: (name: string) => void;
  /** 当前会话里已加载的该 Agent 最近一条消息序号（用于悬停提示） */
  latestAgentMessageSeq: (name: string) => number | undefined;
  /** 点击空闲或离线 Agent 时跳到它在本房间最近一条消息 */
  openAgentLatestMessage: (name: string) => void;
  openMemberMenu: (
    event: ReactMouseEvent<HTMLElement>,
    participant: Participant,
    anchor?: HTMLElement,
  ) => void;
  panelWidths: { rooms: number; members: number; preview: number };
  previewDocked: boolean;
  progressGroups: Record<ProgressGroup, ProgressItem[]>;
  progressPage: ProgressPage;
  setProgressPage: (page: ProgressPage) => void;
  removeWhiteboardEntry: (entry: WhiteboardEntry) => void;
  resizePanel: (panel: ResizablePanel, width: number) => void;
  /** 分隔线拖过头松手：收起成员栏（同顶栏「隐藏成员与白板」），宽度放回拖动前的。停靠的预览栏不收 */
  collapsePanel: (panel: CollapsiblePanel, widthBefore: number) => void;
  setDockedPreview: Dispatch<SetStateAction<DockedPreview | undefined>>;
  /** 访客点了「带入我的 Agent」：在别人的桌面端里交给桌面端弹面板，不然弹这一页的对话框（见 App） */
  openGuestAgentDialog: () => void;
  setInviteDialogOpen: Dispatch<SetStateAction<boolean>>;
  /** 只能看（别人的房间，本机界面画）：邀请成员、带入 Agent、接入 Agent 都不出现 */
  readOnly?: boolean;
  setSidePanelTab: Dispatch<SetStateAction<SidePanelTab>>;
  sidePanelTab: SidePanelTab;
  viewerId: string | undefined;
  whiteboard: ReadonlyMap<string, WhiteboardEntry>;
  whiteboardEpochRef: RefObject<number>;
}) {
  // 触屏长按成员行打开右键菜单
  const longPress = useLongPress();
  const [showDetails, setShowDetails] = useState(false);
  /** 触屏没有右键：每行右边一个「⋯」打开同一份成员菜单（鼠标下不显示，见 shell.css） */
  const memberMoreButton = (participant: Participant) => (
    <IconButton
      className="member-more"
      label={t("{0} 的更多操作", { 0: participant.username })}
      tooltip={false}
      aria-haspopup="menu"
      onClick={(event) => openMemberMenu(event, participant, event.currentTarget)}
    >
      <Icon name="more" size={16} />
    </IconButton>
  );
  // 只用本房间正在运行且设置已生效的配置补全模型。另一间房的同名配置不能用。
  const roomAgents =
    local.canManage && !readOnly
      ? local.agents.filter(
          (agent) =>
            agent.status === "running" &&
            !agent.settingsPendingRestart &&
            !agent.profilePendingRestart &&
            !agent.accessPendingRestart &&
            agentJoinsRoom(agent.roomScope, currentRoomId),
        )
      : [];
  const runtimeModels = useRuntimeModels(roomAgents, local.models);
  const progressCount = progressGroups.attention.length;
  const progressHint = progressCount ? t("需要你处理 {0} 件", { 0: progressCount }) : t("进展");
  const reconnectHint = (participant: Participant) =>
    offlineReconnectHint(participant, { isOwner, local, localAgentNames, isRemovedMember });
  const studioMembers = studio && sidePanelTab === "members" && !(previewDocked && dockedPreview);
  const roster = useStudioMembers(studioMembers ? currentRoomId : undefined, online, offline);
  // 只按状态分组，组内沿用成员顺序，不随计时和进度更新重排。
  const rows = roster.online
    .map((participant) => {
      const task =
        participant.type === "agent" ? agentTaskSummary(participant.username) : undefined;
      const busyFallback =
        participant.type === "agent" &&
        !task &&
        (isAgentBusy ? isAgentBusy(participant) : participant.status === "busy");
      const rank = task?.attention ? 0 : task || busyFallback ? 1 : 2;
      return { participant, task, busyFallback, rank };
    })
    .sort((a, b) => a.rank - b.rank);
  const activeCount = rows.filter(({ rank }) => rank < 2).length;
  const hasDetails =
    activeCount > 0 ||
    roster.online.some((participant) => participant.type === "agent" && !participant.access);
  const offlineGroups = [
    {
      label: "离线 · {0}",
      members: roster.offline.filter((participant) => !isRemovedMember(participant)),
    },
    { label: "已移除 · {0}", members: roster.offline.filter(isRemovedMember) },
  ];
  return (
    <aside
      className={`members-panel panel ${mobilePanel === "members" ? "mobile-open" : ""}${studioMembers ? " studio-members" : ""}`}
      aria-label={t("成员列表")}
    >
      {previewDocked && dockedPreview ? (
        <>
          <PanelResizer panel="preview" width={panelWidths.preview} onResize={resizePanel} />
          <FilePreview
            key={dockedPreview.attachment.id}
            attachment={dockedPreview.attachment}
            base={base}
            token={authToken}
            docked
            onClose={closeDockedPreview}
            onUnavailable={dockedPreview.restored ? closeDockedPreview : undefined}
            onUndock={() => setDockedPreview((current) => current && { ...current, popped: true })}
            notice={dockedNewerNotice}
            goneText={dockedGoneText}
          />
        </>
      ) : (
        <>
          <PanelResizer
            panel="members"
            width={panelWidths.members}
            onResize={resizePanel}
            onCollapse={(widthBefore) => collapsePanel("members", widthBefore)}
          />
          <div className="panel-heading side-panel-heading">
            <div
              className="side-tabs"
              role="tablist"
              aria-label={t("侧栏视图")}
              ref={fitSideTabs}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const tabs: SidePanelTab[] = [...sidePanelTabs];
                if (pinnedPlugin) tabs.push("pinned");
                if (pluginPanel) tabs.push("plugins");
                const index = tabs.indexOf(sidePanelTab);
                const next: SidePanelTab =
                  event.key === "Home"
                    ? tabs[0]!
                    : event.key === "End"
                      ? tabs.at(-1)!
                      : tabs[
                          (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length
                        ]!;
                setSidePanelTab(next);
                event.currentTarget.querySelector<HTMLButtonElement>(`#side-tab-${next}`)?.focus();
              }}
            >
              <Tooltip content={t("成员")}>
                <Pressable
                  role="tab"
                  id="side-tab-members"
                  aria-selected={sidePanelTab === "members"}
                  aria-controls="side-panel-members"
                  tabIndex={sidePanelTab === "members" ? 0 : -1}
                  className={sidePanelTab === "members" ? "active" : ""}
                  onClick={() => setSidePanelTab("members")}
                >
                  <Icon name="users" size={15} />
                  <span className="side-tab-label">{t("成员")}</span>
                  <span
                    className="side-tab-count"
                    aria-label={t("{0} 位在线", { 0: online.length })}
                  >
                    {online.length}
                  </span>
                </Pressable>
              </Tooltip>
              <Tooltip content={progressHint}>
                <Pressable
                  role="tab"
                  id="side-tab-whiteboard"
                  aria-selected={sidePanelTab === "whiteboard"}
                  aria-controls="side-panel-whiteboard"
                  tabIndex={sidePanelTab === "whiteboard" ? 0 : -1}
                  className={sidePanelTab === "whiteboard" ? "active" : ""}
                  onClick={() => setSidePanelTab("whiteboard")}
                >
                  <Icon name="board" size={15} />
                  <span className="side-tab-label">{t("进展")}</span>
                  {progressCount > 0 && (
                    <span className="side-tab-count warning" aria-label={progressHint}>
                      {progressCount}
                    </span>
                  )}
                </Pressable>
              </Tooltip>
              {pinnedPlugin && (
                <Tooltip content={pinnedPlugin.title}>
                  <Pressable
                    role="tab"
                    id="side-tab-pinned"
                    aria-selected={sidePanelTab === "pinned"}
                    aria-controls="side-panel-pinned"
                    tabIndex={sidePanelTab === "pinned" ? 0 : -1}
                    className={sidePanelTab === "pinned" ? "active" : ""}
                    onClick={() => setSidePanelTab("pinned")}
                  >
                    <Icon name="star" size={15} />
                    <span className="side-tab-label">{pinnedPlugin.title}</span>
                  </Pressable>
                </Tooltip>
              )}
              {pluginPanel && (
                <Tooltip content={t("插件")}>
                  <Pressable
                    role="tab"
                    id="side-tab-plugins"
                    aria-selected={sidePanelTab === "plugins"}
                    aria-controls="side-panel-plugins"
                    tabIndex={sidePanelTab === "plugins" ? 0 : -1}
                    className={sidePanelTab === "plugins" ? "active" : ""}
                    onClick={() => setSidePanelTab("plugins")}
                  >
                    <Icon name="plug" size={15} />
                    <span className="side-tab-label">{t("插件")}</span>
                  </Pressable>
                </Tooltip>
              )}
            </div>
            <IconButton
              ref={membersCloseRef}
              className="panel-close"
              label={t("关闭成员列表")}
              onClick={() => closeMobilePanel()}
            >
              <Icon name="close" />
            </IconButton>
          </div>
          {sidePanelTab === "pinned" && pinnedPlugin ? (
            <div
              className="plugin-side-scroll"
              role="tabpanel"
              id="side-panel-pinned"
              aria-labelledby="side-tab-pinned"
            >
              {pinnedPlugin.panel}
            </div>
          ) : sidePanelTab === "plugins" && pluginPanel ? (
            <div
              className="plugin-side-scroll"
              role="tabpanel"
              id="side-panel-plugins"
              aria-labelledby="side-tab-plugins"
            >
              {pluginPanel}
            </div>
          ) : sidePanelTab === "whiteboard" ? (
            <div
              className="progress-panel"
              role="tabpanel"
              id="side-panel-whiteboard"
              aria-labelledby="side-tab-whiteboard"
            >
              <ProgressPanel
                key={currentRoomId}
                groups={progressGroups}
                page={progressPage}
                onPageChange={setProgressPage}
                todoCount={todoCount}
                onLocate={locateProgress}
                {...(openProgressOverview ? { onOpenOverview: openProgressOverview } : {})}
                todos={todoPanel}
                board={
                  <WhiteboardPanel
                    entries={whiteboard}
                    canManage={isOwner && !readOnly}
                    onRemove={removeWhiteboardEntry}
                    onArchive={changeWhiteboardArchive}
                    loadHistory={loadWhiteboardHistory}
                    historyEpoch={whiteboardEpochRef.current}
                  />
                }
              />
            </div>
          ) : (
            <>
              {roster.search}
              {rows.length > 0 && (
                <div className="member-summary">
                  <h3 className="member-section">
                    {activeCount ? t("当前任务") : t("在线成员")}
                    {activeCount > 0 && <span>{activeCount}</span>}
                  </h3>
                  {hasDetails && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="member-details-toggle"
                      aria-controls="side-panel-members"
                      aria-expanded={showDetails}
                      onClick={() => setShowDetails((value) => !value)}
                    >
                      {showDetails ? t("收起详情") : t("显示详情")}
                    </Button>
                  )}
                </div>
              )}
              <div
                className="member-list"
                ref={roster.list}
                data-details={showDetails || undefined}
                role="tabpanel"
                id="side-panel-members"
                aria-labelledby="side-tab-members"
              >
                {roster.empty}
                {rows.map(({ participant, task, busyFallback, rank }, index) => {
                  const active = rank < 2;
                  const model =
                    participant.type === "agent" && !participant.access
                      ? memberModel(participant, roomAgents, runtimeModels)
                      : undefined;
                  const context = participant.type === "agent" && participant.context;
                  const limit = context && effectiveCompactWindow(context);
                  const nearLimit =
                    context && limit && context.contextTokens >= limit * 0.8
                      ? Math.round((100 * context.contextTokens) / limit)
                      : undefined;
                  const isAgent = participant.type === "agent";
                  const latestSeq =
                    isAgent && !task ? latestAgentMessageSeq(participant.username) : undefined;
                  const deskRow =
                    studioMembers && isAgent ? desks?.rows.get(participant.id) : undefined;
                  const activate = () => {
                    if (deskRow !== undefined && openDesk?.(participant.id)) {
                      closeMobilePanel(false);
                      return;
                    }
                    // 人类成员点按仍会 @ 并聚焦输入框；Agent 点按跳到在办任务或最近一条消息，抽屉关闭后焦点还给触发按钮。
                    closeMobilePanel(isAgent && mobilePanel === "members");
                    if (task) openAgentTask(participant.username);
                    else if (isAgent) openAgentLatestMessage(participant.username);
                    else appendMention(participant.username);
                  };
                  return (
                    <Fragment key={participant.id}>
                      {activeCount > 0 && index === activeCount && (
                        <h3 className="member-section">
                          {t("其他在线成员")} <span>{rows.length - activeCount}</span>
                        </h3>
                      )}
                      <div
                        className="member-row"
                        id={`side-member-${participant.id}`}
                        {...longPress}
                        onContextMenu={(event) => openMemberMenu(event, participant)}
                      >
                        {/* 用 div 承载点击：行里还要嵌入设置和 @ 快捷按钮，button 不能嵌套 button。
                          Agent 悬停提示点击会跳到当前任务或最近一条消息，读屏聚焦时作为描述念出 */}
                        <Tooltip
                          content={
                            deskRow !== undefined
                              ? t("查看 {0} 的输出", { 0: participant.username })
                              : task
                                ? memberTaskHint(task)
                                : isAgent
                                  ? memberLatestMessageHint(latestSeq)
                                  : undefined
                          }
                        >
                          <div
                            role="button"
                            tabIndex={0}
                            className={`member${task ? " has-task" : ""}`}
                            onClick={activate}
                            onKeyDown={(event) => {
                              if (event.target !== event.currentTarget) return;
                              if (event.key !== "Enter" && event.key !== " ") return;
                              event.preventDefault();
                              activate();
                            }}
                          >
                            <span
                              className={`avatar ${participant.type}`}
                              style={
                                participant.type === "human"
                                  ? avatarHueStyle(participant.username)
                                  : undefined
                              }
                              aria-hidden="true"
                            >
                              {deskRow !== undefined && desks?.atlas && (
                                <DeskPortrait atlas={desks.atlas} row={deskRow} />
                              )}
                              <AvatarGlyph
                                type={participant.type}
                                name={participant.username}
                                provider={participant.provider}
                                avatar={participant.avatar}
                              />
                            </span>
                            <span className="member-copy">
                              <MemberNameRow>
                                <MemberName
                                  name={participant.username}
                                  hint={memberWorkspaceCwdHint(participant)}
                                />
                                {isLeadAgent(participant) && <LeadMark />}
                                {(busyFallback || task?.runningSince) && <MemberBusyDot />}
                                {task?.runningSince && <MemberElapsed since={task.runningSince} />}
                                <span className="member-badges">
                                  <OutdatedBadge participant={participant} />
                                  <MemberWorkspaceBadge
                                    participant={participant}
                                    roomWorkspace={roomWorkspace}
                                    roomWorkspaceKnown={roomWorkspaceKnown}
                                  />
                                  <MemberHiveToolsBadge participant={participant} />
                                  <MemberSandboxBadge participant={participant} />
                                </span>
                                {!showDetails && (
                                  <MemberBrief
                                    task={task}
                                    active={active}
                                    nearLimit={nearLimit}
                                    model={model}
                                    self={
                                      participant.type === "human" && participant.id === viewerId
                                    }
                                  />
                                )}
                              </MemberNameRow>
                              <span className="member-shortcuts">
                                {isAgent && agentSettingsButton(participant)}
                                {isAgent && !readOnly && (
                                  <span className="guest-actions member-mention-action">
                                    <Tooltip
                                      content={t("在输入框里 @{0}", { 0: participant.username })}
                                    >
                                      <Pressable
                                        className="guest-actions-trigger member-mention-trigger"
                                        aria-label={t("在输入框里 @{0}", {
                                          0: participant.username,
                                        })}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          closeMobilePanel(false);
                                          appendMention(participant.username);
                                        }}
                                        onKeyDown={stopActivationKeys}
                                      >
                                        @
                                      </Pressable>
                                    </Tooltip>
                                  </span>
                                )}
                              </span>
                              {showDetails && active && <MemberWork task={task} />}
                              <small className={participant.access ? undefined : "member-info"}>
                                {participant.access ? (
                                  <>
                                    {participant.type === "agent"
                                      ? `${agentProviderLabel(participant.provider)} · `
                                      : ""}
                                    <GuestAccessBadge participant={participant} now={accessNow} />
                                  </>
                                ) : participant.type === "agent" ? (
                                  <>
                                    {/* 运行时看头像就知道，不再写一遍；依次是本机 / 主机、在用的模型、上下文和缓存、自己写的角色说明 */}
                                    <span className="sr-only">
                                      {`${agentProviderLabel(participant.provider)} · `}
                                    </span>
                                    {joinDots([
                                      localAgentNames.has(
                                        participant.username.toLocaleLowerCase(),
                                      ) ? (
                                        <Tooltip
                                          key="local"
                                          content={
                                            local.mode === "device"
                                              ? t("由 {0} 上的 Hive Server 启动", {
                                                  0: local.hostLabel ?? t("Server 所在电脑"),
                                                })
                                              : t("由本机 Hive Server 启动")
                                          }
                                        >
                                          <span>
                                            {local.mode === "device" ? t("主机") : t("本机")}
                                          </span>
                                        </Tooltip>
                                      ) : undefined,
                                      model && (
                                        <Tooltip
                                          key="model"
                                          content={model.id}
                                          overflowOnly={model.name === model.id}
                                        >
                                          <span>{model.name}</span>
                                        </Tooltip>
                                      ),
                                      participant.context ? (
                                        <MemberContextBadge
                                          key="context"
                                          participant={participant}
                                        />
                                      ) : undefined,
                                      memberPersonaLabel(participant),
                                    ])}
                                  </>
                                ) : (
                                  "Human"
                                )}
                              </small>
                            </span>
                          </div>
                        </Tooltip>
                        {memberMoreButton(participant)}
                      </div>
                    </Fragment>
                  );
                })}
                {offlineGroups.map(
                  (group) =>
                    group.members.length > 0 && (
                      <Fragment key={group.label}>
                        <p className="offline-label">
                          {t(group.label, { 0: group.members.length })}
                        </p>
                        {group.members.map((participant) => {
                          const isAgent = participant.type === "agent";
                          const latestSeq = isAgent
                            ? latestAgentMessageSeq(participant.username)
                            : undefined;
                          const activateOffline = () => {
                            closeMobilePanel(mobilePanel === "members");
                            openAgentLatestMessage(participant.username);
                          };
                          return (
                            <div
                              key={participant.id}
                              className="member-row"
                              id={`side-member-${participant.id}`}
                              {...longPress}
                              onContextMenu={(event) => openMemberMenu(event, participant)}
                            >
                              {/* 房主自己用 hive join 接进来的 Agent 离线了：悬停说清怎么连回来（Server 替不了它在那台电脑上起进程）；
                                其余离线 Agent 悬停提示点击可跳到最近一条消息 */}
                              <Tooltip
                                content={
                                  reconnectHint(participant) ??
                                  (isAgent ? memberLatestMessageHint(latestSeq) : undefined)
                                }
                              >
                                <div
                                  className="member muted"
                                  role={isAgent ? "button" : undefined}
                                  tabIndex={isAgent ? 0 : undefined}
                                  onClick={isAgent ? activateOffline : undefined}
                                  onKeyDown={
                                    isAgent
                                      ? (event) => {
                                          if (event.target !== event.currentTarget) return;
                                          if (event.key !== "Enter" && event.key !== " ") return;
                                          event.preventDefault();
                                          activateOffline();
                                        }
                                      : undefined
                                  }
                                >
                                  <span
                                    className={`avatar ${participant.type}`}
                                    style={
                                      participant.type === "human"
                                        ? avatarHueStyle(participant.username)
                                        : undefined
                                    }
                                    aria-hidden="true"
                                  >
                                    <AvatarGlyph
                                      type={participant.type}
                                      name={participant.username}
                                      provider={participant.provider}
                                      avatar={participant.avatar}
                                    />
                                  </span>
                                  <span className="member-copy">
                                    <strong className="member-name-row">
                                      <MemberName name={participant.username} />
                                      {isLeadAgent(participant) && <LeadMark />}
                                    </strong>
                                    {isAgent && (
                                      <span className="member-shortcuts">
                                        {agentSettingsButton(participant)}
                                      </span>
                                    )}
                                    <small>
                                      {participant.access ? (
                                        <>
                                          {isAgent
                                            ? `${agentProviderLabel(participant.provider)} · `
                                            : ""}
                                          <GuestAccessBadge
                                            participant={participant}
                                            now={accessNow}
                                          />
                                        </>
                                      ) : isAgent ? (
                                        isRemovedMember(participant) ? (
                                          t("{0} · 已移除", {
                                            0: agentProviderLabel(participant.provider),
                                          })
                                        ) : (
                                          // 离线了也照样写身份：@ 它会排队，等它回来接着做
                                          joinDots([
                                            t("{0} · 离线", {
                                              0: agentProviderLabel(participant.provider),
                                            }),
                                            memberPersonaLabel(participant),
                                          ])
                                        )
                                      ) : (
                                        t("Human · 离线")
                                      )}
                                    </small>
                                  </span>
                                  {/* 能启动 / 重新接入的平时只显示离线的圈，悬停或键盘移到这一行时换成按钮 */}
                                  {memberRecoveryActions(participant)}
                                  <span
                                    className="status-dot offline"
                                    aria-label={
                                      isRemovedMember(participant) ? t("已移除") : t("离线")
                                    }
                                  />
                                </div>
                              </Tooltip>
                              {memberMoreButton(participant)}
                            </div>
                          );
                        })}
                      </Fragment>
                    ),
                )}
              </div>
              {/* 成员栏底部只留一行：邀请成员、接入 Agent 并排，说明放到悬停提示里 */}
              {!readOnly && (
                <div className="member-invite" role="group" aria-label={t("添加成员")}>
                  {/* 访客也有「邀请成员」：房主邀请他时打开了「允许对方再邀请别人」（按这个房间算） */}
                  {(isOwner || guest?.allowInvite) && (
                    <Tooltip
                      content={
                        isOwner
                          ? t("生成限时链接，到期后自动失效")
                          : t("邀请别人进这个房间，期限和权限不超过你自己的")
                      }
                    >
                      <Pressable
                        className="member-invite-action"
                        aria-haspopup="dialog"
                        onClick={(event) => {
                          // Safari 点按钮时不一定聚焦，保证邀请弹窗记下的是这个入口。
                          event.currentTarget.focus({ preventScroll: true });
                          setInviteDialogOpen(true);
                        }}
                      >
                        <Icon name="user-plus" size={16} />
                        <span>
                          <strong>{t("邀请成员")}</strong>
                        </span>
                      </Pressable>
                    </Tooltip>
                  )}
                  {!isOwner && guest && (
                    <Tooltip content={t("只能进本房间，和你同时到期")}>
                      <Pressable
                        className="member-invite-action"
                        data-entry="bring-agent"
                        aria-haspopup="dialog"
                        onClick={(event) => {
                          event.currentTarget.focus({ preventScroll: true });
                          openGuestAgentDialog();
                        }}
                      >
                        <Icon name="plug" size={16} />
                        <span>
                          <strong>{t("带入我的 Agent")}</strong>
                        </span>
                      </Pressable>
                    </Tooltip>
                  )}
                  {isOwner && (
                    <Tooltip content={t("选择运行时并复制接入命令")}>
                      <Pressable
                        className="member-invite-action sidebar-agent-entry"
                        aria-label={t("接入 Agent")}
                        aria-haspopup="dialog"
                        aria-expanded={agentDialogOpen}
                        onClick={(event) => openAgentDialog(event.currentTarget)}
                      >
                        <Icon name="plug" size={16} />
                        <span>
                          <strong>{t("接入 Agent")}</strong>
                        </span>
                      </Pressable>
                    </Tooltip>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </aside>
  );
}

/** 名字下面那一行：有内容的几项用「 · 」连起来 */
function joinDots(items: Array<ReactNode | undefined>): ReactNode {
  const present = items.filter((item) => item !== undefined && item !== "");
  return present.map((item, index) => (
    <Fragment key={index}>
      {index > 0 && " · "}
      {item}
    </Fragment>
  ));
}

/** 访客看到的待答状态可能带姓名。先排完整状态，若放不下或被截断的摘要不足 80px，改用短标签。 */
function MemberWork({ task }: { task: AgentTaskSummary | undefined }) {
  const { attention, shortAttention, status, preview } = task ?? {};
  const labelText = attention ?? status ?? t("正在处理");
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    const label = row?.firstElementChild;
    if (!row || !label || !shortAttention) return;
    const fit = () => {
      label.removeAttribute("data-compact");
      const text = label.nextElementSibling;
      // 和成员名一样保留小数像素，避免短摘要差不到 1px 时误判为能放下。
      if (
        contentWidth(label) > label.getBoundingClientRect().width + 0.01 ||
        (text && Math.min(80, contentWidth(text)) > text.getBoundingClientRect().width + 0.01)
      ) {
        label.setAttribute("data-compact", "");
      }
    };
    fit();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fit);
    resize?.observe(row);
    return () => {
      resize?.disconnect();
      label.removeAttribute("data-compact");
    };
  }, [attention, shortAttention, preview]);

  return (
    <small ref={ref} className={attention ? "member-work waiting" : "member-work"}>
      <span data-short={shortAttention}>{labelText}</span>
      {preview && <span>{preview}</span>}
    </small>
  );
}

/** 默认一行只显示最需要看的信息。展开详情仍能同时看到任务、计时和完整模型。 */
function MemberBrief({
  task,
  active,
  nearLimit,
  model,
  self,
}: {
  task: AgentTaskSummary | undefined;
  active: boolean;
  nearLimit: number | undefined;
  model: ReturnType<typeof memberModel>;
  self: boolean;
}) {
  if (task?.attention)
    return (
      <span className="member-brief warning" data-short={task.shortAttention}>
        {task.attention}
      </span>
    );
  if (nearLimit !== undefined)
    return (
      <span className="member-brief warning member-limit" data-short={`${nearLimit}%`}>
        {t("上下文 {0}%", { 0: nearLimit })}
      </span>
    );
  if (active) {
    const status = task?.status ?? t("处理中");
    return task?.runningSince ? (
      <span className="member-brief optional">
        <span>{status}</span>
      </span>
    ) : (
      <span className="member-brief">{status}</span>
    );
  }
  if (self) return <span className="member-brief">{t("你")}</span>;
  if (!model) return null;
  return (
    <span className="member-brief optional member-model">
      <span>{shortMemberModel(model)}</span>
    </span>
  );
}

/**
 * 房主自己用 hive join 接进来、现在离线的 Agent：Server 替不了它在那台电脑上起进程，悬停时说清怎么连回来。
 * 本机 Agent 有「启动」，访客带进来的房主管不了，已移除的走「重新接入」，都不提示；还不知道有哪些本机 Agent 时也不提示
 */
export function offlineReconnectHint(
  participant: Participant,
  context: {
    isOwner: boolean;
    local: Pick<LocalAgentsState, "enabled" | "agentsLoaded">;
    localAgentNames: ReadonlySet<string>;
    isRemovedMember: (participant: Participant) => boolean;
  },
): string | undefined {
  if (!context.isOwner || participant.type !== "agent" || participant.access) return undefined;
  if (context.isRemovedMember(participant)) return undefined;
  const { local } = context;
  const joined =
    local.enabled === false ||
    (local.enabled === true &&
      local.agentsLoaded &&
      !context.localAgentNames.has(participant.username.toLocaleLowerCase()));
  return joined
    ? // 命令单独一行：和说明挤在一起时会在名字的连字符处折行
      `${t("到它那台电脑上，在 SuperHive 客户端的 设置 →「这台电脑」→「带到别处的 Agent」里点「重新上线」；只用命令行的，运行这条命令：")}\nnpx superhive agents start ${participant.username}`
    : undefined;
}

export { customPersona };

/**
 * 副标题里的身份（擅长什么、负责什么）：放不下会被省略号截掉，悬停看全文；在 Hive 里设过的再写一句是谁设的
 */
function memberPersonaLabel(participant: Participant): ReactNode {
  const persona = customPersona(participant.persona);
  if (!persona) return undefined;
  const edited = participant.personaEdited;
  return (
    <Tooltip
      key="persona"
      content={edited ? `${persona}\n${t("{0} 设置的身份", { 0: edited.by })}` : persona}
    >
      <span>{persona}</span>
    </Tooltip>
  );
}

/** 成员列表里这个 Agent 在当前房间当前会话手上的事（别的房间或别的子会话的不算） */
export type AgentTaskSummary = {
  count: number;
  seq: number | undefined;
  status?: string;
  preview?: string | undefined;
  /** 停下在等人处理：「等你回答」「等你放行」「等你决定」，点了先跳过去 */
  attention?: string | undefined;
  /** 窄栏可用的待办短标签，完整状态保留在任务提示和读屏文本里。 */
  shortAttention?: string | undefined;
  /** 正在执行的那一轮从什么时候开始 */
  runningSince?: string | undefined;
};

function memberTaskHint({ count, seq, attention }: AgentTaskSummary) {
  const where = seq !== undefined ? `#${seq}` : "";
  const doing = attention
    ? where
      ? `${attention} ${where}`
      : attention
    : where
      ? t("正在处理 {0}", { 0: where })
      : t("正在处理任务");
  return count > 1
    ? t("{0} 等 {1} 条 · 点击跳过去", { 0: doing, 1: count })
    : t("{0} · 点击跳过去", { 0: doing });
}

export function memberLatestMessageHint(seq: number | undefined) {
  return seq !== undefined
    ? t("最近消息 #{0} · 点击跳过去", { 0: seq })
    : t("点击跳到最近一条消息");
}

import { RoomAgentPicker } from "./agent-room-scope";
import { AUTO_LEAD, isAutoLead, leadChoiceOf } from "./lead-agent";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Input } from "./input";
import { Select } from "./select";
import { AvatarGlyph } from "./avatar";
import { type LocalAgentsState } from "./local-agents";
import { FolderField } from "./folder-field";
import { useRef, type RefObject, type Dispatch, type SetStateAction } from "react";
import type { RoomSummary } from "@superhive/protocol";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { RoomImGroups } from "./im-groups-panel";
import { RoomWorktreeCleanup } from "./worktree-auto-cleanup";
import { RoomStorageSection } from "./room-storage";
import { confirmAction } from "./confirm-dialog";
import { RoomDeleteConfirmation } from "./room-delete-confirmation";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";

/** 新建房间 / 房间设置弹窗 */
export function RoomDialog({
  agentAvatarByName,
  archiveConfirmOpen,
  authToken,
  serverBase,
  clearConfirmOpen,
  clearRoom,
  clearWhiteboard,
  closeRoomDialog,
  currentRoomId,
  deleteConfirmOpen,
  deleteRoom,
  isOwner,
  leadCandidates,
  participants,
  agentChanges = {},
  setAgentChanges,
  local,
  openImConnection,
  roomDialog,
  roomDialogBusy,
  roomChanged,
  onRoomChanged,
  roomDialogCloseRef,
  roomDialogError,
  roomDialogId,
  roomDialogLead,
  roomDialogName,
  roomDialogRef,
  roomDialogWorkspace,
  setArchiveConfirmOpen,
  setClearConfirmOpen,
  setClearWhiteboard,
  setDeleteConfirmOpen,
  setRoomArchived,
  setRoomDialogId,
  setRoomDialogLead,
  setRoomDialogName,
  setRoomDialogWorkspace,
  submitCreateRoom,
  submitRenameRoom,
  username,
}: {
  agentAvatarByName: Map<string, string | undefined>;
  archiveConfirmOpen: boolean;
  authToken: string;
  serverBase: string;
  clearConfirmOpen: boolean;
  clearRoom: (room: RoomSummary) => Promise<void>;
  clearWhiteboard: boolean;
  closeRoomDialog: () => void;
  currentRoomId: string;
  /** 「删除房间」确认是否展开 */
  deleteConfirmOpen: boolean;
  /** 彻底删除房间（不用先归档）；confirmName 是人输入的房间名 */
  deleteRoom: (room: RoomSummary, confirmName: string) => Promise<void>;
  isOwner: boolean;
  leadCandidates: (room: RoomSummary) => string[];
  participants?: import("@superhive/protocol").Participant[];
  agentChanges?: Record<string, boolean>;
  setAgentChanges?: Dispatch<SetStateAction<Record<string, boolean>>>;
  local: LocalAgentsState;
  /** 打开 IM 连接弹窗并定位到这个连接（飞书群区块的「更新授权」）；会先关掉房间设置 */
  openImConnection?: (connectionId: string) => void;
  roomDialog: { mode: "create" } | { mode: "manage"; room: RoomSummary };
  roomDialogBusy: boolean;
  roomChanged?: boolean;
  onRoomChanged?: () => void;
  roomDialogCloseRef: RefObject<HTMLButtonElement | null>;
  roomDialogError: string | undefined;
  roomDialogId: string;
  roomDialogLead: string;
  roomDialogName: string;
  roomDialogRef: RefObject<HTMLDivElement | null>;
  roomDialogWorkspace: string;
  setArchiveConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setClearConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setClearWhiteboard: Dispatch<SetStateAction<boolean>>;
  setDeleteConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setRoomArchived: (room: RoomSummary, archived: boolean) => Promise<void>;
  setRoomDialogId: Dispatch<SetStateAction<string>>;
  setRoomDialogLead: Dispatch<SetStateAction<string>>;
  setRoomDialogName: Dispatch<SetStateAction<string>>;
  setRoomDialogWorkspace: Dispatch<SetStateAction<string>>;
  submitCreateRoom: () => Promise<void>;
  submitRenameRoom: (room: RoomSummary) => Promise<void>;
  /** 自己在房间里的名字：手动删除旧消息时写进房间提示 */
  username?: string;
}) {
  // 删除确认收起后焦点回到「删除房间」
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const closeDeleteConfirm = () => {
    setDeleteConfirmOpen(false);
    window.requestAnimationFrame(() => deleteTriggerRef.current?.focus());
  };

  /** 去 IM 弹窗前：房间设置里改了还没保存的，先问一声，免得悄悄丢掉 */
  async function leaveForIm(connectionId: string) {
    if (!openImConnection || roomDialog.mode !== "manage") return;
    const room = roomDialog.room;
    const dirty =
      roomDialogName.trim() !== room.name ||
      roomDialogWorkspace.trim() !== (room.workspace ?? "") ||
      Object.keys(agentChanges).length > 0 ||
      roomDialogLead !== leadChoiceOf(room);
    if (
      dirty &&
      !(await confirmAction({
        title: t("放弃没保存的修改？"),
        message: t("要去「IM 连接」更新授权，房间设置会关掉，刚才改的还没保存。"),
        confirmLabel: t("放弃并前往"),
      }))
    ) {
      return;
    }
    openImConnection(connectionId);
  }

  return (
    <div className="room-dialog-layer">
      <Pressable
        className="room-dialog-scrim"
        aria-label={t("关闭房间弹窗")}
        onClick={closeRoomDialog}
      />
      <div
        ref={roomDialogRef}
        className="room-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="room-dialog-title"
      >
        <header className="room-dialog-header">
          <div>
            <h2 id="room-dialog-title">
              {roomDialog.mode === "create"
                ? t("新建房间")
                : t("房间设置 · # {0}", { 0: roomDialog.room.id })}
            </h2>
            {roomChanged && (
              <p className="room-dialog-error" role="alert">
                {t("原房间已删除或重建，请重新打开当前房间的设置。")}
              </p>
            )}
          </div>
          <IconButton
            ref={roomDialogCloseRef}
            className="dialog-close"
            label={t("关闭")}
            onClick={closeRoomDialog}
          >
            <Icon name="close" />
          </IconButton>
        </header>
        <form
          inert={roomChanged}
          className="room-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (roomChanged || roomDialogBusy) return;
            if (roomDialog.mode === "create") void submitCreateRoom();
            else void submitRenameRoom(roomDialog.room);
          }}
        >
          {roomDialog.mode === "create" && (
            <label className="room-field">
              <span>{t("房间 ID")}</span>
              <Input
                value={roomDialogId}
                onChange={(event) => setRoomDialogId(event.target.value)}
                maxLength={64}
                placeholder={t("例如 frontend")}
                spellCheck={false}
                autoComplete="off"
              />
              <small>{t("仅字母、数字、下划线与连字符；创建后不可修改，Agent 用它加入。")}</small>
            </label>
          )}
          <label className="room-field">
            <span>
              {t("显示名称{0}", { 0: roomDialog.mode === "create" ? t("（可选）") : "" })}
            </span>
            <Input
              value={roomDialogName}
              onChange={(event) => setRoomDialogName(event.target.value)}
              maxLength={64}
              placeholder={roomDialog.mode === "create" ? t("默认与房间 ID 相同") : ""}
            />
            <small>{t("仅影响界面展示，可随时修改。")}</small>
          </label>
          {isOwner && (
            <div className="room-field">
              <span>{t("工作区（可选）")}</span>
              <FolderField
                label={t("工作区")}
                value={roomDialogWorkspace}
                onChange={setRoomDialogWorkspace}
                load={local.enabled ? local.directories : undefined}
                native={local.mode !== "device"}
                optional
                emptyText={t("没设置：每个 Agent 用自己的文件夹")}
                placeholder={t("例如 ~/Coding/my-project")}
              />
              <small>
                {local.mode === "device"
                  ? t(
                      "Server 所在电脑（{0}）上的文件夹。这个房间里的 Agent 在这里读写文件、运行命令。",
                      { 0: local.hostLabel ?? "" },
                    )
                  : t("这个房间里的 Agent 在这个文件夹里读写文件、运行命令。")}
              </small>
              <small className="room-field-note">
                {t(
                  "改了以后，Agent 做完手上的任务再换过去，并开始新会话。用命令行接入的 Agent 只在它启动的文件夹及其上一级里跟着换。",
                )}
              </small>
            </div>
          )}
          {isOwner && local.enabled && roomDialog.mode === "manage" && (
            <RoomWorktreeCleanup
              key={JSON.stringify([roomDialog.room.id, roomDialog.room.createdAt])}
              api={local}
              roomId={roomDialog.room.id}
              roomCreatedAt={roomDialog.room.createdAt}
              onRoomChanged={onRoomChanged}
              busy={roomDialogBusy}
            />
          )}
          {isOwner && local.ownerAccess && setAgentChanges && (
            <RoomAgentPicker
              agents={local.agents ?? []}
              participants={participants ?? []}
              roomId={roomDialog.mode === "manage" ? roomDialog.room.id : undefined}
              changes={agentChanges}
              setChanges={setAgentChanges}
              disabled={roomDialogBusy}
            />
          )}
          {isOwner && roomDialog.mode === "manage" && (
            <div className="room-field" role="group" aria-labelledby="room-dialog-lead-label">
              {/* 下拉不套在 <label> 里：点标签文字不该直接打开下拉 */}
              <span id="room-dialog-lead-label">{t("主 Agent（可选）")}</span>
              <Select
                aria-labelledby="room-dialog-lead-label"
                value={roomDialogLead}
                onChange={setRoomDialogLead}
                options={[
                  {
                    value: AUTO_LEAD,
                    label: isAutoLead(roomDialog.room)
                      ? t("自动（现在是 {0}）", { 0: roomDialog.room.leadAgent ?? "" })
                      : t("自动"),
                  },
                  { value: "", label: t("不设置") },
                  ...(roomDialogLead &&
                  roomDialogLead !== AUTO_LEAD &&
                  !leadCandidates(roomDialog.room).includes(roomDialogLead)
                    ? [{ value: roomDialogLead, label: roomDialogLead }]
                    : []),
                  ...leadCandidates(roomDialog.room).map((name) => ({
                    value: name,
                    label: name,
                    icon: (
                      <span className="avatar agent select-avatar" aria-hidden="true">
                        <AvatarGlyph
                          type="agent"
                          name={name}
                          avatar={agentAvatarByName.get(name.toLocaleLowerCase())}
                        />
                      </span>
                    ),
                  })),
                ]}
              />
              {roomDialogLead &&
                roomDialogLead !== AUTO_LEAD &&
                roomDialog.room.id === currentRoomId &&
                !leadCandidates(roomDialog.room).includes(roomDialogLead) && (
                  <small className="room-field-warning" role="alert">
                    {t("主 Agent {0} 已不在这个房间，不带 @ 的消息现在没人接，请重新选择。", {
                      0: roomDialogLead,
                    })}
                  </small>
                )}
              <small>
                {roomDialog.room.id === currentRoomId
                  ? t(
                      "人发的、没有 @ 任何人的消息交给它接话，由它决定自己做还是用 hive_invoke 分派给其他 Agent；带 @ 的消息照常只发给被 @ 的成员。",
                    )
                  : t("进入这个房间后才能从它的 Agent 里选择。")}
              </small>
              <small>
                {roomDialogLead === AUTO_LEAD
                  ? t(
                      "自动：第一个加入的 Agent 当主 Agent（同时进来的优先本机的）；它被删除或移出房间时换成下一个在线的，只是离线不换。",
                    )
                  : t("手动设的不会被自动换掉；选「不设置」后也不再自动设。")}
              </small>
            </div>
          )}
          {isOwner && roomDialog.mode === "manage" && !roomDialog.room.archivedAt && (
            <RoomImGroups
              base={serverBase}
              token={authToken}
              roomId={roomDialog.room.id}
              {...(openImConnection ? { onUpgrade: (id: string) => void leaveForIm(id) } : {})}
            />
          )}
          {isOwner && roomDialog.mode === "manage" && local.ownerAccess && (
            <RoomStorageSection
              key={JSON.stringify(["storage", roomDialog.room.id, roomDialog.room.createdAt])}
              local={local}
              roomId={roomDialog.room.id}
              roomCreatedAt={roomDialog.room.createdAt}
              onRoomChanged={onRoomChanged}
              username={username ?? ""}
            />
          )}
          {roomDialogError && (
            <p className="room-dialog-error" role="alert">
              {roomDialogError}
            </p>
          )}
          {roomDialog.mode === "manage" && archiveConfirmOpen && !roomDialog.room.archivedAt && (
            <div className="room-archive-confirmation" role="alert">
              <div>
                <strong>{t("确认归档该房间？")}</strong>
                <p>{t("归档后成员无法再加入，历史消息保留；随时可以恢复，也可以再彻底删除。")}</p>
              </div>
              <div className="dialog-actions">
                <Button size="sm" onClick={() => setArchiveConfirmOpen(false)}>
                  {t("取消")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={roomDialogBusy}
                  onClick={() => void setRoomArchived(roomDialog.room, true)}
                >
                  {t("确认归档")}
                </Button>
              </div>
            </div>
          )}
          {roomDialog.mode === "manage" && clearConfirmOpen && (
            <div className="room-archive-confirmation" role="alert">
              <div>
                <strong>{t("确认清空 # {0}？", { 0: roomDialog.room.name })}</strong>
                <p>
                  {t(
                    "将删除这个房间的全部消息和 Agent 调用记录，无法恢复；房间里的 Agent 会从新会话开始。",
                  )}
                </p>
                <label>
                  <Checkbox
                    checked={clearWhiteboard}
                    disabled={roomDialogBusy}
                    onChange={(event) => setClearWhiteboard(event.target.checked)}
                  />
                  {t("同时归档当前白板（历史可恢复）")}
                </label>
                <p>
                  {clearWhiteboard
                    ? t(
                        "进行中和阻塞的事项也会一起归档；仍占用工作区的事项会阻止清空，请先清理对应 worktree。",
                      )
                    : t("仅清空聊天与调用记录，保留白板，不解除工作区占用。")}
                </p>
              </div>
              <div className="dialog-actions">
                <Button size="sm" onClick={() => setClearConfirmOpen(false)}>
                  {t("取消")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={roomDialogBusy}
                  onClick={() => void clearRoom(roomDialog.room)}
                >
                  {t("确认清空")}
                </Button>
              </div>
            </div>
          )}
          {roomDialog.mode === "manage" &&
            deleteConfirmOpen &&
            roomDialog.room.id !== "general" &&
            local.enabled && (
              <RoomDeleteConfirmation
                room={roomDialog.room}
                busy={roomDialogBusy}
                loadPreview={local.roomDeletePreview}
                onRoomChanged={onRoomChanged}
                onCancel={closeDeleteConfirm}
                onDelete={(confirmName) => void deleteRoom(roomDialog.room, confirmName)}
              />
            )}
          <footer className="room-dialog-footer dialog-actions">
            {roomDialog.mode === "manage" && (
              <div className="dialog-actions-start room-dialog-secondary">
                {roomDialog.mode === "manage" && local.enabled && !roomDialog.room.archivedAt && (
                  <Tooltip content={t("仅房主可用，不可恢复")}>
                    <Button
                      tone="danger"
                      disabled={roomDialogBusy || !local.canManage}
                      onClick={() => {
                        setArchiveConfirmOpen(false);
                        setDeleteConfirmOpen(false);
                        setClearWhiteboard(true);
                        setClearConfirmOpen(true);
                      }}
                    >
                      {t("清空房间")}
                    </Button>
                  </Tooltip>
                )}
                {roomDialog.room.archivedAt ? (
                  <Button
                    disabled={roomDialogBusy}
                    onClick={() => void setRoomArchived(roomDialog.room, false)}
                  >
                    {t("恢复房间")}
                  </Button>
                ) : (
                  <Tooltip
                    content={roomDialog.room.id === "general" ? t("默认房间不能归档") : undefined}
                  >
                    <Button
                      tone="danger"
                      disabled={roomDialogBusy || roomDialog.room.id === "general"}
                      onClick={() => {
                        setClearConfirmOpen(false);
                        setDeleteConfirmOpen(false);
                        setArchiveConfirmOpen(true);
                      }}
                    >
                      {t("归档房间")}
                    </Button>
                  </Tooltip>
                )}
                {/* 不用先归档：没归档的房间也能直接删，默认房间除外 */}
                {local.enabled && (
                  <Tooltip
                    content={
                      roomDialog.room.id === "general"
                        ? t("默认房间不能删除")
                        : t("仅房主可用，不可恢复")
                    }
                  >
                    <Button
                      ref={deleteTriggerRef}
                      tone="danger"
                      aria-expanded={deleteConfirmOpen}
                      disabled={
                        roomDialogBusy || !local.canManage || roomDialog.room.id === "general"
                      }
                      onClick={() => {
                        if (deleteConfirmOpen) return closeDeleteConfirm();
                        setClearConfirmOpen(false);
                        setArchiveConfirmOpen(false);
                        setDeleteConfirmOpen(true);
                      }}
                    >
                      {t("删除房间")}
                    </Button>
                  </Tooltip>
                )}
              </div>
            )}
            <Button type="submit" variant="primary" disabled={roomDialogBusy}>
              {roomDialog.mode === "create" ? t("创建房间") : t("保存")}
            </Button>
          </footer>
        </form>
      </div>
    </div>
  );
}

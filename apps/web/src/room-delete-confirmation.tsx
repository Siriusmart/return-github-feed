import { useEffect, useId, useRef, useState } from "react";
import type { RoomDeletePreview, RoomSummary } from "@superhive/protocol";
import { t } from "./i18n";
import { Button } from "./button";
import { Input } from "./input";
import { isRoomChanged } from "./rooms";

/** 会删掉的记录：只列有的，数字在前面好扫一眼 */
export function deletionSummary(counts: RoomDeletePreview["counts"]): string {
  const parts = [
    counts.messages && t("{0} 条消息", { 0: counts.messages }),
    counts.attachments && t("{0} 个附件", { 0: counts.attachments }),
    counts.invocations && t("{0} 次 Agent 调用", { 0: counts.invocations }),
    counts.whiteboard && t("{0} 条白板", { 0: counts.whiteboard }),
    counts.todos && t("{0} 条待办", { 0: counts.todos }),
    counts.schedules && t("{0} 个定时任务", { 0: counts.schedules }),
    counts.invites && t("{0} 个访客链接", { 0: counts.invites }),
    counts.members && t("{0} 个成员", { 0: counts.members }),
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(t("、")) : t("只有房间本身，没有消息和记录");
}

/** 收尾时会顺带发生的事：停任务、解绑群、IM 改发、任务目录转交、邮箱改提醒或断开；没有的不写 */
export function deletionNotes(preview: RoomDeletePreview): string[] {
  const notes: string[] = [];
  if (preview.active) notes.push(t("{0} 个任务还没结束，会先停下。", { 0: preview.active }));
  if (preview.counts.imGroups)
    notes.push(t("绑定的 {0} 个 IM 群会解绑。", { 0: preview.counts.imGroups }));
  if (preview.imConnections.count && preview.imConnections.movedTo)
    notes.push(
      t("默认发到这里的 IM 消息改发到 # {0}。", { 0: preview.imConnections.movedTo.name }),
    );
  if (preview.worktrees.moved && preview.worktrees.movedTo)
    notes.push(
      t("{0} 个任务目录改登记到 # {1}。", {
        0: preview.worktrees.moved,
        1: preview.worktrees.movedTo.name,
      }),
    );
  if (preview.worktrees.released)
    notes.push(
      t("{0} 个任务目录只解除登记，目录和分支留着。", {
        0: preview.worktrees.released,
      }),
    );
  const mail = preview.mailboxes;
  if (mail?.notifyOff.length)
    notes.push(
      t("邮箱 {0} 的新邮件提醒发在这里，会改成不提醒。", { 0: mail.notifyOff.join(t("、")) }),
    );
  if (mail?.disconnected.length)
    notes.push(
      t("邮箱 {0} 只在这个房间可用，会断开，保存的授权码一起删除。", {
        0: mail.disconnected.join(t("、")),
      }),
    );
  if (mail?.unlinked) notes.push(t("{0} 个邮箱不再在这个房间可用。", { 0: mail.unlinked }));
  return notes;
}

/**
 * 房间设置里「删除房间」的确认：先拉预览写清删什么、不动什么，要输入房间名才能点删除。
 * 输入框在房间设置的表单里，回车不能提交成「保存」
 */
export function RoomDeleteConfirmation({
  room,
  busy,
  loadPreview,
  onRoomChanged,
  onCancel,
  onDelete,
}: {
  room: RoomSummary;
  busy: boolean;
  loadPreview: (roomId: string, expectedCreatedAt: string) => Promise<RoomDeletePreview>;
  /** 同 ID 的房间已经重建：不显示新房间的数，由房间设置停用整个弹窗 */
  onRoomChanged?: (() => void) | undefined;
  onCancel: () => void;
  onDelete: (confirmName: string) => void;
}) {
  const [preview, setPreview] = useState<RoomDeletePreview>();
  const [loadError, setLoadError] = useState<string>();
  const [typed, setTyped] = useState("");
  const inputId = useId();
  // 展开就该输房间名了：聚焦输入框，并把整个确认框（含按钮）滚进房间设置的视野
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let alive = true;
    setPreview(undefined);
    setLoadError(undefined);
    loadPreview(room.id, room.createdAt).then(
      (loaded) => alive && setPreview(loaded),
      (reason: unknown) => {
        if (!alive) return;
        if (isRoomChanged(reason)) onRoomChanged?.();
        else setLoadError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, [loadPreview, room.id, room.createdAt, onRoomChanged]);
  // 统计拉到以后确认框会变高：再滚一次，按钮不被挤到视野外
  useEffect(() => {
    boxRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [preview, loadError]);
  const matches = typed.trim() === room.name.trim();
  const ready = Boolean(preview) && matches && !busy;
  const notes = preview ? deletionNotes(preview) : [];

  return (
    <div ref={boxRef} className="room-archive-confirmation room-delete-confirmation" role="alert">
      <div>
        <strong>{t("彻底删除 # {0}？", { 0: room.name })}</strong>
        <p>{t("删除后无法恢复。")}</p>
      </div>
      {loadError ? (
        <p className="room-delete-error">{loadError}</p>
      ) : (
        <dl className="room-delete-facts" aria-busy={!preview}>
          <div>
            <dt>{t("会删除")}</dt>
            <dd>{preview ? deletionSummary(preview.counts) : t("正在统计…")}</dd>
          </div>
          <div>
            <dt>{t("不会动")}</dt>
            <dd>{t("工作区目录、仓库和任务线里的代码")}</dd>
          </div>
        </dl>
      )}
      {notes.length > 0 && (
        <ul className="room-delete-notes">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <div className="room-field">
        <label htmlFor={inputId}>{t("输入房间名「{0}」确认", { 0: room.name })}</label>
        <Input
          ref={inputRef}
          id={inputId}
          value={typed}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (ready) onDelete(typed);
          }}
        />
      </div>
      <div className="dialog-actions">
        <Button size="sm" onClick={onCancel}>
          {t("取消")}
        </Button>
        <Button size="sm" variant="danger" disabled={!ready} onClick={() => onDelete(typed)}>
          {t("彻底删除")}
        </Button>
      </div>
    </div>
  );
}

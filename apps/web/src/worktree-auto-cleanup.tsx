import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalAgentsState } from "./local-agents";
import { t } from "./i18n";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { ConfirmPopover } from "./confirm-popover";

type CleanupApi = Pick<LocalAgentsState, "worktrees" | "configureWorktreeCleanup" | "canManage">;
type Inventory = Awaited<ReturnType<CleanupApi["worktrees"]>>;

// 房间设置和任务目录可以同时打开，也可能在保存期间关闭重开。只共享同一个客户端里
// 同一房间正在进行的写入，不缓存上次打开面板时的值。
type Write = {
  save: CleanupApi["configureWorktreeCleanup"];
  roomId: string;
  roomCreatedAt: string | undefined;
  result: Promise<void>;
};
const writes = new Set<Write>();
const listeners = new Set<(write: Write) => void>();

function pending(save: Write["save"], roomId: string, roomCreatedAt: string | undefined) {
  for (const write of writes)
    if (write.save === save && write.roomId === roomId && write.roomCreatedAt === roomCreatedAt)
      return write;
}

export function observeCleanupWrites(
  save: Write["save"],
  roomId: string,
  roomCreatedAt: string | undefined,
  notify: (write: Write) => void,
) {
  const listener = (write: Write) => {
    if (write.save === save && write.roomId === roomId && write.roomCreatedAt === roomCreatedAt)
      notify(write);
  };
  listeners.add(listener);
  const current = pending(save, roomId, roomCreatedAt);
  if (current) notify(current);
  return () => listeners.delete(listener);
}

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

/** 任务目录复用清单里的设置值。房间设置只查该房间的偏好，不触发 Git 扫描。 */
export function useWorktreeCleanup(
  { worktrees, configureWorktreeCleanup: save, canManage }: CleanupApi,
  roomId: string,
  roomCreatedAt: string | undefined,
  onInventory?: (inventory: Inventory) => void,
) {
  const [automatic, setAutomatic] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const refreshVersion = useRef(0);
  const refresh = useCallback(
    async (fresh = false, saveError?: string) => {
      if (pending(save, roomId, roomCreatedAt)) return;
      const version = ++refreshVersion.current;
      try {
        const inventory = !onInventory
          ? await worktrees(roomId, { notice: true })
          : fresh
            ? await worktrees(roomId, { fresh: true })
            : await worktrees(roomId);
        if (version !== refreshVersion.current) return;
        if (roomCreatedAt && inventory.roomCreatedAt && inventory.roomCreatedAt !== roomCreatedAt)
          throw new Error(t("原房间已删除或重建，请重新打开当前房间的设置。"));
        if (typeof inventory.autoCleanup !== "boolean")
          throw new Error(t("无法读取自动清理设置。"));
        onInventory?.(inventory);
        setAutomatic(inventory.autoCleanup);
        setError(saveError);
      } catch (reason) {
        if (version !== refreshVersion.current) return;
        setAutomatic(undefined);
        setError(errorText(reason));
      } finally {
        if (version === refreshVersion.current) setLoading(false);
      }
    },
    [worktrees, save, roomId, roomCreatedAt, onInventory],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setSaving(false);
    setError(undefined);
    setAutomatic(undefined);
    const unsubscribe = observeCleanupWrites(save, roomId, roomCreatedAt, async (write) => {
      // 两处都作废保存前发出的查询，不能让迟到的刷新覆盖新值。
      refreshVersion.current++;
      setSaving(true);
      setError(undefined);
      const error = await write.result.then(() => undefined, errorText);
      if (!active) return;
      // 另一窗口可能在回执到达前改过开关，清理或修复后的清单请求也可能刚被作废。
      // 成功和失败都重新读取，回读前保持禁用，不能用这次写入的值代替服务端现值。
      setAutomatic(undefined);
      setSaving(false);
      void refresh(false, error);
    });
    void refresh();
    const poll = () => {
      if (!document.hidden) void refresh();
    };
    const timer = window.setInterval(poll, 15_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      active = false;
      refreshVersion.current++;
      unsubscribe();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh, roomId, roomCreatedAt, save]);

  const configure = (enabled: boolean) => {
    if (
      !canManage ||
      automatic === undefined ||
      automatic === enabled ||
      pending(save, roomId, roomCreatedAt)
    )
      return;
    const result = roomCreatedAt ? save(roomId, enabled, roomCreatedAt) : save(roomId, enabled);
    const write: Write = { save, roomId, roomCreatedAt, result };
    writes.add(write);
    const finish = () => writes.delete(write);
    void write.result.then(finish, finish);
    for (const notify of listeners) notify(write);
  };
  return { automatic, saving, loading, error, setError, refreshVersion, refresh, configure };
}

export function WorktreeAutoCleanup({
  state,
  disabled,
  inRoom = false,
}: {
  state: ReturnType<typeof useWorktreeCleanup>;
  disabled: boolean;
  inRoom?: boolean;
}) {
  const { automatic, saving, configure, refresh, error } = state;
  const [confirm, setConfirm] = useState(false);
  const anchor = useRef<HTMLInputElement>(null);
  const blocked = disabled || saving || automatic === undefined;
  useEffect(() => {
    if (anchor.current) anchor.current.indeterminate = automatic === undefined;
    if (blocked || automatic) setConfirm(false);
  }, [blocked, automatic]);
  return (
    <div className="worktree-auto-setting">
      <label className="worktree-auto">
        <Checkbox
          ref={anchor}
          checked={automatic ?? false}
          aria-expanded={confirm}
          disabled={blocked}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // 房间设置是表单，Enter 默认会连同未保存的房名和工作区一起提交。
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !event.nativeEvent.isComposing) event.currentTarget.click();
          }}
          onChange={(event) => (event.target.checked ? setConfirm(true) : configure(false))}
        />
        <span>
          <strong>{t("自动清理已合入的任务目录")}</strong>
          <small>
            {inRoom
              ? t(
                  "更改立即生效。仅清理本房间已登记、无改动且无任务占用的目录。依赖、构建产物及 output 下的截图和录屏会一并删除。",
                )
              : t(
                  "新房间默认开启，已有房间保留原设置。只清理已登记、干净且空闲的目录。依赖、构建产物和 output 下的截图录屏会一起删除。",
                )}
          </small>
        </span>
      </label>
      {inRoom && error && (
        <div className="worktree-auto-error" role="alert">
          <span>{error}</span>
          <Button
            type="button"
            size="sm"
            disabled={saving || disabled}
            onClick={() => void refresh()}
          >
            {t("重试")}
          </Button>
        </div>
      )}
      {confirm && !blocked && !automatic && (
        <ConfirmPopover
          ariaLabel={t("确认开启自动清理")}
          message={t("开启后符合安全条件的目录会直接回收，不再逐次询问。")}
          confirmLabel={t("开启")}
          cancelLabel={t("取消")}
          anchorRef={anchor}
          onConfirm={() => {
            setConfirm(false);
            configure(true);
          }}
          onCancel={() => setConfirm(false)}
        />
      )}
    </div>
  );
}

export function RoomWorktreeCleanup({
  api,
  roomId,
  roomCreatedAt,
  busy,
}: {
  api: CleanupApi;
  roomId: string;
  roomCreatedAt?: string;
  busy: boolean;
}) {
  const state = useWorktreeCleanup(api, roomId, roomCreatedAt);
  return <WorktreeAutoCleanup state={state} disabled={!api.canManage || busy} inRoom />;
}

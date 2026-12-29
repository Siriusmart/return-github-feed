import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalAgentsState } from "./local-agents";
import { isRoomChanged, roomChangedError } from "./rooms";
import { t } from "./i18n";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { ConfirmPopover } from "./confirm-popover";

type CleanupApi = Pick<LocalAgentsState, "worktrees" | "configureWorktreeCleanup" | "canManage">;
type Inventory = Awaited<ReturnType<CleanupApi["worktrees"]>>;

// 顶栏和两个开关共用同一次偏好读取，只有任务目录面板会拉取 Git 清单。
// 按客户端和房间创建时间隔离。最后一个入口卸载后只保留尚未完成的写入。
type Observer = {
  saving: () => void;
  read: (result: Promise<Inventory>, saveError?: string, conflict?: boolean) => void;
  reloadList?: ((failure?: string) => void) | undefined;
};
const active = new Set<CleanupSettings>();

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

class CleanupSettings {
  private readonly observers = new Set<Observer>();
  saving = false;
  private latest: Promise<Inventory> | undefined;
  private stale = false;

  constructor(
    readonly save: CleanupApi["configureWorktreeCleanup"],
    readonly worktrees: CleanupApi["worktrees"],
    readonly roomId: string,
    readonly createdAt: string | undefined,
  ) {}

  private release() {
    if (!this.saving && !this.observers.size) active.delete(this);
  }

  subscribe(observer: Observer) {
    this.observers.add(observer);
    if (this.saving) observer.saving();
    else {
      if (this.stale || this.hasNoticeObserver()) this.refresh();
      if (!this.stale) observer.reloadList?.();
    }
    return () => {
      this.observers.delete(observer);
      this.release();
    };
  }

  private publish(result: Promise<Inventory>, saveError?: string, conflict = false) {
    this.latest = result;
    for (const observer of this.observers) observer.read(result, saveError, conflict);
  }

  invalidate() {
    if (this.stale) return;
    this.stale = true;
    this.refresh();
  }

  check(inventory: Inventory) {
    if (this.stale) throw roomChangedError();
    if (this.createdAt && inventory.roomCreatedAt && inventory.roomCreatedAt !== this.createdAt)
      throw roomChangedError();
    if (typeof inventory.autoCleanup !== "boolean") throw new Error(t("无法读取自动清理设置。"));
    return inventory;
  }

  refresh(saveError?: string, conflict = false) {
    if (this.saving || !this.observers.size) return;
    const result = this.stale
      ? Promise.reject<Inventory>(roomChangedError())
      : this.worktrees(this.roomId, { notice: true }).then((inventory) => this.check(inventory));
    this.publish(result, saveError, conflict);
  }

  // 清单和偏好读取期间，另一台设备可能再次修改设置。两次结果不同就补读一次，
  // 不让 Git 扫描的快慢决定两个开关各自显示什么。
  async listed(inventory: Inventory, saveError?: string) {
    const notice = this.latest;
    if (!notice || !this.hasNoticeObserver()) {
      this.publish(Promise.resolve(inventory), saveError);
      return;
    }
    const current = await notice.catch(() => undefined);
    if (this.latest === notice && current && current.autoCleanup !== inventory.autoCleanup)
      this.refresh(saveError, true);
  }

  refreshNotice() {
    if (this.hasNoticeObserver()) this.refresh();
  }

  private hasNoticeObserver() {
    return [...this.observers].some((observer) => !observer.reloadList);
  }

  async configure(enabled: boolean) {
    if (this.saving || this.stale) return;
    this.saving = true;
    this.latest = undefined;
    for (const observer of this.observers) observer.saving();
    let failure: string | undefined;
    try {
      if (this.createdAt) await this.save(this.roomId, enabled, this.createdAt);
      else await this.save(this.roomId, enabled);
    } catch (error) {
      if (isRoomChanged(error)) this.stale = true;
      failure = errorText(error);
    }
    this.saving = false;
    this.release();
    if (this.stale || this.hasNoticeObserver()) this.refresh(failure);
    if (!this.stale) {
      for (const observer of this.observers) observer.reloadList?.(failure);
    }
  }
}

export function cleanupSettings(
  {
    configureWorktreeCleanup: save,
    worktrees,
  }: Pick<CleanupApi, "configureWorktreeCleanup" | "worktrees">,
  roomId: string,
  createdAt: string | undefined,
) {
  for (const settings of active)
    if (settings.save === save && settings.roomId === roomId && settings.createdAt === createdAt)
      return settings;
  const settings = new CleanupSettings(save, worktrees, roomId, createdAt);
  active.add(settings);
  return settings;
}

export function useWorktreeCleanup(
  { worktrees, configureWorktreeCleanup: save, canManage }: CleanupApi,
  roomId: string,
  roomCreatedAt: string | undefined,
  onInventory?: (inventory: Inventory) => void,
  onRoomChanged?: () => void,
) {
  const [automatic, setAutomatic] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [listError, setListError] = useState<string>();
  const [listReady, setListReady] = useState(false);
  const refreshVersion = useRef(0);
  const settings = useRef<CleanupSettings>(undefined);
  const refresh = useCallback(
    async (fresh = false, saveError?: string) => {
      const current = settings.current;
      if (!current || current.saving) return;
      if (!onInventory) return current.refresh();
      if (fresh) current.refreshNotice();
      const version = ++refreshVersion.current;
      try {
        const inventory = fresh
          ? await worktrees(roomId, { fresh: true })
          : await worktrees(roomId);
        if (version !== refreshVersion.current) return;
        current.check(inventory);
        onInventory(inventory);
        setListReady(true);
        setListError(undefined);
        await current.listed(inventory, saveError);
      } catch (reason) {
        if (version !== refreshVersion.current) return;
        setListReady(false);
        setListError(errorText(reason));
        if (isRoomChanged(reason)) current.invalidate();
      } finally {
        if (version === refreshVersion.current) {
          setSaving(false);
          setLoading(false);
        }
      }
    },
    [worktrees, roomId, onInventory],
  );

  useEffect(() => {
    let readVersion = 0;
    const current = cleanupSettings(
      { worktrees, configureWorktreeCleanup: save },
      roomId,
      roomCreatedAt,
    );
    settings.current = current;
    setLoading(true);
    setSaving(false);
    setError(undefined);
    setListReady(false);
    setListError(undefined);
    setAutomatic(undefined);
    const unsubscribe = current.subscribe({
      saving() {
        readVersion++;
        refreshVersion.current++;
        setSaving(true);
        setAutomatic(undefined);
        setListReady(false);
        setError(undefined);
      },
      async read(result, saveError, conflict) {
        if (conflict) setAutomatic(undefined);
        const version = ++readVersion;
        try {
          const inventory = await result;
          if (version !== readVersion) return;
          setAutomatic(inventory.autoCleanup);
          setError(saveError);
        } catch (reason) {
          if (version !== readVersion) return;
          setAutomatic(undefined);
          if (isRoomChanged(reason)) {
            current.invalidate();
            onRoomChanged?.();
          }
          setError(errorText(reason));
        } finally {
          if (version === readVersion) {
            setSaving(false);
            if (!onInventory) setLoading(false);
          }
        }
      },
      reloadList: onInventory ? (failure?: string) => void refresh(false, failure) : undefined,
    });
    const poll = () => {
      if (!document.hidden) void refresh();
    };
    const timer = window.setInterval(poll, 15_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      settings.current = undefined;
      readVersion++;
      refreshVersion.current++;
      unsubscribe();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh, roomId, roomCreatedAt, save, worktrees, onInventory, onRoomChanged]);

  const configure = (enabled: boolean) => {
    if (canManage && automatic !== undefined && automatic !== enabled)
      void settings.current?.configure(enabled);
  };
  return {
    automatic,
    saving,
    loading,
    error: listError ?? error,
    setError,
    listReady,
    refreshVersion,
    refresh,
    configure,
  };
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
            // 再次点击开关或按 Esc 收起气泡时，焦点会回到这里。松开后再按才能关闭外层。
            if (event.key === "Escape" && (confirm || event.repeat)) {
              event.preventDefault();
              event.stopPropagation();
              setConfirm(false);
              return;
            }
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
  onRoomChanged,
  busy,
}: {
  api: CleanupApi;
  roomId: string;
  roomCreatedAt?: string;
  onRoomChanged?: (() => void) | undefined;
  busy: boolean;
}) {
  const state = useWorktreeCleanup(api, roomId, roomCreatedAt, undefined, onRoomChanged);
  return <WorktreeAutoCleanup state={state} disabled={!api.canManage || busy} inRoom />;
}

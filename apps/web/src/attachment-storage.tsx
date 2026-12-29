import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RoomAttachmentPreview, RoomStorage } from "@superhive/protocol";
import { AppDialog } from "./app-dialog";
import { Button } from "./button";
import { confirmAction } from "./confirm-dialog";
import { ControlRow } from "./control-row";
import { Input } from "./input";
import { Select } from "./select";
import { Tooltip } from "./tooltip";
import { t } from "./i18n";
import { formatBytes, type QueuedAttachment } from "./attachments";
import type { LocalAgentsState } from "./local-agents";
import { isRoomChanged, roomChangedError } from "./rooms";

const MB = 1024 * 1024;
const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
const usage = (used: number, limit: number) =>
  t("已用 {0} / {1}", {
    0: formatBytes(used),
    1: formatBytes(limit),
  });

type StorageProps = {
  roomId: string;
  /** 打开时的房间创建时间：同 ID 的房间重建过就停用，不把操作用到新房间上 */
  roomCreatedAt: string | undefined;
  local: LocalAgentsState;
  onRoomChanged?: (() => void) | undefined;
};

/** 多个文件因同一原因失败只提示一次，不动原队列里的文件和本地预览。 */
export function AttachmentQuotaNotice({
  roomId,
  roomCreatedAt,
  local,
  items,
  updateQuota,
}: {
  roomId: string;
  roomCreatedAt: string | undefined;
  local: LocalAgentsState | undefined;
  items: QueuedAttachment[];
  updateQuota: (used: number, limit: number) => void;
}) {
  const updates = local?.roomStorageUpdates;
  useEffect(
    () =>
      updates?.subscribe(roomId, (result) =>
        updateQuota(result.attachmentBytes, result.attachmentQuotaBytes),
      ),
    [updates, roomId, updateQuota],
  );
  const failed = items.filter((item) => item.status === "error" && item.quota);
  const quota = failed[0]?.quota;
  if (!quota) return null;
  const { used, limit, updated } = quota;
  const known = used !== undefined && limit !== undefined;
  const enough =
    updated && known && used + failed.reduce((size, item) => size + item.size, 0) <= limit;
  return (
    <div className="attachment-quota-notice" role="alert">
      <div>
        <strong>{enough ? t("空间已更新，请重试上传") : t("房间附件空间不足")}</strong>
        {known && <span>{usage(used, limit)}</span>}
        {!local?.ownerAccess && <span>{t("请联系房主扩容或清理旧附件")}</span>}
      </div>
      {local?.ownerAccess && (
        <AttachmentStorageButton
          key={roomId}
          roomId={roomId}
          roomCreatedAt={roomCreatedAt}
          local={local}
        />
      )}
    </div>
  );
}

/** 从输入框和房间设置都能直接打开，关闭时回到各自的入口。 */
export function AttachmentStorageButton(props: StorageProps) {
  const [open, setOpen] = useState(false);
  if (!props.local.ownerAccess) return null;
  return (
    <>
      <Button
        size="sm"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen((value) => !value);
        }}
      >
        {t("管理空间")}
      </Button>
      {open &&
        createPortal(
          <AttachmentStorageDialog
            key={JSON.stringify([props.roomId, props.roomCreatedAt])}
            {...props}
            onClose={() => setOpen(false)}
          />,
          document.body,
        )}
    </>
  );
}

/** 两个窗口各自按需加载，收到写入结果后，早先发出的用量请求不能覆盖它。 */
export function useRoomStorage({ local, roomId, roomCreatedAt, onRoomChanged }: StorageProps) {
  const { roomStorage, roomStorageUpdates } = local;
  const [storage, setStorage] = useState<RoomStorage>();
  const [error, setError] = useState<string>();
  const [roomChanged, setRoomChanged] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** 记下失败原因；原房间没了就不是能重试的失败，由打开它的弹窗停用 */
  const fail = useCallback((reason: unknown, show: (message: string) => void = setError) => {
    if (isRoomChanged(reason)) setRoomChanged(true);
    else show(errorText(reason));
  }, []);
  useEffect(() => {
    if (roomChanged) onRoomChanged?.();
  }, [roomChanged, onRoomChanged]);
  useEffect(() => {
    let active = true;
    setError(undefined);
    const unsubscribe = roomStorageUpdates.subscribe(roomId, (result) => {
      active = false;
      setError(undefined);
      setStorage(result);
    });
    roomStorage(roomId, roomCreatedAt).then(
      (result) => active && setStorage(result),
      (reason) => active && fail(reason),
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [roomId, roomCreatedAt, roomStorage, roomStorageUpdates, attempt, fail]);
  return {
    storage,
    setStorage,
    error,
    setError,
    roomChanged,
    fail,
    refresh: () => setAttempt((value) => value + 1),
  };
}

function AttachmentStorageDialog({
  roomId,
  roomCreatedAt,
  local,
  onRoomChanged,
  onClose,
}: StorageProps & { onClose: () => void }) {
  const { roomStorage, previewAttachments, roomStorageUpdates } = local;
  const {
    storage,
    error: loadError,
    roomChanged,
    fail,
    refresh,
  } = useRoomStorage({ local, roomId, roomCreatedAt, onRoomChanged });
  const [limitDraft, setLimitDraft] = useState<string>();
  const text = limitDraft ?? (storage ? String(Math.ceil(storage.attachmentQuotaBytes / MB)) : "");
  const [days, setDays] = useState<RoomAttachmentPreview["days"]>(30);
  const [preview, setPreview] = useState<RoomAttachmentPreview>();
  const [previewError, setPreviewError] = useState<string>();
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const dialog = useRef<HTMLDivElement>(null);
  const saving = useRef(false);
  // 禁用或移除当前按钮前先把焦点留在弹窗里，保证 Esc、Tab 仍由弹窗处理。
  const focusDialog = () => dialog.current?.focus({ preventScroll: true });

  const supported = storage?.defaultAttachmentQuotaBytes !== undefined;
  useEffect(() => {
    if (!supported) return;
    let active = true;
    setPreview(undefined);
    setPreviewError(undefined);
    previewAttachments(roomId, days, roomCreatedAt).then(
      (result) => active && setPreview(result),
      (reason) => active && fail(reason, setPreviewError),
    );
    return () => {
      active = false;
    };
  }, [
    roomId,
    roomCreatedAt,
    days,
    previewAttachments,
    previewAttempt,
    supported,
    storage?.attachments,
    fail,
  ]);

  async function apply(save: () => Promise<RoomStorage>, message: string, cleaning = false) {
    if (saving.current) return;
    saving.current = true;
    focusDialog();
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    // 关窗再打开可能已有另一笔保存完成。响应乱序时重新读本房间，不把旧值写回去。
    let changed = false;
    const unsubscribe = roomStorageUpdates.subscribe(roomId, () => {
      changed = true;
    });
    const syncUsage = async (result?: RoomStorage) => {
      if (!result || changed) {
        changed = false;
        result = await roomStorage(roomId, roomCreatedAt).catch(() => undefined);
      }
      if (result && !changed) roomStorageUpdates.publish(result);
    };
    try {
      await syncUsage(await save());
      if (!dialog.current) return;
      if (!cleaning) setLimitDraft(undefined);
      setDone(message);
    } catch (reason) {
      fail(reason, setError);
      // 确认时预览已失效，或其他窗口已改变用量。重算预览时也要对齐使用量和待发队列。
      if (cleaning || (reason instanceof Error && "status" in reason && reason.status === 409)) {
        await syncUsage();
      }
    } finally {
      unsubscribe();
      saving.current = false;
      setBusy(false);
      if (cleaning) {
        setPreview(undefined);
        setPreviewAttempt((value) => value + 1);
      }
    }
  }

  const limit = Number(text) * MB;
  const invalid =
    !Number.isInteger(Number(text)) || !Number.isSafeInteger(limit) || limit <= 0
      ? t("请填写大于 0 的整数")
      : storage && limit < storage.attachmentBytes
        ? t("不能低于当前用量")
        : undefined;
  const saveHint =
    invalid ?? (limit === storage?.attachmentQuotaBytes ? t("上限未更改") : undefined);
  const defaultQuota = storage?.defaultAttachmentQuotaBytes;
  const canReset = defaultQuota !== undefined && defaultQuota !== storage?.attachmentQuotaBytes;
  const resetBlocked =
    defaultQuota !== undefined && storage && defaultQuota < storage.attachmentBytes;
  const clearHint =
    previewError ??
    (!preview || preview.days !== days
      ? t("正在计算…")
      : !preview.attachments
        ? t("没有可清理的附件")
        : undefined);

  async function clear(openingClick: MouseEvent) {
    if (!preview || clearHint || busy) return;
    const { days, before, revision, attachments, attachmentBytes } = preview;
    const confirmed = await confirmAction({
      title: t("清理 #{0} 中 {1} 天前的附件？", { 0: roomId, 1: days }),
      message: t("将永久删除 {0} 个附件（{1}），产物里也会移除。所有消息正文保留。", {
        0: attachments.toLocaleString(),
        1: formatBytes(attachmentBytes),
      }),
      confirmLabel: t("永久清理附件"),
      danger: true,
      openingClick,
    });
    if (confirmed && dialog.current) {
      await apply(
        () =>
          local.pruneAttachments(roomId, {
            days,
            before,
            revision,
            expectedCreatedAt: roomCreatedAt,
          }),
        t("已清理 {0} 个附件，释放 {1} 额度", {
          0: attachments.toLocaleString(),
          1: formatBytes(attachmentBytes),
        }),
        true,
      );
    }
  }

  return (
    <AppDialog
      size="sm"
      title={t("附件空间 · #{0}", { 0: roomId })}
      className="attachment-storage-dialog"
      dialogRef={dialog}
      onClose={onClose}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {roomChanged ? (
        <div role="alert">{roomChangedError().message}</div>
      ) : loadError ? (
        <div role="alert">
          {loadError}{" "}
          <Button
            onClick={() => {
              focusDialog();
              refresh();
            }}
          >
            {t("重试")}
          </Button>
        </div>
      ) : !storage ? (
        <span role="status">{t("正在加载…")}</span>
      ) : !supported ? (
        <span role="alert">{t("请更新服务器后再管理附件空间")}</span>
      ) : (
        <div className="attachment-storage">
          <div className="attachment-storage-usage">
            <strong>{usage(storage.attachmentBytes, storage.attachmentQuotaBytes)}</strong>
            <span>
              {t("剩余 {0}", {
                0: formatBytes(Math.max(0, storage.attachmentQuotaBytes - storage.attachmentBytes)),
              })}
            </span>
          </div>
          <div className="attachment-storage-meter" aria-hidden="true">
            <span
              style={{
                width:
                  Math.min(
                    100,
                    (100 * storage.attachmentBytes) / Math.max(1, storage.attachmentQuotaBytes),
                  ) + "%",
              }}
            />
          </div>
          <section>
            <strong>{t("本房间上限")}</strong>
            <ControlRow>
              <Input
                type="number"
                numeric="tabular"
                suffix="MB"
                aria-label={t("本房间上限")}
                min={1}
                step={1}
                value={text}
                disabled={busy}
                invalid={Boolean(invalid)}
                onChange={(event) => {
                  setLimitDraft(event.target.value);
                  setDone(undefined);
                  setError(undefined);
                }}
              />
              <Tooltip content={saveHint}>
                <Button
                  variant="primary"
                  disabled={busy || Boolean(saveHint)}
                  onClick={() =>
                    void apply(
                      () => local.setAttachmentQuota(roomId, limit, roomCreatedAt),
                      t("上限已保存"),
                    )
                  }
                >
                  {t("保存上限")}
                </Button>
              </Tooltip>
            </ControlRow>
            {invalid && <small role="alert">{invalid}</small>}
            {canReset && (
              <Tooltip content={resetBlocked ? t("不能低于当前用量") : undefined}>
                <Button
                  variant="link"
                  disabled={busy || resetBlocked}
                  onClick={() =>
                    void apply(
                      () => local.setAttachmentQuota(roomId, null, roomCreatedAt),
                      t("上限已保存"),
                    )
                  }
                >
                  {t("恢复默认上限（{0}）", { 0: formatBytes(defaultQuota) })}
                </Button>
              </Tooltip>
            )}
          </section>
          <section>
            <strong>{t("只清旧附件，保留消息正文")}</strong>
            <ControlRow>
              <Select
                aria-label={t("清理范围")}
                value={String(days)}
                options={[7, 30, 90].map((day) => ({
                  value: String(day),
                  label: t("{0} 天以前", { 0: day }),
                }))}
                disabled={busy}
                onChange={(value) => {
                  setDays(Number(value) as RoomAttachmentPreview["days"]);
                  setDone(undefined);
                  setError(undefined);
                }}
              />
              <Tooltip content={clearHint}>
                <Button
                  tone="danger"
                  disabled={busy || Boolean(clearHint)}
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    void clear(event.nativeEvent);
                  }}
                >
                  {t("清理附件…")}
                </Button>
              </Tooltip>
            </ControlRow>
            {previewError ? (
              <div role="alert">
                {previewError}{" "}
                <Button
                  variant="link"
                  onClick={() => {
                    focusDialog();
                    setPreviewAttempt((value) => value + 1);
                  }}
                >
                  {t("重试")}
                </Button>
              </div>
            ) : (
              <small role="status">
                {clearHint ??
                  t("{0} 个附件，可释放 {1} 额度", {
                    0: preview!.attachments.toLocaleString(),
                    1: formatBytes(preview!.attachmentBytes),
                  })}
                {preview?.skipped
                  ? t("。另有 {0} 个仍在使用，已保留", { 0: preview.skipped.toLocaleString() })
                  : ""}
              </small>
            )}
          </section>
          {error && <span role="alert">{error}</span>}
          {done && <strong role="status">{done}</strong>}
        </div>
      )}
    </AppDialog>
  );
}

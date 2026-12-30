import { useEffect, useRef, useState } from "react";
import {
  RETENTION_KEEP_RECENT,
  ROOM_PRUNE_MAX_DAYS,
  type DataUsage,
  type RoomPrunePreview,
  type RoomRetention,
  type RoomRetentionScope,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { Button } from "./button";
import { Select } from "./select";
import { Input } from "./input";
import { Tooltip } from "./tooltip";
import { confirmAction } from "./confirm-dialog";
import { AttachmentStorageButton, useRoomStorage } from "./attachment-storage";
import { formatBytes } from "./attachments";
import { dayLabel } from "./message-time";
import type { LocalAgentsState } from "./local-agents";

type DaysValue = "forever" | "180" | "90" | "30" | "7";

const DAYS: Array<{ value: DaysValue; label: string }> = localized(() => [
  { value: "forever", label: t("永久保留") },
  { value: "180", label: t("保留 180 天") },
  { value: "90", label: t("保留 90 天") },
  { value: "30", label: t("保留 30 天") },
  { value: "7", label: t("保留 7 天") },
]);

const SCOPES: Array<{ value: RoomRetentionScope; label: string }> = localized(() => [
  { value: "all", label: t("全部消息") },
  { value: "passive", label: t("只删群里同步来的") },
]);

const daysValue = (days: RoomRetention["days"]): DaysValue =>
  days === null ? "forever" : (String(days) as DaysValue);

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** 删附件的要说一声：产物里也就没有了 */
function attachmentsNote(preview: RoomPrunePreview): string {
  return preview.attachments ? t("附件跟着删，产物里也就没有了。") : "";
}

/** 「1,234 条消息、56 个附件（约 120 MB）」 */
function previewText(preview: RoomPrunePreview): string {
  const size = formatBytes(preview.attachmentBytes + preview.textBytes);
  return preview.attachments
    ? t("{0} 条消息、{1} 个附件（约 {2}）", {
        0: preview.messages.toLocaleString(),
        1: preview.attachments.toLocaleString(),
        2: size,
      })
    : t("{0} 条消息（约 {1}）", { 0: preview.messages.toLocaleString(), 1: size });
}

/**
 * 房间设置里的「消息保留」：这个房间占多大、每天自动删多久以前的（绑了飞书群的可以只删群里同步来的），
 * 和手动「删除旧消息」（先预览再删）。改动立即保存（不跟着弹窗底部的「保存」）。只给房主（本机或房主设备）
 */
export function RoomStorageSection({
  local,
  roomId,
  roomCreatedAt,
  onRoomChanged,
  username,
}: {
  local: LocalAgentsState;
  roomId: string;
  /** 打开设置时的房间创建时间：同 ID 的房间重建过，就由 onRoomChanged 停用整个弹窗 */
  roomCreatedAt: string;
  onRoomChanged?: (() => void) | undefined;
  /** 手动删除时写进房间提示的名字（要是这个房间里的人） */
  username: string;
}) {
  const { storage, setStorage, error, setError, fail, refresh } = useRoomStorage({
    local,
    roomId,
    roomCreatedAt,
    onRoomChanged,
  });
  const [busy, setBusy] = useState(false);
  const [pruneOpen, setPruneOpen] = useState(false);
  const [done, setDone] = useState<string>();
  const pruneTriggerRef = useRef<HTMLButtonElement>(null);
  const { setRoomRetention, roomPrunePreview } = local;

  if (!storage && !error) return null;
  const disabled = busy || !local.ownerAccess;

  /** 改保留设置：改短了会马上删，先说会删多少、要确认；不删的直接存 */
  async function change(next: RoomRetention) {
    setBusy(true);
    setDone(undefined);
    try {
      if (next.days !== null) {
        const preview = await roomPrunePreview(roomId, {
          days: next.days,
          scope: next.scope,
          expectedCreatedAt: roomCreatedAt,
        });
        if (
          preview.messages &&
          !(await confirmAction({
            title: t("改成保留 {0} 天？", { 0: next.days }),
            message:
              t("现在就会删掉 {0}，删了找不回来；之后每天自动删一次。", {
                0: previewText(preview),
              }) + attachmentsNote(preview),
            confirmLabel: t("删除并保存"),
            danger: true,
          }))
        )
          return;
      }
      setStorage(await setRoomRetention(roomId, next, roomCreatedAt));
      setError(undefined);
    } catch (reason) {
      fail(reason);
    } finally {
      setBusy(false);
    }
  }

  const retention = storage?.retention;
  const nearlyFull =
    storage && storage.attachmentQuotaBytes > 0
      ? storage.attachmentBytes / storage.attachmentQuotaBytes >= 0.8
      : false;
  return (
    <section className="room-field room-storage" aria-labelledby="room-storage-title">
      <span id="room-storage-title">{t("消息保留")}</span>
      {storage && retention && (
        <>
          <div className="room-storage-controls">
            <Tooltip content={local.ownerAccess ? undefined : t("仅房主可用")}>
              <Select
                className="room-storage-select"
                value={daysValue(retention.days)}
                options={DAYS.map((option) =>
                  option.value === daysValue(storage.defaultRetention.days)
                    ? { ...option, tag: t("默认") }
                    : option,
                )}
                disabled={disabled}
                aria-labelledby="room-storage-title"
                onChange={(value) =>
                  void change({
                    days: value === "forever" ? null : (Number(value) as 180 | 90 | 30 | 7),
                    scope: retention.scope,
                  })
                }
              />
            </Tooltip>
            {storage.groupSync && retention.days !== null && (
              <Select
                className="room-storage-select"
                value={retention.scope}
                options={SCOPES}
                disabled={disabled}
                aria-label={t("删哪些消息")}
                onChange={(scope) => void change({ days: retention.days, scope })}
              />
            )}
            <Tooltip content={local.ownerAccess ? undefined : t("仅房主可用")}>
              <Button
                ref={pruneTriggerRef}
                tone="danger"
                className="room-storage-prune-trigger"
                aria-expanded={pruneOpen}
                disabled={disabled}
                onClick={() => {
                  setDone(undefined);
                  setPruneOpen((open) => !open);
                }}
              >
                {t("删除旧消息…")}
              </Button>
            </Tooltip>
          </div>
          <small>
            {t("{0} 条消息（约 {1}），附件 {2} / {3}", {
              0: storage.messages.toLocaleString(),
              1: formatBytes(storage.textBytes),
              2: formatBytes(storage.attachmentBytes),
              3: formatBytes(storage.attachmentQuotaBytes),
            })}
            {storage.oldestAt
              ? t("，最早一条 {0}", { 0: dayLabel(storage.oldestAt, { now: new Date() }) })
              : ""}
          </small>
          <div className="room-storage-attachments">
            {nearlyFull && (
              <small className="room-field-warning">
                {storage.attachmentBytes >= storage.attachmentQuotaBytes
                  ? t("房间附件空间不足")
                  : t("附件快满了")}
              </small>
            )}
            <AttachmentStorageButton
              key={roomId}
              local={local}
              roomId={roomId}
              roomCreatedAt={roomCreatedAt}
              onRoomChanged={onRoomChanged}
            />
          </div>
          <small>
            {t(
              "存在这台电脑上。每天删一次超过期限的；等回答的提问、没做完的任务和最近 {0} 条不删。",
              { 0: RETENTION_KEEP_RECENT },
            )}
            {storage.groupSync && retention.scope === "passive" && retention.days !== null
              ? t("飞书里的原消息不受影响。")
              : ""}
          </small>
          {storage.startsAt && (
            <small>
              {t("{0}开始清理，之前一条不删。", {
                0: dayLabel(storage.startsAt, { now: new Date() }),
              })}
            </small>
          )}
          {storage.hold === "unrecognized" && (
            <small className="room-field-warning">
              {t("存的设置无法识别（可能是新版本改的），暂不清理。重新选一次就按选的来。")}
            </small>
          )}
          {storage.hold === "notice" && <small>{t("房间里还没发出清理提示，暂不清理。")}</small>}
          {storage.lastRun && (
            <small>
              {t("上次自动删除：{0}，{1} 条", {
                0: dayLabel(storage.lastRun.at, { now: new Date() }),
                1: storage.lastRun.messages.toLocaleString(),
              })}
            </small>
          )}
          {pruneOpen && (
            <RoomPrunePanel
              local={local}
              roomId={roomId}
              roomCreatedAt={roomCreatedAt}
              fail={fail}
              username={username}
              groupSync={storage.groupSync}
              defaultScope={retention.scope}
              onClose={(result) => {
                setPruneOpen(false);
                if (result) {
                  setDone(result);
                  refresh();
                }
                window.requestAnimationFrame(() => pruneTriggerRef.current?.focus());
              }}
            />
          )}
          {done && (
            <small role="status" className="room-storage-done">
              {done}
            </small>
          )}
        </>
      )}
      {error && (
        <small className="room-field-warning" role="alert">
          {error}
        </small>
      )}
    </section>
  );
}

/** 手动删除：填几天前、删哪些，下面跟着算出会删多少，确认后删 */
function RoomPrunePanel({
  local,
  roomId,
  roomCreatedAt,
  fail,
  username,
  groupSync,
  defaultScope,
  onClose,
}: {
  local: LocalAgentsState;
  roomId: string;
  roomCreatedAt: string;
  /** 写在这块里的失败原因；原房间没了交给外面停用弹窗 */
  fail: (reason: unknown, show: (message: string) => void) => void;
  username: string;
  groupSync: boolean;
  defaultScope: RoomRetentionScope;
  /** 关上；删完了带上结果说明 */
  onClose: (result?: string) => void;
}) {
  const [daysText, setDaysText] = useState("30");
  const [scope, setScope] = useState<RoomRetentionScope>(defaultScope);
  const [preview, setPreview] = useState<RoomPrunePreview>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const days = Number(daysText);
  const valid = Number.isInteger(days) && days >= 1 && days <= ROOM_PRUNE_MAX_DAYS;
  const { roomPrunePreview, pruneRoom } = local;

  // 改了天数、范围：停一下再算，打字时不每个字都问一次
  useEffect(() => {
    setPreview(undefined);
    if (!valid) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      roomPrunePreview(roomId, { days, scope, expectedCreatedAt: roomCreatedAt }).then(
        (result) => {
          if (cancelled) return;
          setPreview(result);
          setError(undefined);
        },
        (reason: unknown) => !cancelled && fail(reason, setError),
      );
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [roomPrunePreview, roomId, roomCreatedAt, days, scope, valid, fail]);

  async function prune() {
    if (!preview) return;
    setBusy(true);
    try {
      const result = await pruneRoom(roomId, {
        username,
        days,
        scope,
        before: preview.before,
        expectedCreatedAt: roomCreatedAt,
      });
      onClose(
        t("删掉了 {0} 条消息，腾出 {1}。", {
          0: result.messages.toLocaleString(),
          1: formatBytes(result.freedBytes),
        }),
      );
    } catch (reason) {
      fail(reason, setError);
      setBusy(false);
    }
  }

  return (
    <div
      className="room-archive-confirmation room-prune"
      role="group"
      aria-labelledby="room-prune-title"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <span id="room-prune-title" className="room-prune-title">
        {t("删除多久以前的消息")}
      </span>
      <div className="room-prune-fields">
        <Input
          type="number"
          numeric="tabular"
          className="room-prune-days"
          min={1}
          max={ROOM_PRUNE_MAX_DAYS}
          value={daysText}
          invalid={!valid}
          suffix={t("天以前")}
          aria-labelledby="room-prune-title"
          disabled={busy}
          onChange={(event) => setDaysText(event.target.value)}
        />
        {groupSync && (
          <Select
            className="room-storage-select"
            value={scope}
            options={SCOPES}
            disabled={busy}
            aria-label={t("删哪些消息")}
            onChange={setScope}
          />
        )}
      </div>
      <p role="status">
        {!valid
          ? t("填 1 到 {0} 之间的天数", { 0: ROOM_PRUNE_MAX_DAYS })
          : !preview
            ? t("正在计算…")
            : preview.messages
              ? t("会删掉 {0}，删了找不回来。", { 0: previewText(preview) }) +
                attachmentsNote(preview)
              : t("没有可删的消息。")}
        {preview?.skipped ? (
          <Tooltip
            content={t("等回答的提问、没做完的任务、还在走的定时任务所在的对话，做完了再删")}
          >
            <span className="room-prune-skipped">
              {t("另有 {0} 条还用得着，先留着。", { 0: preview.skipped.toLocaleString() })}
            </span>
          </Tooltip>
        ) : null}
      </p>
      {error && (
        <p className="room-prune-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <Button size="sm" disabled={busy} onClick={() => onClose()}>
          {t("取消")}
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={busy || !preview?.messages}
          onClick={() => void prune()}
        >
          {preview?.messages
            ? t("删除 {0} 条", { 0: preview.messages.toLocaleString() })
            : t("删除")}
        </Button>
      </div>
    </div>
  );
}

/** 设置 →「这台电脑」里的数据占用：数据库、附件、日志各多大，占地方多的房间 */
export function DataUsageSettingsGroup({ local }: { local: LocalAgentsState }) {
  const [usage, setUsage] = useState<DataUsage>();
  const [error, setError] = useState<string>();
  const [compacting, setCompacting] = useState(false);
  const { dataUsage, compactDatabase, ownerAccess } = local;
  useEffect(() => {
    if (!ownerAccess) return;
    let cancelled = false;
    dataUsage().then(
      (result) => !cancelled && setUsage(result),
      (reason: unknown) => !cancelled && setError(errorText(reason)),
    );
    return () => {
      cancelled = true;
    };
  }, [dataUsage, ownerAccess]);
  if (!ownerAccess) return null;
  const compact = usage?.database.compact;
  const roomless =
    compact?.availableBytes !== undefined && compact.availableBytes < compact.requiredBytes;

  /** 整理数据库：整个 Hive 要停几秒，先确认 */
  async function runCompact() {
    if (!compact) return;
    if (
      !(await confirmAction({
        title: t("整理数据库？"),
        message: t("整理时 Hive 会暂停约 {0} 秒，房间和 Agent 都要等它做完。", {
          0: compact.seconds,
        }),
        confirmLabel: t("整理"),
      }))
    )
      return;
    setCompacting(true);
    try {
      setUsage(await compactDatabase());
      setError(undefined);
    } catch (reason) {
      setError(errorText(reason));
      // 失败原因记在 Server 上：重新读一次，显示在按钮旁边
      dataUsage().then(setUsage, () => undefined);
    } finally {
      setCompacting(false);
    }
  }
  const rows: Array<{ label: string; bytes: number; detail?: string }> = usage
    ? [
        {
          label: t("消息（数据库）"),
          bytes: usage.database.bytes,
          ...(usage.database.freeBytes
            ? {
                detail: t("其中 {0} 是删掉后空出来的，会慢慢还给磁盘", {
                  0: formatBytes(usage.database.freeBytes),
                }),
              }
            : {}),
        },
        {
          label: t("附件"),
          bytes: usage.attachments.bytes,
          detail: t("{0} 个文件", { 0: usage.attachments.files.toLocaleString() }),
        },
        { label: t("Agent 日志"), bytes: usage.logs.bytes, detail: t("每个超过 5 MB 换新文件") },
        { label: t("其他"), bytes: usage.other.bytes },
      ]
    : [];
  return (
    <div className="settings-group">
      <div className="settings-section-heading">
        <div>
          <h4>{t("数据占用")}</h4>
          <p>
            {usage
              ? t("消息、附件和日志都存在 {0}，共 {1}。", {
                  0: usage.dir,
                  1: formatBytes(usage.total),
                })
              : t("消息、附件和日志都存在这台电脑上。")}
          </p>
        </div>
      </div>
      {usage && (
        <>
          <dl className="data-usage-list">
            {rows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd>
                  <span>{formatBytes(row.bytes)}</span>
                  {row.detail && <small>{row.detail}</small>}
                </dd>
              </div>
            ))}
          </dl>
          {compact && (
            <div className="data-usage-compact">
              <p className="settings-note">
                {t("数据库还没整理过，删掉的消息空出来的地方还不能还给磁盘。")}{" "}
                {roomless
                  ? t("整理要 {0} 空余空间，现在只有 {1}。", {
                      0: formatBytes(compact.requiredBytes),
                      1: formatBytes(compact.availableBytes ?? 0),
                    })
                  : t("整理时 Hive 暂停约 {0} 秒，要 {1} 空余空间。", {
                      0: compact.seconds,
                      1: formatBytes(compact.requiredBytes),
                    })}
              </p>
              {compact.error && (
                <p className="settings-note error">
                  {compact.error.interrupted
                    ? t("上次整理到一半 Hive 被关掉了，不会再自动整理。")
                    : t("上次整理没成功：{0}", { 0: compact.error.message })}
                </p>
              )}
              <Button disabled={compacting || roomless} onClick={() => void runCompact()}>
                {compacting ? t("正在整理…") : t("整理数据库")}
              </Button>
            </div>
          )}
          {usage.rooms.length > 0 && (
            <>
              <h5 className="data-usage-rooms-title">{t("占地方多的房间")}</h5>
              <ul className="data-usage-rooms">
                {usage.rooms.slice(0, 5).map((room) => (
                  <li key={room.id}>
                    <span>{room.name}</span>
                    <small>
                      {t("{0} 条消息，附件 {1}", {
                        0: room.messages.toLocaleString(),
                        1: formatBytes(room.attachmentBytes),
                      })}
                    </small>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="settings-note data-usage-hint">
            {t("在房间设置的「消息保留」里设每天自动删多久以前的，或者手动删旧消息。")}
          </p>
        </>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  sessionReadKey,
  stripUnsafeCharacters,
  type ChatMessage,
  type Invocation,
  type RoomSession,
  type RoomSummary,
} from "@superhive/protocol";
import { AppDialog } from "./app-dialog";
import { Icon, PinGlyph } from "./app-icons";
import { Button, IconButton } from "./button";
import { confirmAction } from "./confirm-dialog";
import {
  ContextMenu,
  anchoredMenuPoint,
  contextMenuPoint,
  type ContextMenuState,
  type ContextMenuItem,
} from "./context-menu";
import { returnFocus } from "./focus-return";
import { Input } from "./input";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import { attentionKind, attentionLabels, concernsMe, needsDecision } from "./attention";
import { t } from "./i18n";
import { serverError } from "./server-text";
import "./styles/room-sessions.css";

type Open = (trigger: HTMLElement) => void;
export type SessionStatusKind =
  | "question"
  | "approval"
  | "decide"
  | "running"
  | "cancelling"
  | "queued"
  | "busy"
  | "failed"
  | "unknown";
export type SessionStatus = {
  kind: SessionStatusKind;
  label: string;
  priority: number;
  busy?: boolean;
};
type Status = SessionStatus;
type Change =
  | { title: string; sourceMessageId?: string | undefined }
  | { id: string; title: string }
  | { id: string; archived: boolean }
  | { id: string; confirm: true; latestSeq: number };

export async function saveSession(
  base: string,
  token: string | undefined,
  room: RoomSummary,
  change: Change,
) {
  const removing = "confirm" in change;
  const renaming = "id" in change && "title" in change;
  const path = base + "/api/rooms/" + encodeURIComponent(room.id) + "/sessions";
  const response = await fetch(
    removing || renaming ? path + "/" + encodeURIComponent(change.id) : path,
    {
      method: removing ? "DELETE" : renaming ? "PATCH" : "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(
        removing
          ? { confirm: true, latestSeq: change.latestSeq }
          : renaming
            ? { title: change.title }
            : change,
      ),
    },
  );
  if (!response.ok)
    throw new Error(serverError(await response.json().catch(() => undefined)) ?? t("会话保存失败"));
  return (await response.json()) as { id: string; sessions?: RoomSession[]; room?: RoomSummary };
}

export type SessionDirectory = {
  room: RoomSummary;
  current: string | undefined;
  pins: ReadonlySet<string>;
  status: ReadonlyMap<string, Status>;
  readSeqs: Readonly<Record<string, number>>;
  select: (id: string) => void;
  canManage: boolean;
  canCreate: boolean;
  pin: (id: string) => void;
  write: (change: Change) => Promise<string>;
};

export function sessionStatusView(kind: SessionStatusKind): Status {
  switch (kind) {
    case "question":
      return { kind, label: t("待回答"), priority: 4, busy: true };
    case "approval":
      return { kind, label: t("待放行"), priority: 4, busy: true };
    case "decide":
      return { kind, label: t("待决定"), priority: 4, busy: true };
    case "running":
      return { kind, label: t("执行中"), priority: 3, busy: true };
    case "cancelling":
      return { kind, label: t("正在停止"), priority: 3, busy: true };
    case "queued":
      return { kind, label: t("排队中"), priority: 2, busy: true };
    case "busy":
      return { kind, label: t("待处理"), priority: 2, busy: true };
    case "failed":
      return { kind, label: attentionLabels.failed, priority: 1 };
    case "unknown":
      return { kind, label: attentionLabels.unknown, priority: 1 };
  }
}

export function sessionStatuses(
  tasks: Iterable<Invocation>,
  viewer: { username: string; isOwner: boolean },
) {
  const result = new Map<string, Status>();
  for (const task of tasks) {
    const key = sessionReadKey(task.roomId, task.sessionId);
    const kind = attentionKind(task);
    let status: Status | undefined;
    if (kind && concernsMe(task, viewer, kind) && kind !== "unseen")
      status = sessionStatusView(kind);
    else if (task.status === "running") status = sessionStatusView("running");
    else if (task.status === "queued") status = sessionStatusView("queued");
    else if (task.status === "cancelling") status = sessionStatusView("cancelling");
    const busy =
      task.status === "queued" ||
      task.status === "running" ||
      task.status === "cancelling" ||
      task.status === "waiting_human" ||
      needsDecision(task) ||
      (!task.resolution && (task.status === "blocked" || task.status === "timed_out"));
    if (!status && busy) status = sessionStatusView("busy");
    const previous = result.get(key);
    if (status && status.priority > (previous?.priority ?? 0))
      result.set(key, { ...status, busy: busy || !!previous?.busy });
    else if (previous && busy) previous.busy = true;
  }
  return result;
}

const title = (item: RoomSession) => (item.id === "main" ? t("主对话") : item.title);

function sorted(items: RoomSession[], pins: ReadonlySet<string>) {
  return [...items].sort(
    (a, b) =>
      Number(b.id === "main") - Number(a.id === "main") ||
      Number(pins.has(b.id)) - Number(pins.has(a.id)) ||
      b.latestSeq - a.latestSeq,
  );
}

export function SessionChevron() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m4 6 4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SessionTitle({
  roomName,
  session,
  onOpen,
}: {
  roomName: string;
  session: RoomSession | undefined;
  onOpen: Open;
}) {
  const name = session?.title || roomName;
  return (
    <h1 className="session-heading">
      <Tooltip title={name} content={t("切换会话")}>
        <Pressable
          className="session-trigger"
          aria-label={t("切换会话，当前为 {0}", { 0: session ? title(session) : roomName })}
          aria-haspopup="dialog"
          onClick={(event) => onOpen(event.currentTarget)}
        >
          {session?.title && <span className="session-parent">{roomName} / </span>}
          <span className="session-name">{name}</span>
          <SessionChevron />
        </Pressable>
      </Tooltip>
    </h1>
  );
}

export function SessionSummary({
  sessions,
  current,
  jump,
  select,
  onOpen,
}: {
  sessions: RoomSession[];
  current: RoomSession | undefined;
  select: (id?: string) => void;
  onOpen: Open;
  jump: (target: { messageId: string; messageSeq: number }) => void;
}) {
  const source = current?.source;
  const sourceLabel = source && t("原消息 #{0}", { 0: source.seq });
  if (current?.id !== "main")
    return (
      <div className="session-summary">
        <Button size="sm" variant="ghost" onClick={() => select()}>
          <Icon name="arrow-left" size={14} />
          {t("主对话")}
        </Button>
        {source && (
          <Button
            className="session-link"
            size="sm"
            variant="ghost"
            onClick={() => jump({ messageId: source.messageId, messageSeq: source.seq })}
          >
            <Tooltip content={sourceLabel} overflowOnly>
              <span className="session-name">{sourceLabel}</span>
            </Tooltip>
          </Button>
        )}
        {current?.archived && <span>{t("已归档")}</span>}
      </div>
    );
  const live = sessions.filter((item) => item.id !== "main" && !item.archived);
  const recent = live.sort((a, b) => b.latestSeq - a.latestSeq)[0];
  if (!recent) return null;
  return (
    <div className="session-summary">
      <Button size="sm" variant="ghost" onClick={(event) => onOpen(event.currentTarget)}>
        {t("{0} 个子会话", { 0: live.length })}
      </Button>
      <Tooltip content={recent.title}>
        <Button
          className="session-link"
          variant="ghost"
          size="sm"
          onClick={() => select(recent.id)}
        >
          <span className="session-name">{recent.title}</span>
          <Icon name="arrow-right" size={14} />
        </Button>
      </Tooltip>
    </div>
  );
}

function listFallback(entry: HTMLElement) {
  return (
    entry.closest(".session-dialog")?.querySelector("input") ??
    entry.closest(".room-item")?.querySelector<HTMLElement>(".room-item-main")
  );
}

function duplicateTitles(room: RoomSummary) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of room.sessions ?? []) {
    const name = title(item);
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

type RenameTarget = {
  item: RoomSession;
  trigger?: HTMLElement;
  fallback?: HTMLElement | null | undefined;
};

function useSessionRename(defaultFallback?: () => HTMLElement | null | undefined) {
  const [renaming, setRenaming] = useState<RenameTarget>();
  function closeRename(target: RenameTarget) {
    setRenaming(undefined);
    const focusTarget = target.trigger?.isConnected
      ? target.trigger
      : target.fallback?.isConnected
        ? target.fallback
        : defaultFallback?.();
    if (focusTarget?.isConnected) returnFocus(focusTarget);
  }
  return { renaming, setRenaming, closeRename };
}

function SessionRenameDialog({
  target,
  directory,
  onClose,
}: {
  target: RenameTarget;
  directory: SessionDirectory;
  onClose: () => void;
}) {
  const live = directory.room.sessions?.find((item) => item.id === target.item.id);
  const currentTitle = live?.title ?? target.item.title;
  const [name, setName] = useState(target.item.title);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const formId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const active = document.activeElement;
      if (
        (!active || active === document.body) &&
        !target.trigger?.isConnected &&
        target.fallback?.isConnected
      )
        returnFocus(target.fallback);
    };
  }, [target]);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  const normalized = stripUnsafeCharacters(name).replace(/\s+/g, " ").trim();
  const empty = !normalized;
  const disabled =
    empty || normalized === currentTitle || normalized.length > 80 || !directory.canManage;

  async function submit() {
    if (busy || disabled) return;
    if (document.activeElement !== input.current) input.current?.focus({ preventScroll: true });
    setBusy(true);
    setError(undefined);
    try {
      await directory.write({ id: target.item.id, title: normalized });
      if (alive.current) onClose();
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : t("会话保存失败"));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <AppDialog
      size="sm"
      className="session-dialog"
      initialFocus={input}
      tabThroughButtons
      onKeyDown={(event) => {
        if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown"))
          event.stopPropagation();
      }}
      onClose={onClose}
      title={t("重命名子会话")}
      footer={
        <div className="dialog-actions">
          <Button onClick={onClose}>{t("取消")}</Button>
          <Tooltip content={empty ? t("请输入会话名称") : undefined}>
            <Button
              variant="primary"
              type="submit"
              form={formId}
              disabled={disabled}
              loading={busy}
            >
              {t("保存")}
            </Button>
          </Tooltip>
        </div>
      }
    >
      {error && (
        <div role="alert" className="session-error">
          {error}
        </div>
      )}
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          ref={input}
          value={name}
          maxLength={80}
          placeholder={t("会话名称")}
          aria-label={t("会话名称")}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError(undefined);
          }}
        />
      </form>
    </AppDialog>
  );
}

function SessionRow({
  directory,
  item,
  duplicate,
  panel,
  onRename,
}: {
  directory: SessionDirectory;
  item: RoomSession;
  duplicate: boolean;
  panel?: { busy: string | undefined; toggle: () => void };
  onRename: (target: RenameTarget) => void;
}) {
  const { room, pins, canManage } = directory;
  const key = sessionReadKey(room.id, item.id);
  const unread = item.unreadSeq > (directory.readSeqs[key] ?? 0);
  const state = directory.status.get(key);
  const selected = item.id === directory.current;
  const child = item.id !== "main";
  const pinned = pins.has(item.id);
  const entry = useRef<HTMLDivElement>(null);
  const [point, setPoint] = useState<Omit<ContextMenuState, "items">>();
  const [saving, setSaving] = useState(false);
  const name =
    child && duplicate
      ? title(item) + " · " + (item.firstSeq ? "#" + item.firstSeq : item.id.slice(-6))
      : title(item);
  const toggleLabel = item.archived ? t("恢复") : t("归档");

  // 归档、删除或重新排序会卸载入口。只在焦点仍留在这一行时回到同一列表。
  useLayoutEffect(() => {
    const element = entry.current;
    return () => {
      if (!element?.contains(document.activeElement)) return;
      listFallback(element)?.focus({ preventScroll: true });
    };
  }, []);

  function openMenu(event: MouseEvent<HTMLElement>, button?: HTMLElement) {
    event.stopPropagation();
    event.preventDefault();
    if (!child || !event.currentTarget.contains(event.target as Node)) return;
    if (button && point) {
      setPoint(undefined);
      return;
    }
    const trigger = button ?? entry.current?.querySelector<HTMLElement>(".session-row");
    if (!trigger) return;
    const fallback = listFallback(trigger);
    setPoint({
      ...(button
        ? {
            ...anchoredMenuPoint(button),
            onTriggerExpanded: (open) => button.setAttribute("aria-expanded", String(open)),
          }
        : contextMenuPoint(event)),
      anchor: trigger,
      keepFocusOnBlank: true,
      onReturnFocus: () =>
        (trigger.isConnected ? trigger : fallback)?.focus({ preventScroll: true }),
      scrollable: true,
    });
  }

  async function change(remove: boolean, click?: MouseEvent<HTMLButtonElement>) {
    if (!canManage || !child || saving || panel?.busy) return;
    const trigger = point?.anchor;
    // 确认期间另一窗口可能删除这一行。卸载后无法再从入口找到原来的列表。
    const fallbackFocus = trigger && listFallback(trigger);
    trigger?.focus({ preventScroll: true });
    if (remove) {
      if (
        !(await confirmAction({
          title: t("删除子话题？"),
          message: (
            <>
              <strong>
                # {room.name} / {name}
              </strong>
              {"\n"}
              {t("此子话题的消息、任务记录和附件将永久删除。房间和其他会话保留。")}
            </>
          ),
          confirmLabel: t("删除子话题"),
          danger: true,
          fallbackFocus,
          ...(click ? { openingClick: click } : {}),
        }))
      )
        return;
    } else if (panel) {
      panel.toggle();
      return;
    }
    setSaving(true);
    try {
      await directory.write(
        remove
          ? { id: item.id, confirm: true, latestSeq: item.latestSeq }
          : { id: item.id, archived: !item.archived },
      );
    } catch (error) {
      await confirmAction({
        title: t("会话保存失败"),
        message: error instanceof Error ? error.message : String(error),
        confirmLabel: t("知道了"),
        acknowledge: true,
        fallbackFocus,
      });
    } finally {
      setSaving(false);
    }
  }

  function openRename() {
    if (!canManage || !child || saving || panel?.busy) return;
    const trigger = point?.anchor;
    const fallback = trigger && listFallback(trigger);
    trigger?.focus({ preventScroll: true });
    onRename({ item, ...(trigger ? { trigger } : {}), fallback });
  }

  function actions(): ContextMenuItem[] {
    const items: ContextMenuItem[] = [
      { label: t("打开"), onSelect: () => directory.select(item.id) },
    ];
    if (!item.archived)
      items.push({
        label: pinned ? t("取消置顶") : t("置顶"),
        onSelect: () => directory.pin(item.id),
      });
    if (canManage) {
      const busy = saving || !!panel?.busy;
      items.push(
        { label: t("重命名…"), disabled: busy, onSelect: () => openRename() },
        { label: toggleLabel, disabled: busy, onSelect: () => void change(false) },
        "separator",
        {
          label: t("删除子话题"),
          danger: true,
          disabled: busy || !!state?.busy,
          ...(state?.busy ? { hint: t("有未完成任务") } : {}),
          onSelect: (click) => void change(true, click),
        },
      );
    }
    return items;
  }

  return (
    <div ref={entry} className="session-entry" onContextMenu={(event) => openMenu(event)}>
      <Pressable
        className="session-row"
        aria-current={selected}
        onClick={() => directory.select(item.id)}
      >
        <Tooltip content={name} overflowOnly>
          <span className="session-name">{name}</span>
        </Tooltip>
        {pinned && <PinGlyph />}
        {state && (
          <span className="session-status" data-priority={state.priority}>
            {state.label}
          </span>
        )}
        {unread && <span className="room-unread" role="img" aria-label={t("未读")} />}
      </Pressable>
      {child && panel && canManage && (
        <Button
          variant="ghost"
          disabled={!!panel.busy || saving}
          loading={panel.busy === item.id}
          onClick={panel.toggle}
        >
          {toggleLabel}
        </Button>
      )}
      {child && (
        <IconButton
          className="session-more"
          size={panel ? "md" : "sm"}
          label={t("子话题「{0}」的更多操作", { 0: name })}
          tooltip={false}
          aria-haspopup="menu"
          aria-expanded={!!point?.onTriggerExpanded}
          onClick={(event) => openMenu(event, event.currentTarget)}
        >
          <Icon name="more" size={16} />
        </IconButton>
      )}
      {point && (
        <ContextMenu
          menu={{ ...point, title: name, items: actions() }}
          onClose={() => setPoint(undefined)}
        />
      )}
    </div>
  );
}

export function SessionBranch({ directory, open }: { directory: SessionDirectory; open: Open }) {
  const { room, current, pins } = directory;
  const { renaming, setRenaming, closeRename } = useSessionRename();
  const duplicates = duplicateTitles(room);
  const entries = sorted(
    (room.sessions ?? []).filter((item) => !item.archived || item.id === current),
    pins,
  );
  const rows = entries.slice(0, 4);
  const active = entries.find((item) => item.id === current);
  if (active && !rows.includes(active)) rows[rows.length - 1] = active;
  return (
    <>
      <div
        className="session-branch"
        onKeyDown={(event) => {
          if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown"))
            event.stopPropagation();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {rows.map((item) => (
          <SessionRow
            key={item.id}
            item={item}
            directory={directory}
            duplicate={duplicates.has(title(item))}
            onRename={setRenaming}
          />
        ))}
        <Button size="sm" variant="ghost" onClick={(event) => open(event.currentTarget)}>
          {t("查看全部会话")}
        </Button>
      </div>
      {renaming &&
        createPortal(
          <SessionRenameDialog
            key={renaming.item.id}
            target={renaming}
            directory={directory}
            onClose={() => closeRename(renaming)}
          />,
          document.body,
        )}
    </>
  );
}

export type SessionPanel = {
  roomId: string;
  create?: boolean;
  archived?: boolean;
  source?: ChatMessage;
  trigger?: HTMLElement;
  fallback?: HTMLElement | null | undefined;
};

export function SessionDialog({
  panel,
  directory,
  close,
}: {
  panel: SessionPanel;
  directory: SessionDirectory;
  close: () => void;
}) {
  const { room, pins } = directory;
  const duplicates = duplicateTitles(room);
  const [creating, setCreating] = useState(!!panel.create);
  const [archived, setArchived] = useState(!!panel.archived);
  const [query, setQuery] = useState("");
  const [name, setName] = useState(
    () => panel.source?.content.replace(/\s+/g, " ").trim().slice(0, 60) ?? "",
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const { renaming, setRenaming, closeRename } = useSessionRename(() => input.current);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    if (creating) input.current?.select();
  }, [creating]);
  const main: RoomSession = {
    id: "main",
    title: "",
    archived: false,
    firstSeq: 0,
    latestSeq: room.latestSeq,
    unreadSeq: room.unreadSeq ?? room.latestSeq,
  };
  const matches = sorted(
    (room.sessions?.length ? room.sessions : [main]).filter(
      (item) =>
        item.archived === archived &&
        title(item).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
    ),
    pins,
  );
  async function write(item?: RoomSession) {
    if (busy || (!item && !name.trim())) return;
    setBusy(item?.id ?? "create");
    setError(undefined);
    try {
      const id = await directory.write(
        item
          ? { id: item.id, archived: !item.archived }
          : { title: name.trim(), sourceMessageId: panel.source?.id },
      );
      if (!alive.current) return;
      if (!item || item.archived) directory.select(id);
      else input.current?.focus({ preventScroll: true });
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : t("会话保存失败"));
    } finally {
      if (alive.current) setBusy(undefined);
    }
  }
  const search = t("搜索会话");
  return (
    <>
      <AppDialog
        size="sm"
        className="session-dialog"
        initialFocus={input}
        tabThroughButtons
        onClose={close}
        title={creating ? t("新建子会话") : t("{0} 的会话", { 0: room.name })}
        tools={
          !creating && (
            <IconButton
              label={t("新建子会话")}
              onClick={() => {
                setError(undefined);
                setCreating(true);
              }}
            >
              <Icon name="plus" size={18} />
            </IconButton>
          )
        }
        toolbar={
          !creating && (
            <>
              <Input
                ref={input}
                type="search"
                value={query}
                prefix={<Icon name="search" size={15} />}
                placeholder={search}
                aria-label={search}
                onChange={(event) => setQuery(event.target.value)}
                onClear={() => setQuery("")}
              />
              <Button
                variant="ghost"
                aria-pressed={archived}
                onClick={() => {
                  setArchived(!archived);
                  setError(undefined);
                }}
              >
                {archived ? t("返回会话") : t("已归档")}
              </Button>
            </>
          )
        }
        footer={
          creating && (
            <div className="dialog-actions">
              <Button onClick={close}>{t("取消")}</Button>
              <Tooltip content={!name.trim() ? t("请输入会话名称") : undefined}>
                <Button
                  variant="primary"
                  type="submit"
                  form="session-create"
                  disabled={!name.trim() || !directory.canCreate}
                  loading={busy === "create"}
                >
                  {t("创建")}
                </Button>
              </Tooltip>
            </div>
          )
        }
      >
        {error && (
          <div role="alert" className="session-error">
            {error}
          </div>
        )}
        {creating ? (
          <form
            id="session-create"
            onSubmit={(event) => {
              event.preventDefault();
              void write();
            }}
          >
            <Input
              ref={input}
              value={name}
              maxLength={80}
              placeholder={t("会话名称")}
              aria-label={t("会话名称")}
              onChange={(event) => setName(event.target.value)}
            />
            <p className="session-note">
              {panel.source
                ? t("继续讨论 #{0}，仅带入这条消息。", { 0: panel.source.seq })
                : t("共享房间成员和工作区，Agent 单独记住这里的对话。")}
            </p>
          </form>
        ) : matches.length ? (
          matches.map((item) => (
            <SessionRow
              key={item.id}
              directory={directory}
              item={item}
              duplicate={duplicates.has(title(item))}
              panel={{ busy, toggle: () => void write(item) }}
              onRename={setRenaming}
            />
          ))
        ) : (
          <p className="session-note">{query ? t("没有匹配的会话") : t("没有已归档的会话")}</p>
        )}
      </AppDialog>
      {renaming && (
        <SessionRenameDialog
          key={renaming.item.id}
          target={renaming}
          directory={directory}
          onClose={() => closeRename(renaming)}
        />
      )}
    </>
  );
}

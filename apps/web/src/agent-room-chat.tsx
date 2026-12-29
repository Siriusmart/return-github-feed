import {
  useCallback,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { ChatMessage, Participant } from "@superhive/protocol";
import { plainPreview } from "./activity";
import { automaticLook } from "./agent-room-looks";
import { DeskPortrait } from "./agent-room-members";
import { AppDialog } from "./app-dialog";
import { Icon } from "./app-icons";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { Button, IconButton } from "./button";
import { returnFocus } from "./focus-return";
import { getLocale, t } from "./i18n";
import { stripLeadingQuote } from "./message-quote";
import { messageTimeLabel, useTimeOptions } from "./message-time";
import { Pressable } from "./pressable";
import { isUnknownMessageKind } from "./remote-content";
import { messageBodyContent } from "./server-text";
import type { JumpDialog } from "./use-message-timeline";

const hiddenKey = "superhive.studio.chat.hidden";
function defaultOpen() {
  try {
    return sessionStorage.getItem(hiddenKey) !== "1";
  } catch {
    return true;
  }
}

// 用工作室实际可用尺寸。展开输入框或侧边预览时不挤掉工位，也不自动弹出对话框。
export function useStudioChat(scope: string) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [wide, setWide] = useState(false);
  const [shown, setShown] = useState(defaultOpen);
  const [popup, setPopup] = useState(false);
  const open = wide ? shown : popup;
  useLayoutEffect(() => {
    const room = toggle.current?.closest(".agent-room");
    if (!room) return;
    const measure = () => {
      const next = room.clientWidth >= 960 && room.clientHeight >= 350;
      if (!next && room.querySelector(".studio-chat")?.contains(document.activeElement))
        returnFocus(toggle.current);
      setWide(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(room);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => setPopup(false), [wide, scope]);
  function show(next: boolean) {
    if (wide) {
      setShown(next);
      try {
        sessionStorage.setItem(hiddenKey, next ? "0" : "1");
      } catch {
        /* 私密模式仍可切换 */
      }
    } else setPopup(next);
    if (!next) returnFocus(toggle.current);
  }
  const title = t("房间对话");
  return {
    open,
    wide,
    close: () => show(false),
    trigger: (
      <IconButton
        ref={toggle}
        size="sm"
        className="studio-chat-toggle"
        aria-expanded={open}
        aria-haspopup={wide ? undefined : "dialog"}
        label={open ? t("收起房间对话") : t("展开房间对话")}
        onClick={() => show(!open)}
      >
        <Icon name="message" size={16} />
      </IconButton>
    ),
    title,
  };
}

type Scope = { roomId: string; sessionId?: string; messages: readonly ChatMessage[] };
// 只摘要当前话题已加载的公开发言，不另拉历史，不把系统代发、工具放行等当作成员聊天。
export function chatWindow({ roomId, sessionId, messages }: Scope) {
  const rows: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && rows.length < 60; i--) {
    const m = messages[i]!;
    if (m.roomId !== roomId || m.sessionId !== sessionId) continue;
    if (m.kind === "topic") break;
    if (m.deletedAt || m.withdrawn || m.approval || isUnknownMessageKind(m)) continue;
    if (m.kind && m.kind !== "progress" && m.kind !== "question") continue;
    rows.push(m);
  }
  return rows.reverse();
}

type Props = Scope & {
  participants: readonly Participant[];
  username: string;
  atlas?: string | undefined;
  choices: ReadonlyMap<string, number>;
  onLocate: (target: { messageId: string; messageSeq: number }, dialog: JumpDialog) => void;
  chat: ReturnType<typeof useStudioChat>;
};

function preview(m: ChatMessage) {
  const raw = stripLeadingQuote(messageBodyContent(m));
  const body = plainPreview(raw.slice(0, 1200)).replace(/\s+/g, " ").trim();
  if (body) return body.length > 220 ? body.slice(0, 220) + "…" : body;
  return m.attachments?.[0]?.name || (m.attachmentsCleared ? t("附件") : t("查看消息"));
}

type ItemProps = {
  message: ChatMessage;
  text: string;
  stamp: string;
  self: boolean;
  look?: number | undefined;
  atlas?: string | undefined;
  active: boolean;
  onSelect: (m: ChatMessage) => void;
};
const ChatItem = memo(function ChatItem({
  message: m,
  text,
  stamp,
  self,
  look,
  atlas,
  active,
  onSelect,
}: ItemProps) {
  const human = m.senderType === "human";
  return (
    <Pressable
      className="studio-chat-item"
      data-message-id={m.id}
      data-self={self || undefined}
      data-human={human || undefined}
      tabIndex={active ? 0 : -1}
      onClick={() => onSelect(m)}
    >
      <span
        className="studio-chat-face"
        style={human ? avatarHueStyle(m.senderName) : undefined}
        aria-hidden="true"
      >
        {atlas && look !== undefined ? (
          <DeskPortrait atlas={atlas} row={look} />
        ) : (
          <AvatarGlyph type={m.senderType} name={m.senderName} />
        )}
      </span>
      <span className="studio-chat-copy">
        <span className="studio-chat-byline">
          <bdi>{m.senderName}</bdi>
          {m.kind && <span>{m.kind === "progress" ? t("进展") : t("提问")}</span>}
          <time dateTime={m.createdAt}>{stamp}</time>
        </span>
        <span className="studio-chat-text" dir="auto">
          <span>
            {Boolean(m.attachments?.length) && <Icon name="paperclip" size={13} />}
            {text}
          </span>
        </span>
      </span>
    </Pressable>
  );
});

// 记住正在读的那一行。历史补页、撤回和满窗换行不应把人拉回末尾。
function useChatScroll(rows: readonly ChatMessage[]) {
  const list = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<number>();
  const anchor = useRef<{ id: string; top: number } | undefined>(undefined);
  const previousLatest = useRef(rows.at(-1)?.seq);
  function follow() {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
    anchor.current = undefined;
    setReading(undefined);
  }
  function remember() {
    const el = list.current;
    if (!el) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= 5) {
      setReading(undefined);
      anchor.current = undefined;
      return;
    }
    const top = el.getBoundingClientRect().top;
    for (const node of el.children) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top) {
        anchor.current = { id: (node as HTMLElement).dataset.messageId!, top: rect.top - top };
        break;
      }
    }
    const through = previousLatest.current;
    setReading((prev) => prev ?? through);
  }
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    function align() {
      if (!el) return;
      const held = anchor.current;
      if (!held) {
        el.scrollTop = el.scrollHeight;
        // 连续来信不能把仍可用回车打开的焦点行推到视口上方。
        const focused = document.activeElement;
        if (focused?.parentElement === el) {
          const gap = focused.getBoundingClientRect().top - el.getBoundingClientRect().top;
          if (gap < 0) {
            el.scrollTop += gap - 8;
            remember();
          }
        }
        return;
      }
      const i = rows.findIndex((m) => m.id === held.id);
      const node = el.children[i];
      if (node)
        el.scrollTop +=
          node.getBoundingClientRect().top - el.getBoundingClientRect().top - held.top;
      remember();
    }
    align();
    // 对齐时为了保留焦点而停止跟随，本批来信也应计数。手动上翻则从本批之后计数。
    previousLatest.current = rows.at(-1)?.seq;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(align);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rows]);
  return { list, remember, follow, reading };
}

function ChatFeed({
  rows,
  participants,
  username,
  choices,
  atlas,
  onLocate,
}: Omit<Props, "chat" | "messages" | "roomId" | "sessionId"> & { rows: ChatMessage[] }) {
  const { list, remember, follow, reading } = useChatScroll(rows);
  const [cursor, setCursor] = useState<string>();
  const focused = useRef<HTMLElement | null>(null);
  const options = useTimeOptions();
  const locale = getLocale();
  const items = useMemo(
    () =>
      rows.map((m) => ({
        message: m,
        text: preview(m),
        stamp: messageTimeLabel(m.createdAt, options),
      })),
    [rows, options, locale],
  );
  const looks = useMemo(
    () =>
      new Map(
        participants
          .filter((p) => p.type === "agent" && !p.hidden)
          .map((p) => [p.id, choices.get(p.id) ?? automaticLook(p)]),
      ),
    [participants, choices],
  );
  const active = cursor && rows.some((m) => m.id === cursor) ? cursor : rows.at(-1)?.id;
  const lookup = useRef<AbortController | undefined>(undefined);
  const [error, setError] = useState("");
  useLayoutEffect(() => () => lookup.current?.abort(), []);
  useLayoutEffect(() => {
    if (
      focused.current &&
      !focused.current.isConnected &&
      document.activeElement === document.body
    ) {
      focused.current = null;
      returnFocus(
        list.current
          ?.closest(".studio-chat,.studio-chat-dialog")
          ?.querySelector<HTMLButtonElement>(".studio-chat-collapse,.app-dialog-close"),
      );
    }
  }, [rows, reading]);
  const select = useCallback(
    (m: ChatMessage) => {
      lookup.current?.abort();
      const controller = new AbortController();
      lookup.current = controller;
      setError("");
      onLocate(
        { messageId: m.id, messageSeq: m.seq },
        {
          signal: controller.signal,
          onError: (reason) => {
            if (!controller.signal.aborted) setError(reason);
          },
        },
      );
    },
    [onLocate],
  );
  function focus(index: number) {
    const el = list.current;
    const row = el?.children[index] as HTMLElement | undefined;
    if (!el || !row) return;
    row.focus({ preventScroll: true });
    // 末行可见时底下还可能有留白。键盘和「回到最新消息」都要明确恢复跟随。
    if (index === rows.length - 1) return follow();
    const area = el.getBoundingClientRect(),
      rect = row.getBoundingClientRect();
    // 焦点短线在行底，避开列表底部渐隐区。
    const bottom = area.bottom - (parseFloat(getComputedStyle(el).paddingBottom) || 0);
    if (rect.top < area.top) el.scrollTop += rect.top - area.top;
    else if (rect.bottom > bottom) el.scrollTop += rect.bottom - bottom;
  }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const current = rows.findIndex((m) => m.id === (e.target as HTMLElement).dataset.messageId);
    const index =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? rows.length - 1
          : e.key === "ArrowUp"
            ? current - 1
            : e.key === "ArrowDown"
              ? Math.min(current + 1, rows.length - 1)
              : undefined;
    if (index === undefined) return;
    e.preventDefault();
    focus(index);
  }
  const count = reading === undefined ? 0 : rows.filter((m) => m.seq > reading).length;
  return (
    <>
      {!rows.length && <p className="studio-chat-empty">{t("还没有公开发言")}</p>}
      <div
        hidden={!rows.length}
        className="studio-chat-list"
        ref={list}
        onScroll={remember}
        onKeyDown={navigate}
        onFocus={(e) => {
          focused.current = e.target;
          setCursor(e.target.dataset.messageId);
        }}
        onBlur={(e) => {
          if (e.target.isConnected) focused.current = null;
        }}
      >
        {items.map((item) => (
          <ChatItem
            key={item.message.id}
            {...item}
            onSelect={select}
            active={item.message.id === active}
            self={item.message.senderType === "human" && item.message.senderName === username}
            look={looks.get(item.message.senderId)}
            atlas={atlas}
          />
        ))}
      </div>
      {reading !== undefined && (
        <Button
          variant="secondary"
          size="sm"
          className="studio-chat-latest"
          onFocus={(e) => {
            focused.current = e.currentTarget;
          }}
          onBlur={(e) => {
            if (e.target.isConnected) focused.current = null;
          }}
          onClick={() => focus(rows.length - 1)}
        >
          {count ? t("↓ {0} 条新消息", { 0: count }) : t("回到最新消息")}
        </Button>
      )}
      {error && (
        <span className="studio-chat-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

export function StudioChat({ chat, roomId, sessionId, messages, ...other }: Props) {
  const rows = useMemo(
    () => chatWindow({ messages, roomId, sessionId }),
    [roomId, sessionId, messages],
  );
  const heading = (
    <>
      <Icon name="message" size={17} />
      <h2>{chat.title}</h2>
    </>
  );
  const feed = <ChatFeed rows={rows} {...other} />;
  if (!chat.wide)
    return createPortal(
      <AppDialog
        size="sm"
        title={chat.title}
        className="studio-chat-dialog"
        header={heading}
        onClose={chat.close}
        tabThroughButtons
      >
        {feed}
      </AppDialog>,
      document.body,
    );
  return (
    <aside
      className="studio-chat"
      aria-label={chat.title}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          chat.close();
        }
      }}
    >
      <header>
        {heading}
        <IconButton
          size="sm"
          label={t("收起房间对话")}
          className="studio-chat-collapse"
          onClick={chat.close}
        >
          <Icon name="minus" size={16} />
        </IconButton>
      </header>
      {feed}
    </aside>
  );
}

import {
  useCallback,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { ChatMessage, Participant } from "@superhive/protocol";
import { plainPreview } from "./activity";
import { ChatBody } from "./agent-room-chat-body";
import { DockGrips, restoreDockSize } from "./agent-room-dock";
import { automaticLook } from "./agent-room-looks";
import { DeskPortrait } from "./agent-room-members";
import { AppDialog } from "./app-dialog";
import { Icon } from "./app-icons";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { Button, IconButton } from "./button";
import { returnFocus } from "./focus-return";
import { getLocale, t } from "./i18n";
import { messageTimeLabel, useTimeOptions } from "./message-time";
import { Pressable } from "./pressable";
import { isUnknownMessageKind } from "./remote-content";
import { keepShown, shownShare } from "./row-in-view";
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

// 房间够大时，对话停靠在左下角，输入框是它的最后一行。放不下时改用按钮打开弹窗。
export function useStudioChat(scope: string, roomRef: RefObject<HTMLElement | null>) {
  const toggle = useRef<HTMLButtonElement>(null);
  const fold = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const [wide, setWide] = useState(false);
  const [shown, setShown] = useState(defaultOpen);
  const [popup, setPopup] = useState(false);
  const open = wide ? shown : popup;
  useLayoutEffect(() => {
    const room = roomRef.current;
    if (!room) return;
    // 停靠后不再单独给输入栏留一行。量外层，前后两种布局得到同一个高度。
    const stage = room.closest(".chat-views") ?? room;
    const measure = () => {
      const next = stage.clientWidth >= 960 && stage.clientHeight >= 400;
      // 换布局会卸掉现在这一套按钮和列表。焦点在里面时，交给另一套里同样作用的按钮。
      const leaving = next
        ? [toggle.current, document.querySelector(".studio-chat-dialog")]
        : [room.querySelector(".office-dock")];
      if (leaving.some((el) => el?.contains(document.activeElement))) refocus.current = true;
      setWide(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [roomRef]);
  useLayoutEffect(() => setPopup(false), [wide, scope]);
  useLayoutEffect(() => {
    if (refocus.current) returnFocus(wide ? fold.current : toggle.current);
    refocus.current = false;
  }, [wide]);
  function show(next: boolean) {
    if (wide) {
      setShown(next);
      try {
        sessionStorage.setItem(hiddenKey, next ? "0" : "1");
      } catch {
        /* 私密模式仍可切换 */
      }
      return;
    }
    setPopup(next);
    if (!next) returnFocus(toggle.current);
  }
  const title = t("房间对话");
  return {
    open,
    wide,
    show,
    close: () => show(false),
    // 停靠时窗口一直在左下角，收起和展开都在它的标题上。
    trigger: !wide && (
      <IconButton
        ref={toggle}
        size="sm"
        className="studio-chat-toggle"
        aria-expanded={open}
        aria-haspopup="dialog"
        label={open ? t("收起房间对话") : t("展开房间对话")}
        onClick={() => show(!open)}
      >
        <Icon name="message" size={16} />
      </IconButton>
    ),
    fold,
    title,
  };
}

type Scope = { roomId: string; sessionId?: string; messages: readonly ChatMessage[] };
// 只展示当前话题已加载的公开发言，不另拉历史，不把系统代发、工具放行等当作成员聊天。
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
          {text && <ChatBody text={text} />}
          {m.attachments?.map((file) => (
            <span key={file.id} className="studio-chat-file">
              <Icon name="paperclip" size={13} />
              {file.name}
            </span>
          ))}
          {!text && !m.attachments?.length && (m.attachmentsCleared ? t("附件") : t("查看消息"))}
        </span>
      </span>
    </Pressable>
  );
});

// 留出列表两端渐隐区，供键盘翻页、定位和新消息跟随共用。
function measureRow(list: HTMLElement, row: Element) {
  const area = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  const inset = parseFloat(getComputedStyle(list).paddingBottom) || 0;
  const height = area.height - 2 * inset;
  const end = rect.bottom - area.bottom + inset;
  return {
    start: rect.top - area.top - inset,
    end,
    height,
    tall: rect.height > height,
    // 跨屏发言至少留出末尾两三行，避免仍可按回车的焦点行完全离开视口。
    tailGap: height + end - Math.min(72, height),
  };
}

type Layout = {
  width: number;
  height: number;
  scrollTop: number;
  rows: { node: Element; top: number; height: number }[];
};

// 每次排好后记下各行的位置。再有变化时，用当时的滚动位置推出刚才看到的是哪几行、露出多少。
// 滚动事件晚一帧才到，不能靠它记，拖快了会把已经挤出去的样子当成人自己滚的。
function useChatScroll(rows: readonly ChatMessage[]) {
  const list = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<number>();
  const following = useRef(true);
  const layout = useRef<Layout>(undefined);
  const previousLatest = useRef(rows.at(-1)?.seq);
  function mark(el: HTMLElement) {
    const { scrollTop } = el;
    const origin = el.getBoundingClientRect().top - scrollTop;
    layout.current = {
      width: el.clientWidth,
      height: el.clientHeight,
      scrollTop,
      rows: Array.from(el.children, (node) => {
        const { top, height } = node.getBoundingClientRect();
        return { node, top: top - origin, height };
      }),
    };
  }
  // 停在末尾就继续跟随，离开末尾就从这里开始数新消息。
  function settle(el: HTMLElement) {
    const end = el.scrollHeight - el.clientHeight - el.scrollTop <= 5;
    const through = previousLatest.current;
    following.current = end;
    setReading((prev) => (end ? undefined : (prev ?? through)));
    mark(el);
  }
  function follow() {
    const el = list.current;
    following.current = true;
    setReading(undefined);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    mark(el);
  }
  function scrolled() {
    const el = list.current;
    const old = layout.current;
    if (!el || !old) return;
    // 尺寸变了随后会重新对齐。跟随时位置没动，就是刚才对齐引起的，都不是人在往上翻。
    if (el.clientWidth !== old.width || el.clientHeight !== old.height) return;
    if (following.current && Math.abs(el.scrollTop - old.scrollTop) < 1) return;
    settle(el);
  }
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    function align() {
      if (!el) return;
      const old = layout.current;
      const focused = document.activeElement;
      if (following.current || !old) {
        el.scrollTop = el.scrollHeight;
        // 连续来信不能把仍可用回车打开的焦点行推到视口上方。
        if (focused?.parentElement === el && focused.nextElementSibling) {
          // 焦点行单独放得下，也可能和下一条放不下。此时保留末段，让下一条仍能跟进来。
          const { start, tailGap, height } = measureRow(el, focused);
          const pairHeight =
            focused.nextElementSibling.getBoundingClientRect().bottom -
            focused.getBoundingClientRect().top;
          const gap = pairHeight > height ? Math.max(start, tailGap) : start;
          if (gap < -0.5) {
            el.scrollTop += gap;
            settle(el);
            return;
          }
        }
        mark(el);
        return;
      }
      // 列表变高或内容变短时，浏览器会先把滚动位置收到最底，那不是人滚的。
      const clamped =
        el.scrollTop < old.scrollTop && el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
      const from = clamped ? old.scrollTop : el.scrollTop;
      // 满 60 条时首条会被挤出，也可能被撤回。按顺序由下一条可见的接替。
      const seen = old.rows.filter(
        ({ top, height }) => top + height > from && top < from + old.height,
      );
      const anchor = seen.find(({ node }) => node.parentElement === el);
      if (anchor) {
        const { top, height } = anchor.node.getBoundingClientRect();
        const offset = anchor.top - from;
        // 已经滚过一截的长文，换行变了就按比例留在原来读到的地方。
        const kept = offset < 0 && anchor.height ? (offset * height) / anchor.height : offset;
        el.scrollTop += top - el.getBoundingClientRect().top - kept;
      } else el.scrollTop = 0;
      // 调整窗口时，原来看得见的选中行不能因此少露，按回车仍会打开它。来信不挪正在读的位置。
      const row = seen.find(({ node }) => node === focused);
      if (row && (el.clientWidth !== old.width || el.clientHeight !== old.height)) {
        const spot = measureRow(el, row.node);
        const inset = (el.clientHeight - spot.height) / 2;
        const start = row.top - from - inset;
        const height = old.height - 2 * inset;
        const share = shownShare({ start, end: start + row.height - height, height });
        el.scrollTop += keepShown(spot, share);
      }
      settle(el);
    }
    align();
    // 对齐时为了保留焦点而停止跟随，本批来信也应计数。手动上翻则从本批之后计数。
    previousLatest.current = rows.at(-1)?.seq;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(align);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rows]);
  // 离开末尾会多出「回到最新消息」，列表随之矮一截。这不算调整窗口，停在刚滚到的地方。
  useLayoutEffect(() => {
    if (list.current && !following.current) mark(list.current);
  }, [reading]);
  return { list, scrolled, settle, follow, reading };
}

function ChatFeed({
  rows,
  participants,
  username,
  choices,
  atlas,
  onLocate,
}: Omit<Props, "chat" | "messages" | "roomId" | "sessionId"> & { rows: ChatMessage[] }) {
  const { list, scrolled, settle, follow, reading } = useChatScroll(rows);
  const [cursor, setCursor] = useState<string>();
  const focused = useRef<HTMLElement | null>(null);
  const options = useTimeOptions();
  const locale = getLocale();
  const items = useMemo(
    () =>
      rows.map((m) => ({
        message: m,
        text: messageBodyContent(m).trimEnd(),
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
  function focus(index: number, key: string) {
    const el = list.current;
    const row = el?.children[index] as HTMLElement | undefined;
    if (!el || !row) return;
    row.focus({ preventScroll: true });
    if (key === "End") return follow();
    const { start, end, tailGap, tall } = measureRow(el, row);
    if (key === "Home") el.scrollTop = 0;
    else if (tall) {
      // 往下读从开头进入，往上读时若末段已经可见则保留当前位置。
      if (key === "ArrowDown") el.scrollTop += start;
      else if (end > 0 || tailGap < 0) el.scrollTop += end;
    } else if (index === rows.length - 1) follow();
    else if (start < 0) el.scrollTop += start;
    else if (end > 0) el.scrollTop += end;
    settle(el);
  }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const current = rows.findIndex((m) => m.id === (e.target as HTMLElement).dataset.messageId);
    // 先在超长消息内翻页，相邻两屏留出几行重叠，读完再切换到下一条。
    if (!["Home", "End", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    if (e.key === "Home") return focus(0, "Home");
    if (e.key === "End") return focus(rows.length - 1, "End");
    const step = e.key === "ArrowDown" ? 1 : -1;
    if (current >= 0) {
      const el = e.currentTarget;
      const { start, end, height, tall } = measureRow(el, el.children[current]!);
      const remaining = step > 0 ? end : -start;
      if (tall && remaining > 0.5) {
        el.scrollTop += step * Math.min(remaining, height * 0.8);
        return settle(el);
      }
    }
    if (current + step === rows.length) return follow();
    focus(current + step, e.key);
  }
  const count = reading === undefined ? 0 : rows.filter((m) => m.seq > reading).length;
  return (
    <>
      {!rows.length && <p className="studio-chat-empty">{t("还没有公开发言")}</p>}
      <div
        hidden={!rows.length}
        className="studio-chat-list"
        ref={list}
        onScroll={scrolled}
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
          onClick={() => focus(rows.length - 1, "End")}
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
  const { fold } = chat;
  const dock = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (chat.wide && dock.current) restoreDockSize(dock.current);
  }, [chat.wide]);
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
  const feed = (
    <ChatFeed
      rows={rows}
      {...other}
      onLocate={
        chat.wide
          ? other.onLocate
          : (target, dialog) => other.onLocate(target, { ...dialog, onLocated: chat.close })
      }
    />
  );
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
  const last = rows.at(-1);
  return (
    <aside
      ref={dock}
      className="studio-chat"
      aria-label={chat.title}
      data-collapsed={chat.open ? undefined : ""}
      onKeyDown={(e) => {
        if (chat.open && e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          chat.close();
          returnFocus(fold.current);
        }
      }}
    >
      <header>
        {chat.open || !last ? (
          heading
        ) : (
          // 收起后留一行最新发言，不必展开也知道聊到哪了。键盘用右边的按钮展开。
          <Pressable className="studio-chat-peek" tabIndex={-1} onClick={() => chat.show(true)}>
            <Icon name="message" size={17} />
            <bdi>{last.senderName}</bdi>
            <span>{plainPreview(messageBodyContent(last)).slice(0, 160) || t("附件")}</span>
          </Pressable>
        )}
        <IconButton
          ref={fold}
          size="sm"
          aria-expanded={chat.open}
          label={chat.open ? t("收起房间对话") : t("展开房间对话")}
          className="studio-chat-collapse"
          onClick={() => chat.show(!chat.open)}
        >
          <Icon name="chevron-right" size={16} />
        </IconButton>
      </header>
      {chat.open && feed}
      {chat.open && <DockGrips />}
    </aside>
  );
}

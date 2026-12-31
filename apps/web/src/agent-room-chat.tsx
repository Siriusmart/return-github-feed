import {
  useCallback,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type WheelEvent,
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

type Position = { node: Element; top: number; height: number };
type Layout = {
  width: number;
  height: number;
  scrollTop: number;
  latest: boolean;
  rows: Position[];
  block?: Position;
};

// 宽度改变前记住正在读的段落。短段可能一直只有一行，长段却会从十行变成三行，
// 不能拿整篇的高度推算。只查跨过列表上沿的那条，按段落起点二分，避开逐段量高。
function readingBlock(row: Element, origin: number, from: number) {
  const blocks = row.querySelectorAll(".studio-chat-text :is([data-block], br, .studio-chat-file)");
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid]!.getBoundingClientRect().top - origin <= from) lo = mid + 1;
    else hi = mid;
  }
  const node = blocks[lo - 1];
  if (!node) return;
  const { top, height } = node.getBoundingClientRect();
  return { node, top: top - origin, height };
}

// 每次排好后记下各行的位置。再有变化时，用当时的滚动位置推出刚才看到的是哪几行、露出多少。
// 滚动事件晚一帧才到，不能靠它记，拖快了会把已经挤出去的样子当成人自己滚的。
function useChatScroll(rows: readonly ChatMessage[]) {
  const list = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<number>();
  const following = useRef(true);
  const layout = useRef<Layout>(undefined);
  const previousLatest = useRef(rows.at(-1)?.seq);
  // Firefox 的 wheel 可能先于默认滚动。此时写 scrollTop 会取消这次上翻，
  // 连同来信前的行位置和计数起点一起保留，等浏览器滚动后再对齐。
  const wheel = useRef<{ timer: number; align?: () => void }>(undefined);
  function clearWheel() {
    const pending = wheel.current;
    if (pending) window.clearTimeout(pending.timer);
    wheel.current = undefined;
    return pending?.align;
  }
  useLayoutEffect(
    () => () => {
      clearWheel();
    },
    [],
  );
  function onWheel(e: WheelEvent<HTMLDivElement>) {
    if (e.deltaY >= 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
    if (!following.current || wheel.current || e.currentTarget.scrollTop <= 5) return;
    // 正常由 scroll 立即接手，繁忙时它可能晚于两次绘制。只给没有产生位移的滚轮留个兜底。
    wheel.current = {
      timer: window.setTimeout(() => clearWheel()?.(), 150),
    };
  }
  function mark(el: HTMLElement) {
    const { scrollTop } = el;
    const origin = el.getBoundingClientRect().top - scrollTop;
    const next: Layout = {
      width: el.clientWidth,
      height: el.clientHeight,
      scrollTop,
      latest: !!el.nextElementSibling?.matches(".studio-chat-latest"),
      rows: Array.from(el.children, (node) => {
        const { top, height } = node.getBoundingClientRect();
        return { node, top: top - origin, height };
      }),
    };
    if (!following.current) {
      const row = next.rows.find(({ top, height }) => top < scrollTop && top + height > scrollTop);
      if (row) next.block = readingBlock(row.node, origin, scrollTop);
    }
    layout.current = next;
  }
  // 停在末尾就继续跟随，离开末尾就从这里开始数新消息。
  function settle(el: HTMLElement, through = previousLatest.current) {
    const end = el.scrollHeight - el.clientHeight - el.scrollTop <= 5;
    following.current = end;
    setReading((prev) => (end ? undefined : (prev ?? through)));
    mark(el);
  }
  function follow() {
    const el = list.current;
    clearWheel();
    previousLatest.current = rows.at(-1)?.seq;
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
    if (wheel.current && el.scrollTop >= old.scrollTop - 5) return;
    const deferred = clearWheel();
    if (deferred) return deferred();
    settle(el);
  }
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    function align() {
      if (!el) return;
      const old = layout.current;
      const focused = document.activeElement;
      // 第一次上翻的 scroll 事件可能比来信晚。先看实际位置，排除浏览器在内容
      // 变短或窗口变高时自动收到底部的情况。
      const clamped =
        old &&
        el.scrollTop < old.scrollTop &&
        el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
      const movedUp = old && !clamped && el.scrollTop < old.scrollTop - 5;
      if (!old || (following.current && !movedUp)) {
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
      const from = clamped ? old.scrollTop : el.scrollTop;
      // 满 60 条时首条会被挤出，也可能被撤回。按顺序由下一条可见的接替。
      const seen = old.rows.filter(
        ({ top, height }) => top + height > from && top < from + old.height,
      );
      const anchor = seen.find(({ node }) => node.parentElement === el);
      if (anchor) {
        const block = old.block;
        const point =
          block && anchor.node.contains(block.node) && Math.abs(from - old.scrollTop) < 1
            ? block
            : anchor;
        const { top, height } = point.node.getBoundingClientRect();
        const offset = point.top - from;
        // 段间的空白不会跟着文字换行一起缩放。
        const inside = Math.min(-offset, point.height);
        const kept = inside > 0 ? offset + inside * (1 - height / point.height) : offset;
        el.scrollTop += top - el.getBoundingClientRect().top - kept;
      } else {
        // 唯一可见的长文撤回时，从紧邻的下一条继续。后面没有消息就留在末尾。
        const next = old.rows.find(
          ({ node, top }) => top >= from + old.height && node.parentElement === el,
        );
        if (next) el.scrollTop += measureRow(el, next.node).start;
        else el.scrollTop = el.scrollHeight;
      }
      // 调整窗口时，原来看得见的选中行不能因此少露，按回车仍会打开它。来信不挪正在读的位置。
      const row = seen.find(({ node }) => node === focused);
      const latestAppeared = !old.latest && el.nextElementSibling?.matches(".studio-chat-latest");
      if (
        row &&
        (el.clientWidth !== old.width || (!latestAppeared && el.clientHeight !== old.height))
      ) {
        const spot = measureRow(el, row.node);
        const inset = (el.clientHeight - spot.height) / 2;
        const start = row.top - from - inset;
        const height = old.height - 2 * inset;
        const share = shownShare({ start, end: start + row.height - height, height });
        el.scrollTop += keepShown(spot, share);
      }
      settle(el);
    }
    function update() {
      if (wheel.current && following.current) {
        wheel.current.align = update;
        return;
      }
      align();
      // 对齐时才推进计数起点，等待滚轮期间的连续来信也要算上。
      previousLatest.current = rows.at(-1)?.seq;
    }
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rows]);
  // 离开末尾会多出「回到最新消息」，列表随之矮一截。这不算调整窗口，停在刚滚到的地方。
  useLayoutEffect(() => {
    if (list.current && !following.current) mark(list.current);
  }, [reading]);
  return { list, onWheel, scrolled, settle, follow, reading, previousLatest };
}

function ChatFeed({
  rows,
  participants,
  username,
  choices,
  atlas,
  onLocate,
}: Omit<Props, "chat" | "messages" | "roomId" | "sessionId"> & { rows: ChatMessage[] }) {
  const { list, onWheel, scrolled, settle, follow, reading, previousLatest } = useChatScroll(rows);
  const [cursor, setCursor] = useState<string>();
  const focused = useRef<HTMLElement | null>(null);
  const opened = useRef<{ id: string; through?: number }>(undefined);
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
      opened.current = { id: m.id, through: previousLatest.current };
      setError("");
      onLocate(
        { messageId: m.id, messageSeq: m.seq },
        {
          signal: controller.signal,
          onError: (reason) => {
            if (!controller.signal.aborted) {
              opened.current = undefined;
              setError(reason);
            }
          },
        },
      );
    },
    [onLocate, previousLatest],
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
        onWheel={onWheel}
        onScroll={scrolled}
        onKeyDown={navigate}
        onFocus={(e) => {
          focused.current = e.target;
          setCursor(e.target.dataset.messageId);
          // 详情弹窗用 preventScroll 还焦点。期间来信可能已把原行推出视口，
          // 只在回到这条消息时补滚列表，保留打开时的未读起点。
          const origin = opened.current;
          opened.current = undefined;
          if (origin && origin.id === e.target.dataset.messageId) {
            const delta = keepShown(measureRow(e.currentTarget, e.target), 1);
            if (delta) {
              e.currentTarget.scrollTop += delta;
              settle(e.currentTarget, origin.through);
            }
          }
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

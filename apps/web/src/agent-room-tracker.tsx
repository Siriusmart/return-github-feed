import { useCallback, useLayoutEffect, useRef } from "react";
import type { ChatMessage } from "@superhive/protocol";
import { plainPreview } from "./activity";
import { taskTitle } from "./activity-tasks";
import type { CompletedSeat } from "./agent-room-activity";
import { DeskPortrait } from "./agent-room-members";
import type { Seat } from "./agent-room-state";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import { stripLeadingQuote } from "./message-quote";
import { Pressable } from "./pressable";
import { keepShown, shownShare } from "./row-in-view";
import { messageBodyContent } from "./server-text";

type Props = {
  waiting: readonly Seat[];
  completed: readonly CompletedSeat[];
  seats: readonly Seat[];
  messages: ReadonlyMap<string, ChatMessage>;
  atlas?: string;
  lookFor: (agent: Seat["agent"]) => number;
  locate: (seat: Seat) => void;
  read: (seat: CompletedSeat) => void;
  inspect: (seat: Seat) => void;
};

// 每次有新步骤都会重算，长消息先截短再排版。
const preview = (message: ChatMessage | undefined) =>
  message &&
  plainPreview(stripLeadingQuote(messageBodyContent(message)).slice(0, 600)).slice(0, 120);

// 列表底边渐隐的一段，和样式里 ::after 的高度一致。
const FADE = 14;

/**
 * 停靠布局左上角的一列进展：谁在等人、谁做完了、谁在忙什么，点一行直接打开。
 * 要人处理的排在前面。同一个人正在等人时，不再按「工作中」重复列一行。
 */
export function StudioTracker(props: Props) {
  const { waiting, completed, seats, messages, atlas } = props;
  const list = useRef<HTMLElement>(null);
  // 自己说过的话最能说明进展，还没开口时写任务标题。上一个任务留下的话不算。
  const progress = ({ task, output }: Seat) => {
    if (output && task && output.createdAt >= (task.startedAt ?? task.createdAt))
      return preview(output);
    const source = task && !task.messageRecalled ? messages.get(task.messageId) : undefined;
    return source && taskTitle(messageBodyContent(source).slice(0, 2000)).title;
  };
  const asked = new Set(waiting.map((seat) => seat.agent.id));
  const row = (seat: Seat, state: string, note: string | undefined, open: () => void, key = "") => (
    <Pressable
      className="office-tracker-row"
      key={state + (key || seat.agent.id)}
      data-state={state}
      onClick={open}
    >
      <span className="avatar">
        {atlas && <DeskPortrait atlas={atlas} row={props.lookFor(seat.agent)} />}
      </span>
      <span>
        <bdi>{seat.agent.username}</bdi>
        <small>
          {state !== "working" && <Icon name={state === "done" ? "check" : "bell"} size={12} />}
          {state === "done" ? t("待查看") : seat.label}
        </small>
      </span>
      {note && <span>{note}</span>}
    </Pressable>
  );
  const rows = [
    ...waiting.map((seat) =>
      row(seat, "waiting", preview(seat.request) || progress(seat), () => props.locate(seat)),
    ),
    ...completed.map((seat) =>
      row(seat, "done", preview(seat.output), () => props.read(seat), seat.task.id),
    ),
    ...seats
      .filter((seat) => !asked.has(seat.agent.id))
      .map((seat) => row(seat, "working", progress(seat), () => props.inspect(seat))),
  ];
  const shown = rows.length > 0;
  // 键盘选中时整行滚进来。之后列表变矮，或有人做完插到上面，照原来露出那么多，自己滚走的不拉回来。
  const held = useRef<{ row: Element; top: number; size: number; height: number }>(undefined);
  const keep = useCallback((picked: boolean) => {
    const el = list.current;
    const row = document.activeElement;
    const old = held.current;
    held.current = undefined;
    if (!el || !row?.matches(".office-tracker :focus-visible")) return;
    // 露出一半时浏览器不一定会滚。
    if (picked) row.scrollIntoView?.({ block: "nearest" });
    const origin = el.getBoundingClientRect().top;
    const size = row.getBoundingClientRect().height;
    const height = el.clientHeight - FADE;
    if (!picked && old?.row === row) {
      const before = old.top - el.scrollTop;
      const start = row.getBoundingClientRect().top - origin;
      el.scrollTop += keepShown(
        { start, end: start + size - height, height },
        shownShare({ start: before, end: before + old.size - old.height, height: old.height }),
      );
    }
    const top = row.getBoundingClientRect().top - origin + el.scrollTop;
    held.current = { row, top, size, height };
  }, []);
  useLayoutEffect(() => keep(false));
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => keep(false));
    observer.observe(el);
    return () => observer.disconnect();
  }, [shown, keep]);
  if (!shown) return null;
  return (
    <section
      ref={list}
      className="office-tracker"
      aria-label={t("房间动态")}
      onFocus={() => keep(true)}
    >
      {rows}
    </section>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { agentActivity, type AgentActivityRow } from "./agent-activity";
import {
  answerAwaits,
  awaitingAnswerLabel,
  awaitingAnswerTitle,
  type AnswerAwaits,
} from "./attention";
import { Icon } from "./app-icons";
import { AvatarGlyph } from "./avatar";
import { isBlankPointerDown } from "./context-menu";
import { returnFocus } from "./focus-return";
import { t } from "./i18n";
import { Input } from "./input";
import { useLiveCards } from "./live-cards";
import { formatMemberElapsed } from "./member-badge";
import { Popover } from "./popover";
import { Pressable } from "./pressable";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { Tooltip } from "./tooltip";
import type { useMessageJump } from "./use-message-timeline";

type Jump = Pick<
  ReturnType<typeof useMessageJump>,
  "jumpToMessage" | "jumpToProcess" | "locateAttention" | "flashOrigin"
>;

/** 等你回答、等你决定的：排最前，一直露在外面，不收进「+N」 */
const needsYou = (row: AgentActivityRow) => row.state === "waiting" || row.state === "decide";

/**
 * 一行里放得下几个胶囊：全放得下就全放；放不下时末尾留出「+N」的位置，前面能放几个放几个。
 * 留 1px 余量，免得差零点几像素时每个胶囊都被挤出省略号
 */
export function fitChips(
  widths: readonly number[],
  available: number,
  moreWidth: number,
  gap: number,
): number {
  const room = available - 1;
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1);
  if (total <= room) return widths.length;
  let used = 0;
  let count = 0;
  for (const width of widths) {
    const next = used + (count ? gap : 0) + width;
    if (next + gap + moreWidth > room) break;
    used = next;
    count += 1;
  }
  return count;
}

/** 名字最少留这么宽（三四个字母加省略号）：等你处理的一行放不下时先压名字，压到这里还放不下才换行 */
export const MIN_NAME_WIDTH = 28;

/**
 * 露几个、要不要换行。widths 是每个胶囊原本的宽度，mins 是名字压到最窄时的宽度；
 * 等你处理的（前 pinned 个）一律露出来，一个都放不下时也留第一个。
 * 露出来的原样放不下（只会是等你处理的太多、或窄到一个都放不下）时先压名字，压到最窄还放不下才换行。
 * 还没排版（宽度是 0，例如藏起来的时候）就全露出来
 */
export function layoutChips({
  widths,
  mins,
  available,
  moreWidth,
  gap,
  pinned,
}: {
  widths: readonly number[];
  mins: readonly number[];
  available: number;
  moreWidth: number;
  gap: number;
  pinned: number;
}): { visible: number; wrap: boolean } {
  const count = widths.length;
  if (available <= 0) return { visible: count, wrap: false };
  const visible = Math.min(count, Math.max(fitChips(widths, available, moreWidth, gap), pinned, 1));
  const tightest =
    mins.slice(0, visible).reduce((sum, width) => sum + width, 0) +
    gap * (visible - 1) +
    (visible < count ? gap + moreWidth : 0);
  return { visible, wrap: tightest > available - 1 };
}

function ChipBody({ row, awaits }: { row: AgentActivityRow; awaits?: AnswerAwaits | undefined }) {
  const name = row.participant.username;
  return (
    <>
      {row.state === "waiting" ? (
        <Icon name="arrow-up" size={14} />
      ) : (
        <span className="mention-avatar agent" aria-hidden="true">
          <AvatarGlyph
            type="agent"
            name={name}
            provider={row.participant.provider}
            avatar={row.participant.avatar}
          />
        </span>
      )}
      <strong>{name}</strong>
      {row.state === "waiting" && (
        <span className="typing-agent-state">{awaitingAnswerLabel(awaits)}</span>
      )}
      {row.state === "decide" && <span className="typing-agent-state">{t("等你决定")}</span>}
    </>
  );
}

/** 同一 Agent 有多条待答提问时，点击才看哪些已在屏幕内，优先跳到屏幕外等同一个人回答的那条。 */
function questionTarget(
  current: Invocation,
  invocations: Iterable<Invocation>,
  list: HTMLElement | null | undefined,
  viewer: { username: string; isOwner: boolean },
): Invocation {
  if (!list) return current;
  const questions = [...invocations].filter(
    (item) =>
      item.roomId === current.roomId &&
      item.sessionId === current.sessionId &&
      item.agentId === current.agentId &&
      item.status === "waiting_human",
  );
  if (questions.length < 2) return current;
  const bounds = list.getBoundingClientRect();
  const visible = new Set<string>();
  for (const node of (list.shadowRoot ?? list).querySelectorAll<HTMLElement>(
    "[data-activity-id]",
  )) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > bounds.top && rect.top < bounds.bottom) visible.add(node.dataset.activityId!);
  }
  if (!visible.has(current.id)) return current;
  const target = answerAwaits(current, viewer);
  return (
    questions
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .find((item) => {
        if (visible.has(item.id)) return false;
        const other = answerAwaits(item, viewer);
        return target.me ? other.me : !other.me && target.name === other.name;
      }) ?? current
  );
}

/** 固定列出当前房间所有在忙的 Agent，只有宽度不够时才把放不下的收进「+N」。 */
export function RunningChips({
  messageList,
  participants,
  invocations,
  roomInvocations,
  messages,
  roomId,
  sessionId,
  username,
  isOwner,
  jump,
}: {
  messageList?: HTMLElement | null;
  participants: readonly Participant[];
  invocations: ReadonlyMap<string, Invocation>;
  roomInvocations?: ReadonlyMap<string, Invocation> | undefined;
  messages: readonly ChatMessage[];
  roomId: string;
  sessionId?: string | undefined;
  username: string;
  isOwner: boolean;
  jump: Jump;
}) {
  const { processCardOf, cardHostOf } = useLiveCards(invocations, messages, roomId);
  const rows = useMemo(
    () =>
      agentActivity(participants, invocations.values(), roomId, {
        decide: isOwner,
        sessionId,
        ...(roomInvocations ? { roomInvocations: roomInvocations.values() } : {}),
      }),
    [participants, invocations, roomInvocations, roomId, sessionId, isOwner],
  );
  const working = rows.some((row) => !needsYou(row));
  const pinned = rows.filter(needsYou).length;

  const rowRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ visible: number; wrap: boolean }>();
  const measureRef = useRef(() => {});
  measureRef.current = () => {
    const row = rowRef.current;
    const ruler = rulerRef.current;
    if (!row || !ruler) return;
    const width = (element: Element | null) => element?.getBoundingClientRect().width ?? 0;
    const label = row.querySelector(":scope > .typing-label");
    const rowGap = parseFloat(getComputedStyle(row).columnGap) || 0;
    const chips = [...ruler.querySelectorAll(":scope > .typing-agent")];
    const widths = chips.map(width);
    const next = layoutChips({
      widths,
      mins: chips.map((chip, index) => {
        const name = width(chip.querySelector("strong"));
        return widths[index]! - name + Math.min(name, MIN_NAME_WIDTH);
      }),
      available: row.clientWidth - (label ? width(label) + rowGap : 0),
      moreWidth: width(ruler.querySelector(":scope > .typing-more")),
      gap: parseFloat(getComputedStyle(ruler).columnGap) || 0,
      pinned,
    });
    setLayout((current) =>
      current?.visible === next.visible && current.wrap === next.wrap ? current : next,
    );
  };
  // 换了人、换了状态：画出来之前就量好，不先闪一下挤成一团的样子
  useLayoutEffect(() => measureRef.current(), [rows, working]);
  const shown = rows.length > 0;
  // 这一行变宽变窄（窗口、侧栏、终端面板）：跟着重新量。量宽度那排是 0×0 的，观察它不会触发，不挂
  useEffect(() => {
    if (!shown || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureRef.current());
    if (rowRef.current) observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [shown]);

  // 量出来之前（第一次画、换了人）先全露；等你处理的一律露在外面
  const visible = Math.min(rows.length, Math.max(layout?.visible ?? rows.length, pinned, 1));
  /** 点胶囊：等你回答跳到提问，等你决定跳到触发消息下带「继续」的状态条，在跑的跳到过程卡；没载入的都会先补拉 */
  const open = (row: AgentActivityRow) => {
    const invocation = row.invocation;
    if (!invocation) return;
    if (needsYou(row)) {
      const target =
        row.state === "waiting"
          ? questionTarget(invocation, invocations.values(), messageList, { username, isOwner })
          : invocation;
      jump.locateAttention(target);
      jump.flashOrigin({ invocationIds: [target.id] });
      return;
    }
    const card = processCardOf.get(invocation.id);
    if (card && jump.jumpToProcess(card, { invocationIds: [invocation.id] })) return;
    // 卡片还没挂上（触发消息在渲染窗口外或还没载入）：先跳到它挂的那条消息，卡片跟着闪
    const host = (card && cardHostOf.get(card)) ?? invocation.messageId;
    jump.flashOrigin({ invocationIds: [card ?? invocation.id, invocation.id] });
    if (messages.some((message) => message.id === host && !message.deletedAt))
      jump.jumpToMessage(host);
    else jump.locateAttention(invocation);
  };

  const hintOf = (row: AgentActivityRow, awaits: AnswerAwaits | undefined) => {
    const name = row.participant.username;
    const invocation = row.invocation;
    if (!invocation) return t("{0} 正忙，暂时没有可跳转的任务", { 0: name });
    if (row.state === "waiting")
      return t("{0}，点击跳到它的提问", { 0: awaitingAnswerTitle(name, awaits) });
    if (row.state === "decide") return t("{0} 的任务等你决定，点击跳过去", { 0: name });
    return processCardOf.get(invocation.id)
      ? t("{0}，点击跳到它的执行过程", { 0: name })
      : t("{0}，点击跳到它正在处理的消息", { 0: name });
  };
  const awaitsOf = (row: AgentActivityRow) =>
    row.state === "waiting" && row.invocation
      ? answerAwaits(row.invocation, { username, isOwner })
      : undefined;

  if (!rows.length) return null;
  return (
    <div ref={rowRef} className="typing" role="status" aria-live="polite">
      {/* 量宽度用：每个胶囊和「+N」按原样排一遍，看一行放得下几个；看不见、点不到、读屏也不读 */}
      <div ref={rulerRef} className="typing-measure" aria-hidden="true" inert>
        {rows.map((row) => (
          <span key={row.participant.id} className={`typing-agent ${row.state}`}>
            <ChipBody row={row} awaits={awaitsOf(row)} />
          </span>
        ))}
        <span className="typing-more">+{rows.length}</span>
      </div>
      {/* 等你处理的多到名字压到最窄也放不下（很少见）才换行，宁可多占一行也不藏起来 */}
      <ul className={`typing-agents${layout?.wrap ? " wrap" : ""}`}>
        {rows.slice(0, visible).map((row) => {
          const awaits = awaitsOf(row);
          return (
            <li key={row.participant.id}>
              <Tooltip content={hintOf(row, awaits)}>
                <Pressable
                  className={`typing-agent ${row.state}`}
                  disabled={!row.invocation}
                  onClick={() => open(row)}
                >
                  <ChipBody row={row} awaits={awaits} />
                </Pressable>
              </Tooltip>
            </li>
          );
        })}
        {visible < rows.length && (
          <li>
            <MoreAgents rows={rows.slice(visible)} onSelect={open} />
          </li>
        )}
      </ul>
      {/* 详细进展看触发消息下面的过程卡，这里只说谁在干活 */}
      {working && (
        <span className="typing-label">
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          {/* 窄屏只留跳动的点，字给读屏 */}
          <span className="typing-label-text">{t("正在处理")}</span>
        </span>
      )}
    </div>
  );
}

/** 「+N」跟着按钮定位。名单再长也只滚动成员行，标题和过滤框留在原位。 */
function MoreAgents({
  rows,
  onSelect,
}: {
  rows: AgentActivityRow[];
  onSelect: (row: AgentActivityRow) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const label = t("还有 {0} 个 Agent", { 0: rows.length });
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle
    ? rows.filter((row) => row.participant.username.toLocaleLowerCase().includes(needle))
    : rows;

  // 任务结束时，焦点所在的成员或过滤框可能消失。让 Esc 和方向键仍留在名单内。
  useLayoutEffect(() => {
    if (document.activeElement === document.body) menu.current?.focus({ preventScroll: true });
  }, [rows, query]);

  const close = (outside?: PointerEvent) => {
    setOpen(false);
    setQuery("");
    // 触屏松手后才会合成 mousedown，可能抢走已经还给「+N」的焦点。只拦空白处。
    if (outside && isBlankPointerDown(outside)) {
      outside.preventDefault();
      returnFocus(trigger.current);
    }
  };

  const select = (row: AgentActivityRow) => {
    close();
    returnFocus(trigger.current);
    onSelect(row);
  };

  return (
    <>
      <Tooltip content={open ? undefined : label}>
        <Pressable
          ref={trigger}
          className="typing-more"
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
        >
          +{rows.length}
        </Pressable>
      </Tooltip>
      {open && (
        <Popover anchorRef={trigger} label={label} className="typing-more-panel" onClose={close}>
          <div
            className="typing-more-body"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              event.stopPropagation();
              const items = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitem"]:enabled',
                ),
              ];
              const index = items.findIndex((item) => item === event.target);
              const next =
                event.key === "ArrowDown" ? index + 1 : index <= 0 ? items.length - 1 : index - 1;
              const item = items[next] ?? items[0];
              item?.focus({ preventScroll: true });
              item?.scrollIntoView?.({ block: "nearest" });
            }}
          >
            <div className="context-menu-title">{label}</div>
            {(rows.length > SELECT_FILTER_THRESHOLD || query) && (
              <Input
                type="search"
                size="sm"
                aria-label={t("过滤 Agent")}
                placeholder={t("过滤 Agent")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onClear={() => setQuery("")}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const first = matches.find((row) => row.invocation);
                  if (first) select(first);
                }}
              />
            )}
            <div
              ref={menu}
              className="typing-more-list"
              role="menu"
              aria-label={label}
              tabIndex={-1}
            >
              {matches.map((row) => {
                const name = row.participant.username;
                const hint =
                  row.state === "running" && row.invocation
                    ? formatMemberElapsed(
                        Date.now() -
                          Date.parse(row.invocation.startedAt ?? row.invocation.createdAt),
                      )
                    : row.label;
                return (
                  <Tooltip
                    key={row.participant.id}
                    content={
                      row.invocation ? undefined : t("{0} 正忙，暂时没有可跳转的任务", { 0: name })
                    }
                  >
                    <Pressable
                      role="menuitem"
                      className="context-menu-item"
                      disabled={!row.invocation}
                      onClick={() => select(row)}
                    >
                      <span>{name}</span>
                      <small>{hint}</small>
                    </Pressable>
                  </Tooltip>
                );
              })}
              {!matches.length && <div className="context-menu-title">{t("没有匹配的 Agent")}</div>}
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

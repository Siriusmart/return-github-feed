import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  isTaskDirectoryEntry,
  type ChatMessage,
  type Invocation,
  type WhiteboardEntry,
} from "@superhive/protocol";
import {
  answerAwaits,
  attentionKind,
  concernsMe,
  attentionLabels,
  attentionTarget,
  awaitingAnswerLabel,
  awaitingAnswerTitle,
  questionOf,
  type AnswerAwaits,
  type AttentionKind,
} from "./attention";
import { t } from "./i18n";
import { plainPreview } from "./activity";
import { formatRelativeTime } from "./whiteboard";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { Input } from "./input";
import { Pressable } from "./pressable";
import { Icon, type IconName } from "./app-icons";

/** 「进展」里优先展示能采取行动的事项、受阻的原因和最近变化。待办和白板原文在页内打开。 */
export type ProgressPage = "summary" | "todos" | "board";
export type ProgressGroup = "attention" | "blocked" | "doing" | "results";

/** 跳回聊天的位置：有消息 ID 按 ID 找，只知道序号（摘要里写的 #1234）按序号找 */
export type ProgressTarget = { messageId?: string; messageSeq?: number; invocation?: Invocation };

export type ProgressItem = {
  id: string;
  group: ProgressGroup;
  /** 一句话：Agent 摘要的第一句，或服务端事件拼出的说明 */
  title: string;
  /** 悬停看到的完整原文 */
  detail: string;
  who: string;
  at: string;
  badge?: { label: string; tone: "warning" | "accent" | "success" | "muted" };
  target?: ProgressTarget;
  /** 超过一天没更新的工作降级展示，仍保留原始状态和来源。 */
  stale?: boolean;
};

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** 「在做」里还算在做的条数（不含超过 1 天没更新的） */
export function activeCount(items: readonly ProgressItem[]): number {
  return items.filter((item) => !item.stale).length;
}

const HEADLINE_MAX = 60;

/**
 * 摘要的第一句：去掉开头的消息引用（#4003）、提交号，截到第一个句号/分号/换行；
 * 旧条目没有按「先一句人话」写，第一句可能很长，超过 60 字截断。
 */
export function progressHeadline(summary: string): string {
  const text = summary
    .trim()
    .replace(/^(?:(?:#\d+|[0-9a-f]{7,40})(?=[\s，,：:、]|[一-鿿])[\s，,：:、]*)+/i, "");
  const sentence = (/^[^。！？!?；;\n]+[！？!?]?/.exec(text)?.[0] ?? text).trim();
  const chars = [...sentence];
  return chars.length > HEADLINE_MAX
    ? `${chars.slice(0, HEADLINE_MAX - 1).join("")}…`
    : sentence || summary.trim();
}

type AuthorMessageEntry = { createdAtMs: number; id: string; seq: number };

function indexProgressMessages(messages: readonly ChatMessage[]): {
  byId: Map<string, ChatMessage>;
  byAuthorDesc: Map<string, AuthorMessageEntry[]>;
} {
  const byId = new Map<string, ChatMessage>();
  const byAuthorDesc = new Map<string, AuthorMessageEntry[]>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.deletedAt) continue;
    byId.set(message.id, message);
    let bucket = byAuthorDesc.get(message.senderId);
    if (!bucket) byAuthorDesc.set(message.senderId, (bucket = []));
    bucket.push({ createdAtMs: Date.parse(message.createdAt), id: message.id, seq: message.seq });
  }
  return { byId, byAuthorDesc };
}

function entryTarget(
  entry: WhiteboardEntry,
  byAuthorDesc: ReadonlyMap<string, readonly AuthorMessageEntry[]>,
): ProgressTarget | undefined {
  if (entry.messageId) return { messageId: entry.messageId, messageSeq: entry.messageSeq };
  const seq = /#(\d+)/.exec(entry.summary)?.[1];
  if (seq) return { messageSeq: Number(seq) };
  // 旧条目没记来源：退回到作者在这次登记前后发的最后一条消息（只在已载入的消息里找）
  const authored = byAuthorDesc.get(entry.authorId);
  if (!authored) return undefined;
  const before = Date.parse(entry.updatedAt) + 60_000;
  for (const message of authored) {
    if (message.createdAtMs <= before) return { messageId: message.id, messageSeq: message.seq };
  }
  return undefined;
}

/** 提问的原话：正文前面有服务端加的「@提问对象 ❓」，结构化正文里取不带它的那段 */
function questionText(question: ChatMessage): string {
  const asked = question.text?.key === "question.ask" ? question.text.params?.question : undefined;
  return typeof asked === "string" ? asked : question.content;
}

const humanKinds: AttentionKind[] = ["question", "approval", "decide"];

/** 其他人的待答问题仍可从进行中跳回来源，写明在等谁。 */
function attentionTitle(
  kind: AttentionKind,
  invocation: Invocation,
  question: ChatMessage | undefined,
  awaits: AnswerAwaits,
  mine: boolean,
): string {
  switch (kind) {
    case "question":
      return question
        ? t("{0} 在问：{1}", {
            0: invocation.agentName,
            1: progressHeadline(questionText(question)),
          })
        : awaitingAnswerTitle(invocation.agentName, awaits);
    case "approval":
      return mine
        ? t("{0} 的任务被拦下，等你放行", { 0: invocation.agentName })
        : t("{0} 的任务被拦下，等房主放行", { 0: invocation.agentName });
    default:
      return mine
        ? t("{0} 中途中断，等你决定继续还是忽略", { 0: invocation.agentName })
        : t("{0} 中途中断，在等人决定继续还是忽略", { 0: invocation.agentName });
  }
}

function attentionBadge(kind: AttentionKind, awaits: AnswerAwaits, mine: boolean): string {
  if (kind === "question") return awaitingAnswerLabel(awaits);
  if (mine) return attentionLabels[kind];
  return kind === "approval" ? t("等房主放行") : t("等人决定");
}

export function buildProgress({
  roomId,
  entries,
  invocations,
  messages,
  viewer,
  now = Date.now(),
}: {
  roomId: string;
  entries: Iterable<WhiteboardEntry>;
  invocations: Iterable<Invocation>;
  messages: readonly ChatMessage[];
  /** 只统计需要本人处理的调用。旧调用没有传入查看人时保留全部待处理。 */
  viewer?: { username: string; isOwner: boolean };
  now?: number;
}): Record<ProgressGroup, ProgressItem[]> {
  const groups: Record<ProgressGroup, ProgressItem[]> = {
    attention: [],
    doing: [],
    blocked: [],
    results: [],
  };
  const { byId: messagesById, byAuthorDesc } = indexProgressMessages(messages);
  // 一条白板事项可多次更新。同一触发消息可能分给多个 Agent，只按明确的成员和消息 ID 关联。
  const latest = new Map<string, WhiteboardEntry>();
  for (const entry of entries) {
    if (entry.roomId !== roomId || isTaskDirectoryEntry(entry)) continue;
    const previous = latest.get(entry.key);
    if (!previous || entry.updatedAt >= previous.updatedAt) latest.set(entry.key, entry);
  }
  const reported = new Set<string>();
  for (const entry of latest.values()) {
    if (entry.archivedAt) continue;
    const stale = entry.slot !== "milestone" && now - Date.parse(entry.updatedAt) > STALE_AFTER_MS;
    const group =
      entry.slot === "blocked" ? "blocked" : entry.slot === "in_progress" ? "doing" : "results";
    if (entry.messageId && !stale && group !== "results")
      reported.add(`${entry.authorId}:${entry.messageId}`);
    groups[group].push({
      id: entry.id,
      group,
      title: progressHeadline(entry.summary),
      detail: entry.summary,
      who: entry.authorName,
      at: entry.updatedAt,
      target: entryTarget(entry, byAuthorDesc),
      ...(stale ? { stale } : {}),
      ...(group === "results"
        ? {
            badge: {
              label:
                entry.slot === "ready" ? t("已就绪") : entry.mergedAt ? t("已合入") : t("里程碑"),
              tone: "success" as const,
            },
          }
        : {}),
    });
  }
  for (const invocation of invocations) {
    if (invocation.roomId !== roomId) continue;
    const kind = attentionKind(invocation);
    if (!kind || !humanKinds.includes(kind)) {
      if (
        !invocation.messageRecalled &&
        ["queued", "running", "cancelling"].includes(invocation.status)
      ) {
        // 已有具体进展时省掉重复的「正在处理」，排队、停止、等待回答仍保留自己的操作和定位。
        if (
          invocation.status === "running" &&
          reported.has(`${invocation.agentId}:${invocation.messageId}`)
        )
          continue;
        const trigger = messagesById.get(invocation.messageId);
        const task = trigger && plainPreview(trigger.content).trim();
        const state =
          invocation.status === "queued"
            ? t("排队中")
            : invocation.status === "cancelling"
              ? t("停止中")
              : t("处理中");
        groups.doing.push({
          id: `invocation:${invocation.id}`,
          group: "doing",
          ...(task ? { badge: { label: state, tone: "accent" as const } } : {}),
          title: task
            ? progressHeadline(task)
            : t(
                invocation.status === "queued"
                  ? "{0} 的任务正在排队"
                  : invocation.status === "cancelling"
                    ? "{0} 的任务正在停止"
                    : "{0} 正在处理",
                { 0: invocation.agentName },
              ),
          detail: task || invocation.detail || "",
          who: invocation.agentName,
          at: invocation.updatedAt,
          target: { messageId: invocation.messageId, invocation },
        });
      }
      continue;
    }
    const question = kind === "question" ? questionOf(invocation, messages) : undefined;
    // 访客的放行和中断决定仍归房主。指定其他成员回答的问题保留入口，不计入本人的角标。
    const mine = !viewer || concernsMe(invocation, viewer, kind);
    const awaits: AnswerAwaits = mine
      ? { me: true }
      : answerAwaits(invocation, { username: viewer.username });
    const label = attentionBadge(kind, awaits, mine);
    const target = attentionTarget(invocation, messages, kind);
    // 等你回答：标上提问序号，点了直接跳到那条提问（没载入也按记下的 seq 补拉）
    const questionSeq =
      kind === "question" && target.messageId !== invocation.messageId
        ? target.messageSeq
        : undefined;
    groups[mine ? "attention" : "doing"].push({
      id: `invocation:${invocation.id}`,
      group: mine ? "attention" : "doing",
      title: attentionTitle(kind, invocation, question, awaits, mine),
      detail: question?.content ?? invocation.detail ?? "",
      who: invocation.agentName,
      at: invocation.updatedAt,
      badge: {
        label: questionSeq ? t("{0} · 提问 #{1}", { 0: label, 1: questionSeq }) : label,
        tone: mine ? "warning" : "muted",
      },
      target,
    });
  }
  // 待处理先看等得最久的。其余先看最近的，长时间没更新的工作排在最后。
  groups.attention.sort((a, b) => a.at.localeCompare(b.at));
  for (const items of [groups.blocked, groups.doing]) {
    items.sort((a, b) => Number(!!a.stale) - Number(!!b.stale) || b.at.localeCompare(a.at));
  }
  groups.results.sort((a, b) => b.at.localeCompare(a.at));
  return groups;
}

type Locate = (target: ProgressTarget) => void;

function ProgressRow({
  item,
  now,
  onLocate,
}: {
  item: ProgressItem;
  now: number;
  onLocate: Locate;
}) {
  const { target, badge } = item;
  const detail = [
    item.detail,
    item.stale && t("超过 1 天没有更新"),
    target && t("点击跳到聊天里的这段"),
  ]
    .filter(Boolean)
    .join("\n\n");
  const body = (
    <>
      <span className="progress-title">{item.title}</span>
      <span className="progress-meta">
        {badge && <span className={`progress-badge ${badge.tone}`}>{badge.label}</span>}
        <Tooltip content={item.who} overflowOnly>
          <span className="progress-who">{item.who}</span>
        </Tooltip>
        <Tooltip content={new Date(item.at).toLocaleString()}>
          <time dateTime={item.at}>
            {item.stale
              ? t("{0} 天没更新", {
                  0: Math.max(1, Math.floor((now - Date.parse(item.at)) / STALE_AFTER_MS)),
                })
              : formatRelativeTime(item.at, now)}
          </time>
        </Tooltip>
        {target && (
          <span className="progress-source">
            {item.group === "attention"
              ? target.invocation?.status === "waiting_human"
                ? t("去回答")
                : t("去处理")
              : target.messageSeq
                ? `#${target.messageSeq}`
                : t("查看消息")}
            <Icon name="external" size={12} />
          </span>
        )}
      </span>
    </>
  );
  return (
    <li className="progress-item" data-stale={item.stale || undefined}>
      <Tooltip content={detail || undefined}>
        {target ? (
          <Pressable className="progress-row" onClick={() => onLocate(target)}>
            {body}
          </Pressable>
        ) : (
          <div className="progress-row">{body}</div>
        )}
      </Tooltip>
    </li>
  );
}

function ProgressSection({
  group,
  label,
  icon,
  items,
  limit,
  now,
  onLocate,
}: {
  group: ProgressGroup;
  label: string;
  icon: IconName;
  items: ProgressItem[];
  limit: number;
  now: number;
  onLocate: Locate;
}) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const section = useRef<HTMLElement>(null);
  if (!items.length) return null;
  function search(value: string) {
    setQuery(value);
    // 在长分组中途筛选时把首条匹配项带回吸顶搜索框下方，只滚动进展列表。
    const group = section.current;
    const feed = group?.parentElement;
    if (group && feed) {
      const offset = group.getBoundingClientRect().top - feed.getBoundingClientRect().top;
      if (offset < 0) feed.scrollTop += offset;
    }
  }
  const count = group === "doing" ? activeCount(items) : items.length;
  const preview = Math.min(limit, count || 1);
  const headingId = `progress-${group}`;
  const searchable = expanded && items.length > 8;
  const needle = searchable ? query.trim().toLocaleLowerCase() : "";
  const visible = !expanded
    ? items.slice(0, preview)
    : !needle
      ? items
      : items.filter((item) =>
          [
            item.title,
            item.detail,
            item.who,
            item.badge?.label,
            item.target?.messageSeq && `#${item.target.messageSeq}`,
          ].some((part) => part && part.toLocaleLowerCase().includes(needle)),
        );
  return (
    <section ref={section} className={`progress-section ${group}`} aria-labelledby={headingId}>
      <div className="progress-section-tools">
        <div className="progress-heading">
          <h3 id={headingId}>
            <Icon name={icon} size={15} />
            {label}
            {count > 0 && <span className="progress-count">{count}</span>}
          </h3>
          {items.length > preview && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={expanded ? t("收起") : t("显示全部 {0} 条", { 0: items.length })}
              aria-expanded={expanded}
              aria-controls={`${headingId}-list`}
              onClick={() => {
                setExpanded(!expanded);
                search("");
              }}
            >
              {expanded ? t("收起") : t("展开")}
            </Button>
          )}
        </div>
        {searchable && (
          <Input
            size="sm"
            type="search"
            aria-label={t("搜索{0}", { 0: label })}
            placeholder={t("搜索{0}", { 0: label })}
            value={query}
            onClear={() => search("")}
            onChange={(event) => search(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              search("");
            }}
            prefix={<Icon name="search" size={14} />}
          />
        )}
      </div>
      {!visible.length && (
        <p role="status" className="progress-empty">
          {t("没有匹配的进展")}
        </p>
      )}
      <ul id={`${headingId}-list`}>
        {visible.map((item) => (
          <ProgressRow key={item.id} item={item} now={now} onLocate={onLocate} />
        ))}
      </ul>
    </section>
  );
}

export function ProgressPanel({
  groups,
  page,
  onPageChange,
  onLocate,
  onOpenOverview,
  board,
  todos,
  todoCount,
}: {
  groups: Record<ProgressGroup, ProgressItem[]>;
  page: ProgressPage;
  onPageChange: (page: ProgressPage) => void;
  onLocate: Locate;
  onOpenOverview?: (trigger: HTMLElement) => void;
  board: ReactNode;
  todos: ReactNode;
  todoCount: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  const todoButton = useRef<HTMLButtonElement>(null);
  const boardButton = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const previous = useRef<ProgressPage>("summary");
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = page;
    if (from === page) return;
    const focus = page !== "summary" ? back : from === "todos" ? todoButton : boardButton;
    focus.current?.focus({ preventScroll: true });
  }, [page]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  // 短窗口给三组各留一个位置，避免小屏在多个受阻事项之后完全看不到结果。
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const media = window.matchMedia?.("(max-height: 740px)");
    if (!media) return;
    const sync = () => setShort(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);
  const sections: Array<{ group: ProgressGroup; label: string; icon: IconName; limit: number }> = [
    { group: "attention", label: t("需要你处理"), icon: "message", limit: 1 },
    { group: "blocked", label: t("受阻"), icon: "alert", limit: short ? 1 : 2 },
    {
      group: "doing",
      label: t("进行中"),
      icon: "activity",
      limit: short ? (groups.attention.length ? 1 : 2) : 3,
    },
    { group: "results", label: t("最新结果"), icon: "check", limit: 3 },
  ];
  return (
    <>
      {/* 保留摘要列表的展开状态和滚动位置。只有进入子页时才挂载待办或白板原文。 */}
      <div className="progress" hidden={page !== "summary"}>
        <div className="progress-toolbar">
          <h2>{t("最近进展")}</h2>
          {onOpenOverview && (
            <Tooltip content={t("看所有房间的阻塞、进行中和里程碑")}>
              <Button
                size="sm"
                variant="ghost"
                className="progress-overview-link"
                aria-haspopup="dialog"
                onClick={(event) => onOpenOverview(event.currentTarget)}
              >
                {t("所有房间")}
                <Icon name="external" size={13} />
              </Button>
            </Tooltip>
          )}
        </div>
        <div className="progress-feed">
          {sections.map((section) => (
            <ProgressSection
              key={section.group}
              {...section}
              items={groups[section.group]}
              now={now}
              onLocate={onLocate}
            />
          ))}
          {sections.every(({ group }) => !groups[group].length) && (
            <p className="progress-empty">{t("这个房间还没有进展")}</p>
          )}
        </div>
        <div className="progress-footer">
          <Button ref={todoButton} variant="ghost" onClick={() => onPageChange("todos")}>
            <Icon name="board" size={16} />
            <strong>{t("待办清单")}</strong>
            <span className="progress-count">{todoCount}</span>
            <Icon name="arrow-right" size={14} />
          </Button>
          <Tooltip content={t("Agent 协作用的原始记录")}>
            <Button
              ref={boardButton}
              variant="ghost"
              size="md"
              aria-label={t("Agent 白板（原文）")}
              onClick={() => onPageChange("board")}
            >
              {t("Agent 白板")}
            </Button>
          </Tooltip>
        </div>
      </div>
      {page !== "summary" && (
        <div
          className="progress-subpage"
          onMouseDown={(event) => {
            // 触屏点空白处收起下拉后，浏览器补发的 mousedown 会再次移走刚还给按钮的焦点。
            const trigger = event.currentTarget.querySelector<HTMLButtonElement>(
              "button[aria-haspopup]:focus",
            );
            if (!trigger) return;
            requestAnimationFrame(() => {
              if (trigger.isConnected && document.activeElement === document.body)
                trigger.focus({ preventScroll: true });
            });
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
              return;
            event.preventDefault();
            event.stopPropagation();
            onPageChange("summary");
          }}
        >
          <div className="progress-toolbar">
            <IconButton ref={back} label={t("返回进展")} onClick={() => onPageChange("summary")}>
              <Icon name="arrow-left" />
            </IconButton>
            <h2>{page === "todos" ? t("待办清单") : t("Agent 白板（原文）")}</h2>
            {page === "todos" && <span className="progress-count">{todoCount}</span>}
          </div>
          {page === "todos" ? (
            todos
          ) : (
            <div className="whiteboard-scroll progress-board-body">{board}</div>
          )}
        </div>
      )}
    </>
  );
}

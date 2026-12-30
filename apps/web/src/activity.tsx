import { sessionReadKey } from "@superhive/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatMessage,
  Invocation,
  Participant,
  RoomSummary,
  SearchMember,
  UsageSummary,
} from "@superhive/protocol";
import {
  SearchFilterBar,
  useMessageSearch,
  type LoadSearchMembers,
  type SearchFn,
} from "./activity-search";
import { attentionKind } from "./attention";
import { formatRelativeTime } from "./whiteboard";
import {
  TaskList,
  taskFrom,
  taskSection,
  taskState,
  taskTitle,
  type TaskItem,
  type TaskSection,
  type TaskStop,
} from "./activity-tasks";
import { AppDialog } from "./app-dialog";
import { confirmAction } from "./confirm-dialog";
import { turnSiblings } from "./invocations";
import { localized, t } from "./i18n";
import { UsageSection } from "./usage";
import { Tooltip } from "./tooltip";
import { Button } from "./button";
import { Input } from "./input";
import { Pressable } from "./pressable";

export type ActivityView = "search" | "mentions" | "tasks";

/**
 * 需要人处理的调用：失败、被拦截、结果未知、等人回答。
 * 人点了「忽略」或服务端判定已被后续处理取代（resolution）的不再算。
 */
export function needsAttention(invocation: Invocation): boolean {
  return attentionKind(invocation) !== undefined;
}

export function isInFlight(invocation: Invocation): boolean {
  return (
    invocation.status === "queued" ||
    invocation.status === "running" ||
    invocation.status === "cancelling"
  );
}

export type AgentRuntimeState = "offline" | "idle" | "working" | "attention" | "waiting";

export type AgentRuntimeRow = {
  participant: Participant;
  state: AgentRuntimeState;
  /** 最近一条进行中或需要处理的调用，决定状态行上展示的进度 */
  current?: Invocation;
  /** 没结束的调用数（含排队）；其中排队、还没开始的单独计数 */
  inFlight: number;
  queued: number;
  attention: number;
};

const runtimeStateOrder: Record<AgentRuntimeState, number> = {
  waiting: 0,
  attention: 1,
  working: 2,
  idle: 3,
  offline: 4,
};

/**
 * 当前房间每个 Agent 一行：等你回答最先，其次需要处理、工作中、空闲、离线。
 * 只统计未结束的调用；离线的 Agent 即使有排队任务也显示离线，上线后会自动收到。
 * 同一个 Agent 在别的房间是另一条成员记录（ID 不同）：调用的 agentId 对不上本房间任何成员时按名字（不分大小写）认，
 * 否则它在别的房间忙着，这里却写「空闲」，和左边的任务列表对不上。
 */
export function agentRuntimeRows(
  participants: readonly Participant[],
  invocations: Iterable<Invocation>,
): AgentRuntimeRow[] {
  const agents = participants.filter((participant) => participant.type === "agent");
  const ids = new Set(agents.map((participant) => participant.id));
  const byAgent = new Map<string, Invocation[]>();
  const byName = new Map<string, Invocation[]>();
  for (const invocation of invocations) {
    if (!needsAttention(invocation) && !isInFlight(invocation)) continue;
    const [map, key] = ids.has(invocation.agentId)
      ? [byAgent, invocation.agentId]
      : [byName, invocation.agentName?.toLocaleLowerCase()];
    if (!key) continue;
    const list = map.get(key);
    if (list) list.push(invocation);
    else map.set(key, [invocation]);
  }
  return agents
    .map((participant) => {
      const open = [
        ...(byAgent.get(participant.id) ?? []),
        ...(byName.get(participant.username.toLocaleLowerCase()) ?? []),
      ].sort(
        (a, b) =>
          // 同样新的先列本房间的
          b.updatedAt.localeCompare(a.updatedAt) ||
          Number(b.roomId === participant.roomId) - Number(a.roomId === participant.roomId),
      );
      const attention = open.filter(needsAttention);
      const inFlight = open.filter(isInFlight);
      // 排队和弹窗分段同一个口径：没开工就被停的（停止中、还没开始）也算排队
      const queued = inFlight.filter((invocation) => taskSection(invocation) === "queued");
      const waiting = attention.find((invocation) => invocation.status === "waiting_human");
      const state: AgentRuntimeState = waiting
        ? "waiting"
        : attention.length > 0
          ? "attention"
          : participant.status === "offline"
            ? "offline"
            : inFlight.length > queued.length || participant.status === "busy"
              ? "working"
              : "idle";
      const current =
        waiting ??
        attention[0] ??
        inFlight.find((invocation) => taskSection(invocation) !== "queued") ??
        inFlight[0];
      return {
        participant,
        state,
        ...(current ? { current } : {}),
        inFlight: inFlight.length,
        queued: queued.length,
        attention: attention.length,
      };
    })
    .sort(
      (a, b) =>
        runtimeStateOrder[a.state] - runtimeStateOrder[b.state] ||
        a.participant.username.localeCompare(b.participant.username),
    );
}

/**
 * 成员状态分两部分：有事的 Agent（等你回答、需要处理、工作中，或手上还有没结束的调用）逐个列出；
 * 空闲、离线又没事的只计数，收成一行，点开才列。Agent 多的房间不会把任务列表挤到下面。
 */
export function splitRuntimeRows(rows: readonly AgentRuntimeRow[]) {
  const active: AgentRuntimeRow[] = [];
  const idle: AgentRuntimeRow[] = [];
  const offline: AgentRuntimeRow[] = [];
  for (const row of rows) {
    if (row.current || (row.state !== "idle" && row.state !== "offline")) active.push(row);
    else if (row.state === "idle") idle.push(row);
    else offline.push(row);
  }
  return { active, idle, offline };
}

/**
 * 按委派关系把调用排成树：子任务紧跟在上游后面并带缩进深度。
 * 上游不在列表里的调用当作根，保持原有顺序；有环时按首次出现截断，不会死循环。
 */
export function orderByDelegation(
  invocations: readonly Invocation[],
): { invocation: Invocation; depth: number }[] {
  const ids = new Set(invocations.map((invocation) => invocation.id));
  const children = new Map<string, Invocation[]>();
  const roots: Invocation[] = [];
  for (const invocation of invocations) {
    const parent = invocation.parentInvocationId;
    if (parent && parent !== invocation.id && ids.has(parent)) {
      const list = children.get(parent);
      if (list) list.push(invocation);
      else children.set(parent, [invocation]);
    } else roots.push(invocation);
  }
  const ordered: { invocation: Invocation; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (invocation: Invocation, depth: number) => {
    if (seen.has(invocation.id)) return;
    seen.add(invocation.id);
    ordered.push({ invocation, depth });
    for (const child of children.get(invocation.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // 互相指向形成的环没有根，按原顺序补上
  for (const invocation of invocations) visit(invocation, 0);
  return ordered;
}

/** 表格分隔行：| --- | :-: |，至少两列或带竖线 */
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$|^\s*\|\s*:?-+:?\s*\|?\s*$/;

/** 常见 HTML 标签；只认这些标签名，正文里的 Array<string> 这类尖括号不受影响 */
const HTML_TAG =
  /<\/?(?:a|abbr|b|big|blockquote|br|center|code|dd|del|details|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|u|ul|video)(?:\s[^<>]*)?\/?>/gi;

/** 表格行：去掉两端竖线，单元格之间用「·」隔开；转义的 \| 是单元格里的字面竖线 */
function tableRow(line: string): string {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"))
    .filter(Boolean)
    .join(" · ");
}

/** 有分隔行的才算表格，表头、数据行换成单元格文字，分隔行整行去掉 */
function flattenTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inTable = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!inTable && line.includes("|") && TABLE_DIVIDER.test(lines[index + 1] ?? "")) {
      inTable = true;
      out.push(tableRow(line));
      index += 1;
      continue;
    }
    if (inTable && line.includes("|") && line.trim()) {
      out.push(tableRow(line));
      continue;
    }
    inTable = false;
    out.push(line);
  }
  return out.join("\n");
}

/**
 * 列表预览只保留文字：代码块换成「[代码]」，去掉强调、删除线、行内代码、链接与图片语法、
 * HTML 标签、标题、引用、列表与任务列表标记、分割线，表格单元格用「·」隔开。
 * 行内代码先换成占位符，里面的 ** _ | 这些字面字符不受后面的替换影响。
 */
export function plainPreview(content: string): string {
  const codes: string[] = [];
  const text = content
    .replace(
      /^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|$)|(?![\s\S]))/gm,
      t(" [代码] "),
    )
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _ticks: string, code: string) => {
      codes.push(code.trim());
      return `\uE000${codes.length - 1}\uE000`;
    })
    .replace(/<!--[\s\S]*?-->/g, " ");
  return flattenTables(text)
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(HTML_TAG, "")
    .replace(/^[ \t]*\[[^\]\n]+\]:[ \t]*\S.*$/gm, "")
    .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\[([^\]\n]+)\](?:\([^)\n]*\)|\[[^\]\n]*\])/g, "$1")
    .replace(/^[ \t]*(?:(?:[-*_][ \t]*){3,}|=+[ \t]*)$/gm, "")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/gm, "")
    .replace(/[ \t]+#+[ \t]*$/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*|__(?=\S)([^\n]*?\S)__/g, "$1$2")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1")
    .replace(/(^|[^\w*\\])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w\\])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~<])/g, "$1")
    .replace(/\uE000(\d+)\uE000/g, (_, index: string) => codes[Number(index)] ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function preview(content: string, length = 120): string {
  const flat = plainPreview(content);
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 搜索结果的摘要：从命中位置前留一小段上下文截起，保证关键词落在两行预览里。
 * 去 Markdown 后找不到（命中在代码块等被替换的部分）就退回只压缩空白的原文；
 * 仍找不到（关键词被标记拆开）按普通预览处理。
 */
export function searchSnippet(content: string, query: string, length = 160, context = 24): string {
  const needle = query.trim();
  if (!needle) return preview(content, length);
  const pattern = new RegExp(escapeRegExp(needle), "iu");
  let flat = plainPreview(content);
  let index = flat.search(pattern);
  if (index < 0) {
    flat = content.replace(/\s+/g, " ").trim();
    index = flat.search(pattern);
  }
  if (index < 0) return preview(content, length);
  // 命中已在开头一段里就从头显示，不加前省略号
  const start = index <= context ? 0 : index - context;
  const end = Math.min(flat.length, start + length);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

/** 把命中的关键词包成 <mark>，大小写不敏感，同一段里命中几处标几处 */
function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (!needle) return <>{text}</>;
  const parts = text.split(new RegExp(`(${escapeRegExp(needle)})`, "giu"));
  // split 带捕获组时，奇数位就是命中的部分
  return <>{parts.map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part))}</>;
}

/** 搜索、提及我的一条结果（Agent 任务一行见 activity-tasks.tsx） */
type ResultItem = {
  key: string;
  message: ChatMessage;
  unread?: boolean;
};

function ResultList({
  items,
  query = "",
  roomName,
  activeIndex,
  onActivate,
  onHover,
  now,
  offset = 0,
}: {
  offset?: number;
  items: ResultItem[];
  query?: string;
  roomName: (roomId: string) => string;
  activeIndex: number;
  onActivate: (message: ChatMessage) => void;
  onHover: (index: number) => void;
  now: number;
}) {
  return (
    <ul className="activity-results" role="listbox" aria-label={t("结果")}>
      {items.map((item, localIndex) => {
        const index = offset + localIndex;
        return (
          <li key={item.key} role="presentation">
            <Pressable
              role="option"
              id={`activity-option-${index}`}
              aria-selected={index === activeIndex}
              className={`activity-result ${index === activeIndex ? "active" : ""} ${item.unread ? "unread" : ""}`}
              onMouseEnter={() => onHover(index)}
              onClick={() => onActivate(item.message)}
            >
              <span className="activity-result-meta">
                <strong>{item.message.senderName}</strong>
                <span className="activity-room"># {roomName(item.message.roomId)}</span>
                <time dateTime={item.message.createdAt}>
                  {formatRelativeTime(item.message.createdAt, now)}
                </time>
                {item.unread && <span className="activity-unread" aria-label={t("未读")} />}
              </span>
              <span className="activity-result-text">
                <Highlight
                  text={
                    query
                      ? searchSnippet(item.message.content, query)
                      : preview(item.message.content, 160)
                  }
                  query={query}
                />
              </span>
            </Pressable>
          </li>
        );
      })}
    </ul>
  );
}

const runtimeStateLabels: Record<AgentRuntimeState, string> = localized(() => ({
  waiting: t("等你回答"),
  attention: t("需要处理"),
  working: t("工作中"),
  idle: t("空闲"),
  offline: t("离线"),
}));

/** 当前房间 Agent 一览：谁在干嘛、谁卡住了，点击跳到它正在处理的消息 */
function AgentRuntimeList({
  rows,
  messageFor,
  roomName,
  isAgentOnline,
  all,
  onOpen,
}: {
  rows: AgentRuntimeRow[];
  messageFor: (invocation: Invocation) => ChatMessage | undefined;
  roomName: (roomId: string) => string;
  isAgentOnline: (invocation: Invocation) => boolean;
  all: readonly Invocation[];
  onOpen: (message: ChatMessage, invocation?: Invocation) => void;
}) {
  const { active, idle, offline } = splitRuntimeRows(rows);
  // 没人在忙、弹窗又够宽时直接列出全部成员，右栏不会空着；窄屏成员状态在任务上面，仍收起
  const [showQuiet, setShowQuiet] = useState(
    () => active.length === 0 && window.matchMedia?.("(min-width: 900px)").matches === true,
  );
  const quiet = [...idle, ...offline];
  const quietSummary =
    idle.length && offline.length
      ? t("{0} 个空闲、{1} 个离线", { 0: idle.length, 1: offline.length })
      : idle.length
        ? t("{0} 个空闲", { 0: idle.length })
        : t("{0} 个离线", { 0: offline.length });

  const renderRow = (row: AgentRuntimeRow) => {
    const message = row.current ? messageFor(row.current) : undefined;
    // 头一行只补「当前这件以外」还有几件，第二行写当前这件：在哪个房间、在做什么、是哪件事
    const current = row.current;
    const kind = (invocation: Invocation) =>
      needsAttention(invocation)
        ? "attention"
        : taskSection(invocation) === "queued"
          ? "queued"
          : "running";
    const others = {
      attention: row.attention - Number(current !== undefined && kind(current) === "attention"),
      running:
        row.inFlight - row.queued - Number(current !== undefined && kind(current) === "running"),
      queued: row.queued - Number(current !== undefined && kind(current) === "queued"),
    };
    const counts = [
      others.attention ? t("+{0} 需处理", { 0: others.attention }) : undefined,
      others.running ? t("+{0} 进行中", { 0: others.running }) : undefined,
      others.queued ? t("+{0} 排队", { 0: others.queued }) : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    const currentLine = current
      ? [
          // 在别的房间里忙的写上房间，免得以为是这个房间的事
          row.participant.roomId && current.roomId !== row.participant.roomId
            ? `# ${roomName(current.roomId)}`
            : undefined,
          // 和头一行的「等你回答」「工作中」重复的不再写
          row.state === "working" || current.status !== "waiting_human"
            ? taskState(current, {
                agentOnline: row.state !== "offline" && isAgentOnline(current),
                others: all,
              }).label
            : undefined,
          message ? taskTitle(message.content).title : undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      : undefined;
    const content = (
      <>
        <span className="agent-runtime-head">
          <span className={`agent-runtime-dot ${row.state}`} aria-hidden="true" />
          <strong>@{row.participant.username}</strong>
          <span className={`agent-runtime-state ${row.state}`}>
            {runtimeStateLabels[row.state]}
          </span>
          {counts && <span className="agent-runtime-counts">{counts}</span>}
        </span>
        {currentLine && <span className="agent-runtime-current">{currentLine}</span>}
      </>
    );
    return (
      <li key={row.participant.id}>
        {message ? (
          <Pressable
            className="agent-runtime-row"
            aria-label={t("@{0} {1}，跳到当前任务", {
              0: row.participant.username,
              1: runtimeStateLabels[row.state],
            })}
            onClick={() => onOpen(message, row.current)}
          >
            {content}
          </Pressable>
        ) : (
          <div className="agent-runtime-row">{content}</div>
        )}
      </li>
    );
  };

  return (
    <section className="agent-runtime" aria-label={t("成员状态")}>
      <h3 className="activity-section-label">
        {t("成员状态 · 当前房间")}
        <span className="agent-runtime-total">{rows.length}</span>
      </h3>
      {active.length > 0 ? (
        <ul className="agent-runtime-list">{active.map(renderRow)}</ul>
      ) : (
        <p className="agent-runtime-none">
          <span className="agent-runtime-dot idle" aria-hidden="true" />
          {t("没有 Agent 在忙")}
        </p>
      )}
      {quiet.length > 0 && (
        <>
          <Pressable
            className="agent-runtime-more"
            aria-expanded={showQuiet}
            onClick={() => setShowQuiet((open) => !open)}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="m6 4 4 4-4 4" />
            </svg>
            {active.length > 0 ? t("另有 {0}", { 0: quietSummary }) : quietSummary}
          </Pressable>
          {showQuiet && (
            <ul className="agent-runtime-list quiet">{quiet.map((row) => renderRow(row))}</ul>
          )}
        </>
      )}
    </section>
  );
}

export function ActivityPanel({
  view,
  rooms,
  mentions,
  readSeqs,
  invocations,
  invocationMessages,
  isAgentOnline,
  participants = [],
  search,
  loadSearchMembers,
  currentRoomId,
  onOpenMessage,
  onOpenTask,
  onMarkMentionsRead,
  onDismiss,
  canStop,
  onStop,
  usageRoomId,
  loadUsage,
  onStartTopic,
  onClose,
}: {
  view: ActivityView;
  rooms: RoomSummary[];
  mentions: ChatMessage[];
  readSeqs: Record<string, number>;
  invocations: Invocation[];
  invocationMessages: ReadonlyMap<string, ChatMessage>;
  isAgentOnline: (invocation: Invocation) => boolean;
  /** 当前房间成员，用来展示每个 Agent 的运行状态 */
  participants?: readonly Participant[];
  search: SearchFn;
  /** 搜索「成员」筛选的候选；不给就只有「全部成员」 */
  loadSearchMembers?: LoadSearchMembers;
  /** 打开面板时所在的房间：房间筛选里排最前，并给「只搜当前房间」 */
  currentRoomId?: string;
  onOpenMessage: (message: ChatMessage) => void;
  onOpenTask?: (invocation: Invocation) => void;
  onMarkMentionsRead: () => void;
  /** 把不再需要处理的失败、被拦、结果未知一次性标为已处理 */
  onDismiss?: (invocations: Invocation[]) => void;
  /** 当前的人能不能停这条（房主都能停；访客只能停全是自己发起的一轮） */
  canStop?: (invocation: Invocation) => boolean;
  /** 停止进行中或排队的任务（跨房间走 HTTP），返回停止后的调用；停不了时抛出原因 */
  onStop?: (invocation: Invocation) => Promise<Invocation | undefined>;
  /** 当前房间：任务面板底部显示它的用量统计 */
  usageRoomId?: string;
  loadUsage?: (roomId: string, days: number, alertTokens: number) => Promise<UsageSummary>;
  onStartTopic?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [roomFilter, setRoomFilter] = useState("");
  const [senderFilter, setSenderFilter] = useState("");
  const searchState = useMessageSearch({
    enabled: view === "search",
    query,
    roomId: roomFilter,
    sender: senderFilter,
    search,
  });
  const [activeIndex, setActiveIndex] = useState(0);
  // 提及默认只看未读：读过的条目会离开列表，像收件箱一样能"清空"
  const [mentionFilter, setMentionFilter] = useState<"unread" | "all">("unread");
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const now = Date.now();
  const roomNames = useMemo(() => new Map(rooms.map((room) => [room.id, room.name])), [rooms]);
  const roomName = (roomId: string) => roomNames.get(roomId) ?? roomId;

  // 切换视图时把焦点放回来；不滚动内容区（人可能正往下翻着看）
  useEffect(() => {
    setActiveIndex(0);
    if (view === "search") inputRef.current?.focus({ preventScroll: true });
    else panelRef.current?.focus({ preventScroll: true });
  }, [view]);

  // 换了条件、拿到新的第一页时回到第一条；加载更多不动高亮
  const searchKey = `${searchState.status}:${query.trim()}:${roomFilter}:${senderFilter}`;
  useEffect(() => {
    if (searchState.status === "done") setActiveIndex(0);
  }, [searchKey]);

  /** 「成员」筛选的候选，按房间筛选分开缓存（空串是全部房间）；打开搜索和换房间时取 */
  const [searchMembers, setSearchMembers] = useState<ReadonlyMap<string, SearchMember[]>>(
    new Map(),
  );
  /** 已经发出、还没失败的请求；失败的拿掉，下次打开成员下拉再取 */
  const membersRequested = useRef(new Set<string>());
  const [, setMembersFailures] = useState(0);
  const loadMembers = () => {
    const roomId = roomFilter;
    if (!loadSearchMembers || membersRequested.current.has(roomId)) return;
    membersRequested.current.add(roomId);
    loadSearchMembers(roomId || undefined).then(
      (members) => setSearchMembers((current) => new Map(current).set(roomId, members)),
      () => {
        membersRequested.current.delete(roomId);
        setMembersFailures((count) => count + 1);
      },
    );
  };
  useEffect(() => {
    if (view === "search") loadMembers();
  }, [view, roomFilter]);
  const membersLoading = membersRequested.current.has(roomFilter) && !searchMembers.has(roomFilter);
  /** 成员下拉的候选：筛着的人在这个房间没说过话时也留着，头像从别的房间的列表里找 */
  const memberChoices = useMemo(() => {
    const list = searchMembers.get(roomFilter) ?? [];
    const key = senderFilter.toLocaleLowerCase();
    if (!senderFilter || list.some((member) => member.username.toLocaleLowerCase() === key))
      return list;
    const known = [...searchMembers.values()]
      .flat()
      .find((member) => member.username.toLocaleLowerCase() === key);
    return known ? [...list, known] : list;
  }, [roomFilter, searchMembers, senderFilter]);

  /**
   * 在面板里点了停止的行（见 TaskStop）。停下后原位留一会儿写「已停止」再淡出：
   * 调用一结束就从 invocations 里拿掉了，这里留着它最后的样子和触发消息。
   */
  const [stops, setStops] = useState<ReadonlyMap<string, TaskStop>>(new Map());
  const stopTimers = useRef(new Map<string, number>());
  const updateStops = (change: (next: Map<string, TaskStop>) => void) =>
    setStops((current) => {
      const next = new Map(current);
      change(next);
      return next;
    });

  // 等 Agent 确认停下：调用离开列表（已停止）就改成「已停止」；变成需要处理（停止没确认、结果未知）
  // 或 Agent 说这一轮没停下、又回到执行中的，交还给正常的分段
  useEffect(() => {
    const live = new Map(invocations.map((invocation) => [invocation.id, invocation]));
    setStops((current) => {
      let next: Map<string, TaskStop> | undefined;
      for (const [id, stop] of current) {
        if (stop.phase !== "stopping") continue;
        const latest = live.get(id);
        if (latest?.status === "cancelling") continue;
        next ??= new Map(current);
        if (!latest || latest.status === "cancelled") next.set(id, { ...stop, phase: "stopped" });
        else next.delete(id);
      }
      return next ?? current;
    });
  }, [invocations]);

  // 「已停止」留 2.6 秒（最后 0.3 秒淡出，见 activity.css）再拿掉；焦点在这一行里时交还给面板
  useEffect(() => {
    const timers = stopTimers.current;
    for (const [id, stop] of stops) {
      if (stop.phase !== "stopped" || timers.has(id)) continue;
      timers.set(
        id,
        window.setTimeout(() => {
          timers.delete(id);
          const row = panelRef.current?.querySelector(`[data-invocation-id="${id}"]`);
          if (row?.contains(document.activeElement))
            panelRef.current?.focus({ preventScroll: true });
          updateStops((next) => next.delete(id));
        }, 2_600),
      );
    }
  }, [stops]);
  useEffect(() => {
    const timers = stopTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, []);

  /**
   * 四段：等你回答、需要处理、进行中、排队（分段规则见 taskSection，和侧栏数字一致）。
   * 排序不随进度变化：进度一更新就挪到最前面，正看着（或展开着）的那条会跳走。子任务紧跟在上游后面。
   * 点了停止的行留在原来那段：停止中、已停止都不挪位置。
   */
  const taskItems = useMemo(() => {
    const by =
      (key: (invocation: Invocation) => string, newest = true) =>
      (a: Invocation, b: Invocation) =>
        newest ? key(b).localeCompare(key(a)) : key(a).localeCompare(key(b));
    const tree = (list: Invocation[]): TaskItem[] =>
      orderByDelegation(list).flatMap(({ invocation, depth }) => {
        const message =
          invocationMessages.get(invocation.messageId) ?? stops.get(invocation.id)?.item.message;
        return message ? [{ invocation, message, depth }] : [];
      });
    const live = new Set(invocations.map((invocation) => invocation.id));
    const sections: Record<TaskSection, Invocation[]> = {
      waiting: [],
      attention: [],
      running: [],
      queued: [],
    };
    for (const invocation of invocations) {
      const stop = stops.get(invocation.id);
      const section =
        stop && stop.phase !== "failed" && !needsAttention(invocation)
          ? stop.section
          : taskSection(invocation);
      if (section) sections[section].push(invocation);
    }
    for (const [id, stop] of stops) {
      if (!live.has(id) && stop.phase !== "failed")
        sections[stop.section].push(stop.item.invocation);
    }
    const startOf = (invocation: Invocation) => invocation.startedAt ?? invocation.createdAt;
    return {
      waiting: tree(sections.waiting.sort(by((invocation) => invocation.updatedAt))),
      attention: tree(sections.attention.sort(by((invocation) => invocation.updatedAt))),
      running: tree(sections.running.sort(by(startOf))),
      // 排队按派出先后：最上面的最先轮到
      queued: tree(sections.queued.sort(by((invocation) => invocation.createdAt, false))),
    };
  }, [invocationMessages, invocations, stops]);

  /**
   * 停止一行：先确认（写明停的是谁的哪件事、在哪个房间；排队的是取消排队；同一轮合着别的消息时会一起停），
   * 再发请求。同一轮里一起停的也标成停止中，停下后各自原位写「已停止」。
   */
  async function stopTask(item: TaskItem, section: TaskSection) {
    if (!onStop) return;
    const { invocation, message } = item;
    const queued = section === "queued";
    const { title, kind } = taskTitle(message.content);
    const short = title.length > 40 ? `${title.slice(0, 40)}…` : title;
    const siblings = turnSiblings(invocation, invocations);
    const confirmed = await confirmAction({
      title: queued
        ? t("取消 {0} 排队的「{1}」？", { 0: invocation.agentName, 1: short })
        : t("停止 {0} 正在做的「{1}」？", { 0: invocation.agentName, 1: short }),
      message: [
        `${taskFrom(invocation, kind)} · # ${roomName(invocation.roomId)}`,
        queued ? t("还没开始，取消后不会再执行。") : t("这一轮会被中断，做到一半的改动不会撤回。"),
        siblings.length > 0
          ? t("这一轮还在一起处理另外 {0} 条消息，会一起停下。", { 0: siblings.length })
          : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
      confirmLabel: queued ? t("取消排队") : t("停止"),
      cancelLabel: queued ? t("保留") : t("继续做"),
      danger: true,
    });
    if (!confirmed) return;
    // 停止按钮马上要换成「正在停止」：焦点先放到这一行的标题上，不掉回页面
    panelRef.current
      ?.querySelector<HTMLButtonElement>(
        `[data-invocation-id="${invocation.id}"] .task-title-button`,
      )
      ?.focus({ preventScroll: true });
    const togetherItems = siblings.flatMap((sibling) => {
      const siblingMessage = invocationMessages.get(sibling.messageId);
      const siblingSection = taskSection(sibling);
      return siblingMessage && siblingSection
        ? [
            {
              item: { invocation: sibling, message: siblingMessage, depth: 0 },
              section: siblingSection,
            },
          ]
        : [];
    });
    updateStops((next) => {
      next.set(invocation.id, { phase: "requesting", section, item });
      for (const together of togetherItems) {
        if (!next.has(together.item.invocation.id))
          next.set(together.item.invocation.id, { phase: "stopping", ...together });
      }
    });
    try {
      const updated = await onStop(invocation);
      updateStops((next) => {
        // 留着停之前的样子：「已经多久」照旧从开始、派出时算，不变成「刚刚」
        if (updated?.status === "cancelled")
          next.set(invocation.id, { phase: "stopped", section, item });
        else if (updated && updated.status !== "cancelling") next.delete(invocation.id);
        else next.set(invocation.id, { phase: "stopping", section, item });
      });
    } catch (reason) {
      updateStops((next) => {
        next.set(invocation.id, {
          phase: "failed",
          section,
          item,
          error: reason instanceof Error ? reason.message : String(reason),
        });
        for (const together of togetherItems) next.delete(together.item.invocation.id);
      });
    }
  }
  const taskTotal =
    taskItems.waiting.length +
    taskItems.attention.length +
    taskItems.running.length +
    taskItems.queued.length;

  // 有调用结束（带回用量）时刷新用量统计
  const usageRefreshKey = useMemo(
    () =>
      invocations
        .filter((invocation) => invocation.usage)
        .map((invocation) => invocation.updatedAt)
        .sort()
        .at(-1) ?? "",
    [invocations],
  );

  const agentRows = useMemo(
    () => (view === "tasks" ? agentRuntimeRows(participants, invocations) : []),
    [invocations, participants, view],
  );

  const isUnread = (message: ChatMessage) =>
    message.seq > (readSeqs[sessionReadKey(message.roomId, message.sessionId)] ?? 0);
  const unreadMentions = mentions.filter(isUnread).length;
  const visibleMentions = mentionFilter === "unread" ? mentions.filter(isUnread) : mentions;

  const items: ResultItem[] =
    view === "search"
      ? searchState.results.map((message) => ({ key: message.id, message }))
      : view === "mentions"
        ? visibleMentions.map((message) => ({
            key: message.id,
            message,
            unread: isUnread(message),
          }))
        : [];

  const activate = (message: ChatMessage, invocation?: Invocation) => {
    if (invocation?.status === "waiting_human" && onOpenTask) onOpenTask(invocation);
    else onOpenMessage(message);
    onClose();
  };

  /** 列表到底：「加载更多」进入视野就接着往前翻一页（翻页失败要人点重试，不自动反复请求） */
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const { loadMore, hasMore, loadingMore, moreFailed } = searchState;
  useEffect(() => {
    const target = loadMoreRef.current;
    if (view !== "search" || !hasMore || moreFailed || !target) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, loadMore, moreFailed, view]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    // Agent 任务：↑↓ 在各行之间移动焦点，Enter / 空格展开或跳转（每行本身是按钮）
    if (view === "tasks") {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const titles = [
        ...(panelRef.current?.querySelectorAll<HTMLButtonElement>(".task-title-button") ?? []),
      ];
      const focused = document.activeElement;
      const index = titles.findIndex((title) => title === focused);
      if (titles.length === 0 || (index < 0 && focused !== panelRef.current)) return;
      event.preventDefault();
      const next =
        event.key === "ArrowDown"
          ? (index + 1) % titles.length
          : (Math.max(index, 0) - 1 + titles.length) % titles.length;
      titles[next]?.focus();
      return;
    }
    if (items.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      // 搜索结果到底还有更早的：先加载下一页，不绕回第一条
      if (view === "search" && activeIndex === items.length - 1 && hasMore) {
        loadMore();
        return;
      }
      setActiveIndex((index) => (index + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + items.length) % items.length);
    } else if (event.key === "Enter" && items[activeIndex]) {
      event.preventDefault();
      activate(items[activeIndex].message);
    }
  };

  const title =
    view === "search" ? t("搜索消息") : view === "mentions" ? t("提及我") : t("Agent 任务");

  const listProps = {
    roomName,
    activeIndex,
    onActivate: activate,
    onHover: setActiveIndex,
    now,
  };

  return (
    <AppDialog
      size={view === "search" ? "sm" : view === "mentions" ? "md" : "xl"}
      placement={view === "search" ? "top" : "center"}
      className={`activity-dialog ${view}`}
      title={title}
      header={
        view === "search" ? (
          <Input
            ref={inputRef}
            type="search"
            appearance="plain"
            value={query}
            placeholder={
              roomFilter
                ? t("在 # {0} 里搜索…", { 0: roomName(roomFilter) })
                : t("搜索所有房间的消息…")
            }
            aria-label={t("搜索消息")}
            aria-controls="activity-results"
            aria-activedescendant={items.length ? `activity-option-${activeIndex}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
        ) : undefined
      }
      {...(view === "search"
        ? {
            toolbar: (
              <SearchFilterBar
                rooms={rooms}
                currentRoomId={currentRoomId}
                roomId={roomFilter}
                sender={senderFilter}
                members={memberChoices}
                membersLoading={membersLoading}
                onRoomChange={setRoomFilter}
                onSenderChange={setSenderFilter}
                onMembersOpen={loadMembers}
              />
            ),
          }
        : {})}
      tools={
        <>
          {view === "mentions" && (
            <div className="activity-filter" role="group" aria-label={t("筛选提及")}>
              <Pressable
                aria-pressed={mentionFilter === "unread"}
                onClick={() => {
                  setMentionFilter("unread");
                  setActiveIndex(0);
                }}
              >
                {t("未读{0}", { 0: unreadMentions > 0 ? ` ${unreadMentions}` : "" })}
              </Pressable>
              <Pressable
                aria-pressed={mentionFilter === "all"}
                onClick={() => {
                  setMentionFilter("all");
                  setActiveIndex(0);
                }}
              >
                {t("全部")}
              </Pressable>
            </div>
          )}
          {view === "mentions" && unreadMentions > 0 && (
            <Button size="sm" onClick={onMarkMentionsRead}>
              {t("全部标为已读")}
            </Button>
          )}
        </>
      }
      bodyId="activity-results"
      dialogRef={panelRef}
      {...(view === "search" ? { initialFocus: inputRef } : {})}
      onKeyDown={onKeyDown}
      onClose={onClose}
    >
      {view === "search" &&
        (searchState.status === "idle" ? (
          <p className="activity-empty">
            {t("输入关键词，或按房间、成员筛选。↑↓ 选择，Enter 跳到原文。")}
          </p>
        ) : searchState.status === "error" ? (
          <p className="activity-empty">{t("搜索失败，请稍后重试。")}</p>
        ) : items.length === 0 ? (
          <p className="activity-empty" role="status">
            {searchState.status === "loading"
              ? t("搜索中…")
              : !searchState.query
                ? t("这个范围里还没有消息。")
                : roomFilter || senderFilter
                  ? t("这个范围里没有包含“{0}”的消息。", { 0: searchState.query })
                  : t("没有找到包含“{0}”的消息。", { 0: searchState.query })}
          </p>
        ) : (
          <div
            className={`search-results${searchState.status === "loading" ? " stale" : ""}`}
            aria-busy={searchState.status === "loading"}
          >
            <ResultList items={items} query={searchState.query} {...listProps} />
            {hasMore ? (
              <Button
                ref={loadMoreRef}
                variant="ghost"
                size="sm"
                className="search-load-more"
                loading={loadingMore}
                onClick={loadMore}
              >
                {moreFailed ? t("加载失败，点此重试") : t("加载更多")}
              </Button>
            ) : (
              items.length > 50 && <p className="search-end">{t("没有更早的了")}</p>
            )}
          </div>
        ))}

      {view === "mentions" &&
        (items.length === 0 ? (
          <p className="activity-empty">
            {mentionFilter === "unread" && mentions.length > 0
              ? t("提及都已读完。")
              : t("还没有人在任何房间 @ 你。")}
          </p>
        ) : (
          <ResultList items={items} {...listProps} />
        ))}

      {view === "tasks" && (
        <div className="activity-tasks">
          <div className="activity-tasks-layout">
            <div className="activity-tasks-main">
              {taskTotal === 0 ? (
                <p className="activity-tasks-empty">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path d="m4 8.5 2.5 2.5L12 5.5" />
                  </svg>
                  {t("没有进行中或要处理的任务")}
                </p>
              ) : (
                (
                  [
                    ["waiting", t("等你回答")],
                    ["attention", t("需要处理")],
                    ["running", t("进行中")],
                    ["queued", t("排队")],
                  ] as const
                ).map(([section, label]) =>
                  taskItems[section].length > 0 ? (
                    <section key={section} className="task-section" aria-label={label}>
                      <h3 className="activity-section-label">
                        <span>
                          {label}
                          <span className="task-section-count">{taskItems[section].length}</span>
                        </span>
                        {section === "attention" && onDismiss && (
                          <Tooltip
                            content={t(
                              "把这些失败、被拦、结果未知的调用都标为已处理，记录仍可在消息下查看",
                            )}
                          >
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                onDismiss(taskItems.attention.map(({ invocation }) => invocation))
                              }
                            >
                              {t("全部忽略")}
                            </Button>
                          </Tooltip>
                        )}
                      </h3>
                      <TaskList
                        section={section}
                        label={label}
                        items={taskItems[section]}
                        all={invocations}
                        participants={participants}
                        roomName={roomName}
                        isAgentOnline={isAgentOnline}
                        onOpen={activate}
                        onDismiss={section === "attention" ? onDismiss : undefined}
                        stops={stops}
                        {...(canStop ? { canStop } : {})}
                        onStop={onStop ? (item, from) => void stopTask(item, from) : undefined}
                      />
                    </section>
                  ) : null,
                )
              )}
              {usageRoomId && loadUsage && (
                <UsageSection
                  roomId={usageRoomId}
                  load={loadUsage}
                  refreshKey={usageRefreshKey}
                  participants={participants}
                  {...(onStartTopic ? { onStartTopic } : {})}
                />
              )}
            </div>
            {agentRows.length > 0 && (
              <aside className="activity-tasks-side">
                <AgentRuntimeList
                  rows={agentRows}
                  messageFor={(invocation) => invocationMessages.get(invocation.messageId)}
                  roomName={roomName}
                  isAgentOnline={isAgentOnline}
                  all={invocations}
                  onOpen={activate}
                />
              </aside>
            )}
          </div>
        </div>
      )}
    </AppDialog>
  );
}

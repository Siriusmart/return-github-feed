import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  isGroupChatter,
  type ChatMessage,
  type Invocation,
  type MessagesResponse,
  type MetaResponse,
  type Participant,
} from "@superhive/protocol";
import { attentionKind, attentionTarget, unloadedQuestion } from "./attention";
import { fetchLatestAgentMessage, findLatestAgentMessage } from "./agent-latest-message";
import { localizeServerPayload } from "./server-text";
import type { ProgressTarget } from "./progress";
import { t } from "./i18n";
import { mergeMessages, buildTimeline, type TimelineEntry } from "./timeline";
import { windowStart } from "./chatter-fold";
import { groupInvocationsByMessage } from "./invocations";
import { compactReceiptMeta, isTurnProcessMessage } from "./turn-fold";
import { mayBeInScheduleFold } from "./schedule-fold";
import { EARLIER_PAGE_SIZE } from "./use-earlier-messages";
import type { MessageScroll } from "./use-message-scroll";
import type { ReadingWindow } from "./room-cache";
import { isTypingTarget } from "./shortcuts";
import {
  ALL_SESSIONS,
  gapKey,
  loadedRun,
  recentMessages,
  type HistoryGaps,
  type HistoryPage,
} from "./history-gap";
import type { MessageChanges } from "./message-changes";

/** 跳转时短暂高亮的「另一头」：消息和调用（状态条、过程卡）各一组 */
export type FlashTargets = {
  messageIds: ReadonlySet<string>;
  invocationIds: ReadonlySet<string>;
};
const EMPTY_FLASH: FlashTargets = { messageIds: new Set(), invocationIds: new Set() };

/** 在弹窗里补拉原文时，保留焦点和失败提示，关闭弹窗即取消本次定位。 */
export type JumpDialog = {
  signal: AbortSignal;
  onError: (message: string) => void;
  onLocated?: () => void;
};
type JumpOptions = { focus?: boolean; decisionId?: string; dialog?: JumpDialog | undefined };
type JumpTarget = {
  id: string;
  options?: JumpOptions;
  /** 换了一段来看，前后画面不相连：直接定位，不从原处滚过去 */
  instant?: boolean;
};
type Navigation = { roomId: string };
type CrossRoomTarget = { roomId: string; messageId: string; messageSeq?: number };

/** 从详情主动跳出时，焦点跟到消息本身，不能留在屏外入口或选中「允许」等可直接提交的按钮。 */
function focusMessage(target: HTMLElement) {
  const temporary = !target.hasAttribute("tabindex");
  if (temporary) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  if (temporary) {
    const restore = () => target.removeAttribute("tabindex");
    const root = target.getRootNode();
    if ((root instanceof ShadowRoot || root instanceof Document) && root.activeElement === target)
      target.addEventListener("blur", restore, { once: true });
    else restore();
  }
}

/** 长委派展开后，操作行可能在几屏之外；同一条消息派给多个 Agent 时只对准这一次调用。 */
export function jumpAnchor(target: HTMLElement, decisionId?: string) {
  return decisionId
    ? target.querySelector<HTMLElement>(`.invocation-chip[data-invocation-id="${decisionId}"]`)
    : target.querySelector<HTMLElement>(".question-options");
}

/** 矮窗口的悬浮提醒可能挡住已经在列表内的正文。只在居中会遮字时改贴下沿。 */
function revealMessage(
  list: HTMLElement,
  target: HTMLElement,
  behavior: ScrollBehavior,
  recheck = false,
) {
  const viewport = list.getBoundingClientRect();
  const message = target.getBoundingClientRect();
  const body = target.querySelector(".message-body")?.getBoundingClientRect() ?? message;
  const alerts = list.closest(".workspace")?.querySelector(".corner-dock-anchor .attention-toasts");
  const row = alerts?.getBoundingClientRect();
  const top =
    row && row.left < body.right && row.right > body.left && row.top <= viewport.top + 1
      ? Math.max(viewport.top, row.bottom)
      : viewport.top;
  if (
    recheck &&
    message.top >= viewport.top &&
    message.bottom <= viewport.bottom &&
    body.top >= top
  )
    return;

  const centeredTop =
    viewport.top + (viewport.height - message.height) / 2 + (body.top - message.top);
  const fitsBelow = message.bottom - body.top <= viewport.bottom - top;
  const block = top > viewport.top && centeredTop < top && fitsBelow ? "end" : "center";
  target.scrollIntoView({ block, behavior });
}

/** 离最新不超过这么多条的目标照常往上展开、平滑滚过去；更远的只挂目标附近一段，直接定位 */
const JUMP_EXPAND_LIMIT = 150;
/** 跳到远处时，目标上面先挂几行、下面先挂几条，够铺满屏幕；再往两头滚时接着挂 */
const JUMP_ROWS_BEFORE = 20;
const JUMP_ROWS_AFTER = 50;
/** 跳到没载入的消息时，向服务器取目标之前多少条 */
const JUMP_PAGE_BEFORE = 50;

/** 消息列表的渲染窗口：只挂载当前话题里最近的一段，更早的按需展开 */
export function useMessageWindow({
  messages: allMessages,
  gaps,
  invocations,
  participants,
}: {
  messages: ChatMessage[];
  /** 这个会话里的断档（见 history-gap.ts） */
  gaps?: readonly number[] | undefined;
  invocations?: ReadonlyMap<string, Invocation>;
  participants?: readonly Participant[];
}) {
  // 渲染窗口：只挂载最近的一段消息，重房间切换时的同步提交成本与内存尖峰被限定为常量；
  // 更早的消息按需点击展开（数据仍全量在 messages 中，仅渲染被窗口化）
  const [visibleLimit, setVisibleLimit] = useState(25);
  // 手动展开过程或回执时保留窗口首条。新消息只追加，不裁掉上面的长消息，
  // 否则原位再点可能命中另一项任务的「停止」。回到底部后恢复正常窗口。
  const [readingStart, setReading] = useState<ReadingWindow>();
  const readingRef = useRef(readingStart);
  const setReadingStart = useCallback((next: ReadingWindow | undefined) => {
    readingRef.current = next;
    setReading(next);
  }, []);
  const releaseWindow = useCallback(() => {
    const held = readingRef.current;
    if (!held) return;
    setReadingStart(undefined);
    // 在旧消息里往上翻了多少页，都不能带回最新消息那头一起挂载。
    if (held.restore !== undefined) setVisibleLimit(held.restore);
  }, [setReadingStart]);
  const extendWindow = useCallback(() => {
    const held = readingRef.current;
    if (held) setReadingStart({ ...held, size: held.size + EARLIER_PAGE_SIZE });
  }, [setReadingStart]);
  // 断档两头的消息不能画在一起：固定着的那条在哪一段就只看哪一段，其余时候看最近的。
  const { messages, end: detachedAt } = useMemo(() => {
    const held = readingStart && loadedRun(allMessages, gaps, readingStart.seq);
    return held?.messages.length ? held : loadedRun(allMessages, gaps);
  }, [allMessages, gaps, readingStart]);
  // 默认只显示当前话题（最近一条话题分隔之后）；更早的话题折叠，按需展开。
  // 展开状态绑定到分隔消息本身：开启新话题或切换房间后自动重新折叠
  const [expandedTopicId, setExpandedTopicId] = useState<string>();
  const currentTopic = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const { kind, id, seq } = messages[index]!;
      if (kind === "topic") return { index, id, seq };
    }
    return undefined;
  }, [messages]);
  const readingEarlierTopic =
    readingStart?.restore !== undefined &&
    currentTopic !== undefined &&
    readingStart.seq < currentTopic.seq;
  const earlierTopicCount =
    currentTopic &&
    expandedTopicId !== currentTopic.id &&
    detachedAt === undefined &&
    !readingEarlierTopic
      ? currentTopic.index
      : 0;
  const topicMessages = useMemo(
    () => (earlierTopicCount > 0 ? messages.slice(earlierTopicCount) : messages),
    [messages, earlierTopicCount],
  );
  // 计行和消息列表共用调用分组，避免把运行中的进度当作已经收起。
  const invocationsByMessage = useMemo(
    () => invocations && groupInvocationsByMessage(invocations),
    [invocations],
  );
  const humanNames = useMemo(
    () =>
      new Set(
        participants?.filter((p) => p.type === "human").map((p) => p.username.toLocaleLowerCase()),
      ),
    [participants],
  );
  const { hiddenCount, end } = useMemo(() => {
    const isHuman = (name: string) => humanNames.has(name.toLocaleLowerCase());
    // 固定着的那条折在更早的话题里时，照常看当前话题
    if (readingStart && !(earlierTopicCount > 0 && readingStart.seq < topicMessages[0]!.seq)) {
      const held = topicMessages.findIndex((message) => message.seq >= readingStart.seq);
      if (held >= 0) {
        // 翻旧消息从原首行向前数。下方只预留一页，靠近末尾时再挂载下一页，
        // 避免长时间停留时无限追加节点，或大批消息挤走正在读的回执。
        const rows = visibleLimit - readingStart.limit;
        return {
          hiddenCount: windowStart(topicMessages, rows, isHuman, invocationsByMessage, held),
          end: Math.min(held + readingStart.size, topicMessages.length),
        };
      }
    }
    return {
      hiddenCount: windowStart(topicMessages, visibleLimit, isHuman, invocationsByMessage),
      end: topicMessages.length,
    };
  }, [
    topicMessages,
    earlierTopicCount,
    visibleLimit,
    humanNames,
    invocationsByMessage,
    readingStart,
  ]);
  const timeline = useMemo(
    () => buildTimeline(topicMessages.slice(hiddenCount, end)),
    [topicMessages, hiddenCount, end],
  );
  /** 从现在的首行固定住。detached：这一段后面可能多出一处断档，和跳转到旧消息时一样看待 */
  function heldWindow(detached = false): ReadingWindow | undefined {
    const first = timeline[0]?.message;
    if (!first || first.seq === readingStart?.seq) return readingStart;
    // 跳转后往上翻过、又展开了过程：换成从现在的首行固定，仍记着是跳转来的
    const restore = readingStart?.restore ?? (detached ? visibleLimit : undefined);
    return {
      seq: first.seq,
      limit: visibleLimit,
      size: timeline.length + EARLIER_PAGE_SIZE,
      ...(restore !== undefined && { restore }),
    };
  }
  function holdWindow(detached = false) {
    const held = heldWindow(detached);
    if (held !== readingStart) setReadingStart(held);
  }

  /**
   * 为跳转准备好目标附近的一段。placed：目标已在要显示的这段里，false 是离最新不远、照常往上展开就行；
   * instant：显示的内容整段换过，和原来的画面不相连。
   */
  function readAround(messageId: string): { placed: boolean; instant: boolean } {
    const restore = readingRef.current?.restore;
    const jumped = restore !== undefined;
    // 在旧消息里又点了附近的引用：目标就在这一段里，不换内容，照常滚过去
    if (jumped && timeline.some(({ message }) => message.id === messageId))
      return { placed: true, instant: false };
    const found = allMessages.find((message) => message.id === messageId);
    if (!found) return { placed: false, instant: false };
    const run = loadedRun(allMessages, gaps, found.seq);
    const target = run.messages.indexOf(found);
    if (
      run.end === undefined &&
      run.messages.length - target <= Math.max(visibleLimit, JUMP_EXPAND_LIMIT)
    )
      return { placed: false, instant: jumped };
    const start = windowStart(
      run.messages,
      JUMP_ROWS_BEFORE,
      (name) => humanNames.has(name.toLocaleLowerCase()),
      invocationsByMessage,
      target + 1,
    );
    // 连着跳几次时仍记最初那次的条数，回到最新后和跳转前一样。
    const limit = restore ?? visibleLimit;
    setVisibleLimit(limit);
    setReadingStart({
      seq: run.messages[start]!.seq,
      limit,
      size: target - start + 1 + JUMP_ROWS_AFTER,
      restore: limit,
    });
    return { placed: true, instant: true };
  }

  return {
    invocationsByMessage,
    /** 正在看的那一段：最近的消息，或跳转取回的旧段。段内连续 */
    loaded: messages,
    /** 正在看跳转取回的旧段时，它后面那处断档 */
    detachedAt,
    readAround,
    reading: readingStart,
    restoreReading: setReadingStart,
    extendWindow,
    visibleLimit,
    setVisibleLimit,
    heldWindow,
    holdWindow,
    releaseWindow,
    loadNewer: end < topicMessages.length ? extendWindow : undefined,
    expandedTopicId,
    setExpandedTopicId,
    currentTopic,
    earlierTopicCount,
    hiddenCount,
    timeline,
  };
}

/** 跳到某条消息：扩大渲染窗口、补拉还没载入的更早消息、切房间后再定位，滚过去并短暂高亮 */
export function useMessageJump({
  studio = false,
  onOpenStudioMessage,
  sessionId,
  switchSession,
  messages,
  gaps,
  messagesLoaded,
  changes,
  addHistory,
  firstSeq,
  meta,
  authToken,
  base,
  currentRoomId,
  currentRoomIdRef,
  readAround,
  setVisibleLimit,
  setExpandedTopicId,
  setOpenMachineIds,
  setExpandedChatterIds,
  setExpandedTurnIds,
  setExpandedScheduleIds,
  closeMobilePanel,
  setError,
  setGotoNotice,
  scroll,
  timeline,
  prunedThrough,
}: {
  /** 工作室在原地展示目标，不改变背后对话流的阅读窗口。 */
  studio?: boolean;
  /** 打开工作室消息详情前关闭互斥弹层（如分享对话框）。 */
  onOpenStudioMessage?: (() => void) | undefined;
  messages: ChatMessage[];
  /** 各会话里还没载入的断档，见 history-gap.ts */
  gaps: HistoryGaps;
  messagesLoaded: boolean;
  sessionId?: string | undefined;
  switchSession?: (id?: string) => void;
  changes: MessageChanges;
  addHistory: (
    pages: readonly HistoryPage[],
    since: number,
    options?: { fresh?: boolean },
  ) => boolean;
  /** 房间现存最早一条的 seq。旧服务端不给，也不认 beforeSeq，就不往目标之前取 */
  firstSeq: number | undefined;
  meta: MetaResponse | undefined;
  authToken: string | undefined;
  base: string;
  currentRoomId: string;
  currentRoomIdRef: RefObject<string>;
  /** 目标离得远时只挂它附近一段，见 useMessageWindow */
  readAround: (messageId: string) => { placed: boolean; instant: boolean };
  setVisibleLimit: Dispatch<SetStateAction<number>>;
  setExpandedTopicId: Dispatch<SetStateAction<string | undefined>>;
  setOpenMachineIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setExpandedChatterIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setExpandedTurnIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setExpandedScheduleIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setGotoNotice: Dispatch<SetStateAction<string | undefined>>;
  scroll: MessageScroll;
  timeline: TimelineEntry[];
  /** 按保留设置删到了哪条（见 useRoomData） */
  prunedThrough?: number | undefined;
}) {
  const {
    messageListRef,
    bottomAnimationRef,
    detachAnimationCancelRef,
    releaseBottomPin,
    holdTarget,
    releasePlace,
  } = scroll;
  const [highlightedMessageId, setHighlightedMessageId] = useState<string>();
  const [pendingJump, setPendingJump] = useState<JumpTarget>();
  const instantJumpRef = useRef(false);
  const [studioMessage, setStudioMessage] = useState<{
    roomId: string;
    sessionId: string | undefined;
    id: string;
    decisionId: string | undefined;
  }>();
  if (
    studioMessage &&
    (!studio ||
      studioMessage.roomId !== currentRoomId ||
      studioMessage.sessionId !== sessionId ||
      !messages.some((m) => m.id === studioMessage.id))
  ) {
    setStudioMessage(undefined);
  }
  const [decisionId, setDecisionId] = useState<string>();
  /** 先补拉消息，载入后再跳。等你决定的提醒还要记着是哪条操作行。 */
  const [pendingLocate, setPendingLocate] = useState<JumpTarget & { navigation: Navigation }>();
  // 切换房间后待定位的消息（在新房间快照到达后再滚动过去）；带序号的不在最近记录里时先补拉
  const [crossRoomJump, setCrossRoomTarget] = useState<CrossRoomTarget>();
  const [attentionJump, setAttentionJump] = useState<{
    navigation: Navigation;
    invocation: Invocation;
    triggerSeq?: number;
    options?: JumpOptions;
  }>();
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const gapsRef = useRef(gaps);
  gapsRef.current = gaps;
  const prunedThroughRef = useRef(prunedThrough);
  prunedThroughRef.current = prunedThrough;
  // 补拉、搜索回来时的闭包可能是旧的，按最新的消息算窗口。
  const readAroundRef = useRef(readAround);
  readAroundRef.current = readAround;
  const searchAbortRef = useRef<AbortController | undefined>(undefined);
  const onOpenStudioMessageRef = useRef(onOpenStudioMessage);
  onOpenStudioMessageRef.current = onOpenStudioMessage;

  // 手动切换或发起另一次定位时，旧请求和已排队的跳转一起失效。即使切回原会话也不能恢复旧请求。
  const navigationRef = useRef<Navigation>({ roomId: currentRoomId });
  const beginNavigation = useCallback((roomId: string) => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = undefined;
    const navigation = { roomId };
    navigationRef.current = navigation;
    setPendingJump(undefined);
    setPendingLocate(undefined);
    setAttentionJump(undefined);
    setCrossRoomTarget(undefined);
    return navigation;
  }, []);
  useEffect(() => () => searchAbortRef.current?.abort(), []);
  // 从提醒或搜索结果跨房间跳转时，目标会先于新房间快照登记，保留这一次定位。
  const enteringRoom = useCallback(
    (roomId: string) => {
      if (navigationRef.current.roomId !== roomId) beginNavigation(roomId);
    },
    [beginNavigation],
  );
  const setCrossRoomJump = useCallback(
    (target: CrossRoomTarget) => {
      beginNavigation(target.roomId);
      setCrossRoomTarget(target);
    },
    [beginNavigation],
  );
  const setCrossRoomJumpId = (messageId: string | undefined, roomId = currentRoomId) => {
    if (messageId) setCrossRoomJump({ roomId, messageId });
    else beginNavigation(roomId);
  };

  // 同一次跳转沿用同一份 options，等快照、补拉、展开历史到目标挂载都不能重置用户的选择。
  const focusRequest = attentionJump?.options ?? pendingLocate?.options ?? pendingJump?.options;
  const focusMoved = useRef(false);
  useEffect(() => {
    if (!focusRequest?.focus) return;
    focusMoved.current = false;
    const cancelFocus = () => {
      focusMoved.current = true;
    };
    document.addEventListener("focusin", cancelFocus, { capture: true, once: true });
    return () => document.removeEventListener("focusin", cancelFocus, true);
  }, [focusRequest]);

  async function fetchMessages(
    roomId: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<MessagesResponse> {
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      { headers: { Authorization: `Bearer ${authToken}` }, ...(signal && { signal }) },
    );
    if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
    return localizeServerPayload((await response.json()) as MessagesResponse);
  }

  /** 会话最近的一页。一条都没载入时和跳转目标一起取，免得回到最新时是空的 */
  async function fetchRecent(
    roomId: string,
    sessionId: string | undefined,
    scope: string,
    signal?: AbortSignal,
  ): Promise<HistoryPage[]> {
    const loaded = recentMessages(messagesRef.current, gapsRef.current).some(
      (message) => gapKey(message.sessionId) === gapKey(sessionId),
    );
    // 旧服务端不认 beforeSeq，会从头给一页，不能要
    if (loaded || firstSeq === undefined) return [];
    const { messages: rows } = await fetchMessages(
      roomId,
      `beforeSeq=${Number.MAX_SAFE_INTEGER}&limit=${EARLIER_PAGE_SIZE}${scope}`,
      signal,
    );
    if (!rows.length) return [];
    const from = rows.length < EARLIER_PAGE_SIZE ? 0 : rows[0]!.seq;
    return [{ sessionId, messages: rows, from, to: Infinity }];
  }

  /** 只取目标前后各一小段，离最新再远也是这么多；往两头滚时再接着取。scope 是查询里的会话参数。 */
  async function fetchAround(
    roomId: string,
    { seq, sessionId }: { seq: number; sessionId?: string | undefined },
    scope: string,
    signal?: AbortSignal,
  ) {
    const [before, after, recent] = await Promise.all([
      firstSeq !== undefined &&
        fetchMessages(roomId, `beforeSeq=${seq}&limit=${JUMP_PAGE_BEFORE}${scope}`, signal),
      fetchMessages(roomId, `afterSeq=${seq - 1}&limit=${EARLIER_PAGE_SIZE}${scope}`, signal),
      fetchRecent(roomId, sessionId, scope, signal),
    ]);
    const rows = [...(before ? before.messages : []), ...after.messages];
    const reachesFirst = before && before.messages.length < JUMP_PAGE_BEFORE;
    const reachesLatest = after.messages.length < EARLIER_PAGE_SIZE;
    const pages: HistoryPage[] = [
      {
        sessionId,
        messages: rows,
        from: reachesFirst ? 0 : Math.min(rows[0]?.seq ?? seq, seq),
        to: reachesLatest ? Infinity : rows.at(-1)!.seq,
      },
      ...recent,
    ];
    return { pages, prunedThrough: after.prunedThrough ?? 0 };
  }

  function locateAttention(invocation: Invocation, triggerSeq?: number, options?: JumpOptions) {
    if (window.matchMedia?.("(max-width: 1100px)").matches) closeMobilePanel(false);
    const navigation = beginNavigation(invocation.roomId);
    setAttentionJump({
      navigation,
      invocation,
      options:
        attentionKind(invocation) === "decide"
          ? { ...options, decisionId: invocation.id }
          : options,
      ...(triggerSeq === undefined ? {} : { triggerSeq }),
    });
  }

  useEffect(() => {
    if (
      !attentionJump ||
      attentionJump.invocation.roomId !== currentRoomId ||
      !messagesLoaded ||
      !meta ||
      !authToken
    )
      return;
    let cancelled = false;
    const { invocation, triggerSeq } = attentionJump;
    const { navigation } = attentionJump;
    const dialog = attentionJump.options?.dialog;
    const valid = () =>
      !cancelled &&
      !dialog?.signal.aborted &&
      navigationRef.current === navigation &&
      currentRoomIdRef.current === invocation.roomId;
    const request = async (query: string) => {
      const response = await fetch(
        `${base}/api/rooms/${encodeURIComponent(invocation.roomId)}/messages?${query}${invocation.sessionId ? "&sessionId=" + invocation.sessionId : ""}`,
        {
          headers: { Authorization: `Bearer ${authToken}` },
          ...(dialog && { signal: dialog.signal }),
        },
      );
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
      return localizeServerPayload((await response.json()) as MessagesResponse);
    };
    const scope = invocation.sessionId ? "&sessionId=" + invocation.sessionId : "";
    const { sessionId } = invocation;
    /** 按已有的和取回的消息认出要跳到哪条，提问已经不在时退回触发消息 */
    const pick = (rows: ChatMessage[], historyComplete: boolean) => {
      const combined = mergeMessages(rows, messagesRef.current);
      const resolved = attentionTarget(invocation, combined);
      const messageId = historyComplete ? resolved.messageId : invocation.messageId;
      return (
        combined.find((message) => message.id === messageId && !message.deletedAt) ??
        combined.find((message) => message.id === invocation.messageId)
      );
    };
    const gather = async () => {
      const loaded: ChatMessage[] = [];
      let pages: HistoryPage[] = [];
      let historyComplete = true;
      const around = async (seq: number) => {
        ({ pages } = await fetchAround(
          invocation.roomId,
          { seq, sessionId },
          scope,
          dialog?.signal,
        ));
        loaded.push(...pages.flatMap((page) => page.messages));
      };
      const initial = attentionTarget(invocation, messagesRef.current);
      let target = messagesRef.current.find(
        (message) => message.id === initial.messageId && !message.deletedAt,
      );
      const question = attentionKind(invocation) === "question";
      if (question && initial.messageId === invocation.messageId) target = undefined;
      // 调用上记下了提问（新服务端）：没载入就直接取提问前后的一段，不用从触发消息往后一页页找
      const pending = question ? unloadedQuestion(invocation, messagesRef.current) : undefined;
      if (!target && pending) {
        await around(pending.messageSeq);
        target = loaded.find((message) => message.id === pending.messageId && !message.deletedAt);
      } else if (
        question &&
        target?.replyToMessageId &&
        target.replyToMessageId === invocation.replyMessageId &&
        !messagesRef.current.some((item) => item.id === invocation.replyMessageId)
      ) {
        // 快照刚好从这张卡开始。即使分析已撤回或补拉失败，也可以定位到已有的卡。
        const previous = await request(`afterSeq=${Math.max(0, target.seq - 2)}&limit=1`).catch(
          () => undefined,
        );
        const reply = previous?.messages[0];
        if (reply?.id === target.replyToMessageId) {
          loaded.push(reply);
          pages = [{ sessionId, messages: [reply], from: reply.seq, to: target.seq - 1 }];
        }
      } else if (!target && !question) {
        const result = await request(`messageId=${encodeURIComponent(initial.messageId)}&limit=1`);
        const found = result?.messages.find(
          (message) => message.id === initial.messageId && !message.deletedAt,
        );
        if (found && valid()) {
          await around(found.seq);
          target = loaded.find((message) => message.id === found.id && !message.deletedAt);
        }
      }
      if (!target && !pending) {
        const trigger = messagesRef.current.find((message) => message.id === invocation.messageId);
        let afterSeq = trigger?.seq ?? triggerSeq;
        let next = await request(
          afterSeq === undefined
            ? `messageId=${encodeURIComponent(invocation.messageId)}&limit=500`
            : `afterSeq=${afterSeq - 1}&limit=500`,
        );
        const scanned: ChatMessage[] = [];
        let reachesLatest = false;
        for (let count = 0; next && count < 10 && valid(); count += 1) {
          scanned.push(...next.messages);
          afterSeq = next.messages.at(-1)?.seq;
          reachesLatest = afterSeq === undefined || afterSeq >= next.latestSeq;
          if (!question || afterSeq === undefined || reachesLatest) break;
          if (count < 9) next = await request(`afterSeq=${afterSeq}&limit=500`);
          else historyComplete = false;
        }
        loaded.push(...scanned);
        // 翻过的几页只为找到提问，不都放进列表，和别的跳转一样只截取它附近的一段。
        const found = pick(loaded, historyComplete);
        const index = found ? scanned.findIndex((message) => message.id === found.id) : -1;
        if (index >= 0 && !messagesRef.current.some((message) => message.id === found!.id)) {
          const end = index + EARLIER_PAGE_SIZE;
          const rows = scanned.slice(Math.max(0, index - JUMP_PAGE_BEFORE), end);
          pages = [
            {
              sessionId,
              messages: rows,
              from: rows[0]!.seq,
              to: reachesLatest && end >= scanned.length ? Infinity : rows.at(-1)!.seq,
            },
            ...(await fetchRecent(invocation.roomId, sessionId, scope, dialog?.signal)),
          ];
        }
      }
      return { loaded, pages, historyComplete };
    };
    const resolve = async () => {
      const { result, since } = await changes.fetch(gather);
      if (!valid()) return;
      const target = pick(changes.apply(result.loaded, since), result.historyComplete);
      setAttentionJump(undefined);
      if (!target || (result.pages.length && !addHistory(result.pages, since))) {
        (dialog?.onError ?? setGotoNotice)(t("这条消息已经不在了，可能被撤回或房间被清空。"));
        return;
      }
      setPendingLocate({ id: target.id, options: attentionJump.options, navigation });
    };
    void resolve().catch((reason: unknown) => {
      if (!valid()) return;
      setAttentionJump(undefined);
      const error = reason instanceof Error ? reason.message : String(reason);
      if (dialog) return dialog.onError(error);
      setError(error);
      const trigger = messagesRef.current.find((message) => message.id === invocation.messageId);
      if (trigger) setPendingLocate({ id: trigger.id, options: attentionJump.options, navigation });
    });
    return () => {
      cancelled = true;
    };
  }, [attentionJump, currentRoomId, messagesLoaded, meta, authToken]);
  /**
   * 跳转时另一头也闪一下：从过程卡跳到原消息时闪卡片，从状态条跳到过程卡时闪状态条，
   * 从回复跳回原问题时闪回复。和目标的高亮同时开始、同样 2.2 秒
   */
  const [flash, setFlash] = useState<FlashTargets>(EMPTY_FLASH);
  const flashTimerRef = useRef(0);
  function flashOrigin(targets: { messageIds?: string[]; invocationIds?: string[] }) {
    window.clearTimeout(flashTimerRef.current);
    setFlash({
      messageIds: new Set(targets.messageIds),
      invocationIds: new Set(targets.invocationIds),
    });
    flashTimerRef.current = window.setTimeout(() => setFlash(EMPTY_FLASH), 2200);
  }
  useEffect(() => () => window.clearTimeout(flashTimerRef.current), []);

  // 点击已完成的调用跳到 Agent 回复：等目标消息挂载（可能需要先扩大渲染窗口）后再滚动并短暂高亮
  useEffect(() => {
    if (!pendingJump) return;
    const list = messageListRef.current;
    const root = list?.shadowRoot ?? list;
    const target = root?.querySelector<HTMLElement>(`[data-message-id="${pendingJump.id}"]`);
    if (!list || !target) return;
    setPendingJump(undefined);
    // 切回会话时，恢复旧位置的 scroll 事件可能晚于这里。平滑定位期间即使
    // 仍在底部附近，也要等真正滚回底部才恢复跟随，否则内容变高会打断定位。
    releaseBottomPin();
    if (pendingJump.options?.focus && !focusMoved.current) focusMessage(target);
    const reduce =
      document.documentElement.dataset.reduceMotion === "true" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const anchor = jumpAnchor(target, pendingJump.options?.decisionId);
    // 列表的 CSS 是平滑滚动，auto 仍会从原处滚过去，要用 instant 才是直接定位
    const behavior = pendingJump.instant ? "instant" : reduce ? "auto" : "smooth";
    instantJumpRef.current = Boolean(pendingJump.instant);
    if (anchor) anchor.scrollIntoView({ block: "center", behavior });
    else revealMessage(list, target, behavior);
    setDecisionId(pendingJump.options?.decisionId);
    setHighlightedMessageId(pendingJump.id);
  }, [pendingJump, timeline, releaseBottomPin]);

  useEffect(() => {
    if (!highlightedMessageId) return;
    const list = messageListRef.current;
    const root = list?.shadowRoot ?? list;
    const target = root?.querySelector<HTMLElement>(`[data-message-id="${highlightedMessageId}"]`);
    const anchor = target && jumpAnchor(target, decisionId);
    // 刚换上的一段还在排版（Markdown、图片），目标会被挤走，也要跟着对准
    const instant = instantJumpRef.current;
    const settling = Boolean(anchor) || instant;
    const behavior = instant ? "instant" : "auto";
    const align = (reflow = false) => {
      if (!target || !list || !root?.contains(target)) return;
      // 「回到最新」在列表外，不会触发下面的滚动输入监听。
      if (reflow && scroll.nearBottomRef.current) return;
      if (anchor) anchor.scrollIntoView({ block: "center", behavior });
      else revealMessage(list, target, reflow ? "instant" : behavior, true);
    };
    let observer: ResizeObserver | undefined;
    let frame = 0;
    let moved = false;
    const stop = () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
    };
    const stopForUserInput = (event: Event) => {
      // 在输入框里打字不会滚动列表
      if (event.type === "keydown" && isTypingTarget(event.target)) return;
      moved = true;
      stop();
    };
    if (list && target) {
      if (anchor) align();
      if (typeof ResizeObserver !== "undefined") {
        let height = list.clientHeight;
        let contentHeight = list.scrollHeight;
        observer = new ResizeObserver(() => {
          // 初次观察不打断平滑滚动。Markdown、图片改变正文高度时，普通跳转
          // 也要在绘制前检查目标是否被挤出视口。
          const previous = height;
          height = list.clientHeight;
          const reflow = contentHeight !== list.scrollHeight;
          contentHeight = list.scrollHeight;
          if (!settling && (!height || (!reflow && height >= previous))) return;
          cancelAnimationFrame(frame);
          // 直接定位的在绘制前就对准：机器忙时下一帧可能要等上一秒，先停在偏的位置再跳一下
          if (instant || (!anchor && reflow)) align(true);
          else frame = requestAnimationFrame(() => align());
        });
        observer.observe(list);
        observer.observe(target);
        if (target.parentElement) observer.observe(target.parentElement);
      }
      list.addEventListener("wheel", stopForUserInput, { passive: true });
      list.addEventListener("touchstart", stopForUserInput, { passive: true });
      list.addEventListener("pointerdown", stopForUserInput);
      document.addEventListener("keydown", stopForUserInput);
    }
    const timer = window.setTimeout(() => {
      if (!moved && !scroll.nearBottomRef.current) {
        // 最后一帧的重排可能还没触发观察回调，先对准再记下位置。
        if (!anchor) align(true);
        holdTarget(highlightedMessageId);
      }
      setHighlightedMessageId(undefined);
    }, 2200);
    return () => {
      window.clearTimeout(timer);
      stop();
      list?.removeEventListener("wheel", stopForUserInput);
      list?.removeEventListener("touchstart", stopForUserInput);
      list?.removeEventListener("pointerdown", stopForUserInput);
      document.removeEventListener("keydown", stopForUserInput);
    };
  }, [highlightedMessageId, decisionId]);

  // 切到目标房间并拿到快照后再定位；不在最近加载的记录里时给出提示
  useEffect(() => {
    if (!crossRoomJump || crossRoomJump.roomId !== currentRoomId || !messagesLoaded) return;
    setCrossRoomTarget(undefined);
    const { messageId, messageSeq } = crossRoomJump;
    if (messages.some((message) => message.id === messageId)) {
      jumpToMessage(messageId);
    } else if (messageSeq !== undefined) {
      void locateMessage({ messageId, messageSeq });
    } else if (switchSession) {
      void locateMessage({ messageId });
    } else {
      setError(t("这条消息较早，不在最近加载的记录里。"));
    }
  }, [crossRoomJump, messages, messagesLoaded, currentRoomId]);

  // 补拉的消息合进来之后再跳
  useEffect(() => {
    if (
      !pendingLocate ||
      pendingLocate.navigation !== navigationRef.current ||
      !messages.some((message) => message.id === pendingLocate.id)
    )
      return;
    setPendingLocate(undefined);
    jumpToMessage(pendingLocate.id, pendingLocate.options);
  });

  function jumpToMessage(messageId: string, options?: JumpOptions) {
    if (options?.dialog?.signal.aborted) return;
    const currentMessages = messagesRef.current;
    const message = currentMessages.find((item) => item.id === messageId);
    if (!message) {
      if (switchSession) void locateMessage({ messageId }, options);
      return;
    }
    const activeSessionId = sessionIdRef.current;
    if (options?.dialog) {
      if (message.deletedAt || (!switchSession && message.sessionId !== activeSessionId)) {
        options.dialog.onError(t("这条消息已经不在了，可能被撤回或房间被清空。"));
        return;
      }
      // 只在找到目标后交接弹窗。跨会话定位不能被原弹窗卸载时的取消信号打断。
      options.dialog.onLocated?.();
      options = { ...options, dialog: undefined };
    }
    const navigation = beginNavigation(currentRoomIdRef.current);
    if (switchSession && message.sessionId !== activeSessionId) {
      switchSession(message.sessionId);
      setPendingLocate({ id: messageId, options, navigation });
      return;
    }
    if (studio) {
      if (message.sessionId !== activeSessionId || message.roomId !== currentRoomIdRef.current)
        return;
      onOpenStudioMessageRef.current?.();
      setStudioMessage({
        roomId: message.roomId,
        sessionId: activeSessionId,
        id: messageId,
        decisionId: options?.decisionId,
      });
      return;
    }
    const visible = currentMessages.filter((item) => item.sessionId === activeSessionId);
    const index = visible.indexOf(message);
    if (index < 0) return;
    setOpenMachineIds((current) => new Set(current).add(messageId));
    // 跳到折起来的群闲聊：先把那一段展开（搜索结果、引用、#message 链接都走这里）
    if (isGroupChatter(message))
      setExpandedChatterIds((current) => new Set(current).add(messageId));
    // 跳到折进同轮过程的进度/委派，或并入结果消息的紧凑回执：先把对应折叠块展开
    if (isTurnProcessMessage(message) || compactReceiptMeta(message))
      setExpandedTurnIds?.((current) => new Set(current).add(messageId));
    // 跳到折进连续定时批次的触发、汇报或子过程：先把对应定时批次展开
    if (mayBeInScheduleFold(message, visible))
      setExpandedScheduleIds?.((current) => new Set(current).add(messageId));
    const { placed, instant } = readAroundRef.current(messageId);
    if (placed) {
      setPendingJump({ id: messageId, options, instant });
      return;
    }
    // 搜索、提醒或引用的目标可能在阅读窗口之后，先恢复按最新消息定位。
    scroll.releaseWindow?.();
    const topic = visible.filter((item) => item.kind === "topic").at(-1);
    if (topic && message.seq < topic.seq) setExpandedTopicId(topic.id);
    const needed = visible.length - index;
    setVisibleLimit((current) => (needed > current ? needed + 10 : current));
    setPendingJump({ id: messageId, options, instant });
  }

  /**
   * 跳到对话流里某次调用的「思考中」过程卡：卡片挂在触发消息下面（合批的挂在最早一条下面），
   * 合在同一轮里的几条调用都认得出这张卡。找不到卡片（已经结束收起，或触发消息在渲染窗口外还没挂上）时
   * 返回 false，由调用方决定退回到哪里
   */
  function jumpToProcess(invocationId: string, origin?: { invocationIds?: string[] }): boolean {
    // 让调用方按过程卡的宿主消息打开详情，不滚动背后的对话流。
    if (studio) return false;
    const list = messageListRef.current;
    const root = list?.shadowRoot ?? list;
    const card = root?.querySelector<HTMLElement>(
      `.thinking-card[data-invocation-id="${invocationId}"], .thinking-card[data-batch-ids~="${invocationId}"]`,
    );
    if (!card) return false;
    beginNavigation(currentRoomId);
    cancelAnimationFrame(bottomAnimationRef.current);
    bottomAnimationRef.current = 0;
    detachAnimationCancelRef.current?.();
    releasePlace();
    const reduce =
      document.documentElement.dataset.reduceMotion === "true" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    flashOrigin({ invocationIds: [invocationId, ...(origin?.invocationIds ?? [])] });
    return true;
  }

  /**
   * 定位到产物所在的消息：已经载入的直接跳；更早的只取它前后各一小段再跳，不把中间几千条都拉下来。
   * 之后在这里往上翻、往下翻时接着取，翻到和最近的消息接上为止（见 useEarlierMessages）。
   * 窄屏下先收起抽屉，让聊天流露出来。
   */
  /** 「进展」里点一条：有消息 ID 按 ID 找，只有序号（摘要里写的 #1234）按序号找 */
  function locateProgress(target: ProgressTarget) {
    if (target.invocation) {
      locateAttention(target.invocation);
      return;
    }
    const loaded = messages.find((message) =>
      target.messageId ? message.id === target.messageId : message.seq === target.messageSeq,
    );
    if (loaded) void locateMessage({ messageId: loaded.id, messageSeq: loaded.seq });
    else if (target.messageSeq !== undefined)
      void locateMessage({ messageId: target.messageId, messageSeq: target.messageSeq });
  }

  /** messageId 省略时按序号定位 */
  async function locateMessage(
    target: {
      messageId?: string | undefined;
      messageSeq?: number | undefined;
    },
    options?: JumpOptions,
  ) {
    if (window.matchMedia?.("(max-width: 1100px)").matches) closeMobilePanel(false);
    const currentMessages = messagesRef.current;
    const matches = (message: ChatMessage) =>
      target.messageId ? message.id === target.messageId : message.seq === target.messageSeq;
    const present = currentMessages.find(matches);
    const dialog = options?.dialog;
    if (present) {
      jumpToMessage(present.id, options);
      return;
    }
    if (!meta || !authToken) {
      dialog?.onError(t("这条消息较早，不在最近加载的记录里。"));
      return;
    }
    const roomId = currentRoomIdRef.current;
    const navigation = beginNavigation(roomId);
    const valid = () =>
      !dialog?.signal.aborted &&
      navigationRef.current === navigation &&
      roomId === currentRoomIdRef.current;
    const latest = currentMessages.at(-1)?.seq;
    let pruned = 0;
    /** 目标和它附近的几页；目标比已载入的都新时是从最新一条往后补的几页 */
    const load = async (): Promise<HistoryPage[]> => {
      const { messageId, messageSeq } = target;
      if (latest !== undefined && messageSeq !== undefined && messageSeq > latest) {
        // 比已载入的最新一条还新：切回有缓存的房间时，快照和断开期间的补拉还没回来，缓存里还没有它
        const rows: ChatMessage[] = [];
        let to = latest;
        while (to < messageSeq && valid()) {
          const payload = await fetchMessages(
            roomId,
            `afterSeq=${to}&limit=500${switchSession ? "&sessionId=all" : ""}`,
            dialog?.signal,
          );
          pruned = Math.max(pruned, payload.prunedThrough ?? 0);
          rows.push(...payload.messages);
          const next = payload.messages.at(-1)?.seq ?? payload.latestSeq;
          to = next >= payload.latestSeq || next <= to ? Infinity : next;
        }
        const sessionId = switchSession ? ALL_SESSIONS : undefined;
        return [{ sessionId, messages: rows, from: latest + 1, to }];
      }
      let seq = messageSeq;
      let sessionId: string | undefined;
      if (switchSession || seq === undefined) {
        // 各会话的历史是分开的：先看目标在哪个会话，再只取那个会话里它附近的一段
        const payload = await fetchMessages(
          roomId,
          `${messageId && seq === undefined ? "messageId=" + encodeURIComponent(messageId) : "afterSeq=" + ((seq ?? 1) - 1)}&limit=1${switchSession ? "&sessionId=all" : ""}`,
          dialog?.signal,
        );
        pruned = Math.max(pruned, payload.prunedThrough ?? 0);
        const hit = payload.messages.find(matches);
        seq = hit?.seq;
        sessionId = hit?.sessionId;
      }
      if (seq === undefined || !valid()) return [];
      const around = await fetchAround(
        roomId,
        { seq, sessionId },
        switchSession ? "&sessionId=" + gapKey(sessionId) : "",
        dialog?.signal,
      );
      pruned = Math.max(pruned, around.prunedThrough);
      return around.pages;
    };
    let found: ChatMessage | undefined;
    try {
      const { result: pages, since } = await changes.fetch(load);
      if (!valid()) return;
      const rows = pages.flatMap((page) => page.messages);
      // 等的时候可能刚被撤回或清理掉
      found = changes.apply(rows, since).find(matches);
      if (found && !addHistory(pages, since)) found = undefined;
    } catch (reason) {
      if (!valid()) return;
      (dialog?.onError ?? setError)(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    pruned = Math.max(pruned, prunedThroughRef.current ?? 0);
    if (!found || (dialog && found.deletedAt)) {
      // 白板、待办、引用、消息链接、产物指着的旧消息被保留设置删掉了：说清是怎么没的
      (dialog?.onError ?? setGotoNotice)(
        target.messageSeq !== undefined && target.messageSeq <= pruned
          ? t("这条消息已按保留设置删除。")
          : t("这条消息已经不在了，可能被撤回或房间被清空。"),
      );
      return;
    }
    setPendingLocate({ id: found.id, options, navigation });
  }

  /**
   * 跳到右侧成员栏指定 Agent 在本房间最近一条有效发言：
   * 1. 先看当前会话已加载消息（命中即刻跳转、零请求）；
   * 2. 若当前会话可能有未加载的更早历史或房间有其他子会话，向 /api/search 查最近一条（优先当前会话，其次整间房），
   *    再经 locateMessage 取它附近的一段并高亮定位；
   * 3. 别人的只读房间（未放行 /api/search）仅在已加载消息内定位并如实提示。
   */
  async function locateLatestBySender(
    senderName: string,
    context: {
      remote?: boolean;
      hasSessions?: boolean;
      sessionFirstSeq?: number | undefined;
      roomFirstSeq?: number | undefined;
      roomLatestSeq?: number | undefined;
    } = {},
  ) {
    const roomId = currentRoomIdRef.current;
    const startSessionId = sessionIdRef.current;
    // 跳转取回的旧段后面还有没载入的，里面那条不一定是最近的发言；只有问不了服务端时才用它
    const currentMessages = recentMessages(messagesRef.current, gapsRef.current);
    const canSwitchSession = Boolean(switchSession);
    const inSession =
      findLatestAgentMessage(currentMessages, roomId, senderName, startSessionId) ??
      (context.remote
        ? findLatestAgentMessage(messagesRef.current, roomId, senderName, startSessionId)
        : undefined);
    if (inSession) {
      jumpToMessage(inSession.id);
      return;
    }
    const inOtherSession =
      context.hasSessions && canSwitchSession
        ? findLatestAgentMessage(currentMessages, roomId, senderName, "any")
        : undefined;
    const sessionMessages = currentMessages.filter(
      (message) => message.roomId === roomId && message.sessionId === startSessionId,
    );
    const earliestInSession = sessionMessages[0]?.seq;
    const roomEmpty =
      messagesLoaded &&
      currentMessages.length === 0 &&
      (context.roomLatestSeq === 0 || context.roomFirstSeq === 0);
    const currentSessionComplete =
      messagesLoaded &&
      (context.sessionFirstSeq === 0 ||
        (context.sessionFirstSeq !== undefined &&
          earliestInSession !== undefined &&
          earliestInSession <= context.sessionFirstSeq) ||
        (!context.hasSessions &&
          ((context.roomFirstSeq !== undefined &&
            context.roomFirstSeq > 0 &&
            earliestInSession !== undefined &&
            earliestInSession <= context.roomFirstSeq) ||
            roomEmpty)));
    const roomComplete =
      roomEmpty ||
      (messagesLoaded &&
        !context.hasSessions &&
        context.roomFirstSeq !== undefined &&
        context.roomFirstSeq > 0 &&
        currentMessages[0]?.seq !== undefined &&
        currentMessages[0]!.seq <= context.roomFirstSeq);

    const needServer =
      !context.remote &&
      Boolean(meta && authToken) &&
      !roomComplete &&
      (!currentSessionComplete || (Boolean(context.hasSessions) && canSwitchSession));

    if (!needServer) {
      if (inOtherSession) {
        jumpToMessage(inOtherSession.id);
        return;
      }
      beginNavigation(roomId);
      setGotoNotice(
        context.remote && !roomComplete
          ? t("@{0} 在已加载的消息里还没有发过消息。", { 0: senderName })
          : t("@{0} 在这个房间还没有发过消息。", { 0: senderName }),
      );
      return;
    }

    const navigation = beginNavigation(roomId);
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const valid = () =>
      navigationRef.current === navigation &&
      currentRoomIdRef.current === roomId &&
      sessionIdRef.current === startSessionId;
    try {
      const result = await fetchLatestAgentMessage({
        base,
        authToken: authToken!,
        roomId,
        senderName,
        ...(context.hasSessions && (!currentSessionComplete || !canSwitchSession)
          ? { sessionScope: startSessionId ?? "main", fallbackRoom: canSwitchSession }
          : {}),
        signal: controller.signal,
      });
      if (!valid()) return;
      if (searchAbortRef.current === controller) searchAbortRef.current = undefined;
      const found =
        result.message && (canSwitchSession || result.message.sessionId === startSessionId)
          ? result.message
          : undefined;
      if (!found) {
        const freshFallback =
          result.truncated && context.hasSessions && canSwitchSession
            ? findLatestAgentMessage(messagesRef.current, roomId, senderName, "any")
            : undefined;
        if (freshFallback) {
          jumpToMessage(freshFallback.id);
          return;
        }
        setGotoNotice(t("@{0} 在这个房间还没有发过消息。", { 0: senderName }));
        return;
      }
      if (messagesRef.current.some((message) => message.id === found.id)) {
        jumpToMessage(found.id);
        return;
      }
      await locateMessage({ messageId: found.id, messageSeq: found.seq });
    } catch (reason) {
      if (!valid() || (reason instanceof Error && reason.name === "AbortError")) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (searchAbortRef.current === controller) searchAbortRef.current = undefined;
    }
  }

  return {
    studioMessage,
    closeStudioMessage() {
      beginNavigation(currentRoomId);
      setStudioMessage(undefined);
    },
    highlightedMessageId,
    setHighlightedMessageId,
    pendingJumpId: pendingJump?.id,
    pendingLocateId: pendingLocate?.id,
    beginNavigation,
    enteringRoom,
    setCrossRoomJumpId,
    setCrossRoomJump,
    jumpToMessage,
    jumpToProcess,
    flash,
    flashOrigin,
    locateProgress,
    locateAttention,
    locateMessage,
    locateLatestBySender,
  };
}

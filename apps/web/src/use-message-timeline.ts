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
import { EARLIER_PAGE_SIZE } from "./use-earlier-messages";
import type { MessageScroll } from "./use-message-scroll";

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
type JumpTarget = { id: string; options?: JumpOptions };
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

/** 消息列表的渲染窗口：只挂载当前话题里最近的一段，更早的按需展开 */
export function useMessageWindow({
  messages,
  invocations,
  participants,
}: {
  messages: ChatMessage[];
  invocations?: ReadonlyMap<string, Invocation>;
  participants?: readonly Participant[];
}) {
  // 渲染窗口：只挂载最近的一段消息，重房间切换时的同步提交成本与内存尖峰被限定为常量；
  // 更早的消息按需点击展开（数据仍全量在 messages 中，仅渲染被窗口化）
  const [visibleLimit, setVisibleLimit] = useState(25);
  // 手动展开过程或回执时保留窗口首条。新消息只追加，不裁掉上面的长消息，
  // 否则原位再点可能命中另一项任务的「停止」。回到底部后恢复正常窗口。
  const [readingStart, setReadingStart] = useState<{ id: string; limit: number; size: number }>();
  const releaseWindow = useCallback(() => setReadingStart(undefined), []);
  const extendWindow = useCallback(() => {
    setReadingStart((held) => held && { ...held, size: held.size + EARLIER_PAGE_SIZE });
  }, []);
  // 默认只显示当前话题（最近一条话题分隔之后）；更早的话题折叠，按需展开。
  // 展开状态绑定到分隔消息本身：开启新话题或切换房间后自动重新折叠
  const [expandedTopicId, setExpandedTopicId] = useState<string>();
  const currentTopic = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.kind === "topic") return { index, id: messages[index]!.id };
    }
    return undefined;
  }, [messages]);
  const earlierTopicCount =
    currentTopic && expandedTopicId !== currentTopic.id ? currentTopic.index : 0;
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
    if (readingStart) {
      const held = topicMessages.findIndex((message) => message.id === readingStart.id);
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
  }, [topicMessages, visibleLimit, humanNames, invocationsByMessage, readingStart]);
  const timeline = useMemo(
    () => buildTimeline(topicMessages.slice(hiddenCount, end)),
    [topicMessages, hiddenCount, end],
  );
  function holdWindow() {
    const first = timeline[0]?.message;
    if (first && first.id !== readingStart?.id)
      setReadingStart({
        id: first.id,
        limit: visibleLimit,
        size: timeline.length + EARLIER_PAGE_SIZE,
      });
  }

  return {
    invocationsByMessage,
    visibleLimit,
    setVisibleLimit,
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
  messagesLoaded,
  setMessages,
  meta,
  authToken,
  base,
  currentRoomId,
  currentRoomIdRef,
  currentTopic,
  visibleLimit,
  setVisibleLimit,
  setExpandedTopicId,
  setOpenMachineIds,
  setExpandedChatterIds,
  setExpandedTurnIds,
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
  messagesLoaded: boolean;
  sessionId?: string | undefined;
  switchSession?: (id?: string) => void;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  meta: MetaResponse | undefined;
  authToken: string | undefined;
  base: string;
  currentRoomId: string;
  currentRoomIdRef: RefObject<string>;
  currentTopic: { index: number; id: string } | undefined;
  visibleLimit: number;
  setVisibleLimit: Dispatch<SetStateAction<number>>;
  setExpandedTopicId: Dispatch<SetStateAction<string | undefined>>;
  setOpenMachineIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setExpandedChatterIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setExpandedTurnIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  closeMobilePanel: (restoreFocus?: boolean) => void;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setGotoNotice: Dispatch<SetStateAction<string | undefined>>;
  scroll: MessageScroll;
  timeline: TimelineEntry[];
  /** 按保留设置删到了哪条（见 useRoomData） */
  prunedThrough?: number | undefined;
}) {
  const { messageListRef, bottomAnimationRef, detachAnimationCancelRef, releaseBottomPin } = scroll;
  const [highlightedMessageId, setHighlightedMessageId] = useState<string>();
  const [pendingJump, setPendingJump] = useState<JumpTarget>();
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
  const currentTopicRef = useRef(currentTopic);
  currentTopicRef.current = currentTopic;
  const visibleLimitRef = useRef(visibleLimit);
  visibleLimitRef.current = visibleLimit;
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
    const resolve = async () => {
      const loaded: ChatMessage[] = [];
      let historyComplete = true;
      const initial = attentionTarget(invocation, messagesRef.current);
      let target = messagesRef.current.find(
        (message) => message.id === initial.messageId && !message.deletedAt,
      );
      const question = attentionKind(invocation) === "question";
      if (question && initial.messageId === invocation.messageId) target = undefined;
      // 调用上记下了提问（新服务端）：没载入就从提问那条起往后补拉到已载入的最早一条
      // （和 locateMessage 一样连续补，不在列表里留空档），不用从触发消息往后一页页找
      const pending = question ? unloadedQuestion(invocation, messagesRef.current) : undefined;
      if (!target && pending) {
        const earliest =
          messagesRef.current.find((m) => m.sessionId === invocation.sessionId)?.seq ??
          Number.MAX_SAFE_INTEGER;
        // 调研分析与提问连续写入。答复已交付时多取前一条，免得跳转后只剩选项。
        let afterSeq = Math.max(0, pending.messageSeq - (invocation.replyMessageId ? 2 : 1));
        for (
          let page = 0;
          page < 10 && (page === 0 || afterSeq + 1 < earliest) && valid();
          page += 1
        ) {
          const result = await request(`afterSeq=${afterSeq}&limit=500`);
          if (!result?.messages.length) break;
          loaded.push(...result.messages);
          afterSeq = result.messages.at(-1)!.seq;
        }
        target = loaded.find((message) => message.id === pending.messageId && !message.deletedAt);
      } else if (
        question &&
        target?.replyToMessageId &&
        target.replyToMessageId === invocation.replyMessageId &&
        !messagesRef.current.some((item) => item.id === invocation.replyMessageId)
      ) {
        // 快照刚好从这张卡开始。即使分析已撤回或补拉失败，也可以定位到已有的卡。
        const page = await request(`afterSeq=${Math.max(0, target.seq - 2)}&limit=1`).catch(
          () => undefined,
        );
        const reply = page?.messages[0];
        if (reply?.id === target.replyToMessageId) loaded.push(reply);
      } else if (!target && !question) {
        const result = await request(`messageId=${encodeURIComponent(initial.messageId)}&limit=1`);
        loaded.push(...(result?.messages ?? []));
        target = loaded.find((message) => message.id === initial.messageId && !message.deletedAt);
      }
      if (!target && !pending) {
        const trigger = messagesRef.current.find((message) => message.id === invocation.messageId);
        let afterSeq = trigger?.seq ?? triggerSeq;
        let page = await request(
          afterSeq === undefined
            ? `messageId=${encodeURIComponent(invocation.messageId)}&limit=500`
            : `afterSeq=${afterSeq - 1}&limit=500`,
        );
        for (let count = 0; page && count < 10 && valid(); count += 1) {
          loaded.push(...page.messages);
          afterSeq = page.messages.at(-1)?.seq;
          if (
            attentionKind(invocation) !== "question" ||
            afterSeq === undefined ||
            afterSeq >= page.latestSeq
          )
            break;
          if (count < 9) page = await request(`afterSeq=${afterSeq}&limit=500`);
          else historyComplete = false;
        }
      }
      // 补成连续：补拉的这一段接不上已载入的最早一条时，接着往后取到接上为止。
      // 已载入的消息从最早到最新是连续的，往上翻（beforeSeq=最早一条）才不会漏掉中间的
      const earliest =
        messagesRef.current.find((m) => m.sessionId === invocation.sessionId)?.seq ??
        Number.MAX_SAFE_INTEGER;
      for (let afterSeq = loaded.at(-1)?.seq; afterSeq !== undefined && afterSeq + 1 < earliest;) {
        if (!valid()) return;
        const page = await request(`afterSeq=${afterSeq}&limit=500`);
        const next = page?.messages.at(-1)?.seq;
        if (!page || next === undefined || next <= afterSeq) break;
        loaded.push(...page.messages);
        afterSeq = next;
      }
      if (!valid()) return;
      const combined = mergeMessages(loaded, messagesRef.current);
      const resolved = attentionTarget(invocation, combined);
      const messageId = historyComplete ? resolved.messageId : invocation.messageId;
      target =
        combined.find((message) => message.id === messageId && !message.deletedAt) ??
        combined.find((message) => message.id === invocation.messageId);
      setAttentionJump(undefined);
      if (!target) {
        (dialog?.onError ?? setGotoNotice)(t("这条消息已经不在了，可能被撤回或房间被清空。"));
        return;
      }
      setMessages(combined);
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
    const behavior = reduce ? "auto" : "smooth";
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
    const align = () => {
      if (!target || !list || !root?.contains(target)) return;
      if (anchor) anchor.scrollIntoView({ block: "center", behavior: "auto" });
      else revealMessage(list, target, "auto", true);
    };
    let observer: ResizeObserver | undefined;
    let frame = 0;
    const stop = () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
    };
    if (list && target) {
      if (anchor) align();
      if (typeof ResizeObserver !== "undefined") {
        let height = list.clientHeight;
        observer = new ResizeObserver(() => {
          // 定位时「回到最新」可能刚出现，挤掉一行正文。普通消息只在列表
          // 变矮时复查，避免初次观察或内容更新打断平滑滚动。
          const previous = height;
          height = list.clientHeight;
          if (!anchor && (!height || height >= previous)) return;
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(align);
        });
        observer.observe(list);
        if (anchor) {
          observer.observe(target);
          if (target.parentElement) observer.observe(target.parentElement);
        }
      }
      list.addEventListener("wheel", stop, { passive: true });
      list.addEventListener("touchstart", stop, { passive: true });
      list.addEventListener("pointerdown", stop);
      document.addEventListener("keydown", stop);
    }
    const timer = window.setTimeout(() => setHighlightedMessageId(undefined), 2200);
    return () => {
      window.clearTimeout(timer);
      stop();
      list?.removeEventListener("wheel", stop);
      list?.removeEventListener("touchstart", stop);
      list?.removeEventListener("pointerdown", stop);
      document.removeEventListener("keydown", stop);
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
    // 搜索、提醒或引用的目标可能在阅读窗口之后，先恢复按最新消息定位。
    scroll.releaseWindow?.();
    setOpenMachineIds((current) => new Set(current).add(messageId));
    // 跳到折起来的群闲聊：先把那一段展开（搜索结果、引用、#message 链接都走这里）
    if (isGroupChatter(message))
      setExpandedChatterIds((current) => new Set(current).add(messageId));
    // 跳到折进同轮过程的进度/委派，或并入结果消息的紧凑回执：先把对应折叠块展开
    if (isTurnProcessMessage(message) || compactReceiptMeta(message))
      setExpandedTurnIds?.((current) => new Set(current).add(messageId));
    const topic = currentTopicRef.current;
    if (topic && index < topic.index) setExpandedTopicId(topic.id);
    const needed = visible.length - index;
    if (needed > visibleLimitRef.current)
      setVisibleLimit((current) => Math.max(current, needed + 10));
    setPendingJump({ id: messageId, options });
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
    const reduce =
      document.documentElement.dataset.reduceMotion === "true" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    flashOrigin({ invocationIds: [invocationId, ...(origin?.invocationIds ?? [])] });
    return true;
  }

  /**
   * 定位到产物所在的消息：已经载入的直接跳；更早的先从这条起往后补拉到已载入的最早一条，再跳。
   * 一直补到接上为止，中间不留空档：之后在这里往上翻、往下翻都是连着的。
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
    let earliest = currentMessages[0]?.seq ?? Number.MAX_SAFE_INTEGER;
    let scope: string | undefined;
    const latest = currentMessages.at(-1)?.seq;
    // 比已载入的最新一条还新：切回有缓存的房间时，快照和断开期间的补拉还没回来，缓存里还没有它。
    // 从最新一条往后补到目标为止，和往前补一样不留空档
    const newer =
      latest !== undefined && target.messageSeq !== undefined && target.messageSeq > latest;
    const loaded: ChatMessage[] = [];
    let pruned = prunedThrough ?? 0;
    try {
      let afterSeq = newer ? latest : (target.messageSeq ?? 1) - 1;
      if (switchSession) earliest = Number.MAX_SAFE_INTEGER;
      // 一次 500 条：更早的补到接上已载入的最早一条为止，更新的补到目标那条为止
      while (newer ? afterSeq < target.messageSeq! : afterSeq + 1 < earliest) {
        const cursor =
          !loaded.length && target.messageId && target.messageSeq === undefined
            ? "messageId=" + encodeURIComponent(target.messageId)
            : "afterSeq=" + afterSeq;
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?${cursor}&limit=500${switchSession ? "&sessionId=" + (scope ?? "all") : ""}`,
          {
            headers: { Authorization: `Bearer ${authToken}` },
            ...(dialog && { signal: dialog.signal }),
          },
        );
        if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
        const payload = localizeServerPayload((await response.json()) as MessagesResponse);
        if (!valid()) return;
        pruned = Math.max(pruned, payload.prunedThrough ?? 0);
        // 各会话的起点不同。旧消息先定位到目标会话，再只给它补齐历史，
        // 否则这一页里别的会话会提前推进翻页游标，留下空档。
        if (switchSession && !newer && !scope) {
          const source = payload.messages.find(matches);
          if (!source) break;
          scope = source.sessionId ?? "main";
          earliest =
            messagesRef.current.find((m) => m.sessionId === source.sessionId)?.seq ??
            Number.MAX_SAFE_INTEGER;
        }
        const next = payload.messages.at(-1)?.seq;
        if (next === undefined || next <= afterSeq) break;
        loaded.push(
          ...(scope
            ? payload.messages.filter((item) => (item.sessionId ?? "main") === scope)
            : payload.messages),
        );
        afterSeq = next;
        if (next >= payload.latestSeq) break;
      }
    } catch (reason) {
      if (!valid()) return;
      (dialog?.onError ?? setError)(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    if (!valid()) return;
    const found = loaded.find(matches);
    if (!found || (dialog && found.deletedAt)) {
      // 白板、待办、引用、消息链接、产物指着的旧消息被保留设置删掉了：说清是怎么没的
      (dialog?.onError ?? setGotoNotice)(
        target.messageSeq !== undefined && target.messageSeq <= pruned
          ? t("这条消息已按保留设置删除。")
          : t("这条消息已经不在了，可能被撤回或房间被清空。"),
      );
      return;
    }
    setMessages((current) => mergeMessages(current, loaded));
    setPendingLocate({ id: found.id, options, navigation });
  }

  /**
   * 跳到右侧成员栏指定 Agent 在本房间最近一条有效发言：
   * 1. 先看当前会话已加载消息（命中即刻跳转、零请求）；
   * 2. 若当前会话可能有未加载的更早历史或房间有其他子会话，向 /api/search 查最近一条（优先当前会话，其次整间房），
   *    再经 locateMessage 无空档补齐并高亮定位；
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
    const currentMessages = messagesRef.current;
    const canSwitchSession = Boolean(switchSession);
    const inSession = findLatestAgentMessage(currentMessages, roomId, senderName, startSessionId);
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

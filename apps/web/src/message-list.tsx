import { isUnknownMessageKind, UnknownMessageNote } from "./remote-content";
import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
} from "react";
import { Popover, type PopoverPoint } from "./popover";
import { RoomLoading } from "./room-loading";
import { RoomTimelineLoading } from "./room-timeline-loading";
import type { LoadingStatus } from "./loading-status";
import type {
  Attachment,
  ChatMessage,
  Invocation,
  LocalAgent,
  Participant,
  QuestionAnswer,
  TraceStep,
} from "@superhive/protocol";
import {
  InvocationChips,
  InvocationInspector,
  canCancelInvocation,
  canRetryInvocation,
  isExtendableBlock,
  retryLabel,
  groupInvocationsByMessage,
  guestCanStopTurn,
  waitingInvocationForQuestion,
} from "./invocations";
import { plainPreview } from "./activity";
import { taskFrom, taskTitle } from "./activity-tasks";
import type { InvocationContext } from "./invocation-details";
import {
  canHandleApproval,
  answerAwaits,
  awaitingAnswerLabel,
  attentionTarget,
  questionOf,
} from "./attention";
import { ThinkingCard, TraceRecap, cardAttention, showsLiveCard } from "./thinking-card";
import { isMachineMessage, machinePreview, splitMentions } from "./machine-message";
import { ShadowContent } from "./shadow-content";
import { CollapsibleMessage } from "./collapsible-message";
import { QuestionOptions, QuestionWithdrawnNote } from "./question-options";
import { StudioMessageDialog } from "./studio-message-dialog";
import { messageBodyContent } from "./server-text";
import type { GuestAccess } from "./access-gate";
import { MessageAttachments } from "./attachments";
import { useLiveCards, type LiveCard } from "./live-cards";
import { IM_CHANNEL_LABELS } from "./im-api";
import { t } from "./i18n";
import type { TimeFormat } from "./app-storage";
import { Icon, HiveLogo } from "./app-icons";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { messageGroupWindowMs, type TimelineEntry } from "./timeline";
import {
  dayLabel,
  fullMessageTime,
  messageTimeLabel,
  messageTimeParts,
  useToday,
  type TimeOptions,
} from "./message-time";
import { foldExpanded, foldTimeline } from "./chatter-fold";
import { ChatterFold } from "./chatter-fold-row";
import { mergeTurnEntries, turnExpanded, type MergedEntryItem } from "./turn-fold";
import { MergedReceiptFold, TurnProcessBar } from "./turn-fold-row";
import {
  foldScheduleItems,
  needsSurfacedScheduleChip,
  scheduleFoldExpanded,
  scheduleQuoteExcerpt,
  scheduleTriggerMeta,
  scheduleTriggerStatus,
  type TimelineDisplayItem,
} from "./schedule-fold";
import { ScheduleFold, ScheduleTriggerCard } from "./schedule-fold-row";
import type { PendingMessage } from "./pending-messages";
import { MessageMarkdown } from "./message-markdown-lazy";
import { MentionMembers } from "./message-mention";
import type { MessageScroll } from "./use-message-scroll";
import type { useMessageJump, useMessageWindow } from "./use-message-timeline";
import {
  EARLIER_AUTO_LOAD_PX,
  EARLIER_PAGE_SIZE,
  type EarlierMessages,
} from "./use-earlier-messages";
import type { ShareSelection } from "./share-bar";
import type { ComposerState } from "./use-composer";
import type { MessageActions } from "./use-message-actions";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import {
  anchoredMenuPoint,
  contextMenuPoint,
  isBlankPointerDown,
  type ContextMenuState,
} from "./context-menu";
import { isTouchContextMenu, useLongPress } from "./long-press";
import { useMessageTextSelect } from "./message-text-select";
import { isFingerTyping } from "./touch-input";
import { messageMenuItems, thinkingCardMenuItems } from "./message-menu";
import { keepsNativeContextMenu, menuTargetOf, selectedTextWithin } from "./message-selection";
import { splitQuote, stripLeadingQuote } from "./message-quote";
import {
  LiveMailNoticeCard,
  mailCountOf,
  mailHandOffLines,
  mailNoticeOf,
  mailboxOf,
  mailPlainText,
} from "./mail-notice";
import { Pressable } from "./pressable";
import type { SeenTarget } from "./attention-alerts";
import { useSeenOnScreen } from "./seen-on-screen";

const noSeenTargets: readonly SeenTarget[] = [];

/** 过程和回执收起后，仍显示进行中、待处理及没有回复正文的状态条。 */
function needsSurfacedTurnChip(invocation: Invocation): boolean {
  if (invocation.resolution) return false;
  return (
    invocation.status === "queued" ||
    invocation.status === "running" ||
    invocation.status === "cancelling" ||
    invocation.status === "waiting_human" ||
    invocation.status === "blocked" ||
    invocation.status === "failed" ||
    invocation.status === "timed_out" ||
    (invocation.status === "completed" && !invocation.replyMessageId)
  );
}

function DateDivider({ at, now }: { at: string; now: Date }) {
  return (
    <div className="date-divider" role="separator">
      <span>{dayLabel(at, { now })}</span>
    </div>
  );
}

/**
 * 连续消息（不重复头像和名字）悬停时头像一栏的时间：和消息头同一套写法，那一栏窄，不是今天的
 * 「昨天」「12月3日」放上面一行、时分放下面一行
 */
function GroupedTime({ at, options }: { at: string; options: TimeOptions }) {
  const { day, clock } = messageTimeParts(at, options);
  return (
    <Tooltip content={fullMessageTime(at, options)}>
      <span className="hover-time" aria-hidden="true">
        {day && <span className="hover-time-day">{day}</span>}
        <span>{clock}</span>
      </span>
    </Tooltip>
  );
}

/** 消息流里的时间：不是今天的带上哪天（message-time.ts），悬停看完整的日期、星期和时分 */
function MessageTime({ at, options }: { at: string; options: TimeOptions }) {
  return (
    <Tooltip content={fullMessageTime(at, options)}>
      <time dateTime={at}>{messageTimeLabel(at, options)}</time>
    </Tooltip>
  );
}
const noExpandedChatter: ReadonlySet<string> = new Set();

type SenderMenuOpener = (
  event: ReactMouseEvent<HTMLElement>,
  sender: { id?: string; name: string },
) => void;
/** Agent 回复所回应的那条消息；没载入时没有序号和预览，点了再按 seq 往前补拉 */
type ReplyTarget = {
  messageId: string;
  seq?: number;
  preview?: string;
  /** 产生这条回复的那次调用：跳回去时原消息下它的状态条也闪一下 */
  invocationId?: string;
};

type DockPreview = (attachment: Attachment, origin: { senderId: string; seq: number }) => void;
type MenuOpener = (menu: ContextMenuState | undefined) => void;
/** 这条消息引用的原消息；excerpt / body 是从正文开头拆出来的引用块和其余正文 */
type QuoteState = {
  messageId: string;
  seq: number;
  senderName: string;
  /** 原消息已撤回或不在了 */
  gone: boolean;
  loaded: boolean;
  excerpt?: string;
  body?: string;
  /** 这是对 Agent 提问的回答：卡片标「回答」，摘录是提问本身；正文照常显示 */
  answer?: boolean;
};

/** 对话流：消息、日期与话题分隔、Agent 的「思考中」卡片和「正在处理」一行 */
export function MessageList({
  coveredHeight,
  coveredWidth,
  scroll,
  win,
  earlier,
  jump,
  share,
  composer,
  actions,
  messages,
  pendingMessages = [],
  onRetryPending,
  messagesLoaded,
  initialLoading = false,
  loadingStatus,
  readOnly = false,
  currentRoomName,
  currentRoomId,
  currentRoomWorkspace,
  username,
  guest,
  isOwner,
  base,
  authToken,
  connectionState,
  participants,
  invocations,
  traces,
  canShowRoomTrace,
  pendingApprovals,
  agentAvatarByName,
  timeFormat,
  openMachineIds,
  setOpenMachineIds,
  expandedChatterIds = noExpandedChatter,
  setExpandedChatterIds,
  expandedTurnIds,
  setExpandedTurnIds,
  expandedScheduleIds,
  setExpandedScheduleIds,
  openSenderMenu,
  openContextMenu,
  locateMessageFromMarkdown,
  onRecordTodo,
  onContinueSession,
  onQuoteInMain,
  dockPreview,
  setRetryModelFor,
  localAgentFor,
  openAgentTerminal,
  openProxySettings,
  canViewWorkspace,
  openWorkspaceFor,
  seenTargets = noSeenTargets,
  onSeenOnScreen,
}: {
  /** 切换到 3D 房间前的阅读窗口高度。 */
  coveredHeight?: number;
  coveredWidth?: number;
  scroll: MessageScroll;
  win: ReturnType<typeof useMessageWindow>;
  /** 往上翻加载更早的消息（含向服务器取上一页）；不给时只展开已载入的 */
  earlier?: EarlierMessages;
  jump: ReturnType<typeof useMessageJump>;
  share: ShareSelection;
  composer: ComposerState;
  actions: MessageActions;
  messages: ChatMessage[];
  /** 自己刚发、Server 还没确认的消息：排在列表末尾，确认后换成正式消息 */
  pendingMessages?: readonly PendingMessage[];
  onRetryPending?: (clientMessageId: string) => void;
  messagesLoaded: boolean;
  initialLoading?: boolean;
  loadingStatus?: LoadingStatus;
  /** 只能看（用本机界面看的别人的房间）：引用、@、撤回、答提问、停止、重试都不出现，复制照常 */
  readOnly?: boolean;
  currentRoomName: string;
  currentRoomId: string;
  currentRoomWorkspace: string | undefined;
  username: string;
  guest: GuestAccess | undefined;
  isOwner: boolean;
  base: string;
  authToken: string | undefined;
  connectionState: "connecting" | "online" | "offline";
  participants: Participant[];
  invocations: ReadonlyMap<string, Invocation>;
  traces: ReadonlyMap<string, TraceStep[]>;
  canShowRoomTrace?: boolean;
  pendingApprovals: ReadonlySet<string>;
  agentAvatarByName: ReadonlyMap<string, string | undefined>;
  timeFormat: TimeFormat;
  openMachineIds: ReadonlySet<string>;
  setOpenMachineIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  /** 展开着的飞书群闲聊：段里任何一条在这里就算这段展开着（见 chatter-fold.ts） */
  expandedChatterIds?: ReadonlySet<string>;
  setExpandedChatterIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  /** 展开着的同轮折叠过程或并入的紧凑回执：组里任一条在这里就算展开着（见 turn-fold.ts） */
  expandedTurnIds?: ReadonlySet<string>;
  setExpandedTurnIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  /** 展开着的连续定时批次：批里任一条在这里就算展开着（见 schedule-fold.ts） */
  expandedScheduleIds?: ReadonlySet<string>;
  setExpandedScheduleIds?: Dispatch<SetStateAction<ReadonlySet<string>>>;
  openSenderMenu: SenderMenuOpener;
  /** 消息、执行中卡片的右键菜单：和成员右键用同一个菜单组件 */
  openContextMenu: MenuOpener;
  locateMessageFromMarkdown: (target: { messageId: string; messageSeq: number }) => void;
  onContinueSession?: ((message: ChatMessage) => void) | undefined;
  onQuoteInMain?: ((message: ChatMessage) => void) | undefined;
  onRecordTodo?: ((message: ChatMessage) => Promise<void>) | undefined;
  dockPreview: DockPreview;
  setRetryModelFor: Dispatch<SetStateAction<Invocation | undefined>>;
  localAgentFor: (name: string) => LocalAgent | undefined;
  openAgentTerminal: (agent: LocalAgent) => Promise<void>;
  /** 设置 → 这台电脑 → 网络代理：本机 Agent 连不上模型服务时的入口 */
  openProxySettings?: (() => void) | undefined;
  canViewWorkspace: boolean;
  openWorkspaceFor: (agent: string) => void;
  /** 当前房间里还没看过的完成类提醒的结果：露出大半、停够时间才算看过（见 seen-on-screen.ts） */
  seenTargets?: readonly SeenTarget[];
  onSeenOnScreen?: ((keys: string[]) => void) | undefined;
}) {
  const {
    messageListRef,
    setShadowHost,
    shadowHost,
    handleMessageListScroll,
    messageScrollContentRef,
    setScrollContentElement,
    captureScrollAnchor,
    messagesEndRef,
    bottomAnimationRef,
  } = scroll;
  const {
    hiddenCount,
    setVisibleLimit,
    earlierTopicCount,
    currentTopic,
    setExpandedTopicId,
    timeline,
  } = win;
  const { jumpToMessage } = jump;
  const covered = coveredHeight !== undefined;
  useSeenOnScreen({
    rootRef: messageListRef,
    targets: covered ? noSeenTargets : seenTargets,
    onSeen: onSeenOnScreen,
  });
  const loadEarlier = () => {
    if (earlier) {
      earlier.loadEarlier();
      return;
    }
    captureScrollAnchor();
    setVisibleLimit((current) => current + EARLIER_PAGE_SIZE);
  };
  // 往上滑到离顶不远就自动加载上一页：只认往上滚，跳转定位滚动中、贴底动画中、上次没取到时不自动取
  const lastScrollTopRef = useRef(0);
  const handleScroll = () => {
    handleMessageListScroll();
    const list = messageListRef.current;
    if (!list || !earlier) return;
    const top = list.scrollTop;
    const movingUp = top < lastScrollTopRef.current;
    lastScrollTopRef.current = top;
    if (!movingUp || top > EARLIER_AUTO_LOAD_PX || earlier.status !== "idle") return;
    if (bottomAnimationRef.current || jump.pendingJumpId || jump.highlightedMessageId) return;
    earlier.loadEarlier();
  };
  // 顶部依次是：已载入但没放进渲染窗口的、折叠的更早话题、服务器上更早的
  const earlierLoadable =
    hiddenCount > 0 || (earlierTopicCount === 0 && Boolean(earlier?.moreOnServer));
  const { textareaRef } = composer;
  const membersByName = useMemo(
    () => new Map(participants.map((member) => [member.username.toLocaleLowerCase(), member])),
    [participants],
  );
  const invocationsByMessage = useMemo(
    () => win.invocationsByMessage ?? groupInvocationsByMessage(invocations),
    [win.invocationsByMessage, invocations],
  );
  const recalledMessageIds = useMemo(
    () => new Set(messages.filter((message) => message.deletedAt).map((message) => message.id)),
    [messages],
  );
  /** 回复消息 → 产生它的那次调用：回复上方显示这一轮过程的回顾 */
  const invocationByReply = useMemo(() => {
    const byReply = new Map<string, Invocation>();
    for (const invocation of invocations.values()) {
      if (
        invocation.replyMessageId &&
        !invocation.messageRecalled &&
        !recalledMessageIds.has(invocation.messageId)
      )
        byReply.set(invocation.replyMessageId, invocation);
    }
    return byReply;
  }, [invocations, recalledMessageIds]);
  // 「思考中」过程卡挂在触发消息下面（见 cardsUnder）；输入框上方的胶囊用同一份口径跳过来（running-chips.tsx）
  const { processCardOf, cardsUnder, cardHostOf } = useLiveCards(
    invocations,
    messages,
    currentRoomId,
  );
  const messageById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  // 历史定时触发可能超出最近 200 条调用快照：按已加载子消息推断它是已汇报还是异常说明，避免状态标签误判
  const scheduleOutcomeByTrigger = useMemo(() => {
    const map = new Map<string, "reply" | "abnormal">();
    for (const message of messages) {
      if (message.deletedAt || !message.parentMessageId) continue;
      if (message.kind === "receipt" || message.kind === "question" || message.approval) {
        map.set(message.parentMessageId, "abnormal");
      } else if (
        message.senderType === "agent" &&
        !message.kind &&
        map.get(message.parentMessageId) !== "abnormal"
      ) {
        map.set(message.parentMessageId, "reply");
      }
    }
    return map;
  }, [messages]);
  const detail = covered && jump.studioMessage ? messageById.get(jump.studioMessage.id) : undefined;
  // 外层编辑器或其他弹窗接手时先让出焦点，避免键盘在详情遮罩后操作。
  function handoff<Args extends unknown[], Result>(action: (...args: Args) => Result) {
    if (!detail) return action;
    return (...args: Args) => {
      jump.closeStudioMessage();
      return action(...args);
    };
  }
  const viewProcess: typeof jump.jumpToProcess = (id, origin) => {
    if (!covered) return jump.jumpToProcess(id, origin);
    const host = cardHostOf.get(id);
    if (!host) return false;
    jumpToMessage(host);
    return true;
  };
  // 展开着的「这一轮过程」回顾：回复的右键「看这一轮过程」从这里打开
  const [openRecapIds, setOpenRecapIds] = useState<ReadonlySet<string>>(() => new Set());
  // 未从外部受控时（例如独立单测）在本地维护同轮过程与紧邻回执的展开集合
  const [localExpandedTurnIds, setLocalExpandedTurnIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const effectiveExpandedTurnIds = expandedTurnIds ?? localExpandedTurnIds;
  const updateExpandedTurnIds = setExpandedTurnIds ?? setLocalExpandedTurnIds;
  // 未从外部受控时（例如独立单测）在本地维护连续定时批次的展开集合
  const [localExpandedScheduleIds, setLocalExpandedScheduleIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const effectiveExpandedScheduleIds = expandedScheduleIds ?? localExpandedScheduleIds;
  const updateExpandedScheduleIds = setExpandedScheduleIds ?? setLocalExpandedScheduleIds;
  // 状态条在摘要和原消息之间换位时，列表会短暂变矮，WebKit 会把 scrollTop
  // 限制在临时底部。手动开合后在绘制前恢复原位，避免再点时误触上方的「停止」。
  // 搜索、提醒和右键定位不经过这里，它们仍滚到指定目标。
  const turnScroll = useRef<{ list: HTMLDivElement; top: number } | null>(null);
  const toggleTurnFold = (ids: string[], open: boolean) => {
    const list = messageListRef.current;
    if (list) turnScroll.current = { list, top: list.scrollTop };
    if (!open) {
      scroll.releaseBottomPin();
      win.holdWindow();
    }
    updateExpandedTurnIds((current) => {
      const next = new Set(current);
      if (open) {
        for (const id of ids) next.delete(id);
      } else if (ids[0]) {
        next.add(ids[0]);
      }
      return next;
    });
  };
  const toggleScheduleFold = (ids: string[], open: boolean) => {
    const list = messageListRef.current;
    if (list) turnScroll.current = { list, top: list.scrollTop };
    if (!open) {
      scroll.releaseBottomPin();
      win.holdWindow?.();
    }
    updateExpandedScheduleIds((current) => {
      const next = new Set(current);
      if (open) {
        for (const id of ids) next.delete(id);
      } else if (ids[0]) {
        next.add(ids[0]);
      }
      return next;
    });
  };
  useLayoutEffect(() => {
    const saved = turnScroll.current;
    turnScroll.current = null;
    if (saved && saved.list === messageListRef.current && saved.list.scrollTop !== saved.top)
      saved.list.scrollTo({ top: saved.top, behavior: "instant" });
  }, [effectiveExpandedTurnIds, effectiveExpandedScheduleIds, messageListRef]);
  const setRecapOpen = useCallback((invocationId: string, open: boolean) => {
    setOpenRecapIds((current) => {
      if (current.has(invocationId) === open) return current;
      const next = new Set(current);
      if (open) next.add(invocationId);
      else next.delete(invocationId);
      return next;
    });
  }, []);
  /** 展开回复上方的过程回顾并滚到它 */
  const revealRecap = useCallback(
    (invocationId: string) => {
      if (!covered) scroll.releaseBottomPin();
      setRecapOpen(invocationId, true);
      window.requestAnimationFrame(() => {
        const list = covered
          ? document.querySelector(".studio-message-body")
          : messageListRef.current;
        const root = list?.shadowRoot ?? list;
        root
          ?.querySelector<HTMLElement>(`.trace-recap[data-invocation-id="${invocationId}"]`)
          ?.scrollIntoView({ block: "nearest" });
      });
    },
    [scroll, setRecapOpen, messageListRef, covered],
  );
  /** 展开同轮折叠过程栏并滚到它（回复右键「看这一轮过程」） */
  const revealTurnProcess = useCallback(
    (hostMessageId: string, firstProcessId: string, invocationId?: string) => {
      scroll.releaseBottomPin();
      updateExpandedTurnIds((current) => {
        if (current.has(firstProcessId)) return current;
        return new Set(current).add(firstProcessId);
      });
      if (invocationId) setRecapOpen(invocationId, true);
      window.requestAnimationFrame(() => {
        const list = messageListRef.current;
        const root = list?.shadowRoot ?? list;
        root
          ?.querySelector<HTMLElement>(`.turn-fold[data-turn-host="${hostMessageId}"]`)
          ?.scrollIntoView({ block: "nearest" });
      });
    },
    [scroll, updateExpandedTurnIds, setRecapOpen, messageListRef],
  );
  const traceAllowed = canShowRoomTrace ?? (!guest || guest.showTrace !== false);
  const guestSelfAccess = guest
    ? participants.find(
        (participant) =>
          participant.username.toLocaleLowerCase() === guest.username.toLocaleLowerCase(),
      )?.access
    : undefined;
  // 访客邀请没开「可以 @ Agent」时，菜单里不给 @ Agent、引用 Agent 也不自动补 @
  const canMentionAgents =
    !guest || (guest.allowAgents !== false && guestSelfAccess?.allowAgents !== false);
  // 菜单保存的是打开时的操作快照，收回过程或提及权限时同步移除旧入口。
  const previousAccess = useRef({ traceAllowed, canMentionAgents });
  useLayoutEffect(() => {
    const previous = previousAccess.current;
    if (
      (previous.traceAllowed && !traceAllowed) ||
      (previous.canMentionAgents && !canMentionAgents)
    )
      openContextMenu(undefined);
    previousAccess.current = { traceAllowed, canMentionAgents };
  }, [traceAllowed, canMentionAgents, openContextMenu]);
  /**
   * Agent 的回复在回应哪条消息：产生它的那次调用的触发消息，没有调用记录（刷新后）时按 parentMessageId。
   * 进度、提问、委派、回执这些中间消息不算；原消息撤回了不给入口
   */
  const replyTargetOf = useCallback(
    (message: ChatMessage): ReplyTarget | undefined => {
      if (message.deletedAt || message.senderType !== "agent" || message.kind) return undefined;
      const source = invocationByReply.get(message.id);
      const messageId = source?.messageId ?? message.parentMessageId;
      if (!messageId || recalledMessageIds.has(messageId)) return undefined;
      const trigger = messageById.get(messageId);
      return {
        messageId,
        ...(trigger
          ? { seq: trigger.seq, preview: plainPreview(trigger.content).slice(0, 120) }
          : {}),
        ...(source ? { invocationId: source.id } : {}),
      };
    },
    [invocationByReply, recalledMessageIds, messageById],
  );
  // 点选提交的答案按提问归档，用来在提问上高亮所选；先到的一条生效
  const choiceAnswers = useMemo(() => {
    const answers = new Map<string, QuestionAnswer>();
    for (const message of messages) {
      if (message.answer && !message.deletedAt && !answers.has(message.answer.questionMessageId)) {
        answers.set(message.answer.questionMessageId, message.answer);
      }
    }
    return answers;
  }, [messages]);
  const loadedMessageIds = useMemo(
    () => new Set(messages.filter((message) => !message.deletedAt).map((message) => message.id)),
    [messages],
  );
  /**
   * 回答 Agent 提问的消息（点选回答，或手打回复了一条提问）：顶上画一张「回答 #N」卡片，
   * 隔了很久才回答时也看得出答的是哪一问；点了跳回提问。
   */
  const answerStateOf = useCallback(
    (message: ChatMessage): QuoteState | undefined => {
      if (message.senderType !== "human") return undefined;
      const questionId = message.answer?.questionMessageId ?? message.replyToMessageId;
      if (!questionId) return undefined;
      const question = messageById.get(questionId);
      if (question ? question.kind !== "question" : !message.answer) return undefined;
      const seq = question?.seq ?? message.answer?.questionSeq;
      if (!seq) return undefined;
      const excerpt = question?.content
        ? plainPreview(question.content)
            .replace(/^(?:@\S+\s+)*❓\s*/u, "")
            .slice(0, 120)
        : undefined;
      return {
        messageId: questionId,
        seq,
        senderName: question?.senderName ?? "",
        gone: recalledMessageIds.has(questionId) || Boolean(question?.deletedAt),
        loaded: loadedMessageIds.has(questionId),
        answer: true,
        ...(excerpt ? { excerpt } : {}),
      };
    },
    [messageById, recalledMessageIds, loadedMessageIds],
  );
  /** 引用了别的消息：正文开头的引用块拆出来画成卡片；原消息撤回了只说「不可见」 */
  const quoteStateOf = useCallback(
    (message: ChatMessage): QuoteState | undefined => {
      if (message.deletedAt) return undefined;
      if (!message.quote) return answerStateOf(message);
      const { messageId, seq, senderName } = message.quote;
      const split = splitQuote(messageBodyContent(message), seq);
      const original = messageById.get(messageId);
      return {
        messageId,
        seq,
        senderName,
        gone: recalledMessageIds.has(messageId) || Boolean(original?.deletedAt),
        loaded: loadedMessageIds.has(messageId),
        ...(split ? { excerpt: split.excerpt, body: split.body } : {}),
      };
    },
    [messageById, recalledMessageIds, loadedMessageIds, answerStateOf],
  );
  // 同轮的详情、停止和可见性标记只跟随默认跳转目标。每条提问能否回答由消息本身判断。
  const { questionTargets, inlineIds, waitingOnQuestion } = useMemo(() => {
    const rendered = new Set(timeline.map(({ message }) => message.id));
    const questionTargets = new Map<string, Invocation>();
    const inlineIds = new Set<string>();
    const waitingOnQuestion = new Set<string>();
    for (const item of invocations.values()) {
      if (item.roomId !== currentRoomId) continue;
      const recalled = item.messageRecalled || recalledMessageIds.has(item.messageId);
      if (item.status === "waiting_human") {
        const asked = questionOf(item, messages);
        if (asked && rendered.has(asked.id)) {
          // 「只撤回」派活消息不收回提问。仍可答题，但原调用只在撤回处显示精简状态。
          questionTargets.set(asked.id, item);
          if (recalled) continue;
          waitingOnQuestion.add(item.id);
          inlineIds.add(item.id);
          continue;
        }
      }
      // 合批时每条消息自己的详情和跳转仍要能打开。
      if (!recalled && showsLiveCard(item) && cardHostOf.get(item.id) === item.messageId)
        inlineIds.add(item.id);
    }
    return { questionTargets, inlineIds, waitingOnQuestion };
  }, [timeline, invocations, currentRoomId, recalledMessageIds, messages, cardHostOf]);
  // 任务结束时原来的过程行会卸载，已打开的详情仍跟随同一个调用实时更新。
  const [inspectedId, inspect] = useState<string>();
  const inspected = inspectedId ? invocations.get(inspectedId) : undefined;
  const inspection = {
    connectionState,
    participants,
    isOwner,
    selfName: username,
    traces,
    canJumpTo: (messageId: string) => loadedMessageIds.has(messageId),
    onJump: (messageId: string, origin?: Invocation) => {
      jumpToMessage(messageId);
      if (origin) jump.flashOrigin({ invocationIds: [origin.id] });
    },
    onOpenTerminal: isOwner
      ? (invocation: Invocation) => {
          const agent = localAgentFor(invocation.agentName);
          return agent ? () => void openAgentTerminal(agent) : undefined;
        }
      : undefined,
    onViewChanges:
      canViewWorkspace && currentRoomWorkspace
        ? (invocation: Invocation) => handoff(openWorkspaceFor)(invocation.agentName)
        : undefined,
  };
  const renderInvocations = (items: Invocation[], inline = false, recalled = false) =>
    items.length > 0 && (
      <InvocationChips
        {...inspection}
        recalled={recalled}
        inline={inline}
        invocations={items}
        allInvocations={invocations}
        onInspect={handoff(inspect)}
        onViewProcess={(invocation) => {
          const card = processCardOf.get(invocation.id);
          // 卡片就挂在这条消息正下方时不用跳
          return card && !inline && cardHostOf.get(card) !== invocation.messageId
            ? () => viewProcess(card, { invocationIds: [invocation.id] })
            : undefined;
        }}
        flashedIds={jump.flash.invocationIds}
        readOnly={readOnly}
        onRetry={(invocation) => actions.retryInvocation(invocation)}
        onRetryWithModel={isOwner ? setRetryModelFor : undefined}
        onOpenProxySettings={
          isOwner && openProxySettings
            ? (invocation) => (localAgentFor(invocation.agentName) ? openProxySettings : undefined)
            : undefined
        }
        onCancel={actions.cancelInvocation}
        onDismiss={(invocation) => actions.dismissInvocations([invocation])}
        onExtend={actions.extendAgentBudget}
        onSteer={actions.steerInvocation}
        onPreempt={actions.preemptInvocation}
      />
    );
  /** 一张过程卡：挂在它在处理的那条消息正下方，所以不再引用触发消息 */
  const renderLiveCard = ({
    invocation,
    batch,
  }: {
    invocation: Invocation;
    batch: Invocation[];
  }) => {
    if (waitingOnQuestion.has(invocation.id)) return null;
    const triggers = batch
      .map((item) => messageById.get(item.messageId))
      .filter((message): message is ChatMessage => Boolean(message))
      .sort((a, b) => a.seq - b.seq);
    const first = triggers[0];
    return (
      <ThinkingCard
        key={`card-${invocation.id}`}
        invocation={invocation}
        awaits={answerAwaits(invocation, { username, isOwner })}
        steps={traces.get(invocation.id) ?? batch.map((item) => traces.get(item.id)).find(Boolean)}
        batchSeqs={triggers.map((message) => message.seq)}
        batchIds={batch.map((item) => item.id)}
        traceAllowed={traceAllowed}
        actions={inlineIds.has(invocation.id) && renderInvocations([invocation], true)}
        {...(!covered && { onExpand: scroll.releaseBottomPin })}
        onAvatarMenu={(event) =>
          openSenderMenu(event, {
            id: invocation.agentId,
            name: invocation.agentName,
          })
        }
        onContextMenu={(event) => {
          if (keepsNativeContextMenu(event)) return;
          // 卡片只展示可见的合批消息，停止会影响同轮还在等待或已撤回的调用。
          const live = batch.find(canCancelInvocation);
          const stoppable =
            !readOnly &&
            live &&
            (isOwner || guestCanStopTurn(live, invocations.values(), username));
          event.preventDefault();
          openContextMenu({
            ...contextMenuPoint(event),
            title: invocation.agentName,
            items: thinkingCardMenuItems({
              agentName: invocation.agentName,
              selection: selectedTextWithin(event.currentTarget),
              triggerSeq: first?.seq,
              jumpToTrigger: first
                ? () => {
                    jumpToMessage(first.id);
                    jump.flashOrigin({ invocationIds: batch.map((item) => item.id) });
                  }
                : undefined,
              mention:
                !readOnly &&
                canMentionAgents &&
                invocation.agentName.toLocaleLowerCase() !== username.toLocaleLowerCase()
                  ? () => {
                      if (detail) jump.closeStudioMessage();
                      composer.appendMention(invocation.agentName);
                    }
                  : undefined,
              copySelection: (text) => void actions.copyPlainText(text),
              stop: stoppable ? () => actions.cancelInvocation(live) : undefined,
            }),
          });
        }}
        defaultCollapsed
        // 从合批里任何一条跳过来（成员列表、状态条、底部胶囊）都闪这张卡
        flashed={batch.some((item) => jump.flash.invocationIds.has(item.id))}
        {...(cardAttention(invocation) === "question"
          ? {
              question: waitingQuestion(invocation, messages),
              onJumpToQuestion: () => {
                jump.locateAttention(invocation);
                jump.flashOrigin({ invocationIds: [invocation.id] });
              },
            }
          : {})}
        avatar={
          <AvatarGlyph
            type="agent"
            name={invocation.agentName}
            avatar={agentAvatarByName.get(invocation.agentName.toLocaleLowerCase())}
          />
        }
      />
    );
  };
  // 过了零点换成新的一天：「14:31」跟着变成「昨天 14:31」，不用刷新
  const today = useToday();
  const timeOptions = useMemo(() => ({ now: today, timeFormat }), [today, timeFormat]);
  /**
   * 时间线里的一条消息。separated：和上一条隔开了（上一条下面挂着过程卡、上面是一段群闲聊或折叠过程），
   * 重新带上头像和名字；withDivider：跨天时在前面画日期分隔线（折叠段自己画，段里的不再画）；
   * suppressCards：折进同轮过程或回执的消息，其活动过程卡由宿主条目统一挂在底部，避免重复挂载；
   * suppressRecap：宿主消息上方已由 TurnProcessBar 合并展示过程时，不再另画单独的 TraceRecap。
   */
  const renderEntry = (
    { message, newDay, grouped: groupedWithPrevious }: TimelineEntry,
    {
      separated = false,
      withDivider = true,
      studio = false,
      suppressCards = false,
      suppressRecap = false,
      extraInvocations = [],
      onRevealTurnProcess,
      inScheduleBatch = false,
    }: {
      separated?: boolean;
      withDivider?: boolean;
      studio?: boolean;
      suppressCards?: boolean;
      suppressRecap?: boolean;
      extraInvocations?: Invocation[];
      onRevealTurnProcess?: (() => void) | undefined;
      /** 位于已展开的常规定时批次内：历史无调用快照且无回复的触发可直接标「无新动态」 */
      inScheduleBatch?: boolean;
    } = {},
  ) => {
    const grouped = groupedWithPrevious && !separated;
    const target =
      questionTargets.get(message.id) ??
      (studio && message.kind === "question" && message.parentMessageId
        ? waitingInvocationForQuestion(
            message,
            invocationsByMessage.get(message.parentMessageId) ?? [],
          )
        : undefined);
    const remaining = [
      ...(invocationsByMessage.get(message.id) ?? []).filter((item) => !inlineIds.has(item.id)),
      ...extraInvocations,
    ];
    const hideCollapsedScheduleChip =
      message.kind === "schedule" &&
      !studio &&
      !message.deletedAt &&
      !openMachineIds.has(message.id) &&
      remaining.every(
        (item) => !needsSurfacedScheduleChip(item) && !jump.flash.invocationIds.has(item.id),
      );
    const scheduleFallbackOutcome =
      message.kind === "schedule"
        ? (scheduleOutcomeByTrigger.get(message.id) ?? (inScheduleBatch ? "no_reply" : "none"))
        : undefined;
    return (
      <Fragment key={message.id}>
        {withDivider && newDay && <DateDivider at={message.createdAt} now={today} />}
        {!suppressRecap &&
          (() => {
            // 这条是某次调用的回复：上方收着这一轮的过程（只在内存里，刷新后没有）
            const source = message.deletedAt ? undefined : invocationByReply.get(message.id);
            const steps = source ? traces.get(source.id) : undefined;
            return source && steps?.length ? (
              <TraceRecap
                invocation={source}
                steps={steps}
                replyText={message.content}
                open={openRecapIds.has(source.id)}
                onOpenChange={(open) => setRecapOpen(source.id, open)}
              />
            ) : null;
          })()}
        {message.kind === "topic" ? (
          <div className="topic-divider" role="separator" data-message-id={message.id}>
            <span>
              {message.content} · <MessageTime at={message.createdAt} options={timeOptions} />
            </span>
            <small>{t("之前的消息不再作为 Agent 的上下文")}</small>
          </div>
        ) : isUnknownMessageKind(message) ? (
          <UnknownMessageNote messageId={message.id} />
        ) : message.kind === "notice" ? (
          // 服务端的房间提示（例如自动设了主 Agent）：一行居中的系统提示，不当成谁的发言
          <div className="room-notice" role="note" data-message-id={message.id}>
            <Icon name="users" size={13} />
            <span>{message.content}</span>
            <MessageTime at={message.createdAt} options={timeOptions} />
          </div>
        ) : (
          <MessageItem
            message={message}
            readOnly={readOnly}
            grouped={grouped}
            membersByName={membersByName}
            timeOptions={timeOptions}
            invocationsByMessage={invocationsByMessage}
            choiceAnswers={choiceAnswers}
            loadedMessageIds={loadedMessageIds}
            processCardOf={processCardOf}
            invocationRow={
              hideCollapsedScheduleChip
                ? false
                : renderInvocations(remaining, false, Boolean(message.deletedAt))
            }
            scheduleFallbackOutcome={scheduleFallbackOutcome}
            questionActivityId={target?.id}
            questionActions={
              target &&
              (waitingOnQuestion.has(target.id) ||
                (studio && !target.messageRecalled && !recalledMessageIds.has(target.messageId))) &&
              renderInvocations([target], true)
            }
            replyTarget={replyTargetOf(message)}
            replySource={message.deletedAt ? undefined : invocationByReply.get(message.id)}
            quoteState={quoteStateOf(message)}
            jump={studio ? { ...jump, jumpToProcess: viewProcess } : jump}
            share={share}
            composer={
              studio
                ? {
                    ...composer,
                    answerQuestion: handoff(composer.answerQuestion),
                    quoteMessage: handoff(composer.quoteMessage),
                    appendMention: handoff(composer.appendMention),
                  }
                : composer
            }
            actions={actions}
            currentRoomWorkspace={currentRoomWorkspace}
            username={username}
            isOwner={isOwner}
            base={base}
            authToken={authToken}
            participants={participants}
            invocations={invocations}
            traces={traces}
            pendingApprovals={pendingApprovals}
            agentAvatarByName={agentAvatarByName}
            openMachineIds={openMachineIds}
            setOpenMachineIds={setOpenMachineIds}
            openSenderMenu={openSenderMenu}
            openContextMenu={openContextMenu}
            traceAllowed={traceAllowed}
            canMentionAgents={canMentionAgents}
            guestName={guest ? username : undefined}
            revealRecap={revealRecap}
            onRevealTurnProcess={onRevealTurnProcess}
            releaseBottomPin={scroll.releaseBottomPin}
            locateMessageFromMarkdown={locateMessageFromMarkdown}
            onRecordTodo={onRecordTodo && handoff(onRecordTodo)}
            onContinueSession={onContinueSession && handoff(onContinueSession)}
            onQuoteInMain={onQuoteInMain && handoff(onQuoteInMain)}
            studio={studio}
            dockPreview={dockPreview}
            canViewWorkspace={canViewWorkspace}
            openWorkspaceFor={handoff(openWorkspaceFor)}
          />
        )}
        {/* 在处理这条消息的 Agent：过程卡就挂在它下面，回复出来后收成回复上方的一行 */}
        {!suppressCards && cardsUnder.get(message.id)?.map(renderLiveCard)}
      </Fragment>
    );
  };
  const displayItems = useMemo(() => {
    const isHuman = (name: string) => membersByName.get(name.toLocaleLowerCase())?.type === "human";
    return foldScheduleItems(
      mergeTurnEntries(foldTimeline(timeline), isHuman, invocationsByMessage),
      { isHuman, byMessage: invocationsByMessage },
    );
  }, [timeline, membersByName, invocationsByMessage]);
  const cardsForItem = (item: TimelineDisplayItem): LiveCard[] => {
    if (item.type !== "entry") return [];
    const seen = new Set<string>();
    const cards: LiveCard[] = [];
    for (const part of [...item.processEntries, item.entry, ...item.receiptEntries]) {
      for (const card of cardsUnder.get(part.message.id) ?? []) {
        if (seen.has(card.invocation.id)) continue;
        seen.add(card.invocation.id);
        cards.push(card);
      }
    }
    return cards;
  };
  const renderMergedEntry = (
    item: MergedEntryItem,
    {
      separated,
      withDivider = true,
      atEnd = false,
      inScheduleBatch = false,
    }: {
      separated: boolean;
      withDivider?: boolean;
      atEnd?: boolean;
      inScheduleBatch?: boolean;
    },
  ) => {
    const { entry, processEntries, receiptEntries, newDay } = item;
    if (processEntries.length === 0 && receiptEntries.length === 0) {
      return renderEntry(entry, { separated, withDivider, inScheduleBatch });
    }
    const host = entry.message;
    const source = host.deletedAt ? undefined : invocationByReply.get(host.id);
    const traceSteps = source ? traces.get(source.id) : undefined;
    const processIds = processEntries.map((step) => step.message.id);
    const processOpen =
      processEntries.length > 0 &&
      (turnExpanded(processIds, effectiveExpandedTurnIds) ||
        (source !== undefined && openRecapIds.has(source.id)));
    const receiptIds = receiptEntries.map((receipt) => receipt.message.id);
    const receiptOpen =
      receiptEntries.length > 0 && turnExpanded(receiptIds, effectiveExpandedTurnIds);
    const hoistedCards = cardsForItem(item);
    const surfacedProcessInvocations =
      processEntries.length > 0 && !processOpen
        ? processEntries.flatMap((step) =>
            (invocationsByMessage.get(step.message.id) ?? []).filter(
              (inv) => !inlineIds.has(inv.id) && needsSurfacedTurnChip(inv),
            ),
          )
        : [];
    const surfacedReceiptInvocations =
      receiptEntries.length > 0 && !receiptOpen
        ? receiptEntries.flatMap((receipt) =>
            (invocationsByMessage.get(receipt.message.id) ?? []).filter(
              (inv) => !inlineIds.has(inv.id) && needsSurfacedTurnChip(inv),
            ),
          )
        : [];
    const surfacedReceiptRecaps = surfacedReceiptInvocations.filter(
      (inv) =>
        !inv.messageRecalled &&
        !inv.replyMessageId &&
        !showsLiveCard(inv) &&
        inv.status !== "queued" &&
        Boolean(traces.get(inv.id)?.length),
    );
    return (
      <Fragment key={host.id}>
        {withDivider && newDay && <DateDivider at={host.createdAt} now={today} />}
        {processEntries.length > 0 && (
          <TurnProcessBar
            hostMessageId={host.id}
            agentName={host.senderName}
            processEntries={processEntries}
            invocation={source}
            traceSteps={traceSteps}
            replyText={host.content}
            traceAllowed={traceAllowed}
            open={processOpen}
            timeOptions={timeOptions}
            onToggle={() => {
              toggleTurnFold(processIds, processOpen);
              if (source) setRecapOpen(source.id, !processOpen);
            }}
          >
            {processEntries.map((step, position) =>
              renderEntry(step, {
                separated: position === 0,
                withDivider: false,
                suppressCards: true,
              }),
            )}
          </TurnProcessBar>
        )}
        {renderEntry(entry, {
          separated,
          withDivider: false,
          suppressCards: true,
          suppressRecap: processEntries.length > 0,
          extraInvocations: surfacedProcessInvocations,
          inScheduleBatch,
          onRevealTurnProcess:
            processEntries.length > 0 && processIds[0]
              ? () => revealTurnProcess(host.id, processIds[0]!, source?.id)
              : undefined,
        })}
        {receiptEntries.length > 0 && (
          <MergedReceiptFold
            hostMessageId={host.id}
            receiptEntries={receiptEntries}
            atEnd={atEnd && pendingMessages.length === 0 && hoistedCards.length === 0}
            open={receiptOpen}
            onToggle={() => toggleTurnFold(receiptIds, receiptOpen)}
            surfacedInvocations={
              (surfacedReceiptInvocations.length > 0 || surfacedReceiptRecaps.length > 0) && (
                <>
                  {renderInvocations(surfacedReceiptInvocations)}
                  {surfacedReceiptRecaps.map((inv) => (
                    <TraceRecap
                      key={`recap-${inv.id}`}
                      invocation={inv}
                      steps={traces.get(inv.id)!}
                    />
                  ))}
                </>
              )
            }
          >
            {receiptEntries.map((receipt) =>
              renderEntry(receipt, {
                separated: true,
                withDivider: false,
                suppressCards: true,
              }),
            )}
          </MergedReceiptFold>
        )}
        {hoistedCards.map(renderLiveCard)}
      </Fragment>
    );
  };
  return (
    <div
      ref={(element) => {
        messageListRef.current = element;
        setShadowHost((current) => (current === element ? current : element));
      }}
      className="message-list"
      style={covered ? { height: coveredHeight, width: coveredWidth } : undefined}
      inert={covered || undefined}
      role="log"
      aria-label={t("聊天室消息")}
      aria-live={covered ? "off" : "polite"}
      onScroll={handleScroll}
    >
      {inspected &&
        inspected.roomId === currentRoomId &&
        !inspected.messageRecalled &&
        !recalledMessageIds.has(inspected.messageId) && (
          <InvocationInspector
            {...inspection}
            selected={inspected}
            traces={traceAllowed ? traces : undefined}
            onJump={(id) => {
              jumpToMessage(id, { focus: true });
              jump.flashOrigin({ invocationIds: [inspected.id] });
            }}
            context={invocationContext(inspected, messages, pendingApprovals, traceAllowed, () => {
              jump.locateAttention(inspected, undefined, { focus: true });
              jump.flashOrigin({ invocationIds: [inspected.id] });
            })}
            others={[...invocations.values()]}
            onClose={() => inspect(undefined)}
          />
        )}
      <ShadowContent host={shadowHost}>
        <div className="message-shadow-inner">
          {!messagesLoaded &&
            (initialLoading ? (
              <RoomLoading key={currentRoomId} {...(loadingStatus ?? { phase: "messages" })} />
            ) : (
              <RoomTimelineLoading key={currentRoomId} {...loadingStatus} />
            ))}
          {messagesLoaded && messages.length === 0 && (
            <div className="empty-state">
              <HiveLogo />
              <h2>{t("今天在 #{0} 协作什么？", { 0: currentRoomName })}</h2>
              <p>
                {t("发出第一条消息，或输入")} <code>@agent-name</code> {t("邀请一个 Agent 参与。")}
              </p>
              <Button onClick={() => textareaRef.current?.focus()}>
                <span>{t("开始一条消息")}</span>
                <Icon name="arrow-right" size={16} />
              </Button>
            </div>
          )}
          <div
            className="message-scroll-content"
            ref={(element) => {
              messageScrollContentRef.current = element;
              setScrollContentElement((current) => (current === element ? current : element));
            }}
          >
            {earlierLoadable && earlier?.status === "loading" ? (
              <div className="load-earlier-status" role="status">
                <span className="load-earlier-spinner" aria-hidden="true" />
                {t("正在加载更早的消息…")}
              </div>
            ) : earlierLoadable ? (
              <Button
                size="sm"
                variant="ghost"
                className="load-earlier"
                {...(earlier?.status === "failed" ? { tone: "danger" as const } : {})}
                onClick={loadEarlier}
              >
                {earlier?.status === "failed" ? (
                  <>
                    <Icon name="refresh" size={14} />
                    <span>{t("没加载出来，点这里重试")}</span>
                  </>
                ) : (
                  t("加载更早的消息")
                )}
              </Button>
            ) : earlierTopicCount > 0 && currentTopic ? (
              <Button
                size="sm"
                variant="ghost"
                className="load-earlier"
                onClick={() => {
                  captureScrollAnchor();
                  setExpandedTopicId(currentTopic.id);
                }}
              >
                {t("显示更早的话题（{0} 条消息）", { 0: earlierTopicCount })}
              </Button>
            ) : (
              earlier?.reachedStart && (
                <div className="load-earlier-status">{t("已经是最早的消息了")}</div>
              )
            )}
            {displayItems.map((item, index) => {
              const before = displayItems[index - 1];
              // 上一条消息下面挂着过程卡、并入了回执，或上面是一段群闲聊/定时批次时，这一条和它隔开了：重新带上头像和名字
              const separated =
                before?.type === "fold" ||
                before?.type === "schedule-fold" ||
                (before?.type === "entry" &&
                  (cardsForItem(before).length > 0 || before.receiptEntries.length > 0)) ||
                (item.type === "entry" && item.processEntries.length > 0);
              if (item.type === "entry") {
                return renderMergedEntry(item, {
                  separated,
                  atEnd: index === displayItems.length - 1,
                });
              }
              if (item.type === "schedule-fold") {
                const open = scheduleFoldExpanded(item, effectiveExpandedScheduleIds);
                const first = item.runs[0]!.trigger.entry;
                const flatItems = item.runs.flatMap((run) => [run.trigger, ...run.replies]);
                return (
                  <Fragment key={`schedule-${item.key}`}>
                    {item.newDay && <DateDivider at={first.message.createdAt} now={today} />}
                    <ScheduleFold
                      runs={item.runs}
                      open={open}
                      timeOptions={timeOptions}
                      onToggle={() => toggleScheduleFold(item.ids, open)}
                    />
                    {open && (
                      <div className="schedule-fold-body">
                        {flatItems.map((nested, position) =>
                          renderMergedEntry(nested, {
                            separated:
                              position === 0 ||
                              nested.processEntries.length > 0 ||
                              flatItems[position - 1]!.receiptEntries.length > 0,
                            withDivider: false,
                            inScheduleBatch: true,
                          }),
                        )}
                      </div>
                    )}
                  </Fragment>
                );
              }
              const open = foldExpanded(item, expandedChatterIds);
              const first = item.entries[0]!;
              return (
                <Fragment key={`chatter-${item.key}`}>
                  {first.newDay && <DateDivider at={first.message.createdAt} now={today} />}
                  <ChatterFold
                    entries={item.entries}
                    open={open}
                    timeOptions={timeOptions}
                    onToggle={() => {
                      // 在底部点了展开：内容往下长，不能被贴底拉走，点的这一行留在原处
                      if (!open) scroll.releaseBottomPin();
                      setExpandedChatterIds?.((current) => {
                        const next = new Set(current);
                        if (open) for (const id of item.ids) next.delete(id);
                        else next.add(item.key);
                        return next;
                      });
                    }}
                  />
                  {open && (
                    <div className="chatter-fold-body">
                      {item.entries.map((entry, position) =>
                        renderEntry(entry, { separated: position === 0, withDivider: false }),
                      )}
                    </div>
                  )}
                </Fragment>
              );
            })}
            {earlier?.newer && !win.loadNewer ? (
              earlier.newer.status === "failed" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="load-earlier"
                  tone="danger"
                  onClick={earlier.newer.load}
                >
                  <Icon name="refresh" size={14} />
                  <span>{t("没加载出来，点这里重试")}</span>
                </Button>
              ) : (
                <div className="load-earlier-status" role="status">
                  <span className="load-earlier-spinner" aria-hidden="true" />
                  {t("正在加载后面的消息…")}
                </div>
              )
            ) : null}
            {pendingMessages.map((item, index) => {
              const previous = index > 0 ? undefined : timeline.at(-1)?.message;
              const previousPending = index > 0 ? pendingMessages[index - 1] : undefined;
              const previousAt = previousPending?.createdAt ?? previous?.createdAt;
              // 和正式消息同一套规则：跨天的前面画日期分隔线，确认后不会在它上面多出一条把它挤下去
              const newDay =
                previousAt === undefined ||
                new Date(previousAt).toDateString() !== new Date(item.createdAt).toDateString();
              const previousMine = previousPending
                ? true
                : previous !== undefined &&
                  // 上一条下面挂着过程卡时隔开了，不并在一起
                  !cardsUnder.has(previous.id) &&
                  previous.senderType === "human" &&
                  previous.kind !== "notice" &&
                  previous.kind !== "mail" &&
                  previous.kind !== "schedule" &&
                  previous.kind !== "topic" &&
                  previous.senderName.toLocaleLowerCase() === username.toLocaleLowerCase();
              const grouped =
                previousMine &&
                !newDay &&
                previousAt !== undefined &&
                Date.parse(item.createdAt) - Date.parse(previousAt) < messageGroupWindowMs;
              const quoted = item.quoting ? messageById.get(item.quoting.messageId) : undefined;
              // 按正式消息的样子拆引用块、画「回答 #N」卡片：确认后换成正式消息时样子不变
              const quoteState = quoteStateOf({
                ...pendingAsMessage(item, username),
                ...(item.quoting
                  ? {
                      quote: {
                        messageId: item.quoting.messageId,
                        seq: item.quoting.seq,
                        senderName: quoted?.senderName ?? "",
                      },
                    }
                  : {}),
              });
              return (
                <Fragment key={`pending-${item.clientMessageId}`}>
                  {newDay && <DateDivider at={item.createdAt} now={today} />}
                  <PendingMessageItem
                    item={item}
                    grouped={grouped}
                    predictedSeq={(messages.at(-1)?.seq ?? 0) + index + 1}
                    quoteState={quoteState}
                    username={username}
                    base={base}
                    authToken={authToken}
                    timeOptions={timeOptions}
                    onOpenQuote={(messageId) => {
                      if (loadedMessageIds.has(messageId)) jumpToMessage(messageId);
                    }}
                    onRetry={() => onRetryPending?.(item.clientMessageId)}
                    onRestore={() => composer.restorePending(item.clientMessageId)}
                  />
                </Fragment>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        </div>
      </ShadowContent>
      {detail && (
        <StudioMessageDialog
          key={detail.id}
          seq={detail.seq}
          decisionId={jump.studioMessage?.decisionId}
          seenTargets={seenTargets}
          onSeenOnScreen={onSeenOnScreen}
          onClose={jump.closeStudioMessage}
        >
          {renderEntry({ message: detail, newDay: false, grouped: false }, { studio: true })}
        </StudioMessageDialog>
      )}
    </div>
  );
}

function messageListOf(element: HTMLElement) {
  const root = element.getRootNode();
  return root instanceof ShadowRoot
    ? root.host
    : element.closest(".message-list,.studio-message-body");
}

/** 菜单和撤回确认都可能在首行滚走后关闭。不能让下一次回车操作屏外的按钮。 */
function returnMessageFocus(article: HTMLElement, trigger: HTMLElement | undefined) {
  if (!article.isConnected) return;
  const list = messageListOf(article);
  const bounds = list?.getBoundingClientRect();
  const top = Math.max(0, bounds?.top ?? 0);
  const bottom = Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight);
  const left = Math.max(0, bounds?.left ?? 0);
  const right = Math.min(window.innerWidth, bounds?.right ?? window.innerWidth);
  // 正文菜单没有按钮锚点。窗口变窄时，原来的快捷操作也可能已折进「更多」。
  const more = article.querySelector<HTMLElement>(".message-more");
  for (const button of new Set([trigger, more])) {
    if (!button?.isConnected || button.tabIndex < 0) continue;
    const box = button.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (x < left || x > right || y < top || y > bottom) continue;
    button.focus({ preventScroll: true });
    // 触屏操作期间窗口可能暂时失焦，此时 :focus 为假，但焦点已经正确落在按钮上。
    const root = button.getRootNode();
    if ((root instanceof ShadowRoot ? root : document).activeElement === button) return;
  }
  const body = article.querySelector<HTMLElement>(".message-body");
  const rect = body?.getBoundingClientRect();
  if (
    body &&
    rect &&
    rect.bottom > top &&
    rect.top < bottom &&
    rect.right > left &&
    rect.left < right
  ) {
    // 只在回焦时让正文接收焦点，避免平时点文字也让工具栏常驻。
    body.tabIndex = -1;
    body.addEventListener("blur", () => body.removeAttribute("tabindex"), { once: true });
    body.focus({ preventScroll: true });
  } else {
    list?.closest<HTMLElement>(".chat-panel")?.focus({ preventScroll: true });
  }
}

/** 对话流里的一条消息：头像与名字、正文（Agent 之间的往来默认收成一行）、附件、提问选项、任务状态和操作按钮 */
function MessageItem({
  studio,
  message,
  readOnly,
  grouped,
  membersByName,
  timeOptions,
  invocationsByMessage,
  choiceAnswers,
  loadedMessageIds,
  processCardOf,
  invocationRow,
  scheduleFallbackOutcome,
  questionActivityId,
  questionActions,
  replyTarget,
  replySource,
  quoteState,
  jump,
  share,
  composer,
  actions,
  currentRoomWorkspace,
  username,
  isOwner,
  base,
  authToken,
  participants,
  invocations,
  traces,
  pendingApprovals,
  agentAvatarByName,
  openMachineIds,
  setOpenMachineIds,
  openSenderMenu,
  openContextMenu,
  traceAllowed,
  canMentionAgents,
  guestName,
  revealRecap,
  onRevealTurnProcess,
  releaseBottomPin,
  locateMessageFromMarkdown,
  onRecordTodo,
  onContinueSession,
  onQuoteInMain,
  dockPreview,
  canViewWorkspace,
  openWorkspaceFor,
}: {
  message: ChatMessage;
  grouped: boolean;
  membersByName: ReadonlyMap<string, Participant>;
  timeOptions: TimeOptions;
  invocationsByMessage: ReadonlyMap<string, Invocation[]>;
  studio: boolean;
  choiceAnswers: ReadonlyMap<string, QuestionAnswer>;
  loadedMessageIds: ReadonlySet<string>;
  processCardOf: ReadonlyMap<string, string>;
  invocationRow: ReactNode;
  scheduleFallbackOutcome?: "reply" | "abnormal" | "no_reply" | "none" | undefined;
  questionActivityId: string | undefined;
  questionActions: ReactNode;
  replyTarget: ReplyTarget | undefined;
  /** 产生这条回复的那次调用（有过程记录时右键能「看这一轮过程」） */
  replySource: Invocation | undefined;
  quoteState: QuoteState | undefined;
  jump: ReturnType<typeof useMessageJump>;
  share: ShareSelection;
  composer: ComposerState;
  readOnly: boolean;
  actions: MessageActions;
  currentRoomWorkspace: string | undefined;
  username: string;
  isOwner: boolean;
  base: string;
  authToken: string | undefined;
  participants: Participant[];
  invocations: ReadonlyMap<string, Invocation>;
  traces: ReadonlyMap<string, TraceStep[]>;
  pendingApprovals: ReadonlySet<string>;
  agentAvatarByName: ReadonlyMap<string, string | undefined>;
  openMachineIds: ReadonlySet<string>;
  setOpenMachineIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  openSenderMenu: SenderMenuOpener;
  openContextMenu: MenuOpener;
  traceAllowed: boolean;
  canMentionAgents: boolean;
  /** 访客的名字：访客只能停全是自己发起的一轮 */
  guestName: string | undefined;
  revealRecap: (invocationId: string) => void;
  /** 本条回复上方有折叠的同轮进度/委派时，右键「看这一轮过程」展开它 */
  onRevealTurnProcess?: (() => void) | undefined;
  releaseBottomPin: () => void;
  locateMessageFromMarkdown: (target: { messageId: string; messageSeq: number }) => void;
  onContinueSession?: ((message: ChatMessage) => void) | undefined;
  onQuoteInMain?: ((message: ChatMessage) => void) | undefined;
  onRecordTodo?: ((message: ChatMessage) => Promise<void>) | undefined;
  dockPreview: DockPreview;
  canViewWorkspace: boolean;
  openWorkspaceFor: (agent: string) => void;
}) {
  const formatMessageTime = (iso: string) => messageTimeLabel(iso, timeOptions);
  const isMachine = isMachineMessage(
    message,
    (name) => membersByName.get(name.toLocaleLowerCase())?.type === "agent",
  );
  const {
    highlightedMessageId,
    pendingJumpId,
    jumpToMessage,
    jumpToProcess,
    locateMessage,
    flash,
    flashOrigin,
  } = jump;
  const { shareMode, selectedMessageIds, toggleMessageSelected } = share;
  const { answering, answerQuestion, appendMention } = composer;
  const {
    pendingAnswers,
    submitChoice,
    copiedMessageId,
    copySeqReference,
    copyMessageContent,
    recallCandidateId,
    setRecallCandidateId,
    recallMessage,
    retryInvocation,
    cancelInvocation,
    copyPlainText,
  } = actions;
  const pendingQuestion =
    message.kind === "question" && message.parentMessageId
      ? waitingInvocationForQuestion(
          message,
          invocationsByMessage.get(message.parentMessageId) ?? [],
        )
      : undefined;
  const waiting =
    !message.deletedAt &&
    !message.withdrawn &&
    (message.approval ? pendingApprovals.has(message.id) : Boolean(pendingQuestion));
  const canAnswer = canHandleApproval(message, participants, username, isOwner);
  const questionLabel = !canAnswer
    ? message.approval?.ask
      ? t("待回答")
      : t("待放行")
    : pendingQuestion
      ? awaitingAnswerLabel(answerAwaits(pendingQuestion, { username, isOwner }))
      : studio && message.approval && !message.approval.ask
        ? t("等你放行")
        : t("等你回答");
  const rawQuestion =
    waiting && message.text?.key === "question.ask" ? message.text.params?.question : undefined;
  const bodyContent = messageBodyContent(message);
  // 只省略卡片里重复的前缀，复制、引用保留消息原文。
  const displayContent =
    typeof rawQuestion === "string" && rawQuestion.trim() ? rawQuestion : bodyContent;
  const self = message.senderName.toLocaleLowerCase() === username.toLocaleLowerCase();
  /** 新邮件提醒：画成邮件卡片（多封的旧提醒拼不出来，照旧显示原文） */
  const mailKind = message.kind === "mail";
  const mailNotice = mailKind ? mailNoticeOf(message) : undefined;
  /** 定时触发消息：画成紧凑可展开系统卡，不按房主本人大段气泡展示 */
  const scheduleKind = message.kind === "schedule";
  const scheduleMeta = scheduleKind ? scheduleTriggerMeta(message) : undefined;
  const scheduleInvocations = scheduleKind ? invocationsByMessage.get(message.id) : undefined;
  const scheduleAgentOnline = scheduleMeta?.agent
    ? membersByName.get(scheduleMeta.agent.toLocaleLowerCase())?.status !== "offline"
    : true;
  const scheduleStatus = scheduleMeta
    ? scheduleTriggerStatus(scheduleInvocations, scheduleAgentOnline, scheduleFallbackOutcome)
    : undefined;
  const scheduleOpen = openMachineIds.has(message.id);
  // 邮件提醒、定时触发以房主/发起人名义发出，飞书群机器人也可能以 human 身份同步进来。
  const humanPost =
    message.senderType === "human" && !mailKind && !scheduleKind && !message.via?.bot;
  const ownPost = humanPost && self;
  /** 引用回复：引用 Agent 的话默认顺手 @ 它（访客不能 @ Agent 时不补）；引用新邮件提醒/定时触发只摘关键信息 */
  const quoteThis = (selection?: string) =>
    composer.quoteMessage(
      { ...message, content: bodyContent },
      {
        ...(selection ? { selection } : {}),
        ...(mailNotice && !selection ? { excerpt: mailHandOffLines(mailNotice) } : {}),
        ...(scheduleMeta && !selection ? { excerpt: scheduleQuoteExcerpt(message) } : {}),
        ...(message.senderType === "agent" && canMentionAgents && !self
          ? { mention: message.senderName }
          : {}),
      },
    );
  /**
   * 「交给 Agent」：把这条提醒引用进输入框并 @ 主 Agent（没设主 Agent 就只引用，自己 @），
   * 引用里带着邮箱和邮件 id，Agent 拿去用 hive_mail_read 读。访客不能 @ Agent 时不给
   */
  const lead = composer.leadAgent;
  const mailHandOff =
    mailNotice && !shareMode && canMentionAgents
      ? {
          label: lead ? t("交给 {0}", { 0: lead }) : t("交给 Agent"),
          tooltip: lead
            ? t("引用到输入框并 @ {0}，补一句要它做什么再发出", { 0: lead })
            : t("引用到输入框，@ 一个 Agent、补一句要它做什么再发出"),
          onClick: () =>
            composer.quoteMessage(
              { ...message, content: bodyContent },
              { excerpt: mailHandOffLines(mailNotice), ...(lead ? { mention: lead } : {}) },
            ),
        }
      : undefined;
  const mailbox = mailKind ? mailboxOf(message) : undefined;
  const mailCount = mailKind ? mailCountOf(message) : 0;
  /**
   * 消息的右键菜单（也从操作条的「更多」按钮打开）：分享模式、已撤回的、点在输入框或图片上的，
   * 以及从预览弹窗等 portal 里冒泡上来的，都留给浏览器原生菜单（图片要能「复制图片」「另存为」）。
   * anchor 是「更多」按钮：菜单贴着按钮弹出
   */
  // 触屏长按消息打开右键菜单（头像、名字上长按是成员菜单，和右击一样按按下的位置分）
  const longPress = useLongPress();
  // 菜单里的「选择文字」：可选字期间长按、系统菜单都交还给系统
  const textSelect = useMessageTextSelect();
  /** 左击头像：和右击同一份成员菜单。分享模式下点头像算选中这条消息，选字期间不弹 */
  const clickAvatar = (event: ReactMouseEvent<HTMLElement>) => {
    if (shareMode || textSelect.selecting) return;
    openSenderMenu(event, { id: message.senderId, name: message.senderName });
  };
  const [moreOpen, setMoreOpen] = useState(false);
  const recallTrigger = useRef<HTMLElement | null>(null);
  const [recallPoint, setRecallPoint] = useState<PopoverPoint>();
  const restoreRecallFocus = useRef(false);
  const confirmingRecall =
    !message.deletedAt &&
    !shareMode &&
    !readOnly &&
    self &&
    recallCandidateId === message.id &&
    (studio || !jump.studioMessage);
  const cancelRecall = () => {
    restoreRecallFocus.current = true;
    setRecallCandidateId(undefined);
  };
  // 消息滚出列表后不能留下可用键盘确认的隐藏按钮，也不要把聊天滚回原处。
  useEffect(() => {
    const trigger = recallTrigger.current;
    if (!confirmingRecall || !trigger || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry || entry.isIntersecting) return;
      restoreRecallFocus.current = true;
      setRecallCandidateId((current) => (current === message.id ? undefined : current));
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [confirmingRecall, message.id, setRecallCandidateId]);
  // 关闭后再回焦。若确认期间窗口变窄，撤回已折进「更多」，就回到同一条消息的「更多」。
  useLayoutEffect(() => {
    if (confirmingRecall || !restoreRecallFocus.current) return;
    restoreRecallFocus.current = false;
    const trigger = recallTrigger.current;
    const article = trigger?.closest<HTMLElement>("article.message");
    if (article && trigger) returnMessageFocus(article, trigger);
  }, [confirmingRecall]);
  const requestRecall = (trigger: HTMLElement, point?: { x: number; y: number }) => {
    recallTrigger.current = trigger;
    // 正文右键、长按时，首行的按钮可能早已滚出。确认框跟着点击处，整条消息离屏才关闭。
    if (point) {
      const box = trigger.getBoundingClientRect();
      setRecallPoint({
        x: point.x - box.left,
        y: point.y - box.top,
        boundary: messageListOf(trigger),
      });
    } else setRecallPoint(undefined);
    setRecallCandidateId(message.id);
  };
  const openMessageMenu = (event: ReactMouseEvent<HTMLElement>, anchor?: HTMLElement) => {
    if (shareMode || message.deletedAt || textSelect.selecting || keepsNativeContextMenu(event))
      return;
    const article = event.currentTarget.closest<HTMLElement>("article.message");
    if (!article) return;
    event.preventDefault();
    const selection = selectedTextWithin(article);
    const own = invocationsByMessage.get(message.id) ?? [];
    const online = (invocation: Invocation) =>
      participants.some((p) => p.id === invocation.agentId && p.status !== "offline");
    const cardInvocation = own.find((invocation) => processCardOf.has(invocation.id));
    const replySteps = replySource ? traces.get(replySource.id) : undefined;
    const point = anchor ? anchoredMenuPoint(anchor) : contextMenuPoint(event);
    openContextMenu({
      ...point,
      onReturnFocus: (target) => returnMessageFocus(article, target),
      ...(anchor ? { onTriggerExpanded: setMoreOpen } : {}),
      title: `#${message.seq} · ${message.senderName}`,
      items: messageMenuItems({
        seq: message.seq,
        senderName: message.senderName,
        selection,
        target: anchor ? {} : menuTargetOf(event.target, article),
        quote: readOnly ? undefined : quoteThis,
        copyText: () => void copyMessageContent(message),
        // 只在触屏上给：长按打开的，或只用手指的设备上点「更多」打开的
        selectText:
          isTouchContextMenu(event.nativeEvent) || (anchor && isFingerTyping())
            ? () => textSelect.start(article)
            : undefined,
        copySelection: (text) => void copyPlainText(text),
        copySeq: () => void copySeqReference(message),
        copyLink: () =>
          void copyPlainText(`[#${message.seq}](#message/${message.id}/${message.seq})`),
        copyValue: (value) => void copyPlainText(value),
        mention:
          !readOnly && !self && (message.senderType === "human" || canMentionAgents)
            ? () => appendMention(message.senderName)
            : undefined,
        showProcess: !traceAllowed
          ? undefined
          : onRevealTurnProcess
            ? onRevealTurnProcess
            : replySource && replySteps?.length
              ? () => revealRecap(replySource.id)
              : cardInvocation
                ? () => {
                    if (cardInvocation.status === "waiting_human")
                      jump.locateAttention(cardInvocation);
                    else
                      jumpToProcess(processCardOf.get(cardInvocation.id)!, {
                        invocationIds: [cardInvocation.id],
                      });
                  }
                : undefined,
        viewChanges:
          message.senderType === "agent" && canViewWorkspace && currentRoomWorkspace
            ? () => openWorkspaceFor(message.senderName)
            : undefined,
        continueSession:
          onContinueSession && !readOnly && !message.deletedAt
            ? () => onContinueSession(message)
            : undefined,
        quoteInMain:
          onQuoteInMain && !readOnly && !message.deletedAt && !mailNotice
            ? () => onQuoteInMain({ ...message, content: bodyContent })
            : undefined,
        recordTodo: onRecordTodo && !readOnly ? () => void onRecordTodo(message) : undefined,
        retries: (readOnly ? [] : own)
          .filter(
            (invocation) =>
              !isExtendableBlock(invocation) &&
              canRetryInvocation(invocation, online(invocation)) &&
              (invocation.blockReason !== "guest_approval" || isOwner),
          )
          .map((invocation) => ({
            label: `${retryLabel(invocation)} @${invocation.agentName}`,
            run: () => retryInvocation(invocation),
          })),
        stops: (readOnly ? [] : own)
          .filter(
            (invocation) =>
              canCancelInvocation(invocation) &&
              (!guestName || guestCanStopTurn(invocation, invocations.values(), guestName)),
          )
          .map((invocation) => ({
            label: t("停止 @{0}", { 0: invocation.agentName }),
            run: () => cancelInvocation(invocation),
          })),
        recall:
          self && !readOnly
            ? () => (anchor ? requestRecall(anchor) : requestRecall(article, point))
            : undefined,
      }),
    });
  };
  const replyLink = replyTarget && !shareMode && (
    <Tooltip
      content={
        replyTarget.seq !== undefined
          ? t("回应 #{0}：{1}", { 0: replyTarget.seq, 1: replyTarget.preview ?? "" })
          : t("跳到它回应的那条消息")
      }
    >
      <Pressable
        className="message-reply-to"
        aria-label={
          replyTarget.seq !== undefined
            ? t("跳到原消息 #{0}：{1}", { 0: replyTarget.seq, 1: replyTarget.preview ?? "" })
            : t("跳到它回应的那条消息")
        }
        onClick={(event) => {
          event.stopPropagation();
          if (loadedMessageIds.has(replyTarget.messageId)) jumpToMessage(replyTarget.messageId);
          else
            // 不在已加载范围：原消息一定比回复早，从回复往前一段按 seq 补拉再定位
            void locateMessage({
              messageId: replyTarget.messageId,
              messageSeq: Math.max(1, message.seq - 5000),
            });
          flashOrigin({
            messageIds: [message.id],
            invocationIds: replyTarget.invocationId ? [replyTarget.invocationId] : [],
          });
        }}
      >
        <Icon name="arrow-up" size={11} />
        {replyTarget.seq !== undefined ? t("回应 #{0}", { 0: replyTarget.seq }) : t("回应原消息")}
      </Pressable>
    </Tooltip>
  );
  const sequence = (
    <Tooltip
      content={grouped ? t("复制序号引用") : t("复制序号引用（可用于在聊天中引用这条消息）")}
    >
      <Pressable
        className="message-seq"
        aria-label={t("复制消息序号 #{0}", { 0: message.seq })}
        onClick={(event) => {
          event.stopPropagation();
          void copySeqReference(message);
        }}
      >
        {copiedMessageId === `seq:${message.id}` ? t("已复制") : `#${message.seq}`}
      </Pressable>
    </Tooltip>
  );
  // 先排常驻的时间和回应链接，只有末尾的快捷操作（含本条序号）随悬停显隐。
  const messageActions = !message.deletedAt && !shareMode && (
    <div className="message-actions">
      {onRecordTodo && (
        <IconButton
          size="sm"
          label={t("记为待办")}
          tooltip={t("记为待办")}
          onClick={() => void onRecordTodo(message)}
        >
          <Icon name="check" size={15} />
        </IconButton>
      )}
      {!readOnly && (
        <IconButton
          size="sm"
          className="message-quote-action"
          label={t("引用回复 #{0}", { 0: message.seq })}
          tooltip={t("引用")}
          onClick={() => quoteThis()}
        >
          <Icon name="quote" size={15} />
        </IconButton>
      )}
      <IconButton
        size="sm"
        className="message-copy-action"
        label={t("复制消息原文")}
        tooltip={t("复制消息")}
        onClick={() => void copyMessageContent(message)}
      >
        <Icon name={copiedMessageId === message.id ? "check" : "copy"} size={15} />
      </IconButton>
      {readOnly ? null : !self ? (
        <IconButton
          size="sm"
          label={t("在输入框中提及 {0}", { 0: message.senderName })}
          tooltip={`@${message.senderName}`}
          onClick={() => appendMention(message.senderName)}
        >
          @
        </IconButton>
      ) : (
        <IconButton
          size="sm"
          tone="danger"
          label={t("撤回这条消息")}
          tooltip={t("撤回")}
          aria-expanded={confirmingRecall}
          onClick={(event) =>
            confirmingRecall ? cancelRecall() : requestRecall(event.currentTarget)
          }
        >
          <Icon name="undo" size={15} />
        </IconButton>
      )}
      <IconButton
        size="sm"
        className="message-more"
        label={t("更多操作")}
        tooltip={t("更多（也可以右键消息）")}
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        onClick={(event) => {
          if (moreOpen) openContextMenu(undefined);
          else if (confirmingRecall && recallTrigger.current === event.currentTarget)
            cancelRecall();
          else openMessageMenu(event, event.currentTarget);
        }}
      >
        <Icon name="more" size={16} />
      </IconButton>
      {sequence}
    </div>
  );
  const recallConfirmation =
    confirmingRecall &&
    (() => {
      // 这条消息派出、还没结束的任务：撤回时默认一起停掉
      const open = (invocationsByMessage.get(message.id) ?? []).filter((invocation) =>
        ["queued", "running", "waiting_human", "blocked"].includes(invocation.status),
      );
      // 只有已经开始做的才有「只撤回、让它做完」可选；排队中的撤回后本来就不会再执行
      const started = open.some(
        (invocation) => invocation.status === "running" || invocation.status === "waiting_human",
      );
      const noteId = `recall-note-${message.id}`;
      return (
        <Popover
          inline
          className="message-recall-popover"
          label={t("确认撤回")}
          anchorRef={recallTrigger}
          point={recallPoint}
          onClose={(outside) => {
            if (outside && !isBlankPointerDown(outside)) {
              setRecallCandidateId(undefined);
              return;
            }
            outside?.preventDefault();
            cancelRecall();
          }}
        >
          <span
            className={`message-recall-confirm ${open.length ? "with-tasks" : ""}`}
            role="group"
            aria-label={t("确认撤回")}
            {...(open.length ? { "aria-describedby": noteId } : {})}
          >
            <span className="message-recall-question">
              {open.length
                ? t("撤回并停止 {0} 的任务？", {
                    0: [...new Set(open.map((invocation) => `@${invocation.agentName}`))].join(
                      "、",
                    ),
                  })
                : t("撤回这条消息？")}
            </span>
            {open.length > 0 && (
              <small id={noteId} className="message-recall-note">
                {t(
                  "只停这条消息直接派出的任务，它们再派出去的子任务不受影响；已经改的文件、跑过的命令不会撤销。",
                )}
              </small>
            )}
            <span className="message-recall-actions">
              <Button size="sm" onClick={cancelRecall}>
                {t("取消")}
              </Button>
              {started && (
                <Tooltip content={t("消息撤回，正在做的照常做完，只是不再回复")}>
                  <Button size="sm" onClick={() => recallMessage(message.id)}>
                    {t("只撤回")}
                  </Button>
                </Tooltip>
              )}
              <Button
                size="sm"
                variant="danger"
                onClick={() => recallMessage(message.id, open.length > 0)}
              >
                {open.length ? t("撤回并停止") : t("撤回")}
              </Button>
            </span>
          </span>
        </Popover>
      );
    })();
  return (
    <article
      className={`message ${message.senderType} ${humanPost ? "with-bubble" : ""} ${
        ownPost ? "own" : ""
      } ${mailKind ? "mail-notice" : ""} ${scheduleKind ? "schedule-notice" : ""} ${grouped ? "grouped" : ""} ${
        shareMode && !message.deletedAt ? "selectable" : ""
      } ${selectedMessageIds.has(message.id) ? "selected" : ""} ${
        message.deletedAt ? "deleted" : ""
      } ${highlightedMessageId === message.id || flash.messageIds.has(message.id) ? "highlighted" : ""} ${
        message.kind === "question"
          ? `question${message.withdrawn ? " withdrawn" : ""}${waiting ? " awaiting" : ""}`
          : ""
      } ${message.kind === "progress" ? "progress-update" : ""} ${isMachine ? "machine" : ""} ${
        textSelect.selecting ? "text-selecting" : ""
      }`}
      data-message-id={message.id}
      data-activity-id={waiting ? questionActivityId : undefined}
      style={message.senderType === "human" ? avatarHueStyle(message.senderName) : undefined}
      onClick={
        shareMode && !message.deletedAt ? () => toggleMessageSelected(message.id) : undefined
      }
      {...(shareMode || textSelect.selecting ? {} : longPress)}
      onContextMenu={openMessageMenu}
    >
      {grouped ? (
        <GroupedTime at={message.createdAt} options={timeOptions} />
      ) : mailKind ? (
        <span className="avatar mail-notice-avatar" aria-hidden="true">
          <Icon name="mail" size={16} />
        </span>
      ) : scheduleKind ? (
        <span className="avatar schedule-notice-avatar" aria-hidden="true">
          <Icon name="clock" size={15} />
        </span>
      ) : (
        <span
          className={`avatar ${message.senderType}`}
          aria-hidden="true"
          onClick={clickAvatar}
          onContextMenu={(event) =>
            openSenderMenu(event, {
              id: message.senderId,
              name: message.senderName,
            })
          }
        >
          <AvatarGlyph
            type={message.senderType}
            name={message.senderName}
            avatar={agentAvatarByName.get(message.senderName.toLocaleLowerCase())}
          />
        </span>
      )}
      <div className="message-content">
        {message.kind === "progress" && grouped && (
          <Tooltip content={t("Agent 执行中途发来的进度，最终结论在它之后的回复里")}>
            <span className="message-progress-tag">{t("进度")}</span>
          </Tooltip>
        )}
        {!grouped && (
          <header>
            {mailKind ? (
              <>
                <strong className="message-sender">
                  {mailCount > 1 ? t("{0} 封新邮件", { 0: mailCount }) : t("新邮件")}
                </strong>
                {mailbox && (
                  <Tooltip
                    content={t("收件邮箱。这条提醒由 Hive 代 {0} 发出，不会唤醒 Agent", {
                      0: message.senderName,
                    })}
                  >
                    <span className="mail-notice-mailbox">{mailbox}</span>
                  </Tooltip>
                )}
              </>
            ) : scheduleKind ? (
              <Tooltip
                content={t("由 Hive 按定时计划代 {0} 发出，不改变原定时指令", {
                  0: scheduleMeta?.requester ?? message.senderName,
                })}
              >
                <strong className="message-sender">{t("定时触发")}</strong>
              </Tooltip>
            ) : (
              // 名字也能右击，键盘聚焦后按菜单键或 Shift+F10 一样能打开
              <strong
                className="message-sender"
                tabIndex={0}
                aria-haspopup="menu"
                onContextMenu={(event) =>
                  openSenderMenu(event, {
                    id: message.senderId,
                    name: message.senderName,
                  })
                }
              >
                {message.senderName}
              </strong>
            )}
            {message.senderType === "agent" && <span className="sr-only">Agent</span>}
            {ownPost && <b>{t("你")}</b>}
            {waiting && !pendingAnswers.has(message.id) && !choiceAnswers.has(message.id) && (
              <span className="question-state">{questionLabel}</span>
            )}
            {message.kind === "progress" && (
              <Tooltip content={t("Agent 执行中途发来的进度，最终结论在它之后的回复里")}>
                <span className="message-progress-tag">{t("进度")}</span>
              </Tooltip>
            )}
            {message.via &&
              (message.via.passive ? (
                // 飞书群里没 @ 机器人的消息：只同步进房间，没派活；补进来的历史标出原来的发送时间。
                // 群里别的机器人（智能体）发的另标「机器人」：@ 了 Hive 的机器人也只同步、不派活
                <Tooltip
                  content={
                    message.via.bot
                      ? message.via.sentAt
                        ? t("群里别的机器人发的，只同步进房间、不派活；在飞书里发于 {0}", {
                            0: formatMessageTime(message.via.sentAt),
                          })
                        : t("群里别的机器人发的，只同步进房间、不派活")
                      : message.via.sentAt
                        ? t("群里没 @机器人 的消息，只同步进房间、不派活；在飞书里发于 {0}", {
                            0: formatMessageTime(message.via.sentAt),
                          })
                        : t("群里没 @机器人 的消息，只同步进房间、不派活")
                  }
                >
                  <span className="message-via">
                    {t("来自{0}群", { 0: IM_CHANNEL_LABELS[message.via.channel] })}
                    {message.via.bot && <b className="message-via-bot">{t("机器人")}</b>}
                  </span>
                </Tooltip>
              ) : message.via.bot ? (
                // 群里别的机器人在接 Agent 的话（那个 Agent 刚在群里 @ 过它）：唤醒了那个 Agent
                <Tooltip content={t("群里别的机器人在回 Agent 在群里 @ 它的话，叫醒了那个 Agent")}>
                  <span className="message-via">
                    {t("来自{0}群", { 0: IM_CHANNEL_LABELS[message.via.channel] })}
                    <b className="message-via-bot">{t("机器人")}</b>
                  </span>
                </Tooltip>
              ) : (
                <span className="message-via">
                  {t("来自{0}", { 0: IM_CHANNEL_LABELS[message.via.channel] })}
                </span>
              ))}
            <div className="message-stamp">
              <div className="message-references">
                <MessageTime at={message.createdAt} options={timeOptions} />
                {replyLink}
              </div>
              {messageActions || sequence}
            </div>
            {questionActions}
          </header>
        )}
        {grouped && replyLink && <div className="message-reply-to-row">{replyLink}</div>}
        {message.deletedAt ? (
          <p className="message-recalled">
            {message.senderName.toLocaleLowerCase() === username.toLocaleLowerCase()
              ? t("你撤回了一条消息")
              : t("{0} 撤回了一条消息", { 0: message.senderName })}
          </p>
        ) : scheduleMeta ? (
          <ScheduleTriggerCard
            meta={scheduleMeta}
            status={scheduleStatus}
            open={scheduleOpen}
            collapsible={!studio}
            shareMode={shareMode}
            onToggle={() => {
              if (!scheduleOpen) releaseBottomPin();
              setOpenMachineIds((current) => {
                const next = new Set(current);
                if (next.has(message.id)) next.delete(message.id);
                else next.add(message.id);
                return next;
              });
            }}
            onJumpOrigin={
              scheduleMeta.originSeq !== undefined
                ? () => {
                    const originId = scheduleMeta.originMessageId;
                    if (originId && loadedMessageIds.has(originId)) jumpToMessage(originId);
                    else
                      void locateMessage({
                        messageId: originId,
                        messageSeq: scheduleMeta.originSeq,
                      });
                    flashOrigin({ messageIds: [message.id] });
                  }
                : undefined
            }
          >
            <Suspense
              fallback={
                <p className="message-body-fallback">
                  {scheduleMeta.structured ? scheduleMeta.task : bodyContent}
                </p>
              }
            >
              <MentionMembers.Provider value={membersByName}>
                <MessageMarkdown
                  content={scheduleMeta.structured ? scheduleMeta.task : bodyContent}
                  deferImages={studio}
                  onLocateMessage={locateMessageFromMarkdown}
                />
              </MentionMembers.Provider>
            </Suspense>
          </ScheduleTriggerCard>
        ) : isMachine && !studio && !openMachineIds.has(message.id) ? (
          (() => {
            const preview = machinePreview(message);
            return (
              <Tooltip content={t("Agent 之间的往来，点开看全文")}>
                <Pressable
                  className="message-machine-card"
                  aria-expanded={false}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenMachineIds((current) => new Set(current).add(message.id));
                  }}
                >
                  <span className="message-machine-label">
                    <span>
                      {splitMentions(preview.label).map((part, index) =>
                        part.mention ? <mark key={index}>{part.text}</mark> : part.text,
                      )}
                    </span>
                    <small>{t("展开")}</small>
                  </span>
                  {preview.text && (
                    <span className="message-machine-text">
                      {splitMentions(preview.text).map((part, index) =>
                        part.mention ? <mark key={index}>{part.text}</mark> : part.text,
                      )}
                    </span>
                  )}
                </Pressable>
              </Tooltip>
            );
          })()
        ) : (
          message.content && (
            <div className={`message-body ${mailNotice && !quoteState ? "mail-notice-body" : ""}`}>
              {isMachine && !studio && (
                <Pressable
                  className="message-machine-collapse"
                  aria-expanded={true}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenMachineIds((current) => {
                      const next = new Set(current);
                      next.delete(message.id);
                      return next;
                    });
                  }}
                >
                  {t("收起")}
                </Pressable>
              )}
              {quoteState && (
                <QuoteCard
                  quote={quoteState}
                  onOpen={() => {
                    if (quoteState.loaded) jumpToMessage(quoteState.messageId);
                    else
                      void locateMessage({
                        messageId: quoteState.messageId,
                        messageSeq: quoteState.seq,
                      });
                    flashOrigin({ messageIds: [message.id] });
                  }}
                />
              )}
              {message.kind === "mail" && !quoteState && bodyContent ? (
                // 新邮件提醒里的发件人、主题、摘要来自外部：画成邮件卡片（拼不出卡片的旧提醒原样显示），
                // 都不当 Markdown 渲染，图片不加载（防跟踪像素）、链接不可点（防钓鱼）
                mailNotice ? (
                  <LiveMailNoticeCard
                    notice={mailNotice}
                    timeOptions={timeOptions}
                    handOff={mailHandOff}
                    interactive={!shareMode}
                  />
                ) : (
                  <p className="message-plain">{mailPlainText(bodyContent)}</p>
                )
              ) : (
                (quoteState?.body ?? displayContent) && (
                  <CollapsibleMessage
                    content={quoteState?.body ?? displayContent}
                    // 代发邮件的申请要看完全文才能批：不折叠
                    enabled={
                      message.senderType === "agent" && message.approval?.tool !== "hive_mail_send"
                    }
                    storageKey={`superhive.message-expanded:${message.roomId}:${message.id}`}
                    expandOnLocate={
                      pendingJumpId === message.id || highlightedMessageId === message.id
                    }
                    forceExpanded={shareMode || studio}
                    onToggle={releaseBottomPin}
                  >
                    <Suspense
                      fallback={
                        <p className="message-body-fallback">
                          {quoteState?.body ?? displayContent}
                        </p>
                      }
                    >
                      <MentionMembers.Provider value={membersByName}>
                        <MessageMarkdown
                          content={quoteState?.body ?? displayContent}
                          deferImages={studio}
                          onLocateMessage={locateMessageFromMarkdown}
                        />
                      </MentionMembers.Provider>
                    </Suspense>
                  </CollapsibleMessage>
                )
              )}
            </div>
          )
        )}
        {!message.deletedAt && message.attachmentsCleared && (
          <small className="message-attachments-cleared">{t("附件已清理")}</small>
        )}
        {!message.deletedAt && message.attachments?.length ? (
          <MessageAttachments
            studio={studio}
            attachments={message.attachments}
            base={base}
            token={authToken}
            {...(!studio && {
              onDock: (attachment: Attachment) =>
                dockPreview(attachment, {
                  senderId: message.senderId,
                  seq: message.seq,
                }),
            })}
          />
        ) : null}
        {message.question && !message.deletedAt && (
          <QuestionOptions
            spec={message.question}
            waiting={waiting}
            labelInHeader
            {...(message.withdrawn ? { withdrawn: message.withdrawn } : {})}
            allowOther={!message.approval}
            readOnly={readOnly || !canAnswer}
            pending={pendingAnswers.has(message.id) && !choiceAnswers.has(message.id)}
            {...(choiceAnswers.get(message.id) ? { answer: choiceAnswers.get(message.id)! } : {})}
            onSubmit={(selected, other) => submitChoice(message, selected, other)}
          />
        )}
        {message.kind === "question" &&
          !message.question &&
          message.withdrawn &&
          !message.deletedAt && <QuestionWithdrawnNote withdrawal={message.withdrawn} />}
        {!shareMode &&
          !readOnly &&
          !message.question &&
          canAnswer &&
          waiting &&
          (pendingQuestion || (studio && message.approval?.ask === "text")) && (
            <Pressable
              className="question-answer"
              aria-label={t("回答 {0} 的提问", { 0: message.senderName })}
              onClick={(event) => {
                event.stopPropagation();
                answerQuestion(message);
              }}
            >
              {answering?.id === message.id ? t("正在回答…") : t("回答")}
            </Pressable>
          )}
        {invocationRow}
        {(!scheduleKind || scheduleOpen || studio) &&
          (invocationsByMessage.get(message.id) ?? [])
            .filter(
              (invocation) =>
                !message.deletedAt &&
                !invocation.messageRecalled &&
                !invocation.replyMessageId &&
                !showsLiveCard(invocation) &&
                invocation.status !== "queued" &&
                Boolean(traces.get(invocation.id)?.length),
            )
            .map((invocation) => (
              <TraceRecap
                key={`recap-${invocation.id}`}
                invocation={invocation}
                steps={traces.get(invocation.id)!}
              />
            ))}
      </div>
      {message.deletedAt ? null : shareMode ? (
        <span
          className={`select-indicator ${selectedMessageIds.has(message.id) ? "on" : ""}`}
          role="checkbox"
          aria-checked={selectedMessageIds.has(message.id)}
          aria-label={t("选择 {0} 的消息", { 0: message.senderName })}
        >
          {selectedMessageIds.has(message.id) && <Icon name="check" size={12} />}
        </span>
      ) : (
        grouped && messageActions
      )}
      {recallConfirmation}
    </article>
  );
}

/** 消息里引用的原消息：点了跳回去并闪一下；原消息撤回了就只说不可见，不再露出摘录 */
/** 先显示的消息拼成正式消息的样子，好用同一套引用、回答卡片的拆法 */
function pendingAsMessage(item: PendingMessage, username: string): ChatMessage {
  return {
    id: item.clientMessageId,
    roomId: item.roomId,
    seq: Number.MAX_SAFE_INTEGER,
    senderId: "",
    senderName: username,
    senderType: "human",
    content: item.payload.content,
    mentions: [],
    traceId: "",
    hopCount: 0,
    clientMessageId: item.clientMessageId,
    createdAt: item.createdAt,
    ...(item.payload.replyToMessageId ? { replyToMessageId: item.payload.replyToMessageId } : {}),
  };
}

/**
 * 自己刚发、Server 还没确认的消息：和正式的自己的消息一样的气泡，确认后原地换成正式消息。
 * 等确认时气泡左边一个淡淡的「发送中」（快的话来不及出现）；没送达或被拒时气泡下面一行原因和按钮
 */
function PendingMessageItem({
  item,
  grouped,
  predictedSeq,
  quoteState,
  username,
  base,
  authToken,
  timeOptions,
  onOpenQuote,
  onRetry,
  onRestore,
}: {
  item: PendingMessage;
  grouped: boolean;
  /** 确认后大概会拿到的序号：只用来给「#序号」占同样宽的位置，确认后时间不左移 */
  predictedSeq: number;
  quoteState: QuoteState | undefined;
  username: string;
  base: string;
  authToken: string | undefined;
  timeOptions: TimeOptions;
  onOpenQuote: (messageId: string) => void;
  onRetry: () => void;
  onRestore: () => void;
}) {
  const content = item.payload.content;
  const body = quoteState?.body ?? content;
  return (
    <article
      className={`message human with-bubble own pending ${item.state} ${grouped ? "grouped" : ""}`}
      data-pending-id={item.clientMessageId}
      aria-busy={item.state === "sending"}
      style={avatarHueStyle(username)}
    >
      {grouped ? (
        <GroupedTime at={item.createdAt} options={timeOptions} />
      ) : (
        <span className="avatar human" aria-hidden="true">
          <AvatarGlyph type="human" name={username} />
        </span>
      )}
      <div className="message-content">
        {!grouped && (
          <header>
            <strong className="message-sender">{username}</strong>
            <b>{t("你")}</b>
            <MessageTime at={item.createdAt} options={timeOptions} />
            <span className="message-seq message-seq-placeholder" aria-hidden="true">
              #{predictedSeq}
            </span>
          </header>
        )}
        {content && (
          <div className="message-body">
            {quoteState && (
              <QuoteCard quote={quoteState} onOpen={() => onOpenQuote(quoteState.messageId)} />
            )}
            {body && (
              <Suspense fallback={<p className="message-body-fallback">{body}</p>}>
                <MessageMarkdown content={body} />
              </Suspense>
            )}
          </div>
        )}
        {item.attachments.length > 0 && (
          <MessageAttachments attachments={item.attachments} base={base} token={authToken} />
        )}
        {item.state === "sending" ? (
          <span className="message-pending-tag" role="status">
            {t("发送中")}
          </span>
        ) : (
          <div className="message-pending-status" role="status">
            <span className="message-pending-reason">
              {item.state === "unsent"
                ? t("还没送达")
                : item.error
                  ? t("没发出去：{0}", { 0: item.error })
                  : t("没发出去")}
            </span>
            {/* 两个按钮作一组：窄屏放不下时一起换到下一行，不拆开 */}
            <span className="message-pending-actions">
              <Button size="sm" variant="ghost" onClick={onRetry}>
                {t("重试")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onRestore}>
                {t("放回输入框")}
              </Button>
            </span>
          </div>
        )}
      </div>
    </article>
  );
}

function QuoteCard({ quote, onOpen }: { quote: QuoteState; onOpen: () => void }) {
  const head = (
    <span className="message-quote-head">
      <Icon name={quote.answer ? "help" : "quote"} size={12} />
      {quote.answer && <span className="message-quote-label">{t("回答提问")}</span>}
      <span className="message-quote-seq">#{quote.seq}</span>
      {quote.senderName && <strong>{quote.senderName}</strong>}
    </span>
  );
  if (quote.gone) {
    return (
      <div className={`message-quote gone${quote.answer ? " answer" : ""}`}>
        {head}
        <span className="message-quote-excerpt">
          {quote.answer ? t("原提问已不可见") : t("原消息已不可见")}
        </span>
      </div>
    );
  }
  return (
    <Pressable
      className={`message-quote${quote.answer ? " answer" : ""}`}
      aria-label={
        quote.answer
          ? t("跳到回答的提问 #{0}", { 0: quote.seq })
          : t("跳到引用的原消息 #{0}（{1}）", { 0: quote.seq, 1: quote.senderName })
      }
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      {head}
      {quote.excerpt && <span className="message-quote-excerpt">{quote.excerpt}</span>}
    </Pressable>
  );
}

/**
 * 等你回答的那条提问：序号（调用上记下的，或已载入时按父消息找到的）和第一句摘要。
 * 都不知道时返回空对象，入口照样在，点了由 locateAttention 按旧办法往后找
 */
function waitingQuestion(
  invocation: Invocation,
  messages: readonly ChatMessage[],
): { seq?: number; preview?: string } {
  const target = attentionTarget(invocation, messages, "question");
  const asked = questionOf(invocation, messages);
  const seq = target.messageId === invocation.messageId ? undefined : target.messageSeq;
  const preview = asked
    ? plainPreview(asked.content)
        .replace(/^(?:@\S+\s+)*❓\s*/u, "")
        .slice(0, 120)
    : invocation.detailText?.key === "invocation.waitingAnswer"
      ? String(invocation.detailText.params?.question ?? "").slice(0, 120)
      : undefined;
  return { ...(seq ? { seq } : {}), ...(preview ? { preview } : {}) };
}

/** 只取正在看的这次调用。重试、同名 Agent 和合批的另一条消息都不能串进来。 */
function invocationContext(
  invocation: Invocation,
  messages: readonly ChatMessage[],
  pendingApprovals: ReadonlySet<string>,
  traceAllowed: boolean,
  locateQuestion: () => void,
): InvocationContext {
  const visible = (id?: string) =>
    id
      ? messages.find((m) => m.roomId === invocation.roomId && m.id === id && !m.deletedAt)
      : undefined;
  const trigger = visible(invocation.messageId);
  const reply = visible(invocation.replyMessageId);
  const related = messages.filter(
    (m) =>
      m.roomId === invocation.roomId &&
      m.senderId === invocation.agentId &&
      m.parentMessageId === invocation.messageId &&
      m.createdAt >= (invocation.startedAt ?? invocation.createdAt),
  );
  const updates = related.filter((m) => m.kind === "progress");
  const progress = updates.filter((m) => !m.deletedAt).at(-1);
  // 执行中的选择题、填空题和权限申请共用 approval 通道。心跳会更新 progress，问题本身以未处理的消息为准。
  const request =
    invocation.status === "running"
      ? related
          .filter((m) => m.approval && !m.deletedAt && !m.withdrawn && pendingApprovals.has(m.id))
          .at(-1)
      : undefined;
  const summary = request?.text?.params?.summary;
  const question =
    invocation.status === "waiting_human" ? waitingQuestion(invocation, messages) : undefined;
  const body = trigger ? stripLeadingQuote(messageBodyContent(trigger)) : "";
  const special =
    trigger?.kind === "receipt" || trigger?.kind === "schedule" ? taskTitle(body) : undefined;
  const title = special?.title || plainPreview(body).replace(/^(?:@\S+\s+)+/u, "");
  return {
    from: taskFrom(invocation, special?.kind),
    title,
    seq: trigger?.seq,
    attachments: trigger?.attachments?.length,
    reply: reply ? plainPreview(messageBodyContent(reply)) : undefined,
    // progress 也可能是工具命令，或已撤回进度消息的首行缓存。
    allowRawProgress: traceAllowed && !updates.at(-1)?.deletedAt,
    progress: progress
      ? { text: plainPreview(progress.content), at: progress.createdAt }
      : undefined,
    question: question?.preview,
    locateQuestion: question?.seq ? locateQuestion : undefined,
    pending: request
      ? {
          id: request.id,
          kind: request.approval?.ask ? "question" : "approval",
          text:
            typeof summary === "string" && summary.trim()
              ? summary.trim()
              : plainPreview(messageBodyContent(request)),
          at: request.createdAt,
        }
      : undefined,
  };
}

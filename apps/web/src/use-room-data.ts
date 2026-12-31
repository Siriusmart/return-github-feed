import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type {
  ChatMessage,
  Invocation,
  Participant,
  TraceStep,
  WhiteboardEntry,
  Todo,
} from "@superhive/protocol";
import { serverError } from "./server-text";
import { upsertWhiteboardEntry } from "./whiteboard";
import { t } from "./i18n";
import type { LoadingPhase } from "./loading-status";
import { RoomCache, type RoomScrollPosition } from "./room-cache";
import {
  addHistoryPages,
  addSnapshot,
  isLoadedAt,
  NO_GAPS,
  trimHistory,
  withMessages,
  type HistoryCheck,
  type HistoryPage,
  type LoadedHistory,
  type UsedRange,
} from "./history-gap";
import { MessageChanges } from "./message-changes";
import { mergeMessages } from "./timeline";

/** 一共载入多少条。再多就只留用得着的，再看时重新取 */
const LOADED_LIMIT = 3000;

type CachedRoom = LoadedHistory & {
  participants: Participant[];
  invocations: ReadonlyMap<string, Invocation>;
  whiteboard: ReadonlyMap<string, WhiteboardEntry>;
  todos: ReadonlyMap<string, Todo>;
  pendingApprovals: ReadonlySet<string>;
  traces: ReadonlyMap<string, TraceStep[]>;
  endedTraces: Set<string>;
  latestSeq: number;
  /** 离开时断线漏掉的还没补完：补到了哪条 */
  behind: number | undefined;
  firstSeq: number | undefined;
  prunedThrough: number | undefined;
  scroll?: RoomScrollPosition;
};

/** 缓存的键：来源 + 房间。本机和别人那边可能都有 general，各记各的 */
function cacheKey(sourceId: string, roomId: string) {
  return `${sourceId}\n${roomId}`;
}

/** 对话界面告诉数据层：哪些旧消息还在用，以及怎么停在正在看的地方 */
export type RoomView = {
  /** 屏幕上的、选中要分享的、打开着详情的、草稿要回答的、别的会话里看到一半的，要紧的在前 */
  inUse: () => UsedRange[];
  /** 后面要多出一处断档：不在最新那头的话，先停在正在看的这一段 */
  holdPlace: () => void;
};

type RoomMessages = LoadedHistory & {
  /** 这次重连后要向服务器取的几段（见 useHistoryCheck）。断线了、换回有缓存的房间，快照还没到时是 undefined */
  checks?: readonly HistoryCheck[] | undefined;
  /** 进这个房间时已经有到哪条：到它为止的不管什么时候、怎么取回来，都不算「N 条新消息」 */
  historyThrough: number;
  clearedAttachments?: ReadonlySet<number>;
};

/** 上翻、跳转和断线补拉都可能在清理之前取到旧页。正文照常合并，附件按实时事件移除。 */
function applyAttachmentRemovals(messages: ChatMessage[], cleared?: ReadonlySet<number>) {
  if (!cleared?.size) return messages;
  return messages.map((message) => {
    if (!message.attachments?.length || !cleared.has(message.seq)) return message;
    const next = { ...message, attachmentsCleared: true as const };
    delete next.attachments;
    return next;
  });
}

function filterRemovedSessions(messages: ChatMessage[], removed: ReadonlySet<string>) {
  if (!removed.size) return messages;
  const kept = messages.filter((message) => !message.sessionId || !removed.has(message.sessionId));
  return kept.length === messages.length ? messages : kept;
}

/**
 * 当前房间的数据：成员、消息、调用、白板、定时、权限申请和调用过程，以及连接用到的游标。
 * 换房间时由 App 清空，WebSocket 事件往里合并（见 useRoomConnection）。
 *
 * 最近看过的几个房间按「来源 + 房间」缓存（sourceId 见 room-workspace.tsx 的 RoomSource.id）：
 * 本机和别人的房间来回切时谁也不清谁，切回来马上显示。同一个来源换了地址或令牌（换了身份，能看到的不一样）
 * 才丢掉它名下的缓存
 */
export function useRoomData({
  base,
  authToken,
  currentRoomId,
  sourceId = "local",
}: {
  base: string;
  authToken: string | undefined;
  currentRoomId: string;
  /** 房间来源：本机是 "local"，别人的是 "remote:编号" */
  sourceId?: string;
}) {
  const [participants, setParticipants] = useState<Participant[]>([]);
  // 子话题 ID 不复用。删除前发起的补拉、跳转或切房缓存都不能把旧消息写回来。
  const removedSessions = useRef(new Set<string>());
  // 清理事件和消息写入共用一个更新队列。换房、换身份或清空时旧请求已作废，序号也一起丢掉。
  const [{ messages, gaps, unchecked, checks, historyThrough }, setHistory] =
    useState<RoomMessages>({
      messages: [],
      gaps: NO_GAPS,
      unchecked: [],
      checks: [],
      historyThrough: 0,
    });
  const [changes] = useState(() => new MessageChanges());
  const viewRef = useRef<RoomView | undefined>(undefined);
  const resetMessages = useCallback(
    (rows: ChatMessage[], cached?: LoadedHistory & Pick<CachedRoom, "latestSeq" | "behind">) => {
      changes.reset();
      setHistory({
        messages: filterRemovedSessions(rows, removedSessions.current),
        gaps: cached?.gaps ?? NO_GAPS,
        unchecked: cached?.unchecked ?? [],
        checks: cached ? undefined : [],
        historyThrough: cached?.behind ?? cached?.latestSeq ?? 0,
      });
    },
    [changes],
  );
  const setMessages = useCallback((change: SetStateAction<ChatMessage[]>) => {
    setHistory((current) => {
      const next = filterRemovedSessions(
        typeof change === "function" ? change(current.messages) : change,
        removedSessions.current,
      );
      if (next === current.messages) return current;
      return { ...current, messages: applyAttachmentRemovals(next, current.clearedAttachments) };
    });
  }, []);
  /**
   * 跳转、翻页和重连后取回的几页：消息和断档位置一起更新（见 history-gap.ts）。since 是发请求的时刻，
   * 等的时候撤回、更新、清理过的按最新的放。房间已经换了或清空了就不放，返回 false
   */
  const addHistory = useCallback(
    (pages: readonly HistoryPage[], since: number) => {
      if (changes.expired(since)) return false;
      const live = changes.recordedSince(since);
      const current = pages.map((page) => ({
        ...page,
        messages: changes.apply(page.messages, since),
      }));
      const inUse = viewRef.current && [
        ...viewRef.current.inUse(),
        ...current.flatMap(({ messages: rows }) =>
          rows.map(({ seq, sessionId }) => ({ sessionId, from: seq, to: seq })),
        ),
      ];
      setHistory((history) => {
        let next = addHistoryPages(history, current, live);
        if (inUse && next.messages.length > LOADED_LIMIT) next = trimHistory(next, inUse);
        const kept = filterRemovedSessions(next.messages, removedSessions.current);
        return {
          ...history,
          ...next,
          messages: applyAttachmentRemovals(kept, history.clearedAttachments),
        };
      });
      return true;
    },
    [changes],
  );
  /** 断线了：从这时起撤回、清理都收不到，已载入的要等连上、收到快照后再核对 */
  const markDisconnected = useCallback(
    () =>
      setHistory((current) =>
        current.checks === undefined ? current : { ...current, checks: undefined },
      ),
    [],
  );
  /**
   * 收到房间快照：断线前载入的还要逐段核对，用不着的旧消息去掉（见 addSnapshot）。
   * through 是断线前收到了哪条，头一次进房间时不给；behind 见 behindRef
   */
  const applySnapshot = useCallback(
    (
      snapshot: {
        messages: ChatMessage[];
        latestSeq: number;
        firstSeq?: number | undefined;
        prunedThrough?: number | undefined;
      },
      through: number | undefined,
      behind?: number,
    ) => {
      changes.synced();
      const inUse = viewRef.current?.inUse();
      setHistory((history) => {
        const { history: next, checks } = addSnapshot(history, snapshot, through, inUse, behind);
        const kept = filterRemovedSessions(next.messages, removedSessions.current);
        return {
          ...history,
          ...next,
          checks,
          historyThrough: through === undefined ? snapshot.latestSeq : history.historyThrough,
          messages: applyAttachmentRemovals(kept, history.clearedAttachments),
        };
      });
    },
    [changes],
  );
  /** 按保留设置或房主手动删了一批旧消息。删掉的地方留的那行提示只在那一段已经载入时放进来，其余翻到那里时自然拿到 */
  const removePruned = useCallback(
    (seqs: number[], notice?: ChatMessage) => {
      changes.prune(seqs, notice);
      const removed = new Set(seqs);
      setHistory((current) => {
        const kept = current.messages.filter((message) => !removed.has(message.seq));
        const placed = notice && isLoadedAt(current, notice);
        return {
          ...current,
          ...withMessages(current, placed ? mergeMessages(kept, [notice]) : kept),
        };
      });
    },
    [changes],
  );
  const clearAttachments = useCallback((seqs: number[]) => {
    setHistory((current) => {
      const clearedAttachments = new Set(current.clearedAttachments);
      for (const seq of seqs) clearedAttachments.add(seq);
      return {
        ...current,
        clearedAttachments,
        messages: applyAttachmentRemovals(current.messages, clearedAttachments),
      };
    });
  }, []);
  // 收到房间快照之前为 false：区分"还在加载"和"房间真的是空的"，避免欢迎页闪现
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  /** 房间现存最早一条的 seq（快照和往前翻页的响应里带）：已载入的最早一条比它新，往上就还能翻 */
  const [firstSeq, setFirstSeq] = useState<number>();
  /** 按保留设置删旧消息删到了哪条（快照里带、删除时更新）：跳到不在了的消息时据此说明是按保留设置删的 */
  const [prunedThrough, setPrunedThrough] = useState<number>();
  const hasLoadedRoomRef = useRef(false);
  if (messagesLoaded) hasLoadedRoomRef.current = true;
  const [loadingPhase, setLoadingPhase] = useState<LoadingPhase>("joining");
  // 同一次重试可能紧接着收到新步骤。放在同一个更新队列中，按服务端事件顺序切换轮次和合并步骤。
  const [{ invocations, traces }, setRuns] = useState<Pick<CachedRoom, "invocations" | "traces">>({
    invocations: new Map(),
    traces: new Map(),
  });
  const setInvocations = useCallback((change: SetStateAction<CachedRoom["invocations"]>) => {
    setRuns((current) => {
      let next = typeof change === "function" ? change(current.invocations) : change;
      if (removedSessions.current.size)
        next = new Map(
          [...next].filter(
            ([, item]) => !item.sessionId || !removedSessions.current.has(item.sessionId),
          ),
        );
      if (next === current.invocations) return current;
      // 重试沿用 ID。Agent 给步骤打的时间和服务端的开工时间不在同一台机器上，不能据此分轮。
      let kept: Map<string, TraceStep[]> | undefined;
      for (const id of current.traces.keys()) {
        const invocation = next.get(id);
        if (invocation && invocation.attempts === current.invocations.get(id)?.attempts) continue;
        kept ??= new Map(current.traces);
        kept.delete(id);
      }
      return { invocations: next, traces: kept ?? current.traces };
    });
  }, []);
  const [whiteboard, setWhiteboard] = useState<ReadonlyMap<string, WhiteboardEntry>>(new Map());
  const [todos, setTodos] = useState<ReadonlyMap<string, Todo>>(new Map());
  const whiteboardEpochRef = useRef(0);
  const whiteboardChangesRef = useRef(new Map<string, number>());
  /** 还在等人批的权限申请（提问消息 ID） */
  const [pendingApprovals, setPendingApprovals] = useState<ReadonlySet<string>>(new Set());
  /**
   * 调用的实时过程（房主和获准看过程的访客的页面会收到）。结束后在这个页面里留着，
   * 刷新或切换房间就没了；服务端不保存。
   */
  const setTraces = useCallback(
    (update: (current: CachedRoom["traces"]) => CachedRoom["traces"]) => {
      setRuns((current) => ({ ...current, traces: update(current.traces) }));
    },
    [],
  );
  /** 收到过结束标记的调用：同一个调用重试时重新开始记，不和上一次的步骤混在一起 */
  const endedTracesRef = useRef(new Set<string>());
  const socketRef = useRef<WebSocket | undefined>(undefined);
  const retryRef = useRef(0);
  const latestSeqRef = useRef(0);
  /** 断线漏掉的还没补完时，补到了哪条（它之前的都有了）：再断一次线也从这里接着补。没有漏的是 undefined */
  const behindRef = useRef<number | undefined>(undefined);
  const participantStatusRef = useRef(new Map<string, Participant["status"]>());
  const activeRoomIdRef = useRef(currentRoomId);
  /** 正显示的房间属于哪个来源：和 activeRoomIdRef 一起决定存取缓存的键 */
  const activeSourceIdRef = useRef(sourceId);
  const roomEpochRef = useRef(0);
  const cacheRef = useRef(new RoomCache<CachedRoom>());
  const dropSessions = useCallback(
    (ids: ReadonlySet<string>) => {
      for (const id of ids) removedSessions.current.add(id);
      // 让当前列表也走一遍上面的过滤。切回缓存房间时同样过滤，保留其余消息和滚动位置。
      setMessages((current) => current);
      setInvocations((current) => current);
    },
    [setMessages, setInvocations],
  );
  const cacheIdentityRef = useRef({ sourceId, base, authToken });
  /** 每个来源的缓存是用哪个地址和令牌拿到的 */
  const sourceIdentitiesRef = useRef(new Map([[sourceId, { base, authToken }]]));
  useEffect(() => {
    const previous = cacheIdentityRef.current;
    if (
      previous.sourceId === sourceId &&
      previous.base === base &&
      previous.authToken === authToken
    )
      return;
    cacheIdentityRef.current = { sourceId, base, authToken };
    const known = sourceIdentitiesRef.current.get(sourceId);
    const changed = known !== undefined && (known.base !== base || known.authToken !== authToken);
    sourceIdentitiesRef.current.set(sourceId, { base, authToken });
    // 同一个来源换了身份：它名下的缓存不能再用（别的来源的留着）
    if (changed) cacheRef.current.deleteWhere((key) => key.startsWith(cacheKey(sourceId, "")));
    if (previous.sourceId !== sourceId && !(changed && activeSourceIdRef.current === sourceId)) {
      // 换到另一个来源：当前房间记进原来那个来源名下，换上这个来源里这个房间的缓存。
      // 调用方先 activateRoom(房间, 滚动位置, 来源) 换过去了的，这里什么都不用做
      if (activeSourceIdRef.current !== sourceId || activeRoomIdRef.current !== currentRoomId)
        activateRoomRef.current(currentRoomId, undefined, sourceId);
      return;
    }
    // 同一个来源换了地址或令牌：正显示的也作废，等新身份的快照
    activeSourceIdRef.current = sourceId;
    roomEpochRef.current += 1;
    whiteboardEpochRef.current += 1;
    whiteboardChangesRef.current.clear();
    socketRef.current = undefined;
    latestSeqRef.current = 0;
    behindRef.current = undefined;
    hasLoadedRoomRef.current = false;
    setMessagesLoaded(false);
    resetMessages([]);
    setFirstSeq(undefined);
    setParticipants([]);
    setRuns({ invocations: new Map(), traces: new Map() });
    setWhiteboard(new Map());
    setTodos(new Map());
    setPendingApprovals(new Set());
    endedTracesRef.current.clear();
    participantStatusRef.current.clear();
    // 只看来源和身份；currentRoomId 不放进来：换房间由 activateRoom 管
  }, [sourceId, base, authToken]);
  const currentDataRef = useRef<CachedRoom | undefined>(undefined);
  currentDataRef.current = messagesLoaded
    ? {
        participants,
        messages,
        gaps,
        unchecked,
        invocations,
        whiteboard,
        todos,
        pendingApprovals,
        traces,
        endedTraces: endedTracesRef.current,
        latestSeq: latestSeqRef.current,
        behind: behindRef.current,
        firstSeq,
        prunedThrough,
      }
    : undefined;

  /**
   * 换到另一个房间：当前房间连同滚动位置记进缓存，换上要去的房间的缓存（没有就清空等快照）。
   * nextSourceId：要去的房间属于另一个来源时给（例如从本机房间切到别人的房间），不给就是同一个来源
   */
  const activateRoom = useCallback(
    (roomId: string, scroll: RoomScrollPosition | undefined, nextSourceId?: string) => {
      if (currentDataRef.current) {
        cacheRef.current.set(cacheKey(activeSourceIdRef.current, activeRoomIdRef.current), {
          ...currentDataRef.current,
          ...(scroll ? { scroll } : {}),
        });
      }
      const targetSourceId = nextSourceId ?? activeSourceIdRef.current;
      const cached = cacheRef.current.get(cacheKey(targetSourceId, roomId));
      activeSourceIdRef.current = targetSourceId;
      activeRoomIdRef.current = roomId;
      roomEpochRef.current += 1;
      socketRef.current = undefined;
      setParticipants(cached?.participants ?? []);
      resetMessages(cached?.messages ?? [], cached);
      setFirstSeq(cached?.firstSeq);
      setPrunedThrough(cached?.prunedThrough);
      setMessagesLoaded(Boolean(cached));
      setLoadingPhase("messages");
      setRuns({
        invocations: cached?.invocations ?? new Map(),
        traces: cached?.traces ?? new Map(),
      });
      if (cached && removedSessions.current.size) setInvocations((current) => current);
      setWhiteboard(cached?.whiteboard ?? new Map());
      setTodos(cached?.todos ?? new Map());
      whiteboardEpochRef.current += 1;
      whiteboardChangesRef.current.clear();
      setPendingApprovals(cached?.pendingApprovals ?? new Set());
      endedTracesRef.current = cached?.endedTraces ?? new Set();
      latestSeqRef.current = cached?.latestSeq ?? 0;
      behindRef.current = cached?.behind;
      participantStatusRef.current = new Map(
        (cached?.participants ?? []).map((participant) => [participant.id, participant.status]),
      );
      return cached?.scroll;
    },
    [],
  );
  const activateRoomRef = useRef(activateRoom);
  activateRoomRef.current = activateRoom;

  const loadWhiteboardHistory = useCallback(async () => {
    const epoch = whiteboardEpochRef.current;
    const changes = new Map(whiteboardChangesRef.current);
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(currentRoomId)}/whiteboard?view=all`,
      {
        headers: { Authorization: `Bearer ${authToken}` },
      },
    );
    if (!response.ok) throw new Error(t("无法加载白板历史。"));
    const payload = (await response.json()) as { entries: WhiteboardEntry[] };
    setWhiteboard((current) => {
      if (whiteboardEpochRef.current !== epoch) return current;
      const next = new Map<string, WhiteboardEntry>();
      for (const [entryId, entry] of current) {
        if (changes.get(entryId) !== whiteboardChangesRef.current.get(entryId))
          next.set(entryId, entry);
      }
      for (const entry of payload.entries) {
        if (
          entry.roomId === currentRoomId &&
          changes.get(entry.id) === whiteboardChangesRef.current.get(entry.id)
        )
          next.set(entry.id, entry);
      }
      return next;
    });
  }, [base, authToken, currentRoomId]);

  async function changeWhiteboardArchive(entries: WhiteboardEntry[], archive: boolean) {
    const epoch = whiteboardEpochRef.current;
    const changes = new Map(whiteboardChangesRef.current);
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(currentRoomId)}/whiteboard/${archive ? "archive" : "restore"}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ entries: entries.map(({ id, updatedAt }) => ({ id, updatedAt })) }),
      },
    );
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => ({}));
      throw new Error(serverError(failure) ?? t("白板操作失败，请刷新后重试。"));
    }
    const payload = (await response.json()) as { entries: WhiteboardEntry[] };
    if (whiteboardEpochRef.current !== epoch) return;
    const changedDuringRequest = new Set<string>();
    for (const entry of payload.entries) {
      if (changes.get(entry.id) !== whiteboardChangesRef.current.get(entry.id))
        changedDuringRequest.add(entry.id);
      whiteboardChangesRef.current.set(
        entry.id,
        (whiteboardChangesRef.current.get(entry.id) ?? 0) + 1,
      );
    }
    setWhiteboard((current) => {
      if (whiteboardEpochRef.current !== epoch) return current;
      return payload.entries.reduce(
        (next, entry) =>
          changedDuringRequest.has(entry.id) && !next.has(entry.id)
            ? next
            : upsertWhiteboardEntry(next, entry),
        current,
      );
    });
  }

  return {
    todos,
    setTodos,
    participants,
    setParticipants,
    messages,
    gaps,
    unchecked,
    checks,
    historyThrough,
    changes,
    viewRef,
    setMessages,
    addHistory,
    markDisconnected,
    applySnapshot,
    dropSessions,
    sessionRemoved: (id: string) => removedSessions.current.has(id),
    resetMessages,
    clearAttachments,
    removePruned,
    firstSeq,
    setFirstSeq,
    prunedThrough,
    setPrunedThrough,
    messagesLoaded,
    hasLoadedRoomRef,
    setMessagesLoaded,
    loadingPhase,
    setLoadingPhase,
    invocations,
    setInvocations,
    whiteboard,
    setWhiteboard,
    whiteboardEpochRef,
    whiteboardChangesRef,
    pendingApprovals,
    setPendingApprovals,
    traces,
    setTraces,
    endedTracesRef,
    socketRef,
    retryRef,
    latestSeqRef,
    behindRef,
    participantStatusRef,
    activeRoomIdRef,
    roomEpochRef,
    activateRoom,
    loadWhiteboardHistory,
    changeWhiteboardArchive,
  };
}

export type RoomData = ReturnType<typeof useRoomData>;

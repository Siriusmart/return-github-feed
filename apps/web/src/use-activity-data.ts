import { sessionReadKey } from "@superhive/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type {
  ChatMessage,
  Invocation,
  MetaResponse,
  SearchMembersResponse,
  SearchResponse,
  UsageSummary,
} from "@superhive/protocol";
import type { LoadSearchMembers, SearchFn } from "./activity-search";
import { localizeServerPayload } from "./server-text";
import { isInFlight, needsAttention } from "./activity";
import { countTasks, taskSection, type TaskCounts } from "./activity-tasks";
import type { useAttention } from "./attention-alerts";
import { t } from "./i18n";
import type { ReadStateApi } from "./read-state";
import type { GlobalEvents } from "./use-room-connection";
import { useSchedules } from "./use-schedules";
import { useWhiteboardOverview } from "./use-whiteboard-overview";
import { setModelCatalogLoader } from "./model-catalog";

function olderThan(incoming: Invocation, existing: Invocation | undefined) {
  if (!existing) return false;
  return incoming.attempts !== existing.attempts
    ? incoming.attempts < existing.attempts
    : incoming.updatedAt < existing.updatedAt;
}

function applyTask(tasks: Map<string, Invocation>, invocation: Invocation) {
  if (isInFlight(invocation) || needsAttention(invocation)) tasks.set(invocation.id, invocation);
  else tasks.delete(invocation.id);
}

type TaskRefresh = {
  changes: Map<string, Invocation>;
  removedRooms: Set<string>;
  removedSessions: Set<string>;
};

/** 跨房间的数据：提及我的消息、各房间的 Agent 任务、搜索与用量；随全局事件更新 */
export function useActivityData({
  base,
  meta,
  authToken,
  username,
  currentRoomId,
  readState,
  attentionRef,
  globalEventsRef,
}: {
  base: string;
  meta: MetaResponse | undefined;
  authToken: string | undefined;
  username: string;
  currentRoomId: string;
  readState: ReadStateApi;
  attentionRef: RefObject<ReturnType<typeof useAttention> | undefined>;
  globalEventsRef: RefObject<GlobalEvents>;
}) {
  const [mentionMessages, setMentionMessages] = useState<ChatMessage[]>([]);
  const [activeInvocations, setActiveInvocations] = useState<ReadonlyMap<string, Invocation>>(
    new Map(),
  );
  const [invocationMessages, setInvocationMessages] = useState<ReadonlyMap<string, ChatMessage>>(
    new Map(),
  );
  const [onlineInvocationIds, setOnlineInvocationIds] = useState<ReadonlySet<string>>(new Set());
  const { readSeqs, advance: advanceReadSeqs, apply: applyReadState } = readState;
  const schedules = useSchedules({
    base,
    meta,
    authToken,
    username,
    seenAt: readState.schedulesSeenAt,
    markSeen: readState.markSchedulesSeen,
  });
  const { onInvocation: onScheduleInvocation, onSchedule, refresh: refreshSchedules } = schedules;
  const whiteboardOverview = useWhiteboardOverview({ base, meta, authToken });
  const {
    onChange: onWhiteboard,
    onRoomDeleted: dropRoomWhiteboard,
    refreshIfStale: refreshWhiteboardIfStale,
  } = whiteboardOverview;

  const authorizedJson = useCallback(
    async <T>(path: string): Promise<T> => {
      if (!meta || !authToken) throw new Error(t("尚未连接 Hive Server。"));
      const response = await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
      return localizeServerPayload((await response.json()) as T);
    },
    [authToken, base, meta],
  );

  // models.dev 资料库（参考价、上下文窗口）按同一份凭证向 Server 查
  useEffect(() => {
    if (!meta || !authToken) return;
    setModelCatalogLoader((models) =>
      authorizedJson(
        `/api/model-catalog?${models.map((model) => `model=${encodeURIComponent(model)}`).join("&")}`,
      ),
    );
    return () => setModelCatalogLoader(undefined);
  }, [authToken, authorizedJson, meta]);

  const loadUsage = useCallback(
    (roomId: string, days: number, alertTokens: number) =>
      authorizedJson<UsageSummary>(
        `/api/rooms/${encodeURIComponent(roomId)}/usage?days=${days}&alert=${Math.round(alertTokens)}`,
      ),
    [authorizedJson],
  );

  const mentionRequest = useRef(0);
  const lastAppliedMention = useRef(0);
  const refreshMentions = useCallback(async () => {
    if (!username) return;
    const request = ++mentionRequest.current;
    const payload = await authorizedJson<{ messages: ChatMessage[] }>(
      `/api/mentions?username=${encodeURIComponent(username)}`,
    );
    if (request <= lastAppliedMention.current) return;
    lastAppliedMention.current = request;
    setMentionMessages(payload.messages);
  }, [authorizedJson, username]);

  // 按发起顺序保留在途查询。后发查询可能很慢或失败，只有成功应用的快照才能淘汰旧查询。
  const pendingRefreshes = useRef(new Set<TaskRefresh>());
  useEffect(() => {
    const pending = pendingRefreshes.current;
    return () => {
      lastAppliedMention.current = mentionRequest.current;
      pending.clear();
    };
  }, [authToken, base, username]);

  // 目录已确认删除，立即按会话 ID 清理。补查即使失败，也不能让之前的快照还原正文。
  const dropSessionActivity = useCallback((ids: ReadonlySet<string>) => {
    lastAppliedMention.current = mentionRequest.current;
    for (const request of pendingRefreshes.current)
      for (const id of ids) request.removedSessions.add(id);
    const keep = (item: ChatMessage | Invocation) => !item.sessionId || !ids.has(item.sessionId);
    setMentionMessages((current) => current.filter(keep));
    setInvocationMessages((current) => new Map([...current].filter(([, item]) => keep(item))));
    setActiveInvocations((current) => new Map([...current].filter(([, item]) => keep(item))));
  }, []);

  const refreshTasks = useCallback(async () => {
    const pending = pendingRefreshes.current;
    const request: TaskRefresh = {
      changes: new Map(),
      removedRooms: new Set(),
      removedSessions: new Set(),
    };
    pending.add(request);
    try {
      const payload = await authorizedJson<{
        invocations: Invocation[];
        messages: ChatMessage[];
        onlineInvocationIds?: string[];
      }>("/api/invocations");
      if (!pending.has(request)) return;
      const tasks = new Map(payload.invocations.map((item) => [item.id, item]));
      for (const item of request.changes.values()) {
        if (!olderThan(item, tasks.get(item.id))) applyTask(tasks, item);
      }
      const messages = new Map(payload.messages.map((message) => [message.id, message]));
      if (request.removedRooms.size || request.removedSessions.size) {
        const removed = (item: ChatMessage | Invocation) =>
          request.removedRooms.has(item.roomId) ||
          (item.sessionId && request.removedSessions.has(item.sessionId));
        for (const [id, task] of tasks) if (removed(task)) tasks.delete(id);
        for (const [id, message] of messages) if (removed(message)) messages.delete(id);
      }
      for (const earlier of pending) {
        if (earlier === request) break;
        pending.delete(earlier);
      }
      attentionRef.current?.seed(tasks.values());
      setActiveInvocations(tasks);
      setOnlineInvocationIds(new Set(payload.onlineInvocationIds?.filter((id) => tasks.has(id))));
      setInvocationMessages(messages);
    } finally {
      pending.delete(request);
    }
  }, [authorizedJson]);

  const searchMessages = useCallback<SearchFn>(
    ({ query, roomId, sender, beforeSeq }) => {
      const params = new URLSearchParams({ limit: "50" });
      if (query) params.set("q", query);
      if (roomId) params.set("roomId", roomId);
      if (sender) params.set("sender", sender);
      if (beforeSeq) params.set("beforeSeq", String(beforeSeq));
      return authorizedJson<SearchResponse>(`/api/search?${params}`);
    },
    [authorizedJson],
  );

  const loadSearchMembers = useCallback<LoadSearchMembers>(
    async (roomId) =>
      (
        await authorizedJson<SearchMembersResponse>(
          `/api/search/members${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`,
        )
      ).members,
    [authorizedJson],
  );

  /** 合并一条调用的最新状态：结束了、不用再管的拿掉；比手上的旧的推送不覆盖新的 */
  const mergeInvocation = useCallback((invocation: Invocation) => {
    // 每份快照只补自己发出之后的推送，包括已经结束或忽略的任务。
    for (const { changes } of pendingRefreshes.current) {
      if (!olderThan(invocation, changes.get(invocation.id)))
        changes.set(invocation.id, invocation);
    }
    setActiveInvocations((current) => {
      const existing = current.get(invocation.id);
      if (olderThan(invocation, existing)) return current;
      const next = new Map(current);
      applyTask(next, invocation);
      return next;
    });
  }, []);

  // 跨房间数据随全局事件更新：调用状态直接合并，新的提及合并拉取（同一秒内多次活动只查一次）
  useEffect(() => {
    let mentionTimer: number | undefined;
    let taskTimer: number | undefined;
    const debounced = (timer: number | undefined, run: () => Promise<void>, delay: number) => {
      window.clearTimeout(timer);
      return window.setTimeout(() => void run().catch(() => undefined), delay);
    };
    globalEventsRef.current = {
      onInvocation: (invocation) => {
        mergeInvocation(invocation);
        taskTimer = debounced(taskTimer, refreshTasks, 1_000);
        onScheduleInvocation(invocation);
      },
      onSchedule,
      onWhiteboard,
      // 已读位置只管未读数，不收任务提醒：位置是房间开着时直接推到最新一条，不说明哪条结果真看过；
      // 推来的也包括这台设备自己刚写上去的。看过的任务提醒按条走 seenInvocations（见 read-state.ts）
      onReadState: applyReadState,
      onRoomActivity: () => {
        mentionTimer = debounced(mentionTimer, refreshMentions, 800);
      },
      onRoomDeleted: (roomId) => {
        lastAppliedMention.current = mentionRequest.current;
        for (const request of pendingRefreshes.current) request.removedRooms.add(roomId);
        setActiveInvocations((current) => {
          const next = new Map(
            [...current].filter(([, invocation]) => invocation.roomId !== roomId),
          );
          return next.size === current.size ? current : next;
        });
        setMentionMessages((current) => current.filter((message) => message.roomId !== roomId));
        dropRoomWhiteboard(roomId);
        attentionRef.current?.markRoomsSeen([roomId]);
        void refreshTasks().catch(() => undefined);
        void refreshSchedules().catch(() => undefined);
      },
      onSnapshot: () => {
        void refreshMentions().catch(() => undefined);
        void refreshTasks().catch(() => undefined);
        void refreshSchedules().catch(() => undefined);
        refreshWhiteboardIfStale();
      },
    };
    return () => {
      window.clearTimeout(mentionTimer);
      window.clearTimeout(taskTimer);
    };
  }, [
    applyReadState,
    dropRoomWhiteboard,
    mergeInvocation,
    onSchedule,
    onScheduleInvocation,
    refreshMentions,
    refreshSchedules,
    refreshTasks,
    refreshWhiteboardIfStale,
    onWhiteboard,
  ]);

  const unreadMentionCount = useMemo(
    () =>
      mentionMessages.filter(
        (message) =>
          sessionReadKey(message.roomId, message.sessionId) !== currentRoomId &&
          message.seq > (readSeqs[sessionReadKey(message.roomId, message.sessionId)] ?? 0),
      ).length,
    [currentRoomId, mentionMessages, readSeqs],
  );
  /**
   * 侧栏「Agent 任务」上的数字和房间列表的转圈、计数：和弹窗分段同一个口径（见 taskSection）。
   * 排队的不算「进行中」：还没开始，Agent 离线时会一直排着，算进去看着像卡住了。
   */
  const taskCounts = useMemo(() => countTasks(activeInvocations.values()), [activeInvocations]);
  const roomTaskCounts = useMemo(() => {
    const byRoom = new Map<string, Invocation[]>();
    for (const invocation of activeInvocations.values()) {
      const list = byRoom.get(invocation.roomId);
      if (list) list.push(invocation);
      else byRoom.set(invocation.roomId, [invocation]);
    }
    return new Map<string, TaskCounts>(
      [...byRoom].map(([roomId, list]) => [roomId, countTasks(list)]),
    );
  }, [activeInvocations]);
  /** 每个房间正在运行的任务（与 roomTaskCounts.running 口径一致，按开始先后稳定排序，不受心跳刷新的 updatedAt 影响） */
  const roomRunningInvocations = useMemo(() => {
    const byRoom = new Map<string, Invocation[]>();
    for (const invocation of activeInvocations.values()) {
      if (taskSection(invocation) !== "running") continue;
      const list = byRoom.get(invocation.roomId);
      if (list) list.push(invocation);
      else byRoom.set(invocation.roomId, [invocation]);
    }
    for (const list of byRoom.values()) {
      list.sort(
        (a, b) =>
          (a.startedAt ?? a.createdAt ?? "").localeCompare(b.startedAt ?? b.createdAt ?? "") ||
          a.id.localeCompare(b.id),
      );
    }
    return byRoom;
  }, [activeInvocations]);

  function markMentionsRead() {
    const rooms: Record<string, number> = {};
    for (const message of mentionMessages) {
      const key = sessionReadKey(message.roomId, message.sessionId);
      if (message.seq > (rooms[key] ?? 0)) rooms[key] = message.seq;
    }
    advanceReadSeqs(rooms);
  }

  return {
    mentionMessages,
    activeInvocations,
    setActiveInvocations,
    invocationMessages,
    setInvocationMessages,
    mergeInvocation,
    onlineInvocationIds,
    loadUsage,
    dropSessionActivity,
    refreshMentions,
    refreshTasks,
    searchMessages,
    loadSearchMembers,
    unreadMentionCount,
    taskCounts,
    roomTaskCounts,
    roomRunningInvocations,
    markMentionsRead,
    schedules,
    whiteboardOverview,
  };
}

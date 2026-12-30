import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { sortParticipantsByLastSeen } from "@superhive/protocol";
import type {
  ChatMessage,
  Invocation,
  MessagesResponse,
  MetaResponse,
  ReadState,
  RoomAttachmentSpace,
  Schedule,
  ServerEvent,
} from "@superhive/protocol";
import { pluginChannel } from "./plugin-channel";
import { localizeServerPayload } from "./server-text";
import { emitNearbyEvent, isNearbyEvent } from "./nearby-api";
import { emitRemoteRoomsEvent, isRemoteRoomsEvent } from "./remote-rooms-events";
import { emitMailFlagsChanged } from "./mail-api";
import { upsertInvocation } from "./invocations";
import { upsertWhiteboardEntry } from "./whiteboard";
import { isLiveInvocation, mergeTraceSteps } from "./live-trace";
import type { useAttention } from "./attention-alerts";
import type { useSlowOps } from "./slow-ops";
import type { PendingMessages } from "./pending-messages";
import { resolveWebSocketUrl } from "./server-url";
import { t } from "./i18n";
import type { MessageNotificationMode } from "./app-storage";
import { showBrowserNotification, playNotificationTone } from "./browser-notify";
import { announceOpenRoom } from "./desktop-rooms-report";
import { pageLooking, showMessageNotice } from "./system-notify";
import { agentProviderLabel } from "./agent-setup";
import { mergeMessages } from "./timeline";
import { gapKey, insideGap, recentMessages } from "./history-gap";
import { EARLIER_PAGE_SIZE } from "./use-earlier-messages";
import { countsAsNewMessage } from "./read-state";
import type { RoomData } from "./use-room-data";
import type { WhiteboardChange } from "./use-whiteboard-overview";

/** 跨房间的全局事件交给 App 处理：Agent 任务、提及 */
export type GlobalEvents = {
  onInvocation: (invocation: Invocation) => void;
  /** 定时任务跨房间推送：左侧「定时任务」面板合并 */
  onSchedule: (schedule: Schedule) => void;
  /** 白板变化（当前房间的，和 Server 推来的别的房间的）：「所有房间的进展」合并 */
  onWhiteboard: (change: WhiteboardChange) => void;
  onRoomActivity: () => void;
  /** 房间被彻底删除：跨房间的任务、提及、定时任务里属于它的要拿掉 */
  onRoomDeleted: (roomId: string) => void;
  /** 这个人在别的设备（或这台）上读了：已读位置往前走了 */
  onReadState: (state: ReadState) => void;
  onSnapshot: () => void;
};

/**
 * 这条连接管多少事：
 * - "all"（本机页面那一条）：当前房间的事件，加上房间列表、提及、未读、任务、定时、白板总览、故障、附近的 SuperHive
 *   这些全局事件，消息、上下线的系统通知也由它弹；
 * - "room"（别人的房间另开的那一条）：只把当前房间的事件合并进房间数据。全局事件一律不管
 *   （rooms.changed、mention、room.activity、read-state.changed、schedule.updated……），也不弹通知、
 *   不刷新房间列表、不往 globalEventsRef / attentionRef 里报：这些照旧从本机那一条来
 */
export type RoomConnectionScope = "all" | "room";

/**
 * 当前房间的 WebSocket 连接：加入房间、收快照和增量事件合并进 useRoomData 的状态，
 * 断线后退避重连，重连后补拉断线期间的消息；另外每 15 秒发一次心跳
 */
export function useRoomConnection({
  scope = "all",
  meta,
  username,
  authToken,
  base,
  currentRoomId,
  room,
  refreshRooms,
  switchRoom,
  showRoom = switchRoom,
  showMessage,
  currentSessionId,
  onAttachmentSpace,
  onRoomCleared,
  roomName,
  upsertRoom,
  removeRoom,
  onAccessLost,
  setConnectionState,
  setError,
  setArtifactsEpoch,
  setPendingNewMessages,
  setRecallCandidateId,
  setWorktreeNotices,
  worktreeNoticeVersion,
  setPendingAnswers,
  notificationPreferencesRef,
  slowOpsRef,
  pendingRef,
  setIncidentAttention,
  onPluginsChanged,
  attentionRef,
  globalEventsRef,
  onRemoteError,
  onClosed,
  onRoomGone,
}: {
  /** 默认 "all"；别人的房间另开的连接传 "room"，见 RoomConnectionScope */
  scope?: RoomConnectionScope;
  meta: MetaResponse | undefined;
  username: string;
  authToken: string | undefined;
  base: string;
  currentRoomId: string;
  room: RoomData;
  refreshRooms: () => Promise<void>;
  /** 换当前房间（房间被归档、删掉时自动换）：桌面端主窗口右边放着别人的房间时不动它 */
  switchRoom: (roomId: string) => void;
  /** 人点了通知要去的房间：桌面端主窗口右边放着别人的房间时先切回本机；不给就是 switchRoom */
  showRoom?: (roomId: string) => void;
  showMessage?: (roomId: string, messageId: string, seq: number) => void;
  onRoomCleared?: () => void;
  onAttachmentSpace?: ((space: RoomAttachmentSpace | undefined) => void) | undefined;
  /** 房间名：别的房间里 @ 你的通知上写明是哪个房间；不给、查不到就写房间 ID */
  currentSessionId?: string | undefined;
  roomName?: (roomId: string, sessionId?: string) => string | undefined;
  upsertRoom: (event: Extract<ServerEvent, { type: "rooms.changed" | "room.activity" }>) => void;
  removeRoom: (roomId: string) => void;
  onAccessLost: ((reason: "expired" | "revoked") => void) | undefined;
  setConnectionState: Dispatch<SetStateAction<"connecting" | "online" | "offline">>;
  setError: Dispatch<SetStateAction<string | undefined>>;
  setArtifactsEpoch: Dispatch<SetStateAction<number>>;
  setPendingNewMessages: Dispatch<SetStateAction<number>>;
  setRecallCandidateId: Dispatch<SetStateAction<string | undefined>>;
  setWorktreeNotices: Dispatch<SetStateAction<Map<string, { batchId: string; count: number }>>>;
  worktreeNoticeVersion: RefObject<number>;
  setPendingAnswers: Dispatch<SetStateAction<ReadonlyMap<string, string>>>;
  notificationPreferencesRef: RefObject<{
    messageNotifications: MessageNotificationMode;
    notificationSound: boolean;
    presenceNotifications: boolean;
  }>;
  slowOpsRef: RefObject<ReturnType<typeof useSlowOps> | undefined>;
  /** 先显示、等确认的消息：重连后重发，发送被拒时标在那条上 */
  pendingRef?: RefObject<PendingMessages | undefined>;
  /** 需要房主处理的故障单和规则提议数（只推给这台电脑上的房主页面） */
  setIncidentAttention: (attention: number) => void;
  /** 插件批准状态变了：重新取当前房间能用的插件 */
  onPluginsChanged?: () => void;
  attentionRef: RefObject<ReturnType<typeof useAttention> | undefined>;
  globalEventsRef: RefObject<GlobalEvents>;
  /**
   * 别人的房间（本机 Hive 转接）断开前发来的 {type:"error", code:"REMOTE_…"}：交给调用方显示（连不上、暂停、
   * 身份结束），不当普通错误弹。不给就照普通错误
   */
  onRemoteError?: (code: string, message: string) => void;
  /** 连接关了（不是自己关的）：返回 false 就不再自动重连，比如 4401 身份结束、4409 暂停实时更新 */
  onClosed?: (code: number) => boolean | void;
  /**
   * 别人的房间：当前房间被删、归档、你被移出时不换房间，也不弹「已切换到 # …」，交给调用方就地写
   * 「你已经不在这个房间了」。不给就照本机房间：说一句、换到别的房间
   */
  onRoomGone?: (roomId: string) => void;
}) {
  const {
    setParticipants,
    setMessages,
    resetMessages,
    clearAttachments,
    setFirstSeq,
    setPrunedThrough,
    setMessagesLoaded,
    setLoadingPhase,
    setInvocations,
    setWhiteboard,
    setTodos,
    whiteboardEpochRef,
    whiteboardChangesRef,
    setPendingApprovals,
    setTraces,
    endedTracesRef,
    socketRef,
    retryRef,
    latestSeqRef,
    participantStatusRef,
    activeRoomIdRef,
    roomEpochRef,
  } = room;
  const reconnectTimerRef = useRef<number | undefined>(undefined);
  /** 当前房间成员上次看到的名字：本机 Agent 改名后，已经载入的消息和调用跟着显示新名字 */
  const participantNamesRef = useRef(new Map<string, string>());
  const recalledInvocationsRef = useRef(new Set<string>());
  const connectionRef = useRef<WebSocket | undefined>(undefined);
  const switchSocketRef = useRef<(() => void) | undefined>(undefined);
  const callbacksRef = useRef({
    refreshRooms,
    switchRoom,
    showRoom,
    upsertRoom,
    showMessage,
    currentSessionId,
    onAttachmentSpace,
    onRoomCleared,
    onAccessLost,
    roomName,
  });
  callbacksRef.current = {
    refreshRooms,
    switchRoom,
    showRoom,
    showMessage,
    currentSessionId,
    onAttachmentSpace,
    onRoomCleared,
    upsertRoom,
    onAccessLost,
    roomName,
  };
  const remoteCallbacksRef = useRef({ onRemoteError, onClosed, onRoomGone });
  remoteCallbacksRef.current = { onRemoteError, onClosed, onRoomGone };
  /** 别人的房间里当前房间没了：交给 onRoomGone 就地写，返回 true；本机房间返回 false，照旧换房间 */
  const roomGoneInPlace = (roomId: string) => {
    const gone = remoteCallbacksRef.current.onRoomGone;
    if (!gone) return false;
    gone(roomId);
    return true;
  };
  const messagesLoadedRef = useRef(room.messagesLoaded);
  messagesLoadedRef.current = room.messagesLoaded;
  const messagesRef = useRef(room.messages);
  messagesRef.current = room.messages;
  const gapsRef = useRef(room.gaps);
  gapsRef.current = room.gaps;
  const messageChangesRef = useRef(new Map<string, number>());
  const changesEpochRef = useRef(roomEpochRef.current);
  if (changesEpochRef.current !== roomEpochRef.current) {
    changesEpochRef.current = roomEpochRef.current;
    messageChangesRef.current.clear();
  }

  const catchUp = useCallback(
    async (
      roomId: string,
      afterSeq: number,
      epoch: number,
      cachedMessages: typeof room.messages,
      allSessions: boolean,
    ) => {
      if (!meta || !authToken) return;
      let cursor = afterSeq;
      const changes = new Map(messageChangesRef.current);
      const mergeCaughtUp = (incoming: typeof room.messages, loadedOnly = false) => {
        setMessages((current) => {
          if (activeRoomIdRef.current !== roomId || roomEpochRef.current !== epoch) return current;
          const loaded = loadedOnly && new Set(current.map((message) => message.id));
          return mergeMessages(
            current,
            incoming.filter(
              (message) =>
                changes.get(message.id) === messageChangesRef.current.get(message.id) &&
                (!loaded || loaded.has(message.id)),
            ),
          );
        });
      };
      while (activeRoomIdRef.current === roomId && roomEpochRef.current === epoch) {
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?afterSeq=${cursor}&limit=500${allSessions ? "&sessionId=all" : ""}`,
          { headers: { Authorization: `Bearer ${authToken}` } },
        );
        if (!response.ok) throw new Error(t("增量消息拉取失败 ({0})", { 0: response.status }));
        const payload = localizeServerPayload((await response.json()) as MessagesResponse);
        if (activeRoomIdRef.current !== roomId || roomEpochRef.current !== epoch) return;
        mergeCaughtUp(payload.messages);
        const next = payload.messages.at(-1)?.seq ?? cursor;
        latestSeqRef.current = Math.max(latestSeqRef.current, next);
        if (next <= cursor || next >= payload.latestSeq) break;
        cursor = next;
      }
      // 跳转取回的旧段单独核对，不能从它开始一路补到最新。只更新还在列表里的，不往断档里放新的。
      const gaps = gapsRef.current;
      const earlier = new Map<string, { from: number; to: number }>();
      for (const message of cachedMessages) {
        const key = gapKey(message.sessionId);
        const to = gaps.get(key);
        if (to !== undefined && message.seq <= to && !earlier.has(key))
          earlier.set(key, { from: message.seq, to });
      }
      for (const [key, { from, to }] of earlier) {
        cursor = Math.max(0, from - 1);
        while (
          cursor < to &&
          activeRoomIdRef.current === roomId &&
          roomEpochRef.current === epoch
        ) {
          const response = await fetch(
            `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?afterSeq=${cursor}&limit=${EARLIER_PAGE_SIZE}${allSessions ? "&sessionId=" + key : ""}`,
            { headers: { Authorization: `Bearer ${authToken}` } },
          );
          if (!response.ok) throw new Error(t("增量消息拉取失败 ({0})", { 0: response.status }));
          const payload = localizeServerPayload((await response.json()) as MessagesResponse);
          if (activeRoomIdRef.current !== roomId || roomEpochRef.current !== epoch) return;
          mergeCaughtUp(payload.messages, true);
          const next = payload.messages.at(-1)?.seq ?? cursor;
          if (next <= cursor) break;
          cursor = next;
        }
      }
      const recent = recentMessages(cachedMessages, gaps);
      if (!recent.length) return;
      cursor = Math.max(0, recent[0]!.seq - 1);
      while (
        cursor < afterSeq &&
        activeRoomIdRef.current === roomId &&
        roomEpochRef.current === epoch
      ) {
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?afterSeq=${cursor}&limit=500${allSessions ? "&sessionId=all" : ""}`,
          {
            headers: { Authorization: `Bearer ${authToken}` },
          },
        );
        if (!response.ok) throw new Error(t("增量消息拉取失败 ({0})", { 0: response.status }));
        const payload = localizeServerPayload((await response.json()) as MessagesResponse);
        if (activeRoomIdRef.current !== roomId || roomEpochRef.current !== epoch) return;
        mergeCaughtUp(payload.messages);
        const next = payload.messages.at(-1)?.seq ?? cursor;
        if (next <= cursor) return;
        cursor = next;
      }
    },
    [authToken, base, meta],
  );

  useEffect(() => {
    if (!meta || !username || !authToken) return;
    const handlesGlobal = scope === "all";
    let cancelled = false;
    let reconnectAllowed = true;
    let reconnectPlugins = false;
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
    let supportsSwitch = false;
    let joinedRoomId: string | undefined;
    let pendingRoomId: string | undefined;
    let switchReconnect = false;

    const connect = () => {
      if (cancelled) return;
      setConnectionState("connecting");
      setLoadingPhase("joining");
      const socket = new WebSocket(
        resolveWebSocketUrl({
          serverBase: base,
          development: import.meta.env.DEV,
          advertisedUrl: meta.wsUrl,
        }),
      );
      connectionRef.current = socket;
      socketRef.current = undefined;
      joinedRoomId = undefined;
      supportsSwitch = false;
      pendingRoomId = undefined;
      switchSocketRef.current = () => {
        if (socket.readyState !== WebSocket.OPEN || !joinedRoomId || pendingRoomId) return;
        if (joinedRoomId === activeRoomIdRef.current) {
          socketRef.current = socket;
          return;
        }
        if (!supportsSwitch) {
          switchReconnect = true;
          socket.close();
          return;
        }
        clearTimeout(snapshotTimer);
        snapshotTimer = setTimeout(() => socket.close(), 10_000);
        pendingRoomId = activeRoomIdRef.current;
        socket.send(JSON.stringify({ type: "room.switch", roomId: activeRoomIdRef.current }));
      };
      snapshotTimer = setTimeout(() => socket.close(), 10_000);
      socket.addEventListener("open", () => {
        if (cancelled) return;
        setLoadingPhase("messages");
        pendingRoomId = activeRoomIdRef.current;
        socket.send(
          JSON.stringify({
            type: "participant.join",
            username,
            participantType: "human",
            roomId: activeRoomIdRef.current,
            token: authToken,
          }),
        );
      });
      socket.addEventListener("message", (rawEvent) => {
        if (cancelled || connectionRef.current !== socket) return;
        const currentRoomId = activeRoomIdRef.current;
        const raw = JSON.parse(String(rawEvent.data)) as ServerEvent;
        // 插件数据里的 text、message 等字段是业务内容，不能按服务端文案翻译。
        if (raw.type === "plugin.result" || raw.type === "plugin.records.changed") {
          if (raw.roomId === currentRoomId) pluginChannel(socketRef).receive(raw);
          return;
        }
        const event = localizeServerPayload(raw);
        if (event.type === "room.snapshot") {
          joinedRoomId = event.self.roomId;
          pendingRoomId = undefined;
          supportsSwitch = event.features?.includes("room.switch") ?? false;
          if (event.self.roomId !== currentRoomId) {
            switchSocketRef.current?.();
            return;
          }
          clearTimeout(snapshotTimer);
          callbacksRef.current.onAttachmentSpace?.(event.attachmentSpace);
          socketRef.current = socket;
          pluginChannel(socketRef).attach(event.self.roomId);
          if (reconnectPlugins) {
            onPluginsChanged?.();
            reconnectPlugins = false;
          }
          recalledInvocationsRef.current = new Set(
            (event.invocations ?? []).filter((item) => item.messageRecalled).map((item) => item.id),
          );
          const beforeReconnect = latestSeqRef.current;
          const hadMessages = messagesLoadedRef.current;
          const cachedMessages = messagesRef.current.filter(
            (message) => !event.messages.some((incoming) => incoming.id === message.id),
          );
          participantStatusRef.current = new Map(
            event.participants.map((participant) => [participant.id, participant.status]),
          );
          participantNamesRef.current = new Map(
            event.participants.map((participant) => [participant.id, participant.username]),
          );
          setParticipants(sortParticipantsByLastSeen(event.participants));
          setMessages((current) =>
            mergeMessages(
              withoutRemoved(
                event.firstSeq === undefined
                  ? current
                  : current.filter((message) => message.seq >= event.firstSeq!),
                event.messages,
              ),
              event.messages,
            ),
          );
          setFirstSeq(event.firstSeq);
          setPrunedThrough(event.prunedThrough);
          setMessagesLoaded(true);
          // 快照里的调用与白板是服务端当前全集，直接替换（重连期间的变化也一并对齐）
          setInvocations(
            new Map((event.invocations ?? []).map((invocation) => [invocation.id, invocation])),
          );
          setWhiteboard(new Map((event.whiteboard ?? []).map((entry) => [entry.id, entry])));
          setTodos(new Map((event.todos ?? []).map((todo) => [todo.id, todo])));
          whiteboardEpochRef.current += 1;
          whiteboardChangesRef.current.clear();
          setPendingApprovals(new Set(event.approvals ?? []));
          // 断线期间可能有新附件或撤回
          setArtifactsEpoch((current) => current + 1);
          // 重连后服务端会重新补发执行中调用的过程；已经结束的留着汇总
          {
            const live = new Set(
              (event.invocations ?? [])
                .filter((invocation) => isLiveInvocation(invocation))
                .filter((invocation) => !invocation.messageRecalled)
                .map((invocation) => invocation.id),
            );
            setTraces(
              (current) =>
                new Map(
                  [...current].filter(
                    ([invocationId]) =>
                      !live.has(invocationId) && !recalledInvocationsRef.current.has(invocationId),
                  ),
                ),
            );
          }
          latestSeqRef.current = Math.max(latestSeqRef.current, event.latestSeq);
          retryRef.current = 0;
          setConnectionState("online");
          // 断线前没确认的消息按原来的 clientMessageId 重发：已经发出去的 Server 只回原消息，不会重复
          pendingRef?.current?.resend(event.self.roomId);
          setError(undefined);
          if (handlesGlobal) {
            void callbacksRef.current.refreshRooms().catch(() => undefined);
            globalEventsRef.current.onSnapshot();
          }
          if (hadMessages || beforeReconnect > 0)
            void catchUp(
              currentRoomId,
              beforeReconnect,
              roomEpochRef.current,
              cachedMessages,
              event.features?.includes("room-sessions") === true,
            ).catch((reason: unknown) => {
              if (activeRoomIdRef.current === currentRoomId) setError(String(reason));
            });
        } else if (event.type === "room.cleared") {
          if (event.message.roomId !== currentRoomId) return;
          roomEpochRef.current += 1;
          if (event.whiteboardArchived) {
            whiteboardEpochRef.current += 1;
            setWhiteboard(
              (current) => new Map([...current].filter(([, entry]) => entry.archivedAt)),
            );
          }
          // 房主清空了房间：本地的消息和调用记录一并丢弃，只留清空后的话题分隔
          resetMessages([event.message]);
          if (handlesGlobal) {
            callbacksRef.current.onRoomCleared?.();
            void callbacksRef.current.refreshRooms().catch(() => undefined);
          }
          setFirstSeq(event.message.seq);
          setPrunedThrough(undefined);
          setArtifactsEpoch((current) => current + 1);
          setInvocations(new Map());
          setPendingNewMessages(0);
          setRecallCandidateId(undefined);
          latestSeqRef.current = Math.max(latestSeqRef.current, event.message.seq);
        } else if (event.type === "attachments.space") {
          if (event.space.roomId === currentRoomId)
            callbacksRef.current.onAttachmentSpace?.(event.space);
        } else if (event.type === "attachments.pruned") {
          if (event.roomId !== currentRoomId) return;
          clearAttachments(event.seqs);
          setArtifactsEpoch((current) => current + 1);
        } else if (event.type === "messages.pruned") {
          // 按保留设置或房主手动删了一批旧消息：从已载入的里去掉；删掉的地方那行提示只在那一段已经载入时放进来，
          // 没载入的放进来会在中间留出断档（同 message.updated），往上翻到那里时自然拿到
          if (event.roomId !== currentRoomId) return;
          const removed = new Set(event.seqs);
          const notice = event.notice;
          setMessages((current) => {
            const kept = current.filter((message) => !removed.has(message.seq));
            const loadedFrom = current[0]?.seq;
            return notice &&
              loadedFrom !== undefined &&
              loadedFrom <= notice.seq &&
              !insideGap(notice, { messages: kept, gaps: gapsRef.current })
              ? mergeMessages(kept, [notice])
              : kept;
          });
          setFirstSeq(event.firstSeq);
          // 一次可能删掉十几万条：不用 Math.max(...seqs) 展开（参数太多会 RangeError）
          let through = notice?.seq ?? 0;
          if (!notice) for (const seq of event.seqs) if (seq > through) through = seq;
          setPrunedThrough((current) => Math.max(current ?? 0, through) || undefined);
          setArtifactsEpoch((current) => current + 1);
        } else if (event.type === "message.deleted") {
          if (event.message.roomId !== currentRoomId) return;
          messageChangesRef.current.set(
            event.message.id,
            (messageChangesRef.current.get(event.message.id) ?? 0) + 1,
          );
          setMessages((current) =>
            insideGap(event.message, { messages: current, gaps: gapsRef.current })
              ? current
              : mergeMessages(current, [event.message]),
          );
          setArtifactsEpoch((current) => current + 1);
          setRecallCandidateId((current) => (current === event.message.id ? undefined : current));
        } else if (event.type === "message.updated") {
          // 已发出的消息元数据变了（提问被收回）：按 id 覆盖，正文和位置不变。
          // 只改已经载入的：没载入的旧消息塞进来会在时间线中间留出一段断档，翻到那里时自然拿到新的
          if (event.message.roomId !== currentRoomId) return;
          const updated = event.message;
          messageChangesRef.current.set(
            updated.id,
            (messageChangesRef.current.get(updated.id) ?? 0) + 1,
          );
          setMessages((current) =>
            current.some((message) => message.id === updated.id)
              ? mergeMessages(current, [updated])
              : current,
          );
        } else if (event.type === "message.created") {
          if (event.message.roomId !== currentRoomId) return;
          messageChangesRef.current.set(
            event.message.id,
            (messageChangesRef.current.get(event.message.id) ?? 0) + 1,
          );
          setMessages((current) => mergeMessages(current, [event.message]));
          if (event.message.attachments?.length) setArtifactsEpoch((current) => current + 1);
          // 新的权限申请：等人批，选项可点
          if (event.message.approval) {
            const approvalId = event.message.id;
            setPendingApprovals((current) => new Set(current).add(approvalId));
          }
          latestSeqRef.current = Math.max(latestSeqRef.current, event.message.seq);
          socket.send(JSON.stringify({ type: "message.ack", seq: event.message.seq }));
          if (
            handlesGlobal &&
            countsAsNewMessage(event.message) &&
            event.message.senderName.toLocaleLowerCase() !== username.toLocaleLowerCase()
          ) {
            const preferences = notificationPreferencesRef.current;
            if (preferences.notificationSound) playNotificationTone();
            const mentioned = event.message.mentions.some(
              (mention) => mention.toLocaleLowerCase() === username.toLocaleLowerCase(),
            );
            const shouldNotify =
              preferences.messageNotifications === "all" ||
              (preferences.messageNotifications === "mentions" && mentioned);
            // 页面可见、窗口也有焦点才算人在看；窗口被别的盖着、露出一角也要弹
            if (
              shouldNotify &&
              (!pageLooking() || event.message.sessionId !== callbacksRef.current.currentSessionId)
            ) {
              const roomId = event.message.roomId;
              showMessageNotice({
                roomId,
                ...(event.message.sessionId
                  ? {
                      roomName:
                        callbacksRef.current.roomName?.(roomId, event.message.sessionId) ?? roomId,
                    }
                  : {}),
                senderName: event.message.senderName,
                mentioned,
                content: event.message.content,
                attachmentCount: event.message.attachments?.length ?? 0,
                messageId: event.message.id,
                messageSeq: event.message.seq,
                onClick: () => {
                  // 点了通知：回到页面、切到那个房间；开在桌面端「别人的服务器」窗口里时再让主进程打开这个房间、把窗口提到前面
                  window.focus();
                  announceOpenRoom(roomId);
                  if (callbacksRef.current.showMessage)
                    callbacksRef.current.showMessage(roomId, event.message.id, event.message.seq);
                  else callbacksRef.current.showRoom(roomId);
                },
              });
            }
          }
        } else if (event.type === "mention") {
          // 别的房间里有人 @ 了你（Server 只推给能进那个房间、这条连接又开在别的房间的人）：按「消息通知」设置提醒
          if (!handlesGlobal || event.roomId === currentRoomId) return;
          if (event.senderName.toLocaleLowerCase() === username.toLocaleLowerCase()) return;
          const preferences = notificationPreferencesRef.current;
          if (preferences.messageNotifications === "off") return;
          if (preferences.notificationSound) playNotificationTone();
          if (pageLooking()) return;
          const roomId = event.roomId;
          showMessageNotice({
            roomId,
            roomName: callbacksRef.current.roomName?.(roomId) ?? roomId,
            senderName: event.senderName,
            mentioned: true,
            content: event.preview,
            attachmentCount: event.attachmentCount ?? 0,
            messageId: event.messageId,
            messageSeq: event.seq,
            onClick: () => {
              window.focus();
              announceOpenRoom(roomId);
              if (callbacksRef.current.showMessage)
                callbacksRef.current.showMessage(roomId, event.messageId, event.seq);
              else callbacksRef.current.showRoom(roomId);
            },
          });
        } else if (!handlesGlobal && isGlobalOnlyEvent(event)) {
          // 只管当前房间的连接：这些是本机全局的，交给本机那一条
          return;
        } else if (event.type === "slow-op.snapshot") {
          slowOpsRef.current?.receiveSnapshot(event);
        } else if (event.type === "slow-op.recorded") {
          slowOpsRef.current?.receive(event.operation);
        } else if (event.type === "incidents.changed") {
          setIncidentAttention(event.attention);
        } else if (event.type === "plugins.changed") {
          onPluginsChanged?.();
        } else if (isNearbyEvent(event)) {
          // 附近的 SuperHive：名单、收到的邀请、设置变了（只推给房主），交给邀请面板、设置页和卡片
          emitNearbyEvent(event);
        } else if (isRemoteRoomsEvent(event)) {
          // 别人的房间（本机 Hive 的后台连接，只推给房主页面）：侧栏、右下角提示各自订阅（remote-rooms-events.ts）
          emitRemoteRoomsEvent(event);
        } else if (event.type === "worktree.cleanup") {
          // 顶栏只回读当前房间，其他房间的推送不能作废这次回读。
          if (event.roomId === currentRoomId) worktreeNoticeVersion.current++;
          setWorktreeNotices((current) => {
            const next = new Map(current);
            if (event.state === "available")
              next.set(event.roomId, { batchId: event.batchId, count: event.count });
            else if (next.get(event.roomId)?.batchId === event.batchId) next.delete(event.roomId);
            return next;
          });
        } else if (event.type === "invocation.updated") {
          if (handlesGlobal) {
            attentionRef.current?.observe(event.invocation);
            globalEventsRef.current.onInvocation(event.invocation);
          }
          if (event.invocation.roomId !== currentRoomId) return;
          if (event.invocation.messageRecalled) {
            recalledInvocationsRef.current.add(event.invocation.id);
            endedTracesRef.current.delete(event.invocation.id);
            setTraces((current) => {
              const next = new Map(current);
              next.delete(event.invocation.id);
              return next;
            });
          }
          setInvocations((current) => upsertInvocation(current, event.invocation));
        } else if (event.type === "todo.updated") {
          if (event.todo.roomId !== currentRoomId) return;
          setTodos((current) => new Map(current).set(event.todo.id, event.todo));
        } else if (event.type === "todo.removed") {
          if (event.roomId !== currentRoomId) return;
          setTodos((current) => {
            const next = new Map(current);
            next.delete(event.todoId);
            return next;
          });
        } else if (event.type === "whiteboard.updated") {
          if (handlesGlobal) globalEventsRef.current.onWhiteboard({ entry: event.entry });
          if (event.entry.roomId !== currentRoomId) return;
          whiteboardChangesRef.current.set(
            event.entry.id,
            (whiteboardChangesRef.current.get(event.entry.id) ?? 0) + 1,
          );
          setWhiteboard((current) => upsertWhiteboardEntry(current, event.entry));
        } else if (event.type === "invocation.trace") {
          if (event.roomId !== currentRoomId) return;
          if (recalledInvocationsRef.current.has(event.invocationId)) return;
          const ended = endedTracesRef.current;
          const restarted = !event.ended && ended.delete(event.invocationId);
          if (event.ended) ended.add(event.invocationId);
          setTraces((current) => {
            const next = new Map(current);
            const previous = restarted ? [] : (current.get(event.invocationId) ?? []);
            const steps = mergeTraceSteps(previous, event.steps);
            if (steps.length) next.set(event.invocationId, steps);
            else next.delete(event.invocationId);
            // 结束后的汇总只留最近 50 个，页面开久了也不会越攒越多
            for (const invocationId of next.keys()) {
              if (next.size <= 50) break;
              if (ended.has(invocationId)) next.delete(invocationId);
            }
            return next;
          });
        } else if (event.type === "approval.updated") {
          if (event.roomId !== currentRoomId) return;
          setPendingApprovals((current) => {
            if (!current.has(event.messageId)) return current;
            const next = new Set(current);
            next.delete(event.messageId);
            return next;
          });
        } else if (event.type === "schedule.updated") {
          globalEventsRef.current.onSchedule(event.schedule);
        } else if (event.type === "whiteboard.removed") {
          if (handlesGlobal)
            globalEventsRef.current.onWhiteboard({
              roomId: event.roomId,
              entryId: event.entryId,
              archivedEntry: event.archivedEntry,
            });
          if (event.roomId !== currentRoomId) return;
          whiteboardChangesRef.current.set(
            event.entryId,
            (whiteboardChangesRef.current.get(event.entryId) ?? 0) + 1,
          );
          setWhiteboard((current) => {
            if (event.archivedEntry) return upsertWhiteboardEntry(current, event.archivedEntry);
            if (!current.has(event.entryId)) return current;
            const next = new Map(current);
            next.delete(event.entryId);
            return next;
          });
        } else if (event.type === "presence.changed") {
          if (event.participant.roomId !== currentRoomId) return;
          const previousStatus = participantStatusRef.current.get(event.participant.id);
          participantStatusRef.current.set(event.participant.id, event.participant.status);
          const renamed = event.participant;
          const previousName = participantNamesRef.current.get(renamed.id);
          participantNamesRef.current.set(renamed.id, renamed.username);
          // 同一个成员换了名字（本机 Agent 改名）：服务端已把它的历史改成新名字，这里已载入的跟着改
          if (previousName !== undefined && previousName !== renamed.username) {
            setMessages((current) =>
              current.map((message) =>
                message.senderId === renamed.id
                  ? { ...message, senderName: renamed.username }
                  : message,
              ),
            );
            setInvocations((current) => {
              if (![...current.values()].some((item) => item.agentId === renamed.id))
                return current;
              return new Map(
                [...current].map(([id, item]) => [
                  id,
                  item.agentId === renamed.id ? { ...item, agentName: renamed.username } : item,
                ]),
              );
            });
          }
          setParticipants((current) => {
            const byId = new Map(current.map((participant) => [participant.id, participant]));
            byId.set(event.participant.id, event.participant);
            return sortParticipantsByLastSeen([...byId.values()]);
          });
          if (
            handlesGlobal &&
            notificationPreferencesRef.current.presenceNotifications &&
            document.visibilityState !== "visible" &&
            event.participant.type === "agent" &&
            event.participant.username.toLocaleLowerCase() !== username.toLocaleLowerCase() &&
            (event.participant.status === "offline" ||
              (event.participant.status === "online" && previousStatus === "offline"))
          ) {
            showBrowserNotification(
              `${event.participant.username} ${event.participant.status === "online" ? t("已上线") : t("已离线")}`,
              `#${event.participant.roomId} · ${agentProviderLabel(event.participant.provider)}`,
            );
          }
        } else if (event.type === "rooms.changed") {
          callbacksRef.current.upsertRoom(event);
          if (
            event.room.id === currentRoomId &&
            event.room.archivedAt &&
            !roomGoneInPlace(event.room.id)
          ) {
            setError(t("房间 # {0} 已被归档，已切换回默认房间。", { 0: event.room.name }));
            callbacksRef.current.switchRoom("general");
          }
        } else if (event.type === "room.access-ended") {
          // 访客在这个房间的访问结束了、还能进别的：侧栏拿掉它；正看着它的换到还能进的房间，
          // Server 随后断开这条连接，马上按新房间重连
          if (handlesGlobal) {
            removeRoom(event.roomId);
            globalEventsRef.current.onRoomDeleted(event.roomId);
          }
          if (event.roomId === currentRoomId && !roomGoneInPlace(event.roomId)) {
            switchReconnect = true;
            setError(
              event.reason === "expired"
                ? t("你在 # {0} 的访问已到期，已切换到 # {1}。", {
                    0: event.roomId,
                    1: event.fallbackRoomId,
                  })
                : t("你已经不在 # {0} 里了，已切换到 # {1}。", {
                    0: event.roomId,
                    1: event.fallbackRoomId,
                  }),
            );
            callbacksRef.current.switchRoom(event.fallbackRoomId);
          }
        } else if (event.type === "room.deleted") {
          if (handlesGlobal) {
            removeRoom(event.roomId);
            globalEventsRef.current.onRoomDeleted(event.roomId);
          }
          if (event.roomId === currentRoomId && !roomGoneInPlace(event.roomId)) {
            setError(
              t("房间 # {0} 已被删除，已切换到 # {1}。", {
                0: event.roomId,
                1: event.fallbackRoomId,
              }),
            );
            callbacksRef.current.switchRoom(event.fallbackRoomId);
          }
        } else if (event.type === "mail.flags.changed") {
          // 邮箱里的已读被整批改了：邮件卡片重新查，开着的「连接器」重新数未读
          emitMailFlagsChanged(event.mailbox);
        } else if (event.type === "read-state.changed") {
          const { type: _type, ...state } = event;
          void _type;
          globalEventsRef.current.onReadState(state);
        } else if (event.type === "room.activity") {
          globalEventsRef.current.onRoomActivity();
          callbacksRef.current.upsertRoom(event);
        } else if (event.type === "error") {
          if (event.code.startsWith("REMOTE_") && remoteCallbacksRef.current.onRemoteError) {
            remoteCallbacksRef.current.onRemoteError(event.code, event.message);
            return;
          }
          // 发消息被拒：标在那条先显示出来的消息上（可重试、可放回输入框），不再另外弹错误
          if (
            event.clientMessageId &&
            pendingRef?.current?.fail(event.clientMessageId, event.message)
          )
            return;
          if (
            joinedRoomId &&
            joinedRoomId !== currentRoomId &&
            [
              "ROOM_NOT_FOUND",
              "ROOM_ARCHIVED",
              "ROOM_DELETED",
              "ROOM_FORBIDDEN",
              "USERNAME_TAKEN",
              "JOIN_FAILED",
            ].includes(event.code)
          ) {
            const failedRoomId = pendingRoomId;
            pendingRoomId = undefined;
            if (failedRoomId !== currentRoomId) {
              switchSocketRef.current?.();
              return;
            }
            clearTimeout(snapshotTimer);
            callbacksRef.current.switchRoom(joinedRoomId);
            setError(event.message);
            return;
          }
          if (event.code === "SESSION_EXPIRED" || event.code === "SESSION_REVOKED") {
            // 访问到期或被房主移除：不再重连，回到入口页给出原因
            reconnectAllowed = false;
            socket.close();
            callbacksRef.current.onAccessLost?.(
              event.code === "SESSION_EXPIRED" ? "expired" : "revoked",
            );
          } else if (event.code === "USERNAME_TAKEN") {
            reconnectAllowed = false;
            setConnectionState("offline");
            setError(
              t("用户名 {0} 已被同名 Agent 或其他身份占用，请点击右上角“退出”后更换用户名。", {
                0: username,
              }),
            );
            socket.close();
          } else if (event.code === "ROOM_DELETED") {
            // 打开的是已删除的房间（旧链接、别的设备刚删的）：Server 会断开，重连时进默认房间
            if (handlesGlobal) removeRoom(currentRoomId);
            if (!roomGoneInPlace(currentRoomId)) {
              setError(event.message);
              callbacksRef.current.switchRoom("general");
            }
          } else if (event.code === "ROOM_ARCHIVED") {
            reconnectAllowed = false;
            socket.close();
            if (!roomGoneInPlace(currentRoomId)) {
              setError(t("房间 # {0} 已归档，无法加入，已切换回默认房间。", { 0: currentRoomId }));
              callbacksRef.current.switchRoom("general");
            }
          } else if (event.text) {
            // 新服务端：说明已经是结构化文案、按当前语言显示，比按错误码猜更准确
            if (
              event.code === "INVALID_ANSWER" ||
              event.code === "QUESTION_CLOSED" ||
              event.code === "QUESTION_NOT_FOUND" ||
              event.code === "ANSWER_FAILED"
            ) {
              setPendingAnswers(new Map());
            }
            setError(event.message);
          } else if (event.code === "FORBIDDEN") {
            // 旧服务端只发英文说明，按错误码给出中文提示
            setError(t("只能撤回自己发送的消息。"));
          } else if (event.code === "MESSAGE_NOT_FOUND" || event.code === "DELETE_FAILED") {
            setError(t("撤回失败：消息不存在或已被处理。"));
          } else if (event.code === "INVOCATION_NOT_RETRYABLE") {
            setError(t("这次调用当前无法重试：它可能已在进行中，或触发消息已被撤回。"));
          } else if (event.code === "INVOCATION_NOT_FOUND") {
            setError(t("找不到这次调用，它可能属于其他房间或已被清理。"));
          } else if (
            event.code === "INVALID_ANSWER" ||
            event.code === "QUESTION_CLOSED" ||
            event.code === "QUESTION_NOT_FOUND" ||
            event.code === "ANSWER_FAILED"
          ) {
            // 点选没被接受：放开选项让人重选，选择与输入保留在表单里
            setPendingAnswers(new Map());
            setError(event.message);
          } else {
            setError(event.message);
          }
        }
      });
      socket.addEventListener("close", (closeEvent) => {
        clearTimeout(snapshotTimer);
        if (cancelled || !reconnectAllowed) return;
        callbacksRef.current.onAttachmentSpace?.(undefined);
        pluginChannel(socketRef).disconnect();
        reconnectPlugins = true;
        if (remoteCallbacksRef.current.onClosed?.(closeEvent.code) === false) {
          reconnectAllowed = false;
          socketRef.current = undefined;
          setConnectionState("offline");
          return;
        }
        socketRef.current = undefined;
        setConnectionState(switchReconnect ? "connecting" : "offline");
        if (switchReconnect) {
          switchReconnect = false;
          connect();
          return;
        }
        const wait = Math.min(10_000, 500 * 2 ** retryRef.current++);
        reconnectTimerRef.current = window.setTimeout(connect, wait);
      });
      socket.addEventListener("error", () => socket.close());
    };

    connect();
    const heartbeat = window.setInterval(() => {
      if (connectionRef.current?.readyState === WebSocket.OPEN) {
        connectionRef.current.send(JSON.stringify({ type: "presence.heartbeat" }));
      }
    }, 15_000);

    return () => {
      cancelled = true;
      clearTimeout(snapshotTimer);
      window.clearInterval(heartbeat);
      window.clearTimeout(reconnectTimerRef.current);
      connectionRef.current?.close();
      pluginChannel(socketRef).disconnect();
      socketRef.current = undefined;
      switchSocketRef.current = undefined;
    };
  }, [authToken, base, catchUp, meta, scope, username]);

  useEffect(() => {
    switchSocketRef.current?.();
  }, [currentRoomId]);
}

/**
 * 只管当前房间的连接（scope "room"）不处理的事件：本机的房间列表、提及、未读、定时、故障、慢操作、
 * 附近的 SuperHive、别人的房间（guest-rooms.changed、remote.mention）、任务目录清理、邮箱、房间列表和活跃度。plugins.changed 不在里面：它只让调用方
 * 重新取当前房间的插件（onPluginsChanged），对方装卸了插件，别人的房间也要跟着变
 */
function isGlobalOnlyEvent(event: ServerEvent): boolean {
  return (
    event.type === "slow-op.snapshot" ||
    event.type === "slow-op.recorded" ||
    event.type === "incidents.changed" ||
    isNearbyEvent(event) ||
    isRemoteRoomsEvent(event) ||
    event.type === "worktree.cleanup" ||
    event.type === "schedule.updated" ||
    event.type === "rooms.changed" ||
    event.type === "mail.flags.changed" ||
    event.type === "read-state.changed" ||
    event.type === "room.activity"
  );
}

/**
 * 快照是房间最近的一段，中间不缺：缓存里落在这一段里、快照里却没有的，是离开期间被删了的
 * （按保留设置删的旧消息、清空），不留着
 */
export function withoutRemoved(cached: ChatMessage[], snapshot: ChatMessage[]): ChatMessage[] {
  if (!snapshot.length) return cached;
  const present = new Set(snapshot.map((message) => message.id));
  let low = Infinity;
  let high = -Infinity;
  for (const message of snapshot) {
    low = Math.min(low, message.seq);
    high = Math.max(high, message.seq);
  }
  return cached.filter(
    (message) => message.seq < low || message.seq > high || present.has(message.id),
  );
}

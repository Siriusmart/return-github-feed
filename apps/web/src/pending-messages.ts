import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { ChatMessage, UploadedAttachment } from "@superhive/protocol";

/** 交给 Server 这么久还没确认，就标「还没送达」、给重试 */
export const PENDING_UNSENT_MS = 8_000;

/** 发给 Server 的 message.send，原样留着：重试、重连后重发都用同一个 clientMessageId，Server 按它去重 */
export type PendingPayload = {
  sessionId?: string;
  type: "message.send";
  clientMessageId: string;
  content: string;
  attachmentIds?: string[];
  replyToMessageId?: string;
  quotedMessageId?: string;
  steer?: true;
};

export type PendingMessage = {
  clientMessageId: string;
  roomId: string;
  payload: PendingPayload;
  /** 已上传的附件：列表里照常显示，放回输入框时还原 */
  attachments: UploadedAttachment[];
  /** 放回输入框时还原的回答关系和引用 */
  answering?: ChatMessage;
  quoting?: { messageId: string; seq: number; roomId: string };
  /** 按下发送的时间，显示用 */
  createdAt: string;
  /** 最近一次交给 WebSocket 的时间；断线时没交出去为 undefined */
  sentAt?: number;
  /** sending=等 Server 确认；unsent=超时或断线，还没送达；failed=Server 回了错误 */
  state: "sending" | "unsent" | "failed";
  error?: string;
};

export type NewPendingMessage = Omit<PendingMessage, "createdAt" | "sentAt" | "state" | "error">;

/** 自己发出、Server 已经确认的那些 clientMessageId（消息列表里已经有了） */
export function confirmedClientIds(messages: readonly ChatMessage[], username: string) {
  const me = username.toLocaleLowerCase();
  const ids = new Set<string>();
  for (const message of messages) {
    if (
      message.clientMessageId &&
      message.senderType === "human" &&
      message.senderName.toLocaleLowerCase() === me
    )
      ids.add(message.clientMessageId);
  }
  return ids;
}

/** 还要显示在列表末尾的：这个房间的、消息列表里还没有对应正式消息的 */
export function visiblePending(
  pending: readonly PendingMessage[],
  roomId: string,
  confirmed: ReadonlySet<string>,
): PendingMessage[] {
  return pending.filter((item) => item.roomId === roomId && !confirmed.has(item.clientMessageId));
}

/** 交出去超过 PENDING_UNSENT_MS 还没确认的标成「还没送达」；没变化时原样返回同一个数组 */
export function expirePending(pending: PendingMessage[], now: number): PendingMessage[] {
  let changed = false;
  const next = pending.map((item) => {
    if (item.state !== "sending" || item.sentAt === undefined) return item;
    if (now - item.sentAt < PENDING_UNSENT_MS) return item;
    changed = true;
    return { ...item, state: "unsent" as const };
  });
  return changed ? next : pending;
}

/**
 * 网页先显示自己发的消息：按下发送就排进列表末尾（发送中），Server 广播回同一个 clientMessageId 的
 * message.created 时原地换成正式消息。久等不到确认标「还没送达」可重试；断线重连后自动按同一个
 * clientMessageId 重发（Server 已按它去重，不会发出两条）；Server 回了错误标「没发出去」，
 * 正文、附件、引用和回答关系都留着，可以重试或放回输入框改一改。
 */
export function usePendingMessages({
  socketRef,
  messages,
  username,
  roomId,
}: {
  socketRef: RefObject<WebSocket | undefined>;
  messages: readonly ChatMessage[];
  username: string;
  roomId: string;
}) {
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const transmit = useCallback(
    (payload: PendingPayload): number | undefined => {
      const socket = socketRef.current;
      if (socket?.readyState !== WebSocket.OPEN) return undefined;
      socket.send(JSON.stringify(payload));
      return Date.now();
    },
    [socketRef],
  );

  const confirmed = useMemo(() => confirmedClientIds(messages, username), [messages, username]);
  // 正式消息到了：从待确认里去掉（显示上 visiblePending 在同一次渲染里就已经不显示它了，不会闪）
  useEffect(() => {
    if (!pendingRef.current.some((item) => confirmed.has(item.clientMessageId))) return;
    setPending((current) => current.filter((item) => !confirmed.has(item.clientMessageId)));
  }, [confirmed]);

  // 到点把久等不到确认的标成「还没送达」
  const nextDeadline = pending.reduce<number | undefined>((soonest, item) => {
    if (item.state !== "sending" || item.sentAt === undefined) return soonest;
    const due = item.sentAt + PENDING_UNSENT_MS;
    return soonest === undefined || due < soonest ? due : soonest;
  }, undefined);
  useEffect(() => {
    if (nextDeadline === undefined) return;
    const timer = window.setTimeout(
      () => setPending((current) => expirePending(current, Date.now())),
      Math.max(0, nextDeadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);

  /** 按下发送：先排进列表，再交给 WebSocket；断线时先留着，连上后自动重发 */
  const send = useCallback(
    (entry: NewPendingMessage) => {
      const sentAt = transmit(entry.payload);
      const item: PendingMessage = {
        ...entry,
        createdAt: new Date().toISOString(),
        state: sentAt === undefined ? "unsent" : "sending",
        ...(sentAt === undefined ? {} : { sentAt }),
      };
      setPending((current) => [...current, item]);
    },
    [transmit],
  );

  /** 重试：同一个 clientMessageId 再交一次 */
  const retry = useCallback(
    (clientMessageId: string) => {
      const item = pendingRef.current.find((entry) => entry.clientMessageId === clientMessageId);
      if (!item) return;
      const sentAt = transmit(item.payload);
      setPending((current) =>
        current.map((entry) => {
          if (entry.clientMessageId !== clientMessageId) return entry;
          const next: PendingMessage = {
            ...entry,
            state: sentAt === undefined ? "unsent" : "sending",
          };
          delete next.error;
          delete next.sentAt;
          if (sentAt !== undefined) next.sentAt = sentAt;
          return next;
        }),
      );
    },
    [transmit],
  );

  /** 重新连上并加入了这个房间：没确认的（发送中、还没送达）按原样重发；Server 回过错误的等人决定 */
  const resend = useCallback(
    (joinedRoomId: string) => {
      const due = pendingRef.current.filter(
        (item) => item.roomId === joinedRoomId && item.state !== "failed",
      );
      if (!due.length) return;
      const sent = new Map<string, number>();
      for (const item of due) {
        const sentAt = transmit(item.payload);
        if (sentAt !== undefined) sent.set(item.clientMessageId, sentAt);
      }
      if (!sent.size) return;
      setPending((current) =>
        current.map((item) =>
          sent.has(item.clientMessageId)
            ? { ...item, state: "sending" as const, sentAt: sent.get(item.clientMessageId)! }
            : item,
        ),
      );
    },
    [transmit],
  );

  /** Server 拒收了这一条：标成「没发出去」并记下原因；返回是不是这里的一条（是就不必另外报错） */
  const fail = useCallback((clientMessageId: string, reason: string): boolean => {
    if (!pendingRef.current.some((item) => item.clientMessageId === clientMessageId)) return false;
    setPending((current) =>
      current.map((item) =>
        item.clientMessageId === clientMessageId
          ? { ...item, state: "failed" as const, error: reason }
          : item,
      ),
    );
    return true;
  }, []);

  /** 拿走一条（放回输入框）：从列表里去掉，返回它 */
  const take = useCallback((clientMessageId: string): PendingMessage | undefined => {
    const item = pendingRef.current.find((entry) => entry.clientMessageId === clientMessageId);
    if (item)
      setPending((current) => current.filter((entry) => entry.clientMessageId !== clientMessageId));
    return item;
  }, []);

  const visible = useMemo(
    () => visiblePending(pending, roomId, confirmed),
    [pending, roomId, confirmed],
  );

  return { pending, visible, send, retry, resend, fail, take };
}

export type PendingMessages = ReturnType<typeof usePendingMessages>;

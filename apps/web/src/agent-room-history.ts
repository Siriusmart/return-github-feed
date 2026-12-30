import { useEffect, useMemo, useState } from "react";
import { chatMessageSchema, type ChatMessage } from "@superhive/protocol";
import { localizeServerPayload } from "./server-text";

export type ActivityHistory = {
  base: string;
  authToken: string | undefined;
  ready: boolean;
  /** 与房间产物共用。重连快照、清空、撤回、清理历史或附件后重新确认访问。 */
  epoch: number;
};

type Access = { base: string; authToken: string; roomId: string; sessionId?: string };
type RecordResult = ChatMessage | "missing" | "gone" | "error";
type Snapshot = { access: Access; records: Map<string, RecordResult>; denied?: boolean };

// 只读取调用明确交付的那一条，不向聊天时间线插入孤立旧消息，也不从头翻页。
// 远端代理的消息定位只接受 messageId、limit。对返回内容另验房间、话题和 ID。
async function readReply(
  access: Access,
  id: string,
  signal: AbortSignal,
): Promise<RecordResult | "denied"> {
  const { base, authToken, roomId, sessionId } = access;
  try {
    const query = new URLSearchParams({ messageId: id, limit: "1" });
    const response = await fetch(
      `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      {
        signal,
        cache: "no-store",
        headers: { Authorization: `Bearer ${authToken}` },
      },
    );
    if (response.status === 401 || response.status === 403) return "denied";
    if (response.status === 404) return "missing";
    if (!response.ok) return "error";
    const { messages } = await response.json();
    const parsed = chatMessageSchema.safeParse(messages?.[0]);
    if (!parsed.success) return "error";
    const message = parsed.data;
    if (
      message.id !== id ||
      message.roomId !== roomId ||
      message.sessionId !== sessionId ||
      message.deletedAt
    )
      return "gone";
    return localizeServerPayload(message);
  } catch {
    return "error";
  }
}

export function useActivityHistory(
  history: ActivityHistory | undefined,
  scope: string,
  roomId: string,
  sessionId: string | undefined,
  isOwner: boolean,
  missing: ReadonlySet<string>,
) {
  const { base, authToken, ready, epoch } = history ?? {};
  // 请求和临时正文只属于这次授权与快照，切换时立即失效。身份凭据不进存储键。
  const access = useMemo(
    () =>
      ready && authToken && base !== undefined ? { base, authToken, roomId, sessionId } : undefined,
    [scope, isOwner, base, authToken, ready, epoch, roomId, sessionId],
  );
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const current = snapshot?.access === access ? snapshot : undefined;
  const records = current?.records;
  const failed = (id: string) => records?.get(id) === "error";
  const unresolved = [...missing].filter((id) => !records?.has(id));
  // 调用进度、滚动和心跳会频繁重绘，同一批不重复请求；失败只在主动重试时重读。
  const batch =
    access && !current?.denied && unresolved.length ? JSON.stringify(unresolved.slice(0, 4)) : "";
  const expired = records && [...records.keys()].filter((id) => !missing.has(id));
  if (snapshot && (!current || !missing.size)) setSnapshot(undefined);
  else if (current && expired?.length) {
    const kept = new Map(current.records);
    for (const id of expired) kept.delete(id);
    setSnapshot({ ...current, records: kept });
  }

  useEffect(() => {
    if (!batch || !access) return;
    const ids: string[] = JSON.parse(batch);
    const controller = new AbortController();
    const { signal } = controller;
    const replies = new Map<string, RecordResult>();
    const settle = (denied = false) => {
      if (signal.aborted) return;
      controller.abort();
      setSnapshot((prev) => {
        const records = new Map<string, RecordResult>();
        if (!denied) {
          if (prev?.access === access)
            for (const [id, value] of prev.records) records.set(id, value);
          for (const id of ids) records.set(id, replies.get(id) ?? "error");
        }
        return { access, records, denied };
      });
    };
    const timeout = window.setTimeout(() => settle(), 15000);
    for (const id of ids) {
      void readReply(access, id, signal).then((message) => {
        if (signal.aborted) return;
        if (message === "denied") return settle(true);
        replies.set(id, message);
        if (replies.size === ids.length) settle();
      });
    }
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [access, batch]);

  function retryRestore() {
    if (!current) return;
    const records = new Map(current.records);
    for (const id of missing) if (failed(id)) records.delete(id);
    setSnapshot({ access: current.access, records });
  }
  return {
    records,
    restoring: Boolean(batch),
    restoreFailed: Boolean(current?.denied || [...missing].some(failed)),
    retryRestore,
  };
}

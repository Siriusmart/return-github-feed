import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { MessagesResponse } from "@superhive/protocol";
import { ALL_SESSIONS, CHECK_PAGE_LIMIT, gapKey, type HistoryCheck } from "./history-gap";
import { localizeServerPayload } from "./server-text";
import type { RoomData } from "./use-room-data";
import { t } from "./i18n";

/** 没取到时隔多久再试，每次翻倍，最多隔 30 秒 */
const RETRY_MS = 2000;
const RETRY_MAX_MS = 30_000;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * 重连后补上断线期间漏掉的新消息，并核对断线前载入的旧消息还在不在、有没有撤回或改过。
 * 各会话最近的消息可能隔着几千条，所以按连续的段各取各的（见 addSnapshot）；
 * 哪一段没取到就自己隔一会再试，不影响别的段。又断线了、换了房间就停下，等下一次快照。
 */
export function useHistoryCheck({
  room: { checks, changes, addHistory, latestSeqRef, behindRef },
  roomId,
  base,
  authToken,
  sessionsRef,
  setError,
}: {
  room: RoomData;
  roomId: string;
  base: string;
  authToken: string | undefined;
  /** 服务端分不分会话：旧的不认 sessionId */
  sessionsRef: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string | undefined>>;
}) {
  useEffect(() => {
    if (!checks?.length || !authToken) return;
    const controller = new AbortController();
    const { signal } = controller;
    /** 还没取到的几段各是因为什么 */
    const failures = new Map<HistoryCheck, string>();
    /** 提示里现在写的是哪个原因。没取到时只说一次；这一段好了就换成还没好的，都好了才收起。人关掉的不再弹出来 */
    let shown: string | undefined;
    const report = () => {
      const reasons = [...failures.values()];
      if (shown !== undefined && reasons.includes(shown)) return;
      const previous = shown;
      shown = reasons[0];
      const next = shown;
      if (previous === undefined) setError(next);
      else setError((current) => (current === previous ? next : current));
    };
    const run = async (check: HistoryCheck) => {
      const { key, from, to, count = Infinity } = check;
      const all = key === ALL_SESSIONS;
      let next = from;
      let left = count;
      let wait = RETRY_MS;
      while (!signal.aborted) {
        const since = changes.mark();
        // 多要一条，正好取完时知道后面没有漏的
        const limit = left > 0 ? Math.min(CHECK_PAGE_LIMIT, left + 1) : CHECK_PAGE_LIMIT;
        try {
          const response = await fetch(
            `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?afterSeq=${next - 1}&limit=${limit}${sessionsRef.current ? "&sessionId=" + key : ""}`,
            { headers: { Authorization: `Bearer ${authToken}` }, signal },
          );
          // 断线期间整个会话被删了：它的消息也都不在了
          const gone = !all && response.status === 404;
          if (!response.ok && !gone)
            throw new Error(t("增量消息拉取失败 ({0})", { 0: response.status }));
          const payload: Pick<MessagesResponse, "messages" | "latestSeq"> = gone
            ? { messages: [], latestSeq: 0 }
            : localizeServerPayload((await response.json()) as MessagesResponse);
          if (signal.aborted || changes.outdated(since)) return;
          const last = payload.messages.at(-1)?.seq;
          const reachesEnd =
            last === undefined ||
            last < next ||
            last >= Math.min(to, payload.latestSeq) ||
            (!all && payload.messages.length < limit);
          const end = reachesEnd ? to : last;
          // 越过这一段末尾的还在断档里，不能放进列表
          const messages = payload.messages.filter((message) => message.seq <= to);
          const sessionId = key === gapKey(undefined) ? undefined : key;
          if (!addHistory([{ sessionId, messages, from: next, to: end }], since)) return;
          if (all) {
            latestSeqRef.current = Math.max(latestSeqRef.current, last ?? 0);
            if (behindRef.current !== undefined) behindRef.current = reachesEnd ? undefined : last;
          }
          if (failures.delete(check)) report();
          if (reachesEnd) return;
          next = last + 1;
          left -= messages.length;
          wait = RETRY_MS;
        } catch (reason) {
          if (signal.aborted) return;
          failures.set(check, String(reason));
          report();
          await pause(wait, signal);
          wait = Math.min(wait * 2, RETRY_MAX_MS);
        }
      }
    };
    for (const check of checks) void run(check);
    return () => {
      controller.abort();
      // 这一轮不再取了，下一轮从头说起
      if (shown !== undefined) setError((current) => (current === shown ? undefined : current));
    };
  }, [checks, roomId, base, authToken, changes, addHistory]);
}

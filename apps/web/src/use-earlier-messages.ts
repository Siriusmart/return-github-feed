import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ChatMessage, MessagesResponse } from "@superhive/protocol";
import { localizeServerPayload } from "./server-text";
import type { HistoryPage } from "./history-gap";
import { t } from "./i18n";

/** 往上翻一次加载多少条：本地展开和向服务器取都按这个数，和快照的 100 条一致 */
export const EARLIER_PAGE_SIZE = 100;

/** 列表顶部离顶多近时自动加载更早的（往上滑到这里就开始取，不用等贴顶） */
export const EARLIER_AUTO_LOAD_PX = 240;

export type EarlierMessages = {
  /** 服务器上还有比已载入的最早一条更早的消息 */
  moreOnServer: boolean;
  /** 正在向服务器取上一页 / 上次没取到 */
  status: "idle" | "loading" | "failed";
  /** 往上翻到了房间的第一条：顶部写明已经到最早 */
  reachedStart: boolean;
  /**
   * 往上加载一页：渲染窗口外还有已载入的就先放出来，都放出来了再向服务器取上一页。
   * 取回来的插到前面，阅读位置不动（captureScrollAnchor）
   */
  loadEarlier: () => void;
  /** 跳到很久以前后往下翻：接着取后面的，直到和最近的消息接上。没有断档时不给 */
  newer?: { status: "idle" | "loading" | "failed"; load: () => void } | undefined;
};

/**
 * 对话流往上翻：进房间只拿最近 100 条快照，更早的按 beforeSeq 一页页向服务器要。
 * messages 只给正在看的那一段（最近的，或跳转取回的旧段），段内从最早一条到最后一条是连续的，
 * 所以游标就是它的首尾；房间第一条的 seq 来自快照和每次响应里的 firstSeq
 */
export function useEarlierMessages({
  sessionId,
  roomId,
  base,
  authToken,
  messages,
  messagesLoaded,
  addHistory,
  detachedAt,
  extendWindow,
  firstSeq,
  setFirstSeq,
  roomEpochRef,
  hiddenCount,
  earlierTopicCount,
  setVisibleLimit,
  captureScrollAnchor,
}: {
  roomId: string;
  sessionId?: string | undefined;
  base: string;
  authToken: string | undefined;
  messages: ChatMessage[];
  messagesLoaded: boolean;
  addHistory: (page: HistoryPage) => void;
  /** 正在看跳转取回的旧段时，它最后一条的 seq：后面还有没载入的 */
  detachedAt?: number | undefined;
  /** 往下接了一页后，把渲染窗口也往下放一页 */
  extendWindow?: () => void;
  firstSeq: number | undefined;
  setFirstSeq: (seq: number) => void;
  roomEpochRef: RefObject<number>;
  hiddenCount: number;
  /** 当前话题之前还有折叠着的话题：要先点「显示更早的话题」，不越过它去服务器取 */
  earlierTopicCount: number;
  setVisibleLimit: Dispatch<SetStateAction<number>>;
  captureScrollAnchor: () => void;
}): EarlierMessages {
  const [request, setRequest] = useState<{
    roomId: string;
    token: number;
    status: "loading" | "failed";
  }>();
  /** 翻到最早时那一条的 seq：房间被清空、换了第一条以后就不再显示「已经到最早」 */
  const [reached, setReached] = useState<{ roomId: string; seq: number }>();
  const tokenRef = useRef(0);
  const inflightRef = useRef<{ scope: string; epoch: number; token: number } | undefined>(
    undefined,
  );
  const scope = roomId + "/" + (sessionId ?? "main");
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const earliest = messages[0]?.seq ?? (firstSeq ? Number.MAX_SAFE_INTEGER : undefined);
  // 旧服务端的快照不带 firstSeq：不知道还有没有更早的，就不向它要（它也不认 beforeSeq）
  const moreOnServer =
    messagesLoaded && earliest !== undefined && firstSeq !== undefined && earliest > firstSeq;
  const status = request?.roomId === scope ? request.status : "idle";

  async function loadEarlier() {
    if (hiddenCount > 0) {
      captureScrollAnchor();
      setVisibleLimit((current) => current + EARLIER_PAGE_SIZE);
      return;
    }
    if (earlierTopicCount > 0 || !moreOnServer || earliest === undefined || !authToken) return;
    const epoch = roomEpochRef.current;
    if (inflightRef.current?.epoch === epoch && inflightRef.current.scope === scope) return;
    const token = ++tokenRef.current;
    inflightRef.current = { scope, epoch, token };
    setRequest({ roomId: scope, token, status: "loading" });
    const settle = (next: "failed" | undefined) =>
      setRequest((current) =>
        current?.token !== token ? current : next ? { ...current, status: next } : undefined,
      );
    try {
      const response = await fetch(
        `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?beforeSeq=${earliest}&limit=${EARLIER_PAGE_SIZE}${sessionId ? "&sessionId=" + sessionId : ""}`,
        { headers: { Authorization: `Bearer ${authToken}` } },
      );
      if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
      const payload = localizeServerPayload((await response.json()) as MessagesResponse);
      // 等的时候换了房间、房间被清空：这一页作废
      if (roomEpochRef.current !== epoch || scopeRef.current !== scope) {
        settle(undefined);
        return;
      }
      const page = payload.messages.filter((message) => message.seq < earliest);
      const newEarliest = page[0]?.seq ?? earliest;
      // 一条都没取到：上面没有了（中间被清空过之类），以已载入的最早一条为准，不再显示按钮
      const first = page.length ? (payload.firstSeq ?? firstSeq ?? newEarliest) : newEarliest;
      if (page.length) {
        // 插到上方：记下视口到底部的距离，渲染后按它恢复，正在读的那条不动
        if (messages.length) captureScrollAnchor();
        addHistory({ kind: "earlier", sessionId, before: earliest, messages: page });
        // 取回来的都放进渲染窗口：点一次就看得到这一页，不用再点「加载更早」展开
        setVisibleLimit((current) => current + page.length);
      }
      if (!sessionId) setFirstSeq(first);
      if (newEarliest <= first) setReached({ roomId: scope, seq: newEarliest });
      settle(undefined);
    } catch {
      if (roomEpochRef.current === epoch && scopeRef.current === scope) settle("failed");
      else settle(undefined);
    } finally {
      if (inflightRef.current?.token === token) inflightRef.current = undefined;
    }
  }

  const [newerRequest, setNewerRequest] = useState<{
    after: number;
    status: "loading" | "failed";
  }>();
  const newerStatus = newerRequest?.after === detachedAt ? newerRequest?.status : undefined;
  const newerInflight = useRef<number | undefined>(undefined);
  async function loadNewer() {
    if (detachedAt === undefined || !authToken || newerInflight.current === detachedAt) return;
    const after = detachedAt;
    const epoch = roomEpochRef.current;
    const stale = () => roomEpochRef.current !== epoch || scopeRef.current !== scope;
    newerInflight.current = after;
    setNewerRequest({ after, status: "loading" });
    try {
      const response = await fetch(
        `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?afterSeq=${after}&limit=${EARLIER_PAGE_SIZE}${sessionId ? "&sessionId=" + sessionId : ""}`,
        { headers: { Authorization: `Bearer ${authToken}` } },
      );
      if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
      const payload = localizeServerPayload((await response.json()) as MessagesResponse);
      if (stale()) return;
      addHistory({
        kind: "newer",
        sessionId,
        after,
        messages: payload.messages,
        reachesLatest: payload.messages.length < EARLIER_PAGE_SIZE,
      });
      extendWindow?.();
      setNewerRequest(undefined);
    } catch {
      if (!stale()) setNewerRequest({ after, status: "failed" });
    } finally {
      if (newerInflight.current === after) newerInflight.current = undefined;
    }
  }

  // 整个房间的最近 100 条可能一条都不在眼前的会话里。
  useEffect(() => {
    if (
      sessionId &&
      messages.length < 25 &&
      moreOnServer &&
      status === "idle" &&
      !earlierTopicCount &&
      !hiddenCount
    )
      void loadEarlier();
  }, [scope, moreOnServer, authToken, messages.length]);
  return {
    moreOnServer,
    status,
    reachedStart:
      !moreOnServer &&
      reached?.roomId === scope &&
      earliest !== undefined &&
      reached.seq === earliest,
    loadEarlier: () => void loadEarlier(),
    newer:
      detachedAt === undefined
        ? undefined
        : { status: newerStatus ?? "idle", load: () => void loadNewer() },
  };
}

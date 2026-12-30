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
import type { MessageChanges } from "./message-changes";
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
 * 所以游标就是它的首尾；房间第一条的 seq 来自快照和每次响应里的 firstSeq。
 * 每个请求按「房间这一次打开、会话、从哪接」各记各的状态：等的时候去了别的会话，取到的照样并进那一段，
 * 去了别的房间就作废，回来能从原处重新取
 */
export function useEarlierMessages({
  sessionId,
  roomId,
  base,
  authToken,
  messages,
  messagesLoaded,
  changes,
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
  changes: MessageChanges;
  addHistory: (pages: readonly HistoryPage[], since: number) => boolean;
  /** 正在看跳转取回的旧段时，它后面那处断档：再往后还有没载入的 */
  detachedAt?: number | undefined;
  /** 往下接了一页后，把渲染窗口也往下放一页。窗口下面还有已载入没挂上的就不给 */
  extendWindow?: (() => void) | undefined;
  firstSeq: number | undefined;
  setFirstSeq: Dispatch<SetStateAction<number | undefined>>;
  roomEpochRef: RefObject<number>;
  hiddenCount: number;
  /** 当前话题之前还有折叠着的话题：要先点「显示更早的话题」，不越过它去服务器取 */
  earlierTopicCount: number;
  setVisibleLimit: Dispatch<SetStateAction<number>>;
  captureScrollAnchor: () => void;
}): EarlierMessages {
  const [requests, setRequests] = useState<ReadonlyMap<string, "loading" | "failed">>(new Map());
  const inflight = useRef(new Set<string>());
  /** 翻到最早时那一条的 seq：房间被清空、换了第一条以后就不再显示「已经到最早」 */
  const [reached, setReached] = useState<{ roomId: string; seq: number }>();
  const epoch = roomEpochRef.current;
  const scope = roomId + "/" + (sessionId ?? "main");
  const earliest = messages[0]?.seq ?? (firstSeq ? Number.MAX_SAFE_INTEGER : undefined);
  // 旧服务端的快照不带 firstSeq：不知道还有没有更早的，就不向它要（它也不认 beforeSeq）
  const moreOnServer =
    messagesLoaded && earliest !== undefined && firstSeq !== undefined && earliest > firstSeq;
  const earlierKey = `${epoch}/${scope}/before/${earliest}`;
  const newerKey = `${epoch}/${scope}/after/${detachedAt}`;
  const status = requests.get(earlierKey) ?? "idle";
  /** 响应到的时候眼前是哪一段：等的时候看去了别处，消息照样并进去，窗口和滚动位置不动 */
  const viewRef = useRef({ earlierKey, newerKey, hiddenCount, extendWindow });
  viewRef.current = { earlierKey, newerKey, hiddenCount, extendWindow };

  async function request(
    key: string,
    query: string,
    place: (payload: MessagesResponse, since: number) => void,
  ) {
    if (inflight.current.has(key)) return;
    inflight.current.add(key);
    const settle = (next?: "loading" | "failed") =>
      setRequests((current) => {
        // 只留这一次打开房间以来的：晚到的旧请求不留状态，也不动新请求的
        const now = `${roomEpochRef.current}/`;
        const kept = new Map([...current].filter(([item]) => item !== key && item.startsWith(now)));
        return next && key.startsWith(now) ? kept.set(key, next) : kept;
      });
    settle("loading");
    try {
      const { result, since } = await changes.fetch(async () => {
        const response = await fetch(
          `${base}/api/rooms/${encodeURIComponent(roomId)}/messages?${query}&limit=${EARLIER_PAGE_SIZE}${sessionId ? "&sessionId=" + sessionId : ""}`,
          { headers: { Authorization: `Bearer ${authToken}` } },
        );
        if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
        return localizeServerPayload((await response.json()) as MessagesResponse);
      });
      // 等的时候换了房间、房间被清空：这一页作废
      if (roomEpochRef.current === epoch) place(result, since);
      settle();
    } catch {
      settle("failed");
    } finally {
      inflight.current.delete(key);
    }
  }

  async function loadEarlier() {
    if (hiddenCount > 0) {
      captureScrollAnchor();
      setVisibleLimit((current) => current + EARLIER_PAGE_SIZE);
      return;
    }
    if (earlierTopicCount > 0 || !moreOnServer || earliest === undefined || !authToken) return;
    await request(earlierKey, `beforeSeq=${earliest}`, (payload, since) => {
      const page = payload.messages.filter((message) => message.seq < earliest);
      const newEarliest = page[0]?.seq ?? earliest;
      // 一条都没取到：上面没有了（中间被清空过之类），以已载入的最早一条为准，不再显示按钮
      const first = page.length ? (payload.firstSeq ?? firstSeq ?? newEarliest) : newEarliest;
      const view = viewRef.current;
      const shown = view.earlierKey === earlierKey;
      if (page.length) {
        // 插到上方：记下视口到底部的距离，渲染后按它恢复，正在读的那条不动
        if (shown && messages.length) captureScrollAnchor();
        addHistory(
          [
            {
              sessionId,
              messages: page,
              from: newEarliest,
              to: messages.length ? earliest : Infinity,
            },
          ],
          since,
        );
        // 取回来的都放进渲染窗口：点一次就看得到这一页，不用再点「加载更早」展开
        if (shown && !view.hiddenCount) setVisibleLimit((current) => current + page.length);
      }
      // 房间的第一条只会往后走：迟到的响应不能把它改回清理之前的
      if (!sessionId) setFirstSeq((current) => Math.max(current ?? 0, first));
      if (shown && newEarliest <= first) setReached({ roomId: scope, seq: newEarliest });
    });
  }

  async function loadNewer() {
    if (detachedAt === undefined || !authToken) return;
    await request(newerKey, `afterSeq=${detachedAt}`, ({ messages: page }, since) => {
      const full = page.length >= EARLIER_PAGE_SIZE;
      addHistory(
        [
          {
            sessionId,
            messages: page,
            from: detachedAt,
            to: full ? page.at(-1)!.seq : Infinity,
          },
        ],
        since,
      );
      if (viewRef.current.newerKey === newerKey) viewRef.current.extendWindow?.();
    });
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
        : { status: requests.get(newerKey) ?? "idle", load: () => void loadNewer() },
  };
}

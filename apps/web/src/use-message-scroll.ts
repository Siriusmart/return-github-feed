import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@superhive/protocol";
import { createFrameClock, easeInOutCubic, easeOutQuint } from "./easing";
import type { TimelineEntry } from "./timeline";
import type { RoomScrollPosition } from "./room-cache";
import { countsAsNewMessage } from "./read-state";
import { EARLIER_AUTO_LOAD_PX } from "./use-earlier-messages";
import { isTypingTarget } from "./shortcuts";

/** 自绘滚动动画单帧最多推进的时间：约两帧，主线程卡顿时动画放慢而不是跳跃 */
const MAX_FRAME_STEP_MS = 32;

type ReadingLine = { node: Node; offset: number; measure: () => DOMRect | null };

// 有些浏览器无法在 Shadow DOM 内命中文字。只在切换分享时检查这条消息，
// 用 Range 选中靠近视口中心的一个字，避免逐字测量长段落。
function captureRangeLine(body: Element, view: DOMRect, height: number): ReadingLine | undefined {
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== "function") return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const { top } = view;
  const middle = top + height / 2;
  const x = view.left + view.width / 2;
  let closest: ReadingLine | undefined;
  let nearestY = Infinity;
  let nearestX = Infinity;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !node.data.trim()) continue;
    range.selectNodeContents(node);
    const bounds = range.getBoundingClientRect();
    if (!bounds.width || bounds.bottom <= top || bounds.top >= top + height) continue;
    if (bounds.bottom < middle - nearestY || bounds.top > middle + nearestY) continue;

    // 一个节点可能跨好几屏，先二分找行。同一行可能有多个加粗或链接节点，
    // 优先取靠近列表中央的字，以免重新换行时跟着行首跳到上一行。
    let start = 0;
    let end = node.length;
    while (start < end) {
      const index = Math.floor((start + end) / 2);
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const line = range.getBoundingClientRect();
      const dy = Math.abs((line.top + line.bottom) / 2 - middle);
      const dx = Math.abs((line.left + line.right) / 2 - x);
      const onLine = line.top <= middle && middle <= line.bottom;
      if (
        line.width &&
        line.height &&
        line.top >= top &&
        line.bottom <= top + height &&
        (dy < nearestY || (dy === nearestY && dx < nearestX))
      ) {
        const anchor = range.cloneRange();
        closest = { node, offset: line.top - top, measure: () => anchor.getBoundingClientRect() };
        nearestY = dy;
        nearestX = dx;
        if (onLine && line.left <= x && x <= line.right) return closest;
      }
      if (onLine ? line.right < x : line.bottom < middle) start = index + 1;
      else end = index;
    }
  }
  return closest;
}

// 读到一条跨屏消息的中间时，前后段落的换行数可能变化不同。
// 记下视口中间的文字位置，不改变选区或焦点。
function captureReadingLine(row: Element, view: DOMRect, height: number): ReadingLine | undefined {
  const root = row.getRootNode();
  const body = row.querySelector(".message-body");
  if (!(root instanceof ShadowRoot) || !body) return;
  const { top } = view;
  const box = body.getBoundingClientRect();
  try {
    const caret = document.caretPositionFromPoint?.(box.left + box.width / 2, top + height / 2, {
      shadowRoots: [root],
    });
    if (caret?.offsetNode.nodeType === Node.TEXT_NODE && body.contains(caret.offsetNode)) {
      const line = caret.getClientRect?.();
      if (line && line.height > 0 && line.top >= top && line.bottom <= top + height) {
        return {
          node: caret.offsetNode,
          offset: line.top - top,
          measure: () => caret.getClientRect(),
        };
      }
    }
  } catch {
    // 部分实现不支持带 shadowRoots 的定位，继续用正文中的 Range。
  }
  return captureRangeLine(body, view, height);
}

/** 消息列表的滚动：贴底、新消息计数、「回到最新」，以及展开更早消息时保持阅读位置 */
export function useMessageScroll({
  messages,
  username,
  timeline,
  releaseWindow,
  loadNewer,
  historyThrough = 0,
}: {
  messages: ChatMessage[];
  username: string;
  timeline: TimelineEntry[];
  releaseWindow?: () => void;
  loadNewer?: (() => void) | undefined;
  /** 进这个房间时已经有到哪条：到它为止的不管怎么取回来都不算新消息 */
  historyThrough?: number | undefined;
}) {
  const [pendingNewMessages, setPendingNewMessages] = useState(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [shadowHost, setShadowHost] = useState<HTMLDivElement | null>(null);
  const [scrollContentElement, setScrollContentElement] = useState<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messageScrollContentRef = useRef<HTMLDivElement>(null);
  const bottomAnimationRef = useRef(0);
  const detachAnimationCancelRef = useRef<(() => void) | undefined>(undefined);
  const messageListRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  // 主动展开内容后，即使只上翻了几行，也要等实际回到底部再恢复自动跟随。
  const pinReleasedRef = useRef(false);
  const messageCountRef = useRef(0);
  /** 不在底部时从哪条往后算新消息，已经数过哪些。断线期间漏掉的分几批补上，后补的在前面，也要数 */
  const newSinceRef = useRef<{ seq: number; ids: Set<string> } | undefined>(undefined);
  /**
   * 打开这个会话以来收到过的最后一条：只有末尾来了新消息才贴底、计新消息；往上插入更早的不算，
   * 重连后去掉、往下翻又取回来的也不算
   */
  const lastSeqRef = useRef(0);
  const enteredRef = useRef(historyThrough);
  const roomScrollRestoreRef = useRef<RoomScrollPosition | undefined>(undefined);
  const shareOriginRef = useRef<{
    id: string;
    offset: number;
    height: number;
    sharedOffset: number;
    sharedHeight: number;
  } | null>(null);
  /** received 是这个房间已经收齐到哪条：打开会话之前就有的不算新消息 */
  const restoreRoomScroll = useCallback(
    (position: RoomScrollPosition | undefined, received = 0) => {
      cancelAnimationFrame(bottomAnimationRef.current);
      bottomAnimationRef.current = 0;
      detachAnimationCancelRef.current?.();
      roomScrollRestoreRef.current = position;
      placeRef.current = undefined;
      shareOriginRef.current = null;
      messageCountRef.current = 0;
      lastSeqRef.current = received;
      newSinceRef.current = undefined;
      nearBottomRef.current = position?.nearBottom ?? true;
      pinReleasedRef.current = false;
      releaseWindow?.();
      earlierScrollAnchorRef.current = undefined;
      setPendingNewMessages(0);
      setShowJumpToBottom(false);
    },
    [releaseWindow],
  );
  // 点「显示更早」把更早的消息插到上方：浏览器在贴顶（scrollTop=0，正是按钮的位置）时
  // 不会做滚动锚定，视口会落到插入内容的最顶部、读的位置被顶走。这里在点击瞬间记下
  // 「视口到内容底部的距离」（新消息只往上方插入，底部不动），渲染完成后按该距离恢复
  // scrollTop，正在读的内容保持在原位。jumpToMessage 也会扩大窗口，但它要滚到目标消息，不经过这里。
  const earlierScrollAnchorRef = useRef<number | undefined>(undefined);
  const captureScrollAnchor = () => {
    const list = messageListRef.current;
    earlierScrollAnchorRef.current = list
      ? Math.max(0, list.scrollHeight - list.scrollTop)
      : undefined;
  };
  useLayoutEffect(() => {
    const distance = earlierScrollAnchorRef.current;
    if (distance === undefined) return;
    earlierScrollAnchorRef.current = undefined;
    const list = messageListRef.current;
    if (list && typeof list.scrollTo === "function")
      list.scrollTo({ top: Math.max(0, list.scrollHeight - distance), behavior: "instant" });
  }, [timeline]);

  // 正在看的那行上面或下面有几条被清理掉：停在眼前还在的一行上，不跟着挪。
  // 渲染时页面还是旧的，先量好这一行的位置，换上新的以后按它恢复（Safari 不会自己做滚动锚定）。
  // 切去别的会话再回来也一样，只是那时按离开时记下的位置恢复。
  const mountedRef = useRef(timeline);
  /** 切回来、跳转以后一直停在这个位置：晚排版的 Markdown、图片会把它挤走。人自己滚动、展开了就不再管 */
  const placeRef = useRef<RoomScrollPosition["rows"]>(undefined);
  const rowsInView = useCallback(() => {
    const list = messageListRef.current;
    const rows: { id: string; offset: number }[] = [];
    if (!list) return rows;
    const { top } = list.getBoundingClientRect();
    for (const row of messageScrollContentRef.current?.children ?? []) {
      const id = row.getAttribute("data-message-id");
      const box = row.getBoundingClientRect();
      if (id && box.bottom > top) rows.push({ id, offset: box.top - top });
    }
    return rows;
  }, []);
  /** 眼前的位置：要停在哪一行上，要紧的在前——target（跳去的那条）、屏幕中间的那条，再到两头和屏幕外的 */
  const measurePlace = useCallback(
    (target?: string) => {
      const height = messageListRef.current?.clientHeight ?? 0;
      const rank = ({ id, offset }: { id: string; offset: number }) => {
        if (id === target) return -1;
        if (offset < 0 || offset >= height) return Number.MAX_VALUE;
        return offset <= height / 2 ? height / 2 - offset : offset;
      };
      return rowsInView().sort((a, b) => rank(a) - rank(b));
    },
    [rowsInView],
  );
  const currentPlace = useCallback(() => {
    const place = placeRef.current ?? [];
    const ids = new Set(place.map(({ id }) => id));
    return [...place, ...measurePlace().filter(({ id }) => !ids.has(id))];
  }, [measurePlace]);
  /** 接着停在这几行上。正看着一条很长的中间、上沿不在屏幕里时不管，交给浏览器自己锚定 */
  const keepPlace = useCallback((rows: NonNullable<RoomScrollPosition["rows"]>) => {
    const height = messageListRef.current?.clientHeight ?? 0;
    const first = rows[0]?.offset ?? -1;
    placeRef.current =
      first >= 0 && first < height ? rows.filter(({ offset }) => offset >= 0) : undefined;
  }, []);
  const releasePlace = useCallback(() => {
    placeRef.current = undefined;
  }, []);
  /** 按量好的位置停住，返回停在哪一行上 */
  const holdRow = useCallback((rows: RoomScrollPosition["rows"] = []) => {
    const list = messageListRef.current;
    if (!list || typeof list.scrollTo !== "function") return;
    const mounted = new Map(
      Array.from(messageScrollContentRef.current?.children ?? [], (row) => [
        row.getAttribute("data-message-id"),
        row,
      ]),
    );
    const held = rows.find(({ id }) => mounted.has(id));
    if (!held) return;
    const { top } = list.getBoundingClientRect();
    const delta = mounted.get(held.id)!.getBoundingClientRect().top - top - held.offset;
    if (Math.abs(delta) > 1) list.scrollTo({ top: list.scrollTop + delta, behavior: "instant" });
    return held.id;
  }, []);
  const heldRows = useMemo(() => {
    if (nearBottomRef.current) return;
    const ids = new Set(timeline.map(({ message }) => message.id));
    if (mountedRef.current.every(({ message }) => ids.has(message.id))) return;
    return currentPlace();
  }, [timeline, currentPlace]);

  // 从跳转去的旧消息回到最新，列表换成了另一段内容。等它挂上后、绘制前直接落底，不从旧位置滚过去。
  const settleAtBottomRef = useRef(false);
  useLayoutEffect(() => {
    if (!settleAtBottomRef.current) return;
    settleAtBottomRef.current = false;
    const list = messageListRef.current;
    if (list && nearBottomRef.current && typeof list.scrollTo === "function")
      list.scrollTo({ top: list.scrollHeight, behavior: "instant" });
  }, [timeline]);

  // 自绘滚动动画：每帧重读底部目标位置，消息异步变高（Markdown 渲染、content-visibility
  // 惰性布局）也能追踪并精确落底；原生 scrollIntoView({behavior:"smooth"}) 的目标在调用
  // 瞬间就固定了，内容随后变高会导致停在半路
  const scrollToBottom = useCallback((animated: boolean) => {
    cancelAnimationFrame(bottomAnimationRef.current);
    bottomAnimationRef.current = 0;
    detachAnimationCancelRef.current?.();
    setShowJumpToBottom(false);
    const list = messageListRef.current;
    if (!list || typeof list.scrollTo !== "function") return;
    placeRef.current = undefined;
    pinReleasedRef.current = false;
    nearBottomRef.current = true;
    const reduceMotion = document.documentElement.dataset.reduceMotion === "true";
    if (!animated || reduceMotion || list.inert) {
      list.scrollTo({ top: list.scrollHeight, behavior: "instant" });
      return;
    }
    const startY = list.scrollTop;
    const initialDistance = Math.abs(list.scrollHeight - list.clientHeight - startY);
    if (initialDistance < 2) return;
    // 时长随距离自适应：短距离（一条新消息）从容一些，长距离（刷新进入）也不至于拖沓；
    // 长距离用慢起步的 ease-in-out——起步柔和可避开首屏渲染高峰，也不会高速冲进未布局区域
    const duration = Math.min(1100, Math.max(550, 260 + initialDistance * 0.45));
    const easing = initialDistance > list.clientHeight * 1.5 ? easeInOutCubic : easeOutQuint;
    // 进度按实际播放过的帧时间累计而不是墙钟：主线程被长任务卡住后，恢复的第一帧不会把
    // 落下的进度一次补上（实测曾冻住 528ms 后一帧跳 1800px），只会让动画放慢
    const clock = createFrameClock(MAX_FRAME_STEP_MS);
    // 用户主动滚动（滚轮/触摸板/触屏）时动画立即让位：既是正确的交互，也避免动画与用户
    // 输入每帧互抢 scrollTop 引发布局风暴（实测该冲突可导致渲染进程崩溃）
    const detach = () => {
      detachAnimationCancelRef.current = undefined;
      list.removeEventListener("wheel", stopForUserInput);
      list.removeEventListener("touchstart", stopForUserInput);
    };
    const stopForUserInput = () => {
      cancelAnimationFrame(bottomAnimationRef.current);
      bottomAnimationRef.current = 0;
      detach();
      nearBottomRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    };
    detachAnimationCancelRef.current = detach;
    list.addEventListener("wheel", stopForUserInput, { passive: true });
    list.addEventListener("touchstart", stopForUserInput, { passive: true });
    const step = (now: number) => {
      const target = list.scrollHeight - list.clientHeight;
      const progress = Math.min(1, clock(now) / duration);
      const eased = easing(progress);
      list.scrollTo({ top: startY + (target - startY) * eased, behavior: "instant" });
      if (progress < 1) {
        bottomAnimationRef.current = requestAnimationFrame(step);
      } else {
        bottomAnimationRef.current = 0;
        detach();
      }
    };
    bottomAnimationRef.current = requestAnimationFrame(step);
  }, []);

  const returnToLatest = useCallback(() => {
    settleAtBottomRef.current = true;
    releaseWindow?.();
    scrollToBottom(false);
  }, [releaseWindow, scrollToBottom]);

  useLayoutEffect(() => {
    const before = mountedRef.current;
    mountedRef.current = timeline;
    if (!heldRows || nearBottomRef.current || roomScrollRestoreRef.current) return;
    const ids = new Set(before.map(({ message }) => message.id));
    if (!messages.some(({ id, kind }) => kind !== "notice" && ids.has(id))) {
      // 正在看的那一段都清理掉了，从最新的看起
      returnToLatest();
      return;
    }
    const held = holdRow(heldRows);
    if (placeRef.current) keepPlace(measurePlace(held));
  }, [timeline, heldRows, holdRow, measurePlace, keepPlace, returnToLatest]);

  useLayoutEffect(() => {
    const previousCount = messageCountRef.current;
    // 换了房间、来源或身份：各房间的序号互不相干，重新算
    if (enteredRef.current !== historyThrough) lastSeqRef.current = historyThrough;
    enteredRef.current = historyThrough;
    /** 到这条为止的都不是新来的 */
    const known = Math.max(lastSeqRef.current, historyThrough);
    const restored = roomScrollRestoreRef.current;
    if (restored) {
      const list = messageListRef.current;
      if (!list || !scrollContentElement?.isConnected || !messages.length) return;
      roomScrollRestoreRef.current = undefined;
      const { mounted } = restored;
      // 清理提示的序号和清理掉的最后一条相同，不算还在
      if (
        mounted &&
        !messages.some(
          ({ seq, kind }) => kind !== "notice" && mounted.from <= seq && seq <= mounted.to,
        )
      ) {
        // 当时看的那一段都不在了，从最新的看起
        returnToLatest();
        return;
      }
      nearBottomRef.current = restored.nearBottom;
      list.scrollTo({
        top: restored.nearBottom ? list.scrollHeight : restored.scrollTop,
        behavior: "instant",
      });
      if (!restored.nearBottom) {
        holdRow(restored.rows);
        placeRef.current = restored.rows;
      }
      setShowJumpToBottom(list.scrollHeight - list.scrollTop - list.clientHeight > 320);
    }
    const last = messages.at(-1);
    messageCountRef.current = messages.length;
    lastSeqRef.current = Math.max(known, last?.seq ?? 0);
    if (!last) return;
    // 切回来时快照可能已到，但断线期间的消息还没补完。即便末条是提示，也要
    // 从收齐的位置开始数，随后补进前面的消息才不会漏掉。恢复位置时不自动贴底。
    if (restored && (restored.nearBottom || last.seq <= known)) return;
    // 「N 条新消息」点掉了、或者看到了底：下次重新数
    if (!pendingNewMessages && newSinceRef.current?.ids.size) newSinceRef.current = undefined;
    // 末尾没变（往上加载了更早的、跳转补拉了旧消息、某条被撤回）：不贴底、不算新消息。
    // 不然往上翻时最后一条是自己发的，加载一页就会被拉回底部，或冒出「↓ 100 条新消息」
    const arrived = previousCount === 0 || last.seq > known;
    const own = last.senderName.toLocaleLowerCase() === username.toLocaleLowerCase();
    if (!restored && arrived && (nearBottomRef.current || own)) {
      newSinceRef.current = undefined;
      setPendingNewMessages(0);
      if (loadNewer) {
        returnToLatest();
        return;
      }
      releaseWindow?.();
      // 首屏（刷新、切换房间）：在首帧绘制前直接定位到底部，和 Slack / ChatGPT 打开会话一样，
      // 不从顶部播动画——那段动画正好落在启动渲染高峰里，任何长任务都会让它冻住再跳。
      // 随后 Markdown 替换占位导致的高度变化由下方 ResizeObserver 继续贴底
      scrollToBottom(previousCount !== 0);
      return;
    }
    // 系统提示（改名、自动设主 Agent……）不算新消息，不出「↓ N 条新消息」；
    // 按 seq 数末尾新来的，同一批里顺带插到前面的更早消息不算
    if (arrived) newSinceRef.current ??= { seq: known, ids: new Set() };
    const since = newSinceRef.current;
    if (!since) return;
    for (const message of messages)
      if (message.seq > since.seq && countsAsNewMessage(message)) since.ids.add(message.id);
    setPendingNewMessages(since.ids.size);
  }, [messages, username, scrollToBottom, scrollContentElement, releaseWindow, returnToLatest]);

  const handleMessageListScroll = useCallback(() => {
    // 动画进行中的 scroll 事件是程序驱动的，不代表用户离开了底部
    if (bottomAnimationRef.current) return;
    const list = messageListRef.current;
    if (!list) return;
    const distance = list.scrollHeight - list.scrollTop - list.clientHeight;
    if (loadNewer && distance < EARLIER_AUTO_LOAD_PX) {
      nearBottomRef.current = false;
      loadNewer();
      return;
    }
    // 还停在恢复的位置上时，正文没排好、暂时矮了一截也会到底，不是人滚过去的
    const held = Boolean(placeRef.current);
    if (distance <= 1 && !held) {
      pinReleasedRef.current = false;
      releaseWindow?.();
    }
    const nearBottom = !held && !pinReleasedRef.current && distance < 120;
    nearBottomRef.current = nearBottom;
    if (nearBottom) setPendingNewMessages(0);
    setShowJumpToBottom(distance > 320);
  }, [loadNewer, releaseWindow]);

  // 接上一页、换回房间或恢复位置后可能已经停在这一段的末尾，滚不动也就没有 scroll 事件：接着往下取。
  // 等这一帧的定位都做完再量。
  useEffect(() => {
    if (!loadNewer) return;
    const frame = requestAnimationFrame(() => {
      const list = messageListRef.current;
      if (!list?.clientHeight) return;
      if (list.scrollHeight - list.scrollTop - list.clientHeight < EARLIER_AUTO_LOAD_PX)
        handleMessageListScroll();
    });
    return () => cancelAnimationFrame(frame);
  }, [timeline, loadNewer, handleMessageListScroll]);

  // 读者在底部附近点「展开全文」：内容变高时不能被贴底逻辑拉到底，停在原处继续读。
  // 之后滚回底部时 handleMessageListScroll 会恢复贴底
  const releaseBottomPin = useCallback(() => {
    cancelAnimationFrame(bottomAnimationRef.current);
    bottomAnimationRef.current = 0;
    detachAnimationCancelRef.current?.();
    placeRef.current = undefined;
    pinReleasedRef.current = true;
    nearBottomRef.current = false;
  }, []);

  /** 跳转的高亮结束了，接着停在目标上 */
  const holdTarget = useCallback(
    (id: string) => {
      const list = messageListRef.current;
      if (!list || nearBottomRef.current) return;
      if (list.scrollHeight - list.scrollTop - list.clientHeight > 1) keepPlace(measurePlace(id));
    },
    [measurePlace, keepPlace],
  );

  // 进出分享会同时改变列表高度和消息换行。浏览器的滚动锚定可能先于
  // ResizeObserver 触发 scroll，所以在切换前判断是否贴底，布局完成后再恢复。
  function captureShareScroll(entering: boolean) {
    const origin = shareOriginRef.current;
    shareOriginRef.current = null;
    const list = messageListRef.current;
    if (!list) return;
    if (!loadNewer && list.scrollHeight - list.clientHeight - list.scrollTop <= 1) {
      return () => {
        if (list === messageListRef.current) scrollToBottom(false);
      };
    }

    // 即使只上翻了几行也保留正在读的那条，不能按新消息的 120px 阈值吸回底部。
    releaseBottomPin();
    const view = list.getBoundingClientRect();
    const { top } = view;
    const row = Array.from(messageScrollContentRef.current?.children ?? []).find(
      (child) => child.getBoundingClientRect().bottom > top,
    );
    if (!row) return;
    const id = row.getAttribute("data-message-id");
    const before = row.getBoundingClientRect();
    const offset = before.top - top;
    const bottom = before.bottom - top;
    const viewportHeight = list.clientHeight;
    // 分享栏会缩短视口，现在看得到的末尾可能放不下。先记住屏中文字，
    // 等布局完成后再判断能否保留下沿。
    const reading = offset < 0 ? captureReadingLine(row, view, viewportHeight) : undefined;
    return () => {
      if (list !== messageListRef.current || !row.isConnected) return;
      const after = row.getBoundingClientRect();
      const reflowed = offset < 0 && before.height !== after.height;
      let target = offset;
      // 两次视口中央可能是不同的句子。分享期间位置和布局都没变时，
      // 直接回到原偏移，避免每进出一次就多移动一行。
      if (
        !entering &&
        origin?.id === id &&
        origin.sharedHeight === before.height &&
        origin.height === after.height &&
        Math.abs(origin.sharedOffset - offset) <= 1
      ) {
        target = origin.offset;
      } else if (reflowed) {
        // 一行以内的小变化沿用原位置。多行重排或整条将移出视口时，
        // 优先保住两边都可见的末段，否则跟随正在读的那一行。
        const body = row.querySelector(".message-body") ?? row;
        const lineHeight = parseFloat(getComputedStyle(body).lineHeight) || 0;
        if (Math.abs(after.height - before.height) > lineHeight || offset + after.height <= 0) {
          const line = reading && body.contains(reading.node) && reading.measure();
          // 浏览器量不到文字时，原本可见的下沿比整条消息的阅读比例更可靠。
          if (bottom <= viewportHeight && (bottom <= list.clientHeight || !line)) {
            target = Math.min(0, bottom - after.height);
          } else if (
            reading &&
            line &&
            line.height > 0 &&
            line.top >= after.top &&
            line.bottom <= after.bottom
          ) {
            target = reading.offset - (line.top - after.top);
          } else {
            target = (offset / before.height) * after.height;
          }
        }
      }
      if (entering && id && reflowed) {
        shareOriginRef.current = {
          id,
          offset,
          height: before.height,
          sharedOffset: target,
          sharedHeight: after.height,
        };
      }
      const delta = after.top - list.getBoundingClientRect().top - target;
      if (Math.abs(delta) > 1) list.scrollTo({ top: list.scrollTop + delta, behavior: "instant" });
    };
  }

  const jumpToLatest = useCallback(() => {
    setPendingNewMessages(0);
    if (loadNewer) {
      returnToLatest();
      return;
    }
    releaseWindow?.();
    scrollToBottom(true);
  }, [scrollToBottom, releaseWindow, loadNewer, returnToLatest]);

  // 消息内容异步变高（懒加载的 Markdown 渲染、图片等）时，若用户本就在底部附近则保持贴底。
  // 列表自己变矮也一样：输入框上方的胶囊冒出来、换行，输入框打字变高，最后一条不能被压到下面看不见。
  // 不在底部时不动 scrollTop，正在读的位置原地不动（列表从下往上变矮，上面看的那段不受影响）；
  // 刚切回来、刚跳转过去的停在那一行上，直到人自己滚动。
  // 内容节点在 shadow root 中经 portal 挂载，比首次 commit 晚一拍，因此用 state 驱动附着时机
  useEffect(() => {
    const list = messageListRef.current;
    if (!list || !scrollContentElement || typeof ResizeObserver === "undefined") return;
    let previousHeight = list.clientHeight;
    let previousWidth = list.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const height = list.clientHeight;
      const grew = height > previousHeight;
      previousHeight = height;
      if (bottomAnimationRef.current || !height) return;
      if (placeRef.current && list.clientWidth !== previousWidth) {
        // 列表变宽变窄会重新换行：正看着一条的中间时，它的上沿离多远已经不作数了
        keepPlace(placeRef.current);
      }
      previousWidth = list.clientWidth;
      const distance = list.scrollHeight - list.scrollTop - height;
      if (!nearBottomRef.current && placeRef.current) {
        holdRow(placeRef.current);
      } else if (!nearBottomRef.current) {
        // 收起过程后可能已回到底部，但 scrollTop 没变，不会触发 scroll。
        // 只在真正贴底时恢复跟随，不能把仍在上方阅读的人拉走。
        if (distance <= 1) handleMessageListScroll();
      } else if (distance > 1) {
        // 「回到底部」收起后，如果只是列表多露了几行，就保留键盘或鼠标所在的位置。
        // 正文同时变高、或输入框挤小列表时，仍按原来的贴底策略处理。
        if (grew && !entries.some((entry) => entry.target === scrollContentElement)) return;
        list.scrollTo({ top: list.scrollHeight, behavior: "instant" });
      }
    });
    observer.observe(scrollContentElement);
    observer.observe(list);
    // 在输入框里打字不会滚动列表
    const stopForKey = (event: KeyboardEvent) => {
      if (!isTypingTarget(event.target)) releasePlace();
    };
    list.addEventListener("wheel", releasePlace, { passive: true });
    list.addEventListener("touchstart", releasePlace, { passive: true });
    list.addEventListener("pointerdown", releasePlace);
    document.addEventListener("keydown", stopForKey);
    return () => {
      observer.disconnect();
      list.removeEventListener("wheel", releasePlace);
      list.removeEventListener("touchstart", releasePlace);
      list.removeEventListener("pointerdown", releasePlace);
      document.removeEventListener("keydown", stopForKey);
    };
  }, [scrollContentElement, handleMessageListScroll, holdRow, keepPlace, releasePlace]);

  return {
    pendingNewMessages,
    setPendingNewMessages,
    // 下面还有没挂上的消息时，滚到这一段的底也不算到了最新
    showJumpToBottom: showJumpToBottom || Boolean(loadNewer),
    setShowJumpToBottom,
    shadowHost,
    setShadowHost,
    setScrollContentElement,
    messagesEndRef,
    messageScrollContentRef,
    bottomAnimationRef,
    detachAnimationCancelRef,
    messageListRef,
    nearBottomRef,
    messageCountRef,
    captureScrollAnchor,
    rowsInView,
    currentPlace,
    holdTarget,
    releasePlace,
    captureShareScroll,
    scrollToBottom,
    handleMessageListScroll,
    releaseBottomPin,
    releaseWindow,
    jumpToLatest,
    restoreRoomScroll,
  };
}

export type MessageScroll = ReturnType<typeof useMessageScroll>;

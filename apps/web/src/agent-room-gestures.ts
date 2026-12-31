import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { wheelZoomFactor } from "./attachments";

type Point = { clientX: number; clientY: number };
type Anchor = { house: HTMLElement; x: number; y: number; to: Point };

/**
 * 可平移时的视口最小保留量：用户能把被悬浮对话挡住的任意工位拖到右侧或上方，
 * 同时边界处始终留住至少 KEEP.x × KEEP.y 的房间，不会把房间拖出屏幕找不回来。
 */
export const PAN_KEEP = { x: 200, y: 180 };
const DRAG_THRESHOLD = 5;

export function panPadding(width: number, height: number, pannable: boolean) {
  if (!pannable || !(width > 0) || !(height > 0)) return { x: 0, y: 0 };
  return {
    x: Math.max(0, Math.round(width - PAN_KEEP.x)),
    y: Math.max(0, Math.round(height - PAN_KEEP.y)),
  };
}

// 按钮缩放和键盘定位以未被工具栏遮挡的区域为准。指针手势仍按整张场景的实际落点定位。
export function roomFrame(area: HTMLElement) {
  const frame = area.parentElement?.querySelector<HTMLElement>(".office-viewfinder");
  return frame?.clientWidth ? frame : area;
}

/** 取景框、屏幕（矮屏和小窗口上是外层的滚动容器）有多大，输入栏长高后盖住了多少 */
export function screenOf(area: HTMLElement) {
  const outer = area.closest("#root");
  const { clientWidth, clientHeight } = roomFrame(area);
  return {
    frame: { width: clientWidth, height: clientHeight },
    width: outer?.clientWidth || window.innerWidth,
    height: outer?.clientHeight || window.innerHeight,
    covered: area.querySelector<HTMLElement>(".office-clearance")?.offsetHeight ?? 0,
  };
}

/**
 * 取景框里看得见的一块。矮屏和缩小的窗口由外层滚动，取景框会有一截在屏幕外；
 * 选着工位时输入栏长高，还会盖住下面一截。露出来的放不下 size 时按整个取景框算，再靠外层滚过去。
 */
export function visibleFrame(
  area: HTMLElement,
  size = { width: 0, height: 0 },
  screen = screenOf(area),
) {
  const { frame } = screen;
  const { left, top } = roomFrame(area).getBoundingClientRect();
  const clip = (start: number, end: number, limit: number, needed: number) => {
    const from = Math.max(start, 0);
    const to = Math.min(end, limit);
    return to - from < needed + 8 ? { start, end } : { start: from, end: to };
  };
  return {
    x: clip(left, left + frame.width, screen.width, size.width),
    y: clip(top, top + frame.height - screen.covered, screen.height, size.height),
  };
}

function pinchPoint(event: TouchEvent, area: HTMLElement) {
  if (event.touches.length !== 2) return;
  const a = event.touches[0]!;
  const b = event.touches[1]!;
  if (!area.contains(a.target as Node) || !area.contains(b.target as Node)) return;
  const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  if (!distance) return;
  return {
    distance,
    clientX: (a.clientX + b.clientX) / 2,
    clientY: (a.clientY + b.clientY) / 2,
  };
}

// 锚点相对当前楼层的背景记录，不能用整个滚动区的百分比：
// 放大后楼层间距不变，窄屏的名单还会收回场景里。
function findAnchor(area: HTMLElement, from: Point, to = from): Anchor | undefined {
  const houses = area.querySelectorAll<HTMLElement>(".office-house");
  for (const [i, house] of houses.entries()) {
    const rect = house.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    let { clientX, clientY } = from;
    if (rect.bottom < clientY) {
      // 名单随放大收起。按触点对应的工位定位，列间空隙则定位到这层中央。
      const layout = house.closest(".office-layout");
      if (layout && clientY <= layout.getBoundingClientRect().bottom) {
        const row = area.ownerDocument
          .elementFromPoint(clientX, clientY)
          ?.closest(".office-station");
        const art = row && layout.contains(row) ? row.querySelector(".office-art") : null;
        const box = art?.getBoundingClientRect() ?? rect;
        clientX = box.left + box.width / 2;
        clientY = box.top + box.height / 2;
      } else if (i < houses.length - 1) continue;
    }
    return {
      house,
      x: (clientX - rect.left) / rect.width,
      // 指针可以落在上下留白。强行截到楼层边缘会在第一帧把整层拉到指针处。
      y: (clientY - rect.top) / rect.height,
      to: { clientX: to.clientX, clientY: to.clientY },
    };
  }
}

export function useRoomZoom(
  floor: RefObject<HTMLDivElement | null>,
  fitOverview: (area: HTMLElement) => void,
  query: string,
  large: boolean,
  fallback: boolean,
  minZoom = 0,
  scope = "",
) {
  // null 才是主动全景。连续缩放经过 0 档时仍由手势决定楼层和落点。
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  const [panned, setPanned] = useState(false);
  // 同一帧多次滚轮事件会在重新布局之前到达，按最新值累积。
  const requested = useRef(0);
  const anchor = useRef<Anchor | undefined>(undefined);
  const needsOverview = useRef(false);
  // 记录程序主动写入的滚动位置，用来区分异步 scroll 事件和用户手动平移。
  const expectedScroll = useRef<{ left: number; top: number } | undefined>(undefined);
  const recordScroll = useCallback((area: HTMLElement) => {
    expectedScroll.current = { left: area.scrollLeft, top: area.scrollTop };
  }, []);
  const isExpectedScroll = useCallback((area: HTMLElement) => {
    const expected = expectedScroll.current;
    return Boolean(
      expected &&
      Math.abs(area.scrollLeft - expected.left) <= 1.5 &&
      Math.abs(area.scrollTop - expected.top) <= 1.5,
    );
  }, []);
  const markPanned = useCallback(() => {
    expectedScroll.current = undefined;
    setPanned(true);
  }, []);
  const restorePanned = useCallback(
    (area: HTMLElement, wasPanned: boolean) => {
      recordScroll(area);
      setPanned(wasPanned);
    },
    [recordScroll],
  );
  const resetZoom = useCallback(() => {
    const area = floor.current;
    const wasOverview = requested.current === 0;
    requested.current = 0;
    anchor.current = undefined;
    needsOverview.current = !wasOverview;
    setPanned(false);
    setManualZoom(null);
    if (area && wasOverview) {
      fitOverview(area);
      recordScroll(area);
    }
  }, [floor, fitOverview, recordScroll]);
  const changeZoom = useCallback(
    (step: number, from?: Point, to = from, origin?: Anchor) => {
      const area = floor.current;
      if (!area || !Number.isFinite(step)) return;
      // 等幅捏合往返的浮点尾差不应占掉下一次按钮点击。
      const nearest = Math.round(step) || 0;
      const next = Math.max(minZoom, Math.min(Math.abs(step - nearest) < 1e-9 ? nearest : step, 3));
      if (next === requested.current) {
        if (next && from && to) {
          area.scrollLeft += from.clientX - to.clientX;
          area.scrollTop += from.clientY - to.clientY;
          recordScroll(area);
        }
        return;
      }
      if (from) {
        anchor.current = origin ?? findAnchor(area, from, to);
      } else {
        const frame = roomFrame(area);
        const rect = frame.getBoundingClientRect();
        const target = findAnchor(area, {
          clientX: rect.left + frame.clientWidth / 2,
          clientY: rect.top + frame.clientHeight / 2,
        });
        // 竖屏全景下方还有名单，视口中点可能落在沙发甚至某一行姓名上。
        // 只有按钮放大时取当前楼层的中心，捏合仍保留指下的工位。
        anchor.current =
          target && next > 0 && area.closest('.agent-room[data-directory="true"]')
            ? { ...target, x: 0.5, y: 0.5 }
            : target;
      }
      needsOverview.current = false;
      requested.current = next;
      setManualZoom(next);
    },
    [floor, minZoom, recordScroll],
  );

  useLayoutEffect(resetZoom, [resetZoom, query, large, fallback, scope]);
  useLayoutEffect(() => {
    if (requested.current < minZoom) resetZoom();
  }, [minZoom, resetZoom]);
  useLayoutEffect(() => {
    const area = floor.current;
    const target = anchor.current;
    const levels = area?.querySelector<HTMLElement>(".office-levels");
    levels?.style.removeProperty("--room-pan-x");
    levels?.style.removeProperty("--room-pan-y");
    if (!area) return;
    if (needsOverview.current && manualZoom === null) {
      needsOverview.current = false;
      fitOverview(area);
      recordScroll(area);
      return;
    }
    if (!target || !target.house.isConnected) return;
    anchor.current = undefined;
    const rect = target.house.getBoundingClientRect();
    const dx = rect.left + target.x * rect.width - target.to.clientX;
    const dy = rect.top + target.y * rect.height - target.to.clientY;
    area.scrollLeft += dx;
    area.scrollTop += dy;
    recordScroll(area);
    // 画面比视口小时不能滚动，利用剩余留白对齐指针。
    if (levels && minZoom < 0) {
      const frame = roomFrame(area);
      const spareX = area.scrollWidth <= area.clientWidth && levels.offsetWidth < frame.clientWidth;
      const spareY =
        area.scrollHeight <= area.clientHeight && levels.offsetHeight < frame.clientHeight;
      if (spareX) levels.style.setProperty("--room-pan-x", -dx + "px");
      if (spareY) levels.style.setProperty("--room-pan-y", -dy + "px");
    }
  }, [manualZoom, floor, minZoom, fitOverview, recordScroll]);

  useLayoutEffect(() => {
    const area = floor.current;
    if (!area || fallback) return;
    const room = area.closest<HTMLElement>(".agent-room") ?? area;
    // 工具栏和对话也在房间里。只额外接管画面两侧由房间本身绘制的留白。
    const inScene = (event: Event) => event.target === room || area.contains(event.target as Node);
    let pinch: ReturnType<typeof pinchPoint>;
    let safariScale = 0;
    let origin: Anchor | undefined;
    let lastWheel = 0;
    function scale(factor: number, from: Point, to = from) {
      changeZoom(requested.current + Math.log(factor) / Math.log(1.4), from, to, origin);
    }
    const release = () => {
      origin = undefined;
    };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.defaultPrevented || !inScene(event)) {
        release();
        return;
      }
      event.preventDefault();
      if (safariScale || pinch || !event.deltaY) return;
      // Electron 把捏合送成一串 Ctrl+wheel，没有开始/结束事件。居中留白尚不能滚动时，
      // 每帧重取锚点会把鼠标下的工位换掉。保留同一串手势开始时的楼层坐标。
      const { clientX, clientY, timeStamp } = event;
      if (
        !origin?.house.isConnected ||
        timeStamp - lastWheel > 200 ||
        origin.to.clientX !== clientX ||
        origin.to.clientY !== clientY
      ) {
        origin = findAnchor(area, event);
      }
      lastWheel = timeStamp;
      scale(wheelZoomFactor(event), event);
    };
    function toggle(event: MouseEvent) {
      if (event.button !== 0 || !(event.target instanceof HTMLElement)) return;
      if (
        !event.target.matches(
          ".office-house, .office-floor, .office-canvas, .office-level, .office-levels",
        )
      )
        return;
      event.preventDefault();
      if (requested.current) resetZoom();
      else changeZoom(1, event);
    }
    const touch = (event: TouchEvent) => {
      const previous = pinch;
      pinch = pinchPoint(event, area);
      if (!pinch) {
        release();
        return;
      }
      event.preventDefault();
      // 名单刚收起时可能还没有足够的横向滚动空间。保留起点工位，只更新两指中点。
      if (!previous) {
        origin = findAnchor(area, pinch);
        return;
      }
      if (origin) origin.to = pinch;
      scale(pinch.distance / previous.distance, previous, pinch);
    };
    // Safari 触控板使用累计的 gesture.scale；触屏若同时发两类事件，优先用真实触点。
    const gesture = (event: Event) => {
      const e = event as MouseEvent & { scale: number };
      if (event.type === "gestureend") {
        if (safariScale) event.preventDefault();
        release();
        safariScale = 0;
        return;
      }
      if (!inScene(event)) return;
      event.preventDefault();
      if (!pinch && event.type === "gesturestart") origin = findAnchor(area, e);
      if (!pinch && safariScale && event.type === "gesturechange") scale(e.scale / safariScale, e);
      safariScale = e.scale;
    };
    const controller = new AbortController();
    const options = { passive: false, signal: controller.signal };
    room.addEventListener("wheel", wheel, options);
    room.addEventListener("pointerdown", release, options);
    room.addEventListener("keydown", release, options);
    area.addEventListener("dblclick", toggle, options);
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const)
      area.addEventListener(type, touch, options);
    for (const type of ["gesturestart", "gesturechange", "gestureend"])
      room.addEventListener(type, gesture, { ...options, capture: true });
    return () => controller.abort();
  }, [floor, changeZoom, resetZoom, fallback, query, large]);
  const zoom = manualZoom ?? 0;
  const autoFit = manualZoom === null && !panned;
  return {
    zoom,
    panned,
    autoFit,
    moved: !autoFit,
    changeZoom,
    resetZoom,
    markPanned,
    restorePanned,
    recordScroll,
    isExpectedScroll,
  };
}

/**
 * 3D 房间鼠标/触控笔拖拽平移：任意缩放档位都可拖拽调整位置，允许从工位上起手，
 * 移动超过阈值后进入拖拽并吞掉松手后的那一次误点击；拖到一半按 Esc 还原位置，失焦或窗口外松手自动结束。
 */
export function useRoomPan(
  floor: RefObject<HTMLDivElement | null>,
  pannable: boolean,
  panned: boolean,
  onPan: () => void,
  onCancel?: (area: HTMLElement, wasPanned: boolean) => void,
) {
  const [panning, setPanning] = useState(false);
  const stop = useRef<(() => void) | undefined>(undefined);
  const suppressClick = useRef<(() => void) | undefined>(undefined);
  const pannedRef = useRef(panned);
  pannedRef.current = panned;
  const onPanRef = useRef(onPan);
  onPanRef.current = onPan;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useLayoutEffect(() => {
    if (!pannable) stop.current?.();
  }, [pannable]);
  useLayoutEffect(
    () => () => {
      stop.current?.();
      suppressClick.current?.();
    },
    [],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!pannable || event.defaultPrevented) return;
      if (event.pointerType === "touch" || event.isPrimary === false) return;
      if (event.button !== 0 && event.button !== 1) return;
      const el = floor.current;
      if (!el) return;
      suppressClick.current?.();
      stop.current?.();
      if (event.button === 1) event.preventDefault();
      const { pointerId, clientX: startX, clientY: startY } = event;
      const startLeft = el.scrollLeft;
      const startTop = el.scrollTop;
      const wasPanned = pannedRef.current;
      let moved = false;
      const drag = new AbortController();
      const { signal } = drag;

      const blockNextClick = () => {
        const swallow = (clickEvent: Event) => {
          clickEvent.preventDefault();
          clickEvent.stopPropagation();
          clear();
        };
        const timer = window.setTimeout(() => clear(), 400);
        const clear = () => {
          window.clearTimeout(timer);
          el.removeEventListener("click", swallow, true);
          if (suppressClick.current === clear) suppressClick.current = undefined;
        };
        el.addEventListener("click", swallow, true);
        suppressClick.current = clear;
      };

      const end = (restore = false) => {
        if (signal.aborted) return;
        drag.abort();
        stop.current = undefined;
        if (restore) {
          el.scrollLeft = startLeft;
          el.scrollTop = startTop;
          onCancelRef.current?.(el, wasPanned);
        }
        if (moved) {
          document.body.classList.remove("panning-room");
          setPanning(false);
          if (el.hasPointerCapture?.(pointerId)) {
            try {
              el.releasePointerCapture(pointerId);
            } catch {
              /* 节点已卸载或捕获已释放 */
            }
          }
          blockNextClick();
        }
      };
      stop.current = () => end(false);

      const move = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        if (!next.buttons) return end(false);
        const dx = next.clientX - startX;
        const dy = next.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
          moved = true;
          document.body.classList.add("panning-room");
          setPanning(true);
          try {
            el.setPointerCapture?.(pointerId);
          } catch {
            /* 合成事件不支持捕获 */
          }
          onPanRef.current();
        }
        el.scrollLeft = startLeft - dx;
        el.scrollTop = startTop - dy;
      };

      const release = (next: PointerEvent) => {
        if (next.pointerId === pointerId) end(false);
      };

      window.addEventListener("pointermove", move, { signal });
      window.addEventListener("pointerup", release, { signal });
      window.addEventListener("pointercancel", release, { signal });
      el.addEventListener("lostpointercapture", release, { signal });
      window.addEventListener("blur", () => end(false), { signal });
      window.addEventListener(
        "keydown",
        (key) => {
          if (!moved || key.key !== "Escape") return;
          key.preventDefault();
          key.stopPropagation();
          end(true);
        },
        { capture: true, signal },
      );
    },
    [floor, pannable],
  );

  return { panning, onPointerDown };
}

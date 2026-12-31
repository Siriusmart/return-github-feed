import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { wheelZoomFactor } from "./attachments";

type Point = { clientX: number; clientY: number };
type Anchor = { house: HTMLElement; x: number; y: number; to: Point };

// 按钮缩放和键盘定位以未被浮层遮挡的区域为准。指针手势仍按整张场景的实际落点定位。
export function roomFrame(area: HTMLElement) {
  // 对话停靠在左下角时，全景比取景框大，工位本来就不会被压住，按整张画面定位。
  if (area.closest(".agent-room[data-dock]:not([data-zoomed])")) return area;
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
) {
  // null 才是主动全景。连续缩放经过 0 档时仍由手势决定楼层和落点。
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  // 同一帧多次滚轮事件会在重新布局之前到达，按最新值累积。
  const requested = useRef(0);
  const anchor = useRef<Anchor | undefined>(undefined);
  const resetZoom = useCallback(() => {
    const area = floor.current;
    if (area && requested.current === 0) fitOverview(area);
    requested.current = 0;
    anchor.current = undefined;
    setManualZoom(null);
  }, [floor, fitOverview]);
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
      requested.current = next;
      setManualZoom(next);
    },
    [floor, minZoom],
  );

  useLayoutEffect(resetZoom, [resetZoom, query, large, fallback]);
  useLayoutEffect(() => {
    if (requested.current < minZoom) resetZoom();
  }, [minZoom, resetZoom]);
  useLayoutEffect(() => {
    const area = floor.current;
    const target = anchor.current;
    const levels = area?.querySelector<HTMLElement>(".office-levels");
    levels?.style.removeProperty("--room-pan-x");
    levels?.style.removeProperty("--room-pan-y");
    if (!area || !target || !target.house.isConnected) return;
    anchor.current = undefined;
    const rect = target.house.getBoundingClientRect();
    const dx = rect.left + target.x * rect.width - target.to.clientX;
    const dy = rect.top + target.y * rect.height - target.to.clientY;
    area.scrollLeft += dx;
    area.scrollTop += dy;
    // 画面比视口小时不能滚动，利用剩余留白对齐指针。
    if (levels && minZoom < 0) {
      const frame = roomFrame(area);
      const spareX = levels.offsetWidth < frame.clientWidth;
      const spareY = levels.offsetHeight < frame.clientHeight;
      if (spareX) levels.style.setProperty("--room-pan-x", -dx + "px");
      if (spareY) levels.style.setProperty("--room-pan-y", -dy + "px");
    }
  }, [manualZoom, floor, minZoom]);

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
      if (!event.target.matches(".office-house, .office-floor, .office-level, .office-levels"))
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
  return { zoom: manualZoom ?? 0, autoFit: manualZoom === null, changeZoom, resetZoom };
}

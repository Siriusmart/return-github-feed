import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { wheelZoomFactor } from "./attachments";

type Point = { clientX: number; clientY: number };
type Anchor = { house: HTMLElement; x: number; y: number; to: Point };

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
function findAnchor(area: HTMLElement, from: Point, to: Point): Anchor | undefined {
  const houses = area.querySelectorAll<HTMLElement>(".office-house");
  for (const [i, house] of houses.entries()) {
    const rect = house.getBoundingClientRect();
    if (i < houses.length - 1 && rect.bottom < from.clientY) continue;
    if (!rect.width || !rect.height) return;
    return {
      house,
      x: (from.clientX - rect.left) / rect.width,
      y: Math.max(0, Math.min(1, (from.clientY - rect.top) / rect.height)),
      to,
    };
  }
}

export function useRoomZoom(
  floor: RefObject<HTMLDivElement | null>,
  fitOverview: (area: HTMLElement) => void,
  query: string,
  large: boolean,
  fallback: boolean,
) {
  const [zoom, setZoom] = useState(0);
  // 同一帧多次滚轮事件会在重新布局之前到达，按最新值累积。
  const requested = useRef(0);
  const anchor = useRef<Anchor | undefined>(undefined);
  const changeZoom = useCallback(
    (step: number, from?: Point, to = from) => {
      const area = floor.current;
      if (!area || !Number.isFinite(step)) return;
      const next = Math.max(0, Math.min(step, 3));
      if (!next) {
        anchor.current = undefined;
        if (requested.current === 0 && !from) fitOverview(area);
      } else if (next === requested.current) {
        if (from && to) {
          area.scrollLeft += from.clientX - to.clientX;
          area.scrollTop += from.clientY - to.clientY;
        }
        return;
      } else {
        const rect = area.getBoundingClientRect();
        const point = from ?? {
          clientX: rect.left + area.clientWidth / 2,
          clientY: rect.top + area.clientHeight / 2,
        };
        anchor.current = findAnchor(area, point, to ?? point);
      }
      requested.current = next;
      setZoom(next);
    },
    [floor, fitOverview],
  );

  useLayoutEffect(() => {
    requested.current = 0;
    anchor.current = undefined;
    setZoom(0);
  }, [query, large, fallback]);
  useLayoutEffect(() => {
    const area = floor.current;
    const target = anchor.current;
    if (!area || !target || !target.house.isConnected) return;
    anchor.current = undefined;
    const rect = target.house.getBoundingClientRect();
    area.scrollLeft += rect.left + target.x * rect.width - target.to.clientX;
    area.scrollTop += rect.top + target.y * rect.height - target.to.clientY;
  }, [zoom, floor]);

  useLayoutEffect(() => {
    const area = floor.current;
    if (!area || fallback) return;
    let pinch: ReturnType<typeof pinchPoint>;
    let safariScale = 0;
    // 原来的四个按钮档之间连续缩放。只在场景里接管捏合，普通滚轮和单指沿用原生滚动。
    function scale(factor: number, from: Point, to = from) {
      changeZoom(requested.current + Math.log(factor) / Math.log(1.4), from, to);
    }
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey || event.defaultPrevented) return;
      event.preventDefault();
      if (!safariScale && !pinch) scale(wheelZoomFactor(event), event);
    }
    function toggle(event: MouseEvent) {
      if (event.button !== 0 || !(event.target instanceof HTMLElement)) return;
      if (!event.target.matches(".office-house, .office-floor, .office-level, .office-levels"))
        return;
      event.preventDefault();
      changeZoom(requested.current ? 0 : 1, event);
    }
    const touch = (event: TouchEvent) => {
      const previous = pinch;
      pinch = pinchPoint(event, area);
      if (!pinch) return;
      event.preventDefault();
      if (previous) scale(pinch.distance / previous.distance, previous, pinch);
    };
    // Safari 触控板使用累计的 gesture.scale；触屏若同时发两类事件，优先用真实触点。
    const gesture = (event: Event) => {
      const e = event as MouseEvent & { scale: number };
      event.preventDefault();
      if (event.type === "gestureend") {
        safariScale = 0;
        return;
      }
      if (!pinch && safariScale && event.type === "gesturechange") scale(e.scale / safariScale, e);
      safariScale = e.scale;
    };
    const controller = new AbortController();
    const options = { passive: false, signal: controller.signal };
    area.addEventListener("wheel", wheel, options);
    area.addEventListener("dblclick", toggle, options);
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const)
      area.addEventListener(type, touch, options);
    for (const type of ["gesturestart", "gesturechange", "gestureend"])
      area.addEventListener(type, gesture, options);
    return () => controller.abort();
  }, [floor, changeZoom, fallback, query, large]);
  return { zoom, changeZoom };
}

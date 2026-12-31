import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { t } from "./i18n";
import { Tooltip } from "./tooltip";

/**
 * 悬浮对话窗口能拖到的范围。右侧只为浮在最右的工具条和间距留位，允许窗口盖住底层的 3D 房间；
 * 上方留出筛选和提醒那一行。最矮时仍放得下标题、一条发言和一行草稿。样式表里的 --dock-w / --dock-h 用同一组数。
 */
export const DOCK_LIMITS = { minWidth: 360, minHeight: 240, besideWidth: 88, aboveHeight: 62 };
const sizeKey = "superhive.studio.chat.size";
const STEP = 24;

type Size = { width?: number; height?: number };
function savedSize(): Size {
  try {
    const value = JSON.parse(localStorage.getItem(sizeKey) ?? "{}") as Size;
    const valid = (n: unknown) => (typeof n === "number" && n > 0 && n < 1e5 ? n : undefined);
    return { width: valid(value?.width), height: valid(value?.height) };
  } catch {
    return {};
  }
}

/** 输入框和对话是两棵子树，把尺寸写在共同的祖先上，拖动时不经过 React。 */
function applySize(dock: Element, size: Size) {
  const main = dock.closest<HTMLElement>(".chat-main") ?? dock.closest<HTMLElement>(".agent-room");
  for (const axis of ["width", "height"] as const) {
    const value = size[axis];
    if (value) main?.style.setProperty(`--dock-${axis}`, `${Math.round(value)}px`);
    else main?.style.removeProperty(`--dock-${axis}`);
  }
}

/** 收起时没有把手，窗口宽度也要用上次调好的。 */
export function restoreDockSize(dock: Element) {
  applySize(dock, savedSize());
}

/** 窗口上边、右边和右上角的把手。拖动或用方向键调整，双击恢复默认，尺寸记在本机。 */
export function DockGrips() {
  const corner = useRef<HTMLSpanElement>(null);
  const size = useRef<Size>(undefined);
  size.current ??= savedSize();
  const [box, setBox] = useState({ width: 0, height: 0, maxWidth: 0, maxHeight: 0 });
  const stop = useRef<(() => void) | undefined>(undefined);
  // 拖到一半窗口可能被收起，或变窄后换成弹窗，把手收不到松开事件。
  useLayoutEffect(() => () => stop.current?.(), []);
  const parts = () => {
    const dock = corner.current?.closest<HTMLElement>(".office-dock");
    const room = dock?.closest<HTMLElement>(".agent-room");
    if (!dock || !room) return;
    const { width, height } = dock.getBoundingClientRect();
    const maxWidth = Math.max(DOCK_LIMITS.minWidth, room.clientWidth - DOCK_LIMITS.besideWidth);
    const maxHeight = Math.max(DOCK_LIMITS.minHeight, room.clientHeight - DOCK_LIMITS.aboveHeight);
    return { dock, width, height, maxWidth, maxHeight };
  };
  useLayoutEffect(() => {
    const dock = corner.current?.closest<HTMLElement>(".office-dock");
    if (!dock) return;
    const measure = () => {
      const now = parts();
      if (!now) return;
      const { width, height, maxWidth, maxHeight } = now;
      setBox({ width: Math.round(width), height: Math.round(height), maxWidth, maxHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  function change(next: Size) {
    const now = parts();
    if (!now) return;
    if (next.width) next.width = Math.max(DOCK_LIMITS.minWidth, Math.min(next.width, now.maxWidth));
    if (next.height)
      next.height = Math.max(DOCK_LIMITS.minHeight, Math.min(next.height, now.maxHeight));
    size.current = { ...size.current, ...next };
    applySize(now.dock, size.current);
  }
  function save() {
    try {
      localStorage.setItem(sizeKey, JSON.stringify(size.current));
    } catch {
      /* 私密模式仍可调整 */
    }
  }
  function start(event: ReactPointerEvent<HTMLElement>) {
    const now = parts();
    if (!now || event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault();
    stop.current?.();
    const handle = event.currentTarget;
    const edge = handle.dataset.edge;
    const { pointerId, clientX, clientY } = event;
    const before = { ...size.current };
    const drag = new AbortController();
    const { signal } = drag;
    const end = () => {
      if (signal.aborted) return;
      drag.abort();
      stop.current = undefined;
      document.body.classList.remove("resizing-dock");
      save();
    };
    stop.current = end;
    handle.setPointerCapture(pointerId);
    document.body.classList.add("resizing-dock");
    handle.addEventListener(
      "pointermove",
      (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        // 在浏览器外松手时可能收不到松开事件，回来后没按着就不再跟着鼠标变。
        if (!next.buttons) return end();
        change({
          ...(edge !== "top" ? { width: now.width + next.clientX - clientX } : {}),
          ...(edge !== "right" ? { height: now.height - next.clientY + clientY } : {}),
        });
      },
      { signal },
    );
    const release = (next: PointerEvent) => {
      if (next.pointerId === pointerId) end();
    };
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
      handle.addEventListener(type, release, { signal });
    window.addEventListener("blur", end, { signal });
    // 拖动时按 Esc 是放弃这次调整，不收起窗口。
    window.addEventListener(
      "keydown",
      (key) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopPropagation();
        size.current = before;
        applySize(now.dock, before);
        end();
      },
      { capture: true, signal },
    );
  }
  function nudge(event: KeyboardEvent<HTMLElement>) {
    const wide = event.currentTarget.dataset.edge === "right";
    const steps: Record<string, number> = wide
      ? { ArrowRight: STEP, ArrowLeft: -STEP }
      : { ArrowUp: STEP, ArrowDown: -STEP };
    const step = steps[event.key];
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    change(wide ? { width: box.width + step } : { height: box.height + step });
    save();
  }
  function reset() {
    size.current = {};
    if (corner.current) applySize(corner.current, {});
    save();
  }
  const hint = t("拖动调整大小，双击恢复默认");
  const shared = { className: "office-dock-grip", onPointerDown: start, onDoubleClick: reset };
  return (
    <>
      <Tooltip content={hint}>
        <span
          {...shared}
          data-edge="top"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("调整对话窗口高度")}
          aria-valuenow={box.height}
          aria-valuemin={DOCK_LIMITS.minHeight}
          aria-valuemax={box.maxHeight}
          tabIndex={0}
          onKeyDown={nudge}
        />
      </Tooltip>
      <Tooltip content={hint}>
        <span
          {...shared}
          data-edge="right"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("调整对话窗口宽度")}
          aria-valuenow={box.width}
          aria-valuemin={DOCK_LIMITS.minWidth}
          aria-valuemax={box.maxWidth}
          tabIndex={0}
          onKeyDown={nudge}
        />
      </Tooltip>
      {/* 斜着拖同时改宽高。键盘用上面两条边。 */}
      <span {...shared} ref={corner} data-edge="corner" aria-hidden="true" />
    </>
  );
}

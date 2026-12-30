import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import { Tooltip } from "./tooltip";
import { animateLayout } from "./ui-utils";

/** 房间栏默认 260px、可往窄拖到 220px（底栏工具放不下时自动收进「更多」弹层）；成员栏默认即最小宽度 */
export const PANEL_LIMITS = {
  rooms: { min: 220, max: 480, default: 260, key: "superhive.rooms-width" },
  members: { min: 268, max: 560, key: "superhive.members-width" },
  // 停靠在对话旁边的文件预览：默认宽一些，Word、表格才看得清
  preview: { min: 360, max: 1600, default: 560, key: "superhive.preview-width" },
} as const;

export type ResizablePanel = keyof typeof PANEL_LIMITS;

/** 能拖过头收起的两侧栏；预览栏只能拖到最窄，收起靠它自己的 × */
export type CollapsiblePanel = Exclude<ResizablePanel, "preview">;

/**
 * 已经最窄还往边上拖，再多拖这么多像素就「松手收起」，拖回来就取消（rd-mini #1728）。
 * VS Code 的侧栏是越过最小宽度的一半（170 的一半，约 85px）；我们的最小宽度大（260、268），按一半要多拖 130～134px，
 * 太远；推到最窄时手一般会多带出二三十像素，80px 不会误收，又一下就能拖到
 */
export const COLLAPSE_OVERSHOOT = 80;

/** 对话区至少留这么宽：两侧都拖到很宽时，以对话区为准再收回 */
const CHAT_MIN_WIDTH = 420;

/** 手指按下后划过这么多像素才定方向：竖着划是滚动，横着拖才是调宽度 */
const TOUCH_SLOP = 6;

/** 窗口不宽于这个数时成员栏是抽屉、不占一列（同 shell.css 里成员栏的 max-width: 1100px） */
const MEMBERS_DRAWER_WIDTH = 1100;

/** 房间栏旁边那一列（成员栏）占的宽度：成员栏是抽屉的窄窗口、或者它被收起时是 0 */
function membersColumn(members: number, hidden: boolean, viewport: number): number {
  return hidden || viewport <= MEMBERS_DRAWER_WIDTH ? 0 : members;
}

/** 这个窗口里这一栏最多能多宽：给另一侧和对话区（至少 CHAT_MIN_WIDTH）留出位置后剩下的，再夹在最小、最大宽度之间 */
function roomFor(panel: ResizablePanel, viewport: number, other: number): number {
  const { min, max } = PANEL_LIMITS[panel];
  return Math.max(min, Math.min(max, viewport - other - CHAT_MIN_WIDTH));
}

function clampWidth(panel: ResizablePanel, width: number, other: number): number {
  const room = roomFor(panel, window.innerWidth, other);
  return Math.round(Math.max(PANEL_LIMITS[panel].min, Math.min(room, width)));
}

function defaultWidth(panel: ResizablePanel): number {
  const limits = PANEL_LIMITS[panel];
  return "default" in limits ? limits.default : limits.min;
}

function storedWidth(panel: ResizablePanel): number {
  const value = Number(localStorage.getItem(PANEL_LIMITS[panel].key));
  return Number.isFinite(value) && value > 0 ? value : defaultWidth(panel);
}

/**
 * 两侧栏和预览栏宽度：记在本机，下次打开沿用。
 * membersColumnHidden：右边那一列没有成员栏（收起了）——这时和成员栏是抽屉的窄窗口一样，房间栏拖宽不用给它让位置
 * （以前照减 320px：1024 宽的 iPad 上房间栏拖到 284px 就拖不动了，rd #12916）。
 * 返回的 rooms 是「现在这个窗口里放得下的宽度」：拖宽后窗口变窄（iPad 转竖屏）时按能放下的显示，记下的宽度不动，
 * 转回去还是拖的那个（rd-bee3 review 时发现的：横屏拖到 480 再转竖屏，对话区只剩 288px）
 */
export function usePanelWidths({
  membersColumnHidden = false,
}: { membersColumnHidden?: boolean } = {}) {
  const [widths, setWidths] = useState(() => ({
    rooms: storedWidth("rooms"),
    members: storedWidth("members"),
    preview: storedWidth("preview"),
  }));
  const [viewport, setViewport] = useState(() => window.innerWidth);
  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const resize = useCallback(
    (panel: ResizablePanel, width: number) => {
      setWidths((current) => {
        // 预览栏只给房间栏留出位置；成员栏常被收起，实际放不下时由布局（grid）再收窄
        const other =
          panel === "rooms"
            ? membersColumn(current.members, membersColumnHidden, window.innerWidth)
            : current.rooms;
        const next = clampWidth(panel, width, other);
        return next === current[panel] ? current : { ...current, [panel]: next };
      });
    },
    [membersColumnHidden],
  );
  /**
   * 拖过头收起时把这次拖动前记下的宽度放回去：拖到最窄那一路改过的不算，再展开还是原来那么宽。
   * 不再夹一遍：这本来就是记着的值，窗口窄时房间栏照旧按放得下的显示
   */
  const restore = useCallback((panel: ResizablePanel, width: number) => {
    setWidths((current) => (current[panel] === width ? current : { ...current, [panel]: width }));
  }, []);
  useEffect(() => {
    localStorage.setItem(PANEL_LIMITS.rooms.key, String(widths.rooms));
    localStorage.setItem(PANEL_LIMITS.members.key, String(widths.members));
    localStorage.setItem(PANEL_LIMITS.preview.key, String(widths.preview));
  }, [widths]);
  const shown = Math.min(
    widths.rooms,
    roomFor("rooms", viewport, membersColumn(widths.members, membersColumnHidden, viewport)),
  );
  return {
    widths: shown === widths.rooms ? widths : { ...widths, rooms: shown },
    resize,
    restore,
  };
}

/**
 * 侧栏边缘的拖拽手柄：按住左右拖改宽度，双击恢复默认；键盘聚焦后 ←/→ 每次 16px。
 * 左侧栏手柄在右边缘，右侧栏和预览栏手柄在左边缘。
 * 手指按下的（触屏上房间栏的把手有 26px 宽）：先划过 6px 再定方向，竖着划不改宽度、也不算在拖——
 * 想在边上滚列表、没对准落到把手上时，侧栏不会跟着手指忽宽忽窄；鼠标一动就跟手，和原来一样。
 * 传了 onCollapse 的（房间栏、成员栏）：到最窄后再往边上拖过 COLLAPSE_OVERSHOOT，分隔线变色、栏上蒙一层写「松开收起」，
 * 这时松手就收起；松手前拖回来、或者拖动被系统打断（pointercancel）都不收。键盘 ←/→ 只调宽度，不收起
 */
export function PanelResizer({
  panel,
  width,
  onResize,
  onCollapse,
}: {
  panel: ResizablePanel;
  width: number;
  onResize: (panel: ResizablePanel, width: number) => void;
  /**
   * 拖过头松手：收起这一栏（已经包在 animateLayout 里，这里只管改状态、记进 localStorage）。
   * widthBefore 是这次拖动前记下的宽度，收起时放回去，再展开还是那么宽
   */
  onCollapse?: (widthBefore: number) => void;
}) {
  const { min, max } = PANEL_LIMITS[panel];
  // 右侧栏往左拖是变宽
  const direction = panel === "rooms" ? 1 : -1;
  const [dragging, setDragging] = useState(false);
  const [collapsing, setCollapsing] = useState(false);
  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    // 预览栏可能被布局压得比记下的宽度窄，从看到的宽度开始拖，手感才对得上
    const shown = panel === "preview" ? handle.parentElement?.getBoundingClientRect().width : 0;
    const startWidth = shown ? Math.round(shown) : width;
    // 记下的宽度（房间栏在窄窗口里可能比看到的宽）：拖过头收起时放回去
    const widthBefore = storedWidth(panel);
    let armed = false;
    const arm = (next: boolean) => {
      if (next === armed) return;
      armed = next;
      setCollapsing(next);
    };
    const begin = () => {
      setDragging(true);
      document.body.classList.add("resizing-panel");
    };
    // 鼠标不等；手指等到方向定成横向，第一条 pointermove 里再开始
    let axis: "x" | "y" | undefined = event.pointerType === "touch" ? undefined : "x";
    if (axis === "x") begin();
    const move = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      if (axis === undefined) {
        const dy = moveEvent.clientY - startY;
        if (Math.abs(dx) < TOUCH_SLOP && Math.abs(dy) < TOUCH_SLOP) return;
        axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (axis === "x") begin();
      }
      if (axis === "y") return;
      const next = startWidth + dx * direction;
      onResize(panel, next);
      if (onCollapse) arm(next <= min - COLLAPSE_OVERSHOOT);
    };
    const end = (endEvent: PointerEvent) => {
      setDragging(false);
      document.body.classList.remove("resizing-panel");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      if (!armed || endEvent.type !== "pointerup" || !onCollapse) {
        arm(false);
        return;
      }
      armed = false;
      // 和顶栏「隐藏房间列表」「隐藏成员与白板」同一个动画；蒙层在动画里跟着这一栏一起滑走，不先闪回原样
      animateLayout(() => {
        setCollapsing(false);
        onCollapse(widthBefore);
      });
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
  return (
    <>
      <Tooltip
        content={
          onCollapse ? t("拖动调整宽度，拖到底收起，双击恢复默认") : t("拖动调整宽度，双击恢复默认")
        }
      >
        <div
          className={`panel-resizer ${panel}${dragging ? " dragging" : ""}${collapsing ? " collapse-armed" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={
            panel === "rooms"
              ? t("调整房间栏宽度")
              : panel === "members"
                ? t("调整成员栏宽度")
                : t("调整预览栏宽度")
          }
          aria-valuenow={width}
          aria-valuemin={min}
          aria-valuemax={max}
          tabIndex={0}
          onPointerDown={start}
          onDoubleClick={() => onResize(panel, defaultWidth(panel))}
          onKeyDown={(event) => {
            const step = { ArrowRight: 16, ArrowLeft: -16 }[event.key];
            if (step === undefined) return;
            event.preventDefault();
            onResize(panel, width + step * direction);
          }}
        />
      </Tooltip>
      {collapsing && (
        // 只是拖动时给眼睛看的：读屏从分隔线的说明里知道能拖到底收起
        <div className={`panel-collapse-hint ${panel}`} aria-hidden="true">
          <span className="panel-collapse-hint-label">
            <Icon name={panel === "rooms" ? "panel-left" : "panel-right"} size={15} />
            {t("松开收起")}
          </span>
        </div>
      )}
    </>
  );
}

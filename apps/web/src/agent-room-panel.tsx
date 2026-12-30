import { useLayoutEffect, type RefObject } from "react";
import { t } from "./i18n";
import { Tooltip } from "./tooltip";

/** 放在 AppDialog 的标题栏里。两侧都能拖，靠墙的面板也能往房间中间展开。 */
export function OutputPanelHandles() {
  return (["left", "right"] as const).map((edge) => (
    <Tooltip key={edge} content={t("拖动调整宽度，双击恢复默认")}>
      <span
        className="office-output-grip"
        data-edge={edge}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("拖动调整面板宽度")}
      />
    </Tooltip>
  ));
}

function dragHandle(event: MouseEvent) {
  const target = event.target;
  if (
    window.innerWidth <= 720 ||
    event.button !== 0 ||
    !(target instanceof Element) ||
    target.closest("button, a, input, select, textarea, [contenteditable]")
  )
    return;
  return target.closest<HTMLElement>(".office-output-grip, .app-dialog-header");
}

/** 只接管工位输出的标题和把手。关闭、焦点和正文选择仍由 AppDialog 管理。 */
export function useOutputPanel(dialog: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    let stop: (() => void) | undefined;
    const start = (event: PointerEvent) => {
      const handle = dragHandle(event);
      if (!handle || stop || event.isPrimary === false) return;
      event.preventDefault();
      const { pointerId, clientX, clientY } = event;
      const { left, top, width, right } = panel.getBoundingClientRect();
      const edge = handle.dataset.edge;
      handle.setPointerCapture(pointerId);
      const move = (next: PointerEvent) => {
        if (next.pointerId !== pointerId || window.innerWidth <= 720) return;
        const dx = next.clientX - clientX;
        const dy = next.clientY - clientY;
        let x = left + dx;
        if (edge) {
          // 调宽时固定另一边，和样式表的最小宽度与窗口留白一致。
          const fromLeft = edge === "left";
          const max = (fromLeft ? right : window.innerWidth - left) - 12;
          const size = Math.max(336, Math.min(max, width + (fromLeft ? -dx : dx)));
          x = fromLeft ? right - size : left;
          panel.style.setProperty("--office-width", size + "px");
        }
        panel.style.setProperty("--office-x", x + "px");
        panel.style.setProperty("--office-y", (edge ? top : top + dy) + "px");
        panel.dataset.moved = "";
      };
      const end = (next?: PointerEvent) => {
        if (next && next.pointerId !== pointerId) return;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        handle.removeEventListener("lostpointercapture", end);
        stop = undefined;
      };
      stop = end;
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
      handle.addEventListener("lostpointercapture", end);
    };
    const reset = (event: MouseEvent) => {
      if (!dragHandle(event)) return;
      delete panel.dataset.moved;
      for (const name of ["--office-x", "--office-y", "--office-width"]) {
        panel.style.removeProperty(name);
      }
    };
    panel.addEventListener("pointerdown", start);
    panel.addEventListener("dblclick", reset);
    return () => {
      stop?.();
      panel.removeEventListener("pointerdown", start);
      panel.removeEventListener("dblclick", reset);
    };
  }, [dialog]);
}

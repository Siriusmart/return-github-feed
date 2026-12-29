import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppDialog, trapTab } from "./app-dialog";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import { jumpAnchor } from "./use-message-timeline";
import type { SeenTarget } from "./attention-alerts";
import { useSeenOnScreen } from "./seen-on-screen";

/** 只展示定位到的那条消息。操作和权限跟随原消息实时更新，不复制一份问题或答案。 */
export function StudioMessageDialog({
  seq,
  decisionId,
  onClose,
  children,
  seenTargets,
  onSeenOnScreen,
}: {
  seq: number;
  decisionId: string | undefined;
  onClose: () => void;
  children: ReactNode;
  seenTargets: readonly SeenTarget[];
  onSeenOnScreen: ((keys: string[]) => void) | undefined;
}) {
  const body = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  useSeenOnScreen({ rootRef: body, targets: seenTargets, onSeen: onSeenOnScreen });
  useLayoutEffect(() => {
    const area = body.current;
    const anchor = area && jumpAnchor(area, decisionId);
    if (!area || !anchor) return;
    // 长委派中可能有多位 Agent。只滚动弹窗，焦点留在外壳，不能让回车直接放行。
    const align = () => {
      const rect = anchor.getBoundingClientRect();
      const bounds = area.getBoundingClientRect();
      if (rect.bottom > bounds.bottom || rect.top < bounds.top)
        area.scrollTop +=
          rect.top - bounds.top - Math.max(12, (area.clientHeight - rect.height) / 2);
    };
    align();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(align);
    const stop = () => observer.disconnect();
    observer.observe(area);
    if (anchor.parentElement) observer.observe(anchor.parentElement);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    const panel = dialog.current;
    for (const name of events) panel?.addEventListener(name, stop);
    return () => {
      stop();
      for (const name of events) panel?.removeEventListener(name, stop);
    };
  }, [decisionId]);
  // 回执、撤回或另一端处理可能移除刚操作的按钮。别让下一次按键落到背景。
  useEffect(() => {
    // 等菜单或预览交还焦点，再处理触发按钮也已消失的情况。
    // 禁用选项时浏览器可能先提交新 DOM，再异步把焦点退给 body。
    const active = document.activeElement;
    const panel = dialog.current;
    if (active === document.body || (active?.matches(":disabled") && panel?.contains(active)))
      panel?.focus({ preventScroll: true });
  });
  useEffect(
    () => () => {
      queueMicrotask(() => {
        if (document.activeElement === document.body)
          document
            .querySelector<HTMLElement>(".chat-panel[data-studio] .office-pulse")
            ?.focus({ preventScroll: true });
      });
    },
    [],
  );
  const title = t("消息 #{0}", { 0: seq });
  return createPortal(
    <AppDialog
      className="studio-message-dialog"
      bodyClassName="studio-message-body"
      dialogRef={dialog}
      bodyRef={body}
      size="sm"
      title={title}
      header={
        <>
          <Icon name="message" size={17} />
          <h2>{title}</h2>
        </>
      }
      onKeyDown={(event) => {
        if (!event.nativeEvent.isComposing && event.key === "Tab")
          trapTab(event, dialog.current, true, true);
      }}
      onClose={onClose}
    >
      {children}
    </AppDialog>,
    document.body,
  );
}

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { trapTab } from "./app-dialog";
import { Button } from "./button";
import { returnFocus } from "./focus-return";

interface ConfirmPopoverProps {
  /** 读屏名称，说明在确认什么 */
  ariaLabel: string;
  /** 可选标题，比如风险确认的主旨句 */
  title?: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** 气泡指向的控件：点它不算「点外面」；按 Esc、点「取消」或「确认」时焦点还给它（它还在页面上时） */
  anchorRef: RefObject<HTMLElement | null>;
  /** 危险操作：标题和确认按钮用警示色 */
  danger?: boolean;
  busy?: boolean;
}

const GAP = 8;
const EDGE = 8;
const WIDTH = 320;

type Position = { left: number; top: number; arrowLeft: number; below: boolean };

/** 默认在锚点正上方居中；上方放不下才改到下方；左右贴着窗口边收进来，小箭头始终指着锚点 */
function place(anchor: HTMLElement, popover: HTMLElement): Position {
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(WIDTH, window.innerWidth - EDGE * 2);
  const height = popover.offsetHeight;
  const center = rect.left + rect.width / 2;
  // 锚点比气泡窄（勾选框、小按钮）时箭头靠左对着它，气泡往右展开；锚点宽（整张选项卡）时居中
  const preferred = rect.width < width ? center - 22 : center - width / 2;
  const left = Math.max(EDGE, Math.min(preferred, window.innerWidth - width - EDGE));
  const below = rect.top - GAP - height < EDGE && window.innerHeight - rect.bottom > rect.top;
  return {
    left,
    top: below ? rect.bottom + GAP : rect.top - GAP - height,
    arrowLeft: Math.max(14, Math.min(center - left, width - 14)),
    below,
  };
}

/**
 * 通用的就地确认气泡：在触发它的控件上方弹一个轻量确认框（取消 / 确认），不占布局、不推动页面。
 * 渲染到 body（锚点在打开的 <dialog> 里时放进那个 dialog），按锚点位置定位，滚动、缩放时跟着走。
 * 位置算好、显示出来以后焦点落在「确认」上（还在 hidden 时 focus() 在 Chrome 里不生效，焦点会留在外面，
 * Esc 就落到外层弹窗上把整个弹窗关了）。Esc（不冒泡，不会顺带关掉外层弹窗）、点外面或点「取消」都算取消；
 * 按 Esc、点「取消」或「确认」时焦点先还给锚点，点外面的焦点留在点的地方。
 */
export function ConfirmPopover({
  ariaLabel,
  title,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  anchorRef,
  danger = false,
  busy = false,
}: ConfirmPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<Position>();
  const focused = useRef(false);

  // 先按实际高度算好位置再显示，避免先出现在错误位置再跳过去
  useLayoutEffect(() => {
    const update = () => {
      if (anchorRef.current && popoverRef.current) {
        setPosition(place(anchorRef.current, popoverRef.current));
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchorRef]);

  // 只在第一次显示出来时聚焦一次：之后滚动、缩放重算位置不再抢焦点。「确认」在忙（禁用）时落在「取消」上
  useEffect(() => {
    if (!position || focused.current) return;
    focused.current = true;
    const confirm = confirmButtonRef.current;
    (confirm && !confirm.disabled ? confirm : cancelButtonRef.current)?.focus({
      preventScroll: true,
    });
  }, [position]);

  /** 焦点还给锚点：气泡一收起，焦点不会掉到页面最外层 */
  const giveFocusBack = () => {
    const anchor = anchorRef.current;
    if (anchor?.isConnected) returnFocus(anchor);
  };
  const cancel = () => {
    giveFocusBack();
    onCancel();
  };

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (popoverRef.current?.contains(target) || anchorRef.current?.contains(target))) {
        return;
      }
      onCancel();
    };
    // 再点锚点时气泡仍然打开，焦点却已离开气泡。Tab 要回到气泡内，避免跳到外层表单。
    const anchor = anchorRef.current;
    const onAnchorKey = (event: KeyboardEvent) => {
      if (
        event.target !== anchor ||
        event.key !== "Tab" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const confirm = confirmButtonRef.current;
      (event.shiftKey && confirm && !confirm.disabled ? confirm : cancelButtonRef.current)?.focus();
    };
    anchor?.addEventListener("keydown", onAnchorKey);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      anchor?.removeEventListener("keydown", onAnchorKey);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [anchorRef, onCancel]);

  const portalTarget =
    (anchorRef.current?.closest("dialog[open]") as HTMLElement | null) ?? document.body;

  return createPortal(
    <div
      ref={popoverRef}
      className={`confirm-popover${position?.below ? " below" : ""}${danger ? " danger" : ""}`}
      role="dialog"
      aria-label={ariaLabel}
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        visibility: position ? "visible" : "hidden",
        ["--arrow-left" as string]: `${position?.arrowLeft ?? 0}px`,
      }}
      onKeyDown={(event) => {
        // 用 Enter 打开气泡后焦点移到了确认按钮，长按时不能顺带确认。
        if (event.key === "Enter" && event.repeat) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // 气泡渲染在外层弹窗之外，Tab 进入页面后再按 Esc 会误关整个弹窗。
        if (event.key === "Tab" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          trapTab(event, event.currentTarget, true);
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
    >
      {title ? <strong>{title}</strong> : null}
      <p>{message}</p>
      <div className="confirm-popover-actions dialog-actions">
        <Button ref={cancelButtonRef} size="sm" onClick={cancel}>
          {cancelLabel}
        </Button>
        <Button
          ref={confirmButtonRef}
          size="sm"
          variant={danger ? "danger" : "primary"}
          disabled={busy}
          onClick={() => {
            giveFocusBack();
            onConfirm();
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>,
    portalTarget,
  );
}

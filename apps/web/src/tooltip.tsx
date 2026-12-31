import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { isReturningFocus } from "./focus-return";
import { KeyCombo } from "./key-combo";
import { keyCombo } from "./shortcuts";
import { containsAcrossShadow } from "./ui-utils";

/** 提示里附带的一条快捷键：说明已经翻译好，按键按 SHORTCUTS 的写法 */
export type TooltipHint = { label: string; keys: string[] };

/** 鼠标停多久才出提示；刚关掉一个提示又移到相邻按钮上时立刻出，扫过一排按钮不用每个都等 */
export const TOOLTIP_DELAY = 450;
const TOOLTIP_SKIP_DELAY = 400;
/** 离视口边缘至少留这么多 */
const VIEWPORT_MARGIN = 8;
const GAP = 6;

let lastHiddenAt = -Infinity;
/**
 * 最近一个要出提示的元素。外层（整行、整个卡片）先开始等、鼠标随即移进里面的按钮时，
 * 外层到点不再出，免得先闪一下外层的提示再换成按钮的
 */
let lastRequested: HTMLElement | undefined;
/** 同一时间只显示一个提示：嵌套的触发元素（比如成员行里的设置按钮）出提示时收起外层的 */
let hideActive: (() => void) | undefined;

type TriggerProps = {
  ref?: Ref<HTMLElement>;
  role?: string;
  tabIndex?: number;
  "aria-label"?: string;
  "aria-describedby"?: string;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  "aria-description"?: string;
};

/** 能拿到键盘焦点的元素（包括 Pressable、Button 这类组件）：只有它们挂 aria-describedby 的隐藏说明 */
const FOCUSABLE_TAGS = new Set(["button", "a", "input", "select", "textarea", "summary"]);
const FOCUSABLE_ROLES = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemradio",
  "menuitemcheckbox",
  "option",
  "radio",
  "checkbox",
  "switch",
  "slider",
]);

function focusableTrigger(element: ReactElement<TriggerProps>): boolean {
  if (typeof element.type !== "string") return true;
  const { role, tabIndex } = element.props;
  return (
    FOCUSABLE_TAGS.has(element.type) ||
    (tabIndex !== undefined && tabIndex >= 0) ||
    (role !== undefined && FOCUSABLE_ROLES.has(role))
  );
}

/**
 * 文字真被截断（省略号、行数限制）了才算：inline 元素自己截不了，看它的父级。
 * 横向超出就算；纵向只看用了 line-clamp 的（行高和字形差一两像素不算截断）
 */
export function isTruncated(element: HTMLElement): boolean {
  const style = getComputedStyle(element);
  const box = style.display === "inline" && element.parentElement ? element.parentElement : element;
  if (box.scrollWidth > box.clientWidth + 1) return true;
  const clamp = getComputedStyle(box).getPropertyValue("-webkit-line-clamp");
  return Boolean(clamp) && clamp !== "none" && box.scrollHeight > box.clientHeight + 1;
}

/** 用键盘切过来的聚焦才出提示；鼠标点按钮带来的聚焦不出（不然点完按钮提示一直挂着） */
function focusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * 悬停 / 键盘聚焦时的提示，替代原生 title（网页里的原生元素一律不写 title，eslint 拦）：
 * 跟随明暗主题、有出现动画、不会出视口。包住一个元素，把事件挂到它身上，不加外层元素：
 *
 *   <Tooltip content={t("分享对话")} shortcut={["Mod", "S"]}><Pressable aria-label=…/></Tooltip>
 *   <Tooltip content={name} overflowOnly><span className="file-name">{name}</span></Tooltip>
 *   <Tooltip content={fullTime}><time dateTime=…>{relative}</time></Tooltip>
 *
 * - 只响应鼠标悬停（pointerType 为 mouse），停 450ms 才出，触屏点按不出；元素原来的指针、焦点、键盘事件照常先调用；
 * - 被截断的文字（文件名、路径、标题）加 overflowOnly：真被省略号截掉了才出，没截断的悬停不出，密集的列表不会到处冒提示；
 * - 名字靠元素自己的 aria-label；提示文字和名字不同（或带快捷键）时补一份说明给读屏：能拿到焦点的元素
 *   （按钮、链接、带 tabIndex 或交互 role 的）用 aria-describedby 指向旁边一份隐藏的说明；拿不到焦点的文字、
 *   徽标、时间、表格单元格直接写 aria-description（和原生 title 一样），旁边不多放元素——表格、列表里多一个
 *   span 不合法，也会打乱 :last-child 这类样式；
 * - Esc、点击、滚动、窗口失焦都会收起。
 */
export function Tooltip({
  title,
  content,
  shortcut,
  hints,
  overflowOnly = false,
  children,
}: {
  /**
   * 只剩图标的按钮：气泡第一行加粗写名字，content 退到下面一行当说明。名字已经在按钮的
   * aria-label 里，所以不进 aria-describedby，读屏不会念两遍
   */
  title?: string;
  content: ReactNode;
  /** 快捷键，按 SHORTCUTS 的写法，例如 ["Mod", "K"] */
  shortcut?: string[];
  /** 和这个入口相关、但不是「点开它」的快捷键，在说明下面一行一条（比如「Agent 任务」下面的 ⌘J） */
  hints?: TooltipHint[];
  /** 只在元素里的文字被截断时出（content 一般就是完整的文字） */
  overflowOnly?: boolean;
  children: ReactElement<TriggerProps>;
}) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const props = children.props;
  const focusable = focusableTrigger(children);
  const triggerRef = useRef<HTMLElement | null>(null);
  const childRef = props.ref;
  const ref = useCallback(
    (node: HTMLElement | null) => {
      triggerRef.current = node;
      if (typeof childRef === "function") childRef(node);
      else if (childRef) childRef.current = node;
    },
    [childRef],
  );
  // 提示只是把名字里已有的文字再写一遍（比如被截断的文件名）时不挂说明，读屏不会念两遍
  const [repeatsName, setRepeatsName] = useState(false);
  useLayoutEffect(() => {
    const element = triggerRef.current;
    if (overflowOnly) return;
    const text = typeof content === "string" ? content.trim() : "";
    const name = element?.getAttribute("aria-label") || element?.textContent || "";
    setRepeatsName(Boolean(text) && name.replace(/\s+/g, " ").includes(text));
  });

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setAnchor((current) => {
      if (current) lastHiddenAt = performance.now();
      return undefined;
    });
  }, []);

  const show = (element: HTMLElement, immediate: boolean) => {
    clearTimeout(timer.current);
    if (overflowOnly && !isTruncated(element)) return;
    // 触发元素不在这个页面里（桌面端盖在别人房间上的右下角那一列，见 corner-dock.tsx）：那一块只有提示那么大，
    // 气泡放不下，挂到本机页面上又会按那一块的坐标摆错地方。不出气泡，读屏的说明照旧挂着
    if (element.ownerDocument !== document) return;
    lastRequested = element;
    if (immediate || performance.now() - lastHiddenAt < TOOLTIP_SKIP_DELAY) {
      setAnchor(element);
      return;
    }
    timer.current = setTimeout(() => {
      if (lastRequested !== element && lastRequested && element.contains(lastRequested)) return;
      setAnchor(element);
    }, TOOLTIP_DELAY);
  };

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!anchor) return;
    if (hideActive !== hide) hideActive?.();
    hideActive = hide;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    // 只有提示挂着的那个元素跟着滚走了才收；对话流来新消息自己滚到底、别的面板刷新，不碰提示
    const hideIfAnchorScrolled = (event: Event) => {
      if (containsAcrossShadow(event.target, anchor)) hide();
    };
    window.addEventListener("scroll", hideIfAnchorScrolled, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("scroll", hideIfAnchorScrolled, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
      window.removeEventListener("keydown", onKey, true);
      if (hideActive === hide) hideActive = undefined;
    };
  }, [anchor, hide]);

  const hasContent = content !== undefined && content !== null && content !== "";
  if (!hasContent && !title) return children;

  // 提示文字就是元素的名字时不再挂说明，读屏不会念两遍。说明一直留着，读屏聚焦时就能念到，不用等气泡出来
  const describes =
    !overflowOnly &&
    (Boolean(shortcut?.length || hints?.length) ||
      (hasContent && content !== props["aria-label"] && !repeatsName));
  const descriptionText = describes
    ? [
        typeof content === "string" ? content : "",
        shortcut?.length ? `(${keyCombo(shortcut)})` : "",
        ...(hints ?? []).map((hint) => `${hint.label} (${keyCombo(hint.keys)})`),
      ]
        .filter(Boolean)
        .join(" ")
    : "";
  // 拿不到焦点的文字、徽标、时间、表格单元格：说明直接写进 aria-description（和原生 title 一样算描述），
  // 旁边不多放元素；按钮这类、或提示是一段排好版的内容时，照旧用隐藏的说明 + aria-describedby
  const inlineDescription =
    describes && !focusable && (typeof content === "string" || !hasContent)
      ? descriptionText
      : undefined;
  const describedBy = describes && inlineDescription === undefined ? id : undefined;

  const trigger = cloneElement(children, {
    ref,
    "aria-describedby":
      [props["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined,
    ...(inlineDescription ? { "aria-description": inlineDescription } : {}),
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      props.onPointerEnter?.(event);
      if (event.pointerType === "mouse") show(event.currentTarget, false);
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      props.onPointerLeave?.(event);
      hide();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      props.onPointerDown?.(event);
      hide();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      props.onFocus?.(event);
      if (!isReturningFocus(event.currentTarget) && focusVisible(event.currentTarget))
        show(event.currentTarget, true);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      props.onBlur?.(event);
      hide();
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      props.onKeyDown?.(event);
      // 回车、空格触发按钮后提示就没用了，会挡住刚打开的东西
      if (event.key === "Enter" || event.key === " ") hide();
    },
  });

  return (
    <>
      {trigger}
      {describedBy && (
        <span id={id} className="tooltip-description" hidden>
          {content}
          {shortcut?.length ? ` (${keyCombo(shortcut)})` : null}
          {hints?.map((hint) => ` ${hint.label} (${keyCombo(hint.keys)})`)}
        </span>
      )}
      {anchor && (
        <TooltipBubble anchor={anchor} title={title} shortcut={shortcut} hints={hints}>
          {hasContent ? content : null}
        </TooltipBubble>
      )}
    </>
  );
}

/**
 * 默认出在元素下方、水平居中；下方放不下翻到上方，左右贴边时往里收。
 * beside 给竖排的工具条用：出在左侧，不盖住下一个按钮；左边放不下仍按默认位置。
 */
export function tooltipPosition(
  anchor: { left: number; right: number; top: number; bottom: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  beside = false,
): { left: number; top: number; side: "top" | "bottom" | "left" } {
  const before = anchor.left - GAP - size.width;
  if (beside && before >= VIEWPORT_MARGIN) {
    const middle = (anchor.top + anchor.bottom - size.height) / 2;
    const lowest = viewport.height - size.height - VIEWPORT_MARGIN;
    const top = Math.max(VIEWPORT_MARGIN, Math.min(middle, lowest));
    return { left: before, top, side: "left" };
  }
  const center = (anchor.left + anchor.right) / 2;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(center - size.width / 2, viewport.width - size.width - VIEWPORT_MARGIN),
  );
  const below = anchor.bottom + GAP;
  if (below + size.height <= viewport.height - VIEWPORT_MARGIN || anchor.top < size.height + GAP) {
    return { left, top: below, side: "bottom" };
  }
  return { left, top: anchor.top - GAP - size.height, side: "top" };
}

/**
 * 提示挂在哪：一般挂在 body 上；触发元素在 showModal 打开的对话框（调用详情、上手引导）里时挂进对话框——
 * 模态对话框在浏览器的顶层（top layer），body 上的提示 z-index 再高也会被它盖住，看不见
 */
export function tooltipLayer(anchor: HTMLElement): HTMLElement {
  const dialog = anchor.closest("dialog");
  try {
    if (dialog?.matches(":modal")) return dialog;
  } catch {
    // 不认 :modal 的环境（老浏览器、jsdom）照旧挂 body
  }
  return document.body;
}

function TooltipBubble({
  anchor,
  title,
  shortcut,
  hints,
  children,
}: {
  anchor: HTMLElement;
  title?: string | undefined;
  shortcut?: string[] | undefined;
  hints?: TooltipHint[] | undefined;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<ReturnType<typeof tooltipPosition>>();

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    setPlacement(
      tooltipPosition(
        anchor.getBoundingClientRect(),
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
        Boolean(anchor.closest('[data-tooltip-side="left"]')),
      ),
    );
  }, [anchor]);

  const text = (
    <>
      <span className="tooltip-text">{children}</span>
      {shortcut?.length ? <KeyCombo keys={shortcut} className="tooltip-keys" /> : null}
    </>
  );
  const rows = Boolean(title) || Boolean(hints?.length);

  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className={["tooltip", rows && "with-hints", title && "with-title"].filter(Boolean).join(" ")}
      data-side={placement?.side}
      style={
        placement
          ? { left: placement.left, top: placement.top }
          : { left: 0, top: 0, visibility: "hidden" }
      }
    >
      {rows ? (
        <>
          {title && <span className="tooltip-title">{title}</span>}
          {(children !== null || Boolean(shortcut?.length)) && (
            <span className="tooltip-row">{text}</span>
          )}
          {hints?.map((hint) => (
            <span key={hint.label} className="tooltip-row">
              <span className="tooltip-text">{hint.label}</span>
              <KeyCombo keys={hint.keys} className="tooltip-keys" />
            </span>
          ))}
        </>
      ) : (
        text
      )}
    </div>,
    tooltipLayer(anchor),
  );
}

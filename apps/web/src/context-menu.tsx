import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Pressable } from "./pressable";
import { placePopover } from "./popover";
import { containsAcrossShadow } from "./ui-utils";

export type ContextMenuItem =
  | {
      label: string;
      /** 鼠标和触屏带上点击位置，键盘选择没有落点。 */
      onSelect: (click?: MouseEvent<HTMLButtonElement>) => void;
      disabled?: boolean;
      danger?: boolean;
      /** 右侧的说明 */
      hint?: string;
      /** 右侧的键盘快捷键；手指操作时不显示 */
      shortcut?: string;
    }
  | "separator";

export type ContextMenuState = {
  x: number;
  y: number;
  title?: string;
  items: ContextMenuItem[];
  /** 长菜单限制在窗口内，标题固定，只滚动选项。 */
  scrollable?: boolean;
  /** end：菜单右边对齐 x（从按钮弹出的下拉菜单靠右对齐按钮）；默认左边对齐 x */
  align?: "start" | "end";
  /** 菜单底边对齐 y，往上弹：按钮贴着窗口底部（输入框上方）时用；默认顶边对齐 y */
  above?: boolean;
  /**
   * 菜单挂着的那一块：右击的成员行 / 房间行 / 消息、「⋯」按钮。它所在的列表滚动了、或它从页面上没了，菜单才关；
   * 别处自己滚（对话流来了新消息滚到底）不关。没给时任何地方滚动都关
   */
  anchor?: HTMLElement;
  /** 从可切换的按钮打开时，同步展开状态，第二次点击由按钮自己关。 */
  onTriggerExpanded?: (open: boolean) => void;
  /** 右键打开后点空白关闭，也保留列表行的焦点。 */
  keepFocusOnBlank?: boolean;
  /** 列表滚动后，调用方可把焦点还给仍可见的内容。 */
  onReturnFocus?: (target: HTMLElement | undefined) => void;
};

/**
 * 右键位置：鼠标右键用指针位置；键盘（菜单键、Shift+F10）触发时坐标是 0，改用元素左下角。
 * 菜单挂在事件 currentTarget 上（绑了 onContextMenu 的那一行）
 */
export function contextMenuPoint(event: MouseEvent<HTMLElement>): {
  x: number;
  y: number;
  anchor: HTMLElement;
} {
  if (event.clientX !== 0 || event.clientY !== 0)
    return { x: event.clientX, y: event.clientY, anchor: event.currentTarget };
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: rect.left + 12, y: rect.bottom, anchor: event.currentTarget };
}

/** 从「⋯」这类按钮打开：菜单贴在按钮下方、右边对齐按钮 */
export function anchoredMenuPoint(anchor: HTMLElement): {
  x: number;
  y: number;
  align: "end";
  anchor: HTMLElement;
} {
  const rect = anchor.getBoundingClientRect();
  return { x: rect.right, y: rect.bottom + 4, align: "end", anchor };
}

/** 点到背景时别让 tabIndex=-1 的面板接走焦点。点了其他控件（含 shadow 内的输入框）则交给它。 */
export function isBlankPointerDown(event: PointerEvent): boolean {
  return (
    event.button === 0 &&
    !event
      .composedPath()
      .some(
        (node) =>
          node instanceof HTMLElement &&
          (node.tabIndex >= 0 ||
            node.isContentEditable ||
            node.matches(
              "label, button, input, textarea, select, a[href], [role=button], [draggable=true]",
            )),
      )
  );
}

/** 当前真正拿着焦点的元素：焦点在 shadow root 里时 document.activeElement 只是宿主 */
function deepActiveElement(): HTMLElement | undefined {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : undefined;
}

/** 菜单挂着的那一块上能聚焦的元素：它自己，或里面的第一个控件（房间行里的按钮、成员行里 role=button 的那一块） */
function focusTargetOf(anchor: HTMLElement | undefined): HTMLElement | undefined {
  if (!anchor) return undefined;
  if (anchor.tabIndex >= 0) return anchor;
  return (
    anchor.querySelector<HTMLElement>("[tabindex], button, a[href], input, select, textarea") ??
    undefined
  );
}

/**
 * 右键菜单：贴着指针弹出、不超出窗口；↑↓ 选择、Enter 执行、Esc 或点别处关闭。
 * 关掉时焦点还给打开前的元素（菜单项自己把焦点挪去别处的，比如引用后聚焦输入框，不抢回来）
 */
export function ContextMenu({ menu, onClose }: { menu: ContextMenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | undefined>(
    menu.onTriggerExpanded ? menu.anchor : undefined,
  );
  // 打开前没有焦点落在别处（鼠标右击不会聚焦那一行）就回到菜单挂着的那一行
  if (returnFocusRef.current === undefined)
    returnFocusRef.current = deepActiveElement() ?? focusTargetOf(menu.anchor);
  useEffect(() => {
    const menuElement = ref.current;
    return () => {
      const target = returnFocusRef.current;
      const active = document.activeElement;
      const stranded =
        !active || active === document.body || Boolean(menuElement?.contains(active));
      if (!stranded) return;
      if (menu.onReturnFocus) menu.onReturnFocus(target);
      else if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [menu.onReturnFocus]);
  // 挂着的那一行从页面上没了（成员被移出房间、那一行换了列表）：菜单说的就是它，关掉
  useEffect(() => {
    if (menu.anchor && !menu.anchor.isConnected) onClose();
  });
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });
  const actions = menu.items.filter((item) => item !== "separator");
  const [active, setActive] = useState(() => actions.findIndex((item) => !item.disabled));

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    if (menu.onTriggerExpanded && menu.anchor) {
      // 窗口下方空间不够时向上弹，不能盖住原来那个按钮。
      setPosition(
        placePopover(
          menu.anchor.getBoundingClientRect(),
          { width, height },
          { width: window.innerWidth, height: window.innerHeight },
          "start",
        ),
      );
      element.focus({ preventScroll: true });
      return;
    }
    setPosition({
      left: Math.max(
        4,
        Math.min(menu.align === "end" ? menu.x - width : menu.x, window.innerWidth - width - 4),
      ),
      top: Math.max(
        4,
        Math.min(menu.above ? menu.y - height : menu.y, window.innerHeight - height - 4),
      ),
    });
    element.focus({ preventScroll: true });
  }, [menu]);

  useLayoutEffect(() => {
    const notify = menu.onTriggerExpanded;
    if (!notify) return;
    notify(true);
    return () => notify(false);
  }, [menu.onTriggerExpanded]);

  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      // 消息在 shadow root 内，window 收到的 target 是宿主。不能在 click 前把按钮关掉又打开。
      if (menu.onTriggerExpanded && menu.anchor && event.composedPath().includes(menu.anchor))
        return;
      if ((menu.onTriggerExpanded || menu.keepFocusOnBlank) && isBlankPointerDown(event))
        event.preventDefault();
      onClose();
    };
    // 只有菜单挂着的那一行跟着滚走了才关；对话流来新消息自己滚到底、别的面板刷新，不碰菜单
    const closeIfAnchorScrolled = (event: Event) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      if (!menu.anchor || containsAcrossShadow(event.target, menu.anchor)) onClose();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("scroll", closeIfAnchorScrolled, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("scroll", closeIfAnchorScrolled, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [menu.anchor, menu.onTriggerExpanded, menu.keepFocusOnBlank, onClose]);

  const run = (index: number, click?: MouseEvent<HTMLButtonElement>) => {
    const item = actions[index];
    if (!item || item.disabled) return;
    onClose();
    item.onSelect(click);
  };
  const step = (direction: 1 | -1) => {
    if (!actions.some((item) => !item.disabled)) return;
    let next = active;
    do next = (next + direction + actions.length) % actions.length;
    while (actions[next]!.disabled);
    setActive(next);
    const list = itemsRef.current;
    if (list && list.scrollHeight > list.clientHeight) {
      const target = list.querySelectorAll<HTMLElement>('[role="menuitem"]')[next];
      target?.scrollIntoView({ block: "nearest" });
    }
  };

  let actionIndex = -1;
  const items = menu.items.map((item, index) => {
    if (item === "separator") {
      return <div key={`s${index}`} className="context-menu-separator" role="separator" />;
    }
    actionIndex += 1;
    const current = actionIndex;
    return (
      <Pressable
        key={item.label}
        role="menuitem"
        className={`context-menu-item${item.danger ? " danger" : ""}${current === active ? " active" : ""}`}
        disabled={item.disabled}
        tabIndex={-1}
        onPointerMove={(event) => {
          // 弹出或用方向键滚动时，菜单项也会进入静止指针下方。只有指针移动才接管键盘选择。
          if (!item.disabled && (event.movementX || event.movementY)) setActive(current);
        }}
        onClick={(event) => run(current, event)}
      >
        <span>{item.label}</span>
        {item.hint && <small>{item.hint}</small>}
        {item.shortcut && <small className="context-menu-shortcut">{item.shortcut}</small>}
      </Pressable>
    );
  });

  return createPortal(
    <div
      ref={ref}
      className={`context-menu${menu.scrollable ? " context-menu-scrollable" : ""}`}
      role="menu"
      aria-label={menu.title}
      tabIndex={-1}
      style={position}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") onClose();
        else if (event.key === "ArrowDown") step(1);
        else if (event.key === "ArrowUp") step(-1);
        else if (event.key === "Enter" || event.key === " ") run(active);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {menu.title && <div className="context-menu-title">{menu.title}</div>}
      {menu.onTriggerExpanded || menu.scrollable ? (
        <div ref={itemsRef} className="context-menu-options">
          {items}
        </div>
      ) : (
        items
      )}
    </div>,
    document.body,
  );
}

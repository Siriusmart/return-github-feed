import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { controlClass, useControlSize, type ControlSize } from "./control-size";
import { t } from "./i18n";
import { Input } from "./input";
import "./styles/select.css";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import { didPointerMove, revealInList, type PointerSpot } from "./ui-utils";

/**
 * 下拉选择规范：全项目只用这一个组件，不写原生 <select>，也不另做一套下拉。
 * 触发框和输入框是同一个方框（styles/controls.css 的 .control），同样分 md 32px（默认）/ sm 28px / lg 40px；
 * 面板自己画，挂在 body（或所在的 <dialog>）上，不会被弹窗裁掉。
 *
 *   <Select aria-label={t("负责人")} value={owner} options={members} onChange={setOwner} />
 *   <Select value={model} options={models} onChange={…} allowCustom filterLabel={t("过滤模型")} />
 *
 * - 选项超过 8 个自动在面板顶上放过滤框（filter="auto"；也可以 true / false 强制），焦点进过滤框，
 *   按名字或值过滤（不分大小写）；
 * - allowCustom：可以用列表里没有的值（模型 id 这类）——过滤不到时最后一项是「使用『xxx』」；
 *   只能选不能自己填的（服务商、负责人、状态）不要开；
 * - 关上：Esc、点外面、再点一次触发框、选中一项（包括当前项）；除了点外面，关上后焦点回到触发框；
 * - 键盘（没有过滤框时按 WAI-ARIA「只选不输的 combobox」写法，焦点一直在触发框上，aria-activedescendant 指向高亮项）：
 *   ↓ / ↑ / Enter / Space / Alt+↓ 打开；打开后 ↑↓ 移动、Home / End 到首尾、Enter / Space 选中、
 *   Esc 关闭不改值、Tab 关闭并离开；打字按首字母跳到对应选项（关着时直接改值，和原生 select 一样）。
 *   有过滤框时打字直接进过滤框（输入法组字时只打开、不预填），↑↓ 移动、Enter 选中、Esc / Tab 收起回到触发框。
 * - 当前值不在选项里（老配置、手改过的）：触发框照原样显示这个值，不能自定义的字标淡，不当成没选。
 * - 有可见标签时不要套 <label>（点标签文字会直接打开下拉），写成：
 *     <div role="group" aria-labelledby={id}><span id={id}>{t("负责人")}</span>
 *       <Select aria-labelledby={id} … /></div>
 *   form-controls 测试会拦 <label> 里的 <Select>。
 * - 面板里的按键、点击不往外冒，外面弹窗的 ↑↓、Enter、Esc 不会跟着动。
 * - appearance="chip"：筛选条上的小胶囊（搜索结果按房间、成员筛），value 为空串表示「全部」，选了值换成强调色；
 *   只给筛选条用，表单里一律用默认的方框。
 */
export type SelectOption<T extends string = string> = {
  value: T;
  label: string;
  /** 选项下面一行小字 */
  description?: string;
  /** 选中后按钮上显示的文字；不给就同 label */
  selectedLabel?: string;
  /** 选项左边的图标，比如 Agent 头像、运行时图标 */
  icon?: ReactNode;
  disabled?: boolean;
  /** 分组标题：相邻同名的选项归到一组 */
  group?: string;
  /** 选项右边的淡字标记，比如「当前」 */
  tag?: string;
};

export type SelectProps<T extends string = string> = {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  /** 没有可见标签时的读屏名称；有可见标签时用 aria-labelledby 指向它（不要套 <label>） */
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  id?: string;
  disabled?: boolean;
  /** 尺寸：md 32px（默认）/ sm 28px / lg 40px；放在 <ControlRow> 里时跟着它 */
  size?: ControlSize;
  /** 出错：红边框 */
  invalid?: boolean;
  /** 当前值不在选项里时显示的文字 */
  placeholder?: string;
  className?: string;
  /** 下拉面板的最小宽度：选项文字较长、触发按钮又不宽时用，免得选项被截断 */
  menuMinWidth?: number;
  /** 面板最高多少：默认 300，带过滤框时 520 */
  panelMaxHeight?: number;
  /** 面板顶上的过滤框："auto"（默认）选项超过 8 个才有 */
  filter?: boolean | "auto";
  /** 过滤框的读屏名称（缺省「过滤」） */
  filterLabel?: string;
  /** 过滤框的占位（缺省「过滤 N 项」） */
  filterPlaceholder?: string;
  /**
   * 允许用列表里没有的值（只在有过滤框时生效）：过滤不到完全一样的值时，最后一项是「使用『xxx』」。
   * 传对象可以换掉这一项的说明文字
   */
  allowCustom?: boolean | { description?: string };
  /** 每次打开时调用，比如按需加载选项 */
  onOpen?: () => void;
  /** 选项还在加载：面板里写「加载中…」 */
  loading?: boolean;
  /** 外观：box 方框（默认，表单里用）/ chip 筛选条上的小胶囊 */
  appearance?: "box" | "chip";
};

export type Placement = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  above: boolean;
};

/** 选项多于这个数时面板顶上加过滤框（docs/development.md 自查清单第 3 条） */
export const SELECT_FILTER_THRESHOLD = 8;
const PANEL_MAX_HEIGHT = 300;
/** 过滤面板最高多少：比普通下拉高，选项多时一眼看得出能往下滚；屏幕放不下时按可用空间缩 */
export const FILTER_PANEL_MAX_HEIGHT = 520;
const FILTER_PANEL_MIN_WIDTH = 280;
const CHIP_PANEL_MIN_WIDTH = 240;
const CHIP_PANEL_MAX_HEIGHT = 360;
const GAP = 4;
const EDGE = 8;

/** 面板贴着触发框放：下面放不下就向上弹 */
export function place(
  trigger: HTMLElement,
  menuMinWidth = 0,
  panelMaxHeight = PANEL_MAX_HEIGHT,
): Placement {
  const rect = trigger.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(Math.max(rect.width, 180, menuMinWidth), viewportWidth - EDGE * 2);
  const left = Math.max(EDGE, Math.min(rect.left, viewportWidth - width - EDGE));
  const below = viewportHeight - rect.bottom - GAP - EDGE;
  const above = rect.top - GAP - EDGE;
  // 下面放不下而上面空间更大时改成向上弹
  const up = below < Math.min(panelMaxHeight, 160) && above > below;
  const maxHeight = Math.max(96, Math.min(panelMaxHeight, up ? above : below));
  return {
    left,
    top: up ? rect.top - GAP : rect.bottom + GAP,
    width,
    maxHeight,
    above: up,
  };
}

/** 过滤：名字或值里含有输入的字（不分大小写） */
export function filterOptions<T extends string>(
  options: readonly SelectOption<T>[],
  query: string,
): SelectOption<T>[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...options];
  return options.filter((option) =>
    [option.value, option.label, option.selectedLabel ?? ""].some((text) =>
      text.toLocaleLowerCase().includes(needle),
    ),
  );
}

/** 只滚列表自己，把某一项滚进可见区；不连带滚动外面的弹窗 */
function reveal(list: HTMLElement | null, index: number) {
  revealInList(list, list?.querySelector<HTMLElement>(`[data-index="${index}"]`));
}

export function Chevron() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m4 6 4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m3.5 8.5 3 3 6-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type Item<T extends string> = SelectOption<T> & { custom?: boolean };

export function Select<T extends string = string>({
  value,
  options,
  onChange,
  id,
  disabled = false,
  size,
  invalid = false,
  menuMinWidth,
  panelMaxHeight,
  placeholder,
  className,
  filter = "auto",
  filterLabel,
  filterPlaceholder,
  allowCustom = false,
  onOpen,
  loading = false,
  appearance = "box",
  ...aria
}: SelectProps<T>) {
  const chip = appearance === "chip";
  const resolvedSize = useControlSize(size);
  const generated = useId();
  const base = id ?? generated;
  const listId = `${base}-listbox`;
  const optionId = (index: number) => `${base}-option-${index}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [revealTick, setRevealTick] = useState(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const pointerRef = useRef<PointerSpot | null>(null);
  const [query, setQuery] = useState("");
  const [placement, setPlacement] = useState<Placement>();
  const typeahead = useRef({ text: "", at: 0 });

  const filterable = filter === "auto" ? options.length > SELECT_FILTER_THRESHOLD : filter;
  const customizable = filterable && allowCustom !== false;
  const typed = query.trim();
  const items: Item<T>[] = filterable ? filterOptions(options, typed) : [...options];
  if (customizable && typed && !options.some((option) => option.value === typed)) {
    items.push({
      value: typed as T,
      label: t("使用「{0}」", { 0: typed }),
      ...(typeof allowCustom === "object" && allowCustom.description
        ? { description: allowCustom.description }
        : {}),
      custom: true,
    });
  }

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = options[selectedIndex];
  // 当前值不在选项里（老配置、手改过的、列表还没加载）：照原样显示，不当成「没选」藏起来；
  // 不能自定义的下拉把它标淡，看得出不是列表里的一项
  const shown = selected ? (selected.selectedLabel ?? selected.label) : value ? value : undefined;
  const missing = !selected && Boolean(value) && !customizable;
  const minWidth =
    menuMinWidth ?? (chip ? CHIP_PANEL_MIN_WIDTH : filterable ? FILTER_PANEL_MIN_WIDTH : 0);
  const maxHeight =
    panelMaxHeight ??
    (chip ? CHIP_PANEL_MAX_HEIGHT : filterable ? FILTER_PANEL_MAX_HEIGHT : PANEL_MAX_HEIGHT);
  const enabled = (index: number) => index >= 0 && index < items.length && !items[index]!.disabled;

  const move = (from: number, step: 1 | -1) => {
    for (let index = from + step; index >= 0 && index < items.length; index += step) {
      if (!items[index]!.disabled) return index;
    }
    return from;
  };
  const first = () => move(-1, 1);
  const last = () => move(items.length, -1);

  const highlightAndReveal = (next: number | ((current: number) => number)) => {
    setActive(next);
    setRevealTick((tick) => tick + 1);
  };

  const show = (index?: number, initialQuery = "", pointer?: PointerSpot) => {
    if (disabled || !triggerRef.current) return;
    setPlacement(place(triggerRef.current, minWidth, maxHeight));
    setQuery(initialQuery);
    pointerRef.current = pointer ?? null;
    // 打开时 items 还是完整列表（过滤框是空的），和 options 下标一致
    const start = index ?? (enabled(selectedIndex) ? selectedIndex : first());
    highlightAndReveal(initialQuery ? 0 : start);
    setOpen(true);
    onOpen?.();
  };
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setActive(-1);
    setQuery("");
    pointerRef.current = null;
    typeahead.current = { text: "", at: 0 };
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const choose = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    if (item.value !== value) onChange(item.value);
    close(true);
  };

  // 打字跳转（没有过滤框时）：在 0.6 秒内连着打的字拼起来匹配；同一个字反复按就在同首字母的选项间轮转
  const findByTyping = (key: string): number => {
    const now = Date.now();
    const state = typeahead.current;
    state.text = now - state.at > 600 ? key : state.text + key;
    state.at = now;
    const text = state.text.toLocaleLowerCase();
    const repeated = text.length > 1 && [...text].every((char) => char === text[0]);
    const needle = repeated ? text[0]! : text;
    const start = (open ? active : selectedIndex) + (repeated || text.length === 1 ? 1 : 0);
    for (let offset = 0; offset < options.length; offset += 1) {
      const index = (Math.max(start, 0) + offset) % options.length;
      const option = options[index]!;
      if (!option.disabled && option.label.toLocaleLowerCase().startsWith(needle)) return index;
    }
    return -1;
  };

  const printable = (event: ReactKeyboardEvent) =>
    event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey;
  // 输入法正在组字（中文拼音的第一个键也算）：这个键不是要输入的字
  const composing = (event: ReactKeyboardEvent) =>
    event.nativeEvent.isComposing || event.key === "Process" || event.keyCode === 229;

  // 吃掉 Esc：外面的弹窗也用 Esc 关闭，这里只收起下拉
  const swallow = (event: ReactKeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation();
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const { key } = event;
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
        // 外面弹窗的 ↑↓ 可能在别的列表里移动：在触发框上按就只是打开下拉
        event.preventDefault();
        event.stopPropagation();
        show(
          key === "ArrowUp" && !enabled(selectedIndex)
            ? last()
            : enabled(selectedIndex)
              ? selectedIndex
              : first(),
        );
        return;
      }
      if (key === "Home" || key === "End") {
        event.preventDefault();
        show(key === "Home" ? first() : last());
        return;
      }
      if (composing(event)) {
        // 输入法组字时只打开过滤框、不预填，免得拼音的第一个字母落进框里；接着在框里打字
        if (filterable) {
          event.preventDefault();
          show();
        }
        return;
      }
      if (printable(event)) {
        if (filterable) {
          // 有过滤框：打开并把这个字放进过滤框
          event.preventDefault();
          show(undefined, key);
          return;
        }
        const index = findByTyping(key);
        if (index >= 0 && options[index]!.value !== value) onChange(options[index]!.value);
      }
      return;
    }
    // 有过滤框时焦点在框里，触发框收不到按键；这里只管没有过滤框的
    if (filterable) return;
    switch (key) {
      case "ArrowDown":
        event.preventDefault();
        event.stopPropagation();
        if (event.altKey) return;
        highlightAndReveal((current) => move(current, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        event.stopPropagation();
        if (event.altKey) {
          choose(active);
          return;
        }
        highlightAndReveal((current) => move(current, -1));
        return;
      case "Home":
        event.preventDefault();
        event.stopPropagation();
        highlightAndReveal(first());
        return;
      case "End":
        event.preventDefault();
        event.stopPropagation();
        highlightAndReveal(last());
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        event.stopPropagation();
        choose(active);
        return;
      case "Escape":
        swallow(event);
        close(true);
        return;
      case "Tab":
        close(false);
        return;
      default:
        if (printable(event)) {
          const index = findByTyping(key);
          if (index >= 0) highlightAndReveal(index);
        }
    }
  };

  const onFilterKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // 面板挂在别处，React 事件仍会冒到触发框外面的弹窗；一律不往外冒
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        highlightAndReveal((current) => move(current, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        highlightAndReveal((current) => move(current, -1));
        return;
      case "Enter":
        event.preventDefault();
        choose(enabled(active) ? active : first());
        return;
      case "Escape":
        swallow(event);
        close(true);
        return;
      case "Tab":
        event.preventDefault();
        close(true);
        return;
    }
  };

  // 打开后焦点放进过滤框；不滚动外面的弹窗
  useLayoutEffect(() => {
    if (open && filterable) inputRef.current?.focus({ preventScroll: true });
  }, [open, filterable]);

  // 仅在打开、键盘导航或过滤变化时把高亮项滚进可见区（只滚列表自己）；鼠标悬停绝不触发滚动
  useLayoutEffect(() => {
    if (!open || activeRef.current < 0 || revealTick === 0) return;
    reveal(listRef.current, activeRef.current);
  }, [open, revealTick]);

  // 打开时：点外面关闭；窗口缩放、外层滚动时跟着重新定位（列表自己滚动不算）
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || panelRef.current?.contains(target))) {
        return;
      }
      close(false);
      // 点的是能聚焦的地方（输入框、别的按钮）就让它拿焦点；点在空白处焦点会随面板掉到 body 上，
      // 外面弹窗的 Esc、↑↓ 就不灵了，交还给触发框
      window.setTimeout(() => {
        const focused = document.activeElement;
        if (!focused || focused === document.body)
          triggerRef.current?.focus({ preventScroll: true });
      });
    };
    const reposition = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      if (triggerRef.current) setPlacement(place(triggerRef.current, minWidth, maxHeight));
    };
    // 点击宿主页面不会在 iframe 内触发 pointerdown。失焦时收起，不抢回宿主的焦点。
    const onFrameBlur = () => close(false);
    if (window.parent !== window) window.addEventListener("blur", onFrameBlur);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("blur", onFrameBlur);
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [close, maxHeight, minWidth, open]);

  // 弹窗是 <dialog> 时面板要放进同一个顶层里，否则会被它盖住、变得不可点
  const portalTarget =
    (triggerRef.current?.closest("dialog[open]") as HTMLElement | null) ?? document.body;

  let lastGroup: string | undefined;
  const notes = loading ? (
    <li role="presentation" className="select-empty">
      {t("加载中…")}
    </li>
  ) : items.length === 0 ? (
    <li role="presentation" className="select-empty">
      {t("没有匹配的")}
    </li>
  ) : null;
  const rows = items.map((item, index) => {
    const heading =
      item.group && item.group !== lastGroup ? (
        <li role="presentation" className="select-group" key={`group-${item.group}`}>
          {item.group}
        </li>
      ) : null;
    lastGroup = item.group;
    const isSelected = !item.custom && item.value === value;
    return [
      heading,
      <li
        key={`${item.custom ? "custom" : "option"}:${item.value}`}
        id={optionId(index)}
        data-index={index}
        role="option"
        aria-selected={isSelected}
        aria-disabled={item.disabled || undefined}
        className={[
          "select-option",
          index === active ? "active" : "",
          item.disabled ? "disabled" : "",
          item.custom ? "select-option-custom" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        // 不让面板抢走焦点：焦点留在触发框（或过滤框）上
        onMouseDown={(event) => event.preventDefault()}
        onMouseMove={(event) => {
          // 键盘滚动把新选项移到静止指针下方时不抢高亮；真实悬停也只改高亮、不滚动列表
          if (!didPointerMove(pointerRef, event)) return;
          if (!item.disabled && index !== active) setActive(index);
        }}
        onClick={() => choose(index)}
      >
        {item.icon && <span className="select-icon">{item.icon}</span>}
        <span className="select-option-text">
          <Tooltip content={item.label} overflowOnly>
            <span>{item.label}</span>
          </Tooltip>
          {item.description && <small>{item.description}</small>}
        </span>
        {item.tag && <span className="select-option-tag">{item.tag}</span>}
        <span className="select-check">{isSelected && <Check />}</span>
      </li>,
    ];
  });

  const style = placement && {
    left: placement.left,
    width: placement.width,
    maxHeight: placement.maxHeight,
    ...(placement.above ? { bottom: window.innerHeight - placement.top } : { top: placement.top }),
  };
  const listLabel = {
    "aria-label": aria["aria-label"],
    "aria-labelledby": aria["aria-labelledby"],
  };
  // 面板里的点击、按键不往外冒（React 事件会穿过 portal 冒到触发框外面）
  const contain = {
    onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onKeyDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  };

  return (
    <>
      <Pressable
        ref={triggerRef}
        id={id}
        className={
          chip
            ? ["filter-picker", value ? "active" : "", open ? "open" : "", className ?? ""]
                .filter(Boolean)
                .join(" ")
            : controlClass(
                resolvedSize,
                [
                  "select-trigger",
                  open ? "open" : "",
                  invalid ? "control-invalid" : "",
                  className ?? "",
                ]
                  .filter(Boolean)
                  .join(" "),
              )
        }
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        {...(!filterable && open && active >= 0
          ? { "aria-activedescendant": optionId(active) }
          : {})}
        {...aria}
        // 胶囊上只有值没有标签：读屏名称写成「房间：全部房间」
        {...(chip && aria["aria-label"]
          ? { "aria-label": t("{0}：{1}", { 0: aria["aria-label"], 1: shown ?? "" }) }
          : {})}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        onClick={(event) => {
          if (open) close(true);
          else
            show(
              undefined,
              "",
              event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined,
            );
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {selected?.icon && (
          <span
            className={chip ? "filter-picker-icon" : "select-icon"}
            aria-hidden={chip || undefined}
          >
            {selected.icon}
          </span>
        )}
        <Tooltip content={shown} overflowOnly>
          <span
            className={
              chip
                ? "filter-picker-value"
                : `select-value${shown === undefined ? " placeholder" : missing ? " missing" : ""}`
            }
          >
            {shown ?? placeholder ?? ""}
          </span>
        </Tooltip>
        <span className="select-chevron" aria-hidden="true">
          <Chevron />
        </span>
      </Pressable>
      {open &&
        style &&
        createPortal(
          filterable ? (
            <div
              ref={(element) => {
                panelRef.current = element;
              }}
              className={`select-panel select-filter-panel${chip ? " filter-picker-panel" : ""}${
                placement.above ? " above" : ""
              }`}
              style={style}
              {...contain}
            >
              <Input
                ref={inputRef}
                size="md"
                className="select-filter-input"
                role="combobox"
                aria-label={filterLabel ?? t("过滤")}
                aria-autocomplete="list"
                aria-expanded="true"
                aria-controls={listId}
                {...(enabled(active) ? { "aria-activedescendant": optionId(active) } : {})}
                value={query}
                placeholder={filterPlaceholder ?? t("过滤 {0} 项", { 0: options.length })}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  const next = event.target.value;
                  setQuery(next);
                  const trimmed = next.trim();
                  const matched = filterOptions(options, trimmed);
                  const firstEnabled = matched.findIndex((option) => !option.disabled);
                  highlightAndReveal(
                    firstEnabled >= 0
                      ? firstEnabled
                      : customizable &&
                          trimmed &&
                          !options.some((option) => option.value === trimmed)
                        ? matched.length
                        : -1,
                  );
                }}
                onKeyDown={onFilterKeyDown}
              />
              <ul
                ref={listRef}
                id={listId}
                role="listbox"
                className="select-filter-list"
                {...listLabel}
              >
                {rows}
                {notes}
              </ul>
            </div>
          ) : (
            <ul
              ref={(element) => {
                listRef.current = element;
                panelRef.current = element;
              }}
              id={listId}
              role="listbox"
              className={`select-panel${chip ? " filter-picker-panel" : ""}${
                placement.above ? " above" : ""
              }`}
              style={style}
              {...listLabel}
              {...contain}
            >
              {rows}
              {notes}
            </ul>
          ),
          portalTarget,
        )}
    </>
  );
}

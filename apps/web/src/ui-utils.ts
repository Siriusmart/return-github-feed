import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { flushSync } from "react-dom";

/**
 * 侧栏标签一行放不下时（窄面板、英文等较长的译文），未选中的标签只留图标和计数，文字仍供读屏与悬停提示；
 * 按实际宽度判断，不按语言写死，任何语言都不会折行。
 */
export function fitSideTabs(element: HTMLDivElement | null) {
  if (!element) return;
  const fit = () => {
    element.classList.remove("compact");
    if (element.scrollWidth > element.clientWidth + 1) element.classList.add("compact");
    // 选中标签底下的滑块：量出选中标签的位置和宽度，切换时由 CSS 过渡滑过去
    const active = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!active) return;
    element.style.setProperty("--tab-indicator-x", `${active.offsetLeft}px`);
    element.style.setProperty("--tab-indicator-width", `${active.offsetWidth}px`);
  };
  fit();
  // 第一次放好位置之后才开过渡，免得打开页面时滑块从左边滑进来
  requestAnimationFrame(() => element.classList.add("tab-indicator-ready"));
  if (typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") return;
  const resize = new ResizeObserver(fit);
  resize.observe(element);
  // 忽略标签栏自身的 class 变化，避免 fit 循环。插件标签增删时栏宽不变，也需要重新测量。
  const mutation = new MutationObserver((records) => {
    if (records.some((record) => record.target !== element || record.type === "childList")) fit();
  });
  mutation.observe(element, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "aria-selected"],
  });
  return () => {
    resize.disconnect();
    mutation.disconnect();
  };
}

/** 正在跑的布局动画有几个：动画期间根元素带 data-layout-transition，见 animateLayout */
let layoutTransitions = 0;

/**
 * 展开 / 收起侧栏这类布局变化：支持 View Transitions 的浏览器里让侧栏滑入滑出、对话区平滑变宽变窄，
 * 不支持或开了「减少动态效果」时直接切换。
 *
 * 三栏的 view-transition-name 只在动画期间挂上（根元素带 data-layout-transition，见 shell.css 动效那段）：
 * 有这个名字的元素各自成一层，平时也挂着的话，后画的对话区会把房间栏分隔线伸进来的那 4px 盖住，抓不到。
 * 动画接连触发时前一个会被跳过，等最后一个结束才摘掉
 */
export function animateLayout(update: () => void) {
  const start = (
    document as Document & {
      startViewTransition?: (callback: () => void) => { finished?: Promise<unknown> } | undefined;
    }
  ).startViewTransition;
  if (!start || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }
  const root = document.documentElement;
  layoutTransitions += 1;
  root.dataset.layoutTransition = "";
  const done = () => {
    layoutTransitions -= 1;
    if (layoutTransitions === 0) delete root.dataset.layoutTransition;
  };
  const transition = start.call(document, () => flushSync(update));
  // 动画被跳过、回调抛错时 finished 也会落定；拿不到 finished 的实现就不等了
  void Promise.resolve(transition?.finished).then(done, done);
}

export function moveRadioSelection(
  event: ReactKeyboardEvent<HTMLElement>,
  checkedIndex: number,
  select: (index: number) => void,
): void {
  const delta =
    event.key === "ArrowDown" || event.key === "ArrowRight"
      ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft"
        ? -1
        : 0;
  if (!delta) return;
  event.preventDefault();
  const radios = event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
  const next = (checkedIndex + delta + radios.length) % radios.length;
  select(next);
  radios[next]?.focus();
}

/**
 * node 是不是在 ancestor 里面（隔着 shadow root 也算）。弹层拿来判断「正在滚动的那个容器」
 * 是不是装着自己挂着的那一块：右键菜单、悬停提示只在那一块跟着滚走时才收起，
 * 对话流来了新消息自己滚到底、别的面板刷新，不碰它们
 */
export function containsAcrossShadow(
  ancestor: EventTarget | null,
  node: Node | null | undefined,
): boolean {
  for (let current: Node | null | undefined = node; current;) {
    if (current === ancestor || (ancestor instanceof Node && ancestor.contains(current)))
      return true;
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : undefined;
  }
  return false;
}

/**
 * 嵌在可点的那一行里面的小按钮（成员行的 ⚙、@、标签，邀请弹窗里访客行的「⋯」）：回车、空格不交给外面那一行，
 * 它会把这一下当成点了整行；别的键照常往上走。不能整个 stopPropagation——Esc 要冒到 window / document，
 * 外面打开的弹窗靠挂在那里的监听关自己，拦住了就出现「按 Esc 关不上」（rd #13881）
 */
export function stopActivationKeys(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

/**
 * 只滚列表自己，把某一项滚进可见区；不连带滚动外面的弹窗或页面。
 * 优先按实时几何位置计算（不受列表是否 position: relative 影响），jsdom 无布局时退回 offsetTop。
 */
export function revealInList(list: HTMLElement | null, item: HTMLElement | null | undefined): void {
  if (!list || !item) return;
  const listRect = list.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  let top: number;
  let height: number;
  if (listRect.height > 0 && itemRect.height > 0) {
    top = itemRect.top - (listRect.top + list.clientTop) + list.scrollTop;
    height = itemRect.height;
  } else {
    top = item.offsetTop - (item.offsetParent === list.offsetParent ? list.offsetTop : 0);
    height = item.offsetHeight;
  }
  if (top < list.scrollTop) {
    list.scrollTop = Math.max(0, top);
  } else if (top + height > list.scrollTop + list.clientHeight) {
    list.scrollTop = Math.max(0, Math.min(top, top + height - list.clientHeight));
  }
}

export type PointerSpot = { x: number; y: number };

/**
 * 判断指针是否真的移动了：展开弹层或键盘滚动列表时，静止指针下方会换入新选项、
 * 浏览器可能补发 mousemove，此时不应抢走键盘高亮。
 */
export function didPointerMove(
  last: { current: PointerSpot | null },
  event: { clientX: number; clientY: number; movementX?: number; movementY?: number },
): boolean {
  const prev = last.current;
  const moved =
    Boolean(event.movementX || event.movementY) ||
    (prev !== null && (event.clientX !== prev.x || event.clientY !== prev.y));
  last.current = { x: event.clientX, y: event.clientY };
  return moved;
}

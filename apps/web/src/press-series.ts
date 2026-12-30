/**
 * 有的地方点一下，输入栏就换了布局。接着在原处连点，后面几下会落到刚挪过来的按钮上，比如「发送」。
 * 同一处、紧接着的点击，落在刚挪过来、刚出现的东西上就不算；原来就在那里的照常能点，
 * 停一下再点、换个地方点、用键盘也都照常。
 */
const GAP_MS = 650;
const NEAR_PX = 24;
/** 盯着挪过来的按钮一直点，这么久了就是真想点它 */
const INSIST_MS = 2_000;
/** 隔多远看一眼周围有什么；比最窄的按钮小就不会漏 */
const STEP_PX = 6;

type Series = {
  control: Element;
  /** 接着点它自己也不算：停下麦克风的那一下，再点就又录上了 */
  once: boolean;
  /** 第一下按的时候周围有什么、各在哪里 */
  around: Map<Element, DOMRect>;
  x: number;
  y: number;
  from: number;
  at: number;
  stray: boolean;
};
let series: Series | undefined;

type Press = Pick<PointerEvent, "clientX" | "clientY" | "timeStamp">;

/** 从这一下开始认：control 是这一下点的东西，接着点它自己照常算，除非 once */
export function startPressSeries(
  control: Element,
  { clientX: x, clientY: y, timeStamp: at }: Press,
  { once = false } = {},
) {
  series = { control, once, around: lookAround(x, y), x, y, from: at, at, stray: false };
  window.addEventListener("pointerdown", press, true);
  for (const type of ["mousedown", "click", "dblclick"] as const)
    window.addEventListener(type, swallow, true);
}

function press(event: PointerEvent) {
  if (!series) return;
  const { clientX: x, clientY: y, timeStamp: at } = event;
  const far = Math.hypot(x - series.x, y - series.y) > NEAR_PX;
  if (far || at - series.at > GAP_MS) return stop();
  const target = pressable(event.target as Element);
  const itself = series.control.contains(target);
  if (!itself && at - series.from > INSIST_MS) return stop();
  series.at = at;
  series.stray = itself ? series.once : !covers(series.around.get(target), x, y);
  // 不在这里拦默认行为：拦了就没有 mousedown，焦点还是会被抢走
  if (series.stray) event.stopImmediatePropagation();
}

function swallow(event: MouseEvent) {
  // 键盘按出来的 click，detail 是 0
  if (!series?.stray || !event.detail) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function stop() {
  series = undefined;
  window.removeEventListener("pointerdown", press, true);
  for (const type of ["mousedown", "click", "dblclick"] as const)
    window.removeEventListener(type, swallow, true);
}

function lookAround(x: number, y: number) {
  const around: Series["around"] = new Map();
  for (let dx = -NEAR_PX; dx <= NEAR_PX; dx += STEP_PX)
    for (let dy = -NEAR_PX; dy <= NEAR_PX; dy += STEP_PX) {
      const found = document.elementFromPoint?.(x + dx, y + dy);
      const target = found && pressable(found);
      if (target && !around.has(target)) around.set(target, target.getBoundingClientRect());
    }
  return around;
}

/** 点在图标上算点那个按钮，点在一段字上算点那个输入框 */
function pressable(target: Element) {
  return target.closest("button, a, input, textarea, [contenteditable='true']") ?? target;
}

function covers(rect: DOMRect | undefined, x: number, y: number) {
  return Boolean(rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom);
}

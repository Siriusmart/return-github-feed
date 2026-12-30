/**
 * 有的地方点一下，输入栏就换了布局。接着在原处连点，后面几下会落到刚挪过来的按钮上，比如「发送」。
 * 一下松手以后，紧接着又在附近点：
 * - 点的还是同一个东西：算不算由它自己定。比如点麦克风停下来以后，再点就又录上了，不算；
 * - 点的是别的：那一点原来就是它才算，刚挪过来、刚出现的不算。
 * 停一下再点、换个地方点、用键盘都照常。
 */
const GAP_MS = 650;
const NEAR_PX = 24;
/** 盯着挪过来的那个按钮一直点，这么久了就是真想点它 */
const INSIST_MS = 2_000;
/** 隔多远看一眼周围有什么；比最窄的按钮小就不会漏 */
const STEP_PX = 6;
const PRESSABLE = "button, a, input, textarea, [contenteditable='true']";

type Series = {
  /** 第一下点的东西；接着点它自己算不算 */
  control: Element;
  again: () => boolean;
  /** 第一下按的时候周围有什么、各在哪里 */
  around: Map<Element, DOMRect>;
  x: number;
  y: number;
  /** 上一下松手的时候；还按着就是按下的时候 */
  at: number;
  /** 这一下不算：落在了谁上面、从什么时候起一直在点它 */
  stray?: { target: Element; since: number } | undefined;
};
let series: Series | undefined;

const LISTENERS = {
  pointerdown: press,
  pointerup: release,
  pointercancel: release,
  mousedown: swallow,
  click: swallow,
  dblclick: swallow,
};

/** 从这一下开始认。again 返回 false 时，接着点它自己不算 */
export function startPressSeries(event: PointerEvent, again = () => true) {
  // 右键、中键点不动这些按钮
  if (event.button) return;
  const { clientX: x, clientY: y, timeStamp: at } = event;
  const control = pressable(event.target as Element);
  series = { control, again, around: lookAround(x, y), x, y, at };
  for (const [type, listener] of Object.entries(LISTENERS))
    window.addEventListener(type, listener as EventListener, true);
}

function stop() {
  series = undefined;
  for (const [type, listener] of Object.entries(LISTENERS))
    window.removeEventListener(type, listener as EventListener, true);
}

function press(event: PointerEvent) {
  if (!series) return;
  const { clientX: x, clientY: y, timeStamp: at } = event;
  const target = pressable(event.target as Element);
  const itself = target === series.control;
  const far = Math.hypot(x - series.x, y - series.y) > NEAR_PX;
  if (at - series.at > GAP_MS || (far && !itself)) return stop();
  const since = series.stray?.target === target ? series.stray.since : at;
  series.at = at;
  series.stray = undefined;
  if (event.button) return;
  const another = !itself && target.matches(PRESSABLE);
  if (itself ? series.again() : wasHere(series.around.get(target), target, x, y)) {
    // 点了旁边另一个按钮，就是在做别的事了
    if (another) stop();
    return;
  }
  if (another && at - since >= INSIST_MS) return stop();
  series.stray = { target, since };
  // 不在这里拦默认行为：拦了就没有 mousedown，焦点还是会被抢走
  event.stopImmediatePropagation();
}

/** 从松手开始算隔了多久：第一下按得久一点，松手后马上再点还是连点 */
function release(event: PointerEvent) {
  if (series) series.at = event.timeStamp;
}

function swallow(event: MouseEvent) {
  // 键盘按出来的 click，detail 是 0
  if (!series?.stray || !event.detail) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function lookAround(x: number, y: number) {
  const around: Series["around"] = new Map();
  const reach = NEAR_PX + STEP_PX;
  for (let dx = -reach; dx <= reach; dx += STEP_PX)
    for (let dy = -reach; dy <= reach; dy += STEP_PX) {
      const found = document.elementFromPoint?.(x + dx, y + dy);
      const target = found && pressable(found);
      if (target && !around.has(target)) around.set(target, target.getBoundingClientRect());
    }
  return around;
}

/** 点在图标上算点那个按钮，点在一段字上算点那个输入框 */
function pressable(target: Element) {
  return target.closest(PRESSABLE) ?? target;
}

/**
 * 那一点原来就是 target 吗。只看外框不够：圆按钮的四个角点不到，按钮一挪，原来的空白就成了按钮。
 * 所以把那一点按比例换到按钮现在的位置上，问浏览器点不点得到。
 */
function wasHere(before: DOMRect | undefined, target: Element, x: number, y: number) {
  if (!before || x < before.left || x >= before.right || y < before.top || y >= before.bottom)
    return false;
  if (!target.matches("button, a")) return true;
  const now = target.getBoundingClientRect();
  const found = document.elementFromPoint(
    now.left + ((x - before.left) / before.width) * now.width,
    now.top + ((y - before.top) / before.height) * now.height,
  );
  return target.contains(found);
}

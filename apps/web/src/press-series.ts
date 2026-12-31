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
const PRESSABLE = "button, a, input, textarea, [contenteditable='true']";

type Series = {
  /** 第一下点的东西；接着点它自己算不算 */
  control: Element;
  again: () => boolean;
  /** 第一下按的时候，周围每一点点得到什么 */
  around: Map<string, Element>;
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

/** 键盘或读屏明确开始了新操作，下一次指针按下不再接着上一次算 */
export function endPressSeries() {
  if (!series) return;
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
  if (at - series.at > GAP_MS || (far && !itself)) return endPressSeries();
  const since = series.stray?.target === target ? series.stray.since : at;
  series.at = at;
  series.stray = undefined;
  if (event.button) return;
  const another = !itself && target.matches(PRESSABLE);
  const was = series.around.get(spot(x - series.x, y - series.y));
  if (itself ? series.again() : was === target) {
    // 点了旁边另一个按钮，就是在做别的事了
    if (another) endPressSeries();
    return;
  }
  if (another && at - since >= INSIST_MS) return endPressSeries();
  series.stray = { target, since };
  // 不在这里拦默认行为：拦了就没有 mousedown，焦点还是会被抢走
  event.stopImmediatePropagation();
}

/** 从松手开始算隔了多久：第一下按得久一点，松手后马上再点还是连点 */
function release(event: PointerEvent) {
  if (series) series.at = event.timeStamp;
}

function swallow(event: MouseEvent) {
  if (!series?.stray || isDirectClick(event)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * 一点一点问浏览器。只记外框不够：圆按钮的四个角点不到，滚到窗口外的一截也点不到；
 * 等它挪过来再倒推原来点不点得到也不行，那时窗口、滚动位置都可能变了。
 */
function lookAround(x: number, y: number) {
  const around: Series["around"] = new Map();
  for (let dx = -NEAR_PX; dx <= NEAR_PX; dx++)
    for (let dy = -NEAR_PX; dy <= NEAR_PX; dy++) {
      // 边上的一圈取整后会多出半格
      if (Math.hypot(dx, dy) > NEAR_PX + 1) continue;
      const found = document.elementFromPoint?.(x + dx, y + dy);
      if (found) around.set(spot(dx, dy), pressable(found));
    }
  return around;
}

/**
 * 键盘、读屏直接触发的点击，前面没有按下。detail 一般是 0；Firefox 里读屏触发的是 1，
 * 不过不是哪种指针点的（pointerType 是空的）。
 */
export function isDirectClick(event: MouseEvent) {
  return !event.detail || (event as Partial<PointerEvent>).pointerType === "";
}

const spot = (dx: number, dy: number) => `${Math.round(dx)},${Math.round(dy)}`;

/** 点在图标上算点那个按钮，点在一段字上算点那个输入框 */
function pressable(target: Element) {
  return target.closest(PRESSABLE) ?? target;
}

/**
 * 有的地方点一下，输入栏就换了布局。接着在原处连点，后面几下会落到刚挪过来的按钮上，比如「发送」。
 * 同一处、紧接着的点击，落在别的东西上就不算；停一下再点、换个地方点、用键盘都照常。
 */
const GAP_MS = 650;
const NEAR_PX = 24;

let series: { control: Element; x: number; y: number; at: number; stray: boolean } | undefined;

type Press = Pick<PointerEvent, "clientX" | "clientY" | "timeStamp">;

/** 从这一下开始认：control 是这一下点的东西，接着点它自己照常算 */
export function startPressSeries(control: Element, { clientX, clientY, timeStamp }: Press) {
  series = { control, x: clientX, y: clientY, at: timeStamp, stray: false };
  window.addEventListener("pointerdown", press, true);
  for (const type of ["mousedown", "click", "dblclick"] as const)
    window.addEventListener(type, swallow, true);
}

function press(event: PointerEvent) {
  if (!series) return;
  const far = Math.hypot(event.clientX - series.x, event.clientY - series.y) > NEAR_PX;
  if (far || event.timeStamp - series.at > GAP_MS) return stop();
  series.at = event.timeStamp;
  series.stray = !series.control.contains(event.target as Node);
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

/**
 * 已经用来开始、结束说话的回车和 Esc：松手前的连发，焦点移到哪里都不再起作用。
 * 只在输入框里拦不够：按着不放时焦点可能落到「发送」、麦克风按钮上，浏览器会把连发当成点击。
 */
const held = new Set<string>();

/** 各记各的：按了 Esc 不影响还按着的回车 */
export function muteUntilReleased(...keys: string[]) {
  for (const key of keys) held.add(key);
  window.addEventListener("keydown", swallow, true);
  window.addEventListener("keyup", release, true);
}

function swallow(event: KeyboardEvent) {
  if (!held.has(event.key)) return;
  // macOS 按着 Cmd 时松开回车没有 keyup，等下一次新按下再放行
  if (!event.repeat) return release(event);
  event.preventDefault();
  event.stopImmediatePropagation();
}

function release(event: KeyboardEvent) {
  held.delete(event.key);
  if (held.size) return;
  window.removeEventListener("keydown", swallow, true);
  window.removeEventListener("keyup", release, true);
}

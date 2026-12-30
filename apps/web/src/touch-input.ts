import { useSyncExternalStore } from "react";
import type { SendShortcut } from "./app-storage";

/**
 * 只用手指打字的设备（手机、没接触控板/鼠标的平板）：屏幕键盘没有 Shift+Enter、⌘+Enter，
 * 回车只能用来换行，发送靠点按钮（Slack、Discord 手机端也是这样）。
 * iPad 接了带触控板的键盘时 any-pointer: fine 成立，按桌面处理。
 */
const FINGER_ONLY_QUERY = "(hover: none) and (pointer: coarse)";
const FINE_POINTER_QUERY = "(any-pointer: fine)";
const HOVER_POINTER_QUERY = "(any-hover: hover)";

/** 收到过带 ⌘ / Ctrl 的按键，说明接着实体键盘：之后都按桌面处理（刷新页面前不再变回去） */
let hardwareKeyboard = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function onKeyDown(event: KeyboardEvent) {
  if (hardwareKeyboard || !(event.metaKey || event.ctrlKey)) return;
  hardwareKeyboard = true;
  notify();
}

function media(query: string) {
  return typeof window === "undefined" ? undefined : window.matchMedia?.(query);
}

/** 现在是不是只用手指打字：是的话回车换行、点按钮发送 */
export function isFingerTyping(): boolean {
  if (hardwareKeyboard) return false;
  return (
    Boolean(media(FINGER_ONLY_QUERY)?.matches) &&
    !media(FINE_POINTER_QUERY)?.matches &&
    !media(HOVER_POINTER_QUERY)?.matches
  );
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener("keydown", onKeyDown, true);
  listeners.add(listener);
  // 平板接上/拔掉触控板时媒体查询会变
  const queries = [media(FINGER_ONLY_QUERY), media(FINE_POINTER_QUERY), media(HOVER_POINTER_QUERY)];
  for (const query of queries) query?.addEventListener?.("change", listener);
  return () => {
    listeners.delete(listener);
    for (const query of queries) query?.removeEventListener?.("change", listener);
    if (listeners.size === 0) window.removeEventListener("keydown", onKeyDown, true);
  };
}

export function useFingerTyping(): boolean {
  return useSyncExternalStore(subscribe, isFingerTyping, () => false);
}

/** 实际生效的发送方式：只用手指时不管设置成什么，回车都是换行（⌘/Ctrl+Enter 照样发送） */
export function effectiveSendShortcut(
  setting: SendShortcut,
  fingerTyping = isFingerTyping(),
): SendShortcut {
  return fingerTyping ? "modifier-enter" : setting;
}

/** 测试用：回到没见过实体键盘的状态 */
export function resetHardwareKeyboardForTest() {
  hardwareKeyboard = false;
  notify();
}

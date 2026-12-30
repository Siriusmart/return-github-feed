// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { effectiveSendShortcut, isFingerTyping, resetHardwareKeyboardForTest } from "./touch-input";
import { renderHook, act } from "@testing-library/react";
import { useFingerTyping } from "./touch-input";

const original = window.matchMedia;
function device(matching: string[]) {
  window.matchMedia = ((query: string) => ({
    matches: matching.includes(query),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}
const phone = ["(hover: none) and (pointer: coarse)"];

afterEach(() => {
  window.matchMedia = original;
  resetHardwareKeyboardForTest();
});

describe("只用手指打字的判定", () => {
  it("手机：只用手指；回车换行，不管设置成什么", () => {
    device(phone);
    expect(isFingerTyping()).toBe(true);
    expect(effectiveSendShortcut("enter")).toBe("modifier-enter");
    expect(effectiveSendShortcut("modifier-enter")).toBe("modifier-enter");
  });

  it("桌面、接了触控板的 iPad 或带悬停指针的 Windows 触屏本：照设置", () => {
    device([]);
    expect(isFingerTyping()).toBe(false);
    expect(effectiveSendShortcut("enter")).toBe("enter");
    device([...phone, "(any-pointer: fine)"]);
    expect(isFingerTyping()).toBe(false);
    expect(effectiveSendShortcut("enter")).toBe("enter");
    device([...phone, "(any-hover: hover)"]);
    expect(isFingerTyping()).toBe(false);
    expect(effectiveSendShortcut("enter")).toBe("enter");
  });

  it("按过 ⌘ / Ctrl 组合键：当成接着实体键盘，之后照设置；普通按键不算", () => {
    device(phone);
    const { result } = renderHook(() => useFingerTyping());
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
    });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }));
    });
    expect(result.current).toBe(false);
    expect(effectiveSendShortcut("enter")).toBe("enter");
  });
});

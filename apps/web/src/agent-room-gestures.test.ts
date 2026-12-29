// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRoomZoom } from "./agent-room-gestures";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function setup() {
  const area = document.createElement("div");
  const house = document.createElement("div");
  house.className = "office-house";
  area.append(house);
  document.body.append(area);
  const ref = { current: area };
  const reset = vi.fn();
  const hook = renderHook(
    ({ query, fallback }) => useRoomZoom(ref, reset, query, false, fallback),
    { initialProps: { query: "", fallback: false } },
  );
  return { ...hook, area, house, reset };
}

describe("3D 房间镜头", () => {
  it("只接管房间内的捏合，普通滚动、面板外 Ctrl 滚轮和卸载后的事件保持默认行为", () => {
    const { area, result, unmount } = setup();
    const wheel = { ctrlKey: true, deltaY: -9 };
    expect(fireEvent.wheel(area, { deltaY: -9 })).toBe(true);
    expect(fireEvent.wheel(document.body, wheel)).toBe(true);
    expect(result.current.zoom).toBe(0);
    expect(fireEvent.wheel(area, wheel)).toBe(false);
    const first = result.current.zoom;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(1);
    act(() => {
      fireEvent.wheel(area, wheel);
      fireEvent.wheel(area, wheel);
    });
    expect(result.current.zoom).toBeCloseTo(first * 3);
    unmount();
    expect(fireEvent.wheel(area, wheel)).toBe(true);
  });
  it("楼层间距和名单不随图一起缩放时仍保留指针下的坐标", () => {
    const { area, house } = setup();
    const other = house.cloneNode() as HTMLElement;
    area.prepend(other);
    vi.spyOn(other, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -405, 640, 400));
    vi.spyOn(house, "getBoundingClientRect")
      .mockReturnValueOnce(new DOMRect(10, 30, 640, 400))
      .mockReturnValue(new DOMRect(10, 250, 960, 600));
    fireEvent.wheel(house, { ctrlKey: true, deltaY: -20, clientX: 170, clientY: 330 });
    expect(area.scrollLeft).toBe(80);
    expect(area.scrollTop).toBe(370);
  });
  it("双击空地放大和复位，不覆盖工位按钮，切换筛选重置，图片加载失败不劫持事件", () => {
    const { area, house, result, rerender } = setup();
    const button = document.createElement("button");
    area.append(button);
    fireEvent.doubleClick(button);
    expect(result.current.zoom).toBe(0);
    fireEvent.doubleClick(house);
    expect(result.current.zoom).toBe(1);
    fireEvent.doubleClick(house);
    expect(result.current.zoom).toBe(0);
    fireEvent.doubleClick(house);
    rerender({ query: "abc", fallback: false });
    expect(result.current.zoom).toBe(0);
    rerender({ query: "abc", fallback: true });
    expect(fireEvent.wheel(area, { ctrlKey: true, deltaY: -12 })).toBe(true);
    expect(result.current.zoom).toBe(0);
  });
  it("双指张合只作用于同一个房间的触点，单指和结束后仍能滚动", () => {
    const { area, house, result } = setup();
    const a = { target: house, clientX: 100, clientY: 40 };
    const b = { ...a, clientX: 200 };
    expect(fireEvent.touchStart(area, { touches: [a] })).toBe(true);
    expect(fireEvent.touchMove(area, { touches: [a, { ...b, target: document.body }] })).toBe(true);
    expect(fireEvent.touchStart(area, { touches: [a, b] })).toBe(false);
    fireEvent.touchMove(area, { touches: [a, { ...b, clientX: 280 }] });
    expect(result.current.zoom).toBeGreaterThan(1);
    fireEvent.touchMove(area, { touches: [a, b] });
    expect(result.current.zoom).toBeCloseTo(0);
    fireEvent.touchCancel(area, { touches: [] });
    expect(fireEvent.touchMove(area, { touches: [a] })).toBe(true);
  });
  it("Safari 只取相邻手势的比例，达到上下限后仍能反向缩放", () => {
    const { area, result } = setup();
    const gesture = (type: string, scale: number) =>
      fireEvent(area, Object.assign(new MouseEvent(type, { cancelable: true }), { scale }));
    gesture("gesturestart", 1);
    gesture("gesturechange", 1.4);
    expect(result.current.zoom).toBeCloseTo(1);
    gesture("gesturechange", 1.4);
    expect(result.current.zoom).toBeCloseTo(1);
    gesture("gesturechange", 8);
    expect(result.current.zoom).toBe(3);
    gesture("gesturechange", 7);
    expect(result.current.zoom).toBeLessThan(3);
    gesture("gestureend", 7);
    fireEvent.wheel(area, { ctrlKey: true, deltaY: 40 });
    expect(result.current.zoom).toBeLessThan(2.5);
  });
});

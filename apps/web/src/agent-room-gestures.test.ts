// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { roomFrame, useRoomPan, useRoomZoom } from "./agent-room-gestures";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function setup() {
  const area = document.createElement("div");
  const room = document.createElement("section");
  room.className = "agent-room";
  room.append(area);
  const house = document.createElement("div");
  house.className = "office-house";
  area.append(house);
  document.body.append(room);
  const ref = { current: area };
  const reset = vi.fn();
  const hook = renderHook(
    ({ query, fallback, min }) => useRoomZoom(ref, reset, query, false, fallback, min),
    { initialProps: { query: "", fallback: false, min: 0 } },
  );
  return { ...hook, room, area, house, reset };
}

describe("3D 房间镜头", () => {
  it("按钮放大按浮层之间的中心取景，边缘捏合仍按指针定位", () => {
    const { area, house, result, room } = setup();
    const frame = document.createElement("div");
    frame.className = "office-viewfinder";
    room.prepend(frame);
    Object.defineProperties(frame, { clientWidth: { value: 800 }, clientHeight: { value: 400 } });
    Object.defineProperties(area, { clientWidth: { value: 1200 }, clientHeight: { value: 600 } });
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(60, 40, 800, 400));
    const box = vi.spyOn(house, "getBoundingClientRect");
    box
      .mockReturnValueOnce(new DOMRect(0, 0, 1200, 600))
      .mockReturnValue(new DOMRect(0, 0, 2400, 1200));
    act(() => result.current.changeZoom(1));
    expect(area.scrollLeft).toBeCloseTo(460);
    expect(area.scrollTop).toBeCloseTo(240);
    box.mockReturnValueOnce(new DOMRect(0, 0, 1200, 600));
    fireEvent.wheel(house, { ctrlKey: true, deltaY: -9, clientX: 20, clientY: 10 });
    expect(area.scrollLeft).toBeCloseTo(480);
    expect(area.scrollTop).toBeCloseTo(250);
  });
  it("竖屏带名单时点放大对准本层中央，不放大到画面下沿", () => {
    const { area, house, result, room } = setup();
    room.dataset.directory = "true";
    Object.defineProperties(area, { clientWidth: { value: 390 }, clientHeight: { value: 654 } });
    vi.spyOn(house, "getBoundingClientRect")
      .mockReturnValueOnce(new DOMRect(0, 0, 390, 328))
      .mockReturnValue(new DOMRect(0, 0, 1200, 1020));
    act(() => result.current.changeZoom(1));
    expect([area.scrollLeft, area.scrollTop]).toEqual([405, 183]);
  });
  it("桌面从全景开始可以双向捏合，缩到下限立即能反向，切到窄屏恢复全景", () => {
    const { house, result, rerender } = setup();
    const shrink = { ctrlKey: true, deltaY: 18 };
    rerender({ query: "", fallback: false, min: -1 });
    expect(result.current.zoom).toBe(0);
    fireEvent.wheel(house, shrink);
    expect(result.current.zoom).toBeLessThan(0);
    expect(result.current.zoom).toBeGreaterThan(-1);
    for (let i = 0; i < 4; i++) fireEvent.wheel(house, shrink);
    expect(result.current.zoom).toBe(-1);
    fireEvent.wheel(house, { ...shrink, deltaY: -3 });
    expect(result.current.zoom).toBeGreaterThan(-1);
    rerender({ query: "", fallback: false, min: 0 });
    expect(result.current.zoom).toBe(0);
    fireEvent.wheel(house, shrink);
    expect(result.current.zoom).toBe(0);
  });
  it("房间两边的空白接收捏合，对话、工具栏和普通滚动保持默认", () => {
    const { room, result } = setup();
    const wheel = { ctrlKey: true, deltaY: -14 };
    for (const className of ["studio-chat", "office-tools"]) {
      const panel = document.createElement("div");
      panel.className = className;
      room.append(panel);
      expect(fireEvent.wheel(panel, wheel)).toBe(true);
    }
    expect(fireEvent.wheel(room, { deltaY: 15 })).toBe(true);
    expect(result.current.zoom).toBe(0);
    expect(fireEvent.wheel(room, wheel)).toBe(false);
    expect(result.current.zoom).toBeGreaterThan(0);
  });
  it("同幅度张合精确回到全景，上下留白的轻微捏合不会把画面拉到指针处", () => {
    const { area, house, result, rerender } = setup();
    rerender({ query: "", fallback: false, min: -1 });
    vi.spyOn(house, "getBoundingClientRect").mockReturnValue(new DOMRect(3, 191, 634, 456));
    for (const clientY of [20, 800]) {
      for (const deltaY of [12, -12, 18, -18]) {
        const wheel = { ctrlKey: true, clientX: 320, clientY, deltaY };
        fireEvent.wheel(area, wheel);
        expect(area.scrollTop).toBeCloseTo(0);
        fireEvent.wheel(area, { ...wheel, deltaY: -deltaY });
        expect(result.current.zoom).toBe(0);
      }
    }
  });
  it("连续捏合跨过居中留白，仍对准开始时的工位；普通滚动后重取锚点", () => {
    const { area, house } = setup();
    const wheel = { ctrlKey: true, deltaY: -12, clientX: 600, clientY: 180 };
    // 800 宽的视口里，600 宽居中的场景先铺满，再超出。铺满之前横向无法滚动。
    let left = 0;
    let width = 600;
    Object.defineProperty(area, "scrollLeft", {
      get: () => left,
      set: (value) => {
        left = Math.max(0, Math.min(width - 800, value));
      },
    });
    vi.spyOn(house, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(Math.max(0, (800 - width) / 2) - left, 0, width, 400),
    );
    act(() => {
      fireEvent.wheel(house, wheel);
      width = 800;
    });
    act(() => {
      fireEvent.wheel(house, wheel);
      width = 1320;
    });
    expect(area.scrollLeft).toBeCloseTo(500);
    fireEvent.wheel(house, { deltaY: 9 });
    area.scrollLeft = 60;
    fireEvent.wheel(house, wheel);
    expect(area.scrollLeft).toBe(60);
  });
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
  it.each([true, false])("窄屏从第二层名单张开时对准本层，命中具体成员 %s", (onSeat) => {
    const { area, house } = setup();
    const layout = document.createElement("div");
    layout.className = "office-layout";
    const row = document.createElement("button");
    row.className = "office-station";
    const art = document.createElement("canvas");
    art.className = "office-art";
    row.append(art);
    layout.append(house, row);
    area.append(layout, house.cloneNode());
    // 名单位于本层背景的下方，下一层背景在视口外。
    vi.spyOn(layout, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -500, 320, 1080));
    vi.spyOn(art, "getBoundingClientRect").mockReturnValue(new DOMRect(70, -360, 20, 20));
    vi.spyOn(house, "getBoundingClientRect")
      .mockReturnValueOnce(new DOMRect(0, -500, 320, 200))
      .mockReturnValueOnce(new DOMRect(0, 100, 400, 250))
      .mockImplementation(() => new DOMRect(-area.scrollLeft, 100 - area.scrollTop, 800, 500));
    const elementFromPoint = vi.fn(() => (onSeat ? row : layout));
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: elementFromPoint,
    });
    try {
      const a = { target: row, clientX: 120, clientY: 200 };
      const b = { ...a, clientX: 200 };
      fireEvent.touchStart(area, { touches: [a, b] });
      fireEvent.touchMove(area, {
        touches: [
          { ...a, clientX: 100 },
          { ...b, clientX: 220 },
        ],
      });
      // 第一帧工位还在中点左侧，浏览器会把负滚动值截到 0。第二帧中点向右移了 10px。
      area.scrollLeft = Math.max(0, area.scrollLeft);
      fireEvent.touchMove(area, {
        touches: [
          { ...a, clientX: 80 },
          { ...b, clientX: 260 },
        ],
      });
      expect(area.scrollTop).toBe(onSeat ? 275 : 150);
      expect(area.scrollLeft).toBe(onSeat ? 30 : 230);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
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
    rerender({ query: "abc", fallback: false, min: 0 });
    expect(result.current.zoom).toBe(0);
    rerender({ query: "abc", fallback: true, min: 0 });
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
  it("停靠全景下 roomFrame 仍以取景框为准，平移后标记 moved，复位和切房间都清零", () => {
    const { area, room, result, rerender, reset } = setup();
    room.dataset.dock = "open";
    const frame = document.createElement("div");
    frame.className = "office-viewfinder";
    Object.defineProperty(frame, "clientWidth", { value: 900 });
    room.prepend(frame);
    expect(roomFrame(area)).toBe(frame);
    expect([result.current.autoFit, result.current.moved, result.current.panned]).toEqual([
      true,
      false,
      false,
    ]);
    act(() => result.current.markPanned());
    expect([result.current.autoFit, result.current.moved, result.current.panned]).toEqual([
      false,
      true,
      true,
    ]);
    reset.mockClear();
    act(() => result.current.resetZoom());
    expect([result.current.autoFit, result.current.moved, result.current.panned]).toEqual([
      true,
      false,
      false,
    ]);
    expect(reset).toHaveBeenCalledTimes(1);
    act(() => result.current.changeZoom(1));
    expect(result.current.moved).toBe(true);
    reset.mockClear();
    act(() => result.current.resetZoom());
    expect([result.current.zoom, result.current.moved]).toEqual([0, false]);
    expect(reset).toHaveBeenCalledTimes(1);
    // 切换查询时重置平移与缩放
    act(() => result.current.markPanned());
    rerender({ query: "bot", fallback: false, min: 0 });
    expect([result.current.panned, result.current.autoFit]).toEqual([false, true]);
  });
  it("全景档可直接拖拽平移，从工位起手超过阈值才拖并吞掉误点，Esc 还原、失焦/外松不卡住", () => {
    const clicked = vi.fn();
    const panned = vi.fn();
    const cancelled = vi.fn();
    const floor = document.createElement("div");
    floor.className = "office-floor";
    const desk = document.createElement("button");
    desk.type = "button";
    desk.className = "office-screen";
    desk.textContent = "Bot";
    desk.addEventListener("click", clicked);
    floor.append(desk);
    document.body.append(floor);
    floor.scrollLeft = 300;
    floor.scrollTop = 200;
    const ref = { current: floor };
    const { result, rerender } = renderHook(
      ({ pannable }) => useRoomPan(ref, pannable, false, panned, cancelled),
      { initialProps: { pannable: true } },
    );
    const pointer = (
      target: Element | Window,
      type: string,
      clientX: number,
      clientY: number,
      extra: { button?: number; buttons?: number; pointerId?: number; pointerType?: string } = {},
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        button: extra.button ?? 0,
        buttons: extra.buttons ?? 1,
      });
      const decorated = Object.assign(event, {
        pointerId: extra.pointerId ?? 1,
        pointerType: extra.pointerType ?? "mouse",
      });
      if (type === "pointerdown") {
        Object.defineProperty(decorated, "currentTarget", { value: floor });
        Object.defineProperty(decorated, "target", { value: target });
        act(() =>
          result.current.onPointerDown(
            decorated as unknown as Parameters<typeof result.current.onPointerDown>[0],
          ),
        );
      } else {
        fireEvent(target, decorated);
      }
    };
    // 小于 5px 抖动不算拖拽，正常触发工位点击
    pointer(desk, "pointerdown", 100, 100);
    pointer(window, "pointermove", 102, 103);
    pointer(window, "pointerup", 102, 103);
    fireEvent.click(desk);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(panned).not.toHaveBeenCalled();
    expect(floor.scrollLeft).toBe(300);

    // 从工位上拖动超过阈值：进入平移，松手后吞掉本次误点击
    pointer(desk, "pointerdown", 100, 100);
    pointer(window, "pointermove", 160, 140);
    expect(result.current.panning).toBe(true);
    expect(document.body.classList.contains("panning-room")).toBe(true);
    expect(panned).toHaveBeenCalledTimes(1);
    expect([floor.scrollLeft, floor.scrollTop]).toEqual([240, 160]);
    pointer(window, "pointerup", 160, 140);
    expect(result.current.panning).toBe(false);
    expect(document.body.classList.contains("panning-room")).toBe(false);
    // 松手紧跟的 click 被吞掉，下一次正常点击不受影响
    fireEvent.click(desk);
    expect(clicked).toHaveBeenCalledTimes(1);
    pointer(desk, "pointerdown", 160, 140);
    pointer(window, "pointerup", 160, 140);
    fireEvent.click(desk);
    expect(clicked).toHaveBeenCalledTimes(2);

    // 拖拽中途按 Esc 还原拖拽前位置并通知取消
    pointer(floor, "pointerdown", 200, 200);
    pointer(window, "pointermove", 280, 260);
    expect([floor.scrollLeft, floor.scrollTop]).toEqual([160, 100]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect([floor.scrollLeft, floor.scrollTop]).toEqual([240, 160]);
    expect(document.body.classList.contains("panning-room")).toBe(false);
    expect(cancelled).toHaveBeenCalledWith(floor, false);

    // 窗口外松手回来 buttons=0 立即结束，不再跟着移动
    pointer(floor, "pointerdown", 200, 200);
    pointer(window, "pointermove", 240, 220);
    expect(document.body.classList.contains("panning-room")).toBe(true);
    pointer(window, "pointermove", 320, 300, { buttons: 0 });
    expect(document.body.classList.contains("panning-room")).toBe(false);
    expect([floor.scrollLeft, floor.scrollTop]).toEqual([200, 140]);

    // 中键拖拽同样可用；切不可平移时立即清理拖拽态
    pointer(floor, "pointerdown", 100, 100, { button: 1, buttons: 4 });
    pointer(window, "pointermove", 70, 80, { buttons: 4 });
    expect([floor.scrollLeft, floor.scrollTop]).toEqual([230, 160]);
    rerender({ pannable: false });
    expect(document.body.classList.contains("panning-room")).toBe(false);
  });
});

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COLLAPSE_OVERSHOOT,
  PANEL_LIMITS,
  PanelResizer,
  usePanelWidths,
  type ResizablePanel,
} from "./panel-resizer";

// jsdom 没有 PointerEvent：用 MouseEvent 顶上，拖把手时才有 clientX / clientY / pointerType
if (typeof window.PointerEvent === "undefined") {
  class PointerEventShim extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "";
    }
  }
  window.PointerEvent = PointerEventShim as unknown as typeof PointerEvent;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("panel widths", () => {
  it("never go below the design width, cap at the max, and persist", () => {
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    expect(result.current.widths).toEqual({ rooms: 260, members: 268, preview: 560 });
    act(() => result.current.resize("rooms", 120));
    expect(result.current.widths.rooms).toBe(PANEL_LIMITS.rooms.min);
    act(() => result.current.resize("rooms", 999));
    expect(result.current.widths.rooms).toBe(PANEL_LIMITS.rooms.max);
    act(() => result.current.resize("members", 400));
    expect(localStorage.getItem(PANEL_LIMITS.members.key)).toBe("400");
    // 窗口窄时给对话区留出位置，但不会比默认宽度更窄
    Object.defineProperty(window, "innerWidth", { value: 1300, configurable: true });
    act(() => result.current.resize("members", 560));
    expect(result.current.widths.members).toBe(1300 - 480 - 420);
    Object.defineProperty(window, "innerWidth", { value: 1100, configurable: true });
    act(() => result.current.resize("members", 560));
    expect(result.current.widths.members).toBe(PANEL_LIMITS.members.min);
    // 停靠的预览栏默认更宽，同样给对话区和房间栏留位置
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    act(() => result.current.resize("preview", 2000));
    expect(result.current.widths.preview).toBe(1600 - 480 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.preview.key)).toBe(String(1600 - 480 - 420));
  });

  it("房间栏：成员栏是抽屉的窗口（不宽于 1100px）里不用给它让位置，平板上也拖得宽；对话区照旧至少留 420px", () => {
    // iPad 横屏。以前照减成员栏的 320px：1024 - 320 - 420 = 284，从 260 只拖得动 24px（rd #12916）
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("rooms", 284));
    act(() => result.current.resize("rooms", 400));
    expect(result.current.widths.rooms).toBe(400);
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(480);
    // 窗口更窄时上限跟着对话区的最小宽度走，不会把对话区挤没
    Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(800 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe(String(800 - 420));
  });

  it("宽窗口里成员栏收起时同样不让位置；没收起时照旧两边一起算", () => {
    localStorage.setItem(PANEL_LIMITS.members.key, "320");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    const { result, rerender } = renderHook(
      ({ hidden }: { hidden: boolean }) => usePanelWidths({ membersColumnHidden: hidden }),
      { initialProps: { hidden: false } },
    );
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(1200 - 320 - 420);
    rerender({ hidden: true });
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(480);
    // 成员栏自己的算法不变：给对话区和房间栏留位置
    act(() => result.current.resize("rooms", 300));
    act(() => result.current.resize("members", 400));
    expect(result.current.widths.members).toBe(400);
    act(() => result.current.resize("members", 900));
    expect(result.current.widths.members).toBe(1200 - 300 - 420);
  });

  it("拖宽后窗口变窄（iPad 转竖屏）：房间栏按现在放得下的宽度显示，记下的宽度不动，转回去还是拖的那个", () => {
    localStorage.setItem(PANEL_LIMITS.members.key, "320");
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("rooms", 480));
    expect(result.current.widths.rooms).toBe(480);
    const turn = (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      act(() => window.dispatchEvent(new Event("resize")));
    };
    // 以前还是 480，对话区只剩 288px（rd-bee3 review 时发现）
    turn(768);
    expect(result.current.widths.rooms).toBe(768 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("480");
    // 转回横屏：还是拖的那个
    turn(1024);
    expect(result.current.widths.rooms).toBe(480);
    // 宽窗口里成员栏没收起时，显示的宽度照旧给它留位置（电脑上一直有的同一个坑：1101 宽存着 480 时对话区只剩 301）
    turn(1200);
    expect(result.current.widths.rooms).toBe(1200 - 320 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("480");
  });

  it("窗口变窄时只有房间栏跟着收：成员栏、预览栏记多少显示多少", () => {
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("members", 520));
    act(() => result.current.resize("preview", 900));
    Object.defineProperty(window, "innerWidth", { value: 1300, configurable: true });
    act(() => window.dispatchEvent(new Event("resize")));
    expect(result.current.widths.members).toBe(520);
    expect(result.current.widths.preview).toBe(900);
  });

  it("drags from the inner edge, double-click resets, arrows nudge", () => {
    const resized: Array<[string, number]> = [];
    render(
      <PanelResizer
        panel="members"
        width={360}
        onResize={(panel, w) => resized.push([panel, w])}
      />,
    );
    const handle = screen.getByRole("separator", { name: "调整成员栏宽度" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.doubleClick(handle);
    // 右侧栏往左是变宽
    expect(resized).toEqual([
      ["members", 376],
      ["members", 268],
    ]);
  });

  it("rooms panel defaults to 260, narrows to min 220, and double-click resets to 260", () => {
    const resized: Array<[string, number]> = [];
    render(
      <PanelResizer panel="rooms" width={220} onResize={(panel, w) => resized.push([panel, w])} />,
    );
    const handle = screen.getByRole("separator", { name: "调整房间栏宽度" });
    expect(handle.getAttribute("aria-valuemin")).toBe(String(PANEL_LIMITS.rooms.min));
    fireEvent.doubleClick(handle);
    expect(resized).toEqual([["rooms", PANEL_LIMITS.rooms.default]]);
  });

  it("preview panel double-click resets to its own default width", () => {
    const resized: Array<[string, number]> = [];
    render(
      <div style={{ width: 500 }}>
        <PanelResizer
          panel="preview"
          width={900}
          onResize={(panel, w) => resized.push([panel, w])}
        />
      </div>,
    );
    const handle = screen.getByRole("separator", { name: "调整预览栏宽度" });
    fireEvent.doubleClick(handle);
    expect(resized).toEqual([["preview", PANEL_LIMITS.preview.default]]);
  });
});

describe("拖动把手", () => {
  /** 在把手上按下、依次划过几个点、松开；返回记下的宽度和拖动中把手的 class、body 的 class */
  function drag(pointerType: "mouse" | "touch", points: Array<[number, number]>) {
    const resized: number[] = [];
    render(<PanelResizer panel="rooms" width={260} onResize={(_panel, w) => resized.push(w)} />);
    const handle = screen.getByRole("separator", { name: "调整房间栏宽度" });
    // jsdom 没有指针捕获
    handle.setPointerCapture = vi.fn();
    const seen: boolean[] = [];
    const [start, ...moves] = points;
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 7,
      pointerType,
      clientX: start![0],
      clientY: start![1],
    });
    for (const [clientX, clientY] of moves) {
      fireEvent.pointerMove(handle, { pointerId: 7, pointerType, clientX, clientY });
      seen.push(
        handle.classList.contains("dragging") && document.body.classList.contains("resizing-panel"),
      );
    }
    fireEvent.pointerUp(handle, { pointerId: 7, pointerType });
    return {
      resized,
      seen,
      after:
        handle.classList.contains("dragging") || document.body.classList.contains("resizing-panel"),
    };
  }

  it("鼠标一动就跟手，和原来一样", () => {
    const result = drag("mouse", [
      [300, 200],
      [301, 260],
      [330, 150],
    ]);
    // 左侧栏往右拖是变宽；竖着的偏移不算
    expect(result.resized).toEqual([261, 290]);
    expect(result.seen).toEqual([true, true]);
    expect(result.after).toBe(false);
  });

  it("手指先划过 6px 再定方向：横着拖才改宽度，从按下的位置算", () => {
    const result = drag("touch", [
      [300, 200],
      [303, 203],
      [310, 203],
      [330, 244],
      [290, 244],
    ]);
    // 没过 6px 不动；定成横向的那一下从按下点算 260 + 10，之后竖着偏多少都不管；往回收也能拖
    expect(result.resized).toEqual([270, 290, 250]);
    // 没定方向的那一下不算在拖
    expect(result.seen).toEqual([false, true, true, true]);
    expect(result.after).toBe(false);
  });

  it("手指竖着划（想在边上滚列表、没对准落到把手上）不改宽度", () => {
    const result = drag("touch", [
      [300, 200],
      [301, 203],
      [302, 220],
      [340, 280],
    ]);
    expect(result.resized).toEqual([]);
    expect(result.seen).toEqual([false, false, false]);
    expect(result.after).toBe(false);
  });
});

describe("拖过头收起（rd-mini #1728）", () => {
  type Step = [number, number] | "cancel";
  /**
   * 在把手上按下、依次划过几个点，最后松开（或者被系统打断：pointercancel）。
   * 每一步之后记下是不是在「松开收起」的状态：分隔线带 collapse-armed，栏上有「松开收起」
   */
  function drag(
    panel: ResizablePanel,
    width: number,
    points: Step[],
    {
      pointerType = "mouse",
      collapsible = true,
    }: { pointerType?: "mouse" | "touch"; collapsible?: boolean } = {},
  ) {
    const collapsed: number[] = [];
    const resized: number[] = [];
    const label = {
      rooms: "调整房间栏宽度",
      members: "调整成员栏宽度",
      preview: "调整预览栏宽度",
    }[panel];
    render(
      <PanelResizer
        panel={panel}
        width={width}
        onResize={(_panel, w) => resized.push(w)}
        {...(collapsible ? { onCollapse: (before: number) => collapsed.push(before) } : {})}
      />,
    );
    const handle = screen.getByRole("separator", { name: label });
    handle.setPointerCapture = vi.fn();
    const armed: boolean[] = [];
    const [start, ...rest] = points as [[number, number], ...Step[]];
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 3,
      pointerType,
      clientX: start[0],
      clientY: start[1],
    });
    let ended = false;
    for (const step of rest) {
      if (step === "cancel") {
        fireEvent.pointerCancel(handle, { pointerId: 3, pointerType });
        ended = true;
        break;
      }
      fireEvent.pointerMove(handle, {
        pointerId: 3,
        pointerType,
        clientX: step[0],
        clientY: step[1],
      });
      const hint = screen.queryByText("松开收起");
      expect(Boolean(hint)).toBe(handle.classList.contains("collapse-armed"));
      armed.push(Boolean(hint));
    }
    if (!ended) fireEvent.pointerUp(handle, { pointerId: 3, pointerType });
    return {
      armed,
      collapsed,
      resized,
      hintAfter: screen.queryByText("松开收起") !== null,
      armedAfter: handle.classList.contains("collapse-armed"),
    };
  }

  const min = PANEL_LIMITS.rooms.min;

  it("到最窄后没多拖够门槛：只是停在最窄，松手不收起", () => {
    // 从 300 往左拖到最窄（220）是调宽度，再往左 79px 还不到门槛
    const toMin = 300 - min;
    const result = drag("rooms", 300, [
      [500, 100],
      [500 - toMin, 100],
      [500 - toMin - (COLLAPSE_OVERSHOOT - 1), 100],
    ]);
    expect(result.resized).toEqual([min, min - COLLAPSE_OVERSHOOT + 1]);
    expect(result.armed).toEqual([false, false]);
    expect(result.collapsed).toEqual([]);
  });

  it("过了门槛：栏上写「松开收起」，松手收起，交回拖动前记下的宽度", () => {
    localStorage.setItem(PANEL_LIMITS.rooms.key, "300");
    const toMin = 300 - min;
    const result = drag("rooms", 300, [
      [500, 100],
      [500 - toMin, 100],
      [500 - toMin - COLLAPSE_OVERSHOOT, 100],
      [200, 100],
    ]);
    expect(result.armed).toEqual([false, true, true]);
    expect(result.collapsed).toEqual([300]);
    // 松手后提示撤掉
    expect(result.hintAfter).toBe(false);
    expect(result.armedAfter).toBe(false);
  });

  it("过了门槛又拖回来：提示撤掉，松手不收起", () => {
    const result = drag("rooms", min, [
      [500, 100],
      [500 - COLLAPSE_OVERSHOOT - 20, 100],
      [500 - COLLAPSE_OVERSHOOT + 10, 100],
      [480, 100],
    ]);
    expect(result.armed).toEqual([true, false, false]);
    expect(result.collapsed).toEqual([]);
    expect(result.hintAfter).toBe(false);
  });

  it("拖动被系统打断（pointercancel）时不收起", () => {
    const result = drag("rooms", min, [[500, 100], [300, 100], "cancel"]);
    expect(result.armed).toEqual([true]);
    expect(result.collapsed).toEqual([]);
    expect(result.hintAfter).toBe(false);
    expect(document.body.classList.contains("resizing-panel")).toBe(false);
  });

  it("成员栏往右拖过头收起", () => {
    const membersMin = PANEL_LIMITS.members.min;
    const result = drag("members", 400, [
      [900, 100],
      [900 + (400 - membersMin) + COLLAPSE_OVERSHOOT - 1, 100],
      [900 + (400 - membersMin) + COLLAPSE_OVERSHOOT, 100],
    ]);
    expect(result.armed).toEqual([false, true]);
    expect(result.collapsed).toHaveLength(1);
  });

  it("预览栏（没传 onCollapse）拖再远也只停在最窄", () => {
    const result = drag(
      "preview",
      PANEL_LIMITS.preview.min,
      [
        [900, 100],
        [1400, 100],
      ],
      { collapsible: false },
    );
    expect(result.armed).toEqual([false]);
    expect(result.collapsed).toEqual([]);
  });

  it("手指照旧先定方向：竖着划不收起，横着拖过头收起", () => {
    const vertical = drag(
      "rooms",
      260,
      [
        [500, 100],
        [498, 160],
        [300, 400],
      ],
      { pointerType: "touch" },
    );
    expect(vertical.resized).toEqual([]);
    expect(vertical.collapsed).toEqual([]);
    cleanup();
    const horizontal = drag(
      "rooms",
      min,
      [
        [500, 100],
        [490, 102],
        [500 - COLLAPSE_OVERSHOOT, 130],
      ],
      { pointerType: "touch" },
    );
    expect(horizontal.armed).toEqual([false, true]);
    expect(horizontal.collapsed).toHaveLength(1);
  });

  it("悬停说明写着能拖到底收起；预览栏照旧", () => {
    render(<PanelResizer panel="rooms" width={260} onResize={vi.fn()} onCollapse={vi.fn()} />);
    render(<PanelResizer panel="preview" width={560} onResize={vi.fn()} />);
    const description = (name: string) => {
      const handle = screen.getByRole("separator", { name });
      return document.getElementById(handle.getAttribute("aria-describedby")!)?.textContent;
    };
    expect(description("调整房间栏宽度")).toBe("拖动调整宽度，拖到底收起，双击恢复默认");
    expect(description("调整预览栏宽度")).toBe("拖动调整宽度，双击恢复默认");
  });

  it("键盘 ←/→ 只调宽度，不收起", () => {
    const onResize = vi.fn();
    const onCollapse = vi.fn();
    render(<PanelResizer panel="rooms" width={260} onResize={onResize} onCollapse={onCollapse} />);
    const handle = screen.getByRole("separator", { name: "调整房间栏宽度" });
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onResize).toHaveBeenLastCalledWith("rooms", 260 - 16);
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it("收起后记下的宽度不变：拖到最窄那一路改的不算，再展开还是原来的", () => {
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    localStorage.setItem(PANEL_LIMITS.rooms.key, "420");
    const collapsed: ResizablePanel[] = [];
    function Sidebar() {
      const { widths, resize, restore } = usePanelWidths();
      return (
        <PanelResizer
          panel="rooms"
          width={widths.rooms}
          onResize={resize}
          onCollapse={(before) => {
            restore("rooms", before);
            collapsed.push("rooms");
          }}
        />
      );
    }
    render(<Sidebar />);
    const handle = screen.getByRole("separator", { name: "调整房间栏宽度" });
    handle.setPointerCapture = vi.fn();
    expect(handle.getAttribute("aria-valuenow")).toBe("420");
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 600, clientY: 100 });
    // 先拖到最窄：这一路是在调宽度，记下的跟着变
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 600 - (420 - min), clientY: 100 });
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe(String(min));
    // 再拖过头、松手：收起，宽度放回 420
    fireEvent.pointerMove(handle, {
      pointerId: 1,
      clientX: 600 - (420 - min) - COLLAPSE_OVERSHOOT,
      clientY: 100,
    });
    expect(screen.queryByText("松开收起")).not.toBeNull();
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(collapsed).toEqual(["rooms"]);
    expect(handle.getAttribute("aria-valuenow")).toBe("420");
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("420");
  });

  it("窄窗口里房间栏显示得比记下的窄：收起时放回的是记下的，不是看到的", () => {
    // 1200 宽、成员栏占着 320：房间栏最多 1200 - 320 - 420 = 460，记着 480
    localStorage.setItem(PANEL_LIMITS.members.key, "320");
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    localStorage.setItem(PANEL_LIMITS.rooms.key, "480");
    const { result } = renderHook(() => usePanelWidths());
    expect(result.current.widths.rooms).toBe(460);
    act(() => result.current.resize("rooms", min));
    act(() => result.current.restore("rooms", 480));
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("480");
    expect(result.current.widths.rooms).toBe(460);
  });
});

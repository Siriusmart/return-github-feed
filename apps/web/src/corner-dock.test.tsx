// @vitest-environment jsdom

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CORNER_DOCK_FRAME,
  CornerDock,
  DOCK_PAD,
  dockInset,
  dockRect,
  resetCornerDockForTest,
} from "./corner-dock";

/** 卡片里自己记着的状态：挪到那一页、再挪回来都不能丢 */
function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount((value) => value + 1)}>
      点了 {count} 次
    </button>
  );
}

/** 本机页面里原位那一列（看不见的空列）和挪过去的那一列各自的大小 */
function stubBoxes(ghost = { left: 904, bottom: 724, width: 360 }, height = 150) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("corner-dock-ghost"))
      return {
        left: ghost.left,
        right: ghost.left + ghost.width,
        top: ghost.bottom,
        bottom: ghost.bottom,
        width: ghost.width,
        height: 0,
        x: ghost.left,
        y: ghost.bottom,
        toJSON: () => ({}),
      } as DOMRect;
    if (this.classList.contains("corner-dock"))
      return { width: ghost.width, height, top: 0, left: 0, right: 0, bottom: 0 } as DOMRect;
    return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 } as DOMRect;
  });
}

/** 桌面端开的那一页：jsdom 里用一个同源的 iframe 代替 */
function stubOverlayWindow() {
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const popup = frame.contentWindow!;
  const open = vi.spyOn(window, "open").mockImplementation(() => popup);
  return { popup, doc: () => popup.document, open, frame };
}

let observed: Array<() => void> = [];
beforeEach(() => {
  observed = [];
  // 那一页的 ResizeObserver：记下回调，测试里手动触发
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observed.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  document.documentElement.setAttribute("data-theme", "dark");
  document.documentElement.setAttribute("lang", "zh-CN");
  document.documentElement.setAttribute("data-titlebar", "mac");
});

afterEach(() => {
  cleanup();
  resetCornerDockForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const node of document.head.querySelectorAll("[data-test-style]")) node.remove();
  for (const frame of document.querySelectorAll("iframe")) frame.remove();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-titlebar");
});

describe("dockRect", () => {
  it("原位那一列的左边、底边、宽度加上排出来的高度，四周多留一圈放阴影", () => {
    expect(dockRect({ left: 904, bottom: 724, width: 360 }, 150)).toEqual({
      x: 904 - DOCK_PAD,
      y: 724 - 150 - DOCK_PAD,
      width: 360 + DOCK_PAD * 2,
      height: 150 + DOCK_PAD * 2,
    });
  });

  it("窄窗口里离窗口左边不到一圈：左边只留到窗口边上，那一块不会被裁、里面的提示不偏", () => {
    expect(dockRect({ left: 8, bottom: 712, width: 684 }, 150)).toEqual({
      x: 0,
      y: 712 - 150 - DOCK_PAD,
      width: 684 + 8 + DOCK_PAD,
      height: 150 + DOCK_PAD * 2,
    });
    expect(dockInset({ left: 8 })).toBe(8);
    expect(dockInset({ left: 904 })).toBe(DOCK_PAD);
    expect(dockInset({ left: -4 })).toBe(0);
  });

  it("没有提示（高度 0）时不占位", () => {
    expect(dockRect({ left: 904, bottom: 724, width: 360 }, 0)).toBeNull();
    expect(dockRect({ left: 904, bottom: 724, width: 0 }, 150)).toBeNull();
  });
});

describe("CornerDock", () => {
  it("平时就在本机页面里原来的位置（右下角那一列）", () => {
    const open = vi.spyOn(window, "open");
    const { container } = render(
      <CornerDock>
        <Counter />
      </CornerDock>,
    );
    const dock = container.querySelector(".corner-dock-anchor > .corner-dock");
    expect(dock?.className).toBe("corner-dock");
    expect(dock?.contains(screen.getByRole("button", { name: "点了 0 次" }))).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("悬浮提醒避开子会话导航和展开的草稿，关闭后撤掉位置和高度限制", () => {
    const list = document.createElement("div");
    let top = 52;
    let height = 300;
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, top, 800, height),
    );
    const { container, rerender } = render(
      <CornerDock messageList={list}>
        <Counter />
      </CornerDock>,
    );
    const dock = container.querySelector<HTMLElement>(".corner-dock")!;
    const limit = () => dock.style.getPropertyValue("--message-list-height");
    const offset = () => dock.style.getPropertyValue("--message-list-top");
    expect(offset()).toBe("52px");
    expect(limit()).toBe("300px");
    top = 85;
    height = 26;
    observed[0]!();
    expect(offset()).toBe("85px");
    expect(limit()).toBe("26px");
    rerender(
      <CornerDock messageList={null}>
        <Counter />
      </CornerDock>,
    );
    expect(limit()).toBe("");
    expect(offset()).toBe("");
  });

  it("首个会话出现或最后一个归档时，列表即使一直是 26px 高也要移动提醒", async () => {
    const panel = document.createElement("div");
    const list = document.createElement("div");
    const summary = document.createElement("div");
    panel.append(list);
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, summary.parentNode ? 85 : 52, 700, 26),
    );
    const { container, rerender } = render(
      <CornerDock messageList={list}>
        <Counter />
      </CornerDock>,
    );
    const dock = container.querySelector<HTMLElement>(".corner-dock")!;
    const offset = () => dock.style.getPropertyValue("--message-list-top");
    expect(offset()).toBe("52px");
    panel.prepend(summary);
    await Promise.resolve();
    expect(offset()).toBe("85px");
    summary.remove();
    await Promise.resolve();
    expect(offset()).toBe("52px");
    rerender(
      <CornerDock messageList={null}>
        <Counter />
      </CornerDock>,
    );
    panel.prepend(summary);
    await Promise.resolve();
    expect(offset()).toBe("");
  });

  it("老版本桌面端（挪不上去）：右边放着别人的房间时放到左下角的侧栏上，宽度不超过侧栏", () => {
    const { container, rerender } = render(
      <CornerDock besideWidth={236}>
        <Counter />
      </CornerDock>,
    );
    const dock = container.querySelector<HTMLElement>(".corner-dock")!;
    expect(dock.className).toBe("corner-dock beside-remote");
    expect(dock.style.getPropertyValue("--dock-width")).toBe("236px");
    rerender(
      <CornerDock>
        <Counter />
      </CornerDock>,
    );
    expect(dock.className).toBe("corner-dock");
    expect(dock.style.getPropertyValue("--dock-width")).toBe("");
  });

  it("盖到别人的房间上：整列挪进桌面端开的那一页，样式、深浅色跟过去，位置报给桌面端；切回来挪回原处，状态都在", async () => {
    stubBoxes();
    const overlay = stubOverlayWindow();
    const style = document.createElement("style");
    style.dataset.testStyle = "";
    style.textContent = ".attention-toast { color: red; }";
    const link = document.createElement("link");
    link.dataset.testStyle = "";
    link.rel = "stylesheet";
    link.href = "/assets/index.css";
    document.head.append(style, link);
    const report = vi.fn();

    const { container, rerender } = render(
      <CornerDock>
        <Counter />
      </CornerDock>,
    );
    fireEvent.click(screen.getByRole("button", { name: "点了 0 次" }));
    expect(screen.getByRole("button", { name: "点了 1 次" })).toBeTruthy();

    rerender(
      <CornerDock over={report} besideWidth={236}>
        <Counter />
      </CornerDock>,
    );
    expect(overlay.open).toHaveBeenCalledWith("about:blank", CORNER_DOCK_FRAME);
    const doc = overlay.doc();
    // 整列在那一页里，本机页面里只剩原位那个看不见的空列；能盖上去时不放到侧栏上
    const moved = doc.body.querySelector<HTMLElement>(".corner-dock")!;
    expect(moved.className).toBe("corner-dock");
    expect(moved.textContent).toBe("点了 1 次");
    expect(container.querySelector(".corner-dock-ghost")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".corner-dock-ghost")?.childElementCount).toBe(0);
    expect(screen.queryByRole("button", { name: /点了/ })).toBeNull();
    // 样式表、语言、深浅色搬过去；标题栏让位这类只管本机页面布局的不搬
    expect(doc.head.querySelector("style")?.textContent).toBe(".attention-toast { color: red; }");
    expect(doc.head.querySelector('link[rel="stylesheet"]')?.getAttribute("href")).toBe(
      "/assets/index.css",
    );
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(doc.documentElement.getAttribute("lang")).toBe("zh-CN");
    expect(doc.documentElement.classList.contains("corner-dock-overlay")).toBe(true);
    expect(doc.documentElement.hasAttribute("data-titlebar")).toBe(false);
    expect(doc.documentElement.style.getPropertyValue("--dock-width")).toBe("360px");
    expect(doc.documentElement.style.getPropertyValue("--dock-left")).toBe(`${DOCK_PAD}px`);
    // 样式表还没载入好：排出来的高度不对，先不显示
    expect(report).toHaveBeenLastCalledWith(null);

    await act(async () => {
      doc.head.querySelector("link")!.dispatchEvent(new Event("load"));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(report).toHaveBeenLastCalledWith({
      x: 904 - DOCK_PAD,
      y: 724 - 150 - DOCK_PAD,
      width: 360 + DOCK_PAD * 2,
      height: 150 + DOCK_PAD * 2,
    });

    // 在那一页里照常能点，React 照常更新
    fireEvent.click(moved.querySelector("button")!);
    expect(moved.textContent).toBe("点了 2 次");

    // 本机页面换了深浅色、加了样式：跟着变
    document.documentElement.setAttribute("data-theme", "light");
    const late = document.createElement("style");
    late.dataset.testStyle = "";
    late.textContent = ".update-card { color: blue; }";
    document.head.append(late);
    await act(async () => {
      await Promise.resolve();
    });
    expect(doc.documentElement.getAttribute("data-theme")).toBe("light");
    expect([...doc.head.querySelectorAll("style")].map((node) => node.textContent)).toEqual([
      ".attention-toast { color: red; }",
      ".update-card { color: blue; }",
    ]);
    // 搬过的 <link> 不重新插（重新插会重新载入、中间一下没样式）
    expect(doc.head.querySelectorAll("link")).toHaveLength(1);

    // 那一列变高了（来了新提示）：重新报
    stubBoxes(undefined, 230);
    await act(async () => {
      for (const callback of observed) callback();
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ y: 724 - 230 - DOCK_PAD, height: 230 + DOCK_PAD * 2 }),
    );

    // 切回本机房间：挪回原处，报 null，状态还在
    rerender(
      <CornerDock>
        <Counter />
      </CornerDock>,
    );
    expect(report).toHaveBeenLastCalledWith(null);
    expect(doc.body.querySelector(".corner-dock")).toBeNull();
    expect(container.querySelector(".corner-dock-anchor > .corner-dock")).toBe(moved);
    expect(screen.getByRole("button", { name: "点了 2 次" })).toBeTruthy();

    // 再切过去：用开着的那一页，不重开
    rerender(
      <CornerDock over={report}>
        <Counter />
      </CornerDock>,
    );
    expect(overlay.open).toHaveBeenCalledTimes(1);
    expect(doc.body.querySelector(".corner-dock")).toBe(moved);
    expect(doc.head.querySelectorAll("link")).toHaveLength(1);
  });

  it("桌面端说能盖上去、那一页却没开出来：照老版本的办法放到左下角的侧栏上", () => {
    stubBoxes();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const report = vi.fn();
    const { container } = render(
      <CornerDock over={report} besideWidth={236}>
        <Counter />
      </CornerDock>,
    );
    expect(open).toHaveBeenCalledTimes(1);
    const dock = container.querySelector<HTMLElement>(".corner-dock-anchor > .corner-dock")!;
    expect(dock.className).toBe("corner-dock beside-remote");
    expect(dock.contains(screen.getByRole("button", { name: "点了 0 次" }))).toBe(true);
    expect(report).not.toHaveBeenCalled();
  });

  it("卸掉时那一列跟着没了，报 null", () => {
    stubBoxes();
    const overlay = stubOverlayWindow();
    const report = vi.fn();
    const { unmount } = render(
      <CornerDock over={report}>
        <Counter />
      </CornerDock>,
    );
    expect(overlay.doc().body.querySelector(".corner-dock")).not.toBeNull();
    unmount();
    expect(report).toHaveBeenLastCalledWith(null);
    expect(overlay.doc().body.querySelector(".corner-dock")).toBeNull();
  });
});

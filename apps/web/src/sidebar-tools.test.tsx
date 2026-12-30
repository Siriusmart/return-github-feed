// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocalePreference } from "./i18n";
import { MIN_TOOL_SLOT_WIDTH, SidebarToolsBar, visibleToolCount } from "./sidebar-tools";

type ResizeObserverStub = {
  fire: (width: number) => void;
  observerCount: () => number;
  restore: () => void;
};

/** 替身 ResizeObserver + nav 宽度：模拟拖动左侧栏变窄、变宽 */
function stubToolbarWidth(initialWidth: number): ResizeObserverStub {
  let width = initialWidth;
  let callback: ResizeObserverCallback | undefined;
  let observed: Element | undefined;
  let created = 0;
  const OriginalRO = globalThis.ResizeObserver;
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const w = this.classList.contains("sidebar-tools") ? width : 0;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: w,
        bottom: 50,
        width: w,
        height: 50,
        toJSON: () => ({}),
      } as DOMRect;
    });

  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      created += 1;
      callback = cb;
    }
    observe(target: Element) {
      observed = target;
    }
    unobserve() {}
    disconnect() {
      observed = undefined;
    }
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

  return {
    fire(nextWidth: number) {
      width = nextWidth;
      if (callback && observed) {
        act(() => {
          callback!(
            [
              {
                target: observed!,
                contentRect: { width: nextWidth, height: 50 } as DOMRectReadOnly,
              } as ResizeObserverEntry,
            ],
            {} as ResizeObserver,
          );
        });
      }
    },
    observerCount() {
      return created;
    },
    restore() {
      rectSpy.mockRestore();
      globalThis.ResizeObserver = OriginalRO;
    },
  };
}

afterEach(() => {
  cleanup();
  setLocalePreference("zh-CN");
  localStorage.clear();
});

describe("visibleToolCount", () => {
  it("容器未量出宽度或只有 1 项时返回全部，不误收", () => {
    expect(visibleToolCount({ containerWidth: 0, itemWidths: [30, 30, 30, 30, 30] })).toBe(5);
    expect(visibleToolCount({ containerWidth: -10, itemWidths: [30, 30, 30] })).toBe(3);
    expect(visibleToolCount({ containerWidth: 20, itemWidths: [40] })).toBe(1);
    expect(visibleToolCount({ containerWidth: 244, itemWidths: [] })).toBe(0);
  });

  it("5 项工具：260px 侧栏（内宽 244px）全部直出；放不下时切 3 主入口 + 更多（至少收 2 项）", () => {
    const five = [22, 44, 22, 37, 33];
    // 5 * 44 + 4 * 2 = 228
    expect(visibleToolCount({ containerWidth: 244, itemWidths: five, moreWidth: 22 })).toBe(5);
    expect(visibleToolCount({ containerWidth: 228, itemWidths: five, moreWidth: 22 })).toBe(5);
    // 227px 放不下 5 格，不能只收 1 项（4+1 仍是 5 格），直接收 2 项成 3 + 更多（4 * 44 + 3 * 2 = 182）
    expect(visibleToolCount({ containerWidth: 227, itemWidths: five, moreWidth: 22 })).toBe(3);
    expect(visibleToolCount({ containerWidth: 204, itemWidths: five, moreWidth: 22 })).toBe(3);
    expect(visibleToolCount({ containerWidth: 182, itemWidths: five, moreWidth: 22 })).toBe(3);
    // 继续缩窄按可用格数逐级收起：2 + 更多（136）、1 + 更多（90）、仅更多
    expect(visibleToolCount({ containerWidth: 181, itemWidths: five, moreWidth: 22 })).toBe(2);
    expect(visibleToolCount({ containerWidth: 136, itemWidths: five, moreWidth: 22 })).toBe(2);
    expect(visibleToolCount({ containerWidth: 135, itemWidths: five, moreWidth: 22 })).toBe(1);
    expect(visibleToolCount({ containerWidth: 90, itemWidths: five, moreWidth: 22 })).toBe(1);
    expect(visibleToolCount({ containerWidth: 89, itemWidths: five, moreWidth: 22 })).toBe(0);
  });

  it("4 项工具在 220px 侧栏（内宽 204px）仍全部直出，更窄才收成 2 + 更多", () => {
    const four = [44, 22, 37, 33];
    expect(visibleToolCount({ containerWidth: 204, itemWidths: four, moreWidth: 22 })).toBe(4);
    expect(visibleToolCount({ containerWidth: 182, itemWidths: four, moreWidth: 22 })).toBe(4);
    expect(visibleToolCount({ containerWidth: 181, itemWidths: four, moreWidth: 22 })).toBe(2);
  });

  it("未来扩到 6 项：260px 自动收成 4 + 更多，拖宽到 310px 全部展开", () => {
    const six = [22, 44, 22, 37, 33, 30];
    // 6 * 44 + 5 * 2 = 274；5 格只需 228
    expect(visibleToolCount({ containerWidth: 244, itemWidths: six, moreWidth: 22 })).toBe(4);
    expect(visibleToolCount({ containerWidth: 294, itemWidths: six, moreWidth: 22 })).toBe(6);
  });

  it("实测标签宽度超过最小格宽（如手机 12px 定时任务 = 48px）时按实测宽防截断", () => {
    const phone = [24, 48, 24, 40, 36];
    // 5 * 48 + 8 = 248；320px 手机抽屉内宽 259px 放得下，极窄 240px 自动转 3 + 更多（4 * 48 + 6 = 198）
    expect(visibleToolCount({ containerWidth: 259, itemWidths: phone, moreWidth: 24 })).toBe(5);
    expect(visibleToolCount({ containerWidth: 240, itemWidths: phone, moreWidth: 24 })).toBe(3);
    expect(MIN_TOOL_SLOT_WIDTH).toBe(44);
  });
});

describe("SidebarToolsBar 响应式方案二 + 方案三", () => {
  function baseProps(overrides: Partial<Parameters<typeof SidebarToolsBar>[0]> = {}) {
    return {
      incidentEntry: { count: 0, open: vi.fn() },
      scheduleCounts: { pending: 0, attention: 0 },
      openSchedules: vi.fn(),
      progressCounts: { blocked: 0, inProgress: 0 },
      openProgress: vi.fn(),
      setImDialogOpen: vi.fn(),
      setConnectorsOpen: vi.fn(),
      connectorIssues: 0,
      ...overrides,
    };
  }

  it("英文宽侧栏（244px）：按方案二单行 5 格短词展示，Tooltip 与读屏保留完整英文术语", () => {
    setLocalePreference("en");
    const ro = stubToolbarWidth(244);
    try {
      render(<SidebarToolsBar {...baseProps({ connectorIssues: 2 })} />);
      const nav = screen.getByRole("navigation", { name: "Room tools" });
      const buttons = [...nav.querySelectorAll<HTMLButtonElement>("button.sidebar-tool")];
      expect(buttons.map((b) => b.dataset.entry)).toEqual([
        "incidents",
        "schedules",
        "progress",
        "im",
        "connectors",
      ]);
      expect(buttons.map((b) => b.querySelector(".sidebar-tool-label")?.textContent)).toEqual([
        "Issues",
        "Timers",
        "Board",
        "IM",
        "Apps",
      ]);
      expect(screen.queryByRole("button", { name: /^More tools/ })).toBeNull();
      // 悬停/聚焦 Tooltip 保留完整术语
      act(() => buttons[4]!.focus());
      expect(screen.getByRole("tooltip").querySelector(".tooltip-title")?.textContent).toBe(
        "Connectors",
      );
      expect(buttons[4]!.getAttribute("aria-label")).toBe("Connectors, 2 need attention");
    } finally {
      ro.restore();
    }
  });

  it("拖窄到 220px（内宽 204px）：自动切方案三（3 主入口 + More 弹层），聚合溢出角标并保留完整词条", () => {
    setLocalePreference("en");
    const setImDialogOpen = vi.fn();
    const setConnectorsOpen = vi.fn();
    const ro = stubToolbarWidth(204);
    try {
      render(
        <SidebarToolsBar
          {...baseProps({
            incidentEntry: { count: 3, open: vi.fn() },
            progressCounts: { blocked: 1, inProgress: 2 },
            connectorIssues: 4,
            setImDialogOpen,
            setConnectorsOpen,
          })}
        />,
      );
      const nav = screen.getByRole("navigation", { name: "Room tools" });
      const buttons = [...nav.querySelectorAll<HTMLButtonElement>("button.sidebar-tool")];
      expect(buttons.map((b) => b.dataset.entry)).toEqual([
        "incidents",
        "schedules",
        "progress",
        "more",
      ]);
      expect(buttons.map((b) => b.querySelector(".sidebar-tool-label")?.textContent)).toEqual([
        "Issues",
        "Timers",
        "Board",
        "More",
      ]);

      const more = screen.getByRole("button", { name: "More tools, 4 need attention" });
      expect(more.getAttribute("aria-haspopup")).toBe("menu");
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(more.querySelector(".sidebar-icon-badge")?.textContent).toBe("4");
      expect(screen.queryByRole("menu")).toBeNull();

      // 点开 More 弹层：里面用完整名称（Connect IM / Connectors），并带单项角标
      fireEvent.click(more);
      expect(more.getAttribute("aria-expanded")).toBe("true");
      const menu = screen.getByRole("menu", { name: "More tools" });
      const items = within(menu).getAllByRole("menuitem");
      expect(
        items.map((item) => item.querySelector(".sidebar-tools-menu-label")?.textContent),
      ).toEqual(["Connect IM", "Connectors"]);
      expect(items[1]!.querySelector(".sidebar-badge.warning")?.textContent).toBe("4");

      // 点菜单项：收起弹层并触发对应弹窗
      fireEvent.click(items[0]!);
      expect(setImDialogOpen).toHaveBeenCalledWith(true);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(more);
      fireEvent.click(
        within(screen.getByRole("menu")).getByRole("menuitem", { name: /^Connectors/ }),
      );
      expect(setConnectorsOpen).toHaveBeenCalledWith(true);
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      ro.restore();
    }
  });

  it("继续缩窄至 160px：溢出多项的角标聚合求和，超 99 写 99+；点击溢出的「进展」将焦点锚点交给「更多」按钮", () => {
    const openProgress = vi.fn();
    const ro = stubToolbarWidth(160);
    try {
      const { rerender } = render(
        <SidebarToolsBar
          {...baseProps({
            progressCounts: { blocked: 2, inProgress: 0 },
            connectorIssues: 5,
            openProgress,
          })}
        />,
      );
      const more = screen.getByRole("button", { name: "更多工具，7 个需要处理" });
      expect(more.querySelector(".sidebar-icon-badge")?.textContent).toBe("7");

      fireEvent.click(more);
      const progressItem = within(screen.getByRole("menu")).getByRole("menuitem", {
        name: /^所有房间的进展/,
      });
      fireEvent.click(progressItem);
      expect(openProgress).toHaveBeenCalledWith(more);
      expect(screen.queryByRole("menu")).toBeNull();

      // 超过 99 显 99+
      rerender(
        <SidebarToolsBar
          {...baseProps({
            progressCounts: { blocked: 60, inProgress: 0 },
            connectorIssues: 50,
            openProgress,
          })}
        />,
      );
      expect(
        screen
          .getByRole("button", { name: "更多工具，110 个需要处理" })
          .querySelector(".sidebar-icon-badge")?.textContent,
      ).toBe("99+");
    } finally {
      ro.restore();
    }
  });

  it("中文弹层交互：点外部、按 Esc 关闭并回焦「更多」，键盘上下/Home/End 切项，拖宽后自动展开并关弹层", () => {
    const ro = stubToolbarWidth(204);
    try {
      render(<SidebarToolsBar {...baseProps({ connectorIssues: 1 })} />);
      const more = screen.getByRole("button", { name: "更多工具，1 个需要处理" });
      expect(more.querySelector(".sidebar-tool-label")?.textContent).toBe("更多");

      // Esc 仅关闭弹层并把焦点还给「更多」，不冒泡给外层监听（防连带关掉移动端抽屉）
      const windowEscape = vi.fn();
      const onWindowKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") windowEscape(event);
      };
      window.addEventListener("keydown", onWindowKeyDown);
      try {
        fireEvent.click(more);
        const menu = screen.getByRole("menu", { name: "更多工具" });
        const items = within(menu).getAllByRole("menuitem");
        expect(
          items.map((el) => el.querySelector(".sidebar-tools-menu-label")?.textContent),
        ).toEqual(["连接 IM", "连接器"]);

        // 键盘方向键在菜单项间移动焦点
        items[0]!.focus();
        fireEvent.keyDown(menu, { key: "ArrowDown" });
        expect(document.activeElement).toBe(items[1]);
        fireEvent.keyDown(menu, { key: "Home" });
        expect(document.activeElement).toBe(items[0]);
        fireEvent.keyDown(menu, { key: "End" });
        expect(document.activeElement).toBe(items[1]);

        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByRole("menu")).toBeNull();
        expect(document.activeElement).toBe(more);
        expect(windowEscape).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("keydown", onWindowKeyDown);
      }

      // 点外部关闭（捕获 pointerdown，兼容触屏与长按监听）
      fireEvent.click(more);
      const openedMenu = screen.getByRole("menu");
      fireEvent.pointerDown(openedMenu);
      expect(screen.getByRole("menu")).toBeTruthy();
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("menu")).toBeNull();

      // 弹层开着时拖宽侧栏到 260px（内宽 244px）：自动展开回 5 格并收起弹层
      fireEvent.click(more);
      expect(screen.getByRole("menu")).toBeTruthy();
      ro.fire(244);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(screen.queryByRole("button", { name: /^更多工具/ })).toBeNull();
      expect(screen.getByRole("button", { name: "连接 IM" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "连接器，1 个需要处理" })).toBeTruthy();
    } finally {
      ro.restore();
    }
  });

  it("打开「更多」后点同排直出按钮（含指针与键盘激活）会先收起「更多」弹层", () => {
    const openProgress = vi.fn();
    const openIncidents = vi.fn();
    const ro = stubToolbarWidth(204);
    try {
      render(
        <SidebarToolsBar
          {...baseProps({
            incidentEntry: { count: 1, open: openIncidents },
            openProgress,
          })}
        />,
      );
      const more = screen.getByRole("button", { name: "更多工具" });
      const progress = screen.getByRole("button", { name: "所有房间的进展" });
      const incidents = screen.getByRole("button", { name: "故障，1 条待处理" });

      // 指针按下同排直出按钮即关闭「更多」弹层，避免滞留在大面板/弹窗背后
      fireEvent.click(more);
      expect(screen.getByRole("menu")).toBeTruthy();
      fireEvent.pointerDown(progress);
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.click(progress);
      expect(openProgress).toHaveBeenCalledWith(progress);

      // 键盘激活（仅触发 click、无 pointerdown）同样关闭「更多」弹层
      fireEvent.click(more);
      expect(screen.getByRole("menu")).toBeTruthy();
      fireEvent.click(incidents);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(openIncidents).toHaveBeenCalledWith(incidents);
    } finally {
      ro.restore();
    }
  });

  it("存在上层 dialog / sheet-panel 或输入法组合期时，Esc 不被「更多」截胡也不抢焦点", () => {
    const ro = stubToolbarWidth(204);
    try {
      render(<SidebarToolsBar {...baseProps()} />);
      const more = screen.getByRole("button", { name: "更多工具" });
      const upperEscape = vi.fn();
      const onWindowKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") upperEscape(event);
      };
      window.addEventListener("keydown", onWindowKeyDown);
      try {
        fireEvent.click(more);
        expect(screen.getByRole("menu")).toBeTruthy();

        // 上层 sheet-panel 打开时让位给面板，不关「更多」也不抢焦点
        const sheet = document.createElement("div");
        sheet.className = "sheet-panel";
        const sheetInput = document.createElement("button");
        sheet.append(sheetInput);
        document.body.append(sheet);
        sheetInput.focus();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(upperEscape).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("menu")).toBeTruthy();
        expect(document.activeElement).toBe(sheetInput);
        sheet.remove();

        // 上层 dialog[open] 同理让位
        const dialog = document.createElement("dialog");
        dialog.setAttribute("open", "");
        document.body.append(dialog);
        fireEvent.keyDown(window, { key: "Escape" });
        expect(upperEscape).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("menu")).toBeTruthy();
        dialog.remove();

        // 输入法组合期（isComposing）同样不拦截
        fireEvent.keyDown(window, { key: "Escape", isComposing: true });
        expect(upperEscape).toHaveBeenCalledTimes(3);
        expect(screen.getByRole("menu")).toBeTruthy();
      } finally {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
    } finally {
      ro.restore();
    }
  });

  it("仅更新计数或传入新的 incidentEntry 引用重渲染时不重建 ResizeObserver", () => {
    const ro = stubToolbarWidth(204);
    try {
      const { rerender } = render(
        <SidebarToolsBar
          {...baseProps({
            incidentEntry: { count: 1, open: vi.fn() },
            connectorIssues: 1,
          })}
        />,
      );
      expect(ro.observerCount()).toBe(1);

      // 模拟 App 每次渲染传入新对象字面量与变动计数：不应重建 observer
      rerender(
        <SidebarToolsBar
          {...baseProps({
            incidentEntry: { count: 2, open: vi.fn() },
            scheduleCounts: { pending: 3, attention: 1 },
            progressCounts: { blocked: 2, inProgress: 4 },
            connectorIssues: 5,
          })}
        />,
      );
      rerender(
        <SidebarToolsBar
          {...baseProps({
            incidentEntry: { count: 3, open: vi.fn() },
            connectorIssues: 0,
          })}
        />,
      );
      expect(ro.observerCount()).toBe(1);

      // 真正增减入口或切换语言导致标签变化时才重新挂载
      rerender(<SidebarToolsBar {...baseProps({ incidentEntry: undefined })} />);
      expect(ro.observerCount()).toBe(2);
    } finally {
      ro.restore();
    }
  });

  it("英文单复数：1 个异常用 needs attention", () => {
    setLocalePreference("en");
    const ro = stubToolbarWidth(204);
    try {
      render(<SidebarToolsBar {...baseProps({ connectorIssues: 1 })} />);
      expect(screen.getByRole("button", { name: "More tools, 1 needs attention" })).toBeTruthy();
    } finally {
      ro.restore();
    }
  });
});

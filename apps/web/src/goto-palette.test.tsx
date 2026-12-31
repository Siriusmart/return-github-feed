// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoToItem } from "./goto";
import { GoToPalette } from "./goto-palette";

afterEach(cleanup);

const items: GoToItem[] = Array.from({ length: 12 }, (_, index) => ({
  key: `room:room-${index}`,
  kind: "room",
  title: `room-${index}`,
  subtitle: `branch-${index}`,
  search: `room-${index} branch-${index}`,
  attention: 0,
  current: index === 0,
  room: {
    id: `room-${index}`,
    name: `room-${index}`,
    createdAt: "2026-12-31T08:00:00.000Z",
    onlineCount: 1,
    latestSeq: 1,
  },
}));

describe("GoToPalette", () => {
  it("鼠标悬停底部选项只改高亮不触发 scrollIntoView，键盘 ↑↓ 仍正常滚入可见区", () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<GoToPalette items={items} onSelect={vi.fn()} onClose={vi.fn()} />);
      const options = screen.getAllByRole("option");
      const input = screen.getByRole("combobox", { name: "跳转到房间、Agent 或任务" });
      scrollIntoView.mockClear();

      // 静止鼠标事件不改变当前高亮
      const stationary = new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 200 });
      Object.defineProperties(stationary, { movementX: { value: 0 }, movementY: { value: 0 } });
      fireEvent(options[5]!, stationary);
      expect(options[0]!.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView).not.toHaveBeenCalled();

      // 真实移动鼠标悬停到下标 5：改高亮，但不调用 scrollIntoView
      const moved = new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 240 });
      Object.defineProperties(moved, { movementX: { value: 0 }, movementY: { value: 6 } });
      fireEvent(options[5]!, moved);
      expect(options[5]!.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView).not.toHaveBeenCalled();

      // 键盘按 ↓ 到下标 6：正常调用 scrollIntoView
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(options[6]!.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(options[6]);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

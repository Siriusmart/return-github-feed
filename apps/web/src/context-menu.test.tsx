// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, contextMenuPoint, type ContextMenuState } from "./context-menu";
import { Tooltip } from "./tooltip";

afterEach(cleanup);

const items: ContextMenuState["items"] = [
  { label: "@ rd-claude", onSelect: () => undefined },
  { label: "复制名字", onSelect: () => undefined },
];

/** 右击成员行那一刻的事件：位置在指针处，菜单挂在那一行上 */
function contextMenuOn(row: HTMLElement) {
  return contextMenuPoint({
    clientX: 120,
    clientY: 80,
    currentTarget: row,
  } as unknown as ReactMouseEvent<HTMLElement>);
}

/** 挂在 row 上的菜单，关掉就卸载（和 App 里 contextMenu && <ContextMenu /> 一样） */
function Menu({ row }: { row: HTMLElement }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <ContextMenu
      menu={{ ...contextMenuOn(row), title: "rd-claude", items }}
      onClose={() => setOpen(false)}
    />
  ) : null;
}

describe("ContextMenu", () => {
  it("静止指针下弹出或滚动菜单不改变键盘选择，移动后才跟随指针", () => {
    const select = vi.fn();
    const menu: ContextMenuState = {
      x: 10,
      y: 20,
      scrollable: true,
      items: [
        { label: "停用", onSelect: vi.fn(), disabled: true },
        ...items,
        "separator",
        { label: "选中", onSelect: select },
      ],
    };
    render(<ContextMenu menu={menu} onClose={vi.fn()} />);
    const popup = screen.getByRole("menu");
    const active = () => popup.querySelector(".active")?.textContent;
    const move = (label: string, movementX: number, movementY: number) => {
      const event = new MouseEvent("pointermove", { bubbles: true });
      Object.defineProperties(event, {
        movementX: { value: movementX },
        movementY: { value: movementY },
      });
      fireEvent(screen.getByText(label), event);
    };
    fireEvent.pointerOver(screen.getByText("选中"));
    move("选中", 0, 0);
    expect(active()).toBe("@ rd-claude");
    fireEvent.keyDown(popup, { key: "ArrowDown" });
    fireEvent.scroll(popup.querySelector(".context-menu-options")!);
    fireEvent.pointerOver(screen.getByText("@ rd-claude"));
    move("@ rd-claude", 0, 0);
    expect(active()).toBe("复制名字");
    move("@ rd-claude", -1, 0);
    expect(active()).toBe("@ rd-claude");
    move("选中", 0, 3);
    move("停用", 1, 1);
    expect(active()).toBe("选中");
    fireEvent.keyDown(popup, { key: "Enter" });
    expect(select).toHaveBeenCalledOnce();
  });

  it("对话流自己滚动时菜单不关；成员栏滚动、挂着的那一行跟着走了才关（rd #13881）", () => {
    const onClose = vi.fn();
    const timeline = document.createElement("div");
    const members = document.createElement("div");
    const row = document.createElement("div");
    members.append(row);
    document.body.append(timeline, members);
    render(
      <ContextMenu menu={{ ...contextMenuOn(row), title: "rd-claude", items }} onClose={onClose} />,
    );
    expect(screen.getByRole("menu", { name: "rd-claude" })).toBeTruthy();

    // 对话流来了新消息滚到底：不关
    fireEvent.scroll(timeline);
    expect(onClose).not.toHaveBeenCalled();

    // 成员栏自己滚了、整个页面滚了（挂着的那一行都跟着走）：关
    fireEvent.scroll(members);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.scroll(document);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("菜单里自己滚动（项太多）不算外面滚动", () => {
    const onClose = vi.fn();
    const row = document.createElement("div");
    document.body.append(row);
    render(
      <ContextMenu menu={{ ...contextMenuOn(row), title: "rd-claude", items }} onClose={onClose} />,
    );
    fireEvent.scroll(screen.getByRole("menu"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("没给挂点时（自己拼的菜单）任何地方滚动都照旧关", () => {
    const onClose = vi.fn();
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    render(<ContextMenu menu={{ x: 10, y: 10, items }} onClose={onClose} />);
    fireEvent.scroll(elsewhere);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("挂着的那一行从页面上没了（成员被移出）：关", () => {
    const row = document.createElement("div");
    document.body.append(row);
    const { rerender } = render(<Menu row={row} />);
    expect(screen.getByRole("menu")).toBeTruthy();
    row.remove();
    rerender(<Menu row={row} />);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Esc 关掉后焦点回到打开前的地方；打开前什么都没聚焦就落到那一行里能聚焦的元素上", () => {
    // 1. 之前聚焦在输入框：打开菜单时焦点进菜单，关掉后回输入框
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    const first = render(<ContextMenu menu={{ x: 10, y: 10, items }} onClose={() => undefined} />);
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    first.unmount();
    expect(document.activeElement).toBe(composer);

    // 2. 鼠标右击成员行（那一行是 div，里面的 .member 才能聚焦）
    (document.activeElement as HTMLElement).blur();
    const row = document.createElement("div");
    const inner = document.createElement("div");
    inner.tabIndex = 0;
    row.append(inner);
    document.body.append(row);
    render(<Menu row={row} />);
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(inner);
  });
});

describe("Tooltip", () => {
  it("对话流自己滚动时提示不收；提示挂着的那个列表滚走了才收", () => {
    const timeline = document.createElement("div");
    document.body.append(timeline);
    render(
      <div className="member-list">
        <Tooltip content="正在处理">
          <button type="button">成员</button>
        </Tooltip>
      </div>,
    );
    const button = screen.getByRole("button", { name: "成员" });
    act(() => button.focus());
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.scroll(timeline);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.scroll(document.querySelector(".member-list")!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

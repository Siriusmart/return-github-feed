// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmPopover } from "./confirm-popover";

afterEach(cleanup);

function Harness({ onConfirm }: { onConfirm: () => void }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button ref={anchorRef} type="button" onClick={() => setOpen(true)}>
        危险操作
      </button>
      <button type="button">别处</button>
      {open && (
        <ConfirmPopover
          ariaLabel="确认危险操作"
          message="确定吗？"
          confirmLabel="确认"
          cancelLabel="取消"
          anchorRef={anchorRef}
          onConfirm={() => {
            onConfirm();
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

describe("ConfirmPopover", () => {
  it("opens over the anchor without touching layout, focuses confirm, and closes on Esc or outside click", () => {
    const onConfirm = vi.fn();
    const { container } = render(<Harness onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole("button", { name: "危险操作" }));
    const popover = screen.getByRole("dialog", { name: "确认危险操作" });
    // 渲染到 body，不插进锚点所在的布局里，不会推动页面
    expect(container.contains(popover)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "确认" }));

    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "危险操作" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "别处" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "危险操作" }));
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("focuses confirm only once the popover is shown, so Esc stays inside it in a real browser", () => {
    // Chrome 里 visibility: hidden 的元素 focus() 不生效：记下聚焦那一刻气泡是不是已经显示了
    const seen: string[] = [];
    const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
      this: HTMLElement,
    ) {
      const popover = this.closest<HTMLElement>(".confirm-popover");
      if (popover) seen.push(popover.style.visibility);
    });
    try {
      render(<Harness onConfirm={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "危险操作" }));
      expect(seen).toEqual(["visible"]);
    } finally {
      focus.mockRestore();
    }
  });

  it("gives focus back to the anchor on Esc, cancel and confirm, but not when clicking elsewhere", () => {
    render(<Harness onConfirm={vi.fn()} />);
    const anchor = screen.getByRole("button", { name: "危险操作" });
    const elsewhere = screen.getByRole("button", { name: "别处" });

    fireEvent.click(anchor);
    fireEvent.keyDown(screen.getByRole("button", { name: "确认" }), { key: "Escape" });
    expect(document.activeElement).toBe(anchor);

    fireEvent.click(anchor);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(document.activeElement).toBe(anchor);

    fireEvent.click(anchor);
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(document.activeElement).toBe(anchor);

    fireEvent.click(anchor);
    elsewhere.focus();
    fireEvent.pointerDown(elsewhere);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("requires a fresh Enter press to confirm after opening from the keyboard", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Harness onConfirm={onConfirm} />);
    screen.getByRole("button", { name: "危险操作" }).focus();
    await user.keyboard("{Enter}");
    const confirm = screen.getByRole("button", { name: "确认" });
    expect(document.activeElement).toBe(confirm);
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "returns to the popover on Tab after clicking the anchor again (shift: %s)",
    async (shift) => {
      const user = userEvent.setup();
      const onConfirm = vi.fn();
      render(<Harness onConfirm={onConfirm} />);
      const anchor = screen.getByRole("button", { name: "危险操作" });
      await user.click(anchor);
      await user.click(anchor);
      expect(document.activeElement).toBe(anchor);
      await user.tab({ shift });
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: shift ? "确认" : "取消" }),
      );
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(anchor);
      expect(onConfirm).not.toHaveBeenCalled();
    },
  );

  it("keeps focus on cancel in both tab directions when confirm is busy", async () => {
    const user = userEvent.setup();
    function Busy() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={anchorRef} type="button">
            锚点
          </button>
          <ConfirmPopover
            ariaLabel="忙"
            message="正在处理"
            confirmLabel="确认"
            cancelLabel="取消"
            anchorRef={anchorRef}
            busy
            onConfirm={vi.fn()}
            onCancel={vi.fn()}
          />
        </>
      );
    }
    render(<Busy />);
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel);
    await user.tab();
    expect(document.activeElement).toBe(cancel);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(cancel);
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutputPanelHandles, useOutputPanel } from "./agent-room-panel";
import { AppDialog } from "./app-dialog";
import { Button } from "./button";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Panel({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useOutputPanel(dialog);
  return (
    <AppDialog
      size="sm"
      className="office-output"
      dialogRef={dialog}
      title="输出"
      tabThroughButtons
      onClose={close}
      header={
        <>
          <h2>输出</h2>
          <OutputPanelHandles />
        </>
      }
      footer={<Button>取消</Button>}
    >
      正文
    </AppDialog>
  );
}

function setup(viewport = 1200) {
  vi.stubGlobal("innerWidth", viewport);
  const close = vi.fn();
  render(<Panel close={close} />);
  const panel = screen.getByRole("dialog");
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 180, 450, 300));
  const title = screen.getByRole("heading");
  const header = title.parentElement!;
  const left = panel.querySelector<HTMLElement>('[data-edge="left"]')!;
  const right = panel.querySelector<HTMLElement>('[data-edge="right"]')!;
  const capture = vi.fn();
  for (const handle of [header, left, right]) handle.setPointerCapture = capture;
  const read = () =>
    ["x", "y", "width"].map((key) => panel.style.getPropertyValue("--office-" + key));
  return { panel, title, header, left, right, close, capture, read };
}

// jsdom 没有 PointerEvent。
function pointer(target: Element, type: string, x: number, y: number, id = 1, button = 0) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  fireEvent(target, Object.assign(event, { pointerId: id }));
}

describe("工位输出面板", () => {
  it("拖标题按起点移动，松手后不追着指针跑，双击复位", () => {
    const { panel, title, header, capture, read } = setup();
    pointer(title, "pointerdown", 180, 198);
    expect(capture).toHaveBeenCalledWith(1);
    pointer(header, "pointermove", 260, 240);
    expect(read()).toEqual(["180px", "222px", ""]);
    pointer(header, "pointerup", 260, 240);
    pointer(header, "pointermove", 340, 360);
    expect(read()).toEqual(["180px", "222px", ""]);
    fireEvent.doubleClick(title);
    expect(panel.hasAttribute("data-moved")).toBe(false);
    expect(read()).toEqual(["", "", ""]);
  });

  it("调宽固定另一边，不能窄于 336px 或拖出窗口，丢失捕获后可重新拖动", () => {
    const { left, right, read } = setup();
    pointer(left, "pointerdown", 100, 205);
    pointer(left, "pointermove", 280, 210);
    expect(read()).toEqual(["214px", "180px", "336px"]);
    pointer(left, "lostpointercapture", 280, 210);
    pointer(left, "pointermove", 230, 210);
    expect(read()).toEqual(["214px", "180px", "336px"]);
    fireEvent.doubleClick(left);
    pointer(right, "pointerdown", 550, 220);
    pointer(right, "pointermove", 1500, 220);
    expect(read()).toEqual(["100px", "180px", "1088px"]);
  });

  it("只处理首个指针，取消、右键、正文、关闭按钮都不拖动", () => {
    const { title, header, panel, capture, close, read } = setup();
    pointer(title, "pointerdown", 180, 198);
    pointer(header, "pointermove", 220, 250, 2);
    pointer(header, "pointercancel", 180, 198);
    pointer(header, "pointermove", 260, 310);
    pointer(title, "pointerdown", 180, 198, 1, 2);
    pointer(screen.getByText("正文"), "pointerdown", 130, 249);
    const button = panel.querySelector<HTMLElement>(".app-dialog-close")!;
    pointer(button, "pointerdown", 520, 204);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(read()).toEqual(["", "", ""]);
    fireEvent.click(button);
    expect(close).toHaveBeenCalledOnce();
  });

  it("标题拖动不抢焦点，把手不打断弹窗 Tab 循环和 Esc", () => {
    const { title, header, panel, close } = setup();
    const cancel = screen.getByRole("button", { name: "取消" });
    cancel.focus();
    pointer(title, "pointerdown", 200, 190);
    pointer(header, "pointermove", 290, 205);
    pointer(header, "pointerup", 290, 205);
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(panel.querySelector(".app-dialog-close"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("窄屏维持底部面板", () => {
    const { header, title, capture } = setup(720);
    pointer(title, "pointerdown", 100, 180);
    pointer(header, "pointermove", 220, 270);
    expect(capture).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom

import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { returnFocus } from "./focus-return";
import { TOOLTIP_DELAY, Tooltip, tooltipPosition } from "./tooltip";

// jsdom 没有 PointerEvent，fireEvent 造出来的事件不带 pointerType
class TestPointerEvent extends MouseEvent {
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "";
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("PointerEvent", TestPointerEvent);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function hover(element: Element, pointerType = "mouse") {
  fireEvent.pointerOver(element, { pointerType });
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("Tooltip", () => {
  it("shows after a short delay on mouse hover, hides on leave, and skips the delay for the next button", () => {
    render(
      <>
        <Tooltip content="分享对话">
          <button type="button" aria-label="分享">
            S
          </button>
        </Tooltip>
        <Tooltip content="产物">
          <button type="button" aria-label="产物">
            A
          </button>
        </Tooltip>
      </>,
    );
    const share = screen.getByRole("button", { name: "分享" });
    hover(share);
    expect(screen.queryByRole("tooltip")).toBeNull();
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").textContent).toBe("分享对话");

    fireEvent.pointerOut(share, { pointerType: "mouse" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    // 刚关掉一个提示，移到相邻按钮上不用再等
    hover(screen.getByRole("button", { name: "产物" }));
    expect(screen.getByRole("tooltip").textContent).toBe("产物");
  });

  it("never shows for touch, and hides on click or Esc", () => {
    render(
      <Tooltip content="新话题">
        <button type="button" aria-label="新话题">
          +
        </button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    hover(button, "touch");
    wait(TOOLTIP_DELAY * 2);
    expect(screen.queryByRole("tooltip")).toBeNull();

    hover(button);
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.pointerDown(button, { pointerType: "mouse" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.pointerOut(button, { pointerType: "mouse" });
    wait(1000);
    hover(button);
    wait(TOOLTIP_DELAY);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("restores keyboard focus without covering the previous row, then shows hints again", () => {
    render(
      <Tooltip content="生成限时链接">
        <button type="button">邀请成员</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    fireEvent.keyDown(window, { key: "Escape" });
    act(() => returnFocus(button));
    expect(document.activeElement).toBe(button);
    wait(TOOLTIP_DELAY * 2);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => button.blur());
    act(() => button.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("生成限时链接");
  });

  it("shows right away on keyboard focus and describes the button only when it adds something", () => {
    render(
      <>
        <Tooltip content="开启新话题：Agent 丢弃之前的会话" shortcut={["Mod", "K"]}>
          <button type="button" aria-label="新话题">
            +
          </button>
        </Tooltip>
        <Tooltip content="分享">
          <button type="button" aria-label="分享" aria-describedby="extra">
            S
          </button>
        </Tooltip>
      </>,
    );
    const topic = screen.getByRole("button", { name: "新话题" });
    // 说明一直在（隐藏），读屏聚焦时就能念到
    const description = document.getElementById(topic.getAttribute("aria-describedby")!)!;
    expect(description.hidden).toBe(true);
    expect(description.textContent).toMatch(/^开启新话题：Agent 丢弃之前的会话 \((⌘K|Ctrl\+K)\)$/);

    act(() => topic.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.textContent).toContain("开启新话题");
    expect(bubble.querySelectorAll("kbd")).toHaveLength(2);
    act(() => topic.blur());
    expect(screen.queryByRole("tooltip")).toBeNull();

    // 提示和名字一样：不重复描述，原有的 describedby 保留
    expect(screen.getByRole("button", { name: "分享" }).getAttribute("aria-describedby")).toBe(
      "extra",
    );
  });

  it("lists related shortcuts one per row under the text, and in the description", () => {
    render(
      <Tooltip
        content="2 个进行中"
        hints={[{ label: "跳到下一个要你处理的任务", keys: ["Mod", "J"] }]}
      >
        <button type="button" aria-label="Agent 任务">
          A
        </button>
      </Tooltip>,
    );
    const entry = screen.getByRole("button", { name: "Agent 任务" });
    expect(document.getElementById(entry.getAttribute("aria-describedby")!)!.textContent).toMatch(
      /^2 个进行中 跳到下一个要你处理的任务 \((⌘J|Ctrl\+J)\)$/,
    );

    act(() => entry.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.classList.contains("with-hints")).toBe(true);
    const rows = [...bubble.querySelectorAll(".tooltip-row")];
    expect(rows.map((row) => row.querySelector(".tooltip-text")?.textContent)).toEqual([
      "2 个进行中",
      "跳到下一个要你处理的任务",
    ]);
    expect(rows[0]!.querySelector("kbd")).toBeNull();
    expect(rows[1]!.querySelectorAll("kbd")).toHaveLength(2);
  });

  it("puts the name of an icon-only button on a bold first line, and describes only the rest", () => {
    render(
      <>
        <Tooltip title="定时任务" content="4 个待执行 · 2 个没有正常完成">
          <button type="button" aria-label="定时任务，4 个待执行，2 个没有正常完成">
            ⏰
          </button>
        </Tooltip>
        <Tooltip title="连接 IM" content="">
          <button type="button" aria-label="连接 IM">
            💬
          </button>
        </Tooltip>
      </>,
    );
    const schedules = screen.getByRole("button", { name: /^定时任务/ });
    // 名字已经在 aria-label 里：说明只写名字以外的那句
    expect(document.getElementById(schedules.getAttribute("aria-describedby")!)!.textContent).toBe(
      "4 个待执行 · 2 个没有正常完成",
    );

    act(() => schedules.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.className).toBe("tooltip with-hints with-title");
    expect(bubble.querySelector(".tooltip-title")?.textContent).toBe("定时任务");
    expect([...bubble.querySelectorAll(".tooltip-row")].map((row) => row.textContent)).toEqual([
      "4 个待执行 · 2 个没有正常完成",
    ]);
    act(() => schedules.blur());

    // 只有名字：气泡照样出，只有一行；不挂说明
    const im = screen.getByRole("button", { name: "连接 IM" });
    expect(im.hasAttribute("aria-describedby")).toBe(false);
    act(() => im.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("连接 IM");
    expect(screen.getByRole("tooltip").querySelector(".tooltip-row")).toBeNull();
  });

  it("keeps the trigger's own handlers and renders nothing extra without content", () => {
    const onPointerDown = vi.fn();
    const onFocus = vi.fn();
    render(
      <Tooltip content={undefined}>
        <button type="button" aria-label="更多" onPointerDown={onPointerDown} onFocus={onFocus}>
          …
        </button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    fireEvent.pointerDown(button);
    fireEvent.focus(button);
    expect(onPointerDown).toHaveBeenCalledOnce();
    expect(onFocus).toHaveBeenCalledOnce();
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("skips the description when the visible text already says it", () => {
    render(
      <>
        <Tooltip content="report-final-v2.md">
          <button type="button">
            <span>report-final-v2.md</span>
            <small>12 KB</small>
          </button>
        </Tooltip>
        <Tooltip content="下载">
          <button type="button" aria-label="下载 report.md">
            ↓
          </button>
        </Tooltip>
        <Tooltip content="跳到这条任务">
          <button type="button">@helper · #general</button>
        </Tooltip>
      </>,
    );
    const [file, download, jump] = screen.getAllByRole("button");
    expect(file!.hasAttribute("aria-describedby")).toBe(false);
    expect(download!.hasAttribute("aria-describedby")).toBe(false);
    expect(document.getElementById(jump!.getAttribute("aria-describedby")!)?.textContent).toBe(
      "跳到这条任务",
    );
    // 悬停照样出提示
    hover(file!);
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").textContent).toBe("report-final-v2.md");
  });

  it("shows one tooltip at a time, so a nested button replaces its row's", () => {
    render(
      <Tooltip content="正在处理 #5 · 点击跳过去">
        <div role="button" tabIndex={0}>
          helper
          <Tooltip content="设置">
            <button type="button" aria-label="helper 的设置">
              ⚙
            </button>
          </Tooltip>
        </div>
      </Tooltip>,
    );
    const row = document.querySelector<HTMLElement>("div[role=button]")!;
    hover(row);
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").textContent).toBe("正在处理 #5 · 点击跳过去");
    hover(screen.getByRole("button", { name: "helper 的设置" }));
    wait(TOOLTIP_DELAY);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual(["设置"]);
  });

  it("lets a nested button win when the mouse moves onto it before its row's tooltip shows", () => {
    render(
      <Tooltip content="正在处理 #5 · 点击跳过去">
        <div role="listitem">
          helper
          <Tooltip content="设置">
            <button type="button" aria-label="helper 的设置">
              ⚙
            </button>
          </Tooltip>
        </div>
      </Tooltip>,
    );
    // 前面的用例刚收起过提示，「连着扫过去不用等」会让行的提示直接出来；把时钟拨远，按第一次悬停算
    vi.spyOn(performance, "now").mockImplementation(() => 1e9 + Date.now());
    const row = screen.getByRole("listitem");
    hover(row);
    wait(150);
    // 从行里移到按钮上：只进了按钮、没离开行，行的计时还在走（React 按 pointerout 算进出）
    fireEvent.pointerOut(row, {
      pointerType: "mouse",
      relatedTarget: screen.getByRole("button", { name: "helper 的设置" }),
    });
    wait(TOOLTIP_DELAY - 150);
    // 行的提示到点了也不出，不先闪一下
    expect(screen.queryAllByRole("tooltip").map((tip) => tip.textContent)).not.toContain(
      "正在处理 #5 · 点击跳过去",
    );
    wait(TOOLTIP_DELAY);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual(["设置"]);
  });

  it("overflowOnly shows the full text only when it is actually cut off", () => {
    render(
      <Tooltip content="report-final-v2-with-a-very-long-name.md" overflowOnly>
        <span className="file-name">report-final-v2-with-a-very-long-name.md</span>
      </Tooltip>,
    );
    const name = document.querySelector<HTMLElement>(".file-name")!;
    name.style.display = "block";
    const size = (scroll: number, client: number) => {
      Object.defineProperty(name, "scrollWidth", { configurable: true, value: scroll });
      Object.defineProperty(name, "clientWidth", { configurable: true, value: client });
    };
    size(120, 120);
    hover(name);
    wait(TOOLTIP_DELAY * 2);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerOut(name, { pointerType: "mouse" });

    size(320, 120);
    hover(name);
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").textContent).toBe(
      "report-final-v2-with-a-very-long-name.md",
    );
    // 提示就是文字本身，不挂说明
    expect(name.hasAttribute("aria-describedby")).toBe(false);
  });

  it("adds nothing next to elements that cannot take focus (table cells, time, badges)", () => {
    const onPointerEnter = vi.fn();
    render(
      <table>
        <tbody>
          <tr>
            <Tooltip content="2026/12/5 05:06:00">
              <td onPointerEnter={onPointerEnter}>3 分钟前</td>
            </Tooltip>
            <td>b</td>
          </tr>
        </tbody>
      </table>,
    );
    const row = document.querySelector("tr")!;
    expect([...row.children].map((child) => child.tagName)).toEqual(["TD", "TD"]);
    const cell = row.children[0] as HTMLElement;
    // 说明照样给读屏，写在 aria-description 上（和原生 title 一样算描述），不靠旁边的隐藏元素
    expect(cell.hasAttribute("aria-describedby")).toBe(false);
    expect(cell.getAttribute("aria-description")).toBe("2026/12/5 05:06:00");
    hover(cell);
    expect(onPointerEnter).toHaveBeenCalledTimes(1);
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").textContent).toBe("2026/12/5 05:06:00");
  });

  it("在 showModal 打开的对话框里挂进对话框：挂在 body 上会被顶层的对话框盖住，看不见", () => {
    render(
      <>
        <dialog open data-testid="modal">
          <Tooltip content="2026年12月4日 星期五 08:02:15">
            <time>昨天 08:02:15</time>
          </Tooltip>
        </dialog>
        <Tooltip content="外面的">
          <button type="button">外面</button>
        </Tooltip>
      </>,
    );
    const modal = screen.getByTestId("modal");
    // jsdom 没有顶层，也不认 :modal：假装这个是 showModal 打开的
    const matches = modal.matches.bind(modal);
    modal.matches = (selector: string) => selector === ":modal" || matches(selector);
    hover(screen.getByText("昨天 08:02:15"));
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").parentElement).toBe(modal);
    fireEvent.pointerOut(screen.getByText("昨天 08:02:15"), { pointerType: "mouse" });
    hover(screen.getByRole("button", { name: "外面" }));
    wait(TOOLTIP_DELAY);
    expect(screen.getByRole("tooltip").parentElement).toBe(document.body);
  });

  it("触发元素在别的页面里（桌面端盖在别人房间上的右下角那一列）：不出气泡，读屏的说明照旧挂着", () => {
    // 同源的另一个页面（jsdom 里用 iframe 代替桌面端开的那一页）
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const other = frame.contentDocument!;
    (frame.contentWindow as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent;
    const container = other.createElement("div");
    other.body.appendChild(container);
    render(
      <Tooltip content="跳到这条任务">
        <button type="button">agent-a 做完了</button>
      </Tooltip>,
      { container: container as unknown as HTMLElement },
    );
    const button = container.querySelector("button")!;
    hover(button);
    wait(TOOLTIP_DELAY);
    fireEvent.focus(button);
    expect(other.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy && container.querySelector(`[id="${describedBy}"]`)?.textContent).toBe(
      "跳到这条任务",
    );
    frame.remove();
  });

  it("keeps the trigger's own ref", () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <Tooltip content="关闭">
        <button ref={ref} type="button" aria-label="关闭">
          ×
        </button>
      </Tooltip>,
    );
    expect(ref.current).toBe(screen.getByRole("button"));
  });
});

describe("tooltipPosition", () => {
  const viewport = { width: 400, height: 300 };
  const size = { width: 120, height: 28 };

  it("centers below the anchor", () => {
    expect(tooltipPosition({ left: 100, right: 140, top: 10, bottom: 46 }, size, viewport)).toEqual(
      { left: 60, top: 52, side: "bottom" },
    );
  });

  it("stays inside the viewport near the edges", () => {
    expect(
      tooltipPosition({ left: 370, right: 396, top: 10, bottom: 46 }, size, viewport).left,
    ).toBe(272);
    expect(tooltipPosition({ left: 0, right: 20, top: 10, bottom: 46 }, size, viewport).left).toBe(
      8,
    );
  });

  it("flips above when there is no room below", () => {
    expect(
      tooltipPosition({ left: 100, right: 140, top: 270, bottom: 296 }, size, viewport),
    ).toEqual({ left: 60, top: 236, side: "top" });
  });

  it("sits to the left of a vertical toolbar, and falls back when there is no room", () => {
    const beside = (left: number, top: number) =>
      tooltipPosition({ left, right: left + 32, top, bottom: top + 32 }, size, viewport, true);
    expect(beside(360, 100)).toEqual({ left: 234, top: 102, side: "left" });
    expect(beside(360, 290).top).toBe(264);
    expect(beside(20, 100).side).toBe("bottom");
  });
});

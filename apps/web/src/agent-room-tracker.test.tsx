// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation } from "@superhive/protocol";
import type { CompletedSeat } from "./agent-room-activity";
import type { Seat } from "./agent-room-state";
import { StudioTracker } from "./agent-room-tracker";

const message = (id: string, content: string, createdAt = "2026-12-30T10:05:00Z") =>
  ({ id, content, createdAt, senderName: "rd" }) as ChatMessage;
const seat = (id: string, extra: Partial<Seat> = {}) =>
  ({
    agent: { id, username: id },
    label: "工作中",
    task: { id: "task-" + id, messageId: "ask", startedAt: "2026-12-30T10:00:00Z" } as Invocation,
    ...extra,
  }) as Seat;
const messages = new Map([["ask", message("ask", "@bot 【安装包签名】把流程再过一遍。")]]);

function setup(props: Partial<Parameters<typeof StudioTracker>[0]>) {
  const calls = { locate: vi.fn(), read: vi.fn(), inspect: vi.fn() };
  render(
    <StudioTracker
      waiting={[]}
      completed={[]}
      seats={[]}
      messages={messages}
      lookFor={() => 0}
      {...calls}
      {...props}
    />,
  );
  return calls;
}
const rows = () => screen.queryAllByRole("button").map((row) => row.textContent);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("左上角的进展列表", () => {
  it("要人处理的在前，等人的成员不重复列成工作中，每行打开各自的内容", () => {
    const asking = seat("Grok", { label: "待回答", request: message("q", "用哪个证书？") });
    const done = seat("codex2", { output: message("r", "**都通过了**") }) as CompletedSeat;
    const busy = seat("codex3");
    const calls = setup({ waiting: [asking], completed: [done], seats: [busy, asking] });
    expect(rows()).toEqual([
      "Grok待回答用哪个证书？",
      "codex2待查看都通过了",
      "codex3工作中安装包签名",
    ]);
    for (const row of screen.getAllByRole("button")) fireEvent.click(row);
    expect(calls.locate).toHaveBeenCalledExactlyOnceWith(asking);
    expect(calls.read).toHaveBeenCalledExactlyOnceWith(done);
    expect(calls.inspect).toHaveBeenCalledExactlyOnceWith(busy);
  });

  it("键盘选中的那行整行滚进来，鼠标按下时不滚动", () => {
    setup({ seats: [seat("a"), seat("b")] });
    const row = screen.getAllByRole("button")[1]!;
    const scroll = vi.fn();
    row.scrollIntoView = scroll;
    const keyboard = vi.spyOn(row, "matches").mockReturnValue(false);
    act(() => row.focus());
    expect(scroll).not.toHaveBeenCalled();
    act(() => row.blur());
    keyboard.mockReturnValue(true);
    act(() => row.focus());
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
  });

  it("有人做完插到上面时，键盘选中的那行照样看得见，自己滚走的不拉回来", () => {
    // 每行 48 高，列表露出三行，底边 14 渐隐。
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(158);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const list = this.parentElement!;
      if (!this.matches(".office-tracker-row")) return new DOMRect(0, 0, 300, 158);
      return new DOMRect(0, [...list.children].indexOf(this) * 48 - list.scrollTop, 300, 48);
    });
    const calls = { locate: vi.fn(), read: vi.fn(), inspect: vi.fn() };
    const show = (done: string[]) => (
      <StudioTracker
        waiting={[]}
        completed={done.map((id) => seat(id) as CompletedSeat)}
        seats={["a", "b", "c", "d", "e"].filter((id) => !done.includes(id)).map((id) => seat(id))}
        messages={messages}
        lookFor={() => 0}
        {...calls}
      />
    );
    const view = render(show([]));
    const list = view.container.querySelector<HTMLElement>(".office-tracker")!;
    const row = screen.getAllByRole("button")[2]!;
    vi.spyOn(row, "matches").mockReturnValue(true);
    act(() => row.focus());
    view.rerender(show(["e"]));
    expect([document.activeElement, list.scrollTop]).toEqual([row, 48]);
    view.rerender(show(["e", "d"]));
    expect(list.scrollTop).toBe(96);
    list.scrollTop = 300;
    view.rerender(show(["e", "d", "b"]));
    expect(list.scrollTop).toBe(300);
  });

  it("只把这次任务里说过的话当进展，任务被撤回时不再显示原文", () => {
    setup({
      seats: [
        seat("old", { output: message("o", "上一个任务的结论", "2026-12-30T09:00:00Z") }),
        seat("new", { output: message("n", "证书已核对") }),
        seat("recalled", {
          task: { id: "t", messageId: "ask", messageRecalled: true } as Invocation,
        }),
      ],
    });
    expect(rows()).toEqual(["old工作中安装包签名", "new工作中证书已核对", "recalled工作中"]);
  });

  it("没有动静时不占位置", () => {
    setup({});
    expect(screen.queryByRole("region")).toBeNull();
  });
});

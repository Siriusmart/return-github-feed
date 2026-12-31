// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { chatWindow, StudioChat, useStudioChat } from "./agent-room-chat";
import type { JumpDialog } from "./use-message-timeline";

const stamp = "2026-12-28T01:00:00Z";
function msg(seq: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m" + seq,
    seq,
    roomId: "room",
    senderId: "p",
    senderType: "agent",
    senderName: "Bot",
    content: "消息 " + seq,
    createdAt: stamp,
    mentions: [],
    traceId: "t",
    hopCount: 0,
    ...extra,
  };
}
type Locate = (target: { messageId: string; messageSeq: number }, dialog: JumpDialog) => void;
function Room({ messages, onLocate = vi.fn() }: { messages: ChatMessage[]; onLocate?: Locate }) {
  const room = useRef<HTMLElement>(null);
  const chat = useStudioChat("room", room);
  return (
    <div className="chat-main">
      <section className="agent-room" ref={room}>
        {chat.trigger}
        {(chat.wide || chat.open) && (
          <div className={chat.wide ? "office-dock" : undefined}>
            <StudioChat
              roomId="room"
              username="Alice"
              participants={[]}
              choices={new Map()}
              onLocate={onLocate}
              messages={messages}
              chat={chat}
            />
          </div>
        )}
      </section>
    </div>
  );
}
function size(width = 1280, height = 560) {
  const container = HTMLElement.prototype;
  const w = vi.spyOn(container, "clientWidth", "get").mockReturnValue(width);
  const h = vi.spyOn(container, "clientHeight", "get").mockReturnValue(height);
  let resize: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly measure: () => void;
      constructor(callback: () => void) {
        this.measure = callback;
      }
      observe(el: HTMLElement) {
        if (el.matches(".agent-room")) resize = this.measure;
      }
      disconnect() {}
    },
  );
  return (width: number, height: number) =>
    act(() => {
      w.mockReturnValue(width);
      h.mockReturnValue(height);
      resize();
    });
}
// 模拟消息按当前 DOM 顺序排版。长文撤回或滚出最近 60 条时，余下各行的实际位置会变。
function chatLayout(list: HTMLElement, heights: Record<string, number>) {
  const height = (row: Element) => heights[row.getAttribute("data-message-id")!] ?? 80;
  const before = (row?: Element) => {
    let y = 0;
    for (const child of list.children) {
      if (child === row) break;
      y += height(child);
    }
    return y;
  };
  let top = 0;
  Object.defineProperties(list, {
    scrollHeight: { get: () => before() },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight));
      },
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.parentElement === list
      ? new DOMRect(0, before(this) - top, 300, height(this))
      : new DOMRect(0, 0, 300, list.clientHeight);
  });
  return (key: string) => {
    fireEvent.keyDown(document.activeElement!, { key });
    fireEvent.scroll(list);
  };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});
describe("工作室房间对话", () => {
  it("不跨房间、子话题和话题分隔线，不泄露已撤回或权限请求正文", () => {
    const messages = [
      msg(1),
      msg(2, { kind: "topic" }),
      msg(3),
      msg(4, { kind: "progress" }),
      msg(5, { kind: "question" }),
      msg(6, { kind: "question", withdrawn: { reason: "撤回", at: stamp } }),
      msg(7, { deletedAt: stamp }),
      msg(8, { roomId: "other" }),
      msg(9, { sessionId: "s" }),
      msg(10, { kind: "receipt" }),
      msg(11, { kind: "notice" }),
      msg(12, { kind: "question", approval: { requestId: "req", tool: "tool" } }),
      msg(13, { kind: "future" as ChatMessage["kind"] }),
      msg(14, { kind: "delegation" }),
    ];
    expect(chatWindow({ roomId: "room", messages }).map((m) => m.seq)).toEqual([3, 4, 5]);
    expect(chatWindow({ roomId: "room", sessionId: "s", messages }).map((m) => m.seq)).toEqual([9]);
  });
  it("限最近六十条可见消息，剔除服务通知之后再计数", () => {
    const messages = Array.from({ length: 150 }, (_, i) =>
      msg(i + 1, i % 2 ? { kind: "notice" } : {}),
    );
    const result = chatWindow({ roomId: "room", messages });
    expect(result).toHaveLength(60);
    expect(result[0]?.seq).toBe(31);
    expect(result.at(-1)?.seq).toBe(149);
  });
  it.each([1440, 390])("%i 宽的房间对话直接显示完整正文和代码，整条仍能定位原文", (width) => {
    size(width);
    const locate = vi.fn<Locate>();
    const content = [
      "> #1 · Alice",
      "> 请保留引用",
      "",
      "**排期**",
      "",
      "- 选址",
      "- 布展",
      "",
      "```js",
      "const answer = 42;",
      "```",
      "",
      "很长的消息".repeat(300) + "正文末句🐝",
    ].join("\n");
    const mine = "人类发言".repeat(330) + "自己的末句";
    render(
      <Room
        onLocate={locate}
        messages={[
          msg(2, { content }),
          msg(3, { content: mine, senderType: "human", senderName: "Alice" }),
        ]}
      />,
    );
    if (width < 960) fireEvent.click(screen.getByRole("button"));
    const row = document.querySelector('[data-message-id="m2"]')!;
    expect(row.textContent).toContain("请保留引用");
    expect(row.querySelector("strong")?.textContent).toBe("排期");
    expect(row.querySelector("code")?.textContent).toContain("const answer = 42;");
    expect(row.textContent).toContain("正文末句🐝");
    expect(document.querySelector("[data-self]")?.textContent).toContain(mine);
    fireEvent.click(row.querySelector("code")!);
    expect(locate).toHaveBeenCalledTimes(1);
    expect(locate.mock.calls[0]![0]).toEqual({ messageId: "m2", messageSeq: 2 });
  });
  it("保留表格、勾选状态和每个附件名，不加载外链或嵌套交互控件", () => {
    size();
    const files = ["排期.pdf", "图纸.png"].map((name, i) => ({
      id: "file-" + i,
      name,
      kind: "file" as const,
      size: 4096,
      mime: "application/octet-stream",
      sha256: "0".repeat(64),
    }));
    const content =
      "|位置|数量|\n|---|---|\n|入口|12|\n\n- [x] 完成\n- [ ] 待办\n\n[说明](https://example.org) ![样张](https://example.org/test.png)";
    const { container } = render(<Room messages={[msg(1, { content, attachments: files })]} />);
    const row = container.querySelector(".studio-chat-item")!;
    for (const fragment of ["入口", "12", "☑", "☐", "说明", "样张", "排期.pdf", "图纸.png"])
      expect(row.textContent).toContain(fragment);
    expect(row.querySelector("a,button,input,img,iframe,video,[tabindex]")).toBeNull();
  });
  it("单独发的引用定义保留原文，宽表逐行显示字段和值", () => {
    size();
    const link = "[说明]: https://example.org";
    const note = "[^1]: 仅有脚注";
    const table =
      "|地点|时间|风向|温度|状态|\n|---|---|---|---|---|\n|码头|早|南|18|晴|\n|灯塔|晚|北|16|阴|";
    const { container } = render(
      <Room messages={[link, note, table].map((content, i) => msg(i + 1, { content }))} />,
    );
    const bodies = container.querySelectorAll(".studio-chat-text");
    expect(bodies[0]?.textContent).toBe(link);
    expect(bodies[1]?.textContent).toBe(note);
    expect(bodies[2]?.textContent).toMatch(/地点 码头.*状态 晴.*地点 灯塔.*状态 阴/s);
  });
  it("按场地尺寸切换，不会自动弹窗或丢失焦点，手动收起后重进仍收起", () => {
    const resize = size(960, 400);
    const view = render(<Room messages={[msg(2)]} />);
    const toggle = () => view.container.querySelector<HTMLButtonElement>(".studio-chat-toggle")!;
    const fold = () => document.querySelector<HTMLButtonElement>(".studio-chat-collapse")!;
    const dock = screen.getByRole("complementary");
    // 停靠时只有标题上的一个收起按钮，不再另放一个入口。
    expect(toggle()).toBeNull();
    act(() => screen.getByText("消息 2").closest("button")!.focus());
    resize(959, 400);
    expect(document.activeElement).toBe(toggle());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(toggle());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(toggle());
    // 变宽时按钮和弹窗都会卸掉，焦点交给停靠窗口的收起按钮。
    resize(1250, 400);
    expect(document.activeElement).toBe(fold());
    resize(959, 400);
    fireEvent.click(toggle());
    act(() => screen.getByText("消息 2").closest("button")!.focus());
    resize(1250, 400);
    expect(document.activeElement).toBe(fold());
    resize(1250, 399);
    expect(screen.queryByRole("complementary")).toBeNull();
    resize(1250, 400);
    act(() => screen.getByText("消息 2").closest("button")!.focus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(fold());
    expect(fold().getAttribute("aria-expanded")).toBe("false");
    expect(dock.isConnected).toBe(false);
    view.unmount();
    render(<Room messages={[msg(3)]} />);
    // 收起后仍留一行最新发言，正文列表不渲染。点这一行或标题按钮都能展开。
    expect(document.querySelector(".studio-chat-list")).toBeNull();
    expect(document.querySelector(".studio-chat-peek")?.textContent).toBe("Bot消息 3");
    fireEvent.click(document.querySelector(".studio-chat-peek")!);
    expect(document.querySelector(".studio-chat-list")?.textContent).toContain("消息 3");
    fireEvent.click(fold());
    fireEvent.click(fold());
    expect(document.querySelector(".studio-chat-list")).toBeTruthy();
  });
  it("拖动或用方向键调整窗口大小，不超出房间，中断后不残留，重进保留，双击恢复默认", () => {
    const resize = size(1200, 700);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(14, 300, 500, 380),
    );
    HTMLElement.prototype.setPointerCapture = vi.fn();
    const view = render(<Room messages={[msg(1)]} />);
    const main = view.container.querySelector<HTMLElement>(".chat-main")!;
    const now = () => ["width", "height"].map((k) => main.style.getPropertyValue("--dock-" + k));
    const [top, right] = screen.getAllByRole("separator");
    expect(now()).toEqual(["", ""]);
    fireEvent.keyDown(right!, { key: "ArrowRight" });
    fireEvent.keyDown(top!, { key: "ArrowDown" });
    expect(now()).toEqual(["524px", "356px"]);
    const corner = view.container.querySelector('[data-edge="corner"]')!;
    // jsdom 的指针事件不带坐标，用鼠标事件补上。
    const pointer = (type: string, clientX: number, clientY: number, buttons = 1) => {
      const init = { bubbles: true, cancelable: true, clientX, clientY, buttons };
      const event = new MouseEvent(type, init);
      fireEvent(corner, Object.assign(event, { pointerId: 1 }));
    };
    pointer("pointerdown", 500, 300);
    pointer("pointermove", 560, 260);
    expect(now()).toEqual(["560px", "420px"]);
    pointer("pointermove", 5000, -5000);
    expect(now()).toEqual(["1112px", "638px"]);
    pointer("pointermove", -5000, 5000);
    expect(now()).toEqual(["360px", "240px"]);
    pointer("pointerup", 0, 0);
    pointer("pointermove", 560, 260);
    expect(now()).toEqual(["360px", "240px"]);
    const dragging = () => document.body.classList.contains("resizing-dock");
    expect(dragging()).toBe(false);
    // 拖到一半按 Esc 是放弃这次调整，窗口不收起。
    pointer("pointerdown", 500, 300);
    pointer("pointermove", 560, 260);
    expect(now()).toEqual(["560px", "420px"]);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect([...now(), dragging()]).toEqual(["360px", "240px", false]);
    pointer("pointermove", 560, 260);
    expect(now()).toEqual(["360px", "240px"]);
    expect(view.container.querySelector(".studio-chat-list")).toBeTruthy();
    // 在浏览器外松手没收到事件，回来时没按着，不再跟着鼠标变。
    pointer("pointerdown", 500, 300);
    expect(dragging()).toBe(true);
    pointer("pointermove", 560, 260, 0);
    expect([...now(), dragging()]).toEqual(["360px", "240px", false]);
    // 拖到一半窗口变窄换成弹窗，把手已经不在，禁选也要一起清掉。
    pointer("pointerdown", 500, 300);
    expect(dragging()).toBe(true);
    resize(959, 700);
    expect(screen.queryByRole("separator")).toBeNull();
    expect(dragging()).toBe(false);
    view.unmount();
    resize(1200, 700);
    const again = render(<Room messages={[msg(1)]} />);
    const restored = again.container.querySelector<HTMLElement>(".chat-main")!;
    expect(restored.style.getPropertyValue("--dock-width")).toBe("360px");
    fireEvent.doubleClick(screen.getAllByRole("separator")[0]!);
    expect(restored.style.getPropertyValue("--dock-width")).toBe("");
    expect(localStorage.getItem("superhive.studio.chat.size")).toBe("{}");
  });
  it("拖小窗口后仍跟随新消息，迟到的滚动事件不算上翻，自己上翻才停住", () => {
    size(1200, 700);
    const view = render(<Room messages={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => msg(i))} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    let height = 300;
    Object.defineProperty(list, "clientHeight", { get: () => height });
    chatLayout(list, {});
    const show = (last: number) =>
      view.rerender(<Room messages={Array.from({ length: last }, (_, i) => msg(i + 1))} />);
    show(11);
    expect(list.scrollTop).toBe(580);
    // 列表先变矮，上一次对齐的滚动事件这时才到，离底部已经有 200。
    height = 100;
    fireEvent.scroll(list);
    show(12);
    expect(list.scrollTop).toBe(860);
    fireEvent.scroll(list);
    list.scrollTop = 300;
    fireEvent.scroll(list);
    show(13);
    expect(list.scrollTop).toBe(300);
  });
  it("读旧消息时拖小窗口，看得见的选中行跟着留在列表里，自己滚走的不拉回来", () => {
    size(1200, 700);
    const messages = Array.from({ length: 30 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    let height = 480;
    Object.defineProperty(list, "clientHeight", { get: () => height });
    const key = chatLayout(list, {});
    const drag = (to: number) => {
      height = to;
      view.rerender(<Room messages={[...messages]} />);
      fireEvent.scroll(list);
    };
    drag(480);
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("Home");
    for (let i = 0; i < 5; i++) key("ArrowDown");
    const row = () => document.activeElement!.getBoundingClientRect();
    expect([list.scrollTop, row().top, row().bottom]).toEqual([0, 400, 480]);
    drag(200);
    expect([row().top, row().bottom]).toEqual([120, 200]);
    // 比列表还高时从头显示。
    drag(60);
    expect(row().top).toBe(0);
    drag(480);
    list.scrollTop = 1200;
    fireEvent.scroll(list);
    drag(200);
    expect(list.scrollTop).toBe(1200);
  });
  it("快速拖动时，上一次对齐的滚动事件晚到，不把选中行当成自己滚走的", () => {
    size(1200, 700);
    const messages = Array.from({ length: 30 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    let height = 480;
    Object.defineProperty(list, "clientHeight", { get: () => height });
    const key = chatLayout(list, {});
    const align = () => view.rerender(<Room messages={[...messages]} />);
    align();
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("Home");
    for (let i = 0; i < 5; i++) key("ArrowDown");
    for (const next of [400, 320, 240, 160]) {
      // 已经变矮，还没重新对齐，上一步的滚动事件先到。
      height = next;
      fireEvent.scroll(list);
      align();
      const { top, bottom } = document.activeElement!.getBoundingClientRect();
      expect([top, bottom]).toEqual([next - 80, next]);
    }
  });
  it("来信时停在正在读的地方，选中行只露一点也不拉回来，滚动和来信同时到也不丢", () => {
    size(1200, 700);
    const all = Array.from({ length: 30 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={all.slice(0, 22)} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    Object.defineProperty(list, "clientHeight", { get: () => 240 });
    const key = chatLayout(list, { m3: 200 });
    const arrive = (last: number) => view.rerender(<Room messages={all.slice(0, last)} />);
    arrive(22);
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("Home");
    for (let i = 0; i < 6; i++) key("ArrowDown");
    const rest = list.scrollTop;
    list.scrollTop = rest - 60;
    fireEvent.scroll(list);
    arrive(23);
    expect(list.scrollTop).toBe(rest - 60);
    // 刚滚动，滚动事件还没到，新消息先到了。
    list.scrollTop = rest - 100;
    arrive(24);
    expect(list.scrollTop).toBe(rest - 100);
  });
  it("从最新处往上滚一点，多出「回到最新消息」把列表压矮，也停在滚到的地方", () => {
    size(1200, 700);
    let align = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(el: Element) {
          if (el.matches(".studio-chat-list")) align = this.notify;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const messages = Array.from({ length: 20 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const latest = () => screen.queryByRole("button", { name: "回到最新消息" });
    // 每次量行高都会读这里。只检查按钮是否挂载，避免在布局模拟中重复计算全页的无障碍名称。
    Object.defineProperty(list, "clientHeight", {
      get: () => (list.nextElementSibling?.matches(".studio-chat-latest") ? 196 : 240),
    });
    const key = chatLayout(list, {});
    view.rerender(<Room messages={[...messages]} />);
    const end = 20 * 80 - 240;
    act(() => (list.lastElementChild as HTMLElement).focus());
    for (const up of [20, 60, 120]) {
      key("End");
      act(() => align());
      expect([list.scrollTop, latest()]).toEqual([end, null]);
      list.scrollTop = end - up;
      fireEvent.scroll(list);
      expect(latest()).toBeTruthy();
      act(() => align());
      expect(list.scrollTop).toBe(end - up);
    }
  });
  it("首次上翻还没收到滚动事件就来信，保留刚滚到的位置并计入本批消息", () => {
    size();
    const messages = Array.from({ length: 20 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const key = chatLayout(list, {});
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("End");
    const end = list.scrollTop;
    list.scrollTop -= 60;
    view.rerender(<Room messages={[...messages, msg(21), msg(22)]} />);
    expect(list.scrollTop).toBe(end - 60);
    expect(screen.getByText("↓ 2 条新消息")).toBeTruthy();
    fireEvent.scroll(list);
    expect(list.scrollTop).toBe(end - 60);
  });
  it.each([28, 60])("已有 %i 条时滚轮先到、浏览器尚未移动，来信不能抢先写到底部", (count) => {
    size();
    const messages = Array.from({ length: count }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    Object.defineProperty(list, "clientHeight", { value: 253 });
    const key = chatLayout(list, {});
    const last = list.lastElementChild as HTMLElement;
    act(() => last.focus());
    key("End");
    const top = last.getBoundingClientRect().top;
    const write = vi.spyOn(list, "scrollTop", "set");
    vi.useFakeTimers();
    expect(fireEvent.wheel(list, { deltaY: -54 })).toBe(true);
    view.rerender(<Room messages={[...messages, msg(count + 1)]} />);
    view.rerender(<Room messages={[...messages, msg(count + 1), msg(count + 2)]} />);
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(write).not.toHaveBeenCalled();
    // 此时浏览器才执行默认滚动。窗口满时两条旧消息已被挤走。
    list.scrollTop -= 54;
    fireEvent.scroll(list);
    expect(last.getBoundingClientRect().top).toBe(top + 54);
    fireEvent.click(screen.getByText("↓ 2 条新消息"));
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
  });
  it("滚轮没有实际移动时恢复跟随，缩放和向下滚动不延迟跟随", () => {
    size();
    const messages = Array.from({ length: 20 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const key = chatLayout(list, {});
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("End");
    act(() => view.container.querySelector<HTMLElement>(".studio-chat-collapse")!.focus());
    vi.useFakeTimers();
    fireEvent.wheel(list, { deltaY: -54 });
    view.rerender(<Room messages={[...messages, msg(21)]} />);
    expect(list.scrollTop).toBe(20 * 80 - list.clientHeight);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    fireEvent.wheel(list, { deltaY: -54, ctrlKey: true });
    view.rerender(<Room messages={[...messages, msg(21), msg(22)]} />);
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    fireEvent.wheel(list, { deltaY: 54 });
    view.rerender(<Room messages={[...messages, msg(21), msg(22), msg(23)]} />);
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
  });
  it("短段和长段混排时，拉宽再缩窄按段内位置保留，不能按整篇比例跳段", () => {
    size();
    const content = Array.from({ length: 48 }, (_, i) => "简明记录。".repeat(i < 24 ? 1 : 4)).join(
      "\n\n",
    );
    const messages = Array.from({ length: 40 }, (_, i) => msg(i + 1, i === 9 ? { content } : {}));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    let width = 360;
    Object.defineProperty(list, "clientWidth", { get: () => width });
    Object.defineProperty(list, "clientHeight", { value: 120 });
    const heights = { m10: 2400 };
    chatLayout(list, heights);
    const row = list.children[9]!;
    const blocks = row.querySelectorAll('[data-block="paragraph"]');
    expect(blocks).toHaveLength(48);
    blocks.forEach((block, i) => {
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => {
        const tall = width === 360 ? 80 : 20;
        const top =
          row.getBoundingClientRect().top + Math.min(i, 24) * 20 + Math.max(0, i - 24) * tall;
        return new DOMRect(0, top, width, i < 24 ? 20 : tall);
      });
    });
    const drag = (to: number) => {
      width = to;
      heights.m10 = width === 360 ? 2400 : 960;
      view.rerender(<Room messages={[...messages]} />);
    };
    drag(360);
    fireEvent.scroll(list, { target: { scrollTop: 9 * 80 + 19 * 20 + 5 } });
    drag(980);
    expect(blocks[19]!.getBoundingClientRect().top).toBe(-5);
    drag(360);
    fireEvent.scroll(list, { target: { scrollTop: 9 * 80 + 24 * 20 + 7 * 80 + 40 } });
    drag(980);
    expect(blocks[31]!.getBoundingClientRect().top).toBe(-10);
    drag(360);
    expect(blocks[31]!.getBoundingClientRect().top).toBe(-40);
  });
  it("详情期间连续来信，关闭还焦点时只滚动列表，把原文露出来", () => {
    size();
    const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const key = chatLayout(list, {});
    const last = list.lastElementChild as HTMLElement;
    act(() => last.focus());
    key("End");
    fireEvent.click(last);
    act(() => last.blur());
    const batch = Array.from({ length: 12 }, (_, i) => msg(61 + i));
    view.rerender(<Room messages={[...messages, ...batch]} />);
    act(() => last.focus({ preventScroll: true }));
    expect(document.activeElement).toBe(last);
    expect(last.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(list.clientHeight);
    expect(screen.getByText("↓ 12 条新消息")).toBeTruthy();
  });
  it("长文读到一半时改窗口宽度，换行变了仍停在读到的地方，下面的选中行不会被顶出去", () => {
    size(1200, 700);
    const messages = Array.from({ length: 20 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    let width = 360;
    Object.defineProperty(list, "clientHeight", { get: () => 240 });
    Object.defineProperty(list, "clientWidth", { get: () => width });
    const heights: Record<string, number> = { [messages[4]!.id]: 600 };
    const key = chatLayout(list, heights);
    const align = () => view.rerender(<Room messages={[...messages]} />);
    align();
    act(() => (list.lastElementChild as HTMLElement).focus());
    key("Home");
    while (document.activeElement !== list.children[5]) key("ArrowDown");
    // 第 5 条前面有 320，自己高 600，读到 440 处，下面露出第 6 条。
    expect(list.scrollTop).toBe(760);
    width = 700;
    heights[messages[4]!.id] = 300;
    align();
    expect(list.scrollTop).toBe(320 + 220);
    const { top, bottom } = document.activeElement!.getBoundingClientRect();
    expect([top, bottom]).toEqual([80, 160]);
  });
  it("窄屏正反 Tab 只停选中行，方向键和首尾键浏览，撤回最后一条移回关闭键", () => {
    size(390, 780);
    const view = render(<Room messages={[msg(1), msg(2), msg(3)]} />);
    fireEvent.click(screen.getByRole("button"));
    const dialog = screen.getByRole("dialog");
    const key = (key: string, shiftKey = false) =>
      fireEvent.keyDown(document.activeElement!, { key, shiftKey });
    expect(document.activeElement).toBe(dialog);
    key("Tab", true);
    const active = () => (document.activeElement as HTMLElement).dataset.messageId;
    expect(active()).toBe("m3");
    key("Home");
    expect(active()).toBe("m1");
    key("ArrowDown");
    expect(active()).toBe("m2");
    key("End");
    expect(active()).toBe("m3");
    key("Tab");
    expect(document.activeElement).toBe(dialog.querySelector(".app-dialog-close"));
    key("Tab");
    expect(active()).toBe("m3");
    view.rerender(<Room messages={[]} />);
    expect(document.activeElement).toBe(dialog.querySelector(".app-dialog-close"));
    expect(dialog.querySelector(".studio-chat-empty")).toBeTruthy();
  });
  it("单条跨屏时上下键能读到中段和两端，读到末尾后仍能看到下一条短消息", () => {
    size();
    const article = msg(1, { content: "第一屏\n\n第二屏\n\n第三屏" });
    const view = render(<Room messages={[article]} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const first = list.firstElementChild as HTMLElement;
    const height = list.clientHeight;
    let top = 0;
    Object.defineProperties(list, {
      scrollHeight: { get: () => 3 * height + 80 * (list.childElementCount - 1) },
      scrollTop: {
        get: () => top,
        set: (v: number) => {
          top = Math.max(0, Math.min(v, list.scrollHeight - height));
        },
      },
    });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, height));
    vi.spyOn(first, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, -top, 300, 3 * height),
    );
    const key = (key: string) => {
      fireEvent.keyDown(document.activeElement!, { key });
      fireEvent.scroll(list);
    };
    act(() => first.focus());
    key("End");
    expect(top).toBe(2 * height);
    key("ArrowUp");
    expect(top).toBeGreaterThan(height);
    expect(top).toBeLessThan(2 * height);
    key("Home");
    expect(top).toBe(0);
    key("ArrowDown");
    expect(top).toBeGreaterThan(0);
    expect(top).toBeLessThan(height);
    key("End");
    view.rerender(<Room messages={[article, msg(2)]} />);
    expect(top).toBe(2 * height + 80);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
    expect(document.activeElement).toBe(first);
    key("ArrowDown");
    expect(document.activeElement).toBe(list.lastElementChild);
    key("ArrowUp");
    expect(document.activeElement).toBe(first);
    expect(top).toBe(2 * height + 80);
  });
  it.each(["第 61 条到来", "撤回首条并补进更早消息"])("%s，下一条保留键盘焦点并可见", (mode) => {
    size();
    const withdraw = mode.startsWith("撤回");
    const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1));
    if (withdraw) messages.unshift(msg(0));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const key = chatLayout(list, { m0: 1120, m1: 1680 });
    const second = list.children[1] as HTMLElement;
    act(() => second.focus());
    key("Home");
    for (let n = 0; n < 4; n++) key("ArrowDown");
    expect(document.activeElement).toBe(second);
    const y = second.getBoundingClientRect().top;
    expect(y).toBe(list.clientHeight - 80);
    const next = withdraw
      ? messages.map((m) => (m.seq === 1 ? msg(1, { deletedAt: stamp }) : m))
      : [...messages, msg(61)];
    view.rerender(<Room messages={next} />);
    expect(list.childElementCount).toBe(60);
    expect(document.activeElement).toBe(second);
    expect(second.getBoundingClientRect().top).toBe(withdraw ? y : 0);
    if (!withdraw)
      expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("1");
  });
  it("中段唯一可见的长文被撤回，接着读下一条，即使窗口头部补入历史消息", () => {
    size();
    const messages = Array.from({ length: 61 }, (_, i) => msg(i));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    chatLayout(list, { m10: 1680 });
    fireEvent.scroll(list, { target: { scrollTop: 9 * 80 + 560 } });
    view.rerender(
      <Room messages={messages.map((m) => (m.seq === 10 ? { ...m, deletedAt: stamp } : m))} />,
    );
    expect(list.firstElementChild?.getAttribute("data-message-id")).toBe("m0");
    expect(list.querySelector('[data-message-id="m11"]')!.getBoundingClientRect().top).toBe(0);
  });
  it("唯一可见的长文被挤出时从剩余消息顶部继续读", () => {
    size();
    const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    chatLayout(list, { m1: 1680 });
    fireEvent.scroll(list, { target: { scrollTop: 560 } });
    view.rerender(<Room messages={[...messages, msg(61)]} />);
    expect(list.scrollTop).toBe(0);
    expect(list.firstElementChild?.getAttribute("data-message-id")).toBe("m2");
  });
  it.each([545, 575])("焦点行高 %i，读到末尾时显示下一条短消息，连续来信保留末段", (height) => {
    size();
    const messages = Array.from({ length: 9 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages.slice(0, 1)} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    const key = chatLayout(list, { m1: height });
    const first = list.firstElementChild as HTMLElement;
    act(() => first.focus());
    key("End");
    const append = (n: number) => view.rerender(<Room messages={messages.slice(0, n)} />);
    append(2);
    expect(first.getBoundingClientRect().bottom).toBe(list.clientHeight - 80);
    expect(list.lastElementChild?.getBoundingClientRect().bottom).toBe(list.clientHeight);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
    append(7);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
    append(8);
    const y = first.getBoundingClientRect().bottom;
    expect(y).toBeGreaterThanOrEqual(72);
    expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("1");
    append(9);
    expect(first.getBoundingClientRect().bottom).toBe(y);
    expect(document.activeElement).toBe(first);
    expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("2");
  });
  it.each(["End", "ArrowDown"])("用 %s 到末条时清掉提示并跟随下一条消息", (key) => {
    size();
    const messages = Array.from({ length: 10 }, (_, i) => msg(i + 1));
    const view = render(<Room messages={messages} />);
    const list = view.container.querySelector<HTMLElement>(".studio-chat-list")!;
    // jsdom 没有布局。模拟每行 80px、底部 8px 留白，末行刚好露出时还没滚到底。
    const height = list.clientHeight;
    let top = 0;
    Object.defineProperties(list, {
      scrollHeight: { get: () => list.childElementCount * 80 + 8 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, list.scrollHeight - height);
        },
      },
    });
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, height));
    const measure = (i: number) => {
      const row = list.children[i] as HTMLElement;
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, i * 80 - list.scrollTop, 300, 80),
      );
      return row;
    };
    messages.forEach((_, i) => measure(i));
    fireEvent.scroll(list, { target: { scrollTop: 80 } });
    view.rerender(<Room messages={[...messages, msg(11)]} />);
    const last = measure(10);
    expect(list.scrollTop).toBe(80);
    expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("1");
    const previous = list.children[9] as HTMLElement;
    act(() => previous.focus());
    fireEvent.keyDown(previous, { key });
    expect(document.activeElement).toBe(last);
    expect(list.scrollTop + height).toBeGreaterThanOrEqual(list.scrollHeight);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
    const appendThrough = (lastSeq: number) =>
      view.rerender(<Room messages={Array.from({ length: lastSeq }, (_, i) => msg(i + 1))} />);
    appendThrough(12);
    expect(list.scrollTop + height).toBe(list.scrollHeight);
    expect(document.activeElement).toBe(last);

    // 第 17 条开始会将键盘焦点推出视口。暂停跟随时也要计入这一条。
    appendThrough(16);
    expect(view.container.querySelector(".studio-chat-latest")).toBeNull();
    appendThrough(17);
    expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("1");
    appendThrough(19);
    expect(view.container.querySelector(".studio-chat-latest")?.textContent).toContain("3");
    expect(document.activeElement).toBe(last);
  });
  it("附件只预览名称，原文跳转失败原地提示，重试与关闭时取消前次定位", () => {
    size();
    const locate = vi.fn<Locate>();
    const file = {
      id: "file",
      name: "设计稿.pdf",
      kind: "file" as const,
      size: 4096,
      mime: "application/pdf",
      sha256: "0".repeat(64),
    };
    const { container } = render(
      <Room
        messages={[
          msg(1, { attachments: [file], content: "" }),
          msg(2, { senderName: "Alice", senderType: "human", content: "**更新**" }),
        ]}
        onLocate={locate}
      />,
    );
    expect(container.querySelector("[data-self]")?.textContent).toContain("更新");
    expect(container.querySelector("a,iframe")).toBeNull();
    fireEvent.click(screen.getByText("设计稿.pdf"));
    const [target, first] = locate.mock.calls[0]!;
    expect(target).toEqual({ messageId: "m1", messageSeq: 1 });
    act(() => first.onError("暂时找不到"));
    expect(screen.getByRole("alert").textContent).toBe("暂时找不到");
    fireEvent.click(container.querySelector("[data-self]")!);
    expect(first.signal.aborted).toBe(true);
    act(() => first.onError("过期消息"));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(container.querySelector(".studio-chat-collapse")!);
    expect(locate.mock.calls[1]![1].signal.aborted).toBe(true);
  });
});

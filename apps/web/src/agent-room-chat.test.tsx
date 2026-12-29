// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  const chat = useStudioChat("room");
  return (
    <section className="agent-room">
      {chat.trigger}
      {chat.open && (
        <StudioChat
          roomId="room"
          username="Alice"
          participants={[]}
          choices={new Map()}
          onLocate={onLocate}
          messages={messages}
          chat={chat}
        />
      )}
    </section>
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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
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
  it("按场地尺寸切换，不会自动弹窗或丢失焦点，手动收起后重进仍收起", () => {
    const resize = size(960, 350);
    const view = render(<Room messages={[msg(2)]} />);
    const toggle = view.container.querySelector<HTMLButtonElement>(".studio-chat-toggle")!;
    expect(screen.getByRole("complementary")).toBeTruthy();
    act(() => screen.getByText("消息 2").closest("button")!.focus());
    resize(959, 350);
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(toggle);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(document.activeElement).toBe(toggle);
    resize(1250, 349);
    expect(screen.queryByRole("complementary")).toBeNull();
    resize(1250, 350);
    fireEvent.keyDown(screen.getByRole("complementary"), { key: "Escape" });
    expect(document.activeElement).toBe(toggle);
    view.unmount();
    render(<Room messages={[msg(3)]} />);
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("消息 3")).toBeTruthy();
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

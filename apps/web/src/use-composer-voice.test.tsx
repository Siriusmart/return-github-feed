// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invocation, Participant } from "@superhive/protocol";
import type { SendShortcut } from "./app-storage";
import { Composer } from "./composer";
import { useComposer } from "./use-composer";
import { useVoiceInput } from "./voice/use-voice-input";
import type { VoiceState } from "./voice/voice-input";

/** 录音和识别用替身，只看输入框这一头接得对不对 */
const voice = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let state: { phase: string } = { phase: "idle" };
  return {
    active: false,
    turn: 0,
    placed: 0,
    get startable() {
      return state.phase === "idle" || state.phase === "notice";
    },
    finish: vi.fn(),
    toggle: vi.fn(),
    cancel: vi.fn(),
    escape: vi.fn(),
    abandon: vi.fn(),
    flush: vi.fn(),
    getState: () => state,
    getPhase: () => state.phase,
    onLevel: () => () => undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    become(next: { phase: string }) {
      const before = this.startable;
      state = next;
      if (this.startable !== before) this.turn += 1;
      this.active = ["starting", "listening", "finishing"].includes(next.phase);
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("./voice/use-voice-input", () => ({
  useVoiceInput: vi.fn(() => voice),
  voiceBlocked: () => undefined,
}));

const become = (state: VoiceState) => act(() => voice.become(state));
/** 识别定下来一句 */
const spoken = (text: string) => {
  let placed = false;
  act(() => {
    placed = vi.mocked(useVoiceInput).mock.lastCall![0].insert(text);
    if (placed) voice.placed += 1;
  });
  return placed;
};

const send = vi.fn();
const coder = { id: "coder", username: "Coder", type: "agent", provider: "codex" } as Participant;
const work = { status: "running", roomId: "build", agentId: "coder" } as Invocation;
function Room({
  roomId = "build",
  shown = true,
  active = true,
  busy = false,
  sendShortcut = "enter",
}: {
  roomId?: string;
  shown?: boolean;
  active?: boolean;
  /** 房间里有正在干活的 Agent，可以引导 */
  busy?: boolean;
  sendShortcut?: SendShortcut;
}) {
  const composer = useComposer({
    active,
    username: "rd",
    currentRoomId: roomId,
    participants: busy ? [coder] : [],
    messages: [],
    invocations: new Map(busy ? [["task", work]] : []),
    autoSaveDraft: false,
    sendShortcut,
    richComposer: false,
    currentLeadAgent: undefined,
    base: "",
    authToken: "t",
    socketRef: { current: { readyState: WebSocket.OPEN, send } as unknown as WebSocket },
  });
  if (!shown) return null;
  return (
    <Composer
      composer={composer}
      showJumpToBottom={false}
      pendingNewMessages={0}
      jumpToLatest={() => undefined}
      connectionState="online"
      sendShortcut={sendShortcut}
      richComposer={false}
      currentRoomId={roomId}
    />
  );
}

/** 用鼠标或手指点一下 */
const tap = (target: Element, timeStamp: number) => {
  for (const type of ["pointerdown", "mousedown", "click"]) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    fireEvent(target, event);
    if (type === "mousedown" && target.closest(".voice-strip"))
      expect(event.defaultPrevented).toBe(true);
  }
};
const input = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息" });
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const press = (key: string, more: KeyboardEventInit = {}) =>
  fireEvent.keyDown(input(), { key, ...more });

beforeEach(() => {
  send.mockClear();
  for (const call of [
    voice.finish,
    voice.cancel,
    voice.toggle,
    voice.escape,
    voice.flush,
    voice.abandon,
  ])
    call.mockReset();
  voice.become({ phase: "idle" });
});
afterEach(() => {
  // 换个地方点一下，上一条里的连点到此为止
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 900 }));
  cleanup();
});

describe("语音输入接到输入框", () => {
  it("麦克风按钮放在右侧发送按钮旁边（引导右侧、发送左侧），不放在左侧附件旁", () => {
    const view = render(<Room busy />);
    type("@Coder 看一下");
    const actions = document.querySelector(".composer-actions")!;
    const attach = document.querySelector(".composer-attach")!;
    const steer = screen.getByRole("button", { name: "引导" });
    const voiceButton = screen.getByRole("button", { name: "语音输入" });
    const sendButton = screen.getByRole("button", { name: "发送" });

    expect(voiceButton.classList.contains("composer-mic")).toBe(true);
    expect(voiceButton.classList.contains("composer-attach")).toBe(false);
    expect(actions.contains(attach)).toBe(false);
    expect(actions.contains(voiceButton)).toBe(true);
    expect(actions.contains(sendButton)).toBe(true);

    const buttons = [...actions.querySelectorAll("button")];
    expect(buttons).toEqual([steer, voiceButton, sendButton]);

    // 切换房间时麦克风随 .composer-actions 重建，避免旧房间按下、新房间松开误开录
    view.rerender(<Room roomId="other" busy />);
    expect(document.querySelector(".composer-mic")).not.toBe(voiceButton);
  });

  it("说的话插到光标处，紧接着的下一句接着往后排；光标跟着走", () => {
    render(<Room />);
    type("先看 ，再说");
    input().focus();
    input().setSelectionRange(3, 3);
    expect(spoken("README")).toBe(true);
    spoken("和日志");
    expect(input().value).toBe("先看 README 和日志，再说");
    expect(input().selectionStart).toBe("先看 README 和日志".length);
  });

  it("没点过输入框时接在草稿末尾", () => {
    render(<Room />);
    type("已有的草稿。");
    input().blur();
    input().setSelectionRange(0, 0);
    spoken("新的一句");
    expect(input().value).toBe("已有的草稿。新的一句");
  });

  it("输入法正在组字时不插", () => {
    render(<Room />);
    fireEvent.compositionStart(input());
    expect(spoken("等一下")).toBe(false);
    expect(input().value).toBe("");
    fireEvent.compositionEnd(input());
    expect(spoken("等一下")).toBe(true);
  });

  it("说话时回车、Esc 只结束语音，发送按钮不能点；说完再回车才发出去", () => {
    render(<Room />);
    type("帮我看一下");
    become({ phase: "listening", partial: "", silent: false });
    expect(screen.getByRole("button", { name: "发送" })).toHaveProperty("disabled", true);
    press("Enter");
    press("Escape");
    expect(voice.finish).toHaveBeenCalledOnce();
    expect(voice.escape).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe("帮我看一下");

    become({ phase: "idle" });
    press("Enter");
    expect(voice.finish).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([{}, { metaKey: true }, { ctrlKey: true }])(
    "按住回车（%o）结束说话：松手前的连发不会把草稿发出去，松开再按才发",
    (combo) => {
      render(<Room />);
      type("帮我看一下");
      become({ phase: "listening", partial: "", silent: false });
      press("Enter", combo);
      expect(voice.finish).toHaveBeenCalledOnce();
      become({ phase: "finishing", partial: "", slow: false });
      press("Enter", { ...combo, repeat: true });
      become({ phase: "idle" });
      for (let i = 0; i < 20; i += 1) press("Enter", { ...combo, repeat: true });
      expect(send).not.toHaveBeenCalled();
      expect(input().value).toBe("帮我看一下");
      fireEvent.keyUp(input(), { key: "Enter" });
      press("Enter", combo);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("按住回车结束说话，中途按了 Esc、Shift：回车没松手，照样不会发出去", () => {
    render(<Room />);
    type("帮我看一下");
    become({ phase: "listening", partial: "", silent: false });
    press("Enter");
    become({ phase: "idle" });
    press("Escape");
    fireEvent.keyUp(input(), { key: "Escape" });
    for (let i = 0; i < 20; i += 1) press("Enter", { repeat: true });
    press("Enter", { repeat: true, shiftKey: true });
    press("Enter", { repeat: true, metaKey: true });
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe("帮我看一下");
    press("Enter");
    expect(send).toHaveBeenCalledOnce();
  });

  /** 浏览器会不会接着把这一下当成点按钮 */
  const clicks = (target: Element, more: KeyboardEventInit = {}) =>
    fireEvent.keyDown(target, { key: "Enter", ...more });

  it("按住回车结束说话，松手前焦点移到发送、麦克风或别处：连发都不算点击", () => {
    render(<Room />);
    const elsewhere = document.body.appendChild(document.createElement("button"));
    try {
      type("帮我看一下");
      become({ phase: "listening", partial: "", silent: false });
      press("Enter");
      become({ phase: "idle" });
      const buttons = [
        screen.getByRole("button", { name: "发送" }),
        screen.getByRole("button", { name: "语音输入" }),
        elsewhere,
      ];
      for (const button of buttons) {
        button.focus();
        for (const more of [{}, { shiftKey: true }, { metaKey: true }])
          expect(clicks(button, { ...more, repeat: true })).toBe(false);
      }
      // 松开再按是新的一下；别的键不受影响
      fireEvent.keyUp(elsewhere, { key: "Enter" });
      for (const button of buttons) {
        expect(clicks(button)).toBe(true);
        expect(fireEvent.keyDown(button, { key: " ", repeat: true })).toBe(true);
      }
      expect(clicks(elsewhere, { repeat: true })).toBe(true);
    } finally {
      elsewhere.remove();
    }
  });

  it("macOS 按着 Cmd 松开回车没有 keyup：下一次新按下就放行", () => {
    render(<Room />);
    type("帮我看一下");
    become({ phase: "listening", partial: "", silent: false });
    press("Enter", { metaKey: true });
    become({ phase: "idle" });
    const button = screen.getByRole("button", { name: "发送" });
    expect(clicks(button, { metaKey: true, repeat: true })).toBe(false);
    expect(clicks(button)).toBe(true);
    press("Enter");
    expect(send).toHaveBeenCalledOnce();
  });

  it("没在说话时，按住回车的连发也不会点到输入栏里的按钮；输入框里照样连着换行", () => {
    render(<Room sendShortcut="modifier-enter" />);
    type("帮我看一下");
    for (const name of ["发送", "语音输入"]) {
      const button = screen.getByRole("button", { name });
      expect(clicks(button)).toBe(true);
      expect(clicks(button, { repeat: true })).toBe(false);
    }
    expect(press("Enter")).toBe(true);
    expect(press("Enter", { repeat: true })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("状态条上的按钮都不抢焦点；点完原处换成「发送」，接着连点也不会发出去", () => {
    render(<Room />);
    type("帮我看一下");
    const states: [VoiceState, string][] = [
      [{ phase: "listening", partial: "", silent: false }, "完成"],
      [{ phase: "finishing", partial: "", slow: true }, "不等了"],
      [{ phase: "notice", notice: "interrupted" }, "关闭"],
      [{ phase: "notice", notice: "failed" }, "重试"],
      [{ phase: "downloading", received: 1, total: 2 }, "关闭"],
    ];
    let now = 100_000;
    for (const [state, name] of states) {
      become(state);
      tap(screen.getByRole("button", { name }), (now += 10_000));
      become({ phase: "idle" });
      tap(screen.getByRole("button", { name: "发送" }), (now += 360));
      expect(send, name).not.toHaveBeenCalled();
    }
    // 停一下再点就是要发送
    tap(screen.getByRole("button", { name: "发送" }), now + 1_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it("连点麦克风停下来：后面几下不会又录上；刚打开就想停，马上点照样停", () => {
    render(<Room />);
    const mic = (name: string) => screen.getByRole("button", { name });
    let now = 200_000;
    tap(mic("语音输入"), now);
    become({ phase: "starting" });
    tap(mic("结束语音输入"), (now += 200));
    expect(voice.toggle).toHaveBeenCalledTimes(2);
    for (const phase of ["finishing", "idle", "idle"] as const) {
      become(phase === "idle" ? { phase } : { phase, partial: "", slow: false });
      tap(mic("语音输入"), (now += 340));
    }
    expect(voice.toggle).toHaveBeenCalledTimes(2);
    tap(mic("语音输入"), (now += 700));
    expect(voice.toggle).toHaveBeenCalledTimes(3);
    // 刚打开，马上按 Esc 停了，又想说：那一下是要开，不拦
    become({ phase: "listening", partial: "", silent: false });
    become({ phase: "idle" });
    tap(mic("语音输入"), now + 300);
    expect(voice.toggle).toHaveBeenCalledTimes(4);
  });

  /** 按住一个按钮，松手时浏览器认不认这一下由它自己决定；返回松手 */
  const hold = (way: string, target: Element) => {
    if (way === "鼠标") {
      // jsdom 的 PointerEvent 没有坐标
      fireEvent(target, new MouseEvent("pointerdown", { bubbles: true }));
      return () => fireEvent.click(target, { detail: 1 });
    }
    fireEvent.keyDown(target, { key: " " });
    fireEvent.keyDown(target, { key: " ", repeat: true });
    // 拦下松开空格，浏览器就不会点
    return () => fireEvent.keyUp(target, { key: " " }) && fireEvent.click(target, { detail: 0 });
  };
  const mic = () => document.querySelector(".composer-mic")!;

  it.each([
    ["展开输入框", "发送"],
    ["添加附件", "语音输入"],
    ["完成", "发送"],
  ])("在「%s」按住空格，录音中断后换到「%s」连发再松开：不执行新动作", (from, to) => {
    render(<Room />);
    type("等我确认。");
    become({ phase: "listening", partial: "", silent: false });
    fireEvent.keyDown(screen.getByRole("button", { name: from }), { key: " " });
    spoken("保留草稿。");
    become({ phase: "notice", notice: "interrupted" });
    const target = screen.getByRole("button", { name: to });
    fireEvent.keyDown(target, { key: " ", repeat: true });
    expect(fireEvent.keyUp(target, { key: " " })).toBe(false);
    expect(input().value).toBe("等我确认。保留草稿。");
    // 重新按一下才算
    hold("空格", target)();
    expect(to === "发送" ? send : voice.toggle).toHaveBeenCalledOnce();
  });

  it.each([
    ["发送", "引导", true],
    ["引导", "发送", true],
    ["引导", "发送", false],
  ] as const)("空格从「%s」移到「%s」时不能串用，任务仍在执行 %s", (from, to, busy) => {
    const view = render(<Room busy />);
    type("@Coder 等一下");
    fireEvent.keyDown(screen.getByRole("button", { name: from }), { key: " " });
    view.rerender(<Room busy={busy} />);
    const target = screen.getByRole("button", { name: to });
    fireEvent.keyDown(target, { key: " ", repeat: true });
    expect(fireEvent.keyUp(target, { key: " " })).toBe(false);
    hold("空格", target)();
    expect(send).toHaveBeenCalledOnce();
    expect(Boolean(JSON.parse(send.mock.calls[0]![0]).steer)).toBe(to === "引导");
  });

  it.each(["语音输入", "重试"])("点完「完成」用键盘按「%s」重新录音，原处再点一次就停", (name) => {
    render(<Room />);
    const listening = { phase: "listening", partial: "", silent: false } as const;
    become(listening);
    const done = () => screen.getByRole("button", { name: "完成" });
    tap(done(), 100_000);
    expect(voice.finish).toHaveBeenCalledOnce();
    become(name === "重试" ? { phase: "notice", notice: "failed" } : { phase: "idle" });
    fireEvent.click(screen.getByRole("button", { name }), { detail: 0 });
    expect(voice.toggle).toHaveBeenCalledOnce();
    become(listening);
    tap(done(), 100_350);
    expect(voice.finish).toHaveBeenCalledTimes(2);
  });

  it.each(["鼠标", "空格"])("用%s按住麦克风，松手前停了、开了、换了一次录音：都不算", (way) => {
    render(<Room />);
    // 按下是要开始录，松手前没变，照常
    hold(way, mic())();
    expect(voice.toggle).toHaveBeenCalledOnce();
    const listening = { phase: "listening", partial: "", silent: false } as const;
    become(listening);
    let release = hold(way, mic());
    become({ phase: "idle" });
    release();
    // 按下时没在录，松手前录了又停了
    release = hold(way, mic());
    become(listening);
    become({ phase: "notice", notice: "quiet" });
    release();
    // 按下时还在写最后一句，按钮是灰的
    become({ phase: "finishing", partial: "", slow: false });
    release = hold(way, mic());
    become({ phase: "idle" });
    release();
    expect(voice.toggle).toHaveBeenCalledOnce();
    // 正在打开时按下，松手前打开好了：还是要停
    become({ phase: "starting" });
    release = hold(way, mic());
    become(listening);
    release();
    expect(voice.toggle).toHaveBeenCalledTimes(2);
  });

  it.each(["回车", "轻触"])("正在打开时按住空格，用%s取消：松开空格不会又录上", (way) => {
    render(<Room />);
    voice.toggle.mockImplementation(() =>
      voice.become({ phase: voice.startable ? "starting" : "idle" }),
    );
    fireEvent.click(mic(), { detail: 0 });
    const release = hold("空格", mic());
    if (way === "轻触") hold("鼠标", mic())();
    else {
      fireEvent.keyDown(mic(), { key: "Enter" });
      fireEvent.click(mic(), { detail: 0 });
    }
    expect(voice.toggle).toHaveBeenCalledTimes(2);
    release();
    expect(voice.toggle).toHaveBeenCalledTimes(2);
    expect(voice.getPhase()).toBe("idle");
  });

  it("在麦克风上按下拖到别处松开，再点「重试」录上：读屏直接触发，第一次就停", () => {
    render(<Room />);
    become({ phase: "notice", notice: "denied" });
    hold("鼠标", mic());
    become({ phase: "listening", partial: "", silent: false });
    fireEvent.click(mic(), { detail: 0 });
    expect(voice.toggle).toHaveBeenCalledOnce();
  });

  it.each(["发送", "引导"])("按住「%s」，松手前草稿里又进了话：不发出去，看过再点才发", (name) => {
    render(<Room busy />);
    type("@Coder 帮我看一下");
    const button = () => screen.getByRole<HTMLButtonElement>("button", { name });
    const listening = { phase: "listening", partial: "", silent: false } as const;
    for (const way of ["鼠标", "空格"]) {
      // 按下时还在写最后一句，按钮是灰的
      become({ phase: "finishing", partial: "", slow: false });
      expect(button().disabled).toBe(true);
      let release = hold(way, button());
      spoken("还没确认");
      become({ phase: "idle" });
      expect(button().disabled).toBe(false);
      release();
      // 按下时能发，松手前又录了一句
      release = hold(way, button());
      become(listening);
      spoken("又一句");
      become({ phase: "idle" });
      release();
      expect(send, way).not.toHaveBeenCalled();
    }
    // 只是开了一下麦克风，草稿没变，照常发
    const release = hold("鼠标", button());
    become(listening);
    become({ phase: "idle" });
    release();
    expect(send).toHaveBeenCalledOnce();
  });

  it("读屏直接触发麦克风、发送（没有按下）照常；按在灰掉的按钮上没有按下的事件，松手时好了也不算", () => {
    render(<Room />);
    type("帮我看一下");
    const sendButton = screen.getByRole("button", { name: "发送" });
    for (const [button, done] of [
      [mic(), voice.toggle],
      [sendButton, send],
    ] as const) {
      fireEvent.click(button, { detail: 1 });
      expect(done).not.toHaveBeenCalled();
      fireEvent.click(button, { detail: 0 });
      expect(done).toHaveBeenCalledOnce();
    }
    // Firefox 里读屏触发的 detail 是 1，但不是哪种指针点的
    type("再看一下");
    for (const [button, done] of [
      [mic(), voice.toggle],
      [sendButton, send],
    ] as const) {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
      Object.defineProperty(click, "pointerType", { value: "" });
      fireEvent(button, click);
      expect(done).toHaveBeenCalledTimes(2);
    }
  });

  it("连点「重试」：第二下不会点到换上来的「完成」", () => {
    render(<Room />);
    become({ phase: "notice", notice: "failed" });
    const retry = screen.getByRole("button", { name: "重试" });
    become({ phase: "listening", partial: "", silent: false });
    expect(retry.isConnected).toBe(false);
    expect(screen.getByRole("button", { name: "完成" })).not.toBe(retry);
  });

  it.each([{}, { metaKey: true }])(
    "回车（%o）头一下给了输入法：按住不放的连发也不会发送",
    (combo) => {
      render(<Room />);
      type("帮我看一下");
      press("Enter", { ...combo, isComposing: true });
      press("Enter", { ...combo, repeat: true });
      expect(send).not.toHaveBeenCalled();
      press("Enter", combo);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("麦克风按钮不管因为什么藏起来了，都不接着录", () => {
    vi.useFakeTimers();
    const visible = vi.fn(() => true);
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value: visible,
    });
    try {
      render(<Room />);
      for (const state of [
        { phase: "starting" },
        { phase: "listening", partial: "", silent: false },
      ] as const) {
        voice.finish.mockClear();
        visible.mockReturnValue(true);
        become(state);
        vi.advanceTimersByTime(3_000);
        expect(voice.finish).not.toHaveBeenCalled();
        visible.mockReturnValue(false);
        vi.advanceTimersByTime(500);
        expect(voice.finish).toHaveBeenCalledOnce();
      }
      voice.finish.mockClear();
      become({ phase: "idle" });
      vi.advanceTimersByTime(3_000);
      expect(voice.finish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Reflect.deleteProperty(Element.prototype, "checkVisibility");
    }
  });

  it("在麦克风、重试按钮上按着回车：焦点回到输入框，连发不会结束说话或发送", () => {
    render(<Room />);
    type("帮我看一下");
    become({ phase: "notice", notice: "denied" });
    voice.toggle.mockImplementation(() => voice.become({ phase: "listening" }));
    const retry = screen.getByRole("button", { name: "重试" });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(input());
    press("Enter", { repeat: true });
    expect(voice.finish).not.toHaveBeenCalled();
    become({ phase: "notice", notice: "failed" });
    press("Enter", { repeat: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(voice.cancel).toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
  });

  it("平时用组合键发送的：说话时回车也是说完了；Shift + 回车照样换行", () => {
    render(<Room sendShortcut="modifier-enter" />);
    become({ phase: "listening", partial: "", silent: false });
    // fireEvent 返回 false：默认的换行被拦下了
    expect(press("Enter", { shiftKey: true })).toBe(true);
    expect(voice.finish).not.toHaveBeenCalled();
    expect(press("Enter")).toBe(false);
    expect(voice.finish).toHaveBeenCalledOnce();
    become({ phase: "idle" });
    expect(press("Enter", { repeat: true })).toBe(false);
    expect(press("Enter")).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("输入框没了、房间藏到后面时停下；组完字马上把等着的话放进去", () => {
    vi.useFakeTimers();
    const view = render(<Room />);
    fireEvent.compositionStart(input());
    fireEvent.compositionEnd(input());
    vi.advanceTimersByTime(30);
    expect(voice.flush).toHaveBeenCalledOnce();
    vi.useRealTimers();
    expect(voice.cancel).not.toHaveBeenCalled();
    // 桌面端切到别人的房间：这块只是藏起来，由 useVoiceInput 停
    view.rerender(<Room active={false} />);
    expect(vi.mocked(useVoiceInput).mock.lastCall![0].active).toBe(false);
    // 会话在别处被归档、房间只能看了：输入框卸掉，房间还在
    view.rerender(<Room shown={false} />);
    expect(voice.cancel).toHaveBeenCalledOnce();
    expect(spoken("晚到的话")).toBe(false);
    view.rerender(<Room />);
    expect(input().value).toBe("");
  });

  it("收尾等久了可以不等", () => {
    render(<Room />);
    become({ phase: "finishing", partial: "", slow: false });
    expect(screen.queryByRole("button", { name: "不等了" })).toBeNull();
    become({ phase: "finishing", partial: "", slow: true });
    fireEvent.click(screen.getByRole("button", { name: "不等了" }));
    expect(voice.abandon).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input());
  });

  it("下载模型时照常能发送", () => {
    render(<Room />);
    type("先发这句");
    become({ phase: "downloading", received: 12_000_000, total: 39_000_000 });
    expect(screen.getByText("第一次用，正在下载语音模型 12 / 39 MB")).toBeTruthy();
    press("Enter");
    expect(send).toHaveBeenCalledOnce();
  });

  it("没定下来的话显示在输入框里、不进草稿；换了房间会告诉语音停下", () => {
    const view = render(<Room />);
    become({ phase: "listening", partial: "帮我看", silent: false });
    expect(screen.getByText("帮我看")).toBeTruthy();
    expect(input().value).toBe("");
    const place = () => vi.mocked(useVoiceInput).mock.lastCall![0].place;
    const before = place();
    view.rerender(<Room roomId="other" />);
    expect(place()).not.toBe(before);
  });
});

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    finish: vi.fn(),
    toggle: vi.fn(),
    cancel: vi.fn(),
    getState: () => state,
    getPhase: () => state.phase,
    onLevel: () => () => undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    become(next: { phase: string }) {
      state = next;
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
  });
  return placed;
};

const send = vi.fn();
function Room({ roomId = "build" }: { roomId?: string }) {
  const composer = useComposer({
    username: "rd",
    currentRoomId: roomId,
    participants: [],
    messages: [],
    invocations: new Map(),
    autoSaveDraft: false,
    sendShortcut: "enter",
    richComposer: false,
    currentLeadAgent: undefined,
    base: "",
    authToken: "t",
    socketRef: { current: { readyState: WebSocket.OPEN, send } as unknown as WebSocket },
  });
  return (
    <Composer
      composer={composer}
      showJumpToBottom={false}
      pendingNewMessages={0}
      jumpToLatest={() => undefined}
      connectionState="online"
      sendShortcut="enter"
      richComposer={false}
      currentRoomId={roomId}
    />
  );
}

const input = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息" });
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const press = (key: string) => fireEvent.keyDown(input(), { key });

beforeEach(() => {
  send.mockClear();
  voice.finish.mockClear();
  voice.become({ phase: "idle" });
});
afterEach(cleanup);

describe("语音输入接到输入框", () => {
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
    expect(voice.finish).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe("帮我看一下");

    become({ phase: "idle" });
    press("Enter");
    expect(voice.finish).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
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

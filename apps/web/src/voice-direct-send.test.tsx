// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceModelStatus } from "@superhive/protocol";
import { Composer } from "./composer";
import { hoverTooltip } from "./test-hover";
import { useComposer, type ComposerState } from "./use-composer";
import { openMic, type MicHandlers } from "./voice/mic";
import { voiceModel } from "./voice/voice-api";
import { voiceEngine, type EngineHandlers } from "./voice/voice-engine";

const READY: VoiceModelStatus = { state: "ready", asr: "a.tzf", vad: "v.onnx" };

let micHandlers: MicHandlers | undefined;
let engineHandlers: EngineHandlers | undefined;
const closeMic = vi.fn();
const job = { push: vi.fn(), finish: vi.fn(), cancel: vi.fn() };

vi.mock("./voice/mic", () => ({
  SILENCE: 0.01,
  openMic: vi.fn((handlers: MicHandlers) => {
    micHandlers = handlers;
    return { opened: Promise.resolve(), close: closeMic };
  }),
}));

vi.mock("./voice/voice-api", () => ({
  VoiceDisabledError: class VoiceDisabledError extends Error {},
  voiceModel: vi.fn(async () => READY),
  voiceFileUrl: (_base: string, file: string) => file,
}));

vi.mock("./voice/voice-engine", () => ({
  voiceEngine: {
    start: vi.fn((_options: unknown, handlers: EngineHandlers) => {
      engineHandlers = handlers;
      return job;
    }),
  },
}));

const send = vi.fn();

function RealVoiceRoom({
  studio = false,
  composerRef,
}: {
  studio?: boolean;
  composerRef?: { current?: ComposerState };
}) {
  const composer = useComposer({
    active: true,
    username: "rd",
    currentRoomId: "build",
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
  if (composerRef) composerRef.current = composer;
  return (
    <Composer
      composer={composer}
      studio={studio}
      showJumpToBottom={false}
      pendingNewMessages={0}
      jumpToLatest={() => undefined}
      connectionState="online"
      sendShortcut="enter"
      richComposer={false}
      currentRoomId="build"
    />
  );
}

const input = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "消息" });

async function startListening() {
  fireEvent.click(screen.getByRole("button", { name: "语音输入" }), { detail: 0 });
  await vi.waitFor(() => expect(screen.getByRole("button", { name: "完成" })).toBeTruthy());
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("AudioWorkletNode", class {});
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
  send.mockClear();
  closeMic.mockClear();
  job.push.mockClear();
  job.finish.mockClear();
  job.cancel.mockClear();
  vi.mocked(openMic).mockClear();
  vi.mocked(voiceModel).mockClear();
  vi.mocked(voiceEngine.start).mockClear();
  micHandlers = undefined;
  engineHandlers = undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("真实 VoiceInput 与 Composer 直发集成", () => {
  it("文本已落稿且无尾音时点发送：立即关麦、取消识别、发送并阻断迟到 ASR 回调串入新草稿", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    act(() => engineHandlers!.onHeard("帮我看一下日志。", ""));
    expect(input().value).toBe("帮我看一下日志。");

    fireEvent.click(screen.getByRole("button", { name: "发送" }), { detail: 0 });
    expect(closeMic).toHaveBeenCalledOnce();
    expect(job.cancel).toHaveBeenCalledOnce();
    expect(job.finish).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0]![0]).content).toBe("帮我看一下日志。");
    expect(input().value).toBe("");

    // 发送后迟到的 ASR 回调绝不能写进已清空的新草稿
    act(() => {
      engineHandlers!.onHeard("迟到的脏文本", "迟到尾音");
      engineHandlers!.onFinished();
      micHandlers?.onEnded();
    });
    expect(input().value).toBe("");
    expect(send).toHaveBeenCalledOnce();
  });

  it("存在识别中尾音时点发送：立即关麦，收尾把尾音并入草稿后自动发送一次，不丢最后几个字", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    act(() => {
      engineHandlers!.onHeard("今天下午三点", "一起评审");
    });
    expect(input().value).toBe("今天下午三点");

    const sendBtn = screen.getByRole<HTMLButtonElement>("button", { name: "发送" });
    fireEvent.click(sendBtn, { detail: 0 });
    expect(closeMic).toHaveBeenCalledOnce();
    expect(job.finish).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(sendBtn.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "取消发送" })).toBeTruthy();

    act(() => {
      engineHandlers!.onHeard("一起评审。", "");
      engineHandlers!.onFinished();
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(JSON.parse(send.mock.calls[0]![0]).content).toBe("今天下午三点一起评审。");
    expect(input().value).toBe("");
  });

  it("输入法组字阻塞 #pending 落稿时点发送：等组字结束并落稿后自动发送完整内容", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    fireEvent.compositionStart(input());
    act(() => engineHandlers!.onHeard("组字期间的话", ""));
    expect(input().value).toBe("");

    // #pending 非空，发送按钮可用
    const sendBtn = screen.getByRole<HTMLButtonElement>("button", { name: "发送" });
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn, { detail: 0 });
    expect(job.finish).toHaveBeenCalledOnce();

    act(() => engineHandlers!.onFinished());
    expect(send).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(JSON.parse(send.mock.calls[0]![0]).content).toBe("组字期间的话");
  });

  it("收尾超过 4 秒进入慢态自动取消待发，后续识别结束也不会意外误发", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    act(() => engineHandlers!.onHeard("前半句", "慢尾音"));
    fireEvent.click(screen.getByRole("button", { name: "发送" }), { detail: 0 });
    expect(screen.getByRole("button", { name: "取消发送" })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(screen.queryByRole("button", { name: "取消发送" })).toBeNull();
    expect(screen.getByRole("button", { name: "不等了" })).toBeTruthy();

    act(() => {
      engineHandlers!.onHeard("慢尾音", "");
      engineHandlers!.onFinished();
    });
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe("前半句慢尾音");
  });

  it("识别在收尾中出错（onFailed）：自动取消待发，保留已有草稿并展示错误提示", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    act(() => engineHandlers!.onHeard("已落稿内容", "未完成尾音"));
    fireEvent.click(screen.getByRole("button", { name: "发送" }), { detail: 0 });
    expect(screen.getByRole("button", { name: "取消发送" })).toBeTruthy();

    act(() => engineHandlers!.onFailed("worker crashed"));
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe("已落稿内容");
    expect(screen.getByText("语音识别没能启动，请重试")).toBeTruthy();
  });

  it("录音中断进入 finishing 后点发送：尾音落稿后发出消息并清理状态条回到 idle", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    act(() => {
      engineHandlers!.onHeard("前半句", "收尾词");
      micHandlers!.onEnded();
    });
    expect(screen.getByRole("button", { name: "发送" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "发送" }), { detail: 0 });
    expect(screen.getByRole("button", { name: "取消发送" })).toBeTruthy();

    act(() => {
      engineHandlers!.onHeard("收尾词。", "");
      engineHandlers!.onFinished();
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(JSON.parse(send.mock.calls[0]![0]).content).toBe("前半句收尾词。");
    expect(document.querySelector(".voice-strip")).toBeNull();
  });

  it("富文本编辑器 insertSpoken 批处理更新草稿时，同帧 onHeard+onFinished 不取消待发且发送完整内容", async () => {
    const composerRef: { current?: ComposerState } = {};
    render(<RealVoiceRoom composerRef={composerRef} />);
    await startListening();
    // 模拟 RichComposer 的 insertSpoken：通过 setDraft 异步批处理更新，不走 flushSync
    let richValue = "第一段";
    act(() => composerRef.current!.setDraft(richValue));
    composerRef.current!.textareaRef.current = {
      focus: () => undefined,
      setSelectionRange: () => undefined,
      insertSpoken: (text: string) => {
        richValue += text;
        composerRef.current!.setDraft(richValue);
        return true;
      },
    };
    act(() => engineHandlers!.onHeard("", "第二段"));
    fireEvent.click(screen.getByRole("button", { name: "发送" }), { detail: 0 });

    act(() => {
      engineHandlers!.onHeard("第二段", "");
      engineHandlers!.onFinished();
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(JSON.parse(send.mock.calls[0]![0]).content).toBe("第一段第二段");
  });

  it("发送按钮悬停提示按说话态、收尾待发态与空闲态准确切换", async () => {
    render(<RealVoiceRoom />);
    await startListening();
    const sendBtn = screen.getByRole("button", { name: "发送" });
    expect(await hoverTooltip(sendBtn)).toContain("发送");

    act(() => engineHandlers!.onHeard("已有文字", "尾音"));
    expect(await hoverTooltip(sendBtn)).toContain("结束语音并发送");

    fireEvent.click(sendBtn, { detail: 0 });
    expect(await hoverTooltip(sendBtn)).toContain("正在收尾并发送…");
  });
});

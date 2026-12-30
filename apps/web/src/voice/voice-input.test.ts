import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceModelStatus } from "@superhive/protocol";
import type { Mic, MicHandlers } from "./mic";
import { VoiceDisabledError } from "./voice-api";
import type { EngineHandlers } from "./voice-engine";
import { VoiceInput, type VoiceDeps } from "./voice-input";

const READY: VoiceModelStatus = { state: "ready", asr: "a.tzf", vad: "v.onnx" };

function setup(overrides: Partial<VoiceDeps> = {}) {
  let mic!: MicHandlers;
  let engine!: EngineHandlers;
  const closeMic = vi.fn();
  const job = { push: vi.fn(), finish: vi.fn(), cancel: vi.fn() };
  const inserted: string[] = [];
  const deps: VoiceDeps = {
    blocked: () => undefined,
    model: vi.fn(async () => READY),
    openMic: vi.fn(async (handlers: MicHandlers) => {
      mic = handlers;
      return { close: closeMic };
    }),
    startEngine: vi.fn((_files: { asr: string; vad: string }, handlers: EngineHandlers) => {
      engine = handlers;
      return job;
    }),
    insert: (text) => {
      inserted.push(text);
      return true;
    },
    ...overrides,
  };
  const voice = new VoiceInput(deps);
  return {
    voice,
    deps,
    job,
    closeMic,
    inserted,
    get engine() {
      return engine;
    },
    /** 录进来这么多秒 */
    speak: (seconds: number, peak = 0.2) => {
      for (let i = 0; i < seconds * 25; i += 1) mic.onSamples(new Float32Array(640), peak);
    },
    interrupt: () => mic.onEnded(),
    listen: async () => {
      voice.toggle();
      await vi.waitFor(() => expect(voice.getState().phase).toBe("listening"));
    },
  };
}

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

describe("语音输入", () => {
  it("说话时没定下来的只显示，定下来的才进草稿；说完关麦克风、等最后一句", async () => {
    const run = setup();
    await run.listen();
    run.speak(1);
    expect(run.job.push).toHaveBeenCalledTimes(25);
    run.engine.onHeard("", "帮我看");
    expect(run.voice.getState()).toMatchObject({ phase: "listening", partial: "帮我看" });
    expect(run.inserted).toEqual([]);
    run.engine.onHeard("帮我看一下。", "");
    expect(run.inserted).toEqual(["帮我看一下。"]);

    run.voice.finish();
    expect(run.closeMic).toHaveBeenCalledOnce();
    expect(run.job.finish).toHaveBeenCalledOnce();
    expect(run.voice.getState().phase).toBe("finishing");
    expect(run.voice.active).toBe(true);
    run.engine.onHeard("谢谢", "");
    run.engine.onFinished();
    expect(run.inserted).toEqual(["帮我看一下。", "谢谢"]);
    expect(run.voice.getState()).toEqual({ phase: "idle" });
  });

  it("取消以后（切了房间）麦克风关掉，之后回来的结果不进草稿", async () => {
    const run = setup();
    await run.listen();
    run.voice.cancel();
    expect(run.closeMic).toHaveBeenCalledOnce();
    expect(run.job.cancel).toHaveBeenCalledOnce();
    run.engine.onHeard("说到别的房间去了", "");
    run.engine.onFinished();
    run.engine.onFailed("x");
    expect(run.inserted).toEqual([]);
    expect(run.voice.getState()).toEqual({ phase: "idle" });
  });

  it("麦克风还没打开就取消：打开后马上关掉", async () => {
    let open!: (mic: Mic) => void;
    const close = vi.fn();
    const run = setup({ openMic: vi.fn(() => new Promise<Mic>((done) => (open = done))) });
    run.voice.toggle();
    await vi.waitFor(() => expect(run.deps.openMic).toHaveBeenCalled());
    run.voice.toggle();
    open({ close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(run.voice.getState()).toEqual({ phase: "idle" });
  });

  it("输入法正在组字时先等着，按先后顺序放进去", async () => {
    let composing = true;
    const inserted: string[] = [];
    const run = setup({
      insert: (text) => {
        if (composing) return false;
        inserted.push(text);
        return true;
      },
    });
    await run.listen();
    run.engine.onHeard("一", "");
    run.engine.onHeard("二", "");
    run.engine.onFinished();
    await vi.advanceTimersByTimeAsync(400);
    expect(inserted).toEqual([]);
    composing = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(inserted).toEqual(["一", "二"]);
  });

  it("第一次用：先下模型、显示进度；下好不自动开录", async () => {
    const steps: VoiceModelStatus[] = [
      { state: "missing", total: 100 },
      { state: "downloading", received: 0, total: 100 },
      { state: "downloading", received: 60, total: 100 },
      READY,
    ];
    const model = vi.fn<(start: boolean) => Promise<VoiceModelStatus>>(async () => steps.shift()!);
    const run = setup({ model });
    run.voice.toggle();
    await vi.waitFor(() =>
      expect(run.voice.getState()).toEqual({ phase: "downloading", received: 60, total: 100 }),
    );
    // 还在下载时输入框照常用，回车照常发送
    expect(run.voice.active).toBe(false);
    await vi.waitFor(() =>
      expect(run.voice.getState()).toEqual({ phase: "notice", notice: "ready" }),
    );
    expect(model.mock.calls.map(([start]) => start)).toEqual([false, true, false, false]);
    expect(run.deps.openMic).not.toHaveBeenCalled();
  });

  it("下载时关掉提示：不再问进度，也不会突然冒出来", async () => {
    const model = vi.fn(async (): Promise<VoiceModelStatus> => ({
      state: "downloading",
      received: 1,
      total: 100,
    }));
    const run = setup({ model });
    run.voice.toggle();
    await vi.waitFor(() => expect(run.voice.getState().phase).toBe("downloading"));
    run.voice.cancel();
    const calls = model.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(model).toHaveBeenCalledTimes(calls);
    expect(run.voice.getState()).toEqual({ phase: "idle" });
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "no-mic"],
    ["NotReadableError", "mic-busy"],
    ["TypeError", "failed"],
  ])("麦克风打不开（%s）说明原因，识别也停掉", async (name, notice) => {
    const run = setup({ openMic: () => Promise.reject(new DOMException("", name)) });
    run.voice.toggle();
    await vi.waitFor(() => expect(run.voice.getState()).toEqual({ phase: "notice", notice }));
    expect(run.job.cancel).toHaveBeenCalledOnce();
    expect(run.voice.active).toBe(false);
  });

  it("用不了麦克风、Hive 没有语音输入、模型下不成时说明原因", async () => {
    const insecure = setup({ blocked: () => "insecure" });
    insecure.voice.toggle();
    expect(insecure.voice.getState()).toEqual({ phase: "notice", notice: "insecure" });
    expect(insecure.deps.model).not.toHaveBeenCalled();

    const old = setup({ model: () => Promise.reject(new VoiceDisabledError()) });
    old.voice.toggle();
    await vi.waitFor(() => expect(old.voice.getState()).toMatchObject({ notice: "disabled" }));

    const offline = setup({
      model: async () => ({ state: "failed", reason: "network", total: 100 }),
    });
    offline.voice.toggle();
    await vi.waitFor(() =>
      expect(offline.voice.getState()).toMatchObject({ notice: "download-network" }),
    );
  });

  it("识别出错：关麦克风、说明原因，已经进草稿的不动", async () => {
    const run = setup();
    await run.listen();
    run.engine.onHeard("前半句", "后半");
    run.engine.onFailed("内存不够");
    expect(run.closeMic).toHaveBeenCalledOnce();
    expect(run.inserted).toEqual(["前半句"]);
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "failed" });
  });

  it("开着却没声音：提醒检查麦克风；有声音了提醒就收起", async () => {
    const run = setup();
    await run.listen();
    run.speak(3.9, 0);
    expect(run.voice.getState()).toMatchObject({ silent: false });
    run.speak(0.2, 0);
    expect(run.voice.getState()).toMatchObject({ silent: true });
    run.speak(0.1);
    expect(run.voice.getState()).toMatchObject({ silent: false });
  });

  it("一分钟没人说话自己关掉；安静时来的空结果不算说话", async () => {
    const run = setup();
    await run.listen();
    run.speak(40);
    run.engine.onHeard("", "嗯");
    run.speak(59);
    run.engine.onHeard("", "");
    expect(run.voice.getState().phase).toBe("listening");
    run.speak(1.1);
    expect(run.voice.getState().phase).toBe("finishing");
    run.engine.onFinished();
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "quiet" });
  });

  it("说满 5 分钟停下，话都留着；录音中途断了也一样", async () => {
    const run = setup();
    await run.listen();
    for (let minute = 0; minute < 10; minute += 1) {
      run.speak(30);
      run.engine.onHeard("一句", "");
    }
    expect(run.closeMic).toHaveBeenCalledOnce();
    run.engine.onFinished();
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "limit" });
    expect(run.inserted.length).toBeGreaterThan(8);

    const cut = setup();
    await cut.listen();
    cut.interrupt();
    expect(cut.job.finish).toHaveBeenCalledOnce();
    cut.engine.onFinished();
    expect(cut.voice.getState()).toEqual({ phase: "notice", notice: "interrupted" });
  });

  it("音量只发给音量条，不触发重画", async () => {
    const run = setup();
    await run.listen();
    const redraw = vi.fn();
    const level = vi.fn();
    run.voice.subscribe(redraw);
    const off = run.voice.onLevel(level);
    run.speak(1, 0.3);
    expect(level).toHaveBeenCalledTimes(25);
    expect(redraw).not.toHaveBeenCalled();
    off();
    run.speak(1);
    expect(level).toHaveBeenCalledTimes(25);
  });
});

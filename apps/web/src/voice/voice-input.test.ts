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
    openMic: vi.fn((handlers: MicHandlers) => {
      mic = handlers;
      return { opened: Promise.resolve(), close: closeMic };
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
    /** 录进来这么多秒，时间也跟着走 */
    speak: (seconds: number, peak = 0.2) => {
      for (let i = 0; i < seconds * 25; i += 1) {
        vi.advanceTimersByTime(40);
        mic.onSamples(new Float32Array(640), peak);
      }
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
  it("记着点麦克风要做的事换过几次、往草稿里放过几句", async () => {
    let composing = false;
    const run = setup({ insert: () => !composing });
    const seen = () => [run.voice.turn, run.voice.placed];
    expect(seen()).toEqual([0, 0]);
    // 打开、听、写完最后一句，点麦克风都是停；写完了才又能开
    await run.listen();
    run.engine.onHeard("第一句。", "");
    expect(seen()).toEqual([1, 1]);
    // 输入法组字时放不进去，放进去了才算
    composing = true;
    run.engine.onHeard("第二句。", "");
    run.voice.finish();
    run.engine.onFinished();
    expect(seen()).toEqual([1, 1]);
    composing = false;
    run.voice.flush();
    expect(seen()).toEqual([2, 2]);
    // 开了马上取消，一样要认得出换过
    run.voice.toggle();
    run.voice.toggle();
    expect(seen()).toEqual([4, 2]);
  });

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

  it("麦克风还没开好就取消、点完成：当场关掉，不等它开好", async () => {
    for (const stop of ["toggle", "finish", "cancel", "escape"] as const) {
      let opened!: () => void;
      const close = vi.fn();
      const mic: Mic = { opened: new Promise((done) => (opened = done)), close };
      const run = setup({ openMic: vi.fn(() => mic) });
      run.voice.toggle();
      await vi.waitFor(() => expect(run.deps.openMic).toHaveBeenCalled());
      run.voice[stop]();
      expect(close).toHaveBeenCalledOnce();
      expect(run.voice.getState()).toEqual({ phase: "idle" });
      opened();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(run.voice.getState()).toEqual({ phase: "idle" });
    }
  });

  it("还没开好麦克风就断了、识别线程起不来：说明原因，不会停在「正在打开」", async () => {
    const run = setup({
      openMic: (handlers) => {
        queueMicrotask(handlers.onEnded);
        return { opened: new Promise(() => undefined), close: run.closeMic };
      },
    });
    run.voice.toggle();
    await vi.waitFor(() => expect(run.voice.getState()).toMatchObject({ notice: "mic-busy" }));
    expect(run.closeMic).toHaveBeenCalled();

    const broken = setup({
      startEngine: () => {
        throw new DOMException("", "SecurityError");
      },
    });
    broken.voice.toggle();
    await vi.waitFor(() => expect(broken.voice.getState()).toMatchObject({ notice: "failed" }));
    expect(broken.deps.openMic).not.toHaveBeenCalled();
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
    run.voice.finish();
    run.engine.onFinished();
    await vi.advanceTimersByTimeAsync(400);
    expect(inserted).toEqual([]);
    // 话还没进草稿：这时发送会把一段话拆成两条，所以仍算在收尾
    expect(run.voice.active).toBe(true);
    expect(run.voice.getState().phase).toBe("finishing");
    composing = false;
    run.voice.flush();
    expect(inserted).toEqual(["一", "二"]);
    expect(run.voice.getState()).toEqual({ phase: "idle" });
  });

  it("等输入法时识别出错、说满时长：话进了草稿再说明原因；换了房间就不要了", async () => {
    let composing = true;
    const inserted: string[] = [];
    const insert = (text: string) => {
      if (!composing) inserted.push(text);
      return !composing;
    };
    const run = setup({ insert });
    await run.listen();
    run.engine.onHeard("前半句", "");
    run.engine.onFailed("x");
    expect(run.voice.getState().phase).toBe("finishing");
    composing = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(inserted).toEqual(["前半句"]);
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "failed" });

    composing = true;
    const left = setup({ insert });
    await left.listen();
    left.engine.onHeard("别的房间的", "");
    left.voice.finish();
    left.engine.onFinished();
    left.voice.cancel();
    composing = false;
    left.voice.flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(inserted).toEqual(["前半句"]);
    expect(left.voice.getState()).toEqual({ phase: "idle" });
  });

  it("收尾卡住：几秒后可以不等，线程也换掉；连按两下 Esc 不会丢最后一句", async () => {
    const run = setup();
    await run.listen();
    run.engine.onHeard("", "最后一句");
    run.voice.escape();
    run.voice.escape();
    expect(run.voice.getState()).toEqual({
      phase: "finishing",
      partial: "最后一句",
      slow: false,
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(run.voice.getState()).toMatchObject({ phase: "finishing", slow: true });
    run.voice.escape();
    expect(run.job.cancel).toHaveBeenCalledWith(true);
    expect(run.voice.getState()).toEqual({ phase: "idle" });
    run.engine.onHeard("晚到的", "");
    expect(run.inserted).toEqual([]);
  });

  it("麦克风开着却一段声音都不送来：先提醒，十秒后自己关掉", async () => {
    const run = setup();
    await run.listen();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.voice.getState()).toMatchObject({ phase: "listening", silent: true });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(run.closeMic).toHaveBeenCalledOnce();
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "mic-busy" });

    const cut = setup();
    await cut.listen();
    cut.speak(2);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(cut.job.finish).toHaveBeenCalledOnce();
    cut.engine.onFinished();
    expect(cut.voice.getState()).toEqual({ phase: "notice", notice: "interrupted" });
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
    const run = setup({
      openMic: () => ({
        opened: Promise.reject(new DOMException("", name)),
        close: () => undefined,
      }),
    });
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
    run.speak(3.5, 0);
    expect(run.voice.getState()).toMatchObject({ silent: false });
    run.speak(0.7, 0);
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

  it("精确区分是否有未落稿尾音/待插入队列，且仅正常收尾落稿后递增 completed", async () => {
    let composing = false;
    const inserted: string[] = [];
    const run = setup({
      insert: (text) => {
        if (composing) return false;
        inserted.push(text);
        return true;
      },
    });
    expect(run.voice.completed).toBe(0);
    expect(run.voice.hasTrailing).toBe(false);
    expect(run.voice.getHasPendingText()).toBe(false);
    expect(run.voice.getSlow()).toBe(false);

    await run.listen();
    expect(run.voice.hasTrailing).toBe(false);
    expect(run.voice.getHasPendingText()).toBe(false);

    // 仅有 partial 时标为存在尾音
    run.engine.onHeard("", "正在说");
    expect(run.voice.hasTrailing).toBe(true);
    expect(run.voice.getHasPendingText()).toBe(true);

    // 定稿落入草稿且 partial 清空后，无尾音可直接 cancel 发送
    run.engine.onHeard("正在说话。", "");
    expect(inserted).toEqual(["正在说话。"]);
    expect(run.voice.hasTrailing).toBe(false);
    expect(run.voice.getHasPendingText()).toBe(false);

    // 输入法组字期间 #pending 非空：hasPending/hasTrailing/getHasPendingText 均为 true
    composing = true;
    const redraw = vi.fn();
    const unsub = run.voice.subscribe(redraw);
    run.engine.onHeard("待落稿", "");
    expect(run.voice.hasPending).toBe(true);
    expect(run.voice.hasTrailing).toBe(true);
    expect(run.voice.getHasPendingText()).toBe(true);

    // 组字结束 flush 后通知订阅者翻转布尔值
    redraw.mockClear();
    composing = false;
    run.voice.flush();
    expect(run.voice.hasPending).toBe(false);
    expect(run.voice.hasTrailing).toBe(false);
    expect(run.voice.getHasPendingText()).toBe(false);
    expect(redraw).toHaveBeenCalled();
    unsub();

    // 正常 finish + onFinished（含输入法阻塞）只在全部落稿后递增 completed
    composing = true;
    run.voice.finish();
    expect(run.voice.hasTrailing).toBe(true);
    run.engine.onHeard("尾音", "");
    run.engine.onFinished();
    expect(run.voice.completed).toBe(0);
    composing = false;
    run.voice.flush();
    expect(run.voice.completed).toBe(1);
    expect(run.voice.getState()).toEqual({ phase: "idle" });

    // cancel、abandon、failed 都不递增 completed，且 cancel 清空 #pending、阻断迟到回调
    await run.listen();
    composing = true;
    run.engine.onHeard("未插入", "尾音");
    run.voice.cancel();
    expect(run.voice.completed).toBe(1);
    expect(run.voice.hasPending).toBe(false);
    composing = false;
    run.voice.flush();
    run.engine.onHeard("迟到", "");
    run.engine.onFinished();
    expect(inserted).toEqual(["正在说话。", "待落稿", "尾音"]);
    expect(run.voice.completed).toBe(1);

    await run.listen();
    run.voice.finish();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(run.voice.getSlow()).toBe(true);
    run.voice.abandon();
    expect(run.voice.getSlow()).toBe(false);
    expect(run.voice.completed).toBe(1);

    await run.listen();
    run.voice.finish();
    run.engine.onFailed("boom");
    expect(run.voice.completed).toBe(1);
    expect(run.voice.getState()).toEqual({ phase: "notice", notice: "failed" });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceEngine, type EngineHandlers } from "./voice-engine";
import type { WorkerReply, WorkerRequest } from "./voice-worker";

class FakeWorker {
  sent: WorkerRequest[] = [];
  onmessage?: (event: { data: WorkerReply }) => void;
  onerror?: (event: { message: string; preventDefault: () => void }) => void;
  terminate = vi.fn();
  postMessage = (request: WorkerRequest) => void this.sent.push(request);
  reply = (data: WorkerReply) => this.onmessage?.({ data });
}

const START = { asr: "/a", vad: "/v", token: "t", lang: "zh-Hans", hotwords: "" };
const handlers = (): EngineHandlers => ({
  onHeard: vi.fn(),
  onFinished: vi.fn(),
  onFailed: vi.fn(),
});

let workers: FakeWorker[];
let engine: VoiceEngine;
beforeEach(() => {
  vi.useFakeTimers();
  workers = [];
  engine = new VoiceEngine(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
});
afterEach(() => vi.useRealTimers());

describe("识别线程", () => {
  it("模型只装一次；闲置几分钟后关掉，再用时重新启动", () => {
    engine.start(START, handlers()).finish();
    workers[0]!.reply({ type: "finished", id: 1 });
    vi.advanceTimersByTime(4 * 60_000);
    const second = handlers();
    engine.start(START, second).finish();
    expect(workers[0]!.sent.map((item) => item.type)).toEqual([
      "load",
      "start",
      "finish",
      "start",
      "finish",
    ]);
    // 正在用的时候不会被上次的计时关掉
    vi.advanceTimersByTime(10 * 60_000);
    expect(workers[0]!.terminate).not.toHaveBeenCalled();
    workers[0]!.reply({ type: "finished", id: 2 });
    expect(second.onFinished).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5 * 60_000);
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    engine.start(START, handlers());
    expect(workers).toHaveLength(2);
  });

  it("上一次的结果不会串到这一次", () => {
    const first = handlers();
    const second = handlers();
    const old = engine.start(START, first);
    old.cancel();
    engine.start(START, second);
    old.push(new Float32Array(1));
    old.finish();
    workers[0]!.reply({ type: "heard", id: 1, text: "旧的", partial: "" });
    workers[0]!.reply({ type: "heard", id: 2, text: "新的", partial: "" });
    expect(first.onHeard).not.toHaveBeenCalled();
    expect(second.onHeard).toHaveBeenCalledExactlyOnceWith("新的", "");
    expect(workers[0]!.sent.map((item) => item.type)).toEqual(["load", "start", "cancel", "start"]);
  });

  it("线程起不来时报错，下次照样能重新启动；不等了就连线程一起关掉", () => {
    let broken = true;
    const flaky = new VoiceEngine(() => {
      if (broken) throw new Error("blocked");
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    expect(() => flaky.start(START, handlers())).toThrow("blocked");
    broken = false;
    const stuck = handlers();
    flaky.start(START, stuck).cancel(true);
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    workers[0]!.reply({ type: "heard", id: 2, text: "晚到的", partial: "" });
    expect(stuck.onHeard).not.toHaveBeenCalled();
    flaky.start(START, handlers());
    expect(workers).toHaveLength(2);
  });

  it("出错后这个线程不再用，下次换新的", () => {
    const failing = handlers();
    engine.start(START, failing);
    workers[0]!.reply({ type: "failed", message: "HTTP 404" });
    expect(failing.onFailed).toHaveBeenCalledExactlyOnceWith("HTTP 404");
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    const crashed = handlers();
    engine.start(START, crashed);
    expect(workers).toHaveLength(2);
    workers[1]!.onerror?.({ message: "加载不了", preventDefault: vi.fn() });
    expect(crashed.onFailed).toHaveBeenCalledOnce();
  });
});

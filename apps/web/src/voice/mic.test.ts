import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openMic, SAMPLE_RATE } from "./mic";

vi.mock("./mic-worklet.js?url&no-inline", () => ({ default: "/mic-worklet.js" }));

/** 一条麦克风音轨的替身 */
class Track {
  onended: (() => void) | null = null;
  readyState = "live";
  stop() {
    this.readyState = "ended";
  }
}
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

let tracks: Track[];
let nodes: { port: { onmessage?: (event: { data: Float32Array }) => void } }[];
let getUserMedia: ReturnType<typeof vi.fn>;
let addModule: () => Promise<void>;
let brokenContext: boolean;

const stream = () => {
  const track = new Track();
  tracks.push(track);
  return { getTracks: () => [track] };
};
/** 第几路麦克风送来这么多秒声音 */
const sound = (index: number, seconds: number, level: number) => {
  for (let i = 0; i < seconds * 25; i += 1)
    nodes[index]!.port.onmessage!({ data: new Float32Array(SAMPLE_RATE / 25).fill(level) });
};
/** 系统把第几路麦克风停了 */
const cut = (index: number) => {
  tracks[index]!.readyState = "ended";
  tracks[index]!.onended?.();
};
const live = () => tracks.map((track) => track.readyState === "live");

beforeEach(() => {
  tracks = [];
  nodes = [];
  brokenContext = false;
  addModule = () => Promise.resolve();
  getUserMedia = vi.fn(async () => stream());
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      onstatechange = null;
      audioWorklet = { addModule: () => addModule() };
      constructor() {
        if (brokenContext) throw new Error("no audio device");
      }
      createMediaStreamSource = () => ({ connect: () => undefined });
      close = async () => undefined;
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = {};
      constructor() {
        nodes.push(this);
      }
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const handlers = () => ({ onSamples: vi.fn(), onEnded: vi.fn() });

describe("打开和关掉麦克风", () => {
  it("人还没点允许就不要了：之后给的音轨一到手就停", async () => {
    const allow = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValueOnce(allow.promise);
    const mic = openMic(handlers());
    mic.close();
    allow.resolve(stream());
    await mic.opened;
    expect(live()).toEqual([false]);
    expect(nodes).toHaveLength(0);
  });

  it("录音线程还在加载就不要了：音轨马上停，不等加载完", async () => {
    const loading = deferred();
    addModule = () => loading.promise;
    const mic = openMic(handlers());
    await vi.waitFor(() => expect(live()).toEqual([true]));
    mic.close();
    expect(live()).toEqual([false]);
    loading.resolve();
    await mic.opened;
    expect(nodes).toHaveLength(0);
  });

  it("录音线程建不起来、一直加载不完：报错，音轨不留着", async () => {
    brokenContext = true;
    await expect(openMic(handlers()).opened).rejects.toThrow("no audio device");
    expect(live()).toEqual([false]);

    brokenContext = false;
    vi.useFakeTimers();
    addModule = () => new Promise(() => undefined);
    const stuck = openMic(handlers()).opened.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stuck).toBe("audio did not start");
    expect(live()).toEqual([false, false]);
  });

  it("开头两秒全是静音：换浏览器默认的处理重开，换好再关原来的", async () => {
    const events = handlers();
    const mic = openMic(events);
    await mic.opened;
    sound(0, 2, 0);
    await vi.waitFor(() => expect(live()).toEqual([false, true]));
    expect(getUserMedia.mock.calls.map(([options]) => options.audio.noiseSuppression)).toEqual([
      false,
      true,
    ]);
    const before = events.onSamples.mock.calls.length;
    sound(0, 1, 0.2);
    expect(events.onSamples).toHaveBeenCalledTimes(before);
    sound(1, 1, 0.2);
    expect(events.onSamples).toHaveBeenCalledTimes(before + 25);
    mic.close();
    expect(live()).toEqual([false, false]);
  });

  it("正在换的时候不要了：两路都马上停，晚给的那路也停", async () => {
    const mic = openMic(handlers());
    await mic.opened;
    const second = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValueOnce(second.promise);
    sound(0, 2, 0);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    mic.close();
    expect(live()).toEqual([false]);
    second.resolve(stream());
    await vi.waitFor(() => expect(live()).toEqual([false, false]));
  });

  it("正好在该重开的那一段声音里关掉（说满时长、太久没人说话）：不再开第二路", async () => {
    let heard = 0;
    const mic = openMic({
      onEnded: vi.fn(),
      onSamples: () => {
        heard += 1;
        if (heard === 50) mic.close();
      },
    });
    await mic.opened;
    sound(0, 2, 0);
    await Promise.resolve();
    expect(heard).toBe(50);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(live()).toEqual([false]);
  });

  it("还没开好音轨就断了：算没打开，不当成在录", async () => {
    const loading = deferred();
    addModule = () => loading.promise;
    const events = handlers();
    const opened = openMic(events).opened.catch((error: Error) => error.name);
    await vi.waitFor(() => expect(live()).toEqual([true]));
    cut(0);
    expect(await opened).toBe("NotReadableError");

    // 拿到手时就已经断了的，不会再有通知
    getUserMedia.mockImplementationOnce(async () => {
      const dead = stream();
      cut(1);
      return dead;
    });
    loading.resolve();
    await expect(openMic(events).opened).rejects.toThrow("microphone ended");
    expect(events.onEnded).not.toHaveBeenCalled();
  });

  it("换的那路没开好就断了：原来的还在就接着用，两路都断马上算中断", async () => {
    for (const both of [false, true]) {
      tracks = [];
      nodes = [];
      addModule = () => Promise.resolve();
      const events = handlers();
      const mic = openMic(events);
      await mic.opened;
      const loading = deferred();
      addModule = () => loading.promise;
      sound(0, 2, 0);
      await vi.waitFor(() => expect(live()).toEqual([true, true]));
      if (both) cut(0);
      cut(1);
      await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledTimes(both ? 1 : 0));
      loading.resolve();
      await new Promise((done) => setTimeout(done));
      expect(live()).toEqual([!both, false]);
      const before = events.onSamples.mock.calls.length;
      if (!both) sound(0, 1, 0.2);
      expect(events.onSamples).toHaveBeenCalledTimes(before + (both ? 0 : 25));
      mic.close();
      expect(live()).toEqual([false, false]);
    }
  });

  it("换不成就接着用原来的；换的时候原来那路被系统停了，才算中断", async () => {
    const events = handlers();
    await openMic(events).opened;
    getUserMedia.mockRejectedValueOnce(new DOMException("", "NotReadableError"));
    sound(0, 2, 0);
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(live()).toEqual([true]);
    sound(0, 3, 0);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(events.onEnded).not.toHaveBeenCalled();

    // iOS 上开第二路时第一路会先断：换成了就不算中断
    const phone = handlers();
    await openMic(phone).opened;
    const second = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValueOnce(second.promise);
    sound(1, 2, 0);
    tracks[1]!.onended!();
    second.resolve(stream());
    await vi.waitFor(() => expect(nodes).toHaveLength(3));
    await vi.waitFor(() => expect(tracks[1]!.readyState).toBe("ended"));
    expect(phone.onEnded).not.toHaveBeenCalled();
    tracks[2]!.onended!();
    expect(phone.onEnded).toHaveBeenCalledOnce();
  });
});

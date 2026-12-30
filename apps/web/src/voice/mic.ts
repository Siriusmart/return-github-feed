import workletUrl from "./mic-worklet.js?url&no-inline";

/** 送给识别的采样率 */
export const SAMPLE_RATE = 16_000;
/** 比这还小就当没声音：真的麦克风再安静也有底噪 */
export const SILENCE = 0.001;
/** 开头这么久全是静音，换一种方式重开 */
const DEAD_SAMPLES = 2 * SAMPLE_RATE;

export type Mic = { close: () => void };
export type MicHandlers = {
  /** 每 40 毫秒一段；peak 是这一段的最大音量（0–1） */
  onSamples: (samples: Float32Array, peak: number) => void;
  /** 录音中途断了：拔了麦克风、系统收回了权限、来电 */
  onEnded: () => void;
};

/**
 * 打开麦克风。先不要浏览器的降噪、回声消除和自动增益（识别模型是用原声训练的）；
 * 有的设备这样取到的全是静音，开头两秒没声音就换成浏览器默认的处理重开一次。
 */
export async function openMic(handlers: MicHandlers): Promise<Mic> {
  let closed = false;
  let current: Mic | undefined;
  let heard = false;
  let received = 0;

  const open = (processed: boolean) =>
    capture(processed, {
      onSamples: (samples, peak) => {
        if (closed) return;
        heard ||= peak >= SILENCE;
        received += samples.length;
        handlers.onSamples(samples, peak);
        if (heard || processed || received < DEAD_SAMPLES || !current) return;
        const silent = current;
        current = undefined;
        open(true).then(
          (next) => {
            silent.close();
            if (closed) next.close();
            else current = next;
          },
          // 换不成就接着用原来的
          () => {
            if (closed) silent.close();
            else current = silent;
            heard = true;
          },
        );
      },
      onEnded: () => {
        if (!closed) handlers.onEnded();
      },
    });

  current = await open(false);
  return {
    close: () => {
      closed = true;
      current?.close();
      current = undefined;
    },
  };
}

async function capture(processed: boolean, handlers: MicHandlers): Promise<Mic> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: processed,
      noiseSuppression: processed,
      autoGainControl: processed,
    },
  });
  const tracks = stream.getTracks();
  const context = new AudioContext();
  const close = () => {
    for (const track of tracks) {
      track.onended = null;
      track.stop();
    }
    context.onstatechange = null;
    void context.close().catch(() => undefined);
  };
  try {
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "superhive-mic", {
      numberOfOutputs: 0,
      // 多声道的麦克风先混成一路
      channelCount: 1,
      channelCountMode: "explicit",
    });
    node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      let peak = 0;
      for (const sample of data) peak = Math.max(peak, Math.abs(sample));
      handlers.onSamples(data, peak);
    };
    context.createMediaStreamSource(stream).connect(node);
    // 页面还没被点过时 resume 会一直等着，等不到就当打不开
    if (context.state === "suspended")
      await Promise.race([context.resume(), new Promise((done) => setTimeout(done, 3_000))]);
    if (context.state !== "running") throw new Error("audio did not start");
    for (const track of tracks) track.onended = handlers.onEnded;
    // Safari 来电、切走时把录音打断成 interrupted，不会自己恢复
    context.onstatechange = () => {
      if (context.state !== "running") handlers.onEnded();
    };
    return { close };
  } catch (error) {
    close();
    throw error;
  }
}

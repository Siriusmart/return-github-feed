import workletUrl from "./mic-worklet.js?url&no-inline";

/** 送给识别的采样率 */
export const SAMPLE_RATE = 16_000;
/** 比这还小就当没声音：真的麦克风再安静也有底噪 */
export const SILENCE = 0.001;
/** 开头这么久全是静音，换一种方式重开 */
const DEAD_SAMPLES = 2 * SAMPLE_RATE;
/** 麦克风给了、录音线程却一直起不来：等这么久就当打不开 */
const OPEN_MS = 10_000;

export type Mic = {
  /** 开始有声音进来；打不开时说明原因，这时已经自己关好了 */
  opened: Promise<void>;
  /** 什么时候都能关，还没开完也行：拿到的音轨马上停，之后才拿到的一到手就停 */
  close: () => void;
};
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
export function openMic(handlers: MicHandlers): Mic {
  let heard = false;
  let received = 0;
  /** 换的那一路还没开好 */
  let next: Mic | undefined;
  /** 换的时候原来那路断了：iOS 上同时只能开一路，这不算录音中断 */
  let ended = false;
  let closed = false;

  const listen = (processed: boolean): Mic => {
    const mic: Mic = capture(processed, {
      onSamples: (samples, peak) => {
        if (mic !== current) return;
        heard ||= peak >= SILENCE;
        received += samples.length;
        handlers.onSamples(samples, peak);
        // 上面这一下可能正好说满时长、太久没人说话，已经关掉了：不能再开一路
        if (!closed && !heard && !processed && !next && received >= DEAD_SAMPLES) reopen();
      },
      onEnded: () => {
        if (mic !== current) return;
        if (next) ended = true;
        else handlers.onEnded();
      },
    });
    return mic;
  };

  const reopen = () => {
    const opening = (next = listen(true));
    opening.opened.then(
      () => {
        if (next !== opening) return;
        current.close();
        current = opening;
        next = undefined;
      },
      () => {
        if (next !== opening) return;
        // 换不成就接着用原来的
        next = undefined;
        heard = true;
        if (ended) handlers.onEnded();
      },
    );
  };

  let current = listen(false);
  return {
    opened: current.opened,
    close: () => {
      closed = true;
      const opening = next;
      next = undefined;
      current.close();
      opening?.close();
    },
  };
}

function capture(processed: boolean, handlers: MicHandlers): Mic {
  let closed = false;
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;

  const close = () => {
    closed = true;
    for (const track of stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    if (!context) return;
    context.onstatechange = null;
    void context.close().catch(() => undefined);
    context = undefined;
  };

  const connect = async (source: MediaStream) => {
    const audio = (context = new AudioContext());
    await audio.audioWorklet.addModule(workletUrl);
    if (closed) return;
    const node = new AudioWorkletNode(audio, "superhive-mic", {
      numberOfOutputs: 0,
      // 多声道的麦克风先混成一路
      channelCount: 1,
      channelCountMode: "explicit",
    });
    node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (closed) return;
      let peak = 0;
      for (const sample of data) peak = Math.max(peak, Math.abs(sample));
      handlers.onSamples(data, peak);
    };
    audio.createMediaStreamSource(source).connect(node);
    // 页面还没被点过时 resume 会一直等着，等不到就当打不开
    if (audio.state === "suspended") await audio.resume();
    if (closed) return;
    if (audio.state !== "running") throw new Error("audio did not start");
    // Safari 来电、切走时把录音打断成 interrupted，不会自己恢复
    audio.onstatechange = () => {
      if (audio.state !== "running") handlers.onEnded();
    };
  };

  const open = async () => {
    // 等人在授权框里选，不限时；这时手里还没有音轨
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: processed,
        noiseSuppression: processed,
        autoGainControl: processed,
      },
    });
    if (closed) return close();
    const tracks = stream.getTracks();
    const lost = () => new DOMException("microphone ended", "NotReadableError");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const broken = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("audio did not start")), OPEN_MS);
      for (const track of tracks) track.onended = () => reject(lost());
    });
    await Promise.race([connect(stream), broken]).finally(() => clearTimeout(timer));
    if (closed) return;
    // 还没开好就断了的算没打开；开好以后再断才是录音中断
    if (tracks.some((track) => track.readyState === "ended")) throw lost();
    for (const track of tracks) track.onended = handlers.onEnded;
  };

  const opened = open().catch((error: unknown) => {
    close();
    throw error;
  });
  return { opened, close };
}

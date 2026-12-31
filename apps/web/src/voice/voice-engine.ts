import type { WorkerReply, WorkerRequest } from "./voice-worker";

/** 用完放着这么久没再用，就关掉后台线程，把一百多 MB 内存还回去 */
const IDLE_MS = 5 * 60_000;

export type EngineHandlers = {
  /** text 是新定下来的话，partial 是还没定的 */
  onHeard: (text: string, partial: string) => void;
  onFinished: () => void;
  onFailed: (message: string) => void;
};
export type EngineJob = {
  push: (samples: Float32Array) => void;
  /** 说完了：把剩下的识别完，再回 onFinished */
  finish: () => void;
  /** 不要了：之后什么都不回。reset 时连线程一起关掉：它可能卡住了，下次用新的 */
  cancel: (reset?: boolean) => void;
};
export type EngineStart = {
  asr: string;
  vad: string;
  token: string;
  lang: string;
  hotwords: string;
};

/**
 * 管识别用的后台线程：第一次用时启动、装模型，之后留着接着用，闲置几分钟关掉。
 * 模型还没装好时录到的声音先在线程里排着，开头几个字不会丢。
 */
export class VoiceEngine {
  #worker: Worker | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #id = 0;
  #handlers: EngineHandlers | undefined;

  constructor(
    private readonly create = () =>
      new Worker(new URL("./voice-worker.ts", import.meta.url), { type: "module" }),
  ) {}

  start(options: EngineStart, handlers: EngineHandlers): EngineJob {
    clearTimeout(this.#idle);
    const id = ++this.#id;
    if (!this.#worker) {
      const worker = this.create();
      this.#worker = worker;
      worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => this.#receive(data);
      worker.onerror = (event) => {
        event.preventDefault();
        this.#receive({ type: "failed", message: event.message });
      };
      this.#send({ type: "load", asr: options.asr, vad: options.vad, token: options.token });
    }
    this.#handlers = handlers;
    this.#send({ type: "start", id, lang: options.lang, hotwords: options.hotwords });
    const current = () => this.#id === id && this.#handlers === handlers;
    return {
      push: (samples) => {
        if (current()) this.#send({ type: "audio", id, samples }, [samples.buffer]);
      },
      finish: () => {
        if (current()) this.#send({ type: "finish", id });
      },
      cancel: (reset = false) => {
        if (!current()) return;
        if (reset) return this.#terminate();
        this.#send({ type: "cancel", id });
        this.#release();
      },
    };
  }

  #send(request: WorkerRequest, transfer: Transferable[] = []) {
    this.#worker?.postMessage(request, transfer);
  }

  #receive(reply: WorkerReply) {
    const handlers = this.#handlers;
    if (reply.type === "failed") {
      // 出过错的线程不再用，下次重新启动
      this.#terminate();
      handlers?.onFailed(reply.message);
      return;
    }
    if (reply.id !== this.#id || !handlers) return;
    if (reply.type === "heard") handlers.onHeard(reply.text, reply.partial);
    else {
      this.#release();
      handlers.onFinished();
    }
  }

  #release() {
    this.#handlers = undefined;
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.#terminate(), IDLE_MS);
  }

  #terminate() {
    this.#handlers = undefined;
    clearTimeout(this.#idle);
    this.#worker?.terminate();
    this.#worker = undefined;
  }
}

/** 整个页面共用一个：切房间不用重新装模型 */
export const voiceEngine = new VoiceEngine();

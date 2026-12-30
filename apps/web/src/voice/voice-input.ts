import type { VoiceModelStatus } from "@superhive/protocol";
import { SAMPLE_RATE, SILENCE, type Mic, type MicHandlers } from "./mic";
import { VoiceDisabledError } from "./voice-api";
import type { EngineHandlers, EngineJob } from "./voice-engine";

export type VoiceNotice =
  /** 模型刚下好：不自动开录，等人再点一次 */
  | "ready"
  /** 用不了：不是 https 或本机地址、浏览器太老、这个 Hive 没有 */
  | "insecure"
  | "unsupported"
  | "disabled"
  /** 麦克风打不开 */
  | "denied"
  | "no-mic"
  | "mic-busy"
  /** 模型没下成 */
  | "download-network"
  | "download-corrupt"
  | "download-disk"
  /** 自己停下的：说满时长、一直没人说话、录音中途断了 */
  | "limit"
  | "quiet"
  | "interrupted"
  | "failed";

export type VoiceState =
  | { phase: "idle" }
  | { phase: "downloading"; received: number; total: number }
  | { phase: "starting" }
  /** partial 是还没定下来的话，只显示、不进草稿；silent 是开着却一点声音都没有 */
  | { phase: "listening"; partial: string; silent: boolean }
  | { phase: "finishing"; partial: string }
  | { phase: "notice"; notice: VoiceNotice };

/** 一次最多说这么久 */
const LIMIT = 5 * 60 * SAMPLE_RATE;
/** 这么久没听到一句话就自己关掉麦克风，免得忘了关 */
const QUIET = 60 * SAMPLE_RATE;
/** 开了这么久一点声音都没有，提醒检查麦克风（前两秒 mic.ts 会自己换一种方式重开） */
const SILENT = 4 * SAMPLE_RATE;
const POLL_MS = 500;
/** 输入法正在组字时先等等，这么久再试 */
const RETRY_INSERT_MS = 150;

const IDLE: VoiceState = { phase: "idle" };

export type VoiceDeps = {
  /** 这个浏览器、这个地址能不能用麦克风；能用时返回 undefined */
  blocked: () => VoiceNotice | undefined;
  /** 识别模型的状态；start 时让 Hive 开始下载 */
  model: (start: boolean) => Promise<VoiceModelStatus>;
  openMic: (handlers: MicHandlers) => Promise<Mic>;
  startEngine: (files: { asr: string; vad: string }, handlers: EngineHandlers) => EngineJob;
  /** 把定下来的话放进草稿的光标处；输入法正在组字时先不放，返回 false，过一会儿再来 */
  insert: (text: string) => boolean;
};

/**
 * 一次语音输入的全过程。定下来的话一句句放进草稿，从不自己发送。
 *
 * 状态放在 React 外面、由用到的组件各自订阅：说话时每秒变好几次，不该带着整个房间一起重画。
 */
export class VoiceInput {
  #state: VoiceState = IDLE;
  readonly #listeners = new Set<() => void>();
  readonly #levelListeners = new Set<(level: number) => void>();
  /** 每次开始、取消都加一：旧的那次之后回来的结果一律不认 */
  #run = 0;
  #mic: Mic | undefined;
  #job: EngineJob | undefined;
  #pending: string[] = [];
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** 收尾完了要显示的说明（说满时长、没人说话、中途断了） */
  #after: VoiceNotice | undefined;

  constructor(private readonly deps: VoiceDeps) {}

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  readonly getState = () => this.#state;
  readonly getPhase = () => this.#state.phase;

  /** 音量（0–1），给音量条用；每秒二十多次，不走 React */
  readonly onLevel = (listener: (level: number) => void) => {
    this.#levelListeners.add(listener);
    return () => void this.#levelListeners.delete(listener);
  };

  /** 正在录音或收尾：这时回车只结束说话，不发送 */
  get active(): boolean {
    const { phase } = this.#state;
    return phase === "starting" || phase === "listening" || phase === "finishing";
  }

  /** 麦克风按钮 */
  toggle(): void {
    const { phase } = this.#state;
    if (phase === "listening") this.finish();
    else if (phase === "idle" || phase === "notice") void this.#start();
    else if (phase !== "finishing") this.cancel();
  }

  /** 说完了：关掉麦克风，把剩下的识别完放进草稿 */
  finish(after?: VoiceNotice): void {
    if (this.#state.phase === "starting") return this.cancel();
    if (this.#state.phase !== "listening") return;
    this.#closeMic();
    this.#after = after;
    this.#set({ phase: "finishing", partial: this.#state.partial });
    this.#job?.finish();
  }

  /** 不要了：切了房间、关掉提示。已经放进草稿的留着。模型在下载的，Hive 会接着下完 */
  cancel(): void {
    this.#run += 1;
    this.#stop();
    this.#set(IDLE);
  }

  async #start(): Promise<void> {
    const blocked = this.deps.blocked();
    if (blocked) return this.#fail(blocked);
    const run = ++this.#run;
    const current = () => run === this.#run;
    this.#after = undefined;
    this.#set({ phase: "starting" });
    let model: VoiceModelStatus;
    try {
      model = await this.deps.model(false);
      if (!current()) return;
      if (model.state !== "ready") return await this.#download(current);
    } catch (error) {
      if (current()) this.#fail(error instanceof VoiceDisabledError ? "disabled" : "failed");
      return;
    }

    let samples = 0;
    let heardAt = 0;
    let loud = false;
    const job = this.deps.startEngine(model, {
      onHeard: (text, partial) => {
        if (!current()) return;
        // 安静时也会来空的结果，那不算有人说话
        if (text || partial) heardAt = samples;
        if (text) this.#insert(text);
        const state = this.#state;
        if (state.phase === "listening" || state.phase === "finishing")
          this.#set({ ...state, partial });
      },
      onFinished: () => {
        if (!current()) return;
        this.#job = undefined;
        this.#set(this.#after ? { phase: "notice", notice: this.#after } : IDLE);
      },
      onFailed: () => {
        if (current()) this.#fail("failed");
      },
    });
    this.#job = job;
    try {
      const mic = await this.deps.openMic({
        onSamples: (chunk, peak) => {
          if (!current() || !this.#recording) return;
          samples += chunk.length;
          loud ||= peak >= SILENCE;
          job.push(chunk);
          for (const listener of this.#levelListeners) listener(peak);
          const silent = !loud && samples >= SILENT;
          const state = this.#state;
          if (state.phase === "listening" && state.silent !== silent)
            this.#set({ ...state, silent });
          if (samples >= LIMIT) this.finish("limit");
          else if (samples - heardAt >= QUIET) this.finish("quiet");
        },
        onEnded: () => {
          if (current()) this.finish("interrupted");
        },
      });
      if (!current()) return mic.close();
      this.#mic = mic;
      this.#set({ phase: "listening", partial: "", silent: false });
    } catch (error) {
      if (current()) this.#fail(micNotice(error));
    }
  }

  get #recording(): boolean {
    return this.#state.phase === "starting" || this.#state.phase === "listening";
  }

  async #download(current: () => boolean): Promise<void> {
    let model = await this.deps.model(true);
    while (current()) {
      if (model.state === "ready") return this.#fail("ready");
      if (model.state === "failed") return this.#fail(`download-${model.reason}`);
      this.#set({
        phase: "downloading",
        received: model.state === "downloading" ? model.received : 0,
        total: model.total,
      });
      await new Promise((done) => setTimeout(done, POLL_MS));
      if (current()) model = await this.deps.model(false);
    }
  }

  #insert(text: string): void {
    this.#pending.push(text);
    if (this.#pending.length === 1) this.#flush();
  }

  readonly #flush = () => {
    while (this.#pending.length) {
      if (!this.deps.insert(this.#pending[0]!)) {
        this.#retry = setTimeout(this.#flush, RETRY_INSERT_MS);
        return;
      }
      this.#pending.shift();
    }
  };

  #closeMic(): void {
    this.#mic?.close();
    this.#mic = undefined;
    for (const listener of this.#levelListeners) listener(0);
  }

  #stop(): void {
    this.#closeMic();
    this.#job?.cancel();
    this.#job = undefined;
    clearTimeout(this.#retry);
    this.#pending = [];
  }

  /** 停下来，说明原因 */
  #fail(notice: VoiceNotice): void {
    this.#run += 1;
    this.#closeMic();
    this.#job?.cancel();
    this.#job = undefined;
    this.#set({ phase: "notice", notice });
  }

  #set(state: VoiceState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

function micNotice(error: unknown): VoiceNotice {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no-mic";
  if (name === "NotReadableError" || name === "AbortError") return "mic-busy";
  return "failed";
}

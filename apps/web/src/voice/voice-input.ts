import type { VoiceModelStatus } from "@superhive/protocol";
import { SILENCE, type Mic, type MicHandlers } from "./mic";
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
  /** 麦克风已经关了，还在把剩下的写进草稿；slow 是等得有点久了，可以选择不等 */
  | { phase: "finishing"; partial: string; slow: boolean }
  | { phase: "notice"; notice: VoiceNotice };

/** 一次最多说这么久 */
const LIMIT_MS = 5 * 60_000;
/** 这么久没听到一句话就自己关掉麦克风，免得忘了关 */
const QUIET_MS = 60_000;
/** 开了这么久一点声音都没有，提醒检查麦克风（前两秒 mic.ts 会自己换一种方式重开） */
const SILENT_MS = 4_000;
/** 录音开着，却连续这么多秒一段声音都没送来（安静时也会送）：录音已经断了 */
const DEAD_TICKS = 10;
/** 收尾多半只要一两秒，过了这么久才让人选择不等 */
const SLOW_MS = 4_000;
const POLL_MS = 500;
/** 输入法正在组字时先等等，这么久再试 */
const RETRY_INSERT_MS = 150;

const IDLE: VoiceState = { phase: "idle" };

export type VoiceDeps = {
  /** 这个浏览器、这个地址能不能用麦克风；能用时返回 undefined */
  blocked: () => VoiceNotice | undefined;
  /** 识别模型的状态；start 时让 Hive 开始下载 */
  model: (start: boolean) => Promise<VoiceModelStatus>;
  openMic: (handlers: MicHandlers) => Mic;
  startEngine: (files: { asr: string; vad: string }, handlers: EngineHandlers) => EngineJob;
  /** 把定下来的话放进草稿的光标处；输入法正在组字时先不放，返回 false，过一会儿再来 */
  insert: (text: string) => boolean;
};

/**
 * 一次语音输入的全过程。定下来的话一句句放进草稿，由用户选择直接发送或停麦编辑。
 *
 * 状态放在 React 外面、由用到的组件各自订阅：说话时每秒变好几次，不该带着整个房间一起重画。
 */
export class VoiceInput {
  /** 点麦克风要做的事（开始录、停下）换过几次。按着的时候换过，松手就不算 */
  turn = 0;
  /** 往草稿里放过几句。按着「发送」的时候又放了，松手就不发 */
  placed = 0;
  /** 正常收尾完成次数（仅 onFinished 且全部 #pending 落稿后递增；cancel/abandon/failed 不递增） */
  completed = 0;
  #state: VoiceState = IDLE;
  readonly #listeners = new Set<() => void>();
  readonly #levelListeners = new Set<(level: number) => void>();
  /** 每次开始、取消都加一：旧的那次之后回来的结果一律不认 */
  #run = 0;
  #mic: Mic | undefined;
  #job: EngineJob | undefined;
  #pending: string[] = [];
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** 录音时每秒看一次该不该停；收尾时等久了提示一声 */
  #watch: ReturnType<typeof setInterval> | undefined;
  #slow: ReturnType<typeof setTimeout> | undefined;
  /** 收尾完了要显示的说明（说满时长、没人说话、中途断了） */
  #after: VoiceNotice | undefined;
  /** 识别那边已经结束，只等 #pending 里的话都进草稿 */
  #settled = false;
  /** 本次收尾是否来自识别正常结束（区别于 cancel/abandon/failed） */
  #ok = false;

  constructor(private readonly deps: VoiceDeps) {}

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  readonly getState = () => this.#state;
  readonly getPhase = () => this.#state.phase;
  /** 是否存在尚未落入草稿的识别中文字或待插入队列（只返布尔值，避免 partial 每变一字都重画输入框） */
  readonly getHasPendingText = (): boolean => {
    if (this.#pending.length > 0) return true;
    const state = this.#state;
    return (
      (state.phase === "listening" || state.phase === "finishing") && Boolean(state.partial.trim())
    );
  };
  /** 收尾是否已进入超时慢态 */
  readonly getSlow = (): boolean => this.#state.phase === "finishing" && this.#state.slow;

  /** 音量（0–1），给音量条用；每秒二十多次，不走 React */
  readonly onLevel = (listener: (level: number) => void) => {
    this.#levelListeners.add(listener);
    return () => void this.#levelListeners.delete(listener);
  };

  /** 正在录音，或者说过的话还没全进草稿 */
  get active(): boolean {
    const { phase } = this.#state;
    return phase === "starting" || phase === "listening" || phase === "finishing";
  }

  /** 是否有待插入草稿的已识别句子 */
  get hasPending(): boolean {
    return this.#pending.length > 0;
  }

  /** 是否有未落稿的尾音或正在 finish() 收尾；为 false 时可直接 cancel 后立即发送 */
  get hasTrailing(): boolean {
    const state = this.#state;
    if (state.phase === "finishing") return true;
    if (state.phase === "listening") {
      return Boolean(state.partial.trim()) || this.#pending.length > 0;
    }
    return this.#pending.length > 0;
  }

  /** 这时点麦克风会开始录（或者开始下载）；不然点它就是停下、取消 */
  get startable(): boolean {
    const { phase } = this.#state;
    return phase === "idle" || phase === "notice";
  }

  /** 麦克风按钮 */
  toggle(): void {
    if (this.startable) void this.#start();
    else if (this.#state.phase === "listening") this.finish();
    else if (this.#state.phase !== "finishing") this.cancel();
  }

  /** 说完了：关掉麦克风，把剩下的识别完放进草稿 */
  finish(after?: VoiceNotice): void {
    if (this.#state.phase === "starting") return this.cancel();
    if (this.#state.phase !== "listening") return;
    this.#after = after;
    this.#wrapUp(this.#state.partial);
    this.#job?.finish();
  }

  /** 按 Esc：说话时是说完了；收尾等太久时是不等了 */
  escape(): void {
    if (this.#state.phase === "finishing" && this.#state.slow) this.abandon();
    else this.finish();
  }

  /** 收尾卡住了，不等了：没写完的不要，识别线程也换新的 */
  abandon(): void {
    this.#job?.cancel(true);
    this.cancel();
  }

  /** 不要了：切了房间、输入框没了、关掉提示，或直接发送时立即停麦。已经放进草稿的留着。模型在下载的，Hive 会接着下完 */
  cancel(): void {
    this.#run += 1;
    this.#closeMic();
    this.#job?.cancel();
    this.#job = undefined;
    clearTimeout(this.#retry);
    this.#pending = [];
    this.#settled = false;
    this.#ok = false;
    this.#set(IDLE);
  }

  /** 输入法组完字了：等着的话马上放进去，不用等下一次重试 */
  readonly flush = (): void => {
    clearTimeout(this.#retry);
    const hadPending = this.#pending.length > 0;
    while (this.#pending.length) {
      if (!this.deps.insert(this.#pending[0]!)) {
        this.#retry = setTimeout(this.flush, RETRY_INSERT_MS);
        return;
      }
      this.placed += 1;
      this.#pending.shift();
    }
    if (this.#settled) this.#done();
    else if (hadPending) this.#notify();
  };

  async #start(): Promise<void> {
    const blocked = this.deps.blocked();
    if (blocked) return this.#stop(blocked);
    const run = ++this.#run;
    const current = () => run === this.#run;
    this.#after = undefined;
    this.#settled = false;
    this.#ok = false;
    this.#set({ phase: "starting" });
    let job: EngineJob;
    let startedAt = Date.now();
    let heardAt = startedAt;
    let fed = false;
    let loud = false;
    let ticks = 0;
    try {
      const model = await this.deps.model(false);
      if (!current()) return;
      if (model.state !== "ready") return await this.#download(current);
      job = this.deps.startEngine(model, {
        onHeard: (text, partial) => {
          if (!current()) return;
          // 安静时也会来空的结果，那不算有人说话
          if (text || partial) heardAt = Date.now();
          if (text) this.#insert(text);
          const state = this.#state;
          if (state.phase === "listening" || state.phase === "finishing")
            this.#set({ ...state, partial });
        },
        onFinished: () => {
          if (!current()) return;
          this.#ok = true;
          this.#stop(this.#after);
        },
        onFailed: () => {
          if (!current()) return;
          this.#ok = false;
          this.#stop("failed");
        },
      });
      this.#job = job;
    } catch (error) {
      if (current()) this.#stop(error instanceof VoiceDisabledError ? "disabled" : "failed");
      return;
    }

    /** 按实际过去的时间算：声音一直没送来、电脑睡过一觉，也照样停 */
    const check = () => {
      const state = this.#state;
      if (state.phase !== "listening") return;
      const now = Date.now();
      if (ticks >= DEAD_TICKS) return fed ? this.finish("interrupted") : this.#stop("mic-busy");
      if (now - startedAt >= LIMIT_MS) return this.finish("limit");
      if (now - heardAt >= QUIET_MS) return this.finish("quiet");
      const silent = !loud && now - startedAt >= SILENT_MS;
      if (state.silent !== silent) this.#set({ ...state, silent });
    };
    try {
      this.#mic = this.deps.openMic({
        onSamples: (chunk, peak) => {
          if (!current() || !this.#recording) return;
          fed = true;
          ticks = 0;
          loud ||= peak >= SILENCE;
          job.push(chunk);
          for (const listener of this.#levelListeners) listener(peak);
          check();
        },
        onEnded: () => {
          if (!current()) return;
          if (this.#state.phase === "starting") this.#stop("mic-busy");
          else this.finish("interrupted");
        },
      });
      await this.#mic.opened;
      if (!current()) return;
      startedAt = heardAt = Date.now();
      this.#watch = setInterval(() => {
        ticks += 1;
        check();
      }, 1_000);
      this.#set({ phase: "listening", partial: "", silent: false });
    } catch (error) {
      if (current()) this.#stop(micNotice(error));
    }
  }

  get #recording(): boolean {
    return this.#state.phase === "starting" || this.#state.phase === "listening";
  }

  async #download(current: () => boolean): Promise<void> {
    let model = await this.deps.model(true);
    while (current()) {
      if (model.state === "ready") return this.#stop("ready");
      if (model.state === "failed") return this.#stop(`download-${model.reason}`);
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
    if (this.#pending.length === 1) this.flush();
  }

  #closeMic(): void {
    clearInterval(this.#watch);
    clearTimeout(this.#slow);
    this.#mic?.close();
    this.#mic = undefined;
    for (const listener of this.#levelListeners) listener(0);
  }

  /** 麦克风关掉，等剩下的话进草稿；这期间不能发送，免得一段话拆成两条 */
  #wrapUp(partial: string): void {
    this.#closeMic();
    this.#set({ phase: "finishing", partial, slow: false });
    this.#slow = setTimeout(() => {
      if (this.#state.phase === "finishing") this.#set({ ...this.#state, slow: true });
    }, SLOW_MS);
  }

  /** 这一次到此为止。听出来的话还在等输入法时，等它们进了草稿再收起、说明原因 */
  #stop(notice: VoiceNotice | undefined): void {
    this.#run += 1;
    this.#closeMic();
    this.#job?.cancel();
    this.#job = undefined;
    this.#after = notice;
    if (!this.#pending.length) return this.#done();
    this.#settled = true;
    this.#wrapUp("");
  }

  #done(): void {
    clearTimeout(this.#slow);
    this.#settled = false;
    const ok = this.#ok;
    this.#ok = false;
    if (ok) this.completed += 1;
    this.#set(this.#after ? { phase: "notice", notice: this.#after } : IDLE);
  }

  #set(state: VoiceState): void {
    const before = this.startable;
    this.#state = state;
    if (this.startable !== before) this.turn += 1;
    this.#notify();
  }

  #notify(): void {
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

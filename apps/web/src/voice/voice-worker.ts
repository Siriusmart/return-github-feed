import wasmUrl from "./tinyasr.wasm?url";
import { Recognizer, type RecognizerEvent, type RecognizerSession } from "./tinyasr";
import { trimUnfinished, wordsText } from "./voice-text";

export type WorkerRequest =
  | { type: "load"; asr: string; vad: string; token: string }
  | { type: "start"; id: number; lang: string; hotwords: string }
  | { type: "audio"; id: number; samples: Float32Array }
  | { type: "finish"; id: number }
  | { type: "cancel"; id: number };

export type WorkerReply =
  /** text 是新定下来的话；partial 是还没定的，每次整段换掉 */
  | { type: "heard"; id: number; text: string; partial: string }
  | { type: "finished"; id: number }
  /** 装不上或识别中途出错：这个 worker 不能再用了 */
  | { type: "failed"; message: string };

type Job = {
  id: number;
  lang: string;
  hotwords: string;
  session?: RecognizerSession;
  audio: Float32Array[];
  finishing: boolean;
};

/** 落后时一次多喂一点，能追上；又不至于太久不看有没有取消 */
const MAX_SAMPLES = 16_000;

let recognizer: Recognizer | undefined;
let job: Job | undefined;
let scheduled = false;

const post = (reply: WorkerReply) => self.postMessage(reply);
const failed = (error: unknown) =>
  post({ type: "failed", message: error instanceof Error ? error.message : String(error) });

async function bytes(url: string, token?: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function load(request: Extract<WorkerRequest, { type: "load" }>) {
  const [wasm, asr, vad] = await Promise.all([
    bytes(wasmUrl),
    bytes(request.asr, request.token),
    bytes(request.vad, request.token),
  ]);
  const next = await Recognizer.create(wasm as BufferSource);
  next.load(asr, vad);
  recognizer = next;
  schedule();
}

/** 每喂一段就让出一次：积压的声音再多，取消也能马上生效 */
function schedule() {
  if (scheduled || !recognizer || !job) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    try {
      step();
    } catch (error) {
      failed(error);
    }
  });
}

function step() {
  if (!recognizer || !job) return;
  job.session ??= recognizer.start(job.lang, job.hotwords);
  const samples = take(job.audio);
  if (samples.length) report(job.id, job.session.push(samples));
  if (job.audio.length) return schedule();
  if (!job.finishing) return;
  report(job.id, job.session.finish(), true);
  post({ type: "finished", id: job.id });
  end();
}

function take(queue: Float32Array[]): Float32Array {
  let length = 0;
  let count = 0;
  while (count < queue.length && (count === 0 || length + queue[count]!.length <= MAX_SAMPLES))
    length += queue[count++]!.length;
  const samples = new Float32Array(length);
  let at = 0;
  for (const chunk of queue.splice(0, count)) {
    samples.set(chunk, at);
    at += chunk.length;
  }
  return samples;
}

function report(id: number, events: RecognizerEvent[], last = false) {
  const words = events.flatMap((event) => (event.type === "commit" ? event.words : []));
  const partial = events.filter((event) => event.type === "partial").at(-1);
  if (!words.length && !partial) return;
  const text = wordsText(words);
  post({
    type: "heard",
    id,
    text: last ? trimUnfinished(text) : text,
    partial: partial && !last ? wordsText([...partial.open, ...partial.tail]) : "",
  });
}

function end() {
  job?.session?.free();
  job = undefined;
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === "load") {
    load(data).catch(failed);
    return;
  }
  if (data.type === "start") {
    end();
    job = { ...data, audio: [], finishing: false };
  } else if (!job || job.id !== data.id) {
    return;
  } else if (data.type === "audio") job.audio.push(data.samples);
  else if (data.type === "finish") job.finishing = true;
  else end();
  schedule();
};

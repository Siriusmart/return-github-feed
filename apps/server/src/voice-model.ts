import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { VoiceModelStatus } from "@superhive/protocol";
import type { FetchFn } from "./proxy-fetch.js";

/**
 * 语音输入用的 TinyASR 模型（Apache-2.0）：约 39 MB，不进安装包，第一次点麦克风时下载到数据目录，之后离线可用。
 * 识别在浏览器里做，录音不经过 Server；Server 只负责把模型下好、核对、发给网页。
 *
 * 只收一个中文模型：实测它同时听得懂中文、英文和中英夹杂，英文模型听不了中文（见 apps/web/src/voice/README.md）。
 * 地址固定到官方仓库的某次提交，两处依次试；压缩包在两处不是同一份，所以核对的是解压后的内容。
 */
const GITHUB =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/models/";
const HUGGING_FACE =
  "https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/";

export type VoiceModelFile = {
  /** 官方仓库里的文件名（gzip 压缩） */
  source: string;
  /** 存下来的、网页来取的文件名：带内容校验值的开头，换模型时名字跟着换 */
  name: string;
  /** 压缩包大小，用来算进度；两处来源差几个字节 */
  bytes: number;
  /** 解压后的大小和 SHA-256 */
  size: number;
  sha256: string;
};

export const VOICE_MODEL: { asr: VoiceModelFile; vad: VoiceModelFile } = {
  asr: {
    source: "zh.tzf.gz",
    name: "zh-77e634e6b162.tzf",
    bytes: 37_248_441,
    size: 49_852_403,
    sha256: "77e634e6b16298862169df056b9f279dc9d4fd13f982eccc4f690c86a35e1bdd",
  },
  vad: {
    source: "silero_vad.onnx.gz",
    name: "silero-vad-f6f4407b41e0.onnx",
    bytes: 1_936_861,
    size: 2_204_103,
    sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
  },
};

/** 这么久一个字节都没收到就换下一个来源 */
const STALL_MS = 30_000;
/** 上次没下完留下的临时文件，放了这么久才清：可能是另一个 Server 正在下 */
const STALE_PART_MS = 60 * 60_000;

/** 核对过的文件有没有再变过：只看这几样，不用每次都把 50 MB 重新算一遍 */
const fingerprint = (info: Stats) => `${info.ino}:${info.size}:${info.mtimeMs}`;

class CorruptError extends Error {}
class DiskError extends Error {}

export class VoiceModel {
  readonly #dir: string;
  readonly #fetch: FetchFn;
  readonly #log: (message: string) => void;
  readonly #sources: string[];
  readonly #model: typeof VOICE_MODEL;
  readonly #stallMs: number;
  readonly #abort = new AbortController();
  #received = 0;
  #job: Promise<void> | undefined;
  #failed: "network" | "corrupt" | "disk" | undefined;
  /** 两个文件都在、内容核对过 */
  #ready = false;
  /** 启动后第一次用到时核对一遍磁盘上的文件；之后文件变过再核对 */
  #checked: Promise<void> | undefined;
  /** 核对通过时每个文件的样子 */
  readonly #verified = new Map<string, string>();

  constructor(options: {
    dir: string;
    fetch: FetchFn;
    log?: (message: string) => void;
    /** 以下只给测试换 */
    sources?: string[];
    model?: typeof VOICE_MODEL;
    stallMs?: number;
  }) {
    this.#dir = options.dir;
    this.#fetch = options.fetch;
    this.#log = options.log ?? (() => {});
    this.#sources = options.sources ?? [GITHUB, HUGGING_FACE];
    this.#model = options.model ?? VOICE_MODEL;
    this.#stallMs = options.stallMs ?? STALL_MS;
  }

  get #files(): VoiceModelFile[] {
    return [this.#model.asr, this.#model.vad];
  }

  #path(file: VoiceModelFile): string {
    return path.join(this.#dir, `${file.name}.gz`);
  }

  #status(): VoiceModelStatus {
    const total = this.#files.reduce((sum, file) => sum + file.bytes, 0);
    if (this.#ready)
      return { state: "ready", asr: this.#model.asr.name, vad: this.#model.vad.name };
    if (this.#job)
      return { state: "downloading", received: Math.min(this.#received, total), total };
    if (this.#failed) return { state: "failed", reason: this.#failed, total };
    return { state: "missing", total };
  }

  async status(): Promise<VoiceModelStatus> {
    const checked = this.#checked;
    if (this.#ready && !(await this.#unchanged()) && this.#checked === checked) {
      // 下好以后被删了、改了、截短了：重新核对，坏的下次重新下
      this.#ready = false;
      this.#checked = undefined;
    }
    this.#checked ??= this.#check();
    await this.#checked;
    return this.#status();
  }

  /** 开始下载；已经在下、已经有了就直接回当前状态 */
  async start(): Promise<VoiceModelStatus> {
    await this.status();
    if (!this.#ready && !this.#job && !this.#abort.signal.aborted) {
      this.#failed = undefined;
      this.#received = 0;
      this.#job = this.#download()
        .then(() => {
          this.#ready = true;
        })
        .catch((error: unknown) => {
          this.#failed =
            error instanceof DiskError
              ? "disk"
              : error instanceof CorruptError
                ? "corrupt"
                : "network";
          this.#log(`语音模型没下载成（${this.#failed}）：${String(error)}`);
        })
        .finally(() => {
          this.#job = undefined;
        });
    }
    return this.#status();
  }

  /** 网页来取的文件（gzip 压缩着存，原样发）；没有这个名字、或还没下好时没有 */
  async open(name: string): Promise<{ stream: Readable; bytes: number } | undefined> {
    const file = this.#files.find((item) => item.name === name);
    if (!file || (await this.status()).state !== "ready") return undefined;
    const handle = await open(this.#path(file)).catch(() => undefined);
    const info = await handle?.stat().catch(() => undefined);
    // 刚问完状态就变了：这次不给，下次问状态时会重新核对
    if (!handle || !info || fingerprint(info) !== this.#verified.get(file.name)) {
      await handle?.close();
      return undefined;
    }
    return { stream: handle.createReadStream(), bytes: info.size };
  }

  async close(): Promise<void> {
    this.#abort.abort();
    await this.#job;
  }

  async #check(): Promise<void> {
    const intact = await Promise.all(
      this.#files.map((file) =>
        this.#verify(file, this.#path(file)).then(
          () => true,
          () => false,
        ),
      ),
    );
    this.#ready = intact.every(Boolean);
  }

  async #unchanged(): Promise<boolean> {
    const same = await Promise.all(
      this.#files.map(async (file) => {
        const info = await stat(this.#path(file)).catch(() => undefined);
        return info && fingerprint(info) === this.#verified.get(file.name);
      }),
    );
    return same.every(Boolean);
  }

  /** 解压后的内容和官方的一字不差才算 */
  async #verify(file: VoiceModelFile, target: string): Promise<void> {
    // 先记样子再算：算的时候被改了，下次一比就知道。改名不影响这几样，临时文件核对完再改名也对得上
    const seen = fingerprint(await stat(target));
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      createReadStream(target),
      createGunzip(),
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          hash.update(chunk);
          done(size > file.size ? new CorruptError(`${file.source} 解压后超出大小`) : null);
        },
      }),
    );
    if (size !== file.size || hash.digest("hex") !== file.sha256)
      throw new CorruptError(`${file.source} 内容和官方的对不上`);
    this.#verified.set(file.name, seen);
  }

  async #download(): Promise<void> {
    try {
      await mkdir(this.#dir, { recursive: true });
      await this.#sweep();
    } catch (error) {
      throw new DiskError(String(error));
    }
    for (const file of this.#files) await this.#fetchFile(file);
  }

  async #sweep(): Promise<void> {
    for (const name of await readdir(this.#dir)) {
      if (!name.endsWith(".part")) continue;
      const target = path.join(this.#dir, name);
      const info = await stat(target).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > STALE_PART_MS) await rm(target, { force: true });
    }
  }

  async #fetchFile(file: VoiceModelFile): Promise<void> {
    const before = this.#received;
    // 上次下好了其中一个：不用重下
    if (
      await this.#verify(file, this.#path(file)).then(
        () => true,
        () => false,
      )
    ) {
      this.#received = before + file.bytes;
      return;
    }
    let last: unknown;
    for (const source of this.#sources) {
      this.#received = before;
      const part = path.join(this.#dir, `${file.name}.${randomUUID()}.part`);
      try {
        await this.#transfer(source + file.source, file, part);
        await this.#verify(file, part).catch((error: unknown) => {
          throw error instanceof CorruptError ? error : new CorruptError(String(error));
        });
        await rename(part, this.#path(file)).catch((error: unknown) => {
          throw new DiskError(String(error));
        });
        return;
      } catch (error) {
        await rm(part, { force: true }).catch(() => undefined);
        if (error instanceof DiskError || this.#abort.signal.aborted) throw error;
        this.#log(`语音模型换下一个来源：${new URL(source).host} ${String(error)}`);
        last = error;
      }
    }
    throw last;
  }

  async #transfer(url: string, file: VoiceModelFile, part: string): Promise<void> {
    const stalled = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, stalled.signal]);
    let timer = setTimeout(() => stalled.abort(), this.#stallMs);
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), this.#stallMs);
    };
    try {
      const response = await this.#fetch(url, {
        signal,
        // 文件本身就是压缩包，别让中间再压一层
        headers: { "Accept-Encoding": "identity" },
        redirect: "follow",
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const limit = file.bytes + 64 * 1024;
      let received = 0;
      const count = new Transform({
        transform: (chunk: Buffer, _encoding, done) => {
          alive();
          received += chunk.length;
          this.#received += chunk.length;
          done(received > limit ? new CorruptError(`${file.source} 超出大小`) : null, chunk);
        },
      });
      const output = createWriteStream(part, { flags: "wx" });
      let diskError: unknown;
      output.once("error", (error: NodeJS.ErrnoException) => {
        // 别的一头断开也会让它报错，只认写文件本身的错
        if (error.syscall) diskError = error;
      });
      await pipeline(
        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
        count,
        output,
        { signal },
      ).catch((error: unknown) => {
        throw diskError ? new DiskError(String(diskError)) : error;
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

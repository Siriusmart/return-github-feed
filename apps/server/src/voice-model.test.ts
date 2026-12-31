import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import type { FetchFn } from "./proxy-fetch.js";
import { VOICE_MODEL, VoiceModel, type VoiceModelFile } from "./voice-model.js";

const file = (source: string, content: string): VoiceModelFile => ({
  source,
  name: source.replace(".gz", ""),
  bytes: gzipSync(content).length,
  size: content.length,
  sha256: createHash("sha256").update(content).digest("hex"),
});
const ASR = "识别模型".repeat(3000).replace(/[^\x20-\x7e]/g, "a");
const VAD = "voice activity".repeat(200);
const MODEL = { asr: file("zh.bin.gz", ASR), vad: file("vad.bin.gz", VAD) };
const BODY: Record<string, Buffer> = {
  "zh.bin.gz": gzipSync(ASR),
  "vad.bin.gz": gzipSync(VAD),
};

let dir: string;
let app: FastifyInstance | undefined;
beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), "voice-model-")), "voice");
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

/** 官方地址的替身：按来源决定这一份给什么 */
function origin(answer: (host: string, name: string) => Response | Promise<Response>) {
  return vi.fn<FetchFn>(async (url) => {
    const target = new URL(url);
    return answer(target.host, target.pathname.slice(1));
  });
}
const good = (_host: string, name: string) => new Response(new Uint8Array(BODY[name]!));

function model(fetch: FetchFn, stallMs = 5_000) {
  return new VoiceModel({
    dir,
    fetch,
    model: MODEL,
    sources: ["https://first.test/", "https://second.test/"],
    stallMs,
  });
}

async function settled(voice: VoiceModel) {
  await vi.waitFor(async () => expect((await voice.status()).state).not.toBe("downloading"));
  return voice.status();
}

async function content(voice: VoiceModel, name: string) {
  const opened = await voice.open(name);
  const chunks: Buffer[] = [];
  for await (const chunk of opened!.stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe("语音模型下载", () => {
  it("只下一次：同时点几次共用一个下载，下好后重启不再联网", async () => {
    const fetch = origin(good);
    const voice = model(fetch);
    expect(await voice.status()).toEqual({
      state: "missing",
      total: MODEL.asr.bytes + MODEL.vad.bytes,
    });
    expect(fetch).not.toHaveBeenCalled();
    const [first] = await Promise.all([voice.start(), voice.start(), voice.start()]);
    expect(first.state).toBe("downloading");
    expect(await settled(voice)).toEqual({ state: "ready", asr: "zh.bin", vad: "vad.bin" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await content(voice, "zh.bin")).toEqual(BODY["zh.bin.gz"]);

    const offline = origin(() => Promise.reject(new Error("offline")));
    const restarted = model(offline);
    expect((await restarted.start()).state).toBe("ready");
    expect(offline).not.toHaveBeenCalled();
  });

  it("第一个来源连不上、内容不对时换第二个", async () => {
    const fetch = origin((host, name) => {
      if (host === "second.test") return good(host, name);
      return name === "zh.bin.gz"
        ? new Response("blocked", { status: 403 })
        : new Response(gzipSync("别的内容"));
    });
    const voice = model(fetch);
    await voice.start();
    expect((await settled(voice)).state).toBe("ready");
    expect(readdirSync(dir).sort()).toEqual(["vad.bin.gz", "zh.bin.gz"]);
  });

  it("内容对不上时不留文件、报内容不对；再点一次重新下", async () => {
    let bad = true;
    const voice = model(
      origin((host, name) =>
        bad ? new Response(gzipSync("x".repeat(MODEL.asr.size))) : good(host, name),
      ),
    );
    await voice.start();
    expect(await settled(voice)).toMatchObject({ state: "failed", reason: "corrupt" });
    expect(readdirSync(dir)).toEqual([]);
    expect(await voice.open("zh.bin")).toBeUndefined();
    bad = false;
    expect((await voice.start()).state).toBe("downloading");
    expect((await settled(voice)).state).toBe("ready");
  });

  it("一直没有数据就放弃这个来源，不会永远转圈", async () => {
    const voice = model(
      vi.fn<FetchFn>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      ),
      20,
    );
    await voice.start();
    expect(await settled(voice)).toMatchObject({ state: "failed", reason: "network" });
  });

  it("写不进数据目录时说明是磁盘的问题", async () => {
    writeFileSync(dir, "占着这个名字的文件");
    const voice = model(origin(good));
    await voice.start();
    expect(await settled(voice)).toMatchObject({ state: "failed", reason: "disk" });
  });

  it("磁盘上的文件坏了会重新下，只补坏的那个；过期的临时文件清掉", async () => {
    mkdirSync(dir);
    writeFileSync(path.join(dir, "zh.bin.gz"), BODY["zh.bin.gz"]!);
    writeFileSync(path.join(dir, "vad.bin.gz"), "坏的");
    writeFileSync(path.join(dir, "old.part"), "x");
    writeFileSync(path.join(dir, "new.part"), "x");
    utimesSync(path.join(dir, "old.part"), 1, 1);
    const fetch = origin(good);
    const voice = model(fetch);
    expect((await voice.status()).state).toBe("missing");
    await voice.start();
    expect((await settled(voice)).state).toBe("ready");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://first.test/vad.bin.gz"]);
    expect(readdirSync(dir).sort()).toEqual(["new.part", "vad.bin.gz", "zh.bin.gz"]);
  });

  it("下好以后文件被截短、删掉：不再当作可用，也不发出去；再点一次只补坏的", async () => {
    const fetch = origin(good);
    const voice = model(fetch);
    await voice.start();
    await settled(voice);
    truncateSync(path.join(dir, "zh.bin.gz"), 20);
    expect(await voice.open("zh.bin")).toBeUndefined();
    expect((await voice.status()).state).toBe("missing");
    await voice.start();
    expect((await settled(voice)).state).toBe("ready");
    expect(await content(voice, "zh.bin")).toEqual(BODY["zh.bin.gz"]);
    rmSync(path.join(dir, "vad.bin.gz"));
    const [state, again] = await Promise.all([voice.status(), voice.status()]);
    expect([state.state, again.state]).toEqual(["missing", "missing"]);
    await voice.start();
    await settled(voice);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/zh.bin.gz",
      "/vad.bin.gz",
      "/zh.bin.gz",
      "/vad.bin.gz",
    ]);
    // 只是改了修改时间、内容没变：核对一遍照常用，不重新下
    utimesSync(path.join(dir, "zh.bin.gz"), 1, 1);
    expect((await voice.status()).state).toBe("ready");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("关闭 Server 时停下没下完的，不留临时文件", async () => {
    const voice = model(
      origin(
        () =>
          new Response(
            new ReadableStream({
              start: (controller) => controller.enqueue(new Uint8Array(10)),
            }),
          ),
      ),
    );
    await voice.start();
    await vi.waitFor(async () =>
      expect(await voice.status()).toMatchObject({ state: "downloading", received: 10 }),
    );
    await voice.close();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("官方地址固定到某次提交，文件名跟着内容走", () => {
    for (const item of [VOICE_MODEL.asr, VOICE_MODEL.vad]) {
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(item.name).toContain(item.sha256.slice(0, 12));
    }
  });
});

describe("语音模型接口", () => {
  const TOKEN = "voice-test-token";
  const auth = { authorization: `Bearer ${TOKEN}` };

  it("要登录；下好以后发压缩包，浏览器可以一直缓存", async () => {
    app = await buildApp({
      databasePath: ":memory:",
      token: TOKEN,
      voiceModel: model(origin(good)),
    });
    for (const [method, url] of [
      ["GET", "/api/voice/model"],
      ["POST", "/api/voice/model"],
      ["GET", "/api/voice/files/zh.bin"],
    ] as const)
      expect((await app.inject({ method, url })).statusCode).toBe(401);

    const early = await app.inject({ url: "/api/voice/files/zh.bin", headers: auth });
    expect(early.statusCode).toBe(404);
    const started = await app.inject({ method: "POST", url: "/api/voice/model", headers: auth });
    expect(started.json()).toMatchObject({ state: "downloading" });
    await vi.waitFor(async () => {
      const status = await app!.inject({ url: "/api/voice/model", headers: auth });
      expect(status.json()).toEqual({ state: "ready", asr: "zh.bin", vad: "vad.bin" });
    });
    const served = await app.inject({ url: "/api/voice/files/zh.bin", headers: auth });
    expect(served.statusCode).toBe(200);
    expect(served.headers).toMatchObject({
      "content-encoding": "gzip",
      "content-type": "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
    });
    expect(served.rawPayload).toEqual(BODY["zh.bin.gz"]);
    const other = await app.inject({ url: "/api/voice/files/..%2Fhive.db", headers: auth });
    expect(other.statusCode).toBe(404);
  });

  it("没启用时回 404", async () => {
    app = await buildApp({ databasePath: ":memory:", token: TOKEN });
    const status = await app.inject({ url: "/api/voice/model", headers: auth });
    expect(status.statusCode).toBe(404);
  });
});

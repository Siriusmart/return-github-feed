/**
 * 用真的本机 HTTP 服务器模拟断线、卡住、不支持 Range，看下载能不能接着下、该退回时退回、取消时马上停
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertResumedBytes } from "../test/update-proxy.js";
import {
  downloadText,
  downloadVerified,
  parseContentRange,
  PROGRESS_RESETS_RETRIES,
  retryLogLine,
  type DownloadFetch,
  type RetryInfo,
} from "./update-download.js";

const ETAG = '"v1-strong"';

let cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

function tempFile(name = "pkg.bin"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "update-download-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

type Seen = { range?: string; ifRange?: string };

/** 起一个本机 HTTP 服务器，handler 拿到第几次请求（从 0 开始）；记下每次请求带的 Range / If-Range */
async function serve(handler: (req: IncomingMessage, res: ServerResponse, n: number) => void) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const n = seen.length;
    seen.push({
      ...(req.headers.range ? { range: req.headers.range } : {}),
      ...(typeof req.headers["if-range"] === "string" ? { ifRange: req.headers["if-range"] } : {}),
    });
    handler(req, res, n);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        // 卡住的连接也一起断掉，不然 close 等不到
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/pkg.bin`, seen };
}

type Misbehave = {
  /** 这次响应发多少字节以后出问题 */
  cut?: number;
  /** drop=断开连接（ERR_CONNECTION_RESET 那种），hang=不发了也不断（连接卡住） */
  mode?: "drop" | "hang";
  /** 服务器支不支持 Range */
  ranges?: boolean;
};

/** 按 Range 回 206 或回整个文件；cut 了以后断开或卡住 */
function respond(req: IncomingMessage, res: ServerResponse, data: Buffer, opts: Misbehave = {}) {
  const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
  const ifRange = req.headers["if-range"];
  const start =
    opts.ranges !== false && match && (!ifRange || ifRange === ETAG) ? Number(match[1]) : 0;
  const body = data.subarray(start);
  if (start > 0) {
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}`,
      "Content-Length": body.length,
      ETag: ETAG,
    });
  } else {
    res.writeHead(200, {
      "Content-Length": data.length,
      ETag: ETAG,
      ...(opts.ranges !== false ? { "Accept-Ranges": "bytes" } : {}),
    });
  }
  if (opts.cut === undefined) return res.end(body);
  res.write(body.subarray(0, opts.cut));
  // 让客户端先收到这一段，再出问题
  if (opts.mode !== "hang") setTimeout(() => res.socket?.destroy(), 40);
}

/** 用 Node 自带的 fetch 发请求（和 Electron 里一样给 signal、headers） */
const nodeFetch: DownloadFetch = async (url, init) =>
  fetch(url, {
    ...(init.signal ? { signal: init.signal } : {}),
    ...(init.headers ? { headers: init.headers } : {}),
  });

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sha1 = (data: Buffer) => createHash("sha1").update(data).digest("hex");

describe("downloadVerified 断线续传", () => {
  const data = randomBytes(300_000);
  const expected = { size: data.length, sha256: sha256(data), sha1: sha1(data) };

  it("中途断开：用 Range 从已下的位置接着下（带 If-Range），下完照样核对大小、sha256 和 sha1", async () => {
    const server = await serve((req, res, n) =>
      respond(req, res, data, n === 0 ? { cut: 120_000, mode: "drop" } : {}),
    );
    const dest = tempFile();
    const retries: RetryInfo[] = [];
    const progress = vi.fn();
    await downloadVerified(nodeFetch, server.url, dest, expected, progress, {
      retryDelaysMs: [5, 5],
      idleTimeoutMs: 2_000,
      onRetry: (info) => retries.push(info),
    });
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(retries).toHaveLength(1);
    const resumedAt = retries[0]!.received;
    expect(resumedAt).toBe(120_000);
    expect(retries[0]).toMatchObject({ retry: 1, delayMs: 5, cause: "network" });
    // 第二次只要剩下的部分，并带上第一次的 ETag
    expect(server.seen).toEqual([{}, { range: `bytes=${resumedAt}-`, ifRange: ETAG }]);
    // 进度一路往前，没有退回 0
    const received = progress.mock.calls.map((call) => call[0] as number);
    expect(received).toEqual([...received].sort((a, b) => a - b));
    expect(received.at(-1)).toBe(data.length);
  });

  it.each([0, 1, 2])(
    "Windows 预检：两次续传中第 %i 次返回 200 时不能误报成功（0 表示均返回 206）",
    async (restart) => {
      let bytes = 0;
      const server = await serve((req, res, n) => {
        const ranges = n !== restart;
        const start = ranges ? Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0) : 0;
        const cut = [75_000, 60_000][n];
        bytes += cut ?? data.length - start;
        respond(req, res, data, { ranges, ...(cut ? { cut } : {}) });
      });
      const dest = tempFile();
      const retries: RetryInfo[] = [];
      await downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
        retryDelaysMs: [5, 5],
        idleTimeoutMs: 2_000,
        onRetry: (info) => retries.push(info),
      });
      expect(readFileSync(dest).equals(data)).toBe(true);
      expect(retries.map((info) => info.received)).toEqual([
        75_000,
        restart === 1 ? 60_000 : 135_000,
      ]);
      expect(server.seen.slice(1).every((req) => req.range)).toBe(true);
      const verify = () => assertResumedBytes(data.length, bytes);
      if (restart) expect(verify).toThrow("续传流量异常");
      else expect(verify).not.toThrow();
    },
  );

  it("服务器不支持 Range（回 200）：清空重新从头下，文件照样对", async () => {
    const server = await serve((req, res, n) =>
      respond(req, res, data, { ranges: false, ...(n === 0 ? { cut: 100_000 } : {}) }),
    );
    const dest = tempFile();
    const progress = vi.fn();
    await downloadVerified(nodeFetch, server.url, dest, expected, progress, {
      retryDelaysMs: [5],
      idleTimeoutMs: 2_000,
    });
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(server.seen[1]?.range).toBe("bytes=100000-");
    // 回了整个文件：进度先回到 0 再往上走
    const received = progress.mock.calls.map((call) => call[0] as number);
    expect(received).toContain(0);
    expect(received.indexOf(0)).toBeGreaterThan(0);
    expect(received.at(-1)).toBe(data.length);
  });

  it("文件换过了（If-Range 对不上，服务器回整个新文件）：从头写，大小不一样直接按校验失败", async () => {
    const other = randomBytes(data.length + 10);
    const server = await serve((req, res, n) => {
      if (n === 0) return respond(req, res, data, { cut: 50_000 });
      // 新文件：ETag 变了，不认旧的 If-Range，回 200 整个文件
      res.writeHead(200, { "Content-Length": other.length, ETag: '"v2"' });
      res.end(other);
    });
    const dest = tempFile();
    await expect(
      downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
        retryDelaysMs: [5],
        idleTimeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ reason: "checksum" });
    expect(existsSync(dest)).toBe(false);
  });

  it("206 的起点不对、416：之后不带 Range 从头下", async () => {
    const server = await serve((req, res, n) => {
      if (n === 0) return respond(req, res, data, { cut: 80_000 });
      if (n === 1) {
        res.writeHead(206, {
          "Content-Range": `bytes 0-${data.length - 1}/${data.length}`,
          "Content-Length": data.length,
        });
        return res.end(data);
      }
      respond(req, res, data);
    });
    const dest = tempFile();
    await downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
      retryDelaysMs: [5, 5],
      idleTimeoutMs: 2_000,
    });
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(server.seen.map((seen) => seen.range)).toEqual([undefined, "bytes=80000-", undefined]);
  });

  it("连接卡住：空闲超时当断线，接着下；卡片那边收到 idle", async () => {
    const server = await serve((req, res, n) =>
      respond(req, res, data, n === 0 ? { cut: 150_000, mode: "hang" } : {}),
    );
    const dest = tempFile();
    const retries: RetryInfo[] = [];
    const started = Date.now();
    await downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
      retryDelaysMs: [5],
      idleTimeoutMs: 300,
      onRetry: (info) => retries.push(info),
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(retries).toEqual([expect.objectContaining({ cause: "idle", received: 150_000 })]);
    expect(server.seen[1]).toEqual({ range: "bytes=150000-", ifRange: ETAG });
  });

  it("连上了但一直不回响应头：也按空闲超时重试", async () => {
    const server = await serve((req, res, n) => {
      if (n === 0) return; // 不回
      respond(req, res, data);
    });
    const dest = tempFile();
    const retries: RetryInfo[] = [];
    await downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
      retryDelaysMs: [5],
      idleTimeoutMs: 300,
      onRetry: (info) => retries.push(info),
    });
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(retries).toEqual([expect.objectContaining({ cause: "idle", received: 0 })]);
    expect(server.seen).toEqual([{}, {}]);
  });

  it("重试用完还是断：按网络问题失败，下了一半的文件删掉", async () => {
    const server = await serve((req, res) => respond(req, res, data, { cut: 10_000 }));
    const dest = tempFile();
    const onRetry = vi.fn();
    await expect(
      downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
        retryDelaysMs: [5, 10, 20],
        idleTimeoutMs: 2_000,
        onRetry,
      }),
    ).rejects.toMatchObject({ reason: "network" });
    // 第一次 + 重试 3 次，间隔递增
    expect(server.seen).toHaveLength(4);
    expect(onRetry.mock.calls.map((call) => (call[0] as RetryInfo).delayMs)).toEqual([5, 10, 20]);
    expect(server.seen.map((seen) => seen.range)).toEqual([
      undefined,
      "bytes=10000-",
      "bytes=20000-",
      "bytes=30000-",
    ]);
    expect(existsSync(dest)).toBe(false);
  });

  it("时断时续但一直在往前走：重试次数清零，一直接着下到完", async () => {
    const big = randomBytes(PROGRESS_RESETS_RETRIES * 4);
    const server = await serve((req, res) =>
      respond(req, res, big, { cut: PROGRESS_RESETS_RETRIES + 1_000 }),
    );
    const dest = tempFile();
    await downloadVerified(
      nodeFetch,
      server.url,
      dest,
      { size: big.length, sha256: sha256(big) },
      () => undefined,
      { retryDelaysMs: [5], idleTimeoutMs: 2_000 },
    );
    expect(readFileSync(dest).equals(big)).toBe(true);
    // 每次都断，但每次都下了一大段：只给了 1 次重试也能下完
    expect(server.seen.length).toBeGreaterThan(2);
  });

  it("等着重试时点取消：马上停下，不再发请求，文件删掉", async () => {
    const server = await serve((req, res) => respond(req, res, data, { cut: 10_000 }));
    const dest = tempFile();
    const controller = new AbortController();
    const started = Date.now();
    const downloading = downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
      signal: controller.signal,
      // 要等很久才重试：取消要能打断这段等待
      retryDelaysMs: [60_000],
      idleTimeoutMs: 2_000,
      onRetry: () => setTimeout(() => controller.abort(), 20),
    });
    await expect(downloading).rejects.toMatchObject({ reason: "canceled" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(server.seen).toHaveLength(1);
    expect(existsSync(dest)).toBe(false);
  });

  it("接着下的那次连接卡住时点取消：也马上停下", async () => {
    const server = await serve((req, res, n) =>
      respond(req, res, data, { cut: 10_000, mode: n === 0 ? "drop" : "hang" }),
    );
    const dest = tempFile();
    const controller = new AbortController();
    const progress = vi.fn((received: number) => {
      // 第二次连接收到数据以后取消
      if (received > 10_000) controller.abort();
    });
    await expect(
      downloadVerified(nodeFetch, server.url, dest, expected, progress, {
        signal: controller.signal,
        retryDelaysMs: [5],
        idleTimeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({ reason: "canceled" });
    expect(server.seen).toHaveLength(2);
    expect(existsSync(dest)).toBe(false);
  });

  it("404、407 不重试；连不上代理只有下到过数据才重试", async () => {
    const notFound = await serve((_req, res) => res.writeHead(404).end());
    const onRetry = vi.fn();
    await expect(
      downloadVerified(nodeFetch, notFound.url, tempFile(), expected, () => undefined, {
        retryDelaysMs: [5, 5],
        onRetry,
      }),
    ).rejects.toMatchObject({ reason: "network" });
    expect(notFound.seen).toHaveLength(1);
    // Node 的 fetch 收到 407 直接报错（Electron 的 net 会给出响应），这里用假的响应
    const auth = vi.fn<DownloadFetch>(async () => ({
      ok: false,
      status: 407,
      headers: { get: () => null },
      body: null,
    }));
    await expect(
      downloadVerified(auth, "u", tempFile(), expected, () => undefined, {
        retryDelaysMs: [5, 5],
        onRetry,
      }),
    ).rejects.toMatchObject({ reason: "proxy" });
    expect(auth).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();

    // 代理一开始就连不上（没开）：不白等，直接失败交给兜底
    const proxyDown = vi.fn<DownloadFetch>(async () => {
      throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
    });
    await expect(
      downloadVerified(proxyDown, "u", tempFile(), expected, () => undefined, {
        retryDelaysMs: [5, 5],
        classify: () => "proxy",
      }),
    ).rejects.toMatchObject({ reason: "proxy" });
    expect(proxyDown).toHaveBeenCalledTimes(1);
  });

  it("503 这类服务器一时的问题：重试", async () => {
    const server = await serve((req, res, n) => {
      if (n === 0) return res.writeHead(503).end();
      respond(req, res, data);
    });
    const dest = tempFile();
    await downloadVerified(nodeFetch, server.url, dest, expected, () => undefined, {
      retryDelaysMs: [5],
    });
    expect(readFileSync(dest).equals(data)).toBe(true);
  });
});

describe("downloadText", () => {
  it("断了、卡住了都从头再下一次（文件小）", async () => {
    const text = "SHA1 SuperHive-0.6.2-full.nupkg 123\n";
    const server = await serve((_req, res, n) => {
      res.writeHead(200, { "Content-Length": text.length });
      if (n === 0) {
        res.write(text.slice(0, 5));
        return; // 卡住
      }
      res.end(text);
    });
    const onRetry = vi.fn();
    await expect(
      downloadText(nodeFetch, server.url, 1024, {
        retryDelaysMs: [5],
        idleTimeoutMs: 200,
        onRetry,
      }),
    ).resolves.toBe(text);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ cause: "idle" }));
    expect(server.seen).toEqual([{}, {}]);
  });
});

describe("parseContentRange / retryLogLine", () => {
  it("认「bytes 起-止/总」，总可以是 *", () => {
    expect(parseContentRange("bytes 100-199/200")).toEqual({ start: 100, total: 200 });
    expect(parseContentRange("bytes 100-199/*")).toEqual({ start: 100 });
    expect(parseContentRange("items 1-2/3")).toBeUndefined();
    expect(parseContentRange(null)).toBeUndefined();
  });

  it("日志写清哪个文件、为什么、已下多少、几秒后第几次", () => {
    expect(
      retryLogLine("SuperHive-0.6.2-full.nupkg", {
        retry: 2,
        delayMs: 2_000,
        cause: "idle",
        received: 52_400_000,
        message: "no data for 30s",
      }),
    ).toBe(
      "SuperHive-0.6.2-full.nupkg 下载卡住了（no data for 30s），已下 52.4 MB，2 秒后第 2 次重试（用 Range 接着下）",
    );
    expect(
      retryLogLine("RELEASES", {
        retry: 1,
        delayMs: 1_000,
        cause: "network",
        received: 0,
        message: "TypeError: fetch failed\n  ERR_CONNECTION_RESET",
      }),
    ).toBe(
      "RELEASES 下载断了（TypeError: fetch failed ERR_CONNECTION_RESET），已下 0.0 MB，1 秒后第 1 次重试（重新连接）",
    );
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchBytes } from "./fetch-bytes";

let body: ReadableStreamDefaultController<Uint8Array>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => (body = controller) });
      init.signal!.addEventListener("abort", () => body.error(init.signal!.reason));
      return new Response(stream);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("慢但一直在下：等到下完", async () => {
  const file = fetchBytes("/model", "t");
  for (let i = 0; i < 5; i += 1) {
    await vi.advanceTimersByTimeAsync(20_000);
    body.enqueue(new Uint8Array([i]));
  }
  await vi.advanceTimersByTimeAsync(1);
  body.close();
  expect([...(await file)]).toEqual([0, 1, 2, 3, 4]);
  expect(vi.mocked(fetch).mock.lastCall![1]!.headers).toEqual({ Authorization: "Bearer t" });
});

it("卡住半分钟没有新数据：报错，不会一直等着", async () => {
  const failed = fetchBytes("/model").catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(10_000);
  body.enqueue(new Uint8Array(3));
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await failed).toBe("download stalled");
});

it("没给文件时报出原因", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("no", { status: 404 }));
  await expect(fetchBytes("/model")).rejects.toThrow("HTTP 404");
});

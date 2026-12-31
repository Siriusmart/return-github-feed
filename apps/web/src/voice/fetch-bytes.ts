/** 这么久一个字节都没收到就放弃：网慢但一直在下的不算 */
const STALL_MS = 30_000;

/** 把一个文件整个取下来；中途卡住会报错，不会一直等着 */
export async function fetchBytes(url: string, token?: string): Promise<Uint8Array<ArrayBuffer>> {
  const stalled = new AbortController();
  const wait = () => setTimeout(() => stalled.abort(new Error("download stalled")), STALL_MS);
  let timer = wait();
  try {
    const response = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: stalled.signal,
    });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const watched = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          clearTimeout(timer);
          timer = wait();
          controller.enqueue(chunk);
        },
      }),
    );
    return new Uint8Array(await new Response(watched).arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

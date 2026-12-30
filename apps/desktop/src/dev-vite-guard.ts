import { originOf } from "./ipc-guard.js";

export type DevViteRenderer = { origin: string; viteId: string };

export type DevViteBeforeSendDetails = {
  url: string;
  method?: string;
  resourceType?: string;
  requestHeaders: Record<string, string>;
};

export type DevViteHeadersReceivedDetails = {
  url: string;
  resourceType?: string;
  webContentsId?: number;
  responseHeaders?: Record<string, string[]>;
};

/**
 * 绕开 Electron / Chromium 对 Vite 开发资源的 HTTP 磁盘缓存。
 *
 * Vite 的预构建依赖（/node_modules/.vite/deps/*）带 `Cache-Control: max-age=31536000,immutable`：
 * dev-supervisor 重启 Vite 换新 viteId 后，磁盘缓存会直接返回上一代的响应和旧的 X-SuperHive-Vite 头
 * （且 Chromium 的 HttpCache 位于 onHeadersReceived 下层，fromCache 在该回调中仍为 false），
 * 触发 onHeadersReceived 校验把 react.js 等依赖取消导致白屏。
 * 在 onBeforeSendHeaders 里对当前 Vite 来源的 GET/HEAD 请求强制加 no-cache，既能跳过旧缓存（含历史遗留磁盘缓存），
 * 又保证每次请求都经由当前端口上的实时服务验明 viteId，端口防劫持语义不降级。
 */
export function withNoCacheRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "cache-control" || lower === "pragma") continue;
    next[key] = value;
  }
  next["Cache-Control"] = "no-cache";
  next.Pragma = "no-cache";
  return next;
}

export function responseHeader(
  headers: Record<string, string[]> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return values[0];
  }
  return undefined;
}

export function createDevViteGuard(options: {
  page: string;
  mainWebContentsId: number;
  initialRenderer: DevViteRenderer;
  readRenderer: () => DevViteRenderer | undefined;
}) {
  const { page, mainWebContentsId, readRenderer } = options;
  let renderer: DevViteRenderer | undefined = options.initialRenderer;

  return {
    beforeSendHeaders(details: DevViteBeforeSendDetails): {
      requestHeaders?: Record<string, string>;
    } {
      if (originOf(details.url) !== page) return {};
      if (details.resourceType === "webSocket") return {};
      const method = details.method?.toUpperCase();
      if (method && method !== "GET" && method !== "HEAD") return {};
      return { requestHeaders: withNoCacheRequestHeaders(details.requestHeaders) };
    },

    headersReceived(details: DevViteHeadersReceivedDetails): { cancel?: boolean } {
      if (originOf(details.url) !== page) return {};
      const id = responseHeader(details.responseHeaders, "x-superhive-vite");
      const main = details.resourceType === "mainFrame";
      if (main || id !== renderer?.viteId) renderer = readRenderer();
      return {
        cancel:
          !renderer ||
          renderer.origin !== page ||
          id !== renderer.viteId ||
          (main &&
            details.webContentsId === mainWebContentsId &&
            new URL(details.url).pathname !== "/"),
      };
    },
  };
}

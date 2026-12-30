import { describe, expect, it, vi } from "vitest";
import {
  createDevViteGuard,
  responseHeader,
  withNoCacheRequestHeaders,
  type DevViteRenderer,
} from "./dev-vite-guard.js";

describe("withNoCacheRequestHeaders", () => {
  it("strips existing cache headers case-insensitively and adds no-cache", () => {
    const input = {
      Accept: "*/*",
      "cache-control": "max-age=3600",
      "Cache-Control": "public",
      pragma: "public",
      "User-Agent": "Electron",
    };
    const result = withNoCacheRequestHeaders(input);
    expect(result).toEqual({
      Accept: "*/*",
      "User-Agent": "Electron",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    });
    // 不原地修改调用方传入的头对象
    expect(input["cache-control"]).toBe("max-age=3600");
  });
});

describe("responseHeader", () => {
  it("matches response header names case-insensitively", () => {
    expect(responseHeader({ "X-SuperHive-Vite": ["v1"] }, "x-superhive-vite")).toBe("v1");
    expect(responseHeader({ "x-superhive-vite": ["v2"] }, "X-SuperHive-Vite")).toBe("v2");
    expect(responseHeader({ "X-SUPERHIVE-VITE": ["v3"] }, "x-superhive-vite")).toBe("v3");
    expect(responseHeader({ "X-SuperHive-Vite": [] }, "x-superhive-vite")).toBeUndefined();
    expect(responseHeader(undefined, "x-superhive-vite")).toBeUndefined();
  });
});

describe("createDevViteGuard", () => {
  const page = "http://127.0.0.1:5188";

  it("forces cache bypass only on GET/HEAD HTTP requests to the Vite origin", () => {
    const guard = createDevViteGuard({
      page,
      mainWebContentsId: 10,
      initialRenderer: { origin: page, viteId: "v1" },
      readRenderer: () => ({ origin: page, viteId: "v1" }),
    });

    expect(
      guard.beforeSendHeaders({
        url: `${page}/node_modules/.vite/deps/react.js?v=abc`,
        method: "GET",
        resourceType: "script",
        requestHeaders: { Accept: "*/*" },
      }),
    ).toEqual({
      requestHeaders: { Accept: "*/*", "Cache-Control": "no-cache", Pragma: "no-cache" },
    });

    expect(
      guard.beforeSendHeaders({
        url: `${page}/`,
        method: "head",
        resourceType: "mainFrame",
        requestHeaders: { "cache-control": "max-age=0" },
      }),
    ).toEqual({
      requestHeaders: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    });

    // POST（例如开发插件接口）、WebSocket 与其他来源（如 Hive Server 8787）均不改写
    expect(
      guard.beforeSendHeaders({
        url: `${page}/__ai-ins/apply`,
        method: "POST",
        resourceType: "xhr",
        requestHeaders: { "Content-Type": "application/json" },
      }),
    ).toEqual({});
    expect(
      guard.beforeSendHeaders({
        url: `${page}/`,
        method: "GET",
        resourceType: "webSocket",
        requestHeaders: { Upgrade: "websocket" },
      }),
    ).toEqual({});
    expect(
      guard.beforeSendHeaders({
        url: "http://127.0.0.1:8787/api/meta",
        method: "GET",
        resourceType: "xhr",
        requestHeaders: { Accept: "application/json" },
      }),
    ).toEqual({});
  });

  it("re-reads marker on viteId rotation and cancels hijacked or invalid responses", () => {
    let current: DevViteRenderer | undefined = { origin: page, viteId: "v1" };
    const readRenderer = vi.fn(() => current);
    const guard = createDevViteGuard({
      page,
      mainWebContentsId: 10,
      initialRenderer: current,
      readRenderer,
    });

    // 同代静态资源直接放行，不重复读盘
    expect(
      guard.headersReceived({
        url: `${page}/node_modules/.vite/deps/react.js?v=abc`,
        resourceType: "script",
        webContentsId: 10,
        responseHeaders: { "X-SuperHive-Vite": ["v1"] },
      }),
    ).toEqual({ cancel: false });
    expect(readRenderer).not.toHaveBeenCalled();

    // supervisor 换代重启 Vite 后，新 viteId 触发重读标记并放行
    current = { origin: page, viteId: "v2" };
    expect(
      guard.headersReceived({
        url: `${page}/`,
        resourceType: "mainFrame",
        webContentsId: 10,
        responseHeaders: { "x-superhive-vite": ["v2"] },
      }),
    ).toEqual({ cancel: false });
    expect(readRenderer).toHaveBeenCalledTimes(1);

    // 旧代 viteId（或伪造 / 缺失头）一律拦截
    expect(
      guard.headersReceived({
        url: `${page}/node_modules/.vite/deps/react.js?v=abc`,
        resourceType: "script",
        webContentsId: 10,
        responseHeaders: { "X-SuperHive-Vite": ["v1"] },
      }),
    ).toEqual({ cancel: true });
    expect(
      guard.headersReceived({
        url: `${page}/node_modules/.vite/deps/react.js?v=abc`,
        resourceType: "script",
        webContentsId: 10,
        responseHeaders: {},
      }),
    ).toEqual({ cancel: true });

    // 主窗口顶层导航只允许 /，防止打开 /@fs 等路径获得桌面 preload 权限
    expect(
      guard.headersReceived({
        url: `${page}/@fs/etc/passwd`,
        resourceType: "mainFrame",
        webContentsId: 10,
        responseHeaders: { "X-SuperHive-Vite": ["v2"] },
      }),
    ).toEqual({ cancel: true });

    // 同一来源的弹窗仍校验 viteId，不受主窗口 / 路径限制
    expect(
      guard.headersReceived({
        url: `${page}/preview`,
        resourceType: "mainFrame",
        webContentsId: 99,
        responseHeaders: { "X-SuperHive-Vite": ["v2"] },
      }),
    ).toEqual({ cancel: false });

    // supervisor 标记失效（端口可能被别的服务接管）时拒绝放行
    current = undefined;
    expect(
      guard.headersReceived({
        url: `${page}/`,
        resourceType: "mainFrame",
        webContentsId: 10,
        responseHeaders: { "X-SuperHive-Vite": ["v2"] },
      }),
    ).toEqual({ cancel: true });

    // 其他来源（Hive Server 8787）不拦截
    expect(
      guard.headersReceived({
        url: "http://127.0.0.1:8787/api/meta",
        resourceType: "xhr",
        webContentsId: 10,
        responseHeaders: {},
      }),
    ).toEqual({});
  });
});

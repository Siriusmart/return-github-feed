import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_SECRET_FILENAME,
  localBrowserUrl,
  openBrowser,
  openService,
  savedStartArgs,
} from "./service.js";

describe("openBrowser", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("stays quiet without a desktop or when the user opted out", () => {
    const url = "http://127.0.0.1:8787";
    expect(openBrowser(url, { CI: "1" })).toBe(false);
    expect(openBrowser(url, { BROWSER: "none" })).toBe(false);
    expect(openBrowser(url, { HIVE_NO_OPEN: "1" })).toBe(false);
    if (process.platform === "linux") expect(openBrowser(url, {})).toBe(false);
  });

  it("appends #local=<secret> from local-secret when present, and omits it when missing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-service-open-"));
    dirs.push(dir);
    expect(localBrowserUrl("http://127.0.0.1:8787", dir)).toBe("http://127.0.0.1:8787");
    writeFileSync(path.join(dir, LOCAL_SECRET_FILENAME), "abcd1234\n", { mode: 0o600 });
    expect(localBrowserUrl("http://127.0.0.1:8787", dir)).toBe(
      "http://127.0.0.1:8787/#local=abcd1234",
    );
  });

  it("preserves --trust-loopback in savedStartArgs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-service-args-"));
    dirs.push(dir);
    writeFileSync(
      path.join(dir, "server.json"),
      JSON.stringify({
        pid: process.pid,
        instanceId: "inst-1",
        healthUrl: "http://127.0.0.1:8787/health",
        publicUrl: "http://127.0.0.1:8787",
        dataDir: dir,
        logPath: path.join(dir, "server.log"),
        startedAt: new Date().toISOString(),
        startOptions: { host: "127.0.0.1", port: 8787, trustLoopback: true },
      }),
    );
    expect(savedStartArgs(dir)).toContain("--trust-loopback");
  });
});

describe("openService (hive open)", () => {
  const dirs: string[] = [];
  const servers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of servers.splice(0)) await stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function mockRunningHive() {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-open-cmd-"));
    dirs.push(dir);
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", instanceId: "inst-open" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    writeFileSync(
      path.join(dir, "server.json"),
      JSON.stringify({
        pid: process.pid,
        instanceId: "inst-open",
        healthUrl: `${origin}/health`,
        publicUrl: origin,
        dataDir: dir,
        logPath: path.join(dir, "server.log"),
        startedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(path.join(dir, LOCAL_SECRET_FILENAME), `${"ab".repeat(32)}\n`, { mode: 0o600 });
    return { dir, port, origin, secret: "ab".repeat(32) };
  }

  it("opens running Hive URL with #local=<secret> and supports --print without opening browser", async () => {
    const { dir, port, origin, secret } = await mockRunningHive();
    const expectedUrl = `${origin}/#local=${secret}`;
    const launched: string[] = [];
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });

    // 1. 默认打开浏览器
    await openService(["--data-dir", dir], {
      openBrowser: (url) => {
        launched.push(url);
        return true;
      },
    });
    expect(launched).toEqual([expectedUrl]);

    // 2. 指定匹配端口也可正常打开
    await openService(["--data-dir", dir, "--port", String(port)], {
      openBrowser: (url) => {
        launched.push(url);
        return true;
      },
    });
    expect(launched).toEqual([expectedUrl, expectedUrl]);

    // 3. --print 只打印链接和保密提示，不打开浏览器
    launched.length = 0;
    logs.length = 0;
    await openService(["--data-dir", dir, "--print"], {
      openBrowser: (url) => {
        launched.push(url);
        return true;
      },
    });
    expect(launched).toEqual([]);
    expect(logs.join("\n")).toContain(expectedUrl);
    expect(logs.join("\n")).toContain("请勿发给他人");

    // 4. 指定不匹配的端口时报错拒绝
    await expect(
      openService(["--data-dir", dir, "--port", String(port + 1)], { openBrowser: () => true }),
    ).rejects.toThrow("不一致");

    // 5. 自动打开浏览器失败时打印链接并带上同样警示
    logs.length = 0;
    await openService(["--data-dir", dir], { openBrowser: () => false });
    const fallbackOutput = logs.join("\n");
    expect(fallbackOutput).toContain(expectedUrl);
    expect(fallbackOutput).toContain("等同房主凭证，请勿发给他人");
  });

  it("prompts to run hive start when server is not running", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-open-stopped-"));
    dirs.push(dir);
    await expect(openService(["--data-dir", dir], { openBrowser: () => true })).rejects.toThrow(
      "hive start",
    );
  });
});

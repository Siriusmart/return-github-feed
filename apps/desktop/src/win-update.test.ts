import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertProxyFallback, unreachableProxy } from "../test/update-proxy.js";
import type { InstallPackage } from "./update-check.js";
import type { DownloadFetch, DownloadPolicy } from "./update-download.js";
import { InstallError } from "./update-install.js";
import {
  appendLogLine,
  createWindowsUpdater,
  findReleaseEntry,
  shouldFallBack,
  type SquirrelUpdater,
} from "./win-update.js";

const EXEC = "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.4.7\\SuperHive.exe";
const UPDATE_EXE = "C:\\Users\\me\\AppData\\Local\\SuperHive\\Update.exe";
const FEED = "https://github.com/wangrongding/SuperHive/releases/download/v0.4.8";
const NUPKG = "SuperHive-0.4.8-full.nupkg";
const bytes = new TextEncoder().encode("fake nupkg bytes");
const sha1 = createHash("sha1").update(bytes).digest("hex");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const RELEASES = `\uFEFF${sha1.toUpperCase()} SuperHive-0.4.7-full.nupkg 100\r\n${sha1.toUpperCase()} ${NUPKG} ${bytes.length}\r\n${"0".repeat(40)} SuperHive-0.4.8-delta.nupkg 5\r\n`;

const squirrelPkg: InstallPackage = {
  kind: "squirrel",
  version: "0.4.8",
  feedUrl: FEED,
  releasesUrl: `${FEED}/RELEASES`,
  nupkgUrl: `${FEED}/${NUPKG}`,
  nupkgName: NUPKG,
  size: bytes.length,
  sha256,
};

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

class FakeUpdater extends EventEmitter implements SquirrelUpdater {
  setFeedURL = vi.fn();
  checkForUpdates = vi.fn();
  quitAndInstall = vi.fn();
}

function body(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

/** 假的下载：RELEASES 和 nupkg 各回各的；status 可以按地址改 */
function fakeFetch(
  files: Record<string, Uint8Array | string | number> = {
    [`${FEED}/RELEASES`]: RELEASES,
    [`${FEED}/${NUPKG}`]: bytes,
  },
) {
  const calls: string[] = [];
  const fetch: DownloadFetch = async (url) => {
    calls.push(url);
    const file = files[url];
    if (typeof file === "number")
      return {
        ok: false,
        status: file,
        headers: { get: () => null },
        body: body(new Uint8Array()),
      };
    if (file === undefined)
      return { ok: false, status: 404, headers: { get: () => null }, body: body(new Uint8Array()) };
    const data = typeof file === "string" ? new TextEncoder().encode(file) : file;
    return { ok: true, status: 200, headers: { get: () => null }, body: body(data) };
  };
  return { fetch, calls };
}

/** 测试里的重试：重试两次、几乎不等 */
const FAST: DownloadPolicy = { retryDelaysMs: [1, 1], idleTimeoutMs: 1_000 };

function setup(
  options: {
    installed?: boolean;
    fetch?: ReturnType<typeof fakeFetch>;
    workDir?: string;
    download?: DownloadPolicy;
    beforeRestart?: () => () => void;
  } = {},
) {
  const updater = new FakeUpdater();
  const root = mkdtempSync(path.join(tmpdir(), "win-update-"));
  dirs.push(root);
  const workDir = options.workDir ?? root;
  const exists = vi.fn((file: string) => (options.installed ?? true) && file === UPDATE_EXE);
  const net = options.fetch ?? fakeFetch();
  const log = vi.fn();
  const backend = createWindowsUpdater({
    execPath: EXEC,
    updater: () => updater,
    exists,
    fetch: net.fetch,
    workDir,
    log,
    download: options.download ?? FAST,
    ...(options.beforeRestart ? { beforeRestart: options.beforeRestart } : {}),
  });
  const controller = new AbortController();
  const hooks = {
    progress: vi.fn(),
    verifying: vi.fn(),
    fallback: vi.fn(),
    retrying: vi.fn(),
    signal: controller.signal,
  };
  return { updater, backend, hooks, exists, workDir, controller, net, log };
}

/** 等到 Squirrel 被叫起来第 times 次（第一次是本地目录，第二次是兜底的联网下载） */
async function untilApplying(updater: FakeUpdater, times = 1) {
  await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalledTimes(times));
}

/** 交给 Squirrel 的 feed：本地目录或 Release 的下载目录 */
const feeds = (updater: FakeUpdater) =>
  updater.setFeedURL.mock.calls.map((call) => (call[0] as { url: string }).url);

/** 日志里写了哪几行 */
const logLines = (log: ReturnType<typeof vi.fn>) => log.mock.calls.map((call) => String(call[0]));

describe("findReleaseEntry", () => {
  it("在 RELEASES 里按文件名找那一行，认 BOM、CRLF、写成地址的文件名", () => {
    expect(findReleaseEntry(RELEASES, NUPKG)).toEqual({
      sha1,
      filename: NUPKG,
      size: bytes.length,
    });
    expect(
      findReleaseEntry(`${sha1} https://x.test/a/${NUPKG}?raw=1 12\n`, NUPKG.toLowerCase()),
    ).toEqual({ sha1, filename: NUPKG, size: 12 });
    expect(findReleaseEntry("garbage\n", NUPKG)).toBeUndefined();
  });
});

describe("createWindowsUpdater", () => {
  it("不是用安装包装的（旁边没有 Update.exe）时不可用", async () => {
    const { backend, hooks, updater, net } = setup({ installed: false });
    expect(backend.unavailableReason()).toBe("not-installed");
    await expect(backend.prepare(squirrelPkg, hooks)).rejects.toMatchObject({
      reason: "not-installed",
    });
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(net.calls).toEqual([]);
  });

  it("自己下载 RELEASES 和 nupkg、核对 sha1 / sha256，再让 Squirrel 从本地目录装", async () => {
    const { backend, hooks, updater, workDir, net } = setup();
    expect(backend.unavailableReason()).toBeUndefined();
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(net.calls).toEqual([`${FEED}/RELEASES`, `${FEED}/${NUPKG}`]);
    expect(hooks.progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
    // Squirrel 在装时不能中断
    expect(hooks.verifying).toHaveBeenCalledWith({ cancelable: false });
    const feed = updater.setFeedURL.mock.calls[0]![0].url as string;
    expect(path.dirname(feed)).toBe(workDir);
    // 本地目录里只有这个完整包，RELEASES 只留它那一行
    expect(readdirSync(feed).sort()).toEqual([NUPKG, "RELEASES"].sort());
    expect(readFileSync(path.join(feed, "RELEASES"), "utf8")).toBe(
      `${sha1.toUpperCase()} ${NUPKG} ${bytes.length}\n`,
    );
    expect(readFileSync(path.join(feed, NUPKG))).toEqual(Buffer.from(bytes));
    updater.emit("update-available");
    updater.emit("update-downloaded", {}, "notes", "0.4.8");
    await expect(done).resolves.toBeUndefined();
    expect(hooks.fallback).not.toHaveBeenCalled();
    expect(feeds(updater)).toHaveLength(1);
    // 装完本地的下载就删掉；只剩那个兜底的 error 监听
    expect(existsSync(feed)).toBe(false);
    expect(updater.listenerCount("error")).toBe(1);
    expect(updater.listenerCount("update-downloaded")).toBe(0);
    expect(() => updater.emit("error", new Error("later"))).not.toThrow();
  });

  it("下载中取消：停下来、删掉下了一半的文件，不叫 Squirrel", async () => {
    const fetch: DownloadFetch = async (url, init) => {
      if (url.endsWith("/RELEASES"))
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: body(new TextEncoder().encode(RELEASES)),
        };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(bytes.subarray(0, 4));
            init.signal?.addEventListener("abort", () => stream.error(new Error("aborted")));
          },
        }),
      };
    };
    const { backend, hooks, updater, workDir, controller } = setup({
      fetch: { fetch, calls: [] },
    });
    hooks.progress.mockImplementation(() => controller.abort());
    await expect(backend.prepare(squirrelPkg, hooks)).rejects.toMatchObject({ reason: "canceled" });
    // 人不要了：也不退回 Squirrel 联网下载
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(hooks.fallback).not.toHaveBeenCalled();
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("出错的同时点了取消：按取消算，不退回", async () => {
    const controller = new AbortController();
    const fetch: DownloadFetch = async () => {
      controller.abort();
      return { ok: false, status: 503, headers: { get: () => null }, body: null };
    };
    const { backend, hooks, updater } = setup({ fetch: { fetch, calls: [] } });
    await expect(
      backend.prepare(squirrelPkg, { ...hooks, signal: controller.signal }),
    ).rejects.toMatchObject({ reason: "canceled" });
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(hooks.fallback).not.toHaveBeenCalled();
  });

  it("sha1 / sha256 不对、RELEASES 里的大小和 Release 上的对不上：按校验失败，不交给 Squirrel、不退回", async () => {
    const size = setup();
    await expect(
      size.backend.prepare({ ...squirrelPkg, size: bytes.length + 1 }, size.hooks),
    ).rejects.toMatchObject({ reason: "checksum" });
    const corrupt = setup({
      fetch: fakeFetch({
        [`${FEED}/RELEASES`]: `${"1".repeat(40)} ${NUPKG} ${bytes.length}\n`,
        [`${FEED}/${NUPKG}`]: bytes,
      }),
    });
    await expect(corrupt.backend.prepare(squirrelPkg, corrupt.hooks)).rejects.toMatchObject({
      reason: "checksum",
    });
    const sha = setup();
    await expect(
      sha.backend.prepare({ ...squirrelPkg, sha256: "f".repeat(64) }, sha.hooks),
    ).rejects.toMatchObject({ reason: "checksum" });
    for (const item of [size, corrupt, sha]) {
      expect(item.updater.setFeedURL).not.toHaveBeenCalled();
      expect(item.hooks.fallback).not.toHaveBeenCalled();
      expect(readdirSync(item.workDir)).toEqual([]);
    }
  });

  it("下载出错：退回 Squirrel 联网下载（feed 是 Release 的下载目录），界面和日志都写明", async () => {
    const { backend, hooks, updater, log, net } = setup({
      fetch: fakeFetch({ [`${FEED}/RELEASES`]: 503 }),
    });
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    // 503 是服务器一时出问题：先重试两次，都不行再退回
    expect(net.calls).toEqual(Array(3).fill(`${FEED}/RELEASES`));
    expect(hooks.retrying).toHaveBeenCalledTimes(2);
    expect(hooks.fallback).toHaveBeenCalledTimes(1);
    expect(feeds(updater)).toEqual([FEED]);
    const lines = logLines(log);
    expect(lines[0]).toContain("RELEASES 下载断了（HTTP 503）");
    expect(lines[1]).toContain("第 2 次重试");
    expect(lines[2]).toContain("network: HTTP 503");
    expect(lines[2]).toContain("改用系统自带的下载方式");
    expect(lines[2]).toContain("只认系统代理");
    expect(lines[2]).toContain(FEED);
    updater.emit("update-available");
    updater.emit("update-downloaded", {}, "notes", "0.4.8");
    await expect(done).resolves.toBeUndefined();
    expect(logLines(log).at(-1)).toContain("已改用系统自带的下载方式装好 0.4.8");
    expect(updater.listenerCount("update-downloaded")).toBe(0);
  });

  it("nupkg 一直下到一半就断：用 Range 接着下，重试用完才退回系统自带的下载方式", async () => {
    // 真的本机 HTTP 服务器：RELEASES 正常给，nupkg 每次只给几个字节就断开连接
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      if (req.url === "/RELEASES") return res.end(RELEASES);
      seen.push(req.headers.range);
      const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
      res.writeHead(start ? 206 : 200, {
        "Content-Length": bytes.length - start,
        ...(start ? { "Content-Range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` } : {}),
      });
      res.write(bytes.subarray(start, start + 4));
      setTimeout(() => res.socket?.destroy(), 30);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { backend, hooks, updater, log } = setup({
        fetch: {
          calls: [],
          fetch: async (url, init) =>
            fetch(url, {
              ...(init.signal ? { signal: init.signal } : {}),
              ...(init.headers ? { headers: init.headers } : {}),
            }),
        },
      });
      const done = backend.prepare(
        { ...squirrelPkg, releasesUrl: `${base}/RELEASES`, nupkgUrl: `${base}/${NUPKG}` },
        hooks,
      );
      await untilApplying(updater);
      // 第一次 + 重试两次，每次从已下的位置接着要
      expect(seen).toEqual([undefined, "bytes=4-", "bytes=8-"]);
      expect(hooks.retrying).toHaveBeenCalledTimes(2);
      expect(hooks.fallback).toHaveBeenCalledTimes(1);
      expect(feeds(updater)).toEqual([FEED]);
      const lines = logLines(log);
      expect(lines[0]).toContain(`${NUPKG} 下载断了`);
      expect(lines[0]).toContain("用 Range 接着下");
      expect(lines[2]).toContain("改用系统自带的下载方式");
      updater.emit("update-downloaded");
      await expect(done).resolves.toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("系统兜底预检只接受指定的代理失败，不能把清单错误或直连当成通过", async () => {
    const run = async (response: number | string) => {
      const { backend, hooks, updater, log } = setup({
        fetch: fakeFetch({ [`${FEED}/RELEASES`]: response }),
      });
      const done = backend.prepare(squirrelPkg, hooks);
      await untilApplying(updater);
      updater.emit("update-downloaded");
      await done;
      return logLines(log).join("\r\n");
    };
    const manual = `update network: manual ${unreachableProxy}\n`;
    const proxy = await run(407);
    const bad = await run("missing package");
    expect(() => assertProxyFallback(manual + proxy, "0.4.8")).not.toThrow();
    expect(() => assertProxyFallback(manual + bad, "0.4.8")).toThrow("首次失败原因");
    expect(() => assertProxyFallback(manual + "update network: direct\n" + proxy, "0.4.8")).toThrow(
      "测试代理",
    );
    expect(() => assertProxyFallback(manual + proxy, "0.4.9")).toThrow("目标版本");
  });

  it("兜底也没成功：报自己下载那次的原因（连不上代理），日志里两次都记下", async () => {
    const { backend, hooks, updater, log } = setup({
      fetch: fakeFetch({ [`${FEED}/RELEASES`]: RELEASES, [`${FEED}/${NUPKG}`]: 407 }),
    });
    const failing = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(feeds(updater)).toEqual([FEED]);
    updater.emit("error", new Error("Command failed: 4294967295\nSystem.Net.WebException"));
    await expect(failing).rejects.toMatchObject({ reason: "proxy" });
    const lines = logLines(log);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("proxy: HTTP 407");
    expect(lines[1]).toContain("系统自带的下载方式也没成功");
    expect(lines[1]).toContain("network: Command failed: 4294967295 System.Net.WebException");
    expect(updater.listenerCount("error")).toBe(1);
  });

  it("从本地目录装不上（Squirrel 报错）：退回联网下载，装好就算成功", async () => {
    const { backend, hooks, updater, workDir } = setup();
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(hooks.verifying).toHaveBeenCalledWith({ cancelable: false });
    updater.emit("error", new Error("Couldn't read local RELEASES"));
    await untilApplying(updater, 2);
    expect(hooks.fallback).toHaveBeenCalledTimes(1);
    const [local, remote] = feeds(updater);
    expect(path.dirname(local!)).toBe(workDir);
    expect(remote).toBe(FEED);
    // 本地那份下载已经删了
    expect(existsSync(local!)).toBe(false);
    updater.emit("update-downloaded", {}, "notes", "0.4.8");
    await expect(done).resolves.toBeUndefined();
  });

  it("本地目录说没有更新、联网也说没有：按更新包不对失败", async () => {
    const { backend, hooks, updater } = setup();
    const stale = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    updater.emit("update-not-available");
    await untilApplying(updater, 2);
    updater.emit("update-not-available");
    await expect(stale).rejects.toMatchObject({ reason: "bad-package" });
    expect(hooks.fallback).toHaveBeenCalledTimes(1);
  });

  it("RELEASES 里找不到这个包（可能是没认出写法）：交给 Squirrel 自己读 RELEASES", async () => {
    const { backend, hooks, updater, net } = setup({
      fetch: fakeFetch({ [`${FEED}/RELEASES`]: `${sha1} Other-1.0.0-full.nupkg 3\n` }),
    });
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(net.calls).toEqual([`${FEED}/RELEASES`]);
    expect(feeds(updater)).toEqual([FEED]);
    updater.emit("update-downloaded");
    await expect(done).resolves.toBeUndefined();
  });

  it("setFeedURL 不接本地路径（抛错）：退回联网下载；两次都抛也不会挂住", async () => {
    const first = setup();
    first.updater.setFeedURL.mockImplementationOnce(() => {
      throw new Error("bad url");
    });
    const done = first.backend.prepare(squirrelPkg, first.hooks);
    await untilApplying(first.updater);
    expect(feeds(first.updater)).toHaveLength(2);
    expect(feeds(first.updater)[1]).toBe(FEED);
    first.updater.emit("update-downloaded");
    await expect(done).resolves.toBeUndefined();

    const second = setup();
    second.updater.setFeedURL.mockImplementation(() => {
      throw new Error("bad url");
    });
    await expect(second.backend.prepare(squirrelPkg, second.hooks)).rejects.toMatchObject({
      reason: "unknown",
    });
    expect(second.hooks.fallback).toHaveBeenCalledTimes(1);
    expect(second.updater.listenerCount("error")).toBe(1);
  });

  it("临时目录建不起来（磁盘、权限问题）：也退回联网下载", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "win-update-file-"));
    dirs.push(root);
    const blocker = path.join(root, "not-a-dir");
    writeFileSync(blocker, "x");
    const { backend, hooks, updater, log } = setup({ workDir: blocker });
    const done = backend.prepare(squirrelPkg, hooks);
    await untilApplying(updater);
    expect(feeds(updater)).toEqual([FEED]);
    expect(logLines(log)[0]).toContain("unknown");
    updater.emit("update-downloaded");
    await expect(done).resolves.toBeUndefined();
  });

  it("不是 Squirrel 的包不接", async () => {
    const { backend, hooks } = setup();
    await expect(
      backend.prepare({ kind: "mac-zip", version: "1.0.0", url: "x", size: 1, sha256: "a" }, hooks),
    ).rejects.toMatchObject({ reason: "no-package" });
  });

  it("重启以更新走 quitAndInstall（之前先标成为了更新退出）；正常退出什么都不用做；启动时清掉上次没装完的下载", () => {
    const order: string[] = [];
    const { backend, updater, workDir } = setup({
      beforeRestart: () => {
        order.push("mark");
        return () => order.push("undo");
      },
    });
    updater.quitAndInstall.mockImplementation(() => order.push("quitAndInstall"));
    backend.applyOnQuit();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    backend.restartNow();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["mark", "quitAndInstall"]);
    // quitAndInstall 当场出错：撤回标记，关窗口还是缩到托盘
    updater.quitAndInstall.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => backend.restartNow()).toThrow("boom");
    expect(order).toEqual(["mark", "quitAndInstall", "mark", "undo"]);
    backend.cleanup?.();
    expect(existsSync(workDir)).toBe(false);
  });
});

describe("shouldFallBack", () => {
  it("取消、校验对不上、本来就不能更新的不退回，别的都退回", () => {
    for (const reason of ["canceled", "checksum", "no-package", "not-installed"] as const)
      expect(shouldFallBack(new InstallError(reason))).toBe(false);
    for (const reason of ["network", "proxy", "bad-package", "unknown"] as const)
      expect(shouldFallBack(new InstallError(reason))).toBe(true);
    expect(shouldFallBack(new Error("boom"))).toBe(true);
  });
});

describe("appendLogLine", () => {
  it("每行带时间追加；超过上限从头写；目录不存在时先建", () => {
    const root = mkdtempSync(path.join(tmpdir(), "win-update-log-"));
    dirs.push(root);
    const file = path.join(root, "updates", "install.log");
    const at = new Date("2026-12-01T08:00:00Z");
    appendLogLine(file, "第一行", at);
    appendLogLine(file, "第二行", at);
    expect(readFileSync(file, "utf8")).toBe(
      "2026-12-01T08:00:00.000Z 第一行\n2026-12-01T08:00:00.000Z 第二行\n",
    );
    writeFileSync(file, "x".repeat(600 * 1024));
    appendLogLine(file, "重新开始", at);
    expect(readFileSync(file, "utf8")).toBe("2026-12-01T08:00:00.000Z 重新开始\n");
    expect(statSync(file).size).toBeLessThan(100);
    // 写不进去（路径是个目录）也不抛
    expect(() => appendLogLine(root, "x")).not.toThrow();
  });
});

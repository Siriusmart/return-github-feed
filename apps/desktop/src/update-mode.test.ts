import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RestartWait } from "./ipc-contract.js";
import type { InstallPackage, UpdateInfo } from "./update-check.js";
import {
  InstallError,
  UpdateInstaller,
  type InstallBackend,
  type InstallFailure,
} from "./update-install.js";
import {
  DEFAULT_UPDATE_MODE,
  isUpdateMode,
  loadUpdatePrefs,
  saveUpdatePrefs,
  UpdateCoordinator,
  type StoredUpdatePrefs,
  type UpdateCheckerLike,
} from "./update-mode.js";

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "superhive-update-mode-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const makeInfo = (version = "0.9.14"): UpdateInfo => ({
  version,
  currentVersion: "0.9.13",
  publishedAt: "2026-12-26T00:00:00Z",
  notes: ["支持自动更新模式 / Auto-update modes"],
  assetName: `SuperHive-${version}-arm64.dmg`,
  assetSize: 150_000_000,
});

const makePkg = (version = "0.9.14"): InstallPackage => ({
  kind: "mac-zip",
  version,
  url: `https://github.com/wangrongding/SuperHive/releases/download/v${version}/SuperHive-darwin-arm64-${version}.zip`,
  size: 130_000_000,
  sha256: "a".repeat(64),
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(
  options: {
    enabled?: boolean;
    disabledReason?: "dev" | "disabled";
    initialPrefs?: StoredUpdatePrefs;
    initialInfo?: UpdateInfo | null;
    pkgAvailable?: boolean;
    unavailableReason?: InstallFailure;
    stale?: boolean;
    nextCheckMs?: number;
    restartWait?: RestartWait;
  } = {},
) {
  let prefs: StoredUpdatePrefs = options.initialPrefs
    ? { mode: options.initialPrefs.mode, autoSkipped: [...options.initialPrefs.autoSkipped] }
    : { mode: DEFAULT_UPDATE_MODE, autoSkipped: [] };
  let currentInfo: UpdateInfo | null = options.initialInfo ?? null;
  let pkgAvailable = options.pkgAvailable ?? true;
  let unavailableReason: InstallFailure | undefined = options.unavailableReason;
  let stale = options.stale ?? true;
  let nextCheckMs = options.nextCheckMs ?? 6 * 60 * 60 * 1000;
  let restartWait: RestartWait | undefined = options.restartWait;
  let checkBehavior: () => Promise<UpdateInfo | null> = async () => {
    stale = false;
    return currentInfo;
  };

  const pending: ReturnType<typeof deferred>[] = [];
  let latestHooks: Parameters<InstallBackend["prepare"]>[1] | undefined;
  const backend: InstallBackend = {
    unavailableReason: vi.fn(() => unavailableReason),
    prepare: vi.fn((_pkg, hooks) => {
      latestHooks = hooks;
      const d = deferred();
      pending.push(d);
      return d.promise;
    }),
    restartNow: vi.fn(),
    applyOnQuit: vi.fn(),
    cleanup: vi.fn(),
  };

  const onUpdateChange = vi.fn();
  const onSettingsChange = vi.fn();
  const logs: string[] = [];

  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const setTimer = vi.fn((fn: () => void, ms: number) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  });
  const clearTimer = vi.fn((handle: unknown) => {
    timers.delete(handle as number);
  });

  const checker: UpdateCheckerLike = {
    current: () => currentInfo,
    check: vi.fn(async () => checkBehavior()),
    checkNow: vi.fn(async () => checkBehavior()),
    isStale: () => stale,
    msUntilNextCheck: () => (stale ? 0 : nextCheckMs),
    dismiss: vi.fn((version: unknown) => {
      if (!currentInfo || currentInfo.version !== version) return false;
      currentInfo = null;
      return true;
    }),
    installPackage: () => (currentInfo && pkgAvailable ? makePkg(currentInfo.version) : undefined),
    urlFor: vi.fn((target: unknown) =>
      currentInfo && (target === "download" || target === "release")
        ? `https://github.com/wangrongding/SuperHive/releases/tag/v${currentInfo.version}`
        : undefined,
    ),
    lastCheckFailed: false,
    lastFailure: undefined,
  };

  const coordinatorRef: { current?: UpdateCoordinator } = {};
  const installer = new UpdateInstaller({
    backend,
    onStateChange: (version, state) =>
      coordinatorRef.current?.onInstallerStateChange(version, state),
    onChange: () => onUpdateChange(),
  });

  const savePrefs = vi.fn((next: StoredUpdatePrefs) => {
    prefs = { mode: next.mode, autoSkipped: [...next.autoSkipped] };
  });

  const coordinator = new UpdateCoordinator({
    enabled: options.enabled ?? true,
    ...(options.disabledReason ? { disabledReason: options.disabledReason } : {}),
    checker: () => checker,
    installer: () => installer,
    installUnavailableReason: () => unavailableReason,
    restartWait: () => restartWait,
    loadPrefs: () => prefs,
    savePrefs,
    onUpdateChange,
    onSettingsChange,
    log: (line) => logs.push(line),
    firstCheckDelayMs: 20_000,
    retryIntervalMs: 60 * 60 * 1000,
    setTimer,
    clearTimer,
  });
  coordinatorRef.current = coordinator;

  const fireNextTimer = async () => {
    const first = [...timers.entries()][0];
    if (!first) return false;
    timers.delete(first[0]);
    first[1].fn();
    await flush();
    return true;
  };

  return {
    coordinator,
    checker,
    installer,
    backend,
    pending,
    timers,
    logs,
    onUpdateChange,
    onSettingsChange,
    savePrefs,
    getPrefs: () => prefs,
    hooks: () => latestHooks!,
    setInfo: (next: UpdateInfo | null) => {
      currentInfo = next;
    },
    setPkgAvailable: (next: boolean) => {
      pkgAvailable = next;
    },
    setUnavailableReason: (next: InstallFailure | undefined) => {
      unavailableReason = next;
    },
    setStale: (next: boolean) => {
      stale = next;
    },
    setNextCheckMs: (ms: number) => {
      nextCheckMs = ms;
    },
    setRestartWait: (wait: RestartWait | undefined) => {
      restartWait = wait;
    },
    setCheckBehavior: (fn: () => Promise<UpdateInfo | null>) => {
      checkBehavior = fn;
    },
    fireNextTimer,
  };
}

describe("loadUpdatePrefs / saveUpdatePrefs", () => {
  it("文件不存在或损坏时回退默认值 auto，非法字段和非法版本号一律忽略", () => {
    const dir = tempDir();
    const file = path.join(dir, "desktop-update-mode.json");
    expect(loadUpdatePrefs(file)).toEqual({ mode: "auto", autoSkipped: [] });

    writeFileSync(file, "{bad json");
    expect(loadUpdatePrefs(file)).toEqual({ mode: "auto", autoSkipped: [] });

    writeFileSync(
      file,
      JSON.stringify({
        mode: "bogus",
        autoSkipped: ["0.9.14", "not-a-version", "0.9.14", 123, "0.9.15"],
      }),
    );
    expect(loadUpdatePrefs(file)).toEqual({
      mode: "auto",
      autoSkipped: ["0.9.14", "0.9.15"],
    });
  });

  it("保存后能原子读回，并保留最新 20 个跳过的版本", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "desktop-update-mode.json");
    const versions = Array.from({ length: 25 }, (_, i) => `0.9.${i + 1}`);
    saveUpdatePrefs(file, { mode: "prompt", autoSkipped: versions });
    const loaded = loadUpdatePrefs(file);
    expect(loaded.mode).toBe("prompt");
    expect(loaded.autoSkipped).toHaveLength(20);
    expect(loaded.autoSkipped[0]).toBe("0.9.6");
    expect(loaded.autoSkipped.at(-1)).toBe("0.9.25");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(loaded);
  });

  it("isUpdateMode 只认白名单里的三档", () => {
    expect(isUpdateMode("auto")).toBe(true);
    expect(isUpdateMode("prompt")).toBe(true);
    expect(isUpdateMode("off")).toBe(true);
    expect(isUpdateMode("default")).toBe(false);
    expect(isUpdateMode("")).toBe(false);
    expect(isUpdateMode(null)).toBe(false);
  });
});

describe("UpdateCoordinator", () => {
  it("默认模式是 auto：定时检查发现可安装新版时静默触发后台下载，完成后进入 ready", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14") });
    expect(ctx.coordinator.settings()).toEqual({
      supported: true,
      mode: "auto",
      canAutoDownload: true,
    });
    ctx.coordinator.start();
    expect(ctx.timers.size).toBe(1);
    await ctx.fireNextTimer();
    expect(ctx.checker.check).toHaveBeenCalledTimes(1);
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    expect(ctx.coordinator.snapshot()?.install.state).toMatchObject({
      phase: "downloading",
      auto: true,
    });
    ctx.pending[0]!.resolve();
    await flush();
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({ phase: "ready", auto: true });
    // 已就绪后再到 6 小时也不重复下
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
  });

  it("prompt 模式只检查提示，不自动下载", async () => {
    const ctx = setup({
      initialPrefs: { mode: "prompt", autoSkipped: [] },
      initialInfo: makeInfo("0.9.14"),
    });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.checker.check).toHaveBeenCalledTimes(1);
    expect(ctx.backend.prepare).not.toHaveBeenCalled();
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({ phase: "idle" });
  });

  it("off 模式启动不安排定时检查、隐藏被动缓存；手动检查仍可用且允许手动下载", async () => {
    const ctx = setup({
      initialPrefs: { mode: "off", autoSkipped: [] },
      initialInfo: makeInfo("0.9.14"),
    });
    ctx.coordinator.start();
    expect(ctx.timers.size).toBe(0);
    expect(ctx.coordinator.snapshot()).toBeNull();
    expect(ctx.coordinator.urlFor("download")).toBeUndefined();
    expect(ctx.coordinator.startManualInstall("0.9.14")).toBe(false);

    // 手动点「检查更新」：照常检查并展示新版，但不自动开下
    await ctx.coordinator.checkNow();
    expect(ctx.checker.checkNow).toHaveBeenCalledTimes(1);
    expect(ctx.backend.prepare).not.toHaveBeenCalled();
    expect(ctx.coordinator.snapshot()?.version).toBe("0.9.14");
    expect(ctx.coordinator.urlFor("download")).toBeTruthy();

    // 手动点「下载并更新」：按手动流程走（不带 auto）
    expect(ctx.coordinator.startManualInstall("0.9.14")).toBe(true);
    expect(ctx.coordinator.snapshot()?.install.state).toMatchObject({ phase: "downloading" });
    expect(ctx.coordinator.snapshot()?.install.state).not.toHaveProperty("auto");
  });

  it("只读位置 / App Translocation / 无安装包时不触发后台下载，并在 settings 写明原因", async () => {
    const ctx = setup({
      initialInfo: makeInfo("0.9.14"),
      unavailableReason: "translocated",
    });
    expect(ctx.coordinator.settings()).toEqual({
      supported: true,
      mode: "auto",
      canAutoDownload: false,
      autoDownloadReason: "translocated",
    });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).not.toHaveBeenCalled();
    expect(ctx.coordinator.snapshot()?.install).toMatchObject({
      available: false,
      reason: "translocated",
      state: { phase: "idle" },
    });
  });

  it("后台自动下载失败后本轮不再循环重试；包损坏（checksum/bad-package）持久化跳过；发新版后照常自动下", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14") });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    ctx.pending[0]!.reject(new InstallError("network"));
    await flush();
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({
      phase: "failed",
      reason: "network",
      auto: true,
    });
    // 网络故障不落盘跳过（重启可再试），但本轮 6 小时检查不再重试
    expect(ctx.getPrefs().autoSkipped).toEqual([]);
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);

    // 新版本 0.9.15 发布：照常后台下载；若校验失败则持久化跳过
    ctx.setInfo(makeInfo("0.9.15"));
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(2);
    ctx.pending[1]!.reject(new InstallError("checksum"));
    await flush();
    expect(ctx.getPrefs().autoSkipped).toEqual(["0.9.15"]);
    // 即使重新切到 auto 也不再自动下坏包 0.9.15，但手动点「重试」仍允许
    ctx.coordinator.setMode("prompt");
    ctx.coordinator.setMode("auto");
    await flush();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(2);
    expect(ctx.coordinator.startManualInstall("0.9.15")).toBe(true);
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(3);
  });

  it("用户取消下载后持久化跳过该版，不再对该版自动下载；发新版后恢复自动下载", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14") });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    expect(ctx.coordinator.cancelInstall()).toBe(true);
    expect(ctx.getPrefs().autoSkipped).toEqual(["0.9.14"]);
    ctx.pending[0]!.reject(new InstallError("canceled"));
    await flush();

    // 下次定时检查、甚至切模式再切回 auto 都不再自动下载 0.9.14
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    ctx.coordinator.setMode("prompt");
    ctx.coordinator.setMode("auto");
    await flush();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);

    // 但用户手动点「下载并更新」照常可以下
    expect(ctx.coordinator.startManualInstall("0.9.14")).toBe(true);
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(2);
    expect(ctx.coordinator.snapshot()?.install.state).not.toHaveProperty("auto");
    ctx.pending[1]!.reject(new InstallError("network"));
    await flush();

    // 发布 0.9.15 后自动下载恢复
    ctx.setInfo(makeInfo("0.9.15"));
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(3);
    expect(ctx.coordinator.snapshot()?.install.state).toMatchObject({ auto: true });
  });

  it("实时切模式：auto → prompt 优雅取消后台下载（不记跳过），再切回 auto 继续自动下载", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14"), stale: false });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    expect(ctx.hooks().signal.aborted).toBe(false);

    const next = ctx.coordinator.setMode("prompt");
    expect(next.mode).toBe("prompt");
    expect(ctx.hooks().signal.aborted).toBe(true);
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({ phase: "idle" });
    expect(ctx.getPrefs().autoSkipped).toEqual([]);
    ctx.pending[0]!.reject(new InstallError("canceled"));
    await flush();

    // 切回 auto：立刻恢复静默下载
    ctx.coordinator.setMode("auto");
    await flush();
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(2);
    expect(ctx.coordinator.snapshot()?.install.state).toMatchObject({
      phase: "downloading",
      auto: true,
    });
  });

  it("切到 off 时停掉定时器、取消后台下载、清后台失败态、隐藏被动提示，但保留已就绪和手动下载", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14"), stale: false });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.timers.size).toBe(1);
    // 后台下载中切 off：取消下载、清空定时器、隐藏快照
    ctx.coordinator.setMode("off");
    expect(ctx.timers.size).toBe(0);
    expect(ctx.hooks().signal.aborted).toBe(true);
    expect(ctx.coordinator.snapshot()).toBeNull();
    ctx.pending[0]!.reject(new InstallError("canceled"));
    await flush();

    // 切回 prompt：重新显示缓存的新版并恢复定时器
    ctx.coordinator.setMode("prompt");
    expect(ctx.coordinator.snapshot()?.version).toBe("0.9.14");
    expect(ctx.timers.size).toBe(1);

    // 用户手动下载中切 off：不中断手动下载，卡片照常保留
    expect(ctx.coordinator.startManualInstall("0.9.14")).toBe(true);
    ctx.coordinator.setMode("off");
    expect(ctx.hooks().signal.aborted).toBe(false);
    expect(ctx.coordinator.snapshot()?.install.state).toMatchObject({ phase: "downloading" });

    // 下载完成后在 off 模式下依然保留 ready，用户仍可重启或退出安装
    ctx.pending[1]!.resolve();
    await flush();
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({ phase: "ready" });
  });

  it("手动下载遇到坏包（checksum/bad-package）也会持久化跳过，切回 auto 不再重复白下；临时网络失败不写入跳过", async () => {
    const ctx = setup({
      initialPrefs: { mode: "prompt", autoSkipped: [] },
      initialInfo: makeInfo("0.9.14"),
      stale: false,
    });
    expect(ctx.coordinator.startManualInstall("0.9.14")).toBe(true);
    ctx.pending[0]!.reject(new InstallError("bad-package"));
    await flush();
    expect(ctx.getPrefs().autoSkipped).toEqual(["0.9.14"]);

    // 重启后以 auto 模式载入同一份持久化跳过记录：不再自动重下坏包 0.9.14
    const nextSession = setup({
      initialPrefs: { mode: "auto", autoSkipped: ctx.getPrefs().autoSkipped },
      initialInfo: makeInfo("0.9.14"),
      stale: false,
    });
    nextSession.coordinator.start();
    await nextSession.fireNextTimer();
    expect(nextSession.backend.prepare).not.toHaveBeenCalled();

    // 手动下载遇到临时网络问题不记入 autoSkipped，重启以 auto 模式会照常尝试自动下载
    const netCtx = setup({
      initialPrefs: { mode: "prompt", autoSkipped: [] },
      initialInfo: makeInfo("0.9.15"),
      stale: false,
    });
    expect(netCtx.coordinator.startManualInstall("0.9.15")).toBe(true);
    netCtx.pending[0]!.reject(new InstallError("network"));
    await flush();
    expect(netCtx.getPrefs().autoSkipped).toEqual([]);
    const nextNetSession = setup({
      initialPrefs: { mode: "auto", autoSkipped: netCtx.getPrefs().autoSkipped },
      initialInfo: makeInfo("0.9.15"),
      stale: false,
    });
    nextNetSession.coordinator.start();
    await nextNetSession.fireNextTimer();
    expect(nextNetSession.backend.prepare).toHaveBeenCalledTimes(1);
  });

  it("Windows 不可取消的校验/安装与兜底阶段切到 off 时不中断且保持可见，直至走到 ready 或失败收起", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14"), stale: false });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    ctx.hooks().verifying({ cancelable: false });
    ctx.coordinator.setMode("off");
    expect(ctx.hooks().signal.aborted).toBe(false);
    // 不可中断阶段在 off 快照里仍保持可见，避免闪烁消失再突然出现
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({
      phase: "verifying",
      cancelable: false,
      auto: true,
    });
    ctx.pending[0]!.resolve();
    await flush();
    expect(ctx.coordinator.snapshot()?.install.state).toEqual({ phase: "ready", auto: true });

    // 兜底下载阶段（fallback=true, cancelable=false）切到 off 同样保持可见；若最终失败则安静收起
    const fb = setup({ initialInfo: makeInfo("0.9.15"), stale: false });
    fb.coordinator.start();
    await fb.fireNextTimer();
    fb.hooks().fallback?.();
    fb.coordinator.setMode("off");
    expect(fb.hooks().signal.aborted).toBe(false);
    expect(fb.coordinator.snapshot()?.install.state).toEqual({
      phase: "downloading",
      received: 0,
      total: 0,
      cancelable: false,
      fallback: true,
      auto: true,
    });
    fb.pending[0]!.reject(new InstallError("network"));
    await flush();
    expect(fb.coordinator.snapshot()).toBeNull();
  });

  it("自动检查在途时用户切到 off，检查返回后不触发后台下载、也不再排下一次定时器", async () => {
    const inflight = deferred();
    const ctx = setup({ initialInfo: makeInfo("0.9.14") });
    ctx.setCheckBehavior(async () => {
      await inflight.promise;
      return makeInfo("0.9.14");
    });
    ctx.coordinator.start();
    const first = [...ctx.timers.entries()][0]!;
    ctx.timers.delete(first[0]);
    first[1].fn();
    ctx.coordinator.setMode("off");
    inflight.resolve();
    await flush();
    expect(ctx.backend.prepare).not.toHaveBeenCalled();
    expect(ctx.timers.size).toBe(0);
    expect(ctx.coordinator.snapshot()).toBeNull();
  });

  it("正在等本机 Agent 做完再重启（RestartGate 活跃）时，不触发新版本的后台下载", async () => {
    const ctx = setup({
      initialInfo: makeInfo("0.9.14"),
      restartWait: { phase: "waiting", agents: ["rd-claude"] },
    });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.backend.prepare).not.toHaveBeenCalled();
  });

  it("开发版或环境变量关闭时 settings.supported=false，切模式和非法模式值都会被拒绝", () => {
    const dev = setup({ enabled: false, disabledReason: "dev" });
    expect(dev.coordinator.settings()).toEqual({
      supported: false,
      reason: "dev",
      mode: "auto",
      canAutoDownload: false,
    });
    expect(() => dev.coordinator.setMode("off")).toThrow();
    expect(() => dev.coordinator.setMode("invalid")).toThrow("Bad request");

    const envDisabled = setup({ enabled: false, disabledReason: "disabled" });
    expect(envDisabled.coordinator.settings()).toEqual({
      supported: false,
      reason: "disabled",
      mode: "auto",
      canAutoDownload: false,
    });
  });

  it("忽略当前版本时若正在后台自动下载则先取消", async () => {
    const ctx = setup({ initialInfo: makeInfo("0.9.14") });
    ctx.coordinator.start();
    await ctx.fireNextTimer();
    expect(ctx.hooks().signal.aborted).toBe(false);
    expect(ctx.coordinator.dismiss("0.9.14")).toBe(true);
    expect(ctx.hooks().signal.aborted).toBe(true);
    expect(ctx.coordinator.snapshot()).toBeNull();
  });

  it("从 off 切到 auto 且缓存已过期时立刻触发一次检查并静默下载", async () => {
    const ctx = setup({
      initialPrefs: { mode: "off", autoSkipped: [] },
      initialInfo: makeInfo("0.9.14"),
      stale: true,
    });
    ctx.coordinator.start();
    expect(ctx.checker.check).not.toHaveBeenCalled();
    ctx.coordinator.setMode("auto");
    await flush();
    expect(ctx.checker.check).toHaveBeenCalledTimes(1);
    expect(ctx.backend.prepare).toHaveBeenCalledTimes(1);
    expect(ctx.timers.size).toBe(1);
  });
});

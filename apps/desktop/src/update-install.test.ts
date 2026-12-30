import { describe, expect, it, vi } from "vitest";
import type { InstallPackage } from "./update-check.js";
import {
  InstallError,
  SpeedMeter,
  UpdateInstaller,
  type InstallBackend,
  type InstallFailure,
  type ProxyView,
} from "./update-install.js";

const pkg = (version = "0.4.8"): InstallPackage => ({
  kind: "mac-zip",
  version,
  url: `https://github.com/wangrongding/SuperHive/releases/download/v${version}/x.zip`,
  size: 1000,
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

function setup(reason?: InstallFailure, proxy?: ProxyView) {
  const pending: ReturnType<typeof deferred>[] = [];
  let hooks: Parameters<InstallBackend["prepare"]>[1] | undefined;
  const backend = {
    unavailableReason: vi.fn(() => reason),
    prepare: vi.fn((_pkg: InstallPackage, h: Parameters<InstallBackend["prepare"]>[1]) => {
      hooks = h;
      const next = deferred();
      pending.push(next);
      return next.promise;
    }),
    restartNow: vi.fn(),
    applyOnQuit: vi.fn(),
    cleanup: vi.fn(),
  } satisfies InstallBackend;
  let now = 0;
  const onChange = vi.fn();
  /** 下载中每秒重算速度的定时器：测试里手动拨 */
  const tickers = new Set<() => void>();
  const installer = new UpdateInstaller({
    backend,
    onChange,
    now: () => now,
    every: (fn) => {
      tickers.add(fn);
      return () => tickers.delete(fn);
    },
    ...(proxy ? { proxy: () => proxy } : {}),
  });
  return {
    backend,
    installer,
    onChange,
    pending,
    hooks: () => hooks!,
    tick: (ms: number) => {
      now += ms;
    },
    /** 过了 seconds 秒、一直没数据进来：每秒拨一下定时器 */
    idle: (seconds: number) => {
      for (let i = 0; i < seconds; i += 1) {
        now += 1_000;
        for (const fn of [...tickers]) fn();
      }
    },
    tickers,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("UpdateInstaller", () => {
  it("能直接更新时空闲状态可用，并带上下载大小", () => {
    const { installer } = setup();
    expect(installer.view("0.4.8", pkg())).toEqual({
      available: true,
      size: 1000,
      state: { phase: "idle" },
    });
  });

  it("不能直接更新时说明原因：没有后端、Release 没传包、位置不能写", () => {
    expect(
      new UpdateInstaller({ backend: undefined, onChange: () => undefined }).view("0.4.8", pkg()),
    ).toMatchObject({ available: false, reason: "not-installed" });
    expect(setup().installer.view("0.4.8", undefined)).toMatchObject({
      available: false,
      reason: "no-package",
      size: 0,
    });
    expect(setup("translocated").installer.view("0.4.8", pkg())).toMatchObject({
      available: false,
      reason: "translocated",
    });
    const blocked = setup("read-only");
    expect(blocked.installer.start(pkg())).toBe(false);
    expect(blocked.backend.prepare).not.toHaveBeenCalled();
  });

  it("下载 → 校验 → 就绪，进度节流，重复点不会再下一次", async () => {
    const { installer, backend, onChange, pending, hooks, tick } = setup();
    expect(installer.start(pkg())).toBe(true);
    expect(installer.start(pkg())).toBe(false);
    expect(backend.prepare).toHaveBeenCalledTimes(1);
    expect(installer.view("0.4.8", pkg()).state).toEqual({
      phase: "downloading",
      received: 0,
      total: 1000,
      cancelable: true,
    });
    const calls = onChange.mock.calls.length;
    tick(300);
    hooks().progress(100, 1000);
    hooks().progress(200, 1000); // 250ms 内的不推
    expect(onChange.mock.calls.length).toBe(calls + 1);
    hooks().progress(1000, 1000); // 下完的那一下总是推
    expect(onChange.mock.calls.length).toBe(calls + 2);
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ received: 1000 });
    hooks().verifying();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "verifying", cancelable: true });
    pending[0]!.resolve();
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "ready" });
    expect(installer.start(pkg())).toBe(false);
  });

  it("失败时记下原因，可以重试；别的异常按 unknown", async () => {
    const { installer, backend, pending } = setup();
    installer.start(pkg());
    pending[0]!.reject(new InstallError("checksum"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "failed", reason: "checksum" });
    expect(installer.start(pkg())).toBe(true);
    pending[1]!.reject(new Error("boom"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "failed", reason: "unknown" });
    expect(backend.prepare).toHaveBeenCalledTimes(2);
  });

  it("网络、代理问题失败时带上当时走的代理；别的失败不带", async () => {
    const proxy: ProxyView = { source: "manual", url: "http://***:***@127.0.0.1:7890" };
    const { installer, pending } = setup(undefined, proxy);
    installer.start(pkg());
    pending[0]!.reject(new InstallError("proxy"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({
      phase: "failed",
      reason: "proxy",
      proxy,
    });
    installer.start(pkg());
    pending[1]!.reject(new InstallError("network"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ reason: "network", proxy });
    installer.start(pkg());
    pending[2]!.reject(new InstallError("checksum"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "failed", reason: "checksum" });
  });

  it("下载中取消：马上回到空闲、通知后端停下；重新下载等上一次收完尾再开始", async () => {
    const { installer, backend, pending, hooks } = setup();
    installer.start(pkg());
    const first = hooks();
    expect(first.signal.aborted).toBe(false);
    expect(installer.cancel()).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "idle" });
    expect(installer.cancel()).toBe(false);
    // 取消以后旧的回调一律不认
    first.progress(500, 1000);
    first.verifying();
    expect(installer.phase).toBe("idle");

    expect(installer.start(pkg())).toBe(true);
    expect(installer.phase).toBe("downloading");
    // 上一次还在删文件：先不开始
    await flush();
    expect(backend.prepare).toHaveBeenCalledTimes(1);
    pending[0]!.reject(new InstallError("canceled"));
    await flush();
    expect(backend.prepare).toHaveBeenCalledTimes(2);
    expect(hooks().signal.aborted).toBe(false);
    pending[1]!.resolve();
    await flush();
    expect(installer.phase).toBe("ready");
  });

  it("取消以后上一次的结果不算数：成功了也不变成就绪", async () => {
    const { installer, pending } = setup();
    installer.start(pkg());
    installer.cancel();
    pending[0]!.resolve();
    await flush();
    expect(installer.phase).toBe("idle");
  });

  it("不能中断的校验（Windows 的 Squirrel 在装）不能取消；就绪、失败、空闲也不能", async () => {
    const { installer, pending, hooks } = setup();
    expect(installer.cancel()).toBe(false);
    installer.start(pkg());
    hooks().verifying({ cancelable: false });
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "verifying", cancelable: false });
    expect(installer.cancel()).toBe(false);
    expect(hooks().signal.aborted).toBe(false);
    pending[0]!.resolve();
    await flush();
    expect(installer.cancel()).toBe(false);
    expect(installer.phase).toBe("ready");
  });

  it("改用系统自带的下载方式：不确定进度、不能取消，之后的进度和校验不再改状态", async () => {
    const { installer, pending, hooks, onChange } = setup();
    installer.start(pkg());
    hooks().progress(300, 1000);
    hooks().verifying({ cancelable: false });
    onChange.mockClear();
    hooks().fallback?.();
    expect(onChange).toHaveBeenCalled();
    const fallback = {
      phase: "downloading",
      received: 0,
      total: 0,
      cancelable: false,
      fallback: true,
    };
    expect(installer.view("0.4.8", pkg()).state).toEqual(fallback);
    expect(installer.cancel()).toBe(false);
    expect(hooks().signal.aborted).toBe(false);
    // 自己那次下载迟到的进度、校验都不算
    hooks().progress(900, 1000);
    hooks().verifying();
    expect(installer.view("0.4.8", pkg()).state).toEqual(fallback);
    pending[0]!.resolve();
    await flush();
    expect(installer.phase).toBe("ready");
  });

  it("改用系统自带的下载方式也没成功：报自己下载那次的原因和代理，并写明也试过", async () => {
    const proxy: ProxyView = { source: "manual", url: "http://127.0.0.1:7890" };
    const { installer, pending, hooks } = setup(undefined, proxy);
    installer.start(pkg());
    hooks().fallback?.();
    pending[0]!.reject(new InstallError("proxy"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({
      phase: "failed",
      reason: "proxy",
      proxy,
      fallback: true,
    });
    // 重试从头来：先自己下载，失败不再带上一次的 fallback
    installer.start(pkg());
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ cancelable: true });
    expect(installer.view("0.4.8", pkg()).state).not.toHaveProperty("fallback");
    pending[1]!.reject(new InstallError("bad-package"));
    await flush();
    expect(installer.view("0.4.8", pkg()).state).toEqual({
      phase: "failed",
      reason: "bad-package",
    });
  });

  it("取消以后迟到的 fallback 不认", () => {
    const { installer, hooks } = setup();
    installer.start(pkg());
    const first = hooks();
    installer.cancel();
    first.fallback?.();
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "idle" });
  });

  it("下载速度按最近几秒的平均算，刚开始不报", () => {
    const { installer, hooks, tick } = setup();
    installer.start(pkg());
    tick(300);
    hooks().progress(100, 1000);
    expect(installer.view("0.4.8", pkg()).state).not.toHaveProperty("bytesPerSecond");
    tick(700);
    hooks().progress(400, 1000);
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ bytesPerSecond: 400 });
  });

  it("没数据进来时速度几秒内降到 0，并标成卡住了；收到数据就恢复", () => {
    const { installer, hooks, tick, idle, onChange } = setup();
    installer.start(pkg());
    tick(1_000);
    hooks().progress(500, 1000);
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ bytesPerSecond: 500 });
    // 连接卡住：progress 不再被调，速度还是要降下来
    const calls = onChange.mock.calls.length;
    idle(4);
    const stuck = installer.view("0.4.8", pkg()).state;
    expect(stuck).toMatchObject({ phase: "downloading", received: 500, bytesPerSecond: 0 });
    expect(stuck).not.toHaveProperty("stalled");
    expect(onChange.mock.calls.length).toBeGreaterThan(calls);
    // 5 秒没数据：卡片写「网络卡住了」
    idle(1);
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({
      bytesPerSecond: 0,
      stalled: true,
    });
    // 数据又来了：去掉卡住，马上推给网页（不等节流）
    const before = onChange.mock.calls.length;
    tick(500);
    hooks().progress(600, 1000);
    expect(installer.view("0.4.8", pkg()).state).not.toHaveProperty("stalled");
    expect(onChange.mock.calls.length).toBe(before + 1);
  });

  it("后端说断线了、正在重试：马上标成卡住了；还没收到数据时也一样", () => {
    const { installer, hooks, tick } = setup();
    installer.start(pkg());
    hooks().retrying?.({ retry: 1, delayMs: 1_000, cause: "idle" });
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({ received: 0, stalled: true });
    tick(2_000);
    hooks().progress(100, 1000);
    expect(installer.view("0.4.8", pkg()).state).not.toHaveProperty("stalled");
    // 服务器不支持接着下、从头再来：进度回到 0，速度重新算，不会是负数
    tick(1_000);
    hooks().progress(0, 1000);
    tick(1_000);
    hooks().progress(300, 1000);
    expect(installer.view("0.4.8", pkg()).state).toMatchObject({
      received: 300,
      bytesPerSecond: 300,
    });
  });

  it("下载结束（就绪、失败、取消、改用系统方式）后不再每秒重算", async () => {
    const { installer, pending, tickers, hooks } = setup();
    installer.start(pkg());
    expect(tickers.size).toBe(1);
    pending[0]!.resolve();
    await flush();
    expect(tickers.size).toBe(0);
    installer.start(pkg("0.4.9"));
    installer.cancel();
    expect(tickers.size).toBe(0);
    pending[1]!.reject(new InstallError("canceled"));
    await flush();
    installer.start(pkg("0.5.0"));
    await flush();
    expect(tickers.size).toBe(1);
    hooks().fallback?.();
    for (const fn of [...tickers]) fn();
    expect(tickers.size).toBe(0);
    expect(installer.view("0.5.0", pkg("0.5.0")).state).toMatchObject({ fallback: true });
  });

  it("SpeedMeter 只看最近 3 秒", () => {
    const meter = new SpeedMeter();
    meter.add(0, 0);
    expect(meter.add(500, 1_000)).toBeUndefined();
    expect(meter.add(1_000, 2_000)).toBe(2_000);
    // 前 3 秒很快，之后变慢：速度跟着降下来
    meter.add(3_000, 6_000);
    meter.add(5_000, 6_500);
    expect(meter.add(7_000, 7_000)).toBeLessThan(1_000);
  });

  it("出了更新的版本：旧版本的状态不再显示", async () => {
    const { installer, pending } = setup();
    installer.start(pkg("0.4.8"));
    pending[0]!.reject(new InstallError("network"));
    await flush();
    expect(installer.view("0.4.9", pkg("0.4.9")).state).toEqual({ phase: "idle" });
    expect(installer.start(pkg("0.4.9"))).toBe(true);
  });

  it("就绪后才能重启；退出时只有就绪才让更新生效", async () => {
    const { installer, backend, pending } = setup();
    expect(installer.restart()).toBe(false);
    installer.onQuit();
    expect(backend.applyOnQuit).not.toHaveBeenCalled();
    installer.start(pkg());
    installer.onQuit();
    expect(backend.applyOnQuit).not.toHaveBeenCalled();
    pending[0]!.resolve();
    await flush();
    expect(installer.restart()).toBe(true);
    expect(backend.restartNow).toHaveBeenCalledTimes(1);
    installer.onQuit();
    expect(backend.applyOnQuit).toHaveBeenCalledTimes(1);
  });

  it("就绪后位置出了问题也照实显示已就绪", async () => {
    const { installer, backend, pending } = setup();
    installer.start(pkg());
    pending[0]!.resolve();
    await flush();
    backend.unavailableReason.mockReturnValue("not-writable");
    expect(installer.view("0.4.8", pkg()).state).toEqual({ phase: "ready" });
  });

  it("启动清理只在空闲时做，出错也不抛", () => {
    const { installer, backend } = setup();
    backend.cleanup.mockImplementation(() => {
      throw new Error("EACCES");
    });
    expect(() => installer.cleanup()).not.toThrow();
    installer.start(pkg());
    installer.cleanup();
    expect(backend.cleanup).toHaveBeenCalledTimes(1);
  });

  it("后台自动下载（auto=true）在各阶段带 auto 标记，手动点击同版本时就地提升为手动下载", async () => {
    const { installer, backend, pending, hooks, tick } = setup();
    const transitions: Array<{ version: string | undefined; phase: string; auto?: true }> = [];
    const tracked = new UpdateInstaller({
      backend,
      onChange: () => undefined,
      onStateChange: (version, state) =>
        transitions.push({
          version,
          phase: state.phase,
          ...("auto" in state && state.auto ? { auto: true } : {}),
        }),
    });
    expect(tracked.start(pkg("0.5.0"), { auto: true })).toBe(true);
    expect(tracked.isAuto).toBe(true);
    expect(tracked.activeVersion).toBe("0.5.0");
    expect(tracked.view("0.5.0", pkg("0.5.0")).state).toMatchObject({
      phase: "downloading",
      auto: true,
    });
    // 同版本手动下载：不重下、去掉 auto 标记
    expect(tracked.start(pkg("0.5.0"), { auto: false })).toBe(true);
    expect(backend.prepare).toHaveBeenCalledTimes(1);
    expect(tracked.isAuto).toBe(false);
    expect(tracked.view("0.5.0", pkg("0.5.0")).state).not.toHaveProperty("auto");
    pending[0]!.resolve();
    await flush();
    expect(tracked.view("0.5.0", pkg("0.5.0")).state).toEqual({ phase: "ready" });
    expect(transitions.map((item) => item.phase)).toEqual(["downloading", "downloading", "ready"]);

    // 后台自动下载走到校验、就绪和失败都保留 auto 标记
    expect(installer.start(pkg("0.5.1"), { auto: true })).toBe(true);
    tick(1_000);
    hooks().progress(500, 1000);
    expect(installer.view("0.5.1", pkg("0.5.1")).state).toMatchObject({
      phase: "downloading",
      received: 500,
      auto: true,
    });
    hooks().verifying({ cancelable: true });
    expect(installer.view("0.5.1", pkg("0.5.1")).state).toEqual({
      phase: "verifying",
      cancelable: true,
      auto: true,
    });
    pending[1]!.reject(new InstallError("network"));
    await flush();
    expect(installer.view("0.5.1", pkg("0.5.1")).state).toEqual({
      phase: "failed",
      reason: "network",
      auto: true,
    });
    // clearAutoFailure 只清自动失败态，不影响手动失败态
    expect(installer.clearAutoFailure()).toBe(true);
    expect(installer.view("0.5.1", pkg("0.5.1")).state).toEqual({ phase: "idle" });
    expect(installer.clearAutoFailure()).toBe(false);

    installer.start(pkg("0.5.1"));
    pending[2]!.reject(new InstallError("network"));
    await flush();
    expect(installer.clearAutoFailure()).toBe(false);
    expect(installer.view("0.5.1", pkg("0.5.1")).state).toEqual({
      phase: "failed",
      reason: "network",
    });
  });
});

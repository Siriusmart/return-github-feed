/**
 * 应用内更新：用户在「有新版本」弹窗里点「下载并更新」后，在后台下载、校验、准备好新版本，
 * 然后提示「重启以更新」。不点也行，下次退出时生效。任何一步失败都只是退回「打开下载页」，
 * 当前已安装的版本不受影响。
 *
 * 下载中（和 Mac 的校验中）可以取消：每次下载一个 AbortController，取消后回到「有新版本」，
 * 新的一次等上一次清理完再开始。下载走底栏「网络代理」的设置（update-network.ts），
 * 失败时带上用的是哪个代理（地址里的账号密码已遮住）。
 *
 * 这里只管状态和流程，平台相关的事交给 InstallBackend：
 * - Windows：自己下载 RELEASES 和 nupkg、核对 sha1，再让 Squirrel.Windows 从本地目录装（这一步不能中断）；
 *   这条路没走通（不是取消、也不是校验对不上）时退回 Squirrel 自己联网下载（只认系统代理），见 win-update.ts；
 * - Mac：自己下载 zip、校验 sha256、解压核对后暂存，退出时由独立脚本替换 .app，见 mac-update.ts。
 */
import type { RestartWait } from "./ipc-contract.js";
import type { InstallPackage, UpdateInfo } from "./update-check.js";

/** 不能直接更新 / 更新失败的原因，网页按它显示说明（不带任何路径和地址） */
export type InstallFailure =
  /** Release 里没有本平台的更新包（比如老版本没传 zip / nupkg） */
  | "no-package"
  /** 开发版、不是装出来的（Windows 没有 Update.exe，Mac 不在 .app 里） */
  | "not-installed"
  /** Mac 从「下载」里直接打开，系统把它放在只读的临时位置（App Translocation） */
  | "translocated"
  /** 在只读的磁盘或 dmg 里运行 */
  | "read-only"
  /** 所在目录没有写权限 */
  | "not-writable"
  /** 下载失败、断网 */
  | "network"
  /** 连不上代理服务器（代理没开、地址不对、要账号密码），按底栏「网络代理」的设置走的 */
  | "proxy"
  /** 下载的文件 sha256 或大小对不上 */
  | "checksum"
  /** 压缩包里不是我们的应用，或版本号对不上 */
  | "bad-package"
  | "unknown"
  /** 人点了「取消」：只在内部用，状态直接回到空闲，网页看不到 */
  | "canceled";

export const INSTALL_FAILURES: readonly InstallFailure[] = [
  "no-package",
  "not-installed",
  "translocated",
  "read-only",
  "not-writable",
  "network",
  "proxy",
  "checksum",
  "bad-package",
  "unknown",
];

export class InstallError extends Error {
  constructor(
    readonly reason: InstallFailure,
    message: string = reason,
  ) {
    super(message);
  }
}

/** 更新走的是哪种代理（网页按它写「当前走的是…」）；地址已打码，不带账号密码 */
export type ProxyView = {
  /** system=跟随系统（Chromium 读系统代理，含 PAC）；env=启动 Hive 的环境变量；manual=手填；none=直连 */
  source: "system" | "env" | "manual" | "none";
  url?: string;
  /** 带账号密码的 SOCKS 代理：Chromium 不支持 SOCKS 认证，桌面端下载用不了 */
  socksAuth?: true;
};

export type InstallState =
  | { phase: "idle" }
  /**
   * total 为 0 表示不知道总大小；bytesPerSecond 是最近几秒的平均速度（刚开始还算不出来时没有，
   * 没有数据进来时每秒重算一次，会降到 0）；
   * cancelable=这一步能不能取消；
   * stalled=网络卡住了：好几秒没收到数据，或者连接断了正在等着重试（Range 接着下），收到数据就去掉；
   * fallback=自己下载没走通，改用系统自带的下载方式（Windows 的 Squirrel 联网下载，只认系统代理）：没有进度、不能取消；
   * auto=由自动更新模式在后台静默发起（下载中和失败时不自动弹打扰卡片）
   */
  | {
      phase: "downloading";
      received: number;
      total: number;
      bytesPerSecond?: number;
      cancelable?: boolean;
      stalled?: true;
      fallback?: true;
      auto?: true;
    }
  /** 下好了在校验、解压、准备（Windows 是 Squirrel 在装，不能中断，cancelable=false） */
  | { phase: "verifying"; cancelable?: boolean; auto?: true }
  | { phase: "ready"; auto?: true }
  /**
   * 网络、代理问题失败时带上当时走的代理，网页写清楚；reason / proxy 是自己下载那一次的。
   * fallback=之后也改用系统自带的下载方式试过，同样没成功；
   * auto=后台自动下载失败（网页不自动弹红卡片，只在打开更新弹窗时提示原因）
   */
  | { phase: "failed"; reason: InstallFailure; proxy?: ProxyView; fallback?: true; auto?: true };

/** 交给网页的安装状态 */
export type InstallView = {
  /** 能不能在应用里直接更新；不能时 reason 说明原因，网页只给「下载」 */
  available: boolean;
  reason?: InstallFailure;
  /** 要下载多大（字节） */
  size: number;
  state: InstallState;
  /** 已下载好、点了「重启以更新」但有 Agent 在执行任务：在等它们做完（见 restart-gate.ts） */
  restart?: RestartWait;
};

/** 交给网页的完整新版信息 */
export type DesktopUpdate = UpdateInfo & { install: InstallView };

export type InstallProgress = (received: number, total: number) => void;

/** 下载断了 / 卡住了，等一会儿接着下（见 update-download.ts 的 RetryInfo） */
export type InstallRetry = { retry: number; delayMs: number; cause: "idle" | "network" | "proxy" };

export type InstallHooks = {
  progress: InstallProgress;
  /** 连接断了或卡住了，正在等着重试；可选，老的后端不会调 */
  retrying?: (info: InstallRetry) => void;
  /** 下载完了、开始校验和准备；cancelable=false 表示这一步不能中断（Windows 的 Squirrel 在装） */
  verifying: (options?: { cancelable?: boolean }) => void;
  /** 人点了「取消」：停下来、删掉下了一半的文件，抛 InstallError("canceled") */
  signal: AbortSignal;
  /**
   * 自己下载没走通，改用系统自带的下载方式（Windows：Squirrel 联网下载，只认系统代理）。
   * 之后没有进度、不能取消；可选，老的后端不会调
   */
  fallback?: () => void;
};

export interface InstallBackend {
  /** 当前安装位置能不能直接更新；能返回 undefined */
  unavailableReason(): InstallFailure | undefined;
  /** 下载并准备好新版本；失败抛 InstallError（别的异常按 unknown 处理） */
  prepare(pkg: InstallPackage, hooks: InstallHooks): Promise<void>;
  /** 准备好后用户点「重启以更新」 */
  restartNow(): void;
  /** 准备好了但没点重启，应用正常退出时让更新生效 */
  applyOnQuit(): void;
  /** 应用启动时清掉上次没用上的临时文件 */
  cleanup?(): void;
}

export type UpdateInstallerOptions = {
  backend: InstallBackend | undefined;
  /** 状态变了（进度至多每 throttleMs 一次） */
  onChange: () => void;
  /** 阶段切换（下载、校验、就绪、失败、空闲）时通知协调器 */
  onStateChange?: (version: string | undefined, state: InstallState) => void;
  /** 这次下载走的代理；网络、代理问题失败时带给网页 */
  proxy?: () => ProxyView | undefined;
  now?: () => number;
  throttleMs?: number;
  /** 每隔 ms 调一次 fn，返回停下的函数（测试里换成手动的）；下载中用它在没数据时把速度降下来 */
  every?: (fn: () => void, ms: number) => () => void;
};

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

/** 没数据进来时多久重算一次速度 */
const SPEED_TICK_MS = 1_000;
/** 这么久没收到数据就在卡片上写「网络卡住了」 */
export const STALL_MS = 5_000;

/** 速度按最近这么久的平均算：太短跳得厉害，太长反应慢 */
const SPEED_WINDOW_MS = 3_000;
/** 攒够这么久的数据才报速度，刚开始那一下不准 */
const SPEED_MIN_MS = 600;

/** 按最近几秒收到的字节算平均速度（字节 / 秒）；数据不够时 undefined */
export class SpeedMeter {
  private samples: Array<{ at: number; received: number }> = [];

  add(at: number, received: number): number | undefined {
    this.samples.push({ at, received });
    while (this.samples.length > 2 && at - this.samples[1]!.at >= SPEED_WINDOW_MS) {
      this.samples.shift();
    }
    const first = this.samples[0]!;
    const elapsed = at - first.at;
    if (elapsed < SPEED_MIN_MS) return undefined;
    return Math.max(0, Math.round(((received - first.received) * 1000) / elapsed));
  }
}

export class UpdateInstaller {
  private state: InstallState = { phase: "idle" };
  /** 当前状态对应的版本：查到更新的版本以后，旧版本的状态作废 */
  private version: string | undefined;
  /** 当前这次更新是否由自动更新模式在后台静默发起 */
  private auto = false;
  private lastProgressAt = 0;
  /** 下载中每秒重算速度的定时器 */
  private stopTicking: (() => void) | undefined;
  /** 当前这次下载；取消时 abort，之后它的回调一律不认 */
  private attempt: AbortController | undefined;
  /** 上一次下载（含取消后的收尾）还没结束；新的一次等它结束再开始 */
  private settling: Promise<void> | undefined;
  private readonly now: () => number;

  constructor(private readonly options: UpdateInstallerOptions) {
    this.now = options.now ?? Date.now;
  }

  get phase(): InstallState["phase"] {
    return this.state.phase;
  }

  get activeVersion(): string | undefined {
    return this.state.phase === "idle" ? undefined : this.version;
  }

  get isAuto(): boolean {
    return this.state.phase !== "idle" && this.auto;
  }

  /** 网页看到的状态；pkg 是检查器给出的当前新版的包（没有就是 Release 里缺文件） */
  view(version: string, pkg: InstallPackage | undefined): InstallView {
    const backend = this.options.backend;
    const state = this.version === version ? this.state : { phase: "idle" as const };
    const reason = !backend
      ? "not-installed"
      : !pkg
        ? "no-package"
        : (backend.unavailableReason() ?? undefined);
    // 已经在下或已经准备好了，就算位置后来出了问题也照实显示
    if (reason && state.phase === "idle") {
      return { available: false, reason, size: pkg?.size ?? 0, state };
    }
    return { available: !reason, size: pkg?.size ?? 0, state };
  }

  /**
   * 「下载并更新」：只在空闲或上次失败时开始；正在下 / 已就绪时什么都不做。
   * 若同版本正在后台自动下载（auto=true）且用户手动点击下载（auto=false），则就地提升为手动下载并展示进度卡片。
   */
  start(pkg: InstallPackage | undefined, options?: { auto?: boolean }): boolean {
    const backend = this.options.backend;
    if (!backend || !pkg) return false;
    const auto = options?.auto === true;
    if (this.version === pkg.version) {
      if (
        !auto &&
        this.auto &&
        (this.state.phase === "downloading" || this.state.phase === "verifying")
      ) {
        this.auto = false;
        const next = { ...this.state };
        delete next.auto;
        this.set(next);
        return true;
      }
      if (["downloading", "verifying", "ready"].includes(this.phase)) return false;
    }
    if (this.version !== pkg.version && this.busy()) return false;
    if (backend.unavailableReason()) return false;
    this.version = pkg.version;
    this.auto = auto;
    const attempt = new AbortController();
    this.attempt = attempt;
    const current = () => this.attempt === attempt && this.version === pkg.version;
    const autoFlag = (): { auto?: true } => (this.auto ? { auto: true } : {});
    let meter = new SpeedMeter();
    meter.add(this.now(), 0);
    /** 这一次改用过系统自带的下载方式 */
    let fellBack = false;
    /** 自己下载的进度：已收到多少、最后一次收到数据的时间、是不是卡住了 */
    let received = 0;
    let total = pkg.size;
    let lastDataAt = this.now();
    let stalled = false;
    let speed: number | undefined;
    const downloading = () => current() && this.state.phase === "downloading" && !fellBack;
    const publish = (force: boolean) => {
      this.state = {
        phase: "downloading",
        received,
        total,
        cancelable: true,
        ...(speed !== undefined ? { bytesPerSecond: speed } : {}),
        ...(stalled ? { stalled: true as const } : {}),
        ...autoFlag(),
      };
      const now = this.now();
      if (!force && now - this.lastProgressAt < (this.options.throttleMs ?? 250)) return;
      this.lastProgressAt = now;
      this.options.onChange();
    };
    // 没数据进来时 progress 不会被调：每秒按「这段时间收到 0 字节」重算速度，几秒没数据就标成卡住了。
    // 离开自己下载（就绪、失败、取消、改用系统方式）时 set() 里停掉
    this.stopTicking?.();
    this.stopTicking = (this.options.every ?? defaultEvery)(() => {
      if (!downloading()) return;
      const now = this.now();
      const nextSpeed = meter.add(now, received);
      const nextStalled = stalled || (received > 0 && now - lastDataAt >= STALL_MS);
      if (nextSpeed === speed && nextStalled === stalled) return;
      speed = nextSpeed;
      stalled = nextStalled;
      publish(true);
    }, SPEED_TICK_MS);
    this.set({
      phase: "downloading",
      received: 0,
      total: pkg.size,
      cancelable: true,
      ...autoFlag(),
    });
    const launch = (): Promise<void> => {
      if (!current()) return Promise.reject(new InstallError("canceled"));
      try {
        return backend.prepare(pkg, {
          signal: attempt.signal,
          progress: (nextReceived, nextTotal) => {
            if (!downloading()) return;
            const now = this.now();
            // 服务器不支持接着下，从头再来：速度重新算
            if (nextReceived < received) {
              meter = new SpeedMeter();
              meter.add(now, nextReceived);
            }
            const wasStalled = stalled;
            if (nextReceived > received) {
              lastDataAt = now;
              stalled = false;
            }
            received = nextReceived;
            total = nextTotal;
            speed = meter.add(now, received);
            const done = total > 0 && received >= total;
            // 下完的那一下、从卡住恢复过来的那一下总是推
            publish(done || wasStalled !== stalled);
          },
          retrying: () => {
            if (!downloading() || stalled) return;
            stalled = true;
            publish(true);
          },
          verifying: (options) => {
            if (current() && !fellBack)
              this.set({
                phase: "verifying",
                cancelable: options?.cancelable !== false,
                ...autoFlag(),
              });
          },
          fallback: () => {
            if (!current()) return;
            fellBack = true;
            this.set({
              phase: "downloading",
              received: 0,
              total: 0,
              cancelable: false,
              fallback: true,
              ...autoFlag(),
            });
          },
        });
      } catch (error) {
        return Promise.reject(error);
      }
    };
    // 上一次刚取消、还在收尾（删文件）：等它收完再开始，免得删掉这次的文件
    const run = (this.settling ? this.settling.then(launch) : launch()).then(
      () => {
        if (current()) this.set({ phase: "ready", ...autoFlag() });
      },
      (error: unknown) => {
        if (!current()) return;
        const reason = error instanceof InstallError ? error.reason : "unknown";
        // 没点取消却收到 canceled（不该有）：当作没开始过
        if (reason === "canceled") {
          this.auto = false;
          return this.set({ phase: "idle" });
        }
        const proxy =
          reason === "network" || reason === "proxy" ? this.options.proxy?.() : undefined;
        this.set({
          phase: "failed",
          reason,
          ...(proxy ? { proxy } : {}),
          ...(fellBack ? { fallback: true as const } : {}),
          ...autoFlag(),
        });
      },
    );
    const settling: Promise<void> = run.then(() => {
      if (this.settling === settling) this.settling = undefined;
    });
    this.settling = settling;
    return true;
  }

  /**
   * 「取消」：下载中、能中断的校验中才行（Windows 的 Squirrel 在装、改用 Squirrel 联网下载时不行）。
   * 马上回到空闲，可以重新下载；后台停下来并删掉下了一半的文件
   */
  cancel(): boolean {
    const state = this.state;
    if (state.phase !== "downloading" && state.phase !== "verifying") return false;
    if (state.cancelable === false || !this.attempt) return false;
    const attempt = this.attempt;
    this.attempt = undefined;
    this.auto = false;
    attempt.abort();
    this.set({ phase: "idle" });
    return true;
  }

  /** 清除静默后台下载留下的失败态（切离自动模式时调用）；不影响用户手动下载的失败态 */
  clearAutoFailure(): boolean {
    if (this.state.phase !== "failed" || !this.state.auto) return false;
    this.auto = false;
    this.set({ phase: "idle" });
    return true;
  }

  /** 「重启以更新」 */
  restart(): boolean {
    if (this.phase !== "ready" || !this.options.backend) return false;
    this.options.backend.restartNow();
    return true;
  }

  /** 应用退出时调：准备好了就让更新在这次退出后生效 */
  onQuit(): void {
    if (this.phase === "ready") this.options.backend?.applyOnQuit();
  }

  /** 启动时调：清掉上次没换上的临时文件 */
  cleanup(): void {
    if (this.phase !== "idle") return;
    try {
      this.options.backend?.cleanup?.();
    } catch {
      /* 清不掉不影响使用 */
    }
  }

  private busy(): boolean {
    return this.phase === "downloading" || this.phase === "verifying";
  }

  private set(state: InstallState): void {
    if (state.phase !== "downloading" || state.fallback) {
      this.stopTicking?.();
      this.stopTicking = undefined;
    }
    this.state = state;
    this.options.onStateChange?.(this.version, state);
    this.options.onChange();
  }
}

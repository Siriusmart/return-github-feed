/**
 * 桌面端自动更新模式（参考 VS Code `update.mode` 的三档设计）：
 * - `auto`（默认）：启动后与每 6 小时自动检查；发现可原地安装的新版本时静默在后台下载并校验，
 *   下载中不弹打扰卡片（只在侧栏/状态栏安静显示进度），准备好后再温和提示「重启以更新」
 *   （不点也会在 Mac 下次退出 / Windows 下次打开时自动换上）。
 * - `prompt`：自动检查并提示「有新版本」，由用户手动点击「下载并更新」。
 * - `off`：关闭自动检查与后台下载；用户仍可在状态栏或菜单手动点击「检查更新」，查到后仍可手动下载安装。
 *
 * 关键保护：
 * - 同一版本后台自动下载失败后本轮会话不再自动重试，且不弹红色报错卡片打扰用户（仍可在更新弹窗里看到原因并手动重试）；
 *   若失败原因是包校验或包内容损坏（checksum / bad-package），持久化记录跳过该版，重启也不重复白下；
 * - 用户在下载中点「取消」后持久化记录跳过该版，不再对该版触发后台自动下载（发布更新的版本或手动点击不受影响）；
 * - 从 `auto` 切换到 `prompt` / `off` 时优雅取消正在进行且可中断的后台自动下载（不把该版记入跳过，再切回 `auto` 会继续）；
 *   已经 `ready` 的更新或用户手动发起的下载不受切模式影响；
 * - 正在等本机 Agent 做完再重启（RestartGate 活跃）时不触发新的后台下载，避免打断等待；
 * - 切到 `off` 后立即停掉定时检查并隐藏被动缓存提示，保留已就绪或手动下载中的状态；手动「检查更新」仍照常展示结果。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  UPDATE_MODES,
  type RestartWait,
  type UpdateMode,
  type UpdateSettings,
} from "./ipc-contract.js";
import {
  isValidVersion,
  type CheckFailure,
  type InstallPackage,
  type UpdateInfo,
} from "./update-check.js";
import type { DesktopUpdate, InstallFailure, InstallState, InstallView } from "./update-install.js";

export { UPDATE_MODES, type UpdateMode, type UpdateSettings };
export const DEFAULT_UPDATE_MODE: UpdateMode = "auto";

export function isUpdateMode(value: unknown): value is UpdateMode {
  return typeof value === "string" && UPDATE_MODES.includes(value as UpdateMode);
}

/** 落盘的更新偏好（userData/desktop-update-mode.json） */
export type StoredUpdatePrefs = {
  mode: UpdateMode;
  /** 用户主动取消过下载、或包校验/内容异常的版本号，不再触发后台自动下载 */
  autoSkipped: string[];
};

const MAX_AUTO_SKIPPED = 20;
const DEFAULT_FIRST_CHECK_DELAY_MS = 20_000;
const DEFAULT_RETRY_INTERVAL_MS = 60 * 60 * 1000;
/** 这两类失败属于更新包本身有问题，持久化跳过该版，免得重启应用反复白下 150MB */
const PERMANENT_AUTO_FAILURES: ReadonlySet<InstallFailure> = new Set(["checksum", "bad-package"]);

export function loadUpdatePrefs(file: string): StoredUpdatePrefs {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const mode = isUpdateMode(raw.mode) ? raw.mode : DEFAULT_UPDATE_MODE;
    const autoSkipped = Array.isArray(raw.autoSkipped)
      ? [...new Set(raw.autoSkipped.filter(isValidVersion))].slice(-MAX_AUTO_SKIPPED)
      : [];
    return { mode, autoSkipped };
  } catch {
    return { mode: DEFAULT_UPDATE_MODE, autoSkipped: [] };
  }
}

export function saveUpdatePrefs(file: string, prefs: StoredUpdatePrefs): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const data: StoredUpdatePrefs = {
      mode: isUpdateMode(prefs.mode) ? prefs.mode : DEFAULT_UPDATE_MODE,
      autoSkipped: [...new Set(prefs.autoSkipped.filter(isValidVersion))].slice(-MAX_AUTO_SKIPPED),
    };
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(data)}\n`);
    renameSync(temporary, file);
  } catch {
    /* 存不下来只在本次会话生效，不影响应用使用 */
  }
}

export type UpdateCheckerLike = {
  current(): UpdateInfo | null;
  check(force?: boolean): Promise<UpdateInfo | null>;
  checkNow(): Promise<UpdateInfo | null>;
  isStale(): boolean;
  msUntilNextCheck(): number;
  dismiss(version: unknown): boolean;
  installPackage(): InstallPackage | undefined;
  urlFor(target: unknown): string | undefined;
  readonly lastCheckFailed: boolean;
  readonly lastFailure: CheckFailure | undefined;
};

export type UpdateInstallerLike = {
  readonly phase: InstallState["phase"];
  readonly activeVersion: string | undefined;
  readonly isAuto: boolean;
  view(version: string, pkg: InstallPackage | undefined): InstallView;
  start(pkg: InstallPackage | undefined, options?: { auto?: boolean }): boolean;
  cancel(): boolean;
  clearAutoFailure(): boolean;
};

export type UpdateCoordinatorOptions = {
  enabled: boolean;
  disabledReason?: "dev" | "disabled";
  unsupportedMessage?: () => string;
  checker: () => UpdateCheckerLike;
  installer: () => UpdateInstallerLike;
  /** 安装后端当前是否不可原地更新；能返回 undefined */
  installUnavailableReason: () => InstallFailure | undefined;
  /** 是否正在等本机 Agent 做完再重启（waiting / timeout） */
  restartWait: () => RestartWait | undefined;
  loadPrefs: () => StoredUpdatePrefs;
  savePrefs: (prefs: StoredUpdatePrefs) => void;
  onUpdateChange: () => void;
  onSettingsChange: () => void;
  log?: (line: string) => void;
  firstCheckDelayMs?: number;
  retryIntervalMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class UpdateCoordinator {
  private mode: UpdateMode;
  private autoSkipped: string[];
  /** 本次会话中后台自动下载已失败过的版本（防 6 小时定时循环重试刷流量） */
  private readonly autoFailed = new Set<string>();
  /** 在 off 模式下，用户是否通过手动「检查更新」显式唤起了更新提示 */
  private manualRevealed = false;
  private timer: unknown;
  private disposed = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: UpdateCoordinatorOptions) {
    const prefs = options.loadPrefs();
    this.mode = prefs.mode;
    this.autoSkipped = [...prefs.autoSkipped];
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  settings(): UpdateSettings {
    if (!this.options.enabled) {
      return {
        supported: false,
        reason: this.options.disabledReason ?? "dev",
        mode: this.mode,
        canAutoDownload: false,
      };
    }
    const unavailable = this.options.installUnavailableReason();
    return {
      supported: true,
      mode: this.mode,
      canAutoDownload: unavailable === undefined,
      ...(unavailable ? { autoDownloadReason: unavailable } : {}),
    };
  }

  /** 启动后调用：auto / prompt 按延迟开始首次检查，off 不安排定时检查 */
  start(): void {
    if (!this.options.enabled || this.disposed) return;
    if (this.mode === "off") return;
    this.schedule(this.options.firstCheckDelayMs ?? DEFAULT_FIRST_CHECK_DELAY_MS);
  }

  /** 交给网页的新版快照；off 模式下隐藏被动缓存提示（已就绪、不可中断的安装阶段、手动下载中或手动查到的照常显示） */
  snapshot(): DesktopUpdate | null {
    if (!this.options.enabled) return null;
    const checker = this.options.checker();
    const info = checker.current();
    if (!info) return null;
    const install = this.options.installer().view(info.version, checker.installPackage());
    if (this.mode === "off" && !this.manualRevealed) {
      const uncancelableInFlight =
        (install.state.phase === "downloading" || install.state.phase === "verifying") &&
        install.state.cancelable === false;
      const keepVisible =
        install.state.phase === "ready" ||
        uncancelableInFlight ||
        (install.state.phase !== "idle" && install.state.auto !== true);
      if (!keepVisible) return null;
    }
    const restart = install.state.phase === "ready" ? this.options.restartWait() : undefined;
    return { ...info, install: restart ? { ...install, restart } : install };
  }

  /** 打开下载地址或发布页：只对当前可见的版本放行 */
  urlFor(target: unknown): string | undefined {
    if (!this.snapshot()) return undefined;
    return this.options.checker().urlFor(target);
  }

  /**
   * 切换自动更新模式：
   * - 切到 off：停定时检查、取消可中断的后台自动下载、清后台失败态、隐藏被动缓存提示（已就绪和手动下载保留）；
   * - 切到 prompt：取消可中断的后台自动下载、清后台失败态；从 off 切过来时恢复定时检查（过期则立刻查一次）；
   * - 切到 auto：清本次会话的临时失败记忆；若已有可安装的新版立刻静默下载，从 off 切来或缓存过期时立刻查一次。
   */
  setMode(next: unknown): UpdateSettings {
    if (!isUpdateMode(next)) throw new Error("Bad request");
    if (!this.options.enabled) {
      throw new Error(
        this.options.unsupportedMessage?.() ??
          "Automatic update settings aren't available in this build.",
      );
    }
    if (next === this.mode) return this.settings();
    const prev = this.mode;
    this.mode = next;
    this.persist();
    const installer = this.options.installer();
    if (next === "off") {
      this.stopTimer();
      this.cancelAutoDownload(installer);
      installer.clearAutoFailure();
      this.manualRevealed = false;
      this.options.onUpdateChange();
    } else if (next === "prompt") {
      if (prev === "auto") {
        this.cancelAutoDownload(installer);
        installer.clearAutoFailure();
      }
      this.options.onUpdateChange();
      if (prev === "off") this.resumeChecking();
    } else {
      // 切回 auto：用户明确希望自动下载，允许本轮重新尝试此前因临时网络/代理失败的版本（仍尊重用户手动取消或坏包跳过）
      this.autoFailed.clear();
      this.maybeAutoDownload();
      this.options.onUpdateChange();
      if (prev === "off" || this.options.checker().isStale()) {
        this.resumeChecking();
      } else if (!this.timer) {
        this.schedule(this.options.checker().msUntilNextCheck() || this.retryIntervalMs());
      }
    }
    this.options.onSettingsChange();
    return this.settings();
  }

  /** 手动「检查更新」（状态栏或菜单）：在 off 模式下也照常检查并展示结果，不自动后台开下 */
  async checkNow(): Promise<{ checker: UpdateCheckerLike; info: UpdateInfo | null }> {
    const checker = this.options.checker();
    const info = await checker.checkNow().catch(() => null);
    if (info) this.manualRevealed = true;
    this.options.onUpdateChange();
    return { checker, info };
  }

  /** 用户点击「下载并更新」/「重试」：按手动下载执行（展示进度卡片） */
  startManualInstall(version: unknown): boolean {
    if (!this.options.enabled) return false;
    const visible = this.snapshot();
    if (!visible || visible.version !== version) return false;
    return this.options.installer().start(this.options.checker().installPackage(), { auto: false });
  }

  /** 用户点击「取消」：停止下载并记下跳过该版，不再对该版触发后台自动下载 */
  cancelInstall(): boolean {
    if (!this.options.enabled) return false;
    const installer = this.options.installer();
    const activeVersion = installer.activeVersion;
    const ok = installer.cancel();
    if (ok && activeVersion) {
      this.rememberAutoSkipped(activeVersion);
      this.options.log?.(`update mode: user canceled v${activeVersion}; skipping auto-download`);
    }
    return ok;
  }

  /** 「忽略这个版本」：若正在后台自动下载该版则先优雅取消 */
  dismiss(version: unknown): boolean {
    if (!this.options.enabled) return false;
    const visible = this.snapshot();
    if (!visible || visible.version !== version) return false;
    const installer = this.options.installer();
    if (installer.activeVersion === version && installer.isAuto) {
      this.cancelAutoDownload(installer);
      installer.clearAutoFailure();
    }
    const ok = this.options.checker().dismiss(version);
    if (ok) this.options.onUpdateChange();
    return ok;
  }

  /** 由 UpdateInstaller 状态变更回调通知：记录失败以防循环重试（坏包无论自动还是手动都持久化跳过） */
  onInstallerStateChange(version: string | undefined, state: InstallState): void {
    if (state.phase !== "failed" || !version) return;
    const permanent = PERMANENT_AUTO_FAILURES.has(state.reason);
    if (permanent) this.rememberAutoSkipped(version);
    if (state.auto) {
      this.autoFailed.add(version);
      this.options.log?.(
        `update mode: background download of v${version} failed (${state.reason}); suppressing auto-retry`,
      );
    } else if (permanent) {
      this.options.log?.(
        `update mode: manual download of v${version} failed (${state.reason}); skipping auto-download`,
      );
    }
  }

  /** 满足条件时静默启动后台下载 */
  maybeAutoDownload(): boolean {
    if (!this.options.enabled || this.disposed || this.mode !== "auto") return false;
    if (this.options.restartWait()) return false;
    if (this.options.installUnavailableReason()) return false;
    const checker = this.options.checker();
    const info = checker.current();
    if (!info) return false;
    if (this.autoSkipped.includes(info.version) || this.autoFailed.has(info.version)) return false;
    const pkg = checker.installPackage();
    if (!pkg) return false;
    const installer = this.options.installer();
    const view = installer.view(info.version, pkg);
    if (!view.available || view.state.phase !== "idle") return false;
    const started = installer.start(pkg, { auto: true });
    if (started) this.options.log?.(`update mode: auto-downloading v${info.version} in background`);
    return started;
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
  }

  private retryIntervalMs(): number {
    return this.options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  }

  private stopTimer(): void {
    if (this.timer === undefined) return;
    this.clearTimer(this.timer);
    this.timer = undefined;
  }

  private schedule(delayMs: number): void {
    this.stopTimer();
    if (this.disposed || !this.options.enabled || this.mode === "off") return;
    this.timer = this.setTimer(
      () => {
        this.timer = undefined;
        void this.runAutoCheck();
      },
      Math.max(0, delayMs),
    );
  }

  private resumeChecking(): void {
    const checker = this.options.checker();
    if (checker.isStale()) {
      this.stopTimer();
      void this.runAutoCheck();
    } else {
      this.schedule(checker.msUntilNextCheck() || this.retryIntervalMs());
    }
  }

  private currentMode(): UpdateMode {
    return this.mode;
  }

  private async runAutoCheck(): Promise<void> {
    if (this.disposed || !this.options.enabled || this.currentMode() === "off") return;
    const checker = this.options.checker();
    try {
      await checker.check();
    } catch {
      /* 静默跳过 */
    }
    if (this.disposed || this.currentMode() === "off") return;
    if (this.currentMode() === "auto") this.maybeAutoDownload();
    this.options.onUpdateChange();
    this.schedule(checker.msUntilNextCheck() || this.retryIntervalMs());
  }

  /** 系统因切模式或忽略版本取消后台自动下载：不把版本号记入 autoSkipped */
  private cancelAutoDownload(installer: UpdateInstallerLike): void {
    if (
      installer.isAuto &&
      (installer.phase === "downloading" || installer.phase === "verifying")
    ) {
      installer.cancel();
    }
  }

  private rememberAutoSkipped(version: string): void {
    if (!isValidVersion(version) || this.autoSkipped.includes(version)) return;
    this.autoSkipped = [...this.autoSkipped, version].slice(-MAX_AUTO_SKIPPED);
    this.persist();
  }

  private persist(): void {
    this.options.savePrefs({ mode: this.mode, autoSkipped: this.autoSkipped });
  }
}

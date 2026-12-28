import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { serverText, zhText, type RuntimeLoginSession, type ServerText } from "@superhive/protocol";
import { HiveError } from "./database.js";

export type RuntimeLoginLaunchSpec = {
  provider: "claude";
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
};

export type RuntimeLoginChild = {
  kill(signal?: NodeJS.Signals | number): boolean | void;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
};

export type RuntimeLoginSpawner = (spec: RuntimeLoginLaunchSpec) => RuntimeLoginChild;

export type RuntimeLoginManagerOptions = {
  prepare: (provider: "claude") => Promise<RuntimeLoginLaunchSpec>;
  checkLogin: (provider: "claude") => Promise<"yes" | "no" | "unknown">;
  spawn?: RuntimeLoginSpawner;
  onSucceeded?: (provider: "claude") => void;
  timeoutMs?: number;
  /** 进程尚未退出但已检测到登录态时的宽限时间，避免在 CLI 写完文件前提前结束进程 */
  graceMs?: number;
  now?: () => number;
};

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_GRACE_MS = 1_500;
const FORCE_KILL_DELAY_MS = 2_000;

const defaultSpawn: RuntimeLoginSpawner = (spec) => {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // 丢弃输出，避免子进程写满缓冲区后卡死，也不把输出内容暴露到接口或日志里
  child.stdout?.resume();
  child.stderr?.resume();
  return child;
};

type Entry = {
  gen: number;
  session: RuntimeLoginSession;
  child?: RuntimeLoginChild | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  waitForExit: boolean;
  loggedInSeenAt?: number | undefined;
  inFlight?: Promise<RuntimeLoginSession> | undefined;
};

function withError(
  base: RuntimeLoginSession,
  errorText: ServerText,
  finishedAt: string,
): RuntimeLoginSession {
  return {
    ...base,
    finishedAt,
    error: zhText(errorText),
    errorText,
  };
}

function errorTextFrom(error: unknown, fallback: ServerText): ServerText {
  if (error instanceof HiveError && error.text) return error.text;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT")
    return serverText("error.runtimeProfiles.loginCliMissing", { command: "claude" });
  return fallback;
}

/**
 * 在后台运行官方 CLI 登录命令（目前支持 `claude auth login`），让 CLI 直接拉起系统浏览器完成登录，
 * 同时跟踪进程退出、超时、取消与重新打开，并在登录完成后识别本机登录态。
 *
 * 并发安全：每个 provider 用单调代数（gen）+ 同步登记的 pending 占位和 inFlight 共享 Promise
 * 串行化启停；所有已启动子进程独立登记在 liveChildren 里，各自管理 SIGKILL 兜底，dispose 时全部回收。
 */
export class RuntimeLoginManager {
  private readonly prepare: RuntimeLoginManagerOptions["prepare"];
  private readonly checkLogin: RuntimeLoginManagerOptions["checkLogin"];
  private readonly spawn: RuntimeLoginSpawner;
  private readonly onSucceeded: RuntimeLoginManagerOptions["onSucceeded"];
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<"claude", Entry>();
  private readonly generations = new Map<"claude", number>();
  private readonly liveChildren = new Map<
    RuntimeLoginChild,
    ReturnType<typeof setTimeout> | undefined
  >();
  private disposed = false;

  constructor(options: RuntimeLoginManagerOptions) {
    this.prepare = options.prepare;
    this.checkLogin = options.checkLogin;
    this.spawn = options.spawn ?? defaultSpawn;
    this.onSucceeded = options.onSucceeded;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.now = options.now ?? Date.now;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private bumpGen(provider: "claude"): number {
    const next = (this.generations.get(provider) ?? 0) + 1;
    this.generations.set(provider, next);
    return next;
  }

  private clearTimeoutTimer(entry: Entry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private untrackChild(child: RuntimeLoginChild): void {
    const killer = this.liveChildren.get(child);
    if (killer) clearTimeout(killer);
    this.liveChildren.delete(child);
  }

  private trackChild(child: RuntimeLoginChild): void {
    this.liveChildren.set(child, undefined);
    const cleanup = () => this.untrackChild(child);
    child.once("exit", cleanup);
    child.once("error", cleanup);
  }

  private killChild(child: RuntimeLoginChild | undefined): void {
    if (!child || !this.liveChildren.has(child)) return;
    try {
      child.kill("SIGTERM");
    } catch {
      this.untrackChild(child);
      return;
    }
    if (process.platform !== "win32" && this.liveChildren.get(child) === undefined) {
      const killer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 进程已退出
        }
        this.untrackChild(child);
      }, FORCE_KILL_DELAY_MS);
      killer.unref?.();
      this.liveChildren.set(child, killer);
    }
  }

  private terminateEntry(entry: Entry): void {
    this.clearTimeoutTimer(entry);
    entry.inFlight = undefined;
    const child = entry.child;
    entry.child = undefined;
    this.killChild(child);
  }

  start(
    provider: "claude",
    options: { reopen?: boolean | undefined; reauthenticate?: boolean | undefined } = {},
  ): Promise<RuntimeLoginSession> {
    if (this.disposed) {
      return Promise.resolve({ provider, state: "cancelled", finishedAt: this.stamp() });
    }

    const existing = this.entries.get(provider);
    if (existing?.session.state === "pending" && !options.reopen) {
      // 设置页可能正在探测旧记录。复用同一次登录时，以失败卡要求的重新授权为准。
      if (options.reauthenticate) existing.waitForExit = true;
      if (existing.inFlight) return existing.inFlight;
      return this.status(provider);
    }

    // 同步推进代数并登记占位，阻止并发 start 或中途 cancel/reopen 产生孤儿进程
    const gen = this.bumpGen(provider);
    if (existing) this.terminateEntry(existing);

    const id = randomUUID();
    const at = this.stamp();
    const entry: Entry = {
      gen,
      waitForExit: !!options.reauthenticate,
      session: { provider, state: "pending", id, startedAt: at },
    };
    this.entries.set(provider, entry);

    const isActive = () =>
      !this.disposed &&
      this.generations.get(provider) === gen &&
      this.entries.get(provider) === entry &&
      entry.session.state === "pending";

    const currentSnapshot = (): RuntimeLoginSession => ({
      ...(this.entries.get(provider)?.session ?? {
        provider,
        state: "cancelled",
        finishedAt: this.stamp(),
      }),
    });

    const launch = (async (): Promise<RuntimeLoginSession> => {
      const logged = entry.waitForExit
        ? undefined
        : await this.checkLogin(provider).catch(() => "no" as const);
      if (!isActive()) return currentSnapshot();

      // 等待期间可能收到重新登录请求，旧凭据不能代替本次 CLI 成功退出。
      if (logged === "yes" && !entry.waitForExit) {
        entry.inFlight = undefined;
        entry.session = {
          provider,
          state: "succeeded",
          id,
          startedAt: at,
          finishedAt: this.stamp(),
        };
        this.onSucceeded?.(provider);
        return { ...entry.session };
      }

      let spec: RuntimeLoginLaunchSpec;
      try {
        spec = await this.prepare(provider);
      } catch (error) {
        if (!isActive()) return currentSnapshot();
        entry.inFlight = undefined;
        entry.session = withError(
          { provider, state: "failed", id, startedAt: at },
          errorTextFrom(error, serverText("error.runtimeProfiles.loginFailed")),
          this.stamp(),
        );
        return { ...entry.session };
      }
      if (!isActive()) return currentSnapshot();

      let child: RuntimeLoginChild;
      try {
        child = this.spawn(spec);
      } catch (error) {
        if (!isActive()) return currentSnapshot();
        entry.inFlight = undefined;
        entry.session = withError(
          { provider, state: "failed", id, startedAt: at },
          errorTextFrom(error, serverText("error.runtimeProfiles.loginFailed")),
          this.stamp(),
        );
        return { ...entry.session };
      }

      this.trackChild(child);
      if (!isActive()) {
        this.killChild(child);
        return currentSnapshot();
      }

      entry.child = child;
      entry.inFlight = undefined;

      entry.timer = setTimeout(() => {
        if (!isActive()) return;
        this.terminateEntry(entry);
        entry.session = withError(
          { ...entry.session, state: "timed_out" },
          serverText("error.runtimeProfiles.loginTimedOut"),
          this.stamp(),
        );
      }, this.timeoutMs);
      entry.timer.unref?.();

      child.once("error", (error) => {
        this.clearTimeoutTimer(entry);
        entry.child = undefined;
        if (!isActive()) return;
        entry.session = withError(
          { ...entry.session, state: "failed" },
          errorTextFrom(error, serverText("error.runtimeProfiles.loginFailed")),
          this.stamp(),
        );
      });

      child.once("exit", (code) => {
        this.clearTimeoutTimer(entry);
        entry.child = undefined;
        if (!isActive()) return;
        if (code === 0) {
          void this.checkLogin(provider).then(
            (login) => {
              if (!isActive()) return;
              if (login !== "no") {
                entry.session = {
                  ...entry.session,
                  state: "succeeded",
                  finishedAt: this.stamp(),
                };
                this.onSucceeded?.(provider);
              } else {
                entry.session = withError(
                  { ...entry.session, state: "failed" },
                  serverText("error.runtimeProfiles.loginNotDetected"),
                  this.stamp(),
                );
              }
            },
            () => {
              if (!isActive()) return;
              entry.session = withError(
                { ...entry.session, state: "failed" },
                serverText("error.runtimeProfiles.loginFailed"),
                this.stamp(),
              );
            },
          );
          return;
        }
        entry.session = withError(
          { ...entry.session, state: "failed" },
          serverText("error.runtimeProfiles.loginFailed"),
          this.stamp(),
        );
      });

      return { ...entry.session };
    })();

    entry.inFlight = launch;
    return launch;
  }

  async status(provider: "claude"): Promise<RuntimeLoginSession> {
    const entry = this.entries.get(provider);
    if (!entry) return { provider, state: "idle" };
    if (entry.session.state === "pending" && !entry.inFlight && !entry.waitForExit) {
      const gen = entry.gen;
      const login = await this.checkLogin(provider).catch(() => "no" as const);
      if (
        this.disposed ||
        this.generations.get(provider) !== gen ||
        this.entries.get(provider) !== entry ||
        entry.waitForExit ||
        entry.session.state !== "pending"
      ) {
        return { ...(this.entries.get(provider)?.session ?? { provider, state: "idle" }) };
      }
      if (login === "yes") {
        if (entry.loggedInSeenAt === undefined) {
          entry.loggedInSeenAt = this.now();
        } else if (this.now() - entry.loggedInSeenAt >= this.graceMs) {
          this.terminateEntry(entry);
          entry.session = {
            ...entry.session,
            state: "succeeded",
            finishedAt: this.stamp(),
          };
          this.onSucceeded?.(provider);
        }
      } else {
        entry.loggedInSeenAt = undefined;
      }
    }
    return { ...entry.session };
  }

  cancel(provider: "claude"): RuntimeLoginSession {
    this.bumpGen(provider);
    const entry = this.entries.get(provider);
    if (!entry) return { provider, state: "idle" };
    if (entry.session.state === "pending") {
      this.terminateEntry(entry);
      entry.session = {
        ...entry.session,
        state: "cancelled",
        finishedAt: this.stamp(),
      };
    }
    return { ...entry.session };
  }

  dispose(): void {
    this.disposed = true;
    for (const provider of this.entries.keys()) {
      this.bumpGen(provider);
    }
    for (const entry of this.entries.values()) {
      this.clearTimeoutTimer(entry);
      entry.inFlight = undefined;
      entry.child = undefined;
    }
    this.entries.clear();
    for (const child of [...this.liveChildren.keys()]) {
      this.killChild(child);
    }
  }
}

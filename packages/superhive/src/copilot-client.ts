import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { independentProcessEnv } from "./agent-session-env.js";
import { defaultCommandRunner, type CommandRunner } from "./command-runner.js";
import { copilotHiveMcpConfig, type HiveMcpConnection } from "./hive-mcp-config.js";
import type { QuotaWindow } from "./hive-protocol.js";
import { copilotQuota, quotaReporter } from "./quota.js";
import { classifyText, isUpstreamKind } from "./failure.js";
import {
  AgentCancelledError,
  AgentUpstreamError,
  type AgentAccessMode,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";
import { commandFor } from "./windows-command.js";

const DEFAULT_QUOTA_TIMEOUT_MS = 20_000;
const MAX_RPC_HEADER_BYTES = 16 * 1024;
const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
const FORCE_KILL_GRACE_MS = 2_000;

type CopilotEvent = {
  type?: string;
  data?: {
    sessionId?: string;
    content?: string;
    quotaSnapshots?: unknown;
  };
};

export type CopilotRpcExit = {
  code: number | null;
  signal: string | null;
  error?: Error;
};

/** `copilot --headless --stdio` 的字节流子进程抽象（Content-Length JSON-RPC 2.0），便于测试注入 */
export type CopilotRpcProcess = {
  write(data: Buffer | string): void;
  onStdout(listener: (chunk: Buffer) => void): void;
  onExit(listener: (exit: CopilotRpcExit) => void): void;
  kill(): void;
};

export type CopilotRpcSpawner = (
  command: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string>; baseEnv?: NodeJS.ProcessEnv },
) => CopilotRpcProcess;

export type CopilotQuotaQueryOptions = {
  /** 继承或覆盖的环境变量（默认 process.env）；绝不修改 HOME */
  env?: NodeJS.ProcessEnv;
  /** 单次查询超时（毫秒，默认 20 秒，低于 Server 25 秒上限） */
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  spawner?: CopilotRpcSpawner;
};

function encodeJsonRpcFrame(payload: unknown): string {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function findHeaderEnd(buffer: Buffer): { index: number; separatorLength: number } | undefined {
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  if (crlf === -1 && lf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, separatorLength: 4 };
  return { index: lf, separatorLength: 2 };
}

/** 仅在明确启用离线模式或环境变量 BYOK（且未用 providers 文件覆盖）时跳过 GitHub 官方额度查询 */
export function isCopilotByokOrOffline(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COPILOT_OFFLINE?.trim().toLowerCase() === "true") return true;
  if (env.COPILOT_PROVIDER_BASE_URL?.trim() && !env.COPILOT_PROVIDERS_CONFIG?.trim()) return true;
  return false;
}

const spawnCopilotRpcProcess: CopilotRpcSpawner = (command, args, options) => {
  const resolved = commandFor(command, args);
  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // 不带父会话印记，保留真实 HOME（macOS 上改 HOME 会触发钥匙串弹窗）
    env: independentProcessEnv(options.env, options.baseEnv ? { base: options.baseEnv } : {}),
  });
  const stdoutListeners: Array<(chunk: Buffer) => void> = [];
  const exitListeners: Array<(exit: CopilotRpcExit) => void> = [];
  let exited = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const emitExit = (exit: CopilotRpcExit) => {
    if (exited) return;
    exited = true;
    if (forceKillTimer) clearTimeout(forceKillTimer);
    for (const listener of exitListeners) listener(exit);
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    for (const listener of stdoutListeners) listener(chunk);
  });
  // 排空 stderr 防止缓冲区写满卡住子进程，也不向外透传原始诊断或凭据
  child.stderr!.resume();
  child.stdin!.on("error", () => undefined);
  child.on("error", (error) => emitExit({ code: null, signal: null, error }));
  child.on("close", (code, signal) => emitExit({ code, signal }));

  return {
    write(data) {
      if (!exited && child.stdin!.writable) child.stdin!.write(data);
    },
    onStdout(listener) {
      stdoutListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill() {
      if (exited) return;
      try {
        child.stdin?.end();
      } catch {
        // 管道已关闭时忽略
      }
      child.kill("SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          if (!exited) child.kill("SIGKILL");
        }, FORCE_KILL_GRACE_MS);
        forceKillTimer.unref?.();
      }
    },
  };
};

/**
 * 通过 `copilot --headless --stdio` 调用只读 JSON-RPC 方法 `account.getQuota` 读取原始 `quotaSnapshots`。
 * 不创建会话、不发起模型请求、不改登录，保留真实 HOME；查询失败、超时、旧 CLI 不支持或格式异常均返回 undefined。
 */
export async function readCopilotQuotaSnapshots(
  command = "copilot",
  options: CopilotQuotaQueryOptions = {},
): Promise<unknown> {
  const inheritedEnv = options.env ?? process.env;
  if (options.signal?.aborted || isCopilotByokOrOffline(inheritedEnv)) return undefined;

  let queryCwd: string;
  try {
    queryCwd = await mkdtemp(path.join(tmpdir(), "hive-copilot-quota-"));
  } catch {
    return undefined;
  }

  const cleanupDir = () => rm(queryCwd, { recursive: true, force: true }).catch(() => undefined);
  const spawner = options.spawner ?? spawnCopilotRpcProcess;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
  const launchEnv: Record<string, string> = { CI: "1", NO_BROWSER: "1" };

  try {
    // mkdtemp 让出事件循环期间若信号已中止，直接早退并交由 finally 清理临时目录，不再拉起子进程
    if (options.signal?.aborted) return undefined;
    return await new Promise<unknown>((resolve) => {
      let proc: CopilotRpcProcess;
      try {
        proc = spawner(command, ["--headless", "--stdio"], {
          cwd: queryCwd,
          env: launchEnv,
          ...(options.env ? { baseEnv: options.env } : {}),
        });
      } catch {
        resolve(undefined);
        return;
      }

      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let buffer: Buffer = Buffer.alloc(0);

      const finish = (value?: unknown) => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
        try {
          proc.kill();
        } catch {
          // 进程已退出时忽略
        }
        resolve(value);
      };

      const onAbort = () => finish(undefined);
      if (options.signal) {
        if (options.signal.aborted) {
          finish(undefined);
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();

      proc.onExit(() => {
        finish(undefined);
        void cleanupDir();
      });

      proc.onStdout((chunk) => {
        if (done || !chunk.length) return;
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

        while (!done) {
          const headerEnd = findHeaderEnd(buffer);
          if (!headerEnd) {
            if (buffer.length > MAX_RPC_HEADER_BYTES) finish(undefined);
            break;
          }
          if (headerEnd.index > MAX_RPC_HEADER_BYTES) {
            finish(undefined);
            return;
          }
          const headerText = buffer.subarray(0, headerEnd.index).toString("latin1");
          const match = headerText.match(/(?:^|\r?\n)content-length\s*:\s*(\d+)\s*(?:\r?\n|$)/i);
          if (!match) {
            finish(undefined);
            return;
          }
          const contentLength = Number(match[1]);
          if (
            !Number.isSafeInteger(contentLength) ||
            contentLength < 0 ||
            contentLength > MAX_RPC_BODY_BYTES
          ) {
            finish(undefined);
            return;
          }
          const bodyStart = headerEnd.index + headerEnd.separatorLength;
          if (buffer.length < bodyStart + contentLength) break;
          const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
          buffer = buffer.subarray(bodyStart + contentLength);

          let parsed: unknown;
          try {
            parsed = JSON.parse(bodyText);
          } catch {
            finish(undefined);
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const message = parsed as Record<string, unknown>;
          if (message.method !== undefined) {
            if (message.id !== undefined) {
              try {
                proc.write(
                  encodeJsonRpcFrame({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: { code: -32601, message: "unsupported" },
                  }),
                );
              } catch {
                // 写入失败交由 onExit 收尾
              }
            }
            continue;
          }
          if (message.id === 1) {
            if (message.error !== undefined && message.error !== null) {
              finish(undefined);
              return;
            }
            const result = message.result;
            const snapshots =
              result && typeof result === "object" && !Array.isArray(result)
                ? (result as Record<string, unknown>).quotaSnapshots
                : undefined;
            finish(snapshots);
            return;
          }
        }
      });

      if (done) return;
      try {
        proc.write(
          encodeJsonRpcFrame({
            jsonrpc: "2.0",
            id: 1,
            method: "account.getQuota",
            params: {},
          }),
        );
      } catch {
        finish(undefined);
      }
    });
  } finally {
    await cleanupDir();
  }
}

/**
 * 读取并解析本机 Copilot CLI 的订阅额度窗口（供 Bridge 与离线直查共用）。
 * 仅在存在有效窗口时返回带时间戳的读数；失败、超时、旧 CLI 不支持或无有效字段时返回 undefined，绝不误报 0。
 */
export async function readCopilotQuota(
  command = "copilot",
  options: CopilotQuotaQueryOptions = {},
): Promise<QuotaWindow[] | undefined> {
  const snapshots = await readCopilotQuotaSnapshots(command, options);
  const readings = copilotQuota(snapshots);
  if (!readings.length) return undefined;
  const at = new Date((options.now ?? Date.now)()).toISOString();
  return readings.map((reading) => ({ ...reading, at }));
}

function parseJsonLines(output: string): CopilotEvent[] {
  const events: CopilotEvent[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as CopilotEvent);
    } catch {
      // JSON mode can still include a diagnostic line; ignore it.
    }
  }
  return events;
}

/** 新会话或需要刷新规则时才把规则拼进消息，避免每轮重复堆积在会话历史里 */
function withInstructions(input: AgentReplyInput): string {
  return !input.threadId || input.refreshInstructions
    ? `${input.instructions}\n\n---\n\n${input.prompt}`
    : input.prompt;
}

/**
 * 受限档不让会话连到 GitHub 云端：老版本用 --no-remote（同时关掉远程操控和会话同步），
 * 1.0.103 起去掉了它（再传就直接退出），远程操控只能在交互界面里 /remote on 打开，
 * 剩下的会话同步改由 --sync-session=off 关闭。按 --help 里有哪个参数来选，两个都没有就不传
 */
export type CopilotCloudFlag = "--sync-session=off" | "--no-remote" | undefined;

export function copilotCloudFlag(help: string): CopilotCloudFlag {
  if (/--sync-session(?![\w-])/.test(help)) return "--sync-session=off";
  if (/--no-remote(?![\w-])/.test(help)) return "--no-remote";
  return undefined;
}

/** 参数被 CLI 拒绝（升级后去掉了、或还不认识）：这时什么都还没执行，可以重新探测后再跑一次 */
function isRejectedCloudFlag(message: string): boolean {
  return /--no-remote was removed|unexpected argument '--(?:sync-session|no-remote)|unknown option '?--(?:sync-session|no-remote)/i.test(
    message,
  );
}

export class CopilotResponder implements AgentResponder {
  /** Copilot 默认会自动升级：探测结果只在被 CLI 拒绝时作废，下一次重新看 --help */
  private cloudFlag: Promise<CopilotCloudFlag> | undefined;
  private activeTurns = 0;
  private closed = false;
  private readonly quotaAbort = new AbortController();
  readonly refreshQuota?: NonNullable<AgentResponder["refreshQuota"]>;

  constructor(
    private readonly options: {
      command: string;
      cwd: string;
      hive: HiveMcpConnection;
      access?: AgentAccessMode;
      model?: string;
      /** Bridge 下载附件的缓存目录：Copilot 的文件工具默认碰不到 cwd 以外，要 --add-dir 放行才能看用户贴的图 */
      attachmentDir?: string;
      runner?: CommandRunner;
      /** 读取 `account.getQuota` 的子进程工厂（测试注入）；默认拉起 `copilot --headless --stdio` */
      quotaSpawner?: CopilotRpcSpawner;
      /** `account.getQuota` 单次查询超时（毫秒，默认 20 秒） */
      quotaTimeoutMs?: number;
      /** 供额度查询使用的基础环境变量（测试注入，默认 process.env） */
      env?: NodeJS.ProcessEnv;
    },
  ) {
    // 与 Codex / agy 一致：显式启用 BYOK 或离线模式的进程不查 GitHub Copilot 官方账号额度
    const canQueryOfficial = () => !isCopilotByokOrOffline(this.options.env ?? process.env);
    if (canQueryOfficial()) {
      this.refreshQuota = async () => {
        if (this.closed || this.activeTurns > 0 || !canQueryOfficial()) return undefined;
        const quota = await readCopilotQuota(this.options.command, {
          ...(this.options.env ? { env: this.options.env } : {}),
          ...(this.options.quotaSpawner ? { spawner: this.options.quotaSpawner } : {}),
          ...(this.options.quotaTimeoutMs !== undefined
            ? { timeoutMs: this.options.quotaTimeoutMs }
            : {}),
          signal: this.quotaAbort.signal,
        });
        if (this.closed || this.activeTurns > 0) return undefined;
        return quota;
      };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.quotaAbort.abort();
  }

  private detectCloudFlag(runner: CommandRunner): Promise<CopilotCloudFlag> {
    this.cloudFlag ??= runner(this.options.command, ["--help"], { cwd: this.options.cwd }).then(
      (result) => copilotCloudFlag(`${result.stdout}\n${result.stderr}`),
      // 探测失败（比如命令不存在）不在这里报错：真正执行时会给出准确的原因
      () => undefined,
    );
    return this.cloudFlag;
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    this.activeTurns++;
    try {
      const runner = this.options.runner ?? defaultCommandRunner;
      const restricted = (this.options.access ?? "read-only") !== "full";
      let cloudFlag = restricted ? await this.detectCloudFlag(runner) : undefined;
      try {
        return await this.run(input, runner, cloudFlag);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!restricted || !isRejectedCloudFlag(message)) throw error;
        this.cloudFlag = undefined;
        cloudFlag = await this.detectCloudFlag(runner);
        return this.run(input, runner, cloudFlag);
      }
    } finally {
      this.activeTurns--;
    }
  }

  private async run(
    input: AgentReplyInput,
    runner: CommandRunner,
    cloudFlag: CopilotCloudFlag,
  ): Promise<AgentReply> {
    const sessionId = input.threadId ?? randomUUID();
    const access = this.options.access ?? "read-only";
    const mcpDir = mkdtempSync(path.join(tmpdir(), "hive-copilot-mcp-"));
    const mcpFile = path.join(mcpDir, "mcp.json");
    writeFileSync(mcpFile, copilotHiveMcpConfig(this.options.hive), { mode: 0o600 });
    // 提示走标准输入（不带 -p 时 Copilot 读管道输入）：放在参数里会受命令行长度限制，
    // Windows 上 32767 字符，十几条长消息就超了，也会出现在进程列表里
    const args = [
      "--output-format",
      "json",
      "--stream",
      "off",
      "--mode",
      access === "read-only" ? "plan" : "interactive",
      // 配置里有 Hive token：写进只有自己能读的临时文件、用 @路径 传，放在参数里会被同机其他用户通过 ps 看到
      "--additional-mcp-config",
      `@${mcpFile}`,
      "--allow-tool=hive",
      "--no-custom-instructions",
      "--no-ask-user",
      // --resume 只能恢复已存在的 session；首次会话需用 --session-id 创建新 session。
      input.threadId ? `--resume=${sessionId}` : `--session-id=${sessionId}`,
    ];
    if (access === "read-only") {
      args.push(
        "--disable-builtin-mcps",
        "--deny-tool=write",
        "--deny-tool=shell",
        "--disallow-temp-dir",
      );
    } else if (access === "workspace") {
      args.push(
        "--disable-builtin-mcps",
        "--allow-tool=write",
        "--allow-tool=shell",
        "--disallow-temp-dir",
      );
    } else {
      args.push("--allow-all");
    }
    // 只读档照旧 deny write/shell，放行目录只让它能读到附件；没放行时 view 被拒，它还会凭文件名瞎猜
    if (this.options.attachmentDir && access !== "full")
      args.push(`--add-dir=${this.options.attachmentDir}`);
    if (cloudFlag) args.push(cloudFlag);
    // 每轮都是新进程：设置里改的模型、「换个模型重试」都按轮生效
    const model = input.model ?? this.options.model;
    if (model) args.push("--model", model);
    // 思考强度：Agent 设置或「换个模型重试」选的才传，否则沿用 CLI 自己的配置
    if (input.effort) args.push("--reasoning-effort", input.effort);

    let result;
    try {
      result = await runner(this.options.command, args, {
        cwd: this.options.cwd,
        input: withInstructions(input),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (error instanceof AgentCancelledError) throw error;
      const message = `GitHub Copilot 执行失败：${error instanceof Error ? error.message : String(error)}`;
      // 没有结构化的失败信息，只能看 CLI 的原话：认得出的上游出错（断网、限流、额度、认证……）交给 Bridge 按分类处理。
      // 会话只在续接已有会话时带上：新会话可能还没建起来，下次续接会找不到
      const kind = classifyText(message);
      if (isUpstreamKind(kind)) {
        throw new AgentUpstreamError(message.slice(0, 240), input.threadId, kind);
      }
      throw new Error(message, { cause: error });
    } finally {
      rmSync(mcpDir, { recursive: true, force: true });
    }
    const events = parseJsonLines(result.stdout);
    const readings = events
      .filter((event) => event.type === "assistant.usage" && event.data?.quotaSnapshots)
      .map((event) => copilotQuota(event.data?.quotaSnapshots))
      .filter((items) => items.length > 0)
      .at(-1);
    if (readings) quotaReporter(input.onQuota)(readings);
    const text = events
      .filter((event) => event.type === "assistant.message" && event.data?.content?.trim())
      .at(-1)?.data?.content;
    const reportedSessionId = events.find((event) => event.type === "session.start")?.data
      ?.sessionId;
    if (!text?.trim()) {
      throw new Error(
        `GitHub Copilot 没有返回可发送的文本：${result.stderr.trim() || result.stdout.trim().slice(-300)}`,
      );
    }
    return { text, threadId: reportedSessionId ?? sessionId };
  }
}

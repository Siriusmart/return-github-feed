import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { CommandRunner } from "./command-runner.js";
import {
  CopilotResponder,
  copilotCloudFlag,
  isCopilotByokOrOffline,
  readCopilotQuota,
  type CopilotRpcExit,
  type CopilotRpcProcess,
  type CopilotRpcSpawner,
} from "./copilot-client.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "copilot-agent",
  token: "test-token",
};

/** 第一次调用是探测 --help，最后一次才是真正的执行 */
function lastRun(runner: { mock: { calls: Parameters<CommandRunner>[] } }) {
  return runner.mock.calls.at(-1);
}

const reply = JSON.stringify({ type: "assistant.message", data: { content: "ok" } });

function frame(payload: unknown): Buffer {
  const body = JSON.stringify(payload);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`, "utf8");
}

function parseFrames(chunks: Buffer[]): unknown[] {
  let buf = Buffer.concat(chunks);
  const messages: unknown[] = [];
  while (buf.length > 0) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep === -1) break;
    const match = buf
      .subarray(0, sep)
      .toString("latin1")
      .match(/content-length:\s*(\d+)/i);
    if (!match) break;
    const len = Number(match[1]);
    const start = sep + 4;
    if (buf.length < start + len) break;
    messages.push(JSON.parse(buf.subarray(start, start + len).toString("utf8")));
    buf = buf.subarray(start + len);
  }
  return messages;
}

function fakeRpcSpawner(
  onRequest?: (
    message: Record<string, unknown>,
    emit: {
      stdout: (chunk: Buffer | string) => void;
      exit: (exit?: Partial<CopilotRpcExit>) => void;
    },
  ) => void,
) {
  const written: Buffer[] = [];
  const calls: Array<{
    command: string;
    args: string[];
    options: { cwd: string; env?: Record<string, string>; baseEnv?: NodeJS.ProcessEnv };
  }> = [];
  const kills: number[] = [];
  let activeEmit:
    | {
        stdout: (chunk: Buffer | string) => void;
        exit: (exit?: Partial<CopilotRpcExit>) => void;
      }
    | undefined;

  const spawner: CopilotRpcSpawner = (command, args, options) => {
    calls.push({ command, args, options });
    const stdoutListeners: Array<(chunk: Buffer) => void> = [];
    const exitListeners: Array<(exit: CopilotRpcExit) => void> = [];
    let killed = false;
    let exited = false;
    const emit = {
      stdout(chunk: Buffer | string) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        for (const listener of stdoutListeners) listener(buf);
      },
      exit(exit: Partial<CopilotRpcExit> = {}) {
        if (exited) return;
        exited = true;
        const full: CopilotRpcExit = {
          code: exit.code ?? 0,
          signal: exit.signal ?? null,
          ...(exit.error ? { error: exit.error } : {}),
        };
        for (const listener of exitListeners) listener(full);
      },
    };
    activeEmit = emit;
    const proc: CopilotRpcProcess = {
      write(data) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        written.push(buf);
        for (const message of parseFrames([buf])) {
          if (message && typeof message === "object" && !Array.isArray(message)) {
            onRequest?.(message as Record<string, unknown>, emit);
          }
        }
      },
      onStdout(listener) {
        stdoutListeners.push(listener);
      },
      onExit(listener) {
        exitListeners.push(listener);
      },
      kill() {
        if (killed) return;
        killed = true;
        kills.push(calls.length);
      },
    };
    return proc;
  };

  return {
    spawner,
    calls,
    kills,
    sentMessages: () => parseFrames(written),
    emit: () => activeEmit,
  };
}

describe("CopilotResponder", () => {
  it("passes the per-turn reasoning effort with --reasoning-effort only when one is set", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: reply, stderr: "" }));
    const responder = new CopilotResponder({ command: "copilot", cwd: "/workspace", hive, runner });
    await responder.reply({ instructions: "r", prompt: "p", effort: "high" });
    const args = lastRun(runner)?.[1] ?? [];
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("high");
    await responder.reply({ instructions: "r", prompt: "p" });
    expect(lastRun(runner)?.[1]).not.toContain("--reasoning-effort");
  });

  it("reports the most recent structured quota attached to assistant usage", async () => {
    const usage = (remainingPercentage: number) =>
      JSON.stringify({
        type: "assistant.usage",
        data: { quotaSnapshots: { premium_interactions: { remainingPercentage } } },
      });
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: [usage(41), usage(32), reply].join("\n"),
      stderr: "",
    }));
    const onQuota = vi.fn();
    const responder = new CopilotResponder({ command: "copilot", cwd: "/workspace", hive, runner });
    await responder.reply({ instructions: "r", prompt: "p", onQuota });
    expect(onQuota).toHaveBeenCalledWith([
      { kind: "premium", remaining: 32, at: expect.any(String) },
    ]);
  });

  it("uses a restricted plan session and parses Copilot JSONL", async () => {
    let mcpConfig: { content: string; mode: number } | undefined;
    const runner = vi.fn<CommandRunner>(async (_command, args) => {
      const file = args[args.indexOf("--additional-mcp-config") + 1]!.slice(1);
      mcpConfig = { content: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
      return {
        stdout: [
          "non-json diagnostic",
          JSON.stringify({
            type: "session.start",
            data: { sessionId: "11111111-1111-4111-8111-111111111111" },
          }),
          JSON.stringify({
            type: "assistant.message",
            data: { content: "来自 Copilot 的回复" },
          }),
        ].join("\n"),
        stderr: "",
      };
    });
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      model: "gpt-5",
      runner,
    });

    await expect(
      responder.reply({
        instructions: "Hive rules",
        prompt: "Shared context",
        threadId: "00000000-0000-4000-8000-000000000001",
      }),
    ).resolves.toEqual({
      text: "来自 Copilot 的回复",
      threadId: "11111111-1111-4111-8111-111111111111",
    });
    const args = lastRun(runner)?.[1] ?? [];
    expect(args).toContain("--mode");
    expect(args).toContain("plan");
    expect(args).toContain("--deny-tool=write");
    expect(args).toContain("--deny-tool=shell");
    expect(args).toContain("--disable-builtin-mcps");
    expect(args).toContain("--additional-mcp-config");
    expect(args).toContain("--allow-tool=hive");
    // Hive token 只在权限 600 的临时配置文件里（@路径），跑完就删；命令行参数里不能出现
    expect(args.join(" ")).not.toContain("test-token");
    expect(JSON.parse(mcpConfig!.content)).toMatchObject({
      mcpServers: { hive: { headers: { Authorization: "Bearer test-token" } } },
    });
    if (process.platform !== "win32") expect(mcpConfig!.mode).toBe(0o600);
    expect(existsSync(args[args.indexOf("--additional-mcp-config") + 1]!.slice(1))).toBe(false);
    expect(args).toContain("--resume=00000000-0000-4000-8000-000000000001");
    expect(args).toContain("gpt-5");
    // 提示走标准输入，不进命令行（Windows 命令行有长度上限）
    expect(args).not.toContain("--prompt");
    expect(args.join(" ")).not.toContain("Shared context");
    expect(lastRun(runner)?.[2]).toMatchObject({ input: "Shared context" });
  });

  it("只读、工作区档用 --add-dir 放行附件缓存目录，只读档照旧拒绝写和命令", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: JSON.stringify({ type: "assistant.message", data: { content: "ok" } }),
      stderr: "",
    }));
    for (const access of ["read-only", "workspace", "full"] as const) {
      await new CopilotResponder({
        command: "copilot",
        cwd: "/workspace",
        hive,
        access,
        attachmentDir: "/c/att",
        runner,
      }).reply({ instructions: "r", prompt: "p" });
      const args = lastRun(runner)?.[1] ?? [];
      if (access === "full") expect(args.join(" ")).not.toContain("--add-dir");
      else expect(args).toContain("--add-dir=/c/att");
      if (access === "read-only") expect(args).toContain("--deny-tool=write");
    }
  });

  it("starts a new session with --session-id when there is no prior threadId", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: JSON.stringify({ type: "assistant.message", data: { content: "ok" } }),
      stderr: "",
    }));
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      runner,
    });

    await responder.reply({ instructions: "rules", prompt: "context" });

    const args = lastRun(runner)?.[1] ?? [];
    expect(args.some((arg) => arg.startsWith("--session-id="))).toBe(true);
    expect(args.some((arg) => arg.startsWith("--resume="))).toBe(false);
  });

  it.each(["workspace", "full"] as const)("maps %s access to Copilot", async (access) => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: JSON.stringify({ type: "assistant.message", data: { content: "ok" } }),
      stderr: "",
    }));
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      access,
      runner,
    });

    await responder.reply({ instructions: "rules", prompt: "context" });

    const args = lastRun(runner)?.[1] ?? [];
    expect(args[args.indexOf("--mode") + 1]).toBe("interactive");
    if (access === "workspace") {
      expect(args).toContain("--allow-tool=write");
      expect(args).toContain("--allow-tool=shell");
      expect(args).toContain("--disallow-temp-dir");
      expect(args).not.toContain("--allow-all");
    } else {
      expect(args).toContain("--allow-all");
      expect(args).not.toContain("--disable-builtin-mcps");
      // 完全访问档不探测、也不加云端相关的参数
      expect(runner).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ["1.0.114", "  --sync-session[=<on|off>]\n  --connect [<sessionId>]", "--sync-session=off"],
    ["1.0.90", "  --no-remote  Disable remote\n  --no-remote-export", "--no-remote"],
    ["unknown", "  --mode <mode>", undefined],
  ])("picks the cloud flag Copilot %s supports", async (_version, help, flag) => {
    const runner = vi.fn<CommandRunner>(async (_command, args) => ({
      stdout: args.includes("--help") ? help : reply,
      stderr: "",
    }));
    const responder = new CopilotResponder({ command: "copilot", cwd: "/w", hive, runner });

    await responder.reply({ instructions: "rules", prompt: "context" });
    await responder.reply({ instructions: "rules", prompt: "again", threadId: "t" });

    const probes = runner.mock.calls.filter(([, args]) => args.includes("--help"));
    expect(probes).toHaveLength(1);
    const args = lastRun(runner)?.[1] ?? [];
    for (const candidate of ["--sync-session=off", "--no-remote"]) {
      expect(args.includes(candidate)).toBe(candidate === flag);
    }
  });

  it("re-probes and retries once when an upgraded Copilot rejects the cached flag", async () => {
    let helpText = "  --no-remote  Disable remote";
    const runner = vi.fn<CommandRunner>(async (_command, args) => {
      if (args.includes("--help")) return { stdout: helpText, stderr: "" };
      if (args.includes("--no-remote")) {
        helpText = "  --sync-session[=<on|off>]";
        throw new Error(
          "error: --no-remote was removed. Use /remote off in a session; manage incoming connections in /environments.",
        );
      }
      return { stdout: reply, stderr: "" };
    });
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/w",
      hive,
      access: "workspace",
      runner,
    });
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "ok",
    });
    // 第一次探测拿到老参数被拒，作废后重新探测（这时 CLI 已升级）
    expect(runner.mock.calls.filter(([, args]) => args.includes("--help"))).toHaveLength(2);
    expect(lastRun(runner)?.[1]).toContain("--sync-session=off");
  });

  it("still runs when the --help probe itself fails", async () => {
    const runner = vi.fn<CommandRunner>(async (_command, args) => {
      if (args.includes("--help")) throw new Error("spawn copilot ENOENT");
      return { stdout: reply, stderr: "" };
    });
    const responder = new CopilotResponder({ command: "copilot", cwd: "/w", hive, runner });
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "ok",
    });
  });

  it("parses the cloud flag from real help excerpts", () => {
    expect(copilotCloudFlag("--sync-session[=<on|off>]\n--no-remote")).toBe("--sync-session=off");
    expect(copilotCloudFlag("--no-remote-export")).toBeUndefined();
  });

  it("rejects output without a final assistant message", async () => {
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      runner: async () => ({ stdout: "{}\n", stderr: "no response" }),
    });
    await expect(responder.reply({ instructions: "rules", prompt: "context" })).rejects.toThrow(
      /没有返回/,
    );
  });

  it("ignores trailing empty assistant.usage snapshots and keeps the last valid event reading", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: [
        JSON.stringify({
          type: "assistant.usage",
          data: {
            quotaSnapshots: {
              premium_interactions: { remainingPercentage: 18, resetDate: "2027-02-01T00:00:00Z" },
            },
          },
        }),
        JSON.stringify({ type: "assistant.usage", data: { quotaSnapshots: {} } }),
        reply,
      ].join("\n"),
      stderr: "",
    }));
    const onQuota = vi.fn();
    const responder = new CopilotResponder({ command: "copilot", cwd: "/workspace", hive, runner });
    await responder.reply({ instructions: "r", prompt: "p", onQuota });
    expect(onQuota).toHaveBeenCalledWith([
      {
        kind: "premium",
        remaining: 18,
        resetsAt: "2027-02-01T00:00:00.000Z",
        at: expect.any(String),
      },
    ]);
  });

  it("queries account.getQuota over --headless --stdio for both fractional and exhausted (0%) readings", async () => {
    let payload: Record<string, unknown> = {
      quotaSnapshots: {
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 1500,
          usedRequests: 1422,
          remainingPercentage: 5.2,
          resetDate: "2027-01-01T00:00:00.000Z",
        },
        chat: { isUnlimitedEntitlement: true, remainingPercentage: 100 },
        completions: { isUnlimitedEntitlement: true, remainingPercentage: 100 },
      },
    };
    const fake = fakeRpcSpawner((msg, emit) => {
      if (msg.method === "account.getQuota") {
        emit.stdout(frame({ jsonrpc: "2.0", id: msg.id, result: payload }));
      }
    });
    const responder = new CopilotResponder({
      command: "/bin/copilot",
      cwd: "/workspace",
      hive,
      quotaSpawner: fake.spawner,
      env: {},
    });

    const first = await responder.refreshQuota?.();
    expect(first).toEqual([
      {
        kind: "premium",
        remaining: 5.2,
        resetsAt: "2027-01-01T00:00:00.000Z",
        at: expect.any(String),
      },
      { kind: "chat", status: "unlimited", at: expect.any(String) },
      { kind: "completions", status: "unlimited", at: expect.any(String) },
    ]);
    expect(fake.calls[0]?.command).toBe("/bin/copilot");
    expect(fake.calls[0]?.args).toEqual(["--headless", "--stdio"]);
    expect(fake.calls[0]?.options.cwd).not.toBe("/workspace");
    // 临时查询目录应在查询后清理，环境变量不覆写 HOME
    expect(existsSync(fake.calls[0]!.options.cwd)).toBe(false);
    expect(fake.calls[0]?.options.env).toEqual({ CI: "1", NO_BROWSER: "1" });
    expect(fake.sentMessages()).toContainEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "account.getQuota",
      params: {},
    });
    expect(fake.kills).toEqual([1]);

    // 额度耗尽时必须准确上报 remaining: 0 与重置时间
    payload = {
      quotaSnapshots: {
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 1500,
          usedRequests: 1500,
          remainingPercentage: 0,
          resetDate: "2027-01-01T00:00:00.000Z",
          hasQuota: false,
        },
        chat: { isUnlimitedEntitlement: true, remainingPercentage: 100 },
        completions: { isUnlimitedEntitlement: true, remainingPercentage: 100 },
      },
    };
    const exhausted = await responder.refreshQuota?.();
    expect(exhausted).toEqual([
      {
        kind: "premium",
        remaining: 0,
        resetsAt: "2027-01-01T00:00:00.000Z",
        at: expect.any(String),
      },
      { kind: "chat", status: "unlimited", at: expect.any(String) },
      { kind: "completions", status: "unlimited", at: expect.any(String) },
    ]);
  });

  it("handles chunked Content-Length frames, UTF-8 payloads, notifications, and server requests", async () => {
    const fake = fakeRpcSpawner((msg, emit) => {
      if (msg.method !== "account.getQuota") return;
      const notification = frame({
        jsonrpc: "2.0",
        method: "session.notice",
        params: { text: "中文通知 🚀" },
      });
      const serverReq = frame({
        jsonrpc: "2.0",
        id: "srv-1",
        method: "client.ping",
        params: { label: "多字节校验" },
      });
      const response = Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              note: "多字节载荷",
              quotaSnapshots: {
                premium_interactions: {
                  isUnlimitedEntitlement: false,
                  remainingPercentage: 25,
                  resetDate: "2027-03-01T00:00:00Z",
                },
              },
            },
          }),
          "utf8",
        )}\r\n\r\n${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            note: "多字节载荷",
            quotaSnapshots: {
              premium_interactions: {
                isUnlimitedEntitlement: false,
                remainingPercentage: 25,
                resetDate: "2027-03-01T00:00:00Z",
              },
            },
          },
        })}`,
        "utf8",
      );
      const combined = Buffer.concat([notification, serverReq, response]);
      // 故意按小字节块切分，覆盖 header 跨块、UTF-8 跨块与单块多帧
      for (let i = 0; i < combined.length; i += 7) {
        emit.stdout(combined.subarray(i, i + 7));
      }
    });

    const quota = await readCopilotQuota("copilot", {
      spawner: fake.spawner,
      env: {},
      now: () => Date.parse("2027-01-01T02:00:00.000Z"),
    });
    expect(quota).toEqual([
      {
        kind: "premium",
        remaining: 25,
        resetsAt: "2027-03-01T00:00:00.000Z",
        at: "2027-01-01T02:00:00.000Z",
      },
    ]);
    expect(fake.sentMessages()).toContainEqual({
      jsonrpc: "2.0",
      id: "srv-1",
      error: { code: -32601, message: "unsupported" },
    });
  });

  it("never reports 0 on unsupported CLI, RPC error, malformed output, spawn failure, or timeout", async () => {
    // 1. 旧 CLI 不支持 account.getQuota（JSON-RPC -32601）
    const methodNotFound = fakeRpcSpawner((msg, emit) => {
      emit.stdout(
        frame({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        }),
      );
    });
    expect(
      await readCopilotQuota("copilot", { spawner: methodNotFound.spawner, env: {} }),
    ).toBeUndefined();

    // 2. 旧 CLI 不认识 --headless / --stdio，直接非零退出
    const immediateExit = fakeRpcSpawner((_msg, emit) => {
      emit.exit({ code: 2 });
    });
    expect(
      await readCopilotQuota("copilot", { spawner: immediateExit.spawner, env: {} }),
    ).toBeUndefined();

    // 3. 非 Content-Length 普通输出（如旧 CLI 打印帮助文本）
    const plainText = fakeRpcSpawner((_msg, emit) => {
      emit.stdout("Usage: copilot [OPTIONS]\n\nUnknown option --headless\n");
    });
    expect(
      await readCopilotQuota("copilot", { spawner: plainText.spawner, env: {} }),
    ).toBeUndefined();

    // 4. 空或缺少百分比的 quotaSnapshots 不得误报 0
    const emptySnapshots = fakeRpcSpawner((msg, emit) => {
      emit.stdout(
        frame({
          jsonrpc: "2.0",
          id: msg.id,
          result: { quotaSnapshots: { premium_interactions: { isUnlimitedEntitlement: false } } },
        }),
      );
    });
    expect(
      await readCopilotQuota("copilot", { spawner: emptySnapshots.spawner, env: {} }),
    ).toBeUndefined();

    // 5. spawn 直接抛错（命令不存在）
    const throwingSpawner: CopilotRpcSpawner = () => {
      throw new Error("spawn copilot ENOENT");
    };
    expect(
      await readCopilotQuota("copilot", { spawner: throwingSpawner, env: {} }),
    ).toBeUndefined();

    // 6. 单块超长头（>16KB + \r\n\r\n）直接拒绝，不解析也不误报 0
    const oversizedHeader = fakeRpcSpawner((msg, emit) => {
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          quotaSnapshots: { premium_interactions: { remainingPercentage: 50 } },
        },
      });
      const padding = `X-Pad: ${"a".repeat(20_000)}\r\n`;
      emit.stdout(`${padding}Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
    });
    expect(
      await readCopilotQuota("copilot", { spawner: oversizedHeader.spawner, env: {} }),
    ).toBeUndefined();
    expect(oversizedHeader.kills).toEqual([1]);

    // 7. 超时：终止子进程并返回 undefined
    const hanging = fakeRpcSpawner();
    expect(
      await readCopilotQuota("copilot", { spawner: hanging.spawner, timeoutMs: 25, env: {} }),
    ).toBeUndefined();
    expect(hanging.kills).toEqual([1]);
  });

  it("handles abort during mkdtemp and synchronous abort inside spawner without TDZ error or process leak", async () => {
    // 1. CopilotResponder.refreshQuota() 后立刻 close()（mkdtemp 尚未完成）：不抛 TDZ、不拉进程
    const immediateCloseFake = fakeRpcSpawner();
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      quotaSpawner: immediateCloseFake.spawner,
      env: {},
    });
    const immediateRefresh = responder.refreshQuota?.();
    await responder.close();
    await expect(immediateRefresh).resolves.toBeUndefined();
    expect(immediateCloseFake.calls).toHaveLength(0);
    expect(immediateCloseFake.kills).toHaveLength(0);

    // 2. readCopilotQuota 直调后在 mkdtemp 期间中止：返回 undefined 且不拉进程
    const mkdtempAbort = new AbortController();
    const mkdtempFake = fakeRpcSpawner();
    const mkdtempQuery = readCopilotQuota("copilot", {
      spawner: mkdtempFake.spawner,
      signal: mkdtempAbort.signal,
      env: {},
    });
    mkdtempAbort.abort();
    await expect(mkdtempQuery).resolves.toBeUndefined();
    expect(mkdtempFake.calls).toHaveLength(0);
    expect(mkdtempFake.kills).toHaveLength(0);

    // 3. spawner 执行期间同步中止：无 timer TDZ 崩溃，且立即 kill 刚拉起的子进程、不写入请求
    const syncAbort = new AbortController();
    const syncFake = fakeRpcSpawner();
    const abortingSpawner: CopilotRpcSpawner = (command, args, options) => {
      const proc = syncFake.spawner(command, args, options);
      syncAbort.abort();
      return proc;
    };
    await expect(
      readCopilotQuota("copilot", {
        spawner: abortingSpawner,
        signal: syncAbort.signal,
        env: {},
      }),
    ).resolves.toBeUndefined();
    expect(syncFake.calls).toHaveLength(1);
    expect(syncFake.kills).toEqual([1]);
    expect(syncFake.sentMessages()).toHaveLength(0);
    expect(existsSync(syncFake.calls[0]!.options.cwd)).toBe(false);
  });

  it("skips refreshQuota while a turn is active and aborts in-flight queries on close", async () => {
    let finishTurn!: () => void;
    const runner = vi.fn<CommandRunner>(async (_command, args) => {
      if (args.includes("--help")) return { stdout: "", stderr: "" };
      await new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      return { stdout: reply, stderr: "" };
    });
    const fake = fakeRpcSpawner();
    const responder = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      runner,
      quotaSpawner: fake.spawner,
      env: {},
    });

    const turn = responder.reply({ instructions: "r", prompt: "p" });
    await vi.waitFor(() => expect(finishTurn).toBeDefined());
    // 回合进行中不发起并发查询
    expect(await responder.refreshQuota?.()).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
    finishTurn();
    await expect(turn).resolves.toMatchObject({ text: "ok" });

    // 空闲时发起查询并在返回前关闭：立即中止并杀掉子进程
    const pending = responder.refreshQuota?.();
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    await responder.close();
    expect(await pending).toBeUndefined();
    expect(fake.kills).toEqual([1]);
    // 关闭后再查也不再起进程
    expect(await responder.refreshQuota?.()).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
  });

  it("disables official quota queries only for explicit BYOK env or offline mode", async () => {
    expect(isCopilotByokOrOffline({})).toBe(false);
    expect(isCopilotByokOrOffline({ COPILOT_OFFLINE: "true" })).toBe(true);
    expect(isCopilotByokOrOffline({ COPILOT_PROVIDER_BASE_URL: "https://byok.example" })).toBe(
      true,
    );
    expect(
      isCopilotByokOrOffline({
        COPILOT_PROVIDER_BASE_URL: "https://byok.example",
        COPILOT_PROVIDERS_CONFIG: "/tmp/providers.json",
      }),
    ).toBe(false);

    const fake = fakeRpcSpawner();
    const byok = new CopilotResponder({
      command: "copilot",
      cwd: "/workspace",
      hive,
      quotaSpawner: fake.spawner,
      env: { COPILOT_PROVIDER_BASE_URL: "https://byok.example" },
    });
    expect(byok.refreshQuota).toBeUndefined();
    expect(
      await readCopilotQuota("copilot", {
        spawner: fake.spawner,
        env: { COPILOT_OFFLINE: "true" },
      }),
    ).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });
});

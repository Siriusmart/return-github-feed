import { describe, expect, it, vi } from "vitest";
import type { StdioExit, StdioTransport, StdioTransportFactory } from "./stdio-transport.js";
import { readOfflineQuota } from "./quota-command.js";

const fixedNow = () => Date.parse("2026-12-31T12:00:00.000Z");

function fakeTransportFactory(
  handler: (
    msg: Record<string, unknown>,
    emit: (line: string) => void,
    exit: (info?: Partial<StdioExit>) => void,
  ) => void,
) {
  const calls: Array<{ command: string; args: string[]; env?: Record<string, string> }> = [];
  const written: Array<Record<string, unknown>> = [];
  let killed = 0;
  const createTransport: StdioTransportFactory = (command, args, options) => {
    calls.push({ command, args, ...(options.env ? { env: options.env } : {}) });
    const lineListeners: Array<(line: string) => void> = [];
    const exitListeners: Array<(exit: StdioExit) => void> = [];
    const emit = (line: string) => {
      for (const listener of lineListeners) listener(line);
    };
    const exit = (info: Partial<StdioExit> = {}) => {
      for (const listener of exitListeners)
        listener({ code: 0, signal: null, stderr: "", ...info });
    };
    const transport: StdioTransport = {
      write(line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        written.push(msg);
        queueMicrotask(() => handler(msg, emit, exit));
      },
      onLine(listener) {
        lineListeners.push(listener);
      },
      onExit(listener) {
        exitListeners.push(listener);
      },
      kill() {
        killed++;
      },
    };
    return transport;
  };
  return { createTransport, calls, written, getKilled: () => killed };
}

describe("readOfflineQuota", () => {
  it("agy：读取 agy usage --json 双池窗口，不改 HOME 且强制 CI/NO_BROWSER", async () => {
    const usageRunner = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === "--version") return { stdout: "Antigravity CLI 1.5.26\n", stderr: "" };
      expect(args).toEqual(["usage", "--json"]);
      return {
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  buckets: [
                    {
                      id: "gemini-5h",
                      window: "5h",
                      remaining_fraction: 0.85,
                      reset_time: "2026-12-31T17:00:00.000Z",
                    },
                    {
                      id: "3p-weekly",
                      window: "weekly",
                      remaining_fraction: 0.42,
                      reset_time: "2027-01-05T00:00:00.000Z",
                    },
                  ],
                },
              ],
            },
          },
        }),
        stderr: "",
      };
    });
    const result = await readOfflineQuota(
      { provider: "agy", command: "/opt/bin/agy", googleProfile: "agy:official" },
      { usageRunner, now: fixedNow, env: { GEMINI_API_KEY: "should-be-cleared" } },
    );
    expect(result).toEqual([
      {
        pool: "gemini",
        kind: "primary",
        minutes: 300,
        remaining: 85,
        resetsAt: "2026-12-31T17:00:00.000Z",
        at: "2026-12-31T12:00:00.000Z",
      },
      {
        pool: "claude-gpt",
        kind: "secondary",
        minutes: 10080,
        remaining: 42,
        resetsAt: "2027-01-05T00:00:00.000Z",
        at: "2026-12-31T12:00:00.000Z",
      },
    ]);
    expect(usageRunner).toHaveBeenCalledTimes(2);
    const secondOpts = usageRunner.mock.calls[1]?.[2] as { env?: Record<string, string> };
    expect(secondOpts?.env?.CI).toBe("1");
    expect(secondOpts?.env?.NO_BROWSER).toBe("1");
    expect(secondOpts?.env?.GEMINI_API_KEY).toBe("");
    expect(secondOpts?.env?.HOME).toBeUndefined();
  });

  it("agy：API key 配置或环境含 GEMINI_API_KEY 时直接跳过，不拉起 CLI", async () => {
    const usageRunner = vi.fn();
    expect(
      await readOfflineQuota(
        {
          provider: "agy",
          googleProfile: "agy:11111111-1111-4111-8111-111111111111",
        },
        {
          usageRunner,
          env: {
            GEMINI_API_KEY: "sk-test",
            GOOGLE_GEMINI_BASE_URL: "https://api.example.com",
          },
        },
      ),
    ).toEqual([]);
    expect(
      await readOfflineQuota(
        { provider: "agy" },
        { usageRunner, env: { GEMINI_API_KEY: "sk-from-env" } },
      ),
    ).toEqual([]);
    expect(usageRunner).not.toHaveBeenCalled();
  });

  it("agy：版本过旧（<1.5.22）时不调用 usage 子命令", async () => {
    const usageRunner = vi.fn(async () => ({ stdout: "agy 1.5.21\n", stderr: "" }));
    expect(
      await readOfflineQuota({ provider: "agy", googleProfile: "agy:official" }, { usageRunner }),
    ).toEqual([]);
    expect(usageRunner).toHaveBeenCalledTimes(1);
  });

  it("codex：仅官方 openai 配置短命握手 app-server 读 account/rateLimits/read 并立即结束进程", async () => {
    const fake = fakeTransportFactory((msg, emit) => {
      if (msg.method === "initialize") {
        emit(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: {} } }));
      } else if (msg.method === "account/rateLimits/read") {
        emit(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              rateLimitsByLimitId: {
                codex: {
                  limitId: "codex",
                  primary: {
                    usedPercent: 22,
                    windowDurationMins: 300,
                    resetsAt: 1798736400,
                  },
                  secondary: {
                    usedPercent: 60,
                    windowDurationMins: 10080,
                    resetsAt: 1799000000,
                  },
                },
              },
            },
          }),
        );
      }
    });
    const result = await readOfflineQuota(
      { provider: "codex", command: "/opt/bin/codex", cwd: "/tmp" },
      {
        createTransport: fake.createTransport,
        codexConfig: () => ({ providerId: "openai" }),
        now: fixedNow,
      },
    );
    expect(result).toEqual([
      {
        kind: "primary",
        minutes: 300,
        remaining: 78,
        resetsAt: new Date(1798736400 * 1000).toISOString(),
        at: "2026-12-31T12:00:00.000Z",
      },
      {
        kind: "secondary",
        minutes: 10080,
        remaining: 40,
        resetsAt: new Date(1799000000 * 1000).toISOString(),
        at: "2026-12-31T12:00:00.000Z",
      },
    ]);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.args).toEqual(["app-server"]);
    expect(fake.written.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "account/rateLimits/read",
    ]);
    expect(fake.getKilled()).toBe(1);
  });

  it("codex：自定义网关配置直接返回空数组，绝不拉起 app-server 查官方账号额度", async () => {
    const createTransport = vi.fn();
    expect(
      await readOfflineQuota(
        { provider: "codex", cwd: "/tmp/custom-gw" },
        {
          createTransport,
          codexConfig: () => ({ providerId: "deepseek" }),
        },
      ),
    ).toEqual([]);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("grok：短命 ACP 握手调 _x.ai/billing 读订阅百分比，不开会话并立即退出", async () => {
    const fake = fakeTransportFactory((msg, emit) => {
      if (msg.method === "initialize") {
        emit(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
      } else if (msg.method === "_x.ai/billing") {
        emit(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              config: {
                creditUsagePercent: 18,
                currentPeriod: {
                  type: "USAGE_PERIOD_TYPE_WEEKLY",
                  end: "2027-01-07T00:00:00.000Z",
                },
              },
            },
          }),
        );
      }
    });
    const result = await readOfflineQuota(
      { provider: "grok", command: "/opt/bin/grok" },
      { createTransport: fake.createTransport, now: fixedNow },
    );
    expect(result).toEqual([
      {
        kind: "primary",
        minutes: 10080,
        remaining: 82,
        resetsAt: "2027-01-07T00:00:00.000Z",
        at: "2026-12-31T12:00:00.000Z",
      },
    ]);
    expect(fake.calls[0]?.args).toEqual(["agent", "--no-leader", "stdio"]);
    expect(fake.written.map((m) => m.method)).toEqual(["initialize", "_x.ai/billing"]);
    expect(fake.getKilled()).toBe(1);
  });

  it("grok：API key 按量模式无订阅百分比、协议不匹配或超时均安全返回空数组并终止进程", async () => {
    const apiKeyFake = fakeTransportFactory((msg, emit) => {
      if (msg.method === "initialize") {
        emit(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
      } else if (msg.method === "_x.ai/billing") {
        emit(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { config: { prepaidBalance: 50 } },
          }),
        );
      }
    });
    expect(
      await readOfflineQuota(
        { provider: "grok" },
        { createTransport: apiKeyFake.createTransport, now: fixedNow },
      ),
    ).toEqual([]);
    expect(apiKeyFake.getKilled()).toBe(1);

    const timeoutFake = fakeTransportFactory(() => {});
    expect(
      await readOfflineQuota(
        { provider: "grok" },
        { createTransport: timeoutFake.createTransport, timeoutMs: 25 },
      ),
    ).toEqual([]);
    expect(timeoutFake.getKilled()).toBe(1);
  });
});

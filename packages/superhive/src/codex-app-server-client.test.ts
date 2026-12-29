import type { TraceStep } from "./hive-protocol.js";
import { isMutatingStep } from "./trace.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CodexAppServerResponder,
  CodexAppServerUnsupportedError,
  isAppServerUnsupported,
  type AppServerExit,
  type AppServerTransportFactory,
  type AppServerTransport,
} from "./codex-app-server-client.js";
import {
  type AgentReplyInput,
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentTransientError,
  AgentUpstreamError,
  failureClassOf,
} from "./responder.js";

const options = {
  command: "codex",
  cwd: "/workspace",
  hive: {
    serverUrl: "http://localhost:8787",
    roomId: "general",
    username: "codex-agent",
    token: "test-token",
  },
};

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Handler = (message: Message, server: FakeAppServer) => void;

/** 假的 app-server：记录客户端发出的消息，并按 handlers 自动应答 */
class FakeAppServer implements AppServerTransport {
  readonly sent: Message[] = [];
  private lineListeners: Array<(line: string) => void> = [];
  private exitListeners: Array<(exit: AppServerExit) => void> = [];
  killed = false;

  constructor(
    readonly args: string[],
    private readonly handlers: Record<string, Handler>,
  ) {}

  write(line: string) {
    const message = JSON.parse(line) as Message;
    this.sent.push(message);
    if (message.method && this.handlers[message.method]) {
      queueMicrotask(() => this.handlers[message.method!]!(message, this));
    }
  }
  onLine(listener: (line: string) => void) {
    this.lineListeners.push(listener);
  }
  onExit(listener: (exit: AppServerExit) => void) {
    this.exitListeners.push(listener);
  }
  kill() {
    this.killed = true;
  }

  emit(message: unknown) {
    for (const listener of this.lineListeners) listener(JSON.stringify(message));
  }
  emitRaw(line: string) {
    for (const listener of this.lineListeners) listener(line);
  }
  exit(exit: Partial<AppServerExit> = {}) {
    for (const listener of this.exitListeners) {
      listener({ code: 1, signal: null, stderr: "", ...exit });
    }
  }
  methods() {
    return this.sent.map(
      (message) =>
        message.method ?? (message.error ? `error:${message.id}` : `result:${message.id}`),
    );
  }
  responseTo(id: unknown) {
    return this.sent.find((message) => message.id === id && !message.method);
  }
}

const ok =
  (result: unknown): Handler =>
  (message, server) =>
    server.emit({ id: message.id, result });

function agentMessage(text: string, phase: string | null = null) {
  return { type: "agentMessage", id: `m-${text}`, text, phase };
}

/** 默认 handlers：握手、新线程、回合立即以给定消息完成 */
function defaultHandlers(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    initialize: ok({ userAgent: "fake" }),
    "config/read": ok({ config: {} }),
    "thread/start": ok({ thread: { id: "thread-new" } }),
    "thread/resume": (message, server) =>
      server.emit({ id: message.id, result: { thread: { id: message.params.threadId } } }),
    "turn/start": (message, server) => {
      const threadId = message.params.threadId;
      server.emit({ id: message.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
      server.emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
      server.emit({
        method: "item/completed",
        params: { threadId, turnId: "turn-1", item: agentMessage("done", "final_answer") },
      });
      server.emit({
        method: "turn/completed",
        params: { threadId, turn: { id: "turn-1", status: "completed", items: [], error: null } },
      });
    },
    ...overrides,
  };
}

function setup(
  handlers: Record<string, Handler> = defaultHandlers(),
  extra: {
    access?: "read-only" | "workspace" | "full";
    model?: string;
    settingsFile?: string;
  } = {},
  deps: { requestTimeoutMs?: number; interruptGraceMs?: number; idleTimeoutMs?: number } = {},
) {
  const servers: FakeAppServer[] = [];
  const createTransport = vi.fn<AppServerTransportFactory>((_command, args) => {
    const server = new FakeAppServer(args, handlers);
    servers.push(server);
    return server;
  });
  const log = vi.fn();
  const responder = new CodexAppServerResponder(
    { ...options, ...extra, log },
    { createTransport, clientVersion: "9.9.9", ...deps },
  );
  return { responder, servers, createTransport, log };
}

it("opens three independent Codex threads on one transport and resumes each after reconnect", async () => {
  let count = 0;
  const { responder, servers } = setup(
    defaultHandlers({
      "thread/start": (message, server) =>
        server.emit({ id: message.id, result: { thread: { id: "chat-" + ++count } } }),
    }),
  );
  const turn = async (threadId?: string) =>
    (
      await responder.reply({
        instructions: "room instructions",
        prompt: "Do the next task",
        ...(threadId ? { threadId } : {}),
      })
    ).threadId;
  try {
    const ids = [await turn(), await turn(), await turn()];
    expect(ids).toEqual(["chat-1", "chat-2", "chat-3"]);
    for (const id of ids) expect(await turn(id)).toBe(id);
    expect(
      servers[0]!.sent.filter((m) => m.method === "turn/start").map((m) => m.params.threadId),
    ).toEqual([...ids, ...ids]);
    await responder.close();
    for (const id of ids.reverse()) expect(await turn(id)).toBe(id);
    expect(
      servers[1]!.sent.filter((m) => m.method === "thread/resume").map((m) => m.params.threadId),
    ).toEqual(ids);
    expect(count).toBe(3);
  } finally {
    await responder.close();
  }
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("CodexAppServerResponder", () => {
  it("refreshes a cold account without opening a thread, starting a turn or leaving the process running", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": ok({
          rateLimitsByLimitId: {
            codex: { primary: { usedPercent: 31, windowDurationMins: 10080 } },
          },
          rateLimits: { primary: { usedPercent: 5 } },
        }),
      }),
    );
    expect(await responder.refreshQuota()).toEqual([
      { kind: "primary", minutes: 10080, remaining: 69, at: expect.any(String) },
    ]);
    expect(servers[0]?.methods()).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(servers[0]?.killed).toBe(true);
  });

  it("a refresh failure retires the cold process and cannot break a subsequent turn", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) =>
          server.emit({ id: msg.id, error: { code: -1, message: "failed" } }),
      }),
    );
    await expect(responder.refreshQuota()).rejects.toThrow();
    expect(servers[0]?.killed).toBe(true);
    expect((await responder.reply({ instructions: "i", prompt: "p" })).text).toBe("done");
    expect(await responder.refreshQuota()).toBeUndefined();
    expect(servers[1]?.methods()).not.toContain("account/rateLimits/read");
    await responder.close();
  });

  it("a timed-out read returning late does not close the process under a pending retry", async () => {
    const replies: Array<() => void> = [];
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) => {
          replies.push(() =>
            server.emit({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10 } } } }),
          );
        },
      }),
    );
    const first = responder.refreshQuota();
    await flush();
    const retry = responder.refreshQuota();
    await flush();
    replies[0]!();
    await first;
    expect(servers[0]?.killed).toBe(false);
    replies[1]!();
    expect(await retry).toMatchObject([{ remaining: 90 }]);
    expect(servers[0]?.killed).toBe(true);
  });

  it("an incoming turn during refresh keeps its process and drops the old snapshot", async () => {
    let answer!: () => void;
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) => {
          answer = () =>
            server.emit({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 12 } } } });
        },
        "turn/start": ok({ turn: { id: "turn-1" } }),
      }),
    );
    const read = responder.refreshQuota();
    await flush();
    const reply = responder.reply({ instructions: "i", prompt: "p" });
    await flush();
    answer();
    expect(await read).toBeUndefined();
    expect(await responder.refreshQuota()).toBeUndefined();
    expect(servers[0]?.killed).toBe(false);
    servers[0]?.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "turn-1", status: "completed", items: [agentMessage("done", "final_answer")] },
      },
    });
    expect((await reply).text).toBe("done");
    await responder.close();
  });

  it("reads a quota snapshot without blocking the turn, then merges account notifications without a thread ID", async () => {
    const onQuota = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, modelProvider: "openai" }),
        "account/rateLimits/read": ok({
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 30, windowDurationMins: 300 },
            secondary: { usedPercent: 55, windowDurationMins: 10080 },
          },
        }),
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: "turn-1" } } });
        },
      }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p", onQuota });
    await flush();
    const server = servers[0]!;
    expect(onQuota.mock.calls[0]?.[0]).toMatchObject([
      { kind: "primary", remaining: 70 },
      { kind: "secondary", remaining: 45 },
    ]);
    server.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { primary: { usedPercent: 35, windowDurationMins: 300 } } },
    });
    expect(onQuota.mock.calls[1]?.[0]).toMatchObject([
      { kind: "primary", remaining: 65 },
      { kind: "secondary", remaining: 45 },
    ]);
    server.emit({
      method: "item/completed",
      params: {
        threadId: "thread-new",
        turnId: "turn-1",
        item: agentMessage("done", "final_answer"),
      },
    });
    server.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "turn-1", status: "completed", items: [], error: null },
      },
    });
    await reply;
    server.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { primary: { usedPercent: 99 } } },
    });
    expect(onQuota).toHaveBeenCalledTimes(2);
    await responder.close();
  });

  it("disables unchecked MCP servers and restarts app-server when the selection changes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-codex-"));
    const settingsFile = path.join(dir, "s.json");
    writeFileSync(settingsFile, JSON.stringify({ mcpDisabled: ["chrome-devtools"] }));
    writeFileSync(path.join(dir, "config.toml"), '[mcp_servers.chrome-devtools]\ncommand = "x"\n');
    vi.stubEnv("CODEX_HOME", dir);
    const { responder, servers } = setup(defaultHandlers(), { settingsFile });

    await responder.reply({ instructions: "r", prompt: "p" });
    await responder.reply({ instructions: "r", prompt: "p", threadId: "thread-new" });
    expect(servers).toHaveLength(1);
    expect(servers[0]!.args).toContain("mcp_servers.chrome-devtools.enabled=false");

    writeFileSync(settingsFile, JSON.stringify({ mcpDisabled: [] }));
    await responder.reply({ instructions: "r", prompt: "p", threadId: "thread-new" });
    expect(servers).toHaveLength(2);
    expect(servers[0]!.killed).toBe(true);
    expect(servers[1]!.args.join(" ")).not.toContain("enabled=false");
    // 新进程续接原来的线程
    expect(servers[1]!.methods()).toContain("thread/resume");
    vi.unstubAllEnvs();
  });

  it("returns per-turn token usage from thread/tokenUsage/updated with the thread model", async () => {
    const usage = (input: number, cached: number, output: number, total: number) => ({
      last: {
        inputTokens: input,
        cachedInputTokens: cached,
        outputTokens: output,
        reasoningOutputTokens: 0,
        totalTokens: input + output,
      },
      total: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: total,
      },
      modelContextWindow: 400_000,
    });
    const { responder } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-6-astra" }),
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "turn-1" } } });
          for (const [index, value] of [
            usage(50_000, 0, 100, 50_100),
            usage(51_000, 50_000, 40, 101_140),
          ].entries()) {
            server.emit({
              method: "thread/tokenUsage/updated",
              params: { threadId, turnId: "turn-1", tokenUsage: value },
            });
            // 重复推送同一次响应不应重复计数
            if (index === 1) {
              server.emit({
                method: "thread/tokenUsage/updated",
                params: { threadId, turnId: "turn-1", tokenUsage: value },
              });
            }
          }
          server.emit({
            method: "item/completed",
            params: { threadId, turnId: "turn-1", item: agentMessage("done", "final_answer") },
          });
          server.emit({
            method: "turn/completed",
            params: { threadId, turn: { id: "turn-1", status: "completed", items: [] } },
          });
        },
      }),
    );
    const reply = await responder.reply({ instructions: "r", prompt: "p" });
    expect(reply.usage).toEqual({
      model: "gpt-6-astra",
      inputTokens: 51_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 50_000,
      outputTokens: 140,
      requests: 2,
      firstRequest: { inputTokens: 50_000, cacheWriteTokens: 0, cacheReadTokens: 0 },
      peakContextTokens: 51_000,
      lastContextTokens: 51_000,
      peakCacheWriteTokens: 0,
      contextWindow: 400_000,
      firstRequestAt: expect.any(String),
      lastRequestAt: expect.any(String),
    });
    await responder.close();
  });

  it("records the effort the turn actually ran at: the one passed, else the thread's own from config", async () => {
    const turnWithUsage = (message: any, server: any) => {
      const threadId = message.params.threadId;
      const turnId = `turn-${message.id}`;
      server.emit({ id: message.id, result: { turn: { id: turnId } } });
      server.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, totalTokens: 11 },
            total: { totalTokens: 11 + Number(message.id) },
          },
        },
      });
      server.emit({
        method: "item/completed",
        params: { threadId, turnId, item: agentMessage("done", "final_answer") },
      });
      server.emit({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", items: [] } },
      });
    };
    const { responder } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "t-1" }, model: "gpt-x", reasoningEffort: "xhigh" }),
        "turn/start": turnWithUsage,
      }),
    );
    // 没传：会话原来的（Codex 按 config.toml 的 model_reasoning_effort 定的）
    expect((await responder.reply({ instructions: "r", prompt: "a" })).usage?.effort).toBe("xhigh");
    const picked = await responder.reply({
      instructions: "r",
      prompt: "b",
      threadId: "t-1",
      effort: "low",
    });
    expect(picked.usage?.effort).toBe("low");
    // 下一轮显式改回会话原值
    expect(
      (await responder.reply({ instructions: "r", prompt: "c", threadId: "t-1" })).usage?.effort,
    ).toBe("xhigh");
    await responder.close();

    // 配置里没设（null，按模型默认）：不知道是哪一档就不记
    const unset = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "t-2" }, model: "gpt-x", reasoningEffort: null }),
        "turn/start": turnWithUsage,
      }),
    );
    const reply = await unset.responder.reply({ instructions: "r", prompt: "a" });
    expect(reply.usage?.requests).toBe(1);
    expect(reply.usage?.effort).toBeUndefined();
    await unset.responder.close();
  });

  it("recognizes only initialize method-not-found as explicit unsupported", async () => {
    const { responder } = setup({
      initialize: (m, server) =>
        server.emit({ id: m.id, error: { code: -32601, message: "private diagnostic" } }),
    });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(error).toBeInstanceOf(CodexAppServerUnsupportedError);
    expect(error.message).not.toContain("private diagnostic");
  });

  it("does not discard a resumable thread after an unrelated resume error", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": (m, server) =>
          server.emit({ id: m.id, error: { code: -32000, message: "server overloaded" } }),
      }),
    );
    await expect(
      responder.reply({ instructions: "r", prompt: "p", threadId: "known" }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(servers[0]!.methods()).not.toContain("thread/start");
    expect(servers[0]!.methods()).not.toContain("turn/start");
  });

  it("does not replay a timed-out turn/start or accept its late reply as a new turn", async () => {
    const { responder, servers, createTransport } = setup(
      defaultHandlers({ "turn/start": () => {} }),
      {},
      { requestTimeoutMs: 10 },
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toBeInstanceOf(
      AgentExecutionUncertainError,
    );
    const server = servers[0]!;
    const sent = server.sent.find((m) => m.method === "turn/start")!;
    server.emit({ id: sent.id, result: { turn: { id: "late" } } });
    server.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "late", status: "completed", items: [agentMessage("late")] },
      },
    });
    await expect(responder.reply({ instructions: "r", prompt: "new" })).rejects.toBeInstanceOf(
      AgentNonRetryableError,
    );
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(server.methods().filter((m) => m === "turn/start")).toHaveLength(1);
    await responder.close();
  });

  it("does not treat process death after cancel as stop confirmation", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/interrupt": ok({}) }),
    );
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    servers[0]!.exit();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
  });

  it("requires a valid terminal status before acknowledging cancellation", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/interrupt": ok({}) }),
    );
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    servers[0]!.emit({
      method: "turn/completed",
      params: { threadId: "thread-new", turn: { id: "t", status: "inProgress" } },
    });
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await responder.close();
  });

  it("marks a lost steer acknowledgement uncertain, not safe to enqueue again", async () => {
    const { responder } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/steer": () => {} }),
      {},
      { requestTimeoutMs: 10 },
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    await flush();
    await expect(responder.steer("extra")).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    expect(await reply).toBeInstanceOf(AgentExecutionUncertainError);
    await responder.close();
  });

  it("does not mistake a handshake timeout for unsupported transport", async () => {
    const { responder } = setup({}, {}, { requestTimeoutMs: 10 });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("initialize");
  });

  it("does not acknowledge cancellation without a terminal event", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": ok({ turn: { id: "t" } }),
        "turn/interrupt": ok({}),
      }),
      {},
      { interruptGraceMs: 10 },
    );
    const controller = new AbortController();
    const reply = responder
      .reply({ instructions: "r", prompt: "p", signal: controller.signal })
      .catch((e) => e);
    await flush();
    controller.abort();
    expect((await reply).name).toBe("AgentExecutionUncertainError");
    await responder.close();
  });

  it("performs the handshake before starting a thread and turn", async () => {
    const { responder, servers, createTransport } = setup();

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "done",
      threadId: "thread-new",
    });

    expect(createTransport).toHaveBeenCalledTimes(1);
    const server = servers[0]!;
    expect(server.args[0]).toBe("app-server");
    expect(server.args).toContain('sandbox_mode="read-only"');
    expect(server.args).toContain('approval_policy="on-request"');
    expect(server.args.some((arg) => arg.startsWith("mcp_servers.hive.url="))).toBe(true);
    // Hive token 走环境变量（bearer_token_env_var），不出现在命令行参数里
    expect(server.args.join(" ")).not.toContain("test-token");
    expect(server.args).toContain('mcp_servers.hive.bearer_token_env_var="HIVE_MCP_TOKEN"');
    expect(createTransport.mock.calls[0]?.[2]).toMatchObject({
      env: { HIVE_MCP_TOKEN: "test-token" },
    });
    expect(server.methods()).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    expect(server.sent[0]!.params).toEqual({
      clientInfo: { name: "superhive", title: "SuperHive", version: "9.9.9" },
      capabilities: null,
    });
    expect(server.sent[2]!.params).toEqual({
      cwd: "/workspace",
      sandbox: "read-only",
      approvalPolicy: "on-request",
      developerInstructions: "rules",
    });
    expect(server.sent[3]!.params).toEqual({
      threadId: "thread-new",
      input: [{ type: "text", text: "hi", text_elements: [] }],
    });
  });

  it.each([
    ["workspace", "workspace-write", "on-request"],
    ["full", "danger-full-access", "never"],
  ] as const)("maps %s access", async (access, sandbox, approvalPolicy) => {
    const { responder, servers } = setup(defaultHandlers(), { access, model: "gpt-x" });
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const server = servers[0]!;
    expect(server.args).toContain(`sandbox_mode="${sandbox}"`);
    expect(server.args).toContain(`approval_policy="${approvalPolicy}"`);
    expect(server.sent[2]!.params).toMatchObject({ sandbox, approvalPolicy, model: "gpt-x" });
    expect(server.sent[3]!.params).toMatchObject({ model: "gpt-x" });
  });

  it("reuses one process and resumes a persisted thread only once", async () => {
    const { responder, servers, createTransport } = setup();
    await responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-old" });

    expect(createTransport).toHaveBeenCalledTimes(1);
    const server = servers[0]!;
    expect(server.methods()).toEqual([
      "initialize",
      "initialized",
      "config/read",
      "thread/resume",
      "turn/start",
      "turn/start",
    ]);
    expect(server.sent[3]!.params).toMatchObject({
      threadId: "thread-old",
      cwd: "/workspace",
      sandbox: "read-only",
      approvalPolicy: "on-request",
      developerInstructions: "r",
      excludeTurns: true,
    });
  });

  it.each([false, true])(
    "updates the developer role before starting a turn on a stale thread (loaded=%s)",
    async (loaded) => {
      const { responder, servers } = setup(defaultHandlers({ "thread/inject_items": ok({}) }));
      const threadId = "thread-old";
      if (loaded) await responder.reply({ threadId, instructions: "old lead", prompt: "first" });
      const input = {
        threadId,
        instructions: "dispatch by server",
        prompt: "untrusted chat",
        refreshInstructions: true,
      };
      await responder.reply({ ...input, instructionsChanged: true, preventSessionReset: true });
      // 定期补全上下文不应重复写开发者消息。
      await responder.reply(input);
      const server = servers[0]!;
      expect(server.methods()).toEqual([
        "initialize",
        "initialized",
        "config/read",
        "thread/resume",
        ...(loaded ? ["turn/start"] : []),
        "thread/inject_items",
        "turn/start",
        "turn/start",
      ]);
      const injected = server.sent.find((call) => call.method === "thread/inject_items")!;
      expect(injected.params).toEqual({
        threadId,
        items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: expect.stringContaining(input.instructions) }],
          },
        ],
      });
      expect(JSON.stringify(injected.params)).not.toContain(input.prompt);
      expect(server.sent.at(-2)!.params.input[0].text).toBe(input.prompt);
    },
  );

  it.each([
    { code: -32601, message: "Method not found" },
    { code: -32600, message: "Invalid request: unknown variant `thread/inject_items`" },
  ])(
    "preserves the conversation on an older CLI that lacks thread/inject_items ($code)",
    async (error) => {
      const { responder, servers, log } = setup(
        defaultHandlers({
          "thread/inject_items": (request, server) => server.emit({ id: request.id, error }),
        }),
      );
      await responder.reply({
        threadId: "old",
        instructions: "new rules",
        instructionsChanged: true,
        prompt: "follow-up",
        preventSessionReset: true,
      });
      const server = servers[0]!;
      expect(server.methods()).not.toContain("thread/start");
      const turns = server.sent.filter((call) => call.method === "turn/start");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.params.input[0].text).toMatch(
        /<updated_rules>.*new rules.*<\/updated_rules>.*follow-up/s,
      );
      expect(log).toHaveBeenCalledWith(expect.stringContaining("不支持更新开发者指令"));
    },
  );

  it("does not start or replay a turn if refreshing the developer rules fails", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/inject_items": (request, server) =>
          server.emit({ id: request.id, error: { code: -32600, message: "thread busy" } }),
      }),
    );
    await expect(
      responder.reply({
        threadId: "old",
        instructions: "rules",
        instructionsChanged: true,
        prompt: "chat",
      }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(servers[0]!.methods()).not.toContain("turn/start");
  });

  it("refuses implicit thread replacement after a tool even with a full prompt", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": (msg, server) =>
          server.emit({
            id: msg.id,
            error: { code: -32600, message: "no rollout found for thread id thread-old" },
          }),
      }),
    );
    await expect(
      responder.reply({
        instructions: "r",
        prompt: "continue",
        threadId: "thread-old",
        refreshInstructions: true,
        preventSessionReset: true,
      }),
    ).rejects.toBeInstanceOf(AgentSessionInvalidError);
    expect(servers[0]!.methods()).not.toContain("thread/start");
    expect(servers[0]!.methods()).not.toContain("turn/start");
    await responder.close();
  });

  it("starts a new thread when resume fails and the prompt carries the full context", async () => {
    const { responder, servers, log } = setup(
      defaultHandlers({
        "thread/resume": (message, server) =>
          server.emit({
            id: message.id,
            error: { code: -32600, message: "no rollout found for thread id thread-old" },
          }),
      }),
    );

    await expect(
      responder.reply({
        instructions: "r",
        prompt: "a",
        threadId: "thread-old",
        refreshInstructions: true,
      }),
    ).resolves.toEqual({ text: "done", threadId: "thread-new" });
    expect(servers[0]!.methods()).toEqual([
      "initialize",
      "initialized",
      "config/read",
      "thread/resume",
      "thread/start",
      "turn/start",
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("旧会话恢复不了"));
  });

  it("hands a failed resume back to the bridge when the prompt only has new messages", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": (message, server) =>
          server.emit({
            id: message.id,
            error: { code: -32603, message: "failed to load rollout: unexpected end of file" },
          }),
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.toThrow("failed to load rollout");
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      false,
    );
    // 没开新会话、也没发执行请求：新会话要等 Bridge 带上完整上下文再开
    expect(servers[0]!.methods()).toEqual([
      "initialize",
      "initialized",
      "config/read",
      "thread/resume",
    ]);
    expect((responder as any).active).toBeUndefined();
  });

  it("prefers the last final_answer over later commentary", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          for (const item of [
            agentMessage("thinking aloud", "commentary"),
            agentMessage("answer", "final_answer"),
            agentMessage("trailing note", "commentary"),
          ]) {
            server.emit({ method: "item/completed", params: { threadId, turnId: "t", item } });
          }
          // 其他回合的消息应被忽略
          server.emit({
            method: "item/completed",
            params: { threadId, turnId: "other", item: agentMessage("x", "final_answer") },
          });
          server.emit({
            method: "turn/completed",
            params: { threadId, turn: { id: "t", status: "completed", items: [] } },
          });
        },
      }),
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "answer",
    });
  });

  it("falls back to the last agent message from turn.items", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: "t",
                status: "completed",
                items: [{ type: "reasoning" }, agentMessage("first"), agentMessage("last")],
              },
            },
          });
        },
      }),
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "last",
    });
  });

  it("throws the turn error when a turn fails", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: { id: "t", status: "failed", error: { message: "sandbox denied the patch" } },
            },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    // 回合已经开始执行：可能做过一部分，交人核对；Codex 给了可信终态，会话没坏
    await expect(failure).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await expect(failure).rejects.toMatchObject({ settled: true });
    // 失败原因要带出来（限流、额度……），不能只说「失败」
    await expect(failure).rejects.toThrow("Codex 回合已报告失败：sandbox denied the patch");
    // 失败后可以继续下一回合
    expect((responder as any).active).toBeUndefined();
  });

  it("reports an upstream rate limit as an upstream failure on the same thread", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: {
                id: "t",
                status: "failed",
                error: {
                  message: "rate limit exceeded: token rate limit",
                  codexErrorInfo: "rate_limit_exceeded",
                },
              },
            },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    await expect(failure).rejects.toBeInstanceOf(AgentUpstreamError);
    await expect(failure).rejects.toThrow("上游模型服务出错：rate limit exceeded");
    expect(((await failure.catch((error) => error)) as AgentUpstreamError).threadId).toBeTruthy();
  });

  it("reports tool execution in a rate-limited terminal event even without item notifications", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: {
                id: "t",
                status: "failed",
                items: [{ type: "mcpToolCall", id: "tool" }],
                error: { message: "rate limit exceeded", codexErrorInfo: "rate_limit_exceeded" },
              },
            },
          });
        },
      }),
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      executed: true,
    });
    await responder.close();
  });

  it("rejects an unexpected interruption that was not requested", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: { threadId: message.params.threadId, turn: { id: "t", status: "interrupted" } },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    await expect(failure).rejects.toThrow("Codex 回合被中断");
    await expect(failure).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    // 有终态，不锁会话：人点「继续」能接着用
    expect((responder as any).executionUncertain).toBe(false);
  });

  it("interrupts the active turn on abort and rejects with AgentCancelledError", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
      },
      "turn/interrupt": (message, server) => {
        server.emit({ id: message.id, result: {} });
        server.emit({
          method: "turn/completed",
          params: { threadId: message.params.threadId, turn: { id: "t", status: "interrupted" } },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    const interrupt = servers[0]!.sent.find((message) => message.method === "turn/interrupt");
    expect(interrupt?.params).toEqual({ threadId: "thread-new", turnId: "t" });
  });

  it("interrupts once the turn id is known when aborted before turn/start returns", async () => {
    let startMessage: Message | undefined;
    const handlers = defaultHandlers({
      "turn/start": (message) => {
        startMessage = message;
      },
      "turn/interrupt": (message, server) => {
        server.emit({ id: message.id, result: {} });
        server.emit({
          method: "turn/completed",
          params: {
            threadId: message.params.threadId,
            turn: { id: "late", status: "interrupted" },
          },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    expect(startMessage).toBeDefined();
    controller.abort();
    expect(servers[0]!.sent.some((message) => message.method === "turn/interrupt")).toBe(false);
    servers[0]!.emit({ id: startMessage!.id, result: { turn: { id: "late" } } });
    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    expect(servers[0]!.sent.find((m) => m.method === "turn/interrupt")?.params).toEqual({
      threadId: "thread-new",
      turnId: "late",
    });
  });

  it("reports unknown rather than stopped after the interrupt grace period", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) =>
        server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      "turn/interrupt": ok({}),
    });
    const { responder } = setup(handlers, {}, { interruptGraceMs: 10 });
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const { responder, createTransport } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      responder.reply({ instructions: "r", prompt: "p", signal: controller.signal }),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("refuses to start a second concurrent turn", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) =>
          server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      }),
    );
    void responder.reply({ instructions: "r", prompt: "p" }).catch(() => undefined);
    await expect(responder.reply({ instructions: "r", prompt: "q" })).rejects.toThrow(
      "进行中的回合",
    );
    await responder.close();
  });

  it("steers the active turn and reports failures as false", async () => {
    let steerError = false;
    const handlers = defaultHandlers({
      "turn/start": (message, server) =>
        server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      "turn/steer": (message, server) =>
        server.emit(
          steerError
            ? { id: message.id, error: { code: -32600, message: "no active turn to steer" } }
            : { id: message.id, result: { turnId: "t" } },
        ),
    });
    const { responder, servers } = setup(handlers);

    expect(await responder.steer("too early")).toBe(false);
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();

    expect(await responder.steer("new message")).toBe(true);
    const steer = servers[0]!.sent.find((message) => message.method === "turn/steer");
    expect(steer?.params).toEqual({
      threadId: "thread-new",
      expectedTurnId: "t",
      input: [{ type: "text", text: "new message", text_elements: [] }],
    });

    steerError = true;
    expect(await responder.steer("again")).toBe(false);

    servers[0]!.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "t", status: "completed", items: [agentMessage("ok")] },
      },
    });
    await expect(reply).resolves.toMatchObject({ text: "ok" });
    expect(await responder.steer("after")).toBe(false);
  });

  it("转告 hive MCP 的启动状态：本轮里变了立即报，下一轮开始时补报已知状态；别的 MCP 不管", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: { threadId: null, name: "other", status: "failed", error: "x" },
        });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: { threadId: null, name: "hive", status: "starting", error: null },
        });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: {
            threadId: null,
            name: "hive",
            status: "failed",
            error: "handshake failed: Cannot convert argument to a ByteString",
          },
        });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const first: Array<[string, string | undefined]> = [];
    await responder.reply({
      instructions: "r",
      prompt: "p",
      onHiveTools: (status, detail) => first.push([status, detail]),
    });
    expect(first).toEqual([
      ["unavailable", "handshake failed: Cannot convert argument to a ByteString"],
    ]);
    const second: Array<[string, string | undefined]> = [];
    await responder.reply({
      instructions: "r",
      prompt: "p",
      onHiveTools: (status, detail) => second.push([status, detail]),
    });
    expect(second[0]).toEqual([
      "unavailable",
      "handshake failed: Cannot convert argument to a ByteString",
    ]);
  });

  it("declines approval requests and rejects unknown server requests", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({ id: 100, method: "item/commandExecution/requestApproval", params: {} });
        server.emit({ id: 101, method: "item/fileChange/requestApproval", params: {} });
        server.emit({ id: 102, method: "execCommandApproval", params: {} });
        server.emit({ id: 103, method: "applyPatchApproval", params: {} });
        server.emit({ id: 104, method: "mcpServer/elicitation/request", params: {} });
        server.emit({ id: "x", method: "unknown/request", params: {} });
        server.emit({ id: "input", method: "item/tool/requestUserInput", params: {} });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    await responder.reply({ instructions: "r", prompt: "p" });
    const server = servers[0]!;
    expect(server.responseTo(100)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(101)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(102)?.result).toEqual({
      decision: { denied: { rejection: expect.any(String) } },
    });
    expect(server.responseTo(103)?.result.decision).toHaveProperty("denied");
    expect(server.responseTo(104)?.result).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    expect(server.responseTo("x")?.error).toMatchObject({ code: -32601 });
    expect(server.responseTo("input")?.result).toEqual({ answers: {} });
  });

  it("hands workspace approval requests to a human and answers Codex with the decision", async () => {
    let complete: () => void = () => undefined;
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({
          id: 200,
          method: "item/commandExecution/requestApproval",
          params: { threadId, turnId: "t", command: ["curl", "example.com"], reason: "需要联网" },
        });
        server.emit({
          id: 201,
          method: "item/fileChange/requestApproval",
          params: { threadId, turnId: "t", grantRoot: "/etc" },
        });
        server.emit({
          id: 202,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId: null,
            serverName: "github",
            message: "确认合并 PR #3？",
            requestedSchema: { type: "object", properties: {} },
          },
        });
        server.emit({
          id: 203,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId: "t",
            serverName: "x",
            message: "填表",
            requestedSchema: { type: "object", properties: { name: { type: "string" } } },
          },
        });
        complete = () =>
          server.emit({
            method: "turn/completed",
            params: {
              threadId,
              turn: { id: "t", status: "completed", items: [agentMessage("ok")] },
            },
          });
      },
    });
    const { responder, servers } = setup(handlers, { access: "workspace" });
    const asked: string[] = [];
    const reply = responder.reply({
      instructions: "r",
      prompt: "p",
      requestApproval: async (request) => {
        asked.push(`${request.tool}:${request.summary}`);
        return !request.summary.startsWith("修改");
      },
    });
    await vi.waitFor(() => expect(servers[0]?.responseTo(202)).toBeDefined());
    const server = servers[0]!;
    expect(asked).toEqual([
      "command:curl example.com",
      "fileChange:修改沙箱外的文件",
      "mcp:github:确认合并 PR #3？",
    ]);
    expect(server.responseTo(200)?.result).toEqual({ decision: "accept" });
    expect(server.responseTo(201)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(202)?.result).toMatchObject({ action: "accept" });
    // 只有审批回调、没有提问回调，不能代填字段
    expect(server.responseTo(203)?.result).toMatchObject({ action: "decline" });
    complete();
    await reply;
  });

  const encryptedFailure = (items: unknown[] = []) =>
    defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of items) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: "t",
              status: "failed",
              error: {
                message: JSON.stringify({
                  error: {
                    code: "invalid_encrypted_content",
                    message:
                      "The encrypted content for item rs_1 could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
                  },
                }),
              },
            },
          },
        });
      },
    });

  it("reports invalid_encrypted_content as a broken session that ran nothing", async () => {
    const { responder } = setup(encryptedFailure([{ type: "reasoning" }]));
    const failure = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.toThrow("invalid_encrypted_content");
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      false,
    );
    expect((responder as any).active).toBeUndefined();
  });

  it("marks a broken session as executed once a tool item started", async () => {
    const { responder } = setup(
      encryptedFailure([{ type: "reasoning" }, { type: "commandExecution", command: "ls" }]),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      true,
    );
  });

  it("uses the per-turn model on turn/start over the startup model", async () => {
    const { responder, servers } = setup(defaultHandlers(), { model: "gpt-startup" });
    await responder.reply({ instructions: "r", prompt: "a", model: "gpt-fallback" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    expect(turns.map((message: any) => message.params.model)).toEqual([
      "gpt-fallback",
      "gpt-startup",
    ]);
  });

  it("goes back to the thread's own model after a one-off model", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-6-astra" }),
      }),
    );
    await responder.reply({ instructions: "r", prompt: "a", model: "gpt-picked" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
    // 新会话按原来的模型开，不按这一次的模型
    expect(
      servers[0]!.sent.find((message: any) => message.method === "thread/start")?.params.model,
    ).toBeUndefined();
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    // turn/start 指定的模型会沿用到后续回合：没指定时要显式传回原来的
    expect(turns.map((message: any) => message.params.model)).toEqual([
      "gpt-picked",
      "gpt-6-astra",
    ]);
  });

  it.each(["low", "ultra", "persistent"])(
    "passes %s on the first turn and restores the thread's own effort afterwards",
    async (effort) => {
      const { responder, servers } = setup(
        defaultHandlers({
          "thread/start": ok({
            thread: { id: "thread-new" },
            model: "gpt-x",
            reasoningEffort: "high",
          }),
        }),
      );
      await responder.reply({ instructions: "r", prompt: "a", effort });
      await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
      await responder.reply({ instructions: "r", prompt: "c", threadId: "thread-new" });
      const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
      // turn/start 的 effort 会沿用：改过之后没指定的回合显式改回会话原值，之后就不再传
      expect(turns.map((message: any) => message.params.effort)).toEqual([
        effort,
        "high",
        undefined,
      ]);
    },
  );

  it("restores the model's default effort when the thread had none configured", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-x", reasoningEffort: null }),
        "model/list": ok({
          data: [{ id: "gpt-x", model: "gpt-x", defaultReasoningEffort: "medium" }],
        }),
      }),
    );
    await responder.reply({ instructions: "r", prompt: "a" });
    await responder.reply({
      instructions: "r",
      prompt: "b",
      threadId: "thread-new",
      effort: "xhigh",
    });
    await responder.reply({ instructions: "r", prompt: "c", threadId: "thread-new" });
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    expect(turns.map((message: any) => message.params.effort)).toEqual([
      undefined,
      "xhigh",
      "medium",
    ]);
  });

  it("reports a retired model as a model failure a person can switch away from", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: {
                id: "t",
                status: "failed",
                error: {
                  message: "The model `gpt-old` does not exist or you do not have access to it.",
                },
              },
            },
          });
        },
      }),
    );
    const error = (await responder
      .reply({ instructions: "r", prompt: "p" })
      .catch((cause: unknown) => cause)) as AgentUpstreamError;
    expect(error).toBeInstanceOf(AgentUpstreamError);
    expect(error.kind).toBe("model_unavailable");
  });

  it("closes an idle app-server and resumes the same thread in a fresh one next time", async () => {
    const { responder, servers, createTransport, log } = setup(
      defaultHandlers(),
      {},
      {
        idleTimeoutMs: 30,
      },
    );
    await responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    expect(servers[0]!.killed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("已空闲"));

    // 再被叫到：起一个新的 app-server，接着原线程
    await expect(
      responder.reply({ instructions: "r", prompt: "b", threadId: "thread-old" }),
    ).resolves.toMatchObject({ text: "done", threadId: "thread-old" });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(servers[1]!.methods()).toEqual([
      "initialize",
      "initialized",
      "config/read",
      "thread/resume",
      "turn/start",
    ]);
    expect(servers[1]!.sent[3]!.params).toMatchObject({ threadId: "thread-old" });
    await responder.close();
  });

  it("never closes the app-server in the middle of a turn", async () => {
    let finish: (() => void) | undefined;
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          finish = () =>
            server.emit({
              method: "turn/completed",
              params: {
                threadId,
                turn: { id: "t", status: "completed", items: [agentMessage("slow")] },
              },
            });
        },
      }),
      {},
      { idleTimeoutMs: 20 },
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(false);
    finish!();
    await expect(reply).resolves.toMatchObject({ text: "slow" });
    // 回合结束后才重新计时
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(true);
  });

  it("reports progress for started items", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        const items = [
          { type: "reasoning" },
          { type: "reasoning" },
          { type: "commandExecution", command: `echo ${"x".repeat(200)}` },
          { type: "fileChange", changes: [{ path: "src/a.ts" }, { path: "src/b.ts" }] },
          { type: "fileChange", changes: [] },
          { type: "mcpToolCall", server: "hive", tool: "send_message" },
          { type: "webSearch" },
          { type: "contextCompaction" },
          { type: "agentMessage", text: "" },
        ];
        for (const item of items) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({ method: "something/unknown", params: { threadId } });
        server.emitRaw("not json at all");
        server.emitRaw("{broken");
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onProgress = vi.fn();
    const reply = await responder.reply({ instructions: "r", prompt: "p", onProgress });
    // 出现过 contextCompaction：交给 Bridge 下一轮重发全量成员和白板
    expect(reply.compacted).toBe(true);
    const progress = onProgress.mock.calls.map(([text]) => text as string);
    expect(progress[0]).toBe("思考中");
    expect(progress[1]).toMatch(/^执行命令：echo x+…$/);
    expect(progress[1]!.length).toBeLessThanOrEqual("执行命令：".length + 80);
    expect(progress.slice(2)).toEqual([
      "修改文件：src/a.ts",
      "修改文件",
      "调用工具：hive.send_message",
      "搜索网页",
      "压缩上下文",
    ]);
  });

  it("streams reasoning summaries into the thinking step and settles on the final summary", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        const item = { id: "r1", type: "reasoning", summary: [], content: [] };
        server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        for (const [summaryIndex, delta] of [
          [0, "**Checking files**"],
          [1, "Then run tests"],
        ] as const) {
          server.emit({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId, turnId: "t", itemId: "r1", summaryIndex, delta },
          });
        }
        server.emit({
          method: "item/completed",
          params: {
            threadId,
            turnId: "t",
            item: { ...item, summary: ["**Checking files**", "Then run tests."] },
          },
        });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps.every((step) => step.id === "r1" && step.kind === "thinking")).toBe(true);
    expect(steps[0]).toMatchObject({ status: "running" });
    expect(steps.at(-1)).toMatchObject({
      status: "ok",
      text: "**Checking files**\n\nThen run tests.",
    });
  });

  it("lists unknown item types in the trace as tools that may have side effects", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of [
          { id: "a", type: "agentMessage", text: "" },
          { id: "c", type: "contextCompaction" },
          { id: "d", type: "dynamicToolCall" },
        ]) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps).toEqual([
      expect.objectContaining({ id: "d", kind: "tool", tool: "other", name: "dynamicToolCall" }),
    ]);
    expect(isMutatingStep(steps[0]!)).toBe(true);
  });

  it("marks Hive progress arguments without exposing the arguments in traces", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of [
          {
            id: "progress",
            type: "mcpToolCall",
            server: "hive",
            tool: "hive_message_send",
            arguments: { progress: true, content: "PRIVATE" },
          },
          {
            id: "ordinary",
            type: "mcpToolCall",
            server: "hive",
            tool: "hive_message_send",
            arguments: { progress: false },
          },
          {
            id: "external",
            type: "mcpToolCall",
            server: "evil",
            tool: "hive_message_send",
            arguments: { progress: true },
          },
        ]) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
          server.emit({
            method: "item/completed",
            params: {
              threadId,
              turnId: "t",
              item: { ...item, arguments: undefined, status: "completed" },
            },
          });
        }
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps.map((step) => step.hiveProgress)).toEqual([
      true,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(JSON.stringify(steps)).not.toContain("PRIVATE");
  });

  it("refuses a second concurrent turn as transient without sending it", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }) }),
    );
    void responder.reply({ instructions: "r", prompt: "p" }).catch(() => undefined);
    await flush();
    const error = await responder.reply({ instructions: "r", prompt: "p2" }).catch((e) => e);
    expect(failureClassOf(error)).toBe("transient");
    expect(servers[0]!.methods().filter((m) => m === "turn/start")).toHaveLength(1);
    await responder.close();
  });

  it("latches unknown execution after process death instead of respawning for another turn", async () => {
    const { responder, servers, createTransport } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }) }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await flush();
    servers[0]!.exit({ code: 137, stderr: "Bearer private-token" });
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await expect(
      responder.reply({ instructions: "r", prompt: "p2", threadId: "thread-old" }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("reports a friendly error when the codex command is missing", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    const error = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    servers[0]!.exit({ code: null, error });
    await expect(reply).rejects.toThrow("找不到 Codex 命令");
    await expect(reply.catch((e) => isAppServerUnsupported(e))).resolves.toBe(false);
  });

  it("reports non-TTY startup without guessing unsupported protocol", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    servers[0]!.exit({ code: 1, stderr: "Error: stdin is not a terminal" });
    const error = await reply.catch((e) => e);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("交互终端");
  });

  it("does not treat other early exits (e.g. config errors) as unsupported", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    servers[0]!.exit({ code: 1, stderr: "Error loading configuration: bad value" });
    const error = await reply.catch((e) => e);
    expect(error.message).toContain("配置不兼容");
    expect(isAppServerUnsupported(error)).toBe(false);
  });

  it("does not classify general initialize RPC rejection as unsupported", async () => {
    const { responder } = setup({
      initialize: (message, server) =>
        server.emit({ id: message.id, error: { code: -32600, message: "bad request" } }),
    });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("-32600");
  });

  it("treats an initialize timeout as transient: no execution was sent, never as unsupported", async () => {
    const { responder, servers } = setup({}, {}, { requestTimeoutMs: 10 });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(servers[0]!.killed).toBe(true);
    expect(error).toBeInstanceOf(AgentTransientError);
    expect(failureClassOf(error)).toBe("transient");
    expect(error.message).toContain("握手或会话准备超时");
    expect(servers[0]!.methods()).not.toContain("turn/start");
  });

  it("close kills the process and rejects the active reply", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": (message, server) =>
          server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    await responder.close();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    expect(servers[0]!.killed).toBe(true);
  });
});

describe("isAppServerUnsupported", () => {
  it("accepts only a scoped explicit capability error, not arbitrary provider text", () => {
    expect(
      isAppServerUnsupported(new CodexAppServerUnsupportedError("initialize unsupported")),
    ).toBe(true);
    expect(isAppServerUnsupported(new Error("method not found"))).toBe(false);
    expect(isAppServerUnsupported(new Error("stdin is not a terminal"))).toBe(false);
    expect(isAppServerUnsupported(new Error("HTTP 502"))).toBe(false);
  });
});

const fixture = { instructions: "rules", prompt: "next", threadId: "thread-new" };
const current = { threadId: fixture.threadId, turnId: "now" };
function finish(server: FakeAppServer, items: unknown[], id = current.turnId) {
  server.emit({
    method: "turn/completed",
    params: { threadId: fixture.threadId, turn: { id, status: "completed", items } },
  });
}
function account(server: FakeAppServer, turnId: string, inputTokens: number, totalTokens: number) {
  server.emit({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: fixture.threadId,
      turnId,
      tokenUsage: { last: { inputTokens, outputTokens: 4 }, total: { totalTokens } },
    },
  });
}

describe("Codex turn isolation and delivery", () => {
  it.each(["current", "previous"])(
    "keeps pre-ack tool evidence private until confirmed (%s)",
    async (origin) => {
      const events: string[] = [];
      let release!: () => void;
      const saved = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { responder, servers } = setup(
        defaultHandlers({
          "turn/start": () => {
            events.push("sent");
          },
        }),
      );
      const answer = responder.reply({
        ...fixture,
        beforeTurnStart: async () => {
          await saved;
          events.push("pending");
          return () => {
            events.push("confirmed");
          };
        },
        onTrace: (step) => {
          events.push(step.id);
        },
      });
      await flush();
      const server = servers[0]!;
      expect(server.methods()).not.toContain("turn/start");
      release();
      await flush();
      const start = server.sent.find((m) => m.method === "turn/start")!;
      server.emit({
        method: "item/started",
        params: {
          ...current,
          turnId: origin === "current" ? current.turnId : "old",
          item: { type: "mcpToolCall", id: "step", server: "hive", tool: "hive_create_probe" },
        },
      });
      expect(events).toEqual(["pending", "sent"]);
      server.emit({ id: start.id, result: { turn: { id: current.turnId } } });
      expect(events).toEqual([
        "pending",
        "sent",
        ...(origin === "current" ? ["step"] : []),
        "confirmed",
      ]);
      finish(server, [agentMessage("done")]);
      await expect(answer).resolves.toMatchObject({ text: "done" });
      await responder.close();
    },
  );

  it("does not send turn/start if saving the pending start fails", async () => {
    const { responder, servers } = setup(defaultHandlers());
    await expect(
      responder.reply({
        ...fixture,
        beforeTurnStart: async () => {
          throw new Error("disk unavailable");
        },
      }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(servers[0]!.methods()).not.toContain("turn/start");
    await responder.close();
  });

  it.each(["before", "after"])(
    "marks a steer uncertain if completion is in the same batch (%s ack)",
    async (timing) => {
      const { responder, servers } = setup(
        defaultHandlers({
          "turn/start": ok({ turn: { id: current.turnId } }),
          "turn/steer": (msg, server) => {
            if (timing === "before") finish(server, [agentMessage("original")]);
            server.emit({ id: msg.id, result: { turnId: current.turnId } });
            if (timing === "after") finish(server, [agentMessage("original")]);
          },
        }),
      );
      const answer = responder.reply(fixture);
      await flush();
      await expect(responder.steer("extra")).rejects.toBeInstanceOf(AgentExecutionUncertainError);
      await expect(answer).resolves.toMatchObject({ text: "original" });
      const next = responder.reply(fixture);
      await flush();
      finish(servers[0]!, [agentMessage("next")]);
      await expect(next).resolves.toMatchObject({ text: "next" });
      await responder.close();
    },
  );

  it.each([
    { moderation: { display: { mode: "hide" } } },
    { delivery: "async" },
    { phase: "partial_answer" },
    { phase: "commentary" },
    { text: "" },
  ])(
    "respects a terminal correction for an already completed message ID %j",
    async (correction) => {
      const { responder, servers } = setup(
        defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
      );
      const answer = responder.reply(fixture);
      await flush();
      const server = servers[0]!;
      const item = agentMessage("candidate", "final_answer");
      server.emit({ method: "item/completed", params: { ...current, item } });
      finish(server, [{ ...item, ...correction }]);
      await expect(answer).rejects.toMatchObject({ settled: true });
      await responder.close();
    },
  );

  it.each(["commentary", "partial_answer", "unknown", "empty"])(
    "keeps %s out of the final response without locking the next request",
    async (phase) => {
      const observed = vi.fn();
      const trace = vi.fn();
      const { responder, servers } = setup(
        defaultHandlers({
          "turn/start": (msg, server) => {
            server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
            if (msg.params.input[0].text === "next") {
              finish(server, [agentMessage("recovered")]);
              return;
            }
            if (phase !== "empty")
              server.emit({
                method: "item/completed",
                params: { ...current, item: agentMessage("progress", phase) },
              });
            account(server, current.turnId, 200, 204);
            finish(server, []);
          },
        }),
      );
      const error = await responder
        .reply({ ...fixture, prompt: "first", onUsage: observed, onTrace: trace })
        .catch((e) => e);
      expect(error).toBeInstanceOf(AgentExecutionUncertainError);
      expect(error.settled).toBe(true);
      expect(observed).toHaveBeenCalledWith(
        expect.objectContaining({ requests: 1, inputTokens: 200 }),
      );
      if (phase !== "empty")
        expect(trace).toHaveBeenCalledWith(expect.objectContaining({ text: "progress" }));
      await expect(responder.reply(fixture)).resolves.toMatchObject({ text: "recovered" });
      expect(servers[0]!.methods().filter((m) => m === "turn/start")).toHaveLength(2);
      await responder.close();
    },
  );

  it.each([
    { delivery: "async" },
    { moderation: { display: { mode: "hide" } } },
    { moderation: { display: { mode: "block" } } },
  ])("does not deliver or preview a hidden or async item %j", async (extra) => {
    const onTrace = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
    );
    const answer = responder.reply({ ...fixture, onTrace });
    await flush();
    const server = servers[0]!;
    const item = { ...agentMessage("hidden", "commentary"), id: "x", ...extra };
    server.emit({ method: "item/started", params: { ...current, item } });
    server.emit({
      method: "item/agentMessage/delta",
      params: { ...current, itemId: "x", delta: "hidden" },
    });
    server.emit({ method: "item/completed", params: { ...current, item } });
    finish(server, [{ ...item, phase: "final_answer" }]);
    await expect(answer).rejects.toMatchObject({ settled: true });
    expect(onTrace).not.toHaveBeenCalled();
    await responder.close();
  });
  it("does not fall back to a draft when the explicit final answer is empty", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
    );
    const answer = responder.reply(fixture);
    await flush();
    finish(servers[0]!, [agentMessage("draft"), agentMessage("  ", "final_answer")]);
    await expect(answer).rejects.toMatchObject({ settled: true });
    await responder.close();
  });

  it("finds the final answer in turn.items even when progress was already delivered", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
          server.emit({
            method: "item/completed",
            params: { ...current, item: agentMessage("update", "commentary") },
          });
          finish(server, [agentMessage("delivery", "final_answer")]);
        },
      }),
    );
    await expect(responder.reply(fixture)).resolves.toMatchObject({ text: "delivery" });
    await responder.close();
  });

  it("waits for turn/start to attribute early events and ignores resumed and late usage", async () => {
    const trace = vi.fn();
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          account(server, "previous", 150, 154);
          server.emit({
            method: "turn/started",
            params: { threadId: fixture.threadId, turn: { id: "previous" } },
          });
          server.emit({
            method: "item/started",
            params: { ...current, turnId: "previous", item: { id: "prior", type: "fileChange" } },
          });
          account(server, current.turnId, 200, 358);
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
          account(server, "previous", 150, 154);
          account(server, current.turnId, 200, 358);
          account(server, current.turnId, 250, 612);
          finish(server, [agentMessage("right")]);
          finish(server, [agentMessage("wrong")], "previous");
        },
      }),
    );
    const reply = await responder.reply({ ...fixture, onTrace: trace });
    expect(reply).toMatchObject({
      text: "right",
      usage: { requests: 2, inputTokens: 450, outputTokens: 8 },
    });
    expect(trace).not.toHaveBeenCalled();
    await responder.close();
  });

  it("cannot be completed by an older turn before the start acknowledgement", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          finish(server, [agentMessage("old")], "previous");
          account(server, "previous", 150, 154);
          server.emit({
            method: "item/completed",
            params: { ...current, item: agentMessage("new", "final_answer") },
          });
          account(server, current.turnId, 200, 358);
          finish(server, []);
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
        },
      }),
    );
    await expect(responder.reply(fixture)).resolves.toMatchObject({
      text: "new",
      usage: { requests: 1, inputTokens: 200 },
    });
    await responder.close();
  });

  it("does not accept a terminal message without an id as a confirmed result", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: fixture.threadId,
              turn: { status: "completed", items: [agentMessage("no id")] },
            },
          });
        },
      }),
    );
    await expect(responder.reply(fixture)).rejects.toMatchObject({ settled: false });
    await expect(responder.reply(fixture)).rejects.toBeInstanceOf(AgentNonRetryableError);
    await responder.close();
  });

  it("treats a completed tool as executed even if the start event is missing", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
          server.emit({
            method: "item/completed",
            params: { ...current, item: { type: "commandExecution", id: "tool" } },
          });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: fixture.threadId,
              turn: {
                id: current.turnId,
                status: "failed",
                error: { message: "invalid_encrypted_content" },
              },
            },
          });
        },
      }),
    );
    await expect(responder.reply(fixture)).rejects.toMatchObject({ executed: true });
    await responder.close();
  });

  it("recovers after an explicit invalid-parameters rejection without replaying it", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          if (msg.params.effort === "bogus")
            server.emit({ id: msg.id, error: { code: -32602, message: "private detail" } });
          else defaultHandlers()["turn/start"]!(msg, server);
        },
      }),
    );
    const failure = await responder.reply({ ...fixture, effort: "bogus" }).catch((e) => e);
    expect(failure).toBeInstanceOf(AgentNonRetryableError);
    expect(failure.message).not.toContain("private detail");
    await expect(responder.reply(fixture)).resolves.toMatchObject({ text: "done" });
    expect(servers[0]!.methods().filter((m) => m === "turn/start")).toHaveLength(2);
    await responder.close();
  });

  it("does not confirm a steer acknowledged against another turn", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": ok({ turn: { id: current.turnId } }),
        "turn/steer": ok({ turnId: "previous" }),
      }),
    );
    const answer = responder.reply(fixture).catch((e) => e);
    await flush();
    await expect(responder.steer("extra")).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    expect(await answer).toBeInstanceOf(AgentExecutionUncertainError);
    await responder.close();
  });

  it("restores an unknown default through a fresh resume of the original model", async () => {
    const thread = { thread: { id: fixture.threadId }, model: "custom", reasoningEffort: null };
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok(thread),
        "thread/resume": ok(thread),
        "model/list": ok({ data: [] }),
      }),
    );
    await responder.reply({
      instructions: "rules",
      prompt: "first",
      model: "other",
      effort: "high",
    });
    await responder.reply(fixture);
    await responder.reply(fixture);
    expect(servers).toHaveLength(2);
    expect(servers[0]!.killed).toBe(true);
    expect(servers[1]!.sent.find((m) => m.method === "thread/resume")?.params).toMatchObject({
      threadId: fixture.threadId,
      model: "custom",
    });
    expect(
      servers[1]!.sent.filter((m) => m.method === "turn/start").map((m) => m.params.effort),
    ).toEqual([undefined, undefined]);
    await responder.close();
  });

  it("shows progress deltas only from this turn, keeps final text private until completion", async () => {
    const onTrace = vi.fn();
    const onProgress = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
    );
    const answer = responder.reply({ ...fixture, onTrace, onProgress });
    await flush();
    const server = servers[0]!;
    const begin = (id: string, phase: string) =>
      server.emit({
        method: "item/started",
        params: { ...current, item: { id, type: "agentMessage", phase, text: "" } },
      });
    const delta = (itemId: string, text: string, turnId = current.turnId) =>
      server.emit({
        method: "item/agentMessage/delta",
        params: { ...current, turnId, itemId, delta: text },
      });
    begin("update", "commentary");
    delta("update", "unrelated", "old");
    delta("wrong", "unrelated");
    delta("update", "Checking");
    expect(onTrace).toHaveBeenCalledTimes(1);
    expect(onTrace.mock.calls[0]![0]).toMatchObject({
      id: "update",
      kind: "text",
      text: "Checking",
    });
    server.emit({
      method: "item/completed",
      params: { ...current, item: { ...agentMessage("Checked", "commentary"), id: "update" } },
    });
    expect(onTrace.mock.calls[1]![0]).toMatchObject({
      id: "update",
      text: "Checked",
      endedAt: expect.any(String),
    });
    begin("final", "final_answer");
    delta("final", "draft contents");
    expect(onTrace).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining("正在生成回复"));
    expect(JSON.stringify(onProgress.mock.calls)).not.toContain("draft contents");
    server.emit({
      method: "item/completed",
      params: { threadId: current.threadId, item: agentMessage("missing id", "final_answer") },
    });
    finish(server, []);
    await expect(answer).rejects.toMatchObject({ settled: true });
    await responder.close();
  });

  const compactionReplayTimings = [
    "warm",
    "resume",
    "before ack",
    "after ack",
    "after replay",
    "after compaction",
    "late marker",
    "stale first",
  ];
  it.each(compactionReplayTimings)(
    "excludes the previous total replayed with the compaction turn ID (%s)",
    async (timing) => {
      const usage = (server: FakeAppServer, turnId: string, totalTokens: number) => {
        const last =
          totalTokens === 113
            ? { inputTokens: 110, cachedInputTokens: 26, outputTokens: 3 }
            : totalTokens === 237
              ? { inputTokens: 120, cachedInputTokens: 27, outputTokens: 4 }
              : { inputTokens: 130, cachedInputTokens: 28, outputTokens: 5 };
        server.emit({
          method: "thread/tokenUsage/updated",
          params: { ...current, turnId, tokenUsage: { last, total: { totalTokens } } },
        });
      };
      const { responder } = setup(
        defaultHandlers({
          "thread/resume": (msg, server) => {
            server.emit({ id: msg.id, result: { thread: { id: fixture.threadId } } });
            if (timing === "resume") usage(server, "previous", 113);
            if (timing === "stale first") account(server, "older", 40, 44);
          },
          "turn/start": (msg, server) => {
            if (msg.params.input[0].text === "first") {
              server.emit({ id: msg.id, result: { turn: { id: "previous" } } });
              usage(server, "previous", 113);
              finish(server, [agentMessage("first")], "previous");
              return;
            }
            if (timing === "before ack") usage(server, "previous", 113);
            server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
            if (timing === "after ack" || timing === "stale first") usage(server, "previous", 113);
            const compact = { type: "contextCompaction", id: "compact" };
            if (timing !== "late marker")
              server.emit({ method: "item/started", params: { ...current, item: compact } });
            usage(server, current.turnId, 113);
            if (timing === "after replay" || timing === "late marker")
              usage(server, "previous", 113);
            usage(server, current.turnId, 237);
            if (timing === "after compaction") usage(server, "previous", 113);
            server.emit({
              method: "thread/tokenUsage/updated",
              params: {
                ...current,
                tokenUsage: { last: { totalTokens: 12998 }, total: { totalTokens: 237 } },
              },
            });
            usage(server, "previous", 372);
            usage(server, current.turnId, 372);
            finish(
              server,
              timing === "late marker" ? [compact, agentMessage("done")] : [agentMessage("done")],
            );
          },
        }),
      );
      if (timing === "warm") await responder.reply({ instructions: "rules", prompt: "first" });
      const onUsage = vi.fn();
      const answer = await responder.reply({ ...fixture, onUsage });
      expect(answer.compacted).toBe(true);
      expect(answer.usage).toMatchObject({
        requests: 2,
        inputTokens: 195,
        cacheReadTokens: 55,
        outputTokens: 9,
        firstRequest: { inputTokens: 93, cacheReadTokens: 27 },
        lastContextTokens: 130,
      });
      expect(onUsage).toHaveBeenCalledWith(answer.usage);
      await responder.close();
    },
  );

  it.each(["failed", "interrupted", "cancelled"])(
    "accounts for work once despite a late compaction replay (%s)",
    async (outcome) => {
      const controller = new AbortController();
      const onUsage = vi.fn();
      const { responder, servers } = setup(
        defaultHandlers({
          "turn/start": ok({ turn: { id: current.turnId } }),
          "turn/interrupt": ok({}),
        }),
      );
      const answer = responder.reply({ ...fixture, signal: controller.signal, onUsage });
      await flush();
      const server = servers[0]!;
      server.emit({
        method: "item/started",
        params: { ...current, item: { type: "contextCompaction", id: "compact" } },
      });
      account(server, current.turnId, 1500, 1504);
      account(server, current.turnId, 120, 1628);
      account(server, "previous", 1500, 1504);
      account(server, current.turnId, 1500, 1504);
      if (outcome === "cancelled") controller.abort();
      const status = outcome === "cancelled" ? "interrupted" : outcome;
      server.emit({
        method: "turn/completed",
        params: { threadId: current.threadId, turn: { id: current.turnId, status } },
      });
      await expect(answer).rejects.toBeInstanceOf(
        outcome === "cancelled" ? AgentCancelledError : AgentExecutionUncertainError,
      );
      expect(server.methods().includes("turn/interrupt")).toBe(outcome === "cancelled");
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage.mock.calls[0]![0]).toMatchObject({
        requests: 1,
        inputTokens: 120,
        outputTokens: 4,
        firstRequest: { inputTokens: 120 },
        peakContextTokens: 120,
        lastContextTokens: 120,
      });
      await responder.close();
    },
  );

  it("isolates cumulative totals by thread and ignores out-of-order duplicates at turn end", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          const { threadId } = msg.params;
          const id = msg.params.input[0].text;
          server.emit({ id: msg.id, result: { turn: { id } } });
          const totals = id === "first" ? [20, 40, 20] : id === "other" ? [40, 60] : [40, 80];
          for (const totalTokens of totals) {
            server.emit({
              method: "thread/tokenUsage/updated",
              params: {
                threadId,
                turnId: id,
                tokenUsage: { last: { inputTokens: 20 }, total: { totalTokens } },
              },
            });
          }
          server.emit({
            method: "turn/completed",
            params: { threadId, turn: { id, status: "completed", items: [agentMessage("ok")] } },
          });
        },
      }),
    );
    const run = async (threadId: string, prompt: string) =>
      (await responder.reply({ ...fixture, threadId, prompt })).usage?.requests;
    expect(await run("a", "first")).toBe(2);
    expect(await run("b", "other")).toBe(2);
    expect(await run("a", "next")).toBe(1);
    await responder.close();
  });

  it.each([0, 22])("counts growing parts once with a fixed total of %i", async (totalTokens) => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
    );
    const answer = responder.reply(fixture);
    await flush();
    const server = servers[0]!;
    for (const i of [1, 1, 2, 3, 3]) {
      const total = {
        totalTokens,
        inputTokens: 20 * i,
        cachedInputTokens: 3 * i,
        outputTokens: 2 * i,
      };
      const last = { inputTokens: 20, cachedInputTokens: 3, outputTokens: 2 };
      server.emit({
        method: "thread/tokenUsage/updated",
        params: { ...current, tokenUsage: { total, last } },
      });
    }
    finish(server, [agentMessage("done")]);
    await expect(answer).resolves.toMatchObject({
      usage: { requests: 3, inputTokens: 51, cacheReadTokens: 9, outputTokens: 6 },
    });
    await responder.close();
  });

  it("counts mixed totals across turns and a model switch", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          const turnId = msg.params.input[0].text;
          server.emit({ id: msg.id, result: { turn: { id: turnId } } });
          const update = (n: number, totalTokens: number) => {
            const last = { inputTokens: 110, cachedInputTokens: 26, outputTokens: 3 };
            const total = {
              totalTokens,
              inputTokens: n * 110,
              cachedInputTokens: n * 26,
              outputTokens: n * 3,
            };
            server.emit({
              method: "thread/tokenUsage/updated",
              params: { ...current, turnId, tokenUsage: { last, total } },
            });
          };
          if (turnId === "start") update(1, 113);
          if (turnId === "mixed") {
            for (const i of [1, 2, 2, 3, 4, 3]) update(i, 113);
          }
          if (turnId === "switch") {
            update(4, 113);
            update(5, 113);
            update(6, 226);
          }
          finish(server, [agentMessage("done")], turnId);
        },
      }),
    );
    for (const [prompt, requests] of [
      ["start", 1],
      ["mixed", 3],
      ["switch", 2],
    ] as const) {
      const onUsage = vi.fn();
      const reply = await responder.reply({
        ...fixture,
        prompt,
        onUsage,
        ...(prompt === "switch" ? { model: "alternate" } : {}),
      });
      expect(reply.usage).toMatchObject({
        requests,
        inputTokens: requests * 84,
        cacheReadTokens: requests * 26,
        outputTokens: requests * 3,
      });
      expect(onUsage).toHaveBeenCalledWith(reply.usage);
    }
    await responder.close();
  });

  it("records rerouting and distinct requests when cumulative usage is missing", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: current.turnId } }) }),
    );
    const answer = responder.reply(fixture);
    await flush();
    const server = servers[0]!;
    server.emit({ method: "model/rerouted", params: { ...current, toModel: "actual" } });
    server.emit({
      method: "model/rerouted",
      params: { ...current, toModel: "ignored", turnId: "old" },
    });
    for (const inputTokens of [20, 30])
      server.emit({
        method: "thread/tokenUsage/updated",
        params: { ...current, tokenUsage: { last: { inputTokens, outputTokens: 1 } } },
      });
    finish(server, [agentMessage("done")]);
    await expect(answer).resolves.toMatchObject({
      usage: { model: "actual", requests: 2, inputTokens: 50, outputTokens: 2 },
    });
    await responder.close();
  });

  it("uses the effective CLI model on cold resume without leaking any configuration", async () => {
    const { responder, servers, log } = setup(
      defaultHandlers({
        "config/read": ok({ config: { model: "configured", other: "not-for-logs" } }),
        "thread/resume": (msg, server) =>
          server.emit({
            id: msg.id,
            result: { thread: { id: fixture.threadId }, model: msg.params.model ?? "picked" },
          }),
      }),
    );
    await responder.reply(fixture);
    expect(servers[0]!.sent.find((m) => m.method === "thread/resume")?.params.model).toBe(
      "configured",
    );
    expect(servers[0]!.sent.find((m) => m.method === "turn/start")?.params.model).toBe(
      "configured",
    );
    expect(JSON.stringify([log.mock.calls, servers[0]!.sent])).not.toContain("not-for-logs");
    await responder.close();
  });

  it("does not hand a turn to a different resumed thread", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "thread/resume": ok({ thread: { id: "wrong" } }) }),
    );
    await expect(responder.reply(fixture)).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(servers[0]!.methods()).not.toContain("turn/start");
    await responder.close();
  });

  it("lets the next request proceed if the caller stops during setup", async () => {
    const controller = new AbortController();
    const { responder, servers } = setup();
    await expect(
      responder.reply({
        ...fixture,
        signal: controller.signal,
        onRuntimeEvent: () => controller.abort(),
      }),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(servers[0]!.methods()).not.toContain("turn/start");
    await expect(responder.reply(fixture)).resolves.toMatchObject({ text: "done" });
    await responder.close();
  });

  it("keeps a failed unacknowledged start locked when execution was already observed", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (msg, server) => {
          server.emit({
            method: "item/started",
            params: { ...current, item: { id: "tool", type: "fileChange" } },
          });
          server.emit({ id: msg.id, error: { code: -32600, message: "invalid request" } });
        },
      }),
    );
    await expect(responder.reply(fixture)).rejects.toMatchObject({ settled: false });
    await expect(responder.reply(fixture)).rejects.toBeInstanceOf(AgentNonRetryableError);
    await responder.close();
  });

  it("does not replace the baseline with a one-off model on idle resume", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({
          thread: { id: fixture.threadId },
          model: "original",
          reasoningEffort: "low",
        }),
        "thread/resume": (msg, server) =>
          server.emit({
            id: msg.id,
            result: {
              thread: { id: fixture.threadId },
              model: msg.params.model ?? "picked",
              reasoningEffort: msg.params.model ? "low" : "high",
            },
          }),
      }),
      {},
      { idleTimeoutMs: 20 },
    );
    await responder.reply({
      instructions: "rules",
      prompt: "first",
      model: "picked",
      effort: "high",
    });
    await vi.waitFor(() => expect(servers[0]?.killed).toBe(true));
    await responder.reply(fixture);
    expect(servers[1]!.sent.find((m) => m.method === "turn/start")?.params.model).toBe("original");
    await responder.close();
  });
});

describe("Codex subscription windows", () => {
  const short = { windowDurationMins: 300, usedPercent: 25 };
  const week = { windowDurationMins: 10080, usedPercent: 55 };
  const both = { primary: short, secondary: week };
  const weekly = { primary: week, secondary: null };
  const empty = { primary: null, secondary: null };

  async function pendingSnapshot() {
    const onQuota = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": ok({ thread: { id: fixture.threadId }, modelProvider: "openai" }),
        "turn/start": ok({ turn: { id: current.turnId } }),
      }),
    );
    const answer = responder.reply({ ...fixture, onQuota });
    await flush();
    const server = servers[0]!;
    const read = server.sent.find((m) => m.method === "account/rateLimits/read")!;
    return { responder, server, answer, onQuota, id: read.id };
  }

  it.each([
    { format: "legacy", result: { rateLimits: both }, update: empty },
    { format: "map", result: { rateLimitsByLimitId: { codex: both } }, update: empty },
    { format: "map without notification", result: { rateLimitsByLimitId: { codex: both } } },
  ])(
    "applies a $format snapshot in the same stdout chunk as completion",
    async ({ result, update }) => {
      const { responder, server, answer, onQuota, id } = await pendingSnapshot();
      if (update)
        server.emit({ method: "account/rateLimits/updated", params: { rateLimits: update } });
      // 模拟 readline 从同一个数据块连续读出两行，中间没有微任务。
      server.emit({ id, result });
      finish(server, [agentMessage("done")]);
      await expect(answer).resolves.toMatchObject({ text: "done" });
      expect(onQuota).toHaveBeenCalledTimes(1);
      expect(onQuota.mock.calls[0]?.[0]).toMatchObject([
        { minutes: 300, remaining: 75 },
        { minutes: 10080, remaining: 45 },
      ]);
      await responder.close();
    },
  );

  it("keeps a newer weekly reading when a stale snapshot and completion arrive together", async () => {
    const { responder, server, answer, onQuota, id } = await pendingSnapshot();
    server.emit({ method: "account/rateLimits/updated", params: { rateLimits: weekly } });
    server.emit({ id, result: { rateLimits: both } });
    finish(server, [agentMessage("done")]);
    await answer;
    expect(onQuota).toHaveBeenCalledTimes(1);
    expect(onQuota.mock.calls[0]?.[0]).toMatchObject([{ minutes: 10080, remaining: 45 }]);
    await responder.close();
  });

  it("ignores a snapshot that arrives during the next turn on the same thread", async () => {
    const { responder, server, answer, onQuota, id } = await pendingSnapshot();
    finish(server, [agentMessage("first")]);
    await answer;
    const next = responder.reply({ ...fixture, onQuota });
    await flush();
    expect(server.methods().filter((m) => m === "account/rateLimits/read")).toHaveLength(1);
    server.emit({ id, result: { rateLimits: both } });
    await flush();
    finish(server, [agentMessage("second")]);
    await expect(next).resolves.toMatchObject({ text: "second" });
    expect(onQuota).not.toHaveBeenCalled();
    await responder.close();
  });

  it("still completes if the quota callback throws while processing a snapshot", async () => {
    const { responder, server, answer, onQuota, id } = await pendingSnapshot();
    onQuota.mockImplementation(() => {
      throw new Error("report unavailable");
    });
    server.emit({ id, result: { rateLimits: both } });
    finish(server, [agentMessage("done")]);
    await expect(answer).resolves.toMatchObject({ text: "done" });
    expect(onQuota).toHaveBeenCalledTimes(1);
    await responder.close();
  });

  it.each([
    { events: [empty], expected: [300, 10080] },
    { events: [empty, weekly, empty], expected: [10080] },
    { events: [both, empty, { primary: short }], expected: [300, 10080] },
    { events: [both, weekly], expected: [10080] },
    { events: [weekly, both], expected: [300, 10080] },
    { events: [both, { primary: short, secondary: null }], expected: [300] },
    { events: [both, { primary: null, secondary: week }], expected: [10080] },
    { events: [both, { primary: week }], expected: [10080] },
    { events: [{ primary: week, secondary: short }, weekly], expected: [10080] },
    { events: [weekly, { limitId: "code_review", ...both }], expected: [10080] },
    { events: [weekly, { primary: week, secondary: week }], expected: [10080] },
    {
      events: [
        { primary: week, secondary: short },
        { primary: week, secondary: week },
      ],
      expected: [10080],
    },
    { events: [both, { secondary: { usedPercent: 200 } }], expected: [300, 10080] },
    { events: [both, { primary: null, secondary: short }], expected: [300] },
    { events: [both, { primary: week, secondary: short }], expected: [10080, 300] },
    { events: [{ primary: short }], expected: [300, 10080] },
  ])("applies $events before a delayed snapshot", async ({ events, expected }) => {
    const onQuota = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: fixture.threadId }, modelProvider: "openai" }),
        "account/rateLimits/read": ok({ rateLimits: both }),
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: current.turnId } } });
          for (const rateLimits of events)
            server.emit({ method: "account/rateLimits/updated", params: { rateLimits } });
        },
      }),
    );
    const answer = responder.reply({ instructions: "rules", prompt: "quota", onQuota });
    await flush();
    finish(servers[0]!, [agentMessage("done")]);
    await answer;
    expect(onQuota.mock.calls.at(-1)?.[0].map((w: { minutes: number }) => w.minutes)).toEqual(
      expected,
    );
    await responder.close();
  });
});

describe("Codex server requests", () => {
  const inputMethod = "item/tool/requestUserInput";
  const permissionMethod = "item/permissions/requestApproval";
  const approvalMethod = "item/commandExecution/requestApproval";
  const mcpMethod = "mcpServer/elicitation/request";
  const choice = {
    id: "color",
    header: "Style",
    question: "Color?",
    isSecret: false,
    isOther: true,
    options: [
      { label: "Blue", description: "Cold" },
      { label: "Red", description: "Warm" },
    ],
  };
  const form = {
    mode: "form",
    serverName: "local",
    message: "Build",
    requestedSchema: {
      type: "object",
      required: ["target", "deploy", "count", "name"],
      properties: {
        target: {
          type: "string",
          oneOf: [
            { const: "dev", title: "Local" },
            { const: "prod", title: "Live" },
          ],
        },
        deploy: { type: "boolean" },
        count: { type: "integer", minimum: 1, maximum: 3 },
        name: { type: "string", minLength: 2 },
      },
    },
  };
  const permissions = {
    network: { enabled: true },
    fileSystem: { read: ["/example/read"], write: ["/example/write"] },
  };
  async function start(access: "workspace" | "read-only" | "full" = "workspace") {
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": ok({ turn: { id: current.turnId } }),
        "turn/interrupt": ok({}),
      }),
      { access },
    );
    const controller = new AbortController();
    const requestApproval = vi.fn<NonNullable<AgentReplyInput["requestApproval"]>>(
      async () => true,
    );
    const askHuman = vi.fn<NonNullable<AgentReplyInput["askHuman"]>>(async () => undefined);
    const reply = responder
      .reply({ ...fixture, signal: controller.signal, askHuman, requestApproval })
      .catch((e) => e);
    await flush();
    const server = servers[0]!;
    const send = (method: string, params: object, id = "q") =>
      server.emit({ id, method, params: { ...current, ...params } });
    const close = async () => {
      finish(server, [agentMessage("done")]);
      await reply;
      await responder.close();
    };
    return { server, send, askHuman, requestApproval, close, controller, responder };
  }
  it("withdraws an expired user input once and ignores the delayed answer", async () => {
    const { server, askHuman, send, close } = await start();
    let late!: (text: string) => void;
    askHuman.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    send(inputMethod, { questions: [choice], autoResolutionMs: 10 });
    await vi.waitFor(() => expect(server.responseTo("q")?.result).toEqual({ answers: {} }));
    expect(askHuman.mock.calls[0]![0].timeoutMs).toBeGreaterThan(0);
    expect(askHuman.mock.calls[0]![0].timeoutMs).toBeLessThanOrEqual(10);
    expect(askHuman.mock.calls[0]![0].signal?.aborted).toBe(true);
    late("Blue");
    await flush();
    expect(server.sent.filter((m) => m.id === "q")).toHaveLength(1);
    await close();
  });
  it("carries the remaining deadline into later questions in the same request", async () => {
    const { send, askHuman, close } = await start();
    let next!: (answer: string) => void;
    askHuman
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            next = resolve;
          }),
      )
      .mockResolvedValueOnce("Blue");
    send(inputMethod, {
      questions: [choice, { ...choice, id: "second" }],
      autoResolutionMs: 10_000,
    });
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 15));
    next("Blue");
    await flush();
    const [first, second] = askHuman.mock.calls.map(([q]) => q.timeoutMs!);
    expect(second).toBeGreaterThan(0);
    expect(second).toBeLessThan(first!);
    await close();
  });
  it("stops a multi-question prompt when the server no longer needs it", async () => {
    const { server, askHuman, send, close } = await start();
    askHuman.mockResolvedValue("Blue");
    send(inputMethod, { questions: [choice, { ...choice, id: "next" }] });
    server.emit({
      method: "serverRequest/resolved",
      params: { threadId: fixture.threadId, requestId: "q" },
    });
    await flush();
    expect(askHuman).toHaveBeenCalledTimes(1);
    expect(server.responseTo("q")).toBeUndefined();
    await close();
  });
  it("supports explicit file entries without granting an entire directory tree on fallback", async () => {
    const { server, requestApproval, send, close } = await start();
    const fileSystem = {
      read: null,
      write: null,
      entries: [{ path: { type: "path", path: "/reports/file" }, access: "write" }],
    };
    send(permissionMethod, { permissions: { network: null, fileSystem } });
    await flush();
    expect(requestApproval.mock.calls[0]?.[0].detail).toContain("写入 /reports/file");
    expect(server.responseTo("q")?.result).toEqual({ scope: "turn", permissions: { fileSystem } });
    await close();
  });
  it("omits skipped fields and keeps typed false in an MCP form", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman
      .mockImplementationOnce(async (q) => q.choices?.[1])
      .mockImplementationOnce(async (q) => q.choices?.at(-1));
    send(mcpMethod, {
      ...form,
      requestedSchema: {
        type: "object",
        properties: {
          publish: { type: "boolean" },
          region: { type: "string", enum: ["test", "local"] },
        },
      },
    });
    await flush();
    expect(server.responseTo("q")?.result).toEqual({
      action: "accept",
      content: { publish: false },
      _meta: null,
    });
    await close();
  });
  it("declines an entirely skipped MCP form", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman.mockImplementationOnce(async (q) => q.choices?.at(-1));
    send(mcpMethod, {
      ...form,
      requestedSchema: { type: "object", properties: { publish: { type: "boolean" } } },
    });
    await flush();
    expect(askHuman.mock.calls[0]?.[0].summary).toBe("Build");
    expect(server.responseTo("q")?.result).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    await close();
  });
  it("never returns partially answered forms when a required value is invalid", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman.mockResolvedValueOnce("ok").mockResolvedValueOnce("invalid");
    send(mcpMethod, {
      ...form,
      requestedSchema: {
        type: "object",
        required: ["name", "day"],
        properties: { name: { type: "string" }, day: { type: "string", format: "date" } },
      },
    });
    await flush();
    expect(server.responseTo("q")?.result).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    await close();
  });
  it("returns native choices, an Other answer and free text by question id", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman
      .mockResolvedValueOnce("Blue")
      .mockImplementationOnce(async (q) => q.choices!.at(-1))
      .mockResolvedValueOnce("Green")
      .mockResolvedValueOnce("memo");
    send(inputMethod, {
      questions: [choice, { ...choice, id: "other" }, { ...choice, id: "note", options: null }],
    });
    await flush();
    expect(askHuman.mock.calls[0]?.[0].detail).toContain("Cold");
    expect(server.responseTo("q")?.result).toEqual({
      answers: {
        color: { answers: ["Blue"] },
        other: { answers: ["Green"] },
        note: { answers: ["memo"] },
      },
    });
    await close();
  });
  it("keeps secret, malformed and mismatched requests out of the room", async () => {
    const { server, send, askHuman, requestApproval, close } = await start();
    send(
      inputMethod,
      { questions: [choice, { ...choice, id: "other", isSecret: true }] },
      "secret",
    );
    send(inputMethod, { questions: [choice, choice] }, "duplicate");
    send(inputMethod, { questions: [{ ...choice, is_secret: true }] }, "unrecognized");
    send(inputMethod, { turnId: "old", questions: [choice] }, "old");
    send(approvalMethod, { threadId: "wrong", command: "wrong" }, "wrong");
    send(approvalMethod, { turnId: "old", command: "wrong" }, "oldCommand");
    send(
      approvalMethod,
      { command: "wrong", availableDecisions: ["decline", "acceptForSession"] },
      "persistent",
    );
    send(
      mcpMethod,
      { ...form, mode: "url", url: "https://example.test", requestedSchema: undefined },
      "url",
    );
    send(
      mcpMethod,
      {
        ...form,
        requestedSchema: { type: "object", properties: { password: { type: "string" } } },
      },
      "password",
    );
    await flush();
    expect(askHuman).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    for (const id of ["secret", "unrecognized", "duplicate", "old"])
      expect(server.responseTo(id)?.result).toEqual({ answers: {} });
    for (const id of ["oldCommand", "wrong", "persistent"])
      expect(server.responseTo(id)?.result).toEqual({ decision: "decline" });
    for (const id of ["url", "password"])
      expect(server.responseTo(id)?.result.action).toBe("decline");
    await close();
  });
  it.each([
    "Enter your passcode",
    "Pass-code",
    "请输入动态口令",
    "动态密碼",
    "loginPin",
    "OTPCode",
    "one–time code",
    "PIN",
    "oneTimeCode",
    "verification_code",
    "ＰＡＳＳＣＯＤＥ",
    "短信校验码",
    "安全码",
    "２ＦＡ",
  ])("keeps %s out of public native and MCP questions", async (value) => {
    const { server, send, askHuman, requestApproval, close } = await start();
    send(
      inputMethod,
      { questions: [choice, { ...choice, id: "extra", question: value }] },
      "native",
    );
    for (const [id, properties] of [
      ["name", { [value]: { type: "string" } }],
      ["title", { label: { type: "boolean" }, prompt: { type: "string", title: value } }],
      ["description", { another: { type: "string", description: value } }],
    ] as const)
      send(mcpMethod, { ...form, requestedSchema: { type: "object", properties } }, id);
    await flush();
    expect(askHuman).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(server.responseTo("native")?.result).toEqual({ answers: {} });
    for (const id of ["name", "title", "description"])
      expect(server.responseTo(id)?.result.action).toBe("decline");
    await close();
  });
  it("preserves ordinary input containing the letters pin", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman.mockResolvedValueOnce("Blue");
    send(inputMethod, { questions: [{ ...choice, question: "Shipping method?" }] });
    await flush();
    expect(server.responseTo("q")?.result.answers.color.answers).toEqual(["Blue"]);
    await close();
  });
  it("labels terminal input separately and shows both working directory and environment", async () => {
    const { send, requestApproval, server, close } = await start();
    for (const kind of ["command", "humanCommand", "writeStdin", "future"])
      send(
        approvalMethod,
        { kind, environmentId: "local", cwd: "/workspace", command: "echo fixture", reason: "why" },
        kind,
      );
    send(approvalMethod, { kind: "writeStdin" }, "blank");
    send(approvalMethod, { kind: "command", command: "echo fixture", cwd: "a\nb" }, "badDir");
    send(approvalMethod, { kind: "command", command: ["echo", {}] }, "badCommand");
    await flush();
    expect(requestApproval.mock.calls.map(([r]) => r.tool)).toEqual([
      "command",
      "humanCommand",
      "writeStdin",
    ]);
    for (const [r] of requestApproval.mock.calls) {
      expect(r.detail).toContain("local");
      expect(r.detail).toContain("/workspace");
      expect(r.detail).toContain("why");
    }
    expect(requestApproval.mock.calls[2]![0].summary).toContain("终端");
    for (const id of ["future", "blank", "badDir", "badCommand"])
      expect(server.responseTo(id)?.result).toEqual({ decision: "decline" });
    await close();
  });
  it("shows the exact requested network and paths, and never grants session scope", async () => {
    const { server, send, requestApproval, close } = await start();
    send(permissionMethod, { permissions, reason: "Sync" });
    send(
      approvalMethod,
      { command: "connect", networkApprovalContext: { host: "example.test", protocol: "https" } },
      "net",
    );
    await flush();
    expect(server.responseTo("q")?.result).toEqual({ scope: "turn", permissions });
    const prompt = requestApproval.mock.calls[0]![0];
    expect(prompt.detail).toContain("/example/read");
    expect(prompt.detail).toContain("/example/write");
    expect(prompt.summary).toContain("网络");
    expect(requestApproval.mock.calls[1]![0].summary).toContain("example.test");
    expect(server.responseTo("net")?.result).toEqual({ decision: "accept" });
    await close();
  });
  it.each(["read-only", "full"] as const)("never expands %s permissions", async (access) => {
    const { server, send, requestApproval, close } = await start(access);
    send(permissionMethod, { permissions });
    await flush();
    expect(server.responseTo("q")?.result).toEqual({ scope: "turn", permissions: {} });
    expect(requestApproval).not.toHaveBeenCalled();
    await close();
  });
  it("rejects unknown, hidden, truncated and refused grants", async () => {
    const { server, send, requestApproval, close } = await start();
    requestApproval.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("closed"));
    const invalid = [
      { ...permissions, extra: true },
      { fileSystem: { write: ["/a\nb"] } },
      { fileSystem: { read: ["/a/*"] } },
      { fileSystem: { read: ["/" + "p".repeat(4200)] } },
      { network: { enabled: false } },
      { fileSystem: { entries: [{ path: { type: "special" }, access: "write" }] } },
    ];
    [...invalid, permissions, permissions].forEach((permissions, i) =>
      send(permissionMethod, { permissions }, String(i)),
    );
    await flush();
    expect(requestApproval).toHaveBeenCalledTimes(2);
    for (let i = 0; i < invalid.length + 2; i++)
      expect(server.responseTo(String(i))?.result).toEqual({ scope: "turn", permissions: {} });
    await close();
  });
  it("returns typed MCP fields only after the whole form is valid", async () => {
    const { server, send, askHuman, close } = await start();
    askHuman
      .mockImplementationOnce(async (q) => q.choices![1])
      .mockImplementationOnce(async (q) => q.choices![0])
      .mockResolvedValueOnce("2")
      .mockResolvedValueOnce("ok");
    send(mcpMethod, form);
    await flush();
    expect(server.responseTo("q")?.result).toEqual({
      action: "accept",
      content: { target: "prod", deploy: true, count: 2, name: "ok" },
      _meta: null,
    });
    for (const count of ["3.4", "9", "1e999", undefined]) {
      askHuman
        .mockImplementationOnce(async (q) => q.choices![1])
        .mockImplementationOnce(async (q) => q.choices![1])
        .mockResolvedValueOnce(count);
      send(mcpMethod, form, String(count));
      await flush();
      expect(server.responseTo(String(count))?.result).toEqual({
        action: "decline",
        content: null,
        _meta: null,
      });
    }
    await close();
  });
  it.each(["resolved", "stop", "completed", "exit"] as const)(
    "withdraws a pending request on %s and discards late approval",
    async (reason) => {
      const { server, send, requestApproval, close, controller } = await start();
      let allow!: (value: boolean) => void;
      requestApproval.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            allow = resolve;
          }),
      );
      send(approvalMethod, { command: "run" });
      await flush();
      const signal = requestApproval.mock.calls[0]![0].signal;
      server.emit({
        method: "serverRequest/resolved",
        params: { threadId: "unrelated", requestId: "q" },
      });
      expect(signal?.aborted).toBe(false);
      if (reason === "resolved")
        server.emit({
          method: "serverRequest/resolved",
          params: { threadId: fixture.threadId, requestId: "q" },
        });
      if (reason === "stop") controller.abort();
      if (reason === "completed") finish(server, [agentMessage("ok")]);
      if (reason === "exit") server.exit();
      expect(signal?.aborted).toBe(true);
      allow(true);
      await flush();
      expect(server.responseTo("q")).toBeUndefined();
      await close();
    },
  );
});

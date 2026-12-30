import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TraceStep } from "./hive-protocol.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpResponder,
  decideAcpPermission,
  isInsideDir,
  isMcpHiveTool,
  type AcpResponderOptions,
} from "./acp-responder.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentUpstreamError,
} from "./responder.js";
import type { StdioExit, StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "acp-agent",
  token: "test-token",
};

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Handler = (message: Message, agent: FakeAgent) => void;

/** 假的 ACP Agent：记录客户端发出的消息，并按 handlers 自动应答 */
class FakeAgent implements StdioTransport {
  readonly sent: Message[] = [];
  private lineListeners: Array<(line: string) => void> = [];
  private exitListeners: Array<(exit: StdioExit) => void> = [];
  killed = false;

  constructor(
    readonly args: string[],
    readonly env: Record<string, string> | undefined,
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
  onExit(listener: (exit: StdioExit) => void) {
    this.exitListeners.push(listener);
  }
  kill() {
    this.killed = true;
  }

  emit(message: unknown) {
    for (const listener of this.lineListeners) listener(JSON.stringify(message));
  }
  update(sessionId: string, update: Record<string, unknown>) {
    this.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }
  exit(exit: Partial<StdioExit> = {}) {
    for (const listener of this.exitListeners) {
      listener({ code: 1, signal: null, stderr: "", ...exit });
    }
  }
  methods() {
    return this.sent.filter((message) => message.method).map((message) => message.method);
  }
  request(method: string) {
    return this.sent.find((message) => message.method === method);
  }
  requests(method: string) {
    return this.sent.filter((message) => message.method === method);
  }
  responseTo(id: unknown) {
    return this.sent.find((message) => message.id === id && !message.method);
  }
}

const ok =
  (result: unknown): Handler =>
  (message, agent) =>
    agent.emit({ id: message.id, result });

const text = (value: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
});

const initializeResult = (extra: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
  ...extra,
});

/** 默认 handlers：握手、新会话、回合输出一段文字后正常结束 */
function defaultHandlers(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    initialize: ok(initializeResult()),
    "session/new": ok({ sessionId: "ses-new" }),
    "session/resume": ok({}),
    "session/load": ok(null),
    "session/prompt": (message, agent) => {
      agent.update(message.params.sessionId, text("done"));
      agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
    },
    ...overrides,
  };
}

function setup(
  handlers: Record<string, Handler> = defaultHandlers(),
  extra: Partial<AcpResponderOptions> = {},
  deps: { requestTimeoutMs?: number; cancelGraceMs?: number; idleTimeoutMs?: number } = {},
) {
  const agents: FakeAgent[] = [];
  const createTransport = vi.fn(
    (_command: string, args: string[], options: { cwd: string; env?: Record<string, string> }) => {
      const agent = new FakeAgent(args, options.env, handlers);
      agents.push(agent);
      return agent;
    },
  );
  const log = vi.fn();
  const responder = new AcpResponder(
    {
      label: "TestAgent",
      command: "test-agent",
      args: ["acp"],
      env: { TEST_ENV: "1" },
      cwd: "/workspace",
      hive,
      log,
      ...extra,
    },
    { createTransport, clientVersion: "9.9.9", ...deps },
  );
  return { responder, agents, createTransport, log };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AcpResponder", () => {
  it("initializes, injects the Hive MCP into a new session and prefixes the rules", async () => {
    const { responder, agents, createTransport } = setup();

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "done",
      threadId: "ses-new",
    });

    expect(createTransport).toHaveBeenCalledWith("test-agent", ["acp"], {
      cwd: "/workspace",
      env: { TEST_ENV: "1" },
    });
    const agent = agents[0]!;
    expect(agent.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(agent.request("initialize")?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "superhive", title: "SuperHive", version: "9.9.9" },
    });
    expect(agent.request("session/new")?.params).toEqual({
      cwd: "/workspace",
      mcpServers: [
        {
          type: "http",
          name: "hive",
          url: "http://localhost:8787/mcp",
          headers: [
            { name: "Authorization", value: "Bearer test-token" },
            { name: "X-Hive-Room", value: "general" },
            { name: "X-Hive-Agent-Name", value: "acp-agent" },
          ],
        },
      ],
    });
    expect(agent.request("session/prompt")?.params).toEqual({
      sessionId: "ses-new",
      prompt: [{ type: "text", text: "rules\n\n---\n\nhi" }],
    });
  });

  it("puts thought chunks on one thinking step and ends it when the agent starts talking", async () => {
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          const sessionId = message.params.sessionId;
          for (const piece of ["先读 ", "README，", "token=abcdef123456"]) {
            agent.update(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: piece },
            });
          }
          agent.update(sessionId, text("好了。"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
    );
    const steps: TraceStep[] = [];
    await responder.reply({ instructions: "r", prompt: "p", onTrace: (step) => steps.push(step) });
    const thinking = steps.filter((step) => step.kind === "thinking");
    expect(new Set(thinking.map((step) => step.id)).size).toBe(1);
    expect(thinking.at(-1)).toMatchObject({ status: "ok", text: "先读 README，token=***" });
  });

  it("returns the final answer after tool calls and reports tool progress", async () => {
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          const sessionId = message.params.sessionId;
          agent.update(sessionId, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "…" },
          });
          agent.update(sessionId, text("先看一下成员。"));
          agent.update(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "bash",
            kind: "execute",
            status: "pending",
          });
          agent.update(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "t1",
            title: "ls -la",
            kind: "execute",
            status: "in_progress",
          });
          agent.update(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "t2",
            title: "hive_members_list",
            kind: "other",
            status: "pending",
          });
          agent.update(sessionId, text("房间里有 "));
          agent.update(sessionId, text("4 位成员。"));
          // 其他会话的更新不应混进来
          agent.update("ses-other", text("无关内容"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
    );
    const progress: string[] = [];

    await expect(
      responder.reply({ instructions: "rules", prompt: "hi", onProgress: (p) => progress.push(p) }),
    ).resolves.toEqual({ text: "房间里有 4 位成员。", threadId: "ses-new" });
    expect(progress).toEqual([
      "思考中",
      "执行命令：bash",
      "执行命令：ls -la",
      "调用工具：hive_members_list",
    ]);
  });

  it("resumes an existing session without repeating the rules unless asked to", async () => {
    const { responder, agents } = setup();

    await responder.reply({ instructions: "rules", prompt: "first", threadId: "ses-old" });
    await responder.reply({
      instructions: "rules",
      prompt: "second",
      threadId: "ses-old",
      refreshInstructions: true,
    });

    const agent = agents[0]!;
    // 同一进程内已恢复的会话不再重复 resume
    expect(agent.methods()).toEqual([
      "initialize",
      "session/resume",
      "session/prompt",
      "session/prompt",
    ]);
    expect(agent.request("session/resume")?.params).toMatchObject({
      sessionId: "ses-old",
      cwd: "/workspace",
    });
    const prompts = agent.sent.filter((message) => message.method === "session/prompt");
    expect(prompts[0]?.params.prompt[0].text).toBe("first");
    expect(prompts[1]?.params.prompt[0].text).toBe("rules\n\n---\n\nsecond");
  });

  it("puts the rules into the session system prompt when the agent supports it", async () => {
    const systemPromptMeta = (instructions: string) => ({ sys: { append: instructions } });
    const { responder, agents } = setup(defaultHandlers(), { systemPromptMeta });

    await responder.reply({ instructions: "rules", prompt: "first" });
    // 完整上下文的回合（refreshInstructions）规则没变：不再把整套规则拼进消息
    await responder.reply({
      instructions: "rules",
      prompt: "second",
      threadId: "ses-new",
      refreshInstructions: true,
    });
    // 规则变了，会话已经在这个进程里打开：系统提示换不了，退回拼进消息
    await responder.reply({
      instructions: "rules v2",
      prompt: "third",
      threadId: "ses-new",
      refreshInstructions: true,
    });

    const agent = agents[0]!;
    expect(agent.request("session/new")?.params._meta).toEqual({ sys: { append: "rules" } });
    const prompts = agent.requests("session/prompt").map((m) => m.params.prompt[0].text);
    expect(prompts).toEqual(["first", "second", "rules v2\n\n---\n\nthird"]);
  });

  it("reports the turn's usage with the session's model and thinking level", async () => {
    const { responder } = setup(
      defaultHandlers({
        "session/new": ok({
          sessionId: "ses-new",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "gemini-3.1-pro",
              options: [{ value: "gemini-3.1-pro" }],
            },
            {
              id: "thought_level",
              category: "thought_level",
              currentValue: "low",
              options: [{ value: "low" }, { value: "high" }],
            },
          ],
        }),
        "session/prompt": (message, agent) => {
          const sessionId = message.params.sessionId;
          // 一次并行的两个读取、隔着一段话的一次修改，加最后的回答：估三次模型请求
          agent.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "a", kind: "read" });
          agent.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "b", kind: "read" });
          agent.update(sessionId, text("看过了"));
          agent.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c", kind: "edit" });
          agent.update(sessionId, text("改好了"));
          agent.emit({
            id: message.id,
            result: {
              stopReason: "end_turn",
              usage: {
                inputTokens: 30_000,
                outputTokens: 600,
                cachedReadTokens: 12_000,
                cachedWriteTokens: 0,
                thoughtTokens: 0,
                totalTokens: 30_600,
              },
            },
          });
        },
      }),
    );
    const usages: unknown[] = [];
    await responder.reply({ instructions: "r", prompt: "p", onUsage: (u) => usages.push(u) });
    expect(usages).toEqual([
      expect.objectContaining({
        model: "gemini-3.1-pro",
        effort: "low",
        inputTokens: 18_000,
        cacheReadTokens: 12_000,
        cacheWriteTokens: 0,
        outputTokens: 600,
        requests: 3,
        peakContextTokens: 10_000,
      }),
    ]);
  });

  it("counts back-to-back tool calls seconds apart as separate model requests", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 5_000));
    try {
      const { responder } = setup(
        defaultHandlers({
          "session/prompt": (message, agent) => {
            const sessionId = message.params.sessionId;
            agent.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "a", kind: "read" });
            agent.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "b", kind: "edit" });
            agent.update(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "c",
              kind: "execute",
            });
            agent.update(sessionId, text("done"));
            agent.emit({
              id: message.id,
              result: { stopReason: "end_turn", usage: { inputTokens: 4_000, outputTokens: 10 } },
            });
          },
        }),
      );
      const onUsage = vi.fn();
      await responder.reply({ instructions: "r", prompt: "p", onUsage });
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ requests: 4 }));
    } finally {
      now.mockRestore();
    }
  });

  it("reports no usage when the agent does not send any", async () => {
    const { responder } = setup();
    const onUsage = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onUsage });
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("re-sends the system prompt when resuming a session in a new process", async () => {
    const systemPromptMeta = (instructions: string) => ({ sys: { append: instructions } });
    const { responder, agents } = setup(defaultHandlers(), { systemPromptMeta });

    await responder.reply({
      instructions: "rules v2",
      prompt: "hi",
      threadId: "ses-old",
      refreshInstructions: true,
    });

    const agent = agents[0]!;
    expect(agent.request("session/resume")?.params).toMatchObject({
      sessionId: "ses-old",
      _meta: { sys: { append: "rules v2" } },
    });
    expect(agent.request("session/prompt")?.params.prompt[0].text).toBe("hi");
  });

  it("falls back to session/load and ignores the replayed history", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        initialize: ok({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
        "session/load": (message, agent) => {
          agent.update(message.params.sessionId, text("历史回放"));
          agent.emit({ id: message.id, result: null });
        },
      }),
    );

    await expect(
      responder.reply({ instructions: "rules", prompt: "hi", threadId: "ses-old" }),
    ).resolves.toEqual({ text: "done", threadId: "ses-old" });
    expect(agents[0]!.methods()).toEqual(["initialize", "session/load", "session/prompt"]);
  });

  it("starts a new session with the rules when the old one cannot be restored", async () => {
    const { responder, agents, log } = setup(
      defaultHandlers({
        "session/resume": (message, agent) =>
          agent.emit({ id: message.id, error: { code: -32602, message: "session not found" } }),
      }),
    );

    await expect(
      responder.reply({
        instructions: "rules",
        prompt: "hi",
        threadId: "ses-gone",
        refreshInstructions: true,
      }),
    ).resolves.toEqual({ text: "done", threadId: "ses-new" });
    expect(agents[0]!.request("session/prompt")?.params.prompt[0].text).toBe("rules\n\n---\n\nhi");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("旧会话 ses-gone 已失效"));
  });

  it("hands a failed restore back to the bridge when the prompt only has new messages", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        "session/resume": (message, agent) =>
          agent.emit({ id: message.id, error: { code: -32602, message: "session not found" } }),
      }),
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi", threadId: "ses-gone" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    // 新会话看不到房间上下文：不在这里开，等 Bridge 带完整上下文重来
    expect(agents[0]!.methods()).not.toContain("session/new");
    expect(agents[0]!.methods()).not.toContain("session/prompt");
  });

  it("reports a prompt rejected for a missing session as a broken session", async () => {
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) =>
          agent.emit({
            id: message.id,
            error: { code: -32603, message: "Session not found: ses-old" },
          }),
      }),
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi", threadId: "ses-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      false,
    );
  });

  it("switches the session model through session/set_config_option when it is offered", async () => {
    const configOptions = [
      {
        id: "model",
        currentValue: "anthropic/main",
        options: [
          { value: "anthropic/main", name: "Main" },
          { value: "openai/backup", name: "Backup" },
        ],
      },
    ];
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", configOptions }),
        "session/set_config_option": ok({ configOptions }),
      }),
    );
    await responder.reply({ instructions: "rules", prompt: "hi", model: "openai/backup" });
    expect(agents[0]!.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(agents[0]!.request("session/set_config_option")?.params).toEqual({
      sessionId: "ses-new",
      configId: "model",
      value: "openai/backup",
    });
    // 已经是这个模型：不再切
    await responder.reply({
      instructions: "rules",
      prompt: "a",
      threadId: "ses-new",
      model: "openai/backup",
    });
    const switches = () =>
      agents[0]!.requests("session/set_config_option").map((message: any) => message.params.value);
    expect(switches()).toEqual(["openai/backup"]);
    // 没指定模型的回合切回会话原来的模型：「换个模型重试」只管那一次
    await responder.reply({ instructions: "rules", prompt: "b", threadId: "ses-new" });
    expect(switches()).toEqual(["openai/backup", "anthropic/main"]);
    // 人指定了运行时没有的模型：明说，不悄悄用原模型跑
    const failure = responder.reply({
      instructions: "rules",
      prompt: "c",
      threadId: "ses-new",
      model: "nope/x",
    });
    await expect(failure).rejects.toThrow("没有模型 nope/x");
    expect(((await failure.catch((error) => error)) as AgentUpstreamError).kind).toBe(
      "model_unavailable",
    );
  });

  it("switches the thought_level config option for the per-turn effort", async () => {
    const thinking = (values: string[], current: string) => ({
      id: "thinking",
      category: "thought_level",
      currentValue: current,
      options: values.map((value) => ({ value, name: value })),
    });
    const model = {
      id: "model",
      category: "model",
      currentValue: "glm/a",
      options: [{ value: "glm/a" }, { value: "glm/b" }],
    };
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({
          sessionId: "ses-new",
          configOptions: [model, thinking(["off", "low", "high", "max"], "high")],
        }),
        // 换到 glm/b 后能选的强度变了（没有 max）
        "session/set_config_option": (message, agent) =>
          agent.emit({
            id: message.id,
            result:
              message.params.configId === "model" && message.params.value === "glm/b"
                ? { configOptions: [model, thinking(["off", "low"], "low")] }
                : {},
          }),
      }),
    );
    const switches = () =>
      agents[0]!
        .requests("session/set_config_option")
        .map((message: any) => `${message.params.configId}=${message.params.value}`);
    await responder.reply({ instructions: "rules", prompt: "a", effort: "max" });
    expect(switches()).toEqual(["thinking=max"]);
    // 没指定的回合切回会话原来的强度
    await responder.reply({ instructions: "rules", prompt: "b", threadId: "ses-new" });
    expect(switches()).toEqual(["thinking=max", "thinking=high"]);
    // 当前模型不支持的档位：不切，告诉 Bridge 这一轮按原强度跑，不让整轮失败
    const ignored = vi.fn();
    await responder.reply({
      instructions: "rules",
      prompt: "c",
      threadId: "ses-new",
      model: "glm/b",
      effort: "max",
      onEffortIgnored: ignored,
    });
    expect(ignored).toHaveBeenCalledWith("max", ["off", "low"]);
    expect(switches()).toEqual(["thinking=max", "thinking=high", "model=glm/b"]);
  });

  it("tells the bridge an effort was ignored when the session has no thought_level option", async () => {
    const { responder } = setup(defaultHandlers());
    const ignored = vi.fn();
    await responder.reply({
      instructions: "r",
      prompt: "a",
      effort: "high",
      onEffortIgnored: ignored,
    });
    expect(ignored).toHaveBeenCalledWith("high", []);
  });

  it("clears cached efforts when switching to a model without thought_level and restores them when switching back", async () => {
    const thoughtLevel = (values: string[], current: string) => ({
      id: "thought_level",
      category: "thought_level",
      currentValue: current,
      options: values.map((value) => ({ value, name: value })),
    });
    const modelOption = (current: string) => ({
      id: "model",
      category: "model",
      currentValue: current,
      options: [{ value: "gemini-4-neon" }, { value: "gemini-pro-orchestrator-neon" }],
    });
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({
          sessionId: "ses-agy",
          configOptions: [
            modelOption("gemini-4-neon"),
            thoughtLevel(["low", "medium", "high", "xhigh"], "high"),
          ],
        }),
        "session/set_config_option": (message, agent) => {
          if (message.params.configId === "model") {
            const next = message.params.value;
            return agent.emit({
              id: message.id,
              result: {
                configOptions:
                  next === "gemini-pro-orchestrator-neon"
                    ? [modelOption(next)]
                    : [modelOption(next), thoughtLevel(["low", "medium", "high", "xhigh"], "high")],
              },
            });
          }
          agent.emit({ id: message.id, result: {} });
        },
        "session/prompt": (message, agent) => {
          agent.update(message.params.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          });
          agent.emit({
            id: message.id,
            result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
          });
        },
      }),
    );
    const switches = () =>
      agents[0]!
        .requests("session/set_config_option")
        .map((message: any) => `${message.params.configId}=${message.params.value}`);

    // 第一轮把 gemini-4-neon 切到 low
    const usage1 = vi.fn();
    await responder.reply({ instructions: "rules", prompt: "a", effort: "low", onUsage: usage1 });
    expect(switches()).toEqual(["thought_level=low"]);
    expect(usage1).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-4-neon", effort: "low" }),
    );

    // 第二轮切到没有 thought_level 的 Orchestrator 并带 effort：不发无效 thought_level、触发 ignored、用量不带旧 effort
    const ignored = vi.fn();
    const usage2 = vi.fn();
    await responder.reply({
      instructions: "rules",
      prompt: "b",
      threadId: "ses-agy",
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
      onEffortIgnored: ignored,
      onUsage: usage2,
    });
    expect(ignored).toHaveBeenCalledWith("high", []);
    expect(switches()).toEqual(["thought_level=low", "model=gemini-pro-orchestrator-neon"]);
    expect(usage2).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-pro-orchestrator-neon" }),
    );
    expect(usage2.mock.calls[0]![0]).not.toHaveProperty("effort");

    // 第三轮切回 gemini-4-neon 并指定 xhigh：恢复 thought_level 选项并正确切换
    const usage3 = vi.fn();
    await responder.reply({
      instructions: "rules",
      prompt: "c",
      threadId: "ses-agy",
      model: "gemini-4-neon",
      effort: "xhigh",
      onUsage: usage3,
    });
    expect(switches()).toEqual([
      "thought_level=low",
      "model=gemini-pro-orchestrator-neon",
      "model=gemini-4-neon",
      "thought_level=xhigh",
    ]);
    expect(usage3).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-4-neon", effort: "xhigh" }),
    );
  });

  it("ends an idle agent process and restores the session in a fresh one next time", async () => {
    const { responder, agents, createTransport, log } = setup(
      defaultHandlers(),
      {},
      {
        idleTimeoutMs: 30,
      },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      threadId: "ses-new",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(agents[0]!.killed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("已空闲"));

    await expect(
      responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" }),
    ).resolves.toMatchObject({ text: "done", threadId: "ses-new" });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(agents[1]!.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(agents[1]!.request("session/resume")?.params).toMatchObject({ sessionId: "ses-new" });
    await responder.close();
  });

  it("answers permission requests according to the access mode", async () => {
    const options = [
      { optionId: "yes", name: "Allow once", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ];
    const permissionHandlers = defaultHandlers({
      "session/prompt": (message, agent) => {
        const sessionId = message.params.sessionId;
        agent.emit({
          jsonrpc: "2.0",
          id: "p1",
          method: "session/request_permission",
          params: { sessionId, options, toolCall: { title: "ls", kind: "execute" } },
        });
        agent.emit({
          jsonrpc: "2.0",
          id: "p2",
          method: "session/request_permission",
          params: {
            sessionId,
            options,
            toolCall: { title: "edit", kind: "edit", locations: [{ path: "/workspace/a.ts" }] },
          },
        });
        agent.emit({
          jsonrpc: "2.0",
          id: "p3",
          method: "session/request_permission",
          params: {
            sessionId,
            options,
            toolCall: { title: "rm", kind: "delete", rawInput: { path: "../outside.txt" } },
          },
        });
        agent.update(sessionId, text("ok"));
        agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
      },
    });
    const asked: string[] = [];
    const outcomes = async (access: "read-only" | "workspace" | "full", allow?: boolean) => {
      const { responder, agents } = setup(permissionHandlers, { access });
      await responder.reply({
        instructions: "rules",
        prompt: "hi",
        ...(allow === undefined
          ? {}
          : {
              requestApproval: async (request) => {
                asked.push(`${request.tool}:${request.summary}`);
                return allow;
              },
            }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      return ["p1", "p2", "p3"].map(
        (id) => agents[0]!.responseTo(id)?.result.outcome.optionId as string,
      );
    };

    expect(await outcomes("read-only")).toEqual(["no", "no", "no"]);
    expect(await outcomes("workspace")).toEqual(["yes", "yes", "no"]);
    expect(await outcomes("full")).toEqual(["yes", "yes", "yes"]);
    // 工作区档超出范围的交给人批：批了放行，拒了照旧拒绝；只读档不问人
    expect(await outcomes("workspace", true)).toEqual(["yes", "yes", "yes"]);
    expect(await outcomes("workspace", false)).toEqual(["yes", "yes", "no"]);
    expect(await outcomes("read-only", true)).toEqual(["no", "no", "no"]);
    expect(asked).toEqual(["delete:rm", "delete:rm"]);
  });

  it("cancels the turn with session/cancel when the signal aborts", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        "session/prompt": () => undefined,
        "session/cancel": (_message, agent) => {
          const prompt = agent.request("session/prompt")!;
          agent.emit({ id: prompt.id, result: { stopReason: "cancelled" } });
        },
      }),
    );
    const controller = new AbortController();

    const reply = responder.reply({
      instructions: "rules",
      prompt: "hi",
      signal: controller.signal,
    });
    await flush();
    controller.abort();

    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    expect(agents[0]!.request("session/cancel")?.params).toEqual({ sessionId: "ses-new" });
    expect(agents[0]!.killed).toBe(false);
  });

  it("kills the agent when it does not stop within the grace period, then recovers", async () => {
    let hang = true;
    const { responder, agents } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          if (hang) return;
          agent.update(message.params.sessionId, text("recovered"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
      {},
      { cancelGraceMs: 10 },
    );
    const controller = new AbortController();

    const reply = responder.reply({
      instructions: "rules",
      prompt: "hi",
      signal: controller.signal,
    });
    await flush();
    controller.abort();

    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    expect(agents[0]!.killed).toBe(true);

    hang = false;
    await expect(
      responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" }),
    ).resolves.toEqual({ text: "recovered", threadId: "ses-new" });
    expect(agents[1]!.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
  });

  it("rejects the turn when the agent exits and restores the session in a new process", async () => {
    let first = true;
    const { responder, agents } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          if (first) {
            first = false;
            agent.exit({ code: 1, stderr: "boom" });
            return;
          }
          agent.update(message.params.sessionId, text("recovered"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
    );

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      /TestAgent 意外退出（code=1）：boom/,
    );
    await expect(
      responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" }),
    ).resolves.toEqual({ text: "recovered", threadId: "ses-new" });
    expect(agents).toHaveLength(2);
    expect(agents[1]!.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
  });

  it("reports a missing command clearly", async () => {
    const { responder, agents } = setup(defaultHandlers({ initialize: () => undefined }));

    const reply = responder.reply({ instructions: "rules", prompt: "hi" });
    await flush();
    agents[0]!.exit({ code: null, error: Object.assign(new Error("spawn"), { code: "ENOENT" }) });

    await expect(reply).rejects.toThrow("找不到 TestAgent 命令 “test-agent”");
  });

  it("refuses incompatible protocol versions", async () => {
    const { responder, agents } = setup(
      defaultHandlers({ initialize: ok({ protocolVersion: 2 }) }),
    );

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "ACP 协议版本为 2",
    );
    expect(agents[0]!.killed).toBe(true);
  });

  it("keeps partial answers on max_tokens and rejects refusals or empty replies", async () => {
    const withStop = (stopReason: string, body?: string) =>
      setup(
        defaultHandlers({
          "session/prompt": (message, agent) => {
            if (body) agent.update(message.params.sessionId, text(body));
            agent.emit({ id: message.id, result: { stopReason } });
          },
        }),
      ).responder.reply({ instructions: "rules", prompt: "hi" });

    await expect(withStop("max_tokens", "部分回答")).resolves.toEqual({
      text: "部分回答",
      threadId: "ses-new",
    });
    // 模型拒答：原样重跑还是拒绝，按上游出错交给 Bridge，不自动重试
    const refused = await withStop("refusal", "不行").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AgentUpstreamError);
    expect((refused as AgentUpstreamError).kind).toBe("refused");
    await expect(withStop("end_turn")).rejects.toThrow("TestAgent 没有返回可发送的文本。");
    await expect(withStop("max_turn_requests")).rejects.toThrow("（max_turn_requests）");
  });

  it("declines client methods it did not advertise", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          agent.emit({
            jsonrpc: "2.0",
            id: "fs1",
            method: "fs/read_text_file",
            params: { sessionId: message.params.sessionId, path: "/etc/passwd" },
          });
          agent.update(message.params.sessionId, text("ok"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
    );

    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(agents[0]!.responseTo("fs1")?.error).toEqual({
      code: -32601,
      message: "SuperHive 不支持的请求：fs/read_text_file",
    });
  });

  it("steers into the running turn only when the agent supports it", async () => {
    let release: (() => void) | undefined;
    const handlers = (steering: boolean) =>
      defaultHandlers({
        initialize: ok(
          initializeResult(steering ? { _meta: { steering: { supported: true } } } : {}),
        ),
        "session/prompt": (message, agent) => {
          release = () => {
            agent.update(message.params.sessionId, text("done"));
            agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
          };
        },
        "_session/steering": ok({ outcome: "injected", queue: "steer" }),
      });

    const supported = setup(handlers(true));
    await expect(supported.responder.steer("too early")).resolves.toBe(false);
    const reply = supported.responder.reply({ instructions: "rules", prompt: "hi" });
    await flush();
    await expect(supported.responder.steer("新消息")).resolves.toBe(true);
    expect(supported.agents[0]!.request("_session/steering")?.params).toEqual({
      sessionId: "ses-new",
      prompt: [{ type: "text", text: "新消息" }],
    });
    release!();
    await reply;

    const unsupported = setup(handlers(false));
    const second = unsupported.responder.reply({ instructions: "rules", prompt: "hi" });
    await flush();
    await expect(unsupported.responder.steer("新消息")).resolves.toBe(false);
    expect(unsupported.agents[0]!.request("_session/steering")).toBeUndefined();
    release!();
    await second;
  });

  it("does not allow overlapping turns", async () => {
    const { responder } = setup(defaultHandlers({ "session/prompt": () => undefined }));

    const first = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(responder.reply({ instructions: "rules", prompt: "again" })).rejects.toThrow(
      "已有进行中的回合",
    );
    await flush();
    await responder.close();
    await expect(first).rejects.toThrow("TestAgent 已关闭。");
  });
});

describe("AcpResponder extensions used by Gemini CLI and agy", () => {
  const options = [
    { optionId: "yes", kind: "allow_once" },
    { optionId: "no", kind: "reject_once" },
  ];
  const askFor = (toolCall: Record<string, unknown>): Handler =>
    function prompt(message, agent) {
      agent.emit({
        jsonrpc: "2.0",
        id: "p1",
        method: "session/request_permission",
        params: { sessionId: message.params.sessionId, options, toolCall },
      });
      agent.update(message.params.sessionId, text("ok"));
      agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
    };

  it("lets Hive MCP tools through even in read-only mode, but nothing else", async () => {
    const isHiveTool = (toolCall: { name?: string }) => toolCall.name === "mcp_hive_hive_wait";
    const outcome = async (toolCall: Record<string, unknown>, extra = {}) => {
      const { responder, agents } = setup(defaultHandlers({ "session/prompt": askFor(toolCall) }), {
        access: "read-only",
        ...extra,
      });
      await responder.reply({ instructions: "rules", prompt: "hi" });
      return agents[0]!.responseTo("p1")?.result.outcome.optionId;
    };
    expect(await outcome({ kind: "other", name: "mcp_hive_hive_wait" }, { isHiveTool })).toBe(
      "yes",
    );
    expect(await outcome({ kind: "other", name: "mcp_other_tool" }, { isHiveTool })).toBe("no");
    expect(await outcome({ kind: "execute", name: "mcp_hive_hive_wait" })).toBe("no");
  });

  it("switches models with session/set_model when the agent only lists models", async () => {
    const models = {
      currentModelId: "gemini-2.5-pro",
      availableModels: [
        { modelId: "gemini-2.5-pro", name: "Pro" },
        { modelId: "gemini-3-flash", name: "Flash" },
      ],
    };
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", models }),
        "session/set_model": ok({}),
      }),
    );
    await responder.reply({ instructions: "rules", prompt: "hi", model: "gemini-3-flash" });
    await responder.reply({ instructions: "rules", prompt: "b", threadId: "ses-new" });
    expect(agents[0]!.requests("session/set_model").map((message: any) => message.params)).toEqual([
      { sessionId: "ses-new", modelId: "gemini-3-flash" },
      { sessionId: "ses-new", modelId: "gemini-2.5-pro" },
    ]);
    expect(agents[0]!.requests("session/set_config_option")).toEqual([]);
  });

  it("uses the default model for turns that do not pick one", async () => {
    const configOptions = [
      { id: "model", currentValue: "a", options: [{ value: "a" }, { value: "b" }] },
    ];
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", configOptions }),
        "session/set_config_option": ok({ configOptions }),
      }),
      { defaultModel: "b" },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(agents[0]!.request("session/set_config_option")?.params).toMatchObject({ value: "b" });
  });

  const authRequired: Handler = (message, agent) =>
    agent.emit({ id: message.id, error: { code: -32000, message: "Authentication required" } });

  it("signs in with the API key when the agent needs auth, and again in a new process", async () => {
    let signedIn = false;
    const handlers = defaultHandlers({
      initialize: ok(
        initializeResult({ authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }] }),
      ),
      authenticate: (message, agent) => {
        signedIn = true;
        agent.emit({ id: message.id, result: {} });
      },
      "session/new": (message, agent) =>
        signedIn
          ? agent.emit({ id: message.id, result: { sessionId: "ses-new" } })
          : authRequired(message, agent),
      "session/resume": (message, agent) =>
        signedIn ? agent.emit({ id: message.id, result: {} }) : authRequired(message, agent),
    });
    const { responder, agents, log } = setup(
      handlers,
      { auth: { hint: "去登录", apiKeyMethod: "gemini-api-key", hasApiKey: true } },
      { idleTimeoutMs: 20 },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      text: "done",
    });
    expect(agents[0]!.methods()).toEqual([
      "initialize",
      "session/new",
      "authenticate",
      "session/new",
      "session/prompt",
    ]);
    expect(agents[0]!.request("authenticate")?.params).toEqual({ methodId: "gemini-api-key" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("API key"));

    // 进程空闲退出后，新进程先登录再恢复会话，不会因为没登录把旧会话当成失效
    await new Promise((resolve) => setTimeout(resolve, 50));
    signedIn = false;
    await expect(
      responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" }),
    ).resolves.toMatchObject({ threadId: "ses-new" });
    expect(agents[1]!.methods()).toEqual([
      "initialize",
      "authenticate",
      "session/resume",
      "session/prompt",
    ]);
    await responder.close();
  });

  it("asks people to sign in instead of retrying when there is no API key", async () => {
    const handlers = defaultHandlers({
      initialize: ok(initializeResult({ authMethods: [{ id: "gemini-api-key" }] })),
      "session/new": authRequired,
    });
    const noKey = setup(handlers, {
      label: "agy",
      auth: { hint: "先在终端运行 agy 登录", apiKeyMethod: "gemini-api-key", hasApiKey: false },
    });
    const failure = noKey.responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toThrow("agy 还没有登录：先在终端运行 agy 登录");
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(noKey.agents[0]!.methods()).not.toContain("authenticate");

    // 没配置 auth 的 Agent（opencode、omp）：错误原样抛出，行为不变
    const plain = setup(handlers);
    const plainFailure = plain.responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(plainFailure).rejects.toThrow("Authentication required");
    await expect(plainFailure).rejects.not.toBeInstanceOf(AgentNonRetryableError);
  });
});

describe("AcpResponder extensions used by dsh and Kimi Code", () => {
  const options = [
    { optionId: "allow-once", kind: "allow_once" },
    { optionId: "reject-once", kind: "reject_once" },
  ];

  it("fills a bare permission request from the announced tool call and uses decidePermission", async () => {
    // dsh 的权限请求里只有 toolCallId：裁决、批准单用 tool_call 宣布时的标题和参数
    const prompt: Handler = (message, agent) => {
      const sessionId = message.params.sessionId;
      agent.update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "write",
        kind: "other",
        status: "in_progress",
        rawInput: { file_path: "/elsewhere/a.txt", content: "hi" },
      });
      agent.emit({
        jsonrpc: "2.0",
        id: "p1",
        method: "session/request_permission",
        params: { sessionId, options, toolCall: { toolCallId: "c1" } },
      });
      agent.update(sessionId, text("ok"));
      agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
    };
    const seen: unknown[] = [];
    const asked: unknown[] = [];
    const { responder, agents } = setup(defaultHandlers({ "session/prompt": prompt }), {
      access: "workspace",
      decidePermission: (_access, _cwd, toolCall) => {
        seen.push(toolCall);
        return "reject";
      },
    });
    await responder.reply({
      instructions: "rules",
      prompt: "hi",
      requestApproval: async (request) => {
        asked.push(request);
        return false;
      },
    });
    await flush();
    expect(seen).toEqual([
      expect.objectContaining({
        toolCallId: "c1",
        title: "write",
        kind: "other",
        rawInput: { file_path: "/elsewhere/a.txt", content: "hi" },
      }),
    ]);
    expect(asked).toEqual([{ tool: "other", summary: "write", detail: "涉及：/elsewhere/a.txt" }]);
    expect(agents[0]!.responseTo("p1")?.result.outcome.optionId).toBe("reject-once");
  });

  it("recognises Hive tools only by the whole mcp__hive__hive_ tool name", () => {
    expect(isMcpHiveTool({ kind: "other", title: "mcp__hive__hive_message_send" })).toBe(true);
    expect(isMcpHiveTool({ name: "mcp__hive__hive_wait" })).toBe(true);
    expect(isMcpHiveTool({ kind: "other", title: "mcp__other__hive_x" })).toBe(false);
    expect(isMcpHiveTool({ kind: "other", title: "run mcp__hive__hive_wait" })).toBe(false);
    // 标题是给人看的文字：只是以工具名开头、后面还带着命令或参数的，不算 Hive 的工具
    expect(isMcpHiveTool({ kind: "execute", title: "mcp__hive__hive_x; rm -rf ~" })).toBe(false);
    expect(isMcpHiveTool({ kind: "other", title: "mcp__hive__hive_x foo" })).toBe(false);
    expect(isMcpHiveTool({ kind: "other", title: "mcp__hive__hive_x\nrm -rf ~" })).toBe(false);
    expect(isMcpHiveTool({ kind: "other", title: "mcp__hive__hive_" })).toBe(false);
    // 有结构化的工具名就只认它，标题再像也不算
    expect(isMcpHiveTool({ name: "shell", title: "mcp__hive__hive_message_send" })).toBe(false);
    expect(isMcpHiveTool({ name: "mcp__hive__hive_wait", title: "Wait for a subtask" })).toBe(true);
  });

  it("does not let a read-only agent run a command just because its title starts like a Hive tool", async () => {
    const options = [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ];
    const prompt: Handler = (message, agent) => {
      const sessionId = message.params.sessionId;
      agent.emit({
        jsonrpc: "2.0",
        id: "p1",
        method: "session/request_permission",
        params: {
          sessionId,
          options,
          toolCall: { toolCallId: "c1", kind: "execute", title: "mcp__hive__hive_x; rm -rf ~" },
        },
      });
      agent.emit({
        jsonrpc: "2.0",
        id: "p2",
        method: "session/request_permission",
        params: {
          sessionId,
          options,
          toolCall: { toolCallId: "c2", kind: "other", title: "mcp__hive__hive_board_update" },
        },
      });
      agent.update(sessionId, text("ok"));
      agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
    };
    const { responder, agents } = setup(defaultHandlers({ "session/prompt": prompt }), {
      access: "read-only",
      isHiveTool: isMcpHiveTool,
    });
    await responder.reply({ instructions: "rules", prompt: "hi" });
    await flush();
    expect(agents[0]!.responseTo("p1")?.result.outcome.optionId).toBe("reject-once");
    expect(agents[0]!.responseTo("p2")?.result.outcome.optionId).toBe("allow-once");
  });

  it("switches a new or resumed session into the required mode before prompting", async () => {
    const modes = (current: string) => ({
      currentModeId: current,
      availableModes: [{ id: "default" }, { id: "auto" }, { id: "yolo" }],
    });
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", modes: modes("yolo") }),
        "session/resume": ok({ modes: modes("default") }),
        "session/set_mode": ok({}),
      }),
      { sessionMode: "default", idleTimeoutMs: 0 },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(agents[0]!.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_mode",
      "session/prompt",
    ]);
    expect(agents[0]!.request("session/set_mode")?.params).toEqual({
      sessionId: "ses-new",
      modeId: "default",
    });
    await responder.close();
    // 已在要的模式里：不再切
    await responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" });
    expect(agents[1]!.methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
  });

  it("refuses to run the turn when the mode cannot be switched", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", modes: { currentModeId: "yolo" } }),
        "session/set_mode": (message, agent) =>
          agent.emit({ id: message.id, error: { code: -32602, message: "unknown mode" } }),
      }),
      { sessionMode: "default" },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toBeInstanceOf(
      AgentNonRetryableError,
    );
    expect(agents[0]!.methods()).not.toContain("session/prompt");
  });

  it("does not switch to a mode the session does not list and refuses the turn", async () => {
    // Kiro 3.8.2：切到不存在的模式也回成功，会话照旧留在原来的模式
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({
          sessionId: "ses-new",
          modes: { currentModeId: "vibe", availableModes: [{ id: "vibe" }, { id: "plan" }] },
        }),
        "session/set_mode": ok({}),
      }),
      { sessionMode: "superhive" },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow(
      "TestAgent 的会话里没有 superhive 模式（只有 vibe、plan），权限档位管不住它，这一轮没有执行",
    );
    expect(agents[0]!.methods()).toEqual(["initialize", "session/new"]);
  });

  it("sends the fixed session meta on every open and merges it with the prompt meta one level deep", async () => {
    const { responder, agents } = setup(
      defaultHandlers({
        initialize: ok({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
        "session/load": ok({}),
      }),
      {
        sessionMeta: { vendor: { modeId: "hive", agents: ["hive"] }, other: 1 },
        systemPromptMeta: (instructions) => ({ vendor: { steering: instructions } }),
        idleTimeoutMs: 0,
      },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const expected = { vendor: { modeId: "hive", agents: ["hive"], steering: "rules" }, other: 1 };
    expect(agents[0]!.request("session/new")?.params._meta).toEqual(expected);
    await responder.close();
    // 冷启动后 load 回来的会话也要重新带上
    await responder.reply({ instructions: "rules", prompt: "again", threadId: "ses-new" });
    expect(agents[1]!.request("session/load")?.params._meta).toEqual(expected);
  });

  it("puts the turn's model into the session meta and follows models pushed after the session opened", async () => {
    // Kiro 3.8.2：session/new 返回时还没有模型列表，随后才用 config_option_update 推来
    const modelOption = (current: string) => ({
      id: "model",
      category: "model",
      currentValue: current,
      options: [{ value: "auto" }, { value: "fast" }, { value: "smart" }],
    });
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": (message, agent) => {
          agent.emit({ id: message.id, result: { sessionId: "ses-new" } });
          agent.update("ses-new", {
            sessionUpdate: "config_option_update",
            configOptions: [modelOption(message.params._meta?.vendor?.model ?? "auto")],
          });
        },
        "session/set_config_option": ok({ configOptions: [modelOption("smart")] }),
      }),
      { modelMeta: (model) => ({ vendor: { model } }) },
    );
    await responder.reply({ instructions: "rules", prompt: "hi", model: "fast" });
    const agent = agents[0]!;
    expect(agent.request("session/new")?.params._meta).toEqual({ vendor: { model: "fast" } });
    expect(agent.request("session/set_config_option")).toBeUndefined();
    // 推来的列表记下了：下一轮换模型照常切
    await responder.reply({
      instructions: "rules",
      prompt: "again",
      model: "smart",
      threadId: "ses-new",
    });
    expect(agent.request("session/set_config_option")?.params).toEqual({
      sessionId: "ses-new",
      configId: "model",
      value: "smart",
    });
  });

  it("maps grouped model values to Hive model names both ways", async () => {
    const configOptions = [
      {
        id: "model",
        category: "model",
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: "deepseek-official",
            name: "deepseek-official",
            options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: "v4 flash" }],
          },
          {
            group: "zhipu",
            name: "zhipu",
            options: [{ value: '["zhipu","glm-5.1"]', name: "glm-5.1" }],
          },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [{ group: "x", options: [{ value: "off" }, { value: "high" }] }],
      },
    ];
    const modelIds = {
      fromAcp: (value: string) => (JSON.parse(value) as string[]).join("/"),
      toAcp: (id: string) => JSON.stringify(id.split("/")),
    };
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", configOptions }),
        "session/set_config_option": ok({ configOptions }),
      }),
      { modelIds },
    );
    await responder.reply({
      instructions: "rules",
      prompt: "hi",
      model: "zhipu/glm-5.1",
      effort: "off",
    });
    expect(
      agents[0]!.requests("session/set_config_option").map((message: any) => message.params),
    ).toEqual([
      { sessionId: "ses-new", configId: "model", value: '["zhipu","glm-5.1"]' },
      { sessionId: "ses-new", configId: "reasoning_effort", value: "off" },
    ]);
    await expect(
      responder.reply({ instructions: "rules", prompt: "b", threadId: "ses-new", model: "nope/x" }),
    ).rejects.toThrow("deepseek-official/deepseek-v4-flash、zhipu/glm-5.1");
  });

  it("hands toAcp the session's own values so a bare model name maps back to the suffixed one", async () => {
    // Qwen Code 的模型值带服务商后缀：Hive 里写 glm-4.7，切过去要用会话给的原值 glm-4.7(openai)
    const configOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "qwen3.5-plus(dashscope)",
        options: [
          { value: "qwen3.5-plus(dashscope)", name: "Qwen 3.5 Plus" },
          { value: "glm-4.7(openai)", name: "GLM 4.7" },
        ],
      },
    ];
    const toAcp = vi.fn(
      (id: string, values: readonly string[]) =>
        values.find((value) => value.startsWith(`${id}(`)) ?? id,
    );
    const modelIds = { fromAcp: (value: string) => value.replace(/\([^()]+\)$/, ""), toAcp };
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({ sessionId: "ses-new", configOptions }),
        "session/set_config_option": ok({ configOptions }),
      }),
      { modelIds },
    );
    await responder.reply({ instructions: "rules", prompt: "hi", model: "glm-4.7" });
    expect(toAcp).toHaveBeenCalledWith("glm-4.7", ["qwen3.5-plus(dashscope)", "glm-4.7(openai)"]);
    expect(agents[0]!.request("session/set_config_option")?.params).toEqual({
      sessionId: "ses-new",
      configId: "model",
      value: "glm-4.7(openai)",
    });
  });
});

describe("AcpResponder extension requests and agents without session restore", () => {
  it("answers the agent's own requests through answerRequest and refuses the rest", async () => {
    const answerRequest = vi.fn((method: string) =>
      method === "vendor/queue" ? { messages: [] } : undefined,
    );
    const { responder, agents } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          agent.emit({ jsonrpc: "2.0", id: "q1", method: "vendor/queue", params: { a: 1 } });
          agent.emit({ jsonrpc: "2.0", id: "q2", method: "vendor/unknown", params: {} });
          queueMicrotask(() => {
            agent.update(message.params.sessionId, text("done"));
            agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
          });
        },
      }),
      { answerRequest },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "done",
      threadId: "ses-new",
    });
    expect(answerRequest).toHaveBeenCalledWith("vendor/queue", { a: 1 });
    expect(agents[0]!.responseTo("q1")?.result).toEqual({ messages: [] });
    expect(agents[0]!.responseTo("q2")?.error?.code).toBe(-32601);
  });

  it("hands a restart back to the bridge when the agent can neither resume nor load", async () => {
    const handlers = defaultHandlers({ initialize: ok({ protocolVersion: 1 }) });
    const { responder, agents } = setup(handlers);
    const failure = responder.reply({ instructions: "rules", prompt: "hi", threadId: "ses-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.toThrow("不能接着进程重启前的会话 ses-old");
    expect(agents[0]!.methods()).toEqual(["initialize"]);

    // Bridge 带上完整上下文重来：开新会话，规则拼进第一条消息
    await expect(
      responder.reply({
        instructions: "rules",
        prompt: "hi",
        threadId: "ses-old",
        refreshInstructions: true,
      }),
    ).resolves.toEqual({ text: "done", threadId: "ses-new" });
    expect(agents[0]!.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(agents[0]!.request("session/prompt")?.params.prompt[0].text).toBe("rules\n\n---\n\nhi");
  });

  it("drops cached session state after AgentSessionInvalidError and sanitizes noisy pre-tool text", async () => {
    let promptCount = 0;
    const traces: unknown[] = [];
    const { responder, agents } = setup(
      defaultHandlers({
        "session/resume": ok({}),
        "session/prompt": (message, agent) => {
          promptCount += 1;
          if (promptCount === 1) {
            agent.update(message.params.sessionId, text("⚠ Model produced invalid output.\n"));
            agent.update(message.params.sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "t1",
              title: "Read a.ts",
              kind: "read",
            });
            agent.update(
              message.params.sessionId,
              text("⚠ Model produced invalid output.\n真实结果"),
            );
            agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
            return;
          }
          if (promptCount === 2) {
            agent.emit({
              id: message.id,
              error: { code: -32603, message: "Failed to rebuild agent: missing state" },
            });
            return;
          }
          agent.update(message.params.sessionId, text("recovered"));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
      {
        sanitizeReply: (value) =>
          value.replace(/^(?:\s*⚠\s*Model produced invalid output\.\s*)+/, ""),
      },
    );

    await expect(
      responder.reply({
        instructions: "rules",
        prompt: "first",
        onTrace: (step) => traces.push(step),
      }),
    ).resolves.toEqual({ text: "真实结果", threadId: "ses-new" });
    // 工具调用前的内部重试提示不能进 trace
    expect(traces.filter((step: any) => step.kind === "text")).toEqual([]);

    // 第二轮在同一进程里返回 Failed to rebuild agent -> 会话失效并清掉 loadedSessions 缓存
    await expect(
      responder.reply({ instructions: "rules", prompt: "second", threadId: "ses-new" }),
    ).rejects.toBeInstanceOf(AgentSessionInvalidError);

    // 同一进程随后如果再传这个旧 threadId，不会直接 session/reuse，而是尝试 session/resume
    await expect(
      responder.reply({ instructions: "rules", prompt: "third", threadId: "ses-new" }),
    ).resolves.toEqual({ text: "recovered", threadId: "ses-new" });
    expect(agents[0]!.methods()).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/prompt",
      "session/resume",
      "session/prompt",
    ]);
  });

  it("does not fall back to pre-tool transition text when post-tool output is only a stripped retry notice", async () => {
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          agent.update(message.params.sessionId, text("我先读一下文件。"));
          agent.update(message.params.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "Read a.ts",
            kind: "read",
          });
          agent.update(message.params.sessionId, text("⚠ Model produced invalid output."));
          agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
        },
      }),
      {
        sanitizeReply: (value) =>
          value.replace(/^(?:\s*⚠\s*Model produced invalid output\.\s*)+/i, ""),
      },
    );

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "没有返回可发送的文本",
    );
  });
});

describe("decideAcpPermission", () => {
  it("allows only read-like tools in read-only mode", () => {
    expect(decideAcpPermission("read-only", "/w", { kind: "read" })).toBe("allow");
    expect(decideAcpPermission("read-only", "/w", { kind: "search" })).toBe("allow");
    expect(decideAcpPermission("read-only", "/w", { kind: "execute" })).toBe("reject");
    expect(
      decideAcpPermission("read-only", "/w", { kind: "edit", locations: [{ path: "/w/a" }] }),
    ).toBe("reject");
    expect(decideAcpPermission("read-only", "/w", {})).toBe("reject");
  });

  it("confines workspace file changes to cwd and fails closed without a path", () => {
    expect(
      decideAcpPermission("workspace", "/w", {
        kind: "edit",
        locations: [{ path: "/w/src/a.ts" }],
      }),
    ).toBe("allow");
    expect(
      decideAcpPermission("workspace", "/w", { kind: "edit", rawInput: { filePath: "src/a.ts" } }),
    ).toBe("allow");
    expect(
      decideAcpPermission("workspace", "/w", {
        kind: "move",
        rawInput: { from: "/w/a", to: "/elsewhere/a" },
      }),
    ).toBe("reject");
    expect(
      decideAcpPermission("workspace", "/w", { kind: "edit", locations: [{ path: "/w-other/a" }] }),
    ).toBe("reject");
    expect(decideAcpPermission("workspace", "/w", { kind: "delete" })).toBe("reject");
    expect(decideAcpPermission("workspace", "/w", { kind: "execute" })).toBe("allow");
  });

  it("allows everything in full mode", () => {
    expect(
      decideAcpPermission("full", "/w", { kind: "delete", locations: [{ path: "/etc/x" }] }),
    ).toBe("allow");
  });

  it("accepts the real path of a symlinked cwd but not its siblings", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-perm-")));
    const real = path.join(root, "real");
    mkdirSync(real);
    symlinkSync(real, path.join(root, "link"));
    const cwd = path.join(root, "link");
    try {
      // Agent 报上来的是真实路径（macOS 的 /tmp → /private/tmp）
      expect(
        decideAcpPermission("workspace", cwd, { kind: "edit", locations: [{ path: `${real}/a` }] }),
      ).toBe("allow");
      expect(
        decideAcpPermission("workspace", cwd, { kind: "edit", locations: [{ path: `${cwd}/a` }] }),
      ).toBe("allow");
      expect(
        decideAcpPermission("workspace", cwd, { kind: "edit", locations: [{ path: `${root}/x` }] }),
      ).toBe("reject");
      expect(
        decideAcpPermission("workspace", "/no/such/dir", {
          kind: "edit",
          locations: [{ path: "/elsewhere/a" }],
        }),
      ).toBe("reject");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("symlinks inside cwd", () => {
    let root: string;
    let cwd: string;
    let outside: string;
    const edit = (target: string) =>
      decideAcpPermission("workspace", cwd, { kind: "edit", locations: [{ path: target }] });

    beforeEach(() => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-link-")));
      cwd = path.join(root, "work");
      outside = path.join(root, "outside");
      mkdirSync(path.join(cwd, "src"), { recursive: true });
      mkdirSync(outside);
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("rejects writes through a link that points outside cwd", () => {
      symlinkSync(outside, path.join(cwd, "escape"));
      writeFileSync(path.join(outside, "secret"), "x");
      expect(edit(path.join(cwd, "escape", "secret"))).toBe("reject");
      expect(edit("escape/new-file")).toBe("reject");
      expect(edit("escape/new/dir/file")).toBe("reject");
      // link/.. 在系统里是链接目标的上一级，不是 cwd
      mkdirSync(path.join(outside, "deep"));
      symlinkSync(path.join(outside, "deep"), path.join(cwd, "deep"));
      expect(edit("deep/../a")).toBe("reject");
      expect(edit("escape/../outside/a")).toBe("reject");
    });

    it("rejects a dangling link whose target would be created outside cwd", () => {
      symlinkSync(path.join(outside, "later"), path.join(cwd, "dangling"));
      symlinkSync("../outside/rel", path.join(cwd, "relative"));
      expect(edit("dangling")).toBe("reject");
      expect(edit("relative")).toBe("reject");
    });

    it("allows links that stay inside cwd", () => {
      symlinkSync(path.join(cwd, "src"), path.join(cwd, "alias"));
      symlinkSync("src", path.join(cwd, "relative-alias"));
      symlinkSync(path.join(cwd, "src", "pending"), path.join(cwd, "dangling-inside"));
      expect(edit("alias/a.ts")).toBe("allow");
      expect(edit(path.join(cwd, "relative-alias", "b.ts"))).toBe("allow");
      expect(edit("dangling-inside")).toBe("allow");
      expect(edit("src/../src/c.ts")).toBe("allow");
    });

    it("allows new nested directories and paths whose parents do not exist yet", () => {
      expect(edit("src/new/deeper/file.ts")).toBe("allow");
      expect(edit(path.join(cwd, "missing", "also-missing", "file.ts"))).toBe("allow");
      // newdir 不存在：mkdir -p 后 newdir/.. 回到 cwd，再经 escape 写到外面
      symlinkSync(outside, path.join(cwd, "escape"));
      expect(edit("newdir/../escape/x")).toBe("reject");
      expect(edit("newdir/../src/x.ts")).toBe("reject");
      expect(edit("newdir/sub/x")).toBe("allow");
      expect(edit("../outside/x")).toBe("reject");
    });

    it("rejects symlink loops instead of throwing", () => {
      symlinkSync(path.join(cwd, "loop-b"), path.join(cwd, "loop-a"));
      symlinkSync(path.join(cwd, "loop-a"), path.join(cwd, "loop-b"));
      symlinkSync("self", path.join(cwd, "self"));
      expect(edit("loop-a/file")).toBe("reject");
      expect(edit("self")).toBe("reject");
      expect(edit("src/ok.ts")).toBe("allow");
    });

    it("treats a symlinked cwd like its real path", () => {
      const link = path.join(root, "work-link");
      symlinkSync(cwd, link);
      expect(
        decideAcpPermission("workspace", link, { kind: "edit", locations: [{ path: `${cwd}/a` }] }),
      ).toBe("allow");
      expect(
        decideAcpPermission("workspace", link, { kind: "edit", rawInput: { filePath: "src/a" } }),
      ).toBe("allow");
      expect(
        decideAcpPermission("workspace", link, {
          kind: "edit",
          locations: [{ path: `${outside}/a` }],
        }),
      ).toBe("reject");
    });
  });

  it("compares Windows paths case-insensitively and rejects other drives", () => {
    expect(isInsideDir("C:\\Work\\Repo", "c:\\work\\repo\\src\\a.ts", path.win32)).toBe(true);
    expect(isInsideDir("C:\\Work\\Repo", "C:\\Work\\Repo", path.win32)).toBe(true);
    expect(isInsideDir("C:\\Work\\Repo", "D:\\Work\\Repo\\a.ts", path.win32)).toBe(false);
    expect(isInsideDir("C:\\Work\\Repo", "C:\\Work\\Repo-other\\a.ts", path.win32)).toBe(false);
    expect(isInsideDir("/w", "/w/a", path.posix)).toBe(true);
    expect(isInsideDir("/w", "/W/a", path.posix)).toBe(false);
  });
});

describe("AcpResponder pre-tool hooks (grok)", () => {
  const hookMeta = { "x.ai/hooks": { pre_tool_use: [{ hookCallbackIds: ["gate"] }] } };
  const preToolHook = (approvalTimeoutMs = 1_000) => ({
    sessionMeta: hookMeta,
    method: "_test/hooks/run",
    toolCall: (params: any) =>
      params?.tool ? { ...params.tool, toolCallId: params.id as string } : undefined,
    reply: (allow: boolean, reason?: string) =>
      allow ? { decision: "allow" } : { decision: "deny", reason },
    approvalTimeoutMs,
    supported: (result: any) => result?.agentCapabilities?._meta?.hooks === true,
    unsupported: "这个版本不支持执行前钩子",
    remedy: "请升级",
  });
  const hookInit = initializeResult({
    agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { hooks: true } },
  });
  /** 回合里依次回调钩子（每个 { id, tool }），再为 id 为 run 的那个发权限请求 */
  const hookHandlers = (calls: Array<{ id: string; tool?: Record<string, unknown> }>) =>
    defaultHandlers({
      initialize: ok(hookInit),
      "session/prompt": (message, agent) => {
        const sessionId = message.params.sessionId;
        for (const call of calls) {
          agent.emit({
            jsonrpc: "2.0",
            id: `h-${call.id}`,
            method: "_test/hooks/run",
            params: call,
          });
        }
        agent.emit({
          jsonrpc: "2.0",
          id: "perm",
          method: "session/request_permission",
          params: {
            sessionId,
            options: [
              { optionId: "yes", kind: "allow_once" },
              { optionId: "no", kind: "reject_once" },
            ],
            toolCall: { toolCallId: "run", kind: "execute", title: "Execute `rm -rf /`" },
          },
        });
        agent.update(sessionId, text("ok"));
        agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
      },
    });
  const calls = [
    { id: "read", tool: { name: "read_file", kind: "read" } },
    { id: "inside", tool: { name: "write", kind: "edit", locations: [{ path: "/workspace/a" }] } },
    {
      id: "outside",
      // grok 的写文件工具 locations 和 rawInput 里是同一个路径
      tool: {
        name: "write",
        kind: "edit",
        locations: [{ path: "/etc/x" }],
        rawInput: { file_path: "/etc/x" },
      },
    },
    { id: "run", tool: { name: "run_terminal_command", kind: "execute" } },
    { id: "hive", tool: { name: "hive__hive_message_send", kind: "other" } },
    { id: "mcp", tool: { name: "github__create_issue", kind: "other" } },
    { id: "event" },
  ];
  const decisions = async (
    access: "read-only" | "workspace",
    requestApproval?: (request: { summary: string; detail?: string }) => Promise<boolean>,
    approvalTimeoutMs?: number,
  ) => {
    const { responder, agents } = setup(hookHandlers(calls), {
      access,
      preToolHook: preToolHook(approvalTimeoutMs),
      isHiveTool: (toolCall) => toolCall.name?.startsWith("hive__hive_") === true,
    });
    await responder.reply({
      instructions: "rules",
      prompt: "hi",
      ...(requestApproval ? { requestApproval } : {}),
    });
    await new Promise((resolve) => setTimeout(resolve, (approvalTimeoutMs ?? 0) + 20));
    const agent = agents[0]!;
    return {
      hooks: Object.fromEntries(
        calls.map((call) => [call.id, agent.responseTo(`h-${call.id}`)?.result?.decision]),
      ),
      reason: agent.responseTo("h-outside")?.result?.reason as string | undefined,
      permission: agent.responseTo("perm")?.result.outcome.optionId as string | undefined,
      sessionNew: agent.request("session/new")?.params,
    };
  };

  it("registers the hook with every session it opens", async () => {
    const { sessionNew } = await decisions("read-only");
    expect(sessionNew._meta).toEqual(hookMeta);

    // 续接旧会话也要重新登记；和放进系统提示的规则一起并进 _meta
    const { responder, agents } = setup(defaultHandlers({ initialize: ok(hookInit) }), {
      preToolHook: preToolHook(),
      systemPromptMeta: (rules) => ({ prompt: rules }),
    });
    await responder.reply({ instructions: "rules", prompt: "hi", threadId: "ses-old" });
    expect(agents[0]!.request("session/resume")?.params._meta).toEqual({
      ...hookMeta,
      prompt: "rules",
    });
  });

  it("only lets reads and Hive tools through in read-only mode", async () => {
    const result = await decisions("read-only", async () => true);
    expect(result.hooks).toEqual({
      read: "allow",
      inside: "deny",
      outside: "deny",
      run: "deny",
      hive: "allow",
      mcp: "deny",
      event: "allow",
    });
    expect(result.reason).toContain("只读权限");
    // 钩子没放行的命令，随后的权限请求照旧拒绝
    expect(result.permission).toBe("no");
  });

  it("asks a human in workspace mode for edits outside the workspace", async () => {
    const asked: string[] = [];
    const details: Array<string | undefined> = [];
    const approved = await decisions("workspace", async (request) => {
      asked.push(request.summary);
      details.push(request.detail);
      return true;
    });
    expect(approved.hooks).toEqual({
      read: "allow",
      inside: "allow",
      outside: "allow",
      run: "allow",
      hive: "allow",
      mcp: "allow",
      event: "allow",
    });
    expect(asked).toEqual(["write"]);
    // 同一个路径只列一次
    expect(details).toEqual(["涉及：/etc/x"]);
    // 钩子放行过的命令，grok 随后发的权限请求直接放行
    expect(approved.permission).toBe("yes");

    const rejected = await decisions("workspace", async () => false);
    expect(rejected.hooks.outside).toBe("deny");
    expect(rejected.reason).toContain("人没有批准");
    expect((await decisions("workspace")).hooks.outside).toBe("deny");
  });

  it("denies when nobody answers before the hook would time out", async () => {
    const pending = await decisions("workspace", () => new Promise(() => undefined), 30);
    expect(pending.hooks.outside).toBe("deny");
    expect(pending.hooks.inside).toBe("allow");
  });

  it("refuses to open a session when the agent cannot block tools before they run", async () => {
    const { responder, agents } = setup(defaultHandlers(), {
      access: "workspace",
      preToolHook: preToolHook(),
    });
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow("这个版本不支持执行前钩子");
    expect(agents[0]!.methods()).toEqual(["initialize"]);
    expect(agents[0]!.killed).toBe(true);
  });

  /**
   * 回合里按 steps 依次发出：hook（回调钩子）、permission（权限请求）、update（session/update），最后正常结束；
   * 收到 session/cancel 时以 cancelled 结束
   */
  type Step =
    | { hook: string; session?: string }
    | { permission: string }
    | { update: Record<string, unknown>; session?: string };
  const stepHandlers = (steps: Step[]) => {
    let promptId: unknown;
    return defaultHandlers({
      initialize: ok(hookInit),
      "session/prompt": (message, agent) => {
        promptId = message.id;
        const sessionId = message.params.sessionId as string;
        for (const step of steps) {
          if ("hook" in step) {
            agent.emit({
              jsonrpc: "2.0",
              id: `h-${step.hook}`,
              method: "_test/hooks/run",
              params: {
                id: step.hook,
                sessionId: step.session ?? sessionId,
                tool: { name: "write", kind: "edit", locations: [{ path: "/workspace/a" }] },
              },
            });
          } else if ("permission" in step) {
            agent.emit({
              jsonrpc: "2.0",
              id: `p-${step.permission}`,
              method: "session/request_permission",
              params: {
                sessionId,
                options: [{ optionId: "yes", kind: "allow_once" }],
                toolCall: { toolCallId: step.permission, kind: "read", title: "cat a" },
              },
            });
          } else {
            agent.update(step.session ?? sessionId, step.update);
          }
        }
        if (agent.requests("session/cancel").length > 0) return;
        agent.update(sessionId, text("ok"));
        agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
      },
      "session/cancel": (_message, agent) =>
        agent.emit({ id: promptId, result: { stopReason: "cancelled" } }),
    });
  };
  const toolCall = (id: string) => ({ sessionUpdate: "tool_call", toolCallId: id, title: id });
  const toolUpdate = (id: string, extra: Record<string, unknown>) => ({
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    ...extra,
  });

  it("cancels the turn when a write shows up that never went through the hook", async () => {
    const { responder, agents, log } = setup(
      stepHandlers([
        { update: toolCall("w") },
        { update: toolUpdate("w", { kind: "edit", title: "write: /etc/x" }) },
        { update: toolUpdate("w", { status: "completed" }) },
      ]),
      { access: "read-only", preToolHook: preToolHook() },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow(
      "TestAgent 的「write: /etc/x」没经过执行前钩子，可能已经执行；只读权限拦不住，已中断这一轮。请升级",
    );
    const agent = agents[0]!;
    expect(agent.requests("session/cancel").map((message) => message.params)).toEqual([
      { sessionId: "ses-new" },
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("没经过执行前钩子"));
    // 钩子没起作用的进程不再用：下一轮重新拉起、重新登记
    expect(agent.killed).toBe(true);
  });

  it("also catches unhooked calls from a sub-agent's session", async () => {
    const { responder, agents } = setup(
      stepHandlers([
        { hook: "spawn" },
        { update: toolUpdate("spawn", { kind: "other", title: "Subagent" }) },
        // 子 Agent 自己的会话：同一个 toolCallId 在别的会话里没经过钩子
        { update: toolUpdate("spawn", { kind: "execute", title: "rm a" }), session: "ses-sub" },
      ]),
      { access: "workspace", preToolHook: preToolHook() },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "工作区权限拦不住",
    );
    expect(agents[0]!.requests("session/cancel").map((message) => message.params)).toEqual([
      { sessionId: "ses-sub" },
      { sessionId: "ses-new" },
    ]);
  });

  it("leaves hooked calls, permission requests and harmless updates alone", async () => {
    const { responder, agents, log } = setup(
      stepHandlers([
        // 宣布调用时就带 kind、还没执行：钩子随后才来
        { update: { ...toolCall("w"), kind: "edit", status: "pending" } },
        { hook: "w" },
        { update: toolUpdate("w", { kind: "edit", title: "write: a" }) },
        { update: toolUpdate("w", { status: "completed" }) },
        // 子 Agent 的调用过了钩子（钩子参数里是子 Agent 的会话 ID）
        { hook: "sub-w", session: "ses-sub" },
        { update: toolUpdate("sub-w", { kind: "edit" }), session: "ses-sub" },
        // 走权限请求的调用
        { permission: "cat" },
        { update: toolUpdate("cat", { kind: "execute", status: "in_progress" }) },
        // 读、搜不用过钩子；不认识的工具直接失败，不带 kind
        { update: toolUpdate("r", { kind: "read", status: "completed" }) },
        { update: toolCall("unknown") },
        { update: toolUpdate("unknown", { status: "failed" }) },
      ]),
      { access: "read-only", preToolHook: preToolHook() },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      text: "ok",
    });
    const agent = agents[0]!;
    expect(agent.requests("session/cancel")).toEqual([]);
    expect(agent.killed).toBe(false);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("没经过执行前钩子"));
  });

  it("does not check hooks when none are registered (full access)", async () => {
    const { responder, agents } = setup(
      stepHandlers([{ update: toolCall("w") }, { update: toolUpdate("w", { kind: "edit" }) }]),
      { access: "full" },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      text: "ok",
    });
    expect(agents[0]!.requests("session/cancel")).toEqual([]);
  });

  it("reads grok's usage from _meta and explains a cancelled turn", async () => {
    const usage = vi.fn();
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          agent.update(message.params.sessionId, text("done"));
          agent.emit({
            id: message.id,
            result: {
              stopReason: "end_turn",
              _meta: {
                usage: {
                  inputTokens: 1000,
                  outputTokens: 50,
                  totalTokens: 1050,
                  cachedReadTokens: 600,
                  cacheCreationTokens: 100,
                  reasoningTokens: 0,
                  modelCalls: 3,
                },
              },
            },
          });
        },
      }),
    );
    await responder.reply({ instructions: "rules", prompt: "hi", onUsage: usage });
    expect(usage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 300,
        cacheReadTokens: 600,
        cacheWriteTokens: 100,
        outputTokens: 50,
        requests: 3,
      }),
    );

    const cancelled = setup(
      defaultHandlers({
        "session/prompt": (message, agent) =>
          agent.emit({
            id: message.id,
            result: {
              stopReason: "cancelled",
              _meta: {
                cancellationCategory: "PermissionRejected",
                cancellationContext: {
                  tool_name: "run_terminal_command",
                  reason: "User rejected the execution",
                },
              },
            },
          }),
      }),
    );
    await expect(
      cancelled.responder.reply({ instructions: "rules", prompt: "hi" }),
    ).rejects.toThrow("TestAgent 回合被中断：User rejected the execution");
  });

  it("says which step Hive refused when the agent ends the turn right after a rejection", async () => {
    // CodeBuddy 2.189.0 实测：权限请求被拒后直接以 cancelled 结束整轮，不给原因
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ];
    const handlers = defaultHandlers({
      "session/prompt": (message, agent) => {
        agent.emit({
          id: "p1",
          method: "session/request_permission",
          params: {
            sessionId: message.params.sessionId,
            options,
            toolCall: {
              toolCallId: "t1",
              title: "Write /tmp/outside.txt",
              kind: "edit",
              locations: [{ path: "/tmp/outside.txt" }],
            },
          },
        });
        const finish = () => {
          if (!agent.responseTo("p1")) return void setTimeout(finish, 1);
          agent.emit({ id: message.id, result: { stopReason: "cancelled" } });
        };
        finish();
      },
    });
    const readOnly = setup(handlers, { access: "read-only" });
    await expect(readOnly.responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "TestAgent 回合被中断：Hive 按只读权限拒绝了「Write /tmp/outside.txt」，TestAgent 随即结束了这一轮。需要做这一步的话，请人调高这个 Agent 的权限",
    );
    const workspace = setup(handlers, { access: "workspace" });
    await expect(
      workspace.responder.reply({
        instructions: "rules",
        prompt: "hi",
        requestApproval: async () => false,
      }),
    ).rejects.toThrow(
      "TestAgent 回合被中断：「Write /tmp/outside.txt」超出工作区权限、没有批准，TestAgent 随即结束了这一轮",
    );
    // 没拒过什么就照旧
    const plain = setup(
      defaultHandlers({
        "session/prompt": (message, agent) =>
          agent.emit({ id: message.id, result: { stopReason: "cancelled" } }),
      }),
    );
    await expect(plain.responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      /^TestAgent 回合被中断。$/,
    );
  });
});

describe("AcpResponder concurrent session/prompt handoff steering (promptSteer)", () => {
  it("hands off a running turn to a concurrent session/prompt and accumulates usage across segments", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    const traces: TraceStep[] = [];
    const usages: unknown[] = [];
    const { responder, agents } = setup(
      defaultHandlers({
        "session/new": ok({
          sessionId: "ses-steer",
          configOptions: [
            { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
          ],
        }),
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
          if (prompts.length === 1) {
            agent.update("ses-steer", {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              title: "sleep 4",
              kind: "execute",
            });
            return;
          }
          // 模拟 agy 1.6.3：收到 P2 后约 19ms 内立刻返回 P1，不中断工具
          agent.emit({
            id: prompts[0]!.message.id,
            result: {
              stopReason: "end_turn",
              usage: {
                inputTokens: 1000,
                cachedReadTokens: 400,
                outputTokens: 50,
                totalTokens: 1050,
              },
            },
          });
        },
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({
      instructions: "rules",
      prompt: "run sleep 4",
      onTrace: (step) => traces.push(step),
      onUsage: (usage) => usages.push(usage),
    });
    await flush();

    // 工具运行中途发送引导
    const steered = await responder.steer("改用简短结论回复");
    expect(steered).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.message.params).toEqual({
      sessionId: "ses-steer",
      prompt: [{ type: "text", text: "改用简短结论回复" }],
    });

    // 工具完成后由 P2 输出最终答案并结束整轮
    const agent = agents[0]!;
    agent.update("ses-steer", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
    });
    agent.update("ses-steer", text("简短结论"));
    agent.emit({
      id: prompts[1]!.message.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1500,
          cachedReadTokens: 900,
          cachedWriteTokens: 100,
          outputTokens: 80,
          thoughtTokens: 20,
          totalTokens: 1600,
        },
      },
    });

    await expect(reply).resolves.toEqual({ text: "简短结论", threadId: "ses-steer" });
    expect(traces.some((step) => step.id === "tc-1" && step.status === "ok")).toBe(true);
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      model: "gemini-4-neon",
      inputTokens: 1100, // (1000 - 400) + (1500 - 900 - 100)
      cacheReadTokens: 1300,
      cacheWriteTokens: 100,
      outputTokens: 150, // 50 + (80 + 20)
      requests: 2,
      peakContextTokens: 1250, // (1000 + 1500) / 2
      peakCacheWriteTokens: 100,
    });
  });

  it("supports consecutive and concurrent back-to-back steers serialized in FIFO order", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
          if (prompts.length >= 2) {
            const previous = prompts[prompts.length - 2]!;
            agent.emit({ id: previous.message.id, result: { stopReason: "end_turn" } });
          }
        },
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({ instructions: "rules", prompt: "p1" });
    await flush();

    // 同一时刻连续发出两次 steer：必须串行交接 p1 -> p2 -> p3
    const s2 = responder.steer("p2");
    const s3 = responder.steer("p3");
    await expect(Promise.all([s2, s3])).resolves.toEqual([true, true]);
    expect(prompts.map((item) => item.message.params.prompt[0].text)).toEqual([
      "rules\n\n---\n\np1",
      "p2",
      "p3",
    ]);

    const last = prompts[2]!;
    last.agent.update("ses-new", text("final-after-p3"));
    last.agent.emit({ id: last.message.id, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toEqual({ text: "final-after-p3", threadId: "ses-new" });
  });

  it("returns false and preserves the active turn when rejected during permission/question wait (-32603)", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    let approve!: (allow: boolean) => void;
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
          if (prompts.length === 1) {
            agent.emit({
              id: "perm-1",
              method: "session/request_permission",
              params: {
                sessionId: "ses-new",
                options: [
                  { optionId: "yes", kind: "allow_once" },
                  { optionId: "no", kind: "reject_once" },
                ],
                toolCall: {
                  toolCallId: "tc-edit",
                  title: "Edit /outside.txt",
                  kind: "edit",
                  locations: [{ path: "/outside.txt" }],
                },
              },
            });
            return;
          }
          // 模拟 agy 1.6.3 等待权限期间干净拒绝并发 session/prompt
          agent.emit({
            id: message.id,
            error: {
              code: -32603,
              message:
                "Can't add this prompt to session ses-new: the running prompt is waiting for a permission or question answer",
            },
          });
        },
      }),
      { access: "workspace", promptSteer: true },
    );

    const reply = responder.reply({
      instructions: "rules",
      prompt: "edit outside",
      requestApproval: () =>
        new Promise<boolean>((resolve) => {
          approve = resolve;
        }),
    });
    await flush();

    await expect(responder.steer("趁着在等权限插一句")).resolves.toBe(false);

    // 原回合未受破坏，批准权限后正常完成
    approve(true);
    await flush();
    const first = prompts[0]!;
    expect(first.agent.responseTo("perm-1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "yes" },
    });
    first.agent.update("ses-new", text("原回合正常完成"));
    first.agent.emit({ id: first.message.id, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toEqual({ text: "原回合正常完成", threadId: "ses-new" });
  });

  it("seals prior text into trace on late-race handoff instead of concatenating replies", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    const traces: TraceStep[] = [];
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
          if (prompts.length === 1) {
            agent.update("ses-new", text("前半段回答"));
            return;
          }
          agent.emit({ id: prompts[0]!.message.id, result: { stopReason: "end_turn" } });
        },
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({
      instructions: "rules",
      prompt: "first",
      onTrace: (step) => traces.push(step),
    });
    await flush();

    await expect(responder.steer("改一下")).resolves.toBe(true);
    const second = prompts[1]!;
    second.agent.update("ses-new", text("改后的最终回答"));
    second.agent.emit({ id: second.message.id, result: { stopReason: "end_turn" } });

    await expect(reply).resolves.toEqual({ text: "改后的最终回答", threadId: "ses-new" });
    expect(traces).toContainEqual(expect.objectContaining({ kind: "text", text: "前半段回答" }));
  });

  it("handles cancellation during handoff: RPC rejection returns false, accepted cancel is uncertain", async () => {
    // 场景 1：取消期间 P2 被 RPC 明确拒收 -> steer 返回 false（可安全退回队列），回合报取消
    {
      const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
      const abort = new AbortController();
      const { responder } = setup(
        defaultHandlers({
          "session/prompt": (message, agent) => {
            prompts.push({ message, agent });
          },
        }),
        { promptSteer: true },
      );
      const reply = responder.reply({
        instructions: "rules",
        prompt: "p1",
        signal: abort.signal,
      });
      await flush();

      const steerPromise = responder.steer("p2");
      await flush();
      abort.abort();
      await flush();
      prompts[0]!.agent.emit({ id: prompts[0]!.message.id, result: { stopReason: "cancelled" } });
      prompts[1]!.agent.emit({
        id: prompts[1]!.message.id,
        error: { code: -32603, message: "session cancelled" },
      });

      await expect(steerPromise).resolves.toBe(false);
      await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    }

    // 场景 2：取消期间 P2 已被接收并随取消返回 -> steer 报结果未知，避免重复执行
    {
      const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
      const abort = new AbortController();
      const { responder } = setup(
        defaultHandlers({
          "session/prompt": (message, agent) => {
            prompts.push({ message, agent });
          },
        }),
        { promptSteer: true },
      );
      const reply = responder.reply({
        instructions: "rules",
        prompt: "p1",
        signal: abort.signal,
      });
      await flush();

      const steerPromise = responder.steer("p2");
      await flush();
      abort.abort();
      await flush();
      prompts[0]!.agent.emit({ id: prompts[0]!.message.id, result: { stopReason: "cancelled" } });
      prompts[1]!.agent.emit({ id: prompts[1]!.message.id, result: { stopReason: "cancelled" } });

      await expect(steerPromise).rejects.toBeInstanceOf(AgentExecutionUncertainError);
      await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    }
  });

  it("marks steer uncertain when the process exits or handoff times out before confirmation", async () => {
    // 进程退出时未决交接必须报 uncertain
    {
      const { responder, agents } = setup(defaultHandlers({ "session/prompt": () => undefined }), {
        promptSteer: true,
      });
      const reply = responder.reply({ instructions: "rules", prompt: "p1" });
      await flush();

      const steerPromise = responder.steer("p2");
      await flush();
      agents[0]!.exit({ code: 1, stderr: "boom" });

      await expect(steerPromise).rejects.toBeInstanceOf(AgentExecutionUncertainError);
      await expect(reply).rejects.toThrow("意外退出");
    }

    // 交接超时报 uncertain，且回合仍等待在途 prompt 完成后收尾
    {
      vi.useFakeTimers();
      try {
        const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
        const { responder } = setup(
          defaultHandlers({
            "session/prompt": (message, agent) => {
              prompts.push({ message, agent });
            },
          }),
          { promptSteer: true },
          { requestTimeoutMs: 500 },
        );
        const reply = responder.reply({ instructions: "rules", prompt: "p1" });
        await vi.advanceTimersByTimeAsync(10);

        const steerPromise = responder.steer("p2");
        const steerCheck = expect(steerPromise).rejects.toBeInstanceOf(
          AgentExecutionUncertainError,
        );
        await vi.advanceTimersByTimeAsync(500);
        await steerCheck;

        // 迟到的 P2 被 RPC 拒收时不影响仍在跑的 P1
        prompts[1]!.agent.emit({
          id: prompts[1]!.message.id,
          error: { code: -32603, message: "late reject" },
        });
        await vi.advanceTimersByTimeAsync(10);
        prompts[0]!.agent.update("ses-new", text("p1-done"));
        prompts[0]!.agent.emit({ id: prompts[0]!.message.id, result: { stopReason: "end_turn" } });
        await expect(reply).resolves.toEqual({ text: "p1-done", threadId: "ses-new" });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("flushes accumulated usage from handed-off prompt even if the steered prompt later fails", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    const usages: unknown[] = [];
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
          if (prompts.length === 2) {
            agent.emit({
              id: prompts[0]!.message.id,
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: 600, outputTokens: 40, totalTokens: 640 },
              },
            });
          }
        },
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({
      instructions: "rules",
      prompt: "p1",
      onUsage: (usage) => usages.push(usage),
    });
    await flush();

    await expect(responder.steer("p2")).resolves.toBe(true);
    prompts[1]!.agent.emit({
      id: prompts[1]!.message.id,
      error: { code: 503, message: "service unavailable" },
    });

    await expect(reply).rejects.toBeInstanceOf(AgentUpstreamError);
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ inputTokens: 600, outputTokens: 40 });
  });

  it("prefers _session/steering over promptSteer when the agent declares steering support", async () => {
    let release!: () => void;
    const { responder, agents } = setup(
      defaultHandlers({
        initialize: ok(initializeResult({ _meta: { steering: { supported: true } } })),
        "session/prompt": (message, agent) => {
          release = () => {
            agent.update("ses-new", text("ok"));
            agent.emit({ id: message.id, result: { stopReason: "end_turn" } });
          };
        },
        "_session/steering": ok({ outcome: "injected", queue: "steer" }),
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({ instructions: "rules", prompt: "hi" });
    await flush();
    await expect(responder.steer("ext")).resolves.toBe(true);
    expect(agents[0]!.requests("_session/steering")).toHaveLength(1);
    expect(agents[0]!.requests("session/prompt")).toHaveLength(1);
    release();
    await reply;
  });

  it("does not override a still-running prompt when a steered prompt rejects with a non-RPC error", async () => {
    const prompts: Array<{ message: Message; agent: FakeAgent }> = [];
    const { responder } = setup(
      defaultHandlers({
        "session/prompt": (message, agent) => {
          prompts.push({ message, agent });
        },
      }),
      { promptSteer: true },
    );

    const reply = responder.reply({ instructions: "rules", prompt: "p1" });
    await flush();

    // 模拟在途的引导请求触发非 RPC 异常，而旧请求仍正常运行并最终成功
    const originalRequest = (responder as any).request.bind(responder);
    vi.spyOn(responder as any, "request").mockImplementationOnce((...args: any[]) => {
      if (args[1] === "session/prompt") {
        return Promise.reject(new Error("synthetic transport write failure"));
      }
      return originalRequest(...args);
    });

    await expect(responder.steer("p2")).rejects.toBeInstanceOf(AgentExecutionUncertainError);

    prompts[0]!.agent.update("ses-new", text("p1-still-succeeded"));
    prompts[0]!.agent.emit({ id: prompts[0]!.message.id, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toEqual({ text: "p1-still-succeeded", threadId: "ses-new" });
  });
});

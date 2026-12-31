import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "./command-runner.js";
import { acpHiveMcpServer } from "./hive-mcp-config.js";
import {
  agyAccessArgs,
  agyEagerHiveMcpMeta,
  agySystemPromptMeta,
  classifyAgyReplyError,
  createAgyResponder,
  isAgyHiveTool,
  sanitizeAgyReply,
} from "./agy-client.js";
import { AgentSessionInvalidError, AgentUpstreamError } from "./responder.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "agy-agent",
  token: "test-token",
};

type Message = { id?: number; method?: string; params?: any };

/** 假的 agy：应答握手、开会话和回合，记下怎么被拉起的和客户端发来的请求。resume 为真时声明支持 session/resume */
class FakeAgy implements StdioTransport {
  readonly sent: Message[] = [];
  private lines: Array<(line: string) => void> = [];

  constructor(
    readonly command: string,
    readonly args: string[],
    readonly options: { cwd: string; env?: Record<string, string> },
    private readonly resume: boolean,
    private readonly replyText: string | string[] = "ok",
    private readonly toolCallBeforeReply = false,
  ) {}

  write(line: string) {
    const message = JSON.parse(line) as Message;
    this.sent.push(message);
    const reply = (result: unknown) => this.emit({ id: message.id, result });
    switch (message.method) {
      case "initialize":
        reply({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            ...(this.resume ? { sessionCapabilities: { resume: {} } } : {}),
          },
        });
        return;
      case "session/new":
        reply({ sessionId: "ses-agy" });
        return;
      case "session/resume":
      case "session/load":
      case "session/set_config_option":
        reply({});
        return;
      case "session/prompt": {
        const chunks = Array.isArray(this.replyText) ? this.replyText : [this.replyText];
        if (this.toolCallBeforeReply) {
          this.emit({
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "Read file",
                kind: "read",
              },
            },
          });
        }
        for (const chunk of chunks) {
          this.emit({
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: chunk },
              },
            },
          });
        }
        reply({ stopReason: "end_turn" });
        return;
      }
      default:
    }
  }
  onLine(listener: (line: string) => void) {
    this.lines.push(listener);
  }
  onExit() {}
  kill() {}
  emit(message: unknown) {
    for (const listener of [...this.lines]) listener(JSON.stringify(message));
  }
  request(method: string) {
    return this.sent.find((message) => message.method === method);
  }
}

/**
 * 假 agy 的 AcpResponder。agents 是拉起的进程（一次 reply 拉起一个，close 之后再 reply 会再拉起一个）；
 * resume 为真时它声明支持 session/resume，否则只能 session/load
 */
function setupAgy(
  resume: boolean,
  options: {
    access?: "read-only" | "full";
    model?: string;
    replyText?: string | string[];
    toolCallBeforeReply?: boolean;
  } = {},
) {
  const agents: FakeAgy[] = [];
  const createTransport = vi.fn(
    (
      command: string,
      args: string[],
      spawnOptions: { cwd: string; env?: Record<string, string> },
    ): StdioTransport => {
      const agent = new FakeAgy(
        command,
        args,
        spawnOptions,
        resume,
        options.replyText,
        options.toolCallBeforeReply,
      );
      agents.push(agent);
      return agent;
    },
  );
  const responder = createAgyResponder(
    {
      command: "agy",
      cwd: "/workspace",
      hive,
      log: vi.fn(),
      access: options.access ?? "read-only",
      ...(options.model ? { model: options.model } : {}),
    },
    { createTransport, requestTimeoutMs: 1_000 },
  );
  return { responder, agents };
}

describe("agy ACP profile", () => {
  it("only offers manual usage on supported CLI versions without API-key mode, never opens an ACP session", async () => {
    vi.stubEnv("GEMINI_CLI_HOME", import.meta.dirname);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("AGY_CLI_DISABLE_AUTO_UPDATE", undefined);
    try {
      const createTransport = vi.fn();
      const data = { groups: [{ buckets: [{ id: "3p-weekly", remaining_fraction: 0.5 }] }] };
      const usageRunner = vi
        .fn<CommandRunner>()
        .mockResolvedValueOnce({ stdout: "1.5.22", stderr: "" })
        .mockResolvedValueOnce({ stdout: JSON.stringify(data), stderr: "" })
        .mockResolvedValueOnce({ stdout: "1.5.21", stderr: "Available 1.5.25" })
        .mockResolvedValueOnce({ stdout: "1.5.23", stderr: "" })
        .mockResolvedValueOnce({ stdout: "unexpected", stderr: "" });
      const make = (startupVersion: string) =>
        createAgyResponder(
          { command: "agy", cwd: "/workspace", hive, startupVersion },
          { createTransport, usageRunner },
        );
      for (const version of ["unknown", "Node 23.1.2", "1.5.21", "1.5.22-rc1"])
        expect(make(version).refreshQuota).toBeUndefined();
      const ready = make("Antigravity CLI v1.5.22");
      expect(usageRunner).not.toHaveBeenCalled();
      expect(await ready.refreshQuota?.()).toEqual([
        {
          kind: "secondary",
          pool: "claude-gpt",
          minutes: 10080,
          remaining: 50,
          at: expect.any(String),
        },
      ]);
      expect(usageRunner.mock.calls.map(([, args]) => args)).toEqual([
        ["--version"],
        ["usage", "--json"],
      ]);
      const [, , opts] = usageRunner.mock.calls[1]!;
      expect(opts.env).toMatchObject({
        NO_BROWSER: "1",
        CI: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      });
      expect(opts.cwd).not.toBe("/workspace");
      expect(opts.input).toBeUndefined();
      expect(opts.signal).toBeDefined();
      expect(await ready.refreshQuota?.()).toBeUndefined();
      expect(usageRunner).toHaveBeenCalledTimes(3);
      expect(await ready.refreshQuota?.()).toBeUndefined();
      expect(usageRunner).toHaveBeenCalledTimes(5);
      vi.stubEnv("GEMINI_API_KEY", "mock");
      expect(make("1.5.30").refreshQuota).toBeUndefined();
      expect(createTransport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("rejects an executor warning even when agy reports end_turn", async () => {
    const warning =
      "⚠ agent executor error: generating and executing: serializing trajectory: maxMessageTokens must be positive, got 0";
    const { responder } = setupAgy(true, { replyText: `\n${warning}\n` });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      // 原样返回会把上游报错里的参数值带到 Bridge 的日志和续接提示。
      reason: "agy 对话超出上下文长度",
      kind: "context_overflow",
      threadId: "ses-agy",
    });
  });

  it.each([
    ["no messages fit within the context token budget", "context_overflow"],
    ["unexpected executor failure", "provider_error"],
  ])("uses the upstream failure policy for %s", async (detail, kind) => {
    const replyText = `⚠ agent executor error: ${detail}`;
    const { responder } = setupAgy(true, { replyText });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      kind,
    });
  });

  it("keeps an explanation quoting an executor warning as a normal reply", async () => {
    for (const replyText of [
      "The log said: ⚠ agent executor error: example",
      "The log said: Failed to rebuild agent: example",
      "The log said: ⚠ UNAUTHENTICATED (code 401): example",
      "Error example: API key not valid. Please pass a valid API key.",
      "See: Agent execution error: failed to create Gemini client: example",
      "agy 在重试时会输出 ⚠ Model produced invalid output. 提示",
    ]) {
      const { responder } = setupAgy(true, { replyText });
      await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject(
        { text: replyText },
      );
    }
  });

  it.each([
    "Failed to rebuild agent: session history corrupted",
    "⚠ Failed to rebuild agent: missing state",
    "⚠ agent executor error: Failed to rebuild agent: missing state",
    "⚠ Model produced invalid output.\nFailed to rebuild agent: missing state",
  ])("turns %s into AgentSessionInvalidError and tracks tool execution", async (replyText) => {
    const clean = setupAgy(true, { replyText });
    await expect(
      clean.responder.reply({ instructions: "rules", prompt: "hi" }),
    ).rejects.toMatchObject({
      name: "AgentSessionInvalidError",
      reason: "agy 无法恢复会话",
      executed: false,
    });

    const afterTool = setupAgy(true, { replyText, toolCallBeforeReply: true });
    await expect(
      afterTool.responder.reply({ instructions: "rules", prompt: "hi" }),
    ).rejects.toMatchObject({
      name: "AgentSessionInvalidError",
      reason: "agy 无法恢复会话",
      executed: true,
    });
  });

  it.each([
    [
      "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      "auth",
      "agy 认证失败（HTTP 401）",
    ],
    ["API key not valid. Please pass a valid API key.", "auth", "agy 认证失败"],
    ["⚠ API key not valid. Please pass a valid API key.", "auth", "agy 认证失败"],
    [
      "Agent execution error: failed to create Gemini client: API key not valid.",
      "auth",
      "agy 认证失败",
    ],
    [
      "Agent execution error: failed to create Gemini client: oauth2: token expired",
      "auth",
      "agy 认证失败",
    ],
    [
      "Agent execution error: failed to create Gemini client: oauth2: token revoked",
      "auth",
      "agy 认证失败",
    ],
    [
      'Agent execution error: failed to create Gemini client: oauth2: cannot fetch token: 400 Bad Request\nResponse: {"error": "invalid_grant", "error_description": "Token has been expired or revoked."}',
      "auth",
      "agy 认证失败",
    ],
    [
      "Agent execution error: failed to create Gemini client: invalid oauth2 token",
      "auth",
      "agy 认证失败",
    ],
    [
      "⚠ agent executor error: request failed (code 401): bad key",
      "auth",
      "agy 认证失败（HTTP 401）",
    ],
    [
      "⚠ agent executor error: INVALID_ARGUMENT (code 400): schema rejected",
      "invalid_request",
      "agy 请求被拒绝（HTTP 400）",
    ],
    [
      "⚠ agent executor error: UNAVAILABLE (code 503): try later",
      "overloaded",
      "agy 模型服务繁忙（HTTP 503）",
    ],
    ["⚠ UNAUTHENTICATED (code 401): Session not found", "auth", "agy 认证失败（HTTP 401）"],
    ["⚠ agent executor error: HTTP 401: Session not found", "auth", "agy 认证失败（HTTP 401）"],
    [
      'Agent execution error: failed to create Gemini client: Post "https://api.example": dial tcp 1.2.3.4:443: i/o timeout',
      "network",
      "agy 无法连接模型服务",
    ],
    [
      "Agent execution error: failed to create Gemini client: unexpected bootstrap error",
      "provider_error",
      "agy 模型服务出错",
    ],
  ])("rejects non-executor-prefixed agy failure text: %s", async (replyText, kind, reason) => {
    const { responder } = setupAgy(true, { replyText });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      kind,
      reason,
      threadId: "ses-agy",
      executed: false,
    });
  });

  it("strips leading empty-reply retry notices and fails when nothing remains", async () => {
    const single = setupAgy(true, {
      replyText: ["⚠ Model produced invalid output.\n", "最终回答"],
    });
    await expect(single.responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "最终回答",
      threadId: "ses-agy",
    });

    const repeated = setupAgy(true, {
      replyText:
        "⚠ Model produced invalid output. Retrying...\n⚠ Model produced invalid output.\n真正内容",
    });
    await expect(
      repeated.responder.reply({ instructions: "rules", prompt: "hi" }),
    ).resolves.toEqual({
      text: "真正内容",
      threadId: "ses-agy",
    });

    const onlyNotice = setupAgy(true, { replyText: "⚠ Model produced invalid output." });
    await expect(
      onlyNotice.responder.reply({ instructions: "rules", prompt: "hi" }),
    ).rejects.toThrow("agy 请求失败，原因未知");

    expect(sanitizeAgyReply("⚠ Model produced invalid output.\nHello")).toBe("Hello");
    expect(sanitizeAgyReply("Quoted: ⚠ Model produced invalid output.")).toBe(
      "Quoted: ⚠ Model produced invalid output.",
    );
  });

  it("applies fixed auth hint and executed flag in classifyAgyReplyError", () => {
    const authErr = classifyAgyReplyError("⚠ UNAUTHENTICATED (code 401): secret-token", "ses-1", {
      authHint: "请检查当前 API 配置",
      executed: true,
    });
    expect(authErr).toBeInstanceOf(AgentUpstreamError);
    expect(authErr).toMatchObject({
      kind: "auth",
      reason: "请检查当前 API 配置",
      threadId: "ses-1",
      executed: true,
    });

    const sessionErr = classifyAgyReplyError("Failed to rebuild agent: broken", "ses-1", {
      authHint: "请检查当前 API 配置",
      executed: true,
    });
    expect(sessionErr).toBeInstanceOf(AgentSessionInvalidError);
    expect(sessionErr).toMatchObject({ executed: true });

    // 明确认证前缀或 401/403 状态码不得被正文里的 Session not found 抢先判为会话失效
    for (const authConflict of [
      "⚠ UNAUTHENTICATED (code 401): Session not found",
      "⚠ agent executor error: HTTP 401: Session not found",
      "⚠ agent executor error: request failed (code 403): Session not found",
    ]) {
      const fixed = classifyAgyReplyError(authConflict, "ses-1", {
        authHint: "请检查当前 API 配置",
      });
      expect(fixed, authConflict).toBeInstanceOf(AgentUpstreamError);
      expect(fixed, authConflict).toMatchObject({
        kind: "auth",
        reason: "请检查当前 API 配置",
      });
      const plain = classifyAgyReplyError(authConflict, "ses-1");
      expect(plain, authConflict).toBeInstanceOf(AgentUpstreamError);
      expect(plain, authConflict).toMatchObject({ kind: "auth" });
    }
  });

  it("only skips permission prompts in full access", () => {
    expect(agyAccessArgs("read-only")).toEqual([]);
    expect(agyAccessArgs("workspace")).toEqual([]);
    expect(agyAccessArgs("full")).toEqual(["--dangerously-skip-permissions"]);
  });

  it("recognises Hive MCP tools by agy's mcp_<server>_<tool> name", () => {
    expect(isAgyHiveTool({ kind: "other", name: "mcp_hive_hive_board_update" })).toBe(true);
    expect(isAgyHiveTool({ kind: "other", name: "mcp_hivex_tool" })).toBe(false);
    expect(isAgyHiveTool({ kind: "other", title: "Run mcp_hive_hive_board_update" })).toBe(false);
  });

  it("appends the Hive rules to agy's own system prompt", () => {
    expect(agySystemPromptMeta("rules")).toEqual({
      antigravity: { systemPrompt: { append: "rules" } },
    });
  });

  it("only makes the injected Hive MCP eager", () => {
    expect(agyEagerHiveMcpMeta()).toEqual({ antigravity: { eagerMcpServers: ["hive"] } });
    expect(agyEagerHiveMcpMeta().antigravity).not.toHaveProperty("forceAllToolsEager");
    // 名单里的名字就是随会话注入的那个服务
    const meta = agyEagerHiveMcpMeta() as { antigravity: { eagerMcpServers: string[] } };
    expect(meta.antigravity.eagerMcpServers).toEqual([acpHiveMcpServer(hive).name]);
  });

  it.each([
    ["read-only", ["acp"]],
    ["full", ["acp", "--dangerously-skip-permissions"]],
  ] as const)(
    "starts `agy acp` in %s access with the workspace and auto-update off",
    async (access, args) => {
      vi.stubEnv("AGY_CLI_DISABLE_AUTO_UPDATE", undefined);
      try {
        const { responder, agents } = setupAgy(false, { access, model: "gemini-3.1-pro" });
        await responder.reply({ instructions: "rules", prompt: "hi" });

        expect(agents).toHaveLength(1);
        expect(agents[0]!.command).toBe("agy");
        expect(agents[0]!.args).toEqual(args);
        expect(agents[0]!.options.cwd).toBe("/workspace");
        expect(agents[0]!.options.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // agy 1.5.26 起 Hive 的工具要经 call_mcp_tool 转调，模型把参数写成文本时 MCP 拒收，所以要每次打开会话都声明
  it("hands the Hive tools to the model directly when the session opens", async () => {
    const { responder, agents } = setupAgy(true);
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      threadId: "ses-agy",
    });

    const opened = agents[0]!.request("session/new")!;
    expect(opened.params._meta).toEqual({
      antigravity: { eagerMcpServers: ["hive"], systemPrompt: { append: "rules" } },
    });
    // 只开了注入的那一个服务
    expect(opened.params.mcpServers.map((server: { name: string }) => server.name)).toEqual([
      "hive",
    ]);
    expect(opened.params.mcpServers[0].headers).toContainEqual({
      name: "X-Hive-Schema",
      value: "gemini",
    });
  });

  it.each(["session/resume", "session/load"] as const)(
    "keeps the Hive tools direct when a session is reopened in a new process (%s)",
    async (method) => {
      const { responder, agents } = setupAgy(method === "session/resume");
      await responder.reply({ instructions: "rules", prompt: "first" });
      await responder.close();

      await responder.reply({
        instructions: "rules",
        prompt: "second",
        threadId: "ses-agy",
        refreshInstructions: true,
      });

      const reopened = agents[1]!.request(method)!;
      expect(reopened).toBeTruthy();
      expect(reopened.params._meta).toEqual({
        antigravity: { eagerMcpServers: ["hive"], systemPrompt: { append: "rules" } },
      });
      expect(reopened.params.mcpServers).toHaveLength(1);
      // 续接的回合只发新消息：规则在会话的系统提示里
      expect(agents[1]!.request("session/prompt")?.params.prompt[0].text).toBe("second");
    },
  );

  it("enables concurrent session/prompt mid-turn steer for agy", async () => {
    const prompts: Message[] = [];
    const lines: Array<(line: string) => void> = [];
    const emit = (message: unknown) => {
      for (const listener of [...lines]) listener(JSON.stringify(message));
    };
    let promptStarted!: () => void;
    const firstPrompt = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });
    const transport: StdioTransport = {
      write(line: string) {
        const message = JSON.parse(line) as Message;
        if (message.method === "initialize") {
          emit({
            id: message.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          });
        } else if (message.method === "session/new") {
          emit({ id: message.id, result: { sessionId: "ses-agy-steer" } });
        } else if (message.method === "session/prompt") {
          prompts.push(message);
          if (prompts.length === 1) {
            promptStarted();
          } else if (prompts.length === 2) {
            // agy 1.6.3 行为：收到并发 prompt 后立即返回前一个 prompt
            emit({ id: prompts[0]!.id, result: { stopReason: "end_turn" } });
          }
        }
      },
      onLine(listener) {
        lines.push(listener);
      },
      onExit() {},
      kill() {},
    };
    const responder = createAgyResponder(
      { command: "agy", cwd: "/workspace", hive, log: vi.fn() },
      { createTransport: () => transport, requestTimeoutMs: 1_000 },
    );

    const reply = responder.reply({ instructions: "rules", prompt: "first" });
    await firstPrompt;

    await expect(responder.steer("redirect")).resolves.toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.params).toEqual({
      sessionId: "ses-agy-steer",
      prompt: [{ type: "text", text: "redirect" }],
    });

    emit({
      method: "session/update",
      params: {
        sessionId: "ses-agy-steer",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "steered" },
        },
      },
    });
    emit({ id: prompts[1]!.id, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toEqual({ text: "steered", threadId: "ses-agy-steer" });
  });
});

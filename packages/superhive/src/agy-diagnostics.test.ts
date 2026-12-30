import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgyResponder } from "./agy-client.js";
import {
  AgentCancelledError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
} from "./responder.js";
import { fakeTransport, promptWith, reply, testHive, type FakeHandler } from "./test-acp-agent.js";
import { spawnStdioTransport } from "./stdio-transport.js";

const marker = "PRIVATE_FIXTURE";
const input = { instructions: marker + "_rules", prompt: marker + "_prompt" };
const sessionId = marker + "_session";
const hive = {
  ...testHive,
  token: marker + "_token",
  username: marker + "_name",
  roomId: marker + "_room",
};
const init = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
  authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }, { id: marker }],
};
function configOptions(model = "gemini-4-neon", effort = "High") {
  return [
    { id: "model", currentValue: model, options: [{ value: "gemini-3.1-pro" }, { value: model }] },
    {
      id: "thinking",
      category: "thought_level",
      currentValue: effort,
      options: [{ value: "low" }, { value: effort }],
    },
  ];
}

const reject =
  (error: unknown): FakeHandler =>
  ({ id }, agent) =>
    agent.emit({ id, error });
const required = reject({ code: -32000, message: "Authentication required " + marker });
const denied = {
  code: -32603,
  message: "invalid_request_error " + marker,
  data: { http_status: 400, param: marker },
};

function setup(handlers: Record<string, FakeHandler> = {}, log = vi.fn<(line: string) => void>()) {
  const { agents, createTransport } = fakeTransport({
    initialize: reply(init),
    "session/new": reply({ sessionId, configOptions: configOptions() }),
    "session/prompt": promptWith([], marker + "_normal_reply"),
    ...handlers,
  });
  const transport = vi.fn(createTransport);
  const responder = createAgyResponder(
    { command: marker + "_command", cwd: marker + "_cwd", hive, log },
    { createTransport: transport, requestTimeoutMs: 1000, idleTimeoutMs: 0 },
  );
  const lines = () => log.mock.calls.map(([line]) => line);
  const methods = () => agents.map((agent) => agent.sent.map((m) => m.method).filter(Boolean));
  return { responder, agents, transport, log, lines, methods };
}

describe("agy 脱敏诊断", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_CLI_HOME", import.meta.dirname);
    vi.stubEnv("GEMINI_API_KEY", marker + "_api_key");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("只记明确认证和会话上报的档位，不从可选登录方式、环境或其它会话猜", async () => {
    const { responder, agents, methods, lines, transport } = setup();
    await expect(responder.reply(input)).resolves.toEqual({
      text: marker + "_normal_reply",
      threadId: sessionId,
    });
    expect(methods()).toEqual([["initialize", "session/new", "session/prompt"]]);
    expect(transport).toHaveBeenCalledWith(
      marker + "_command",
      ["acp"],
      expect.objectContaining({ forwardStderr: false }),
    );
    expect(agents[0]!.request("session/new")?.params._meta.antigravity.eagerMcpServers).toEqual([
      "hive",
    ]);
    expect(lines().at(-1)).toBe(
      "[hive] agy stage=session/prompt auth=unknown acpModel=gemini-4-neon acpEffort=high modelTools=unknown modelToolBytes=unknown error=none http=unknown",
    );
    expect(lines().join(" ")).not.toContain(marker);
  });

  it.each(["session/resume", "session/load"])(
    "按原顺序认证、复用和 %s，新进程不会继承旧档位",
    async (method) => {
      let first = true;
      const { responder, methods, lines } = setup({
        initialize: reply(
          method === "session/load" ? { ...init, agentCapabilities: { loadSession: true } } : init,
        ),
        "session/new": (message, agent) => {
          if (first) {
            first = false;
            required(message, agent);
          } else reply({ sessionId, configOptions: configOptions() })(message, agent);
        },
        authenticate: reply({}),
        [method]: reply({}),
      });
      await responder.reply(input);
      await responder.reply({ ...input, threadId: sessionId });
      expect(lines()).toContainEqual(
        expect.stringContaining("stage=session/reuse auth=api-key acpModel=gemini-4-neon"),
      );
      await responder.close();
      await responder.reply({ ...input, threadId: sessionId });
      expect(methods()).toEqual([
        [
          "initialize",
          "session/new",
          "authenticate",
          "session/new",
          "session/prompt",
          "session/prompt",
        ],
        ["initialize", "authenticate", method, "session/prompt"],
      ]);
      expect(lines().at(-2)).toContain(
        "stage=" + method + " auth=api-key acpModel=unknown acpEffort=unknown",
      );
      expect(lines().join(" ")).not.toContain(marker);
    },
  );

  it.each([
    [{}, "unknown", "unknown"],
    [{ configOptions: configOptions() }, "gemini-4-neon", "high"],
    [{ configOptions: configOptions("gemini-3.1-pro", "low") }, "gemini-3.1-pro", "low"],
    [{ configOptions: configOptions("gemini-4-neon", "xhigh") }, "gemini-4-neon", "xhigh"],
    [{ configOptions: configOptions("gemini-4-neon", "none") }, "gemini-4-neon", "none"],
  ] as const)("切模型后以回包为准，没有确认不猜 %j", async (response, model, effort) => {
    const { responder, lines, methods } = setup({ "session/set_config_option": reply(response) });
    await responder.reply({ ...input, model: "gemini-3.1-pro" });
    expect(methods()).toEqual([
      ["initialize", "session/new", "session/set_config_option", "session/prompt"],
    ]);
    expect(lines().at(-1)).toContain(`acpModel=${model} acpEffort=${effort}`);
  });

  it("切档位收到空回包，复用时不把请求值当成已生效的档位", async () => {
    const { responder, lines } = setup({ "session/set_config_option": reply({}) });
    await responder.reply({ ...input, effort: "low" });
    await responder.reply({ ...input, threadId: sessionId, effort: "low" });
    expect(lines().at(-1)).toContain("acpModel=gemini-4-neon acpEffort=unknown");
  });

  it.each(
    [401, 418, 429, 503].flatMap((code) => [
      { code, where: "请求名" },
      { code, where: "候选名" },
    ]),
  )("本地选模失败不采用$where 中的 HTTP $code", async ({ code, where }) => {
    const alias = `${marker} (HTTP ${code})`;
    const requested = where === "请求名";
    const { responder, methods, lines } = setup({
      "session/new": reply({
        sessionId,
        configOptions: configOptions(requested ? "gemini-4-neon" : alias),
      }),
    });
    await expect(
      responder.reply({ ...input, model: requested ? alias : "missing" }),
    ).rejects.toMatchObject({
      kind: "model_unavailable",
      reason: "agy 所选模型不可用",
    });
    expect(lines().at(-1)).toContain("error=model_unavailable http=unknown");
    expect(lines().join(" ")).not.toContain(marker);
    expect(methods()).toEqual([["initialize", "session/new"]]);
  });

  it("模拟 RPC 400，丢弃错误正文、工具参数和伪造的模型别名，保留失败分类与执行标记", async () => {
    const { responder, lines, methods } = setup({
      "session/prompt": (message, agent) => {
        agent.update(sessionId, {
          sessionUpdate: "config_option_update",
          configOptions: configOptions("gemini-4-neon-" + marker, "High\n" + marker),
        });
        agent.update(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: marker },
        });
        agent.update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: marker,
          title: marker,
          rawInput: { body: marker },
        });
        reject(denied)(message, agent);
      },
    });
    const failure = responder.reply(input);
    await expect(failure).rejects.toMatchObject({
      name: "AgentUpstreamError",
      kind: "invalid_request",
      reason: "agy 请求被拒绝（HTTP 400）",
      executed: true,
      threadId: sessionId,
    });
    await expect(failure).rejects.not.toThrow(marker);
    expect(lines().at(-1)).toBe(
      "[hive] agy stage=session/prompt auth=unknown acpModel=unknown acpEffort=unknown modelTools=unknown modelToolBytes=unknown error=invalid_request http=400",
    );
    expect(lines().join(" ")).not.toContain(marker);
    expect(methods()).toEqual([["initialize", "session/new", "session/prompt"]]);
  });

  it.each([
    ["HTTP 400 invalid_request_error", "invalid_request", "400"],
    ["HTTP 400 rate limit", "rate_limited", "400"],
    ["HTTP 429 quota exceeded", "quota", "429"],
    ["invalid_request_error, request id 400", "invalid_request", "unknown"],
  ])("end_turn 前的 executor 错误按原分类处理 %s", async (detail, kind, status) => {
    const warning = `⚠ agent executor error: ${detail}\nAuthorization: Bearer ${marker}`;
    const { responder, lines } = setup({ "session/prompt": promptWith([], warning) });
    const failure = responder.reply(input);
    await expect(failure).rejects.toMatchObject({
      name: "AgentUpstreamError",
      kind,
      threadId: sessionId,
    });
    await expect(failure).rejects.not.toThrow(marker);
    expect(lines().at(-1)).toContain("stage=executor");
    expect(lines().at(-1)).toContain(`error=${kind} http=${status}`);
    expect(lines().join(" ")).not.toContain(marker);
  });

  it.each([
    [
      `⚠ UNAUTHENTICATED (code 401): invalid credentials ${marker}`,
      "AgentUpstreamError",
      "auth",
      "401",
      "agy 认证失败（HTTP 401）",
    ],
    [
      `API key not valid. Please pass a valid API key. ${marker}`,
      "AgentUpstreamError",
      "auth",
      "unknown",
      "agy 认证失败",
    ],
    [
      `Agent execution error: failed to create Gemini client: oauth2: token expired ${marker}`,
      "AgentUpstreamError",
      "auth",
      "unknown",
      "agy 认证失败",
    ],
    [
      `Failed to rebuild agent: corrupted session ${marker}`,
      "AgentSessionInvalidError",
      "session_invalid",
      "unknown",
      "agy 无法恢复会话",
    ],
    [
      `⚠ UNAUTHENTICATED (code 401): Session not found ${marker}`,
      "AgentUpstreamError",
      "auth",
      "401",
      "agy 认证失败（HTTP 401）",
    ],
    [
      `⚠ agent executor error: request failed (code 401): bad key ${marker}`,
      "AgentUpstreamError",
      "auth",
      "401",
      "agy 认证失败（HTTP 401）",
    ],
    [
      `⚠ agent executor error: INVALID_ARGUMENT (code 400): schema rejected ${marker}`,
      "AgentUpstreamError",
      "invalid_request",
      "400",
      "agy 请求被拒绝（HTTP 400）",
    ],
    [
      `⚠ agent executor error: UNAVAILABLE (code 503): try later ${marker}`,
      "AgentUpstreamError",
      "overloaded",
      "503",
      "agy 模型服务繁忙（HTTP 503）",
    ],
  ])(
    "end_turn 前的非 executor 前缀故障正文脱敏并保留分类 %s",
    async (replyText, errorName, errorKind, status, reason) => {
      const { responder, lines } = setup({ "session/prompt": promptWith([], replyText) });
      const failure = responder.reply(input);
      await expect(failure).rejects.toMatchObject({
        name: errorName,
        reason,
      });
      await expect(failure).rejects.not.toThrow(marker);
      expect(lines().at(-1)).toContain("stage=executor");
      expect(lines().at(-1)).toContain(`error=${errorKind} http=${status}`);
      expect(lines().join(" ")).not.toContain(marker);
    },
  );

  it.each(["initialize", "authenticate", "session/new", "session/set_config_option"])(
    "定位 %s 失败，不额外发送 prompt",
    async (stage) => {
      const { responder, methods, lines } = setup({
        ...(stage === "authenticate" ? { "session/new": required } : {}),
        [stage]: reject(denied),
      });
      await expect(responder.reply({ ...input, model: "gemini-3.1-pro" })).rejects.not.toThrow(
        marker,
      );
      expect(methods().flat()).not.toContain("session/prompt");
      expect(lines().at(-1)).toContain(`stage=${stage} `);
      expect(lines().at(-1)).toContain("error=invalid_request http=400");
      expect(lines().join(" ")).not.toContain(marker);
    },
  );

  it("没有可用的认证方式时仍提示登录，错误里不保留远端内容", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const { responder, methods, lines } = setup({ "session/new": required });
    const failure = responder.reply(input);
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow("还没有登录");
    expect(lines().at(-1)).toContain("error=auth");
    expect(lines().join(" ")).not.toContain(marker);
    expect(methods()).toEqual([["initialize", "session/new"]]);
  });

  it("恢复时认证失败记在 authenticate，重新开会话的逻辑照旧", async () => {
    const { responder, methods, lines } = setup({
      "session/resume": required,
      authenticate: reject(denied),
    });
    await responder.reply({ ...input, threadId: marker, refreshInstructions: true });
    expect(methods()).toEqual([
      ["initialize", "session/resume", "authenticate", "session/new", "session/prompt"],
    ]);
    expect(lines().filter((line) => line.includes("http=400"))).toEqual([
      expect.stringContaining("stage=authenticate "),
    ]);
    expect(lines().join(" ")).not.toContain(marker);
  });

  it("认证回包缺少结果时不声称已确认 API key，不改变登录或会话顺序", async () => {
    const { responder, methods, lines } = setup({
      "session/new": (message, agent) => {
        if (!agent.request("authenticate")) required(message, agent);
        else reply({ sessionId })(message, agent);
      },
      authenticate: ({ id }, agent) => agent.emit({ id }),
    });
    await responder.reply(input);
    expect(methods()).toEqual([
      ["initialize", "session/new", "authenticate", "session/new", "session/prompt"],
    ]);
    expect(lines().every((line) => line.includes("auth=unknown"))).toBe(true);
  });

  it("异常 RPC 回包不隐式转换对象，不把私有字段当成状态码或错误类型", async () => {
    const { responder, lines } = setup({
      "session/prompt": reject({
        code: -32603,
        message: { toString: marker },
        data: { http_status: "400 " + marker, errorName: marker, details: { body: marker } },
      }),
    });
    await expect(responder.reply(input)).rejects.toThrow("原因未知");
    expect(lines().at(-1)).toContain("error=unknown http=unknown");
    expect(lines().join(" ")).not.toContain(marker);
  });

  it("未报告当前值时不把候选档位、其它会话或请求值当作实际值", async () => {
    const { responder, lines } = setup({
      "session/new": reply({
        sessionId,
        configOptions: [{ id: "model", options: [{ value: "gemini-4-neon" }] }],
      }),
      "session/prompt": (message, agent) => {
        agent.update(marker + "_different", {
          sessionUpdate: "config_option_update",
          configOptions: configOptions(),
        });
        promptWith([])(message, agent);
      },
    });
    await responder.reply(input);
    expect(lines().at(-1)).toContain("acpModel=unknown acpEffort=unknown");
  });

  it.each(["session/resume", "session/load"])(
    "%s 的 400 只记一次，短续接和完整上下文保留各自的恢复策略",
    async (method) => {
      for (const refreshInstructions of [false, true]) {
        const { responder, methods, lines } = setup({
          initialize: reply(
            method === "session/load"
              ? { ...init, agentCapabilities: { loadSession: true } }
              : init,
          ),
          [method]: reject({ ...denied, message: marker }),
        });
        const result = responder.reply({
          ...input,
          threadId: marker + "_old",
          refreshInstructions,
        });
        if (refreshInstructions) {
          await expect(result).resolves.toMatchObject({ threadId: sessionId });
          expect(methods()).toEqual([["initialize", method, "session/new", "session/prompt"]]);
        } else {
          await expect(result).rejects.toBeInstanceOf(AgentSessionInvalidError);
          await expect(result).rejects.toMatchObject({
            reason: "agy 无法恢复会话（HTTP 400）",
            executed: false,
          });
          expect(methods()).toEqual([["initialize", method]]);
        }
        const recovery = lines().filter((line) => line.includes(`stage=${method} `));
        expect(recovery).toEqual([expect.stringContaining("error=invalid_request http=400")]);
        expect(lines().join(" ")).not.toContain(marker);
      }
    },
  );

  it("恢复失败仍按完整上下文与否决定是否新建，错误里无原会话 ID", async () => {
    const { responder, lines, methods } = setup({
      "session/resume": reject({ code: -32001, message: "session not found: " + marker }),
    });
    const resumed = { ...input, threadId: marker + "_old" };
    const failure = responder.reply(resumed);
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.not.toThrow(marker);
    await responder.reply({ ...resumed, refreshInstructions: true });
    expect(methods()).toEqual([
      ["initialize", "session/resume", "session/resume", "session/new", "session/prompt"],
    ]);
    expect(lines().filter((line) => line.includes("error=session_invalid"))).toHaveLength(2);
    expect(lines().join(" ")).not.toContain(marker);
  });

  it("只读拒绝仍然答复一次，不打印工具标题、选项或中断原因", async () => {
    const { responder, agents, lines } = setup({
      "session/prompt": (message, agent) => {
        agent.emit({
          id: "permission",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { kind: "execute", title: marker, rawInput: { secret: marker } },
            options: [{ optionId: marker, kind: "reject_once" }],
          },
        });
        reply({ stopReason: "cancelled", _meta: { cancellationContext: { reason: marker } } })(
          message,
          agent,
        );
      },
    });
    await expect(responder.reply(input)).rejects.not.toThrow(marker);
    expect(agents[0]!.responseTo("permission")?.result.outcome.optionId).toBe(marker);
    expect(lines().some((line) => line.includes("error=permission_denied"))).toBe(true);
    expect(lines().join(" ")).not.toContain(marker);
  });

  it("人取消时只发一次 session/cancel，迟到的 400 不算上游失败", async () => {
    const abort = new AbortController();
    const { responder, lines, methods } = setup({
      "session/prompt": (message, agent) => {
        abort.abort();
        reject(denied)(message, agent);
      },
    });
    await expect(responder.reply({ ...input, signal: abort.signal })).rejects.toBeInstanceOf(
      AgentCancelledError,
    );
    expect(methods()).toEqual([["initialize", "session/new", "session/prompt", "session/cancel"]]);
    expect(lines().at(-1)).toContain("stage=session/cancel");
    expect(lines().at(-1)).toContain("error=cancelled http=unknown");
  });

  it("握手超时只报阶段，不用异常行或参数补充原因", async () => {
    vi.useFakeTimers();
    const { responder, lines } = setup({ initialize: () => {} });
    const failed = expect(responder.reply(input)).rejects.not.toThrow(marker);
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(lines().at(-1)).toContain("error=timeout");
  });

  it("诊断输出不可写不影响回答", async () => {
    const { responder } = setup(
      {},
      vi.fn(() => {
        throw new Error(marker);
      }),
    );
    await expect(responder.reply(input)).resolves.toMatchObject({ threadId: sessionId });
  });

  it("真实 stdio 传输不转发 agy 的 stderr，进程退出也不把尾部带给 Bridge", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const log = vi.fn();
    const responder = createAgyResponder(
      { command: "fake", cwd: import.meta.dirname, hive, log },
      {
        createTransport: (_command, _args, options) =>
          spawnStdioTransport(
            process.execPath,
            ["-e", `process.stderr.write('error: ${marker}')`],
            options,
          ),
      },
    );
    await expect(responder.reply(input)).rejects.not.toThrow(marker);
    expect(log.mock.calls.flat().join(" ")).not.toContain(marker);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain(marker);
  });

  it("运行中引导被权限等待拒绝时脱敏记录，不泄露会话或消息内容", async () => {
    const prompts: Array<{ id?: number | string }> = [];
    const { responder, agents, lines } = setup({
      "session/prompt": (message, agent) => {
        prompts.push(message);
        if (prompts.length === 2) {
          agent.emit({
            id: message.id,
            error: {
              code: -32603,
              message: `Can't add this prompt to session ${sessionId}: waiting for permission (${marker})`,
            },
          });
        }
      },
    });
    const turn = responder.reply(input);
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(responder.steer(`${marker}_steer`)).resolves.toBe(false);
    expect(lines().some((line) => line.includes("stage=_session/steering"))).toBe(true);
    expect(lines().join(" ")).not.toContain(marker);

    agents[0]!.update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    });
    agents[0]!.emit({ id: prompts[0]!.id, result: { stopReason: "end_turn" } });
    await expect(turn).resolves.toEqual({ text: "ok", threadId: sessionId });
  });
});

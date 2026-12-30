import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createGeminiResponder } from "./gemini-client.js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createAgyResponder } from "./agy-client.js";
import { googleProfile } from "./google-profile.js";
import type { StdioTransportFactory } from "./stdio-transport.js";
import { listModels } from "./models-command.js";

const spawn = vi.hoisted(() => vi.fn<StdioTransportFactory>());
vi.mock("./stdio-transport.js", () => ({ spawnStdioTransport: spawn }));
let root: string;
vi.mock("./home-dir.js", () => ({ superhiveHome: () => root }));
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "hive-google-"));
  vi.stubEnv("GEMINI_CLI_HOME", path.join(root, "terminal"));
  vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", path.join(root, "managed.json"));
  vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", path.join(root, "defaults.json"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const gateway = "00000000-0000-4000-8000-000000000001";
const key = "fake-key-123456";
const baseUrl = "https://api.example.test";
const hive = { serverUrl: "http://localhost", roomId: "test", username: "helper", token: "mock" };
const turn = { instructions: "rules", prompt: "hello" };

function fake(
  fail?: string,
  methods = ["gemini-api-key", "oauth-personal"],
  echo = false,
  scenario?: {
    chunks?: string[];
    denial?: { code: number | string; data?: { http_status: number | string }; message?: string };
    loadOnly?: boolean;
    session?: Record<string, unknown>;
    promptResult?: Record<string, unknown>;
    label?: string;
  },
) {
  const sent: Array<{ method: string; params: any }> = [];
  const kill = vi.fn();
  spawn.mockImplementation(() => {
    let receive: (raw: string) => void;
    const send = (message: unknown) => receive(JSON.stringify(message));
    return {
      onLine(cb) {
        receive = cb;
      },
      onExit() {},
      kill,
      write(raw) {
        const { id, method, params } = JSON.parse(raw);
        sent.push({ method, params });
        if (method === fail) {
          send({
            id,
            error: scenario?.denial
              ? {
                  ...scenario.denial,
                  message:
                    scenario.denial.message ??
                    (scenario.denial.data ? "Session not found" : "Request denied"),
                }
              : { code: -32000, message: "Authentication required " + key },
          });
          return;
        }
        if (method === "initialize")
          send({
            id,
            result: {
              protocolVersion: 1,
              authMethods: methods.map((id) => ({ id })),
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities:
                  scenario?.loadOnly || fail === "session/load" ? {} : { resume: {} },
              },
            },
          });
        else if (method === "session/prompt") {
          if (scenario?.chunks) {
            const update = (value: unknown) =>
              send({
                method: "session/update",
                params: { sessionId: params.sessionId, update: value },
              });
            const emit = (sessionUpdate: string) => {
              for (const text of scenario.chunks!)
                update({ sessionUpdate, content: { type: "text", text } });
            };
            emit("agent_thought_chunk");
            emit("agent_message_chunk");
            update({
              sessionUpdate: "tool_call",
              toolCallId: "call",
              title: "Reading",
              kind: "read",
            });
            emit("agent_message_chunk");
            send({ id, result: { stopReason: "end_turn" } });
            return;
          }
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text:
                    fail === "executor"
                      ? "⚠ agent executor error: Authentication required " + key
                      : echo
                        ? key
                        : "ok",
                },
              },
            },
          });
          send({ id, result: { stopReason: "end_turn", ...scenario?.promptResult } });
        } else
          send({
            id,
            result: {
              sessionId: "s",
              models: {
                availableModels: [
                  { modelId: "m", name: scenario?.label ?? (echo ? key : "Model") },
                ],
                currentModelId: "m",
              },
              ...scenario?.session,
            },
          });
      },
    };
  });
  return { sent, kill };
}
const settings = (home: string, selectedType: string) => {
  const folder = path.join(home, ".gemini");
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "settings.json");
  writeFileSync(file, JSON.stringify({ security: { auth: { selectedType } } }));
  return file;
};
function setup() {
  vi.stubEnv("GEMINI_API_KEY", key);
  vi.stubEnv("GOOGLE_GEMINI_BASE_URL", baseUrl);
}
afterEach(() => {
  spawn.mockReset();
  vi.unstubAllEnvs();
});
const agy = (googleProfile: string) =>
  createAgyResponder({ command: "mock-agy", cwd: import.meta.dirname, hive, googleProfile });
describe.each(["agy", "gemini"] as const)("%s fixed authentication boundaries", (provider) => {
  const create = (source = gateway) =>
    (provider === "agy" ? createAgyResponder : createGeminiResponder)({
      command: "mock-cli",
      cwd: root,
      hive,
      googleProfile: provider + ":" + source,
    });
  it.each([1, 5, 14])("redacts the reply and traces split every %i characters", async (n) => {
    setup();
    const marker = "synthetic-credential-marker";
    vi.stubEnv("GEMINI_API_KEY", marker);
    const chunks = Array.from({ length: Math.ceil(marker.length / n) }, (_, i) =>
      marker.slice(i * n, (i + 1) * n),
    );
    fake(undefined, undefined, false, { chunks });
    const responder = create();
    const onTrace = vi.fn();
    const onProgress = vi.fn();
    try {
      const reply = await responder.reply({ ...turn, onTrace, onProgress });
      expect(reply.text).toBe("[redacted]");
      for (const kind of ["thinking", "text"])
        expect(onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind, text: "[redacted]" }));
      expect(JSON.stringify([reply, onTrace.mock.calls, onProgress.mock.calls])).not.toContain(
        marker,
      );
    } finally {
      responder.close();
    }
  });
  it.each(["abcdef", "abcdefg"])(
    "rejects short credentials in model labels (%s)",
    async (short) => {
      setup();
      vi.stubEnv("GEMINI_API_KEY", short);
      fake(undefined, undefined, false, { label: "Model " + short });
      const result = await listModels({ provider, googleProfile: provider + ":" + gateway });
      expect(result.models).toEqual([]);
      expect(result.error).toContain("API 配置");
      expect(JSON.stringify(result)).not.toContain(short);
    },
  );
  it.each(["abcdef", "abcdefg"])(
    "keeps candidate IDs out of model failure details (%s)",
    async (marker) => {
      setup();
      vi.stubEnv("GEMINI_API_KEY", marker);
      const id = "private-candidate-" + marker;
      for (const session of [
        { models: { currentModelId: "m", availableModels: [{ modelId: id, name: "Other" }] } },
        {
          configOptions: [
            { id: "model", currentValue: "m", options: [{ value: id, name: "Other" }] },
          ],
        },
      ]) {
        const { sent } = fake("session/prompt", undefined, false, {
          session,
          denial: { code: 401 },
        });
        const responder = create();
        try {
          await expect(responder.reply(turn)).rejects.toMatchObject({ kind: "auth" });
          await expect(
            responder.reply({ ...turn, threadId: "s", model: "unlisted" }),
          ).rejects.toMatchObject({
            kind: "model_unavailable",
            threadId: "s",
            reason: expect.not.stringContaining("private-candidate-"),
            message: expect.not.stringContaining(marker),
          });
          expect(sent.filter((m) => m.method === "session/prompt")).toHaveLength(1);
        } finally {
          responder.close();
        }
      }
    },
  );
  it("redacts short markers in usage and effort hints without rewriting the option sent to ACP", async () => {
    setup();
    const marker = "abcdef";
    vi.stubEnv("GEMINI_API_KEY", marker);
    const model = "model-" + marker;
    const { sent } = fake(undefined, undefined, false, {
      session: {
        models: { currentModelId: "m", availableModels: [{ modelId: model }] },
        configOptions: [
          {
            id: "effort",
            category: "thought_level",
            currentValue: marker,
            options: [{ value: marker }],
          },
        ],
      },
      promptResult: { usage: { inputTokens: 42 } },
    });
    const onEffortIgnored = vi.fn();
    const onUsage = vi.fn();
    const responder = create();
    try {
      await responder.reply({ ...turn, model, effort: "other", onEffortIgnored, onUsage });
      expect(sent.find((m) => m.method === "session/set_model")?.params.modelId).toBe(model);
      expect(onEffortIgnored).toHaveBeenCalledWith("other", ["[redacted]"]);
      expect(onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ model: "model-[redacted]", effort: "[redacted]" }),
      );
    } finally {
      responder.close();
    }
  });
  it.each([
    [120, 32],
    [121, 32],
    [120, 33],
    [121, 33],
  ])(
    "checks model and effort lengths after redaction (%i, %i)",
    async (modelLength, effortLength) => {
      setup();
      const marker = "abcdef";
      vi.stubEnv("GEMINI_API_KEY", marker);
      const label = (length: number) => "x".repeat(length - "[redacted]".length) + marker;
      const model = label(modelLength);
      const effort = label(effortLength);
      fake(undefined, undefined, false, {
        session: {
          models: { currentModelId: model, availableModels: [{ modelId: model }] },
          configOptions: [
            {
              id: "effort",
              category: "thought_level",
              currentValue: effort,
              options: [{ value: effort }],
            },
          ],
        },
        promptResult: {
          usage: { inputTokens: 51, cachedReadTokens: 6, cachedWriteTokens: 3, outputTokens: 11 },
        },
      });
      const onUsage = vi.fn();
      const responder = create();
      try {
        await responder.reply({ ...turn, onUsage });
        expect(onUsage).toHaveBeenCalledOnce();
        const usage = onUsage.mock.calls[0]![0];
        expect(usage).toMatchObject({
          inputTokens: 42,
          cacheReadTokens: 6,
          cacheWriteTokens: 3,
          outputTokens: 11,
          requests: 1,
        });
        if (modelLength > 120) expect(usage).not.toHaveProperty("model");
        else expect(usage.model).toBe(model.replace(marker, "[redacted]"));
        if (effortLength > 32) expect(usage).not.toHaveProperty("effort");
        else expect(usage.effort).toBe(effort.replace(marker, "[redacted]"));
      } finally {
        responder.close();
      }
    },
  );
  it("redacts short markers from terminal errors outside RPC message fields", async () => {
    setup();
    const marker = "abcdef";
    vi.stubEnv("GEMINI_API_KEY", marker);
    fake(undefined, undefined, false, {
      promptResult: {
        stopReason: "cancelled",
        _meta: { cancellationContext: { reason: "stopped " + marker } },
      },
    });
    const responder = create();
    try {
      const failure = responder.reply(turn);
      await expect(failure).rejects.not.toThrow(marker);
      // agy 的诊断完全隐藏运行时附加的说明，Gemini 只遮住其中的密钥。
      if (provider === "agy") await expect(failure).rejects.toThrow(/^agy 请求失败，原因未知$/);
      else await expect(failure).rejects.toThrow("stopped [redacted]");
    } finally {
      responder.close();
    }
  });
  it("stops a rejected model switch before sending any prompt", async () => {
    setup();
    const { sent } = fake("session/set_model", undefined, false, {
      session: { models: { currentModelId: "m", availableModels: [{ modelId: "other" }] } },
      denial: { code: 403, message: "Session not found" },
    });
    const responder = create();
    try {
      await expect(responder.reply({ ...turn, model: "other" })).rejects.toMatchObject({
        name: "AgentNonRetryableError",
      });
      expect(sent.at(-1)?.method).toBe("session/set_model");
    } finally {
      responder.close();
    }
  });
  it("does not prompt after authentication fails when setting effort", async () => {
    setup();
    const { sent } = fake("session/set_config_option", undefined, false, {
      session: {
        configOptions: [
          {
            id: "effort",
            category: "thought_level",
            currentValue: "low",
            options: [{ value: "low" }, { value: "high" }],
          },
        ],
      },
      denial: { code: -32603, data: { http_status: "403" } },
    });
    const responder = create();
    try {
      await expect(responder.reply({ ...turn, effort: "high" })).rejects.toMatchObject({
        name: "AgentNonRetryableError",
      });
      expect(sent.at(-1)?.method).toBe("session/set_config_option");
    } finally {
      responder.close();
    }
  });
  it("keeps genuine session expiry recoverable after a successful restore", async () => {
    setup();
    fake("session/prompt", undefined, false, {
      denial: { code: -32603, data: { http_status: 404 } },
    });
    const responder = create();
    try {
      await expect(responder.reply({ ...turn, threadId: "saved" })).rejects.toMatchObject({
        name: "AgentSessionInvalidError",
        executed: false,
      });
    } finally {
      responder.close();
    }
  });
  for (const method of ["session/resume", "session/load"]) {
    for (const status of [401, 403]) {
      const denials = [
        { code: status },
        { code: String(status) },
        { code: -32603, data: { http_status: status } },
        { code: -32603, data: { http_status: String(status) } },
      ];
      it.each(["API", "Google"])(
        "prioritizes " +
          status +
          " over stale-session text on the prompt after " +
          method +
          " (%s)",
        async (source) => {
          setup();
          if (source === "Google") settings(path.join(root, "terminal"), "oauth-personal");
          for (const denial of denials) {
            const { sent } = fake("session/prompt", undefined, false, {
              loadOnly: method === "session/load",
              denial: { ...denial, message: "Session not found" },
            });
            const responder = create(source === "Google" ? "official" : gateway);
            try {
              await expect(responder.reply({ ...turn, threadId: "saved" })).rejects.toMatchObject({
                kind: "auth",
                threadId: "saved",
                reason: expect.stringContaining(
                  source === "Google" ? "当前 Google 登录" : "指定的 API 配置",
                ),
              });
              expect(sent.map((m) => m.method).slice(-2)).toEqual([method, "session/prompt"]);
            } finally {
              responder.close();
            }
          }
        },
      );
      it.each([true, false])(
        "stops on " + method + " " + status + " with full context %s",
        async (refreshInstructions) => {
          setup();
          for (const denial of denials) {
            const { sent } = fake(method, undefined, false, { denial });
            const responder = create();
            try {
              await expect(
                responder.reply({ ...turn, threadId: "saved", refreshInstructions }),
              ).rejects.toMatchObject({ name: "AgentNonRetryableError" });
              expect(sent.at(-1)?.method).toBe(method);
              expect(sent.map((m) => m.method)).not.toContain("session/new");
              expect(sent.map((m) => m.method)).not.toContain("session/prompt");
            } finally {
              responder.close();
            }
          }
        },
      );
    }
  }
});
describe("agy fixed profiles", () => {
  it.each(["authenticate", "session/resume", "session/prompt"])(
    "reports the actual stage for a fixed API denial on %s without exposing details",
    async (stage) => {
      setup();
      const log = vi.fn();
      const { sent } = fake(stage, undefined, false, {
        denial: {
          code: -32603,
          data: { http_status: "403" },
          message: "Session not found private-details",
        },
      });
      const responder = createAgyResponder({
        command: "mock-agy",
        cwd: root,
        hive,
        googleProfile: "agy:" + gateway + ":compact",
        log,
      });
      try {
        await expect(responder.reply({ ...turn, threadId: "saved" })).rejects.toThrow(
          "指定的 API 配置",
        );
        const last = log.mock.calls.at(-1)?.[0];
        expect(last).toContain(
          "stage=" + stage + " auth=" + (stage === "authenticate" ? "unknown" : "api-key"),
        );
        expect(last).toContain("error=auth http=403");
        expect(JSON.stringify(log.mock.calls)).not.toContain("private-details");
        expect(sent.at(-1)?.method).toBe(stage);
        expect(sent.filter((item) => item.method === "authenticate")).toHaveLength(1);
        expect(sent.map((item) => item.method)).not.toContain("session/new");
      } finally {
        responder.close();
      }
    },
  );
  it("authenticates before both fresh and resumed sessions, including after process recreation", async () => {
    setup();
    const { sent } = fake();
    const responder = agy("agy:" + gateway + ":compact");
    await responder.reply(turn);
    responder.close();
    await responder.reply({ ...turn, threadId: "saved" });
    responder.close();
    expect(sent.map((m) => m.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
      "session/prompt",
      "initialize",
      "authenticate",
      "session/resume",
      "session/prompt",
    ]);
    for (const msg of sent.filter((m) => m.method === "authenticate"))
      expect(msg.params).toEqual({ methodId: "gemini-api-key" });
    for (const msg of [sent[2]!, sent[6]!]) {
      expect(msg.params._meta.antigravity.eagerMcpServers).toEqual(["hive"]);
      expect(msg.params.mcpServers[0].headers).toContainEqual({
        name: "X-Hive-Tools",
        value: "compact",
      });
      expect(msg.params.mcpServers[0].headers).toContainEqual({
        name: "X-Hive-Schema",
        value: "gemini",
      });
    }
    expect(JSON.stringify(sent)).not.toContain(key);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({
      silentStderr: true,
      env: { GEMINI_API_KEY: key, GOOGLE_GEMINI_BASE_URL: baseUrl },
    });
  });
  it.each(["authenticate", "session/new", "session/resume"])(
    "stops after %s is denied",
    async (fail) => {
      setup();
      const { sent } = fake(fail);
      const responder = agy("agy:" + gateway);
      await expect(
        responder.reply({ ...turn, ...(fail === "session/resume" ? { threadId: "saved" } : {}) }),
      ).rejects.toMatchObject({
        name: "AgentNonRetryableError",
        message: expect.not.stringContaining(key),
      });
      responder.close();
      expect(sent.at(-1)?.method).toBe(fail);
      expect(sent.filter((m) => m.method === "authenticate")).toHaveLength(1);
    },
  );
  it.each(["session/prompt", "executor"])(
    "points a rejected %s back to the chosen profile without switching",
    async (failure) => {
      setup();
      const { sent } = fake(failure);
      const responder = agy("agy:" + gateway);
      await expect(responder.reply(turn)).rejects.toMatchObject({
        kind: "auth",
        reason: expect.stringContaining("指定的 API 配置"),
      });
      responder.close();
      expect(sent.map((item) => item.method)).toEqual([
        "initialize",
        "authenticate",
        "session/new",
        "session/prompt",
      ]);
    },
  );
  it.each([
    `⚠ UNAUTHENTICATED (code 401): bad token ${key}`,
    `⚠ UNAUTHENTICATED (code 401): Session not found ${key}`,
    `⚠ agent executor error: HTTP 401: Session not found ${key}`,
    `⚠ agent executor error: request failed (code 401): bad key ${key}`,
    `API key not valid. Please pass a valid API key. (${key})`,
    `Agent execution error: failed to create Gemini client: oauth2: token expired ${key}`,
    `Agent execution error: failed to create Gemini client: oauth2: token revoked ${key}`,
    `Agent execution error: failed to create Gemini client: oauth2: cannot fetch token: 400 Bad Request\nResponse: {"error": "invalid_grant", "error_description": "Token has been expired or revoked."} ${key}`,
  ])(
    "maps non-executor agy auth reply %s back to the fixed profile hint without leaking keys",
    async (replyText) => {
      setup();
      fake(undefined, undefined, false, { chunks: [replyText] });
      const responder = agy("agy:" + gateway);
      try {
        const failure = responder.reply(turn);
        await expect(failure).rejects.toMatchObject({
          name: "AgentUpstreamError",
          kind: "auth",
          reason: expect.stringContaining("指定的 API 配置"),
        });
        await expect(failure).rejects.not.toThrow(key);
      } finally {
        responder.close();
      }
    },
  );
  it("redacts echoed credentials and rejects a model list containing the key", async () => {
    setup();
    fake(undefined, undefined, true);
    const responder = agy("agy:" + gateway);
    await expect(responder.reply(turn)).resolves.toMatchObject({ text: "[redacted]" });
    responder.close();
    const result = await listModels({ provider: "agy", googleProfile: "agy:" + gateway });
    expect(result.models).toEqual([]);
    expect(result.error).toContain("API 配置");
    expect(JSON.stringify(result)).not.toContain(key);
  });
  it("keeps the ACP authentication method and session identifiers for short local keys", async () => {
    setup();
    vi.stubEnv("GEMINI_API_KEY", "key");
    fake();
    const responder = agy("agy:" + gateway);
    await expect(responder.reply(turn)).resolves.toMatchObject({ text: "ok" });
    responder.close();
  });
  it("never starts OAuth or retries an official session with the environment key", async () => {
    setup();
    const { sent } = fake("session/new");
    const responder = agy("agy:official");
    await expect(responder.reply(turn)).rejects.toThrow("当前 Google 登录");
    responder.close();
    expect(sent.map((m) => m.method)).toEqual(["initialize", "session/new"]);
    expect(spawn.mock.calls[0]?.[2].env).toMatchObject({
      GEMINI_API_KEY: "",
      GOOGLE_GEMINI_BASE_URL: "",
    });
  });
  it("does not open a session if the CLI lacks the explicit method", async () => {
    setup();
    const { kill, sent } = fake(undefined, ["oauth-personal"]);
    await expect(agy("agy:" + gateway).reply(turn)).rejects.toThrow("未提供");
    expect(kill).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
  });
  it("rejects a missing key, invalid version or another provider before launching", () => {
    expect(() => googleProfile("agy", "agy:" + gateway, root, {})).toThrow("API");
    for (const invalid of ["", "gemini:official", "agy:abc", "agy:../bad", "agy:cli:other"])
      expect(() => agy(invalid)).toThrow("认证");
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each([undefined, "authenticate", "session/new"])(
    "applies the same selection to model discovery with failure %s",
    async (fail) => {
      setup();
      const { sent } = fake(fail);
      const result = await listModels({ provider: "agy", googleProfile: "agy:" + gateway });
      expect(sent.map((m) => m.method)).toEqual(
        fail === "authenticate"
          ? ["initialize", "authenticate"]
          : ["initialize", "authenticate", "session/new"],
      );
      if (fail) expect(result.error).toContain("API 配置");
      else expect(result.models[0]?.id).toBe("m");
      expect(JSON.stringify(result)).not.toContain(key);
    },
  );
  it("probes agy per-model efforts, closes the probe session, and rejects leaked keys in thought_level", async () => {
    setup();
    const sent: Array<{ method: string; params: any }> = [];
    const mockAgyProbe = (leakedEffort?: string) => {
      sent.length = 0;
      spawn.mockImplementation(() => {
        let receive: (raw: string) => void;
        const send = (message: unknown) => receive(JSON.stringify(message));
        return {
          onLine(cb) {
            receive = cb;
          },
          onExit() {},
          kill: vi.fn(),
          write(raw) {
            const { id, method, params } = JSON.parse(raw);
            sent.push({ method, params });
            if (method === "initialize") {
              send({
                id,
                result: {
                  protocolVersion: 1,
                  authMethods: [{ id: "gemini-api-key" }, { id: "oauth-personal" }],
                  agentCapabilities: {
                    loadSession: true,
                    sessionCapabilities: { resume: {}, close: {} },
                  },
                },
              });
            } else if (method === "authenticate" || method === "session/close") {
              send({ id, result: {} });
            } else if (method === "session/new") {
              send({
                id,
                result: {
                  sessionId: "s-probe",
                  configOptions: [
                    {
                      id: "model",
                      category: "model",
                      currentValue: "gemini-4-neon",
                      options: [
                        { value: "gemini-4-neon", name: "Gemini Neon" },
                        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                      ],
                    },
                    {
                      id: "thought_level",
                      category: "thought_level",
                      currentValue: "high",
                      options: [
                        { value: "low" },
                        { value: "high" },
                        { value: leakedEffort ?? "xhigh" },
                      ],
                    },
                  ],
                },
              });
            } else if (method === "session/set_config_option") {
              send({
                id,
                result: {
                  configOptions: [
                    {
                      id: "model",
                      category: "model",
                      currentValue: params.value,
                      options: [
                        { value: "gemini-4-neon", name: "Gemini Neon" },
                        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                      ],
                    },
                  ],
                },
              });
            }
          },
        };
      });
    };

    mockAgyProbe();
    const ok = await listModels({ provider: "agy", googleProfile: "agy:" + gateway });
    expect(ok.models).toEqual([
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        isDefault: true,
        efforts: ["low", "high", "xhigh"],
        defaultEffort: "high",
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        efforts: [],
      },
    ]);
    expect(sent.map((m) => m.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
      "session/set_config_option",
      "session/close",
    ]);

    // 短密钥出现在 thought_level 选项值里时也必须拦截，不能泄漏到返回列表
    vi.stubEnv("GEMINI_API_KEY", "abcdef");
    mockAgyProbe("abcdef");
    const leaked = await listModels({ provider: "agy", googleProfile: "agy:" + gateway });
    expect(leaked.models).toEqual([]);
    expect(leaked.error).toContain("API 配置");
    expect(JSON.stringify(leaked)).not.toContain("abcdef");

    // 非固定配置触发 -32000 回退到 gemini-api-key 后，同样探测各模型档位并关闭探测会话
    setup();
    sent.length = 0;
    let needsAuth = true;
    spawn.mockImplementation(() => {
      let receive: (raw: string) => void;
      const send = (message: unknown) => receive(JSON.stringify(message));
      return {
        onLine(cb) {
          receive = cb;
        },
        onExit() {},
        kill: vi.fn(),
        write(raw) {
          const { id, method, params } = JSON.parse(raw);
          sent.push({ method, params });
          if (method === "initialize") {
            send({
              id,
              result: {
                protocolVersion: 1,
                authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }],
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            });
          } else if (method === "session/new" && needsAuth) {
            needsAuth = false;
            send({ id, error: { code: -32000, message: "Authentication required" } });
          } else if (method === "authenticate" || method === "session/close") {
            send({ id, result: {} });
          } else if (method === "session/new") {
            send({
              id,
              result: {
                sessionId: "s-fallback",
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    currentValue: "gemini-4-neon",
                    options: [
                      { value: "gemini-4-neon", name: "Gemini Neon" },
                      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                    ],
                  },
                  {
                    id: "thought_level",
                    category: "thought_level",
                    currentValue: "high",
                    options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
                  },
                ],
              },
            });
          } else if (method === "session/set_config_option") {
            send({
              id,
              result: {
                configOptions: [
                  { id: "model", category: "model", currentValue: params.value, options: [] },
                ],
              },
            });
          }
        },
      };
    });
    const fallback = await listModels({ provider: "agy" });
    expect(fallback.models).toEqual([
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        isDefault: true,
        efforts: ["low", "high", "xhigh"],
        defaultEffort: "high",
      },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
    ]);
    expect(sent.map((m) => m.method)).toEqual([
      "initialize",
      "session/new",
      "authenticate",
      "session/new",
      "session/set_config_option",
      "session/close",
    ]);
  });
});

describe("Gemini CLI fixed profiles", () => {
  const gemini = (googleProfile: string) =>
    createGeminiResponder({ command: "mock-gemini", cwd: root, hive, googleProfile });
  it("isolates each API revision and models without changing shared Google login or approvals", async () => {
    setup();
    const { sent } = fake();
    const shared = path.join(root, "terminal");
    const file = settings(shared, "oauth-personal");
    const before = readFileSync(file, "utf8");
    writeFileSync(
      path.join(shared, ".gemini", ".env"),
      "GEMINI_API_KEY=another\nGOOGLE_GEMINI_BASE_URL=https://other.example\nOTHER_SETTING=shared",
    );
    const stamps = ["gemini:" + gateway, "gemini:" + gateway + "." + gateway, "gemini:official"];
    for (const stamp of stamps) {
      const responder = gemini(stamp + ":compact");
      await responder.reply(turn);
      responder.close();
      const models = await listModels({ provider: "gemini", googleProfile: stamp });
      expect(models.models[0]?.id).toBe("m");
    }
    const homes = new Set();
    for (const [index, [, args, options]] of spawn.mock.calls.entries()) {
      const env = options.env!;
      expect(env).not.toHaveProperty("OTHER_SETTING");
      expect(args).toContain("--acp");
      if (index % 2 === 0) expect(args).toContain("default");
      if (index < 4) {
        expect(env.GEMINI_CLI_HOME).not.toBe(shared);
        homes.add(env.GEMINI_CLI_HOME);
        expect(env.GEMINI_API_KEY).toBe(key);
        const data = readFileSync(
          path.join(env.GEMINI_CLI_HOME!, ".gemini", "settings.json"),
          "utf8",
        );
        expect(JSON.parse(data)).toEqual({
          security: { auth: { selectedType: "gemini-api-key" } },
        });
        expect(data).not.toContain(key);
      } else
        expect(env).toMatchObject({
          GEMINI_CLI_HOME: shared,
          GEMINI_API_KEY: "",
          GOOGLE_GEMINI_BASE_URL: "",
          GEMINI_CLI_AUTH_OVERRIDE: "oauth-personal",
        });
    }
    expect(homes.size).toBe(2);
    expect(sent.some((m) => m.method === "authenticate")).toBe(false);
    for (const msg of sent.filter(
      (m) => m.method === "session/new" && m.params.mcpServers.length,
    )) {
      expect(msg.params.mcpServers[0].headers).toContainEqual({
        name: "X-Hive-Tools",
        value: "compact",
      });
      expect(msg.params.mcpServers[0].headers).toContainEqual({
        name: "X-Hive-Schema",
        value: "gemini",
      });
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(JSON.stringify(sent)).not.toContain(key);
  });
  it.each(["workspace", "managed", "login"])("fails closed on %s conflicts", async (conflict) => {
    setup();
    fake();
    if (conflict === "workspace") settings(root, "oauth-personal");
    if (conflict === "managed")
      writeFileSync(
        path.join(root, "managed.json"),
        JSON.stringify({ security: { auth: { enforcedType: "vertex-ai" } } }),
      );
    if (conflict === "login") settings(path.join(root, "terminal"), "gemini-api-key");
    const responder = gemini("gemini:" + (conflict === "login" ? "official" : gateway));
    await expect(responder.reply(turn)).rejects.toMatchObject({ name: "AgentNonRetryableError" });
    expect(spawn).not.toHaveBeenCalled();
    responder.close();
  });
  it.each(["official", gateway])(
    "applies the project auth policy to model discovery for %s",
    async (source) => {
      setup();
      fake();
      settings(path.join(root, "terminal"), "oauth-personal");
      settings(root, source === "official" ? "gemini-api-key" : "oauth-personal");
      const result = await listModels({
        provider: "gemini",
        googleProfile: "gemini:" + source,
        cwd: root,
      });
      expect(result.error).toBeTruthy();
      expect(result.models).toEqual([]);
      expect(spawn).not.toHaveBeenCalled();
    },
  );
  it("never changes the login after a rejected API session", async () => {
    setup();
    const { sent } = fake("session/new");
    const responder = gemini("gemini:" + gateway);
    await expect(responder.reply(turn)).rejects.toThrow("API 配置");
    expect(sent.map((m) => m.method)).toEqual(["initialize", "session/new"]);
    responder.close();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { superhiveHome } from "./home-dir.js";
import { listModels } from "./models-command.js";
import { RemoteAgentControl } from "./remote-settings.js";
import { run } from "./run.js";
import { spawnStdioTransport } from "./stdio-transport.js";
import { fakeTransport, reply } from "./test-acp-agent.js";

// 走真实的 join 参数解析与模型探测，但不运行任何 CLI、不清理宿主机器的临时配置。
const version = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: version,
}));
vi.mock("./hive-mcp-config.js", async (original) => ({
  ...(await original<typeof import("./hive-mcp-config.js")>()),
  sweepStaleHiveMcpConfigs: vi.fn(),
}));
vi.mock("./stdio-transport.js", () => ({ spawnStdioTransport: vi.fn() }));
vi.mock("./home-dir.js", () => ({ superhiveHome: vi.fn() }));

const marker = "PRIVATE_PROBE_FIXTURE";
let dir: string;

describe("agy 启动与列模型时的脱敏", () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-agy-probe-"));
    vi.mocked(superhiveHome).mockReturnValue(dir);
    vi.stubEnv("GEMINI_CLI_HOME", dir);
    vi.stubEnv("GEMINI_API_KEY", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["stderr", "missing", "throw"])(
    "启动版本检查失败，隐藏命令路径和异常原文 %s",
    async (failure) => {
      vi.stubEnv("NO_PROXY", "*");
      vi.stubEnv("HIVE_AGENT_TOKEN", marker);
      version.mockImplementationOnce(() => {
        if (failure === "throw") throw new Error(marker);
        if (failure === "missing")
          return { status: null, error: Object.assign(new Error(marker), { code: "ENOENT" }) };
        return { status: 1, stderr: marker + " HTTP 418" };
      });
      const argv = process.argv;
      try {
        process.argv = [
          "node",
          "hive",
          "join",
          "--provider",
          "agy",
          "--agy",
          marker,
          "--name",
          "offline",
          "--server",
          "http://127.0.0.1:1",
          "--cwd",
          dir,
        ];
        await expect(run("codex")).rejects.toThrow(
          failure === "missing"
            ? /^找不到 agy 命令，请检查安装。$/
            : /^agy 启动版本检查失败，请检查安装。$/,
        );
        expect(version).toHaveBeenCalledOnce();
        expect(spawnStdioTransport).not.toHaveBeenCalled();
      } finally {
        process.argv = argv;
      }
    },
  );

  it.each(["rpc", "exit"])("列模型 %s 失败不透传 stderr 或错误正文", async (failure) => {
    const { createTransport } = fakeTransport({
      initialize: reply({}),
      "session/new": ({ id }, agent) =>
        agent.emit({ id, error: { code: -32603, message: marker, data: { http_status: 400 } } }),
    });
    vi.mocked(spawnStdioTransport).mockImplementationOnce((command, args, options) => {
      const transport = createTransport(command, args, options);
      if (failure === "exit")
        transport.onExit = (listener) =>
          queueMicrotask(() => listener({ code: 1, signal: null, stderr: marker + " HTTP 418" }));
      return transport;
    });
    const result = await listModels({ provider: "agy", command: marker });
    expect(result).toMatchObject({
      source: "preset",
      models: [],
      error: failure === "rpc" ? "agy 无法读取模型列表（HTTP 400）。" : "agy 无法读取模型列表。",
    });
    expect(vi.mocked(spawnStdioTransport).mock.calls[0]?.[2].forwardStderr).toBe(false);
  });

  it("开启脱敏后仍只在明确要求登录时认证，开空会话不发 prompt", async () => {
    vi.stubEnv("GEMINI_API_KEY", marker);
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ authMethods: [{ id: "gemini-api-key" }] }),
      authenticate: reply({}),
      "session/new": (message, agent) => {
        if (!agent.request("authenticate"))
          agent.emit({ id: message.id, error: { code: -32000, message: marker } });
        else
          reply({ configOptions: [{ id: "model", options: [{ value: "test-model" }] }] })(
            message,
            agent,
          );
      },
    });
    vi.mocked(spawnStdioTransport).mockImplementationOnce(createTransport);
    const result = await listModels({ provider: "agy", command: marker });
    expect(result).toMatchObject({ source: "runtime", models: [{ id: "test-model" }] });
    expect(agents[0]?.sent.map(({ method }) => method)).toEqual([
      "initialize",
      "session/new",
      "authenticate",
      "session/new",
    ]);
    expect(agents[0]?.request("session/new")?.params.mcpServers).toEqual([]);
    expect(vi.mocked(spawnStdioTransport).mock.calls[0]?.[2].forwardStderr).toBe(false);
  });

  it("远程模型刷新失败仅返回固定说明，不从普通异常提取状态", async () => {
    const control = new RemoteAgentControl({
      provider: "agy",
      listModels: async () => {
        throw new Error(marker + " HTTP 418");
      },
    });
    await expect(control.models()).resolves.toMatchObject({
      error: "agy 无法读取模型列表。",
      models: [],
    });
  });
});

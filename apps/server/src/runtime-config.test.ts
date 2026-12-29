import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeReasoningEfforts } from "@superhive/protocol";
import { buildApp } from "./app.js";
import type { SpawnAgent } from "./local-agents.js";
import { contentHash, RuntimeConfigStore } from "./runtime-config.js";
import { RuntimeCredentialStore } from "./runtime-credentials.js";

const SECRET = "sk-mcp-secret-0123456789";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function setup(env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "hive-config-"));
  dirs.push(home);
  const claudeDir = path.join(home, ".claude");
  const codexHome = path.join(home, ".codex");
  mkdirSync(claudeDir);
  mkdirSync(codexHome);
  const credentials = new RuntimeCredentialStore({
    home,
    env,
    claudeDir,
    codexHome,
    claudeManagedSettings: path.join(home, "managed.json"),
  });
  return { home, claudeDir, codexHome, credentials, store: new RuntimeConfigStore(credentials) };
}

const read = (file: string) => readFileSync(file, "utf8");

describe("RuntimeConfigStore fields", () => {
  it("rejects stale Codex effort writes before applying any other field in the batch", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    const original = 'model = "small"\nmodel_reasoning_effort = "high"\n';
    writeFileSync(file, original);
    for (const expected of [null, "astra"]) {
      expect(() =>
        store.updateFields(
          "codex",
          { sandbox_mode: "read-only", model_reasoning_effort: "persistent" },
          expected,
        ),
      ).toThrow(expect.objectContaining({ code: "RUNTIME_CONFIG_CHANGED" }));
      expect(read(file)).toBe(original);
    }
    // 清空旧档位不需要模型仍匹配。
    store.updateFields("codex", { model_reasoning_effort: null }, "astra");
    expect(read(file)).toBe('model = "small"\n');
  });

  it("offers and round-trips the Codex effort options in the global config", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    const field = () =>
      store.get("codex").fields.find((item) => item.id === "model_reasoning_effort");
    expect(field()?.options).toEqual(runtimeReasoningEfforts("codex"));
    for (const effort of ["none", "max", "ultra", "persistent"]) {
      store.updateFields("codex", { model_reasoning_effort: effort });
      expect(field()?.value).toBe(effort);
      expect(read(file)).toContain(`model_reasoning_effort = "${effort}"`);
    }
    expect(() => store.updateFields("codex", { model_reasoning_effort: "turbo" })).toThrow();
    expect(field()?.value).toBe("persistent");
    store.updateFields("codex", { model_reasoning_effort: null });
    expect(field()?.value).toBeNull();
  });

  it("edits Codex model settings in config.toml, keeping comments, and removes a value on null", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    const content = `# 我的配置\nmodel = "gpt-5" # 主模型\nmodel_provider = "gw"\napproval_policy = "on-request"\n\n[model_providers.gw]\nbase_url = "https://gw.example.com"\nwire_api = "responses"\n`;
    writeFileSync(file, content);
    const config = store.get("codex");
    expect(config.fields.map((field) => field.id)).toEqual([
      "model",
      "model_provider",
      "wire_api",
      "model_reasoning_effort",
      "approval_policy",
      "sandbox_mode",
    ]);
    expect(config.fields.find((field) => field.id === "approval_policy")?.note).toContain("终端");

    store.updateFields("codex", {
      model: "gpt-5.5",
      model_reasoning_effort: "high",
      wire_api: "chat",
      approval_policy: null,
    });
    expect(read(file)).toBe(
      `# 我的配置\nmodel = "gpt-5.5" # 主模型\nmodel_provider = "gw"\nmodel_reasoning_effort = "high"\n\n[model_providers.gw]\nbase_url = "https://gw.example.com"\nwire_api = "chat"\n`,
    );
  });

  it("offers model pickers for every CLI's model fields and Codex providers from config.toml plus built-ins", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    writeFileSync(
      file,
      `model = "gpt-6.1-sol"\nmodel_provider = "test-gateway"\n\n[model_providers.test-gateway]\nbase_url = "https://gw.example.com"\n\n[model_providers.backup]\nbase_url = "https://b.example.com"\n`,
    );
    const codex = store.get("codex").fields;
    expect(codex.find((field) => field.id === "model")).toMatchObject({
      kind: "model",
      value: "gpt-6.1-sol",
    });
    expect(codex.find((field) => field.id === "model_provider")).toMatchObject({
      kind: "select",
      options: ["test-gateway", "backup", "openai", "ollama", "lmstudio"],
      value: "test-gateway",
    });
    // 选一个没定义的 provider，Codex 会起不来：不写
    expect(() => store.updateFields("codex", { model_provider: "nowhere" })).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
    );
    store.updateFields("codex", { model_provider: "backup", model: "any-model-not-in-a-list" });
    expect(read(file)).toContain(`model = "any-model-not-in-a-list"\nmodel_provider = "backup"\n`);

    expect(
      store
        .get("claude")
        .fields.filter((field) => field.kind === "model")
        .map((field) => field.id),
    ).toEqual(["model", "fableModel", "opusModel", "sonnetModel", "haikuModel", "subagentModel"]);
    expect(store.get("opencode").fields.map((field) => field.kind)).toEqual(["model", "model"]);
    for (const provider of ["omp", "openclaw", "copilot"] as const) {
      expect(store.get(provider).fields[0]).toMatchObject({ id: "model", kind: "model" });
    }
  });

  it("rejects values outside the allowed options without writing", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    writeFileSync(file, `model = "gpt-5"\n`);
    for (const values of [
      { sandbox_mode: "everything" },
      { approval_policy: "untrusted" },
      { model: "two\nlines" },
      { unknown: "x" },
    ]) {
      expect(() => store.updateFields("codex", values)).toThrow(
        expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
      );
    }
    expect(read(file)).toBe(`model = "gpt-5"\n`);
  });

  it("edits Claude Code env models and permission mode, and keeps omp's config.yml read-only", () => {
    const { home, claudeDir, store } = setup();
    const settings = path.join(claudeDir, "settings.json");
    writeFileSync(
      settings,
      `{\n  "env": {\n    "ANTHROPIC_MODEL": "opus"\n  },\n  "hooks": {}\n}\n`,
    );
    store.updateFields("claude", { haikuModel: "glm-4.5-air", permissionMode: "acceptEdits" });
    expect(JSON.parse(read(settings))).toEqual({
      env: { ANTHROPIC_MODEL: "opus", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" },
      hooks: {},
      permissions: { defaultMode: "acceptEdits" },
    });

    mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
    writeFileSync(path.join(home, ".omp", "agent", "config.yml"), "modelRoles:\n  default: a/b\n");
    const omp = store.get("omp").fields[0]!;
    expect(omp).toMatchObject({ value: "a/b", editable: false });
    expect(() => store.updateFields("omp", { model: "c/d" })).toThrow(
      expect.objectContaining({ code: "RUNTIME_CREDENTIALS_NOT_EDITABLE" }),
    );
  });

  it("requires opencode models to be provider/model", () => {
    const { home, store } = setup();
    const dir = path.join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "opencode.jsonc"), `{\n  // 注释\n  "model": "a/b"\n}\n`);
    expect(() => store.updateFields("opencode", { model: "glm" })).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
    );
    store.updateFields("opencode", { small_model: "a/small" });
    expect(read(path.join(dir, "opencode.jsonc"))).toBe(
      `{\n  // 注释\n  "model": "a/b",\n  "small_model": "a/small"\n}\n`,
    );
  });
});

describe("RuntimeConfigStore · built-in Bee", () => {
  it("shows provider/model from settings.json, splits it on save and clears the model when only the provider changes", () => {
    const { home, store } = setup();
    const dir = path.join(home, ".superhive", "bee");
    const settings = path.join(dir, "settings.json");
    const fields = () => store.get("bee").fields;
    // 什么都没配：三项都能改，服务商下拉里有常用的和自定义地址
    expect(fields().map((field) => [field.id, field.kind, field.value, field.editable])).toEqual([
      ["provider", "select", null, true],
      ["model", "model", null, true],
      ["thinking", "select", null, true],
    ]);
    expect(fields()[0]!.options).toEqual(
      expect.arrayContaining(["anthropic", "openai", "openrouter", "deepseek", "custom"]),
    );

    // OpenRouter 的模型 id 本身带斜杠：只按第一个斜杠拆
    store.updateFields("bee", { model: "openrouter/anthropic/claude-sonnet-4.6" });
    expect(JSON.parse(read(settings))).toEqual({
      defaultProvider: "openrouter",
      defaultModel: "anthropic/claude-sonnet-4.6",
    });
    expect(fields()[1]!.value).toBe("openrouter/anthropic/claude-sonnet-4.6");

    // 同时给了服务商和模型：以模型里带的为准
    store.updateFields("bee", { model: "deepseek/deepseek-chat", provider: "anthropic" });
    expect(JSON.parse(read(settings))).toMatchObject({
      defaultProvider: "deepseek",
      defaultModel: "deepseek-chat",
    });

    // 只换服务商：原来那家的模型不能带过去
    store.updateFields("bee", { provider: "anthropic", thinking: "high" });
    expect(JSON.parse(read(settings))).toEqual({
      defaultProvider: "anthropic",
      defaultThinkingLevel: "high",
    });
    expect(() => store.updateFields("bee", { provider: "no-such-provider" })).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
    );
    // 提示词、原始文件和 MCP 配置都在 Hive 自己的目录里
    const config = store.get("bee");
    expect(config.mcp).toMatchObject({
      supported: true,
      file: "~/.superhive/bee/mcp.json",
      canToggle: true,
      servers: [],
    });
    expect(config.mcp.note).toContain("只读档每次调用这些服务的工具都要人批准");
    expect(config.prompt?.path).toBe("~/.superhive/bee/AGENTS.md");
    expect(config.rawFiles.map((file) => file.path)).toEqual([
      "~/.superhive/bee/settings.json",
      "~/.superhive/bee/models.json",
      "~/.superhive/bee/mcp.json",
    ]);
  });

  it("edits Bee's mcp.json in pi's own mcpServers shape and refuses what pi won't load", () => {
    const { home, store } = setup();
    const dir = path.join(home, ".superhive", "bee");
    const file = path.join(dir, "mcp.json");
    mkdirSync(dir, { recursive: true });
    // 人自己写的 pi 字段（exposure、autoEnableCodemode）原样保留
    writeFileSync(
      file,
      `${JSON.stringify({ autoEnableCodemode: false, mcpServers: { docs: { url: "https://docs.example.com/mcp", exposure: "direct" } } }, null, 2)}\n`,
    );
    store.putMcp("bee", "files", {
      transport: "stdio",
      command: "npx",
      args: ["-y", "files-mcp"],
      env: { ROOT: "/tmp" },
    });
    store.toggleMcp("bee", "docs", false);
    expect(JSON.parse(read(file))).toEqual({
      autoEnableCodemode: false,
      mcpServers: {
        docs: { url: "https://docs.example.com/mcp", exposure: "direct", enabled: false },
        files: { command: "npx", args: ["-y", "files-mcp"], env: { ROOT: "/tmp" } },
      },
    });
    expect(store.get("bee").mcp.servers).toEqual([
      {
        name: "docs",
        transport: "http",
        url: "https://docs.example.com/mcp",
        envKeys: [],
        enabled: false,
      },
      {
        name: "files",
        transport: "stdio",
        command: "npx",
        args: ["-y", "files-mcp"],
        envKeys: ["ROOT"],
        enabled: true,
      },
    ]);
    // 再启用就去掉 enabled，回到 pi 的默认（和 pi 自己的 /mcp 一样）
    store.toggleMcp("bee", "docs", true);
    expect(JSON.parse(read(file)).mcpServers.docs).toEqual({
      url: "https://docs.example.com/mcp",
      exposure: "direct",
    });

    const before = read(file);
    const refused = (name: string, input: Parameters<typeof store.putMcp>[2], text: string) => {
      expect(() => store.putMcp("bee", name, input)).toThrow(
        expect.objectContaining({
          code: "RUNTIME_CREDENTIALS_NOT_EDITABLE",
          message: expect.stringContaining(text),
        }),
      );
    };
    refused(
      "hive",
      { transport: "http", url: "https://x.example.com/mcp" },
      "hive 这个名字留给 Hive",
    );
    refused(
      "my.docs",
      { transport: "http", url: "https://x.example.com/mcp" },
      "只能用字母、数字、_ 和 -",
    );
    refused("old", { transport: "sse", url: "https://x.example.com/sse" }, "不支持老式的 SSE");
    store.putMcp("bee", "my-tools", { transport: "stdio", command: "x" });
    refused("my_tools", { transport: "stdio", command: "y" }, "my_tools 和已有的 my-tools 会撞名");
    store.deleteMcp("bee", "my-tools");
    // 一键装到多个运行时：Bee 不收的整体拒绝，别的运行时也不写
    expect(() =>
      store.addMcp(["claude", "bee"], "legacy", {
        transport: "sse",
        url: "https://x.example.com/sse",
      }),
    ).toThrow(expect.objectContaining({ code: "RUNTIME_CREDENTIALS_NOT_EDITABLE" }));
    expect(store.get("claude").mcp.servers).toEqual([]);
    // 改名成自己（只改内容）不算撞名
    store.putMcp(
      "bee",
      "files",
      { transport: "stdio", command: "npx", args: ["files-mcp"] },
      "files",
    );
    expect(JSON.parse(read(file)).mcpServers.files.args).toEqual(["files-mcp"]);
    expect(read(file)).not.toBe(before);
  });
});

describe("RuntimeConfigStore MCP", () => {
  it("adds, edits, disables and deletes Codex MCP tables without touching other tables", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    const head = `model = "gpt-5"\n\n[mcp_servers.keep]\ncommand = "keep"\n`;
    writeFileSync(
      file,
      `${head}\n[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs"]\n\n[mcp_servers.docs.env]\nTOKEN = "${SECRET}"\n`,
    );
    const servers = store.get("codex").mcp.servers;
    expect(servers.find((server) => server.name === "docs")).toEqual({
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["docs"],
      envKeys: ["TOKEN"],
      enabled: true,
    });
    expect(JSON.stringify(store.get("codex"))).not.toContain(SECRET);

    // 改命令，env 只给变量名（null）：沿用原值
    store.putMcp("codex", "docs", {
      transport: "stdio",
      command: "bunx",
      args: ["docs", "--fast"],
      env: { TOKEN: null },
    });
    expect(read(file)).toContain(head);
    expect(read(file)).toContain(`command = "bunx"`);
    expect(read(file)).toContain(`TOKEN = "${SECRET}"`);

    store.toggleMcp("codex", "docs", false);
    expect(store.get("codex").mcp.servers.find((server) => server.name === "docs")?.enabled).toBe(
      false,
    );
    store.toggleMcp("codex", "docs", true);
    expect(read(file)).not.toContain("enabled");

    // 换成远程：去掉 command/args/env 之外 stdio 专属的 cwd
    store.putMcp("codex", "remote", { transport: "http", url: "https://mcp.example.com" });
    expect(store.get("codex").mcp.servers.map((server) => server.name)).toEqual([
      "keep",
      "docs",
      "remote",
    ]);
    store.deleteMcp("codex", "docs");
    expect(read(file)).not.toContain("docs");
    expect(read(file)).not.toContain(SECRET);
    expect(read(file).startsWith(head)).toBe(true);
  });

  it("writes Claude MCP into ~/.claude.json mcpServers and cannot disable a single server", () => {
    const { home, store } = setup();
    const file = path.join(home, ".claude.json");
    writeFileSync(file, JSON.stringify({ numStartups: 3, mcpServers: {} }, null, 2));
    store.putMcp("claude", "chrome", { transport: "stdio", command: "npx", args: ["chrome"] });
    expect(JSON.parse(read(file))).toEqual({
      numStartups: 3,
      mcpServers: { chrome: { command: "npx", args: ["chrome"] } },
    });
    expect(store.get("claude").mcp.canToggle).toBe(false);
    expect(() => store.toggleMcp("claude", "chrome", false)).toThrow(
      expect.objectContaining({ code: "RUNTIME_CREDENTIALS_NOT_EDITABLE" }),
    );
    // 改名
    store.putMcp(
      "claude",
      "browser",
      { transport: "stdio", command: "npx", args: ["chrome"] },
      "chrome",
    );
    expect(Object.keys(JSON.parse(read(file)).mcpServers)).toEqual(["browser"]);
  });

  it("uses opencode's local/remote shape and enabled flag", () => {
    const { home, store } = setup();
    const dir = path.join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "opencode.json");
    writeFileSync(file, "{}\n");
    store.putMcp("opencode", "fs", { transport: "stdio", command: "npx", args: ["fs"] });
    store.toggleMcp("opencode", "fs", false);
    expect(JSON.parse(read(file))).toEqual({
      mcp: { fs: { type: "local", command: ["npx", "fs"], enabled: false } },
    });
  });

  it("disables Copilot MCP through settings.json disabledMcpServers and omp through enabled:false", () => {
    const { home, store } = setup();
    const copilot = path.join(home, ".copilot");
    mkdirSync(copilot);
    writeFileSync(path.join(copilot, "settings.json"), `{ "effortLevel": "high" }`);
    store.putMcp("copilot", "fs", { transport: "stdio", command: "npx", args: ["fs"] });
    expect(JSON.parse(read(path.join(copilot, "mcp-config.json")))).toEqual({
      mcpServers: { fs: { tools: ["*"], command: "npx", args: ["fs"], type: "local" } },
    });
    store.toggleMcp("copilot", "fs", false);
    expect(JSON.parse(read(path.join(copilot, "settings.json")))).toEqual({
      effortLevel: "high",
      disabledMcpServers: ["fs"],
    });
    expect(store.get("copilot").mcp.servers[0]?.enabled).toBe(false);

    const omp = path.join(home, ".omp", "agent");
    mkdirSync(omp, { recursive: true });
    writeFileSync(
      path.join(omp, "mcp.json"),
      JSON.stringify({ mcpServers: { a: { command: "a" } } }),
    );
    store.toggleMcp("omp", "a", false);
    expect(JSON.parse(read(path.join(omp, "mcp.json")))).toEqual({
      mcpServers: { a: { command: "a", enabled: false } },
      disabledServers: ["a"],
    });
  });

  it("refuses to touch an MCP file it can't parse", () => {
    const { codexHome, store } = setup();
    const file = path.join(codexHome, "config.toml");
    writeFileSync(file, `model = "a"\n[broken\n`);
    expect(store.get("codex").mcp.supported).toBe(false);
    expect(() => store.putMcp("codex", "x", { transport: "stdio", command: "x" })).toThrow(
      expect.objectContaining({ code: "RUNTIME_CREDENTIALS_UNREADABLE" }),
    );
    expect(read(file)).toBe(`model = "a"\n[broken\n`);
  });
});

describe("RuntimeConfigStore files", () => {
  it("creates the global prompt file and refuses stale or invalid raw writes", () => {
    const { claudeDir, codexHome, store } = setup();
    expect(store.get("claude").prompt).toMatchObject({
      path: "~/.claude/CLAUDE.md",
      exists: false,
    });
    store.writeFile("claude", "prompt", "# 我的习惯\n", null);
    expect(read(path.join(claudeDir, "CLAUDE.md"))).toBe("# 我的习惯\n");

    const file = path.join(codexHome, "config.toml");
    writeFileSync(file, `model = "a"\n`);
    const { hash } = store.readFile("codex", "config");
    expect(hash).toBe(contentHash(`model = "a"\n`));
    // TOML 语法错误不写
    expect(() => store.writeFile("codex", "config", "model = \n", hash)).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
    );
    // 打开之后被别人改过：不覆盖
    writeFileSync(file, `model = "b"\n`);
    expect(() => store.writeFile("codex", "config", `model = "c"\n`, hash)).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_CHANGED" }),
    );
    expect(read(file)).toBe(`model = "b"\n`);
    store.writeFile("codex", "config", `model = "c"\n`, contentHash(`model = "b"\n`));
    expect(read(file)).toBe(`model = "c"\n`);
    // 不在名单里的文件不让碰
    expect(() => store.readFile("codex", "../../etc/passwd")).toThrow(
      expect.objectContaining({ code: "RUNTIME_CONFIG_INVALID" }),
    );
  });
});

describe("runtime config routes", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("is local-owner only, does not log values, and returns raw files only via POST", async () => {
    const { codexHome, credentials } = setup();
    writeFileSync(
      path.join(codexHome, "config.toml"),
      `model = "a"\n[mcp_servers.x]\ncommand = "x"\n[mcp_servers.x.env]\nKEY = "${SECRET}"\n`,
    );
    const logs: string[] = [];
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: { level: "info", stream: { write: (line: string) => void logs.push(line) } },
      runtimeCredentials: credentials,
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe: async () => ({ installed: true, version: "1.0.0" }),
      },
    });
    close = () => app.close();
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };

    const config = await app.inject({
      method: "GET",
      url: "/api/local/runtime-config/codex",
      headers: owner,
    });
    expect(config.statusCode).toBe(200);
    expect(config.body).not.toContain(SECRET);
    expect(config.json().config.mcp.servers[0].envKeys).toEqual(["KEY"]);

    const raw = await app.inject({
      method: "POST",
      url: "/api/local/runtime-config/codex/files/config/read",
      headers: owner,
    });
    expect(raw.json().content).toContain(SECRET);
    expect(raw.headers["cache-control"]).toBe("no-store");

    const update = await app.inject({
      method: "PUT",
      url: "/api/local/runtime-config/codex/fields",
      headers: owner,
      payload: { values: { model: "gpt-secret-model" } },
    });
    expect(update.statusCode).toBe(200);
    const saveEffort = (expectedModel: string | null) =>
      app.inject({
        method: "PUT",
        url: "/api/local/runtime-config/codex/fields",
        headers: owner,
        payload: { values: { model_reasoning_effort: "high" }, expectedModel },
      });
    expect((await saveEffort(null)).statusCode).toBe(409);
    expect((await saveEffort("old-model")).statusCode).toBe(409);
    expect((await saveEffort("gpt-secret-model")).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/local/runtime-config/codex/fields",
          headers: owner,
          payload: { values: { model: null, model_reasoning_effort: null } },
        })
      ).statusCode,
    ).toBe(200);
    expect((await saveEffort("gpt-secret-model")).statusCode).toBe(409);
    expect((await saveEffort(null)).statusCode).toBe(200);
    const all = logs.join("\n");
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("gpt-secret-model");
    expect(all).toContain('"target":["model"]');

    for (const call of [
      { method: "GET" as const, url: "/api/local/runtime-config/codex" },
      { method: "POST" as const, url: "/api/local/runtime-config/codex/files/config/read" },
      {
        method: "PUT" as const,
        url: "/api/local/runtime-config/codex/fields",
        payload: { values: { model: "x" } },
      },
    ]) {
      const agent = await app.inject({ ...call, headers: { authorization: "Bearer join-token" } });
      expect(agent.statusCode).toBe(401);
      const other = await app.inject({ ...call, remoteAddress: "10.0.0.20" });
      expect(other.statusCode).toBe(403);
      expect(other.body).not.toContain(SECRET);
    }
  });

  it("checks Bee's MCP connections only when asked, through hive mcp status, and says why it couldn't", async () => {
    const { credentials } = setup();
    const outputs = [
      `${JSON.stringify({
        status: {
          servers: [
            { name: "docs", state: "connected", tools: 3 },
            { name: "notion", state: "needs-auth", tools: 0 },
          ],
          errors: ['mcp.json: server "old": legacy SSE transport is not supported'],
        },
      })}\n`,
      `${JSON.stringify({ error: "随包的 pi 里找不到 mcp 命令" })}\n`,
    ];
    const checkBeeMcp = vi.fn(async () => outputs.shift() ?? "not json");
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      runtimeCredentials: credentials,
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe: async () => ({ installed: true, version: "1.0.0" }),
        checkBeeMcp,
      },
    });
    close = () => app.close();
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };
    const config = await app.inject({
      method: "GET",
      url: "/api/local/runtime-config/bee",
      headers: owner,
    });
    expect(config.json().config.mcp).toMatchObject({ supported: true, canCheck: true });
    // 打开设置页不会去连：stdio 的服务会真的启动，要人点了才查
    expect(checkBeeMcp).not.toHaveBeenCalled();
    const check = () =>
      app.inject({
        method: "POST",
        url: "/api/local/runtime-config/bee/mcp/status",
        headers: owner,
      });
    const first = await check();
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toMatchObject({
      servers: [
        { name: "docs", state: "connected", tools: 3 },
        { name: "notion", state: "needs-auth", tools: 0 },
      ],
      errors: [expect.stringContaining("legacy SSE")],
      checkedAt: expect.any(Number),
    });
    const failed = await check();
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toContain("找不到 mcp 命令");
    expect((await check()).statusCode).toBe(502);
    // 别的运行时没有这个检查；Agent 的令牌、别的电脑都不行
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/runtime-config/codex/mcp/status",
          headers: owner,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/runtime-config/bee/mcp/status",
          headers: { authorization: "Bearer join-token" },
        })
      ).statusCode,
    ).toBe(401);
    expect(checkBeeMcp).toHaveBeenCalledTimes(3);
  });

  it("lists models for a runtime from its global config, caches them, and refetches after config changes", async () => {
    const { home, codexHome, credentials } = setup();
    writeFileSync(
      path.join(codexHome, "config.toml"),
      `model = "gpt-6.1-sol"\nmodel_provider = "gw"\n\n[model_providers.gw]\nbase_url = "https://gw.example.com"\nexperimental_bearer_token = "${SECRET}"\n`,
    );
    let calls = 0;
    const listModels = vi.fn(async (provider: string, context: { cwd?: string }) => {
      calls += 1;
      return {
        source: "runtime" as const,
        models: [{ id: `${provider}-model-${calls}`, isDefault: true }],
        efforts: [],
        ...(context.cwd ? {} : { error: "no cwd" }),
      };
    });
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      runtimeCredentials: credentials,
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe: async () => ({ installed: true, version: "1.0.0" }),
        listModels,
        home: () => home,
      },
    });
    close = () => app.close();
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };
    const models = async (query = "") =>
      (
        await app.inject({
          method: "GET",
          url: `/api/local/runtime-config/codex/models${query}`,
          headers: owner,
        })
      ).json() as { models: Array<{ id: string }>; error?: string };

    // Codex 按主目录拉（和 Agent 工作目录用不了时的回退同一份缓存）
    expect((await models()).models.map((model) => model.id)).toEqual(["codex-model-1"]);
    expect(listModels).toHaveBeenLastCalledWith("codex", { cwd: home });
    expect((await models()).models[0]!.id).toBe("codex-model-1");
    expect(await models()).toMatchObject({ configuredModel: "gpt-6.1-sol" });
    expect(listModels).toHaveBeenCalledTimes(1);
    expect((await models("?refresh=1")).models[0]!.id).toBe("codex-model-2");

    // 改了接口地址或 key、配置里的字段：下次按新配置重新拉
    const key = await app.inject({
      method: "PUT",
      url: "/api/local/runtime-credentials/codex",
      headers: owner,
      payload: { baseUrl: "https://other.example.com" },
    });
    expect(key.statusCode).toBe(200);
    expect((await models()).models[0]!.id).toBe("codex-model-3");
    const saved = await app.inject({
      method: "PUT",
      url: "/api/local/runtime-config/codex/fields",
      headers: owner,
      payload: { values: { model_provider: "openai" } },
    });
    expect(saved.statusCode).toBe(200);
    expect((await models()).models[0]!.id).toBe("codex-model-4");
    // 别的运行时的缓存不受影响；opencode 不按目录分
    await models();
    expect(listModels).toHaveBeenCalledTimes(4);
    const opencode = await app.inject({
      method: "GET",
      url: "/api/local/runtime-config/opencode/models",
      headers: owner,
    });
    expect(opencode.json()).toMatchObject({ error: "no cwd" });
    expect(listModels).toHaveBeenLastCalledWith("opencode", {});

    for (const url of [
      "/api/local/runtime-config/codex/models",
      "/api/local/runtime-config/nope/models",
    ]) {
      const agent = await app.inject({
        method: "GET",
        url,
        headers: { authorization: "Bearer join-token" },
      });
      expect(agent.statusCode).toBe(401);
      const other = await app.inject({ method: "GET", url, remoteAddress: "10.0.0.20" });
      expect(other.statusCode).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/runtime-config/nope/models",
          headers: owner,
        })
      ).statusCode,
    ).toBe(400);
    expect(listModels).toHaveBeenCalledTimes(5);

    const cleared = await app.inject({
      method: "PUT",
      url: "/api/local/runtime-config/codex/fields",
      headers: owner,
      payload: { values: { model: null } },
    });
    expect(cleared.statusCode).toBe(200);
    expect(await models()).toMatchObject({ configuredModel: null });
    expect(listModels).toHaveBeenCalledTimes(6);
  });
});

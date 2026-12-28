import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCliEffort } from "@superhive/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  readClaudeEffort,
  readCliEffort,
  readCodexEffort,
  readCopilotEffort,
  readOmpEffort,
  readPiCliEffort,
} from "./cli-effort.js";

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function sandbox() {
  const root = mkdtempSync(path.join(tmpdir(), "hive-cli-effort-"));
  roots.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const managed = path.join(root, "managed");
  const system = path.join(root, "etc-codex");
  for (const dir of [home, cwd, managed, system]) mkdirSync(dir, { recursive: true });
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  };
  return { root, home, cwd, managed, system, write };
}

describe("Claude Code", () => {
  it("只取强度相关的值：密钥、接口地址不出现在结果里", () => {
    const box = sandbox();
    box.write(path.join(box.home, ".claude", "settings.json"), {
      effortLevel: "xhigh",
      model: "claude-opus-5-5[1M]",
      env: {
        ANTHROPIC_AUTH_TOKEN: "sk-secret-value",
        ANTHROPIC_BASE_URL: "https://gateway.example.com",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-fable-5-cc[1M]",
      },
      apiKeyHelper: "print-key",
    });
    const config = readClaudeEffort({ home: box.home, env: {}, claudeManagedDir: box.managed });
    const text = JSON.stringify(config);
    expect(text).not.toContain("sk-secret-value");
    expect(text).not.toContain("gateway.example.com");
    expect(text).not.toContain("print-key");
    expect(config).toEqual({
      layers: [{ source: "~/.claude/settings.json", kind: "file", effort: "xhigh", legacy: true }],
      defaultModel: "claude-opus-5-5[1M]",
      aliases: {
        opus: "claude-opus-5-5",
        sonnet: "claude-fable-5-cc[1M]",
        haiku: "claude-haiku-5-5",
        fable: "claude-fable-5-2",
      },
      fallback: "claude",
    });
    // rd 这台机器的情况：Opus 5.5 不认用户配置里的旧写法
    expect(resolveCliEffort(config, "")).toMatchObject({ from: "default", effort: "medium" });
    expect(resolveCliEffort(config, "sonnet")).toMatchObject({ from: "layer", effort: "xhigh" });
  });

  it("各层从高到低：环境变量、托管（drop-in 字母序靠后的优先）、local、项目、用户", () => {
    const box = sandbox();
    box.write(path.join(box.home, ".claude", "settings.json"), { effortLevel: "low" });
    box.write(path.join(box.cwd, ".claude", "settings.json"), { effortLevel: "medium" });
    box.write(path.join(box.cwd, ".claude", "settings.local.json"), {
      modelSettings: { "claude-opus-5-5": { effortLevel: "high" } },
    });
    box.write(path.join(box.managed, "managed-settings.json"), { maxEffortLevel: "xhigh" });
    box.write(path.join(box.managed, "managed-settings.d", "10-a.json"), { effortLevel: "low" });
    box.write(path.join(box.managed, "managed-settings.d", "20-b.json"), { effortLevel: "xhigh" });
    box.write(path.join(box.managed, "managed-settings.d", ".hidden.json"), { effortLevel: "low" });
    const options = { home: box.home, cwd: box.cwd, claudeManagedDir: box.managed };
    const config = readClaudeEffort({ ...options, env: {} });
    expect(config.layers.map((layer) => path.basename(layer.source))).toEqual([
      "20-b.json",
      "10-a.json",
      "managed-settings.json",
      "settings.local.json",
      "settings.json",
      "settings.json",
    ]);
    expect(config.layers[3]).toMatchObject({ models: { "claude-opus-5-5": "high" } });
    expect(config.layers[4]!.legacy).toBeUndefined();
    expect(config.layers[5]!.legacy).toBe(true);
    expect(resolveCliEffort(config, "claude-opus-5-5")).toMatchObject({
      effort: "xhigh",
      source: path.join(box.managed, "managed-settings.d", "20-b.json"),
    });
    // 环境变量最优先；settings 的 env 块盖过 Server 的环境变量
    const withEnv = readClaudeEffort({ ...options, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } });
    expect(withEnv.layers[0]).toEqual({
      source: "CLAUDE_CODE_EFFORT_LEVEL",
      kind: "env",
      effort: "low",
    });
    box.write(path.join(box.cwd, ".claude", "settings.json"), {
      effortLevel: "medium",
      env: { CLAUDE_CODE_EFFORT_LEVEL: "unset" },
    });
    expect(
      readClaudeEffort({ ...options, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } }).layers[0],
    ).toEqual({
      source: `${path.join(box.cwd, ".claude", "settings.json")} → env.CLAUDE_CODE_EFFORT_LEVEL`,
      kind: "env",
      effort: "auto",
    });
  });

  it("CLAUDE_CONFIG_DIR 换了用户配置的位置；settings 里写 max、乱写的档位按没设算", () => {
    const box = sandbox();
    const dir = path.join(box.root, "claude-alt");
    box.write(path.join(dir, "settings.json"), {
      effortLevel: "max",
      modelSettings: { "claude-opus-5-5": { effortLevel: "huge", maxEffortLevel: "max" } },
    });
    box.write(path.join(box.home, ".claude", "settings.json"), { effortLevel: "xhigh" });
    const config = readClaudeEffort({
      home: box.home,
      env: { CLAUDE_CONFIG_DIR: dir },
      claudeManagedDir: box.managed,
    });
    expect(config.layers).toEqual([
      {
        source: path.join(dir, "settings.json"),
        kind: "file",
        capModels: { "claude-opus-5-5": "max" },
      },
    ]);
    expect(resolveCliEffort(config, "claude-opus-5")).toMatchObject({
      from: "default",
      effort: "high",
    });
  });

  it("文件不存在：没有这一层；格式坏了：记进 problems，按没设算", () => {
    const box = sandbox();
    const empty = readClaudeEffort({ home: box.home, env: {}, claudeManagedDir: box.managed });
    expect(empty).toEqual({
      layers: [],
      aliases: expect.any(Object),
      fallback: "claude",
    });
    box.write(path.join(box.home, ".claude", "settings.json"), "{ effortLevel: ");
    const broken = readClaudeEffort({ home: box.home, env: {}, claudeManagedDir: box.managed });
    expect(broken.layers).toEqual([]);
    expect(broken.problems).toEqual(["~/.claude/settings.json"]);
    // 没有默认模型：按 Claude Code 的模型默认档也说不准是哪个模型
    expect(resolveCliEffort(broken, "")).toEqual({ from: "unknown" });
  });

  it("默认模型：ANTHROPIC_MODEL > 文件里的 model > ANTHROPIC_DEFAULT_MODEL", () => {
    const box = sandbox();
    const base = { home: box.home, claudeManagedDir: box.managed };
    box.write(path.join(box.home, ".claude", "settings.json"), { model: "claude-opus-5" });
    expect(readClaudeEffort({ ...base, env: { ANTHROPIC_MODEL: "sonnet" } }).defaultModel).toBe(
      "sonnet",
    );
    expect(
      readClaudeEffort({ ...base, env: { ANTHROPIC_DEFAULT_MODEL: "haiku" } }).defaultModel,
    ).toBe("claude-opus-5");
    box.write(path.join(box.home, ".claude", "settings.json"), {});
    expect(
      readClaudeEffort({ ...base, env: { ANTHROPIC_DEFAULT_MODEL: "haiku" } }).defaultModel,
    ).toBe("haiku");
  });
});

describe("Codex", () => {
  it("用户配置；CODEX_HOME 换位置；没配就交给模型默认档", () => {
    const box = sandbox();
    box.write(
      path.join(box.home, ".codex", "config.toml"),
      'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\n[model_providers.x]\nexperimental_bearer_token = "sk-codex-secret"\n',
    );
    const config = readCodexEffort({ home: box.home, env: {}, codexSystemDir: box.system });
    expect(JSON.stringify(config)).not.toContain("sk-codex-secret");
    expect(config).toEqual({
      layers: [{ source: "~/.codex/config.toml", kind: "file", effort: "xhigh" }],
      defaultModel: "gpt-6.1-sol",
      fallback: "model",
    });
    const other = path.join(box.root, "codex-kimi");
    box.write(path.join(other, "config.toml"), 'model = "kimi-k3"\n');
    const kimi = readCodexEffort({
      home: box.home,
      env: { CODEX_HOME: other },
      codexSystemDir: box.system,
    });
    expect(kimi.layers).toEqual([]);
    expect(resolveCliEffort(kimi, "", { modelDefault: "medium" })).toMatchObject({
      from: "default",
      effort: "medium",
      model: "kimi-k3",
    });
    expect(resolveCliEffort(kimi, "")).toEqual({ from: "unknown", model: "kimi-k3" });
  });

  it("优先级：托管 > 项目（受信任才算，靠近工作目录的优先）> 用户 > 系统；旧版 profile 最优先", () => {
    const box = sandbox();
    const sub = path.join(box.cwd, "packages", "app");
    mkdirSync(path.join(box.cwd, ".git"), { recursive: true });
    box.write(path.join(box.system, "config.toml"), 'model_reasoning_effort = "minimal"\n');
    box.write(path.join(box.cwd, ".codex", "config.toml"), 'model_reasoning_effort = "low"\n');
    box.write(path.join(sub, ".codex", "config.toml"), 'model_reasoning_effort = "medium"\n');
    const user = (trusted: boolean, extra = "") =>
      box.write(
        path.join(box.home, ".codex", "config.toml"),
        `model_reasoning_effort = "high"\n${extra}${trusted ? `[projects."${box.cwd}"]\ntrust_level = "trusted"\n` : ""}`,
      );
    const read = () =>
      readCodexEffort({ home: box.home, cwd: sub, env: {}, codexSystemDir: box.system });
    user(false);
    expect(read().layers.map((layer) => layer.effort)).toEqual(["high", "minimal"]);
    user(true);
    expect(read().layers.map((layer) => layer.effort)).toEqual([
      "medium",
      "low",
      "high",
      "minimal",
    ]);
    box.write(path.join(box.system, "managed_config.toml"), 'model_reasoning_effort = "xhigh"\n');
    expect(resolveCliEffort(read(), "")).toMatchObject({
      effort: "xhigh",
      source: path.join(box.system, "managed_config.toml"),
    });
    user(true, 'profile = "deep"\n[profiles.deep]\nmodel_reasoning_effort = "max"\n');
    expect(resolveCliEffort(read(), "")).toMatchObject({
      effort: "max",
      source: "~/.codex/config.toml [profiles.deep]",
    });
  });

  it("resolves the same model as the Codex list in trusted projects, subdirectories and worktrees", () => {
    const box = sandbox();
    const sub = path.join(box.cwd, "apps", "web");
    const tree = path.join(box.root, "task");
    mkdirSync(path.join(box.cwd, ".git"));
    box.write(
      path.join(tree, ".git"),
      `gitdir: ${path.join(box.cwd, ".git", "worktrees", "task")}\n`,
    );
    const config = (dir: string, model: string) =>
      box.write(path.join(dir, ".codex", "config.toml"), `model = "${model}"\n`);
    config(box.home, "astra");
    config(box.cwd, "gpt-5.5");
    config(sub, "web-model");
    config(tree, "task-model");
    const read = (cwd: string) =>
      readCodexEffort({ home: box.home, cwd, env: {}, codexSystemDir: box.system }).defaultModel;
    expect(read(box.cwd)).toBe("astra");
    const trust = `[projects.${JSON.stringify(box.cwd)}]\ntrust_level = "trusted"\n`;
    const user = path.join(box.home, ".codex", "config.toml");
    box.write(user, 'model = "astra"\n' + trust);
    expect(read(box.cwd)).toBe("gpt-5.5");
    expect(read(sub)).toBe("web-model");
    expect(read(tree)).toBe("task-model");
    // 子目录单独标明不信任时，忽略这一层，仍然使用受信任的仓库配置。
    box.write(user, trust + `[projects.${JSON.stringify(sub)}]\ntrust_level = "untrusted"\n`);
    expect(read(sub)).toBe("gpt-5.5");
    // 仅信任子目录不代表也信任上级的配置。
    box.write(
      user,
      `model = "astra"\n[projects.${JSON.stringify(sub)}]\ntrust_level = "trusted"\n`,
    );
    box.write(path.join(sub, ".codex", "config.toml"), 'model_reasoning_effort = "high"\n');
    expect(read(sub)).toBe("astra");
    box.write(path.join(box.system, "managed_config.toml"), 'model = "managed"\n');
    expect(read(sub)).toBe("managed");
    box.write(user, 'profile = "custom"\n[profiles.custom]\nmodel = "custom-model"\n' + trust);
    expect(read(sub)).toBe("custom-model");
  });

  it.each(["123", "false", '["astra"]', '{ name = "astra" }'])(
    "reports non-string Codex model %s only in the effective configuration",
    (value) => {
      const box = sandbox();
      const user = path.join(box.home, ".codex", "config.toml");
      const project = path.join(box.cwd, ".codex", "config.toml");
      const trust = `[projects.${JSON.stringify(box.cwd)}]\ntrust_level = "trusted"\n`;
      const read = () =>
        readCodexEffort({ home: box.home, env: {}, cwd: box.cwd, codexSystemDir: box.system });
      const invalid = `model = ${value}\n`;
      box.write(user, 'model = "global"\n');
      box.write(project, invalid);
      expect(read().defaultModel).toBe("global");
      expect(read().problems).toBeUndefined();
      box.write(user, 'model = "global"\n' + trust);
      expect(read().problems).toEqual([project]);
      expect(read().defaultModel).toBeUndefined();
      box.write(project, 'model = "verified"\n');
      box.write(user, invalid + trust);
      expect(read().defaultModel).toBe("verified");
      expect(read().problems).toBeUndefined();
      box.write(user, invalid);
      expect(read().problems).toEqual(["~/.codex/config.toml"]);
    },
  );

  it("checks Codex profile model fields but ignores unrelated tables", () => {
    const box = sandbox();
    const user = path.join(box.home, ".codex", "config.toml");
    const read = () => readCodexEffort({ home: box.home, env: {}, codexSystemDir: box.system });
    box.write(user, 'model = "global"\n[custom]\nmodel = 1\n');
    expect(read().problems).toBeUndefined();
    for (const active of ["", 'profile = "bad"\n']) {
      box.write(user, active + 'model = "global"\n[profiles.bad]\nmodel = [1]\n');
      expect(read().problems).toEqual(["~/.codex/config.toml"]);
    }
  });

  it("TOML 坏了：记进 problems", () => {
    const box = sandbox();
    box.write(path.join(box.home, ".codex", "config.toml"), "model_reasoning_effort = ");
    const config = readCodexEffort({ home: box.home, env: {}, codexSystemDir: box.system });
    expect(config).toEqual({ layers: [], fallback: "model", problems: ["~/.codex/config.toml"] });
  });
});

describe("其它运行时", () => {
  it("Copilot：local > 仓库（要目录受信任）> 用户", () => {
    const box = sandbox();
    box.write(path.join(box.home, ".copilot", "settings.json"), {
      effortLevel: "high",
      model: "gpt-5.3-codex",
    });
    expect(readCopilotEffort({ home: box.home, cwd: box.cwd, env: {} })).toEqual({
      layers: [{ source: "~/.copilot/settings.json", kind: "file", effort: "high" }],
      defaultModel: "gpt-5.3-codex",
      fallback: "unknown",
    });
    box.write(path.join(box.cwd, ".github", "copilot", "settings.json"), { effortLevel: "low" });
    const config = readCopilotEffort({ home: box.home, cwd: box.cwd, env: {} });
    expect(resolveCliEffort(config, "")).toMatchObject({
      effort: "low",
      condition: "trusted",
    });
  });

  it("omp：默认模型末尾的档位只对这个模型，其次 defaultThinkingLevel", () => {
    const box = sandbox();
    box.write(
      path.join(box.home, ".omp", "agent", "config.yml"),
      "modelRoles:\n  default: zhipu-coding-plan/glm-5.3:max\ndefaultThinkingLevel: medium\n",
    );
    const config = readOmpEffort({ home: box.home, env: {} });
    expect(resolveCliEffort(config, "")).toMatchObject({
      effort: "max",
      model: "zhipu-coding-plan/glm-5.3",
    });
    expect(resolveCliEffort(config, "zhipu-coding-plan/glm-5.4")).toMatchObject({
      effort: "medium",
    });
  });

  it("你自己装的 pi：~/.pi/agent/settings.json 的 defaultThinkingLevel 和默认模型；PI_CODING_AGENT_DIR 换位置", () => {
    const box = sandbox();
    box.write(path.join(box.home, ".pi", "agent", "settings.json"), {
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-5-5",
      defaultThinkingLevel: "high",
    });
    const config = readCliEffort("picli", { home: box.home, env: {} });
    expect(resolveCliEffort(config, "")).toMatchObject({
      effort: "high",
      model: "anthropic/claude-sonnet-5-5",
    });
    expect(config?.layers[0]?.source).toContain("defaultThinkingLevel");
    // 换了目录就读那里的；~ 展开成 home
    box.write(path.join(box.home, "pi-elsewhere", "settings.json"), {
      defaultThinkingLevel: "off",
    });
    const moved = readPiCliEffort({
      home: box.home,
      env: { PI_CODING_AGENT_DIR: "~/pi-elsewhere" },
    });
    expect(moved.layers.map((layer) => layer.effort)).toEqual(["off"]);
    expect(moved.defaultModel).toBeUndefined();
    // 没有配置文件：什么层都没有；内置 Bee 的目录不读
    box.write(path.join(box.home, ".superhive", "bee", "settings.json"), {
      defaultThinkingLevel: "max",
    });
    expect(readPiCliEffort({ home: path.join(box.root, "nobody"), env: {} })).toEqual({
      layers: [],
      fallback: "unknown",
    });
  });

  it("不支持按 Agent 调强度的运行时不读；读不到配置时什么层都没有", () => {
    const box = sandbox();
    expect(readCliEffort("opencode", { home: box.home })).toBeUndefined();
    const omp = readCliEffort("omp", { home: box.home, env: {} });
    expect(omp).toEqual({ layers: [], fallback: "unknown" });
    expect(resolveCliEffort(omp, "")).toEqual({ from: "unknown" });
  });
});

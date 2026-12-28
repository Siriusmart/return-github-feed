import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  canonicalClaudeModel,
  claudeEffortCap,
  claudeEnvEffort,
  claudeSettingsEffort,
  type CliEffortConfig,
  type CliEffortLayer,
} from "@superhive/protocol";
import { parseJsonc, parseToml, parseYaml } from "./config-edit.js";

/**
 * 没给 Agent 指定思考强度时，它的 CLI 自己会用哪一档：只读 CLI 的配置文件，按 CLI 自己的优先级排成几层，
 * 交给网页按所选模型算（规则见 @superhive/protocol 的 cli-effort.ts）。
 *
 * 只读、只取跟强度有关的值：档位、按模型的档位、档位上限、模型别名指向的模型名；配置里的密钥、接口地址等
 * 一概不碰、不返回。每次现读（几个小文件），不跟模型列表一起缓存：改完配置重新打开就能看到。
 *
 * 本机 Agent 继承 Server 的环境变量、在自己的工作目录里跑 CLI（Hive 不传 --effort、--profile、强度相关的 -c），
 * 所以按 Server 的环境变量和 Agent 的工作目录读：
 * - Claude Code（code.claude.com/docs：settings 优先级、model-config「Adjust effort level」、settings-reference）：
 *   CLAUDE_CODE_EFFORT_LEVEL（settings 的 env 块盖过 shell，高优先级的文件优先）> 托管配置
 *   （managed-settings.d/*.json 按字母序后面的优先，再到 managed-settings.json）> 工作目录 .claude/settings.local.json
 *   > .claude/settings.json > $CLAUDE_CONFIG_DIR/settings.json（默认 ~/.claude）。每层取 modelSettings 里按模型的
 *   effortLevel / maxEffortLevel 和顶层的 effortLevel / maxEffortLevel；用户配置的顶层 effortLevel 标成旧写法。
 *   读不到的托管来源（claude.ai 下发、MDM 描述文件、Windows 注册表）不算。
 * - Codex（openai/codex rust-v0.172.0 codex-rs/config/src/loader）：managed_config.toml > 工作目录到项目根各层
 *   .codex/config.toml（项目受信任才读）> $CODEX_HOME/config.toml（默认 ~/.codex）> /etc/codex/config.toml 的
 *   model_reasoning_effort；旧版 profile = "x" 选中的 [profiles.x] 最优先（0.172 起不再支持这种写法）。没配就是模型默认档。
 * - Copilot CLI（docs.github.com：Copilot CLI 配置目录参考「Configuration file settings」）：
 *   .github/copilot/settings.local.json > .github/copilot/settings.json（目录受信任才生效）
 *   > $COPILOT_HOME/settings.json（默认 ~/.copilot）的 effortLevel；没配是模型自己的默认档，读不到是哪一档。
 * - omp：config.yml 里 modelRoles.default 末尾的「:档位」（只对这个默认模型）> defaultThinkingLevel。
 * - picli（用户自己装的 pi）：$PI_CODING_AGENT_DIR（默认 ~/.pi/agent）/settings.json 的 defaultThinkingLevel，
 *   默认模型是 defaultProvider/defaultModel。项目里的 .pi/settings.json 要项目受信任才生效，读不出信没信，不算。
 * 其它运行时不支持按 Agent 调强度，不读。
 */

export type CliEffortOptions = {
  /** Agent 的工作目录（项目级配置） */
  cwd?: string | undefined;
  /** Server 的环境变量（Agent 继承它）；默认 process.env */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Claude Code 托管配置所在目录；默认按系统的固定位置 */
  claudeManagedDir?: string;
  /** Codex 系统级配置目录；默认 /etc/codex（Windows 没有） */
  codexSystemDir?: string;
};

type Json = Record<string, unknown>;

function record(raw: unknown): Json | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Json) : undefined;
}

function str(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** 读文件：不存在是 undefined；读到了交给 parse，解析失败记进 problems */
class Reader {
  readonly problems: string[] = [];
  constructor(
    readonly home: string,
    private readonly reportReadErrors = false,
  ) {}

  display(file: string): string {
    return file.startsWith(this.home + path.sep) ? `~${file.slice(this.home.length)}` : file;
  }

  problem(file: string) {
    const source = this.display(file);
    if (this.problems.length < 10 && !this.problems.includes(source)) this.problems.push(source);
  }

  read(file: string, parse: (text: string) => unknown): Json | undefined {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      // Codex 用这次读取的结果校验默认模型。文件不存在才是没有该配置层。
      if (this.reportReadErrors && (error as NodeJS.ErrnoException).code !== "ENOENT")
        this.problem(file);
      return undefined;
    }
    const data = record(parse(text));
    if (!data) this.problem(file);
    return data;
  }
}

function claudeManagedDir(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

const CLAUDE_ALIASES = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
} as const;

/** 没改过别名时 Anthropic 接口上的指向（code.claude.com/docs/en/model-config「Model aliases」） */
const CLAUDE_ALIAS_DEFAULTS: Record<keyof typeof CLAUDE_ALIASES, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

/** modelSettings 里一个字段：{ 规范化后的模型名: 值 } */
function perModel(
  settings: Json,
  field: string,
  pick: (raw: unknown) => string | undefined,
): Record<string, string> | undefined {
  const models = record(settings.modelSettings);
  if (!models) return undefined;
  const out: Record<string, string> = {};
  for (const [model, entry] of Object.entries(models)) {
    const value = pick(record(entry)?.[field]);
    if (value && model.length <= 200) out[canonicalClaudeModel(model)] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function claudeLayer(source: string, settings: Json, legacy: boolean): CliEffortLayer {
  const effort = claudeSettingsEffort(settings.effortLevel);
  const models = perModel(settings, "effortLevel", claudeSettingsEffort);
  const cap = claudeEffortCap(settings.maxEffortLevel);
  // 按模型写 max 表示这个模型免掉这一层的上限：留着，算的时候它盖过顶层的上限
  const capModels = perModel(settings, "maxEffortLevel", (raw) =>
    str(raw)?.toLowerCase() === "max" ? "max" : claudeEffortCap(raw),
  );
  return {
    source,
    kind: "file",
    ...(effort ? { effort } : {}),
    ...(models ? { models } : {}),
    ...(effort && legacy ? { legacy: true } : {}),
    ...(cap ? { cap } : {}),
    ...(capModels ? { capModels } : {}),
  };
}

export function readClaudeEffort(options: CliEffortOptions = {}): CliEffortConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const reader = new Reader(home);
  const managedDir =
    options.claudeManagedDir ?? claudeManagedDir(options.platform ?? process.platform);
  const configDir = str(env.CLAUDE_CONFIG_DIR) ?? path.join(home, ".claude");

  // 从高到低：托管（drop-in 按字母序后面的优先）、local、项目、用户
  const files: Array<{ file: string; legacy: boolean }> = [];
  let dropIns: string[] = [];
  try {
    dropIns = readdirSync(path.join(managedDir, "managed-settings.d"))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .reverse();
  } catch {
    // 没有这个目录
  }
  for (const name of dropIns)
    files.push({ file: path.join(managedDir, "managed-settings.d", name), legacy: false });
  files.push({ file: path.join(managedDir, "managed-settings.json"), legacy: false });
  if (options.cwd) {
    files.push({ file: path.join(options.cwd, ".claude", "settings.local.json"), legacy: false });
    files.push({ file: path.join(options.cwd, ".claude", "settings.json"), legacy: false });
  }
  files.push({ file: path.join(configDir, "settings.json"), legacy: true });

  const loaded = files.flatMap(({ file, legacy }) => {
    const settings = reader.read(file, (text) => parseJsonc(text));
    return settings ? [{ source: reader.display(file), settings, legacy }] : [];
  });

  // 环境变量：最高优先级的文件 env 块里有就用它（空串表示取消 shell 里设的），否则用 Server 的环境变量
  const envValue = (name: string): { value: string; source: string } | undefined => {
    for (const { source, settings } of loaded) {
      const block = record(settings.env);
      if (block && Object.hasOwn(block, name)) {
        const value = str(block[name]);
        return value ? { value, source: `${source} → env.${name}` } : undefined;
      }
    }
    const value = str(env[name]);
    return value ? { value, source: name } : undefined;
  };

  const layers: CliEffortLayer[] = [];
  const level = envValue("CLAUDE_CODE_EFFORT_LEVEL");
  const envEffort = level ? claudeEnvEffort(level.value) : undefined;
  if (level && envEffort) layers.push({ source: level.source, kind: "env", effort: envEffort });
  for (const { source, settings, legacy } of loaded) {
    const layer = claudeLayer(source, settings, legacy);
    if (layer.effort || layer.models || layer.cap || layer.capModels) layers.push(layer);
  }

  const aliases: Record<string, string> = {};
  for (const [alias, name] of Object.entries(CLAUDE_ALIASES) as Array<
    [keyof typeof CLAUDE_ALIASES, string]
  >) {
    aliases[alias] = envValue(name)?.value.slice(0, 200) ?? CLAUDE_ALIAS_DEFAULTS[alias];
  }
  // 没选模型时：ANTHROPIC_MODEL > 最高优先级文件里的 model > ANTHROPIC_DEFAULT_MODEL；都没有是账号默认，不知道是哪个
  const defaultModel =
    envValue("ANTHROPIC_MODEL")?.value ??
    loaded.map(({ settings }) => str(settings.model)).find(Boolean) ??
    envValue("ANTHROPIC_DEFAULT_MODEL")?.value;
  return {
    layers,
    ...(defaultModel && defaultModel !== "default"
      ? { defaultModel: defaultModel.slice(0, 200) }
      : {}),
    aliases,
    fallback: "claude",
    ...(reader.problems.length ? { problems: reader.problems } : {}),
  };
}

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 从工作目录向上找项目根（有 .git 的目录） */
function projectRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** git worktree 的主仓库目录（.git 是文件、写着 gitdir: <主仓库>/.git/worktrees/<名字>） */
function mainRepoRoot(root: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(root, ".git"), "utf8");
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return undefined;
  const gitdir = path.resolve(root, match[1]!.trim());
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const index = gitdir.lastIndexOf(marker);
  return index >= 0 ? gitdir.slice(0, index) : undefined;
}

function codexEffort(raw: unknown): string | undefined {
  const value = str(raw)?.toLowerCase();
  return value && /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : undefined;
}

export function readCodexEffort(options: CliEffortOptions = {}): CliEffortConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const reader = new Reader(home, true);
  const codexHome = str(env.CODEX_HOME) ?? path.join(home, ".codex");
  const platform = options.platform ?? process.platform;
  const systemDir = options.codexSystemDir ?? (platform === "win32" ? "" : "/etc/codex");
  const parse = (text: string) => parseToml(text);

  const userFile = path.join(codexHome, "config.toml");
  const user = reader.read(userFile, parse);
  const system = systemDir ? reader.read(path.join(systemDir, "config.toml"), parse) : undefined;
  const managedFile = systemDir ? path.join(systemDir, "managed_config.toml") : undefined;
  const managed = managedFile ? reader.read(managedFile, parse) : undefined;

  // 项目里的 .codex/config.toml：项目受信任才读，越靠近工作目录越优先
  const projects: Array<{ file: string; config: Json }> = [];
  if (options.cwd) {
    const dir = path.resolve(options.cwd);
    const root = projectRoot(dir);
    const table = record(user?.projects);
    const trust = (at: string | undefined) => at && record(table?.[at])?.trust_level;
    // 与 Bridge 的 codex-models 一致，每层先看该目录的明确设置，再看仓库及所属主仓库。
    const repoTrust = trust(root) ?? (root && trust(mainRepoRoot(root)));
    for (let at = dir; ; at = path.dirname(at)) {
      if ((trust(at) ?? repoTrust) === "trusted") {
        const file = path.join(at, ".codex", "config.toml");
        if (path.resolve(file) !== path.resolve(userFile)) {
          const config = reader.read(file, parse);
          if (config) projects.push({ file, config });
        }
      }
      if (!root || at === root || path.dirname(at) === at) break;
    }
  }

  // 从高到低
  const stack: Array<{ file: string; config: Json }> = [
    ...(managed && managedFile ? [{ file: managedFile, config: managed }] : []),
    ...projects,
    ...(user ? [{ file: userFile, config: user }] : []),
    ...(system && systemDir ? [{ file: path.join(systemDir, "config.toml"), config: system }] : []),
  ];
  const layers: CliEffortLayer[] = [];
  // 可信项目的 model 与 model_reasoning_effort 都按同一组配置层解析。
  // 旧版 profile = "x" 覆盖顶层设置，项目配置里的 profile、profiles 不算。
  const nonProject = stack.filter((entry) => !projects.includes(entry));
  const profileName = nonProject.map(({ config }) => str(config.profile)).find(Boolean);
  // Codex 先合并同名配置，再校验 model 的类型（包括未选中的 profile）。
  // 非字符串不代表没有指定模型，不能跳过它继续向下找默认值。
  const modelAt = (file: string, value: unknown) => {
    if (typeof value !== "string") reader.problem(file);
    return str(value);
  };
  const profileModels = new Map<string, string | undefined>();
  for (const { file, config } of nonProject) {
    const profiles = record(config.profiles);
    for (const [name, entry] of Object.entries(profiles ?? {})) {
      const value = record(entry)?.model;
      if (value !== undefined && !profileModels.has(name))
        profileModels.set(name, modelAt(file, value));
    }
    if (profileName && !layers.length) {
      const effort = codexEffort(record(profiles?.[profileName])?.model_reasoning_effort);
      if (effort)
        layers.push({
          source: `${reader.display(file)} [profiles.${profileName}]`,
          kind: "file",
          effort,
        });
    }
  }
  for (const { file, config } of stack) {
    const effort = codexEffort(config.model_reasoning_effort);
    if (effort) layers.push({ source: reader.display(file), kind: "file", effort });
  }
  const direct = stack.find(({ config }) => config.model !== undefined);
  const base = direct && modelAt(direct.file, direct.config.model);
  const model = (profileName && profileModels.get(profileName)) ?? base;
  return {
    layers,
    ...(model ? { defaultModel: model.slice(0, 200) } : {}),
    fallback: "model",
    ...(reader.problems.length ? { problems: reader.problems } : {}),
  };
}

export function readCopilotEffort(options: CliEffortOptions = {}): CliEffortConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const reader = new Reader(home);
  const parse = (text: string) => parseJsonc(text);
  const layers: CliEffortLayer[] = [];
  const effortOf = (settings: Json | undefined) => codexEffort(settings?.effortLevel);
  if (options.cwd) {
    const root = projectRoot(path.resolve(options.cwd)) ?? path.resolve(options.cwd);
    for (const name of ["settings.local.json", "settings.json"]) {
      const file = path.join(root, ".github", "copilot", name);
      const effort = effortOf(reader.read(file, parse));
      if (effort)
        layers.push({
          source: reader.display(file),
          kind: "file",
          effort,
          condition: "trusted",
        });
    }
  }
  const userFile = path.join(str(env.COPILOT_HOME) ?? path.join(home, ".copilot"), "settings.json");
  const user = reader.read(userFile, parse);
  const effort = effortOf(user);
  if (effort) layers.push({ source: reader.display(userFile), kind: "file", effort });
  const model = str(user?.model);
  return {
    layers,
    ...(model ? { defaultModel: model.slice(0, 200) } : {}),
    fallback: "unknown",
    ...(reader.problems.length ? { problems: reader.problems } : {}),
  };
}

export function readOmpEffort(options: CliEffortOptions = {}): CliEffortConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const reader = new Reader(home);
  // 与 RuntimeCredentialStore.ompAgentDir 一致
  const root = path.join(home, str(env.PI_CONFIG_DIR) ?? ".omp");
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE ?? "").trim();
  const dir =
    profile && profile !== "default"
      ? path.join(root, "profiles", profile, "agent")
      : (str(env.PI_CODING_AGENT_DIR) ?? path.join(root, "agent"));
  const file = path.join(dir, "config.yml");
  const config = reader.read(file, (text) => parseYaml(text));
  const source = reader.display(file);
  const layers: CliEffortLayer[] = [];
  const role = str(record(config?.modelRoles)?.default);
  const match = role ? /^(.+):([a-z]+)$/i.exec(role) : null;
  const defaultModel = match ? match[1]! : role;
  if (match) {
    layers.push({
      source: `${source} → modelRoles.default`,
      kind: "file",
      models: { [canonicalClaudeModel(match[1]!)]: match[2]!.toLowerCase() },
    });
  }
  const level = codexEffort(config?.defaultThinkingLevel);
  if (level)
    layers.push({ source: `${source} → defaultThinkingLevel`, kind: "file", effort: level });
  return {
    layers,
    ...(defaultModel ? { defaultModel: defaultModel.slice(0, 200) } : {}),
    fallback: "unknown",
    ...(reader.problems.length ? { problems: reader.problems } : {}),
  };
}

export function readPiCliEffort(options: CliEffortOptions = {}): CliEffortConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const reader = new Reader(home);
  const configured = str(env.PI_CODING_AGENT_DIR);
  const dir = configured
    ? path.resolve(configured.replace(/^~(?=$|[/\\])/, home))
    : path.join(home, ".pi", "agent");
  const file = path.join(dir, "settings.json");
  const settings = reader.read(file, (text) => parseJsonc(text));
  const source = reader.display(file);
  const layers: CliEffortLayer[] = [];
  const level = codexEffort(settings?.defaultThinkingLevel);
  if (level)
    layers.push({ source: `${source} → defaultThinkingLevel`, kind: "file", effort: level });
  const provider = str(settings?.defaultProvider);
  const model = str(settings?.defaultModel);
  const defaultModel = model ? (provider ? `${provider}/${model}` : model) : undefined;
  return {
    layers,
    ...(defaultModel ? { defaultModel: defaultModel.slice(0, 200) } : {}),
    fallback: "unknown",
    ...(reader.problems.length ? { problems: reader.problems } : {}),
  };
}

/** 这个运行时不指定强度时会用哪一档的依据；不支持按 Agent 调强度的运行时返回 undefined */
export function readCliEffort(
  provider: string,
  options: CliEffortOptions = {},
): CliEffortConfig | undefined {
  try {
    if (provider === "claude") return readClaudeEffort(options);
    if (provider === "codex") return readCodexEffort(options);
    if (provider === "copilot") return readCopilotEffort(options);
    if (provider === "omp") return readOmpEffort(options);
    if (provider === "picli") return readPiCliEffort(options);
  } catch {
    // 读配置出了意外：当读不到，不影响模型列表
    return { layers: [], fallback: "unknown" };
  }
  return undefined;
}

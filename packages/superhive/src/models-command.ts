import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ACP_PROTOCOL_VERSION,
  AcpRpcError,
  configOptionValues,
  sessionModelChoices,
  type AcpModelIds,
} from "./acp-responder.js";
import { agyProbeFailure } from "./agy-diagnostics.js";
import { DSH_MODEL_IDS, dshArgs, dshEnv, writeDshHivePatch } from "./dsh-client.js";
import { QWEN_MODEL_IDS, qwenArgs } from "./qwen-client.js";
import {
  fetchClaudeModels,
  resolveClaudeApi,
  useEnvProxy,
  type ClaudeApi,
  type ClaudeApiOptions,
  type FetchLike,
} from "./claude-models.js";
import {
  fetchCodexModels,
  resolveCodexApi,
  resolveCodexConfig,
  type CodexConfig,
  type CodexConfigOptions,
} from "./codex-models.js";
import { googleProfile, verifyFixedAuth } from "./google-profile.js";
import { geminiHomeEnv, hasGeminiApiKey } from "./gemini-client.js";
import { PI_EFFORTS } from "./pi-client.js";
import { listPiCliModels } from "./pi-cli-client.js";
import { listPiModels, type PiModelsOptions } from "./pi-models.js";
import { adoptLegacyBeeHome, canonicalProvider } from "./pi-runtime.js";
import { superhiveHome } from "./home-dir.js";
import { spawnStdioTransport } from "./stdio-transport.js";
import { commandFor } from "./windows-command.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";

const usage = `
用法：
  hive models --provider codex|claude|copilot|opencode|omp|openclaw|gemini|agy|grok|qoder|qodercn|kimi|dsh|
                         qwen|codebuddy|mcode|hermes|kiro|picli|bee
              [--command PATH] [--cwd DIR] [--json]

列出这个 Agent CLI 能用的模型，供网页上选择模型、「换个模型重试」使用。
codex 走自定义网关（当前 provider 有 base_url）时按它实际生效的配置（--cwd 是 Agent 的工作目录，
项目里的 .codex/config.toml 会盖过全局配置）请求 {base_url}/models，拉不到或用官方接口、账号登录时用 app-server 的
model/list，配置里的 model 不在列表里也补在最前；opencode 用 opencode models，omp 用 omp models --json，
openclaw 用 openclaw models list --json，gemini、agy、copilot、qoder、qodercn、kimi、dsh、qwen、mcode、hermes 经 ACP 开一个空会话读它给的模型
（kimi、dsh 顺带读当前模型能选的思考强度；dsh 的模型写成 服务商/模型；qwen 去掉服务商后缀），
kiro 用 kiro-cli chat --list-models --format json，codebuddy 读 codebuddy --help 里 --model 列出的模型
（copilot 的 auto 在最前；没登录 GitHub、ACP 起不来或超时就给常用选项并说明原因），grok 经 ACP 握手读它给的模型和
每个模型能选的思考强度（不开会话）；
claude 按它实际生效的接口地址和密钥（--cwd 是 Agent 的工作目录，项目配置会盖过全局配置）请求 /v1/models，
只列具体模型（opusplan 在最后）；用账号登录（没有 key）或拉取失败时给出常用别名。网页上都能手填。
bee（内置）用随包的模型表：默认服务商的在前，再列其它配好 key 的服务商，写成 服务商/模型；
自定义地址请求它的 /models。
picli（你自己装的 pi）起一个不存会话、不连 MCP 的 pi --mode rpc，问它能用的模型（照你 ~/.pi 里配的 key、models.json
和扩展登记的服务商），写成 服务商/模型，你在 pi 里的默认模型排最前。
同时列出能选的思考强度（claude、codex、copilot、omp、agy、grok、kimi、dsh、picli、bee 支持；codex、copilot、omp、agy、grok、picli、bee 按模型列出）。
`;

export type ModelProvider =
  | "codex"
  | "claude"
  | "copilot"
  | "opencode"
  | "omp"
  | "openclaw"
  | "gemini"
  | "agy"
  | "grok"
  | "qoder"
  | "qodercn"
  | "kimi"
  | "dsh"
  | "qwen"
  | "codebuddy"
  | "mcode"
  | "hermes"
  | "kiro"
  | "picli"
  | "bee";

export type ModelEntry = {
  /** 传给运行时的模型名（--model、turn/start 的 model、ACP 的 configOption 值） */
  id: string;
  /** 显示名（和 id 一样时不给） */
  label?: string;
  /** 一句说明（列表里没有对应具体模型的特殊选项，例如 Claude 的 opusplan） */
  description?: string;
  /** 运行时自己的默认模型 */
  isDefault?: boolean;
  /** 这个模型支持的思考强度（运行时按模型列出时才有：Codex、omp、grok、bee） */
  efforts?: string[];
  /** 这个模型默认的思考强度 */
  defaultEffort?: string;
  /** 上下文窗口（token），运行时报了才有（omp、bee） */
  contextWindow?: number;
};

export type ModelList = {
  provider: ModelProvider;
  /** runtime：从运行时拉到的；preset：运行时没有列模型的能力，给的常用选项 */
  source: "runtime" | "preset";
  models: ModelEntry[];
  /** 运行时接受的全部思考强度；空数组表示不支持按 Agent 切换（与 @superhive/protocol 的 RUNTIME_REASONING_EFFORTS 一致） */
  efforts: string[];
  /** 拉取失败的原因；Codex 网关能列模型但 model/list 不可用时仍保留网关列表。 */
  error?: string;
  /**
   * 为什么只给常用选项（不算失败）：oauth=Claude 用账号登录、没有 API key；cloud=走 Bedrock / Vertex 等云平台；
   * login=Copilot 没登录 GitHub
   */
  presetReason?: "oauth" | "cloud" | "login";
};

/** 跑一个命令拿标准输出（测试注入） */
export type ModelRunner = (command: string, args: string[]) => Promise<string>;
/** 和 Codex app-server 说一次 model/list（测试注入） */
export type CodexModelLister = (command: string) => Promise<unknown>;
/** 起 ACP Agent 开一个空会话，返回 session/new 的结果（测试注入） */
export type AcpModelLister = (
  provider: AcpListedProvider,
  command: string,
  stamp?: string,
  workspace?: string,
) => Promise<unknown>;

/** 从 ACP 会话里读模型的运行时 */
export type AcpListedProvider =
  | "gemini"
  | "agy"
  | "copilot"
  | "grok"
  | "qoder"
  | "qodercn"
  | "kimi"
  | "dsh"
  | "qwen"
  | "mcode"
  | "hermes";

/** 命令名和运行时 ID 不一样的（Server 没传命令时用） */
const DEFAULT_COMMANDS: Partial<Record<ModelProvider, string>> = {
  picli: "pi",
  qoder: "qodercli",
  qodercn: "qoderclicn",
  kiro: "kiro-cli",
};

const TIMEOUT_MS = 20_000;
const MAX_MODELS = 300;

/**
 * Claude 的 opusplan：计划模式用 opus 别名、其余时候用 sonnet 别名（走网关时按 ANTHROPIC_DEFAULT_OPUS_MODEL /
 * ANTHROPIC_DEFAULT_SONNET_MODEL 解析）。它是一种模式，接口列表里没有对应的具体模型，拉到完整列表时也保留，放在最后
 */
const CLAUDE_OPUSPLAN: ModelEntry = {
  id: "opusplan",
  label: "Opus Plan",
  description: "计划模式用 Opus、其余用 Sonnet；Hive 里只有只读 Agent 跑在计划模式",
};

/** 没有列模型命令（或拉不到）的运行时给的常用选项（别名由 CLI 自己解析到当前最新的版本） */
const PRESETS: Partial<Record<ModelProvider, ModelEntry[]>> = {
  claude: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
    CLAUDE_OPUSPLAN,
  ],
  copilot: [{ id: "auto", label: "Auto（Copilot 自动选）" }],
};

/**
 * 各运行时 CLI 接受的思考强度（由低到高），与 @superhive/protocol 的 RUNTIME_REASONING_EFFORTS 一致：
 * claude --effort、copilot --reasoning-effort、codex turn/start 的 effort、omp ACP 的 thinking
 */
export const RUNTIME_EFFORTS: Partial<Record<ModelProvider, string[]>> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  copilot: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  omp: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"],
  agy: ["none", "low", "medium", "high", "xhigh", "max"],
  grok: ["low", "medium", "high", "xhigh"],
  kimi: ["off", "low", "medium", "high", "max"],
  mcode: ["default", "low", "medium", "high", "xhigh", "max"],
  hermes: ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  dsh: ["off", "low", "high", "max"],
  picli: [...PI_EFFORTS],
  bee: [...PI_EFFORTS],
};

const defaultRunner: ModelRunner = (command, args) =>
  new Promise((resolve, reject) => {
    const target = commandFor(command, args);
    execFile(
      target.command,
      target.args,
      { timeout: TIMEOUT_MS, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

/** 起一个 codex app-server，握手后调 model/list（分页取完），然后关掉 */
const defaultCodexLister: CodexModelLister = (command) =>
  new Promise((resolve, reject) => {
    const target = commandFor(command, ["app-server"]);
    const child = spawn(target.command, target.args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const data: unknown[] = [];
    let buffer = "";
    let nextId = 2;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve({ data });
    };
    const timer = setTimeout(
      () => finish(new Error("Codex app-server 没有在 20 秒内返回模型列表")),
      TIMEOUT_MS,
    );
    const write = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const list = (cursor?: string) =>
      write({ id: nextId++, method: "model/list", params: cursor ? { cursor } : {} });
    child.on("error", (error) => finish(error));
    child.on("exit", () => finish(new Error("Codex app-server 提前退出")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === undefined || message.method) continue;
        if (message.error) {
          finish(new Error(String(message.error.message ?? "model/list 失败")));
          return;
        }
        if (message.id === 1) {
          write({ method: "initialized" });
          list();
          continue;
        }
        if (Array.isArray(message.result?.data)) data.push(...message.result.data);
        const cursor = message.result?.nextCursor;
        if (typeof cursor === "string" && cursor && data.length < MAX_MODELS) list(cursor);
        else finish();
      }
    });
    write({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "superhive", title: "SuperHive", version: "0" } },
    });
  });

/**
 * gemini、agy、copilot 的模型只能从 ACP 会话里拿（agy models 要求登录 Google 账号，copilot 没有列模型的命令）：
 * 握手、开一个不带 MCP 的空会话，读 configOptions / models 后结束进程。agy 没登录账号而环境里有 GEMINI_API_KEY
 * 时先用它登录，与 Bridge 一致。copilot 每开一个会话都会在 session-state 里留一个目录：读完先 session/close，
 * 进程结束后把这个还没有任何内容的目录删掉，免得每次打开下拉都多一条空会话。
 * grok 的 initialize 就在 _meta.modelState 里列出模型和各自的思考强度，只握手、不开会话（开会话会在
 * ~/.grok/sessions 里留一条）
 */
const defaultAcpLister: AcpModelLister = (provider, command, stamp, workspace) =>
  new Promise((resolve, reject) => {
    const cwd = path.join(superhiveHome(), "models-probe");
    const profile =
      provider === "agy" || provider === "gemini"
        ? googleProfile(provider, stamp, workspace ?? cwd)
        : undefined;
    const env = {
      ...(provider === "gemini" || provider === "agy"
        ? (profile?.env ?? geminiHomeEnv())
        : provider === "dsh"
          ? dshEnv("read-only")
          : {}),
      // 问模型也会起 kimi acp、grok agent stdio：一样不让它借机换掉自己
      ...noSelfUpdateEnv(provider),
    };
    mkdirSync(cwd, { recursive: true });
    const args =
      provider === "gemini"
        ? ["--acp", "--skip-trust"]
        : provider === "copilot"
          ? ["--acp", "--no-custom-instructions"]
          : provider === "grok"
            ? ["agent", "--no-leader", "stdio"]
            : provider === "qoder" || provider === "qodercn"
              ? ["--acp", "--permission-mode", "default"]
              : provider === "dsh"
                ? dshArgs(writeDshHivePatch("read-only"))
                : provider === "qwen"
                  ? qwenArgs("read-only")
                  : ["acp"];
    profile?.auth?.check?.();
    const transport = spawnStdioTransport(command, args, {
      ...(profile?.auth ? { silentStderr: true } : {}),
      cwd,
      ...(provider === "agy" ? { forwardStderr: false } : {}),
      ...(Object.keys(env).length ? { env } : {}),
    });
    const pending = new Map<number, (message: any) => void>();
    let nextId = 1;
    let done = false;
    const finish = (error?: Error, result?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      transport.kill();
      if (provider === "copilot") removeCopilotProbeSession(result);
      if (provider === "dsh") removeDshProbeSession(result);
      if (error) reject(error);
      else resolve(result);
    };
    // Hermes 首次拉起 Gateway 并读取模型目录，冷启动可能超过普通 CLI 的探测时限。
    const timeout = provider === "hermes" ? 45_000 : TIMEOUT_MS;
    const timer = setTimeout(
      () => finish(new Error(`${command} 没有在 ${timeout / 1000} 秒内返回模型列表`)),
      timeout,
    );
    const call = (method: string, params: unknown) =>
      new Promise<any>((done, fail) => {
        const id = nextId++;
        pending.set(id, ({ error, result }) => {
          if (!error) return done(result);
          // 先保留认证回退需要的错误码。对外只输出脱敏后的错误类型和状态。
          if (provider === "agy")
            return fail(
              new AcpRpcError(
                method,
                typeof error.code === "number" ? error.code : undefined,
                typeof error.message === "string" ? error.message : "",
                error.data,
              ),
            );
          fail(
            Object.assign(new Error(String(error.message ?? `${method} 失败`)), {
              code: error.code,
            }),
          );
        });
        transport.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    transport.onExit((exit) =>
      finish(
        profile?.auth
          ? new Error(profile.auth.hint)
          : (exit.error ?? new Error(`${command} 提前退出：${exit.stderr.trim().slice(-300)}`)),
      ),
    );
    transport.onLine((line) => {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message?.method !== undefined) {
        // 不支持客户端方法；通知（session/update）忽略
        if (message.id !== undefined)
          transport.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "unsupported" },
            }),
          );
        return;
      }
      const handle = pending.get(message?.id);
      if (!handle) return;
      pending.delete(message.id);
      handle(message);
    });
    void (async () => {
      const init = await call("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "superhive", title: "SuperHive", version: "0" },
      });
      if (provider === "grok") return init;
      if (profile?.auth) {
        profile.auth.check?.();
        await verifyFixedAuth(profile.auth, init?.authMethods, (methodId) =>
          call("authenticate", { methodId }),
        );
      }
      const params = { cwd, mcpServers: [] };
      let session: any;
      try {
        session = await call("session/new", params);
      } catch (error) {
        const methods: Array<{ id?: unknown }> = Array.isArray(init?.authMethods)
          ? init.authMethods
          : [];
        const canUseKey =
          provider === "agy" &&
          !profile?.auth &&
          (error as { code?: unknown }).code === -32000 &&
          hasGeminiApiKey(env) &&
          methods.some((method) => method?.id === "gemini-api-key");
        if (!canUseKey) throw error;
        await call("authenticate", { methodId: "gemini-api-key" });
        session = await call("session/new", params);
      }
      if (
        (provider === "copilot" || provider === "agy") &&
        typeof session?.sessionId === "string"
      ) {
        const efforts = await probeCopilotEfforts(
          session,
          (method, params) =>
            Promise.race([
              call(method, params),
              new Promise((_, fail) =>
                setTimeout(() => fail(new Error(`${method} 超时`)), COPILOT_EFFORT_CALL_MS),
              ),
            ]),
          // agy 切模型时会继承前一个模型的 thought_level.currentValue，所以只把初始模型的 currentValue 记为默认档
          { onlyInitialDefault: provider === "agy" },
        );
        if (efforts) session[COPILOT_MODEL_EFFORTS] = efforts;
      }
      // 仅检查实际展示和保存的值。即使是短密钥也不能漏掉，也不能误匹配协议字段名。
      const key = profile?.env?.GEMINI_API_KEY;
      if (
        profile?.auth &&
        key &&
        parseAcpSession(session).some(({ id, label, description, efforts, defaultEffort }) =>
          [id, label, description, defaultEffort, ...(efforts ?? [])].some((value) =>
            value?.includes(key),
          ),
        )
      )
        throw new Error(profile.auth.hint);
      // 读完就关掉这个空会话：Kimi Code 能直接删（session/delete），copilot、dsh、mcode、agy 只能关
      const closeWith =
        provider === "kimi" && init?.agentCapabilities?.sessionCapabilities?.delete
          ? "session/delete"
          : provider === "copilot" ||
              provider === "dsh" ||
              ((provider === "mcode" || provider === "agy") &&
                init?.agentCapabilities?.sessionCapabilities?.close)
            ? "session/close"
            : undefined;
      if (closeWith && typeof session?.sessionId === "string")
        await Promise.race([
          call(closeWith, { sessionId: session.sessionId }).catch(() => undefined),
          new Promise((done) => setTimeout(done, 2_000)),
        ]);
      return session;
    })().then(
      (result) => finish(undefined, result),
      (error: Error) => finish(profile?.auth ? new Error(profile.auth.hint) : error),
    );
  });

/** 列模型时顺带读到的「每个模型能选哪几档思考强度」，挂在 session/new 的结果上交给 parseCopilotSession */
export const COPILOT_MODEL_EFFORTS = "superhiveModelEfforts";
export type CopilotModelEfforts = Record<string, { efforts: string[]; defaultEffort?: string }>;
/** 单次切模型的等待上限；本机进程内切换，实测每次十几毫秒 */
const COPILOT_EFFORT_CALL_MS = 2_000;
/** 所有模型一起的上限：超了就不再读剩下的，没读到的模型照旧列出全部档位 */
const COPILOT_EFFORT_TOTAL_MS = 5_000;

/** configOptions 里思考强度那一项：可选档位和当前档位；没有这一项说明这个模型不能调 */
function reasoningOption(configOptions: unknown): { efforts: string[]; defaultEffort?: string } {
  const option = (Array.isArray(configOptions) ? configOptions : []).find(
    (item: { id?: unknown; category?: unknown } | null) =>
      item?.id === "reasoning_effort" || item?.category === "thought_level",
  ) as { currentValue?: unknown; options?: unknown } | undefined;
  if (!option) return { efforts: [] };
  const efforts = configOptionValues(option)
    .map((value) => text(value))
    .filter((value): value is string => value !== undefined);
  const current = text(option.currentValue);
  return { efforts, ...(current && efforts.includes(current) ? { defaultEffort: current } : {}) };
}

/**
 * Copilot、agy 各模型支持的思考强度不一样（例如 gemini 最高只到 xhigh，agy 的 Orchestrator 无档位），session/new 只给当前模型的。
 * 在这个用完就关的空会话里逐个切一下模型，读回各自的档位；切模型不写 CLI 的配置文件。
 * 读不到（老版本没有 set_config_option、超时）就返回已读到的部分，没读到的模型按全部档位处理
 */
export async function probeCopilotEfforts(
  session: any,
  call: (method: string, params: unknown) => Promise<any>,
  options: { onlyInitialDefault?: boolean } = {},
): Promise<CopilotModelEfforts | undefined> {
  const found = sessionModelChoices(session);
  if (!found || found.via !== "config") return undefined;
  const result: CopilotModelEfforts = {};
  if (found.current) result[found.current] = reasoningOption(session.configOptions);
  const started = Date.now();
  for (const id of new Set(found.options)) {
    if (id in result) continue;
    if (Date.now() - started > COPILOT_EFFORT_TOTAL_MS) break;
    try {
      const reply = await call("session/set_config_option", {
        sessionId: session.sessionId,
        configId: "model",
        value: id,
      });
      if (!Array.isArray(reply?.configOptions)) break;
      const option = reasoningOption(reply.configOptions);
      result[id] = options.onlyInitialDefault ? { efforts: option.efforts } : option;
    } catch {
      break;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

/** Copilot 的 session-state 目录（COPILOT_HOME，默认 ~/.copilot） */
function copilotHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.COPILOT_HOME?.trim() || path.join(os.homedir(), ".copilot");
}

/** 删掉列模型时开的那个空会话目录：只删 session/new 返回的那一个，里面已经有对话记录的不动 */
function removeCopilotProbeSession(result: unknown): void {
  const id = (result as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof id !== "string" || !/^[\w-]{8,}$/.test(id)) return;
  const dir = path.join(copilotHome(), "session-state", id);
  try {
    if (existsSync(path.join(dir, "events.jsonl"))) return;
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 删不掉只是多一个空目录
  }
}

/** dsh 的数据目录（DSH_HOME，默认 ~/.dsh） */
function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh");
}

/** dsh 刚开、还没说过话的会话目录里只有这两个文件（会话记录压缩后几百字节） */
const DSH_EMPTY_SESSION_FILES = new Set(["session.v4.jsonl.zstd", "session.lock"]);

/**
 * 删掉列模型时开的那个空会话：dsh 按工作目录分子目录存（sessions/<编码后的目录>/<会话 ID>），只删 session/new
 * 返回的那一个，而且里面只有空会话的两个文件、加起来不到 4KB 才删，说过话的不动
 */
export function removeDshProbeSession(result: unknown, home = dshHome()): void {
  const id = (result as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)) return;
  const root = path.join(home, "sessions");
  try {
    for (const workspace of readdirSync(root)) {
      const dir = path.join(root, workspace, id);
      if (!existsSync(dir)) continue;
      const files = readdirSync(dir);
      const size = files.reduce((total, file) => total + statSync(path.join(dir, file)).size, 0);
      if (files.every((file) => DSH_EMPTY_SESSION_FILES.has(file)) && size < 4096)
        rmSync(dir, { recursive: true, force: true });
      return;
    }
  } catch {
    // 删不掉只是多一个空会话
  }
}

/**
 * Copilot 没指定模型时用的：COPILOT_MODEL，其次 settings.json / config.json（COPILOT_HOME 或 ~/.copilot）里的 model；
 * 都没有就是 Copilot 自己的默认
 */
export function copilotConfiguredModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.COPILOT_MODEL?.trim();
  if (fromEnv) return fromEnv;
  for (const name of ["settings.json", "config.json"]) {
    try {
      const value = (
        JSON.parse(readFileSync(path.join(copilotHome(env), name), "utf8")) as {
          model?: unknown;
        }
      ).model;
      if (typeof value === "string" && value.trim()) return value.trim();
    } catch {
      // 没有或不是 JSON：看下一个
    }
  }
  return undefined;
}

/** Copilot 自动选模型的那一项，始终在第一个 */
const COPILOT_AUTO = PRESETS.copilot![0]!;

/**
 * Copilot 的 session/new：models.availableModels（configOptions 的 model 是同一份）。auto 会出现两次，留一个放最前，
 * 其余按名字排；说明用 Copilot 给的「Versatile · Medium cost」，额度倍数不是 1x 时加在后面；被组织停用的不列
 */
export function parseCopilotSession(result: unknown): ModelEntry[] {
  const record = result as {
    models?: {
      currentModelId?: unknown;
      availableModels?: Array<{
        modelId?: unknown;
        name?: unknown;
        description?: unknown;
        _meta?: { copilotUsage?: unknown; copilotEnablement?: unknown } | null;
      }>;
    };
  };
  const available = record?.models?.availableModels;
  if (!Array.isArray(available)) return parseAcpSession(result);
  const current = text(record.models?.currentModelId);
  const models: ModelEntry[] = [];
  for (const item of available) {
    const id = text(item?.modelId);
    if (!id || id === COPILOT_AUTO.id || item?._meta?.copilotEnablement === "disabled") continue;
    // 额度倍数只在不是 1x 时写（大多数都是 1x，写上只是多一截字）
    const usage = text(item?._meta?.copilotUsage);
    const description = [text(item?.description), usage === "1x" ? undefined : usage]
      .filter(Boolean)
      .join(" · ");
    models.push({
      ...entry(id, text(item?.name), id === current),
      ...(description ? { description } : {}),
    });
  }
  models.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  const efforts = (result as Record<string, unknown> | undefined)?.[COPILOT_MODEL_EFFORTS] as
    CopilotModelEfforts | undefined;
  // 读到了这个模型的档位就照它列；空数组表示这个模型不能调思考强度（网页上就不给选）
  const withModelEfforts = (model: ModelEntry): ModelEntry => {
    const known = efforts?.[model.id];
    if (!known) return model;
    return {
      ...model,
      efforts: [...new Set(known.efforts)],
      ...(known.defaultEffort ? { defaultEffort: known.defaultEffort } : {}),
    };
  };
  return unique([
    { ...COPILOT_AUTO, ...(current === COPILOT_AUTO.id ? { isDefault: true } : {}) },
    ...models,
  ]).map(withModelEfforts);
}

/** Copilot 没登录 GitHub 时 session/new 报的错 */
function isCopilotLoginError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /auth|log ?in|sign ?in|not logged|unauthori[sz]ed|401/i.test(message);
}

/** select 型 configOption 的选项（值和显示名），按服务商分组的（dsh）展开成一层 */
function configOptionItems(option: unknown): Array<{ value?: unknown; name?: unknown }> {
  const options = (option as { options?: unknown } | undefined)?.options;
  return (Array.isArray(options) ? options : []).flatMap((item) =>
    Array.isArray(item?.options) ? configOptionItems(item) : [item],
  );
}

/**
 * ACP session/new 的结果：configOptions 的 model 或 models.availableModels。给了 ids 时模型名按 Hive 的写法（dsh）。
 * 默认自动读取会话 configOptions 里自带的 thought_level / reasoning_effort（以及逐模型探测到的档位），
 * 避免新接入 ACP CLI 时因硬编码开关漏读思考强度
 */
export function parseAcpSession(result: unknown, ids?: AcpModelIds): ModelEntry[] {
  const found = sessionModelChoices(result, ids);
  if (!found) return [];
  const names = new Map<string, string>();
  const record = result as {
    configOptions?: Array<{ id?: unknown; category?: unknown; options?: unknown }>;
    models?: { availableModels?: Array<{ modelId?: unknown; name?: unknown }> };
  };
  if (found.via === "config") {
    const option = record.configOptions?.find(
      (item) => item?.id === "model" || item?.category === "model",
    );
    for (const item of configOptionItems(option)) {
      const value = text(item?.value);
      const name = text(item?.name);
      if (value && name) names.set(ids ? ids.fromAcp(value) : value, name);
    }
  } else {
    for (const item of record.models?.availableModels ?? []) {
      const value = text(item?.modelId);
      const name = text(item?.name);
      if (value && name) names.set(value, name);
    }
  }
  const perModelEfforts = (result as Record<string, unknown> | undefined)?.[
    COPILOT_MODEL_EFFORTS
  ] as CopilotModelEfforts | undefined;
  const effort = reasoningOption(record.configOptions);
  return found.options.map((id) => {
    const model = entry(id, names.get(id), id === found.current);
    const known = perModelEfforts?.[id];
    if (known) {
      return {
        ...model,
        efforts: [...new Set(known.efforts)],
        ...(known.defaultEffort ? { defaultEffort: known.defaultEffort } : {}),
      };
    }
    return id === found.current && effort.efforts.length
      ? withEfforts(model, effort.efforts, effort.defaultEffort)
      : model;
  });
}

/** Kiro 列模型：不开会话、不起 v3 引擎 */
export const KIRO_MODEL_ARGS = ["chat", "--list-models", "--format", "json"];

/** kiro-cli chat --list-models --format json：{ models: [{ model_id, description }], default_model } */
export function parseKiroModels(stdout: string): ModelEntry[] {
  let parsed: { models?: unknown; default_model?: unknown };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    // 没登录时打印一句「Not logged in. Set the KIRO_API_KEY …」、退出码照样是 0：把这句交给人看
    throw new Error(stdout.trim().split(/\r?\n/)[0]?.slice(0, 200) || "kiro-cli 没有列出模型");
  }
  const fallback = text(parsed.default_model);
  return (Array.isArray(parsed.models) ? parsed.models : []).flatMap((item) => {
    const id = text(item?.model_id);
    if (!id) return [];
    const description = text(item?.description);
    return [
      {
        ...entry(id, undefined, id === fallback),
        ...(description ? { description } : {}),
      },
    ];
  });
}

/**
 * CodeBuddy 只有在会话里才列模型，开过的会话删不掉；--help 里 --model 一项写着这个版本、这个账号区域能选的模型：
 * 「Currently supported: (default-model, fast-model, …)」
 */
export function parseCodebuddyHelp(stdout: string): ModelEntry[] {
  const listed = /Currently supported:\s*\(([^)]*)\)/.exec(stdout.replace(/\s+/g, " "))?.[1];
  if (!listed) throw new Error("codebuddy --help 里没有列出模型");
  return listed
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => entry(id, undefined, id === "default-model"));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function entry(id: string, label?: string, isDefault?: boolean): ModelEntry {
  return {
    id,
    ...(label && label !== id ? { label } : {}),
    ...(isDefault ? { isDefault: true } : {}),
  };
}

function withEfforts(
  model: ModelEntry,
  efforts: string[] | undefined,
  defaultEffort?: string,
): ModelEntry {
  return {
    ...model,
    // 显式空列表表示不能调，只有缺少信息时才回退到运行时的通用档位。
    ...(efforts ? { efforts: [...new Set(efforts)] } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

function unique(models: ModelEntry[]): ModelEntry[] {
  const seen = new Set<string>();
  return models.filter((model) => !seen.has(model.id) && seen.add(model.id)).slice(0, MAX_MODELS);
}

function parseCodex(result: unknown): ModelEntry[] {
  const data = Array.isArray((result as { data?: unknown })?.data)
    ? ((result as { data: unknown[] }).data as Record<string, unknown>[])
    : [];
  return data.flatMap((item) => {
    const id = text(item?.model) ?? text(item?.id);
    if (!id || item.hidden === true) return [];
    const efforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts.flatMap((option: { reasoningEffort?: unknown } | null) => {
          const effort = text(option?.reasoningEffort);
          return effort ? [effort] : [];
        })
      : undefined;
    return [
      withEfforts(
        entry(id, text(item.displayName), item.isDefault === true),
        efforts,
        text(item.defaultReasoningEffort),
      ),
    ];
  });
}

/** opencode models：一行一个 provider/model */
function parseLines(stdout: string): ModelEntry[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[\w.@-]+\/[\w.:@/-]+$/.test(line))
    .map((line) => entry(line));
}

/** omp models --json：{ models: [{ selector, name }] } */
function parseOmp(stdout: string): ModelEntry[] {
  const models = (JSON.parse(stdout) as { models?: Record<string, unknown>[] }).models ?? [];
  return models.flatMap((item) => {
    const id = text(item?.selector) ?? text(item?.id);
    if (!id || (item.kind !== undefined && item.kind !== "chat")) return [];
    // omp 的会话里这一项是 off、auto 加上模型自己的档位；不能推理的模型只能 off
    const thinking = Array.isArray(item.thinking)
      ? item.thinking.filter((level): level is string => typeof level === "string")
      : [];
    const efforts = item.reasoning === false ? [] : ["off", ...thinking, "auto"];
    const model = withEfforts(entry(id, text(item.name)), efforts);
    const context = item.contextWindow;
    return [
      typeof context === "number" && Number.isFinite(context) && context > 0
        ? { ...model, contextWindow: context }
        : model,
    ];
  });
}

/** openclaw models list --json：{ models: [{ key, name, available, tags }] } */
function parseOpenClaw(stdout: string): ModelEntry[] {
  const start = stdout.indexOf("{");
  const models =
    (
      JSON.parse(start >= 0 ? stdout.slice(start) : stdout) as {
        models?: Record<string, unknown>[];
      }
    ).models ?? [];
  return models.flatMap((item) => {
    const id = text(item?.key);
    if (!id || item.available === false) return [];
    const tags = Array.isArray(item.tags) ? item.tags : [];
    return [entry(id, text(item.name), tags.includes("default"))];
  });
}

/**
 * Claude Code 没指定模型时用的：ANTHROPIC_MODEL，其次 settings.json（CLAUDE_CONFIG_DIR 或 ~/.claude）里的 model；
 * 都没有就是账号默认，不知道是哪个
 */
export function claudeConfiguredModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HIVE_CLAUDE_PROFILE) return undefined;
  const fromEnv = env.ANTHROPIC_MODEL?.trim();
  if (fromEnv) return fromEnv;
  const dir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  try {
    const settings = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as {
      model?: unknown;
    };
    return typeof settings.model === "string" && settings.model.trim()
      ? settings.model.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/** 文件读不到就是 undefined */
function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * OpenCode 的默认模型：OPENCODE_CONFIG 指的文件，其次 ~/.config/opencode/opencode.json(c) 顶层的 model。
 * 不引 JSONC 解析库：只认顶层（缩进不超过两格）那一行 "model": "…"
 */
export function opencodeConfiguredModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = path.join(
    env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"),
    "opencode",
  );
  const files = [
    env.OPENCODE_CONFIG?.trim(),
    path.join(dir, "opencode.json"),
    path.join(dir, "opencode.jsonc"),
  ];
  for (const file of files) {
    const text = file ? readText(file) : undefined;
    const match = text ? /^[ \t]{0,2}"model"\s*:\s*"([^"]+)"/m.exec(text) : null;
    if (match) return match[1]!.trim();
  }
  return undefined;
}

/** omp 的默认模型：~/.omp/agent/config.yml 里 modelRoles.default，去掉末尾的「:思考档」 */
export function ompConfiguredModel(home: string = os.homedir()): string | undefined {
  const text = readText(path.join(home, ".omp", "agent", "config.yml"));
  const match = text
    ? /^modelRoles:\s*\n(?:[ \t]+.*\n)*?[ \t]+default:\s*["']?([^"'\s#]+)/m.exec(text)
    : null;
  return match ? match[1]!.replace(/:[a-z]+$/i, "") : undefined;
}

/** 各运行时自己配置的默认模型（没指定模型时 CLI 用它）；不知道返回 undefined */
export function configuredDefaultModel(provider: ModelProvider): string | undefined {
  if (provider === "claude") return claudeConfiguredModel();
  if (provider === "opencode") return opencodeConfiguredModel();
  if (provider === "omp") return ompConfiguredModel();
  if (provider === "copilot") return copilotConfiguredModel();
  return undefined;
}

/** 把运行时自己的默认模型标出来：在列表里就标上，不在就加在最前面 */
function withDefault(models: ModelEntry[], id: string | undefined): ModelEntry[] {
  if (!id) return models;
  if (models.some((model) => model.id === id)) {
    return models.map((model) => (model.id === id ? { ...model, isDefault: true } : model));
  }
  return [{ id, isDefault: true }, ...models];
}

export async function listModels(options: {
  provider: ModelProvider;
  googleProfile?: string;
  command?: string;
  run?: ModelRunner;
  listCodex?: CodexModelLister;
  listAcp?: AcpModelLister;
  /** 运行时自己配置的默认模型（测试注入）；默认读各 CLI 的配置文件 */
  configuredDefault?: (provider: ModelProvider) => string | undefined;
  /** Agent 的工作目录：Claude 的项目级配置会盖过全局配置 */
  cwd?: string;
  /** 算出 Claude 实际用的接口和密钥（测试注入） */
  claudeApi?: (options: ClaudeApiOptions) => Promise<ClaudeApi>;
  /** 请求 Claude 的 /v1/models、Codex 网关的 /models（测试注入） */
  fetch?: FetchLike;
  /** 合出 Codex 当前生效的 model 和 provider（测试注入） */
  codexConfig?: (options: CodexConfigOptions) => CodexConfig;
  /** 内置 Bee 的数据目录、加载方式（测试注入） */
  bee?: PiModelsOptions;
  /** 问用户自己装的 pi 能用哪些模型（测试注入） */
  listPiCli?: (command: string, cwd: string) => Promise<ModelEntry[]>;
}): Promise<ModelList> {
  const { provider } = options;
  const command = options.command ?? DEFAULT_COMMANDS[provider] ?? provider;
  const run = options.run ?? defaultRunner;
  const efforts = RUNTIME_EFFORTS[provider] ?? [];
  const preset = PRESETS[provider];
  const fallback = () => (options.configuredDefault ?? configuredDefaultModel)(provider);
  if (provider === "claude") return listClaude(options, efforts, fallback);
  if (provider === "codex") return listCodex(options, efforts);
  if (provider === "copilot") return listCopilot(options, command, efforts, fallback);
  if (provider === "grok") return listGrok(options, command, efforts);
  if (provider === "bee") {
    // 自定义地址要请求它的 /models：和 Claude 一样走环境里的代理
    proxyFetch(options);
    return listPiModels({ ...options.bee, ...(options.fetch ? { fetch: options.fetch } : {}) });
  }
  if (provider === "picli") {
    try {
      const models = await (
        options.listPiCli ?? ((cmd, cwd) => listPiCliModels({ command: cmd, cwd }))
      )(command, options.cwd ?? os.homedir());
      return { provider, source: "runtime", models, efforts };
    } catch (error) {
      return { provider, source: "preset", models: [], efforts, error: errorText(error) };
    }
  }
  if (preset)
    return { provider, source: "preset", models: withDefault(preset, fallback()), efforts };
  try {
    let models: ModelEntry[];
    if (provider === "opencode") models = parseLines(await run(command, ["models"]));
    else if (provider === "omp") models = parseOmp(await run(command, ["models", "--json"]));
    else if (provider === "gemini" || provider === "agy")
      models = parseAcpSession(
        await (options.googleProfile === undefined
          ? (options.listAcp ?? defaultAcpLister)(provider, command)
          : (options.listAcp ?? defaultAcpLister)(
              provider,
              command,
              options.googleProfile,
              ...(provider === "gemini" && options.cwd ? [options.cwd] : []),
            )),
      );
    else if (
      provider === "qoder" ||
      provider === "qodercn" ||
      provider === "kimi" ||
      provider === "dsh" ||
      provider === "mcode" ||
      provider === "hermes" ||
      provider === "qwen"
    )
      models = parseAcpSession(
        await (options.listAcp ?? defaultAcpLister)(provider, command),
        provider === "dsh" ? DSH_MODEL_IDS : provider === "qwen" ? QWEN_MODEL_IDS : undefined,
      );
    else if (provider === "kiro") models = parseKiroModels(await run(command, KIRO_MODEL_ARGS));
    else if (provider === "codebuddy") models = parseCodebuddyHelp(await run(command, ["--help"]));
    else models = parseOpenClaw(await run(command, ["models", "list", "--json"]));
    models = unique(models);
    // 运行时列表里没标默认的，按它自己的配置文件标上
    if (!options.googleProfile && !models.some((model) => model.isDefault))
      models = withDefault(models, fallback());
    return { provider, source: "runtime", models, efforts };
  } catch (error) {
    return {
      provider,
      source: "preset",
      models: [],
      efforts,
      error: provider === "agy" ? agyProbeFailure("models", error) : errorText(error),
    };
  }
}

function errorText(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return reason.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * Claude：用它实际生效的接口地址和密钥拉 /v1/models。拉到了就只列具体模型（按名字排），配置的默认模型不在
 * 列表里时补在最前，opusplan 放最后；opus、sonnet、haiku 这几个别名不再列（指向哪个具体模型取决于 Claude Code
 * 的版本和 ANTHROPIC_DEFAULT_*_MODEL，不如直接选具体模型清楚）。用账号登录、走云平台或拉取失败时只能给别名，
 * 并说明原因
 */
async function listClaude(
  options: Parameters<typeof listModels>[0],
  efforts: string[],
  fallback: () => string | undefined,
): Promise<ModelList> {
  const aliases = PRESETS.claude!;
  const preset = (extra: Pick<ModelList, "error" | "presetReason">): ModelList => ({
    provider: "claude",
    source: "preset",
    models: withDefault(aliases, fallback()),
    efforts,
    ...extra,
  });
  try {
    const api = await (options.claudeApi ?? resolveClaudeApi)({
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (api.kind !== "key") return preset({ presetReason: api.kind });
    proxyFetch(options);
    const fetched = await fetchClaudeModels(api, options.fetch);
    const configured = fallback();
    // 按模型名排序：网关返回的顺序每次不一样，排好后列表稳定，`hive models` 和网页看到的一致
    const listed = fetched
      .map((model) => entry(model.id, model.label))
      .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    // 配置的默认模型不在列表里（例如带 [1M] 后缀，或是 opus 这样的别名）：补在最前
    const missing =
      configured &&
      configured !== CLAUDE_OPUSPLAN.id &&
      !listed.some((model) => model.id === configured)
        ? [{ id: configured }]
        : [];
    // opusplan 始终在最后（网关自己也列了的话也挪到最后）
    const models = unique([
      ...missing,
      ...listed.filter((model) => model.id !== CLAUDE_OPUSPLAN.id),
      CLAUDE_OPUSPLAN,
    ]);
    return {
      provider: "claude",
      source: "runtime",
      models: withDefault(models, configured),
      efforts,
    };
  } catch (error) {
    return preset({ error: errorText(error) });
  }
}

/** 设了 HTTPS_PROXY 等代理时让 fetch 走代理（测试注入 fetch 时不动全局） */
function proxyFetch(options: Parameters<typeof listModels>[0]): void {
  if (!options.fetch)
    useEnvProxy(
      process.env,
      (http as { setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => unknown })
        .setGlobalProxyFromEnv,
    );
}

/** 配置里的 model 就是 Codex 实际用的默认：标上它（不在列表里就补在最前），其他的不再标默认 */
function withCodexDefault(models: ModelEntry[], id: string | undefined): ModelEntry[] {
  if (!id) return models;
  const plain = models.map((model) => {
    const copy = { ...model };
    delete copy.isDefault;
    return copy;
  });
  return withDefault(plain, id);
}

/**
 * Codex：当前 provider 是自定义网关时请求 {base_url}/models，拉到了就用网关列表（按名字排；思考强度从
 * model/list 里同名的模型拿，没有就用通用的那几档），配置的 model 不在列表里补在最前。官方 openai、要账号登录、
 * 认证方式不支持时用 model/list；网关拉取失败也退回 model/list 并说明原因。两边都拿不到时至少列出配置的 model
 */
async function listCodex(
  options: Parameters<typeof listModels>[0],
  efforts: string[],
): Promise<ModelList> {
  const command = options.command ?? "codex";
  let config: CodexConfig | undefined;
  let gatewayError: string | undefined;
  let gateway: Promise<string[]> | undefined;
  try {
    config = (options.codexConfig ?? resolveCodexConfig)({
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const api = resolveCodexApi(config);
    if (api.kind === "gateway") {
      proxyFetch(options);
      gateway = fetchCodexModels(api, options.fetch);
    }
  } catch (error) {
    gatewayError = errorText(error);
  }
  const catalog = Promise.resolve()
    .then(() => (options.listCodex ?? defaultCodexLister)(command))
    .then((result) => unique(parseCodex(result)));
  const [fetched, listed] = await Promise.allSettled([
    gateway ?? Promise.resolve(undefined),
    catalog,
  ]);
  const known = listed.status === "fulfilled" ? listed.value : undefined;
  // 未显式指定时，CLI 的默认模型仍然决定首轮可用的档位，即使网关列表没有它。
  const model = config?.model ?? known?.find((item) => item.isDefault)?.id;
  if (fetched.status === "fulfilled" && fetched.value) {
    const byId = new Map((known ?? []).map((entry) => [entry.id, entry]));
    const models = fetched.value
      .map((id) => byId.get(id) ?? entry(id))
      .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    // 网关没列出配置里的默认模型时，也要带上 CLI 已知的档位。
    if (model && !models.some((item) => item.id === model) && byId.has(model))
      models.unshift(byId.get(model)!);
    return {
      provider: "codex",
      source: "runtime",
      models: withCodexDefault(unique(models), model),
      efforts,
      // 列表可用，但不能缓存为完整结果或丢掉上次已知的模型限制。
      ...(listed.status === "rejected" ? { error: "Codex model/list failed" } : {}),
    };
  }
  if (fetched.status === "rejected") gatewayError = errorText(fetched.reason);
  if (known) {
    return {
      provider: "codex",
      // 网关没拉到：model/list 只是 Codex 自带的目录，不是网关上的完整列表
      source: gatewayError ? "preset" : "runtime",
      models: withCodexDefault(known, model),
      efforts,
      ...(gatewayError ? { error: gatewayError } : {}),
    };
  }
  return {
    provider: "codex",
    source: "preset",
    models: withCodexDefault([], model),
    efforts,
    error: gatewayError ?? errorText((listed as PromiseRejectedResult).reason),
  };
}

/**
 * Copilot：经 ACP 开一个空会话读它给的模型（会跟着账号、组织策略和 /model 里加的自带模型变）。auto 在最前；
 * 配置的默认模型不在列表里时补在 auto 后面。没登录 GitHub、ACP 起不来或超时就给常用选项并说明原因
 */
async function listCopilot(
  options: Parameters<typeof listModels>[0],
  command: string,
  efforts: string[],
  fallback: () => string | undefined,
): Promise<ModelList> {
  const withConfigured = (models: ModelEntry[]): ModelEntry[] => {
    const configured = fallback();
    if (!configured || models.some((model) => model.id === configured)) return models;
    const [auto, ...rest] = models;
    return [auto!, { id: configured, isDefault: true }, ...rest];
  };
  const preset = (extra: Pick<ModelList, "error" | "presetReason">): ModelList => ({
    provider: "copilot",
    source: "preset",
    models: withConfigured([COPILOT_AUTO]),
    efforts,
    ...extra,
  });
  try {
    const models = parseCopilotSession(
      await (options.listAcp ?? defaultAcpLister)("copilot", command),
    );
    if (models.length <= 1) return preset({ error: "Copilot 没有给出可选模型" });
    return { provider: "copilot", source: "runtime", models: withConfigured(models), efforts };
  } catch (error) {
    if (isCopilotLoginError(error)) return preset({ presetReason: "login" });
    return preset({ error: errorText(error) });
  }
}

/**
 * grok：initialize 结果里 _meta.modelState 的模型，每个模型带 reasoningEfforts（标了 default 的是默认档）。
 * 没登录时 grok 只给内置的几个模型（登录后服务端会给新的），照样列出，并说明要先登录
 */
export function parseGrokInitialize(result: unknown): { models: ModelEntry[]; loggedIn: boolean } {
  const meta = (result as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const state = meta?.modelState as
    | {
        currentModelId?: unknown;
        availableModels?: Array<{
          modelId?: unknown;
          name?: unknown;
          description?: unknown;
          _meta?: {
            reasoningEfforts?: Array<{ value?: unknown; default?: unknown }> | null;
            totalContextTokens?: unknown;
          } | null;
        }>;
      }
    | undefined;
  const current = text(state?.currentModelId);
  const models: ModelEntry[] = [];
  for (const item of Array.isArray(state?.availableModels) ? state.availableModels : []) {
    const id = text(item?.modelId);
    if (!id) continue;
    const levels = Array.isArray(item?._meta?.reasoningEfforts) ? item._meta.reasoningEfforts : [];
    // grok 由高到低列，网页上统一由低到高（不认识的档位排在最后）
    const order = RUNTIME_EFFORTS.grok ?? [];
    const rank = (value: string) => (order.includes(value) ? order.indexOf(value) : order.length);
    const efforts = [
      ...new Set(
        levels.map((level) => text(level?.value)).filter((value): value is string => !!value),
      ),
    ].sort((a, b) => rank(a) - rank(b));
    const defaultEffort = text(levels.find((level) => level?.default === true)?.value);
    const context = item?._meta?.totalContextTokens;
    models.push({
      ...entry(id, text(item?.name), id === current),
      ...(text(item?.description) ? { description: text(item?.description)! } : {}),
      ...(Array.isArray(item?._meta?.reasoningEfforts) ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(typeof context === "number" && context > 0 ? { contextWindow: context } : {}),
    });
  }
  // 没登录时 defaultAuthMethodId 是 null；用 grok login 或 XAI_API_KEY 时是 cached_token、xai.api_key
  const loggedIn = typeof meta?.defaultAuthMethodId === "string" && !!meta.defaultAuthMethodId;
  return { models, loggedIn };
}

async function listGrok(
  options: { listAcp?: AcpModelLister },
  command: string,
  efforts: string[],
): Promise<ModelList> {
  try {
    const { models, loggedIn } = parseGrokInitialize(
      await (options.listAcp ?? defaultAcpLister)("grok", command),
    );
    if (!loggedIn)
      return {
        provider: "grok",
        source: "preset",
        models,
        efforts,
        error: "Grok Build 还没登录，在终端运行 grok login",
      };
    return { provider: "grok", source: "runtime", models: unique(models), efforts };
  } catch (error) {
    return { provider: "grok", source: "preset", models: [], efforts, error: errorText(error) };
  }
}

const PROVIDERS: readonly ModelProvider[] = [
  "codex",
  "claude",
  "copilot",
  "opencode",
  "omp",
  "openclaw",
  "gemini",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "dsh",
  "qwen",
  "codebuddy",
  "mcode",
  "hermes",
  "kiro",
  "picli",
  "bee",
];

export async function modelsCommand(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    options: {
      provider: { type: "string", default: "codex" },
      command: { type: "string" },
      cwd: { type: "string" },
      json: { type: "boolean" },
      "google-profile": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(usage);
    return;
  }
  const provider = canonicalProvider(parsed.values.provider) as ModelProvider;
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`不支持的 provider “${provider}”；可用：${PROVIDERS.join("、")}。`);
  }
  // 改名前留下的 ~/.superhive/pi 先挪到 ~/.superhive/bee（新目录已有时不动）
  if (provider === "bee") adoptLegacyBeeHome();
  const result = await listModels({
    provider,
    ...(parsed.values["google-profile"] !== undefined
      ? { googleProfile: parsed.values["google-profile"] }
      : {}),
    ...(parsed.values.command ? { command: parsed.values.command } : {}),
    ...(parsed.values.cwd ? { cwd: parsed.values.cwd } : {}),
  });
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (result.error)
    console.log(
      result.source === "runtime"
        ? `未能读取模型的思考强度：${result.error}`
        : `拉取模型列表失败：${result.error}`,
    );
  if (result.presetReason === "oauth")
    console.log("（Claude 用账号登录、没有 API key，列不出完整列表，以下是常用选项，也可以手填）");
  else if (result.presetReason === "cloud")
    console.log(
      "（Claude 走 Bedrock / Vertex 等云平台，列不出完整列表，以下是常用选项，也可以手填）",
    );
  else if (result.source === "preset")
    console.log("（运行时没有列模型的命令，以下是常用选项，也可以手填）");
  for (const model of result.models) {
    console.log(
      `${model.id}${model.label ? `  ${model.label}` : ""}${
        model.description ? `（${model.description}）` : ""
      }${model.isDefault ? "  （默认）" : ""}${
        model.efforts ? `  思考强度：${model.efforts.join("/")}` : ""
      }`,
    );
  }
  if (result.efforts.length) console.log(`思考强度：${result.efforts.join("、")}`);
}

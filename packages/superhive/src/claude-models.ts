import { exec } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse, type ParseError } from "jsonc-parser";

/**
 * Claude Agent 实际在用的接口能列出哪些模型：按 Claude Code 自己的优先级算出接口地址和密钥，
 * 再请求 GET {base}/v1/models（Anthropic 格式分页；兼容网关给的 OpenAI 格式 {data:[{id}]}）。
 *
 * 环境变量的优先级（后面的盖过前面的），和 Agent 启动后 Claude Code 读到的一致：
 * Agent 进程的环境变量（本机 Agent 继承 Server 的）< $CLAUDE_CONFIG_DIR/settings.json（默认 ~/.claude）的 env
 * < 工作目录 .claude/settings.json < .claude/settings.local.json < 托管配置 managed-settings.json。
 * 密钥的优先级同 Claude Code：ANTHROPIC_AUTH_TOKEN（Bearer）> ANTHROPIC_API_KEY（x-api-key）> apiKeyHelper；
 * 都没有就是用账号登录（OAuth），列不出账号能用的全部模型。
 *
 * 密钥只放在请求头里：不进日志、错误信息和返回值。
 */

export type ClaudeApi =
  | {
      kind: "key";
      baseUrl: string;
      /** 请求头：x-api-key 或 Authorization */
      headers: Record<string, string>;
      /** 出错时要从文字里抹掉的值 */
      secret: string;
    }
  | { kind: "oauth" }
  | { kind: "cloud" };

export type ClaudeApiOptions = {
  /** Agent 进程的环境变量；默认 process.env */
  env?: NodeJS.ProcessEnv;
  /** Agent 的工作目录：项目级 .claude/settings(.local).json 会盖过全局配置 */
  cwd?: string;
  home?: string;
  /** 托管配置的位置；默认按系统的固定位置 */
  managedSettings?: string;
  /** 跑 apiKeyHelper 拿密钥（测试注入）；默认用 shell 执行，10 秒超时 */
  runHelper?: (command: string, env: NodeJS.ProcessEnv) => Promise<string>;
};

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const HELPER_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_LIMIT = 1000;
const MAX_PAGES = 10;
const MAX_MODELS = 300;
const FINGERPRINT_SALT = randomBytes(32);

const ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

function managedSettingsFile(): string {
  if (process.platform === "darwin")
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (process.platform === "win32") return "C:\\Program Files\\ClaudeCode\\managed-settings.json";
  return "/etc/claude-code/managed-settings.json";
}

function readSettings(
  file: string,
): { env: Record<string, unknown>; helper?: string; forced: boolean } | undefined {
  let data: unknown;
  try {
    const errors: ParseError[] = [];
    data = parse(readFileSync(file, "utf8"), errors, { allowTrailingComma: true });
    if (errors.length) return undefined;
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as { env?: unknown; apiKeyHelper?: unknown; forceLoginMethod?: unknown };
  const env =
    record.env && typeof record.env === "object" ? (record.env as Record<string, unknown>) : {};
  const helper = typeof record.apiKeyHelper === "string" ? record.apiKeyHelper.trim() : "";
  return { env, forced: Boolean(record.forceLoginMethod), ...(helper ? { helper } : {}) };
}

/** Server 检查之后，房间工作区、任务目录或管理策略仍可能变更。 */
export function checkProfileSettings(
  cwd: string,
  managed = managedSettingsFile(),
  configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
): void {
  const fragments = path.join(path.dirname(managed), "managed-settings.d");
  const files = [
    managed,
    ...(existsSync(fragments)
      ? readdirSync(fragments)
          .filter((f) => f.endsWith(".json"))
          .map((f) => path.join(fragments, f))
      : []),
    // 只读 Agent 可能从主目录启动。用户全局配置已经被 --setting-sources 排除，不能当作项目冲突。
    ...(path.resolve(cwd, ".claude") === path.resolve(configDir)
      ? []
      : [
          path.join(cwd, ".claude", "settings.json"),
          path.join(cwd, ".claude", "settings.local.json"),
        ]),
  ];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const settings = readSettings(file);
    if (
      !settings ||
      settings.helper ||
      settings.forced ||
      Object.keys(settings.env).some((k) =>
        /^(ANTHROPIC_|CLAUDE_CODE_(USE_|OAUTH|API_KEY|SUBAGENT_MODEL|CUSTOM_HEADERS|PROXY|BASE_URL)|CLAUDE_AI_|CLAUDE_CONFIG_DIR$|HIVE_CLAUDE_PROFILE$)/i.test(
          k,
        ),
      )
    )
      throw new Error("Claude Code 项目或托管设置与独立配置冲突，请核对接入方式。");
  }
}

function value(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function truthy(raw: string | undefined): boolean {
  return raw !== undefined && !/^(0|false|no|off)$/i.test(raw);
}

const defaultRunHelper = (command: string, env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    exec(
      command,
      { env, timeout: HELPER_TIMEOUT_MS, encoding: "utf8", windowsHide: true },
      (error, stdout) =>
        // 不带 stderr 和命令输出：可能就是密钥
        error ? reject(new Error("apiKeyHelper 执行失败")) : resolve(stdout),
    ),
  );

type ClaudeAuthEnv = {
  env: Record<(typeof ENV_KEYS)[number], string | undefined>;
  helper?: string;
};

/** 按 Claude Code 的优先级合出认证相关的环境变量和 apiKeyHelper（不执行 helper） */
function resolveClaudeAuthEnv(options: ClaudeApiOptions): ClaudeAuthEnv {
  const processEnv = options.env ?? process.env;
  if (processEnv.HIVE_CLAUDE_PROFILE) {
    // 固定的来源只认 Server 给这个子进程的值，绝不让工作目录重定向模型列表或取得密钥。
    const env = {} as ClaudeAuthEnv["env"];
    const official = processEnv.HIVE_CLAUDE_PROFILE === "official";
    if (!official) {
      env.ANTHROPIC_BASE_URL = value(processEnv.ANTHROPIC_BASE_URL);
      env.ANTHROPIC_API_KEY = value(processEnv.ANTHROPIC_API_KEY);
      env.ANTHROPIC_AUTH_TOKEN = value(processEnv.ANTHROPIC_AUTH_TOKEN);
      if (!env.ANTHROPIC_BASE_URL || (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN))
        throw new Error("Claude 接入配置不完整，请检查 Agent 设置。");
    }
    return { env };
  }
  const home = options.home ?? os.homedir();
  const configDir = value(processEnv.CLAUDE_CONFIG_DIR) ?? path.join(home, ".claude");
  const files = [
    path.join(configDir, "settings.json"),
    ...(options.cwd
      ? [
          path.join(options.cwd, ".claude", "settings.json"),
          path.join(options.cwd, ".claude", "settings.local.json"),
        ]
      : []),
    options.managedSettings ?? managedSettingsFile(),
  ];
  const env = {} as ClaudeAuthEnv["env"];
  for (const key of ENV_KEYS) env[key] = value(processEnv[key]);
  let helper: string | undefined;
  for (const file of files) {
    const settings = readSettings(file);
    if (!settings) continue;
    for (const key of ENV_KEYS) {
      if (key in settings.env) env[key] = value(settings.env[key]);
    }
    if (settings.helper) helper = settings.helper;
  }
  return { env, ...(helper ? { helper } : {}) };
}

/**
 * Claude Agent 当前生效凭据的指纹：接口地址、云平台开关、密钥（或 apiKeyHelper 命令）合起来的 SHA-256。
 * 只用来在本进程里比较前后有没有变（常驻进程换没换 key）：用进程内随机密钥做 HMAC，不含明文，
 * 也没法拿去离线比对；不执行 apiKeyHelper，helper 的输出由 Claude Code 自己按 TTL 重新取。
 */
export function claudeCredentialFingerprint(options: ClaudeApiOptions = {}): string {
  const { env, helper } = resolveClaudeAuthEnv(options);
  return createHmac("sha256", FINGERPRINT_SALT)
    .update(JSON.stringify([ENV_KEYS.map((key) => env[key] ?? null), helper ?? null]))
    .digest("hex")
    .slice(0, 32);
}

/** 按 Claude Code 的优先级算出这个 Agent 实际用的接口地址和认证方式 */
export async function resolveClaudeApi(options: ClaudeApiOptions = {}): Promise<ClaudeApi> {
  const processEnv = options.env ?? process.env;
  const { env, helper } = resolveClaudeAuthEnv(options);
  if (
    truthy(env.CLAUDE_CODE_USE_BEDROCK) ||
    truthy(env.CLAUDE_CODE_USE_VERTEX) ||
    truthy(env.CLAUDE_CODE_USE_FOUNDRY)
  )
    return { kind: "cloud" };
  const baseUrl = (env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
  if (env.ANTHROPIC_AUTH_TOKEN) {
    const secret = env.ANTHROPIC_AUTH_TOKEN;
    return { kind: "key", baseUrl, headers: { authorization: `Bearer ${secret}` }, secret };
  }
  if (env.ANTHROPIC_API_KEY) {
    const secret = env.ANTHROPIC_API_KEY;
    return { kind: "key", baseUrl, headers: { "x-api-key": secret }, secret };
  }
  if (helper) {
    const secret = (
      await (options.runHelper ?? defaultRunHelper)(helper, { ...processEnv })
    ).trim();
    if (!secret) throw new Error("apiKeyHelper 没有输出密钥");
    // Claude Code 把 apiKeyHelper 的输出同时放进这两个头
    return {
      kind: "key",
      baseUrl,
      headers: { "x-api-key": secret, authorization: `Bearer ${secret}` },
      secret,
    };
  }
  return { kind: "oauth" };
}

export type ClaudeModel = { id: string; label?: string };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** 给人看的失败原因；不带密钥 */
export function describeFetchFailure(error: unknown, host: string, seconds: number): string {
  const failure = error as { name?: string; cause?: { code?: unknown; name?: string } };
  if (failure?.name === "TimeoutError" || failure?.cause?.name === "TimeoutError")
    return `请求 ${host} 超时（${seconds} 秒）`;
  const code = typeof failure?.cause?.code === "string" ? failure.cause.code : undefined;
  if (code) return `连不上 ${host}（${code}）`;
  return `连不上 ${host}（${error instanceof Error ? error.message : String(error)}）`;
}

export function fetchStatusReason(
  status: number,
  host: string,
  detail: string,
  endpoint = "/v1/models",
): string {
  const tail = detail ? `：${detail}` : "";
  if (status === 401) return `${host} 返回 401，密钥无效或已过期${tail}`;
  if (status === 403) return `${host} 返回 403，这个密钥没有列模型的权限${tail}`;
  if (status === 404) return `${host} 返回 404，这个接口不支持列模型（${endpoint}）${tail}`;
  return `${host} 返回 ${status}${tail}`;
}

/** 响应里的错误说明：Anthropic { error: { message } }、OpenAI 同形，或纯文本 */
export async function responseErrorDetail(response: Response): Promise<string> {
  let body = "";
  try {
    body = await response.text();
  } catch {
    return "";
  }
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : (value(parsed.error?.message) ?? value(parsed.message));
    if (message) return message;
  } catch {
    // 不是 JSON
  }
  return body.trim().startsWith("<") ? "" : body.trim();
}

/** 设了 HTTPS_PROXY 等代理时让 fetch 走代理（Node 24.5+ 才有；没有就直连），和 Claude Code 一致 */
export function useEnvProxy(
  env: NodeJS.ProcessEnv,
  setGlobal: ((env: NodeJS.ProcessEnv) => unknown) | undefined,
): void {
  const hasProxy = Object.keys(env).some(
    (key) => /^(https?|all)_proxy$/i.test(key) && value(env[key]),
  );
  if (hasProxy && setGlobal) setGlobal(env);
}

/**
 * GET {base}/v1/models，按 has_more / last_id 翻页取完；整个过程 15 秒超时。
 * 失败抛出看得懂的原因（401、404、超时、连不上），不带密钥
 */
export async function fetchClaudeModels(
  api: Extract<ClaudeApi, { kind: "key" }>,
  fetchImpl: FetchLike = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<ClaudeModel[]> {
  const host = hostOf(api.baseUrl);
  const redact = (text: string) =>
    (api.secret ? text.split(api.secret).join("***") : text).replace(/\s+/g, " ").slice(0, 200);
  const signal = AbortSignal.timeout(timeoutMs);
  const models: ClaudeModel[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = `${api.baseUrl}/v1/models?limit=${PAGE_LIMIT}${
      after ? `&after_id=${encodeURIComponent(after)}` : ""
    }`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "error",
        headers: {
          ...api.headers,
          "anthropic-version": ANTHROPIC_VERSION,
          accept: "application/json",
        },
        signal,
      });
    } catch (error) {
      throw new Error(redact(describeFetchFailure(error, host, Math.ceil(timeoutMs / 1000))));
    }
    if (!response.ok) {
      throw new Error(
        redact(fetchStatusReason(response.status, host, await responseErrorDetail(response))),
      );
    }
    let body: { data?: unknown; has_more?: unknown; last_id?: unknown };
    try {
      body = (await response.json()) as typeof body;
    } catch (error) {
      if ((error as { name?: string })?.name === "TimeoutError")
        throw new Error(`请求 ${host} 超时（${Math.ceil(timeoutMs / 1000)} 秒）`);
      throw new Error(`${host} 返回的不是模型列表（不是 JSON）`);
    }
    if (!Array.isArray(body?.data)) throw new Error(`${host} 返回的不是模型列表（没有 data）`);
    for (const item of body.data as Array<Record<string, unknown> | null>) {
      const id = value(item?.id);
      if (!id) continue;
      const label = value(item?.display_name) ?? value(item?.name);
      models.push({ id, ...(label && label !== id ? { label } : {}) });
    }
    const last = value(body.last_id) ?? models.at(-1)?.id;
    if (body.has_more !== true || !last || last === after || models.length >= MAX_MODELS) break;
    after = last;
  }
  return models;
}

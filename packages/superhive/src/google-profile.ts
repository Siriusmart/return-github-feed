import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { superhiveHome } from "./home-dir.js";
import type { GoogleAgentProvider } from "./hive-protocol.js";
import { AgentNonRetryableError } from "./responder.js";

const API_HINT = "指定的 API 配置不可用，请在设置 → Agent 运行时检查接口地址和密钥。";
const GOOGLE_HINT =
  "当前 Google 登录不可用，请核对这台电脑上的登录状态，或在 Agent 设置中选择 API 配置。";
const UNSUPPORTED_HINT = "当前 CLI 未提供所选认证方式。请检查运行时版本和 Agent 的认证设置。";

/** 诊断仅放行 Hive 自己的固定提示，不转发运行时追加的说明。 */
export function isGoogleAuthHint(message: string) {
  return message === API_HINT || message === GOOGLE_HINT || message === UNSUPPORTED_HINT;
}

export type FixedAuth = {
  method: "oauth-personal" | "gemini-api-key";
  authenticate: boolean;
  hint: string;
  check?: () => void;
};

/** 列模型和正式会话共用同一握手。OAuth 的 authenticate 会打开登录页面，绝不能用它探测登录。 */
export async function verifyFixedAuth(
  auth: FixedAuth,
  methods: unknown,
  authenticate: (method: string) => Promise<unknown>,
) {
  if (!Array.isArray(methods) || !methods.some((item) => item?.id === auth.method))
    throw new AgentNonRetryableError(UNSUPPORTED_HINT);
  if (auth.authenticate) {
    try {
      await authenticate(auth.method);
    } catch {
      // 上游错误可能包含地址、请求头或密钥。
      throw new AgentNonRetryableError(auth.hint);
    }
  }
}

export type GoogleProfile = {
  compact: boolean;
  auth?: FixedAuth;
  env?: Record<string, string>;
};

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const apiStamp = new RegExp(`^${uuid}(?:\\.${uuid})?$`, "i");

/** 命令行只带运行时、配置 ID、版本和工具档。密钥仅由 Server 给对应进程。 */
export function googleProfile(
  provider: GoogleAgentProvider,
  stamp: string | undefined,
  cwd: string,
  inherited: NodeJS.ProcessEnv = process.env,
): GoogleProfile {
  if (stamp === undefined) return { compact: false };
  const [runtime, id, tools, ...rest] = stamp.split(":");
  if (
    runtime !== provider ||
    !id ||
    rest.length ||
    (tools !== undefined && tools !== "compact") ||
    (id !== "cli" && id !== "official" && !apiStamp.test(id))
  ) {
    throw new AgentNonRetryableError("认证配置无效，请在 Agent 设置中重新选择。");
  }
  const compact = tools === "compact";
  if (id === "cli") return { compact };
  const api = id !== "official";
  const hint = api ? API_HINT : GOOGLE_HINT;
  const env: Record<string, string> = {
    NO_BROWSER: "true",
    GEMINI_API_KEY: api ? (inherited.GEMINI_API_KEY ?? "") : "",
    GOOGLE_GEMINI_BASE_URL: api ? (inherited.GOOGLE_GEMINI_BASE_URL ?? "") : "",
    GOOGLE_API_KEY: "",
    GOOGLE_GENAI_USE_VERTEXAI: "",
    GOOGLE_GENAI_USE_GCA: "",
    GOOGLE_APPLICATION_CREDENTIALS: "",
    GOOGLE_CLOUD_ACCESS_TOKEN: "",
    GOOGLE_VERTEX_BASE_URL: "",
    GEMINI_MODEL: "",
    GOOGLE_GENAI_CUSTOM_HEADERS: "",
    GEMINI_CLI_USE_COMPUTE_ADC: "false",
    CLOUD_SHELL: "",
  };
  if (api && (!env.GEMINI_API_KEY?.trim() || !env.GOOGLE_GEMINI_BASE_URL?.trim()))
    throw new AgentNonRetryableError(hint);
  const auth: FixedAuth = {
    method: api ? "gemini-api-key" : "oauth-personal",
    authenticate: api && provider === "agy",
    hint,
  };
  if (provider === "gemini") {
    const home = api
      ? path.join(superhiveHome(), "google-profiles", id)
      : inherited.GEMINI_CLI_HOME || homedir();
    env.GEMINI_CLI_HOME = home;
    env.GEMINI_CLI_AUTH_OVERRIDE = auth.method;
    if (api) env.GEMINI_FORCE_FILE_STORAGE = "true";
    auth.check = () => checkGeminiAuth(auth, home, cwd, inherited);
  }
  return { compact, auth, env };
}

/**
 * Gemini CLI 的 ACP authenticate 会清理旧登录并写 User 设置。API 配置使用专属目录，
 * 只写认证类型，密钥和地址不落盘。Google 只接受已有登录，不调用 authenticate。
 * 新版 CLI 支持进程级 override，仍要核对工作区和系统的高优先级设置以及旧版读取的用户设置。
 */
function checkGeminiAuth(auth: FixedAuth, home: string, cwd: string, inherited: NodeJS.ProcessEnv) {
  const api = auth.method === "gemini-api-key";
  const dir = path.join(home, ".gemini");
  const settings = path.join(dir, "settings.json");
  const system =
    inherited.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    (process.platform === "darwin"
      ? "/Library/Application Support/GeminiCli/settings.json"
      : process.platform === "win32"
        ? "C:\\ProgramData\\gemini-cli\\settings.json"
        : "/etc/gemini-cli/settings.json");
  const defaults =
    inherited.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ||
    path.join(path.dirname(system), "system-defaults.json");
  const conflict = new AgentNonRetryableError(
    "Gemini CLI 的项目或托管设置与所选认证方式冲突，未切换账号。",
  );
  try {
    if (api && !existsSync(settings)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // 同一套配置首次列模型和批量启动可能并发。先写完再发布，不覆盖已存在的设置。
      const temp = path.join(dir, randomUUID() + ".tmp");
      writeFileSync(temp, JSON.stringify({ security: { auth: { selectedType: auth.method } } }), {
        flag: "wx",
        mode: 0o600,
      });
      try {
        linkSync(temp, settings);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        unlinkSync(temp);
      }
    }
    for (const file of new Set([
      settings,
      path.join(cwd, ".gemini", "settings.json"),
      system,
      defaults,
    ])) {
      if (!existsSync(file) && file !== settings) continue;
      const errors: ParseError[] = [];
      const data = parse(readFileSync(file, "utf8"), errors);
      if (errors.length || !data || typeof data !== "object" || Array.isArray(data)) throw conflict;
      const config = data.security?.auth;
      if (file === settings && config?.selectedType !== auth.method)
        throw new AgentNonRetryableError(auth.hint);
      if (
        (config?.selectedType !== undefined && config.selectedType !== auth.method) ||
        (config?.enforcedType !== undefined && config.enforcedType !== auth.method) ||
        config?.useExternal
      )
        throw conflict;
    }
  } catch (error) {
    if (error instanceof AgentNonRetryableError) throw error;
    throw new AgentNonRetryableError(auth.hint);
  }
}

import { AcpRpcError, type AcpResponderOptions } from "./acp-responder.js";
import { classifyAcp, FAILURE_KINDS, type FailureKind } from "./failure.js";
import { isGoogleAuthHint } from "./google-profile.js";
import {
  AgentCancelledError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentUpstreamError,
} from "./responder.js";

// 模型别名、选项和错误原文都可能含有任意私有内容。只允许完整匹配的已知值。
const MODELS = new Set([
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.1-pro",
  "gemini-3-flash",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
]);
const EFFORTS = new Set([
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
]);
const MISSING_CLI = "找不到 agy 命令，请检查安装。";
const STAGES = new Set([
  "startup",
  "initialize",
  "authenticate",
  "session/open",
  "session/new",
  "session/resume",
  "session/load",
  "session/reuse",
  "model",
  "effort",
  "session/set_model",
  "session/set_config_option",
  "session/prompt",
  "executor",
  "session/request_permission",
  "session/cancel",
  "_session/steering",
]);

function known(value: string | undefined, choices: Set<string>) {
  return value && choices.has(value) ? value : "unknown";
}

function category(error: unknown) {
  if (error === undefined) return "none";
  if (error === "permission_denied") return "permission_denied";
  if (error instanceof AgentCancelledError) return "cancelled";
  if (error instanceof AgentSessionInvalidError) return "session_invalid";
  if (
    error instanceof AgentNonRetryableError &&
    (error.message.startsWith("agy 还没有登录") || isGoogleAuthHint(error.message))
  )
    return "auth";
  if (error instanceof AcpRpcError) {
    const status = (error.data as { http_status?: unknown } | undefined)?.http_status;
    if (
      error.code === -32000 ||
      error.code === 401 ||
      error.code === 403 ||
      status === 401 ||
      status === 403 ||
      status === "401" ||
      status === "403"
    )
      return "auth";
  }
  if (!(error instanceof Error)) return "unknown";
  if (error.name === "RequestTimeoutError") return "timeout";
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return "cli_missing";
  const kind =
    error instanceof AgentUpstreamError
      ? error.kind
      : error instanceof AcpRpcError
        ? classifyAcp({ code: error.code, message: error.reason, data: error.data })
        : "unknown";
  return FAILURE_KINDS.includes(kind) ? kind : "unknown";
}

const REASONS: Record<FailureKind, string> = {
  network: "无法连接模型服务",
  rate_limited: "请求受限",
  overloaded: "模型服务繁忙",
  provider_error: "模型服务出错",
  quota: "额度已用完",
  billing: "账户余额不足或付费受限",
  auth: "认证失败",
  model_unavailable: "所选模型不可用",
  context_overflow: "对话超出上下文长度",
  refused: "模型拒绝回答",
  invalid_request: "请求被拒绝",
  session_invalid: "无法恢复会话",
  unknown: "请求失败，原因未知",
};

// 只解析 RPC 和 executor 的明示状态。本地选模也会抛 AgentUpstreamError，里面可能有名为「HTTP 418」的模型。
function httpStatus(stage: string, error: unknown) {
  if (error instanceof AcpRpcError) {
    const status = (error.data as { http_status?: unknown } | undefined)?.http_status;
    for (const value of [error.code, status]) {
      if (value === "401" || value === "403") return Number(value);
      if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599)
        return value;
    }
  } else if (stage !== "executor" || !(error instanceof AgentUpstreamError)) return "unknown";
  const match =
    /(?:\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[ _]?code)?|API error)[ :=]+|\(code\s+)([45]\d\d)\b/i.exec(
      error.message,
    );
  return match ? Number(match[1]) : "unknown";
}

/** 启动与列模型在对话之外，错误会直接显示在设置或 Agent 日志里。 */
export function agyProbeFailure(stage: "version" | "models", error: unknown): string {
  if (category(error) === "cli_missing") return MISSING_CLI;
  if (stage === "version") return "agy 启动版本检查失败，请检查安装。";
  if (error instanceof Error && isGoogleAuthHint(error.message)) return error.message;
  // 保留 ACP 标准的未登录提示，不带运行时附加的账号或命令行。
  if (
    (error instanceof AcpRpcError && error.code === -32000) ||
    (error instanceof Error && error.message === "Authentication required")
  )
    return "Authentication required";
  const status = httpStatus(stage, error);
  return `agy 无法读取模型列表${status === "unknown" ? "" : `（HTTP ${status}）`}。`;
}

/** 只在 agy 的边界替换日志和给 Bridge 的错误。仍由 ACP 按原始证据决定能否重试、是否接回会话。 */
export function agyDiagnostics(
  authHint: string,
  log: (line: string) => void = console.warn,
): NonNullable<AcpResponderOptions["diagnostics"]> {
  return {
    report({ stage, authenticated, model, effort, error }) {
      // 仅 authenticate 成功时能确认使用了 API key。环境里有 key 或握手列出了 OAuth 都不能证明选中了它。
      // 工具定义由 agy 自己取，Hive MCP 取表统计另记。驱动和网关转换后的模型请求不可见。
      log(
        [
          "[hive] agy",
          `stage=${known(stage, STAGES)}`,
          `auth=${authenticated ? "api-key" : "unknown"}`,
          `acpModel=${known(model, MODELS)}`,
          `acpEffort=${known(effort?.toLowerCase(), EFFORTS)}`,
          "modelTools=unknown modelToolBytes=unknown",
          `error=${category(error)}`,
          `http=${httpStatus(stage, error)}`,
        ].join(" "),
      );
    },
    redact(error, stage, rpcError) {
      // Bridge 会把 message / reason 写到日志、任务详情和续接提示里。不能把原始 error 或 cause 带回去。
      if (error instanceof AgentCancelledError) return new AgentCancelledError();
      if (
        error instanceof AgentNonRetryableError &&
        (error.message === `agy 还没有登录：${authHint}` || isGoogleAuthHint(error.message))
      )
        return new AgentNonRetryableError(error.message);
      if (
        error instanceof AgentUpstreamError &&
        error.kind === "auth" &&
        isGoogleAuthHint(error.reason)
      )
        return new AgentUpstreamError(error.reason, error.threadId, error.kind, error.executed);
      const kind = category(error);
      if (kind === "cli_missing") return Object.assign(new Error(MISSING_CLI), { code: "ENOENT" });
      if (kind === "timeout") return new Error("agy 请求超时。");
      const status = httpStatus(stage, rpcError ?? error);
      const description = Object.hasOwn(REASONS, kind)
        ? REASONS[kind as FailureKind]
        : REASONS.unknown;
      const reason = `agy ${description}${status === "unknown" ? "" : `（HTTP ${status}）`}`;
      if (error instanceof AgentSessionInvalidError)
        return new AgentSessionInvalidError(reason, error.executed);
      if (error instanceof AgentUpstreamError)
        return new AgentUpstreamError(
          reason,
          error.threadId,
          FAILURE_KINDS.includes(error.kind) ? error.kind : "provider_error",
          error.executed,
        );
      if (error instanceof AgentNonRetryableError) return new AgentNonRetryableError(reason);
      return new Error(reason);
    },
  };
}

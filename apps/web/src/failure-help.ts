import type { AgentCliTool, FailureKind, Invocation } from "@superhive/protocol";
import { agentProviderLabel } from "./agent-setup";
import { t } from "./i18n";

/**
 * 常见报错翻成人话：调用失败、重试中时，在原始报错上面加一句说清是什么问题、怎么处理，能一键处理的给按钮。
 * 先看报错原文里 CLI 层面的问题（参数不认、命令找不到、没权限、Node 太旧），这些 Bridge 分不出类；
 * 再看 Bridge 给的失败原因（failure.ts 的分类）；没有分类时再从原文认登录、额度、网络这些。
 * 认不出的不硬翻，只留原始报错。
 */

export type FailureHelpKind =
  | "cli_flag"
  | "not_installed"
  | "node_version"
  | "permission"
  | "auth"
  | "quota"
  | "billing"
  | "dns"
  | "network"
  | "rate_limited"
  | "overloaded"
  | "provider_error"
  | "model_unavailable"
  | "context_overflow";

/**
 * 处理按钮：upgrade_cli / install_cli=升级、安装这个 CLI；proxy=网络代理设置；
 * runtime_settings=「Agent 运行时」里这个 CLI 的配置（登录、API key）；retry_model=换个模型重试；logs=查看 Agent 日志
 */
export type FailureAction =
  "upgrade_cli" | "install_cli" | "proxy" | "runtime_settings" | "retry_model" | "logs";

export type FailureHelp = {
  kind: FailureHelpKind;
  /** 几个字的标签（状态条上用） */
  tag: string;
  /** 一句人话：是什么问题 */
  text: string;
  /** 怎么处理 */
  fix: string;
  actions: FailureAction[];
};

const CLI_TOOLS: readonly string[] = [
  "claude",
  "codex",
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
];

/** provider 对应的可升级 CLI；echo 这类内置的没有 */
export function cliToolOf(provider: string | undefined): AgentCliTool | undefined {
  return provider && CLI_TOOLS.includes(provider) ? (provider as AgentCliTool) : undefined;
}

const CLI_FLAG =
  /unrecognized (?:flag|option|argument|arguments|command)|unknown (?:flag|option|argument|arguments|command|subcommand)|unexpected argument|invalid option|未知(?:的)?(?:参数|选项)/i;
/** 「找不到命令」：spawn 的 ENOENT、shell 的 command not found、Windows 的「不是内部或外部命令」 */
const NOT_INSTALLED =
  /spawn \S+ ENOENT|command not found|not recognized as an internal or external command|不是内部或外部命令|找不到\s?\S{0,30}\s?命令|is not installed/i;
/** ENOENT 但说的是某个文件不存在，不是命令没装 */
const ENOENT_ANY = /\bENOENT\b/;
const FILE_MISSING =
  /ENOENT: no such file or directory, (?:open|stat|lstat|scandir|access|mkdir|rename|unlink)/i;
const NODE_VERSION =
  /requires? node(?:\.js)?\s*(?:version\s*)?(?:>=?\s*)?v?\d{2}|unsupported engine|node: bad option|ERR_UNKNOWN_BUILTIN_MODULE/i;
const PERMISSION = /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/i;
const AUTH =
  /invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|(?:missing|no) api key|api key (?:is )?(?:missing|invalid)|token (?:has |is )?(?:expired|revoked)|invalid_grant|unauthori[sz]ed|authentication (?:failed|error|required)|not (?:logged|signed) in|please (?:run \/login|log ?in|sign ?in)|(?:status|HTTP|API Error:?)\s*401|未登录|没有?登录|令牌已过期/i;
const QUOTA =
  /insufficient_quota|quota exceeded|exceeded your (?:current )?quota|usage limit (?:reached|exceeded)|额度已用(?:完|尽)/i;
const BILLING = /credit balance|payment required|余额不足|欠费/i;
const DNS = /ENOTFOUND|EAI_AGAIN|getaddrinfo|no such host|DNS/i;
const NETWORK =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|network (?:error|is unreachable)|proxyconnect|连不上模型服务/i;
const RATE = /rate[ _-]?limit|too many requests|(?:status|HTTP|API Error:?)\s*429|限流/i;
const MODEL =
  /model_not_found|unknown model|invalid model|no such model|model[^.\n]{0,40}(?:does not exist|not found|not supported|is not available)|模型不存在|模型已下线/i;
const CONTEXT =
  /prompt (?:is )?too long|context_length_exceeded|maximum context length|context (?:window|length) exceeded|上下文(?:长度)?超/i;

/** 只靠原文认 CLI 层面的问题 */
function cliKind(text: string): FailureHelpKind | undefined {
  if (CLI_FLAG.test(text)) return "cli_flag";
  if (NOT_INSTALLED.test(text) || (ENOENT_ANY.test(text) && !FILE_MISSING.test(text)))
    return "not_installed";
  if (NODE_VERSION.test(text)) return "node_version";
  if (PERMISSION.test(text)) return "permission";
  return undefined;
}

/** Bridge 的失败原因 → 这里的分类；会话坏了、拒答、请求无效这些原始报错已经够清楚，不再翻 */
function kindOf(failure: FailureKind | undefined, text: string): FailureHelpKind | undefined {
  switch (failure) {
    case "auth":
      return "auth";
    case "quota":
      return "quota";
    case "billing":
      return "billing";
    case "network":
      return DNS.test(text) ? "dns" : "network";
    case "rate_limited":
      return "rate_limited";
    case "overloaded":
      return "overloaded";
    case "provider_error":
      return "provider_error";
    case "model_unavailable":
      return "model_unavailable";
    case "context_overflow":
      return "context_overflow";
    case "session_invalid":
    case "refused":
    case "invalid_request":
      return undefined;
    default:
      break;
  }
  if (QUOTA.test(text)) return "quota";
  if (BILLING.test(text)) return "billing";
  if (DNS.test(text)) return "dns";
  if (NETWORK.test(text)) return "network";
  if (AUTH.test(text)) return "auth";
  if (RATE.test(text)) return "rate_limited";
  if (MODEL.test(text)) return "model_unavailable";
  if (CONTEXT.test(text)) return "context_overflow";
  return undefined;
}

export function explainFailure(input: {
  text?: string | undefined;
  failure?: FailureKind | undefined;
  provider?: string | undefined;
}): FailureHelp | undefined {
  const text = input.text ?? "";
  const kind = cliKind(text) ?? kindOf(input.failure, text);
  if (!kind) return undefined;
  const cli = agentProviderLabel(input.provider);
  const tool = cliToolOf(input.provider);
  const logs: FailureAction[] = ["logs"];
  switch (kind) {
    case "cli_flag":
      return {
        kind,
        tag: t("CLI 版本对不上"),
        text: t(
          "{0} 不认识 SuperHive 传给它的参数：多半是 {0} 版本太旧（也可能太新），和这个版本的 SuperHive 对不上。",
          { 0: cli },
        ),
        fix: t("先把 {0} 升到最新再重试；已经是最新的，再把 SuperHive 升到最新。", { 0: cli }),
        actions: tool ? ["upgrade_cli", ...logs] : logs,
      };
    case "not_installed":
      return {
        kind,
        tag: t("没找到 CLI"),
        text: t("没找到 {0}：这台电脑上没装，或者装了但不在 PATH 里。", { 0: cli }),
        fix: t("装好 {0} 后重启这个 Agent；装在别的目录的，把那个目录加进 PATH。", { 0: cli }),
        actions: tool ? ["install_cli", ...logs] : logs,
      };
    case "node_version":
      return {
        kind,
        tag: t("Node 版本太旧"),
        text: t("这台电脑的 Node 版本太旧，{0} 跑不起来。", { 0: cli }),
        fix: t("把 Node 升到 {0} 要求的版本后重启这个 Agent。", { 0: cli }),
        actions: logs,
      };
    case "permission":
      return {
        kind,
        tag: t("没有权限"),
        text: t("{0} 没有权限读写需要的文件或目录。", { 0: cli }),
        fix: t("在日志里看是哪个路径，检查它的权限和所有者。"),
        actions: logs,
      };
    case "auth":
      return {
        kind,
        tag: tool === "claude" || tool === "codex" ? t("认证失败") : t("登录失效"),
        text: t("{0} 没登录、登录过期，或者 API key 不对。", { 0: cli }),
        fix: t("在终端里重新登录 {0}，或者检查它的 API key，然后点「重试」。", { 0: cli }),
        actions: tool ? ["runtime_settings", ...logs] : logs,
      };
    case "quota":
      return {
        kind,
        tag: t("额度用完"),
        text: t("模型服务的用量额度用完了，自动重试也没用。"),
        fix: t("等额度重置，或者换个模型、换个账号再试。"),
        actions: ["retry_model"],
      };
    case "billing":
      return {
        kind,
        tag: t("余额不足"),
        text: t("模型服务的账户余额不足或欠费。"),
        fix: t("充值、检查账单后点「重试」，或者换个模型。"),
        actions: ["retry_model"],
      };
    case "dns":
      return {
        kind,
        tag: t("连不上模型服务"),
        text: t("域名解析失败（DNS）：这台电脑现在解析不了模型服务的地址。"),
        fix: t(
          "检查网络和 DNS；在国内用海外模型服务时，多半要给本机 Agent 配网络代理。网络恢复后会自动接着做。",
        ),
        actions: ["proxy"],
      };
    case "network":
      return {
        kind,
        tag: t("连不上模型服务"),
        text: t("网络不通：这台电脑连不上模型服务。"),
        fix: t(
          "检查网络；在国内用海外模型服务时，多半要给本机 Agent 配网络代理。网络恢复后会自动接着做。",
        ),
        actions: ["proxy"],
      };
    case "rate_limited":
      return {
        kind,
        tag: t("被限流"),
        text: t("模型服务暂时限流：请求太频繁。"),
        fix: t("稍等会自动重试；一直这样就换个模型或账号。"),
        actions: [],
      };
    case "overloaded":
      return {
        kind,
        tag: t("服务繁忙"),
        text: t("模型服务暂时过载。"),
        fix: t("稍等会自动重试。"),
        actions: [],
      };
    case "provider_error":
      return {
        kind,
        tag: t("服务出错"),
        text: t("模型服务自己出错了（5xx 或连接中断）。"),
        fix: t("稍等会自动重试；一直失败就换个模型。"),
        actions: [],
      };
    case "model_unavailable":
      return {
        kind,
        tag: t("模型用不了"),
        text: t("选的模型用不了：不存在、已下线，或者这个账号没开通。"),
        fix: t("换个模型重试，或者在 Agent 设置里换个模型。"),
        actions: ["retry_model"],
      };
    case "context_overflow":
      return {
        kind,
        tag: t("上下文太长"),
        text: t("这一轮的上下文超出了模型的上限。"),
        fix: t("开一个新话题，或者换个上下文更大的模型。"),
        actions: ["retry_model"],
      };
  }
}

/** 正在等自动重试、自动继续（上一次没成功） */
export function isRetrying(
  invocation: Pick<Invocation, "status" | "failure" | "progress" | "runtime">,
): boolean {
  if (invocation.status !== "running") return false;
  const error = invocation.runtime?.lastError;
  return Boolean(
    invocation.failure ||
    (error && !error.recoveredAt) ||
    /重试|自动继续|retry/i.test(invocation.progress ?? ""),
  );
}

/** 失败、结果未知、重试中的调用能「反馈这个问题」 */
export function canReportInvocation(
  invocation: Pick<Invocation, "status" | "failure" | "progress" | "runtime">,
): boolean {
  return (
    invocation.status === "failed" || invocation.status === "timed_out" || isRetrying(invocation)
  );
}

/** 调用的报错翻成人话；没出问题、认不出的返回 undefined */
export function invocationFailureHelp(
  invocation: Pick<Invocation, "status" | "failure" | "progress" | "runtime" | "detail">,
  provider: string | undefined,
): FailureHelp | undefined {
  if (!canReportInvocation(invocation)) return undefined;
  return explainFailure({
    text: [invocation.detail, invocation.progress].filter(Boolean).join("\n"),
    failure: invocation.failure,
    provider,
  });
}

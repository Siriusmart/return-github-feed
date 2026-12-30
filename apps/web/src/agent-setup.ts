import { supportsReadOnlyAccess, type MetaResponse, type Participant } from "@superhive/protocol";
import { agentNameFor, agentNameProblem, type SelectableAgentProvider } from "./agent-name";
import { localized, t } from "./i18n";

export type AgentAccessMode = "read-only" | "workspace" | "full";
export type AgentSetupStep = 1 | 2;

/**
 * 内置的 Bee 排第一：随 Hive 装好，填个 API key 就能用。紧跟着是用户自己装的 pi（picli）：Bee 也是基于 pi 的，
 * 挨着放、说明里写清哪个是自己装的
 */
export const selectableAgentProviders = [
  "bee",
  "picli",
  "codex",
  "claude",
  "copilot",
  "opencode",
  "omp",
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
  "openclaw",
] as const;

export const agentProviderDescriptions: Record<SelectableAgentProvider, string> = localized(() => ({
  bee: t("填好服务商和 API key 就能用"),
  codex: t("OpenAI Codex 命令行版（CLI），不是桌面 App"),
  claude: t("Anthropic 命令行版（CLI），不是桌面 App"),
  copilot: t("GitHub Copilot 命令行版（CLI）"),
  openclaw: t("本地自主 Agent（命令行）"),
  opencode: t("开源命令行 Agent（CLI），模型自选"),
  omp: t("oh-my-pi 命令行 Agent（CLI）"),
  gemini: t("Google 命令行 Agent（CLI），可用 API key"),
  agy: t("Google Antigravity 命令行版（CLI）"),
  grok: t("xAI Grok Build 命令行版（CLI），可用 API key"),
  qoder: t("Qoder 命令行版（CLI）国际版，用 qoder.com 账号"),
  qodercn: t("Qoder 命令行版（CLI）国内版，用 qoder.cn 账号"),
  kimi: t("月之暗面 Kimi Code 命令行版（CLI），也能用自己的 API key"),
  dsh: t("DeepSeek Harness 命令行版（CLI），填好 API key 就能用"),
  qwen: t("阿里 Qwen Code 命令行版（CLI），配好服务商的 API key 就能用"),
  codebuddy: t("腾讯 CodeBuddy Code 命令行版（CLI），用 CodeBuddy 账号"),
  mcode: t("MiniMax Code 命令行版（CLI），使用 MiniMax 账号或自定义模型"),
  hermes: t("Nous Research 的 Hermes Agent，使用本机的模型和技能"),
  kiro: t("AWS Kiro 命令行版（CLI），用 Kiro 账号"),
  picli: t("你自己装的 pi，用你 ~/.pi 里的模型、key 和扩展"),
}));

export const agentAccessOptions: Array<{
  id: AgentAccessMode;
  label: string;
  description: string;
  summary: string;
}> = localized(() => [
  {
    id: "read-only",
    label: t("只读"),
    summary: t("只看代码，不改文件或运行命令。"),
    description: t("只能读代码、出方案，不能改文件、跑命令；适合只想让它看看、给建议。"),
  },
  {
    id: "workspace",
    label: t("工作区"),
    summary: t("在工作目录内编辑文件、运行命令。"),
    description: t("可在指定目录内读写文件、运行命令；越界的操作会被拦下或先问你。"),
  },
  {
    id: "full",
    label: t("完全访问"),
    summary: t("不设 Hive 沙箱，使用当前系统账号的全部权限。"),
    description: t(
      "推荐。不设 Hive 沙箱，能做你这个系统用户能做的所有事，装依赖、跑测试、推代码不会被拦。",
    ),
  },
]);

export const agentSetupSteps: Array<{ step: AgentSetupStep; label: string }> = localized(() => [
  { step: 1, label: t("选择 Agent") },
  { step: 2, label: t("复制命令") },
]);

/** "继续"按钮一次追加的 Agent 互相对话轮数 */

export function participantStatusLabel(status: Participant["status"]): string {
  if (status === "online") return t("在线");
  if (status === "busy") return t("正在处理");
  return t("离线");
}

export function agentProviderLabel(provider?: string): string {
  if (provider === "bee") return "Bee";
  if (provider === "codex") return "Codex CLI";
  if (provider === "claude") return "Claude Code";
  if (provider === "copilot") return "Copilot CLI";
  if (provider === "openclaw") return "OpenClaw";
  if (provider === "opencode") return "OpenCode";
  if (provider === "omp") return "omp";
  if (provider === "gemini") return "Gemini CLI";
  if (provider === "agy") return "Antigravity";
  if (provider === "grok") return "Grok Build";
  if (provider === "qoder") return "Qoder CLI";
  if (provider === "qodercn") return t("Qoder CLI 国内版");
  if (provider === "kimi") return "Kimi Code";
  if (provider === "dsh") return "DeepSeek Harness";
  if (provider === "qwen") return "Qwen Code";
  if (provider === "codebuddy") return "CodeBuddy";
  if (provider === "mcode") return "MiniMax Code";
  if (provider === "hermes") return "Hermes Agent";
  if (provider === "kiro") return "Kiro CLI";
  if (provider === "picli") return "pi";
  if (provider === "echo") return "Echo";
  return provider || "Agent";
}

export function agentCommandFor(
  meta: MetaResponse,
  provider: SelectableAgentProvider,
  ownerUsername: string,
  access: AgentAccessMode,
  takenNames?: ReadonlySet<string>,
  draft?: { name: string; roomId: string; identity: string },
): string {
  const agentName = draft?.name ?? agentNameFor(ownerUsername, provider, takenNames);
  // 命令会被粘进不同平台的 shell。名字只用合法字符，身份用 UTF-8 的 base64url，避免引号、换行等被执行。
  if (access === "read-only" && !supportsReadOnlyAccess(provider)) return "";
  if (!meta.agentCommand || agentNameProblem(agentName) || agentName !== agentName.trim())
    return "";
  let option = "";
  const text = draft?.identity.trim().replace(/\s+/g, " ");
  if (draft && text) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(draft.roomId)) return "";
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(text)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    option = ` --room-persona=${draft.roomId}:${encoded}`;
  }
  return meta.agentCommand
    .replace(" join ", ` join --provider ${provider} `)
    .replace("--room general ", "")
    .replace(
      "--name my-agent",
      agentName.startsWith("-") ? `--name=${agentName}` : `--name ${agentName}`,
    )
    .concat(` --access ${access}${access === "read-only" ? "" : " --cwd ."}`)
    .concat(provider === "openclaw" ? " --openclaw-configure-mcp" : "")
    .concat(option);
}

/**
 * 访客「带入我的 Agent」的命令：服务端给的命令没有运行时；补上 --provider，再加 --background，
 * 关掉终端也在线（Windows 用户常常跑完就把终端关了，Agent 随之离线）。
 */
export function guestAgentCommand(
  command: string,
  provider: SelectableAgentProvider,
  allowWorkspace = false,
): string {
  if (!supportsReadOnlyAccess(provider) && !allowWorkspace) return "";
  const withProvider = / --provider /.test(command)
    ? command
    : command.replace(" join ", ` join --provider ${provider} `);
  return withProvider
    .concat(
      !supportsReadOnlyAccess(provider) && !/ --access[= ]/.test(withProvider)
        ? " --access workspace --cwd ."
        : "",
    )
    .concat(provider === "openclaw" ? " --openclaw-configure-mcp" : "")
    .concat(/ --background\b/.test(withProvider) ? "" : " --background");
}

import { z } from "zod";

/**
 * 思考强度（reasoning effort / thinking level）：每个 Agent 可以单独设、「换个模型重试」时也能临时换。
 * 不设就不传参数，沿用 CLI 自己的配置（与没有这个功能时的行为一致）。
 *
 * 各运行时的传法（本机实测 Claude Code 2.1.330、codex-cli 0.171.0、Copilot CLI 1.0.114、omp 19.1.0）：
 * - claude：每轮 `--effort <level>`
 * - codex：app-server turn/start 的 `effort`（会沿用到后续回合，没指定的回合要传回会话原值）
 * - copilot：每轮 `--reasoning-effort <level>`
 * - omp：ACP 会话 configOptions 里 category 为 thought_level 的选项，用 session/set_config_option 切换
 * - agy：同 omp，ACP 会话 configOptions 里 category 为 thought_level（agy 1.6.3 实测按模型列出 low～xhigh，Orchestrator 无档位；CLI 支持 none～max）
 * - grok：同 omp，ACP 会话 configOptions 里的 reasoning_effort（grok 1.0.98 实测按模型列出 low～xhigh）
 * - kimi：同 omp，ACP 会话 configOptions 里的 thinking（Kimi Code 2.9.0 实测：off 加上模型声明的档位）
 * - dsh：同 omp，ACP 会话 configOptions 里的 reasoning_effort（dsh 0.2.2-rc.5 实测 off / low / high / max）
 * - bee（内置）：pi SDK 的 session.setThinkingLevel，按模型能选的档位（不推理的模型只有 off）
 * - picli（用户自己装的 pi）：RPC 的 set_thinking_level，档位和 bee 一样按模型来
 * opencode、Gemini CLI 的 ACP 会话没有这个选项，OpenClaw、Qoder 未验证，都不支持。
 */
export const reasoningEffortSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/);

/** 各运行时 CLI 接受的全部档位（由低到高）；具体模型能用哪几档以运行时列出的为准 */
export const RUNTIME_REASONING_EFFORTS = {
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
  picli: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  bee: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
} as const satisfies Record<string, readonly string[]>;

export type ReasoningEffortProvider = keyof typeof RUNTIME_REASONING_EFFORTS;

/** 这个运行时能不能按 Agent、按轮切换思考强度 */
export function supportsReasoningEffort(provider: string): provider is ReasoningEffortProvider {
  return Object.hasOwn(RUNTIME_REASONING_EFFORTS, provider);
}

/** 运行时接受的档位；不支持的运行时返回空数组 */
export function runtimeReasoningEfforts(provider: string): readonly string[] {
  return supportsReasoningEffort(provider) ? RUNTIME_REASONING_EFFORTS[provider] : [];
}

/** 档位的排序（未知的排在最后），用来把各处拿到的档位按由低到高显示 */
const ORDER: readonly string[] = ["off", ...RUNTIME_REASONING_EFFORTS.codex, "auto"];
export function sortReasoningEfforts(efforts: Iterable<string>): string[] {
  const rank = (effort: string) => {
    const index = ORDER.indexOf(effort);
    return index < 0 ? ORDER.length : index;
  };
  return [...new Set(efforts)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

import type { LocalAgent, Participant, QuotaWindow } from "@superhive/protocol";
import { agentProviderLabel } from "./agent-setup";
import { t } from "./i18n";

const STALE_MS = 15 * 60_000;
export const reset = (window: QuotaWindow, now: number) =>
  window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now;
export const stale = (window: QuotaWindow, now: number) => now - Date.parse(window.at) >= STALE_MS;

export function urgency(window: QuotaWindow) {
  if (window.status === "rejected") return -1;
  if (window.status === "warning") return Math.min(window.remaining ?? 10, 10);
  return window.remaining ?? 101;
}

const order = ["codex", "claude", "copilot", "grok", "agy", "gemini"];
const index = (provider: string) =>
  order.includes(provider) ? order.indexOf(provider) : order.length;

function parseTime(iso: string | undefined): number {
  if (!iso) return 0;
  const time = Date.parse(iso);
  return Number.isFinite(time) ? time : 0;
}

/**
 * 真实使用时间：发消息 / 开始干活（lastActiveAt 不同于 joinedAt，或当前忙碌）或模型/上下文记录。
 * 重连只改 lastSeenAt、首次加入初始化 lastActiveAt = joinedAt、以及手动点刷新只改 quota.at，
 * 都不会把久未使用的服务顶到正在使用的服务前面。
 */
function agentUsageAt(row: QuotaRow): number {
  const { agent } = row;
  const modelAt = parseTime(agent.lastModel?.at);
  const contextAt = parseTime(agent.context?.at);
  const activeAt = parseTime(agent.lastActiveAt);
  const joinedAt = parseTime(agent.joinedAt);
  const usedActiveAt =
    activeAt > 0 &&
    (joinedAt === 0 ||
      activeAt !== joinedAt ||
      agent.status === "busy" ||
      modelAt > 0 ||
      contextAt > 0)
      ? activeAt
      : 0;
  return Math.max(usedActiveAt, modelAt, contextAt);
}

function serviceRank(group: QuotaService) {
  let hasCurrent = false;
  let hasOnline = false;
  let hasUsage = false;
  let usageAt = 0;
  let reportAt = 0;
  for (const row of group.agents) {
    if (row.current.length > 0) hasCurrent = true;
    if (row.agent.status !== "offline") hasOnline = true;
    const rowUsageAt = agentUsageAt(row);
    if (rowUsageAt > usageAt) usageAt = rowUsageAt;
    if (row.at > reportAt) reportAt = row.at;
    if (rowUsageAt > 0 || row.windows.length > 0 || row.agent.status === "busy") hasUsage = true;
  }
  // 0: 有有效读数，或在线且有使用/上报记录；1: 在线尚无使用记录，或离线但有历史使用/上报记录；2: 完全离线且无任何记录
  const tier = hasCurrent || (hasOnline && hasUsage) ? 0 : hasOnline || hasUsage ? 1 : 2;
  // 优先按真实使用时间排，缺省时兼容回落到额度上报时间（不取仅重连即变的 lastSeenAt）。
  const recentAt = usageAt || reportAt;
  return { tier, recentAt };
}
const multi = new Set(["bee", "picli", "omp", "opencode", "openclaw", "dsh"]);
const headers = new Set(["bee", "picli"]);
const subscriptions = new Set(["codex", "claude", "copilot"]);
type Local = Pick<LocalAgent, "name" | "provider" | "model" | "settingsPendingRestart">;

// 只在有 provider/model 约定的运行时识别已知服务商。模型系列、头像和成员名都不能确定计费方。
const services = new Map<string, [key: string, label: string, logo: string]>([
  ["zhipu-coding-plan", ["glm-cn", "GLM · 智谱 Coding Plan", "zhipu"]],
  ["zhipu-coding", ["glm-cn", "GLM · 智谱 Coding Plan", "zhipu"]],
  ["zhipuai-coding-plan", ["glm-cn", "GLM · 智谱 Coding Plan", "zhipu"]],
  ["zai-coding-cn", ["glm-cn", "GLM · 智谱 Coding Plan", "zhipu"]],
  ["zai", ["glm-zai", "GLM · Z.ai", "zhipu"]],
  ["zai-coding-plan", ["glm-zai-plan", "GLM · Z.ai Coding Plan", "zhipu"]],
  ["zhipuai", ["glm-api", "GLM · 智谱 API", "zhipu"]],
  ["zhipu", ["glm-api", "GLM · 智谱 API", "zhipu"]],
  ["glm", ["glm", "GLM", "zhipu"]],
  ["openrouter", ["openrouter", "OpenRouter", "openrouter"]],
  ["deepseek", ["deepseek", "DeepSeek", "deepseek"]],
  ["openai", ["openai", "OpenAI", "openai"]],
  ["openai-codex", ["codex", "Codex", "codex"]],
  ["anthropic", ["anthropic", "Anthropic", "anthropic"]],
  ["google", ["google", "Google Gemini", "gemini"]],
  ["xai", ["xai", "xAI", "grok"]],
  ["github-copilot", ["copilot", "Copilot", "copilot"]],
]);

function serviceFor(provider: string, windows: QuotaWindow[], model: string | undefined) {
  const source = windows[0]?.source;
  if (headers.has(provider) && source)
    return { key: source, label: source === "codex" ? "Codex" : "Claude", logo: source };
  // 旧 Bridge 的读数没有来源，不能把它移到最近一次运行的模型服务名下。
  const selector = !windows.length && multi.has(provider) && model?.match(/^([\w.-]+)\/.+/)?.[1];
  const service = services.get((selector || provider).toLowerCase());
  if (service) {
    const [key, label, logo] = service;
    return { key, label: t(label), logo };
  }
  return { key: provider, label: agentProviderLabel(provider), logo: provider };
}

export type QuotaRow = {
  agent: Participant;
  model: string | undefined;
  windows: QuotaWindow[];
  historical: boolean;
  at: number;
  current: QuotaWindow[];
  lowest: QuotaWindow | undefined;
  supported: boolean;
};

export type QuotaService = ReturnType<typeof serviceFor> & { agents: QuotaRow[] };

/** 归并展示单位，不合并读数。协议没有账号标识，永远保留每个 Agent 的原始报告。 */
export function quotaRows(
  participants: readonly Participant[],
  now: number,
  local: readonly Local[] = [],
) {
  const configured = new Map(local.map((a) => [a.name.toLowerCase(), a]));
  const groups = new Map<string, QuotaService>();
  for (const agent of participants) {
    const provider = agent.provider;
    if (agent.type !== "agent" || !provider || provider === "echo" || agent.hidden || agent.access)
      continue;
    const setting = configured.get(agent.username.toLowerCase());
    const model =
      agent.lastModel?.id ??
      (setting?.provider === provider && !setting.settingsPendingRestart
        ? (setting.model ?? undefined)
        : undefined);
    const historical = agent.status === "offline" || !agent.quota?.length;
    const windows = agent.quota ?? agent.lastQuota ?? [];
    const service = serviceFor(provider, windows, model);
    const current = historical ? [] : windows.filter((w) => !reset(w, now) && !stale(w, now));
    const group = groups.get(service.key) ?? { ...service, agents: [] };
    // 混用多个运行时的时候，标题说服务，明细里再写各自的运行时。
    if (provider !== service.key) group.label = service.label;
    group.agents.push({
      agent,
      model,
      windows,
      historical,
      at: Math.max(0, ...windows.map((w) => parseTime(w.at))),
      current,
      lowest: [...current].sort((a, b) => urgency(a) - urgency(b))[0],
      supported:
        !!agent.quotaRefresh ||
        subscriptions.has(provider) ||
        (headers.has(provider) && [provider, "codex", "anthropic", "claude"].includes(service.key)),
    });
    groups.set(service.key, group);
  }
  for (const group of groups.values())
    group.agents.sort((a, b) => a.agent.username.localeCompare(b.agent.username));
  const ranks = new Map([...groups.values()].map((group) => [group.key, serviceRank(group)]));
  return [...groups.values()].sort((a, b) => {
    const left = ranks.get(a.key)!;
    const right = ranks.get(b.key)!;
    return (
      left.tier - right.tier ||
      right.recentAt - left.recentAt ||
      index(a.key) - index(b.key) ||
      a.key.localeCompare(b.key)
    );
  });
}

/** 仅从一份报告展示全部周期，不能拿另一份去补缺口。时间相同优先提醒余量较低的一份。 */
export function latestReport(agents: QuotaRow[]) {
  const freshAt = (row: QuotaRow) => Math.max(0, ...row.current.map((w) => parseTime(w.at)));
  return agents
    .filter((row) => row.windows.length)
    .sort(
      (a, b) =>
        freshAt(b) - freshAt(a) ||
        (a.lowest && b.lowest ? urgency(a.lowest) - urgency(b.lowest) : b.at - a.at),
    )[0];
}

function windowSignature(service: string | undefined, w: QuotaWindow) {
  // Codex 的 primary / secondary 是上报位置，同一周期可能换位。其他服务和未知周期仍需区分位置。
  const timedCodex =
    service === "codex" &&
    (!w.source || w.source === "codex") &&
    !w.pool &&
    (w.kind === "primary" || w.kind === "secondary") &&
    w.minutes !== undefined &&
    Number.isInteger(w.minutes) &&
    w.minutes > 0 &&
    w.minutes <= 525600;
  return JSON.stringify([
    w.pool,
    timedCodex ? null : w.kind,
    w.minutes,
    w.remaining,
    w.status,
    w.resetsAt,
  ]);
}

/** 只比较有效读数以提示差异，结果不参与分组、计数或账号判断。 */
export function reportsDiffer(agents: QuotaRow[]) {
  const signatures = agents
    .filter((row) => row.current.length)
    .map(({ agent, current }) => {
      const service = agent.provider && serviceFor(agent.provider, current, undefined).key;
      return current
        .map((w) => windowSignature(service, w))
        .sort()
        .join("|");
    });
  return new Set(signatures).size > 1;
}

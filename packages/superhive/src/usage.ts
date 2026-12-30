import type { AgentUsage, UsageBuckets } from "./hive-protocol.js";

const MAX_TOKENS = 1_000_000_000_000;
const MAX_MODEL_LENGTH = 120;
const MAX_EFFORT_LENGTH = 32;

/** 与 agentUsageSchema 一致。脱敏可能让标签变长，超限时只省略该字段，避免整条终态和用量被拒。 */
export function omitOversizedUsageLabels(usage: AgentUsage): AgentUsage {
  const dropModel = (usage.model?.length ?? 0) > MAX_MODEL_LENGTH;
  const dropEffort = (usage.effort?.length ?? 0) > MAX_EFFORT_LENGTH;
  if (!dropModel && !dropEffort) return usage;
  const result = { ...usage };
  if (dropModel) delete result.model;
  if (dropEffort) delete result.effort;
  return result;
}

/** 单次请求：四个桶，外加 1 小时缓存写入与本机观测到的时间 */
type RequestUsage = UsageBuckets & { cacheWrite1hTokens: number; firstAt: number; lastAt: number };
export type UsageInput = Partial<UsageBuckets> & { cacheWrite1hTokens?: number };
const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), MAX_TOKENS)
    : 0;

/**
 * 汇总一轮里每次模型请求的真实用量。只保留 token 数、模型名和 Runtime 自报费用，
 * 不含任何正文；同一请求会多次上报（流式开始、结束、完整消息），按请求 ID 取各桶最大值。
 */
export class UsageAccumulator {
  private readonly requests = new Map<string, RequestUsage>();
  private order: string[] = [];
  private model: string | undefined;
  private effort: string | undefined;
  private contextWindow: number | undefined;
  /** Runtime 是否区分了 5 分钟 / 1 小时缓存写入 */
  private ttlKnown = false;

  constructor(private readonly now: () => number = Date.now) {}

  /** 最近新增的非空请求。早先请求的重复推送不会改变顺序。 */
  get lastRequestId(): string | undefined {
    return this.order.at(-1);
  }

  request(id: string, usage: UsageInput): void {
    const at = this.now();
    if (!this.requests.has(id)) {
      if (this.requests.size >= 10_000) return;
      // 全零的「请求」不是真实调用（例如 Claude Code 本地合成的错误提示）
      if (
        !count(usage.inputTokens) &&
        !count(usage.cacheWriteTokens) &&
        !count(usage.cacheReadTokens) &&
        !count(usage.outputTokens)
      )
        return;
      this.order.push(id);
      this.requests.set(id, {
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        cacheWrite1hTokens: 0,
        firstAt: at,
        lastAt: at,
      });
    }
    const current = this.requests.get(id)!;
    current.lastAt = at;
    if (usage.cacheWrite1hTokens !== undefined) this.ttlKnown = true;
    for (const key of [
      "inputTokens",
      "cacheWriteTokens",
      "cacheReadTokens",
      "outputTokens",
      "cacheWrite1hTokens",
    ] as const) {
      current[key] = Math.max(current[key], count(usage[key]));
    }
  }

  setModel(model: unknown): void {
    // Claude Code 本地生成的错误提示用 <synthetic> 作模型名，不是真实调用
    if (typeof model === "string" && model.trim() && !model.startsWith("<")) {
      this.model = model.trim().slice(0, MAX_MODEL_LENGTH);
    }
  }

  /** 这一轮实际用的思考强度（Runtime 报出的会话当前值，或这一轮传进去的） */
  setEffort(effort: unknown): void {
    if (typeof effort === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(effort)) this.effort = effort;
  }

  setContextWindow(tokens: unknown): void {
    const value = count(tokens);
    if (value) this.contextWindow = value;
  }

  /**
   * 本轮用量。一次模型请求都没有观测到时返回全零（requests=0），与「没有采集」区分开；
   * Runtime 中途失败时也可以调用，拿到失败前已经发生的部分。
   */
  finish(previousRequestIds?: ReadonlySet<string>): AgentUsage {
    const requests = this.order.map((id) => this.requests.get(id)!);
    // 冷续接时旧轮读数可能晚到。只核对首笔，在计算时间、上下文和各桶前排除重报。
    if (this.order.length && previousRequestIds?.has(this.order[0]!)) requests.shift();
    const summed = requests.reduce<UsageBuckets>(
      (sum, item) => ({
        inputTokens: sum.inputTokens + item.inputTokens,
        cacheWriteTokens: sum.cacheWriteTokens + item.cacheWriteTokens,
        cacheReadTokens: sum.cacheReadTokens + item.cacheReadTokens,
        outputTokens: sum.outputTokens + item.outputTokens,
      }),
      { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 },
    );
    const totals = summed;
    const context = (item: UsageBuckets) =>
      item.inputTokens + item.cacheWriteTokens + item.cacheReadTokens;
    const first = requests[0];
    return {
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      inputTokens: Math.min(totals.inputTokens, MAX_TOKENS),
      cacheWriteTokens: Math.min(totals.cacheWriteTokens, MAX_TOKENS),
      cacheReadTokens: Math.min(totals.cacheReadTokens, MAX_TOKENS),
      outputTokens: Math.min(totals.outputTokens, MAX_TOKENS),
      requests: requests.length,
      ...(first
        ? {
            firstRequest: {
              inputTokens: first.inputTokens,
              cacheWriteTokens: first.cacheWriteTokens,
              cacheReadTokens: first.cacheReadTokens,
            },
          }
        : {}),
      peakContextTokens: Math.max(0, ...requests.map(context)),
      // 最后一次请求的上下文：这一轮结束时会话有多大（压缩过的话是压缩后的）
      ...(requests.length > 0
        ? { lastContextTokens: context(requests[requests.length - 1]!) }
        : {}),
      peakCacheWriteTokens: Math.max(0, ...requests.map((item) => item.cacheWriteTokens)),
      ...(this.ttlKnown
        ? {
            cacheWrite1hTokens: Math.min(
              requests.reduce((sum, item) => sum + item.cacheWrite1hTokens, 0),
              MAX_TOKENS,
            ),
          }
        : {}),
      ...(first
        ? {
            firstRequestAt: new Date(
              Math.min(...requests.map((item) => item.firstAt)),
            ).toISOString(),
            lastRequestAt: new Date(Math.max(...requests.map((item) => item.lastAt))).toISOString(),
          }
        : {}),
      ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
    };
  }
}

/** Anthropic 风格 usage：input_tokens 已不含缓存部分；cache_creation 里区分 5 分钟与 1 小时写入 */
export function anthropicBuckets(value: unknown): UsageInput | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const creation = usage.cache_creation as Record<string, unknown> | null | undefined;
  return {
    ...(creation && typeof creation === "object"
      ? { cacheWrite1hTokens: count(creation.ephemeral_1h_input_tokens) }
      : {}),
    inputTokens: count(usage.input_tokens),
    cacheWriteTokens: count(usage.cache_creation_input_tokens),
    cacheReadTokens: count(usage.cache_read_input_tokens),
    outputTokens: count(usage.output_tokens),
  };
}

/** 网关偶尔返回零总数时，线程累计总数可能停在非零值，各分项却还在增长。 */
export function codexUsageKey(total: unknown): string | undefined {
  if (!total || typeof total !== "object") return;
  const value = total as Record<string, unknown>;
  const parts = [
    count(value.totalTokens),
    count(value.inputTokens),
    count(value.cachedInputTokens),
    count(value.cacheWriteInputTokens),
    count(value.outputTokens),
  ];
  return parts.some(Boolean) ? parts.join("/") : undefined;
}

/** OpenAI/Codex 风格 usage：inputTokens 包含命中缓存的部分，这里拆成互斥的桶 */
export function codexBuckets(value: unknown): Partial<UsageBuckets> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const cached = count(usage.cachedInputTokens);
  const written = count(usage.cacheWriteInputTokens);
  return {
    inputTokens: Math.max(0, count(usage.inputTokens) - cached - written),
    cacheWriteTokens: written,
    cacheReadTokens: cached,
    outputTokens: count(usage.outputTokens),
  };
}

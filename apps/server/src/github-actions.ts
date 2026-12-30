import { githubRepositorySchema } from "@superhive/protocol";
import { z } from "zod";
import type { FetchFn } from "./proxy-fetch.js";
import { ToolInputError } from "./tool-input-error.js";

export const POLL_MS = 2 * 60_000;

type Target = { repository: string; runId: number; runAttempt?: number };

// 只从原链接提取路径参数。禁止用户信息、查询串、片段、相对路径、转义和重定向。
export function parseRunUrl(url: string): Target {
  const match =
    /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d._-]{1,100})\/actions\/runs\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,8}))?\/?$/i.exec(
      url,
    );
  if (
    !match ||
    !githubRepositorySchema.safeParse(match[1] + "/" + match[2]).success ||
    !Number.isSafeInteger(Number(match[3]))
  ) {
    throw new ToolInputError(
      "请提供公开仓库的 GitHub Actions 运行链接 https://github.com/owner/repo/actions/runs/123（可带 /attempts/1）。",
    );
  }
  return {
    repository: match[1] + "/" + match[2],
    runId: Number(match[3]),
    ...(match[4] ? { runAttempt: Number(match[4]) } : {}),
  };
}

export const repositorySchema = z.object({
  id: z.number().int().positive().safe(),
  full_name: githubRepositorySchema,
  private: z.literal(false),
  visibility: z.literal("public").optional(),
});

const runSchema = z.object({
  id: z.number().int().positive().safe(),
  repository: repositorySchema,
  run_attempt: z.number().int().positive().safe(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  name: z.string().nullable(),
  status: z.string().regex(/^[a-z_]{1,64}$/),
  conclusion: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .nullable(),
});

type Check =
  { kind: "run"; run: z.infer<typeof runSchema> } | { kind: "unavailable" } | { kind: "retry" };

export async function checkRun(
  fetch: FetchFn,
  target: Target,
  signal: AbortSignal,
  now: () => number,
  backoff: (until: number) => void,
): Promise<Check> {
  const attempt = target.runAttempt ? "/attempts/" + target.runAttempt : "";
  const url =
    "https://api.github.com/repos/" + target.repository + "/actions/runs/" + target.runId + attempt;
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { Accept: "application/vnd.github+json", "User-Agent": "SuperHive" },
    });
    if (signal.aborted) return { kind: "retry" };
    // 匿名请求共用出口 IP 的额度，剩余 0（即使这次请求成功）也要让所有跟踪退避。
    const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    const wait = Number(response.headers.get("retry-after")) * 1000;
    let limited = response.status === 429 || exhausted || wait > 0;
    // 二级限流可能只在 403 的 message 里说明，不能把普通权限拒绝当成全局限流。
    if (response.status === 403 && !limited) {
      const body = await response.json().catch(() => null);
      if (signal.aborted) return { kind: "retry" };
      limited =
        typeof body?.message === "string" &&
        /\b(?:secondary rate limit|rate limit exceeded)\b/i.test(body.message);
    }
    if (limited) {
      // 有明确的恢复时刻就按它复查。再强加两分钟，可能越过这条订阅的截止时间。
      const at = now();
      const until = Math.max(
        Number.isFinite(wait) && wait > 0 ? at + wait : 0,
        exhausted && Number.isFinite(reset) ? reset : 0,
      );
      backoff(until > at ? until : at + POLL_MS);
    }
    if (!response.ok) {
      if (!response.bodyUsed) await response.body?.cancel();
      return limited || response.status >= 500 || response.status === 408
        ? { kind: "retry" }
        : { kind: "unavailable" };
    }
    const parsed = runSchema.safeParse(await response.json());
    if (!parsed.success) return { kind: "unavailable" };
    const run = parsed.data;
    if (
      run.id !== target.runId ||
      run.repository.full_name.toLowerCase() !== target.repository.toLowerCase() ||
      (target.runAttempt && run.run_attempt !== target.runAttempt)
    )
      return { kind: "unavailable" };
    return { kind: "run", run };
  } catch {
    // 网络/响应错误不传递给 Agent，避免带出代理、凭据或第三方响应正文。
    return { kind: "retry" };
  }
}

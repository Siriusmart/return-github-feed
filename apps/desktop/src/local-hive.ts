/**
 * 主进程向本机 Hive 要 /api/local 接口的数据（选附件时查房间工作区、重启前查 Agent 忙闲），
 * 也往里写一点（把访客身份同步给本机 Hive，见 guest-rooms-sync.ts）。
 * 本机凭证优先从数据目录的 local-secret 读取（与 Server 约定，避免默认模式下无凭证调 /api/local/session 拿不到）；
 * 读不到时再退回 GET /api/local/session（兼容旧版 Server 或 --trust-loopback），缓存起来；
 * Hive 重启换了凭证（401）就重取一次。
 */

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 给浏览器打开本机页面时拼上 `#local=<密钥>`，让浏览器立刻换成本机 HttpOnly cookie */
export function localBrowserUrl(origin: string, secret: string | undefined): string {
  const trimmed = secret?.trim();
  if (!trimmed) return origin;
  return `${origin.replace(/\/$/, "")}/#local=${encodeURIComponent(trimmed)}`;
}

/** GET 一个 /api/local 接口，返回 JSON；没有地址、本机会话关着、请求失败或超时都是 undefined */
export type LocalHiveGet = (pathname: string) => Promise<unknown>;

/** 发一个 /api/local 请求（带 JSON 请求体时是 POST），返回 JSON；出任何问题都是 undefined */
export type LocalHiveRequest = (pathname: string, body?: unknown) => Promise<unknown>;

export function createLocalHiveGet(options: {
  origin: () => string | undefined;
  fetch: FetchLike;
  localSecret?: () => string | undefined;
  timeoutMs?: number;
}): LocalHiveGet {
  const request = createLocalHiveRequest(options);
  return (pathname) => request(pathname);
}

export function createLocalHiveRequest(options: {
  origin: () => string | undefined;
  fetch: FetchLike;
  localSecret?: () => string | undefined;
  timeoutMs?: number;
}): LocalHiveRequest {
  let cached: { origin: string; token: string } | undefined;
  const timeoutMs = options.timeoutMs ?? 2_000;

  async function request(url: string, headers?: Record<string, string>, body?: unknown) {
    return options.fetch(url, {
      ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
      ...(headers
        ? {
            headers: {
              ...headers,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
          }
        : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async function ownerToken(origin: string, fresh: boolean): Promise<string | undefined> {
    if (!fresh && cached?.origin === origin) return cached.token;
    const secret = options.localSecret?.()?.trim();
    if (secret) {
      cached = { origin, token: secret };
      return secret;
    }
    const response = await request(`${origin}/api/local/session`);
    if (!response.ok) return undefined;
    const body = (await response.json()) as { enabled?: unknown; ownerToken?: unknown };
    if (body?.enabled !== true || typeof body.ownerToken !== "string") return undefined;
    cached = { origin, token: body.ownerToken };
    return body.ownerToken;
  }

  return async (pathname, body) => {
    const origin = options.origin();
    if (!origin) return undefined;
    try {
      for (const fresh of [false, true]) {
        const token = await ownerToken(origin, fresh);
        if (!token) return undefined;
        const response = await request(`${origin}${pathname}`, { "x-hive-owner": token }, body);
        if (response.status === 401 && !fresh) continue;
        if (!response.ok) return undefined;
        return await response.json();
      }
    } catch {
      // Hive 没起好、超时
    }
    return undefined;
  };
}

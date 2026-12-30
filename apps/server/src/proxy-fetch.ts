import { fetch as undiciFetch, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from "undici";

/**
 * Server 自己联网（拉 models.dev 这类公开数据）时按底栏「网络代理」走：
 * 给一个取当前代理的函数，返回一个和 fetch 同形的函数。没有代理、或目标在 NO_PROXY 里时直连。
 * 用 undici 自己的 fetch + dispatcher：Node 内置 fetch 不认代理设置，也不支持 socks。
 */
export type ProxyTarget = { url?: string | undefined; noProxy?: string | undefined };

export type FetchFn = (
  url: string,
  init?: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    redirect?: "follow" | "error" | "manual";
  },
) => Promise<Response>;

/** 网址的 host 在不在 NO_PROXY 里：* 全部直连；.example.com / example.com 都匹配子域名；可带端口 */
export function bypassesProxy(target: URL, noProxy: string | undefined): boolean {
  return hostBypassesProxy(
    target.hostname,
    target.port || (target.protocol === "https:" ? "443" : "80"),
    noProxy,
  );
}

/** 同上，直接给主机和端口（邮件服务器这类不是网址的连接用） */
export function hostBypassesProxy(
  hostname: string,
  targetPort: string | number,
  noProxy: string | undefined,
): boolean {
  if (!noProxy) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = String(targetPort);
  for (const raw of noProxy.split(/[,\s]+/)) {
    let item = raw.trim().toLowerCase();
    if (!item) continue;
    if (item === "*") return true;
    const portMatch = /^(.*):(\d+)$/.exec(item);
    if (portMatch && !item.includes("]")) {
      if (portMatch[2] !== port) continue;
      item = portMatch[1]!;
    }
    item = item.replace(/^\*?\./, "");
    if (host === item || host.endsWith(`.${item}`)) return true;
  }
  return false;
}

export function proxiedFetch(proxy: () => ProxyTarget | undefined): FetchFn {
  const agents = new Map<string, Dispatcher>();
  const dispatcherFor = (url: string): Dispatcher => {
    let agent = agents.get(url);
    if (!agent) {
      agent = /^socks5?h?:/i.test(url) ? new Socks5ProxyAgent(url) : new ProxyAgent(url);
      agents.set(url, agent);
    }
    return agent;
  };
  return async (url, init) => {
    let target: ProxyTarget | undefined;
    try {
      target = proxy();
    } catch {
      target = undefined;
    }
    const useProxy = target?.url && !bypassesProxy(new URL(url), target.noProxy);
    const response = await undiciFetch(url, {
      ...(init?.signal ? { signal: init.signal } : {}),
      ...(init?.headers ? { headers: init.headers } : {}),
      ...(init?.redirect ? { redirect: init.redirect } : {}),
      ...(useProxy ? { dispatcher: dispatcherFor(target!.url!) } : {}),
    });
    return response as unknown as Response;
  };
}

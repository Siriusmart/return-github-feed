import { serverText, type ServerText } from "@superhive/protocol";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";

/**
 * 判断一个 HTTP 请求是否来自 Hive Server 所在的这台电脑本身。
 *
 * 1. 网络层校验（checkLocalRequest）：
 * - 对端地址必须是回环地址或本机网卡地址（允许用局域网 IP 访问自己）
 * - 经过反向代理或 CDN 的请求一律拒绝（PROXY_HEADERS）：同机代理会让所有外部访问者看起来都像本机
 * - Host 必须是 localhost 或本机 IP 字面量：DNS rebinding 时 Host 是攻击者的域名
 * - 带 Origin 时其主机也必须属于本机，且端口与页面所访问的端口一致（或是登记过的网页端口，例如 dev 时的 Vite）：
 *   拦住恶意网页从浏览器里发起的跨站请求，包括同一台电脑上别的端口跑着的网页
 *
 * 2. 本机密钥校验（checkLocalOwnerRequest，默认开启）：
 * - 纯 TCP 转发（frp tcp、ssh -R、socat、未加转发头的 nginx）进入本机时对端同样是 127.0.0.1 且 Host 可伪造，
 *   因此默认模式下「本机房主」必须同时通过网络层校验，并携带 Server 启动时写入数据目录（local-secret）的密钥
 *   （经 HttpOnly、SameSite=Strict 的 cookie 或 X-Hive-Owner 请求头）；仅在显式开启 --trust-loopback 时退回旧行为。
 */

export type LocalRequestLike = {
  /** agentTunnel：经「接入远端 Agent」的长连接转进来的请求（agent-tunnel.ts 的 TunnelStream），一律不算本机 */
  socket: { remoteAddress?: string | undefined; agentTunnel?: boolean };
  headers: Record<string, string | string[] | undefined>;
};

export type LocalCheck = { local: true } | { local: false; reason: ServerText };

export const LOCAL_COOKIE_NAME = "hive_local";
export const LOCAL_SECRET_FILENAME = "local-secret";
export const OWNER_HEADER = "x-hive-owner";

export const PROXY_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "fastly-client-ip",
  "cdn-loop",
] as const;
const PROXY_HEADER_SET = new Set<string>(PROXY_HEADERS);
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** 去掉 IPv4-mapped 前缀与 IPv6 方括号，统一成小写 */
function normalizeAddress(address: string): string {
  const unbracketed = address.replace(/^\[|\]$/g, "").toLowerCase();
  return unbracketed.startsWith("::ffff:") ? unbracketed.slice(7) : unbracketed;
}

function isLoopback(address: string): boolean {
  return LOOPBACK_NAMES.has(address) || /^127\./.test(address);
}

/** 本机所有网卡地址；每次现取，网卡变化（换 Wi-Fi、开 VPN）后无需重启 */
export function localAddresses(): Set<string> {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(normalizeAddress(entry.address));
  }
  return addresses;
}

function hostnameOf(value: string, withScheme: boolean): string | undefined {
  return parse(value, withScheme)?.hostname;
}

function parse(value: string, withScheme: boolean): { hostname: string; port: string } | undefined {
  try {
    const url = new URL(withScheme ? value : `http://${value}`);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { hostname: normalizeAddress(url.hostname), port };
  } catch {
    return undefined;
  }
}

export function checkLocalRequest(
  request: LocalRequestLike,
  addresses: Set<string> = localAddresses(),
  /** 除了 Host 的端口，还允许哪些端口上的本机网页（dev 时的 Vite 端口） */
  options: { originPorts?: readonly string[] } = {},
): LocalCheck {
  const isSelf = (address: string) => isLoopback(address) || addresses.has(address);

  // 隧道里的请求本来就没有对端地址，这里再明确拦一道：以后哪天给它填了地址也不会被当成本机
  if (request.socket.agentTunnel === true)
    return { local: false, reason: serverText("error.local.notThisComputer") };
  const remote = request.socket.remoteAddress ? normalizeAddress(request.socket.remoteAddress) : "";
  if (!remote || !isSelf(remote))
    return { local: false, reason: serverText("error.local.notThisComputer") };
  if (
    Object.keys(request.headers).some(
      (name) => PROXY_HEADER_SET.has(name.toLowerCase()) && request.headers[name] !== undefined,
    )
  ) {
    return { local: false, reason: serverText("error.local.proxied") };
  }

  const hostHeader = request.headers.host;
  const host = typeof hostHeader === "string" ? hostnameOf(hostHeader, false) : undefined;
  if (!host || !isSelf(host)) {
    return { local: false, reason: serverText("error.local.host") };
  }

  const originHeader = request.headers.origin;
  if (originHeader !== undefined) {
    const origin = typeof originHeader === "string" ? parse(originHeader, true) : undefined;
    const hostPort = typeof hostHeader === "string" ? parse(hostHeader, false)?.port : undefined;
    if (
      !origin ||
      !isSelf(origin.hostname) ||
      (origin.port !== hostPort && !options.originPorts?.includes(origin.port))
    ) {
      return { local: false, reason: serverText("error.local.crossSite") };
    }
  }
  return { local: true };
}

/**
 * 启动 Server 的程序（hive start / stop / owner password、dev supervisor）发来的请求：
 * 来自本机（回环地址或本机网卡地址：只监听某块网卡时本机请求也从那个地址来），
 * 并带着启动时经环境变量传给 Server 的口令（X-Hive-Shutdown）。
 */
export function isLauncherRequest(request: LocalRequestLike, token: string): boolean {
  const header = request.headers["x-hive-shutdown"];
  const provided = Buffer.from(typeof header === "string" ? header : "");
  const expected = Buffer.from(token);
  const remote = normalizeAddress(request.socket.remoteAddress ?? "");
  const local = Boolean(remote) && (isLoopback(remote) || localAddresses().has(remote));
  return local && provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** 常量时间比较两个密钥字符串 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 从 HTTP Cookie 请求头里读取指定名称的 cookie 值 */
export function cookieValue(
  header: string | string[] | undefined,
  name: string,
): string | undefined {
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (!value) return undefined;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

/** 请求是否带有有效的本机密钥（X-Hive-Owner 请求头或 hive_local cookie；显式带了错的请求头时不回退到 cookie） */
export function hasLocalCredential(request: LocalRequestLike, secret: string): boolean {
  const header = request.headers[OWNER_HEADER];
  if (header !== undefined) {
    return typeof header === "string" && constantTimeEqual(header, secret);
  }
  const cookie = cookieValue(request.headers.cookie, LOCAL_COOKIE_NAME);
  return Boolean(cookie && constantTimeEqual(cookie, secret));
}

/**
 * 综合判断请求是否具备「本机房主」权限：
 * - 先做网络层校验（checkLocalRequest）
 * - trustLoopback 为 true 时兼容旧行为，直接放行
 * - 默认（trustLoopback 为 false）必须同时携带有效的本机密钥（X-Hive-Owner 或 hive_local cookie）
 */
export function checkLocalOwnerRequest(
  request: LocalRequestLike,
  secret: string,
  options: {
    addresses?: Set<string>;
    originPorts?: readonly string[];
    trustLoopback?: boolean;
  } = {},
): LocalCheck {
  const network = checkLocalRequest(request, options.addresses, {
    ...(options.originPorts ? { originPorts: options.originPorts } : {}),
  });
  if (!network.local) return network;
  if (options.trustLoopback) return { local: true };
  if (!hasLocalCredential(request, secret)) {
    return { local: false, reason: serverText("error.local.credentialRequired") };
  }
  return { local: true };
}

/**
 * 将本次启动生成的本机密钥写入数据目录（POSIX 0600 仅当前用户可读；
 * Windows 上写在当前用户目录下 ~/.superhive/local-secret，依赖用户目录默认 ACL 隔离）。
 */
export function writeLocalSecret(filePath: string, secret: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${secret}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

/** 读取数据目录下的本机密钥文件；不存在或为空时返回 undefined */
export function readLocalSecret(filePath: string): string | undefined {
  try {
    const value = readFileSync(filePath, "utf8").trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_SECRET_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * 读取或生成本机密钥文件，保证跨重启沿用同一密钥（仅在文件不存在、为空或格式无效时生成新密钥）。
 * 格式无效时会调用 onInvalid 记录警告并重新生成，写入权限保持 POSIX 0600。
 */
export function ensureLocalSecret(filePath: string, onInvalid?: (reason: string) => void): string {
  let raw: string | undefined;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      onInvalid?.(
        `Failed to read local-secret (${error instanceof Error ? error.message : String(error)}); regenerating.`,
      );
    }
  }
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (LOCAL_SECRET_PATTERN.test(trimmed)) {
      chmodSync(filePath, 0o600);
      return trimmed;
    }
    if (trimmed.length > 0) {
      onInvalid?.("local-secret file had invalid format; regenerating a new local secret.");
    }
  }
  const secret = randomBytes(32).toString("hex");
  writeLocalSecret(filePath, secret);
  return secret;
}

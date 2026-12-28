import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareSemver,
  DEFAULT_PLUGIN_REGISTRY_URL,
  isAllowedPluginFileExt,
  isSafeGitHubRef,
  isSafePluginRelativePath,
  parseGitHubPluginSpec,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MARKET_MAX_FILE_BYTES,
  PLUGIN_MARKET_MAX_FILES,
  PLUGIN_MARKET_MAX_TOTAL_BYTES,
  PLUGIN_RESERVED_IDS,
  PLUGIN_SOURCE_FILE,
  pluginIdSchema,
  pluginManifestSchema,
  pluginRegistrySchema,
  satisfiesEngine,
  type PluginInstallResponse,
  type PluginInstallSource,
  type PluginManifest,
  type PluginMarketItem,
  type PluginMarketResponse,
  type PluginMarketStatus,
  type PluginRegistryDocument,
  type PluginRegistryEntry,
} from "@superhive/protocol";
import {
  PluginError,
  resolvePluginMcpCommand,
  type PluginMarketService,
  type PluginRegistry,
} from "./plugins.js";
import { extractPluginZip } from "./plugin-zip.js";

/**
 * 插件市场与自定义来源导入服务（Phase 1 + Phase 2）：
 * - Phase 1：拉取并短时缓存官方/自定义 `registry.json`，对照本机 `PluginRegistry` 标注安装与更新状态，
 *   支持逐文件 SHA-256 校验一键安装与更新；
 * - Phase 2：支持从任意 GitHub 仓库（GitHub Tree API + Git blob SHA-1 校验）、本机文件夹、`.zip` 压缩包导入；
 * - 全部渠道共用同一套静态校验 + 临时隐藏目录落盘 + 原子替换管线，绝不自动写 `.grants.json` 或 MCP 配置。
 */

export type PluginMarketFetch = (
  url: string,
  init?: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    redirect?: "follow" | "error" | "manual";
  },
) => Promise<Response>;

const TIMEOUT_MS = 15_000;
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_CONCURRENCY = 4;
const MAX_REDIRECTS = 2;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const GITHUB_ALLOWED_ORIGINS = new Set([
  "https://api.github.com",
  "https://raw.githubusercontent.com",
]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type GitHubTreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function validateRegistryUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场索引地址格式不合法。");
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new PluginError(
      "PLUGIN_MARKET_UNAVAILABLE",
      "插件市场索引地址只支持 HTTPS（或本机回环 HTTP）。",
    );
  }
  return parsed;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function gitBlobSha1(data: Buffer): string {
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

function encodeRelativePath(relative: string): string {
  return relative.split("/").map(encodeURIComponent).join("/");
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}

function isSkippableRepoMeta(relative: string): boolean {
  const parts = relative.split("/");
  if (parts.some((part) => part === "node_modules" || part === ".git" || part === ".github")) {
    return true;
  }
  const base = parts.at(-1) ?? "";
  if (base === ".DS_Store" || base === ".gitignore" || base === ".npmignore") return true;
  if (parts.length === 1 && /^LICENSE(?:\.(?:txt|md))?$/i.test(base)) return true;
  return false;
}

function expandUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned = raw.replace(CONTROL_CHARS, "").trim().slice(0, 120);
  return cleaned || fallback;
}

export class PluginMarket implements PluginMarketService {
  readonly registryUrl: string;
  private readonly registry: PluginRegistry;
  private readonly fetchImpl: PluginMarketFetch;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private cache: { fetchedAt: number; document: PluginRegistryDocument } | undefined;
  private readonly inFlight = new Set<string>();

  constructor(options: {
    registry: PluginRegistry;
    registryUrl?: string;
    fetchImpl?: PluginMarketFetch;
    now?: () => number;
    cacheTtlMs?: number;
  }) {
    this.registry = options.registry;
    this.registryUrl = (options.registryUrl ?? DEFAULT_PLUGIN_REGISTRY_URL).trim();
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private resolvedRegistryUrl(): URL {
    return validateRegistryUrl(this.registryUrl);
  }

  /** 白名单安全抓取：手动处理重定向，绝不跳往白名单以外的域名或内网地址 */
  private async fetchFromAllowedOrigins(
    url: string,
    allowedOrigins: ReadonlySet<string>,
    accept: string,
    maxBytes: number,
  ): Promise<Buffer> {
    let current = new URL(url);
    if (!allowedOrigins.has(current.origin)) {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "拒绝访问允许来源以外的地址。");
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await sleep(200 * attempt);
        try {
          const res = await this.fetchImpl(current.toString(), {
            headers: { Accept: accept, "User-Agent": "superhive-plugin-market" },
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          response = res;
          lastError = undefined;
          if (RETRYABLE_STATUS.has(res.status) && attempt < 2) {
            await res.body?.cancel().catch(() => undefined);
            continue;
          }
          break;
        } catch (error) {
          lastError = error;
          response = undefined;
        }
      }
      if (!response) {
        const cause =
          lastError instanceof Error && typeof (lastError as { cause?: unknown }).cause === "object"
            ? ((lastError as { cause?: { code?: string; message?: string } }).cause?.code ??
              (lastError as { cause?: { message?: string } }).cause?.message)
            : undefined;
        const reason =
          cause ||
          (lastError instanceof Error ? lastError.message || lastError.name : "network error");
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", `无法连接插件来源（${reason}）。`);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_REDIRECTS) {
          throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件来源重定向无效或次数过多。");
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件来源返回了无效的重定向地址。");
        }
        if (!allowedOrigins.has(next.origin)) {
          throw new PluginError(
            "PLUGIN_MARKET_UNAVAILABLE",
            `插件来源尝试跳转到外部站点 ${next.host}，已拦截。`,
          );
        }
        current = next;
        continue;
      }
      if (response.url) {
        let finalUrl: URL;
        try {
          finalUrl = new URL(response.url);
        } catch {
          await response.body?.cancel().catch(() => undefined);
          throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件来源响应地址格式异常。");
        }
        if (!allowedOrigins.has(finalUrl.origin)) {
          await response.body?.cancel().catch(() => undefined);
          throw new PluginError(
            "PLUGIN_MARKET_UNAVAILABLE",
            `插件来源响应站点异常（${finalUrl.host}），已拦截。`,
          );
        }
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new PluginError(
          "PLUGIN_MARKET_NOT_FOUND",
          "找不到对应的仓库、分支或插件文件（404）。",
        );
      }
      if (response.status === 403 || response.status === 429) {
        await response.body?.cancel().catch(() => undefined);
        throw new PluginError(
          "PLUGIN_MARKET_UNAVAILABLE",
          `访问受限或触发速率限制（HTTP ${response.status}），请稍后再试。`,
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new PluginError(
          "PLUGIN_MARKET_UNAVAILABLE",
          `拉取插件内容失败（HTTP ${response.status}）。`,
        );
      }
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "远端返回内容超过大小限制。");
      }
      return this.readResponseWithinLimit(response, maxBytes);
    }
    throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件请求失败。");
  }

  /** 按块流式读取响应体，超过上限立即中止流，防止无 Content-Length 的 chunked 响应耗尽内存 */
  private async readResponseWithinLimit(response: Response, maxBytes: number): Promise<Buffer> {
    if (!response.body) {
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > maxBytes) {
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "远端返回内容超过大小限制。");
      }
      return data;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "远端返回内容超过大小限制。");
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      if (error instanceof PluginError) throw error;
      await reader.cancel().catch(() => undefined);
      const reason = error instanceof Error ? error.message || error.name : "stream error";
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", `读取插件内容失败（${reason}）。`);
    }
    return Buffer.concat(chunks, total);
  }

  private getRegistryBytes(url: string, accept: string, maxBytes: number): Promise<Buffer> {
    const allowedOrigin = this.resolvedRegistryUrl().origin;
    return this.fetchFromAllowedOrigins(url, new Set([allowedOrigin]), accept, maxBytes);
  }

  private async fetchRegistry(
    refresh = false,
  ): Promise<{ document: PluginRegistryDocument; fetchedAt: number; cached: boolean }> {
    const now = this.now();
    if (!refresh && this.cache && now - this.cache.fetchedAt < this.cacheTtlMs) {
      return { document: this.cache.document, fetchedAt: this.cache.fetchedAt, cached: true };
    }
    const rawBytes = await this.getRegistryBytes(
      this.registryUrl,
      "application/json",
      MAX_REGISTRY_BYTES,
    );
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场索引不是合法的 JSON。");
    }
    const parsed = pluginRegistrySchema.safeParse(rawJson);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PluginError(
        "PLUGIN_MARKET_UNAVAILABLE",
        `插件市场索引格式无效：${issue?.path.join(".") || "(根)"} ${issue?.message ?? ""}`.trim(),
      );
    }
    this.cache = { fetchedAt: now, document: parsed.data };
    return { document: parsed.data, fetchedAt: now, cached: false };
  }

  private buildFileUrl(entry: PluginRegistryEntry, relativePath: string): string {
    const base = this.resolvedRegistryUrl();
    const combined = `${encodeRelativePath(entry.path)}/${encodeRelativePath(relativePath)}`;
    const resolved = new URL(combined, base);
    if (resolved.origin !== base.origin) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件地址超出索引源范围。");
    }
    return resolved.toString();
  }

  /**
   * 全部安装来源共用的静态校验 + 临时目录落盘 + 原子替换管线。
   * 绝不自动写 `.grants.json` 或 MCP 配置；覆盖已安装插件时先强制撤销旧授权与本机 MCP，
   * 确保无论来源或清单是否变化都严格遵守「下载 / 更新 ≠ 自动启用」。
   */
  private async commitVerifiedFiles(
    files: Array<{ path: string; data: Buffer }>,
    options: {
      buildSource: (manifest: PluginManifest, manifestSha256: string) => PluginInstallSource;
      verifyManifest?: (manifest: PluginManifest) => void;
      /** 调用方已提前持有该 pluginId 的 inFlight 锁，避免自我重入冲突 */
      lockHeld?: boolean;
    },
  ): Promise<PluginInstallResponse> {
    if (files.length === 0 || files.length > PLUGIN_MARKET_MAX_FILES) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出安全限制。");
    }
    const seenLower = new Set<string>();
    let totalBytes = 0;
    const fileMap = new Map<string, Buffer>();
    for (const file of files) {
      if (!isSafePluginRelativePath(file.path) || !isAllowedPluginFileExt(file.path)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `插件包含不允许的文件路径或类型：${file.path}`,
        );
      }
      const key = file.path.toLowerCase();
      if (seenLower.has(key)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `插件包含大小写冲突的文件名：${file.path}`,
        );
      }
      seenLower.add(key);
      if (file.data.length > PLUGIN_MARKET_MAX_FILE_BYTES) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `文件 ${file.path} 超过单个文件大小上限。`,
        );
      }
      totalBytes += file.data.length;
      if (totalBytes > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件总大小超过 5 MiB 安全上限。");
      }
      fileMap.set(file.path, file.data);
    }

    const manifestBytes = fileMap.get(PLUGIN_MANIFEST_FILE);
    if (!manifestBytes) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `插件缺少清单文件 ${PLUGIN_MANIFEST_FILE}。`,
      );
    }
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件清单不是合法的 JSON。");
    }
    const parsedManifest = pluginManifestSchema.safeParse(rawManifest);
    if (!parsedManifest.success) {
      const issue = parsedManifest.error.issues[0];
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `插件清单校验失败：${issue?.path.join(".") || "(根)"} ${issue?.message ?? ""}`.trim(),
      );
    }
    const manifest = parsedManifest.data;
    if (
      (PLUGIN_RESERVED_IDS as readonly string[]).includes(manifest.id) ||
      this.registry.isBuiltin(manifest.id)
    ) {
      throw new PluginError("PLUGIN_BUILTIN", "内置插件不能被覆盖安装。");
    }
    const hostVersion = this.registry.hostVersion;
    if (!satisfiesEngine(hostVersion, manifest.engines.superhive)) {
      throw new PluginError(
        "PLUGIN_MARKET_INCOMPATIBLE",
        `插件要求 SuperHive ${manifest.engines.superhive}，当前版本是 ${hostVersion}。`,
      );
    }
    options.verifyManifest?.(manifest);

    for (const panel of manifest.contributes.panels) {
      if (!fileMap.has(panel.entry)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `插件缺少面板入口文件 ${panel.entry}。`,
        );
      }
    }

    if (!options.lockHeld) {
      if (this.inFlight.has(manifest.id)) {
        throw new PluginError("PLUGIN_MARKET_BUSY", "正在安装该插件，请稍候再试。");
      }
      this.inFlight.add(manifest.id);
    }
    try {
      const root = path.resolve(this.registry.dir);
      mkdirSync(root, { recursive: true });
      const staging = path.join(root, `.install-${manifest.id}-${randomUUID()}`);
      const target = path.resolve(root, manifest.id);
      if (path.dirname(target) !== root) {
        throw new PluginError("PLUGIN_INVALID", "插件目标路径不合法。");
      }

      // 校验 MCP 命令路径不逃逸，且引用的插件内文件确实存在
      for (const server of manifest.contributes.mcpServers) {
        const resolved = resolvePluginMcpCommand(staging, server);
        const checkLocal = (rawValue: string, resolvedValue: string) => {
          if (!rawValue.startsWith("./") && !rawValue.startsWith("../")) return;
          const rel = path.relative(staging, resolvedValue).split(path.sep).join("/");
          if (!fileMap.has(rel)) {
            throw new PluginError(
              "PLUGIN_MARKET_INTEGRITY_FAILED",
              `MCP 命令引用的本地文件不存在：${rawValue}`,
            );
          }
        };
        checkLocal(server.command, resolved.command);
        server.args.forEach((arg, index) => checkLocal(arg, resolved.args[index]!));
      }

      const manifestSha256 = sha256Hex(manifestBytes);
      const installedFrom = options.buildSource(manifest, manifestSha256);

      let backup: string | undefined;
      let updated = false;
      try {
        mkdirSync(staging, { recursive: true });
        for (const item of files) {
          const dest = path.resolve(staging, item.path);
          if (!dest.startsWith(staging + path.sep)) {
            throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `文件路径异常：${item.path}`);
          }
          mkdirSync(path.dirname(dest), { recursive: true });
          writeFileSync(dest, item.data);
        }
        writeFileSync(
          path.join(staging, PLUGIN_SOURCE_FILE),
          `${JSON.stringify(installedFrom, null, 2)}\n`,
          { mode: 0o600 },
        );

        if (existsSync(target)) {
          if (lstatSync(target).isSymbolicLink()) {
            throw new PluginError("PLUGIN_INVALID", "已有同名软链插件目录，请手动处理后再安装。");
          }
          updated = true;
          backup = path.join(root, `.backup-${manifest.id}-${randomUUID()}`);
        }
        // 写入/覆盖前强制撤销同 id 旧授权与已写入本机运行时的 MCP 配置（覆盖或残留旧授权均适用），
        // 确保新代码或新 MCP 绝不会静默沿用旧授权
        // 从撤销到目录替换之间不让出执行权，避免在这段间隙批准旧目录。
        this.registry.revoke(manifest.id, updated ? manifest : undefined);
        if (backup) {
          renameSync(target, backup);
        }
        try {
          renameSync(staging, target);
        } catch (error) {
          if (backup && existsSync(backup) && !existsSync(target)) {
            renameSync(backup, target);
          }
          throw error;
        }
        if (backup && existsSync(backup)) {
          rmSync(backup, { recursive: true, force: true });
        }
      } finally {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      }

      this.registry.notifyChanged(manifest.id);
      const installedPlugin = this.registry.list().find((item) => item.id === manifest.id);
      if (!installedPlugin) {
        throw new PluginError("PLUGIN_INVALID", "插件已写入目录，但重新扫描失败。");
      }
      return { plugin: installedPlugin, installedFrom, updated };
    } finally {
      if (!options.lockHeld) this.inFlight.delete(manifest.id);
    }
  }

  async list(options?: { refresh?: boolean }): Promise<PluginMarketResponse> {
    const { document, fetchedAt, cached } = await this.fetchRegistry(options?.refresh === true);
    const installedById = new Map(this.registry.list().map((item) => [item.id, item]));
    const hostVersion = this.registry.hostVersion;

    const plugins: PluginMarketItem[] = document.plugins
      .filter((entry) => !(PLUGIN_RESERVED_IDS as readonly string[]).includes(entry.id))
      .map((entry) => {
        const installed = installedById.get(entry.id);
        const compatible = satisfiesEngine(hostVersion, entry.engines.superhive);
        const manifestFile = entry.files.find((file) => file.path === PLUGIN_MANIFEST_FILE);
        let status: PluginMarketStatus = "not-installed";
        if (installed) {
          const cmp = installed.version
            ? compareSemver(entry.version, installed.version)
            : undefined;
          const sameVersionNewManifest =
            cmp === 0 &&
            installed.source?.kind === "registry" &&
            Boolean(manifestFile && installed.source.manifestSha256 !== manifestFile.sha256);
          if (
            installed.state === "invalid" ||
            (cmp !== undefined && cmp > 0) ||
            sameVersionNewManifest
          ) {
            status = "update-available";
          } else {
            status = "installed";
          }
        }
        const { files, ...rest } = entry;
        return {
          ...rest,
          fileCount: files.length,
          status,
          compatible,
          ...(installed?.version ? { installedVersion: installed.version } : {}),
          ...(installed ? { installedState: installed.state } : {}),
          ...(installed ? { installedFromMarket: installed.source?.kind === "registry" } : {}),
        };
      })
      .sort(
        (a, b) =>
          Number(b.featured) - Number(a.featured) ||
          Number(b.official) - Number(a.official) ||
          a.id.localeCompare(b.id),
      );

    return {
      registryUrl: this.registryUrl,
      repository: document.repository,
      defaultBranch: document.defaultBranch,
      fetchedAt: new Date(fetchedAt).toISOString(),
      cached,
      hostVersion,
      categories: document.categories,
      plugins,
    };
  }

  async install(pluginId: string): Promise<PluginInstallResponse> {
    if (!pluginIdSchema.safeParse(pluginId).success) {
      throw new PluginError("PLUGIN_INVALID", "插件 id 不合法。");
    }
    if (
      (PLUGIN_RESERVED_IDS as readonly string[]).includes(pluginId) ||
      this.registry.isBuiltin(pluginId)
    ) {
      throw new PluginError("PLUGIN_BUILTIN", "内置插件不能从市场覆盖安装。");
    }
    if (this.inFlight.has(pluginId)) {
      throw new PluginError("PLUGIN_MARKET_BUSY", "正在安装该插件，请稍候再试。");
    }
    this.inFlight.add(pluginId);
    try {
      let fetched = await this.fetchRegistry(false);
      let entry = fetched.document.plugins.find((item) => item.id === pluginId);
      if (!entry && fetched.cached) {
        fetched = await this.fetchRegistry(true);
        entry = fetched.document.plugins.find((item) => item.id === pluginId);
      }
      if (!entry) {
        throw new PluginError("PLUGIN_MARKET_NOT_FOUND", `插件市场中找不到插件 ${pluginId}。`);
      }

      const hostVersion = this.registry.hostVersion;
      if (!satisfiesEngine(hostVersion, entry.engines.superhive)) {
        throw new PluginError(
          "PLUGIN_MARKET_INCOMPATIBLE",
          `插件要求 SuperHive ${entry.engines.superhive}，当前版本是 ${hostVersion}。`,
        );
      }
      if (entry.files.length === 0 || entry.files.length > PLUGIN_MARKET_MAX_FILES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出安全限制。");
      }
      const declaredTotal = entry.files.reduce((sum, f) => sum + f.bytes, 0);
      if (declaredTotal > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件总大小超过安全上限。");
      }

      const downloaded = await mapLimit(entry.files, DOWNLOAD_CONCURRENCY, async (file) => {
        const url = this.buildFileUrl(entry, file.path);
        const data = await this.getRegistryBytes(url, "*/*", PLUGIN_MARKET_MAX_FILE_BYTES);
        if (data.length !== file.bytes) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${file.path} 大小与索引不一致，已中止安装。`,
          );
        }
        if (sha256Hex(data) !== file.sha256) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${file.path} 的 SHA-256 校验未通过，已中止安装。`,
          );
        }
        return { path: file.path, data };
      });

      return await this.commitVerifiedFiles(downloaded, {
        lockHeld: true,
        verifyManifest: (manifest) => {
          if (manifest.id !== entry.id || manifest.version !== entry.version) {
            throw new PluginError(
              "PLUGIN_MARKET_INTEGRITY_FAILED",
              "下载的插件清单 id 或版本号与市场索引不一致。",
            );
          }
          if (!sameStringSet(manifest.permissions, entry.permissions)) {
            throw new PluginError(
              "PLUGIN_MARKET_INTEGRITY_FAILED",
              "插件清单申请的权限与市场索引不一致，已中止安装。",
            );
          }
        },
        buildSource: (manifest, manifestSha256) => ({
          kind: "registry",
          registryUrl: this.registryUrl,
          repository: fetched.document.repository,
          branch: fetched.document.defaultBranch,
          pluginId: entry.id,
          path: entry.path,
          version: manifest.version,
          manifestSha256,
          installedAt: new Date(this.now()).toISOString(),
        }),
      });
    } finally {
      this.inFlight.delete(pluginId);
    }
  }

  /** Phase 2：从任意公开 GitHub 仓库或子目录导入（Tree API + Git blob SHA-1 核验） */
  async installFromGitHub(input: {
    spec: string;
    subdir?: string;
    ref?: string;
  }): Promise<PluginInstallResponse> {
    const parsed = parseGitHubPluginSpec(input.spec);
    if (!parsed) {
      throw new PluginError(
        "PLUGIN_INVALID",
        "GitHub 地址格式无效，支持 owner/repo、owner/repo/subdir@ref 或 https://github.com/owner/repo。",
      );
    }
    const repository = parsed.repository;
    const ref = input.ref ?? parsed.ref ?? "HEAD";
    if (!isSafeGitHubRef(ref)) {
      throw new PluginError("PLUGIN_INVALID", "GitHub 分支或标签格式无效。");
    }
    const explicitSubdir = input.subdir ?? parsed.subdir;
    if (explicitSubdir !== undefined && !isSafePluginRelativePath(explicitSubdir)) {
      throw new PluginError("PLUGIN_INVALID", "子目录路径不合法。");
    }

    const commitBytes = await this.fetchFromAllowedOrigins(
      `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(ref)}`,
      GITHUB_ALLOWED_ORIGINS,
      "application/vnd.github.sha",
      1024,
    );
    const commit = commitBytes.toString("utf8").trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "无法解析 GitHub 提交号。");
    }

    const treeBytes = await this.fetchFromAllowedOrigins(
      `https://api.github.com/repos/${repository}/git/trees/${commit}?recursive=1`,
      GITHUB_ALLOWED_ORIGINS,
      "application/json",
      MAX_TREE_BYTES,
    );
    let treeBody: { tree?: unknown; truncated?: unknown };
    try {
      treeBody = JSON.parse(treeBytes.toString("utf8")) as { tree?: unknown; truncated?: unknown };
    } catch {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "GitHub 目录树响应不是合法的 JSON。");
    }
    if (!Array.isArray(treeBody.tree) || treeBody.truncated === true) {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "GitHub 仓库目录树过大或被截断。");
    }
    const entries = treeBody.tree.filter(
      (item): item is GitHubTreeEntry =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as GitHubTreeEntry).path === "string" &&
        typeof (item as GitHubTreeEntry).mode === "string" &&
        typeof (item as GitHubTreeEntry).type === "string" &&
        typeof (item as GitHubTreeEntry).sha === "string",
    );

    // 定位插件根目录（包含 superhive-plugin.json 的目录）
    let folder = "";
    if (explicitSubdir) {
      const expected = `${explicitSubdir}/${PLUGIN_MANIFEST_FILE}`;
      const found = entries.some((entry) => entry.type === "blob" && entry.path === expected);
      if (!found) {
        throw new PluginError(
          "PLUGIN_MARKET_NOT_FOUND",
          `仓库 ${repository} 的 ${explicitSubdir} 下找不到 ${PLUGIN_MANIFEST_FILE}。`,
        );
      }
      folder = explicitSubdir;
    } else if (
      entries.some((entry) => entry.type === "blob" && entry.path === PLUGIN_MANIFEST_FILE)
    ) {
      folder = "";
    } else {
      const manifests = entries
        .filter(
          (entry) =>
            entry.type === "blob" &&
            entry.path.endsWith(`/${PLUGIN_MANIFEST_FILE}`) &&
            !entry.path.split("/").some((part) => part === "node_modules" || part.startsWith(".")),
        )
        .map((entry) => entry.path.slice(0, -(PLUGIN_MANIFEST_FILE.length + 1)))
        .sort();
      if (manifests.length === 0) {
        throw new PluginError(
          "PLUGIN_MARKET_NOT_FOUND",
          `仓库 ${repository} 中找不到 ${PLUGIN_MANIFEST_FILE}。`,
        );
      }
      if (manifests.length > 1) {
        const preview = manifests.slice(0, 6).join("、");
        throw new PluginError(
          "PLUGIN_INVALID",
          `该仓库包含多个插件目录（${preview}${manifests.length > 6 ? "…" : ""}），请指定子目录，例如 ${repository}/${manifests[0]}。`,
        );
      }
      folder = manifests[0]!;
    }

    const prefix = folder ? `${folder}/` : "";
    const wanted: Array<{ relative: string; entry: GitHubTreeEntry }> = [];
    let declaredTotal = 0;

    for (const entry of entries) {
      if (folder && !entry.path.startsWith(prefix)) continue;
      if (entry.type === "tree") continue;
      const relative = folder ? entry.path.slice(prefix.length) : entry.path;
      if (isSkippableRepoMeta(relative)) continue;
      if (entry.type === "commit" || entry.mode === "120000") continue;
      if (entry.type !== "blob") continue;
      if (!isSafePluginRelativePath(relative)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `仓库插件目录包含非法或隐藏路径：${relative}`,
        );
      }
      if (!isAllowedPluginFileExt(relative)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `仓库插件目录包含不允许的文件类型：${relative}`,
        );
      }
      if ((entry.size ?? 0) > PLUGIN_MARKET_MAX_FILE_BYTES) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `文件 ${relative} 超过单个文件 1 MiB 上限。`,
        );
      }
      declaredTotal += entry.size ?? 0;
      wanted.push({ relative, entry });
    }

    if (wanted.length === 0) {
      throw new PluginError("PLUGIN_MARKET_NOT_FOUND", "插件目录中没有可安装的文件。");
    }
    if (wanted.length > PLUGIN_MARKET_MAX_FILES) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出 64 个上限。");
    }
    if (declaredTotal > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件总大小超过 5 MiB 上限。");
    }

    const downloaded = await mapLimit(wanted, DOWNLOAD_CONCURRENCY, async ({ relative, entry }) => {
      const encoded = encodeRelativePath(entry.path);
      const data = await this.fetchFromAllowedOrigins(
        `https://raw.githubusercontent.com/${repository}/${commit}/${encoded}`,
        GITHUB_ALLOWED_ORIGINS,
        "*/*",
        PLUGIN_MARKET_MAX_FILE_BYTES,
      );
      if (gitBlobSha1(data) !== entry.sha) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `文件 ${relative} 的 Git blob 摘要校验未通过，已中止安装。`,
        );
      }
      return { path: relative, data };
    });

    return this.commitVerifiedFiles(downloaded, {
      buildSource: (manifest, manifestSha256) => ({
        kind: "github",
        repository,
        ref,
        commit,
        subdir: folder,
        pluginId: manifest.id,
        version: manifest.version,
        manifestSha256,
        installedAt: new Date(this.now()).toISOString(),
      }),
    });
  }

  /** Phase 2：从本机文件夹安全复制并静态校验导入（仅本机房主） */
  async installFromFolder(rawDir: string): Promise<PluginInstallResponse> {
    const resolved = path.resolve(expandUserPath(rawDir));
    let dirStat;
    try {
      dirStat = statSync(resolved);
    } catch {
      throw new PluginError("PLUGIN_NOT_FOUND", `找不到目录：${resolved}`);
    }
    if (!dirStat.isDirectory()) {
      throw new PluginError("PLUGIN_INVALID", "所选路径不是文件夹。");
    }

    const realSource = realpathSync(resolved);
    const pluginsRoot = existsSync(this.registry.dir)
      ? realpathSync(this.registry.dir)
      : path.resolve(this.registry.dir);
    if (realSource === pluginsRoot || realSource.startsWith(pluginsRoot + path.sep)) {
      throw new PluginError(
        "PLUGIN_INVALID",
        "该目录已经在插件目录内，回到「已安装」页签点「刷新」即可加载。",
      );
    }

    const collected: Array<{ path: string; data: Buffer }> = [];
    let totalBytes = 0;

    const walk = (currentDir: string, prefix: string) => {
      const entries = readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (isSkippableRepoMeta(rel)) continue;
        const full = path.join(currentDir, entry.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `本地插件目录不允许包含软链：${rel}`,
          );
        }
        if (st.isDirectory()) {
          if (entry.name.startsWith(".")) {
            throw new PluginError(
              "PLUGIN_MARKET_INTEGRITY_FAILED",
              `本地插件目录包含不允许的隐藏目录：${rel}`,
            );
          }
          walk(full, rel);
          continue;
        }
        if (!st.isFile()) continue;
        if (!isSafePluginRelativePath(rel)) {
          throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `非法或隐藏文件路径：${rel}`);
        }
        if (!isAllowedPluginFileExt(rel)) {
          throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `不允许的文件类型：${rel}`);
        }
        if (collected.length >= PLUGIN_MARKET_MAX_FILES) {
          throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出 64 个上限。");
        }
        if (st.size > PLUGIN_MARKET_MAX_FILE_BYTES) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${rel} 超过单个文件 1 MiB 上限。`,
          );
        }
        totalBytes += st.size;
        if (totalBytes > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
          throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件总大小超过 5 MiB 上限。");
        }
        collected.push({ path: rel, data: readFileSync(full) });
      }
    };

    walk(realSource, "");
    const label = sanitizeLabel(path.basename(realSource), "local-folder");

    return this.commitVerifiedFiles(collected, {
      buildSource: (manifest, manifestSha256) => ({
        kind: "local",
        origin: "folder",
        label,
        pluginId: manifest.id,
        version: manifest.version,
        manifestSha256,
        installedAt: new Date(this.now()).toISOString(),
      }),
    });
  }

  /** Phase 2：从上传的 `.zip` 压缩包安全解压并静态校验导入 */
  async installFromZip(archive: Buffer, filename?: string): Promise<PluginInstallResponse> {
    const extracted = extractPluginZip(archive);
    const label = sanitizeLabel(path.basename(filename ?? "plugin.zip"), "plugin.zip");
    return this.commitVerifiedFiles(extracted, {
      buildSource: (manifest, manifestSha256) => ({
        kind: "local",
        origin: "zip",
        label,
        pluginId: manifest.id,
        version: manifest.version,
        manifestSha256,
        installedAt: new Date(this.now()).toISOString(),
      }),
    });
  }
}

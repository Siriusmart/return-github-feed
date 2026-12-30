import { z } from "zod";
import {
  localPluginSchema,
  pluginIdSchema,
  pluginInstallSourceSchema,
  pluginPermissions,
  semverSchema,
} from "./plugin-manifest.js";

/**
 * 插件市场（Phase 1：官方 / 自定义 registry.json 浏览、SHA-256 校验安装、检查更新与卸载）。
 *
 * 安全红线：
 * - 市场只负责把静态校验通过的文件原子落盘到 plugins/<id>/，绝不自动批准权限、不写入 MCP；
 * - 严格限制文件路径（无 `..`、无隐藏文件、扩展名白名单）、单文件与总大小、SHA-256 一致性；
 * - registry.json 解析采用兼容模式，未来新增可选字段不会破坏旧版客户端。
 */

export const DEFAULT_PLUGIN_REGISTRY_URL =
  "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json";

export const PLUGIN_SOURCE_FILE = ".source.json";

/** 内置保留插件 id，市场不允许覆盖或卸载 */
export const PLUGIN_RESERVED_IDS = ["testing"] as const;

export const PLUGIN_MARKET_MAX_FILES = 64;
export const PLUGIN_MARKET_MAX_FILE_BYTES = 1024 * 1024;
export const PLUGIN_MARKET_MAX_TOTAL_BYTES = 5 * 1024 * 1024;

/** 市场安装允许的文件扩展名（对齐服务端静态资源白名单 + 文档） */
export const PLUGIN_MARKET_ALLOWED_EXTENSIONS = [
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".woff2",
  ".md",
  ".txt",
] as const;

const ALLOWED_EXT_SET = new Set<string>(PLUGIN_MARKET_ALLOWED_EXTENSIONS);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** 插件目录内相对路径：不能跳出目录、不能带隐藏段（防止写入 .grants.json / .source.json） */
export function isSafePluginRelativePath(value: string): boolean {
  if (!value || value.length > 240 || CONTROL.test(value) || value.includes("\\")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split("/");
  return parts.every(
    (part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("."),
  );
}

/** 校验文件扩展名是否在白名单内 */
export function isAllowedPluginFileExt(relativePath: string): boolean {
  const base = relativePath.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return ALLOWED_EXT_SET.has(base.slice(dot).toLowerCase());
}

const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === "https:" || protocol === "http:";
    } catch {
      return false;
    }
  }, "只允许 http(s) 地址");

export const pluginMarketCategorySchema = z.object({
  id: z.string().min(1).max(32),
  name: z.string().min(1).max(40),
  nameEn: z.string().min(1).max(40).optional(),
});
export type PluginMarketCategory = z.infer<typeof pluginMarketCategorySchema>;

export const pluginRegistryFileSchema = z.object({
  path: z
    .string()
    .refine(isSafePluginRelativePath, "文件路径不合法")
    .refine(isAllowedPluginFileExt, "不支持的文件类型"),
  bytes: z.number().int().min(0).max(PLUGIN_MARKET_MAX_FILE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PluginRegistryFile = z.infer<typeof pluginRegistryFileSchema>;

export const pluginRegistryContributesSchema = z.object({
  panels: z
    .array(
      z.object({
        id: z.string().min(1).max(32),
        title: z.string().min(1).max(40),
        titleEn: z.string().min(1).max(40).optional(),
        placement: z.enum(["side-tab", "plugins"]).optional(),
      }),
    )
    .max(8)
    .default([]),
  commands: z
    .array(
      z.object({
        name: z.string().min(1).max(32),
        description: z.string().max(120).default(""),
      }),
    )
    .max(16)
    .default([]),
  resources: z.array(z.string().min(1).max(64)).max(16).default([]),
  mcpServers: z
    .array(
      z.object({
        name: z.string().min(1).max(32),
        description: z.string().max(240).default(""),
      }),
    )
    .max(8)
    .default([]),
});
export type PluginRegistryContributes = z.infer<typeof pluginRegistryContributesSchema>;

export const pluginRegistryEntrySchema = z.object({
  id: pluginIdSchema,
  apiVersion: z.union([z.literal(1), z.literal(2)]).default(1),
  name: z.string().min(1).max(60),
  nameEn: z.string().min(1).max(60).optional(),
  version: semverSchema,
  description: z.string().max(300).default(""),
  descriptionEn: z.string().max(300).optional(),
  author: z.string().max(80).optional(),
  homepage: httpUrlSchema.optional(),
  engines: z.object({ superhive: z.string().min(1).max(64) }),
  permissions: z.array(z.enum(pluginPermissions)).default([]),
  guests: z.boolean().default(false),
  category: z.string().min(1).max(32),
  tags: z.array(z.string().min(1).max(32)).max(16).default([]),
  featured: z.boolean().default(false),
  official: z.boolean().default(false),
  path: z.string().refine(isSafePluginRelativePath, "插件仓库路径不合法"),
  contributes: pluginRegistryContributesSchema.default({}),
  totalBytes: z.number().int().min(0).max(PLUGIN_MARKET_MAX_TOTAL_BYTES),
  files: z.array(pluginRegistryFileSchema).min(1).max(PLUGIN_MARKET_MAX_FILES),
});
export type PluginRegistryEntry = z.infer<typeof pluginRegistryEntrySchema>;

export const pluginRegistrySchema = z
  .object({
    schemaVersion: z.literal(1),
    repository: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/),
    defaultBranch: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9._/-]+$/)
      .refine((value) => !value.includes("..") && !value.startsWith("/") && !value.endsWith("/")),
    categories: z.array(pluginMarketCategorySchema).max(32).default([]),
    plugins: z.array(pluginRegistryEntrySchema).max(200),
  })
  .superRefine((registry, ctx) => {
    const seen = new Set<string>();
    for (const plugin of registry.plugins) {
      if (seen.has(plugin.id)) {
        ctx.addIssue({ code: "custom", message: `插件 id 重复：${plugin.id}` });
      }
      seen.add(plugin.id);
    }
  });
export type PluginRegistryDocument = z.infer<typeof pluginRegistrySchema>;

export const pluginMarketStatusSchema = z.enum(["not-installed", "installed", "update-available"]);
export type PluginMarketStatus = z.infer<typeof pluginMarketStatusSchema>;

export const pluginMarketItemSchema = pluginRegistryEntrySchema.omit({ files: true }).extend({
  fileCount: z.number().int().min(1).max(PLUGIN_MARKET_MAX_FILES),
  status: pluginMarketStatusSchema,
  compatible: z.boolean(),
  installedVersion: z.string().optional(),
  installedState: z.enum(["enabled", "needs-approval", "invalid"]).optional(),
  installedFromMarket: z.boolean().optional(),
});
export type PluginMarketItem = z.infer<typeof pluginMarketItemSchema>;

export const pluginMarketResponseSchema = z.object({
  registryUrl: z.string(),
  repository: z.string(),
  defaultBranch: z.string(),
  fetchedAt: z.string().datetime(),
  cached: z.boolean(),
  hostVersion: z.string(),
  categories: z.array(pluginMarketCategorySchema),
  plugins: z.array(pluginMarketItemSchema),
});
export type PluginMarketResponse = z.infer<typeof pluginMarketResponseSchema>;

export const PLUGIN_GITHUB_REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const PLUGIN_GITHUB_REF_PATTERN = /^[A-Za-z0-9._/-]{1,120}$/;

export function isSafeGitHubRef(value: string): boolean {
  if (!PLUGIN_GITHUB_REF_PATTERN.test(value)) return false;
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith(".lock")
  ) {
    return false;
  }
  return true;
}

export type ParsedGitHubPluginSpec = {
  repository: string;
  ref?: string;
  subdir?: string;
};

/**
 * 解析用户输入或外部传入的 GitHub 插件地址，支持：
 * - `owner/repo`
 * - `owner/repo@ref`
 * - `owner/repo/plugins/my-plugin`
 * - `owner/repo/plugins/my-plugin@ref`
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo/tree/<ref>/<subdir>`
 * - `https://github.com/owner/repo/blob/<ref>/<subdir>/superhive-plugin.json`
 */
export function parseGitHubPluginSpec(raw: string): ParsedGitHubPluginSpec | undefined {
  const input = raw.trim();
  if (!input || input.length > 400 || CONTROL.test(input) || input.includes("\\")) return undefined;

  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return undefined;
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) {
      return undefined;
    }
    if (url.search || url.hash) return undefined;
    const segments = url.pathname
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean);
    if (segments.length < 2) return undefined;
    const owner = segments[0]!;
    const repo = segments[1]!.replace(/\.git$/i, "");
    const repository = `${owner}/${repo}`;
    if (!PLUGIN_GITHUB_REPO_PATTERN.test(repository)) return undefined;
    if (segments.length === 2) return { repository };

    const kind = segments[2];
    if ((kind === "tree" || kind === "blob") && segments.length >= 4) {
      let ref: string;
      let rest: string[];
      try {
        ref = decodeURIComponent(segments[3]!);
        rest = segments.slice(4).map((part) => decodeURIComponent(part));
      } catch {
        return undefined;
      }
      if (!isSafeGitHubRef(ref)) return undefined;
      if (kind === "blob" && rest.at(-1) === "superhive-plugin.json") {
        rest = rest.slice(0, -1);
      }
      if (rest.length === 0) return { repository, ref };
      const subdir = rest.join("/");
      if (!isSafePluginRelativePath(subdir)) return undefined;
      return { repository, ref, subdir };
    }
    return undefined;
  }

  let body = input.replace(/^\/+|\/+$/g, "");
  let ref: string | undefined;
  const at = body.lastIndexOf("@");
  if (at > 0) {
    ref = body.slice(at + 1);
    body = body.slice(0, at);
    if (!isSafeGitHubRef(ref)) return undefined;
  }
  const segments = body.split("/").filter(Boolean);
  if (segments.length < 2) return undefined;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  const repository = `${owner}/${repo}`;
  if (!PLUGIN_GITHUB_REPO_PATTERN.test(repository)) return undefined;
  let rest = segments.slice(2);
  if (rest.at(-1) === "superhive-plugin.json") rest = rest.slice(0, -1);
  if (rest.length === 0) return ref ? { repository, ref } : { repository };
  const subdir = rest.join("/");
  if (!isSafePluginRelativePath(subdir)) return undefined;
  return ref ? { repository, ref, subdir } : { repository, subdir };
}

export const pluginInstallRequestSchema = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("registry"),
      pluginId: pluginIdSchema,
    })
    .strict(),
  z
    .object({
      source: z.literal("github"),
      /** `owner/repo`、`owner/repo/path@ref` 或完整 `https://github.com/...` 地址 */
      spec: z.string().trim().min(3).max(400),
      subdir: z.string().trim().refine(isSafePluginRelativePath, "子目录路径不合法").optional(),
      ref: z.string().trim().refine(isSafeGitHubRef, "分支或标签不合法").optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal("folder"),
      dir: z.string().trim().min(1).max(1024),
    })
    .strict(),
]);
export type PluginInstallRequest = z.infer<typeof pluginInstallRequestSchema>;

export const pluginOpenDirResponseSchema = z.object({
  opened: z.boolean(),
  dir: z.string(),
});
export type PluginOpenDirResponse = z.infer<typeof pluginOpenDirResponseSchema>;

export const pluginInstallResponseSchema = z.object({
  plugin: localPluginSchema,
  installedFrom: pluginInstallSourceSchema,
  updated: z.boolean(),
});
export type PluginInstallResponse = z.infer<typeof pluginInstallResponseSchema>;

export const pluginUninstallResponseSchema = z.object({
  uninstalled: z.boolean(),
  id: z.string(),
});
export type PluginUninstallResponse = z.infer<typeof pluginUninstallResponseSchema>;

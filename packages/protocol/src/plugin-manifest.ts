import {
  pluginResourcesSchema,
  pluginRoomRefSchema,
  pluginRoomsSchema,
  pluginOperations,
  type PluginRecordsChanged,
  type PluginOperation,
} from "./plugin-resources.js";
import { z } from "zod";

/**
 * 插件清单。
 *
 * 插件是一个目录，根上放 superhive-plugin.json。v1 开放三类扩展点：
 * - panels：右侧栏的一个标签页，网页在无同源的 sandbox iframe 里跑，和宿主只能 postMessage；
 * - commands：输入框里的斜杠命令，交给插件自己的面板处理；
 * - mcpServers：给本机 Agent 用的 MCP 工具（声明，经房主确认后写进运行时配置）。
 *
 * v2 用 resources 声明共享数据和允许的操作，房主按房间和成员组授权。
 * 默认什么权限都没有；清单里列的只是「申请」，房主在本机确认后才生效，随时可撤销。
 */

/** Legacy clients assume a closed list of permissions. They only receive v1 manifests. */
export const PLUGIN_V2_MEDIA_TYPE = "application/vnd.superhive.plugins.v2+json";
export const PLUGIN_ACCEPT = PLUGIN_V2_MEDIA_TYPE + ", application/json";
export const PLUGIN_MANIFEST_FILE = "superhive-plugin.json";

/** 插件 id：反向域名或短横线小写，和目录名一致 */
export const pluginIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, "插件 id 只能用小写字母、数字、点和短横线");

export const semverSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "版本号要写成 x.y.z");

/** 可申请的权限。不在表里的一律拒绝，不做「先放行再说」 */
export const pluginPermissions = [
  /** 读当前房间最近的消息（面板打开期间、当前查看者能看到的那些） */
  "room:read",
  /** 读当前房间成员列表（名字、类型、在线状态） */
  "members:read",
  /** 往输入框里填文字；发不发由人决定 */
  "composer:write",
  "records:read",
  "records:write",
  "storage:write",
] as const;
export type PluginPermission = (typeof pluginPermissions)[number];

const panelSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,32}$/),
    titleEn: z.string().min(1).max(24).optional(),
    placement: z.enum(["side-tab", "plugins"]).optional(),
    title: z.string().min(1).max(24),
    /** 插件目录里的相对路径，只能是 .html */
    entry: z
      .string()
      .regex(/^(?!\/)(?!.*\.\.)[\w./-]+\.html$/, "entry 要是插件目录里的 .html 相对路径"),
  })
  .strict();

const commandSchema = z
  .object({
    /** 不带斜杠，例如 "roll" 对应输入 /roll */
    name: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/),
    description: z.string().min(1).max(80),
    /** 由哪个面板处理：输入 /name 参数 后打开这个面板并把参数交给它 */
    panel: z.string(),
  })
  .strict();

const mcpServerSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9_-]{1,32}$/),
    /** 只支持 stdio：命令和参数都相对插件目录解析，不经过 shell */
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    /** 给房主看的说明：这个 MCP 会给 Agent 什么能力 */
    description: z.string().min(1).max(200),
  })
  .strict();

const englishMetadata = {
  nameEn: z.string().min(1).max(40).optional(),
  descriptionEn: z.string().min(1).max(200).optional(),
};

export const pluginManifestSchema = z
  .object({
    apiVersion: z.union([z.literal(1), z.literal(2)]).default(1),
    id: pluginIdSchema,
    ...englishMetadata,
    name: z.string().min(1).max(40),
    version: semverSchema,
    description: z.string().max(200).default(""),
    author: z.string().max(80).optional(),
    homepage: z.string().url().optional(),
    /** 要求的 SuperHive 版本范围，例如 ">=0.5.0"、"^0.5.0" */
    engines: z.object({ superhive: z.string().min(1) }),
    permissions: z.array(z.enum(pluginPermissions)).default([]),
    /** 访客（凭邀请进来的人）能不能看到这个插件的面板和命令；默认不能 */
    guests: z.boolean().default(false),
    contributes: z
      .object({
        resources: pluginResourcesSchema.default([]),
        panels: z.array(panelSchema).max(4).default([]),
        commands: z.array(commandSchema).max(16).default([]),
        mcpServers: z.array(mcpServerSchema).max(4).default([]),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const { resources, commands, mcpServers } = manifest.contributes;
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const read = manifest.permissions.includes("records:read");
    const write = manifest.permissions.includes("records:write");
    if (
      manifest.apiVersion !== 2 &&
      (manifest.nameEn ||
        manifest.descriptionEn ||
        resources.length ||
        manifest.contributes.panels.some((p) => p.placement || p.titleEn) ||
        read ||
        write ||
        manifest.permissions.includes("storage:write"))
    )
      issue("New features require apiVersion 2");
    if (
      Boolean(resources.length) !== read ||
      (write && !read) ||
      (!write && resources.some((r) => r.actions.length))
    )
      issue("Check records:read and records:write permissions");
    if (
      resources.some((r) => r.fields.some((f) => f.type === "member")) &&
      !manifest.permissions.includes("members:read")
    )
      issue("Member fields require members:read");
    for (const items of [commands, mcpServers])
      if (new Set(items.map((c) => c.name)).size !== items.length) issue("Duplicate name");
    if (manifest.contributes.panels.filter((p) => p.placement === "side-tab").length > 1)
      issue("A plugin can offer only one side tab");
    if (new Set(manifest.permissions).size !== manifest.permissions.length)
      issue("Duplicate permission");
    const panels = new Set(manifest.contributes.panels.map((panel) => panel.id));
    if (panels.size !== manifest.contributes.panels.length)
      ctx.addIssue({ code: "custom", message: "面板 id 重复", path: ["contributes", "panels"] });
    manifest.contributes.commands.forEach((command, index) => {
      if (!panels.has(command.panel))
        ctx.addIssue({
          code: "custom",
          message: `命令 /${command.name} 指向不存在的面板 ${command.panel}`,
          path: ["contributes", "commands", index, "panel"],
        });
    });
  });
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/** 可以写入 MCP 配置的运行时（和 runtimeCredentialProviderSchema 一致，openclaw 不支持 MCP） */
export const pluginMcpProviders = ["claude", "codex", "opencode", "omp", "copilot"] as const;
export type PluginMcpProvider = (typeof pluginMcpProviders)[number];

/** 房主确认过的一个 MCP：写进了哪些运行时、写的是什么（清单后来改了命令要重新确认） */
export const pluginMcpGrantSchema = z.object({
  providers: z.array(z.enum(pluginMcpProviders)),
  command: z.string(),
  args: z.array(z.string()),
  /** 写进运行时配置时用的名字 */
  entry: z.string(),
  grantedAt: z.string(),
});
export type PluginMcpGrant = z.infer<typeof pluginMcpGrantSchema>;

/** 房主提交卡片上的清单摘要、审批版本和上次授权时间。仅 v2 按房间授权。 */
export const pluginApprovalSchema = z
  .object({
    revision: z.string().min(1),
    approvalVersion: z.string().min(1),
    previous: z.string().nullable(),
    rooms: pluginRoomsSchema.optional(),
  })
  .strict();
export type PluginApproval = z.infer<typeof pluginApprovalSchema>;

/** 房主批准过的状态：只放行批准时清单里申请的那些，清单后来多申请的不会自动生效 */
export const pluginGrantSchema = z.object({
  revision: z.string().optional(),
  rooms: pluginRoomsSchema.optional(),
  guests: z.boolean().optional(),
  permissions: z.array(z.enum(pluginPermissions)),
  /** 批准的是哪个版本；升级后申请的权限变多要重新批准 */
  version: semverSchema,
  grantedAt: z.string(),
  /** 逐个确认过的 MCP，按清单里的 name */
  mcp: z.record(pluginMcpGrantSchema).optional(),
});
export type PluginGrant = z.infer<typeof pluginGrantSchema>;

/** 网页拿到的插件条目（已过滤掉当前查看者不能用的） */
export const pluginSummarySchema = z.object({
  apiVersion: z.number().optional(),
  ...englishMetadata,
  revision: z.string().optional(),
  operations: z.array(z.enum(pluginOperations)).optional(),
  pinned: z.boolean().optional(),
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  permissions: z.array(z.enum(pluginPermissions)),
  panels: z.array(panelSchema),
  commands: z.array(commandSchema),
});
export type PluginSummary = z.infer<typeof pluginSummarySchema>;

/** 房主在本机管理时看到的条目：申请了什么、批准了什么、为什么不能用 */
export const localPluginMcpSchema = mcpServerSchema.extend({
  /** 已写进这些运行时的配置 */
  providers: z.array(z.enum(pluginMcpProviders)),
  /** confirmed：已确认且清单没改；changed：确认后清单改了命令或参数，要重新确认；pending：还没确认 */
  state: z.enum(["pending", "confirmed", "changed"]),
});
export type LocalPluginMcp = z.infer<typeof localPluginMcpSchema>;

/** 从市场、GitHub 或本地导入时记录在插件目录 `.source.json` 的来源元数据 */
export const pluginInstallSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("registry"),
    registryUrl: z.string().min(1).max(500),
    repository: z.string().min(1).max(160),
    branch: z.string().min(1).max(80),
    pluginId: pluginIdSchema,
    path: z.string().min(1).max(240),
    version: semverSchema,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    installedAt: z.string().datetime(),
  }),
  z.object({
    kind: z.literal("github"),
    repository: z.string().min(1).max(160),
    ref: z.string().min(1).max(120),
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    subdir: z.string().max(240),
    pluginId: pluginIdSchema,
    version: semverSchema,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    installedAt: z.string().datetime(),
  }),
  z.object({
    kind: z.literal("local"),
    origin: z.enum(["folder", "zip"]),
    label: z.string().min(1).max(160),
    pluginId: pluginIdSchema,
    version: semverSchema,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    installedAt: z.string().datetime(),
  }),
]);
export type PluginInstallSource = z.infer<typeof pluginInstallSourceSchema>;

export const localPluginSchema = z.object({
  revision: z.string().optional(),
  /** 只用于提交审批。撤销或重装后，即使清单未变也需要重新读取。 */
  approvalVersion: z.string().min(1).optional(),
  apiVersion: z.number().optional(),
  ...englishMetadata,
  resources: pluginResourcesSchema.optional(),
  id: z.string(),
  name: z.string().optional(),
  version: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  dir: z.string(),
  /** 内置随包提供的插件（如 testing），不可卸载 */
  builtin: z.boolean().optional(),
  /** 从市场安装时的来源信息 */
  source: pluginInstallSourceSchema.optional(),
  requested: z.array(z.enum(pluginPermissions)),
  /** 访客能不能看到 */
  guests: z.boolean().optional(),
  panels: z.array(panelSchema).optional(),
  commands: z.array(commandSchema).optional(),
  mcpServers: z.array(localPluginMcpSchema),
  grant: pluginGrantSchema.optional(),
  /** 仅供房主逐房重审，不包含旧权限，也不授予任何访问权。 */
  pendingRooms: z.array(pluginRoomRefSchema).optional(),
  /** enabled：已批准且清单没多申请；needs-approval：没批准或升级后多申请了；invalid：清单不合法或版本不兼容 */
  state: z.enum(["enabled", "needs-approval", "invalid"]),
  problem: z.string().optional(),
});
export type LocalPlugin = z.infer<typeof localPluginSchema>;

/** 插件的批准状态变了（批准、撤销、MCP 确认）：网页收到后重新取能用的插件，撤销的面板立即卸掉 */
export const pluginsChangedEventSchema = z.object({ type: z.literal("plugins.changed") });

/* ---------------- 插件和宿主之间的 postMessage 协议 ---------------- */

/** 插件 → 宿主：调用一个方法，宿主按 id 回 result 或 error */
export type PluginRequest = {
  superhive: 1;
  kind: "request";
  id: number;
  method: PluginMethod;
  params?: unknown;
};
/** 宿主 → 插件 */
export type PluginHostMessage =
  | { superhive: 1; kind: "result"; id: number; result: unknown }
  | { superhive: 1; kind: "error"; id: number; code: PluginErrorCode; message: string }
  | { superhive: 1; kind: "event"; event: "command"; data: { name: string; args: string } }
  | { superhive: 1; kind: "event"; event: "context"; data: PluginContext }
  | {
      superhive: 1;
      kind: "event";
      event: "plugin.records.changed";
      data: PluginRecordsChanged | { type: "resync" };
    };

export type PluginErrorCode =
  | "PERMISSION_DENIED"
  | "UNKNOWN_METHOD"
  | "BAD_PARAMS"
  | "FAILED"
  | "CONFLICT"
  | "NOT_FOUND"
  | "LIMIT_EXCEEDED"
  | "DISCONNECTED";

export type PluginContext = {
  roomId: string;
  locale: string;
  theme: "dark" | "light";
  /** 当前查看者是不是访客 */
  viewer: "owner" | "guest";
  memberId?: string;
  operations?: PluginOperation[];
};

/** 每个方法需要哪条权限；null 表示不需要（只给插件自己的上下文） */
export const pluginMethodPermissions = {
  "context.get": null,
  "host.has": null,
  "records.list": "records:read",
  "records.get": "records:read",
  "records.history": "records:read",
  "actions.run": "records:write",
  "events.subscribe": "records:read",
  "storage.get": "storage:write",
  "storage.set": "storage:write",
  "storage.delete": "storage:write",
  "room.messages": "room:read",
  "room.members": "members:read",
  "composer.insert": "composer:write",
} as const satisfies Record<string, PluginPermission | null>;
export type PluginMethod = keyof typeof pluginMethodPermissions;

/* ---------------- 版本范围 ---------------- */

function parseVersion(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** 比较两个语义化版本号（支持预发布标签）；无法解析时返回 undefined */
export function compareSemver(a: string, b: string): number | undefined {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
    if (!match) return undefined;
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number],
      pre: match[4] ? match[4].split(".") : undefined,
    };
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return undefined;
  const diff = compare(left.core, right.core);
  if (diff !== 0) return diff > 0 ? 1 : -1;
  if (!left.pre && !right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  const max = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < max; i += 1) {
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const lNum = /^\d+$/.test(l);
    const rNum = /^\d+$/.test(r);
    if (lNum && rNum) return Number(l) > Number(r) ? 1 : -1;
    if (lNum !== rNum) return lNum ? -1 : 1;
    return l > r ? 1 : -1;
  }
  return 0;
}

/**
 * 只认最常用的几种写法：`*`、`x.y.z`、`>=x.y.z`、`<x.y.z`、`^x.y.z`、`~x.y.z`，空格分隔表示同时满足。
 * 写不认识的范围时当作不兼容，宁可不加载也不要在不认识的版本上跑。
 */
export function satisfiesEngine(current: string, range: string): boolean {
  const version = parseVersion(current);
  if (!version) return false;
  const parts = range.trim().split(/\s+/);
  return parts.every((part) => {
    if (part === "*") return true;
    const match = /^(>=|<=|>|<|\^|~|=)?(\d+\.\d+\.\d+)$/.exec(part);
    if (!match) return false;
    const target = parseVersion(match[2]!)!;
    const diff = compare(version, target);
    switch (match[1]) {
      case ">=":
        return diff >= 0;
      case "<=":
        return diff <= 0;
      case ">":
        return diff > 0;
      case "<":
        return diff < 0;
      case "^":
        // 0.x 时次版本号就是破坏性变更，和 npm 一致
        return (
          diff >= 0 &&
          (target[0] > 0
            ? version[0] === target[0]
            : target[1] > 0
              ? version[0] === 0 && version[1] === target[1]
              : version[0] === 0 && version[1] === 0 && version[2] === target[2])
        );
      case "~":
        return diff >= 0 && version[0] === target[0] && version[1] === target[1];
      default:
        return diff === 0;
    }
  });
}

import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MARKET_MAX_TOTAL_BYTES,
  PLUGIN_MAX_ROOMS,
  PLUGIN_RESERVED_IDS,
  PLUGIN_SOURCE_FILE,
  PLUGIN_V2_MEDIA_TYPE,
  pluginApprovalSchema,
  pluginGrantSchema,
  pluginIdSchema,
  pluginInstallRequestSchema,
  pluginInstallSourceSchema,
  pluginRoomRefSchema,
  type PluginApproval,
  type PluginGroup,
  type PluginInstallResponse,
  type PluginInstallSource,
  type PluginMarketResponse,
  type PluginOperation,
  type RoomSummary,
  pluginManifestSchema,
  pluginMcpProviders,
  satisfiesEngine,
  serverText,
  zhText,
  type ServerText,
  type LocalPlugin,
  type LocalPluginMcp,
  type PluginManifest,
  type PluginMcpProvider,
  type PluginSummary,
} from "@superhive/protocol";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * 插件注册与审批：
 * - 插件放在数据目录的 plugins/<id>/ 下，根上是 superhive-plugin.json；Server 不执行插件里的任何代码；
 * - 清单申请的权限要房主在本机批准，批准记在 plugins/.grants.json，撤销即刻生效；
 * - 网页面板经一次性前缀的地址加载，响应头带 CSP sandbox（无同源、不能联网），
 *   和宿主之间只能 postMessage，宿主按批准的权限回答。
 */

function forClient<T extends Pick<LocalPlugin, "apiVersion">>(
  request: FastifyRequest,
  plugins: T[],
) {
  const v2 = request.headers.accept
    ?.split(",")
    .some((value) => value.trim() === PLUGIN_V2_MEDIA_TYPE);
  return v2 ? plugins : plugins.filter((plugin) => plugin.apiVersion !== 2);
}

const GRANTS_FILE = ".grants.json";
// 待重审的房间和授权一起原子落盘，只记房间身份，不保存旧权限或侧栏固定。
const storedGrantSchema = pluginGrantSchema.extend({
  pendingRooms: z.array(pluginRoomRefSchema).optional(),
});
type StoredGrant = z.infer<typeof storedGrantSchema>;
const grantsFileSchema = z.record(storedGrantSchema);
export type PluginRegistryRoom = Pick<RoomSummary, "id" | "name" | "createdAt"> & {
  archivedAt?: string | null;
};
// 绑定的是房主实际看到的清单，避免先看旧版、点批准时已换了资源或权限。
function revision(manifest: PluginManifest): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

// 手工替换不会触发 notifyChanged。即使沿用清单和修改时间，也要区分不同的目录。
// 文件系统可能复用 inode，额外比对创建和状态变更时间。读取目录引起的 atime 变化不算。
function directoryStamp(dir: string): string | undefined {
  try {
    const stat = lstatSync(dir, { bigint: true });
    if (stat.isDirectory())
      return [dir, stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(":");
  } catch {
    // 枚举后目录可能已被移走或无法访问，不能继续使用旧审批。
  }
  return undefined;
}

/** 面板里允许的静态文件；其它扩展名一律 404，不按内容猜类型 */
const ASSET_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

type Loaded =
  | {
      id: string;
      dir: string;
      builtin?: boolean;
      source?: PluginInstallSource;
      manifest: PluginManifest;
      directoryStamp: string;
      problem?: undefined;
    }
  | {
      id: string;
      dir: string;
      builtin?: boolean;
      source?: PluginInstallSource;
      manifest?: undefined;
      problem: string;
    };

export type PluginMarketService = {
  list(options?: { refresh?: boolean }): Promise<PluginMarketResponse>;
  install(pluginId: string): Promise<PluginInstallResponse>;
  installFromGitHub(input: {
    spec: string;
    subdir?: string;
    ref?: string;
  }): Promise<PluginInstallResponse>;
  installFromFolder(dir: string): Promise<PluginInstallResponse>;
  installFromZip(archive: Buffer, filename?: string): Promise<PluginInstallResponse>;
};

/**
 * 把插件的 MCP 写进本机 Agent 运行时的全局配置（Server 里由 RuntimeConfigStore 实现）。
 * 只写 stdio：命令是绝对路径或 PATH 上的程序名，参数原样，不经过 shell。
 */
export type PluginMcpWriter = {
  /** 没开本机 Agent 时仍可清除之前写入的配置。 */
  canInstall?: boolean;
  put: (
    provider: PluginMcpProvider,
    entry: string,
    server: { command: string; args: string[] },
  ) => void;
  remove: (provider: PluginMcpProvider, entry: string) => void;
};

export class PluginError extends Error {
  readonly text: ServerText | undefined;

  constructor(
    readonly code:
      | "PLUGIN_NOT_FOUND"
      | "PLUGIN_INVALID"
      | "PLUGIN_NOT_APPROVED"
      | "PLUGIN_BUILTIN"
      | "PLUGIN_MCP_NOT_FOUND"
      | "PLUGIN_MCP_UNAVAILABLE"
      | "PLUGIN_MCP_WRITE_FAILED"
      | "PLUGIN_MARKET_DISABLED"
      | "PLUGIN_MARKET_UNAVAILABLE"
      | "PLUGIN_MARKET_NOT_FOUND"
      | "PLUGIN_MARKET_INTEGRITY_FAILED"
      | "PLUGIN_MARKET_INCOMPATIBLE"
      | "PLUGIN_MARKET_BUSY",
    message: string | ServerText,
  ) {
    super(typeof message === "string" ? message : zhText(message));
    this.text = typeof message === "string" ? undefined : message;
  }
}

/** 写进运行时配置的名字：带上插件 id，和房主自己配的 MCP 分开，也方便撤销时找回来 */
export function pluginMcpEntryName(pluginId: string, name: string): string {
  return `plugin-${pluginId.replace(/\./g, "-")}-${name}`;
}

/**
 * 清单里的命令和参数按插件目录解析：以 ./ 开头的是插件里的文件（解析成绝对路径，不能跳出插件目录），
 * 别的（node、python3、uvx…）当 PATH 上的程序名原样写。不支持 shell 语法。
 */
export function resolvePluginMcpCommand(
  dir: string,
  server: { command: string; args: string[] },
): { command: string; args: string[] } {
  const root = path.resolve(dir);
  const inside = (value: string) => {
    const resolved = path.resolve(root, value);
    if (resolved !== root && !resolved.startsWith(root + path.sep))
      throw new PluginError("PLUGIN_INVALID", `${value} 跳出了插件目录`);
    return resolved;
  };
  const local = (value: string) => value.startsWith("./") || value.startsWith("../");
  if (!local(server.command) && /[\\/]/.test(server.command))
    throw new PluginError("PLUGIN_INVALID", "MCP 命令要么是 ./ 开头的插件内文件，要么是程序名");
  return {
    command: local(server.command) ? inside(server.command) : server.command,
    args: server.args.map((arg) => (local(arg) ? inside(arg) : arg)),
  };
}

export class PluginRegistry {
  readonly dir: string;
  readonly hostVersion: string;
  // 同清单重装和批准后撤销都会回到「没有授权」。审批版本还要绑定本次扫描到的目录。
  // 版本仅供在途请求比对，重启后重新生成，不改变已落盘的授权和清单摘要。
  private readonly approvalVersions = new Map<string, { stamp: string; version: string }>();
  /** 批准记录的缓存：文件的修改时间和大小没变就不重读；房主手动删改 .grants.json 也随即生效 */
  private grantsCache: { stamp: string; value: Record<string, StoredGrant> } | undefined;
  private readonly onChange: (() => void) | undefined;
  private mcpWriter: PluginMcpWriter | undefined;

  private readonly builtinDir: string | undefined;
  readonly rooms: (includeArchived?: boolean) => PluginRegistryRoom[];
  private readonly checkSchema: ((manifest: PluginManifest, roomIds: string[]) => void) | undefined;
  constructor(options: {
    builtinDir?: string;
    rooms?: (includeArchived?: boolean) => PluginRegistryRoom[];
    checkSchema?: (manifest: PluginManifest, roomIds: string[]) => void;
    dir: string;
    hostVersion: string;
    /** 批准、撤销、MCP 确认后调用：Server 借此通知网页 */
    onChange?: () => void;
    mcp?: PluginMcpWriter;
  }) {
    this.builtinDir = options.builtinDir;
    this.rooms = options.rooms ?? (() => []);
    this.checkSchema = options.checkSchema;
    this.dir = options.dir;
    this.hostVersion = options.hostVersion;
    this.onChange = options.onChange;
    this.mcpWriter = options.mcp;
  }

  /** 运行时配置在本机路由注册时才有，晚一步接上 */
  setMcpWriter(writer: PluginMcpWriter | undefined): void {
    this.mcpWriter = writer;
  }

  get canWriteMcp(): boolean {
    return !!this.mcpWriter && this.mcpWriter.canInstall !== false;
  }

  private approvalVersion(id: string, stamp: string): string {
    let approval = this.approvalVersions.get(id);
    if (approval?.stamp !== stamp) {
      approval = { stamp, version: randomBytes(16).toString("hex") };
      this.approvalVersions.set(id, approval);
    }
    return approval.version;
  }

  /** 先作废旧审批，再通知网页获取新版本。 */
  notifyChanged(id: string): void {
    this.approvalVersions.delete(id);
    this.onChange?.();
  }

  isBuiltin(id: string): boolean {
    if ((PLUGIN_RESERVED_IDS as readonly string[]).includes(id)) return true;
    return this.scan().some((item) => item.id === id && item.builtin === true);
  }

  private readSource(dir: string): PluginInstallSource | undefined {
    try {
      const parsed = pluginInstallSourceSchema.safeParse(
        JSON.parse(readFileSync(path.join(dir, PLUGIN_SOURCE_FILE), "utf8")),
      );
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  private grantsStamp(): string {
    try {
      const stat = statSync(path.join(this.dir, GRANTS_FILE));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "missing";
    }
  }

  private get grants(): Record<string, StoredGrant> {
    const stamp = this.grantsStamp();
    if (this.grantsCache?.stamp === stamp) return this.grantsCache.value;
    // 授权文件被外部改写或删除，无法确认哪些插件经历过撤销。
    if (this.grantsCache) this.approvalVersions.clear();
    let value: Record<string, StoredGrant> = {};
    try {
      const parsed = grantsFileSchema.safeParse(
        JSON.parse(readFileSync(path.join(this.dir, GRANTS_FILE), "utf8")),
      );
      if (parsed.success) value = parsed.data;
    } catch {
      // 没有或读不懂：当作什么都没批准（宁可停用，也不按猜的放行）
    }
    this.grantsCache = { stamp, value };
    return value;
  }

  // 读、改、原子替换在同一轮完成，落盘成功后才更新授权缓存。
  private writeGrants(value: Record<string, StoredGrant>): void {
    mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, GRANTS_FILE);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
    this.grantsCache = { stamp: this.grantsStamp(), value };
  }

  /** 每次现扫目录：插件不多，装上、删掉、改清单都不用重启 */
  private scan(onlyId?: string): Loaded[] {
    const result: Loaded[] = [];
    // 审批时只复查目标插件，不作废未参与本次扫描的其它卡片。
    const expired = new Set(onlyId === undefined ? this.approvalVersions.keys() : [onlyId]);
    const entries: Array<{ name: string; dir: string; builtin?: boolean }> = existsSync(this.dir)
      ? readdirSync(this.dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
          .map((entry) => ({ name: entry.name, dir: path.join(this.dir, entry.name) }))
      : [];
    if (this.builtinDir && !entries.some((item) => item.name === "testing")) {
      const dir = path.join(this.builtinDir, "testing");
      if (existsSync(path.join(dir, PLUGIN_MANIFEST_FILE)))
        entries.push({ name: "testing", dir, builtin: true });
    }
    for (const entry of entries) {
      if (onlyId !== undefined && entry.name !== onlyId) continue;
      const { dir, builtin } = entry;
      const stamp = directoryStamp(dir);
      if (!stamp) continue;
      const source = builtin ? undefined : this.readSource(dir);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path.join(dir, PLUGIN_MANIFEST_FILE), "utf8"));
      } catch {
        result.push({
          id: entry.name,
          dir,
          ...(builtin ? { builtin } : {}),
          ...(source ? { source } : {}),
          problem: `缺少或无法解析 ${PLUGIN_MANIFEST_FILE}`,
        });
        continue;
      }
      const parsed = pluginManifestSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        result.push({
          id: entry.name,
          dir,
          ...(builtin ? { builtin } : {}),
          ...(source ? { source } : {}),
          problem: `清单不合法：${issue?.path.join(".") || "(根)"} ${issue?.message ?? ""}`.trim(),
        });
        continue;
      }
      if (parsed.data.id !== entry.name) {
        result.push({
          id: entry.name,
          dir,
          ...(builtin ? { builtin } : {}),
          ...(source ? { source } : {}),
          problem: `清单 id ${parsed.data.id} 和目录名不一致`,
        });
        continue;
      }
      if (!satisfiesEngine(this.hostVersion, parsed.data.engines.superhive)) {
        result.push({
          id: entry.name,
          dir,
          ...(builtin ? { builtin } : {}),
          ...(source ? { source } : {}),
          problem: `要求 SuperHive ${parsed.data.engines.superhive}，当前是 ${this.hostVersion}`,
        });
        continue;
      }
      if (this.approvalVersions.get(entry.name)?.stamp === stamp) expired.delete(entry.name);
      result.push({
        id: entry.name,
        dir,
        directoryStamp: stamp,
        ...(builtin ? { builtin } : {}),
        ...(source ? { source } : {}),
        manifest: parsed.data,
      });
    }
    // 任何一次扫描看到目录消失、替换或清单失效，就不能再接受之前发出的请求。
    for (const id of expired) this.approvalVersions.delete(id);
    return result.sort((a, b) => a.id.localeCompare(b.id));
  }

  private approvalState(id: string, revision: string | undefined) {
    const entries = this.grants;
    const stored = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (!stored) return { grant: undefined, pendingRooms: [] };
    const { pendingRooms = [], ...grant } = stored;
    // 市场覆盖安装后旧授权已撤销，只留下待审名单。旧版读到空 rooms 也不会放行。
    if (pendingRooms.length && grant.rooms?.length === 0) return { grant: undefined, pendingRooms };
    if (!revision || revision === grant.revision || !grant.rooms) return { grant, pendingRooms };
    // 连续升级时还要保留更早版本未审完的房间。
    const pending = new Map(pendingRooms.map((r) => [r.roomId, r]));
    for (const { roomId, createdAt } of grant.rooms) pending.set(roomId, { roomId, createdAt });
    return { grant, pendingRooms: [...pending.values()] };
  }

  private describe(item: Loaded): LocalPlugin {
    const current = item.manifest && revision(item.manifest);
    const { grant, pendingRooms } = this.approvalState(item.id, current);
    if (!item.manifest)
      return {
        id: item.id,
        dir: item.dir,
        ...(item.builtin ? { builtin: true } : {}),
        ...(item.source ? { source: item.source } : {}),
        requested: [],
        mcpServers: [],
        ...(grant ? { grant } : {}),
        state: "invalid",
        problem: item.problem,
      };
    const { manifest } = item;
    // 升级后多申请了权限：整体停用，等房主重新批准；没多申请的小版本升级照常可用
    const covered = Boolean(
      grant &&
      (manifest.apiVersion === 2
        ? grant.revision === current && grant.rooms?.length
        : !grant.rooms && (!manifest.guests || grant.guests === true)) &&
      manifest.permissions.every((permission) => grant.permissions.includes(permission)),
    );
    const mcpServers: LocalPluginMcp[] = manifest.contributes.mcpServers.map((server) => {
      const approved = grant?.mcp?.[server.name];
      if (!approved) return { ...server, providers: [], state: "pending" };
      let same = false;
      try {
        const resolved = resolvePluginMcpCommand(item.dir, server);
        same =
          resolved.command === approved.command &&
          JSON.stringify(resolved.args) === JSON.stringify(approved.args);
      } catch {
        same = false;
      }
      return { ...server, providers: approved.providers, state: same ? "confirmed" : "changed" };
    });
    return {
      id: item.id,
      name: manifest.name,
      ...(manifest.nameEn ? { nameEn: manifest.nameEn } : {}),
      ...(manifest.descriptionEn ? { descriptionEn: manifest.descriptionEn } : {}),
      version: manifest.version,
      description: manifest.description,
      ...(manifest.author ? { author: manifest.author } : {}),
      dir: item.dir,
      ...(item.builtin ? { builtin: true } : {}),
      ...(item.source ? { source: item.source } : {}),
      requested: manifest.permissions,
      apiVersion: manifest.apiVersion,
      revision: current,
      approvalVersion: this.approvalVersion(item.id, item.directoryStamp),
      resources: manifest.contributes.resources,
      guests: manifest.guests,
      panels: manifest.contributes.panels,
      commands: manifest.contributes.commands,
      mcpServers,
      ...(grant ? { grant } : {}),
      ...(manifest.apiVersion === 2 && pendingRooms.length ? { pendingRooms } : {}),
      state: covered ? "enabled" : "needs-approval",
    };
  }

  list(): LocalPlugin[] {
    return this.scan().map((item) => this.describe(item));
  }

  private enabledManifest(id: string): { manifest: PluginManifest; dir: string } | undefined {
    const item = this.scan().find((candidate) => candidate.id === id);
    if (!item?.manifest || this.describe(item).state !== "enabled") return undefined;
    return { manifest: item.manifest, dir: item.dir };
  }

  /** 在每次调用时核对房间、成员组和当前清单。房间删除重建后即使同名也不会继承授权。 */
  accessible(group: PluginGroup, roomId: string) {
    const result: Array<{
      manifest: PluginManifest;
      operations: PluginOperation[];
      pinned: boolean;
    }> = [];
    const room = this.rooms().find((item) => item.id === roomId);
    for (const item of this.scan()) {
      const manifest = item.manifest;
      if (!manifest || this.describe(item).state !== "enabled") continue;
      if ((group === "guest" || group === "guestAgent") && !manifest.guests) continue;
      const access = this.grants[item.id]?.rooms?.find(
        (r) => r.roomId === roomId && r.createdAt === room?.createdAt,
      );
      if (manifest.apiVersion === 2 && !access?.[group].includes("read")) continue;
      result.push({ manifest, operations: access?.[group] ?? [], pinned: access?.pin ?? false });
    }
    return result;
  }
  enabled(viewer: "owner" | "guest", roomId = ""): PluginSummary[] {
    return this.accessible(viewer, roomId).map(({ manifest, operations, pinned }) => ({
      id: manifest.id,
      name: manifest.name,
      ...(manifest.nameEn ? { nameEn: manifest.nameEn } : {}),
      ...(manifest.descriptionEn ? { descriptionEn: manifest.descriptionEn } : {}),
      version: manifest.version,
      description: manifest.description,
      permissions: manifest.permissions,
      panels: manifest.contributes.panels,
      commands: manifest.contributes.commands,
      ...(manifest.apiVersion === 2
        ? { apiVersion: 2, revision: revision(manifest), operations, pinned }
        : {}),
    }));
  }

  /** 核对房主看到的清单和授权状态后同步写入，避免批准期间插件被替换。 */
  async grant(id: string, now: Date, approval: PluginApproval): Promise<LocalPlugin | undefined> {
    const [item] = this.scan(id);
    if (!item?.manifest) return item ? this.describe(item) : undefined;
    const manifest = item.manifest;
    const current = revision(manifest);
    const { grant: previous, pendingRooms } = this.approvalState(id, current);
    let pending = pendingRooms;
    const reviewed = this.approvalVersions.get(id);
    if (
      !reviewed ||
      approval.revision !== current ||
      approval.approvalVersion !== reviewed.version ||
      approval.previous !== (previous?.grantedAt ?? null) ||
      (manifest.apiVersion === 2) !== (approval.rooms !== undefined)
    )
      throw new PluginError("PLUGIN_INVALID", serverText("error.plugin.approvalChanged"));
    let roomGrants = approval.rooms;
    if (roomGrants) {
      const rooms = new Map(this.rooms(true).map((room) => [room.id, room]));
      const changed = previous ? previous.revision !== current : pendingRooms.length > 0;
      const exists = (r: { roomId: string; createdAt: string }) =>
        rooms.get(r.roomId)?.createdAt === r.createdAt;
      const existing = changed ? [] : (previous?.rooms ?? []).filter(exists);
      // 归档的房间不在设置页可选范围内。只保留同一版已授予的配置，不接受客户端增改。
      const archived = existing.filter((r) => rooms.get(r.roomId)?.archivedAt);
      if (archived.length) {
        const saved = new Map(archived.map((r) => [r.roomId, r]));
        // 批量追加会原样带回归档配置，避免填表期间恢复的房间被误停用。
        // 旧客户端不带这些配置也能保存。任何修改仍由下面的归档检查拒绝。
        roomGrants = roomGrants.filter((r) => !isDeepStrictEqual(saved.get(r.roomId), r));
      }
      const enabled = new Set(existing.map((r) => r.roomId));
      const added = roomGrants.filter((r) => !enabled.has(r.roomId));
      const selected = new Set(roomGrants.map((r) => r.roomId));
      const toReview = pendingRooms.filter(exists);
      pending = toReview.filter((r) => !selected.has(r.roomId));
      // 首次重审后仍只允许逐房重审。未曾授权的新房间可以继续批量追加。
      if (
        !roomGrants.length ||
        roomGrants.length + archived.length > PLUGIN_MAX_ROOMS ||
        (added.length > 1 && (changed || pending.length !== toReview.length)) ||
        roomGrants.some(
          (r) =>
            !exists(r) ||
            rooms.get(r.roomId)?.archivedAt ||
            !r.owner.includes("read") ||
            (!manifest.guests && (r.guest.length || r.guestAgent.length)) ||
            (!manifest.permissions.includes("records:write") &&
              [r.owner, r.agent, r.guest, r.guestAgent].some((ops) =>
                ops.some((op) => op !== "read"),
              )),
        )
      )
        throw new PluginError("PLUGIN_INVALID", "请检查房间和成员权限。");
      const pinned = roomGrants.filter((r) => r.pin);
      if (
        pinned.length &&
        (!manifest.contributes.panels.some((p) => p.placement === "side-tab") ||
          this.list().some(
            (other) =>
              other.id !== id &&
              other.state === "enabled" &&
              other.grant?.rooms?.some(
                (r) =>
                  r.pin && pinned.some((p) => p.roomId === r.roomId && p.createdAt === r.createdAt),
              ),
          ))
      )
        throw new PluginError(
          "PLUGIN_INVALID",
          "每个房间只能固定一个插件面板，请先取消原来的固定。",
        );
      this.checkSchema?.(
        manifest,
        roomGrants.map((r) => r.roomId),
      );
      if (archived.length) roomGrants = [...roomGrants, ...archived];
    }
    const grant: StoredGrant = {
      ...(roomGrants ? { revision: approval.revision, rooms: roomGrants } : {}),
      ...(roomGrants && pending.length ? { pendingRooms: pending } : {}),
      guests: manifest.guests,
      permissions: [...item.manifest.permissions],
      version: item.manifest.version,
      grantedAt:
        previous && previous.grantedAt >= now.toISOString()
          ? new Date(Date.parse(previous.grantedAt) + 1).toISOString()
          : now.toISOString(),
      ...(previous?.mcp ? { mcp: previous.mcp } : {}),
    };
    // 房间校验期间可能新增同名本地插件，原内置目录仍然存在。按列表的优先级重新选择来源。
    const [selected] = this.scan(id);
    const grants = this.grants;
    const latest = this.approvalVersions.get(id);
    if (
      latest !== reviewed ||
      !selected?.manifest ||
      selected.builtin !== item.builtin ||
      selected.directoryStamp !== reviewed.stamp ||
      revision(selected.manifest) !== approval.revision ||
      directoryStamp(selected.dir) !== reviewed.stamp
    ) {
      if (latest === reviewed) this.approvalVersions.delete(id);
      throw new PluginError("PLUGIN_INVALID", serverText("error.plugin.approvalChanged"));
    }
    this.writeGrants({ ...grants, [id]: grant });
    this.notifyChanged(id);
    return this.describe(selected);
  }

  /** 撤销：面板、命令立即失效，写进运行时的 MCP 一并删掉 */
  revoke(id: string, replacement?: PluginManifest): boolean {
    const grant = Object.hasOwn(this.grants, id) ? this.grants[id] : undefined;
    if (!grant) {
      this.approvalVersions.delete(id);
      return false;
    }
    for (const approved of Object.values(grant.mcp ?? {}))
      for (const provider of approved.providers) this.removeEntry(provider, approved.entry);
    const next = { ...this.grants };
    delete next[id];
    if (replacement?.apiVersion === 2) {
      const { pendingRooms } = this.approvalState(id, revision(replacement));
      if (pendingRooms.length) {
        next[id] = {
          rooms: [],
          permissions: [],
          version: grant.version,
          grantedAt: grant.grantedAt,
          pendingRooms,
        };
      }
    }
    this.writeGrants(next);
    this.notifyChanged(id);
    return true;
  }

  /** 卸载：先撤销授权和本机 MCP 配置，再安全删除插件目录（保留数据库历史记录） */
  async uninstall(id: string): Promise<boolean> {
    if (!pluginIdSchema.safeParse(id).success)
      throw new PluginError("PLUGIN_INVALID", "插件 id 不合法");
    if ((PLUGIN_RESERVED_IDS as readonly string[]).includes(id))
      throw new PluginError("PLUGIN_BUILTIN", "内置插件不能卸载");
    const root = path.resolve(this.dir);
    const target = path.resolve(root, id);
    if (path.dirname(target) !== root) throw new PluginError("PLUGIN_INVALID", "插件路径不合法");
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      if (this.scan().some((item) => item.id === id && item.builtin))
        throw new PluginError("PLUGIN_BUILTIN", "内置插件不能卸载");
      throw new PluginError("PLUGIN_NOT_FOUND", `找不到插件 ${id}`);
    }
    const revoked = this.revoke(id);
    if (stat.isSymbolicLink()) unlinkSync(target);
    else rmSync(target, { recursive: true, force: true });
    if (!revoked) this.notifyChanged(id);
    return true;
  }

  private removeEntry(provider: PluginMcpProvider, entry: string) {
    try {
      this.mcpWriter?.remove(provider, entry);
    } catch {
      // 房主已经手动删掉、或配置文件读不懂：撤销照样完成，不留着批准记录
    }
  }

  /**
   * 房主确认一个 MCP 写进哪些运行时；providers 为空等于不再给任何运行时用。
   * 要先批准插件本身；命令按插件目录解析成绝对路径再写，之后清单改了命令要重新确认。
   */
  async setMcp(
    id: string,
    name: string,
    providers: PluginMcpProvider[],
    now = new Date(),
  ): Promise<LocalPlugin> {
    const item = this.scan().find((candidate) => candidate.id === id);
    if (!item) throw new PluginError("PLUGIN_NOT_FOUND", id);
    if (!item.manifest) throw new PluginError("PLUGIN_INVALID", item.problem);
    const grant = this.grants[id];
    if (!grant || this.describe(item).state !== "enabled")
      throw new PluginError("PLUGIN_NOT_APPROVED", "先批准插件，再确认它的 MCP");
    const server = item.manifest.contributes.mcpServers.find((entry) => entry.name === name);
    if (!server) throw new PluginError("PLUGIN_MCP_NOT_FOUND", name);
    const writer = this.mcpWriter;
    if (!this.canWriteMcp && providers.length)
      throw new PluginError("PLUGIN_MCP_UNAVAILABLE", "这台 Server 没有管理本机运行时配置");
    const wanted = [...new Set(providers)].filter((provider) =>
      (pluginMcpProviders as readonly string[]).includes(provider),
    );
    const resolved = resolvePluginMcpCommand(item.dir, server);
    const entry = pluginMcpEntryName(id, name);
    const previous = grant.mcp?.[name];
    // 先写新的，全部成功后再删不要的；中途失败把这次写进去的撤回，批准记录不变
    const written: PluginMcpProvider[] = [];
    try {
      for (const provider of wanted) {
        writer!.put(provider, entry, resolved);
        written.push(provider);
      }
    } catch (error) {
      for (const provider of written)
        if (!previous?.providers.includes(provider)) this.removeEntry(provider, entry);
      throw new PluginError(
        "PLUGIN_MCP_WRITE_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
    for (const provider of previous?.providers ?? [])
      if (!wanted.includes(provider)) this.removeEntry(provider, previous!.entry);
    const mcp = { ...grant.mcp };
    if (wanted.length)
      mcp[name] = { providers: wanted, ...resolved, entry, grantedAt: now.toISOString() };
    else delete mcp[name];
    const next = { ...grant, mcp };
    this.writeGrants({ ...this.grants, [id]: next });
    this.onChange?.();
    return this.describe(item);
  }

  /**
   * 面板静态文件的真实路径；插件没启用、扩展名不在表里、跳出插件目录（含软链）时返回 undefined。
   * 每次都重新核对启用状态，撤销后已打开的面板再取文件也会失败。
   */
  asset(id: string, relative: string): { file: string; type: string } | undefined {
    const plugin = this.enabledManifest(id);
    if (!plugin) return undefined;
    const type = ASSET_TYPES[path.extname(relative).toLowerCase()];
    if (!type || relative.includes("\0")) return undefined;
    const root = realpathSync(plugin.dir);
    const candidate = path.resolve(root, relative);
    if (!existsSync(candidate)) return undefined;
    const real = realpathSync(candidate);
    if (real !== root && !real.startsWith(root + path.sep)) return undefined;
    if (!statSync(real).isFile()) return undefined;
    return { file: real, type };
  }

  panelEntry(id: string, panelId: string): string | undefined {
    return this.enabledManifest(id)?.manifest.contributes.panels.find(
      (panel) => panel.id === panelId,
    )?.entry;
  }
}

/** 插件面板的响应头：无同源沙箱、不能联网、不能被别的页面嵌入 */
export function pluginFrameCsp(ancestor?: string): string {
  return [
    // 不给 allow-same-origin：面板是不透明源，读不到网页的 localStorage、Cookie，也不能带凭证调 API
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    // 第一阶段不开放联网；要联网的插件等第二阶段的 network 权限（按域名放行）
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors 'self'${ancestor ? ` ${ancestor}` : ""}`,
  ].join("; ");
}

const FRAME_TTL_MS = 60 * 60_000;

const PLUGIN_ERROR_STATUS: Record<PluginError["code"], number> = {
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_MCP_NOT_FOUND: 404,
  PLUGIN_INVALID: 409,
  PLUGIN_NOT_APPROVED: 409,
  PLUGIN_BUILTIN: 409,
  PLUGIN_MCP_UNAVAILABLE: 409,
  PLUGIN_MCP_WRITE_FAILED: 500,
  PLUGIN_MARKET_DISABLED: 404,
  PLUGIN_MARKET_UNAVAILABLE: 502,
  PLUGIN_MARKET_NOT_FOUND: 404,
  PLUGIN_MARKET_INTEGRITY_FAILED: 422,
  PLUGIN_MARKET_INCOMPATIBLE: 409,
  PLUGIN_MARKET_BUSY: 409,
};

const setMcpBodySchema = z.object({
  providers: z.array(z.enum(pluginMcpProviders)).max(pluginMcpProviders.length),
});

/** 本机房主管理插件：列出、批准、撤销、逐个确认 MCP、插件市场安装/更新、自定义导入与卸载 */
export function registerPluginLocalRoutes(
  app: FastifyInstance,
  options: {
    registry: PluginRegistry;
    market?: PluginMarketService;
    authorizeLocal: (request: FastifyRequest, reply: FastifyReply) => boolean;
    /** 仅允许在 Server 所在本机执行的操作（打开目录、读取本机文件夹路径） */
    authorizeHere?: (request: FastifyRequest, reply: FastifyReply) => boolean;
    openDir?: (dir: string) => Promise<void>;
    audit?: (
      action: "grant" | "revoke" | "mcp" | "install" | "update" | "uninstall",
      id: string,
      detail: string[],
    ) => void;
  },
): void {
  const { registry, market, authorizeLocal } = options;
  const authorizeHere = options.authorizeHere ?? authorizeLocal;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof PluginError)
      // 保留插件接口原有的 message，同时让网页按当前语言显示 HTTP 错误。
      return reply.code(PLUGIN_ERROR_STATUS[error.code]).send({
        code: error.code,
        message: error.message,
        error: error.message,
        text: error.text,
      });
    throw error;
  };
  app.get("/api/local/plugins", async (request, reply) => {
    if (!authorizeLocal(request, reply)) return reply;
    const rooms = registry.rooms(true);
    const current = new Map(rooms.map((r) => [r.id, r.createdAt]));
    const plugins = forClient(request, registry.list());
    // 容量包含归档房间，但已删除、同名重建的旧记录不占名额。
    for (const plugin of plugins) {
      if (plugin.grant?.rooms)
        plugin.grant.rooms = plugin.grant.rooms.filter(
          (r) => current.get(r.roomId) === r.createdAt,
        );
    }
    return reply.header("Cache-Control", "no-store").send({
      dir: registry.dir,
      canOpenDir: Boolean(options.openDir),
      mcpProviders: registry.canWriteMcp ? pluginMcpProviders : [],
      plugins,
      rooms: rooms
        .filter((r) => !r.archivedAt)
        .map(({ id, name, createdAt }) => ({ id, name, createdAt })),
    });
  });
  app.get<{ Querystring: { refresh?: string } }>(
    "/api/local/plugins/market",
    async (request, reply) => {
      if (!authorizeLocal(request, reply)) return reply;
      if (!market)
        return reply
          .code(404)
          .send({ code: "PLUGIN_MARKET_DISABLED", message: "这台 Server 未启用插件市场。" });
      const refresh = request.query.refresh === "1" || request.query.refresh === "true";
      try {
        const result = await market.list({ refresh });
        return reply.header("Cache-Control", "no-store").send(result);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );
  app.post("/api/local/plugins/install", async (request, reply) => {
    const body = pluginInstallRequestSchema.safeParse(request.body);
    if (!body.success) {
      if (!authorizeLocal(request, reply)) return reply;
      return reply.code(400).send({ code: "BAD_REQUEST", message: "安装参数不合法。" });
    }
    // 从本机文件夹导入只能由 Server 所在本机操作，防止远端设备探测宿主机路径
    if (body.data.source === "folder") {
      if (!authorizeHere(request, reply)) return reply;
    } else if (!authorizeLocal(request, reply)) {
      return reply;
    }
    if (!market)
      return reply
        .code(404)
        .send({ code: "PLUGIN_MARKET_DISABLED", message: "这台 Server 未启用插件市场。" });
    try {
      let result: PluginInstallResponse;
      if (body.data.source === "registry") {
        result = await market.install(body.data.pluginId);
      } else if (body.data.source === "github") {
        result = await market.installFromGitHub({
          spec: body.data.spec,
          ...(body.data.subdir ? { subdir: body.data.subdir } : {}),
          ...(body.data.ref ? { ref: body.data.ref } : {}),
        });
      } else {
        result = await market.installFromFolder(body.data.dir);
      }
      const sourceDetail =
        result.installedFrom.kind === "registry"
          ? [result.installedFrom.repository, result.installedFrom.version]
          : result.installedFrom.kind === "github"
            ? [`github:${result.installedFrom.repository}`, result.installedFrom.commit.slice(0, 7)]
            : [`local:${result.installedFrom.origin}`, result.installedFrom.label];
      options.audit?.(result.updated ? "update" : "install", result.plugin.id, sourceDetail);
      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });
  app.post("/api/local/plugins/import-zip", async (request, reply) => {
    if (!authorizeLocal(request, reply)) return reply;
    if (!market)
      return reply
        .code(404)
        .send({ code: "PLUGIN_MARKET_DISABLED", message: "这台 Server 未启用插件市场。" });
    if (typeof request.isMultipart !== "function" || !request.isMultipart()) {
      return reply
        .code(400)
        .send({ code: "BAD_REQUEST", message: "请使用 multipart/form-data 上传 .zip 插件包。" });
    }
    const file = await request.file({
      limits: { fileSize: PLUGIN_MARKET_MAX_TOTAL_BYTES, files: 1 },
    });
    if (!file) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "缺少上传的 .zip 文件。" });
    }
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for await (const chunk of file.file) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        if (received > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
          file.file.resume();
          return reply.code(422).send({
            code: "PLUGIN_MARKET_INTEGRITY_FAILED",
            message: "ZIP 压缩包超过 5 MiB 大小限制。",
          });
        }
        chunks.push(buf);
      }
      if (file.file.truncated) {
        return reply.code(422).send({
          code: "PLUGIN_MARKET_INTEGRITY_FAILED",
          message: "ZIP 压缩包超过 5 MiB 大小限制。",
        });
      }
    } catch {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "读取上传的 ZIP 文件失败。" });
    }
    try {
      const result = await market.installFromZip(Buffer.concat(chunks), file.filename);
      options.audit?.(result.updated ? "update" : "install", result.plugin.id, [
        "local:zip",
        file.filename || "plugin.zip",
      ]);
      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });
  app.post("/api/local/plugins/open-dir", async (request, reply) => {
    if (!authorizeHere(request, reply)) return reply;
    if (!options.openDir) {
      return reply
        .code(404)
        .send({ code: "PLUGIN_MARKET_DISABLED", message: "不支持打开插件目录。" });
    }
    mkdirSync(registry.dir, { recursive: true });
    await options.openDir(registry.dir);
    return { opened: true, dir: registry.dir };
  });
  app.delete<{ Params: { id: string } }>("/api/local/plugins/:id", async (request, reply) => {
    if (!authorizeLocal(request, reply)) return reply;
    try {
      await registry.uninstall(request.params.id);
      options.audit?.("uninstall", request.params.id, []);
      return { uninstalled: true, id: request.params.id };
    } catch (error) {
      return fail(reply, error);
    }
  });
  app.post<{ Params: { id: string } }>("/api/local/plugins/:id/grant", async (request, reply) => {
    if (!authorizeLocal(request, reply)) return reply;
    if (
      request.body === undefined ||
      (request.body &&
        typeof request.body === "object" &&
        !Object.hasOwn(request.body, "approvalVersion"))
    )
      return fail(
        reply,
        new PluginError("PLUGIN_INVALID", serverText("error.plugin.approvalMissing")),
      );
    const body = pluginApprovalSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ code: "BAD_REQUEST" });
    let plugin;
    try {
      plugin = await registry.grant(request.params.id, new Date(), body.data);
    } catch (error) {
      return fail(reply, error);
    }
    if (!plugin) return reply.code(404).send({ code: "PLUGIN_NOT_FOUND" });
    if (plugin.state === "invalid")
      return reply.code(409).send({ code: "PLUGIN_INVALID", message: plugin.problem });
    options.audit?.("grant", plugin.id, [
      ...(plugin.grant?.permissions ?? []),
      ...(plugin.grant?.rooms ?? []).map((r) => JSON.stringify(r)),
    ]);
    return { plugin };
  });
  app.delete<{ Params: { id: string } }>("/api/local/plugins/:id/grant", async (request, reply) => {
    if (!authorizeLocal(request, reply)) return reply;
    const revoked = registry.revoke(request.params.id);
    if (revoked) options.audit?.("revoke", request.params.id, []);
    return { revoked };
  });
  app.put<{ Params: { id: string; name: string } }>(
    "/api/local/plugins/:id/mcp/:name",
    async (request, reply) => {
      if (!authorizeLocal(request, reply)) return reply;
      const body = setMcpBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ code: "BAD_REQUEST" });
      try {
        const plugin = await registry.setMcp(
          request.params.id,
          request.params.name,
          body.data.providers,
        );
        options.audit?.("mcp", request.params.id, [request.params.name, ...body.data.providers]);
        return { plugin };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );
}

/** 房间里用插件：列出能用的、申请面板地址、取面板文件 */
export function registerPluginRoomRoutes(
  app: FastifyInstance,
  options: {
    registry: PluginRegistry;
    /** 能进这个房间时返回查看者身份；不能时已发出响应 */
    authorizeRoom: (
      request: FastifyRequest,
      reply: FastifyReply,
      roomId: string,
    ) => "owner" | "guest" | undefined;
    frameAncestorOf: (origin: string | undefined) => string | undefined;
    now?: () => number;
  },
): void {
  const { registry } = options;
  const clock = options.now ?? Date.now;
  const frames = new Map<
    string,
    {
      roomId: string;
      pluginId: string;
      viewer: "owner" | "guest";
      expiresAt: number;
      ancestor?: string;
    }
  >();

  app.get<{ Params: { roomId: string } }>("/api/rooms/:roomId/plugins", async (request, reply) => {
    const viewer = options.authorizeRoom(request, reply, request.params.roomId);
    if (!viewer) return reply;
    return reply
      .header("Cache-Control", "no-store")
      .send({ plugins: forClient(request, registry.enabled(viewer, request.params.roomId)) });
  });

  // iframe 带不了 Authorization 头：先凭登录换一个限时前缀，面板及其相对路径的资源都挂在前缀下
  app.post<{ Params: { roomId: string; id: string; panel: string } }>(
    "/api/rooms/:roomId/plugins/:id/panels/:panel/frame",
    async (request, reply) => {
      const viewer = options.authorizeRoom(request, reply, request.params.roomId);
      if (!viewer) return reply;
      const visible = registry
        .enabled(viewer, request.params.roomId)
        .some((plugin) => plugin.id === request.params.id);
      const entry = visible
        ? registry.panelEntry(request.params.id, request.params.panel)
        : undefined;
      if (!entry) return reply.code(404).send({ code: "PLUGIN_NOT_FOUND" });
      const now = clock();
      for (const [key, frame] of frames) if (frame.expiresAt <= now) frames.delete(key);
      const token = randomBytes(24).toString("base64url");
      const ancestor = options.frameAncestorOf(request.headers.origin);
      frames.set(token, {
        pluginId: request.params.id,
        roomId: request.params.roomId,
        viewer,
        expiresAt: now + FRAME_TTL_MS,
        ...(ancestor ? { ancestor } : {}),
      });
      return reply
        .header("Cache-Control", "no-store")
        .send({ url: `/api/plugin-frames/${token}/${entry}` });
    },
  );

  app.get<{ Params: { token: string; "*": string } }>(
    "/api/plugin-frames/:token/*",
    async (request, reply) => {
      const frame = frames.get(request.params.token);
      const notFound = () =>
        reply
          .code(404)
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Content-Security-Policy", "default-src 'none'; sandbox")
          .send("not found");
      if (!frame || frame.expiresAt <= clock()) return notFound();
      // 撤销批准、访客失去可见性后，已发出的前缀也取不到文件
      if (
        !registry.enabled(frame.viewer, frame.roomId).some((plugin) => plugin.id === frame.pluginId)
      )
        return notFound();
      const asset = registry.asset(frame.pluginId, request.params["*"]);
      if (!asset) return notFound();
      return (
        reply
          .header("Content-Type", asset.type)
          .header("X-Content-Type-Options", "nosniff")
          .header("Cache-Control", "no-store")
          .header("Referrer-Policy", "no-referrer")
          // 面板是不透明源，它加载自己的脚本、样式也算跨源；same-origin 会把它们全拦掉。
          // 能不能取由一次性前缀把关，不靠这个头
          .header("Cross-Origin-Resource-Policy", "cross-origin")
          .header("Content-Security-Policy", pluginFrameCsp(frame.ancestor))
          .send(createReadStream(asset.file))
      );
    },
  );
}

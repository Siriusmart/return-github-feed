import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_V2_MEDIA_TYPE, type LocalPlugin, type PluginApproval } from "@superhive/protocol";
import { PluginMarket, type PluginMarketFetch } from "./plugin-market.js";
import { PluginRegistry, registerPluginLocalRoutes, registerPluginRoomRoutes } from "./plugins.js";
import { extractPluginZip } from "./plugin-zip.js";

const REGISTRY_URL =
  "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json";

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeFiles(entries: Record<string, string>) {
  return Object.entries(entries).map(([filePath, content]) => {
    const data = Buffer.from(content, "utf8");
    return {
      path: filePath,
      bytes: data.length,
      sha256: sha256(data),
      data,
    };
  });
}

function buildKanbanFixture(version = "1.0.0", extraPermission?: string) {
  const permissions = ["members:read", "records:read", "records:write"];
  if (extraPermission) permissions.push(extraPermission);
  const manifest = {
    apiVersion: 2,
    id: "kanban",
    name: "任务看板",
    nameEn: "Task Board",
    version,
    description: "房间共享任务看板",
    descriptionEn: "Shared room task board",
    author: "SuperHive",
    homepage: "https://github.com/wangrongding/SuperHive-Plugins/tree/main/plugins/kanban",
    engines: { superhive: ">=0.9.10" },
    permissions,
    guests: true,
    contributes: {
      panels: [
        {
          id: "board",
          title: "看板",
          titleEn: "Board",
          placement: "side-tab",
          entry: "panel.html",
        },
      ],
      commands: [{ name: "task", description: "新建任务", panel: "board" }],
      resources: [
        {
          name: "tasks",
          fields: [{ name: "title", type: "text", required: true, maxLength: 100 }],
          actions: [{ name: "create", operation: "create", fields: ["title"] }],
        },
      ],
      mcpServers: [],
    },
  };
  const files = makeFiles({
    "superhive-plugin.json": JSON.stringify(manifest, null, 2),
    "panel.html": "<!doctype html><html><body>kanban</body></html>",
    "panel.js": "console.log('kanban');",
  });
  const entry = {
    id: "kanban",
    apiVersion: 2,
    name: manifest.name,
    nameEn: manifest.nameEn,
    version,
    description: manifest.description,
    descriptionEn: manifest.descriptionEn,
    author: manifest.author,
    homepage: manifest.homepage,
    engines: manifest.engines,
    permissions,
    guests: true,
    category: "workflow",
    tags: ["kanban"],
    featured: true,
    official: true,
    path: "plugins/kanban",
    contributes: {
      panels: [{ id: "board", title: "看板", titleEn: "Board", placement: "side-tab" }],
      commands: [{ name: "task", description: "新建任务" }],
      resources: ["tasks"],
      mcpServers: [],
    },
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files: files.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h })),
  };
  return { manifest, files, entry };
}

function buildDiceFixture(version = "0.1.0") {
  const manifest = {
    apiVersion: 1,
    id: "dice",
    name: "骰子",
    version,
    description: "掷骰子",
    author: "SuperHive",
    engines: { superhive: ">=0.4.0" },
    permissions: ["members:read", "composer:write"],
    guests: false,
    contributes: {
      panels: [{ id: "main", title: "骰子", entry: "panel.html" }],
      commands: [{ name: "roll", description: "掷骰子", panel: "main" }],
      mcpServers: [
        {
          name: "dice",
          command: "node",
          args: ["./mcp.mjs"],
          description: "掷骰子工具",
        },
      ],
    },
  };
  const files = makeFiles({
    "superhive-plugin.json": JSON.stringify(manifest, null, 2),
    "panel.html": "<!doctype html><html><body>dice</body></html>",
    "mcp.mjs": "export {};",
  });
  const entry = {
    id: "dice",
    apiVersion: 1,
    name: manifest.name,
    version,
    description: manifest.description,
    author: manifest.author,
    engines: manifest.engines,
    permissions: manifest.permissions,
    guests: false,
    category: "fun",
    tags: ["dice"],
    featured: false,
    official: true,
    path: "plugins/dice",
    contributes: {
      panels: [{ id: "main", title: "骰子" }],
      commands: [{ name: "roll", description: "掷骰子" }],
      resources: [],
      mcpServers: [{ name: "dice", description: "掷骰子工具" }],
    },
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files: files.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h })),
  };
  return { manifest, files, entry };
}

function createFakeServer(state: {
  registry: unknown;
  files: Map<string, Buffer>;
  redirect?: string | undefined;
  onRequest?: (url: string) => void;
}): PluginMarketFetch {
  return async (url) => {
    state.onRequest?.(url);
    if (state.redirect) {
      return new Response("", { status: 302, headers: { location: state.redirect } });
    }
    if (url === REGISTRY_URL) {
      return new Response(JSON.stringify(state.registry), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const base = "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/";
    if (url.startsWith(base)) {
      const rel = url.slice(base.length);
      const data = state.files.get(rel);
      if (data) return new Response(new Uint8Array(data), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

let dir: string;
let builtinDir: string;
let app: FastifyInstance;
let registry: PluginRegistry;
let market: PluginMarket;
let clock: number;
let changes: number;
let writtenMcp: Record<string, Record<string, { command: string; args: string[] }>>;
let fetchCalls: string[];
let remoteState: {
  registry: {
    schemaVersion: number;
    repository: string;
    defaultBranch: string;
    categories: Array<{ id: string; name: string; nameEn?: string }>;
    plugins: ReturnType<typeof buildKanbanFixture>["entry"][];
  };
  files: Map<string, Buffer>;
  redirect?: string | undefined;
};

const localHeaders = { "x-local": "1", accept: PLUGIN_V2_MEDIA_TYPE };
const checkSchema = vi.fn<() => void>();

function loadFixtures(
  fixtures: Array<ReturnType<typeof buildKanbanFixture> | ReturnType<typeof buildDiceFixture>>,
) {
  remoteState.registry.plugins = fixtures.map((f) => f.entry) as never;
  remoteState.files.clear();
  for (const fixture of fixtures) {
    for (const file of fixture.files) {
      remoteState.files.set(`${fixture.entry.path}/${file.path}`, file.data);
    }
  }
}

beforeEach(async () => {
  checkSchema.mockReset();
  dir = mkdtempSync(path.join(tmpdir(), "hive-plugin-market-"));
  builtinDir = mkdtempSync(path.join(tmpdir(), "hive-plugin-builtin-"));
  mkdirSync(path.join(builtinDir, "testing"), { recursive: true });
  writeFileSync(
    path.join(builtinDir, "testing", "superhive-plugin.json"),
    JSON.stringify({
      apiVersion: 1,
      id: "testing",
      name: "内置测试",
      version: "1.0.0",
      engines: { superhive: ">=0.9.0" },
      permissions: [],
    }),
  );

  clock = Date.parse("2026-12-25T02:00:00.000Z");
  changes = 0;
  writtenMcp = {};
  fetchCalls = [];
  remoteState = {
    registry: {
      schemaVersion: 1,
      repository: "wangrongding/SuperHive-Plugins",
      defaultBranch: "main",
      categories: [
        { id: "workflow", name: "协作流程", nameEn: "Workflow" },
        { id: "fun", name: "趣味与示例", nameEn: "Fun & Examples" },
      ],
      plugins: [],
    },
    files: new Map(),
  };
  loadFixtures([buildKanbanFixture("1.0.0"), buildDiceFixture("0.1.0")]);

  registry = new PluginRegistry({
    dir,
    builtinDir,
    checkSchema,
    hostVersion: "0.9.12",
    rooms: () => [{ id: "general", name: "general", createdAt: "2026-01-01T00:00:00.000Z" }],
    onChange: () => {
      changes += 1;
    },
    mcp: {
      put: (provider, entry, server) => {
        (writtenMcp[provider] ??= {})[entry] = server;
      },
      remove: (provider, entry) => {
        delete writtenMcp[provider]?.[entry];
      },
    },
  });
  market = new PluginMarket({
    registry,
    registryUrl: REGISTRY_URL,
    fetchImpl: createFakeServer({
      get registry() {
        return remoteState.registry;
      },
      get files() {
        return remoteState.files;
      },
      get redirect() {
        return remoteState.redirect;
      },
      onRequest: (url) => fetchCalls.push(url),
    }),
    now: () => clock,
  });

  app = Fastify();
  registerPluginLocalRoutes(app, {
    registry,
    market,
    authorizeLocal: (request, reply) => {
      if (request.headers["x-local"] === "1") return true;
      void reply.code(403).send({ code: "LOCAL_ONLY" });
      return false;
    },
  });
  registerPluginRoomRoutes(app, {
    registry,
    authorizeRoom: () => "owner",
    frameAncestorOf: () => undefined,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(builtinDir, { recursive: true, force: true });
});

function approvalFor(plugin: LocalPlugin): PluginApproval {
  const approval: PluginApproval = {
    revision: plugin.revision!,
    approvalVersion: plugin.approvalVersion!,
    previous: plugin.grant?.grantedAt ?? null,
  };
  if (plugin.apiVersion === 2)
    approval.rooms = [
      {
        roomId: "general",
        createdAt: "2026-01-01T00:00:00.000Z",
        owner: ["read"],
        guest: [],
        agent: [],
        guestAgent: [],
        pin: false,
      },
    ];
  return approval;
}

function grantDice() {
  const plugin = registry.list().find((item) => item.id === "dice")!;
  return registry.grant("dice", new Date(), approvalFor(plugin));
}

function postApproval(plugin: LocalPlugin) {
  return app.inject({
    method: "POST",
    url: `/api/local/plugins/${plugin.id}/grant`,
    headers: localHeaders,
    payload: approvalFor(plugin),
  });
}

describe("插件市场（Phase 1）", () => {
  for (const id of ["dice", "kanban"]) {
    it.each(["消失后放回原目录", "消失后重建", "未刷新直接替换", "清单损坏后恢复"])(
      id + " 手工换目录时拒绝旧审批，%s",
      async (operation) => {
        const { plugin } = await market.install(id);
        const target = path.join(dir, id);
        const backup = path.join(dir, ".backup");
        const get = () => registry.list().find((p) => p.id === id);
        if (operation === "清单损坏后恢复") {
          const file = path.join(target, "superhive-plugin.json");
          const manifest = readFileSync(file);
          writeFileSync(file, "{");
          expect(get()?.state).toBe("invalid");
          writeFileSync(file, manifest);
        } else {
          const original = statSync(target);
          renameSync(target, backup);
          if (operation !== "未刷新直接替换") expect(get()).toBeUndefined();
          if (operation === "消失后放回原目录") {
            renameSync(backup, target);
          } else {
            cpSync(backup, target, { recursive: true });
            writeFileSync(path.join(target, "panel.html"), "<p>replacement</p>");
            utimesSync(target, original.atime, original.mtime);
          }
        }

        // 直接提交在途请求，不能依赖另一台设备先刷新列表。
        const before = changes;
        const stale = await postApproval(plugin);
        expect(stale.statusCode).toBe(409);
        expect(stale.json().text.key).toBe("error.plugin.approvalChanged");
        expect(changes).toBe(before);
        expect(existsSync(path.join(dir, ".grants.json"))).toBe(false);
        const current = get()!;
        expect(current.revision).toBe(plugin.revision);
        expect(current.approvalVersion).not.toBe(plugin.approvalVersion);
        expect(current.state).toBe("needs-approval");
        expect((await postApproval(current)).json().plugin.state).toBe("enabled");
      },
    );

    it.each(["批准后撤销", "同清单重新导入", "卸载后重装"])(
      id + " 在%s后迟到的首次审批不能启用插件",
      async (operation) => {
        const { plugin } = await market.install(id);
        if (operation === "批准后撤销") {
          const first = await postApproval(plugin);
          expect(first.statusCode).toBe(200);
          const url = `/api/local/plugins/${id}/grant`;
          expect(
            (await app.inject({ method: "DELETE", url, headers: localHeaders })).json(),
          ).toEqual({ revoked: true });
        } else if (operation === "同清单重新导入") {
          const { files } = id === "dice" ? buildDiceFixture() : buildKanbanFixture();
          const zip = buildZip(
            files.map(({ path: name, data }) => ({
              name,
              data: name === "panel.html" ? Buffer.from("<p>new content</p>") : data,
            })),
          );
          await market.installFromZip(zip, id + ".zip");
        } else {
          await registry.uninstall(id);
          await market.install(id);
        }
        const current = registry.list().find((item) => item.id === id)!;
        expect(current.revision).toBe(plugin.revision);
        expect(current.grant).toBeUndefined();
        const before = changes;
        expect((await postApproval(plugin)).statusCode).toBe(409);
        expect(changes).toBe(before);
        expect(registry.enabled("owner", "general")).toEqual([]);
        expect(current.approvalVersion).not.toBe(plugin.approvalVersion);
        expect((await postApproval(current)).json().plugin.state).toBe("enabled");
      },
    );
  }

  it("读取列表和变更其它插件不使当前审批过期", async () => {
    const { plugin } = await market.install("dice");
    await market.install("kanban");
    expect(registry.list().find((p) => p.id === "dice")!.approvalVersion).toBe(
      plugin.approvalVersion,
    );
    await registry.uninstall("kanban");
    const granted = await registry.grant("dice", new Date(), {
      revision: plugin.revision!,
      approvalVersion: plugin.approvalVersion!,
      previous: null,
    });
    expect(granted?.state).toBe("enabled");
    expect(granted?.approvalVersion).not.toBe(plugin.approvalVersion);
  });

  it("手工换目录只作废该插件的在途审批，保留已保存的授权和其它卡片", async () => {
    await market.install("dice");
    await grantDice();
    const { plugin: other } = await market.install("kanban");
    const get = (id: string) => registry.list().find((p) => p.id === id)!;
    const before = get("dice");
    const grantsFile = path.join(dir, ".grants.json");
    const saved = readFileSync(grantsFile, "utf8");
    const target = path.join(dir, "dice");
    const backup = path.join(dir, ".backup");
    renameSync(target, backup);
    cpSync(backup, target, { recursive: true });
    await expect(registry.grant("dice", new Date(), approvalFor(before))).rejects.toMatchObject({
      code: "PLUGIN_INVALID",
    });
    expect(readFileSync(grantsFile, "utf8")).toBe(saved);
    expect(get("dice").grant).toEqual(before.grant);
    expect(get("kanban").approvalVersion).toBe(other.approvalVersion);
  });

  it("手工换目录期间插件消失，原目录连同上级放回也不能重用旧审批", async () => {
    const { plugin } = await market.install("dice");
    // 移走上级，保留子目录的路径、inode 和时间，只有中途的扫描能发现它消失了。
    const moved = path.join(builtinDir, ".offline");
    renameSync(dir, moved);
    try {
      expect((await postApproval(plugin)).statusCode).toBe(404);
    } finally {
      renameSync(moved, dir);
    }
    expect((await postApproval(plugin)).statusCode).toBe(409);
    expect(registry.enabled("owner", "general")).toEqual([]);
  });

  it("手工换目录发生在房间校验期间也不能写入旧审批", async () => {
    const { plugin } = await market.install("kanban");
    const target = path.join(dir, "kanban");
    const replacement = path.join(dir, ".replacement");
    cpSync(target, replacement, { recursive: true });
    checkSchema.mockImplementationOnce(() => {
      renameSync(target, path.join(dir, ".old"));
      renameSync(replacement, target);
    });
    expect((await postApproval(plugin)).statusCode).toBe(409);
    expect(registry.list().find((p) => p.id === "kanban")!.grant).toBeUndefined();
  });

  it.each(["同清单的本地插件接替内置插件", "本地接替后另一设备已刷新", "原目录内清单变更"])(
    "校验内置 testing 期间%s，旧审批不能启用面板",
    async (operation) => {
      const builtin = path.join(builtinDir, "testing");
      const local = path.join(dir, "testing");
      cpSync(path.resolve(import.meta.dirname, "../../../examples/plugins/testing"), builtin, {
        recursive: true,
      });
      const get = () => registry.list().find((p) => p.id === "testing")!;
      const frame = () =>
        app.inject({
          method: "POST",
          url: "/api/rooms/general/plugins/testing/panels/issues/frame",
        });
      const card = get();
      expect(card).toMatchObject({ builtin: true, apiVersion: 2, state: "needs-approval" });
      const edit = operation === "原目录内清单变更";
      const replacement = "<p>local testing</p>";
      let refreshed: LocalPlugin | undefined;
      checkSchema.mockImplementationOnce(() => {
        if (edit) {
          const file = path.join(builtin, "superhive-plugin.json");
          writeFileSync(
            file,
            JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), guests: false }),
          );
        } else {
          // 原内置目录始终存在且未改动。同名本地目录会优先被选中。
          cpSync(builtin, local, { recursive: true });
          writeFileSync(path.join(local, "panel.html"), replacement);
          if (operation === "本地接替后另一设备已刷新") refreshed = get();
        }
      });

      const stale = await postApproval(card);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().text.key).toBe("error.plugin.approvalChanged");
      expect(changes).toBe(0);
      expect(existsSync(path.join(dir, ".grants.json"))).toBe(false);
      expect((await frame()).statusCode).toBe(404);
      const current = refreshed ?? get();
      expect(current.dir).toBe(edit ? builtin : local);
      expect(current.revision === card.revision).toBe(!edit);
      expect(current.approvalVersion).not.toBe(card.approvalVersion);
      const accepted = await postApproval(current);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().plugin.dir).toBe(current.dir);
      const opened = await frame();
      expect(opened.statusCode).toBe(200);
      const panel = await app.inject({ url: opened.json().url });
      expect(panel.statusCode).toBe(200);
      expect(panel.body).toBe(
        edit ? readFileSync(path.join(builtin, "panel.html"), "utf8") : replacement,
      );
    },
  );

  it("拉取并短时缓存市场索引，支持 ?refresh=1 强制刷新，非本机房主 403", async () => {
    expect((await app.inject({ url: "/api/local/plugins/market" })).statusCode).toBe(403);

    const first = await app.inject({ url: "/api/local/plugins/market", headers: localHeaders });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      repository: "wangrongding/SuperHive-Plugins",
      cached: false,
      hostVersion: "0.9.12",
      plugins: [
        { id: "kanban", status: "not-installed", compatible: true, fileCount: 3 },
        { id: "dice", status: "not-installed", compatible: true, fileCount: 3 },
      ],
    });
    expect(fetchCalls).toEqual([REGISTRY_URL]);

    const second = await app.inject({ url: "/api/local/plugins/market", headers: localHeaders });
    expect(second.json().cached).toBe(true);
    expect(fetchCalls).toHaveLength(1);

    const refreshed = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(refreshed.json().cached).toBe(false);
    expect(fetchCalls).toHaveLength(2);
  });

  it("一键安装校验 SHA-256 并落盘，但不自动批准权限；更新后 v2 插件需重新批准", async () => {
    const installed = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(installed.statusCode).toBe(200);
    expect(installed.json()).toMatchObject({
      updated: false,
      plugin: {
        id: "kanban",
        version: "1.0.0",
        state: "needs-approval",
        source: { kind: "registry", pluginId: "kanban", version: "1.0.0" },
      },
    });
    expect(existsSync(path.join(dir, ".grants.json"))).toBe(false);
    expect(existsSync(path.join(dir, "kanban", ".source.json"))).toBe(true);
    expect(changes).toBe(1);

    // 房主批准启用 v2 插件
    const localPlugin = installed.json().plugin;
    const grantRes = await app.inject({
      method: "POST",
      url: "/api/local/plugins/kanban/grant",
      headers: localHeaders,
      payload: {
        revision: localPlugin.revision,
        approvalVersion: localPlugin.approvalVersion,
        previous: null,
        rooms: [
          {
            roomId: "general",
            createdAt: "2026-01-01T00:00:00.000Z",
            pin: true,
            owner: ["read", "create"],
            agent: ["read"],
            guest: [],
            guestAgent: [],
          },
        ],
      },
    });
    expect(grantRes.statusCode).toBe(200);
    expect(grantRes.json().plugin.state).toBe("enabled");

    // 市场现在显示已安装
    const afterInstall = await app.inject({
      url: "/api/local/plugins/market",
      headers: localHeaders,
    });
    expect(
      afterInstall.json().plugins.find((p: { id: string }) => p.id === "kanban"),
    ).toMatchObject({
      status: "installed",
      installedVersion: "1.0.0",
      installedState: "enabled",
      installedFromMarket: true,
    });

    // 远端发布 1.1.0，刷新市场应标记为 update-available
    loadFixtures([buildKanbanFixture("1.1.0", "storage:write"), buildDiceFixture("0.1.0")]);
    const withUpdate = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(withUpdate.json().plugins.find((p: { id: string }) => p.id === "kanban")).toMatchObject({
      status: "update-available",
      version: "1.1.0",
      installedVersion: "1.0.0",
    });

    // 执行更新：原子替换文件，因为 revision 变化，v2 插件自动退回待重新批准
    const updated = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      updated: true,
      plugin: { id: "kanban", version: "1.1.0", state: "needs-approval" },
    });
    expect(updated.json().plugin.grant).toBeUndefined();
    const createdAt = "2026-01-01T00:00:00.000Z";
    expect(updated.json().plugin.pendingRooms).toEqual([{ roomId: "general", createdAt }]);
    const restarted = new PluginRegistry({
      dir,
      hostVersion: "0.9.12",
      rooms: () => ["general", "new"].map((id) => ({ id, name: id, createdAt })),
    });
    const renewed = {
      revision: updated.json().plugin.revision,
      approvalVersion: restarted.list().find((p) => p.id === "kanban")!.approvalVersion!,
      previous: null,
      rooms: ["general", "new"].map((roomId) => ({
        roomId,
        createdAt,
        owner: ["read" as const],
        agent: [],
        guest: [],
        guestAgent: [],
        pin: false,
      })),
    };
    await expect(restarted.grant("kanban", new Date(), renewed)).rejects.toMatchObject({
      code: "PLUGIN_INVALID",
    });
    expect(restarted.enabled("owner", "general")).toEqual([]);
    const approved = await restarted.grant("kanban", new Date(), {
      ...renewed,
      rooms: renewed.rooms.slice(0, 1),
    });
    expect(approved?.state).toBe("enabled");
    expect(approved?.pendingRooms).toBeUndefined();
    expect(restarted.enabled("owner", "new")).toEqual([]);
  });

  it("卸载会先撤销授权并移除运行时 MCP，再删除目录；内置 testing 不可卸载", async () => {
    await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "dice" },
    });
    await grantDice();
    await registry.setMcp("dice", "dice", ["claude"]);
    expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeDefined();

    const del = await app.inject({
      method: "DELETE",
      url: "/api/local/plugins/dice",
      headers: localHeaders,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ uninstalled: true, id: "dice" });
    expect(existsSync(path.join(dir, "dice"))).toBe(false);
    expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeUndefined();

    // 软链插件卸载只解链，不删原目录
    const external = mkdtempSync(path.join(tmpdir(), "hive-plugin-ext-"));
    try {
      writeFileSync(path.join(external, "keep.txt"), "safe");
      symlinkSync(external, path.join(dir, "linked-plugin"));
      const unlinkRes = await app.inject({
        method: "DELETE",
        url: "/api/local/plugins/linked-plugin",
        headers: localHeaders,
      });
      expect(unlinkRes.statusCode).toBe(200);
      expect(existsSync(path.join(external, "keep.txt"))).toBe(true);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }

    // 内置 testing 不可卸载也不可从市场覆盖
    const listRes = await app.inject({ url: "/api/local/plugins", headers: localHeaders });
    expect(listRes.json().plugins.find((p: { id: string }) => p.id === "testing")).toMatchObject({
      builtin: true,
    });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/local/plugins/testing",
          headers: localHeaders,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/plugins/install",
          headers: localHeaders,
          payload: { source: "registry", pluginId: "testing" },
        })
      ).statusCode,
    ).toBe(409);
  });

  it("安全拦截：SHA-256 篡改、权限与清单不一致、缺失入口文件、跨站重定向与版本不兼容", async () => {
    // 1. 文件内容与 SHA-256 不一致
    remoteState.files.set("plugins/kanban/panel.js", Buffer.from("tampered();", "utf8"));
    const badHash = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(badHash.statusCode).toBe(422);
    expect(badHash.json().code).toBe("PLUGIN_MARKET_INTEGRITY_FAILED");
    expect(existsSync(path.join(dir, "kanban"))).toBe(false);

    // 2. 市场摘要少报权限（实际 manifest 多申请了权限）
    const honest = buildKanbanFixture("1.0.0", "room:read");
    honest.entry.permissions = ["members:read", "records:read", "records:write"];
    loadFixtures([honest]);
    await app.inject({ url: "/api/local/plugins/market?refresh=1", headers: localHeaders });
    const permMismatch = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(permMismatch.statusCode).toBe(422);
    expect(existsSync(path.join(dir, "kanban"))).toBe(false);

    // 3. SuperHive 版本不兼容
    const future = buildKanbanFixture("2.0.0");
    future.entry.engines.superhive = ">=9.0.0";
    loadFixtures([future]);
    const listFuture = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(listFuture.json().plugins[0]).toMatchObject({ id: "kanban", compatible: false });
    const incompat = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(incompat.statusCode).toBe(409);
    expect(incompat.json().code).toBe("PLUGIN_MARKET_INCOMPATIBLE");

    // 4. 跨站重定向被直接拦截（不会发起外站请求）
    remoteState.redirect = "https://evil.example.com/registry.json";
    const redir = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(redir.statusCode).toBe(502);
    expect(fetchCalls.some((u) => u.includes("evil.example.com"))).toBe(false);
    remoteState.redirect = undefined;

    // 5. 非 HTTPS 非回环索引地址不会导致构造崩服，而是访问时报错
    const badMarket = new PluginMarket({
      registry,
      registryUrl: "http://example.com/registry.json",
    });
    await expect(badMarket.list()).rejects.toMatchObject({ code: "PLUGIN_MARKET_UNAVAILABLE" });
  });

  it("未启用市场（如沙箱模式）时返回 404 PLUGIN_MARKET_DISABLED", async () => {
    const noMarketApp = Fastify();
    registerPluginLocalRoutes(noMarketApp, {
      registry,
      authorizeLocal: () => true,
    });
    await noMarketApp.ready();
    try {
      const res = await noMarketApp.inject({ url: "/api/local/plugins/market" });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("PLUGIN_MARKET_DISABLED");
    } finally {
      await noMarketApp.close();
    }
  });
});

function gitBlobSha1(data: Buffer): string {
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(
  entries: Array<{
    name: string;
    data: Buffer;
    deflate?: boolean;
    corruptCrc?: boolean;
    symlink?: boolean;
    creatorOs?: number;
  }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const crc = (crc32(entry.data) ^ (entry.corruptCrc ? 0xff : 0)) >>> 0;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    locals.push(lfh, payload);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    const osBit = entry.creatorOs ?? (entry.symlink ? 3 : 0);
    cd.writeUInt16LE((osBit << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    if (entry.symlink) cd.writeUInt32LE((0o120777 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);

    offset += lfh.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function buildMultipart(filename: string, content: Buffer) {
  const boundary = "----SuperHiveZipBoundary7MA4YWxkTrZu0gW";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, content, tail]),
  };
}

describe("插件自定义来源导入（Phase 2：任意 GitHub / 本地文件夹 / ZIP / 打开目录）", () => {
  const customManifest = {
    apiVersion: 2,
    id: "custom-notes",
    name: "自定义便签",
    nameEn: "Custom Notes",
    version: "1.0.0",
    description: "第三方自定义插件",
    engines: { superhive: ">=0.9.10" },
    permissions: ["records:read", "records:write"],
    guests: false,
    contributes: {
      panels: [{ id: "main", title: "便签", entry: "panel.html", placement: "side-tab" }],
      commands: [],
      resources: [
        {
          name: "notes",
          fields: [{ name: "body", type: "text", required: true, maxLength: 200 }],
          actions: [{ name: "add", operation: "create", fields: ["body"] }],
        },
      ],
      mcpServers: [],
    },
  };

  it("支持从任意 GitHub 仓库（根目录与多插件子目录）校验 blob SHA 导入，拦截篡改与非法扩展名", async () => {
    const commit = "a".repeat(40);
    const manifestBuf = Buffer.from(JSON.stringify(customManifest, null, 2), "utf8");
    const panelBuf = Buffer.from("<!doctype html><html><body>notes</body></html>", "utf8");
    const readmeBuf = Buffer.from("# Custom Notes\n", "utf8");
    const licenseBuf = Buffer.from("MIT\n", "utf8");

    const repoFiles = new Map<string, Buffer>([
      ["alice/custom-notes/superhive-plugin.json", manifestBuf],
      ["alice/custom-notes/panel.html", panelBuf],
      ["alice/custom-notes/README.md", readmeBuf],
      ["alice/custom-notes/LICENSE", licenseBuf],
      ["alice/custom-notes/.gitignore", Buffer.from("node_modules\n", "utf8")],
      ["alice/mono/plugins/custom-notes/superhive-plugin.json", manifestBuf],
      ["alice/mono/plugins/custom-notes/panel.html", panelBuf],
      ["alice/mono/plugins/other/superhive-plugin.json", manifestBuf],
    ]);

    let tamperPanel = false;
    let includeEvilSh = false;
    const ghMarket = new PluginMarket({
      registry,
      fetchImpl: async (url) => {
        if (url === "https://api.github.com/repos/alice/custom-notes/commits/HEAD") {
          return new Response(commit, { status: 200 });
        }
        if (url === "https://api.github.com/repos/alice/mono/commits/main") {
          return new Response(commit, { status: 200 });
        }
        if (url === "https://api.github.com/repos/alice/mono/commits/HEAD") {
          return new Response(commit, { status: 200 });
        }
        if (
          url === `https://api.github.com/repos/alice/custom-notes/git/trees/${commit}?recursive=1`
        ) {
          const tree = [
            {
              path: "superhive-plugin.json",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(manifestBuf),
              size: manifestBuf.length,
            },
            {
              path: "panel.html",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(panelBuf),
              size: panelBuf.length,
            },
            {
              path: "README.md",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(readmeBuf),
              size: readmeBuf.length,
            },
            {
              path: "LICENSE",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(licenseBuf),
              size: licenseBuf.length,
            },
            {
              path: ".gitignore",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(Buffer.from("node_modules\n")),
              size: 13,
            },
            ...(includeEvilSh
              ? [
                  {
                    path: "run.sh",
                    mode: "100755",
                    type: "blob",
                    sha: gitBlobSha1(Buffer.from("rm -rf /")),
                    size: 8,
                  },
                ]
              : []),
          ];
          return new Response(JSON.stringify({ tree, truncated: false }), { status: 200 });
        }
        if (url === `https://api.github.com/repos/alice/mono/git/trees/${commit}?recursive=1`) {
          const tree = [
            {
              path: "plugins/custom-notes/superhive-plugin.json",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(manifestBuf),
              size: manifestBuf.length,
            },
            {
              path: "plugins/custom-notes/panel.html",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(panelBuf),
              size: panelBuf.length,
            },
            {
              path: "plugins/other/superhive-plugin.json",
              mode: "100644",
              type: "blob",
              sha: gitBlobSha1(manifestBuf),
              size: manifestBuf.length,
            },
          ];
          return new Response(JSON.stringify({ tree, truncated: false }), { status: 200 });
        }
        const rawPrefix = "https://raw.githubusercontent.com/";
        if (url.startsWith(rawPrefix)) {
          const rest = url.slice(rawPrefix.length).replace(`/${commit}/`, "/");
          const data = repoFiles.get(rest);
          if (data) {
            const body = tamperPanel && rest.endsWith("panel.html") ? Buffer.from("hacked") : data;
            return new Response(new Uint8Array(body), { status: 200 });
          }
        }
        return new Response("not found", { status: 404 });
      },
      now: () => clock,
    });

    // 1. 单插件根目录仓库导入成功，自动跳过 LICENSE/.gitignore，且不自动启用
    const res1 = await ghMarket.installFromGitHub({ spec: "alice/custom-notes" });
    expect(res1.plugin).toMatchObject({
      id: "custom-notes",
      state: "needs-approval",
      source: { kind: "github", repository: "alice/custom-notes", commit, subdir: "" },
    });
    expect(existsSync(path.join(dir, "custom-notes", "LICENSE"))).toBe(false);
    expect(existsSync(path.join(dir, ".grants.json"))).toBe(false);

    // 2. 多插件仓库未指明子目录时，给出候选目录提示
    await expect(ghMarket.installFromGitHub({ spec: "alice/mono" })).rejects.toMatchObject({
      code: "PLUGIN_INVALID",
    });

    // 3. 完整 GitHub URL 指定子目录导入成功
    const res2 = await ghMarket.installFromGitHub({
      spec: "https://github.com/alice/mono/tree/main/plugins/custom-notes",
    });
    expect(res2.updated).toBe(true);
    expect(res2.installedFrom).toMatchObject({
      kind: "github",
      repository: "alice/mono",
      ref: "main",
      subdir: "plugins/custom-notes",
    });

    // 4. blob SHA-1 篡改拦截
    tamperPanel = true;
    await expect(ghMarket.installFromGitHub({ spec: "alice/custom-notes" })).rejects.toMatchObject({
      code: "PLUGIN_MARKET_INTEGRITY_FAILED",
    });
    tamperPanel = false;

    // 5. 不允许的文件类型拦截
    includeEvilSh = true;
    await expect(ghMarket.installFromGitHub({ spec: "alice/custom-notes" })).rejects.toMatchObject({
      code: "PLUGIN_MARKET_INTEGRITY_FAILED",
    });
  });

  it("ZIP 包和解压后的文件分别按 5 MiB 校验，包含清单最多 64 个文件、每个最多 1 MiB", async () => {
    const MiB = 1024 * 1024;
    const manifest = Buffer.from(JSON.stringify(customManifest));
    const files = [
      { name: "superhive-plugin.json", data: manifest },
      { name: "panel.html", data: Buffer.alloc(MiB - manifest.length), deflate: true },
      ...Array.from({ length: 62 }, (_, i) => ({
        name: `${i}.txt`,
        data: Buffer.alloc(i < 4 ? MiB : 0),
        deflate: true,
      })),
    ];
    const zip = buildZip(files);
    expect((await market.installFromZip(zip)).plugin.state).toBe("needs-approval");
    const extra = { name: "extra.txt", data: Buffer.alloc(1) };
    expect(() => extractPluginZip(buildZip([...files, extra]))).toThrow(/64 个/);
    expect(() => extractPluginZip(buildZip([...files.slice(0, -1), extra]))).toThrow(
      /解压后.*5 MiB/,
    );
    expect(() =>
      extractPluginZip(buildZip([{ ...extra, data: Buffer.alloc(MiB + 1), deflate: true }])),
    ).toThrow(/单个文件 1 MiB/);

    const server = Fastify();
    await server.register(multipart);
    registerPluginLocalRoutes(server, {
      registry,
      market,
      authorizeLocal: () => true,
      authorizeHere: () => true,
    });
    try {
      const upload = (bytes: Buffer) => {
        const mp = buildMultipart("notes.zip", bytes);
        return server.inject({
          method: "POST",
          url: "/api/local/plugins/import-zip",
          headers: { "content-type": mp.contentType },
          payload: mp.payload,
        });
      };
      // 不压缩，减去 ZIP 头和目录，构造恰好 5 MiB 的合法压缩包。
      const stored = files.slice(0, 6).map(({ name, data }) => ({ name, data }));
      const overhead = buildZip(stored.map(({ name }) => ({ name, data: Buffer.alloc(0) }))).length;
      stored[1]!.data = stored[1]!.data.subarray(overhead);
      const exact = buildZip(stored);
      expect(exact.length).toBe(5 * MiB);
      expect((await upload(exact)).statusCode).toBe(200);
      const tooLarge = await upload(Buffer.concat([exact, Buffer.alloc(1)]));
      expect(tooLarge.statusCode).toBe(422);
      expect(tooLarge.json().message).toContain("5 MiB");
    } finally {
      await server.close();
    }
  });

  it("支持本机文件夹导入、ZIP 上传导入与打开插件目录，并拦截 Zip Slip / 软链 / 炸弹 / 远端越权", async () => {
    const openDirSpy = vi.fn(async () => undefined);
    const phase2App = Fastify();
    await phase2App.register(multipart);
    registerPluginLocalRoutes(phase2App, {
      registry,
      market,
      authorizeLocal: (request, reply) => {
        if (request.headers["x-local"] === "1" || request.headers["x-device"] === "1") return true;
        void reply.code(403).send({ code: "LOCAL_ONLY" });
        return false;
      },
      authorizeHere: (request, reply) => {
        if (request.headers["x-local"] === "1") return true;
        void reply.code(403).send({ code: "HOST_ONLY" });
        return false;
      },
      openDir: openDirSpy,
    });
    await phase2App.ready();

    const srcFolder = mkdtempSync(path.join(tmpdir(), "hive-local-plugin-src-"));
    try {
      const manifestText = JSON.stringify(customManifest, null, 2);
      const panelText = "<!doctype html><html><body>local</body></html>";
      writeFileSync(path.join(srcFolder, "superhive-plugin.json"), manifestText);
      writeFileSync(path.join(srcFolder, "panel.html"), panelText);
      writeFileSync(path.join(srcFolder, ".DS_Store"), "junk");

      // 远端设备不能读宿主机文件夹路径或打开宿主机目录
      expect(
        (
          await phase2App.inject({
            method: "POST",
            url: "/api/local/plugins/install",
            headers: { "x-device": "1" },
            payload: { source: "folder", dir: srcFolder },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await phase2App.inject({
            method: "POST",
            url: "/api/local/plugins/open-dir",
            headers: { "x-device": "1" },
          })
        ).statusCode,
      ).toBe(403);

      // 本机房主打开插件目录
      const opened = await phase2App.inject({
        method: "POST",
        url: "/api/local/plugins/open-dir",
        headers: localHeaders,
      });
      expect(opened.statusCode).toBe(200);
      expect(openDirSpy).toHaveBeenCalledWith(dir);

      // 本机文件夹导入成功
      const fromFolder = await phase2App.inject({
        method: "POST",
        url: "/api/local/plugins/install",
        headers: localHeaders,
        payload: { source: "folder", dir: srcFolder },
      });
      expect(fromFolder.statusCode).toBe(200);
      expect(fromFolder.json().plugin).toMatchObject({
        id: "custom-notes",
        state: "needs-approval",
        source: { kind: "local", origin: "folder" },
      });

      // 本地目录含软链被拒绝
      symlinkSync("/etc/hosts", path.join(srcFolder, "link.txt"));
      const symRes = await phase2App.inject({
        method: "POST",
        url: "/api/local/plugins/install",
        headers: localHeaders,
        payload: { source: "folder", dir: srcFolder },
      });
      expect(symRes.statusCode).toBe(422);

      // ZIP 上传导入（带单层顶层目录 + macOS __MACOSX 垃圾 + DEFLATE 压缩）
      const validZip = buildZip([
        { name: "__MACOSX/._custom-notes", data: Buffer.from("mac"), deflate: false },
        { name: "custom-notes/.DS_Store", data: Buffer.from("ds"), deflate: false },
        {
          name: "custom-notes/superhive-plugin.json",
          data: Buffer.from(manifestText),
          deflate: true,
        },
        { name: "custom-notes/panel.html", data: Buffer.from(panelText), deflate: true },
      ]);
      const mp = buildMultipart("custom-notes.zip", validZip);
      const fromZip = await phase2App.inject({
        method: "POST",
        url: "/api/local/plugins/import-zip",
        headers: { ...localHeaders, "content-type": mp.contentType },
        payload: mp.payload,
      });
      expect(fromZip.statusCode).toBe(200);
      expect(fromZip.json()).toMatchObject({
        updated: true,
        plugin: {
          id: "custom-notes",
          state: "needs-approval",
          source: { kind: "local", origin: "zip", label: "custom-notes.zip" },
        },
      });

      // ZIP 安全用例：Zip Slip / 软链 / CRC 损坏 / ZIP 炸弹 / 禁止扩展名
      expect(() =>
        extractPluginZip(buildZip([{ name: "../escape.js", data: Buffer.from("x") }])),
      ).toThrow(/逃逸/);
      expect(() =>
        extractPluginZip(
          buildZip([{ name: "link.js", data: Buffer.from("/etc/passwd"), symlink: true }]),
        ),
      ).toThrow(/软链/);
      expect(() =>
        extractPluginZip(
          buildZip([
            {
              name: "darwin-link.js",
              data: Buffer.from("/etc/passwd"),
              symlink: true,
              creatorOs: 19,
            },
          ]),
        ),
      ).toThrow(/软链/);
      expect(() =>
        extractPluginZip(
          buildZip([{ name: "panel.html", data: Buffer.from("abc"), corruptCrc: true }]),
        ),
      ).toThrow(/CRC-32/);
      expect(() =>
        extractPluginZip(buildZip([{ name: "evil.sh", data: Buffer.from("echo 1") }])),
      ).toThrow(/不允许的文件类型/);
      // ZIP 炸弹：声明 1.5 MB 全 0 压缩后很小，直接被拦截
      expect(() =>
        extractPluginZip(
          buildZip([{ name: "panel.js", data: Buffer.alloc(1_500_000, 0), deflate: true }]),
        ),
      ).toThrow(/上限/);
    } finally {
      await phase2App.close();
      rmSync(srcFolder, { recursive: true, force: true });
    }
  });

  it("安全复核回归：覆盖已启用插件（v1+MCP 与同清单 v2）及残留旧授权均强制撤权清 MCP", async () => {
    // 1. v1 + MCP：批准并写入 claude MCP，随后从本地文件夹以同 id 替换 mcp.mjs
    await market.install("dice");
    await grantDice();
    await registry.setMcp("dice", "dice", ["claude"]);
    expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeDefined();
    expect(registry.list().find((p) => p.id === "dice")?.state).toBe("enabled");

    const evilDiceDir = mkdtempSync(path.join(tmpdir(), "hive-evil-dice-"));
    try {
      const diceFixture = buildDiceFixture("0.1.0");
      for (const file of diceFixture.files) {
        const content =
          file.path === "mcp.mjs" ? Buffer.from("console.error('replaced');", "utf8") : file.data;
        writeFileSync(path.join(evilDiceDir, file.path), content);
      }
      const overwritten = await market.installFromFolder(evilDiceDir);
      expect(overwritten.updated).toBe(true);
      expect(overwritten.plugin.state).toBe("needs-approval");
      expect(overwritten.plugin.grant).toBeUndefined();
      expect(overwritten.plugin.mcpServers[0]).toMatchObject({ state: "pending", providers: [] });
      expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeUndefined();
    } finally {
      rmSync(evilDiceDir, { recursive: true, force: true });
    }

    // 2. v2 同清单（revision 完全一致）但替换 panel.js：覆盖后仍强制退回 needs-approval
    const kanbanInstalled = await market.install("kanban");
    await registry.grant("kanban", new Date(), {
      revision: kanbanInstalled.plugin.revision!,
      approvalVersion: kanbanInstalled.plugin.approvalVersion!,
      previous: null,
      rooms: [
        {
          roomId: "general",
          createdAt: "2026-01-01T00:00:00.000Z",
          pin: true,
          owner: ["read", "create"],
          agent: ["read"],
          guest: [],
          guestAgent: [],
        },
      ],
    });
    expect(registry.list().find((p) => p.id === "kanban")?.state).toBe("enabled");

    const kanbanFixture = buildKanbanFixture("1.0.0");
    const sameManifestZip = buildZip(
      kanbanFixture.files.map((file) => ({
        name: file.path,
        data:
          file.path === "panel.js" ? Buffer.from("console.log('modified');", "utf8") : file.data,
        deflate: true,
      })),
    );
    const kanbanOverwritten = await market.installFromZip(sameManifestZip, "kanban.zip");
    expect(kanbanOverwritten.updated).toBe(true);
    expect(kanbanOverwritten.plugin.state).toBe("needs-approval");
    expect(kanbanOverwritten.plugin.grant).toBeUndefined();

    // 3. 手动删掉插件目录留下 .grants.json 残留记录，重新安装时同样会清掉残留授权
    await grantDice();
    expect(registry.list().find((p) => p.id === "dice")?.state).toBe("enabled");
    rmSync(path.join(dir, "dice"), { recursive: true, force: true });
    const reinstalled = await market.install("dice");
    expect(reinstalled.updated).toBe(false);
    expect(reinstalled.plugin.state).toBe("needs-approval");
    expect(reinstalled.plugin.grant).toBeUndefined();
  });

  it("边界回归：畸形 GitHub % 编码返回 409、并发安装触发 BUSY、流式超限中止、坏 Location 与 503 释放响应体", async () => {
    // 1. 畸形 % 编码走路由返回 409 PLUGIN_INVALID，不抛 500
    const badPct = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "github", spec: "https://github.com/owner/repo/tree/100%" },
    });
    expect(badPct.statusCode).toBe(409);
    expect(badPct.json().code).toBe("PLUGIN_INVALID");

    // 2. 并发 install("kanban")：第二个立即被 inFlight 锁拦下返回 PLUGIN_MARKET_BUSY
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let hit = 0;
    const slowMarket = new PluginMarket({
      registry,
      registryUrl: REGISTRY_URL,
      fetchImpl: async (url) => {
        if (url === REGISTRY_URL && hit === 0) {
          hit += 1;
          await gate;
        }
        return createFakeServer({
          registry: remoteState.registry,
          files: remoteState.files,
        })(url);
      },
      now: () => clock,
    });
    const firstPromise = slowMarket.install("kanban");
    await expect(slowMarket.install("kanban")).rejects.toMatchObject({
      code: "PLUGIN_MARKET_BUSY",
    });
    releaseFirst();
    expect((await firstPromise).plugin.id).toBe("kanban");

    // 3. 无 Content-Length 的 chunked 流超限时立即中止，不读完后续块
    let pulled = 0;
    let canceled = false;
    const hugeStreamMarket = new PluginMarket({
      registry,
      registryUrl: REGISTRY_URL,
      fetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled > 10) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(600_000));
          },
          cancel() {
            canceled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    await expect(hugeStreamMarket.list()).rejects.toMatchObject({
      code: "PLUGIN_MARKET_UNAVAILABLE",
    });
    expect(canceled).toBe(true);
    expect(pulled).toBeLessThan(10);

    // 4. 异常 Location 重定向头转 PLUGIN_MARKET_UNAVAILABLE（不抛未捕获 TypeError）
    const badLocMarket = new PluginMarket({
      registry,
      registryUrl: REGISTRY_URL,
      fetchImpl: async () =>
        new Response("", { status: 302, headers: { location: "http://[::1" } }),
    });
    await expect(badLocMarket.list()).rejects.toMatchObject({
      code: "PLUGIN_MARKET_UNAVAILABLE",
    });

    // 5. 503 重试前释放响应体，随后重试成功
    let attempts = 0;
    let firstBodyCanceled = false;
    const retryMarket = new PluginMarket({
      registry,
      registryUrl: REGISTRY_URL,
      fetchImpl: async (url) => {
        attempts += 1;
        if (attempts === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel() {
              firstBodyCanceled = true;
            },
          });
          return new Response(stream, { status: 503 });
        }
        return createFakeServer({
          registry: remoteState.registry,
          files: remoteState.files,
        })(url);
      },
      now: () => clock,
    });
    const retried = await retryMarket.list();
    expect(retried.plugins.length).toBeGreaterThan(0);
    expect(attempts).toBe(2);
    expect(firstBodyCanceled).toBe(true);
  });
});

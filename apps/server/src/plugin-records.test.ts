import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { PLUGIN_ACCEPT } from "@superhive/protocol";
import type {
  LocalPlugin,
  PluginPage,
  PluginRecord,
  PluginResource,
  PluginRoom,
} from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Peer } from "./test-peer.js";

const peers: Peer[] = [];
const clients: Client[] = [];
let close: (() => Promise<void>) | undefined;
let dir: string;
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const peer of peers.splice(0)) peer.socket.close();
  await close?.();
  close = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});
const source = path.resolve(import.meta.dirname, "../../../examples/plugins/testing");
const owner = { authorization: "Bearer test-token" };
const url = "/api/local/plugins/testing/grant";
const report = (title = "Defect") => ({
  resource: "issues",
  action: "report",
  input: { title },
  clientMessageId: randomUUID(),
});
async function start({
  existing,
  readOnlyAgent,
}: { existing?: string; readOnlyAgent?: string } = {}) {
  dir = existing ?? mkdtempSync(path.join(tmpdir(), "hive-plugin-records-"));
  if (!existing) cpSync(source, path.join(dir, "plugins", "testing"), { recursive: true });
  const databasePath = path.join(dir, "room.sqlite");
  if (readOnlyAgent) {
    const db = new HiveDatabase(databasePath);
    const { id } = db.createLocalAgent({
      provider: "codex",
      name: readOnlyAgent,
      access: "read-only",
      cwd: null,
      model: null,
    });
    db.setLocalAgentAutostart(id, false);
    db.close();
  }
  const app = await buildApp({
    plugins: { dir: path.join(dir, "plugins"), hostVersion: "0.9.10" },
    databasePath,
    token: "test-token",
    staticDir: path.join(dir, "none"),
    sandbox: !readOnlyAgent,
    ...(readOnlyAgent && {
      localAgents: {
        cli: { command: "fake", args: [] },
        serverUrl: "http://127.0.0.1",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
    }),
  });
  close = () => app.close();
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  async function join(
    username: string,
    participantType = "human",
    token = "test-token",
    roomId = "general",
  ) {
    const peer = await Peer.connect(base.replace("http:", "ws:") + "/ws");
    peers.push(peer);
    peer.send({ type: "participant.join", username, roomId, token, participantType });
    const snapshot = await peer.next((e) => e.type === "room.snapshot");
    if (snapshot.type !== "room.snapshot") throw Error("Missing snapshot");
    return {
      peer,
      self: snapshot.self,
      call: async (method: string, params: object, id = roomId, pluginId = "testing") => {
        const requestId = randomUUID();
        peer.send({ type: "plugin.call", pluginId, roomId: id, method, requestId, params });
        const event = await peer.next(
          (e) => e.type === "plugin.result" && e.requestId === requestId,
        );
        if (event.type !== "plugin.result") throw Error("No result");
        if (event.error) throw new Error(event.error.code + " " + event.error.message);
        return event.result as PluginPage & { record: PluginRecord; replayed: boolean };
      },
    };
  }
  const user = await join("owner");
  const session = (
    await app.inject({
      url: "/api/local/session",
      headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
    })
  ).json();
  expect(session.enabled).toBe(Boolean(readOnlyAgent));
  const headers = {
    accept: PLUGIN_ACCEPT,
    "x-hive-owner": (session.ownerToken ?? session.owner.ownerToken) as string,
  };
  const list = async () =>
    (await app.inject({ url: "/api/local/plugins", headers })).json() as {
      rooms: { id: string; createdAt: string }[];
      plugins: LocalPlugin[];
      mcpProviders: string[];
    };
  const { rooms, mcpProviders } = await list();
  expect(mcpProviders).toEqual([]);
  const room = rooms.find((r) => r.id === "general")!;
  const scope: PluginRoom = {
    roomId: room.id,
    createdAt: room.createdAt,
    pin: true,
    owner: ["read", "create", "update", "delete"],
    agent: ["read", "update", "create"],
    guest: [],
    guestAgent: [],
  };
  const grant = async (patch: Partial<PluginRoom> = {}, id = "testing") => {
    const plugin = (await list()).plugins.find((p) => p.id === id)!;
    const payload = {
      revision: plugin.revision,
      approvalVersion: plugin.approvalVersion,
      previous: plugin.grant?.grantedAt ?? null,
      rooms: [{ ...scope, ...patch }],
    };
    return app.inject({
      method: "POST",
      url: "/api/local/plugins/" + id + "/grant",
      headers,
      payload,
    });
  };
  const mcp = async (name: string, token = "test-token", roomId = "general") => {
    await join(name, "agent", token, roomId);
    const client = new Client({ name: "plugin-test", version: "1" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: {
        headers: {
          authorization: "Bearer " + token,
          "X-Hive-Room": roomId,
          "X-Hive-Agent-Name": name,
        },
      },
    });
    await client.connect(transport as unknown as Transport);
    return (tool: string, args: object = {}) =>
      client.callTool({ name: "hive_plugin_" + tool, arguments: { ...args } });
  };
  return { user, join, app, headers, list, grant, mcp, scope };
}
describe("shared records in an isolated Hive", () => {
  it("manages plugins without local agents and rejects stale approvals and unapproved rooms", async () => {
    const { app, headers, grant, user, join, list } = await start();
    expect((await app.inject({ url: "/api/local/plugins", headers: owner })).statusCode).toBe(401);
    expect((await app.inject({ url, method: "POST", headers })).statusCode).toBe(409);
    expect((await grant()).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          url: "/api/local/plugins",
          headers: { "x-hive-owner": headers["x-hive-owner"] },
        })
      ).json().plugins,
    ).toEqual([]);
    const listUrl = "/api/rooms/general/plugins";
    expect((await app.inject({ url: listUrl, headers: owner })).json().plugins).toEqual([]);
    expect(
      (await app.inject({ url: listUrl, headers: { ...owner, accept: PLUGIN_ACCEPT } })).json()
        .plugins,
    ).toMatchObject([{ id: "testing", apiVersion: 2 }]);
    const other = await join("owner", "human", "test-token", "other");
    await expect(other.call("actions.run", report())).rejects.toThrow("PERMISSION_DENIED");
    await expect(user.call("actions.run", report(), "other")).rejects.toThrow("PERMISSION_DENIED");
    const result = await user.call("actions.run", report());
    expect(result.record.actor.id).toBe(user.self.id);
    expect((await app.inject({ url, method: "DELETE", headers })).json()).toEqual({
      revoked: true,
    });
    await expect(user.call("records.list", { resource: "issues" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
    await grant();
    expect((await user.call("records.list", { resource: "issues" })).records).toEqual([
      result.record,
    ]);
    const file = path.join(dir, "plugins", "testing", "superhive-plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    manifest.contributes.resources[1].fields[0].maxLength = 120;
    writeFileSync(file, JSON.stringify(manifest));
    expect((await list()).plugins[0]?.state).toBe("needs-approval");
    expect((await grant()).statusCode).toBe(409);
  });
  it("uses the same workflow, version and history from web and MCP even with the web disconnected", async () => {
    const { grant, user, mcp, join } = await start();
    await grant();
    const agent = await mcp("worker");
    const tools = await agent("list");
    expect(JSON.stringify(tools.structuredContent)).toContain("fix");
    expect(JSON.stringify(tools.structuredContent)).not.toContain("delete");
    const pluginId = "testing",
      resource = "issues";
    const { record } = await user.call("actions.run", report());
    const { id } = record;
    const change = await user.peer.next((e) => e.type === "plugin.records.changed");
    expect(change).toEqual({
      type: "plugin.records.changed",
      pluginId,
      roomId: "general",
      resource,
      id,
      version: 1,
      operation: "create",
    });
    const fix = {
      pluginId,
      resource,
      id,
      action: "fix",
      note: "patch",
      expectedVersion: 1,
      clientMessageId: randomUUID(),
    };
    expect((await agent("write", fix)).structuredContent).toMatchObject({
      record: { version: 2, actor: { group: "agent" }, data: { status: "review" } },
    });
    expect((await agent("write", fix)).structuredContent).toMatchObject({ replayed: true });
    expect((await agent("write", { ...fix, note: "other" })).isError).toBe(true);
    expect((await agent("write", { ...fix, clientMessageId: randomUUID() })).isError).toBe(true);
    const back = {
      resource,
      id,
      action: "return",
      expectedVersion: 2,
      clientMessageId: randomUUID(),
    };
    await expect(user.call("actions.run", back)).rejects.toThrow("BAD_PARAMS");
    await user.call("actions.run", { ...back, note: "Still failing" });
    user.peer.socket.close();
    await user.peer.waitClosed();
    expect(
      (await agent("write", { ...fix, expectedVersion: 3, clientMessageId: randomUUID() })).isError,
    ).not.toBe(true);
    expect(
      (
        await agent("write", {
          ...fix,
          action: "pass",
          expectedVersion: 4,
          clientMessageId: randomUUID(),
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await agent("write", {
          ...fix,
          action: "delete",
          expectedVersion: 5,
          clientMessageId: randomUUID(),
        })
      ).isError,
    ).toBe(true);
    const next = await join("owner");
    expect(
      (await next.call("records.history", { resource, id })).records.map((r) => r.action),
    ).toEqual(["pass", "fix", "return", "fix", "report"]);
    expect((await agent("read", { pluginId, resource, id })).structuredContent).toMatchObject({
      record: { version: 5, data: { status: "closed" } },
    });
    await next.call("actions.run", {
      resource,
      id,
      action: "delete",
      expectedVersion: 5,
      clientMessageId: randomUUID(),
    });
    await expect(next.call("records.get", { resource, id })).rejects.toThrow("NOT_FOUND");
    expect((await next.call("records.history", { resource, id })).records[0]?.operation).toBe(
      "delete",
    );
  });
  it("validates members, references, protected transitions, filters, idempotency and paging", async () => {
    const { grant, user, join } = await start();
    await grant();
    const { self } = await join("worker", "agent");
    const { record: label } = await user.call("actions.run", {
      resource: "labels",
      action: "create",
      input: { name: "UI" },
      clientMessageId: randomUUID(),
    });
    for (const bad of [
      { title: " " },
      { status: "closed" },
      { assignee: randomUUID() },
      { labels: [randomUUID()] },
      { junk: 1 },
    ])
      await expect(
        user.call("actions.run", { ...report(), input: { title: "demo", ...bad } }),
      ).rejects.toThrow();
    const input = { title: "UI defect", assignee: self.id, labels: [label.id] };
    const req = { ...report(), input };
    const [a, b] = await Promise.all([
      user.call("actions.run", req),
      user.call("actions.run", req),
    ]);
    expect(a.record.id).toBe(b.record.id);
    expect(b.replayed).toBe(true);
    const resource = "issues";
    const edit = {
      resource,
      action: "edit",
      id: a.record.id,
      expectedVersion: 1,
      clientMessageId: randomUUID(),
    };
    await expect(user.call("actions.run", edit)).rejects.toThrow("BAD_PARAMS");
    await expect(
      user.call("actions.run", { ...edit, input: { status: "closed" } }),
    ).rejects.toThrow("BAD_PARAMS");
    await expect(user.call("actions.run", { ...edit, action: "pass" })).rejects.toThrow("CONFLICT");
    await user.call("actions.run", report("second"));
    const page = await user.call("records.list", { resource, limit: 1 });
    expect(
      (await user.call("records.list", { resource, cursor: page.nextCursor })).records,
    ).toEqual([a.record]);
    const filter = { assignee: self.id, labels: label.id, status: "open" };
    expect((await user.call("records.list", { resource, filter })).records).toEqual([a.record]);
  });
  it("keeps private preferences per actor and shared history across compatible upgrades and restarts", async () => {
    const { grant, user, join, app, list, headers } = await start();
    const file = path.join(dir, "plugins", "testing", "superhive-plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    manifest.permissions.push("storage:write");
    writeFileSync(file, JSON.stringify(manifest));
    expect((await grant()).statusCode).toBe(200);
    const other = await join("another");
    const agent = await join("worker", "agent");
    const key = "filter";
    await user.call("storage.set", { key, value: "open" });
    expect(await other.call("storage.get", { key })).toEqual({ value: null });
    await expect(agent.call("storage.get", { key })).rejects.toThrow("PERMISSION_DENIED");
    const { record } = await user.call("actions.run", report("persistent"));
    const before = (await list()).plugins[0]!;
    manifest.contributes.resources[1].fields.push({ name: "priority", type: "integer" });
    writeFileSync(file, JSON.stringify(manifest));
    await expect(user.call("records.list", { resource: "issues" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
    const payload = {
      previous: before.grant!.grantedAt,
      revision: before.revision,
      approvalVersion: before.approvalVersion,
      rooms: before.grant!.rooms,
    };
    expect((await app.inject({ url, method: "POST", headers, payload })).statusCode).toBe(409);
    expect((await grant()).statusCode).toBe(200);
    await user.call("actions.run", {
      resource: "issues",
      id: record.id,
      expectedVersion: 1,
      action: "edit",
      input: { title: "updated" },
      clientMessageId: randomUUID(),
    });
    for (const peer of peers.splice(0)) peer.socket.close();
    await app.close();
    const next = await start({ existing: dir });
    expect(await next.user.call("storage.get", { key })).toEqual({ value: "open" });
    await next.user.call("storage.delete", { key });
    expect(await next.user.call("storage.get", { key })).toEqual({ value: null });
    expect(
      (await next.user.call("records.history", { id: record.id, resource: "issues" })).records.map(
        (r) => r.data.title,
      ),
    ).toEqual(["updated", "persistent"]);
  });
  it("isolates two approved rooms and plugins and prevents stale approvals and duplicate pins", async () => {
    const { app, user, join, grant, list, headers, scope } = await start();
    const other = await join("owner", "human", "test-token", "other");
    cpSync(path.join(dir, "plugins", "testing"), path.join(dir, "plugins", "testing-copy"), {
      recursive: true,
    });
    const file = path.join(dir, "plugins", "testing-copy", "superhive-plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    manifest.id = "testing-copy";
    writeFileSync(file, JSON.stringify(manifest));
    const { rooms, plugins } = await list();
    const otherRoom = rooms.find((r) => r.id === "other")!;
    const plugin = plugins.find((p) => p.id === "testing")!;
    const payload = {
      revision: plugin.revision,
      approvalVersion: plugin.approvalVersion,
      previous: null,
      rooms: [scope, { ...scope, roomId: otherRoom.id, createdAt: otherRoom.createdAt }],
    };
    expect((await app.inject({ url, method: "POST", headers, payload })).statusCode).toBe(200);
    expect((await app.inject({ url, method: "POST", headers, payload })).statusCode).toBe(409);
    expect((await grant({}, "testing-copy")).statusCode).toBe(409);
    expect((await grant({ pin: false }, "testing-copy")).statusCode).toBe(200);
    const args = report();
    const a = await user.call("actions.run", args);
    await expect(
      user.call("records.get", { resource: "issues", id: a.record.id }, "general", "testing-copy"),
    ).rejects.toThrow("NOT_FOUND");
    await expect(
      other.call("records.get", { resource: "issues", id: a.record.id }),
    ).rejects.toThrow("NOT_FOUND");
    const b = await other.call("actions.run", args);
    const c = await user.call("actions.run", args, "general", "testing-copy");
    expect(new Set([a.record.id, b.record.id, c.record.id]).size).toBe(3);
    expect((await app.inject({ url, method: "DELETE", headers })).json()).toEqual({
      revoked: true,
    });
    expect((await app.inject({ url, method: "POST", headers, payload })).statusCode).toBe(409);
    const revoked = (await list()).plugins.find((p) => p.id === "testing")!;
    expect(revoked.grant).toBeUndefined();
    const renewed = { ...payload, approvalVersion: revoked.approvalVersion };
    expect((await app.inject({ url, method: "POST", headers, payload: renewed })).statusCode).toBe(
      200,
    );
  });
  it("retains archived grants when adding rooms without enabling access during the archive", async () => {
    const { app, join, list, headers, scope } = await start();
    const other = await join("owner", "human", "test-token", "other");
    const { rooms, plugins } = await list();
    const archived = {
      ...scope,
      roomId: "other",
      createdAt: rooms.find((r) => r.id === "other")!.createdAt,
      pin: false,
      agent: [],
    };
    const post = async (previous: string | null, selected: PluginRoom[]) =>
      app.inject({
        url,
        method: "POST",
        headers,
        payload: {
          revision: plugins[0]!.revision,
          approvalVersion: (await list()).plugins[0]!.approvalVersion,
          previous,
          rooms: selected,
        },
      });
    expect((await post(null, [archived])).statusCode).toBe(200);
    const archive = (archived: boolean) =>
      app.inject({
        method: "PATCH",
        url: "/api/rooms/other",
        headers: owner,
        payload: { archived },
      });
    expect((await archive(true)).statusCode).toBe(200);
    const current = await list();
    expect(current.rooms.some((r) => r.id === "other")).toBe(false);
    const previous = current.plugins[0]!.grant!.grantedAt;
    expect((await post(previous, [scope, { ...archived, pin: true }])).statusCode).toBe(409);
    expect((await post(previous, [archived, scope])).statusCode).toBe(200);
    const saved = (await list()).plugins[0]!.grant!;
    expect(saved.rooms).toEqual([scope, archived]);
    // 旧页面提交时省略了归档房间，也不能撤掉原授权。
    expect((await post(saved.grantedAt, [scope])).statusCode).toBe(200);
    expect((await list()).plugins[0]!.grant?.rooms).toContainEqual(archived);
    await expect(other.call("records.list", { resource: "issues" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
    expect((await archive(false)).statusCode).toBe(200);
    expect((await other.call("records.list", { resource: "issues" })).records).toEqual([]);
  });
  it("keeps outstanding rooms out of batches after the first reapproval and a restart", async () => {
    const { app, join, list, headers, scope } = await start();
    for (const id of ["two", "three", "four", "five"])
      await join("owner", "human", "test-token", id);
    const { rooms, plugins } = await list();
    const roomScope = (roomId: string) => ({
      ...scope,
      roomId,
      createdAt: rooms.find((r) => r.id === roomId)!.createdAt,
    });
    const two = roomScope("two");
    const three = roomScope("three");
    const four = roomScope("four");
    const five = roomScope("five");
    const approve = (plugin: LocalPlugin, selected: PluginRoom[]) => ({
      url,
      method: "POST" as const,
      headers,
      payload: {
        revision: plugin.revision,
        approvalVersion: plugin.approvalVersion,
        previous: plugin.grant?.grantedAt ?? null,
        rooms: selected,
      },
    });
    const first = approve(plugins[0]!, [scope, two, three]);
    expect((await app.inject(first)).statusCode).toBe(200);
    const file = path.join(dir, "plugins", "testing", "superhive-plugin.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version: "2.0.0" }),
    );
    const changed = (await list()).plugins[0]!;
    expect(changed.state).toBe("needs-approval");
    expect((await app.inject(approve(changed, [scope, two]))).statusCode).toBe(409);
    expect((await app.inject(approve(changed, [scope]))).statusCode).toBe(200);

    for (const peer of peers.splice(0)) peer.socket.close();
    await app.close();
    const next = await start({ existing: dir });
    const post = (plugin: LocalPlugin, selected: PluginRoom[]) =>
      next.app.inject({ ...approve(plugin, selected), headers: next.headers });
    const current = (await next.list()).plugins[0]!;
    expect((await post(current, [scope, two, three])).statusCode).toBe(409);
    expect((await post(current, [scope, two, four])).statusCode).toBe(409);
    expect((await post(current, [scope, four, five])).statusCode).toBe(200);
    const more = (await next.list()).plugins[0]!;
    expect(more.grant?.rooms).toEqual([scope, four, five]);
    expect((await post(more, [scope, four, five, two])).statusCode).toBe(200);
    const reviewed = (await next.list()).plugins[0]!;
    expect(reviewed.pendingRooms).toEqual([{ roomId: three.roomId, createdAt: three.createdAt }]);
    expect((await post(reviewed, [scope, four, five, two, three])).statusCode).toBe(200);
    expect((await next.list()).plugins[0]!.pendingRooms).toBeUndefined();
  });
  it("does not restore old data or approval when the same room ID is reused", async () => {
    const { app, join, list, headers, scope } = await start();
    const old = await join("Rosa", "human", "test-token", "reused");
    const { plugins, rooms } = await list();
    const room = rooms.find((r) => r.id === "reused")!;
    const plugin = plugins.find((p) => p.id === "testing")!;
    const payload = {
      revision: plugin.revision,
      approvalVersion: plugin.approvalVersion,
      previous: null,
      rooms: [{ ...scope, roomId: room.id, createdAt: room.createdAt }],
    };
    expect((await app.inject({ url, method: "POST", headers, payload })).statusCode).toBe(200);
    await old.call("actions.run", report());
    old.peer.socket.close();
    await old.peer.waitClosed();
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    // 客户端关闭先于 Server 的 close 回调。等房间成员下线后再模拟彻底删除。
    await vi.waitFor(() => expect(db.getParticipant(old.self.id)?.status).toBe("offline"));
    db.deleteRoomRecords(room.id);
    db.createRoom({ id: room.id });
    const next = await join("Rosa", "human", "test-token", room.id);
    await expect(next.call("records.list", { resource: "issues" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
    const current = await list();
    const updated = current.plugins.find((p) => p.id === "testing")!;
    const renewed = {
      ...payload,
      approvalVersion: updated.approvalVersion,
      previous: updated.grant!.grantedAt,
      rooms: [
        {
          ...scope,
          roomId: room.id,
          createdAt: current.rooms.find((r) => r.id === room.id)!.createdAt,
        },
      ],
    };
    expect((await app.inject({ url, method: "POST", headers, payload: renewed })).statusCode).toBe(
      200,
    );
    expect((await next.call("records.list", { resource: "issues" })).records).toEqual([]);
  });
  async function inviteGuest({ app, join, mcp }: Awaited<ReturnType<typeof start>>) {
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: owner,
        payload: { expiresInMinutes: 60, allowAgents: true },
      })
    ).json();
    const redeemed = (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username: "guest" },
      })
    ).json();
    const headers = { authorization: "Bearer " + redeemed.token };
    const guest = await join("guest", "human", redeemed.token);
    const bot = (
      await app.inject({
        method: "POST",
        url: "/api/guest-agents",
        headers,
        payload: { username: "guest-bot" },
      })
    ).json();
    const agent = await mcp("guest-bot", bot.token);
    return { agent, guest, headers };
  }
  it("keeps a guest agent's grants separate from a same-named read-only local agent", async () => {
    const hive = await start({ readOnlyAgent: "guest-bot" });
    const { grant, mcp, list } = hive;
    const create = { pluginId: "testing", ...report() };
    const local = await mcp("guest-bot", "test-token", "other");
    async function actions(client: typeof local) {
      const { plugins } = (await client("list")).structuredContent as {
        plugins: { resources: PluginResource[] }[];
      };
      return plugins[0]?.resources.find((r) => r.name === "issues")?.actions.map((a) => a.name);
    }

    const other = (await list()).rooms.find((room) => room.id === "other")!;
    expect((await grant({ roomId: other.id, createdAt: other.createdAt })).statusCode).toBe(200);
    expect(await actions(local)).toEqual([]);
    expect((await local("write", create)).isError).toBe(true);

    const { agent } = await inviteGuest(hive);
    await grant({ guestAgent: ["read", "create"] });
    expect(await actions(agent)).toEqual(["report"]);
    const result = (await agent("write", create)).structuredContent as { record: PluginRecord };
    expect(result).toMatchObject({ record: { actor: { group: "guestAgent" } } });
    const fix = {
      pluginId: "testing",
      resource: "issues",
      action: "fix",
      note: "patch",
      id: result.record.id,
      expectedVersion: 1,
      clientMessageId: randomUUID(),
    };
    expect((await agent("write", fix)).isError).toBe(true);
    await grant({ guestAgent: ["read", "update"] });
    expect(await actions(agent)).toContain("fix");
    expect(await actions(agent)).not.toContain("report");
    expect((await agent("write", fix)).structuredContent).toMatchObject({
      record: { actor: { group: "guestAgent" }, version: 2, data: { status: "review" } },
    });
  });
  it("separates guest groups and stops access on removal", async () => {
    const hive = await start();
    const { app, user, grant } = hive;
    const { agent, guest, headers } = await inviteGuest(hive);
    await grant();
    await user.call("actions.run", report());
    await expect(guest.call("records.list", { resource: "issues" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
    expect(guest.peer.events.some((e) => e.type === "plugin.records.changed")).toBe(false);
    await grant({ guest: ["read"], guestAgent: ["read", "create"] });
    await expect(guest.call("actions.run", report())).rejects.toThrow("PERMISSION_DENIED");
    expect(
      (await agent("write", { pluginId: "testing", ...report() })).structuredContent,
    ).toMatchObject({ record: { actor: { group: "guestAgent" } } });
    await guest.peer.next((e) => e.type === "plugin.records.changed");
    const sessionId = (await app.inject({ url: "/api/access", headers })).json().sessionId;
    expect(
      (await app.inject({ method: "DELETE", url: "/api/guests/" + sessionId, headers: owner }))
        .statusCode,
    ).toBe(200);
    await guest.peer.waitClosed();
    expect((await app.inject({ url: "/api/rooms/general/plugins", headers })).statusCode).toBe(401);
  });
});

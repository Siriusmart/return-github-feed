import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CreateRemoteJoinRequest,
  LocalAgentAccess,
  LocalAgentProvider,
} from "@superhive/protocol";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import type { RunJoinCli } from "./remote-join-routes.js";
import { readRecord, remoteJoinId, writeRecord, type RemoteJoinRecord } from "./remote-joins.js";

const SERVER = "http://10.0.0.2:8787";

describe("/api/local/remote-joins", () => {
  let dir: string;
  let closeApp: (() => Promise<void>) | undefined;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-remote-join-routes-"));
  });
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function record(patch: Partial<RemoteJoinRecord> = {}): RemoteJoinRecord {
    const now = new Date().toISOString();
    return {
      version: 1,
      id: remoteJoinId(SERVER, "kx001", "win-claude"),
      server: SERVER,
      roomId: "kx001",
      name: "win-claude",
      runtime: "claude",
      access: "read-only",
      cwd: null,
      model: null,
      pid: process.pid,
      background: true,
      startedAt: now,
      updatedAt: now,
      stoppedAt: null,
      logFile: null,
      rooms: { kx001: true },
      launch: null,
      lastError: null,
      ...patch,
    };
  }

  async function setup(runJoinCli?: RunJoinCli, databasePath = ":memory:") {
    const app = await buildApp({
      databasePath,
      token: "join-token",
      staticDir: "/definitely-not-present",
      remoteJoins: { dir, ...(runJoinCli ? { runJoinCli } : {}) },
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
    });
    closeApp = () => app.close();
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken?: string;
    };
    return { app, owner: { "x-hive-owner": session.ownerToken ?? "" } };
  }

  async function joinFromAgent(
    provider: LocalAgentProvider,
    access: LocalAgentAccess,
    overrides: Pick<CreateRemoteJoinRequest, "runtime" | "access">,
    source?: { profileId: string; hiveTools: "full" | "compact"; launchedProfile?: string },
  ) {
    const databasePath = path.join(dir, "hive.sqlite");
    const db = new HiveDatabase(databasePath);
    const { id } = db.createLocalAgent({ provider, name: "local", access, cwd: dir, model: null });
    db.setLocalAgentAutostart(id, false);
    if (source) {
      db.setLocalAgentProfile(id, source.profileId);
      db.setLocalAgentHiveTools(id, source.hiveTools);
      if (source.launchedProfile) db.setLaunchedProfile(id, source.launchedProfile);
    }
    db.close();
    const runJoinCli = vi.fn<RunJoinCli>(async (_, args) => {
      const option = (name: string) => args.find((arg) => arg.startsWith(name))!.slice(name.length);
      writeRecord(
        dir,
        record({ runtime: option("--provider="), access: option("--access="), cwd: dir }),
      );
      return { ok: true };
    });
    const { app, owner } = await setup(runJoinCli, databasePath);
    const response = await app.inject({
      method: "POST",
      url: "/api/local/remote-joins",
      headers: owner,
      payload: {
        server: SERVER,
        roomId: "kx001",
        name: "win-claude",
        token: "t",
        agentId: id,
        ...overrides,
      },
    });
    return { response, launches: runJoinCli.mock.calls.length };
  }

  describe.each(["agy", "gemini"] as const)("%s remote join", (provider) => {
    it.each([
      { profileId: "official", hiveTools: "full" },
      { profileId: "00000000-0000-4000-8000-000000000001", hiveTools: "full" },
      { profileId: "cli", hiveTools: "compact" },
      { profileId: "cli", hiveTools: "full", launchedProfile: provider + ":official" },
    ] as const)("blocks a lossy clone of %j before invoking the CLI", async (source) => {
      const { response, launches } = await joinFromAgent(provider, "workspace", {}, source);
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("RUNTIME_PROFILE_LOCAL_ONLY");
      expect(launches).toBe(0);
    });
    it("keeps legacy CLI joins", async () => {
      const { response, launches } = await joinFromAgent(provider, "workspace", {});
      expect(response.statusCode).toBe(201);
      expect(launches).toBe(1);
    });
  });
  it("lists the shared registry and needs the owner", async () => {
    const { app, owner } = await setup();
    expect((await app.inject({ method: "GET", url: "/api/local/remote-joins" })).statusCode).toBe(
      401,
    );
    expect(
      (await app.inject({ method: "GET", url: "/api/local/remote-joins", headers: owner })).json(),
    ).toEqual({ joins: [] });
    writeRecord(dir, record());
    writeFileSync(path.join(dir, `${record().id}.token`), "secret-token");
    const listed = await app.inject({
      method: "GET",
      url: "/api/local/remote-joins",
      headers: owner,
    });
    expect(listed.json().joins).toMatchObject([
      { name: "win-claude", status: "online", server: SERVER, roomId: "kx001", canRestart: false },
    ]);
    expect(listed.body).not.toContain("secret-token");
  });

  it.each(["mcode", "hermes"])(
    "rejects an implicit read-only %s remote join before spawning",
    async (runtime) => {
      const runJoinCli = vi.fn<RunJoinCli>();
      const { app, owner } = await setup(runJoinCli);
      const response = await app.inject({
        method: "POST",
        url: "/api/local/remote-joins",
        headers: owner,
        payload: { server: SERVER, name: "agent", token: "t", runtime },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe("LOCAL_AGENT_ACCESS_UNSUPPORTED");
      expect(runJoinCli).not.toHaveBeenCalled();
    },
  );

  describe.each(["workspace", "full"] as const)("saved %s access", (access) => {
    it.each([
      ["codex", "mcode"],
      ["codex", "hermes"],
      ["mcode", "hermes"],
      ["hermes", "mcode"],
    ] as const)("does not carry permissions from %s to %s", async (provider, runtime) => {
      const { response, launches } = await joinFromAgent(provider, access, { runtime });
      expect(launches).toBe(0);
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe("LOCAL_AGENT_ACCESS_UNSUPPORTED");
    });

    it.each(["hermes", "mcode"] as const)("can reuse the same %s runtime", async (provider) => {
      const { response } = await joinFromAgent(provider, access, { runtime: provider });
      expect(response.statusCode).toBe(201);
      expect(response.json().join).toMatchObject({ runtime: provider, access });
    });
  });

  it.each([
    [{}, "hermes", "full"],
    [{ runtime: "codex" }, "codex", "read-only"],
    [{ runtime: "mcode", access: "workspace" }, "mcode", "workspace"],
  ] as const)("resolves remote join overrides %j", async (overrides, runtime, access) => {
    const { response } = await joinFromAgent("hermes", "full", overrides);
    expect(response.statusCode).toBe(201);
    expect(response.json().join).toMatchObject({ runtime, access });
  });

  it("brings an agent in through hive join --background, token in the environment only", async () => {
    const runJoinCli = vi.fn<RunJoinCli>(async () => {
      writeRecord(dir, record({ access: "workspace", cwd: "/work" }));
      return { ok: true };
    });
    const { app, owner } = await setup(runJoinCli);
    const bad = await app.inject({
      method: "POST",
      url: "/api/local/remote-joins",
      headers: owner,
      payload: {
        server: SERVER,
        name: "win-claude",
        token: "t",
        runtime: "claude",
        access: "workspace",
      },
    });
    expect(bad.json().code).toBe("REMOTE_JOIN_CWD_REQUIRED");

    const created = await app.inject({
      method: "POST",
      url: "/api/local/remote-joins",
      headers: owner,
      payload: {
        server: `${SERVER}/`,
        roomId: "kx001",
        name: "win-claude",
        token: "secret-token",
        runtime: "claude",
        access: "workspace",
        cwd: "/work",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().join).toMatchObject({ name: "win-claude", status: "online" });
    const [command, args, env] = runJoinCli.mock.calls[0]!;
    expect(command).toBe("/usr/bin/node");
    expect(args).toEqual([
      "/opt/superhive/dist/cli.js",
      "join",
      `--server=${SERVER}`,
      "--name=win-claude",
      "--provider=claude",
      "--access=workspace",
      "--room=kx001",
      "--cwd=/work",
      "--background",
    ]);
    expect(args.join(" ")).not.toContain("secret-token");
    expect(env).toMatchObject({ HIVE_AGENT_TOKEN: "secret-token", HIVE_REMOTE_JOINS_DIR: dir });
    expect(env).not.toHaveProperty("HIVE_SUPERVISOR_PID");

    // 同一个名字已经在跑：不再起第二个
    const again = await app.inject({
      method: "POST",
      url: "/api/local/remote-joins",
      headers: owner,
      payload: {
        server: SERVER,
        roomId: "kx001",
        name: "win-claude",
        token: "t",
        runtime: "claude",
      },
    });
    expect(again.json().code).toBe("REMOTE_JOIN_RUNNING");
    expect(runJoinCli).toHaveBeenCalledTimes(1);
  });

  it("reports why the CLI failed", async () => {
    const { app, owner } = await setup(async () => ({ ok: false, message: "连不上 Server" }));
    const failed = await app.inject({
      method: "POST",
      url: "/api/local/remote-joins",
      headers: owner,
      payload: { server: SERVER, name: "win-claude", token: "t", runtime: "claude" },
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ code: "REMOTE_JOIN_FAILED" });
    expect(JSON.stringify(failed.json())).toContain("连不上 Server");
  });

  it("takes it offline, then removes it and leaves the room on the other server", async () => {
    const { app, owner } = await setup();
    // 一个已经退出的进程号：停止时不用等
    const saved = record({ pid: 2 ** 22 + 12345 });
    writeRecord(dir, saved);
    const stopped = await app.inject({
      method: "POST",
      url: `/api/local/remote-joins/${saved.id}/stop`,
      headers: owner,
    });
    expect(stopped.json().join).toMatchObject({ status: "stopped", pid: null });
    expect(readRecord(dir, saved.id)?.stoppedAt).not.toBeNull();

    const start = await app.inject({
      method: "POST",
      url: `/api/local/remote-joins/${saved.id}/start`,
      headers: owner,
    });
    // 没记下启动参数（launch: null）：告诉人重新运行命令
    expect(start.statusCode).toBe(502);

    writeFileSync(path.join(dir, `${saved.id}.token`), "agent-token");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe(`${SERVER}/api/guest-agents/leave`);
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer agent-token");
      return new Response("{}", { status: 200 });
    });
    try {
      const removed = await app.inject({
        method: "DELETE",
        url: `/api/local/remote-joins/${saved.id}?leave=1`,
        headers: owner,
      });
      expect(removed.json()).toEqual({ removed: true, left: true });
    } finally {
      fetchMock.mockRestore();
    }
    expect(readRecord(dir, saved.id)).toBeUndefined();
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/local/remote-joins/${saved.id}/stop`,
          headers: owner,
        })
      ).statusCode,
    ).toBe(404);
  });
});

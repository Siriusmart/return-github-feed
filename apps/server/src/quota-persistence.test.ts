import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Participant, QuotaWindow, ServerEvent } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuildAppOptions } from "./app.js";
import { HiveDatabase } from "./database.js";
import type { ChildHandle, OfflineQuotaReader, SpawnAgent } from "./local-agents.js";
import { RuntimeCredentialStore } from "./runtime-credentials.js";
import { Peer } from "./test-peer.js";

function createFakeSpawner() {
  const children: Array<{
    pid: number;
    args: string[];
    env: Record<string, string>;
    exitListeners: Array<(code: number | null, error?: Error) => void>;
    exited: boolean;
  }> = [];
  const spawn = vi.fn<SpawnAgent>((_command, args, options) => {
    const record = {
      pid: 2000 + children.length,
      args,
      env: options.env,
      exitListeners: [] as Array<(code: number | null, error?: Error) => void>,
      exited: false,
    };
    children.push(record);
    const handle: ChildHandle = {
      pid: record.pid,
      onOutput: () => undefined,
      onExit: (listener) => {
        record.exitListeners.push(listener);
      },
      kill: () => {
        if (record.exited) return;
        record.exited = true;
        for (const listener of record.exitListeners) listener(0);
      },
      release: () => {
        record.exited = true;
      },
    };
    return handle;
  });
  return { spawn, children };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("额度 SQLite 持久化与离线按配置直查", () => {
  const dirs: string[] = [];
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  const peers: Peer[] = [];

  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    for (const app of apps.splice(0)) await app.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function boot(databasePath: string, extra: Partial<BuildAppOptions> = {}) {
    const app = await buildApp({
      databasePath,
      token: "join-token",
      ...extra,
    });
    apps.push(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("unexpected address");
    const port = address.port;
    const ownerHeaders = {
      authorization: "Bearer join-token",
      "x-hive-owner": (app as unknown as { localSecret: string }).localSecret,
    };
    const join = async (
      username: string,
      participantType: "human" | "agent",
      token = "join-token",
      roomId = "general",
      extraJoin: Record<string, unknown> = {},
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId,
        token,
        ...extraJoin,
      });
      const snapshot = await peer.next((e) => e.type === "room.snapshot");
      if (snapshot.type !== "room.snapshot") throw new Error("missing snapshot");
      return { peer, snapshot };
    };
    const api = async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      url: string,
      payload?: Record<string, unknown>,
      headers: Record<string, string> = ownerHeaders,
    ) => {
      const res = await app.inject({
        method,
        url,
        headers,
        remoteAddress: "127.0.0.1",
        ...(payload ? { payload } : {}),
      });
      return { status: res.statusCode, body: res.json() };
    };
    return { app, port, ownerHeaders, join, api };
  }

  it("重启 Server 后保留上次额度（剥离未知账号字段），访客不可见，换服务或删房自动清理", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-quota-persist-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "hive.sqlite");
    const at = new Date().toISOString();
    const codexReading: QuotaWindow[] = [
      { kind: "primary", minutes: 300, remaining: 68, at },
      { kind: "secondary", minutes: 10080, remaining: 41, at },
    ];
    const agyReading: QuotaWindow[] = [
      { pool: "gemini", kind: "primary", minutes: 300, remaining: 90, at },
      { pool: "claude-gpt", kind: "secondary", minutes: 10080, remaining: 55, at },
    ];
    const claudeReading: QuotaWindow[] = [{ kind: "primary", minutes: 300, remaining: 24, at }];

    // 第一代 Server：上报额度后直接停机重启（shuttingDown = true）
    const first = await boot(dbPath);
    const owner1 = await first.join("rd", "human");
    const codex = await first.join("Codex", "agent", "join-token", "general", {
      provider: "codex",
      features: ["quota-refresh"],
    });
    const agy = await first.join("rd-agy", "agent", "join-token", "general", {
      provider: "agy",
      features: ["quota-pools"],
    });
    const claude = await first.join("rd-claude", "agent", "join-token", "general", {
      provider: "claude",
    });

    codex.peer.send({
      type: "agent.quota",
      quota: codexReading.map((w) => ({ ...w, accountId: "secret-account" })),
    });
    agy.peer.send({ type: "agent.quota", quota: agyReading });
    claude.peer.send({ type: "agent.quota", quota: claudeReading });
    await owner1.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.username === "rd-claude" &&
        e.participant.quota?.[0]?.remaining === 24,
    );

    const invite = await first.api("POST", "/api/rooms/general/invites", {
      expiresInMinutes: 60,
    });
    expect(invite.status).toBe(201);
    const redeemed = await first.api(
      "POST",
      "/api/invites/redeem",
      { token: invite.body.token, username: "guest-user" },
      {},
    );
    expect(redeemed.status).toBe(200);
    const guestToken = redeemed.body.token as string;
    expect(guestToken).toBeTruthy();

    // 停掉第一代 Server
    for (const p of peers.splice(0)) p.socket.close();
    await first.app.close();
    apps.pop();

    // 写入一条损坏 JSON 核实容错不崩溃
    const rawDb = new HiveDatabase(dbPath);
    const corruptMember = rawDb.upsertParticipant({
      roomId: "general",
      username: "corrupt-bot",
      type: "agent",
      provider: "copilot",
    });
    rawDb
      .connection()
      .prepare(
        "INSERT INTO participant_quotas (participant_id, room_id, provider, quota, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(corruptMember.id, "general", "copilot", "{invalid-json", at);
    rawDb.close();

    // 第二代 Server：从同一 SQLite 恢复
    const second = await boot(dbPath);
    const owner2 = await second.join("rd", "human");
    const byName = (list: Participant[], name: string) =>
      list.find((member) => member.username === name);
    expect(byName(owner2.snapshot.participants, "Codex")).toMatchObject({
      status: "offline",
      lastQuota: codexReading,
    });
    expect(byName(owner2.snapshot.participants, "Codex")?.quota).toBeUndefined();
    expect(byName(owner2.snapshot.participants, "rd-agy")?.lastQuota).toEqual(agyReading);
    expect(byName(owner2.snapshot.participants, "rd-claude")?.lastQuota).toEqual(claudeReading);
    expect(byName(owner2.snapshot.participants, "corrupt-bot")?.lastQuota).toBeUndefined();

    // 访客与其他 Agent 均不得看到持久化额度
    const guest = await second.join("guest-user", "human", guestToken);
    const peerAgent = await second.join("other-bot", "agent");
    for (const snap of [guest.snapshot, peerAgent.snapshot]) {
      for (const name of ["Codex", "rd-agy", "rd-claude"]) {
        expect(byName(snap.participants, name)?.lastQuota).toBeUndefined();
        expect(byName(snap.participants, name)?.quota).toBeUndefined();
      }
    }

    // 换 provider 重连后自动清除持久化读数
    const switched = await second.join("Codex", "agent", "join-token", "general", {
      provider: "claude",
    });
    expect(switched.snapshot.self.provider).toBe("claude");
    const owner3 = await second.join("rd2", "human");
    expect(byName(owner3.snapshot.participants, "Codex")?.lastQuota).toBeUndefined();
    const checkDb = new HiveDatabase(dbPath);
    expect(checkDb.getParticipantQuota(codex.snapshot.self.id)).toBeUndefined();
    expect(checkDb.getParticipantQuota(agy.snapshot.self.id)?.quota).toEqual(agyReading);
    checkDb.close();

    // 删除房间时同步清理持久化额度记录
    const delDb = new HiveDatabase(dbPath);
    delDb.createRoom({ id: "temp-quota-room" });
    const tempMember = delDb.upsertParticipant({
      roomId: "temp-quota-room",
      username: "temp-codex",
      type: "agent",
      provider: "codex",
    });
    delDb.saveParticipantQuota({
      participantId: tempMember.id,
      roomId: "temp-quota-room",
      provider: "codex",
      quota: codexReading,
    });
    expect(delDb.getParticipantQuota(tempMember.id)?.quota).toEqual(codexReading);
    delDb.deleteRoomRecords("temp-quota-room");
    expect(delDb.getParticipantQuota(tempMember.id)).toBeUndefined();
    delDb.close();
  });

  it("本机离线 Agent 按配置直查 agy/codex/grok，拒绝非托管/API配置/访客，防并发与上线竞态，并在沙箱硬关闭", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-quota-offline-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "hive.sqlite");
    const spawner = createFakeSpawner();
    const at = new Date().toISOString();
    const agyQuota: QuotaWindow[] = [
      { pool: "gemini", kind: "primary", minutes: 300, remaining: 88, at },
      { pool: "claude-gpt", kind: "primary", minutes: 300, remaining: 72, at },
    ];
    const grokQuota: QuotaWindow[] = [{ kind: "primary", minutes: 10080, remaining: 64, at }];

    let nextRead: Promise<QuotaWindow[] | undefined> | undefined;
    const readQuota = vi.fn<OfflineQuotaReader>(async (provider) => {
      if (nextRead) {
        const pending = nextRead;
        nextRead = undefined;
        return pending;
      }
      if (provider === "agy") return agyQuota;
      if (provider === "grok") return grokQuota;
      return undefined;
    });

    const credentials = new RuntimeCredentialStore({ home: dir, env: {} });

    const server1 = await boot(dbPath, {
      runtimeCredentials: credentials,
      localAgents: {
        cli: { command: "node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:0",
        spawn: spawner.spawn,
        probe: async () => ({ installed: true, version: "1.5.26" }),
        readQuota,
        home: () => dir,
      },
    });

    // 为 agy 创建一套 API 配置，核实 API 配置不开放离线订阅额度直查
    const createdProfile = await server1.api("POST", "/api/local/runtime-config/agy/profiles", {
      name: "api-key-profile",
      baseUrl: "https://api.example.com",
      apiKey: "sk-test-key",
    });
    expect(createdProfile.status).toBe(200);
    const apiProfileId = (
      createdProfile.body.profiles.profiles as Array<{ id: string; name: string }>
    ).find((p) => p.name === "api-key-profile")!.id;

    const createManaged = async (
      name: string,
      provider: string,
      extra: Record<string, unknown> = {},
    ) => {
      const res = await server1.api("POST", "/api/local/agents", {
        name,
        provider,
        access: "read-only",
        ...extra,
      });
      expect(res.status).toBe(201);
      const id = res.body.agent.id as string;
      const child = spawner.children.find((c) => c.args.includes(`--name=${name}`));
      expect(child).toBeTruthy();
      const joined = await server1.join(name, "agent", "join-token", "general", {
        provider,
        localLaunchId: child!.env.HIVE_AGENT_LAUNCH_ID,
      });
      // 模拟停止并断开，让成员成为已核实的本机离线 Agent
      await server1.api("POST", `/api/local/agents/${id}/stop`);
      joined.peer.socket.close();
      await joined.peer.waitClosed();
      return { localId: id, participantId: joined.snapshot.self.id };
    };

    const agyOfficial = await createManaged("rd-agy-off", "agy", { profileId: "official" });
    const agyApi = await createManaged("rd-agy-api", "agy", { profileId: apiProfileId });
    const codexManaged = await createManaged("codex-off", "codex");
    const grokManaged = await createManaged("grok-off", "grok");
    const claudeManaged = await createManaged("claude-off", "claude");
    const copilotManaged = await createManaged("copilot-off", "copilot");

    // 手动接入（无 localLaunchId，非托管）离线 codex：绝不可开放离线直查
    const manualCodex = await server1.join("manual-codex", "agent", "join-token", "general", {
      provider: "codex",
    });
    manualCodex.peer.socket.close();
    await manualCodex.peer.waitClosed();

    const owner = await server1.join("rd", "human");
    const find = (members: Participant[], id: string) => members.find((m) => m.id === id);

    expect(find(owner.snapshot.participants, agyOfficial.participantId)?.quotaRefresh).toBe(
      "ready",
    );
    expect(find(owner.snapshot.participants, codexManaged.participantId)?.quotaRefresh).toBe(
      "ready",
    );
    expect(find(owner.snapshot.participants, grokManaged.participantId)?.quotaRefresh).toBe(
      "ready",
    );
    expect(find(owner.snapshot.participants, agyApi.participantId)?.quotaRefresh).toBeUndefined();
    expect(
      find(owner.snapshot.participants, claudeManaged.participantId)?.quotaRefresh,
    ).toBeUndefined();
    expect(
      find(owner.snapshot.participants, copilotManaged.participantId)?.quotaRefresh,
    ).toBeUndefined();
    expect(
      find(owner.snapshot.participants, manualCodex.snapshot.self.id)?.quotaRefresh,
    ).toBeUndefined();

    // 访客和跨房间请求必须被拒绝
    const invite = await server1.api("POST", "/api/rooms/general/invites", {
      expiresInMinutes: 60,
    });
    expect(invite.status).toBe(201);
    const redeemed = await server1.api(
      "POST",
      "/api/invites/redeem",
      { token: invite.body.token, username: "visitor" },
      {},
    );
    expect(redeemed.status).toBe(200);
    const guest = await server1.join("visitor", "human", redeemed.body.token as string);
    expect(
      find(guest.snapshot.participants, agyOfficial.participantId)?.quotaRefresh,
    ).toBeUndefined();
    guest.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    const otherRoomOwner = await server1.join("rd-other", "human", "join-token", "other");
    otherRoomOwner.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    await new Promise((r) => setTimeout(r, 40));
    expect(readQuota).not.toHaveBeenCalled();

    // 房主点击刷新离线 agy（并验证 loading 期间重复点击去重）
    const gate = deferred<QuotaWindow[] | undefined>();
    nextRead = gate.promise;
    owner.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    const loading = await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agyOfficial.participantId &&
        e.participant.quotaRefresh === "loading",
    );
    expect(loading.type).toBe("presence.changed");
    owner.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    expect(readQuota).toHaveBeenCalledTimes(1);
    expect(readQuota).toHaveBeenLastCalledWith(
      "agy",
      expect.objectContaining({ profileId: "official" }),
    );

    gate.resolve(agyQuota);
    const ready = await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agyOfficial.participantId &&
        e.participant.quotaRefresh === "ready",
    );
    expect(ready).toMatchObject({
      participant: {
        id: agyOfficial.participantId,
        status: "offline",
        quota: agyQuota,
        quotaRefresh: "ready",
      },
    });
    expect(
      guest.peer.events.some(
        (e: ServerEvent) =>
          e.type === "presence.changed" &&
          (e.participant.quota || e.participant.lastQuota || e.participant.quotaRefresh),
      ),
    ).toBe(false);

    // 失败时保留旧读数且置为 failed
    nextRead = Promise.resolve(undefined);
    owner.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    const failed = await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agyOfficial.participantId &&
        e.participant.quotaRefresh === "failed",
    );
    expect(failed).toMatchObject({
      participant: {
        id: agyOfficial.participantId,
        quota: agyQuota,
        quotaRefresh: "failed",
      },
    });

    // 竞态防护：离线直查途中 Agent 上线，迟到离线结果必须被丢弃
    const raceGate = deferred<QuotaWindow[] | undefined>();
    nextRead = raceGate.promise;
    owner.peer.send({ type: "quota.refresh", agentId: grokManaged.participantId });
    await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === grokManaged.participantId &&
        e.participant.quotaRefresh === "loading",
    );
    const grokOnline = await server1.join("grok-off", "agent", "join-token", "general", {
      provider: "grok",
      features: ["quota-refresh"],
    });
    raceGate.resolve(grokQuota);
    await new Promise((r) => setTimeout(r, 40));
    const afterRace = await server1.join("rd-check", "human");
    expect(find(afterRace.snapshot.participants, grokManaged.participantId)?.quota).toBeUndefined();
    expect(
      find(afterRace.snapshot.participants, grokManaged.participantId)?.lastQuota,
    ).toBeUndefined();
    grokOnline.peer.socket.close();
    await grokOnline.peer.waitClosed();

    // 离线切换 agy 到 API 配置时立即清除持久化额度与离线直查入口
    const switchGate = deferred<QuotaWindow[] | undefined>();
    nextRead = switchGate.promise;
    owner.peer.send({ type: "quota.refresh", agentId: agyOfficial.participantId });
    await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agyOfficial.participantId &&
        e.participant.quotaRefresh === "loading",
    );
    const switchedToApi = await server1.api(
      "PUT",
      `/api/local/agents/${agyOfficial.localId}/settings`,
      { profileId: apiProfileId },
    );
    expect(switchedToApi.status).toBe(200);
    switchGate.resolve(agyQuota);
    await new Promise((r) => setTimeout(r, 40));
    const afterSwitch = await server1.join("rd-after-switch", "human");
    const switchedMember = find(afterSwitch.snapshot.participants, agyOfficial.participantId);
    expect(switchedMember?.quota).toBeUndefined();
    expect(switchedMember?.lastQuota).toBeUndefined();
    expect(switchedMember?.quotaRefresh).toBeUndefined();

    // 先刷新离线 codex 落盘，并验证通过删除房间接口也会清理对应持久化额度
    const codexQuota: QuotaWindow[] = [{ kind: "primary", minutes: 300, remaining: 55, at }];
    nextRead = Promise.resolve(codexQuota);
    owner.peer.send({ type: "quota.refresh", agentId: codexManaged.participantId });
    await owner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === codexManaged.participantId &&
        e.participant.quota?.[0]?.remaining === 55,
    );

    const createdRoom = await server1.api("POST", "/api/rooms", { id: "temp-del-room" });
    expect(createdRoom.status).toBe(201);
    const tempOwner = await server1.join("rd-del", "human", "join-token", "temp-del-room");
    const tempAgent = await server1.join("temp-bot", "agent", "join-token", "temp-del-room", {
      provider: "codex",
    });
    tempAgent.peer.send({ type: "agent.quota", quota: codexQuota });
    await tempOwner.peer.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.username === "temp-bot" &&
        e.participant.quota?.[0]?.remaining === 55,
    );
    const delRes = await server1.api("POST", "/api/local/rooms/temp-del-room/delete", {
      username: "rd-del",
      confirmName: "temp-del-room",
    });
    expect(delRes.status).toBe(200);
    const afterDelDb = new HiveDatabase(dbPath);
    expect(afterDelDb.getParticipantQuota(tempAgent.snapshot.self.id)).toBeUndefined();
    afterDelDb.close();

    for (const p of peers.splice(0)) p.socket.close();
    await server1.app.close();
    apps.pop();

    const sandboxReadQuota = vi.fn<OfflineQuotaReader>(async () => codexQuota);
    const sandboxServer = await boot(dbPath, {
      sandbox: true,
      localAgents: {
        cli: { command: "node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:0",
        spawn: spawner.spawn,
        readQuota: sandboxReadQuota,
        home: () => dir,
      },
    });
    const sandboxOwner = await sandboxServer.join("rd", "human");
    const codexInSandbox = find(sandboxOwner.snapshot.participants, codexManaged.participantId);
    // 持久化历史读数正常回显为 lastQuota，但沙箱绝不开放离线直查
    expect(codexInSandbox?.lastQuota).toEqual(codexQuota);
    expect(codexInSandbox?.quota).toBeUndefined();
    expect(codexInSandbox?.quotaRefresh).toBeUndefined();
    sandboxOwner.peer.send({ type: "quota.refresh", agentId: codexManaged.participantId });
    await new Promise((r) => setTimeout(r, 40));
    expect(sandboxReadQuota).not.toHaveBeenCalled();
  });
});

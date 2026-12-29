import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureClass } from "@superhive/protocol";
import { buildApp, type BuildAppOptions } from "./app.js";
import { readCliEffort } from "./cli-effort.js";
import { SecretBox } from "./im/secret-box.js";
import { RuntimeCredentialStore } from "./runtime-credentials.js";
import { RuntimeProfileStore } from "./runtime-profiles.js";
import { HiveDatabase } from "./database.js";
import { Peer } from "./test-peer.js";
import {
  checkCwd,
  claudeApiKeyEnv,
  cliOption,
  defaultProbe,
  defaultSpawnAgent,
  joinArgumentName,
  LocalAgentSupervisor,
  PROVIDER_COMMANDS,
  type ChildHandle,
  type LocalAgentSupervisorOptions,
  type SpawnAgent,
} from "./local-agents.js";
import { BeeStatusProbe } from "./bee-config.js";
import { PublicUrlSetting, publicUrlOptions } from "./public-url-setting.js";

class FakeChild implements ChildHandle {
  readonly pid: number;
  readonly signals: NodeJS.Signals[] = [];
  private outputListeners: Array<(chunk: string) => void> = [];
  private exitListeners: Array<(code: number | null, error?: Error) => void> = [];
  exited = false;

  constructor(
    pid: number,
    readonly command: string,
    readonly args: string[],
    readonly env: Record<string, string>,
    /** 收到 SIGTERM 时是否立即退出；false 模拟卡死的进程 */
    private readonly exitOnTerm = true,
  ) {
    this.pid = pid;
  }
  onOutput(listener: (chunk: string) => void) {
    this.outputListeners.push(listener);
  }
  onExit(listener: (code: number | null, error?: Error) => void) {
    this.exitListeners.push(listener);
  }
  released = false;
  release() {
    this.released = true;
  }
  kill(signal: NodeJS.Signals) {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.exitOnTerm) this.exit(signal === "SIGKILL" ? null : 0);
  }
  print(text: string) {
    for (const listener of this.outputListeners) listener(text);
  }
  exit(code: number | null, error?: Error) {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener(code, error);
  }
}

function fakeSpawner(options: { exitOnTerm?: boolean } = {}) {
  const children: FakeChild[] = [];
  const spawn = vi.fn<SpawnAgent>((command, args, spawnOptions) => {
    const child = new FakeChild(
      1000 + children.length,
      command,
      args,
      spawnOptions.env,
      options.exitOnTerm ?? true,
    );
    children.push(child);
    return child;
  });
  return { spawn, children };
}

/** 手动推进的定时器，测试决定何时触发 */
function manualTimers() {
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    setTimer: (callback: () => void, ms: number) => {
      const timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    fireNext(ms?: number) {
      const timer = timers.find(
        (candidate) => !candidate.cancelled && (ms === undefined || candidate.ms === ms),
      );
      if (!timer) throw new Error("no pending timer");
      timer.cancelled = true;
      timer.callback();
      return timer.ms;
    },
  };
}

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async (command: string) =>
  command === "opencode"
    ? { installed: true, version: "1.19.4" }
    : { installed: false, version: null };

describe("CLI arguments for the desktop app on Windows", () => {
  it("passes every string option as one --key=value argument", () => {
    expect(cliOption("server", "http://127.0.0.1:8787")).toBe("--server=http://127.0.0.1:8787");
    expect(cliOption("cwd", "C:\\Users\\a b")).toBe("--cwd=C:\\Users\\a b");
  });

  it("reads the agent name from both new and old join command lines", () => {
    expect(joinArgumentName(["cli.js", "join", "--server=http://x", "--name=rd-a"])).toBe("rd-a");
    expect(joinArgumentName(["cli.js", "join", "--server", "http://x", "--name", "rd-b"])).toBe(
      "rd-b",
    );
    expect(joinArgumentName(["cli.js", "join"])).toBeUndefined();
  });
});

describe("local agent routes", () => {
  let closeApp: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
  });

  async function setup(
    extra: Partial<LocalAgentSupervisorOptions> & {
      publicUrl?: string | (() => string);
      networkProxy?: BuildAppOptions["networkProxy"];
      launcherToken?: string;
      runtimeCredentials?: RuntimeCredentialStore;
    } = {},
  ) {
    const spawner = fakeSpawner();
    const { publicUrl, networkProxy, launcherToken, runtimeCredentials, ...agentOptions } = extra;
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      ...(publicUrl ? { publicUrl } : {}),
      ...(networkProxy !== undefined ? { networkProxy } : {}),
      ...(launcherToken ? { launcherToken } : {}),
      ...(runtimeCredentials
        ? {
            runtimeCredentials,
            openTerminal: vi.fn(async () => undefined),
            runtimeProfileOptions: { platform: "linux" as const, keychainHas: async () => false },
          }
        : {}),
      localAgents: {
        cli,
        serverUrl: "http://127.0.0.1:8787",
        spawn: spawner.spawn,
        probe,
        // 不读这台机器上真实的 CLI 配置
        readCliEffort: () => undefined,
        ...agentOptions,
      },
    });
    closeApp = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      enabled: boolean;
      ownerToken?: string;
    };
    const owner = { "x-hive-owner": session.ownerToken ?? "" };
    return { app, spawner, session, owner };
  }

  async function profileFixture() {
    const home = mkdtempSync(path.join(tmpdir(), "hive-routing-"));
    const runtimeCredentials = new RuntimeCredentialStore({
      home,
      env: {},
      claudeManagedSettings: path.join(home, "managed-settings.json"),
    });
    const listModels = vi.fn(
      async (_provider: string, options: { cwd?: string; profileId?: string }) => ({
        source: "runtime" as const,
        models: [{ id: path.basename(options.cwd ?? "default") }],
        efforts: [],
      }),
    );
    const { app, owner, spawner } = await setup({
      runtimeCredentials,
      home: () => home,
      listModels,
      findStrays: async () => [],
      settingsDir: path.join(home, "agents"),
    });
    const close = closeApp;
    closeApp = async () => {
      await close?.();
      rmSync(home, { recursive: true, force: true });
    };
    const call = (
      url: string,
      method: "PUT" | "GET" | "POST" | "DELETE",
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        url: "/api/local/" + url,
        headers: owner,
        method,
        ...(payload ? { payload } : {}),
      });
    const profiles = "runtime-config/claude/profiles";
    const setDefault = (profileId: string) => call(profiles + "/default", "POST", { profileId });
    const company = (
      await call(profiles, "POST", {
        name: "Company",
        baseUrl: "https://gateway.example",
        apiKey: "example-company",
      })
    ).json().profiles.profiles[0].id as string;
    const create = async (name: string, profileId: string, cwd?: string) => {
      const count = spawner.children.length;
      const res = await call("agents", "POST", {
        provider: "claude",
        name,
        profileId,
        access: cwd ? "workspace" : "read-only",
        ...(cwd ? { cwd } : {}),
        model: "company-only",
      });
      expect(res.statusCode).toBe(201);
      await vi.waitFor(() => expect(spawner.children).toHaveLength(count + 1));
      return "agents/" + String(res.json().agent.id);
    };
    return { home, app, spawner, listModels, call, setDefault, company, profiles, create };
  }

  it("checks explicit Gemini models in the member workspace and invalidates updated project policy", async () => {
    const { home, call, listModels } = await profileFixture();
    const dir = path.join(home, "workspace");
    mkdirSync(dir);
    const created = await call("agents", "POST", {
      name: "gem",
      provider: "gemini",
      access: "workspace",
      cwd: dir,
      profileId: "official",
    });
    expect(created.statusCode).toBe(201);
    const preview = (cwd: string) =>
      call("launch-models", "POST", { provider: "gemini", profileId: "official", cwd });
    expect((await preview(home)).statusCode).toBe(200);
    expect((await preview(dir)).statusCode).toBe(200);
    const models = () => call("agents/" + created.json().agent.id + "/models", "GET");
    await models();
    expect(listModels).toHaveBeenCalledTimes(2);
    expect(listModels).toHaveBeenLastCalledWith("gemini", {
      profileId: "official",
      cwd: realpathSync(dir),
    });
    mkdirSync(path.join(dir, ".gemini"));
    writeFileSync(path.join(dir, ".gemini", "settings.json"), "{}");
    await models();
    expect(listModels).toHaveBeenCalledTimes(3);
    await preview(home);
    expect(listModels).toHaveBeenCalledTimes(3);
  });

  it.each(["agy", "gemini"] as const)(
    "keeps %s profiles out of CLI settings and other model sources",
    async (provider) => {
      const { call, spawner, company, listModels, home } = await profileFixture();
      const url = "runtime-config/" + provider + "/profiles";
      const key = "example-synthetic-123456789";
      const input = { name: "gateway", baseUrl: "https://api.example/path", apiKey: key };
      const added = await call(url, "POST", input);
      expect(added.statusCode).toBe(200);
      expect(added.body).not.toContain(key);
      const profileId = added.json().profiles.profiles[0].id as string;
      const other = provider === "agy" ? "gemini" : "agy";
      expect(
        (await call("runtime-config/" + other + "/profiles", "GET")).json().profiles.profiles,
      ).toHaveLength(0);
      expect((await call(url + "/switch", "POST", { profileId })).statusCode).toBe(400);
      expect(
        (await call(url, "POST", { ...input, baseUrl: "https://u:p@api.example/" })).statusCode,
      ).toBe(400);
      expect((await call(url, "POST", { name: "copy", fromCurrent: true })).statusCode).toBe(400);
      for (const [runtime, id] of [
        [other, profileId],
        [provider, company],
        [provider, "default"],
      ]) {
        expect(
          (await call("launch-models", "POST", { provider: runtime, profileId: id })).statusCode,
        ).toBeGreaterThanOrEqual(400);
      }
      const base = { provider, access: "read-only" };
      const created = await call("agents", "POST", {
        ...base,
        name: "api",
        profileId,
        model: "fixed-id",
        hiveTools: "compact",
      });
      expect(created.statusCode).toBe(201);
      expect(created.body).not.toContain(key);
      const id = "agents/" + String(created.json().agent.id);
      await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
      const child = spawner.children[0]!;
      expect(child.env).toMatchObject({
        GEMINI_API_KEY: key,
        GOOGLE_GEMINI_BASE_URL: input.baseUrl,
      });
      expect(child.args).toContain("--google-profile=" + provider + ":" + profileId + ":compact");
      expect(child.args.join(" ")).not.toContain(key);
      expect((await call(url + "/" + profileId, "DELETE")).statusCode).toBe(409);
      for (const source of [profileId, "official", "cli", profileId, "official"]) {
        expect(
          (await call("launch-models", "POST", { provider, profileId: source })).statusCode,
        ).toBe(200);
      }
      expect(listModels).toHaveBeenCalledTimes(3);
      expect(listModels.mock.calls.map(([, ctx]) => ctx.profileId)).toEqual([
        profileId,
        "official",
        undefined,
      ]);
      await call(url + "/" + profileId, "PUT", { name: "new name" });
      expect(child.signals).toHaveLength(0);
      const rotated = await call(url + "/" + profileId, "PUT", { apiKey: "second-synthetic-key" });
      expect(rotated.statusCode).toBe(200);
      await vi.waitFor(() => expect(spawner.children).toHaveLength(2));
      const replacement = spawner.children[1]!;
      expect(replacement.env.GEMINI_API_KEY).toBe("second-synthetic-key");
      expect(replacement.args.join(" ")).toContain(provider + ":" + profileId + ".");
      await call(id + "/models", "GET");
      expect(listModels).toHaveBeenCalledTimes(4);
      const save = (revision?: string) =>
        call(id + "/settings", "PUT", { model: "gateway-model", profileRevision: revision });
      const rejected = async (revision?: string) => {
        const response = await save(revision);
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe("RUNTIME_PROFILE_CHANGED");
        expect(
          JSON.parse(
            readFileSync(path.join(home, "agents", created.json().agent.id + ".json"), "utf8"),
          ).model,
        ).toBeUndefined();
      };
      await rejected(created.json().agent.profileRevision);
      await rejected();
      const revision = (await call("agents", "GET"))
        .json()
        .agents.find((a: { name: string }) => a.name === "api").profileRevision;
      expect(revision).not.toBe(created.json().agent.profileRevision);
      expect((await save(revision)).statusCode).toBe(200);
      const switched = await call(id + "/settings", "PUT", {
        profileId: "official",
        hiveTools: "full",
      });
      expect(switched.statusCode).toBe(200);
      expect(switched.json().agent).toMatchObject({
        model: null,
        profileId: "official",
        hiveTools: "full",
      });
      await vi.waitFor(() => expect(spawner.children).toHaveLength(3));
      await rejected(revision);
      await rejected();
      expect(spawner.children[2]!.args).toContain("--google-profile=" + provider + ":official");
      expect(spawner.children[2]!.env).not.toHaveProperty("GEMINI_API_KEY");
      expect((await call(url + "/" + profileId, "DELETE")).statusCode).toBe(200);
      const legacy = await call("agents", "POST", { ...base, name: "legacy" });
      expect(legacy.json().agent).toMatchObject({ profileId: "cli", hiveTools: "full" });
      await vi.waitFor(() => expect(spawner.children).toHaveLength(4));
      expect(spawner.children[3]!.args.join(" ")).not.toContain("google-profile");
    },
  );

  it.each(["settings.json", "settings.local.json"])(
    "rejects the entire default change on a conflict in %s",
    async (file) => {
      const { home, spawner, call, create, company, setDefault, profiles } = await profileFixture();
      const folder = path.join(home, "project");
      mkdirSync(path.join(folder, ".claude"), { recursive: true });
      writeFileSync(
        path.join(folder, ".claude", file),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://project.example" } }),
      );
      await create("clean", "default");
      const blocked = await create("blocked", "default", folder);
      await create("pinned", "cli", folder);
      const res = await setDefault(company);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain("blocked");
      expect(res.json().error).not.toContain("pinned");
      expect((await call(profiles, "GET")).json().profiles.hiveDefault).toBe("cli");
      expect(spawner.children).toHaveLength(3);
      expect(spawner.children.every((c) => !c.signals.length)).toBe(true);
      await call(blocked + "/stop", "POST");
      expect((await setDefault(company)).statusCode).toBe(409);
      await call(blocked + "/settings", "PUT", { profileId: "cli" });
      expect((await setDefault(company)).statusCode).toBe(200);
      await vi.waitFor(() => expect(spawner.children).toHaveLength(4));
      expect(spawner.children[2]!.signals).toEqual([]);
    },
  );

  it("leaves a running gateway unchanged if the replacement cannot launch", async () => {
    const { call, profiles, company, create, spawner } = await profileFixture();
    await create("pinned", company);
    const bad = await call(profiles + "/" + company, "PUT", {
      name: "Invalid",
      baseUrl: "https://gateway.example/?unsupported",
    });
    expect(bad.statusCode).toBe(400);
    expect((await call(profiles, "GET")).json().profiles.profiles[0].name).toBe("Company");
    expect(spawner.children[0]!.signals).toEqual([]);
    const saved = await call(profiles + "/" + company, "PUT", { claudeAuth: "api-key" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().profiles.profiles[0].claudeAuth).toBe("api-key");
    await vi.waitFor(() =>
      expect(spawner.children[1]?.env.ANTHROPIC_API_KEY).toBe("example-company"),
    );
    expect(spawner.children[1]!.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });

  it("validates direct and inherited subscription access before saving or creating an agent", async () => {
    const { home, call, create, company, setDefault, spawner } = await profileFixture();
    const id = await create("company", company);
    expect((await setDefault("official")).statusCode).toBe(409);
    const state = path.join(home, ".claude.json");
    writeFileSync(state, JSON.stringify({ oauthAccount: {} }));
    expect((await setDefault("official")).statusCode).toBe(200);
    writeFileSync(state, "{}");
    for (const profileId of ["default", "official"]) {
      expect((await call(id + "/settings", "PUT", { profileId })).statusCode).toBe(409);
      expect(
        (
          await call("agents", "POST", {
            name: "new",
            provider: "claude",
            access: "read-only",
            profileId,
          })
        ).statusCode,
      ).toBe(409);
    }
    expect(
      (await call("agents", "POST", { name: "new", provider: "claude", access: "read-only" }))
        .statusCode,
    ).toBe(409);
    expect(spawner.children).toHaveLength(1);
    expect(spawner.children[0]!.signals).toEqual([]);
  });

  it("uses the same project model list for a terminal preview and a created agent", async () => {
    const { home, call, create, listModels } = await profileFixture();
    for (const name of ["project-a", "project-b"]) {
      const cwd = path.join(home, name);
      mkdirSync(cwd);
      const preview = await call("launch-models", "POST", {
        provider: "claude",
        profileId: "default",
        cwd,
      });
      const id = await create(name, "cli", cwd);
      expect(preview.json().models[0].id).toBe(name);
      expect((await call(id + "/models", "GET")).json().models).toEqual(preview.json().models);
    }
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it.each(["default", "fixed"])(
    "keeps the old %s session and a late disconnect out of the next profile",
    async (binding) => {
      const { app, spawner, call, create, company, setDefault, home } = await profileFixture();
      await setDefault(company);
      const id = await create("worker", binding === "default" ? "default" : company);
      await app.listen({ host: "127.0.0.1", port: 0 });
      const url =
        "ws://127.0.0.1:" + String((app.server.address() as { port: number }).port) + "/ws";
      const join = async (username: string, participantType: "human" | "agent") => {
        const peer = await Peer.connect(url);
        peer.send({
          type: "participant.join",
          username,
          participantType,
          roomId: "general",
          token: "join-token",
          ...(participantType === "agent" ? { provider: "claude" } : {}),
        });
        await peer.next((e) => e.type === "room.snapshot");
        return peer;
      };
      const viewer = await join("viewer", "human");
      const old = await join("worker", "agent");
      const report = (peer: Peer, remaining: number) => {
        peer.send({ type: "agent.session", sessionId: "sess-" + String(remaining), cwd: home });
        peer.send({
          type: "agent.quota",
          quota: [{ kind: "primary", minutes: 300, remaining, at: new Date().toISOString() }],
        });
      };
      const resume = async () => (await call(id + "/session?roomId=general", "GET")).json();
      report(old, 13);
      await viewer.next(
        (e) => e.type === "presence.changed" && e.participant.quota?.[0]?.remaining === 13,
      );
      expect((await call(id + "/stop", "POST")).json().agent.status).toBe("stopped");
      const switched =
        binding === "default"
          ? await setDefault("cli")
          : await call(id + "/settings", "PUT", { profileId: "cli" });
      expect(switched.statusCode).toBe(200);
      expect(await resume()).toMatchObject({ available: false });
      expect((await call(id + "/terminal", "POST", { roomId: "general" })).json().code).toBe(
        "SESSION_UNAVAILABLE",
      );
      await call(id + "/start", "POST");
      await vi.waitFor(() => expect(spawner.children).toHaveLength(2));
      const file = spawner.children[1]!.args.find((a) => a.startsWith("--agent-settings="))!.slice(
        "--agent-settings=".length,
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("model");
      report(old, 17);
      old.socket.close();
      const offline = await viewer.next(
        (e) =>
          e.type === "presence.changed" &&
          e.participant.username === "worker" &&
          e.participant.status === "offline",
      );
      expect(offline).not.toHaveProperty("participant.lastQuota");
      expect(await resume()).toMatchObject({ available: false });
      const fresh = await join("worker", "agent");
      report(fresh, 42);
      await viewer.next(
        (e) => e.type === "presence.changed" && e.participant.quota?.[0]?.remaining === 42,
      );
      expect(await resume()).toMatchObject({
        available: true,
        command: expect.stringContaining("sess-42"),
      });
      fresh.socket.close();
      viewer.socket.close();
    },
  );

  it("builds the QR link from the current network address, not the one at startup", async () => {
    // 启动时连着手机热点，之后换到了 Wi-Fi
    let address = "172.20.10.6";
    const { app, owner } = await setup({ publicUrl: () => `http://${address}:8787` });
    const pair = async () =>
      new URL(
        (
          await app.inject({
            method: "POST",
            url: "/api/local/owner-devices/pair",
            headers: owner,
            payload: { origin: "http://localhost:5188" },
          })
        ).json().url as string,
      ).host;
    expect(await pair()).toBe("172.20.10.6:8787");
    address = "192.168.1.110";
    expect(await pair()).toBe("192.168.1.110:8787");
  });

  it("logs the owner in on another device with a one-time QR ticket, without handing out the join token", async () => {
    const { app, owner } = await setup({ publicUrl: "http://10.0.0.8:8787" });
    const remote = { remoteAddress: "10.0.0.20" };
    // 页面开在 localhost 上：二维码里换成服务公布的地址
    const pair = (
      await app.inject({
        method: "POST",
        url: "/api/local/owner-devices/pair",
        headers: owner,
        payload: { origin: "http://localhost:5188" },
      })
    ).json() as { url: string; qrDataUrl: string };
    expect(pair.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    const ticket = new URL(pair.url).searchParams.get("login")!;
    expect(ticket).toMatch(/^hop_/);
    // 别的电脑上没登录：不是房主
    expect((await app.inject({ method: "GET", url: "/api/access", ...remote })).json()).toEqual({
      role: "none",
      reason: "no_invite",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/owner-login",
      payload: { ticket, deviceName: "iPhone · Safari" },
      ...remote,
    });
    const { token } = login.json() as { token: string };
    expect(token).toMatch(/^hod_/);
    // 票只能用一次
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/owner-login",
          payload: { ticket, deviceName: "again" },
          ...remote,
        })
      ).statusCode,
    ).toBe(401);
    const auth = { authorization: `Bearer ${token}` };
    // 是房主，但拿到的是自己的设备令牌，不是总令牌
    expect(
      (await app.inject({ method: "GET", url: "/api/access", headers: auth, ...remote })).json(),
    ).toEqual({ role: "owner", joinToken: token });
    const meta = (
      await app.inject({ method: "GET", url: "/api/meta", headers: auth, ...remote })
    ).json() as Record<string, unknown>;
    expect(meta.joinToken).toBe(token);
    expect(JSON.stringify(meta)).not.toContain("join-token");
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", headers: auth, ...remote })).statusCode,
    ).toBe(200);
    // 本机列出设备、退出登录后令牌失效
    const devices = (
      await app.inject({ method: "GET", url: "/api/local/owner-devices", headers: owner })
    ).json() as { devices: Array<{ id: string; name: string }> };
    expect(devices.devices.map((device) => device.name)).toEqual(["iPhone · Safari"]);
    await app.inject({
      method: "DELETE",
      url: `/api/local/owner-devices/${devices.devices[0]!.id}`,
      headers: owner,
    });
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", headers: auth, ...remote })).statusCode,
    ).toBe(401);
    // 总令牌只给本机房主
    expect(
      (await app.inject({ method: "GET", url: "/api/local/owner-token", headers: owner })).json(),
    ).toEqual({ token: "join-token" });
    expect(
      (await app.inject({ method: "GET", url: "/api/local/owner-token", ...remote })).statusCode,
    ).toBe(403);
  });

  it("lets a logged-in owner device manage the host right away, like the local owner", async () => {
    const { app, owner, spawner } = await setup();
    const remote = { remoteAddress: "10.0.0.20" };
    const pair = (
      await app.inject({
        method: "POST",
        url: "/api/local/owner-devices/pair",
        headers: owner,
        payload: { origin: "http://10.0.0.8:8787" },
      })
    ).json() as { url: string };
    const ticket = new URL(pair.url).searchParams.get("login")!;
    const { token } = (
      await app.inject({
        method: "POST",
        url: "/api/owner-login",
        payload: { ticket, deviceName: "iPad" },
        ...remote,
      })
    ).json() as { token: string };
    const device = { authorization: `Bearer ${token}` };
    const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, extra = {}) =>
      app.inject({ method, url, headers: device, ...remote, ...extra });

    // 设备模式：不下发进程凭证，也没有「申请管理权」这一步
    const session = (await call("GET", "/api/local/session")).json();
    expect(session).toEqual({
      enabled: true,
      mode: "device",
      deviceId: expect.any(String),
      hostLabel: expect.any(String),
      hostPlatform: process.platform,
    });
    expect(JSON.stringify(session)).not.toContain(owner["x-hive-owner"]);

    // 查看、凭据类（总令牌、登录二维码、慢操作）都和本机一样直接可用
    expect((await call("GET", "/api/local/agents")).statusCode).toBe(200);
    expect((await call("GET", "/api/local/directories")).statusCode).toBe(200);
    expect((await call("GET", "/api/local/owner-devices")).statusCode).toBe(200);
    expect((await call("GET", "/api/local/owner-token")).json()).toEqual({ token: "join-token" });
    expect((await call("POST", "/api/local/owner-devices/pair")).statusCode).toBe(200);
    expect((await call("GET", "/api/local/slow-ops")).statusCode).toBe(200);
    // 申请、批准的接口都没有了
    expect((await call("POST", "/api/local/manage-request")).statusCode).toBe(404);
    expect((await call("GET", "/api/local/approvals")).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: "/api/local/host-approvers", headers: owner }))
        .statusCode,
    ).toBe(404);
    // 只有会在那台电脑屏幕上开窗口的只限本机
    expect(
      (
        await call("POST", "/api/local/rooms/general/workspace/reveal", {
          payload: { path: "a.txt" },
        })
      ).json().code,
    ).toBe("LOCAL_ONLY");

    // 房主设备也不能触发、读取或取消本机登录。
    for (const [method, path] of [
      ["GET", "claude/login-session"],
      ["POST", "claude/login-session"],
      ["DELETE", "claude/login-session"],
      ["POST", "codex/login"],
      ["GET", "codex/login-recovery/any"],
    ] as const) {
      const response = await call(method, `/api/local/runtime-config/${path}`);
      expect(response.json().code).toBe("LOCAL_ONLY");
    }

    // 直接能启动 Agent、清空房间，完全权限也不用逐次批准
    const directory = mkdtempSync(path.join(tmpdir(), "hive-device-"));
    const workspace = { provider: "omp", name: "rd-omp", access: "workspace", cwd: directory };
    expect(
      (
        await call("POST", "/api/local/rooms/general/clear", { payload: { username: "absent" } })
      ).json().code,
    ).toBe("NOT_A_MEMBER");
    expect((await call("POST", "/api/local/agents", { payload: workspace })).statusCode).toBe(201);
    const full = { provider: "omp", name: "rd-full", access: "full", cwd: directory };
    const created = await call("POST", "/api/local/agents", { payload: full });
    expect(created.statusCode).toBe(201);
    expect(spawner.spawn).toHaveBeenCalled();
    const fullId = (created.json().agent as { id: string }).id;
    expect((await call("POST", `/api/local/agents/${fullId}/restart`)).statusCode).toBe(200);
    expect(
      (
        await call("PUT", `/api/local/agents/${fullId}/settings`, {
          payload: { access: "workspace", cwd: directory },
        })
      ).json(),
    ).toMatchObject({ agent: { access: "workspace" } });

    // 总令牌、远程地址上的本机凭证都不行
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/agents",
          headers: { authorization: "Bearer join-token" },
          ...remote,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/agents",
          headers: { ...device, "x-hive-owner": "guess" },
          ...remote,
        })
      ).statusCode,
    ).toBe(403);

    // 退出后立即失效
    await call("DELETE", `/api/local/owner-devices/${session.deviceId}`);
    expect((await call("GET", "/api/local/agents")).json().code).toBe("DEVICE_SESSION_INVALID");
    expect((await call("GET", "/api/local/session")).json().enabled).toBe(false);
    // 失效的设备令牌不能退回去按本机身份放行：本机请求带着它也拿不到本机凭证
    const stale = await app.inject({ method: "GET", url: "/api/local/session", headers: device });
    expect(stale.json()).toMatchObject({ enabled: false });
    expect(JSON.stringify(stale.json())).not.toContain(owner["x-hive-owner"]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/agents",
          headers: { ...device, ...owner },
        })
      ).json().code,
    ).toBe("DEVICE_SESSION_INVALID");
  });

  it("drops an owner device's WebSocket once its session expires, like HTTP", async () => {
    let now = Date.now();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      now: () => now,
      accessSweepMs: 30,
      localAgents: { cli, serverUrl: "http://127.0.0.1:8787", spawn: fakeSpawner().spawn, probe },
    });
    closeApp = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const { ownerToken } = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json();
    const pair = (
      await app.inject({
        method: "POST",
        url: "/api/local/owner-devices/pair",
        headers: { "x-hive-owner": ownerToken },
        payload: { origin: "http://10.0.0.8:8787" },
      })
    ).json() as { url: string };
    const { token } = (
      await app.inject({
        method: "POST",
        url: "/api/owner-login",
        payload: { ticket: new URL(pair.url).searchParams.get("login"), deviceName: "iPad" },
        remoteAddress: "10.0.0.20",
      })
    ).json() as { token: string };
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const { default: WebSocket } = await import("ws");
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const events: Array<{ type: string; code?: string }> = [];
    socket.on("message", (raw) => events.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(
      JSON.stringify({
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: "general",
        token,
      }),
    );
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "room.snapshot")).toBe(true),
    );
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    now += 31 * 24 * 60 * 60_000;
    expect(await closed).toBe(4401);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "SESSION_REVOKED" });
  });

  it("hands the owner token only to requests from this machine", async () => {
    const { app, session } = await setup();
    expect(session.enabled).toBe(true);
    expect(session.ownerToken).toMatch(/^[0-9a-f]{64}$/);

    const proxied = await app.inject({
      method: "GET",
      url: "/api/local/session",
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(proxied.json()).toEqual({
      enabled: false,
      reason: "经过代理转发的请求不能使用本机 Agent",
      reasonText: { key: "error.local.proxied" },
    });
    const remote = await app.inject({
      method: "GET",
      url: "/api/local/session",
      remoteAddress: "203.0.113.5",
    });
    expect(remote.json()).toMatchObject({ enabled: false });
  });

  it("tells the desktop app what stopping this server would cut off (running local agents, IM, joined agents, other devices, schedules)", async () => {
    const { app, owner } = await setup();
    const impact = () =>
      app.inject({ method: "GET", url: "/api/local/stop-impact", headers: owner });
    const none = { imConnections: 0, otherAgents: 0, remoteDevices: 0, schedules: 0 };
    expect((await impact()).json()).toEqual({ localAgents: 0, ...none });
    const directory = mkdtempSync(path.join(tmpdir(), "hive-impact-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "omp", name: "rd-impact", access: "workspace", cwd: directory },
    });
    expect(created.statusCode).toBe(201);
    expect((await impact()).json()).toEqual({ localAgents: 1, ...none });
    // 不是房主不给看
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/stop-impact",
          remoteAddress: "10.0.0.9",
        })
      ).statusCode,
    ).toBe(403);
  });

  it("is disabled when the server was started without local agents", async () => {
    const app = await buildApp({ databasePath: ":memory:", staticDir: "/definitely-not-present" });
    closeApp = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    // 无本机凭证时不给 ownerToken
    expect((await app.inject({ method: "GET", url: "/api/local/session" })).json()).toEqual({
      enabled: false,
      reason: "本机 Agent 已在服务端关闭。",
      reasonText: { key: "error.localAgent.disabled" },
    });
    // 本机来的房主照样拿到凭证：消息保留、数据占用这些不用本机 Agent 的房主操作还能用（见 room-retention-routes.test.ts）
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/session",
          headers: { "x-hive-owner": localSecret },
        })
      ).json(),
    ).toEqual({
      enabled: false,
      reason: "本机 Agent 已在服务端关闭。",
      reasonText: { key: "error.localAgent.disabled" },
      owner: { mode: "local", ownerToken: expect.any(String), hostLabel: expect.any(String) },
    });
    // 不是本机来的：不给凭证
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/session",
          remoteAddress: "203.0.113.5",
        })
      ).json(),
    ).toEqual({
      enabled: false,
      reason: "本机 Agent 已在服务端关闭。",
      reasonText: { key: "error.localAgent.disabled" },
    });
    expect((await app.inject({ method: "GET", url: "/api/local/agents" })).statusCode).toBe(404);
  });

  it("allows owner-devices, owner-password, owner-token, and public-url without local agents, while rejecting non-owners and keeping agent routes 404", async () => {
    const publicUrlDir = mkdtempSync(path.join(tmpdir(), "hive-no-agents-url-"));
    const setting = new PublicUrlSetting({ file: path.join(publicUrlDir, "public-url.json") });
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      ...publicUrlOptions(setting, () => "http://192.168.1.110:8787"),
    });
    closeApp = async () => {
      await app.close();
      rmSync(publicUrlDir, { recursive: true, force: true });
    };
    const localSecret = (app as unknown as { localSecret: string }).localSecret;

    // 1. 本机房主（x-hive-owner 与 /api/local/exchange 签发的 cookie）都能使用「在其他设备登录」整块
    const exchanged = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      payload: { secret: localSecret },
    });
    expect(exchanged.statusCode).toBe(200);
    const cookieHeader = exchanged.headers["set-cookie"];
    const cookie =
      (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)?.split(";")[0] ?? "";
    expect(cookie).toContain("hive_local=");

    const localHeader = { "x-hive-owner": localSecret };
    const localCookie = { cookie };
    for (const auth of [localHeader, localCookie]) {
      const session = (
        await app.inject({ method: "GET", url: "/api/local/session", headers: auth })
      ).json();
      expect(session).toMatchObject({
        enabled: false,
        owner: {
          mode: "local",
          ownerToken: expect.stringMatching(/^[0-9a-f]{64}$/),
          hostLabel: expect.any(String),
        },
      });
      expect(session.owner.ownerToken).not.toBe(localSecret);
    }

    const pairRes = await app.inject({
      method: "POST",
      url: "/api/local/owner-devices/pair",
      headers: localCookie,
      payload: { origin: "http://10.0.0.8:8787" },
    });
    expect(pairRes.statusCode).toBe(200);
    const pairBody = pairRes.json() as { url: string; expiresAt: string; qrDataUrl: string };
    expect(pairBody.url).toContain("?login=");
    expect(pairBody.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    expect(
      (
        await app.inject({ method: "GET", url: "/api/local/owner-token", headers: localHeader })
      ).json(),
    ).toEqual({ token: "join-token" });
    expect(
      (
        await app.inject({ method: "GET", url: "/api/local/owner-password", headers: localCookie })
      ).json(),
    ).toEqual({ set: false });

    const setPwd = await app.inject({
      method: "PUT",
      url: "/api/local/owner-password",
      headers: localHeader,
      payload: { password: "secret-password" },
    });
    expect(setPwd.statusCode).toBe(200);
    expect(setPwd.json()).toMatchObject({ set: true });

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/local/public-url",
          headers: localHeader,
          payload: { url: "https://hive.example.com" },
        })
      ).json(),
    ).toEqual({ url: "https://hive.example.com" });
    expect(
      (
        await app.inject({ method: "GET", url: "/api/local/public-url", headers: localCookie })
      ).json(),
    ).toEqual({ url: "https://hive.example.com" });

    // 本机 Agent 相关接口仍然保持 404
    for (const url of [
      "/api/local/agents",
      "/api/local/providers",
      "/api/local/directories",
      "/api/local/keep-awake",
    ]) {
      expect((await app.inject({ method: "GET", url, headers: localHeader })).statusCode).toBe(404);
    }

    // 2. 房主设备（扫码登录后拿到的 hod_ 令牌）照样可用，并拿到 deviceId
    const ticket = new URL(pairBody.url).searchParams.get("login")!;
    const redeemed = (
      await app.inject({
        method: "POST",
        url: "/api/owner-login",
        payload: { ticket, deviceName: "iPhone" },
        remoteAddress: "203.0.113.10",
      })
    ).json() as { token: string; device: { id: string } };
    const deviceAuth = { authorization: `Bearer ${redeemed.token}` };
    const deviceCall = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        remoteAddress: "203.0.113.10",
        headers: deviceAuth,
        ...(payload ? { payload } : {}),
      });

    expect((await deviceCall("GET", "/api/local/session")).json()).toMatchObject({
      enabled: false,
      owner: { mode: "device", deviceId: redeemed.device.id, hostLabel: expect.any(String) },
    });
    expect((await deviceCall("GET", "/api/local/owner-devices")).json()).toMatchObject({
      devices: [expect.objectContaining({ id: redeemed.device.id, name: "iPhone" })],
    });
    expect((await deviceCall("GET", "/api/local/owner-token")).json()).toEqual({
      token: "join-token",
    });
    expect((await deviceCall("POST", "/api/local/owner-devices/pair")).statusCode).toBe(200);

    // 设备上改/删已设密码需输对当前密码
    expect(
      (await deviceCall("PUT", "/api/local/owner-password", { password: "new-password-1" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await deviceCall("DELETE", "/api/local/owner-password", { current: "secret-password" }))
        .statusCode,
    ).toBe(200);

    // 另登一台设备后 revoke-all 只保留自己，再删自己后会话失效
    const secondDevice = (
      await app.inject({
        method: "POST",
        url: "/api/owner-token/login",
        payload: { token: "join-token", deviceName: "iPad" },
        remoteAddress: "203.0.113.11",
      })
    ).json() as { token: string; device: { id: string } };
    expect((await deviceCall("POST", "/api/local/owner-devices/revoke-all")).json()).toEqual({
      revoked: 1,
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/owner-devices",
          remoteAddress: "203.0.113.11",
          headers: { authorization: `Bearer ${secondDevice.token}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await deviceCall("DELETE", `/api/local/owner-devices/${redeemed.device.id}`)).statusCode,
    ).toBe(200);
    expect((await deviceCall("GET", "/api/local/session")).json()).not.toHaveProperty("owner");
    expect((await deviceCall("GET", "/api/local/owner-devices")).statusCode).toBe(401);

    // 3. 非房主（无凭据本机、经代理、远端 IP、跨站 Origin、joinToken、访客令牌）全部拒绝
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/invites",
        headers: { authorization: "Bearer join-token" },
        payload: { roomId: "general" },
      })
    ).json() as { token: string };
    const routes = [
      ["GET", "/api/local/owner-devices"],
      ["DELETE", "/api/local/owner-devices/missing"],
      ["POST", "/api/local/owner-devices/revoke-all"],
      ["POST", "/api/local/owner-devices/pair"],
      ["GET", "/api/local/owner-token"],
      ["GET", "/api/local/owner-password"],
      ["PUT", "/api/local/owner-password"],
      ["DELETE", "/api/local/owner-password"],
      ["GET", "/api/local/public-url"],
      ["PUT", "/api/local/public-url"],
    ] as const;

    const nonOwners: Array<{
      label: string;
      headers: Record<string, string>;
      remoteAddress?: string;
    }> = [
      { label: "unauthenticated localhost", headers: {} },
      {
        label: "proxied with localSecret",
        headers: { ...localHeader, "x-forwarded-for": "198.51.100.7" },
      },
      {
        label: "remote ip with localSecret",
        headers: localHeader,
        remoteAddress: "203.0.113.5",
      },
      {
        label: "cross-site origin with localSecret",
        headers: { ...localHeader, origin: "https://evil.example" },
      },
      {
        label: "join token on localhost",
        headers: { authorization: "Bearer join-token", "x-hive-owner": "join-token" },
      },
      {
        label: "guest token on localhost",
        headers: { authorization: `Bearer ${invite.token}` },
      },
      {
        label: "guest token from remote",
        headers: { authorization: `Bearer ${invite.token}` },
        remoteAddress: "203.0.113.9",
      },
    ];

    for (const actor of nonOwners) {
      const sessionRes = await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: actor.headers,
        ...(actor.remoteAddress ? { remoteAddress: actor.remoteAddress } : {}),
      });
      expect(sessionRes.json(), actor.label).not.toHaveProperty("owner");
      for (const [method, url] of routes) {
        const res = await app.inject({
          method,
          url,
          headers: actor.headers,
          ...(actor.remoteAddress ? { remoteAddress: actor.remoteAddress } : {}),
          ...(method === "PUT" && url === "/api/local/owner-password"
            ? { payload: { password: "attempt-password" } }
            : method === "PUT" && url === "/api/local/public-url"
              ? { payload: { url: "https://evil.example" } }
              : {}),
        });
        expect([401, 403], `${actor.label} -> ${method} ${url}`).toContain(res.statusCode);
      }
    }
  }, 20_000);

  it("requires both the owner token and a local request; the join token is not enough", async () => {
    const { app, owner } = await setup();
    const withJoinToken = await app.inject({
      method: "GET",
      url: "/api/local/agents",
      headers: { authorization: "Bearer join-token", "x-hive-owner": "join-token" },
    });
    expect(withJoinToken.statusCode).toBe(401);
    const fromElsewhere = await app.inject({
      method: "GET",
      url: "/api/local/agents",
      headers: owner,
      remoteAddress: "203.0.113.5",
    });
    expect(fromElsewhere.statusCode).toBe(403);
    const crossSite = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: { ...owner, origin: "https://evil.example" },
      payload: { provider: "opencode", name: "rd-opencode", access: "read-only" },
    });
    expect(crossSite.statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })).json(),
    ).toEqual({
      agents: [],
      removedAgents: [],
      // 自动更新默认开；这里的 CLI 路径不存在，判断不出当前版本，所以不带 currentVersion
      autoUpdate: true,
    });
  });

  it("gives the desktop launcher the effective proxy in plain text, and nobody else", async () => {
    let env: NodeJS.ProcessEnv = { PATH: "/bin" };
    const { app, owner } = await setup({
      launcherToken: "launch-secret",
      networkProxy: {
        env: () => env,
        readSystem: () => ({
          https: "http://10.0.0.1:3128",
          http: "http://10.0.0.1:3128",
          bypass: [],
        }),
      },
    });
    const get = (headers: Record<string, string>, remoteAddress = "127.0.0.1") =>
      app.inject({
        method: "GET",
        url: "/api/local/launcher/network-proxy",
        headers,
        remoteAddress,
      });
    // 网页只有房主令牌：拿不到；口令不对、不是本机来的也不行
    expect((await get(owner)).statusCode).toBe(403);
    expect((await get({ "x-hive-shutdown": "nope" })).statusCode).toBe(403);
    expect((await get({ "x-hive-shutdown": "launch-secret" }, "203.0.113.50")).statusCode).toBe(
      403,
    );
    const launcher = { "x-hive-shutdown": "launch-secret" };
    // 跟随系统、读到的是系统代理：不给地址，桌面端交给 Chromium 自己读
    expect((await get(launcher)).json()).toEqual({ mode: "system", source: "system" });
    env = { PATH: "/bin", https_proxy: "http://127.0.0.1:7890" };
    expect((await get(launcher)).json()).toEqual({
      mode: "system",
      source: "env",
      url: "http://127.0.0.1:7890",
      noProxy: "localhost,127.0.0.1,::1,[::1]",
    });
    await app.inject({
      method: "PUT",
      url: "/api/local/network-proxy",
      headers: owner,
      payload: { mode: "manual", url: "http://user:p%40ss@127.0.0.1:7890" },
    });
    expect((await get(launcher)).json()).toMatchObject({
      mode: "manual",
      source: "manual",
      url: "http://user:p%40ss@127.0.0.1:7890",
    });
    await app.inject({
      method: "PUT",
      url: "/api/local/network-proxy",
      headers: owner,
      payload: { mode: "none" },
    });
    expect((await get(launcher)).json()).toEqual({ mode: "none", source: "none" });
  });

  it("applies the network proxy setting to agents started afterwards", async () => {
    const { app, owner, spawner } = await setup({
      networkProxy: {
        env: () => ({ PATH: "/bin" }),
        readSystem: () => ({
          https: "http://127.0.0.1:7890",
          http: "http://127.0.0.1:7890",
          bypass: [".local"],
        }),
      },
    });
    const state = await app.inject({
      method: "GET",
      url: "/api/local/network-proxy",
      headers: owner,
    });
    expect(state.json()).toMatchObject({
      mode: "system",
      effective: { source: "system", url: "http://127.0.0.1:7890" },
    });
    const start = (name: string) =>
      app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "agy", name, access: "read-only" },
      });
    expect((await start("rd-agy")).statusCode).toBe(201);
    expect(spawner.children[0]!.env).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      NO_PROXY: ".local,localhost,127.0.0.1,::1,[::1]",
      HIVE_AGENT_TOKEN: "join-token",
    });

    const bad = await app.inject({
      method: "PUT",
      url: "/api/local/network-proxy",
      headers: owner,
      payload: { mode: "manual", url: "127.0.0.1" },
    });
    expect(bad.statusCode).toBe(400);
    const manual = await app.inject({
      method: "PUT",
      url: "/api/local/network-proxy",
      headers: owner,
      payload: { mode: "manual", url: "socks5://u:pw@127.0.0.1:7891" },
    });
    expect(manual.statusCode).toBe(200);
    expect(manual.json()).toMatchObject({ mode: "manual", url: "socks5://***:***@127.0.0.1:7891" });
    expect((await start("rd-agy2")).statusCode).toBe(201);
    expect(spawner.children[1]!.env).toMatchObject({
      HTTPS_PROXY: "socks5://u:pw@127.0.0.1:7891",
      ALL_PROXY: "socks5://u:pw@127.0.0.1:7891",
    });
    const logs = await app.inject({
      method: "GET",
      url: `/api/local/agents/${(await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })).json().agents.find((agent: { name: string }) => agent.name === "rd-agy2").id}/logs`,
      headers: owner,
    });
    expect(logs.json().lines).toContain("[hive] 网络代理：socks5://***:***@127.0.0.1:7891");
    expect(JSON.stringify(logs.json())).not.toContain("pw@");

    await app.inject({
      method: "PUT",
      url: "/api/local/network-proxy",
      headers: owner,
      payload: { mode: "none" },
    });
    expect((await start("rd-agy3")).statusCode).toBe(201);
    const third = spawner.spawn.mock.calls[2]![2];
    expect(third.env).not.toHaveProperty("HTTPS_PROXY");
    expect(third.unsetEnv).toEqual(expect.arrayContaining(["HTTPS_PROXY", "no_proxy"]));
  });

  it("launches the CLI with the token in the environment, not in argv", async () => {
    const { app, owner, spawner } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "opencode", name: "rd-opencode", access: "read-only", model: "p/m" },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().agent).toMatchObject({
      provider: "opencode",
      name: "rd-opencode",
      access: "read-only",
      status: "starting",
      cwd: null,
      model: "p/m",
    });
    const child = spawner.children[0]!;
    expect(child.command).toBe("/usr/bin/node");
    expect(child.args).toEqual([
      "/opt/superhive/dist/cli.js",
      "join",
      // 一律 --key=value：Windows 上 Electron 见到「网址参数后面跟开关」会直接退出
      "--server=http://127.0.0.1:8787",
      "--name=rd-opencode",
      "--provider=opencode",
      "--access=read-only",
      "--model=p/m",
      "--trust-room-workspace",
    ]);
    expect(child.args.join(" ")).not.toContain("join-token");
    expect(child.env).toEqual({
      HIVE_AGENT_TOKEN: "join-token",
      HIVE_AGENT_LAUNCH_ID: expect.stringMatching(/^[\da-f-]{36}$/),
      HIVE_SUPERVISOR_PID: String(process.pid),
    });
    expect(child.args.join(" ")).not.toContain(child.env.HIVE_AGENT_LAUNCH_ID);

    child.print("[hive] 已加入 #general\n[hive] 正在处理");
    const logs = await app.inject({
      method: "GET",
      url: `/api/local/agents/${response.json().agent.id}/logs`,
      headers: owner,
    });
    expect(logs.json().lines).toEqual([
      "[hive] 启动 rd-opencode（opencode · read-only）",
      "[hive] 已加入 #general",
      "[hive] 正在处理",
    ]);
  });

  it("marks the turns of an agent it stops as interrupted at once, without filing an incident", async () => {
    const { app, owner } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "opencode", name: "rd-opencode", access: "read-only" },
    });
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const human = database.upsertParticipant({ roomId: "general", username: "rd", type: "human" });
    const agent = database.upsertParticipant({
      roomId: "general",
      username: "rd-opencode",
      type: "agent",
    });
    const other = database.upsertParticipant({
      roomId: "general",
      username: "rd-codex",
      type: "agent",
    });
    const start = (target: typeof agent, clientMessageId: string) => {
      const message = database.createMessage(human, {
        content: `@${target.username} go`,
        clientMessageId,
      }).message;
      const { invocation } = database.createInvocation({
        message,
        agent: target,
        status: "queued",
      });
      return database.updateInvocation(invocation.id, { status: "running" });
    };
    const running = start(agent, "c-run");
    const cancelling = database.updateInvocation(start(agent, "c-cancel").id, {
      status: "cancelling",
    });
    const unrelated = start(other, "c-other");

    const stopped = await app.inject({
      method: "POST",
      url: `/api/local/agents/${created.json().agent.id}/stop`,
      headers: owner,
    });
    expect(stopped.statusCode).toBe(200);
    expect(database.getInvocation(running.id)).toMatchObject({
      status: "failed",
      detailText: { key: "invocation.interruptedAgentStopped" },
    });
    expect(database.getInvocation(running.id)!.finishedAt).toBeTruthy();
    expect(database.getInvocation(cancelling.id)).toMatchObject({
      status: "cancelled",
      detailText: { key: "invocation.interruptedAgentStopped" },
    });
    // 别的 Agent 不受影响；也没有建故障单（故障单在下一拍归类）
    expect(database.getInvocation(unrelated.id)!.status).toBe("running");
    await new Promise((resolve) => setImmediate(resolve));
    const incidents = await app.inject({
      method: "GET",
      url: "/api/local/incidents",
      headers: owner,
    });
    expect(incidents.json().incidents).toEqual([]);
    // 人可以直接重试
    const after = database.getInvocation(running.id)!;
    expect(failureClass({ status: after.status, detailText: { key: after.detailText!.key } })).toBe(
      "uncertain",
    );
  });

  it("passes an agent settings file and applies MCP selections without a restart", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    const listMcp = vi.fn(async (args: string[]) => {
      const file = args
        .find((arg) => arg.startsWith("--agent-settings="))!
        .slice("--agent-settings=".length);
      const disabled = (JSON.parse(readFileSync(file, "utf8")) as { mcpDisabled: string[] })
        .mcpDisabled;
      return `${JSON.stringify({
        servers: [
          {
            name: "rea",
            scope: "user",
            transport: "stdio",
            enabled: !disabled.includes("rea"),
            configurable: true,
            ...(args.includes("--measure")
              ? { measurement: { ok: true, tools: 207, tokens: 350_000 } }
              : {}),
          },
        ],
      })}\n`;
    });
    const { app, owner, spawner } = await setup({ settingsDir, listMcp });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only" },
    });
    const id = created.json().agent.id as string;
    // 有设置文件时先异步查残留进程，查完才拉起
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    const args = spawner.children[0]!.args;
    const file = args
      .find((arg) => arg.startsWith("--agent-settings="))!
      .slice("--agent-settings=".length);
    expect(file).toBe(path.join(settingsDir, `${id}.json`));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [] });

    const measured = await app.inject({
      method: "POST",
      url: `/api/local/agents/${id}/mcp/measure`,
      headers: owner,
    });
    expect(measured.json()).toMatchObject({
      supported: true,
      baselineTokens: 40_000,
      servers: [{ name: "rea", enabled: true, measurement: { tokens: 350_000 } }],
    });

    const updated = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { mcpDisabled: ["rea", "rea"] },
    });
    expect(updated.json().agent.mcpDisabled).toEqual(["rea"]);
    expect(updated.json().agent.settingsPendingRestart).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: ["rea"] });
    // 改设置不重启进程
    expect(spawner.children).toHaveLength(1);
    // 不重新估算时沿用上次的估算值，启用状态取最新
    const listed = await app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/mcp`,
      headers: owner,
    });
    expect(listed.json().servers[0]).toMatchObject({
      enabled: false,
      measurement: { tokens: 350_000 },
    });
    expect(listMcp).toHaveBeenCalledTimes(2);

    const other = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "opencode", name: "rd-opencode", access: "read-only" },
    });
    await vi.waitFor(() => expect(spawner.children).toHaveLength(2));
    // 其他 provider 也有设置文件（模型从这里读），只是没有 MCP 可勾选
    expect(spawner.children[1]!.args.some((arg) => arg.startsWith("--agent-settings="))).toBe(true);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/local/agents/${other.json().agent.id}/mcp`,
          headers: owner,
        })
      ).json(),
    ).toEqual({ supported: false, servers: [], baselineTokens: null });
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("adds models.dev info to each listed model without overriding what the CLI reported", async () => {
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "zhipu/glm-5", label: "GLM-5 (CLI)" }, { id: "opencode/unknown" }],
      efforts: [],
    }));
    const describeModel = vi.fn((model: string) =>
      model === "zhipu/glm-5"
        ? { id: "zhipuai/glm-5", name: "GLM-5", vendor: "zhipuai", contextWindow: 204800 }
        : undefined,
    );
    const { app, owner } = await setup({ listModels, describeModel });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "opencode", name: "rd-opencode", access: "read-only" },
    });
    const id = created.json().agent.id as string;
    const models = await app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/models`,
      headers: owner,
    });
    expect(models.json().models).toEqual([
      {
        id: "zhipu/glm-5",
        label: "GLM-5 (CLI)",
        catalog: { id: "zhipuai/glm-5", name: "GLM-5", vendor: "zhipuai", contextWindow: 204800 },
      },
      { id: "opencode/unknown" },
    ]);
    expect(describeModel).toHaveBeenCalledWith("zhipu/glm-5", "opencode");
    // 第二次打开命中 10 分钟的模型列表缓存：照样带资料库信息（曾经漏掉，真实页面上成员列表还是原始 id）
    const cached = await app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/models`,
      headers: owner,
    });
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(cached.json().models[0].catalog).toEqual({
      id: "zhipuai/glm-5",
      name: "GLM-5",
      vendor: "zhipuai",
      contextWindow: 204800,
    });
  });

  it("adds what the CLI's own config says about effort, read fresh on every open (not with the cached list)", async () => {
    const listModels = vi.fn(async () => ({
      source: "preset" as const,
      models: [{ id: "opus", label: "Opus" }],
      efforts: ["low", "medium", "high", "xhigh", "max"],
    }));
    let level = "xhigh";
    const readCliEffort = vi.fn((provider: string, options?: { cwd?: string | undefined }) =>
      provider === "claude"
        ? {
            layers: [
              {
                source: `${options?.cwd}/.claude/settings.json`,
                kind: "file" as const,
                effort: level,
              },
            ],
            fallback: "claude" as const,
          }
        : undefined,
    );
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-effort-cwd-")));
    const { app, owner } = await setup({ listModels, readCliEffort });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "workspace", cwd },
    });
    const id = created.json().agent.id as string;
    const open = async () =>
      (
        await app.inject({ method: "GET", url: `/api/local/agents/${id}/models`, headers: owner })
      ).json();
    expect((await open()).cliEffort).toEqual({
      layers: [{ source: `${cwd}/.claude/settings.json`, kind: "file", effort: "xhigh" }],
      fallback: "claude",
    });
    expect(readCliEffort).toHaveBeenLastCalledWith("claude", expect.objectContaining({ cwd }));
    // 改了 CLI 配置：模型列表还在缓存里，强度照样是现读的
    level = "high";
    expect((await open()).cliEffort.layers[0].effort).toBe("high");
    expect(listModels).toHaveBeenCalledTimes(1);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("previews the same Copilot project effort as the created agent without caching it with models", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-launch-copilot-")));
    try {
      const cwd = path.join(home, "project");
      const project = path.join(cwd, ".github", "copilot");
      mkdirSync(path.join(home, ".copilot"));
      mkdirSync(path.join(cwd, ".git"), { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(path.join(home, ".copilot", "settings.json"), '{"effortLevel":"high"}');
      writeFileSync(path.join(project, "settings.json"), '{"effortLevel":"low"}');
      const listModels = vi.fn(async () => ({
        source: "runtime" as const,
        models: [{ id: "model" }],
        efforts: ["low", "high"],
      }));
      const { app, owner } = await setup({
        listModels,
        home: () => home,
        settingsDir: path.join(home, "agents"),
        readCliEffort: (provider, options) => readCliEffort(provider, { ...options, env: {} }),
      });
      const provider = "copilot";
      const preview = async (dir?: string) =>
        (
          await app.inject({
            method: "POST",
            url: "/api/local/launch-models",
            headers: owner,
            payload: { provider, cwd: dir },
          })
        ).json().cliEffort;
      expect((await preview()).layers[0].effort).toBe("high");
      const launch = await preview(cwd);
      expect(launch.layers[0]).toMatchObject({ effort: "low", condition: "trusted" });
      const created = await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider, name: "fixture", access: "workspace", cwd },
      });
      expect(created.statusCode).toBe(201);
      const saved = await app.inject({
        method: "GET",
        url: `/api/local/agents/${created.json().agent.id}/models`,
        headers: owner,
      });
      expect(saved.json().cliEffort).toEqual(launch);
      expect((await preview()).layers[0].effort).toBe("high");
      expect(listModels).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the room project for the Codex preview without changing the agent's own startup folder", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-launch-room-")));
    try {
      const project = path.join(home, "project");
      const other = path.join(home, "other");
      mkdirSync(path.join(project, ".git"), { recursive: true });
      mkdirSync(path.join(project, ".codex"));
      mkdirSync(path.join(home, ".codex"));
      mkdirSync(other);
      writeFileSync(path.join(project, ".codex/config.toml"), 'model="small"');
      writeFileSync(
        path.join(home, ".codex/config.toml"),
        'model="astra"\n[projects.' + JSON.stringify(project) + ']\ntrust_level="trusted"\n',
      );
      const listModels = vi.fn(async (_provider: string, options: { cwd?: string }) => ({
        source: "runtime" as const,
        models: [{ id: options.cwd === project ? "small" : "astra", isDefault: true }],
        efforts: ["high", "ultra"],
      }));
      const { app, owner } = await setup({
        listModels,
        home: () => home,
        readCliEffort: (provider, options) =>
          readCliEffort(provider, { ...options, env: {}, codexSystemDir: home }),
      });
      const room = await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: { authorization: "Bearer join-token" },
        payload: { id: "proj", workspace: project },
      });
      expect(room.statusCode).toBe(201);
      const preview = async (cwd?: string, roomId?: string, fallback = false) => {
        const result = await app.inject({
          method: "POST",
          url: "/api/local/launch-models",
          headers: owner,
          payload: { provider: "codex", cwd, roomId },
        });
        expect(result.statusCode).toBe(200);
        const { models, cliEffort, roomWorkspaceUnavailable } = result.json();
        expect(roomWorkspaceUnavailable).toBe(fallback || undefined);
        expect(models[0].id).toBe(cliEffort.defaultModel);
        return cliEffort.defaultModel;
      };
      expect(await preview(undefined, "proj")).toBe("small");
      expect(await preview(other, "proj")).toBe("small");
      expect(await preview(other)).toBe("astra");
      expect(await preview()).toBe("astra");
      expect(listModels.mock.calls.map(([, options]) => options.cwd)).toEqual([
        project,
        other,
        undefined,
      ]);
      // 只读成员在该房间重试时也读项目配置。普通设置仍读成员目录，各自复用列表。
      const created = await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "codex", name: "rd-codex", access: "read-only" },
      });
      expect(created.statusCode).toBe(201);
      const url = `/api/local/agents/${created.json().agent.id}/models`;
      const read = async (query: string) => {
        const result = await app.inject({ method: "GET", url: url + query, headers: owner });
        expect(result.statusCode).toBe(200);
        const { models, cliEffort } = result.json();
        expect(models[0].id).toBe(cliEffort.defaultModel);
        return cliEffort.defaultModel;
      };
      expect(await read("")).toBe("astra");
      expect(await read("?roomId=proj")).toBe("small");
      expect(await read("?roomId=general")).toBe("astra");
      expect(await read("?roomId=general&cwd=" + encodeURIComponent(project))).toBe("astra");
      expect(listModels).toHaveBeenCalledTimes(3);
      expect(await read("?refresh=1&roomId=proj")).toBe("small");
      expect(await read("")).toBe("astra");
      expect(listModels).toHaveBeenCalledTimes(4);
      expect(listModels).toHaveBeenLastCalledWith("codex", { cwd: project });
      // 工作区目录消失时和 Bridge 一样留在原目录。
      rmSync(project, { recursive: true });
      expect(await preview(other, "proj", true)).toBe("astra");
      expect(await preview(undefined, "proj", true)).toBe("astra");
      expect(await read("?roomId=proj")).toBe("astra");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("checks the owner and the agent's room scope before looking up retry models", async () => {
    const { app, create, listModels, call } = await profileFixture();
    const id = await create("rd-claude", "cli");
    const url = id + "/models?roomId=";
    const anonymous = await app.inject({ method: "GET", url: "/api/local/" + url + "general" });
    expect(anonymous.statusCode).toBeGreaterThanOrEqual(400);
    expect((await call(url + "../project", "GET")).statusCode).toBe(400);
    expect((await call(url + "general&roomId=other", "GET")).statusCode).toBe(400);
    expect((await call(url + "missing", "GET")).statusCode).toBe(404);
    expect((await call(id + "/rooms", "PUT", { mode: "selected", rooms: [] })).statusCode).toBe(
      200,
    );
    expect((await call(url + "general", "GET")).statusCode).toBe(404);
    expect(listModels).not.toHaveBeenCalled();
    expect((await call(id + "/models", "GET")).statusCode).toBe(200);
  });

  it("discards the cached Codex default when the trusted project stops overriding the model", async () => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-launch-default-")));
    try {
      let override: string | undefined = "astra";
      const listModels = vi.fn(async () => ({
        source: "runtime" as const,
        models: [{ id: override ?? "small", isDefault: true }],
        efforts: ["high", "ultra"],
      }));
      const { app, owner } = await setup({
        listModels,
        readCliEffort: () => ({
          fallback: "model",
          layers: [],
          ...(override ? { defaultModel: override } : {}),
        }),
      });
      const preview = async () =>
        (
          await app.inject({
            method: "POST",
            url: "/api/local/launch-models",
            headers: owner,
            payload: { provider: "codex", cwd },
          })
        ).json();
      expect((await preview()).models[0].id).toBe("astra");
      override = undefined;
      expect((await preview()).models[0].id).toBe("small");
      expect((await preview()).models[0].id).toBe("small");
      expect(listModels).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each(["before", "after", "cleared", "effort only"] as const)(
    "rechecks the Codex configuration when a second window changes it during a list request (%s)",
    async (change) => {
      let model: string | undefined = "astra";
      let effort = "ultra";
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const listModels = vi.fn(async () => {
        const previous = model;
        await gate;
        const actual = change === "after" ? model : previous;
        return {
          source: "runtime" as const,
          models: [
            { id: "astra", isDefault: actual === "astra", efforts: ["high", "ultra"] },
            { id: "small", isDefault: actual !== "astra", efforts: ["low", "high"] },
          ],
          efforts: ["low", "high", "ultra"],
        };
      });
      const { app, owner } = await setup({
        listModels,
        readCliEffort: () => ({
          fallback: "model",
          layers: [{ kind: "file", source: "~/.codex/config.toml", effort }],
          ...(model ? { defaultModel: model } : {}),
        }),
      });
      const preview = async () =>
        (
          await app.inject({
            method: "POST",
            url: "/api/local/launch-models",
            headers: owner,
            payload: { provider: "codex" },
          })
        ).json();
      const first = preview();
      await vi.waitFor(() => expect(listModels).toHaveBeenCalledOnce());
      if (change !== "effort only") model = change === "cleared" ? undefined : "small";
      effort = "high";
      const second = preview();
      release();
      for (const result of await Promise.all([first, second, preview()])) {
        expect(result.cliEffort.defaultModel).toBe(model);
        expect(result.cliEffort.layers[0].effort).toBe("high");
        expect(result.models.filter((item: { isDefault: boolean }) => item.isDefault)).toEqual([
          expect.objectContaining({ id: model ?? "small" }),
        ]);
      }
      expect(listModels).toHaveBeenCalledTimes(change === "effort only" ? 1 : 2);
    },
  );

  it.each(["runtime", "preset", "partial"] as const)(
    "rechecks a Codex list when the model is set and cleared during enumeration (%s)",
    async (source) => {
      const home = mkdtempSync(path.join(tmpdir(), "hive-codex-recheck-"));
      const runtimeCredentials = new RuntimeCredentialStore({
        home,
        env: {},
        codexHome: path.join(home, ".codex"),
      });
      let model: string | undefined;
      let calls = 0;
      const listModels = vi.fn(async () => {
        // 只在第一轮枚举时模拟另一窗口写入、子进程读取、另一窗口清空的顺序。
        const first = ++calls === 1;
        if (first) await set("astra");
        const actual = model ?? "gpt-5.5";
        if (first) await set(null);
        return {
          source: source === "preset" ? ("preset" as const) : ("runtime" as const),
          models: [
            {
              id: actual,
              isDefault: true,
              ...(source !== "partial" && {
                efforts: actual === "astra" ? ["persistent"] : ["xhigh"],
              }),
            },
          ],
          efforts: ["xhigh", "persistent"],
          ...(source !== "runtime" && { error: "incomplete" }),
        };
      });
      const { app, owner } = await setup({
        home: () => home,
        runtimeCredentials,
        listModels,
        readCliEffort: () => ({
          fallback: "model",
          layers: [],
          ...(model && { defaultModel: model }),
        }),
      });
      const set = async (value: string | null) => {
        const saved = await app.inject({
          method: "PUT",
          url: "/api/local/runtime-config/codex/fields",
          headers: owner,
          payload: { values: { model: value } },
        });
        expect(saved.statusCode).toBe(200);
        model = value ?? undefined;
      };
      const preview = async () =>
        (
          await app.inject({
            method: "GET",
            headers: owner,
            url: "/api/local/runtime-config/codex/models",
          })
        ).json();
      const result = await preview();
      expect(result.configuredModel).toBeNull();
      expect(result.models.map((entry: { id: string }) => entry.id)).toEqual(["gpt-5.5"]);
      expect(listModels).toHaveBeenCalledTimes(2);
      await preview();
      expect(listModels).toHaveBeenCalledTimes(source === "runtime" ? 2 : 3);
    },
  );

  it("invalidates a preview after repeated default changes and recovers on a stable read", async () => {
    let model = "astra";
    let changing = true;
    const listModels = vi.fn(async () => {
      const id = model;
      if (changing) model = model === "astra" ? "small" : "astra";
      return {
        source: "runtime" as const,
        models: [{ id, isDefault: true, efforts: id === "astra" ? ["ultra"] : ["high"] }],
        efforts: ["high", "ultra"],
      };
    });
    const { app, owner } = await setup({
      listModels,
      readCliEffort: () => ({ fallback: "model", layers: [], defaultModel: model }),
    });
    const preview = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/local/launch-models",
          headers: owner,
          payload: { provider: "codex" },
        })
      ).json();
    expect(await preview()).toMatchObject({
      configurationChanged: true,
      error: expect.any(String),
      models: [],
      efforts: [],
    });
    expect(listModels).toHaveBeenCalledTimes(3);
    changing = false;
    const result = await preview();
    expect(result.configurationChanged).toBeUndefined();
    expect(result.cliEffort.defaultModel).toBe("small");
    expect(result.models).toEqual([{ id: "small", isDefault: true, efforts: ["high"] }]);
  });

  it("marks an unresolved Codex default after clearing the configured model on a partial lookup", async () => {
    let model: string | undefined = "astra";
    let partial = true;
    const { app, owner } = await setup({
      listModels: async () => ({
        source: "runtime",
        models: [{ id: "astra" }, { id: "small", isDefault: !partial }],
        efforts: ["high", "ultra"],
        ...(partial && { error: "model/list timeout" }),
      }),
      readCliEffort: () => ({
        fallback: "model",
        layers: [],
        ...(model && { defaultModel: model }),
      }),
    });
    const preview = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/local/launch-models",
          headers: owner,
          payload: { provider: "codex" },
        })
      ).json();
    expect((await preview()).defaultModelUnknown).toBeUndefined();
    model = undefined;
    expect((await preview()).defaultModelUnknown).toBe(true);
    partial = false;
    expect((await preview()).defaultModelUnknown).toBeUndefined();
  });

  it("previews fresh CLI effort defaults in the launch form without a working directory", async () => {
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "astra", isDefault: true }],
      efforts: ["medium", "ultra", "persistent"],
    }));
    let effort = "persistent";
    const { app, owner } = await setup({
      listModels,
      readCliEffort: () => ({
        fallback: "model",
        layers: [{ kind: "file", source: "~/.codex/config.toml", effort }],
      }),
    });
    const preview = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/local/launch-models",
          headers: owner,
          payload: { provider: "codex" },
        })
      ).json();
    expect((await preview()).cliEffort.layers[0].effort).toBe("persistent");
    effort = "ultra";
    expect((await preview()).cliEffort.layers[0].effort).toBe("ultra");
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("writes the selected effort before the first launch and omits it when following the CLI", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-launch-effort-"));
    try {
      const { app, owner, spawner } = await setup({ settingsDir });
      const create = (name: string, fields: object) =>
        app.inject({
          method: "POST",
          url: "/api/local/agents",
          headers: owner,
          payload: { provider: "codex", name, access: "read-only", ...fields },
        });
      expect((await create("bad", { effort: "not valid" })).statusCode).toBe(400);
      const rejected = await create("test", { provider: "opencode", effort: "high" });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().code).toBe("LOCAL_AGENT_EFFORT_UNSUPPORTED");
      expect(spawner.children).toHaveLength(0);

      const explicit = { model: "gpt-test", effort: "ultra", mcpDisabled: ["docs"] };
      const first = await create("test", explicit);
      expect(first.statusCode).toBe(201);
      expect(first.json().agent).toMatchObject(explicit);
      await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
      const second = await create("default", {});
      expect(second.json().agent.effort).toBeNull();
      await vi.waitFor(() => expect(spawner.children).toHaveLength(2));
      const settings = spawner.children.map(({ args }) => {
        const file = args.find((arg) => arg.startsWith("--agent-settings="))!;
        return JSON.parse(readFileSync(file.slice("--agent-settings=".length), "utf8"));
      });
      expect(settings).toEqual([explicit, { mcpDisabled: [] }]);
    } finally {
      rmSync(settingsDir, { recursive: true, force: true });
    }
  });

  it("saves and clears reasoning effort for local agy agents in the settings file without restarting", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agy-effort-"));
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini Neon",
          isDefault: true,
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "high",
        },
        { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
      ],
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    }));
    try {
      const { app, owner, spawner } = await setup({ settingsDir, listModels });
      const created = await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "agy", name: "rd-agy-test", access: "read-only" },
      });
      const id = created.json().agent.id as string;
      await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
      const file = spawner.children[0]!.args.find((arg) =>
        arg.startsWith("--agent-settings="),
      )!.slice("--agent-settings=".length);

      const updated = await app.inject({
        method: "PUT",
        url: `/api/local/agents/${id}/settings`,
        headers: owner,
        payload: { effort: "xhigh" },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().agent.effort).toBe("xhigh");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [], effort: "xhigh" });
      expect(spawner.children).toHaveLength(1);

      const cleared = await app.inject({
        method: "PUT",
        url: `/api/local/agents/${id}/settings`,
        headers: owner,
        payload: { effort: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().agent.effort).toBeNull();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [] });
    } finally {
      rmSync(settingsDir, { recursive: true, force: true });
    }
  });

  it("keeps the model in the settings file so a change applies on the next turn without a restart", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "zhipu/glm-5", label: "GLM-5" }, { id: "opencode/big-pickle" }],
      efforts: [],
    }));
    const { app, owner, spawner } = await setup({ settingsDir, listModels });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: {
        provider: "opencode",
        name: "rd-opencode",
        access: "read-only",
        model: "zhipu/glm-5",
      },
    });
    const id = created.json().agent.id as string;
    // 有设置文件时先异步查残留进程，查完才拉起
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    const args = spawner.children[0]!.args;
    // 模型只从设置文件读：改回默认时才能真的回到默认
    expect(args).not.toContain("--model");
    const file = args
      .find((arg) => arg.startsWith("--agent-settings="))!
      .slice("--agent-settings=".length);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcpDisabled: [],
      model: "zhipu/glm-5",
    });

    const changed = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { model: " opencode/big-pickle " },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().agent.model).toBe("opencode/big-pickle");
    expect(JSON.parse(readFileSync(file, "utf8")).model).toBe("opencode/big-pickle");
    expect(spawner.children).toHaveLength(1);

    const cleared = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { model: null },
    });
    expect(cleared.json().agent.model).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [] });
    // 存进库里：重启 Server 后照旧
    const listedAgents = await app.inject({
      method: "GET",
      url: "/api/local/agents",
      headers: owner,
    });
    expect(listedAgents.json().agents[0].model).toBeNull();

    const models = await app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/models`,
      headers: owner,
    });
    expect(models.json()).toEqual({
      source: "runtime",
      models: [{ id: "zhipu/glm-5", label: "GLM-5" }, { id: "opencode/big-pickle" }],
      efforts: [],
    });
    // opencode 不支持切换思考强度：不让设
    const effort = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { effort: "high" },
    });
    expect(effort.statusCode).toBe(400);
    expect(effort.json().code).toBe("LOCAL_AGENT_EFFORT_UNSUPPORTED");
    // 10 分钟内用缓存，refresh=1 重新拉
    await app.inject({ method: "GET", url: `/api/local/agents/${id}/models`, headers: owner });
    expect(listModels).toHaveBeenCalledTimes(1);
    await app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/models?refresh=1`,
      headers: owner,
    });
    expect(listModels).toHaveBeenCalledTimes(2);
    // 只有 Claude 按工作目录读配置：别的运行时不带目录，按 provider 缓存
    expect(listModels).toHaveBeenCalledWith("opencode", {});
    // 不带房主凭证拿不到
    const anonymous = await app.inject({ method: "GET", url: `/api/local/agents/${id}/models` });
    expect(anonymous.statusCode).toBeGreaterThanOrEqual(400);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("stores the chosen avatar without a restart and shows it to everyone in every room at once", async () => {
    const { app, owner, spawner } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: {
        provider: "omp",
        name: "GLM",
        access: "read-only",
        model: "zhipu-coding-plan/glm-5.4",
      },
    });
    const id = created.json().agent.id as string;
    // 没选过：自动
    expect(created.json().agent.avatar).toBeNull();
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));

    await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}/ws`;
    const joinRoom = async (username: string, type: "human" | "agent", roomId: string) => {
      const peer = await Peer.connect(url);
      peer.send({
        type: "participant.join",
        username,
        participantType: type,
        ...(type === "agent" ? { provider: "omp" } : {}),
        roomId,
        token: "join-token",
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      const members = snapshot.type === "room.snapshot" ? snapshot.participants : [];
      return { peer, glm: members.find((member) => member.username === "GLM") };
    };
    const general = await joinRoom("Alice", "human", "general");
    const other = await joinRoom("Alice", "human", "other");
    await joinRoom("GLM", "agent", "general");
    await joinRoom("GLM", "agent", "other");
    // 「自动」：按设的模型认出智谱，不是 omp 自家的模型，显示智谱图标
    const joined = await general.peer.next(
      (event) => event.type === "presence.changed" && event.participant.username === "GLM",
    );
    expect(joined.type === "presence.changed" && joined.participant.avatar).toBe("zhipu");

    const save = (payload: object) =>
      app.inject({
        method: "PUT",
        url: `/api/local/agents/${id}/settings`,
        headers: owner,
        payload,
      });
    general.peer.events.splice(0);
    other.peer.events.splice(0);
    const chosen = await save({ avatar: "kimi" });
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json().agent.avatar).toBe("kimi");
    // 两个房间的人都马上看到新头像；只是显示，不重启进程
    for (const room of [general, other]) {
      const changed = await room.peer.next(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "GLM" &&
          event.participant.avatar === "kimi",
      );
      expect(changed.type === "presence.changed" && changed.participant.roomId).toBe(
        room === general ? "general" : "other",
      );
    }
    expect(spawner.children).toHaveLength(1);
    expect(spawner.children[0]!.signals).toEqual([]);
    // 存进库里：列表、重进房间都是选的那个
    const listed = await app.inject({ method: "GET", url: "/api/local/agents", headers: owner });
    expect(listed.json().agents[0].avatar).toBe("kimi");
    expect((await joinRoom("Bob", "human", "general")).glm?.avatar).toBe("kimi");

    // 改回自动；再把模型改成 omp 认不出的，头像回到运行时图标（不带 avatar）
    expect((await save({ avatar: null })).json().agent.avatar).toBeNull();
    const auto = await general.peer.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "GLM" &&
        event.participant.avatar === "zhipu",
    );
    expect(auto.type).toBe("presence.changed");
    await save({ model: "llama-4-maverick" });
    const runtime = await general.peer.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "GLM" &&
        event.participant.avatar === undefined,
    );
    expect(runtime.type).toBe("presence.changed");

    // 只收内置图标
    const bad = await save({ avatar: "https://example.com/a.png" });
    expect(bad.statusCode).toBe(400);
    // 没有管理权拿不到
    const anonymous = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      payload: { avatar: "kimi" },
    });
    expect(anonymous.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("shows the runtime default model's vendor for an agent with no model set and no turns yet, once the list is fetched", async () => {
    // 像 glm2：没设模型、还没跑过；成员列表写着运行时默认的 GLM-5.3，头像也要是智谱
    let release: () => void = () => undefined;
    const fetched = new Promise<void>((resolve) => (release = resolve));
    const listModels = vi.fn(async () => {
      await fetched;
      return {
        source: "runtime" as const,
        models: [
          { id: "zhipu-coding-plan/glm-5.3", label: "GLM-5.3", isDefault: true },
          { id: "llama-4-maverick" },
        ],
        efforts: [],
      };
    });
    const { app, owner } = await setup({ listModels });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "omp", name: "glm2", access: "read-only" },
    });
    const id = created.json().agent.id as string;
    await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}/ws`;
    const joinRoom = async (username: string, type: "human" | "agent") => {
      const peer = await Peer.connect(url);
      peer.send({
        type: "participant.join",
        username,
        participantType: type,
        ...(type === "agent" ? { provider: "omp" } : {}),
        roomId: "general",
        token: "join-token",
      });
      const snapshot = await peer.next((event) => event.type === "room.snapshot");
      const members = snapshot.type === "room.snapshot" ? snapshot.participants : [];
      return { peer, glm2: members.find((member) => member.username === "glm2") };
    };
    const alice = await joinRoom("Alice", "human");
    await joinRoom("glm2", "agent");
    const joined = await alice.peer.next(
      (event) => event.type === "presence.changed" && event.participant.username === "glm2",
    );
    // 还没拉过模型列表：先按运行时图标，不为了头像去起 CLI
    expect(joined.type === "presence.changed" && joined.participant.avatar).toBeUndefined();
    expect(listModels).not.toHaveBeenCalled();

    // 网页打开成员列表时拉了一次模型列表：拉到后各房间重新下发，头像换成智谱
    alice.peer.events.splice(0);
    const models = app.inject({
      method: "GET",
      url: `/api/local/agents/${id}/models`,
      headers: owner,
    });
    release();
    expect((await models).json().models[0].isDefault).toBe(true);
    const changed = await alice.peer.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "glm2" &&
        event.participant.avatar === "zhipu",
    );
    expect(changed.type).toBe("presence.changed");
    expect((await joinRoom("Bob", "human")).glm2?.avatar).toBe("zhipu");
    // 算头像只用拉到的结果，不会自己再去拉
    expect(listModels).toHaveBeenCalledTimes(1);

    // 设了模型就按设的，不看运行时默认
    await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { model: "llama-4-maverick" },
    });
    expect((await joinRoom("Carol", "human")).glm2?.avatar).toBeUndefined();
  });

  it("keeps Claude's compaction window and cache TTL in the settings file", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    const { app, owner, spawner } = await setup({ settingsDir });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only" },
    });
    const id = created.json().agent.id as string;
    // 有设置文件时先异步查残留进程，查完才拉起
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    // 没设过：null（Bridge 按默认 40 万），设置文件里也不写
    expect(created.json().agent).toMatchObject({ compactWindow: null, cacheTtl: null });
    const file = spawner.children[0]!.args.find((arg) =>
      arg.startsWith("--agent-settings="),
    )!.slice("--agent-settings=".length);
    const put = (payload: object) =>
      app.inject({
        method: "PUT",
        url: `/api/local/agents/${id}/settings`,
        headers: owner,
        payload,
      });
    const changed = await put({ compactWindow: 400_000, cacheTtl: "1h" });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().agent).toMatchObject({ compactWindow: 400_000, cacheTtl: "1h" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcpDisabled: [],
      compactWindow: 400_000,
      cacheTtl: "1h",
    });
    // 只改一项，另一项保留；不重启进程
    expect((await put({ compactWindow: "auto" })).json().agent).toMatchObject({
      compactWindow: "auto",
      cacheTtl: "1h",
    });
    expect(spawner.children).toHaveLength(1);
    // Claude Code 不接受的值一律拒绝
    for (const payload of [
      { compactWindow: 50_000 },
      { compactWindow: "200k" },
      { cacheTtl: "10m" },
    ]) {
      expect((await put(payload)).statusCode).toBe(400);
    }
    const cleared = await put({ compactWindow: null, cacheTtl: null });
    expect(cleared.json().agent).toMatchObject({ compactWindow: null, cacheTtl: null });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [] });
    const listed = await app.inject({ method: "GET", url: "/api/local/agents", headers: owner });
    expect(listed.json().agents[0]).toMatchObject({ compactWindow: null, cacheTtl: null });
    // 别的运行时没有这两项
    const codex = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "codex", name: "rd-codex", access: "read-only" },
    });
    const rejected = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${codex.json().agent.id as string}/settings`,
      headers: owner,
      payload: { cacheTtl: "1h" },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().code).toBe("LOCAL_AGENT_CONTEXT_UNSUPPORTED");
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it.each(["read-only", "workspace"] as const)(
    "rechecks the preview room before creating a Codex agent following its default (%s)",
    async (access) => {
      const home = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-preview-change-")));
      const project = path.join(home, "project");
      mkdirSync(project);
      let model: string | undefined = "astra";
      const listModels = vi.fn(async () => ({
        source: "runtime" as const,
        models: [],
        efforts: ["high", "ultra"],
      }));
      const { app, owner, spawner } = await setup({
        home: () => home,
        listModels,
        readCliEffort: (_provider, options) => ({
          fallback: "model",
          layers: [],
          defaultModel: options?.cwd === project ? model : "other",
        }),
      });
      const room = await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: { authorization: "Bearer join-token" },
        payload: { id: "proj", workspace: project },
      });
      expect(room.statusCode).toBe(201);
      const create = (expectedDefaultModel: string | null) =>
        app.inject({
          method: "POST",
          url: "/api/local/agents",
          headers: owner,
          payload: {
            name: "rd-codex",
            provider: "codex",
            access,
            cwd: home,
            effort: "high",
            expectedDefaultModel,
            previewRoomId: "proj",
          },
        });
      const preview = await app.inject({
        method: "POST",
        url: "/api/local/launch-models",
        headers: owner,
        payload: { provider: "codex", roomId: "proj" },
      });
      expect(preview.json().cliEffort.defaultModel).toBe("astra");
      model = undefined;
      const stale = await create("astra");
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe("LOCAL_AGENT_MODEL_CHANGED");
      model = "small";
      expect((await create(null)).statusCode).toBe(409);
      expect(spawner.spawn).not.toHaveBeenCalled();
      expect(
        (await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })).json()
          .agents,
      ).toHaveLength(0);
      const ok = await create("small");
      expect(ok.statusCode).toBe(201);
      expect(ok.json().agent).toMatchObject({
        effort: "high",
        model: null,
        cwd: access === "read-only" ? null : home,
      });
      expect(listModels).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["implicit", "explicit", "project"])(
    "checks the current Codex default before writing a member effort (%s)",
    async (mode) => {
      const home = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-check-model-")));
      const project = path.join(home, "project");
      mkdirSync(path.join(project, ".git"), { recursive: true });
      mkdirSync(path.join(home, ".codex"));
      mkdirSync(path.join(project, ".codex"));
      const projectFile = path.join(project, ".codex/config.toml");
      const configure = (model?: string) =>
        writeFileSync(
          path.join(home, ".codex/config.toml"),
          (model ? 'model="' + model + '"\n' : "") +
            "[projects." +
            JSON.stringify(project) +
            ']\ntrust_level="trusted"\n',
        );
      configure(mode === "explicit" ? "astra" : undefined);
      if (mode === "project") writeFileSync(projectFile, 'model="astra"');
      const listModels = vi.fn(async () => ({
        source: "runtime" as const,
        models: [{ id: "astra", isDefault: true, efforts: ["high", "persistent"] }],
        efforts: ["high", "persistent"],
      }));
      const { app, owner } = await setup({
        home: () => home,
        listModels,
        readCliEffort: (provider, options) =>
          readCliEffort(provider, { ...options, env: {}, codexSystemDir: home }),
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: {
          provider: "codex",
          name: "rd-codex",
          access: "workspace",
          cwd: project,
          effort: "high",
        },
      });
      expect(created.statusCode).toBe(201);
      const pathPrefix = "/api/local/agents/" + created.json().agent.id;
      const read = async () =>
        (await app.inject({ method: "GET", url: pathPrefix + "/models", headers: owner })).json()
          .cliEffort.defaultModel ?? null;
      const save = (expectedDefaultModel: string | null, effort: string) =>
        app.inject({
          method: "PUT",
          url: pathPrefix + "/settings",
          headers: owner,
          payload: { expectedModel: null, expectedDefaultModel, effort },
        });
      const original = await read();
      expect(original).toBe(mode === "implicit" ? null : "astra");
      configure("small");
      if (mode === "project") {
        // 项目仍覆盖全局配置，不能仅因全局变更拒绝保存。
        expect((await save(original, "high")).statusCode).toBe(200);
        rmSync(projectFile);
      }
      const rejected = await save(original, "persistent");
      expect(rejected.statusCode).toBe(409);
      expect(rejected.json().code).toBe("LOCAL_AGENT_MODEL_CHANGED");
      expect(
        (await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })).json()
          .agents[0].effort,
      ).toBe("high");
      expect(listModels).toHaveBeenCalledTimes(1);
      expect(await read()).toBe("small");
      expect((await save("small", "high")).statusCode).toBe(200);
      configure();
      expect((await save("small", "high")).statusCode).toBe(409);
      expect((await save(null, "high")).statusCode).toBe(200);
    },
  );

  it.each([
    ["global", "model = "],
    ["trusted project", "model = "],
    ["global", "model = 123"],
    ["global", 'model = ["astra"]'],
    ["trusted project", "model = 123"],
    ["trusted project", 'model = ["astra"]'],
    ["unreadable", ""],
  ] as const)(
    "rejects creation and member writes when the Codex default cannot be read (%s, %s)",
    async (where, contents) => {
      const home = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-invalid-default-")));
      const cwd = path.join(home, "project");
      const user = path.join(home, ".codex/config.toml");
      const project = path.join(cwd, ".codex/config.toml");
      mkdirSync(path.dirname(user));
      mkdirSync(path.dirname(project), { recursive: true });
      mkdirSync(path.join(cwd, ".git"));
      const expectedDefaultModel = where === "trusted project" ? "astra" : null;
      if (expectedDefaultModel)
        writeFileSync(
          user,
          `model="astra"\n[projects.${JSON.stringify(cwd)}]\ntrust_level="trusted"\n`,
        );
      const { app, owner, spawner } = await setup({
        home: () => home,
        readCliEffort: (provider, options) =>
          readCliEffort(provider, { ...options, env: {}, codexSystemDir: home }),
        listModels: async () => ({
          source: "runtime",
          models: [{ id: "astra", isDefault: true, efforts: ["high", "ultra"] }],
          efforts: ["high", "ultra"],
        }),
      });
      const create = (name: string) =>
        app.inject({
          method: "POST",
          url: "/api/local/agents",
          headers: owner,
          payload: {
            provider: "codex",
            access: "workspace",
            cwd,
            name,
            effort: "high",
            expectedDefaultModel,
          },
        });
      const original = await create("first");
      expect(original.statusCode).toBe(201);
      const url = "/api/local/agents/" + original.json().agent.id;
      const save = () =>
        app.inject({
          method: "PUT",
          url: url + "/settings",
          headers: owner,
          payload: { effort: "ultra", expectedModel: null, expectedDefaultModel },
        });
      const list = async () =>
        (await app.inject({ method: "GET", url: url + "/models", headers: owner })).json();
      expect((await list()).defaultModelUnknown).toBeUndefined();
      const file = where === "trusted project" ? project : user;
      if (where === "unreadable") mkdirSync(file);
      else writeFileSync(file, contents);
      const before = spawner.spawn.mock.calls.length;
      expect.soft((await create("second")).statusCode).toBe(409);
      expect.soft((await save()).statusCode).toBe(409);
      expect.soft((await list()).defaultModelUnknown).toBe(true);
      expect.soft(spawner.spawn).toHaveBeenCalledTimes(before);
      const entries = (
        await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })
      ).json().agents;
      expect.soft(entries.map((agent: { effort: string }) => agent.effort)).toEqual(["high"]);
      rmSync(file, { recursive: true });
      expect((await list()).defaultModelUnknown).toBeUndefined();
      expect((await save()).statusCode).toBe(200);
      expect((await create("recovered")).statusCode).toBe(201);
    },
  );

  it("rejects a stale member model before writing the effort or any other setting", async () => {
    const { app, owner } = await setup();
    const agent = (
      await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: {
          provider: "codex",
          name: "rd-codex",
          access: "read-only",
          model: "astra",
          effort: "ultra",
        },
      })
    ).json().agent;
    const update = (payload: Record<string, unknown>) =>
      app.inject({
        method: "PUT",
        url: `/api/local/agents/${agent.id}/settings`,
        headers: owner,
        payload,
      });
    expect(
      (await update({ model: "small", effort: "xhigh", expectedModel: "astra" })).statusCode,
    ).toBe(200);
    for (const expectedModel of ["astra", null]) {
      const stale = await update({
        effort: "persistent",
        expectedModel,
        model: "astra",
        autoSteer: true,
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe("LOCAL_AGENT_MODEL_CHANGED");
    }
    const state = (
      await app.inject({ method: "GET", url: "/api/local/agents", headers: owner })
    ).json();
    expect(state.agents[0]).toMatchObject({
      model: "small",
      effort: "xhigh",
      autoSteer: agent.autoSteer,
    });
    expect((await update({ model: null, effort: null })).statusCode).toBe(200);
    expect((await update({ effort: "ultra", expectedModel: "small" })).statusCode).toBe(409);
    expect((await update({ effort: "high", expectedModel: null })).statusCode).toBe(200);
    // 两个窗口都看到默认模型，另一窗口先把强度改成了新模型不支持的档位。
    expect((await update({ effort: "ultra" })).statusCode).toBe(200);
    for (const expectedEffort of ["high", null]) {
      expect(
        (await update({ model: "small", expectedModel: null, expectedEffort })).statusCode,
      ).toBe(409);
    }
    expect((await update({ model: "astra", expectedEffort: "ultra" })).statusCode).toBe(200);
  });

  it("keeps the reasoning effort in the settings file and applies it on the next turn", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    const { app, owner, spawner } = await setup({ settingsDir });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only" },
    });
    const id = created.json().agent.id as string;
    // 有设置文件时先异步查残留进程，查完才拉起
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    expect(created.json().agent.effort).toBeNull();
    const file = spawner.children[0]!.args.find((arg) =>
      arg.startsWith("--agent-settings="),
    )!.slice("--agent-settings=".length);
    const changed = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { model: "opus", effort: "xhigh" },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().agent).toMatchObject({ model: "opus", effort: "xhigh" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcpDisabled: [],
      model: "opus",
      effort: "xhigh",
    });
    // 改强度不重启进程
    expect(spawner.children).toHaveLength(1);
    // 不是档位名的一律拒绝（防止写进命令行参数）
    const bad = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { effort: "--dangerously-skip-permissions" },
    });
    expect(bad.statusCode).toBe(400);
    const cleared = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${id}/settings`,
      headers: owner,
      payload: { effort: null },
    });
    expect(cleared.json().agent.effort).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: [], model: "opus" });
    const listed = await app.inject({ method: "GET", url: "/api/local/agents", headers: owner });
    expect(listed.json().agents[0].effort).toBeNull();
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("lists Claude's models with its working directory and caches them per directory", async () => {
    const first = mkdtempSync(path.join(tmpdir(), "hive-claude-a-"));
    const second = mkdtempSync(path.join(tmpdir(), "hive-claude-b-"));
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "opus", label: "Opus" }, { id: "claude-opus-5-5" }],
      efforts: ["low", "high"],
    }));
    const { app, owner } = await setup({ listModels });
    const create = async (name: string, cwd: string) =>
      (
        await app.inject({
          method: "POST",
          url: "/api/local/agents",
          headers: owner,
          payload: { provider: "claude", name, access: "workspace", cwd },
        })
      ).json().agent.id as string;
    const a = await create("rd-claude-a", first);
    const b = await create("rd-claude-b", second);
    const get = (id: string) =>
      app.inject({ method: "GET", url: `/api/local/agents/${id}/models`, headers: owner });
    expect((await get(a)).json().models).toHaveLength(2);
    await get(a);
    await get(b);
    expect(listModels).toHaveBeenCalledTimes(2);
    expect(listModels).toHaveBeenNthCalledWith(1, "claude", { cwd: realpathSync(first) });
    expect(listModels).toHaveBeenNthCalledWith(2, "claude", { cwd: realpathSync(second) });
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  });

  it("lists Codex's models with its working directory (project .codex/config.toml)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "hive-codex-"));
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "gpt-6.1-sol", isDefault: true }],
      efforts: ["low", "high"],
    }));
    const { app, owner } = await setup({ listModels });
    const id = (
      await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "codex", name: "rd-codex-a", access: "workspace", cwd },
      })
    ).json().agent.id as string;
    await app.inject({ method: "GET", url: `/api/local/agents/${id}/models`, headers: owner });
    expect(listModels).toHaveBeenCalledWith("codex", { cwd: realpathSync(cwd) });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reports why the model list could not be fetched instead of failing", async () => {
    const { app, owner } = await setup({
      listModels: async () => {
        throw new Error("spawn hive ENOENT");
      },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "codex", name: "rd-codex", access: "read-only" },
    });
    const models = await app.inject({
      method: "GET",
      url: `/api/local/agents/${created.json().agent.id}/models`,
      headers: owner,
    });
    expect(models.statusCode).toBe(200);
    // 拉不到模型也照样给出 Codex 能选的思考强度
    expect(models.json()).toEqual({
      source: "preset",
      models: [],
      efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      error: "spawn hive ENOENT",
    });
  });

  it("previews MCP servers before launch and starts the agent with the unchecked ones off", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    const listMcp = vi.fn<(args: string[]) => Promise<string>>(async () =>
      JSON.stringify({
        servers: [
          { name: "rea", scope: "user", transport: "stdio", enabled: true, configurable: true },
        ],
      }),
    );
    const { app, owner, spawner } = await setup({ settingsDir, listMcp });
    const preview = await app.inject({
      method: "GET",
      url: "/api/local/mcp?provider=claude",
      headers: owner,
    });
    expect(preview.json()).toMatchObject({ supported: true, servers: [{ name: "rea" }] });
    expect(listMcp.mock.calls[0]![0]).toEqual([
      "mcp",
      "list",
      "--provider=claude",
      `--cwd=${homedir()}`,
      "--json",
    ]);
    expect(
      (await app.inject({ method: "GET", url: "/api/local/mcp?provider=nope", headers: owner }))
        .statusCode,
    ).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only", mcpDisabled: ["rea"] },
    });
    expect(created.json().agent.mcpDisabled).toEqual(["rea"]);
    // 有设置文件时先异步查残留进程，查完才拉起
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    const args = spawner.children[0]!.args;
    const file = args
      .find((arg) => arg.startsWith("--agent-settings="))!
      .slice("--agent-settings=".length);
    // 第一次启动就按选择加载，不需要接入后再改一次
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpDisabled: ["rea"] });
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("同样参数的 MCP 列表请求同时到达只起一个 CLI 子进程（issue #24）", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const listMcp = vi.fn<(args: string[]) => Promise<string>>(async () => {
      await gate;
      return JSON.stringify({ servers: [] });
    });
    const { app, owner } = await setup({ settingsDir, listMcp });
    const get = () =>
      app.inject({ method: "GET", url: "/api/local/mcp?provider=claude", headers: owner });
    const pending = [get(), get(), get()];
    await vi.waitFor(() => expect(listMcp).toHaveBeenCalledTimes(1));
    release();
    for (const response of await Promise.all(pending)) expect(response.statusCode).toBe(200);
    expect(listMcp).toHaveBeenCalledTimes(1);
    // 跑完就不再共用：之后的请求照常读最新配置
    expect((await get()).statusCode).toBe(200);
    expect(listMcp).toHaveBeenCalledTimes(2);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("answers a failed or timed-out MCP measurement with a readable error, not an incident", async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-agent-settings-"));
    let failure: Error = Object.assign(
      new Error("Command failed: node cli.js mcp list --measure"),
      {
        code: 1,
        stderr: "\u001b[31mwarn\u001b[0m\nError: 429 rate limited by upstream\n",
      },
    );
    const listMcp = vi.fn<(args: string[]) => Promise<string>>(async (args) => {
      if (args.includes("--measure")) throw failure;
      return JSON.stringify({ servers: [] });
    });
    const { app, owner } = await setup({ settingsDir, listMcp });
    const created = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "claude", name: "rd-claude", access: "read-only" },
    });
    const measure = () =>
      app.inject({
        method: "POST",
        url: `/api/local/agents/${created.json().agent.id}/mcp/measure`,
        headers: owner,
      });
    const failed = await measure();
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({
      code: "LOCAL_AGENT_MCP_LIST_FAILED",
      error: "没能读取这个 Agent 的 MCP 列表：Error: 429 rate limited by upstream",
    });
    expect(failed.body).not.toContain("Command failed");
    failure = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });
    expect((await measure()).json().error).toMatch(/超时（90 秒）/);
    const incidents = await app.inject({
      method: "GET",
      url: "/api/local/incidents",
      headers: owner,
    });
    expect(incidents.json().incidents).toEqual([]);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("validates access, working directory and name before starting anything", async () => {
    const { app, owner, spawner } = await setup();
    const post = (payload: object) =>
      app.inject({ method: "POST", url: "/api/local/agents", headers: owner, payload });

    // 完全访问与工作区一样必须给出工作目录
    expect((await post({ provider: "omp", name: "a", access: "full" })).json().code).toBe(
      "LOCAL_AGENT_CWD_REQUIRED",
    );
    expect((await post({ provider: "omp", name: "a", access: "workspace" })).json().code).toBe(
      "LOCAL_AGENT_CWD_REQUIRED",
    );
    expect(
      (await post({ provider: "omp", name: "a", access: "workspace", cwd: "relative/dir" })).json()
        .code,
    ).toBe("LOCAL_AGENT_CWD_INVALID");
    expect(
      (await post({ provider: "omp", name: "a", access: "workspace", cwd: "/" })).json().code,
    ).toBe("LOCAL_AGENT_CWD_INVALID");
    expect((await post({ provider: "bogus", name: "a", access: "read-only" })).statusCode).toBe(
      400,
    );
    expect(spawner.spawn).not.toHaveBeenCalled();

    const directory = mkdtempSync(path.join(tmpdir(), "hive-local-agent-"));
    try {
      const workspace = await post({
        provider: "omp",
        name: "rd-omp",
        access: "workspace",
        cwd: directory,
      });
      expect(workspace.statusCode).toBe(201);
      expect(workspace.json().agent.cwd).toBe(realpathSync(directory));
      expect(spawner.children[0]!.args).toContain(`--cwd=${realpathSync(directory)}`);
      const duplicate = await post({ provider: "opencode", name: "RD-OMP", access: "read-only" });
      expect(duplicate.statusCode).toBe(409);
      // 手输的 ~ 会被展开
      const tilde = await post({
        provider: "claude",
        name: "rd-home",
        access: "workspace",
        cwd: "~",
      });
      expect(tilde.json().agent.cwd).toBe(realpathSync(homedir()));

      const full = await post({
        provider: "codex",
        name: "rd-codex",
        access: "full",
        cwd: directory,
      });
      expect(full.statusCode).toBe(201);
      expect(full.json().agent).toMatchObject({ access: "full", cwd: realpathSync(directory) });
      expect(spawner.children.at(-1)!.args).toEqual(
        expect.arrayContaining(["--access=full", `--cwd=${realpathSync(directory)}`]),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("browses local directories for the working-directory picker", async () => {
    const { app, owner } = await setup();
    const listing = (
      await app.inject({ method: "GET", url: "/api/local/directories", headers: owner })
    ).json() as { path: string; defaults: { launch: string; home: string } };
    expect(listing.path).toBe(listing.defaults.launch);

    const missing = await app.inject({
      method: "GET",
      url: "/api/local/directories?path=%2Fdefinitely-not-here",
      headers: owner,
    });
    expect(missing.statusCode).toBe(404);
    // drives=1 是 Windows 的「此电脑」；别的系统就是文件系统根目录
    const drives = await app.inject({
      method: "GET",
      url: "/api/local/directories?drives=1",
      headers: owner,
    });
    expect(drives.statusCode).toBe(200);
    expect(drives.json()).toMatchObject(
      process.platform === "win32" ? { path: "", drives: true } : { path: "/", parent: null },
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/local/directories?path=relative",
          headers: owner,
        })
      ).statusCode,
    ).toBe(400);
    // 和其他本机接口一样需要房主凭证
    expect((await app.inject({ method: "GET", url: "/api/local/directories" })).statusCode).toBe(
      401,
    );
  });

  it("reports installed provider CLIs", async () => {
    const beeStatus = new BeeStatusProbe(undefined);
    vi.spyOn(beeStatus, "status").mockResolvedValue({ version: "1.8.0", node: "24.22.3" });
    const { app, owner } = await setup({ beeStatus });
    const providers = (
      await app.inject({ method: "GET", url: "/api/local/providers", headers: owner })
    ).json().providers as Array<{ provider: string; installed: boolean; version: string | null }>;
    expect(providers.find((item) => item.provider === "opencode")).toMatchObject({
      installed: true,
      version: "1.19.4",
    });
    expect(providers.find((item) => item.provider === "codex")?.installed).toBe(false);
    // 内置的 Bee 不在 PATH 上找命令：随包带着、Node 够新就算装了
    expect(providers.find((item) => item.provider === "bee")).toEqual({
      provider: "bee",
      command: "",
      installed: true,
      version: "1.8.0",
    });
  });

  it("says why the built-in Bee can't run when the agents' Node is too old", async () => {
    const beeStatus = new BeeStatusProbe(undefined);
    vi.spyOn(beeStatus, "status").mockResolvedValue({
      version: "1.8.0",
      node: "20.11.1",
      nodeGap: { required: "22.19.0", current: "20.11.1" },
    });
    const { app, owner } = await setup({ beeStatus });
    const providers = (
      await app.inject({ method: "GET", url: "/api/local/providers", headers: owner })
    ).json().providers as Array<{ provider: string }>;
    expect(providers.find((item) => item.provider === "bee")).toEqual({
      provider: "bee",
      command: "",
      installed: false,
      version: "1.8.0",
      nodeGap: { required: "22.19.0", current: "20.11.1" },
    });
  });

  it("reports the built-in Bee installed on the desktop app, whose agent command has no cli entry", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hive-desktop-superhive-"));
    try {
      mkdirSync(path.join(root, "dist", "vendor", "pi"), { recursive: true });
      writeFileSync(path.join(root, "package.json"), '{ "version": "0.7.0" }');
      writeFileSync(
        path.join(root, "dist", "vendor", "pi", "package.json"),
        '{ "version": "1.8.0" }',
      );
      const { app, owner } = await setup({
        cli: {
          command: "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
          args: ["--superhive-cli"],
          packageRoot: root,
          sameNodeAsServer: true,
        },
      });
      const providers = (
        await app.inject({ method: "GET", url: "/api/local/providers", headers: owner })
      ).json().providers as Array<{ provider: string; installed: boolean; version: string | null }>;
      expect(providers.find((item) => item.provider === "bee")).toEqual({
        provider: "bee",
        command: "",
        installed: true,
        version: "1.8.0",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops, starts and removes agents, and terminates them when the server closes", async () => {
    const { app, owner, spawner } = await setup();
    const id = (
      await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "opencode", name: "rd-opencode", access: "read-only" },
      })
    ).json().agent.id as string;

    const stopped = await app.inject({
      method: "POST",
      url: `/api/local/agents/${id}/stop`,
      headers: owner,
    });
    expect(stopped.json().agent.status).toBe("stopped");
    expect(spawner.children[0]!.signals).toEqual(["SIGTERM"]);

    await app.inject({ method: "POST", url: `/api/local/agents/${id}/start`, headers: owner });
    expect(spawner.children).toHaveLength(2);

    await app.close();
    closeApp = undefined;
    expect(spawner.children[1]!.signals).toEqual(["SIGTERM"]);
  });
});

describe("LocalAgentSupervisor", () => {
  function supervisorWith(
    database: HiveDatabase,
    extra: Partial<LocalAgentSupervisorOptions> = {},
  ) {
    const spawner = fakeSpawner();
    const timers = manualTimers();
    let now = 1_000_000;
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
      now: () => now,
      ...extra,
    });
    return { supervisor, spawner, timers, advance: (ms: number) => (now += ms) };
  }

  describe.each(["agy", "gemini"] as const)("%s busy handover", (provider) => {
    it.each(["official", "rotate", "undo", "tools"])(
      "protects the running model during %s",
      async (scenario) => {
        const database = new HiveDatabase(":memory:");
        const home = mkdtempSync(path.join(tmpdir(), "hive-google-handover-"));
        try {
          const store = new RuntimeProfileStore({
            db: database.connection(),
            box: new SecretBox(Buffer.alloc(32, 7)),
            credentials: new RuntimeCredentialStore({ home, env: {} }),
          });
          const gateway = store.create(provider, {
            name: "Work",
            baseUrl: "https://company.example",
            apiKey: "example-work",
          });
          const busy = new Set(["worker"]);
          const options = {
            runtimeProfiles: store,
            settingsDir: home,
            findStrays: async () => [],
            busyAgentNames: () => busy,
          };
          const first = supervisorWith(database, options);
          const { id } = first.supervisor.create({
            name: "worker",
            provider,
            access: "read-only",
            profileId: gateway,
            hiveTools: "compact",
            model: "old",
          });
          const fileModel = () =>
            JSON.parse(readFileSync(path.join(home, id + ".json"), "utf8")).model;
          await vi.waitFor(() => expect(first.spawner.children).toHaveLength(1));
          const child = first.spawner.children[0]!;
          if (scenario === "rotate") {
            store.update(provider, gateway, { apiKey: "rotated-example" });
            first.supervisor.googleProfilesChanged(provider, gateway, true);
          } else if (scenario === "tools")
            first.supervisor.updateSettings(id, { hiveTools: "full" });
          else first.supervisor.updateSettings(id, { profileId: "official" });
          first.supervisor.detach();
          const adopted = Object.assign(new FakeChild(child.pid, "node", child.args, {}), {
            commandLine: child.args.join(" "),
          });
          const second = supervisorWith(database, { ...options, adopt: async () => adopted });
          await second.supervisor.start();
          const { supervisor } = second;
          expect(supervisor.get(id).profilePendingRestart).toBe(true);
          supervisor.updateSettings(id, { model: "next" });
          expect(fileModel()).toBe(scenario === "tools" ? "next" : "old");
          expect(adopted.signals).toEqual([]);
          if (scenario === "undo") {
            const restored = supervisor.updateSettings(id, { profileId: gateway });
            expect(restored.model).toBe("old");
            expect(restored.profilePendingRestart).toBeFalsy();
            expect(fileModel()).toBe("old");
          }
          busy.clear();
          await supervisor.checkUpdates();
          if (scenario === "undo") expect(second.spawner.children).toHaveLength(0);
          else {
            await vi.waitFor(() => expect(second.spawner.children).toHaveLength(1));
            expect(fileModel()).toBe("next");
          }
          await supervisor.shutdown();
        } finally {
          database.close();
          rmSync(home, { recursive: true, force: true });
        }
      },
    );
  });

  it.each(["agy", "gemini"] as const)(
    "keeps the running %s model until idle and never restores it after a credential change",
    async (provider) => {
      const database = new HiveDatabase(":memory:");
      const home = mkdtempSync(path.join(tmpdir(), "hive-google-models-"));
      try {
        const store = new RuntimeProfileStore({
          db: database.connection(),
          box: new SecretBox(Buffer.alloc(32, 7)),
          credentials: new RuntimeCredentialStore({ home, env: {} }),
        });
        const gateway = store.create(provider, {
          name: "Work",
          baseUrl: "https://company.example",
          apiKey: "example-work",
        });
        const busy = new Set(["worker"]);
        const {
          supervisor,
          spawner: { children },
        } = supervisorWith(database, {
          runtimeProfiles: store,
          settingsDir: home,
          findStrays: async () => [],
          busyAgentNames: () => busy,
        });
        const { id } = supervisor.create({
          name: "worker",
          provider,
          access: "read-only",
          profileId: gateway,
          model: "first-only",
        });
        const fileModel = () =>
          JSON.parse(readFileSync(path.join(home, id + ".json"), "utf8")).model;
        await vi.waitFor(() => expect(children).toHaveLength(1));
        supervisor.updateSettings(id, { profileId: "official" });
        expect(supervisor.updateSettings(id, { profileId: gateway }).model).toBe("first-only");
        expect(supervisor.get(id).profilePendingRestart).toBeFalsy();
        supervisor.updateSettings(id, { profileId: "official", hiveTools: "compact" });
        store.update(provider, gateway, { apiKey: "rotated-work" });
        supervisor.googleProfilesChanged(provider, gateway, true);
        const pending = supervisor.updateSettings(id, { profileId: gateway });
        expect(pending).toMatchObject({ model: null, profilePendingRestart: true });
        expect(children).toHaveLength(1);
        expect(fileModel()).toBe("first-only");
        busy.clear();
        await supervisor.checkUpdates();
        await vi.waitFor(() => expect(children).toHaveLength(2));
        expect(fileModel()).toBeUndefined();
        expect(children[1]!.env.GEMINI_API_KEY).toBe("rotated-work");
        expect(children[1]!.args).toContain(
          "--google-profile=" + provider + ":" + store.profileStamp(provider, gateway) + ":compact",
        );
        await supervisor.shutdown();
      } finally {
        database.close();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it.each(["busy", "idle", "stopped"])(
    "resets vendor models for both fixed and following %s agents",
    async (phase) => {
      const database = new HiveDatabase(":memory:");
      const home = mkdtempSync(path.join(tmpdir(), "hive-profile-models-"));
      try {
        const store = new RuntimeProfileStore({
          db: database.connection(),
          box: new SecretBox(Buffer.alloc(32, 7)),
          credentials: new RuntimeCredentialStore({
            home,
            env: {},
            claudeManagedSettings: path.join(home, "managed.json"),
          }),
        });
        const gateway = store.create("claude", {
          name: "Work",
          baseUrl: "https://company.example",
          apiKey: "example-work",
        });
        store.setHiveDefault(gateway);
        const busy = new Set(phase === "busy" ? ["fixed", "follow"] : []);
        const {
          supervisor,
          spawner: { children },
        } = supervisorWith(database, {
          runtimeProfiles: store,
          settingsDir: home,
          findStrays: async () => [],
          busyAgentNames: () => busy,
        });
        const agents = ["fixed", "follow"].map((name) =>
          supervisor.create({
            name,
            provider: "claude",
            access: "read-only",
            profileId: name === "fixed" ? gateway : "default",
            model: "company-only",
          }),
        );
        const fileModel = (id: string) =>
          JSON.parse(readFileSync(path.join(home, id + ".json"), "utf8")).model;
        await vi.waitFor(() => expect(children).toHaveLength(2));
        for (const { id } of agents) {
          expect(fileModel(id)).toBe("company-only");
          if (phase === "stopped") await supervisor.stop(id);
        }
        supervisor.updateSettings(agents[0]!.id, { profileId: "official" });
        store.setHiveDefault("official");
        supervisor.profilesChanged();
        for (const { id } of agents) {
          expect(supervisor.get(id).model).toBeNull();
          if (phase === "busy") {
            supervisor.updateSettings(id, { cacheTtl: "1h" });
            expect(fileModel(id)).toBe("company-only");
          } else if (phase === "stopped") supervisor.startAgent(id);
        }
        if (phase === "busy") {
          expect(children).toHaveLength(2);
          busy.clear();
          await supervisor.checkUpdates();
        }
        await vi.waitFor(() => expect(children).toHaveLength(4));
        for (const { id } of agents) expect(fileModel(id)).toBeUndefined();
        for (const child of children.slice(2)) {
          expect(child.env.HIVE_CLAUDE_PROFILE).toBe("official");
          expect(child.args.join(" ")).not.toContain("company-only");
        }
        await supervisor.shutdown();
      } finally {
        database.close();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("isolates Claude profiles, defers busy switches and preserves pinned and legacy agents", async () => {
    const database = new HiveDatabase(":memory:");
    const home = mkdtempSync(path.join(tmpdir(), "hive-claude-dev-"));
    try {
      const credentials = new RuntimeCredentialStore({
        home,
        env: {
          ANTHROPIC_BASE_URL: "https://terminal.example",
          ANTHROPIC_API_KEY: "terminal",
          CLAUDE_CODE_USE_BEDROCK: "1",
        },
        claudeManagedSettings: path.join(home, "managed-settings.json"),
      });
      const runtimeProfiles = new RuntimeProfileStore({
        db: database.connection(),
        credentials,
        box: new SecretBox(Buffer.alloc(32, 7)),
      });
      const company = runtimeProfiles.create("claude", {
        name: "Company",
        baseUrl: "https://company.example",
        apiKey: "company-key",
      });
      const personal = runtimeProfiles.create("claude", {
        name: "Personal",
        baseUrl: "https://api.anthropic.com",
        apiKey: "personal-key",
      });
      runtimeProfiles.setHiveDefault(company);
      const busy = new Set(["follow"]);
      const onProfileChanged = vi.fn();
      const {
        supervisor,
        spawner: { spawn, children },
      } = supervisorWith(database, {
        runtimeProfiles,
        onProfileChanged,
        busyAgentNames: () => busy,
      });
      const create = (name: string, profileId?: string) =>
        supervisor.create({
          provider: "claude",
          name,
          access: "workspace",
          cwd: home,
          ...(profileId ? { profileId } : {}),
        });
      const follow = create("follow");
      const fixed = create("fixed", company);
      supervisor.updateSettings(follow.id, { model: "company-follow" });
      supervisor.updateSettings(fixed.id, { model: "company-fixed" });
      supervisor.updateSettings(fixed.id, { profileId: "default" });
      supervisor.updateSettings(fixed.id, { profileId: company });
      expect(supervisor.get(fixed.id).model).toBe("company-fixed");
      create("account", "official");
      create("legacy", "cli");
      expect(follow).toMatchObject({ profileId: "default", resolvedProfileId: company });
      expect(children[0]?.env).toMatchObject({
        ANTHROPIC_BASE_URL: "https://company.example",
        ANTHROPIC_AUTH_TOKEN: "company-key",
      });
      expect(children[2]?.env).toMatchObject({ HIVE_CLAUDE_PROFILE: "official" });
      expect(children[2]?.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
      expect(children[3]?.env).not.toHaveProperty("HIVE_CLAUDE_PROFILE");
      expect(spawn.mock.calls[2]?.[2].unsetEnv).toEqual(
        expect.arrayContaining([
          "CLAUDE_CODE_USE_BEDROCK",
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_BASE_URL",
        ]),
      );
      expect(
        JSON.stringify([children.map((c) => c.args), database.listLocalAgents()]),
      ).not.toContain("company-key");
      onProfileChanged.mockClear();
      runtimeProfiles.setHiveDefault(personal);
      supervisor.profilesChanged();
      expect(supervisor.get(follow.id).profilePendingRestart).toBe(true);
      expect(supervisor.get(follow.id).model).toBeNull();
      expect(supervisor.get(fixed.id).model).toBe("company-fixed");
      expect(children).toHaveLength(4);
      runtimeProfiles.setHiveDefault(company);
      supervisor.profilesChanged();
      expect(supervisor.get(follow.id).restartWhenIdle).toBeUndefined();
      expect(supervisor.get(follow.id).model).toBe("company-follow");
      supervisor.updateSettings(follow.id, { access: "read-only" });
      runtimeProfiles.setHiveDefault(personal);
      supervisor.profilesChanged();
      supervisor.updateSettings(follow.id, { access: "workspace" });
      expect(supervisor.get(follow.id).restartWhenIdle).toBe(true);
      busy.clear();
      await supervisor.checkUpdates();
      await vi.waitFor(() => expect(children).toHaveLength(5));
      expect(children[4]?.env).toMatchObject({ ANTHROPIC_API_KEY: "personal-key" });
      expect(children[4]?.args.join(" ")).not.toContain("company-follow");
      expect(onProfileChanged.mock.calls).toEqual([["follow"]]);
      expect(children.slice(1, 4).every((c) => !c.signals.length)).toBe(true);
      expect(supervisor.get(follow.id).profilePendingRestart).toBeUndefined();
      supervisor.updateSettings(fixed.id, { profileId: "official" });
      await vi.waitFor(() => expect(children[5]?.env.HIVE_CLAUDE_PROFILE).toBe("official"));
      expect(database.listLocalAgents().find((a) => a.name === "fixed")).toMatchObject({
        profileId: "official",
        launchedProfile: "official",
        model: null,
      });
      expect(() => supervisor.updateSettings(fixed.id, { profileId: "missing" })).toThrow();
      expect(supervisor.get(fixed.id).profileId).toBe("official");
      mkdirSync(path.join(home, ".claude"));
      writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://terminal.example" } }),
      );
      expect(runtimeProfiles.claudeLaunch("official", home)?.set).toMatchObject({
        HIVE_CLAUDE_PROFILE: "official",
      });
      const project = path.join(home, "project");
      mkdirSync(path.join(project, ".claude"), { recursive: true });
      writeFileSync(
        path.join(project, ".claude", "settings.json"),
        JSON.stringify({ apiKeyHelper: "example" }),
      );
      expect(() =>
        supervisor.create({
          provider: "claude",
          name: "conflict",
          profileId: company,
          access: "workspace",
          cwd: project,
        }),
      ).toThrow();
      expect(() => supervisor.updateSettings(follow.id, { cwd: project })).toThrow();
      expect(database.listLocalAgents()).toHaveLength(4);
    } finally {
      database.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("persists the launch effort without a separate settings update", () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor } = supervisorWith(database);
    supervisor.create({
      provider: "codex",
      name: "fixture",
      access: "read-only",
      effort: "persistent",
    });
    expect(database.listLocalAgents()[0]).toMatchObject({ effort: "persistent" });
    database.close();
  });

  it("stores Claude's context settings so they survive a server restart", () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor } = supervisorWith(database);
    const agent = supervisor.create({ provider: "claude", name: "rd-claude", access: "read-only" });
    supervisor.updateSettings(agent.id, { compactWindow: 600_000, cacheTtl: "5m" });
    expect(database.listLocalAgents()[0]).toMatchObject({ compactWindow: 600_000, cacheTtl: "5m" });
    supervisor.updateSettings(agent.id, { compactWindow: "auto" });
    expect(database.listLocalAgents()[0]).toMatchObject({ compactWindow: "auto", cacheTtl: "5m" });
    supervisor.updateSettings(agent.id, { compactWindow: null, cacheTtl: null });
    expect(database.listLocalAgents()[0]).toMatchObject({ compactWindow: null, cacheTtl: null });
  });

  it("records the pid once a Windows background launch reports it", async () => {
    const database = new HiveDatabase(":memory:");
    let reportPid!: (pid: number | undefined) => void;
    const late = new FakeChild(0, "node", [], {});
    const handle: ChildHandle = {
      get pid() {
        return undefined;
      },
      pidReady: new Promise((resolve) => (reportPid = resolve)),
      onOutput: (listener) => late.onOutput(listener),
      onExit: (listener) => late.onExit(listener),
      kill: (signal) => late.kill(signal),
    };
    const { supervisor } = supervisorWith(database, { spawn: vi.fn<SpawnAgent>(() => handle) });
    const agent = supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    expect(supervisor.get(agent.id).pid).toBeNull();
    expect(database.listLocalAgents()[0]?.pid).toBeNull();
    reportPid(4321);
    await Promise.resolve();
    await Promise.resolve();
    expect(supervisor.get(agent.id).pid).toBe(4321);
    expect(database.listLocalAgents()[0]?.pid).toBe(4321);
  });

  it("starts agents with the runtime list's PATH and only spawns once that PATH is known", async () => {
    const database = new HiveDatabase(":memory:");
    let resolvePath!: (value: string | undefined) => void;
    const commandPath = vi.fn(
      () => new Promise<string | undefined>((resolve) => (resolvePath = resolve)),
    );
    const { supervisor, spawner } = supervisorWith(database, { commandPath });
    const agent = supervisor.create({ provider: "kimi", name: "rd-kimi", access: "read-only" });
    // 查 PATH 期间显示「启动中」，还没拉起
    expect(spawner.spawn).not.toHaveBeenCalled();
    expect(supervisor.get(agent.id).status).toBe("starting");
    resolvePath("/usr/bin:/bin:/Users/rd/.kimi-code/bin");
    await vi.waitFor(() => expect(spawner.spawn).toHaveBeenCalledTimes(1));
    expect(spawner.children[0]!.env).toEqual({
      PATH: "/usr/bin:/bin:/Users/rd/.kimi-code/bin",
      HIVE_AGENT_TOKEN: "join-token",
      HIVE_AGENT_LAUNCH_ID: expect.stringMatching(/^[\da-f-]{36}$/),
      HIVE_SUPERVISOR_PID: String(process.pid),
    });

    // 查 PATH 期间被停止：查完作废，不再拉起
    await supervisor.stop(agent.id);
    supervisor.startAgent(agent.id);
    await supervisor.stop(agent.id);
    resolvePath("/usr/bin:/bin");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spawner.spawn).toHaveBeenCalledTimes(1);
    expect(supervisor.get(agent.id).status).toBe("stopped");
  });

  it("falls back to the Server's own PATH when the login PATH can't be read", async () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor, spawner } = supervisorWith(database, {
      commandPath: async () => {
        throw new Error("shell timed out");
      },
    });
    supervisor.create({ provider: "kimi", name: "rd-kimi", access: "read-only" });
    await vi.waitFor(() => expect(spawner.spawn).toHaveBeenCalledTimes(1));
    expect(spawner.children[0]!.env).not.toHaveProperty("PATH");
  });

  it("probes runtimes and brings agents into other rooms on the same PATH", async () => {
    const database = new HiveDatabase(":memory:");
    const probed: Array<{ command: string; path: string | undefined }> = [];
    const { supervisor } = supervisorWith(database, {
      commandPath: async () => "/usr/bin:/bin:/Users/rd/.kimi-code/bin",
      probe: async (command, env) => {
        probed.push({ command, path: env?.PATH });
        return { installed: command === "kimi", version: null };
      },
      proxyEnv: () => ({ set: { HTTPS_PROXY: "http://127.0.0.1:7890" }, unset: [] }),
    });
    const providers = await supervisor.providers();
    expect(providers.find((item) => item.provider === "kimi")?.installed).toBe(true);
    expect(probed.find((item) => item.command === "kimi")?.path).toBe(
      "/usr/bin:/bin:/Users/rd/.kimi-code/bin",
    );
    const launcher = await supervisor.remoteJoinLauncher();
    expect(launcher.env.PATH).toBe("/usr/bin:/bin:/Users/rd/.kimi-code/bin");
    expect(launcher.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  });

  it("marks runtimes older than Hive can drive, but still as installed", async () => {
    const versions: Record<string, string> = {
      kimi: "kimi, version 2.4.1",
      "kiro-cli": "kiro-cli 3.8.2",
      codex: "codex-cli 0.104.0",
    };
    const { supervisor } = supervisorWith(new HiveDatabase(":memory:"), {
      probe: async (command) => ({
        installed: command in versions,
        version: versions[command] ?? null,
      }),
    });
    const providers = await supervisor.providers();
    const find = (provider: string) => providers.find((item) => item.provider === provider)!;
    expect(find("kimi")).toMatchObject({
      installed: true,
      tooOld: { required: "2.5.0", current: "2.4.1" },
    });
    expect(find("codex").tooOld).toEqual({ required: "0.105.0", current: "0.104.0" });
    expect(find("kiro")).toMatchObject({ command: "kiro-cli", installed: true });
    expect(find("kiro")).not.toHaveProperty("tooOld");
    expect(find("qwen")).toMatchObject({ installed: false });
    expect(find("qwen")).not.toHaveProperty("tooOld");
  });

  describe("parent agent session stamps", () => {
    // 拉起 Server 的那个 Claude Code / Codex 会话留下的印记（rd-claude #12476）；行为开关照留
    const inherited = {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "parent-session",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/parent.sock",
      CODEX_THREAD_ID: "parent-thread",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000",
    };
    const stamps = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET"];
    let saved: Record<string, string | undefined> = {};
    afterEach(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      saved = {};
    });
    function inherit() {
      for (const [key, value] of Object.entries(inherited)) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
    }

    it("does not hand them to the agent process it spawns", async () => {
      inherit();
      const dir = mkdtempSync(path.join(tmpdir(), "hive-agent-env-"));
      try {
        const out = path.join(dir, "env.json");
        const child = defaultSpawnAgent(
          process.execPath,
          [
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env)))`,
          ],
          { cwd: dir, env: { HIVE_AGENT_TOKEN: "join-token", CODEX_THREAD_ID: "deliberate" } },
        );
        await new Promise<void>((resolve) => child.onExit(() => resolve()));
        const names = JSON.parse(readFileSync(out, "utf8")) as string[];
        for (const name of stamps) expect(names).not.toContain(name);
        // 这次拉起显式给的同名变量、人有意设的行为开关照样带上
        expect(names).toEqual(
          expect.arrayContaining([
            "HIVE_AGENT_TOKEN",
            "CODEX_THREAD_ID",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
          ]),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("probes runtimes and launches agents into other rooms without them", async () => {
      inherit();
      const database = new HiveDatabase(":memory:");
      const probed: NodeJS.ProcessEnv[] = [];
      const { supervisor } = supervisorWith(database, {
        probe: async (_command, env) => {
          if (env) probed.push(env);
          return { installed: true, version: null };
        },
      });
      await supervisor.providers();
      expect(probed.length).toBeGreaterThan(0);
      for (const env of probed) for (const name of stamps) expect(env).not.toHaveProperty(name);
      const launcher = await supervisor.remoteJoinLauncher();
      for (const name of stamps) expect(launcher.env).not.toHaveProperty(name);
      expect(launcher.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("64000");
      expect(launcher.env.PATH).toBe(process.env.PATH);
      // Server 自己的环境不动（入口那次删除在 index.ts）
      expect(process.env.CLAUDECODE).toBe("1");
    });
  });

  describe("server-only variables", () => {
    // 桌面端、hive start、pnpm dev 设给 Server 的数据库、口令等：Agent 里跑换了端口的 pnpm dev 时
    // 继承来的 HIVE_DATABASE 会被当成自己设的，直接打开这台 Server 的真实数据库（rd-claude #16952）
    const serverOnly = {
      HIVE_DATABASE: "/real/home/.superhive/hive.sqlite",
      HIVE_PORT: "8787",
      HIVE_INSTANCE_ID: "server-instance",
      HIVE_SHUTDOWN_TOKEN: "shutdown-secret",
      HIVE_TOKEN: "join-secret",
      HIVE_STATIC_DIR: "/app/web",
      HIVE_LAUNCH_DIR: "/real/home",
    };
    const kept = { HIVE_LOCAL_AGENT_CLI: '["/app/SuperHive","--cli"]', HIVE_BEE_HOME: "/bee" };
    let saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const [key, value] of Object.entries({ ...serverOnly, ...kept })) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
    });
    afterEach(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      saved = {};
    });

    it("are not handed to the agent process it spawns", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "hive-agent-env-"));
      try {
        const out = path.join(dir, "env.json");
        const child = defaultSpawnAgent(
          process.execPath,
          [
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env)))`,
          ],
          {
            cwd: dir,
            env: { HIVE_AGENT_TOKEN: "agent-token", HIVE_SUPERVISOR_PID: "1" },
            unsetEnv: ["HTTPS_PROXY"],
          },
        );
        await new Promise<void>((resolve) => child.onExit(() => resolve()));
        const names = JSON.parse(readFileSync(out, "utf8")) as string[];
        for (const name of Object.keys(serverOnly)) expect(names).not.toContain(name);
        expect(names).toEqual(
          expect.arrayContaining(["HIVE_AGENT_TOKEN", "HIVE_SUPERVISOR_PID", ...Object.keys(kept)]),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("are left out of probes and agents taken into other rooms", async () => {
      const database = new HiveDatabase(":memory:");
      const probed: NodeJS.ProcessEnv[] = [];
      const { supervisor } = supervisorWith(database, {
        probe: async (_command, env) => {
          if (env) probed.push(env);
          return { installed: true, version: null };
        },
      });
      await supervisor.providers();
      expect(probed.length).toBeGreaterThan(0);
      for (const env of probed)
        for (const name of Object.keys(serverOnly)) expect(env).not.toHaveProperty(name);
      const launcher = await supervisor.remoteJoinLauncher();
      for (const name of Object.keys(serverOnly)) expect(launcher.env).not.toHaveProperty(name);
      expect(launcher.env.HIVE_LOCAL_AGENT_CLI).toBe(kept.HIVE_LOCAL_AGENT_CLI);
      // Server 自己还要用（hive web-update 认实例）
      expect(process.env.HIVE_SHUTDOWN_TOKEN).toBe("shutdown-secret");
    });
  });

  it("tells a CLI that's there but won't run apart from one that isn't installed", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-provider-probe-")));
    const win = process.platform === "win32";
    try {
      if (win) {
        const shim = (root: string, name: string, body: string) => {
          writeFileSync(path.join(root, `${name}.cmd`), `@node "%~dp0\\${name}.cjs" %*\r\n`);
          writeFileSync(
            path.join(root, `${name}.cjs`),
            'if (process.argv[2] !== "--version") process.exit(7);\n' + body,
          );
        };
        // Server 的 Path 上有另一个版本，探测时要用 commandPath 指定的那份。
        const parent = path.join(dir, "server path");
        mkdirSync(parent);
        shim(parent, "kimi", 'console.log("kimi, version 0.0.1")');
        vi.stubEnv("Path", undefined);
        vi.stubEnv("Path", parent);
        vi.stubEnv("PATHEXT", ".EXE;.CMD;.BAT;.COM");
        shim(dir, "kimi", 'console.log("kimi, version 2.9.0")');
        shim(
          dir,
          "codex",
          'console.error("No version is set for command codex"); process.exit(126)',
        );
        writeFileSync(path.join(dir, "grok.cmd"), "@echo unknown shim\r\n");
      } else {
        const script = (name: string, body: string, mode = 0o755) => {
          writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
          chmodSync(path.join(dir, name), mode);
        };
        script("kimi", 'echo "kimi, version 2.9.0"');
        // 坏掉的 asdf 垫片：退出码 126
        script("codex", 'echo "No version is set for command codex" >&2; exit 126');
        // 没有执行权限
        script("grok", 'echo "grok 1.0.98"', 0o644);
      }
      const database = new HiveDatabase(":memory:");
      const { supervisor } = supervisorWith(database, {
        probe: defaultProbe,
        commandPath: async () => dir,
        // 不让本机的 ANTHROPIC_API_KEY 给下方的未安装结果加上计费提示。
        claudeKeyConfigured: () => true,
      });
      const providers = await supervisor.providers();
      const find = (name: string) => providers.find((item) => item.provider === name);
      expect(find("kimi")).toMatchObject({ installed: true, version: "kimi, version 2.9.0" });
      if (win) {
        expect(await defaultProbe("kimi")).toEqual({
          installed: true,
          version: "kimi, version 0.0.1",
        });
      }
      expect(find("codex")).toMatchObject({ installed: false, version: null });
      expect(find("codex")?.error).toContain("No version is set for command codex");
      expect(find("grok")).toMatchObject({
        installed: false,
        version: null,
        error: win ? expect.stringContaining("grok.cmd") : "EACCES",
      });
      // 哪里都找不到：只是没装，不带原因
      expect(find("claude")).toEqual({
        provider: "claude",
        command: "claude",
        installed: false,
        version: null,
      });
    } finally {
      if (win) vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes at most three runtimes at once when probing by command name", async () => {
    const database = new HiveDatabase(":memory:");
    let running = 0;
    let peak = 0;
    const { supervisor } = supervisorWith(database, {
      probe: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running -= 1;
        return { installed: true, version: "1.0.0" };
      },
    });
    const providers = await supervisor.providers();
    // 除了内置的 Bee 都按命令名探测，全都装了
    expect(providers.filter((item) => item.provider !== "bee" && item.installed)).toHaveLength(
      Object.keys(PROVIDER_COMMANDS).length - 1,
    );
    expect(peak).toBe(3);
  });

  it("answers from the Agent 运行时 detection when it has one, and probes by name if that fails", async () => {
    const database = new HiveDatabase(":memory:");
    const probe = vi.fn(async (command: string) =>
      command === "claude"
        ? { installed: true, version: "2.1.0 (Claude Code)" }
        : { installed: false, version: null },
    );
    let fail = false;
    const { supervisor } = supervisorWith(database, {
      probe,
      launchTargets: async () => {
        if (fail) throw new Error("shell timed out");
        return {
          kimi: {
            path: "/Users/rd/.kimi-code/bin/kimi",
            realPath: "/Users/rd/.kimi-code/bin/kimi",
            version: "2.9.0",
            runnable: true,
            source: "native",
            pathDefault: true,
          },
          codex: {
            path: "/Users/rd/.asdf/shims/codex",
            realPath: "/Users/rd/.asdf/shims/codex",
            version: null,
            runnable: false,
            error: "No version is set for command codex",
            source: "unknown",
            pathDefault: true,
          },
        };
      },
    });
    const providers = await supervisor.providers();
    const find = (name: string) => providers.find((item) => item.provider === name);
    expect(find("kimi")).toEqual({
      provider: "kimi",
      command: "kimi",
      installed: true,
      version: "2.9.0",
      path: "/Users/rd/.kimi-code/bin/kimi",
    });
    expect(find("codex")).toEqual({
      provider: "codex",
      command: "codex",
      installed: false,
      version: null,
      path: "/Users/rd/.asdf/shims/codex",
      error: "No version is set for command codex",
    });
    expect(find("claude")).toEqual({
      provider: "claude",
      command: "claude",
      installed: false,
      version: null,
    });
    expect(probe).not.toHaveBeenCalled();
    // 没另外缓存：那边重新检测过，这边马上跟着变；那边出错就按命令名探测
    fail = true;
    expect((await supervisor.providers()).find((item) => item.provider === "claude")).toMatchObject(
      { installed: true },
    );
    expect(probe).toHaveBeenCalled();
  });

  it("marks runtimes too old for Hive from the Agent 运行时 detection as well", async () => {
    const database = new HiveDatabase(":memory:");
    const probe = vi.fn(async () => ({ installed: false, version: null }));
    const native = (tool: string, version: string) => ({
      path: `/Users/rd/.local/bin/${tool}`,
      realPath: `/Users/rd/.local/bin/${tool}`,
      version,
      runnable: true,
      source: "native" as const,
      pathDefault: true,
    });
    const { supervisor } = supervisorWith(database, {
      probe,
      // 共享检测给的 version 是 VERSION_RE 取出来的纯版本号
      launchTargets: async () => ({
        kiro: native("kiro-cli", "3.0.9"),
        qwen: native("qwen", "0.29.4"),
        codex: native("codex", "0.104.0"),
      }),
    });
    const providers = await supervisor.providers();
    const find = (name: string) => providers.find((item) => item.provider === name)!;
    expect(find("kiro")).toEqual({
      provider: "kiro",
      command: "kiro-cli",
      installed: true,
      version: "3.0.9",
      path: "/Users/rd/.local/bin/kiro-cli",
      tooOld: { required: "3.1.0", current: "3.0.9" },
    });
    expect(find("codex").tooOld).toEqual({ required: "0.105.0", current: "0.104.0" });
    expect(find("qwen")).toMatchObject({ installed: true, version: "0.29.4" });
    expect(find("qwen")).not.toHaveProperty("tooOld");
    expect(probe).not.toHaveBeenCalled();
  });

  it("only flags API key billing for Claude Code when nothing else decides the account", () => {
    expect(claudeApiKeyEnv({ ANTHROPIC_API_KEY: "sk-ant-1" }, false)).toBe("ANTHROPIC_API_KEY");
    expect(claudeApiKeyEnv({ ANTHROPIC_API_KEY: "  " }, false)).toBeUndefined();
    expect(claudeApiKeyEnv({}, false)).toBeUndefined();
    // 运行时配置里自己填了 key
    expect(claudeApiKeyEnv({ ANTHROPIC_API_KEY: "sk-ant-1" }, true)).toBeUndefined();
    // ANTHROPIC_AUTH_TOKEN 优先级更高，是特意配的网关
    expect(
      claudeApiKeyEnv({ ANTHROPIC_API_KEY: "sk-ant-1", ANTHROPIC_AUTH_TOKEN: "t" }, false),
    ).toBeUndefined();
    // 走云厂商的账号；写成 0 / false 的不算开着
    expect(
      claudeApiKeyEnv({ ANTHROPIC_API_KEY: "sk-ant-1", CLAUDE_CODE_USE_BEDROCK: "1" }, false),
    ).toBeUndefined();
    expect(
      claudeApiKeyEnv({ ANTHROPIC_API_KEY: "sk-ant-1", CLAUDE_CODE_USE_VERTEX: "0" }, false),
    ).toBe("ANTHROPIC_API_KEY");
  });

  it("hands its agents over to the next Server and the next Server adopts them by pid", async () => {
    const database = new HiveDatabase(":memory:");
    const first = supervisorWith(database);
    const agent = first.supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    const child = first.spawner.children[0]!;
    const launch = child.env.HIVE_AGENT_LAUNCH_ID!;
    expect(database.matchLocalLaunch(agent.name, agent.provider, launch)).toBe(agent.id);
    // 换代：只停止跟踪，不结束进程；进程号留在库里
    first.supervisor.detach();
    expect(child.signals).toEqual([]);
    expect(child.released).toBe(true);
    expect(database.listLocalAgents()[0]?.pid).toBe(child.pid);

    const adopted = new FakeChild(child.pid, "node", [], {});
    const adopt = vi.fn(async () => adopted);
    const second = supervisorWith(database, { adopt });
    await second.supervisor.start();
    expect(adopt).toHaveBeenCalledWith(child.pid, { name: "rd-omp" });
    expect(second.spawner.spawn).not.toHaveBeenCalled();
    expect(second.supervisor.get(agent.id).pid).toBe(child.pid);
    expect(second.supervisor.logs(agent.id).join("\n")).toContain("接管仍在运行的 rd-omp");
    expect(database.matchLocalLaunch(agent.name, agent.provider, launch)).toBe(agent.id);

    // 接管来的进程退出后照常按崩溃处理并重启
    adopted.exit(1);
    expect(second.supervisor.get(agent.id).status).toBe("restarting");
    expect(database.matchLocalLaunch(agent.name, agent.provider, launch)).toBeUndefined();
    second.timers.fireNext();
    expect(second.spawner.spawn).toHaveBeenCalledTimes(1);
    const nextLaunch = second.spawner.children[0]!.env.HIVE_AGENT_LAUNCH_ID!;
    expect(nextLaunch).not.toBe(launch);
    expect(database.matchLocalLaunch(agent.name, agent.provider, nextLaunch)).toBe(agent.id);
    expect(database.matchLocalLaunch(agent.name, agent.provider, launch)).toBeUndefined();
    database.close();
  });

  it("starts a fresh process when the recorded one is gone, and stops a leftover that should not run", async () => {
    const database = new HiveDatabase(":memory:");
    const first = supervisorWith(database);
    const running = first.supervisor.create({ provider: "omp", name: "a", access: "read-only" });
    const stopped = first.supervisor.create({ provider: "omp", name: "b", access: "read-only" });
    first.supervisor.detach();
    database.setLocalAgentAutostart(stopped.id, false);

    const leftover = new FakeChild(1001, "node", [], {});
    const second = supervisorWith(database, {
      adopt: async (pid) => (pid === 1001 ? leftover : undefined),
    });
    await second.supervisor.start();
    // a 的旧进程已经不在：另起一个，并清掉旧进程号
    expect(second.spawner.spawn).toHaveBeenCalledTimes(1);
    expect(second.supervisor.get(running.id).pid).toBe(second.spawner.children[0]!.pid);
    // b 已被手动停止：留下的进程结束掉
    expect(leftover.signals).toEqual(["SIGTERM"]);
    expect(second.supervisor.get(stopped.id).status).toBe("stopped");
    database.close();
  });

  it("restarts with exponential backoff and stops after repeated crashes", () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor, spawner, timers, advance } = supervisorWith(database);
    const agent = supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });

    const delays: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      spawner.children.at(-1)!.print("Error: 未登录，请先运行 omp 配置模型\n");
      spawner.children.at(-1)!.exit(1);
      expect(supervisor.get(agent.id).status).toBe("restarting");
      advance(1_000);
      delays.push(timers.fireNext());
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(supervisor.get(agent.id).restarts).toBe(4);

    spawner.children.at(-1)!.exit(1);
    const crashed = supervisor.get(agent.id);
    expect(crashed.status).toBe("crashed");
    expect(crashed.lastExitCode).toBe(1);
    expect(crashed.lastError).toContain("未登录");
    expect(spawner.children).toHaveLength(5);
    database.close();
  });

  it("treats a launch that throws as a failed start instead of an unhandled rejection", async () => {
    const database = new HiveDatabase(":memory:");
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      let attempts = 0;
      const { supervisor, timers } = supervisorWith(database, {
        spawn: () => {
          attempts += 1;
          throw new Error("spawn EPERM");
        },
      });
      const agent = supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
      await new Promise((resolve) => setImmediate(resolve));
      const failed = supervisor.get(agent.id);
      expect(failed.status).toBe("restarting");
      expect(failed.lastError).toBe("spawn EPERM");
      expect(supervisor.logs(agent.id).join("\n")).toContain("[hive] 无法启动：spawn EPERM");
      // 照常按退避重试
      timers.fireNext();
      await new Promise((resolve) => setImmediate(resolve));
      expect(attempts).toBe(2);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      database.close();
    }
  });

  it("resets the backoff after the agent ran stably", () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor, spawner, timers, advance } = supervisorWith(database);
    supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    spawner.children.at(-1)!.exit(1);
    advance(1_000);
    expect(timers.fireNext()).toBe(1_000);
    advance(5 * 60_000);
    spawner.children.at(-1)!.exit(1);
    expect(timers.fireNext()).toBe(1_000);
    database.close();
  });

  it("reports running once the agent is online, and refuses names used by online members", () => {
    const database = new HiveDatabase(":memory:");
    let online = false;
    const { supervisor } = supervisorWith(database, {
      isAgentOnline: () => online,
      isNameInUse: (name) => name === "Alice",
    });
    const agent = supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    expect(supervisor.get(agent.id).status).toBe("starting");
    online = true;
    expect(supervisor.get(agent.id).status).toBe("running");
    expect(() =>
      supervisor.create({ provider: "omp", name: "Alice", access: "read-only" }),
    ).toThrow("已被其他成员使用");
    database.close();
  });

  it("tells the server which agents it ended and why, but not the ones that were not running", async () => {
    const database = new HiveDatabase(":memory:");
    const ended: Array<[string, string]> = [];
    const { supervisor } = supervisorWith(database, {
      onAgentEnded: (name, reason) => ended.push([name, reason]),
    });
    const a = supervisor.create({ provider: "omp", name: "rd-a", access: "read-only" });
    supervisor.create({ provider: "omp", name: "rd-b", access: "read-only" });
    const c = supervisor.create({ provider: "omp", name: "rd-c", access: "read-only" });
    await supervisor.restart(a.id);
    await supervisor.stop(c.id);
    // 已经停了的再停：没有进程被结束
    await supervisor.stop(c.id);
    await supervisor.shutdown();
    expect(ended).toEqual([
      ["rd-a", "restarted"],
      ["rd-c", "stopped"],
      ["rd-a", "serverStopped"],
      ["rd-b", "serverStopped"],
    ]);
    database.close();
  });

  it("restores saved agents on start but keeps manually stopped ones stopped", async () => {
    const database = new HiveDatabase(":memory:");
    const first = supervisorWith(database);
    const running = first.supervisor.create({
      provider: "omp",
      name: "rd-omp",
      access: "read-only",
    });
    const stopped = first.supervisor.create({
      provider: "opencode",
      name: "rd-oc",
      access: "read-only",
    });
    await first.supervisor.stop(stopped.id);
    await first.supervisor.shutdown();

    const second = supervisorWith(database);
    await second.supervisor.start();
    expect(second.spawner.children.map((child) => joinArgumentName(child.args))).toEqual([
      "rd-omp",
    ]);
    expect(second.supervisor.get(stopped.id).status).toBe("stopped");
    expect(second.supervisor.get(running.id).status).toBe("starting");
    database.close();
  });

  it("moves an agent off a desktop install directory to home, and only borrows home for a missing one", async () => {
    const database = new HiveDatabase(":memory:");
    const home = mkdtempSync(path.join(tmpdir(), "hive-home-"));
    try {
      // 早先桌面端把安装目录当默认工作目录：升级后旧的 app-<版本> 被删，路径还在配置里
      const installed = database.createLocalAgent({
        provider: "omp",
        name: "old-install",
        access: "workspace",
        cwd: path.join(home, "AppData", "Local", "SuperHive", "app-0.4.4"),
        model: null,
      });
      const missing = database.createLocalAgent({
        provider: "omp",
        name: "unplugged",
        access: "workspace",
        cwd: path.join(home, "external-drive", "project"),
        model: null,
      });
      const fine = database.createLocalAgent({
        provider: "omp",
        name: "fine",
        access: "workspace",
        cwd: home,
        model: null,
      });
      const log = vi.fn();
      const { supervisor, spawner, timers } = supervisorWith(database, { home: () => home, log });
      await supervisor.start();
      while (spawner.children.length < 3) timers.fireNext();

      const cwdOf = (name: string) =>
        spawner.children
          .find((child) => joinArgumentName(child.args) === name)
          ?.args.find((arg) => arg.startsWith("--cwd="));
      expect(cwdOf("old-install")).toBe(`--cwd=${home}`);
      expect(cwdOf("unplugged")).toBe(`--cwd=${home}`);
      expect(cwdOf("fine")).toBe(`--cwd=${home}`);

      const stored = new Map(database.listLocalAgents().map((agent) => [agent.name, agent.cwd]));
      // 安装目录本来就不该是工作目录：配置一并改掉；不存在的目录可能只是外接盘没插上：配置保留
      expect(stored.get("old-install")).toBe(home);
      expect(stored.get("unplugged")).toBe(path.join(home, "external-drive", "project"));

      expect(supervisor.get(installed.id)).toMatchObject({
        cwd: home,
        cwdFallback: { reason: "installDir", to: home },
      });
      expect(supervisor.get(missing.id)).toMatchObject({
        cwd: path.join(home, "external-drive", "project"),
        cwdFallback: { reason: "missing", to: home },
      });
      expect(supervisor.get(fine.id).cwdFallback).toBeUndefined();
      expect(supervisor.logs(installed.id).join("\n")).toContain("桌面端的安装目录");
      expect(supervisor.logs(missing.id).join("\n")).toContain("不存在");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("old-install"));
    } finally {
      database.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("checks working directories by shape for install folders and by existence otherwise", () => {
    const home = "/Users/someone";
    expect(checkCwd(null, home)).toBeUndefined();
    expect(checkCwd(tmpdir(), home)).toBeUndefined();
    expect(checkCwd("C:\\Users\\zphz\\AppData\\Local\\SuperHive\\app-0.4.4", home)).toEqual({
      reason: "installDir",
      from: "C:\\Users\\zphz\\AppData\\Local\\SuperHive\\app-0.4.4",
      to: home,
    });
    expect(checkCwd("/Applications/SuperHive.app/Contents/Resources", home)?.reason).toBe(
      "installDir",
    );
    expect(checkCwd(path.join(tmpdir(), "definitely-not-here-0f3a"), home)?.reason).toBe("missing");
  });

  it("staggers restored launches, and stopping or starting cancels the queued one", async () => {
    const database = new HiveDatabase(":memory:");
    const first = supervisorWith(database);
    const ids = ["a", "b", "c", "d"].map(
      (name) => first.supervisor.create({ provider: "omp", name, access: "read-only" }).id,
    );
    await first.supervisor.shutdown();

    const second = supervisorWith(database);
    await second.supervisor.start();
    const names = () => second.spawner.children.map((child) => joinArgumentName(child.args));
    // 第一个立即启动，其余排队，排队中也显示「启动中」
    expect(names()).toEqual(["a"]);
    expect(second.timers.timers.map((timer) => timer.ms)).toEqual([2_000, 4_000, 6_000]);
    expect(second.supervisor.get(ids[1]!).status).toBe("starting");
    expect(second.supervisor.logs(ids[1]!).join("\n")).toContain("2 秒后启动");

    // 排队中手动停止：不再启动；手动启动：立即启动，不再等
    await second.supervisor.stop(ids[1]!);
    second.supervisor.startAgent(ids[3]!);
    expect(names()).toEqual(["a", "d"]);
    expect(
      second.timers.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms),
    ).toEqual([4_000]);
    second.timers.fireNext();
    expect(names()).toEqual(["a", "d", "c"]);
    expect(second.supervisor.get(ids[1]!).status).toBe("stopped");
    database.close();
  });

  it("refuses settings changes while restarting, and the guard can stop a changed config from launching", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner({ exitOnTerm: false });
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: manualTimers().setTimer,
      settingsDir: mkdtempSync(path.join(tmpdir(), "hive-settings-")),
    });
    const directory = mkdtempSync(path.join(tmpdir(), "hive-restart-"));
    const agent = supervisor.create({
      provider: "claude",
      name: "rd-claude",
      access: "full",
      cwd: directory,
    });
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    // 等旧进程退出期间改 MCP：拒绝，新进程用的仍是批准时的配置
    const restarting = supervisor.restart(agent.id, (current) => current.mcpDisabled.length === 0);
    expect(() => supervisor.updateSettings(agent.id, { mcpDisabled: ["x"] })).toThrow(
      expect.objectContaining({ code: "LOCAL_AGENT_BUSY" }),
    );
    spawner.children[0]!.exit(0);
    expect((await restarting).mcpDisabled).toEqual([]);
    expect(spawner.children).toHaveLength(2);

    // 配置和批准时不一致：停下，不启动
    supervisor.updateSettings(agent.id, { mcpDisabled: ["x"] });
    const guarded = supervisor.restart(agent.id, (current) => current.mcpDisabled.length === 0);
    spawner.children[1]!.exit(0);
    await expect(guarded).rejects.toMatchObject({ code: "LOCAL_AGENT_CONFIG_CHANGED" });
    expect(spawner.children).toHaveLength(2);
    expect(supervisor.list()[0]!.status).toBe("stopped");
    await supervisor.shutdown();
    database.close();
  });

  it("remembers the runtime's default model across a Server swap without listing models again", async () => {
    const database = new HiveDatabase(":memory:");
    const listModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "zhipu-coding-plan/glm-5.3", isDefault: true }, { id: "llama-4-maverick" }],
      efforts: [],
    }));
    const changed: string[][] = [];
    const options = { listModels, onDefaultModelChanged: (names: string[]) => changed.push(names) };
    const first = supervisorWith(database, options);
    const glm2 = first.supervisor.create({ provider: "omp", name: "glm2", access: "read-only" });
    first.supervisor.create({
      provider: "omp",
      name: "GLM",
      access: "read-only",
      model: "zhipu-coding-plan/glm-5.4",
    });
    // 没拉过列表：不知道默认模型，也不为此去拉
    expect(first.supervisor.appearanceByName("glm2")?.defaultModel).toBeUndefined();
    expect(listModels).not.toHaveBeenCalled();
    await first.supervisor.models(glm2.id);
    await vi.waitFor(() => expect(changed).toEqual([["glm2"]]));
    expect(first.supervisor.appearanceByName("glm2")?.defaultModel).toBe(
      "zhipu-coding-plan/glm-5.3",
    );
    // 设了模型的不带默认模型
    expect(first.supervisor.appearanceByName("GLM")?.defaultModel).toBeUndefined();
    // 再拉一次、默认没变：不重复通知
    await first.supervisor.models(glm2.id, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toHaveLength(1);

    // 换代后的新 Server：库里记着，不用等网页再拉一次列表
    first.supervisor.detach();
    const adopt = vi.fn(async (pid: number) => new FakeChild(pid, "node", [], {}));
    const second = supervisorWith(database, { ...options, adopt });
    await second.supervisor.start();
    expect(second.supervisor.appearanceByName("glm2")?.defaultModel).toBe(
      "zhipu-coding-plan/glm-5.3",
    );
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it("ends an untracked leftover process of the same agent on launch, stop and remove", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner();
    const timers = manualTimers();
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-settings-"));
    let strays = [424242];
    const killed: Array<[number, string]> = [];
    const shutdowns: string[] = [];
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      requestShutdown: (name) => {
        shutdowns.push(name);
        return true;
      },
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
      settingsDir,
      findStrays: async (file) => {
        expect(file.startsWith(settingsDir)).toBe(true);
        return strays;
      },
      isStrayAlive: () => false,
      killStray: (pid, signal) => killed.push([pid, signal]),
    });
    const agent = supervisor.create({
      provider: "claude",
      name: "rd-claude4",
      access: "full",
      cwd: mkdtempSync(path.join(tmpdir(), "hive-stray-")),
    });
    // 启动前先请占着名字的旧进程退出；查询是异步的，查的时候还没拉起，状态显示「启动中」
    expect(spawner.children).toHaveLength(0);
    expect(supervisor.get(agent.id).status).toBe("starting");
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    expect(killed).toEqual([[424242, "SIGTERM"]]);
    // 删除：自己的进程结束后，再结束旧进程、请同名连接下线，宽限期后还在就 SIGKILL（假 pid 早已不在，不再补刀）
    killed.length = 0;
    strays = [424243];
    const child = spawner.children[0]!;
    const windows = process.platform === "win32";
    const removing = supervisor.remove(agent.id);
    expect(supervisor.isRemoving("RD-Claude4")).toBe(true);
    expect(() => supervisor.startAgent(agent.id)).toThrow();
    await expect(supervisor.remove(agent.id)).rejects.toMatchObject({ code: "LOCAL_AGENT_BUSY" });
    if (windows) {
      expect(shutdowns).toEqual(["rd-claude4"]);
      child.exit(0);
    }
    await vi.waitFor(() => expect(killed).toEqual([[424243, "SIGTERM"]]));
    expect(child.exited).toBe(true);
    expect(child.signals).toEqual(windows ? [] : ["SIGTERM"]);
    expect(shutdowns).toEqual(windows ? ["rd-claude4", "rd-claude4"] : ["rd-claude4"]);
    timers.fireNext();
    await removing;
    expect(supervisor.isRemoving(agent.name)).toBe(false);
    expect(killed).toEqual([[424243, "SIGTERM"]]);
    expect(supervisor.list()).toEqual([]);
    database.close();
  });

  it("waits for a live leftover process to exit before launching, then settles what it was running", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner();
    const timers = manualTimers();
    const settingsDir = mkdtempSync(path.join(tmpdir(), "hive-settings-"));
    const alive = new Set([515151, 525252]);
    const killed: Array<[number, string]> = [];
    const ended: Array<[string, string]> = [];
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
      settingsDir,
      findStrays: async () => [...alive],
      killStray: (pid, signal) => {
        killed.push([pid, signal]);
        if (signal === "SIGKILL") alive.delete(pid);
      },
      isStrayAlive: (pid) => alive.has(pid),
      onAgentEnded: (name, reason) => ended.push([name, reason]),
    });
    supervisor.create({
      provider: "claude",
      name: "rd-claude2",
      access: "full",
      cwd: mkdtempSync(path.join(tmpdir(), "hive-stray-")),
    });
    // 上一个 Server 留下的旧进程还在收尾（停下回合、把没送达的停止回报写进状态文件）：
    // 这时就起新进程，两个进程会同时读写同一份状态文件，旧进程的停止回报被新进程覆盖掉
    await vi.waitFor(() => expect(killed).toHaveLength(2));
    expect(killed).toEqual([
      [515151, "SIGTERM"],
      [525252, "SIGTERM"],
    ]);
    expect(spawner.children).toHaveLength(0);
    alive.delete(515151);
    timers.fireNext();
    expect(spawner.children).toHaveLength(0);
    // 宽限期过了还没退出的 SIGKILL，然后才启动；旧进程没报完的调用按「被重启」结束，不再挂 10 分钟
    while (spawner.children.length === 0) timers.fireNext();
    expect(killed).toContainEqual([525252, "SIGKILL"]);
    expect(ended).toEqual([["rd-claude2", "restarted"]]);
    expect(spawner.children).toHaveLength(1);
    database.close();
  });

  it("does not launch after waiting for a leftover process if the agent was stopped meanwhile", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner();
    const timers = manualTimers();
    const alive = new Set([535353]);
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
      settingsDir: mkdtempSync(path.join(tmpdir(), "hive-settings-")),
      findStrays: async () => [...alive],
      killStray: (pid, signal) => {
        if (signal === "SIGKILL") alive.delete(pid);
      },
      isStrayAlive: (pid) => alive.has(pid),
    });
    const agent = supervisor.create({
      provider: "claude",
      name: "rd-claude2",
      access: "full",
      cwd: mkdtempSync(path.join(tmpdir(), "hive-stray-")),
    });
    await vi.waitFor(() => expect(timers.timers.some((timer) => !timer.cancelled)).toBe(true));
    expect(spawner.children).toHaveLength(0);
    // 还在等旧进程退出时人点了停止
    const stopping = supervisor.stop(agent.id);
    alive.clear();
    for (let index = 0; index < 5; index += 1) {
      try {
        timers.fireNext();
      } catch {
        break;
      }
    }
    await stopping;
    expect(spawner.children).toHaveLength(0);
    expect(supervisor.get(agent.id).status).toBe("stopped");
    database.close();
  });

  it("looks for leftover processes without blocking the event loop, and launches once the lookup settles", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner();
    const timers = manualTimers();
    const lookups: Array<{ resolve: (pids: number[]) => void; reject: (error: Error) => void }> =
      [];
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
      settingsDir: mkdtempSync(path.join(tmpdir(), "hive-settings-")),
      findStrays: () => new Promise((resolve, reject) => lookups.push({ resolve, reject })),
      killStray: () => {},
      isStrayAlive: () => false,
    });
    const agent = supervisor.create({
      provider: "claude",
      name: "rd-claude5",
      access: "full",
      cwd: mkdtempSync(path.join(tmpdir(), "hive-stray-")),
    });
    // 查询还没回来：事件循环照常转，没有拉起，显示「启动中」
    await new Promise((resolve) => setImmediate(resolve));
    expect(lookups).toHaveLength(1);
    expect(spawner.children).toHaveLength(0);
    expect(supervisor.get(agent.id).status).toBe("starting");
    // 查询期间再点「启动」：不会另起一个，也不会再查一次
    supervisor.startAgent(agent.id);
    expect(lookups).toHaveLength(1);
    // 查询失败（超时、PowerShell 起不来）按没找到处理，照常启动，只起一个
    lookups[0]!.reject(new Error("timed out"));
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children).toHaveLength(1);
    expect(supervisor.get(agent.id).status).toBe("starting");
    await supervisor.shutdown();
    database.close();
  });

  it("does not launch when the agent is stopped, restarted or removed while the leftover lookup is pending", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner();
    const lookups: Array<(pids: number[]) => void> = [];
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: manualTimers().setTimer,
      settingsDir: mkdtempSync(path.join(tmpdir(), "hive-settings-")),
      findStrays: () => new Promise((resolve) => lookups.push(resolve)),
      killStray: () => {},
      isStrayAlive: () => false,
    });
    const cwd = mkdtempSync(path.join(tmpdir(), "hive-stray-"));
    // 停止：查询回来后不再启动
    const stoppedAgent = supervisor.create({ provider: "claude", name: "a", access: "full", cwd });
    const stopping = supervisor.stop(stoppedAgent.id);
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    for (const resolve of lookups.splice(0)) resolve([]);
    await stopping;
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children).toHaveLength(0);
    expect(supervisor.get(stoppedAgent.id).status).toBe("stopped");

    // 重启：作废前一次查询，只按最新那次起一个
    const restarted = supervisor.create({ provider: "claude", name: "b", access: "full", cwd });
    const restarting = supervisor.restart(restarted.id);
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    for (const resolve of lookups.splice(0)) resolve([]);
    await restarting;
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children.map((child) => joinArgumentName(child.args))).toEqual(["b"]);

    // 删除：查询回来时已经没有这个 Agent，不再拉起
    const removed = supervisor.create({ provider: "claude", name: "c", access: "full", cwd });
    const removing = supervisor.remove(removed.id);
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    for (const resolve of lookups.splice(0)) resolve([]);
    await removing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawner.children.map((child) => joinArgumentName(child.args))).toEqual(["b"]);
    await supervisor.shutdown();
    database.close();
  });

  it("runs the default process lookup asynchronously instead of blocking on ps", async () => {
    const database = new HiveDatabase(":memory:");
    const { supervisor, spawner } = supervisorWith(database, {
      settingsDir: mkdtempSync(path.join(tmpdir(), "hive-settings-")),
    });
    supervisor.create({
      provider: "claude",
      name: "rd-claude5",
      access: "full",
      cwd: mkdtempSync(path.join(tmpdir(), "hive-stray-")),
    });
    // 同步跑 ps 的话 create 返回时已经拉起；现在要等 ps 异步返回
    expect(spawner.children).toHaveLength(0);
    await vi.waitFor(() => expect(spawner.children).toHaveLength(1));
    await supervisor.shutdown();
    database.close();
  });

  it("treats a failed adoption lookup as gone and starts a fresh process", async () => {
    const database = new HiveDatabase(":memory:");
    const first = supervisorWith(database);
    const agent = first.supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    first.supervisor.detach();
    const second = supervisorWith(database, {
      adopt: () => Promise.reject(new Error("powershell timed out")),
    });
    await second.supervisor.start();
    expect(second.spawner.spawn).toHaveBeenCalledTimes(1);
    expect(second.supervisor.get(agent.id).pid).toBe(second.spawner.children[0]!.pid);
    database.close();
  });

  it("escalates to SIGKILL when an agent ignores SIGTERM", async () => {
    const database = new HiveDatabase(":memory:");
    const spawner = fakeSpawner({ exitOnTerm: false });
    const timers = manualTimers();
    const supervisor = new LocalAgentSupervisor({
      database,
      cli,
      serverUrl: "http://127.0.0.1:8787",
      joinToken: "join-token",
      isAgentOnline: () => false,
      isNameInUse: () => false,
      spawn: spawner.spawn,
      probe,
      setTimer: timers.setTimer,
    });
    supervisor.create({ provider: "omp", name: "rd-omp", access: "read-only" });
    const shutdown = supervisor.shutdown();
    expect(spawner.children[0]!.signals).toEqual(["SIGTERM"]);
    expect(timers.fireNext(5_000)).toBe(5_000);
    await shutdown;
    expect(spawner.children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    database.close();
  });
});

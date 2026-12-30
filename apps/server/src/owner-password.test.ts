import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserOrigin, buildApp, type BuildAppOptions } from "./app.js";
import {
  OwnerPassword,
  hashOwnerPassword,
  ownerPasswordProblem,
  verifyOwnerPassword,
  type SettingsStore,
} from "./owner-password.js";
import type { SpawnAgent } from "./local-agents.js";

function memoryStore(): SettingsStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getSetting: (key) => values.get(key),
    setSetting: (key, value) => void values.set(key, value),
    deleteSetting: (key) => void values.delete(key),
  };
}

describe("房主密码的存储与校验", () => {
  it("只存加盐的 scrypt 哈希；同一个密码两次哈希不同，都能校验", async () => {
    const first = await hashOwnerPassword("correct horse");
    const second = await hashOwnerPassword("correct horse");
    expect(first).toMatch(/^scrypt\$32768\$8\$3\$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain("correct horse");
    expect(await verifyOwnerPassword("correct horse", first)).toBe(true);
    expect(await verifyOwnerPassword("correct horsf", first)).toBe(false);
    expect(await verifyOwnerPassword("x", "garbage")).toBe(false);
  });

  it("密码至少 8 个字符、最多 256 个", () => {
    expect(ownerPasswordProblem("1234567")).toBe("short");
    expect(ownerPasswordProblem("12345678")).toBeUndefined();
    expect(ownerPasswordProblem("x".repeat(257))).toBe("long");
    expect(ownerPasswordProblem(42)).toBe("invalid");
  });

  it("设置令牌只在没设密码时有，用过一次就作废；去掉密码后换一个新的", async () => {
    const store = memoryStore();
    const owner = new OwnerPassword(store);
    const token = owner.setupTokenValue()!;
    expect(token).toMatch(/^[\w-]{32}$/);
    expect(owner.setupTokenValid("wrong")).toBe(false);
    const [one, two] = await Promise.all([
      owner.setWithSetupToken(token, "password-1"),
      owner.setWithSetupToken(token, "password-2"),
    ]);
    // 两个请求同时到也只有一个成功
    expect([one, two].filter(Boolean)).toHaveLength(1);
    expect(owner.isSet()).toBe(true);
    expect(owner.setupTokenValue()).toBeUndefined();
    expect(owner.setupTokenValid(token)).toBe(false);
    expect(await owner.setWithSetupToken(token, "password-3")).toBe(false);

    owner.clear();
    expect(owner.isSet()).toBe(false);
    const fresh = owner.setupTokenValue();
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(token);
    // 重启后（新实例）也只有设置令牌、没有旧的
    expect(new OwnerPassword(store).setupTokenValue()).not.toBe(fresh);
  });

  it("预置密码：和已存的相同时不重算", async () => {
    const store = memoryStore();
    const owner = new OwnerPassword(store);
    expect(await owner.ensure("preset-password")).toBe(true);
    const stored = store.values.get("ownerPasswordHash");
    expect(await owner.ensure("preset-password")).toBe(false);
    expect(store.values.get("ownerPasswordHash")).toBe(stored);
    expect(await owner.ensure("another-password")).toBe(true);
    expect(store.values.get("ownerPasswordHash")).not.toBe(stored);
  });

  it("同一来源连错 5 次后退避，时间越来越长；输对清零，别的来源不受影响", async () => {
    let now = 0;
    const owner = new OwnerPassword(memoryStore(), { now: () => now });
    await owner.set("the-password");
    for (let i = 0; i < 5; i += 1) {
      expect(await owner.check("nope", "1.1.1.1")).toEqual({ ok: false, reason: "wrong" });
    }
    const limited = await owner.check("the-password", "1.1.1.1");
    expect(limited).toMatchObject({ ok: false, reason: "limited", retryAfterMs: 30_000 });
    expect(await owner.check("the-password", "2.2.2.2")).toEqual({ ok: true });
    now += 30_000;
    // 退避期过了再错一次，下次要等 60 秒
    expect(await owner.check("nope", "1.1.1.1")).toMatchObject({ reason: "wrong" });
    expect(await owner.check("the-password", "1.1.1.1")).toMatchObject({
      reason: "limited",
      retryAfterMs: 60_000,
    });
    now += 60_000;
    expect(await owner.check("the-password", "1.1.1.1")).toEqual({ ok: true });
    expect(await owner.check("nope", "1.1.1.1")).toMatchObject({ reason: "wrong" });
    expect(await owner.check("the-password", "1.1.1.1")).toEqual({ ok: true });
  });

  it("换 IP 猜也有上限：10 分钟内所有来源加起来错 50 次后一律暂停", async () => {
    let now = 0;
    const owner = new OwnerPassword(memoryStore(), { now: () => now });
    await owner.set("the-password");
    // 非字符串、空密码不算哈希也算一次失败，用它们快速打满
    for (let i = 0; i < 50; i += 1) await owner.check("", `10.0.0.${i}`);
    expect(await owner.check("the-password", "9.9.9.9")).toMatchObject({ reason: "limited" });
    now += 10 * 60_000;
    expect(await owner.check("the-password", "9.9.9.9")).toEqual({ ok: true });
  });

  it("没设密码时校验一律不过", async () => {
    const owner = new OwnerPassword(memoryStore());
    expect(await owner.check("anything", "1.1.1.1")).toEqual({ ok: false, reason: "unset" });
  });
});

describe("生成链接用的浏览器地址", () => {
  const request = (host: string | undefined, extra: Record<string, string> = {}) => ({
    protocol: "http",
    headers: { ...(host !== undefined ? { host } : {}), ...extra },
  });

  it("用 Host 头；本机回环地址、不合法的 Host 一律不用", () => {
    expect(browserOrigin(request("203.0.113.7:8787"))).toBe("http://203.0.113.7:8787");
    expect(browserOrigin(request("Hive.Example.com"))).toBe("http://hive.example.com");
    expect(browserOrigin(request("[2001:db8::1]:8787"))).toBe("http://[2001:db8::1]:8787");
    expect(browserOrigin(request("localhost:8787"))).toBeUndefined();
    expect(browserOrigin(request("127.0.0.1:8787"))).toBeUndefined();
    expect(browserOrigin(request("[::1]:8787"))).toBeUndefined();
    expect(browserOrigin(request(undefined))).toBeUndefined();
    for (const bad of [
      "evil.com/path",
      "user@evil.com",
      "evil.com:8787/x",
      "evil.com:99999",
      "a b",
      "evil.com\r\nX: y",
      `${"a".repeat(64)}.com`,
    ]) {
      expect(browserOrigin(request(bad))).toBeUndefined();
    }
  });

  it("经 HTTPS 反向代理时认 X-Forwarded-Proto，只接受 http / https", () => {
    expect(browserOrigin(request("hive.example.com", { "x-forwarded-proto": "https" }))).toBe(
      "https://hive.example.com",
    );
    expect(browserOrigin(request("hive.example.com", { "x-forwarded-proto": "javascript" }))).toBe(
      "http://hive.example.com",
    );
  });
});

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async () => ({ installed: false, version: null });

describe("房主密码登录（接口）", () => {
  let closeApp: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
  });

  async function setup(extra: Partial<BuildAppOptions> = {}) {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const spawn = vi.fn<SpawnAgent>(() => ({
      pid: 1000,
      onOutput: () => undefined,
      onExit: () => undefined,
      kill: () => undefined,
    }));
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: { level: "info", stream },
      localAgents: { cli, serverUrl: "http://127.0.0.1:8787", spawn, probe },
      ...extra,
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
      ownerToken?: string;
    };
    const owner = { "x-hive-owner": session.ownerToken ?? "" };
    const localAuth = { "x-hive-owner": localSecret };
    const setupPath = (app as unknown as { ownerSetupPath: () => string | undefined })
      .ownerSetupPath;
    return { app, owner, localAuth, lines, setupPath, spawn };
  }

  const remote = { remoteAddress: "203.0.113.50", headers: { host: "203.0.113.7:8787" } };
  const remoteWith = (headers: Record<string, string>) => ({
    remoteAddress: "203.0.113.50",
    headers: { host: "203.0.113.7:8787", ...headers },
  });

  it("没设密码时一切照旧：没有房主登录入口，密码登录不了", async () => {
    const { app, localAuth } = await setup();
    expect((await app.inject({ method: "GET", url: "/api/access", ...remote })).json()).toEqual({
      role: "none",
      reason: "no_invite",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/owner-password/login",
      payload: { password: "whatever-it-is" },
      ...remote,
    });
    expect(login.statusCode).toBe(404);
    expect(login.json().code).toBe("OWNER_PASSWORD_NOT_SET");
    // 本机有凭证时照旧免密；无凭证需要登录
    expect((await app.inject({ method: "GET", url: "/api/access" })).json().role).toBe("none");
    expect(
      (await app.inject({ method: "GET", url: "/api/access", headers: localAuth })).json().role,
    ).toBe("owner");
  });

  it("设置链接一次性：设好密码顺带登录，之后链接失效；密码不进日志", async () => {
    const { app, setupPath, lines } = await setup();
    const path = setupPath()!;
    expect(path).toMatch(/^\/\?setup=[\w-]+$/);
    const token = new URLSearchParams(path.slice(2)).get("setup")!;
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/owner-password/setup?token=${token}`,
          ...remote,
        })
      ).json(),
    ).toEqual({ valid: true });
    // 密码太短：不消耗令牌
    const weak = await app.inject({
      method: "POST",
      url: "/api/owner-password/setup",
      payload: { token, password: "short" },
      ...remote,
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().code).toBe("OWNER_PASSWORD_WEAK");
    const done = await app.inject({
      method: "POST",
      url: "/api/owner-password/setup",
      payload: { token, password: "s3cret-passphrase", deviceName: "Mac · Chrome" },
      ...remote,
    });
    expect(done.statusCode).toBe(200);
    const { token: deviceToken, device } = done.json() as {
      token: string;
      device: { source: string; name: string };
    };
    expect(deviceToken).toMatch(/^hod_/);
    expect(device).toMatchObject({ source: "password", name: "Mac · Chrome" });
    expect(setupPath()).toBeUndefined();
    const again = await app.inject({
      method: "POST",
      url: "/api/owner-password/setup",
      payload: { token, password: "another-passphrase" },
      ...remote,
    });
    expect(again.statusCode).toBe(410);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/owner-password/setup?token=${token}`,
          ...remote,
        })
      ).json(),
    ).toEqual({ valid: false });
    // 设好后「需要邀请」页给房主登录入口
    expect((await app.inject({ method: "GET", url: "/api/access", ...remote })).json()).toEqual({
      role: "none",
      reason: "no_invite",
      ownerPassword: true,
    });
    expect(lines.join("")).not.toContain("s3cret-passphrase");
  });

  it("密码登录换设备会话：能在已登录设备里看到、能退出；密码错回 401，连错被限流", async () => {
    const { app, owner, lines } = await setup({ ownerPassword: "s3cret-passphrase" });
    const wrong = await app.inject({
      method: "POST",
      url: "/api/owner-password/login",
      payload: { password: "not-it-at-all" },
      ...remote,
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().code).toBe("OWNER_PASSWORD_WRONG");

    const login = await app.inject({
      method: "POST",
      url: "/api/owner-password/login",
      payload: { password: "s3cret-passphrase", deviceName: "iPhone · Safari" },
      ...remote,
    });
    expect(login.statusCode).toBe(200);
    const { token } = login.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    expect(
      (await app.inject({ method: "GET", url: "/api/access", ...remoteWith(auth) })).json(),
    ).toEqual({ role: "owner", joinToken: token });
    const devices = (
      await app.inject({ method: "GET", url: "/api/local/owner-devices", headers: owner })
    ).json() as { devices: Array<{ id: string; source: string }> };
    expect(devices.devices).toEqual([expect.objectContaining({ source: "password" })]);
    // 设备模式：直接能管理 Server 所在电脑，不再带申请、批准的字段
    const session = (
      await app.inject({ method: "GET", url: "/api/local/session", ...remoteWith(auth) })
    ).json();
    expect(session).toMatchObject({ enabled: true, mode: "device" });
    expect(session).not.toHaveProperty("manageUntil");
    expect(session).not.toHaveProperty("passwordApproval");
    await app.inject({
      method: "DELETE",
      url: `/api/local/owner-devices/${devices.devices[0]!.id}`,
      headers: owner,
    });
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", ...remoteWith(auth) })).statusCode,
    ).toBe(401);

    // 连错几次后 429，带 Retry-After
    for (let i = 0; i < 5; i += 1) {
      await app.inject({
        method: "POST",
        url: "/api/owner-password/login",
        payload: { password: `wrong-${i}-password` },
        ...remote,
      });
    }
    const limited = await app.inject({
      method: "POST",
      url: "/api/owner-password/login",
      payload: { password: "s3cret-passphrase" },
      ...remote,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe("OWNER_PASSWORD_RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain("s3cret-passphrase");
    expect(lines.join("")).not.toContain("wrong-1-password");
  });

  it("改密码：本机直接改；设备上能设第一个密码，改已有的要输对当前密码；改后其他密码设备退出", async () => {
    const { app, owner } = await setup();
    // 先用扫码登录一台设备：没设密码时它可以直接设第一个（比如在云服务器上用接入令牌进来的房主）
    const pair = (
      await app.inject({
        method: "POST",
        url: "/api/local/owner-devices/pair",
        headers: owner,
        payload: { origin: "http://203.0.113.7:8787" },
      })
    ).json() as { url: string };
    const ticket = new URL(pair.url).searchParams.get("login")!;
    const paired = {
      authorization: `Bearer ${
        (
          await app.inject({
            method: "POST",
            url: "/api/owner-login",
            payload: { ticket, deviceName: "Phone" },
            ...remote,
          })
        ).json().token
      }`,
    };
    const first = await app.inject({
      method: "PUT",
      url: "/api/local/owner-password",
      payload: { password: "first-password" },
      ...remoteWith(paired),
    });
    expect(first.json()).toMatchObject({ set: true, revoked: 0 });

    // 本机直接改，不用旧密码
    const local = await app.inject({
      method: "PUT",
      url: "/api/local/owner-password",
      headers: owner,
      payload: { password: "first-password" },
    });
    expect(local.json()).toMatchObject({ set: true, revoked: 0 });

    const signIn = async (password: string, name: string) =>
      (
        await app.inject({
          method: "POST",
          url: "/api/owner-password/login",
          payload: { password, deviceName: name },
          ...remote,
        })
      ).json().token as string;
    const a = { authorization: `Bearer ${await signIn("first-password", "A")}` };
    const b = { authorization: `Bearer ${await signIn("first-password", "B")}` };

    // 设备上改：缺当前密码 400，当前密码不对 401
    const put = (headers: Record<string, string>, payload: object) =>
      app.inject({
        method: "PUT",
        url: "/api/local/owner-password",
        payload,
        ...remoteWith(headers),
      });
    expect((await put(a, { password: "second-password" })).json().code).toBe(
      "OWNER_PASSWORD_CURRENT_REQUIRED",
    );
    expect((await put(a, { password: "second-password", current: "nope-nope" })).statusCode).toBe(
      401,
    );
    // 新密码不合格时不核对当前密码
    expect((await put(a, { password: "short", current: "first-password" })).statusCode).toBe(400);
    const changed = await put(a, { password: "second-password", current: "first-password" });
    expect(changed.json()).toMatchObject({ set: true, revoked: 1 });
    // A 自己留着，B 退出了；扫码的设备不受影响
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", ...remoteWith(a) })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", ...remoteWith(b) })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", ...remoteWith(paired) })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/owner-password/login",
          payload: { password: "first-password" },
          ...remote,
        })
      ).statusCode,
    ).toBe(401);

    // 去掉密码：设备上也要当前密码；去掉后回到没有密码的状态
    const cleared = await app.inject({
      method: "DELETE",
      url: "/api/local/owner-password",
      payload: { current: "second-password" },
      ...remoteWith(a),
    });
    expect(cleared.json()).toMatchObject({ set: false });
    expect((await app.inject({ method: "GET", url: "/api/access", ...remote })).json()).toEqual({
      role: "none",
      reason: "no_invite",
    });
  });

  it("没配 public URL 时，从别的地址打开用浏览器的地址生成命令；配了照旧用配置", async () => {
    const detected = await setup({
      publicUrl: () => "http://10.0.0.5:8787",
      publicUrlDetected: true,
    });
    const meta = (
      await detected.app.inject({ method: "GET", url: "/api/meta", ...remote })
    ).json() as { httpUrl: string };
    expect(meta.httpUrl).toBe("http://203.0.113.7:8787");
    // 在 Server 所在电脑上用 localhost 打开：链接要给别的设备用，还是推算的局域网地址
    const detectedSecret = (detected.app as unknown as { localSecret: string }).localSecret;
    expect(
      (
        await detected.app.inject({
          method: "GET",
          url: "/api/meta",
          headers: { "x-hive-owner": detectedSecret },
        })
      ).json().httpUrl,
    ).toBe("http://10.0.0.5:8787");
    // Host 不合法：不用它
    expect(
      (
        await detected.app.inject({
          method: "GET",
          url: "/api/meta",
          remoteAddress: "203.0.113.50",
          headers: { host: "evil.com/x" },
        })
      ).json().httpUrl,
    ).toBe("http://10.0.0.5:8787");
    await closeApp?.();

    const configured = await setup({ publicUrl: "https://hive.example.com" });
    expect(
      (await configured.app.inject({ method: "GET", url: "/api/meta", ...remote })).json().httpUrl,
    ).toBe("https://hive.example.com");
  });

  it("启动程序凭口令取设置链接、设密码；没口令或口令不对不行", async () => {
    const { app } = await setup({ launcherToken: "launch-secret" });
    const get = (headers: Record<string, string>, remoteAddress = "127.0.0.1") =>
      app.inject({
        method: "GET",
        url: "/api/local/launcher/owner-password",
        headers,
        remoteAddress,
      });
    expect((await get({})).statusCode).toBe(403);
    expect((await get({ "x-hive-shutdown": "nope" })).statusCode).toBe(403);
    expect((await get({ "x-hive-shutdown": "launch-secret" }, "203.0.113.50")).statusCode).toBe(
      403,
    );
    expect((await get({ "x-hive-shutdown": "launch-secret" })).json()).toMatchObject({
      set: false,
      setupPath: expect.stringMatching(/^\/\?setup=/),
    });
    const set = await app.inject({
      method: "PUT",
      url: "/api/local/launcher/owner-password",
      headers: { "x-hive-shutdown": "launch-secret" },
      payload: { password: "cli-password" },
    });
    expect(set.json()).toMatchObject({ ok: true });
    expect((await get({ "x-hive-shutdown": "launch-secret" })).json()).toEqual({ set: true });
  });
});

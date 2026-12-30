import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuildAppOptions } from "./app.js";
import type { SpawnAgent } from "./local-agents.js";

/**
 * 在别的电脑上粘贴接入令牌（join token）进来的房主：换成房主设备会话，和密码登录的设备一样能看到、退出，
 * 直接就能管理 Server 所在电脑；接入令牌原文本身不直接打开 /api/local（网页会先换成设备令牌）。
 */

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async () => ({ installed: false, version: null });

const remote = { remoteAddress: "203.0.113.50", headers: { host: "203.0.113.7:8787" } };
const remoteWith = (headers: Record<string, string>) => ({
  remoteAddress: "203.0.113.50",
  headers: { host: "203.0.113.7:8787", ...headers },
});

describe("接入令牌换房主设备会话", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function setup(extra: Partial<BuildAppOptions> = {}) {
    // 收到 kill 就退出：重启时不用干等停止的宽限时间
    const spawn = vi.fn<SpawnAgent>(() => {
      let exit: ((code: number | null) => void) | undefined;
      return {
        pid: 1000,
        onOutput: () => undefined,
        onExit: (listener) => {
          exit = listener;
        },
        kill: () => setImmediate(() => exit?.(null)),
      };
    });
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: false,
      localAgents: { cli, serverUrl: "http://127.0.0.1:8787", spawn, probe },
      ...extra,
    });
    closers.push(() => app.close());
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
    return { app, owner, localAuth };
  }

  const tokenLogin = (
    app: Awaited<ReturnType<typeof setup>>["app"],
    token: string,
    where: object = remote,
  ) =>
    app.inject({
      method: "POST",
      url: "/api/owner-token/login",
      payload: { token, deviceName: "Windows · Chrome" },
      ...where,
    });

  it("别的电脑上：核对令牌后换一个设备会话，能在已登录设备里看到、能退出", async () => {
    const { app, owner } = await setup();
    const login = await tokenLogin(app, " join-token ");
    expect(login.statusCode).toBe(200);
    const { token, device } = login.json() as {
      token: string;
      device: { id: string; source: string; name: string };
    };
    expect(token).toMatch(/^hod_/);
    expect(device).toMatchObject({ source: "token", name: "Windows · Chrome" });
    expect(device).not.toHaveProperty("manageUntil");

    const auth = { authorization: `Bearer ${token}` };
    // 房间这一层是房主，但交给网页的是它自己的设备令牌，不是接入令牌
    expect(
      (await app.inject({ method: "GET", url: "/api/access", ...remoteWith(auth) })).json(),
    ).toEqual({ role: "owner", joinToken: token });
    const meta = (
      await app.inject({ method: "GET", url: "/api/meta", ...remoteWith(auth) })
    ).json() as { joinToken?: string; agentCommand?: string; ownerDevice?: boolean };
    expect(meta).toMatchObject({ joinToken: token, ownerDevice: true });
    expect(meta.agentCommand).toBeUndefined();
    // 本机 Agent 这一层按设备对待：直接能看能管
    expect(
      (await app.inject({ method: "GET", url: "/api/local/session", ...remoteWith(auth) })).json(),
    ).toMatchObject({ enabled: true, mode: "device", deviceId: device.id });
    expect(
      (await app.inject({ method: "GET", url: "/api/local/agents", ...remoteWith(auth) }))
        .statusCode,
    ).toBe(200);

    const devices = (
      await app.inject({ method: "GET", url: "/api/local/owner-devices", headers: owner })
    ).json() as { devices: Array<{ id: string; source: string }> };
    expect(devices.devices).toEqual([expect.objectContaining({ id: device.id, source: "token" })]);
    // 设备自己退出
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/local/owner-devices/${device.id}`,
          ...remoteWith(auth),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: "/api/rooms", ...remoteWith(auth) })).statusCode,
    ).toBe(401);
  });

  it("令牌不对回 401，不建设备；连错 10 次后暂时拒绝", async () => {
    const { app, owner } = await setup();
    const wrong = await tokenLogin(app, "join-tokem");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ code: "OWNER_TOKEN_INVALID" });
    // 设备令牌、空串都不能拿来换
    expect((await tokenLogin(app, "")).statusCode).toBe(401);
    expect((await tokenLogin(app, "hod_whatever")).statusCode).toBe(401);
    for (let i = 0; i < 7; i += 1) await tokenLogin(app, `guess-${i}`);
    const limited = await tokenLogin(app, "join-token");
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe("OWNER_LOGIN_RATE_LIMITED");
    expect(
      (await app.inject({ method: "GET", url: "/api/local/owner-devices", headers: owner })).json(),
    ).toEqual({ devices: [] });
  });

  it("在 Server 所在电脑上不换：回 local、不建设备，本机能力照旧；无本机凭证手动打开时正常换设备令牌", async () => {
    const { app, owner, localAuth } = await setup();
    const login = await tokenLogin(app, "join-token", { headers: localAuth });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toEqual({ local: true });
    expect(
      (await app.inject({ method: "GET", url: "/api/local/owner-devices", headers: owner })).json(),
    ).toEqual({ devices: [] });
    expect(
      (await app.inject({ method: "GET", url: "/api/local/session", headers: localAuth })).json(),
    ).toMatchObject({
      enabled: true,
      mode: "local",
    });

    // 手动输入 localhost、没有 local-secret cookie/header 时：不能免密成 local，而是换一张设备令牌进入
    const manual = await tokenLogin(app, "join-token", {});
    expect(manual.statusCode).toBe(200);
    expect(manual.json()).toMatchObject({ token: expect.stringMatching(/^hod_/) });
  });

  it("换来的设备不用申请，直接能启动 Agent、改设置、用完全权限", async () => {
    const { app } = await setup();
    const token = (await tokenLogin(app, "join-token")).json().token as string;
    const auth = { authorization: `Bearer ${token}` };
    const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
      app.inject({ method, url, ...(payload ? { payload } : {}), ...remoteWith(auth) });
    expect(
      (await call("PUT", "/api/local/agents/auto-update", { enabled: false })).statusCode,
    ).toBe(200);
    const directory = mkdtempSync(path.join(tmpdir(), "hive-owner-token-agent-"));
    const created = await call("POST", "/api/local/agents", {
      provider: "claude",
      name: "cloud-claude",
      access: "full",
      cwd: directory,
    });
    expect(created.statusCode).toBe(201);
    const agent = created.json().agent as { id: string };
    const changed = await call("PUT", `/api/local/agents/${agent.id}/settings`, {
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    expect(changed.json()).toMatchObject({
      agent: { model: "claude-sonnet-5-5", effort: "high" },
    });
    expect((await call("POST", `/api/local/agents/${agent.id}/restart`)).statusCode).toBe(200);
    // 运行时配置、总令牌这类以前只限本机的也能用
    expect((await call("GET", "/api/local/owner-token")).json()).toEqual({ token: "join-token" });
  });

  it("接入令牌原文本身不直接打开 /api/local：说明刷新后会换成设备登录", async () => {
    const { app } = await setup();
    const raw = { authorization: "Bearer join-token" };
    // 房间这一层照旧是房主（旧版网页存的原文，换成设备之前也能用）
    expect(
      (await app.inject({ method: "GET", url: "/api/access", ...remoteWith(raw) })).json().role,
    ).toBe("owner");
    const session = (
      await app.inject({ method: "GET", url: "/api/local/session", ...remoteWith(raw) })
    ).json() as { enabled: boolean; reason?: string; reasonText?: { key: string } };
    expect(session).toMatchObject({ enabled: false, reasonText: { key: "error.local.joinToken" } });
    expect(session.reason).toContain("刷新");
    for (const [method, url] of [
      ["GET", "/api/local/agents"],
      ["GET", "/api/local/owner-devices"],
      ["PUT", "/api/local/agents/auto-update"],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        ...(method === "PUT" ? { payload: { enabled: false } } : {}),
        ...remoteWith(raw),
      });
      expect([400, 403]).toContain(response.statusCode);
      expect(response.statusCode, `${method} ${url}`).not.toBe(200);
    }
    // 没带任何凭证的远程请求照旧只说「不是这台电脑」
    expect(
      (await app.inject({ method: "GET", url: "/api/local/session", ...remote })).json(),
    ).toMatchObject({ enabled: false, reasonText: { key: "error.local.notThisComputer" } });
  });

  it("换了接入令牌：之前用旧令牌换的设备一起退出，密码登录的不受影响", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-owner-token-"));
    const files = {
      databasePath: path.join(dir, "hive.sqlite"),
      imKeyPath: path.join(dir, "im-secret.key"),
    };
    const first = await setup({ ...files, ownerPassword: "s3cret-passphrase" });
    const viaToken = (await tokenLogin(first.app, "join-token")).json().token as string;
    const viaPassword = (
      await first.app.inject({
        method: "POST",
        url: "/api/owner-password/login",
        payload: { password: "s3cret-passphrase", deviceName: "iPhone" },
        ...remote,
      })
    ).json().token as string;
    await closers.pop()!();

    // 同一个令牌重启：设备照旧有效
    const same = await setup({ ...files, ownerPassword: "s3cret-passphrase" });
    const access = (token: string, app = same.app) =>
      app
        .inject({
          method: "GET",
          url: "/api/access",
          ...remoteWith({ authorization: `Bearer ${token}` }),
        })
        .then((response) => response.json().role as string);
    expect(await access(viaToken)).toBe("owner");
    await closers.pop()!();

    const rotated = await setup({
      ...files,
      token: "rotated-token",
      ownerPassword: "s3cret-passphrase",
    });
    expect(await access(viaToken, rotated.app)).toBe("none");
    expect(await access(viaPassword, rotated.app)).toBe("owner");
    expect((await tokenLogin(rotated.app, "join-token")).statusCode).toBe(401);
    expect((await tokenLogin(rotated.app, "rotated-token")).statusCode).toBe(200);
    // 起三次带文件库的 Server，还要算 scrypt：机器忙时 5 秒不够
  }, 20_000);
});

import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_COOKIE_NAME,
  PROXY_HEADERS,
  checkLocalOwnerRequest,
  checkLocalRequest,
  ensureLocalSecret,
  readLocalSecret,
  writeLocalSecret,
  type LocalRequestLike,
} from "./local-access.js";

const lan = new Set(["10.0.0.8", "fe80::1"]);

function request(
  remoteAddress: string | undefined,
  headers: Record<string, string> = {},
): LocalRequestLike {
  return { socket: { remoteAddress }, headers: { host: "localhost:8787", ...headers } };
}

describe("checkLocalRequest", () => {
  it("accepts loopback and this machine's own LAN address", () => {
    expect(checkLocalRequest(request("127.0.0.1"), lan)).toEqual({ local: true });
    expect(checkLocalRequest(request("::1", { host: "[::1]:8787" }), lan)).toEqual({ local: true });
    expect(checkLocalRequest(request("::ffff:127.0.0.1"), lan)).toEqual({ local: true });
    expect(
      checkLocalRequest(
        request("10.0.0.8", { host: "10.0.0.8:8787", origin: "http://10.0.0.8:8787" }),
        lan,
      ),
    ).toEqual({ local: true });
    // dev：页面在 5188，Server 在 8787，登记过的网页端口才放行
    const dev = { originPorts: ["5188"] };
    expect(
      checkLocalRequest(request("127.0.0.1", { origin: "http://localhost:5188" }), lan, dev),
    ).toEqual({ local: true });
    expect(
      checkLocalRequest(
        request("10.0.0.8", { host: "10.0.0.8:8787", origin: "http://10.0.0.8:5188" }),
        lan,
        dev,
      ),
    ).toEqual({ local: true });
  });

  it("rejects other machines", () => {
    expect(checkLocalRequest(request("10.0.0.9", { host: "10.0.0.8:8787" }), lan).local).toBe(
      false,
    );
    expect(checkLocalRequest(request(undefined), lan).local).toBe(false);
  });

  it("rejects anything that went through a reverse proxy or CDN", () => {
    const expected = [
      "forwarded",
      "via",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-forwarded-port",
      "x-forwarded-server",
      "x-real-ip",
      "cf-connecting-ip",
      "true-client-ip",
      "x-client-ip",
      "x-cluster-client-ip",
      "fastly-client-ip",
      "cdn-loop",
    ];
    expect([...PROXY_HEADERS]).toEqual(expected);
    for (const header of expected) {
      expect(checkLocalRequest(request("127.0.0.1", { [header]: "203.0.113.5" }), lan)).toEqual({
        local: false,
        reason: { key: "error.local.proxied" },
      });
    }
    expect(
      checkLocalRequest(request("127.0.0.1", { "CF-Connecting-IP": "203.0.113.5" }), lan),
    ).toEqual({
      local: false,
      reason: { key: "error.local.proxied" },
    });
  });

  it("rejects DNS-rebinding hosts and cross-site origins", () => {
    expect(checkLocalRequest(request("127.0.0.1", { host: "evil.example:8787" }), lan).local).toBe(
      false,
    );
    expect(
      checkLocalRequest(request("127.0.0.1", { origin: "https://evil.example" }), lan).local,
    ).toBe(false);
    expect(checkLocalRequest(request("127.0.0.1", { origin: "null" }), lan).local).toBe(false);
    // 同一台电脑上别的端口跑着的网页也不行
    expect(
      checkLocalRequest(request("127.0.0.1", { origin: "http://localhost:3000" }), lan, {
        originPorts: ["5188"],
      }).local,
    ).toBe(false);
  });
});

describe("checkLocalOwnerRequest", () => {
  const secret = "a".repeat(64);

  it("requires valid local secret by default even from loopback with local Host", () => {
    expect(checkLocalOwnerRequest(request("127.0.0.1"), secret, { addresses: lan })).toEqual({
      local: false,
      reason: { key: "error.local.credentialRequired" },
    });
    expect(
      checkLocalOwnerRequest(request("127.0.0.1", { "x-hive-owner": secret }), secret, {
        addresses: lan,
      }),
    ).toEqual({ local: true });
    expect(
      checkLocalOwnerRequest(
        request("127.0.0.1", { cookie: `foo=bar; ${LOCAL_COOKIE_NAME}=${secret}` }),
        secret,
        { addresses: lan },
      ),
    ).toEqual({ local: true });
    // 显式带错的请求头时不回退到 cookie
    expect(
      checkLocalOwnerRequest(
        request("127.0.0.1", {
          "x-hive-owner": "wrong",
          cookie: `${LOCAL_COOKIE_NAME}=${secret}`,
        }),
        secret,
        { addresses: lan },
      ).local,
    ).toBe(false);
    // 带对密钥但经过代理或来自远端仍拒绝
    expect(
      checkLocalOwnerRequest(
        request("127.0.0.1", { "x-hive-owner": secret, via: "1.1 caddy" }),
        secret,
        { addresses: lan },
      ),
    ).toEqual({ local: false, reason: { key: "error.local.proxied" } });
    expect(
      checkLocalOwnerRequest(request("203.0.113.9", { "x-hive-owner": secret }), secret, {
        addresses: lan,
      }),
    ).toEqual({ local: false, reason: { key: "error.local.notThisComputer" } });
  });

  it("restores network-only trust when trustLoopback is true, while still rejecting proxies", () => {
    expect(
      checkLocalOwnerRequest(request("127.0.0.1"), secret, { addresses: lan, trustLoopback: true }),
    ).toEqual({ local: true });
    expect(
      checkLocalOwnerRequest(request("127.0.0.1", { "x-forwarded-proto": "https" }), secret, {
        addresses: lan,
        trustLoopback: true,
      }),
    ).toEqual({ local: false, reason: { key: "error.local.proxied" } });
  });
});

describe("local secret file helpers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("writes and reads local-secret with restrictive permissions", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-local-secret-"));
    dirs.push(dir);
    const file = path.join(dir, "local-secret");
    expect(readLocalSecret(file)).toBeUndefined();
    writeLocalSecret(file, "deadbeef");
    expect(readLocalSecret(file)).toBe("deadbeef");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("reuses valid local-secret across restarts and regenerates on empty or invalid content", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-local-ensure-"));
    dirs.push(dir);
    const file = path.join(dir, "local-secret");
    const warns: string[] = [];

    // 1. 不存在时生成 64 位十六进制密钥
    const first = ensureLocalSecret(file, (msg) => warns.push(msg));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(warns).toEqual([]);

    // 2. 已存在且合法时直接沿用，并保持 0600
    if (process.platform !== "win32") chmodSync(file, 0o644);
    expect(ensureLocalSecret(file, (msg) => warns.push(msg))).toBe(first);
    expect(warns).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    // 3. 文件为空时静默重生成
    writeFileSync(file, "   \n");
    const afterEmpty = ensureLocalSecret(file, (msg) => warns.push(msg));
    expect(afterEmpty).toMatch(/^[0-9a-f]{64}$/);
    expect(afterEmpty).not.toBe(first);
    expect(warns).toEqual([]);

    // 4. 内容格式不对（非 64 位 hex）时打 warn 并覆盖重生成
    const warnMock = vi.fn();
    writeFileSync(file, "too-short\n");
    const afterInvalid = ensureLocalSecret(file, warnMock);
    expect(afterInvalid).toMatch(/^[0-9a-f]{64}$/);
    expect(afterInvalid).not.toBe(afterEmpty);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(readLocalSecret(file)).toBe(afterInvalid);
  });
});

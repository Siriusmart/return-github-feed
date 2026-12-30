import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuildAppOptions } from "./app.js";
import { checkLocalRequest } from "./local-access.js";
import {
  isTailscaleIPv4,
  isTailscaleIPv6,
  mergeShareUrls,
  parseTailscaleDnsName,
  shareUrlCandidates,
  tailscaleAddresses,
  tailscaleCommands,
  TailscaleDnsName,
} from "./share-urls.js";

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

function ipv6(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: "ffff:ffff:ffff:ffff::",
    family: "IPv6",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/64`,
    scopeid: 0,
  };
}

/** macOS 上开着 Tailscale 的样子：Wi-Fi 是 en0，Tailscale 是某个 utunN */
const MAC_WITH_TAILSCALE = {
  lo0: [ipv4("127.0.0.1", true)],
  en0: [ipv4("192.168.1.110"), ipv6("fe80::1c2b:3a4d:5e6f:7081")],
  utun2: [ipv6("fe80::abcd")],
  utun4: [ipv4("100.101.102.103"), ipv6("fd7a:115c:a1e0::1234:5678")],
};

const TAILSCALE_STATUS = JSON.stringify({
  Version: "1.80.0",
  BackendState: "Running",
  Self: {
    HostName: "rd-mac",
    DNSName: "rd-mac.tail1234.ts.net.",
    TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1234:5678"],
  },
  CurrentTailnet: {
    Name: "rd@example.com",
    MagicDNSSuffix: "tail1234.ts.net",
    MagicDNSEnabled: true,
  },
});

describe("Tailscale 地址识别", () => {
  it("认得 100.64.0.0/10 和 fd7a:115c:a1e0::/48，边界外的不算", () => {
    expect(isTailscaleIPv4("100.64.0.1")).toBe(true);
    expect(isTailscaleIPv4("100.127.255.254")).toBe(true);
    expect(isTailscaleIPv4("100.63.255.255")).toBe(false);
    expect(isTailscaleIPv4("100.128.0.1")).toBe(false);
    expect(isTailscaleIPv4("10.100.64.1")).toBe(false);
    expect(isTailscaleIPv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailscaleIPv6("FD7A:115C:A1E0:ab12::1")).toBe(true);
    expect(isTailscaleIPv6("fd7a:115c:a1e1::1")).toBe(false);
  });

  it("macOS 的 utun、Linux 的 tailscale0、Windows 的「Tailscale」网卡都认得", () => {
    expect(tailscaleAddresses(MAC_WITH_TAILSCALE)).toEqual({
      ipv4: "100.101.102.103",
      ipv6: "fd7a:115c:a1e0::1234:5678",
    });
    expect(
      tailscaleAddresses({ eth0: [ipv4("10.0.0.5")], tailscale0: [ipv4("100.88.1.2")] }),
    ).toEqual({ ipv4: "100.88.1.2" });
    expect(
      tailscaleAddresses({ "Wi-Fi": [ipv4("192.168.1.5")], Tailscale: [ipv4("100.70.0.9")] }),
    ).toEqual({ ipv4: "100.70.0.9" });
  });

  it("物理网卡上的 100.64/10（运营商级 NAT）不当成 Tailscale；带 Tailscale IPv6 的才算", () => {
    expect(tailscaleAddresses({ en0: [ipv4("100.72.1.5")] })).toEqual({});
    expect(tailscaleAddresses({ eth0: [ipv4("100.72.1.5")], wlan0: [ipv4("100.99.0.1")] })).toEqual(
      {},
    );
    // 网卡名不认识，但同一块网卡上有 Tailscale 专用的 IPv6 段
    expect(tailscaleAddresses({ ts0: [ipv4("100.72.1.5"), ipv6("fd7a:115c:a1e0::9")] })).toEqual({
      ipv4: "100.72.1.5",
      ipv6: "fd7a:115c:a1e0::9",
    });
  });
});

describe("候选分享地址", () => {
  it("开着 Tailscale 时局域网、Tailscale 都给；有 MagicDNS 名时另给一个 IP", () => {
    expect(
      shareUrlCandidates({ port: 8787, wildcard: true, interfaces: MAC_WITH_TAILSCALE }),
    ).toEqual([
      { kind: "lan", url: "http://192.168.1.110:8787" },
      { kind: "tailscale", url: "http://100.101.102.103:8787" },
    ]);
    expect(
      shareUrlCandidates({
        port: 8787,
        wildcard: true,
        interfaces: MAC_WITH_TAILSCALE,
        dnsName: "rd-mac.tail1234.ts.net",
        configured: "https://rd-mac.tail1234.ts.net/",
      }),
    ).toEqual([
      { kind: "public", url: "https://rd-mac.tail1234.ts.net" },
      { kind: "lan", url: "http://192.168.1.110:8787" },
      { kind: "tailscale", url: "http://rd-mac.tail1234.ts.net:8787" },
      { kind: "tailscale-ip", url: "http://100.101.102.103:8787" },
    ]);
  });

  it("没开 Tailscale 时只有局域网；虚拟网卡、自分配地址不当局域网地址", () => {
    expect(
      shareUrlCandidates({
        port: 8787,
        wildcard: true,
        interfaces: {
          utun3: [ipv4("10.8.0.2")],
          bridge100: [ipv4("192.168.64.1")],
          en7: [ipv4("169.254.3.4")],
          en0: [ipv4("192.168.1.110")],
        },
      }),
    ).toEqual([{ kind: "lan", url: "http://192.168.1.110:8787" }]);
  });

  it("只听本机（局域网访问关着）时不推算局域网和 Tailscale 地址，只留人配置的", () => {
    expect(
      shareUrlCandidates({ port: 8787, wildcard: false, interfaces: MAC_WITH_TAILSCALE }),
    ).toEqual([]);
    expect(
      shareUrlCandidates({
        port: 8787,
        wildcard: false,
        interfaces: MAC_WITH_TAILSCALE,
        configured: "https://rd-mac.tail1234.ts.net",
      }),
    ).toEqual([{ kind: "public", url: "https://rd-mac.tail1234.ts.net" }]);
  });

  it("只有 Tailscale IPv6 时地址加方括号", () => {
    expect(
      shareUrlCandidates({
        port: 8787,
        wildcard: true,
        interfaces: { en0: [ipv4("192.168.1.5")], utun4: [ipv6("fd7a:115c:a1e0::5")] },
      }),
    ).toContainEqual({ kind: "tailscale", url: "http://[fd7a:115c:a1e0::5]:8787" });
  });

  it("默认地址排第一并标出是哪种，重复的去掉；不在候选里的标 current", () => {
    const candidates = [
      { kind: "lan" as const, url: "http://192.168.1.110:8787" },
      { kind: "tailscale" as const, url: "http://100.101.102.103:8787" },
    ];
    expect(mergeShareUrls("http://192.168.1.110:8787", candidates)).toEqual(candidates);
    expect(mergeShareUrls("http://100.101.102.103:8787/", candidates)).toEqual([
      { kind: "tailscale", url: "http://100.101.102.103:8787" },
      { kind: "lan", url: "http://192.168.1.110:8787" },
    ]);
    expect(mergeShareUrls("http://203.0.113.9:8787", candidates)).toEqual([
      { kind: "current", url: "http://203.0.113.9:8787" },
      ...candidates,
    ]);
  });
});

describe("MagicDNS 名", () => {
  it("从 tailscale status --json 取 Self.DNSName，去掉末尾的点", () => {
    expect(parseTailscaleDnsName(TAILSCALE_STATUS)).toBe("rd-mac.tail1234.ts.net");
  });

  it("没在运行、关了 MagicDNS、输出不对都当没有", () => {
    const status = JSON.parse(TAILSCALE_STATUS) as Record<string, any>;
    expect(parseTailscaleDnsName(JSON.stringify({ ...status, BackendState: "Stopped" }))).toBe(
      undefined,
    );
    expect(
      parseTailscaleDnsName(
        JSON.stringify({ ...status, CurrentTailnet: { MagicDNSEnabled: false } }),
      ),
    ).toBeUndefined();
    expect(parseTailscaleDnsName("not json")).toBeUndefined();
    expect(parseTailscaleDnsName("null")).toBeUndefined();
    expect(
      parseTailscaleDnsName(JSON.stringify({ ...status, Self: { DNSName: "evil host;rm -rf" } })),
    ).toBeUndefined();
  });

  it("后台问 CLI、不等结果；问到后缓存，过期了再问", async () => {
    let now = 0;
    const run = vi.fn(async () => TAILSCALE_STATUS);
    const dns = new TailscaleDnsName({
      run,
      commands: () => ["tailscale"],
      ttlMs: 60_000,
      now: () => now,
    });
    // 第一次：还没结果，顺手发起一次查询
    expect(dns.current()).toBeUndefined();
    await dns.refresh();
    expect(dns.current()).toBe("rd-mac.tail1234.ts.net");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("tailscale", ["status", "--json"], 2_000);
    now = 61_000;
    dns.current();
    await dns.refresh();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("没装、超时就试下一个位置，都不行静默当没有，也会缓存失败", async () => {
    let now = 0;
    const run = vi.fn(async (command: string) => {
      if (command === "tailscale") throw Object.assign(new Error("spawn tailscale ENOENT"), {});
      throw Object.assign(new Error("timed out"), { killed: true });
    });
    const dns = new TailscaleDnsName({
      run,
      commands: () => ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
      ttlMs: 60_000,
      now: () => now,
    });
    await dns.refresh();
    expect(dns.current()).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
    now = 1_000;
    dns.current();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("同时问多次只跑一次 CLI", async () => {
    let release: (value: string) => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const dns = new TailscaleDnsName({ run, commands: () => ["tailscale"] });
    const first = dns.refresh();
    const second = dns.refresh();
    dns.current();
    release(TAILSCALE_STATUS);
    await Promise.all([first, second]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("Mac 和 Windows 上另找安装目录里的 CLI；不存在的不列", () => {
    expect(tailscaleCommands("darwin", {}, () => true)).toEqual([
      "tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ]);
    expect(tailscaleCommands("darwin", {}, () => false)).toEqual(["tailscale"]);
    expect(tailscaleCommands("win32", { ProgramFiles: "D:\\Program Files" }, () => true)).toEqual([
      "tailscale.exe",
      "D:\\Program Files\\Tailscale\\tailscale.exe",
    ]);
    expect(tailscaleCommands("linux", {}, () => true)).toEqual(["tailscale"]);
  });
});

describe("GET /api/share-urls", () => {
  let closeApp: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
  });

  async function setup(extra: Partial<BuildAppOptions> = {}) {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      publicUrl: "http://192.168.1.110:8787",
      publicUrlDetected: true,
      shareUrls: () =>
        shareUrlCandidates({
          port: 8787,
          wildcard: true,
          interfaces: MAC_WITH_TAILSCALE,
          dnsName: "rd-mac.tail1234.ts.net",
        }),
      ...extra,
    });
    closeApp = () => app.close();
    return app;
  }

  it("本机房主拿到候选列表，默认地址排第一", async () => {
    const app = await setup();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const unauth = await app.inject({ url: "/api/share-urls", remoteAddress: "127.0.0.1" });
    expect(unauth.statusCode).toBe(403);
    const response = await app.inject({
      url: "/api/share-urls",
      remoteAddress: "127.0.0.1",
      headers: { "x-hive-owner": localSecret },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      urls: [
        { kind: "lan", url: "http://192.168.1.110:8787" },
        { kind: "tailscale", url: "http://rd-mac.tail1234.ts.net:8787" },
        { kind: "tailscale-ip", url: "http://100.101.102.103:8787" },
      ],
    });
  });

  it("房主经 Tailscale 从别的设备打开（带总令牌）时，默认就是这个地址", async () => {
    const app = await setup();
    const response = await app.inject({
      url: "/api/share-urls",
      remoteAddress: "100.90.1.2",
      headers: { host: "100.101.102.103:8787", authorization: "Bearer join-token" },
    });
    expect(response.json().urls[0]).toEqual({
      kind: "tailscale-ip",
      url: "http://100.101.102.103:8787",
    });
  });

  it("没登录的远程访问者、带访客凭证的人（即使在本机）都拿不到", async () => {
    const app = await setup();
    const remote = await app.inject({
      url: "/api/share-urls",
      remoteAddress: "100.90.1.2",
      headers: { host: "100.101.102.103:8787" },
    });
    expect(remote.statusCode).toBe(403);
    expect(JSON.stringify(remote.json())).not.toContain("192.168.1.110");

    const owner = { authorization: "Bearer join-token", "content-type": "application/json" };
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: owner,
        payload: { expiresInMinutes: 60 },
        remoteAddress: "127.0.0.1",
      })
    ).json() as { token: string };
    const guest = (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username: "alice" },
        remoteAddress: "100.90.1.2",
      })
    ).json() as { token: string };
    expect(guest.token).toBeTruthy();
    for (const remoteAddress of ["100.90.1.2", "127.0.0.1"]) {
      const response = await app.inject({
        url: "/api/share-urls",
        remoteAddress,
        headers: { authorization: `Bearer ${guest.token}` },
      });
      expect(response.statusCode).toBe(403);
    }
  });

  it("Tailscale Serve 这类同机反代转进来的请求不算本机房主", async () => {
    const app = await setup();
    // tailscale serve 把 https://rd-mac.tail1234.ts.net 转给 127.0.0.1:8787：对端是回环地址，
    // Host 是 ts.net 域名，带 X-Forwarded-* 和 Tailscale 身份头
    const response = await app.inject({
      url: "/api/share-urls",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "rd-mac.tail1234.ts.net",
        "x-forwarded-for": "100.90.1.2",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "rd-mac.tail1234.ts.net",
        "tailscale-user-login": "friend@example.com",
      },
    });
    expect(response.statusCode).toBe(403);
    const meta = await app.inject({
      url: "/api/meta",
      remoteAddress: "127.0.0.1",
      headers: { host: "rd-mac.tail1234.ts.net", "x-forwarded-for": "100.90.1.2" },
    });
    expect(meta.json().joinToken).toBeUndefined();
  });

  it("只带 X-Forwarded-For、Host 仍是 localhost 的反代请求也不算本机", () => {
    expect(
      checkLocalRequest(
        {
          socket: { remoteAddress: "127.0.0.1" },
          headers: { host: "localhost:8787", "x-forwarded-for": "100.90.1.2" },
        },
        new Set(["127.0.0.1", "100.101.102.103"]),
      ),
    ).toMatchObject({ local: false });
    // 本机用自己的 Tailscale IP 打开、没经过代理：仍是本机
    expect(
      checkLocalRequest(
        {
          socket: { remoteAddress: "100.101.102.103" },
          headers: { host: "100.101.102.103:8787" },
        },
        new Set(["127.0.0.1", "100.101.102.103"]),
      ),
    ).toEqual({ local: true });
    // 用 ts.net 域名直接打开本机：Host 不是 IP 字面量，按 DNS rebinding 防护不算本机
    expect(
      checkLocalRequest(
        {
          socket: { remoteAddress: "100.101.102.103" },
          headers: { host: "rd-mac.tail1234.ts.net:8787" },
        },
        new Set(["127.0.0.1", "100.101.102.103"]),
      ),
    ).toMatchObject({ local: false });
  });

  it("没有别的候选时只回当前地址（界面上不显示选择）", async () => {
    const app = await setup({ shareUrls: () => [] });
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const response = await app.inject({
      url: "/api/share-urls",
      remoteAddress: "127.0.0.1",
      headers: { "x-hive-owner": localSecret },
    });
    expect(response.json()).toEqual({
      urls: [{ kind: "current", url: "http://192.168.1.110:8787" }],
    });
  });
});

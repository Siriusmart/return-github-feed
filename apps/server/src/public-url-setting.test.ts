import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizePublicUrl } from "@superhive/protocol";
import { buildApp } from "./app.js";
import {
  loadPublicUrl,
  PublicUrlError,
  PublicUrlSetting,
  publicUrlOptions,
} from "./public-url-setting.js";
import { shareUrlCandidates } from "./share-urls.js";
import type { SpawnAgent } from "./local-agents.js";

let dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-public-url-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("normalizePublicUrl（protocol，和桌面端同一套校验）", () => {
  it("只留协议加主机（可带端口），去掉末尾斜杠，主机转小写", () => {
    expect(normalizePublicUrl("https://rd-mac.tail1234.ts.net/")).toEqual({
      url: "https://rd-mac.tail1234.ts.net",
    });
    expect(normalizePublicUrl("  http://hive.example.com:8443 ")).toEqual({
      url: "http://hive.example.com:8443",
    });
    expect(normalizePublicUrl("HTTPS://Hive.Example.com")).toEqual({
      url: "https://hive.example.com",
    });
    expect(normalizePublicUrl("")).toEqual({ url: undefined });
    expect(normalizePublicUrl("   ")).toEqual({ url: undefined });
  });

  it("带路径、查询串、账号密码、别的协议、不是地址的都不收", () => {
    for (const bad of [
      "rd-mac.tail1234.ts.net",
      "ftp://hive.example.com",
      "https://hive.example.com/hive",
      "https://hive.example.com/?a=1",
      "https://hive.example.com/#x",
      "https://user:pass@hive.example.com",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(normalizePublicUrl(bad), bad).toBeUndefined();
    }
  });
});

describe("PublicUrlSetting", () => {
  it("存进数据目录的 public-url.json，重新读（重启）还在；清掉后文件里没有地址", () => {
    const file = path.join(tempDir(), "public-url.json");
    const setting = new PublicUrlSetting({ file });
    expect(setting.state()).toEqual({});
    expect(setting.current()).toBeUndefined();

    expect(setting.set(" https://rd-mac.tail1234.ts.net/ ")).toEqual({
      url: "https://rd-mac.tail1234.ts.net",
    });
    expect(setting.current()).toBe("https://rd-mac.tail1234.ts.net");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      url: "https://rd-mac.tail1234.ts.net",
    });
    expect(new PublicUrlSetting({ file }).current()).toBe("https://rd-mac.tail1234.ts.net");

    expect(setting.set("")).toEqual({});
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
    expect(new PublicUrlSetting({ file }).current()).toBeUndefined();
  });

  it("格式不对不改原来的值，也不动文件", () => {
    const file = path.join(tempDir(), "public-url.json");
    const setting = new PublicUrlSetting({ file });
    setting.set("https://hive.example.com");
    for (const bad of ["https://hive.example.com/path", "ftp://x.example.com", "nope"]) {
      expect(() => setting.set(bad)).toThrow(PublicUrlError);
    }
    expect(setting.current()).toBe("https://hive.example.com");
    expect(loadPublicUrl(file)).toBe("https://hive.example.com");
  });

  it("文件坏了、存的不对、没有文件都按没设过处理", () => {
    const dir = tempDir();
    const file = path.join(dir, "public-url.json");
    expect(loadPublicUrl(file)).toBeUndefined();
    writeFileSync(file, "{not json");
    expect(new PublicUrlSetting({ file }).current()).toBeUndefined();
    writeFileSync(file, JSON.stringify({ url: "https://hive.example.com/with/path" }));
    expect(new PublicUrlSetting({ file }).current()).toBeUndefined();
    writeFileSync(file, "null");
    expect(new PublicUrlSetting({ file }).current()).toBeUndefined();
  });

  it("启动参数优先：网页上只读，改不了，也不会被文件里的值盖掉", () => {
    const file = path.join(tempDir(), "public-url.json");
    writeFileSync(file, JSON.stringify({ url: "https://saved.example.com" }));
    const setting = new PublicUrlSetting({ file, launch: "https://launch.example.com" });
    expect(setting.state()).toEqual({ url: "https://launch.example.com", locked: "launch" });
    expect(() => setting.set("https://other.example.com")).toThrow(
      expect.objectContaining({ reason: "launch" }),
    );
    expect(() => setting.set("")).toThrow(PublicUrlError);
    expect(setting.current()).toBe("https://launch.example.com");
    expect(loadPublicUrl(file)).toBe("https://saved.example.com");
  });

  it("桌面端起的：不读也不写数据目录里的文件，网页上只读", () => {
    const file = path.join(tempDir(), "public-url.json");
    writeFileSync(file, JSON.stringify({ url: "https://saved-by-npm.example.com" }));
    const plain = new PublicUrlSetting({ file, managed: true });
    expect(plain.state()).toEqual({ locked: "host" });
    expect(() => plain.set("https://x.example.com")).toThrow(
      expect.objectContaining({ reason: "host" }),
    );
    expect(loadPublicUrl(file)).toBe("https://saved-by-npm.example.com");
    // 桌面端自己设了地址，经 HIVE_PUBLIC_URL 传进来
    const withUrl = new PublicUrlSetting({
      file,
      managed: true,
      launch: "https://rd-mac.tail1234.ts.net",
    });
    expect(withUrl.state()).toEqual({ url: "https://rd-mac.tail1234.ts.net", locked: "host" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "存不下来时报错，原来的值不变",
    () => {
      const dir = path.join(tempDir(), "data");
      mkdirSync(dir);
      const file = path.join(dir, "public-url.json");
      const setting = new PublicUrlSetting({ file });
      chmodSync(dir, 0o500);
      try {
        expect(() => setting.set("https://hive.example.com")).toThrow(
          expect.objectContaining({ reason: "saveFailed" }),
        );
        expect(setting.current()).toBeUndefined();
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it("没给文件（内存数据库）时只记在内存里", () => {
    const setting = new PublicUrlSetting();
    expect(setting.set("https://hive.example.com")).toEqual({ url: "https://hive.example.com" });
    expect(setting.current()).toBe("https://hive.example.com");
  });
});

function ipv4(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/24`,
  };
}

const INTERFACES = {
  lo0: [{ ...ipv4("127.0.0.1"), internal: true }],
  en0: [ipv4("192.168.1.110")],
};

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const spawn = vi.fn<SpawnAgent>(() => {
  throw new Error("these tests don't start agents");
});

describe("/api/local/public-url", () => {
  let closeApp: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeApp?.();
    closeApp = undefined;
  });

  /** 和 index.ts 一样的接法：publicUrlOptions + 候选里的「对外地址」用 setting.current() */
  async function setup(
    options: { launch?: string; managed?: boolean; file?: string; devWebPort?: string } = {},
  ) {
    const setting = new PublicUrlSetting({
      ...(options.file ? { file: options.file } : {}),
      ...(options.launch ? { launch: options.launch } : {}),
      ...(options.managed ? { managed: true } : {}),
    });
    const wired = publicUrlOptions(setting, () => "http://192.168.1.110:8787");
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      ...wired,
      shareUrls: () =>
        shareUrlCandidates({
          port: 8787,
          wildcard: true,
          interfaces: INTERFACES,
          configured: setting.current(),
        }),
      ...(options.devWebPort ? { devWebPort: options.devWebPort } : {}),
      localAgents: {
        cli,
        serverUrl: "http://127.0.0.1:8787",
        spawn,
        probe: async () => ({ installed: false, version: null }),
        readCliEffort: () => undefined,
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
      ownerToken?: string;
    };
    const owner = { "x-hive-owner": session.ownerToken ?? "" };
    const put = (url: string, headers: Record<string, string> = owner, remoteAddress?: string) =>
      app.inject({
        method: "PUT",
        url: "/api/local/public-url",
        headers,
        payload: { url },
        ...(remoteAddress ? { remoteAddress } : {}),
      });
    return { app, owner, put, setting };
  }

  it("本机房主存了马上生效：share-urls、meta、接入命令跟着变，清掉后回到推算的地址", async () => {
    const file = path.join(tempDir(), "public-url.json");
    const { app, owner, put } = await setup({ file });
    const meta = async () =>
      (
        await app.inject({
          url: "/api/meta",
          headers: { authorization: "Bearer join-token" },
        })
      ).json() as { httpUrl: string; wsUrl: string; mcpUrl: string; agentCommand?: string };
    const shareUrls = async () =>
      (
        await app.inject({
          url: "/api/share-urls",
          headers: { authorization: "Bearer join-token" },
        })
      )
        .json()
        .urls.map((item: { kind: string }) => item.kind);

    expect((await app.inject({ url: "/api/local/public-url", headers: owner })).json()).toEqual({});
    expect((await meta()).httpUrl).toBe("http://192.168.1.110:8787");
    expect(await shareUrls()).toEqual(["lan"]);

    const saved = await put("https://rd-mac.tail1234.ts.net/");
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ url: "https://rd-mac.tail1234.ts.net" });
    expect(loadPublicUrl(file)).toBe("https://rd-mac.tail1234.ts.net");

    const after = await meta();
    expect(after.httpUrl).toBe("https://rd-mac.tail1234.ts.net");
    expect(after.wsUrl).toBe("wss://rd-mac.tail1234.ts.net/ws");
    expect(after.mcpUrl).toBe("https://rd-mac.tail1234.ts.net/mcp");
    expect(after.agentCommand).toContain("--server https://rd-mac.tail1234.ts.net ");
    // 和 HIVE_PUBLIC_URL 一样：对外地址排第一、是默认，局域网照样能选
    expect(await shareUrls()).toEqual(["public", "lan"]);
    // 从别的地址打开也用对外地址（不再按浏览器地址推算）
    const remote = await app.inject({
      url: "/api/meta",
      remoteAddress: "100.90.1.2",
      headers: { host: "100.101.102.103:8787" },
    });
    expect(remote.json().httpUrl).toBe("https://rd-mac.tail1234.ts.net");

    expect((await put("")).json()).toEqual({});
    expect((await meta()).httpUrl).toBe("http://192.168.1.110:8787");
    expect(await shareUrls()).toEqual(["lan"]);
  });

  it("飞书卡片、登录二维码这些网页外链（webUrl，缺省同 publicUrl）也跟着变", async () => {
    const { app, owner, put } = await setup();
    // 页面开在 localhost 上时，二维码里的链接用 webBase()，和飞书卡片的「在网页查看」同一个来源
    const pairUrl = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/local/owner-devices/pair",
          headers: owner,
          payload: { origin: "http://localhost:8787" },
        })
      ).json().url as string;
    expect(await pairUrl()).toMatch(/^http:\/\/192\.168\.1\.110:8787\/\?login=/);
    await put("https://rd-mac.tail1234.ts.net");
    expect(await pairUrl()).toMatch(/^https:\/\/rd-mac\.tail1234\.ts\.net\/\?login=/);
  });

  it("格式不对回 400，原来的值不变", async () => {
    const { app, owner, put } = await setup();
    await put("https://hive.example.com");
    for (const bad of ["https://hive.example.com/hive", "ftp://x.example.com", "x"]) {
      const response = await put(bad);
      expect(response.statusCode, bad).toBe(400);
      expect(response.json().text.key).toBe("error.publicUrl.invalid");
    }
    const notString = await app.inject({
      method: "PUT",
      url: "/api/local/public-url",
      headers: owner,
      payload: { url: 42 },
    });
    expect(notString.statusCode).toBe(400);
    expect((await app.inject({ url: "/api/local/public-url", headers: owner })).json()).toEqual({
      url: "https://hive.example.com",
    });
  });

  it("启动参数设的：只读，PUT 回 409，生效的还是启动参数", async () => {
    const { app, owner, put } = await setup({ launch: "https://launch.example.com" });
    expect((await app.inject({ url: "/api/local/public-url", headers: owner })).json()).toEqual({
      url: "https://launch.example.com",
      locked: "launch",
    });
    const response = await put("https://other.example.com");
    expect(response.statusCode).toBe(409);
    expect(response.json().text.key).toBe("error.publicUrl.launch");
    const meta = await app.inject({
      url: "/api/meta",
      headers: { authorization: "Bearer join-token" },
    });
    expect(meta.json().httpUrl).toBe("https://launch.example.com");
  });

  it("桌面端起的：只读，PUT 回 409 并说去桌面端改", async () => {
    const { app, owner, put } = await setup({ managed: true });
    expect((await app.inject({ url: "/api/local/public-url", headers: owner })).json()).toEqual({
      locked: "host",
    });
    const response = await put("https://x.example.com");
    expect(response.statusCode).toBe(409);
    expect(response.json().text.key).toBe("error.publicUrl.host");
  });

  it("不是本机、没有房主令牌、经 Funnel / Serve 转进来的请求都改不了", async () => {
    const { app, owner, put, setting } = await setup();
    // 别的电脑（即使拿着总令牌）
    expect((await put("https://evil.example.com", owner, "203.0.113.5")).statusCode).toBe(403);
    expect(
      (await put("https://evil.example.com", { authorization: "Bearer join-token" }, "203.0.113.5"))
        .statusCode,
    ).toBe(403);
    // 本机但没带房主令牌、拿总令牌冒充
    expect((await put("https://evil.example.com", {})).statusCode).toBe(401);
    expect(
      (await put("https://evil.example.com", { "x-hive-owner": "join-token" })).statusCode,
    ).toBe(401);
    // tailscale funnel / serve 把 https://<机器>.ts.net 转给 127.0.0.1:8787：对端是回环地址，
    // 带 X-Forwarded-*，Host 是 ts.net 域名
    const funnel = {
      ...owner,
      host: "rd-mac.tail1234.ts.net",
      "x-forwarded-for": "198.51.100.7",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "rd-mac.tail1234.ts.net",
    };
    expect((await put("https://evil.example.com", funnel)).statusCode).toBe(403);
    // 只有 Host 不是本机（没带 forwarded 头的反代）也不行
    expect(
      (await put("https://evil.example.com", { ...owner, host: "rd-mac.tail1234.ts.net" }))
        .statusCode,
    ).toBe(403);
    // 只带 forwarded 头、Host 还是 localhost 也不行
    expect(
      (await put("https://evil.example.com", { ...owner, "x-forwarded-for": "198.51.100.7" }))
        .statusCode,
    ).toBe(403);
    // 别的网站从浏览器里发起
    expect(
      (await put("https://evil.example.com", { ...owner, origin: "https://evil.example" }))
        .statusCode,
    ).toBe(403);
    // 读也一样只限本机
    const read = await app.inject({
      url: "/api/local/public-url",
      headers: { ...owner, host: "rd-mac.tail1234.ts.net", "x-forwarded-for": "198.51.100.7" },
    });
    expect(read.statusCode).toBe(403);
    expect(setting.current()).toBeUndefined();
  });

  it("开发时对外地址填了 https 的也不把 Vite 页面（5188）当成跨站", async () => {
    const { put, owner } = await setup({ devWebPort: "5188" });
    await put("https://rd-mac.tail1234.ts.net");
    const fromVite = await put("https://rd-mac.tail1234.ts.net", {
      ...owner,
      host: "localhost:8787",
      origin: "http://localhost:5188",
    });
    expect(fromVite.statusCode).toBe(200);
    // 别的端口上的本机网页照样拦
    const otherPort = await put("https://rd-mac.tail1234.ts.net", {
      ...owner,
      host: "localhost:8787",
      origin: "http://localhost:3000",
    });
    expect(otherPort.statusCode).toBe(403);
  });

  it("没传设置（沙箱、老接法）时接口 404", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      localAgents: {
        cli,
        serverUrl: "http://127.0.0.1:8787",
        spawn,
        probe: async () => ({ installed: false, version: null }),
        readCliEffort: () => undefined,
      },
    });
    closeApp = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({ url: "/api/local/session", headers: { "x-hive-owner": localSecret } })
    ).json() as {
      ownerToken: string;
    };
    const response = await app.inject({
      url: "/api/local/public-url",
      headers: { "x-hive-owner": session.ownerToken },
    });
    expect(response.statusCode).toBe(404);
  });
});

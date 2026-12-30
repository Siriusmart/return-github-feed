import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildApp } from "../app.js";
import { FakeMailServer } from "./fake-mail-server.js";
import {
  mailProxyUrl,
  realMailClients,
  sendMail,
  verifyMailAccount,
  type MailAccount,
  type MailClients,
} from "./mailbox.js";

/**
 * 邮箱收发跟随「网络代理」：真的 imapflow / nodemailer 经 HTTP CONNECT、SOCKS5 代理连出去，
 * 代理没开时报错写明经的是哪个代理，改了设置后盯收件箱的长连接按新设置重连。
 */

async function until<T>(check: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type FakeProxy = { url: string; targets: string[]; close(): Promise<void> };

/** 只认 CONNECT 的 HTTP 代理：记下要连的目标，回 502 后断开（够看出客户端有没有走代理、交给代理的是哪台主机） */
async function httpConnectProxy(): Promise<FakeProxy> {
  const targets: string[] = [];
  const server = net.createServer((socket) => {
    let head = "";
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const match = /^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head);
      if (match) targets.push(match[1]!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    targets,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 最小的 SOCKS5 代理：不要认证，记下 CONNECT 的目标（域名原样记下），回「拒绝连接」后断开 */
async function socks5Proxy(): Promise<FakeProxy> {
  const targets: string[] = [];
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let greeted = false;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]!) return;
        buffer = buffer.subarray(2 + buffer[1]!);
        greeted = true;
        socket.write(Buffer.from([5, 0]));
      }
      if (buffer.length < 5) return;
      const type = buffer[3];
      let host: string;
      let offset: number;
      if (type === 3) {
        const length = buffer[4]!;
        if (buffer.length < 5 + length + 2) return;
        host = buffer.subarray(5, 5 + length).toString("latin1");
        offset = 5 + length;
      } else if (type === 1) {
        if (buffer.length < 10) return;
        host = [...buffer.subarray(4, 8)].join(".");
        offset = 8;
      } else {
        socket.destroy();
        return;
      }
      targets.push(`${host}:${buffer.readUInt16BE(offset)}`);
      socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `socks5h://127.0.0.1:${port}`,
    targets,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const account = { user: "bot@example.invalid", pass: "secret" };

describe("真的 IMAP / SMTP 客户端经代理连", () => {
  const proxies: FakeProxy[] = [];
  afterEach(async () => {
    for (const proxy of proxies.splice(0)) await proxy.close();
  });

  // 主机名用 .invalid：要是没走代理、在本地解析，会直接报 ENOTFOUND，代理那边什么都收不到
  it.each([
    ["HTTP CONNECT", httpConnectProxy],
    ["SOCKS5（socks5h:// 写法）", socks5Proxy],
  ])("%s：收信、发信都把主机名原样交给代理", async (_name, start) => {
    const proxy = await start();
    proxies.push(proxy);

    const imap = realMailClients.imap({
      host: "imap.mail.invalid",
      port: 993,
      ...account,
      proxy: proxy.url,
    });
    imap.on("error", () => undefined);
    await expect(imap.connect()).rejects.toThrow();
    imap.close();

    const smtp = realMailClients.smtp({
      host: "smtp.mail.invalid",
      port: 465,
      ...account,
      proxy: proxy.url,
    });
    await expect(smtp.verify()).rejects.toThrow();
    smtp.close();

    expect(proxy.targets).toEqual(["imap.mail.invalid:993", "smtp.mail.invalid:465"]);
  });

  it("socks5h:// 换成两个库都认的 socks5://，其余写法不动", () => {
    expect(mailProxyUrl("socks5h://127.0.0.1:7891")).toBe("socks5://127.0.0.1:7891");
    expect(mailProxyUrl("SOCKS5H://u:p@127.0.0.1:7891")).toBe("socks5://u:p@127.0.0.1:7891");
    expect(mailProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(mailProxyUrl("socks4://127.0.0.1:1080")).toBe("socks4://127.0.0.1:1080");
  });
});

describe("收发信用上 proxyFor 给的代理", () => {
  const GMAIL: MailAccount = { channel: "gmail", address: "bot@gmail.com", password: "authcode" };
  const withProxy = (server: FakeMailServer, proxy: string | undefined): MailClients => ({
    ...server.mailClients(),
    proxyFor: () => proxy,
  });

  it("验证账号、发信都带上代理；没给 proxyFor 时直连", async () => {
    const server = new FakeMailServer();
    await verifyMailAccount(GMAIL, withProxy(server, "http://127.0.0.1:7890"));
    await sendMail(GMAIL, withProxy(server, "http://127.0.0.1:7890"), {
      to: ["sam@example.com"],
      subject: "hi",
      text: "hello",
    });
    await verifyMailAccount(GMAIL, server.mailClients());
    expect(server.connections).toEqual([
      { kind: "imap", host: "imap.gmail.com", port: 993, proxy: "http://127.0.0.1:7890" },
      { kind: "smtp", host: "smtp.gmail.com", port: 465, proxy: "http://127.0.0.1:7890" },
      { kind: "smtp", host: "smtp.gmail.com", port: 465, proxy: "http://127.0.0.1:7890" },
      { kind: "imap", host: "imap.gmail.com", port: 993 },
      { kind: "smtp", host: "smtp.gmail.com", port: 465 },
    ]);
  });

  it("连不上时写明经的哪个代理（账号密码打码）；直连时还是原来的说法", async () => {
    const server = new FakeMailServer();
    server.smtpOffline = true;
    const draft = { to: ["sam@example.com"], subject: "hi", text: "hello" };
    await expect(
      sendMail(GMAIL, withProxy(server, "http://user:pass@127.0.0.1:7890"), draft),
    ).rejects.toMatchObject({
      text: {
        key: "error.mail.smtpFailedViaProxy",
        params: {
          host: "smtp.gmail.com",
          proxy: "http://***:***@127.0.0.1:7890",
          error: "Connection timeout",
        },
      },
    });
    await expect(sendMail(GMAIL, server.mailClients(), draft)).rejects.toMatchObject({
      text: { key: "error.mail.smtpFailed", params: { host: "smtp.gmail.com" } },
    });

    server.offline = true;
    await expect(
      verifyMailAccount(GMAIL, withProxy(server, "socks5h://127.0.0.1:7891")),
    ).rejects.toMatchObject({
      text: {
        key: "error.mail.imapFailedViaProxy",
        params: { host: "imap.gmail.com", proxy: "socks5h://127.0.0.1:7891" },
      },
    });
  });
});

describe("Server 的邮箱跟着底栏「网络代理」走", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("跟随系统、手动、NO_PROXY、不用代理都生效；改了设置后盯收件箱的连接按新设置重连", async () => {
    const server = new FakeMailServer();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      mail: { clients: server.mailClients() },
      networkProxy: {
        env: () => ({ PATH: "/bin" }),
        readSystem: () => ({
          https: "http://127.0.0.1:7890",
          http: "http://127.0.0.1:7890",
          bypass: [],
        }),
      },
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`);
    close = async () => {
      socket.close();
      await app.close();
    };
    // 连接邮箱要房主在房间里
    const events: Array<{ type: string }> = [];
    socket.on("message", (data) => events.push(JSON.parse(data.toString())));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(
      JSON.stringify({
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: "general",
        token: "test-token",
      }),
    );
    await until(() => events.find((event) => event.type === "room.snapshot"));
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };
    const setProxy = async (payload: object) =>
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/local/network-proxy",
            headers: owner,
            payload,
          })
        ).statusCode,
      ).toBe(200);
    const imapSince = (from: number) =>
      server.connections.slice(from).filter((item) => item.kind === "imap");

    // 跟随系统：连接时验证收信、发信，之后盯收件箱，都走系统代理
    const created = await app.inject({
      method: "POST",
      url: "/api/rooms/general/mail",
      headers: { Authorization: "Bearer test-token" },
      payload: {
        channel: "qqmail",
        ownerName: "rd",
        address: "bot@qq.com",
        password: "authcode",
        notify: "off",
      },
    });
    expect(created.statusCode).toBe(201);
    await until(() => server.openConnections === 1);
    expect(server.connections).toEqual([
      { kind: "imap", host: "imap.qq.com", port: 993, proxy: "http://127.0.0.1:7890" },
      { kind: "smtp", host: "smtp.qq.com", port: 465, proxy: "http://127.0.0.1:7890" },
      { kind: "imap", host: "imap.qq.com", port: 993, proxy: "http://127.0.0.1:7890" },
    ]);

    // 改成手动 socks：盯收件箱的长连接当场按新地址重连，旧连接关掉
    let mark = server.connections.length;
    await setProxy({ mode: "manual", url: "socks5h://127.0.0.1:7891", noProxy: "" });
    await until(() => imapSince(mark).length === 1 && server.openConnections === 1);
    expect(imapSince(mark)).toEqual([
      { kind: "imap", host: "imap.qq.com", port: 993, proxy: "socks5h://127.0.0.1:7891" },
    ]);

    // 国内邮箱写进 NO_PROXY：直连
    mark = server.connections.length;
    await setProxy({ noProxy: ".qq.com" });
    await until(() => imapSince(mark).length === 1 && server.openConnections === 1);
    expect(imapSince(mark)).toEqual([{ kind: "imap", host: "imap.qq.com", port: 993 }]);

    // 不用代理：一律直连
    await setProxy({ mode: "none" });
    mark = server.connections.length;
    await setProxy({ mode: "manual", url: "http://127.0.0.1:7890", noProxy: "" });
    await until(() => imapSince(mark).length === 1 && server.openConnections === 1);
    expect(imapSince(mark)[0]).toMatchObject({ proxy: "http://127.0.0.1:7890" });
    mark = server.connections.length;
    await setProxy({ mode: "none" });
    await until(() => imapSince(mark).length === 1 && server.openConnections === 1);
    expect(imapSince(mark)).toEqual([{ kind: "imap", host: "imap.qq.com", port: 993 }]);
  });
});

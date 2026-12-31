import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LIMITS,
  type ChatMessage,
  type ServerEvent,
  type UploadedAttachment,
} from "@superhive/protocol";
import { buildApp, type BuildAppOptions } from "./app.js";
import { Peer } from "./test-peer.js";
import type { HiveDatabase } from "./database.js";
import type { AttachmentStore } from "./attachment-store.js";

const OWNER = { Authorization: "Bearer test-token" };
const errorCode = (event: ServerEvent) => (event.type === "error" ? event.code : undefined);

/** 1×1 透明 PNG */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("附件", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  async function start(options: Partial<BuildAppOptions> = {}) {
    let now = Date.now();
    const dir = mkdtempSync(path.join(tmpdir(), "hive-att-test-"));
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      attachmentsDir: dir,
      now: () => now,
      ...options,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const upload = async (
      name: string,
      content: Buffer | string,
      headers: Record<string, string> = OWNER,
      roomId = "general",
    ) => {
      const form = new FormData();
      form.append(
        "file",
        new Blob([typeof content === "string" ? content : new Uint8Array(content)]),
        name,
      );
      const response = await fetch(`${base}/api/rooms/${roomId}/attachments`, {
        method: "POST",
        headers,
        body: form,
      });
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as Record<string, any>,
        text,
      };
    };
    const download = (id: string, headers: Record<string, string> = OWNER) =>
      fetch(`${base}/api/attachments/${id}`, { headers });
    const join = async (username: string, type: "human" | "agent", token = "test-token") => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({ type: "participant.join", username, participantType: type, token });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const sendMessage = async (peer: Peer, input: Record<string, unknown>) => {
      peer.send({ type: "message.send", ...input });
      return peer.next((event) => event.type === "message.created" || event.type === "error");
    };
    const guest = async (username: string, roomId = "general") => {
      const json = { ...OWNER, "Content-Type": "application/json" };
      if (roomId !== "general") {
        await fetch(`${base}/api/rooms`, {
          method: "POST",
          headers: json,
          body: JSON.stringify({ id: roomId }),
        });
      }
      const invite = (await (
        await fetch(`${base}/api/rooms/${roomId}/invites`, {
          method: "POST",
          headers: json,
          body: JSON.stringify({ expiresInMinutes: 60, allowAgents: false }),
        })
      ).json()) as { token: string };
      const redeemed = (await (
        await fetch(`${base}/api/invites/redeem`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: invite.token, username }),
        })
      ).json()) as { token: string };
      return { token: redeemed.token, headers: { Authorization: `Bearer ${redeemed.token}` } };
    };
    return {
      app,
      dir,
      base,
      port,
      upload,
      download,
      join,
      sendMessage,
      guest,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  async function ownerHeaders(app: Awaited<ReturnType<typeof buildApp>>) {
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    return { "x-hive-owner": session.owner.ownerToken };
  }

  const created = (event: ServerEvent): ChatMessage => {
    if (event.type !== "message.created")
      throw new Error(`expected message.created: ${JSON.stringify(event)}`);
    return event.message;
  };

  it("上传图片后只有上传者能读；随消息发出后同房间可读、其他房间拒绝", async () => {
    const { upload, download, join, sendMessage, guest } = await start();
    const owner = await join("rd", "human");
    const alice = await guest("alice");
    const outsider = await guest("eve", "secret");

    const uploaded = await upload("../../shot.png", PNG);
    expect(uploaded.status).toBe(201);
    const item = uploaded.body as UploadedAttachment;
    expect(item).toMatchObject({
      name: "shot.png",
      kind: "image",
      mime: "image/png",
      size: PNG.length,
      width: 1,
      height: 1,
      roomId: "general",
    });
    // 还没发出：访客（另一个上传者）看不到
    expect((await download(item.id, alice.headers)).status).toBe(404);
    expect((await download(item.id)).status).toBe(200);

    // 只带附件、正文为空
    const message = created(
      await sendMessage(owner, { clientMessageId: "m1", attachmentIds: [item.id] }),
    );
    expect(message.content).toBe("");
    expect(message.attachments).toEqual([
      expect.objectContaining({ id: item.id, name: "shot.png", kind: "image" }),
    ]);

    const read = await download(item.id, alice.headers);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    expect(read.headers.get("content-disposition")).toMatch(/^inline/);
    expect(Buffer.from(await read.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await download(item.id, outsider.headers)).status).toBe(403);
    expect((await download(item.id, {})).status).toBe(401);
    // 凭证只认 Authorization 头，不认 URL 参数
    expect((await fetch(`${read.url}?token=test-token`)).status).toBe(401);
  });

  it("HTML、SVG 按纯文本下载，不交给浏览器渲染；二进制文件不内联", async () => {
    const { upload, download } = await start();
    const html = (await upload("page.html", "<script>alert(1)</script>")).body;
    expect(html).toMatchObject({ kind: "text", mime: "text/plain" });
    const svg = (await upload("logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>')).body;
    expect(svg.kind).toBe("text");
    const response = await download(html.id);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    const binary = (await upload("blob.dat", Buffer.from([0, 1, 2, 3, 0xff]))).body;
    expect(binary).toMatchObject({ kind: "file", mime: "application/octet-stream" });
  });

  it("认出常见音视频的文件头：mp4 / mov / webm / mp3 / wav 记成对应 MIME，下载照旧 attachment + sandbox", async () => {
    const { upload, download } = await start();
    const box = (brand: string) =>
      Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from(`ftyp${brand}`, "latin1"),
        Buffer.alloc(16),
      ]);
    const cases: Array<[string, Buffer, string]> = [
      ["clip.mp4", box("isom"), "video/mp4"],
      ["clip.mov", box("qt  "), "video/quicktime"],
      ["voice.m4a", box("M4A "), "audio/mp4"],
      ["clip.webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), "video/webm"],
      [
        "song.mp3",
        Buffer.concat([Buffer.from("ID3", "latin1"), Buffer.from([4, 0, 0, 0])]),
        "audio/mpeg",
      ],
      [
        "tone.wav",
        Buffer.concat([
          Buffer.from("RIFF", "latin1"),
          Buffer.alloc(4),
          Buffer.from("WAVEfmt ", "latin1"),
        ]),
        "audio/wav",
      ],
    ];
    for (const [name, bytes, mime] of cases) {
      const item = (await upload(name, bytes)).body;
      expect(item, name).toMatchObject({ kind: "file", mime });
    }
    const video = (await upload("clip.mp4", box("mp42"))).body;
    const response = await download(video.id);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("文件头是 %PDF- 的记成 application/pdf（开头像文本也一样），下载照旧 attachment + sandbox", async () => {
    const { upload, download } = await start();
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "latin1");
    const item = (await upload("报告", pdf)).body;
    expect(item).toMatchObject({ kind: "file", mime: "application/pdf" });
    const response = await download(item.id);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    // 只是扩展名叫 .pdf 的文本照旧是文本
    expect((await upload("fake.pdf", "hello")).body).toMatchObject({ kind: "text" });
  });

  it("HTML 附件可换短时预览链接：只给 html、按读权限、过期失效，响应是不透明源的 sandbox 页面", async () => {
    const { upload, join, sendMessage, guest, base, advance } = await start();
    const owner = await join("rd", "human");
    const alice = await guest("alice");
    const outsider = await guest("eve", "secret");
    const preview = (id: string, headers: Record<string, string> = OWNER) =>
      fetch(`${base}/api/attachments/${id}/preview`, { method: "POST", headers });
    const page = "<!doctype html><script>document.title = 'ok'</script><h1>Hi</h1>";
    const html = (await upload("report.html", page)).body;
    const text = (await upload("notes.txt", "hello")).body;
    created(
      await sendMessage(owner, {
        clientMessageId: "html",
        content: "看看",
        attachmentIds: [html.id, text.id],
      }),
    );

    // 只有 html 能预览；没有读权限的拿不到；不带凭证不行
    expect((await preview(text.id)).status).toBe(415);
    expect((await preview(html.id, outsider.headers)).status).toBe(403);
    expect((await preview(html.id, {})).status).toBe(401);

    // 同房间的访客和下载权限一致，也能预览
    const granted = await preview(html.id, alice.headers);
    expect(granted.status).toBe(200);
    const { url } = (await granted.json()) as { url: string };
    expect(url).toMatch(/^\/api\/attachment-previews\/[\w-]{20,}$/);

    // 预览地址本身不需要凭证，返回原文和 sandbox CSP（没有 allow-same-origin，onSend 没覆盖它）
    const served = await fetch(`${base}${url}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(served.headers.get("content-disposition")).toBe("inline");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("cache-control")).toBe("no-store");
    expect(served.headers.get("referrer-policy")).toBe("no-referrer");
    const policy = served.headers.get("content-security-policy") ?? "";
    expect(policy).toMatch(/^sandbox allow-scripts allow-popups allow-forms allow-modals;/);
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy).not.toContain("script-src 'self'");
    expect(await served.text()).toBe(page);

    // 网页和 Server 不同源（开发时的 Vite、单独部署的前端）：申请时的 Origin 进 frame-ancestors，弹窗里才嵌得进去；
    // 乱写的 Origin 不会被塞进 CSP
    const crossOrigin = await preview(html.id, { ...OWNER, Origin: "http://localhost:5188" });
    const crossUrl = ((await crossOrigin.json()) as { url: string }).url;
    expect((await fetch(`${base}${crossUrl}`)).headers.get("content-security-policy")).toContain(
      "frame-ancestors 'self' http://localhost:5188;",
    );
    const bogus = await preview(html.id, { ...OWNER, Origin: "javascript:alert(1); script-src *" });
    const bogusUrl = ((await bogus.json()) as { url: string }).url;
    const bogusPolicy = (await fetch(`${base}${bogusUrl}`)).headers.get("content-security-policy");
    expect(bogusPolicy).toContain("frame-ancestors 'self';");
    expect(bogusPolicy).not.toContain("javascript");

    // 猜不到的 token、过期后的 token 都是 404
    expect((await fetch(`${base}/api/attachment-previews/nope`)).status).toBe(404);
    advance(5 * 60_000 + 1);
    expect((await fetch(`${base}${url}`)).status).toBe(404);
  });

  it("重发同一条消息幂等；附件不能被第二条消息再用；空消息被拒", async () => {
    const { upload, join, sendMessage } = await start();
    const owner = await join("rd", "human");
    const item = (await upload("a.txt", "hello")).body;
    const first = created(
      await sendMessage(owner, {
        clientMessageId: "same",
        content: "看看",
        attachmentIds: [item.id],
      }),
    );
    const again = created(
      await sendMessage(owner, {
        clientMessageId: "same",
        content: "看看",
        attachmentIds: [item.id],
      }),
    );
    expect(again.id).toBe(first.id);
    // 被拒时带回那条的 clientMessageId：网页据此把先显示出来的那条标成没发出去
    const reused = await sendMessage(owner, { clientMessageId: "other", attachmentIds: [item.id] });
    expect(errorCode(reused)).toBe("ATTACHMENT_UNAVAILABLE");
    expect(reused).toMatchObject({ clientMessageId: "other" });
    const empty = await sendMessage(owner, { clientMessageId: "empty", content: "  " });
    expect(errorCode(empty)).toBe("EMPTY_MESSAGE");
    expect(empty).toMatchObject({ clientMessageId: "empty" });
    // 格式就不对（正文超长）的也带回
    const tooLong = await sendMessage(owner, {
      clientMessageId: "long",
      content: "x".repeat(LIMITS.maxMessageLength + 1),
    });
    expect(errorCode(tooLong)).toBe("MESSAGE_TOO_LONG");
    expect(tooLong).toMatchObject({ clientMessageId: "long" });
  });

  it("访客不能把别人待发的附件挂到自己消息上，也不能跨房间", async () => {
    const { upload, join, sendMessage, guest } = await start();
    await join("rd", "human");
    const ownerItem = (await upload("a.txt", "secret")).body;
    const alice = await guest("alice");
    const alicePeer = await join("alice", "human", alice.token);
    expect(
      errorCode(
        await sendMessage(alicePeer, { clientMessageId: "x", attachmentIds: [ownerItem.id] }),
      ),
    ).toBe("ATTACHMENT_UNAVAILABLE");
    const own = (await upload("b.txt", "mine", alice.headers)).body;
    expect(
      created(await sendMessage(alicePeer, { clientMessageId: "y", attachmentIds: [own.id] }))
        .attachments,
    ).toHaveLength(1);
    // 访客上传到别的房间
    expect((await upload("c.txt", "x", alice.headers, "secret")).status).toBe(403);
  });

  it("未发出的附件 24 小时后过期，清理后文件删除", async () => {
    const { app, upload, download, join, sendMessage, advance, dir } = await start();
    const owner = await join("rd", "human");
    const item = (await upload("old.txt", "stale")).body;
    advance(24 * 60 * 60_000 + 1);
    expect((await download(item.id)).status).toBe(410);
    expect(
      errorCode(await sendMessage(owner, { clientMessageId: "late", attachmentIds: [item.id] })),
    ).toBe("ATTACHMENT_EXPIRED");
    const files = () => readdirSync(dir).filter((name) => name !== ".tmp");
    expect(files()).toHaveLength(1);
    (app as unknown as { attachmentStore: { sweep(): unknown } }).attachmentStore.sweep();
    expect(readdirSync(path.join(dir, files()[0]!))).toEqual([]);
  });

  it("撤回只撤这条消息的引用；内容相同的另一条仍可读，最后一个引用撤回后文件被清理", async () => {
    const { upload, download, join, sendMessage, advance, dir, app } = await start();
    const owner = await join("rd", "human");
    const a = (await upload("same.txt", "shared content")).body;
    const b = (await upload("same-copy.txt", "shared content")).body;
    expect(a.sha256).toBe(b.sha256);
    const m1 = created(await sendMessage(owner, { clientMessageId: "1", attachmentIds: [a.id] }));
    const m2 = created(await sendMessage(owner, { clientMessageId: "2", attachmentIds: [b.id] }));

    owner.send({ type: "message.delete", messageId: m1.id });
    const deleted = await owner.next((event) => event.type === "message.deleted");
    expect(deleted.type === "message.deleted" && deleted.message.attachments).toBeFalsy();
    expect((await download(a.id)).status).toBe(410);
    expect((await download(b.id)).status).toBe(200);

    const sweep = () =>
      (app as unknown as { attachmentStore: { sweep(): unknown } }).attachmentStore.sweep();
    advance(11 * 60_000);
    sweep();
    const blob = path.join(dir, a.sha256.slice(0, 2));
    expect(readdirSync(blob)).toHaveLength(1);

    owner.send({ type: "message.delete", messageId: m2.id });
    await owner.next((event) => event.type === "message.deleted");
    advance(11 * 60_000);
    sweep();
    expect(existsSync(blob) ? readdirSync(blob) : []).toHaveLength(0);
  });

  it("只有房主可调整本房间额度，按文件实际大小计算，扩容后原图能重传", async () => {
    const { app, upload, download, guest } = await start({ roomAttachmentQuotaBytes: PNG.length });
    const other = await guest("visitor", "other");
    const headers = await ownerHeaders(app);
    const url = "/api/local/rooms/general/attachment-quota";
    const mb = 1024 * 1024;
    const change = (quotaBytes: number | null) =>
      app.inject({ method: "PUT", url, headers, payload: { quotaBytes } });
    for (const path of ["attachment-quota", "attachments-preview", "attachments-prune"]) {
      const res = await app.inject({
        method: path === "attachment-quota" ? "PUT" : "POST",
        url: "/api/local/rooms/other/" + path,
        headers: other.headers,
        payload: { days: 7 },
      });
      expect([401, 403]).toContain(res.statusCode);
    }
    for (const bytes of [0, -mb, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await change(bytes)).statusCode).toBe(400);
    }
    expect((await upload("a.png", PNG)).status).toBe(201);
    expect((await upload("b.png", PNG)).body).toMatchObject({
      code: "ROOM_ATTACHMENT_QUOTA",
      attachmentQuotaBytes: PNG.length,
      attachmentBytes: PNG.length,
    });
    expect((await change(mb)).json()).toMatchObject({
      attachmentQuotaBytes: mb,
      defaultAttachmentQuotaBytes: PNG.length,
    });
    expect(
      (await upload("other.txt", "x".repeat(PNG.length + 1), other.headers, "other")).status,
    ).toBe(413);
    expect((await change(null)).json().attachmentQuotaBytes).toBe(PNG.length);
    await change(mb);
    const retry = await upload("b.png", PNG);
    expect(retry.status).toBe(201);
    expect(Buffer.from(await (await download(retry.body.id)).arrayBuffer())).toEqual(PNG);
    expect((await change(null)).statusCode).toBe(409);
    expect(
      (await app.inject({ method: "GET", url: "/api/local/rooms/general/storage", headers })).json()
        .attachmentQuotaBytes,
    ).toBe(mb);
  });

  it("只清预览过的旧附件，保留正文、其它元数据、待发、共享文件和其他房间", async () => {
    const { app, upload, join, sendMessage, download, guest, advance } = await start({
      roomRetention: false,
    });
    const owner = await join("rd", "human");
    const other = await guest("visitor", "other");
    const shared = await upload("shared.png", PNG, other.headers, "other");
    const headers = await ownerHeaders(app);
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const sql = db.connection();
    const sent = async (age: number, content: string) => {
      const file = await upload("image.png", PNG);
      const message = created(
        await sendMessage(owner, {
          clientMessageId: file.body.id,
          content,
          attachmentIds: [file.body.id],
        }),
      );
      sql
        .prepare(
          "UPDATE messages SET created_at = ?, meta = json_set(meta, '$.extra', 42) WHERE id = ?",
        )
        .run(new Date(Date.now() - age * 86400000).toISOString(), message.id);
      return { fileId: file.body.id as string, message };
    };
    const oldest = await sent(100, "");
    const old = await sent(40, "保留正文");
    const recent = await sent(10, "本次不删");
    const fresh = await sent(1, "新消息");
    const justSent = await sent(0.05, "刚发不久");
    const pending = await upload("pending.png", PNG);
    const preview = (payload: number | object) =>
      app.inject({
        method: "POST",
        headers,
        url: "/api/local/rooms/general/attachments-preview",
        payload: typeof payload === "number" ? { days: payload } : payload,
      });
    const prune = (payload: object, room = "general") =>
      app.inject({
        method: "POST",
        headers,
        url: `/api/local/rooms/${room}/attachments-prune`,
        payload,
      });
    for (const invalid of [
      {},
      { days: -1 },
      { days: 3651 },
      { days: 1.5 },
      { hours: 0 },
      { hours: 721 },
      { days: 1, hours: 1 },
      { before: "not-a-date" },
      { before: "2099-01-01T00:00:00.000Z" },
    ]) {
      expect((await preview(invalid)).statusCode).toBe(400);
    }
    expect((await preview(2)).json().attachments).toBe(3);
    expect((await preview(7)).json().attachments).toBe(3);
    expect((await preview(90)).json().attachments).toBe(1);
    expect((await preview({ hours: 12 })).json().attachments).toBe(4);
    expect((await preview({ days: 0 })).json().attachments).toBe(5);
    expect(
      (await preview({ before: new Date(Date.now() - 2 * 86400000).toISOString() })).json()
        .attachments,
    ).toBe(3);
    const { days, before, revision, attachments, attachmentBytes } = (await preview(30)).json();
    expect([attachments, attachmentBytes]).toEqual([2, PNG.length * 2]);
    const request = { days, before, revision };
    expect((await prune({ days })).statusCode).toBe(400);
    expect((await prune({ ...request, days: 7 })).statusCode).toBe(409);
    expect((await prune({ ...request, before: "2099-01-01T00:00:00.000Z" })).statusCode).toBe(409);
    expect((await prune({ before, revision })).statusCode).toBe(409);
    expect((await prune(request, "other")).statusCode).toBe(409);
    expect((await download(old.fileId)).status).toBe(200);
    const result = await prune(request);
    expect(result.json()).toMatchObject({
      attachmentBytes: 4 * PNG.length,
      attachments: 4,
      retention: { days: 30 },
    });
    expect(await owner.next((e) => e.type === "attachments.pruned")).toMatchObject({
      roomId: "general",
      seqs: [oldest.message.seq, old.message.seq],
    });
    expect((await prune(request)).statusCode).toBe(409);
    for (const { fileId, message } of [oldest, old]) {
      expect(db.getMessage(message.id)).toMatchObject({
        seq: message.seq,
        content: message.content,
        attachmentsCleared: true,
      });
      expect(db.getMessage(message.id)?.attachments).toBeUndefined();
      expect(
        sql
          .prepare("SELECT json_extract(meta, '$.extra') FROM messages WHERE id=?")
          .pluck()
          .get(message.id),
      ).toBe(42);
      expect((await download(fileId)).status).toBe(410);
    }
    expect((await download(pending.body.id)).status).toBe(200);
    advance(11 * 60_000);
    const store = (
      app as unknown as { attachmentStore: import("./attachment-store.js").AttachmentStore }
    ).attachmentStore;
    store.sweep();
    expect(store.listSent("general").map((a) => a.id)).toEqual([
      justSent.fileId,
      fresh.fileId,
      recent.fileId,
    ]);
    expect((await download(old.fileId)).status).toBe(404);
    expect((await download(fresh.fileId)).status).toBe(200);
    expect((await download(shared.body.id, other.headers)).status).toBe(200);

    // 接着用自定义截止时间清 2 天前的（recent），再用自定义小时清 fresh，再用 days: 0 清掉全部（justSent）
    const customBefore = (
      await preview({ before: new Date(Date.now() - 2 * 86400000).toISOString() })
    ).json();
    expect(customBefore.attachments).toBe(1);
    expect(
      (
        await prune({
          before: customBefore.before,
          revision: customBefore.revision,
        })
      ).statusCode,
    ).toBe(200);
    expect(await owner.next((e) => e.type === "attachments.pruned")).toMatchObject({
      roomId: "general",
      seqs: [recent.message.seq],
    });
    const byHours = (await preview({ hours: 12 })).json();
    expect(byHours.attachments).toBe(1);
    expect(
      (
        await prune({
          hours: byHours.hours,
          before: byHours.before,
          revision: byHours.revision,
        })
      ).json(),
    ).toMatchObject({ attachmentBytes: 2 * PNG.length, attachments: 2 });
    const clearAll = (await preview({ days: 0 })).json();
    expect(clearAll.attachments).toBe(1);
    expect(
      (
        await prune({
          days: 0,
          before: clearAll.before,
          revision: clearAll.revision,
        })
      ).json(),
    ).toMatchObject({ attachmentBytes: PNG.length, attachments: 1 });
    expect((await download(pending.body.id)).status).toBe(200);
    expect((await download(shared.body.id, other.headers)).status).toBe(200);
  });

  it("仅房主收到八成预警，跨窗口暂缓，存不下时升级，空间恢复后旧卡失效", async () => {
    const { app, base, upload, guest, join, advance } = await start({
      roomAttachmentQuotaBytes: 100,
    });
    const headers = await ownerHeaders(app);
    const owner = await join("rd", "human");
    const agent = await join("worker", "agent");
    const visitor = await guest("visitor");
    const other = await join("visitor", "human", visitor.token);
    const next = async (who: Peer = owner) => {
      const event = await who.next((e) => e.type === "attachments.space");
      if (event.type !== "attachments.space") throw new Error("missing owner event");
      return event.space;
    };
    const dismiss = (id: string, auth: Record<string, string> = headers) =>
      app.inject({
        method: "POST",
        url: "/api/local/rooms/general/attachment-notice/dismiss",
        headers: auth,
        payload: { id },
      });
    expect((await upload("first", "a".repeat(79))).status).toBe(201);
    expect((await next()).notice).toBeUndefined();
    const last = await upload("last", "b");
    const warning = (await next()).notice!;
    expect(warning.level).toBe("warning");
    expect([401, 403]).toContain((await dismiss(warning.id, visitor.headers)).statusCode);
    const second = await join("owner2", "human");
    expect((await dismiss(warning.id)).statusCode).toBe(200);
    expect((await next()).notice).toBeUndefined();
    expect((await next(second)).notice).toBeUndefined();
    expect((await upload("extra", "c".repeat(21))).status).toBe(413);
    const full = (await next()).notice!;
    expect(full.level).toBe("full");
    expect(full.id).not.toBe(warning.id);
    expect((await dismiss(warning.id)).statusCode).toBe(409);
    expect((await upload("retry", "d".repeat(21))).status).toBe(413);
    expect((await next()).notice).toEqual(full);
    expect((await dismiss(full.id)).statusCode).toBe(200);
    expect((await next()).notice).toBeUndefined();
    advance(86400000);
    expect((await upload("retry", "e".repeat(21))).status).toBe(413);
    expect((await next()).notice?.id).not.toBe(full.id);
    const removed = await fetch(base + "/api/attachments/" + last.body.id, {
      method: "DELETE",
      headers: OWNER,
    });
    expect(removed.status).toBe(204);
    expect((await next()).notice).toBeUndefined();
    for (const peer of [agent, other])
      expect(peer.events.some((e) => e.type === "attachments.space")).toBe(false);
  });

  it("滚动清理须先开启，实收后按最早的消息整组回收，保护在用、最近、访客和不足以腾出空间的情况", async () => {
    const kb = 1024;
    const { app, upload, download, join, guest, sendMessage } = await start({
      roomAttachmentQuotaBytes: 300 * kb,
      roomRetention: false,
    });
    const headers = await ownerHeaders(app);
    const owner = await join("rd", "human");
    const visitor = await guest("visitor");
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const sql = db.connection();
    const toggle = (enabled: unknown, auth: Record<string, string> = headers) =>
      app.inject({
        method: "PUT",
        url: "/api/local/rooms/general/attachment-rolling",
        headers: auth,
        payload: { enabled },
      });
    const sent = async (age: number, ...sizes: number[]) => {
      const ids: string[] = [];
      for (const size of sizes) ids.push((await upload("test.txt", "a".repeat(size * kb))).body.id);
      const message = created(
        await sendMessage(owner, { content: "正文", clientMessageId: ids[0], attachmentIds: ids }),
      );
      sql
        .prepare("UPDATE messages SET created_at=? WHERE id=?")
        .run(new Date(Date.now() - age * 86400000).toISOString(), message.id);
      return message;
    };
    const locked = await sent(90, 35);
    db.createInvocation({
      message: locked,
      agent: db.upsertParticipant({ roomId: "general", type: "agent", username: "bot" }),
      status: "queued",
    });
    const keep = await sent(8, 45);
    const oldest = await sent(20, 60, 30);
    const fresh = await sent(6, 100);
    const incoming = "n".repeat(110 * kb);
    expect((await upload("no.txt", incoming)).status).toBe(413);
    expect([401, 403]).toContain((await toggle(true, visitor.headers)).statusCode);
    expect((await toggle("true")).statusCode).toBe(400);
    expect((await toggle(true)).json()).toMatchObject({ attachmentRolling: true, attachments: 5 });
    expect((await upload("guest.txt", incoming, visitor.headers)).status).toBe(413);
    expect((await upload("too-big", "z".repeat(175 * kb))).status).toBe(413);
    expect((await upload("larger-than-quota", "z".repeat(301 * kb))).status).toBe(413);
    sql.exec(
      "CREATE TRIGGER fail_upload BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT, 'no write'); END",
    );
    expect((await upload("failed", incoming)).status).toBeGreaterThanOrEqual(400);
    sql.exec("DROP TRIGGER fail_upload");
    expect(
      sql.prepare("SELECT COUNT(*) FROM attachments WHERE revoked_at IS NOT NULL").pluck().get(),
    ).toBe(0);
    expect(owner.events.some((e) => e.type === "attachments.pruned")).toBe(false);
    const result = await upload("ok", incoming);
    expect(result.status).toBe(201);
    expect(await owner.next((e) => e.type === "attachments.pruned")).toMatchObject({
      seqs: [oldest.seq],
    });
    // 之前被拒绝的大文件不再决定本次滚动成功后的提醒级别。
    expect(
      await owner.next(
        (e) => e.type === "attachments.space" && e.space.attachmentBytes === 290 * kb,
      ),
    ).toMatchObject({
      space: { notice: { level: "warning" } },
    });
    expect(db.getMessage(oldest.id)).toMatchObject({ content: "正文", attachmentsCleared: true });
    for (const file of oldest.attachments!) expect((await download(file.id)).status).toBe(410);
    for (const message of [locked, keep, fresh])
      expect((await download(message.attachments![0]!.id)).status).toBe(200);
    expect((await toggle(false)).json()).toMatchObject({
      attachmentRolling: false,
      attachmentBytes: 290 * kb,
    });
    expect((await upload("off", "x".repeat(20 * kb))).status).toBe(413);
    expect((await download(keep.attachments![0]!.id)).status).toBe(200);
  });

  it("超出房间配额与单文件上限时拒绝", async () => {
    const { upload } = await start({ roomAttachmentQuotaBytes: 1024 });
    expect((await upload("a.txt", "x".repeat(800))).status).toBe(201);
    const over = await upload("b.txt", "y".repeat(800));
    expect(over.status).toBe(413);
    expect(over.body.code).toBe("ROOM_ATTACHMENT_QUOTA");
  });

  it("单个文件超过 20 MiB 被拒绝，临时文件不残留", async () => {
    const { upload, dir } = await start();
    const big = await upload("big.bin", Buffer.alloc(20 * 1024 * 1024 + 1, 1));
    expect(big.status, big.text).toBe(413);
    expect(big.body.code).toBe("ATTACHMENT_TOO_LARGE");
    expect(readdirSync(path.join(dir, ".tmp"))).toEqual([]);
  });

  it("上传中途取消不留下记录和临时文件", async () => {
    const { port, dir, upload } = await start();
    await new Promise<void>((resolve) => {
      const boundary = "----hive";
      const request = httpRequest({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/rooms/general/attachments",
        headers: {
          ...OWNER,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(5 * 1024 * 1024),
        },
      });
      request.on("error", () => resolve());
      request.write(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\n\r\n`,
      );
      request.write(Buffer.alloc(256 * 1024, 7));
      setTimeout(() => {
        request.destroy();
        resolve();
      }, 100);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(readdirSync(path.join(dir, ".tmp"))).toEqual([]);
    expect(readdirSync(dir).filter((name) => name !== ".tmp")).toEqual([]);
    // 服务端仍正常
    expect((await upload("ok.txt", "ok")).status).toBe(201);
  });

  /** 四份各占四分之一。A、B 都是老附件，转发时必须保护指定的原件。 */
  async function forwarding(ages: number[], pendingBytes?: number) {
    const part = 256 * 1024;
    const { app, base, join, upload, sendMessage, download, advance } = await start({
      roomAttachmentQuotaBytes: 4 * part,
      roomRetention: false,
      ...(pendingBytes ? { pendingAttachmentQuotaBytes: pendingBytes } : {}),
    });
    const { hiveDatabase: db, attachmentStore: store } = app as unknown as {
      hiveDatabase: HiveDatabase;
      attachmentStore: AttachmentStore;
    };
    const sql = db.connection();
    const owner = await join("rd", "human");
    const ids: string[] = [];
    const messages: ChatMessage[] = [];
    for (const [i, days] of ages.entries()) {
      const file = await upload(`${i}.txt`, Buffer.alloc(part, 65 + i));
      expect(file.status).toBe(201);
      ids.push(file.body.id);
      const message = created(
        await sendMessage(owner, {
          clientMessageId: "file-" + i,
          content: "原文 " + i,
          attachmentIds: [file.body.id],
        }),
      );
      messages.push(message);
      sql
        .prepare("UPDATE messages SET created_at=? WHERE id=?")
        .run(new Date(Date.now() - days * 86400000).toISOString(), message.id);
    }
    store.setRolling("general", true);
    const publisher = await join("publisher", "agent");
    const client = new Client({ name: "attachment-forward", version: "0.1.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: { ...OWNER, "X-Hive-Room": "general", "X-Hive-Agent-Name": "publisher" },
        },
      }) as unknown as Transport,
    );
    const send = (attachmentIds: string[], extra: Record<string, unknown> = {}) =>
      client.callTool({
        name: "hive_message_send",
        arguments: { content: "转发资料", clientMessageId: "forward", attachmentIds, ...extra },
      });
    const pending = () =>
      sql.prepare("SELECT count(*) FROM attachments WHERE message_id IS NULL").pluck().get();
    const revoked = () => ids.filter((id) => store.get(id)?.revokedAt);
    const count = () =>
      sql.prepare("SELECT count(*) FROM messages WHERE client_message_id='forward'").pluck().get();
    const intact = async () => {
      expect(count()).toBe(0);
      expect(pending()).toBe(0);
      expect(revoked()).toEqual([]);
      expect(store.listSent("general")).toHaveLength(4);
      for (const id of ids) expect((await download(id)).status).toBe(200);
      expect(owner.events.some((e) => e.type === "attachments.pruned")).toBe(false);
    };
    return {
      owner,
      publisher,
      ids,
      messages,
      sql,
      db,
      store,
      send,
      client,
      intact,
      pending,
      revoked,
      count,
      download,
      advance,
    };
  }

  it("批量转发只够一件时两个顺序都不清理、不留待发副本，过宽限期文件仍在", async () => {
    const { ids, client, send, intact, advance, store } = await forwarding([15, 14, 13, 2]);
    try {
      for (const order of [ids.slice(0, 2), ids.slice(0, 2).reverse()]) {
        const result = await send(order);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("房间附件空间不足");
        await intact();
      }
      advance(11 * 60_000);
      store.sweep();
      await intact();
    } finally {
      await client.close();
    }
  });

  it("批量转发同键并发和串行重试只腾一次空间、写一条消息，一次删除广播", async () => {
    const {
      ids,
      client,
      send,
      count,
      revoked,
      pending,
      owner,
      messages,
      download,
      store,
      advance,
    } = await forwarding([15, 2, 13, 12]);
    try {
      const batch = await Promise.all(Array.from({ length: 4 }, () => send([ids[0]!])));
      batch.push(await send([ids[0]!]));
      const replies = batch.map(
        (r) => (r.structuredContent as { message?: ChatMessage } | undefined)?.message,
      );
      expect(replies[0]?.attachments).toHaveLength(1);
      expect(replies[0]!.attachments![0]!.id).not.toBe(ids[0]);
      for (const reply of replies) expect(reply).toEqual(replies[0]);
      expect(revoked()).toEqual([ids[2]]);
      expect(pending()).toBe(0);
      expect(count()).toBe(1);
      expect(await owner.next((e) => e.type === "attachments.pruned")).toMatchObject({
        seqs: [messages[2]!.seq],
      });
      expect(owner.events.some((e) => e.type === "attachments.pruned")).toBe(false);
      expect((await download(ids[2]!)).status).toBe(410);
      advance(11 * 60_000);
      store.sweep();
      expect((await download(ids[3]!)).status).toBe(200);
      expect((await download(ids[2]!)).status).toBe(404);
    } finally {
      await client.close();
    }
  });

  it("批量转发进度失败不占名额，重试成功后只计一次", async () => {
    const { owner, publisher, ids, db, client, send, intact, count, revoked } = await forwarding([
      15, 14, 13, 2,
    ]);
    try {
      owner.send({
        type: "message.send",
        clientMessageId: "request",
        content: "@publisher 整理资料",
      });
      const event = await publisher.next((e) => e.type === "agent.mentioned");
      if (event.type !== "agent.mentioned") throw new Error("未派发任务");
      const parentMessageId = event.message.id;
      publisher.send({ type: "invocation.report", messageId: parentMessageId, status: "running" });
      const running = await owner.next(
        (e) => e.type === "invocation.updated" && e.invocation.status === "running",
      );
      if (running.type !== "invocation.updated") throw new Error("任务未执行");
      const used = () => db.progressCount(running.invocation.id);
      const progress = { parentMessageId, progress: true };
      expect((await send(ids.slice(0, 2), progress)).isError).toBe(true);
      await intact();
      expect(used()).toBe(0);
      const retry = () => send(ids.slice(0, 1), progress);
      const replies = await Promise.all([retry(), retry()]);
      for (const reply of replies)
        expect(reply.structuredContent).toMatchObject({
          message: { kind: "progress", parentMessageId },
        });
      expect(used()).toBe(1);
      expect(count()).toBe(1);
      expect(revoked()).toEqual([ids[1]]);
    } finally {
      await client.close();
    }
  });

  it("批量转发绑定失败时整组回滚，原键可再试，多选相同 ID 只复制一次且保留顺序", async () => {
    const { ids, client, send, intact, sql, messages, db, owner, revoked, pending, store } =
      await forwarding([15, 14, 13, 12]);
    const group = [ids[1]!, ids[0]!, ids[1]!];
    try {
      sql.exec(
        "CREATE TRIGGER fail_bind BEFORE UPDATE OF message_id ON attachments WHEN NEW.name='0.txt' BEGIN SELECT RAISE(ABORT,'test bind'); END",
      );
      expect((await send(group)).isError).toBe(true);
      sql.exec("DROP TRIGGER fail_bind");
      await intact();
      const result = await send(group);
      expect(result.isError).toBeFalsy();
      const sent = (result.structuredContent as { message: ChatMessage }).message;
      expect(sent.attachments?.map((file) => file.name)).toEqual(["1.txt", "0.txt"]);
      for (const file of sent.attachments!) expect(store.get(file.id)?.messageId).toEqual(sent.id);
      expect(pending()).toBe(0);
      expect(revoked()).toEqual(ids.slice(2));
      expect(await owner.next((e) => e.type === "attachments.pruned")).toMatchObject({
        seqs: messages.slice(2).map((m) => m.seq),
      });
      for (const item of messages) expect(db.getMessage(item.id)?.content).toBe(item.content);
    } finally {
      await client.close();
    }
  });

  it("批量转发待发上限不足、父消息无效或进度不可发均不清理", async () => {
    const { ids, client, send, intact } = await forwarding([15, 14, 13, 12], 256 * 1024);
    try {
      expect((await send(ids.slice(0, 2))).isError).toBe(true);
      await intact();
      for (const extra of [
        { progress: true },
        { parentMessageId: "9976a9db-dd40-430f-8533-796cc245e652" },
      ]) {
        expect((await send(ids.slice(0, 1), extra)).isError).toBe(true);
        await intact();
      }
    } finally {
      await client.close();
    }
  });

  it("Agent 经 hive_attachment_read 读取文本分段与图片；未发出或撤回的读不到", async () => {
    const { base, upload, join, sendMessage } = await start();
    const owner = await join("rd", "human");
    await join("reader", "agent");
    const text = (await upload("notes.md", `${"中".repeat(10)}tail`)).body;
    const image = (await upload("shot.png", PNG)).body;
    const pending = (await upload("pending.txt", "draft")).body;
    const message = created(
      await sendMessage(owner, {
        clientMessageId: "m",
        content: "@reader 看附件",
        attachmentIds: [text.id, image.id],
      }),
    );

    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: {
        headers: { ...OWNER, "X-Hive-Room": "general", "X-Hive-Agent-Name": "reader" },
      },
    });
    const client = new Client({ name: "att-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);

    // 每个汉字 3 字节：maxBytes=10 只能完整读到 3 个字，不截断字符
    const first = await client.callTool({
      name: "hive_attachment_read",
      arguments: { attachmentId: text.id, maxBytes: 10 },
    });
    const firstData = first.structuredContent as { text: string; nextOffset: number };
    expect(firstData.text).toBe("中中中");
    expect(firstData.nextOffset).toBe(9);
    const rest = await client.callTool({
      name: "hive_attachment_read",
      arguments: { attachmentId: text.id, offset: 9 },
    });
    expect(rest.structuredContent as { text: string; nextOffset: number | null }).toMatchObject({
      text: `${"中".repeat(7)}tail`,
      nextOffset: null,
    });

    const picture = await client.callTool({
      name: "hive_attachment_read",
      arguments: { attachmentId: image.id },
    });
    const content = picture.content as Array<{ type: string; data?: string; mimeType?: string }>;
    expect(content.find((part) => part.type === "image")).toEqual({
      type: "image",
      data: PNG.toString("base64"),
      mimeType: "image/png",
    });

    const notSent = await client.callTool({
      name: "hive_attachment_read",
      arguments: { attachmentId: pending.id },
    });
    expect(notSent.isError).toBe(true);

    owner.send({ type: "message.delete", messageId: message.id });
    await owner.next((event) => event.type === "message.deleted");
    const recalled = await client.callTool({
      name: "hive_attachment_read",
      arguments: { attachmentId: text.id },
    });
    expect(recalled.isError).toBe(true);
    await client.close();
  });

  it("本机房主 Agent 拿到 Server 存的文件路径；访客拿不到", async () => {
    const { app, upload, join, sendMessage, guest } = await start();
    const owner = await join("rd", "human");
    const item = (await upload("a.txt", "hello")).body;
    // 还没发出不提供路径
    const early = await app.inject({
      url: `/api/attachments/${item.id}/local-path`,
      headers: OWNER,
      remoteAddress: "127.0.0.1",
    });
    expect(early.statusCode).toBe(404);
    await sendMessage(owner, { clientMessageId: "m", attachmentIds: [item.id] });
    const local = await app.inject({
      url: `/api/attachments/${item.id}/local-path`,
      headers: OWNER,
      remoteAddress: "127.0.0.1",
    });
    expect(local.statusCode).toBe(200);
    expect(existsSync(local.json().path)).toBe(true);
    const remote = await app.inject({
      url: `/api/attachments/${item.id}/local-path`,
      headers: OWNER,
      remoteAddress: "203.0.113.9",
    });
    expect(remote.statusCode).toBe(403);
    const alice = await guest("alice");
    const viaGuest = await app.inject({
      url: `/api/attachments/${item.id}/local-path`,
      headers: alice.headers,
      remoteAddress: "127.0.0.1",
    });
    expect(viaGuest.statusCode).toBe(403);
  });

  describe("房间产物列表", () => {
    type Listing = {
      artifacts: Array<Record<string, any> & { versions?: Array<Record<string, any>> }>;
      nextCursor?: string;
      counts: Record<string, number>;
    };
    const list = async (
      base: string,
      query = "",
      headers: Record<string, string> = OWNER,
      roomId = "general",
    ) => {
      const response = await fetch(`${base}/api/rooms/${roomId}/attachments${query}`, { headers });
      return { status: response.status, body: (await response.json()) as Listing };
    };

    it("只列随消息发出的附件，新的在前；同一人同名文件归成一个产物带历史版本；权限同读消息，不含本机路径", async () => {
      const { base, upload, join, sendMessage, guest } = await start();
      const owner = await join("rd", "human");
      const agent = await join("rd-codex", "agent");
      const alice = await guest("alice");
      const outsider = await guest("eve", "secret");

      const pending = (await upload("draft.md", "# not sent")).body;
      const v1 = (await upload("report.md", "# v1")).body;
      created(await sendMessage(agent, { clientMessageId: "a1", attachmentIds: [v1.id] }));
      const shot = (await upload("shot.png", PNG)).body;
      const other = (await upload("Report.md", "# by rd")).body;
      created(
        await sendMessage(owner, { clientMessageId: "o1", attachmentIds: [shot.id, other.id] }),
      );
      const v2 = (await upload("REPORT.md", "# v2")).body;
      agent.send({ type: "message.send", clientMessageId: "a2", attachmentIds: [v2.id] });
      const m3 = created(
        await agent.next(
          (event) => event.type === "message.created" && event.message.clientMessageId === "a2",
        ),
      );

      const { status, body } = await list(base);
      expect(status).toBe(200);
      expect(body.artifacts.map((item) => item.id)).toEqual([v2.id, shot.id, other.id]);
      expect(body.artifacts.some((item) => item.id === pending.id)).toBe(false);
      expect(body.artifacts[0]).toMatchObject({
        name: "REPORT.md",
        category: "document",
        messageId: m3.id,
        messageSeq: m3.seq,
        senderName: "rd-codex",
        senderType: "agent",
      });
      expect(body.artifacts[0]!.versions?.map((item) => item.id)).toEqual([v1.id]);
      // 不同发送者的同名文件不归到一起
      expect(body.artifacts[2]!.versions).toBeUndefined();
      expect(body.artifacts[1]).toMatchObject({ category: "image", width: 1, height: 1 });
      expect(body.counts).toMatchObject({ all: 3, image: 1, file: 2, document: 2, code: 0 });
      expect(body.nextCursor).toBeUndefined();
      const raw = JSON.stringify(body);
      expect(raw).not.toContain("filePath");
      expect(raw).not.toContain(tmpdir());

      expect((await list(base, "", alice.headers)).body.artifacts).toHaveLength(3);
      expect((await list(base, "", outsider.headers)).status).toBe(403);
      expect((await list(base, "", {})).status).toBe(401);
      expect((await list(base, "", outsider.headers, "secret")).body.artifacts).toEqual([]);
      expect((await list(base, "?type=nope")).status).toBe(400);
    });

    it("撤回的消息不再列出；按类型、文件名筛选；游标分页不重不漏", async () => {
      const { base, upload, join, sendMessage } = await start();
      const owner = await join("rd", "human");
      const ids: string[] = [];
      for (const name of ["a.ts", "b.json", "c.zip", "d.png", "notes.txt", "e.ts"]) {
        const item = (await upload(name, name === "d.png" ? PNG : `content of ${name}`)).body;
        created(await sendMessage(owner, { clientMessageId: name, attachmentIds: [item.id] }));
        ids.unshift(item.id);
      }
      const recalled = (await upload("secret.ts", "oops")).body;
      const message = created(
        await sendMessage(owner, { clientMessageId: "r", attachmentIds: [recalled.id] }),
      );
      expect((await list(base)).body.artifacts[0]!.id).toBe(recalled.id);
      owner.send({ type: "message.delete", messageId: message.id });
      await owner.next((event) => event.type === "message.deleted");

      const all = (await list(base)).body;
      expect(all.artifacts.map((item) => item.id)).toEqual(ids);
      expect(all.counts).toMatchObject({ all: 6, image: 1, file: 5, code: 2, data: 1, archive: 1 });

      const code = (await list(base, "?type=code")).body.artifacts.map((item) => item.name);
      expect(code).toEqual(["e.ts", "a.ts"]);
      expect((await list(base, "?type=image")).body.artifacts.map((item) => item.name)).toEqual([
        "d.png",
      ]);
      expect((await list(base, "?type=file&q=NOTES")).body.artifacts.map((i) => i.name)).toEqual([
        "notes.txt",
      ]);
      // 搜索不影响各类型总数（筛选按钮上的数字）
      expect((await list(base, "?q=zzz")).body).toMatchObject({
        artifacts: [],
        counts: { all: 6 },
      });

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (
          await list(base, `?limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
        ).body;
        expect(page.artifacts.length).toBeLessThanOrEqual(4);
        seen.push(...page.artifacts.map((item) => item.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(ids);
      expect((await list(base, "?cursor=bad")).status).toBe(400);
    });

    it("按发送者、时间筛选：计数跟着范围变，发送者列表不受筛选影响", async () => {
      const { base, upload, join, sendMessage } = await start();
      const owner = await join("rd", "human");
      const agent = await join("rd-codex", "agent");
      for (const [who, name] of [
        [agent, "a.md"],
        [agent, "b.png"],
        [owner, "c.ts"],
      ] as const) {
        const item = (await upload(name, name.endsWith(".png") ? PNG : `content of ${name}`)).body;
        created(await sendMessage(who, { clientMessageId: name, attachmentIds: [item.id] }));
      }
      const all = (await list(base)).body as Listing & {
        senders: Array<{ id: string; name: string; type: string; count: number }>;
      };
      expect(all.senders.map((sender) => [sender.name, sender.type, sender.count])).toEqual([
        ["rd-codex", "agent", 2],
        ["rd", "human", 1],
      ]);
      const codex = all.senders[0]!.id;

      const byAgent = (await list(base, `?sender=${codex}`)).body as typeof all;
      expect(byAgent.artifacts.map((item) => item.name)).toEqual(["b.png", "a.md"]);
      expect(byAgent.counts).toMatchObject({ all: 2, image: 1, file: 1, code: 0 });
      expect(byAgent.senders).toHaveLength(2);
      expect(
        (await list(base, `?sender=${codex}&type=file`)).body.artifacts.map((item) => item.name),
      ).toEqual(["a.md"]);

      const future = encodeURIComponent(new Date(Date.now() + 60_000).toISOString());
      const past = encodeURIComponent(new Date(Date.now() - 60_000).toISOString());
      expect((await list(base, `?since=${future}`)).body).toMatchObject({
        artifacts: [],
        counts: { all: 0 },
      });
      expect((await list(base, `?since=${past}`)).body.artifacts).toHaveLength(3);
      expect((await list(base, "?sender=nope")).status).toBe(400);
      expect((await list(base, "?since=yesterday")).status).toBe(400);
    });
  });
});

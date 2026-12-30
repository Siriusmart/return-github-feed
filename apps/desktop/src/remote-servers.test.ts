import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoomsReport } from "./remote-rooms.js";
import {
  deepLinkFromArgv,
  describeRoomLink,
  loadRemoteServers,
  normalizeRemoteUrl,
  parseDeepLink,
  rememberedUrl,
  remoteWindowTitle,
  saveRemoteServers,
  setRemoteNotify,
  upsertRemoteServer,
} from "./remote-servers.js";

describe("normalizeRemoteUrl", () => {
  it("只认 http(s)，保留路径和带邀请的 hash", () => {
    expect(normalizeRemoteUrl(" http://192.168.1.8:8787/#kx001?invite=hvi_abc ")).toEqual({
      origin: "http://192.168.1.8:8787",
      url: "http://192.168.1.8:8787/#kx001?invite=hvi_abc",
    });
    expect(normalizeRemoteUrl("https://hive.example.com")?.origin).toBe("https://hive.example.com");
  });

  it("拒绝别的协议和带账号密码的地址", () => {
    expect(normalizeRemoteUrl("file:///etc/passwd")).toBeUndefined();
    expect(normalizeRemoteUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeRemoteUrl("http://user:pass@host:8787/")).toBeUndefined();
    expect(normalizeRemoteUrl("不是地址")).toBeUndefined();
  });
});

describe("parseDeepLink", () => {
  it("superhive://join 打开邀请链接", () => {
    const invite = "http://10.0.0.2:8787/#kx001?invite=hvi_abc";
    expect(parseDeepLink(`superhive://join?url=${encodeURIComponent(invite)}`)).toEqual({
      kind: "open",
      origin: "http://10.0.0.2:8787",
      url: invite,
    });
    expect(parseDeepLink("superhive://join?url=file%3A%2F%2F%2Fetc")).toBeUndefined();
  });

  it("superhive://agent-join 带上服务器、房间、名字和令牌", () => {
    expect(
      parseDeepLink(
        "superhive://agent-join?server=http%3A%2F%2F10.0.0.2%3A8787&room=kx001&name=caibao-claude&token=hvs_abcdefgh123",
      ),
    ).toEqual({
      kind: "agent-join",
      server: "http://10.0.0.2:8787",
      roomId: "kx001",
      name: "caibao-claude",
      token: "hvs_abcdefgh123",
    });
  });

  it("参数可疑时什么都不做", () => {
    expect(
      parseDeepLink(
        "superhive://agent-join?server=http%3A%2F%2Fa&room=..%2F&name=x&token=hvs_12345678",
      ),
    ).toBeUndefined();
    expect(
      parseDeepLink("superhive://agent-join?server=http%3A%2F%2Fa&room=r&name=x&token=a%20b"),
    ).toBeUndefined();
    expect(parseDeepLink("superhive://format-disk")).toBeUndefined();
    expect(parseDeepLink("https://example.com")).toBeUndefined();
  });

  it("从命令行参数里找出深链接", () => {
    expect(deepLinkFromArgv(["SuperHive.exe", "--flag", "superhive://join?url=x"])).toBe(
      "superhive://join?url=x",
    );
    expect(deepLinkFromArgv(["SuperHive.exe"])).toBeUndefined();
  });
});

describe("服务器列表", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("新打开的排前面；再打开已有的只更新地址和时间，位置不动（点了房间整组不跳到最上面）", () => {
    const a = { origin: "http://a:8787", url: "http://a:8787/#r1?invite=hvi_1" };
    const b = { origin: "http://b:8787", url: "http://b:8787/" };
    let list = upsertRemoteServer([], a, new Date("2026-11-26T00:00:00Z"));
    list = upsertRemoteServer(list, b, new Date("2026-11-26T01:00:00Z"));
    // b 是新打开的，排在前面；a 再打开（点了它里面的房间）留在原来的位置
    expect(list.map((item) => item.origin)).toEqual(["http://b:8787", "http://a:8787"]);
    list = upsertRemoteServer(
      list,
      { ...a, url: "http://a:8787/#r2" },
      new Date("2026-11-26T02:00:00Z"),
    );
    expect(list.map((item) => item.origin)).toEqual(["http://b:8787", "http://a:8787"]);
    expect(list[1]).toMatchObject({
      url: "http://a:8787/#r2",
      addedAt: "2026-11-26T00:00:00.000Z",
      lastOpenedAt: "2026-11-26T02:00:00.000Z",
    });
  });

  it("关掉一台服务器的系统通知：存进文件、重新打开和汇报房间都不丢；打开时不再写这一项", () => {
    dir = mkdtempSync(path.join(tmpdir(), "remote-servers-"));
    const file = path.join(dir, "remote-servers.json");
    const a = { origin: "http://a:8787", url: "http://a:8787/" };
    const b = { origin: "http://b:8787", url: "http://b:8787/" };
    let list = upsertRemoteServer([], a, new Date("2026-11-26T00:00:00Z"));
    list = upsertRemoteServer(list, b, new Date("2026-11-26T00:00:00Z"));
    // 默认开着：不写这一项
    expect(list.every((item) => !("notify" in item))).toBe(true);
    const off = setRemoteNotify(list, a.origin, false);
    expect(off.find((item) => item.origin === a.origin)?.notify).toBe(false);
    expect(off.find((item) => item.origin === b.origin)).not.toHaveProperty("notify");
    // 本来就是这样、不认识的服务器：原样返回
    expect(setRemoteNotify(off, a.origin, false)).toBe(off);
    expect(setRemoteNotify(off, "http://c:8787", false)).toBe(off);
    // 重新打开、对方汇报房间都不丢
    let next = upsertRemoteServer(off, { ...a, url: "http://a:8787/#r1" }, new Date());
    next = applyRoomsReport(next, a.origin, { rooms: [] }, new Date());
    expect(next.find((item) => item.origin === a.origin)?.notify).toBe(false);
    saveRemoteServers(file, next);
    expect(loadRemoteServers(file).find((item) => item.origin === a.origin)?.notify).toBe(false);
    const on = setRemoteNotify(next, a.origin, true);
    expect(on.find((item) => item.origin === a.origin)).not.toHaveProperty("notify");
  });

  it("只能用一次的票（房主登录 ?login=、设房主密码 ?setup=）不记进列表，别的照旧", () => {
    expect(rememberedUrl("http://a:8787/?login=hop_secret123#r1")).toBe("http://a:8787/#r1");
    expect(rememberedUrl("http://a:8787/?setup=hos_secret123&x=1")).toBe("http://a:8787/?x=1");
    expect(rememberedUrl("http://a:8787/#r1?invite=hvi_1")).toBe("http://a:8787/#r1?invite=hvi_1");
    expect(
      rememberedUrl(
        "http://a:8787/#r1?handoff=abcdefghijklmnopqrst&session=11111111-2222-4333-8444-55555555555a",
      ),
    ).toBe("http://a:8787/#r1");
    expect(rememberedUrl("http://a:8787/#r1?sessions=all")).toBe("http://a:8787/#r1");
    const list = upsertRemoteServer(
      [],
      { origin: "http://a:8787", url: "http://a:8787/?login=hop_secret123" },
      new Date("2026-11-26T00:00:00Z"),
    );
    expect(list[0]!.url).toBe("http://a:8787/");
    dir = mkdtempSync(path.join(tmpdir(), "remote-servers-"));
    const file = path.join(dir, "remote-servers.json");
    writeFileSync(
      file,
      JSON.stringify({
        servers: [{ origin: "http://a:8787", url: "http://a:8787/?login=hop_old1234#r1" }],
      }),
    );
    expect(loadRemoteServers(file)[0]!.url).toBe("http://a:8787/#r1");
  });

  it("读写文件，丢掉格式不对的条目", () => {
    dir = mkdtempSync(path.join(tmpdir(), "remote-servers-"));
    const file = path.join(dir, "remote-servers.json");
    const list = upsertRemoteServer(
      [],
      { origin: "http://a:8787", url: "http://a:8787/" },
      new Date("2026-11-26T00:00:00Z"),
    );
    saveRemoteServers(file, [
      ...list,
      { origin: "file://x", url: "file:///x", addedAt: "", lastOpenedAt: "" },
    ]);
    expect(JSON.parse(readFileSync(file, "utf8")).servers).toHaveLength(2);
    expect(loadRemoteServers(file)).toEqual(list);
    expect(loadRemoteServers(path.join(dir, "missing.json"))).toEqual([]);
  });

  it("上次汇报的房间和 Hive 名字跟着服务器存下来，重新打开不丢；存得不对的条目丢掉房间", () => {
    const rooms = [
      {
        id: "r1",
        name: "评审",
        unread: true,
        mention: false,
        attention: 1,
        running: 0,
        current: false,
        lastActivityAt: "2026-12-01T08:00:00.000Z",
      },
    ];
    let list = upsertRemoteServer(
      [],
      { origin: "http://a:8787", url: "http://a:8787/" },
      new Date("2026-12-01T00:00:00Z"),
    );
    list = applyRoomsReport(
      list,
      "http://a:8787",
      { name: "小明的 Hive", rooms },
      new Date("2026-12-02T00:00:00Z"),
    );
    // 再打开一次：地址、时间更新，房间和名字留着
    list = upsertRemoteServer(
      list,
      { origin: "http://a:8787", url: "http://a:8787/#r1" },
      new Date("2026-12-03T00:00:00Z"),
    );
    expect(list[0]).toMatchObject({
      url: "http://a:8787/#r1",
      name: "小明的 Hive",
      rooms,
      reportedAt: "2026-12-02T00:00:00.000Z",
    });

    dir = mkdtempSync(path.join(tmpdir(), "remote-servers-"));
    const file = path.join(dir, "remote-servers.json");
    saveRemoteServers(file, list);
    expect(loadRemoteServers(file)).toEqual(list);

    const tampered = path.join(dir, "tampered.json");
    writeFileSync(
      tampered,
      JSON.stringify({
        servers: [
          {
            origin: "http://a:8787",
            url: "http://a:8787/",
            addedAt: "",
            lastOpenedAt: "",
            name: "\u0007名字",
            rooms: [
              { id: "r1", name: "<script>", unread: true, attention: "2" },
              { id: "../x" },
              "junk",
            ],
            reportedAt: "not a date",
          },
        ],
      }),
    );
    expect(loadRemoteServers(tampered)).toEqual([
      {
        origin: "http://a:8787",
        url: "http://a:8787/",
        addedAt: "",
        lastOpenedAt: "",
        name: "名字",
      },
    ]);
  });

  it("窗口标题带上对方的地址", () => {
    expect(remoteWindowTitle("http://10.0.0.2:8787")).toBe("SuperHive — 10.0.0.2:8787");
    expect(remoteWindowTitle("http://10.0.0.2:8787", "# kx001")).toBe("# kx001 — 10.0.0.2:8787");
  });
});

describe("describeRoomLink", () => {
  it("确认框里写真实的服务器、房间和是否带邀请", () => {
    const target = normalizeRemoteUrl("http://192.168.1.8:8787/#kx001?invite=hvi_abcdefgh")!;
    expect(describeRoomLink(target)).toEqual({
      host: "192.168.1.8:8787",
      origin: "http://192.168.1.8:8787",
      roomId: "kx001",
      hasInvite: true,
    });
  });

  it("房间名可疑时不显示", () => {
    const target = normalizeRemoteUrl("https://hive.example.com/#<script>")!;
    expect(describeRoomLink(target)).toMatchObject({ roomId: undefined, hasInvite: false });
  });
});

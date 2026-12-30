import { describe, expect, it } from "vitest";
import type { GuestServer, RemoteJoin } from "@superhive/protocol";
import type { DesktopRemoteRoom, DesktopRemoteServer } from "./desktop-bridge";
import {
  buildRemoteGroups,
  remoteAgentGroups,
  remoteGuestRoomId,
  remoteGuestRooms,
  remoteJoinOrigin,
  remoteRoomUrl,
  reportedTimeText,
} from "./remote-servers-model";
import { setLocalePreference } from "./i18n";

const room = (id: string, extra: Partial<DesktopRemoteRoom> = {}) => ({
  id,
  name: `房间 ${id}`,
  unread: false,
  mention: false,
  attention: 0,
  running: 0,
  current: false,
  ...extra,
});

function server(origin: string, extra: Partial<DesktopRemoteServer> = {}): DesktopRemoteServer {
  return {
    origin,
    host: new URL(origin).host,
    url: `${origin}/`,
    lastOpenedAt: "",
    open: false,
    ...extra,
  };
}

function join(
  id: string,
  serverUrl: string,
  roomId: string | null,
  name: string,
  status: RemoteJoin["status"] = "online",
): RemoteJoin {
  return {
    id,
    server: serverUrl,
    roomId,
    name,
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: 100,
    background: true,
    status,
    rooms: [],
    startedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    stoppedAt: null,
    logFile: null,
    canRestart: true,
    lastError: null,
  };
}

const now = Date.parse("2026-12-04T10:00:00Z");

describe("buildRemoteGroups", () => {
  it("按服务器分组：你去过的房间并进房间列表（guest），只有 Agent 在的留在组里、同一房间的几个 Agent 并成一行", () => {
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", {
          name: "小明的 Hive",
          open: true,
          reportedAt: new Date(now - 5_000).toISOString(),
          rooms: [
            room("kx001", { unread: true, mention: true, attention: 2 }),
            room("general", { current: true }),
          ],
        }),
        server("http://b:8787", { reportedAt: new Date(now - 10 * 60_000).toISOString() }),
      ],
      [
        join("1", "http://a:8787", "kx002", "bee-1"),
        join("2", "http://a:8787/", "kx002", "bee-2", "stopped"),
        join("3", "http://a:8787", null, "all-seeing"),
        join("4", "http://c:8787", "design", "guest-bot", "connecting"),
        join("5", "file:///tmp", "x", "bad"),
      ],
    );
    expect(
      groups.map((group) => [group.origin, group.name, group.known, group.open, group.stale]),
    ).toEqual([
      ["http://a:8787", "小明的 Hive", true, true, undefined],
      ["http://b:8787", "b:8787", true, false, "closed"],
      ["http://c:8787", "c:8787", false, false, undefined],
    ]);
    // 你去过的：一项带着对方是谁（标签上写的名字）、窗口开没开、是不是旧的数
    expect(groups[0]?.guest).toEqual([
      {
        kind: "remote",
        id: "remote:http://a:8787#kx001",
        origin: "http://a:8787",
        host: "a:8787",
        serverName: "小明的 Hive",
        open: true,
        window: false,
        reportedAt: new Date(now - 5_000).toISOString(),
        stale: undefined,
        room: room("kx001", { unread: true, mention: true, attention: 2 }),
      },
      {
        kind: "remote",
        id: "remote:http://a:8787#general",
        origin: "http://a:8787",
        host: "a:8787",
        serverName: "小明的 Hive",
        open: true,
        window: false,
        reportedAt: new Date(now - 5_000).toISOString(),
        stale: undefined,
        room: room("general", { current: true }),
      },
    ]);
    expect(groups[0]?.agents).toEqual([
      {
        key: "http://a:8787#",
        roomId: null,
        agents: [join("3", "http://a:8787", null, "all-seeing")],
      },
      {
        key: "http://a:8787#kx002",
        roomId: "kx002",
        agents: [
          join("1", "http://a:8787", "kx002", "bee-1"),
          join("2", "http://a:8787/", "kx002", "bee-2", "stopped"),
        ],
      },
    ]);
    expect(groups[1]?.guest).toEqual([]);
    expect(groups[2]?.guest).toEqual([]);
    expect(groups[2]?.agents).toEqual([
      {
        key: "http://c:8787#design",
        roomId: "design",
        agents: [join("4", "http://c:8787", "design", "guest-bot", "connecting")],
      },
    ]);
  });

  it("对方 Hive 没起名字（默认都叫 SuperHive）时标签和组头写地址，起过名字的写名字", () => {
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", { name: "SuperHive", rooms: [room("kx001")] }),
        server("http://b:8787", { name: "小明的 Hive", rooms: [room("kx002")] }),
        server("http://c:8787", { rooms: [room("kx003")] }),
      ],
      [],
    );
    expect(groups.map((group) => [group.name, group.host])).toEqual([
      ["a:8787", "a:8787"],
      ["小明的 Hive", "b:8787"],
      ["c:8787", "c:8787"],
    ]);
    expect(groups.flatMap((group) => group.guest.map((entry) => entry.serverName))).toEqual([
      "a:8787",
      "小明的 Hive",
      "c:8787",
    ]);
  });

  it("你的 Agent 也在你去过的房间里：并到那一行上，不另列一行；进不去的房间才单列", () => {
    const groups = buildRemoteGroups(
      [server("http://a:8787", { rooms: [room("kx001"), room("kx002")] })],
      [join("1", "http://a:8787", "kx002", "bee-1"), join("2", "http://a:8787", "kx009", "bee-2")],
    );
    expect(groups[0]?.guest.map((entry) => [entry.id, entry.agents])).toEqual([
      ["remote:http://a:8787#kx001", undefined],
      ["remote:http://a:8787#kx002", [join("1", "http://a:8787", "kx002", "bee-1")]],
    ]);
    expect(groups[0]?.agents).toEqual([
      {
        key: "http://a:8787#kx009",
        roomId: "kx009",
        agents: [join("2", "http://a:8787", "kx009", "bee-2")],
      },
    ]);
  });

  it("并进房间列表的是所有服务器上你进得去的房间；最下面只留还有只有 Agent 在的房间的服务器", () => {
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", { rooms: [room("kx001")] }),
        server("http://b:8787", { rooms: [room("kx002"), room("kx003")] }),
      ],
      [
        join("1", "http://b:8787", "kx002", "bee-1"),
        join("2", "http://b:8787", "ops", "bee-2"),
        join("3", "http://c:8787", "design", "bee-3"),
      ],
    );
    expect(remoteGuestRooms(groups).map((entry) => entry.id)).toEqual([
      "remote:http://a:8787#kx001",
      "remote:http://b:8787#kx002",
      "remote:http://b:8787#kx003",
    ]);
    // a 的房间你都进得去、也没带 Agent 进别的房间：最下面不再列它；b 还有一个只有 Agent 在的 ops；c 只有 Agent 在
    expect(remoteAgentGroups(groups).map((group) => group.origin)).toEqual([
      "http://b:8787",
      "http://c:8787",
    ]);
    expect(remoteGuestRoomId("http://a:8787", "kx001")).toBe("remote:http://a:8787#kx001");
  });

  it("旧的数只有两种：对方页面没开着；开着但这次页面载入后还没汇报（登录页、老版本网页）。安静多久都不算旧", () => {
    // 窗口开着、70 分钟前汇报过、内容没变：不标旧
    const quiet = buildRemoteGroups(
      [
        server("http://a:8787", {
          open: true,
          reportedAt: new Date(now - 70 * 60_000).toISOString(),
          rooms: [room("kx001")],
        }),
      ],
      [],
    );
    expect(quiet[0]?.stale).toBeUndefined();
    expect(quiet[0]?.guest[0]?.stale).toBeUndefined();
    expect(quiet[0]?.guest[0]?.reportedAt).toBe(new Date(now - 70 * 60_000).toISOString());
    // 窗口开着、桌面端说这次载入后还没汇报过：标旧
    expect(buildRemoteGroups([server("http://a:8787", { open: true })], [])[0]?.stale).toBe(
      "silent",
    );
    // 关着的：标旧，哪怕从来没汇报过；并进房间列表的那一项也带着
    const closed = buildRemoteGroups([server("http://a:8787", { rooms: [room("kx001")] })], []);
    expect(closed[0]?.stale).toBe("closed");
    expect(closed[0]?.guest[0]?.stale).toBe("closed");
    expect(closed[0]?.guest[0]?.open).toBe(false);
    // 放在主窗口右边（没有单独的窗口）也算开着：不标旧，组头不带「开着窗口」的小圆点
    const embedded = buildRemoteGroups(
      [
        server("http://a:8787", {
          open: true,
          window: false,
          reportedAt: new Date(now - 5_000).toISOString(),
          rooms: [room("kx001")],
        }),
      ],
      [],
    );
    expect(embedded[0]?.stale).toBeUndefined();
    expect(embedded[0]?.window).toBe(false);
    expect(embedded[0]?.guest[0]?.window).toBe(false);
    expect(
      buildRemoteGroups([server("http://a:8787", { open: true, window: true })], [])[0]?.window,
    ).toBe(true);
    expect(buildRemoteGroups([], undefined)).toEqual([]);
    expect(remoteGuestRooms([])).toEqual([]);
    expect(remoteAgentGroups([])).toEqual([]);
  });

  it("本机 Hive 记着的房间（网页版也能列）：桌面端分区里有的按桌面端的，没有的补成 via hive 一行，只有本机 Hive 记着的服务器单独一组", () => {
    const hiveServer = (origin: string, extra: Partial<GuestServer> = {}): GuestServer => ({
      origin,
      key: "0123456789ab",
      host: new URL(origin).host,
      rooms: [],
      status: "ok",
      addedAt: "2026-12-01T00:00:00Z",
      pushMentions: true,
      ...extra,
    });
    const refreshedAt = new Date(now - 30_000).toISOString();
    const groups = buildRemoteGroups(
      [
        server("http://a:8787", {
          name: "小明的 Hive",
          open: true,
          reportedAt: new Date(now - 5_000).toISOString(),
          rooms: [room("kx001", { unread: true, mention: true })],
        }),
      ],
      [join("1", "http://d:8787", "ops", "bee-1"), join("2", "http://e:8787", "x", "bee-2")],
      [
        // 桌面端已经有的 kx001 不重复；kx009 只有本机 Hive 记着
        hiveServer("http://a:8787", {
          name: "别的名字",
          refreshedAt,
          rooms: [
            { id: "kx001", name: "房间 kx001", unread: false },
            { id: "kx009", name: "周会", unread: true, lastActivityAt: refreshedAt },
          ],
        }),
        hiveServer("http://d:8787", {
          name: "SuperHive",
          refreshedAt,
          status: "unreachable",
          rooms: [{ id: "ops", name: "运维", unread: false }],
        }),
      ],
    );
    expect(groups.map((group) => [group.origin, group.name, group.known, group.stale])).toEqual([
      ["http://a:8787", "小明的 Hive", true, undefined],
      // 只有本机 Hive 记着的服务器：没起名字写地址，数都是本机 Hive 问到的（closed）
      ["http://d:8787", "d:8787", true, "closed"],
      // 只有 Agent 在的服务器照旧排在最后
      ["http://e:8787", "e:8787", false, undefined],
    ]);
    const a = groups[0]!;
    expect(
      a.guest.map((entry) => [entry.room.id, entry.via, entry.stale, entry.serverName]),
    ).toEqual([
      ["kx001", undefined, undefined, "小明的 Hive"],
      ["kx009", "hive", "closed", "小明的 Hive"],
    ]);
    // 桌面端那行的 @ 你照旧；本机 Hive 那行只有未读，@ 你、等你处理、进行中没有
    expect(a.guest[0]?.room.mention).toBe(true);
    expect(a.guest[1]).toMatchObject({
      open: false,
      window: false,
      reportedAt: refreshedAt,
      hiveStatus: "ok",
      room: {
        id: "kx009",
        name: "周会",
        unread: true,
        mention: false,
        attention: 0,
        running: 0,
        lastActivityAt: refreshedAt,
      },
    });
    // 你的 Agent 也在本机 Hive 记着的房间里：并到那一行上，组里不再单列
    const d = groups[1]!;
    expect(d.guest).toHaveLength(1);
    expect(d.guest[0]).toMatchObject({ via: "hive", hiveStatus: "unreachable" });
    expect(d.guest[0]?.agents?.map((agent) => agent.name)).toEqual(["bee-1"]);
    expect(d.agents).toEqual([]);
    expect(remoteGuestRooms(groups).map((entry) => entry.id)).toEqual([
      "remote:http://a:8787#kx001",
      "remote:http://a:8787#kx009",
      "remote:http://d:8787#ops",
    ]);
  });

  it("本机 Hive 刚问过、好好的不挂小时钟；连不上、身份没了、老版本、好久没问过的算旧", () => {
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const server = (origin: string, extra: Partial<GuestServer>): GuestServer => ({
      origin,
      key: "0123456789ab",
      host: new URL(origin).host,
      rooms: [{ id: "r", name: "r", unread: false }],
      status: "ok",
      addedAt: at(9999),
      pushMentions: true,
      ...extra,
    });
    const groups = buildRemoteGroups(
      [],
      [],
      [
        server("http://fresh:1", { refreshedAt: at(0.5) }),
        server("http://old:1", { refreshedAt: at(5) }),
        server("http://down:1", { refreshedAt: at(0.5), status: "unreachable" }),
        server("http://ended:1", { refreshedAt: at(0.5), status: "ended" }),
        server("http://legacy:1", { status: "legacy" }),
      ],
      now,
    );
    expect(groups.map((group) => [group.host, group.stale, group.guest[0]?.stale])).toEqual([
      ["fresh:1", undefined, undefined],
      ["old:1", "closed", "closed"],
      ["down:1", "closed", "closed"],
      ["ended:1", "closed", "closed"],
      ["legacy:1", "closed", "closed"],
    ]);
  });

  it("接入命令里的地址只认 http(s)，点房间的地址是对方的网页加 # 房间", () => {
    expect(remoteJoinOrigin("http://a:8787/#x?invite=1")).toBe("http://a:8787");
    expect(remoteJoinOrigin("https://hive.example.com:443/")).toBe("https://hive.example.com");
    expect(remoteJoinOrigin("file:///x")).toBeUndefined();
    expect(remoteJoinOrigin("不是地址")).toBeUndefined();
    expect(remoteRoomUrl("http://a:8787", "kx001")).toBe("http://a:8787/#kx001");
    expect(remoteRoomUrl("http://a:8787", "kx001", { sessionId: "main" })).toBe(
      "http://a:8787/#kx001",
    );
    expect(
      remoteRoomUrl("http://a:8787", "kx001", {
        sessionId: "11111111-2222-4333-8444-555555555555",
      }),
    ).toBe("http://a:8787/#kx001?session=11111111-2222-4333-8444-555555555555");
    expect(remoteRoomUrl("http://a:8787", "kx001", { sessionAction: "all" })).toBe(
      "http://a:8787/#kx001?sessions=all",
    );
    expect(remoteRoomUrl("http://a:8787", "kx001", { sessionAction: "create" })).toBe(
      "http://a:8787/#kx001?sessions=new",
    );
  });

  it("桌面端离线缓存没有 sessions 时，回退补用本机 Hive 轮询到的 sessions；桌面端在线实时汇报时以桌面端为准", () => {
    const subId = "11111111-2222-4333-8444-555555555555";
    const hive: GuestServer[] = [
      {
        origin: "http://a:8787",
        key: "0123456789ab",
        host: "a:8787",
        rooms: [
          {
            id: "kx001",
            name: "设计评审",
            unread: true,
            sessions: [
              { id: "main", title: "", archived: false, firstSeq: 0, latestSeq: 2, unread: false },
              {
                id: subId,
                title: "子话题",
                archived: false,
                firstSeq: 3,
                latestSeq: 5,
                unread: true,
              },
            ],
          },
        ],
        status: "ok",
        addedAt: "2026-12-01T00:00:00Z",
        refreshedAt: new Date(now - 5_000).toISOString(),
        pushMentions: true,
      },
    ];
    // 桌面端未打开（stale = closed）：自动补用 Hive 轮询到的 sessions
    const staleMerged = buildRemoteGroups(
      [server("http://a:8787", { open: false, rooms: [room("kx001")] })],
      [],
      hive,
      now,
    );
    expect(staleMerged[0]?.guest[0]?.room.sessions?.map((s) => s.id)).toEqual(["main", subId]);

    // 桌面端在线且已汇报（无 stale）且没有 sessions：尊重桌面端最新汇报，不用旧 Hive 数据覆盖
    const freshMerged = buildRemoteGroups(
      [
        server("http://a:8787", {
          open: true,
          reportedAt: new Date(now - 2_000).toISOString(),
          rooms: [room("kx001")],
        }),
      ],
      [],
      hive,
      now,
    );
    expect(freshMerged[0]?.guest[0]?.room.sessions).toBeUndefined();
  });

  it("0.9.12 房间连续汇报不丢树，按来源和房间取有效列表，桌面状态保留", () => {
    const origin = "https://peer.example";
    const id = "11111111-2222-4333-8444-555555555555";
    const session = { id, title: "测试", archived: false, firstSeq: 0, latestSeq: 0, unread: true };
    const sync: GuestServer = {
      origin,
      host: "peer.example",
      key: "0123456789ab",
      pushMentions: true,
      addedAt: new Date(now - 60_000).toISOString(),
      refreshedAt: new Date(now - 5_000).toISOString(),
      status: "ok",
      rooms: [
        {
          id: "a",
          name: "同步旧名",
          unread: true,
          sessions: [{ ...session, id: "main", title: "" }, session],
        },
      ],
    };
    const page = {
      open: true,
      reportedAt: new Date(now).toISOString(),
      legacySession: { roomId: "a", sessionId: id },
      rooms: [room("a", { current: true, mention: true, running: 3 }), room("b")],
    };
    const list = (change: Partial<GuestServer> = {}, desktop: Partial<DesktopRemoteServer> = {}) =>
      remoteGuestRooms(
        buildRemoteGroups(
          [server(origin, { ...page, ...desktop }), server("https://other.example", page)],
          [],
          [{ ...sync, ...change }],
          now,
        ),
      ).map((entry) => entry.room);
    expect(list()[0]).toMatchObject({
      name: "房间 a",
      current: true,
      mention: true,
      running: 3,
      unread: false,
      sessions: [
        { id: "main", current: false },
        { ...session, current: true },
      ],
    });
    expect(
      list()
        .slice(1)
        .map((row) => row.sessions),
    ).toEqual([undefined, undefined, undefined]);
    expect(list({}, { window: true })[0]?.sessions?.[1]?.current).toBe(true);
    for (const status of ["ended", "unreachable", "pending", "legacy"] as const)
      expect(list({ status })[0]?.sessions).toBeUndefined();
    expect(list({ expiresAt: new Date(now - 1).toISOString() })[0]?.sessions).toBeUndefined();
    expect(
      list({ refreshedAt: new Date(now - 300_000).toISOString() })[0]?.sessions,
    ).toBeUndefined();
    expect(list({ rooms: [] })[0]?.sessions).toBeUndefined();
    expect(list({ rooms: [{ id: "a", name: "a", unread: false }] })[0]?.sessions).toBeUndefined();
    const live = [{ ...session, title: "新版改名", current: false }];
    expect(list({}, { rooms: [room("a", { sessions: live })] })[0]?.sessions).toEqual(live);
    expect(list({}, { rooms: [room("a", { sessions: [] })] })[0]?.sessions).toEqual([]);
  });

  it("旧数据的时间说明：写短，一行放得下", () => {
    setLocalePreference("zh-CN");
    expect(reportedTimeText(undefined, now)).toBe("没汇报过");
    expect(reportedTimeText("不是时间", now)).toBe("没汇报过");
    expect(reportedTimeText(new Date(now - 20_000).toISOString(), now)).toBe("刚刚");
    expect(reportedTimeText(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 分钟前");
    const sameDay = new Date(now);
    sameDay.setHours(8, 5, 0, 0);
    expect(reportedTimeText(sameDay.toISOString(), now)).toBe("08:05");
    const yesterday = new Date(sameDay);
    yesterday.setDate(yesterday.getDate() - 1);
    expect(reportedTimeText(yesterday.toISOString(), now)).toMatch(/^昨天 .*05$/);
    const older = new Date(sameDay);
    older.setDate(older.getDate() - 9);
    // 日期的写法交给系统（Node 和 Chrome 的 ICU 数据可能不一样），只核对带了月、日
    expect(reportedTimeText(older.toISOString(), now)).toMatch(/11.*25|25.*11/);
    setLocalePreference("en");
    expect(reportedTimeText(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 minutes ago");
    setLocalePreference("system");
  });
});

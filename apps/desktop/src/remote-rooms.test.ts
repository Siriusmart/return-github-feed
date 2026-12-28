import { describe, expect, it } from "vitest";
import {
  ROOMS_ACTIVATE_WINDOW_MS,
  ROOMS_FOCUS_MIN_GAP_MS,
  ROOMS_MAX,
  ROOMS_MAX_CHARS,
  ROOMS_OPEN_MIN_GAP_MS,
  ROOMS_PREFIX,
  ROOMS_SESSIONS_MAX,
  RemoteOpenGate,
  applyRoomsReport,
  cleanRoomName,
  parseRoomsMessage,
  sameRoomsReport,
  type RemoteRoomsReport,
} from "./remote-rooms.js";
import type { RemoteServer } from "./remote-servers.js";

/** 对方窗口的主框架打出来的一行 */
function line(payload: unknown): string {
  return `${ROOMS_PREFIX} ${JSON.stringify(payload)}`;
}

const fromRemote = (
  message: string,
  patch: Partial<Parameters<typeof parseRoomsMessage>[0]> = {},
) =>
  parseRoomsMessage({
    origin: "http://10.0.0.2:8787",
    level: "debug",
    mainFrame: true,
    message,
    ...patch,
  });

const room = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `房间 ${id}`,
  ...extra,
});

describe("parseRoomsMessage：收得下的", () => {
  it("旧页选择仅接收主框架的有效房间和会话 ID，忽略附加字段", () => {
    const target = { kind: "legacy-session", roomId: "build", sessionId: "main" };
    expect(fromRemote(line({ ...target, title: "不透传", action: "create" }))).toEqual(target);
    expect(fromRemote(line(target), { mainFrame: false })).toBeUndefined();
    expect(fromRemote(line({ ...target, roomId: "../build" }))).toBeUndefined();
    expect(fromRemote(line({ ...target, sessionId: "other" }))).toBeUndefined();
  });

  it("旧页的摘要外会话只接收与选中 ID 相符的显示字段", () => {
    const id = "11111111-2222-4333-8444-555555555555";
    const target = { kind: "legacy-session", roomId: "build", sessionId: id };
    const parse = (overflow: unknown) => fromRemote(line({ ...target, overflow }));
    expect(parse({ id: "main" })).toEqual(target);
    expect(parse({ id, title: 42 })).toEqual(target);
    expect(parse({ id, title: "验\n收", action: "create" })).toEqual({
      ...target,
      overflow: {
        id,
        title: "验 收",
        archived: false,
        unread: false,
        current: false,
        firstSeq: 0,
        latestSeq: 0,
      },
    });
  });

  it("一份房间汇报：只留显示要用的字段，缺的按没有", () => {
    expect(
      fromRemote(
        line({
          kind: "rooms",
          name: "小明的 Hive",
          rooms: [
            room("kx001", {
              unread: true,
              mention: true,
              attention: 2,
              running: 1,
              current: false,
            }),
            room("general", { current: true, whatever: "忽略" }),
          ],
        }),
      ),
    ).toEqual({
      kind: "rooms",
      report: {
        name: "小明的 Hive",
        rooms: [
          {
            id: "kx001",
            name: "房间 kx001",
            unread: true,
            mention: true,
            attention: 2,
            running: 1,
            current: false,
          },
          {
            id: "general",
            name: "房间 general",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: true,
          },
        ],
      },
    });
  });

  it("点通知的请求：打开这个房间；弹了通知的报备也是一行，房间 id 不合法的不要", () => {
    expect(fromRemote(line({ kind: "open", roomId: "kx001" }))).toEqual({
      kind: "open",
      roomId: "kx001",
    });
    expect(fromRemote(line({ kind: "notify", roomId: "kx001" }))).toEqual({
      kind: "notify",
      roomId: "kx001",
    });
    expect(fromRemote(line({ kind: "notify" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "notify", roomId: "../x" }))).toBeUndefined();
  });

  it("嵌在主窗口里的页面点了顶栏「收起左侧栏」：只认 kind，带的别的字段一概不要", () => {
    expect(fromRemote(line({ kind: "sidebar" }))).toEqual({ kind: "sidebar" });
    expect(fromRemote(line({ kind: "sidebar", collapsed: true, url: "http://evil" }))).toEqual({
      kind: "sidebar",
    });
  });

  it("点了「带入我的 Agent」：房间要对；房间名当纯文本，名字、期限不合格的那一样丢掉", () => {
    expect(
      fromRemote(
        line({
          kind: "agent",
          roomId: "kx001",
          roomName: " 设计\u0000评审 ",
          username: "alice",
          expiresAt: null,
          token: "hvs_should_not_pass",
        }),
      ),
    ).toEqual({
      kind: "agent",
      roomId: "kx001",
      roomName: "设计 评审",
      username: "alice",
      expiresAt: null,
    });
    expect(
      fromRemote(
        line({
          kind: "agent",
          roomId: "kx001",
          username: "<img src=x>",
          expiresAt: "2026-12-20T08:00:00+08:00",
        }),
      ),
    ).toEqual({ kind: "agent", roomId: "kx001", expiresAt: "2026-12-20T00:00:00.000Z" });
    expect(fromRemote(line({ kind: "agent", roomId: "kx001", expiresAt: "下周" }))).toEqual({
      kind: "agent",
      roomId: "kx001",
    });
    expect(fromRemote(line({ kind: "agent" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "agent", roomId: "../x" }))).toBeUndefined();
  });

  it("房间名是纯文本：去掉控制字符、零宽字符，压掉多余空白，太长的截掉，空的写成 # id", () => {
    expect(cleanRoomName(" 设计\u0000评审\u200b\r\n\u2028 \t 评审 ")).toBe("设计 评审 评审");
    expect(cleanRoomName("x".repeat(100))).toHaveLength(64);
    const parsed = fromRemote(
      line({
        kind: "rooms",
        rooms: [{ id: "r1", name: "\u200b" }, { id: "r2" }, { id: "r3", name: 42 }],
      }),
    );
    expect(parsed).toEqual({
      kind: "rooms",
      report: {
        rooms: [
          {
            id: "r1",
            name: "# r1",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: false,
          },
          {
            id: "r2",
            name: "# r2",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: false,
          },
        ],
      },
    });
  });

  it("重复的房间只留第一个，超过上限的丢掉", () => {
    const rooms = Array.from({ length: ROOMS_MAX + 10 }, (_, index) => room(`r${index}`));
    const parsed = fromRemote(line({ kind: "rooms", rooms: [room("r1"), ...rooms] }));
    expect(parsed?.kind).toBe("rooms");
    if (parsed?.kind !== "rooms") return;
    expect(parsed.report.rooms).toHaveLength(ROOMS_MAX);
    expect(parsed.report.rooms[0]?.id).toBe("r1");
  });

  it("最近活跃的时间：写成标准时间留给本机侧栏排序；没报、或写得不像时间的当没报，房间照常留下", () => {
    const parsed = fromRemote(
      line({
        kind: "rooms",
        rooms: [
          room("r1", { lastActivityAt: "2026-12-05T10:20:30+08:00" }),
          room("r2", { lastActivityAt: "不是时间" }),
          room("r3", { lastActivityAt: 42 }),
          room("r4"),
        ],
      }),
    );
    expect(parsed?.kind).toBe("rooms");
    if (parsed?.kind !== "rooms") return;
    expect(parsed.report.rooms.map((item) => item.lastActivityAt)).toEqual([
      "2026-12-05T02:20:30.000Z",
      undefined,
      undefined,
      undefined,
    ]);
    expect("lastActivityAt" in parsed.report.rooms[1]!).toBe(false);
  });

  it("子会话摘要：清洗标题、规范 UUID、按白名单校验状态，非法条目丢弃但不影响房间本身", () => {
    const subA = "11111111-2222-4333-8444-55555555555A";
    const subB = "22222222-2222-4333-8444-55555555555b";
    const parsed = fromRemote(
      line({
        kind: "rooms",
        rooms: [
          room("r1", {
            current: true,
            sessions: [
              { id: "main", title: "忽略主对话标题", firstSeq: 0, latestSeq: 10 },
              {
                id: subA,
                title: " 设计\u0000评审\u200b ",
                firstSeq: 11,
                latestSeq: 20,
                unread: true,
                current: true,
                status: "running",
              },
              {
                id: subA.toLowerCase(),
                title: "重复条目应忽略",
                firstSeq: 11,
                latestSeq: 21,
              },
              {
                id: subB,
                title: "",
                archived: true,
                firstSeq: 5,
                latestSeq: 6,
                status: "evil-status",
              },
              { id: "../bad", title: "坏ID" },
              { id: "33333333-2222-4333-8444-55555555555c", latestSeq: -1 },
            ],
          }),
        ],
      }),
    );
    expect(parsed).toEqual({
      kind: "rooms",
      report: {
        rooms: [
          {
            id: "r1",
            name: "房间 r1",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: true,
            sessions: [
              {
                id: "main",
                title: "",
                archived: false,
                firstSeq: 0,
                latestSeq: 10,
                unread: false,
                current: false,
              },
              {
                id: subA.toLowerCase(),
                title: "设计 评审",
                archived: false,
                firstSeq: 11,
                latestSeq: 20,
                unread: true,
                current: true,
                status: "running",
              },
              {
                id: subB,
                title: "55555b",
                archived: true,
                firstSeq: 5,
                latestSeq: 6,
                unread: false,
                current: false,
              },
            ],
          },
        ],
      },
    });

    // 超出单房间会话上限的自动截断
    const many = Array.from({ length: ROOMS_SESSIONS_MAX + 5 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      title: `s${i}`,
      firstSeq: i,
      latestSeq: i,
    }));
    const capped = fromRemote(line({ kind: "rooms", rooms: [room("r2", { sessions: many })] }));
    expect(capped?.kind === "rooms" && capped.report.rooms[0]?.sessions).toHaveLength(
      ROOMS_SESSIONS_MAX,
    );
  });
});

describe("parseRoomsMessage：拒收的", () => {
  const valid = line({ kind: "rooms", rooms: [room("kx001")] });

  it("来源不对：不是远程窗口、不是主框架、不是 debug 级别", () => {
    expect(fromRemote(valid, { origin: undefined })).toBeUndefined();
    expect(fromRemote(valid, { mainFrame: false })).toBeUndefined();
    expect(fromRemote(valid, { level: "info" })).toBeUndefined();
    expect(fromRemote(valid, { level: "warning" })).toBeUndefined();
  });

  it("太长的、没有前缀的、不是 JSON 的", () => {
    expect(fromRemote(`${valid}${" ".repeat(ROOMS_MAX_CHARS)}`)).toBeUndefined();
    expect(fromRemote(valid.replace(ROOMS_PREFIX, "[superhive-rooms]x"))).toBeUndefined();
    expect(fromRemote(`${ROOMS_PREFIX} {kind: "rooms"}`)).toBeUndefined();
    expect(fromRemote(`${ROOMS_PREFIX} [1, 2]`)).toBeUndefined();
    expect(fromRemote(`${ROOMS_PREFIX} "rooms"`)).toBeUndefined();
  });

  it("字段不对的整份不要：rooms 不是数组、房间 id 不合法、名字不是文字、标记不是布尔、计数不是非负整数", () => {
    expect(fromRemote(line({ kind: "rooms" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "rooms", rooms: "kx001" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "rooms", name: 42, rooms: [] }))).toBeUndefined();
    for (const bad of [
      { id: "../etc" },
      { id: "a b" },
      { id: "" },
      { id: "x".repeat(65) },
      { id: 42 },
      { id: "ok", name: ["x"] },
      { id: "ok", unread: "yes" },
      { id: "ok", mention: 1 },
      { id: "ok", current: null },
      { id: "ok", attention: -1 },
      { id: "ok", attention: 1.5 },
      { id: "ok", attention: "2" },
      { id: "ok", attention: 1000 },
      { id: "ok", running: Number.NaN },
      null,
      "room",
    ]) {
      expect(fromRemote(line({ kind: "rooms", rooms: [room("good"), bad] }))).toEqual({
        kind: "rooms",
        report: {
          rooms: [
            {
              id: "good",
              name: "房间 good",
              unread: false,
              mention: false,
              attention: 0,
              running: 0,
              current: false,
            },
          ],
        },
      });
    }
  });

  it("不认的 kind、打开的房间 id 不合法", () => {
    expect(fromRemote(line({ kind: "exec", command: "rm -rf /" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "open" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "open", roomId: "../x" }))).toBeUndefined();
    expect(fromRemote(line({ kind: "open", roomId: "http://evil" }))).toBeUndefined();
  });
});

describe("applyRoomsReport", () => {
  const servers: RemoteServer[] = [
    {
      origin: "http://a:8787",
      url: "http://a:8787/#r1",
      addedAt: "2026-12-01T00:00:00Z",
      lastOpenedAt: "2026-12-02T00:00:00Z",
    },
    {
      origin: "http://b:8787",
      url: "http://b:8787/",
      addedAt: "2026-12-01T00:00:00Z",
      lastOpenedAt: "2026-12-03T00:00:00Z",
      name: "老名字",
    },
  ];

  it("记到对应的服务器上：顺序、地址、打开时间不动，记下汇报时间", () => {
    const report: RemoteRoomsReport = {
      name: "小明的 Hive",
      rooms: [
        {
          id: "r1",
          name: "评审",
          unread: true,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
        },
      ],
    };
    const next = applyRoomsReport(
      servers,
      "http://b:8787",
      report,
      new Date("2026-12-04T05:06:07Z"),
    );
    expect(next.map((server) => server.origin)).toEqual(["http://a:8787", "http://b:8787"]);
    expect(next[1]).toMatchObject({
      url: "http://b:8787/",
      lastOpenedAt: "2026-12-03T00:00:00Z",
      name: "小明的 Hive",
      rooms: report.rooms,
      reportedAt: "2026-12-04T05:06:07.000Z",
    });
    expect(servers[1]?.rooms).toBeUndefined();
  });

  it("房间没变时也更新汇报时间（在内存里），sameRoomsReport 认得出没变", () => {
    const report: RemoteRoomsReport = {
      name: "小明的 Hive",
      rooms: [
        {
          id: "r1",
          name: "评审",
          unread: true,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
        },
      ],
    };
    const first = applyRoomsReport(
      servers,
      "http://b:8787",
      report,
      new Date("2026-12-04T05:06:07Z"),
    );
    expect(sameRoomsReport(first[1], report)).toBe(true);
    expect(
      sameRoomsReport(first[1], { ...report, rooms: [{ ...report.rooms[0]!, unread: false }] }),
    ).toBe(false);
    expect(sameRoomsReport(first[1], { rooms: report.rooms })).toBe(false);
    expect(sameRoomsReport(undefined, report)).toBe(false);
    const again = applyRoomsReport(
      first,
      "http://b:8787",
      report,
      new Date("2026-12-04T06:00:00Z"),
    );
    expect(again[1]?.reportedAt).toBe("2026-12-04T06:00:00.000Z");
    expect(again[1]?.rooms).toEqual(report.rooms);
  });

  it("汇报里没有名字时留着原来的；不是已知服务器的不动", () => {
    const next = applyRoomsReport(
      servers,
      "http://b:8787",
      { rooms: [] },
      new Date("2026-12-04T05:06:07Z"),
    );
    expect(next[1]).toMatchObject({ name: "老名字", rooms: [] });
    expect(applyRoomsReport(servers, "http://x:8787", { rooms: [] }, new Date())).toBe(servers);
  });
});

describe("RemoteOpenGate：对方页面的「打开房间」不能随便抢焦点", () => {
  const origin = "http://a:8787";
  const t0 = 1_000_000;

  /** 模拟一个不怀好意的页面：每秒报备一次又请求打开一次 */
  function loop(gate: RemoteOpenGate, from: number, seconds: number, roomId = "kx001"): number {
    let focused = 0;
    for (let second = 0; second <= seconds; second += 1) {
      const now = from + second * 1_000;
      gate.noteNotification(origin, roomId, now);
      if (gate.takeOpen(origin, now) && gate.takeFocus(origin, roomId, now)) focused += 1;
    }
    return focused;
  }

  it("没激活、没报备通知时：受理但只切房间，不抢焦点", () => {
    const gate = new RemoteOpenGate();
    expect(gate.takeOpen(origin, t0)).toBe(true);
    expect(gate.takeFocus(origin, "kx001", t0)).toBe(false);
  });

  it("每个服务器 5 秒内只受理一次打开请求：页面循环刷，多的不理", () => {
    const gate = new RemoteOpenGate();
    expect(gate.takeOpen(origin, t0)).toBe(true);
    expect(gate.takeOpen(origin, t0 + ROOMS_OPEN_MIN_GAP_MS - 1)).toBe(false);
    expect(gate.takeOpen(origin, t0 + ROOMS_OPEN_MIN_GAP_MS)).toBe(true);
    expect(gate.takeOpen("http://b:8787", t0 + 1)).toBe(true);
  });

  it("不怀好意的页面每秒报备加打开一次：120 秒里最多抢 5 次焦点（每 30 秒一次），报备用一次就作废", () => {
    const gate = new RemoteOpenGate();
    expect(loop(gate, t0, 120)).toBe(5);
    // 刚抢过一次之后的 30 秒里，再怎么报备、请求都不抢
    const again = new RemoteOpenGate();
    expect(again.takeOpen(origin, t0)).toBe(true);
    again.noteNotification(origin, "kx001", t0);
    expect(again.takeFocus(origin, "kx001", t0)).toBe(true);
    expect(again.takeOpen(origin, t0 + ROOMS_OPEN_MIN_GAP_MS)).toBe(true);
    again.noteNotification(origin, "kx001", t0 + ROOMS_OPEN_MIN_GAP_MS);
    expect(again.takeFocus(origin, "kx001", t0 + ROOMS_OPEN_MIN_GAP_MS)).toBe(false);
    expect(again.takeFocus(origin, "kx001", t0 + ROOMS_FOCUS_MIN_GAP_MS - 1)).toBe(false);
    again.noteNotification(origin, "kx001", t0 + ROOMS_FOCUS_MIN_GAP_MS);
    expect(again.takeFocus(origin, "kx001", t0 + ROOMS_FOCUS_MIN_GAP_MS)).toBe(true);
  });

  it("被激活一次只能抢一次：3 秒内有效，用掉就作废", () => {
    const gate = new RemoteOpenGate();
    gate.noteUserActivation(t0);
    expect(gate.takeFocus(origin, "kx001", t0 + ROOMS_ACTIVATE_WINDOW_MS)).toBe(true);
    expect(gate.takeFocus(origin, "kx002", t0 + ROOMS_ACTIVATE_WINDOW_MS + 1)).toBe(false);
    const later = new RemoteOpenGate();
    later.noteUserActivation(t0);
    expect(later.takeFocus(origin, "kx001", t0 + ROOMS_ACTIVATE_WINDOW_MS + 1)).toBe(false);
  });

  it("两条通知先后到，点后一条也能提到前面；报备按房间记，用过就删", () => {
    const gate = new RemoteOpenGate();
    gate.noteNotification(origin, "kx001", t0);
    gate.noteNotification(origin, "kx002", t0 + 10_000);
    expect(gate.takeFocus(origin, "kx002", t0 + 11_000)).toBe(true);
    // 点过了就没了：别的请求不能再借这条报备（30 秒内本来也抢不了）
    expect(gate.takeFocus(origin, "kx002", t0 + 12_000)).toBe(false);
    const other = new RemoteOpenGate();
    other.noteNotification(origin, "kx001", t0);
    expect(other.takeFocus(origin, "kx001", t0)).toBe(true);
    expect(other.takeFocus(origin, "kx001", t0 + ROOMS_FOCUS_MIN_GAP_MS)).toBe(false);
    // 没点过的那条还在：过了 30 秒点它，照样提到前面
    expect(other.takeFocus(origin, "kx001", t0 + ROOMS_FOCUS_MIN_GAP_MS)).toBe(false);
    other.noteNotification(origin, "kx003", t0 + 5_000);
    expect(other.takeFocus(origin, "kx003", t0 + ROOMS_FOCUS_MIN_GAP_MS)).toBe(true);
  });

  it("别的服务器互不影响；忘掉服务器后清掉它的记录", () => {
    const gate = new RemoteOpenGate();
    gate.takeOpen(origin, t0);
    gate.noteNotification(origin, "kx001", t0);
    expect(gate.takeFocus(origin, "kx001", t0)).toBe(true);
    expect(gate.takeFocus("http://b:8787", "kx001", t0 + 1)).toBe(false);
    gate.noteNotification("http://b:8787", "kx001", t0 + 2);
    expect(gate.takeFocus("http://b:8787", "kx001", t0 + 3)).toBe(true);
    gate.forget(origin);
    expect(gate.takeOpen(origin, t0 + 4)).toBe(true);
    expect(gate.takeFocus(origin, "kx001", t0 + 5)).toBe(false);
  });
});

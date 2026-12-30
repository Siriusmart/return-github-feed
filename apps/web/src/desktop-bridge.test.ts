import { describe, expect, it } from "vitest";
import {
  desktopBridge,
  sanitizeBringAgentRequest,
  sanitizeJoinResult,
  sanitizeJoinView,
  sanitizeRemoteServers,
} from "./desktop-bridge";

const fn = () => () => undefined;
const terminal = {
  create: fn,
  write: fn,
  resize: fn,
  kill: fn,
  onData: fn,
  onExit: fn,
  onNewRequest: fn,
};

describe("desktopBridge", () => {
  it("is absent in a normal browser", () => {
    expect(desktopBridge(undefined)).toBeUndefined();
    expect(desktopBridge()).toBeUndefined();
  });

  it("accepts the shape the desktop preload exposes", () => {
    const bridge = { version: 1, platform: "darwin", terminal };
    expect(desktopBridge(bridge)).toBe(bridge);
  });

  it("rejects incompatible versions and incomplete objects", () => {
    expect(desktopBridge({ version: 2, platform: "darwin", terminal })).toBeUndefined();
    expect(desktopBridge({ version: 1, platform: "darwin" })).toBeUndefined();
    expect(
      desktopBridge({ version: 1, platform: "darwin", terminal: { ...terminal, kill: "nope" } }),
    ).toBeUndefined();
    expect(desktopBridge("superhive")).toBeUndefined();
  });

  it("keeps the terminal when the title bar API is missing or malformed", () => {
    const titlebar = { mode: "mac", setAppearance: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, titlebar })?.titlebar).toBe(
      titlebar,
    );
    expect(desktopBridge({ version: 1, platform: "darwin", terminal })?.titlebar).toBeUndefined();
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      titlebar: { mode: "mac" },
    });
    expect(broken?.terminal).toBe(terminal);
    expect(broken?.titlebar).toBeUndefined();
  });

  it("keeps the terminal when the newer reattach or layout hooks are malformed", () => {
    const full = { ...terminal, list: fn, attach: fn, onLayoutRequest: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal: full })?.terminal).toBe(full);
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal: { ...terminal, list: "nope", attach: fn, onLayoutRequest: 1 },
    });
    expect(broken?.terminal.create).toBe(fn);
    expect(broken?.terminal.list).toBeUndefined();
    expect(broken?.terminal.attach).toBe(fn);
    expect(broken?.terminal.onLayoutRequest).toBeUndefined();
  });

  it("keeps the update API only when it has every method", () => {
    const updates = { get: fn, open: fn, dismiss: fn, onChange: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, updates })?.updates).toBe(
      updates,
    );
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: { get: fn, open: "https://evil.example" },
    });
    expect(broken?.terminal).toBe(terminal);
    expect(broken?.updates).toBeUndefined();
  });

  it("drops only malformed install / restart, keeping the rest of the update API", () => {
    const full = { get: fn, open: fn, dismiss: fn, onChange: fn, install: fn, restart: fn };
    expect(
      desktopBridge({ version: 1, platform: "darwin", terminal, updates: full })?.updates,
    ).toBe(full);
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: { get: fn, open: fn, dismiss: fn, onChange: fn, install: "x", restart: fn },
    })?.updates;
    expect(broken?.get).toBe(fn);
    expect(broken && "install" in broken).toBe(false);
    expect(broken && "restart" in broken).toBe(false);
  });

  it("drops only a malformed checkNow, so the check-for-updates button just stays hidden", () => {
    const full = { get: fn, open: fn, dismiss: fn, onChange: fn, checkNow: fn };
    expect(
      desktopBridge({ version: 1, platform: "darwin", terminal, updates: full })?.updates,
    ).toBe(full);
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: {
        get: fn,
        open: fn,
        dismiss: fn,
        onChange: fn,
        install: fn,
        restart: fn,
        checkNow: 1,
      },
    })?.updates;
    expect(broken?.install).toBe(fn);
    expect(broken && "checkNow" in broken).toBe(false);
  });

  it("drops only a malformed cancelRestart, restart itself keeps working", () => {
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: {
        get: fn,
        open: fn,
        dismiss: fn,
        onChange: fn,
        install: fn,
        restart: fn,
        cancelRestart: "x",
      },
    })?.updates;
    expect(broken?.restart).toBe(fn);
    expect(broken && "cancelRestart" in broken).toBe(false);
  });

  it("drops both what's-new methods when one is malformed, the rest of the updates API stays", () => {
    const full = { get: fn, open: fn, dismiss: fn, onChange: fn, whatsNew: fn, seenWhatsNew: fn };
    expect(
      desktopBridge({ version: 1, platform: "darwin", terminal, updates: full })?.updates,
    ).toBe(full);
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: { get: fn, open: fn, dismiss: fn, onChange: fn, whatsNew: fn, seenWhatsNew: "x" },
    })?.updates;
    expect(broken?.get).toBe(fn);
    expect(broken && ("whatsNew" in broken || "seenWhatsNew" in broken)).toBe(false);
  });

  it("keeps the auto-update mode methods only when all three are functions", () => {
    const base = { get: fn, open: fn, dismiss: fn, onChange: fn };
    const full = { ...base, getSettings: fn, setMode: fn, onSettingsChange: fn };
    expect(
      desktopBridge({ version: 1, platform: "darwin", terminal, updates: full })?.updates,
    ).toBe(full);
    const partial = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      updates: { ...base, getSettings: fn, setMode: fn },
    })?.updates;
    expect(partial?.get).toBe(fn);
    expect(partial && "getSettings" in partial).toBe(false);
    expect(partial && "setMode" in partial).toBe(false);
    expect(partial && "onSettingsChange" in partial).toBe(false);
  });

  it("drops only a malformed LAN access API", () => {
    const lan = { get: fn, set: fn, firewall: fn, onChange: fn };
    expect(desktopBridge({ version: 1, platform: "win32", terminal, lan })?.lan).toBe(lan);
    const broken = desktopBridge({
      version: 1,
      platform: "win32",
      terminal,
      lan: { get: fn, set: fn, onChange: fn },
    });
    expect(broken?.terminal).toBe(terminal);
    expect(broken?.lan).toBeUndefined();
  });

  it("drops only a malformed server info API", () => {
    const server = { info: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, server })?.server).toBe(
      server,
    );
    const broken = desktopBridge({ version: 1, platform: "darwin", terminal, server: { info: 1 } });
    expect(broken?.terminal).toBe(terminal);
    expect(broken?.server).toBeUndefined();
  });

  it("keeps the main-window embed methods only when all of them are there", () => {
    const base = { list: fn, open: fn, remove: fn, onChange: fn, onJoinRequest: fn };
    const embed = { show: fn, frame: fn, openWindow: fn, onSidebarToggle: fn };
    const full = { ...base, ...embed };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, remote: full })?.remote).toBe(
      full,
    );
    // 老版本桌面端：一个都没有，照旧开单独的窗口
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, remote: base })?.remote).toBe(
      base,
    );
    // 缺一个、或形状不对：几个都去掉，别的照常
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      remote: { ...base, show: fn, frame: "x", openWindow: fn },
    })?.remote;
    expect(broken?.list).toBe(fn);
    expect(broken && "show" in broken).toBe(false);
    expect(broken && "frame" in broken).toBe(false);
    expect(broken && "openWindow" in broken).toBe(false);
    expect(broken && "onSidebarToggle" in broken).toBe(false);
  });

  it("keeps the one-panel join methods only when both are there", () => {
    const base = { list: fn, open: fn, remove: fn, onChange: fn, onJoinRequest: fn };
    const full = { ...base, inspect: fn, join: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, remote: full })?.remote).toBe(
      full,
    );
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      remote: { ...base, inspect: fn, join: "x" },
    })?.remote;
    expect(broken?.open).toBe(fn);
    expect(broken && "inspect" in broken).toBe(false);
    expect(broken && "join" in broken).toBe(false);
  });

  it("keeps onBringAgent only when it is a function and join is there to fetch the credential", () => {
    const base = { list: fn, open: fn, remove: fn, onChange: fn, onJoinRequest: fn };
    const full = { ...base, inspect: fn, join: fn, onBringAgent: fn };
    expect(desktopBridge({ version: 1, platform: "darwin", terminal, remote: full })?.remote).toBe(
      full,
    );
    const withoutJoin = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      remote: { ...base, onBringAgent: fn },
    })?.remote;
    expect(withoutJoin?.open).toBe(fn);
    expect(withoutJoin && "onBringAgent" in withoutJoin).toBe(false);
    const malformed = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      remote: { ...base, inspect: fn, join: fn, onBringAgent: "x" },
    })?.remote;
    expect(malformed?.join).toBe(fn);
    expect(malformed && "onBringAgent" in malformed).toBe(false);
  });
});

describe("sanitizeBringAgentRequest", () => {
  it("needs an http(s) origin and a valid room; drops display fields that don't fit", () => {
    expect(
      sanitizeBringAgentRequest({
        origin: "http://10.0.0.2:8787",
        host: "evil.example",
        roomId: "kx001",
        roomName: "  设计评审  ",
        serverName: "小明的 Hive",
        username: "alice",
        expiresAt: null,
        token: "hvs_x",
      }),
    ).toEqual({
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      roomId: "kx001",
      roomName: "设计评审",
      serverName: "小明的 Hive",
      username: "alice",
      expiresAt: null,
    });
    expect(
      sanitizeBringAgentRequest({
        origin: "http://10.0.0.2:8787",
        roomId: "kx001",
        username: "<b>",
        expiresAt: "soon",
      }),
    ).toEqual({ origin: "http://10.0.0.2:8787", host: "10.0.0.2:8787", roomId: "kx001" });
    expect(sanitizeBringAgentRequest({ origin: "file:///x", roomId: "kx001" })).toBeUndefined();
    expect(
      sanitizeBringAgentRequest({ origin: "http://10.0.0.2:8787/path", roomId: "kx001" }),
    ).toBeUndefined();
    expect(sanitizeBringAgentRequest({ origin: "http://10.0.0.2:8787", roomId: "a/b" })).toBe(
      undefined,
    );
  });
});

describe("sanitizeJoinView / sanitizeJoinResult", () => {
  const origin = "http://10.0.0.2:8787";

  it("keeps a well-formed view and drops fields that don't fit", () => {
    expect(
      sanitizeJoinView({
        origin,
        host: "10.0.0.2:8787",
        roomId: "kx001",
        identity: {
          kind: "invite",
          state: "valid",
          roomId: "../x",
          roomName: "设计评审",
          expiresAt: null,
          previous: { username: "a b", roomId: "old" },
        },
        lastName: "<script>",
      }),
    ).toEqual({
      origin,
      host: "10.0.0.2:8787",
      roomId: "kx001",
      identity: { kind: "invite", state: "valid", roomName: "设计评审", expiresAt: null },
    });
    expect(sanitizeJoinView({ origin: "file:///etc", identity: { kind: "none" } })).toBeUndefined();
    expect(sanitizeJoinView({ origin, identity: { kind: "invite", state: "?" } })).toBeUndefined();
    expect(sanitizeJoinView({ origin, identity: { kind: "guest", username: "alice" } })).toBe(
      undefined,
    );
  });

  it("owner sign-in link: keeps the current guest name only when it fits", () => {
    expect(
      sanitizeJoinView({ origin, identity: { kind: "ownerLogin", previous: { username: "mac" } } }),
    ).toMatchObject({ identity: { kind: "ownerLogin", previous: { username: "mac" } } });
    expect(
      sanitizeJoinView({ origin, identity: { kind: "ownerLogin", previous: { username: "a b" } } }),
    ).toMatchObject({ identity: { kind: "ownerLogin" } });
    expect(
      sanitizeJoinView({ origin, identity: { kind: "ownerLogin", previous: { username: "a b" } } })
        ?.identity,
    ).not.toHaveProperty("previous");
    expect(sanitizeJoinResult({ status: "failed", code: "LOGIN_INVALID" }, origin)).toEqual({
      status: "failed",
      code: "LOGIN_INVALID",
    });
    expect(sanitizeJoinResult({ status: "failed", code: "GUEST_NAME" }, origin)).toEqual({
      status: "failed",
      code: "GUEST_NAME",
    });
  });

  it("only opens addresses on that server and only passes agent credentials for it", () => {
    const identity = { kind: "guest", username: "alice", roomId: "kx001", expiresAt: null };
    expect(
      sanitizeJoinResult(
        {
          status: "joined",
          openUrl: `${origin}/#kx001`,
          identity,
          agent: { server: origin, roomId: "kx001", name: "bot", token: "hvs_agent12345" },
        },
        origin,
      ),
    ).toEqual({
      status: "joined",
      openUrl: `${origin}/#kx001`,
      identity,
      agent: { server: origin, roomId: "kx001", name: "bot", token: "hvs_agent12345" },
    });
    expect(
      sanitizeJoinResult({ status: "joined", openUrl: "http://evil.example/", identity }, origin),
    ).toEqual({ status: "failed", code: "FAILED" });
    const elsewhere = sanitizeJoinResult(
      {
        status: "joined",
        openUrl: `${origin}/#kx001`,
        identity,
        agent: {
          server: "http://evil.example",
          roomId: "kx001",
          name: "bot",
          token: "hvs_x12345678",
        },
      },
      origin,
    );
    expect(elsewhere).not.toHaveProperty("agent");
    expect(sanitizeJoinResult({ status: "failed", code: "WHATEVER" }, origin)).toEqual({
      status: "failed",
      code: "FAILED",
    });
    expect(sanitizeJoinResult(null, origin)).toEqual({ status: "failed", code: "FAILED" });
  });
});

describe("sanitizeRemoteServers", () => {
  it("旧版标识仅当页面打开、房间存在且未汇报会话时有效", () => {
    const room = { id: "zbot", name: "Zbot", current: true, unread: false, mention: false };
    const legacySession = { roomId: "zbot", sessionId: "main" };
    const read = (change: Record<string, unknown> = {}) =>
      sanitizeRemoteServers([
        {
          origin: "https://peer.test",
          host: "peer.test",
          url: "https://peer.test/#zbot",
          lastOpenedAt: "2026-12-04T00:00:00Z",
          rooms: [room],
          open: true,
          legacySession,
          ...change,
        },
      ])[0];
    expect(read()?.legacySession).toEqual(legacySession);
    const id = "11111111-2222-4333-8444-555555555555";
    const selection = { ...legacySession, sessionId: id };
    const overflow = { id, title: "联调" };
    expect(
      read({ legacySession: { ...selection, overflow } })?.legacySession?.overflow,
    ).toMatchObject(overflow);
    expect(
      read({ legacySession: { ...selection, overflow: { id: "main" } } })?.legacySession,
    ).toEqual(selection);
    expect(read({ legacySession: { ...legacySession, overflow } })?.legacySession).toEqual(
      legacySession,
    );
    expect(read({ open: false })?.legacySession).toBeUndefined();
    expect(read({ rooms: [{ ...room, id: "build" }] })?.legacySession).toBeUndefined();
    expect(
      read({ legacySession: { ...legacySession, sessionId: "?" } })?.legacySession,
    ).toBeUndefined();
    const cleared = read({ rooms: [{ ...room, sessions: [] }] });
    expect(cleared?.legacySession).toBeUndefined();
    expect(cleared?.rooms?.[0]?.sessions).toEqual([]);
  });
  it("keeps well-formed servers and rooms, drops malformed rooms, servers and fields", () => {
    expect(
      sanitizeRemoteServers([
        {
          origin: "http://a:8787",
          host: "a:8787",
          url: "http://a:8787/#r1",
          lastOpenedAt: "2026-12-04T00:00:00Z",
          open: true,
          name: "小明的 Hive",
          reportedAt: "2026-12-04T01:02:03Z",
          rooms: [
            {
              id: "r1",
              name: "评审",
              unread: true,
              mention: false,
              attention: 1,
              running: 0,
              current: false,
              lastActivityAt: "2026-12-04T01:02:03+08:00",
            },
            {
              id: "r5",
              name: "时间不对",
              unread: false,
              mention: false,
              current: false,
              lastActivityAt: "不是时间",
            },
            { id: "r1", name: "重复" },
            { id: "../x", name: "坏 id" },
            { id: "r2", name: 42 },
            { id: "r3", name: "标记不对", unread: "yes" },
            {
              id: "r4",
              name: "计数不对",
              unread: false,
              mention: false,
              current: false,
              attention: -1,
            },
            "junk",
          ],
        },
        { origin: "file:///x", host: "x" },
        {
          origin: "http://b:8787",
          host: "b:8787",
          url: "http://b:8787/",
          lastOpenedAt: "",
          open: "no",
          name: 7,
          reportedAt: "not a date",
        },
        "junk",
        null,
      ]),
    ).toEqual([
      {
        origin: "http://a:8787",
        host: "a:8787",
        url: "http://a:8787/#r1",
        lastOpenedAt: "2026-12-04T00:00:00Z",
        open: true,
        // 老版本桌面端没说 window：开着就是开着单独的窗口
        window: true,
        name: "小明的 Hive",
        reportedAt: "2026-12-04T01:02:03Z",
        rooms: [
          {
            id: "r1",
            name: "评审",
            unread: true,
            mention: false,
            attention: 1,
            running: 0,
            current: false,
            lastActivityAt: "2026-12-03T17:02:03.000Z",
          },
          {
            id: "r5",
            name: "时间不对",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: false,
          },
          {
            id: "r4",
            name: "计数不对",
            unread: false,
            mention: false,
            attention: 0,
            running: 0,
            current: false,
          },
        ],
      },
      {
        origin: "http://b:8787",
        host: "b:8787",
        url: "http://b:8787/",
        lastOpenedAt: "",
        open: false,
      },
    ]);
    expect(sanitizeRemoteServers(undefined)).toEqual([]);
    expect(sanitizeRemoteServers("x")).toEqual([]);
  });

  it("passes through where the page is shown: in its own window, or on the right of the main window", () => {
    const [embedded, windowed, badRoom, hidden] = sanitizeRemoteServers([
      {
        origin: "http://a:8787",
        open: true,
        window: false,
        shown: true,
        shownRoom: "kx001",
      },
      { origin: "http://b:8787", open: true, window: true },
      { origin: "http://c:8787", open: true, window: false, shown: true, shownRoom: "../x" },
      { origin: "http://d:8787", open: true, window: false, shown: "yes", shownRoom: "r1" },
    ]);
    expect(embedded).toMatchObject({ open: true, shown: true, shownRoom: "kx001" });
    expect(embedded).not.toHaveProperty("window");
    expect(windowed).toMatchObject({ open: true, window: true });
    expect(windowed).not.toHaveProperty("shown");
    expect(badRoom).toMatchObject({ shown: true });
    expect(badRoom).not.toHaveProperty("shownRoom");
    expect(hidden).not.toHaveProperty("shown");
    expect(hidden).not.toHaveProperty("shownRoom");
  });
});

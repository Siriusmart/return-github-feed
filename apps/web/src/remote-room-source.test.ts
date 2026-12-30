// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestServer } from "@superhive/protocol";
import {
  forgetRemoteSources,
  loadRemoteSource,
  remoteEnded,
  RemoteSourceError,
} from "./remote-room-source";
import { remoteRouteFromHash, remoteRouteHash, roomIdFromHash, roomRouteFromHash } from "./rooms";
import { parseDesktopSession } from "./desktop-jump";
import { buildRemoteGroups, canOpenNatively, remoteGuestRooms } from "./remote-servers-model";

const LOCAL = "http://hive.test";
const KEY = "abc123def456";
const BASE = `${LOCAL}/remote/${KEY}`;

const source = {
  key: KEY,
  origin: "http://10.0.0.9:8787",
  username: "rd",
  tier: "basic",
  features: [],
};
const meta = {
  name: "SuperHive",
  roomId: "general",
  httpUrl: BASE,
  // 本机 Hive 换过的地址；就算对方报的是本机自己的 /ws，网页也按 base 连
  wsUrl: "ws://hive.test/ws",
  mcpUrl: `${BASE}/mcp`,
};
const access = {
  role: "guest",
  kind: "human",
  sessionId: "00000000-0000-4000-8000-0000000000aa",
  roomId: "general",
  username: "rd",
  expiresAt: null,
  allowAgents: false,
};

describe("别人房间的来源", () => {
  let replies: Record<string, () => Response>;
  beforeEach(() => {
    forgetRemoteSources();
    replies = {
      [`${BASE}/source`]: () => Response.json(source),
      [`${BASE}/api/meta`]: () => Response.json(meta),
      [`${BASE}/api/access`]: () => Response.json(access),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (input: RequestInfo | URL) =>
          replies[String(input)]?.() ?? new Response("", { status: 404 }),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("三样一起问、带房主凭据；实时连接按 /remote/编号/ws；同一台在页面里只问一次", async () => {
    const first = await loadRemoteSource(LOCAL, "owner-secret", KEY);
    expect(first.remote.username).toBe("rd");
    expect(first.meta.wsUrl).toBe(`ws://hive.test/remote/${KEY}/ws`);
    expect(first.guest).toMatchObject({ role: "guest", username: "rd", token: "" });
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.map(([url]) => String(url)).sort()).toEqual(
      [`${BASE}/api/access`, `${BASE}/api/meta`, `${BASE}/source`].sort(),
    );
    for (const [, init] of calls)
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer owner-secret");
    expect(await loadRemoteSource(LOCAL, "owner-secret", KEY)).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(3);
    await loadRemoteSource(LOCAL, "owner-secret", KEY, { refresh: true });
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("身份结束（410、access 回 none）算结束；对方回的不对算坏回包；出错的不记住", async () => {
    replies[`${BASE}/source`] = () =>
      Response.json({ error: "ended", code: "REMOTE_ENDED" }, { status: 410 });
    const ended = await loadRemoteSource(LOCAL, "t", KEY).catch((error: unknown) => error);
    expect(ended).toBeInstanceOf(RemoteSourceError);
    expect(remoteEnded(ended)).toBe(true);

    replies[`${BASE}/source`] = () => Response.json(source);
    replies[`${BASE}/api/access`] = () => Response.json({ role: "none", reason: "expired" });
    expect(remoteEnded(await loadRemoteSource(LOCAL, "t", KEY).catch((e: unknown) => e))).toBe(
      true,
    );

    replies[`${BASE}/api/access`] = () => Response.json({ role: "guest" });
    const bad = await loadRemoteSource(LOCAL, "t", KEY).catch((e: unknown) => e);
    expect((bad as RemoteSourceError).code).toBe("REMOTE_BAD_RESPONSE");

    replies[`${BASE}/api/access`] = () =>
      Response.json({ error: "unreachable", code: "REMOTE_UNREACHABLE" }, { status: 502 });
    const unreachable = await loadRemoteSource(LOCAL, "t", KEY).catch((e: unknown) => e);
    expect((unreachable as RemoteSourceError).code).toBe("REMOTE_UNREACHABLE");
    expect(remoteEnded(unreachable)).toBe(false);
  });
});

describe("#@编号/房间", () => {
  it("和本机房间的 #房间 分开认", () => {
    expect(remoteRouteFromHash(`#@${KEY}/design`)).toEqual({ key: KEY, roomId: "design" });
    expect(remoteRouteFromHash("#design")).toBeUndefined();
    expect(remoteRouteFromHash("#@ABC/design")).toBeUndefined();
    expect(remoteRouteFromHash(`#@${KEY}/a/b`)).toBeUndefined();
    expect(remoteRouteHash({ key: KEY, roomId: "design" })).toBe(`#@${KEY}/design`);
    // 要跳的那一条：写在 # 后面，或者查询串里（飞书卡片的「打开」是 /?login=…&message=ID#@编号/房间）
    const id = "00000000-0000-4000-8000-0000000000aa";
    expect(remoteRouteFromHash(`#@${KEY}/design?message=${id}`, "")).toEqual({
      key: KEY,
      roomId: "design",
      messageId: id,
    });
    expect(remoteRouteFromHash(`#@${KEY}/design`, `?login=x&message=${id}`)).toMatchObject({
      messageId: id,
    });
    expect(remoteRouteFromHash(`#@${KEY}/design?message=bad`, "")).toEqual({
      key: KEY,
      roomId: "design",
    });
    expect(remoteRouteHash({ key: KEY, roomId: "design", messageId: id })).toBe(`#@${KEY}/design`);
    window.location.hash = `#@${KEY}/design`;
    expect(roomIdFromHash()).toBeUndefined();
    expect(roomRouteFromHash()).toBeUndefined();
    window.location.hash = "";
  });

  it("房间 hash 支持 session 和 sessions=all|new，兼容旧 #roomId 写法", () => {
    const subId = "11111111-2222-4333-8444-55555555555A";
    expect(roomRouteFromHash("#design")).toEqual({ roomId: "design" });
    expect(roomRouteFromHash(`#design?session=${subId}`)).toEqual({
      roomId: "design",
      sessionId: subId.toLowerCase(),
    });
    expect(roomRouteFromHash("#design?session=main")).toEqual({
      roomId: "design",
      sessionId: "main",
    });
    expect(roomRouteFromHash("#design?sessions=all")).toEqual({
      roomId: "design",
      sessionAction: "all",
    });
    expect(roomRouteFromHash("#design?sessions=new")).toEqual({
      roomId: "design",
      sessionAction: "create",
    });
    expect(roomRouteFromHash("#design?session=bad&sessions=drop")).toEqual({ roomId: "design" });
    expect(parseDesktopSession({ roomId: "design", sessionId: subId })).toEqual({
      roomId: "design",
      sessionId: subId.toLowerCase(),
    });
    expect(parseDesktopSession({ roomId: "design", action: "all" })).toEqual({
      roomId: "design",
      action: "all",
    });
    expect(parseDesktopSession({ roomId: "design" })).toBeUndefined();
  });
});

describe("右键「用本机界面打开（预览）」放不放", () => {
  const server = (patch: Partial<GuestServer>): GuestServer => ({
    origin: "http://10.0.0.9:8787",
    key: KEY,
    host: "10.0.0.9:8787",
    rooms: [{ id: "general", name: "general", unread: false }],
    status: "ok",
    addedAt: "2026-12-15T00:00:00Z",
    pushMentions: true,
    ...patch,
  });
  const entry = (patch: Partial<GuestServer>) =>
    remoteGuestRooms(buildRemoteGroups([], [], [server(patch)]))[0]!;

  it("本机 Hive 报了编号、对方是 full / basic / 还没问过的放；太旧、太新、身份结束、没编号的不放", () => {
    expect(entry({ tier: "full" })).toMatchObject({ remoteKey: KEY, remoteTier: "full" });
    expect(canOpenNatively(entry({ tier: "full" }))).toBe(true);
    expect(canOpenNatively(entry({ tier: "basic" }))).toBe(true);
    expect(canOpenNatively(entry({}))).toBe(true);
    expect(canOpenNatively(entry({ tier: "legacy" }))).toBe(false);
    expect(canOpenNatively(entry({ tier: "too-new" }))).toBe(false);
    expect(canOpenNatively(entry({ tier: "full", status: "ended" }))).toBe(false);
    // 本机 Hive 太旧没报编号：guest-rooms-api 把它记成空串
    expect(canOpenNatively(entry({ key: "" as never, tier: "full" }))).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  expiresSoon,
  formatRemaining,
  isLocalBrowserHost,
  liveGuestAccess,
  parseInviteHash,
  parseLocalHash,
} from "./access-api";

describe("限时邀请的前端工具", () => {
  it("从地址栏解析房间与邀请令牌", () => {
    expect(parseInviteHash("#build?invite=hvi_abc")).toEqual({ roomId: "build", token: "hvi_abc" });
    expect(parseInviteHash("#build")).toEqual({ roomId: "build" });
    expect(parseInviteHash("")).toEqual({});
  });

  it("解析 #local=<密钥> 并生成清掉密钥后的 hash", () => {
    expect(parseLocalHash("#local=abc123")).toEqual({ secret: "abc123", nextHash: "" });
    expect(parseLocalHash("#foo=1&local=abc123")).toEqual({ secret: "abc123", nextHash: "#foo=1" });
    expect(parseLocalHash("#build?local=abc123&invite=hvi_1")).toEqual({
      secret: "abc123",
      nextHash: "#build?invite=hvi_1",
    });
    expect(parseLocalHash("#build?session=xyz&local=abc123")).toEqual({
      secret: "abc123",
      nextHash: "#build?session=xyz",
    });
    expect(parseLocalHash("#build?session=xyz&local=abc123&invite=hvi_1")).toEqual({
      secret: "abc123",
      nextHash: "#build?session=xyz&invite=hvi_1",
    });
    expect(parseLocalHash("#build?local=abc123")).toEqual({ secret: "abc123", nextHash: "#build" });
    expect(parseLocalHash("#build?local=")).toEqual({ nextHash: "#build?local=" });
    expect(parseLocalHash("#local=")).toEqual({ nextHash: "#local=" });
    expect(parseLocalHash("#build")).toEqual({ nextHash: "#build" });
  });

  it("识别本机回环主机名（用于决定是否提示 hive open）", () => {
    expect(isLocalBrowserHost("localhost")).toBe(true);
    expect(isLocalBrowserHost("127.0.0.1")).toBe(true);
    expect(isLocalBrowserHost("::1")).toBe(true);
    expect(isLocalBrowserHost("[::1]")).toBe(true);
    expect(isLocalBrowserHost("hive.example.com")).toBe(false);
    expect(isLocalBrowserHost("10.0.0.8")).toBe(false);
  });

  it("剩余时间按量级描述，不到 1 小时提醒", () => {
    const now = Date.parse("2026-10-30T00:00:00Z");
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    expect(formatRemaining(null, now)).toBe("永久");
    expect(formatRemaining(at(-1), now)).toBe("已到期");
    expect(formatRemaining(at(30), now)).toBe("剩 30 分钟");
    expect(formatRemaining(at(90), now)).toBe("剩 1 小时 30 分");
    expect(formatRemaining(at(72 * 60), now)).toBe("剩 3 天");
    expect(expiresSoon(at(30), now)).toBe(true);
    expect(expiresSoon(at(120), now)).toBe(false);
    expect(expiresSoon(null, now)).toBe(false);
  });
  it("访客的权限以成员列表里自己那一行为准；那一行没带的项（老版本 Server）照旧用会话里的", () => {
    const session = {
      username: "bob",
      allowAgents: true,
      showTrace: true,
      showFiles: true,
      allowInvite: true,
    };
    const access = {
      kind: "guest" as const,
      sessionId: "00000000-0000-4000-8000-0000000000b1",
      expiresAt: null,
    };
    expect(liveGuestAccess(session, undefined)).toBe(session);
    // 一样的：不换对象（下游 useMemo 不白算）
    expect(liveGuestAccess(session, { ...access, showFiles: true })).toBe(session);
    expect(
      liveGuestAccess(session, {
        ...access,
        showTrace: false,
        allowInvite: false,
        allowAgents: false,
      }),
    ).toEqual({
      username: "bob",
      allowAgents: false,
      showTrace: false,
      showFiles: true,
      allowInvite: false,
    });
    // 0.9.6：只有 showFiles
    expect(liveGuestAccess(session, { ...access, showFiles: false })).toEqual({
      ...session,
      showFiles: false,
    });
  });
});

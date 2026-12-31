// @vitest-environment jsdom

import type { Participant, QuotaWindow } from "@superhive/protocol";
import { describe, expect, it } from "vitest";
import { quotaRows, reportsDiffer } from "./quota-services";

const at = "2026-12-20T00:00:00.000Z";
const now = Date.parse(at);
const week: QuotaWindow = {
  kind: "secondary",
  minutes: 10080,
  remaining: 43,
  resetsAt: "2026-12-23T21:14:41.000Z",
  at,
};
const five: QuotaWindow = { ...week, kind: "primary", minutes: 300, remaining: 83 };
const primaryWeek: QuotaWindow = { ...week, kind: "primary" };
const secondaryFive: QuotaWindow = { ...five, kind: "secondary" };

function agent(username: string, provider: string, quota: QuotaWindow[]): Participant {
  return {
    id: crypto.randomUUID(),
    roomId: "build",
    username,
    provider,
    quota,
    type: "agent",
    status: "online",
    joinedAt: at,
    lastSeenAt: at,
  };
}

function compare(provider: string, a: QuotaWindow[], b: QuotaWindow[]) {
  const groups = quotaRows([agent("Alpha", provider, a), agent("Bravo", provider, b)], now);
  expect(groups).toHaveLength(1);
  return reportsDiffer(groups[0]!.agents);
}

describe("reportsDiffer", () => {
  it.each<[string, QuotaWindow[], QuotaWindow[], boolean]>([
    ["相同周额度", [week], [week], false],
    ["周额度换位", [week], [primaryWeek], false],
    ["五小时额度换位", [five], [secondaryFive], false],
    ["两个周期互换位置", [five, week], [primaryWeek, secondaryFive], false],
    ["余量不同", [week], [{ ...week, remaining: 42 }], true],
    ["仅重置时间不同", [week], [{ ...week, resetsAt: "2026-12-23T22:14:41.000Z" }], true],
    ["仅状态不同", [week], [{ ...week, status: "warning" }], true],
    ["同位置、同读数但周期不同", [week], [{ ...week, minutes: 300 }], true],
    [
      "缺少时长的位置互换",
      [{ ...week, minutes: undefined }],
      [{ ...primaryWeek, minutes: undefined }],
      true,
    ],
    ["缺少周额度", [five, week], [five], true],
    ["同一组周期逆序上报", [five, week], [week, five], false],
  ])("Codex · %s", (_, a, b, expected) => {
    expect(compare("codex", a, b)).toBe(expected);
  });

  it("区分同周期的独立额度池", () => {
    expect(compare("agy", [{ ...week, pool: "gemini" }], [{ ...week, pool: "claude-gpt" }])).toBe(
      true,
    );
  });

  it.each(["claude", "codex"])("%s 同周期的独立模型不能换位", (provider) => {
    const opus: QuotaWindow = { ...week, kind: "opus" };
    const sonnet: QuotaWindow = { ...week, kind: "sonnet" };
    expect(compare(provider, [opus], [sonnet])).toBe(true);
  });

  it("仅对明确归属 Codex 的服务按时长比较", () => {
    expect(compare("openai-codex", [week], [primaryWeek])).toBe(false);
    expect(compare("openai", [week], [primaryWeek])).toBe(true);
    expect(compare("claude", [week], [primaryWeek])).toBe(true);
    expect(compare("grok", [week], [primaryWeek])).toBe(true);
  });

  it("明确来自 Codex 的 Bee、pi 和 CLI 可跨位置比较，保留每份原始报告", () => {
    const agents = [
      agent("Alpha", "codex", [week]),
      agent("Bravo", "bee", [{ ...primaryWeek, source: "codex" }]),
      agent("Charlie", "picli", [{ ...primaryWeek, source: "codex" }]),
    ];
    const original = structuredClone(agents);
    const groups = quotaRows(agents, now);
    expect(groups).toHaveLength(1);
    const service = groups[0]!;
    expect(service.key).toBe("codex");
    expect(service.agents).toHaveLength(3);
    expect(reportsDiffer(service.agents)).toBe(false);
    expect(agents).toEqual(original);
  });

  it.each(["bee", "picli"])("%s 不能按成员名或最近的模型推断上报来源", (provider) => {
    const agents = [week, primaryWeek].map((w, i) => ({
      ...agent("Codex" + i, provider, [w]),
      lastModel: { id: "openai-codex/gpt", at },
    }));
    const [group] = quotaRows(agents, now);
    expect(group!.key).toBe(provider);
    expect(reportsDiffer(group!.agents)).toBe(true);
    expect(
      compare(provider, [{ ...week, source: "claude" }], [{ ...primaryWeek, source: "claude" }]),
    ).toBe(true);
  });

  it.each([0, -1, 1.5, 525601])("无效时长 %s 不能代替位置", (minutes) => {
    expect(compare("codex", [{ ...week, minutes }], [{ ...primaryWeek, minutes }])).toBe(true);
  });

  it("离线成员收到服务端直查的实时 quota 时视为有效读数，仅有 lastQuota 时仍视为历史读数", () => {
    const directOffline: Participant = {
      ...agent("DirectOff", "agy", [{ ...five, pool: "gemini" }]),
      status: "offline",
      quotaRefresh: "ready",
    };
    const persistedOffline: Participant = {
      id: crypto.randomUUID(),
      roomId: "build",
      username: "PersistedOff",
      provider: "claude",
      lastQuota: [five],
      type: "agent",
      status: "offline",
      joinedAt: at,
      lastSeenAt: at,
    };
    const groups = quotaRows([directOffline, persistedOffline], now);
    const agyGroup = groups.find((g) => g.key === "agy")!;
    const claudeGroup = groups.find((g) => g.key === "claude")!;
    expect(agyGroup.agents[0]?.historical).toBe(false);
    expect(agyGroup.agents[0]?.current).toHaveLength(1);
    expect(agyGroup.agents[0]?.lowest?.remaining).toBe(83);
    expect(claudeGroup.agents[0]?.historical).toBe(true);
    expect(claudeGroup.agents[0]?.current).toHaveLength(0);
    expect(claudeGroup.agents[0]?.lowest).toBeUndefined();
  });
});

describe("quotaRows 最近使用排序", () => {
  const baseJoined = "2026-12-19T00:00:00.000Z";
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  function member(
    username: string,
    provider: string,
    extra: Partial<Participant> = {},
  ): Participant {
    return {
      id: crypto.randomUUID(),
      roomId: "build",
      username,
      provider,
      type: "agent",
      status: "online",
      joinedAt: baseJoined,
      lastSeenAt: baseJoined,
      ...extra,
    };
  }

  it("正在使用的 Codex 与 Antigravity 紧挨排顶部，离线未上报的 Claude 与 Copilot 沉底", () => {
    const groups = quotaRows(
      [
        member("rd-claude", "claude", { status: "offline", lastActiveAt: baseJoined }),
        member("rd-copilot", "copilot", { status: "offline", lastActiveAt: baseJoined }),
        member("Grok", "grok", {
          status: "online",
          lastActiveAt: iso(45),
          lastModel: { id: "grok-4.7", at: iso(45) },
          quotaRefresh: "ready",
        }),
        member("Codex", "codex", {
          status: "online",
          lastActiveAt: iso(5),
          quota: [{ ...week, remaining: 2, at: iso(2) }],
          quotaRefresh: "ready",
        }),
        member("rd-agy", "agy", {
          status: "busy",
          lastActiveAt: iso(1),
          quota: [
            { ...five, pool: "gemini", remaining: 51, at: iso(1) },
            { ...week, pool: "gemini", remaining: 80, at: iso(1) },
          ],
          quotaRefresh: "ready",
        }),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(["agy", "codex", "grok", "claude", "copilot"]);
  });

  it("重连更新 lastSeenAt 或新加入尚未干活，不会扰动最近使用顺序", () => {
    const groups = quotaRows(
      [
        member("rd-copilot", "copilot", {
          status: "online",
          // 刚加入但从未发消息或执行任务：Server 会把 lastActiveAt 初始化为 joinedAt
          joinedAt: iso(0),
          lastActiveAt: iso(0),
          lastSeenAt: iso(0),
        }),
        member("rd-claude", "claude", {
          status: "online",
          // 重连只刷新 lastSeenAt，lastActiveAt 仍停在更早的使用时间
          lastActiveAt: iso(30),
          lastSeenAt: iso(0),
        }),
        member("Codex", "codex", {
          status: "online",
          lastActiveAt: iso(10),
          lastSeenAt: iso(10),
          quota: [{ ...week, at: iso(10) }],
        }),
        member("rd-agy", "agy", {
          status: "online",
          lastActiveAt: iso(3),
          lastSeenAt: iso(8),
          quota: [{ ...five, pool: "gemini", at: iso(3) }],
        }),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(["agy", "codex", "claude", "copilot"]);
  });

  it("优先按真实使用时间排序，手动刷新旧服务不插队；缺省时兼容回落到额度上报时间", () => {
    const withUsage = quotaRows(
      [
        member("rd-agy", "agy", {
          lastActiveAt: iso(2),
          quota: [{ ...five, at: iso(2) }],
        }),
        member("Codex", "codex", {
          lastActiveAt: iso(6),
          quota: [{ ...week, at: iso(6) }],
        }),
        member("Grok", "grok", {
          // 40 分钟前用过，但刚刚手动点刷新拿到最新 quota.at，不应顶到正在用的服务前面
          lastActiveAt: iso(40),
          lastModel: { id: "grok-4.7", at: iso(40) },
          quota: [{ ...five, at: iso(0) }],
        }),
      ],
      now,
    );
    expect(withUsage.map((g) => g.key)).toEqual(["agy", "codex", "grok"]);

    // 兼容旧版 Server：无 lastActiveAt / lastModel 时回落到 quota / lastQuota 的 at
    const quotaOnly = quotaRows(
      [
        member("Codex", "codex", { quota: [{ ...week, at: iso(8) }] }),
        member("rd-agy", "agy", { quota: [{ ...five, at: iso(2) }] }),
        member("rd-claude", "claude", { status: "offline", lastQuota: [{ ...five, at: iso(1) }] }),
      ],
      now,
    );
    expect(quotaOnly.map((g) => g.key)).toEqual(["agy", "codex", "claude"]);
  });

  it("离线曾用与在线未用排在活跃服务后、完全离线未上报前；无活跃时间时回落默认顺序并兼容非法时间", () => {
    const tiered = quotaRows(
      [
        member("rd-gemini", "gemini", { status: "offline", lastActiveAt: baseJoined }),
        member("rd-copilot", "copilot", { status: "online", lastActiveAt: baseJoined }),
        member("rd-claude", "claude", {
          status: "offline",
          lastActiveAt: iso(20),
          lastModel: { id: "claude-opus", at: iso(20) },
        }),
        member("rd-agy", "agy", { status: "online", lastModel: { id: "gemini-3", at: iso(5) } }),
      ],
      now,
    );
    expect(tiered.map((g) => g.key)).toEqual(["agy", "claude", "copilot", "gemini"]);

    const fallback = quotaRows(
      [
        member("z-agent", "zeta", { status: "offline", lastActiveAt: "bad-date" }),
        member("a-agent", "alpha", { status: "offline" }),
        member("g-agent", "gemini", { status: "offline" }),
        member("agy-agent", "agy", { status: "offline" }),
        member("grok-agent", "grok", { status: "offline" }),
        member("cop-agent", "copilot", { status: "offline" }),
        member("cl-agent", "claude", { status: "offline" }),
        member("co-agent", "codex", { status: "offline" }),
      ],
      now,
    );
    expect(fallback.map((g) => g.key)).toEqual([
      "codex",
      "claude",
      "copilot",
      "grok",
      "agy",
      "gemini",
      "alpha",
      "zeta",
    ]);
  });

  it("同一服务组内有多个 Agent 时取最新活跃时间，成员列表仍按名称稳定排序", () => {
    const groups = quotaRows(
      [
        member("codex-a", "codex", { status: "offline", lastActiveAt: baseJoined }),
        member("codex-b", "codex", {
          status: "online",
          lastActiveAt: iso(10),
          quota: [{ ...week, at: iso(10) }],
        }),
        member("agy-z", "agy", { status: "offline", lastActiveAt: baseJoined }),
        member("agy-a", "agy", {
          status: "busy",
          lastActiveAt: iso(1),
          quota: [{ ...five, at: iso(1) }],
        }),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(["agy", "codex"]);
    expect(groups[0]!.agents.map((r) => r.agent.username)).toEqual(["agy-a", "agy-z"]);
    expect(groups[1]!.agents.map((r) => r.agent.username)).toEqual(["codex-a", "codex-b"]);
  });
});

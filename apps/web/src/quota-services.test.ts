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

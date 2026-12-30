import type { Participant } from "@superhive/protocol";
import { describe, expect, it } from "vitest";
import { customPersona, memberLatestMessageHint, offlineReconnectHint } from "./side-panel";

describe("member list subtitle", () => {
  it("hides the default persona that every agent shares", () => {
    expect(customPersona("通用协作 Agent")).toBeUndefined();
    expect(customPersona(undefined)).toBeUndefined();
    expect(customPersona(" 负责前端 ")).toBe("负责前端");
  });
});

describe("offlineReconnectHint", () => {
  const agent = {
    id: "p1",
    username: "rd-claude",
    type: "agent",
    status: "offline",
  } as Participant;
  const context = {
    isOwner: true,
    local: { enabled: true, agentsLoaded: true },
    localAgentNames: new Set(["rd-bee"]),
    isRemovedMember: () => false,
  };
  const hint =
    "到它那台电脑上，在 SuperHive 客户端的 设置 →「这台电脑」→「带到别处的 Agent」里点「重新上线」；只用命令行的，运行这条命令：\nnpx superhive agents start rd-claude";

  it("tells the owner how to bring back an agent connected with hive join", () => {
    expect(offlineReconnectHint(agent, context)).toBe(hint);
    // Server 没开本机 Agent（云上常见）：不是访客带的 Agent 都是 hive join 接进来的
    expect(
      offlineReconnectHint(agent, { ...context, local: { enabled: false, agentsLoaded: false } }),
    ).toBe(hint);
  });

  it("stays quiet for local agents, guests' agents, removed ones, non-owners and while loading", () => {
    expect(
      offlineReconnectHint(agent, { ...context, localAgentNames: new Set(["rd-claude"]) }),
    ).toBeUndefined();
    expect(offlineReconnectHint({ ...agent, access: {} } as Participant, context)).toBeUndefined();
    expect(
      offlineReconnectHint(agent, { ...context, isRemovedMember: () => true }),
    ).toBeUndefined();
    expect(offlineReconnectHint(agent, { ...context, isOwner: false })).toBeUndefined();
    expect(
      offlineReconnectHint(agent, { ...context, local: { enabled: true, agentsLoaded: false } }),
    ).toBeUndefined();
    expect(
      offlineReconnectHint(agent, {
        ...context,
        local: { enabled: undefined, agentsLoaded: false },
      }),
    ).toBeUndefined();
    expect(
      offlineReconnectHint({ ...agent, type: "human" } as Participant, context),
    ).toBeUndefined();
  });
});

describe("memberLatestMessageHint", () => {
  it("includes the latest seq when loaded and falls back to generic jump copy", () => {
    expect(memberLatestMessageHint(25879)).toBe("最近消息 #25879 · 点击跳过去");
    expect(memberLatestMessageHint(undefined)).toBe("点击跳到最近一条消息");
  });
});

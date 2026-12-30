// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { SidePanel, type AgentTaskSummary } from "./side-panel";
import type { LocalAgentsState } from "./local-agents";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const agent = (name: string): Participant =>
  ({
    id: `p-${name}`,
    roomId: "general",
    username: name,
    type: "agent",
    provider: "codex",
    status: "busy",
    joinedAt: "2026-12-24T00:00:00.000Z",
    lastSeenAt: "2026-12-24T00:00:00.000Z",
  }) as Participant;

function renderSidePanel(
  summaries: Record<string, AgentTaskSummary | undefined>,
  options?: { isAgentBusy?: (participant: Participant) => boolean },
) {
  const openAgentTask = vi.fn();
  const openAgentLatestMessage = vi.fn();
  const participants = Object.keys(summaries).map(agent);
  render(
    <SidePanel
      roomWorkspace={undefined}
      roomWorkspaceKnown={false}
      accessNow={Date.now()}
      agentDialogOpen={false}
      agentSettingsButton={() => null}
      agentTaskSummary={(name) => summaries[name]}
      isAgentBusy={options?.isAgentBusy}
      appendMention={vi.fn()}
      authToken="tok"
      base="http://127.0.0.1:8787"
      changeWhiteboardArchive={vi.fn(async () => undefined)}
      closeDockedPreview={vi.fn()}
      closeMobilePanel={vi.fn()}
      currentRoomId="general"
      dockedNewerNotice={undefined}
      dockedPreview={undefined}
      guest={undefined}
      isLeadAgent={() => false}
      isOwner
      loadWhiteboardHistory={vi.fn(async () => undefined)}
      local={
        {
          canManage: false,
          agents: [],
          enabled: false,
          agentsLoaded: false,
        } as unknown as LocalAgentsState
      }
      localAgentNames={new Set()}
      isRemovedMember={() => false}
      memberRecoveryActions={() => null}
      locateProgress={vi.fn()}
      membersCloseRef={{ current: null }}
      mobilePanel={undefined}
      offline={[]}
      online={participants}
      openAgentDialog={vi.fn()}
      openAgentTask={openAgentTask}
      latestAgentMessageSeq={() => undefined}
      openAgentLatestMessage={openAgentLatestMessage}
      openMemberMenu={vi.fn()}
      panelWidths={{ rooms: 260, members: 280, preview: 360 }}
      previewDocked={false}
      progressGroups={{ attention: [], blocked: [], doing: [], results: [] }}
      progressPage="summary"
      setProgressPage={vi.fn()}
      removeWhiteboardEntry={vi.fn()}
      resizePanel={vi.fn()}
      collapsePanel={vi.fn()}
      setDockedPreview={vi.fn()}
      openGuestAgentDialog={vi.fn()}
      setInviteDialogOpen={vi.fn()}
      setSidePanelTab={vi.fn()}
      sidePanelTab="members"
      viewerId="rd"
      whiteboard={new Map()}
      whiteboardEpochRef={{ current: 0 }}
    />,
  );
  return { openAgentTask, openAgentLatestMessage };
}

describe("SidePanel 按当前子会话隔离成员工作状态", () => {
  it("仅对当前会话有任务或允许回退的成员置顶并展示状态，其它子会话忙碌的成员不标蓝点也不置顶", () => {
    const now = new Date().toISOString();
    const { openAgentTask, openAgentLatestMessage } = renderSidePanel(
      {
        "agent-other-session": undefined,
        "agent-here": {
          count: 1,
          seq: 10,
          status: "执行中",
          preview: "本会话任务",
          runningSince: now,
        },
        "agent-waiting": {
          count: 1,
          seq: 12,
          attention: "等你回答",
          shortAttention: "待回答",
          preview: "请确认方案",
        },
      },
      { isAgentBusy: () => false },
    );

    const names = [...document.querySelectorAll("#side-panel-members .member-name")].map(
      (el) => el.textContent,
    );
    // 排序：当前会话待回答(0) → 当前会话执行中(1) → 仅在其它子会话忙的成员归为普通在线(2)
    expect(names).toEqual(["agent-waiting", "agent-here", "agent-other-session"]);
    expect(screen.getByRole("heading", { name: "当前任务 2" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "其他在线成员 1" })).toBeTruthy();

    const rowOf = (name: string) =>
      document.getElementById(`side-member-p-${name}`)!.querySelector(".member")!;
    // 仅在其它子会话忙的成员：房间级 status 虽为 busy，但不置顶、不亮蓝点、不显示「处理中」
    expect(rowOf("agent-other-session").classList.contains("has-task")).toBe(false);
    expect(rowOf("agent-other-session").querySelector(".status-dot.busy")).toBeNull();
    expect(rowOf("agent-other-session").querySelector(".member-brief")).toBeNull();

    // 当前会话等你回答（未在执行）：虽 participant.status 为 busy，也不应亮蓝点
    expect(rowOf("agent-waiting").querySelector(".status-dot.busy")).toBeNull();
    // 当前会话执行中：亮蓝点并计时
    expect(rowOf("agent-here").querySelector(".status-dot.busy")).toBeTruthy();
    expect(rowOf("agent-here").querySelector(".member-elapsed")).toBeTruthy();

    // 展开详情：展示当前会话状态与任务预览分列渲染
    fireEvent.click(screen.getByRole("button", { name: "显示详情" }));
    const works = [...document.querySelectorAll(".member-work")];
    expect(works).toHaveLength(2);
    expect(works[0]!.textContent).toContain("请确认方案");
    const spans = works[1]!.querySelectorAll("span");
    expect(spans).toHaveLength(2);
    expect(spans[0]!.textContent).toBe("执行中");
    expect(spans[1]!.textContent).toBe("本会话任务");

    // 点击当前会话在办成员跳任务；点击其它子会话忙的成员按空闲成员跳最近消息
    fireEvent.click(screen.getByText("agent-here"));
    expect(openAgentTask).toHaveBeenCalledWith("agent-here");
    fireEvent.click(screen.getByText("agent-other-session"));
    expect(openAgentLatestMessage).toHaveBeenCalledWith("agent-other-session");
  });

  it("旧版 Bridge 无调用记录且 isAgentBusy 允许回退时，仍展示蓝点与「处理中」并置顶", () => {
    renderSidePanel(
      { "agent-legacy": undefined },
      { isAgentBusy: (participant) => participant.status === "busy" },
    );
    expect(screen.getByRole("heading", { name: "当前任务 1" })).toBeTruthy();
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(document.querySelector("#side-member-p-agent-legacy .status-dot.busy")).toBeTruthy();
  });
});

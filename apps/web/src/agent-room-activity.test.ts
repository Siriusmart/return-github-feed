// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatMessage, Invocation, Participant, TraceStep } from "@superhive/protocol";
import { useRoomActivity } from "./agent-room-activity";
import { indexSceneMessages, roomScene, type RoomSceneData } from "./agent-room-state";

const stamp = "2026-12-01T01:00:00Z";
const agent: Participant = {
  id: "bee",
  username: "Bot",
  roomId: "build",
  type: "agent",
  status: "online",
  joinedAt: stamp,
  lastSeenAt: stamp,
};
const active: Invocation = {
  id: "work",
  roomId: "build",
  messageId: "start",
  agentId: agent.id,
  agentName: agent.username,
  requesterType: "human",
  requesterName: "Alice",
  status: "running",
  attempts: 1,
  createdAt: stamp,
  updatedAt: stamp,
};
const answer: ChatMessage = {
  roomId: "build",
  id: "answer",
  seq: 5,
  senderId: agent.id,
  senderName: agent.username,
  senderType: "agent",
  content: "delivery",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: stamp,
};
const finished: Invocation = { ...active, status: "completed", replyMessageId: answer.id };
type Data = RoomSceneData & {
  open?: string;
  openResultId?: string;
  activityScope?: string;
  traces?: Map<string, TraceStep[]>;
};
function room(jobs = [active], messages: ChatMessage[] = [], overrides: Partial<Data> = {}): Data {
  return {
    username: "Alice",
    roomId: "build",
    isOwner: true,
    participants: [agent],
    messages,
    invocations: new Map(jobs.map((job) => [job.id, job])),
    tasks: new Map(),
    busyElsewhere: new Set(),
    pendingApprovals: new Set(),
    ...overrides,
  };
}
function mount(initialProps = room()) {
  return renderHook(
    (props: Data) => {
      const index = indexSceneMessages(props);
      return useRoomActivity(
        props,
        index,
        props.open,
        roomScene(props, index).details,
        props.openResultId,
      );
    },
    { initialProps },
  );
}
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe("工作室新进展和未看结果", () => {
  it("打开房间不报历史，亲眼见过的在办任务完成后才显示，收起后不再出现", () => {
    const { result, rerender } = mount(room([finished], [answer]));
    expect(result.current.completed).toHaveLength(0);
    rerender(room());
    rerender(room([finished]));
    expect(result.current.completed).toHaveLength(0);
    rerender(room([finished], [answer]));
    expect(result.current.completed[0]?.output).toBe(answer);
    act(() => result.current.acknowledge(result.current.completed[0]!));
    rerender(room([finished], [answer]));
    expect(result.current.completed).toHaveLength(0);
  });

  it("同一成员的两轮结果各自保留，只认交付的回复，不把最新一句当作另一轮的输出", () => {
    const next = { ...active, id: "next", messageId: "other" };
    const other = { ...answer, id: "other-output", seq: 6 };
    const done: Invocation = { ...next, status: "completed", replyMessageId: other.id };
    const { result, rerender } = mount(room([active, next]));
    rerender(room([finished, next], [answer, other], { open: agent.id }));
    expect(result.current.completed.map((item) => item.output.id)).toEqual([answer.id]);
    rerender(room([finished, done], [answer, other]));
    expect(result.current.completed.map((item) => item.output.id)).toEqual([other.id, answer.id]);
    act(() => result.current.acknowledge(result.current.completed[1]!));
    expect(result.current.completed.map((item) => item.output.id)).toEqual([other.id]);
    rerender(room([finished, done], [answer, other], { open: agent.id }));
    expect(result.current.completed).toHaveLength(0);
  });

  const batched = { ...active, id: "batch", messageId: "extra" };
  const batchDone = { ...batched, status: "completed" as const, replyMessageId: answer.id };

  it("合批回复只展示一次，两个终态先到、正文晚到，查看一次全部消除", () => {
    const { result, rerender } = mount(room([active, batched]));
    rerender(room([finished, batchDone]));
    expect(result.current.completed).toHaveLength(0);
    const done = room([finished, batchDone], [answer]);
    rerender(done);
    expect(result.current.completed.map((item) => item.output)).toEqual([answer]);
    act(() => result.current.acknowledge(result.current.completed[0]!));
    rerender(done);
    expect(result.current.completed).toHaveLength(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("合批另一条终态更晚到达且排序更靠前，不顶替正在看的结果", () => {
    const { result, rerender } = mount(room([batched, active]));
    rerender(room([batched, finished], [answer]));
    const selected = result.current.completed[0]!;
    rerender(room([batchDone, finished], [answer], { openResultId: selected.task.id }));
    expect(result.current.completed.map((item) => item.task.id)).toEqual([finished.id]);
    act(() => result.current.acknowledge(selected));
    rerender(room([batchDone, finished], [answer]));
    expect(result.current.completed).toHaveLength(0);
  });

  it.each(["close", "jump", "live"])("已看过的合批回复不因迟到的终态重报（%s）", (way) => {
    const view = mount(room([active, batched]));
    const partial = room([finished, batched], [answer]);
    view.rerender(way === "live" ? { ...partial, open: agent.id } : partial);
    if (way === "close")
      act(() => view.result.current.acknowledge(view.result.current.completed[0]!));
    if (way === "jump") view.rerender({ ...partial, openResultId: finished.id });
    view.unmount();
    const resume = mount(room([batchDone], [answer]));
    expect(resume.result.current.completed).toHaveLength(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("没有声明交付的静默终态不再跟踪，已明确回复 ID 的另一轮仍能等到正文", () => {
    const { result, rerender } = mount(room([active, batched]));
    const silent = { ...finished, replyMessageId: undefined };
    rerender(room([silent, batchDone]));
    expect(JSON.stringify(sessionStorage)).not.toContain(active.id);
    rerender(room([silent, batchDone], [answer]));
    expect(result.current.completed.map((item) => item.task.id)).toEqual([batchDone.id]);
  });

  it("只在本窗口按来源、会话和用户记住标识，重进不丢，也不保存内容", () => {
    const first = mount();
    first.rerender(room([finished], [answer]));
    first.unmount();
    expect(JSON.stringify(sessionStorage)).not.toContain(answer.content);
    for (const other of [
      { username: "Bill" },
      { activityScope: "remote" },
      { sessionId: "other" },
    ]) {
      const view = mount(room([finished], [answer], other));
      expect(view.result.current.completed).toHaveLength(0);
      view.unmount();
    }
    const { result } = mount(
      room([finished], [answer], { participants: [{ ...agent, status: "offline" }] }),
    );
    expect(result.current.completed[0]?.output).toBe(answer);
  });

  it("结果打开期间仍可读，直接跳原文离开时只消除已查看的那一轮", () => {
    const other = { ...answer, id: "next-output", seq: 6 };
    const done = { ...finished, id: "next", replyMessageId: other.id };
    const view = mount(room([active, { ...active, id: "next" }]));
    const now = room([finished, done], [answer, other], {
      participants: [{ ...agent, status: "offline" }],
    });
    view.rerender(now);
    view.rerender({ ...now, openResultId: finished.id });
    expect(view.result.current.completed.map((seat) => seat.output.id)).toEqual([
      other.id,
      answer.id,
    ]);
    view.unmount();
    const resume = mount(now);
    expect(resume.result.current.completed.map((seat) => seat.output.id)).toEqual([other.id]);
  });

  it("离线事件先到，之后仍收到这一轮的完成消息", () => {
    const { result, rerender } = mount();
    const participants: Participant[] = [{ ...agent, status: "offline" }];
    rerender(room([active], [], { participants }));
    expect(result.current.badges.size).toBe(0);
    rerender(room([finished], [answer], { participants }));
    expect(result.current.completed[0]?.output).toBe(answer);
  });

  it.each([
    room([finished], [{ ...answer, deletedAt: stamp }]),
    room([finished], [{ ...answer, withdrawn: { at: stamp, reason: "cancelled" } }]),
    room([finished], [{ ...answer, sessionId: "sub" }]),
    room([finished], [{ ...answer, senderId: "another" }]),
    room([finished], [{ ...answer, kind: "progress" }]),
    room([{ ...finished, replyMessageId: undefined }], [answer]),
    room([finished], [answer], { participants: [{ ...agent, hidden: true }] }),
    room([finished], [answer], { participants: [{ ...agent, id: "new" }] }),
    room([{ ...finished, messageRecalled: true }], [answer]),
    room([{ ...finished, attempts: 2 }], [answer]),
  ])("不保留已撤回、跨话题、隐藏、同名重建或重试的旧输出（%#）", (changed) => {
    const { result, rerender } = mount();
    rerender(room([finished], [answer]));
    expect(result.current.completed).toHaveLength(1);
    rerender(changed);
    expect(result.current.completed).toHaveLength(0);
  });

  it("普通心跳不点亮，进展和新发言在查看后清除，撤回不重报旧消息", () => {
    const { result, rerender } = mount(room([active], [answer]));
    const cue = () => result.current.badges.get(agent.id);
    expect(cue()).toBeUndefined();
    rerender(room([{ ...active, updatedAt: "2026-12-02T01:00:00Z" }], [answer]));
    expect(cue()).toBeUndefined();
    const progress = { ...answer, id: "update", seq: 6, kind: "progress" as const };
    rerender(room([active], [answer, progress]));
    expect(cue()).toBe("progress");
    const newer = { ...answer, id: "new", seq: 7 };
    rerender(room([active], [answer, progress, newer]));
    expect(cue()).toBe("output");
    rerender(room([active], [answer, progress, newer], { open: agent.id }));
    rerender(room([active], [answer]));
    expect(cue()).toBeUndefined();
    rerender(room([{ ...active, progress: "checking" }], [answer]));
    expect(cue()).toBe("progress");
  });

  it("权限撤销时不再提示仅执行过程带来的更新", () => {
    const { result, rerender } = mount();
    const step: TraceStep = { id: "step", kind: "tool", startedAt: stamp };
    rerender(room([active], [], { traces: new Map([[active.id, [step]]]) }));
    expect(result.current.badges.get(agent.id)).toBe("progress");
    rerender(room());
    expect(result.current.badges.has(agent.id)).toBe(false);
  });
});

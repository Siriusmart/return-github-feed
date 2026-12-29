// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, Participant, TraceStep } from "@superhive/protocol";
import { useRoomActivity, useVisibleOutput, type ActivityHistory } from "./agent-room-activity";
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
  visibleOutputId?: string;
  activityScope?: string;
  activityHistory?: ActivityHistory;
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
        props.visibleOutputId,
      );
    },
    { initialProps },
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("工作室新进展和未看结果", () => {
  it("运行面板停在过程区，上一条可见不能代替最后一条；关闭后结果仍留在房间", () => {
    const earlier = { ...answer, id: "earlier", seq: 4 };
    const panel = { open: agent.id, visibleOutputId: earlier.id };
    const view = mount(room([active], [earlier], panel));
    view.rerender(room([active], [earlier, answer], panel));
    expect(view.result.current.badges.get(agent.id)).toBe("output");
    view.rerender(room([finished], [earlier, answer], panel));
    view.rerender(room([finished], [earlier, answer]));
    expect(view.result.current.completed[0]?.output.id).toBe(answer.id);
    view.rerender(
      room([finished], [earlier, answer], { open: agent.id, visibleOutputId: answer.id }),
    );
    expect(view.result.current.completed).toHaveLength(0);
  });

  it("从待查看列表打开结果但正文未露出，关闭、切视图都不算已读", () => {
    const view = mount();
    const done = room([finished], [answer]);
    view.rerender({ ...done, openResultId: finished.id });
    view.rerender(done);
    expect(view.result.current.completed).toHaveLength(1);
    view.rerender({ ...done, openResultId: finished.id, visibleOutputId: "another" });
    view.unmount();
    const again = mount(done);
    expect(again.result.current.completed).toHaveLength(1);
    again.rerender({ ...done, openResultId: finished.id, visibleOutputId: answer.id });
    again.rerender(done);
    expect(again.result.current.completed).toHaveLength(0);
  });

  it("不移动阅读位置，滚回正文后只在前台露出一半才确认", () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const mark = vi.fn();
    const body = document.createElement("div");
    const text = document.createElement("div");
    text.dataset.officeReply = "true";
    document.body.append(body);
    body.append(text);
    body.scrollTop = 820;
    const rect = (top: number, height: number) => new DOMRect(0, top, 300, height);
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rect(100, 130));
    const reply = vi.spyOn(text, "getBoundingClientRect").mockReturnValue(rect(-680, 28));
    const view = renderHook(() => useVisibleOutput({ current: body }, answer.id, mark));
    try {
      const scroll = () => body.dispatchEvent(new Event("scroll"));
      scroll();
      expect(mark).not.toHaveBeenCalled();
      expect(body.scrollTop).toBe(820);
      reply.mockReturnValue(rect(85, 28));
      scroll();
      expect(mark).not.toHaveBeenCalled();
      visibility.mockReturnValue("hidden");
      reply.mockReturnValue(rect(86, 28));
      scroll();
      expect(mark).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      scroll();
      expect(mark).toHaveBeenCalledExactlyOnceWith(answer.id);
    } finally {
      view.unmount();
      body.remove();
    }
  });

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
    rerender(
      room([finished, done], [answer, other], { open: agent.id, visibleOutputId: other.id }),
    );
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
    view.rerender(
      way === "live" ? { ...partial, open: agent.id, visibleOutputId: answer.id } : partial,
    );
    if (way === "close")
      act(() => view.result.current.acknowledge(view.result.current.completed[0]!));
    if (way === "jump")
      view.rerender({ ...partial, openResultId: finished.id, visibleOutputId: answer.id });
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
    view.rerender({ ...now, openResultId: finished.id, visibleOutputId: answer.id });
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
    rerender(
      room([active], [answer, progress, newer], { open: agent.id, visibleOutputId: newer.id }),
    );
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

describe("3D 未读结果的单条历史补载", () => {
  const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const person = { ...agent, id: uuid(1) };
  const job = { ...active, agentId: person.id };
  const old = { ...answer, id: uuid(2), senderId: person.id, traceId: uuid(3) };
  const history = { base: "/source", authToken: "test-only", ready: true, epoch: 1 };
  const done = { ...finished, agentId: person.id, replyMessageId: old.id };
  const stored = (
    invocations: Invocation[] = [done],
    messages: ChatMessage[] = [],
    overrides: Partial<Data> = {},
  ) =>
    room(invocations, messages, { participants: [person], activityHistory: history, ...overrides });
  const response = (message: ChatMessage = old) =>
    new Response(JSON.stringify({ messages: [message], latestSeq: 125 }));
  function previous() {
    const view = mount(stored([job]));
    view.rerender(stored([done], [old]));
    expect(view.result.current.completed).toHaveLength(1);
    view.unmount();
  }
  const mock = () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  };
  it.each([99, 100, 120])(
    "同窗刷新，后续 %i 条后只读缺失的交付消息，原会话不补页",
    async (count) => {
      const fetcher = mock().mockResolvedValueOnce(response());
      previous();
      const messages = [
        old,
        ...Array.from({ length: count }, (_, i) => ({
          ...old,
          id: uuid(i + 10),
          seq: i + 6,
          content: "later",
        })),
      ].slice(-100);
      const view = mount(stored([], [], { activityHistory: { ...history, ready: false } }));
      expect(fetcher).not.toHaveBeenCalled();
      const snapshot = stored([done], messages);
      view.rerender(snapshot);
      await waitFor(() =>
        expect(view.result.current.completed.map((s) => s.output)).toEqual([old]),
      );
      expect(fetcher).toHaveBeenCalledTimes(count < 100 ? 0 : 1);
      if (count >= 100)
        expect(fetcher).toHaveBeenCalledWith(
          "/source/api/rooms/build/messages?messageId=" + old.id + "&limit=1",
          expect.objectContaining({
            cache: "no-store",
            headers: { Authorization: "Bearer test-only" },
          }),
        );
      expect(snapshot.messages).toHaveLength(100);
      expect(JSON.stringify(sessionStorage)).not.toContain(old.content);
      expect(JSON.stringify(sessionStorage)).not.toContain(history.authToken);
      act(() => view.result.current.acknowledge(view.result.current.completed[0]!));
      view.unmount();
      const again = mount(snapshot);
      expect(again.result.current.completed).toHaveLength(0);
      expect(fetcher).toHaveBeenCalledTimes(count < 100 ? 0 : 1);
    },
  );

  it("只补当前窗口观察到的合批任务，同一回复去重，失败等手动重试", async () => {
    const fetcher = mock()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response());
    const view = mount(stored([job, { ...job, id: "second" }]));
    const snapshot = stored([
      done,
      { ...done, id: "second" },
      { ...done, id: "history", replyMessageId: uuid(9) },
    ]);
    view.rerender(snapshot);
    await waitFor(() => expect(view.result.current.restoreFailed).toBe(true));
    view.rerender({ ...snapshot });
    expect(fetcher).toHaveBeenCalledTimes(1);
    act(() => view.result.current.retryRestore());
    await waitFor(() => expect(view.result.current.completed).toHaveLength(1));
    expect(view.result.current.restoreFailed).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("合批第一条从历史恢复并看过后，晚到的合批终态不再请求、也不重报", async () => {
    const fetcher = mock().mockResolvedValueOnce(response());
    const next = { ...job, id: "second" };
    const first = mount(stored([job, next]));
    first.rerender(stored([done, next], [old]));
    first.unmount();
    const view = mount(stored([done, next]));
    await waitFor(() => expect(view.result.current.completed).toHaveLength(1));
    act(() => view.result.current.acknowledge(view.result.current.completed[0]!));
    view.rerender(stored([done, { ...done, id: next.id }]));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(view.result.current.completed).toHaveLength(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("下一批拒绝访问时销毁此前已读取的结果，不继续恢复更多请求", async () => {
    const jobs = Array.from({ length: 10 }, (_, i) => ({ ...job, id: "job-" + i }));
    const runs = jobs.map((j, i) => ({ ...done, id: j.id, replyMessageId: uuid(i + 10) }));
    const fetcher = mock();
    for (let i = 0; i < 4; i++)
      fetcher.mockResolvedValueOnce(response({ ...old, id: uuid(i + 10) }));
    let denied!: (r: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          denied = resolve;
        }),
    );
    fetcher.mockImplementation(async () => new Promise<Response>(() => {}));
    const view = mount(stored(jobs));
    view.rerender(stored(runs));
    await waitFor(() => expect(view.result.current.completed).toHaveLength(4));
    await act(async () => denied(new Response(null, { status: 403 })));
    expect(view.result.current.restoreFailed).toBe(true);
    expect(view.result.current.completed).toHaveLength(0);
    expect(fetcher).toHaveBeenCalledTimes(8);
    expect(fetcher.mock.calls.every((call) => call[1]?.signal?.aborted)).toBe(true);
  });

  it.each(["room", "session", "recalled", "deleted", "agent", "readiness"])(
    "换房、切话题或撤回后，迟到响应不起效（%s）",
    async (kind) => {
      previous();
      let complete!: (r: Response) => void;
      const fetcher = mock().mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const view = mount(stored());
      expect(view.result.current.restoring).toBe(true);
      const variants = {
        room: stored([], [], { roomId: "other" }),
        session: stored([], [], { sessionId: uuid(5) }),
        recalled: stored([{ ...done, messageRecalled: true }]),
        deleted: stored([done], [{ ...old, deletedAt: stamp }]),
        agent: stored([done], [], { participants: [{ ...person, hidden: true }] }),
        readiness: stored([], [], { activityHistory: { ...history, ready: false } }),
      };
      view.rerender(variants[kind as keyof typeof variants]);
      expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true);
      await act(async () => complete(response()));
      expect(view.result.current.completed).toHaveLength(0);
      expect(view.result.current.restoreFailed).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it.each([401, 403])("更新身份后拒绝访问 %i，立即丢弃已恢复的正文", async (status) => {
    previous();
    const fetcher = mock()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response(null, { status }));
    const view = mount(stored());
    await waitFor(() => expect(view.result.current.completed).toHaveLength(1));
    const denied = stored([done], [], {
      isOwner: false,
      activityHistory: { ...history, authToken: "new-viewer" },
    });
    view.rerender(denied);
    expect(view.result.current.completed).toHaveLength(0);
    await waitFor(() => expect(view.result.current.restoreFailed).toBe(true));
    view.rerender(denied);
    expect(view.result.current.completed).toHaveLength(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    undefined,
    { ...old, id: uuid(9) },
    { ...old, senderId: uuid(8) },
    { ...old, deletedAt: stamp },
    { ...old, roomId: "other" },
    { ...old, sessionId: uuid(7) },
  ])("清理、错误的 ID、作者、房间或话题都不展示（%#）", async (message) => {
    previous();
    const fetcher = mock()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(message ? response(message) : new Response(null, { status: 404 }));
    const view = mount(stored());
    await waitFor(() => expect(view.result.current.completed).toHaveLength(1));
    view.rerender(stored([done], [], { activityHistory: { ...history, epoch: 2 } }));
    expect(view.result.current.completed).toHaveLength(0);
    await waitFor(() => expect(view.result.current.restoring).toBe(false));
    expect(view.result.current.completed).toHaveLength(0);
    expect(view.result.current.restoreFailed).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "先离线 %s，终态先到、补载暂时 404、推送晚到时仍保留这一轮结果",
    async (offline) => {
      const fetcher = mock().mockResolvedValueOnce(new Response(null, { status: 404 }));
      const view = mount(stored([job]));
      if (offline)
        view.rerender(stored([job], [], { participants: [{ ...person, status: "offline" }] }));
      view.rerender(stored([done]));
      await waitFor(() => expect(view.result.current.restoring).toBe(false));
      expect(view.result.current.completed).toHaveLength(0);
      view.rerender(stored([done], [old]));
      expect(view.result.current.completed.map((s) => s.output)).toEqual([old]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("同一批最多四个请求，新消息先到时采用时间线的最新正文", async () => {
    const jobs = Array.from({ length: 5 }, (_, i) => ({ ...job, id: "job-" + i }));
    const items = jobs.map((_, i) => ({ ...old, id: uuid(i + 10), seq: 21 + i }));
    const runs = jobs.map((j, i) => ({ ...done, id: j.id, replyMessageId: items[i]!.id }));
    const fetcher = mock().mockImplementation(async () => new Promise<Response>(() => {}));
    const view = mount(stored(jobs));
    view.rerender(stored(runs));
    expect(fetcher).toHaveBeenCalledTimes(4);
    view.rerender(stored(runs, items));
    expect(view.result.current.completed.map((s) => s.output.seq)).toEqual([25, 24, 23, 22, 21]);
    expect(view.result.current.restoring).toBe(false);
    expect(fetcher.mock.calls.every((call) => call[1]?.signal?.aborted)).toBe(true);
  });
});

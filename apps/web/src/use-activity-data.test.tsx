// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation, MetaResponse } from "@superhive/protocol";
import { useActivityData } from "./use-activity-data";
import { useAttention } from "./attention-alerts";
import type { ReadStateApi } from "./read-state";
import type { GlobalEvents } from "./use-room-connection";

const at = "2026-12-19T06:00:00.000Z";
const interrupted = {
  id: "child",
  roomId: "qbar",
  messageId: "delegation",
  agentName: "worker",
  requesterType: "agent",
  requesterName: "planner",
  parentInvocationId: "parent",
  continuation: "delivered",
  status: "timed_out",
  detailText: { key: "bridge.crashedMidTurn" },
  attempts: 1,
  updatedAt: at,
} as Invocation;
const retry = { ...interrupted, attempts: 2, updatedAt: "2026-12-19T06:00:02.000Z" };
const other = { ...interrupted, id: "other", messageId: "other-message", agentName: "other" };

function mount() {
  const requests = vi.fn<() => Promise<Response>>();
  vi.stubGlobal("fetch", requests);
  const attentionRef = { current: undefined as ReturnType<typeof useAttention> | undefined };
  const globalEventsRef = { current: {} as GlobalEvents };
  const meta = {} as MetaResponse;
  const readState = { readSeqs: {} } as ReadStateApi;
  const { result, unmount } = renderHook(() => {
    const data = useActivityData({
      base: "",
      meta,
      authToken: "test",
      username: "rd",
      currentRoomId: "build",
      readState,
      attentionRef,
      globalEventsRef,
    });
    const attention = useAttention({
      username: "rd",
      isOwner: true,
      currentRoomId: "build",
      activeInvocations: data.activeInvocations,
      preferences: { delivery: "page", sound: false },
      roomName: (id) => id,
      onOpen: vi.fn(),
    });
    attentionRef.current = attention;
    return { ...data, ...attention };
  });
  return {
    result,
    unmount,
    removeRoom(roomId: string) {
      // 移出房间时会补查任务和定时任务，两次查询都可能暂时失败。
      requests.mockResolvedValueOnce(new Response(null, { status: 503 }));
      requests.mockResolvedValueOnce(new Response(null, { status: 503 }));
      act(() => globalEventsRef.current.onRoomDeleted(roomId));
    },
    // 先发起请求，主动决定何时返回，与 WebSocket 推送交错。
    request(...invocations: Invocation[]) {
      let release!: (status: number) => void;
      requests.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          const payload = {
            invocations,
            messages: invocations.map((item) => ({
              id: item.messageId,
              roomId: item.roomId,
              sessionId: item.sessionId,
            })),
            onlineInvocationIds: invocations.map((item) => item.id),
          };
          release = (status) => resolve(Response.json(payload, { status }));
        }),
      );
      const pending = result.current.refreshTasks();
      return (status = 200) =>
        act(async () => {
          release(status);
          if (status === 200) await pending;
          else await expect(pending).rejects.toThrow(String(status));
        });
    },
    push(invocation: Invocation) {
      act(() => {
        attentionRef.current!.observe(invocation);
        globalEventsRef.current.onInvocation(invocation);
      });
    },
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("迟到的提及不能覆盖新查询，也不能在删除后补查失败时恢复已删正文", async () => {
  const { result } = mount();
  const request = (...ids: string[]) => {
    let release!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((done) => {
        release = done;
      }),
    );
    const pending = result.current.refreshMentions();
    return (status = 200) =>
      act(async () => {
        release(
          Response.json(
            {
              messages: ids.map((id) => ({
                id,
                roomId: "qbar",
                sessionId: id,
                seq: 2,
                content: id,
              })),
            },
            { status },
          ),
        );
        if (status === 200) await pending;
        else await expect(pending).rejects.toThrow(String(status));
      });
  };
  const texts = () => result.current.mentionMessages.map((message) => message.content);
  await request("A", "B")();
  const older = request("A", "B");
  await request("B")();
  await older();
  expect(texts()).toEqual(["B"]);
  expect(result.current.unreadMentionCount).toBe(1);
  await request("B", "C")();
  const beforeDeletion = request("B", "C");
  act(() => result.current.dropSessionActivity(new Set(["B"])));
  expect(texts()).toEqual(["C"]);
  await request()(503);
  await beforeDeletion();
  expect(texts()).toEqual(["C"]);
  expect(result.current.unreadMentionCount).toBe(1);
  const successful = request("C", "D");
  await request()(503);
  await successful();
  expect(texts()).toEqual(["C", "D"]);
});

describe("跨房间任务重连", () => {
  it("查询期间删除子话题，补查失败后仍保留同房间其它话题的任务和原文", async () => {
    const { request, result } = mount();
    const removed = { ...interrupted, sessionId: "A" };
    const kept = { ...other, sessionId: "B" };
    await request(removed)();
    const pending = request(removed, kept);
    act(() => result.current.dropSessionActivity(new Set(["A"])));
    expect(result.current.activeInvocations.size).toBe(0);
    expect(result.current.invocationMessages.size).toBe(0);
    await request()(503);
    await pending();
    expect([...result.current.activeInvocations.keys()]).toEqual([other.id]);
    expect([...result.current.invocationMessages.keys()]).toEqual([other.messageId]);
    expect([...result.current.onlineInvocationIds]).toEqual([other.id]);
  });

  it.each(["新中断", "已忽略"])("后发查询失败时仍应用重连成功的列表（%s）", async (kind) => {
    const { request, result, push } = mount();
    const added = kind === "新中断";
    if (!added) await request(interrupted)();
    const first = added ? request(interrupted) : request();
    push({ ...other, status: "running" });
    await request()(503);
    await first();
    expect(result.current.activeInvocations.get(other.id)?.status).toBe("running");
    expect(result.current.activeInvocations.has(interrupted.id)).toBe(added);
    expect(result.current.toasts.map((item) => item.invocation.id)).toEqual(
      added ? [interrupted.id] : [],
    );
    expect(result.current.onlineInvocationIds.has(interrupted.id)).toBe(added);
    expect(result.current.invocationMessages.has(interrupted.messageId)).toBe(added);
  });

  it("连续慢查询按发起顺序返回时，每份成功列表立即生效", async () => {
    const { request, result } = mount();
    let current = request(interrupted);
    for (let attempts = 1; attempts <= 6; attempts++) {
      const next = request({ ...interrupted, attempts: attempts + 1 });
      await current();
      expect(result.current.activeInvocations.get(interrupted.id)?.attempts).toBe(attempts);
      expect(result.current.toasts).toHaveLength(1);
      current = next;
    }
    await current(503);
    expect(result.current.activeInvocations.get(interrupted.id)?.attempts).toBe(6);
  });

  it("部分查询先成功时保留其余查询期间的实时更新，已被取代的响应不能回滚", async () => {
    const { request, result, push } = mount();
    const oldest = request(other);
    const first = request(interrupted);
    const last = request(interrupted);
    push({ ...interrupted, resolution: { kind: "dismissed", at } });
    push(other);
    for (const finish of [first, oldest, last]) {
      await finish();
      expect([...result.current.activeInvocations.keys()]).toEqual([other.id]);
      expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([other.id]);
      expect([...result.current.invocationMessages.keys()]).toEqual([interrupted.messageId]);
    }
  });

  it("查询期间移出房间，补查失败也只恢复其他房间的任务和原消息", async () => {
    const { request, result, push, removeRoom } = mount();
    const load = request(interrupted, { ...other, roomId: "build" });
    push(retry);
    removeRoom(interrupted.roomId);
    await load();
    expect([...result.current.activeInvocations.keys()]).toEqual([other.id]);
    expect([...result.current.invocationMessages.keys()]).toEqual([other.messageId]);
    expect([...result.current.onlineInvocationIds]).toEqual([other.id]);
    expect(
      result.current.toasts.some((item) => item.invocation.roomId === interrupted.roomId),
    ).toBe(false);
  });

  it("较早的列表最后到，不覆盖新列表、原消息、在线状态和通知", async () => {
    const { request, result } = mount();
    const old = request(other);
    await request(interrupted)();
    await old();
    expect([...result.current.activeInvocations.keys()]).toEqual([interrupted.id]);
    expect([...result.current.invocationMessages.keys()]).toEqual([interrupted.messageId]);
    expect([...result.current.onlineInvocationIds]).toEqual([interrupted.id]);
    expect(result.current.toasts.map((item) => item.invocation.id)).toEqual([interrupted.id]);
  });

  it("请求期间新中断和快照里其他房间的任务都保留，后续完整快照可正常移除", async () => {
    const { request, result, push } = mount();
    const old = request(other);
    push(interrupted);
    await old();
    expect(result.current.activeInvocations.size).toBe(2);
    expect(result.current.toasts).toHaveLength(2);
    await request()();
    expect(result.current.activeInvocations.size).toBe(0);
    expect(result.current.toasts).toHaveLength(0);
  });

  it.each([
    ["忽略", { ...interrupted, resolution: { kind: "dismissed", at } }, undefined],
    ["继续", { ...retry, status: "running" }, "running"],
    ["停止", { ...interrupted, status: "cancelled" }, undefined],
  ] as const)("推送已%s，迟到的旧快照不能恢复上一条提醒", async (_, updated, expected) => {
    const { request, result, push } = mount();
    await request(interrupted)();
    const old = request(interrupted);
    push(updated);
    await old();
    expect(result.current.toasts).toHaveLength(0);
    expect(result.current.activeInvocations.get(interrupted.id)?.status).toBe(expected);
  });

  it("新一轮中断点 × 后再到第一轮列表，刷新也不会重新显示", async () => {
    const { request, result, push, unmount } = mount();
    await request(interrupted)();
    const old = request(interrupted);
    push({ ...retry, status: "running" });
    push(retry);
    act(() => result.current.dismissToast(result.current.toasts[0]!.id));
    await old();
    expect(result.current.toasts).toHaveLength(0);
    expect(result.current.activeInvocations.get(interrupted.id)?.attempts).toBe(2);
    unmount();
    const next = mount();
    await next.request(retry)();
    expect(next.result.current.toasts).toHaveLength(0);
  });

  it("列表里是更新的轮次或同轮更新的状态时，不用更早的推送倒退它", async () => {
    const { request, result, push } = mount();
    const newer = request(
      { ...retry, status: "running" },
      { ...other, status: "running", updatedAt: retry.updatedAt },
    );
    push(interrupted);
    push(other);
    await newer();
    expect(result.current.toasts).toHaveLength(0);
    expect([...result.current.activeInvocations.values()].map((item) => item.status)).toEqual([
      "running",
      "running",
    ]);
  });
});

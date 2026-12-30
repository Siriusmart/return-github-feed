// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatMessage, Invocation, Todo } from "@superhive/protocol";
import { useRoomData } from "./use-room-data";

function todo(roomId: string): Todo {
  const now = "2026-11-26T00:00:00.000Z";
  return {
    id: `${roomId}-todo`,
    roomId,
    title: `${roomId} work`,
    notes: "",
    creatorId: "owner",
    creatorName: "owner",
    creatorType: "human",
    assigneeId: null,
    assigneeName: null,
    sourceMessageId: null,
    sourceMessageSeq: null,
    completed: false,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

it("删除子话题后恢复缓存、补拉旧消息和任务都不重新显示它，主对话和其它子话题保留", () => {
  const { result } = renderHook(() =>
    useRoomData({ base: "http://localhost", authToken: "owner", currentRoomId: "general" }),
  );
  const messages = [
    { id: "main" },
    { id: "a", sessionId: "a" },
    { id: "b", sessionId: "b" },
  ] as ChatMessage[];
  const runs = new Map(
    messages.map((m) => [m.id, { id: m.id, sessionId: m.sessionId } as Invocation]),
  );
  const scroll = { scrollTop: 50, nearBottom: false, visibleLimit: 30 };
  const load = () => {
    result.current.setMessages(messages);
    result.current.setInvocations(runs);
    result.current.setMessagesLoaded(true);
  };
  act(load);
  act(() => {
    result.current.activateRoom("other", scroll);
  });
  act(() => result.current.dropSessions(new Set(["a"])));
  act(() => {
    expect(result.current.activateRoom("general", undefined)).toEqual(scroll);
  });
  const check = () => {
    expect(result.current.messages.map((m) => m.id)).toEqual(["main", "b"]);
    expect([...result.current.invocations.keys()]).toEqual(["main", "b"]);
  };
  check();
  act(load);
  check();
});

it("删除子话题与清理旧附件并行发生时，缓存恢复和迟到补拉同时保持两项约束", () => {
  const { result } = renderHook(() =>
    useRoomData({ base: "http://localhost", authToken: "owner", currentRoomId: "general" }),
  );
  const attachment = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "a.png",
    mime: "image/png",
    size: 10,
    kind: "image" as const,
    sha256: "a".repeat(64),
  };
  const messages = [
    { id: "main", seq: 1, content: "主稿", attachments: [attachment] },
    { id: "a", seq: 2, sessionId: "a", content: "子话题A", attachments: [attachment] },
    { id: "b", seq: 3, sessionId: "b", content: "子话题B", attachments: [attachment] },
  ] as ChatMessage[];
  act(() => {
    result.current.setMessages(messages);
    result.current.setMessagesLoaded(true);
  });
  act(() => {
    result.current.clearAttachments([1, 3]);
    result.current.dropSessions(new Set(["a"]));
  });
  const expectKept = (ids: string[]) => {
    expect(result.current.messages.map((m) => m.id)).toEqual(ids);
    expect(
      result.current.messages.every((m) => m.attachmentsCleared === true && !m.attachments),
    ).toBe(true);
  };
  expectKept(["main", "b"]);
  // 迟到补拉带回旧消息与旧附件时，已删子话题不复活，已清附件不回填。
  act(() => result.current.setMessages(messages));
  expectKept(["main", "b"]);
  // 切去别的房间期间再删掉另一个子话题，切回缓存房间时同样生效且已清附件保持清空。
  act(() => {
    result.current.activateRoom("other", undefined);
  });
  act(() => result.current.dropSessions(new Set(["b"])));
  act(() => {
    result.current.activateRoom("general", undefined);
  });
  expectKept(["main"]);
});

describe("room to-do cache", () => {
  it("clears uncached rooms and restores the latest to-dos when returning", () => {
    const { result } = renderHook(() =>
      useRoomData({ base: "http://localhost", authToken: "owner", currentRoomId: "general" }),
    );
    const general = todo("general");
    const other = todo("other");
    const scroll = { scrollTop: 0, nearBottom: true, visibleLimit: 25 };
    act(() => {
      result.current.setTodos(new Map([[general.id, general]]));
      result.current.setMessagesLoaded(true);
    });
    act(() => result.current.activateRoom("other", scroll));
    expect(result.current.todos.size).toBe(0);
    act(() => {
      result.current.setTodos(new Map([[other.id, other]]));
      result.current.setMessagesLoaded(true);
    });
    act(() => result.current.activateRoom("general", scroll));
    expect([...result.current.todos.values()]).toEqual([general]);
    act(() => result.current.setTodos(new Map([[general.id, { ...general, completed: true }]])));
    act(() => result.current.activateRoom("other", scroll));
    expect([...result.current.todos.values()]).toEqual([other]);
    act(() => result.current.activateRoom("general", scroll));
    expect(result.current.todos.get(general.id)?.completed).toBe(true);
  });

  it("discards active and cached to-dos when the connection identity changes", () => {
    const { result, rerender } = renderHook(
      ({ authToken }) =>
        useRoomData({ base: "http://localhost", authToken, currentRoomId: "general" }),
      { initialProps: { authToken: "owner" } },
    );
    const general = todo("general");
    const scroll = { scrollTop: 0, nearBottom: true, visibleLimit: 25 };
    act(() => {
      result.current.setTodos(new Map([[general.id, general]]));
      result.current.setMessagesLoaded(true);
    });
    act(() => result.current.activateRoom("other", scroll));
    rerender({ authToken: "different-user" });
    act(() => result.current.activateRoom("general", scroll));
    expect(result.current.todos.size).toBe(0);
  });
});

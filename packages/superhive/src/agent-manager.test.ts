import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentManager,
  SingleRoomStack,
  type ManagedStack,
  type StackHooks,
} from "./agent-manager.js";
import type { RoomSummary } from "./hive-protocol.js";

function room(id: string, extra: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id,
    name: id,
    createdAt: "2026-07-18T00:00:00.000Z",
    onlineCount: 0,
    latestSeq: 0,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FakeStack = ManagedStack & {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};

function fakeStack(overrides: Partial<FakeStack> = {}): FakeStack {
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("AgentManager", () => {
  const stacks = new Map<string, FakeStack>();
  const hooksByRoom = new Map<string, StackHooks>();
  let log: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    stacks.clear();
    hooksByRoom.clear();
    log = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function manager(
    rooms: RoomSummary[] | (() => Promise<RoomSummary[]>),
    options: { reconcileIntervalMs?: number; makeStack?: (roomId: string) => FakeStack } = {},
  ): { manager: AgentManager; createStack: ReturnType<typeof vi.fn> } {
    const listRooms = typeof rooms === "function" ? rooms : async () => rooms;
    const createStack = vi.fn((target: RoomSummary, hooks: StackHooks): ManagedStack => {
      const roomId = target.id;
      const stack = options.makeStack?.(roomId) ?? fakeStack();
      stacks.set(roomId, stack);
      hooksByRoom.set(roomId, hooks);
      return stack;
    });
    return {
      manager: new AgentManager({
        listRooms,
        createStack,
        log,
        reconcileIntervalMs: options.reconcileIntervalMs ?? 0,
      }),
      createStack,
    };
  }

  it("joins every non-archived room at startup", async () => {
    const { manager: m, createStack } = manager([
      room("general"),
      room("dev"),
      room("old", { archivedAt: "2026-07-18T01:00:00.000Z" }),
    ]);
    const joined = await m.start();
    expect(joined.sort()).toEqual(["dev", "general"]);
    expect(createStack).toHaveBeenCalledTimes(2);
    expect(stacks.get("general")!.start).toHaveBeenCalledTimes(1);
    expect(stacks.get("dev")!.start).toHaveBeenCalledTimes(1);
  });

  it("spawns a new room once even when rooms.changed arrives from every connection", async () => {
    const { manager: m, createStack } = manager([room("general")]);
    await m.start();
    const hooks = hooksByRoom.get("general")!;
    hooks.onRoomsChanged(room("fresh"));
    hooks.onRoomsChanged(room("fresh"));
    hooks.onRoomsChanged(room("fresh"));
    await Promise.resolve();
    expect(createStack).toHaveBeenCalledTimes(2);
    expect(stacks.get("fresh")!.start).toHaveBeenCalledTimes(1);
  });

  it("stops the stack when its room is archived and ignores repeats; respawns on restore", async () => {
    const { manager: m, createStack } = manager([room("general"), room("dev")]);
    await m.start();
    const hooks = hooksByRoom.get("general")!;
    const archived = room("dev", { archivedAt: "2026-07-18T01:00:00.000Z" });
    hooks.onRoomsChanged(archived);
    hooks.onRoomsChanged(archived);
    await vi.waitFor(() => expect(stacks.get("dev")!.stop).toHaveBeenCalledTimes(1));

    hooks.onRoomsChanged(room("general", { name: "改名" }));
    expect(createStack).toHaveBeenCalledTimes(2);

    hooks.onRoomsChanged(room("dev"));
    await Promise.resolve();
    expect(createStack).toHaveBeenCalledTimes(3);
  });

  it("keeps other rooms alive when one stack fails to start", async () => {
    const { manager: m } = manager([room("general"), room("broken")], {
      makeStack: (roomId) =>
        roomId === "broken"
          ? fakeStack({ start: vi.fn(async () => Promise.reject(new Error("join denied"))) })
          : fakeStack(),
    });
    const joined = await m.start();
    expect(joined).toEqual(["general"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("join denied"));
  });

  it("throws when no room can be joined", async () => {
    const { manager: m } = manager([room("general")], {
      makeStack: () => fakeStack({ start: vi.fn(async () => Promise.reject(new Error("nope"))) }),
    });
    await expect(m.start()).rejects.toThrow(/未能加入任何房间/);
  });

  it("waits for a pending start before stopping an archived room", async () => {
    const gate = deferred<void>();
    const slow = fakeStack({ start: vi.fn(() => gate.promise) });
    const { manager: m } = manager([room("general")], {
      makeStack: () => slow,
    });
    const starting = m.start();
    starting.catch(() => undefined);
    await vi.waitFor(() => expect(hooksByRoom.has("general")).toBe(true));
    hooksByRoom
      .get("general")!
      .onRoomsChanged(room("general", { archivedAt: "2026-07-18T01:00:00.000Z" }));
    await Promise.resolve();
    expect(slow.stop).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(slow.stop).toHaveBeenCalledTimes(1));
    await expect(starting).rejects.toThrow(/未能加入任何房间/);
  });

  it("stops every stack on shutdown even when one stop rejects", async () => {
    const { manager: m } = manager([room("general"), room("dev")], {
      makeStack: (roomId) =>
        roomId === "dev"
          ? fakeStack({ stop: vi.fn(async () => Promise.reject(new Error("boom"))) })
          : fakeStack(),
    });
    await m.start();
    await m.stop();
    expect(stacks.get("general")!.stop).toHaveBeenCalledTimes(1);
    expect(stacks.get("dev")!.stop).toHaveBeenCalledTimes(1);
    hooksByRoom.get("general")!.onRoomsChanged(room("late"));
    expect(stacks.has("late")).toBe(false);
  });

  it("没有获准加入的房间时保持等待，被移出最后一间后仍能再次加入", async () => {
    vi.useFakeTimers();
    let rooms: RoomSummary[] = [];
    const { manager: m, createStack } = manager(async () => rooms, { reconcileIntervalMs: 60000 });
    expect(await m.start()).toEqual([]);
    rooms = [room("only")];
    await vi.advanceTimersByTimeAsync(3000);
    expect(createStack).toHaveBeenCalledTimes(1);
    hooksByRoom.get("only")!.onArchived();
    rooms = [room("another")];
    await vi.advanceTimersByTimeAsync(3000);
    expect(stacks.get("only")!.stop).toHaveBeenCalledOnce();
    expect(stacks.get("another")!.start).toHaveBeenCalledOnce();
    await m.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconciles missed room changes through polling", async () => {
    vi.useFakeTimers();
    let listing: RoomSummary[] = [room("general"), room("dev")];
    const { manager: m, createStack } = manager(async () => listing, {
      reconcileIntervalMs: 1_000,
    });
    await m.start();
    expect(createStack).toHaveBeenCalledTimes(2);

    listing = [room("general"), room("fresh")];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createStack).toHaveBeenCalledTimes(3);
    expect(stacks.get("fresh")!.start).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stacks.get("dev")!.stop).toHaveBeenCalledTimes(1));

    await m.stop();
  });

  it("passes polled room info (a new lead agent) to the running stack without rebuilding it", async () => {
    vi.useFakeTimers();
    let listing: RoomSummary[] = [room("general")];
    const updateRoom = vi.fn();
    const { manager: m, createStack } = manager(async () => listing, {
      reconcileIntervalMs: 1_000,
      makeStack: () => fakeStack({ updateRoom }),
    });
    await m.start();
    listing = [room("general", { leadAgent: "agent-a" })];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateRoom).toHaveBeenLastCalledWith(expect.objectContaining({ leadAgent: "agent-a" }));
    expect(createStack).toHaveBeenCalledTimes(1);
    await m.stop();
  });

  it("房间工作区变了：等该房间空闲后重建，名字变化不重建", async () => {
    const idle = deferred<void>();
    const { manager: m, createStack } = manager([room("general"), room("dev")], {
      makeStack: (roomId) =>
        roomId === "dev" ? fakeStack({ whenIdle: vi.fn(() => idle.promise) }) : fakeStack(),
    });
    await m.start();
    const first = stacks.get("dev")!;
    const hooks = hooksByRoom.get("general")!;
    hooks.onRoomsChanged(room("dev", { name: "改名" }));
    expect(createStack).toHaveBeenCalledTimes(2);

    hooks.onRoomsChanged(room("dev", { workspace: "/work/dev" }));
    hooks.onRoomsChanged(room("dev", { workspace: "/work/dev" }));
    await Promise.resolve();
    expect(first.stop).not.toHaveBeenCalled();
    idle.resolve();
    await vi.waitFor(() => expect(createStack).toHaveBeenCalledTimes(3));
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(createStack.mock.calls[2]?.[0]).toMatchObject({ id: "dev", workspace: "/work/dev" });
  });
});

describe("SingleRoomStack（--room 单房间模式）", () => {
  it("房间工作区变了：等空闲后在新目录重新加入；换的途中又改了用最新的；别的房间、改名不理会", async () => {
    const idle = deferred<void>();
    const created: { room: RoomSummary; hooks: StackHooks; stack: FakeStack }[] = [];
    const single = new SingleRoomStack({
      room: room("dev"),
      createStack: (target, hooks) => {
        const stack = fakeStack(
          created.length === 0 ? { whenIdle: vi.fn(() => idle.promise) } : {},
        );
        created.push({ room: target, hooks, stack });
        return stack;
      },
      onArchived: vi.fn(),
      log: () => undefined,
    });
    await single.start();
    const first = created[0]!;
    first.hooks.onRoomsChanged(room("other", { workspace: "/x" }));
    first.hooks.onRoomsChanged(room("dev", { name: "改名" }));
    expect(created).toHaveLength(1);

    first.hooks.onRoomsChanged(room("dev", { workspace: "/work/a" }));
    first.hooks.onRoomsChanged(room("dev", { workspace: "/work/b" }));
    await Promise.resolve();
    expect(first.stack.stop).not.toHaveBeenCalled();
    idle.resolve();
    await single.settled();
    expect(first.stack.stop).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
    expect(created[1]!.room.workspace).toBe("/work/b");
    expect(created[1]!.stack.start).toHaveBeenCalledTimes(1);

    await single.stop();
    expect(created[1]!.stack.stop).toHaveBeenCalledTimes(1);
  });

  it("归档时交给 onArchived，之后不再换目录", async () => {
    const onArchived = vi.fn();
    const created: StackHooks[] = [];
    const single = new SingleRoomStack({
      room: room("dev"),
      createStack: (_target, hooks) => {
        created.push(hooks);
        return fakeStack();
      },
      onArchived,
      log: () => undefined,
    });
    await single.start();
    created[0]!.onArchived();
    created[0]!.onRoomsChanged(room("dev", { workspace: "/work/a" }));
    await single.settled();
    expect(onArchived).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
  });
});

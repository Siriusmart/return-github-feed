import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverText } from "@superhive/protocol";
import { HiveError } from "./database.js";
import {
  RuntimeLoginManager,
  type RuntimeLoginChild,
  type RuntimeLoginLaunchSpec,
} from "./runtime-login.js";

class FakeChild extends EventEmitter implements RuntimeLoginChild {
  killed: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number) {
    this.killed.push(signal);
    return true;
  }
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

const SPEC: RuntimeLoginLaunchSpec = {
  provider: "claude",
  command: "claude",
  args: ["auth", "login"],
  env: {},
  cwd: "/tmp",
};

describe("RuntimeLoginManager concurrency and lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never accepts stale credentials when explicit reauthentication fails", async () => {
    const child = new FakeChild();
    const onSucceeded = vi.fn();
    const manager = new RuntimeLoginManager({
      prepare: async () => SPEC,
      checkLogin: async () => "yes",
      spawn: () => child,
      graceMs: 0,
      onSucceeded,
    });
    try {
      expect((await manager.start("claude", { reauthenticate: true })).state).toBe("pending");
      for (let i = 0; i < 2; i++) expect((await manager.status("claude")).state).toBe("pending");
      child.emit("exit", 1, null);
      expect((await manager.status("claude")).state).toBe("failed");
      expect(onSucceeded).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it("upgrades an in-flight sign-in check when a failed call requests reauthentication", async () => {
    const check = deferred<"yes">();
    const child = new FakeChild();
    const spawn = vi.fn(() => child);
    const manager = new RuntimeLoginManager({
      prepare: async () => SPEC,
      checkLogin: () => check.promise,
      spawn,
      graceMs: 0,
    });
    try {
      const initial = manager.start("claude");
      const recovery = manager.start("claude", { reauthenticate: true });
      check.resolve("yes");
      const [a, b] = await Promise.all([initial, recovery]);
      expect(b).toMatchObject({ id: a.id, state: "pending" });
      expect(spawn).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 2; i++) expect((await manager.status("claude")).state).toBe("pending");
      child.emit("exit", 0, null);
      await vi.waitFor(async () =>
        expect((await manager.status("claude")).state).toBe("succeeded"),
      );
    } finally {
      manager.dispose();
    }
  });

  it("ignores a stale status check that finishes after explicit reauthentication", async () => {
    const check = deferred<"yes">();
    const child = new FakeChild();
    const manager = new RuntimeLoginManager({
      prepare: async () => SPEC,
      checkLogin: vi
        .fn<() => Promise<"yes" | "no">>()
        .mockResolvedValueOnce("no")
        .mockResolvedValueOnce("yes")
        .mockReturnValue(check.promise),
      spawn: () => child,
      graceMs: 0,
    });
    try {
      await manager.start("claude");
      await manager.status("claude");
      const polling = manager.status("claude");
      const recovery = manager.start("claude", { reauthenticate: true });
      check.resolve("yes");
      expect((await polling).state).toBe("pending");
      expect((await recovery).state).toBe("pending");
      expect(child.killed).toEqual([]);
      child.emit("exit", 1, null);
      expect((await manager.status("claude")).state).toBe("failed");
    } finally {
      manager.dispose();
    }
  });

  it("shares a single in-flight start across concurrent calls without leaking processes", async () => {
    const prep = deferred<RuntimeLoginLaunchSpec>();
    const children: FakeChild[] = [];
    const spawn = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    });
    const manager = new RuntimeLoginManager({
      checkLogin: async () => "no",
      prepare: () => prep.promise,
      spawn,
    });

    const first = manager.start("claude");
    const second = manager.start("claude");
    prep.resolve(SPEC);
    const [a, b] = await Promise.all([first, second]);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(a.state).toBe("pending");
    expect(b.id).toBe(a.id);

    manager.dispose();
    expect(children[0]!.killed).toContain("SIGTERM");
  });

  it("aborts an in-flight start when cancelled before spawn", async () => {
    const prep = deferred<RuntimeLoginLaunchSpec>();
    const spawn = vi.fn(() => new FakeChild());
    const manager = new RuntimeLoginManager({
      checkLogin: async () => "no",
      prepare: () => prep.promise,
      spawn,
    });

    const starting = manager.start("claude");
    const cancelled = manager.cancel("claude");
    expect(cancelled.state).toBe("cancelled");

    prep.resolve(SPEC);
    const result = await starting;
    expect(result.state).toBe("cancelled");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("supersedes an in-flight start when reopen arrives concurrently", async () => {
    const firstPrep = deferred<RuntimeLoginLaunchSpec>();
    const secondPrep = deferred<RuntimeLoginLaunchSpec>();
    let calls = 0;
    const children: FakeChild[] = [];
    const spawn = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    });
    const manager = new RuntimeLoginManager({
      checkLogin: async () => "no",
      prepare: () => (++calls === 1 ? firstPrep.promise : secondPrep.promise),
      spawn,
    });

    const p1 = manager.start("claude");
    const p2 = manager.start("claude", { reopen: true });
    firstPrep.resolve(SPEC);
    secondPrep.resolve(SPEC);
    await Promise.all([p1, p2]);

    expect(spawn).toHaveBeenCalledTimes(1);
    manager.dispose();
    expect(children[0]!.killed).toContain("SIGTERM");
  });

  it("keeps per-child SIGKILL fallbacks independent and preserves HiveError text in sandbox", async () => {
    vi.useFakeTimers();
    const children: FakeChild[] = [];
    const manager = new RuntimeLoginManager({
      checkLogin: async () => "no",
      prepare: async () => SPEC,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
    });

    await manager.start("claude");
    await manager.start("claude", { reopen: true });
    manager.cancel("claude");
    expect(children).toHaveLength(2);
    expect(children[0]!.killed).toEqual(["SIGTERM"]);
    expect(children[1]!.killed).toEqual(["SIGTERM"]);

    if (process.platform !== "win32") {
      await vi.advanceTimersByTimeAsync(2_100);
      expect(children[0]!.killed).toEqual(["SIGTERM", "SIGKILL"]);
      expect(children[1]!.killed).toEqual(["SIGTERM", "SIGKILL"]);
    }

    const sandboxManager = new RuntimeLoginManager({
      checkLogin: async () => "no",
      prepare: async () => SPEC,
      spawn: () => {
        throw new HiveError("SANDBOX_DISABLED", serverText("error.sandbox.disabled"));
      },
    });
    const failed = await sandboxManager.start("claude");
    expect(failed.state).toBe("failed");
    expect(failed.errorText?.key).toBe("error.sandbox.disabled");
  });
});

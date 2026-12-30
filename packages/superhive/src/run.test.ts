import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRoomPersona, probeAgentVersion, watchSupervisor } from "./run.js";

const versionProbe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: versionProbe,
}));

describe("agent startup probe", () => {
  afterEach(() => {
    versionProbe.mockReset();
    vi.unstubAllEnvs();
  });
  it.each(["agy", "gemini"])("omits %s credentials and never forwards probe echoes", (provider) => {
    const marker = "synthetic-version-test";
    vi.stubEnv("GEMINI_API_KEY", marker);
    vi.stubEnv("GOOGLE_GEMINI_BASE_URL", "https://api.example");
    versionProbe.mockReturnValueOnce({ status: 1, stderr: "unavailable " + marker });
    expect(() => probeAgentVersion("mock-cli", provider, true)).toThrow(
      "请检查本机安装和所选认证配置",
    );
    const env = versionProbe.mock.calls[0]![2].env;
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    versionProbe.mockReturnValueOnce({ status: 0, stdout: "1.2.3", stderr: marker });
    expect(probeAgentVersion("mock-cli", provider, true)).toBe("1.2.3\n[redacted]");
    expect(process.env.GEMINI_API_KEY).toBe(marker);
  });
  it("preserves the CLI diagnostic for inherited profiles", () => {
    versionProbe.mockReturnValueOnce({ status: 1, stderr: "mock CLI failure" });
    expect(() => probeAgentVersion("mock-cli", "agy", false)).toThrow("mock CLI failure");
    expect(versionProbe.mock.calls[0]![2]).not.toHaveProperty("env");
  });
});

describe("watchSupervisor", () => {
  afterEach(() => vi.useRealTimers());

  it("does nothing without a valid supervisor pid", () => {
    expect(watchSupervisor(undefined, () => undefined)).toBeUndefined();
    expect(watchSupervisor("abc", () => undefined)).toBeUndefined();
    expect(watchSupervisor("0", () => undefined)).toBeUndefined();
  });

  it("calls back once when the Hive Server that started the agent is gone", () => {
    vi.useFakeTimers();
    let alive = true;
    const onGone = vi.fn();
    watchSupervisor("4242", onGone, { intervalMs: 100, isAlive: () => alive });

    vi.advanceTimersByTime(300);
    expect(onGone).not.toHaveBeenCalled();
    alive = false;
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(500);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("treats EPERM as alive", () => {
    vi.useFakeTimers();
    const onGone = vi.fn();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    watchSupervisor("4242", onGone, { intervalMs: 100 });
    vi.advanceTimersByTime(300);
    expect(onGone).not.toHaveBeenCalled();
    kill.mockRestore();
  });

  it("waits for a successor Hive Server instead of exiting at once", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const alive = new Set([4242]);
    let successor: number | undefined;
    const onGone = vi.fn();
    watchSupervisor("4242", onGone, {
      intervalMs: 100,
      isAlive: (pid) => alive.has(pid),
      graceMs: 1_000,
      now: () => clock,
      findSuccessor: async () => successor,
    });
    alive.delete(4242);
    clock = 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(onGone).not.toHaveBeenCalled();
    // 新 Server 起来了：改为看护它
    successor = 5151;
    alive.add(5151);
    clock = 300;
    await vi.advanceTimersByTimeAsync(200);
    clock = 5_000;
    await vi.advanceTimersByTimeAsync(500);
    expect(onGone).not.toHaveBeenCalled();
    // 新 Server 也走了，且宽限期内没有再出现接管者：退出
    alive.delete(5151);
    successor = undefined;
    await vi.advanceTimersByTimeAsync(100);
    clock = 7_000;
    await vi.advanceTimersByTimeAsync(100);
    expect(onGone).toHaveBeenCalledTimes(1);
  });
});

describe("room persona from the setup wizard", () => {
  const encoded = (text: string) => Buffer.from(text).toString("base64url");
  it("decodes the chosen room and a single line of UTF-8", () => {
    expect(parseRoomPersona("test_room-1:" + encoded("  负责测试\n '中文' 🐝 "))).toEqual({
      roomId: "test_room-1",
      persona: "负责测试 '中文' 🐝",
    });
  });
  it("rejects an invalid room, encoding, empty or overlong identity", () => {
    for (const bad of [
      "",
      "x:",
      "x:!",
      "x:_w",
      "x:a",
      "x:y:z",
      "a b:YWJj",
      "x:" + encoded(" "),
      "x:" + encoded("首".repeat(201)),
    ]) {
      expect(() => parseRoomPersona(bad)).toThrow("--room-persona");
    }
  });
});

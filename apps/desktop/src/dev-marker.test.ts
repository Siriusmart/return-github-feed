import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEV_MARKER_STALE_MS,
  devMarkerActive,
  devMarkerDir,
  devMarkerFor,
  devRenderer,
  waitForDevHive,
  type DevMarker,
} from "./dev-marker.js";

let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

const marker = (overrides: Partial<DevMarker> = {}): DevMarker => ({
  pid: 4242,
  port: 8787,
  updatedAt: new Date().toISOString(),
  ...overrides,
});

describe("desktop Vite origin", () => {
  const expected = {
    launcher: "4242",
    repo: "/repo",
    server: "http://127.0.0.1:8787",
    alive: (pid: number) => pid === 4242 || pid === 1234,
  };
  const renderer = (overrides: Partial<DevMarker>) =>
    devRenderer(
      marker({ supervisorPid: 1234, repo: "/repo", webPort: 5192, viteId: "abc", ...overrides }),
      expected,
    );

  it("only derives a loopback origin from this checkout's live launcher", () => {
    expect(renderer({})).toEqual({ origin: "http://127.0.0.1:5192", viteId: "abc" });
    for (const invalid of [
      { pid: 1234 },
      { supervisorPid: 4321 },
      { repo: "/other" },
      { port: 8788 },
      { updatedAt: new Date(0).toISOString() },
      { viteId: "" },
      { webPort: 8787 },
      { webPort: 65536 },
      { webPort: -1 },
      { webPort: 5188.5 },
    ])
      expect(renderer(invalid)).toBeUndefined();
    expect(devRenderer(marker(), expected)).toBeUndefined();
  });
});

describe("dev marker files", () => {
  it("reads ~/.superhive/dev-supervisors/<port>.json, the legacy dir only when it is the one there", () => {
    home = mkdtempSync(path.join(os.tmpdir(), "hive-dev-marker-"));
    expect(devMarkerDir(home)).toBe(path.join(home, ".superhive", "dev-supervisors"));
    mkdirSync(path.join(home, ".ai-hive", "dev-supervisors"), { recursive: true });
    expect(devMarkerDir(home)).toBe(path.join(home, ".ai-hive", "dev-supervisors"));
    writeFileSync(
      path.join(home, ".ai-hive", "dev-supervisors", "8787.json"),
      JSON.stringify(marker({ repo: "/repo" })),
    );
    expect(devMarkerFor(8787, home)).toMatchObject({ pid: 4242, repo: "/repo" });
    expect(devMarkerFor(9000, home)).toBeUndefined();
  });

  it("rejects malformed markers", () => {
    home = mkdtempSync(path.join(os.tmpdir(), "hive-dev-marker-"));
    const dir = devMarkerDir(home);
    mkdirSync(dir, { recursive: true });
    for (const content of ["not json", JSON.stringify({ pid: "1" }), JSON.stringify({ pid: 1 })]) {
      writeFileSync(path.join(dir, "8787.json"), content);
      expect(devMarkerFor(8787, home)).toBeUndefined();
    }
  });

  it("is active only with a live pid and a recent heartbeat", () => {
    const now = Date.now();
    expect(devMarkerActive(marker(), () => true, now)).toBe(true);
    expect(devMarkerActive(marker(), () => false, now)).toBe(false);
    expect(devMarkerActive(marker(), () => true, now + DEV_MARKER_STALE_MS + 1)).toBe(false);
    expect(devMarkerActive(marker({ updatedAt: "nope" }), () => true, now)).toBe(false);
    expect(devMarkerActive(undefined, () => true, now)).toBe(false);
  });
});

describe("waitForDevHive", () => {
  const clock = () => {
    let time = Date.now();
    return {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
  };

  it("returns none without an active marker, without probing", async () => {
    let probes = 0;
    const result = await waitForDevHive({
      read: () => undefined,
      probe: async () => (probes++, true),
      alive: () => true,
    });
    expect(result).toEqual({ kind: "none" });
    expect(probes).toBe(0);
  });

  it("waits until the dev Hive passes its health check", async () => {
    const time = clock();
    let probes = 0;
    const waits: DevMarker[] = [];
    const result = await waitForDevHive({
      read: () => marker({ updatedAt: new Date(time.now()).toISOString() }),
      probe: async () => ++probes > 3,
      alive: () => true,
      onWait: (value) => waits.push(value),
      ...time,
    });
    expect(result).toMatchObject({ kind: "ready", waitedMs: 1_500 });
    expect(waits).toHaveLength(1);
  });

  it("gives up after the limit", async () => {
    const time = clock();
    const result = await waitForDevHive({
      read: () => marker({ updatedAt: new Date(time.now()).toISOString(), state: "failed" }),
      probe: async () => false,
      alive: () => true,
      ...time,
    });
    expect(result).toMatchObject({
      kind: "timeout",
      waitedMs: 60_000,
      marker: { state: "failed" },
    });
  });

  it("stops as soon as the supervisor's heartbeat stops", async () => {
    const time = clock();
    const started = time.now();
    const result = await waitForDevHive({
      // 心跳停在开始的时候：30 秒后就算过期
      read: () => marker({ updatedAt: new Date(started).toISOString() }),
      probe: async () => false,
      alive: () => true,
      ...time,
    });
    expect(result.kind).toBe("gone");
    expect(result.kind === "gone" && result.waitedMs).toBeLessThanOrEqual(DEV_MARKER_STALE_MS);
  });
});

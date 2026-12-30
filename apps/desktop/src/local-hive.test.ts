import { describe, expect, it, vi } from "vitest";
import { needsQuitConfirm, readStopImpact } from "./background.js";
import { createLocalHiveGet, localBrowserUrl, type FetchLike } from "./local-hive.js";
import { busyAgentNames } from "./restart-gate.js";

const origin = "http://127.0.0.1:8787";

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe("createLocalHiveGet", () => {
  it("带本机凭证查重启前要看的 Agent 忙闲（/api/local/agents）", async () => {
    const fetch = vi.fn<FetchLike>(async (url, init) => {
      if (url === `${origin}/api/local/session`)
        return jsonResponse(200, { enabled: true, ownerToken: "tok" });
      expect(url).toBe(`${origin}/api/local/agents`);
      expect(init?.headers).toEqual({ "x-hive-owner": "tok" });
      return jsonResponse(200, {
        agents: [
          { name: "rd-claude2", busy: true },
          { name: "rd-claude3", busy: false },
        ],
      });
    });
    const get = createLocalHiveGet({ origin: () => origin, fetch });
    expect(busyAgentNames(await get("/api/local/agents"))).toEqual(["rd-claude2"]);
  });

  it("没有地址（Hive 不是桌面端起的）、本机 Agent 关着（404）、请求出错：都是 undefined", async () => {
    const never = vi.fn<FetchLike>();
    expect(await createLocalHiveGet({ origin: () => undefined, fetch: never })("/x")).toBe(
      undefined,
    );
    expect(never).not.toHaveBeenCalled();
    const disabled = createLocalHiveGet({
      origin: () => origin,
      fetch: async (url) =>
        url.endsWith("/session")
          ? jsonResponse(200, { enabled: true, ownerToken: "t" })
          : jsonResponse(404, { error: "disabled" }),
    });
    expect(await disabled("/api/local/agents")).toBeUndefined();
    const broken = createLocalHiveGet({
      origin: () => origin,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await broken("/api/local/agents")).toBeUndefined();
  });

  it("优先从 local-secret 读取密钥，401 时重新读取一次并重试", async () => {
    let currentSecret = "secret-v1";
    const calls: Array<{ url: string; owner?: string }> = [];
    const retryFetch = vi.fn<FetchLike>(async (url, init) => {
      const owner = init?.headers?.["x-hive-owner"];
      calls.push({ url, ...(owner ? { owner } : {}) });
      if (owner === "secret-v1") {
        currentSecret = "secret-v2";
        return jsonResponse(401, { error: "restarted" });
      }
      return jsonResponse(200, { agents: [] });
    });
    const retryGet = createLocalHiveGet({
      origin: () => origin,
      fetch: retryFetch,
      localSecret: () => currentSecret,
    });
    expect(await retryGet("/api/local/agents")).toEqual({ agents: [] });
    expect(calls).toEqual([
      { url: `${origin}/api/local/agents`, owner: "secret-v1" },
      { url: `${origin}/api/local/agents`, owner: "secret-v2" },
    ]);
  });

  it("默认鉴权下传入 localSecret 时，stop-impact 能拿到真实影响数量（未传时拿不到）", async () => {
    const serverSecret = "a1".repeat(32);
    const impactCounts = {
      localAgents: 2,
      imConnections: 1,
      otherAgents: 0,
      remoteDevices: 1,
      schedules: 3,
    };
    const defaultAuthFetch = vi.fn<FetchLike>(async (url, init) => {
      const owner = init?.headers?.["x-hive-owner"];
      if (url === `${origin}/api/local/session`) {
        return owner === serverSecret
          ? jsonResponse(200, { enabled: true, mode: "local", ownerToken: serverSecret })
          : jsonResponse(200, {
              enabled: false,
              mode: "local",
              reason: "error.local.credentialRequired",
            });
      }
      if (url === `${origin}/api/local/stop-impact`) {
        if (owner !== serverSecret) return jsonResponse(401, { error: "Unauthorized" });
        return jsonResponse(200, impactCounts);
      }
      return jsonResponse(404, {});
    });

    const quickHiveWithSecret = createLocalHiveGet({
      origin: () => origin,
      fetch: defaultAuthFetch,
      localSecret: () => serverSecret,
    });
    const impact = await readStopImpact(quickHiveWithSecret);
    expect(impact).toEqual(impactCounts);
    expect(needsQuitConfirm({ owned: true, reason: "user", impact })).toBe(true);

    const quickHiveWithoutSecret = createLocalHiveGet({
      origin: () => origin,
      fetch: defaultAuthFetch,
    });
    expect(await readStopImpact(quickHiveWithoutSecret)).toEqual({
      localAgents: undefined,
      imConnections: undefined,
      otherAgents: undefined,
      remoteDevices: undefined,
      schedules: undefined,
    });
  });
});

describe("localBrowserUrl", () => {
  it("带本机密钥时拼上 #local=，无密钥时原样返回", () => {
    expect(localBrowserUrl("http://127.0.0.1:8787", "abc123")).toBe(
      "http://127.0.0.1:8787/#local=abc123",
    );
    expect(localBrowserUrl("http://127.0.0.1:5188/", "  sec+ret  ")).toBe(
      "http://127.0.0.1:5188/#local=sec%2Bret",
    );
    expect(localBrowserUrl("http://127.0.0.1:8787", undefined)).toBe("http://127.0.0.1:8787");
    expect(localBrowserUrl("http://127.0.0.1:8787", "   ")).toBe("http://127.0.0.1:8787");
  });
});

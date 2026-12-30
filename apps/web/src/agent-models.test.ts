// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAgentModelsResponse } from "@superhive/protocol";
import { memberModel, modelDisplayName, shortMemberModel, useRuntimeModels } from "./agent-models";

afterEach(cleanup);

const omp: LocalAgentModelsResponse = {
  source: "runtime",
  efforts: [],
  models: [
    { id: "zhipu/glm-5.3", label: "GLM 5.3", isDefault: true },
    { id: "zhipu/glm-5.3-flash" },
  ],
};
const claude: LocalAgentModelsResponse = {
  source: "preset",
  efforts: [],
  models: [
    { id: "claude-opus-5-5[1m]", isDefault: true },
    { id: "opus", label: "Opus" },
  ],
};
const lists = new Map([
  ["omp", omp],
  ["claude", claude],
]);

describe("agent models", () => {
  it("keeps versions and custom names when shortening a model for the member list", () => {
    const label = (id: string, name = id) => shortMemberModel({ id, name });
    expect(label("openai/gpt-5.4-mini")).toBe("GPT-5.4-mini");
    expect(label("anthropic/claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(label("opus", "Claude Opus 5.5 (1M)")).toBe("Opus 5.5 (1M)");
    expect(label("opus", "Work / Opus")).toBe("Work / Opus");
    expect(label("custom/")).toBe("custom/");
  });

  it("does not borrow a differently hosted namesake's model", () => {
    const members = [{ name: "helper", provider: "claude" as const, model: "opus", cwd: null }];
    expect(memberModel({ username: "Helper", provider: "omp" }, members, lists)).toBeUndefined();
    expect(memberModel({ username: "Helper" }, members, lists)).toBeUndefined();
  });

  it("does not translate an unmatched member's actual model through another CLI's aliases", () => {
    const lastModel = { id: "opus", at: "2026-11-26T00:00:00.000Z" };
    const member = { username: "Orchid", provider: "claude" as const, lastModel };
    const other = { name: "Other", provider: "claude" as const, model: "opus", cwd: null };
    expect(memberModel(member, [other], lists)).toEqual({ id: "opus", name: "opus" });
    expect(memberModel({ ...member, lastModel: undefined }, [other], lists)).toBeUndefined();
    expect(
      memberModel({ ...member, lastModel: { ...lastModel, id: "claude-opus-4-6" } }, [], lists)
        ?.name,
    ).toBe("Opus 4.6");
  });

  it.each(["agy", "gemini"] as const)(
    "uses the exact %s API revision for aliases only after restart",
    (provider) => {
      const models = new Map(
        ["old", "new"].map((revision) => [
          provider + ":gateway." + revision,
          { source: "runtime" as const, efforts: [], models: [{ id: "same", label: revision }] },
        ]),
      );
      const agent = {
        username: "worker",
        provider,
        lastModel: { id: "same", at: "2026-11-26T00:00:00.000Z" },
      };
      const local = {
        provider,
        name: "worker",
        model: null,
        resolvedProfileId: "gateway",
        profileRevision: "gateway.new",
      };
      expect(memberModel(agent, [local], models)?.name).toBe("new");
      expect(memberModel(agent, [{ ...local, profilePendingRestart: true }], models)?.name).toBe(
        "same",
      );
      expect(memberModel({ ...agent, provider: "codex" }, [local], models)?.name).toBe("same");
    },
  );
  it("keeps Gemini project model names separate on the same profile", () => {
    const models = new Map(
      ["a", "b"].map((name) => [
        "gemini:official:/" + name,
        { source: "runtime" as const, efforts: [], models: [{ id: "same", label: name }] },
      ]),
    );
    const agent = { username: "worker", provider: "gemini" as const };
    for (const name of ["a", "b", "c"]) {
      const local = {
        name: "worker",
        provider: "gemini" as const,
        model: "same",
        resolvedProfileId: "official",
        cwd: "/" + name,
      };
      expect(memberModel(agent, [local], models)?.name).toBe(name === "c" ? "same" : name);
    }
  });
  it("uses the selected Claude profile for both aliases and defaults", () => {
    const profiles = new Map(lists).set("claude:work", {
      source: "runtime",
      efforts: [],
      models: [{ id: "opus", label: "Enterprise", isDefault: true }],
    });
    const members = [
      {
        name: "work",
        provider: "claude" as const,
        model: null,
        resolvedProfileId: "work",
        cwd: "/project",
      },
      {
        name: "personal",
        provider: "claude" as const,
        model: "opus",
        resolvedProfileId: "cli",
        cwd: null,
      },
    ];
    expect(memberModel({ username: "work", provider: "claude" }, members, profiles)).toEqual({
      id: "opus",
      name: "Enterprise",
    });
    expect(memberModel({ username: "personal", provider: "claude" }, members, profiles)).toEqual({
      id: "opus",
      name: "Opus",
    });
    expect(memberModel({ username: "work", provider: "claude" }, members, lists)).toBeUndefined();
  });

  it("names a model from the runtime list, then Claude ids, else the id", () => {
    expect(modelDisplayName("zhipu/glm-5.3", omp)).toBe("GLM 5.3");
    expect(modelDisplayName("zhipu/glm-5.3-flash", omp)).toBe("zhipu/glm-5.3-flash");
    expect(modelDisplayName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelDisplayName("claude-opus-5-5[1m]")).toBe("Opus 5.5 (1M)");
    expect(modelDisplayName("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelDisplayName("gpt-6.1-sol")).toBe("gpt-6.1-sol");
  });

  it("falls back to the models.dev name only when the CLI gave none", () => {
    const codex: LocalAgentModelsResponse = {
      source: "runtime",
      efforts: [],
      models: [
        {
          id: "gpt-6.1-sol",
          catalog: { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", vendor: "openai" },
        },
        {
          id: "glm-5.3",
          label: "GLM 5.3 (CLI)",
          catalog: { id: "zhipuai/glm-5.3", name: "GLM-5.3", vendor: "zhipuai" },
        },
      ],
    };
    expect(modelDisplayName("gpt-6.1-sol", codex)).toBe("GPT-6.1 Sol");
    expect(modelDisplayName("glm-5.3", codex)).toBe("GLM 5.3 (CLI)");
  });

  it("prefers the last turn's model, then the setting, then the runtime default", () => {
    const agent = { username: "Helper", provider: "omp" as const };
    const at = "2026-11-26T00:00:00.000Z";
    const local = [{ name: "helper", provider: "omp" as const, model: null, cwd: "/project" }];
    expect(memberModel({ ...agent, lastModel: { id: "zhipu/glm-5.3", at } }, local, lists)).toEqual(
      { id: "zhipu/glm-5.3", name: "GLM 5.3" },
    );
    expect(memberModel(agent, [{ ...local[0]!, model: "zhipu/glm-5.3-flash" }], lists)?.id).toBe(
      "zhipu/glm-5.3-flash",
    );
    expect(memberModel(agent, local, lists)).toEqual({ id: "zhipu/glm-5.3", name: "GLM 5.3" });
    expect(
      memberModel(
        { username: "c", provider: "claude" },
        [{ name: "c", provider: "claude", model: null, cwd: null }],
        lists,
      ),
    ).toEqual({ id: "claude-opus-5-5[1m]", name: "Opus 5.5 (1M)" });
    // 不是本机 Agent、也没回复过：不知道
    expect(memberModel(agent, [], lists)).toBeUndefined();
  });
});

describe("member model lists", () => {
  const catalog = (label: string): LocalAgentModelsResponse => ({
    source: "runtime",
    efforts: [],
    models: [{ id: "shared", label, isDefault: true }],
  });

  it.each(["claude", "codex"] as const)(
    "separates %s project aliases and defaults regardless of order",
    async (provider) => {
      const agents = ["a1", "a2", "b1", "b2"].map((id) => ({
        id,
        provider,
        name: id,
        model: id.endsWith("1") ? "shared" : null,
        cwd: "/" + id[0],
      }));
      const load = vi.fn(async (id: string) =>
        catalog(id.startsWith("a") ? "Atlas Max" : "Beryl Mini"),
      );
      const { result, rerender } = renderHook((rows) => useRuntimeModels(rows, load), {
        initialProps: agents,
      });
      const labels = () =>
        agents.map(
          ({ name }) => memberModel({ username: name, provider }, agents, result.current)?.name,
        );
      const expected = ["Atlas Max", "Atlas Max", "Beryl Mini", "Beryl Mini"];
      await waitFor(() => expect(labels()).toEqual(expected));
      rerender([...agents].reverse());
      expect(labels()).toEqual(expected);
      expect(load).toHaveBeenCalledTimes(2);
    },
  );

  it("shares one independent profile across directories and ignores late responses on a directory switch", async () => {
    const cli = { id: "a", provider: "claude" as const, name: "A", model: "shared", cwd: "/old" };
    const profiles = ["x", "y"].map((id) => ({
      ...cli,
      id,
      name: id,
      cwd: "/" + id,
      resolvedProfileId: "work",
    }));
    let finish!: (list: LocalAgentModelsResponse) => void;
    const old = new Promise<LocalAgentModelsResponse>((resolve) => {
      finish = resolve;
    });
    const load = vi.fn(async (id: string) => (id === "a" ? old : catalog("Work")));
    const { result, rerender } = renderHook(
      (agent) => useRuntimeModels([agent, ...profiles], load),
      { initialProps: cli },
    );
    const name = (agent: typeof cli) =>
      memberModel({ username: agent.name, provider: agent.provider }, [agent], result.current)
        ?.name;
    await waitFor(() => expect(name(profiles[1]!)).toBe("Work"));
    expect(load).toHaveBeenCalledTimes(2);
    const next = { ...cli, cwd: "/new" };
    load.mockImplementation(async (id) => catalog(id === "a" ? "New" : "Work"));
    rerender(next);
    await waitFor(() => expect(name(next)).toBe("New"));
    await act(async () => finish(catalog("Old")));
    expect(name(next)).toBe("New");
    expect(name(profiles[0]!)).toBe("Work");
  });
});

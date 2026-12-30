import { describe, expect, it } from "vitest";
import {
  createLocalAgentRequestSchema,
  localAgentModelsResponseSchema,
  updateLocalAgentSettingsRequestSchema,
  updateRuntimeConfigFieldsRequestSchema,
} from "./index.js";
import {
  RUNTIME_REASONING_EFFORTS,
  runtimeReasoningEfforts,
  sortReasoningEfforts,
  supportsReasoningEffort,
} from "./reasoning-effort.js";

describe("reasoning effort support", () => {
  it("accepts a CLI model precondition only with a member setting to update", () => {
    for (const expectedDefaultModel of [null, "astra"]) {
      const change = { expectedModel: null, expectedDefaultModel, effort: "persistent" };
      expect(updateLocalAgentSettingsRequestSchema.parse(change)).toEqual(change);
      expect(
        updateLocalAgentSettingsRequestSchema.safeParse({ expectedDefaultModel }).success,
      ).toBe(false);
    }
    expect(
      updateLocalAgentSettingsRequestSchema.safeParse({ expectedDefaultModel: " ", effort: "high" })
        .success,
    ).toBe(false);
  });

  it("validates the original member model as a precondition, not an update", () => {
    for (const expectedEffort of [null, "high"]) {
      const update = { expectedEffort, model: "small" };
      expect(updateLocalAgentSettingsRequestSchema.parse(update)).toEqual(update);
      expect(updateLocalAgentSettingsRequestSchema.safeParse({ expectedEffort }).success).toBe(
        false,
      );
    }
    for (const expectedModel of [null, "astra"]) {
      const update = { expectedModel, effort: "high" };
      expect(updateLocalAgentSettingsRequestSchema.parse(update)).toEqual(update);
      expect(updateLocalAgentSettingsRequestSchema.safeParse({ expectedModel }).success).toBe(
        false,
      );
    }
    expect(updateLocalAgentSettingsRequestSchema.parse({ effort: "high" })).toEqual({
      effort: "high",
    });
  });
  it("distinguishes an invalidated model list from an ordinary fetch failure", () => {
    const failed = { source: "preset", models: [], efforts: [], error: "unavailable" };
    expect(localAgentModelsResponseSchema.parse(failed)).toEqual(failed);
    const invalidated = { ...failed, configurationChanged: true };
    expect(localAgentModelsResponseSchema.parse(invalidated)).toEqual(invalidated);
    const partial = { ...failed, defaultModelUnknown: true };
    expect(localAgentModelsResponseSchema.parse(partial)).toEqual(partial);
    for (const configuredModel of ["astra", null]) {
      const list = { ...failed, configuredModel };
      expect(localAgentModelsResponseSchema.parse(list)).toEqual(list);
    }
  });

  it("distinguishes an unset Codex model from an omitted effort precondition", () => {
    const values = { model_reasoning_effort: "high" };
    for (const request of [
      { values },
      { values, expectedModel: null },
      { values, expectedModel: "astra" },
    ])
      expect(updateRuntimeConfigFieldsRequestSchema.parse(request)).toEqual(request);
  });

  it("keeps an optional launch effort and validates it like a settings change", () => {
    const request = { provider: "codex", name: "fixture", access: "read-only" };
    expect(createLocalAgentRequestSchema.parse(request)).toEqual(request);
    for (const expectedDefaultModel of [null, "astra"]) {
      const launch = { ...request, effort: "high", expectedDefaultModel, previewRoomId: "build" };
      expect(createLocalAgentRequestSchema.parse(launch)).toEqual(launch);
    }
    expect(createLocalAgentRequestSchema.parse({ ...request, effort: " ultra " })).toEqual({
      ...request,
      effort: "ultra",
    });
    for (const effort of ["", "a".repeat(33), "--high", "medium high", 1]) {
      expect(createLocalAgentRequestSchema.safeParse({ ...request, effort }).success).toBe(false);
    }
  });

  it("orders the new Codex choices after max without adding them to other runtimes", () => {
    expect(runtimeReasoningEfforts("codex").slice(-3)).toEqual(["max", "ultra", "persistent"]);
    expect(sortReasoningEfforts(["persistent", "ultra", "max", "ultra"])).toEqual([
      "max",
      "ultra",
      "persistent",
    ]);
    expect(runtimeReasoningEfforts("copilot")).not.toContain("ultra");
    expect(runtimeReasoningEfforts("hermes")).not.toContain("persistent");
  });

  it("supports agy with its ordered effort levels", () => {
    expect(supportsReasoningEffort("agy")).toBe(true);
    expect(runtimeReasoningEfforts("agy")).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(RUNTIME_REASONING_EFFORTS.agy).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(supportsReasoningEffort("gemini")).toBe(false);
    expect(runtimeReasoningEfforts("gemini")).toEqual([]);
  });

  it("sorts reasoning efforts from lowest to highest with unknown levels last", () => {
    expect(sortReasoningEfforts(["xhigh", "low", "high", "medium", "low"])).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });
});

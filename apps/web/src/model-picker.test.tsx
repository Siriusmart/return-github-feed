// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation, LocalAgentModelsResponse } from "@superhive/protocol";
import { InvocationChips } from "./invocations";
import { FILTER_PANEL_MAX_HEIGHT } from "./select";
import {
  EffortPicker,
  ModelPicker,
  RetryModelDialog,
  effortChoices,
  fitEffort,
  formatContext,
  preserveModelEfforts,
  referenceEfforts,
} from "./model-picker";

afterEach(cleanup);

const at = "2026-11-14T13:00:00.000Z";
const failed: Invocation = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  messageId: "m",
  agentId: "a",
  agentName: "rd-codex",
  requesterName: "rd",
  requesterType: "human",
  status: "failed",
  attempts: 1,
  createdAt: at,
  updatedAt: at,
};
const chipProps = {
  participants: [],
  canJumpTo: () => true,
  onJump: vi.fn(),
  onRetry: vi.fn(),
  onCancel: vi.fn(),
  onExtend: vi.fn(),
};

describe("换个模型重试", () => {
  it("shows the button only on failed tasks, and only to the owner", () => {
    const onRetryWithModel = vi.fn();
    const { rerender } = render(
      <InvocationChips {...chipProps} invocations={[failed]} onRetryWithModel={onRetryWithModel} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "换个模型重试 @rd-codex" }));
    expect(onRetryWithModel).toHaveBeenCalledWith(failed);
    // 普通「重试」还在
    expect(screen.getByRole("button", { name: /^重试 @rd-codex/ })).toBeTruthy();

    rerender(
      <InvocationChips
        {...chipProps}
        invocations={[failed]}
        isOwner={false}
        onRetryWithModel={onRetryWithModel}
      />,
    );
    expect(screen.queryByRole("button", { name: /换个模型重试/ })).toBeNull();
    rerender(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, status: "completed" }]}
        onRetryWithModel={onRetryWithModel}
      />,
    );
    expect(screen.queryByRole("button", { name: /换个模型重试/ })).toBeNull();
  });

  it("says under the buttons what retrying will do", () => {
    render(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, detail: "x", detailText: { key: "bridge.transientFailed" } }]}
        onRetryWithModel={vi.fn()}
      />,
    );
    const note = screen.getByText("还没开始执行，重试安全");
    expect(note.className).toBe("invocation-consequence");
    // 读屏读按钮时一并读出后果
    expect(
      screen.getByRole("button", { name: /^重试 @rd-codex/ }).getAttribute("aria-describedby"),
    ).toBe(note.id);
    // 悬停提示的说明接在后果后面
    expect(
      screen
        .getByRole("button", { name: "换个模型重试 @rd-codex" })
        .getAttribute("aria-describedby")
        ?.split(" ")[0],
    ).toBe(note.id);
  });

  it("retries once with a model picked from the runtime's list", async () => {
    const onRetry = vi.fn();
    const load = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "gpt-a", isDefault: true }, { id: "gpt-b" }],
      efforts: [],
    }));
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentModel="gpt-a"
        load={load}
        onRetry={onRetry}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("只对这一次重试生效，之后还是用它设置里的模型 gpt-a。")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "重试" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const picker = screen.getByRole("combobox", { name: "模型" });
    await waitFor(() => expect((picker as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(picker);
    // 换模型重试没有「运行时默认」这一项
    expect(screen.queryByRole("option", { name: /运行时默认/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /^gpt-b/ }));
    fireEvent.click(screen.getByRole("button", { name: "用 gpt-b 重试" }));
    expect(onRetry).toHaveBeenCalledWith("gpt-b", "");
  });

  it("retries once with only a different reasoning effort", async () => {
    const onRetry = vi.fn();
    const load = vi.fn(async () => ({
      source: "preset" as const,
      models: [{ id: "opus" }],
      efforts: ["low", "medium", "high", "xhigh", "max"],
    }));
    render(
      <RetryModelDialog
        agentName="rd-claude"
        currentModel="opus"
        load={load}
        onRetry={onRetry}
        onClose={() => undefined}
      />,
    );
    const effort = await screen.findByRole("combobox", { name: "思考强度" });
    expect(effort.textContent).toContain("不换");
    fireEvent.click(effort);
    fireEvent.click(screen.getByRole("option", { name: /^最高 · max/ }));
    fireEvent.click(screen.getByRole("button", { name: "用 最高 · max 思考强度重试" }));
    expect(onRetry).toHaveBeenCalledWith("", "max");
  });

  it.each([
    ["Ultra", "ultra"],
    ["持续推理", "persistent"],
  ])("retries at %s without converting it to max", async (label, effort) => {
    const onRetry = vi.fn();
    const load = async () => ({
      source: "runtime" as const,
      models: [{ id: "astra", efforts: ["medium", "ultra", "persistent"] }],
      efforts: ["medium", "max", "ultra", "persistent"],
    });
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentModel="astra"
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("combobox", { name: "思考强度" }));
    expect(screen.queryByRole("option", { name: /max/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: new RegExp(label) }));
    fireEvent.click(screen.getByRole("button", { name: /思考强度重试/ }));
    expect(onRetry).toHaveBeenCalledWith("", effort);
  });

  const retryModels = {
    source: "runtime" as const,
    models: [
      { id: "astra", isDefault: true, efforts: ["high", "ultra"] },
      { id: "small", efforts: ["high"] },
    ],
    efforts: ["high", "ultra"],
  };

  function liveRetry(
    load: (refresh: boolean) => Promise<LocalAgentModelsResponse> = async () => retryModels,
    initialModel: string | null = "astra",
    initialEffort: string | null = null,
  ) {
    const onRetry = vi.fn();
    const dialog = (currentModel: string | null, currentEffort: string | null) => (
      <RetryModelDialog
        agentName="rd-codex"
        currentModel={currentModel}
        currentEffort={currentEffort}
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />
    );
    const view = render(dialog(initialModel, initialEffort));
    return {
      snapshot: (model: string | null, effort: string | null = null) =>
        view.rerender(dialog(model, effort)),
      onRetry,
      effort: () => screen.findByRole("combobox", { name: "思考强度" }),
    };
  }

  it.each(["missing", "no-levels", "partial"])(
    "does not reuse an effort when a member snapshot changes to a %s model",
    async (mode) => {
      const load = vi.fn(async (refresh: boolean): Promise<LocalAgentModelsResponse> => {
        if (refresh) return { ...retryModels, models: [{ id: "gpt-5.5", efforts: ["high"] }] };
        if (mode === "missing") return retryModels;
        return {
          ...retryModels,
          models: [...retryModels.models, { id: "gpt-5.5" }],
          ...(mode === "partial" && { error: "partial" }),
        };
      });
      const { snapshot, onRetry, effort } = liveRetry(load);
      fireEvent.click(await effort());
      fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
      snapshot("gpt-5.5");
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).not.toHaveBeenCalled();
      expect(await effort()).toHaveProperty("disabled", true);
      expect(screen.getByText(/暂时无法确认模型支持的档位/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      fireEvent.click(await effort());
      expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /high/ }));
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).toHaveBeenCalledWith("", "high");
    },
  );

  it("keeps a compatible choice when switching back to the same member model", async () => {
    const { onRetry, effort } = liveRetry();
    await effort();
    const model = () => screen.getByRole("combobox", { name: "模型" });
    fireEvent.click(model());
    fireEvent.click(screen.getByRole("option", { name: "small" }));
    fireEvent.click(await effort());
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    fireEvent.click(model());
    fireEvent.click(screen.getByRole("option", { name: /手动输入/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "模型名" }), { target: { value: "" } });
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("", "high");
  });

  it("requires a fresh choice if an implicit member model changes and returns", async () => {
    const load = vi.fn(async () => retryModels);
    const { snapshot, onRetry, effort } = liveRetry(load, null);
    fireEvent.click(await effort());
    fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
    for (const next of ["small", null]) {
      snapshot(next);
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).not.toHaveBeenCalled();
    }
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("closes the old effort menu when the member model changes, including during a refresh", async () => {
    let release!: (data: LocalAgentModelsResponse) => void;
    const load = async (refresh: boolean) =>
      refresh ? new Promise<LocalAgentModelsResponse>((done) => (release = done)) : retryModels;
    const { snapshot, onRetry, effort } = liveRetry(load);
    fireEvent.click(await effort());
    snapshot("gpt-5.5");
    expect(screen.queryByRole("listbox")).toBeNull();
    snapshot("astra");
    fireEvent.click(await effort());
    fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    snapshot("gpt-5.5");
    release(retryModels);
    expect(await effort()).toHaveProperty("disabled", true);
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("rechecks a changed inherited effort while preserving an explicit retry choice", async () => {
    const { snapshot, onRetry, effort } = liveRetry(undefined, "astra", "high");
    await effort();
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: "small" }));
    snapshot("astra", "ultra");
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    snapshot("gpt-5.5", "ultra");
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("small", "high");
  });

  it("does not silently carry a member effort into a typed model missing from the catalog", async () => {
    const { snapshot, onRetry, effort } = liveRetry();
    fireEvent.click(await effort());
    fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /手动输入/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "模型名" }), {
      target: { value: "gpt-5.5" },
    });
    expect(screen.getByRole("combobox", { name: "思考强度" }).textContent).toContain("不换");
    snapshot("astra", "ultra");
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("gpt-5.5", "high");
  });

  const withSmall = {
    ...retryModels,
    efforts: ["high", "xhigh", "ultra"],
    models: [...retryModels.models, { id: "gpt-5.5", efforts: ["high", "xhigh"] }],
  };

  async function manualRetry(initial: LocalAgentModelsResponse, inherited: string | null = null) {
    let release!: (data: LocalAgentModelsResponse) => void;
    const load = async (refresh: boolean) =>
      refresh ? new Promise<LocalAgentModelsResponse>((done) => (release = done)) : initial;
    const { onRetry, effort, snapshot } = liveRetry(load, "astra", inherited);
    const choose = async (level: RegExp) => {
      fireEvent.click(await effort());
      fireEvent.click(screen.getByRole("option", { name: level }));
    };
    await choose(/^Ultra$/);
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /手动输入/ }));
    return {
      onRetry,
      choose,
      snapshot,
      submit: () => fireEvent.submit(screen.getByRole("dialog")),
      type: (model = "gpt-5.5") =>
        fireEvent.change(screen.getByRole("textbox", { name: "模型名" }), {
          target: { value: model },
        }),
      refresh: () => fireEvent.click(screen.getByRole("button", { name: "刷新" })),
      finish: (result: LocalAgentModelsResponse) => act(async () => release(result)),
    };
  }

  it.each(
    ["before", "during", "after"].flatMap((when) =>
      [false, true].map((listed) => ({ when, listed })),
    ),
  )(
    "drops a carried level for a model omitted on refresh (typed $when, initially listed $listed)",
    async ({ when, listed }) => {
      const retry = await manualRetry(listed ? withSmall : retryModels);
      if (when === "before") retry.type();
      retry.refresh();
      if (when === "during") retry.type();
      retry.submit();
      expect(retry.onRetry).not.toHaveBeenCalled();
      await retry.finish(retryModels);
      if (when === "after") retry.type();
      retry.submit();
      expect(retry.onRetry).toHaveBeenCalledWith("gpt-5.5", "");
    },
  );

  it.each(["complete", "offline", "partial"])(
    "fits a model entered during refresh to verified levels (%s)",
    async (mode) => {
      const retry = await manualRetry(withSmall);
      retry.refresh();
      retry.type();
      await retry.finish(
        mode === "complete"
          ? withSmall
          : {
              source: "runtime",
              models: mode === "offline" ? [] : [{ id: "gpt-5.5" }],
              efforts: [],
              error: "unavailable",
            },
      );
      retry.submit();
      expect(retry.onRetry).toHaveBeenCalledWith("gpt-5.5", "xhigh");
    },
  );

  it("keeps a manual choice for its own model but never silently inherits an unverified effort", async () => {
    const retry = await manualRetry(retryModels, "ultra");
    retry.refresh();
    retry.type();
    retry.snapshot("small", "ultra");
    await retry.finish(retryModels);
    retry.submit();
    expect(retry.onRetry).not.toHaveBeenCalled();
    await retry.choose(/high/);
    retry.refresh();
    await retry.finish(retryModels);
    retry.submit();
    expect(retry.onRetry).toHaveBeenCalledWith("gpt-5.5", "high");
  });

  it("does not fall back to implicit inheritance when all per-model levels disappear", async () => {
    const retry = await manualRetry(retryModels, "ultra");
    retry.refresh();
    retry.type();
    await retry.finish({ ...retryModels, models: [{ id: "astra" }] });
    retry.submit();
    expect(retry.onRetry).not.toHaveBeenCalled();
    await retry.choose(/high/);
    retry.submit();
    expect(retry.onRetry).toHaveBeenCalledWith("gpt-5.5", "high");
  });

  it.each(["astra", null])(
    "blocks an effort-only retry if a full refresh drops all levels for member model %s",
    async (member) => {
      const load = async (refresh: boolean) =>
        refresh ? { ...retryModels, models: [{ id: "astra", isDefault: true }] } : retryModels;
      const retry = liveRetry(load, member);
      fireEvent.click(await retry.effort());
      fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await retry.effort();
      fireEvent.submit(screen.getByRole("dialog"));
      expect(retry.onRetry).not.toHaveBeenCalled();
    },
  );

  it("continues carrying a shared effort if the runtime never lists per-model levels", async () => {
    const generic = { ...retryModels, models: [{ id: "astra" }, { id: "small" }] };
    const retry = await manualRetry(generic);
    retry.refresh();
    retry.type("small");
    await retry.finish(generic);
    retry.submit();
    expect(retry.onRetry).toHaveBeenCalledWith("small", "ultra");
  });

  it("rechecks a fitted level when switching back instead of reviving the original choice", async () => {
    const retry = await manualRetry(withSmall);
    retry.type();
    retry.submit();
    expect(retry.onRetry).toHaveBeenCalledWith("gpt-5.5", "xhigh");
    retry.type("astra");
    retry.submit();
    expect(retry.onRetry).toHaveBeenLastCalledWith("astra", "high");
  });

  it("checks a return to the member model when the input is cleared during refresh", async () => {
    const retry = await manualRetry(retryModels);
    retry.type("astra");
    retry.snapshot("small");
    retry.refresh();
    retry.type("");
    await retry.finish(retryModels);
    retry.submit();
    expect(retry.onRetry).toHaveBeenCalledWith("", "high");
  });

  it("checks the inherited agent effort when retrying with only a different model", async () => {
    const onRetry = vi.fn();
    const load = async () => ({
      source: "runtime" as const,
      models: [
        { id: "astra", efforts: ["ultra"] },
        { id: "small", efforts: ["low", "high"] },
        { id: "fixed", efforts: [] },
      ],
      efforts: ["low", "high", "ultra"],
    });
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentModel="astra"
        currentEffort="ultra"
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    const model = screen.getByRole("combobox", { name: "模型" });
    await waitFor(() => expect(model).toHaveProperty("disabled", false));
    const pick = (id: string) => {
      fireEvent.click(model);
      fireEvent.click(screen.getByRole("option", { name: id }));
    };
    const submit = () => fireEvent.submit(screen.getByRole("dialog"));
    pick("fixed");
    expect(screen.getByRole("button", { name: "用 fixed 重试" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/跟随 CLI/).textContent).toContain("Ultra");
    submit();
    pick("small");
    expect(screen.getByRole("button", { name: "用 small 重试" })).toHaveProperty("disabled", true);
    submit();
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    submit();
    expect(onRetry).toHaveBeenCalledWith("small", "high");
    pick("fixed");
    submit();
    expect(onRetry).toHaveBeenCalledTimes(1);
    pick("astra");
    submit();
    expect(onRetry).toHaveBeenLastCalledWith("astra", "");
  });

  it("blocks stale retry effort while refreshing and after losing model support", async () => {
    const onRetry = vi.fn();
    const data = {
      source: "runtime" as const,
      models: [{ id: "test", efforts: ["ultra"] }],
      efforts: ["ultra"],
    };
    let finish!: (result: typeof data) => void;
    const load = async (refresh: boolean) =>
      refresh
        ? new Promise<typeof data>((resolve) => {
            finish = resolve;
          })
        : data;
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentModel="test"
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("combobox", { name: "思考强度" }));
    fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
    finish({ ...data, models: [{ id: "test", efforts: [] }] });
    await screen.findByText(/当前模型不支持 ultra/);
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each(["offline", "empty", "preset", "gateway"])(
    "keeps a retry effort and the inherited-effort guard on a failed refresh (%s)",
    async (failure) => {
      const onRetry = vi.fn();
      const load = async (refresh: boolean): Promise<LocalAgentModelsResponse> => {
        if (!refresh)
          return {
            source: "runtime",
            models: [{ id: "small", efforts: ["low", "high"] }],
            efforts: ["low", "high", "ultra"],
          };
        if (failure === "offline") throw new Error("offline");
        return {
          source: failure === "gateway" ? "runtime" : "preset",
          models: failure === "empty" ? [] : [{ id: "small" }],
          efforts: failure === "empty" ? [] : ["low", "high", "ultra"],
          error: "offline",
        };
      };
      render(
        <RetryModelDialog
          agentName="rd-codex"
          currentModel="astra"
          currentEffort="ultra"
          load={load}
          onRetry={onRetry}
          onClose={vi.fn()}
        />,
      );
      await screen.findByRole("combobox", { name: "思考强度" });
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      fireEvent.click(screen.getByRole("option", { name: "small" }));
      const effort = () => screen.getByRole("combobox", { name: "思考强度" });
      fireEvent.click(effort());
      fireEvent.click(screen.getByRole("option", { name: /high/ }));
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await screen.findByRole("combobox", { name: "思考强度" });
      if (failure !== "gateway") expect(screen.getByText(/offline/)).toBeTruthy();
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).toHaveBeenCalledWith("small", "high");
      expect(effort().textContent).toContain("high");
      fireEvent.click(effort());
      expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /不换/ }));
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps manual entry on an initial local model load failure", async () => {
    const onRetry = vi.fn();
    render(
      <RetryModelDialog
        agentName="local"
        load={async () => {
          throw new Error("offline");
        }}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "模型名" }), {
      target: { value: "manual" },
    });
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("manual", "");
  });

  it("requires a refresh when offline and a saved effort cannot be checked or changed", async () => {
    const onRetry = vi.fn();
    render(
      <RetryModelDialog
        agentName="local"
        currentEffort="ultra"
        load={async () => {
          throw new Error("offline");
        }}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "模型名" }), {
      target: { value: "manual" },
    });
    expect(screen.getByText(/请刷新模型列表后再重试/)).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "思考强度" })).toBeNull();
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("requires a fresh list after configuration churn, even if the next refresh is offline", async () => {
    const onRetry = vi.fn();
    const changed: LocalAgentModelsResponse = {
      source: "preset",
      error: "changed",
      configurationChanged: true,
      models: [],
      efforts: [],
    };
    const stable: LocalAgentModelsResponse = {
      source: "runtime",
      models: [{ id: "small", efforts: ["high"] }],
      efforts: ["high", "ultra"],
    };
    const preset = { ...stable, source: "preset" as const, error: "gateway unavailable" };
    expect(preserveModelEfforts(changed, preset)).toBe(changed);
    const verified = { ...preset, models: [{ id: "small", isDefault: true, efforts: ["high"] }] };
    expect(preserveModelEfforts(changed, verified)).toBe(verified);
    const load = vi
      .fn<() => Promise<LocalAgentModelsResponse>>()
      .mockResolvedValueOnce(stable)
      .mockResolvedValueOnce(changed)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(stable);
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentEffort="ultra"
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("combobox", { name: "思考强度" });
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: "small" }));
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    for (let i = 0; i < 2; i++) {
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await screen.findByText(/模型配置已变更/);
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByRole("combobox", { name: "思考强度" });
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("small", "high");
  });

  const names = [{ id: "astra" }, { id: "gpt-5.5" }];
  const cli = { layers: [], fallback: "model" as const };
  const changed = { ...cli, defaultModel: "new" };
  it.each([
    { source: "runtime", models: names },
    { source: "preset", models: names, cliEffort: cli },
    { source: "runtime", models: names, cliEffort: changed },
    { source: "preset", models: [{ id: "new", isDefault: true }], cliEffort: changed },
    { source: "preset", models: [], cliEffort: changed },
  ] satisfies Partial<LocalAgentModelsResponse>[])(
    "blocks effort-only retries after losing the default model or its levels on a $source error (#$#)",
    async (partial) => {
      const onRetry = vi.fn();
      const astra = { id: "astra", efforts: ["high", "ultra"] };
      const small = { id: "gpt-5.5", efforts: ["high"] };
      const stable: LocalAgentModelsResponse = {
        source: "runtime",
        models: [{ ...astra, isDefault: true }, small],
        efforts: ["high", "ultra"],
        cliEffort: { layers: [], fallback: "model", defaultModel: "astra" },
      };
      const load = vi
        .fn<() => Promise<LocalAgentModelsResponse>>()
        .mockResolvedValueOnce(stable)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({
          ...partial,
          error: "model/list timeout",
          efforts: stable.efforts,
        })
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue({
          ...stable,
          cliEffort: { layers: [], fallback: "model" },
          models: [astra, { ...small, isDefault: true }],
        });
      render(
        <RetryModelDialog agentName="rd-codex" load={load} onRetry={onRetry} onClose={vi.fn()} />,
      );
      fireEvent.click(await screen.findByRole("combobox", { name: "思考强度" }));
      fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
      const retry = () => screen.getByRole("button", { name: /思考强度重试/ });
      // 纯网络故障没有提供任何配置变化信息，仍可按已确认的默认模型重试。
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await screen.findByRole("combobox", { name: "思考强度" });
      expect(retry()).toHaveProperty("disabled", false);
      for (let i = 0; i < 2; i++) {
        fireEvent.click(screen.getByRole("button", { name: "刷新" }));
        await screen.findByRole("combobox", { name: "思考强度" });
        fireEvent.submit(screen.getByRole("dialog"));
        expect(onRetry).not.toHaveBeenCalled();
        expect(retry()).toHaveProperty("disabled", true);
        expect(screen.getByText(/暂时无法确认默认模型/)).toBeTruthy();
      }
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      fireEvent.click(await screen.findByRole("combobox", { name: "思考强度" }));
      expect(screen.queryByText(/暂时无法确认默认模型/)).toBeNull();
      expect(retry()).toHaveProperty("disabled", true);
      fireEvent.click(screen.getByRole("option", { name: /high/ }));
      fireEvent.click(retry());
      expect(onRetry).toHaveBeenCalledWith("", "high");
    },
  );

  it.each([undefined, "small"])(
    "accepts an explicit retry or agent model despite an unknown default (agent %s)",
    async (currentModel) => {
      const onRetry = vi.fn();
      const load = async (): Promise<LocalAgentModelsResponse> => ({
        source: "runtime",
        models: [{ id: "small", efforts: ["high"] }],
        efforts: ["high", "ultra"],
        error: "model/list timeout",
        defaultModelUnknown: true,
      });
      render(
        <RetryModelDialog
          agentName="rd-codex"
          currentModel={currentModel}
          load={load}
          onRetry={onRetry}
          onClose={vi.fn()}
        />,
      );
      const picker = await screen.findByRole("combobox", { name: "思考强度" });
      if (!currentModel) {
        expect(picker).toHaveProperty("disabled", true);
        fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
        fireEvent.click(screen.getByRole("option", { name: "small" }));
      }
      expect(screen.queryByText(/暂时无法确认默认模型/)).toBeNull();
      fireEvent.click(picker);
      expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /high/ }));
      fireEvent.submit(screen.getByRole("dialog"));
      expect(onRetry).toHaveBeenCalledWith(currentModel ? "" : "small", "high");
    },
  );

  it("does not silently inherit an unverified effort when only the gateway list loads", async () => {
    const onRetry = vi.fn();
    const load = async (refresh: boolean): Promise<LocalAgentModelsResponse> => ({
      source: "runtime",
      models: [{ id: "small", ...(refresh && { efforts: ["high"] }) }],
      efforts: ["high", "ultra"],
      ...(!refresh && { error: "Codex model/list failed" }),
    });
    render(
      <RetryModelDialog
        agentName="rd-codex"
        currentEffort="ultra"
        load={load}
        onRetry={onRetry}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("combobox", { name: "思考强度" });
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: "small" }));
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    fireEvent.click(await screen.findByRole("combobox", { name: "思考强度" }));
    expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("small", "high");
  });

  it("ignores an old local list after switching to manual entry and back", async () => {
    let finish!: (result: LocalAgentModelsResponse) => void;
    const pending = new Promise<LocalAgentModelsResponse>((resolve) => {
      finish = resolve;
    });
    const props = { agentName: "rd-codex", onRetry: vi.fn(), onClose: vi.fn() };
    const load = vi
      .fn<() => Promise<LocalAgentModelsResponse>>()
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ source: "runtime", models: [{ id: "small" }], efforts: ["high"] });
    const { rerender } = render(<RetryModelDialog {...props} load={load} />);
    rerender(<RetryModelDialog {...props} />);
    expect(screen.getByRole("textbox", { name: "模型名" })).toBeTruthy();
    rerender(<RetryModelDialog {...props} load={load} />);
    await screen.findByRole("combobox", { name: "思考强度" });
    await act(async () => {
      finish({ source: "runtime", models: [{ id: "astra" }], efforts: ["ultra"] });
    });
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    expect(screen.getByRole("option", { name: /high/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
  });

  it("keeps a names-only gateway response distinct from a generic preset across repeated outages", () => {
    const partial: LocalAgentModelsResponse = {
      source: "runtime",
      models: [{ id: "small", isDefault: true }],
      efforts: ["low", "high", "ultra"],
      cliEffort: { fallback: "model", layers: [], defaultModel: "small" },
      error: "model/list timeout",
    };
    const offline: LocalAgentModelsResponse = {
      source: "preset",
      models: [],
      efforts: [],
      error: "offline",
    };
    const merged = preserveModelEfforts(partial, offline);
    expect(merged).toEqual({ ...partial, error: "offline" });
    expect(preserveModelEfforts(merged, offline)).toEqual(merged);
    expect(preserveModelEfforts(offline, partial)).toEqual(partial);
  });

  it("only fills missing capabilities on partial errors, respecting a changed default and explicit empty levels", () => {
    const previous: LocalAgentModelsResponse = {
      source: "runtime",
      models: [
        { id: "astra", efforts: ["ultra"], isDefault: true },
        { id: "small", efforts: ["high"] },
      ],
      efforts: ["high", "ultra"],
      cliEffort: { layers: [], fallback: "model", defaultModel: "astra" },
    };
    const next: LocalAgentModelsResponse = {
      source: "preset",
      error: "partial",
      models: [{ id: "small", efforts: [], isDefault: true }],
      efforts: ["high", "ultra"],
    };
    const result = preserveModelEfforts(previous, next);
    expect(fitEffort(result, "", "ultra")).toBe("");
    expect(effortChoices(result, "astra").efforts).toEqual(["ultra"]);
    expect(result.models.filter((item) => item.isDefault)).toEqual(next.models);
    expect(preserveModelEfforts(previous, { ...next, error: undefined }).models).toEqual(
      next.models,
    );
    expect(preserveModelEfforts(undefined, next)).toBe(next);
    const partial = preserveModelEfforts(result, {
      ...next,
      models: [{ id: "astra" }],
      cliEffort: { layers: [], fallback: "model" },
    });
    expect(partial.defaultModelUnknown).toBe(true);
    expect(partial.cliEffort?.defaultModel).toBeUndefined();
    expect(partial.models.some((item) => item.isDefault)).toBe(false);
    expect(effortChoices(partial, "small").efforts).toEqual([]);
    expect(effortChoices(partial, "astra").efforts).toEqual(["ultra"]);
  });

  it("asks for a typed model name when the agent is not on this computer", () => {
    const onRetry = vi.fn();
    render(<RetryModelDialog agentName="remote" onRetry={onRetry} onClose={() => undefined} />);
    expect(
      screen.getByText("这个 Agent 不在这台电脑上，拿不到它的模型列表，请手动输入模型名。"),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "模型名" }), {
      target: { value: "claude-opus-5-5" },
    });
    fireEvent.submit(screen.getByRole("dialog"));
    expect(onRetry).toHaveBeenCalledWith("claude-opus-5-5", "");
  });
});

describe("可能需要配置代理", () => {
  it("links network failures of local agents to the proxy settings", () => {
    const open = vi.fn();
    const onOpenProxySettings = vi.fn((invocation: Invocation) =>
      invocation.agentName === "rd-codex" ? open : undefined,
    );
    const { rerender } = render(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, failure: "network" }]}
        onOpenProxySettings={onOpenProxySettings}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "@rd-codex 连不上模型服务，打开网络代理设置" }),
    );
    expect(open).toHaveBeenCalled();
    // 自动重试等网络恢复时也给
    rerender(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, status: "running", failure: "network" }]}
        onOpenProxySettings={onOpenProxySettings}
      />,
    );
    expect(screen.getByRole("button", { name: /打开网络代理设置/ })).toBeTruthy();
    // 别的失败原因、远程 Agent（拿不到处理函数）都不给
    rerender(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, failure: "auth" }]}
        onOpenProxySettings={onOpenProxySettings}
      />,
    );
    expect(screen.queryByRole("button", { name: /打开网络代理设置/ })).toBeNull();
    rerender(
      <InvocationChips
        {...chipProps}
        invocations={[{ ...failed, agentName: "remote", failure: "network" }]}
        onOpenProxySettings={onOpenProxySettings}
      />,
    );
    expect(screen.queryByRole("button", { name: /打开网络代理设置/ })).toBeNull();
  });
});

describe("ModelPicker hint", () => {
  const aliases = [{ id: "opus" }, { id: "sonnet" }];
  const efforts = ["low", "high"];
  const hint = (data: Parameters<typeof ModelPicker>[0]["data"]) => {
    cleanup();
    const { container } = render(
      <ModelPicker data={data} value="" onChange={() => undefined} allowDefault />,
    );
    return container.querySelector(".agent-mcp-hint")?.textContent ?? null;
  };

  it("says nothing for a full list from the runtime", () => {
    expect(hint({ source: "runtime", models: aliases, efforts })).toBeNull();
  });

  it("reports the unreadable configuration when the catalog is available", () => {
    expect(
      hint({
        source: "runtime",
        models: aliases,
        efforts,
        error: "invalid configuration",
        defaultModelUnknown: true,
        cliEffort: { fallback: "model", layers: [], problems: ["~/.codex/config.toml"] },
      }),
    ).toContain("~/.codex/config.toml");
  });

  it("explains why only common choices are shown", () => {
    expect(hint({ source: "preset", models: aliases, efforts, presetReason: "oauth" })).toBe(
      "Claude 用账号登录、没有 API key，拉不到完整列表，下面是常用选项，也可以手动输入。",
    );
    expect(hint({ source: "preset", models: aliases, efforts, presetReason: "cloud" })).toContain(
      "Bedrock / Vertex",
    );
    expect(
      hint({ source: "preset", models: [{ id: "auto" }], efforts, presetReason: "login" }),
    ).toBe(
      "Copilot 还没登录 GitHub（在终端运行 copilot login），拉不到完整列表，下面是常用选项，也可以手动输入。",
    );
    expect(
      hint({ source: "preset", models: aliases, efforts, error: "api.example.com 返回 401" }),
    ).toBe("没能拉到完整的模型列表（api.example.com 返回 401），下面是常用选项，也可以手动输入。");
    expect(hint({ source: "preset", models: [], efforts, error: "spawn ENOENT" })).toBe(
      "没能从运行时拉到模型列表（spawn ENOENT），可以手动输入。",
    );
    expect(hint({ source: "preset", models: [{ id: "auto" }], efforts })).toBe(
      "这个运行时没有列模型的命令，下面是常用选项，也可以手动输入。",
    );
  });
});

describe("ModelPicker with models.dev info", () => {
  it("fills in the name and context window the CLI did not give, without hiding the id", () => {
    const data: LocalAgentModelsResponse = {
      source: "runtime",
      efforts: [],
      models: [
        {
          id: "gpt-6.1-sol",
          catalog: {
            id: "openai/gpt-6.1-sol",
            name: "GPT-6.1 Sol",
            vendor: "openai",
            contextWindow: 1_050_000,
          },
        },
        // CLI 报的名称、上下文优先
        {
          id: "zhipu-coding-plan/glm-5.3",
          label: "GLM-5.3",
          contextWindow: 200_000,
          catalog: {
            id: "zhipuai/glm-5.3",
            name: "GLM 5.3",
            vendor: "zhipuai",
            contextWindow: 1e6,
          },
        },
      ],
    };
    render(<ModelPicker data={data} value="" onChange={vi.fn()} aria-label="模型" />);
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    const texts = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(texts).toContain("GPT-6.1 Solgpt-6.1-sol · 上下文 1.1M");
    expect(texts).toContain("GLM-5.3zhipu-coding-plan/glm-5.3 · 上下文 200K");
    expect(formatContext(1_048_576)).toBe("1M");
    expect(formatContext(1_000_000)).toBe("1M");
    expect(formatContext(131_072)).toBe("128K");
  });

  it("writes 128000 and 256000 as 128K and 256K: whole thousands that 1024 also divides", () => {
    expect(formatContext(128_000)).toBe("128K");
    expect(formatContext(256_000)).toBe("256K");
    expect(formatContext(512_000)).toBe("512K");
    // 二进制写法的照旧按 1024 算
    expect(formatContext(131_072)).toBe("128K");
    expect(formatContext(262_144)).toBe("256K");
    expect(formatContext(32_768)).toBe("32K");

    const data: LocalAgentModelsResponse = {
      source: "runtime",
      efforts: [],
      models: [{ id: "gpt-4o", contextWindow: 128_000 }],
    };
    render(<ModelPicker data={data} value="" onChange={vi.fn()} aria-label="模型" />);
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    const texts = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(texts).toContain("gpt-4o上下文 128K");
  });
});

describe("ModelPicker with many models", () => {
  const many = {
    source: "runtime" as const,
    efforts: [],
    // 拉到完整列表时的样子：没有 opus、sonnet、haiku 别名，opusplan 在最后
    models: [
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      ...Array.from({ length: 56 }, (_, index) => ({ id: `gw-model-${index + 1}` })),
      {
        id: "opusplan",
        label: "Opus Plan",
        description: "计划模式用 Opus、其余用 Sonnet；Hive 里只有只读 Agent 跑在计划模式",
      },
    ],
  };
  const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

  it("keeps the automatic model input through refresh until the name is committed", async () => {
    const onCommit = vi.fn();
    const view = (data: LocalAgentModelsResponse | undefined, value: string) => (
      <ModelPicker
        aria-label="模型"
        data={data}
        value={value}
        allowDefault
        onChange={vi.fn()}
        onCommit={onCommit}
      />
    );
    const { rerender } = render(view({ ...many, models: many.models.slice(0, 2) }, "other"));
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "gw-model-1" } });
    rerender(view(undefined, "gw-model-1"));
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
    rerender(view(many, "gw-model-1"));
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith("gw-model-1");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "模型名" })).toBeNull());
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("gw-model-1");
  });

  // 收起输入框会让下面的按钮上移，松手前就收起的话，正在点的那一下会落空
  it.each(["pointerUp", "pointerCancel"] as const)(
    "saves on blur but keeps the model input in place until the press ends (%s)",
    async (end) => {
      const onCommit = vi.fn();
      const view = (value: string) => (
        <>
          <ModelPicker
            aria-label="模型"
            data={{ ...many, models: many.models.slice(0, 2) }}
            value={value}
            allowDefault
            onChange={vi.fn()}
            onCommit={onCommit}
          />
          <button>下面的按钮</button>
        </>
      );
      const { rerender } = render(view("other"));
      const input = screen.getByRole("textbox", { name: "模型名" });
      const below = screen.getByRole("button", { name: "下面的按钮" });
      act(() => input.focus());
      rerender(view("claude-haiku-5-5"));
      fireEvent.pointerDown(below);
      act(() => below.focus());
      expect(onCommit.mock.calls).toEqual([["claude-haiku-5-5"]]);
      await tick();
      expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
      fireEvent[end](below);
      expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
      await tick();
      expect(screen.queryByRole("textbox", { name: "模型名" })).toBeNull();
      expect(onCommit).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the model input when it regains focus before the press ends", async () => {
    const small = { ...many, models: many.models.slice(0, 2) };
    const view = (value: string) => (
      <ModelPicker aria-label="模型" data={small} value={value} allowDefault onChange={vi.fn()} />
    );
    const { rerender } = render(view("other"));
    const input = screen.getByRole("textbox", { name: "模型名" });
    act(() => input.focus());
    rerender(view("claude-haiku-5-5"));
    fireEvent.pointerDown(document.body);
    act(() => input.blur());
    act(() => input.focus());
    fireEvent.pointerUp(document.body);
    await tick();
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
    act(() => input.blur());
    await tick();
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBeNull();
  });

  const open = (props: Partial<Parameters<typeof ModelPicker>[0]> = {}) => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <ModelPicker
        aria-label="模型"
        data={many}
        value=""
        allowDefault
        onChange={onChange}
        onCommit={onCommit}
        {...props}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    const filter = screen.getByRole("combobox", { name: "过滤模型" });
    return { onChange, onCommit, filter };
  };
  const optionNames = () =>
    screen
      .getAllByRole("option")
      .map((option) => option.querySelector(".select-option-text > span")!.textContent);

  it("puts focus in the filter box, the runtime default first and opusplan last with its note", () => {
    const { filter } = open();
    expect(document.activeElement).toBe(filter);
    const options = screen.getAllByRole("option");
    expect(optionNames().slice(0, 2)).toEqual(["运行时默认", "Claude Haiku 5.5"]);
    // 说明里写清是哪个具体模型：显示名加模型名
    expect(options[0]!.textContent).toBe("运行时默认现在是 Claude Opus 5.5 · claude-opus-5-5");
    expect(options.at(-1)!.textContent).toBe(
      "Opus Planopusplan · 计划模式用 Opus、其余用 Sonnet；Hive 里只有只读 Agent 跑在计划模式",
    );
    expect(options).toHaveLength(61);
    // 不再有单独的「手动输入…」
    expect(screen.queryByRole("option", { name: /手动输入/ })).toBeNull();
  });

  it("gives the filter panel more room than a plain select and says how many models there are", () => {
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
    try {
      const { filter } = open();
      const panel = filter.closest<HTMLElement>(".select-filter-panel")!;
      // jsdom 里触发框在 (0,0)：下方可用约 988px，面板按 520 封顶（普通下拉是 300）
      expect(panel.style.maxHeight).toBe(`${FILTER_PANEL_MAX_HEIGHT}px`);
      expect(filter.getAttribute("placeholder")).toBe("过滤 60 个模型，或输入模型名");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: innerHeight });
    }
  });

  it("filters by id or display name ignoring case, and picks with the arrow keys and Enter", () => {
    const { filter, onChange, onCommit } = open();
    fireEvent.change(filter, { target: { value: "OPUS 5" } });
    expect(optionNames()).toEqual(["Claude Opus 5.5", "使用「OPUS 5」"]);
    fireEvent.change(filter, { target: { value: "GW-MODEL-5" } });
    expect(optionNames()).toEqual([
      "gw-model-5",
      "gw-model-50",
      "gw-model-51",
      "gw-model-52",
      "gw-model-53",
      "gw-model-54",
      "gw-model-55",
      "gw-model-56",
      "使用「GW-MODEL-5」",
    ]);
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    fireEvent.keyDown(filter, { key: "ArrowUp" });
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("gw-model-50");
    expect(onCommit).toHaveBeenCalledWith("gw-model-50");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "模型" }));
  });

  it("offers the typed text as a model name when nothing matches", () => {
    const { filter, onCommit } = open();
    fireEvent.change(filter, { target: { value: "my-private-model" } });
    expect(optionNames()).toEqual(["使用「my-private-model」"]);
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith("my-private-model");
  });

  it("does not offer 「使用」 for an exact model name", () => {
    const { filter } = open();
    fireEvent.change(filter, { target: { value: "gw-model-56" } });
    expect(optionNames()).toEqual(["gw-model-56"]);
  });

  it("shows a typed model name on the trigger without a separate input box", () => {
    render(
      <ModelPicker
        aria-label="模型"
        data={many}
        value="my-private-model"
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain(
      "my-private-model",
    );
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBeNull();
  });

  it("closes with Esc and a click outside without closing the retry dialog", () => {
    const onClose = vi.fn();
    render(
      <RetryModelDialog
        agentName="rd-claude"
        load={async () => many}
        onRetry={() => undefined}
        onClose={onClose}
      />,
    );
    return waitFor(() =>
      expect((screen.getByRole("combobox", { name: "模型" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    ).then(() => {
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      const filter = screen.getByRole("combobox", { name: "过滤模型" });
      fireEvent.keyDown(filter, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("listbox")).toBeNull();
      // 选一个再重试：只对这一次生效
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      fireEvent.change(screen.getByRole("combobox", { name: "过滤模型" }), {
        target: { value: "gw-model-7" },
      });
      fireEvent.click(screen.getByRole("option", { name: /^gw-model-7$/ }));
      expect(screen.getByRole("button", { name: "用 gw-model-7 重试" })).toBeTruthy();
    });
  });

  it("shows an alias saved before as an old setting that still works", () => {
    const onChange = vi.fn();
    render(
      <ModelPicker aria-label="模型" data={many} value="opus" allowDefault onChange={onChange} />,
    );
    const trigger = screen.getByRole("combobox", { name: "模型" });
    expect(trigger.textContent).toBe("opus（旧设置）");
    expect(screen.getByRole("status").textContent).toBe(
      "opus 是 Claude Code 的别名，照常能用；建议改选具体模型。",
    );
    fireEvent.click(trigger);
    // 旧设置不算进模型个数
    expect(screen.getByRole("combobox", { name: "过滤模型" }).getAttribute("placeholder")).toBe(
      "过滤 60 个模型，或输入模型名",
    );
    const options = screen.getAllByRole("option");
    // 紧跟在「运行时默认」后面，选中标记在它上面
    expect(options[1]!.textContent).toContain("别名，指向哪个模型由 Claude Code 决定");
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: /^Claude Opus 5\.5/ }));
    expect(onChange).toHaveBeenCalledWith("claude-opus-5-5");
  });

  it("does not call an alias an old setting when only common choices are shown", () => {
    const preset = {
      source: "preset" as const,
      efforts: [],
      presetReason: "oauth" as const,
      models: [
        { id: "opus", label: "Opus" },
        { id: "sonnet", label: "Sonnet" },
      ],
    };
    render(<ModelPicker aria-label="模型" data={preset} value="opus" onChange={() => undefined} />);
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("Opus");
    expect(screen.queryByText(/旧设置/)).toBeNull();
    // 拉到的列表本来就有这个别名（网关自己列的）也不算旧设置
    cleanup();
    render(
      <ModelPicker
        aria-label="模型"
        data={{ ...many, models: [...many.models, { id: "sonnet" }] }}
        value="sonnet"
        onChange={() => undefined}
      />,
    );
    expect(screen.queryByText(/旧设置/)).toBeNull();
  });

  it("短列表加上「运行时默认」「手动输入…」超过 8 项也不带过滤框（正好 8 项是边界）", () => {
    // 运行时默认 + 7 个模型 = 8 项：短列表，再加「手动输入…」是 9 项
    render(
      <ModelPicker
        aria-label="模型"
        data={{ source: "preset", efforts: [], models: many.models.slice(0, 7) }}
        value=""
        allowDefault
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    expect(screen.getAllByRole("option")).toHaveLength(9);
    expect(screen.queryByRole("combobox", { name: /过滤/ })).toBeNull();
    expect(screen.getByRole("option", { name: /手动输入/ })).toBeTruthy();
    cleanup();
    // 运行时默认 + 8 个模型 = 9 项：带过滤框的长列表，手填在过滤框里，没有「手动输入…」
    render(
      <ModelPicker
        aria-label="模型"
        data={{ source: "preset", efforts: [], models: many.models.slice(0, 8) }}
        value=""
        allowDefault
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    expect(screen.getByRole("combobox", { name: "过滤模型" })).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(9);
    expect(screen.queryByRole("option", { name: /手动输入/ })).toBeNull();
  });

  it("列表还没拉到时触发框写「正在读取模型列表…」，有「运行时默认」也不冒充；默认值照常显示", () => {
    const { rerender } = render(
      <ModelPicker
        aria-label="模型"
        data={undefined}
        value="claude-opus-5-5"
        allowDefault
        onChange={() => undefined}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "模型" });
    expect(trigger.textContent).toContain("正在读取模型列表…");
    expect(trigger.textContent).not.toContain("运行时默认");
    expect(trigger.textContent).not.toContain("claude-opus-5-5");
    // 要求先显示当前值：照原样写出来
    rerender(
      <ModelPicker
        aria-label="模型"
        data={undefined}
        value="claude-opus-5-5"
        allowDefault
        showValueWhileLoading
        onChange={() => undefined}
      />,
    );
    expect(trigger.textContent).toContain("claude-opus-5-5");
    // 当前就是「运行时默认」：照常写出来
    rerender(
      <ModelPicker
        aria-label="模型"
        data={undefined}
        value=""
        allowDefault
        onChange={() => undefined}
      />,
    );
    expect(trigger.textContent).toContain("运行时默认");
  });

  it("keeps the plain list without a filter box for 8 options or fewer", () => {
    render(
      <ModelPicker
        aria-label="模型"
        data={{ source: "preset", efforts: [], models: many.models.slice(0, 4) }}
        value=""
        allowDefault
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    expect(screen.queryByRole("combobox", { name: "过滤模型" })).toBeNull();
    expect(screen.getByRole("option", { name: /手动输入/ })).toBeTruthy();
  });

  it("只在打开时拉一次模型：调用方每次渲染传新的 load 也不重拉（issue #24）", async () => {
    const load = vi.fn<(refresh: boolean) => Promise<LocalAgentModelsResponse>>(async () => ({
      source: "runtime",
      models: [{ id: "gpt-a", isDefault: true }],
      efforts: [],
    }));
    const dialog = () => (
      <RetryModelDialog
        agentName="rd-codex"
        currentModel="gpt-a"
        load={(refresh) => load(refresh)}
        onRetry={() => undefined}
        onClose={() => undefined}
      />
    );
    const view = render(dialog());
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i += 1) view.rerender(dialog());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(load.mock.calls).toEqual([[false]]);
  });
});

describe("思考强度按模型列", () => {
  const copilot: LocalAgentModelsResponse = {
    source: "runtime",
    efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    models: [
      { id: "auto", label: "Auto", efforts: [] },
      { id: "sonnet", isDefault: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "gemini", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
      { id: "kimi", efforts: ["low", "high", "max"] },
      { id: "old" },
    ],
  };

  it("only offers the levels the chosen model accepts", () => {
    render(<EffortPicker data={copilot} model="gemini" value="" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    const names = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(names.some((name) => name.includes("xhigh"))).toBe(true);
    expect(names.some((name) => name.includes("max"))).toBe(false);
  });

  it("says a model has no reasoning effort instead of offering levels", () => {
    render(<EffortPicker data={copilot} model="auto" value="" onChange={vi.fn()} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("这个模型不能调思考强度。")).toBeTruthy();
  });

  it("keeps an unsupported saved level visible with a warning so it can be changed", () => {
    render(<EffortPicker data={copilot} model="gemini" value="max" onChange={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("当前模型不支持 max");
  });

  it("steps down to the closest supported level when the model changes", () => {
    expect(fitEffort(copilot, "gemini", "max")).toBe("xhigh");
    expect(fitEffort(copilot, "kimi", "xhigh")).toBe("high");
    expect(fitEffort(copilot, "gemini", "none")).toBe("low");
    expect(fitEffort(copilot, "auto", "high")).toBe("");
    expect(fitEffort(copilot, "gemini", "high")).toBe("high");
    expect(fitEffort(copilot, "", "max")).toBe("max");
    expect(fitEffort(copilot, "gemini", "")).toBe("");
    // 没按模型列档位的（老版本 hive、其他运行时）不动
    expect(fitEffort(copilot, "old", "max")).toBe("max");
  });

  it("uses models.dev levels only as a hint when the runtime does not list them per model", () => {
    const claude: LocalAgentModelsResponse = {
      source: "runtime",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      models: [
        {
          id: "claude-haiku-9",
          catalog: {
            id: "anthropic/claude-haiku-9",
            name: "Claude Haiku 9",
            vendor: "anthropic",
            efforts: ["low", "medium", "high", "ultra"],
          },
        },
        { id: "claude-opus-9" },
      ],
    };
    // 只留运行时也接受的档位
    expect(referenceEfforts(claude, "claude-haiku-9")).toEqual(["low", "medium", "high"]);
    expect(referenceEfforts(claude, "claude-opus-9")).toBeUndefined();
    // 运行时自己按模型列了：不看 models.dev
    expect(
      referenceEfforts(
        {
          ...claude,
          models: [{ ...claude.models[0]!, efforts: ["low"] }],
        },
        "claude-haiku-9",
      ),
    ).toBeUndefined();
    // 不拦人：所有档位照样能选，没列的只加一句说明；换模型也不降档
    expect(fitEffort(claude, "claude-haiku-9", "max")).toBe("max");
    render(<EffortPicker data={claude} model="claude-haiku-9" value="max" onChange={vi.fn()} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(/参考 models.dev，这个模型有 low \/ medium \/ high/)).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "思考强度" }));
    const max = screen.getAllByRole("option").find((option) => option.textContent?.includes("max"));
    expect(max?.textContent).toContain("models.dev 没列这一档");
    expect(max?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("shows a visible loading line while the model list is being read", () => {
    render(<ModelPicker data={undefined} value="gemini" onChange={vi.fn()} allowDefault />);
    expect(screen.getByRole("status").textContent).toContain("正在向 CLI 读取模型列表");
  });
});

describe("跟随 CLI：直接写出 CLI 现在会用哪一档", () => {
  const USER = "~/.claude/settings.json";
  const claude = (cliEffort?: LocalAgentModelsResponse["cliEffort"]): LocalAgentModelsResponse => ({
    source: "runtime",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    models: [{ id: "claude-opus-5-5[1m]", label: "Claude Opus 5.5" }, { id: "claude-sonnet-4-5" }],
    ...(cliEffort ? { cliEffort } : {}),
  });
  const trigger = () => screen.getByRole("combobox", { name: "思考强度" });

  it("shows the level Claude Code really uses and why the old setting does not count", () => {
    const data = claude({
      layers: [{ source: USER, kind: "file", effort: "xhigh", legacy: true }],
      defaultModel: "claude-opus-5-5[1m]",
      fallback: "claude",
    });
    render(<EffortPicker data={data} model="" value="" onChange={vi.fn()} />);
    expect(trigger().textContent).toBe("中 · medium（跟随 CLI）");
    const hint = document.querySelector(".effort-follow-hint")?.textContent ?? "";
    expect(hint).toContain("用 Claude Opus 5.5 的默认档");
    expect(hint).toContain(`${USER} 里的 effortLevel = xhigh 是旧写法，Claude Opus 5.5 不认。`);
    // 怎么才能真用上 xhigh：悬停看
    expect(screen.getByText(/是旧写法/).getAttribute("aria-description")).toContain(
      "/effort xhigh",
    );
    fireEvent.click(trigger());
    expect(screen.getByRole("option", { name: /^跟随 CLI：现在是 中 · medium/ })).toBeTruthy();
  });

  it("names the file a level was read from, and follows the model picked in the form", () => {
    const data = claude({
      layers: [
        { source: ".claude/settings.json", kind: "file", models: { "claude-opus-5-5": "high" } },
        { source: USER, kind: "file", effort: "xhigh", legacy: true },
      ],
      fallback: "claude",
    });
    const view = render(
      <EffortPicker data={data} model="claude-opus-5-5[1m]" value="" onChange={vi.fn()} />,
    );
    expect(trigger().textContent).toBe("高 · high（跟随 CLI）");
    expect(document.querySelector(".effort-follow-hint")?.textContent).toBe(
      "读自 .claude/settings.json",
    );
    // 换成不支持思考强度的模型：直说 CLI 不传
    view.rerender(
      <EffortPicker data={data} model="claude-sonnet-4-5" value="" onChange={vi.fn()} />,
    );
    expect(trigger().textContent).toBe("跟随 CLI：这个模型不调强度");
    expect(document.querySelector(".effort-follow-hint")?.textContent).toBe(
      "这个模型不支持思考强度，CLI 不传",
    );
  });

  it("says plainly when the level cannot be read", () => {
    // 旧版 Server / 不在这台电脑上：根本没有 CLI 配置
    const view = render(<EffortPicker data={claude()} model="" value="" onChange={vi.fn()} />);
    expect(trigger().textContent).toBe("跟随 CLI（读不到档位）");
    expect(document.querySelector(".effort-follow-hint")?.textContent).toBe(
      "读不到 CLI 配置，不知道是哪一档",
    );
    // 配置文件坏了
    view.rerender(
      <EffortPicker
        data={claude({ layers: [], fallback: "unknown", problems: ["~/.omp/agent/config.yml"] })}
        model=""
        value=""
        onChange={vi.fn()}
      />,
    );
    expect(document.querySelector(".effort-follow-hint")?.textContent).toBe(
      "~/.omp/agent/config.yml 格式不对，读不出来",
    );
    // 坏的是其中一层：按别的层照样算得出，只补一句
    view.rerender(
      <EffortPicker
        data={claude({
          layers: [],
          defaultModel: "claude-opus-5-5[1m]",
          fallback: "claude",
          problems: [".claude/settings.local.json"],
        })}
        model=""
        value=""
        onChange={vi.fn()}
      />,
    );
    expect(trigger().textContent).toBe("中 · medium（跟随 CLI）");
    expect(document.querySelector(".effort-follow-hint")?.textContent).toContain(
      ".claude/settings.local.json 格式不对，CLI 会跳过它。",
    );
  });

  it("compares with what the last turn reported and says which one the next turn uses", () => {
    const data = claude({
      layers: [{ source: USER, kind: "file", effort: "xhigh", legacy: true }],
      fallback: "claude",
    });
    const view = render(
      <EffortPicker
        data={data}
        model="claude-opus-5-5[1m]"
        value=""
        reported={{ id: "claude-opus-5-5", effort: "max", at }}
        onChange={vi.fn()}
      />,
    );
    expect(document.querySelector(".effort-follow-hint")?.textContent).toContain(
      "上一轮实际上报的是 最高 · max，下一轮按 CLI 配置走。",
    );
    // 一致时不多说；别的模型上报的不拿来比
    for (const reported of [
      { id: "claude-opus-5-5", effort: "medium", at },
      { id: "claude-sonnet-5-5", effort: "max", at },
    ]) {
      view.rerender(
        <EffortPicker
          data={data}
          model="claude-opus-5-5[1m]"
          value=""
          reported={reported}
          onChange={vi.fn()}
        />,
      );
      expect(document.querySelector(".effort-follow-hint")?.textContent).not.toContain("上一轮");
    }
  });

  it("「不换」 shows the level set for the agent when retrying", async () => {
    const load = vi.fn(async () => claude({ layers: [], fallback: "claude" }));
    render(
      <RetryModelDialog
        agentName="rd-claude"
        currentModel="claude-opus-5-5[1m]"
        currentEffort="xhigh"
        load={load}
        onRetry={vi.fn()}
        onClose={() => undefined}
      />,
    );
    const effort = await screen.findByRole("combobox", { name: "思考强度" });
    await waitFor(() => expect(effort.textContent).toBe("很高 · xhigh（不换）"));
    expect(document.querySelector(".effort-follow-hint")?.textContent).toBe("Agent 设置里选的");
  });
});

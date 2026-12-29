// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  localAgentProviderSchema,
  runtimeReasoningEfforts,
  type LocalAgent,
  type LocalAgentModelsResponse,
  type RoomSummary,
} from "@superhive/protocol";
import { LocalApiError, LocalLaunch, type LocalAgentsState } from "./local-agents";
import type { LaunchMemory } from "./local-launch";

function makeLocal() {
  let nextId = 1;
  const create = vi.fn(async () => ({ id: "a" + nextId++, name: "rd-claude" }) as LocalAgent);
  const local = {
    enabled: true,
    mode: "local",
    canManage: true,
    providers: [{ provider: "claude", command: "claude", installed: true, version: "1" }],
    agents: [],
    create,
    mcpCandidates: vi.fn(),
    directories: vi.fn(),
  } as unknown as LocalAgentsState;
  return { create, local };
}

function nameField(): HTMLInputElement {
  return screen.getByLabelText("Agent 名称") as HTMLInputElement;
}

describe("LocalLaunch 默认名建议", () => {
  afterEach(cleanup);

  it.each(["agy", "gemini"] as const)(
    "loads only the selected %s model source and submits its tool mode",
    async (provider) => {
      const { local, create } = makeLocal();
      local.runtimeProfiles = vi.fn(async () => ({
        profiles: {
          provider,
          hiveDefault: "cli",
          profiles: Array.from({ length: 16 }, (_, i) => ({ id: "id-" + i, name: "Gateway " + i })),
        },
      })) as unknown as LocalAgentsState["runtimeProfiles"];
      let resolve!: () => void;
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      local.launchModels = vi.fn(async (_provider: string, profile?: string) => {
        if (profile === "official") await pending;
        return { source: "runtime", models: [{ id: String(profile) + "-model" }], efforts: [] };
      }) as LocalAgentsState["launchModels"];
      render(
        <LocalLaunch
          local={local}
          provider={provider}
          access="read-only"
          defaultName="agent"
          providerLabel={provider}
        >
          {null}
        </LocalLaunch>,
      );
      const field = (name: string) => screen.getByRole("combobox", { name });
      const open = async (name: string) =>
        fireEvent.click(await screen.findByRole("combobox", { name }));
      const choose = async (name: RegExp) =>
        fireEvent.click(await screen.findByRole("option", { name }));
      await screen.findByText("沿用 CLI");
      expect(local.runtimeProfiles).toHaveBeenCalledWith(provider);
      expect(field("Hive 工具").textContent).toContain("完整加载");
      await open("认证方式");
      expect(screen.queryByRole("option", { name: /跟随默认/ })).toBeNull();
      await choose(/当前 Google 登录/);
      await open("模型");
      fireEvent.keyDown(screen.getByLabelText("过滤模型"), { key: "Escape" });
      await open("认证方式");
      fireEvent.change(screen.getByLabelText("过滤配置"), { target: { value: "Gateway 15" } });
      await choose(/Gateway 15/);
      await open("模型");
      await screen.findByRole("option", { name: "id-15-model" });
      await act(async () => resolve());
      expect(screen.queryByText("official-model")).toBeNull();
      await choose(/^id-15-model$/);
      await open("Hive 工具");
      await choose(/精简加载/);
      fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
      await act(async () => undefined);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          provider,
          profileId: "id-15",
          hiveTools: "compact",
          model: "id-15-model",
        }),
      );
    },
  );

  it("用户手改名字后，重名自增的新建议不再覆盖输入", () => {
    const { local } = makeLocal();
    const view = render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude"
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    fireEvent.change(nameField(), { target: { value: "my-agent" } });
    // 房间里加入同名成员后建议自增，但不应动用户的手动输入
    view.rerender(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude2"
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    expect(nameField().value).toBe("my-agent");
  });

  it("没手改过时跟随最新建议；切换 provider 重新采用建议", () => {
    const { local } = makeLocal();
    const view = render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude"
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    expect(nameField().value).toBe("rd-claude");
    view.rerender(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude2"
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    expect(nameField().value).toBe("rd-claude2");

    fireEvent.change(nameField(), { target: { value: "custom" } });
    view.rerender(
      <LocalLaunch
        local={local}
        provider="codex"
        access="read-only"
        defaultName="rd-codex"
        providerLabel="Codex"
      >
        <span />
      </LocalLaunch>,
    );
    expect(nameField().value).toBe("rd-codex");
  });
});

describe("接入时选择思考强度", () => {
  afterEach(cleanup);

  const field = (name: string) => screen.getByRole("combobox", { name });
  async function pick(name: string, option: RegExp) {
    fireEvent.click(field(name));
    fireEvent.click(await screen.findByRole("option", { name: option }));
  }
  const models = {
    source: "runtime" as const,
    models: [
      {
        id: "astra",
        isDefault: true,
        efforts: ["persistent", "low", "ultra", "medium"],
        defaultEffort: "medium",
      },
      { id: "small", efforts: ["low", "high"] },
      { id: "fixed", efforts: [] },
    ],
    efforts: [...runtimeReasoningEfforts("codex")],
    cliEffort: { layers: [], fallback: "model" as const },
  };
  function launch() {
    const { local, create } = makeLocal();
    local.launchModels = vi.fn(async () => models);
    const memory = { current: null as LaunchMemory | null };
    const open = () =>
      render(
        <LocalLaunch
          local={local}
          memory={memory}
          provider="codex"
          access="read-only"
          defaultName="alpha"
          providerLabel="Codex"
        >
          {null}
        </LocalLaunch>,
      );
    return { local, create, open };
  }

  it("only offers the control on supporting runtimes and never probes just to display the form", () => {
    const { local } = makeLocal();
    local.launchModels = vi.fn();
    for (const provider of localAgentProviderSchema.options) {
      const view = render(
        <LocalLaunch
          local={local}
          provider={provider}
          access="read-only"
          defaultName="alpha"
          providerLabel={provider}
        >
          {null}
        </LocalLaunch>,
      );
      expect(!!screen.queryByRole("combobox", { name: "思考强度" }), provider).toBe(
        runtimeReasoningEfforts(provider).length > 0,
      );
      view.unmount();
    }
    expect(local.launchModels).not.toHaveBeenCalled();
  });

  it("loads on opening effort first, uses the default model and refits or clears on a model change", async () => {
    const { open, local, create } = launch();
    open();
    expect(field("思考强度").textContent).toContain("跟随");
    fireEvent.click(field("思考强度"));
    const ultra = await screen.findByRole("option", { name: /Ultra/ });
    expect(screen.getByRole("option", { name: /跟随 CLI/ }).textContent).toContain("medium");
    expect(screen.queryByRole("option", { name: /max/ })).toBeNull();
    fireEvent.click(ultra);
    await pick("模型", /^small$/);
    expect(field("思考强度").textContent).toContain("high");
    await pick("模型", /^fixed$/);
    expect(screen.getByText("这个模型不能调思考强度。")).toBeTruthy();
    expect(local.launchModels).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toEqual([
      { provider: "codex", name: "alpha", access: "read-only", model: "fixed" },
    ]);
  });

  it.each(["read-only", "workspace"] as const)(
    "previews the current room's default without replacing the %s launch directory",
    async (access) => {
      const { local, create } = makeLocal();
      local.directories = vi.fn(async () => ({
        defaults: { launch: "/own" },
      })) as unknown as LocalAgentsState["directories"];
      local.launchModels = vi.fn<LocalAgentsState["launchModels"]>(
        async (_provider, _profile, _cwd, roomId) =>
          roomId === "build"
            ? { ...models, cliEffort: { ...models.cliEffort, defaultModel: "small" } }
            : models,
      );
      const rooms = [
        { id: "old", name: "old", archivedAt: "2026-12-01", workspace: "/old" },
        { id: "docs", name: "docs", workspace: "/docs" },
        { id: "build", name: "build", workspace: "/build" },
      ] as RoomSummary[];
      render(
        <LocalLaunch
          local={local}
          provider="codex"
          access={access}
          defaultName="alpha"
          providerLabel="Codex"
          rooms={rooms}
          identity={{ roomId: "build", ownerName: "rd", value: "", onChange: vi.fn() }}
        >
          {null}
        </LocalLaunch>,
      );
      if (access === "workspace") await screen.findByText("/own");
      expect(local.launchModels).not.toHaveBeenCalled();
      fireEvent.click(field("思考强度"));
      await vi.waitFor(() =>
        expect(local.launchModels).toHaveBeenCalledWith(
          "codex",
          undefined,
          access === "workspace" ? "/own" : undefined,
          "build",
        ),
      );
      const high = await screen.findByRole("option", { name: /high/ });
      expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
      fireEvent.click(high);
      fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
      fireEvent.click(screen.getByRole("radio", { name: "指定房间" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "docs" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "build" }));
      expect(field("思考强度").textContent).toContain("跟随");
      await pick("思考强度", /Ultra/);
      expect(vi.mocked(local.launchModels).mock.calls.at(-1)?.[3]).toBe("docs");
      fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls).toMatchObject([
        [{ effort: "high", expectedDefaultModel: "small", previewRoomId: "build" }],
        [{ effort: "ultra", expectedDefaultModel: null, previewRoomId: "docs" }],
      ]);
      for (const call of create.mock.calls) {
        if (access === "workspace") expect(call).toMatchObject([{ cwd: "/own" }]);
        else expect(call.at(0)).not.toHaveProperty("cwd");
      }
    },
  );

  it("uses the room before summaries arrive and drops a pending preview when its workspace changes", async () => {
    const { local, create } = makeLocal();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockImplementationOnce(async () => {
        await pending;
        return models;
      })
      .mockResolvedValue({ ...models, cliEffort: { ...models.cliEffort, defaultModel: "small" } });
    const form = (workspace?: string) => (
      <LocalLaunch
        local={local}
        provider="codex"
        access="read-only"
        defaultName="alpha"
        providerLabel="Codex"
        rooms={workspace ? ([{ id: "build", name: "build", workspace }] as RoomSummary[]) : []}
        identity={{ roomId: "build", ownerName: "rd", value: "", onChange: vi.fn() }}
      >
        {null}
      </LocalLaunch>
    );
    const view = render(form());
    fireEvent.click(field("模型"));
    expect(local.launchModels).toHaveBeenCalledWith("codex", undefined, undefined, "build");
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    view.rerender(form("/new"));
    await pick("思考强度", /high/);
    await act(async () => release());
    expect(field("思考强度").textContent).toContain("high");
    view.rerender(form("/other"));
    expect(field("思考强度").textContent).toContain("跟随");
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toEqual([
      { provider: "codex", name: "alpha", access: "read-only" },
    ]);
  });

  it("follows the configured model over a stale default in the model list", async () => {
    const { open, local } = launch();
    local.launchModels = vi.fn(async () => ({
      ...models,
      cliEffort: { ...models.cliEffort, defaultModel: "small" },
    }));
    open();
    fireEvent.click(field("思考强度"));
    expect(await screen.findByRole("option", { name: /high/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    await pick("模型", /^astra$/);
    await pick("思考强度", /Ultra/);
    expect(field("思考强度").textContent).toContain("Ultra");
  });

  it("keeps distinct levels through copy, compare, back, and a partial failure with retry", async () => {
    const { open, create } = launch();
    create
      .mockResolvedValueOnce({ id: "first", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(new Error("retry second"));
    const view = open();
    await pick("模型", /^astra$/);
    await pick("思考强度", /Ultra/);
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    expect(field("思考强度").textContent).toContain("Ultra");
    await pick("思考强度", /持续推理/);
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    expect(screen.getByRole("button", { name: /^alpha .*Ultra/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^alpha2 .*持续推理/ })).toBeTruthy();
    view.unmount();
    open();
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    await screen.findByText("retry second");
    expect(field("思考强度").textContent).toContain("persistent");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    const first = {
      provider: "codex",
      access: "read-only",
      name: "alpha",
      model: "astra",
      effort: "ultra",
    };
    const second = { ...first, name: "alpha2", effort: "persistent" };
    expect(create.mock.calls).toEqual([[first], [second], [second]]);
  });

  it("clears an effort selected without a model when the project changes", async () => {
    const { open, local, create } = launch();
    local.directories = vi.fn(async () => ({
      defaults: { launch: "/work/alpha" },
    })) as unknown as LocalAgentsState["directories"];
    open();
    await pick("思考强度", /持续推理/);
    await pick("权限", /^工作区/);
    await screen.findByText("/work/alpha");
    expect(field("思考强度").textContent).toContain("跟随");
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toEqual([
      { provider: "codex", name: "alpha", access: "workspace", cwd: "/work/alpha" },
    ]);
  });

  const projectModels = {
    ...models,
    cliEffort: { ...models.cliEffort, defaultModel: "gpt-5.5" },
    models: [...models.models, { id: "gpt-5.5", efforts: ["low", "high", "xhigh"] }],
  };
  const changedModels = {
    source: "preset" as const,
    error: "changed",
    configurationChanged: true,
    models: [],
    efforts: [],
  };
  const batchButton = (name: RegExp | string) => screen.getByRole("button", { name });

  const preset = { ...projectModels, source: "preset" as const, error: "gateway offline" };
  const namesOnly = {
    ...projectModels,
    models: [{ id: "gpt-5.5" }],
    error: "model/list timed out",
  };
  const failedPreset = {
    ...namesOnly,
    source: "preset" as const,
    error: "gateway and model/list failed",
  };
  type PreviewResult = LocalAgentModelsResponse | "offline";
  function delayedPreview(value: PreviewResult) {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    return {
      load: async () => {
        await pending;
        if (value === "offline") throw new Error("offline");
        return value;
      },
      release: () => act(async () => finish()),
    };
  }

  function refreshModels() {
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
  }

  // 首行断网时只看到通用档位。复制后两行各读一次同一来源，分别控制返回时机。
  async function overlappingPreviews(
    earlier: PreviewResult,
    later: PreviewResult,
    { copyFirst = true, count = 2 } = {},
  ) {
    const { open, local, create } = launch();
    const older = delayedPreview(earlier);
    const newer = delayedPreview(later);
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(older.load)
      .mockImplementationOnce(newer.load);
    open();
    await pick("思考强度", /Ultra/);
    for (let i = 1; i < count; i++) fireEvent.click(batchButton("添加同类 Agent"));
    if (!copyFirst) fireEvent.click(batchButton(/^alpha /));
    refreshModels();
    fireEvent.click(batchButton(copyFirst && count === 2 ? /^alpha / : /^alpha2 /));
    refreshModels();
    expect(local.launchModels).toHaveBeenCalledTimes(3);
    const start = () => batchButton(`在本机启动 ×${count}`);
    const expectPending = () => {
      expect(start()).toHaveProperty("disabled", true);
      fireEvent.submit(start().closest("form")!);
      expect(create).not.toHaveBeenCalled();
    };
    const submit = async (effort?: string) => {
      fireEvent.click(start());
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(count));
      for (const call of create.mock.calls) {
        if (effort) expect(call).toMatchObject([{ effort }]);
        else expect(call.at(0)).not.toHaveProperty("effort");
      }
    };
    return {
      older: older.release,
      newer: newer.release,
      start,
      submit,
      expectPending,
      create,
      local,
    };
  }

  it.each(
    (["older", "newer"] as const).flatMap((first) =>
      [true, false].flatMap((presetFirst) =>
        [false, true].map((cliOnly) => ({ first, presetFirst, cliOnly })),
      ),
    ),
  )(
    "keeps CLI default through failed preset and names only ($first first, preset started first $presetFirst, CLI only $cliOnly)",
    async ({ first, presetFirst, cliOnly }) => {
      const failure = cliOnly ? { ...failedPreset, models: [] } : failedPreset;
      const batch = presetFirst
        ? await overlappingPreviews(failure, namesOnly)
        : await overlappingPreviews(namesOnly, failure);
      await batch[first]();
      batch.expectPending();
      await batch[first === "older" ? "newer" : "older"]();
      await batch.submit();
    },
  );

  it.each(
    (["older", "newer"] as const).flatMap((first) =>
      (["none", "before", "after"] as const).map((undo) => ({ first, undo })),
    ),
  )(
    "keeps missing gateway limits through offline failure ($first first, undo $undo)",
    async ({ first, undo }) => {
      const batch = await overlappingPreviews(namesOnly, "offline");
      if (undo !== "none") fireEvent.click(batchButton("移除 alpha2"));
      if (undo === "before") fireEvent.click(batchButton("撤销"));
      await batch[first]();
      await batch[first === "older" ? "newer" : "older"]();
      if (undo === "after") {
        fireEvent.click(batchButton("撤销"));
        await act(async () => undefined);
      }
      await batch.submit();
    },
  );

  it.each(
    (["older", "newer"] as const).flatMap((first) =>
      (["before", "after"] as const).flatMap((undo) =>
        [{ count: 2, copy: "names" }, ...[2, 3, 4].map((count) => ({ count, copy: "preset" }))].map(
          ({ count, copy }) => ({ first, undo, copy, count }),
        ),
      ),
    ),
  )(
    "fits $count rows when restoring a pending $copy $undo delivery ($first first)",
    async ({ first, undo, copy, count }) => {
      const batch =
        copy === "preset"
          ? await overlappingPreviews(preset, namesOnly, { count })
          : await overlappingPreviews(namesOnly, preset, { copyFirst: false });
      fireEvent.click(batchButton(`移除 alpha${count}`));
      if (undo === "before") fireEvent.click(batchButton("撤销"));
      await batch[first]();
      await batch[first === "older" ? "newer" : "older"]();
      if (undo === "after") {
        fireEvent.click(batchButton("撤销"));
        await act(async () => undefined);
      }
      await batch.submit("xhigh");
    },
  );

  it("allows a single launch following the CLI while the removed copy is still loading", async () => {
    const batch = await overlappingPreviews(preset, namesOnly);
    fireEvent.click(batchButton("移除 alpha2"));
    await batch.newer();
    expect(field("思考强度")).toHaveProperty("disabled", true);
    fireEvent.click(batchButton("在本机启动"));
    await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(1));
    expect(batch.create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
    await batch.older();
  });

  it.each([
    ["before", "small"],
    ["after", "small"],
    ["before", "offline"],
    ["after", "offline"],
    ["removed", "offline"],
  ] as const)("respects a later refresh arriving %s undo (%s)", async (when, result) => {
    const batch = await overlappingPreviews(preset, namesOnly, { count: 3 });
    fireEvent.click(batchButton("移除 alpha3"));
    await batch.newer();
    const refresh = delayedPreview(
      result === "offline"
        ? result
        : {
            ...namesOnly,
            models: [{ id: "small" }],
            cliEffort: { ...models.cliEffort, defaultModel: "small" },
          },
    );
    vi.mocked(batch.local.launchModels).mockImplementationOnce(refresh.load);
    refreshModels();
    await batch.older();
    if (when === "before") await refresh.release();
    fireEvent.click(batchButton("撤销"));
    await act(async () => undefined);
    if (when === "removed") {
      batch.expectPending();
      fireEvent.click(batchButton("移除 alpha2"));
      await act(async () => undefined);
      fireEvent.click(batchButton("在本机启动 ×2"));
      await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(2));
      for (const call of batch.create.mock.calls) expect(call).toMatchObject([{ effort: "xhigh" }]);
      await refresh.release();
      return;
    }
    if (when === "after") {
      batch.expectPending();
      await refresh.release();
    }
    if (result === "offline") {
      await batch.submit("xhigh");
      return;
    }
    fireEvent.click(batch.start());
    await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(3));
    for (const call of batch.create.mock.calls.slice(0, 2))
      expect(call.at(0)).not.toHaveProperty("effort");
    expect(batch.create.mock.calls[2]).toMatchObject([{ effort: "high" }]);
  });

  it.each([2, 4])(
    "respects a new choice before undo even if reloading fails (%i rows)",
    async (count) => {
      const batch = await overlappingPreviews(preset, namesOnly, { count });
      fireEvent.click(batchButton(`移除 alpha${count}`));
      await batch.newer();
      vi.mocked(batch.local.launchModels).mockRejectedValue(new Error("offline"));
      if (count > 2) fireEvent.click(batchButton(/^alpha /));
      await pick("模型", /^gpt-5.5$/);
      await pick("思考强度", /跟随 CLI/);
      await pick("模型", /^运行时默认/);
      await batch.older();
      fireEvent.click(batchButton("撤销"));
      await act(async () => undefined);
      fireEvent.click(batch.start());
      await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(count));
      expect(batch.create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
      for (const call of batch.create.mock.calls.slice(1))
        expect(call).toMatchObject([{ effort: "xhigh" }]);
    },
  );

  it.each([
    ["configuration changed", changedModels],
    ["unknown default", { ...namesOnly, cliEffort: models.cliEffort, defaultModelUnknown: true }],
  ] as const)("does not restore an invalidated choice on delayed undo (%s)", async (_, latest) => {
    const batch = await overlappingPreviews(preset, latest);
    fireEvent.click(batchButton("移除 alpha2"));
    await batch.newer();
    await batch.older();
    fireEvent.click(batchButton("撤销"));
    await act(async () => undefined);
    await batch.submit();
  });

  it("rechecks only the row that selected an effort when a pending copy is restored twice", async () => {
    const { open, local, create } = launch();
    const levels = delayedPreview(preset);
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(levels.load)
      .mockResolvedValueOnce(namesOnly);
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    await pick("思考强度", /跟随 CLI/);
    refreshModels();
    fireEvent.click(batchButton(/^alpha /));
    refreshModels();
    for (let i = 0; i < 2; i++) {
      fireEvent.click(batchButton("移除 alpha2"));
      await act(async () => undefined);
      expect(batchButton("在本机启动")).toHaveProperty("disabled", false);
      fireEvent.click(batchButton("撤销"));
      expect(batchButton("在本机启动 ×2")).toHaveProperty("disabled", true);
    }
    await levels.release();
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]).toMatchObject([{ effort: "xhigh" }]);
    expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
  });

  it.each([
    ["gpt-5.5", "xhigh", "older"],
    ["gpt-5.5", "xhigh", "newer"],
    ["small", "high", "older"],
    ["small", "high", "newer"],
  ] as const)(
    "combines names and per-model levels for the latest default %s at %s (%s first)",
    async (defaultModel, effort, first) => {
      // 新列表也可能只标了 isDefault，补档位时不能把旧配置的默认模型一起带回来。
      const batch = await overlappingPreviews(preset, {
        ...namesOnly,
        models: [{ id: "gpt-5.5" }, { id: "small", isDefault: defaultModel === "small" }],
        cliEffort: defaultModel === "small" ? models.cliEffort : projectModels.cliEffort,
      });
      await batch[first]();
      batch.expectPending();
      await batch[first === "older" ? "newer" : "older"]();
      await batch.submit(effort);
    },
  );

  it.each(["older", "newer"] as const)(
    "clears both invalidated efforts even when a newer response only has names (%s first)",
    async (first) => {
      const batch = await overlappingPreviews(changedModels, namesOnly);
      await batch[first]();
      if (first === "newer") batch.expectPending();
      await batch[first === "older" ? "newer" : "older"]();
      await batch.submit();
    },
  );

  const previewOrders = ["012", "021", "102", "120", "201", "210"];
  it.each(
    previewOrders.flatMap((requests) => previewOrders.map((delivery) => ({ requests, delivery }))),
  )(
    "clears pre-change efforts in request order $requests and delivery order $delivery",
    async ({ requests, delivery }) => {
      const responses = [changedModels, preset, namesOnly];
      const [first, second, third] = Array.from(requests, (id) => responses[Number(id)]!);
      const batch = await overlappingPreviews(first!, second!, { count: 3 });
      const latest = delayedPreview(third!);
      vi.mocked(batch.local.launchModels).mockImplementationOnce(latest.load);
      fireEvent.click(batchButton(/^alpha /));
      refreshModels();
      const releases = [batch.older, batch.newer, latest.release];
      for (const index of delivery) await releases[Number(index)]!();
      await batch.submit();
    },
  );

  it.each(["before", "after"].flatMap((undo) => previewOrders.map((order) => ({ undo, order }))))(
    "does not restore efforts invalidated during removal (undo $undo delivery $order)",
    async ({ undo, order }) => {
      const batch = await overlappingPreviews(changedModels, preset, { count: 3 });
      const names = delayedPreview(namesOnly);
      vi.mocked(batch.local.launchModels).mockImplementationOnce(names.load);
      fireEvent.click(batchButton(/^alpha /));
      refreshModels();
      fireEvent.click(batchButton("移除 alpha"));
      if (undo === "before") fireEvent.click(batchButton("撤销"));
      const releases = [batch.older, batch.newer, names.release];
      for (const index of order) await releases[Number(index)]!();
      if (undo === "after") {
        fireEvent.click(batchButton("撤销"));
        await act(async () => undefined);
      }
      await batch.submit();
    },
  );

  it("keeps a fresh selection on a different row while undoing an invalidated preview", async () => {
    const batch = await overlappingPreviews(changedModels, preset, { count: 3 });
    const names = delayedPreview(namesOnly);
    vi.mocked(batch.local.launchModels)
      .mockImplementationOnce(names.load)
      .mockResolvedValue(projectModels);
    fireEvent.click(batchButton(/^alpha /));
    refreshModels();
    fireEvent.click(batchButton("移除 alpha"));
    await batch.newer();
    await names.release();
    await batch.older();
    await pick("思考强度", /· high/);
    fireEvent.click(batchButton("撤销"));
    await act(async () => undefined);
    fireEvent.click(batch.start());
    await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(3));
    expect(batch.create.mock.calls[1]).toMatchObject([
      { name: "alpha2", effort: "high", expectedDefaultModel: "gpt-5.5" },
    ]);
    for (const i of [0, 2]) expect(batch.create.mock.calls[i]?.at(0)).not.toHaveProperty("effort");
  });

  it.each(["older", "newer"] as const)(
    "does not discard an overlapping Codex invalidation on a complete response (%s first)",
    async (first) => {
      const batch = await overlappingPreviews(changedModels, projectModels);
      await batch[first]();
      if (first === "newer") batch.expectPending();
      await batch[first === "older" ? "newer" : "older"]();
      await batch.submit();
    },
  );

  it("keeps a level manually reselected from a newer list before an older invalidation arrives", async () => {
    const batch = await overlappingPreviews(changedModels, preset, { count: 3 });
    vi.mocked(batch.local.launchModels).mockResolvedValue(namesOnly);
    fireEvent.click(batchButton(/^alpha /));
    refreshModels();
    await act(async () => undefined);
    await batch.newer();
    await pick("思考强度", /· high/);
    await batch.older();
    fireEvent.click(batch.start());
    await vi.waitFor(() => expect(batch.create).toHaveBeenCalledTimes(3));
    expect(batch.create.mock.calls[0]).toMatchObject([
      { effort: "high", expectedDefaultModel: "gpt-5.5" },
    ]);
    for (const call of batch.create.mock.calls.slice(1))
      expect(call.at(0)).not.toHaveProperty("effort");
  });

  it.each([
    ["names", "astra", "levels"],
    ["names", "levels", "astra"],
    ["astra", "names", "levels"],
    ["astra", "levels", "names"],
    ["levels", "names", "astra"],
    ["levels", "astra", "names"],
  ] as const)(
    "combines three previews by model ID in response order %s, %s, %s",
    async (first, second, third) => {
      const { open, local, create } = launch();
      // 最早发出的请求才有 GPT-5.5 的档位，中间只列 Astra，最新列表只有 GPT-5.5 的名称。
      const previews = {
        levels: delayedPreview(preset),
        astra: delayedPreview({
          ...models,
          source: "preset",
          models: models.models.filter((item) => item.id === "astra"),
          error: "gateway offline",
        }),
        names: delayedPreview(namesOnly),
      };
      local.launchModels = vi
        .fn<LocalAgentsState["launchModels"]>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementationOnce(previews.levels.load)
        .mockImplementationOnce(previews.astra.load)
        .mockImplementationOnce(previews.names.load);
      open();
      await pick("思考强度", /Ultra/);
      fireEvent.click(batchButton("添加同类 Agent"));
      fireEvent.click(batchButton("添加同类 Agent"));
      refreshModels();
      fireEvent.click(batchButton(/^alpha2 /));
      refreshModels();
      fireEvent.click(batchButton(/^alpha /));
      refreshModels();
      expect(local.launchModels).toHaveBeenCalledTimes(4);
      await previews[first].release();
      await previews[second].release();
      const start = batchButton("在本机启动 ×3");
      if (third === "levels") expect(start).toHaveProperty("disabled", true);
      await previews[third].release();
      fireEvent.click(start);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
      for (const call of create.mock.calls) expect(call).toMatchObject([{ effort: "xhigh" }]);
    },
  );

  it.each(
    (["preset", "changed"] as const).flatMap((reply) =>
      (["older", "newer"] as const).flatMap((first) =>
        ["before", "after"].map((undo) => ({ reply, first, undo })),
      ),
    ),
  )(
    "restores a pending $reply on undo $undo both responses ($first first)",
    async ({ reply, first, undo }) => {
      const batch = await overlappingPreviews(
        reply === "preset" ? preset : changedModels,
        "offline",
      );
      fireEvent.click(batchButton("移除 alpha2"));
      if (undo === "before") fireEvent.click(batchButton("撤销"));
      await batch[first]();
      if (undo === "before" && first === "newer") batch.expectPending();
      await batch[first === "older" ? "newer" : "older"]();
      if (undo === "after") {
        fireEvent.click(batchButton("撤销"));
        await act(async () => undefined);
      }
      await batch.submit(reply === "preset" ? "xhigh" : undefined);
    },
  );

  it("rechecks the original offline row when a copy loads the same source", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(projectModels);
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    fireEvent.click(field("模型"));
    await screen.findByRole("option", { name: "gpt-5.5" });
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    expect(field("思考强度").textContent).toContain("xhigh");
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toMatchObject([[{ effort: "xhigh" }], [{ effort: "xhigh" }]]);
  });

  it("uses a newer same-source list even if an earlier lookup fails late", async () => {
    const { open, local, create } = launch();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        throw new Error("late failure");
      })
      .mockResolvedValue(projectModels);
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    fireEvent.click(batchButton(/^alpha /));
    await pick("思考强度", /· low/);
    await act(async () => release());
    expect(local.launchModels).toHaveBeenCalledTimes(3);
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toMatchObject([[{ effort: "low" }], [{ effort: "xhigh" }]]);
  });

  it.each([
    ["offline", projectModels, "offline"],
    ["changed", projectModels, changedModels],
    ["preset", models, preset],
    ["two presets", { ...models, error: "fallback", source: "preset" }, preset],
  ] as const)(
    "handles an earlier response after a later error (%s)",
    async (scenario, earlier, later) => {
      const batch = await overlappingPreviews(earlier, later);
      await batch.newer();
      // 即使预设有档位，另一份 Codex 请求也可能通知旧配置失效。
      if (scenario === "changed") expect(batch.start()).toHaveProperty("disabled", false);
      else batch.expectPending();
      await batch.older();
      await batch.submit(scenario === "changed" ? undefined : "xhigh");
    },
  );

  it("keeps the latest known levels when restoring a copy whose pending request fails", async () => {
    const batch = await overlappingPreviews(projectModels, "offline", { copyFirst: false });
    fireEvent.click(batchButton("移除 alpha2"));
    await batch.older();
    expect(field("思考强度").textContent).toContain("xhigh");
    fireEvent.click(batchButton("撤销"));
    await batch.newer();
    await batch.submit("xhigh");
  });

  it("shows a partial model-list warning when the gateway responded without effort metadata", async () => {
    const { open, local } = launch();
    local.launchModels = vi.fn(async () => ({
      ...models,
      models: [{ id: "astra" }],
      error: "timeout",
    }));
    open();
    await pick("模型", /^astra$/);
    expect(screen.getByText(/已读取网关模型/)).toBeTruthy();
    expect(screen.queryByText("无法读取列表，可手动输入模型。")).toBeNull();
  });

  it("clears invalidated choices even on a row still waiting for a new list", async () => {
    const { open, local, create } = launch();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return changedModels;
      })
      .mockImplementationOnce(async () => {
        await pending;
        return models;
      });
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    fireEvent.click(batchButton(/^alpha /));
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    await act(async () => release());
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    for (const call of create.mock.calls) expect(call.at(0)).not.toHaveProperty("effort");
  });

  it("waits for a sibling reading the shared source even when that sibling follows the CLI", async () => {
    const { open, local, create } = launch();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return projectModels;
      });
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    await pick("思考强度", /跟随 CLI/);
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    const start = batchButton("在本机启动 ×2");
    expect(start).toHaveProperty("disabled", true);
    fireEvent.submit(start.closest("form")!);
    expect(create).not.toHaveBeenCalled();
    await act(async () => release());
    fireEvent.click(start);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]).toMatchObject([{ effort: "xhigh" }]);
    expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
  });

  it("rechecks an undone copy against a later source list without changing explicit models", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(projectModels);
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    fireEvent.click(batchButton("移除 alpha2"));
    await pick("模型", /^astra$/);
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("撤销"));
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toMatchObject([
      [{ model: "astra", effort: "ultra" }],
      [{ effort: "xhigh" }],
    ]);
  });

  it("clears same-source efforts after configuration changes and keeps them cleared while offline", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockResolvedValueOnce(models)
      .mockResolvedValueOnce(changedModels)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(projectModels);
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    for (let i = 0; i < 2; i++) {
      fireEvent.click(field("模型"));
      await act(async () => undefined);
      fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
      expect(screen.queryByRole("combobox", { name: "思考强度" })).toBeNull();
      expect(screen.getAllByText(/模型配置已变更/).length).toBeGreaterThan(0);
    }
    await pick("模型", /^gpt-5.5$/);
    await pick("思考强度", /· high/);
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
    expect(create.mock.calls[1]).toMatchObject([{ model: "gpt-5.5", effort: "high" }]);
  });

  async function pendingCopy() {
    const { open, local, create } = launch();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockResolvedValueOnce(models)
      .mockImplementationOnce(async () => {
        await pending;
        return { ...models, models: [{ id: "small", efforts: ["low", "high"], isDefault: true }] };
      });
    const view = open();
    await pick("模型", /^astra$/);
    await pick("思考强度", /Ultra/);
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    await pick("模型", /^运行时默认/);
    const start = () => screen.getByRole("button", { name: /在本机启动/ });
    return { open, view, local, create, start, finish };
  }

  it("waits for a copied row's model before submitting, including while comparing and after going back", async () => {
    const { open, view, local, create, start, finish } = await pendingCopy();
    create
      .mockResolvedValueOnce({ id: "first", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(new Error("retry second"));
    expect(start()).toHaveProperty("disabled", true);
    fireEvent.submit(start().closest("form")!);
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    expect(start()).toHaveProperty("disabled", true);
    view.unmount();
    open();
    expect(start()).toHaveProperty("disabled", true);
    await act(async () => finish());
    expect(screen.getByRole("button", { name: /^alpha .*Ultra/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^alpha2 .*high/ })).toBeTruthy();
    expect(local.launchModels).toHaveBeenCalledTimes(2);
    fireEvent.click(start());
    expect((await screen.findByRole("alert")).textContent).toBe("retry second");
    expect(field("思考强度").textContent).toContain("high");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    const first = {
      provider: "codex",
      access: "read-only",
      name: "alpha",
      model: "astra",
      effort: "ultra",
    };
    const second = {
      provider: "codex",
      access: "read-only",
      name: "alpha2",
      effort: "high",
      expectedDefaultModel: null,
    };
    expect(create.mock.calls).toEqual([[first], [second], [second]]);
  });

  it("shares the pending check on undo and copy without blocking a batch after removal", async () => {
    const { local, start, finish } = await pendingCopy();
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("移除 alpha2");
    expect(start()).toHaveProperty("disabled", false);
    click("撤销");
    expect(start()).toHaveProperty("disabled", true);
    click("添加同类 Agent");
    click("移除 alpha2");
    expect(start()).toHaveProperty("disabled", true);
    await act(async () => finish());
    expect(field("思考强度").textContent).toContain("high");
    expect(start()).toHaveProperty("disabled", false);
    expect(local.launchModels).toHaveBeenCalledTimes(2);
  });

  it("lets a new project launch without waiting for the old project's check", async () => {
    const { local, create, start, finish } = await pendingCopy();
    local.directories = vi.fn(async () => ({
      defaults: { launch: "/work/beta" },
    })) as unknown as LocalAgentsState["directories"];
    vi.mocked(local.launchModels).mockResolvedValueOnce(models);
    await pick("权限", /^工作区/);
    await screen.findByText("/work/beta");
    expect(start()).toHaveProperty("disabled", false);
    await pick("思考强度", /持续推理/);
    await act(async () => finish());
    expect(field("思考强度").textContent).toContain("persistent");
    create.mockResolvedValueOnce({ id: "first", name: "alpha" } as LocalAgent);
    fireEvent.click(start());
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]).toMatchObject([{ cwd: "/work/beta", effort: "persistent" }]);
  });

  it("does not wait for a model preview if the effort follows the CLI", async () => {
    const { local, open, create } = launch();
    local.launchModels = vi.fn(() => new Promise<typeof models>(() => {}));
    open();
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toEqual([
      { provider: "codex", name: "alpha", access: "read-only" },
    ]);
  });

  it("preserves a failed launch message when a list retry refits the selected effort", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        ...models,
        models: [{ id: "small", isDefault: true, efforts: ["low", "high"] }],
      });
    create.mockRejectedValueOnce(new Error("first failed"));
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await screen.findByText("first failed");
    fireEvent.click(field("模型"));
    await screen.findByRole("option", { name: "small" });
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    expect(field("思考强度").textContent).toContain("high");
    expect(screen.getByText("first failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]).toMatchObject([{ effort: "high" }]);
  });

  it("discards stale defaults for the remaining rows when the model changes during launch", async () => {
    const { local, open, create } = launch();
    create
      .mockResolvedValueOnce({ id: "one", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(
        new LocalApiError("default changed", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
      );
    open();
    await pick("思考强度", /Ultra/);
    for (let i = 0; i < 2; i++)
      fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×3/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("default changed");
    expect(field("思考强度").textContent).toContain("跟随");
    vi.mocked(local.launchModels).mockResolvedValue({
      ...models,
      cliEffort: { ...models.cliEffort, defaultModel: "small" },
    });
    await pick("思考强度", /high/);
    fireEvent.click(screen.getByRole("button", { name: "重试剩余 2 个" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    expect(create.mock.calls).toMatchObject([
      [{ name: "alpha", effort: "ultra", expectedDefaultModel: null }],
      [{ name: "alpha2", effort: "ultra", expectedDefaultModel: null }],
      [{ name: "alpha2", effort: "high", expectedDefaultModel: "small" }],
      [{ name: "alpha3" }],
    ]);
    expect(create.mock.calls.at(-1)?.at(0)).not.toHaveProperty("effort");
  });

  it.each(["follow", "recover", "undo", "back"] as const)(
    "does not reopen generic defaults after a launch conflict and an offline lookup (%s)",
    async (next) => {
      const { local, open, create } = launch();
      create
        .mockResolvedValueOnce({ id: "one", name: "alpha" } as LocalAgent)
        .mockRejectedValueOnce(
          new LocalApiError("default changed", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
        );
      const view = open();
      await pick("思考强度", /Ultra/);
      fireEvent.click(batchButton("添加同类 Agent"));
      fireEvent.click(batchButton("添加同类 Agent"));
      fireEvent.click(batchButton("在本机启动 ×3"));
      expect((await screen.findByRole("alert")).textContent).toBe("default changed");
      if (next === "back") {
        view.unmount();
        open();
      } else if (next === "undo") {
        fireEvent.click(batchButton("移除 alpha2"));
        fireEvent.click(batchButton("撤销"));
      }
      vi.mocked(local.launchModels).mockRejectedValue(new Error("offline"));
      fireEvent.click(field("思考强度"));
      await act(async () => undefined);
      expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
      fireEvent.keyDown(field("思考强度"), { key: "Escape" });
      refreshModels();
      await act(async () => undefined);
      expect(field("思考强度")).toHaveProperty("disabled", true);
      if (next === "recover") {
        vi.mocked(local.launchModels).mockResolvedValue(projectModels);
        refreshModels();
        await act(async () => undefined);
        await pick("思考强度", /· high/);
      }
      fireEvent.click(batchButton("重试剩余 2 个"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
      expect(create.mock.calls.slice(2)).toMatchObject([
        [{ name: "alpha2" }],
        [{ name: "alpha3" }],
      ]);
      if (next === "recover")
        expect(create.mock.calls[2]).toMatchObject([
          { expectedDefaultModel: "gpt-5.5", effort: "high" },
        ]);
      else expect(create.mock.calls[2]?.at(0)).not.toHaveProperty("effort");
      expect(create.mock.calls[3]?.at(0)).not.toHaveProperty("effort");
    },
  );

  async function launchInRoom(access: "read-only" | "workspace", defaultDir?: Promise<string>) {
    const { local, create } = makeLocal();
    local.directories = vi.fn(async () => ({
      defaults: { launch: defaultDir ? await defaultDir : "/own" },
    })) as unknown as LocalAgentsState["directories"];
    const lookup = vi.fn<LocalAgentsState["launchModels"]>(
      async (_provider, _profile, _cwd, roomId) => (roomId === "docs" ? projectModels : models),
    );
    local.launchModels = lookup;
    render(
      <LocalLaunch
        local={local}
        provider="codex"
        access={access}
        defaultName="alpha"
        providerLabel="Codex"
        rooms={
          [
            { id: "build", name: "build", workspace: "/project" },
            { id: "docs", name: "docs", workspace: "/docs" },
          ] as RoomSummary[]
        }
        identity={{ roomId: "build", ownerName: "rd", value: "", onChange: vi.fn() }}
      >
        {null}
      </LocalLaunch>,
    );
    if (access === "workspace") await screen.findByText("/own");
    return { create, lookup };
  }

  async function switchAccessFrom(access: "read-only" | "workspace") {
    await pick("权限", access === "read-only" ? /^工作区/ : /^只读/);
    if (access === "read-only") await screen.findAllByText("/own");
  }

  async function mixedBatch(access: "read-only" | "workspace") {
    const { create, lookup } = await launchInRoom(access);
    lookup.mockRejectedValueOnce(new Error("offline"));
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    await switchAccessFrom(access);
    expect(field("思考强度").textContent).toContain("跟随");
    return { create, lookup };
  }

  it.each(
    (["read-only", "workspace"] as const).flatMap((access) => [
      { access, kind: "levels", result: projectModels },
      { access, kind: "names", result: namesOnly },
      { access, kind: "invalidated", result: changedModels },
    ]),
  )(
    "checks the first $access row against a mixed-access room preview before launch ($kind)",
    async ({ access, kind, result }) => {
      const { create, lookup } = await mixedBatch(access);
      const next = delayedPreview(result);
      lookup.mockImplementationOnce(next.load);
      refreshModels();
      expect(lookup.mock.calls.map((call) => call[3])).toEqual(["build", "build"]);
      const start = batchButton("在本机启动 ×2");
      expect.soft(start).toHaveProperty("disabled", true);
      await next.release();
      fireEvent.click(start);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      if (kind === "levels")
        expect(create.mock.calls[0]).toMatchObject([
          { access, effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" },
        ]);
      else expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
      expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
    },
  );

  it.each(["older", "newer"])(
    "uses a mixed-access room preset to complete a names-only result (%s first)",
    async (first) => {
      const { create, lookup } = await mixedBatch("workspace");
      const older = delayedPreview(preset);
      const newer = delayedPreview(namesOnly);
      lookup.mockImplementationOnce(older.load).mockImplementationOnce(newer.load);
      refreshModels();
      fireEvent.click(batchButton(/^alpha /));
      refreshModels();
      expect(lookup).toHaveBeenCalledTimes(3);
      await (first === "older" ? older : newer).release();
      const start = batchButton("在本机启动 ×2");
      expect.soft(start).toHaveProperty("disabled", true);
      await (first === "older" ? newer : older).release();
      fireEvent.click(start);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls[0]).toMatchObject([
        { effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" },
      ]);
      expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
    },
  );

  it("keeps mixed-access previews isolated across different room workspaces", async () => {
    const { create } = await launchInRoom("workspace");
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    await pick("权限", /^只读/);
    fireEvent.click(screen.getByRole("radio", { name: "指定房间" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "docs" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "build" }));
    await pick("思考强度", /xhigh/);
    fireEvent.click(batchButton("在本机启动 ×2"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toMatchObject([
      [{ effort: "ultra", expectedDefaultModel: null, previewRoomId: "build" }],
      [{ effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "docs" }],
    ]);
  });

  it.each(["read-only", "workspace"] as const)(
    "keeps the first %s row's fallback preview when the room workspace is unavailable",
    async (access) => {
      const { create, lookup } = await launchInRoom(access);
      const first = {
        ...models,
        cliEffort: { ...models.cliEffort, defaultModel: "astra" },
        roomWorkspaceUnavailable: true,
      };
      const second = { ...projectModels, roomWorkspaceUnavailable: true };
      lookup.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      await pick("思考强度", /Ultra/);
      fireEvent.click(batchButton("添加同类 Agent"));
      await switchAccessFrom(access);
      await pick("思考强度", /xhigh/);
      expect(lookup.mock.calls.map((call) => call[2])).toEqual(
        access === "read-only" ? [undefined, "/own"] : ["/own", undefined],
      );
      fireEvent.click(batchButton("在本机启动 ×2"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls).toMatchObject([
        [{ effort: "ultra", expectedDefaultModel: "astra", previewRoomId: "build" }],
        [{ effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" }],
      ]);
    },
  );

  async function switchDuringPreview(access: "read-only" | "workspace", previous: PreviewResult) {
    const { create, lookup } = await launchInRoom(access);
    const older = delayedPreview(previous);
    lookup.mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(older.load);
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    refreshModels();
    await switchAccessFrom(access);
    return { create, lookup, older, start: batchButton("在本机启动 ×2") };
  }

  it.each(
    (["read-only", "workspace"] as const).flatMap((access) =>
      ["solo", "older", "newer"].map((first) => ({ access, first })),
    ),
  )(
    "keeps an in-flight room preview when the copy switches from $access ($first first)",
    async ({ access, first }) => {
      const { create, lookup, older, start } = await switchDuringPreview(access, projectModels);
      const newer = delayedPreview(namesOnly);
      expect.soft(start).toHaveProperty("disabled", true);
      if (first === "solo") await older.release();
      else {
        lookup.mockImplementationOnce(newer.load);
        fireEvent.click(batchButton(/^alpha /));
        refreshModels();
        await (first === "older" ? older : newer).release();
        expect.soft(start).toHaveProperty("disabled", true);
        await (first === "older" ? newer : older).release();
      }
      fireEvent.click(start);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls[0]).toMatchObject([
        { effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" },
      ]);
      expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
    },
  );

  it.each(
    (["read-only", "workspace"] as const).flatMap((access) =>
      ["older", "newer"].flatMap((first) => [
        { access, first, menu: "模型", kind: "room", previous: models },
        { access, first, menu: "思考强度", kind: "room", previous: models },
        { access, first, menu: "思考强度", kind: "names", previous: namesOnly },
        { access, first, menu: "思考强度", kind: "invalidated", previous: changedModels },
        { access, first, menu: "思考强度", kind: "fallback", previous: models },
      ]),
    ),
  )(
    "loads the open $menu after switching from $access during a preview ($kind, $first first)",
    async ({ access, first, menu, kind, previous }) => {
      const fallback = kind === "fallback" ? { roomWorkspaceUnavailable: true } : {};
      const { create, lookup, older, start } = await switchDuringPreview(access, {
        ...previous,
        ...fallback,
      });
      const newer = delayedPreview({ ...projectModels, ...fallback });
      lookup.mockImplementationOnce(newer.load);
      fireEvent.click(field(menu));
      expect(lookup.mock.calls.map((call) => call[2])).toEqual(
        access === "read-only" ? [undefined, undefined, "/own"] : ["/own", "/own", undefined],
      );
      if (first === "older") await older.release();
      await newer.release();
      fireEvent.click(
        screen.getByRole("option", { name: menu === "模型" ? /^gpt-5\.5/ : /· xhigh/ }),
      );
      if (first === "newer") {
        expect(start).toHaveProperty("disabled", true);
        await older.release();
      }
      fireEvent.click(start);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      if (kind === "invalidated") expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
      else
        expect(create.mock.calls[0]).toMatchObject([
          kind === "fallback"
            ? { effort: "ultra", expectedDefaultModel: null }
            : { effort: "xhigh", expectedDefaultModel: "gpt-5.5" },
        ]);
      expect(create.mock.calls[1]).toMatchObject([
        menu === "模型"
          ? { model: "gpt-5.5" }
          : { effort: "xhigh", expectedDefaultModel: "gpt-5.5" },
      ]);
    },
  );

  it("waits for a delayed default directory before opening the workspace model list", async () => {
    let finish!: (path: string) => void;
    const directory = new Promise<string>((resolve) => (finish = resolve));
    const { lookup } = await launchInRoom("read-only", directory);
    const older = delayedPreview(models);
    lookup
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(older.load)
      .mockResolvedValueOnce(projectModels);
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    refreshModels();
    await pick("权限", /^工作区/);
    expect(field("模型")).toHaveProperty("disabled", true);
    expect(field("思考强度")).toHaveProperty("disabled", true);
    await act(async () => finish("/own"));
    expect(field("思考强度")).toHaveProperty("disabled", false);
    fireEvent.click(field("模型"));
    await older.release();
    expect(lookup.mock.calls.map((call) => call[2])).toEqual([undefined, undefined, "/own"]);
    expect(screen.getByRole("option", { name: /^gpt-5\.5/ })).toBeTruthy();
  });

  it("shows the latest list after switching back while older checks are pending", async () => {
    const { create, lookup, older, start } = await switchDuringPreview("workspace", changedModels);
    const other = delayedPreview(namesOnly);
    lookup.mockImplementationOnce(other.load).mockResolvedValueOnce(projectModels);
    refreshModels();
    await switchAccessFrom("read-only");
    fireEvent.click(field("思考强度"));
    await act(async () => undefined);
    expect(lookup).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole("option", { name: /· xhigh/ }));
    await other.release();
    expect(start).toHaveProperty("disabled", true);
    await older.release();
    fireEvent.click(start);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
    expect(create.mock.calls[1]).toMatchObject([
      { effort: "xhigh", expectedDefaultModel: "gpt-5.5" },
    ]);
  });

  it("keeps checking the old directory when the new permission's fallback is invalidated", async () => {
    const { create, lookup, older, start } = await switchDuringPreview("workspace", {
      ...projectModels,
      roomWorkspaceUnavailable: true,
    });
    lookup.mockResolvedValueOnce({ ...changedModels, roomWorkspaceUnavailable: true });
    refreshModels();
    await act(async () => undefined);
    expect(start).toHaveProperty("disabled", true);
    await older.release();
    fireEvent.click(start);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]).toMatchObject([
      { effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" },
    ]);
    expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
  });

  it.each(["read-only", "workspace"] as const)(
    "keeps the first %s row's known fallback after an offline lookup on the other permission",
    async (access) => {
      const { create, lookup } = await launchInRoom(access);
      const first = { ...projectModels, roomWorkspaceUnavailable: true };
      lookup.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("offline"));
      await pick("思考强度", /xhigh/);
      fireEvent.click(batchButton("添加同类 Agent"));
      await switchAccessFrom(access);
      refreshModels();
      await act(async () => undefined);
      expect(lookup).toHaveBeenCalledTimes(2);
      fireEvent.click(batchButton("在本机启动 ×2"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls[0]).toMatchObject([
        { effort: "xhigh", expectedDefaultModel: "gpt-5.5", previewRoomId: "build" },
      ]);
      expect(create.mock.calls[1]?.at(0)).not.toHaveProperty("effort");
    },
  );

  function typeModel(name: string) {
    fireEvent.click(field("模型"));
    fireEvent.change(field("过滤模型"), { target: { value: name } });
    fireEvent.click(screen.getByRole("option", { name: `使用「${name}」` }));
  }

  it.each(["listed", "omitted", "reselect"])(
    "checks a launch model change before carrying over the previous level (%s)",
    async (kind) => {
      const { local, open, create } = launch();
      if (kind === "listed") vi.mocked(local.launchModels).mockResolvedValue(projectModels);
      open();
      await pick("模型", /^astra$/);
      await pick("思考强度", /Ultra/);
      if (kind === "listed") await pick("模型", /^gpt-5.5$/);
      else {
        typeModel("gpt-5.5");
        expect.soft(field("思考强度").textContent).toContain("跟随");
        if (kind === "reselect") await pick("思考强度", /· high/);
      }
      fireEvent.click(batchButton("在本机启动"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      expect(create.mock.calls[0]).toMatchObject([{ model: "gpt-5.5" }]);
      if (kind === "omitted") expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
      else
        expect(create.mock.calls[0]).toMatchObject([
          { effort: kind === "listed" ? "xhigh" : "high" },
        ]);
    },
  );

  it("does not revive a carried level when a pending refresh omits the typed launch model", async () => {
    const { open, local, create } = launch();
    const pending = delayedPreview(models);
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(pending.load);
    open();
    await pick("思考强度", /Ultra/);
    typeModel("gpt-5.5");
    await pending.release();
    fireEvent.click(batchButton("在本机启动"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]).toMatchObject([{ model: "gpt-5.5" }]);
    expect(create.mock.calls[0]?.at(0)).not.toHaveProperty("effort");
  });

  it("keeps an effort chosen for a typed launch model when a refresh omits it again", async () => {
    const { open, local, create } = launch();
    const lookup = vi.mocked(local.launchModels);
    lookup.mockResolvedValue({ ...models, error: "partial" });
    open();
    await pick("思考强度", /Ultra/);
    typeModel("gpt-5.5");
    await act(async () => undefined);
    await pick("思考强度", /· high/);
    lookup.mockResolvedValue(models);
    refreshModels();
    await act(async () => undefined);
    fireEvent.click(batchButton("在本机启动"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]).toMatchObject([{ model: "gpt-5.5", effort: "high" }]);
  });

  it("retains a runtime-wide level when typing a different launch model", async () => {
    const { local, create } = makeLocal();
    local.launchModels = vi.fn<LocalAgentsState["launchModels"]>(async () => ({
      source: "runtime",
      efforts: [...runtimeReasoningEfforts("claude")],
      models: [{ id: "sonnet" }],
    }));
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude"
      >
        {null}
      </LocalLaunch>,
    );
    await pick("思考强度", /· high/);
    typeModel("another");
    fireEvent.click(batchButton("在本机启动"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]).toMatchObject([{ model: "another", effort: "high" }]);
  });

  async function batchWithDefaultConflict(access: "read-only" | "workspace") {
    const { create, lookup } = await launchInRoom(access);
    create
      .mockResolvedValueOnce({ id: "one", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(
        new LocalApiError("default changed", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
      );
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("添加同类 Agent"));
    fireEvent.click(batchButton("添加同类 Agent"));
    return { create, lookup };
  }

  it.each(
    (["read-only", "workspace"] as const).flatMap((access) =>
      [false, true].map((mixed) => ({ access, mixed })),
    ),
  )(
    "keeps a batch conflict after switching from $access in the same room project (mixed $mixed)",
    async ({ access, mixed }) => {
      const { create, lookup } = await batchWithDefaultConflict(access);
      if (mixed) {
        await switchAccessFrom(access);
        await pick("思考强度", /Ultra/);
      }
      fireEvent.click(batchButton("在本机启动 ×3"));
      await screen.findByText("default changed");
      lookup.mockRejectedValue(new Error("offline"));
      await switchAccessFrom(access);
      fireEvent.click(field("思考强度"));
      await act(async () => undefined);
      expect(lookup.mock.calls.at(-1)?.[3]).toBe("build");
      expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
      expect(field("思考强度")).toHaveProperty("disabled", true);
      lookup.mockResolvedValue(projectModels);
      refreshModels();
      await act(async () => undefined);
      await pick("思考强度", /· high/);
      fireEvent.click(batchButton("重试剩余 2 个"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
      expect(create.mock.calls.slice(2)).toMatchObject([
        [
          {
            name: "alpha2",
            expectedDefaultModel: "gpt-5.5",
            effort: "high",
            previewRoomId: "build",
          },
        ],
        [{ name: "alpha3" }],
      ]);
      expect(create.mock.calls[3]?.at(0)).not.toHaveProperty("effort");
    },
  );

  it.each(["another project", "explicit model"])(
    "keeps a verified choice on %s when a different default conflicts",
    async (choice) => {
      const { create } = await batchWithDefaultConflict("read-only");
      if (choice === "another project") {
        fireEvent.click(screen.getByRole("radio", { name: "指定房间" }));
        fireEvent.click(screen.getByRole("checkbox", { name: "docs" }));
        fireEvent.click(screen.getByRole("checkbox", { name: "build" }));
        await pick("思考强度", /· high/);
      } else {
        await pick("模型", /^astra$/);
      }
      fireEvent.click(batchButton("在本机启动 ×3"));
      await screen.findByText("default changed");
      fireEvent.click(batchButton("重试剩余 2 个"));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
      expect(create.mock.calls[2]?.at(0)).not.toHaveProperty("effort");
      expect(create.mock.calls[3]).toMatchObject([
        choice === "another project"
          ? {
              name: "alpha3",
              expectedDefaultModel: "gpt-5.5",
              effort: "high",
              previewRoomId: "docs",
            }
          : { name: "alpha3", effort: "ultra", model: "astra" },
      ]);
    },
  );

  it("does not carry the explicit launch model's effort to a names-only model after a conflict", async () => {
    const { create, lookup } = await batchWithDefaultConflict("read-only");
    await pick("模型", /^astra$/);
    fireEvent.click(batchButton("在本机启动 ×3"));
    await screen.findByText("default changed");
    lookup.mockResolvedValue(namesOnly);
    fireEvent.click(batchButton(/^alpha3 /));
    await pick("模型", /^gpt-5.5$/);
    fireEvent.click(batchButton("重试剩余 2 个"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    expect(create.mock.calls[3]).toMatchObject([{ model: "gpt-5.5", name: "alpha3" }]);
    expect(create.mock.calls[3]?.at(0)).not.toHaveProperty("effort");
  });

  it("requires a new CLI configuration and effort levels together after a default conflict", async () => {
    const { local, open, create } = launch();
    create.mockRejectedValueOnce(
      new LocalApiError("default changed", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
    );
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(batchButton("在本机启动"));
    await screen.findByText("default changed");
    const lookup = vi.mocked(local.launchModels);
    const broken = {
      ...preset,
      defaultModelUnknown: true,
      cliEffort: { ...preset.cliEffort, problems: ["~/.codex/config.toml"] },
    };
    const noCli = {
      ...projectModels,
      models: [{ id: "gpt-5.5", isDefault: true, efforts: ["high"] }],
    };
    for (const response of [broken, { ...noCli, cliEffort: undefined }, namesOnly, failedPreset]) {
      lookup.mockResolvedValueOnce(response);
      refreshModels();
      await act(async () => undefined);
      expect(field("思考强度")).toHaveProperty("disabled", true);
      if (response === broken) {
        expect(screen.getByText(/无法读取文件（~\/.codex\/config.toml）/)).toBeTruthy();
        expect(screen.queryByText(/已读取网关模型/)).toBeNull();
      }
    }
    lookup.mockResolvedValue(namesOnly);
    await pick("模型", /^gpt-5.5$/);
    expect(field("思考强度")).toHaveProperty("disabled", false);
    await pick("模型", /^运行时默认/);
    expect(field("思考强度")).toHaveProperty("disabled", true);
    lookup.mockResolvedValue(preset);
    refreshModels();
    await act(async () => undefined);
    await pick("思考强度", /· high/);
    fireEvent.click(batchButton("在本机启动"));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]).toMatchObject([
      { expectedDefaultModel: "gpt-5.5", effort: "high" },
    ]);
  });

  it("keeps the model optional and drops the override when switching back to Follow CLI", async () => {
    const { open, create } = launch();
    create.mockResolvedValueOnce({ id: "one", name: "alpha" } as LocalAgent);
    open();
    await pick("思考强度", /持续推理/);
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    await pick("思考强度", /跟随 CLI/);
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toEqual([
      [
        {
          provider: "codex",
          name: "alpha",
          access: "read-only",
          effort: "persistent",
          expectedDefaultModel: null,
        },
      ],
      [{ provider: "codex", name: "alpha2", access: "read-only" }],
    ]);
  });

  it("refits a fallback choice when the model list recovers", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        ...models,
        models: [{ id: "small", isDefault: true, efforts: ["low", "high"] }],
      });
    open();
    await pick("思考强度", /Ultra/);
    expect(screen.getByText("无法读取列表，可手动输入模型。")).toBeTruthy();
    fireEvent.click(field("模型"));
    await screen.findByRole("option", { name: "small" });
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    expect(field("思考强度").textContent).toContain("high");
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toMatchObject([{ effort: "high" }]);
  });

  const limited = {
    ...models,
    error: "partial",
    source: "preset" as const,
    models: [{ id: "small", isDefault: true, efforts: ["low", "high"] }],
  };

  it("keeps the corrected level and last usable model list if the next refresh fails", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(limited)
      .mockRejectedValue(new Error("offline"));
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(field("模型"));
    await screen.findByRole("option", { name: "small" });
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    expect(field("思考强度").textContent).toContain("high");
    fireEvent.click(field("模型"));
    await act(async () => undefined);
    expect(field("思考强度").textContent).toContain("high");
    expect(screen.getByRole("option", { name: "small" })).toBeTruthy();
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    fireEvent.click(field("思考强度"));
    await screen.findByRole("option", { name: /high/ });
    expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
    fireEvent.keyDown(field("思考强度"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toMatchObject([{ effort: "high" }]);
  });

  it("does not resurrect an old effort when the model regains support", async () => {
    const { open, local, create } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(limited)
      .mockResolvedValue({
        ...models,
        models: [{ id: "small", isDefault: true, efforts: ["low", "high", "ultra"] }],
      });
    open();
    await pick("思考强度", /Ultra/);
    fireEvent.click(field("模型"));
    await screen.findByRole("option", { name: "small" });
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    expect(field("思考强度").textContent).toContain("high");
    fireEvent.click(field("思考强度"));
    await screen.findByRole("option", { name: /Ultra/ });
    fireEvent.keyDown(field("思考强度"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toMatchObject([{ effort: "high" }]);
  });

  it("keeps runtime-level effort limits on network failure without per-model data", async () => {
    const { open, local } = launch();
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockResolvedValueOnce({ ...limited, models: [], efforts: ["low", "high"] })
      .mockRejectedValue(new Error("offline"));
    open();
    await pick("思考强度", /high/);
    fireEvent.click(field("思考强度"));
    await screen.findByRole("option", { name: /· high/ });
    expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
  });

  it("retains the last available model constraints on copy, undo and failed refresh", async () => {
    const { open, local, create } = launch();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockResolvedValueOnce({
        ...models,
        cliEffort: { ...models.cliEffort, defaultModel: "small" },
      })
      .mockImplementation(async () => {
        await pending;
        return { ...models, models: [], error: "unavailable" };
      });
    const view = open();
    await pick("思考强度", /high/);
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("添加同类 Agent");
    fireEvent.click(field("模型"));
    fireEvent.keyDown(field("过滤模型"), { key: "Escape" });
    click("移除 alpha2");
    click("撤销");
    expect(local.launchModels).toHaveBeenCalledTimes(2);
    view.unmount();
    open();
    await act(async () => finish());
    fireEvent.click(field("思考强度"));
    await screen.findByRole("option", { name: /high/ });
    expect(screen.queryByRole("option", { name: /Ultra/ })).toBeNull();
    fireEvent.keyDown(field("思考强度"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls).toMatchObject([[{ effort: "high" }], [{ effort: "high" }]]);
  });

  it("clears the first Bee's effort when its model changes in the previous step", async () => {
    const { local, create } = makeLocal();
    const memory = { current: null as LaunchMemory | null };
    local.launchModels = vi.fn(async () => ({
      source: "runtime" as const,
      efforts: ["off", "low", "high"],
      models: [
        { id: "bee-a", efforts: ["low", "high"] },
        { id: "bee-b", efforts: ["off"] },
      ],
    }));
    const open = (model: string) =>
      render(
        <LocalLaunch
          local={local}
          memory={memory}
          provider="bee"
          access="read-only"
          defaultName="alpha"
          providerLabel="Bee"
          model={model}
        >
          {null}
        </LocalLaunch>,
      );
    const view = open("bee-a");
    await pick("思考强度", /high/);
    view.unmount();
    open("bee-b");
    expect(field("思考强度").textContent).toContain("跟随");
    fireEvent.click(screen.getByRole("button", { name: "在本机启动" }));
    await act(async () => undefined);
    expect(create.mock.calls[0]).toEqual([
      { provider: "bee", access: "read-only", name: "alpha", model: "bee-b" },
    ]);
  });
});

describe("LocalLaunch 一次接入多个", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("按成员选择房间，排除当前房间时不提交其身份，失败重试只发送剩余成员的范围", async () => {
    const { local, create } = makeLocal();
    create
      .mockResolvedValueOnce({ id: "a1", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(new Error("retry beta"))
      .mockResolvedValueOnce({ id: "a2", name: "beta" } as LocalAgent);
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
        rooms={
          [
            { id: "build", name: "build" },
            { id: "docs", name: "docs" },
            { id: "old", name: "old", archivedAt: "2026-12-01" },
          ] as RoomSummary[]
        }
        identity={{ roomId: "build", ownerName: "rd", value: "review", onChange: vi.fn() }}
      >
        <span />
      </LocalLaunch>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "指定房间" }));
    expect(screen.queryByRole("checkbox", { name: "old" })).toBeNull();
    expect(screen.queryByText("或复制命令，到其他终端运行")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Agent 名称" }), {
      target: { value: "beta" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "build" }));
    expect(screen.queryByRole("textbox", { name: "身份" })).toBeNull();
    expect(screen.getByText("未选中任何房间，Agent 将等待加入。")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "docs" }));
    fireEvent.click(screen.getByRole("button", { name: /^alpha/ }));
    expect(screen.getByRole("checkbox", { name: "build" })).toHaveProperty("checked", true);
    expect(screen.getByRole("checkbox", { name: "docs" })).toHaveProperty("checked", false);
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    await screen.findByText("retry beta");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    const beta = { name: "beta", roomScope: { mode: "selected", rooms: ["docs"] } };
    expect(create.mock.calls).toMatchObject([
      [
        {
          name: "alpha",
          roomIdentity: { roomId: "build", identity: "review" },
          roomScope: { mode: "selected", rooms: ["build"] },
        },
      ],
      [beta],
      [beta],
    ]);
    for (const args of create.mock.calls.slice(1))
      expect(args).not.toMatchObject([{ roomIdentity: expect.anything() }]);
  });

  it("切换、对比和返回编辑时只展示当前成员的字段，保留不同的设置", () => {
    const { local, create } = makeLocal();
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
        identity={{ roomId: "build", ownerName: "rd", value: "审查", onChange: vi.fn() }}
      >
        {null}
      </LocalLaunch>,
    );
    const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "对比" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    const input = field("Agent 名称");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.change(field("身份"), { target: { value: "写文档" } });
    const alpha = screen.getByRole("button", { name: /^alpha/ });
    const beta = screen.getByRole("button", { name: /^beta/ });
    fireEvent.click(alpha);
    expect(field("Agent 名称").value).toBe("alpha");
    expect(field("身份").value).toBe("审查");
    expect(alpha.getAttribute("aria-expanded")).toBe("true");
    expect(beta.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    expect(screen.queryByRole("textbox", { name: "Agent 名称" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(field("Agent 名称").value).toBe("alpha");
    fireEvent.click(alpha);
    expect(screen.queryByRole("textbox", { name: "Agent 名称" })).toBeNull();
    fireEvent.click(beta);
    expect(field("身份").value).toBe("写文档");
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["alpha2", "alpha3"])(
    "对比时退回上一步，再次编辑仍选中 %s，改名只提交到该成员",
    async (target) => {
      const { local, create } = makeLocal();
      let next = 0;
      create.mockImplementation(
        async () => ({ id: `a${++next}`, name: `agent${next}` }) as LocalAgent,
      );
      const memory: { current: LaunchMemory | null } = { current: null };
      const page = (
        <LocalLaunch
          memory={memory}
          local={local}
          provider="claude"
          access="read-only"
          defaultName="alpha"
          providerLabel="Claude Code"
        >
          {null}
        </LocalLaunch>
      );
      const view = render(page);
      const add = screen.getByRole("button", { name: "添加同类 Agent" });
      fireEvent.click(add);
      fireEvent.click(add);
      if (target === "alpha2") fireEvent.click(screen.getByRole("button", { name: /^alpha2/ }));
      fireEvent.click(screen.getByRole("button", { name: "对比" }));
      view.unmount();

      render(page);
      expect(screen.queryByRole("textbox", { name: "Agent 名称" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      const field = screen.getByRole("textbox", { name: "Agent 名称" });
      expect(field).toHaveProperty("value", target);
      fireEvent.change(field, { target: { value: "renamed" } });
      fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×3/ }));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
      expect(create.mock.calls).toMatchObject(
        ["alpha", "alpha2", "alpha3"].map((name) => [{ name: name === target ? "renamed" : name }]),
      );
    },
  );

  it("逐项添加后依次启动，名字从第一个往后自增并跳过房间里已有的", async () => {
    let next = 0;
    const { local, create } = makeLocal();
    create.mockImplementation(
      async () => ({ id: `a${++next}`, name: `agent${next}` }) as LocalAgent,
    );
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude"
        takenNames={new Set(["rd-claude2"])}
        identity={{ roomId: "build", ownerName: "rd", value: "代码审查", onChange: vi.fn() }}
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    const add = screen.getByRole("button", { name: "添加同类 Agent" });
    expect(screen.queryByRole("spinbutton")).toBeNull();
    fireEvent.click(add);
    expect(document.activeElement).toHaveProperty("value", "rd-claude3");
    fireEvent.click(add);
    expect(document.activeElement).toHaveProperty("value", "rd-claude4");
    fireEvent.click(add);
    fireEvent.click(add);
    expect(add).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "移除 rd-claude6" }));
    fireEvent.click(screen.getByRole("button", { name: "移除 rd-claude5" }));
    expect(
      screen.getAllByLabelText("Agent 名称").map((el) => (el as HTMLInputElement).value),
    ).toEqual(["rd-claude", "rd-claude3", "rd-claude4"]);
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×3/ }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    expect(
      (create.mock.calls as unknown as Array<[{ name: string }]>).map(([body]) => body.name),
    ).toEqual(["rd-claude", "rd-claude3", "rd-claude4"]);
    for (const call of create.mock.calls) {
      expect(call).toMatchObject([
        { roomIdentity: { roomId: "build", ownerName: "rd", identity: "代码审查" } },
      ]);
    }
  });

  it("previews models only on demand in the directory used to launch", async () => {
    const { local } = makeLocal();
    local.directories = vi.fn(async () => ({
      defaults: { launch: "/work/project" },
    })) as unknown as LocalAgentsState["directories"];
    local.launchModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "project-model" }],
      efforts: [],
    }));
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="workspace"
        defaultName="alpha"
        providerLabel="Claude Code"
      >
        <span />
      </LocalLaunch>,
    );
    await screen.findByText("project");
    expect(local.launchModels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    await screen.findByRole("option", { name: "project-model" });
    expect(local.launchModels).toHaveBeenCalledWith("claude", undefined, "/work/project");
  });

  it.each([
    ["claude", "default", "directory"],
    ["claude", "cli", "duplicate"],
    ["claude", "default", "read-only"],
    ["codex", "cli", "directory"],
    ["codex", "cli", "read-only"],
    ["copilot", "cli", "directory"],
    ["copilot", "cli", "read-only"],
    ["gemini", "official", "directory"],
    ["gemini", "official", "read-only"],
  ] as const)(
    "clears a project model on %s / %s / %s before submitting",
    async (provider, profileId, change) => {
      const { local, create } = makeLocal();
      local.directories = vi.fn(async () => ({
        defaults: { launch: "/work/alpha" },
      })) as unknown as LocalAgentsState["directories"];
      local.runtimeProfiles = vi.fn(async () => ({
        profiles: { provider, hiveDefault: "cli", profiles: [] },
      })) as unknown as LocalAgentsState["runtimeProfiles"];
      local.launchModels = vi.fn(async (_provider, _profile, cwd) => ({
        source: "runtime" as const,
        models: [{ id: (cwd?.split("/").at(-1) ?? "terminal") + "-only" }],
        efforts: provider === "copilot" ? ["low", "high"] : [],
      }));
      create.mockResolvedValueOnce({ id: "a0", name: "first" } as LocalAgent);
      render(
        <LocalLaunch
          local={local}
          provider={provider}
          access="workspace"
          defaultName="tester"
          providerLabel={provider}
        >
          <span />
        </LocalLaunch>,
      );
      await screen.findByText("/work/alpha");
      const field = (name: string) => screen.getAllByRole("combobox", { name }).at(-1)!;
      if (provider === "gemini") {
        fireEvent.click(field("认证方式"));
        fireEvent.click(await screen.findByRole("option", { name: /^当前 Google 登录/ }));
      }
      if (provider === "claude" && profileId === "cli") {
        fireEvent.click(field("使用配置"));
        fireEvent.click(await screen.findByRole("option", { name: /^终端配置/ }));
      }
      fireEvent.click(field("模型"));
      fireEvent.click(await screen.findByRole("option", { name: "alpha-only" }));
      if (provider === "copilot") {
        fireEvent.click(field("思考强度"));
        fireEvent.click(await screen.findByRole("option", { name: /high/ }));
      }
      fireEvent.click(field("权限"));
      fireEvent.click(screen.getByRole("option", { name: /^完全访问/ }));
      if (change === "duplicate")
        fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
      expect(field("模型").textContent).toBe("alpha-only");
      if (change === "read-only") {
        fireEvent.click(field("权限"));
        fireEvent.click(screen.getByRole("option", { name: /^只读/ }));
      } else {
        fireEvent.click(screen.getAllByRole("button", { name: "手动输入路径" }).at(-1)!);
        const input = screen.getByRole("textbox", { name: "工作目录" });
        fireEvent.change(input, { target: { value: "/work/alpha " } });
        expect(field("模型").textContent).toBe("alpha-only");
        fireEvent.change(input, { target: { value: "/work/beta" } });
      }
      expect(field("模型").textContent).toBe("运行时默认");
      fireEvent.click(field("模型"));
      await screen.findByRole("option", {
        name: change === "read-only" ? "terminal-only" : "beta-only",
      });
      expect(screen.queryByRole("option", { name: "alpha-only" })).toBeNull();
      // 直接收起列表启动，不能依靠用户再点一次默认来清理旧选择。
      fireEvent.keyDown(screen.getByRole("combobox", { name: "过滤模型" }), { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /在本机启动/ }));
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(change === "duplicate" ? 2 : 1));
      if (change === "duplicate") {
        expect(create.mock.calls[0]).toMatchObject([
          { cwd: "/work/alpha", model: "alpha-only", profileId: "cli" },
        ]);
      }
      const [request] = create.mock.calls.at(-1)! as unknown as [Record<string, unknown>];
      expect(request).not.toHaveProperty("model");
      expect(request).not.toHaveProperty("effort");
      if (change === "read-only") expect(request).not.toHaveProperty("cwd");
      else expect(request.cwd).toBe("/work/beta");
    },
  );

  it("keeps an independent profile's model across projects and clears a changed default even on a collapsed row", async () => {
    const { local, create } = makeLocal();
    const memory: { current: LaunchMemory | null } = { current: null };
    let hiveDefault = "cli";
    local.runtimeProfiles = vi.fn(async () => ({
      profiles: { provider: "claude", hiveDefault, profiles: [] },
    })) as unknown as LocalAgentsState["runtimeProfiles"];
    local.directories = vi.fn(async () => ({
      defaults: { launch: "/work/alpha" },
    })) as unknown as LocalAgentsState["directories"];
    local.launchModels = vi.fn(async () => ({
      source: "runtime" as const,
      models: [{ id: "alpha-only" }, { id: "sonnet" }],
      efforts: ["low", "high"],
    }));
    const open = () =>
      render(
        <LocalLaunch
          memory={memory}
          local={local}
          provider="claude"
          access="workspace"
          defaultName="first"
          providerLabel="Claude Code"
        >
          {null}
        </LocalLaunch>,
      );
    const view = open();
    const field = (name: string) => screen.getAllByRole("combobox", { name }).at(-1)!;
    await screen.findByText("/work/alpha");
    fireEvent.click(field("模型"));
    fireEvent.click(await screen.findByRole("option", { name: "alpha-only" }));
    fireEvent.click(field("思考强度"));
    fireEvent.click(await screen.findByRole("option", { name: /low/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    fireEvent.click(field("使用配置"));
    fireEvent.click(screen.getByRole("option", { name: "官方订阅" }));
    expect(field("思考强度").textContent).toContain("跟随");
    fireEvent.click(field("模型"));
    fireEvent.click(await screen.findByRole("option", { name: "sonnet" }));
    fireEvent.click(field("思考强度"));
    fireEvent.click(await screen.findByRole("option", { name: /high/ }));
    fireEvent.click(screen.getAllByRole("button", { name: "手动输入路径" }).at(-1)!);
    fireEvent.change(screen.getByRole("textbox", { name: "工作目录" }), {
      target: { value: "/work/beta" },
    });
    expect(field("模型").textContent?.toLowerCase()).toBe("sonnet");
    view.unmount();
    hiveDefault = "official";
    open();
    await screen.findAllByText("跟随默认（官方订阅）");
    await vi.waitFor(() => expect(screen.queryByText("alpha-only")).toBeNull());
    create.mockResolvedValueOnce({ id: "first", name: "first" } as LocalAgent);
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[0]).toEqual([
      {
        provider: "claude",
        name: "first",
        profileId: "default",
        access: "workspace",
        cwd: "/work/alpha",
      },
    ]);
    expect(create.mock.calls[1]).toMatchObject([
      { profileId: "official", model: "sonnet", effort: "high", cwd: "/work/beta" },
    ]);
  });

  it.each(["workspace", "read-only"] as const)(
    "配置迟到时保留配置行及正在编辑的身份（%s）",
    async (access) => {
      const { local } = makeLocal();
      local.directories = vi.fn(async () => ({
        defaults: { launch: "/work/alpha" },
      })) as unknown as LocalAgentsState["directories"];
      let loaded!: () => void;
      const pending = new Promise<void>((resolve) => {
        loaded = resolve;
      });
      local.runtimeProfiles = vi.fn(async () => {
        await pending;
        return { profiles: { provider: "claude", hiveDefault: "official", profiles: [] } };
      }) as unknown as LocalAgentsState["runtimeProfiles"];
      render(
        <LocalLaunch
          local={local}
          provider="claude"
          access={access}
          defaultName="alpha"
          providerLabel="Claude Code"
          identity={{ roomId: "build", ownerName: "rd", value: "", onChange: vi.fn() }}
        >
          {null}
        </LocalLaunch>,
      );
      const field = screen.getByRole("combobox", { name: "使用配置" });
      expect(field).toHaveProperty("disabled", true);
      expect(field.textContent).toContain("加载中");
      const model = screen.getByRole("combobox", { name: "模型" });
      expect(model).toHaveProperty("disabled", true);
      const identity = screen.getByRole("textbox", { name: "身份" });
      identity.focus();
      fireEvent.change(identity, { target: { value: "QA team 3" } });
      loaded();
      await vi.waitFor(() => expect(field).toHaveProperty("disabled", false));
      expect(screen.getByRole("combobox", { name: "使用配置" })).toBe(field);
      expect(screen.getByRole("combobox", { name: "模型" })).toBe(model);
      expect(model).toHaveProperty("disabled", false);
      expect(field.textContent).toContain("官方订阅");
      expect(document.activeElement).toBe(identity);
      expect(identity).toHaveProperty("value", "QA team 3");
    },
  );

  it("切换项目后忽略先前的模型列表，即使再次回到同一项目", async () => {
    const { local } = makeLocal();
    local.directories = vi.fn(async () => ({
      defaults: { launch: "/work/alpha" },
    })) as unknown as LocalAgentsState["directories"];
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    local.launchModels = vi
      .fn<LocalAgentsState["launchModels"]>()
      .mockImplementationOnce(async () => {
        await first;
        return { source: "runtime", models: [{ id: "stale" }], efforts: [] };
      })
      .mockResolvedValue({ source: "runtime", models: [{ id: "current" }], efforts: [] });
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="workspace"
        defaultName="alpha"
        providerLabel="Claude Code"
      >
        {null}
      </LocalLaunch>,
    );
    await screen.findByText("/work/alpha");
    const models = () => screen.getByRole("combobox", { name: "模型" });
    fireEvent.click(models());
    fireEvent.keyDown(screen.getByRole("combobox", { name: "过滤模型" }), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "手动输入路径" }));
    const path = screen.getByRole("textbox", { name: "工作目录" });
    fireEvent.change(path, { target: { value: "/work/beta" } });
    fireEvent.change(path, { target: { value: "/work/alpha" } });
    fireEvent.click(models());
    await screen.findByRole("option", { name: "current" });
    await act(async () => resolveFirst());
    expect(screen.queryByRole("option", { name: "stale" })).toBeNull();
    expect(screen.getByRole("option", { name: "current" })).toBeTruthy();
  });

  it("keeps settings on undo, rejects duplicates, and retries only unsent agents", async () => {
    const { local, create } = makeLocal();
    local.runtimeProfiles = vi.fn(async () => ({
      profiles: { provider: "claude", hiveDefault: "cli", profiles: [] },
    })) as unknown as LocalAgentsState["runtimeProfiles"];
    create
      .mockResolvedValueOnce({ id: "a1", name: "alpha" } as LocalAgent)
      .mockRejectedValueOnce(new Error("second failed"))
      .mockResolvedValueOnce({ id: "a2", name: "beta" } as LocalAgent);
    const onLaunched = vi.fn();
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
        identity={{ roomId: "build", ownerName: "rd", value: "review", onChange: vi.fn() }}
        onLaunched={onLaunched}
      >
        <span />
      </LocalLaunch>,
    );
    await screen.findByRole("combobox", { name: "使用配置" });
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    const second = screen.getAllByLabelText("Agent 名称")[1]!;
    fireEvent.change(second, { target: { value: "ALPHA" } });
    expect(screen.getByRole("button", { name: /在本机启动/ })).toHaveProperty("disabled", true);
    fireEvent.change(second, { target: { value: "beta" } });
    fireEvent.click(screen.getAllByRole("combobox", { name: "使用配置" }).at(-1)!);
    fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
    fireEvent.change(document.querySelectorAll("textarea")[1]!, { target: { value: "test" } });
    fireEvent.click(screen.getByRole("button", { name: "移除 beta" }));
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(document.querySelectorAll("textarea")[1]?.value).toBe("test");
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("second failed");
    expect(onLaunched).not.toHaveBeenCalled();
    expect(nameField().value).toBe("beta");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(onLaunched).toHaveBeenCalledOnce());
    expect(create.mock.calls).toMatchObject([
      [{ name: "alpha", profileId: "default", roomIdentity: { identity: "review" } }],
      [{ name: "beta", profileId: "official", roomIdentity: { identity: "test" } }],
      [{ name: "beta", profileId: "official", roomIdentity: { identity: "test" } }],
    ]);
  });

  it("starts browser login from the launch picker and selects official subscription once signed in", async () => {
    const { local } = makeLocal();
    const signedOut = {
      provider: "claude" as const,
      hiveDefault: "cli",
      official: {
        active: false,
        login: "no" as const,
        loginCommand: "claude auth login",
        leftover: [],
      },
      profiles: [],
      unsaved: false,
      ccSwitch: null,
    };
    const signedIn = {
      ...signedOut,
      official: { ...signedOut.official, login: "yes" as const },
    };
    local.runtimeProfiles = vi.fn(async () => ({
      profiles: signedOut,
    })) as unknown as LocalAgentsState["runtimeProfiles"];
    local.startRuntimeLogin = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "succeeded" as const, id: "s1" },
      profiles: signedIn,
    })) as unknown as LocalAgentsState["startRuntimeLogin"];
    local.runtimeLoginStatus = vi.fn() as unknown as LocalAgentsState["runtimeLoginStatus"];
    local.cancelRuntimeLogin = vi.fn() as unknown as LocalAgentsState["cancelRuntimeLogin"];
    local.openRuntimeLogin = vi.fn(
      async () => undefined,
    ) as unknown as LocalAgentsState["openRuntimeLogin"];
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
      >
        {null}
      </LocalLaunch>,
    );
    const picker = await screen.findByRole("combobox", { name: "使用配置" });
    fireEvent.click(picker);
    const option = await screen.findByRole("option", { name: /官方订阅/ });
    expect(option.getAttribute("aria-disabled")).toBeNull();
    expect(option.textContent).toContain("未登录，选中后登录");
    fireEvent.click(option);
    await vi.waitFor(() =>
      expect(local.startRuntimeLogin).toHaveBeenCalledWith("claude", undefined),
    );
    await vi.waitFor(() => expect(picker.textContent).toContain("官方订阅"));
    expect(screen.getByRole("button", { name: /在本机启动/ })).toHaveProperty("disabled", false);
  });

  it("cancels pending browser login and unlocks profile pickers when the active draft is removed", async () => {
    const { local } = makeLocal();
    local.runtimeProfiles = vi.fn(async () => ({
      profiles: {
        provider: "claude" as const,
        hiveDefault: "cli",
        official: {
          active: false,
          login: "no" as const,
          loginCommand: "claude auth login",
          leftover: [],
        },
        profiles: [],
        unsaved: false,
        ccSwitch: null,
      },
    })) as unknown as LocalAgentsState["runtimeProfiles"];
    local.startRuntimeLogin = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
    })) as unknown as LocalAgentsState["startRuntimeLogin"];
    local.runtimeLoginStatus = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
    })) as unknown as LocalAgentsState["runtimeLoginStatus"];
    local.cancelRuntimeLogin = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "cancelled" as const, id: "s1" },
    })) as unknown as LocalAgentsState["cancelRuntimeLogin"];
    local.openRuntimeLogin = vi.fn(
      async () => undefined,
    ) as unknown as LocalAgentsState["openRuntimeLogin"];

    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
      >
        {null}
      </LocalLaunch>,
    );
    await screen.findByRole("combobox", { name: "使用配置" });
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    fireEvent.click(screen.getAllByRole("combobox", { name: "使用配置" }).at(-1)!);
    fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
    expect(await screen.findByText("等你在浏览器里登录…")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "移除 alpha2" }));
    expect(local.cancelRuntimeLogin).toHaveBeenCalledWith("claude");
    expect(screen.queryByText("等你在浏览器里登录…")).toBeNull();
    expect(screen.getByRole("combobox", { name: "使用配置" })).toHaveProperty("disabled", false);
  });

  async function failSecondLaunch() {
    const { local, create } = makeLocal();
    const memory: { current: LaunchMemory | null } = { current: null };
    const first = { id: "1", name: "alpha", status: "starting" } as LocalAgent;
    create.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("second failed"));
    const page = (agents: LocalAgent[] = []) => (
      <LocalLaunch
        memory={memory}
        local={{ ...local, agents }}
        provider="claude"
        access="read-only"
        defaultName="alpha"
        providerLabel="Claude Code"
      >
        {null}
      </LocalLaunch>
    );
    const view = render(page());
    const add = screen.getByRole("button", { name: "添加同类 Agent" });
    fireEvent.click(add);
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×3/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("second failed");
    expect(document.activeElement).toBe(screen.getAllByLabelText("Agent 名称")[0]);
    view.unmount();
    return { create, page, first };
  }

  it("对比后可从失败项重试，已创建的成员不可编辑，也不会再次提交", async () => {
    const { create, page, first } = await failSecondLaunch();
    create
      .mockResolvedValueOnce({ id: "2", name: "alpha2" } as LocalAgent)
      .mockResolvedValueOnce({ id: "3", name: "alpha3" } as LocalAgent);
    render(page());
    expect(screen.queryByRole("button", { name: /^alpha(\s|$)/ })).toBeNull();
    expect(screen.getByText("接入失败")).toBeTruthy();
    expect(screen.getByText("待启动")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByRole("alert").textContent).toBe("second failed");
    fireEvent.click(screen.getByRole("button", { name: "重试剩余 2 个" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    expect(create.mock.calls.slice(2)).not.toContainEqual([
      expect.objectContaining({ name: first.name }),
    ]);
    expect(create.mock.calls[2]).toEqual(create.mock.calls[1]);
  });

  it("keeps the failed row's message across steps until that row is edited or retried", async () => {
    const { create, page } = await failSecondLaunch();
    create.mockRejectedValueOnce(new Error("retry failed"));
    const restored = render(page());
    expect(screen.getByRole("alert").textContent).toBe("second failed");
    const [failed, other] = screen.getAllByLabelText("Agent 名称");
    expect(document.activeElement).not.toBe(failed);
    fireEvent.change(other!, { target: { value: "third" } });
    expect(screen.getByRole("alert").textContent).toBe("second failed");
    fireEvent.click(screen.getByRole("button", { name: /重试剩余 2 个/ }));
    expect(screen.queryByText("second failed")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toBe("retry failed");
    expect(create.mock.calls[2]).toEqual(create.mock.calls[1]);
    fireEvent.change(failed!, { target: { value: "second" } });
    expect(screen.queryByRole("alert")).toBeNull();
    restored.unmount();
    render(page());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["scroll", "pending scroll", "wheel", "edit"])(
    "keeps a restored error visible through status and profile changes until %s",
    async (interaction) => {
      const { first, page } = await failSecondLaunch();
      const resize = new Map<Element, () => void>();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private callback: () => void) {}
          observe(target: Element) {
            resize.set(target, this.callback);
          }
          disconnect() {
            for (const [target, callback] of resize)
              if (callback === this.callback) resize.delete(target);
          }
        },
      );
      const restored = render(page());
      const alert = screen.getByRole("alert");
      const list = alert.closest<HTMLElement>(".local-launch")!;
      const results = list.querySelector(".launch-roster")!;
      const form = list.querySelector("form")!;
      const focus = document.activeElement;
      let top = 340;
      vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 375, 419));
      vi.spyOn(alert, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, top - list.scrollTop, 350, 36),
      );
      expect(resize.has(results)).toBe(true);
      resize.get(results)?.();
      expect(list.scrollTop).toBe(0);
      top += 98;
      restored.rerender(page([{ ...first, status: "running" }]));
      expect(alert.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      expect(alert.getBoundingClientRect().bottom).toBeLessThanOrEqual(419);
      fireEvent.scroll(list); // our own adjustment must not cancel the next one
      top += 22;
      resize.get(form)?.();
      expect(alert.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      expect(alert.getBoundingClientRect().bottom).toBeLessThanOrEqual(419);
      expect(document.activeElement).toBe(focus);

      if (interaction === "scroll" || interaction === "pending scroll") {
        list.scrollTop = 5;
        if (interaction === "scroll") fireEvent.scroll(list);
      } else if (interaction === "wheel") fireEvent.wheel(list);
      else
        fireEvent.input(screen.getAllByLabelText("Agent 名称")[1]!, { target: { value: "third" } });
      const position = list.scrollTop;
      top += 100;
      resize.get(results)?.();
      restored.rerender(page([first]));
      expect(list.scrollTop).toBe(position);
      expect(screen.getByRole("alert").textContent).toBe("second failed");
      restored.unmount();
      expect(resize.has(results)).toBe(false);
    },
  );

  it.each(["", "已有身份"])("留空或没改过不覆盖旧设置 %s", async (value) => {
    const { local, create } = makeLocal();
    render(
      <LocalLaunch
        local={local}
        provider="claude"
        access="read-only"
        defaultName="rd-claude"
        providerLabel="Claude Code"
        identity={{ roomId: "build", ownerName: "rd", value, onChange: vi.fn() }}
        {...(value
          ? { rejoin: { participantId: "original", name: "rd-claude", cwd: null, identity: value } }
          : {})}
      >
        <span />
      </LocalLaunch>,
    );
    fireEvent.click(screen.getByRole("button", { name: value ? "确认重新接入" : "在本机启动" }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]).toEqual([
      expect.not.objectContaining({ roomIdentity: expect.anything() }),
    ]);
  });
});

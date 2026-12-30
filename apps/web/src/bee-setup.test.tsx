// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CreateLocalAgentRequest,
  LocalAgentModelsResponse,
  LocalProviderInfo,
  RuntimeConfig,
} from "@superhive/protocol";
import type { LocalAgentsState, RuntimeConfigResult } from "./local-agents";
import { BeeSetup, beeCredentialsReady, beeReady, type BeeSetupApi } from "./bee-setup";
import { AgentSetupDialog } from "./agent-setup-dialog";
import type { AgentSetupStep } from "./agent-setup";
import type { SelectableAgentProvider } from "./agent-name";

afterEach(cleanup);

// 9 家：超过 8 项，服务商下拉自动带过滤框（服务端实际有十几家）
const PROVIDERS = [
  "anthropic",
  "openai",
  "openrouter",
  "deepseek",
  "google",
  "xai",
  "mistral",
  "groq",
  "custom",
];

/** 和 Server 的 RuntimeConfigStore 给内置 Bee 的形状一致 */
function piConfig({
  provider,
  key,
  url,
  model,
}: { provider?: string; key?: string; url?: string; model?: string } = {}): RuntimeConfig {
  const field = (set: boolean, masked: string | undefined, location: string) => ({
    set,
    masked: masked ?? null,
    editable: true,
    location,
  });
  return {
    provider: "bee",
    credentials: {
      provider: "bee",
      files: ["~/.superhive/bee/auth.json", "~/.superhive/bee/models.json"],
      configured: Boolean(provider),
      ...(provider ? { providerId: provider } : { note: "还没选服务商" }),
      effect: "nextTurn",
      baseUrl: field(Boolean(url), url, "models.json"),
      apiKey: field(Boolean(key), key, "auth.json"),
    },
    fields: [
      {
        id: "provider",
        group: "access",
        kind: "select",
        options: PROVIDERS,
        value: provider ?? null,
        editable: true,
        location: "settings.json → defaultProvider",
      },
      {
        id: "model",
        group: "access",
        kind: "model",
        value: provider && model ? `${provider}/${model}` : null,
        editable: true,
        location: "settings.json → defaultModel",
      },
    ],
    mcp: { supported: false, file: "", canToggle: false, servers: [] },
    prompt: null,
    rawFiles: [],
  };
}

const result = (config: RuntimeConfig): RuntimeConfigResult => ({ config, agents: [] });

/** 默认服务商 DeepSeek 的在前，再列另一个也填了 key 的 Anthropic（和 Server 的 listPiModels 一样） */
const MODELS = [
  { id: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash" },
  { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro" },
  { id: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
];

function api(initial: RuntimeConfig) {
  let current = initial;
  const models = (): LocalAgentModelsResponse => {
    const model = current.fields.find((field) => field.id === "model")?.value;
    return {
      source: "runtime",
      efforts: ["off", "low", "medium", "high"],
      models: MODELS.map((entry) => (entry.id === model ? { ...entry, isDefault: true } : entry)),
    };
  };
  const client = {
    runtimeConfig: vi.fn(async () => result(current)),
    runtimeModels: vi.fn(async () => models()),
    updateRuntimeFields: vi.fn(async (_provider: string, values: Record<string, unknown>) => {
      const provider = typeof values.provider === "string" ? values.provider : undefined;
      if (provider) current = piConfig({ provider });
      if (typeof values.model === "string") {
        const [id, ...rest] = values.model.split("/");
        current = piConfig({
          provider: id!,
          key: current.credentials.apiKey.masked ?? undefined,
          url: current.credentials.baseUrl.masked ?? undefined,
          model: rest.join("/"),
        });
      }
      return result(current);
    }),
    updateRuntimeCredentials: vi.fn(
      async (_provider: string, input: { apiKey?: string; baseUrl?: string }) => {
        const provider = current.credentials.providerId!;
        current = piConfig({
          provider,
          key: input.apiKey ? "sk-d••••6789" : (current.credentials.apiKey.masked ?? undefined),
          url: input.baseUrl ?? current.credentials.baseUrl.masked ?? undefined,
        });
        return { ...current.credentials, agents: [] };
      },
    ),
  };
  return client as typeof client & BeeSetupApi;
}

const READY = { provider: "deepseek", key: "sk-d••••6789", model: "deepseek-flash" };

describe("beeReady", () => {
  it("needs a provider, a key, a model, and a base URL for a custom endpoint", () => {
    expect(beeReady(undefined)).toBe(false);
    expect(beeReady(piConfig())).toBe(false);
    expect(beeReady(piConfig({ provider: "deepseek", key: "sk" }))).toBe(false);
    expect(beeCredentialsReady(piConfig({ provider: "deepseek", key: "sk" }))).toBe(true);
    expect(beeReady(piConfig({ provider: "deepseek", key: "sk", model: "deepseek-chat" }))).toBe(
      true,
    );
    expect(beeReady(piConfig({ provider: "custom", key: "sk", model: "qwen" }))).toBe(false);
    expect(beeCredentialsReady(piConfig({ provider: "custom", key: "sk" }))).toBe(false);
    expect(
      beeReady(piConfig({ provider: "custom", key: "sk", url: "https://x/v1", model: "qwen" })),
    ).toBe(true);
  });
});

describe("BeeSetup (settings → Agent runtimes)", () => {
  it("stays open when already set up, has no wizard hints, and tells the panel after each save", async () => {
    const client = api(piConfig(READY));
    const saved = vi.fn();
    render(<BeeSetup api={client} onSaved={saved} />);
    const provider = (await screen.findByRole("combobox", { name: "服务商" })) as HTMLButtonElement;
    expect(provider.textContent).toContain("DeepSeek");
    expect(screen.getByText("sk-d••••6789")).toBeTruthy();
    expect(screen.queryByText("用 DeepSeek 的 deepseek-flash")).toBeNull();
    expect(screen.queryByText("配好了，可以下一步")).toBeNull();
    // 配好了就拉模型列表，下拉里是当前模型
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledWith("bee", false));

    // 不是原生 select：点开是自己的面板，选一家
    fireEvent.click(provider);
    fireEvent.click(await screen.findByRole("option", { name: "Anthropic" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("bee", { provider: "anthropic" });
  });

  it("lists providers in the app's own dropdown with a filter box, not a native select", async () => {
    const client = api(piConfig());
    const { container } = render(<BeeSetup api={client} />);
    const provider = (await screen.findByRole("combobox", { name: "服务商" })) as HTMLButtonElement;
    expect(container.querySelector("select")).toBeNull();
    expect(provider.tagName).toBe("BUTTON");
    // 还没选：触发框写「（选一个）」
    expect(provider.textContent).toContain("（选一个）");
    expect(screen.queryByRole("option")).toBeNull();

    fireEvent.click(provider);
    const filter = (await screen.findByRole("combobox", {
      name: "过滤服务商",
    })) as HTMLInputElement;
    expect(filter.placeholder).toBe("过滤 9 个服务商");
    expect(document.activeElement).toBe(filter);
    expect(screen.getAllByRole("option")).toHaveLength(9);

    // 打字过滤，回车选中匹配的那一个；选完收起，触发框显示选中的那家
    fireEvent.change(filter, { target: { value: "openr" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "OpenRouter",
    ]);
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("bee", { provider: "openrouter" });
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    expect(provider.textContent).toContain("OpenRouter");
    expect(provider.textContent).not.toContain("（选一个）");
  });

  it("walks through provider → API key → model, saving Bee's default model", async () => {
    const client = api(piConfig());
    render(<BeeSetup api={client} />);

    const provider = (await screen.findByRole("combobox", { name: "服务商" })) as HTMLButtonElement;
    // 还没选服务商：没有 key 和模型可填
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "模型" })).toBeNull();
    // 点开才出选项，常用服务商和自定义地址都在
    fireEvent.click(provider);
    expect(await screen.findByRole("option", { name: "DeepSeek" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "自定义（OpenAI 兼容地址）" })).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: "DeepSeek" }));
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("bee", { provider: "deepseek" });
    const key = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(key.type).toBe("password");
    expect(key.placeholder).toBe("粘贴 DeepSeek 的 API key");
    // 第一次填：只有「保存」，没有「取消」
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
    expect(
      within(key.closest<HTMLElement>(".control-row")!).getByRole("button", { name: "保存" }),
    ).toBeTruthy();
    // 没填 key：保存按钮不可用，也不拉模型列表
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(client.runtimeModels).not.toHaveBeenCalled();

    fireEvent.change(key, { target: { value: " sk-deepseek-0123456789 " } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(client.updateRuntimeCredentials).toHaveBeenCalledWith("bee", {
        apiKey: "sk-deepseek-0123456789",
      }),
    );
    // 存好了只显示打码后的值，模型列表按新 key 拉
    expect(await screen.findByText("sk-d••••6789")).toBeTruthy();
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledWith("bee", false));

    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: /^DeepSeek V4 Pro/ }));
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("bee", {
        model: "deepseek/deepseek-v4-pro",
      }),
    );
  });

  it("replacing the key keeps the old one until saved", async () => {
    const client = api(piConfig(READY));
    render(<BeeSetup api={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "更换" }));
    const key = screen.getByLabelText("API key") as HTMLInputElement;
    expect(key.placeholder).toBe("留空则不换 key");
    // 「取消 / 保存」就在输入框这一行的右边（原来「更换」的位置），和「更换」一样大
    const row = key.closest<HTMLElement>(".control-row")!;
    const cancel = within(row).getByRole("button", { name: "取消" });
    const save = within(row).getByRole("button", { name: "保存" });
    expect(cancel.classList.contains("btn-sm")).toBe(false);
    expect(save.classList.contains("btn-sm")).toBe(false);
    const buttons = row.querySelector(".control-row-actions")!;
    expect(buttons.contains(cancel)).toBe(true);
    expect(buttons.contains(save)).toBe(true);
    fireEvent.click(cancel);
    expect(screen.getByText("sk-d••••6789")).toBeTruthy();
    expect(client.updateRuntimeCredentials).not.toHaveBeenCalled();
  });

  it("asks for the base URL of a custom OpenAI-compatible endpoint together with the key", async () => {
    const client = api(piConfig({ provider: "custom" }));
    render(<BeeSetup api={client} />);
    const url = (await screen.findByLabelText("接口地址")) as HTMLInputElement;
    const key = screen.getByLabelText("API key") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    // 两个输入框各占一行，按钮只跟在 key 那一行后面
    expect(url.closest(".control-row")!.contains(save)).toBe(false);
    expect(key.closest(".control-row")!.contains(save)).toBe(true);
    expect(screen.getAllByRole("button", { name: "保存" })).toHaveLength(1);
    fireEvent.change(key, { target: { value: "sk-gateway-0123456789" } });
    // 自定义地址没填 URL 不能存
    expect(save.disabled).toBe(true);
    fireEvent.change(url, { target: { value: "https://gateway.example.com/v1" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(client.updateRuntimeCredentials).toHaveBeenCalledWith("bee", {
        apiKey: "sk-gateway-0123456789",
        baseUrl: "https://gateway.example.com/v1",
      }),
    );
    expect(await screen.findByRole("combobox", { name: "模型" })).toBeTruthy();
  });

  it("shows why it can't save", async () => {
    const client = api(piConfig({ provider: "deepseek" }));
    client.updateRuntimeCredentials.mockRejectedValueOnce(new Error("写不进 auth.json"));
    render(<BeeSetup api={client} />);
    fireEvent.change(await screen.findByLabelText("API key"), {
      target: { value: "sk-deepseek-0123456789" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toBe("写不进 auth.json");
  });
});

/** 接入向导整个弹窗：第 1 步的 Bee 卡片，一路点到第 2 步「在本机启动」 */
function renderWizard(config: RuntimeConfig) {
  const bee = api(config);
  const create = vi.fn(async (request: CreateLocalAgentRequest) => ({
    id: "agent-1",
    ...request,
    status: "starting",
  }));
  const providers: LocalProviderInfo[] = (
    ["codex", "claude", "copilot", "opencode", "omp", "gemini", "agy", "grok"] as const
  ).map((provider) => ({ provider, command: provider, installed: true, version: "1.0.0" }));
  const local = {
    ...bee,
    enabled: true,
    mode: "local",
    canManage: true,
    agents: [],
    providers,
    refreshProviders: vi.fn(async () => undefined),
    agentClis: vi.fn(async () => ({ tools: [], job: null, jobs: [] })),
    agentCliCurrent: vi.fn(async () => []),
    directories: vi.fn(async () => ({ defaults: { launch: "/tmp" } })),
    create,
  } as unknown as LocalAgentsState;
  const noop = () => undefined;

  function Harness() {
    const [step, setStep] = useState<AgentSetupStep>(1);
    const [provider, setProvider] = useState<SelectableAgentProvider>("codex");
    const [chosen, setChosen] = useState(false);
    return (
      <AgentSetupDialog
        agentAccess="read-only"
        agentConnected={false}
        agentDialogCloseRef={{ current: null }}
        agentDialogRef={{ current: null }}
        agentProvider={provider}
        agentProviderChosen={chosen}
        agentStep={step}
        agentStepHeadingRef={{ current: null }}
        base="http://127.0.0.1:8787"
        chooseAgentAccess={noop}
        closeAgentDialog={noop}
        copiedCommand={undefined}
        copyCommand={async () => undefined}
        copyError={undefined}
        goToAgentStep={setStep}
        local={local}
        meta={undefined}
        openRuntimeSettings={noop}
        roomId="general"
        setAgentConnected={noop}
        setAgentProvider={setProvider}
        setAgentProviderChosen={setChosen}
        takenAgentNames={new Set()}
        username="rd"
      />
    );
  }
  render(<Harness />);
  const beeRadio = () => screen.getByRole("radio", { name: /^Bee/ });
  const card = () => beeRadio().closest<HTMLElement>(".provider-bee")!;
  const next = () => screen.getByRole("button", { name: /下一步/ }) as HTMLButtonElement;
  /** 第 1 步点到第 2 步，点「在本机启动」，返回创建请求 */
  const launch = async () => {
    fireEvent.click(next());
    expect(screen.queryByRole("button", { name: "下一步" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "在本机启动" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    return create.mock.calls[0]![0];
  };
  return { bee, create, beeRadio, card, next, launch };
}

describe("Bee card (agent setup step 1)", () => {
  it("puts Bee alone in the built-in group, ahead of the third-party CLIs", async () => {
    const { beeRadio, card } = renderWizard(piConfig(READY));
    const group = screen.getByRole("radiogroup");
    const radios = within(group).getAllByRole("radio");
    expect(radios[0]).toBe(beeRadio());
    // 「内置」一组只有 Bee 这一张整行的卡片；其它 CLI 在「第三方 CLI」一组的网格里
    const builtin = within(group).getByRole("group", { name: "内置" });
    expect(within(builtin).getAllByRole("radio")).toEqual([beeRadio()]);
    expect(builtin.contains(card())).toBe(true);
    const clis = within(group).getByRole("group", { name: "第三方 CLI" });
    const grid = clis.querySelector(".provider-selector")!;
    // 能配置的 CLI 和它的「配置」按钮包在一格里（.provider-card-slot），也算在网格里
    expect(
      radios
        .slice(1)
        .every(
          (radio) =>
            radio.parentElement === grid ||
            (radio.parentElement!.classList.contains("provider-card-slot") &&
              radio.parentElement!.parentElement === grid),
        ),
    ).toBe(true);
    // 勾在整张卡片上，不在单选项里；外框也在整张卡片上
    await within(card()).findByRole("button", { name: "配置" });
    expect(beeRadio().querySelector(".provider-check")).toBeNull();
    expect(beeRadio().classList.contains("provider-card")).toBe(false);
    expect(card().querySelector(".provider-bee-head > .provider-check")).toBeTruthy();
  });

  it("shows a configured Bee as one line — provider, model, 配置 — and expands it in place", async () => {
    const { bee, card, beeRadio, next, launch } = renderWizard(piConfig(READY));
    const toggle = await within(card()).findByRole("button", { name: "配置" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // 收起时：服务商名字和模型下拉，没有服务商下拉和 key
    expect(within(card()).getByText("DeepSeek")).toBeTruthy();
    const model = within(card()).getByRole("combobox", { name: "模型" });
    await waitFor(() => expect(model.textContent).toContain("默认：DeepSeek V4.1 Flash"));
    expect(within(card()).queryByRole("combobox", { name: "服务商" })).toBeNull();
    expect(within(card()).queryByText("sk-d••••6789")).toBeNull();
    expect(beeRadio().getAttribute("aria-checked")).toBe("false");

    // 点「配置」：选中 Bee，在卡片里展开服务商、key、模型
    fireEvent.click(toggle);
    expect(beeRadio().getAttribute("aria-checked")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const provider = within(card()).getByRole("combobox", {
      name: "服务商",
    }) as HTMLButtonElement;
    expect(provider.textContent).toContain("DeepSeek");
    expect(within(card()).getByText("sk-d••••6789")).toBeTruthy();
    expect(within(card()).getAllByRole("combobox", { name: "模型" })).toHaveLength(1);

    // 再点收起
    fireEvent.click(toggle);
    expect(within(card()).queryByRole("combobox", { name: "服务商" })).toBeNull();
    expect(within(card()).getByRole("combobox", { name: "模型" })).toBeTruthy();

    // 没动模型：新 Agent 跟着 Bee 的默认模型，不单独写模型，默认模型也没被改
    expect(next().disabled).toBe(false);
    const request = await launch();
    expect(request).toMatchObject({ provider: "bee", name: "rd-bee" });
    expect(request).not.toHaveProperty("model");
    expect(bee.updateRuntimeFields).not.toHaveBeenCalled();
  });

  it("opens the setup right away when Bee is chosen without a key", async () => {
    const { bee, card, beeRadio, next } = renderWizard(piConfig({ provider: "deepseek" }));
    // 没选中时只说缺什么，不展开
    expect(await within(card()).findByText("还没填 API key")).toBeTruthy();
    expect(within(card()).queryByLabelText("API key")).toBeNull();

    // 选中 Bee：不用点「配置」，直接展开
    fireEvent.click(beeRadio());
    const key = within(card()).getByLabelText("API key");
    expect(within(card()).getByRole("button", { name: "配置" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(next().disabled).toBe(true);

    fireEvent.change(key, { target: { value: "sk-deepseek-0123456789" } });
    fireEvent.click(within(card()).getByRole("button", { name: "保存" }));
    const model = await within(card()).findByRole("combobox", { name: "模型" });
    // 还没有默认模型：没有「默认」那一项，要选一个才能下一步
    expect(next().disabled).toBe(true);
    await waitFor(() => expect((model as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(model);
    expect(screen.queryByRole("option", { name: /^默认/ })).toBeNull();
    fireEvent.click(await screen.findByRole("option", { name: /^DeepSeek V4 Pro/ }));
    // Bee 还没设过默认模型：顺带写成默认
    await waitFor(() =>
      expect(bee.updateRuntimeFields).toHaveBeenLastCalledWith("bee", {
        model: "deepseek/deepseek-v4-pro",
      }),
    );
    await waitFor(() => expect(next().disabled).toBe(false));
  });

  it("gives the model picked on the card to the new Bee only, leaving Bee's default alone", async () => {
    const { bee, card, beeRadio, launch } = renderWizard(piConfig(READY));
    const model = await within(card()).findByRole("combobox", { name: "模型" });
    await waitFor(() => expect((model as HTMLButtonElement).disabled).toBe(false));
    // 收起时直接选：列表是填了 key 的服务商的模型，第一项是跟着默认走
    fireEvent.click(model);
    const options = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(options[0]).toContain("默认：DeepSeek V4.1 Flash");
    expect(options.some((text) => text.startsWith("Claude Sonnet 5.5"))).toBe(true);
    fireEvent.click(screen.getByRole("option", { name: /^Claude Sonnet 5.5/ }));

    // 选模型也算选中了 Bee；摘要里的服务商跟着模型变
    expect(beeRadio().getAttribute("aria-checked")).toBe("true");
    expect(within(card()).getByText("Anthropic")).toBeTruthy();
    expect(model.textContent).toContain("Claude Sonnet 5.5");

    const request = await launch();
    expect(request).toMatchObject({ provider: "bee", model: "anthropic/claude-sonnet-5-5" });
    // Bee 的默认模型没动：开几个 Bee 能各用各的
    expect(bee.updateRuntimeFields).not.toHaveBeenCalled();
  });

  it("puts 在本机启动 in the footer next to 上一步, still submitting the form", async () => {
    const { next, create } = renderWizard(piConfig(READY));
    fireEvent.click(screen.getByRole("radio", { name: /Codex CLI/ }));
    expect(next().disabled).toBe(false);
    fireEvent.click(next());
    expect(screen.queryByRole("button", { name: "下一步" })).toBeNull();
    const launch = await screen.findByRole("button", { name: "在本机启动" });
    // 和第一步的「下一步」一个位置：底栏右边，排在「上一步」后面
    const nav = launch.closest(".agent-dialog-nav")!;
    expect(nav).toBeTruthy();
    expect([...nav.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "上一步",
      "在本机启动",
    ]);
    // 按钮用 form 属性关联表单：在名称框里回车也能启动
    const form = document.getElementById(launch.getAttribute("form")!) as HTMLFormElement;
    expect(form.contains(screen.getByLabelText("Agent 名称"))).toBe(true);
    fireEvent.submit(form);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toMatchObject({ provider: "codex", name: "rd-codex" });
  });

  it("keeps arrow keys inside the Bee card from changing the selected agent", async () => {
    const { card, beeRadio } = renderWizard(piConfig({ provider: "deepseek" }));
    fireEvent.click(beeRadio());
    const provider = await within(card()).findByRole("combobox", { name: "服务商" });
    fireEvent.keyDown(provider, { key: "ArrowDown" });
    expect(beeRadio().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: /Codex CLI/ }).getAttribute("aria-checked")).toBe(
      "false",
    );
    // 单选项上照常用方向键换：Bee 的下一个是用户自己装的 pi
    fireEvent.keyDown(beeRadio(), { key: "ArrowRight" });
    expect(document.querySelector('[data-provider="picli"]')?.getAttribute("aria-checked")).toBe(
      "true",
    );
  });
});

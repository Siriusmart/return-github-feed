// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LocalAgentModelsResponse,
  RuntimeConfig,
  RuntimeConfigField,
  RuntimeCredentialProvider,
  RuntimeMcpStatus,
} from "@superhive/protocol";
import { LocalApiError, useLocalAgents, type RuntimeConfigResult } from "./local-agents";
import { mcpInput, RuntimeConfigPanel } from "./runtime-config-panel";
import { REVEAL_MS } from "./runtime-credentials";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const SECRET = "sk-ant-claude-secret-0123456789";

function config(provider: RuntimeCredentialProvider, overrides: Partial<RuntimeConfig> = {}) {
  const claude = provider === "claude";
  const value: RuntimeConfig = {
    provider,
    credentials: {
      provider,
      files: [claude ? "~/.claude/settings.json" : "~/.codex/config.toml"],
      configured: true,
      effect: claude ? "nextTurn" : "restart",
      baseUrl: {
        set: true,
        masked: "https://gw••••.com",
        editable: true,
        location: "settings.json → env.ANTHROPIC_BASE_URL",
      },
      apiKey: {
        set: true,
        masked: "sk-a••••6789",
        editable: true,
        location: "settings.json → env.ANTHROPIC_AUTH_TOKEN",
      },
    },
    fields: [
      {
        id: "model",
        group: "access",
        kind: "text",
        value: "opus",
        editable: true,
        location: "settings.json → env.ANTHROPIC_MODEL",
      },
      {
        id: claude ? "permissionMode" : "sandbox_mode",
        group: "behavior",
        kind: "select",
        options: claude ? ["default", "plan"] : ["read-only", "workspace-write"],
        value: null,
        editable: true,
        location: "behavior",
        note: "只影响终端里直接运行的 CLI",
      },
    ],
    mcp: {
      supported: true,
      file: claude ? "~/.claude.json" : "~/.codex/config.toml",
      canToggle: !claude,
      servers: [
        {
          name: "docs",
          transport: "stdio",
          command: "npx",
          args: ["docs"],
          envKeys: ["TOKEN"],
          enabled: true,
        },
      ],
    },
    prompt: { id: "prompt", path: "~/.claude/CLAUDE.md", format: "markdown", exists: false },
    rawFiles: [{ id: "settings", path: "~/.claude/settings.json", format: "json", exists: true }],
    ...overrides,
  };
  return value;
}

const result = (
  provider: RuntimeCredentialProvider,
  next?: RuntimeConfig,
): RuntimeConfigResult => ({
  config: next ?? config(provider),
  agents: [{ id: "a1", name: provider === "claude" ? "rd-claude" : "rd-codex", status: "running" }],
});

function api(provider: RuntimeCredentialProvider = "claude") {
  return {
    runtimeConfig: vi.fn(async () => result(provider)),
    runtimeModels: vi.fn<
      (provider: RuntimeCredentialProvider, refresh?: boolean) => Promise<LocalAgentModelsResponse>
    >(async () => MODELS),
    updateRuntimeFields: vi.fn(async () => result(provider)),
    putRuntimeMcp: vi.fn(async () => result(provider)),
    deleteRuntimeMcp: vi.fn(async () => result(provider)),
    toggleRuntimeMcp: vi.fn(async () => result(provider)),
    checkRuntimeMcp: vi.fn<(provider: RuntimeCredentialProvider) => Promise<RuntimeMcpStatus>>(() =>
      Promise.reject(new Error("unused")),
    ),
    readRuntimeFile: vi.fn(
      async (): Promise<{ content: string; hash: string | null; exists: boolean }> => ({
        content: '{ "env": {} }',
        hash: "h1",
        exists: true,
      }),
    ),
    writeRuntimeFile: vi.fn(async () => ({ ...result(provider), hash: "h2" })),
    revealRuntimeCredential: vi.fn(async () => SECRET),
    updateRuntimeCredentials: vi.fn(async () => ({ ...config(provider).credentials, agents: [] })),
    act: vi.fn(async () => undefined),
    runtimeSkills: vi.fn(() => Promise.reject(new Error("unused"))),
    readRuntimeSkill: vi.fn(() => Promise.reject(new Error("unused"))),
    toggleRuntimeSkill: vi.fn(() => Promise.reject(new Error("unused"))),
    deleteRuntimeSkill: vi.fn(() => Promise.reject(new Error("unused"))),
    // 供应商切换另有 runtime-profiles.test.tsx；这里只给一份空列表
    runtimeProfiles: vi.fn(async () => ({
      ...result(provider),
      profiles: { provider, profiles: [], official: null, unsaved: false, ccSwitch: null },
    })),
    createRuntimeProfile: vi.fn(() => Promise.reject(new Error("unused"))),
    updateRuntimeProfile: vi.fn(() => Promise.reject(new Error("unused"))),
    deleteRuntimeProfile: vi.fn(() => Promise.reject(new Error("unused"))),
    switchRuntimeProfile: vi.fn(() => Promise.reject(new Error("unused"))),
    importCcSwitchProviders: vi.fn(() => Promise.reject(new Error("unused"))),
    openRuntimeLogin: vi.fn(() => Promise.reject(new Error("unused"))),
  };
}

const MODELS: LocalAgentModelsResponse = {
  source: "runtime",
  // isDefault 是配置里现在写的那个：「（CLI 默认）」不能说「现在是」它
  models: [{ id: "gpt-5.5", isDefault: true }, { id: "gpt-6" }, { id: "gpt-6-mini" }],
  efforts: [],
};

const modelField = (id: string, value: string | null): RuntimeConfigField => ({
  id,
  group: "access",
  kind: "model",
  value,
  editable: true,
  location: `config → ${id}`,
});

/** Codex：模型是 model 下拉，provider 是普通下拉 */
function codexConfig(model: string | null, providerId = "test-gateway") {
  return config("codex", {
    fields: [
      modelField("model", model),
      {
        id: "model_provider",
        group: "access",
        kind: "select",
        options: ["test-gateway", "backup", "openai", "ollama", "lmstudio"],
        value: providerId,
        editable: true,
        location: "~/.codex/config.toml → model_provider",
      },
    ],
  });
}

const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const confirmIn = (name: string) =>
  act(async () => {
    fireEvent.click(
      screen.getByRole("dialog", { name }).querySelector<HTMLButtonElement>("button:last-child")!,
    );
  });

describe("RuntimeConfigPanel", () => {
  it("shows masked credentials and reveals the full key on click, for 30 seconds", async () => {
    const client = api();
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    await screen.findByText("sk-a••••6789");
    expect(document.body.textContent).not.toContain(SECRET);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reveal = screen.getByRole("button", { name: "显示完整的 API key" });
    expect(reveal.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      fireEvent.click(reveal);
    });
    expect(client.revealRuntimeCredential).toHaveBeenCalledWith("claude", "apiKey");
    expect(document.body.textContent).toContain(SECRET);
    // 再点一下马上藏起来；不点也会在 30 秒后自己藏
    expect(screen.getByRole("button", { name: "隐藏 API key" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    act(() => {
      vi.advanceTimersByTime(REVEAL_MS);
    });
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it("saves a field as soon as it's changed; empty means CLI default", async () => {
    const client = api();
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    const model = (await screen.findByDisplayValue("opus")) as HTMLInputElement;
    // 没有「保存」按钮：打字不存，回车或离开输入框才存
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    fireEvent.change(model, { target: { value: "" } });
    expect(client.updateRuntimeFields).not.toHaveBeenCalled();
    fireEvent.blur(model);
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenCalledWith("claude", { model: null }),
    );
    // Claude 常驻进程发现凭据变了会换新：不用重启，没有重启按钮
    expect(await screen.findByText(/不用重启/)).toBeTruthy();
    expect(screen.queryByText(/重启这/)).toBeNull();
    // 点进去又离开、没改：不发请求
    fireEvent.focus(model);
    fireEvent.blur(model);
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);

    tab("行为");
    expect(screen.getByText("只影响终端里直接运行的 CLI")).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(screen.getByRole("option", { name: "plan" }));
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("claude", {
        permissionMode: "plan",
      }),
    );
  });

  it.each([true, false])("syncs the active profile before reread (%s)", async (readOk) => {
    const client = api();
    if (!readOk)
      client.runtimeConfig
        .mockResolvedValueOnce(result("claude"))
        .mockRejectedValueOnce(new Error("回读失败"));
    client.runtimeProfiles.mockResolvedValue({
      ...result("claude"),
      profiles: {
        provider: "claude",
        profiles: [
          {
            id: "p1",
            name: "公司网关",
            baseUrl: "https://gw••••.com",
            apiKey: "sk-a••••6789",
            active: true,
            source: "hive",
          },
        ],
        official: null,
        unsaved: false,
        ccSwitch: null,
      },
    } as never);
    client.updateRuntimeProfile.mockResolvedValue({
      ...result("claude"),
      profiles: {
        provider: "claude",
        profiles: [],
        official: null,
        unsaved: false,
        ccSwitch: null,
      },
    } as never);
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    const active = (await screen.findByText("公司网关")).closest("li")!;
    expect(within(active).getByText("使用中")).toBeTruthy();
    fireEvent.click(within(active).getAllByRole("button", { name: "修改" })[0]!);
    fireEvent.change(within(active).getByLabelText("新的 接口地址（base URL）"), {
      target: { value: "https://new.example.com" },
    });
    fireEvent.click(within(active).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(client.updateRuntimeProfile).toHaveBeenCalledWith("claude", "p1", {
        baseUrl: "https://new.example.com",
      }),
    );
    expect(client.updateRuntimeCredentials).toHaveBeenCalledWith("claude", {
      baseUrl: "https://new.example.com",
    });
    await screen.findByText(/不用重启/);
    expect(client.runtimeConfig.mock.invocationCallOrder[1]).toBeGreaterThan(
      client.updateRuntimeProfile.mock.invocationCallOrder[0]!,
    );
    expect(screen.queryByText(/回读失败/)).toBeNull();
  });

  it("manages MCP servers: toggle, edit keeping env values, delete with confirmation, and restart resident agents", async () => {
    const client = api("codex");
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByDisplayValue("opus");
    tab("MCP");
    expect(screen.getByText("环境变量：TOKEN")).toBeTruthy();
    const toggle = screen.getByRole("switch", { name: "启用 docs" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(client.toggleRuntimeMcp).toHaveBeenCalledWith("codex", "docs", false),
    );
    // Codex 常驻：给一键重启
    fireEvent.click(await screen.findByText("重启这 1 个 Agent"));
    await waitFor(() => expect(client.act).toHaveBeenCalledWith("a1", "restart"));

    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.change(screen.getByLabelText("命令"), { target: { value: "bunx" } });
    fireEvent.click(within(document.querySelector("form")!).getByText("保存"));
    await waitFor(() =>
      expect(client.putRuntimeMcp).toHaveBeenCalledWith(
        "codex",
        "docs",
        {
          transport: "stdio",
          command: "bunx",
          args: ["docs"],
          env: { TOKEN: null },
          enabled: true,
        },
        "docs",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "删除 docs" }));
    expect(client.deleteRuntimeMcp).not.toHaveBeenCalled();
    await confirmIn("确认删除 MCP docs");
    expect(client.deleteRuntimeMcp).toHaveBeenCalledWith("codex", "docs");
  });

  it("checks Bee's MCP connections only when asked and says what to do about each one", async () => {
    const client = api("bee");
    const bee = config("bee", {
      mcp: {
        supported: true,
        file: "~/.superhive/bee/mcp.json",
        canToggle: true,
        canCheck: true,
        note: "改了下一轮生效。只读档每次调用这些服务的工具都要人批准",
        servers: [
          {
            name: "docs",
            transport: "stdio",
            command: "npx",
            args: ["docs"],
            envKeys: [],
            enabled: true,
          },
          {
            name: "notion",
            transport: "http",
            url: "https://mcp.notion.com/mcp",
            envKeys: [],
            enabled: true,
          },
          {
            name: "gone",
            transport: "http",
            url: "http://127.0.0.1:9/mcp",
            envKeys: [],
            enabled: true,
          },
          { name: "hive", transport: "stdio", command: "x", args: [], envKeys: [], enabled: true },
          { name: "off", transport: "stdio", command: "y", args: [], envKeys: [], enabled: false },
        ],
      },
    });
    client.runtimeConfig.mockResolvedValue(result("bee", bee));
    client.toggleRuntimeMcp.mockResolvedValue(result("bee", bee));
    client.checkRuntimeMcp.mockResolvedValue({
      checkedAt: 1,
      servers: [
        { name: "docs", state: "connected", tools: 3 },
        { name: "notion", state: "needs-auth", tools: 0 },
        { name: "gone", state: "failed", tools: 0, error: "fetch failed" },
        { name: "hive", state: "reserved", tools: 0 },
        { name: "off", state: "disabled", tools: 0 },
      ],
      errors: ['mcp.json: server "old": legacy SSE transport is not supported'],
    });
    render(<RuntimeConfigPanel api={client} provider="bee" initialSection="mcp" />);
    await screen.findByText(/改了下一轮生效。只读档每次调用这些服务的工具都要人批准/);
    // 打开不会去连（stdio 会真的启动），人点了才查
    expect(client.checkRuntimeMcp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "检查连接" }));
    await screen.findByText("已连上 · 3 个工具");
    expect(client.checkRuntimeMcp).toHaveBeenCalledWith("bee");
    const row = (name: string) => screen.getByText(name, { selector: "strong" }).closest("li")!;
    expect(row("notion").textContent).toContain("要登录");
    expect(row("notion").textContent).toContain("Bee 下一轮会在房间里发登录链接");
    expect(row("gone").textContent).toContain("连不上");
    expect(row("gone").textContent).toContain("fetch failed");
    expect(row("hive").textContent).toContain("不会加载");
    // 停用的不标状态，只有「已停用」
    expect(row("off").textContent).not.toContain("连不上");
    expect(screen.getByText(/legacy SSE transport is not supported/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "再检查一次" })).toBeTruthy();

    // 改了配置：上次的结果不作数
    fireEvent.click(within(row("docs")).getByRole("switch"));
    await waitFor(() => expect(screen.queryByText("已连上 · 3 个工具")).toBeNull());
    expect(screen.getByRole("button", { name: "检查连接" })).toBeTruthy();

    // 查不成：说原因
    client.checkRuntimeMcp.mockRejectedValueOnce(new Error("检查 Bee 的 MCP 连接超时（120 秒）"));
    fireEvent.click(screen.getByRole("button", { name: "检查连接" }));
    await screen.findByText("检查 Bee 的 MCP 连接超时（120 秒）");
  });

  it("explains when a CLI can't disable a single MCP server", async () => {
    render(<RuntimeConfigPanel api={api()} provider="claude" />);
    await screen.findByDisplayValue("opus");
    tab("MCP");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText(/没有单独停用的开关/)).toBeTruthy();
  });

  it("edits the global prompt file and requires confirmation before showing raw config", async () => {
    const client = api();
    client.readRuntimeFile.mockResolvedValueOnce({ content: "", hash: null, exists: false });
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    await screen.findByDisplayValue("opus");
    tab("提示词");
    expect(screen.getByText("~/.claude/CLAUDE.md（还没有，保存后新建）")).toBeTruthy();
    const prompt = await screen.findByLabelText("~/.claude/CLAUDE.md 的内容");
    fireEvent.change(prompt, { target: { value: "# 习惯" } });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() =>
      expect(client.writeRuntimeFile).toHaveBeenCalledWith("claude", "prompt", "# 习惯", null),
    );

    tab("高级");
    expect(client.readRuntimeFile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("查看并编辑"));
    expect(client.readRuntimeFile).toHaveBeenCalledTimes(1);
    await confirmIn("确认显示 ~/.claude/settings.json");
    await screen.findByDisplayValue('{ "env": {} }');
    expect(client.readRuntimeFile).toHaveBeenLastCalledWith("claude", "settings");
  });
});

describe("RuntimeConfigPanel keeps focus in place", () => {
  it("keeps the save bar's button focused across another save, and drops the bar when a save fails", async () => {
    const client = api();
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    const model = (await screen.findByDisplayValue("opus")) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "sonnet" } });
    fireEvent.blur(model);
    await screen.findByText(/不用重启/);
    const dismiss = screen.getByRole("button", { name: "关闭提示" });

    // 改了字段、Tab 到保存条上：这一下离开输入框就存，存完条还是那一条，焦点不掉
    model.focus();
    fireEvent.change(model, { target: { value: "haiku" } });
    dismiss.focus();
    await waitFor(() => expect(client.updateRuntimeFields).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "关闭提示" })).toBe(dismiss);
    expect(document.activeElement).toBe(dismiss);

    // 存失败了：不再挂着上一次的「已保存」
    client.updateRuntimeFields.mockRejectedValueOnce(new Error("写不进去"));
    fireEvent.change(model, { target: { value: "opus-x" } });
    fireEvent.blur(model);
    await screen.findByText(/写不进去/);
    expect(screen.queryByText(/不用重启/)).toBeNull();
    // 再存成功又回来
    fireEvent.change(model, { target: { value: "opus-y" } });
    fireEvent.blur(model);
    expect(await screen.findByText(/不用重启/)).toBeTruthy();
  });

  it("puts focus back on the button that opened an MCP form or a raw file editor", async () => {
    const client = api("codex");
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByDisplayValue("opus");
    tab("MCP");
    // 和浏览器里一样：按下的按钮先拿到焦点
    const press = (element: HTMLElement) => {
      element.focus();
      fireEvent.click(element);
    };
    press(screen.getByRole("button", { name: "编辑 docs" }));
    press(within(document.querySelector("form")!).getByText("取消"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑 docs" }));

    press(screen.getByRole("button", { name: "添加 MCP 服务器" }));
    press(within(document.querySelector("form")!).getByText("取消"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加 MCP 服务器" }));

    tab("高级");
    press(screen.getByText("查看并编辑"));
    await confirmIn("确认显示 ~/.claude/settings.json");
    // 「查看并编辑」换成了编辑器：读到内容后焦点进编辑框
    const text = await screen.findByDisplayValue('{ "env": {} }');
    await waitFor(() => expect(document.activeElement).toBe(text));
    press(screen.getByRole("button", { name: "收起" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "查看并编辑" }));
  });
});

describe("RuntimeConfigPanel model pickers", () => {
  const codexLevels = ["low", "high", "ultra", "persistent"];
  const codexResult = (model: string | null, effort: string | null = "ultra") => {
    const settings = codexConfig(model);
    settings.fields.push({
      ...modelField("model_reasoning_effort", effort),
      kind: "select",
      options: codexLevels,
    });
    return result("codex", settings);
  };
  const codexModels = (current: string): LocalAgentModelsResponse => ({
    source: "runtime",
    efforts: codexLevels,
    models: [
      { id: "astra", isDefault: current === "astra", efforts: codexLevels },
      { id: "small", isDefault: current === "small", efforts: ["low", "high"] },
    ],
  });
  const effortPicker = () => screen.getByRole<HTMLButtonElement>("combobox", { name: "推理强度" });
  const waitForPicker = (name = "模型") =>
    waitFor(() => {
      const picker = screen.getByRole<HTMLButtonElement>("combobox", { name });
      expect(picker.disabled).toBe(false);
      return picker;
    });
  const withSandbox = (model: string | null, sandbox: string | null) => {
    const next = codexResult(model);
    next.config.fields.push({
      ...modelField("sandbox_mode", sandbox),
      group: "behavior",
      kind: "select",
      options: ["read-only", "workspace-write"],
    });
    return next;
  };

  it("shares the live client queue across rerenders while leaving other runtimes independent", async () => {
    const client = api("codex");
    let finish!: () => void;
    let reads = 0;
    let settings = codexResult("astra");
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/session")) return Response.json({ enabled: true, mode: "local" });
      if (url.endsWith("/agents")) return Response.json({ agents: [] });
      if (url.endsWith("/codex")) {
        reads++;
        return Response.json(settings);
      }
      if (url.endsWith("/claude")) return Response.json(result("claude"));
      if (url.endsWith("/models"))
        return Response.json(codexModels(settings.config.fields[0]?.value ? "astra" : "small"));
      if (url.endsWith("/profiles")) return Response.json(await client.runtimeProfiles());
      if (url.endsWith("/fields"))
        return new Promise<Response>((resolve) => {
          finish = () => {
            settings = codexResult(null);
            resolve(Response.json(settings));
          };
        });
      return Response.json({}, { status: 404 });
    });
    function Host({ provider }: { provider: "codex" | "claude" }) {
      const local = useLocalAgents("", false);
      return local.enabled ? <RuntimeConfigPanel api={local} provider={provider} /> : null;
    }
    const { rerender } = render(<Host provider="codex" />);
    fireEvent.click(await waitForPicker());
    fireEvent.click(await screen.findByRole("option", { name: /^（CLI 默认）/ }));
    rerender(<Host provider="claude" />);
    await screen.findByDisplayValue("opus");
    rerender(<Host provider="codex" />);
    await act(async () => {});
    expect(reads).toBe(1);
    await act(async () => finish());
    await screen.findByText(/当前模型不支持 ultra/);
    expect(reads).toBe(2);
  });

  it.each([false, true])(
    "waits for all queued field writes before reopening (failure %s)",
    async (failure) => {
      const client = api("codex");
      let finish!: (next: RuntimeConfigResult) => void;
      client.runtimeConfig
        .mockResolvedValueOnce(withSandbox(null, null))
        .mockResolvedValue(withSandbox("small", "read-only"));
      client.runtimeModels.mockResolvedValue(codexModels("small"));
      client.updateRuntimeFields
        .mockImplementationOnce(
          () =>
            new Promise(
              (r, reject) => (finish = failure ? () => reject(new Error("沙箱失败")) : r),
            ),
        )
        .mockResolvedValueOnce(withSandbox("small", "read-only"))
        .mockResolvedValueOnce(codexResult("astra"))
        .mockResolvedValueOnce(codexResult("astra", "persistent"));
      const first = render(
        <RuntimeConfigPanel api={client} provider="codex" initialSection="behavior" />,
      );
      fireEvent.click(await screen.findByRole("combobox", { name: "沙箱" }));
      fireEvent.click(screen.getByRole("option", { name: "read-only" }));
      tab("接入");
      fireEvent.click(await waitForPicker());
      fireEvent.click(screen.getByRole("option", { name: "small" }));
      first.unmount();
      render(<RuntimeConfigPanel api={{ ...client }} provider="codex" />);
      await act(async () => {});
      expect(client.runtimeConfig).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("combobox", { name: "推理强度" })).toBeNull();
      await act(async () => finish(withSandbox(null, "read-only")));
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", { model: "small" });
      expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
      fireEvent.click(await waitForPicker());
      fireEvent.click(await screen.findByRole("option", { name: "astra" }));
      await waitFor(() => expect(effortPicker().disabled).toBe(false));
      fireEvent.click(effortPicker());
      fireEvent.click(screen.getByRole("option", { name: /persistent/ }));
      await act(async () => {});
      expect(client.updateRuntimeFields.mock.calls).toEqual([
        ["codex", { sandbox_mode: "read-only" }],
        ["codex", { model: "small" }],
        ["codex", { model: "astra" }],
        ["codex", { model_reasoning_effort: "persistent" }, "astra"],
      ]);
    },
  );

  it.each(["MCP", "高级"])(
    "keeps a late %s snapshot from undoing a model reset",
    async (section) => {
      const client = api("codex");
      let finish!: () => void;
      client.runtimeConfig.mockResolvedValue(codexResult("astra"));
      client.runtimeModels.mockResolvedValue(codexModels("small"));
      client.toggleRuntimeMcp.mockImplementationOnce(
        () => new Promise((r) => (finish = () => r(codexResult("astra")))),
      );
      client.writeRuntimeFile.mockImplementationOnce(
        () => new Promise((r) => (finish = () => r({ ...codexResult("astra"), hash: "h2" }))),
      );
      client.updateRuntimeFields.mockResolvedValueOnce(codexResult(null));
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker();
      tab(section);
      if (section === "MCP") {
        fireEvent.click(screen.getByRole("switch", { name: "启用 docs" }));
      } else {
        fireEvent.click(screen.getByText("查看并编辑"));
        await confirmIn("确认显示 ~/.claude/settings.json");
        const input = await screen.findByDisplayValue('{ "env": {} }');
        fireEvent.change(input, { target: { value: "{}" } });
        fireEvent.click(screen.getByText("保存"));
      }
      tab("接入");
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      fireEvent.click(screen.getByRole("option", { name: /^（CLI 默认）/ }));
      await act(async () => {});
      expect(effortPicker().disabled).toBe(true);
      await act(async () => finish());
      expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", { model: null });
      expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("（CLI 默认）");
      fireEvent.click(effortPicker());
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    },
  );

  it.each(["astra", null])(
    "requires a successful list after a configuration race (%s)",
    async (model) => {
      const client = api("codex");
      client.runtimeConfig.mockResolvedValue(codexResult(model));
      const conflict = {
        ...codexModels("astra"),
        models: [],
        efforts: [],
        error: "配置变动",
        configurationChanged: true,
      };
      client.runtimeModels
        .mockResolvedValueOnce(conflict)
        .mockRejectedValueOnce(new Error("网络异常"))
        .mockResolvedValueOnce(codexModels("astra"));
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      for (const count of [1, 2]) {
        await screen.findByText(/模型配置已变更/);
        expect(client.runtimeModels).toHaveBeenCalledTimes(count);
        fireEvent.click(effortPicker());
        expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
        fireEvent.keyDown(effortPicker(), { key: "Escape" });
        fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
      }
      await waitFor(() => expect(effortPicker().disabled).toBe(false));
      fireEvent.click(effortPicker());
      expect(screen.getByRole("option", { name: /persistent/ })).toBeTruthy();
    },
  );

  it("does not enable unknown efforts when only the gateway responded", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(codexResult("small"));
    client.runtimeModels
      .mockResolvedValueOnce({
        source: "runtime",
        efforts: codexLevels,
        models: [{ id: "small" }],
        error: "模型 CLI 超时",
      })
      .mockRejectedValueOnce(new Error("网络错误"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByText(/已读取网关模型/);
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    fireEvent.keyDown(effortPicker(), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
    await waitFor(() => expect(effortPicker().disabled).toBe(false));
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  async function clearCodexModel(client: ReturnType<typeof api>) {
    client.runtimeConfig.mockResolvedValue(codexResult("astra"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker());
    fireEvent.click(await screen.findByRole("option", { name: /^（CLI 默认）/ }));
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", { model: null });
  }

  const chooseModel = async (model: string | null) => {
    fireEvent.click(await waitForPicker());
    fireEvent.click(screen.getByRole("option", { name: model ?? /^（CLI 默认）/ }));
  };
  const refreshList = () => fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
  const modelLabel = () => screen.getByRole("combobox", { name: "模型" }).textContent;
  const expectSmallLevels = async () => {
    fireEvent.click(await waitForPicker("推理强度"));
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    expect(screen.getByRole("option", { name: /high/ })).toBeTruthy();
    fireEvent.keyDown(effortPicker(), { key: "Escape" });
  };

  it.each(["small", null])("rereads a model saved without a response (%s)", async (model) => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValue(codexResult(model));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValue(codexModels("small"));
    client.updateRuntimeFields.mockRejectedValueOnce(new Error("丢失响应"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await chooseModel(model);
    await act(async () => {});
    expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
    expect(modelLabel()).toContain(model ?? "（CLI 默认）");
    expect(screen.queryByText(/保存失败/)).toBeNull();
    expect(client.runtimeModels).toHaveBeenCalledTimes(model ? 1 : 2);
    await expectSmallLevels();
    refreshList();
    await expectSmallLevels();
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
  });

  it("blocks effort changes until a failed configuration read is retried", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockRejectedValueOnce(new Error("无法回读"))
      .mockRejectedValueOnce(new Error("仍然断网"))
      .mockResolvedValue(codexResult("small"));
    client.runtimeModels.mockResolvedValue(codexModels("astra"));
    client.updateRuntimeFields.mockRejectedValueOnce(new Error("超时"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await chooseModel("small");
    await act(async () => {});
    expect(effortPicker().disabled).toBe(true);
    expect(screen.getByText(/无法确认当前配置/)).toBeTruthy();
    expect(screen.queryByText(/已恢复原来的设置/)).toBeNull();
    refreshList();
    await act(async () => {});
    expect(effortPicker().disabled).toBe(true);
    refreshList();
    await expectSmallLevels();
    expect(screen.queryByText(/无法确认当前配置/)).toBeNull();
    expect(client.runtimeConfig).toHaveBeenCalledTimes(4);
  });

  it("rechecks the model after another window changes it before saving an effort", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValue(codexResult(null));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValue(codexModels("small"));
    client.updateRuntimeFields.mockRejectedValueOnce(
      new LocalApiError("模型有变化", 409, "RUNTIME_CONFIG_CHANGED", {}),
    );
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker("推理强度"));
    fireEvent.click(screen.getByRole("option", { name: /persistent/ }));
    await act(async () => {});
    expect(client.updateRuntimeFields).toHaveBeenCalledWith(
      "codex",
      { model_reasoning_effort: "persistent" },
      "astra",
    );
    expect(modelLabel()).toContain("（CLI 默认）");
    expect(screen.getByText(/模型已变更，已读取当前配置/)).toBeTruthy();
    expect(screen.queryByText(/已恢复原来的设置/)).toBeNull();
    await expectSmallLevels();
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
  });

  const astraOnly = (): LocalAgentModelsResponse => ({
    ...codexModels("astra"),
    configuredModel: "astra",
    models: [{ id: "astra", isDefault: true, efforts: codexLevels }],
  });
  const tryPersistent = () => {
    fireEvent.click(effortPicker());
    const option = screen.queryByRole("option", { name: /persistent/ });
    if (option) fireEvent.click(option);
    else fireEvent.keyDown(effortPicker(), { key: "Escape" });
  };

  it.each([false, true])(
    "does not chase an alternating model with no reported levels (legacy: %s)",
    async (legacy) => {
      const client = api("codex");
      const empty = (name: string): LocalAgentModelsResponse => ({
        source: "runtime",
        efforts: codexLevels,
        ...(!legacy && { configuredModel: name }),
        models: ["astra", "small"].map((id) => ({ id, isDefault: id === name })),
      });
      client.runtimeConfig
        .mockResolvedValueOnce(codexResult("astra"))
        .mockResolvedValueOnce(codexResult("small"))
        .mockResolvedValue(codexResult("astra"));
      client.runtimeModels.mockResolvedValueOnce(empty("small")).mockResolvedValue(empty("astra"));
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker();
      expect(client.runtimeModels).toHaveBeenCalledTimes(1);
      expect(modelLabel()).toContain("small");
      refreshList();
      await waitForPicker();
      expect(modelLabel()).toContain("astra");
      expect(client.runtimeModels).toHaveBeenCalledTimes(2);
      tryPersistent();
      expect(client.updateRuntimeFields).not.toHaveBeenCalled();
    },
  );

  it.each(["conflict", "lost response", "failed reread", "other tab"])(
    "reloads an unseen model before another effort save (%s)",
    async (scenario) => {
      const client = api("codex");
      const updated = withSandbox("small", "read-only");
      let finish!: (value: LocalAgentModelsResponse) => void;
      client.runtimeConfig.mockResolvedValueOnce(withSandbox("astra", null));
      if (scenario === "failed reread")
        client.runtimeConfig.mockRejectedValueOnce(new Error("回读失败"));
      client.runtimeConfig.mockResolvedValue(updated);
      client.runtimeModels
        .mockResolvedValueOnce(astraOnly())
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      client.updateRuntimeFields
        .mockRejectedValueOnce(
          scenario === "lost response"
            ? new Error("响应丢失")
            : new LocalApiError("模型有变化", 409, "RUNTIME_CONFIG_CHANGED", {}),
        )
        .mockResolvedValue(updated);
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker("推理强度");
      tryPersistent();
      if (scenario === "other tab") tab("行为");
      await act(async () => {});
      if (scenario === "failed reread") {
        expect(effortPicker().disabled).toBe(true);
        tab("行为");
        fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
        fireEvent.click(screen.getByRole("option", { name: "read-only" }));
        await act(async () => {});
      }
      if (scenario === "other tab" || scenario === "failed reread") {
        expect(client.runtimeModels).toHaveBeenCalledTimes(1);
        tab("接入");
      }
      tryPersistent();
      expect(client.updateRuntimeFields).toHaveBeenCalledTimes(
        scenario === "failed reread" ? 2 : 1,
      );
      expect(client.updateRuntimeFields).toHaveBeenNthCalledWith(
        1,
        "codex",
        { model_reasoning_effort: "persistent" },
        "astra",
      );
      expect(effortPicker().disabled).toBe(true);
      expect(client.runtimeModels).toHaveBeenCalledTimes(2);
      await act(async () => finish({ ...codexModels("small"), configuredModel: "small" }));
      await expectSmallLevels();
      expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
      expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["missing", "name only", "missing after refresh", "unavailable"])(
    "does not trust generic levels when the new model's capabilities are %s",
    async (mode) => {
      const client = api("codex");
      const old = astraOnly();
      if (mode === "name only") old.models.push({ id: "small" });
      client.runtimeConfig
        .mockResolvedValueOnce(codexResult("astra"))
        .mockResolvedValue(codexResult("small"));
      client.runtimeModels.mockResolvedValueOnce(old);
      if (mode === "unavailable") client.runtimeModels.mockRejectedValueOnce(new Error("断网"));
      else if (mode === "missing after refresh")
        client.runtimeModels.mockResolvedValueOnce({ ...old, configuredModel: "small" });
      client.runtimeModels.mockResolvedValue({ ...codexModels("small"), configuredModel: "small" });
      client.updateRuntimeFields.mockRejectedValueOnce(
        new LocalApiError("模型有变化", 409, "RUNTIME_CONFIG_CHANGED", {}),
      );
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker("推理强度");
      tryPersistent();
      await act(async () => {});
      tryPersistent();
      expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
      expect(client.runtimeModels).toHaveBeenCalledTimes(2);
      if (mode === "unavailable" || mode === "missing after refresh") refreshList();
      await expectSmallLevels();
    },
  );

  it.each([true, false])(
    "uses only verified per-model efforts in an initial preset fallback (known: %s)",
    async (known) => {
      const client = api("codex");
      client.runtimeConfig.mockResolvedValue(codexResult("small"));
      client.runtimeModels
        .mockResolvedValueOnce({
          source: "preset",
          error: "网关不可用",
          configuredModel: "small",
          efforts: codexLevels,
          models: [{ id: "small", isDefault: true, ...(known && { efforts: ["high"] }) }],
        })
        .mockResolvedValue({ ...codexModels("small"), configuredModel: "small" });
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker("推理强度");
      tryPersistent();
      expect(client.updateRuntimeFields).not.toHaveBeenCalled();
      fireEvent.click(effortPicker());
      expect(!!screen.queryByRole("option", { name: /high/ })).toBe(known);
      expect(screen.getByRole("option", { name: "（CLI 默认）" })).toBeTruthy();
      fireEvent.keyDown(effortPicker(), { key: "Escape" });
      expect(client.runtimeModels).toHaveBeenCalledTimes(1);
      refreshList();
      await expectSmallLevels();
    },
  );

  it.each(["reread", "model list"])(
    "ignores the old panel's late %s when reopened after a conflict",
    async (late) => {
      const client = api("codex");
      let release!: () => void;
      client.runtimeConfig.mockResolvedValueOnce(codexResult("astra"));
      client.runtimeModels.mockResolvedValueOnce(astraOnly());
      if (late === "reread")
        client.runtimeConfig.mockImplementationOnce(
          () => new Promise((resolve) => (release = () => resolve(codexResult("astra")))),
        );
      else
        client.runtimeModels.mockImplementationOnce(
          () => new Promise((resolve) => (release = () => resolve(astraOnly()))),
        );
      client.runtimeConfig.mockResolvedValue(codexResult("small"));
      client.runtimeModels.mockResolvedValue({ ...codexModels("small"), configuredModel: "small" });
      client.updateRuntimeFields.mockRejectedValueOnce(
        new LocalApiError("模型有变化", 409, "RUNTIME_CONFIG_CHANGED", {}),
      );
      const original = render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker("推理强度");
      tryPersistent();
      await act(async () => {});
      original.unmount();
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      if (late === "model list") await expectSmallLevels();
      await act(async () => release());
      await expectSmallLevels();
      expect(client.runtimeConfig).toHaveBeenCalledTimes(3);
      expect(client.runtimeModels).toHaveBeenCalledTimes(late === "reread" ? 2 : 3);
    },
  );

  it.each([true, false])(
    "reuses explicit model capabilities on a conflict, including empty efforts (adjustable: %s)",
    async (adjustable) => {
      const client = api("codex");
      const known = astraOnly();
      known.models.push({ id: "small", efforts: adjustable ? ["high"] : [] });
      client.runtimeConfig
        .mockResolvedValueOnce(codexResult("astra"))
        .mockResolvedValue(codexResult("small"));
      client.runtimeModels.mockResolvedValue(known);
      client.updateRuntimeFields.mockRejectedValueOnce(
        new LocalApiError("模型有变化", 409, "RUNTIME_CONFIG_CHANGED", {}),
      );
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await waitForPicker("推理强度");
      tryPersistent();
      await act(async () => {});
      fireEvent.click(effortPicker());
      expect(!!screen.queryByRole("option", { name: /high/ })).toBe(adjustable);
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
      expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    },
  );

  it("allows custom names without probing an unfinished draft and waits for confirmed levels", async () => {
    const client = api("codex");
    const custom = codexResult("custom");
    client.runtimeConfig.mockResolvedValueOnce(codexResult("astra")).mockResolvedValue(custom);
    client.runtimeModels
      .mockResolvedValueOnce(astraOnly())
      .mockResolvedValueOnce({
        ...astraOnly(),
        configuredModel: "custom",
        models: [{ id: "custom", isDefault: true }],
      })
      .mockResolvedValueOnce({
        ...astraOnly(),
        configuredModel: "custom",
        models: [{ id: "custom", isDefault: true, efforts: ["high"] }],
      });
    client.updateRuntimeFields.mockResolvedValue(custom);
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker());
    fireEvent.click(screen.getByRole("option", { name: /^手动输入/ }));
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "custom" } });
    expect(effortPicker().disabled).toBe(true);
    expect(client.updateRuntimeFields).not.toHaveBeenCalled();
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", { model: "custom" });
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue("custom")).toBeTruthy();
    expect(screen.getByText(/暂时无法确认模型支持的档位/)).toBeTruthy();
    tryPersistent();
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
    refreshList();
    await expectSmallLevels();
    expect(client.runtimeModels).toHaveBeenCalledTimes(3);
  });

  it("rereads the full configuration on refresh without overwriting a manual draft", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValue(codexResult("small"));
    client.runtimeModels.mockResolvedValue(codexModels("astra"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    refreshList();
    await act(async () => {});
    expect(modelLabel()).toContain("small");
    await expectSmallLevels();
    fireEvent.click(await waitForPicker());
    fireEvent.click(screen.getByRole("option", { name: /^手动输入/ }));
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "unfinished" } });
    client.runtimeConfig.mockResolvedValue(codexResult("astra"));
    refreshList();
    await act(async () => {});
    expect(screen.getByDisplayValue("unfinished")).toBeTruthy();
    expect(client.updateRuntimeFields).not.toHaveBeenCalled();
    expect(effortPicker().disabled).toBe(true);
  });

  it("rejects a transient explicit model between two reads of the CLI default", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(codexResult(null));
    const stable = { ...codexModels("small"), configuredModel: null };
    client.runtimeModels
      .mockResolvedValueOnce(stable)
      .mockResolvedValueOnce({ ...codexModels("astra"), configuredModel: "astra" })
      .mockResolvedValue(stable);
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await expectSmallLevels();
    refreshList();
    await screen.findByText(/模型配置已变更/);
    fireEvent.click(await waitForPicker("推理强度"));
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    fireEvent.keyDown(effortPicker(), { key: "Escape" });
    refreshList();
    await expectSmallLevels();
    expect(client.runtimeModels).toHaveBeenCalledTimes(3);
    expect(client.updateRuntimeFields).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "行为", "current"],
    ["superseded", "行为", "current"],
    ["late failure", "行为", "current"],
    ["failed", "MCP", "current"],
    ["superseded", "MCP", "current"],
    ["failed", "行为", "legacy"],
    ["superseded", "MCP", "legacy"],
  ])(
    "does not treat another window's model as the CLI default after a %s reread and a %s save (%s)",
    async (timing, section, apiVersion) => {
      const client = api("codex");
      const original = withSandbox(null, null);
      const saved = withSandbox(null, "read-only");
      const stable = { ...codexModels("small"), configuredModel: null };
      let release!: () => void;
      client.runtimeConfig
        .mockResolvedValueOnce(original)
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              release = () =>
                timing === "superseded"
                  ? resolve(withSandbox("astra", null))
                  : reject(new Error("回读超时"));
            }),
        )
        .mockResolvedValue(saved);
      client.runtimeModels
        .mockResolvedValueOnce(stable)
        .mockResolvedValueOnce(
          apiVersion === "legacy"
            ? codexModels("astra")
            : { ...codexModels("astra"), configuredModel: "astra" },
        )
        .mockRejectedValueOnce(new Error("刷新失败"))
        .mockResolvedValue(stable);
      client.updateRuntimeFields.mockResolvedValue(saved);
      client.toggleRuntimeMcp.mockResolvedValue(saved);
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await expectSmallLevels();
      refreshList();
      await act(async () => {});
      expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
      if (timing === "failed") await act(async () => release());
      expect(effortPicker().disabled).toBe(true);
      tab(section);
      if (section === "行为") {
        fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
        fireEvent.click(screen.getByRole("option", { name: "read-only" }));
      } else {
        fireEvent.click(screen.getByRole("switch", { name: "启用 docs" }));
      }
      await act(async () => {});
      tab("接入");
      if (timing !== "failed") await act(async () => release());
      expect(modelLabel()).toContain("（CLI 默认）");
      fireEvent.click(effortPicker());
      const persistent = screen.queryByRole("option", { name: /persistent/ });
      if (persistent) fireEvent.click(persistent);
      expect(client.updateRuntimeFields.mock.calls).toEqual(
        section === "行为" ? [["codex", { sandbox_mode: "read-only" }]] : [],
      );
      expect(client.runtimeModels).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/无法确认当前配置/)).toBeTruthy();
      fireEvent.click(await waitForPicker());
      expect(screen.getByRole("option", { name: /（CLI 默认）/ }).textContent).not.toContain(
        "astra",
      );
      fireEvent.keyDown(screen.getByRole("combobox", { name: "模型" }), { key: "Escape" });
      refreshList();
      await act(async () => {});
      fireEvent.click(effortPicker());
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
      fireEvent.keyDown(effortPicker(), { key: "Escape" });
      refreshList();
      await expectSmallLevels();
      expect(client.runtimeModels).toHaveBeenCalledTimes(4);
      expect(client.runtimeConfig).toHaveBeenCalledTimes(4);
      expect(screen.queryByText(/无法确认当前配置/)).toBeNull();
    },
  );

  it("can use an explicit model after a failed initial reread but rechecks the CLI default on reset", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(withSandbox(null, null))
      .mockRejectedValueOnce(new Error("回读失败"));
    client.runtimeModels
      .mockResolvedValueOnce({ ...codexModels("astra"), configuredModel: "astra" })
      .mockResolvedValueOnce({ ...codexModels("small"), configuredModel: null });
    client.updateRuntimeFields
      .mockResolvedValueOnce(withSandbox(null, "read-only"))
      .mockResolvedValueOnce(withSandbox("small", "read-only"))
      .mockResolvedValueOnce(withSandbox("astra", "read-only"))
      .mockResolvedValueOnce(withSandbox(null, "read-only"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByText(/无法确认当前配置/);
    tab("行为");
    fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
    fireEvent.click(screen.getByRole("option", { name: "read-only" }));
    await act(async () => {});
    tab("接入");
    expect(effortPicker().disabled).toBe(true);
    await chooseModel("small");
    await expectSmallLevels();
    await chooseModel("astra");
    fireEvent.click(await waitForPicker("推理强度"));
    expect(screen.getByRole("option", { name: /persistent/ })).toBeTruthy();
    fireEvent.keyDown(effortPicker(), { key: "Escape" });
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    await chooseModel(null);
    await expectSmallLevels();
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
  });

  it("ignores a stale default hint when the runtime explicitly marks the default model as unknown", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(withSandbox(null, null));
    client.runtimeModels
      .mockResolvedValueOnce({
        ...codexModels("astra"),
        configuredModel: null,
        defaultModelUnknown: true,
        error: "目录不完整",
      })
      .mockResolvedValueOnce({ ...codexModels("small"), configuredModel: null });
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker());
    expect(screen.getByRole("option", { name: /（CLI 默认）/ }).textContent).not.toContain("astra");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "模型" }), { key: "Escape" });
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    expect(screen.getByRole("option", { name: "（CLI 默认）" })).toBeTruthy();
    fireEvent.keyDown(effortPicker(), { key: "Escape" });
    refreshList();
    await expectSmallLevels();
  });

  it("does not assume all efforts for an explicit model missing from an unverified list", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(withSandbox("small", null))
      .mockRejectedValueOnce(new Error("回读失败"));
    const unstable = codexModels("astra");
    client.runtimeModels.mockResolvedValueOnce({
      ...unstable,
      models: unstable.models.filter((m) => m.id === "astra"),
      configuredModel: "astra",
    });
    client.updateRuntimeFields.mockResolvedValueOnce(withSandbox("small", "read-only"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByText(/无法确认当前配置/);
    tab("行为");
    fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
    fireEvent.click(screen.getByRole("option", { name: "read-only" }));
    await act(async () => {});
    tab("接入");
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  it("rereads a changed configuration once and does not loop on a flapping model", async () => {
    const client = api("codex");
    const changed = codexResult("small");
    changed.config.fields.find((f) => f.id === "model_provider")!.value = "backup";
    client.runtimeConfig.mockResolvedValueOnce(codexResult("astra")).mockResolvedValue(changed);
    client.runtimeModels.mockResolvedValue({
      source: "preset",
      models: [],
      efforts: [],
      configurationChanged: true,
      error: "变化",
    });
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await screen.findByText(/模型配置已变更/);
    expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue("small")).toBeTruthy();
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    refreshList();
    await screen.findByText(/模型配置已变更/);
    expect(client.runtimeConfig).toHaveBeenCalledTimes(3);
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
  });

  it("rechecks the full configuration if the initial list reports a different model", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValue(codexResult("small"));
    client.runtimeModels.mockResolvedValue(codexModels("small"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await expectSmallLevels();
    expect(modelLabel()).toContain("small");
    expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
  });

  it("does not re-probe the CLI or configuration after an explicit rejection", async () => {
    const client = api("codex");
    client.runtimeModels.mockResolvedValue(codexModels("astra"));
    client.updateRuntimeFields.mockRejectedValueOnce(
      new LocalApiError("模型无效", 400, "RUNTIME_CONFIG_INVALID", {}),
    );
    await clearCodexModel(client);
    await screen.findByText(/保存失败：模型无效/);
    expect(client.runtimeConfig).toHaveBeenCalledTimes(1);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    expect(modelLabel()).toContain("astra");
  });

  it("does not let a slow refresh read override a newer save", async () => {
    const client = api("codex");
    let stale!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig
      .mockResolvedValueOnce(withSandbox("astra", null))
      .mockImplementationOnce(() => new Promise((r) => (stale = r)));
    client.runtimeModels.mockResolvedValue(codexModels("astra"));
    client.updateRuntimeFields.mockResolvedValueOnce(withSandbox("small", "read-only"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    refreshList();
    await act(async () => {});
    expect(effortPicker().disabled).toBe(true);
    tab("行为");
    fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
    fireEvent.click(screen.getByRole("option", { name: "read-only" }));
    await act(async () => {});
    await act(async () => stale(withSandbox("astra", null)));
    tab("接入");
    await expectSmallLevels();
    expect(modelLabel()).toContain("small");
  });

  it("does not apply a late refresh read to a panel reopened while it was running", async () => {
    const client = api("codex");
    let stale!: (next: RuntimeConfigResult) => void;
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockImplementationOnce(() => new Promise((r) => (stale = r)))
      .mockResolvedValue(codexResult("small"));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValue(codexModels("small"));
    const first = render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    refreshList();
    await act(async () => {});
    expect(client.runtimeConfig).toHaveBeenCalledTimes(2);
    first.unmount();
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await expectSmallLevels();
    await act(async () => stale(codexResult("astra")));
    expect(modelLabel()).toContain("small");
  });

  it("does not start a configuration read for a refresh that finished after unmount", async () => {
    const client = api("codex");
    let finish!: (next: LocalAgentModelsResponse) => void;
    client.runtimeConfig.mockResolvedValue(codexResult("astra"));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const first = render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    refreshList();
    first.unmount();
    await act(async () => finish(codexModels("small")));
    expect(client.runtimeConfig).toHaveBeenCalledTimes(1);
  });

  it("does not offer unknown levels after an offline refresh finds a previously unlisted model", async () => {
    const client = api("codex");
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValue(codexResult("new"));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockRejectedValueOnce(new Error("网络异常"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    refreshList();
    fireEvent.click(await waitForPicker("推理强度"));
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    expect(screen.getByDisplayValue("new")).toBeTruthy();
  });

  it("waits for the actual CLI default before allowing a new global Codex effort", async () => {
    const client = api("codex");
    let saved!: (value: RuntimeConfigResult) => void;
    let refreshed!: (value: LocalAgentModelsResponse) => void;
    client.updateRuntimeFields.mockImplementationOnce(() => new Promise((r) => (saved = r)));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockImplementationOnce(() => new Promise((r) => (refreshed = r)));
    await clearCodexModel(client);
    expect(effortPicker().disabled).toBe(true);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    tab("行为");
    tab("接入");
    expect(effortPicker().disabled).toBe(true);
    await act(async () => saved(codexResult(null)));
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    expect(effortPicker().disabled).toBe(true);
    await act(async () => refreshed(codexModels("small")));
    expect(screen.getByText(/当前模型不支持 ultra/)).toBeTruthy();
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    expect(screen.getByRole("option", { name: "Ultra" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    expect(client.updateRuntimeFields).toHaveBeenLastCalledWith(
      "codex",
      {
        model_reasoning_effort: "high",
      },
      null,
    );
  });

  it("keeps the saved model and its efforts if clearing the model fails", async () => {
    const client = api("codex");
    client.runtimeModels.mockResolvedValue(codexModels("astra"));
    client.updateRuntimeFields.mockRejectedValueOnce(new Error("无法保存模型"));
    await clearCodexModel(client);
    await screen.findByText(/保存失败：无法保存模型/);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    fireEvent.click(effortPicker());
    expect(screen.getByRole("option", { name: /persistent/ })).toBeTruthy();
  });

  it("waits across tabs when clearing the model is queued behind a previous field save", async () => {
    const client = api("codex");
    let saved!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig.mockResolvedValue(codexResult("astra"));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValueOnce(codexModels("small"));
    client.updateRuntimeFields
      .mockImplementationOnce(() => new Promise((r) => (saved = r)))
      .mockResolvedValueOnce(codexResult(null, "high"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker("推理强度"));
    fireEvent.click(await screen.findByRole("option", { name: /high/ }));
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^（CLI 默认）/ }));
    tab("行为");
    tab("接入");
    expect(effortPicker().disabled).toBe(true);
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
    await act(async () => saved(codexResult("astra", "high")));
    expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", { model: null });
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  async function queueModelReset(client: ReturnType<typeof api>) {
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker());
    fireEvent.click(await screen.findByRole("option", { name: "astra" }));
    tab("行为");
    tab("接入");
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^（CLI 默认）/ }));
  }

  it.each(["small", null])(
    "serializes model saves across tab switches, even when clearing back to the original value (%s)",
    async (start) => {
      const client = api("codex");
      let first!: (value: RuntimeConfigResult) => void;
      let second!: (value: RuntimeConfigResult) => void;
      let stale!: (value: LocalAgentModelsResponse) => void;
      client.runtimeConfig.mockResolvedValue(codexResult(start));
      client.runtimeModels
        .mockResolvedValueOnce(codexModels("small"))
        .mockImplementationOnce(() => new Promise((r) => (stale = r)))
        .mockResolvedValueOnce(codexModels("small"));
      client.updateRuntimeFields
        .mockImplementationOnce(() => new Promise((r) => (first = r)))
        .mockImplementationOnce(() => new Promise((r) => (second = r)));
      await queueModelReset(client);
      expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
      expect(effortPicker().disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
      tab("行为");
      await act(async () => first(codexResult("astra")));
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", { model: null });
      tab("接入");
      expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("（CLI 默认）");
      expect(effortPicker().disabled).toBe(true);
      await act(async () => second(codexResult(null)));
      await act(async () => stale(codexModels("astra")));
      expect(client.runtimeModels).toHaveBeenCalledTimes(3);
      expect(effortPicker().disabled).toBe(false);
      expect(screen.getByText(/当前模型不支持 ultra/)).toBeTruthy();
      fireEvent.click(effortPicker());
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    },
  );

  it("retains a failed second save across tabs and restores the last confirmed model", async () => {
    const client = api("codex");
    let first!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig
      .mockResolvedValueOnce(codexResult("small"))
      .mockResolvedValue(codexResult("astra"));
    client.runtimeModels.mockResolvedValue(codexModels("small"));
    client.updateRuntimeFields
      .mockImplementationOnce(() => new Promise((r) => (first = r)))
      .mockRejectedValueOnce(new Error("清除失败"));
    await queueModelReset(client);
    tab("行为");
    await act(async () => first(codexResult("astra")));
    tab("接入");
    expect(screen.getByText(/保存失败：清除失败/)).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("astra");
    expect(effortPicker().disabled).toBe(false);
    fireEvent.click(effortPicker());
    expect(screen.getByRole("option", { name: /persistent/ })).toBeTruthy();
  });

  it("rechecks the default after both saves finish off the access tab", async () => {
    const client = api("codex");
    let first!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig.mockResolvedValue(codexResult(null));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValueOnce(codexModels("small"));
    client.updateRuntimeFields
      .mockImplementationOnce(() => new Promise((r) => (first = r)))
      .mockResolvedValueOnce(codexResult(null));
    await queueModelReset(client);
    tab("行为");
    await act(async () => first(codexResult("astra")));
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    tab("接入");
    await screen.findByText(/当前模型不支持 ultra/);
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  it("ignores a configuration read started before the model was cleared", async () => {
    const client = api("codex");
    let stale!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig.mockResolvedValue(codexResult("astra"));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValueOnce(codexModels("small"));
    client.updateRuntimeFields.mockResolvedValueOnce(codexResult(null));
    const { rerender } = render(<RuntimeConfigPanel api={client} provider="codex" />);
    await waitForPicker();
    const runtimeConfig = () => new Promise<RuntimeConfigResult>((r) => (stale = r));
    rerender(<RuntimeConfigPanel api={{ ...client, runtimeConfig }} provider="codex" />);
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^（CLI 默认）/ }));
    await screen.findByText(/当前模型不支持 ultra/);
    await act(async () => stale(codexResult("astra")));
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("（CLI 默认）");
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  it("sends a queued reset even if the first model write lost its response", async () => {
    const client = api("codex");
    let fail!: (error: Error) => void;
    client.runtimeConfig.mockResolvedValue(codexResult(null));
    client.runtimeModels.mockResolvedValue(codexModels("small"));
    client.updateRuntimeFields
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      .mockResolvedValueOnce(codexResult(null));
    await queueModelReset(client);
    await act(async () => fail(new Error("请求超时")));
    expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", { model: null });
    expect(screen.queryByText(/保存失败/)).toBeNull();
    expect(screen.getByText(/当前模型不支持 ultra/)).toBeTruthy();
  });

  it.each(["offline", "partial"])(
    "does not re-enable unsupported levels on a failed refresh of the explicit model (%s)",
    async (failure) => {
      const client = api("codex");
      client.runtimeConfig.mockResolvedValue(codexResult("small"));
      client.runtimeModels
        .mockResolvedValueOnce(codexModels("small"))
        .mockImplementationOnce(async () => {
          if (failure === "offline") throw new Error("刷新失败");
          return {
            source: "preset",
            models: [{ id: "small" }],
            efforts: codexLevels,
            error: "刷新失败",
          };
        });
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await screen.findByText(/当前模型不支持 ultra/);
      fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
      await screen.findByText(/刷新失败/);
      fireEvent.click(effortPicker());
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
      expect(screen.getByRole("option", { name: /high/ })).toBeTruthy();
    },
  );

  it("does not lose a behavior change queued between two access changes", async () => {
    const client = api("codex");
    let first!: (value: RuntimeConfigResult) => void;
    client.runtimeConfig.mockResolvedValue(withSandbox("small", null));
    client.runtimeModels.mockResolvedValue(codexModels("small"));
    client.updateRuntimeFields
      .mockImplementationOnce(() => new Promise((r) => (first = r)))
      .mockResolvedValueOnce(withSandbox("astra", "read-only"))
      .mockResolvedValueOnce(withSandbox(null, "read-only"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    fireEvent.click(await waitForPicker());
    fireEvent.click(await screen.findByRole("option", { name: "astra" }));
    tab("行为");
    fireEvent.click(screen.getByRole("combobox", { name: "沙箱" }));
    fireEvent.click(screen.getByRole("option", { name: "read-only" }));
    tab("接入");
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^（CLI 默认）/ }));
    expect(client.updateRuntimeFields).toHaveBeenCalledTimes(1);
    await act(async () => first(withSandbox("astra", null)));
    expect(client.updateRuntimeFields.mock.calls).toEqual([
      ["codex", { model: "astra" }],
      ["codex", { sandbox_mode: "read-only" }],
      ["codex", { model: null }],
    ]);
    expect(screen.getByText(/当前模型不支持 ultra/)).toBeTruthy();
    tab("行为");
    expect(screen.getByRole("combobox", { name: "沙箱" }).textContent).toContain("read-only");
  });

  it.each(["error", "empty"])(
    "only allows clearing an override after a missing CLI default (%s), then retries",
    async (reason) => {
      const client = api("codex");
      client.updateRuntimeFields
        .mockResolvedValueOnce(codexResult(null))
        .mockResolvedValueOnce(codexResult(null, null));
      client.runtimeModels
        .mockResolvedValueOnce(codexModels("astra"))
        .mockImplementationOnce(async () => {
          if (reason === "error") throw new Error("读取失败");
          return { source: "runtime", models: [], efforts: codexLevels };
        })
        .mockResolvedValueOnce(codexModels("small"));
      await clearCodexModel(client);
      await waitFor(() => expect(effortPicker().disabled).toBe(false));
      fireEvent.click(effortPicker());
      const selectable = screen
        .getAllByRole("option")
        .filter((item) => !item.hasAttribute("aria-disabled"));
      expect(selectable.map((item) => item.textContent)).toEqual(["（CLI 默认）"]);
      fireEvent.click(selectable[0]!);
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", {
        model_reasoning_effort: null,
      });
      await waitFor(() => expect(effortPicker().textContent).toContain("（CLI 默认）"));
      client.runtimeConfig.mockResolvedValue(codexResult(null, null));
      fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
      await waitFor(() => expect(effortPicker().disabled).toBe(false));
      fireEvent.click(effortPicker());
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
      expect(screen.getByRole("option", { name: /high/ })).toBeTruthy();
      expect(client.updateRuntimeFields).toHaveBeenCalledTimes(2);
    },
  );

  it("reuses the model list when picking explicit models and refreshes on restoring the default", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(codexResult(null));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockResolvedValueOnce(codexModels("small"));
    client.updateRuntimeFields
      .mockResolvedValueOnce(codexResult("small"))
      .mockResolvedValueOnce(codexResult("astra"))
      .mockResolvedValueOnce(codexResult(null));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    async function pick(name: RegExp) {
      fireEvent.click(await waitForPicker());
      fireEvent.click(await screen.findByRole("option", { name }));
      await waitFor(() => expect(effortPicker().disabled).toBe(false));
    }
    await pick(/^small$/);
    await pick(/^astra$/);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
    await pick(/^（CLI 默认）/);
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/当前模型不支持 ultra/)).toBeTruthy();
  });

  it("rechecks a cleared model on returning to access and ignores a stale model request", async () => {
    const client = api("codex");
    let saved!: (value: RuntimeConfigResult) => void;
    let stale!: (value: LocalAgentModelsResponse) => void;
    client.updateRuntimeFields.mockImplementationOnce(() => new Promise((r) => (saved = r)));
    client.runtimeModels
      .mockResolvedValueOnce(codexModels("astra"))
      .mockImplementationOnce(() => new Promise((r) => (stale = r)))
      .mockResolvedValueOnce(codexModels("small"));
    await clearCodexModel(client);
    fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
    tab("行为");
    await act(async () => saved(codexResult(null)));
    expect(client.runtimeModels).toHaveBeenCalledTimes(2);
    tab("接入");
    await screen.findByText(/当前模型不支持 ultra/);
    expect(client.runtimeModels).toHaveBeenCalledTimes(3);
    await act(async () => stale(codexModels("astra")));
    fireEvent.click(effortPicker());
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
  });

  it.each(["gpt-6", null])(
    "filters Codex efforts for model %s, keeps the old global value visible and saves raw values",
    async (model) => {
      const client = api("codex");
      const settings = codexConfig(model);
      const efforts = ["low", "high", "max", "ultra", "persistent"];
      settings.fields.push({
        ...modelField("model_reasoning_effort", "max"),
        kind: "select",
        options: efforts,
      });
      client.runtimeConfig.mockResolvedValue(result("codex", settings));
      client.runtimeModels.mockResolvedValue({
        source: "runtime",
        efforts,
        models: [{ id: "gpt-6", isDefault: true, efforts: ["high", "ultra", "persistent"] }],
      });
      render(<RuntimeConfigPanel api={client} provider="codex" />);
      await screen.findByText(/当前模型不支持 max/);
      expect(client.updateRuntimeFields).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("combobox", { name: "推理强度" }));
      expect(screen.queryByRole("option", { name: /low/ })).toBeNull();
      expect(screen.getByRole("option", { name: /max/ }).getAttribute("aria-disabled")).toBe(
        "true",
      );
      expect(screen.getByRole("option", { name: "Ultra" })).toBeTruthy();
      fireEvent.click(screen.getByRole("option", { name: /持续推理/ }));
      await waitFor(() =>
        expect(client.updateRuntimeFields).toHaveBeenCalledWith(
          "codex",
          {
            model_reasoning_effort: "persistent",
          },
          model,
        ),
      );
    },
  );

  it("picks a model from the runtime's list, keeps one that isn't listed, and clears to CLI default", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(result("codex", codexConfig("gpt-6.1-sol")));
    client.updateRuntimeFields.mockResolvedValue(result("codex", codexConfig("gpt-6")));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    // 列表里没有的当前值照常显示，能接着改
    const typed = (await screen.findByDisplayValue("gpt-6.1-sol")) as HTMLInputElement;
    expect(client.runtimeModels).toHaveBeenCalledWith("codex", false);
    expect(typed.getAttribute("aria-label")).toBe("模型名");

    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    const cliDefault = within(screen.getByRole("listbox")).getByRole("option", {
      name: /^（CLI 默认）/,
    });
    expect(cliDefault.textContent).toContain("删掉这一项，用 CLI 自己的默认");
    expect(cliDefault.textContent).not.toContain("现在是");
    fireEvent.click(screen.getByRole("option", { name: /^gpt-6$/ }));
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", { model: "gpt-6" }),
    );
    // 只换了模型：列表不用重拉
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(
      within(screen.getByRole("listbox")).getByRole("option", { name: /^（CLI 默认）/ }),
    );
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("codex", { model: null }),
    );
  });

  it("chooses the Codex provider from a list and refetches models for the new gateway", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(result("codex", codexConfig("gpt-5.5")));
    client.updateRuntimeFields.mockResolvedValue(result("codex", codexConfig("gpt-5.5", "backup")));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    const provider = await screen.findByRole("combobox", { name: /^使用的 provider/ });
    fireEvent.click(provider);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "（CLI 默认）",
      "test-gateway",
      "backup",
      "openai",
      "ollama",
      "lmstudio",
    ]);
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("option", { name: "backup" }));
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", {
        model_provider: "backup",
      }),
    );
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledTimes(2));
    expect(client.runtimeModels).toHaveBeenLastCalledWith("codex", false);

    // 「刷新」让 Server 重新拉；拉的时候按钮上照样写着当前模型
    let finish!: (value: LocalAgentModelsResponse) => void;
    client.runtimeModels.mockImplementationOnce(
      () => new Promise<LocalAgentModelsResponse>((resolve) => (finish = resolve)),
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新模型列表" }));
    expect(client.runtimeModels).toHaveBeenLastCalledWith("codex", true);
    expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("gpt-5.5");
    expect(screen.getByText(/正在向 CLI 读取模型列表/)).toBeTruthy();
    await act(async () => finish(MODELS));
    expect(screen.queryByText(/正在向 CLI 读取模型列表/)).toBeNull();
  });

  it("still lets you type a model when the list can't be fetched, with the reason", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(result("codex", codexConfig(null)));
    client.runtimeModels.mockRejectedValue(new Error("网关 401"));
    render(<RuntimeConfigPanel api={client} provider="codex" />);
    expect(await screen.findByText(/没能从运行时拉到模型列表（网关 401）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^手动输入/ }));
    const typed = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(typed, { target: { value: "my-gateway-model" } });
    expect(client.updateRuntimeFields).not.toHaveBeenCalled();
    fireEvent.keyDown(typed, { key: "Enter" });
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenCalledWith("codex", {
        model: "my-gateway-model",
      }),
    );
  });

  it("shares one list across Claude's model fields: one refresh button, one hint, one fetch", async () => {
    const client = api("claude");
    client.runtimeModels.mockResolvedValue({ ...MODELS, source: "preset", presetReason: "oauth" });
    client.runtimeConfig.mockResolvedValue(
      result(
        "claude",
        config("claude", {
          fields: [
            modelField("model", "gpt-5.5"),
            modelField("opusModel", null),
            modelField("haikuModel", "gpt-6-mini"),
            { ...modelField("subagentModel", "x"), editable: false, note: "读不懂" },
          ],
        }),
      ),
    );
    render(<RuntimeConfigPanel api={client} provider="claude" />);
    expect(await screen.findAllByText(/Claude 用账号登录/)).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "刷新模型列表" })).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "Opus 档默认模型" }).textContent).toContain(
      "（CLI 默认）",
    );
    expect(screen.getByRole("combobox", { name: "Haiku 档默认模型" }).textContent).toContain(
      "gpt-6-mini",
    );
    // 不能改的项照旧是只读输入框
    expect((screen.getByDisplayValue("x") as HTMLInputElement).disabled).toBe(true);
    expect(client.runtimeModels).toHaveBeenCalledTimes(1);
  });

  it("doesn't start the CLI for a model list until the access tab is open", async () => {
    const client = api("codex");
    client.runtimeConfig.mockResolvedValue(result("codex", codexConfig("gpt-5.5")));
    render(<RuntimeConfigPanel api={client} provider="codex" initialSection="mcp" />);
    await screen.findByText("docs");
    expect(client.runtimeModels).not.toHaveBeenCalled();
    tab("接入");
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledTimes(1));
  });
});

describe("mcpInput", () => {
  it("keeps existing env values when left empty and parses args one per line", () => {
    expect(
      mcpInput(
        {
          name: "x",
          transport: "stdio",
          command: " npx ",
          args: "a\n\n b ",
          url: "",
          env: "TOKEN=\nNEW=1\n",
          existingEnv: ["TOKEN"],
        },
        true,
      ),
    ).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["a", "b"],
      env: { TOKEN: null, NEW: "1" },
      enabled: true,
    });
  });
});

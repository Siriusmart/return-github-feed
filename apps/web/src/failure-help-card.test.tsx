// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation, RuntimeLoginRecovery, RuntimeProfiles } from "@superhive/protocol";
import { DiagnosticsContext, type DiagnosticsActions } from "./diagnostics-context";
import { FailureHelpCard } from "./failure-help-card";
import { explainFailure } from "./failure-help";
import type { LocalAgentsState } from "./local-agents";

afterEach(cleanup);

const opencode = {
  tool: "opencode",
  name: "OpenCode",
  package: "opencode-ai",
  status: "ok",
  version: "1.0.3",
  latest: "1.19.6",
  updateAvailable: true,
  conflict: false,
  plan: { kind: "anchored", command: "'/Users/rd/.opencode/bin/opencode' upgrade" },
  installations: [],
  agents: [],
};

function local(patch: Partial<LocalAgentsState> = {}): LocalAgentsState {
  return {
    enabled: true,
    canManage: true,
    agents: [{ id: "a1", name: "rd-opencode", provider: "opencode", status: "running" }],
    agentClis: vi.fn(async () => ({ tools: [opencode], job: null, jobs: [] })),
    agentCliJob: vi.fn(),
    upgradeAgentCli: vi.fn(async () => ({
      id: "job-1",
      tool: "opencode",
      action: "upgrade",
      command: opencode.plan.command,
      state: "running",
      progress: "",
      startedAt: new Date().toISOString(),
      versionBefore: "1.0.3",
    })),
    installAgentCli: vi.fn(),
    ...patch,
  } as unknown as LocalAgentsState;
}

const failed = { status: "failed" } as Invocation;
const cliFlag = explainFailure({
  text: "ERROR Unrecognized flag: --cwd in command opencode acp",
  provider: "opencode",
})!;

function renderCard(actions: DiagnosticsActions, agentName = "rd-opencode", leave = vi.fn()) {
  render(
    <DiagnosticsContext.Provider value={actions}>
      <FailureHelpCard
        help={cliFlag}
        provider="opencode"
        agentName={agentName}
        invocation={failed}
        leave={leave}
      />
    </DiagnosticsContext.Provider>,
  );
  return leave;
}

describe("explainFailure", () => {
  it("reads the Bridge's not-signed-in stop for ACP runtimes as a sign-in problem", () => {
    const help = explainFailure({
      text: "已停下，不会自动重试：Grok Build 还没有登录：请先在这台电脑的终端运行一次 grok login 登录 Grok 账号。",
      provider: "grok",
    });
    expect(help).toMatchObject({ kind: "auth", actions: ["runtime_settings", "logs"] });
    expect(help?.text).toContain("Grok Build");
  });
});

describe("FailureHelpCard", () => {
  it("puts the plain sentence above the raw error and offers a one-click CLI upgrade for local Agents", async () => {
    const state = local();
    const openAgentLogs = vi.fn();
    const leave = renderCard({ local: state, openAgentLogs, openRuntimeSettings: vi.fn() });
    expect(screen.getByRole("region", { name: "这是什么问题" }).textContent).toContain(
      "OpenCode 不认识 SuperHive 传给它的参数",
    );
    const upgrade = await screen.findByRole("button", { name: "升级 OpenCode 到 1.19.6" });

    // 确认气泡：Esc 关上、焦点回到按钮；再点一次按钮也能关上
    fireEvent.click(upgrade);
    const popover = screen.getByRole("dialog", { name: "升级 OpenCode 到 1.19.6" });
    expect(popover.textContent).toContain("'/Users/rd/.opencode/bin/opencode' upgrade");
    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(upgrade);
    fireEvent.click(upgrade);
    fireEvent.click(upgrade);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(upgrade);
    fireEvent.click(screen.getByRole("button", { name: "升级" }));
    await waitFor(() =>
      expect(state.upgradeAgentCli).toHaveBeenCalledWith(
        "opencode",
        "'/Users/rd/.opencode/bin/opencode' upgrade",
      ),
    );
    expect(leave).not.toHaveBeenCalled();

    // 去看日志前先关掉所在的弹窗，日志才不会被压在下面
    fireEvent.click(screen.getByRole("button", { name: "查看日志" }));
    expect(leave).toHaveBeenCalled();
    expect(openAgentLogs).toHaveBeenCalledWith("rd-opencode");
  });

  it("does not offer local fixes for an Agent on another computer, or to someone who cannot manage it", async () => {
    const state = local();
    renderCard({ local: state, openAgentLogs: vi.fn() }, "remote-opencode");
    expect(screen.getByRole("region", { name: "这是什么问题" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.agentClis).not.toHaveBeenCalled();
    cleanup();

    const viewer = local({ canManage: false });
    renderCard({ local: viewer });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("points to runtime settings when the CLI is already the latest", async () => {
    const openRuntimeSettings = vi.fn();
    const leave = renderCard({
      local: local({
        agentClis: vi.fn(async () => ({
          tools: [{ ...opencode, version: "1.19.6", updateAvailable: false }],
          job: null,
          jobs: [],
        })) as unknown as LocalAgentsState["agentClis"],
      }),
      openRuntimeSettings,
    });
    expect(await screen.findByText("OpenCode 已是最新（1.19.6）")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "打开运行时设置" })[0]!);
    expect(leave).toHaveBeenCalled();
    expect(openRuntimeSettings).toHaveBeenCalledWith("opencode");
  });

  it("offers proxy settings for network errors and another model only for failed invocations", () => {
    const openProxySettings = vi.fn();
    const retryWithModel = vi.fn();
    render(
      <DiagnosticsContext.Provider value={{ openProxySettings, retryWithModel }}>
        <FailureHelpCard
          help={explainFailure({ text: "getaddrinfo ENOTFOUND api.anthropic.com" })!}
          provider="claude"
          agentName="rd-claude"
        />
        <FailureHelpCard
          help={explainFailure({ text: "You exceeded your current quota" })!}
          provider="claude"
          agentName="rd-claude"
          invocation={{ status: "running" } as Invocation}
        />
      </DiagnosticsContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "网络代理设置" }));
    expect(openProxySettings).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "换个模型重试" })).toBeNull();
  });
});

describe("local sign-in recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function recovery(provider: "claude" | "codex", overrides: Partial<LocalAgentsState> = {}) {
    const agent = { id: "agent-1", name: "member", provider } as LocalAgentsState["agents"][number];
    const state = local({
      agents: [agent],
      mode: "local",
      runtimeLoginRecovery: vi
        .fn<LocalAgentsState["runtimeLoginRecovery"]>()
        .mockResolvedValue({ mode: "official", login: "no" }),
      startRuntimeLogin: vi
        .fn<LocalAgentsState["startRuntimeLogin"]>()
        .mockResolvedValue({ session: { provider, state: "pending" } }),
      runtimeLoginStatus: vi.fn<LocalAgentsState["runtimeLoginStatus"]>().mockResolvedValue({
        session: { provider, state: "succeeded" },
        profiles: { provider } as RuntimeProfiles,
      }),
      cancelRuntimeLogin: vi
        .fn<LocalAgentsState["cancelRuntimeLogin"]>()
        .mockResolvedValue({ session: { provider, state: "cancelled" } }),
      openRuntimeLogin: vi.fn<LocalAgentsState["openRuntimeLogin"]>().mockResolvedValue(undefined),
      ...overrides,
    });
    const leave = vi.fn();
    const actions = {
      local: state,
      managedAgentFor: vi.fn(() => agent),
      openAgentLogs: vi.fn(),
      openRuntimeSettings: vi.fn(),
      retryWithModel: vi.fn(),
    };
    const show = (
      text = "HTTP 401",
      value: DiagnosticsActions = actions,
      invocation: Invocation = failed,
    ) =>
      render(
        <DiagnosticsContext.Provider value={value}>
          <FailureHelpCard
            provider={provider}
            agentName={agent.name}
            invocation={invocation}
            leave={leave}
            help={explainFailure({ provider, text })!}
          />
        </DiagnosticsContext.Provider>,
      );
    return { show, state, actions, leave };
  }

  it("shows only the auth label and guidance to guests and owners without a matching managed member", () => {
    for (const patch of [{ canManage: false }, { enabled: false }, {}]) {
      const { show, state, actions } = recovery("claude", patch);
      show(
        "HTTP 401",
        Object.keys(patch).length ? actions : { ...actions, managedAgentFor: () => undefined },
      );
      expect(screen.getByText("认证失败").tagName).toBe("STRONG");
      expect(screen.queryByRole("button")).toBeNull();
      expect(state.runtimeLoginRecovery).not.toHaveBeenCalled();
      expect(screen.queryByText(/官方订阅/)).toBeNull();
      cleanup();
    }
    const { show } = recovery("codex");
    show("HTTP 401", {});
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["device", failed],
    ["local", { ...failed, status: "running" }],
    ["local", { ...failed, resolution: { kind: "dismissed", at: new Date().toISOString() } }],
  ] as const)(
    "keeps diagnostics for managed agents in %s mode without probing sign-in (%#)",
    (mode, invocation) => {
      const { show, state, actions, leave } = recovery("codex", { mode });
      show("HTTP 401", actions, invocation);
      expect(screen.getByText("认证失败").tagName).toBe("STRONG");
      expect(screen.queryByText("重新登录")).toBeNull();
      expect(screen.queryByText("检查登录状态")).toBeNull();
      expect(state.runtimeLoginRecovery).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("查看日志"));
      expect(actions.openAgentLogs).toHaveBeenCalledWith("member");
      fireEvent.click(screen.getByText("打开运行时设置"));
      expect(actions.openRuntimeSettings).toHaveBeenCalledWith("codex");
      expect(leave).toHaveBeenCalledTimes(2);
      expect(state.openRuntimeLogin).not.toHaveBeenCalled();
    },
  );

  it("keeps network, quota and billing failures separate even when authentication is mentioned", () => {
    const { show, state } = recovery("codex");
    for (const text of [
      "Unauthorized: insufficient_quota",
      "Authentication failed: credit balance",
      "Authentication failed: ECONNRESET",
    ]) {
      show(text);
      expect(state.runtimeLoginRecovery).not.toHaveBeenCalled();
      expect(screen.queryByText("重新登录")).toBeNull();
      cleanup();
    }
  });

  it.each(["claude", "codex"] as const)(
    "opens settings without launching OAuth for %s API profiles",
    async (provider) => {
      const { show, state, actions, leave } = recovery(provider);
      vi.mocked(state.runtimeLoginRecovery).mockResolvedValue({ mode: "configuration" });
      show("invalid_api_key");
      fireEvent.click(await screen.findByRole("button", { name: "检查配置" }));
      expect(state.runtimeLoginRecovery).toHaveBeenCalledWith(provider, "agent-1");
      expect(actions.openRuntimeSettings).toHaveBeenCalledWith(provider);
      expect(leave).toHaveBeenCalledTimes(1);
      expect(state.startRuntimeLogin).not.toHaveBeenCalled();
      expect(state.openRuntimeLogin).not.toHaveBeenCalled();
    },
  );

  it("cancels and retries Claude browser sign-in, leaving the original retry to the user", async () => {
    const { show, state, actions, leave } = recovery("claude");
    show("OAuth token has expired");
    const start = await screen.findByRole("button", { name: "重新登录" });
    fireEvent.click(start);
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(state.cancelRuntimeLogin).toHaveBeenCalledWith("claude");
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByText("重新登录"));
    });
    expect(state.startRuntimeLogin).toHaveBeenCalledWith("claude", { reauthenticate: true });
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(screen.getByRole("status").textContent).toContain("登录已完成");
    expect(screen.queryByText(/请在本机浏览器中/)).toBeNull();
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("返回原消息"));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(actions.retryWithModel).not.toHaveBeenCalled();
  });

  it("allows a fresh attempt after timeout and never renders raw authorization errors", async () => {
    const { show, state } = recovery("claude");
    vi.mocked(state.startRuntimeLogin)
      .mockResolvedValueOnce({
        session: { provider: "claude", state: "timed_out", error: "secret-code" },
      })
      .mockRejectedValueOnce(new Error("secret-code"));
    show();
    fireEvent.click(await screen.findByText("重新登录"));
    expect((await screen.findByRole("alert")).textContent).toContain("登录超时");
    fireEvent.click(screen.getByText("重新登录"));
    expect(await screen.findByText(/未能完成登录/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("secret-code");
  });

  it.each([
    ["yes", "yes"],
    ["yes", "no"],
    ["unknown", "no"],
    ["no", "yes"],
    ["no", "unknown"],
  ] as const)(
    "keeps Codex controls after an unchanged or uncertain login (%s at entry, %s before launch)",
    async (initial, before) => {
      const { show, state, actions, leave } = recovery("codex");
      const inspect = vi
        .mocked(state.runtimeLoginRecovery)
        .mockResolvedValueOnce({ mode: "official", login: initial })
        .mockResolvedValueOnce({ mode: "official", login: before })
        .mockResolvedValue({ mode: "official", login: "yes" });
      show();
      fireEvent.click(await screen.findByText("重新登录"));
      await screen.findByText("检查登录状态");
      // 在终端取消后切回，旧记录仍然存在。手动复检也不能把它当作本轮成功。
      fireEvent.focus(window);
      expect(await screen.findByText(/可能是旧登录记录/)).toBeTruthy();
      await act(async () => {
        fireEvent.click(screen.getByText("检查登录状态"));
      });
      expect(inspect).toHaveBeenCalledTimes(4);
      expect(screen.getByText(/可能是旧登录记录/)).toBeTruthy();
      expect(screen.queryByText(/已检测到本机登录记录/)).toBeNull();
      expect(leave).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("重新登录"));
      await screen.findByText("检查登录状态");
      expect(state.openRuntimeLogin).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByText("返回原消息"));
      expect(leave).toHaveBeenCalledTimes(1);
      expect(actions.retryWithModel).not.toHaveBeenCalled();
    },
  );

  it.each(["claude", "codex"] as const)(
    "does not open %s login when the member switched to an API profile after opening the card",
    async (provider) => {
      const { show, state } = recovery(provider);
      show();
      const start = await screen.findByText("重新登录");
      vi.mocked(state.runtimeLoginRecovery).mockResolvedValueOnce({ mode: "configuration" });
      fireEvent.click(start);
      expect(await screen.findByText("检查配置")).toBeTruthy();
      expect(state.openRuntimeLogin).not.toHaveBeenCalled();
      expect(state.startRuntimeLogin).not.toHaveBeenCalled();
    },
  );

  it("rechecks the current Claude configuration before reopening the browser", async () => {
    const { show, state } = recovery("claude");
    show();
    fireEvent.click(await screen.findByText("重新登录"));
    const reopen = await screen.findByText("重新打开");
    vi.mocked(state.runtimeLoginRecovery).mockResolvedValueOnce({ mode: "configuration" });
    fireEvent.click(reopen);
    expect(await screen.findByText("检查配置")).toBeTruthy();
    expect(state.startRuntimeLogin).toHaveBeenCalledTimes(1);
  });

  it.each(["claude", "codex"] as const)(
    "does not open %s after leaving the card during a slow configuration check",
    async (provider) => {
      const { show, state } = recovery(provider);
      const { unmount } = show();
      const start = await screen.findByText("重新登录");
      let finish!: (value: RuntimeLoginRecovery) => void;
      vi.mocked(state.runtimeLoginRecovery).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      fireEvent.click(start);
      unmount();
      await act(async () => finish({ mode: "official", login: "yes" }));
      expect(state.startRuntimeLogin).not.toHaveBeenCalled();
      expect(state.openRuntimeLogin).not.toHaveBeenCalled();
    },
  );

  it("rechecks Codex if focus returns as soon as the terminal controls appear", async () => {
    const { show, state } = recovery("codex");
    const { container } = show();
    const start = await screen.findByText("重新登录");
    const inspect = vi
      .mocked(state.runtimeLoginRecovery)
      .mockResolvedValueOnce({ mode: "official", login: "unknown" })
      .mockResolvedValue({ mode: "official", login: "yes" });

    // 在按钮刚出现时切回一次，不能等到下一轮事件循环再模拟焦点。
    const observer = new MutationObserver(() => {
      if (!screen.queryByText("检查登录状态")) return;
      observer.disconnect();
      window.dispatchEvent(new Event("focus"));
    });
    observer.observe(container, { childList: true, subtree: true });
    try {
      fireEvent.click(start);
      expect(await screen.findByText(/可能是旧登录记录/)).toBeTruthy();
      expect(inspect).toHaveBeenCalledTimes(3);
      expect(screen.getByText("重新登录")).toBeTruthy();
    } finally {
      observer.disconnect();
    }
  });

  it("rechecks Codex on focus and ignores responses after Stop checking", async () => {
    const { show, state, leave } = recovery("codex");
    show();
    fireEvent.click(await screen.findByText("重新登录"));
    await screen.findByText("检查登录状态");
    expect(state.openRuntimeLogin).toHaveBeenCalledWith("codex");
    let finish!: (result: RuntimeLoginRecovery) => void;
    vi.mocked(state.runtimeLoginRecovery).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.focus(window);
    expect(state.runtimeLoginRecovery).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByText("停止检测"));
    await act(async () => finish({ mode: "official", login: "yes" }));
    expect(screen.queryByText(/已检测到本机/)).toBeNull();
    fireEvent.click(screen.getByText("重新登录"));
    await screen.findByText("检查登录状态");
    vi.mocked(state.runtimeLoginRecovery).mockResolvedValue({ mode: "official", login: "yes" });
    fireEvent.focus(window);
    expect(await screen.findByText(/已检测到本机登录记录/)).toBeTruthy();
    expect(state.startRuntimeLogin).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
  });

  it("still reports manual checks after Codex focus detection times out", async () => {
    const { show, state } = recovery("codex");
    show();
    const start = await screen.findByText("重新登录");
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(start);
    });
    await act(async () => vi.advanceTimersByTimeAsync(180_001));
    expect(screen.getByText(/自动检测已暂停/)).toBeTruthy();
    fireEvent.focus(window);
    expect(state.runtimeLoginRecovery).toHaveBeenCalledTimes(2);
    await act(async () => {
      fireEvent.click(screen.getByText("检查登录状态"));
    });
    expect(screen.getByText(/还没检测到/)).toBeTruthy();
    vi.mocked(state.runtimeLoginRecovery).mockRejectedValueOnce(new Error("authorization-code"));
    await act(async () => {
      fireEvent.click(screen.getByText("检查登录状态"));
    });
    expect(screen.getByText(/无法检查登录状态/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("authorization-code");
  });
});

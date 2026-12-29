// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type {
  LocalAgent,
  LocalAgentMcpResponse,
  LocalAgentModelsResponse,
} from "@superhive/protocol";
import { AgentSettingsDialog, McpChecklist, formatTokens } from "./agent-settings-dialog";
import { setLocalePreference, t, type Locale } from "./i18n";
import { LocalApiError } from "./local-agents";

const agent = {
  id: "00000000-0000-4000-8000-0000000000e1",
  provider: "claude",
  name: "rd-claude",
  access: "full",
  cwd: "/repo",
  model: null,
  effort: null,
  compactWindow: null,
  cacheTtl: null,
  avatar: null,
  status: "running",
  pid: 1,
  startedAt: null,
  lastExitCode: null,
  lastError: null,
  restarts: 0,
  createdAt: new Date().toISOString(),
  mcpDisabled: [],
  autoSteer: false,
} as LocalAgent;

const listed: LocalAgentMcpResponse = {
  supported: true,
  baselineTokens: 40_000,
  servers: [
    {
      name: "chrome-devtools",
      scope: "user",
      transport: "stdio",
      enabled: true,
      configurable: true,
      measurement: { ok: true, tools: 32, tokens: 12_000 },
    },
    {
      name: "rea",
      scope: "user",
      transport: "stdio",
      enabled: true,
      configurable: true,
      measurement: { ok: true, tools: 207, tokens: 350_000 },
    },
    { name: "figma", scope: "plugin", transport: "http", enabled: true, configurable: false },
  ],
};

const modelList: LocalAgentModelsResponse = {
  source: "runtime",
  models: [{ id: "gpt-a", label: "GPT A", isDefault: true }, { id: "gpt-b" }],
  efforts: [],
};

describe("AgentSettingsDialog", () => {
  afterEach(() => {
    cleanup();
    setLocalePreference("zh-CN");
  });

  it.each(["agy", "gemini"] as const)(
    "changes %s tool mode and reloads models after credential rotation",
    async (provider) => {
      const updateSettings = vi.fn(async () => agent);
      const models = vi.fn(async () => modelList);
      const local = {
        canManage: true,
        mcpServers: async () => ({ ...listed, supported: false, servers: [] }),
        updateSettings,
        models,
        runtimeProfiles: async () => ({
          profiles: {
            provider,
            hiveDefault: "cli",
            profiles: [{ id: "gateway", name: "Only this agent" }],
          },
        }),
      } as unknown as React.ComponentProps<typeof AgentSettingsDialog>["local"];
      const view = (revision: string) => (
        <AgentSettingsDialog
          agent={{
            ...agent,
            provider,
            profileId: "gateway",
            resolvedProfileId: "gateway",
            profileRevision: revision,
            hiveTools: "full",
          }}
          local={local}
          onClose={vi.fn()}
        />
      );
      const rendered = render(view("gateway"));
      const picker = await screen.findByRole("combobox", { name: "认证方式" });
      expect(picker.textContent).toContain("Only this agent");
      const tools = screen.getByRole("combobox", { name: "Hive 工具" });
      fireEvent.click(tools);
      fireEvent.click(await screen.findByRole("option", { name: /精简加载/ }));
      await waitFor(() =>
        expect(updateSettings).toHaveBeenCalledWith(agent.id, { hiveTools: "compact" }),
      );
      expect(models).toHaveBeenCalledTimes(1);
      rendered.rerender(view("gateway.v2"));
      await waitFor(() => expect(models).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
      fireEvent.click(await screen.findByRole("option", { name: /^gpt-b/ }));
      await waitFor(() =>
        expect(updateSettings).toHaveBeenCalledWith(agent.id, {
          model: "gpt-b",
          profileRevision: "gateway.v2",
        }),
      );
      fireEvent.click(picker);
      fireEvent.click(await screen.findByRole("option", { name: /当前 Google 登录/ }));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "切换配置" }));
      await waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { profileId: "official" }),
      );
    },
  );

  it("starts browser login for a signed-out subscription, auto-continues switching after login, and drops the previous model", async () => {
    let signedIn = false;
    const startRuntimeLogin = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
    }));
    const runtimeLoginStatus = vi.fn(async () =>
      signedIn
        ? {
            session: { provider: "claude" as const, state: "succeeded" as const, id: "s1" },
            profiles: {
              provider: "claude" as const,
              hiveDefault: "official",
              official: {
                active: false,
                login: "yes" as const,
                loginCommand: "claude auth login",
                leftover: [],
              },
              profiles: [],
              unsaved: false,
              ccSwitch: null,
            },
          }
        : { session: { provider: "claude" as const, state: "pending" as const, id: "s1" } },
    );
    const cancelRuntimeLogin = vi.fn(async () => ({
      session: { provider: "claude" as const, state: "cancelled" as const, id: "s1" },
    }));
    const openRuntimeLogin = vi.fn(async () => undefined);
    const local = {
      mcpServers: async () => listed,
      updateSettings: vi.fn(async () => agent),
      act: async () => undefined,
      canManage: true,
      mode: "local" as const,
      logs: async () => [],
      remove: async () => undefined,
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      models: async () => modelList,
      runtimeProfiles: async () => ({
        profiles: {
          provider: "claude",
          hiveDefault: "official",
          official: {
            active: false,
            login: signedIn ? "yes" : "no",
            loginCommand: "claude auth login",
            leftover: [],
          },
          profiles: [],
          unsaved: false,
          ccSwitch: null,
        },
      }),
      startRuntimeLogin,
      runtimeLoginStatus,
      cancelRuntimeLogin,
      openRuntimeLogin,
    } as unknown as React.ComponentProps<typeof AgentSettingsDialog>["local"];
    const renderAgent = (props: Partial<LocalAgent>) => (
      <AgentSettingsDialog agent={{ ...agent, ...props }} local={local} onClose={vi.fn()} />
    );
    const view = render(
      renderAgent({ profileId: "cli", resolvedProfileId: "cli", model: "company-only" }),
    );
    const select = await screen.findByRole("combobox", { name: "使用配置" });
    await screen.findByDisplayValue("company-only");
    fireEvent.click(select);
    const options = await screen.findAllByRole("option", { name: /官方订阅/ });
    expect(options).toHaveLength(2);
    for (const option of options) {
      expect(option.getAttribute("aria-disabled")).toBeNull();
      expect(option.textContent).toContain("未登录，选中后登录");
    }

    // 选中官方订阅：触发后台浏览器登录，原处显示等待与重新打开/取消/在终端登录
    fireEvent.click(options[1]!);
    expect(await screen.findByText("等你在浏览器里登录…")).toBeTruthy();
    expect(startRuntimeLogin).toHaveBeenCalledWith("claude", undefined);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(local.updateSettings).not.toHaveBeenCalled();

    // 重新打开与取消
    fireEvent.click(screen.getByRole("button", { name: "重新打开" }));
    await waitFor(() => expect(startRuntimeLogin).toHaveBeenCalledWith("claude", { reopen: true }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(cancelRuntimeLogin).toHaveBeenCalledWith("claude");
    expect(screen.queryByText("等你在浏览器里登录…")).toBeNull();

    // 再次选中并模拟登录完成（首次 POST 立即识别为已登录）：自动弹出原切换确认
    signedIn = true;
    startRuntimeLogin.mockResolvedValueOnce({
      session: { provider: "claude", state: "succeeded", id: "s2" },
      profiles: {
        provider: "claude",
        hiveDefault: "official",
        official: {
          active: false,
          login: "yes",
          loginCommand: "claude auth login",
          leftover: [],
        },
        profiles: [],
        unsaved: false,
        ccSwitch: null,
      },
    } as never);
    fireEvent.click(select);
    const freshOptions = await screen.findAllByRole("option", { name: /官方订阅/ });
    fireEvent.click(freshOptions[1]!);
    await screen.findByRole("alertdialog", { name: /切换到「官方订阅」/ });
    fireEvent.click(screen.getByRole("button", { name: "切换配置" }));
    await waitFor(() =>
      expect(local.updateSettings).toHaveBeenCalledWith(agent.id, { profileId: "official" }),
    );

    // 切到未登录的默认官方订阅时，丢弃旧模型并给出登录入口
    signedIn = false;
    view.rerender(
      renderAgent({ profileId: "default", resolvedProfileId: "official", model: null }),
    );
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("运行时默认"),
    );
    expect(screen.queryByDisplayValue("company-only")).toBeNull();
  });

  it("falls back to terminal login on timeout and guides remote devices to sign in on the host computer", async () => {
    const startRuntimeLogin = vi.fn(async () => ({
      session: {
        provider: "claude" as const,
        state: "timed_out" as const,
        error: "等待浏览器登录超时，请重新打开登录页，或改用「在终端登录」。",
      },
    }));
    const openRuntimeLogin = vi.fn(async () => undefined);
    const local = {
      mcpServers: async () => listed,
      updateSettings: vi.fn(async () => agent),
      act: async () => undefined,
      canManage: true,
      mode: "local" as const,
      logs: async () => [],
      remove: async () => undefined,
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      models: async () => modelList,
      runtimeProfiles: async () => ({
        profiles: {
          provider: "claude",
          hiveDefault: "cli",
          official: {
            active: false,
            login: "no",
            loginCommand: "claude auth login",
            leftover: [],
          },
          profiles: [],
          unsaved: false,
          ccSwitch: null,
        },
      }),
      startRuntimeLogin,
      runtimeLoginStatus: vi.fn(),
      cancelRuntimeLogin: vi.fn(async () => ({
        session: { provider: "claude", state: "cancelled" },
      })),
      openRuntimeLogin,
    } as unknown as React.ComponentProps<typeof AgentSettingsDialog>["local"];
    const view = render(
      <AgentSettingsDialog
        agent={{ ...agent, profileId: "cli", resolvedProfileId: "cli" }}
        local={local}
        onClose={vi.fn()}
      />,
    );
    const select = await screen.findByRole("combobox", { name: "使用配置" });
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("超时");
    fireEvent.click(screen.getByRole("button", { name: "在终端登录" }));
    await waitFor(() => expect(openRuntimeLogin).toHaveBeenCalledWith("claude"));
    expect(await screen.findByText(/已打开终端/)).toBeTruthy();

    // 远端设备：不调用本机登录，提示去运行 Hive 的电脑登录
    view.unmount();
    startRuntimeLogin.mockClear();
    render(
      <AgentSettingsDialog
        agent={{ ...agent, profileId: "cli", resolvedProfileId: "cli" }}
        local={{ ...local, mode: "device", hostLabel: "Mac mini" }}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("combobox", { name: "使用配置" }));
    fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
    expect(startRuntimeLogin).not.toHaveBeenCalled();
    expect(await screen.findByText(/请在 Mac mini 上登录官方订阅/)).toBeTruthy();
  });

  it("polls pending browser login until succeeded and automatically continues switching", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pollCount = 0;
      const startRuntimeLogin = vi.fn(async () => ({
        session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
      }));
      const runtimeLoginStatus = vi.fn(async () => {
        pollCount += 1;
        if (pollCount < 2) {
          return { session: { provider: "claude" as const, state: "pending" as const, id: "s1" } };
        }
        return {
          session: { provider: "claude" as const, state: "succeeded" as const, id: "s1" },
          profiles: {
            provider: "claude" as const,
            hiveDefault: "cli",
            official: {
              active: false,
              login: "yes" as const,
              loginCommand: "claude auth login",
              leftover: [],
            },
            profiles: [],
            unsaved: false,
            ccSwitch: null,
          },
        };
      });
      const local = {
        mcpServers: async () => listed,
        updateSettings: vi.fn(async () => agent),
        act: async () => undefined,
        canManage: true,
        mode: "local" as const,
        logs: async () => [],
        remove: async () => undefined,
        rename: async (_id: string, name: string) => ({ ...agent, name }),
        models: async () => modelList,
        runtimeProfiles: async () => ({
          profiles: {
            provider: "claude",
            hiveDefault: "cli",
            official: {
              active: false,
              login: "no",
              loginCommand: "claude auth login",
              leftover: [],
            },
            profiles: [],
            unsaved: false,
            ccSwitch: null,
          },
        }),
        startRuntimeLogin,
        runtimeLoginStatus,
        cancelRuntimeLogin: vi.fn(),
        openRuntimeLogin: vi.fn(),
      } as unknown as React.ComponentProps<typeof AgentSettingsDialog>["local"];
      render(
        <AgentSettingsDialog
          agent={{ ...agent, profileId: "cli", resolvedProfileId: "cli" }}
          local={local}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByRole("combobox", { name: "使用配置" }));
      fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
      expect(await screen.findByText("等你在浏览器里登录…")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
      });
      await screen.findByRole("alertdialog", { name: /切换到「官方订阅」/ });
      fireEvent.click(screen.getByRole("button", { name: "切换配置" }));
      await waitFor(() =>
        expect(local.updateSettings).toHaveBeenCalledWith(agent.id, { profileId: "official" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps terminal login polling after 3 minutes and avoids duplicate confirmation dialogs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let signedIn = false;
      const runtimeProfiles = vi.fn(async () => ({
        profiles: {
          provider: "claude" as const,
          hiveDefault: "cli",
          official: {
            active: false,
            login: (signedIn ? "yes" : "no") as "yes" | "no",
            loginCommand: "claude auth login",
            leftover: [],
          },
          profiles: [],
          unsaved: false,
          ccSwitch: null,
        },
      }));
      const openRuntimeLogin = vi.fn(async () => undefined);
      const local = {
        mcpServers: async () => listed,
        updateSettings: vi.fn(async () => agent),
        act: async () => undefined,
        canManage: true,
        mode: "local" as const,
        logs: async () => [],
        remove: async () => undefined,
        rename: async (_id: string, name: string) => ({ ...agent, name }),
        models: async () => modelList,
        runtimeProfiles,
        startRuntimeLogin: vi.fn(async () => ({
          session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
        })),
        runtimeLoginStatus: vi.fn(async () => ({
          session: { provider: "claude" as const, state: "pending" as const, id: "s1" },
        })),
        cancelRuntimeLogin: vi.fn(async () => ({
          session: { provider: "claude" as const, state: "cancelled" as const, id: "s1" },
        })),
        openRuntimeLogin,
      } as unknown as React.ComponentProps<typeof AgentSettingsDialog>["local"];
      render(
        <AgentSettingsDialog
          agent={{ ...agent, profileId: "cli", resolvedProfileId: "cli" }}
          local={local}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByRole("combobox", { name: "使用配置" }));
      fireEvent.click(await screen.findByRole("option", { name: /官方订阅/ }));
      expect(await screen.findByText("等你在浏览器里登录…")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "在终端登录" }));
      expect(await screen.findByText(/已打开终端/)).toBeTruthy();

      // 超过 3 分钟后自动停止轮询，提示手动点「检查登录状态」
      await act(async () => {
        await vi.advanceTimersByTimeAsync(182_000);
      });
      expect(await screen.findByText(/自动检测已暂停/)).toBeTruthy();
      const countAfterStop = runtimeProfiles.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(runtimeProfiles.mock.calls.length).toBe(countAfterStop);

      // 连续点两次「检查登录状态」且都识别成功：只弹一次确认框、只调用一次 updateSettings
      signedIn = true;
      const checkBtn = screen.getByRole("button", { name: "检查登录状态" });
      fireEvent.click(checkBtn);
      fireEvent.click(checkBtn);
      const dialogs = await screen.findAllByRole("alertdialog", { name: /切换到「官方订阅」/ });
      expect(dialogs).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "切换配置" }));
      await waitFor(() => expect(local.updateSettings).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("picks an avatar from the popover next to the name, shows what auto would use, and rolls back a failed save", async () => {
    const user = userEvent.setup();
    const glm = {
      ...agent,
      provider: "omp",
      name: "GLM",
      model: "zhipu-coding-plan/glm-5.4",
    } as LocalAgent;
    const updateSettings = vi.fn(async (_id: string, settings: Partial<LocalAgent>) => ({
      ...glm,
      ...settings,
    }));
    const local = {
      mcpServers: async () => listed,
      updateSettings,
      act: async () => undefined,
      canManage: true,
      logs: async () => [],
      remove: async () => undefined,
      rename: async (_id: string, name: string) => ({ ...glm, name }),
      models: async () => modelList,
    };
    const onClose = vi.fn();
    render(<AgentSettingsDialog agent={glm} local={local} onClose={onClose} />);
    // 头像按钮在名字输入框左边，和它同一行；原来平铺的整块网格没了
    const trigger = screen.getByRole("button", { name: t("更换头像") });
    const nameInput = screen.getByRole("textbox", { name: t("名字") });
    expect(trigger.parentElement).toBe(nameInput.parentElement);
    expect(trigger.nextElementSibling).toBe(nameInput);
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: t("头像") })).toBeNull();
    // 自动：omp 上跑的是智谱的模型，按钮里显示智谱图标
    expect(trigger.querySelector("[data-logo]")?.getAttribute("data-logo")).toBe("zhipu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await user.click(trigger);
    let grid = screen.getByRole("listbox", { name: t("头像") });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const options = within(grid).getAllByRole("option");
    // 自动 + 14 个运行时（含内置的 Bee、用户自己装的 pi、Qoder、CodeBuddy、Kiro）+ 9 个厂商
    expect(options).toHaveLength(24);
    expect(within(grid).getByRole("option", { name: "Qoder" })).toBeTruthy();
    const auto = within(grid).getByRole("option", { name: t("自动") });
    expect(options[0]).toBe(auto);
    expect(auto.getAttribute("aria-selected")).toBe("true");
    expect(auto.querySelector(".agent-avatar-check")).toBeTruthy();
    // 焦点落在选中的那格，只有它能 Tab 到
    expect(document.activeElement).toBe(auto);
    expect(options.filter((option) => option.tabIndex === 0)).toEqual([auto]);
    expect(auto.querySelector("[data-logo]")?.getAttribute("data-logo")).toBe("zhipu");

    // 选中后浮层立刻关掉、焦点回到按钮，马上保存，所有人立即看到
    await user.click(within(grid).getByRole("option", { name: "Kimi" }));
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith(glm.id, { avatar: "kimi" }));
    expect(trigger.querySelector("[data-logo]")?.getAttribute("data-logo")).toBe("kimi");
    expect(await screen.findByText(/所有人立即看到新头像/)).toBeTruthy();

    // 再打开：选中标记在 Kimi 上
    await user.click(trigger);
    grid = screen.getByRole("listbox", { name: t("头像") });
    const kimi = within(grid).getByRole("option", { name: "Kimi" });
    expect(kimi.getAttribute("aria-selected")).toBe("true");
    expect(
      within(grid)
        .getByRole("option", { name: t("自动") })
        .getAttribute("aria-selected"),
    ).toBe("false");
    expect(document.activeElement).toBe(kimi);

    // Esc 只收起浮层，不关设置弹窗，焦点回到按钮
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // 点浮层外面也收起；再点一次按钮也收起
    await user.click(trigger);
    expect(screen.getByRole("listbox", { name: t("头像") })).toBeTruthy();
    await user.click(nameInput);
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();
    await user.click(trigger);
    await user.click(trigger);
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();

    // 保存失败：退回上一次存好的
    updateSettings.mockRejectedValueOnce(new Error("网络断了"));
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "DeepSeek" }));
    expect(await screen.findByText(/保存失败：网络断了/)).toBeTruthy();
    await waitFor(() =>
      expect(trigger.querySelector("[data-logo]")?.getAttribute("data-logo")).toBe("kimi"),
    );

    // 键盘选回自动存 null：回车打开，Home 到第一格，回车选中
    trigger.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Home}{Enter}");
    await waitFor(() => expect(updateSettings).toHaveBeenLastCalledWith(glm.id, { avatar: null }));
    expect(screen.queryByRole("listbox", { name: t("头像") })).toBeNull();
  });

  it("shows the current avatar but can't open the picker on a device without manage rights", () => {
    render(
      <AgentSettingsDialog
        agent={{ ...agent, avatar: "codex" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: vi.fn(),
          act: async () => undefined,
          canManage: false,
          logs: async () => [],
          remove: async () => undefined,
          rename: vi.fn(),
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const trigger = screen.getByRole("button", { name: t("更换头像") }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.querySelector("[data-logo]")?.getAttribute("data-logo")).toBe("codex");
  });

  it.each<Locale>(["zh-CN", "en"])(
    "keeps grouped fields and header controls labelled and keyboard usable in %s",
    async (locale) => {
      setLocalePreference(locale);
      const user = userEvent.setup();
      const updateSettings = vi.fn(async (_id: string, settings: Partial<LocalAgent>) => ({
        ...agent,
        ...settings,
      }));
      render(
        <AgentSettingsDialog
          agent={agent}
          local={{
            mcpServers: async () => listed,
            updateSettings,
            rename: async (_id: string, name: string) => ({ ...agent, name }),
            act: async () => undefined,
            canManage: true,
            logs: async () => [],
            remove: async () => undefined,
            models: async () => ({ ...modelList, efforts: ["low", "high"] }),
          }}
          onClose={() => undefined}
        />,
      );
      const dialog = screen.getByRole("dialog", {
        name: t("{0} 的设置", { 0: agent.name }),
      });
      const header = dialog.querySelector("header")!;
      expect(within(header).getByText(new RegExp(t("运行中")))).toBeTruthy();
      for (const name of [t("重启"), t("立即重启"), t("下线"), t("日志")]) {
        expect(within(header).getByRole("button", { name })).toBeTruthy();
      }

      const model = await screen.findByRole("combobox", { name: t("模型") });
      const effort = await screen.findByRole("combobox", { name: t("思考强度") });
      expect(model.closest(".agent-settings-fields")).toBe(
        effort.closest(".agent-settings-fields"),
      );
      const window = screen.getByRole("combobox", { name: t("自动压缩") });
      const cache = screen.getByRole("combobox", { name: t("缓存时长") });
      expect(window.closest(".agent-settings-fields")).toBe(
        cache.closest(".agent-settings-fields"),
      );

      effort.focus();
      await user.keyboard("{Enter}{End}{Enter}");
      await waitFor(() =>
        expect(updateSettings).toHaveBeenCalledWith(agent.id, {
          effort: "high",
          expectedModel: null,
          expectedEffort: null,
        }),
      );
      const steer = screen.getByRole("checkbox", { name: new RegExp(t("人发的消息自动引导")) });
      steer.focus();
      await user.keyboard(" ");
      await waitFor(() =>
        expect(updateSettings).toHaveBeenCalledWith(agent.id, { autoSteer: true }),
      );
      const mcp = await screen.findByRole("checkbox", { name: /chrome-devtools/ });
      expect(mcp.closest("label")?.textContent).toContain(t("全局"));
      expect(mcp.closest("label")?.textContent).toContain("token");
      mcp.focus();
      await user.keyboard(" ");
      await waitFor(() =>
        expect(updateSettings).toHaveBeenCalledWith(agent.id, {
          mcpDisabled: ["chrome-devtools"],
        }),
      );
    },
  );

  it("拉一次模型和 MCP，父组件重渲染换了新 local 也不重拉（issue #24：每拉一次 Server 都起一个 CLI 子进程）", async () => {
    const mcpServers = vi.fn(async () => listed);
    const models = vi.fn(async () => modelList);
    // 和 App 里一样：每次渲染都是新的 local 对象
    const freshLocal = () => ({
      mcpServers,
      updateSettings: async () => agent,
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      act: async () => undefined,
      canManage: true,
      logs: async () => [],
      remove: async () => undefined,
      models,
    });
    const view = render(
      <AgentSettingsDialog agent={agent} local={freshLocal()} onClose={() => undefined} />,
    );
    await waitFor(() => expect(mcpServers).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 5; i += 1) {
      view.rerender(
        <AgentSettingsDialog agent={agent} local={freshLocal()} onClose={() => undefined} />,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 先列一次、再估算一次；模型只拉一次
    expect(mcpServers.mock.calls).toEqual([
      [agent.id, false],
      [agent.id, true],
    ]);
    expect(models).toHaveBeenCalledTimes(1);
  });

  it("preserves the shared MCP checklist's full description and labels outside the dialog", () => {
    const onToggle = vi.fn();
    render(
      <McpChecklist
        data={listed}
        failed={false}
        disabled={new Set()}
        measuring={false}
        busy={false}
        onToggle={onToggle}
      />,
    );
    const checkbox = screen.getByRole("checkbox", { name: /rea/ });
    expect(checkbox.closest("label")?.textContent).toContain(
      "全局 · stdio · 207 个工具 · 约 35 万 token",
    );
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledWith("rea");
    expect(screen.getByRole("checkbox", { name: /figma.*插件提供，不能在这里开关/ })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /figma/ }).closest("label")?.textContent).toContain(
      "插件 · http · 插件提供，不能在这里开关",
    );
  });

  it("lists MCP sizes, estimates the start cost and saves an unchecked server right away", async () => {
    const mcpServers = vi.fn(async () => listed);
    const updateSettings = vi.fn(async (_id: string, settings: { mcpDisabled: string[] }) => ({
      ...agent,
      mcpDisabled: settings.mcpDisabled,
    }));
    const act = vi.fn(async () => undefined);
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("207 个工具 · 约 35 万 token")).toBeTruthy();
    // figma 来自插件，不能在这里开关；估算只能在它也有大小时给出
    expect((screen.getByRole("checkbox", { name: /figma/ }) as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(screen.queryByText(/每个新会话开局约/)).toBeNull();

    // 整个弹窗不再有「保存」按钮：勾了就存
    expect(screen.queryByRole("button", { name: /保存/ })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /rea/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(agent.id, { mcpDisabled: ["rea"] }),
    );
    expect(act).not.toHaveBeenCalled();
    expect(await screen.findByText(/^已保存。从下一次回复开始生效/)).toBeTruthy();
  });

  it("only lists MCP when it can't manage this computer: no measuring, no changes", async () => {
    const mcpServers = vi.fn(async () => ({ ...listed, servers: listed.servers.slice(0, 2) }));
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers,
          updateSettings: async (_id, settings) => ({ ...agent, ...settings }),
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: false,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(mcpServers).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/申请管理/)).toBeNull();
    // 测量会在 Server 所在电脑上起进程，管不了这台电脑时不发
    await screen.findAllByRole("checkbox");
    expect(mcpServers).toHaveBeenCalledWith(agent.id, false);
    for (const box of screen.getAllByRole("checkbox")) {
      expect((box as HTMLInputElement).disabled).toBe(true);
    }
    for (const box of screen.getAllByRole("combobox")) {
      expect((box as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("saves but leaves the restart to the person when the running process predates the settings file", async () => {
    const act = vi.fn(async () => undefined);
    render(
      <AgentSettingsDialog
        agent={{ ...agent, settingsPendingRestart: true }}
        local={{
          mcpServers: async () => ({ ...listed, servers: listed.servers.slice(0, 2) }),
          updateSettings: async (_id, settings) => ({ ...agent, ...settings }),
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(/每个新会话开局约 40 万 token/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /rea/ }));
    expect(screen.getByText(/每个新会话开局约 5.2 万 token/)).toBeTruthy();
    // 重启会打断正在执行的任务：只存，提示人点「重启」
    expect(await screen.findByText("已保存。点上面的「重启」后生效。")).toBeTruthy();
    expect(act).not.toHaveBeenCalled();
  });

  it("picks the model from the runtime's list, accepts a typed one and goes back to the default", async () => {
    const models = vi.fn(async () => modelList);
    const updateSettings = vi.fn(async (_id: string, settings: { model?: string | null }) => ({
      ...agent,
      model: settings.model ?? null,
    }));
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models,
        }}
        onClose={() => undefined}
      />,
    );
    const picker = await screen.findByRole("combobox", { name: "模型" });
    await waitFor(() => expect(picker.textContent).toContain("运行时默认"));

    fireEvent.click(picker);
    // 运行时默认那一项写明现在实际是哪个模型
    expect(screen.getByRole("option", { name: /运行时默认.*现在是 GPT A/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /^gpt-b/ }));
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith(agent.id, { model: "gpt-b" }));
    expect(await screen.findByText(/^已保存。从下一次回复开始生效/)).toBeTruthy();

    // 手填：打字时不存，按回车才存；离开输入框时同样的值不再发一次
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^手动输入/ }));
    const typed = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(typed, { target: { value: " my/custom-model " } });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(typed, { key: "Enter" });
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { model: "my/custom-model" }),
    );
    await waitFor(() => expect((typed as HTMLInputElement).value).toBe("my/custom-model"));
    fireEvent.blur(typed);
    await screen.findByText(/^已保存。/);
    expect(updateSettings).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^运行时默认/ }));
    await waitFor(() => expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { model: null }));

    // 刷新：让 Server 重新拉一次
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(models).toHaveBeenLastCalledWith(agent.id, true));
  });

  it("picks a reasoning effort that follows the chosen model and saves it with the model", async () => {
    const codexModels: LocalAgentModelsResponse = {
      source: "runtime",
      models: [
        { id: "gpt-a", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" },
        { id: "gpt-b", efforts: ["xhigh"], defaultEffort: "xhigh" },
      ],
      efforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
      // ~/.codex/config.toml 没设 model_reasoning_effort：跟随 CLI 就是模型的默认档
      cliEffort: { layers: [], fallback: "model" },
    };
    const updateSettings = vi.fn(
      async (_id: string, settings: { model?: string | null; effort?: string | null }) => {
        current = { ...current, ...settings };
        return current;
      },
    );
    let current: LocalAgent = { ...agent, provider: "codex" };
    render(
      <AgentSettingsDialog
        agent={{ ...agent, provider: "codex" }}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => codexModels,
        }}
        onClose={() => undefined}
      />,
    );
    const effort = await screen.findByRole("combobox", { name: "思考强度" });
    // 不指定时直接写出 CLI 会用哪一档
    expect(effort.textContent).toBe("高 · high（跟随 CLI）");
    fireEvent.click(effort);
    // 运行时默认模型 gpt-a 只有 low、high 两档，并写明默认档
    expect(
      screen.getByRole("option", {
        name: /跟随 CLI：现在是 高 · high.*配置里没设，用 gpt-a 的默认档/,
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("option", { name: /xhigh/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /^低 · low/ }));
    // 只发改了的那一项：审计只记「思考强度」这一笔
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "low",
        expectedModel: null,
        expectedEffort: null,
        expectedDefaultModel: null,
      }),
    );

    // 换到 gpt-b：low 它不支持，跟着换成它支持的档，和模型一起存，不留跑不起来的组合
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /^gpt-b/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: "gpt-b",
        effort: "xhigh",
        expectedModel: null,
        expectedEffort: "low",
      }),
    );
    expect(screen.queryByText(/当前模型不支持/)).toBeNull();
    expect(screen.getByRole("combobox", { name: "思考强度" }).textContent).toContain("xhigh");
  });

  const codexMember: LocalAgent = { ...agent, provider: "codex", model: "astra", effort: "ultra" };
  const codexList: LocalAgentModelsResponse = {
    source: "runtime",
    models: [
      { id: "astra", isDefault: true, efforts: ["high", "ultra", "persistent"] },
      { id: "gpt-5.5", efforts: ["high", "xhigh"] },
    ],
    efforts: ["high", "xhigh", "ultra", "persistent"],
  };

  async function openCodexSettings(
    member = codexMember,
    list = codexList,
    refreshAgent?: () => Promise<LocalAgent | undefined>,
  ) {
    let current = member;
    const models = vi.fn<() => Promise<LocalAgentModelsResponse>>().mockResolvedValue(list);
    const updateSettings = vi.fn(async (_id: string, settings: Partial<LocalAgent>) => {
      current = { ...current, ...settings };
      return current;
    });
    const delaySave = () => {
      let finish!: (agent: LocalAgent) => void;
      let reject!: (error: Error) => void;
      updateSettings.mockReturnValueOnce(
        new Promise((resolve, fail) => {
          finish = resolve;
          reject = fail;
        }),
      );
      return { finish, reject };
    };
    const view = () => (
      <AgentSettingsDialog
        agent={current}
        local={{
          mcpServers: async () => listed,
          ...(refreshAgent && { refreshAgent }),
          updateSettings,
          rename: vi.fn(),
          act: vi.fn(),
          canManage: true,
          logs: vi.fn(),
          remove: vi.fn(),
          models,
        }}
        onClose={vi.fn()}
      />
    );
    const { rerender } = render(view());
    const field = (name: string) => screen.getByRole("combobox", { name });
    const select = (name: string, option: RegExp) => {
      fireEvent.click(field(name));
      fireEvent.click(screen.getByRole("option", { name: option }));
    };
    const snapshot = (model: string, effort: string, profileRevision?: string) => {
      current = { ...current, model, effort, profileRevision };
      rerender(view());
    };
    const refresh = async () => {
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() => expect(field("模型")).toHaveProperty("disabled", false));
    };
    await waitFor(() => expect(field("模型")).toHaveProperty("disabled", false));
    return { field, select, models, updateSettings, snapshot, refresh, delaySave };
  }

  it.each(["astra", null])(
    "guards the configured CLI default when the member has no model (%s)",
    async (defaultModel) => {
      const { models, updateSettings, refresh, select, field } = await openCodexSettings(
        { ...codexMember, model: null, effort: null },
        {
          ...codexList,
          cliEffort: { layers: [], fallback: "model", defaultModel: defaultModel ?? undefined },
        },
      );
      const conflict = new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {});
      updateSettings.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
      for (let attempt = 1; attempt <= 2; attempt++) {
        select("思考强度", /persistent/);
        await screen.findByText(/成员的模型或思考强度已变更/);
        expect(updateSettings).toHaveBeenNthCalledWith(attempt, agent.id, {
          effort: "persistent",
          expectedModel: null,
          expectedEffort: null,
          expectedDefaultModel: defaultModel,
        });
        expect(field("思考强度").textContent).not.toContain("persistent");
      }
      models.mockResolvedValueOnce({
        ...codexList,
        cliEffort: { layers: [], fallback: "model", defaultModel: "gpt-5.5" },
      });
      await refresh();
      fireEvent.click(field("思考强度"));
      expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /xhigh/ }));
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "xhigh",
        expectedModel: null,
        expectedEffort: null,
        expectedDefaultModel: "gpt-5.5",
      });
    },
  );

  it("keeps an unset CLI model distinct from isDefault through an offline refresh and recovery", async () => {
    const { refresh, select, models, updateSettings } = await openCodexSettings(
      { ...codexMember, model: null, effort: null },
      { ...codexList, cliEffort: { layers: [], fallback: "model" } },
    );
    models.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
      ...codexList,
      cliEffort: { layers: [], fallback: "model", defaultModel: "gpt-5.5" },
    });
    await refresh();
    select("思考强度", /persistent/);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      effort: "persistent",
      expectedModel: null,
      expectedEffort: null,
      expectedDefaultModel: null,
    });
    await screen.findByText(/^已保存。从下一次回复开始生效/);
    await refresh();
    select("思考强度", /xhigh/);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      effort: "xhigh",
      expectedModel: null,
      expectedEffort: "persistent",
      expectedDefaultModel: "gpt-5.5",
    });
  });

  it("guards the previous effort when a local model switch automatically lowers it", async () => {
    const { select, updateSettings, field } = await openCodexSettings();
    updateSettings.mockRejectedValueOnce(
      new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
    );
    select("模型", /^gpt-5.5/);
    await screen.findByText(/成员的模型或思考强度已变更/);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: "xhigh",
      expectedModel: "astra",
      expectedEffort: "ultra",
    });
    expect(field("模型").textContent).toContain("astra");
    expect(field("思考强度").textContent).toContain("Ultra");
  });

  it.each(["revert", "effort", "clear"])(
    "discards model writes queued before a conflict and allows a new edit (%s)",
    async (queued) => {
      const refreshAgent = vi.fn(async () => ({ ...codexMember, effort: "high" }));
      const { select, delaySave, field, updateSettings } = await openCodexSettings(
        codexMember,
        {
          ...codexList,
          models: [
            { id: "astra", isDefault: true, efforts: codexList.efforts },
            { id: "gpt-5.5", efforts: ["high", "xhigh"] },
          ],
        },
        refreshAgent,
      );
      const { reject } = delaySave();
      select("模型", /^gpt-5.5/);
      select("模型", /^astra/);
      expect(field("思考强度").textContent).toContain("xhigh");
      if (queued === "effort") select("思考强度", /persistent/);
      if (queued === "clear") select("思考强度", /跟随 CLI/);
      await act(async () =>
        reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {})),
      );
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(refreshAgent).toHaveBeenCalledTimes(1);
      expect(field("模型").textContent).toContain("astra");
      expect(field("思考强度").textContent).toContain(" · high");
      expect(screen.getByText(/成员的模型或思考强度已变更/)).toBeTruthy();
      select("模型", /^gpt-5.5/);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: "gpt-5.5",
        expectedEffort: "high",
        expectedModel: "astra",
      });
      await screen.findByText(/^已保存。从下一次回复开始生效/);
    },
  );

  it.each(["astra", "gpt-5.5"])(
    "does not clear another window’s effort for %s after a conflict and failed reread",
    async (model) => {
      const refreshAgent = vi.fn(async () => ({ ...codexMember, model, effort: "high" }));
      refreshAgent.mockRejectedValueOnce(new Error("offline"));
      const { select, field, updateSettings, refresh, delaySave } = await openCodexSettings(
        codexMember,
        codexList,
        refreshAgent,
      );
      const { reject } = delaySave();
      select("模型", /^gpt-5.5/);
      select("模型", /^astra/);
      await act(async () =>
        reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {})),
      );
      if (!field("思考强度").hasAttribute("disabled")) select("思考强度", /跟随 CLI/);
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(field("思考强度")).toHaveProperty("disabled", true);
      expect(field("模型")).toHaveProperty("disabled", true);
      expect(screen.getByText(/暂时无法确认成员当前的模型/)).toBeTruthy();
      await refresh();
      expect(refreshAgent).toHaveBeenCalledTimes(2);
      expect(field("模型").textContent).toContain(model);
      expect(field("思考强度").textContent).toContain(" · high");
      expect(screen.queryByText(/暂时无法确认成员当前的模型/)).toBeNull();
      select("思考强度", /跟随 CLI/);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: null,
        expectedModel: model,
        expectedEffort: "high",
      });
    },
  );

  it.each(["follow", "persistent", "fallback"])(
    "checks both member fields before a standalone effort change (%s)",
    async (choice) => {
      const { select, field, models, refresh, updateSettings } = await openCodexSettings();
      if (choice === "fallback") {
        models.mockResolvedValueOnce({ ...codexList, configurationChanged: true });
        await refresh();
        expect(field("思考强度")).toHaveProperty("disabled", true);
        fireEvent.click(screen.getByRole("button", { name: "跟随 CLI" }));
      } else select("思考强度", choice === "persistent" ? /persistent/ : /跟随 CLI/);
      expect(updateSettings).toHaveBeenCalledWith(agent.id, {
        effort: choice === "persistent" ? "persistent" : null,
        expectedModel: "astra",
        expectedEffort: "ultra",
      });
    },
  );

  it.each(["conflict", "late success"])(
    "requires a new snapshot when rereading fails after %s and restores on poll",
    async (result) => {
      const refreshAgent = vi.fn(async () => {
        throw new Error("offline");
      });
      const { field, snapshot, select, delaySave, updateSettings } = await openCodexSettings(
        codexMember,
        codexList,
        refreshAgent,
      );
      const { finish, reject } = delaySave();
      select("模型", /^gpt-5.5/);
      snapshot("astra", "ultra");
      await act(async () => {
        if (result === "conflict")
          reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {}));
        else finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" });
      });
      expect(field("模型")).toHaveProperty("disabled", true);
      expect(field("思考强度")).toHaveProperty("disabled", true);
      expect(screen.getByText(/暂时无法确认成员当前的模型/)).toBeTruthy();
      expect(screen.queryByText(/^已保存。从下一次回复开始生效/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() => expect(refreshAgent).toHaveBeenCalledTimes(2));
      expect(field("思考强度")).toHaveProperty("disabled", true);
      snapshot("gpt-5.5", "xhigh");
      expect(field("模型")).toHaveProperty("disabled", false);
      expect(field("思考强度").textContent).toContain("xhigh");
      expect(screen.queryByText(/暂时无法确认成员当前的模型/)).toBeNull();
      select("思考强度", / · high/);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "high",
        expectedModel: "gpt-5.5",
        expectedEffort: "xhigh",
      });
    },
  );

  it.each(["模型", "思考强度"])(
    "closes an open %s menu until a new poll arrives and ignores a late manual refresh",
    async (name) => {
      let complete!: (value: LocalAgent) => void;
      const late = new Promise<LocalAgent>((resolve) => {
        complete = resolve;
      });
      const refreshAgent = vi.fn(async () => late).mockRejectedValueOnce(new Error("offline"));
      const { field, snapshot, select, delaySave, updateSettings } = await openCodexSettings(
        codexMember,
        codexList,
        refreshAgent,
      );
      const { reject } = delaySave();
      select("模型", /^gpt-5.5/);
      fireEvent.click(field(name));
      expect(screen.getByRole("listbox")).toBeTruthy();
      await act(async () =>
        reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {})),
      );
      expect(screen.queryByRole("listbox")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      expect(refreshAgent).toHaveBeenCalledTimes(2);
      snapshot("gpt-5.5", "high");
      await act(async () => complete(codexMember));
      expect(field("模型").textContent).toContain("gpt-5.5");
      expect(field("思考强度").textContent).toContain(" · high");
      expect(field("思考强度")).toHaveProperty("disabled", false);
      expect(updateSettings).toHaveBeenCalledTimes(1);
    },
  );

  it("discards an unfinished model edit when a failed conflict reread closes the editor", async () => {
    const { select, delaySave, field, updateSettings, snapshot } = await openCodexSettings(
      codexMember,
      codexList,
      async () => {
        throw new Error("offline");
      },
    );
    const { reject } = delaySave();
    select("模型", /^gpt-5.5/);
    select("模型", /^手动输入/);
    fireEvent.change(screen.getByRole("textbox", { name: "模型名" }), {
      target: { value: "unfinished" },
    });
    await act(async () =>
      reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {})),
    );
    expect(field("模型")).toHaveProperty("disabled", true);
    snapshot("gpt-5.5", "high");
    expect(screen.queryByRole("textbox", { name: "模型名" })).toBeNull();
    expect(field("模型").textContent).toContain("gpt-5.5");
    select("思考强度", /跟随 CLI/);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      effort: null,
      expectedModel: "gpt-5.5",
      expectedEffort: "high",
    });
  });

  it("stops the queued downgrade even if the conflict reread failed", async () => {
    const { select, delaySave, field, updateSettings, snapshot } = await openCodexSettings(
      codexMember,
      codexList,
      async () => {
        throw new Error("offline");
      },
    );
    const { reject } = delaySave();
    select("模型", /^gpt-5.5/);
    select("模型", /^astra/);
    await act(async () =>
      reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {})),
    );
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(field("思考强度").textContent).toContain("Ultra");
    snapshot("astra", "high");
    expect(field("思考强度").textContent).toContain(" · high");
  });

  it.each(["offline", "rejected"])(
    "keeps a failed model write from sending its queued effort, without affecting other fields (%s)",
    async (mode) => {
      const { select, delaySave, field, updateSettings } = await openCodexSettings();
      const { reject } = delaySave();
      select("模型", /^gpt-5.5/);
      select("模型", /^astra/);
      fireEvent.click(screen.getByRole("checkbox", { name: /人发的消息自动引导/ }));
      await act(async () =>
        reject(
          mode === "offline"
            ? new Error("offline")
            : new LocalApiError("rejected", 400, "INVALID", {}),
        ),
      );
      expect(updateSettings).toHaveBeenCalledTimes(2);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { autoSteer: true });
      expect(screen.getByText(new RegExp("保存失败.*" + mode))).toBeTruthy();
      expect(field("思考强度").textContent).toContain("Ultra");
    },
  );

  it.each(["reverted", "offline", "superseded", "early poll"])(
    "checks an unchanged member poll against the late model receipt (%s)",
    async (mode) => {
      const updated = { ...codexMember, model: "gpt-5.5", effort: "xhigh" };
      const refreshAgent = vi.fn(async () => {
        if (mode === "offline") throw new Error("offline");
        if (mode === "superseded") return;
        return mode === "early poll" ? updated : codexMember;
      });
      const { select, field, snapshot, updateSettings, delaySave } = await openCodexSettings(
        codexMember,
        codexList,
        refreshAgent,
      );
      const { finish } = delaySave();
      select("模型", /^gpt-5.5/);
      select("思考强度", / · high/);
      snapshot("astra", "ultra");
      expect(field("思考强度").textContent).toContain(" · high");
      await act(async () => finish(updated));
      if (mode === "early poll") {
        expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
          effort: "high",
          expectedEffort: "xhigh",
          expectedModel: "gpt-5.5",
        });
      } else {
        expect(updateSettings).toHaveBeenCalledTimes(1);
        expect(field("模型").textContent).toContain("astra");
        expect(field("思考强度").textContent).toContain("Ultra");
        snapshot("astra", "ultra");
        expect(field("模型").textContent).toContain("astra");
      }
      expect(refreshAgent).toHaveBeenCalledTimes(1);
    },
  );

  it("reconciles a same-value poll after saving, even if it never observed the intermediate model", async () => {
    const { select, field, snapshot, delaySave } = await openCodexSettings();
    const { finish } = delaySave();
    select("模型", /^gpt-5.5/);
    await act(async () => finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" }));
    expect(field("模型").textContent).toContain("gpt-5.5");
    snapshot("astra", "ultra");
    expect(field("模型").textContent).toContain("astra");
    expect(field("思考强度").textContent).toContain("Ultra");
  });

  it.each(["conflict", "success"])(
    "ignores a stale reread if another snapshot arrived during reconciliation (%s)",
    async (mode) => {
      let release!: (value: LocalAgent) => void;
      const reread = new Promise<LocalAgent>((resolve) => {
        release = resolve;
      });
      const refreshAgent = vi.fn(() => reread);
      const { select, field, snapshot, delaySave, updateSettings } = await openCodexSettings(
        codexMember,
        codexList,
        refreshAgent,
      );
      const { finish, reject } = delaySave();
      select("模型", /^gpt-5.5/);
      snapshot("astra", "ultra");
      await act(async () => {
        if (mode === "conflict")
          reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {}));
        else finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" });
      });
      expect(refreshAgent).toHaveBeenCalledTimes(1);
      snapshot("astra", "high");
      select("模型", /^手动输入/);
      const input = screen.getByRole("textbox", { name: "模型名" });
      fireEvent.change(input, { target: { value: "custom" } });
      await act(async () => release(codexMember));
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(field("思考强度").textContent).toContain(" · high");
      expect(input).toHaveProperty("value", "custom");
      fireEvent.blur(input);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: "custom",
        effort: null,
        expectedModel: "astra",
        expectedEffort: "high",
      });
    },
  );

  it("guards both the original member settings and the configured target on return to the CLI default", async () => {
    const { select, updateSettings } = await openCodexSettings(codexMember, {
      ...codexList,
      cliEffort: { layers: [], fallback: "model", defaultModel: "gpt-5.5" },
    });
    select("模型", /^运行时默认/);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: null,
      effort: "xhigh",
      expectedModel: "astra",
      expectedEffort: "ultra",
      expectedDefaultModel: "gpt-5.5",
    });
  });

  it("keeps the default model check when a typed model is cleared during refresh", async () => {
    const { select, models, updateSettings } = await openCodexSettings(codexMember, {
      ...codexList,
      cliEffort: { layers: [], fallback: "model", defaultModel: "astra" },
    });
    let finish!: (result: LocalAgentModelsResponse) => void;
    models.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    select("模型", /^手动输入/);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await act(async () => finish(codexList));
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: null,
      expectedModel: "astra",
      expectedEffort: "ultra",
      expectedDefaultModel: "astra",
    });
  });

  it.each([
    ["success", false],
    ["success", true],
    ["failure", false],
    ["failure", true],
  ] as const)(
    "keeps a member restored to its original settings across a late %s (queued %s)",
    async (outcome, queued) => {
      const { select, snapshot, updateSettings, field, refresh, delaySave } =
        await openCodexSettings();
      const { finish, reject } = delaySave();
      select("模型", /^gpt-5.5/);
      if (queued) select("思考强度", / · high/);
      snapshot("gpt-5.5", "xhigh");
      snapshot("astra", "ultra");
      await act(async () => {
        if (outcome === "success") finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" });
        else reject(new Error("late failure"));
      });
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(field("模型").textContent).toContain("astra");
      expect(field("思考强度").textContent).toContain("Ultra");
      snapshot("astra", "ultra");
      await refresh();
      expect(field("模型").textContent).toContain("astra");
      select("思考强度", /persistent/);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "persistent",
        expectedModel: "astra",
        expectedEffort: "ultra",
      });
    },
  );

  it("keeps a manual draft while the saved member returns to its original settings", async () => {
    const { select, snapshot, updateSettings, delaySave } = await openCodexSettings();
    const { finish } = delaySave();
    select("模型", /^gpt-5.5/);
    snapshot("gpt-5.5", "xhigh");
    select("模型", /^手动输入/);
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "custom" } });
    snapshot("astra", "ultra");
    await act(async () => finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" }));
    expect(input).toHaveProperty("value", "custom");
    fireEvent.blur(input);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      model: "custom",
      effort: null,
      expectedModel: "astra",
      expectedEffort: "ultra",
    });
  });

  it("fits an inherited effort to a known local model after a name-only refresh", async () => {
    const { select, models, refresh, updateSettings } = await openCodexSettings();
    models.mockResolvedValueOnce({
      ...codexList,
      models: [{ id: "astra", isDefault: true }, { id: "gpt-5.5" }],
      error: "model/list timeout",
    });
    await refresh();
    select("模型", /^gpt-5.5/);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: "xhigh",
      expectedModel: "astra",
      expectedEffort: "ultra",
    });
  });

  const omittedModel = { ...codexList, models: codexList.models.slice(0, 1) };
  const omittedCurrent: LocalAgentModelsResponse = {
    ...codexList,
    models: [{ id: "gpt-5.5", isDefault: true, efforts: ["high", "xhigh"] }],
    cliEffort: { layers: [], fallback: "model", defaultModel: "gpt-5.5" },
  };

  it.each(
    ["blur", "enter"].flatMap((commit) => ["gpt-5.5", ""].map((model) => ({ commit, model }))),
  )(
    "commits the automatic model input for an omitted member after polling ($commit, $model)",
    async ({ commit, model }) => {
      const effort = commit === "blur" ? "ultra" : "persistent";
      const { field, snapshot, updateSettings } = await openCodexSettings(
        { ...codexMember, effort },
        omittedCurrent,
      );
      const input = screen.getByRole("textbox", { name: "模型名" });
      fireEvent.change(input, { target: { value: model } });
      snapshot("astra", effort);
      expect(screen.queryByRole("textbox", { name: "模型名" })).toBe(input);
      expect(input).toHaveProperty("value", model);
      expect(updateSettings).not.toHaveBeenCalled();
      if (commit === "enter") fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input);
      await screen.findByText(/^已保存。从下一次回复开始生效/);
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(updateSettings).toHaveBeenCalledWith(agent.id, {
        model: model || null,
        effort: "xhigh",
        expectedModel: "astra",
        expectedEffort: effort,
        ...(!model && { expectedDefaultModel: "gpt-5.5" }),
      });
      expect(field("模型").textContent).toContain(model || "运行时默认");
      expect(field("思考强度").textContent).toContain("xhigh");
    },
  );

  it("does not save an unchanged omitted model after matching a listed name mid-edit", async () => {
    const { field, updateSettings } = await openCodexSettings(codexMember, omittedCurrent);
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "gpt-5.5" } });
    fireEvent.change(input, { target: { value: "astra" } });
    fireEvent.blur(input);
    await waitFor(() => expect(input).toHaveProperty("value", "astra"));
    expect(updateSettings).not.toHaveBeenCalled();
    expect(field("思考强度").textContent).toContain("Ultra");
  });

  it("restores the automatic model input after a failed save and allows a retry", async () => {
    const { updateSettings, field } = await openCodexSettings(codexMember, omittedCurrent);
    updateSettings.mockRejectedValueOnce(new Error("offline"));
    const user = userEvent.setup();
    const input = () => screen.getByRole("textbox", { name: "模型名" });
    await user.clear(input());
    await user.type(input(), "gpt-5.5{Enter}");
    await screen.findByText(/保存失败：offline/);
    expect(input()).toHaveProperty("value", "astra");
    expect(field("思考强度").textContent).toContain("Ultra");
    await user.clear(input());
    await user.type(input(), "gpt-5.5");
    await user.tab();
    await screen.findByText(/^已保存。从下一次回复开始生效/);
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(field("思考强度").textContent).toContain("xhigh");
  });

  const namesOnly = {
    ...codexList,
    models: [{ id: "astra", isDefault: true }, { id: "gpt-5.5" }],
  };

  it.each(
    ["blur", "enter"].flatMap((commit) =>
      ["omitted", "names", "listed"].map((list) => ({ commit, list })),
    ),
  )(
    "fits or clears the carried effort when typing a model ($list, $commit)",
    async ({ commit, list }) => {
      const { select, field, updateSettings } = await openCodexSettings(
        codexMember,
        list === "omitted" ? omittedModel : list === "names" ? namesOnly : codexList,
      );
      select("模型", /^手动输入/);
      const input = screen.getByRole("textbox", { name: "模型名" });
      fireEvent.change(input, { target: { value: " gpt-5.5 " } });
      if (commit === "enter") fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input);
      await screen.findByText(/^已保存。从下一次回复开始生效/);
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(updateSettings).toHaveBeenCalledWith(agent.id, {
        model: "gpt-5.5",
        effort: list === "listed" ? "xhigh" : null,
        expectedModel: "astra",
        expectedEffort: "ultra",
      });
      expect(field("思考强度").textContent).not.toContain("Ultra");
      if (list === "listed") return;
      select("思考强度", / · high$/);
      await screen.findByText(/^已保存。从下一次回复开始生效/);
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "high",
        expectedModel: "gpt-5.5",
        expectedEffort: null,
      });
      fireEvent.blur(input);
      expect(updateSettings).toHaveBeenCalledTimes(2);
      expect(field("思考强度").textContent).toContain(" · high");
    },
  );

  it("does not reuse a restored member effort for an omitted model after a failed conflict reread", async () => {
    const restored = { ...codexMember, effort: "persistent" };
    const refreshAgent = vi.fn(async () => restored).mockRejectedValueOnce(new Error("offline"));
    const { select, models, refresh, updateSettings, field } = await openCodexSettings(
      codexMember,
      codexList,
      refreshAgent,
    );
    updateSettings.mockRejectedValueOnce(
      new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {}),
    );
    select("模型", /^gpt-5.5/);
    await screen.findByText(/暂时无法确认成员当前的模型/);
    models.mockResolvedValueOnce(omittedModel);
    await refresh();
    expect(field("思考强度").textContent).toContain("persistent");
    select("模型", /^手动输入/);
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "gpt-5.5" } });
    fireEvent.blur(input);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: null,
      expectedModel: "astra",
      expectedEffort: "persistent",
    });
  });

  it("rechecks an inherited level if the queued target disappeared during refresh", async () => {
    const { select, models, refresh, updateSettings, delaySave } = await openCodexSettings();
    const { finish } = delaySave();
    select("思考强度", /persistent/);
    select("模型", /^gpt-5.5/);
    models.mockResolvedValueOnce(omittedModel);
    await refresh();
    await act(async () => finish({ ...codexMember, effort: "persistent" }));
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: null,
      expectedModel: "astra",
      expectedEffort: "persistent",
    });
  });

  it("keeps an effort explicitly picked for a typed model while its first save is pending", async () => {
    const { select, field, updateSettings, delaySave } = await openCodexSettings(
      codexMember,
      omittedModel,
    );
    const { finish } = delaySave();
    select("模型", /^手动输入/);
    const input = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(input, { target: { value: "gpt-5.5" } });
    fireEvent.blur(input);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: null,
      expectedModel: "astra",
      expectedEffort: "ultra",
    });
    select("思考强度", / · high$/);
    fireEvent.blur(input);
    await act(async () => finish({ ...codexMember, model: "gpt-5.5", effort: null }));
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      effort: "high",
      expectedModel: "gpt-5.5",
      expectedEffort: null,
    });
    expect(field("思考强度").textContent).toContain(" · high");
  });

  it.each(["during", "after"])(
    "does not transfer the old effort to an omitted model typed %s a refresh",
    async (when) => {
      const { select, models, updateSettings } = await openCodexSettings(codexMember, omittedModel);
      let finish!: (result: LocalAgentModelsResponse) => void;
      models.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      select("模型", /^手动输入/);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      if (when === "after") await act(async () => finish(omittedModel));
      const input = screen.getByRole("textbox", { name: "模型名" });
      fireEvent.change(input, { target: { value: "gpt-5.5" } });
      fireEvent.blur(input);
      if (when === "during") await act(async () => finish(omittedModel));
      expect(updateSettings).toHaveBeenCalledWith(agent.id, {
        model: "gpt-5.5",
        effort: null,
        expectedModel: "astra",
        expectedEffort: "ultra",
      });
    },
  );

  it("keeps a known per-model runtime distinct from shared levels after a names-only refresh", async () => {
    const { select, models, refresh, updateSettings } = await openCodexSettings({
      ...codexMember,
      provider: "agy",
      effort: "high",
    });
    models.mockResolvedValueOnce(namesOnly);
    await refresh();
    select("模型", /^gpt-5.5/);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: "gpt-5.5",
      effort: null,
      expectedModel: "astra",
      expectedEffort: "high",
    });
  });

  it.each([null, "ultra"])(
    "guards a concurrent effort change even when the list has no levels at all (%s)",
    async (effort) => {
      const { select, updateSettings } = await openCodexSettings(
        { ...codexMember, effort },
        { ...namesOnly, efforts: [] },
      );
      select("模型", /^gpt-5.5/);
      expect(updateSettings).toHaveBeenCalledWith(agent.id, {
        model: "gpt-5.5",
        ...(effort && { effort: null }),
        expectedModel: "astra",
        expectedEffort: effort,
      });
    },
  );

  it("keeps the shared effort when the provider has no model-specific levels", async () => {
    const { select, updateSettings } = await openCodexSettings(
      { ...agent, provider: "claude", model: "first", effort: "high" },
      { ...modelList, efforts: ["low", "high"] },
    );
    select("模型", /^gpt-b/);
    expect(updateSettings).toHaveBeenCalledWith(agent.id, {
      model: "gpt-b",
      expectedModel: "first",
      expectedEffort: "high",
    });
  });

  it("does not carry a saved effort into an unverified local model", async () => {
    const { select, models, refresh, updateSettings, field } = await openCodexSettings();
    models.mockResolvedValueOnce({
      ...codexList,
      models: [{ id: "astra", isDefault: true }, { id: "new-model" }],
      error: "model/list timeout",
    });
    await refresh();
    select("模型", /^new-model/);
    expect(updateSettings).not.toHaveBeenCalled();
    await screen.findByText(/保存失败.*请刷新模型列表/);
    expect(field("模型").textContent).toContain("astra");
  });

  it("does not borrow another profile's effort list when only model names are available", async () => {
    const { field, select, models, snapshot, updateSettings } = await openCodexSettings();
    models.mockResolvedValueOnce({
      ...codexList,
      models: [{ id: "astra", isDefault: true }, { id: "gpt-5.5" }],
      error: "model/list timeout",
    });
    snapshot("astra", "ultra", "gateway.v2");
    await waitFor(() => expect(field("模型")).toHaveProperty("disabled", false));
    expect(models).toHaveBeenCalledTimes(2);
    expect(field("思考强度")).toHaveProperty("disabled", true);
    select("模型", /^gpt-5.5/);
    expect(updateSettings).not.toHaveBeenCalled();
    await screen.findByText(/保存失败.*请刷新模型列表/);
  });

  it("blocks an inherited effort on configuration churn, but still lets the user clear it", async () => {
    const { select, models, refresh, updateSettings } = await openCodexSettings();
    models.mockResolvedValueOnce({
      source: "preset",
      models: [],
      efforts: [],
      configurationChanged: true,
      error: "changed",
    });
    await refresh();
    select("模型", /^运行时默认/);
    expect(updateSettings).not.toHaveBeenCalled();
    await screen.findByText(/保存失败.*请刷新模型列表/);
    fireEvent.click(screen.getByRole("button", { name: "跟随 CLI" }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: null,
        expectedModel: "astra",
        expectedEffort: "ultra",
      }),
    );
    select("模型", /^运行时默认/);
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: null,
        expectedEffort: null,
        expectedModel: "astra",
      }),
    );
  });

  it("uses the latest member model and effort after another window updates them", async () => {
    const { snapshot, refresh, field, updateSettings, select } = await openCodexSettings();
    snapshot("gpt-5.5", "xhigh");
    await refresh();
    expect(field("模型").textContent).toContain("gpt-5.5");
    expect(field("思考强度").textContent).toContain("xhigh");
    fireEvent.click(field("思考强度"));
    expect(screen.queryByRole("option", { name: /persistent/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: / · high/ }));
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      effort: "high",
      expectedModel: "gpt-5.5",
      expectedEffort: "xhigh",
    });
    await screen.findByText(/^已保存。从下一次回复开始生效/);
    select("模型", /^astra/);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      model: "astra",
      expectedEffort: "high",
      expectedModel: "gpt-5.5",
    });
  });

  it.each(["conflict", "late success"])(
    "uses the latest member snapshot on an effort save (%s)",
    async (result) => {
      const { select, field, snapshot, delaySave } = await openCodexSettings();
      const { finish, reject } = delaySave();
      select("思考强度", /persistent/);
      snapshot("gpt-5.5", "xhigh");
      if (result === "conflict") {
        reject(new LocalApiError("conflict", 409, "LOCAL_AGENT_MODEL_CHANGED", {}));
        await screen.findByText(/成员的模型或思考强度已变更/);
      } else {
        finish({ ...codexMember, effort: "persistent" });
        await screen.findByText(/^已保存。从下一次回复开始生效/);
      }
      expect(field("模型").textContent).toContain("gpt-5.5");
      expect(field("思考强度").textContent).toContain("xhigh");
    },
  );

  it.each(["success", "lost response"])(
    "does not overwrite a queued local change with an intermediate member snapshot (%s)",
    async (outcome) => {
      const { select, field, snapshot, updateSettings, delaySave } = await openCodexSettings();
      const { finish, reject } = delaySave();
      select("模型", /^gpt-5.5/);
      select("思考强度", / · high/);
      snapshot("gpt-5.5", "xhigh");
      expect(field("思考强度").textContent).toContain(" · high");
      if (outcome === "success") finish({ ...codexMember, model: "gpt-5.5", effort: "xhigh" });
      else reject(new Error("lost response"));
      await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "high",
        expectedModel: "gpt-5.5",
        expectedEffort: "xhigh",
      });
      expect(field("思考强度").textContent).toContain(" · high");
    },
  );

  it("keeps manual input across snapshots and checks it against the new member model", async () => {
    const { select, snapshot, updateSettings } = await openCodexSettings();
    select("模型", /^手动输入/);
    const typed = screen.getByRole("textbox", { name: "模型名" });
    fireEvent.change(typed, { target: { value: "custom" } });
    snapshot("gpt-5.5", "xhigh");
    expect(typed).toHaveProperty("value", "custom");
    fireEvent.blur(typed);
    expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
      model: "custom",
      effort: null,
      expectedEffort: "xhigh",
      expectedModel: "gpt-5.5",
    });
  });

  it.each([null, "astra"])(
    "guards an unknown default in local settings while allowing a reset or an explicit model (%s)",
    async (model) => {
      let current: LocalAgent = { ...agent, provider: "codex", model, effort: "ultra" };
      const updateSettings = vi.fn(
        async (_id: string, settings: { model?: string | null; effort?: string | null }) => {
          current = { ...current, ...settings };
          return current;
        },
      );
      const models = vi
        .fn<() => Promise<LocalAgentModelsResponse>>()
        .mockResolvedValueOnce({
          source: "runtime",
          defaultModelUnknown: true,
          error: "model/list timeout",
          models: [
            { id: "astra", efforts: ["ultra"] },
            { id: "small", efforts: ["high"] },
          ],
          efforts: ["high", "ultra"],
        })
        .mockRejectedValueOnce(new Error("offline"));
      render(
        <AgentSettingsDialog
          agent={current}
          local={{
            mcpServers: async () => listed,
            updateSettings,
            rename: async (_id, name) => ({ ...current, name }),
            act: async () => undefined,
            canManage: true,
            logs: async () => [],
            remove: async () => undefined,
            models,
          }}
          onClose={vi.fn()}
        />,
      );
      const section = within(
        screen.getByRole("heading", { name: "模型与思考强度" }).closest("section")!,
      );
      const picker = () => section.getByRole("combobox", { name: "模型" });
      const effort = () => section.getByRole("combobox", { name: "思考强度" });
      const resetModel = () => {
        fireEvent.click(picker());
        fireEvent.click(screen.getByRole("option", { name: /运行时默认/ }));
      };
      await waitFor(() => expect(picker()).toHaveProperty("disabled", false));
      if (model) {
        resetModel();
        expect(updateSettings).not.toHaveBeenCalled();
        await section.findByText(/暂时无法确认默认模型.*跟随 CLI/);
        expect(picker().textContent).toContain("astra");
        fireEvent.click(effort());
        fireEvent.click(screen.getByRole("option", { name: /跟随 CLI/ }));
      } else {
        expect(effort()).toHaveProperty("disabled", true);
        fireEvent.click(section.getByRole("button", { name: "刷新" }));
        await section.findByText(/offline/);
        expect(effort()).toHaveProperty("disabled", true);
        expect(updateSettings).not.toHaveBeenCalled();
        fireEvent.click(section.getByRole("button", { name: "跟随 CLI" }));
      }
      await waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
          effort: null,
          expectedModel: model,
          expectedEffort: "ultra",
        }),
      );
      if (model) {
        resetModel();
        await waitFor(() =>
          expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
            model: null,
            expectedEffort: null,
            expectedModel: "astra",
          }),
        );
      }
      expect(effort()).toHaveProperty("disabled", true);
      fireEvent.click(picker());
      fireEvent.click(screen.getByRole("option", { name: "small" }));
      await waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
          model: "small",
          expectedEffort: null,
          expectedModel: null,
        }),
      );
      fireEvent.click(effort());
      expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /high/ }));
      await waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
          effort: "high",
          expectedModel: "small",
          expectedEffort: null,
        }),
      );
    },
  );

  it("supports agy per-model reasoning efforts, lowers xhigh to high, and clears effort on Orchestrator", async () => {
    const agyModels: LocalAgentModelsResponse = {
      source: "runtime",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini Neon",
          isDefault: true,
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "high",
        },
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          efforts: ["low", "medium", "high"],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          label: "Orchestrator (Neon)",
          efforts: [],
        },
      ],
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    };
    let current: LocalAgent = { ...agent, provider: "agy" };
    const updateSettings = vi.fn(
      async (_id: string, settings: { model?: string | null; effort?: string | null }) => {
        current = { ...current, ...settings };
        return current;
      },
    );
    render(
      <AgentSettingsDialog
        agent={current}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...current, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => agyModels,
        }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole("heading", { name: "模型与思考强度" })).toBeTruthy();
    const effort = await screen.findByRole("combobox", { name: "思考强度" });
    await waitFor(() => expect(effort.hasAttribute("disabled")).toBe(false));
    fireEvent.click(effort);
    // 默认模型 Gemini Neon 支持 low/medium/high/xhigh，不包含 none/max
    expect(screen.queryByRole("option", { name: /none/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /max/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /xhigh/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        effort: "xhigh",
        expectedModel: null,
        expectedEffort: null,
      }),
    );

    // 切到 Claude Opus 5.5：不支持 xhigh，自动降到 high 并一并保存
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /Claude Opus 5.5/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: "claude-opus-5-5",
        effort: "high",
        expectedModel: null,
        expectedEffort: "xhigh",
      }),
    );

    // 切到 Orchestrator (Neon)：不支持思考强度，清空 effort 并显示提示
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(screen.getByRole("option", { name: /Orchestrator \(Neon\)/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, {
        model: "gemini-pro-orchestrator-neon",
        effort: null,
        expectedEffort: "high",
        expectedModel: "claude-opus-5-5",
      }),
    );
    expect(screen.getByText("这个模型不能调思考强度。")).toBeTruthy();
  });

  it("shows a loading line while the model list is read, with the effort field already in place", async () => {
    let resolve: (value: LocalAgentModelsResponse) => void = () => undefined;
    render(
      <AgentSettingsDialog
        agent={{ ...agent, provider: "copilot", effort: "max" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: vi.fn(),
          rename: vi.fn(),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: () => new Promise((done) => (resolve = done)),
        }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole("heading", { name: "模型与思考强度" })).toBeTruthy();
    expect(screen.getByText(/正在向 CLI 读取模型列表/)).toBeTruthy();
    const effort = screen.getByRole("combobox", { name: "思考强度" });
    expect(effort.hasAttribute("disabled")).toBe(true);
    expect(effort.textContent).toContain("max");
    resolve({
      source: "runtime",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      models: [{ id: "gemini", isDefault: true, efforts: ["low", "xhigh"] }],
    });
    await waitFor(() => expect(screen.queryByText(/正在向 CLI 读取模型列表/)).toBeNull());
    // 已存的 max 新列表里没有：留着并提示，让人自己换
    expect(screen.getByText(/当前模型不支持 max/)).toBeTruthy();
  });

  it("hides the reasoning effort for runtimes that cannot switch it", async () => {
    render(
      <AgentSettingsDialog
        agent={{ ...agent, provider: "opencode" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: async () => agent,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    await screen.findByRole("combobox", { name: "模型" });
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("运行时默认"),
    );
    expect(screen.queryByRole("combobox", { name: "思考强度" })).toBeNull();
  });

  it("shows the model the last turn in this room actually used, even on the runtime default", async () => {
    render(
      <AgentSettingsDialog
        agent={agent}
        lastModel={{ id: "claude-opus-5-5", effort: "high", at: "2026-11-26T00:00:00.000Z" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: async () => agent,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const note = await screen.findByText(/这个房间上一轮实际用的是/);
    expect(note.textContent).toContain("Opus 5.5（claude-opus-5-5）");
    expect(note.textContent).toContain("思考强度");
  });

  it("sets Claude's auto-compact threshold and cache duration, defaulting to 400k", async () => {
    let current: LocalAgent = agent;
    const updateSettings = vi.fn(
      async (
        _id: string,
        settings: { compactWindow?: number | "auto" | null; cacheTtl?: "5m" | "1h" | null },
      ) => {
        current = { ...current, ...settings };
        return current;
      },
    );
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const compact = await screen.findByRole("combobox", { name: "自动压缩" });
    // 没设过：显示默认 40 万；缓存时长跟随 Claude Code
    expect(compact.textContent).toContain("40 万 token（默认）");
    const ttl = screen.getByRole("combobox", { name: "缓存时长" });
    expect(ttl.textContent).toContain("跟随 Claude Code（默认）");
    // 不是主 Agent：不提示按 1 小时
    expect(screen.queryByRole("note")).toBeNull();

    fireEvent.click(ttl);
    fireEvent.click(screen.getByRole("option", { name: /^1 小时/ }));
    // 选 1 小时：注明写缓存更贵，并且立即保存
    expect(screen.getByRole("note").textContent).toContain("1.25 倍变成 2 倍");
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { cacheTtl: "1h" }),
    );
    fireEvent.click(compact);
    fireEvent.click(screen.getByRole("option", { name: /^自定义/ }));
    // 选「自定义…」先不存，等填好数字
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const custom = screen.getByRole("spinbutton", { name: "自定义压缩阈值（token）" });
    fireEvent.change(custom, { target: { value: "50000" } });
    fireEvent.blur(custom);
    expect(screen.getByText(/填 100,000～2,000,000 之间的整数/)).toBeTruthy();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    fireEvent.change(custom, { target: { value: "300000" } });
    fireEvent.keyDown(custom, { key: "Enter" });
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { compactWindow: 300_000 }),
    );
    expect(await screen.findByText(/^已保存。从下一次回复开始生效/)).toBeTruthy();
    // 存好了还留在自定义框里
    expect(screen.getByRole("spinbutton", { name: "自定义压缩阈值（token）" })).toBeTruthy();

    // 改回默认档：存成「没设过」
    fireEvent.click(screen.getByRole("combobox", { name: "自动压缩" }));
    fireEvent.click(screen.getByRole("option", { name: /40 万 token（默认）/ }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith(agent.id, { compactWindow: null }),
    );
    expect(updateSettings).toHaveBeenCalledTimes(3);
  });

  it("tells that the room's lead agent caches for 1 hour when following Claude Code", async () => {
    render(
      <AgentSettingsDialog
        agent={agent}
        lead
        local={{
          mcpServers: async () => listed,
          updateSettings: async () => agent,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const ttl = await screen.findByRole("combobox", { name: "缓存时长" });
    expect(screen.getByRole("note").textContent).toContain("本房间的主 Agent");
    fireEvent.click(ttl);
    expect(screen.getByRole("option", { name: /跟随 Claude Code/ }).textContent).toContain(
      "主 Agent 默认 1 小时",
    );
    // 人手动选了 5 分钟：以人选的为准，不再提示
    fireEvent.click(screen.getByRole("option", { name: /^5 分钟/ }));
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("only shows the context settings for Claude", async () => {
    render(
      <AgentSettingsDialog
        agent={{ ...agent, provider: "codex" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: async () => agent,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    await screen.findByRole("combobox", { name: "模型" });
    expect(screen.queryByRole("combobox", { name: "自动压缩" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "缓存时长" })).toBeNull();
  });

  it("shows why the model list could not be fetched and still allows typing one", async () => {
    render(
      <AgentSettingsDialog
        agent={{ ...agent, model: "legacy-model" }}
        local={{
          mcpServers: async () => listed,
          updateSettings: async () => agent,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => ({
            source: "preset",
            models: [],
            efforts: [],
            error: "spawn codex ENOENT",
          }),
        }}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(/没能从运行时拉到模型列表（spawn codex ENOENT）/)).toBeTruthy();
    // 设置里的模型不在列表里：直接显示在手填框里
    expect((screen.getByRole("textbox", { name: "模型名" }) as HTMLInputElement).value).toBe(
      "legacy-model",
    );
  });

  it("rolls a failed save back to the saved value and says why", async () => {
    const updateSettings = vi.fn(async () => {
      throw new Error("设置文件写不进去");
    });
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const steer = screen.getByRole("checkbox", { name: /人发的消息自动引导/ }) as HTMLInputElement;
    fireEvent.click(steer);
    expect(steer.checked).toBe(true);
    expect(await screen.findByText("保存失败：设置文件写不进去。已恢复原来的设置。")).toBeTruthy();
    expect(steer.checked).toBe(false);

    const picker = await screen.findByRole("combobox", { name: "模型" });
    await waitFor(() => expect(picker.textContent).toContain("运行时默认"));
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: /^gpt-b/ }));
    await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("运行时默认"),
    );
  });

  it("sends one save at a time and only the latest of quick changes", async () => {
    const calls: Array<{ settings: { mcpDisabled?: string[] }; resolve: () => void }> = [];
    let current: LocalAgent = agent;
    const updateSettings = vi.fn(
      (_id: string, settings: { mcpDisabled?: string[] }) =>
        new Promise<LocalAgent>((resolve) => {
          calls.push({
            settings,
            resolve: () => {
              current = { ...current, ...settings };
              resolve(current);
            },
          });
        }),
    );
    render(
      <AgentSettingsDialog
        agent={agent}
        local={{
          mcpServers: async () => listed,
          updateSettings,
          rename: async (_id: string, name: string) => ({ ...agent, name }),
          act: async () => undefined,
          canManage: true,
          logs: async () => [],
          remove: async () => undefined,
          models: async () => modelList,
        }}
        onClose={() => undefined}
      />,
    );
    const rea = await screen.findByRole("checkbox", { name: /rea/ });
    const chrome = screen.getByRole("checkbox", { name: /chrome-devtools/ });
    fireEvent.click(rea);
    expect(await screen.findByText("保存中…")).toBeTruthy();
    // 第一个还没回来：后面几下只记最新的一次
    fireEvent.click(chrome);
    fireEvent.click(rea);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    calls[0]!.resolve();
    await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
    expect(calls[1]!.settings).toEqual({ mcpDisabled: ["chrome-devtools"] });
    calls[1]!.resolve();
    expect(await screen.findByText(/^已保存。/)).toBeTruthy();
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect((rea as HTMLInputElement).checked).toBe(true);
    expect((chrome as HTMLInputElement).checked).toBe(false);
  });

  it("formats token counts", () => {
    expect(formatTokens(800)).toBe("800");
    expect(formatTokens(12_000)).toBe("1.2 万");
    expect(formatTokens(350_000)).toBe("35 万");
  });

  it("restarts or stops the agent right from its settings, and starts it again once stopped", async () => {
    const act = vi.fn(async () => undefined);
    const props = {
      mcpServers: vi.fn(async () => listed),
      updateSettings: vi.fn(async () => agent),
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      act,
      canManage: true,
      logs: vi.fn(async () => ["[hive] 已加入 #build"]),
      remove: vi.fn(async () => undefined),
      models: vi.fn(async () => modelList),
    };
    const { rerender } = render(
      <AgentSettingsDialog agent={agent} local={props} onClose={() => undefined} />,
    );
    expect(screen.getByText("运行中 · 版本未上报 · 空闲")).toBeTruthy();
    // 「重启」等它空闲；「立即重启」要先确认
    expect(screen.getByRole("button", { name: "立即重启" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith(agent.id, "restart"));
    fireEvent.click(screen.getByRole("button", { name: "下线" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith(agent.id, "stop"));

    rerender(
      <AgentSettingsDialog
        agent={{ ...agent, status: "stopped" }}
        local={props}
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "重启" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "启动" }));
    await waitFor(() => expect(act).toHaveBeenCalledWith(agent.id, "start"));

    // 日志和删除也在这里（不再单独放一块本机 Agent 列表）
    fireEvent.click(screen.getByRole("button", { name: "日志" }));
    expect(await screen.findByText(/已加入 #build/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const confirm = screen.getByRole("alert");
    fireEvent.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(props.remove).toHaveBeenCalledWith(agent.id));
  });

  it("换新会话：不用下线，点了说明结果；已安排时变灰、换好后恢复；失败的原因留在弹窗里；不在房间里就不给这个按钮", async () => {
    let outcome: boolean | Error = false;
    const onNewSession = vi.fn(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const props = {
      mcpServers: vi.fn(async () => listed),
      updateSettings: vi.fn(async () => agent),
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      act: vi.fn(async () => undefined),
      canManage: true,
      logs: vi.fn(async () => []),
      remove: vi.fn(async () => undefined),
      models: vi.fn(async () => modelList),
    };
    const { rerender } = render(
      <AgentSettingsDialog agent={agent} local={props} onClose={() => undefined} />,
    );
    // 不在房间里打开的（没有传换新会话的入口）：不给这个按钮
    expect(screen.queryByRole("button", { name: "换新会话" })).toBeNull();

    const dialog = (pending: boolean) => (
      <AgentSettingsDialog
        agent={agent}
        local={props}
        newSessionPending={pending}
        onNewSession={onNewSession}
        onClose={() => undefined}
      />
    );
    rerender(dialog(false));
    // 空闲：马上换好
    fireEvent.click(screen.getByRole("button", { name: "换新会话" }));
    await waitFor(() => expect(onNewSession).toHaveBeenCalledTimes(1));
    expect(screen.getByText("已换新会话：下一轮从新会话开始，聊天记录都保留。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "换新会话" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // 它手上有任务：已安排，做完再换；这期间不能再点
    outcome = true;
    fireEvent.click(screen.getByRole("button", { name: "换新会话" }));
    await waitFor(() => expect(onNewSession).toHaveBeenCalledTimes(2));
    expect(
      screen.getByText("已安排换新会话：手上的任务都做完就换，之后从新会话开始。"),
    ).toBeTruthy();
    // 按钮只写「已安排」，安排了什么写在下面那行里：这一行不会比平时宽
    expect((screen.getByRole("button", { name: "已安排" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    // 服务端也标了已安排，手上的任务做完后清掉：按钮恢复
    rerender(dialog(true));
    rerender(dialog(false));
    expect(screen.getByText("已换新会话：下一轮从新会话开始，聊天记录都保留。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "换新会话" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // 不在线这类原因：留在弹窗里，按钮还能再点
    outcome = new Error("rd-claude 现在不在线，启动它之后再换新会话。");
    fireEvent.click(screen.getByRole("button", { name: "换新会话" }));
    expect((await screen.findByRole("alert")).textContent).toContain("现在不在线");
    expect((screen.getByRole("button", { name: "换新会话" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("changes access with the same three levels as joining, prefilling the room workspace and waiting for a busy turn", async () => {
    const readOnly = { ...agent, access: "read-only", cwd: null, busy: true } as LocalAgent;
    const updateSettings = vi.fn(async (_id: string, settings: Partial<LocalAgent>) => ({
      ...readOnly,
      ...settings,
      accessPendingRestart: true,
      restartWhenIdle: true,
    }));
    const props = {
      mcpServers: vi.fn(async () => listed),
      updateSettings,
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      act: vi.fn(async () => undefined),
      canManage: true,
      logs: async () => [],
      remove: async () => undefined,
      models: async () => modelList,
    };
    const { rerender } = render(
      <AgentSettingsDialog
        agent={readOnly}
        local={props}
        roomWorkspace="/work/web"
        onClose={() => undefined}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "权限" });
    const radios = within(group).getAllByRole("radio");
    // 顺序、文案和接入时第 2 步一样，「推荐」在完全访问上
    expect(radios.map((radio) => radio.querySelector("strong")?.textContent)).toEqual([
      "只读",
      "工作区",
      "完全访问",
    ]);
    expect(radios[2]!.textContent).toContain("推荐");
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    // 只读没有工作目录，也没有保存按钮
    expect(screen.queryByRole("textbox", { name: "工作目录" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();

    // 方向键和点选一样只选中，不自动保存；工作目录先填房间工作区
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(radios[2]!);
    const cwd = screen.getByRole("textbox", { name: "工作目录" }) as HTMLInputElement;
    expect(cwd.value).toBe("/work/web");
    expect(updateSettings).not.toHaveBeenCalled();

    // 取消：回到原来的档位
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(radios[2]!);
    fireEvent.change(screen.getByRole("textbox", { name: "工作目录" }), {
      target: { value: "~/project" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存并重启" }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(agent.id, { access: "full", cwd: "~/project" }),
    );
    rerender(
      <AgentSettingsDialog
        agent={await updateSettings.mock.results[0]!.value}
        local={props}
        roomWorkspace="/work/web"
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(/新权限在这一轮结束后生效/)).toBeTruthy();
  });

  it("shows the access of a stopped agent, saves without restarting it, and keeps it read-only without management access", async () => {
    const updateSettings = vi.fn(async (_id: string, settings: Partial<LocalAgent>) => ({
      ...agent,
      status: "stopped" as const,
      ...settings,
    }));
    const props = {
      mcpServers: vi.fn(async () => listed),
      updateSettings,
      rename: async (_id: string, name: string) => ({ ...agent, name }),
      act: vi.fn(async () => undefined),
      canManage: true,
      logs: async () => [],
      remove: async () => undefined,
      models: async () => modelList,
    };
    const stopped = { ...agent, status: "stopped" } as LocalAgent;
    const { rerender } = render(
      <AgentSettingsDialog agent={stopped} local={props} onClose={() => undefined} />,
    );
    const group = screen.getByRole("radiogroup", { name: "权限" });
    fireEvent.click(within(group).getByRole("radio", { name: /只读/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(agent.id, { access: "read-only" }),
    );
    expect(await screen.findByText("已保存，下次启动时按新权限运行。")).toBeTruthy();
    expect(props.act).not.toHaveBeenCalled();

    rerender(
      <AgentSettingsDialog
        agent={agent}
        local={{ ...props, canManage: false }}
        onClose={() => undefined}
      />,
    );
    for (const radio of within(screen.getByRole("radiogroup", { name: "权限" })).getAllByRole(
      "radio",
    )) {
      expect((radio as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

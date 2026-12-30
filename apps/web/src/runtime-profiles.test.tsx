// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig, RuntimeProfiles } from "@superhive/protocol";
import type { RuntimeProfilesResult } from "./local-agents";
import { ProfilesSection, type RuntimeProfilesApi } from "./runtime-profiles";

afterEach(cleanup);

const profiles = (overrides: Partial<RuntimeProfiles> = {}): RuntimeProfiles => ({
  provider: "claude",
  profiles: [
    {
      id: "p1",
      name: "Kimi",
      baseUrl: "https://api.••••.com/…",
      apiKey: "sk-k••••ijkl",
      active: true,
      source: "hive",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
    {
      id: "p2",
      name: "opus-gw",
      baseUrl: "https://gw.e••••.com",
      apiKey: "sk-g••••6789",
      active: false,
      source: "cc-switch",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
  ],
  official: { active: false, login: "no", loginCommand: "claude auth login", leftover: [] },
  unsaved: false,
  ccSwitch: {
    current: "claude-opus-5",
    currentProfile: "opus-gw",
    providers: [
      {
        id: "c1",
        name: "fable-5",
        baseUrl: "https://fa.••••.com",
        apiKey: "sk-f••••0000",
        current: false,
        imported: false,
      },
      {
        id: "c2",
        name: "opus-gw",
        baseUrl: "https://gw.e••••.com",
        apiKey: "sk-g••••6789",
        current: true,
        imported: true,
      },
    ],
  },
  ...overrides,
});

const result = (next: RuntimeProfiles, extra: Partial<RuntimeProfilesResult> = {}) =>
  ({
    config: {} as RuntimeConfig,
    agents: [],
    profiles: next,
    ...extra,
  }) satisfies RuntimeProfilesResult;

function api(initial = profiles()) {
  return {
    setHiveDefault: vi.fn(async (hiveDefault: string) => result(profiles({ hiveDefault }))),
    runtimeProfiles: vi.fn(async () => result(initial)),
    createRuntimeProfile: vi.fn(async () => result(initial)),
    updateRuntimeProfile: vi.fn(async () => result(initial)),
    deleteRuntimeProfile: vi.fn(async () => result(initial)),
    switchRuntimeProfile: vi.fn(async () =>
      result(
        profiles({
          official: {
            active: true,
            login: "no",
            loginCommand: "claude auth login",
            leftover: ["env.ANTHROPIC_MODEL = glm-5"],
          },
          profiles: initial.profiles.map((item) => ({ ...item, active: false })),
        }),
        { saved: "gw.example.com" },
      ),
    ),
    importCcSwitchProviders: vi.fn(async () => result(initial, { imported: 1 })),
    openRuntimeLogin: vi.fn(async () => undefined),
  } satisfies RuntimeProfilesApi;
}

function renderSection(client = api()) {
  const onSaved = vi.fn();
  render(<ProfilesSection api={client} provider="claude" label="Claude Code" onSaved={onSaved} />);
  return { client, onSaved };
}

const confirm = (name: string) =>
  act(async () => {
    fireEvent.click(
      screen.getByRole("dialog", { name }).querySelector<HTMLButtonElement>("button:last-child")!,
    );
  });

describe("ProfilesSection", () => {
  it.each(["agy", "gemini"] as const)(
    "manages %s API profiles without a terminal switch",
    async (provider) => {
      const data = profiles({
        provider,
        hiveDefault: "cli",
        official: null,
        ccSwitch: null,
        unsaved: false,
        profiles: Array.from({ length: 16 }, (_, i) => ({
          ...profiles().profiles[0]!,
          id: String(i),
          active: false,
          name: "Profile " + i,
        })),
      });
      const client = api(data);
      render(<ProfilesSection api={client} provider={provider} label={provider} />);
      const add = await screen.findByRole("button", { name: "添加" });
      expect(screen.queryByRole("button", { name: "切换" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Hive 默认配置" })).toBeNull();
      const filter = screen.getByLabelText("过滤配置");
      fireEvent.change(filter, { target: { value: "Profile 10" } });
      expect(screen.queryByText("Profile 9")).toBeNull();
      expect(screen.getByText("Profile 10")).toBeTruthy();
      fireEvent.click(add);
      fireEvent.change(screen.getByLabelText("名称"), { target: { value: "custom" } });
      fireEvent.change(screen.getByLabelText("接口地址（base URL）"), {
        target: { value: "https://test.example" },
      });
      const key = screen.getByLabelText("API key");
      expect(key.getAttribute("type")).toBe("password");
      fireEvent.change(key, { target: { value: "fake-key" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await screen.findByRole("button", { name: "添加" });
      expect(client.createRuntimeProfile).toHaveBeenCalledWith(provider, {
        name: "custom",
        baseUrl: "https://test.example",
        apiKey: "fake-key",
      });
      expect(client.switchRuntimeProfile).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加" }));
    },
  );

  it("saves the Hive gateway header without touching the CLI", async () => {
    const { client } = renderSection(api(profiles({ hiveDefault: "cli" })));
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Corporate" } });
    fireEvent.change(screen.getByLabelText("接口地址（base URL）"), {
      target: { value: "https://company.example" },
    });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sample-key" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Hive 鉴权方式" }));
    fireEvent.click(await screen.findByRole("option", { name: /x-api-key/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(client.createRuntimeProfile).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ claudeAuth: "api-key" }),
    );
    expect(client.switchRuntimeProfile).not.toHaveBeenCalled();
  });

  it("shows a rejected switch at the default picker and preserves its value", async () => {
    const client = api(profiles({ hiveDefault: "cli" }));
    client.setHiveDefault.mockRejectedValueOnce(new Error("请检查 rd-claude 的项目设置"));
    renderSection(client);
    const picker = await screen.findByRole("combobox", { name: "Hive 默认配置" });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /opus-gw/ }));
    fireEvent.click(await screen.findByRole("button", { name: "设为默认" }));
    const error = await screen.findByRole("alert");
    expect(error.closest(".runtime-hive-default")?.contains(picker)).toBe(true);
    expect(error.textContent).toContain("rd-claude");
    expect(picker.textContent).toContain("终端配置");
  });

  it("confirms the Hive default without changing the terminal", async () => {
    const { client } = renderSection(api(profiles({ hiveDefault: "cli" })));
    fireEvent.click(await screen.findByRole("combobox", { name: "Hive 默认配置" }));
    fireEvent.click(await screen.findByRole("option", { name: /opus-gw/ }));
    await screen.findByRole("alertdialog", { name: "将「opus-gw」设为 Hive 默认配置？" });
    expect(client.setHiveDefault).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "设为默认" }));
    });
    expect(client.setHiveDefault).toHaveBeenCalledWith("p2");
    expect(client.switchRuntimeProfile).not.toHaveBeenCalled();
    expect((await screen.findByText("Hive 默认")).closest("li")?.textContent).toContain("opus-gw");
  });

  it("lists the official subscription and saved profiles with masked keys only", async () => {
    renderSection();
    await screen.findByText("Kimi");
    expect(screen.getByText("官方订阅")).toBeTruthy();
    expect(screen.getByText("未登录")).toBeTruthy();
    expect(screen.getByText("使用中").closest("li")!.textContent).toContain("Kimi");
    expect(screen.getByText("来自 cc-switch")).toBeTruthy();
    expect(document.body.textContent).toContain("sk-k••••ijkl");
    // cc-switch 也在管：提示当前供应商不同步
    expect(screen.getByRole("note").textContent).toContain("claude-opus-5");
  });

  it("switches to a saved provider at once and offers to switch back", async () => {
    const client = api();
    client.switchRuntimeProfile.mockResolvedValueOnce(
      result(
        profiles({
          profiles: profiles().profiles.map((item) => ({ ...item, active: item.id === "p2" })),
        }),
      ),
    );
    const { onSaved } = renderSection(client);
    await screen.findByText("Kimi");
    const row = screen.getByText("opus-gw", { selector: "strong" }).closest("li")!;
    // 切了随时能切回：不再弹确认
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "切换" }));
    });
    expect(client.switchRuntimeProfile).toHaveBeenCalledWith("claude", { profileId: "p2" });
    expect(onSaved).toHaveBeenCalledTimes(1);
    const done = screen.getByRole("status");
    expect(done.textContent).toContain("已切换到「opus-gw」");
    await act(async () => {
      fireEvent.click(within(done).getByRole("button", { name: "切回「Kimi」" }));
    });
    expect(client.switchRuntimeProfile).toHaveBeenLastCalledWith("claude", { profileId: "p1" });
  });

  it("asks before switching to an official subscription that isn't signed in, and reports the auto-saved config", async () => {
    const { client, onSaved } = renderSection();
    await screen.findByText("Kimi");
    const official = screen.getByText("官方订阅", { selector: "strong" }).closest("li")!;
    fireEvent.click(within(official).getByRole("button", { name: "切换" }));
    expect(client.switchRuntimeProfile).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "确认切换到 官方订阅" });
    // 没登录：确认提示指向这一行的「在终端登录」按钮，不让人自己去终端敲命令（rd #640）
    expect(dialog.textContent).toContain("点这一行的「在终端登录」");
    expect(dialog.textContent).not.toContain("claude auth login");
    await confirm("确认切换到 官方订阅");
    expect(client.switchRuntimeProfile).toHaveBeenCalledWith("claude", { official: true });
    expect(onSaved).toHaveBeenCalledTimes(1);
    const done = screen.getByRole("status");
    expect(done.textContent).toContain("原来的配置已存为「gw.example.com」");
    expect(document.body.textContent).toContain("env.ANTHROPIC_MODEL = glm-5");
  });

  it("opens the login command in a terminal instead of signing in", async () => {
    const { client } = renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "在终端登录" }));
    await waitFor(() => expect(client.openRuntimeLogin).toHaveBeenCalledWith("claude"));
    expect((await screen.findByRole("status")).textContent).toContain("已打开终端");
  });

  it("signs in via browser when picking an unsigned official subscription as Hive default, then confirms", async () => {
    const loggedInProfiles = profiles({
      hiveDefault: "cli",
      official: { active: false, login: "yes", loginCommand: "claude auth login", leftover: [] },
    });
    const client = {
      ...api(profiles({ hiveDefault: "cli" })),
      setHiveDefault: vi.fn(async (hiveDefault: string) =>
        result({ ...loggedInProfiles, hiveDefault }),
      ),
      startRuntimeLogin: vi.fn(async () => ({
        session: { provider: "claude" as const, state: "succeeded" as const, id: "s1" },
        profiles: loggedInProfiles,
      })),
      runtimeLoginStatus: vi.fn(),
      cancelRuntimeLogin: vi.fn(),
    };
    renderSection(client);
    const picker = await screen.findByRole("combobox", { name: "Hive 默认配置" });
    fireEvent.click(picker);
    const officialOption = await screen.findByRole("option", { name: /官方订阅/ });
    expect(officialOption.getAttribute("aria-disabled")).toBeNull();
    expect(officialOption.textContent).toContain("未登录，选中后登录");
    fireEvent.click(officialOption);
    await waitFor(() => expect(client.startRuntimeLogin).toHaveBeenCalledWith("claude", undefined));
    await screen.findByRole("alertdialog", { name: "将「官方订阅」设为 Hive 默认配置？" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "设为默认" }));
    });
    expect(client.setHiveDefault).toHaveBeenCalledWith("official");
    expect(screen.getByText("已登录")).toBeTruthy();
  });

  it("adds a profile only with a valid URL and key", async () => {
    const { client } = renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));
    const save = screen.getByRole("button", { name: "保存" });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "GLM" } });
    fireEvent.change(screen.getByLabelText("接口地址（base URL）"), {
      target: { value: "not a url" },
    });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-glm-1234567890" } });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("接口地址（base URL）"), {
      target: { value: "https://open.example.cn/anthropic" },
    });
    await act(async () => {
      fireEvent.click(save);
    });
    expect(client.createRuntimeProfile).toHaveBeenCalledWith("claude", {
      name: "GLM",
      baseUrl: "https://open.example.cn/anthropic",
      apiKey: "sk-glm-1234567890",
    });
  });

  it("puts focus back on 添加 or the row's ⋯ when the form is closed with Esc", async () => {
    renderSection();
    const add = await screen.findByRole("button", { name: "添加" });
    add.focus();
    fireEvent.click(add);
    const name = screen.getByLabelText("名称");
    expect(document.activeElement).toBe(name);
    fireEvent.keyDown(name, { key: "Escape" });
    expect(screen.queryByLabelText("名称")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加" }));

    const more = screen.getByRole("button", { name: "Kimi 的更多操作" });
    more.focus();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    fireEvent.keyDown(screen.getByLabelText("名称"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Kimi 的更多操作" }));
  });

  it("edits a name without resending the key, and imports from cc-switch", async () => {
    const { client } = renderSection();
    await screen.findByText("Kimi");
    // 每行只有「切换」一个按钮，编辑、删除收在「⋯」里
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kimi 的更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Kimi K3" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(client.updateRuntimeProfile).toHaveBeenCalledWith("claude", "p1", { name: "Kimi K3" });

    // 只列还没导入的
    fireEvent.click(screen.getByRole("button", { name: "从 cc-switch 导入（1）" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "导入 1 套" }));
    });
    expect(client.importCcSwitchProviders).toHaveBeenCalledWith("claude", ["c1"]);
  });

  it("deletes from the ⋯ menu only after confirming, and the menu closes with Esc", async () => {
    const { client } = renderSection();
    const more = await screen.findByRole("button", { name: "opus-gw 的更多操作" });
    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(client.deleteRuntimeProfile).not.toHaveBeenCalled();
    await confirm("确认删除 opus-gw");
    expect(client.deleteRuntimeProfile).toHaveBeenCalledWith("claude", "p2");
  });

  it("disables switching and explains why when the config can't be switched", async () => {
    renderSection(
      api(profiles({ note: "cc-switch 正在用本机代理接管这个运行时", ccSwitch: null })),
    );
    await screen.findByText("Kimi");
    expect(document.body.textContent).toContain("代理接管");
    for (const button of screen.getAllByRole("button", { name: "切换" })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

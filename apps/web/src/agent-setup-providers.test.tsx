// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentCliJob, LocalProviderInfo } from "@superhive/protocol";
import { ProviderChoices, shortVersion } from "./agent-setup-providers";
import { AgentSetupDialog } from "./agent-setup-dialog";
import { JOB_POLL_MS } from "./agent-clis";
import { hoverTooltip } from "./test-hover";
import type { SelectableAgentProvider } from "./agent-name";
import type { AgentCliWithAgents, LocalAgentsState } from "./local-agents";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  tooOld = {};
});

const INSTALL = "PATH='/usr/local/bin':\"$PATH\" '/usr/local/bin/npm' i -g openclaw@latest";

/** 各家 --version 的原样输出（取自真实机器），没写的是 1.0.0 */
const versions: Record<string, string> = {
  codex: "codex-cli 0.173.0",
  claude: "2.1.332 (Claude Code)",
};

/** 比 Hive 能接的最低版本还旧的（Server 探测时标出 tooOld） */
let tooOld: Partial<Record<string, { required: string; current: string }>> = {};

/** Server 所在电脑上装了哪些运行时：除了 missing 里的都装了 */
const providersWithout = (...missing: string[]): LocalProviderInfo[] =>
  (
    [
      "picli",
      "codex",
      "claude",
      "copilot",
      "opencode",
      "omp",
      "gemini",
      "agy",
      "grok",
      "qoder",
      "qodercn",
      "kimi",
      "dsh",
      "qwen",
      "codebuddy",
      "mcode",
      "hermes",
      "kiro",
      "openclaw",
    ] as const
  ).map((provider) => {
    const old = missing.includes(provider) ? undefined : tooOld[provider];
    return {
      provider,
      command: provider,
      installed: !missing.includes(provider),
      version: missing.includes(provider) ? null : (old?.current ?? versions[provider] ?? "1.0.0"),
      ...(old ? { tooOld: old } : {}),
    };
  });

const cli = (overrides: Partial<AgentCliWithAgents> = {}): AgentCliWithAgents => ({
  tool: "openclaw",
  name: "OpenClaw",
  package: "openclaw",
  status: "notInstalled",
  version: null,
  installations: [],
  conflict: false,
  latest: "2.0.0",
  updateAvailable: false,
  plan: { kind: "anchored", command: INSTALL },
  agents: [],
  ...overrides,
});

const job = (overrides: Partial<AgentCliJob> = {}): AgentCliJob => ({
  id: "job-1",
  tool: "openclaw",
  action: "install",
  command: INSTALL,
  state: "running",
  progress: "added 12 packages",
  startedAt: "2026-12-03T05:00:00.000Z",
  versionBefore: null,
  ...overrides,
});

/**
 * 接入向导第 1 步的外壳：选中项和「装了哪些运行时」放在这里，refreshProviders 换成 next 那份
 * （装好后服务端重新探测的结果）
 */
function setup(
  options: {
    missing?: string[];
    tools?: AgentCliWithAgents[];
    jobs?: AgentCliJob[];
    afterRefresh?: string[];
    detectError?: boolean;
    /** 找到了命令但 --version 跑不起来的：provider → 原因 */
    broken?: Record<string, string>;
    /** 内置 Bee 的探测结果；不给就是还没探测到（当能用） */
    bee?: Omit<LocalProviderInfo, "provider" | "command">;
  } = {},
) {
  const missing = options.missing ?? ["openclaw"];
  const tools = options.tools ?? [cli()];
  const api = {
    agentClis: vi.fn(async () => {
      if (options.detectError) throw new Error("detection failed");
      return { tools, job: null, jobs: options.jobs ?? [] };
    }),
    agentCliCurrent: vi.fn(async () => options.jobs ?? []),
    installAgentCli: vi.fn(async () => job()),
    upgradeAgentCli: vi.fn(async () => job({ action: "upgrade" })),
    agentCliJob: vi.fn(async () => job()),
    act: vi.fn(async () => undefined),
  };
  const openRuntimeSettings = vi.fn<(provider: SelectableAgentProvider) => void>();
  const chosenLog: SelectableAgentProvider[] = [];

  function Harness() {
    const withBee = (list: LocalProviderInfo[]) =>
      options.bee ? [{ provider: "bee" as const, command: "", ...options.bee }, ...list] : list;
    const withBroken = (list: LocalProviderInfo[]) =>
      list.map((item) =>
        options.broken?.[item.provider]
          ? {
              ...item,
              installed: false,
              version: null,
              path: `/Users/rd/.asdf/shims/${item.command}`,
              error: options.broken[item.provider],
            }
          : item,
      );
    const [providers, setProviders] = useState(withBee(withBroken(providersWithout(...missing))));
    const [provider, setProvider] = useState<SelectableAgentProvider>("codex");
    const [chosen, setChosen] = useState(false);
    const local = {
      ...api,
      enabled: true,
      providers,
      refreshProviders: async () =>
        setProviders(withBee(providersWithout(...(options.afterRefresh ?? missing)))),
    } as unknown as LocalAgentsState;
    return (
      <div role="dialog">
        <h3 id="title">选择要接入的 Agent</h3>
        <ProviderChoices
          local={local}
          provider={provider}
          chosen={chosen && !providers.find((p) => p.provider === provider && !p.installed)}
          choose={(next) => {
            chosenLog.push(next);
            setProvider(next);
            setChosen(true);
          }}
          openRuntimeSettings={openRuntimeSettings}
          labelledBy="title"
        />
      </div>
    );
  }
  render(<Harness />);
  return { api, openRuntimeSettings, chosenLog };
}

describe("agent setup step 1: providers", () => {
  it("splits the choices into built-in, third-party CLIs and not installed, each under a title", async () => {
    setup({ missing: ["grok", "openclaw"] });
    // 三组都在同一个单选组里，按这个顺序
    const radiogroup = screen.getByRole("radiogroup");
    const groups = within(radiogroup).getAllByRole("group");
    expect(
      groups.map(
        (group) => group.getAttribute("aria-labelledby") && group.querySelector("h4")?.textContent,
      ),
    ).toEqual(["内置", "第三方 CLI", "未安装"]);

    // 内置：只有 Bee，写明不用另装
    const builtin = screen.getByRole("group", { name: "内置" });
    expect(
      within(builtin)
        .getAllByRole("radio")
        .map((radio) => radio.dataset.provider),
    ).toEqual(["bee"]);
    expect(builtin.textContent).toContain("Hive 自带，不用另装");

    // 第三方 CLI：装了的 17 个（含用户自己装的 pi），标出个数；没有 Bee，也没有没装的
    const clis = screen.getByRole("group", { name: "第三方 CLI" });
    const cliRadios = within(clis).getAllByRole("radio");
    expect(cliRadios).toHaveLength(17);
    expect(cliRadios.some((radio) => radio.dataset.provider === "bee")).toBe(false);
    expect(cliRadios.some((radio) => radio.dataset.provider === "grok")).toBe(false);
    expect(clis.querySelector(".provider-group-count")?.textContent).toBe("17");
    expect(clis.textContent).toContain("已经装好");

    // 未安装：不是单选项，个数也标出来
    const missing = screen.getByRole("group", { name: "未安装" });
    expect(within(missing).queryByRole("radio")).toBeNull();
    expect(missing.querySelector(".provider-group-count")?.textContent).toBe("2");
    expect(within(missing).getByText("Grok Build")).toBeTruthy();
    await within(missing).findByRole("button", { name: "安装 OpenClaw" });
  });

  it("moves between the groups with the arrow keys, skipping the ones not installed", () => {
    const { chosenLog } = setup({ missing: ["dsh", "openclaw"] });
    const group = screen.getByRole("radiogroup");
    const bee = within(group).getByRole("radio", { name: /^Bee/ });
    fireEvent.click(bee);
    bee.focus();
    // 内置的 Bee → 第三方的第一个：用户自己装的 pi（紧挨着 Bee，好对照）
    fireEvent.keyDown(bee, { key: "ArrowDown" });
    expect(chosenLog).toEqual(["bee", "picli"]);
    expect((document.activeElement as HTMLElement).dataset.provider).toBe("picli");
    // 往回绕：Bee 的上一个是第三方的最后一个装了的 Kiro CLI（没装的 OpenClaw 跳过）
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(chosenLog.at(-1)).toBe("kiro");
    expect((document.activeElement as HTMLElement).dataset.provider).toBe("kiro");
    // 依次经过新增的运行时，跳过没装的 DeepSeek Harness。
    for (const provider of ["hermes", "mcode", "codebuddy", "qwen", "kimi"]) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(chosenLog.at(-1)).toBe(provider);
    }
  });

  it("shows the version as a short tag after the name, the full output on hover", async () => {
    setup();
    const codex = screen.getByRole("radio", { name: /Codex CLI/ });
    const tag = codex.querySelector(".provider-version")!;
    expect(tag.textContent).toBe("0.173.0");
    expect(await hoverTooltip(tag)).toBe("codex-cli 0.173.0");
    // 本来就只有版本号的，悬停不再重复一遍
    const opencode = screen.getByRole("radio", { name: /OpenCode/ });
    expect(opencode.querySelector(".provider-version")?.textContent).toBe("1.0.0");
    expect(await hoverTooltip(opencode.querySelector(".provider-version")!)).toBeNull();
    // 名字一行、说明一行：版本号不再拼在说明后面
    expect(codex.querySelector("small")?.textContent).toBe(
      "OpenAI Codex 命令行版（CLI），不是桌面 App",
    );
    // 内置的 Bee 跟着 Hive 升级，不写版本
    expect(
      screen.getByRole("radio", { name: /^Bee/ }).querySelector(".provider-version"),
    ).toBeNull();
  });

  it.each([
    ["codex-cli 0.173.0", "0.173.0"],
    ["2.1.332 (Claude Code)", "2.1.332"],
    ["GitHub Copilot CLI 1.0.119.", "1.0.119"],
    ["omp/19.4.1", "19.4.1"],
    ["grok 1.0.98 (11c359439e88)", "1.0.98"],
    ["0.2.2-rc.5", "0.2.2-rc.5"],
    ["2026.11.30", "2026.11.30"],
    ["nightly", "nightly"],
  ])("shortens the version %s to %s", (raw, short) => {
    expect(shortVersion(raw)).toBe(short);
  });

  it("keeps a CLI that isn't installed out of the choices, with an install button instead", async () => {
    const { chosenLog } = setup();
    const group = screen.getByRole("radiogroup");
    const radios = within(group).getAllByRole("radio");
    // 内置的 Bee 排第一、恒为已装
    expect(radios).toHaveLength(19);
    expect(radios[0]!.textContent).toContain("Bee");
    expect(within(group).queryByRole("radio", { name: /OpenClaw/ })).toBeNull();
    // 默认停在第一个装了的上，没有选中任何一个
    expect(radios[0]!.getAttribute("tabindex")).toBe("0");
    expect(radios.every((radio) => radio.getAttribute("aria-checked") === "false")).toBe(true);

    // 没装的在下面「未安装」一组，不是单选项，点卡片也不会选中
    const missing = screen.getByRole("group", { name: "未安装" });
    expect(within(missing).queryByRole("radio")).toBeNull();
    fireEvent.click(within(missing).getByText("OpenClaw"));
    expect(chosenLog).toEqual([]);
    await waitFor(() =>
      expect(
        (within(missing).getByRole("button", { name: "安装 OpenClaw" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("puts a CLI that's there but won't run under third-party CLIs, saying where and why, not as a choice", async () => {
    const { chosenLog, openRuntimeSettings } = setup({
      broken: {
        codex:
          "No version is set for command codex\nConsider adding one of the following versions in your config file",
      },
    });
    const clis = screen.getByRole("group", { name: "第三方 CLI" });
    // 不是单选项：方向键、点击都选不到它
    expect(within(clis).queryByRole("radio", { name: /Codex CLI/ })).toBeNull();
    const card = clis.querySelector<HTMLElement>('[data-provider="codex"]')!;
    expect(card.classList.contains("provider-broken-card")).toBe(true);
    fireEvent.click(card);
    expect(chosenLog).toEqual([]);
    // 一行写明找到的路径和失败原因（输出的第一行），悬停看完整输出
    const reason = card.querySelector("small")!;
    expect(reason.textContent).toBe(
      "找到了 /Users/rd/.asdf/shims/codex，但运行 --version 失败：No version is set for command codex",
    );
    expect(await hoverTooltip(reason)).toContain("Consider adding one of the following versions");
    expect(card.textContent).toContain("跑不起来");
    // 装了的都算在「第三方 CLI」的个数里：17 个能选 + 1 个跑不起来
    expect(within(clis).getAllByRole("radio")).toHaveLength(17);
    expect(clis.querySelector(".provider-group-count")?.textContent).toBe("18");
    // 不在「未安装」里，也不给「安装」
    const missing = screen.getByRole("group", { name: "未安装" });
    expect(missing.querySelector('[data-provider="codex"]')).toBeNull();
    // 「去修复」打开设置里这个 CLI（那里有完整输出和「重新安装」）
    fireEvent.click(within(card).getByRole("button", { name: "去设置里修复 Codex CLI" }));
    expect(openRuntimeSettings).toHaveBeenCalledWith("codex");
    // 默认的键盘落点跳过它，落在 Bee 上
    expect(
      within(screen.getByRole("radiogroup")).getAllByRole("radio")[0]!.getAttribute("tabindex"),
    ).toBe("0");
    await within(missing).findByRole("button", { name: "安装 OpenClaw" });
  });

  it("puts a config button on each CLI card that has settings, opening that CLI's config without choosing it", async () => {
    const { chosenLog, openRuntimeSettings } = setup();
    const clis = screen.getByRole("group", { name: "第三方 CLI" });
    // 只有提供配置面板的运行时才有入口，Google 两种 CLI 只管理独立 API 配置。
    const claude = within(clis).getByRole("button", { name: "配置 Claude Code" });
    expect(within(clis).getByRole("button", { name: "配置 Codex CLI" })).toBeTruthy();
    expect(within(clis).queryByRole("button", { name: "配置 Grok Build" })).toBeNull();
    for (const [provider, name] of [
      ["gemini", "Gemini CLI"],
      ["agy", "Antigravity"],
    ]) {
      const button = within(clis).getByRole("button", { name: "配置 " + name });
      expect(await hoverTooltip(button)).toBe("管理 " + name + " 的 API 配置");
      fireEvent.click(button);
      expect(openRuntimeSettings).toHaveBeenCalledWith(
        provider,
        '[data-config-for="' + provider + '"]',
      );
    }
    // 不套在单选项里（按钮里不能有按钮），单选项照样是 18 个
    expect(claude.closest('[role="radio"]')).toBeNull();
    expect(within(clis).getAllByRole("radio")).toHaveLength(18);
    // 悬停说清能配什么
    expect(await hoverTooltip(claude)).toBe("配置 Claude Code：模型、供应商、MCP、技能");
    fireEvent.click(claude);
    // 带上回来时焦点要回到的元素：就是这个齿轮
    expect(openRuntimeSettings).toHaveBeenCalledWith("claude", '[data-config-for="claude"]');
    expect(document.querySelector('[data-config-for="claude"]')).toBe(claude);
    // 只是去配置，不顺手选中它
    expect(chosenLog).toEqual([]);
    // 和单选项一起轮转：没选时都不在 Tab 顺序里，选中谁就轮到谁的「配置」
    expect(claude.getAttribute("tabindex")).toBe("-1");
    fireEvent.click(within(clis).getByRole("radio", { name: /Claude Code/ }));
    await waitFor(() =>
      expect(
        within(clis).getByRole("button", { name: "配置 Claude Code" }).getAttribute("tabindex"),
      ).toBe("0"),
    );
    expect(
      within(clis).getByRole("button", { name: "配置 Codex CLI" }).getAttribute("tabindex"),
    ).toBe("-1");
  });

  it("keeps the built-in Bee on top when it can't run, saying why instead of offering to install it", async () => {
    const { chosenLog } = setup({ bee: { installed: false, version: null } });
    const bee = document.querySelector('[data-provider="bee"]')!;
    expect(bee.textContent).toContain("这个 Hive 安装包里缺少内置的 Bee，重新安装 Hive 即可。");
    // 照样在「内置」一组里
    expect(screen.getByRole("group", { name: "内置" }).contains(bee)).toBe(true);
    // 在最上面那一行，排在所有单选项前面；它自己不是单选项，点了也不选中
    const group = screen.getByRole("radiogroup");
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(18);
    expect(radios.some((radio) => radio.textContent?.includes("Bee"))).toBe(false);
    expect(bee.compareDocumentPosition(radios[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(radios[0]!.getAttribute("tabindex")).toBe("0");
    fireEvent.click(bee);
    expect(chosenLog).toEqual([]);
    // 不进「未安装」，也没有「去安装」
    const missing = screen.getByRole("group", { name: "未安装" });
    expect(within(missing).queryByText("Bee")).toBeNull();
    await waitFor(() =>
      expect(within(missing).getByRole("button", { name: "安装 OpenClaw" })).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: /Bee/ })).toBeNull();
    expect(screen.queryByText("去安装")).toBeNull();
  });

  it("says which Node the built-in Bee needs, still on top when nothing else is installed", () => {
    setup({
      missing: [
        "picli",
        "codex",
        "claude",
        "copilot",
        "opencode",
        "omp",
        "gemini",
        "agy",
        "grok",
        "qoder",
        "qodercn",
        "kimi",
        "dsh",
        "qwen",
        "codebuddy",
        "mcode",
        "hermes",
        "kiro",
        "openclaw",
      ],
      bee: {
        installed: false,
        version: "1.8.0",
        nodeGap: { required: "22.19.0", current: "20.11.1" },
      },
    });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    const bee = document.querySelector('[data-provider="bee"]')!;
    expect(bee.textContent).toContain("内置的 Bee 需要 Node 22.19.0，跑 Agent 的是 Node 20.11.1。");
    const missing = screen.getByRole("group", { name: "未安装" });
    expect(bee.compareDocumentPosition(missing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("skips CLIs that aren't installed when moving with the arrow keys", () => {
    const { chosenLog } = setup({ missing: ["claude", "openclaw"] });
    const group = screen.getByRole("radiogroup");
    const radios = within(group).getAllByRole("radio");
    expect(radios.some((radio) => radio.textContent?.includes("Claude"))).toBe(false);
    const codex = within(group).getByRole("radio", { name: /Codex CLI/ });
    fireEvent.click(codex);
    codex.focus();
    // Codex → Copilot（跳过没装的 Claude Code）
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(chosenLog).toEqual(["codex", "copilot"]);
    expect(document.activeElement?.textContent).toContain("Copilot CLI");
    // 从第一个（内置的 Bee）往回绕到最后一个装了的 Kiro CLI，不会落到 OpenClaw
    fireEvent.click(radios[0]!);
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(chosenLog.at(-1)).toBe("kiro");
    expect(
      within(group)
        .getByRole("radio", { name: /Kiro CLI/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("installs after confirming the exact command, shows progress, then selects the CLI", async () => {
    const { api, chosenLog } = setup({ afterRefresh: [] });
    const missing = screen.getByRole("group", { name: "未安装" });
    const install = await within(missing).findByRole("button", { name: "安装 OpenClaw" });
    await waitFor(() => expect((install as HTMLButtonElement).disabled).toBe(false));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    install.focus();
    fireEvent.click(install);
    // 和设置里同一套确认：原样给出要在这台电脑上跑的命令
    const confirm = screen.getByRole("dialog", { name: "确认安装 OpenClaw" });
    expect(confirm.textContent).toContain(INSTALL);
    expect(api.installAgentCli).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "安装" }));
    });
    expect(api.installAgentCli).toHaveBeenCalledWith("openclaw", INSTALL);

    // 进行中：卡片里有进度，按钮收起，还不能选；焦点留在这张卡片上，不掉到页面上
    expect(await within(missing).findByText("正在安装…")).toBeTruthy();
    expect(within(missing).getByText("added 12 packages")).toBeTruthy();
    expect(within(missing).queryByRole("button", { name: "安装 OpenClaw" })).toBeNull();
    expect(screen.queryByRole("radio", { name: /OpenClaw/ })).toBeNull();
    expect((document.activeElement as HTMLElement | null)?.dataset.provider).toBe("openclaw");
    expect(document.activeElement?.classList.contains("provider-missing-card")).toBe(true);

    // 装好：重新探测后变成可选，并直接选中它
    api.agentCliJob.mockResolvedValue(job({ state: "succeeded", versionAfter: "2.0.0" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    const radio = await screen.findByRole("radio", { name: /OpenClaw/ });
    await waitFor(() => expect(radio.getAttribute("aria-checked")).toBe("true"));
    expect(chosenLog).toEqual(["openclaw"]);
    expect(screen.queryByRole("group", { name: "未安装" })).toBeNull();
    // 卡片挪走了，焦点跟到新的单选项上，接着按方向键能换
    expect(document.activeElement).toBe(radio);
    expect(radio.getAttribute("tabindex")).toBe("0");
  });

  it("shows why an install failed and retries the same command", async () => {
    const { api } = setup({ jobs: [job()] });
    api.agentCliJob.mockResolvedValue(
      job({
        state: "failed",
        reason: "npm 下载超时",
        error: "npm ERR! network timeout",
        finishedAt: "2026-12-03T05:01:00.000Z",
      }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const missing = screen.getByRole("group", { name: "未安装" });
    // 打开向导时已经在装：接上进度
    expect(await within(missing).findByText("正在安装…")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    const alert = await within(missing).findByRole("alert");
    expect(alert?.textContent).toContain("安装失败：npm 下载超时");
    expect(alert?.textContent).toContain("npm ERR! network timeout");
    // 失败了仍然不能选
    expect(screen.queryByRole("radio", { name: /OpenClaw/ })).toBeNull();
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "再试一次" }));
    });
    expect(api.installAgentCli).toHaveBeenCalledWith("openclaw", INSTALL);
  });

  it("sends a CLI that can't be installed in one click to its place in settings", async () => {
    const { api, openRuntimeSettings } = setup({
      missing: ["openclaw", "agy", "grok"],
      tools: [
        // Node 不够新
        cli({ nodeGap: { required: ">=24", current: "22.1.0" } }),
        // 没有能执行的安装命令，只有说明
        cli({
          tool: "agy",
          name: "Antigravity CLI",
          plan: { kind: "manual", reason: "要从官网下载安装包" },
        }),
        // grok 检测不到（例如老 Server 没有这一项）
      ],
    });
    const missing = screen.getByRole("group", { name: "未安装" });
    const openclaw = await within(missing).findByRole("button", {
      name: "去设置里安装 OpenClaw",
    });
    expect(within(missing).getByRole("button", { name: "去设置里安装 Antigravity" })).toBeTruthy();
    expect(within(missing).getByRole("button", { name: "去设置里安装 Grok Build" })).toBeTruthy();
    expect(within(missing).queryByRole("button", { name: /^安装 / })).toBeNull();
    fireEvent.click(openclaw);
    expect(openRuntimeSettings).toHaveBeenCalledWith("openclaw");
    expect(api.installAgentCli).not.toHaveBeenCalled();
  });

  it("keeps a CLI older than Hive can drive out of the choices, says which version it needs and upgrades it", async () => {
    tooOld = { kimi: { required: "2.5.0", current: "2.4.1" } };
    const UPGRADE = "'/Users/a/.kimi-code/bin/kimi' upgrade --yes";
    const { api } = setup({
      tools: [
        cli(),
        cli({
          tool: "kimi",
          name: "Kimi Code",
          package: "@moonshot-ai/kimi-code",
          status: "ok",
          version: "2.4.1",
          latest: "2.4.1",
          tooOld: { required: "2.5.0", current: "2.4.1" },
          updateAvailable: true,
          plan: { kind: "anchored", command: UPGRADE },
        }),
      ],
    });
    // 不是单选项：方向键、点选都选不到它
    expect(screen.queryByRole("radio", { name: /Kimi Code/ })).toBeNull();
    const groups = within(screen.getByRole("radiogroup")).getAllByRole("group");
    expect(groups.map((group) => group.querySelector("h4")?.textContent)).toEqual([
      "内置",
      "第三方 CLI",
      "版本太旧",
      "未安装",
    ]);
    const outdated = screen.getByRole("group", { name: "版本太旧" });
    expect(outdated.querySelector(".provider-group-count")?.textContent).toBe("1");
    // 名字就在卡片上：说明只写现在的和要求的版本
    expect(outdated.textContent).toContain("版本是 2.4.1，需要 2.5.0 或更新");
    expect(outdated.textContent).toContain("升级后就能选");
    const upgrade = await within(outdated).findByRole("button", { name: "升级 Kimi Code" });
    await waitFor(() => expect((upgrade as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upgrade);
    const confirm = screen.getByRole("dialog", { name: /确认升级 Kimi Code/ });
    expect(confirm.textContent).toContain(UPGRADE);
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "升级" }));
    });
    expect(api.upgradeAgentCli).toHaveBeenCalledWith("kimi", UPGRADE);
    expect(api.installAgentCli).not.toHaveBeenCalled();
  });

  it("keeps CLIs that won't run, are too old or aren't installed in one group each", async () => {
    tooOld = { kimi: { required: "2.5.0", current: "2.4.1" } };
    setup({ broken: { codex: "EACCES" } });
    const clis = screen.getByRole("group", { name: "第三方 CLI" });
    const outdated = screen.getByRole("group", { name: "版本太旧" });
    const missing = screen.getByRole("group", { name: "未安装" });
    const where = (provider: string) =>
      [clis, outdated, missing].filter((group) =>
        group.querySelector(`[data-provider="${provider}"]`),
      );
    expect(where("codex")).toEqual([clis]);
    expect(clis.querySelector('[data-provider="codex"]')!.classList).toContain(
      "provider-broken-card",
    );
    expect(where("kimi")).toEqual([outdated]);
    expect(where("openclaw")).toEqual([missing]);
    // 能选的只有装了、跑得起来、版本也够新的：19 个里去掉没装、跑不起来、太旧的各 1 个
    const radios = within(clis).getAllByRole("radio");
    expect(radios).toHaveLength(16);
    expect(radios.map((radio) => radio.dataset.provider)).not.toContain("kimi");
    expect(clis.querySelector(".provider-group-count")?.textContent).toBe("17");
    await within(missing).findByRole("button", { name: "安装 OpenClaw" });
  });

  it("falls back to settings when detection fails", async () => {
    const { openRuntimeSettings } = setup({ detectError: true });
    const missing = screen.getByRole("group", { name: "未安装" });
    fireEvent.click(await within(missing).findByRole("button", { name: "去设置里安装 OpenClaw" }));
    expect(openRuntimeSettings).toHaveBeenCalledWith("openclaw");
  });
});

describe("agent setup dialog step 1", () => {
  function renderDialog(options: {
    access?: "read-only" | "workspace" | "full";
    provider: SelectableAgentProvider;
    chosen: boolean;
    providers?: LocalProviderInfo[];
    create?: LocalAgentsState["create"];
    hostLabel?: string;
  }) {
    const openRuntimeSettings = vi.fn();
    const chooseAgentAccess = vi.fn();
    const closeAgentDialog = vi.fn();
    const local = {
      enabled: true,
      mode: options.hostLabel ? "device" : "local",
      hostLabel: options.hostLabel,
      providers: options.providers ?? providersWithout("openclaw"),
      agents: [],
      canManage: true,
      create: options.create,
      directories: vi.fn(async () => ({ defaults: { launch: "/work/project" } })),
      refreshProviders: vi.fn(async () => undefined),
      agentClis: vi.fn(async () => ({ tools: [cli()], job: null, jobs: [] })),
      agentCliCurrent: vi.fn(async () => []),
      agentCliJob: vi.fn(async () => job()),
      installAgentCli: vi.fn(async () => job()),
      upgradeAgentCli: vi.fn(async () => job()),
      act: vi.fn(async () => undefined),
      // Bee 卡片读自己的配置（这几个用例不看它，一直在读）
      runtimeConfig: vi.fn(() => new Promise(() => undefined)),
      runtimeModels: vi.fn(() => new Promise(() => undefined)),
    } as unknown as LocalAgentsState;
    const noop = () => undefined;
    render(
      <AgentSetupDialog
        agentAccess={options.access ?? "full"}
        agentConnected={false}
        agentDialogCloseRef={{ current: null }}
        agentDialogRef={{ current: null }}
        agentProvider={options.provider}
        agentProviderChosen={options.chosen}
        agentStep={options.access ? 2 : 1}
        agentStepHeadingRef={{ current: null }}
        base="http://127.0.0.1:8787"
        chooseAgentAccess={chooseAgentAccess}
        closeAgentDialog={closeAgentDialog}
        copiedCommand={undefined}
        copyCommand={async () => undefined}
        copyError={undefined}
        goToAgentStep={noop}
        local={local}
        meta={undefined}
        openRuntimeSettings={openRuntimeSettings}
        roomId="general"
        setAgentConnected={noop}
        setAgentProvider={noop}
        setAgentProviderChosen={noop}
        takenAgentNames={new Set()}
        username="rd"
      />,
    );
    return { openRuntimeSettings, chooseAgentAccess, closeAgentDialog };
  }

  it.each(["Escape", "Tab", "再次点击", "点空白处"])(
    "用 %s 收起连接信息，只关闭一层并回焦",
    async (action) => {
      const { closeAgentDialog } = renderDialog({
        provider: "claude",
        chosen: true,
        access: "read-only",
      });
      const button = screen.getByRole("button", { name: "查看连接信息" });
      fireEvent.click(button);
      const panel = await screen.findByRole("dialog", { name: "查看连接信息" });
      await waitFor(() => expect(document.activeElement).toBe(panel));
      expect(panel.textContent).toContain("http://127.0.0.1:8787/mcp");
      if (action === "再次点击") fireEvent.click(button);
      else if (action === "点空白处") fireEvent.pointerDown(document.body);
      else fireEvent.keyDown(panel, { key: action });
      expect(screen.queryByRole("dialog", { name: "查看连接信息" })).toBeNull();
      expect(document.activeElement).toBe(button);
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(closeAgentDialog).not.toHaveBeenCalled();
    },
  );

  it("只允许设备名省略，保留启动人数，连接信息能查看完整设备名", async () => {
    const hostLabel = "engineering-macbook-pro-staging";
    renderDialog({ provider: "claude", chosen: true, access: "read-only", hostLabel });
    for (let i = 0; i < 2; i++)
      fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    const start = screen.getByRole("button", { name: `在 ${hostLabel} 上启动 ×3` });
    expect(within(start).getByText(hostLabel).textContent).toBe(hostLabel);
    expect(screen.getByRole("button", { name: "上一步" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "查看连接信息" }));
    const panel = await screen.findByRole("dialog", { name: "查看连接信息" });
    expect(within(panel).getByRole("heading", { name: hostLabel })).toBeTruthy();
  });

  it("keeps the batch and its retry action visible until the outstanding creation settles", async () => {
    let reject!: (error: Error) => void;
    const create = vi.fn<LocalAgentsState["create"]>().mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const { closeAgentDialog } = renderDialog({
      provider: "claude",
      chosen: true,
      access: "read-only",
      create,
    });
    fireEvent.click(screen.getByRole("button", { name: "添加同类 Agent" }));
    fireEvent.click(screen.getByRole("button", { name: /在本机启动 ×2/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    const close = screen.getByRole("button", { name: "关闭" });
    const backdrop = screen.getByRole("button", { name: "关闭 Agent 接入弹窗" });
    for (const button of [close, backdrop, screen.getByRole("button", { name: "上一步" })]) {
      expect(button).toHaveProperty("disabled", true);
      fireEvent.click(button);
    }
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeAgentDialog).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("暂时无法接入")));
    expect((await screen.findByRole("alert")).textContent).toBe("暂时无法接入");
    expect(screen.getByRole("button", { name: /重试剩余 2 个/ })).toHaveProperty("disabled", false);
    expect(dialog.getAttribute("aria-busy")).toBe("false");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeAgentDialog).toHaveBeenCalledOnce();
    fireEvent.click(close);
    expect(closeAgentDialog).toHaveBeenCalledTimes(2);
  });

  const next = () => screen.getByRole("button", { name: /下一步/ }) as HTMLButtonElement;

  it("won't go on with a CLI that isn't installed, even if it was picked before", async () => {
    renderDialog({ provider: "openclaw", chosen: true });
    expect(next().disabled).toBe(true);
    expect(screen.getAllByRole("radio").every((radio) => radio.ariaChecked === "false")).toBe(true);
    // 底部链接也不再出现「去安装 OpenClaw」：没装的在卡片上就能装
    expect(screen.queryByText(/去安装 OpenClaw/)).toBeNull();
    expect(screen.getByRole("button", { name: "升级 Agent 或调整配置" })).toBeTruthy();
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });

  it("goes on with an installed CLI and points the link at its settings", async () => {
    const { openRuntimeSettings } = renderDialog({ provider: "claude", chosen: true });
    expect(next().disabled).toBe(false);
    expect(screen.getByRole("radio", { name: /Claude Code/ }).ariaChecked).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /升级或调整 Claude Code 的配置/ }));
    expect(openRuntimeSettings).toHaveBeenCalledWith("claude");
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });
  it("won't go on with a CLI that was picked before and now won't run", async () => {
    renderDialog({
      provider: "codex",
      chosen: true,
      providers: providersWithout("openclaw").map((item) =>
        item.provider === "codex"
          ? { ...item, installed: false, version: null, path: "/x/codex", error: "exit code 126" }
          : item,
      ),
    });
    expect(next().disabled).toBe(true);
    expect(screen.queryByRole("radio", { name: /Codex CLI/ })).toBeNull();
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });

  it("won't go on with a CLI that was picked before and is now too old", async () => {
    renderDialog({
      provider: "kimi",
      chosen: true,
      providers: providersWithout("openclaw").map((item) =>
        item.provider === "kimi"
          ? { ...item, version: "2.4.1", tooOld: { required: "2.5.0", current: "2.4.1" } }
          : item,
      ),
    });
    expect(next().disabled).toBe(true);
    expect(screen.queryByRole("radio", { name: /Kimi Code/ })).toBeNull();
    expect(screen.getAllByRole("radio").every((radio) => radio.ariaChecked === "false")).toBe(true);
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });

  it.each(["hermes", "mcode"] as const)(
    "requires an explicit access choice even if the previous runtime had full access (%s)",
    async (provider) => {
      const { chooseAgentAccess } = renderDialog({ provider, chosen: true, access: "full" });
      const launch = screen.getByRole("button", { name: "在本机启动" });
      expect(launch).toHaveProperty("disabled", true);
      const access = screen.getByRole("combobox", { name: "权限" });
      expect(access.textContent).toBe("请选择权限");
      fireEvent.click(access);
      expect(screen.queryByRole("option", { selected: true })).toBeNull();
      fireEvent.click(screen.getByRole("option", { name: /^完全访问/ }));
      expect(chooseAgentAccess).toHaveBeenCalledWith("full");
      await waitFor(() => expect(launch).toHaveProperty("disabled", false));
    },
  );

  it("filters runtimes by label or CLI name without accepting a hidden choice", async () => {
    renderDialog({ provider: "codex", chosen: true });
    await screen.findByRole("button", { name: "安装 OpenClaw" });
    const search = screen.getByRole("searchbox", { name: "过滤 Agent" });
    const filter = (value: string) => fireEvent.change(search, { target: { value } });
    for (const query of ["MiniMax", " MCODE "]) {
      filter(query);
      expect(screen.getAllByRole("radio")).toHaveLength(1);
      expect(screen.getByRole("radio", { name: /MiniMax Code/ }).tabIndex).toBe(0);
      expect(next().disabled).toBe(true);
    }
    filter("not-a-provider");
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    filter("");
    expect(next().disabled).toBe(false);
    expect(screen.getByRole("radio", { checked: true }).dataset.provider).toBe("codex");
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });

  it.each(["hermes", "mcode"] as const)(
    "does not silently grant write access when switching to %s from read-only",
    (provider) => {
      const { chooseAgentAccess } = renderDialog({ provider, chosen: true, access: "read-only" });
      const launch = screen.getByRole("button", { name: "在本机启动" });
      expect(launch).toHaveProperty("disabled", true);
      const access = screen.getByRole("combobox", { name: "权限" });
      access.focus();
      fireEvent.click(access);
      expect(screen.getAllByRole("option")).toHaveLength(2);
      expect(screen.queryByRole("option", { name: /只读/ })).toBeNull();
      expect(screen.getByText(/终端命令不受工作目录限制/)).toBeTruthy();
      expect(chooseAgentAccess).not.toHaveBeenCalled();
      fireEvent.keyDown(access, { key: "End" });
      fireEvent.keyDown(access, { key: "Enter" });
      expect(document.activeElement).toBe(access);
      expect(chooseAgentAccess).toHaveBeenCalledWith("full");
    },
  );

  it("says Claude Code will bill the API key in the environment once it's picked", async () => {
    const withKey = providersWithout("openclaw").map((item) =>
      item.provider === "claude" ? { ...item, apiKeyEnv: "ANTHROPIC_API_KEY" } : item,
    );
    renderDialog({ provider: "claude", chosen: true, providers: withKey });
    const clis = screen.getByRole("group", { name: "第三方 CLI" });
    expect(
      within(clis).getByText(/环境里有 ANTHROPIC_API_KEY.*按 API key 计费，不走订阅/),
    ).toBeTruthy();
    // 只是提示，照样能下一步
    expect(next().disabled).toBe(false);
    await screen.findByRole("button", { name: "安装 OpenClaw" });
    cleanup();
    // 没选中 Claude Code、或者环境里没有 key 时不说
    renderDialog({ provider: "codex", chosen: true, providers: withKey });
    expect(screen.queryByText(/ANTHROPIC_API_KEY/)).toBeNull();
    await screen.findByRole("button", { name: "安装 OpenClaw" });
    cleanup();
    renderDialog({ provider: "claude", chosen: true });
    expect(screen.queryByText(/ANTHROPIC_API_KEY/)).toBeNull();
    await screen.findByRole("button", { name: "安装 OpenClaw" });
  });

  it.each([
    ["qoder", /^Qoder CLI(?! 国内版)/, /qodercli login/],
    ["qodercn", /Qoder CLI 国内版/, /qoderclicn login/],
    ["kimi", /Kimi Code/, /kimi login/],
    ["dsh", /DeepSeek Harness/, /不用登录.*DEEPSEEK_API_KEY/],
    ["qwen", /Qwen Code/, /输入 \/auth 选一个服务商.*OPENAI_API_KEY/],
    ["codebuddy", /CodeBuddy/, /输入 \/login 登录 CodeBuddy 账号.*CODEBUDDY_API_KEY/],
    ["mcode", /MiniMax Code/, /mcode login/],
    ["hermes", /Hermes Agent/, /hermes setup.*hermes acp --check/],
    ["kiro", /Kiro CLI/, /kiro-cli login.*KIRO_API_KEY/],
  ] as const)(
    "lists %s with its own logo and says how to log in once picked",
    async (provider, label, hint) => {
      renderDialog({ provider, chosen: true });
      const radio = screen.getByRole("radio", { name: label });
      expect(radio.ariaChecked).toBe("true");
      expect(radio.querySelector("[data-logo]")).toBeTruthy();
      // 登录说明接在「第三方 CLI」一组下面
      expect(
        within(screen.getByRole("group", { name: "第三方 CLI" })).getByText(hint),
      ).toBeTruthy();
      expect(next().disabled).toBe(false);
      await screen.findByRole("button", { name: "安装 OpenClaw" });
    },
  );
});

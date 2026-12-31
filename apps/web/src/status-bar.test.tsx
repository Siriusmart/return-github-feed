// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCliJob,
  ImConnection,
  LocalPlugin,
  NetworkProxyState,
  Participant,
} from "@superhive/protocol";
import type { AgentCliWithAgents, LocalAgentsState, OwnerPasswordStatus } from "./local-agents";
import { setLocalePreference } from "./i18n";
import { JOB_POLL_MS } from "./agent-clis";
import { quotaRows } from "./quota-services";
import {
  StatusBar,
  agentCounts,
  agentsOf,
  filterLeadChoices,
  contextPercent,
  imSummary,
  imUpgradeTooltip,
  leadCacheState,
  pluginsSummary,
  pluginsTooltip,
  type StatusBarProps,
} from "./status-bar";
import { resetUpdateCenter, updateCenter } from "./update-center";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  resetUpdateCenter();
  delete window.superhiveDesktop;
});

const now = "2026-11-26T06:00:00.000Z";

function agent(username: string, status: Participant["status"], extra: Partial<Participant> = {}) {
  return {
    id: crypto.randomUUID(),
    roomId: "build",
    username,
    type: "agent",
    status,
    joinedAt: now,
    lastSeenAt: now,
    ...extra,
  } as Participant;
}

function connection(status: ImConnection["status"], extra: Partial<ImConnection> = {}) {
  return {
    id: crypto.randomUUID(),
    roomId: "build",
    channel: "feishu",
    ownerName: "rd",
    label: "SuperHive",
    status,
    level: "mentions",
    ...extra,
  } as ImConnection;
}

describe("agentCounts", () => {
  it("只数 Agent：离线不算在线，忙碌单独数", () => {
    const people = [
      agent("a", "online"),
      agent("b", "busy"),
      agent("c", "offline"),
      { ...agent("rd", "online"), type: "human" } as Participant,
    ];
    expect(agentCounts(people)).toEqual({ total: 3, online: 2, busy: 1 });
  });
});

describe("contextPercent", () => {
  it("按自动压缩阈值算百分比，最多 100，不知道阈值时没有", () => {
    const context = { contextTokens: 50_000, compactWindow: 200_000 };
    expect(contextPercent(agent("a", "online", { context } as Partial<Participant>))).toBe(25);
    expect(
      contextPercent(
        agent("a", "online", {
          context: { contextTokens: 300_000, compactWindow: 200_000 },
        } as Partial<Participant>),
      ),
    ).toBe(100);
    expect(
      contextPercent(
        agent("a", "online", { context: { contextTokens: 1 } } as Partial<Participant>),
      ),
    ).toBeUndefined();
    expect(contextPercent(undefined)).toBeUndefined();
  });
});

describe("leadCacheState", () => {
  const at = Date.parse(now);
  const expires = (ms: number) => ({ cacheExpiresAt: new Date(at + ms).toISOString() });
  it("充足、不到 5 分钟临期、到点才算过期；不知道有效期返回 undefined", () => {
    expect(leadCacheState(expires(23.5 * 60_000), at)).toEqual({ tone: "ok", minutes: 23 });
    expect(leadCacheState(expires(4 * 60_000 + 59_000), at)).toEqual({
      tone: "warning",
      minutes: 4,
    });
    // 最后不到一分钟还没过期，不提前标成过期
    expect(leadCacheState(expires(30_000), at)).toEqual({ tone: "warning", minutes: 0 });
    expect(leadCacheState(expires(0), at)).toEqual({ tone: "expired", minutes: 0 });
    expect(leadCacheState(expires(-60_000), at)).toEqual({ tone: "expired", minutes: 0 });
    expect(leadCacheState({}, at)).toBeUndefined();
    expect(leadCacheState({ cacheExpiresAt: "bad" }, at)).toBeUndefined();
    expect(leadCacheState(undefined, at)).toBeUndefined();
  });
});

describe("imSummary", () => {
  it("要处理的优先，其次连接中，再是已连上的渠道", () => {
    expect(imSummary(undefined)).toBeUndefined();
    expect(imSummary([])?.tone).toBe("pending");
    expect(imSummary([connection("connected"), connection("error")])).toMatchObject({
      tone: "warning",
    });
    expect(imSummary([connection("connected"), connection("connecting")])?.tone).toBe("pending");
    expect(imSummary([connection("connected")])).toEqual({
      tone: "ok",
      label: "飞书",
      channels: ["feishu"],
    });
    const broken = connection("connected", { attention: "relogin" });
    expect(imSummary([connection("connected"), broken, connection("error")])).toMatchObject({
      tone: "warning",
      label: "IM 需要处理",
      problems: [broken, expect.objectContaining({ status: "error" })],
    });
  });

  it("连着、只是能更新授权：提示态，渠道照常显示，排在要处理和连接中后面", () => {
    const old = connection("connected", { missingCapabilities: ["groupEvents"] });
    const fine = connection("connected");
    // 只缺授权：info，带上能更新的那条
    expect(imSummary([fine, old])).toEqual({
      tone: "info",
      label: "飞书",
      channels: ["feishu"],
      upgrades: [old],
    });
    // 又有出错的：先处理出错的，不提更新授权
    const broken = connection("error");
    const withProblem = imSummary([old, broken]);
    expect(withProblem).toMatchObject({ tone: "warning", problems: [broken] });
    expect(withProblem?.upgrades).toBeUndefined();
    // 推送失败、要重新扫码也算要处理
    expect(
      imSummary([
        connection("connected", { attention: "push_failing", missingCapabilities: ["x"] }),
      ])?.tone,
    ).toBe("warning");
    // 连接中、全部暂停时照旧
    expect(imSummary([old, connection("connecting")])?.tone).toBe("pending");
    expect(imSummary([connection("paused", { missingCapabilities: ["groupEvents"] })])).toEqual({
      tone: "pending",
      label: "IM 已暂停",
    });
    // 暂停的那条不算能更新：其余正常就是 ok
    expect(
      imSummary([fine, connection("paused", { missingCapabilities: ["groupEvents"] })])?.tone,
    ).toBe("ok");
    // 飞书加微信：渠道都列出来，只有飞书那条算能更新
    const wechat = connection("connected", { channel: "wechat", label: "个人微信" });
    expect(imSummary([old, wechat])).toMatchObject({
      tone: "info",
      label: "飞书、个人微信",
      upgrades: [old],
    });
  });

  it("更新授权的悬停提示：一条时写明哪个机器人缺什么，几条时合并说", () => {
    const zbot = connection("connected", {
      label: "ZBot",
      missingCapabilities: ["groupEvents", "cardCallbacks", "groupAllMessages"],
    });
    expect(imUpgradeTooltip([zbot])).toBe(
      "飞书「ZBot」还没开通群自动接入、卡片按钮、群里全部消息：点一下扫码更新授权",
    );
    const ddd = connection("connected", {
      label: "DDD",
      missingCapabilities: ["groupAllMessages", "futureThing"],
    });
    // 重复的只说一次；网页认不出的能力用能力名本身
    expect(imUpgradeTooltip([zbot, ddd])).toBe(
      "2 个连接可以更新授权，开通群自动接入、卡片按钮、群里全部消息、futureThing：点开逐个更新",
    );
    // 只缺收群里其他机器人消息的旧连接
    const bots = connection("connected", {
      label: "D的意志",
      missingCapabilities: ["groupBotMessages"],
    });
    expect(imUpgradeTooltip([bots])).toBe(
      "飞书「D的意志」还没开通群里其他机器人的消息：点一下扫码更新授权",
    );
  });
});

describe("pluginsSummary / pluginsTooltip", () => {
  it("汇总各状态数量，待批准和不能加载合算为提醒角标并写出精确提示", () => {
    const empty = pluginsSummary([]);
    expect(empty).toEqual({ total: 0, enabled: 0, needsApproval: 0, invalid: 0, attention: 0 });
    expect(pluginsTooltip(empty)).toBe("安装、批准和管理插件");

    const enabled = pluginsSummary([{ state: "enabled" }, { state: "enabled" }]);
    expect(enabled).toEqual({ total: 2, enabled: 2, needsApproval: 0, invalid: 0, attention: 0 });
    expect(pluginsTooltip(enabled)).toBe("已启用 2 个插件：点开管理");

    const pending = pluginsSummary([{ state: "enabled" }, { state: "needs-approval" }]);
    expect(pending).toEqual({ total: 2, enabled: 1, needsApproval: 1, invalid: 0, attention: 1 });
    expect(pluginsTooltip(pending)).toBe("1 个插件待批准：点开查看");

    const broken = pluginsSummary([{ state: "invalid" }, { state: "invalid" }]);
    expect(broken).toEqual({ total: 2, enabled: 0, needsApproval: 0, invalid: 2, attention: 2 });
    expect(pluginsTooltip(broken)).toBe("2 个插件不能加载：点开查看");

    const mixed = pluginsSummary([
      { state: "enabled" },
      { state: "needs-approval" },
      { state: "needs-approval" },
      { state: "invalid" },
    ]);
    expect(mixed).toEqual({ total: 4, enabled: 1, needsApproval: 2, invalid: 1, attention: 3 });
    expect(pluginsTooltip(mixed)).toBe("2 个插件待批准、1 个不能加载：点开查看");
  });
});

function fakeLocal(extra: Partial<LocalAgentsState> = {}): LocalAgentsState {
  const proxy: NetworkProxyState = {
    mode: "system",
    url: "http://127.0.0.1:7890",
    effective: { url: "http://127.0.0.1:7890" },
  } as NetworkProxyState;
  return {
    enabled: true,
    canManage: true,
    networkProxy: vi.fn(async () => proxy),
    updateNetworkProxy: vi.fn(async (input: { mode: NetworkProxyState["mode"] }) => ({
      ...proxy,
      mode: input.mode,
    })),
    ...extra,
  } as unknown as LocalAgentsState;
}

function renderBar(overrides: Partial<StatusBarProps> = {}) {
  const props: StatusBarProps = {
    connectionState: "online",
    meta: undefined,
    participants: [agent("rd-claude", "busy"), agent("rd-codex", "online")],
    leadAgentName: "rd-claude",
    isOwner: true,
    local: { enabled: false } as unknown as LocalAgentsState,
    openAgentTasks: vi.fn(),
    openSettings: vi.fn(),
    openRuntimeHub: vi.fn(),
    openProxySettings: vi.fn(),
    settingsOpen: false,
    messageNotifications: "mentions",
    updateMessageNotifications: vi.fn(async () => undefined),
    sendShortcut: "modifier-enter",
    setSendShortcut: vi.fn(),
    themePreference: "system",
    setThemePreference: vi.fn(),
    interfaceDensity: "comfortable",
    setInterfaceDensity: vi.fn(),
    localePreference: "system",
    hide: vi.fn(),
    ...overrides,
  };
  const view = render(<StatusBar {...props} />);
  return Object.assign(props, {
    rerender: (next: Partial<StatusBarProps>) => view.rerender(<StatusBar {...props} {...next} />),
  });
}

describe("StatusBar", () => {
  it("左边显示连接和 Agent 数，点 Agent 数打开任务面板", () => {
    const props = renderBar();
    expect(screen.getByRole("contentinfo", { name: "状态栏" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hive 连接：已连接" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /2 个 Agent 在线、1 个正在执行任务/ }));
    expect(props.openAgentTasks).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" })).toBeTruthy();
  });

  it("房主点主 Agent 能直接换成房间里别的 Agent；访客没有切换", () => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent });
    fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
    // 先只有一个入口，点了才列出 Agent
    expect(screen.queryByRole("listbox", { name: "切换主 Agent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
    const group = screen.getByRole("listbox", { name: "切换主 Agent" });
    expect(group).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /rd-codex/ }));
    expect(setLeadAgent).toHaveBeenCalledWith("rd-codex");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    renderBar({ setLeadAgent: undefined });
    fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
    expect(screen.queryByRole("button", { name: /切换主 Agent/ })).toBeNull();
  });

  it("没有主 Agent 时房主能在状态栏里选一个", () => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent, leadAgentName: undefined });
    fireEvent.click(screen.getByRole("button", { name: /这个房间还没有主 Agent/ }));
    fireEvent.click(screen.getByRole("option", { name: /rd-claude/ }));
    expect(setLeadAgent).toHaveBeenCalledWith("rd-claude");
  });

  it("自动设的主 Agent 名字后面标「自动」，详情里写明是自动设的", () => {
    renderBar({ leadAuto: true });
    const trigger = screen.getByRole("button", { name: "主 Agent rd-claude（自动设的）：忙碌" });
    expect(trigger.textContent).toContain("自动");
    fireEvent.click(trigger);
    expect(screen.getByText("自动（第一个加入的 Agent）")).toBeTruthy();
    cleanup();
    renderBar();
    const manual = screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" });
    expect(manual.textContent).not.toContain("自动");
    fireEvent.click(manual);
    expect(screen.getByText("房主指定")).toBeTruthy();
  });

  it("手动设的主 Agent 被删后，「设主 Agent」先给建议人选：在线的本机 Agent 优先", () => {
    const setLeadAgent = vi.fn();
    renderBar({
      setLeadAgent,
      leadAgentName: "gone",
      participants: [
        agent("remote", "online", { joinedAt: "2026-11-26T05:00:00.000Z" }),
        agent("offline-local", "offline"),
        agent("local", "busy"),
      ],
      local: fakeLocal({
        agents: [{ name: "local" }, { name: "offline-local" }],
      } as unknown as Partial<LocalAgentsState>),
    });
    fireEvent.click(screen.getByRole("button", { name: /主 Agent gone 已不在这个房间/ }));
    expect(screen.getByText("主 Agent gone 已不在这个房间，请重新选择。")).toBeTruthy();
    expect(screen.getByText("建议：local")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "设为主 Agent" }));
    expect(setLeadAgent).toHaveBeenCalledWith("local");
  });

  it("没有本机 Agent 时建议最先加入的在线 Agent", () => {
    renderBar({
      setLeadAgent: vi.fn(),
      leadAgentName: undefined,
      participants: [
        agent("late", "online", { joinedAt: "2026-11-26T07:00:00.000Z" }),
        agent("early", "online", { joinedAt: "2026-11-26T05:00:00.000Z" }),
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: /这个房间还没有主 Agent/ }));
    expect(screen.getByText("建议：early")).toBeTruthy();
  });

  it("改发送方式：弹出单选、写进 localStorage，Esc 关掉并把焦点还给按钮", () => {
    const props = renderBar();
    const trigger = screen.getByRole("button", { name: "发送消息的快捷键" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "发送消息的快捷键" });
    // 默认的「Enter 发送」排最上面，「推荐」标在它上面
    const radios = within(dialog).getAllByRole("radio");
    expect(radios[0]!.textContent).toContain("Enter 发送");
    expect(radios[0]!.textContent).toContain("推荐，Shift+Enter 换行");
    expect(radios[1]!.textContent).toContain("组合键发送");
    expect(radios[1]!.textContent).not.toContain("推荐");
    fireEvent.click(screen.getByRole("radio", { name: /Enter 发送/ }));
    expect(props.setSendShortcut).toHaveBeenCalledWith("enter");
    expect(localStorage.getItem("superhive.send-shortcut")).toBe("enter");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("外观菜单改主题和密度，也能隐藏状态栏", () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "外观：主题、密度和语言" }));
    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(props.setThemePreference).toHaveBeenCalledWith("dark");
    fireEvent.click(screen.getByRole("radio", { name: "紧凑" }));
    expect(props.setInterfaceDensity).toHaveBeenCalledWith("compact");
    fireEvent.click(screen.getByRole("button", { name: /隐藏状态栏/ }));
    expect(props.hide).toHaveBeenCalled();
  });

  it("最右边的「导览」从头重看界面导览；没给 replayTour 时不出", () => {
    const props = renderBar({ replayTour: vi.fn() });
    const replay = screen.getByRole("button", { name: "重新看一遍界面导览" });
    expect(replay.textContent).toContain("导览");
    // 排在「通知 · 发送 · 外观」后面，是状态栏右边最后一项
    const end = replay.closest(".status-bar-group.end");
    expect(end?.lastElementChild).toBe(replay);
    fireEvent.click(replay);
    expect(props.replayTour).toHaveBeenCalledTimes(1);

    cleanup();
    renderBar();
    expect(screen.queryByRole("button", { name: "重新看一遍界面导览" })).toBeNull();
  });

  it("菜单里 ↓ 在选项之间移动", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "消息通知" }));
    const dialog = screen.getByRole("dialog", { name: "消息通知" });
    const radios = screen.getAllByRole("radio");
    expect(document.activeElement).toBe(screen.getByRole("radio", { checked: true }));
    const index = radios.indexOf(document.activeElement as HTMLElement);
    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[(index + 1) % radios.length]);
  });

  it("本机房主才看到代理；切代理调同一个接口", async () => {
    const local = fakeLocal();
    renderBar({ local });
    const proxy = await screen.findByRole("button", { name: "本机 Agent 的网络代理" });
    expect(proxy.textContent).toContain("跟随系统");
    fireEvent.click(proxy);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /不用代理/ }));
    });
    expect(local.updateNetworkProxy).toHaveBeenCalledWith({ mode: "none" });
  });

  it("没设房主密码时状态栏有入口：点了打开设置 → 设备；设好了关掉设置就收起，访客没有也不去读", async () => {
    let status: OwnerPasswordStatus = { set: false };
    const ownerPasswordStatus = vi.fn(async () => status);
    const props = renderBar({ local: fakeLocal({ mode: "local", ownerPasswordStatus }) });
    const entry = await screen.findByRole("button", { name: /设了房主密码，手机、iPad/ });
    expect(entry.textContent).toContain("未设房主密码");
    fireEvent.click(entry);
    expect(props.openSettings).toHaveBeenCalledWith("devices");
    // 在设置里设好了，关掉设置弹窗：重新查，入口收起
    status = { set: true, updatedAt: new Date().toISOString() };
    props.rerender({ settingsOpen: true });
    props.rerender({ settingsOpen: false });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /设了房主密码，手机、iPad/ })).toBeNull(),
    );
    expect(ownerPasswordStatus).toHaveBeenCalledTimes(2);
    cleanup();

    // 访客（本机功能不可用）：没有这一项，也不去读
    const guest = vi.fn(async () => ({ set: false }));
    renderBar({
      local: fakeLocal({ enabled: false, canManage: false, ownerPasswordStatus: guest }),
    });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /未设房主密码/ })).toBeNull();
    expect(guest).not.toHaveBeenCalled();
  });

  it("房主（本机或房主设备）才看到「MCP · 技能」，点开直接是 MCP 与技能大面板", async () => {
    const runtimeOverview = vi.fn(async () => ({
      providers: [],
      mcp: [{ name: "docs", entries: [] }],
      skills: [
        { name: "pdf", entries: [] },
        { name: "lark", entries: [] },
      ],
    }));
    const props = renderBar({ local: fakeLocal({ mode: "local", runtimeOverview }) });
    const item = await screen.findByRole("button", {
      name: "给这台电脑上的各个 CLI 装 MCP、管理技能",
    });
    expect(item.textContent).toContain("MCP 1 · 技能 2");
    fireEvent.click(item);
    expect(props.openRuntimeHub).toHaveBeenCalled();
    expect(props.openSettings).not.toHaveBeenCalled();
    cleanup();

    // 房主凭据登录的其他设备：和本机一样有这一项
    const remote = vi.fn(runtimeOverview);
    renderBar({ local: fakeLocal({ mode: "device", runtimeOverview: remote }) });
    expect(
      await screen.findByRole("button", { name: "给这台电脑上的各个 CLI 装 MCP、管理技能" }),
    ).toBeTruthy();
    expect(remote).toHaveBeenCalled();
    cleanup();

    // 不是房主（本机功能不可用）：没有这一项，也不去读
    const guest = vi.fn(runtimeOverview);
    renderBar({ local: fakeLocal({ enabled: false, canManage: false, runtimeOverview: guest }) });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /MCP、管理技能/ })).toBeNull();
    expect(guest).not.toHaveBeenCalled();
  });

  it("有 MCP 测出来用不了时入口带计数角标，点了打开面板并定位到第一个；都正常时不显示", async () => {
    const health = (ok: boolean) =>
      ok
        ? { ok: true as const, tools: 3, tokens: 900, checkedAt: 1 }
        : { ok: false as const, problem: "auth" as const, reason: "HTTP 401", checkedAt: 1 };
    const runtimeOverview = vi.fn(async () => ({
      providers: [],
      mcp: [
        { name: "context7", entries: [], health: health(true) },
        { name: "github", entries: [], health: health(false) },
        { name: "linear", entries: [], health: { ...health(false), problem: "unreachable" } },
        { name: "memory", entries: [] },
      ],
      skills: [],
    }));
    const props = renderBar({
      local: fakeLocal({ mode: "local", runtimeOverview } as Partial<LocalAgentsState>),
    });
    const item = await screen.findByRole("button", { name: "2 个 MCP 用不了：点开查看" });
    expect(item.className).toContain("warning");
    expect(item.querySelector(".status-item-badge")?.textContent).toBe("2");
    fireEvent.click(item);
    expect(props.openRuntimeHub).toHaveBeenCalledWith("github");
    cleanup();

    const fine = vi.fn(async () => ({
      providers: [],
      mcp: [{ name: "context7", entries: [], health: health(true) }],
      skills: [],
    }));
    renderBar({
      local: fakeLocal({ mode: "local", runtimeOverview: fine } as Partial<LocalAgentsState>),
    });
    const quiet = await screen.findByRole("button", {
      name: "给这台电脑上的各个 CLI 装 MCP、管理技能",
    });
    expect(quiet.querySelector(".status-item-badge")).toBeNull();
    expect(quiet.className).not.toContain("warning");
  });

  it("房主（本机、房主设备或关闭本机 Agent 时）在「MCP · 技能」旁看到「插件 N」，点开直达设置插件页", async () => {
    const pluginItem = (id: string, state: LocalPlugin["state"]): LocalPlugin =>
      ({ id, dir: `/plugins/${id}`, requested: [], mcpServers: [], state }) as LocalPlugin;
    const runtimeOverview = vi.fn(async () => ({
      providers: [],
      mcp: [{ name: "docs", entries: [] }],
      skills: [],
    }));
    const plugins = vi.fn(async () => ({
      dir: "/plugins",
      mcpProviders: [],
      plugins: [pluginItem("dice", "enabled"), pluginItem("kanban", "enabled")],
    }));
    const props = renderBar({
      local: fakeLocal({ mode: "local", ownerAccess: true, runtimeOverview, plugins }),
    });
    const mcpItem = await screen.findByRole("button", {
      name: "给这台电脑上的各个 CLI 装 MCP、管理技能",
    });
    const item = await screen.findByRole("button", { name: "已启用 2 个插件：点开管理" });
    expect(item.textContent).toContain("插件 2");
    expect(item.className).toContain("status-plugins");
    expect(item.className).not.toContain("warning");
    expect(item.querySelector(".status-item-badge")).toBeNull();
    // 紧挨在「MCP · 技能」之后
    expect(mcpItem.nextElementSibling).toBe(item);
    fireEvent.click(item);
    expect(props.openSettings).toHaveBeenCalledWith("plugins");
    expect(props.openRuntimeHub).not.toHaveBeenCalled();
    cleanup();
    // 英文模式下独立键「插件 {count}」译为 "Plugins 2"，不被技能面板的「插件 {0}」覆盖
    setLocalePreference("en");
    try {
      renderBar({
        local: fakeLocal({ mode: "local", ownerAccess: true, runtimeOverview, plugins }),
      });
      const enItem = await screen.findByRole("button", {
        name: "2 plugins enabled: click to manage",
      });
      expect(enItem.textContent).toContain("Plugins 2");
    } finally {
      setLocalePreference("system");
      cleanup();
    }

    // 房主设备模式：同样显示
    const remotePlugins = vi.fn(async () => ({ dir: "/plugins", mcpProviders: [], plugins: [] }));
    renderBar({
      local: fakeLocal({ mode: "device", ownerAccess: true, plugins: remotePlugins }),
    });
    const empty = await screen.findByRole("button", { name: "安装、批准和管理插件" });
    expect(empty.textContent).toContain("插件 0");
    expect(empty.querySelector(".status-item-badge")).toBeNull();
    cleanup();

    // 关闭本机 Agent（--no-local-agents）但仍是房主：与「设置 → 插件」一致，照常显示
    const ownerOnlyPlugins = vi.fn(async () => ({
      dir: "/plugins",
      mcpProviders: [],
      plugins: [pluginItem("dice", "enabled")],
    }));
    renderBar({
      local: fakeLocal({
        enabled: false,
        canManage: false,
        ownerAccess: true,
        plugins: ownerOnlyPlugins,
      }),
    });
    expect(await screen.findByRole("button", { name: "已启用 1 个插件：点开管理" })).toBeTruthy();
    cleanup();

    // 访客：不显示也不请求
    const guestPlugins = vi.fn(plugins);
    renderBar({
      local: fakeLocal({
        enabled: false,
        canManage: false,
        ownerAccess: false,
        plugins: guestPlugins,
      }),
    });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /插件/ })).toBeNull();
    expect(guestPlugins).not.toHaveBeenCalled();
  });

  it("插件待批准或加载异常时标黄带角标，随 pluginsVersion 与关闭设置刷新；旧版 Server（404）隐藏", async () => {
    const pluginItem = (id: string, state: LocalPlugin["state"]): LocalPlugin =>
      ({ id, dir: `/plugins/${id}`, requested: [], mcpServers: [], state }) as LocalPlugin;
    const state: { list: LocalPlugin[]; rejectStatus?: number } = {
      list: [
        pluginItem("dice", "enabled"),
        pluginItem("kanban", "needs-approval"),
        pluginItem("broken", "invalid"),
      ],
    };
    const plugins = vi.fn(async () => {
      if (state.rejectStatus)
        throw Object.assign(new Error("Not Found"), { status: state.rejectStatus });
      return { dir: "/plugins", mcpProviders: [], plugins: state.list };
    });
    const local = fakeLocal({ mode: "local", ownerAccess: true, plugins });
    const bar = renderBar({ local, pluginsVersion: 0, settingsOpen: false });

    const warningItem = await screen.findByRole("button", {
      name: "1 个插件待批准、1 个不能加载：点开查看",
    });
    expect(warningItem.textContent).toContain("插件 3");
    expect(warningItem.className).toContain("warning");
    expect(warningItem.querySelector(".status-item-badge")?.textContent).toBe("2");

    // 收到 plugins.changed（pluginsVersion 递增）：实时刷新并清除角标
    state.list = [pluginItem("dice", "enabled"), pluginItem("kanban", "enabled")];
    bar.rerender({ local, pluginsVersion: 1, settingsOpen: false });
    const okItem = await screen.findByRole("button", { name: "已启用 2 个插件：点开管理" });
    expect(okItem.textContent).toContain("插件 2");
    expect(okItem.className).not.toContain("warning");
    expect(okItem.querySelector(".status-item-badge")).toBeNull();

    // 打开设置期间不重复请求；关上设置后刷新最新状态
    plugins.mockClear();
    state.list = [pluginItem("dice", "needs-approval")];
    bar.rerender({ local, pluginsVersion: 2, settingsOpen: true });
    await act(async () => undefined);
    expect(plugins).not.toHaveBeenCalled();

    bar.rerender({ local, pluginsVersion: 2, settingsOpen: false });
    const pendingAfterClose = await screen.findByRole("button", {
      name: "1 个插件待批准：点开查看",
    });
    expect(pendingAfterClose.querySelector(".status-item-badge")?.textContent).toBe("1");

    // Server 关闭插件（404）：自动隐藏
    state.rejectStatus = 404;
    bar.rerender({ local, pluginsVersion: 3, settingsOpen: false });
    await waitFor(() => expect(screen.queryByRole("button", { name: /插件/ })).toBeNull());
  });

  it("插件列表旧请求晚到时不覆盖新结果，失去房主权限后立即隐藏", async () => {
    const pluginItem = (id: string, state: LocalPlugin["state"]): LocalPlugin =>
      ({ id, dir: `/plugins/${id}`, requested: [], mcpServers: [], state }) as LocalPlugin;
    let resolveFirst!: (value: { dir: string; mcpProviders: []; plugins: LocalPlugin[] }) => void;
    let calls = 0;
    const plugins = vi.fn(
      () =>
        new Promise<{ dir: string; mcpProviders: []; plugins: LocalPlugin[] }>((resolve) => {
          calls += 1;
          if (calls === 1) {
            resolveFirst = resolve;
          } else {
            resolve({
              dir: "/plugins",
              mcpProviders: [],
              plugins: [pluginItem("dice", "enabled")],
            });
          }
        }),
    );
    const local = fakeLocal({ mode: "local", ownerAccess: true, plugins });
    const bar = renderBar({ local, pluginsVersion: 0, settingsOpen: false });
    bar.rerender({ local, pluginsVersion: 1, settingsOpen: false });

    expect(await screen.findByRole("button", { name: "已启用 1 个插件：点开管理" })).toBeTruthy();

    // 第一次（旧）请求晚到，不应把状态覆盖成待批准
    await act(async () => {
      resolveFirst({
        dir: "/plugins",
        mcpProviders: [],
        plugins: [pluginItem("old", "needs-approval")],
      });
    });
    expect(screen.getByRole("button", { name: "已启用 1 个插件：点开管理" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /待批准/ })).toBeNull();

    // 失去房主权限后立即隐藏
    bar.rerender({
      local: fakeLocal({ enabled: false, canManage: false, ownerAccess: false, plugins }),
      pluginsVersion: 1,
      settingsOpen: false,
    });
    expect(screen.queryByRole("button", { name: /插件/ })).toBeNull();
  });

  it("IM 有要处理的连接时带计数角标，点了打开 IM 弹窗并定位到第一个", async () => {
    const broken = connection("connected", { attention: "relogin" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections: [connection("connected"), broken] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const open = vi.fn();
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const item = await screen.findByRole("button", { name: "1 个 IM 连接要处理：点开查看" });
      expect(item.textContent).toContain("IM 需要处理");
      expect(item.querySelector(".status-item-badge")?.textContent).toBe("1");
      fireEvent.click(item);
      expect(open).toHaveBeenCalledWith(broken.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("飞书连好时 IM 入口用飞书彩色标识，要处理时换回状态点", async () => {
    let connections = [connection("connected")];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const item = await screen.findByRole("button", { name: "IM 连接：飞书，点开管理" });
      expect(item.querySelector(".feishu-logo")).toBeTruthy();
      cleanup();
      connections = [connection("connected", { attention: "relogin" })];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() } });
      const broken = await screen.findByRole("button", { name: /IM 连接要处理/ });
      expect(broken.querySelector(".feishu-logo")).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("飞书能更新授权：标「可更新授权」加小点，不带角标；只有一条时点了直接进它的更新授权页", async () => {
    const old = connection("connected", {
      label: "ZBot",
      missingCapabilities: ["groupEvents", "cardCallbacks"],
    });
    let connections = [connection("connected"), old];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const open = vi.fn();
    try {
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const item = await screen.findByRole("button", {
        name: "飞书「ZBot」还没开通群自动接入、卡片按钮：点一下扫码更新授权",
      });
      expect(item.className).toContain("info");
      expect(item.className).not.toContain("warning");
      expect(item.textContent).toBe("飞书可更新授权");
      expect(item.querySelector(".feishu-logo")).toBeTruthy();
      expect(item.querySelector(".status-im-pip")).toBeTruthy();
      // 不是要处理的问题：没有计数角标
      expect(item.querySelector(".status-item-badge")).toBeNull();
      fireEvent.click(item);
      expect(open).toHaveBeenCalledWith(old.id, { upgrade: true });

      // 两条都能更新：打开列表定位到第一条，让人逐个更新
      cleanup();
      open.mockClear();
      const second = connection("connected", {
        label: "DDD",
        missingCapabilities: ["groupEvents"],
      });
      connections = [old, second];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      fireEvent.click(await screen.findByRole("button", { name: /2 个连接可以更新授权/ }));
      expect(open).toHaveBeenCalledWith(old.id);

      // 同时有出错的：照旧是要处理，点了去出错的那条
      cleanup();
      open.mockClear();
      const broken = connection("error");
      connections = [old, broken];
      renderBar({ im: { base: "http://hive.test", token: "t", dialogOpen: false, open } });
      const warning = await screen.findByRole("button", { name: "1 个 IM 连接要处理：点开查看" });
      expect(warning.textContent).not.toContain("可更新授权");
      expect(warning.querySelector(".status-im-pip")).toBeNull();
      fireEvent.click(warning);
      expect(open).toHaveBeenCalledWith(broken.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("IM 弹窗关上后重新查一次：更新完授权，状态栏回到正常", async () => {
    let connections = [connection("connected", { missingCapabilities: ["groupEvents"] })];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ connections }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    try {
      const im = { base: "http://hive.test", token: "t", dialogOpen: false, open: vi.fn() };
      const { rerender } = renderBar({ im });
      expect(await screen.findByRole("button", { name: /点一下扫码更新授权/ })).toBeTruthy();
      // 弹窗开着时不查；在里面更新完授权、关上弹窗后马上重新查，不用等每分钟的兜底刷新
      rerender({ im: { ...im, dialogOpen: true } });
      const calls = fetchMock.mock.calls.length;
      connections = [connection("connected")];
      rerender({ im: { ...im, dialogOpen: false } });
      const item = await screen.findByRole("button", { name: "IM 连接：飞书，点开管理" });
      expect(item.querySelector(".status-im-pip")).toBeNull();
      expect(item.textContent).toBe("飞书");
      expect(fetchMock.mock.calls.length).toBe(calls + 1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("访客：没有代理、IM、故障这些房主才有的项", () => {
    renderBar({ isOwner: false });
    expect(screen.queryByRole("button", { name: "本机 Agent 的网络代理" })).toBeNull();
    expect(screen.queryByRole("button", { name: /IM 连接/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /故障/ })).toBeNull();
    // 和自己有关的照常显示
    expect(screen.getByRole("button", { name: "消息通知" })).toBeTruthy();
  });

  it("有故障时显示数量，点开故障单", () => {
    const open = vi.fn();
    renderBar({ incidents: { count: 3, open } });
    fireEvent.click(screen.getByRole("button", { name: /3 个故障还没处理/ }));
    expect(open).toHaveBeenCalled();
  });

  describe("版本弹层里的「检查更新」", () => {
    const open = () => fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));

    it("网页版房主点了收起弹层，绕开缓存查一次，结果在右下角说", async () => {
      const fetcher = vi.fn(async (url: string) =>
        Response.json(
          url.endsWith("/api/update?refresh=1")
            ? { update: null, current: "0.4.9", blocker: null }
            : url.endsWith("/api/update")
              ? { update: null }
              : [],
        ),
      );
      vi.stubGlobal("fetch", fetcher);
      renderBar({
        im: { base: "http://localhost:9999", token: "owner", dialogOpen: false, open: vi.fn() },
      });
      await waitFor(() => expect(updateCenter().npmCheck).toBeTruthy());
      open();
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
      expect(screen.queryByRole("dialog", { name: /Hive 连接/ })).toBeNull();
      await waitFor(() => expect(updateCenter().notice?.text).toBe("已是最新版本 0.4.9"));
      expect(fetcher.mock.calls.some((call) => call[0].endsWith("?refresh=1"))).toBe(true);
    });

    it("访客、没有更新渠道时不显示", () => {
      renderBar({ isOwner: false });
      open();
      expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    });

    it("桌面端问客户端马上查一次", async () => {
      const fn = vi.fn();
      const checkNow = vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.4.9" }));
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        updates: {
          get: vi.fn(async () => null),
          open: fn,
          dismiss: fn,
          onChange: vi.fn(() => () => undefined),
          checkNow,
        },
      };
      renderBar();
      open();
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
      await waitFor(() => expect(updateCenter().notice?.text).toBe("已是最新版本 0.4.9"));
      expect(checkNow).toHaveBeenCalledOnce();
      // 老版本桌面端没有自动更新设置接口：不显示自动更新模式单选组
      expect(screen.queryByRole("radiogroup", { name: "自动更新" })).toBeNull();
    });

    it("桌面端版本弹层里可直接切换三档自动更新模式，且关掉自动更新后仍可手动检查", async () => {
      const fn = vi.fn();
      let currentMode: "auto" | "prompt" | "off" = "auto";
      const settingsListeners = new Set<
        (settings: {
          supported: boolean;
          mode: "auto" | "prompt" | "off";
          canAutoDownload: boolean;
        }) => void
      >();
      const setMode = vi.fn(async (mode: "auto" | "prompt" | "off") => {
        currentMode = mode;
        const next = { supported: true, mode, canAutoDownload: true };
        for (const listener of settingsListeners) listener(next);
        return next;
      });
      const checkNow = vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.9.13" }));
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        updates: {
          get: vi.fn(async () => null),
          open: fn,
          dismiss: fn,
          onChange: vi.fn(() => () => undefined),
          checkNow,
          getSettings: vi.fn(async () => ({
            supported: true,
            mode: currentMode,
            canAutoDownload: true,
          })),
          setMode,
          onSettingsChange: vi.fn((listener) => {
            settingsListeners.add(listener);
            return () => settingsListeners.delete(listener);
          }),
        },
      };
      renderBar();
      open();
      const group = await screen.findByRole("radiogroup", { name: "自动更新" });
      expect(
        within(group)
          .getByRole("radio", { name: /自动下载更新（推荐）/ })
          .getAttribute("aria-checked"),
      ).toBe("true");
      fireEvent.click(within(group).getByRole("radio", { name: /关闭自动更新/ }));
      expect(setMode).toHaveBeenCalledWith("off");
      await waitFor(() =>
        expect(
          within(group)
            .getByRole("radio", { name: /关闭自动更新/ })
            .getAttribute("aria-checked"),
        ).toBe("true"),
      );
      // 关掉自动更新后，底部的手动「检查更新」仍可用
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
      await waitFor(() => expect(updateCenter().notice?.text).toBe("已是最新版本 0.9.13"));
      expect(checkNow).toHaveBeenCalledOnce();
    });
  });

  describe("桌面端：窗口里的 Hive 是哪来的", () => {
    const desktop = (info: unknown) => {
      const fn = vi.fn();
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        server: { info: vi.fn(async () => info) },
      };
    };

    it("自己起的：来源一行写明桌面端自带和数据目录，状态栏上不额外标", async () => {
      desktop({ kind: "owned", dataDir: "~/.superhive", port: 8787 });
      renderBar();
      const item = screen.getByRole("button", { name: "Hive 连接：已连接" });
      fireEvent.click(item);
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      expect(await within(panel).findByText("桌面端自带的 Hive · ~/.superhive")).toBeTruthy();
      expect(within(panel).getByText("来源")).toBeTruthy();
      expect(item.className).not.toContain("warning");
      expect(screen.queryByText("桌面端自带")).toBeNull();
    });

    it("连上开发版：来源写 pnpm dev 和仓库", async () => {
      desktop({
        kind: "connected",
        origin: "http://127.0.0.1:8787",
        via: "dev",
        repo: "~/Coding/ai-hive",
      });
      renderBar();
      fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));
      expect(await screen.findByText("开发版 Hive（pnpm dev · ~/Coding/ai-hive）")).toBeTruthy();
    });

    it("没等到开发版、自己另起了一个：状态栏标「桌面端自带」，弹层说明为什么房间不一样", async () => {
      desktop({
        kind: "owned",
        dataDir: "~/.superhive",
        port: 8788,
        devFallback: { port: 8787, waitedMs: 60_000 },
      });
      renderBar();
      expect(await screen.findByText("桌面端自带")).toBeTruthy();
      const item = screen.getByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).toContain("warning");
      fireEvent.click(item);
      expect(screen.getByText(/60 秒没起来.*~\/.superhive 的数据自己起了一个/)).toBeTruthy();
    });

    it("老版本桌面端、网页版：没有来源一行", () => {
      renderBar();
      fireEvent.click(screen.getByRole("button", { name: "Hive 连接：已连接" }));
      expect(screen.queryByText("来源")).toBeNull();
    });
  });

  describe("状态栏 · 客户端和 Server 的版本偏差", () => {
    const connected = (extra: Record<string, unknown> = {}) => ({
      kind: "connected",
      origin: "http://127.0.0.1:8787",
      via: "state",
      appVersion: "0.9.2",
      dataDir: "/Users/rd/.superhive",
      ...extra,
    });
    const desktopWith = (
      info: unknown,
      extra: {
        server?: Record<string, unknown>;
        updates?: Record<string, unknown>;
        autostart?: Record<string, unknown>;
      } = {},
    ) => {
      const fn = vi.fn();
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        server: { info: vi.fn(async () => info), ...extra.server },
        ...(extra.updates ? { updates: extra.updates } : {}),
        ...(extra.autostart ? { autostart: extra.autostart } : {}),
      };
    };
    const autostartApi = (state: Record<string, unknown>) => ({
      get: vi.fn(async () => ({ supported: true, enabled: false, cli: false, ...state })),
      set: vi.fn(),
      onChange: vi.fn(() => () => undefined),
      openSettings: vi.fn(),
    });
    const metaWith = (feedback: Record<string, unknown>) =>
      ({
        name: "SuperHive",
        roomId: "general",
        httpUrl: "http://127.0.0.1:8787",
        wsUrl: "http://127.0.0.1:8787/ws",
        mcpUrl: "http://127.0.0.1:8787/mcp",
        feedback,
      }) as unknown as StatusBarProps["meta"];

    it("Server 比客户端旧：标黄，版本一行写清两边，运行方式按 Server 报的，给准确的命令", async () => {
      desktopWith(connected({ takeover: { ok: false, reason: "custom-config" } }));
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npx" }) });
      const item = await screen.findByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).toContain("warning");
      expect(item.textContent).toContain("0.9.1");
      expect(item.textContent).toContain("桌面端 0.9.2");
      expect(item.textContent).toContain("Server 待更新");
      fireEvent.click(item);
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      expect(await within(panel).findByText("Server 0.9.1 · 桌面端 0.9.2")).toBeTruthy();
      expect(within(panel).getByText("npx 临时运行")).toBeTruthy();
      expect(within(panel).getByText(/带自定义配置/)).toBeTruthy();
      expect(
        within(panel).getByText("npx superhive@latest restart --data-dir /Users/rd/.superhive"),
      ).toBeTruthy();
      expect(within(panel).queryByRole("button", { name: /换成桌面端自带/ })).toBeNull();
    });

    const owned = () => ({
      kind: "owned",
      dataDir: "~/.superhive",
      port: 8787,
      appVersion: "0.9.2",
    });

    it("配置是默认的：给「换成桌面端自带的」，先讲清楚换完退出桌面端会停，默认同时开启登录后自动打开", async () => {
      const takeover = vi.fn(async () => owned());
      desktopWith(connected({ takeover: { ok: true, handover: true } }), {
        server: { takeover },
        autostart: autostartApi({}),
      });
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npm" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "换成桌面端自带的 Server 0.9.2（Agent 不下线）",
        }),
      );
      const confirm = await screen.findByRole("alertdialog", { name: "换成桌面端自带的 Server？" });
      expect(confirm.textContent).toContain(
        "退出桌面端（⌘Q 或菜单栏图标里的「退出」）时 Hive 会停止",
      );
      const box = within(confirm).getByRole("checkbox", { name: /登录电脑后自动打开 SuperHive/ });
      expect((box as HTMLInputElement).checked).toBe(true);
      expect(takeover).not.toHaveBeenCalled();
      fireEvent.click(within(confirm).getByRole("button", { name: "换成自带的" }));
      await waitFor(() => expect(takeover).toHaveBeenCalledWith({ autostart: true }));
    });

    it("去掉勾选：只换 Server，不开开机自启；点取消什么都不做", async () => {
      const takeover = vi.fn(async () => owned());
      desktopWith(connected({ takeover: { ok: true, handover: true } }), {
        server: { takeover },
        autostart: autostartApi({}),
      });
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npm" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      const button = await screen.findByRole("button", {
        name: "换成桌面端自带的 Server 0.9.2（Agent 不下线）",
      });
      fireEvent.click(button);
      let confirm = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(takeover).not.toHaveBeenCalled();

      fireEvent.click(button);
      confirm = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirm).getByRole("checkbox"));
      fireEvent.click(within(confirm).getByRole("button", { name: "换成自带的" }));
      await waitFor(() => expect(takeover).toHaveBeenCalledWith({ autostart: false }));
    });

    it("终端开着 hive autostart：确认框写明会关掉它、改由桌面端开机自启（没有勾选框）；npx 起的给三步命令", async () => {
      const takeover = vi.fn(async () => owned());
      desktopWith(
        connected({
          takeover: { ok: true, handover: true, cliAutostart: true },
          cliAutostart: true,
        }),
        { server: { takeover }, autostart: autostartApi({ cli: true }) },
      );
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npx" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      // npx superhive@latest restart 不改自启文件：要先全局安装、重新开自启、再用全局那份重启
      expect(await within(panel).findByText("npm i -g superhive")).toBeTruthy();
      expect(within(panel).getByText("hive restart --data-dir /Users/rd/.superhive")).toBeTruthy();
      expect(
        within(panel).getByText("hive autostart on --data-dir /Users/rd/.superhive"),
      ).toBeTruthy();
      expect(within(panel).queryByText(/npx superhive@latest restart/)).toBeNull();
      fireEvent.click(
        within(panel).getByRole("button", {
          name: "换成桌面端自带的 Server 0.9.2（Agent 不下线）",
        }),
      );
      const confirm = await screen.findByRole("alertdialog");
      expect(confirm.textContent).toContain("换完会把它关掉，改由桌面端在登录电脑后自动打开");
      expect(within(confirm).queryByRole("checkbox")).toBeNull();
      fireEvent.click(
        within(confirm).getByRole("button", { name: "换成自带的，改由桌面端开机自启" }),
      );
      await waitFor(() => expect(takeover).toHaveBeenCalledWith({ autostart: true }));
    });

    it("终端开着自启、这个桌面端接不了开机自启：不给换，说清原因", async () => {
      desktopWith(
        connected({ takeover: { ok: false, reason: "cli-autostart" }, cliAutostart: true }),
      );
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npm" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      expect(await within(panel).findByText(/接不了开机自启/)).toBeTruthy();
      // 全局安装的：hive update 原地更新，自启文件指向的路径不变，一条命令就够
      expect(within(panel).getByText("hive update --data-dir /Users/rd/.superhive")).toBeTruthy();
      expect(within(panel).queryByRole("button", { name: /换成桌面端自带/ })).toBeNull();
    });

    it("换不成：主进程说的原因写在弹层里（去掉 Electron 给 IPC 错误加的前缀，断线那几秒也不藏）", async () => {
      const takeover = vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'superhive:server:takeover': Error: 另一个程序正在启动 Hive（比如终端里的 hive restart），稍后再试。",
        );
      });
      desktopWith(connected({ takeover: { ok: true, handover: false } }), {
        server: { takeover },
      });
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npm" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "换成桌面端自带的 Server 0.9.2（本机 Agent 会重新上线）",
        }),
      );
      // 老版本桌面端没有 autostart 接口：确认框里不提开机自启
      const confirm = await screen.findByRole("alertdialog");
      expect(within(confirm).queryByRole("checkbox")).toBeNull();
      fireEvent.click(within(confirm).getByRole("button", { name: "换成自带的" }));
      expect(
        await screen.findByText(
          "没能换成自带的 Server：另一个程序正在启动 Hive（比如终端里的 hive restart），稍后再试。",
        ),
      ).toBeTruthy();
      expect(screen.getByRole("alert").className).toContain("error");
    });

    it("桌面端还没答话、或老 Server 不说安装方式、或是开发版：别乱标", async () => {
      // info() 一直不回来：不能当成「报不出版本的老客户端」标红
      const fn = vi.fn();
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: Object.fromEntries(
          ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
            name,
            fn,
          ]),
        ),
        server: { info: vi.fn(() => new Promise<never>(() => undefined)) },
      };
      renderBar({ meta: metaWith({ version: "0.9.2", runMode: "npm", install: "desktop" }) });
      await act(async () => {
        await Promise.resolve();
      });
      const item = screen.getByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).not.toContain("danger");
      expect(item.textContent).not.toContain("桌面端太旧");
      cleanup();

      // 开发版：版本跟仓库走，不比
      desktopWith(connected({ via: "dev", appVersion: "0.9.1" }));
      renderBar({ meta: metaWith({ version: "0.9.2", runMode: "source" }) });
      const dev = await screen.findByRole("button", { name: "Hive 连接：已连接" });
      expect(dev.className).not.toContain("info");
      expect(dev.textContent).not.toContain("桌面端待更新");
      cleanup();

      // 老版本 Server（#46 的 npx 0.9.1）不说安装方式、接管被挡：npx 起的、全局装的各给一条
      desktopWith(connected({ takeover: { ok: false, reason: "custom-config" } }));
      renderBar({ meta: metaWith({ version: "0.9.1", runMode: "npm" }) });
      fireEvent.click(await screen.findByRole("button", { name: "Hive 连接：已连接" }));
      const panel = screen.getByRole("dialog", { name: /Hive 连接/ });
      expect(within(panel).getByText("npm 安装")).toBeTruthy();
      expect(within(panel).getByText("npx 起的：")).toBeTruthy();
      expect(
        within(panel).getByText("npx superhive@latest restart --data-dir /Users/rd/.superhive"),
      ).toBeTruthy();
      expect(within(panel).getByText("hive update --data-dir /Users/rd/.superhive")).toBeTruthy();
      expect(within(panel).queryByText(/换成桌面端自带的 Server/)).toBeNull();
    });

    it("离线时不标待更新（meta 是旧的，别跟「已断开」同屏）", async () => {
      desktopWith(connected({ takeover: { ok: false, reason: "custom-config" } }));
      renderBar({
        connectionState: "offline",
        meta: metaWith({ version: "0.9.1", runMode: "npm", install: "npx" }),
      });
      const item = await screen.findByRole("button", { name: "Hive 连接：已断开" });
      expect(item.className).toContain("danger");
      expect(item.textContent).not.toContain("Server 待更新");
    });

    it("Server 比客户端新：不挡（info），弹层里给「检查更新」", async () => {
      const fn = vi.fn();
      const checkNow = vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.9.1" }));
      desktopWith(
        { kind: "owned", dataDir: "~/.superhive", port: 8787, appVersion: "0.9.1" },
        {
          updates: {
            get: vi.fn(async () => null),
            open: fn,
            dismiss: fn,
            onChange: vi.fn(() => () => undefined),
            checkNow,
          },
        },
      );
      renderBar({ meta: metaWith({ version: "0.9.2", runMode: "npm", install: "desktop" }) });
      const item = await screen.findByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).toContain("info");
      expect(item.textContent).toContain("桌面端待更新");
      fireEvent.click(item);
      fireEvent.click(await screen.findByRole("button", { name: "检查更新" }));
      await waitFor(() => expect(checkNow).toHaveBeenCalledOnce());
    });

    it("老版本桌面端报不出版本：一定比 Server 旧，标红", async () => {
      desktopWith({ kind: "owned", dataDir: "~/.superhive", port: 8787 });
      renderBar({ meta: metaWith({ version: "0.9.2", runMode: "npm", install: "desktop" }) });
      const item = await screen.findByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).toContain("danger");
      expect(item.textContent).toContain("桌面端太旧");
      expect(item.textContent).not.toContain("桌面端 0.");
    });

    it("版本一样：什么都不标，左下角也不重复写客户端的版本（弹层里照样列两边）", async () => {
      desktopWith({ kind: "owned", dataDir: "~/.superhive", port: 8787, appVersion: "0.9.2" });
      renderBar({ meta: metaWith({ version: "0.9.2", runMode: "npm", install: "desktop" }) });
      const item = await screen.findByRole("button", { name: "Hive 连接：已连接" });
      expect(item.className).not.toContain("warning");
      expect(item.className).not.toContain("info");
      expect(item.textContent).not.toContain("桌面端");
      fireEvent.click(item);
      expect(await screen.findByText("Server 0.9.2 · 桌面端 0.9.2")).toBeTruthy();
    });
  });

  it("断开时连接项标红并在弹窗里说明", () => {
    renderBar({ connectionState: "offline" });
    const item = screen.getByRole("button", { name: "Hive 连接：已断开" });
    expect(item.className).toContain("danger");
    fireEvent.click(item);
    expect(screen.getByText(/连不上 Hive Server/)).toBeTruthy();
  });

  describe("主 Agent 弹层", () => {
    const leadWith = (context: NonNullable<Participant["context"]>) => [
      agent("rd-claude", "busy", { context } as Partial<Participant>),
      agent("rd-codex", "online"),
    ];
    const minutesFromNow = (minutes: number) =>
      new Date(Date.now() + minutes * 60_000 + 30_000).toISOString();
    const openLead = () => {
      fireEvent.click(screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" }));
      return screen.getByRole("dialog", { name: "主 Agent rd-claude：忙碌" });
    };

    it("上下文一行：进度条 · 百分比 · 用量/阈值；不再有成段说明，解释在悬停提示里", () => {
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 121_000,
          compactWindow: 400_000,
          cacheExpiresAt: minutesFromNow(23),
        }),
      });
      const dialog = openLead();
      expect(screen.getByRole("meter", { name: "上下文用量" }).getAttribute("aria-valuenow")).toBe(
        "30",
      );
      expect(dialog.textContent).toContain("30%");
      expect(dialog.textContent).toMatch(/121k\s*\/\s*400k/);
      expect(dialog.textContent).not.toContain("上一轮结束时");
      expect(dialog.textContent).not.toContain("离自动压缩阈值");
      expect(dialog.textContent).not.toContain("从最后一次模型请求算起");
      expect(dialog.querySelector(".status-popover-note")).toBeNull();
      // 解释还在：读屏名 / 悬停提示里
      const line = dialog.querySelector(".status-context-line")!;
      expect(line.getAttribute("aria-label")).toContain("离自动压缩阈值 400k 还有 279k");
      expect(line.getAttribute("aria-label")).not.toContain("缓存");
    });

    it("缓存单独一行 chip：充足、临期、过期三种状态", () => {
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 1000,
          compactWindow: 400_000,
          cacheExpiresAt: minutesFromNow(23),
        }),
      });
      let chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("还剩 23 分钟");
      expect(chip.className).toContain("ok");
      expect(chip.getAttribute("aria-label")).toContain("从最后一次模型请求算起");
      cleanup();
      renderBar({
        participants: leadWith({ at: now, contextTokens: 1000, cacheExpiresAt: minutesFromNow(3) }),
      });
      chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("还剩 3 分钟");
      expect(chip.className).toContain("warning");
      cleanup();
      renderBar({
        participants: leadWith({
          at: now,
          contextTokens: 1000,
          cacheExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      });
      chip = openLead().querySelector(".status-cache-chip")!;
      expect(chip.textContent).toBe("已过期");
      expect(chip.className).toContain("expired");
    });

    it("不知道缓存有效期就整行不显示", () => {
      renderBar({
        participants: leadWith({ at: now, contextTokens: 1000, compactWindow: 400_000 }),
      });
      const dialog = openLead();
      expect(dialog.querySelector(".status-cache-chip")).toBeNull();
      expect(screen.queryByText("缓存")).toBeNull();
      expect(screen.getByText("上下文")).toBeTruthy();
    });

    it("「切换主 Agent」展开后能收起：再点开关、选当前那项、选别的、Esc、点外面", async () => {
      const setLeadAgent = vi.fn();
      renderBar({ setLeadAgent });
      const trigger = screen.getByRole("button", { name: "主 Agent rd-claude：忙碌" });
      openLead();
      const toggle = screen.getByRole("button", { name: /切换主 Agent/ });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      // 展开后开关还在，再点一次收起
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("listbox", { name: "切换主 Agent" })).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("option", { name: /rd-claude/ }));
      fireEvent.click(toggle);
      expect(screen.queryByRole("listbox", { name: "切换主 Agent" })).toBeNull();
      expect(screen.getByRole("dialog")).toBeTruthy();

      // 选当前那项：关掉弹层、不发请求、焦点回到状态栏按钮
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("option", { name: /rd-claude/ }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(setLeadAgent).not.toHaveBeenCalled();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // Esc：焦点在列表里时
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.keyDown(screen.getByRole("option", { name: /rd-codex/ }), { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // Esc：焦点不在弹层里（落在 body）时也能关
      openLead();
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();

      // 点外面：关掉，焦点没被别处接走就回到按钮
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(trigger);

      // 选别的：切换并关掉
      openLead();
      fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
      fireEvent.click(screen.getByRole("option", { name: /rd-codex/ }));
      expect(setLeadAgent).toHaveBeenCalledWith("rd-codex");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("点外面的输入框关掉弹层时，不把焦点抢回状态栏按钮", async () => {
      renderBar();
      const input = document.createElement("input");
      document.body.append(input);
      openLead();
      fireEvent.pointerDown(input);
      input.focus();
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expect(document.activeElement).toBe(input);
      input.remove();
    });
  });
});

describe("切换主 Agent 的列表", () => {
  const roster = (count: number) => [
    agent("lead", "online", { provider: "claude" }),
    agent("busy-one", "busy", { provider: "codex" }),
    agent("gone", "offline", { provider: "mystery" }),
    ...Array.from({ length: count - 3 }, (_, index) =>
      agent(`idle-${String(index).padStart(2, "0")}`, "online", { provider: "claude" }),
    ),
  ];
  const openList = (participants: Participant[]) => {
    const setLeadAgent = vi.fn();
    renderBar({ setLeadAgent, leadAgentName: "lead", participants });
    fireEvent.click(screen.getByRole("button", { name: /^主 Agent lead/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换主 Agent/ }));
    return setLeadAgent;
  };

  it("排序：在线空闲的在前，忙的其次，离线的最后；同一档按名字", () => {
    const sorted = agentsOf([
      agent("z-off", "offline"),
      agent("b-busy", "busy"),
      agent("y-idle", "online"),
      { ...agent("rd", "online"), type: "human" } as Participant,
      agent("a-busy", "busy"),
      agent("x-idle", "online"),
    ]).map((participant) => participant.username);
    expect(sorted).toEqual(["x-idle", "y-idle", "a-busy", "b-busy", "z-off"]);
  });

  it("过滤按名字或运行时，不分大小写；空白不过滤", () => {
    const list = [
      agent("rd-Claude", "online", { provider: "claude" }),
      agent("glm", "online", { provider: "omp" }),
    ];
    expect(filterLeadChoices(list, "  ")).toBe(list);
    expect(filterLeadChoices(list, "CLAU").map((a) => a.username)).toEqual(["rd-Claude"]);
    expect(filterLeadChoices(list, "omp").map((a) => a.username)).toEqual(["glm"]);
  });

  it("每项有运行时图标；忙的写「忙」，离线的变灰排最后且不能选", () => {
    const setLeadAgent = openList(roster(5));
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.querySelector(".status-lead-name")?.textContent)).toEqual(
      ["idle-00", "idle-01", "lead", "busy-one", "gone"],
    );
    // claude / codex 有厂商标识，未知运行时回退成 AI
    expect(options[0]!.querySelector(".status-lead-avatar .provider-logo")).toBeTruthy();
    expect(options[4]!.querySelector(".status-lead-avatar")?.textContent).toBe("AI");
    const busy = screen.getByRole("option", { name: "busy-one（codex）：忙碌" });
    expect(busy.querySelector(".status-lead-state")?.textContent).toBe("忙");
    expect(
      screen.getByRole("option", { name: "lead（claude）：在线" }).getAttribute("aria-selected"),
    ).toBe("true");
    const offline = screen.getByRole("option", { name: "gone（mystery）：离线，不能设为主 Agent" });
    expect(offline.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(offline);
    expect(setLeadAgent).not.toHaveBeenCalled();
    // 不到 8 个没有过滤框，焦点落在当前主 Agent 那项
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /^lead/ }));
  });

  it("Agent 超过 8 个时顶上有过滤框：焦点进框，↑↓ 跳过离线的，回车选中", () => {
    const setLeadAgent = openList(roster(16));
    const input = screen.getByRole("combobox", { name: "过滤 Agent" });
    expect(document.activeElement).toBe(input);
    // 一开始高亮当前主 Agent
    const activeName = () =>
      document
        .getElementById(input.getAttribute("aria-activedescendant")!)
        ?.querySelector(".status-lead-name")?.textContent;
    expect(activeName()).toBe("lead");

    fireEvent.change(input, { target: { value: "o" } });
    // 剩 busy-one、gone：离线的 gone 在列表里但高亮跳过它
    expect(
      screen.getAllByRole("option").map((o) => o.querySelector(".status-lead-name")?.textContent),
    ).toEqual(["busy-one", "gone"]);
    expect(activeName()).toBe("busy-one");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("busy-one");
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "idle-1" } });
    expect(activeName()).toBe("idle-10");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("idle-11");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeName()).toBe("idle-12");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setLeadAgent).toHaveBeenCalledWith("idle-12");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("过滤不到时提示没有匹配；框里按 Esc 关掉弹层", () => {
    const setLeadAgent = openList(roster(9));
    const input = screen.getByRole("combobox", { name: "过滤 Agent" });
    fireEvent.change(input, { target: { value: "nobody" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("没有匹配的 Agent")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setLeadAgent).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("鼠标悬停到底部半露的 Agent 项只改高亮、不触发滚动，键盘 ↑↓ 仍正常滚入可见区", () => {
    openList(roster(16));
    const list = screen.getByRole("listbox", { name: "切换主 Agent" });
    const items = screen.getAllByRole("option");
    const rowHeight = 30;
    const clientHeight = 195; // 6.5 行：下标 6（180..210）底部半露
    Object.defineProperties(list, {
      clientHeight: { value: clientHeight, configurable: true },
      clientTop: { value: 0, configurable: true },
    });
    list.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 100 + clientHeight,
        left: 0,
        right: 260,
        width: 260,
        height: clientHeight,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    items.forEach((option, index) => {
      Object.defineProperties(option, {
        offsetTop: { value: index * rowHeight, configurable: true },
        offsetHeight: { value: rowHeight, configurable: true },
      });
      option.getBoundingClientRect = () => {
        const top = 100 + index * rowHeight - list.scrollTop;
        return {
          top,
          bottom: top + rowHeight,
          left: 0,
          right: 260,
          width: 260,
          height: rowHeight,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      };
    });
    list.scrollTop = 0;

    // 鼠标移到底部半露的第 7 项（下标 6）：只改高亮，scrollTop 保持 0
    const hover = new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 288 });
    Object.defineProperties(hover, { movementX: { value: 0 }, movementY: { value: 4 } });
    fireEvent(items[6]!, hover);
    expect(items[6]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);

    // 键盘按 ↓ 到下标 7（210..240）：正常滚动到 240 - 195 = 45
    const input = screen.getByRole("combobox", { name: "过滤 Agent" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(items[7]!.className).toContain("active");
    expect(list.scrollTop).toBe(45);

    // 列表滚动后静止指针补发的事件不抢回高亮
    const stationary = new MouseEvent("mousemove", { bubbles: true, clientX: 80, clientY: 288 });
    Object.defineProperties(stationary, { movementX: { value: 0 }, movementY: { value: 0 } });
    fireEvent(items[5]!, stationary);
    expect(items[7]!.className).toContain("active");
  });
});

describe("状态栏 · Agent 运行时", () => {
  const COMMAND = "'/usr/local/bin/npm' i -g @openai/codex@latest";
  const cli = (overrides: Partial<AgentCliWithAgents>): AgentCliWithAgents => ({
    tool: "codex",
    name: "Codex",
    package: "@openai/codex",
    status: "ok",
    version: "0.160.0",
    installations: [],
    conflict: false,
    latest: "0.160.0",
    updateAvailable: false,
    plan: { kind: "anchored", command: COMMAND },
    agents: [{ id: "a1", name: "rd-codex", status: "running" }],
    ...overrides,
  });
  const upgradeJob = (overrides: Partial<AgentCliJob> = {}): AgentCliJob => ({
    id: "job-1",
    tool: "codex",
    action: "upgrade",
    command: COMMAND,
    state: "running",
    progress: "",
    startedAt: now,
    versionBefore: "0.160.0",
    ...overrides,
  });
  const cliApi = (tools: AgentCliWithAgents[]) => ({
    agentClis: vi.fn<
      (refresh?: boolean) => Promise<{ tools: AgentCliWithAgents[]; job: AgentCliJob | null }>
    >(async () => ({ tools, job: null })),
    upgradeAgentCli: vi.fn<(tool: string, command: string) => Promise<AgentCliJob>>(async () =>
      upgradeJob(),
    ),
    agentCliJob: vi.fn<(id: string) => Promise<AgentCliJob>>(async () => upgradeJob()),
    act: vi.fn(async () => undefined),
  });
  const claudeOk = cli({
    tool: "claude",
    name: "Claude Code",
    package: "@anthropic-ai/claude-code",
    version: "2.1.0",
    latest: "2.1.0",
    plan: { kind: "anchored", command: "claude update" },
    agents: [],
  });
  const geminiMissing = cli({
    tool: "gemini",
    name: "Gemini CLI",
    status: "notInstalled",
    version: null,
    latest: "1.0.0",
    agents: [],
  });

  afterEach(() => vi.useRealTimers());

  it("应用内置的 CLI 不算查找失败，也不声称所有 CLI 都是最新", async () => {
    const path = "/Applications/ChatGPT.app/Contents/MacOS/codex";
    const bundled = cli({
      installations: [
        {
          path,
          realPath: path,
          version: "0.160.0",
          runnable: true,
          source: "app",
          pathDefault: true,
        },
      ],
      latest: null,
      plan: { kind: "manual", reason: "请更新对应的应用。" },
    });
    const clis = cliApi([bundled, claudeOk]);
    renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    const item = await screen.findByRole("button", { name: /Agent 运行时：/ });
    fireEvent.click(item);
    const dialog = within(screen.getByRole("dialog"));
    const row = dialog.getByRole("listitem", { name: "Codex" });
    expect(row.textContent).toContain("应用内置");
    expect(row.textContent).not.toContain("查不到最新版");
    expect(within(row).queryByRole("button")).toBeNull();
    expect(dialog.getByRole("listitem", { name: "Claude Code" }).textContent).toContain("已是最新");
    expect(item.getAttribute("aria-label")).toBe("Agent 运行时：已安装 2 个 CLI");
  });

  it("都是最新：只显示装了几个，弹层列出版本、没装的折成一行，底部去设置", async () => {
    const clis = cliApi([cli({}), claudeOk, geminiMissing]);
    const props = renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    const item = await screen.findByRole("button", {
      name: "Agent 运行时：2 个 CLI 都是最新",
    });
    expect(item.textContent).toContain("CLI 2");
    expect(item.className).not.toContain("update");
    expect(clis.agentClis).toHaveBeenCalledWith(false);
    fireEvent.click(item);
    const dialog = screen.getByRole("dialog");
    const codexRow = within(dialog).getByRole("listitem", { name: "Codex" });
    expect(codexRow.textContent).toContain("0.160.0");
    expect(codexRow.textContent).toContain("已是最新");
    expect(within(dialog).queryByRole("button", { name: /^升级/ })).toBeNull();
    expect(within(dialog).queryByRole("listitem", { name: "Gemini CLI" })).toBeNull();
    expect(dialog.textContent).toContain("未安装：Gemini CLI");
    // 弹层打开时再取一次（服务端有缓存），不加定时轮询
    await waitFor(() => expect(clis.agentClis).toHaveBeenCalledTimes(2));
    fireEvent.click(within(dialog).getByRole("button", { name: "运行时设置" }));
    expect(props.openSettings).toHaveBeenCalledWith("runtimes");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("有新版：显示「N 个 CLI 可升级」，确认命令后调升级接口，进度跑完重新检测", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clis = cliApi([cli({ latest: "0.170.0", updateAvailable: true }), claudeOk]);
    renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    const item = await screen.findByRole("button", { name: "Agent 运行时：1 个 CLI 有新版" });
    expect(item.textContent).toContain("1 个 CLI 可升级");
    expect(item.className).toContain("update");
    fireEvent.click(item);
    const dialog = screen.getByRole("dialog");
    const row = within(dialog).getByRole("listitem", { name: "Codex" });
    expect(row.textContent).toMatch(/0\.160\.0→0\.170\.0/);
    // 先给人看要跑的命令；Esc 只收起确认，不关弹层
    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    const confirm = within(row).getByRole("group", { name: "确认升级 Codex" });
    expect(confirm.textContent).toContain(COMMAND);
    expect(confirm.textContent).toContain("正在用 Codex 的 Agent 不会自动重启");
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(within(row).queryByRole("group")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(clis.upgradeAgentCli).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "升级" }));
    });
    expect(clis.upgradeAgentCli).toHaveBeenCalledWith("codex", COMMAND);
    expect(item.textContent).toContain("正在升级 Codex…");

    clis.agentCliJob.mockResolvedValueOnce(
      upgradeJob({ state: "succeeded", versionAfter: "0.170.0" }),
    );
    clis.agentClis.mockResolvedValue({
      tools: [cli({ version: "0.170.0", latest: "0.170.0" }), claudeOk],
      job: null,
    });
    const calls = clis.agentClis.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    expect(clis.agentCliJob).toHaveBeenCalledWith("job-1");
    expect(row.textContent).toContain("已升级到 0.170.0");
    expect(row.textContent).toContain("rd-codex");
    expect(clis.agentClis.mock.calls.length).toBeGreaterThan(calls);
    await waitFor(() => expect(item.textContent).toContain("CLI 2"));
  });

  it("升级失败：在那一行显示原因", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clis = cliApi([cli({ latest: "0.170.0", updateAvailable: true })]);
    renderBar({ local: fakeLocal({ mode: "local", ...clis }) });
    fireEvent.click(await screen.findByRole("button", { name: "Agent 运行时：1 个 CLI 有新版" }));
    const row = within(screen.getByRole("dialog")).getByRole("listitem", { name: "Codex" });
    fireEvent.click(within(row).getByRole("button", { name: "升级 Codex" }));
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "升级" }));
    });
    clis.agentCliJob.mockResolvedValueOnce(
      upgradeJob({ state: "failed", reason: "网络超时", error: "npm ERR! network" }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    });
    expect(within(row).getByRole("alert").textContent).toContain("升级失败：网络超时");
  });

  it("不是房主：没有这一项，也不去查；设置开着时不查", async () => {
    const remote = cliApi([cli({ latest: "0.170.0", updateAvailable: true })]);
    renderBar({ local: fakeLocal({ enabled: false, canManage: false, ...remote }) });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /Agent 运行时/ })).toBeNull();
    expect(remote.agentClis).not.toHaveBeenCalled();
    cleanup();

    const paused = cliApi([cli({})]);
    renderBar({ local: fakeLocal({ mode: "local", ...paused }), settingsOpen: true });
    await act(async () => undefined);
    expect(paused.agentClis).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Agent 运行时/ })).toBeNull();
  });
});

describe("底栏额度", () => {
  const fresh = (remaining: number, minutes = 300) => ({
    kind: "primary" as const,
    minutes,
    remaining,
    at: new Date().toISOString(),
  });
  const trigger = () => screen.getByRole("button", { name: /^剩余额度/ });
  const expand = async (service: HTMLElement) => {
    fireEvent.click(service.querySelector("summary")!);
    await waitFor(() => expect(service.querySelector(".quota-entry")).toBeTruthy());
  };
  it("只显示当前房间房主的服务，全部离线仍保留入口", () => {
    const participants = [
      agent("offline", "offline", { provider: "claude" }),
      agent("removed", "offline", { provider: "codex", hidden: true, lastQuota: [fresh(31)] }),
      agent("echo", "online", { provider: "echo" }),
      agent("visitor", "busy", {
        provider: "codex",
        access: { kind: "guest", sessionId: crypto.randomUUID(), expiresAt: null },
      }),
      agent("human", "online", { provider: "copilot", type: "human" }),
    ];
    const bar = renderBar({ participants });
    expect(trigger().textContent).toContain("1 个服务");
    bar.rerender({ participants: participants.slice(1) });
    expect(screen.queryByRole("button", { name: /剩余额度/ })).toBeNull();
    const connected = [...participants, agent("real", "busy", { provider: "codex" })];
    bar.rerender({ participants: connected, isOwner: false });
    expect(screen.queryByRole("button", { name: /剩余额度/ })).toBeNull();
    bar.rerender({ participants: connected, connectionState: "offline" });
    expect(screen.queryByRole("button", { name: /剩余额度/ })).toBeNull();
    bar.rerender({ participants: connected });
    expect(trigger().textContent).toContain("2 个服务");
    fireEvent.click(trigger());
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelectorAll(".quota-service")).toHaveLength(2);
    expect(within(dialog).getByText("离线")).toBeTruthy();
    expect(within(dialog).getAllByText("尚未上报")).toHaveLength(2);
  });

  it("同一服务取最近报告，摘要取最少的窗口，能看各 Agent 的独立读数", async () => {
    const older = agent("early", "online", {
      provider: "codex",
      quota: [{ ...fresh(92), at: new Date(Date.now() - 60000).toISOString() }],
    });
    const newer = agent("recent", "busy", {
      provider: "codex",
      quota: [fresh(78), { ...fresh(8, 10080), kind: "secondary" }],
    });
    renderBar({ participants: [newer, older, agent("other", "online", { provider: "gemini" })] });
    expect(trigger().textContent).toContain("8%");
    expect(trigger().textContent).not.toContain("92%");
    fireEvent.click(trigger());
    const popup = screen.getByRole("dialog");
    expect(within(popup).getByText("78%")).toBeTruthy();
    const group = within(popup).getByRole("region", { name: "Codex CLI" });
    expect(within(group).getByText("读数不同")).toBeTruthy();
    expect(within(group).getByText("来自 recent")).toBeTruthy();
    expect(within(group).queryByText("92%")).toBeNull();
    await expand(group);
    const [early, recent] = group.querySelectorAll(".quota-entry");
    expect(early?.textContent).toContain("92%");
    expect(early?.textContent).toContain("尚未上报");
    expect(early?.textContent).not.toContain("8%");
    expect(recent?.textContent).toContain("每周");
    expect(recent?.textContent).toContain("8%");
    expect(recent?.textContent).not.toContain("92%");
    expect(within(popup).getByText("暂不支持")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger());
    fireEvent.click(trigger());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("服务和成员在重连、余量变化后位置不动，历史值不进摘要，切房间清掉旧面板", async () => {
    const sameAt = new Date().toISOString();
    const a = agent("a", "online", {
      provider: "codex",
      quota: [{ ...fresh(15, 10080), at: sameAt }],
    });
    const b = agent("b", "busy", { provider: "codex" });
    const c = agent("c", "online", { provider: "claude", quota: [{ ...fresh(4), at: sameAt }] });
    const d = agent("d", "online", { provider: "bee", quota: [{ ...fresh(1), at: sameAt }] });
    const bar = renderBar({ participants: [d, c, b, a] });
    const summary = () => trigger().querySelector(".quota-summary")?.textContent;
    expect(summary()).toBe("15%");
    fireEvent.click(trigger());
    const panel = screen.getByRole("dialog");
    await expand(within(panel).getByRole("region", { name: "Codex CLI" }));
    const names = () => [...panel.querySelectorAll(".quota-agent")].map((el) => el.textContent);
    expect(names()).toEqual(["a", "b", "c", "d"]);
    const { quota, ...plain } = a;
    for (const status of ["offline", "online"] as const) {
      bar.rerender({
        participants: [
          b,
          {
            ...plain,
            status,
            lastSeenAt: new Date(Date.now() + 60_000).toISOString(),
            lastQuota: quota,
          },
          d,
          c,
        ],
      });
      expect(summary()).toBe("—");
      expect(names()).toEqual(["a", "b", "c", "d"]);
      expect(within(panel).getByText("上次 15%")).toBeTruthy();
    }
    bar.rerender({ participants: [c, { ...a, quota: [fresh(65)] }, d, b] });
    expect(summary()).toBe("65%");
    expect(names()).toEqual(["a", "b", "c", "d"]);
    expect(panel.textContent).not.toContain("15%");
    bar.rerender({ participants: [{ ...plain, roomId: "other" }] });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger());
    expect(screen.getByRole("dialog").textContent).not.toContain("65%");
  });

  it("保持打开跨过 15 分钟和重置时间，Codex 与每周一行始终在原位", () => {
    vi.useFakeTimers();
    try {
      const window = {
        ...fresh(37, 10080),
        resetsAt: new Date(Date.now() + 16 * 60_000).toISOString(),
      };
      renderBar({
        participants: [agent("sample", "online", { provider: "codex", quota: [window] })],
      });
      fireEvent.click(trigger());
      const panel = screen.getByRole("dialog");
      const week = within(panel).getByText("每周");
      expect(trigger().textContent).toContain("37%");
      act(() => {
        vi.advanceTimersByTime(15 * 60_000);
      });
      expect(within(panel).getByText("上次 37%")).toBeTruthy();
      expect(trigger().querySelector(".quota-summary")?.textContent).toBe("—");
      expect(within(panel).getByText("每周")).toBe(week);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(within(panel).getByText("已重置，待更新")).toBeTruthy();
      expect(within(panel).getByText("每周")).toBe(week);
      expect(panel.textContent).not.toContain("37%");
    } finally {
      vi.useRealTimers();
    }
  });

  it("刷新只发给选中的空闲 Agent，查询失败或处理中保留读数", async () => {
    const one = agent("one", "online", {
      provider: "codex",
      quotaRefresh: "ready",
      quota: [fresh(39)],
    });
    const two = agent("two", "busy", { provider: "codex", quotaRefresh: "ready" });
    const old = agent("old", "online", { provider: "codex" });
    const refreshQuota = vi.fn();
    const bar = renderBar({ participants: [one, two, old], refreshQuota });
    fireEvent.click(trigger());
    const panel = within(screen.getByRole("dialog"));
    await expand(panel.getByRole("region", { name: "Codex CLI" }));
    const button = () => panel.getByRole("button", { name: "刷新 one 的额度" });
    expect(panel.queryByRole("button", { name: "刷新 old 的额度" })).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "刷新 two 的额度" }));
    fireEvent.click(button());
    bar.rerender({ participants: [{ ...one, quotaRefresh: "loading" }] });
    expect(button().getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button());
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith(one.id);
    bar.rerender({ participants: [{ ...one, quotaRefresh: "failed" }] });
    expect(panel.getByText("39%")).toBeTruthy();
    expect(panel.getByText("刷新失败，请稍后重试")).toBeTruthy();
    bar.rerender({ participants: [{ ...one, quota: [fresh(44)] }] });
    expect(panel.getByText("44%")).toBeTruthy();
    expect(panel.queryByText("刷新失败，请稍后重试")).toBeNull();
  });

  it("多 Agent 折叠服务行直接提供刷新入口，优先选中空闲 Agent，全忙时禁用，展开后隐藏", async () => {
    const busy = agent("rd-agy", "busy", { provider: "agy", quotaRefresh: "ready" });
    const idle = agent("rd-agy2", "online", { provider: "agy", quotaRefresh: "ready" });
    const off = agent("rd-agy3", "offline", { provider: "agy" });
    const refreshQuota = vi.fn();
    const bar = renderBar({ participants: [busy, idle, off], refreshQuota });
    fireEvent.click(trigger());
    const panel = within(screen.getByRole("dialog"));
    const group = panel.getByRole("region", { name: "Antigravity" });
    const groupBtn = () => within(group).getByRole("button", { name: "刷新 Antigravity 的额度" });
    expect(groupBtn().hasAttribute("disabled")).toBe(false);
    fireEvent.click(groupBtn());
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith(idle.id);
    // 不应触发展开折叠
    expect(group.querySelector("details")?.open).toBe(false);
    // 多个在线 Agent 时优先刷新当前摘要来源对应的 Agent
    const onlineOther = agent("rd-agy-a", "online", { provider: "agy", quotaRefresh: "ready" });
    const reported = agent("rd-agy-b", "online", {
      provider: "agy",
      quotaRefresh: "ready",
      quota: [fresh(60)],
    });
    bar.rerender({ participants: [onlineOther, reported], refreshQuota });
    fireEvent.click(groupBtn());
    expect(refreshQuota).toHaveBeenLastCalledWith(reported.id);
    // 刷新中显示 loading 状态
    bar.rerender({ participants: [busy, { ...idle, quotaRefresh: "loading" }, off] });
    expect(groupBtn().getAttribute("aria-busy")).toBe("true");
    // 全部支持刷新的在线 Agent 都忙碌时禁用
    bar.rerender({
      participants: [busy, { ...idle, status: "busy", quotaRefresh: "ready" }, off],
    });
    expect(groupBtn().hasAttribute("disabled")).toBe(true);
    // 展开后隐藏组级按钮，改为各自 Agent 行内按钮
    await expand(group);
    expect(within(group).queryByRole("button", { name: "刷新 Antigravity 的额度" })).toBeNull();
    expect(within(group).getByRole("button", { name: "刷新 rd-agy 的额度" })).toBeTruthy();
  });

  it("旧值、已重置或没给比例的状态不当作现有余量", () => {
    renderBar({
      participants: [
        agent("A", "busy", {
          provider: "claude",
          quota: [{ kind: "primary", status: "warning", at: new Date().toISOString() }],
        }),
        agent("B", "online", {
          provider: "codex",
          quota: [{ ...fresh(4), resetsAt: new Date(Date.now() - 1000).toISOString() }],
        }),
        agent("C", "online", {
          provider: "bee",
          quota: [{ ...fresh(19), at: new Date(Date.now() - 20 * 60000).toISOString() }],
        }),
      ],
    });
    expect(trigger().textContent).toContain("接近上限");
    expect(trigger().textContent).not.toContain("%");
    fireEvent.click(trigger());
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("上次 19%")).toBeTruthy();
    expect(dialog.queryByText("4%")).toBeNull();
    expect(dialog.getByText("已重置，待更新")).toBeTruthy();
  });

  it("Claude 按 5 小时、每周排列，已限额和确切的 0% 都保留触顶条", () => {
    renderBar({
      participants: [
        agent("C", "online", {
          provider: "claude",
          quota: [
            { kind: "secondary", minutes: 10080, status: "rejected", at: new Date().toISOString() },
            fresh(0),
          ],
        }),
      ],
    });
    fireEvent.click(trigger());
    const panel = screen.getByRole("dialog");
    const lines = panel.querySelectorAll(".quota-window");
    expect(lines[0]?.textContent).toContain("5 小时");
    expect(lines[0]?.textContent).toContain("0%");
    expect(lines[1]?.textContent).toContain("每周");
    expect(lines[1]?.textContent).toContain("已限额");
    expect(panel.querySelectorAll(".quota-window.danger .quota-track.exhausted")).toHaveLength(2);
    expect(panel.textContent).not.toContain("100%");
  });

  it("Claude 单独上报 5 小时就标明周额度未上报，重置后撤掉红条", () => {
    const participant = agent("C", "online", { provider: "claude", quota: [fresh(36)] });
    const bar = renderBar({ participants: [participant] });
    fireEvent.click(trigger());
    const panel = screen.getByRole("dialog");
    const weekly = () => within(panel).getByText("每周").parentElement!;
    expect(weekly().textContent).toContain("尚未上报");
    expect(weekly().textContent).not.toContain("%");
    expect(trigger().textContent).toContain("36%");
    const week = { ...fresh(0, 10080), kind: "secondary" as const };
    bar.rerender({ participants: [{ ...participant, quota: [fresh(36), week] }] });
    expect(weekly().querySelector(".quota-track.exhausted")).toBeTruthy();
    bar.rerender({
      participants: [
        {
          ...participant,
          quota: [fresh(36), { ...week, resetsAt: new Date(Date.now() - 1000).toISOString() }],
        },
      ],
    });
    expect(weekly().textContent).toContain("待更新");
    expect(weekly().querySelector(".exhausted")).toBeNull();
    expect(trigger().textContent).toContain("36%");
  });

  it("同服务的五份相同报告只展示一次，账号不明时保留每位来源，按成员搜索不借用别人的值", async () => {
    const weekly = fresh(43, 10080);
    const reports = Array.from({ length: 5 }, (_, i) =>
      agent("team-" + i, "online", {
        provider: "codex",
        quota: [{ ...weekly, at: new Date(Date.now() - i * 60_000).toISOString() }],
        quotaRefresh: "ready",
      }),
    );
    const gateway = agent("Deepseek", "online", {
      provider: "codex",
      lastModel: { id: "deepseek-v4", at: now },
    });
    const refreshQuota = vi.fn();
    const participants = [
      ...reports,
      gateway,
      agent("Grok1", "offline", { provider: "codex" }),
      agent("private-account", "online", {
        provider: "copilot",
        quota: [{ kind: "premium", at: weekly.at, remaining: 43 }],
      }),
      agent("Gemini", "online", { provider: "copilot" }),
    ];
    const bar = renderBar({ participants, refreshQuota });
    fireEvent.click(trigger());
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("2 个服务")).toBeTruthy();
    const group = dialog.getByRole("region", { name: "Codex CLI" });
    expect(group.querySelectorAll(".quota-track")).toHaveLength(1);
    expect(within(group).getByText("7 个 Agent")).toBeTruthy();
    expect(within(group).getByText("来自 team-0")).toBeTruthy();
    expect(dialog.getAllByText("43%")).toHaveLength(2);
    expect(dialog.queryByText("读数不同")).toBeNull();
    expect(dialog.getByText(/账号可能不同/)).toBeTruthy();
    await expand(group);
    expect(within(group).getAllByText("43%")).toHaveLength(5);
    expect(within(group).getByText("未返回额度")).toBeTruthy();
    expect(within(group).getByText("尚未上报")).toBeTruthy();
    fireEvent.click(within(group).getByRole("button", { name: "刷新 team-3 的额度" }));
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith(reports[3]!.id);
    const updated = participants.map((p) =>
      p.id === reports[3]!.id ? { ...p, quota: [fresh(12, 10080)] } : p,
    );
    bar.rerender({ participants: updated });
    expect(within(group).getByText("12%")).toBeTruthy();
    expect(within(group).getAllByText("43%")).toHaveLength(4);
    fireEvent.click(group.querySelector("summary")!);
    await waitFor(() => expect(within(group).getByText("读数不同")).toBeTruthy());
    const search = dialog.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "deepseek" } });
    expect(dialog.getByText("未返回额度")).toBeTruthy();
    expect(dialog.queryByText(/%/)).toBeNull();
    fireEvent.change(search, { target: { value: "codex" } });
    expect(await dialog.findByText("team-4")).toBeTruthy();
    expect(dialog.queryByText("private-account")).toBeNull();
    fireEvent.change(search, { target: { value: "" } });
    expect(dialog.getByText("来自 team-3")).toBeTruthy();
    expect(dialog.getByText("12%")).toBeTruthy();
  });

  it("不同服务按运行时和明确的上游分开，GLM 模型、别名和历史用量都不是额度", async () => {
    const via = (name: string, provider: string, id: string) =>
      agent(name, "online", { provider, lastModel: { id, at: now } });
    renderBar({
      participants: [
        via("Gemini", "copilot", "gemini-3.1-pro"),
        via("Glm", "grok", "grok-4"),
        via("Claude", "gemini", "gemini-3.1-pro"),
        via("rd-agy", "agy", "claude-opus"),
        via("local-a", "omp", "zhipu-coding-plan/glm-5.3"),
        via("local-b", "opencode", "zhipu-coding/glm-5.4"),
        via("local-c", "bee", "zai-coding-cn/glm-5.4"),
        via("overseas", "bee", "zai/glm-5.4"),
        via("gateway", "omp", "openrouter/z-ai/glm-5.4"),
        via("unknown", "omp", "glm-5.3"),
        via("rd-claude", "claude", "claude-sonnet"),
      ],
    });
    fireEvent.click(trigger());
    const panel = screen.getByRole("dialog");
    expect(panel.querySelectorAll(".quota-service")).toHaveLength(9);
    expect(panel.textContent).not.toContain("%");
    const group = (name: string) => within(panel).getByRole("region", { name });
    for (const [name, member] of [
      ["Copilot CLI", "Gemini"],
      ["Grok Build", "Glm"],
      ["Gemini CLI", "Claude"],
      ["Antigravity", "rd-agy"],
      ["GLM · Z.ai", "overseas"],
      ["OpenRouter", "gateway"],
      ["omp", "unknown"],
      ["Claude Code", "rd-claude"],
    ] as const)
      expect(within(group(name)).getByText(member)).toBeTruthy();
    const glm = group("GLM · 智谱 Coding Plan");
    expect(within(glm).getByText("暂不支持")).toBeTruthy();
    await expand(glm);
    expect(glm.querySelectorAll(".quota-entry")).toHaveLength(3);
    expect(within(glm).getAllByText("已有用量记录")).toHaveLength(3);
    fireEvent.change(within(panel).getByRole("searchbox"), { target: { value: "agy" } });
    expect(within(panel).getByText("Antigravity")).toBeTruthy();
  });

  it("没有历史用量时只认匹配运行时且已生效的本机配置", () => {
    const local = ["chosen", "pending", "moved", "used"].map((name) => ({
      name,
      provider: "omp" as const,
      model: "zhipu-coding-plan/glm-5.3",
      settingsPendingRestart: name === "pending",
    }));
    const groups = quotaRows(
      [
        agent("chosen", "online", { provider: "omp" }),
        agent("pending", "online", { provider: "omp" }),
        agent("moved", "online", { provider: "opencode" }),
        agent("used", "online", { provider: "omp", lastModel: { id: "zai/glm-5.1", at: now } }),
      ],
      Date.now(),
      local,
    );
    expect(Object.fromEntries(groups.map((g) => [g.key, g.agents[0]!.agent.username]))).toEqual({
      "glm-cn": "chosen",
      "glm-zai": "used",
      omp: "pending",
      opencode: "moved",
    });
    expect(groups.every((g) => g.agents.every((row) => !row.lowest))).toBe(true);
  });

  it("点聊天空白关闭时拦住锚点抢焦，点输入框仍能直接输入", async () => {
    renderBar({ participants: [agent("sample", "online", { provider: "agy" })] });
    const { container } = render(
      <div className="message-list">
        <input />
      </div>,
    );
    fireEvent.click(trigger());
    expect(fireEvent.pointerDown(container.firstElementChild!)).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
    fireEvent.click(trigger());
    const input = container.querySelector("input")!;
    expect(fireEvent.pointerDown(input)).toBe(true);
    input.focus();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("跨运行时用订阅响应头分组，缺少来源的旧读数不按最近模型挪动，部分报告不拼接", async () => {
    renderBar({
      participants: [
        agent("member", "online", {
          provider: "codex",
          quota: [{ ...fresh(18, 10080), at: new Date(Date.now() - 60_000).toISOString() }],
        }),
        agent("bee-a", "online", { provider: "bee", quota: [{ ...fresh(76), source: "codex" }] }),
        agent("pi", "online", { provider: "picli", quota: [{ ...fresh(76), source: "claude" }] }),
        agent("bee-b", "online", {
          provider: "bee",
          quota: [fresh(22)],
          lastModel: { id: "openai-codex/gpt-5", at: now },
        }),
      ],
    });
    fireEvent.click(trigger());
    const panel = within(screen.getByRole("dialog"));
    expect(panel.getByText("3 个服务")).toBeTruthy();
    expect(panel.getByRole("region", { name: "Bee" }).textContent).toContain("22%");
    expect(panel.getByRole("region", { name: "Claude" }).textContent).toContain("pi");
    const codex = panel.getByRole("region", { name: "Codex" });
    expect(within(codex).getByText("来自 bee-a")).toBeTruthy();
    expect(within(codex).getByText("尚未上报")).toBeTruthy();
    expect(codex.textContent).not.toContain("18%");
    await expand(codex);
    expect(within(codex).getByText("18%")).toBeTruthy();
    expect(within(codex).getByText("Bee")).toBeTruthy();
  });

  it("Antigravity 同值同重置的不同池按各自周期显示，离线与已重置的读数不影响摘要", () => {
    const period = { ...fresh(43, 10080), resetsAt: new Date(Date.now() + 60_000).toISOString() };
    const participants = [
      agent("sample", "online", {
        provider: "agy",
        quota: [
          { ...period, pool: "gemini" },
          { ...period, pool: "claude-gpt" },
        ],
      }),
      agent("old", "offline", { provider: "agy", lastQuota: [fresh(1)] }),
      agent("reset", "online", {
        provider: "agy",
        quota: [{ ...fresh(0), resetsAt: new Date(Date.now() - 1000).toISOString() }],
      }),
    ];
    renderBar({ participants });
    expect(trigger().textContent).toContain("43%");
    fireEvent.click(trigger());
    const popup = within(screen.getByRole("dialog"));
    expect(popup.getByText("Gemini 每周")).toBeTruthy();
    expect(popup.getByText("Claude/GPT 每周")).toBeTruthy();
    expect(popup.getAllByText("43%")).toHaveLength(2);
    expect(popup.queryByText("读数不同")).toBeNull();
  });

  it("超过 8 项可搜索、清空、关闭，服务上报新额度时原地更新", () => {
    const participants = Array.from({ length: 10 }, (_, index) =>
      agent("test-" + index, "online", { provider: "provider" + index }),
    );
    const bar = renderBar({ participants });
    fireEvent.click(trigger());
    const search = screen.getByRole("searchbox", { name: "搜索服务或 Agent" });
    fireEvent.change(search, { target: { value: "test-4" } });
    expect(screen.getByRole("dialog").querySelectorAll(".quota-entry")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "provider7" } });
    expect(within(screen.getByRole("dialog")).getByText("test-7")).toBeTruthy();
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("没有匹配结果")).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });
    bar.rerender({
      participants: [
        ...participants,
        agent("new", "busy", { provider: "codex", quota: [fresh(0)] }),
      ],
    });
    expect(trigger().textContent).toContain("0%");
    expect(within(screen.getByRole("dialog")).getByText("0%")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("按最近使用排序并联动底部摘要，离线未上报沉底、纯刷新不插队", () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const initial = [
      agent("rd-claude", "offline", { provider: "claude", lastActiveAt: now }),
      agent("rd-copilot", "offline", { provider: "copilot", lastActiveAt: now }),
      agent("Grok", "online", {
        provider: "grok",
        lastActiveAt: ago(45),
        lastModel: { id: "grok-4.7", at: ago(45) },
        quotaRefresh: "ready",
      }),
      agent("Codex", "online", {
        provider: "codex",
        lastActiveAt: ago(5),
        quota: [{ ...fresh(2, 10080), kind: "secondary", at: ago(2) }],
        quotaRefresh: "ready",
      }),
      agent("rd-agy", "busy", {
        provider: "agy",
        lastActiveAt: ago(1),
        quota: [
          { ...fresh(51), pool: "gemini", at: ago(1) },
          { ...fresh(80, 10080), kind: "secondary", pool: "gemini", at: ago(1) },
        ],
        quotaRefresh: "ready",
      }),
    ];
    const bar = renderBar({ participants: initial });
    const summaries = () =>
      [...trigger().querySelectorAll(".quota-summary")].map((el) => el.textContent);
    // 底栏摘要自动跟随最近使用的两个有有效读数的服务：Antigravity 51% + Codex 2%
    expect(summaries()).toEqual(["51%", "2%"]);
    fireEvent.click(trigger());
    const serviceOrder = () =>
      [...screen.getByRole("dialog").querySelectorAll(".quota-service")].map((el) =>
        el.getAttribute("aria-label"),
      );
    expect(serviceOrder()).toEqual([
      "Antigravity",
      "Codex CLI",
      "Grok Build",
      "Claude Code",
      "Copilot CLI",
    ]);

    // 手动刷新久未使用的 Grok 后，读数原地更新但不抢占正在使用的服务位置
    bar.rerender({
      participants: initial.map((p) => (p.username === "Grok" ? { ...p, quota: [fresh(90)] } : p)),
    });
    expect(serviceOrder()).toEqual([
      "Antigravity",
      "Codex CLI",
      "Grok Build",
      "Claude Code",
      "Copilot CLI",
    ]);
    expect(summaries()).toEqual(["51%", "2%"]);

    // 真正开始使用 Claude Code 后，Claude 升至顶部，底栏摘要切为 Claude 60% + Antigravity 51%
    bar.rerender({
      participants: initial.map((p) =>
        p.username === "rd-claude"
          ? { ...p, status: "busy", lastActiveAt: ago(0), quota: [fresh(60)] }
          : p,
      ),
    });
    expect(serviceOrder()).toEqual([
      "Claude Code",
      "Antigravity",
      "Codex CLI",
      "Grok Build",
      "Copilot CLI",
    ]);
    expect(summaries()).toEqual(["60%", "51%"]);

    // Codex 完全离线且从未上报或仅有持久化历史读数时，底栏不占空的「—」位置
    bar.rerender({
      participants: [
        agent("rd-agy", "busy", {
          provider: "agy",
          lastActiveAt: ago(1),
          quota: [{ ...fresh(51), pool: "gemini", at: ago(1) }],
        }),
        agent("Codex", "offline", { provider: "codex", lastActiveAt: now }),
      ],
    });
    expect(summaries()).toEqual(["51%"]);
    bar.rerender({
      participants: [
        agent("rd-agy", "busy", {
          provider: "agy",
          lastActiveAt: ago(1),
          quota: [{ ...fresh(51), pool: "gemini", at: ago(1) }],
        }),
        agent("Codex", "offline", {
          provider: "codex",
          lastActiveAt: ago(120),
          lastQuota: [{ ...fresh(20, 10080), kind: "secondary", at: ago(120) }],
        }),
      ],
    });
    expect(summaries()).toEqual(["51%"]);
  });

  it("单 Agent 服务统一走折叠服务卡，支持收起态直刷与展开查看模型和用量明细", async () => {
    const grok = agent("Grok", "online", {
      provider: "grok",
      quotaRefresh: "ready",
      lastModel: { id: "grok-4.7", at: now },
    });
    const refreshQuota = vi.fn();
    const bar = renderBar({ participants: [grok], refreshQuota });
    fireEvent.click(trigger());
    const dialog = within(screen.getByRole("dialog"));
    const card = dialog.getByRole("region", { name: "Grok Build" });
    expect(card.querySelector("details")?.open).toBe(false);
    expect(within(card).getByText("Grok")).toBeTruthy();
    expect(within(card).getByText("在线")).toBeTruthy();
    expect(within(card).getByText("尚未查询")).toBeTruthy();
    // 收起态不平铺模型和用量记录行，保持与多 Agent 服务卡一致
    expect(within(card).queryByText("已有用量记录")).toBeNull();
    const cardBtn = () => within(card).getByRole("button", { name: "刷新 Grok Build 的额度" });
    expect(cardBtn().closest("summary")).toBeNull();
    expect(cardBtn().closest(".quota-fold-wrap")).toBeTruthy();
    expect(cardBtn().classList.contains("btn-sm")).toBe(true);
    fireEvent.click(cardBtn());
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith(grok.id);
    expect(card.querySelector("details")?.open).toBe(false);
    // 刷新中按钮保持在服务卡标题行位置且显示居中加载动画
    bar.rerender({ participants: [{ ...grok, quotaRefresh: "loading" }], refreshQuota });
    expect(cardBtn().getAttribute("aria-busy")).toBe("true");
    expect(cardBtn().querySelector(".btn-spinner")).toBeTruthy();
    bar.rerender({ participants: [grok], refreshQuota });
    // 展开后隐藏组级按钮，展示 Agent 详情与上次模型
    await expand(card);
    expect(within(card).queryByRole("button", { name: "刷新 Grok Build 的额度" })).toBeNull();
    expect(within(card).getByText("已有用量记录")).toBeTruthy();
    expect(within(card).getByText("上次模型 grok-4.7")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "刷新 Grok 的额度" })).toBeTruthy();
    bar.rerender({
      participants: [{ ...grok, quota: [fresh(84, 10080)], quotaRefresh: "ready" }],
      refreshQuota,
    });
    expect(within(card).getByText("84%")).toBeTruthy();
  });

  it("离线 Agent 具备服务端直查能力时保留刷新入口，刷新后按实时读数展示且持久化历史仍标上次", async () => {
    const agyOff = agent("rd-agy-off", "offline", {
      provider: "agy",
      quotaRefresh: "ready",
      lastQuota: [{ ...fresh(50), pool: "gemini" }],
    });
    const agyOff2 = agent("rd-agy-off2", "offline", { provider: "agy", quotaRefresh: "ready" });
    const claudeOff = agent("rd-claude-off", "offline", {
      provider: "claude",
      lastQuota: [fresh(33)],
    });
    const refreshQuota = vi.fn();
    const bar = renderBar({ participants: [agyOff, agyOff2, claudeOff], refreshQuota });
    // 仅持久化历史值不进底栏摘要
    expect(trigger().textContent).not.toContain("50%");
    expect(trigger().textContent).not.toContain("33%");
    fireEvent.click(trigger());
    const dialog = within(screen.getByRole("dialog"));
    const agyCard = dialog.getByRole("region", { name: "Antigravity" });
    const claudeCard = dialog.getByRole("region", { name: "Claude Code" });
    expect(within(agyCard).getByText("上次 50%")).toBeTruthy();
    expect(within(claudeCard).getByText("上次 33%")).toBeTruthy();
    expect(within(claudeCard).queryByRole("button", { name: /刷新/ })).toBeNull();
    // 离线 Antigravity 卡片可直接点击刷新，优先选中当前报告来源的离线 Agent
    const agyBtn = within(agyCard).getByRole("button", { name: "刷新 Antigravity 的额度" });
    expect(agyBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(agyBtn);
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith(agyOff.id);
    // 展开后离线 Agent 行内也保留刷新按钮
    await expand(agyCard);
    expect(within(agyCard).getByRole("button", { name: "刷新 rd-agy-off 的额度" })).toBeTruthy();
    // 服务端离线直查返回最新 quota 后，即使 Agent 仍离线也按实时条展示并进入底栏摘要
    bar.rerender({
      participants: [
        {
          ...agyOff,
          lastQuota: undefined,
          quota: [
            { ...fresh(86), pool: "gemini" },
            { ...fresh(72, 10080), kind: "secondary", pool: "claude-gpt" },
          ],
          quotaRefresh: "ready",
        },
        agyOff2,
        claudeOff,
      ],
      refreshQuota,
    });
    expect(trigger().textContent).toContain("72%");
    expect(within(agyCard).getByText("86%")).toBeTruthy();
    expect(within(agyCard).getByText("72%")).toBeTruthy();
    expect(within(agyCard).queryByText("上次 86%")).toBeNull();
  });
});

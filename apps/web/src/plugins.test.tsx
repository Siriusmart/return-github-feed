// @vitest-environment jsdom
import { PluginAccessEditor } from "./plugin-access";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  LocalPlugin,
  PluginInstallResponse,
  PluginMarketResponse,
  PluginSummary,
} from "@superhive/protocol";
import {
  PluginSidePanel,
  PluginsSettingsPanel,
  pluginLayout,
  pluginPanelKey,
  type LocalPluginsApi,
} from "./plugins";
import { docsHref } from "./docs-link";

const summary: PluginSummary = {
  id: "dice",
  name: "骰子",
  version: "0.1.0",
  description: "",
  permissions: ["members:read", "composer:write"],
  panels: [{ id: "main", title: "骰子", entry: "panel.html" }],
  commands: [{ name: "roll", description: "掷骰子", panel: "main" }],
};

const context = {
  roomId: "general",
  locale: "zh-CN",
  theme: "dark" as const,
  viewer: "owner" as const,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("右侧栏插件面板", () => {
  it("凭登录换限时地址，iframe 无同源沙箱；加载后把 / 命令交给面板", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ url: "/api/plugin-frames/tok/panel.html" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      plugins: [summary],
      active: undefined,
      setActive: vi.fn(),
      base: "http://hive.test",
      authToken: "token",
      roomId: "general",
      context,
      api: { messages: vi.fn(() => []), members: vi.fn(() => []), insertIntoComposer: vi.fn() },
    };
    const { container, rerender } = render(<PluginSidePanel {...props} command={undefined} />);
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith(
      "http://hive.test/api/rooms/general/plugins/dice/panels/main/frame",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer token" },
      }),
    );
    const frame = container.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe("http://hive.test/api/plugin-frames/tok/panel.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    // 权限说明随面板一起显示
    expect(screen.getByText("读取房间成员 · 往输入框里填文字")).toBeTruthy();

    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const command = {
      key: pluginPanelKey("dice", "main"),
      name: "roll",
      args: "2d6",
      nonce: 1,
      roomId: props.roomId,
      onDelivered: vi.fn(),
    };
    // 面板还没加载完：先存着
    rerender(<PluginSidePanel {...props} command={command} />);
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ event: "command" }), "*");
    fireEvent.load(frame);
    expect(post).toHaveBeenCalledWith(
      { superhive: 1, kind: "event", event: "command", data: { name: "roll", args: "2d6" } },
      "*",
    );
    expect(command.onDelivered).toHaveBeenCalledOnce();
    rerender(<PluginSidePanel {...props} command={{ ...command, roomId: "other", nonce: 2 }} />);
    expect(command.onDelivered).toHaveBeenCalledOnce();
    // 同一个 nonce 不重复送；再输一次（新 nonce）照送
    post.mockClear();
    rerender(<PluginSidePanel {...props} command={{ ...command }} />);
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ event: "command" }), "*");
    rerender(<PluginSidePanel {...props} command={{ ...command, nonce: 2 }} />);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ event: "command" }), "*");
  });

  it("面板地址取不到时说明原因", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 })),
    );
    render(
      <PluginSidePanel
        plugins={[summary]}
        active={undefined}
        setActive={vi.fn()}
        command={undefined}
        base=""
        authToken="token"
        roomId="general"
        context={context}
        api={{ messages: () => [], members: () => [], insertIntoComposer: vi.fn() }}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("404");
  });
});

function localPlugin(patch: Partial<LocalPlugin> = {}): LocalPlugin {
  return {
    id: "dice",
    name: "骰子",
    version: "0.2.0",
    revision: "dice-r1",
    approvalVersion: "s1",
    description: "掷骰子",
    dir: "/data/plugins/dice",
    requested: ["members:read", "composer:write"],
    guests: false,
    panels: [{ id: "main", title: "骰子", entry: "panel.html" }],
    commands: [{ name: "roll", description: "掷骰子", panel: "main" }],
    mcpServers: [
      {
        name: "dice",
        command: "node",
        args: ["./mcp.mjs"],
        description: "给 Agent 一个 roll_dice 工具",
        providers: [],
        state: "pending",
      },
    ],
    state: "needs-approval",
    ...patch,
  };
}

function sampleMarket(patch: Partial<PluginMarketResponse> = {}): PluginMarketResponse {
  return {
    registryUrl:
      "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json",
    repository: "wangrongding/SuperHive-Plugins",
    defaultBranch: "main",
    fetchedAt: "2026-12-25T02:00:00.000Z",
    cached: false,
    hostVersion: "0.9.12",
    categories: [
      { id: "workflow", name: "协作流程", nameEn: "Workflow" },
      { id: "knowledge", name: "知识与资料", nameEn: "Knowledge" },
    ],
    plugins: [
      {
        id: "kanban",
        apiVersion: 2,
        name: "任务看板",
        nameEn: "Task Board",
        version: "1.0.0",
        description: "共享任务看板",
        descriptionEn: "Shared task board",
        author: "SuperHive",
        homepage: "https://github.com/wangrongding/SuperHive-Plugins/tree/main/plugins/kanban",
        engines: { superhive: ">=0.9.10" },
        permissions: ["members:read", "records:read", "records:write"],
        guests: true,
        category: "workflow",
        tags: ["kanban", "tasks"],
        featured: true,
        official: true,
        path: "plugins/kanban",
        contributes: {
          panels: [{ id: "board", title: "看板", titleEn: "Board", placement: "side-tab" }],
          commands: [{ name: "task", description: "新建任务" }],
          resources: ["tasks"],
          mcpServers: [],
        },
        totalBytes: 24_394,
        fileCount: 5,
        status: "not-installed",
        compatible: true,
      },
      {
        id: "bookmarks",
        apiVersion: 2,
        name: "房间书签",
        nameEn: "Room Bookmarks",
        version: "1.0.0",
        description: "收藏链接与代码片段",
        descriptionEn: "Save links and snippets",
        author: "SuperHive",
        engines: { superhive: ">=0.9.10" },
        permissions: ["composer:write", "records:read"],
        guests: true,
        category: "knowledge",
        tags: ["bookmarks"],
        featured: true,
        official: true,
        path: "plugins/bookmarks",
        contributes: {
          panels: [{ id: "list", title: "书签", titleEn: "Bookmarks", placement: "side-tab" }],
          commands: [{ name: "save", description: "保存书签" }],
          resources: ["items"],
          mcpServers: [],
        },
        totalBytes: 22_542,
        fileCount: 5,
        status: "not-installed",
        compatible: true,
      },
    ],
    ...patch,
  };
}

function settingsApi(plugins: LocalPlugin[]): LocalPluginsApi & {
  plugins: ReturnType<typeof vi.fn>;
  pluginMarket: ReturnType<typeof vi.fn>;
  installPlugin: ReturnType<typeof vi.fn>;
  installPluginFromGitHub: ReturnType<typeof vi.fn>;
  installPluginFromFolder: ReturnType<typeof vi.fn>;
  importPluginZip: ReturnType<typeof vi.fn>;
  openPluginsDir: ReturnType<typeof vi.fn>;
  uninstallPlugin: ReturnType<typeof vi.fn>;
} {
  return {
    mode: "local",
    plugins: vi.fn(async () => ({
      dir: "/data/plugins",
      canOpenDir: true,
      mcpProviders: ["claude", "codex"] as const,
      plugins,
    })) as never,
    grantPlugin: vi.fn(async () => plugins[0]!),
    revokePlugin: vi.fn(async () => undefined),
    setPluginMcp: vi.fn(async () => plugins[0]!),
    pluginMarket: vi.fn(async () => sampleMarket()),
    installPlugin: vi.fn(async (pluginId: string): Promise<PluginInstallResponse> => ({
      plugin: localPlugin({
        id: pluginId,
        name: pluginId === "kanban" ? "任务看板" : pluginId,
        version: "1.0.0",
        state: "needs-approval",
        source: {
          kind: "registry",
          registryUrl:
            "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json",
          repository: "wangrongding/SuperHive-Plugins",
          branch: "main",
          pluginId,
          path: `plugins/${pluginId}`,
          version: "1.0.0",
          manifestSha256: "a".repeat(64),
          installedAt: "2026-12-25T02:00:00.000Z",
        },
      }),
      installedFrom: {
        kind: "registry",
        registryUrl:
          "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json",
        repository: "wangrongding/SuperHive-Plugins",
        branch: "main",
        pluginId,
        path: `plugins/${pluginId}`,
        version: "1.0.0",
        manifestSha256: "a".repeat(64),
        installedAt: "2026-12-25T02:00:00.000Z",
      },
      updated: false,
    })),
    installPluginFromGitHub: vi.fn(async (spec: string): Promise<PluginInstallResponse> => ({
      plugin: localPlugin({
        id: "custom-notes",
        name: "自定义便签",
        version: "1.0.0",
        state: "needs-approval",
        source: {
          kind: "github",
          repository: spec,
          ref: "HEAD",
          commit: "a".repeat(40),
          subdir: "",
          pluginId: "custom-notes",
          version: "1.0.0",
          manifestSha256: "a".repeat(64),
          installedAt: "2026-12-25T02:00:00.000Z",
        },
      }),
      installedFrom: {
        kind: "github",
        repository: spec,
        ref: "HEAD",
        commit: "a".repeat(40),
        subdir: "",
        pluginId: "custom-notes",
        version: "1.0.0",
        manifestSha256: "a".repeat(64),
        installedAt: "2026-12-25T02:00:00.000Z",
      },
      updated: false,
    })),
    installPluginFromFolder: vi.fn(async (): Promise<PluginInstallResponse> => ({
      plugin: localPlugin({
        id: "local-tool",
        name: "本地工具",
        version: "1.0.0",
        state: "needs-approval",
        source: {
          kind: "local",
          origin: "folder",
          label: "local-tool",
          pluginId: "local-tool",
          version: "1.0.0",
          manifestSha256: "b".repeat(64),
          installedAt: "2026-12-25T02:00:00.000Z",
        },
      }),
      installedFrom: {
        kind: "local",
        origin: "folder",
        label: "local-tool",
        pluginId: "local-tool",
        version: "1.0.0",
        manifestSha256: "b".repeat(64),
        installedAt: "2026-12-25T02:00:00.000Z",
      },
      updated: false,
    })),
    importPluginZip: vi.fn(async (file: File): Promise<PluginInstallResponse> => ({
      plugin: localPlugin({
        id: "zip-tool",
        name: "压缩包插件",
        version: "1.0.0",
        state: "needs-approval",
        source: {
          kind: "local",
          origin: "zip",
          label: file.name,
          pluginId: "zip-tool",
          version: "1.0.0",
          manifestSha256: "c".repeat(64),
          installedAt: "2026-12-25T02:00:00.000Z",
        },
      }),
      installedFrom: {
        kind: "local",
        origin: "zip",
        label: file.name,
        pluginId: "zip-tool",
        version: "1.0.0",
        manifestSha256: "c".repeat(64),
        installedAt: "2026-12-25T02:00:00.000Z",
      },
      updated: false,
    })),
    openPluginsDir: vi.fn(async () => ({ opened: true, dir: "/data/plugins" })),
    uninstallPlugin: vi.fn(async (id: string) => ({ uninstalled: true, id })),
  };
}

describe("设置 · 插件", () => {
  it("keeps the selected room across approvals and permission saves in either order", async () => {
    const rooms = ["general", "lab-12"].map((id) => ({
      id,
      name: id,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    let plugin = localPlugin({ apiVersion: 2, revision: "r1", guests: true, mcpServers: [] });
    let version = 0;
    const api: LocalPluginsApi = {
      ...settingsApi([]),
      plugins: async () => ({ dir: "/plugins", mcpProviders: [], plugins: [plugin], rooms }),
      grantPlugin: async (_, approval) => {
        plugin = {
          ...plugin,
          approvalVersion: `saved-${version}`,
          state: "enabled",
          grant: {
            rooms: approval!.rooms,
            grantedAt: new Date(++version).toISOString(),
            version: "1.0.0",
            permissions: plugin.requested,
          },
        };
        return plugin;
      },
    };
    render(<PluginsSettingsPanel api={api} />);
    fireEvent.click(await screen.findByText("批准并启用"));
    await screen.findByText("保存权限");
    const picker = () => screen.getByRole("combobox", { name: "启用房间" });
    const changeRoom = (id: string) => {
      fireEvent.click(picker());
      fireEvent.click(screen.getByRole("option", { name: new RegExp("#" + id) }));
    };
    changeRoom("lab-12");
    fireEvent.click(screen.getByLabelText("访客 · 查看"));
    fireEvent.click(screen.getByText("在此房间启用"));
    await screen.findByText("在此房间停用");
    expect(picker().textContent).toContain("#lab-12");
    changeRoom("general");
    expect((screen.getByLabelText("访客 · 查看") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText("房主的 Agent · 查看"));
    fireEvent.click(screen.getByText("保存权限"));
    await screen.findByText("已批准 骰子。");
    expect(picker().textContent).toContain("#general");
    expect(plugin.grant?.rooms).toMatchObject([
      { roomId: "lab-12", guest: ["read"], agent: [] },
      { roomId: "general", guest: [], agent: ["read"] },
    ]);
  });

  it("列出权限说明，批准后刷新；MCP 要先批准插件", async () => {
    const api = settingsApi([localPlugin()]);
    render(<PluginsSettingsPanel api={api} />);
    expect(await screen.findByText("读取房间成员")).toBeTruthy();
    expect(screen.getByText("只填进输入框，发不发由你决定；插件不能替你发消息。")).toBeTruthy();
    expect(screen.getByText("只有你（访客看不到）")).toBeTruthy();
    expect(screen.getByText("先批准插件，再确认 MCP。")).toBeTruthy();
    // 整组放在 disabled 的 fieldset 里
    expect(screen.getByRole("checkbox", { name: "Claude Code" }).matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "批准" }));
    expect(api.grantPlugin).toHaveBeenCalledWith("dice", {
      revision: "dice-r1",
      approvalVersion: "s1",
      previous: null,
    });
    await waitFor(() => expect(api.plugins).toHaveBeenCalledTimes(2));
  });

  it("升级多申请的权限标出「新增」，按钮变成重新批准", async () => {
    const api = settingsApi([
      localPlugin({
        requested: ["members:read", "room:read"],
        grant: { permissions: ["members:read"], version: "0.1.0", grantedAt: "x" },
      }),
    ]);
    render(<PluginsSettingsPanel api={api} />);
    expect(await screen.findByText("新增")).toBeTruthy();
    expect(screen.getByText("新版本多申请了权限，重新批准前整个插件停用。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重新批准" }));
    expect(api.grantPlugin).toHaveBeenCalledWith("dice", {
      revision: "dice-r1",
      approvalVersion: "s1",
      previous: "x",
    });
    await waitFor(() => expect(api.plugins).toHaveBeenCalledTimes(2));
  });

  it("撤销要确认；逐个勾选运行时写入 MCP", async () => {
    const api = settingsApi([
      localPlugin({
        state: "enabled",
        grant: {
          permissions: ["members:read", "composer:write"],
          version: "0.2.0",
          grantedAt: "x",
        },
      }),
    ]);
    render(<PluginsSettingsPanel api={api} />);
    const revoke = await screen.findByRole("button", { name: "撤销" });
    fireEvent.click(revoke);
    let dialog = await screen.findByRole("alertdialog", { name: "撤销 骰子？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revokePlugin).not.toHaveBeenCalled();
    fireEvent.click(revoke);
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(api.revokePlugin).toHaveBeenCalledWith("dice"));

    const save = await screen.findByRole("button", { name: "全部移除" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Codex CLI" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "确认写入" }));
    await waitFor(() => expect(api.setPluginMcp).toHaveBeenCalledWith("dice", "dice", ["codex"]));
  });

  it("旧版 Server 没有接口时说明原因", async () => {
    const api = settingsApi([]);
    api.plugins.mockRejectedValue(Object.assign(new Error("x"), { status: 404 }));
    render(<PluginsSettingsPanel api={api} />);
    expect(await screen.findByText(/没有开放插件/)).toBeTruthy();
  });

  it("插件市场支持分类与关键词筛选，一键安装后自动切回「已安装」并高亮待审批", async () => {
    let installed: LocalPlugin[] = [];
    const api = settingsApi([]);
    api.plugins.mockImplementation(async () => ({
      dir: "/data/plugins",
      mcpProviders: ["claude"],
      plugins: installed,
      rooms: [{ id: "general", name: "general", createdAt: "2026-01-01T00:00:00.000Z" }],
    }));
    api.installPlugin.mockImplementation(async (pluginId: string) => {
      const next = localPlugin({
        id: pluginId,
        apiVersion: 2,
        revision: "rev-kanban",
        name: "任务看板",
        version: "1.0.0",
        mcpServers: [],
        state: "needs-approval",
        source: {
          kind: "registry",
          registryUrl:
            "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json",
          repository: "wangrongding/SuperHive-Plugins",
          branch: "main",
          pluginId,
          path: "plugins/kanban",
          version: "1.0.0",
          manifestSha256: "b".repeat(64),
          installedAt: "2026-12-25T02:00:00.000Z",
        },
      });
      installed = [next];
      return { plugin: next, installedFrom: next.source!, updated: false };
    });

    render(<PluginsSettingsPanel api={api} />);
    // 空列表引导直接打开市场
    fireEvent.click(await screen.findByRole("button", { name: "浏览插件市场" }));
    expect(await screen.findByText("任务看板")).toBeTruthy();
    expect(screen.getByText("房间书签")).toBeTruthy();

    // 分类筛选
    fireEvent.click(screen.getByRole("button", { name: "知识与资料" }));
    expect(screen.queryByText("任务看板")).toBeNull();
    expect(screen.getByText("房间书签")).toBeTruthy();

    // 切回全部并搜索
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索插件" }), {
      target: { value: "kanban" },
    });
    expect(screen.getByText("任务看板")).toBeTruthy();
    expect(screen.queryByText("房间书签")).toBeNull();

    // 一键安装 -> 切回「已安装」并高亮显示审批引导
    fireEvent.click(screen.getByRole("button", { name: "安装" }));
    await waitFor(() => expect(api.installPlugin).toHaveBeenCalledWith("kanban"));
    expect(
      (await screen.findByText(/按房间启用。默认只有房主/)).closest(".plugin-row.highlighted"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "批准并启用" })).toBeTruthy();
  });

  it("检查更新后展示更新条并支持更新；卸载需确认且内置插件不显示卸载按钮", async () => {
    const builtin = localPlugin({ id: "testing", name: "内置测试", builtin: true, mcpServers: [] });
    const kanban = localPlugin({
      id: "kanban",
      name: "任务看板",
      version: "1.0.0",
      state: "enabled",
      mcpServers: [],
      grant: { permissions: ["members:read"], version: "1.0.0", grantedAt: "x" },
    });
    const api = settingsApi([builtin, kanban]);
    api.pluginMarket.mockResolvedValue(
      sampleMarket({
        plugins: [
          {
            ...sampleMarket().plugins[0]!,
            version: "1.1.0",
            status: "update-available",
            installedVersion: "1.0.0",
          },
        ],
      }),
    );

    render(<PluginsSettingsPanel api={api} />);
    await screen.findByText("任务看板");

    // 只有非内置插件显示卸载按钮（共 1 个）
    const uninstallButtons = screen.getAllByRole("button", { name: "卸载" });
    expect(uninstallButtons).toHaveLength(1);

    // 检查更新
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText("发现 1 个可更新插件。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "更新到 v1.1.0" })).toBeTruthy();

    // 卸载需二次确认
    fireEvent.click(uninstallButtons[0]!);
    const dialog = await screen.findByRole("alertdialog", { name: "卸载 任务看板？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(api.uninstallPlugin).toHaveBeenCalledWith("kanban"));
  });

  it("支持从任意 GitHub 仓库、本地文件夹、.zip 导入以及打开插件目录", async () => {
    const api = settingsApi([]);
    render(<PluginsSettingsPanel api={api} />);

    // 打开插件目录
    fireEvent.click(await screen.findByRole("button", { name: "打开插件目录" }));
    await waitFor(() => expect(api.openPluginsDir).toHaveBeenCalledOnce());

    // 空态快捷入口直达自定义导入面板
    fireEvent.click(screen.getByRole("button", { name: "从 GitHub 或本地导入" }));
    const ghInput = await screen.findByRole("textbox", { name: "GitHub 仓库地址" });
    fireEvent.change(ghInput, { target: { value: "alice/custom-notes" } });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    await waitFor(() =>
      expect(api.installPluginFromGitHub).toHaveBeenCalledWith("alice/custom-notes"),
    );
    expect(await screen.findByText("已导入 自定义便签，请核对权限后批准启用。")).toBeTruthy();

    // 切回插件市场 -> 展开本地导入（文件夹 + ZIP）
    fireEvent.click(screen.getByRole("tab", { name: "插件市场" }));
    fireEvent.click(screen.getByRole("button", { name: "导入自定义插件" }));
    fireEvent.click(screen.getByRole("tab", { name: "从本地导入" }));
    fireEvent.change(screen.getByRole("textbox", { name: "本地插件文件夹路径" }), {
      target: { value: "~/my-plugin" },
    });
    fireEvent.click(screen.getByRole("button", { name: "从文件夹导入" }));
    await waitFor(() => expect(api.installPluginFromFolder).toHaveBeenCalledWith("~/my-plugin"));

    // 上传 .zip
    fireEvent.click(screen.getByRole("tab", { name: "插件市场" }));
    fireEvent.click(screen.getByRole("button", { name: "导入自定义插件" }));
    fireEvent.click(screen.getByRole("tab", { name: "从本地导入" }));
    const zipFile = new File([new Uint8Array([80, 75, 5, 6])], "my-plugin.zip", {
      type: "application/zip",
    });
    fireEvent.change(screen.getByLabelText("上传 .zip 插件包"), {
      target: { files: [zipFile] },
    });
    await waitFor(() => expect(api.importPluginZip).toHaveBeenCalledWith(zipFile));
  });

  it("在「已安装」页签点击「检查更新」失败时在状态栏直接提示错误", async () => {
    const api = settingsApi([localPlugin({ state: "enabled", mcpServers: [] })]);
    api.pluginMarket.mockRejectedValue(new Error("无法连接插件来源（ECONNREFUSED）。"));
    render(<PluginsSettingsPanel api={api} />);
    await screen.findByText("骰子");

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("无法连接插件来源（ECONNREFUSED）。");
    expect(status.className).toContain("error");
  });
});

it("pins a single panel and keeps sibling panels and legacy plugins reachable", () => {
  const panel = {
    id: "issues",
    title: "测试",
    entry: "issues.html",
    placement: "side-tab",
  } as const;
  const testing = {
    ...summary,
    id: "testing",
    apiVersion: 2,
    pinned: true,
    panels: [...summary.panels, panel],
  };
  const result = pluginLayout([summary, testing]);
  expect(result.pinned?.key).toBe("testing/issues");
  expect(result.rest.map((p) => p.panels)).toEqual([summary.panels, summary.panels]);
  expect(pluginLayout([summary, { ...testing, pinned: false }]).pinned).toBeUndefined();
});

it("limits default access to the owner and drops write permissions when read access is removed", () => {
  const plugin = localPlugin({
    apiVersion: 2,
    guests: true,
    revision: "r1",
    resources: [
      {
        name: "notes",
        fields: [{ name: "title", type: "text", maxLength: 100 }],
        actions: [{ name: "add", operation: "create", fields: ["title"] }],
      },
    ],
  });
  const room = { id: "general", name: "general", createdAt: "2026-01-01T00:00:00.000Z" };
  const save = vi.fn();
  render(
    <PluginAccessEditor plugin={plugin} rooms={[room]} others={[]} save={save} busy={false} />,
  );
  const apply = () => fireEvent.click(screen.getByText("批准并启用"));
  apply();
  const scope = {
    roomId: room.id,
    createdAt: room.createdAt,
    pin: false,
    owner: ["read", "create"],
    agent: [],
    guest: [],
    guestAgent: [],
  };
  expect(save).toHaveBeenCalledWith({
    revision: "r1",
    approvalVersion: "s1",
    previous: null,
    rooms: [scope],
  });
  fireEvent.click(screen.getByLabelText("房主的 Agent · 新建"));
  apply();
  expect(save.mock.calls[1]![0].rooms).toEqual([{ ...scope, agent: ["read", "create"] }]);
  fireEvent.click(screen.getByLabelText("房主的 Agent · 查看"));
  apply();
  expect(save.mock.calls[2]![0].rooms).toEqual([scope]);
});

it("requires a fresh decision per room on upgrade without carrying over guest grants", () => {
  const rooms = ["one", "two"].map((id) => ({
    id,
    name: id,
    createdAt: "2026-01-01T00:00:00.000Z",
  }));
  const grant = {
    grantedAt: "2026-02-01T00:00:00.000Z",
    version: "1.0.0",
    revision: "before",
    permissions: [],
    rooms: rooms.map((r) => ({
      roomId: r.id,
      createdAt: r.createdAt,
      pin: false,
      owner: ["read" as const],
      agent: [],
      guest: ["read" as const],
      guestAgent: [],
    })),
  };
  const plugin = localPlugin({
    apiVersion: 2,
    guests: true,
    grant,
    revision: "after",
    resources: [],
  });
  const save = vi.fn();
  render(<PluginAccessEditor plugin={plugin} rooms={rooms} others={[]} save={save} busy={false} />);
  expect(screen.queryByText("在此房间停用")).toBeNull();
  expect(screen.queryByText("批量启用")).toBeNull();
  fireEvent.click(screen.getByText("重新批准"));
  expect(save).toHaveBeenCalledWith({
    revision: "after",
    approvalVersion: "s1",
    previous: grant.grantedAt,
    rooms: [{ ...grant.rooms[0], guest: [] }],
  });
});

describe("v2 插件批量启用", () => {
  const rooms = ["one", "two", "three", "four", "five"].map((id, i) => ({
    id,
    name: id,
    createdAt: new Date(i).toISOString(),
  }));
  const scope = (i: number) => ({
    roomId: rooms[i]!.id,
    createdAt: rooms[i]!.createdAt,
    owner: ["read" as const],
    guest: [],
    agent: [],
    guestAgent: [],
    pin: true,
  });
  const grant = {
    revision: "r1",
    grantedAt: "previous",
    version: "1.0.0",
    permissions: [],
    rooms: [{ ...scope(0), pin: false, guest: ["read" as const] }],
  };
  const plugin = localPlugin({
    apiVersion: 2,
    revision: "r1",
    guests: true,
    mcpServers: [],
    panels: [{ id: "notes", title: "笔记", placement: "side-tab", entry: "index.html" }],
  });
  const enabled = { ...plugin, state: "enabled" as const, grant };
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  const check = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;

  it("首次启用可多选、全选和取消，按所选快照提交一次，忽略新建和同名重建的房间", () => {
    const save = vi.fn();
    const props = { plugin, rooms: rooms.slice(0, 3), others: [], busy: false, save };
    const { rerender } = render(<PluginAccessEditor {...props} />);
    fireEvent.click(button("批量启用"));
    expect(button("批准并启用 0 个房间").disabled).toBe(true);
    fireEvent.click(check("#two"));
    expect(check("全选未启用的房间").indeterminate).toBe(true);
    fireEvent.click(check("全选未启用的房间"));
    expect(check("#one").checked).toBe(true);
    fireEvent.click(check("全选未启用的房间"));
    expect(button("批准并启用 0 个房间").disabled).toBe(true);
    fireEvent.click(check("全选未启用的房间"));
    fireEvent.click(check("房主的 Agent · 查看"));
    fireEvent.click(check("固定「笔记」到侧栏"));
    const changed = rooms.map((room, i) =>
      i === 1 ? { ...room, createdAt: new Date(99).toISOString() } : room,
    );
    rerender(<PluginAccessEditor {...props} rooms={changed} busy />);
    expect(check("#two").checked).toBe(false);
    expect(check("#four").checked).toBe(false);
    expect(check("#one").disabled).toBe(true);
    expect(button("批准并启用 2 个房间").disabled).toBe(true);
    rerender(<PluginAccessEditor {...props} rooms={changed} />);
    fireEvent.click(button("批准并启用 2 个房间"));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({
      revision: "r1",
      approvalVersion: "s1",
      previous: null,
      rooms: [0, 2].map((i) => ({ ...scope(i), pin: false, agent: ["read"] })),
    });
  });

  it("追加保留已启用房间的独立配置，跳过待重审房间和被占用的固定位置", () => {
    const save = vi.fn();
    const other = { ...enabled, id: "board", name: "看板", grant: { ...grant, rooms: [scope(1)] } };
    const pendingRooms = [{ roomId: "three", createdAt: rooms[2]!.createdAt }];
    render(
      <PluginAccessEditor
        plugin={{ ...enabled, pendingRooms }}
        rooms={rooms}
        others={[other]}
        busy={false}
        save={save}
      />,
    );
    fireEvent.click(check("访客的 Agent · 查看"));
    fireEvent.click(button("批量启用"));
    expect(screen.queryByText("#one")).toBeNull();
    expect(screen.queryByText("#three")).toBeNull();
    expect(check("访客 · 查看").checked).toBe(false);
    expect(check("访客的 Agent · 查看").checked).toBe(false);
    fireEvent.click(check("全选未启用的房间"));
    fireEvent.click(check("#five"));
    fireEvent.click(button("批准并启用 2 个房间"));
    expect(save).toHaveBeenCalledWith({
      revision: "r1",
      approvalVersion: "s1",
      previous: grant.grantedAt,
      rooms: [...grant.rooms, { ...scope(1), pin: false }, scope(3)],
    });
    fireEvent.click(button("返回单个房间"));
    expect(check("访客的 Agent · 查看").checked).toBe(true);
    fireEvent.click(screen.getByRole("combobox", { name: "启用房间" }));
    fireEvent.click(screen.getByRole("option", { name: /#three/ }));
    fireEvent.click(button("重新批准"));
    expect(save.mock.calls[1]![0].rooms).toEqual([...grant.rooms, scope(2)]);
  });

  it("市场更新撤销旧授权后仍需逐房重审，重审不复制旧权限", () => {
    const save = vi.fn();
    const pendingRooms = [{ roomId: "two", createdAt: rooms[1]!.createdAt }];
    render(
      <PluginAccessEditor
        plugin={{ ...plugin, pendingRooms }}
        rooms={rooms}
        others={[]}
        busy={false}
        save={save}
      />,
    );
    expect(screen.queryByText("批量启用")).toBeNull();
    fireEvent.click(button("重新批准"));
    expect(save).toHaveBeenCalledWith({
      revision: "r1",
      approvalVersion: "s1",
      previous: null,
      rooms: [scope(1)],
    });
  });

  it("不列出归档房间，追加原样带回其配置，避免提交前恢复房间导致误停用", () => {
    const save = vi.fn();
    const props = { plugin: enabled, rooms: rooms.slice(1), others: [], busy: false, save };
    const { rerender } = render(<PluginAccessEditor {...props} />);
    fireEvent.click(button("批量启用"));
    expect(screen.queryByText("#one")).toBeNull();
    fireEvent.click(check("#two"));
    fireEvent.click(check("#three"));
    fireEvent.click(button("批准并启用 2 个房间"));
    expect(save.mock.calls[0]![0].rooms).toEqual([...grant.rooms, scope(1), scope(2)]);
    const recreated = { ...rooms[0]!, createdAt: new Date(100).toISOString() };
    rerender(<PluginAccessEditor {...props} rooms={[recreated, ...props.rooms]} />);
    expect(check("#one").checked).toBe(false);
    fireEvent.click(button("批准并启用 2 个房间"));
    expect(save.mock.calls[1]![0].rooms).toEqual([scope(1), scope(2)]);
  });

  it("批量批准后回到已勾选的房间，单独停用只移除该房间", async () => {
    const save = vi.fn();
    const props = { plugin, rooms, others: [], busy: false, save };
    const { rerender } = render(<PluginAccessEditor {...props} />);
    fireEvent.click(button("批量启用"));
    fireEvent.click(check("#two"));
    fireEvent.click(check("#three"));
    fireEvent.click(button("批准并启用 2 个房间"));
    const granted = { ...enabled, grant: { ...grant, rooms: [scope(1), scope(2)] } };
    rerender(<PluginAccessEditor {...props} plugin={granted} />);
    expect(screen.getByRole("combobox").textContent).toContain("#two");
    fireEvent.click(button("在此房间停用"));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "停用" }),
    );
    await waitFor(() =>
      expect(save).toHaveBeenLastCalledWith({
        revision: "r1",
        approvalVersion: "s1",
        previous: grant.grantedAt,
        rooms: [scope(2)],
      }),
    );
  });

  it("刷新清单或授权后丢弃未提交的批量选择和访客权限", () => {
    const save = vi.fn();
    const props = { plugin, rooms, others: [], busy: false, save };
    const { rerender } = render(<PluginAccessEditor {...props} />);
    fireEvent.click(button("批量启用"));
    fireEvent.click(check("全选未启用的房间"));
    fireEvent.click(check("访客 · 查看"));
    rerender(<PluginAccessEditor {...props} plugin={{ ...plugin, revision: "r2" }} />);
    fireEvent.click(button("批量启用"));
    expect(check("访客 · 查看").checked).toBe(false);
    expect(button("批准并启用 0 个房间").disabled).toBe(true);
    fireEvent.click(check("#two"));
    rerender(
      <PluginAccessEditor
        {...props}
        plugin={{ ...enabled, revision: "r2", grant: { ...grant, revision: "r2" } }}
      />,
    );
    expect(screen.queryByText("批准并启用 1 个房间")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("筛选只全选匹配项，保留其它选择，超出总数限制不会静默截断", () => {
    const save = vi.fn();
    const extra = Array.from({ length: 510 }, (_, i) => ({
      id: "lab-" + i,
      name: "研发",
      createdAt: new Date(i).toISOString(),
    }));
    const props = { plugin: enabled, rooms: [...rooms, ...extra], others: [], busy: false, save };
    render(<PluginAccessEditor {...props} />);
    fireEvent.click(button("批量启用"));
    fireEvent.click(screen.getByLabelText("#two"));
    const search = screen.getByRole("searchbox", { name: "过滤房间" });
    fireEvent.change(search, { target: { value: "研发" } });
    fireEvent.click(screen.getByLabelText("全选筛选结果"));
    expect(button("批准并启用 511 个房间").disabled).toBe(false);
    fireEvent.change(search, { target: { value: "THREE" } });
    fireEvent.click(screen.getByLabelText("全选筛选结果"));
    expect(button("批准并启用 512 个房间").disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("#three"));
    fireEvent.click(button("批准并启用 511 个房间"));
    expect(save.mock.calls[0]![0].rooms).toHaveLength(512);
    expect(save.mock.calls[0]![0].rooms.slice(0, 2)).toEqual([...grant.rooms, scope(1)]);
  });
});

it("discards unsaved access when a new room reuses the same id", () => {
  const plugin = localPlugin({ apiVersion: 2, guests: true, revision: "r1" });
  const save = vi.fn();
  const editor = (createdAt: string) => (
    <PluginAccessEditor
      plugin={plugin}
      rooms={[{ id: "lab", name: "lab", createdAt }]}
      others={[]}
      save={save}
      busy={false}
    />
  );
  const { rerender } = render(editor("2026-01-01T00:00:00.000Z"));
  fireEvent.click(screen.getByLabelText("访客 · 查看"));
  const createdAt = "2026-01-02T00:00:00.000Z";
  rerender(editor(createdAt));
  fireEvent.click(screen.getByText("批准并启用"));
  expect(save.mock.calls[0]![0].rooms).toMatchObject([{ roomId: "lab", createdAt, guest: [] }]);
});

describe("从插件管理页导入和打开", () => {
  const rooms = ["general", "lab"].map((id) => ({
    id,
    name: id,
    createdAt: "2026-12-01T00:00:00.000Z",
  }));

  it("同 ID 重导入期间不能审批，列表返回前已显示新权限，核对后只批准新清单", async () => {
    const api = settingsApi([localPlugin({ requested: [] })]);
    const plugin = localPlugin({
      revision: "new",
      approvalVersion: "s2",
      guests: true,
      requested: ["room:read"],
    });
    const refreshed = { dir: "/plugins", mcpProviders: [], plugins: [plugin] };
    render(<PluginsSettingsPanel api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "导入插件" }));
    fireEvent.click(screen.getByRole("tab", { name: "从本地导入" }));
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    api.plugins.mockImplementationOnce(async () => {
      await pending;
      return refreshed;
    });
    api.importPluginZip.mockResolvedValue({
      plugin,
      installedFrom: { version: plugin.version },
      updated: true,
    });
    const approve = () => screen.getByRole("button", { name: "批准" });
    fireEvent.change(screen.getByLabelText("上传 .zip 插件包"), {
      target: { files: [new File(["zip"], "dice.zip")] },
    });
    expect(approve().matches(":disabled")).toBe(true);
    await screen.findByText(/已重新导入 骰子/);
    expect(screen.queryByText("不申请任何权限")).toBeNull();
    expect(screen.getByText("读取当前房间的消息")).toBeTruthy();
    expect(screen.getByText("你和凭邀请进来的访客")).toBeTruthy();
    fireEvent.click(approve());
    expect(api.grantPlugin).not.toHaveBeenCalled();
    await act(async () => finish());
    fireEvent.click(approve());
    expect(api.grantPlugin).toHaveBeenCalledWith("dice", {
      revision: "new",
      approvalVersion: "s2",
      previous: null,
    });
    await waitFor(() => expect(api.plugins).toHaveBeenCalledTimes(3));
  });

  it("导入后刷新失败锁住审批，手动刷新成功前不能提交", async () => {
    const api = settingsApi([localPlugin({ requested: [] })]);
    const plugin = localPlugin({ revision: "new", guests: true, requested: ["room:read"] });
    render(<PluginsSettingsPanel api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "导入插件" }));
    api.plugins.mockRejectedValueOnce(new Error("列表刷新失败"));
    api.installPluginFromGitHub.mockResolvedValue({
      plugin,
      installedFrom: { version: plugin.version },
      updated: true,
    });
    fireEvent.change(screen.getByLabelText("GitHub 仓库地址"), { target: { value: "alice/dice" } });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    await screen.findByText(/列表刷新失败/);
    const approve = () => screen.getByRole("button", { name: "批准" });
    fireEvent.click(approve());
    expect(api.grantPlugin).not.toHaveBeenCalled();
    expect(screen.getByText("读取当前房间的消息")).toBeTruthy();
    api.plugins.mockResolvedValue({ dir: "/plugins", mcpProviders: [], plugins: [plugin] });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(approve().matches(":disabled")).toBe(false));
    expect(screen.queryByText(/列表刷新失败/)).toBeNull();
  });

  it.each([{ revision: undefined }, { approvalVersion: undefined }])(
    "缺少审批依据时不回退到按 ID 批准 %o",
    async (missing) => {
      const api = settingsApi([
        localPlugin(missing),
        localPlugin({ ...missing, id: "board", apiVersion: 2 }),
      ]);
      render(<PluginsSettingsPanel api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "批准" }));
      expect(screen.getAllByText(/无法核对插件清单/)).toHaveLength(2);
      expect(screen.queryByRole("button", { name: "批准并启用" })).toBeNull();
      expect(api.grantPlugin).not.toHaveBeenCalled();
    },
  );

  it("另一台设备重装同清单插件后清空未保存的访客权限，批准时使用新审批版本", async () => {
    const plugin = localPlugin({ apiVersion: 2, guests: true });
    const api = settingsApi([plugin]);
    const current = { dir: "/plugins", mcpProviders: [], plugins: [plugin], rooms };
    api.plugins.mockResolvedValue(current);
    const { rerender } = render(<PluginsSettingsPanel api={api} version={0} />);
    const guest = () => screen.getByLabelText("访客 · 查看") as HTMLInputElement;
    fireEvent.click(await screen.findByLabelText("访客 · 查看"));
    expect(guest().checked).toBe(true);
    api.plugins.mockResolvedValue({ ...current, plugins: [{ ...plugin, approvalVersion: "s2" }] });
    rerender(<PluginsSettingsPanel api={api} version={1} />);
    await waitFor(() => expect(guest().checked).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "批准并启用" }));
    expect(api.grantPlugin).toHaveBeenCalledWith("dice", {
      revision: "dice-r1",
      approvalVersion: "s2",
      previous: null,
      rooms: [expect.objectContaining({ roomId: "general", guest: [] })],
    });
    await waitFor(() => expect(api.plugins).toHaveBeenCalledTimes(3));
  });

  it("跨设备刷新失败时也锁住 v2 审批，保留草稿，清单更新后重置草稿", async () => {
    const plugin = localPlugin({ apiVersion: 2, guests: true });
    const api = settingsApi([]);
    const current = { dir: "/plugins", mcpProviders: [], plugins: [plugin], rooms };
    api.plugins.mockResolvedValue(current);
    const { rerender } = render(<PluginsSettingsPanel api={api} version={0} />);
    const guest = () => screen.getByLabelText("访客 · 查看") as HTMLInputElement;
    fireEvent.click(await screen.findByLabelText("访客 · 查看"));
    api.plugins.mockRejectedValueOnce(new Error("离线"));
    rerender(<PluginsSettingsPanel api={api} version={1} />);
    expect((await screen.findByRole("alert")).textContent).toContain("刷新");
    expect(guest().checked).toBe(true);
    const approve = () => screen.getByRole("button", { name: "批准并启用" });
    expect(approve().matches(":disabled")).toBe(true);
    fireEvent.click(approve());
    expect(api.grantPlugin).not.toHaveBeenCalled();
    api.plugins.mockResolvedValue({ ...current, plugins: [{ ...plugin, revision: "different" }] });
    rerender(<PluginsSettingsPanel api={api} version={2} />);
    await waitFor(() => expect(approve().matches(":disabled")).toBe(false));
    expect(guest().checked).toBe(false);
    expect(api.pluginMarket).not.toHaveBeenCalled();
  });

  it("已打开市场时同步另一台设备上的安装状态", async () => {
    const api = settingsApi([]);
    const { rerender } = render(<PluginsSettingsPanel api={api} version={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "浏览插件市场" }));
    await screen.findByText("任务看板");
    const market = sampleMarket();
    market.plugins[0]!.status = "installed";
    api.pluginMarket.mockResolvedValue(market);
    rerender(<PluginsSettingsPanel api={api} version={1} />);
    await screen.findByRole("button", { name: "去管理" });
    expect(api.pluginMarket).toHaveBeenCalledTimes(2);
  });

  it("已有插件时可直接导入，配对设备只显示 GitHub 和 ZIP，无需请求市场", async () => {
    const api = settingsApi([localPlugin()]);
    api.mode = "device";
    render(<PluginsSettingsPanel api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "导入插件" }));
    expect(screen.getByRole("textbox", { name: "GitHub 仓库地址" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /已安装/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "从本地导入" }));
    expect(screen.queryByLabelText("本地插件文件夹路径")).toBeNull();
    expect(screen.queryByText("打开插件目录")).toBeNull();
    expect(screen.getByText(/1 MiB/).textContent).toContain("5 MiB");
    const file = new File(["zip"], "demo.zip", { type: "application/zip" });
    fireEvent.change(screen.getByLabelText("上传 .zip 插件包"), { target: { files: [file] } });
    await screen.findByText(/已导入 压缩包插件/);
    expect(api.importPluginZip).toHaveBeenCalledWith(file);
    expect(api.pluginMarket).not.toHaveBeenCalled();
    expect(api.grantPlugin).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("上传 .zip 插件包")).toBeNull();
  });

  it("只在批准成功后打开所选房间，未授权房间和同名重建的房间不显示入口", async () => {
    let plugin = localPlugin({ apiVersion: 2, revision: "v2", guests: true });
    let currentRooms = rooms;
    const openPlugin = vi.fn(() => true);
    const api: LocalPluginsApi = {
      ...settingsApi([]),
      plugins: async () => ({
        dir: "/plugins",
        mcpProviders: [],
        plugins: [plugin],
        rooms: currentRooms,
      }),
      grantPlugin: vi.fn(async (_, approval) => {
        plugin = {
          ...plugin,
          approvalVersion: plugin.grant ? "s3" : "s2",
          state: "enabled",
          grant: {
            revision: approval.revision,
            rooms: approval.rooms,
            version: "0.2.0",
            grantedAt: plugin.grant ? "later" : "now",
            permissions: plugin.requested,
          },
        };
        return plugin;
      }),
    };
    render(<PluginsSettingsPanel api={api} openPlugin={openPlugin} />);
    const select = async (name: string) => {
      fireEvent.click(await screen.findByRole("combobox", { name: "启用房间" }));
      fireEvent.click(screen.getByRole("option", { name: new RegExp("#" + name) }));
    };
    await select("lab");
    expect(screen.getByText(/默认只有房主/)).toBeTruthy();
    expect(screen.queryByText("去房间打开")).toBeNull();
    fireEvent.click(screen.getByText("批准并启用"));
    const open = await screen.findByRole("button", { name: "去房间打开" });
    expect(openPlugin).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(openPlugin).toHaveBeenCalledWith("dice", rooms[1]);
    expect(api.grantPlugin).toHaveBeenCalledOnce();
    expect(screen.getByText("已在 #lab 启用，面板在右侧栏「插件」。")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("访客 · 查看"));
    expect(screen.queryByText("去房间打开")).toBeNull();
    fireEvent.click(screen.getByText("保存权限"));
    await screen.findByText("去房间打开");
    await select("general");
    expect(screen.queryByText("去房间打开")).toBeNull();
    await select("lab");
    currentRooms = rooms.map((r) => ({ ...r, createdAt: "2026-12-02T00:00:00.000Z" }));
    fireEvent.click(screen.getByText("刷新"));
    await waitFor(() => expect(screen.queryByText("去房间打开")).toBeNull());
  });

  it("旧版面板批准后在当前房间打开，纯 MCP 插件不显示打开入口", async () => {
    const openPlugin = vi.fn(() => true);
    const api = settingsApi([
      localPlugin({ state: "enabled" }),
      localPlugin({ id: "mcp-only", name: "工具", state: "enabled", panels: [], commands: [] }),
      localPlugin({ id: "pending", name: "待审批" }),
    ]);
    render(<PluginsSettingsPanel api={api} openPlugin={openPlugin} />);
    fireEvent.click(await screen.findByRole("button", { name: "去房间打开" }));
    expect(openPlugin).toHaveBeenCalledWith("dice");
    expect(screen.getByText(/批准后在所有房间/)).toBeTruthy();
    expect(api.grantPlugin).not.toHaveBeenCalled();
  });

  it("插件开发文档入口独立放在标题行右侧并强化样式，服务不支持插件时仍可见", async () => {
    const api = settingsApi([localPlugin({ state: "enabled" })]);
    const { container } = render(<PluginsSettingsPanel api={api} />);
    const link = await screen.findByRole("link", { name: /插件开发文档/ });
    expect(link.classList.contains("docs-link")).toBe(true);
    expect(link.classList.contains("plugin-docs-link")).toBe(true);
    expect(link.getAttribute("href")).toBe(docsHref("plugins"));
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    const headingRow = container.querySelector(".plugin-panel-heading-row");
    expect(headingRow?.contains(link)).toBe(true);
    expect(headingRow?.querySelector("h3")?.textContent).toBe("插件");
    // 不再混在说明段落里
    const intro = container.querySelector(".settings-panel-heading > p");
    expect(intro?.contains(link)).toBe(false);
    cleanup();

    // 404 时同样保留文档入口
    const disabledApi: LocalPluginsApi = {
      ...settingsApi([]),
      plugins: vi.fn(async () => {
        throw Object.assign(new Error("Not Found"), { status: 404 });
      }),
    };
    render(<PluginsSettingsPanel api={disabledApi} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("link", { name: /插件开发文档/ }).getAttribute("href")).toBe(
      docsHref("plugins"),
    );
  });
});

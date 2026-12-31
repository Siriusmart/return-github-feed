import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PLUGIN_ACCEPT } from "@superhive/protocol";
import { confirmAction } from "./confirm-dialog";
import type {
  LocalPlugin,
  PluginApproval,
  PluginContext,
  PluginInstallResponse,
  PluginMarketItem,
  PluginMarketResponse,
  PluginMcpProvider,
  PluginOpenDirResponse,
  PluginPermission,
  PluginSummary,
  PluginUninstallResponse,
} from "@superhive/protocol";
import { agentProviderLabel } from "./agent-setup";
import { Button } from "./button";
import { DocsLink } from "./docs-link";
import { getLocale, localized, t } from "./i18n";
import { createPluginHost, type PluginHostApi } from "./plugin-host";
import "./styles/plugins.css";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";
import { Select } from "./select";
import { Tooltip } from "./tooltip";
import type { PluginChannel } from "./plugin-channel";
import {
  PluginAccessEditor,
  panelTitle,
  pluginDisplayName,
  reviewedApproval,
  type PluginRoomOption,
} from "./plugin-access";
import { PluginImport, PluginMarketBrowser, marketItemName } from "./plugin-market";

/**
 * 插件在网页上的三处：
 * - 右侧栏「插件」标签页：已批准插件的面板，跑在无同源的 sandbox iframe 里，只能经 postMessage 网关调宿主；
 * - 输入框的 /命令：交给声明它的面板处理，结果只填进输入框；
 * - 设置 ·「插件」：本机房主列出、批准、撤销，逐个确认 MCP 写进哪些运行时。
 */

/** 权限说明：设置页和面板头部共用，房主批准前看得懂每条意味着什么 */
export const pluginPermissionText: Record<PluginPermission, { label: string; detail: string }> =
  localized(() => ({
    "records:read": { label: t("读取共享记录"), detail: t("可见当前房间里这个插件的记录和历史。") },
    "records:write": {
      label: t("修改共享记录"),
      detail: t("只允许执行已授权的动作，删除需单独勾选。"),
    },
    "storage:write": { label: t("保存个人偏好"), detail: t("仅限你在本房间使用的这个插件。") },
    "room:read": {
      label: t("读取当前房间的消息"),
      detail: t("面板打开期间，读你在这个房间能看到的最近 50 条消息。"),
    },
    "members:read": {
      label: t("读取房间成员"),
      detail: t("成员编号、名字、类型和在线状态。"),
    },
    "composer:write": {
      label: t("往输入框里填文字"),
      detail: t("只填进输入框，发不发由你决定；插件不能替你发消息。"),
    },
  }));

export type PluginPanelKey = `${string}/${string}`;
export const pluginPanelKey = (pluginId: string, panelId: string): PluginPanelKey =>
  `${pluginId}/${panelId}`;

/** 最多一个固定页签，其余面板仍可从插件页选择。 */
export function pluginLayout(plugins: PluginSummary[]) {
  const pinned = plugins.find(
    (p) => p.pinned && p.panels.some((panel) => panel.placement === "side-tab"),
  );
  const panel = pinned?.panels.find((p) => p.placement === "side-tab");
  const rest = plugins
    .map((plugin) =>
      plugin === pinned ? { ...plugin, panels: plugin.panels.filter((p) => p !== panel) } : plugin,
    )
    .filter((p) => p.panels.length);
  return {
    pinned:
      pinned && panel
        ? {
            key: pluginPanelKey(pinned.id, panel.id),
            title: panelTitle(panel),
            plugin: { ...pinned, panels: [panel] },
          }
        : undefined,
    rest,
  };
}

/** 当前房间能用的插件；旧版 Server、关掉插件时没有这个接口，当作没有插件 */
export function useRoomPlugins({
  base,
  authToken,
  roomId,
  version,
}: {
  base: string;
  authToken: string | undefined;
  roomId: string;
  /** 收到 plugins.changed 时加一，重新取 */
  version: number;
}) {
  const [loaded, setLoaded] = useState<{
    base: string;
    roomId: string;
    authToken: string;
    version: number;
    plugins: PluginSummary[];
  }>();
  useEffect(() => {
    if (!authToken) {
      setLoaded(undefined);
      return;
    }
    let cancelled = false;
    fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/plugins`, {
      headers: { Authorization: `Bearer ${authToken}`, Accept: PLUGIN_ACCEPT },
    })
      .then(async (response) => {
        if (!response.ok) return [];
        return ((await response.json()) as { plugins?: PluginSummary[] }).plugins ?? [];
      })
      .catch(() => [] as PluginSummary[])
      .then((next) => {
        if (!cancelled) setLoaded({ base, roomId, authToken, version, plugins: next });
      });
    return () => {
      cancelled = true;
    };
  }, [base, authToken, roomId, version]);
  const current =
    loaded && loaded.base === base && loaded.authToken === authToken && loaded.roomId === roomId
      ? loaded
      : undefined;
  // 通常刷新时保留正在使用的面板。设置里的「去房间打开」必须等这次重新取到的授权。
  return { plugins: current?.plugins ?? [], ready: current?.version === version };
}

/** 斜杠命令交给面板：nonce 让同一条命令连着输两次也会再送一次 */
export type PluginCommandDispatch = {
  key: PluginPanelKey;
  name: string;
  args: string;
  nonce: number;
  roomId: string;
  onDelivered: () => void;
};

/** 右侧栏「插件」标签页的内容：多个面板时上面一排切换，下面是当前面板 */
export function PluginSidePanel({
  plugins,
  active,
  setActive,
  command,
  base,
  authToken,
  roomId,
  context,
  api,
  channel,
}: {
  plugins: PluginSummary[];
  active: PluginPanelKey | undefined;
  setActive: (key: PluginPanelKey) => void;
  command: PluginCommandDispatch | undefined;
  base: string;
  authToken: string | undefined;
  roomId: string;
  context: PluginContext;
  api: Omit<PluginHostApi, "context">;
  channel?: PluginChannel;
}) {
  const panels = plugins.flatMap((plugin) =>
    plugin.panels.map((panel) => ({ plugin, panel, key: pluginPanelKey(plugin.id, panel.id) })),
  );
  const current = panels.find((item) => item.key === active) ?? panels[0];
  if (!current)
    return (
      <div className="plugin-side-empty">
        <p>{t("插件已被撤销或停用。")}</p>
      </div>
    );
  return (
    <div className="plugin-side">
      {panels.length > 1 && (
        <Select
          aria-label={t("插件面板")}
          value={current.key}
          onChange={setActive}
          options={panels.map((item) => ({
            value: item.key,
            label: panelTitle(item.panel),
            description: pluginDisplayName(item.plugin),
          }))}
        />
      )}
      {current.plugin.apiVersion !== 2 && (
        <div className="plugin-side-meta">
          <strong>{current.plugin.name}</strong>
          <small>
            {current.plugin.permissions.length
              ? current.plugin.permissions
                  .map((permission) => pluginPermissionText[permission].label)
                  .join(" · ")
              : t("没有申请任何权限")}
          </small>
        </div>
      )}
      <PluginFrame
        key={JSON.stringify([
          roomId,
          current.key,
          current.plugin.version,
          current.plugin.revision,
          current.plugin.permissions,
          current.plugin.operations,
        ])}
        channel={channel}
        plugin={current.plugin}
        panelId={current.panel.id}
        title={panelTitle(current.panel)}
        command={command?.roomId === roomId && command.key === current.key ? command : undefined}
        base={base}
        authToken={authToken}
        roomId={roomId}
        context={{ ...context, operations: current.plugin.operations }}
        api={api}
      />
    </div>
  );
}

function PluginFrame({
  plugin,
  panelId,
  title,
  command,
  base,
  authToken,
  roomId,
  context,
  api,
  channel,
}: {
  plugin: PluginSummary;
  panelId: string;
  title: string;
  command: PluginCommandDispatch | undefined;
  base: string;
  authToken: string | undefined;
  roomId: string;
  context: PluginContext;
  api: Omit<PluginHostApi, "context">;
  channel?: PluginChannel;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const hostRef = useRef<ReturnType<typeof createPluginHost>>(undefined);
  const loadedRef = useRef(false);
  const deliveredRef = useRef<number>(undefined);
  const commandRef = useRef(command);
  commandRef.current = command;
  // 网关每次请求都现取最新的数据和上下文，不用随渲染重建
  const apiRef = useRef(api);
  apiRef.current = api;
  const contextRef = useRef(context);
  contextRef.current = context;

  // iframe 带不了 Authorization 头：先凭登录换一个限时地址，面板和它的脚本、样式都从这个前缀取
  useEffect(() => {
    if (!authToken) return;
    let cancelled = false;
    setUrl(undefined);
    setError(undefined);
    fetch(
      `${base}/api/rooms/${encodeURIComponent(roomId)}/plugins/${encodeURIComponent(plugin.id)}/panels/${encodeURIComponent(panelId)}/frame`,
      { method: "POST", headers: { Authorization: `Bearer ${authToken}` } },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(t("插件面板打不开（{0}）", { 0: response.status }));
        return ((await response.json()) as { url: string }).url;
      })
      .then(
        (next) => !cancelled && setUrl(`${base}${next}`),
        (reason: unknown) =>
          !cancelled && setError(reason instanceof Error ? reason.message : String(reason)),
      );
    return () => {
      cancelled = true;
    };
  }, [base, authToken, roomId, plugin.id, panelId]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || !url) return;
    loadedRef.current = false;
    const host = createPluginHost({
      frame,
      plugin,
      api: {
        context: () => contextRef.current,
        ...(channel ? { call: (request) => channel.call(roomId, plugin.id, request) } : {}),
        messages: (limit) => apiRef.current.messages(limit),
        members: () => apiRef.current.members(),
        insertIntoComposer: (text) => apiRef.current.insertIntoComposer(text),
      },
    });
    const stop = channel?.watch(roomId, plugin.id, host.dispatchChange);
    hostRef.current = host;
    return () => {
      stop?.();
      host.dispose();
      hostRef.current = undefined;
    };
    // plugin 换了权限或版本时外层 key 会变，整个 iframe 重建
  }, [url, channel, roomId, plugin.id]);

  const deliver = useCallback(() => {
    const next = commandRef.current;
    if (!next || !loadedRef.current || deliveredRef.current === next.nonce) return;
    deliveredRef.current = next.nonce;
    hostRef.current?.dispatchCommand(next.name, next.args);
    next.onDelivered();
  }, []);
  useEffect(deliver, [command, deliver]);

  // 仅在获准读取成员的新版面板中，成员名称或状态变化也会刷新上下文。
  const membersKey =
    plugin.apiVersion === 2 && plugin.permissions.includes("members:read")
      ? JSON.stringify(api.members())
      : "";
  const contextKey = `${context.roomId}|${context.locale}|${context.theme}|${context.viewer}|${context.memberId}`;
  useEffect(() => {
    if (loadedRef.current) hostRef.current?.dispatchContext(contextRef.current);
  }, [contextKey, membersKey]);

  if (error)
    return (
      <p className="plugin-side-error" role="alert">
        {error}
      </p>
    );
  if (!url) return <div className="plugin-side-loading" aria-busy="true" />;
  return (
    <iframe
      ref={frameRef}
      className="plugin-frame"
      title={t("插件面板：{0}", { 0: title })}
      src={url}
      // 和响应头里的 CSP sandbox 双保险：不给 allow-same-origin，面板是不透明源
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      allow=""
      onLoad={() => {
        loadedRef.current = true;
        hostRef.current?.dispatchContext(contextRef.current);
        deliver();
      }}
    />
  );
}

/* ---------------- 设置 · 插件 ---------------- */

export type LocalPluginsApi = {
  mode?: "local" | "device" | undefined;
  plugins(): Promise<{
    rooms?: PluginRoomOption[];
    dir: string;
    canOpenDir?: boolean;
    mcpProviders: PluginMcpProvider[];
    plugins: LocalPlugin[];
  }>;
  grantPlugin(id: string, approval: PluginApproval): Promise<LocalPlugin>;
  revokePlugin(id: string): Promise<void>;
  setPluginMcp(id: string, name: string, providers: PluginMcpProvider[]): Promise<LocalPlugin>;
  pluginMarket(refresh?: boolean): Promise<PluginMarketResponse>;
  installPlugin(pluginId: string): Promise<PluginInstallResponse>;
  installPluginFromGitHub(
    spec: string,
    options?: { subdir?: string; ref?: string },
  ): Promise<PluginInstallResponse>;
  installPluginFromFolder(dir: string): Promise<PluginInstallResponse>;
  importPluginZip(file: File): Promise<PluginInstallResponse>;
  openPluginsDir(): Promise<PluginOpenDirResponse>;
  uninstallPlugin(id: string): Promise<PluginUninstallResponse>;
};

const stateText: Record<LocalPlugin["state"], string> = localized(() => ({
  enabled: t("已启用"),
  "needs-approval": t("待批准"),
  invalid: t("不能加载"),
}));

/** 旧版插件使用当前房间。目标房间已不存在或被重建时，留在设置并刷新列表。 */
export type OpenRoomPlugin = (pluginId: string, room?: PluginRoomOption) => boolean;

/** 设置 · 插件：本机房主和已配对的房主设备，只有本机可以读取文件夹。 */
export function PluginsSettingsPanel({
  api,
  openPlugin,
  version = 0,
}: {
  api: LocalPluginsApi;
  openPlugin?: OpenRoomPlugin | undefined;
  /** 与房间面板共用 plugins.changed 的版本号，配对设备也能及时看到变更。 */
  version?: number;
}) {
  const [tab, setTab] = useState<"installed" | "market">("installed");
  const [data, setData] = useState<Awaited<ReturnType<LocalPluginsApi["plugins"]>>>();
  const [loadError, setLoadError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [acting, setActing] = useState<string>();
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const [market, setMarket] = useState<PluginMarketResponse>();
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState<string>();
  const [highlightId, setHighlightId] = useState<string>();
  const [importOpen, setImportOpen] = useState(false);
  const refreshSeq = useRef(0);
  const marketSeq = useRef(0);
  const isHostLocal = api.mode !== "device";

  const listPlugins = api.plugins;
  const refresh = useCallback(() => {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    return listPlugins().then(
      (next) => {
        if (seq !== refreshSeq.current) return;
        setData(next);
        setLoadError(undefined);
        setRefreshing(false);
      },
      (reason: unknown) => {
        if (seq !== refreshSeq.current) return;
        setRefreshing(false);
        setLoadError(
          (reason as { status?: number } | null)?.status === 404
            ? t("这台 Server 没有开放插件（旧版本，或设置了 HIVE_PLUGINS=0）。")
            : reason instanceof Error
              ? reason.message
              : String(reason),
        );
      },
    );
  }, [listPlugins]);
  const listMarket = api.pluginMarket;
  const loadMarket = useCallback(
    (
      forceRefresh = false,
    ): Promise<
      { ok: true; market: PluginMarketResponse } | { ok: false; error: string } | undefined
    > => {
      const seq = ++marketSeq.current;
      setMarketLoading(true);
      setMarketError(undefined);
      return listMarket(forceRefresh).then(
        (next) => {
          if (seq !== marketSeq.current) return undefined;
          setMarket(next);
          setMarketLoading(false);
          return { ok: true as const, market: next };
        },
        (reason: unknown) => {
          if (seq !== marketSeq.current) return undefined;
          const status = (reason as { status?: number }).status;
          const text =
            status === 404
              ? t("这台 Server 未启用插件市场（沙箱模式或旧版本）。")
              : reason instanceof Error
                ? reason.message
                : String(reason);
          setMarketError(text);
          setMarketLoading(false);
          return { ok: false as const, error: text };
        },
      );
    },
    [listMarket],
  );

  useLayoutEffect(() => {
    void refresh();
    // 仅在用户已浏览过市场或检查过更新时同步安装状态。
    if (marketSeq.current) void loadMarket();
  }, [refresh, loadMarket, version]);

  const openMarket = useCallback(() => {
    setTab("market");
    setMessage(undefined);
    if (!market && !marketLoading) void loadMarket(false);
  }, [loadMarket, market, marketLoading]);

  const toggleImport = () => {
    setMessage(undefined);
    setImportOpen((value) => !value);
  };

  const marketById = useMemo(
    () => new Map((market?.plugins ?? []).map((item) => [item.id, item])),
    [market?.plugins],
  );
  const updateCount = useMemo(
    () => (market?.plugins ?? []).filter((item) => item.status === "update-available").length,
    [market?.plugins],
  );

  useEffect(() => {
    if (!highlightId || tab !== "installed") return;
    const node = document.getElementById(`plugin-row-${highlightId}`);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [highlightId, tab, data]);

  const run = (
    id: string,
    action: () => Promise<string | undefined>,
    options?: { refreshMarket?: boolean },
  ) => {
    setActing(id);
    setMessage(undefined);
    action()
      .then((text) => text && setMessage({ error: false, text }))
      .catch((reason: unknown) =>
        setMessage({
          error: true,
          text: reason instanceof Error ? reason.message : String(reason),
        }),
      )
      .finally(() => {
        setActing(undefined);
        void refresh();
        if (options?.refreshMarket && market) void loadMarket(false);
      });
  };

  const showInstalled = (plugin: LocalPlugin) => {
    // 不等列表刷新就展示安装响应。此前发出的请求不能把旧权限写回来。
    ++refreshSeq.current;
    setData((current) => {
      if (!current) return current;
      const plugins = current.plugins.some((item) => item.id === plugin.id)
        ? current.plugins.map((item) => (item.id === plugin.id ? plugin : item))
        : [...current.plugins, plugin];
      return { ...current, plugins };
    });
    setHighlightId(plugin.id);
    setImportOpen(false);
    setTab("installed");
  };

  const handleInstall = (item: PluginMarketItem) => {
    const displayName = marketItemName(item);
    run(
      item.id,
      async () => {
        const result = await api.installPlugin(item.id);
        showInstalled(result.plugin);
        if (result.updated) {
          return result.plugin.state === "needs-approval"
            ? t("已更新 {0} 到 v{1}，请核对权限后批准启用。", {
                0: displayName,
                1: result.installedFrom.version,
              })
            : t("已更新 {0} 到 v{1}。", {
                0: displayName,
                1: result.installedFrom.version,
              });
        }
        return t("已安装 {0}，请核对权限后批准启用。", { 0: displayName });
      },
      { refreshMarket: true },
    );
  };

  const finishCustomImport = (result: PluginInstallResponse) => {
    const name = pluginDisplayName(result.plugin);
    showInstalled(result.plugin);
    return result.updated
      ? t("已重新导入 {0}（v{1}），请核对权限后批准启用。", {
          0: name,
          1: result.installedFrom.version,
        })
      : t("已导入 {0}，请核对权限后批准启用。", { 0: name });
  };

  const handleImportGitHub = (spec: string) => {
    run(
      "__import_github__",
      async () => finishCustomImport(await api.installPluginFromGitHub(spec)),
      { refreshMarket: true },
    );
  };

  const handleImportFolder = (dir: string) => {
    run(
      "__import_folder__",
      async () => finishCustomImport(await api.installPluginFromFolder(dir)),
      { refreshMarket: true },
    );
  };

  const handleImportZip = (file: File) => {
    run("__import_zip__", async () => finishCustomImport(await api.importPluginZip(file)), {
      refreshMarket: true,
    });
  };

  const handleOpenDir = () => {
    run("__open_dir__", async () => {
      await api.openPluginsDir();
      return undefined;
    });
  };

  const handleCheckUpdates = () => {
    setMessage(undefined);
    void loadMarket(true).then((result) => {
      if (!result) return;
      if (!result.ok) {
        setMessage({ error: true, text: result.error });
        return;
      }
      const count = result.market.plugins.filter(
        (item) => item.status === "update-available",
      ).length;
      setMessage({
        error: false,
        text:
          count > 0
            ? t("发现 {0} 个可更新插件。", { 0: count })
            : t("全部已安装插件均已是最新版本。"),
      });
    });
  };

  return (
    <section id="settings-panel-plugins" role="tabpanel" aria-label={t("插件")}>
      <div className="settings-panel-heading">
        <div className="plugin-panel-heading-row">
          <h3>{t("插件")}</h3>
          <DocsLink to="plugins" className="plugin-docs-link">
            {t("插件开发文档")}
          </DocsLink>
        </div>
        <p>{t("插件可以添加侧栏面板、共享记录、斜杠命令和本机工具。批准后生效，随时可以撤销。")}</p>
      </div>
      {loadError !== undefined && (
        <p className="settings-note error" role="alert">
          {loadError}{" "}
          {data ? (
            t("暂时无法核对插件权限，请在「已安装」中点「刷新」后重试。")
          ) : (
            <Button size="sm" variant="link" loading={refreshing} onClick={() => void refresh()}>
              {t("刷新")}
            </Button>
          )}
        </p>
      )}
      {data && (
        <>
          <div className="plugin-tabs-bar">
            <div className="plugin-tabs" role="tablist" aria-label={t("插件视图")}>
              <Pressable
                role="tab"
                aria-selected={tab === "installed"}
                className={tab === "installed" ? "active" : ""}
                onClick={() => setTab("installed")}
              >
                {t("已安装（{0}）", { 0: data.plugins.length })}
              </Pressable>
              <Pressable
                role="tab"
                aria-selected={tab === "market"}
                className={tab === "market" ? "active" : ""}
                onClick={openMarket}
              >
                {t("插件市场")}
                {updateCount > 0 && (
                  <span
                    className="plugin-tab-badge"
                    aria-label={t("{0} 个可更新", { 0: updateCount })}
                  >
                    {updateCount}
                  </span>
                )}
              </Pressable>
            </div>
            <div className="plugin-tabs-tools">
              {tab === "installed" ? (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    aria-expanded={importOpen}
                    disabled={Boolean(acting)}
                    onClick={toggleImport}
                  >
                    {t("导入插件")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={marketLoading}
                    disabled={Boolean(acting)}
                    onClick={handleCheckUpdates}
                  >
                    {t("检查更新")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(acting)}
                    onClick={() => void refresh()}
                  >
                    {t("刷新")}
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={marketLoading}
                  disabled={Boolean(acting)}
                  onClick={() => void loadMarket(true)}
                >
                  {t("刷新目录")}
                </Button>
              )}
            </div>
          </div>

          {(tab === "market" || importOpen) && (
            <PluginImport
              actingId={acting}
              canImportFolder={isHostLocal}
              importOpen={importOpen}
              onToggleImport={toggleImport}
              onImportGitHub={handleImportGitHub}
              onImportFolder={handleImportFolder}
              onImportZip={handleImportZip}
            />
          )}
          {message && (message.error || loadError === undefined) && (
            <p className={`settings-note${message.error ? " error" : ""}`} role="status">
              {message.text}
            </p>
          )}
          {tab === "installed" ? (
            <>
              <p className="settings-note">
                {t("插件目录：{0}。把插件文件夹放进去，回到这里刷新就能看到。", { 0: data.dir })}{" "}
                {isHostLocal && data.canOpenDir !== false && (
                  <Button
                    size="sm"
                    variant="link"
                    disabled={Boolean(acting)}
                    onClick={handleOpenDir}
                  >
                    {t("打开插件目录")}
                  </Button>
                )}
              </p>
              {data.plugins.length === 0 && !importOpen && (
                <div className="plugin-empty-box">
                  <p className="settings-note plugin-empty">
                    {t(
                      "还没有插件。可以从插件市场一键安装精选插件，或把插件文件夹放进插件目录后刷新。",
                    )}
                  </p>
                  <div className="plugin-row-actions">
                    <Button size="sm" variant="primary" onClick={openMarket}>
                      {t("浏览插件市场")}
                    </Button>
                    <Button size="sm" variant="secondary" onClick={toggleImport}>
                      {t("从 GitHub 或本地导入")}
                    </Button>
                  </div>
                </div>
              )}
              {data.plugins.length > 0 && (
                <ul className="plugin-list" aria-label={t("已安装插件")}>
                  {data.plugins.map((plugin) => {
                    const marketItem = marketById.get(plugin.id);
                    return (
                      <PluginRow
                        key={`${plugin.id}:${plugin.revision ?? ""}`}
                        plugin={plugin}
                        marketItem={marketItem}
                        highlighted={highlightId === plugin.id}
                        rooms={data.rooms ?? []}
                        others={data.plugins.filter(
                          (item) => item.id !== plugin.id && item.state === "enabled",
                        )}
                        providers={data.mcpProviders}
                        busy={Boolean(acting) || refreshing || loadError !== undefined}
                        saving={acting === plugin.id}
                        openPlugin={
                          openPlugin && plugin.state === "enabled" && plugin.panels?.length
                            ? (room) => {
                                const opened = room
                                  ? openPlugin(plugin.id, room)
                                  : openPlugin(plugin.id);
                                if (!opened) {
                                  setMessage({
                                    error: true,
                                    text: t("房间已变更，请刷新后重新选择。"),
                                  });
                                  void refresh();
                                }
                              }
                            : undefined
                        }
                        onGrant={(approval) =>
                          run(plugin.id, async () => {
                            await api.grantPlugin(plugin.id, approval);
                            setHighlightId((current) =>
                              current === plugin.id ? undefined : current,
                            );
                            return t("已批准 {0}。", { 0: pluginDisplayName(plugin) });
                          })
                        }
                        onRevoke={async () => {
                          const confirmed = await confirmAction({
                            title: t("撤销 {0}？", { 0: pluginDisplayName(plugin) }),
                            message: t(
                              "打开着的面板会关掉，/ 命令失效，它写进运行时的 MCP 也会删掉。",
                            ),
                            confirmLabel: t("撤销"),
                            danger: true,
                          });
                          if (!confirmed) return;
                          run(plugin.id, async () => {
                            await api.revokePlugin(plugin.id);
                            return t("已撤销 {0}。", { 0: pluginDisplayName(plugin) });
                          });
                        }}
                        onUninstall={async () => {
                          const confirmed = await confirmAction({
                            title: t("卸载 {0}？", { 0: pluginDisplayName(plugin) }),
                            message: t(
                              "会删除插件目录、撤销已授予的权限并移除写进运行时的 MCP 配置；房间里已有的共享记录会保留。",
                            ),
                            confirmLabel: t("卸载"),
                            danger: true,
                          });
                          if (!confirmed) return;
                          run(
                            plugin.id,
                            async () => {
                              await api.uninstallPlugin(plugin.id);
                              setHighlightId((current) =>
                                current === plugin.id ? undefined : current,
                              );
                              return t("已卸载 {0}。", { 0: pluginDisplayName(plugin) });
                            },
                            { refreshMarket: true },
                          );
                        }}
                        onUpdate={
                          marketItem?.status === "update-available"
                            ? () => handleInstall(marketItem)
                            : undefined
                        }
                        onSetMcp={(name, providers) =>
                          run(plugin.id, async () => {
                            await api.setPluginMcp(plugin.id, name, providers);
                            return providers.length
                              ? t("已把 {0} 写进 {1} 的 MCP 配置，Agent 下一轮会话起生效。", {
                                  0: name,
                                  1: providers.map(agentProviderLabel).join("、"),
                                })
                              : t("已从所有运行时移除 {0}。", { 0: name });
                          })
                        }
                      />
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <PluginMarketBrowser
              market={market}
              loading={marketLoading}
              error={marketError}
              actingId={acting}
              permissionLabels={pluginPermissionText}
              onRetry={() => void loadMarket(true)}
              onInstall={handleInstall}
              onManage={(id) => {
                setImportOpen(false);
                setHighlightId(id);
                setTab("installed");
              }}
            />
          )}
        </>
      )}
    </section>
  );
}

function PluginRow({
  plugin,
  marketItem,
  highlighted,
  providers,
  busy,
  saving,
  openPlugin,
  onGrant,
  rooms,
  others,
  onRevoke,
  onUninstall,
  onUpdate,
  onSetMcp,
}: {
  plugin: LocalPlugin;
  marketItem: PluginMarketItem | undefined;
  highlighted: boolean;
  providers: PluginMcpProvider[];
  busy: boolean;
  saving: boolean;
  openPlugin: ((room?: PluginRoomOption) => void) | undefined;
  onGrant: (approval: PluginApproval) => void;
  rooms: PluginRoomOption[];
  others: LocalPlugin[];
  onRevoke: () => void;
  onUninstall: () => void;
  onUpdate: (() => void) | undefined;
  onSetMcp: (name: string, providers: PluginMcpProvider[]) => void;
}) {
  const description =
    (getLocale() === "en" ? plugin.descriptionEn : undefined) ?? plugin.description;
  const added = plugin.grant
    ? plugin.requested.filter((permission) => !plugin.grant!.permissions.includes(permission))
    : [];
  const headingId = `plugin-${plugin.id}`;
  const approval = reviewedApproval(plugin);
  return (
    <li
      id={`plugin-row-${plugin.id}`}
      className={`plugin-row ${plugin.state}${highlighted ? " highlighted" : ""}`}
      aria-labelledby={headingId}
    >
      <div className="plugin-row-head">
        <span className="plugin-row-title">
          <strong id={headingId}>{pluginDisplayName(plugin)}</strong>
          {plugin.version && <small>v{plugin.version}</small>}
          {plugin.author && <small>{plugin.author}</small>}
          {plugin.builtin && <span className="plugin-badge builtin">{t("内置")}</span>}
          {!plugin.builtin && plugin.source?.kind === "registry" && (
            <span className="plugin-badge market">{t("市场")}</span>
          )}
          {!plugin.builtin && plugin.source?.kind === "github" && (
            <Tooltip content={plugin.source.repository}>
              <span className="plugin-badge github">GitHub</span>
            </Tooltip>
          )}
          {!plugin.builtin && plugin.source?.kind === "local" && (
            <Tooltip content={plugin.source.label}>
              <span className="plugin-badge local">{t("本地导入")}</span>
            </Tooltip>
          )}
        </span>
        <span className={`plugin-state ${plugin.state}`}>{stateText[plugin.state]}</span>
      </div>
      {marketItem?.status === "update-available" && (
        <div className="plugin-update-banner">
          <span>
            {marketItem.compatible
              ? t("插件市场有新版本 v{0}", { 0: marketItem.version })
              : t("插件市场有新版本 v{0}（要求 SuperHive {1}）", {
                  0: marketItem.version,
                  1: marketItem.engines.superhive,
                })}
          </span>
          {onUpdate && (
            <Button
              size="sm"
              variant="primary"
              loading={saving}
              disabled={busy || !marketItem.compatible}
              onClick={onUpdate}
            >
              {t("更新到 v{0}", { 0: marketItem.version })}
            </Button>
          )}
        </div>
      )}
      {description && <p className="plugin-row-desc">{description}</p>}
      {plugin.state === "invalid" ? (
        <>
          <p className="settings-note error">{plugin.problem}</p>
          {!plugin.builtin && (
            <div className="plugin-row-actions">
              <Button size="sm" tone="danger" disabled={busy} onClick={onUninstall}>
                {t("卸载")}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <dl className="plugin-facts">
            <dt>{t("申请的权限")}</dt>
            <dd>
              {plugin.requested.length === 0 ? (
                t("不申请任何权限")
              ) : (
                <ul className="plugin-permissions">
                  {plugin.requested.map((permission) => (
                    <li key={permission} className={added.includes(permission) ? "added" : ""}>
                      <strong>{pluginPermissionText[permission].label}</strong>
                      {added.includes(permission) && (
                        <span className="plugin-added">{t("新增")}</span>
                      )}
                      <small>{pluginPermissionText[permission].detail}</small>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
            {(plugin.panels?.length ?? 0) + (plugin.commands?.length ?? 0) > 0 && (
              <>
                <dt>{t("提供")}</dt>
                <dd>
                  {[
                    ...(plugin.panels ?? []).map((panel) =>
                      t("侧栏面板「{0}」", { 0: panelTitle(panel) }),
                    ),
                    ...(plugin.commands ?? []).map((command) => `/${command.name}`),
                  ].join(" · ")}
                </dd>
              </>
            )}
            {plugin.apiVersion !== 2 && (
              <>
                <dt>{t("谁能看到")}</dt>
                <dd>{plugin.guests ? t("你和凭邀请进来的访客") : t("只有你（访客看不到）")}</dd>
              </>
            )}
            {plugin.resources?.map((resource) => (
              <div key={resource.name} className="plugin-actions">
                <dt>{resource.name}</dt>
                <dd>{resource.actions.map((a) => a.name).join(" · ") || t("只读")}</dd>
              </div>
            ))}
          </dl>
          {plugin.state === "needs-approval" && added.length > 0 && (
            <p className="settings-note warning">
              {t("新版本多申请了权限，重新批准前整个插件停用。")}
            </p>
          )}
          {plugin.state === "needs-approval" && (
            <p className={highlighted ? "plugin-row-callout" : "settings-note"}>
              {plugin.apiVersion === 2
                ? plugin.guests
                  ? t("按房间启用。默认只有房主可用，访客和 Agent 需要单独授权。")
                  : t("按房间启用。默认只有房主可用，可另行授权给房主的 Agent。访客不可用。")
                : t("旧版插件批准后在所有房间生效。请先核对权限和访客可见范围。")}
            </p>
          )}
          {plugin.apiVersion === 2 && approval && (
            <PluginAccessEditor
              plugin={plugin}
              rooms={rooms}
              busy={busy}
              saving={saving}
              others={others}
              save={onGrant}
              openRoom={openPlugin}
            />
          )}
          <div className="plugin-row-actions">
            {plugin.apiVersion !== 2 && openPlugin && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => openPlugin()}>
                {t("去房间打开")}
              </Button>
            )}
            {plugin.apiVersion !== 2 && plugin.state === "needs-approval" && (
              <Button
                key={approval?.approvalVersion}
                size="sm"
                variant="primary"
                disabled={busy || !approval}
                onClick={() => approval && onGrant(approval)}
              >
                {plugin.grant ? t("重新批准") : t("批准")}
              </Button>
            )}
            {plugin.grant && (
              <Button size="sm" tone="danger" disabled={busy} onClick={onRevoke}>
                {t("撤销")}
              </Button>
            )}
            {!plugin.builtin && (
              <Button size="sm" variant="ghost" tone="danger" disabled={busy} onClick={onUninstall}>
                {t("卸载")}
              </Button>
            )}
          </div>
          {(plugin.state === "needs-approval" || plugin.apiVersion === 2) && !approval && (
            <p className="settings-note error">
              {t("无法核对插件清单。请更新 Server 和客户端后再批准。")}
            </p>
          )}
          {plugin.mcpServers.length > 0 && (
            <div className="plugin-mcp">
              <h5>{t("给本机 Agent 的 MCP 工具")}</h5>
              <p className="settings-note">
                {t(
                  "MCP 会作为本机程序运行，权限和 Agent 一样大。逐个确认要写进哪些运行时的配置；撤销插件时一并删掉。",
                )}
              </p>
              {plugin.mcpServers.map((server) => (
                <PluginMcpRow
                  key={server.name}
                  server={server}
                  providers={providers}
                  disabled={busy || plugin.state !== "enabled"}
                  onSave={(next) => onSetMcp(server.name, next)}
                />
              ))}
              {plugin.state !== "enabled" && (
                <p className="settings-note">{t("先批准插件，再确认 MCP。")}</p>
              )}
            </div>
          )}
        </>
      )}
    </li>
  );
}

function PluginMcpRow({
  server,
  providers,
  disabled,
  onSave,
}: {
  server: LocalPlugin["mcpServers"][number];
  providers: PluginMcpProvider[];
  disabled: boolean;
  onSave: (providers: PluginMcpProvider[]) => void;
}) {
  const [selected, setSelected] = useState<PluginMcpProvider[]>(server.providers);
  useEffect(() => setSelected(server.providers), [server.providers]);
  const dirty =
    server.state === "changed" ||
    selected.length !== server.providers.length ||
    selected.some((provider) => !server.providers.includes(provider));
  return (
    <fieldset className="plugin-mcp-row" disabled={disabled}>
      <legend>
        <code>{server.name}</code>
        <span className={`plugin-state ${server.state}`}>
          {server.state === "confirmed"
            ? t("已确认")
            : server.state === "changed"
              ? t("清单改了命令，要重新确认")
              : t("未确认")}
        </span>
      </legend>
      <p className="plugin-row-desc">{server.description}</p>
      <code className="plugin-mcp-command">{[server.command, ...server.args].join(" ")}</code>
      {providers.length === 0 ? (
        <p className="settings-note">{t("这台 Server 没有管理本机运行时配置，不能写入 MCP。")}</p>
      ) : (
        <div className="plugin-mcp-providers">
          {providers.map((provider) => (
            <label key={provider}>
              <Checkbox
                checked={selected.includes(provider)}
                onChange={(event) =>
                  setSelected((current) =>
                    event.target.checked
                      ? [...current, provider]
                      : current.filter((item) => item !== provider),
                  )
                }
              />
              {agentProviderLabel(provider)}
            </label>
          ))}
          <Button size="sm" disabled={!dirty} onClick={() => onSave(selected)}>
            {selected.length ? t("确认写入") : t("全部移除")}
          </Button>
        </div>
      )}
    </fieldset>
  );
}

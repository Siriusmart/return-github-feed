import { AgentRoomSettings, waitingForRoom } from "./agent-room-scope";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  runtimeReasoningEfforts,
  type RoomSummary,
  type AgentLastModel,
  type LocalAgent,
  type LocalAgentMcpResponse,
  type LocalAgentModelsResponse,
  type LocalMcpServer,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import {
  LocalApiError,
  LogViewer,
  localAgentStatusLabels,
  type LocalAgentsState,
} from "./local-agents";
import { RestartNowButton, agentUpdateNotes } from "./local-agent-updates";
import { ClaudeContextSettings } from "./claude-context-settings";
import { Button, IconButton } from "./button";
import { Input } from "./input";
import { Icon } from "./app-icons";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { Tooltip } from "./tooltip";
import { AgentProfileSettings, independentSession } from "./agent-profile";
import {
  EffortPicker,
  ModelPicker,
  effortChoices,
  effortLabel,
  fitEffortOnModelChange,
  preserveModelEfforts,
} from "./model-picker";
import { modelDisplayName } from "./agent-models";
import { SaveStatus, useAutoSave } from "./auto-save";
import { AgentAccessSettings } from "./agent-access-settings";
import { AgentNameSettings } from "./agent-name-settings";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";
import { trapTab } from "./app-dialog";
import { returnFocus } from "./focus-return";

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function SettingsGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.86a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const scopeLabels: Record<LocalMcpServer["scope"], string> = localized(() => ({
  user: t("全局"),
  local: t("本项目"),
  project: t("项目 .mcp.json"),
  plugin: t("插件"),
}));

/** 1234 → 1.2k，123456 → 12.3 万（中文）/ 123k（英文） */
export function formatTokens(tokens: number): string {
  if (tokens >= 10_000 && t("万") === "万") {
    return `${(tokens / 10_000).toFixed(tokens >= 100_000 ? 0 : 1)} 万`;
  }
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(tokens);
}

/** 估算的开局 token：不带 MCP 的基础量 + 启用的各项 */
function estimateStartTokens(
  data: LocalAgentMcpResponse,
  disabled: Set<string>,
): number | undefined {
  if (data.baselineTokens === null) return undefined;
  let total = data.baselineTokens;
  for (const server of data.servers) {
    const on = server.configurable ? !disabled.has(server.name) : server.enabled;
    if (!on) continue;
    if (!server.measurement?.ok) return undefined;
    total += server.measurement.tokens;
  }
  return total;
}

/** 本机 MCP 勾选列表与开局 token 估算；Agent 设置弹窗和接入表单共用 */
export function McpChecklist({
  data,
  failed,
  disabled,
  measuring,
  busy,
  onToggle,
}: {
  data: LocalAgentMcpResponse | undefined;
  failed: boolean;
  disabled: Set<string>;
  measuring: boolean;
  busy: boolean;
  onToggle: (name: string) => void;
}) {
  const estimate = data ? estimateStartTokens(data, disabled) : undefined;
  const [filter, setFilter] = useState("");
  const filterable = !!data?.supported && data.servers.length > SELECT_FILTER_THRESHOLD;
  const servers =
    filterable && filter.trim()
      ? data.servers.filter((s) =>
          s.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
        )
      : data?.servers;

  return (
    <>
      {!data && !failed && <p className="agent-mcp-hint">{t("正在读取 MCP 列表…")}</p>}
      {data && !data.supported && (
        <p className="agent-mcp-hint">{t("这个 Agent 类型暂不支持在 Hive 里开关 MCP。")}</p>
      )}
      {data?.supported && data.servers.length === 0 && (
        <p className="agent-mcp-hint">{t("这台电脑上没有配置额外的 MCP，只加载 hive。")}</p>
      )}
      {filterable && (
        <Input
          type="search"
          size="sm"
          prefix={<Icon name="search" size={14} />}
          aria-label={t("过滤 MCP")}
          placeholder={t("过滤 MCP")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onClear={() => setFilter("")}
        />
      )}
      {filterable && !servers?.length && (
        <p className="agent-mcp-hint" role="status">
          {t("没有匹配结果")}
        </p>
      )}
      {data?.supported && servers && servers.length > 0 && (
        <ul className="agent-mcp-list" aria-label={t("本机 MCP")}>
          {servers.map((server) => {
            const on = server.configurable ? !disabled.has(server.name) : server.enabled;
            const size = server.measurement
              ? server.measurement.ok
                ? t("{0} 个工具 · 约 {1} token", {
                    0: server.measurement.tools,
                    1: formatTokens(server.measurement.tokens),
                  })
                : t("无法估算：{0}", { 0: server.measurement.error })
              : measuring
                ? t("正在估算…")
                : "";
            const heavy = server.measurement?.ok === true && server.measurement.tokens >= 50_000;
            return (
              <li key={server.name} className={on ? "" : "off"}>
                <label>
                  <Checkbox
                    checked={on}
                    disabled={!server.configurable || busy}
                    onChange={() => onToggle(server.name)}
                  />
                  <span className="agent-mcp-copy">
                    <strong>{server.name}</strong>
                    <small className="agent-mcp-details">
                      <span className="agent-mcp-source">
                        {scopeLabels[server.scope]} · {server.transport}
                      </span>
                      <span className="agent-mcp-separator">{size ? " · " : ""}</span>
                      <span className="agent-mcp-size">
                        {size && <span className={heavy ? "agent-mcp-heavy" : ""}>{size}</span>}
                        {!server.configurable &&
                          ` · ${server.disabledByCli ? t("已在 CLI 配置里关闭") : t("插件提供，不能在这里开关")}`}
                      </span>
                    </small>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      {estimate !== undefined && (
        <p className="agent-mcp-estimate">
          {t("按当前勾选，每个新会话开局约 {0} token（估算）。", { 0: formatTokens(estimate) })}
        </p>
      )}
    </>
  );
}

/**
 * 本机 Agent 的设置：勾选它加载哪些本机 MCP。每个 MCP 的工具定义都会在每个会话开局整段发给模型，
 * 体积大的会让每次新会话、每次缓存过期都多花一大笔，所以把大小标出来让房主自己取舍。
 */
/**
 * 模型下拉下面那行：这个房间上一轮实际用的是哪个模型（选「运行时默认」时也知道到底是哪个）；
 * 还没回复过、又是运行时默认时，写运行时列出的默认模型
 */
export function CurrentModelNote({
  lastModel,
  selected,
  models,
  launched = false,
}: {
  lastModel: AgentLastModel | undefined;
  selected: string;
  models: LocalAgentModelsResponse | undefined;
  /** 不指定时用的是启动命令里的（hive join 接进来的 Agent），不是运行时默认 */
  launched?: boolean;
}) {
  const named = (id: string) => {
    const name = modelDisplayName(id, models);
    return name === id ? id : `${name}（${id}）`;
  };
  let text: string | undefined;
  if (lastModel) {
    text = lastModel.effort
      ? t("这个房间上一轮实际用的是 {0}，思考强度 {1}", {
          0: named(lastModel.id),
          1: effortLabel(lastModel.effort),
        })
      : t("这个房间上一轮实际用的是 {0}", { 0: named(lastModel.id) });
  } else if (!selected.trim()) {
    const fallback = models?.models.find((entry) => entry.isDefault)?.id;
    if (fallback)
      text = launched
        ? t("按启动命令用的是 {0}", { 0: named(fallback) })
        : t("运行时默认用的是 {0}", { 0: named(fallback) });
  }
  return text ? <p className="agent-model-current">{text}</p> : null;
}

/** 从齿轮或右键菜单进入设置，关闭后回到原来的成员。 */
export function useAgentSettingsFocus(onClose: () => void) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const opener = active instanceof HTMLElement ? active : null;
    // 菜单卸载时会把焦点还给成员行。在同一轮 effect 里接过焦点，否则下一次回车会在背景提及它。
    const dialog = closeRef.current?.closest('[role="dialog"]');
    const identity = dialog?.querySelector<HTMLTextAreaElement>(
      ".agent-identity-settings textarea",
    );
    (identity ?? closeRef.current)?.focus({ preventScroll: true });
    // 保存等操作可能移除原来聚焦的按钮，这时 Tab 仍应回到面板。
    const enter = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      if (event.target !== opener && event.target !== document.body) return;
      event.preventDefault();
      closeRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", enter);
    return () => {
      window.removeEventListener("keydown", enter);
      if (opener?.isConnected && document.activeElement === document.body) returnFocus(opener);
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return closeRef;
}

export function AgentSettingsDialog({
  agent,
  identity,
  lead = false,
  lastModel,
  local,
  onClose,
  onOpenTerminal,
  rooms,
  currentRoomId,
  roomWorkspace,
  takenNames,
  initialLogsOpen = false,
  onReport,
  newSessionPending = false,
  onNewSession,
}: {
  agent: LocalAgent;
  identity?: ReactNode;
  /** 从报错的「查看日志」打开：日志先展开 */
  initialLogsOpen?: boolean;
  /** 「反馈问题」：关掉设置，打开反馈弹窗并带上这个 Agent 的信息和日志 */
  onReport?: () => void;
  /** 已经有人用的名字（小写）：改名时先在这里提示重名 */
  takenNames?: ReadonlySet<string> | undefined;
  /** 当前房间的工作区：把只读改成可写的档位时预填成工作目录 */
  rooms?: RoomSummary[];
  currentRoomId?: string;
  roomWorkspace?: string | undefined;
  /** 它是当前房间的主 Agent：缓存时长跟随 Claude Code 时实际按 1 小时 */
  lead?: boolean;
  /** 它在当前房间最近一轮实际用的模型和思考强度 */
  lastModel?: AgentLastModel | undefined;
  /** 在终端里接着它在当前房间的会话 */
  onOpenTerminal?: () => void;
  /** 它在这个房间已安排换新会话（手上的任务做完才换）：按钮显示已安排、不能再点 */
  newSessionPending?: boolean;
  /**
   * 给它在当前房间换新会话：丢掉当前的会话，下一轮带完整上下文从新会话开始。返回 true 表示已安排
   * （手上有任务，做完再换）；不传（不在房间里）就不给这个按钮
   */
  onNewSession?: () => Promise<boolean>;
  local: Pick<
    LocalAgentsState,
    "mcpServers" | "updateSettings" | "act" | "canManage" | "logs" | "remove" | "models" | "rename"
  > &
    Partial<
      Pick<
        LocalAgentsState,
        | "directories"
        | "refreshAgent"
        | "hostPlatform"
        | "hostLabel"
        | "mode"
        | "runtimeProfiles"
        | "updateRoomScope"
        | "openRuntimeLogin"
        | "startRuntimeLogin"
        | "runtimeLoginStatus"
        | "cancelRuntimeLogin"
      >
    >;
  onClose: () => void;
}) {
  const [data, setData] = useState<LocalAgentMcpResponse | undefined>();
  const [disabled, setDisabled] = useState(() => new Set(agent.mcpDisabled));
  const [measuring, setMeasuring] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [autoSteer, setAutoSteer] = useState(agent.autoSteer);
  const [acting, setActing] = useState<"start" | "stop" | "restart" | "remove" | "newSession">();
  /** 刚点了「换新会话」的结果：done 已换好，queued 已安排在做完手上的任务之后 */
  const [newSessionOutcome, setNewSessionOutcome] = useState<"done" | "queued">();
  /** 已安排（手上的任务做完才换）：服务端标出来的，或者刚点完服务端还没推过来 */
  const newSessionScheduled = newSessionPending || newSessionOutcome === "queued";
  // 服务端标了「已安排」后又清掉：手上的任务做完、换好了，按钮恢复
  const pendingSeen = useRef(false);
  useEffect(() => {
    if (newSessionPending) pendingSeen.current = true;
    else if (pendingSeen.current) {
      pendingSeen.current = false;
      setNewSessionOutcome("done");
    }
  }, [newSessionPending]);
  const [models, setModels] = useState<LocalAgentModelsResponse | undefined>();
  const [model, setModel] = useState(agent.model ?? "");
  const [effort, setEffort] = useState(agent.effort ?? "");
  // 服务端已确认的值：改了就存，排队中的保存拿它比较，只发真变了的字段（审计也只记这些）
  const confirmed = useRef({
    model: agent.model ?? null,
    effort: agent.effort ?? null,
    autoSteer: agent.autoSteer,
    mcpDisabled: [...agent.mcpDisabled].sort(),
  });
  const [logsOpen, setLogsOpen] = useState(initialLogsOpen);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const live = agent.status !== "stopped" && agent.status !== "crashed";

  /** 启动、停止、重启：和「接入 Agent」里本机 Agent 列表的按钮是同一个操作 */
  async function control(action: "start" | "stop" | "restart" | "remove") {
    setActing(action);
    setError(undefined);
    try {
      if (action === "remove") {
        await local.remove(agent.id);
        onClose();
        return;
      }
      await local.act(agent.id, action);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActing(undefined);
    }
  }

  /** 换新会话：丢掉它在这个房间当前的会话，下一轮从新会话开始；不用下线 */
  async function newSession() {
    if (!onNewSession) return;
    setActing("newSession");
    setError(undefined);
    try {
      setNewSessionOutcome((await onNewSession()) ? "queued" : "done");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActing(undefined);
    }
  }

  // App 每次重渲染传进来的 local 都是新对象：effect 不能依赖它，不然每渲染一次就重新拉一遍模型和 MCP，
  // 每次都让 Server 起一个 CLI 子进程（Mac 桌面端 Dock 上不停闪图标，issue #24）。用 ref 取最新的函数
  const localRef = useRef(local);
  localRef.current = local;
  const canManage = local.canManage;

  const modelRequest = useRef(0);
  const latestModels = useRef<LocalAgentModelsResponse | undefined>(undefined);
  const listsLevels = useRef(false);
  const loadModels = useCallback(
    async (refresh: boolean) => {
      const request = ++modelRequest.current;
      setModels(undefined);
      let result: LocalAgentModelsResponse;
      try {
        result = await localRef.current.models(agent.id, refresh);
      } catch (cause) {
        result = {
          source: "preset",
          models: [],
          efforts: [],
          error: cause instanceof Error ? cause.message : String(cause),
        };
      }
      if (request !== modelRequest.current) return;
      // 只在同一配置下刷新时沿用已知档位，后续断网也不能解除默认模型未确认的限制。
      if (refresh) result = preserveModelEfforts(latestModels.current, result);
      if (result.cliEffort?.fallback === "model" || result.models.some((item) => item.efforts))
        listsLevels.current = true;
      latestModels.current = result;
      setModels(result);
    },
    [agent.id],
  );

  const profileSource = JSON.stringify([
    agent.id,
    agent.profileRevision ?? agent.resolvedProfileId,
    agent.cwd,
  ]);
  const modelProfile = useRef(profileSource);
  const typingModel = useRef(false);
  // 当前输入框在打字时就会变化；已保存或手选的档位只属于当时的模型。
  const effortFor = useRef<string | undefined>(agent.model ?? "");
  const savingModel = useRef(false);
  const modelFailure = useRef<Error | undefined>(undefined);
  const deferredMember = useRef<Pick<LocalAgent, "model" | "effort"> | undefined>(undefined);
  const memberRevision = useRef(0);
  const [memberCheck, setMemberCheck] = useState<"ready" | "unknown" | "checking" | "restored">(
    "ready",
  );
  const unconfirmed = memberCheck === "unknown" || memberCheck === "checking";
  const syncMember = useCallback((next: Pick<LocalAgent, "model" | "effort">) => {
    confirmed.current = { ...confirmed.current, ...next };
    effortFor.current = next.model ?? "";
    if (!typingModel.current) setModel(next.model ?? "");
    setEffort(next.effort ?? "");
  }, []);
  useLayoutEffect(() => {
    memberRevision.current++;
    setMemberCheck((state) => (state === "ready" ? state : "restored"));
    const next = { model: agent.model ?? null, effort: agent.effort ?? null };
    if (modelProfile.current !== profileSource) {
      modelProfile.current = profileSource;
      latestModels.current = undefined;
      listsLevels.current = false;
      deferredMember.current = undefined;
      typingModel.current = false;
    } else if (savingModel.current) {
      // 另一窗口可能已改回原值，轮询没看到中间值。保留每份新快照，等回执后再核对。
      deferredMember.current = next;
      return;
    }
    syncMember(next);
  }, [profileSource, agent, syncMember]);

  useEffect(() => {
    void loadModels(false);
  }, [loadModels, profileSource]);

  function unverifiedLevels(data: LocalAgentModelsResponse | undefined, name: string) {
    return (
      !!data &&
      (data.configurationChanged ||
        (!name && data.defaultModelUnknown) ||
        (agent.provider === "codex" &&
          data.error !== undefined &&
          !effortChoices(data, name).perModel))
    );
  }
  const unverified = unverifiedLevels(models, model.trim());
  const unknownDefault = !!models?.defaultModelUnknown && !model.trim();
  // 列表失效时仍允许清除原有档位，避免被旧强度卡住。
  const effortSupported =
    models && !unverified
      ? models.efforts.length > 0
      : runtimeReasoningEfforts(agent.provider).length > 0;

  /** 模型和思考强度写进设置文件，下一次回复就按新的跑，不用重启 */
  const modelSave = useAutoSave(() => {
    savingModel.current = false;
    modelFailure.current = undefined;
    const member = deferredMember.current;
    deferredMember.current = undefined;
    syncMember(member ?? confirmed.current);
  });
  async function recheckMember() {
    if (!local.refreshAgent) return;
    const revision = ++memberRevision.current;
    if (!savingModel.current) setMemberCheck("checking");
    const member = await local.refreshAgent(agent.id).catch(() => undefined);
    // 回读也可能晚到或被更新的轮询取代。不能用旧结果覆盖期间收到的快照。
    if (memberRevision.current !== revision) return;
    if (!member) {
      // 同值的轮询可能发生在本次写入前，无法推断现在生效的值。等刷新或新快照再开放修改。
      // 暂停编辑会卸载手填框，不能依赖失焦事件，否则恢复时仍会保留未提交的文字。
      typingModel.current = false;
      setMemberCheck("unknown");
      return;
    }
    const next = { model: member.model ?? null, effort: member.effort ?? null };
    if (savingModel.current) deferredMember.current = next;
    else {
      syncMember(next);
      setMemberCheck("restored");
    }
  }
  function snapshotMatches(model: string | null, effort: string | null) {
    const pending = deferredMember.current;
    return pending && pending.model === model && pending.effort === effort;
  }
  function confirmModelWrite(model: string | null, effort: string | null) {
    if (snapshotMatches(model, effort)) deferredMember.current = undefined;
    confirmed.current = { ...confirmed.current, model, effort };
  }
  function saveModel(nextModel: string, nextEffort: string) {
    if (!local.canManage || unconfirmed) return;
    setMemberCheck("ready");
    const target = nextModel.trim();
    const inherited = effortFor.current !== target;
    if (inherited) effortFor.current = undefined;
    const perModel = () => agent.provider === "codex" || listsLevels.current;
    // 失效的列表仍走下面的拒绝与提示流程。完整列表漏列模型时，随模型一起清除旧档位。
    const fit = (value: string) => {
      const source = latestModels.current;
      if (!inherited || !source || !perModel() || unverifiedLevels(source, target)) return value;
      return fitEffortOnModelChange(source, target, value, true);
    };
    const requested = fit(nextEffort);
    setEffort(requested);
    const withEffort = effortSupported || perModel();
    // 正在刷新时仍可提交手填的模型名。排队前记下当时读到的配置，不能把 isDefault 当作配置值。
    const selectedCli = (models ?? latestModels.current)?.cliEffort;
    const queued = savingModel.current;
    savingModel.current = true;
    modelSave.save(async () => {
      if (modelProfile.current !== profileSource) return false;
      // 成员快照与上一笔保存的结果不同，不能再按旧选择发送排队的修改。
      if (modelFailure.current) throw modelFailure.current;
      if (deferredMember.current)
        throw new Error(t("成员的模型或思考强度已变更，请刷新成员设置后重试"));
      const current = confirmed.current;
      const patch: Parameters<LocalAgentsState["updateSettings"]>[1] = {};
      const modelValue = target || null;
      if (modelValue !== current.model) {
        patch.model = modelValue;
        if (agent.profileRevision) patch.profileRevision = agent.profileRevision;
      }
      // 保存排队期间模型列表可能刷新过，不能再沿用上次自动降出的档位。
      const validated = fit(requested) || null;
      if (withEffort && validated !== current.effort) patch.effort = validated;
      if (Object.keys(patch).length === 0) return false;
      // 单独清除或切换强度也要校验原模型和档位，防止覆盖另一窗口在同一模型上的改选。
      if (withEffort) patch.expectedEffort = current.effort;
      // 切回运行时默认也可能保留上一个模型的档位。按真正发出请求时的列表和已确认设置核对。
      const savedEffort = patch.effort === undefined ? current.effort : patch.effort;
      if (withEffort || savedEffort || queued) patch.expectedModel = current.model;
      if (savedEffort) {
        const source = latestModels.current;
        const levels = effortChoices(source, modelValue ?? "");
        if (source?.defaultModelUnknown && !modelValue)
          throw new Error(t("暂时无法确认默认模型，请刷新模型列表或先将思考强度设为「跟随 CLI」"));
        if (
          (!source && agent.provider === "codex") ||
          unverifiedLevels(source, modelValue ?? "") ||
          (levels.perModel && !levels.efforts.includes(savedEffort))
        )
          throw new Error(
            t("暂时无法确认模型支持的档位，请刷新模型列表或先将思考强度设为「跟随 CLI」"),
          );
        if (agent.provider === "codex" && !modelValue && selectedCli)
          patch.expectedDefaultModel = selectedCli.defaultModel ?? null;
      }
      const updated = await local.updateSettings(agent.id, patch).catch(async (cause: unknown) => {
        if (modelProfile.current !== profileSource) throw cause;
        // 只有回执丢失且快照已确认此次保存时，才可以继续下一笔。明确拒绝则停止整批。
        if (!(cause instanceof LocalApiError) && snapshotMatches(modelValue, savedEffort)) {
          confirmModelWrite(modelValue, savedEffort);
          throw cause;
        }
        let failure = cause instanceof Error ? cause : new Error(String(cause));
        if (
          cause instanceof LocalApiError &&
          cause.status === 409 &&
          cause.code === "LOCAL_AGENT_MODEL_CHANGED"
        ) {
          await recheckMember();
          failure = new Error(t("成员的模型或思考强度已变更，请刷新成员设置后重试"));
        }
        modelFailure.current = failure;
        throw failure;
      });
      if (modelProfile.current !== profileSource) return false;
      // 同值快照可能在保存前读到，也可能在另一窗口恢复原值后读到。仅此时需要再次回读。
      if (snapshotMatches(current.model, current.effort)) {
        await recheckMember();
        if (modelProfile.current !== profileSource) return false;
      }
      confirmModelWrite(updated.model ?? null, updated.effort ?? null);
    });
  }
  function changeEffort(next: string) {
    effortFor.current = model.trim();
    saveModel(model, next);
  }

  /** 自动引导：服务端在派发时判断，改了立即生效，不用重启 */
  const steerSave = useAutoSave((ok) => {
    if (!ok) setAutoSteer(confirmed.current.autoSteer);
  });
  function toggleAutoSteer(next: boolean) {
    setAutoSteer(next);
    steerSave.save(async () => {
      if (next === confirmed.current.autoSteer) return false;
      const updated = await local.updateSettings(agent.id, { autoSteer: next });
      confirmed.current = { ...confirmed.current, autoSteer: updated.autoSteer };
    });
  }

  const load = useCallback(
    async (measure: boolean) => {
      if (measure) setMeasuring(true);
      try {
        setData(await localRef.current.mcpServers(agent.id, measure));
        setError(undefined);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (measure) setMeasuring(false);
      }
    },
    [agent.id],
  );

  useEffect(() => {
    // 先秒出列表，再在后台逐个估算大小（要起进程，没有管理权的设备只列出来）
    void load(false).then(() => (canManage ? load(true) : undefined));
  }, [load, canManage]);

  const closeRef = useAgentSettingsFocus(onClose);

  /** MCP 开关：勾了就存；运行中的进程下一次回复按新的工具开局 */
  const mcpSave = useAutoSave((ok) => {
    if (!ok) setDisabled(new Set(confirmed.current.mcpDisabled));
  });
  function toggle(name: string) {
    const next = new Set(disabled);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setDisabled(next);
    // 列表里已不存在的旧名字一并清掉，避免越积越多
    const known = new Set(data?.servers.map((server) => server.name) ?? []);
    const list = [...next].filter((item) => known.size === 0 || known.has(item)).sort();
    mcpSave.save(async () => {
      const current = confirmed.current.mcpDisabled;
      if (list.length === current.length && list.every((item, index) => item === current[index]))
        return false;
      const updated = await local.updateSettings(agent.id, { mcpDisabled: list });
      confirmed.current = { ...confirmed.current, mcpDisabled: [...updated.mcpDisabled].sort() };
    });
  }

  const needsRestart = agent.settingsPendingRestart === true;
  const separateSession = independentSession(agent);

  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <div
        className="invite-dialog agent-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-settings-title"
        onKeyDown={(event) => {
          if (event.key === "Tab") trapTab(event, event.currentTarget);
        }}
      >
        <header className="invite-dialog-header">
          <div>
            <h2 id="agent-settings-title">{t("{0} 的设置", { 0: agent.name })}</h2>
            <div className={`agent-run-control local-agent ${agent.status}`}>
              <span className="local-agent-dot" aria-hidden="true" />
              <span className="agent-run-status">
                <strong>
                  {[
                    waitingForRoom(agent, rooms)
                      ? t("等待加入房间")
                      : localAgentStatusLabels[agent.status],
                    ...agentUpdateNotes(agent),
                  ].join(" · ")}
                  {agent.outdated && <span className="agent-update-badge">{t("旧版本")}</span>}
                </strong>
              </span>
              <div className="agent-run-actions">
                {live ? (
                  <>
                    {onOpenTerminal && (
                      <Tooltip
                        content={
                          separateSession
                            ? t("终端使用本机配置，无法接续独立配置的会话。")
                            : undefined
                        }
                      >
                        <Button size="sm" disabled={separateSession} onClick={onOpenTerminal}>
                          {t("在终端打开会话")}
                        </Button>
                      </Tooltip>
                    )}
                    {onNewSession && (
                      <Tooltip
                        content={t(
                          "丢掉它在这个房间当前的会话，下一轮带着完整上下文从新会话开始。聊天记录都保留；手上有任务时做完再换。",
                        )}
                      >
                        <Button
                          size="sm"
                          disabled={acting !== undefined || !local.canManage || newSessionScheduled}
                          onClick={() => void newSession()}
                        >
                          {acting === "newSession"
                            ? t("正在换…")
                            : // 按钮只写「已安排」，是安排了什么写在下面那行里（和「已安排重启」一样），免得这一行挤得状态折行
                              newSessionScheduled
                              ? t("已安排")
                              : t("换新会话")}
                        </Button>
                      </Tooltip>
                    )}
                    <Button
                      size="sm"
                      disabled={
                        acting !== undefined || !local.canManage || agent.restartWhenIdle === true
                      }
                      onClick={() => void control("restart")}
                    >
                      {acting === "restart" ? t("重启中…") : t("重启")}
                    </Button>
                    <RestartNowButton
                      agent={agent}
                      local={local}
                      disabled={acting !== undefined || !local.canManage}
                      onError={setError}
                    />
                    <Button
                      size="sm"
                      disabled={acting !== undefined || !local.canManage}
                      onClick={() => void control("stop")}
                    >
                      {acting === "stop" ? t("下线中…") : t("下线")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={acting !== undefined || !local.canManage}
                      onClick={() => void control("start")}
                    >
                      {acting === "start" ? t("启动中…") : t("启动")}
                    </Button>
                    <Button
                      size="sm"
                      tone="danger"
                      disabled={acting !== undefined || !local.canManage}
                      onClick={() => setConfirmRemove(true)}
                    >
                      {t("删除")}
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={logsOpen}
                  onClick={() => setLogsOpen(!logsOpen)}
                >
                  {t("日志")}
                </Button>
                {onReport && (
                  <Tooltip
                    content={t("带上这个 Agent 的运行时版本、最近报错和日志，提交前可以逐项取消")}
                  >
                    <Button size="sm" variant="ghost" onClick={onReport}>
                      {t("反馈问题")}
                    </Button>
                  </Tooltip>
                )}
              </div>
            </div>
            <p className="agent-run-hint">
              {!live
                ? t("已停止，房间里不会再有人接它的 @。")
                : newSessionScheduled
                  ? t("已安排换新会话：手上的任务都做完就换，之后从新会话开始。")
                  : newSessionOutcome === "done"
                    ? t("已换新会话：下一轮从新会话开始，聊天记录都保留。")
                    : agent.restartWhenIdle
                      ? t("已安排重启：手上的任务都做完就重启。")
                      : t("「重启」等它手上的任务都做完再重启；「立即重启」会中断正在执行的任务。")}
            </p>
          </div>
          <IconButton ref={closeRef} className="dialog-close" label={t("关闭")} onClick={onClose}>
            <CloseGlyph />
          </IconButton>
        </header>

        <div className="invite-dialog-body">
          {agent.status === "crashed" && agent.lastError && (
            <p className="local-agent-error">{agent.lastError}</p>
          )}
          {agent.cwdFallback && (
            <p className="local-agent-notice" role="status">
              {cwdFallbackText(agent.cwdFallback)}
            </p>
          )}
          {confirmRemove && (
            <div className="agent-remove-confirm" role="alert">
              <span>
                {t("删除 {0}？它会退出所有房间，之后要用得重新接入。", { 0: agent.name })}
              </span>
              <Button size="sm" onClick={() => setConfirmRemove(false)}>
                {t("取消")}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={acting !== undefined}
                onClick={() => void control("remove")}
              >
                {t("删除")}
              </Button>
            </div>
          )}
          {logsOpen && <LogViewer load={local.logs} agentId={agent.id} />}
          <AgentNameSettings
            identity={identity}
            agent={agent}
            local={local}
            takenNames={takenNames}
            avatar={{
              model,
              lastModelId: lastModel?.id,
              defaultModelId: models?.models.find((entry) => entry.isDefault)?.id,
              disabled: !local.canManage,
              onSave: (avatar) => local.updateSettings(agent.id, { avatar }),
            }}
          />
          {rooms && currentRoomId && local.canManage && local.updateRoomScope && (
            <AgentRoomSettings
              agent={agent}
              rooms={rooms}
              current={currentRoomId}
              save={local.updateRoomScope}
            />
          )}
          <AgentAccessSettings agent={agent} local={local} roomWorkspace={roomWorkspace} />
          {agent.profileId && <AgentProfileSettings agent={agent} local={local} />}
          <section className="agent-model" aria-labelledby="agent-model-title">
            <h3 id="agent-model-title">{effortSupported ? t("模型与思考强度") : t("模型")}</h3>
            {/* 回读失败时关闭已展开的菜单，不能继续点仍在页面上的旧选项。 */}
            <div
              key={unconfirmed ? "unconfirmed" : "current"}
              className={effortSupported ? "agent-settings-fields" : "agent-settings-field"}
            >
              <div className="agent-settings-field">
                {effortSupported && <h4>{t("模型")}</h4>}
                <ModelPicker
                  aria-label={t("模型")}
                  data={models}
                  value={model}
                  allowDefault
                  disabled={!local.canManage || unconfirmed}
                  onChange={(next) => {
                    typingModel.current = true;
                    setModel(next);
                  }}
                  onCommit={(next) => {
                    typingModel.current = false;
                    saveModel(next, effort);
                  }}
                  {...(!unconfirmed && { onRefresh: () => void loadModels(true) })}
                />
                {unconfirmed && (
                  <Button
                    disabled={memberCheck === "checking"}
                    onClick={() => {
                      void recheckMember();
                      void loadModels(true);
                    }}
                  >
                    {t("刷新")}
                  </Button>
                )}
                <CurrentModelNote lastModel={lastModel} selected={model} models={models} />
              </div>
              {effortSupported && (
                <div className="agent-settings-field">
                  <h4>{t("思考强度")}</h4>
                  <EffortPicker
                    data={models}
                    model={model}
                    value={effort}
                    reported={lastModel}
                    disabled={!local.canManage || unverified || unconfirmed}
                    onChange={changeEffort}
                  />
                  {unverified && !unconfirmed && (
                    <>
                      <p className="agent-mcp-hint" role="status">
                        {unknownDefault
                          ? t(
                              "暂时无法确认默认模型，请刷新模型列表或选择具体模型后再设置思考强度。",
                            )
                          : t("暂时无法确认模型支持的档位，请刷新模型列表。")}
                      </p>
                      {effort && local.canManage && (
                        <Button onClick={() => changeEffort("")}>{t("跟随 CLI")}</Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            <SaveStatus
              state={memberCheck === "ready" ? modelSave.state : { kind: "idle" }}
              hint={
                unconfirmed
                  ? t("暂时无法确认成员当前的模型和思考强度，请点模型旁的「刷新」后再修改。")
                  : agent.settingsPendingRestart
                    ? t("这个 Agent 是在支持此设置之前启动的，改了以后需要重启一次才会生效。")
                    : t(
                        "选了就保存，从下一次回复开始生效，不用重启。失败的任务也可以点「换个模型重试」只换这一次。",
                      )
              }
              savedHint={
                agent.settingsPendingRestart
                  ? t("需要重启一次才会生效。")
                  : t("从下一次回复开始生效，不用重启。")
              }
            />
          </section>
          {agent.provider === "claude" && (
            <ClaudeContextSettings
              agent={agent}
              lead={lead}
              disabled={!local.canManage}
              onSave={(settings) => local.updateSettings(agent.id, settings)}
            />
          )}
          <label className="agent-auto-steer">
            <Checkbox
              checked={autoSteer}
              disabled={!local.canManage}
              onChange={(event) => toggleAutoSteer(event.target.checked)}
            />
            <span>
              <span className="agent-auto-steer-title">
                <strong>{t("人发的消息自动引导")}</strong>
                <SaveStatus state={steerSave.state} hint="" savedHint={t("立即生效。")} />
              </span>
              <small>
                {t(
                  "它正在执行任务时，人 @ 它的新消息直接用来引导当前任务，不排队。默认关：先排队，需要时在那条消息上或输入框旁点「引导」。其他 Agent 的消息始终排队。",
                )}
              </small>
            </span>
          </label>
          {data?.supported && data.servers.length > 0 && (
            <p className="agent-mcp-hint">
              {t(
                "每次新会话都会发送 MCP 工具说明。加载越多，开局和缓存过期后的费用越高。hive 始终加载。",
              )}
            </p>
          )}
          <McpChecklist
            data={data}
            failed={error !== undefined}
            disabled={disabled}
            measuring={measuring}
            busy={!local.canManage}
            onToggle={toggle}
          />
          {data?.supported && (
            <SaveStatus
              state={mcpSave.state}
              hint={
                needsRestart
                  ? t("这个 Agent 是在支持此设置之前启动的，改了以后需要点上面的「重启」才会生效。")
                  : t(
                      "勾了就保存，从下一次回复开始生效；会话里已有的上下文会在下一次回复时按新的工具重新缓存一次。",
                    )
              }
              savedHint={
                needsRestart
                  ? t("点上面的「重启」后生效。")
                  : t("从下一次回复开始生效，已有的上下文会按新的工具重新缓存一次。")
              }
            />
          )}
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** 工作目录用不了、退回主目录时给人看的说明 */
export function cwdFallbackText(fallback: NonNullable<LocalAgent["cwdFallback"]>): string {
  return fallback.reason === "installDir"
    ? t("原来的工作目录 {0} 是桌面端的安装目录，升级后会被删掉，已自动改成 {1}。", {
        0: fallback.from,
        1: fallback.to,
      })
    : t("工作目录 {0} 不存在，这次先在 {1} 启动；目录恢复后重启这个 Agent 即回到原目录。", {
        0: fallback.from,
        1: fallback.to,
      });
}

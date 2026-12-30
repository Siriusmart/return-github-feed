import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  agentJoinsRoom,
  isGoogleAgent,
  runtimeReasoningEfforts,
  supportsReasoningEffort,
  type AgentRoomScope,
  type RoomSummary,
  supportsReadOnlyAccess,
  type LocalAgent,
  type LocalAgentMcpResponse,
  type LocalAgentProvider,
  type LocalAgentModelsResponse,
  type RuntimeProfiles,
} from "@superhive/protocol";
import { t } from "./i18n";
import { AgentRoomPicker, waitingForRoom } from "./agent-room-scope";
import {
  providerInfo,
  builtinBeeProblem,
  cliTooOldText,
  LocalApiError,
  type LocalAgentsState,
} from "./local-agents";
import { AgentIdentityField } from "./agent-identity";
import { agentAccessOptions, type AgentAccessMode } from "./agent-setup";
import { workspaceLacksSandbox, noSandboxNote } from "./member-sandbox";
import { McpChecklist } from "./agent-settings-dialog";
import {
  EffortPicker,
  effortChoices,
  effortLabel,
  effortModelId,
  fitEffort,
  fitEffortOnModelChange,
  missingDefaultLevels,
  preserveModelEfforts,
} from "./model-picker";
import { agentBatchNames, agentNameProblem } from "./agent-name";
import {
  ClaudeOfficialLoginStatus,
  needsClaudeLogin,
  ProfileError,
  ProfilePicker,
  HiveToolsPicker,
  profileLabel,
  useClaudeOfficialLogin,
  useProfiles,
  type ClaudeOfficialLoginController,
} from "./agent-profile";
import { accessDescription, RuntimeAccessNote } from "./access-selector";
import { DocsLink } from "./docs-link";
import { Button, IconButton } from "./button";
import { Pressable } from "./pressable";
import { Icon } from "./app-icons";
import { Input } from "./input";
import { Disclosure } from "./disclosure";
import { FolderField } from "./folder-field";
import { keepFlagsWhole } from "./agent-clis";
import { Select } from "./select";
import { Tooltip } from "./tooltip";

const MAX_BATCH = 5;

// 同一来源共享已读到的结果，正在读取的请求仍归各自的草稿所有。
type ModelSnapshot = {
  sequence: number;
  data: LocalAgentModelsResponse;
  // 部分成功的列表可能只有模型名，档位和默认模型要分别按请求顺序判断。
  levels: Map<string, number>;
};

type UndoEffort = { edit: number; effort: string };

type ModelSource = {
  // 同一项目共用校验结果。origin 还区分项目目录不可用时各行的回退目录。
  scope: string;
  origin: string;
};
type ModelLookup = ModelSource & { result: Promise<LocalAgentModelsResponse> };
type ModelRequest = ModelSource & {
  // 菜单只等这次打开时的查询。即使来回切换权限，早先的请求也只参与批量校验。
  menuSequence?: number;
  pending: (ModelLookup & { sequence: number })[];
  snapshot?: ModelSnapshot | undefined;
  refreshOnOpen?: boolean;
  // 暂时移除本行时，其他行尚未校验完的选择。只跟随这一次请求，不写入启动参数。
  undoEfforts?: { through: number; choices: Map<number, UndoEffort> };
};
type UpdateModelRequest = (
  id: number,
  request: ModelLookup,
  response?: { sequence: number; data: LocalAgentModelsResponse },
) => void;

type Draft = {
  id: number;
  name: string;
  manualName: boolean;
  roomScope?: AgentRoomScope;
  cwd: string | undefined;
  access: AgentAccessMode | "";
  identity: string;
  model: string;
  effort: string;
  // 为当前模型手选的档位与从另一个模型自动带入的档位分别处理。
  carriedEffort?: boolean;
  modelEdit: number;
  modelRequest?: ModelRequest | undefined;
  modelOrigin?: string;
  modelReset?: boolean;
  profileId: string;
  hiveTools?: "full" | "compact";
  mcpDisabled: string[];
  open: boolean;
};

export type LaunchMemory = {
  drafts: Draft[];
  checks: {
    sequence: number;
    // 冲突后，切换权限和目录不能让同批的默认模型重新接受未经确认的档位。
    lastConflict: number;
    // 即使新列表覆盖了失效通知，撤销时也不能带回失效前的选择。
    invalidated: Map<string, number>;
  };
  // 对比时所有草稿都收起，单靠 open 无法恢复上次编辑的成员。
  lastActive: number | undefined;
  launched: LocalAgent[];
  model: string;
  error: { id: number; message: string } | undefined;
};

// 复制和返回上一步时共用未完成的请求；旧列表只在同一来源重新读取失败时兜底。
function refreshOnOpen(row: Draft): Draft {
  const request = row.modelRequest;
  return request?.snapshot?.data &&
    !request.pending.length &&
    !request.snapshot.data.configurationChanged
    ? { ...row, modelRequest: { ...request, refreshOnOpen: true } }
    : row;
}

function refitDraft(row: Draft): Draft {
  const data = row.modelRequest?.snapshot?.data;
  if (!data || !row.effort || row.modelRequest?.pending.length) return row;
  const effort =
    !data.efforts.length || missingDefaultLevels(data, row.model)
      ? ""
      : row.carriedEffort
        ? fitEffortOnModelChange(data, row.model, row.effort, true)
        : fitEffort(data, row.model, row.effort);
  return effort === row.effort ? row : { ...row, effort };
}

// 移除期间只读到名称的行可以单独按「跟随 CLI」提交。撤销后仅允许原请求为
// 同一次读取补齐缺少的档位；主动改选、重新读取或配置失效后均不再恢复。
function effortToRecheck(row: Draft, request: ModelRequest) {
  const undo = request.undoEfforts;
  const prior = row.modelRequest?.snapshot;
  // 同源行共享快照，返回它的可能是任一行。只补齐移除前已发出的读取。
  if (!undo || !prior || prior.sequence > undo.through) return "";
  const saved = undo.choices.get(row.id);
  if (
    !saved ||
    saved.edit !== row.modelEdit ||
    row.effort ||
    row.model.trim() ||
    prior.data.configurationChanged ||
    prior.data.defaultModelUnknown ||
    !missingDefaultLevels(prior.data, "")
  )
    return "";
  return saved.effort;
}

function pendingAfter(rows: Draft[], scope: string, sequence = 0) {
  return rows.some(
    ({ modelRequest }) =>
      modelRequest?.scope === scope &&
      modelRequest.pending.some((query) => query.sequence > sequence),
  );
}

function latestSnapshot(rows: Draft[], { scope, origin }: ModelSource) {
  let latest: ModelSnapshot | undefined;
  for (const { modelRequest } of rows) {
    if (modelRequest?.scope !== scope) continue;
    const { snapshot } = modelRequest;
    if (snapshot?.data.roomWorkspaceUnavailable && modelRequest.origin !== origin) continue;
    if (snapshot && (!latest || snapshot.sequence > latest.sequence)) latest = snapshot;
  }
  return latest;
}

function confirmedDefault(data: LocalAgentModelsResponse | undefined) {
  return (
    data?.cliEffort?.fallback === "model" &&
    !data.defaultModelUnknown &&
    !data.configurationChanged &&
    !data.cliEffort.problems?.length &&
    effortChoices(data, "").perModel
  );
}

function offlinePreview(data: LocalAgentModelsResponse) {
  return (
    !!data.error &&
    !data.configurationChanged &&
    !data.defaultModelUnknown &&
    !data.cliEffort &&
    !data.models.length
  );
}

function mergePreview(
  previous: ModelSnapshot | undefined,
  sequence: number,
  data: LocalAgentModelsResponse,
  lastConflict: number,
): ModelSnapshot {
  // 纯断网继续沿用上次的实际目录。房间目录消失或恢复后则不能拼接两个目录的预设。
  const offline = offlinePreview(data);
  if (offline && previous?.data.roomWorkspaceUnavailable)
    data = { ...data, roomWorkspaceUnavailable: true };
  if (previous && !!previous.data.roomWorkspaceUnavailable !== !!data.roomWorkspaceUnavailable) {
    if (sequence < previous.sequence) return previous;
    previous = undefined;
  }
  if (previous && sequence < previous.sequence) {
    // 迟到的结果只能补同一模型缺少的档位，不能换掉较新列表的默认标记和 CLI 配置。
    if (!previous.data.error || previous.data.configurationChanged) return previous;
    const model = effortModelId(previous.data, "");
    if (data.configurationChanged) {
      // 失效后只读到名字，尚未重新确认默认模型的档位。
      if ((previous.levels.get(model) ?? 0) > sequence) return previous;
      return { sequence: previous.sequence, data, levels: new Map() };
    }
    const levels = new Map(previous.levels);
    const models = new Map(previous.data.models.map((item) => [item.id, item]));
    for (const known of data.models) {
      if (!known.efforts || (levels.get(known.id) ?? 0) >= sequence) continue;
      levels.set(known.id, sequence);
      const item = models.get(known.id);
      models.set(
        known.id,
        item
          ? { ...item, efforts: known.efforts, defaultEffort: known.defaultEffort }
          : { ...known, isDefault: known.id === model },
      );
    }
    return { ...previous, data: { ...previous.data, models: [...models.values()] }, levels };
  }
  let merged = preserveModelEfforts(previous?.data, data);
  // 创建时已确认配置变动。直到同一次读取给出当前 CLI 配置和默认档位，不能把
  // 断网时的通用档位、迟到的目录和另一次读到的模型名拼成有效预览。
  if (
    lastConflict > 0 &&
    !merged.configurationChanged &&
    !confirmedDefault(data) &&
    !(
      previous &&
      previous.sequence > lastConflict &&
      confirmedDefault(previous.data) &&
      effortModelId(previous.data, "") === effortModelId(merged, "") &&
      confirmedDefault(merged)
    )
  )
    merged = {
      ...merged,
      error: merged.error ?? t("模型配置已变更，思考强度已恢复为跟随 CLI。请重新打开模型列表。"),
      defaultModelUnknown: true,
    };
  const levels = new Map<string, number>();
  const supplied = new Set(data.models.filter((item) => item.efforts).map((item) => item.id));
  for (const item of merged.models) {
    if (item.efforts)
      levels.set(item.id, supplied.has(item.id) ? sequence : (previous?.levels.get(item.id) ?? 0));
  }
  return { sequence: offline ? (previous?.sequence ?? 0) : sequence, data: merged, levels };
}

// 与 Server 的 launchModels 一致：模型或 CLI 思考强度按项目读取时，换目录要重选。
function modelContext(
  provider: LocalAgentProvider,
  draft: Draft,
  profiles: RuntimeProfiles | undefined,
  cwd: string,
  rooms: RoomSummary[] | undefined,
  current: string | undefined,
) {
  const source = draft.profileId === "default" ? (profiles?.hiveDefault ?? "cli") : draft.profileId;
  const project =
    (source === "cli" &&
      (provider === "claude" || provider === "codex" || provider === "copilot")) ||
    (provider === "gemini" && source !== "cli");
  const revision = profiles?.profiles.find((p) => p.id === source)?.revision;
  // 成员的设置跨房间共用，但 Bridge 会在每个房间单独选工作目录。
  const joined = project
    ? rooms?.filter((room) => !room.archivedAt && agentJoinsRoom(draft.roomScope, room.id))
    : undefined;
  const room = joined?.find((item) => item.id === current) ?? joined?.[0];
  // 房间列表可能还没到，此时仍可让服务端按当前房间查工作区。
  const roomId =
    room?.id ??
    (project && !rooms?.length && current && agentJoinsRoom(draft.roomScope, current)
      ? current
      : undefined);
  const fallback = project && draft.access !== "read-only" ? cwd.trim() : "";
  const origin = JSON.stringify([provider, source, revision, fallback, roomId, room?.workspace]);
  // 房间项目优先于成员目录。权限变化要重置这一行，但不应隔离同项目其他行的档位校验。
  const scope =
    provider === "codex" && room?.workspace
      ? JSON.stringify([provider, source, revision, room.workspace])
      : origin;
  return {
    scope,
    origin,
    roomId,
    // 刚从只读切到可写时，默认工作目录可能还在读取，不能按只读来源打开菜单。
    waitingForDirectory: project && !!draft.access && draft.access !== "read-only" && !fallback,
    // 正常预览要区分目录不可用时的回退路径。冲突则要清掉同一房间项目下所有权限的旧预览。
    projectKey: room?.workspace || (roomId && !room ? roomId : scope),
    previewName: joined?.some((item) => item.workspace !== room?.workspace)
      ? room?.name
      : undefined,
  };
}

function launchModelLabel(model: string) {
  if (!model) return t("运行时默认");
  return /^(opus|sonnet|haiku)$/.test(model) ? model[0]!.toUpperCase() + model.slice(1) : model;
}

function launchModelError(
  data: LocalAgentModelsResponse,
  provider: LocalAgentProvider,
  profileId?: string,
) {
  if (data.defaultModelUnknown && data.cliEffort?.problems?.length)
    return t("无法读取文件（{0}）", { 0: data.cliEffort.problems[0]! });
  if (data.configurationChanged)
    return t("模型配置已变更，思考强度已恢复为跟随 CLI。请重新打开模型列表。");
  if (data.source === "runtime")
    return t("已读取网关模型，但未能更新每个模型的思考强度。请刷新列表。");
  if (isGoogleAgent(provider) && profileId && profileId !== "cli")
    return profileId === "official"
      ? t("未能读取模型，请检查当前 Google 登录。")
      : t("未能读取模型，请检查所选 API 配置。");
  return t("无法读取列表，可手动输入模型。");
}

function LaunchModels({
  scope,
  origin,
  roomId,
  local,
  provider,
  draft,
  profileId,
  cwd,
  disabled,
  onChange,
  updateModelRequest,
  waitForRefresh,
}: {
  scope: string;
  origin: string;
  roomId: string | undefined;
  local: LocalAgentsState;
  provider: LocalAgentProvider;
  draft: Draft;
  profileId?: string;
  cwd: string | undefined;
  disabled: boolean;
  onChange: (model: string, effort: string, carried: boolean) => void;
  updateModelRequest: UpdateModelRequest;
  waitForRefresh: boolean;
}) {
  const id = useId();
  const effortId = useId();
  const supportsEffort = supportsReasoningEffort(provider);
  const request = draft.modelRequest?.scope === scope ? draft.modelRequest : undefined;
  const current = request?.origin === origin ? request : undefined;
  const loading = current?.pending.some((query) => query.sequence === current.menuSequence);
  const data = loading || current?.refreshOnOpen ? undefined : current?.snapshot?.data;
  const missingLevels = !loading && missingDefaultLevels(current?.snapshot?.data, draft.model);
  // 列表未返回时复制、撤销删除或返回上一步，草稿仍能接着等同一次请求。
  useEffect(() => {
    if (!request?.pending.length || waitForRefresh) return;
    let cancelled = false;
    for (const query of request.pending) {
      void query.result.then((data) => {
        if (!cancelled) updateModelRequest(draft.id, query, { sequence: query.sequence, data });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [draft.id, request, updateModelRequest, waitForRefresh]);
  // 打开才列举，以免仅浏览向导就拉起 CLI 或访问网关。
  const load = () => {
    if (!local.launchModels || loading || (data && !data.error)) return;
    const result = (
      roomId
        ? local.launchModels(provider, profileId, cwd, roomId)
        : local.launchModels(provider, profileId, cwd)
    ).catch(() => ({
      models: [],
      efforts: current?.snapshot?.data?.efforts ?? [...runtimeReasoningEfforts(provider)],
      source: "preset" as const,
      error: t("无法读取列表，可手动输入模型。"),
    }));
    updateModelRequest(draft.id, { scope, origin, result });
  };
  return (
    <>
      <div className="launch-field" role="group" aria-labelledby={id}>
        <span id={id}>{t("模型")}</span>
        <Select
          aria-labelledby={id}
          value={draft.model}
          disabled={disabled}
          onChange={(model) => {
            if (model.trim() === draft.model.trim()) return;
            const previous = current?.snapshot?.data;
            const perModel =
              provider === "codex" || !!previous?.models.some((item) => item.efforts);
            onChange(model, draft.effort, !!draft.effort && perModel);
          }}
          onOpen={load}
          loading={loading}
          filter
          allowCustom
          filterLabel={t("过滤模型")}
          filterPlaceholder={t("搜索或输入模型 ID")}
          menuMinWidth={256}
          options={[
            { value: "", label: t("运行时默认") },
            ...(draft.model && !data?.models.some((item) => item.id === draft.model)
              ? [{ value: draft.model, label: launchModelLabel(draft.model) }]
              : []),
            ...(data?.models ?? []).map((item) => ({
              value: item.id,
              label: item.label ?? item.id,
              ...(item.label ? { description: item.id } : {}),
            })),
          ]}
        />
        {draft.modelReset && (
          <small className="launch-model-reset" role="status">
            {supportsEffort
              ? t("模型和思考强度已恢复为运行时默认。")
              : t("模型已恢复为运行时默认。")}
          </small>
        )}
        {data?.error && (
          <small className="local-agent-error" role="status">
            {launchModelError(data, provider, profileId)}
            {missingDefaultLevels(data, draft.model) &&
              t("默认模型的档位尚未确认，思考强度将跟随 CLI。请重新打开模型列表或选择具体模型。")}
          </small>
        )}
      </div>
      {supportsEffort && (!data || data.efforts.length > 0) && (
        <div className="launch-field launch-effort" role="group" aria-labelledby={effortId}>
          <span id={effortId}>{t("思考强度")}</span>
          <EffortPicker
            key={missingLevels ? origin + ":unconfirmed" : origin}
            model={draft.model}
            data={data}
            value={draft.effort}
            onOpen={load}
            disabled={disabled || missingLevels}
            onChange={(effort) => onChange(draft.model, effort, false)}
          />
        </div>
      )}
    </>
  );
}

function LaunchMcp({
  local,
  provider,
  cwd,
  disabled,
  onChange,
  busy,
}: {
  local: LocalAgentsState;
  provider: LocalAgentProvider;
  cwd: string | undefined;
  disabled: string[];
  onChange: (items: string[]) => void;
  busy: boolean;
}) {
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpData, setMcpData] = useState<LocalAgentMcpResponse>();
  const [mcpFailed, setMcpFailed] = useState(false);
  const [mcpMeasuring, setMcpMeasuring] = useState(false);
  const { mcpCandidates, canManage } = local;
  const mcpCwd = cwd;
  useEffect(() => {
    if (!mcpOpen) return;
    let cancelled = false;
    setMcpFailed(false);
    setMcpData(undefined);
    setMcpMeasuring(false);
    const load = async () => {
      try {
        const listed = await mcpCandidates(provider, mcpCwd);
        if (cancelled) return;
        setMcpData(listed);
        // 估算大小要在 Server 所在电脑上起进程：没有管理权的设备只列出来
        if (!canManage) return;
        setMcpMeasuring(true);
        const measured = await mcpCandidates(provider, mcpCwd, true);
        if (!cancelled) setMcpData(measured);
      } catch {
        if (!cancelled) setMcpFailed(true);
      } finally {
        if (!cancelled) setMcpMeasuring(false);
      }
    };
    // 手输目录时等停下来再读
    const timer = window.setTimeout(() => void load(), 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [canManage, mcpCandidates, mcpCwd, mcpOpen, provider]);

  return (
    <Disclosure
      className="local-launch-mcp"
      onToggle={(event) => setMcpOpen(event.currentTarget.open)}
      summary={
        <>
          <Icon name="plug" size={16} />
          <span>{t("本机 MCP")}</span>
          <span className="launch-mcp-state">
            {disabled.length ? t("已关闭 {0} 个", { 0: disabled.length }) : t("全部加载")}
          </span>
        </>
      }
    >
      <McpChecklist
        data={mcpData}
        failed={mcpFailed}
        disabled={new Set(disabled)}
        measuring={mcpMeasuring}
        busy={busy}
        onToggle={(name) =>
          onChange(
            disabled.includes(name)
              ? disabled.filter((item) => item !== name)
              : [...disabled, name],
          )
        }
      />
      {mcpFailed && <p className="agent-mcp-hint">{t("没能读取 MCP 列表。")}</p>}
    </Disclosure>
  );
}

function DraftFields({
  draft,
  preview,
  local,
  provider,
  profileState,
  claudeLogin,
  loginActiveForDraft,
  onStartClaudeLogin,
  onOpenTerminalLogin,
  edit,
  updateModelRequest,
  waitForRefresh,
  showIdentity,
  rejoin,
  problem,
  loginProblem,
  invalidName,
  cwd,
  busy,
}: {
  draft: Draft;
  preview: ReturnType<typeof modelContext>;
  local: LocalAgentsState;
  provider: LocalAgentProvider;
  profileState: ReturnType<typeof useProfiles>;
  claudeLogin: ClaudeOfficialLoginController;
  loginActiveForDraft: boolean;
  onStartClaudeLogin: (profileId: string) => void;
  onOpenTerminalLogin: (profileId: string) => void;
  edit: (patch: Partial<Draft>) => void;
  updateModelRequest: UpdateModelRequest;
  waitForRefresh: boolean;
  showIdentity: boolean;
  rejoin: boolean;
  problem: string | undefined;
  loginProblem: boolean;
  invalidName: boolean;
  cwd: string;
  busy: boolean;
}) {
  const id = useId();
  const { profiles, loading, error, reload } = profileState;
  const remoteDevice = local.mode === "device";
  const writableOnly = !supportsReadOnlyAccess(provider);
  const choices = agentAccessOptions.filter((item) => !writableOnly || item.id !== "read-only");
  const access = draft.access;
  const workingDir = !access || access === "read-only" ? undefined : cwd.trim() || undefined;
  const { scope, origin, roomId, previewName } = preview;
  const profileId = profiles?.hiveDefault ? draft.profileId : undefined;
  const currentNeedsLogin = Boolean(
    profiles?.hiveDefault && needsClaudeLogin(profiles, draft.profileId),
  );
  const canBrowserLogin = typeof local.startRuntimeLogin === "function";
  const canTerminalLogin = typeof local.openRuntimeLogin === "function";
  const showInlineLoginCard =
    provider === "claude" &&
    (loginActiveForDraft || (currentNeedsLogin && (remoteDevice || canBrowserLogin)));
  return (
    <div className="launch-editor">
      <div className="launch-fields">
        <label className="launch-field">
          <span>{t("名称")}</span>
          <Input
            value={draft.name}
            aria-label={t("Agent 名称")}
            readOnly={rejoin}
            onChange={(event) => edit({ name: event.target.value, manualName: true })}
            maxLength={32}
            required
            invalid={invalidName}
            aria-describedby={invalidName ? id + "-problem" : undefined}
          />
        </label>
        <div className="launch-field launch-access" role="group" aria-labelledby={id}>
          <span className="launch-access-heading">
            <span id={id}>{t("权限")}</span>
            <DocsLink to="permissions">{t("说明")}</DocsLink>
          </span>
          <Select<AgentAccessMode | "">
            aria-labelledby={id}
            value={access}
            placeholder={t("请选择权限")}
            aria-describedby={!access && !invalidName ? id + "-problem" : undefined}
            menuMinWidth={328}
            options={choices.map((item) => ({
              value: item.id,
              label: item.label,
              description: workspaceLacksSandbox(provider, item.id, local.hostPlatform)
                ? noSandboxNote()
                : writableOnly
                  ? accessDescription(item, true)
                  : item.summary,
            }))}
            onChange={(access) => edit({ access })}
          />
        </div>
        {/* 等待配置时就排好这一行，避免数据返回后把正在编辑的身份推到底栏下面。 */}
        {(loading || profiles?.hiveDefault) && (
          <ProfilePicker
            google={isGoogleAgent(provider)}
            data={profiles}
            value={draft.profileId}
            disabled={loading || claudeLogin.busy}
            remoteDevice={remoteDevice}
            onChange={(profileId) => {
              if (profiles && needsClaudeLogin(profiles, profileId)) {
                onStartClaudeLogin(profileId);
                return;
              }
              if (claudeLogin.active) claudeLogin.cancel();
              edit({ profileId, model: "", effort: "", modelReset: false });
            }}
          />
        )}
        {isGoogleAgent(provider) && (loading || profiles?.hiveDefault) && (
          <HiveToolsPicker
            value={draft.hiveTools ?? "full"}
            disabled={loading}
            onChange={(hiveTools) => edit({ hiveTools })}
          />
        )}
        <LaunchModels
          scope={scope}
          origin={origin}
          roomId={roomId}
          updateModelRequest={updateModelRequest}
          waitForRefresh={waitForRefresh}
          disabled={busy || loading || !!error || preview.waitingForDirectory}
          cwd={workingDir}
          draft={draft}
          provider={provider}
          local={local}
          {...(profileId ? { profileId } : {})}
          onChange={(model, effort, carriedEffort) =>
            edit({
              model,
              effort,
              carriedEffort,
              modelOrigin: origin,
              modelReset: false,
            })
          }
        />
      </div>
      {previewName && (
        <small className="agent-mcp-hint">
          {t("按「{0}」预览模型。其他房间的默认模型可能不同。", { 0: previewName })}
        </small>
      )}
      {loginActiveForDraft ? (
        <ClaudeOfficialLoginStatus
          login={claudeLogin}
          canOpenTerminal={canTerminalLogin && !remoteDevice}
          hostLabel={local.hostLabel}
        />
      ) : (
        provider === "claude" &&
        currentNeedsLogin &&
        (remoteDevice ? (
          <div className="claude-login-status warn" role="alert">
            <div className="claude-login-status-text">
              <Icon name="info" size={16} />
              <span>
                {t("请在 {0} 上登录官方订阅，因为登录页只会在那台电脑上打开。", {
                  0: local.hostLabel ?? t("运行 Hive 的电脑"),
                })}
              </span>
            </div>
            <div className="claude-login-status-actions">
              <Button size="sm" variant="ghost" onClick={reload}>
                {t("检查登录状态")}
              </Button>
            </div>
          </div>
        ) : canBrowserLogin ? (
          <div className="claude-login-status warn" role="alert">
            <div className="claude-login-status-text">
              <Icon name="alert" size={16} />
              <span>{t("官方订阅还没登录，登录完成后即可启动。")}</span>
            </div>
            <div className="claude-login-status-actions">
              <Button
                size="sm"
                variant="primary"
                onClick={() => onStartClaudeLogin(draft.profileId)}
              >
                {t("立即登录")}
              </Button>
              {canTerminalLogin && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onOpenTerminalLogin(draft.profileId)}
                >
                  {t("在终端登录")}
                </Button>
              )}
            </div>
          </div>
        ) : null)
      )}
      {problem && !(loginProblem && showInlineLoginCard) && (
        <p
          id={id + "-problem"}
          className={!access && !invalidName ? "openclaw-access-note" : "local-agent-error"}
          role={!access && !invalidName ? "note" : "alert"}
        >
          {problem}
        </p>
      )}
      <div className="launch-details">
        {access && access !== "read-only" && (
          <div className="local-launch-cwd">
            <span>{t("工作目录")}</span>
            <FolderField
              label={t("工作目录")}
              value={cwd}
              onChange={(cwd) => edit({ cwd })}
              load={local.directories}
              native={local.mode !== "device"}
              emptyText={t("还没选文件夹")}
              placeholder={t("例如 ~/project")}
            />
          </div>
        )}
        {showIdentity && (
          <AgentIdentityField
            value={draft.identity}
            onChange={(identity) => edit({ identity })}
            hint={t("选填，仅本房间")}
            readOnly={busy}
          />
        )}
      </div>
      <RuntimeAccessNote provider={provider} access={access || undefined} />
      {access === "full" && (
        <p className="local-launch-warning" role="note">
          {t(
            "完全访问没有任何沙箱：Agent 可以执行你这个系统用户能做的一切，包括读写任意文件、运行命令和联网。",
          )}
        </p>
      )}
      {access && workspaceLacksSandbox(provider, access, local.hostPlatform) && (
        <p className="local-launch-warning" role="note">
          {noSandboxNote()}
        </p>
      )}
      {(provider === "claude" || provider === "codex") && (
        <LaunchMcp
          local={local}
          provider={provider}
          cwd={workingDir}
          disabled={draft.mcpDisabled}
          onChange={(mcpDisabled) => edit({ mcpDisabled })}
          busy={busy}
        />
      )}
    </div>
  );
}

// 自动取名常常只差末尾数字，省略中间部分，窄屏上也能分清同名前缀的成员。
function LaunchName({ name }: { name: string }) {
  const letters = Array.from(name);
  if (letters.length <= 8) return <strong>{name}</strong>;
  return (
    <Tooltip content={name}>
      <strong className="launch-name">
        <span>{letters.slice(0, -4).join("")}</span>
        {letters.slice(-4).join("")}
      </strong>
    </Tooltip>
  );
}

function DeviceLaunchLabel({ host }: { host: string }) {
  const [before, after] = t("在 {0} 上启动").split("{0}");
  return (
    <span className="launch-device-label">
      {before}
      <Tooltip content={host} overflowOnly>
        <bdi>{host}</bdi>
      </Tooltip>
      {after}
    </span>
  );
}

function LaunchResult({ agent, rooms }: { agent: LocalAgent; rooms: RoomSummary[] | undefined }) {
  const running = agent.status === "running";
  const crashed = agent.status === "crashed";
  const stopped = agent.status === "stopped";
  return (
    <div className={`local-launch-result ${agent.status}`} role="status">
      <span className="launch-symbol">
        <Icon
          name={running ? "check" : crashed ? "alert" : stopped ? "minus" : "clock"}
          size={16}
        />
      </span>
      <LaunchName name={agent.name} />
      <span className="launch-state">
        {waitingForRoom(agent, rooms)
          ? t("等待加入房间")
          : running
            ? t("已上线")
            : crashed
              ? t("启动失败")
              : stopped
                ? t("已停止")
                : t("正在启动")}
      </span>
      {crashed && agent.lastError && <p className="local-agent-error">{agent.lastError}</p>}
    </div>
  );
}

function DraftSummary({
  draft,
  supportsEffort,
  profiles,
  failed,
  invalid,
  pending,
  progress,
}: {
  draft: Draft;
  supportsEffort: boolean;
  profiles: RuntimeProfiles | undefined;
  failed: boolean;
  invalid: boolean;
  pending: boolean;
  progress: number | undefined;
}) {
  const profile = profiles?.hiveDefault ? profileLabel(profiles, draft.profileId) : undefined;
  const name = draft.name.trim() || t("未命名");
  const model = launchModelLabel(draft.model);
  const effort = draft.effort ? effortLabel(draft.effort) : t("跟随 CLI");
  const access =
    agentAccessOptions.find((item) => item.id === draft.access)?.label ?? t("请选择权限");
  const created = progress !== undefined && progress > 0;
  let state: string | undefined;
  if (progress !== undefined) {
    state = created ? t("已创建") : progress === 0 ? t("启动中") : t("待启动");
  } else if (failed) state = t("接入失败");
  else if (invalid) state = t("待修改");
  else if (pending) state = t("待启动");
  const icon = failed || invalid ? "alert" : created ? "check" : state ? "clock" : "user";
  return (
    <>
      <span className="launch-symbol">
        <Icon name={icon} size={16} />
      </span>
      <LaunchName name={name} />
      <span className={state ? "launch-state" : "launch-state launch-source"}>
        {state ?? profile ?? model}
      </span>
      <span className="launch-comparison">
        {profile && (
          <Tooltip content={profile} overflowOnly>
            <span>{profile}</span>
          </Tooltip>
        )}
        <span className="launch-model-summary">
          <Tooltip content={model} overflowOnly>
            <span>{model}</span>
          </Tooltip>
          {supportsEffort && (
            <Tooltip content={effort} overflowOnly>
              <small>{effort}</small>
            </Tooltip>
          )}
        </span>
        <span className={"launch-access-" + draft.access}>{access}</span>
      </span>
    </>
  );
}

type LaunchProps = {
  rooms?: RoomSummary[] | undefined;
  memory?: RefObject<LaunchMemory | null>;
  onBusy?: (value: boolean) => void;
  onAccessChange?: (value: AgentAccessMode) => void;
  /**
   * 「在本机启动」放到哪：接入向导把它放进底栏，和第一步的「下一步」同一个位置（按钮用 form 属性
   * 关联表单，回车照样提交）；不给就在表单最后占满一行
   */
  submitSlot?: HTMLElement | null;
  rejoin?: { participantId: string; name: string; cwd: string | null; identity: string };
  onNameChange?: (name: string) => void;
  identity?: {
    roomId: string;
    ownerName: string;
    value: string;
    onChange: (value: string) => void;
  };
  /** 这次接入的 Agent 用的模型（写进它自己的模型设置）；不给就跟着运行时的默认模型 */
  model?: string;
  /** 房间里已有的成员名（小写）：一次接入多个时给后面几个自增取名用 */
  takenNames?: ReadonlySet<string>;
  /** 已经在本机启动：弹窗据此显示「完成」 */
  onLaunched?: () => void;
  local: LocalAgentsState;
  provider: LocalAgentProvider;
  access: "read-only" | "workspace" | "full";
  defaultName: string;
  providerLabel: string;
  /** 命令区块，折叠在"或复制命令"里 */
  children: ReactNode;
};
export function LocalLaunch(props: LaunchProps) {
  return <LaunchForm key={props.provider} {...props} />;
}

// 返回后，前面成员上线、配置加载完毕都可能让提示下移。只滚列表，不抢步骤标题的焦点。
function keepErrorVisible(
  list: HTMLElement,
  row: HTMLElement,
  recheck: RefObject<(() => void) | null>,
) {
  const target = row.querySelector('[role="alert"]');
  if (!target) return;
  let position = list.scrollTop;
  const reveal = () => {
    // 滚动条可能已经拖动，但 scroll 事件还没送到。
    if (list.scrollTop !== position) return stop();
    const viewport = list.getBoundingClientRect();
    const { top, bottom } = target.getBoundingClientRect();
    if (top < viewport.top) list.scrollTop += top - viewport.top;
    else if (bottom > viewport.bottom)
      list.scrollTop += Math.min(top - viewport.top, bottom - viewport.bottom + 12);
    position = list.scrollTop;
  };
  recheck.current = reveal;
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
  observer?.observe(list);
  for (const child of list.children) observer?.observe(child);

  // 用户接手后不再跟随。上面写 scrollTop 产生的滚动事件不算用户操作。
  const controller = new AbortController();
  const stop = () => {
    recheck.current = null;
    observer?.disconnect();
    controller.abort();
  };
  const options = { signal: controller.signal, passive: true, capture: true };
  for (const type of ["pointerdown", "wheel", "keydown", "focusin", "input"])
    list.addEventListener(type, stop, options);
  list.addEventListener(
    "scroll",
    () => {
      if (list.scrollTop !== position) stop();
    },
    options,
  );
  return stop;
}

function LaunchForm({
  rooms,
  memory,
  onBusy,
  onAccessChange,
  local,
  provider,
  access,
  defaultName,
  onNameChange,
  identity,
  takenNames,
  providerLabel,
  children,
  onLaunched,
  rejoin,
  model,
  submitSlot,
}: LaunchProps) {
  const formId = useId();
  const [rows, setRows] = useState<Draft[]>(() => {
    const saved = memory?.current;
    if (saved?.drafts.length)
      return saved.drafts.map((row, i) =>
        i || saved.model === (model ?? "") ? row : { ...row, model: model ?? "", effort: "" },
      );
    return [
      {
        id: 1,
        name: defaultName,
        manualName: !!rejoin,
        // 不支持只读时，不能把上一次的权限当成本次授权。
        access: supportsReadOnlyAccess(provider) ? access : "",
        cwd: rejoin?.cwd ?? undefined,
        identity: identity?.value ?? "",
        profileId: isGoogleAgent(provider) ? "cli" : "default",
        model: model ?? "",
        effort: "",
        modelEdit: 0,
        mcpDisabled: [],
        open: true,
      },
    ];
  });
  const [launched, setLaunched] = useState<LocalAgent[]>(() => memory?.current?.launched ?? []);
  const checks = useRef<LaunchMemory["checks"]>(
    memory?.current?.checks ?? { sequence: 0, lastConflict: 0, invalidated: new Map() },
  );
  const [creating, setCreating] = useState<number>();
  const submitting = creating !== undefined;
  const active = rows.find((row) => row.open)?.id;
  const lastActive = useRef(memory?.current?.lastActive);
  const [error, setError] = useState<LaunchMemory["error"]>(() => {
    const saved = memory?.current;
    // 在第一步改选 Bee 模型也算编辑了第一行。
    return saved?.model === (model ?? "") ? saved.error : undefined;
  });
  const [removed, setRemoved] = useState<{ row: Draft; at: number }>();
  const [defaultDir, setDefaultDir] = useState("");
  const profileState = useProfiles(provider, local);
  const {
    profiles,
    error: profileError,
    loading: profileLoading,
    reload,
    setProfiles,
  } = profileState;
  const [loginDraft, setLoginDraft] = useState<{ draftId: number; profileId: string }>();
  const loginDraftRef = useRef(loginDraft);
  loginDraftRef.current = loginDraft;
  const cwdOf = (d: Draft) => d.cwd ?? defaultDir;
  const previewOf = (d: Draft) =>
    modelContext(provider, d, profiles, cwdOf(d), rooms, identity?.roomId);
  // 目录、权限和跟随的默认配置都可能换掉模型来源。折叠行和恢复的草稿也须在提交前同步检查。
  const checkModel = (d: Draft): Draft => {
    if (profileLoading || profileError) return d;
    if (d.access !== "read-only" && d.cwd === undefined && !defaultDir) return d;
    const { scope, origin } = previewOf(d);
    // 切权限时这一行重选，原请求仍要为同一项目的其他行完成校验。
    const request = d.modelRequest;
    if (
      request &&
      request.origin !== origin &&
      !(request.pending.length && request.scope === scope)
    )
      d = { ...d, modelRequest: undefined };
    if ((d.model || d.effort) && d.modelOrigin && d.modelOrigin !== origin)
      return { ...d, model: "", effort: "", modelReset: true };
    return pendingAfter(rows, scope) ? d : refitDraft(d);
  };
  // 同一项目和配置的列表适用于整批，按各自选的模型校验。用请求顺序挡住迟到的旧结果。
  const updateModelRequest = useCallback<UpdateModelRequest>(
    (id, request, response) => {
      const { scope, origin } = request;
      if (!response) {
        const order = ++checks.current.sequence;
        setRows((rows) => {
          const snapshot = latestSnapshot(rows, request);
          return rows.map((row) => {
            if (row.id !== id) return row;
            const previous = row.modelRequest?.scope === scope ? row.modelRequest.pending : [];
            const pending = [...previous, { ...request, sequence: order }];
            return {
              ...row,
              modelRequest: { scope, origin, menuSequence: order, pending, snapshot },
            };
          });
        });
        return;
      }
      const { data, sequence } = response;
      const { invalidated, lastConflict } = checks.current;
      const key = data.roomWorkspaceUnavailable ? origin : scope;
      if (data.configurationChanged)
        invalidated.set(key, Math.max(invalidated.get(key) ?? 0, sequence));
      setRows((rows) => {
        const source = rows.find((row) => row.id === id)?.modelRequest;
        if (!source?.pending.some((query) => query.result === request.result)) return rows;
        const snapshot = mergePreview(latestSnapshot(rows, request), sequence, data, lastConflict);
        // Codex 的早期请求还可能报告配置失效。即使新列表带有完整档位，也要等同一批
        // 校验结束才能提交此前的选择。跟随 CLI 的行本身不需要等待。
        const complete =
          provider !== "codex" &&
          (!data.error ||
            rows.every(
              (row) => row.modelRequest?.scope !== scope || effortChoices(data, row.model).perModel,
            ));
        const definitive =
          (data.configurationChanged || complete) &&
          sequence === snapshot.sequence &&
          !pendingAfter(rows, scope, sequence);
        const next = rows.map((row) => {
          const current = row.modelRequest;
          if (current?.scope !== scope) return row;
          // 回退目录只能校验自己的选择。即使不共享结果，也要结束这个来源的在途查询。
          const prior = current.snapshot;
          const isolated =
            current.origin !== origin &&
            (snapshot.data.roomWorkspaceUnavailable ||
              (prior?.data.roomWorkspaceUnavailable &&
                (offlinePreview(data) || prior.sequence > sequence)));
          const pending = current.pending.filter(
            (query) =>
              query.result !== request.result &&
              (isolated ||
                !definitive ||
                query.sequence > sequence ||
                (data.roomWorkspaceUnavailable && query.origin !== origin)),
          );
          if (isolated)
            return pending.length === current.pending.length
              ? row
              : { ...row, modelRequest: { ...current, pending } };
          const invalidatedAt = Math.max(
            invalidated.get(scope) ?? 0,
            invalidated.get(current.origin) ?? 0,
          );
          const recheck = effortToRecheck(row, source);
          return {
            ...row,
            // 迟到的失效通知也要清除旧选择，但不要抹掉用户在更新的有效列表上重选的档位。
            effort:
              snapshot.data.configurationChanged || row.modelEdit < invalidatedAt
                ? ""
                : recheck && effortChoices(snapshot.data, "").perModel
                  ? fitEffort(snapshot.data, "", recheck)
                  : row.effort,
            modelRequest: pending.length
              ? { ...current, pending, snapshot }
              : { scope, origin: current.origin, pending, snapshot },
          };
        });
        if (pendingAfter(next, scope)) return next;
        return next.map((row) => (row.modelRequest?.scope === scope ? refitDraft(row) : row));
      });
    },
    [provider],
  );
  const claudeLogin = useClaudeOfficialLogin({
    api: local,
    onProfilesUpdate: setProfiles,
    onLoggedIn: (targetProfileId) => {
      const pending = loginDraftRef.current;
      setLoginDraft(undefined);
      const profileId = targetProfileId ?? pending?.profileId;
      if (!pending || !profileId) return;
      setRows((current) =>
        current.map((d) =>
          d.id === pending.draftId
            ? { ...d, profileId, model: "", effort: "", modelReset: false }
            : d,
        ),
      );
    },
  });
  const drafts = rows.map(checkModel);
  const form = useRef<HTMLFormElement>(null);
  const nextId = useRef(Math.max(0, ...drafts.map((d) => d.id)) + 1);
  const focusRow = useRef<number | null>(null);
  const revealError = useRef<(() => void) | null>(null);
  const { directories, canManage } = local;
  const needsDir = drafts.some((d) => d.access && d.access !== "read-only" && d.cwd === undefined);
  useEffect(() => {
    if (!needsDir) return;
    let cancelled = false;
    directories().then(
      (listing) => {
        if (!cancelled) setDefaultDir(listing.defaults.launch);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [directories, needsDir]);
  // 向导返回上一步再回来，保留整批草稿。已提交的行不再进入下次提交。
  useLayoutEffect(() => {
    if (memory)
      memory.current = drafts.length
        ? {
            drafts: drafts.map(refreshOnOpen),
            checks: checks.current,
            lastActive: active ?? lastActive.current,
            launched,
            model: model ?? "",
            error,
          }
        : null;
    const id = focusRow.current;
    if (id === null) return;
    focusRow.current = null;
    const row = form.current?.querySelector<HTMLElement>('[data-draft="' + id + '"]');
    if (!row) return;
    const input = row.querySelector<HTMLInputElement>("input");
    input?.focus({ preventScroll: true });
    input?.select();
    const scroll = row.closest<HTMLElement>(".local-launch");
    if (scroll) {
      const viewport = scroll.getBoundingClientRect();
      const { top } = row.getBoundingClientRect();
      const bottom = input?.getBoundingClientRect().bottom ?? top;
      // 露出名称输入框即可。窄屏上不要把前面的名单和添加入口整个滚走。
      if (top < viewport.top) scroll.scrollTop += top - viewport.top;
      else if (bottom > viewport.bottom)
        scroll.scrollTop += Math.min(top - viewport.top, bottom - viewport.bottom + 16);
    }
  }, [drafts, active, model, memory, launched, error]);
  useLayoutEffect(() => {
    if (!error || active !== error.id) return;
    const row = form.current?.querySelector<HTMLElement>('[data-draft="' + error.id + '"]');
    const list = row?.closest<HTMLElement>(".local-launch");
    if (list && row) return keepErrorVisible(list, row, revealError);
  }, [error, active]);
  // 成员状态和配置刷新时立即校正，尺寸观察回调在后台窗口可能延迟。
  useLayoutEffect(() => {
    revealError.current?.();
  }, [error, active, local.agents, profiles, profileError]);
  useEffect(() => {
    setRows((current) =>
      current.length === 1 && !current[0]!.manualName && current[0]!.name !== defaultName
        ? [{ ...current[0]!, name: defaultName }]
        : current,
    );
  }, [defaultName]);
  const info = providerInfo(local, provider);
  const beeProblem = builtinBeeProblem(info);
  const launchedAgents = launched.map(
    (created) => local.agents.find((agent) => agent.id === created.id) ?? created,
  );
  const full = launched.length + drafts.length >= MAX_BATCH;
  const syncFirst = (draft: Draft) => {
    onNameChange?.(draft.name);
    identity?.onChange(draft.identity);
    if (draft.access) onAccessChange?.(draft.access);
  };
  const edit = (row: Draft, patch: Partial<Draft>) => {
    if (error?.id === row.id) setError(undefined);
    if (patch.effort !== undefined) patch = { ...patch, modelEdit: ++checks.current.sequence };
    setRows((current) =>
      current.map((d) => (d.id === row.id ? checkModel({ ...checkModel(d), ...patch }) : d)),
    );
    if (row.id !== drafts[0]?.id) return;
    if (patch.name !== undefined) onNameChange?.(patch.name);
    if (patch.identity !== undefined) identity?.onChange(patch.identity);
    if (patch.access) onAccessChange?.(patch.access);
  };
  // 只展开一位，再点当前成员可对照整批配置。切换不清除草稿或上次的错误。
  const toggleRow = (id: number) => {
    lastActive.current = id;
    const list = form.current?.closest(".local-launch");
    if (list) list.scrollTop = 0;
    setRows((rows) => rows.map((row) => ({ ...row, open: row.id === id && !row.open })));
  };
  const add = () => {
    const previous = drafts.at(-1);
    if (!previous || full || submitting) return;
    const first = drafts[0]!.name.trim() || defaultName;
    const used = new Set([
      ...(takenNames ?? []),
      ...drafts.map((d) => d.name.trim().toLocaleLowerCase()),
      ...launched.map((d) => d.name.toLocaleLowerCase()),
    ]);
    const name = agentBatchNames(first, 2, used)[1] ?? "";
    const added = {
      ...refreshOnOpen(previous),
      id: nextId.current++,
      name,
      manualName: true,
      open: true,
      modelReset: false,
    };
    focusRow.current = added.id;
    setRemoved(undefined);
    setRows([...drafts.map((d) => ({ ...d, manualName: true, open: false })), added]);
  };
  const remove = (row: Draft, at: number) => {
    const remaining = drafts.filter((d) => d.id !== row.id);
    if (!remaining.length) return;
    if (loginDraftRef.current?.draftId === row.id) {
      setLoginDraft(undefined);
      claudeLogin.cancel();
    }
    const next = remaining[Math.min(at, remaining.length - 1)]!;
    focusRow.current = next.id;
    if (!at) syncFirst(next);
    const request = row.modelRequest;
    if (request?.pending.length) {
      const choices = new Map<number, UndoEffort>();
      for (const other of remaining) {
        if (other.modelRequest?.scope !== request.scope || other.model.trim()) continue;
        const effort = other.effort || effortToRecheck(other, request);
        if (effort) choices.set(other.id, { edit: other.modelEdit, effort });
      }
      const undoEfforts = { through: checks.current.sequence, choices };
      row = { ...row, modelRequest: { ...request, undoEfforts } };
    }
    setRemoved({ row: refreshOnOpen(row), at });
    if (error?.id === row.id) setError(undefined);
    setRows(remaining.map((d) => ({ ...d, open: d.id === next.id })));
  };
  const undo = () => {
    if (!removed) return;
    const rows = drafts.map((d) => ({ ...d, open: false }));
    const old = removed.row.modelRequest;
    const latest = old && latestSnapshot(rows, old);
    // 即使移除期间已经返回，恢复后也要接收原请求。其他行的请求可能仍在等待或只读到了模型名。
    const modelRequest =
      old && latest && latest.sequence >= (old.snapshot?.sequence ?? 0)
        ? { ...old, snapshot: latest, refreshOnOpen: false }
        : old;
    rows.splice(removed.at, 0, {
      ...removed.row,
      modelRequest,
      open: true,
      effort:
        modelRequest?.snapshot?.data.configurationChanged ||
        (old &&
          removed.row.modelEdit <
            Math.max(
              checks.current.invalidated.get(old.scope) ?? 0,
              checks.current.invalidated.get(old.origin) ?? 0,
            ))
          ? ""
          : removed.row.effort,
    });
    if (!removed.at) syncFirst(removed.row);
    focusRow.current = removed.row.id;
    setRemoved(undefined);
    setRows(rows);
  };
  const nameProblems = drafts.map((d) => {
    const key = d.name.trim().toLocaleLowerCase();
    if (rejoin && takenNames?.has(key))
      return t("名称 {0} 已被占用，请关闭表单并刷新成员列表。", { 0: rejoin.name });
    const invalid = agentNameProblem(d.name, takenNames);
    if (invalid) return invalid;
    if (drafts.some((other) => other.id !== d.id && other.name.trim().toLocaleLowerCase() === key))
      return t("这批 Agent 中有重名，请换个名称。");
    return undefined;
  });
  const loginRequiredText = t("请先在设置 → Agent 运行时 → Claude Code → 接入，登录官方订阅。");
  const problems = drafts.map((d, i) => {
    if (nameProblems[i]) return nameProblems[i];
    if (!d.access) return t("这个运行时不支持只读限制，请明确选择权限。");
    if (d.access !== "read-only" && !cwdOf(d).trim()) return t("请选择工作目录。");
    if (d.model.trim().length > 200) return t("模型 ID 不能超过 200 个字符。");
    const id = d.profileId === "default" ? profiles?.hiveDefault : d.profileId;
    if (
      !profileLoading &&
      !profiles?.hiveDefault &&
      ((id && id !== "cli") || d.hiveTools === "compact")
    )
      return t("配置已失效");
    if (profiles?.hiveDefault && needsClaudeLogin(profiles, d.profileId)) return loginRequiredText;
    if (
      id &&
      id !== "cli" &&
      id !== "official" &&
      profiles &&
      !profiles.profiles.some((p) => p.id === id)
    )
      return t("配置已失效");
    return undefined;
  });
  const disabledReason =
    problems.find(Boolean) ??
    profileError ??
    (profileLoading ? t("加载中…") : undefined) ??
    (drafts.some(
      ({ modelRequest }) =>
        modelRequest?.pending.length &&
        drafts.some(
          (other) =>
            previewOf(other).scope === modelRequest.scope &&
            (other.effort || effortToRecheck(other, modelRequest)),
        ),
    )
      ? t("正在读取模型列表…")
      : undefined) ??
    (!canManage
      ? t("需要房主管理权限。")
      : info && (!info.installed || info.tooOld)
        ? t("请先安装或升级运行时。")
        : undefined);
  const submit = async () => {
    if (submitting || disabledReason || !drafts.length) return;
    setCreating(0);
    onBusy?.(true);
    setRemoved(undefined);
    setError(undefined);
    const created: LocalAgent[] = [];
    let changedProject: string | undefined;
    try {
      for (const row of drafts) {
        if (!row.access) throw new Error(t("请选择权限"));
        const role = row.identity.trim();
        const data = row.modelRequest?.snapshot?.data;
        const cli = data?.cliEffort;
        const { roomId: previewRoomId, projectKey } = previewOf(row);
        if (
          checks.current.lastConflict &&
          !row.model.trim() &&
          row.effort &&
          !confirmedDefault(data)
        ) {
          changedProject = projectKey;
          throw new Error(t("模型配置已变更，思考强度已恢复为跟随 CLI。请重新打开模型列表。"));
        }
        const agent = await local.create({
          provider,
          name: row.name.trim(),
          access: row.access,
          ...(rejoin ? { rejoinParticipantId: rejoin.participantId } : {}),
          ...(row.roomScope ? { roomScope: row.roomScope } : {}),
          ...(identity &&
          agentJoinsRoom(row.roomScope, identity.roomId) &&
          role !== (rejoin?.identity ?? "").trim()
            ? {
                roomIdentity: {
                  roomId: identity.roomId,
                  ownerName: identity.ownerName,
                  identity: role,
                },
              }
            : {}),
          ...(row.access === "read-only" ? {} : { cwd: cwdOf(row).trim() }),
          ...(row.model.trim() ? { model: row.model.trim() } : {}),
          ...(row.effort ? { effort: row.effort } : {}),
          ...(provider === "codex" && !row.model.trim() && row.effort && cli?.fallback === "model"
            ? {
                expectedDefaultModel: cli.defaultModel ?? null,
                ...(previewRoomId && { previewRoomId }),
              }
            : {}),
          ...(profiles?.hiveDefault ? { profileId: row.profileId } : {}),
          ...(isGoogleAgent(provider) && profiles?.hiveDefault
            ? { hiveTools: row.hiveTools ?? "full" }
            : {}),
          ...(row.mcpDisabled.length ? { mcpDisabled: row.mcpDisabled } : {}),
        });
        created.push(agent);
        if (created.length < drafts.length) setCreating(created.length);
      }
    } catch (reason) {
      const failed = drafts[created.length]!;
      if (reason instanceof LocalApiError && reason.code === "LOCAL_AGENT_MODEL_CHANGED") {
        changedProject = previewOf(failed).projectKey;
        checks.current.lastConflict = ++checks.current.sequence;
      }
      setError({
        id: failed.id,
        message: reason instanceof Error ? reason.message : String(reason),
      });
      focusRow.current = failed.id;
      if (created.length) syncFirst(failed);
    } finally {
      setLaunched((old) => [...old, ...created]);
      setRows(
        drafts.slice(created.length).map((d, i) => {
          // 保留其他来源已确认的预览。明确指定的模型和档位不依赖默认模型。
          if (
            changedProject !== undefined &&
            (previewOf(d).projectKey === changedProject ||
              !confirmedDefault(d.modelRequest?.snapshot?.data))
          )
            d = { ...d, modelRequest: undefined, effort: d.model.trim() ? d.effort : "" };
          return { ...d, manualName: true, open: i === 0 };
        }),
      );
      setCreating(undefined);
      onBusy?.(false);
    }
    if (created.length === drafts.length) onLaunched?.();
  };
  const submitButton = (
    <Tooltip content={disabledReason}>
      <Button
        type="submit"
        form={formId}
        variant="primary"
        block={!submitSlot}
        disabled={submitting || !!disabledReason}
      >
        {submitting ? (
          <>
            {t("正在启动…")}
            {drafts.length > 1 && ` ${creating + 1}/${drafts.length}`}
          </>
        ) : rejoin ? (
          t("确认重新接入")
        ) : error || launched.length > 0 ? (
          <>
            <Icon name="refresh" size={15} />
            {drafts.length === 1 ? t("重试") : t("重试剩余 {0} 个", { 0: drafts.length })}
          </>
        ) : (
          <>
            {local.mode === "device" ? (
              <DeviceLaunchLabel host={local.hostLabel ?? t("Server 所在电脑")} />
            ) : (
              t("在本机启动")
            )}
            {drafts.length > 1 ? " ×" + drafts.length : ""}
          </>
        )}
      </Button>
    </Tooltip>
  );
  const addButton =
    !rejoin && drafts.length > 0 ? (
      <Tooltip
        content={
          full
            ? t("一次最多接入 {0} 个 Agent", { 0: MAX_BATCH })
            : t("沿用上一项的设置，可单独修改。")
        }
      >
        <Button className="launch-add" disabled={full || submitting} onClick={add}>
          <Icon name="plus" size={16} />
          {t("添加同类 Agent")}
        </Button>
      </Tooltip>
    ) : null;
  const results = launchedAgents.length > 0 && (
    <div className="local-launch-results">
      {launchedAgents.map((agent) => (
        <LaunchResult rooms={rooms} agent={agent} key={agent.id} />
      ))}
    </div>
  );
  if (!drafts.length) {
    return (
      <div className="local-launch launch-complete">
        {results}
        {launchedAgents.some((agent) => agent.status === "running") && (
          <p className="launch-followup">{t("在消息里 @ 成员，开始协作。")}</p>
        )}
        {launchedAgents.some((agent) => agent.status === "starting") && (
          <p className="launch-followup">{t("首次启动可能需要十几秒。")}</p>
        )}
      </div>
    );
  }
  const total = launched.length + drafts.length;
  const layout = rejoin
    ? "launch-rejoin"
    : total === 1
      ? "launch-single"
      : active === undefined
        ? "launch-overview"
        : "launch-batch";
  return (
    <div className={`local-launch ${layout}`}>
      {!rejoin && (
        <div className="launch-roster">
          <div className="launch-roster-inner">
            <div className="launch-roster-title">
              <span className="launch-roster-label">{t("本批成员")}</span>
              <span className="launch-count">
                {total}/{MAX_BATCH}
              </span>
              {drafts.length > 1 && (
                <Button
                  className="launch-compare"
                  variant="link"
                  disabled={submitting}
                  onClick={() =>
                    toggleRow(
                      active ??
                        drafts.find((row) => row.id === lastActive.current)?.id ??
                        drafts[0]!.id,
                    )
                  }
                >
                  {active === undefined ? t("编辑") : t("对比")}
                </Button>
              )}
            </div>
            {results}
            {active === undefined && (
              <div className="launch-comparison-head" aria-hidden="true">
                <span>{t("名称")}</span>
                <span className="launch-comparison">
                  {profiles?.hiveDefault && (
                    <span>{isGoogleAgent(provider) ? t("认证方式") : t("使用配置")}</span>
                  )}
                  <span>{supportsReasoningEffort(provider) ? t("模型与思考强度") : t("模型")}</span>
                  <span>{t("权限")}</span>
                </span>
              </div>
            )}
            {total > 1 &&
              drafts.map((draft, i) => {
                const failed = error?.id === draft.id;
                const invalid = !!problems[i];
                const name = draft.name.trim() || t("未命名");
                return (
                  <div
                    key={draft.id}
                    className={
                      "launch-entry" +
                      (draft.open ? " selected" : "") +
                      (failed || invalid ? " attention" : "")
                    }
                  >
                    <Pressable
                      className="launch-row-heading"
                      aria-pressed={draft.open}
                      aria-expanded={draft.open}
                      aria-controls={formId + "-" + draft.id}
                      disabled={submitting}
                      onClick={() => toggleRow(draft.id)}
                    >
                      <DraftSummary
                        draft={draft}
                        supportsEffort={supportsReasoningEffort(provider)}
                        profiles={profiles}
                        failed={failed}
                        invalid={invalid}
                        pending={!!launched.length || !!error}
                        progress={creating === undefined ? undefined : creating - i}
                      />
                    </Pressable>
                    {drafts.length > 1 && (
                      <IconButton
                        label={t("移除 {0}", { 0: name })}
                        className="launch-remove"
                        disabled={submitting}
                        size="sm"
                        onClick={() => remove(draft, i)}
                      >
                        <Icon name="trash" size={15} />
                      </IconButton>
                    )}
                  </div>
                );
              })}
            {addButton}
          </div>
        </div>
      )}
      <form
        id={formId}
        ref={form}
        className="local-launch-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {profileError && <ProfileError message={profileError} reload={reload} />}
        {removed && (
          <div className="launch-removed" role="status">
            <span>{t("已移除 {0}", { 0: removed.row.name })}</span>
            <Button variant="link" onClick={undo}>
              {t("撤销")}
            </Button>
          </div>
        )}
        <fieldset disabled={submitting} className="launch-list">
          {drafts.map((draft, i) => (
            <div
              id={formId + "-" + draft.id}
              data-draft={draft.id}
              className="launch-row"
              key={draft.id}
              hidden={!draft.open}
            >
              {error?.id === draft.id && (
                <p className="launch-failure" role="alert">
                  <Icon name="alert" size={16} />
                  <span>{error.message}</span>
                </p>
              )}
              <DraftFields
                draft={draft}
                preview={previewOf(draft)}
                updateModelRequest={updateModelRequest}
                waitForRefresh={
                  // 移除期间同源行又请求了列表，等刷新结束或移除刷新行后再补档。
                  !!draft.modelRequest?.undoEfforts &&
                  pendingAfter(
                    drafts,
                    draft.modelRequest.scope,
                    draft.modelRequest.undoEfforts.through,
                  )
                }
                local={local}
                provider={provider}
                profileState={profileState}
                claudeLogin={claudeLogin}
                loginActiveForDraft={claudeLogin.active && loginDraft?.draftId === draft.id}
                onStartClaudeLogin={(nextProfileId) => {
                  setLoginDraft({ draftId: draft.id, profileId: nextProfileId });
                  void claudeLogin.start(nextProfileId);
                }}
                onOpenTerminalLogin={(nextProfileId) => {
                  setLoginDraft({ draftId: draft.id, profileId: nextProfileId });
                  void claudeLogin.openTerminal(nextProfileId);
                }}
                cwd={cwdOf(draft)}
                showIdentity={!!identity && agentJoinsRoom(draft.roomScope, identity.roomId)}
                rejoin={!!rejoin}
                busy={submitting}
                problem={problems[i]}
                loginProblem={problems[i] === loginRequiredText}
                invalidName={!!nameProblems[i]}
                edit={(patch) => edit(draft, patch)}
              />
              {rooms && identity && (
                <AgentRoomPicker
                  rooms={rooms}
                  current={identity.roomId}
                  value={draft.roomScope}
                  onChange={(roomScope) => edit(draft, { roomScope })}
                  disabled={submitting}
                />
              )}
            </div>
          ))}
        </fieldset>
        {beeProblem && <p className="local-agent-error">{beeProblem}</p>}
        {info && !info.installed && !beeProblem && info.error && (
          <p className="local-agent-error">
            {keepFlagsWhole(
              t("找到了 {0}，但运行 {1} 失败：{2}", {
                0: info.path ?? info.command,
                1: "--version",
                2: info.error.trim().split("\n")[0]!,
              }),
            )}
          </p>
        )}
        {info && !info.installed && !beeProblem && !info.error && (
          <p className="local-agent-error">
            {local.mode === "device"
              ? t("{0} 上没有找到", { 0: local.hostLabel ?? t("Server 所在电脑") })
              : t("本机没有找到")}{" "}
            <code>{info.command}</code> {t("命令，请先安装")} {providerLabel} {t("并完成登录。")}
          </p>
        )}
        {info?.installed && info.tooOld && (
          <p className="local-agent-error">{cliTooOldText(providerLabel, info.tooOld)}</p>
        )}
        {!rejoin &&
          children &&
          drafts.length === 1 &&
          !!drafts[0]?.access &&
          drafts[0].roomScope?.mode !== "selected" &&
          !launched.length &&
          !profileLoading &&
          !profileError &&
          drafts[0]?.hiveTools !== "compact" &&
          (!profiles?.hiveDefault ||
            (drafts[0]?.profileId === "default" ? profiles.hiveDefault : drafts[0]?.profileId) ===
              "cli") && (
            <Disclosure className="local-launch-command" summary={t("或复制命令，到其他终端运行")}>
              {children}
            </Disclosure>
          )}
        {!submitSlot && submitButton}
      </form>
      {submitSlot && createPortal(submitButton, submitSlot)}
    </div>
  );
}

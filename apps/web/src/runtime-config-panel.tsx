import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  LocalAgentModelsResponse,
  RuntimeConfig,
  RuntimeConfigField,
  RuntimeConfigFile,
  RuntimeCredentialProvider,
  RuntimeMcpServer,
  RuntimeMcpServerInput,
  RuntimeMcpStatus,
} from "@superhive/protocol";
import { ConfirmPopover } from "./confirm-popover";
import { useReturnFocusOnClose } from "./focus-return";
import { McpHealthMark } from "./mcp-health";
import { t } from "./i18n";
import { LocalApiError, type LocalAgentsState, type RuntimeConfigResult } from "./local-agents";
import {
  CredentialRow,
  isBuiltinRuntime,
  RestartNotice,
  RUNTIME_LABELS,
} from "./runtime-credentials";
import "./styles/runtime-config.css";
import { Button, IconButton } from "./button";
import { Input, TextArea } from "./input";
import { Select } from "./select";
import { SkillsSection, type RuntimeSkillsApi } from "./runtime-skills-panel";
import { ProfilesSection, type RuntimeProfilesApi } from "./runtime-profiles";
import {
  effortChoices,
  effortLabel,
  ModelListHint,
  ModelPicker,
  preserveModelEfforts,
} from "./model-picker";
import { optionLabel } from "./bee-providers";
import { BeeSetup } from "./bee-setup";
import { Pressable } from "./pressable";
import { Icon } from "./app-icons";
import { Tooltip } from "./tooltip";
import { SaveStatus, type AutoSaveState } from "./auto-save";
import { ConfigSection, RuntimeLoading } from "./runtime-ui";
import { runtimeWrites } from "./runtime-config-writes";

/**
 * Agent CLI 的配置详情（设置 → Agent 运行时 → 某个 CLI 的「配置」，只给 Server 所在电脑上的本机房主）：
 * 分接入、行为、MCP、技能、提示词、高级六组，读写的都是这个 CLI 自己的全局配置，终端里的 CLI 也一起变
 * （详情页顶上写明一次，不再每次保存都确认）。
 * 选项类的设置改了就存；密钥默认打码，点眼睛显示 30 秒；原始配置整份原文要先确认才显示。
 * 保存后底部钉一条提示，按运行时说明要不要重启。
 */

export type RuntimeConfigApi = Pick<
  LocalAgentsState,
  | "runtimeConfig"
  | "runtimeModels"
  | "updateRuntimeFields"
  | "putRuntimeMcp"
  | "deleteRuntimeMcp"
  | "toggleRuntimeMcp"
  | "checkRuntimeMcp"
  | "readRuntimeFile"
  | "writeRuntimeFile"
  | "revealRuntimeCredential"
  | "updateRuntimeCredentials"
  | "act"
> &
  RuntimeSkillsApi &
  RuntimeProfilesApi;

export type RuntimeConfigSection = "access" | "behavior" | "mcp" | "skills" | "prompt" | "advanced";
type Section = RuntimeConfigSection;

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: "access", label: "接入" },
  { id: "behavior", label: "行为" },
  { id: "mcp", label: "MCP" },
  { id: "skills", label: "技能" },
  { id: "prompt", label: "提示词" },
  { id: "advanced", label: "高级" },
];

/** 字段的中文名；键是服务端的字段 id */
const FIELD_LABELS: Record<string, string> = {
  model: "模型",
  fableModel: "Fable 档默认模型",
  opusModel: "Opus 档默认模型",
  sonnetModel: "Sonnet 档默认模型",
  haikuModel: "Haiku 档默认模型",
  subagentModel: "子 Agent 用的模型",
  permissionMode: "默认权限模式",
  model_provider: "使用的 provider",
  wire_api: "接口协议",
  model_reasoning_effort: "推理强度",
  approval_policy: "审批策略",
  sandbox_mode: "沙箱",
  small_model: "小模型",
  toolsProfile: "工具档位",
  provider: "服务商",
  thinking: "默认思考档位",
};

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

type RuntimeConfigProps = {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  /** 从总览跳过来时直接打开的那一组 */
  initialSection?: RuntimeConfigSection;
};

type Writes = ReturnType<typeof runtimeWrites>;

export function RuntimeConfigPanel(props: RuntimeConfigProps) {
  return <RuntimeConfigEditor key={props.provider} {...props} />;
}

function RuntimeConfigEditor({ api, provider, initialSection = "access" }: RuntimeConfigProps) {
  const writes = runtimeWrites(api, provider);
  const busy = useSyncExternalStore(writes.subscribe, writes.busy);
  // 旧实例可能还有排队的模型改动。在它们全部写完前，不能按中间快照让人选档位。
  const [waiting, setWaiting] = useState(busy);
  useLayoutEffect(() => {
    if (!busy) setWaiting(false);
  }, [busy]);
  const [modelReset, setModelReset] = useState(0);
  const [result, setResult] = useState<RuntimeConfigResult>();
  const [section, setSection] = useState<Section>(initialSection);
  useEffect(() => setSection(initialSection), [initialSection]);
  const [saved, setSaved] = useState(0);
  const [restartHidden, setRestartHidden] = useState(false);
  /** 最近一次自动保存失败了：底部只留「要重启」的提醒，不再挂着上一次的「已保存」 */
  const [saveFailed, setSaveFailed] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState<string>();
  const { runtimeConfig } = api;
  const tabRefs = useRef(new Map<Section, HTMLButtonElement | null>());
  const readVersion = useRef(0);

  const reload = useCallback(() => {
    const version = ++readVersion.current;
    setError(undefined);
    runtimeConfig(provider).then(
      (next) => {
        if (readVersion.current === version) {
          setResult(next);
          setUnconfirmed(false);
        }
      },
      (reason: unknown) => {
        if (readVersion.current === version) setError(errorMessage(reason));
      },
    );
  }, [runtimeConfig, provider]);
  useEffect(() => {
    if (!waiting) reload();
  }, [reload, waiting]);

  // 显式刷新时以实际落盘的模型为准。晚到的回读不能覆盖之后的保存或刷新。
  const recheck = useCallback(async () => {
    const version = ++readVersion.current;
    const next = await runtimeConfig(provider).catch(() => undefined);
    if (readVersion.current !== version) return;
    setUnconfirmed(!next);
    if (next) setResult(next);
    return next?.config;
  }, [runtimeConfig, provider]);

  useLayoutEffect(() => {
    if (waiting) return;
    return writes.onUpdate((next, change) => {
      ++readVersion.current;
      setUnconfirmed(!next && provider === "codex");
      if (next) setResult(next);
      if (change === "reread") return;
      if (provider === "codex" && change === "reset") setModelReset((count) => count + 1);
      setSaved((count) => count + 1);
      setRestartHidden(false);
      setSaveFailed(false);
    });
  }, [writes, waiting, provider]);
  const fields = useRuntimeFields(api, provider, writes, () => setSaveFailed(true));
  const models = useRuntimeModels(
    api,
    provider,
    modelReset,
    recheck,
    unconfirmed,
    busy,
    // 只在「接入」里有能改的模型项时才拉：Codex 要起一次 app-server
    section === "access" &&
      Boolean(result?.config.fields.some((field) => field.kind === "model" && field.editable))
      ? result?.config
      : undefined,
  );

  const label = RUNTIME_LABELS[provider];
  if (waiting) return <RuntimeLoading label={t("保存中…")} rows={5} />;
  if (!result) {
    return (
      <div className="runtime-config">
        {error ? (
          <div className="runtime-callout error" role="alert">
            <Icon name="alert" size={16} />
            <span>{error}</span>
            <Button size="sm" onClick={reload}>
              {t("重试")}
            </Button>
          </div>
        ) : (
          <RuntimeLoading label={t("正在读取 {0} 的配置…", { 0: label })} rows={5} />
        )}
      </div>
    );
  }
  const { config, agents } = result;
  const props = { api, provider, label, config, writes, busy, fields, models };

  // 左右方向键在几组之间切换，和系统里的标签页一样
  const moveTab = (from: Section, step: number) => {
    const index = SECTIONS.findIndex((item) => item.id === from);
    const next = SECTIONS[(index + step + SECTIONS.length) % SECTIONS.length]!.id;
    setSection(next);
    tabRefs.current.get(next)?.focus();
  };

  return (
    <div className="runtime-config">
      <div className="runtime-config-nav" role="tablist" aria-label={t("{0} 配置", { 0: label })}>
        {SECTIONS.map((item) => (
          <Pressable
            key={item.id}
            ref={(element) => {
              tabRefs.current.set(item.id, element);
            }}
            role="tab"
            id={`runtime-tab-${provider}-${item.id}`}
            aria-selected={section === item.id}
            aria-controls={`runtime-tabpanel-${provider}`}
            tabIndex={section === item.id ? 0 : -1}
            className={
              section === item.id ? "runtime-config-nav-tab active" : "runtime-config-nav-tab"
            }
            onClick={() => setSection(item.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                event.preventDefault();
                moveTab(item.id, event.key === "ArrowRight" ? 1 : -1);
              }
            }}
          >
            {item.id === "mcp" ? item.label : t(item.label)}
          </Pressable>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`runtime-tabpanel-${provider}`}
        aria-labelledby={`runtime-tab-${provider}-${section}`}
        className="runtime-config-body"
      >
        {section === "access" && <AccessSection {...props} />}
        {section === "behavior" && <FieldsSection {...props} group="behavior" />}
        {section === "mcp" && <McpSection {...props} />}
        {section === "skills" && <SkillsSection api={api} provider={provider} />}
        {section === "prompt" && <PromptSection {...props} />}
        {section === "advanced" && <AdvancedSection {...props} />}
      </div>
      {saved > 0 && !restartHidden && (
        <RestartNotice
          revision={saved}
          onlyIfRestartNeeded={saveFailed}
          api={api}
          provider={provider}
          effect={config.credentials.effect}
          agents={agents}
          onDismiss={() => setRestartHidden(true)}
        />
      )}
    </div>
  );
}

type SectionProps = {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  label: string;
  config: RuntimeConfigResult["config"];
  writes: Writes;
  busy: boolean;
  fields: ReturnType<typeof useRuntimeFields>;
  models: RuntimeModels;
};

type RuntimeModels = {
  /** 还在读时 undefined */
  data: LocalAgentModelsResponse | undefined;
  refresh: () => void;
  unconfirmed: boolean;
};

type LoadedModels = {
  key: string;
  data: LocalAgentModelsResponse;
  /** 这份列表确认来自 CLI 默认。其他页签的保存只能更新配置，不能替列表确认来源。 */
  defaultVerified: boolean;
};

/**
 * 决定模型列表从哪个网关拉的配置：地址、key、当前 provider（Codex 还有 model_provider）。这些变了就重新拉
 * （Server 那边这个运行时的缓存也已作废），切换供应商、改了 base URL 或 model_provider 后列表跟着新网关走；
 * Codex 切换显式模型时可以复用已知的逐模型档位；缺少档位或清除模型后要重读。
 */
function modelsRevision(config: RuntimeConfig, modelReset: number): string {
  const { credentials } = config;
  return JSON.stringify([
    config.provider,
    modelReset,
    credentials.configured,
    credentials.providerId ?? null,
    credentials.baseUrl.masked,
    credentials.apiKey.masked,
    config.fields.find((field) => field.id === "model_provider")?.value ?? null,
  ]);
}

/** 「接入」里模型下拉的列表：config 为 undefined 时不拉；拉不到不挡路，带上原因、照样能手填 */
function useRuntimeModels(
  api: RuntimeConfigApi,
  provider: RuntimeCredentialProvider,
  modelReset: number,
  recheck: () => Promise<RuntimeConfig | undefined>,
  unconfirmed: boolean,
  busy: boolean,
  config: RuntimeConfig | undefined,
): RuntimeModels {
  const { runtimeModels } = api;
  const [loaded, setLoaded] = useState<LoadedModels>();
  const latest = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const requested = useRef<{ key: string; model: FieldValue }>(undefined);
  // 只有拉列表时没指定模型，Codex 的 isDefault 才能用来判断「CLI 默认」支持的强度。
  const model = config?.fields.find((f) => f.id === "model")?.value ?? null;
  const cliDefault = provider === "codex" && !model;
  const key = config && modelsRevision(config, modelReset);
  const current = loaded?.key === key ? loaded : undefined;
  const needsLevels =
    provider === "codex" &&
    typeof model === "string" &&
    config?.fields.some((field) => field.id === "model_reasoning_effort" && field.editable) &&
    !effortChoices(current?.data, model).perModel;
  const load = useCallback(
    (target: string, refresh: boolean, previous?: LoadedModels) => {
      const id = ++latest.current;
      // 只认最后一次：连着保存几次时，先发的慢请求回来不会盖掉新的
      const done = async (data: LocalAgentModelsResponse) => {
        if (!mounted.current || latest.current !== id) return;
        const listed = data.models.find((item) => item.isDefault)?.id;
        const changed =
          data.configuredModel !== undefined
            ? data.configuredModel !== model
            : listed && model && listed !== model && data.models.some((item) => item.id === model);
        let checkedModel: RuntimeConfigField["value"] | undefined = model;
        if (provider === "codex" && (refresh || data.configurationChanged || changed)) {
          const actual = await recheck();
          if (!mounted.current || latest.current !== id) return;
          // 两次读配置都可能是 CLI 默认，但列表却读到了另一窗口短暂指定的模型。
          checkedModel = actual?.fields.find((field) => field.id === "model")?.value;
          // 配置在列举途中反复变化时只更新配置，等用户下一次刷新。即使换了网关也不循环探测。
          if (
            actual &&
            (data.configurationChanged ||
              (data.configuredModel !== undefined && data.configuredModel !== checkedModel) ||
              (changed && modelsRevision(actual, modelReset) !== target))
          ) {
            target = modelsRevision(actual, modelReset);
            data = { ...data, models: [], efforts: [], configurationChanged: true };
          }
          // 列表本身已读到变更后的显式模型。即使没返回档位也不连续重拉，避免跨窗口切换触发循环。
          if (actual && (data.configurationChanged || (changed && checkedModel))) {
            requested.current = { key: target, model: checkedModel ?? null };
          }
        }
        // 刷新失败不能把明确不支持的档位重新放出来。仅沿用同一网关已知的显式模型列表。
        const result = preserveModelEfforts(previous?.data, data);
        // null 表示已确认清空；回读失败或被新保存取代时是 undefined。旧接口不带 configuredModel。
        const defaultVerified =
          cliDefault && checkedModel === null && (result.configuredModel ?? null) === null;
        setLoaded({
          key: target,
          defaultVerified,
          data: defaultVerified && !result.defaultModelUnknown ? result : withoutDefault(result),
        });
      };
      runtimeModels(provider, refresh).then(done, (reason: unknown) =>
        done({ source: "preset", models: [], efforts: [], error: errorMessage(reason) }),
      );
    },
    [runtimeModels, provider, cliDefault, recheck, modelReset, model],
  );
  useLayoutEffect(() => {
    // 首次打开仍可挑模型，已有列表时等队列写完，避免按中间结果再起一次 CLI。
    if (!key || (busy && requested.current)) return;
    const previous = requested.current;
    requested.current = { key, model };
    // 保存、冲突回读或切回接入时，按最终生效的模型决定是否重读。
    // 同一模型即使始终缺少档位也只自动请求一次。
    if (previous?.key === key && (previous.model === model || (!cliDefault && !needsLevels)))
      return;
    setLoaded(undefined);
    load(key, false);
  }, [key, model, cliDefault, needsLevels, load, busy]);
  const refresh = useCallback(() => {
    if (!key) return;
    setLoaded(undefined);
    load(
      key,
      true,
      provider === "codex" &&
        loaded?.key === key &&
        (!cliDefault || loaded.data.configurationChanged)
        ? loaded
        : undefined,
    );
  }, [key, load, provider, cliDefault, loaded]);
  // 配置变了、新列表还没到：按还在读显示，不拿上一个网关的列表给人选
  return {
    data: current?.data,
    unconfirmed:
      unconfirmed ||
      !!(current && cliDefault && !current.defaultVerified && !current.data.configurationChanged),
    refresh,
  };
}

/**
 * 运行时报的 isDefault 就是配置里现在写的那个模型：「（CLI 默认）」是删掉这一项，后面不能再说「现在是」它
 */
function withoutDefault(data: LocalAgentModelsResponse) {
  return {
    ...data,
    ...(data.cliEffort && { cliEffort: { ...data.cliEffort, defaultModel: undefined } }),
    models: data.models.map((model) => {
      const copy = { ...model };
      delete copy.isDefault;
      return copy;
    }),
  };
}

function AccessSection(props: SectionProps) {
  const { api, provider, label, config, writes } = props;
  // 供应商和凭据也会改变模型来源。凭据保存后要先同步当前配置，再把回读放进同一条队列。
  const accessApi: RuntimeConfigApi = {
    ...api,
    switchRuntimeProfile: (...args) =>
      writes.run(async () => {
        const next = await api.switchRuntimeProfile(...args);
        if (next.config && next.agents)
          writes.publish({ config: next.config, agents: next.agents }, true);
        return next;
      }),
    updateRuntimeCredentials: (...args) => writes.run(() => api.updateRuntimeCredentials(...args)),
    updateRuntimeFields: (...args) => writes.run(() => api.updateRuntimeFields(...args)),
  };
  const reloadAfterSave = () => {
    void writes.run(async () => {
      const next = await api.runtimeConfig(provider).catch(() => undefined);
      writes.publish(next, true);
    });
  };
  const credentials = config.credentials;
  if (isBuiltinRuntime(provider)) {
    // 内置 Bee：和接入向导同一套「服务商 → key → 模型」，每一步选完就存；每个服务商的 key 各存一份，
    // 换服务商就是换下拉，不用「供应商」那套切换
    return (
      <div className="runtime-sections">
        <ConfigSection title={t("服务商与模型")}>
          <BeeSetup api={accessApi} onSaved={reloadAfterSave} />
        </ConfigSection>
        <FieldsSection {...props} group="access" title={t("其他")} />
      </div>
    );
  }
  /** CLI 现在的地址和 key：放在正在用的那一套供应商下面 */
  const current = (activeProfileId: string | undefined) =>
    credentials.configured ? (
      <div className="runtime-fields compact">
        {(["baseUrl", "apiKey"] as const).map((field) => (
          <CredentialRow
            key={field}
            api={accessApi}
            provider={provider}
            field={field}
            info={credentials[field]}
            onSaved={reloadAfterSave}
            // 改的是正在用的那一套：存下的那份也跟着改，不然它就不再算「使用中」
            {...(activeProfileId
              ? { afterSave: (input) => api.updateRuntimeProfile(provider, activeProfileId, input) }
              : {})}
          />
        ))}
      </div>
    ) : null;
  return (
    <div className="runtime-sections">
      <ProfilesSection
        // 下面直接改了地址或 key 之后重新读一遍，「使用中」标记跟着变
        revision={`${credentials.baseUrl.masked}|${credentials.apiKey.masked}`}
        api={accessApi}
        provider={provider}
        label={label}
        current={current}
        fallback={
          credentials.configured ? (
            <div className="runtime-subsection">
              <strong className="runtime-subsection-title">{t("现在的接口地址和 key")}</strong>
              {current(undefined)}
            </div>
          ) : (
            <p className="settings-note">
              {t("接口地址和密钥：未配置。")}
              {credentials.note}
            </p>
          )
        }
      />
      <FieldsSection {...props} group="access" title={t("模型")} />
    </div>
  );
}

type FieldValue = RuntimeConfigField["value"];
type FieldSaveState = AutoSaveState | { kind: "conflict" };

/**
 * 切换页签会卸载字段，但「接入」「行为」保存后都会返回整份配置。
 * 面板持有草稿，按运行时排队写入，只有同一字段还没发出的请求可以相互替换。
 */
function useRuntimeFields(
  api: RuntimeConfigApi,
  provider: RuntimeCredentialProvider,
  writes: Writes,
  onSaveFailed: () => void,
) {
  const [draft, setDraft] = useState<Record<string, FieldValue>>({});
  const [states, setStates] = useState<Record<string, FieldSaveState>>({});
  const pending = useRef(new Map<string, { value: FieldValue }>());
  const edit = (field: RuntimeConfigField, value: FieldValue) =>
    setDraft((current) => ({ ...current, [field.id]: value }));
  const finish = (id: string, value: FieldValue) =>
    setDraft((current) => {
      // 保存期间可能已经在手填另一个值，不能把新输入抹掉。
      if (current[id] !== value) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  const commit = (field: RuntimeConfigField, value: FieldValue, expectedModel?: string | null) => {
    const { id } = field;
    if (field.value === value && !pending.current.has(id) && !writes.busy()) {
      finish(id, value);
      return;
    }
    if (pending.current.get(id)?.value === value) return;
    edit(field, value);
    setStates((all) => ({ ...all, [id]: { kind: "saving" } }));
    const request = { value };
    pending.current.set(id, request);
    void writes.run(async () => {
      if (pending.current.get(id) !== request) return;
      let state: FieldSaveState = { kind: "saved" };
      try {
        const next =
          expectedModel === undefined
            ? await api.updateRuntimeFields(provider, { [id]: value })
            : await api.updateRuntimeFields(provider, { [id]: value }, expectedModel);
        writes.publish(next, id === "model" && value === null);
      } catch (reason) {
        state = { kind: "error", message: errorMessage(reason) };
        // 模型 PUT 可能写入成功后断了连接。只在最后一次选择时回读，不能靠旧快照推断写入结果。
        const rejected =
          reason instanceof LocalApiError &&
          reason.status >= 400 &&
          reason.status < 500 &&
          reason.status !== 408;
        if (
          provider === "codex" &&
          field.group === "access" &&
          pending.current.get(id) === request &&
          (!rejected || reason.code === "RUNTIME_CONFIG_CHANGED")
        ) {
          const actual = await api.runtimeConfig(provider).catch(() => undefined);
          if (
            !rejected &&
            actual &&
            actual.config.fields.find((item) => item.id === id)?.value === value
          ) {
            writes.publish(actual, id === "model" && value === null);
            state = { kind: "saved" };
          } else {
            writes.reconcile(actual);
            if (!actual) state = { kind: "idle" };
            else if (rejected && expectedModel !== undefined) state = { kind: "conflict" };
          }
        }
        if (state.kind !== "saved") onSaveFailed();
      }
      if (pending.current.get(id) === request) {
        pending.current.delete(id);
        finish(id, value);
        setStates((all) => ({ ...all, [id]: state }));
      }
    });
  };
  return { draft, states, edit, commit };
}

/** 下拉、开关选完立刻存；文字和手填的模型名在回车或离开输入框时存。 */
function FieldsSection({
  provider,
  config,
  busy,
  fields: { draft, states, edit, commit },
  models,
  group,
  title,
}: SectionProps & { group: RuntimeConfigField["group"]; title?: string }) {
  const fields = config.fields.filter((field) => field.group === group);
  const builtin = isBuiltinRuntime(provider);
  const idBase = useId();
  const hasPicker = fields.some((field) => field.kind === "model" && field.editable);
  const saves = fields.map((field) => states[field.id]);
  const state: FieldSaveState = saves.find((item) => item?.kind === "saving") ??
    saves.find((item) => item?.kind === "error" || item?.kind === "conflict") ??
    saves.find(Boolean) ?? { kind: "idle" };

  if (!fields.length) {
    return group === "behavior" ? (
      <div className="runtime-empty">
        <p>{t("这个 CLI 没有可以在这里改的行为设置，需要时到「高级」里直接改配置文件。")}</p>
      </div>
    ) : null;
  }

  const valueOf = (field: RuntimeConfigField): FieldValue =>
    field.id in draft ? draft[field.id]! : field.value;
  const modelField = fields.find((field) => field.id === "model");
  const model = modelField && valueOf(modelField);
  const waitingForModel =
    busy ||
    models.unconfirmed ||
    state.kind === "saving" ||
    model !== modelField?.value ||
    (hasPicker && !models.data);
  const levels = effortChoices(models.data, typeof model === "string" ? model.trim() : "");
  const verifiedLevels =
    levels.perModel &&
    !models.data?.configurationChanged &&
    (!!model || !models.data?.defaultModelUnknown);
  const text = (value: string) => (value.trim() ? value : null);

  return (
    <ConfigSection
      title={title ?? t("行为")}
      description={
        hasPicker && !models.data ? (
          <span className="runtime-inline-loading" role="status">
            <span className="runtime-spinner small" aria-hidden="true" />
            {t("正在向 CLI 读取模型列表，通常要几秒…")}
          </span>
        ) : undefined
      }
      actions={
        <>
          {state.kind === "conflict" ? (
            <small className="runtime-save-status error" role="status">
              {t("模型已变更，已读取当前配置，请重新选择推理强度。")}
            </small>
          ) : (
            <SaveStatus state={state} hint="" className="runtime-save-status" />
          )}
          {hasPicker && (
            <Button size="sm" variant="ghost" disabled={!models.data} onClick={models.refresh}>
              <Icon name="refresh" size={16} />
              {t("刷新模型列表")}
            </Button>
          )}
        </>
      }
    >
      {hasPicker && models.data && <ModelListHint data={models.data} />}
      {hasPicker && models.unconfirmed && (
        <p className="runtime-field-note warn" role="status">
          {t("无法确认当前配置，请刷新模型列表后再选择推理强度。")}
        </p>
      )}
      <div className="runtime-fields">
        {fields.map((field) => {
          const value = valueOf(field);
          const codexEffort = provider === "codex" && field.id === "model_reasoning_effort";
          // 运行时的通用档位不能证明当前模型可用。读取失败的预设也可能带有有效的逐模型档位。
          const choices = codexEffort
            ? field.options?.filter((level) => verifiedLevels && levels.efforts.includes(level))
            : field.options;
          const unsupported =
            codexEffort &&
            verifiedLevels &&
            typeof value === "string" &&
            !levels.efforts.includes(value);
          const name = t(FIELD_LABELS[field.id] ?? field.id);
          const labelId = `${idBase}-${field.id}`;
          const notes = (
            <>
              {field.note && <small className="runtime-field-note">{field.note}</small>}
              {codexEffort &&
                hasPicker &&
                !waitingForModel &&
                !verifiedLevels &&
                !models.data?.configurationChanged && (
                  <small className="runtime-field-note warn" role="status">
                    {t("暂时无法确认模型支持的档位，请刷新模型列表。")}
                  </small>
                )}
              {unsupported && (
                <small className="runtime-field-note warn" role="status">
                  {t("当前模型不支持 {0}，可能跑不起来，请换一档。", { 0: value })}
                </small>
              )}
              {field.shadowedBy && (
                <small className="runtime-field-note warn">
                  {t("被 {0} 覆盖，改这里不生效", { 0: field.shadowedBy })}
                </small>
              )}
            </>
          );
          // 名字悬停说明写在配置文件的哪儿；下拉、开关都不包在 <label> 里（点名字会把下拉点开）
          const fieldLabel = (
            <Tooltip content={t("写在 {0}", { 0: field.location })}>
              <span className="runtime-field-label" id={labelId}>
                {name}
              </span>
            </Tooltip>
          );
          let control: ReactNode;
          if (field.kind === "model" && field.editable) {
            control = (
              <ModelPicker
                aria-label={name}
                data={models.data}
                value={typeof value === "string" ? value : ""}
                allowDefault={!builtin}
                defaultLabel={{
                  label: t("（CLI 默认）"),
                  description: t("删掉这一项，用 CLI 自己的默认"),
                }}
                showValueWhileLoading
                listHint={false}
                onChange={(next) => edit(field, text(next))}
                onCommit={(next) => commit(field, text(next))}
              />
            );
          } else if (field.kind === "select") {
            control = (
              <Select
                aria-labelledby={labelId}
                value={typeof value === "string" ? value : ""}
                disabled={!field.editable || (codexEffort && waitingForModel)}
                options={[
                  {
                    value: "",
                    label: builtin
                      ? field.id === "provider"
                        ? t("（未选）")
                        : t("（默认）")
                      : t("（CLI 默认）"),
                  },
                  ...[
                    ...(choices ?? []),
                    ...(typeof field.value === "string" && !choices?.includes(field.value)
                      ? [field.value]
                      : []),
                  ].map((option) => ({
                    value: option,
                    label: codexEffort
                      ? effortLabel(option)
                      : optionLabel(provider, field.id, option),
                    disabled: codexEffort && !choices?.includes(option),
                  })),
                ]}
                onChange={(next) =>
                  commit(
                    field,
                    next || null,
                    codexEffort && next
                      ? typeof modelField?.value === "string"
                        ? modelField.value
                        : null
                      : undefined,
                  )
                }
              />
            );
          } else if (field.kind === "boolean") {
            control = (
              <Pressable
                className="runtime-switch"
                role="switch"
                aria-labelledby={labelId}
                aria-checked={value === true}
                disabled={!field.editable}
                onClick={() => commit(field, value !== true)}
              >
                <i className="switch-control" aria-hidden="true">
                  <b />
                </i>
              </Pressable>
            );
          } else {
            control = (
              <Input
                aria-labelledby={labelId}
                spellCheck={false}
                autoComplete="off"
                value={typeof value === "string" ? value : ""}
                placeholder={t("（CLI 默认）")}
                disabled={!field.editable}
                onChange={(event) => edit(field, text(event.target.value))}
                onBlur={(event) => commit(field, text(event.target.value))}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    commit(field, text(event.currentTarget.value));
                  }
                }}
              />
            );
          }
          return (
            <div
              key={field.id}
              className={`runtime-field ${field.kind === "model" ? "picker" : ""}`}
              role="group"
              aria-labelledby={labelId}
            >
              {fieldLabel}
              <div className="runtime-field-control">
                {control}
                {notes}
              </div>
            </div>
          );
        })}
      </div>
    </ConfigSection>
  );
}

/* ---------- MCP ---------- */

export type McpDraft = {
  previousName?: string;
  name: string;
  transport: RuntimeMcpServer["transport"];
  command: string;
  args: string;
  url: string;
  /** 一行一个 KEY=VALUE；原有变量显示成 KEY=，留空表示沿用原值 */
  env: string;
  existingEnv: string[];
};

export const emptyDraft = (): McpDraft => ({
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  url: "",
  env: "",
  existingEnv: [],
});

function draftOf(server: RuntimeMcpServer): McpDraft {
  return {
    previousName: server.name,
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    url: server.url ?? "",
    env: server.envKeys.map((key) => `${key}=`).join("\n"),
    existingEnv: server.envKeys,
  };
}

/** 表单 → 接口参数；env 里原有变量留空就传 null（沿用原值） */
export function mcpInput(draft: McpDraft, enabled: boolean): RuntimeMcpServerInput {
  const env: Record<string, string | null> = {};
  for (const line of draft.env.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim();
    const value = eq < 0 ? "" : trimmed.slice(eq + 1);
    env[key] = !value && draft.existingEnv.includes(key) ? null : value;
  }
  return draft.transport === "stdio"
    ? {
        transport: "stdio",
        command: draft.command.trim(),
        args: draft.args
          .split("\n")
          .map((arg) => arg.trim())
          .filter(Boolean),
        env,
        enabled,
      }
    : { transport: draft.transport, url: draft.url.trim(), env, enabled };
}

type McpServerStatus = RuntimeMcpStatus["servers"][number];

/** 「检查连接」后每一行的状态（Bee）：连上了几个工具，没连上为什么、怎么办；停用的不标 */
function McpStatusLine({ status }: { status: McpServerStatus }) {
  if (status.state === "disabled") return null;
  const ok = status.state === "connected";
  const label = ok
    ? t("已连上 · {0} 个工具", { 0: status.tools })
    : status.state === "needs-auth"
      ? t("要登录")
      : status.state === "reserved"
        ? t("不会加载")
        : t("连不上");
  const hint =
    status.state === "needs-auth"
      ? t("Bee 下一轮会在房间里发登录链接，登录完把跳转后的地址贴回去。")
      : status.state === "reserved"
        ? t("hive 这个名字留给 Hive 自己的协作工具，换个名字。")
        : status.state === "failed"
          ? status.error
          : undefined;
  return (
    <span className={`runtime-mcp-status ${ok ? "ok" : "problem"}`}>
      <span className="runtime-mcp-status-head">
        <McpHealthMark ok={ok} />
        {label}
      </span>
      {hint && <span className="runtime-mcp-status-hint">{hint}</span>}
    </span>
  );
}

function McpSection({ api, provider, label, config, writes }: SectionProps) {
  const mcp = config.mcp;
  const [editing, setEditing] = useState<McpDraft>();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<RuntimeMcpStatus>();
  const [checking, setChecking] = useState(false);
  const deleteRefs = useRef(new Map<string, HTMLButtonElement | null>());
  /** 「添加」「编辑」按钮：表单收起后焦点回到打开它的那个（改了名找不到就回「添加」） */
  const formButtons = useRef(new Map<string, HTMLButtonElement | null>());
  const formOpenedFrom = useReturnFocusOnClose(
    editing !== undefined,
    (key) => formButtons.current.get(key) ?? formButtons.current.get("add"),
  );
  if (!mcp.supported) {
    return (
      <div className="runtime-empty">
        <p>{mcp.note}</p>
      </div>
    );
  }
  const statusOf = new Map(status?.servers.map((item) => [item.name, item]));
  const check = () => {
    setChecking(true);
    setError(undefined);
    api
      .checkRuntimeMcp(provider)
      .then(setStatus, (reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setChecking(false));
  };
  /** key：哪一行在忙（按钮上转圈），表单是 "form" */
  const run = async (key: string, action: () => Promise<RuntimeConfigResult>) => {
    setBusy(key);
    setError(undefined);
    try {
      await writes.run(async () => writes.publish(await action()));
      // 配置变了：上次检查的结果不作数了
      setStatus(undefined);
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  const form = editing && (
    <McpForm
      draft={editing}
      busy={busy === "form"}
      onChange={setEditing}
      onCancel={() => setEditing(undefined)}
      onSave={() => {
        const enabled =
          mcp.servers.find((server) => server.name === editing.previousName)?.enabled ?? true;
        void run("form", () =>
          api.putRuntimeMcp(
            provider,
            editing.name.trim(),
            mcpInput(editing, enabled),
            editing.previousName,
          ),
        ).then((ok) => ok && setEditing(undefined));
      }}
    />
  );
  return (
    <ConfigSection
      title={t("MCP 服务器")}
      description={
        <>
          {t("写在 {0}。", { 0: mcp.file })}
          {mcp.note && ` ${mcp.note}`}
        </>
      }
      actions={
        <>
          {mcp.canCheck && mcp.servers.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== undefined}
              loading={checking}
              onClick={check}
            >
              {status ? t("再检查一次") : t("检查连接")}
            </Button>
          )}
          {!editing && (
            <Button
              ref={(element) => {
                formButtons.current.set("add", element);
              }}
              size="sm"
              disabled={busy !== undefined}
              onClick={() => {
                formOpenedFrom("add");
                setEditing(emptyDraft());
              }}
            >
              <Icon name="plus" size={16} />
              {t("添加 MCP 服务器")}
            </Button>
          )}
        </>
      }
    >
      {editing && !editing.previousName && form}
      {mcp.servers.length === 0 ? (
        !editing && (
          <div className="runtime-empty">
            <p>{t("还没有全局 MCP 服务器。")}</p>
          </div>
        )
      ) : (
        <ul className="runtime-list">
          {mcp.servers.map((server) =>
            editing?.previousName === server.name ? (
              <li key={server.name} className="runtime-list-form">
                {form}
              </li>
            ) : (
              <li key={server.name} className={server.enabled ? "" : "disabled"}>
                <div className="runtime-list-main">
                  <div className="runtime-list-title">
                    <strong>{server.name}</strong>
                    <span className="runtime-badge">{server.transport}</span>
                    {!server.enabled && <span className="runtime-badge">{t("已停用")}</span>}
                  </div>
                  <code className="runtime-list-detail">
                    {server.transport === "stdio"
                      ? [server.command, ...(server.args ?? [])].join(" ")
                      : server.url}
                  </code>
                  {server.envKeys.length > 0 && (
                    <small className="runtime-list-sub">
                      {t("环境变量：{0}", { 0: server.envKeys.join("、") })}
                    </small>
                  )}
                  {statusOf.get(server.name) && (
                    <McpStatusLine status={statusOf.get(server.name)!} />
                  )}
                </div>
                <div className="runtime-list-actions">
                  {mcp.canToggle && (
                    <Tooltip
                      content={server.enabled ? t("已启用，点一下停用") : t("已停用，点一下启用")}
                    >
                      <Pressable
                        className="runtime-switch"
                        role="switch"
                        aria-checked={server.enabled}
                        aria-label={t("启用 {0}", { 0: server.name })}
                        disabled={busy !== undefined}
                        onClick={() =>
                          void run(server.name, () =>
                            api.toggleRuntimeMcp(provider, server.name, !server.enabled),
                          )
                        }
                      >
                        <i className="switch-control" aria-hidden="true">
                          <b />
                        </i>
                      </Pressable>
                    </Tooltip>
                  )}
                  <IconButton
                    size="sm"
                    label={t("编辑 {0}", { 0: server.name })}
                    ref={(element) => {
                      formButtons.current.set(`edit:${server.name}`, element);
                    }}
                    disabled={busy !== undefined}
                    onClick={() => {
                      formOpenedFrom(`edit:${server.name}`);
                      setEditing(draftOf(server));
                    }}
                  >
                    <Icon name="edit" size={16} />
                  </IconButton>
                  <IconButton
                    size="sm"
                    tone="danger"
                    label={t("删除 {0}", { 0: server.name })}
                    ref={(element) => {
                      deleteRefs.current.set(server.name, element);
                    }}
                    disabled={busy !== undefined}
                    aria-expanded={deleting === server.name}
                    onClick={() => setDeleting(server.name)}
                  >
                    <Icon name="trash" size={16} />
                  </IconButton>
                </div>
                {deleting === server.name && (
                  <ConfirmPopover
                    ariaLabel={t("确认删除 MCP {0}", { 0: server.name })}
                    message={t("从 {0} 的全局配置里删掉 {1}（原文件先备份）。", {
                      0: label,
                      1: server.name,
                    })}
                    confirmLabel={t("删除")}
                    cancelLabel={t("取消")}
                    danger
                    busy={busy === server.name}
                    anchorRef={{ current: deleteRefs.current.get(server.name) ?? null }}
                    onConfirm={() =>
                      void run(server.name, () => api.deleteRuntimeMcp(provider, server.name)).then(
                        () => setDeleting(undefined),
                      )
                    }
                    onCancel={() => setDeleting(undefined)}
                  />
                )}
              </li>
            ),
          )}
        </ul>
      )}
      {!mcp.canToggle && mcp.servers.length > 0 && (
        <p className="settings-note">
          {t("{0} 的全局配置没有单独停用的开关，不用了就删掉。", { 0: label })}
        </p>
      )}
      {status && status.errors.length > 0 && (
        <div className="settings-note error" role="status">
          <p>{t("{0} 认不了 mcp.json 里的这些写法：", { 0: label })}</p>
          <ul className="runtime-mcp-errors">
            {status.errors.map((line) => (
              <li key={line}>
                <code>{line}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </ConfigSection>
  );
}

export function McpForm({
  draft,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  draft: McpDraft;
  busy: boolean;
  onChange: (draft: McpDraft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const set = (patch: Partial<McpDraft>) => onChange({ ...draft, ...patch });
  // 下拉不套在 <label> 里（点标签文字会直接打开下拉），和面板里别的下拉字段一样用 role="group"
  const transportLabel = useId();
  const valid =
    /^[A-Za-z0-9_.-]+$/.test(draft.name.trim()) &&
    (draft.transport === "stdio"
      ? Boolean(draft.command.trim())
      : /^https?:\/\/\S+$/.test(draft.url.trim()));
  return (
    <form
      className="runtime-mcp-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onSave();
      }}
    >
      <label>
        <span>{t("名称")}</span>
        <Input value={draft.name} onChange={(event) => set({ name: event.target.value })} />
      </label>
      <div className="runtime-mcp-field" role="group" aria-labelledby={transportLabel}>
        <span id={transportLabel}>{t("连接方式")}</span>
        <Select<RuntimeMcpServer["transport"]>
          aria-labelledby={transportLabel}
          value={draft.transport}
          options={[
            { value: "stdio", label: t("本机命令（stdio）") },
            { value: "http", label: t("远程地址（HTTP）") },
            { value: "sse", label: "SSE" },
          ]}
          onChange={(transport) => set({ transport })}
        />
      </div>
      {draft.transport === "stdio" ? (
        <>
          <label>
            <span>{t("命令")}</span>
            <Input
              value={draft.command}
              spellCheck={false}
              onChange={(event) => set({ command: event.target.value })}
            />
          </label>
          <label>
            <span>{t("参数（一行一个）")}</span>
            <TextArea
              monospace
              rows={3}
              value={draft.args}
              spellCheck={false}
              onChange={(event) => set({ args: event.target.value })}
            />
          </label>
        </>
      ) : (
        <label>
          <span>URL</span>
          <Input
            value={draft.url}
            spellCheck={false}
            placeholder="https://"
            onChange={(event) => set({ url: event.target.value })}
          />
        </label>
      )}
      <label>
        <span>{t("环境变量（一行一个 KEY=VALUE；原有的留空表示不改）")}</span>
        <TextArea
          monospace
          rows={3}
          value={draft.env}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => set({ env: event.target.value })}
        />
      </label>
      <div className="runtime-config-actions">
        <Button type="submit" size="sm" variant="primary" disabled={!valid || busy}>
          {t("保存")}
        </Button>
        <Button size="sm" onClick={onCancel}>
          {t("取消")}
        </Button>
      </div>
    </form>
  );
}

/* ---------- 整份文件：提示词与原始配置 ---------- */

function FileEditor({
  api,
  provider,
  file,
  writes,
  onClose,
  label,
  rows = 18,
  autoFocus = false,
}: {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  file: RuntimeConfigFile;
  writes: Writes;
  onClose?: () => void;
  /** 读屏念的编辑框名字 */
  label: string;
  /** 编辑框几行高：大弹窗里给足，不必在十几行的小框里来回滚 */
  rows?: number;
  /** 点「查看并编辑」打开的：读到内容后焦点放进编辑框（打开它的按钮已经换成了编辑器） */
  autoFocus?: boolean;
}) {
  const [loaded, setLoaded] = useState<{ content: string; hash: string | null }>();
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState(false);
  const [error, setError] = useState<string>();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { readRuntimeFile } = api;
  useEffect(() => {
    readRuntimeFile(provider, file.id).then(
      (value) => {
        setLoaded(value);
        setContent(value.content);
      },
      (reason: unknown) => setError(errorMessage(reason)),
    );
  }, [readRuntimeFile, provider, file.id]);
  const ready = loaded !== undefined;
  useEffect(() => {
    // 读的这一会儿用户已经把焦点放到别处了就不抢
    const active = document.activeElement;
    if (autoFocus && ready && (!active || active === document.body)) {
      textRef.current?.focus({ preventScroll: true });
    }
  }, [autoFocus, ready]);
  const dirty = Boolean(loaded) && content !== loaded!.content;
  const save = async () => {
    if (!loaded || busy || !dirty) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await writes.run(async () => {
        const result = await api.writeRuntimeFile(provider, file.id, content, loaded.hash);
        writes.publish(result, file.id !== "prompt");
        return result;
      });
      setLoaded({ content, hash: next.hash });
      setSavedAt(true);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="runtime-file-editor">
      <div className="runtime-file-toolbar">
        <code className="runtime-file-path">
          {file.exists || loaded?.hash
            ? file.path
            : t("{0}（还没有，保存后新建）", { 0: file.path })}
        </code>
        <small className="runtime-file-state" role="status">
          {error
            ? ""
            : busy
              ? t("保存中…")
              : dirty
                ? t("有未保存的修改")
                : savedAt
                  ? t("已保存")
                  : ""}
        </small>
        {onClose && (
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t("收起")}
          </Button>
        )}
        <Tooltip content={t("保存")} shortcut={["Mod", "S"]}>
          <Button
            size="sm"
            variant="primary"
            disabled={!dirty}
            loading={busy}
            onClick={() => void save()}
          >
            {t("保存")}
          </Button>
        </Tooltip>
      </div>
      {loaded ? (
        <TextArea
          ref={textRef}
          monospace
          className="runtime-file-text"
          aria-label={label}
          value={content}
          spellCheck={false}
          rows={rows}
          onChange={(event) => {
            setContent(event.target.value);
            setSavedAt(false);
          }}
          onKeyDown={(event) => {
            // ⌘S / Ctrl+S 存这份文件，不让浏览器弹「另存网页」
            if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void save();
            }
          }}
        />
      ) : (
        !error && <RuntimeLoading label={t("正在读取 {0}…", { 0: file.path })} rows={4} />
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

function PromptSection({ api, provider, config, writes }: SectionProps) {
  const prompt = config.prompt;
  if (!prompt) {
    return (
      <div className="runtime-empty">
        <p>{t("这个 CLI 没有全局提示词文件。")}</p>
      </div>
    );
  }
  return (
    <ConfigSection
      title={t("全局提示词")}
      className="runtime-section-fill"
      description={
        isBuiltinRuntime(provider)
          ? t("对这台电脑上内置 Bee 的所有会话生效。")
          : t("对这台电脑上这个 CLI 的所有会话生效，包括 Hive 里的 Agent 和终端里的 CLI。")
      }
    >
      <FileEditor
        api={api}
        provider={provider}
        file={prompt}
        writes={writes}
        rows={24}
        label={t("{0} 的内容", { 0: prompt.path })}
      />
    </ConfigSection>
  );
}

function AdvancedSection({ api, provider, label, config, writes }: SectionProps) {
  const [open, setOpen] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const refs = useRef(new Map<string, HTMLButtonElement | null>());
  // 「收起」后焦点回到那份文件的「查看并编辑」
  const editorOpenedFrom = useReturnFocusOnClose(open !== undefined, (key) =>
    refs.current.get(key),
  );
  return (
    <ConfigSection
      title={t("配置文件原文")}
      description={t(
        "直接编辑整份配置文件。保存前会检查语法，有错不会写入；打开后文件被别处改过也不会覆盖。",
      )}
    >
      <ul className="runtime-list">
        {config.rawFiles.map((file) => (
          <li key={file.id} className={open === file.id ? "runtime-list-open" : ""}>
            {open === file.id ? (
              <FileEditor
                api={api}
                provider={provider}
                file={file}
                writes={writes}
                onClose={() => setOpen(undefined)}
                label={t("{0} 的内容", { 0: file.path })}
                autoFocus
              />
            ) : (
              <>
                <div className="runtime-list-main">
                  <div className="runtime-list-title">
                    <code>{file.path}</code>
                    <span className="runtime-badge">{file.format.toUpperCase()}</span>
                    {!file.exists && <span className="runtime-badge">{t("不存在")}</span>}
                  </div>
                </div>
                <div className="runtime-list-actions">
                  <Button
                    size="sm"
                    ref={(element) => {
                      refs.current.set(file.id, element);
                    }}
                    aria-expanded={confirming === file.id}
                    onClick={() => setConfirming(file.id)}
                  >
                    {t("查看并编辑")}
                  </Button>
                </div>
              </>
            )}
            {confirming === file.id && (
              <ConfirmPopover
                ariaLabel={t("确认显示 {0}", { 0: file.path })}
                message={
                  isBuiltinRuntime(provider)
                    ? t("原文里可能有密钥，会完整显示在这个页面上。确认身边没有别人在看屏幕。")
                    : t(
                        "原文里可能有密钥，会完整显示在这个页面上。确认身边没有别人在看屏幕；改动会影响终端里的 {0}。",
                        { 0: label },
                      )
                }
                confirmLabel={t("显示")}
                cancelLabel={t("取消")}
                anchorRef={{ current: refs.current.get(file.id) ?? null }}
                onConfirm={() => {
                  setConfirming(undefined);
                  editorOpenedFrom(file.id);
                  setOpen(file.id);
                }}
                onCancel={() => setConfirming(undefined)}
              />
            )}
          </li>
        ))}
      </ul>
    </ConfigSection>
  );
}

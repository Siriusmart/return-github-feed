import { useCallback, useEffect, useRef, useState } from "react";
import {
  canonicalClaudeModel,
  resolveCliEffort,
  sortReasoningEfforts,
  type AgentLastModel,
  type CliEffortResolution,
  type LocalAgentModelsResponse,
} from "@superhive/protocol";
import { t } from "./i18n";
import {
  FILTER_PANEL_MAX_HEIGHT,
  SELECT_FILTER_THRESHOLD,
  Select,
  type SelectOption,
} from "./select";
import { Button, IconButton } from "./button";
import { ControlRow } from "./control-row";
import { Input } from "./input";
import { modelDisplayName } from "./agent-models";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

const CUSTOM = "\u0000custom";

/** Claude Code 的模型别名：拉到完整列表时不再列出，但旧设置里可能还存着 */
const CLAUDE_ALIAS = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i;

/** 拉到完整列表、列表里没有、又是 Claude 别名：这是以前选下的旧设置（照常能用） */
export function isLegacyAlias(data: LocalAgentModelsResponse | undefined, value: string): boolean {
  return (
    data?.source === "runtime" &&
    CLAUDE_ALIAS.test(value) &&
    !data.models.some((model) => model.id === value)
  );
}

/**
 * 选模型：列表从运行时拉（Server 的 /models），拉不到或列表里没有的可以手填。
 * value 为空串表示用运行时自己的默认模型（allowDefault 时才有这一项）。
 * 完全受控：选列表里的、手填时每次输入都通过 onChange 交出去，什么时候保存由外面决定。
 */
export function ModelPicker({
  data,
  value,
  onChange,
  onRefresh,
  onCommit,
  allowDefault = false,
  defaultLabel,
  disabled = false,
  listHint = true,
  showValueWhileLoading = false,
  id,
  "aria-label": ariaLabel,
}: {
  data: LocalAgentModelsResponse | undefined;
  value: string;
  onChange: (value: string) => void;
  /** 「不指定」那一项的名字和说明（缺省「运行时默认」：用 CLI 自己配置的模型） */
  defaultLabel?: { label: string; description: string };
  /** 选定了一个模型：从列表里选中时，或手填的模型名按回车、离开输入框时调用，由外面决定存不存 */
  onCommit?: (value: string) => void;
  /** 让 Server 重新拉一次列表 */
  onRefresh?: () => void;
  allowDefault?: boolean;
  disabled?: boolean;
  /** 下面那行「列表从哪来 / 正在读取」：几个下拉共用一份列表时只在第一个显示 */
  listHint?: boolean;
  /** 列表还在读时按钮上照样写着当前值（不换成「正在读取模型列表…」） */
  showValueWhileLoading?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  const models = data?.models ?? [];
  const legacy = isLegacyAlias(data, value);
  const listed = value === "" || legacy || models.some((model) => model.id === value);
  // 人点了「手动输入」；列表到了以后当前值不在列表里也按手填显示
  const [custom, setCustom] = useState(false);
  // 自动出现的输入框也要等回车或失焦才收起。清空、匹配列表或刷新都可能发生在编辑途中。
  const [typing, setTyping] = useState<false | "focused" | "leaving">(false);
  // 收起输入框，下面的内容会上移。失焦多半是正按着下面的按钮，松手前就收起，按钮挪走，这次点击就落空了，
  // 所以等点按结束再收。触屏是抬手以后才失焦，click 紧跟着到，也要晚一拍。
  const pressed = useRef(false);
  useEffect(() => {
    if (!typing) return;
    let timer: number | undefined;
    const collapse = () => {
      if (typing === "leaving") timer = window.setTimeout(() => setTyping(false));
    };
    const press = () => {
      pressed.current = true;
    };
    const release = () => {
      pressed.current = false;
      collapse();
    };
    if (typing === "focused") pressed.current = false;
    if (!pressed.current) collapse();
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
    };
  }, [typing]);
  const runtimeDefault = models.find((model) => model.isDefault);
  const options: SelectOption[] = [
    ...(allowDefault
      ? [
          {
            value: "",
            label: defaultLabel?.label ?? t("运行时默认"),
            description: runtimeDefault
              ? t("现在是 {0}", { 0: currentDefaultName(runtimeDefault.id, data) })
              : (defaultLabel?.description ?? t("用这个 Agent CLI 自己配置的模型")),
          },
        ]
      : []),
    // 旧设置里的别名：排在具体模型前面，选中时按钮上就能看出是旧设置
    ...(legacy
      ? [
          {
            value,
            label: t("{0}（旧设置）", { 0: value }),
            description: t("别名，指向哪个模型由 Claude Code 决定；建议改选具体模型"),
          },
        ]
      : []),
    ...models.map((model) => {
      // 名称：CLI 给的优先，没给用 models.dev 的；上下文窗口同理
      const label = model.label ?? model.catalog?.name;
      const context = model.contextWindow ?? model.catalog?.contextWindow;
      const description = [
        label ? model.id : undefined,
        model.description,
        context ? t("上下文 {0}", { 0: formatContext(context) }) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        value: model.id,
        label: label ?? model.id,
        ...(description ? { description } : {}),
      };
    }),
  ];
  const legacyHint = legacy ? (
    <p className="agent-mcp-hint" role="status">
      {t("{0} 是 Claude Code 的别名，照常能用；建议改选具体模型。", {
        0: value,
      })}
    </p>
  ) : null;
  // 选项多：用带过滤框的面板，手填也在过滤框里（过滤不到时「使用『xxx』」），不再另给输入框
  if (!typing && data && options.length > SELECT_FILTER_THRESHOLD) {
    return (
      <div className="model-picker">
        <ControlRow>
          <Select
            {...(id ? { id } : {})}
            {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
            value={value}
            options={options}
            disabled={disabled}
            filter
            allowCustom={{ description: t("列表里没有的模型名") }}
            filterLabel={t("过滤模型")}
            filterPlaceholder={t("过滤 {0} 个模型，或输入模型名", { 0: models.length })}
            placeholder={t("选择模型")}
            menuMinWidth={320}
            onChange={(next) => {
              onChange(next);
              onCommit?.(next);
            }}
          />
          {onRefresh && (
            <Button disabled={disabled} onClick={onRefresh}>
              {t("刷新")}
            </Button>
          )}
        </ControlRow>
        {legacyHint}
        {listHint && <ModelListHint data={data} />}
      </div>
    );
  }
  options.push({ value: CUSTOM, label: t("手动输入…"), description: t("列表里没有的模型名") });
  if (!data && showValueWhileLoading && value && !options.some((option) => option.value === value))
    options.unshift({ value, label: value });
  // 列表还没拉到、当前值又不在里面（也没要求先显示它）：触发框写「正在读取模型列表…」。
  // 下拉这时是禁用的，把「运行时默认」那项也拿掉，空值才会落到占位文字上
  const loadingValue =
    !data && !showValueWhileLoading && !options.some((option) => option.value === value);
  // 没有可选的（拉不到、不是本机 Agent）又不能选默认：直接给手填框
  const editing =
    typing ||
    custom ||
    (data !== undefined && !listed) ||
    (data !== undefined && models.length === 0 && !allowDefault);

  return (
    <div className="model-picker">
      <ControlRow>
        <Select
          {...(id ? { id } : {})}
          {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
          value={editing ? CUSTOM : loadingValue ? "" : value}
          options={loadingValue ? options.filter((option) => option.value !== "") : options}
          disabled={disabled || !data}
          // 短列表自己有「手动输入…」那条路：加上它和「运行时默认」后可能超过 8 项，也不要过滤框
          filter={false}
          placeholder={data ? t("选择模型") : t("正在读取模型列表…")}
          onChange={(next) => {
            setTyping(false);
            if (next === CUSTOM) {
              setCustom(true);
              return;
            }
            setCustom(false);
            onChange(next);
            onCommit?.(next);
          }}
        />
        {onRefresh && (
          <Button disabled={disabled || !data} onClick={onRefresh}>
            {t("刷新")}
          </Button>
        )}
      </ControlRow>
      {editing && (
        <Input
          value={value}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          placeholder={t("模型名，例如 {0}", { 0: models[0]?.id ?? "gpt-5" })}
          aria-label={t("模型名")}
          onFocus={() => setTyping("focused")}
          onChange={(event) => {
            setTyping("focused");
            onChange(event.target.value);
          }}
          onBlur={() => {
            setTyping("leaving");
            onCommit?.(value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              setTyping(false);
              onCommit?.(value);
            }
          }}
        />
      )}
      {legacyHint}
      {!listHint ? null : data ? (
        <ModelListHint data={data} />
      ) : (
        <p className="model-picker-loading" role="status">
          <span className="model-picker-spinner" aria-hidden="true" />
          {t("正在向 CLI 读取模型列表，通常要几秒…")}
        </p>
      )}
    </div>
  );
}

/** 「运行时默认」说明里的模型：有显示名时写「Opus 5.5 (1M) · claude-opus-5-5[1M]」，一眼知道是哪个具体模型 */
function currentDefaultName(id: string, data: LocalAgentModelsResponse | undefined): string {
  const name = modelDisplayName(id, data);
  return name === id ? id : `${name} · ${id}`;
}

/** 列表从哪来：拉取失败的原因，或者为什么只有常用选项；从运行时拉到的完整列表不提示 */
export function ModelListHint({ data }: { data: LocalAgentModelsResponse }) {
  let text: string | undefined;
  if (data.configurationChanged) text = t("模型配置已变更，请刷新模型列表后再选择思考强度。");
  else if (data.defaultModelUnknown && data.cliEffort?.problems?.length)
    text = t("无法读取文件（{0}）", { 0: data.cliEffort.problems[0]! });
  else if (data.error && data.source === "runtime")
    text = t("已读取网关模型，但未能更新每个模型的思考强度。请刷新列表。");
  else if (data.error)
    text =
      data.models.length > 0
        ? t("没能拉到完整的模型列表（{0}），下面是常用选项，也可以手动输入。", { 0: data.error })
        : t("没能从运行时拉到模型列表（{0}），可以手动输入。", { 0: data.error });
  else if (data.presetReason === "oauth")
    text = t("Claude 用账号登录、没有 API key，拉不到完整列表，下面是常用选项，也可以手动输入。");
  else if (data.presetReason === "cloud")
    text = t(
      "Claude 走 Bedrock / Vertex 等云平台，拉不到完整列表，下面是常用选项，也可以手动输入。",
    );
  else if (data.presetReason === "login")
    text = t(
      "Copilot 还没登录 GitHub（在终端运行 copilot login），拉不到完整列表，下面是常用选项，也可以手动输入。",
    );
  else if (data.source === "preset")
    text = t("这个运行时没有列模型的命令，下面是常用选项，也可以手动输入。");
  return text ? <p className="agent-mcp-hint">{text}</p> : null;
}

/** 上下文窗口写短：1000000 → 1M，1048576 → 1M，200000 → 200K */
export function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / (tokens % 1_048_576 === 0 ? 1_048_576 : 1_000_000);
    return `${Math.round(value * 10) / 10}M`;
  }
  // 128000、256000 这种整千的数也能被 1024 整除，按 1024 算会写成 125K、250K
  const value = tokens / (tokens % 1000 !== 0 && tokens % 1024 === 0 ? 1024 : 1000);
  return `${Math.round(value)}K`;
}

/** 档位的显示名；运行时报出不认识的档位就原样显示 */
export function effortLabel(effort: string): string {
  if (effort === "ultra") return "Ultra";
  const names: Record<string, string> = {
    off: t("关闭思考"),
    none: t("不思考"),
    minimal: t("极低"),
    low: t("低"),
    medium: t("中"),
    high: t("高"),
    xhigh: t("很高"),
    max: t("最高"),
    persistent: t("持续推理"),
    auto: t("自动"),
  };
  const name = names[effort];
  return name ? `${name} · ${effort}` : effort;
}

/** 没选模型时优先用这次读到的 CLI 配置，缓存列表的默认标记可能已经过时。 */
export function effortModelId(data: LocalAgentModelsResponse | undefined, model: string): string {
  return (
    model.trim() || data?.cliEffort?.defaultModel || data?.models.find((m) => m.isDefault)?.id || ""
  );
}

/** 同一来源刷新失败时保留已知档位，避免把失败时的通用预设当成模型实际支持的全部选项。 */
export function preserveModelEfforts(
  previous: LocalAgentModelsResponse | undefined,
  next: LocalAgentModelsResponse,
): LocalAgentModelsResponse {
  if (next.error === undefined || next.configurationChanged) return next;
  // 网关只返回模型名或 CLI 明确清空了默认模型时，旧档位只能按模型 ID 复用。
  // 普通断网没有新的配置信息，保留上次的校验状态。
  const currentDefault = effortModelId(next, "");
  const unknown =
    !currentDefault &&
    (next.defaultModelUnknown ||
      previous?.defaultModelUnknown ||
      (next.models.length > 0 &&
        (next.source === "runtime" || next.cliEffort?.fallback === "model")));
  if (unknown) next = { ...next, defaultModelUnknown: true };
  if (!previous) return next;
  // 服务端已确认配置变动。后续断网也不能重新启用失效的默认模型和通用档位。
  if (previous.configurationChanged) return effortChoices(next, "").perModel ? next : previous;
  // 纯断网只有新的报错，没有模型信息。尤其不能把网关只返回名称的部分结果
  // 改成通用 preset，否则会误以为默认模型支持所有档位。
  if (
    previous.error !== undefined &&
    !next.models.length &&
    !next.cliEffort &&
    !next.defaultModelUnknown &&
    next.configuredModel === undefined
  )
    return { ...previous, error: next.error };
  const defaultModel = unknown ? "" : currentDefault || effortModelId(previous, "");
  // isDefault 可能仅来自模型目录。提交时要区分 CLI 未指定模型和显式配置了同名模型。
  const cliEffort =
    next.cliEffort ??
    (previous.cliEffort?.defaultModel && previous.cliEffort.defaultModel !== defaultModel
      ? { ...previous.cliEffort, defaultModel: undefined }
      : previous.cliEffort);
  // 带错误的列表也可能有新数据。明确返回的空数组表示不能调档，不能拿旧值盖掉。
  const models = new Map(next.models.map((item) => [item.id, item]));
  for (const known of previous.models) {
    const item = models.get(known.id);
    if (!item) {
      if (!next.models.length || known.efforts || known.id === defaultModel)
        models.set(known.id, known);
    } else if (!item.efforts && known.efforts) {
      models.set(item.id, {
        ...item,
        efforts: known.efforts,
        ...(known.defaultEffort && !item.defaultEffort && { defaultEffort: known.defaultEffort }),
      });
    }
  }
  return {
    ...next,
    models: Array.from(models.values(), (item) => ({
      ...item,
      isDefault: item.id === defaultModel,
    })),
    efforts: next.efforts.length ? next.efforts : previous.efforts,
    ...(cliEffort && { cliEffort }),
  };
}

/**
 * 这个模型能选的思考强度：运行时按模型列出的（Codex、omp）优先；没列出就用运行时接受的全部档位。
 * model 为空串表示运行时默认模型。
 */
export function effortChoices(
  data: LocalAgentModelsResponse | undefined,
  model: string,
): { efforts: string[]; defaultEffort?: string; perModel: boolean } {
  if (!data || data.efforts.length === 0) return { efforts: [], perModel: false };
  const id = effortModelId(data, model);
  const entry = data.models.find((item) => item.id === id);
  // 运行时按模型列出了（空数组表示这个模型不能调，例如 Copilot 的 auto）就照它的来
  if (entry?.efforts)
    return {
      efforts: sortReasoningEfforts(entry.efforts),
      ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      perModel: true,
    };
  return { efforts: [...data.efforts], perModel: false };
}

/** 网关或 CLI 出错时，两种来源都可能只知道默认模型的名称，缺少对应档位。 */
export function missingDefaultLevels(data: LocalAgentModelsResponse | undefined, model: string) {
  if (!data || model.trim()) return false;
  return (
    data.defaultModelUnknown ||
    (data.error !== undefined &&
      data.cliEffort?.fallback === "model" &&
      (data.models.length > 0 || !!data.cliEffort.defaultModel) &&
      !effortChoices(data, "").perModel)
  );
}

/**
 * models.dev 给这个模型列的档位（只在运行时没按模型列档位时给，只作参考、不拦人）：
 * 只留运行时也接受的；对不上模型、没列或一个都不剩时为 undefined
 */
export function referenceEfforts(
  data: LocalAgentModelsResponse | undefined,
  model: string,
): string[] | undefined {
  if (!data || data.efforts.length === 0) return undefined;
  const id = effortModelId(data, model);
  const entry = data.models.find((item) => item.id === id);
  if (!entry || entry.efforts || !entry.catalog?.efforts) return undefined;
  const listed = data.efforts.filter((effort) => entry.catalog!.efforts!.includes(effort));
  return listed.length ? listed : undefined;
}

/**
 * 换了模型后思考强度还能不能用：新模型不支持原来那档时，降到它支持的、不高于原档的最高一档（都比原档高就取最低档）；
 * 新模型不能调就清空（跟随 CLI 配置）。不按模型列档位的运行时原样返回
 */
export function fitEffort(
  data: LocalAgentModelsResponse | undefined,
  model: string,
  effort: string,
): string {
  if (!effort) return effort;
  const { efforts, perModel } = effortChoices(data, model.trim());
  if (!perModel || efforts.includes(effort)) return effort;
  if (efforts.length === 0) return "";
  const ranked = sortReasoningEfforts([...efforts, effort]);
  const below = ranked.slice(0, ranked.indexOf(effort));
  return below.at(-1) ?? efforts[0]!;
}

/** 仅用于从别的模型带过来的档位。缺少目标模型的档位时，不能用运行时的通用列表代替。 */
export function fitEffortOnModelChange(
  data: LocalAgentModelsResponse | undefined,
  model: string,
  effort: string,
  perModel: boolean,
): string {
  if (!effort) return "";
  if ((perModel || data?.error) && !effortChoices(data, model).perModel) return "";
  return fitEffort(data, model, effort);
}

/** 不指定思考强度时实际会用的那一档：Agent 设置里选了的（「不换」时），否则按 CLI 自己的配置算 */
export type EffortFollow =
  { from: "agent"; effort: string } | (CliEffortResolution & { problems?: string[] });

export function followEffort(
  data: LocalAgentModelsResponse | undefined,
  model: string,
  current?: string | null,
): EffortFollow {
  if (current) return { from: "agent", effort: current };
  const { defaultEffort } = effortChoices(data, model.trim());
  const config = data?.cliEffort;
  const effective = effortModelId(data, model);
  const resolved = resolveCliEffort(config, effective, { modelDefault: defaultEffort });
  return config?.problems?.length ? { ...resolved, problems: config.problems } : resolved;
}

/** CLI 配置里写的模型名大小写可能和列表不同（claude-opus-5-5[1M] / [1m]），按列表里那一项取名字 */
function followModelName(id: string, data: LocalAgentModelsResponse | undefined): string {
  const lower = id.toLowerCase();
  const entry = data?.models.find((model) => model.id.toLowerCase() === lower);
  return modelDisplayName(entry?.id ?? id, data);
}

/** 「跟随 CLI」那一项下面的小字：这一档从哪来 */
function followSource(
  follow: EffortFollow,
  data: LocalAgentModelsResponse | undefined,
  modelDefault: string | undefined,
  elsewhere = false,
): string {
  const named = (id: string | undefined) => (id ? followModelName(id, data) : "");
  switch (follow.from) {
    case "agent":
      return t("Agent 设置里选的");
    case "layer":
      return follow.condition === "trusted"
        ? t("读自 {0}（工作目录受信任时才生效）", { 0: follow.source ?? "" })
        : t("读自 {0}", { 0: follow.source ?? "" });
    case "default":
      if (follow.ignored)
        return follow.model
          ? t("用 {0} 的默认档", { 0: named(follow.model) })
          : t("用模型的默认档");
      return follow.model
        ? t("配置里没设，用 {0} 的默认档", { 0: named(follow.model) })
        : t("配置里没设，用模型的默认档");
    case "auto":
      return t("{0} 设成不传强度，由接口按模型定", { 0: follow.source ?? "" });
    case "unsupported":
      return t("这个模型不支持思考强度，CLI 不传");
    default:
      if (follow.problems?.length) return t("{0} 格式不对，读不出来", { 0: follow.problems[0]! });
      if (data?.cliEffort) return t("CLI 配置里没设，模型默认是哪一档读不到");
      if (elsewhere)
        return modelDefault
          ? t("按它那台电脑上的 CLI 配置；这个模型默认是 {0}", { 0: effortLabel(modelDefault) })
          : t("按它那台电脑上的 CLI 配置，这里看不到是哪一档");
      // 旧版 Server、不在这台电脑上的 Agent：没有 CLI 配置，至少说出模型列表里的默认档
      return modelDefault
        ? t("读不到 CLI 配置；这个模型默认是 {0}", { 0: effortLabel(modelDefault) })
        : t("读不到 CLI 配置，不知道是哪一档");
  }
}

type FollowNote = { text: string; title?: string };

/** 下拉下面补一句：为什么不是配置里写的那档、被上限压了、和上一轮上报的对不上 */
function followNotes(
  follow: EffortFollow,
  data: LocalAgentModelsResponse | undefined,
  reported: AgentLastModel | undefined,
  model: string,
): FollowNote[] {
  const notes: FollowNote[] = [];
  if (follow.from === "agent") return notes;
  const named = (id: string | undefined) => (id ? followModelName(id, data) : t("这个模型"));
  if (follow.ignored)
    notes.push({
      text: t("{0} 里的 effortLevel = {1} 是旧写法，{2} 不认。", {
        0: follow.ignored.source,
        1: follow.ignored.effort,
        2: named(follow.model),
      }),
      title: t(
        "要用 {0}：在这里选「{1}」，或在 Claude Code 里运行 /effort {0}（会按模型存进 settings.json 的 modelSettings）。",
        { 0: follow.ignored.effort, 1: effortLabel(follow.ignored.effort) },
      ),
    });
  // 文件坏了 CLI 自己也会跳过它，按别的层算出来的仍然有效，补一句
  if (follow.from !== "unknown" && follow.problems?.length)
    notes.push({
      text: t("{0} 格式不对，CLI 会跳过它。", { 0: follow.problems.join("、") }),
    });
  if (follow.cappedFrom && follow.effort)
    notes.push({
      text: t("本来是 {0}，{1} 里的 maxEffortLevel 压到了 {2}。", {
        0: follow.cappedFrom,
        1: follow.capSource ?? "",
        2: follow.effort,
      }),
    });
  if (follow.loweredFrom && follow.effort)
    notes.push({
      text: t("{0} 没有 {1} 这一档，按 {2} 跑。", {
        0: named(follow.model),
        1: follow.loweredFrom,
        2: follow.effort,
      }),
    });
  // 旁证：最近一轮实际上报的强度。只拿同一个模型的比，不一样时说清以哪个为准
  const sameModel =
    reported &&
    (!model.trim() ||
      canonicalClaudeModel(reported.id) === canonicalClaudeModel(follow.model ?? model));
  if (reported?.effort && sameModel && follow.effort) {
    if (reported.effort !== follow.effort)
      notes.push({
        text: t("上一轮实际上报的是 {0}，下一轮按 CLI 配置走。", {
          0: effortLabel(reported.effort),
        }),
        title: t("和这里读到的不一样：可能那一轮单独指定过强度，或配置后来改过。"),
      });
  } else if (reported?.effort && sameModel && follow.from === "unknown") {
    notes.push({ text: t("上一轮实际上报的是 {0}。", { 0: effortLabel(reported.effort) }) });
  }
  return notes;
}

/**
 * 选思考强度：空串表示不传参数、沿用 CLI 自己的配置，这一项直接写出 CLI 现在会用哪一档、从哪来。
 * 运行时不支持（data.efforts 为空）时什么都不显示。
 * 档位跟着所选模型变；已选的档位当前模型不支持时仍列出并标明，让人自己决定改不改。
 */
export function EffortPicker({
  data,
  model,
  value,
  onChange,
  defaultLabel,
  current,
  reported,
  elsewhere = false,
  disabled = false,
  onOpen,
  id,
}: {
  data: LocalAgentModelsResponse | undefined;
  /** 当前选的模型（空串为运行时默认），决定能选哪几档 */
  model: string;
  value: string;
  onChange: (value: string) => void;
  /** 「不指定」那一项的名字 */
  defaultLabel?: string;
  /** 「不指定」时沿用的、Agent 设置里选的档位（「换个模型重试」的「不换」）；没有就按 CLI 配置 */
  current?: string | null | undefined;
  /** 这个 Agent 最近一轮实际上报的模型和强度，拿来对照 */
  reported?: AgentLastModel | undefined;
  /** 跑在别的电脑上（hive join 接进来的）：CLI 配置在那边，这里本来就看不到，不说成「读不到」 */
  elsewhere?: boolean;
  disabled?: boolean;
  /** 接入时只在展开模型或强度下拉后才启动 CLI 列举模型。 */
  onOpen?: () => void;
  id?: string;
}) {
  const { efforts, defaultEffort, perModel } = effortChoices(data, model.trim());
  const reference = referenceEfforts(data, model.trim());
  const name = defaultLabel ?? t("跟随 CLI");
  // 列表还没读到：先占住位置，免得读完以后整块跳一下
  if (!data)
    return (
      <div className="effort-picker">
        <Select
          {...(id ? { id } : {})}
          aria-label={t("思考强度")}
          value=""
          options={[]}
          disabled={disabled || !onOpen}
          onOpen={onOpen}
          loading
          panelMaxHeight={FILTER_PANEL_MAX_HEIGHT}
          placeholder={value ? effortLabel(value) : (defaultLabel ?? t("跟随 CLI 配置"))}
          onChange={onChange}
        />
      </div>
    );
  if (data.efforts.length === 0) return null;
  const unsupported = value !== "" && !efforts.includes(value);
  // 这个模型不能调思考强度：没选过就只写一句，选过的留着让人清掉
  if (perModel && efforts.length === 0 && !unsupported)
    return <p className="agent-mcp-hint">{t("这个模型不能调思考强度。")}</p>;
  const follow = followEffort(data, model, current);
  const followLabel = follow.effort
    ? t("{0}：现在是 {1}", { 0: name, 1: effortLabel(follow.effort) })
    : follow.from === "auto"
      ? t("{0}：不传强度", { 0: name })
      : follow.from === "unsupported"
        ? t("{0}：这个模型不调强度", { 0: name })
        : defaultLabel
          ? defaultLabel
          : t("跟随 CLI 配置");
  const followSelected = follow.effort
    ? t("{0}（{1}）", { 0: effortLabel(follow.effort), 1: name })
    : follow.from === "unknown"
      ? elsewhere
        ? followLabel
        : t("{0}（读不到档位）", { 0: name })
      : followLabel;
  const options: SelectOption[] = [
    {
      value: "",
      label: followLabel,
      selectedLabel: followSelected,
      description: followSource(follow, data, defaultEffort, elsewhere),
    },
    ...efforts.map((effort) => ({
      value: effort,
      label: effortLabel(effort),
      ...(effort === defaultEffort
        ? { description: t("这个模型的默认档") }
        : reference && !reference.includes(effort)
          ? { description: t("models.dev 没列这一档，可能不支持") }
          : {}),
    })),
    ...(unsupported
      ? [{ value, label: effortLabel(value), description: t("当前模型不支持这一档") }]
      : []),
  ];
  const notes = value === "" ? followNotes(follow, data, reported, model) : [];
  return (
    <div className="effort-picker">
      <Select
        {...(id ? { id } : {})}
        aria-label={t("思考强度")}
        value={value}
        options={options}
        disabled={disabled}
        onOpen={onOpen}
        panelMaxHeight={FILTER_PANEL_MAX_HEIGHT}
        onChange={onChange}
      />
      {value === "" && (
        <div className="effort-follow-hint">
          <p className="agent-mcp-hint">{followSource(follow, data, defaultEffort, elsewhere)}</p>
          {notes.map((note) => (
            <Tooltip key={note.text} content={note.title}>
              <p className="agent-mcp-hint">{note.text}</p>
            </Tooltip>
          ))}
        </div>
      )}
      {unsupported && (
        <p className="agent-mcp-hint" role="status">
          {t("当前模型不支持 {0}，可能跑不起来，请换一档。", { 0: value })}
        </p>
      )}
      {!unsupported && !perModel && value !== "" && (
        <Tooltip content={reference ? t("参考 models.dev 资料库，不限制选择") : undefined}>
          <p className="agent-mcp-hint">
            {reference
              ? t("参考 models.dev，这个模型有 {0}；以 CLI 实际接受的为准。", {
                  0: reference.join(" / "),
                })
              : t("能用哪几档取决于模型，以 CLI 实际接受的为准。")}
          </p>
        </Tooltip>
      )}
    </div>
  );
}

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 「换个模型重试」：选一个模型，只对这一次重试生效，之后还是用 Agent 设置里的模型。
 * 本机 Agent 能拉到运行时的模型列表；其他 Agent 只能手填。
 */
export function RetryModelDialog({
  agentName,
  currentModel,
  currentEffort,
  load,
  onRetry,
  onClose,
}: {
  agentName: string;
  /** Agent 设置里的模型（不知道或用默认时为 undefined） */
  currentModel?: string | null | undefined;
  /** Agent 设置里的思考强度（没设时为空，「不换」就是跟随 CLI） */
  currentEffort?: string | null | undefined;
  /** 拉模型列表；不是本机 Agent 时不给，只能手填 */
  load?: ((refresh: boolean) => Promise<LocalAgentModelsResponse>) | undefined;
  /** model、effort 至少给一个；空串表示不换 */
  onRetry: (model: string, effort: string) => void;
  onClose: () => void;
}) {
  const [list, setList] = useState<LocalAgentModelsResponse>();
  const [loading, setLoading] = useState(false);
  const data: LocalAgentModelsResponse | undefined = !load
    ? { source: "preset", models: [], efforts: [] }
    : loading
      ? undefined
      : list;
  const [model, setModel] = useState("");
  // 只有手选的档位绑定这个模型，自动拟合后的值每次都要复查。
  const [selection, setSelection] = useState<{ selectedFor?: string; value: string }>();
  // 同一运行时已按模型列过档位，后续只拿到名称也不能改用通用档位校验。
  const [listsLevels, setListsLevels] = useState(false);

  // 调用方常传内联函数（每次渲染都是新的）：effect 依赖它会每渲染一次就重拉一遍、让 Server 起一次 CLI 子进程
  // （issue #24）。用 ref 取最新的 load，只在打开时和点刷新时拉
  const loadRef = useRef(load);
  loadRef.current = load;
  const canLoad = load !== undefined;
  const latest = useRef(0);

  const fetchModels = useCallback(async (refresh: boolean) => {
    const current = loadRef.current;
    if (!current) return;
    const id = ++latest.current;
    setLoading(true);
    let next: LocalAgentModelsResponse;
    try {
      next = await current(refresh);
    } catch (cause) {
      next = {
        source: "preset",
        models: [],
        efforts: [],
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (id !== latest.current) return;
    if (next.cliEffort?.fallback === "model" || next.models.some((item) => item.efforts))
      setListsLevels(true);
    setList((previous) => preserveModelEfforts(previous, next));
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!canLoad) {
      setList(undefined);
      setListsLevels(false);
      setSelection(undefined);
      return;
    }
    void fetchModels(false);
    return () => {
      latest.current++;
    };
  }, [fetchModels, canLoad]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const picked = model.trim();
  // 能只换思考强度：模型不选时按它设置里的模型列档位。
  const effortModel = picked || currentModel || "";
  const levels = effortChoices(data, effortModel);
  // 刷新时仍可手填模型。等有列表再按目标模型校验，缺少档位时不能自动带入另一模型的选择。
  let effort = data?.efforts.length && selection ? selection.value : "";
  if (data && selection && selection.selectedFor !== effortModel) {
    effort = fitEffortOnModelChange(data, effortModel, effort, listsLevels);
  }
  const previousMemberModel = useRef(currentModel);
  useEffect(() => {
    // 只换档位时成员改了模型，要求重新选择。手动切换后则记住降档或清空的结果。
    if (!picked && previousMemberModel.current !== currentModel) setSelection(undefined);
    else if (selection && data?.efforts.length && selection.value !== effort)
      setSelection(effort ? { value: effort } : undefined);
    previousMemberModel.current = currentModel;
  }, [currentModel, picked, selection, data, effort]);
  // 「不换」会让 Bridge 沿用成员的档位。只换模型、刷新后也要校验实际传递的值。
  const effective = effort || currentEffort;
  const incompatible = effective && levels.perModel && !levels.efforts.includes(effective);
  // 只换档位时，CLI 默认模型可能已经改变，刷新失败后不能按上一次的默认模型提交。
  const missingLevels = !!data?.efforts.length && listsLevels && !levels.perModel;
  const unknownDefault = missingDefaultLevels(data, effortModel) || (!effortModel && missingLevels);
  // 网关列表即使完整返回也可能漏掉成员后选的模型。通用档位不能作为该模型支持的依据。
  const unknownMember = !picked && !!currentModel && missingLevels;
  const unverified =
    (listsLevels || !!data?.error) && !levels.perModel && !!currentEffort && !effort;
  const unknown = unknownDefault || unknownMember;
  const ready =
    !!data &&
    !data.configurationChanged &&
    !unknown &&
    !!(picked || effort) &&
    !incompatible &&
    !unverified;
  const submitLabel =
    picked && effort
      ? t("用 {0}（{1}）重试", { 0: picked, 1: effortLabel(effort) })
      : picked
        ? t("用 {0} 重试", { 0: picked })
        : effort
          ? t("用 {0} 思考强度重试", { 0: effortLabel(effort) })
          : t("重试");
  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <form
        className="invite-dialog retry-model-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="retry-model-title"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) onRetry(picked, effort);
        }}
      >
        <header className="invite-dialog-header">
          <div>
            <h2 id="retry-model-title">{t("换个模型重试 @{0}", { 0: agentName })}</h2>
            <p>
              {currentModel
                ? t("只对这一次重试生效，之后还是用它设置里的模型 {0}。", { 0: currentModel })
                : t("只对这一次重试生效，之后还是用它设置里的模型。")}
            </p>
          </div>
          <IconButton label={t("关闭")} onClick={onClose}>
            <CloseGlyph />
          </IconButton>
        </header>
        <div className="invite-dialog-body">
          <ModelPicker
            aria-label={t("模型")}
            data={data}
            value={model}
            onChange={setModel}
            {...(load ? { onRefresh: () => void fetchModels(true) } : {})}
          />
          {!load && (
            <p className="agent-mcp-hint">
              {t("这个 Agent 不在这台电脑上，拿不到它的模型列表，请手动输入模型名。")}
            </p>
          )}
          {unknownDefault && (
            <p className="agent-mcp-hint" role="status">
              {t("暂时无法确认默认模型，请刷新模型列表或为这次重试选择模型。")}
            </p>
          )}
          {unknownMember && !data?.configurationChanged && (
            <p className="agent-mcp-hint" role="status">
              {t("暂时无法确认模型支持的档位，请刷新模型列表。")}
            </p>
          )}
          {!unknown && unverified && data && !data.configurationChanged && (
            <p className="agent-mcp-hint" role="status">
              {data.efforts.length
                ? t("无法确认当前模型是否支持成员的思考强度，请刷新列表或明确选择这次重试的档位。")
                : t("无法确认当前模型是否支持成员的思考强度，请刷新模型列表后再重试。")}
            </p>
          )}
          {data && data.efforts.length > 0 && (
            <div className="retry-effort">
              <span className="retry-effort-label">{t("思考强度")}</span>
              <EffortPicker
                key={currentModel ?? ""}
                data={data}
                model={effortModel}
                value={effort}
                onChange={(value) =>
                  setSelection(value ? { selectedFor: effortModel, value } : undefined)
                }
                defaultLabel={t("不换")}
                current={currentEffort}
                disabled={unknown}
              />
              {!effort && incompatible && (
                <p className="agent-mcp-hint" role="status">
                  {levels.efforts.length
                    ? t("当前模型不支持成员设置中的 {0}，请为这次重试另选一档。", {
                        0: effortLabel(effective),
                      })
                    : t(
                        "当前模型不能使用成员设置中的 {0}。请换个模型，或先在成员设置里改为「跟随 CLI」。",
                        {
                          0: effortLabel(effective),
                        },
                      )}
                </p>
              )}
            </div>
          )}
          <div className="dialog-actions">
            <Button onClick={onClose}>{t("取消")}</Button>
            <Button type="submit" variant="primary" disabled={!ready}>
              {submitLabel}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

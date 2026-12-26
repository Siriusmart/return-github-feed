import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  isGoogleAgent,
  type AgentCliAction,
  type AgentCliJob,
  type LocalProviderInfo,
} from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { Tooltip } from "./tooltip";
import { ProviderLogo, RuntimeLogo } from "./provider-logos";
import { moveRadioSelection } from "./ui-utils";
import {
  agentProviderDescriptions,
  agentProviderLabel,
  selectableAgentProviders,
} from "./agent-setup";
import type { SelectableAgentProvider } from "./agent-name";
import {
  builtinBeeProblem,
  cliTooOldShort,
  providerInfo,
  type AgentCliWithAgents,
  type LocalAgentsState,
} from "./local-agents";
import { hasRuntimeConfig, isBuiltinRuntime } from "./runtime-credentials";
import {
  CliConfirm,
  JobStatus,
  cliPlan,
  keepFlagsWhole,
  pending,
  useAgentCliJobs,
  type AgentCliActivity,
} from "./agent-clis";
import { Pressable } from "./pressable";

/**
 * 接入向导第 1 步「选择 Agent」，分四组，每组有标题：
 * - 内置：Bee，Hive 自带，不用另装，配置收在它的卡片里（renderBee，见 bee-card.tsx）。用不了时（包里缺了它、
 *   跑 Agent 的 Node 太旧）照样在这一组，写明原因和怎么办，不能选；
 * - 第三方 CLI：各家的命令行工具，Server 所在电脑上装了的，是单选卡片。找到了命令、`--version` 却跑不起来的
 *   （坏掉的垫片、缺 Node、没有执行权限）也在这一组，占满一行写明找到的路径和失败原因，不能选，右侧「去修复」
 *   打开设置里这个 CLI（那里有完整输出和「重新安装」）；
 * - 版本太旧：装了、但比 Hive 能接的最低版本还旧（tooOld），不能选，写明现在的版本和要求的版本，右侧给「升级」，
 *   和「未安装」的「安装」同一套，升级好挪到「第三方 CLI」并直接选中；一键升级不了给「去升级」，打开设置里这个 CLI；
 * - 未安装：Server 所在电脑上没装的，不能选（不是单选项，方向键也跳过它），右侧给「安装」：和设置里
 *   「Agent 运行时」同一套（确认要执行的命令 → 安装 → 卡片里显示进度、失败原因和重试），装好后挪到
 *   「第三方 CLI」并直接选中。一键装不了（没有能执行的命令、Node 不够新、检测不到）给「去安装」，打开设置里这个 CLI。
 * 四组都在同一个单选组里，方向键在可选的之间移动；Bee 卡片里的输入框、下拉上按方向键不换选中项。
 * 卡片一样高：名字一行（后面跟弱化的版本号），说明一行，放不下省略，悬停看全文。
 * 「第三方 CLI」「版本太旧」「未安装」宽屏排 3 列，中等宽度 2 列，窄屏 1 列（按这一块的宽度，见 dialogs.css）。
 */

/**
 * 能在第 1 步选的：装了、`--version` 跑得通，版本也够新。没装、跑不起来、版本太旧的都不能选；
 * 还没有检测结果时不拦
 */
export function providerSelectable(local: LocalAgentsState, provider: string): boolean {
  const info = providerInfo(local, provider);
  return info?.installed !== false && !info?.tooOld;
}

/** 这台电脑（Server 所在电脑）上没装这个 CLI（哪里都没找到）：不能选，只能先装 */
export function providerMissing(local: LocalAgentsState, provider: string): boolean {
  const info = providerInfo(local, provider);
  return info?.installed === false && !info.error;
}

/** 找到了命令，但 `--version` 跑不起来：返回探测结果（带找到的路径和原因） */
export function providerBroken(
  local: LocalAgentsState,
  provider: string,
): LocalProviderInfo | undefined {
  const info = providerInfo(local, provider);
  return info && !info.installed && info.error ? info : undefined;
}

/** 装了，但比 Hive 能接的最低版本还旧：要先升级才能选 */
export function providerTooOld(
  local: LocalAgentsState,
  provider: string,
): { required: string; current: string } | undefined {
  return providerInfo(local, provider)?.tooOld;
}

/**
 * 卡片上的版本号：各家 --version 的输出五花八门（「codex-cli 0.173.0」「2.1.332 (Claude Code)」「omp/19.4.1」），
 * 只留版本号本身；认不出来的原样给
 */
export function shortVersion(raw: string): string {
  return /\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/.exec(raw)?.[0].replace(/\.$/, "") ?? raw.trim();
}

/** 一组的标题：名字、个数、一句说明（窄了说明省略） */
function GroupHead({
  id,
  title,
  count,
  hint,
}: {
  id: string;
  title: string;
  count?: number;
  hint: string;
}) {
  return (
    <div className="provider-group-head">
      <h4 id={id}>{title}</h4>
      {count !== undefined && (
        <span className="provider-group-count" aria-hidden="true">
          {count}
        </span>
      )}
      <Tooltip content={hint} overflowOnly>
        <span className="provider-group-hint">{hint}</span>
      </Tooltip>
    </div>
  );
}

/** 卡片上的名字和说明：说明只占一行，被截断时悬停看全文 */
function ProviderCopy({
  name,
  description,
  version,
}: {
  name: string;
  description: string;
  version?: string | null | undefined;
}) {
  const short = version ? shortVersion(version) : "";
  const tag = short && <span className="provider-version">{short}</span>;
  return (
    <span className="provider-copy">
      <span className="provider-name">
        <strong>{name}</strong>
        {tag && (short === version!.trim() ? tag : <Tooltip content={version}>{tag}</Tooltip>)}
      </span>
      <Tooltip content={description} overflowOnly>
        <small>{description}</small>
      </Tooltip>
    </span>
  );
}

export function ProviderChoices({
  local,
  providers = selectableAgentProviders,
  provider,
  chosen,
  choose,
  openRuntimeSettings,
  labelledBy,
  renderBee,
  cliNote,
}: {
  local: LocalAgentsState;
  providers?: readonly SelectableAgentProvider[];
  provider: SelectableAgentProvider;
  /** 选过、并且装了（没装的就算之前选过也不算） */
  chosen: boolean;
  choose: (provider: SelectableAgentProvider) => void;
  openRuntimeSettings: (provider: SelectableAgentProvider, returnFocus?: string) => void;
  labelledBy: string;
  /** Bee 那一张：拿到它的单选项（不带勾），包成带配置的卡片；不给就只是一张占满一行的单选卡片 */
  renderBee?: (radio: ReactNode) => ReactNode;
  /** 选中的第三方 CLI 要先登录之类的说明：接在「第三方 CLI」一组下面 */
  cliNote?: ReactNode;
}) {
  const ids = useId();
  const ready = providers.filter((item) => providerSelectable(local, item));
  const clis = ready.filter((item) => !isBuiltinRuntime(item));
  const broken = providers.filter((item) => providerBroken(local, item) && !isBuiltinRuntime(item));
  const outdated = providers.filter(
    (item) => providerTooOld(local, item) && !isBuiltinRuntime(item),
  );
  // 内置的 Bee 不进「未安装」：用不了也在「内置」一组说明原因
  const missing = providers.filter(
    (item) => providerMissing(local, item) && !isBuiltinRuntime(item),
  );
  const beeProblem = builtinBeeProblem(providerInfo(local, "bee"));
  const groupRef = useRef<HTMLDivElement>(null);
  const tabStop = chosen ? provider : ready[0];

  // 刚装好、升级好的：等「装了哪些运行时」重新探测到它能选了，再选中它
  const [installed, setInstalled] = useState<SelectableAgentProvider>();
  const installedReady = installed !== undefined && providerSelectable(local, installed);
  useEffect(() => {
    if (!installed || !installedReady) return;
    setInstalled(undefined);
    choose(installed);
    // 安装按钮随卡片一起挪走了，焦点掉到了页面上：放到新的单选项上。人已经在别处操作就不抢
    const active = document.activeElement;
    const dialog = groupRef.current?.closest('[role="dialog"]');
    if (!active || active === document.body || !dialog?.contains(active)) {
      groupRef.current?.querySelector<HTMLElement>(`[data-provider="${installed}"]`)?.focus();
    }
  }, [installed, installedReady, choose]);

  const radio = (item: SelectableAgentProvider) => {
    const checked = chosen && provider === item;
    const bee = isBuiltinRuntime(item);
    // 包进 Bee 卡片的单选项只占卡片左边，外框、选中描边在整张卡片上（.provider-bee）
    const card = bee && renderBee ? "" : "provider-card";
    const pressable = (
      <Pressable
        role="radio"
        aria-checked={checked}
        tabIndex={item === tabStop ? 0 : -1}
        className={[card, checked ? "active" : ""].filter(Boolean).join(" ") || undefined}
        data-provider={item}
        // 只选中，不自动跳步：选好后由人点「下一步」，可以先比较、改主意
        onClick={() => choose(item)}
        key={item}
      >
        <span className="provider-monogram" aria-hidden="true">
          <RuntimeLogo provider={item} />
        </span>
        <ProviderCopy
          name={agentProviderLabel(item)}
          description={agentProviderDescriptions[item]}
          // 内置的 Bee 跟着 Hive 升级，不单独写版本
          version={bee ? undefined : providerInfo(local, item)?.version}
        />
        {/* Bee 卡片的勾在整张卡片的右边，不在单选项里 */}
        {!(bee && renderBee) && (
          <span className="provider-check" aria-hidden="true">
            <Icon name="check" size={12} />
          </span>
        )}
      </Pressable>
    );
    // 能在网页上配置的 CLI：卡片右边一个「配置」，直接进设置里它的配置页，关掉设置回到这里。
    // Bee 卡片自己就地配置；Agent 跑在别的电脑上时，这台电脑上改不了它的配置
    if (bee || local.enabled !== true || !hasRuntimeConfig(item)) return pressable;
    const label = agentProviderLabel(item);
    return (
      <div className="provider-card-slot" key={item}>
        {pressable}
        <IconButton
          size="sm"
          className="provider-config"
          label={t("配置 {0}", { 0: label })}
          tooltip={
            isGoogleAgent(item)
              ? t("管理 {0} 的 API 配置", { 0: label })
              : t("配置 {0}：模型、供应商、MCP、技能", { 0: label })
          }
          // 和单选项一起轮转：只有当前那张卡片的「配置」在 Tab 顺序里，不用一路 Tab 过十几个
          tabIndex={item === tabStop ? 0 : -1}
          data-config-for={item}
          // 关掉设置回到这里时，焦点回到这个齿轮
          onClick={() => openRuntimeSettings(item, `[data-config-for="${item}"]`)}
        >
          <Icon name="settings" size={16} />
        </IconButton>
      </div>
    );
  };

  const builtin = (
    <section className="provider-group" role="group" aria-labelledby={`${ids}-builtin`}>
      <GroupHead id={`${ids}-builtin`} title={t("内置")} hint={t("Hive 自带，不用另装")} />
      <div className="provider-bee-row">
        {beeProblem ? (
          <div className="provider-missing-card provider-bee-unavailable" data-provider="bee">
            <span className="provider-monogram" aria-hidden="true">
              <ProviderLogo provider="bee" />
            </span>
            <span className="provider-copy">
              <span className="provider-name">
                <strong>{agentProviderLabel("bee")}</strong>
              </span>
              <small>{beeProblem}</small>
            </span>
          </div>
        ) : renderBee ? (
          renderBee(radio("bee"))
        ) : (
          radio("bee")
        )}
      </div>
    </section>
  );

  return (
    <div className="provider-choices">
      <div
        ref={groupRef}
        className="provider-groups"
        {...(ready.length > 0
          ? {
              role: "radiogroup",
              "aria-labelledby": labelledBy,
              onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
                // Bee 卡片里的输入框、下拉，「未安装」里的按钮也在这一组里：在它们上面按方向键不换选中的 Agent
                const target = event.target as Element;
                if (target !== event.currentTarget && target.getAttribute("role") !== "radio")
                  return;
                moveRadioSelection(event, Math.max(0, ready.indexOf(tabStop!)), (index) =>
                  choose(ready[index]!),
                );
              },
            }
          : {})}
      >
        {providers.length === 0 && <p role="status">{t("没有匹配的 Agent")}</p>}
        {providers.includes("bee") && builtin}
        {clis.length + broken.length > 0 && (
          <section className="provider-group" role="group" aria-labelledby={`${ids}-cli`}>
            <GroupHead
              id={`${ids}-cli`}
              title={t("第三方 CLI")}
              count={clis.length + broken.length}
              hint={
                local.enabled
                  ? t("各家的命令行工具，已经装好，登录后就能用")
                  : t("各家的命令行工具，要先在跑 Agent 的电脑上装好、登录")
              }
            />
            <div className="provider-selector">
              {clis.map(radio)}
              {broken.map((item) => (
                <BrokenProviderCard
                  key={item}
                  provider={item}
                  info={providerBroken(local, item)!}
                  openRuntimeSettings={openRuntimeSettings}
                />
              ))}
            </div>
            {cliNote}
          </section>
        )}
        {outdated.length > 0 && (
          <MissingProviders
            action="upgrade"
            local={local}
            providers={outdated}
            onInstalled={setInstalled}
            openRuntimeSettings={openRuntimeSettings}
          />
        )}
        {missing.length > 0 && (
          <MissingProviders
            action="install"
            local={local}
            providers={missing}
            onInstalled={setInstalled}
            openRuntimeSettings={openRuntimeSettings}
          />
        )}
      </div>
    </div>
  );
}

/**
 * 找到了命令、`--version` 却跑不起来的 CLI：不是单选项（方向键跳过它），占满一行，一行写明找到的路径和
 * 失败原因（放不下省略、输出有好几行时悬停看全文），右侧「去修复」打开设置里这个 CLI
 */
function BrokenProviderCard({
  provider,
  info,
  openRuntimeSettings,
}: {
  provider: SelectableAgentProvider;
  info: LocalProviderInfo;
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
}) {
  const label = agentProviderLabel(provider);
  const error = info.error!.trim();
  const reason = t("找到了 {0}，但运行 {1} 失败：{2}", {
    0: info.path ?? info.command,
    1: "--version",
    2: error.split("\n")[0]!,
  });
  const full = t("找到了 {0}，但运行 {1} 失败：{2}", {
    0: info.path ?? info.command,
    1: "--version",
    2: `\n${error}`,
  });
  return (
    <div className="provider-missing-card provider-broken-card" data-provider={provider}>
      <span className="provider-monogram" aria-hidden="true">
        <RuntimeLogo provider={provider} />
      </span>
      <span className="provider-copy">
        <span className="provider-name">
          <strong>{label}</strong>
          <span className="provider-broken-tag">{t("跑不起来")}</span>
        </span>
        <Tooltip
          content={<span className="provider-broken-full">{keepFlagsWhole(full)}</span>}
          overflowOnly={!error.includes("\n")}
        >
          <small>{reason}</small>
        </Tooltip>
      </span>
      <Button
        size="sm"
        className="provider-install"
        aria-label={t("去设置里修复 {0}", { 0: label })}
        onClick={() => openRuntimeSettings(provider)}
      >
        {t("去修复")}
        <Icon name="arrow-right" size={14} />
      </Button>
    </div>
  );
}

/**
 * 「未安装」（action install）或「版本太旧」（action upgrade）一组：检测结果和安装、升级任务整组共用一份，
 * 几个可以同时装
 */
function MissingProviders({
  action,
  local,
  providers,
  onInstalled,
  openRuntimeSettings,
}: {
  action: AgentCliAction;
  local: LocalAgentsState;
  providers: SelectableAgentProvider[];
  onInstalled: (provider: SelectableAgentProvider) => void;
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
}) {
  const titleId = useId();
  const { refreshProviders } = local;
  const onSettled = useCallback(
    (finished: AgentCliJob[]) => {
      const done = finished.filter((job) => job.state === "succeeded");
      if (!done.length) return;
      // 服务端在任务结束时已作废「装了哪些运行时」的缓存，这里重新问一次就是新结果
      void refreshProviders().catch(() => undefined);
      for (const job of done) {
        if (job.action === action && job.versionAfter) onInstalled(job.tool);
      }
    },
    [action, refreshProviders, onInstalled],
  );
  const { tools, jobs, error, activities, start } = useAgentCliJobs(local, onSettled);

  // 检测到已经装上（升级好）、这边还当没装（太旧）（离开这一步时、或在别处装好的）：重新问一次，每个只问一回
  const asked = useRef(new Set<string>());
  const key = providers.join(",");
  useEffect(() => {
    const stale = tools?.filter(
      (tool) =>
        key.split(",").includes(tool.tool) &&
        (action === "install"
          ? tool.status !== "notInstalled"
          : tool.status === "ok" && !tool.tooOld) &&
        !asked.current.has(tool.tool),
    );
    if (!stale?.length) return;
    for (const tool of stale) asked.current.add(tool.tool);
    void refreshProviders().catch(() => undefined);
  }, [action, tools, key, refreshProviders]);

  return (
    <section className="provider-group provider-missing" role="group" aria-labelledby={titleId}>
      <GroupHead
        id={titleId}
        title={action === "install" ? t("未安装") : t("版本太旧")}
        count={providers.length}
        hint={action === "install" ? t("装好就能选") : t("升级后就能选")}
      />
      <div className="provider-missing-list">
        {providers.map((provider) => (
          <MissingProviderCard
            key={provider}
            action={action}
            local={local}
            provider={provider}
            info={tools?.find((tool) => tool.tool === provider)}
            detecting={!tools && !error}
            job={jobs[provider]}
            activity={activities.find((item) => item.tool === provider)}
            start={start}
            openRuntimeSettings={openRuntimeSettings}
          />
        ))}
      </div>
      {error && activities.length > 0 && <p className="settings-note error">{error}</p>}
    </section>
  );
}

function MissingProviderCard({
  action,
  local,
  provider,
  info,
  detecting,
  job,
  activity,
  start,
  openRuntimeSettings,
}: {
  /** install：没装，给「安装」；upgrade：版本太旧，给「升级」 */
  action: AgentCliAction;
  local: LocalAgentsState;
  provider: SelectableAgentProvider;
  /** 设置里同一份检测结果：有没有能一键执行的安装、升级命令 */
  info: AgentCliWithAgents | undefined;
  /** 检测结果还没回来 */
  detecting: boolean;
  job: AgentCliJob | undefined;
  /** 刚点了确认（服务端在核对命令），或者任务还没结束 */
  activity: AgentCliActivity | undefined;
  start: ReturnType<typeof useAgentCliJobs>["start"];
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const label = agentProviderLabel(provider);
  const plan = info ? cliPlan(info) : undefined;
  // 只有「没装（太旧）、能直接执行」的才一键装（升级）；Server 和检测说法对不上的，交给设置里看
  const command = plan?.offered && plan.action === action ? plan.command : undefined;
  const tooOld = action === "upgrade" ? providerTooOld(local, provider) : undefined;
  const running = Boolean(job && pending(job));
  const failed = job?.state === "failed" && job.action !== "uninstall";
  // 装好了、等重新探测把它挪到上面可选的一组：不再给按钮（重新检测后它已经不是「安装」了）
  const installed = job?.state === "succeeded" && Boolean(job.versionAfter);

  // 确认框关上后焦点放哪：等这一轮渲染完再放（提交时按钮在转圈、不可聚焦）。开始装了按钮就收起来，
  // 焦点留在这张卡片上，读屏接着念进度；没装成按钮还在，回到按钮上
  const [refocus, setRefocus] = useState(0);
  useEffect(() => {
    if (!refocus) return;
    const button = buttonRef.current;
    (button && !button.disabled ? button : cardRef.current)?.focus();
  }, [refocus]);

  const confirm = async () => {
    if (!info || !command) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await start(info, action, command);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmitting(false);
      setConfirming(false);
      setRefocus((count) => count + 1);
    }
  };

  // 一键装（升级）不了的原因：去设置里也能看到，这里只在悬停时提一句
  const manualReason = info?.nodeGap
    ? t("新版需要 Node {0}，这台电脑用的是 Node {1}。先升级 Node 再来。", {
        0: info.nodeGap.required,
        1: info.nodeGap.current,
      })
    : info?.plan?.kind === "manual"
      ? info.plan.reason
      : undefined;

  const button =
    running || installed ? null : command || detecting ? (
      failed ? null : (
        <Button
          ref={buttonRef}
          size="sm"
          className="provider-install"
          aria-label={
            action === "install" ? t("安装 {0}", { 0: label }) : t("升级 {0}", { 0: label })
          }
          aria-expanded={confirming}
          loading={detecting || Boolean(activity) || submitting}
          onClick={() => setConfirming(true)}
        >
          {action === "install" ? t("安装") : t("升级")}
        </Button>
      )
    ) : (
      <Tooltip
        content={
          manualReason ??
          (action === "install"
            ? t("这里不能一键安装，到设置里看看怎么装")
            : t("这里不能一键升级，到设置里看看怎么升级"))
        }
      >
        <Button
          size="sm"
          className="provider-install"
          aria-label={
            action === "install"
              ? t("去设置里安装 {0}", { 0: label })
              : t("去设置里升级 {0}", { 0: label })
          }
          onClick={() => openRuntimeSettings(provider)}
        >
          {action === "install" ? t("去安装") : t("去升级")}
          <Icon name="arrow-right" size={14} />
        </Button>
      </Tooltip>
    );

  return (
    <div
      ref={cardRef}
      className={`provider-missing-card${job || error ? " wide" : ""}`}
      data-provider={provider}
      tabIndex={-1}
      aria-busy={running || Boolean(activity)}
    >
      <span className="provider-monogram" aria-hidden="true">
        <RuntimeLogo provider={provider} />
      </span>
      <ProviderCopy
        name={label}
        description={tooOld ? cliTooOldShort(tooOld) : agentProviderDescriptions[provider]}
      />
      {button}
      {job && info && (
        <div className="provider-install-status">
          <JobStatus
            api={local}
            info={info}
            job={job}
            {...(failed && command && !activity
              ? { onRetry: () => start(info, action, command) }
              : {})}
          />
        </div>
      )}
      {error && <p className="provider-install-status settings-note error">{error}</p>}
      {confirming && info && command && (
        <CliConfirm
          name={info.name}
          action={action}
          command={command}
          anchorRef={buttonRef}
          busy={submitting}
          onConfirm={() => void confirm()}
          onCancel={() => {
            setConfirming(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

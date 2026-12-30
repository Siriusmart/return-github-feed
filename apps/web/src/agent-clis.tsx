import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  AgentCliAction,
  AgentCliInfo,
  AgentCliInstallation,
  AgentCliJob,
  AgentCliSource,
  AgentCliTool,
} from "@superhive/protocol";
import { ConfirmPopover } from "./confirm-popover";
import { confirmAction } from "./confirm-dialog";
import { copyTextToClipboard } from "./clipboard";
import { t } from "./i18n";
import { cliTooOldText, type AgentCliWithAgents, type LocalAgentsState } from "./local-agents";
import type { RuntimeConfigApi, RuntimeConfigSection } from "./runtime-config-panel";
import { hasRuntimeConfig } from "./runtime-credentials";
import "./styles/agent-clis.css";
import "./styles/runtime-config.css";
import { Button } from "./button";
import { Disclosure } from "./disclosure";
import { Icon } from "./app-icons";

/**
 * 这台电脑装了哪些 Agent CLI（只在 Server 所在电脑上的本机房主页面显示）：版本、安装位置与来源、
 * 有没有新版；只允许卸载服务端认出的托管版本。执行前把要在这台电脑上跑的命令原样给人确认。
 * 不同 CLI 可以同时进行（服务端最多同时跑 3 个，多的排队），同一个 CLI 有任务时它的按钮停用；
 * 进度只显示最近一行，失败显示输出末几行、可展开完整输出、可以单独重试，结束后自动重新检测。
 * 刷新页面时先取各 CLI 的当前任务，接着显示进度。
 */

export type AgentClisApi = Pick<
  LocalAgentsState,
  | "agentClis"
  | "agentCliCurrent"
  | "upgradeAgentCli"
  | "installAgentCli"
  | "uninstallAgentCli"
  | "refreshProviders"
  | "agentCliJob"
  | "act"
  | "runtimeCredentials"
> &
  RuntimeConfigApi;

export const JOB_POLL_MS = 1_000;

const SOURCE_LABELS: Record<AgentCliSource, string> = {
  nvm: "nvm",
  fnm: "fnm",
  mise: "mise",
  volta: "Volta",
  homebrew: "Homebrew",
  bun: "bun",
  pnpm: "pnpm",
  npm: "npm",
  native: "官方安装器",
  app: "应用内置",
  unknown: "来源不明",
};

/** 检测结果还没回来时（例如刷新后先恢复了进行中的任务）显示用的名字 */
export const TOOL_NAMES: Record<AgentCliTool, string> = {
  bee: "Bee",
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot CLI",
  opencode: "OpenCode",
  omp: "Oh My Pi",
  openclaw: "OpenClaw",
  gemini: "Gemini CLI",
  agy: "Antigravity CLI",
  grok: "Grok Build",
  qoder: "Qoder CLI",
  qodercn: "Qoder CLI (CN)",
  kimi: "Kimi Code",
  dsh: "DeepSeek Harness",
  qwen: "Qwen Code",
  codebuddy: "CodeBuddy Code",
  mcode: "MiniMax Code",
  hermes: "Hermes Agent",
  kiro: "Kiro CLI",
  picli: "pi",
};

const sourceLabel = (source: AgentCliSource) =>
  source === "native" || source === "app" || source === "unknown"
    ? t(SOURCE_LABELS[source])
    : SOURCE_LABELS[source];

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** 任务还没结束：排队、在跑，或者成功了但还没重新探测到版本 */
export const pending = (job: AgentCliJob) =>
  job.state === "queued" ||
  job.state === "running" ||
  (job.state === "succeeded" && job.versionAfter === undefined);

/** 接口返回的各 CLI 任务（老服务端只有 job 一个） */
export function jobsOf(result: { job: AgentCliJob | null; jobs?: AgentCliJob[] | undefined }) {
  return result.jobs ?? (result.job ? [result.job] : []);
}

/**
 * 合进页面已有的任务：服务端还没结束的接上进度；本页已经在跟的不覆盖（以本页轮询为准）；
 * 已经结束的旧结果不再翻出来。
 */
export function adoptJobs(
  current: Readonly<Record<string, AgentCliJob>>,
  incoming: readonly AgentCliJob[],
): Record<string, AgentCliJob> {
  let next: Record<string, AgentCliJob> | undefined;
  for (const job of incoming) {
    if (!pending(job)) continue;
    const mine = current[job.tool];
    if (mine && (mine.id === job.id || pending(mine))) continue;
    next ??= { ...current };
    next[job.tool] = job;
  }
  return next ?? (current as Record<string, AgentCliJob>);
}

/**
 * 按 JOB_POLL_MS 查所有没结束的任务；有任务结束时调 onSettled（重新检测），带上刚结束的那几个。
 * 设置里的卡片、状态栏和接入向导共用。
 */
export function useJobPolling(
  jobs: Readonly<Record<string, AgentCliJob>>,
  setJobs: (update: (current: Record<string, AgentCliJob>) => Record<string, AgentCliJob>) => void,
  agentCliJob: ((id: string) => Promise<AgentCliJob>) | undefined,
  onSettled: (finished: AgentCliJob[]) => void,
  onError: (reason: unknown) => void,
  paused = false,
) {
  const ids = Object.values(jobs)
    .filter(pending)
    .map((job) => job.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (!ids || !agentCliJob || paused) return;
    let stopped = false;
    const list = ids.split(",");
    const timer = window.setInterval(() => {
      void Promise.all(
        list.map((id) =>
          agentCliJob(id).then(
            (next) => next,
            (reason: unknown) => {
              if (!stopped) onError(reason);
              return undefined;
            },
          ),
        ),
      ).then((results) => {
        if (stopped) return;
        setJobs((current) => {
          let next = current;
          for (const job of results) {
            if (!job) continue;
            const mine = current[job.tool];
            if (mine && mine.id !== job.id) continue;
            next = next === current ? { ...current } : next;
            next[job.tool] = job;
          }
          return next;
        });
        const finished = results.filter((job): job is AgentCliJob => Boolean(job && !pending(job)));
        if (finished.length) onSettled(finished);
      });
    }, JOB_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [ids, agentCliJob, onSettled, onError, paused, setJobs]);
}

/**
 * 这个 CLI 的按钮做什么：没装是安装、装了是升级；offered 表示给不给按钮（有可执行的命令、Node 够新，
 * 并且有新版、查不到最新版或装了跑不起来）；reinstall：装了但跑不起来，走升级流程、文案按「重新安装」说。
 * 设置里的卡片和状态栏的运行时弹层共用。
 */
export function cliPlan(info: AgentCliInfo): {
  action: "install" | "upgrade";
  command: string | undefined;
  offered: boolean;
  reinstall: boolean;
} {
  const action = info.status === "notInstalled" ? "install" : "upgrade";
  const command = info.plan?.kind === "anchored" ? info.plan.command : undefined;
  const offered =
    Boolean(command) &&
    !info.nodeGap &&
    (action === "install" ||
      info.updateAvailable ||
      info.latest === null ||
      // 装了但跑不起来（比如网络慢、平台程序包没下载下来）：允许用同一条命令重新装一遍
      info.status === "broken");
  return { action, command, offered, reinstall: action === "upgrade" && info.status === "broken" };
}

/** 正在进行的是哪个工具的什么操作：已经拿到任务，或者刚点了确认、还在等服务端核对命令 */
/** reinstall：装了但跑不起来时走升级流程，文案按「重新安装」说 */
export type AgentCliActivity = {
  tool: string;
  name: string;
  action: AgentCliAction;
  reinstall?: boolean;
};
type Activity = AgentCliActivity;

export type AgentCliJobsApi = Pick<
  LocalAgentsState,
  | "agentClis"
  | "agentCliCurrent"
  | "agentCliJob"
  | "installAgentCli"
  | "upgradeAgentCli"
  | "uninstallAgentCli"
>;

/**
 * 各 CLI 的检测结果和安装、升级任务：先取进行中的任务接上进度，再取整份检测；start 执行确认过的命令，
 * 任务进行中轮询进度，有任务结束就重新检测一次（服务端已作废检测缓存），onSettled 拿到刚结束的任务。
 * 设置里的「已安装的 Agent CLI」和接入向导第 1 步没装的 Agent 共用。
 */
export function useAgentCliJobs(
  api: AgentCliJobsApi,
  onSettled?: (finished: AgentCliJob[]) => void,
) {
  const [tools, setTools] = useState<AgentCliWithAgents[]>();
  const [jobs, setJobs] = useState<Record<string, AgentCliJob>>({});
  const [starting, setStarting] = useState<Record<string, Activity>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const {
    agentClis,
    agentCliCurrent,
    agentCliJob,
    installAgentCli,
    upgradeAgentCli,
    uninstallAgentCli,
  } = api;
  const latestLoad = useRef(0);

  const adopt = useCallback((incoming: AgentCliJob[]) => {
    // 打开页面时有任务在跑：接着显示进度；已经结束的旧结果不再翻出来
    setJobs((current) => adoptJobs(current, incoming));
  }, []);

  const load = useCallback(
    async (refresh: boolean) => {
      // 其它 CLI 也能同时结束；较慢的旧检测不能把刚卸载的版本放回列表。
      const id = ++latestLoad.current;
      setLoading(true);
      setError(undefined);
      try {
        const result = await agentClis(refresh);
        if (id !== latestLoad.current) return;
        setTools(result.tools);
        adopt(jobsOf(result));
      } catch (reason) {
        if (id === latestLoad.current) setError(errorMessage(reason));
      } finally {
        if (id === latestLoad.current) setLoading(false);
      }
    },
    [agentClis, adopt],
  );

  useEffect(() => {
    // 当前任务先取：整份检测要几秒，进度不用等它
    // 取不到不影响检测：老服务端没有这个接口时等整份检测带回任务
    void Promise.resolve()
      .then(agentCliCurrent)
      .then(adopt, () => undefined);
    void load(false);
  }, [agentCliCurrent, adopt, load]);

  // 回调放进 ref：调用方每次渲染给新函数也不打断轮询
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const settled = useCallback(
    (finished: AgentCliJob[]) => {
      void load(false);
      settledRef.current?.(finished);
    },
    [load],
  );
  const onPollError = useCallback((reason: unknown) => setError(errorMessage(reason)), []);
  useJobPolling(jobs, setJobs, agentCliJob, settled, onPollError);

  const activities: Activity[] = [];
  for (const key of new Set([...Object.keys(starting), ...Object.keys(jobs)])) {
    const job = jobs[key];
    const activity =
      starting[key] ??
      (job && pending(job)
        ? {
            tool: job.tool,
            // 检测结果还没回来时（刷新后先恢复了进行中的任务）用内置的名字
            name: tools?.find((tool) => tool.tool === key)?.name ?? TOOL_NAMES[job.tool],
            action: job.action,
            // 升级前查不到版本就是重新安装（和进度行的判断一致）
            reinstall: job.action === "upgrade" && job.versionBefore === null,
          }
        : undefined);
    if (activity) activities.push(activity);
  }

  /** 执行页面确认过的命令；服务端拒绝时抛错，由调用方显示在按钮旁边 */
  const start = useCallback(
    async (info: AgentCliWithAgents, action: AgentCliAction, command: string) => {
      setStarting((current) => ({
        ...current,
        [info.tool]: {
          tool: info.tool,
          name: info.name,
          action,
          reinstall: action === "upgrade" && info.status === "broken",
        },
      }));
      try {
        const run = {
          install: installAgentCli,
          upgrade: upgradeAgentCli,
          uninstall: uninstallAgentCli,
        };
        const next = await run[action](info.tool, command);
        setJobs((current) => ({ ...current, [next.tool]: next }));
        if (!pending(next)) settled([next]);
      } finally {
        setStarting((current) => {
          const next = { ...current };
          delete next[info.tool];
          return next;
        });
      }
    },
    [installAgentCli, upgradeAgentCli, uninstallAgentCli, settled],
  );

  return { tools, jobs, loading, error, activities, load, start };
}

/** 列表上方的提示：正在做的是哪些 */
function activityText(activities: readonly Activity[]): string {
  if (activities.length > 1) {
    return t("正在处理 {0}，可以同时操作其它 CLI。", {
      0: activities.map((activity) => activity.name).join(t("、")),
    });
  }
  const activity = activities[0]!;
  const name = { 0: activity.name };
  if (activity.action === "uninstall") return t("正在卸载 {0}，可以同时操作其它 CLI。", name);
  return activity.action === "install"
    ? t("正在安装 {0}，可以同时操作其它 CLI。", name)
    : activity.reinstall
      ? t("正在重新安装 {0}，可以同时操作其它 CLI。", name)
      : t("正在升级 {0}，可以同时操作其它 CLI。", name);
}

export function AgentClisGroup({
  api,
  focusTool,
  focusSection,
  focusKey,
  revision,
  onOpenConfig,
}: {
  api: AgentClisApi;
  /** 从接入 Agent 弹窗跳过来时要看的那个 CLI：能配置就直接进它的配置，不能就滚过去并短暂突出 */
  focusTool?: AgentCliTool | undefined;
  /** 从总览跳过来：进配置时直接打开这一组 */
  focusSection?: RuntimeConfigSection | undefined;
  /** 每跳一次换一个值，同一个 CLI 再点也会重新处理 */
  focusKey?: number | undefined;
  /** 变了就重新读哪些 CLI 有配置、Bee 填没填 key（从配置详情回来时） */
  revision?: number | undefined;
  /** 点了卡片上的「配置」：进这个 CLI 的配置详情 */
  onOpenConfig: (info: AgentCliWithAgents, section?: RuntimeConfigSection) => void;
}) {
  const { tools, jobs, loading, error, activities, load, start } = useAgentCliJobs(
    api,
    (finished) => {
      if (finished.some((job) => job.action === "uninstall")) {
        void api.refreshProviders().catch(() => undefined);
      }
    },
  );
  const { runtimeCredentials } = api;
  // 没装的 CLI 只要有配置文件也给「配置」按钮
  const [configured, setConfigured] = useState<ReadonlySet<string>>(new Set());
  // 内置的 Bee 还没填 key：卡片上说一声，「配置」按钮突出
  const [beeNeedsKey, setBeeNeedsKey] = useState(false);
  useEffect(() => {
    void Promise.resolve()
      .then(runtimeCredentials)
      .then(
        (runtimes) => {
          setConfigured(
            new Set(runtimes.filter((runtime) => runtime.configured).map((r) => r.provider)),
          );
          const bee = runtimes.find((runtime) => runtime.provider === "bee");
          setBeeNeedsKey(Boolean(bee && !(bee.configured && bee.apiKey.set)));
        },
        () => undefined,
      );
  }, [runtimeCredentials, revision]);

  const canConfigure = useCallback(
    (tool: AgentCliWithAgents) =>
      hasRuntimeConfig(tool.tool) && (tool.status !== "notInstalled" || configured.has(tool.tool)),
    [configured],
  );

  // 跳过来的那个 CLI：每跳一次只处理一回（从配置返回列表时不再自己跳进去）
  const handledFocus = useRef<string>(undefined);
  const openConfig = useRef(onOpenConfig);
  openConfig.current = onOpenConfig;
  const flashTimer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  useEffect(() => {
    if (!focusTool || !tools) return;
    const marker = `${focusTool}:${focusKey ?? 0}`;
    if (handledFocus.current === marker) return;
    handledFocus.current = marker;
    const info = tools.find((tool) => tool.tool === focusTool);
    if (info && canConfigure(info)) {
      openConfig.current(info, focusSection);
      return;
    }
    const card = document.getElementById(`agent-cli-${focusTool}`);
    if (!card) return;
    card.scrollIntoView?.({ block: "center", behavior: "smooth" });
    card.classList.add("focused");
    card.focus({ preventScroll: true });
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => card.classList.remove("focused"), 2_000);
  }, [focusTool, tools, focusKey, focusSection, canConfigure]);

  return (
    <div className="settings-group">
      <div className="settings-section-heading agent-clis-heading">
        <div>
          <h4>{t("已安装的 Agent CLI")}</h4>
          <p>
            {t(
              "操作前会显示命令供你确认，最多同时处理 3 个 CLI。这里只能卸载 SuperHive 托管的版本。自行安装的 CLI 请用原来的安装方式卸载。",
            )}
          </p>
        </div>
        <Button
          size="sm"
          disabled={activities.length > 0}
          loading={loading}
          onClick={() => void load(true)}
        >
          <Icon name="refresh" size={16} />
          {t("重新检测")}
        </Button>
      </div>
      {activities.length > 0 && (
        <p className="settings-note" role="status">
          {activityText(activities)}
        </p>
      )}
      {!tools && loading && <CliDetecting />}
      {tools && (
        <div className="agent-cli-list" aria-busy={loading}>
          {/* 重新检测时列表还在，顶上一条细进度条说明在刷新 */}
          {loading && (
            <div className="agent-cli-refreshing" role="status" aria-label={t("正在重新检测…")} />
          )}
          {tools.map((tool) => (
            <AgentCliCard
              key={tool.tool}
              api={api}
              info={tool}
              job={jobs[tool.tool]}
              activity={activities.find((activity) => activity.tool === tool.tool)}
              configurable={canConfigure(tool)}
              needsSetup={tool.tool === "bee" && beeNeedsKey}
              onConfigure={() => onOpenConfig(tool)}
              onStart={(action, command) => start(tool, action, command)}
            />
          ))}
        </div>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/** 第一次检测还没回来：转圈、一句在做什么、几张卡片的灰色骨架，一眼看出要等一下 */
function CliDetecting() {
  return (
    <div className="agent-clis-detecting" role="status" aria-live="polite">
      <div className="agent-clis-detecting-head">
        <span className="runtime-spinner" aria-hidden="true" />
        <div>
          <strong>{t("正在检测这台电脑上的 Agent CLI…")}</strong>
          <small>{t("要逐个运行各 CLI 查版本和安装位置，通常要几秒，第一次可能更久。")}</small>
        </div>
      </div>
      <div className="agent-cli-skeletons" aria-hidden="true">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="agent-cli-skeleton">
            <span />
            <span />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 和服务端的 launchInstall 一致，登录 PATH 上没有时用排第一的兜底安装。 */
export function launchedCli(info: AgentCliInfo): AgentCliInstallation | undefined {
  return info.installations.find((install) => install.pathDefault) ?? info.installations[0];
}

function AgentCliCard({
  api,
  info,
  job,
  activity,
  configurable,
  needsSetup,
  onConfigure,
  onStart,
}: {
  api: AgentClisApi;
  info: AgentCliWithAgents;
  job: AgentCliJob | undefined;
  /** 含刚点了确认、还在核对命令的操作 */
  activity: Activity | undefined;
  configurable: boolean;
  /** 还没配好就用不了（内置 Bee 没填 key）：卡片上说一声，「配置」用主按钮 */
  needsSetup: boolean;
  onConfigure: () => void;
  onStart: (action: AgentCliAction, command: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const launched = launchedCli(info);
  const { action, command, offered, reinstall } = cliPlan(info);
  const mine = Boolean(activity);
  const updating = mine && activity?.action !== "uninstall";

  const confirm = async () => {
    if (!command) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await onStart(action, command);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSubmitting(false);
      setConfirming(false);
      buttonRef.current?.focus();
    }
  };

  const label = updating
    ? action === "install"
      ? t("正在安装…")
      : reinstall
        ? t("正在重新安装…")
        : t("正在升级…")
    : action === "install"
      ? t("安装")
      : reinstall
        ? t("重新安装")
        : info.updateAvailable && info.latest && info.latest !== info.version
          ? t("升级到 {0}", { 0: info.latest })
          : // 太旧、但查到的最新版就是装着的这版（例如官方脚本装的比 npm 上的新）：不写升到哪一版
            info.tooOld
            ? t("升级")
            : t("尝试升级");

  return (
    <section
      id={`agent-cli-${info.tool}`}
      className="agent-cli"
      aria-label={info.name}
      aria-busy={mine}
      tabIndex={-1}
    >
      <div className="agent-cli-head">
        <div className="agent-cli-title">
          <h5>{info.name}</h5>
          <StatusLine info={info} source={launched?.source} />
        </div>
        <div className="agent-cli-buttons">
          {configurable && (
            <Button
              size="sm"
              variant={needsSetup ? "primary" : "secondary"}
              className="agent-cli-configure"
              onClick={onConfigure}
            >
              {t("配置")}
              <Icon name="arrow-right" size={14} />
            </Button>
          )}
          {(offered || updating) && (
            <Button
              ref={buttonRef}
              size="sm"
              aria-expanded={confirming}
              disabled={mine || submitting}
              onClick={() => setConfirming(true)}
            >
              {updating && <span className="agent-cli-spinner" aria-hidden />}
              {label}
            </Button>
          )}
        </div>
      </div>
      {launched && launched.path !== info.uninstall?.path && (
        <small className="agent-cli-path">
          <code>{launched.path}</code>
          <span className="agent-cli-source">{sourceLabel(launched.source)}</span>
        </small>
      )}
      {info.uninstall && (
        <ManagedCli
          key={info.uninstall.command}
          info={info}
          plan={info.uninstall}
          busy={mine || submitting}
          onStart={onStart}
        />
      )}
      {info.builtin && (
        <small className="agent-cli-path">
          {t("随 Hive 安装和升级，配置在 {0}", { 0: "~/.superhive/bee" })}
        </small>
      )}
      {needsSetup && (
        <p className="settings-note warning">
          {t("还没填模型服务的 API key，Bee 现在用不了。点「配置」填一下。")}
        </p>
      )}
      {info.builtin && info.status === "broken" && !info.nodeGap && (
        <p className="settings-note warning">
          {t("这个 Hive 安装包里缺少内置的 Bee，重新安装 Hive 即可。")}
        </p>
      )}
      {launched && !launched.runnable && launched.error && (
        <>
          {/* 上面一行已经是红字的「装了但跑不起来」：这句只说明下面的输出是什么，不再用警示色 */}
          <p className="settings-note">
            {keepFlagsWhole(t("找到了这个命令，但运行 {0} 失败：", { 0: "--version" }))}
          </p>
          <pre className="agent-cli-output">{launched.error}</pre>
        </>
      )}
      {info.apiKeyEnv && info.status !== "notInstalled" && (
        <p className="settings-note warning">{apiKeyBillingNote(info.apiKeyEnv)}</p>
      )}
      {info.conflict && <Installations installations={info.installations} />}
      {info.tooOld && (
        <p className="settings-note warning">{cliTooOldText(info.name, info.tooOld)}</p>
      )}
      {info.nodeGap && (
        <p className="settings-note warning">
          {info.builtin
            ? t(
                "内置的 Bee 需要 Node {0}，跑 Agent 的是 Node {1}。升级 Node 后重启 Hive，或改用桌面版（自带新版 Node）。",
                {
                  0: info.nodeGap.required,
                  1: info.nodeGap.current,
                },
              )
            : t("新版需要 Node {0}，这台电脑用的是 Node {1}。先升级 Node 再来。", {
                0: info.nodeGap.required,
                1: info.nodeGap.current,
              })}
        </p>
      )}
      {info.plan?.kind === "manual" && (
        <p className="settings-note">
          {info.plan.reason}
          {info.plan.url && (
            <>
              {" "}
              <a href={info.plan.url} target="_blank" rel="noreferrer">
                {t("安装说明")}
              </a>
            </>
          )}
        </p>
      )}
      {action === "install" && info.binNotOnPath && (
        <p className="settings-note warning">
          {t("装好的命令会放在 {0}，这个目录不在登录终端的 PATH 里，装完要把它加进 PATH。", {
            0: info.binNotOnPath,
          })}
        </p>
      )}
      {mine && !(job && pending(job)) && (
        <div className="agent-cli-job" role="status">
          <span className="agent-cli-spinner" aria-hidden />
          <span>{t("正在核对命令…")}</span>
        </div>
      )}
      {job && !(mine && !pending(job)) && (
        <JobStatus
          api={api}
          info={info}
          job={job}
          {...(offered && command && !mine ? { onRetry: () => onStart(action, command) } : {})}
        />
      )}
      {confirming && command && (
        <CliConfirm
          name={info.name}
          action={action}
          command={command}
          reinstall={reinstall}
          anchorRef={buttonRef}
          busy={submitting}
          onConfirm={() => void confirm()}
          onCancel={() => {
            setConfirming(false);
            buttonRef.current?.focus();
          }}
        />
      )}
      {error && <p className="settings-note error">{error}</p>}
    </section>
  );
}

/** 卸载按钮跟着托管路径显示，另一份 CLI 是默认项时也能看清移除的是哪份。 */
function ManagedCli({
  info,
  plan,
  busy,
  onStart,
}: {
  info: AgentCliWithAgents;
  plan: NonNullable<AgentCliInfo["uninstall"]>;
  busy: boolean;
  onStart: (action: AgentCliAction, command: string) => Promise<void>;
}) {
  const [error, setError] = useState<string>();
  const active = info.agents.filter(({ status }) => status !== "stopped" && status !== "crashed");
  const uninstall = async (button: HTMLButtonElement, openingClick: MouseEvent) => {
    setError(undefined);
    const confirmed = await confirmAction({
      danger: true,
      openingClick,
      title: t("卸载 SuperHive 托管的 {0}？", { 0: info.name }),
      message: (
        <>
          {t("只移除这份 CLI，保留其他安装版本、配置和历史记录。")}
          <code className="agent-cli-command">{plan.path}</code>
          <CommandSteps action="uninstall" name={info.name} command={plan.command} />
        </>
      ),
      confirmLabel: t("卸载"),
    });
    // 等待确认时可能有新的检测结果，原来的入口已消失或有其它操作在跑。
    if (!confirmed || !button.isConnected || button.disabled) return;
    try {
      await onStart("uninstall", plan.command);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };
  return (
    <>
      <small className="agent-cli-path">
        <code>{plan.path}</code>
        <span className="agent-cli-source">{t("SuperHive 托管")}</span>
        <Button
          variant="ghost"
          tone="danger"
          size="sm"
          disabled={busy || active.length > 0}
          aria-haspopup="dialog"
          onClick={(event) => void uninstall(event.currentTarget, event.nativeEvent)}
        >
          {t("卸载")}
        </Button>
      </small>
      {active.length > 0 && (
        <p className="settings-note">
          {t("要卸载，请先在 {0} 的成员设置里点「下线」，再点「重新检测」。", {
            0: active.map((agent) => agent.name).join(t("、")),
          })}
        </p>
      )}
      {error && (
        <p className="settings-note error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/**
 * 安装、升级前的确认气泡：把要在这台电脑上跑的命令原样给人看，确认了才执行。
 * 设置里的卡片和接入向导第 1 步没装的 Agent 共用。
 */
export function CliConfirm({
  name,
  action,
  command,
  reinstall = false,
  anchorRef,
  busy,
  onConfirm,
  onCancel,
}: {
  name: string;
  action: AgentCliAction;
  command: string;
  reinstall?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmPopover
      ariaLabel={
        action === "install"
          ? t("确认安装 {0}", { 0: name })
          : reinstall
            ? t("确认重新安装 {0}", { 0: name })
            : t("确认升级 {0}", { 0: name })
      }
      title={
        action === "install"
          ? t("在这台电脑上安装 {0}", { 0: name })
          : reinstall
            ? t("在这台电脑上重新安装 {0}", { 0: name })
            : t("在这台电脑上执行升级命令")
      }
      message={
        <>
          <CommandSteps action={action} name={name} command={command} />
          {action === "upgrade" && (
            <span>
              {reinstall
                ? t("正在用 {0} 的 Agent 不会自动重启，装好后再手动重启。", { 0: name })
                : t("正在用 {0} 的 Agent 不会自动重启，升级完再手动重启。", { 0: name })}
            </span>
          )}
        </>
      }
      confirmLabel={action === "install" ? t("安装") : reinstall ? t("重新安装") : t("升级")}
      cancelLabel={t("取消")}
      anchorRef={anchorRef}
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

/**
 * 确认气泡里的命令：用 `||` 串起来的回退链拆成「先试 / 失败再用」几步，每步等宽、自动换行、
 * 太长可以滚动；上面一句话说明回退的含义。展示用，执行的仍是整条原样命令。
 */
export function CommandSteps({
  action,
  name,
  command,
}: {
  action: AgentCliAction;
  name: string;
  command: string;
}) {
  const steps = action === "uninstall" ? [command] : command.split(" || ");
  const script = steps[0]!.includes("curl -fsSL https://");
  const hint =
    steps.length > 1
      ? action === "install"
        ? t("先用官方安装脚本安装，失败了再自动改用 npm。")
        : t("先用 {0} 自带的升级命令，失败了再自动改用下一种方式。", { 0: name })
      : script
        ? t("会先把官方安装脚本下载到临时文件，再运行它。")
        : undefined;
  return (
    <>
      {hint && <span className="agent-cli-hint">{hint}</span>}
      <span>{t("将在这台电脑上运行：")}</span>
      {steps.length > 1 ? (
        <ol className="agent-cli-steps">
          {steps.map((step, index) => (
            <li key={index}>
              <span>{index === 0 ? t("先试") : t("失败再用")}</span>
              <code className="agent-cli-command">{step}</code>
            </li>
          ))}
        </ol>
      ) : (
        <code className="agent-cli-command">{command}</code>
      )}
    </>
  );
}

/**
 * 环境里有 ANTHROPIC_API_KEY 时 Hive 拉起的 Claude Code 按它计费：接入向导选中 Claude Code 时、
 * 设置里 Claude Code 的卡片上同一句话
 */
export function apiKeyBillingNote(name: string): string {
  return t(
    "这台电脑的环境里有 {0}，沿用终端配置时会按 API key 计费，不走订阅。要用订阅，请在「使用配置」中选「官方订阅」。",
    { 0: name },
  );
}

/**
 * 句子里的命令行参数（`--version` 这类）整个不折行：浏览器会在连字符后面断开，「--」留在行尾、
 * 「version」挪到下一行。命令输出原文里出现的参数也一样处理
 */
export function keepFlagsWhole(text: string): ReactNode {
  const parts = text.split(/(--[\w-]+)/);
  if (parts.length === 1) return text;
  return parts.map((part, index) =>
    index % 2 ? (
      <span key={index} className="nowrap">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/** 配置详情顶上：版本、新版，和命令行实际用的那一处安装位置 */
export function CliSummary({ info }: { info: AgentCliWithAgents }) {
  const launched = launchedCli(info);
  return (
    <span className="agent-cli-summary">
      <StatusLine info={info} source={launched?.source} />
      {launched && (
        <small className="agent-cli-path">
          <code>{launched.path}</code>
          <span className="agent-cli-source">{sourceLabel(launched.source)}</span>
        </small>
      )}
    </span>
  );
}

function StatusLine({
  info,
  source,
}: {
  info: AgentCliWithAgents;
  source: AgentCliSource | undefined;
}) {
  if (info.builtin) {
    return (
      <span className={`agent-cli-status${info.status === "broken" ? " broken" : ""}`}>
        {/* 跟着 Hive 升级，不单独写版本 */}
        {t("内置")}
        {info.status === "broken" ? ` · ${t("跑不起来")}` : ""}
      </span>
    );
  }
  if (info.status === "notInstalled") {
    return <span className="agent-cli-status muted">{t("未安装")}</span>;
  }
  const latest =
    info.latest === null
      ? t("查不到最新版")
      : info.updateAvailable && info.version && info.latest !== info.version
        ? t("有新版 {0}", { 0: info.latest })
        : info.updateAvailable
          ? t("最新版 {0}", { 0: info.latest })
          : t("已是最新");
  return (
    <span className={`agent-cli-status${info.status === "broken" ? " broken" : ""}`}>
      {info.status === "broken" ? t("装了但跑不起来") : (info.version ?? t("版本未知"))}
      {source !== "app" && (
        <span className={info.updateAvailable ? "agent-cli-update" : undefined}> · {latest}</span>
      )}
    </span>
  );
}

function Installations({ installations }: { installations: AgentCliInstallation[] }) {
  return (
    <Disclosure
      className="agent-cli-installs"
      summary={t("装了 {0} 处，版本或可用性不一致：命令行和 Agent 用的是标「默认」的那处", {
        0: installations.length,
      })}
    >
      <ul>
        {installations.map((install) => (
          <li key={install.realPath}>
            <code>{install.path}</code>
            <span>
              {install.runnable ? (install.version ?? t("版本未知")) : t("跑不起来")}
              {" · "}
              {sourceLabel(install.source)}
              {install.pathDefault ? ` · ${t("默认")}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

/** 「重启这 N 个 Agent」：一个个重启，最后一句话说结果。单个 CLI 的结果和批量更新的卡片共用 */
export function useRestartAgents(api: Pick<AgentClisApi, "act">) {
  const [restarting, setRestarting] = useState(false);
  const [result, setResult] = useState<string>();
  const restart = async (agents: readonly { id: string; name: string }[]) => {
    setRestarting(true);
    setResult(undefined);
    const failed: string[] = [];
    for (const agent of agents) {
      try {
        await api.act(agent.id, "restart");
      } catch {
        failed.push(agent.name);
      }
    }
    setRestarting(false);
    setResult(
      failed.length
        ? t("这些 Agent 没能重启：{0}", { 0: failed.join(t("、")) })
        : t("已重启 {0} 个 Agent", { 0: agents.length }),
    );
  };
  return { restarting, result, restart };
}

/** 只能手动升级时建议的命令、失败后的修复命令：等宽显示，旁边「复制」，复制后短暂显示「已复制」 */
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="cli-copy-command">
      <code className="agent-cli-command">{command}</code>
      <Button
        size="sm"
        variant="ghost"
        aria-label={t("复制命令")}
        onClick={() =>
          void copyTextToClipboard(command).then(
            () => {
              setFailed(false);
              setCopied(true);
            },
            () => setFailed(true),
          )
        }
      >
        {copied ? t("已复制") : failed ? t("复制失败") : t("复制")}
      </Button>
    </div>
  );
}

/** 失败后 CLI 的命令入口没了：给一条在终端里跑就能装回来的命令 */
export function RepairCommand({ job }: { job: AgentCliJob }) {
  if (!job.repairCommand) return null;
  return (
    <div className="agent-cli-repair">
      <CopyCommand command={job.repairCommand} />
    </div>
  );
}

/** npm 自动恢复只移动旧备份，留出可检查的路径。 */
export function NpmRecoveryBackup({ job }: { job: AgentCliJob }) {
  if (!job.recoveryBackup) return null;
  return (
    <Disclosure className="agent-cli-full-output" summary={t("已保留 npm 旧包备份")}>
      <pre className="agent-cli-output">{job.recoveryBackup}</pre>
    </Disclosure>
  );
}

/** 卡住、网络错误或安全恢复后服务端会自动重试：第几次 */
export function retryLabel(job: AgentCliJob): string | undefined {
  return job.attempt && job.attempt > 1 ? t("重试中（第 {0} 次）", { 0: job.attempt }) : undefined;
}

/** 失败时的完整输出：默认收起，点开在框里滚动看 */
export function JobOutput({ job }: { job: AgentCliJob }) {
  if (!job.output) return job.error ? <pre className="agent-cli-output">{job.error}</pre> : null;
  return (
    <Disclosure className="agent-cli-full-output" summary={t("查看完整输出")}>
      <pre className="agent-cli-output">{job.output}</pre>
    </Disclosure>
  );
}

export function JobStatus({
  api,
  info,
  job,
  onRetry,
}: {
  api: Pick<AgentClisApi, "act">;
  info: AgentCliWithAgents;
  job: AgentCliJob;
  /** 失败后单独再试一次（同一条已确认过的命令）；不给就不显示按钮 */
  onRetry?: () => Promise<void>;
}) {
  const { restarting, result: restartResult, restart } = useRestartAgents(api);
  const [retryError, setRetryError] = useState<string>();
  const live = info.agents.filter((agent) => agent.status !== "stopped");

  if (job.state === "queued") {
    return (
      <div className="agent-cli-job" role="status">
        <span className="agent-cli-queued" aria-hidden />
        <span>{t("排队中，等待其他 CLI 操作完成…")}</span>
      </div>
    );
  }

  if (pending(job)) {
    return (
      <div className="agent-cli-job" role="status">
        <span className="agent-cli-spinner" aria-hidden />
        <span>
          {retryLabel(job) ??
            (job.action === "uninstall"
              ? t("正在卸载…")
              : job.action === "install"
                ? t("正在安装…")
                : // 升级前查不到版本（装了但跑不起来）就是重新安装；老 Server 不带这个字段，按升级说
                  job.versionBefore === null
                  ? t("正在重新安装…")
                  : t("正在升级…"))}
        </span>
        {job.progress && <code className="agent-cli-progress">{job.progress}</code>}
      </div>
    );
  }

  if (job.state === "failed") {
    return (
      <div className="agent-cli-job failed" role="alert">
        <p>
          {job.action === "uninstall"
            ? t("卸载失败，{0}", { 0: job.reason ?? "" })
            : job.action === "install"
              ? t("安装失败：{0}", { 0: job.reason ?? "" })
              : t("升级失败：{0}", { 0: job.reason ?? "" })}
        </p>
        <RepairCommand job={job} />
        <NpmRecoveryBackup job={job} />
        {job.output && job.error && <pre className="agent-cli-output">{job.error}</pre>}
        <JobOutput job={job} />
        {onRetry && job.action !== "uninstall" && (
          <Button
            size="sm"
            className="agent-cli-retry"
            onClick={() => {
              setRetryError(undefined);
              onRetry().catch((reason: unknown) => setRetryError(errorMessage(reason)));
            }}
          >
            {t("再试一次")}
          </Button>
        )}
        {retryError && <p className="settings-note error">{retryError}</p>}
      </div>
    );
  }
  if (job.action === "uninstall") {
    return (
      <div className="agent-cli-job done" role="status">
        <p>{t("已卸载 SuperHive 托管的 {0}。", { 0: info.name })}</p>
      </div>
    );
  }
  if (job.action === "install") {
    return (
      <div className="agent-cli-job done" role="status">
        <p>
          {job.versionAfter
            ? t("已安装 {0} {1}。", { 0: info.name, 1: job.versionAfter })
            : t(
                "安装命令执行成功，但登录终端的 PATH 里还找不到 {0}。把它的目录加进 PATH 后重新检测。",
                {
                  0: info.name,
                },
              )}
        </p>
      </div>
    );
  }

  // 服务端按重新检测的版本定成败：版本没变的已经报成失败，这里只会是真的升上去了
  return (
    <div className="agent-cli-job done" role="status">
      <p>
        {job.versionBefore
          ? t("已升级到 {0}。", { 0: job.versionAfter ?? "" })
          : // 原来那一处跑不起来（查不到版本）时走的是重新安装
            t("已重新安装 {0} {1}。", { 0: info.name, 1: job.versionAfter ?? "" })}{" "}
        {info.agents.length
          ? t("用 {0} 的 Agent 重启后才用上新版：{1}", {
              0: info.name,
              1: info.agents.map((agent) => agent.name).join(t("、")),
            })
          : t("这台电脑上还没有用 {0} 的 Agent。", { 0: info.name })}
      </p>
      <NpmRecoveryBackup job={job} />
      {live.length > 0 && (
        <Button
          size="sm"
          className="agent-cli-restart"
          disabled={restarting}
          onClick={() => void restart(live)}
        >
          {restarting ? t("正在重启…") : t("重启这 {0} 个 Agent", { 0: live.length })}
        </Button>
      )}
      {restartResult && <p className="settings-note">{restartResult}</p>}
    </div>
  );
}

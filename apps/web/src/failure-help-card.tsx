import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentCliJob, AgentCliTool, Invocation } from "@superhive/protocol";
import { LoginRecovery } from "./login-recovery";
import { Button } from "./button";
import { ConfirmPopover } from "./confirm-popover";
import { CommandSteps, JobStatus, cliPlan, pending, useJobPolling } from "./agent-clis";
import { cliToolOf, type FailureAction, type FailureHelp } from "./failure-help";
import { useDiagnosticsActions } from "./diagnostics-context";
import type { AgentCliWithAgents, LocalAgentsState } from "./local-agents";
import { t } from "./i18n";
import "./styles/failure-help.css";

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/**
 * 原始报错上面的一句人话、怎么处理，加上能一键处理的按钮（升级 CLI、网络代理、运行时设置、换模型、看日志）。
 * leave：要打开别的弹窗前先关掉自己所在的弹窗（模态弹窗盖在最上层，不关的话新弹窗在它下面）。
 */
export function FailureHelpCard({
  help,
  provider,
  agentName,
  invocation,
  onSource,
  leave,
}: {
  help: FailureHelp;
  provider: string | undefined;
  agentName: string;
  invocation?: Invocation | undefined;
  onSource?: (() => void) | undefined;
  leave?: (() => void) | undefined;
}) {
  const actions = useDiagnosticsActions();
  const tool = cliToolOf(provider);
  const isLocal = Boolean(
    actions.local?.agents.some(
      (agent) => agent.name.toLocaleLowerCase() === agentName.toLocaleLowerCase(),
    ),
  );
  const then = (run: () => void) => () => {
    leave?.();
    run();
  };
  const button = (action: FailureAction) => {
    switch (action) {
      case "upgrade_cli":
      case "install_cli":
        return tool && isLocal && actions.local?.canManage ? (
          <CliFix key={action} local={actions.local} tool={tool} leave={leave} />
        ) : null;
      case "proxy":
        return actions.openProxySettings ? (
          <Button key={action} size="sm" onClick={then(actions.openProxySettings)}>
            {t("网络代理设置")}
          </Button>
        ) : null;
      case "runtime_settings":
        return tool && isLocal && actions.openRuntimeSettings ? (
          <Button key={action} size="sm" onClick={then(() => actions.openRuntimeSettings!(tool))}>
            {t("打开运行时设置")}
          </Button>
        ) : null;
      case "retry_model":
        return invocation?.status === "failed" && actions.retryWithModel ? (
          <Button key={action} size="sm" onClick={then(() => actions.retryWithModel!(invocation))}>
            {t("换个模型重试")}
          </Button>
        ) : null;
      case "logs":
        return isLocal && actions.openAgentLogs ? (
          <Button
            key={action}
            size="sm"
            variant="ghost"
            onClick={then(() => actions.openAgentLogs!(agentName))}
          >
            {t("查看日志")}
          </Button>
        ) : null;
    }
  };
  if (help.kind === "auth" && (tool === "claude" || tool === "codex")) {
    const local = actions.local;
    const agent =
      invocation &&
      local?.enabled &&
      local.canManage &&
      (local.mode === "local" || local.mode === "device")
        ? actions.managedAgentFor?.(invocation)
        : undefined;
    const canDiagnose = agent?.provider === tool;
    const diagnostics = canDiagnose ? help.actions.map(button).filter(Boolean) : [];
    return (
      <section className="failure-help" aria-label={t("这是什么问题")}>
        {canDiagnose &&
        local?.mode === "local" &&
        invocation?.status === "failed" &&
        !invocation.resolution &&
        actions.openRuntimeSettings ? (
          <LoginRecovery
            key={JSON.stringify([
              invocation?.id,
              invocation?.attempts,
              agent.id,
              agent.resolvedProfileId,
              agent.profilePendingRestart,
            ])}
            provider={tool}
            agent={agent}
            local={local}
            settings={then(() => actions.openRuntimeSettings!(tool))}
            onSource={onSource ?? leave}
          >
            {button("logs")}
          </LoginRecovery>
        ) : (
          <>
            <p className="failure-help-text">
              <strong>{help.tag}</strong>
              {t("请在运行这个 Agent 的电脑上检查接入配置。")}
            </p>
            {diagnostics.length > 0 && <div className="failure-help-actions">{diagnostics}</div>}
          </>
        )}
      </section>
    );
  }
  const buttons = help.actions.map(button).filter(Boolean);
  return (
    <section className="failure-help" aria-label={t("这是什么问题")}>
      <p className="failure-help-text">
        <strong>{help.tag}</strong>
        {help.text}
      </p>
      <p className="failure-help-fix">{help.fix}</p>
      {buttons.length > 0 && <div className="failure-help-actions">{buttons}</div>}
    </section>
  );
}

/**
 * 一键升级、安装这个 CLI：和设置里同一套（命令原样给人确认、服务端重新核对、进度、失败重试、升级后重启 Agent）。
 * 已是最新、或认不出安装来源不能一键做的，给「打开运行时设置」。
 */
function CliFix({
  local,
  tool,
  leave,
}: {
  local: LocalAgentsState;
  tool: AgentCliTool;
  leave?: (() => void) | undefined;
}) {
  const actions = useDiagnosticsActions();
  const [info, setInfo] = useState<AgentCliWithAgents>();
  const [jobs, setJobs] = useState<Record<string, AgentCliJob>>({});
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { agentClis, agentCliJob } = local;
  const load = useCallback(() => {
    agentClis(false).then(
      (result) => setInfo(result.tools.find((item) => item.tool === tool)),
      (reason: unknown) => setError(errorText(reason)),
    );
  }, [agentClis, tool]);
  useEffect(load, [load]);
  useJobPolling(jobs, setJobs, agentCliJob, load, (reason) => setError(errorText(reason)));
  if (!info) return null;
  const { action, command, offered, reinstall } = cliPlan(info);
  const job = jobs[tool];
  const settings = actions.openRuntimeSettings;
  const start = async (run: string) => {
    setSubmitting(true);
    setError(undefined);
    try {
      const next =
        action === "install"
          ? await local.installAgentCli(tool, run)
          : await local.upgradeAgentCli(tool, run);
      setJobs((current) => ({ ...current, [tool]: next }));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
      setConfirming(false);
    }
  };
  if (job) {
    return (
      <div className="failure-help-job">
        <JobStatus
          api={local}
          info={info}
          job={job}
          {...(offered && command && !pending(job) ? { onRetry: () => start(command) } : {})}
        />
      </div>
    );
  }
  if (!offered || !command) {
    // 已是最新、Node 不够新、认不出来源：一键做不了，去设置里看原因
    return (
      <>
        <span className="failure-help-note">
          {info.status === "ok" && !info.updateAvailable && info.version
            ? t("{0} 已是最新（{1}）", { 0: info.name, 1: info.version })
            : t("{0} 不能一键处理", { 0: info.name })}
        </span>
        {settings && (
          <Button
            size="sm"
            onClick={() => {
              leave?.();
              settings(tool);
            }}
          >
            {t("打开运行时设置")}
          </Button>
        )}
      </>
    );
  }
  const label =
    action === "install"
      ? t("安装 {0}", { 0: info.name })
      : reinstall
        ? t("重新安装 {0}", { 0: info.name })
        : info.latest
          ? t("升级 {0} 到 {1}", { 0: info.name, 1: info.latest })
          : t("升级 {0}", { 0: info.name });
  return (
    <>
      <Button
        ref={buttonRef}
        size="sm"
        variant="primary"
        disabled={submitting}
        aria-expanded={confirming}
        onClick={() => setConfirming((open) => !open)}
      >
        {label}
      </Button>
      {error && <span className="failure-help-note error">{error}</span>}
      {confirming && (
        <ConfirmPopover
          ariaLabel={label}
          title={label}
          message={
            <>
              <CommandSteps action={action} name={info.name} command={command} />
              <span>
                {t("正在用 {0} 的 Agent 不会自动重启，做完再手动重启。", { 0: info.name })}
              </span>
            </>
          }
          confirmLabel={action === "install" ? t("安装") : reinstall ? t("重新安装") : t("升级")}
          cancelLabel={t("取消")}
          anchorRef={buttonRef}
          busy={submitting}
          onConfirm={() => void start(command)}
          onCancel={() => {
            setConfirming(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

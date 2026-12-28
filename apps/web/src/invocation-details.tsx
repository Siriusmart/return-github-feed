import { InvocationUsage } from "./usage";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { explainInvocationState, type Invocation, type TraceStep } from "@superhive/protocol";
import { AvatarGlyph } from "./avatar";
import { recentActivity, stateExplanation } from "./invocation-state";
import { TraceLog } from "./live-trace";
import "./styles/invocation-details.css";
import { t } from "./i18n";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { Icon } from "./app-icons";
import { canReportInvocation, invocationFailureHelp } from "./failure-help";
import { FailureHelpCard } from "./failure-help-card";
import { useDiagnosticsActions } from "./diagnostics-context";
import { Disclosure } from "./disclosure";
import {
  fullMessageTime,
  messageTimeLabel,
  useTimeOptions,
  type TimeOptions,
} from "./message-time";
import { TimeText } from "./time-text";

function activeElement(): Element | null {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
}

/** 精确到秒的时间：今天的只写时分秒，别的天带上哪天（昨天 23:59:58），悬停看完整日期 */
function Timestamp({
  value,
  options,
  inSentence = false,
}: {
  value: string;
  options: TimeOptions;
  /** 嵌在句子中间（「发生于 昨天 23:59:58」）：英文的 yesterday 小写 */
  inSentence?: boolean;
}) {
  const withSeconds = { ...options, seconds: true, inSentence };
  return (
    <Tooltip content={fullMessageTime(value, withSeconds)}>
      <time dateTime={value}>
        <TimeText iso={value} options={withSeconds} />
      </time>
    </Tooltip>
  );
}

/** 同步状态和执行结果分开：基于正确版本执行的测试也可能失败。 */
export function GitRevision({
  invocation,
  full = false,
}: {
  invocation: Invocation;
  full?: boolean;
}) {
  const task = invocation.gitHandoff;
  if (!task) return null;
  const status = invocation.gitHead
    ? t("Git 已检出")
    : invocation.status === "running"
      ? t("Git 同步中")
      : invocation.status === "failed"
        ? t("Git 同步失败")
        : t("Git 未检出");
  if (!full)
    return (
      <span className="invocation-progress">
        {status} · {task.sha.slice(0, 10)}
      </span>
    );
  return (
    <div className="invocation-details-git">
      <strong>{status}</strong>
      <code>{task.branch}</code>
      <code>{t("目标 {0}", { 0: task.sha })}</code>
      {invocation.gitHead && <code>{t("实际 {0}", { 0: invocation.gitHead })}</code>}
      {task.excluded > 0 && <span>{t("未同步的本地改动文件数：{0}", { 0: task.excluded })}</span>}
    </div>
  );
}

/** 消息预览只来自这个房间里可见的原消息、进度及回复。 */
export type InvocationContext = {
  from: string;
  title: string;
  seq?: number;
  attachments?: number;
  reply?: string;
  progress?: { text: string; at: string };
  allowRawProgress: boolean;
  question?: string;
  locateQuestion?: () => void;
  pending?: { id: string; kind: "approval" | "question"; text: string; at: string };
};

function ActivityLine({
  label,
  text,
  at,
  options,
  code,
}: {
  code?: boolean;
  label: string;
  text: string;
  at?: string;
  options: TimeOptions;
}) {
  return (
    <div className="invocation-details-activity">
      <div className="invocation-details-activity-head">
        <strong>{label}</strong>
        {at && <Timestamp value={at} options={options} />}
      </div>
      <Tooltip content={text} overflowOnly>
        <p className="invocation-details-excerpt">{code ? <code>{text}</code> : text}</p>
      </Tooltip>
    </div>
  );
}

/** 状态的色调：进行中、完成、需要留意、已停止 */
function statusTone(invocation: Invocation): "active" | "done" | "attention" | "muted" {
  switch (invocation.status) {
    case "queued":
    case "running":
    case "cancelling":
      return "active";
    case "completed":
      return "done";
    case "cancelled":
      return "muted";
    default:
      return "attention";
  }
}

export function InvocationDetails({
  invocation,
  context,
  avatar,
  onSource,
  onQuestion,
  steps,
  label,
  agentOnline,
  provider,
  connectionState,
  delegation,
  others,
  onClose,
  onJump,
  onOpenTerminal,
  onViewChanges,
}: {
  /** 在终端里接着这个 Agent 的会话（本机 Agent 才有） */
  onOpenTerminal?: () => void;
  /** 打开「代码」面板看这个 Agent 的改动（能看工作区的人才有） */
  onViewChanges?: () => void;
  invocation: Invocation;
  context?: InvocationContext;
  avatar?: string;
  onSource?: () => void;
  onQuestion?: () => void;
  /** 同房间的其它调用：解释排队时排在谁后面 */
  others?: readonly Invocation[];
  /** 执行过程（房主和获准看过程的访客的页面有） */
  steps?: TraceStep[] | undefined;
  /** 委派关系：上游是谁派来的，下游派出了哪些子任务 */
  delegation?: { upstream?: string; downstream: string[]; continuation?: string } | undefined;
  label: string;
  agentOnline: boolean;
  /** 这个 Agent 的运行时（报错翻成人话、给 CLI 升级按钮用） */
  provider?: string | undefined;
  connectionState?: "online" | "connecting" | "offline";
  onClose: () => void;
  onJump?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const navigating = useRef(false);
  const navigate = (action: () => void) => () => {
    navigating.current = true;
    action();
  };
  const descriptionId = useId();
  const [now, setNow] = useState(Date.now);
  // 弹窗跨零点开着：「23:59:58」过了零点变成「昨天 23:59:58」
  const timeOptions = useTimeOptions();
  const runtime = invocation.runtime;
  const error = runtime?.lastError;
  const diagnostics = useDiagnosticsActions();
  const help = invocationFailureHelp(invocation, provider);
  const report =
    diagnostics.report && canReportInvocation(invocation) ? diagnostics.report : undefined;
  const inProgress = ["queued", "running", "cancelling"].includes(invocation.status);
  const terminalAt = invocation.finishedAt ?? (!inProgress ? invocation.updatedAt : undefined);
  const elapsed = Math.max(
    0,
    Math.floor(
      ((terminalAt ? Date.parse(terminalAt) : now) -
        Date.parse(invocation.startedAt ?? invocation.createdAt)) /
        1000,
    ),
  );
  const snapshot =
    connectionState === "connecting"
      ? t("正在重连 · 显示最近快照")
      : connectionState === "offline"
        ? t("连接已断开 · 显示最近快照")
        : undefined;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const trigger = activeElement();
    const scope = trigger?.getRootNode();
    const id = trigger?.closest<HTMLElement>(".invocation-chip")?.dataset.invocationId;
    const dialog = ref.current;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (dialog?.showModal) dialog.showModal();
    else dialog?.setAttribute("open", "");
    dialog?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      dialog?.close?.();
      document.body.style.overflow = overflow;
      // 主动跳转由消息列表接管焦点。补拉时即使浏览器自动回焦，也不能让回车再次打开详情。
      if (navigating.current) {
        if (trigger instanceof HTMLElement && activeElement() === trigger) trigger.blur();
        return;
      }
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      } else if (id && (scope instanceof ShadowRoot || scope instanceof Document)) {
        // 等待或结束后详情入口会移到另一张卡片。
        const row = [...scope.querySelectorAll<HTMLElement>(".invocation-chip")].find(
          (item) => item.dataset.invocationId === id,
        );
        row?.querySelector<HTMLElement>(".invocation-summary")?.focus({ preventScroll: true });
      }
    };
  }, []);

  const state = explainInvocationState({ invocation, agentOnline, others: others ?? [], now });
  const activity = recentActivity(invocation, steps, context?.progress, context?.allowRawProgress);
  const pending = context?.pending;
  const explanation =
    pending && state.code !== "running_offline"
      ? undefined
      : stateExplanation(state, invocation, activity, now);
  const warning = explanation?.tone === "warning" || (error && !error.recoveredAt);
  const tone = inProgress && warning ? "attention" : statusTone(invocation);
  const detail =
    invocation.detail !== label &&
    invocation.detail !== activity.note?.text &&
    !(context?.question && invocation.detailText?.key === "invocation.waitingAnswer")
      ? invocation.detail
      : undefined;
  const showActivity =
    invocation.status === "running" ||
    invocation.status === "failed" ||
    invocation.status === "timed_out" ||
    invocation.status === "cancelling";
  const question = pending?.text ?? context?.question;
  let caption = label;
  if (state.code === "running_offline") caption = t("已断线");
  else if (pending) caption = pending.kind === "approval" ? t("等待确认") : label;
  else if (invocation.status === "running" && error && !error.recoveredAt)
    caption = error.code === 429 ? t("被限流") : t("API 异常{0}", { 0: "" });
  else if (
    invocation.status === "running" &&
    !activity.lastAt &&
    !activity.operation &&
    (!activity.note || activity.heartbeatOnly) &&
    !detail
  )
    caption = t("进度未知");
  const capability =
    runtime?.observability === "full"
      ? t("完整事件能力")
      : runtime?.observability === "partial"
        ? t("部分事件可见")
        : t("仅心跳 / 未接入事件");
  return createPortal(
    <dialog
      ref={ref}
      className="invocation-details"
      aria-label={t("调用详情")}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header className="invocation-details-header">
        <span className="avatar agent" aria-hidden="true">
          <AvatarGlyph
            type="agent"
            name={invocation.agentName}
            avatar={avatar}
            provider={provider}
          />
        </span>
        <div className="invocation-details-identity" id={descriptionId}>
          <Tooltip content={invocation.agentName} overflowOnly>
            <strong className="invocation-details-name">{invocation.agentName}</strong>
          </Tooltip>
          <span className="invocation-details-state" data-tone={tone} role="status">
            {caption}
          </span>
        </div>
        {Number.isFinite(elapsed) && (
          <Tooltip content={inProgress ? t("已用时间") : t("本次耗时")}>
            <span className="invocation-details-elapsed">
              <Icon name="clock" size={14} />
              {t("{0} 分 {1} 秒", { 0: Math.floor(elapsed / 60), 1: elapsed % 60 })}
            </span>
          </Tooltip>
        )}
        <IconButton
          className="invocation-details-close"
          label={t("关闭调用详情")}
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </IconButton>
      </header>
      <div className="invocation-details-content">
        <div className="invocation-details-task">
          {context?.title && (
            <Tooltip content={context.title} overflowOnly>
              <h2 className="invocation-details-excerpt">{context.title}</h2>
            </Tooltip>
          )}
          <div className="invocation-details-origin">
            <span>{context?.from ?? t("{0} 发起", { 0: invocation.requesterName })}</span>
            {onSource && (
              <Button variant="link" onClick={navigate(onSource)}>
                {t("原消息 #{0}", { 0: context?.seq })}
              </Button>
            )}
            {context?.attachments ? (
              <span>
                <Icon name="paperclip" size={13} />
                {t("{0} 个附件", { 0: context.attachments })}
              </span>
            ) : null}
            {invocation.attempts > 1 && <span>{t("第{0}次", { 0: invocation.attempts })}</span>}
          </div>
        </div>
        <GitRevision invocation={invocation} full />
        {snapshot && <p className="invocation-details-snapshot">{snapshot}</p>}
        {explanation && (
          <section
            className={`invocation-details-why ${explanation.tone}`}
            aria-label={t("为什么是这个状态")}
          >
            <Icon name={explanation.tone === "warning" ? "alert" : "activity"} size={17} />
            <p>{explanation.text}</p>
          </section>
        )}
        {question && (
          <ActivityLine
            label={pending?.kind === "approval" ? t("权限申请") : t("待回答的问题")}
            text={question}
            at={pending?.at}
            options={timeOptions}
          />
        )}
        {context?.reply && invocation.status === "completed" && (
          <ActivityLine label={t("回复摘要")} text={context.reply} options={timeOptions} />
        )}
        {/* 认得出的报错先说一句人话、给处理按钮；原始报错照旧留在下面 */}
        {help && (
          <FailureHelpCard
            help={
              !inProgress && help.kind === "rate_limited"
                ? { ...help, fix: t("这次请求已结束，请稍后重试。") }
                : help
            }
            provider={provider}
            agentName={invocation.agentName}
            invocation={invocation}
            onSource={onSource && navigate(onSource)}
            leave={onClose}
          />
        )}
        {detail && !help && <p className="invocation-details-callout">{detail}</p>}
        {invocation.resolution && (
          <p className="invocation-details-callout">
            {invocation.resolution.kind === "dismissed"
              ? t("{0}已忽略", { 0: invocation.resolution.by ?? "" })
              : (invocation.resolution.note ?? t("已被后续处理取代"))}
          </p>
        )}
        {error && (
          <section
            className={`invocation-details-notice ${error.recoveredAt ? "recovered" : "warning"}`}
            aria-label={t("最近 API 异常")}
          >
            <strong>
              {error.recoveredAt ? t("最近异常 · 已收到恢复证据") : t("最近异常 · 尚未确认恢复")}
              {error.code ? ` · HTTP ${error.code}` : ""}
            </strong>
            <p>
              {t("发生于")} <Timestamp value={error.at} options={timeOptions} inSentence />
              {error.retryAttempt && t("，记录到第 {0} 次重试", { 0: error.retryAttempt })}
            </p>
            {!error.recoveredAt && error.nextRetryAt && inProgress && (
              <p>
                {t("预计 {0} 重试，尚未确认。", {
                  0: messageTimeLabel(error.nextRetryAt, {
                    ...timeOptions,
                    seconds: true,
                    inSentence: true,
                  }),
                })}
              </p>
            )}
          </section>
        )}
        {showActivity && (activity.operation || activity.note) && (
          <section className="invocation-details-recent" aria-label={t("最近进展")}>
            {activity.note && (
              <ActivityLine
                label={activity.heartbeatOnly ? t("上次进展") : t("进度消息")}
                {...activity.note}
                options={timeOptions}
              />
            )}
            {activity.operation && (
              <ActivityLine
                {...activity.operation}
                label={activity.operation.label ?? t("最近操作")}
                code={!!activity.operation.label}
                options={timeOptions}
              />
            )}
          </section>
        )}
        {steps?.length ? (
          // 过程主要在对话流的卡片里看；这里收起放完整时间线，免得同一份内容摆两遍
          <Disclosure
            className="invocation-details-trace"
            summary={t("完整执行过程（{0} 步）", { 0: steps.length })}
          >
            <TraceLog invocation={invocation} steps={steps} />
          </Disclosure>
        ) : null}
        {invocation.usage && (
          <Disclosure className="invocation-details-usage" summary={t("用量与费用")}>
            <InvocationUsage usage={invocation.usage} />
          </Disclosure>
        )}
        {delegation && (
          <section aria-label={t("委派关系")}>
            <h3>{t("委派关系")}</h3>
            <dl className="invocation-details-delegation">
              {delegation.upstream && (
                <div>
                  <dt>{t("来源")}</dt>
                  <dd>{delegation.upstream}</dd>
                </div>
              )}
              {delegation.continuation && (
                <div>
                  <dt>{t("结果回执")}</dt>
                  <dd>{delegation.continuation}</dd>
                </div>
              )}
              {delegation.downstream.length > 0 && (
                <div>
                  <dt>{t("派出的子任务")}</dt>
                  <dd>
                    <ul>
                      {delegation.downstream.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </dd>
                </div>
              )}
            </dl>
          </section>
        )}
        <Disclosure className="invocation-details-metadata" summary={t("技术细节")}>
          <dl className="invocation-details-stats">
            <div>
              <dt>{t("观测能力")}</dt>
              <dd>{capability}</dd>
            </div>
            {runtime?.lastProgressAt && (
              <div>
                <dt>{t("最近执行进展")}</dt>
                <dd>
                  <Timestamp value={runtime.lastProgressAt} options={timeOptions} />
                </dd>
              </div>
            )}
            {runtime?.lastHeartbeatAt && (
              <div>
                <dt>{t("Bridge 最近回报")}</dt>
                <dd>
                  <Timestamp value={runtime.lastHeartbeatAt} options={timeOptions} />
                </dd>
              </div>
            )}
            {runtime?.lastRuntimeEventAt && (
              <div>
                <dt>{t("最近 Runtime 事件")}</dt>
                <dd>
                  <Timestamp value={runtime.lastRuntimeEventAt} options={timeOptions} />
                </dd>
              </div>
            )}
            <div>
              <dt>{t("最后更新")}</dt>
              <dd>{fullMessageTime(invocation.updatedAt, { ...timeOptions, seconds: true })}</dd>
            </div>
            <div>
              <dt>{t("调用 ID")}</dt>
              <dd>{invocation.id}</dd>
            </div>
          </dl>
          {help && detail && <p className="invocation-details-callout">{detail}</p>}
        </Disclosure>
      </div>
      {(onJump || onQuestion || onOpenTerminal || onViewChanges || report) && (
        <footer className="invocation-details-footer dialog-actions">
          {report && (
            <Tooltip content={t("带上这次的报错、Agent 和运行时版本、日志，提交前可以逐项取消")}>
              <Button
                variant="ghost"
                className="dialog-actions-start"
                onClick={() => {
                  onClose();
                  report({ kind: "invocation", invocation });
                }}
              >
                {t("反馈这个问题")}
              </Button>
            </Tooltip>
          )}
          {onViewChanges && (
            <Tooltip content={t("在「代码」面板里打开它的任务线，看它改了什么")}>
              <Button onClick={onViewChanges}>
                <Icon name="files" size={15} />
                {t("看改动")}
              </Button>
            </Tooltip>
          )}
          {onOpenTerminal && (
            <Tooltip
              content={
                invocation.status === "running" || invocation.status === "cancelling"
                  ? t("它正在执行：打开后能看到到目前为止的会话记录，别在终端里发消息")
                  : t("在终端里接着它在这个房间的会话")
              }
            >
              <Button onClick={onOpenTerminal}>
                <Icon name="terminal" size={15} />
                {t("在终端打开会话")}
              </Button>
            </Tooltip>
          )}
          {onQuestion ? (
            <Button variant="primary" onClick={navigate(onQuestion)}>
              {pending?.kind === "approval" ? t("查看申请") : t("查看提问")}
            </Button>
          ) : (
            onJump && (
              <Button variant="primary" onClick={navigate(onJump)}>
                {t("查看回复")}
              </Button>
            )
          )}
        </footer>
      )}
    </dialog>,
    document.body,
  );
}

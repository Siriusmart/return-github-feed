import type { ReactNode } from "react";
import type { Invocation, TraceStep } from "@superhive/protocol";
import { t } from "./i18n";
import { useTraceClock } from "./live-trace";
import { fullTimeRange, type TimeOptions } from "./message-time";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import type { TimelineEntry } from "./timeline";
import { TraceRecapBody, traceRecapParts, withoutFinalReply } from "./thinking-card";
import { compactReceiptMeta, turnProcessSummary } from "./turn-fold";

/**
 * 同轮 Agent 过程折叠栏：挂在 Agent 最终回复正上方，把本轮的进度消息、委派卡与内存执行过程
 * 收拢成一行可展开摘要。刷新页面后内存过程消失，进度与委派摘要仍保留并可点开查看原文。
 */
export function TurnProcessBar({
  hostMessageId,
  agentName,
  processEntries,
  invocation,
  traceSteps,
  replyText,
  traceAllowed,
  open,
  onToggle,
  timeOptions,
  children,
}: {
  hostMessageId: string;
  agentName: string;
  processEntries: readonly TimelineEntry[];
  invocation?: Invocation | undefined;
  traceSteps?: readonly TraceStep[] | undefined;
  replyText?: string | undefined;
  traceAllowed: boolean;
  open: boolean;
  onToggle: () => void;
  timeOptions: TimeOptions;
  children: ReactNode;
}) {
  const { progressCount, delegationCount, from, to } = turnProcessSummary(processEntries);
  const visibleTrace =
    traceAllowed && invocation && traceSteps?.length
      ? withoutFinalReply(traceSteps, replyText)
      : [];
  const now = useTraceClock(invocation);
  const recap = invocation ? traceRecapParts(invocation, visibleTrace, now) : undefined;
  const summaryParts = [
    recap?.outcome,
    progressCount > 0 ? t("{0} 条进度", { 0: progressCount }) : undefined,
    delegationCount > 0 ? t("{0} 次委派", { 0: delegationCount }) : undefined,
    recap?.traceText,
    recap?.durationText,
  ].filter((part): part is string => Boolean(part));
  const summary = summaryParts.join(" · ");
  const range = from && to ? fullTimeRange(from, to, timeOptions) : undefined;
  const tooltip = [range, summary, open ? t("点击收起本轮过程") : t("点击展开本轮的进度与委派")]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      className={`turn-fold${open ? " open" : ""}`}
      data-turn-host={hostMessageId}
      data-invocation-id={invocation?.id}
    >
      <Tooltip content={tooltip}>
        <Pressable className="turn-fold-toggle" aria-expanded={open} onClick={onToggle}>
          <span className="turn-fold-caret" aria-hidden="true">
            ▸
          </span>
          <span className="turn-fold-title">{t("{0} 的过程", { 0: agentName })}</span>
          {summary && <span className="turn-fold-summary">· {summary}</span>}
        </Pressable>
      </Tooltip>
      {open && (
        <div className="turn-fold-body">
          {children}
          {invocation && visibleTrace.length > 0 && (
            <div className="turn-fold-trace">
              <TraceRecapBody
                invocation={invocation}
                steps={traceSteps ?? []}
                replyText={replyText}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 紧邻结果消息的紧凑子任务回执：并入结果消息下方的一行状态标（如「已交回给 @rd-agy2 · #26953」），
 * 点开原地展开原回执消息，跳转定位到回执序号时自动展开。
 */
export function MergedReceiptFold({
  hostMessageId,
  receiptEntries,
  atEnd,
  open,
  onToggle,
  surfacedInvocations,
  children,
}: {
  hostMessageId: string;
  receiptEntries: readonly TimelineEntry[];
  atEnd: boolean;
  open: boolean;
  onToggle: () => void;
  /** 收起态下需要直接露出的回执下游调用状态（排队、失败、待决定或无回复） */
  surfacedInvocations?: ReactNode;
  children: ReactNode;
}) {
  const first = receiptEntries[0];
  if (!first) return null;
  const meta = compactReceiptMeta(first.message);
  if (!meta) return null;
  const nonCompletedStatus =
    meta.status &&
    meta.statusKey !== "receipt.status.completed" &&
    meta.status !== t("已完成") &&
    meta.status !== "Completed"
      ? meta.status
      : undefined;
  const label = nonCompletedStatus
    ? t("已交回给 @{0} · {1}", { 0: meta.requester, 1: nonCompletedStatus })
    : t("已交回给 @{0}", { 0: meta.requester });
  const seqs = receiptEntries.map(({ message }) => `#${message.seq}`).join(t("、"));
  const tooltip = [
    t("子任务回执 {0}", { 0: seqs }),
    meta.task ? t("委派：{0}", { 0: meta.task }) : undefined,
    open ? t("点击收起原回执") : t("点击展开原回执"),
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      className={`message-receipt-fold${open ? " open" : ""}`}
      data-receipt-host={hostMessageId}
      data-tail={(atEnd && !open) || undefined}
    >
      <Tooltip content={tooltip}>
        <Pressable
          className="message-receipt-toggle"
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <span className="message-receipt-caret" aria-hidden="true">
            ▸
          </span>
          <span className="message-receipt-label">{label}</span>
          <span className="message-receipt-seq">{seqs}</span>
        </Pressable>
      </Tooltip>
      {!open && surfacedInvocations}
      {open && <div className="message-receipt-body">{children}</div>}
    </div>
  );
}

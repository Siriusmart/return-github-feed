import type { ReactNode } from "react";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import { fullTimeRange, timeRangeLabel, type TimeOptions } from "./message-time";
import { Pressable } from "./pressable";
import {
  formatScheduleMetaRepeat,
  scheduleFoldSummary,
  type ScheduleBadgeTone,
  type ScheduleRun,
  type ScheduleTriggerMeta,
} from "./schedule-fold";
import { Tooltip } from "./tooltip";

/**
 * 单条定时触发消息（kind="schedule"）的紧凑可展开系统卡：
 * 收起态只露一行「短标题 · @Agent · 第 N 次 · 状态 · 展开」，把给 Agent 看的防注入指令与任务 ID 收在展开详情里。
 */
export function ScheduleTriggerCard({
  meta,
  status,
  open,
  collapsible,
  shareMode,
  onToggle,
  onJumpOrigin,
  children,
}: {
  meta: ScheduleTriggerMeta;
  status?: { label: string; tone: ScheduleBadgeTone } | undefined;
  open: boolean;
  collapsible: boolean;
  shareMode: boolean;
  onToggle: () => void;
  onJumpOrigin?: (() => void) | undefined;
  children: ReactNode;
}) {
  const repeatText = formatScheduleMetaRepeat(meta);
  const expanded = open || !collapsible;
  const collapsedTooltip = [
    meta.title,
    meta.runAt ? t("计划 {0}", { 0: meta.runAt }) : undefined,
    repeatText,
    meta.requester ? t("Hive 代 {0} 发出", { 0: meta.requester }) : undefined,
    !shareMode ? t("点击展开完整定时说明") : undefined,
  ]
    .filter(Boolean)
    .join("\n");

  const summaryContent = (
    <>
      {collapsible && (
        <span className="schedule-card-caret" aria-hidden="true">
          ▸
        </span>
      )}
      <span className="schedule-card-title">{meta.title}</span>
      {meta.agent && <span className="schedule-card-agent">@{meta.agent}</span>}
      {!expanded && meta.occurrence !== undefined && (
        <span className="schedule-card-occurrence">{t("第 {0} 轮", { 0: meta.occurrence })}</span>
      )}
      {status && <span className={`schedule-card-status ${status.tone}`}>{status.label}</span>}
      {collapsible && !shareMode && (
        <span className="schedule-card-action">{expanded ? t("收起") : t("展开")}</span>
      )}
    </>
  );

  if (!expanded) {
    return (
      <div className="schedule-card">
        <Tooltip content={collapsedTooltip}>
          <Pressable
            className="schedule-card-toggle"
            aria-expanded={false}
            onClick={(event) => {
              if (shareMode) return;
              event.stopPropagation();
              onToggle();
            }}
          >
            {summaryContent}
          </Pressable>
        </Tooltip>
      </div>
    );
  }

  return (
    <div className="schedule-card open">
      {collapsible && !shareMode ? (
        <Tooltip content={t("点击收起定时说明")}>
          <Pressable
            className="schedule-card-toggle"
            aria-expanded={true}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
          >
            {summaryContent}
          </Pressable>
        </Tooltip>
      ) : (
        <div className="schedule-card-head">{summaryContent}</div>
      )}
      <div className="schedule-card-body">
        {(meta.runAt ||
          repeatText ||
          meta.originSeq !== undefined ||
          meta.requester ||
          meta.scheduleId) && (
          <div className="schedule-card-meta">
            {meta.runAt && <span>{t("计划 {0}", { 0: meta.runAt })}</span>}
            {repeatText && <span>{repeatText}</span>}
            {meta.originSeq !== undefined &&
              (onJumpOrigin && !shareMode ? (
                <Tooltip content={t("跳到原设定消息 #{0}", { 0: meta.originSeq })}>
                  <Pressable
                    className="schedule-card-origin"
                    aria-label={t("跳到原设定消息 #{0}", { 0: meta.originSeq })}
                    onClick={(event) => {
                      event.stopPropagation();
                      onJumpOrigin();
                    }}
                  >
                    {t("设定于 #{0}", { 0: meta.originSeq })}
                  </Pressable>
                </Tooltip>
              ) : (
                <span>{t("设定于 #{0}", { 0: meta.originSeq })}</span>
              ))}
            {meta.requester && <span>{t("代 {0} 发出", { 0: meta.requester })}</span>}
            {meta.scheduleId && (
              <Tooltip content={t("定时任务 ID：{0}", { 0: meta.scheduleId })}>
                <span className="schedule-card-id">#{meta.scheduleId.slice(0, 8)}</span>
              </Tooltip>
            )}
          </div>
        )}
        <div className="schedule-card-task">{children}</div>
        {meta.structured && meta.agent && meta.requester && (
          <p className="schedule-card-note">
            {t("备忘由 {0} 登记，仅限原请求范围内执行，非 {1} 新发指令", {
              0: meta.agent,
              1: meta.requester,
            })}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * 连续已结束的常规定时执行批次折成的一行：
 * 「定时执行 12 次 · 10 次无新动态，2 条汇报 · 00:00–06:00 · 展开」，点击就地展开/收起。
 */
export function ScheduleFold({
  runs,
  open,
  onToggle,
  timeOptions,
}: {
  runs: readonly ScheduleRun[];
  open: boolean;
  onToggle: () => void;
  timeOptions: TimeOptions;
}) {
  const { runCount, noReplyCount, replyCount, titles, totalTitles, from, to } =
    scheduleFoldSummary(runs);
  const detail =
    noReplyCount > 0 && replyCount > 0
      ? t("{0} 次无新动态，{1} 条汇报", { 0: noReplyCount, 1: replyCount })
      : replyCount > 0
        ? t("{0} 条汇报", { 0: replyCount })
        : t("均无新动态");
  const topicLine =
    titles.length > 0
      ? totalTitles > titles.length
        ? t("涉及：{0}等 {1} 项", { 0: titles.join(t("、")), 1: totalTitles })
        : t("涉及：{0}", { 0: titles.join(t("、")) })
      : undefined;
  const tooltip = [
    fullTimeRange(from, to, timeOptions),
    topicLine,
    t("连续已结束的常规定时执行默认折起；执行中、异常、待处理和 @人的结果不会折叠"),
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div className={`schedule-fold${open ? " open" : ""}`}>
      <Tooltip content={tooltip}>
        <Pressable className="schedule-fold-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name="clock" size={13} />
          <span className="schedule-fold-count">{t("定时执行 {0} 次", { 0: runCount })}</span>
          <span className="schedule-fold-detail">· {detail}</span>
          <span className="schedule-fold-time">· {timeRangeLabel(from, to, timeOptions)}</span>
          <span className="schedule-fold-action">{open ? t("收起") : t("展开")}</span>
        </Pressable>
      </Tooltip>
    </div>
  );
}

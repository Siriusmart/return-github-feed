import { Fragment, useRef, useState, type KeyboardEvent } from "react";
import type { QuotaWindow } from "@superhive/protocol";
import { agentProviderLabel, participantStatusLabel } from "./agent-setup";
import { Icon } from "./app-icons";
import { IconButton } from "./button";
import { Disclosure } from "./disclosure";
import {
  latestReport,
  reportsDiffer,
  reset,
  stale,
  urgency,
  type QuotaRow as Row,
  type QuotaService,
} from "./quota-services";
import { getLocale, t } from "./i18n";
import { Input } from "./input";
import { RuntimeLogo } from "./provider-logos";
import { Tooltip } from "./tooltip";
import { formatRelativeTime } from "./whiteboard";
import "./styles/status-quota.css";

function value(window: QuotaWindow) {
  if (window.status === "rejected") return t("已限额");
  if (window.remaining !== undefined) {
    if (window.remaining > 0 && window.remaining < 1) return "<1%";
    return Math.round(window.remaining) + "%";
  }
  if (window.status === "warning") return t("接近上限");
  return window.status === "unlimited" ? t("不限量") : t("可用");
}

function period(window: QuotaWindow) {
  const { kind, minutes, pool } = window;
  const label = cycle(kind, minutes);
  return pool ? (pool === "gemini" ? "Gemini " : "Claude/GPT ") + label : label;
}

function cycle(kind: QuotaWindow["kind"], minutes: number | undefined) {
  if (kind === "premium") return t("高级请求");
  if (kind === "completions") return t("代码补全");
  if (kind === "chat") return t("聊天");
  if (kind === "opus" || kind === "sonnet")
    return kind === "opus" ? t("Opus 周额度") : t("Sonnet 周额度");
  if (!minutes) return kind === "primary" ? t("当前周期") : t("第二周期");
  if (minutes === 10080) return t("每周");
  if (minutes % 1440 === 0) return t("{0} 天", { 0: minutes / 1440 });
  if (minutes % 60 === 0) return t("{0} 小时", { 0: minutes / 60 });
  return t("{0} 分钟", { 0: minutes });
}

function resetTime(iso: string, now: number) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(getLocale(), {
    ...(today ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function tone(window: QuotaWindow) {
  return urgency(window) <= 0 ? "danger" : urgency(window) <= 10 ? "warning" : "";
}

type Rows = QuotaService[];
type Refresh = ((agentId: string) => void) | undefined;

export function quotaSummary(rows: Rows) {
  // 摘要仍限两个服务（按最近使用排序后的列表顺序取前两项）。为在线或已有读数的 Codex 保留位置；只用未过期的在线读数，不能拿历史值报余量。
  const visible = rows
    .map(({ key, label, logo, agents }) => {
      const latest = latestReport(agents);
      const active = agents.some((row) => row.agent.status !== "offline");
      return {
        key,
        label,
        logo,
        lowest: latest?.lowest,
        source: latest?.agent.username,
        active,
        latest,
      };
    })
    .filter(
      ({ key, lowest, active, latest }) =>
        lowest || (key === "codex" && (active || (latest && !latest.historical))),
    )
    .slice(0, 2);
  const count = t("{0} 个服务", { 0: rows.length });
  const hasValue = visible.some((row) => row.lowest);
  const tooltip = [
    t("剩余额度"),
    count,
    ...visible.map(({ label, lowest, source }) =>
      [
        label,
        ...(lowest ? [period(lowest), value(lowest), t("来自 {0}", { 0: source })] : [t("待更新")]),
      ].join(" "),
    ),
  ].join(" · ");
  const label = (
    <>
      <span>{t("剩余额度")}</span>
      {visible.map(({ key, logo, lowest }) => (
        <span className={`quota-summary ${lowest ? tone(lowest) : "quota-count"}`} key={key}>
          <RuntimeLogo provider={logo} />
          {lowest ? value(lowest) : "—"}
        </span>
      ))}
      {!hasValue && <span className="quota-count">{count}</span>}
    </>
  );
  return { tooltip, label };
}

function WindowLine({
  window,
  now,
  historical,
}: {
  window: QuotaWindow;
  now: number;
  historical: boolean;
}) {
  const expired = reset(window, now);
  const old = historical || stale(window, now);
  const exhausted = !expired && (window.status === "rejected" || window.remaining === 0);
  const left = expired || exhausted ? undefined : window.remaining;
  return (
    <span
      className={`quota-window ${old || expired ? "old" : tone(window)}`}
      data-pool={window.pool}
    >
      <span>{period(window)}</span>
      <span
        className={`quota-track${exhausted ? " exhausted" : left === undefined ? " unknown" : ""}`}
        aria-hidden="true"
      >
        {left !== undefined && <i style={{ width: `${left}%` }} />}
      </span>
      <Tooltip
        content={
          t("上次 {0}", { 0: value(window) }) +
          " · " +
          new Date(window.at).toLocaleString(getLocale())
        }
      >
        <strong className={expired ? "quota-reset" : undefined}>
          {expired
            ? t("已重置，待更新")
            : old
              ? t("上次 {0}", { 0: value(window) })
              : value(window)}
        </strong>
      </Tooltip>
      {!expired && window.resetsAt && (
        <Tooltip content={new Date(window.resetsAt).toLocaleString(getLocale())}>
          <time dateTime={window.resetsAt}>
            {t("{0} 重置", { 0: resetTime(window.resetsAt, now) })}
          </time>
        </Tooltip>
      )}
    </span>
  );
}

/** 只给明确的订阅周期留位置。缺失的周读数不参加摘要，也不拿其他 Agent 的读数补。 */
function WindowList({ row, now }: { row: Row; now: number }) {
  const { agent, windows, historical } = row;
  if (!windows.length) return null;
  const order = ["primary", "secondary", "opus", "sonnet", "premium", "chat", "completions"];
  const sorted = [...windows].sort(
    (a, b) =>
      Number(a.pool === "claude-gpt") - Number(b.pool === "claude-gpt") ||
      order.indexOf(a.kind) - order.indexOf(b.kind),
  );
  const missingWeek =
    (agent.provider === "claude" || agent.provider === "codex" || !!windows[0]?.source) &&
    sorted.some((w) => w.kind === "primary" && w.minutes === 300) &&
    !sorted.some((w) => w.kind === "secondary");
  return sorted.map((window) => (
    <Fragment key={(window.pool ?? "") + window.kind}>
      <WindowLine window={window} now={now} historical={historical} />
      {missingWeek && window.kind === "primary" && (
        <span className="quota-window old">
          <span>{t("每周")}</span>
          <span className="quota-track unknown" aria-hidden="true" />
          <strong>{t("尚未上报")}</strong>
        </span>
      )}
    </Fragment>
  ));
}

function Updated({ at, now }: { at: number; now: number }) {
  const updated = new Date(at).toISOString();
  return (
    <Tooltip content={new Date(at).toLocaleString(getLocale())}>
      <time dateTime={updated}>{t("{0}更新", { 0: formatRelativeTime(updated, now) })}</time>
    </Tooltip>
  );
}

function unavailable(row: Row) {
  if (!row.supported) return t("暂不支持");
  if (row.agent.quotaRefresh === "loading") return t("正在刷新额度");
  if (row.agent.quotaRefresh === "failed") return t("未返回额度");
  if (row.agent.provider === "agy" || row.agent.provider === "grok") return t("尚未查询");
  return row.agent.lastModel || row.agent.context ? t("未返回额度") : t("尚未上报");
}

type DetailsProps = { now: number; refreshQuota: Refresh };

function AgentRow({
  row,
  now,
  refreshQuota,
  service,
}: DetailsProps & { row: Row; service: QuotaService }) {
  const { agent, at } = row;
  const busy = agent.status === "busy";
  const loading = agent.quotaRefresh === "loading";
  const failed = agent.quotaRefresh === "failed";

  return (
    <div className="quota-entry">
      <div className="quota-heading">
        <Tooltip content={agent.username} overflowOnly>
          <span className="quota-agent">{agent.username}</span>
        </Tooltip>
        <span className={busy ? "quota-busy" : "quota-state"}>
          {busy ? t("忙碌") : participantStatusLabel(agent.status)}
        </span>
        {at ? (
          <Updated at={at} now={now} />
        ) : (
          <span className="quota-unavailable">{unavailable(row)}</span>
        )}
        {agent.quotaRefresh && refreshQuota && (
          <IconButton
            size="sm"
            className="quota-refresh"
            label={t("刷新 {0} 的额度", { 0: agent.username })}
            tooltip={
              busy
                ? t("空闲时可刷新额度")
                : loading
                  ? t("正在刷新额度")
                  : t("刷新 {0} 的额度", { 0: agent.username })
            }
            disabled={busy}
            loading={loading}
            onClick={() => refreshQuota(agent.id)}
          >
            <Icon name="refresh" size={14} />
          </IconButton>
        )}
      </div>
      {(agent.provider !== service.key || (!at && (row.model || agent.context))) && (
        <div className="quota-model">
          {agent.provider !== service.key && <span>{agentProviderLabel(agent.provider)}</span>}
          {!at && (agent.context || agent.lastModel) && <span>{t("已有用量记录")}</span>}
          {!at && row.model && (
            <Tooltip content={row.model} overflowOnly>
              <span>
                {agent.lastModel
                  ? t("上次模型 {0}", { 0: row.model })
                  : t("已选模型 {0}", { 0: row.model })}
              </span>
            </Tooltip>
          )}
        </div>
      )}
      {failed && (
        <span className="quota-error" role="status">
          {t("刷新失败，请稍后重试")}
        </span>
      )}
      <WindowList row={row} now={now} />
    </div>
  );
}

function Service({
  service,
  now,
  refreshQuota,
  searching,
}: DetailsProps & { service: QuotaService; searching: boolean }) {
  const { agents, logo, label } = service;
  const [open, setOpen] = useState(searching);
  const single = agents.length === 1 ? agents[0] : undefined;
  const singleBusy = single?.agent.status === "busy";
  const report = latestReport(agents);
  const different = reportsDiffer(agents);
  const refreshing = agents.some((row) => row.agent.quotaRefresh === "loading");
  const failed = agents.some((row) => row.agent.quotaRefresh === "failed");
  const refreshTarget =
    agents.find((row) => row.agent.quotaRefresh === "loading") ??
    (report?.agent.quotaRefresh && report.agent.status === "online" ? report : undefined) ??
    agents.find((row) => row.agent.quotaRefresh && row.agent.status === "online") ??
    (report?.agent.quotaRefresh && report.agent.status === "offline" ? report : undefined) ??
    agents.find((row) => row.agent.quotaRefresh && row.agent.status === "offline") ??
    agents.find((row) => row.agent.quotaRefresh && row.agent.status === "busy");
  const groupBusy = !refreshing && refreshTarget?.agent.status === "busy";
  const entries = () =>
    agents.map((row) => (
      <AgentRow
        key={row.agent.id}
        service={service}
        row={row}
        now={now}
        refreshQuota={refreshQuota}
      />
    ));
  const heading = (
    <span className="quota-heading">
      <RuntimeLogo provider={logo} />
      <Tooltip content={label} overflowOnly>
        <strong>{label}</strong>
      </Tooltip>
      {agents.length > 1 && (
        <span className="quota-members">{t("{0} 个 Agent", { 0: agents.length })}</span>
      )}
    </span>
  );
  const summary = (
    <>
      {heading}
      {!open &&
        (single ? (
          <>
            {report && <WindowList row={report} now={now} />}
            <span className="quota-source">
              <Tooltip content={single.agent.username} overflowOnly>
                <span className="quota-agent">{single.agent.username}</span>
              </Tooltip>
              <span className={singleBusy ? "quota-busy" : "quota-state"}>
                {singleBusy ? t("忙碌") : participantStatusLabel(single.agent.status)}
              </span>
              {report ? <Updated at={report.at} now={now} /> : <span>{unavailable(single)}</span>}
            </span>
          </>
        ) : report ? (
          <>
            <WindowList row={report} now={now} />
            <span className="quota-source">
              <Tooltip content={report.agent.username} overflowOnly>
                <span>{t("来自 {0}", { 0: report.agent.username })}</span>
              </Tooltip>
              <Updated at={report.at} now={now} />
              {different && <span className="quota-diff">{t("读数不同")}</span>}
            </span>
          </>
        ) : (
          <span className="quota-source">{[...new Set(agents.map(unavailable))].join(" / ")}</span>
        ))}
      {!open && (failed || (report && refreshing)) && (
        <span role="status" className={failed ? "quota-error" : "quota-state"}>
          {failed ? t("刷新失败") : t("正在刷新额度")}
        </span>
      )}
    </>
  );
  return (
    <section className="quota-service" aria-label={label}>
      <div className="quota-fold-wrap">
        <Disclosure
          className="quota-fold"
          summaryClassName="quota-toggle"
          summary={summary}
          open={open}
          onToggle={(event) => setOpen(event.currentTarget.open)}
        >
          {open && entries()}
        </Disclosure>
        {!open && refreshTarget && refreshQuota && (
          <IconButton
            size="sm"
            className="quota-group-refresh"
            label={t("刷新 {0} 的额度", { 0: label })}
            tooltip={
              groupBusy
                ? t("空闲时可刷新额度")
                : refreshing
                  ? t("正在刷新额度")
                  : t("刷新 {0} 的额度", { 0: label })
            }
            disabled={groupBusy}
            loading={refreshing}
            onClick={() => refreshQuota(refreshTarget.agent.id)}
          >
            <Icon name="refresh" size={14} />
          </IconButton>
        )}
      </div>
    </section>
  );
}

export function QuotaPopover({
  rows,
  now,
  close,
  refreshQuota,
}: {
  rows: Rows;
  now: number;
  close: () => void;
  refreshQuota: Refresh;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const filterable = rows.reduce((count, group) => count + group.agents.length, 0) > 8;
  const term = filterable ? query.trim().toLowerCase() : "";
  const shown = term
    ? rows
        .map((service) => ({
          ...service,
          agents: service.agents.filter(({ agent, model, windows }) =>
            [
              service.key,
              service.label,
              agent.provider,
              agentProviderLabel(agent.provider),
              agent.username,
              model,
              ...windows.map((w) => w.pool && period(w)),
            ].some((text) => text?.toLowerCase().includes(term)),
          ),
        }))
        .filter((group) => group.agents.length)
    : rows;
  function scroll(event: KeyboardEvent) {
    const box = list.current;
    if (!box) return;
    if (event.target instanceof HTMLInputElement && (event.key === "Home" || event.key === "End")) {
      event.stopPropagation();
      return;
    }
    const delta = {
      ArrowDown: 48,
      ArrowUp: -48,
      PageDown: box.clientHeight,
      PageUp: -box.clientHeight,
      Home: -box.scrollHeight,
      End: box.scrollHeight,
    };
    if (!Object.hasOwn(delta, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    box.scrollTop += delta[event.key as keyof typeof delta];
  }
  return (
    <div className="quota-panel" onKeyDown={scroll}>
      <div className="quota-header">
        <strong>{t("剩余额度")}</strong>
        <span className="quota-count">{t("{0} 个服务", { 0: shown.length })}</span>
        <IconButton size="sm" label={t("关闭")} onClick={close}>
          <Icon name="close" size={14} />
        </IconButton>
      </div>
      {filterable && (
        <Input
          type="search"
          size="sm"
          className="quota-filter"
          placeholder={t("搜索服务或 Agent")}
          aria-label={t("搜索服务或 Agent")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
      )}
      <div className="quota-list" ref={list} key={term}>
        {shown.map((service) => (
          <Service
            service={service}
            key={service.key}
            now={now}
            refreshQuota={refreshQuota}
            searching={!!term}
          />
        ))}
        {shown.length === 0 && <p>{t("没有匹配结果")}</p>}
      </div>
      <p className="quota-foot">
        {shown.some((s) => s.agents.length > 1)
          ? t("按服务显示最近读数，账号可能不同")
          : t("只显示服务返回的额度")}
      </p>
    </div>
  );
}

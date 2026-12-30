import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { t } from "./i18n";
import "./styles/member-badge.css";
import { Tooltip } from "./tooltip";
import { stopActivationKeys } from "./ui-utils";

/**
 * 标签级别：warning（黄）是需要人处理的提醒，danger（红）是能力缺失，info（灰）是值得知道但不用处理的状态。
 * 正常状态一律不挂标签——成员名后面只出现需要人看一眼的东西
 */
export type MemberBadgeLevel = "warning" | "danger" | "info";

/**
 * 成员名旁的标签：大小、圆角、颜色只在 member-badge.css 定一处，各种状态（旧版本、工作区、工具、沙箱）都用它，
 * 不再各写一套样式。一行放不下时收成同色的「!」小圆标（见 MemberNameRow），所以悬停 / 键盘聚焦的提示第一行
 * 加粗写标签原文、下面是说明，收起来也看得到全文；点它不触发成员行的点击
 */
export function MemberBadge({
  level,
  hint,
  children,
}: {
  level: MemberBadgeLevel;
  hint: string;
  /** 标签原文：收成小圆标时靠提示里的这一行看全文 */
  children: string;
}) {
  return (
    <Tooltip title={children} content={hint}>
      <span
        className={`member-badge ${level}`}
        tabIndex={0}
        aria-label={hint}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={stopActivationKeys}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/** 成员名：成员多、侧栏窄时名字优先，标签先收起；悬停看 Agent 在本房间实际的工作目录 */
export function MemberName({ name, hint }: { name: string; hint?: string }) {
  const label = <span className="member-name">{name}</span>;
  return hint ? <Tooltip content={hint}>{label}</Tooltip> : label;
}

/** 主 Agent：常驻的身份说明，不算提醒，弱化成名字旁的一个灰字 */
export function LeadMark() {
  return (
    <Tooltip content={t("主 Agent：没有 @ 任何人的消息由它接话、调度其他 Agent")}>
      <span className="member-lead-mark">{t("主")}</span>
    </Tooltip>
  );
}

/**
 * 名字旁的计时：不到 1 分钟按秒，1 小时以内按分，再往上写成「2 时 48 分」（英文 2h 48m）。
 * 成员栏一行很挤，超过 1 小时的不再写「小时」两个字；缩写不分单复数，英文 1h 和 2h 一样
 */
export function formatMemberElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return t("{0} 秒", { 0: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("{0} 分", { 0: minutes });
  return t("{0} 时 {1} 分", { 0: Math.floor(minutes / 60), 1: minutes % 60 });
}

/** 正在执行的 Agent：名字旁写这一轮已经跑了多久，每秒刷新 */
export function MemberElapsed({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return null;
  const elapsed = formatMemberElapsed(now - started);
  return (
    <span className="member-elapsed" aria-label={t("已执行 {0}", { 0: elapsed })}>
      {elapsed}
    </span>
  );
}

/**
 * 正在处理的点：成员名这一行里紧挨在计时左边的一个小圆点，强调色、缓慢呼吸（base.css 的 .status-dot.busy）。
 * 算这一行的固定项：计时可以让位，点不让——行再窄也看得出谁在跑。只在忙碌时画，空闲不画
 */
export function MemberBusyDot() {
  const label = t("正在处理");
  return (
    <Tooltip content={label}>
      <span className="status-dot busy" aria-label={label} />
    </Tooltip>
  );
}

/** 量出来的宽度（px）：名字、计时、标签都按不截断时的完整宽度 */
export type MemberNameRowMetrics = {
  /** 这一行能用的宽度 */
  width: number;
  /** 行内各项之间的间距 */
  gap: number;
  name: number;
  /** 一直要露着的：「主」、正在处理的点、待答等提醒 */
  fixed: number[];
  /** 正在执行时的计时；没在执行时没有 */
  elapsed?: number | undefined;
  /** 标签整排的宽度：写全文时、收成小圆标时；没有标签时没有 */
  badges?: { full: number; dot: number } | undefined;
};

export type MemberNameRowFit = {
  /** full 写全文；dot 收成同色的「!」小圆标，悬停 / 聚焦看全文 */
  badges: "full" | "dot";
  /** 计时露不露；不露时只留给读屏 */
  elapsed: boolean;
};

/** 从最完整的排法往下试，第一个放得下的就用 */
const MEMBER_NAME_ROW_FITS: MemberNameRowFit[] = [
  { badges: "full", elapsed: true },
  { badges: "full", elapsed: false },
  { badges: "dot", elapsed: true },
  { badges: "dot", elapsed: false },
];

/**
 * 成员名这一行放不下时谁让位：名字最优先，其次是要人处理的标签，计时最后。
 * 先藏计时、标签保持全文；还放不下就把标签收成小圆标（腾出来的地方够的话计时再露出来）；
 * 最后连小圆标加名字都放不下，才让名字出省略号。标签任何时候都不出半截字，也不会整个消失
 */
export function fitMemberNameRow(metrics: MemberNameRowMetrics): MemberNameRowFit {
  const fits = (fit: MemberNameRowFit) => {
    const items = [metrics.name, ...metrics.fixed];
    if (metrics.badges) items.push(metrics.badges[fit.badges]);
    if (fit.elapsed && metrics.elapsed !== undefined) items.push(metrics.elapsed);
    const total = items.reduce((sum, item) => sum + item, 0) + metrics.gap * (items.length - 1);
    // 量出来的是小数，留一点浮点误差；多出哪怕半个像素名字就会出省略号，所以不往宽里放
    return total <= metrics.width + 0.01;
  };
  return MEMBER_NAME_ROW_FITS.find(fits) ?? MEMBER_NAME_ROW_FITS[MEMBER_NAME_ROW_FITS.length - 1]!;
}

/** 元素里内容的完整宽度：被省略号截掉、被外面裁掉的也算上 */
export function contentWidth(element: Element): number {
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== "function") return element.scrollWidth;
  range.selectNodeContents(element);
  return range.getBoundingClientRect().width;
}

function inFlow(element: Element): boolean {
  const style = getComputedStyle(element);
  return style.display !== "none" && style.position !== "absolute" && style.position !== "fixed";
}

/**
 * 量这一行：先临时排回「全写」（标签全文、计时露着）量各项的完整宽度，再临时收成小圆标量一次标签，
 * 量完把原来的排法放回去。行还没排版（面板收着、宽度 0）时不量
 */
export function measureMemberNameRow(row: HTMLElement): MemberNameRowMetrics | undefined {
  const name = row.querySelector<HTMLElement>(":scope > .member-name");
  const elapsed = row.querySelector<HTMLElement>(":scope > .member-elapsed");
  const badges = row.querySelector<HTMLElement>(":scope > .member-badges");
  const before = { badges: row.dataset.badges, elapsed: row.dataset.elapsed };
  delete row.dataset.badges;
  delete row.dataset.elapsed;
  try {
    const width = row.getBoundingClientRect().width;
    if (!name || !width) return undefined;
    // 模型和计时前的状态只用剩余空间。把它们算成固定宽度会把计时或标签错误地挤掉。
    const fixed = [...row.children]
      .filter(
        (child) =>
          child !== name &&
          child !== elapsed &&
          child !== badges &&
          !child.matches(".member-brief.optional") &&
          inFlow(child),
      )
      .map((child) => child.getBoundingClientRect().width);
    let badgeWidths: MemberNameRowMetrics["badges"];
    if (badges && badges.childElementCount > 0) {
      const full = contentWidth(badges);
      row.dataset.badges = "dot";
      badgeWidths = { full, dot: contentWidth(badges) };
    }
    return {
      width,
      gap: parseFloat(getComputedStyle(row).columnGap) || 0,
      name: contentWidth(name),
      fixed,
      elapsed: elapsed && inFlow(elapsed) ? elapsed.getBoundingClientRect().width : undefined,
      badges: badgeWidths,
    };
  } finally {
    for (const key of ["badges", "elapsed"] as const) {
      const value = before[key];
      if (value === undefined) delete row.dataset[key];
      else row.dataset[key] = value;
    }
  }
}

function applyMemberNameRowFit(row: HTMLElement) {
  const metrics = measureMemberNameRow(row);
  if (!metrics) return false;
  const fit = fitMemberNameRow(metrics);
  if (fit.badges === "dot") row.dataset.badges = "dot";
  else delete row.dataset.badges;
  if (fit.elapsed) delete row.dataset.elapsed;
  else row.dataset.elapsed = "hidden";
  return true;
}

/** 内容有没有变得要重新量：计时每秒跳，但只有位数变了才会变宽，所以计时只看长度 */
function memberNameRowContentKey(row: HTMLElement): string {
  return [...row.children]
    .map((child) =>
      child.classList.contains("member-elapsed")
        ? `elapsed:${child.textContent?.length ?? 0}`
        : `${child.className}:${child.textContent ?? ""}`,
    )
    .join("|");
}

/**
 * 成员名这一行：名字、「主」、计时、标签、状态横排。放不下时按 fitMemberNameRow 的顺序让位，
 * 排法写在 data-badges / data-elapsed 上由 member-badge.css 生效。行变宽变窄、名字 / 标签 / 计时位数变了都重新量；
 * 直接改 DOM 属性、不走 state，量完当帧就排好，不会先闪一下半截字
 */
export function MemberNameRow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    let measured: string | undefined;
    const refit = (force: boolean) => {
      const key = memberNameRowContentKey(row);
      if (!force && key === measured) return;
      // 没排版时不记下，等宽度出来（ResizeObserver）再量
      measured = applyMemberNameRowFit(row) ? key : undefined;
    };
    refit(true);
    const mutations =
      typeof MutationObserver === "undefined"
        ? undefined
        : new MutationObserver(() => refit(false));
    mutations?.observe(row, { subtree: true, childList: true, characterData: true });
    // 行宽只跟侧栏宽度走、不随里面的内容变，改排法不会再触发它；开始观察时那一次通知宽度没变，不重复量
    let width = row.getBoundingClientRect().width;
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver((entries) => {
            const next = entries[0]?.contentRect.width ?? 0;
            if (next === width) return;
            width = next;
            refit(true);
          });
    resize?.observe(row);
    return () => {
      mutations?.disconnect();
      resize?.disconnect();
    };
  }, []);
  return (
    <strong ref={ref} className="member-name-row">
      {children}
    </strong>
  );
}

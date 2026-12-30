import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon, type IconName } from "./app-icons";
import { returnFocus } from "./focus-return";
import { getLocale, t } from "./i18n";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

/** 单个工具格至少留这么宽（桌面 260px 侧栏内宽 244px：5 格每格 47.2px；缩窄到 <244px 时自动转「更多」弹层） */
export const MIN_TOOL_SLOT_WIDTH = 44;

/** `.sidebar-action-row` 默认按钮间距 */
const DEFAULT_TOOL_GAP = 2;

export type SidebarToolItem = {
  /** data-entry：导览、截图脚本、测试按它找入口 */
  entry: string;
  icon: IconName;
  /** 入口的完整名称：悬停提示第一行 */
  label: string;
  /** 放进「更多」弹层时显示的完整短称（不走英文缩写） */
  menuLabel: string;
  /** 图标下面的常驻短名字（英文按方案二精简：Issues / Timers / Board / IM / Apps） */
  caption: string;
  /** 读屏念的名字，带上计数 */
  name: string;
  /** 悬停提示第二行：做什么用，或当前待处理数 */
  detail: string;
  /** 要人处理的个数：0 不挂角标；溢出进「更多」时聚合到「更多」按钮上 */
  count: number;
  onClick: (trigger: HTMLButtonElement) => void;
};

/** 角标上的数字：三位数写 99+ */
export function badgeCount(count: number): string | number {
  return count > 99 ? "99+" : count;
}

/**
 * 算底栏一行能直接放几个工具格（等宽 flex 格）：
 * - 容器未量出宽度（<= 0，例如隐藏状态或 jsdom 默认无布局）时返回全部，不误收；
 * - 全部放得下时返回总数（方案二：中英统一单行直出，不出「更多」）；
 * - 放不下时切到方案三：保留尽量多的前置主入口 + 最右一格「更多」弹层，且至少收进 2 项（不为了藏 1 项多占 1 格）。
 */
export function visibleToolCount({
  containerWidth,
  itemWidths,
  moreWidth = 0,
  gap = DEFAULT_TOOL_GAP,
  minSlotWidth = MIN_TOOL_SLOT_WIDTH,
}: {
  containerWidth: number;
  itemWidths: readonly number[];
  moreWidth?: number;
  gap?: number;
  minSlotWidth?: number;
}): number {
  const total = itemWidths.length;
  if (total <= 1 || containerWidth <= 0) return total;
  const maxWidth = (widths: readonly number[], extra = 0) =>
    widths.reduce((max, width) => Math.max(max, width), Math.max(minSlotWidth, extra));
  const fits = (slots: number, slotWidth: number) =>
    slots * slotWidth + Math.max(0, slots - 1) * gap <= containerWidth + 0.5;
  if (fits(total, maxWidth(itemWidths))) return total;
  // 至少收起 2 项进「更多」：只收 1 项时总格数仍是 total，既没省空间又多一次点击
  for (let direct = total - 2; direct >= 1; direct -= 1) {
    const slotWidth = maxWidth(itemWidths.slice(0, direct), moreWidth);
    if (fits(direct + 1, slotWidth)) return direct;
  }
  return 0;
}

let measureCanvasContext: CanvasRenderingContext2D | null | undefined;

function measureLabelWidth(text: string, font: string): number {
  if (!font || typeof document === "undefined") return 0;
  if (typeof navigator !== "undefined" && /\bjsdom\b/i.test(navigator.userAgent)) return 0;
  if (measureCanvasContext === undefined) {
    try {
      measureCanvasContext = document.createElement("canvas").getContext("2d");
    } catch {
      measureCanvasContext = null;
    }
  }
  if (!measureCanvasContext) return 0;
  measureCanvasContext.font = font;
  return Math.ceil(measureCanvasContext.measureText(text).width);
}

/**
 * 房间列表下方的工具格：名字放进悬停提示第一行，第二行是说明或计数；
 * 要人处理的个数挂在图标右上角，一个图标最多一个（rd #782）。
 */
function SidebarTool({
  entry,
  icon,
  label,
  caption = label,
  name = label,
  detail,
  count = 0,
  onClick,
}: {
  entry: string;
  icon: IconName;
  label: string;
  caption?: string;
  name?: string | undefined;
  detail: string;
  count?: number;
  onClick: (trigger: HTMLButtonElement) => void;
}) {
  return (
    <Tooltip title={label} content={detail}>
      <Pressable
        className="sidebar-action sidebar-tool"
        data-entry={entry}
        aria-label={name}
        aria-haspopup="dialog"
        onClick={(event) => onClick(event.currentTarget)}
      >
        <span className="sidebar-icon-wrap">
          <Icon name={icon} size={16} />
          {count > 0 && (
            <span className="sidebar-icon-badge" aria-hidden="true">
              {badgeCount(count)}
            </span>
          )}
        </span>
        <span className="sidebar-tool-label">{caption}</span>
      </Pressable>
    </Tooltip>
  );
}

export function SidebarToolsBar({
  incidentEntry,
  scheduleCounts,
  openSchedules,
  progressCounts,
  openProgress,
  setImDialogOpen,
  setConnectorsOpen,
  connectorIssues,
}: {
  incidentEntry:
    { count: number; open: (trigger?: HTMLElement, focusId?: string) => void } | undefined;
  scheduleCounts: { pending: number; attention: number };
  openSchedules: (trigger?: HTMLElement | null) => void;
  progressCounts: { blocked: number; inProgress: number };
  openProgress: (trigger: HTMLElement) => void;
  setImDialogOpen: (open: boolean) => void;
  setConnectorsOpen: (open: boolean) => void;
  connectorIssues: number;
}) {
  const locale = getLocale();
  const isEnglish = locale === "en";
  const navRef = useRef<HTMLElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [moreOpen, setMoreOpen] = useState(false);

  const tools = useMemo<SidebarToolItem[]>(() => {
    const items: SidebarToolItem[] = [];
    if (incidentEntry) {
      const count = incidentEntry.count;
      items.push({
        entry: "incidents",
        icon: "alert",
        label: t("故障"),
        menuLabel: t("故障"),
        caption: isEnglish ? "Issues" : t("故障"),
        name: count > 0 ? t("故障，{0} 条待处理", { 0: count }) : t("故障"),
        detail: count > 0 ? t("{0} 条待处理", { 0: count }) : t("故障单和慢操作"),
        count,
        onClick: (trigger) => incidentEntry.open(trigger),
      });
    }
    const scheduleParts = [
      scheduleCounts.pending ? t("{0} 个待执行", { 0: scheduleCounts.pending }) : undefined,
      scheduleCounts.attention
        ? t("{0} 个没有正常完成", { 0: scheduleCounts.attention })
        : undefined,
    ].filter((part): part is string => Boolean(part));
    items.push({
      entry: "schedules",
      icon: "clock",
      label: t("定时任务"),
      menuLabel: t("定时任务"),
      caption: isEnglish ? "Timers" : t("定时任务"),
      name: [t("定时任务"), ...scheduleParts].join(t("，")),
      detail: scheduleParts.length ? scheduleParts.join(" · ") : t("所有房间的定时任务"),
      count: scheduleCounts.attention,
      onClick: (trigger) => openSchedules(trigger),
    });

    const progressParts = [
      progressCounts.blocked ? t("{0} 个阻塞", { 0: progressCounts.blocked }) : undefined,
      progressCounts.inProgress
        ? t("{0} 个进行中的工作", { 0: progressCounts.inProgress })
        : undefined,
    ].filter((part): part is string => Boolean(part));
    items.push({
      entry: "progress",
      icon: "board",
      label: t("所有房间的进展"),
      menuLabel: t("进展"),
      caption: isEnglish ? "Board" : t("进展"),
      name: [t("所有房间的进展"), ...progressParts].join(t("，")),
      detail: progressParts.length
        ? progressParts.join(" · ")
        : t("各房间白板上的阻塞、进行中和里程碑"),
      count: progressCounts.blocked,
      onClick: (trigger) => openProgress(trigger),
    });

    items.push({
      entry: "im",
      icon: "message",
      label: t("连接 IM"),
      menuLabel: t("连接 IM"),
      caption: isEnglish ? "IM" : t("连接 IM"),
      name: t("连接 IM"),
      detail: t("扫码接入飞书或微信，在手机上给房间发消息"),
      count: 0,
      onClick: () => setImDialogOpen(true),
    });

    items.push({
      entry: "connectors",
      icon: "plug",
      label: t("连接器"),
      menuLabel: t("连接器"),
      caption: isEnglish ? "Apps" : t("连接器"),
      name: connectorIssues > 0 ? t("连接器，{0} 个需要处理", { 0: connectorIssues }) : t("连接器"),
      detail:
        connectorIssues > 0
          ? t("{0} 个邮箱的授权码失效了，点开更新", { 0: connectorIssues })
          : t("把邮箱等外部服务接到房间，让 Agent 能用"),
      count: connectorIssues,
      onClick: () => setConnectorsOpen(true),
    });
    return items;
  }, [
    connectorIssues,
    incidentEntry,
    isEnglish,
    openProgress,
    openSchedules,
    progressCounts.blocked,
    progressCounts.inProgress,
    scheduleCounts.attention,
    scheduleCounts.pending,
    setConnectorsOpen,
    setImDialogOpen,
  ]);

  const captionsKey = tools.map((tool) => tool.caption).join("\0");
  const moreLabel = t("更多");
  const [visibleCount, setVisibleCount] = useState(tools.length);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const captions = captionsKey ? captionsKey.split("\0") : [];
    let disposed = false;
    const recompute = (observedWidth?: number) => {
      if (disposed) return;
      const width =
        observedWidth !== undefined && observedWidth > 0
          ? observedWidth
          : nav.getBoundingClientRect().width || nav.clientWidth;
      if (width <= 0) {
        setVisibleCount((current) => (current === captions.length ? current : captions.length));
        return;
      }
      const navStyle = getComputedStyle(nav);
      const parsedGap = parseFloat(navStyle.columnGap || navStyle.gap);
      const gap = Number.isFinite(parsedGap) && parsedGap >= 0 ? parsedGap : DEFAULT_TOOL_GAP;
      const labelEl = nav.querySelector<HTMLElement>(".sidebar-tool-label");
      const labelStyle = labelEl ? getComputedStyle(labelEl) : undefined;
      const font = labelStyle
        ? labelStyle.font ||
          `${labelStyle.fontWeight || "400"} ${labelStyle.fontSize || "11px"} ${labelStyle.fontFamily || "sans-serif"}`
        : "";
      const itemWidths = captions.map((caption) => measureLabelWidth(caption, font));
      const moreWidth = measureLabelWidth(moreLabel, font);
      const next = visibleToolCount({ containerWidth: width, itemWidths, moreWidth, gap });
      setVisibleCount((current) => (current === next ? current : next));
    };

    recompute();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        recompute(entry?.contentRect.width);
      });
      observer.observe(nav);
    }
    const onResize = () => recompute();
    window.addEventListener("resize", onResize);
    // 字体异步加载完成后再量一次，防止初始回退字体量偏
    void document.fonts?.ready?.then(() => recompute());
    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [captionsKey, locale, moreLabel]);

  const clampedVisible = Math.min(visibleCount, tools.length);
  const directTools = tools.slice(0, clampedVisible);
  const overflowTools = tools.slice(clampedVisible);
  const overflowCount = overflowTools.reduce((sum, item) => sum + item.count, 0);

  // 拖宽后全部工具都能直接展示时，收起「更多」弹层
  useEffect(() => {
    if (overflowTools.length === 0 && moreOpen) setMoreOpen(false);
  }, [moreOpen, overflowTools.length]);

  useEffect(() => {
    if (!moreOpen) return;
    const closeOnOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      // 只放行「更多」按钮本身和弹层内部；点同排直出按钮或页内其它区域均关闭弹层
      if (moreButtonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // 上层已有弹窗或大面板打开时让位给它们处理 Esc，不截胡也不抢焦点
      if (
        document.querySelector("dialog[open], [aria-modal='true'], .app-dialog-layer, .sheet-panel")
      ) {
        return;
      }
      // 仅关闭「更多」弹层并把焦点还给「更多」按钮，不连带关掉移动端侧栏抽屉
      event.preventDefault();
      event.stopImmediatePropagation();
      setMoreOpen(false);
      returnFocus(moreButtonRef.current);
    };
    document.addEventListener("pointerdown", closeOnOutside, true);
    window.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside, true);
      window.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [moreOpen]);

  const focusMenuItem = (index: number) => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    if (!items?.length) return;
    const target = items[((index % items.length) + items.length) % items.length];
    target?.focus();
  };

  const handleMoreKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      if (!moreOpen) {
        setMoreOpen(true);
        const start = event.key === "ArrowUp" ? overflowTools.length - 1 : 0;
        window.requestAnimationFrame(() => focusMenuItem(start));
      } else {
        focusMenuItem(event.key === "ArrowUp" ? overflowTools.length - 1 : 0);
      }
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ];
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusMenuItem(current < 0 ? 0 : current + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusMenuItem(current < 0 ? items.length - 1 : current - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusMenuItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusMenuItem(items.length - 1);
    } else if (event.key === "Tab") {
      setMoreOpen(false);
    }
  };

  const moreAriaLabel =
    overflowCount > 0 ? t("更多工具，{0} 个需要处理", { 0: overflowCount }) : t("更多工具");
  const moreDetailParts = [
    ...overflowTools.map((tool) => tool.menuLabel),
    overflowCount > 0 ? t("{0} 个需要处理", { 0: overflowCount }) : undefined,
  ].filter((part): part is string => Boolean(part));
  const moreDetail = moreDetailParts.join(" · ");

  return (
    <nav ref={navRef} className="sidebar-action-row sidebar-tools" aria-label={t("房间工具")}>
      {directTools.map((tool) => (
        <SidebarTool
          key={tool.entry}
          entry={tool.entry}
          icon={tool.icon}
          label={tool.label}
          caption={tool.caption}
          name={tool.name}
          detail={tool.detail}
          count={tool.count}
          onClick={(trigger) => {
            if (moreOpen) setMoreOpen(false);
            tool.onClick(trigger);
          }}
        />
      ))}
      {overflowTools.length > 0 && (
        <>
          <Tooltip
            {...(moreOpen ? {} : { title: t("更多工具") })}
            content={moreOpen ? undefined : moreDetail}
          >
            <Pressable
              ref={moreButtonRef}
              className="sidebar-action sidebar-tool sidebar-tool-more"
              data-entry="more"
              aria-label={moreAriaLabel}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-controls={moreOpen ? menuId : undefined}
              onClick={() => setMoreOpen((open) => !open)}
              onKeyDown={handleMoreKeyDown}
            >
              <span className="sidebar-icon-wrap">
                <Icon name="more" size={16} />
                {overflowCount > 0 && (
                  <span className="sidebar-icon-badge" aria-hidden="true">
                    {badgeCount(overflowCount)}
                  </span>
                )}
              </span>
              <span className="sidebar-tool-label">{moreLabel}</span>
            </Pressable>
          </Tooltip>
          {moreOpen && (
            <div
              id={menuId}
              ref={menuRef}
              className="sidebar-tools-menu"
              role="menu"
              aria-label={t("更多工具")}
              onKeyDown={handleMenuKeyDown}
            >
              {overflowTools.map((tool) => (
                <Tooltip key={tool.entry} content={tool.detail}>
                  <Pressable
                    role="menuitem"
                    className="sidebar-tools-menu-item"
                    data-entry={tool.entry}
                    aria-label={tool.name}
                    aria-haspopup="dialog"
                    onClick={(event) => {
                      setMoreOpen(false);
                      // 菜单项会随弹层关闭立即卸载，焦点回退锚点交给仍挂载在底栏上的「更多」按钮
                      tool.onClick(moreButtonRef.current ?? event.currentTarget);
                    }}
                  >
                    <Icon name={tool.icon} size={16} />
                    <span className="sidebar-tools-menu-label">{tool.menuLabel}</span>
                    {tool.count > 0 && (
                      <span className="sidebar-badge warning" aria-hidden="true">
                        {badgeCount(tool.count)}
                      </span>
                    )}
                  </Pressable>
                </Tooltip>
              ))}
            </div>
          )}
        </>
      )}
    </nav>
  );
}

/**
 * 右下角「更新」位置里的卡片外框：检查更新的轻提示、下载 / 安装进度卡片都用它，样式一致。
 * 外层位置（和任务提醒共用右下角一列）见 UpdateCorner。
 */
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./app-icons";
import { IconButton } from "./button";
import { t } from "./i18n";
import { dismissUpdateNotice, useUpdateCenter, type UpdateNotice } from "./update-center";
import "./styles/update-corner.css";

/**
 * 进度卡片：标题行右边是「—」收起（进行中）或「×」关闭（已经结束）。
 * 给了 badge 时是桌面端更新那种样子：左上角一个圆形状态标记，标题下面一行 detail，
 * 标题右边是 aside（比如百分比）
 */
export function UpdateCard({
  title,
  tone,
  badge,
  detail,
  aside,
  className,
  onCollapse,
  onClose,
  children,
}: {
  title: string;
  tone?: "danger" | "ok" | "warn";
  badge?: ReactNode;
  detail?: ReactNode;
  aside?: ReactNode;
  className?: string;
  onCollapse?: () => void;
  onClose?: () => void;
  children?: ReactNode;
}) {
  const classes = ["update-card", tone, badge ? "has-badge" : undefined, className]
    .filter(Boolean)
    .join(" ");
  const heading = <strong className="update-card-title">{title}</strong>;
  return (
    <section className={classes} aria-label={title}>
      <div className="update-card-head">
        {badge}
        {detail !== undefined ? (
          <div className="update-card-heading">
            {heading}
            <span className="update-card-detail">{detail}</span>
          </div>
        ) : (
          heading
        )}
        {aside}
        {onCollapse && (
          <IconButton size="sm" label={t("收起到状态栏")} onClick={onCollapse}>
            <Icon name="minus" size={14} />
          </IconButton>
        )}
        {onClose && (
          <IconButton size="sm" label={t("关闭")} onClick={onClose}>
            <Icon name="close" size={14} />
          </IconButton>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * 进度条：知道百分比时按比例，渐变填充上有一道流光扫过、头部发光呼吸；不知道时一道光来回扫（校验中、等 Agent）；
 * done 时填满、换成完成色，再闪一下。系统或设置里开了「减少动态效果」时都不动（见 shell.css）
 */
export function UpdateProgress({
  label,
  value,
  done = false,
}: {
  label: string;
  value?: number | undefined;
  done?: boolean;
}) {
  const known = done || value !== undefined;
  const width = done ? 100 : Math.max(0, Math.min(100, value ?? 0));
  const classes = [
    "desktop-update-progress",
    known ? undefined : "is-indeterminate",
    done ? "is-done" : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={classes}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(known ? { "aria-valuenow": width } : {})}
      style={known ? ({ "--progress": `${width}%` } as CSSProperties) : undefined}
    >
      <span className="desktop-update-progress-fill">
        <span className="desktop-update-progress-shine" />
      </span>
      {known && !done && width > 0 && <span className="desktop-update-progress-head" />}
    </div>
  );
}

const noticeIcons = { ok: "check", info: "info", danger: "alert" } as const;

/** 检查更新的轻提示：一行字，检查中转圈，有结果几秒后自己消失，也可以点 × 关 */
export function UpdateNoticeCard({ notice }: { notice: UpdateNotice }) {
  return (
    <div className={`update-card update-notice ${notice.tone}`} role="status">
      <span className="update-notice-icon" aria-hidden="true">
        {notice.tone === "pending" ? (
          <span className="update-notice-spinner" />
        ) : (
          <Icon name={noticeIcons[notice.tone]} size={14} />
        )}
      </span>
      <span className="update-notice-text">{notice.text}</span>
      <IconButton size="sm" label={t("关闭提示")} onClick={() => dismissUpdateNotice(notice.id)}>
        <Icon name="close" size={14} />
      </IconButton>
    </div>
  );
}

/** 把卡片放进右下角那个位置；位置还没挂上（单测里单独渲染时）就自己摆在右下角 */
export function UpdateCornerPortal({ children }: { children: ReactNode }) {
  const { slot } = useUpdateCenter();
  if (slot) return createPortal(children, slot);
  return createPortal(<div className="update-corner detached">{children}</div>, document.body);
}

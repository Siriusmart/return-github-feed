import type { ReactNode } from "react";
import { localized, t } from "./i18n";
import { ThemePreference } from "./app-storage";
import { Tooltip } from "./tooltip";
import { Pressable } from "./pressable";

export type IconName =
  | "alert"
  | "arrow-down"
  | "arrow-left"
  | "arrow-right"
  | "arrow-up"
  | "at"
  | "activity"
  | "bell"
  | "blocks"
  | "board"
  | "check"
  | "chevron-left"
  | "chevron-right"
  | "clock"
  | "close"
  | "compass"
  | "copy"
  | "devices"
  | "download"
  | "edit"
  | "external"
  | "eye"
  | "eye-off"
  | "files"
  | "folder"
  | "github"
  | "hash"
  | "help"
  | "info"
  | "keyboard"
  | "login"
  | "logout"
  | "image"
  | "mail"
  | "mail-open"
  | "maximize"
  | "minimize"
  | "message"
  | "mic"
  | "minus"
  | "more"
  | "panel-bottom"
  | "panel-left"
  | "panel-right"
  | "paperclip"
  | "plug"
  | "plus"
  | "quote"
  | "refresh"
  | "send"
  | "search"
  | "settings"
  | "share"
  | "shield"
  | "star"
  | "terminal"
  | "trash"
  | "tv"
  | "undo"
  | "user"
  | "user-plus"
  | "users";

/** git 分支的小图标（房间工作区是仓库时显示当前分支） */
/** 置顶分组头与置顶子会话的纤细线性图钉 */
export function PinGlyph() {
  return (
    <svg
      className="room-item-pin"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.5 2.5 13.5 6.5M10.2 3.2 7.4 6l-2.6.2 5 5 .2-2.6 2.8-2.8M7.3 8.7 2.5 13.5" />
    </svg>
  );
}

/** 置顶区里拖动排序的把手（两列三行小圆点）：房间行和整组置顶的组头共用 */
export function DragDotsGlyph() {
  return (
    <svg viewBox="0 0 8 14" width="8" height="14">
      <circle cx="2.2" cy="3" r="0.85" />
      <circle cx="5.8" cy="3" r="0.85" />
      <circle cx="2.2" cy="7" r="0.85" />
      <circle cx="5.8" cy="7" r="0.85" />
      <circle cx="2.2" cy="11" r="0.85" />
      <circle cx="5.8" cy="11" r="0.85" />
    </svg>
  );
}

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactNode> = {
    alert: <path d="M12 4 2.8 19.5h18.4L12 4Zm0 6v4.5m0 2.6v.1" />,
    "arrow-down": <path d="M12 5v14m-5-5 5 5 5-5" />,
    "arrow-left": <path d="M19 12H5m5-5-5 5 5 5" />,
    "arrow-right": <path d="M5 12h14m-5-5 5 5-5 5" />,
    "arrow-up": <path d="M12 19V5m-6 6 6-6 6 6" />,
    at: (
      <>
        <circle cx="12" cy="12" r="3.6" />
        <path d="M15.6 12v1.4a2.6 2.6 0 0 0 5.2 0V12a8.8 8.8 0 1 0-3.4 7" />
      </>
    ),
    activity: <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />,
    maximize: <path d="M15 4h5v5M9 20H4v-5M20 4l-6.5 6.5M4 20l6.5-6.5" />,
    minimize: <path d="M14 10h5.5M14 10V4.5M10 14H4.5M10 14v5.5M14 10l6-6M10 14l-6 6" />,
    search: (
      <>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m20 20-4.4-4.4" />
      </>
    ),
    // 插件：三块相连的模块加右上角一块独立模块（比拼图小缺口在 13px 下更利落）
    blocks: (
      <>
        <rect x="14" y="3" width="7" height="7" rx="1.2" />
        <path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3" />
      </>
    ),
    board: (
      <>
        <rect x="5" y="4" width="14" height="17" rx="2" />
        <path d="M9 3h6v3H9zM9 11h6M9 15h4" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    "chevron-left": <path d="M15 6 9 12l6 6" />,
    "chevron-right": <path d="m9 6 6 6-6 6" />,
    edit: <path d="M4 20h4L19 9l-4-4L4 16v4Zm9-13 4 4" />,
    eye: (
      <>
        <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
        <circle cx="12" cy="12" r="2.8" />
      </>
    ),
    "eye-off": (
      <path d="M4 4l16 16M10.2 6a9.6 9.6 0 0 1 1.8-.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4M6.6 7.6C4 9.4 2.5 12 2.5 12S6 18.5 12 18.5c1.6 0 3-.5 4.2-1.1M10 10a2.8 2.8 0 0 0 4 4" />
    ),
    keyboard: (
      <>
        <rect x="3" y="6" width="18" height="12" rx="2.5" />
        <path d="M7 10h.01M10.5 10h.01M14 10h.01M17 10h.01M8 14.5h8" />
      </>
    ),
    terminal: (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
        <path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4" />
      </>
    ),
    mic: (
      <>
        <rect x="9" y="3.5" width="6" height="11" rx="3" />
        <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 7.5V12l3 2" />
      </>
    ),
    close: <path d="m6 6 12 12M18 6 6 18" />,
    // 指南针：界面导览（状态栏的「引导」）
    compass: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="m15.2 8.8-1.9 4.5-4.5 1.9 1.9-4.5 4.5-1.9Z" />
      </>
    ),
    copy: (
      <>
        <rect x="8" y="8" width="11" height="11" rx="2" />
        <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
      </>
    ),
    devices: (
      <>
        <rect x="3" y="5" width="13" height="10" rx="1.5" />
        <path d="M6.5 19h6" />
        <rect x="16" y="9" width="5" height="10" rx="1.2" />
      </>
    ),
    download: <path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14" />,
    external: (
      <path d="M14 5h5v5m0-5-8 8M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    ),
    github: (
      <>
        <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5a14 14 0 0 0-8 0C6 2 5 2 5 3.5c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65S8.93 17.38 9 18v4" />
        <path d="M9 18c-4.51 2-5-2-7-2" />
      </>
    ),
    help: (
      <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-2.6-11.6a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.4-2.6 4M12 17v.1" />
    ),
    info: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 11v5.5M12 7.8v.1" />
      </>
    ),
    // 收起：一道横线
    minus: <path d="M6 12h12" />,
    // 删除：垃圾桶
    trash: (
      <path d="M4.5 7h15M10 4h4M6.5 7l.9 12.2a1.6 1.6 0 0 0 1.6 1.3h6a1.6 1.6 0 0 0 1.6-1.3L17.5 7M10 11v6m4-6v6" />
    ),
    // 检查更新：转一圈的箭头
    refresh: <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" />,
    bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2H4.5L6 16Zm4 4a2 2 0 0 0 4 0" />,
    tv: (
      <>
        <rect x="3.5" y="7.5" width="17" height="12" rx="2.2" />
        <path d="m8.5 3.5 3.5 4 3.5-4" />
      </>
    ),
    undo: <path d="M9 14 4 9l5-5M4 9h9.5a6.5 6.5 0 0 1 0 13H11" />,
    // 引用回复：折回去的箭头
    quote: <path d="M10 5 4 11l6 6M4 11h9a7 7 0 0 1 7 7v1" />,
    hash: <path d="M9 4 7 20M17 4l-2 16M4 9h17M3 15h17" />,
    // 加入别人的房间：箭头走进门里（和 logout 左右相反）
    login: <path d="M14 5h4a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4M10 15l3-3-3-3M13 12H4" />,
    logout: <path d="M10 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4m5-4 3-3-3-3m3 3H9" />,
    more: <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth="2.6" />,
    "panel-left": (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
        <path d="M9.5 4.5v15" />
      </>
    ),
    "panel-bottom": (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
        <path d="M3.5 14.5h17" />
      </>
    ),
    "panel-right": (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
        <path d="M14.5 4.5v15" />
      </>
    ),
    plug: <path d="M8 3v4m8-4v4M6 7h12v2a6 6 0 0 1-6 6v0a6 6 0 0 1-6-6V7Zm6 8v6" />,
    plus: <path d="M12 5v14M5 12h14" />,
    send: <path d="m21 3-7.4 18-3.7-7.9L2 9.4 21 3Zm-11.1 10.1L14 9" />,
    share: <path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M16 6l-4-4-4 4M12 2v13" />,
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.96 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3v-4h.08A1.7 1.7 0 0 0 4.6 8.96a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06a1.7 1.7 0 0 0 1.88.34A1.7 1.7 0 0 0 10 3.08V3h4v.08a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 20.92 10H21v4h-.08A1.7 1.7 0 0 0 19.4 15Z" />
      </>
    ),
    shield: <path d="M12 3 5 6v5c0 4.6 2.9 8 7 10 4.1-2 7-5.4 7-10V6l-7-3Zm-3 9 2 2 4-4" />,
    files: (
      <>
        <path d="M8 7V5a2 2 0 0 1 2-2h5l4 4v9a2 2 0 0 1-2 2h-2" />
        <path d="M14 3v4h4" />
        <rect x="5" y="9" width="10" height="12" rx="2" />
      </>
    ),
    folder: (
      <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v7.8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z" />
    ),
    message: <path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 3.5V6a1 1 0 0 1 1-1z" />,
    mail: (
      <>
        <rect x="3" y="5.5" width="18" height="13" rx="2.2" />
        <path d="m3.8 7.2 8.2 6.1 8.2-6.1" />
      </>
    ),
    "mail-open": (
      <>
        <path d="M3.5 10 12 4.2 20.5 10v8.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
        <path d="m4 10.6 8 5.6 8-5.6" />
      </>
    ),
    image: (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
        <circle cx="9" cy="10" r="1.6" />
        <path d="m4.5 18 5.2-5.2 3.4 3.4 2.6-2.6 4 4" />
      </>
    ),
    /** 星标：描边；要实心时外面加 .filled（CSS 里 fill: currentColor） */
    star: <path d="m12 3.8 2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8Z" />,
    paperclip: (
      <path d="m20 11.2-7.9 7.9a5 5 0 0 1-7.1-7.1l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.6-7.6" />
    ),
    user: (
      <>
        <circle cx="12" cy="8" r="3.5" />
        <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
      </>
    ),
    "user-plus": (
      <>
        <circle cx="10" cy="8" r="3.5" />
        <path d="M3.5 20a6.5 6.5 0 0 1 13 0M19 8v6m3-3h-6" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3" />
        <path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.5a3 3 0 0 1 0 5.8M16.5 14a5 5 0 0 1 4 5" />
      </>
    ),
  };

  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

export const themeOptions: Array<{ value: ThemePreference; label: string }> = localized(() => [
  { value: "dark", label: t("深色") },
  { value: "system", label: t("自动") },
  { value: "light", label: t("浅色") },
]);

export function ThemeGlyph({ theme }: { theme: ThemePreference }) {
  if (theme === "dark") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20.3 14.6A7.7 7.7 0 0 1 9.4 3.7 8.4 8.4 0 1 0 20.3 14.6Z" />
      </svg>
    );
  }
  if (theme === "system") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20.5 12a8.5 8.5 0 1 1-2.1-5.6M18.7 3.8v3.4h-3.4M12 7.2V12l3 1.8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="3.8" />
      <path d="M12 2.8v2.1M12 19.1v2.1M4.1 4.1l1.5 1.5M18.4 18.4l1.5 1.5M2.8 12h2.1M19.1 12h2.1M4.1 19.9l1.5-1.5M18.4 5.6l1.5-1.5" />
    </svg>
  );
}

export function ThemeSwitcher({
  value,
  onChange,
}: {
  value: ThemePreference;
  onChange: (value: ThemePreference) => void;
}) {
  // 每个选项自己有悬停提示，选中的那个 aria-checked，外层不再叠一层「当前：…」
  return (
    <div className={`theme-switcher ${value}`} role="radiogroup" aria-label={t("颜色主题")}>
      <span className="theme-switcher-indicator" aria-hidden="true" />
      {themeOptions.map((option) => (
        <Tooltip key={option.value} content={option.label}>
          <Pressable
            role="radio"
            aria-checked={value === option.value}
            aria-label={option.label}
            className={value === option.value ? "active" : ""}
            onClick={() => onChange(option.value)}
          >
            <ThemeGlyph theme={option.value} />
          </Pressable>
        </Tooltip>
      ))}
    </div>
  );
}

export function HiveLogo({ compact = false }: { compact?: boolean }) {
  return (
    <span className={`hive-logo ${compact ? "compact" : ""}`} aria-hidden="true">
      <svg viewBox="0 0 48 48" width="40" height="40" fill="none">
        <path d="m24 3 18 10.5v21L24 45 6 34.5v-21L24 3Z" />
        <path d="m24 12 10 6v12l-10 6-10-6V18l10-6Z" />
        <circle cx="24" cy="24" r="2.75" />
      </svg>
    </span>
  );
}

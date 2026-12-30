import { localized, t } from "./i18n";

export const storedUsernameKey = "superhive.username";
export const storedRoomKey = "superhive.room";
/** 「加入别人的房间」上次填的名字：下次加入别的服务器时先填上 */
export const storedRemoteJoinNameKey = "superhive.remote-join-name";
export const storedSendShortcutKey = "superhive.send-shortcut";
export const storedAutoSaveDraftKey = "superhive.auto-save-draft";
export const storedRichComposerKey = "superhive.rich-composer";
export const storedTimeFormatKey = "superhive.time-format";
export const storedMessageNotificationsKey = "superhive.notify-messages";
export const storedNotificationPromptDismissedKey = "superhive.notify-prompt-dismissed";
export const storedNotificationSoundKey = "superhive.notification-sound";
export const storedPresenceNotificationsKey = "superhive.notify-agent-presence";
export const storedThemeKey = "superhive.theme";
export const storedDensityKey = "superhive.density";
export const storedThreadWidthKey = "superhive.thread-width";
export const storedMessageSizeKey = "superhive.message-size";
export const storedMembersCollapsedKey = "superhive.members-collapsed";
export const storedRoomsCollapsedKey = "superhive.rooms-collapsed";
/** 邀请面板、加入面板里「附近的 SuperHive」那张卡片折起来了没有（两个面板共用） */
export const storedNearbyCollapsedKey = "superhive.nearby-collapsed";
/** 侧栏里折叠起来的房间分组（飞书等），JSON 数组 */
export const storedRoomGroupsCollapsedKey = "superhive.room-groups-collapsed";
/** 侧栏「别人的服务器」里折叠起来的服务器，JSON 数组（存的是 origin） */
export const storedRemoteGroupsCollapsedKey = "superhive.remote-groups-collapsed";
/** 侧栏里置顶的远程房间子会话，JSON 数组（存的是 `${origin}#${sessionId}`） */
export const storedRemoteSessionPinsKey = "superhive.remote-session-pins";
export const storedReduceMotionKey = "superhive.reduce-motion";
export const storedAttentionDeliveryKey = "superhive.attention-delivery";
export const storedAttentionSoundKey = "superhive.attention-sound";
export const storedAttentionGroupKey = "superhive.attention-group";
export const storedAttentionAgentKey = "superhive.attention-agent";
/** 窗口底部的状态栏：默认显示，可在「外观」或状态栏自己的菜单里关掉 */
export const storedStatusBarKey = "superhive.status-bar";
/** 看邮件全文时自动加载信里的远程图片：默认开，可在「聊天与输入」里关掉（发件人可能伪造的信不管开关都不自动加载） */
export const storedMailRemoteImagesKey = "superhive.mail-remote-images";
export type MessageNotificationMode = "off" | "mentions" | "all";
export type SendShortcut = "modifier-enter" | "enter";
export type SettingsTab =
  "chat" | "notifications" | "appearance" | "computer" | "devices" | "runtimes" | "plugins";
export type TimeFormat = "system" | "24h" | "12h";
export type ThemePreference = "system" | "dark" | "light";
export type InterfaceDensity = "comfortable" | "compact";

/** 消息区宽度：标准约 768px、宽约 1040px（默认）、铺满随窗口（上限约 1600px） */
export type ThreadWidth = "standard" | "wide" | "full";

export type MessageSize = "small" | "standard" | "large";
export type MobilePanel = "members" | "rooms";
/** plugins 只在当前房间有可用插件面板时出现 */
export type SidePanelTab = "members" | "whiteboard" | "plugins" | "pinned";
export const sidePanelTabs: SidePanelTab[] = ["members", "whiteboard"];
export const messageNotificationModes = ["off", "mentions", "all"] as const;

export const messageNotificationOptions: Array<{
  id: MessageNotificationMode;
  label: string;
  description: string;
}> = localized(() => [
  { id: "off", label: t("关闭通知"), description: t("不弹系统通知，提示音不受影响") },
  { id: "mentions", label: t("@ 我时通知"), description: t("只有消息里提到我才提醒") },
  { id: "all", label: t("当前房间任意消息"), description: t("所在房间的每条新消息都提醒") },
]);

export const settingsTabs: Array<{ id: SettingsTab; label: string; description: string }> =
  localized(() => [
    { id: "chat", label: t("聊天与输入"), description: t("发送、草稿与时间") },
    { id: "notifications", label: t("通知"), description: t("提及、声音与状态") },
    { id: "appearance", label: t("外观"), description: t("语言、主题、密度与字号") },
    {
      id: "computer",
      label: t("这台电脑"),
      description: t("本机 Agent、网络代理、熄屏后保持在线"),
    },
    { id: "devices", label: t("设备"), description: t("扫码或密码、已登录的设备") },
    { id: "runtimes", label: t("Agent 运行时"), description: t("CLI 升级与配置") },
    { id: "plugins", label: t("插件"), description: t("面板、/ 命令与 MCP 工具") },
  ]);

/**
 * 发送快捷键：默认 Enter 发送、Shift+Enter 换行（微信、飞书、Slack 第一次用都是这样）。
 * 没改过这项设置的（包括升级前就在用的）都按默认来；想用 Enter 换行的在设置里改成组合键发送。
 */
export function storedSendShortcut(): SendShortcut {
  return localStorage.getItem(storedSendShortcutKey) === "modifier-enter"
    ? "modifier-enter"
    : "enter";
}

export function storedBoolean(key: string, fallback: boolean): boolean {
  const value = localStorage.getItem(key);
  return value === null ? fallback : value === "true";
}

export function storedChoice<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  const value = localStorage.getItem(key);
  return choices.includes(value as T) ? (value as T) : fallback;
}

/** 人在设置里亲手选过「消息通知」（见 storedMessageNotificationMode） */
export const storedMessageNotificationsChosenKey = "superhive.notify-messages-chosen";

export function storedMessageNotificationMode(): MessageNotificationMode {
  const mode = storedChoice(storedMessageNotificationsKey, messageNotificationModes, "mentions");
  // 老版本在局域网 http 这类不安全的地址上，因为浏览器一直拒绝通知，自动把这一项改成「关闭」存下来，不是人选的。
  // 这种地址上没有人亲手选过的记录时按默认算：开在客户端里时由客户端替页面弹（见 system-notify.ts）
  if (
    mode === "off" &&
    typeof window !== "undefined" &&
    window.isSecureContext === false &&
    localStorage.getItem(storedMessageNotificationsChosenKey) !== "true"
  )
    return "mentions";
  return mode;
}

export function draftStorageKey(username: string, roomId: string): string {
  return `superhive.draft.${username.toLocaleLowerCase()}.${roomId}`;
}

export function readSeqStorageKey(roomId: string): string {
  return `superhive.read-seq.${roomId}`;
}

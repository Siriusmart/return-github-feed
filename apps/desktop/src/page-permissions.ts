/**
 * 本机 Hive 页面能用的浏览器权限（来源另外由 main.ts 核对）。别人的服务器不走这里，拿不到麦克风。
 */
const ALLOWED = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "notifications",
  "fullscreen",
]);

export type PermissionScope = {
  /** 摄像头、麦克风（media）要的是哪几样 */
  media?: readonly (string | undefined)[] | undefined;
  isMainFrame?: boolean | undefined;
};

/** 输入框的语音输入：只给麦克风，带摄像头的不给；页面里嵌的预览、插件这些框架也不给 */
export function isMicrophoneOnly(permission: string, scope: PermissionScope): boolean {
  return (
    permission === "media" &&
    scope.isMainFrame === true &&
    Boolean(scope.media?.length) &&
    scope.media!.every((kind) => kind === "audio")
  );
}

export function pagePermissionAllowed(permission: string, scope: PermissionScope): boolean {
  return ALLOWED.has(permission) || isMicrophoneOnly(permission, scope);
}

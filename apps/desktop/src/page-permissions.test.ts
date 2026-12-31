import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isMicrophoneOnly, pagePermissionAllowed } from "./page-permissions.js";

describe("本机页面的浏览器权限", () => {
  const main = { isMainFrame: true };

  it("语音输入只要麦克风，给", () => {
    expect(pagePermissionAllowed("media", { ...main, media: ["audio"] })).toBe(true);
  });

  it("带摄像头、说不清要什么、嵌在页面里的框架来要，都不给", () => {
    for (const media of [["video"], ["audio", "video"], ["unknown"], [undefined], [], undefined])
      expect(pagePermissionAllowed("media", { ...main, media })).toBe(false);
    expect(pagePermissionAllowed("media", { isMainFrame: false, media: ["audio"] })).toBe(false);
    expect(pagePermissionAllowed("media", { media: ["audio"] })).toBe(false);
  });

  it("原来给的照旧，别的照旧不给", () => {
    for (const permission of [
      "clipboard-read",
      "clipboard-sanitized-write",
      "notifications",
      "fullscreen",
    ])
      expect(pagePermissionAllowed(permission, {})).toBe(true);
    for (const permission of ["geolocation", "midi", "display-capture", "openExternal"])
      expect(pagePermissionAllowed(permission, { ...main, media: ["audio"] })).toBe(false);
    expect(isMicrophoneOnly("notifications", { ...main, media: ["audio"] })).toBe(false);
  });

  it("别人的服务器仍然只有写剪贴板、通知和全屏", () => {
    const source = readFileSync(path.join(import.meta.dirname, "main.ts"), "utf8");
    expect(source).toContain(
      'const remotePermissions = new Set(["clipboard-sanitized-write", "notifications", "fullscreen"]);',
    );
  });
});

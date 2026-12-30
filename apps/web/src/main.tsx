import "./storage-migration";
import "./scrollbar-mode";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AccessGate } from "./access-gate";
import { serverBase } from "./server-base";
import { DevStatusBanner } from "./dev-status-banner";
import { SandboxBadge } from "./sandbox-badge";
import { syncDesktopTitlebar } from "./desktop-titlebar";
import { installDesktopPrompts } from "./desktop-prompts";
import { installStaleChunkRecovery } from "./stale-chunk";
import { applyEmbedMarks } from "./embed-mode";
import "./styles.css";

if (import.meta.env.DEV) {
  void import("./styles/dev-ai-ins.css");
}

// 嵌在别人的桌面端主窗口里（地址上带 ?superhive-embed=…）：第一次画之前就标好，不先画出左侧栏再藏
applyEmbedMarks();
// 桌面端：顶栏高度和主题颜色同步给窗口按钮（浏览器里什么都不做）
syncDesktopTitlebar();
// 桌面端要问人、要检查新版本时在网页里弹，不弹系统对话框（浏览器里什么都不做）
installDesktopPrompts();
// 发版后旧页面加载不到按需拆分的代码块：自动刷新一次（访客页面也要）
installStaleChunkRecovery();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AccessGate />
    {import.meta.env.DEV ? <DevStatusBanner /> : null}
    <SandboxBadge base={serverBase()} />
  </StrictMode>,
);

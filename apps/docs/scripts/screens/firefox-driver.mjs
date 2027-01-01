// 隔离无头 Firefox 驱动（经仓库已装的 Playwright Firefox）：实现 screens.mjs / readme-preview.mjs
// 使用的最小 CDP 形状接口，不碰 Chrome，也不触发 macOS 系统钥匙串或权限弹窗。
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../../..");

function loadPlaywright() {
  const desktopPkg = path.join(ROOT, "apps/desktop/package.json");
  const req = createRequire(desktopPkg);
  return req("@playwright/test");
}

export function hasPlaywrightFirefox() {
  try {
    const pw = loadPlaywright();
    const exe = pw?.firefox?.executablePath?.();
    return Boolean(exe && fs.existsSync(exe));
  } catch {
    return false;
  }
}

/**
 * 解析截图所用的无头浏览器：
 * - macOS 默认严格使用隔离 Playwright Firefox，不因 CHROME_PATH 或缺 Firefox 隐式回退到 Chrome；
 *   若缺少 Playwright Firefox，直接报错并说明安装命令，或由调用方显式传入 --browser chrome。
 * - 其他平台默认使用 Chrome（除非显式指定 --browser firefox）。
 */
export function resolveBrowser({
  browserArg,
  platform = process.platform,
  hasFirefox = hasPlaywrightFirefox(),
} = {}) {
  if (browserArg !== undefined && !["firefox", "chrome"].includes(browserArg))
    throw new Error(`--browser 只能是 firefox / chrome：${browserArg}`);
  const selected = browserArg ?? (platform === "darwin" ? "firefox" : "chrome");
  if (selected === "firefox" && !hasFirefox) {
    throw new Error(
      "未找到 Playwright Firefox，无法在隔离无头 Firefox 中截图（已阻止自动回退 Chrome）。" +
        "请先运行 `pnpm --filter @superhive/desktop exec playwright install firefox`，或确认风险后显式传入 `--browser chrome`。",
    );
  }
  return selected;
}

export async function launchFirefox() {
  const pw = loadPlaywright();
  const browser = await pw.firefox.launch({ headless: true });

  let viewport = { width: 1440, height: 900 };
  let deviceScaleFactor = 2;
  let hasTouch = false;
  let timezoneId = "Asia/Shanghai";
  let reducedMotion = "no-preference";
  let nextScriptId = 0;
  const initScripts = new Map();
  let context = null;
  let page = null;

  async function resetContext() {
    if (context) {
      await context.close().catch(() => undefined);
      context = null;
      page = null;
    }
  }

  async function ensurePage() {
    if (page && !page.isClosed()) return page;
    context = await browser.newContext({
      viewport,
      deviceScaleFactor,
      hasTouch,
      timezoneId,
      reducedMotion,
    });
    for (const source of initScripts.values()) await context.addInitScript(source);
    page = await context.newPage();
    return page;
  }

  const cdp = {
    async send(method, params = {}) {
      switch (method) {
        case "Page.enable":
        case "Runtime.enable":
          return {};
        case "Emulation.setTimezoneOverride":
          if (params.timezoneId) timezoneId = params.timezoneId;
          return {};
        case "Emulation.setDeviceMetricsOverride":
          viewport = {
            width: Math.max(1, Math.round(params.width ?? viewport.width)),
            height: Math.max(1, Math.round(params.height ?? viewport.height)),
          };
          if (params.deviceScaleFactor) deviceScaleFactor = params.deviceScaleFactor;
          if (typeof params.mobile === "boolean") hasTouch = params.mobile;
          if (page && !page.isClosed()) await page.setViewportSize(viewport);
          return {};
        case "Emulation.setTouchEmulationEnabled":
          hasTouch = Boolean(params.enabled);
          return {};
        case "Emulation.setEmulatedMedia": {
          const rm = params.features?.find((f) => f.name === "prefers-reduced-motion");
          if (rm) reducedMotion = rm.value === "reduce" ? "reduce" : "no-preference";
          if (page && !page.isClosed()) await page.emulateMedia({ reducedMotion });
          return {};
        }
        case "Emulation.setDefaultBackgroundColorOverride":
          return {};
        case "Page.addScriptToEvaluateOnNewDocument": {
          const identifier = String(++nextScriptId);
          initScripts.set(identifier, params.source ?? "");
          return { identifier };
        }
        case "Page.removeScriptToEvaluateOnNewDocument":
          initScripts.delete(params.identifier);
          return {};
        case "Page.navigate": {
          const url = params.url ?? "about:blank";
          if (url === "about:blank") {
            await resetContext();
            return {};
          }
          // 每次切目标页面都新建干净的隔离上下文：无残留 localStorage、草稿或鼠标位置
          await resetContext();
          const current = await ensurePage();
          if (url.startsWith("data:text/html;base64,")) {
            const html = Buffer.from(url.slice("data:text/html;base64,".length), "base64").toString(
              "utf8",
            );
            await current.setContent(html, { waitUntil: "load" });
          } else {
            await current.goto(url, { waitUntil: "domcontentloaded" });
          }
          return {};
        }
        case "Input.dispatchMouseEvent": {
          const current = await ensurePage();
          if (params.type === "mouseMoved") {
            await current.mouse.move(params.x ?? 0, params.y ?? 0);
          } else if (params.type === "mousePressed") {
            await current.mouse.down();
          } else if (params.type === "mouseReleased") {
            await current.mouse.up();
          }
          return {};
        }
        case "Input.insertText": {
          const current = await ensurePage();
          await current.keyboard.insertText(params.text ?? "");
          return {};
        }
        case "Page.captureScreenshot": {
          const current = await ensurePage();
          const clip = params.clip
            ? {
                x: Math.max(0, Math.round(params.clip.x)),
                y: Math.max(0, Math.round(params.clip.y)),
                width: Math.max(1, Math.round(params.clip.width)),
                height: Math.max(1, Math.round(params.clip.height)),
              }
            : undefined;
          const buffer = await current.screenshot({
            type: "png",
            ...(clip ? { clip } : {}),
          });
          return { data: buffer.toString("base64") };
        }
        default:
          throw new Error(`firefox-driver 未实现的方法：${method}`);
      }
    },
    async evaluate(expression) {
      const current = await ensurePage();
      return current.evaluate(expression);
    },
    close() {
      void resetContext();
    },
  };

  const close = async () => {
    await resetContext();
    await browser.close().catch(() => undefined);
  };

  return { cdp, close };
}

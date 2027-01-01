#!/usr/bin/env node
// 生成 README 顶部的桌面客户端预览图（docs/assets/readme-preview.{,en.}{light,dark}.webp）：
// 用与 docs:screens 相同的隔离演示 Server 和构建产物，按真实 macOS 桌面端自定义标题栏模式
// （data-desktop="mac" + data-titlebar="mac"，左上角给红黄绿交通灯留出 78px 真实安全区）
// 截取最新客户端界面，再套上原生 macOS 窗口圆角、交通灯、细边框与柔和阴影输出透明底 WebP。
//
//   pnpm --filter @superhive/docs readme:preview            # 中英×浅深四张全出
//   pnpm --filter @superhive/docs readme:preview --no-build # 复用已有 apps/web/dist
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { findChrome, launchChrome } from "../../../scripts/screenshot.mjs";
import { hasPlaywrightFirefox, launchFirefox } from "./screens/firefox-driver.mjs";
import { checkoutHtml, orderHtml } from "./screens/demo-assets.mjs";
import { SCALE, TIME_ZONE, captureShot, renderAsset, startDemo } from "./screens.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const OUT_DIR = path.resolve(ROOT, "docs/assets");

/** 客户端窗口视口（CSS 像素）：中英状态栏与侧栏房间行均完整不截断，同时完整呈现提问卡、实时执行卡与底部内置终端 */
const WINDOW = { width: 1520, height: 974, radius: 12 };
/** 透明画布外边距（CSS 像素）：为原生 macOS 柔和投影留足空间，不裁边 */
const PAD = { top: 20, right: 28, bottom: 42, left: 28 };
/** 最终导出的 WebP 像素宽度（在 GitHub README width="900" 下达 2.2× 视网膜清晰度） */
const EXPORT_WIDTH = 2000;

/** 与 apps/desktop/src/titlebar.ts（DEFAULT_HEADER_HEIGHT=52, MAC_BUTTONS_X=18）严格对齐 */
const TRAFFIC_LIGHTS = {
  x: 18,
  y: 20, // 12px 圆点在 52px 顶栏中垂直居中（20 + 6 = 26）
  size: 12,
  gap: 8,
};

const VARIANTS = [
  { locale: "zh-CN", theme: "light", file: "readme-preview.light.webp" },
  { locale: "zh-CN", theme: "dark", file: "readme-preview.dark.webp" },
  { locale: "en", theme: "light", file: "readme-preview.en.light.webp" },
  { locale: "en", theme: "dark", file: "readme-preview.en.dark.webp" },
];

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} 失败`)),
    );
  });
}

/** 构造贴近原生 macOS Electron 窗口的外壳页面（透明画布 + 圆角裁切 + 原生交通灯 + 精致细边与投影） */
function frameHtml({ src, theme }) {
  const dark = theme === "dark";
  const canvasW = WINDOW.width + PAD.left + PAD.right;
  const canvasH = WINDOW.height + PAD.top + PAD.bottom;
  const border = dark ? "rgb(255 255 255 / 0.14)" : "rgb(0 0 0 / 0.11)";
  const innerRim = dark
    ? "inset 0 1px 0 rgb(255 255 255 / 0.09), inset 0 0 0 0.5px rgb(255 255 255 / 0.06)"
    : "inset 0 1px 0 rgb(255 255 255 / 0.7), inset 0 0 0 0.5px rgb(0 0 0 / 0.04)";
  const shadow = dark
    ? "0 24px 54px -10px rgb(0 0 0 / 0.72), 0 8px 20px -6px rgb(0 0 0 / 0.48), 0 0 0 1px rgb(255 255 255 / 0.14)"
    : "0 22px 48px -12px rgb(15 23 42 / 0.22), 0 8px 18px -6px rgb(15 23 42 / 0.11), 0 0 0 1px rgb(0 0 0 / 0.10)";
  const dotStroke = dark ? "rgb(0 0 0 / 0.30)" : "rgb(0 0 0 / 0.14)";
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${canvasW}px;
    height: ${canvasH}px;
    background: transparent;
    overflow: hidden;
  }
  body {
    padding: ${PAD.top}px ${PAD.right}px ${PAD.bottom}px ${PAD.left}px;
  }
  .window {
    position: relative;
    width: ${WINDOW.width}px;
    height: ${WINDOW.height}px;
    border-radius: ${WINDOW.radius}px;
    box-shadow: ${shadow};
    background: ${dark ? "#212121" : "#ffffff"};
  }
  .viewport {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    border-radius: ${WINDOW.radius}px;
  }
  .viewport img {
    display: block;
    width: 100%;
    height: 100%;
  }
  .rim {
    position: absolute;
    inset: 0;
    border-radius: ${WINDOW.radius}px;
    box-shadow: ${innerRim};
    outline: 0.5px solid ${border};
    outline-offset: -0.5px;
    pointer-events: none;
  }
  .lights {
    position: absolute;
    left: ${TRAFFIC_LIGHTS.x}px;
    top: ${TRAFFIC_LIGHTS.y}px;
    display: flex;
    gap: ${TRAFFIC_LIGHTS.gap}px;
    pointer-events: none;
  }
  .lights i {
    display: block;
    width: ${TRAFFIC_LIGHTS.size}px;
    height: ${TRAFFIC_LIGHTS.size}px;
    border-radius: 50%;
    box-shadow: inset 0 0 0 0.5px ${dotStroke};
  }
  .lights .close { background: #ff5f57; }
  .lights .min { background: #febc2e; }
  .lights .max { background: #28c840; }
</style>
</head>
<body>
  <div class="window">
    <div class="viewport">
      <img src="${src}" alt="">
      <div class="lights" aria-hidden="true">
        <i class="close"></i>
        <i class="min"></i>
        <i class="max"></i>
      </div>
      <div class="rim" aria-hidden="true"></div>
    </div>
  </div>
</body>
</html>`;
}

async function renderFramed(cdp, rawPngPath, theme, outFile) {
  const raw = fs.readFileSync(rawPngPath);
  const src = `data:image/png;base64,${raw.toString("base64")}`;
  const canvasW = WINDOW.width + PAD.left + PAD.right;
  const canvasH = WINDOW.height + PAD.top + PAD.bottom;

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: canvasW,
    height: canvasH,
    deviceScaleFactor: SCALE,
    mobile: false,
  });
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
    color: { r: 0, g: 0, b: 0, a: 0 },
  });
  try {
    await cdp.send("Page.navigate", { url: "about:blank" });
    await cdp.send("Page.navigate", {
      url: `data:text/html;base64,${Buffer.from(frameHtml({ src, theme })).toString("base64")}`,
    });
    await cdp.evaluate(`(async () => {
      while (document.readyState !== "complete") await new Promise((r) => setTimeout(r, 40));
      await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
    })()`);
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      omitBackground: true,
      clip: { x: 0, y: 0, width: canvasW, height: canvasH, scale: 1 },
    });
    await sharp(Buffer.from(shot.data, "base64"))
      .resize({ width: EXPORT_WIDTH })
      .webp({ quality: 90, alphaQuality: 100, effort: 6 })
      .toFile(outFile);
    const meta = await sharp(outFile).metadata();
    const bytes = fs.statSync(outFile).size;
    console.log(
      `${path.relative(ROOT, outFile)}  ${meta.width}×${meta.height}  ${(bytes / 1024).toFixed(1)} KB`,
    );
  } finally {
    await cdp.send("Emulation.setDefaultBackgroundColorOverride");
  }
}

/** 用 Sharp + SVG 合成透明底圆角 macOS 窗口框、交通灯与柔和阴影（无头 Firefox 无需 omitBackground） */
async function renderFramedSharp(rawPngPath, theme, outFile) {
  const dark = theme === "dark";
  const w = WINDOW.width * SCALE;
  const h = WINDOW.height * SCALE;
  const padTop = PAD.top * SCALE;
  const padRight = PAD.right * SCALE;
  const padBottom = PAD.bottom * SCALE;
  const padLeft = PAD.left * SCALE;
  const canvasW = w + padLeft + padRight;
  const canvasH = h + padTop + padBottom;
  const r = WINDOW.radius * SCALE;

  // 1. 柔和投影底图（SVG feDropShadow 渲染成透明底图层）
  const shadowColor = dark ? "rgba(0,0,0,0.68)" : "rgba(15,23,42,0.22)";
  const shadowColor2 = dark ? "rgba(0,0,0,0.42)" : "rgba(15,23,42,0.10)";
  const shadowSvg =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}">
    <defs>
      <filter id="s1" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="${14 * SCALE}" stdDeviation="${16 * SCALE}" flood-color="${shadowColor}"/>
        <feDropShadow dx="0" dy="${4 * SCALE}" stdDeviation="${5 * SCALE}" flood-color="${shadowColor2}"/>
      </filter>
    </defs>
    <rect x="${padLeft}" y="${padTop}" width="${w}" height="${h}" rx="${r}" ry="${r}" fill="${dark ? "#212121" : "#ffffff"}" filter="url(#s1)"/>
  </svg>`);

  // 2. 圆角裁切窗口截图
  const maskSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect x="0" y="0" width="${w}" height="${h}" rx="${r}" ry="${r}" fill="#fff"/>
  </svg>`);
  const roundedWindow = await sharp(rawPngPath)
    .resize(w, h)
    .ensureAlpha()
    .composite([{ input: maskSvg, blend: "dest-in" }])
    .png()
    .toBuffer();

  // 3. 原生 macOS 交通灯 + 精致细边框叠加层
  const border = dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.11)";
  const topHighlight = dark ? "rgba(255,255,255,0.09)" : "rgba(255,255,255,0.7)";
  const dotStroke = dark ? "rgba(0,0,0,0.30)" : "rgba(0,0,0,0.14)";
  const dotR = (TRAFFIC_LIGHTS.size * SCALE) / 2;
  const dotCy = padTop + TRAFFIC_LIGHTS.y * SCALE + dotR;
  const dots = ["#ff5f57", "#febc2e", "#28c840"]
    .map((fill, i) => {
      const cx =
        padLeft +
        TRAFFIC_LIGHTS.x * SCALE +
        dotR +
        i * (TRAFFIC_LIGHTS.size + TRAFFIC_LIGHTS.gap) * SCALE;
      return `<circle cx="${cx}" cy="${dotCy}" r="${dotR - 0.5}" fill="${fill}" stroke="${dotStroke}" stroke-width="1"/>`;
    })
    .join("");
  const chromeSvg =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}">
    ${dots}
    <rect x="${padLeft + 0.5}" y="${padTop + 0.5}" width="${w - 1}" height="${h - 1}" rx="${r}" ry="${r}" fill="none" stroke="${border}" stroke-width="1"/>
    <path d="M ${padLeft + r} ${padTop + 1.5} H ${padLeft + w - r}" stroke="${topHighlight}" stroke-width="1" fill="none"/>
  </svg>`);

  const framed = await sharp(shadowSvg)
    .composite([
      { input: roundedWindow, left: padLeft, top: padTop },
      { input: chromeSvg, left: 0, top: 0 },
    ])
    .png()
    .toBuffer();

  await sharp(framed)
    .resize({ width: EXPORT_WIDTH })
    .webp({ quality: 90, alphaQuality: 100, effort: 6 })
    .toFile(outFile);
  const meta = await sharp(outFile).metadata();
  const bytes = fs.statSync(outFile).size;
  console.log(
    `${path.relative(ROOT, outFile)}  ${meta.width}×${meta.height}  ${(bytes / 1024).toFixed(1)} KB`,
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      "no-build": { type: "boolean", default: false },
      out: { type: "string", default: OUT_DIR },
      browser: { type: "string" },
      chrome: { type: "string" },
    },
  });
  if (values.browser && !["firefox", "chrome"].includes(values.browser))
    throw new Error(`--browser 只能是 firefox / chrome：${values.browser}`);
  const browser =
    values.browser ??
    (values.chrome || process.env.CHROME_PATH
      ? "chrome"
      : process.platform === "darwin" && hasPlaywrightFirefox()
        ? "firefox"
        : "chrome");
  if (!values["no-build"]) {
    for (const pkg of ["@superhive/protocol", "@superhive/web"])
      await run("pnpm", ["--filter", pkg, "build"]);
  }
  if (!fs.existsSync(path.join(ROOT, "apps/web/dist/index.html")))
    throw new Error("没有网页构建产物（apps/web/dist），去掉 --no-build 重新构建");

  const outDir = path.resolve(values.out);
  fs.mkdirSync(outDir, { recursive: true });

  const shotConfig = {
    name: "readme-preview",
    room: "web",
    desktop: true,
    titlebar: "mac",
    width: WINDOW.width,
    height: WINDOW.height,
    terminal: { height: 196 },
    palette: false,
    prepare: [
      `__shot.find(".worktree-batch")`,
      `__shot.find(".session-branch")`,
      `__shot.click(".terminal-toggle")`,
      `__shot.find(".xterm-rows")`,
      `__shot.scrollTo((el) => el.matches(".awaiting"), 12)`,
    ],
  };

  let browserSession;
  try {
    browserSession =
      browser === "firefox" ? await launchFirefox() : await launchChrome(findChrome(values.chrome));
    const { cdp } = browserSession;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: TIME_ZONE });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });

    for (const locale of ["zh-CN", "en"]) {
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hive-readme-preview-")));
      let demo;
      try {
        await renderAsset(cdp, checkoutHtml(locale), path.join(home, "assets/checkout.png"));
        await renderAsset(cdp, orderHtml(locale), path.join(home, "assets/order.png"));
        demo = await startDemo(home);
        for (const variant of VARIANTS.filter((item) => item.locale === locale)) {
          const rawFile = path.join(home, `${variant.locale}.${variant.theme}.raw.png`);
          await captureShot(cdp, demo, shotConfig, variant.theme, rawFile, locale);
          if (browser === "firefox")
            await renderFramedSharp(rawFile, variant.theme, path.join(outDir, variant.file));
          else await renderFramed(cdp, rawFile, variant.theme, path.join(outDir, variant.file));
        }
      } finally {
        await demo?.stop();
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
    cdp.close();
  } finally {
    await browserSession?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main();
  } catch (error) {
    console.error(`[readme-preview] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

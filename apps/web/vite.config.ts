import aiIns from "@ai-ins/vite";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { hiveDevStatus } from "./dev-status-plugin";
import { pptxPreviewPatches } from "./pptx-preview-plugin";
import { hiveFavicon } from "./favicon-plugin";
import { bundledTestingPlugin } from "./testing-plugin-build";
import { hivePrecompress } from "./compress-plugin";

const version = (
  JSON.parse(
    readFileSync(
      path.resolve(import.meta.dirname, "../../packages/superhive/package.json"),
      "utf8",
    ),
  ) as { version: string }
).version;
let commit: string | undefined;
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    encoding: "utf8",
    timeout: 5_000,
  }).trim();
} catch {
  commit = undefined;
}

export default defineConfig({
  define: { __HIVE_FEEDBACK_BUILD__: JSON.stringify({ version, commit }) },
  plugins: [
    hiveDevStatus(),
    aiIns(),
    react(),
    bundledTestingPlugin(),
    hiveFavicon(),
    pptxPreviewPatches(),
    // 构建产物旁边放 .br / .gz，Server 直接发压好的（apps/server/src/app.ts 的 fastifyStatic）
    hivePrecompress(),
  ],
  // 开发时依赖预构建不走上面的 plugins，pptx-preview 的补丁要在这里再挂一次
  optimizeDeps: { rolldownOptions: { plugins: [pptxPreviewPatches()] } },
  server: {
    port: 5188,
    // Vite 默认只认 localhost 和 IP，别的主机名一律 403（防 DNS 重绑定）。开发时邀请链接可以选 Tailscale，
    // 主机名是 机器名.tailnet名.ts.net，不放行的话对方打开只看到「Blocked request」。只放行 Tailscale 的域名。
    allowedHosts: [".ts.net"],
  },
});

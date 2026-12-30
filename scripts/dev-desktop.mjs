// 桌面和浏览器共用同一个开发环境。只收尾自己启动的进程，复用的 dev-web 留给原终端管理。
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { devMarkerActive, devMarkerPath, readDevMarker } from "./dev-marker.mjs";
import { startProcess } from "./dev-process.mjs";

const serverPort = Number(process.env.HIVE_PORT ?? 8787);
const webPort = Number(process.env.HIVE_DEV_WEB_PORT ?? 5188);
const web = `http://127.0.0.1:${webPort}`;
const markerPath = devMarkerPath(serverPort);
let launcher;
let desktop;
let stopping = false;
async function stop() {
  stopping = true;
  await Promise.all([desktop?.stop(), launcher?.stop()]);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void stop());

function currentDev() {
  const marker = readDevMarker(markerPath);
  if (!devMarkerActive(marker)) return;
  if (marker.repo !== process.cwd() || marker.port !== serverPort || marker.webPort !== webPort)
    throw new Error("已有开发服务使用不同仓库或端口，请检查 HIVE_PORT 和 HIVE_DEV_WEB_PORT。");
  return marker;
}

async function ready(marker) {
  if (marker?.state !== "ready" || !marker.viteId) return false;
  try {
    const options = { redirect: "error", signal: globalThis.AbortSignal.timeout(1500) };
    const [vite, hive] = await Promise.all([
      globalThis.fetch(web + "/__hive-dev/status", options),
      globalThis.fetch(`http://127.0.0.1:${serverPort}/health`, options),
    ]);
    return (
      vite.ok &&
      vite.headers.get("x-superhive-vite") === marker.viteId &&
      (await vite.json()).generation === marker.generation &&
      hive.ok &&
      (await hive.json()).status === "ok"
    );
  } catch {
    return false;
  }
}

async function run() {
  if (
    ![serverPort, webPort].every((n) => Number.isInteger(n) && n > 0 && n <= 65535) ||
    serverPort === webPort
  )
    throw new Error("请设置两个不同的有效端口 HIVE_PORT 和 HIVE_DEV_WEB_PORT。");
  const existing = currentDev();
  if (!existing) {
    launcher = startProcess(process.execPath, ["scripts/dev.mjs"], {
      env: { ...process.env, HIVE_NO_OPEN: "1" },
    });
  }
  const pid = existing?.pid ?? launcher.child.pid;
  const deadline = Date.now() + 180_000;
  while (!stopping) {
    const marker = currentDev();
    if (launcher?.finished || (marker && marker.pid !== pid) || marker?.state === "failed")
      throw new Error("开发服务未能启动，请查看 dev-web 日志。");
    if (await ready(marker)) break;
    if (Date.now() > deadline) throw new Error(`等待 ${web} 和 Hive 就绪超时。`);
    await delay(250);
  }
  if (stopping) return;
  const readyMarker = currentDev();
  let browserUrl = web;
  if (readyMarker?.dataDir) {
    try {
      const secret = fs.readFileSync(path.join(readyMarker.dataDir, "local-secret"), "utf8").trim();
      if (secret) browserUrl = `${web}/#local=${encodeURIComponent(secret)}`;
    } catch {
      // 读不到时回退到裸地址
    }
  }
  console.log(`[dev] ${existing ? "复用" : "已启动"}本地开发服务，网页可手动打开 ${browserUrl}`);
  desktop = startProcess("pnpm", ["--filter", "@superhive/desktop", "dev"], {
    env: {
      ...process.env,
      SUPERHIVE_DESKTOP_PORT: String(serverPort),
      SUPERHIVE_DESKTOP_DEV_PID: String(pid),
      HIVE_NO_OPEN: "1",
    },
  });
  const { code } = await desktop.exited;
  if (!stopping) process.exitCode = code ?? 1;
}

try {
  await run();
} catch (error) {
  console.error("[dev]", error.message);
  process.exitCode = 1;
} finally {
  await stop();
}

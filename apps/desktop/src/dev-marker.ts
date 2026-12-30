import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 开发版 Hive（仓库里 `pnpm dev`）的端口标记，写的一方是 scripts/dev-marker.mjs，
 * 读的一方还有 packages/superhive/src/dev-marker.ts，格式要改三处一起改。
 *
 * dev-supervisor 换代时先停旧 Server、再起新的，中间有几秒端口空着。桌面端在这几秒里启动，
 * 以前会以为本机没有 Hive，用自己的数据另起一个占住端口，开发版新一代就起不来了（rd #8876）。
 * 现在看到标记就等开发版起来再连。
 */
export type DevMarker = {
  /** pnpm dev 启动器的 pid：supervisor 自更新换进程时它一直在 */
  pid: number;
  supervisorPid?: number;
  port: number;
  /** 同一个 supervisor 启动的 Vite，旧版标记没有这两项。 */
  webPort?: number;
  viteId?: string;
  /** 仓库目录 */
  repo?: string;
  /** 开发 Server 实际使用的数据目录（用于读取 local-secret） */
  dataDir?: string;
  /** supervisor 的状态：starting / building / restarting / ready / failed / reloading … */
  state?: string;
  generation?: number;
  startedAt?: string;
  /** 每 10 秒刷新一次 */
  updatedAt: string;
};

/** 超过这么久没刷新，就当写标记的 supervisor 已经不在了（kill -9 来不及删） */
export const DEV_MARKER_STALE_MS = 30_000;
/** 最多等开发版 Hive 这么久 */
export const DEV_WAIT_MS = 60_000;

/** ~/.superhive/dev-supervisors；只有改名前的 ~/.ai-hive 在、新目录不在时看旧目录（和写的一方一致） */
export function devMarkerDir(
  home = os.homedir(),
  exists: (file: string) => boolean = existsSync,
): string {
  const current = path.join(home, ".superhive");
  const legacy = path.join(home, ".ai-hive");
  return path.join(!exists(current) && exists(legacy) ? legacy : current, "dev-supervisors");
}

export function devMarkerPath(port: number, home?: string): string {
  return path.join(devMarkerDir(home), `${port}.json`);
}

export function readDevMarker(file: string): DevMarker | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<DevMarker>;
    if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0)
      return undefined;
    if (typeof value.updatedAt !== "string" || typeof value.port !== "number") return undefined;
    return value as DevMarker;
  } catch {
    return undefined;
  }
}

/** 写标记的进程还在、最近刷新过：真有一个 pnpm dev 在管这个端口 */
export function devMarkerActive(
  marker: DevMarker | undefined,
  alive: (pid: number) => boolean,
  now = Date.now(),
): marker is DevMarker {
  if (!marker) return false;
  const age = now - Date.parse(marker.updatedAt);
  return Number.isFinite(age) && Math.abs(age) < DEV_MARKER_STALE_MS && alive(marker.pid);
}

/** 读这个端口的标记（过期的也不删：读的一方不动别人的文件，pnpm dev 下次启动会覆盖） */
export function devMarkerFor(port: number, home?: string): DevMarker | undefined {
  return readDevMarker(devMarkerPath(port, home));
}

/** 只认当前仓库的启动器。来源由端口构造，不接受外部传入的 URL。 */
export function devRenderer(
  marker: DevMarker | undefined,
  expected: { launcher: string; repo: string; server: string; alive: (pid: number) => boolean },
): { origin: string; viteId: string } | undefined {
  if (
    !devMarkerActive(marker, expected.alive) ||
    String(marker.pid) !== expected.launcher ||
    marker.repo !== expected.repo ||
    expected.server !== `http://127.0.0.1:${marker.port}` ||
    !marker.supervisorPid ||
    !expected.alive(marker.supervisorPid)
  )
    return;
  const { webPort, viteId } = marker;
  if (
    !webPort ||
    !Number.isInteger(webPort) ||
    webPort < 1 ||
    webPort > 65535 ||
    webPort === marker.port ||
    !viteId ||
    typeof viteId !== "string"
  )
    return;
  return { origin: `http://127.0.0.1:${webPort}`, viteId };
}

export type DevWait =
  /** 没有 pnpm dev 管这个端口 */
  | { kind: "none" }
  /** 开发版 Hive 在（或者等到了） */
  | { kind: "ready"; marker: DevMarker; waitedMs: number }
  /** 等的时候 pnpm dev 停了：端口不再归它 */
  | { kind: "gone"; marker: DevMarker; waitedMs: number }
  /** 等到上限还没起来 */
  | { kind: "timeout"; marker: DevMarker; waitedMs: number };

/**
 * 端口归 pnpm dev 管时，等它的 Hive 通过健康检查。onWait 只在真要等的时候调一次（界面写「开发版正在重启」）。
 * 标记没了、写它的进程没了、心跳停了都算 pnpm dev 已经停了，马上返回 gone，不白等。
 */
export async function waitForDevHive(options: {
  read: () => DevMarker | undefined;
  /** 端口上是不是已经有一个健康的 Hive */
  probe: () => Promise<boolean>;
  alive: (pid: number) => boolean;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onWait?: (marker: DevMarker) => void;
}): Promise<DevWait> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let marker = options.read();
  if (!devMarkerActive(marker, options.alive, now())) return { kind: "none" };
  const started = now();
  if (await options.probe()) return { kind: "ready", marker, waitedMs: 0 };
  options.onWait?.(marker);
  const deadline = started + (options.timeoutMs ?? DEV_WAIT_MS);
  while (now() < deadline) {
    await sleep(options.pollMs ?? 500);
    const current = options.read();
    if (!devMarkerActive(current, options.alive, now()))
      return { kind: "gone", marker, waitedMs: now() - started };
    marker = current;
    if (await options.probe()) return { kind: "ready", marker, waitedMs: now() - started };
  }
  return { kind: "timeout", marker, waitedMs: now() - started };
}

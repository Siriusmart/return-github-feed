// 开发版 Hive「这个端口归我」的标记：pnpm dev 运行期间一直在，桌面端和 `hive start` 看到它，
// 就不会趁换代那几秒端口空着自己起一个 Server 占走端口（rd #8876），而是等开发版起来再连。
// 读的一方：apps/desktop/src/dev-marker.ts、packages/superhive/src/dev-marker.ts，格式要改三处一起改。
import console from "node:console";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";

/** 多久刷新一次 updatedAt；读的一方超过 DEV_MARKER_STALE_MS 没刷新就当它不在了（supervisor 被 kill -9） */
export const DEV_MARKER_HEARTBEAT_MS = 10_000;
export const DEV_MARKER_STALE_MS = 30_000;

/**
 * 桌面端和 `hive start` 的数据目录 ~/.superhive（和 apps/desktop/src/hive-server.ts 的 superhiveHome 一致）。
 * 只有改名前的 ~/.ai-hive 在、~/.superhive 不在时用旧目录：这里要是先建出 ~/.superhive，
 * CLI 就不会再把旧目录迁过来，桌面端也会以为数据是空的。
 */
export function superhiveHomeDir(home = os.homedir()) {
  const current = path.join(home, ".superhive");
  const legacy = path.join(home, ".ai-hive");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

/** 标记目录 ~/.superhive/dev-supervisors，一个端口一个文件（几个 pnpm dev 用不同端口时互不覆盖） */
export function devMarkerDir(home = os.homedir()) {
  return path.join(superhiveHomeDir(home), "dev-supervisors");
}

export function devMarkerPath(port, home) {
  return path.join(devMarkerDir(home), `${port}.json`);
}

export function readDevMarker(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(value?.pid) || value.pid <= 0) return undefined;
    if (typeof value.updatedAt !== "string") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** 进程还在、最近刷新过：真有一个 pnpm dev 在管这个端口 */
export function devMarkerActive(marker, { isAlive = alive, now = Date.now() } = {}) {
  if (!marker) return false;
  const age = now - Date.parse(marker.updatedAt);
  return Number.isFinite(age) && Math.abs(age) < DEV_MARKER_STALE_MS && isAlive(marker.pid);
}

/**
 * 写标记的一方（dev-supervisor）。pid 用 pnpm dev 启动器的：supervisor 自更新时会换进程，
 * 启动器一直在，标记不断；supervisorPid 是写它的这个 supervisor，删的时候只删自己写的。
 */
export class DevPortMarker {
  constructor({
    port,
    webPort,
    viteId,
    repoRoot,
    dataDir,
    pid = process.pid,
    supervisorPid = process.pid,
    file = devMarkerPath(port),
    heartbeatMs = DEV_MARKER_HEARTBEAT_MS,
  }) {
    this.file = file;
    this.heartbeatMs = heartbeatMs;
    this.record = {
      version: 1,
      pid,
      supervisorPid,
      port,
      webPort,
      viteId,
      repo: repoRoot,
      ...(dataDir ? { dataDir } : {}),
      state: "starting",
      generation: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.timer = undefined;
    this.warned = false;
  }

  /** 端口是不是已经归另一个还活着的 pnpm dev（同一个启动器自更新留下的不算） */
  heldByOther(options) {
    const current = readDevMarker(this.file);
    return current && current.pid !== this.record.pid && devMarkerActive(current, options)
      ? current
      : undefined;
  }

  start() {
    this.write();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.write(), this.heartbeatMs);
    this.timer.unref?.();
  }

  /** supervisor 状态变了（building / restarting / ready / failed …） */
  update({ state, generation }) {
    if (typeof state === "string") this.record.state = state;
    if (Number.isSafeInteger(generation)) this.record.generation = generation;
    if (this.timer) this.write();
  }

  write() {
    this.record.updatedAt = new Date().toISOString();
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, `${JSON.stringify(this.record, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      if (!this.warned) console.error("[dev] 无法写入开发版端口标记：", error);
      this.warned = true;
    }
  }

  /** supervisor 自更新：标记留着（写明 reloading），下一代 supervisor 起来接着写 */
  hold() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.record.state = "reloading";
    this.write();
  }

  /** pnpm dev 真的停了：删掉，只删自己写的那份 */
  remove() {
    clearInterval(this.timer);
    this.timer = undefined;
    const current = readDevMarker(this.file);
    if (current && current.supervisorPid !== this.record.supervisorPid) return;
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* 删不掉也只是留一份过期标记，读的一方看心跳就知道它不在了 */
    }
  }
}

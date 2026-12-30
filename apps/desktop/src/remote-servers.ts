/**
 * 别人的 Hive：客户端除了本机 Hive，还能打开别人发来的邀请链接，进入对方的房间。
 *
 * - 每个外部服务器（按 origin 区分）开一个单独的窗口，和本机的主窗口分开：不给 preload，
 *   拿不到终端、选文件这些本机能力；存储放在单独的分区里，访客凭证只在那个 origin 下。
 * - 打开过的服务器记在 remote-servers.json，本机页面的侧栏据此列出「别人的服务器」，点一下切过去。
 *   里面还记着对方页面上次汇报的房间（房间名、未读、等你处理，见 remote-rooms.ts）：对方窗口没开着时
 *   侧栏照样能列出上次的房间，并标明是什么时候的。
 * - superhive:// 深链接：`superhive://join?url=<邀请链接>` 打开别人的房间；
 *   `superhive://agent-join?server=…&room=…&name=…&token=…` 让本机页面弹出「带 Agent 加入」，
 *   由人选本机 Agent 并确认后才会接入。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeRemoteUrl } from "./remote-join-core.js";
import { parseRoomsReport, type RemoteRoomView } from "./remote-rooms.js";

export const DEEP_LINK_SCHEME = "superhive";
/** 别人的服务器共用一个持久化分区：和本机 Hive 的存储分开，重启后访客身份还在 */
export const REMOTE_PARTITION = "persist:superhive-remote";
/** 最多记住多少个服务器；再多按最近打开的留 */
const MAX_SERVERS = 30;

export type RemoteServer = {
  origin: string;
  /** 上次打开的完整地址（带房间和邀请），重新打开时回到这里 */
  url: string;
  addedAt: string;
  lastOpenedAt: string;
  /** 对方 Hive 的名字（对方页面汇报的）；没有就显示地址 */
  name?: string;
  /** 对方页面上次汇报的房间；对方窗口没开时侧栏显示的就是这份 */
  rooms?: RemoteRoomView[];
  /** 上次汇报的时间 */
  reportedAt?: string;
  /** 侧栏菜单里关掉了这台服务器的系统通知（客户端不再替它的页面弹，见 remote-toast.ts）；开着就不写 */
  notify?: false;
};

export type AgentJoinRequest = {
  server: string;
  roomId: string;
  name: string;
  token: string;
};

export type DeepLink =
  { kind: "open"; url: string; origin: string } | ({ kind: "agent-join" } & AgentJoinRequest);

/**
 * 外部服务器地址只认 http(s)，不带用户名密码；返回规范化后的 origin 和完整地址
 * （和本机 Hive 那边共用一份，见 remote-join-core.ts）
 */
export { normalizeRemoteUrl };

/** 只能用一次的票（房主登录 ?login=、设置房主密码 ?setup=）：不记进打开过的服务器列表 */
const ONE_TIME_PARAMS = ["login", "setup"];

/** # 后面只能用一次的参数（交接码 `#房间?handoff=`、一次性会话定位 `session` / `sessions`）：也不记 */
const ONE_TIME_HASH_PARAMS = ["handoff", "session", "sessions"];

function withoutHandoff(hash: string): string {
  const [room = "", query] = hash.replace(/^#/, "").split("?", 2);
  if (query === undefined) return hash;
  const params = new URLSearchParams(query);
  if (!ONE_TIME_HASH_PARAMS.some((name) => params.has(name))) return hash;
  for (const name of ONE_TIME_HASH_PARAMS) params.delete(name);
  const rest = params.toString();
  return `#${room}${rest ? `?${rest}` : ""}`;
}

/** 记进列表的地址：去掉只能用一次的票和交接码，其余照旧 */
export function rememberedUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const hash = withoutHandoff(parsed.hash);
  if (!ONE_TIME_PARAMS.some((name) => parsed.searchParams.has(name)) && hash === parsed.hash)
    return url;
  for (const name of ONE_TIME_PARAMS) parsed.searchParams.delete(name);
  return `${parsed.origin}${parsed.pathname}${parsed.search}${hash}`;
}

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[\p{L}\p{N}_.-]{1,64}$/u;
const TOKEN = /^[A-Za-z0-9_-]{8,256}$/;

/** 解析 superhive:// 深链接；格式不对或参数可疑时返回 undefined（什么都不做） */
export function parseDeepLink(input: string): DeepLink | undefined {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== `${DEEP_LINK_SCHEME}:`) return undefined;
  // superhive://join?… 里 join 是 host；superhive:join?… 时在 pathname
  const action = (parsed.host || parsed.pathname).replace(/^\/+|\/+$/g, "");
  const params = parsed.searchParams;
  if (action === "join" || action === "open") {
    const target = normalizeRemoteUrl(params.get("url") ?? "");
    return target ? { kind: "open", ...target } : undefined;
  }
  if (action === "agent-join") {
    const server = normalizeRemoteUrl(params.get("server") ?? "");
    const roomId = params.get("room") ?? "";
    const name = params.get("name") ?? "";
    const token = params.get("token") ?? "";
    if (!server || !ROOM_ID.test(roomId) || !NAME.test(name) || !TOKEN.test(token))
      return undefined;
    return { kind: "agent-join", server: server.origin, roomId, name, token };
  }
  return undefined;
}

/**
 * 深链接打开别人的房间前的确认内容：真实的服务器地址、房间、会用什么身份加入。
 * 链接里的东西都不可信，这里只从规范化后的地址里取，不信链接里另写的说明文字。
 */
export function describeRoomLink(target: { origin: string; url: string }): {
  host: string;
  origin: string;
  roomId: string | undefined;
  hasInvite: boolean;
} {
  const url = new URL(target.url);
  const [room = "", query = ""] = url.hash.replace(/^#/, "").split("?", 2);
  return {
    host: url.host,
    origin: target.origin,
    roomId: ROOM_ID.test(room) ? room : undefined,
    hasInvite: Boolean(new URLSearchParams(query).get("invite")),
  };
}

/** Windows / Linux 上深链接作为命令行参数传进来（启动时或 second-instance） */
export function deepLinkFromArgv(argv: readonly string[]): string | undefined {
  return argv.find((arg) => arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`));
}

export function loadRemoteServers(file: string): RemoteServer[] {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { servers?: unknown };
    if (!Array.isArray(value.servers)) return [];
    return value.servers.flatMap((item: unknown) => {
      const entry = item as Partial<RemoteServer>;
      const normalized = typeof entry?.url === "string" ? normalizeRemoteUrl(entry.url) : undefined;
      if (!normalized || normalized.origin !== entry.origin) return [];
      const addedAt = typeof entry.addedAt === "string" ? entry.addedAt : new Date(0).toISOString();
      // 上次汇报的房间也过一遍校验：文件是本机的，但里面存的终究是对方页面给的文字
      const report = parseRoomsReport({ rooms: entry.rooms, name: entry.name });
      return [
        {
          origin: normalized.origin,
          url: rememberedUrl(normalized.url),
          addedAt,
          lastOpenedAt: typeof entry.lastOpenedAt === "string" ? entry.lastOpenedAt : addedAt,
          ...(report?.name ? { name: report.name } : {}),
          ...(report?.rooms.length ? { rooms: report.rooms } : {}),
          ...(typeof entry.reportedAt === "string" && !Number.isNaN(Date.parse(entry.reportedAt))
            ? { reportedAt: entry.reportedAt }
            : {}),
          ...(entry.notify === false ? { notify: false as const } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}

export function saveRemoteServers(file: string, servers: readonly RemoteServer[]): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ servers }, null, 2)}\n`);
    renameSync(temp, file);
  } catch {
    /* 存不下来只影响下次的列表 */
  }
}

/**
 * 记一次打开：新服务器加到最前；已有的只更新地址和时间，位置不动——侧栏里一个服务器是一组好几行，
 * 点了第二组里的房间，回来时整组不该跳到最上面
 */
export function upsertRemoteServer(
  servers: readonly RemoteServer[],
  target: { origin: string; url: string },
  now: Date,
): RemoteServer[] {
  const stamp = now.toISOString();
  const existing = servers.find((server) => server.origin === target.origin);
  const next: RemoteServer = {
    origin: target.origin,
    url: rememberedUrl(target.url),
    addedAt: existing?.addedAt ?? stamp,
    lastOpenedAt: stamp,
    // 上次汇报的房间留着：对方页面重新载入、还没再汇报时侧栏不至于先空一下
    ...(existing?.name ? { name: existing.name } : {}),
    ...(existing?.rooms ? { rooms: existing.rooms } : {}),
    ...(existing?.reportedAt ? { reportedAt: existing.reportedAt } : {}),
    ...(existing?.notify === false ? { notify: false as const } : {}),
  };
  if (!existing) return [next, ...servers].slice(0, MAX_SERVERS);
  return servers.map((server) => (server.origin === target.origin ? next : server));
}

/** 窗口标题：一眼看出这是别人的服务器 */
export function remoteWindowTitle(origin: string, pageTitle?: string): string {
  const host = new URL(origin).host;
  const page = pageTitle?.trim();
  return page && page !== "SuperHive" ? `${page} — ${host}` : `SuperHive — ${host}`;
}

/** 打开、关掉这台服务器的系统通知（侧栏菜单里点的）；没这个服务器、或本来就是这样时原样返回 */
export function setRemoteNotify(
  servers: readonly RemoteServer[],
  origin: string,
  on: boolean,
): RemoteServer[] {
  const target = servers.find((server) => server.origin === origin);
  if (!target || (target.notify !== false) === on) return servers as RemoteServer[];
  return servers.map((server) => {
    if (server.origin !== origin) return server;
    const next: RemoteServer = { ...server };
    if (on) delete next.notify;
    else next.notify = false;
    return next;
  });
}

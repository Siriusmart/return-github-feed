import type {
  AccessResponse,
  GuestRoomAccess,
  GuestRoomsResponse,
  Invite,
  ParticipantAccess,
  UpdateGuestRequest,
} from "@superhive/protocol";
import { localizeServerPayload, serverError } from "./server-text";
import { localized, t } from "./i18n";

/** 访客会话令牌：兑换邀请后保存在本机，之后刷新、重连都靠它 */
export const GUEST_TOKEN_KEY = "superhive.guest-token";
/**
 * 房主在别的电脑上的设备会话令牌（hod_ 开头）：扫码、飞书、房主密码、接入令牌登录后都存这个。
 * 旧版网页在这里存过接入令牌原文，下次打开时换成设备会话（见 access-gate.tsx）
 */
export const OWNER_TOKEN_KEY = "superhive.owner-token";

/** 设备会话令牌的前缀：不是它的就是旧版网页存下的接入令牌原文 */
export function isOwnerDeviceToken(token: string | undefined): token is string {
  return Boolean(token?.startsWith("hod_"));
}

/** 邀请链接形如 `#build?invite=hvi_xxx`；返回房间与邀请令牌 */
export function parseInviteHash(hash: string): { roomId?: string; token?: string } {
  const value = hash.replace(/^#/, "");
  const [room, query = ""] = value.split("?", 2);
  const token = new URLSearchParams(query).get("invite") ?? undefined;
  return { ...(room ? { roomId: room } : {}), ...(token ? { token } : {}) };
}

/**
 * 本机启动链接带的一次性/当前进程密钥（`#local=<密钥>` 或 `#build?local=<密钥>`）：
 * 返回密钥原文与去掉 `local` 参数后的目标 hash（为空串时调用方应清掉 `#`）。
 */
export function parseLocalHash(hash: string): { secret?: string; nextHash: string } {
  const value = hash.replace(/^#/, "");
  if (!value) return { nextHash: hash };
  const qIndex = value.indexOf("?");
  if (qIndex >= 0) {
    const room = value.slice(0, qIndex);
    const params = new URLSearchParams(value.slice(qIndex + 1));
    const secret = params.get("local")?.trim() || undefined;
    if (!secret) return { nextHash: hash };
    params.delete("local");
    const rest = params.toString();
    const prefix = room ? `#${room}` : "";
    return { secret, nextHash: rest ? `${prefix}?${rest}` : prefix };
  }
  if (value.startsWith("local=") || value.includes("&local=")) {
    const params = new URLSearchParams(value);
    const secret = params.get("local")?.trim() || undefined;
    if (!secret) return { nextHash: hash };
    params.delete("local");
    const rest = params.toString();
    return { secret, nextHash: rest ? `#${rest}` : "" };
  }
  return { nextHash: hash };
}

/**
 * 交接码链接形如 `#build?handoff=xxx`：别人的本机 Hive 替网页版加入后，在新标签页打开它，
 * 这一页用码换回身份（见 redeemHandoff），不用再填名字
 */
export function parseHandoffHash(hash: string): { roomId?: string; code?: string } {
  const value = hash.replace(/^#/, "");
  const [room, query = ""] = value.split("?", 2);
  const code = new URLSearchParams(query).get("handoff") ?? undefined;
  return { ...(room ? { roomId: room } : {}), ...(code ? { code } : {}) };
}

/** 用交接码换回访客身份：60 秒内、只能用一次；回的和兑换邀请一样 */
export function redeemHandoff(base: string, code: string): Promise<GuestSession> {
  return call(`${base}/api/guest-handoff/redeem`, {
    method: "POST",
    body: JSON.stringify({ code }),
  });
}

/** 邀请时长选项（分钟）；null 为永久 */
export const DURATION_PRESETS: Array<{ label: string; minutes: number | null }> = localized(() => [
  { label: t("1 小时"), minutes: 60 },
  { label: t("12 小时"), minutes: 12 * 60 },
  { label: t("24 小时"), minutes: 24 * 60 },
  { label: t("永久"), minutes: null },
]);

/** 剩余时间的简短描述；null 为永久 */
export function formatRemaining(expiresAt: string | null, now: number): string {
  if (expiresAt === null) return t("永久");
  const ms = Date.parse(expiresAt) - now;
  if (ms <= 0) return t("已到期");
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return t("剩 {0} 分钟", { 0: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest ? t("剩 {0} 小时 {1} 分", { 0: hours, 1: rest }) : t("剩 {0} 小时", { 0: hours });
  }
  return t("剩 {0} 天", { 0: Math.floor(hours / 24) });
}

/** 不到 1 小时就提醒续期 */
export function expiresSoon(expiresAt: string | null, now: number): boolean {
  return expiresAt !== null && Date.parse(expiresAt) - now < 60 * 60_000;
}

export function formatDeadline(expiresAt: string | null): string {
  if (expiresAt === null) return t("永久有效");
  return t("{0} 到期", {
    0: new Date(expiresAt).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  });
}

async function call<T>(
  url: string,
  init: RequestInit & { token?: string | undefined } = {},
): Promise<T> {
  const { token, ...rest } = init;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (rest.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { credentials: "include", ...rest, headers });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(serverError(payload) ?? t("请求失败 ({0})", { 0: response.status }));
  }
  return localizeServerPayload(payload);
}

export function fetchAccess(
  base: string,
  token?: string,
  signal?: AbortSignal,
): Promise<AccessResponse> {
  return call(`${base}/api/access`, { token, signal });
}

/** 用启动链接带来的本机密钥兑换 HttpOnly cookie */
export function exchangeLocalSecret(
  base: string,
  secret: string,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  return call(`${base}/api/local/exchange`, {
    method: "POST",
    body: JSON.stringify({ secret }),
    ...(signal ? { signal } : {}),
  });
}

export type InvitePreview = {
  roomId: string;
  expiresAt: string | null;
  state: "valid" | "expired" | "revoked";
  /** 房间名：邀请还能用时才给，老版本 Server 没有 */
  roomName?: string;
};

export function previewInvite(base: string, token: string): Promise<InvitePreview> {
  return call(`${base}/api/invites/preview?token=${encodeURIComponent(token)}`);
}

export type GuestSession = Extract<AccessResponse, { role: "guest" }> & { token: string };

/** 访客现在能进的房间；老版本 Server 没给 rooms 时只有会话上的那一个 */
export function guestRoomsOf(
  guest: GuestRoomAccess & { rooms?: GuestRoomAccess[] | undefined },
): GuestRoomAccess[] {
  if (guest.rooms) return guest.rooms;
  const { roomId, sessionId, expiresAt, allowAgents, showTrace, showFiles, allowInvite } = guest;
  return [{ roomId, sessionId, expiresAt, allowAgents, showTrace, showFiles, allowInvite }];
}

/** 访客在一个房间的四项权限（发邀请时选的，房主之后能在成员菜单「改权限…」里改） */
const PERMISSION_KEYS = ["allowAgents", "showTrace", "showFiles", "allowInvite"] as const;

/**
 * 访客在当前房间的权限，换成成员列表里他自己那一行带的（房主在「改权限…」里改了，Server 推来的那一行先到，
 * 页面马上收起执行过程、开关「代码」面板、去掉「邀请成员」）；那一行没带的项（老版本 Server）照旧用会话里的
 */
export function liveGuestAccess<
  T extends Partial<Record<(typeof PERMISSION_KEYS)[number], unknown>>,
>(guest: T, self: ParticipantAccess | undefined): T {
  if (!self) return guest;
  const live: Partial<Record<(typeof PERMISSION_KEYS)[number], boolean>> = {};
  for (const key of PERMISSION_KEYS) {
    const value = self[key];
    if (value !== undefined && value !== guest[key]) live[key] = value;
  }
  return Object.keys(live).length ? { ...guest, ...live } : guest;
}

/**
 * 兑换邀请。已经是这个 Hive 的访客时带上现在的令牌（currentToken）：名字一样就把房间加到这份身份上，
 * 回来的令牌和原来的一样；换了名字是新的身份、新的令牌
 */
export function redeemInvite(
  base: string,
  token: string,
  username: string,
  currentToken?: string,
): Promise<GuestSession> {
  return call(`${base}/api/invites/redeem`, {
    method: "POST",
    body: JSON.stringify({ token, username, ...(currentToken ? { currentToken } : {}) }),
  });
}

/**
 * 发邀请链接。token 是房主的，或者房主允许再邀请别人的访客自己的：访客发的期限和权限 Server 会压到不超过他自己的，
 * allowInvite 也按关算
 */
export function createInvite(
  base: string,
  token: string,
  roomId: string,
  expiresInMinutes: number | null,
  terms: {
    allowAgents: boolean;
    showTrace?: boolean;
    /** 能只读查看工作区文件与改动；不给按开（和 Server 的默认一样） */
    showFiles?: boolean;
    allowInvite?: boolean;
  },
): Promise<{ invite: Invite; token: string }> {
  const { allowAgents, showTrace = true, showFiles = true, allowInvite = false } = terms;
  return call(`${base}/api/rooms/${encodeURIComponent(roomId)}/invites`, {
    method: "POST",
    token,
    body: JSON.stringify({
      expiresInMinutes,
      allowAgents,
      showTrace,
      showFiles,
      ...(allowInvite ? { allowInvite } : {}),
    }),
  });
}

/** 房间的邀请链接：房主看全部，能发邀请的访客只看自己发的 */
export function listInvites(base: string, adminToken: string, roomId: string) {
  return call<{ invites: Invite[] }>(`${base}/api/rooms/${encodeURIComponent(roomId)}/invites`, {
    token: adminToken,
  });
}

export function renewInvite(
  base: string,
  adminToken: string,
  inviteId: string,
  expiresInMinutes: number | null,
) {
  return call<{ invite: Invite }>(`${base}/api/invites/${inviteId}/renew`, {
    method: "POST",
    token: adminToken,
    body: JSON.stringify({ expiresInMinutes }),
  });
}

/** 撤销邀请：房主撤哪条都行，访客只能撤自己发的 */
export function revokeInvite(base: string, adminToken: string, inviteId: string) {
  return call<{ invite: Invite }>(`${base}/api/invites/${inviteId}`, {
    method: "DELETE",
    token: adminToken,
  });
}

export function renewGuest(
  base: string,
  adminToken: string,
  sessionId: string,
  expiresInMinutes: number | null,
) {
  return call(`${base}/api/guests/${sessionId}/renew`, {
    method: "POST",
    token: adminToken,
    body: JSON.stringify({ expiresInMinutes }),
  });
}

/** 移出这个房间；everywhere 是「移除这个人」：他在所有房间的都一起移除 */
export function removeGuest(
  base: string,
  adminToken: string,
  sessionId: string,
  everywhere = false,
) {
  return call(`${base}/api/guests/${sessionId}${everywhere ? "?scope=all" : ""}`, {
    method: "DELETE",
    token: adminToken,
  });
}

/** 房主看一位访客在各房间的访问（含已结束的） */
export function fetchGuestRooms(base: string, adminToken: string, sessionId: string) {
  return call<GuestRoomsResponse>(`${base}/api/guests/${sessionId}/rooms`, { token: adminToken });
}

/** 房主让一位访客也进另一个房间：不用另发邀请 */
export function addGuestRoom(
  base: string,
  adminToken: string,
  sessionId: string,
  input: {
    roomId: string;
    expiresInMinutes: number | null;
    allowAgents: boolean;
    showTrace: boolean;
    showFiles: boolean;
    allowInvite: boolean;
  },
) {
  return call(`${base}/api/guests/${sessionId}/rooms`, {
    method: "POST",
    token: adminToken,
    body: JSON.stringify(input),
  });
}

/** 暂停或恢复访客带进来的 Agent：暂停时立即断开，恢复后它自己会重连回来 */
export function setGuestAgentPaused(
  base: string,
  adminToken: string,
  sessionId: string,
  paused: boolean,
) {
  return call(`${base}/api/guests/${sessionId}/${paused ? "pause" : "resume"}`, {
    method: "POST",
    token: adminToken,
    body: "{}",
  });
}

/**
 * 房主改一位访客在这个房间的权限（成员菜单「改权限…」）：只给要改的项，只改这一个房间，他带的 Agent 跟着他。
 * 0.9.6 的 Server 只收 showFiles（菜单里那一项「让他看 / 不让他看工作区文件和改动」也走这里）
 */
export function updateGuestPermissions(
  base: string,
  adminToken: string,
  sessionId: string,
  changes: UpdateGuestRequest,
) {
  return call(`${base}/api/guests/${sessionId}`, {
    method: "PATCH",
    token: adminToken,
    body: JSON.stringify(changes),
  });
}

/** 访客带一个 Agent 进 roomId 这个房间（能进好几个房间的访客要说进哪个） */
export function createGuestAgent(
  base: string,
  guestToken: string,
  username: string,
  roomId?: string,
) {
  return call<{ command: string; expiresAt: string | null; username: string }>(
    `${base}/api/guest-agents`,
    {
      method: "POST",
      token: guestToken,
      body: JSON.stringify({ username, ...(roomId ? { roomId } : {}) }),
    },
  );
}

/** 房主密码登录、设置链接换来的设备会话 */
type OwnerSession = { token: string };

/** 输房主密码登录：换一个房主设备会话（和扫码登录一样，能在已登录设备里看到、退出） */
export async function ownerPasswordLogin(
  base: string,
  password: string,
  deviceName: string,
): Promise<string> {
  const result = await call<OwnerSession>(`${base}/api/owner-password/login`, {
    method: "POST",
    body: JSON.stringify({ password, deviceName }),
  });
  return result.token;
}

/**
 * 在别的电脑上粘贴接入令牌：服务端核对后换一个房主设备会话，网页只存设备令牌。
 * 页面开在 Server 所在电脑上时本来就是房主，服务端回 local、不建设备
 */
export async function ownerTokenLogin(
  base: string,
  joinToken: string,
  deviceName: string,
  signal?: AbortSignal,
): Promise<{ token: string } | { local: true }> {
  const result = await call<{ token?: string; local?: boolean }>(`${base}/api/owner-token/login`, {
    method: "POST",
    body: JSON.stringify({ token: joinToken, deviceName }),
    ...(signal ? { signal } : {}),
  });
  if (result.local) return { local: true };
  if (!result.token) throw new Error(t("没有换到房主设备会话，请重试。"));
  return { token: result.token };
}

/** 终端打印的一次性设置链接还能不能用 */
export async function ownerSetupValid(base: string, token: string): Promise<boolean> {
  const result = await call<{ valid?: boolean }>(
    `${base}/api/owner-password/setup?token=${encodeURIComponent(token)}`,
  );
  return result.valid === true;
}

/** 用设置链接设第一个房主密码，并让这台设备登录 */
export async function ownerPasswordSetup(
  base: string,
  token: string,
  password: string,
  deviceName: string,
): Promise<string> {
  const result = await call<OwnerSession>(`${base}/api/owner-password/setup`, {
    method: "POST",
    body: JSON.stringify({ token, password, deviceName }),
  });
  return result.token;
}

/** 判断主机名是否属于本机回环地址 */
export function isLocalBrowserHost(hostname: string): boolean {
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i.test(hostname);
}

/** 明文 HTTP 且不是本机地址：密码会明文经过网络，提示配 HTTPS（不拦着） */
export function insecurePasswordTransport(location: Pick<Location, "protocol" | "hostname">) {
  if (location.protocol !== "http:") return false;
  return !isLocalBrowserHost(location.hostname);
}

/** 房主密码至少几个字符：和服务端一致 */
export const OWNER_PASSWORD_MIN = 8;

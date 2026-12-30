import { z } from "zod";
import { attachmentSchema } from "@superhive/protocol";
import {
  mobileSessionSchema,
  mobileSyncSchema,
  mobileTicketSchema,
  type MobileAction,
  type MobileSync,
} from "@superhive/protocol/mobile";

const originPattern = /^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/;
const serverSchema = z
  .string()
  .max(300)
  .regex(originPattern)
  .refine((value) => {
    try {
      return new URL(value).origin === value;
    } catch {
      return false;
    }
  });
export const savedSchema = mobileSessionSchema.extend({ origin: serverSchema });
export type Session = z.infer<typeof savedSchema>;
export function pairing(value: string) {
  const [origin, ticket, ...rest] = value.trim().split("/#superhive-mobile=");
  if (
    rest.length ||
    !serverSchema.safeParse(origin).success ||
    !mobileTicketSchema.safeParse(ticket).success
  )
    return;
  return { origin: origin!, ticket: ticket! };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export function describeError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "ATTACHMENT_EXPIRED" || error.code === "ATTACHMENT_UNAVAILABLE")
      return "图片已过期，请重新选择。";
    if (error.code === "QUESTION_CLOSED" || error.code === "QUESTION_WITHDRAWN")
      return "问题已回答或已收回，请刷新。";
    if (error.code === "TASK_CHANGED") return "任务状态已变化，未执行停止。请核对当前轮次。";
    if (error.status === 401) return "配对码已失效，请在电脑上重新生成。";
    if (error.status === 403) return "没有操作权限，请检查电脑上的手机配对设置。";
    if (error.status === 413) return "图片太大或房间空间不足。";
    if (error.status === 429) return "操作频繁，请稍后重试。";
    if (error.status === 409) return "房间状态已变化，请刷新后重试。";
    if (error.status === 404) return "未找到内容，请检查电脑上的服务版本。";
    return "操作失败，请稍后重试。";
  }
  if (error instanceof z.ZodError) return "服务版本不兼容，请检查电脑上的 SuperHive。";
  return "无法连接电脑，请检查网络后重试。";
}

async function readJson(response: Response) {
  const { status, headers } = response;
  const data: unknown = status === 204 || status === 304 ? undefined : await response.json();
  return { status, headers, data };
}

async function request<T>(
  origin: string,
  path: string,
  read: (response: Response) => Promise<T>,
  init: RequestInit = {},
  token?: string,
  etag?: string,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.body instanceof FormData ? 60000 : 15000);
  try {
    const response = await fetch(origin + "/api/mobile" + path, {
      ...init,
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
        ...(etag ? { "If-None-Match": etag } : {}),
      },
    });
    if (!response.ok && response.status !== 304) {
      const body = await response.json().catch(() => null);
      throw new ApiError(response.status, body?.code ?? "");
    }
    // 收到响应头时正文可能还没到，读完正文才能解除超时。
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

export async function login(code: string, deviceName: string): Promise<Session> {
  const parsed = pairing(code);
  if (!parsed) throw new ApiError(401, "INVALID_PAIR");
  const response = await request(parsed.origin, "/login", readJson, {
    method: "POST",
    body: JSON.stringify({ ticket: parsed.ticket, deviceName }),
  });
  return { origin: parsed.origin, ...mobileSessionSchema.parse(response.data) };
}
export type Scope = { room?: string; before?: number; focus?: string; artifacts?: boolean };
export function syncPath(scope: Scope) {
  const parts = [
    scope.room ? "room=" + encodeURIComponent(scope.room) : "",
    scope.before ? "before=" + scope.before : "",
    scope.focus ? "focus=" + encodeURIComponent(scope.focus) : "",
    scope.artifacts ? "artifacts=1" : "",
  ].filter(Boolean);
  return "/sync" + (parts.length ? "?" + parts.join("&") : "");
}
export function createClient(session: Session) {
  const { origin, token } = savedSchema.parse(session);
  const call = (path: string, init: RequestInit = {}, etag?: string) =>
    request(origin, path, readJson, init, token, etag);
  const room = (roomId: string) => "/rooms/" + encodeURIComponent(roomId);
  let cached: { path: string; etag: string; data: MobileSync } | undefined;
  return {
    async sync(path: string) {
      const previous = cached?.path === path ? cached : undefined;
      const response = await call(path, {}, previous?.etag);
      if (response.status === 304 && previous) return previous.data;
      const data = mobileSyncSchema.parse(response.data);
      cached = { path, data, etag: response.headers.get("etag") ?? "" };
      return data;
    },
    async act(roomId: string, input: MobileAction) {
      const response = await call(room(roomId) + "/action", {
        method: "POST",
        body: JSON.stringify(input),
      });
      z.object({ ok: z.literal(true) }).parse(response.data);
    },
    async upload(roomId: string, form: FormData) {
      const response = await call(room(roomId) + "/attachments", { method: "POST", body: form });
      return attachmentSchema.parse(response.data);
    },
    async logout() {
      await call("/session", { method: "DELETE" });
    },
    file(id: string) {
      const path = "/attachments/" + z.string().uuid().parse(id);
      return {
        url: origin + "/api/mobile" + path,
        headers: { Authorization: "Bearer " + token },
        blob: () => request(origin, path, (response) => response.blob(), {}, token),
      };
    },
  };
}
export type Client = ReturnType<typeof createClient>;

type RoomName = { id: string; name: string };
// 用全部授权房间判断重名，避免在搜索或任务筛选后丢掉唯一标识。
export function roomIdentifier(room: RoomName, rooms: readonly RoomName[]) {
  return rooms.some((r) => r.id !== room.id && r.name === room.name) ? room.id : undefined;
}
export function roomTitle(room: RoomName, rooms: readonly RoomName[]) {
  return roomIdentifier(room, rooms) ? room.id + " · " + room.name : room.name;
}

export function toggleOption(selected: string[], key: string, multiple: boolean) {
  if (selected.includes(key)) return selected.filter((item) => item !== key);
  return multiple ? [...selected, key] : [key];
}

// 只有用户确认才重试，同一份内容沿用上次的请求编号。切换房间、改内容或收到回执后换号。
export function submissionId(generate: () => string) {
  let last: { payload: string; id: string } | undefined;
  return {
    get(payload: unknown) {
      const serialized = JSON.stringify(payload);
      if (!last || last.payload !== serialized) last = { payload: serialized, id: generate() };
      return last.id;
    },
    clear() {
      last = undefined;
    },
  };
}

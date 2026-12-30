import type { ChatMessage, SearchResponse } from "@superhive/protocol";
import { t } from "./i18n";
import { localizeServerPayload } from "./server-text";

/** 服务端代发的系统消息：虽挂着某个成员名义，但不是它自己的发言（与 database.ts 一致） */
const NON_SPEECH_KINDS = new Set<NonNullable<ChatMessage["kind"]>>([
  "receipt",
  "schedule",
  "notice",
  "mail",
  "topic",
]);

const SEARCH_PAGE_SIZE = 20;
const MAX_SEARCH_PAGES = 5;

/** 判断一条消息是不是指定 Agent 自己发出的有效发言（跳过已撤回、人类消息和服务端代发消息） */
export function isAgentLatestCandidate(message: ChatMessage, senderName?: string): boolean {
  if (message.deletedAt) return false;
  if (message.senderType !== "agent") return false;
  if (message.kind && NON_SPEECH_KINDS.has(message.kind)) return false;
  if (
    senderName !== undefined &&
    message.senderName.toLocaleLowerCase() !== senderName.toLocaleLowerCase()
  ) {
    return false;
  }
  return true;
}

/**
 * 在已加载的消息里找指定 Agent 最近一条有效发言。
 * sessionScope 传 `"any"` 时不区分会话；传 `undefined` 时只找主对话；传子会话 UUID 时只找该子会话。
 */
export function findLatestAgentMessage(
  messages: readonly ChatMessage[],
  roomId: string,
  senderName: string,
  sessionScope: string | undefined | "any",
): ChatMessage | undefined {
  let latest: ChatMessage | undefined;
  for (const message of messages) {
    if (message.roomId !== roomId) continue;
    if (sessionScope !== "any" && message.sessionId !== sessionScope) continue;
    if (!isAgentLatestCandidate(message, senderName)) continue;
    if (!latest || message.seq > latest.seq) latest = message;
  }
  return latest;
}

/** 一次遍历按发送人小写名索引当前会话里已加载的最近一条 Agent 消息 */
export function indexLatestAgentMessages(
  messages: readonly ChatMessage[],
  roomId: string,
  sessionId: string | undefined,
): ReadonlyMap<string, ChatMessage> {
  const inSession = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (
      message.roomId !== roomId ||
      message.sessionId !== sessionId ||
      !isAgentLatestCandidate(message)
    )
      continue;
    const key = message.senderName.toLocaleLowerCase();
    const prev = inSession.get(key);
    if (!prev || message.seq > prev.seq) inSession.set(key, message);
  }
  return inSession;
}

async function searchLatestPage(options: {
  base: string;
  authToken: string;
  roomId: string;
  senderName: string;
  sessionScope?: string | undefined;
  signal?: AbortSignal;
}): Promise<{
  inScope: ChatMessage | undefined;
  anyRoom: ChatMessage | undefined;
  serverIgnoredScope: boolean;
  truncated: boolean;
}> {
  const expectedSessionId =
    options.sessionScope === undefined || options.sessionScope === "main"
      ? undefined
      : options.sessionScope;
  let beforeSeq: number | undefined;
  let anyRoom: ChatMessage | undefined;
  let serverIgnoredScope = false;
  let truncated = false;
  for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
    const params = new URLSearchParams({
      roomId: options.roomId,
      sender: options.senderName,
      limit: String(SEARCH_PAGE_SIZE),
    });
    if (options.sessionScope) params.set("sessionId", options.sessionScope);
    if (beforeSeq !== undefined) params.set("beforeSeq", String(beforeSeq));
    const response = await fetch(`${options.base}/api/search?${params}`, {
      headers: { Authorization: `Bearer ${options.authToken}` },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw new Error(t("消息加载失败 ({0})", { 0: response.status }));
    const payload = localizeServerPayload((await response.json()) as SearchResponse);
    if (!payload.messages.length) break;
    for (const message of payload.messages) {
      if (message.roomId !== options.roomId) continue;
      if (options.sessionScope && message.sessionId !== expectedSessionId) {
        serverIgnoredScope = true;
      }
      if (!isAgentLatestCandidate(message, options.senderName)) continue;
      if (!anyRoom || message.seq > anyRoom.seq) anyRoom = message;
      if (!options.sessionScope || message.sessionId === expectedSessionId) {
        return { inScope: message, anyRoom, serverIgnoredScope, truncated: false };
      }
    }
    const oldest = payload.messages.at(-1)?.seq;
    if (
      !payload.hasMore ||
      oldest === undefined ||
      (beforeSeq !== undefined && oldest >= beforeSeq)
    ) {
      break;
    }
    if (page === MAX_SEARCH_PAGES - 1) {
      truncated = true;
      break;
    }
    beforeSeq = oldest;
  }
  return { inScope: undefined, anyRoom, serverIgnoredScope, truncated };
}

export type FetchLatestAgentMessageOptions = {
  base: string;
  authToken: string;
  roomId: string;
  senderName: string;
  /** 优先查找的会话："main" 表示主对话，UUID 表示子会话；省略时直接按整间房查 */
  sessionScope?: string | undefined;
  /** 当前会话里没找到时是否回退到整间房的最近一条 */
  fallbackRoom?: boolean;
  signal?: AbortSignal;
};

/**
 * 向服务端查指定 Agent 在房间里最近一条有效发言：
 * - 带 sessionScope 时先在当前会话里找；若没有且允许 fallbackRoom，再回退到整间房。
 * - 兼容旧服务端（忽略 sessionId 参数）：首轮已拿到的跨会话最新一条可直接复用，不重复请求。
 * - truncated 表示达到分页上限仍有 hasMore（服务端未穷举完），调用方可据此决定是否用本地最新快照兜底。
 */
export async function fetchLatestAgentMessage(
  options: FetchLatestAgentMessageOptions,
): Promise<{ message: ChatMessage | undefined; truncated: boolean }> {
  const first = await searchLatestPage(options);
  if (first.inScope) return { message: first.inScope, truncated: false };
  if (!options.sessionScope || !options.fallbackRoom) {
    return { message: undefined, truncated: first.truncated };
  }
  if (first.serverIgnoredScope) {
    return {
      message: first.anyRoom,
      truncated: first.anyRoom ? false : first.truncated,
    };
  }
  const fallback = await searchLatestPage({
    base: options.base,
    authToken: options.authToken,
    roomId: options.roomId,
    senderName: options.senderName,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const message = fallback.inScope ?? fallback.anyRoom;
  return { message, truncated: message ? false : fallback.truncated };
}

/**
 * 对方 /ws 推来的事件，转给本机网页之前过一遍（docs/research/remote-rooms-native-ui.md「WebSocket 逐条转接」）：
 *
 * - 先按本机 @superhive/protocol 的 serverEventSchema 校验，多给的字段丢掉，格式不对的整条丢掉；
 * - 只转这一步看房间用得到的类型（看消息、成员、任务、白板、待办、未读、@、被移出）；本机才有的
 *   （附近的 SuperHive、故障单、慢操作、插件、邮箱、别人的房间……）和给 Agent 的（agent.*）一律不转，
 *   免得对方冒充本机 Hive 给网页推东西；
 * - room.snapshot 里列表的某一条坏了只丢那一条，快照照常给；
 * - 名字、@ 摘要当纯文本：去掉控制字符，限长。
 */
import {
  MENTION_PREVIEW_MAX,
  chatMessageSchema,
  invocationSchema,
  participantSchema,
  roomSnapshotEventSchema,
  scheduleSchema,
  serverEventSchema,
  todoSchema,
  whiteboardEntrySchema,
  type ServerEvent,
} from "@superhive/protocol";
import {
  cleanLine,
  cleanMessage,
  cleanParticipant,
  cleanRoom,
  parseWithLists,
} from "./whitelist.js";

/** 第一步转给网页的事件类型 */
export const RELAYED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "room.snapshot",
  "message.created",
  "message.deleted",
  "message.updated",
  "room.cleared",
  "messages.pruned",
  "attachments.pruned",
  "invocation.updated",
  "whiteboard.updated",
  "whiteboard.removed",
  "todo.updated",
  "todo.removed",
  "presence.changed",
  "rooms.changed",
  "room.deleted",
  "room.access-ended",
  "room.activity",
  "mention",
  "read-state.changed",
  "error",
]);

/**
 * 对方推来的一条（已经 JSON.parse 过）：能转就返回清理过的事件，不能转返回 undefined。
 * dropped：快照里丢掉了几条
 */
export function cleanRemoteEvent(
  raw: unknown,
): { event: ServerEvent; dropped: number } | undefined {
  const type =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).type
      : undefined;
  if (typeof type !== "string" || !RELAYED_EVENT_TYPES.has(type)) return undefined;

  if (type === "room.snapshot") {
    const parsed = parseWithLists(roomSnapshotEventSchema, raw, {
      participants: participantSchema,
      messages: chatMessageSchema,
      invocations: invocationSchema,
      whiteboard: whiteboardEntrySchema,
      todos: todoSchema,
      schedules: scheduleSchema,
    });
    if (!parsed) return undefined;
    const snapshot = parsed.value;
    return {
      event: {
        ...snapshot,
        self: cleanParticipant(snapshot.self),
        participants: snapshot.participants.map(cleanParticipant),
        messages: snapshot.messages.map(cleanMessage),
      },
      dropped: parsed.dropped,
    };
  }

  const parsed = serverEventSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const event = parsed.data;
  switch (event.type) {
    case "message.created":
    case "message.deleted":
    case "message.updated":
    case "room.cleared":
      return { event: { ...event, message: cleanMessage(event.message) }, dropped: 0 };
    case "messages.pruned":
      return {
        event: event.notice ? { ...event, notice: cleanMessage(event.notice) } : event,
        dropped: 0,
      };
    case "presence.changed":
      return { event: { ...event, participant: cleanParticipant(event.participant) }, dropped: 0 };
    case "rooms.changed":
      return { event: { ...event, room: cleanRoom(event.room) }, dropped: 0 };
    case "mention":
      return {
        event: {
          ...event,
          senderName: cleanLine(event.senderName, 64) || "?",
          preview: cleanLine(event.preview, MENTION_PREVIEW_MAX),
        },
        dropped: 0,
      };
    case "error":
      return {
        event: {
          ...event,
          code: cleanLine(event.code, 64),
          message: cleanLine(event.message, 500),
        },
        dropped: 0,
      };
    default:
      return { event, dropped: 0 };
  }
}

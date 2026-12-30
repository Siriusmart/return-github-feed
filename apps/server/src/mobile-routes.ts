import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import {
  roomIdSchema,
  runtimeAvatar,
  type AgentAvatar,
  type ChatMessage,
  type ClientEvent,
  type Participant,
  type Invocation,
} from "@superhive/protocol";
import {
  mobileActionSchema,
  mobileTicketSchema,
  mobileMessageSchema,
  type MobileRoom,
  type MobileTask,
  type MobileSync,
  type MobileAction,
} from "@superhive/protocol/mobile";
import { HiveError, type HiveDatabase, type CreateMessageInput } from "./database.js";
import type { AttachmentStore, StoredAttachment } from "./attachment-store.js";
import type { MobileDevices, MobileDevice } from "./mobile-devices.js";

type Services = {
  devices: MobileDevices;
  db: HiveDatabase;
  attachments: AttachmentStore;
  avatarOf: (member: Participant) => AgentAvatar | undefined;
  isOwner: (member: Participant) => boolean;
  waiting: (question: ChatMessage) => Invocation | undefined;
  post: (member: Participant, input: CreateMessageInput) => { message: ChatMessage };
  answer: (
    member: Participant,
    input: Extract<ClientEvent, { type: "question.answer" }>,
  ) => { message: ChatMessage };
  cancel: (member: Participant, id: string) => void;
  read: (roomId: string, seq: number) => void;
  upload: (
    request: FastifyRequest,
    reply: FastifyReply,
    roomId: string,
    uploader: string,
  ) => Promise<unknown>;
  download: (reply: FastifyReply, item: StoredAttachment) => unknown;
};

const loginSchema = z
  .object({ ticket: mobileTicketSchema, deviceName: z.enum(["iPhone", "iPad", "Android", "Web"]) })
  .strict();
const syncQuery = z
  .object({
    room: roomIdSchema.optional(),
    before: z.coerce.number().int().positive().safe().optional(),
    focus: z.string().uuid().optional(),
    artifacts: z.literal("1").optional(),
  })
  .strict();

function roomMessage(db: HiveDatabase, roomId: string, id: string | undefined) {
  const message = id ? db.getMessage(id) : undefined;
  return message && message.roomId === roomId && !message.deletedAt ? message : undefined;
}

function questionPrompt(message: ChatMessage) {
  const prompt = message.text?.key === "question.ask" ? message.text.params?.question : undefined;
  return typeof prompt === "string" ? prompt : undefined;
}

function timelineMessage(message: ChatMessage) {
  const result = mobileMessageSchema.parse(message);
  if (message.kind !== "question" || message.deletedAt || message.approval) return result;
  // 操作由当前任务状态决定。历史消息里保留题目和选项，去掉只适用于等待回答时的提示。
  const prompt = questionPrompt(message);
  if (prompt !== undefined) {
    const choices = message.question?.options.map((option) => option.key + ". " + option.label);
    result.content = [prompt, ...(choices ?? [])].join("\n");
  } else if (message.withdrawn) {
    // 旧消息只有带操作提示的渲染正文，收回后只显示状态和原因。
    result.content = "";
  }
  return result;
}

function collectTasks(services: Services, roomId: string): MobileTask[] {
  const { db } = services;
  const jobs = db.listInvocations(roomId, 40);
  const recalled = db.recalledMessageIds(jobs.map((i) => i.messageId));
  // 摘要只查一小段正文，避免每次同步把每个任务的全部消息、附件和运行时信息读出来。
  const ids = jobs.map((job) =>
    job.status === "completed" && job.replyMessageId ? job.replyMessageId : job.messageId,
  );
  const previews = db
    .connection()
    .prepare(
      "SELECT id,substr(content,1,240) AS preview FROM messages WHERE room_id=? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))",
    )
    .all(roomId, JSON.stringify(ids)) as { id: string; preview: string }[];
  const titles = new Map(previews.map(({ id, preview }) => [id, preview]));
  const tasks: MobileTask[] = [];
  for (const job of jobs) {
    const { id, agentName, status, updatedAt, messageId, replyMessageId, attempts } = job;
    if (
      status === "cancelled" ||
      job.resolution ||
      (recalled.has(messageId) && status !== "waiting_human")
    )
      continue;
    const base = { id, roomId, agentName, status, updatedAt, messageId, replyMessageId, attempts };
    if (status === "waiting_human") {
      const message = roomMessage(db, roomId, job.questionMessageId);
      if (!message || services.waiting(message)?.id !== job.id) continue;
      const content = questionPrompt(message) ?? message.content;
      const context = roomMessage(db, roomId, messageId)?.content ?? "";
      tasks.push({
        ...base,
        summary: content.slice(0, 240),
        question: {
          ...mobileMessageSchema.parse(message),
          content,
          question: message.question,
          context,
        },
      });
    } else {
      const title = titles.get(
        status === "completed" && replyMessageId ? replyMessageId : messageId,
      );
      const running = status === "queued" || status === "running" || status === "cancelling";
      const description = running
        ? job.progress || title
        : status === "completed"
          ? title
          : job.detail || title;
      tasks.push({ ...base, summary: (description || "").slice(0, 240) });
    }
  }
  return tasks;
}

function timeline(db: HiveDatabase, roomId: string, query: z.infer<typeof syncQuery>) {
  const target = roomMessage(db, roomId, query.focus);
  if (query.focus && !target) return { roomId, messages: [], hasEarlier: false, missing: true };
  const before = query.before ?? (target ? target.seq + 1 : undefined);
  const messages = before
    ? db.getMessagesBefore(roomId, before, 41)
    : db.getRecentMessages(roomId, 41);
  return {
    roomId,
    hasEarlier: messages.length > 40,
    messages: messages.slice(-40).map(timelineMessage),
  };
}

function act(services: Services, device: MobileDevice, actor: Participant, input: MobileAction) {
  const { db, attachments } = services;
  const { roomId } = actor;
  if (input.type === "read") {
    services.read(roomId, input.seq);
    return { ok: true };
  }
  if (input.type === "stop") {
    const task = db.getInvocation(input.invocationId);
    if (
      task?.roomId !== roomId ||
      task.attempts !== input.attempts ||
      !["queued", "running", "waiting_human"].includes(task.status)
    )
      throw new HiveError("TASK_CHANGED", "任务状态已变化");
    services.cancel(actor, input.invocationId);
    return { ok: true };
  }
  // 断线重试可能发生在题目已结束或附件已绑定之后。先查回执，键隔离到设备。
  const clientMessageId = "m:" + device.id + ":" + input.clientMessageId;
  const sent = db.findMessageByClientId(actor.id, clientMessageId);
  if (sent) return { ok: true, messageId: sent.id };
  if (input.type === "question.answer") {
    const question = roomMessage(db, roomId, input.questionMessageId);
    if (!question || !services.waiting(question))
      throw new HiveError("QUESTION_CLOSED", "问题已结束");
    if (question.question) {
      const result = services.answer(actor, { ...input, clientMessageId });
      return { ok: true, messageId: result.message.id };
    }
    if (input.selected.length || !input.other?.trim())
      throw new HiveError("INVALID_ANSWER", "请填写回答");
    const result = services.post(actor, {
      clientMessageId,
      content: input.other,
      replyToMessageId: question.id,
    });
    return { ok: true, messageId: result.message.id };
  }
  const ids = [...new Set(input.attachmentIds)];
  const claimed = ids.length
    ? attachments.claim(ids, { roomId, uploader: "mobile:" + device.id })
    : undefined;
  const result = services.post(actor, {
    content: input.content,
    clientMessageId,
    ...(claimed
      ? {
          attachments: claimed,
          onInsert: (messageId: string) => attachments.bind(ids, messageId),
        }
      : {}),
  });
  return { ok: true, messageId: result.message.id };
}

export function registerMobileRoutes(app: FastifyInstance, services: Services) {
  const { db, devices, attachments } = services;
  function session(request: FastifyRequest, reply: FastifyReply) {
    reply.header("Cache-Control", "private, no-store");
    const auth = request.headers.authorization;
    const device = devices.resolve(auth?.startsWith("Bearer ") ? auth.slice(7) : undefined);
    if (!device) void reply.code(401).send({ code: "MOBILE_LOGIN_REQUIRED" });
    return device;
  }
  function resolve(device: MobileDevice, roomId: string) {
    const grant = device.grants.find((g) => g.roomId === roomId);
    if (!grant) return;
    const member = db.getParticipant(grant.memberId);
    if (!member || member.roomId !== roomId || !services.isOwner(member)) return;
    const room = db.getRoom(roomId);
    if (room && !room.archivedAt) return { room, member };
  }
  const denied = (reply: FastifyReply) => reply.code(403).send({ code: "MOBILE_FORBIDDEN" });
  const invalid = (reply: FastifyReply) => reply.code(400).send({ code: "MOBILE_INVALID" });
  app.post("/api/mobile/login", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply);
    return (
      devices.redeem(parsed.data.ticket, parsed.data.deviceName) ??
      reply.code(401).send({ code: "MOBILE_PAIR_EXPIRED" })
    );
  });
  app.delete("/api/mobile/session", async (request, reply) => {
    const device = session(request, reply);
    if (!device) return reply;
    devices.revoke(device.id);
    return reply.code(204).send();
  });
  app.get("/api/mobile/sync", async (request, reply) => {
    const device = session(request, reply);
    if (!device) return reply;
    const parsed = syncQuery.safeParse(request.query);
    if (!parsed.success) return invalid(reply);
    const query = parsed.data;
    const seen = db.readPositions("owner");
    const rooms: MobileRoom[] = [];
    for (const grant of device.grants) {
      const access = resolve(device, grant.roomId);
      if (!access) continue;
      const { room, member } = access;
      const agents = db
        .listParticipants(room.id)
        .filter((p) => p.type === "agent")
        .map((agent) => ({
          id: agent.id,
          username: agent.username,
          status: agent.status,
          // 与桌面端共用头像选择，只同步内置图标名。
          avatar: services.avatarOf(agent) ?? runtimeAvatar(agent.provider),
        }));
      rooms.push({
        id: room.id,
        name: room.name,
        username: member.username,
        memberId: member.id,
        latestSeq: room.latestSeq,
        unread: (room.unreadSeq ?? room.latestSeq) > (seen[room.id] ?? 0),
        agents,
        tasks: collectTasks(services, room.id),
      });
    }
    const data: MobileSync = { rooms, canAct: device.canAct };
    if (query.room && rooms.some((room) => room.id === query.room))
      data.timeline = timeline(db, query.room, query);
    if (query.artifacts) {
      data.artifacts = rooms
        .flatMap(({ id }) => attachments.listSent(id, 50).map((item) => ({ ...item, roomId: id })))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    const body = JSON.stringify(data);
    const etag = '"' + createHash("sha256").update(body).digest("base64url") + '"';
    reply.header("ETag", etag);
    if (request.headers["if-none-match"] === etag) return reply.code(304).send();
    return reply.type("application/json").send(body);
  });
  app.post<{ Params: { roomId: string } }>(
    "/api/mobile/rooms/:roomId/action",
    async (request, reply) => {
      const device = session(request, reply);
      if (!device) return reply;
      const access = resolve(device, request.params.roomId);
      if (!device.canAct || !access) return denied(reply);
      const action = mobileActionSchema.safeParse(request.body);
      if (!action.success) return invalid(reply);
      try {
        return act(services, device, access.member, action.data);
      } catch (error) {
        if (error instanceof HiveError) return reply.code(409).send({ code: error.code });
        throw error;
      }
    },
  );
  app.post<{ Params: { roomId: string } }>(
    "/api/mobile/rooms/:roomId/attachments",
    async (request, reply) => {
      const device = session(request, reply);
      if (!device) return reply;
      const { roomId } = request.params;
      if (!device.canAct || !resolve(device, roomId)) return denied(reply);
      return services.upload(request, reply, roomId, "mobile:" + device.id);
    },
  );
  app.get<{ Params: { id: string } }>("/api/mobile/attachments/:id", async (request, reply) => {
    const device = session(request, reply);
    if (!device) return reply;
    const item = attachments.get(request.params.id);
    if (
      !item?.messageId ||
      item.revokedAt ||
      !resolve(device, item.roomId) ||
      !roomMessage(db, item.roomId, item.messageId)
    )
      return reply.code(404).send({ code: "MOBILE_FILE_GONE" });
    return services.download(reply, item);
  });
}

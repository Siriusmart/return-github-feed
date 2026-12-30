import { z } from "zod";
import {
  attachmentSchema,
  chatMessageSchema,
  invocationSchema,
  messageSendEventSchema,
  participantSchema,
  questionAnswerEventSchema,
  roomIdSchema,
} from "./index.js";

// 手机只用独立 HTTP 接口。只挑选客户端要显示的字段，不转发完整成员、调用和房间对象。
export const mobileTicketSchema = z.string().regex(/^hmp_[A-Za-z0-9_-]{43}$/);
export const mobileSessionSchema = z.object({
  token: z.string().regex(/^hms_[A-Za-z0-9_-]{43}$/),
  expiresAt: z.string().datetime(),
});
export const mobileGrantSchema = z
  .object({
    roomId: roomIdSchema,
    memberId: z.string().uuid(),
  })
  .strict();
export const mobilePairSchema = z
  .object({
    grants: z
      .array(mobileGrantSchema)
      .min(1)
      .max(12)
      .refine((items) => new Set(items.map((i) => i.roomId)).size === items.length),
    canAct: z.boolean().default(false),
  })
  .strict();
export type MobilePair = z.infer<typeof mobilePairSchema>;
export type MobilePairCode = { id: string; qrDataUrl: string; code: string; expiresAt: string };
export type MobileAccess = {
  origin: string | null;
  choices: Array<MobilePair["grants"][number] & { name: string; username: string }>;
  devices: Array<{ id: string; name: string; rooms: string[]; canAct: boolean; expiresAt: string }>;
  pending: string[];
};

export const mobileMessageSchema = chatMessageSchema.pick({
  id: true,
  roomId: true,
  seq: true,
  senderId: true,
  senderName: true,
  senderType: true,
  content: true,
  createdAt: true,
  attachments: true,
  kind: true,
  deletedAt: true,
  withdrawn: true,
  replyToMessageId: true,
});
const mobileQuestionSchema = mobileMessageSchema.extend({
  question: chatMessageSchema.shape.question,
  context: z.string(),
});
export const mobileTaskSchema = invocationSchema
  .pick({
    id: true,
    roomId: true,
    agentName: true,
    status: true,
    updatedAt: true,
    messageId: true,
    replyMessageId: true,
    attempts: true,
  })
  .extend({ summary: z.string(), question: mobileQuestionSchema.optional() });
export const mobileRoomSchema = z.object({
  id: roomIdSchema,
  name: z.string(),
  username: z.string(),
  memberId: z.string().uuid(),
  latestSeq: z.number().int(),
  unread: z.boolean(),
  tasks: z.array(mobileTaskSchema),
  agents: z.array(participantSchema.pick({ id: true, username: true, status: true, avatar: true })),
});
export const mobileArtifactSchema = attachmentSchema.extend({
  roomId: roomIdSchema,
  senderName: z.string(),
  messageId: z.string().uuid(),
  createdAt: z.string().datetime(),
});
export const mobileSyncSchema = z.object({
  canAct: z.boolean(),
  rooms: z.array(mobileRoomSchema),
  timeline: z
    .object({
      roomId: roomIdSchema,
      messages: z.array(mobileMessageSchema),
      hasEarlier: z.boolean(),
      missing: z.boolean().optional(),
    })
    .optional(),
  artifacts: z.array(mobileArtifactSchema).optional(),
});
export type MobileSync = z.infer<typeof mobileSyncSchema>;
export type MobileRoom = z.infer<typeof mobileRoomSchema>;
export type MobileTask = z.infer<typeof mobileTaskSchema>;
export type MobileMessage = z.infer<typeof mobileMessageSchema>;
export type MobileArtifact = z.infer<typeof mobileArtifactSchema>;

// 手机不能指定代发人、父调用、IM 目标或任意回复目标。只有「回答」可以关联仍在等人的原题。
const id = z.string().uuid();
export const mobileActionSchema = z.discriminatedUnion("type", [
  messageSendEventSchema
    .pick({ type: true, content: true, attachmentIds: true })
    .extend({ clientMessageId: id })
    .strict(),
  questionAnswerEventSchema.extend({ clientMessageId: id }).strict(),
  z
    .object({ type: z.literal("stop"), invocationId: id, attempts: z.number().int().positive() })
    .strict(),
  z.object({ type: z.literal("read"), seq: z.number().int().positive() }).strict(),
]);
export type MobileAction = z.infer<typeof mobileActionSchema>;

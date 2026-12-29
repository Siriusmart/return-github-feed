import { randomUUID } from "node:crypto";
import {
  serverText,
  type RoomAttachmentPruneRequest,
  type RoomAttachmentSpace,
} from "@superhive/protocol";
import { z } from "zod";
import type { AttachmentSpaceChange, AttachmentStore } from "./attachment-store.js";
import { HiveError, type HiveDatabase } from "./database.js";
import type { RoomPruner } from "./room-retention.js";

const noticeSchema = z.object({
  id: z.string().uuid(),
  level: z.enum(["warning", "full"]),
  quota: z.number(),
  // 拒绝的文件可能比剩余空间大，实际用量未必到 100%。
  required: z.number().nonnegative(),
  dismissedAt: z.number().optional(),
});
const DAY = 24 * 60 * 60_000;
type Notice = z.infer<typeof noticeSchema>;

function readNotice(raw: string | null) {
  if (raw) {
    try {
      return noticeSchema.safeParse(JSON.parse(raw)).data;
    } catch {
      // 无法识别的旧提醒重新计算，不据此改配额或清理。
    }
  }
  return undefined;
}

/** 客户端和飞书共用一个房间提醒。跨重启保持同一 id，飞书发件箱也用它去重。 */
export class AttachmentSpace {
  constructor(
    private readonly deps: {
      database: HiveDatabase;
      attachments: AttachmentStore;
      pruner: RoomPruner;
      now: () => number;
      publish: (space: RoomAttachmentSpace) => void;
      pruned: (roomId: string, seqs: number[]) => void;
    },
  ) {}

  snapshot(roomId: string, upload?: AttachmentSpaceChange): RoomAttachmentSpace {
    const { database, attachments, now } = this.deps;
    const db = database.connection();
    const row = db.prepare("SELECT attachment_notice FROM rooms WHERE id=?").get(roomId) as
      { attachment_notice: string | null } | undefined;
    if (!row) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const old = readNotice(row.attachment_notice);
    const quota = attachments.roomQuota(roomId);
    const { count, bytes } = attachments.roomStats(roomId);
    // 已成功滚动并存下附件时，只看现在的用量。旧的失败队列仍可单独重试。
    const required = upload?.rolled ? 0 : Math.max(upload?.blocked ?? 0, old?.required ?? 0);
    const full = bytes >= quota || bytes + required > quota;
    const level = full ? "full" : bytes >= quota * 0.8 ? "warning" : undefined;
    let notice: Notice | undefined;
    if (level) {
      const repeat = upload && old?.dismissedAt !== undefined && now() - old.dismissedAt >= DAY;
      const same = old?.level === level && old.quota === quota && !repeat;
      notice = {
        id: same ? old.id : randomUUID(),
        level,
        quota,
        required: full ? required : 0,
        ...(same && old.dismissedAt !== undefined ? { dismissedAt: old.dismissedAt } : {}),
      };
    }
    const raw = notice ? JSON.stringify(notice) : null;
    if (raw !== row.attachment_notice)
      db.prepare("UPDATE rooms SET attachment_notice=? WHERE id=?").run(raw, roomId);
    return {
      roomId,
      attachments: count,
      attachmentBytes: bytes,
      attachmentQuotaBytes: quota,
      attachmentRolling: attachments.rollingEnabled(roomId),
      ...(notice && notice.dismissedAt === undefined
        ? { notice: { id: notice.id, level: notice.level } }
        : {}),
    };
  }

  refresh(roomId: string, upload?: AttachmentSpaceChange) {
    const space = this.snapshot(roomId, upload);
    this.deps.publish(space);
    return space;
  }

  dismiss(roomId: string, id: string) {
    if (this.snapshot(roomId).notice?.id !== id)
      throw new HiveError(
        "ATTACHMENT_NOTICE_CHANGED",
        serverText("error.attachment.noticeChanged"),
      );
    this.deps.database
      .connection()
      .prepare(
        "UPDATE rooms SET attachment_notice=json_set(attachment_notice, '$.dismissedAt', ?) WHERE id=?",
      )
      .run(this.deps.now(), roomId);
    return this.refresh(roomId);
  }

  setQuota(roomId: string, bytes: number | null) {
    this.deps.attachments.setRoomQuota(roomId, bytes);
    return this.refresh(roomId);
  }

  setRolling(roomId: string, enabled: boolean) {
    this.deps.attachments.setRolling(roomId, enabled);
    return this.refresh(roomId);
  }

  preview(roomId: string) {
    return this.deps.pruner.previewAttachments(roomId, 7);
  }

  prune(roomId: string, input: RoomAttachmentPruneRequest) {
    const { seqs, count } = this.deps.pruner.pruneAttachments(roomId, input);
    if (seqs.length) {
      this.deps.pruned(roomId, seqs);
      this.refresh(roomId);
    }
    return count;
  }
}

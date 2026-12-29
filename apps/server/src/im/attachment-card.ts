import { randomUUID } from "node:crypto";
import type { RoomAttachmentPreview, RoomAttachmentSpace } from "@superhive/protocol";
import type { AttachmentSpace } from "../attachment-space.js";
import { imText, type ImLocale } from "./im-texts.js";
import type { ImActionResult, ImRich } from "./types.js";

const MB = 1024 * 1024;
const format = (bytes: number) =>
  bytes >= MB
    ? `${+(bytes / MB).toFixed(1)} MB`
    : bytes >= 1024
      ? `${+(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`;

function expansion(space: RoomAttachmentSpace) {
  const next = Math.ceil((Math.max(space.attachmentQuotaBytes, space.attachmentBytes, 1) * 2) / MB);
  return Number.isSafeInteger(next * MB) ? next : undefined;
}

export function attachmentCard(space: RoomAttachmentSpace, locale: ImLocale, buttons: boolean) {
  const { roomId, attachmentBytes, attachmentQuotaBytes, notice } = space;
  const title = imText(locale, notice?.level === "full" ? "im.space.full" : "im.space.warning");
  const body = imText(locale, "im.space.usage", {
    used: format(attachmentBytes),
    limit: format(attachmentQuotaBytes),
    left: format(Math.max(0, attachmentQuotaBytes - attachmentBytes)),
  });
  const hint = imText(locale, "im.space.hint");
  const mb = expansion(space);
  const actions: ImRich["actions"] = [];
  if (buttons && notice) {
    if (mb)
      actions.push({
        label: imText(locale, "im.space.expand", { mb }),
        value: { do: "storage", op: "expand", id: notice.id },
        style: "primary",
      });
    actions.push(
      {
        label: imText(locale, "im.space.preview"),
        value: { do: "storage", op: "preview", id: notice.id },
      },
      {
        label: imText(locale, "im.space.later"),
        value: { do: "storage", op: "later", id: notice.id },
      },
    );
  }
  const rich: ImRich = {
    title,
    summary: title,
    tone: "warning",
    room: roomId,
    body,
    note: hint,
    ...(buttons ? { actions, picker: true } : {}),
  };
  return { text: `#${roomId} · ${title}\n${body}\n${hint}`, rich };
}

/** 预览仅保存在服务端，绑定到实际送达的私聊卡。过期、重启或预览改变都要重新点。 */
export class AttachmentCardActions {
  private readonly pending = new Map<
    string,
    {
      token: string;
      expires: number;
      preview: RoomAttachmentPreview;
    }
  >();

  handle(
    storage: AttachmentSpace,
    space: RoomAttachmentSpace,
    deliveryId: string,
    locale: ImLocale,
    value: Record<string, string>,
    now: number,
    audit: (details: Record<string, string>) => void,
  ): ImActionResult {
    const { roomId, notice } = space;
    const stale = { toast: { type: "warning" as const, text: imText(locale, "im.space.stale") } };
    if (!notice || value.id !== notice.id) return stale;
    for (const [key, entry] of this.pending) if (entry.expires <= now) this.pending.delete(key);
    const card = attachmentCard(space, locale, true).rich;
    const done = (text: string): ImActionResult => ({
      toast: { type: "success", text },
      rich: {
        title: card.title,
        summary: text,
        room: roomId,
        tone: "reply",
        resolved: { text, ok: true },
      },
    });
    const entry = this.pending.get(deliveryId);
    this.pending.delete(deliveryId);
    if (value.op === "later") {
      storage.dismiss(roomId, notice.id);
      return done(imText(locale, "im.space.deferred"));
    }
    if (value.op === "expand") {
      const mb = expansion(space);
      if (!mb) return stale;
      storage.setQuota(roomId, mb * MB);
      audit({ mb: String(mb) });
      return done(imText(locale, "im.space.expanded", { mb }));
    }
    if (value.op === "back") return { rich: card };
    if (value.op === "preview") {
      const preview = storage.preview(roomId);
      if (!preview.attachments)
        return {
          rich: card,
          toast: { type: "info", text: imText(locale, "im.space.empty") },
        };
      const token = randomUUID();
      this.pending.set(deliveryId, { token, expires: now + 5 * 60_000, preview });
      const title = imText(locale, "im.space.confirm");
      return {
        rich: {
          title,
          summary: title,
          room: roomId,
          tone: "danger",
          body: imText(locale, "im.space.impact", {
            count: preview.attachments,
            size: format(preview.attachmentBytes),
            skipped: preview.skipped,
          }),
          actions: [
            {
              label: imText(locale, "im.space.back"),
              value: { do: "storage", op: "back", id: notice.id },
            },
            {
              label: imText(locale, "im.space.delete"),
              style: "danger",
              value: { do: "storage", op: "clear", id: notice.id, token },
            },
          ],
        },
      };
    }
    if (value.op === "clear" && entry && value.token === entry.token) {
      // 房主点确认时再按原截止时间、当前保护范围和原版本执行。
      const count = storage.prune(roomId, entry.preview);
      audit({ count: String(count) });
      return done(imText(locale, "im.space.cleared", { count }));
    }
    return { ...stale, rich: card };
  }
}

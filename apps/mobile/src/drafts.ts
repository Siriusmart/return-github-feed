import type { ImagePickerAsset } from "expo-image-picker";
import type { Client } from "./client";

function imageForm(photo: ImagePickerAsset) {
  const form = new FormData();
  if (photo.file) form.append("file", photo.file);
  else
    form.append("file", {
      uri: photo.uri,
      type: photo.mimeType ?? "image/jpeg",
      name: photo.fileName ?? "image.jpg",
    } as unknown as Blob);
  return form;
}

type Draft = {
  content: string;
  photo?: ImagePickerAsset;
  upload?: string;
  clientMessageId?: string;
};
const empty: Draft = { content: "" };

// 草稿和发送回执属于本次登录的房间，不能依赖输入框挂载。网络错误后只允许手动重试。
export function createDrafts(generate: () => string) {
  const rooms = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const get = (id: string) => rooms.get(id) ?? empty;
  function save(id: string, value: Draft) {
    if (value.content || value.photo) rooms.set(id, value);
    else rooms.delete(id);
    for (const notify of listeners) notify();
  }
  return {
    get,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    setText(id: string, content: string) {
      const old = get(id);
      if (old.content === content) return;
      // 回执丢失时，已上传的附件可能已绑定原消息。改正文后只保留本地照片。
      save(
        id,
        content.trim() === old.content.trim() ? { ...old, content } : { content, photo: old.photo },
      );
    },
    setPhoto(id: string, photo?: ImagePickerAsset) {
      save(id, { content: get(id).content, photo });
    },
    async send(id: string, client: Pick<Client, "act" | "upload">) {
      const original = get(id);
      if (!original.content.trim() && !original.photo) return;
      const clientMessageId = original.clientMessageId ?? generate();
      let pending: Draft = { ...original, clientMessageId };
      save(id, pending);
      if (pending.photo && !pending.upload) {
        const { id: upload } = await client.upload(id, imageForm(pending.photo));
        const next = { ...pending, upload };
        if (get(id) === pending) save(id, next);
        pending = next;
      }
      await client.act(id, {
        type: "message.send",
        clientMessageId,
        content: pending.content.trim(),
        attachmentIds: pending.upload ? [pending.upload] : [],
      });
      // 迟到的成功回执只能清理它自己对应的草稿。
      if (get(id) === pending) save(id, empty);
    },
  };
}
export type Drafts = ReturnType<typeof createDrafts>;

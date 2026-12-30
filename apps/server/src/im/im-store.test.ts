import { afterEach, describe, expect, it } from "vitest";
import { HiveDatabase } from "../database.js";
import { ImStore } from "./im-store.js";
import { SecretBox } from "./secret-box.js";

const old = "2000-01-01T00:00:00.000Z";
const cutoff = "2000-02-01T00:00:00.000Z";

describe("旧版合并卡的投递过期", () => {
  let database: HiveDatabase;
  afterEach(() => database.close());

  function setup(chatId: string, channel: "feishu" | "wechat" = "feishu") {
    database = new HiveDatabase(":memory:");
    const db = database.connection();
    const box = SecretBox.open(undefined);
    const store = new ImStore(db, box);
    database.ensureRoom("general", "rd");
    const author = database.upsertParticipant({
      roomId: "general",
      username: "helper",
      type: "agent",
    });
    const { id: connectionId } = store.createConnection({
      roomId: "general",
      channel,
      ownerName: "rd",
      ownerActorId: "owner",
      label: channel,
      config: {},
      secret: "test",
    });
    const externalId = "digest";
    const delivery = (eventKey: string, messageId?: string) => {
      store.enqueue({
        connectionId,
        eventKey,
        chatId,
        text: "x",
        ...(messageId ? { messageId } : {}),
      });
      store.markSent(
        store.deliveryByKey(connectionId, eventKey)!.id,
        messageId ? externalId : "menu",
        messageId ? 1 : 2,
      );
    };
    const section = (content: string, sessionId?: string) => {
      const { message } = database.createMessage(author, {
        content,
        clientMessageId: content,
        ...(sessionId ? { sessionId } : {}),
      });
      delivery(content, message.id);
      store.link({ messageId: message.id, connectionId, chatId, externalId, direction: "out" });
      return message.id;
    };
    const first = section("第一段");
    const session = chatId === "dm" ? database.createSession("general", "旧话题") : undefined;
    const last = section("第二段", session);
    const reopen = () => {
      // 基线版本的旧表只有房间映射，接下来重开时执行实际加列。
      for (const column of ["source_kind", "message_id", "input_id", "session_id"])
        db.exec(`ALTER TABLE im_external_rooms DROP COLUMN ${column}`);
      const upgraded = new ImStore(db, box);
      db.prepare("UPDATE im_deliveries SET updated_at = ?").run(old);
      expect(upgraded.pruneDeliveries(cutoff)).toBe(0);
      delivery("menu");
      return upgraded;
    };
    // 旧版清理只移除原件和链接，保留序号最大的整批投递。
    const forget = (id: string) => {
      store.unlink(id, connectionId);
      db.prepare("DELETE FROM messages WHERE id = ?").run(id);
    };
    return { db, connectionId, externalId, first, last, session, reopen, forget };
  }

  it.each(["user:owner", "dm"])(
    "私聊 %s 缺段，分批过期后仍能识别，最后一段清理后允许回收",
    (chatId) => {
      const { db, connectionId, externalId, first, last, session, reopen, forget } = setup(chatId);
      forget(first);
      const im = reopen();
      expect(im.linkedMessageIds(connectionId, externalId).sort()).toEqual([first, last].sort());
      expect(im.pruneDeliveries(cutoff, 1)).toBe(1);
      expect(im.pruneDeliveries(cutoff, 1)).toBe(1);
      expect(im.pruneDeliveries(cutoff, 1)).toBe(0);
      expect(im.linkedMessageIds(connectionId, externalId)).toEqual([last]);
      const expire = () => {
        db.prepare("UPDATE im_external_rooms SET created_at = ? WHERE external_id = ?").run(
          old,
          externalId,
        );
        im.noteExternalRoom(connectionId, "ack", "general");
      };
      expire();
      expect(im.externalRoute(connectionId, externalId)).toEqual({
        roomId: "general",
        sessionId: session ?? "main",
        pruned: true,
      });
      im.forgetMessages([last]);
      expire();
      expect(im.externalRoute(connectionId, externalId)).toBeUndefined();
    },
  );

  it.each(["完整私聊", "无存留链接", "飞书群", "微信"])("%s不补旧库缺段标记", (variant) => {
    const { connectionId, externalId, first, last, reopen, forget } = setup(
      "chat",
      variant === "微信" ? "wechat" : "feishu",
    );
    if (variant !== "完整私聊") forget(first);
    if (variant === "无存留链接") forget(last);
    const im = reopen();
    if (variant === "飞书群")
      im.upsertGroup({ connectionId, chatId: "chat", name: "群", status: "unbound" });
    expect(im.pruneDeliveries(cutoff)).toBe(2);
    expect(im.externalRoute(connectionId, externalId)).toBeUndefined();
  });

  it("回收失败时标记和投递一起回滚", () => {
    const { db, connectionId, externalId, first, reopen, forget } = setup("dm");
    forget(first);
    const im = reopen();
    db.exec(`CREATE TEMP TRIGGER abort_prune BEFORE DELETE ON im_deliveries
             BEGIN SELECT RAISE(ABORT, 'abort prune'); END;`);
    expect(() => im.pruneDeliveries(cutoff)).toThrow("abort prune");
    expect(im.externalRoute(connectionId, externalId)).toBeUndefined();
    expect(im.linkedMessageIds(connectionId, externalId)).toHaveLength(2);
  });
});

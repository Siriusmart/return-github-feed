import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { MessageChanges } from "./message-changes";

const message = (seq: number, content = `第 ${seq} 条`, extra: Partial<ChatMessage> = {}) =>
  ({ id: `${seq}`, seq, content, ...extra }) as ChatMessage;
const contents = (rows: ChatMessage[]) => rows.map((row) => row.content);

describe("message changes", () => {
  it("请求发出后才变的以记录为准，之前变的以响应为准", () => {
    const changes = new MessageChanges();
    changes.record(message(1, "较早的更新"));
    const since = changes.mark();
    changes.record(message(2, "", { deletedAt: "now" }));
    changes.record(message(3, "收回一次"));
    changes.record(message(3, "收回理由"));
    expect(
      contents(
        changes.apply(
          [1, 2, 3, 4].map((seq) => message(seq)),
          since,
        ),
      ),
    ).toEqual(["第 1 条", "", "收回理由", "第 4 条"]);
  });

  it("等的时候清理过：去掉删了的，补上那行提示，受保护留下的和之后请求的不动", () => {
    const changes = new MessageChanges();
    const since = changes.mark();
    const notice = message(5, "已删除 4 条", { id: "notice" });
    changes.prune([2, 3, 5], notice);
    const rows = [1, 2, 3, 4, 5, 6].map((seq) => message(seq));
    const after = ["第 1 条", "第 4 条", "已删除 4 条", "第 6 条"];
    expect(contents(changes.apply(rows, since))).toEqual(after);
    // 提示不在这一页的范围里，或是别的会话的，不硬塞
    expect(contents(changes.apply(rows.slice(0, 3), since))).toEqual(["第 1 条"]);
    const other = rows.map((row) => ({ ...row, sessionId: "a", seq: row.seq * 10 }));
    expect(changes.apply(other, since)).toHaveLength(6);
    const current = [message(1), message(4), notice, message(6)];
    expect(contents(changes.apply(current, changes.mark()))).toEqual(after);
    expect(contents(changes.apply(current, since))).toEqual(after);
    // 又清理了一次，提示挪走了
    changes.prune([1, 4, 5, 6], message(6, "已删除 6 条", { id: "next" }));
    expect(contents(changes.apply(rows, since))).toEqual(["已删除 6 条"]);
  });

  it("请求发出后实时收到的才算：响应里没有它，不等于删了", () => {
    const changes = new MessageChanges();
    changes.record(message(1));
    const since = changes.mark();
    changes.record(message(2));
    expect(changes.recordedSince(since)).toEqual(new Set(["2"]));
    expect(changes.recordedSince(changes.mark())).toEqual(new Set());
  });

  it("等的时候重连过就重新取；换了房间不再取，交给调用方作废", async () => {
    const changes = new MessageChanges();
    let calls = 0;
    const again = await changes.fetch(async () => {
      calls += 1;
      if (calls === 1) changes.synced();
      return calls;
    });
    expect(again.result).toBe(2);
    expect(changes.expired(again.since)).toBe(false);
    const gone = await changes.fetch(async () => {
      calls += 1;
      changes.reset();
      changes.synced();
      return calls;
    });
    expect(gone.result).toBe(3);
    expect(changes.expired(gone.since)).toBe(true);
  });
});

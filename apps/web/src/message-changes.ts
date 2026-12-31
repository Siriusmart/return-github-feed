import type { ChatMessage } from "@superhive/protocol";
import { gapKey } from "./history-gap";

type Pruned = { at: number; seqs: ReadonlySet<number>; notice: ChatMessage | undefined };

/**
 * 实时收到的撤回、更新和清理。跳转、翻页、断线补拉的响应可能是变化之前读出来的，
 * 放进列表前按这里的记录改成最新的，免得已撤回、已删除的内容又显示出来。
 * 用法：发请求前 mark()，响应到了用 apply(rows, since)；请求发出之后才变的以记录为准，之前变的以响应为准。
 */
export class MessageChanges {
  private clock = 0;
  private syncedAt = 0;
  private resetAt = 0;
  private readonly changed = new Map<string, { at: number; message: ChatMessage }>();
  private pruned: Pruned[] = [];

  mark(): number {
    return this.clock;
  }

  record(message: ChatMessage): void {
    this.changed.set(message.id, { at: ++this.clock, message });
  }

  /** 按保留设置删了一批。notice 是删掉的地方留的那行提示，seq 和删掉的最后一条相同 */
  prune(seqs: readonly number[], notice?: ChatMessage): void {
    // 以前留的那行提示可能原地改了条数
    if (notice) this.record(notice);
    this.pruned.push({ at: ++this.clock, seqs: new Set(seqs), notice });
  }

  /** 这之后实时收到过的：响应里没有它，不等于已经删了 */
  recordedSince(since: number): Set<string> {
    return new Set([...this.changed].filter(([, { at }]) => at > since).map(([id]) => id));
  }

  /** 收到房间快照：断线期间的变化没有记录，在这之前发出的请求要重新取 */
  synced(): void {
    this.syncedAt = ++this.clock;
    this.forget();
  }

  /** 换了房间或房间被清空：在这之前发出的请求都作废 */
  reset(): void {
    this.resetAt = ++this.clock;
    this.forget();
  }

  private forget() {
    this.changed.clear();
    this.pruned = [];
  }

  /** 这之后重连过 */
  outdated(since: number): boolean {
    return since < this.syncedAt;
  }

  /** 这之后换过房间，或房间被清空过 */
  expired(since: number): boolean {
    return since < this.resetAt;
  }

  /** 取历史消息；等的时候重连过就再取一次。返回结果和这次请求的时刻 */
  async fetch<T>(load: () => Promise<T>): Promise<{ result: T; since: number }> {
    for (;;) {
      const since = this.mark();
      const result = await load();
      if (!this.outdated(since) || this.expired(since)) return { result, since };
    }
  }

  /** 按 seq 升序的一页，换成现在的样子 */
  apply(rows: ChatMessage[], since: number): ChatMessage[] {
    const first = rows[0]?.seq;
    const last = rows.at(-1)?.seq;
    if (first === undefined || last === undefined) return rows;
    let result = rows;
    for (const { at, seqs, notice } of this.pruned) {
      if (at <= since) continue;
      result = result.filter((row) => !seqs.has(row.seq) || row.id === notice?.id);
      // 删掉的那段正好在这一页里：把留的提示补上，和不等这一下时看到的一样
      if (
        notice &&
        notice.seq >= first &&
        notice.seq <= last &&
        rows.some((row) => gapKey(row.sessionId) === gapKey(notice.sessionId)) &&
        !result.some((row) => row.id === notice.id)
      )
        result = [...result, notice].sort((a, b) => a.seq - b.seq);
    }
    return result.map((row) => {
      const change = this.changed.get(row.id);
      return change && change.at > since ? change.message : row;
    });
  }
}

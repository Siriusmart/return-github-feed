/** 固定住的阅读窗口：从哪条开始、往下挂多少条，不随新消息移动（见 useMessageWindow） */
export type ReadingWindow = {
  /** 首条的 seq。那条被清理掉了，就从它后面还在的第一条开始 */
  seq: number;
  limit: number;
  size: number;
  /** 跳到远处的消息时才有：离开时把渲染条数还原成这个数。在看的那段不受话题折叠限制 */
  restore?: number;
};

export type RoomScrollPosition = {
  scrollTop: number;
  nearBottom: boolean;
  visibleLimit: number;
  reading?: ReadingWindow | undefined;
  /** 离开时挂着的是从哪条到哪条（seq） */
  mounted?: { from: number; to: number } | undefined;
  /** 从屏幕顶上露出来的第一条起，各离列表顶部多远：回来时停在其中还在的第一条上 */
  rows?: readonly { id: string; offset: number }[];
};

export class RoomCache<Value> {
  private readonly entries = new Map<string, Value>();

  constructor(private readonly limit = 5) {}

  values(): Iterable<Value> {
    return this.entries.values();
  }

  get(roomId: string): Value | undefined {
    const value = this.entries.get(roomId);
    if (value !== undefined) {
      this.entries.delete(roomId);
      this.entries.set(roomId, value);
    }
    return value;
  }

  set(roomId: string, value: Value): void {
    this.entries.delete(roomId);
    this.entries.set(roomId, value);
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
  }

  /** 拿掉键满足条件的那些（某个来源换了身份时，只丢它名下的房间） */
  deleteWhere(test: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) if (test(key)) this.entries.delete(key);
  }
}

import type { ChatMessage } from "@superhive/protocol";

export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) {
    // 迟到的历史页不能把已经清理过的附件放回去。
    if (message.attachments?.length && byId.get(message.id)?.attachmentsCleared) continue;
    byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export const messageGroupWindowMs = 5 * 60_000;
export type TimelineEntry = { message: ChatMessage; newDay: boolean; grouped: boolean };

export function buildTimeline(messages: ChatMessage[]): TimelineEntry[] {
  return messages.map((message, index) => {
    const previous = messages[index - 1];
    const newDay =
      !previous ||
      new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
    const grouped =
      !newDay &&
      previous !== undefined &&
      previous.senderId === message.senderId &&
      // 房间提示、新邮件提醒以成员名义发出，但不是它的发言：前后的消息都不和它合成一组
      previous.kind !== "notice" &&
      message.kind !== "notice" &&
      // 待答卡片独占一行，前后消息都要能看出发言人。
      previous.kind !== "question" &&
      message.kind !== "question" &&
      previous.kind !== "mail" &&
      message.kind !== "mail" &&
      // 定时触发消息由 Hive 代发起人发出，不和前后人类发言或相邻定时触发合成一组
      previous.kind !== "schedule" &&
      message.kind !== "schedule" &&
      new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() <
        messageGroupWindowMs;
    return { message, newDay, grouped };
  });
}

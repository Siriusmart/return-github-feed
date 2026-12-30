import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { isAgentLatestCandidate } from "./agent-latest-message";
import { agentTaskAttention, isRunningTask } from "./agent-tasks";
import { answerAwaits, attentionKind, attentionLabels } from "./attention";
import { t } from "./i18n";
import { isUnknownMessageKind } from "./remote-content";

export type RoomSceneData = {
  roomId: string;
  sessionId?: string;
  username: string;
  isOwner: boolean;
  participants: readonly Participant[];
  messages: readonly ChatMessage[];
  invocations: ReadonlyMap<string, Invocation>;
  /** 与成员栏共用，已根据当前查看者、会话和需要处理的优先级排序。 */
  tasks: ReadonlyMap<string, readonly Invocation[]>;
  busyElsewhere: ReadonlySet<string>;
  pendingApprovals: ReadonlySet<string>;
};

export type Seat = {
  agent: Participant;
  mode: "desk" | "meeting";
  label: string;
  task?: Invocation;
  request?: ChatMessage;
  attention: boolean;
  error: boolean;
  speaker: boolean;
  working: boolean;
  output?: ChatMessage;
};

export type Table = { id: string; seats: Seat[]; speech?: ChatMessage };

function stateOf(
  task: Invocation | undefined,
  request: ChatMessage | undefined,
  data: RoomSceneData,
  busy: boolean,
): Pick<Seat, "mode" | "attention" | "error" | "label" | "working"> {
  const attention = task && agentTaskAttention(task, data);
  const awaitingOther = attention === "question" && task && !answerAwaits(task, data).me;
  const issue = task && attentionKind(task);
  const error = issue === "failed" || issue === "unknown";
  function label() {
    if (request) return request.approval?.ask ? t("待回答") : t("待放行");
    if (awaitingOther) return t("等待回复");
    if (attention === "question") return t("待回答");
    if (attention === "approval") return t("待放行");
    if (attention === "decide") return t("等你决定");
    if (error) return attentionLabels[issue];
    if (task?.status === "queued") return t("排队中");
    if (task?.status === "cancelling") return t("停止中");
    return busy ? t("工作中") : t("空闲");
  }
  return {
    mode: "desk",
    label: label(),
    attention: Boolean(request || (attention && !awaitingOther)),
    working: busy && !request && !attention && !error && (!task || task.status === "running"),
    error,
  };
}

/** 调用进度比聊天消息变得频繁，单独缓存消息索引。工具放行走 approval，不是 waiting_human。 */
export function indexSceneMessages({
  roomId,
  sessionId,
  messages,
  pendingApprovals,
}: Pick<RoomSceneData, "roomId" | "sessionId" | "messages" | "pendingApprovals">) {
  const byId = new Map<string, ChatMessage>();
  const outputs = new Map<string, ChatMessage>();
  const requests = new Map<string, ChatMessage>();
  let topic = 0;
  for (const message of messages) {
    if (message.roomId !== roomId || message.sessionId !== sessionId) continue;
    byId.set(message.id, message);
    if (isUnknownMessageKind(message)) continue;
    if (message.kind === "topic") topic = Math.max(topic, message.seq);
    if (!isAgentLatestCandidate(message) || message.withdrawn || message.kind === "delegation")
      continue;
    if (message.approval && !pendingApprovals.has(message.id)) continue;
    const target = message.approval ? requests : outputs;
    if (message.seq > (target.get(message.senderId)?.seq ?? 0))
      target.set(message.senderId, message);
  }
  return { byId, outputs, requests, topic };
}

/** 按成员 ID 配对，防止删掉后重建的同名成员继承旧屏幕。 */
export function roomScene(data: RoomSceneData, index = indexSceneMessages(data)) {
  const here = (item: Invocation) =>
    item.roomId === data.roomId && item.sessionId === data.sessionId;
  const { byId, outputs, requests, topic } = index;
  const recalled = (item: Invocation) => {
    const source = byId.get(item.messageId);
    return item.messageRecalled || source?.deletedAt || (source && isUnknownMessageKind(source));
  };
  const latest = new Map<string, Invocation>();
  for (const item of data.invocations.values()) {
    if (!here(item)) continue;
    const prev = latest.get(item.agentId);
    if (!prev || item.createdAt >= prev.createdAt) latest.set(item.agentId, item);
  }
  const groups = new Map<string, Seat[]>();
  const seats: Seat[] = [];
  const waiting: Seat[] = [];
  // 结束即退出工作名单，待查看的结果由 useRoomActivity 单独保留。已打开的输出仍跟随最新消息和权限。
  const details = new Map<string, Seat>();
  // 心跳和刚发过言会改变成员栏顺序，但不应导致同桌的 Agent 换座。
  const members = data.participants
    .filter((agent) => agent.type === "agent" && agent.roomId === data.roomId && !agent.hidden)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.id.localeCompare(b.id));
  for (const agent of members) {
    const key = agent.username.toLocaleLowerCase();
    const tasks = data.tasks.get(key)?.filter((item) => item.agentId === agent.id && here(item));
    const current =
      tasks?.find((item) => item.status === "waiting_human" || !recalled(item)) ??
      latest.get(agent.id);
    const source = current && byId.get(current.messageId);
    const task =
      current && recalled(current)
        ? current.status === "waiting_human"
          ? { ...current, messageRecalled: true }
          : undefined
        : current;
    const request = requests.get(agent.id);
    const output = outputs.get(agent.id);
    // 待答可以排在执行中的调用之前。只排队、等人或已结束都不占工位。
    // 老 Bridge 没有调用记录时，沿用成员栏对主会话 busy 的兜底。
    const busy =
      agent.status !== "offline" &&
      Boolean(
        (task && isRunningTask(task)) ||
        tasks?.some((item) => isRunningTask(item) && !recalled(item)) ||
        (!current &&
          !tasks?.length &&
          agent.status === "busy" &&
          !data.sessionId &&
          !data.busyElsewhere.has(key)),
      );
    const seat: Seat = {
      agent,
      task,
      request,
      output,
      speaker: false,
      ...stateOf(task, request, data, busy),
    };
    // 提问或放行卡可能比发起它的连接活得久。离线时保留有效入口，不安排工位。
    if (agent.status === "offline" && !seat.attention) continue;
    details.set(agent.id, seat);
    if (seat.attention) waiting.push(seat);
    if (!busy) continue;
    seats.push(seat);
    // 同一条派发、后续互相接话沿用服务端 traceId。不同任务哪怕同时开工也不拼桌。
    if (
      !task ||
      (source?.seq ?? 0) < topic ||
      source?.kind === "delegation" ||
      source?.kind === "receipt" ||
      task.status !== "running"
    )
      continue;
    // 任务比本地历史窗口更早时仍可按同一条派发配对。
    const group = source?.traceId || task.messageId;
    const peers = groups.get(group) ?? [];
    peers.push(seat);
    groups.set(group, peers);
  }
  const tables: Table[] = [];
  for (const [id, peers] of groups) {
    if (peers.length < 2) continue;
    let speaker: Seat | undefined;
    for (const seat of peers) {
      if (seat.output?.traceId === id && seat.output.seq > (speaker?.output?.seq ?? 0))
        speaker = seat;
    }
    for (const seat of peers) {
      seat.mode = "meeting";
      seat.speaker = speaker === seat;
      if (!seat.attention) seat.label = seat.speaker ? t("发言") : t("讨论中");
    }
    tables.push({ id, seats: peers, speech: speaker?.output });
  }
  const singles = seats.filter((seat) => seat.mode === "desk");
  return { seats, singles, tables, waiting, details, hasAgents: members.length > 0 };
}

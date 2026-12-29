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
  mode: "desk" | "lounge" | "offline" | "meeting";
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

const afterDiscussion = 45_000;

function stateOf(
  agent: Participant,
  task: Invocation | undefined,
  request: ChatMessage | undefined,
  data: RoomSceneData,
): Pick<Seat, "mode" | "attention" | "error" | "label" | "working"> {
  const offline = agent.status === "offline";
  const attention = task && agentTaskAttention(task, data);
  const awaitingOther = attention === "question" && task && !answerAwaits(task, data).me;
  const issue = task && attentionKind(task);
  const error = issue === "failed" || issue === "unknown";
  const busy =
    (task && isRunningTask(task)) ||
    (agent.status === "busy" &&
      !data.sessionId &&
      !data.busyElsewhere.has(agent.username.toLocaleLowerCase()));
  const mode = offline ? "offline" : busy || attention || request || error ? "desk" : "lounge";
  function label() {
    if (request) return request.approval?.ask ? t("待回答") : t("待放行");
    if (awaitingOther) return t("等待回复");
    if (attention === "question") return t("待回答");
    if (attention === "approval") return t("待放行");
    if (attention === "decide") return t("等你决定");
    if (error) return attentionLabels[issue];
    if (offline) return task?.status === "queued" ? t("等待上线") : t("离线");
    if (task?.status === "queued") return t("排队中");
    if (task?.status === "cancelling") return t("停止中");
    return busy ? t("工作中") : t("空闲");
  }
  return {
    mode,
    label: label(),
    attention: Boolean(request || (attention && !awaitingOther)),
    working:
      mode === "desk" && !request && !attention && !error && (!task || task.status === "running"),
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
export function roomScene(data: RoomSceneData, now: number, index = indexSceneMessages(data)) {
  const here = (item: Invocation) =>
    item.roomId === data.roomId && item.sessionId === data.sessionId;
  const { byId, outputs, requests, topic } = index;
  const latest = new Map<string, Invocation>();
  for (const item of data.invocations.values()) {
    if (!here(item)) continue;
    const prev = latest.get(item.agentId);
    if (!prev || item.createdAt >= prev.createdAt) latest.set(item.agentId, item);
  }
  const groups = new Map<string, Seat[]>();
  const seats: Seat[] = [];
  // 心跳和刚发过言会改变成员栏顺序，但不应导致同桌的 Agent 换座。
  const members = data.participants
    .filter((agent) => agent.type === "agent" && agent.roomId === data.roomId && !agent.hidden)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.id.localeCompare(b.id));
  for (const agent of members) {
    const tasks = data.tasks.get(agent.username.toLocaleLowerCase());
    const active = tasks?.find((item) => item.agentId === agent.id && here(item));
    const current = active ?? latest.get(agent.id);
    const source = current && byId.get(current.messageId);
    const recalled =
      current?.messageRecalled || source?.deletedAt || (source && isUnknownMessageKind(source));
    const task = recalled
      ? current?.status === "waiting_human"
        ? { ...current, messageRecalled: true }
        : undefined
      : current;
    const request = requests.get(agent.id);
    const output = outputs.get(agent.id);
    const seat: Seat = {
      agent,
      task,
      request,
      output,
      speaker: false,
      ...stateOf(agent, task, request, data),
    };
    seats.push(seat);
    // 同一条派发、后续互相接话沿用服务端 traceId。不同任务哪怕同时开工也不拼桌。
    if (
      !task ||
      recalled ||
      (source?.seq ?? 0) < topic ||
      source?.kind === "delegation" ||
      source?.kind === "receipt" ||
      seat.mode === "offline" ||
      seat.error ||
      (task.status !== "running" && task.status !== "completed" && task.status !== "waiting_human")
    )
      continue;
    // 任务比本地历史窗口更早时仍可按同一条派发配对。
    const group = source?.traceId || task.messageId;
    const peers = groups.get(group) ?? [];
    peers.push(seat);
    groups.set(group, peers);
  }
  const tables: Table[] = [];
  let expires = Infinity;
  for (const [id, peers] of groups) {
    if (peers.length < 2) continue;
    let speaker: Seat | undefined;
    for (const seat of peers) {
      if (seat.output?.traceId === id && seat.output.seq > (speaker?.output?.seq ?? 0))
        speaker = seat;
    }
    // 保留刚刚说完的一桌，最后一句还能点开。没有进行中的调用时只安排一次到期唤醒。
    if (!peers.some((seat) => seat.task?.status === "running")) {
      const end = Date.parse(speaker?.output?.createdAt ?? "") + afterDiscussion;
      if (!(end > now) || end - now > 2 * afterDiscussion) continue;
      expires = Math.min(expires, end);
    }
    for (const seat of peers) {
      seat.mode = "meeting";
      seat.speaker = speaker === seat;
      if (!seat.attention && seat.task?.status !== "waiting_human" && !seat.request)
        seat.label = seat.speaker ? t("发言") : t("讨论中");
    }
    tables.push({ id, seats: peers, speech: speaker?.output });
  }
  const rank = (seat: Seat) =>
    seat.attention ? 0 : seat.mode === "desk" ? 1 : seat.mode === "lounge" ? 2 : 3;
  const singles = seats.filter((seat) => seat.mode !== "meeting").sort((a, b) => rank(a) - rank(b));
  return { seats, singles, tables, expires };
}

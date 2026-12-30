import type { Invocation } from "@superhive/protocol";
import { attentionKind, concernsMe, type AttentionKind } from "./attention";

/** 调用方是谁：等你放行、等你决定只算和自己有关的（房主全算），和侧栏「需要你处理」同一口径；传入 sessionId 属性时严格只看该会话 */
export type AgentTaskViewer = {
  username: string;
  isOwner?: boolean;
  sessionId?: string | undefined;
};

/** 停下来等人亲自处理的那几类：成员列表里点 Agent 先跳这些 */
export type AgentTaskAttention = Extract<AttentionKind, "question" | "approval" | "decide">;

/**
 * 这条调用是不是停下在等人处理：等人回答的谁看都算（写明在等谁）；
 * 等放行、等决定和任务提醒按同一规则判断；没给 viewer 时这两类都不算
 */
export function agentTaskAttention(
  invocation: Invocation,
  viewer?: AgentTaskViewer,
): AgentTaskAttention | undefined {
  const kind = attentionKind(invocation);
  if (kind === "question") return kind;
  if (kind !== "approval" && kind !== "decide") return undefined;
  if (!viewer) return undefined;
  return concernsMe(invocation, viewer, kind) ? kind : undefined;
}

/**
 * 成员列表里点 Agent 跳到它手上的事：先跳停下等人处理的（等你回答、等你放行、等你决定），
 * 其次正在执行的，最后排队中的
 */
function rankOf(invocation: Invocation, viewer?: AgentTaskViewer): number | undefined {
  const attention = agentTaskAttention(invocation, viewer);
  if (attention) return attention === "question" ? 0 : attention === "approval" ? 1 : 2;
  if (invocation.status === "running" || invocation.status === "cancelling") return 3;
  if (invocation.status === "queued") return 4;
  return undefined;
}

/** 正在执行（含停止中）：成员名旁边的计时从这一轮开始算 */
export function isRunningTask(invocation: Invocation): boolean {
  return invocation.status === "running" || invocation.status === "cancelling";
}

/**
 * 某个房间里这个 Agent 手上在办的调用，按跳转顺序排好：先按状态，再按发起先后。
 * 只算这个房间的：本机的 Agent 是每个房间各起一个的（进程、会话、工作目录都分开），
 * 别的房间同名 Agent 在干活，这个房间里的它可能闲着，名字旁不该计时、点它也不该跳过去。
 * 传入 viewer.sessionId（含 undefined 表示主对话）时进一步严格按当前会话隔离，不混入其它子会话的任务；
 * 跨房间与跨会话的总览在侧栏「Agent 任务」与子会话树里。房间里成员名不重复，按名字（不分大小写）认。
 */
export function agentTasks(
  invocations: Iterable<Invocation>,
  agentName: string,
  roomId: string,
  viewer?: AgentTaskViewer,
): Invocation[] {
  const key = agentName.toLocaleLowerCase();
  const filterSession = Boolean(viewer && "sessionId" in viewer);
  const byId = new Map<string, Invocation>();
  for (const invocation of invocations) {
    if (invocation.roomId !== roomId) continue;
    if (invocation.agentName.toLocaleLowerCase() !== key) continue;
    // 同一条调用出现两次时以后面的（更新的）为准：先删掉旧的，状态不再在办或不在当前会话也一并去掉
    byId.delete(invocation.id);
    if (filterSession && invocation.sessionId !== viewer?.sessionId) continue;
    if (rankOf(invocation, viewer) === undefined) continue;
    byId.set(invocation.id, invocation);
  }
  return [...byId.values()].sort(
    (a, b) => rankOf(a, viewer)! - rankOf(b, viewer)! || a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * 找出在当前房间的「其它会话」里仍有活跃调用（执行/停止/排队/等人回答）的 Agent 名（小写）。
 * 同一条调用出现多次时以后面的最新记录为准。
 * 用于判断房间级 participant.status === "busy" 是否来自其它子会话，避免在主对话把别的子会话的忙碌误兜底显示出来。
 */
export function agentsActiveInOtherSessions(
  invocations: Iterable<Invocation>,
  roomId: string,
  sessionId: string | undefined,
): Set<string> {
  const latest = new Map<string, Invocation>();
  for (const invocation of invocations) {
    if (invocation.roomId !== roomId) continue;
    latest.set(invocation.id, invocation);
  }
  const names = new Set<string>();
  for (const invocation of latest.values()) {
    if (invocation.sessionId === sessionId) continue;
    if (
      invocation.status === "running" ||
      invocation.status === "cancelling" ||
      invocation.status === "queued" ||
      invocation.status === "waiting_human"
    ) {
      names.add(invocation.agentName.toLocaleLowerCase());
    }
  }
  return names;
}

/** 再点一次跳下一条：上次跳的那条还在就往后挪一位（到头回到第一条），否则从第一条开始 */
export function nextAgentTaskIndex(tasks: readonly Invocation[], lastId: string | undefined) {
  const index = lastId ? tasks.findIndex((task) => task.id === lastId) : -1;
  return index < 0 ? 0 : (index + 1) % tasks.length;
}

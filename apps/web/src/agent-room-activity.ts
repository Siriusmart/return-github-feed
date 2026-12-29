import { useLayoutEffect, useState } from "react";
import type { ChatMessage, Invocation, TraceStep } from "@superhive/protocol";
import { isAgentLatestCandidate } from "./agent-latest-message";
import type { indexSceneMessages, RoomSceneData, Seat } from "./agent-room-state";
import { isRunningTask } from "./agent-tasks";
import { t } from "./i18n";
import { isUnknownMessageKind } from "./remote-content";

type Data = RoomSceneData & {
  activityScope?: string;
  traces?: ReadonlyMap<string, TraceStep[]>;
};
type Index = ReturnType<typeof indexSceneMessages>;
export type CompletedSeat = Seat & { task: Invocation; output: ChatMessage };
type Badge = "output" | "progress";

function attempt(task: Invocation) {
  return JSON.stringify([task.id, task.agentId, task.attempts]);
}

// Bridge 合批时多个调用会先后上报同一条回复。只在仍有并行调用时保留读过的回复 ID。
const readPrefix = "read:";

// 同一窗口切回房间仍能找到结果。只记在场时开始跟踪的调用标识，不保存发言或执行过程。
function load(scope: string) {
  const pending = new Set<string>();
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(scope) ?? "[]");
    if (Array.isArray(raw)) for (const id of raw) if (typeof id === "string") pending.add(id);
  } catch {
    // 禁用存储时只在本次打开期间保留。
  }
  return { scope, pending, seen: new Map<string, { seq: number; progress: string }>() };
}

function progressAt(task: Invocation, traces: Data["traces"]) {
  const last = traces?.get(task.id)?.at(-1);
  // 心跳本身不表示有进展。只有调用方允许查看的步骤才参与判断。
  if (!last && !task.progress && !task.runtime?.lastProgressAt) return "";
  return JSON.stringify([
    task.runtime?.lastProgressAt,
    task.progress,
    last?.id,
    last?.status,
    last?.text?.length,
  ]);
}

/** 完成结果与活跃座位分开，避免新任务复用同一个工位时覆盖还没看的上一条。 */
export function useRoomActivity(
  data: Data,
  index: Index,
  openAgentId: string | undefined,
  details: ReadonlyMap<string, Seat>,
  openResultId?: string,
) {
  const scope =
    "superhive.studio." +
    JSON.stringify([data.activityScope, data.roomId, data.sessionId, data.username]);
  const [state, setState] = useState(() => load(scope));
  const current = state.scope === scope ? state : load(scope);
  const pending = new Set<string>();
  const seen: typeof current.seen = new Map();
  const badges = new Map<string, Badge>();
  const byReply = new Map<string, CompletedSeat>();
  const running = new Set<string>();
  const members = new Map(
    data.participants
      .filter((p) => p.type === "agent" && !p.hidden && p.roomId === data.roomId)
      .map((p) => [p.id, p]),
  );
  for (const task of data.invocations.values()) {
    if (task.roomId !== data.roomId || task.sessionId !== data.sessionId || task.messageRecalled)
      continue;
    const active = isRunningTask(task);
    // 静默完成没有回复，不让无结果的调用一直占着存储。
    if (!active && (task.status !== "completed" || !task.replyMessageId)) continue;
    const agent = members.get(task.agentId);
    const source = index.byId.get(task.messageId);
    if (
      !agent ||
      source?.deletedAt ||
      source?.withdrawn ||
      (source && isUnknownMessageKind(source))
    )
      continue;
    const key = attempt(task);
    const opened = agent.id === openAgentId ? details.get(agent.id) : undefined;
    if (active) {
      running.add(agent.id);
      if (!details.has(agent.id)) {
        // 离线事件可能早于终态到达。只保留已有的跟踪，不为离线成员补开工位。
        if (current.pending.has(key)) pending.add(key);
        continue;
      }
      pending.add(key);
      const output = index.outputs.get(agent.id);
      const seq = output?.seq ?? 0;
      const progress = progressAt(task, data.traces);
      const prior = current.seen.get(key);
      if (!prior || opened?.task?.id === task.id) {
        seen.set(key, { seq, progress });
      } else {
        seen.set(key, prior);
        if (seq > prior.seq && output?.kind !== "progress" && output?.kind !== "question")
          badges.set(agent.id, "output");
        else if (
          !badges.has(agent.id) &&
          ((seq > prior.seq && output?.kind === "progress") ||
            (progress && progress !== prior.progress))
        )
          badges.set(agent.id, "progress");
      }
      continue;
    }
    if (!current.pending.has(key) || task.detailText?.key === "invocation.answered") continue;
    // 前后两次推送可能先到完成状态、再到回复。只认这一轮实际交付的消息。
    const output = task.replyMessageId && index.byId.get(task.replyMessageId);
    if (!output) {
      pending.add(key);
      continue;
    }
    if (
      !isAgentLatestCandidate(output) ||
      output.senderId !== agent.id ||
      output.kind ||
      output.withdrawn ||
      output.approval ||
      isUnknownMessageKind(output)
    )
      continue;
    if (opened?.output?.id === output.id) {
      pending.add(readPrefix + output.id);
      continue;
    }
    const viewing = task.id === openResultId;
    if (!viewing && current.pending.has(readPrefix + output.id)) continue;
    pending.add(key);
    if (viewing) pending.add(readPrefix + output.id);
    // 晚到的另一条合批终态不能替换正在查看的调用或关闭面板。
    if (!viewing && byReply.has(output.id)) continue;
    byReply.set(output.id, {
      agent,
      task,
      output,
      label: t("已完成"),
      mode: "desk",
      working: false,
      attention: false,
      error: false,
      speaker: false,
    });
  }
  for (const key of current.pending) {
    if (!key.startsWith(readPrefix)) continue;
    const output = index.byId.get(key.slice(readPrefix.length));
    if (output && !output.deletedAt && running.has(output.senderId)) pending.add(key);
  }
  const completed = [...byReply.values()].sort((a, b) => b.output.seq - a.output.seq);
  const viewing = openResultId && completed.find((seat) => seat.task.id === openResultId);
  const viewedKey = viewing && attempt(viewing.task);

  useLayoutEffect(() => {
    const changed =
      pending.size !== current.pending.size ||
      [...pending].some((key) => !current.pending.has(key));
    if (
      state !== current ||
      changed ||
      seen.size !== current.seen.size ||
      [...seen].some(([key, mark]) => {
        const prev = current.seen.get(key);
        return prev?.seq !== mark.seq || prev.progress !== mark.progress;
      })
    )
      setState({ scope, pending: changed ? pending : current.pending, seen });
  });
  useLayoutEffect(() => {
    if (state.scope !== scope) return;
    try {
      // 从已打开的结果直接跳原文时，工作室会整体卸载，收起回调不一定执行。
      const unread = [...state.pending].filter((key) => key !== viewedKey);
      if (unread.length) sessionStorage.setItem(state.scope, JSON.stringify(unread));
      else sessionStorage.removeItem(state.scope);
    } catch {
      // 存满不影响本窗口的提示。
    }
  }, [scope, state.scope, state.pending, viewedKey]);

  function acknowledge(result: CompletedSeat) {
    const key = attempt(result.task);
    setState((before) => {
      if (before.scope !== scope || !before.pending.has(key)) return before;
      const left = new Set(before.pending);
      left.delete(key);
      left.add(readPrefix + result.output.id);
      return { ...before, pending: left };
    });
  }
  return { completed, badges, acknowledge };
}

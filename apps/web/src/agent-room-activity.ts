import { useLayoutEffect, useState, type RefObject } from "react";
import type { ChatMessage, Invocation, TraceStep } from "@superhive/protocol";
import { isAgentLatestCandidate } from "./agent-latest-message";
import { useActivityHistory, type ActivityHistory } from "./agent-room-history";
import type { indexSceneMessages, RoomSceneData, Seat } from "./agent-room-state";
import { isRunningTask } from "./agent-tasks";
import { t } from "./i18n";
import { isUnknownMessageKind } from "./remote-content";
import { seenVisibleShare } from "./seen-on-screen";

export type { ActivityHistory } from "./agent-room-history";
type Data = RoomSceneData & {
  activityScope?: string;
  activityHistory?: ActivityHistory;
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

/** 用户可以停在执行过程里。只检查这条回复的正文或附件名，保留当前滚动位置。 */
export function useVisibleOutput(
  body: RefObject<HTMLElement | null>,
  messageId: string | undefined,
  onVisible: (id: string) => void,
) {
  useLayoutEffect(() => {
    const scroll = body.current;
    const reply = scroll?.querySelector<HTMLElement>("[data-office-reply]");
    if (!messageId || !scroll || !reply) return;
    let stopped = false;
    const check = () => {
      if (stopped || document.visibilityState !== "visible" || !reply.isConnected) return;
      const content = reply.getBoundingClientRect();
      const box = scroll.getBoundingClientRect();
      const height = Math.min(content.height, box.height, window.innerHeight);
      if (
        height <= 0 ||
        Math.min(content.right, box.right, window.innerWidth) <= Math.max(content.left, box.left, 0)
      )
        return;
      const shown =
        Math.min(content.bottom, box.bottom, window.innerHeight) -
        Math.max(content.top, box.top, 0);
      if (shown >= height * seenVisibleShare) {
        stop();
        onVisible(messageId);
      }
    };
    // 等布局和滚动锚定生效。拖动、缩放、Markdown 换行也可能改变正文是否可见。
    const frame = requestAnimationFrame(check);
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(check, { threshold: [0, seenVisibleShare, 1] });
    observer?.observe(reply);
    scroll.addEventListener("scroll", check);
    window.addEventListener("resize", check);
    document.addEventListener("visibilitychange", check);
    function stop() {
      stopped = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      scroll?.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
      document.removeEventListener("visibilitychange", check);
    }
    return stop;
  }, [body, messageId, onVisible]);
}

/** 完成结果与活跃座位分开，避免新任务复用同一个工位时覆盖还没看的上一条。 */
export function useRoomActivity(
  data: Data,
  index: Index,
  openAgentId: string | undefined,
  details: ReadonlyMap<string, Seat>,
  openResultId?: string,
  visibleOutputId?: string,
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
  const deliveries: { key: string; task: Invocation; agent: Seat["agent"]; replyId: string }[] = [];
  const missing = new Set<string>();
  const ready =
    !data.activityHistory || Boolean(data.activityHistory.ready && data.activityHistory.authToken);
  const running = new Set<string>();
  const members = new Map(
    data.participants
      .filter((p) => p.type === "agent" && !p.hidden && p.roomId === data.roomId)
      .map((p) => [p.id, p]),
  );
  for (const task of data.invocations.values()) {
    if (!ready) break;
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
        if (current.pending.has(key)) {
          pending.add(key);
          const prior = current.seen.get(key);
          if (prior) seen.set(key, prior);
        }
        continue;
      }
      pending.add(key);
      const output = index.outputs.get(agent.id);
      const seq = output?.seq ?? 0;
      const progress = progressAt(task, data.traces);
      const prior = current.seen.get(key);
      if (!prior || (opened?.task?.id === task.id && (!output || output.id === visibleOutputId))) {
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
    const replyId = task.replyMessageId;
    if (!replyId || !current.pending.has(key) || task.detailText?.key === "invocation.answered")
      continue;
    if (task.id !== openResultId && current.pending.has(readPrefix + replyId)) continue;
    deliveries.push({ key, task, agent, replyId });
    if (!index.byId.has(replyId)) missing.add(replyId);
  }

  const { records, ...restore } = useActivityHistory(
    data.activityHistory,
    scope,
    data.roomId,
    data.sessionId,
    data.isOwner,
    missing,
  );
  for (const { key, task, agent, replyId } of deliveries) {
    // 前后两次推送可能先到完成状态、再到回复。只认这一轮实际交付的消息。
    const output = index.byId.get(replyId) ?? records?.get(replyId);
    const live = current.seen.get(key);
    if (output === "gone" || (output === "missing" && !live)) continue;
    if (!output || output === "error" || output === "missing") {
      // 在场时终态可能先于回复到达，查询暂时 404 也要等同一条推送。
      // 刷新后的旧记录没有在办标记，可直接丢弃失效链接。
      if (live) seen.set(key, live);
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
    if (
      visibleOutputId === output.id &&
      openAgentId === agent.id &&
      details.get(agent.id)?.output?.id === output.id
    ) {
      pending.add(readPrefix + output.id);
      continue;
    }
    const viewing = task.id === openResultId;
    pending.add(key);
    if (viewing && visibleOutputId === output.id) pending.add(readPrefix + output.id);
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
    // 合批的另一条仍在执行时，已读原文也可能在这次快照之外。无需为此再读取一次正文。
    if (output ? !output.deletedAt && running.has(output.senderId) : running.size > 0)
      pending.add(key);
  }
  const completed = [...byReply.values()].sort((a, b) => b.output.seq - a.output.seq);
  const viewing = openResultId && completed.find((seat) => seat.task.id === openResultId);
  const viewedKey = viewing && viewing.output.id === visibleOutputId && attempt(viewing.task);

  useLayoutEffect(() => {
    // 进入房间的空壳渲染早于快照，不能在这里删掉上次的未读标识。
    if (!ready) return;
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
    if (!ready || state.scope !== scope) return;
    try {
      // 从已打开的结果直接跳原文时，工作室会整体卸载，收起回调不一定执行。
      const unread = [...state.pending].filter((key) => key !== viewedKey);
      if (unread.length) sessionStorage.setItem(state.scope, JSON.stringify(unread));
      else sessionStorage.removeItem(state.scope);
    } catch {
      // 存满不影响本窗口的提示。
    }
  }, [ready, scope, state.scope, state.pending, viewedKey]);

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
  return { completed, badges, acknowledge, ...restore };
}

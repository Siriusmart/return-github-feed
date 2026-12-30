import type { Invocation, Participant } from "@superhive/protocol";
import { attentionKind } from "./attention";
import { localized, t } from "./i18n";

export type ActivityState = "waiting" | "decide" | "running" | "cancelling" | "queued" | "thinking";

export type AgentActivityRow = {
  participant: Participant;
  state: ActivityState;
  /** 给人看的一句话：执行进展、等你回答… */
  label: string;
  /** 它正在处理的那次调用：点击跳到它的执行过程、提问或触发消息 */
  invocation?: Invocation;
};

/** 同一个 Agent 有多条进行中的调用时，最需要人看的排前面 */
const PRIORITY: Record<string, number> = {
  waiting_human: 0,
  decide: 1,
  running: 2,
  cancelling: 3,
  queued: 4,
};

const ORDER: Record<ActivityState, number> = {
  waiting: 0,
  decide: 1,
  running: 2,
  cancelling: 3,
  thinking: 4,
  queued: 5,
};

const STATE_TEXT: Record<Exclude<ActivityState, "running">, string> = localized(() => ({
  waiting: t("等你回答"),
  decide: t("等你决定"),
  cancelling: t("停止中"),
  queued: t("排队中"),
  thinking: t("正在思考"),
}));

/** 这条调用在底部算哪一档：中途中断等人决定的只在 decide 打开时算（按钮只给房主） */
function priorityOf(invocation: Invocation, decide: boolean): number | undefined {
  if (invocation.status in PRIORITY) return PRIORITY[invocation.status];
  if (decide && attentionKind(invocation) === "decide") return PRIORITY.decide;
  return undefined;
}

/**
 * 消息列表底部的「谁在干活」：当前会话每个有进行中调用（或显示忙碌）的 Agent 一个小胶囊，
 * 等你回答、等你决定的排最前。没有调用、只是显示忙碌的（例如旧版 Bridge）只在主对话且没有别的会话在办任务时
 * 才回退为「正在思考」，避免把别的子会话的忙碌漏成当前空闲子会话的灰色假胶囊。
 * decide：把中途中断、等人点「继续」的也列进来（只给房主，继续、忽略的按钮在房主那边）
 */
export function agentActivity(
  participants: readonly Participant[],
  invocations: Iterable<Invocation>,
  roomId: string,
  {
    decide = false,
    sessionId,
    roomInvocations,
  }: {
    decide?: boolean;
    sessionId?: string | undefined;
    roomInvocations?: Iterable<Invocation> | undefined;
  } = {},
): AgentActivityRow[] {
  const scopeFiltered = sessionId !== undefined || roomInvocations !== undefined;
  const byAgent = new Map<string, { invocation: Invocation; priority: number }>();
  const activeInOtherSession = new Set<string>();
  const scanOther = (source: Iterable<Invocation>) => {
    for (const invocation of source) {
      if (invocation.roomId !== roomId) continue;
      if (invocation.sessionId === sessionId) continue;
      if (priorityOf(invocation, decide) !== undefined) {
        activeInOtherSession.add(invocation.agentId);
      }
    }
  };
  if (roomInvocations) scanOther(roomInvocations);
  for (const invocation of invocations) {
    if (invocation.roomId !== roomId) continue;
    const priority = priorityOf(invocation, decide);
    if (priority === undefined) continue;
    if (scopeFiltered && invocation.sessionId !== sessionId) {
      activeInOtherSession.add(invocation.agentId);
      continue;
    }
    const current = byAgent.get(invocation.agentId);
    if (
      !current ||
      priority < current.priority ||
      (priority === current.priority && invocation.updatedAt > current.invocation.updatedAt)
    ) {
      byAgent.set(invocation.agentId, { invocation, priority });
    }
  }
  const rows: AgentActivityRow[] = [];
  for (const participant of participants) {
    if (participant.type !== "agent") continue;
    const invocation = byAgent.get(participant.id)?.invocation;
    // 离线 Agent 名下还没送达的排队任务：在等它上线（停掉的 Agent 会一直等），不算在干活，
    // 不然底部一直挂着「正在处理」。消息下的状态写着「等待上线」
    if (
      invocation?.status === "queued" &&
      !invocation.receivedAt &&
      participant.status === "offline"
    )
      continue;
    if (!invocation) {
      if (
        participant.status === "busy" &&
        sessionId === undefined &&
        !activeInOtherSession.has(participant.id)
      ) {
        rows.push({ participant, state: "thinking", label: STATE_TEXT.thinking });
      }
      continue;
    }
    const state: ActivityState =
      invocation.status === "waiting_human"
        ? "waiting"
        : invocation.status === "running"
          ? "running"
          : invocation.status === "cancelling"
            ? "cancelling"
            : invocation.status === "queued"
              ? "queued"
              : "decide";
    rows.push({
      participant,
      state,
      label: state === "running" ? invocation.progress?.trim() || t("执行中") : STATE_TEXT[state],
      invocation,
    });
  }
  return rows.sort(
    (a, b) =>
      ORDER[a.state] - ORDER[b.state] ||
      a.participant.username.localeCompare(b.participant.username),
  );
}

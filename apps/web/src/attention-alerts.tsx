import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, Invocation } from "@superhive/protocol";
import {
  attentionByRoom,
  attentionKind,
  attentionLabels,
  attentionTarget,
  attentionTransition,
  collectAttention,
  concernsMe,
  waitsForHuman,
  type AttentionItem,
  type AttentionKind,
  type AttentionTarget,
} from "./attention";
import { localized, t } from "./i18n";
import type { IncidentAttentionItem } from "./incidents-panel";
import "./styles/attention.css";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { Icon } from "./app-icons";
import {
  announceNotification,
  announceOpenRoom,
  announceToast,
  announceToastClose,
  desktopToastAvailable,
} from "./desktop-rooms-report";
import { pageLooking } from "./system-notify";
import { Pressable } from "./pressable";

/**
 * 「需要你处理」的提醒：跨房间、按调用状态提醒（不只是当前房间的新消息）。
 * - system：页面在前台时页面内提示，不在前台时弹系统通知（没授权就退回页面内提示）
 * - page：只在页面内提示。已经连着飞书/微信的，选这个可以避免手机和电脑重复提醒
 * - off：不提醒，侧栏标记照常显示
 */
export type AttentionDelivery = "system" | "page" | "off";

export const attentionDeliveryOptions = localized(
  (): Array<{ id: AttentionDelivery; label: string; description: string }> => [
    {
      id: "system",
      label: t("系统通知"),
      description: t("页面不在前台时弹系统通知，在前台时页面内提示"),
    },
    {
      id: "page",
      label: t("只在页面内"),
      description: t("不弹系统通知；已连飞书或微信时选这个，免得重复提醒"),
    },
    { id: "off", label: t("关闭"), description: t("不提醒，侧栏标记照常显示") },
  ],
);

export type AttentionPreferences = {
  delivery: AttentionDelivery;
  sound: boolean;
  agent?: string;
};

export type AttentionToast = {
  id: string;
  kind: AttentionKind;
  invocation: Invocation;
};

const unseenLimit = 30;
const unseenMaxAgeMs = 3 * 24 * 60 * 60 * 1000;
/**
 * 页面内提示不自己消失，只按条数封顶：最多留这么多条，同时只摆出几条。
 * 停下来等人的（见 waitsForHuman）不算在封顶里、也不会被后来的完成提醒顶掉，总是排在最前
 */
const toastLimit = 20;
const visibleToasts = 3;
/** 停下来等人的提醒里，越急的越靠前 */
const waitingOrder: Partial<Record<AttentionKind, number>> = {
  question: 0,
  approval: 1,
  decide: 2,
};

function unseenStorageKey(username: string): string {
  return `superhive.attention-unseen.${username.toLocaleLowerCase()}`;
}

function loadUnseen(username: string): Map<string, Invocation> {
  try {
    const raw = JSON.parse(localStorage.getItem(unseenStorageKey(username)) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return new Map();
    const cutoff = Date.now() - unseenMaxAgeMs;
    return new Map(
      (raw as Invocation[])
        .filter(
          (item) =>
            item &&
            typeof item.id === "string" &&
            typeof item.roomId === "string" &&
            Date.parse(item.finishedAt ?? item.updatedAt) > cutoff,
        )
        .slice(-unseenLimit)
        .map((item) => [item.id, item]),
    );
  } catch {
    return new Map();
  }
}

function saveUnseen(username: string, unseen: ReadonlyMap<string, Invocation>): void {
  try {
    localStorage.setItem(unseenStorageKey(username), JSON.stringify([...unseen.values()]));
  } catch {
    // 存不了只影响刷新后是否还记得「完成未看」
  }
}

/**
 * 一条提醒的键：调用 + 状态 + 第几次执行。同一条调用之后又停下来等人、重试后又失败或做完，键都不一样，照样提醒。
 * - 人手动关掉的「停下来等人」提醒按它记在这台设备上：刷新、重连后不再摆出来，和「完成未看」一样封顶
 * - 看过的完成类提醒（完成、失败、结果未知）按它记进已读状态，跟着人走，每台设备都收起同一条
 */
export function alertKey(kind: AttentionKind, invocation: Invocation): string {
  return `${invocation.id}:${kind}:${invocation.attempts}`;
}

function dismissedStorageKey(username: string): string {
  return `superhive.attention-dismissed.${username.toLocaleLowerCase()}`;
}

function loadDismissed(username: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(dismissedStorageKey(username)) ?? "[]") as unknown;
    return new Set(
      Array.isArray(raw)
        ? raw.filter((key): key is string => typeof key === "string").slice(-unseenLimit)
        : [],
    );
  } catch {
    return new Set();
  }
}

function saveDismissed(username: string, dismissed: ReadonlySet<string>): void {
  try {
    localStorage.setItem(
      dismissedStorageKey(username),
      JSON.stringify([...dismissed].slice(-unseenLimit)),
    );
  } catch {
    // 存不了只影响刷新后关掉的提醒会不会又出来
  }
}

/** 加一条提示：同一条调用只留最新的一条；超出上限时从最早的「完成」类收起，停下来等人的不收 */
function withToast(current: readonly AttentionToast[], toast: AttentionToast): AttentionToast[] {
  const next = [...current.filter((item) => item.invocation.id !== toast.invocation.id), toast];
  let drop = next.length - toastLimit;
  return drop > 0
    ? next.filter((item) => {
        if (drop <= 0 || waitsForHuman(item.kind)) return true;
        drop -= 1;
        return false;
      })
    : next;
}

// 和消息提示音分开：需要处理是两声上扬，完成是一声低音，听声音就能分清
let toneContext: AudioContext | undefined;
export function playAttentionTone(kind: AttentionKind): void {
  const AudioContextConstructor =
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextConstructor) return;
  try {
    toneContext ??= new AudioContextConstructor();
    const context = toneContext;
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    const notes = kind === "unseen" ? [523] : [660, 880];
    notes.forEach((frequency, index) => {
      const start = context.currentTime + index * 0.14;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.08, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.13);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.14);
      oscillator.addEventListener("ended", () => {
        oscillator.disconnect();
        gain.disconnect();
      });
    });
  } catch {
    // 页面还没收到过用户操作时，浏览器可能不让放声音
  }
}

export function attentionTitle(kind: AttentionKind, invocation: Invocation): string {
  switch (kind) {
    case "question":
      return t("{0} 在等你回答", { 0: invocation.agentName });
    case "approval":
      return t("{0} 的任务等你放行", { 0: invocation.agentName });
    case "decide":
      return t("{0} 的任务中途中断，等你决定是否继续", { 0: invocation.agentName });
    case "failed":
      return t("{0} 的任务失败了", { 0: invocation.agentName });
    case "unknown":
      return t("{0} 的任务结果未知", { 0: invocation.agentName });
    case "unseen":
      return t("{0} 做完了", { 0: invocation.agentName });
  }
}

function attentionBody(invocation: Invocation, roomName: string): string {
  const detail = invocation.detail ?? invocation.progress;
  return detail ? `# ${roomName} · ${detail}` : `# ${roomName}`;
}

function matchesAttentionAgent(invocation: Invocation, agent: string | undefined): boolean {
  return !agent || invocation.agentName.toLocaleLowerCase() === agent.toLocaleLowerCase();
}

/** 一条调用是什么时候做完的：「完成未看」按它排先后、和房间「标为已看」的时间比 */
function finishedTime(invocation: Invocation): string {
  return invocation.finishedAt ?? invocation.updatedAt;
}

/** 这条做完的在房间「标为已看」之前：哪台设备上点的都算看过 */
function clearedBefore(
  invocation: Invocation,
  clearedAt: Readonly<Record<string, string>> | undefined,
): boolean {
  const at = clearedAt?.[invocation.roomId];
  return Boolean(at && finishedTime(invocation) <= at);
}

/**
 * 对话流里要盯着看的一条：完成类提醒对应的结果。有回复的看回复那条消息，没有回复的看触发消息下面那条调用状态
 * （见 seen-on-screen.ts）
 */
export type SeenTarget = { key: string; invocationId: string; replyMessageId?: string };

export function useAttention({
  username,
  isOwner,
  currentRoomId,
  currentSessionId,
  activeInvocations,
  messages = [],
  preferences,
  roomName,
  onOpen,
  seen,
  onSeen,
  clearedAt,
  onClearRooms,
}: {
  username: string;
  isOwner: boolean;
  currentRoomId: string;
  currentSessionId?: string | undefined;
  /** 进行中和需要处理的调用（跨房间） */
  activeInvocations: ReadonlyMap<string, Invocation>;
  messages?: readonly ChatMessage[];
  preferences: AttentionPreferences;
  roomName: (roomId: string, sessionId?: string) => string;
  onOpen: (item: AttentionTarget) => void;
  /** 看过的完成类提醒（alertKey）：已读状态里的，含别的设备上看过的 */
  seen?: ReadonlySet<string>;
  /** 这台设备上看过了这些完成类提醒：记进已读状态，同步给这个人的其他设备 */
  onSeen?: (keys: string[]) => void;
  /** 各房间「标为已看」的时间（已读状态里的，含别的设备上点的）：这之前做完的都算看过 */
  clearedAt?: Readonly<Record<string, string>>;
  /** 这台设备上把这些房间标为已看（房间 → 时间）：记进已读状态，同步给这个人的其他设备 */
  onClearRooms?: (cleared: Record<string, string>) => void;
}) {
  const [unseen, setUnseen] = useState(() => loadUnseen(username));
  const [toasts, setToasts] = useState<AttentionToast[]>([]);
  const knownRef = useRef(new Map<string, Invocation>());
  const dismissedRef = useRef(new Set<string>());
  /** 这个页面弹出去的系统通知：提醒的状态过去了、人关了页面内那条，跟着收掉 */
  const notificationsRef = useRef(
    new Map<string, { kind: AttentionKind; notification: { close: () => void } }>(),
  );
  const latest = useRef({
    username,
    isOwner,
    currentRoomId,
    currentSessionId,
    preferences,
    roomName,
    onOpen,
    activeInvocations,
    messages,
    seen,
    onSeen,
    clearedAt,
    onClearRooms,
  });
  latest.current = {
    username,
    isOwner,
    currentRoomId,
    currentSessionId,
    preferences,
    roomName,
    onOpen,
    activeInvocations,
    messages,
    seen,
    onSeen,
    clearedAt,
    onClearRooms,
  };

  useEffect(() => setUnseen(loadUnseen(username)), [username]);
  useEffect(() => {
    if (username) saveUnseen(username, unseen);
  }, [unseen, username]);
  useEffect(() => {
    dismissedRef.current = loadDismissed(username);
  }, [username]);

  const rememberDismissed = useCallback((items: readonly AttentionToast[]) => {
    const keys = items
      .filter((toast) => waitsForHuman(toast.kind))
      .map((toast) => alertKey(toast.kind, toast.invocation));
    if (keys.length === 0) return;
    const next = new Set(dismissedRef.current);
    for (const key of keys) {
      next.delete(key);
      next.add(key);
    }
    dismissedRef.current = next;
    const { username } = latest.current;
    if (username) saveDismissed(username, next);
  }, []);

  /** 收掉这条调用弹出去的系统通知；给了 keep 时，它说要留的那类不收 */
  const closeNotification = useCallback(
    (invocationId: string, keep?: (kind: AttentionKind) => boolean) => {
      const entry = notificationsRef.current.get(invocationId);
      if (!entry || keep?.(entry.kind)) return;
      notificationsRef.current.delete(invocationId);
      try {
        entry.notification.close();
      } catch {
        // 通知已经被系统收走了
      }
    },
    [],
  );

  const selectedAgent = preferences.agent;
  /** 弹提示、系统通知：只提醒和我有关的（concernsMe），再按本机选的 Agent 筛 */
  const includes = useCallback(
    (invocation: Invocation, kind: AttentionKind) =>
      concernsMe(invocation, { username, isOwner }, kind) &&
      matchesAttentionAgent(invocation, selectedAgent),
    [username, isOwner, selectedAgent],
  );
  /**
   * 侧栏「需要你处理」、房间行上的数字、标签页角标：房主管整个 Hive，照旧列出所有待处理的
   * （成员、访客的任务，子任务失败），和「Agent 任务」弹窗同一个口径；
   * 访客和成员只列和自己有关的（concernsMe），别人的待答事项留在「进展」「Agent 任务」里看。
   * 选了 Agent 时两种身份都再按它筛（见下面的 items）
   */
  const lists = useCallback(
    (invocation: Invocation, kind: AttentionKind) =>
      isOwner || concernsMe(invocation, { username, isOwner }, kind),
    [username, isOwner],
  );
  useEffect(() => {
    for (const [id, { kind }] of notificationsRef.current) {
      const invocation = knownRef.current.get(id);
      if (invocation && !includes(invocation, kind)) closeNotification(id);
    }
  }, [includes, closeNotification]);

  /** 看过结果时一起收起页面提示、「完成未看」记录和系统通知。等人处理的提醒继续保留。 */
  const forgetSeen = useCallback(
    (keys: ReadonlySet<string>) => {
      if (keys.size === 0) return;
      const seenToast = (toast: AttentionToast) =>
        !waitsForHuman(toast.kind) && keys.has(alertKey(toast.kind, toast.invocation));
      setToasts((current) =>
        current.some(seenToast) ? current.filter((toast) => !seenToast(toast)) : current,
      );
      setUnseen((current) =>
        [...current.values()].some((item) => keys.has(alertKey("unseen", item)))
          ? new Map([...current].filter(([, item]) => !keys.has(alertKey("unseen", item))))
          : current,
      );
      for (const [id, { kind }] of notificationsRef.current) {
        const invocation = knownRef.current.get(id);
        if (invocation && !waitsForHuman(kind) && keys.has(alertKey(kind, invocation)))
          closeNotification(id);
      }
    },
    [closeNotification],
  );

  /** 这台设备上看过了：收起，再记进已读状态，别的设备收起同一条 */
  const markSeen = useCallback(
    (keys: readonly string[]) => {
      if (keys.length === 0) return;
      forgetSeen(new Set(keys));
      latest.current.onSeen?.([...keys]);
    },
    [forgetSeen],
  );

  // 已读状态里看过的（这台设备记的、别的设备推来的、重连对齐时读回来的）：按条收起。
  // 键带着状态和第几次执行，重试后又失败、又做完的是新的键，不会被以前看过的收掉
  useEffect(() => {
    if (seen) forgetSeen(seen);
  }, [seen, forgetSeen]);

  /** 房间或子话题被删了：只收起对应的「完成未看」和提示（等人的留给快照核对） */
  const markRoomsSeen = useCallback(
    (roomIds: readonly string[], sessionIds?: ReadonlySet<string>) => {
      if (!roomIds.length && !sessionIds?.size) return;
      const rooms = new Set(roomIds);
      const removed = (item: Invocation) =>
        rooms.has(item.roomId) || !!(item.sessionId && sessionIds?.has(item.sessionId));
      setUnseen((current) =>
        [...current.values()].some(removed)
          ? new Map([...current].filter(([, item]) => !removed(item)))
          : current,
      );
      const hide = (toast: AttentionToast) =>
        removed(toast.invocation) && !waitsForHuman(toast.kind);
      setToasts((current) =>
        current.some(hide) ? current.filter((toast) => !hide(toast)) : current,
      );
      for (const [id, invocation] of knownRef.current) {
        if (!removed(invocation)) continue;
        closeNotification(id);
        knownRef.current.delete(id);
      }
    },
    [closeNotification],
  );

  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;
  const unseenRef = useRef(unseen);
  unseenRef.current = unseen;

  // 房间「标为已看」（这台设备点的、别的设备推来的）：那个房间在这之前做完的「完成未看」和同一条的完成提示一起收起，
  // 别的设备上点的时候不知道这台记着的哪几条也一样。失败、结果未知不算做完，照旧留着等人处理
  useEffect(() => {
    if (!clearedAt) return;
    const keys = new Set<string>();
    for (const invocation of unseenRef.current.values()) {
      if (clearedBefore(invocation, clearedAt)) keys.add(alertKey("unseen", invocation));
    }
    for (const toast of toastsRef.current) {
      if (toast.kind === "unseen" && clearedBefore(toast.invocation, clearedAt))
        keys.add(alertKey("unseen", toast.invocation));
    }
    forgetSeen(keys);
  }, [clearedAt, forgetSeen]);

  /**
   * 房间右键「标为已看」、分组「全部标为已看」：这些房间的「完成未看」一次收起，按条记进已读状态，
   * 再记下标为已看的时间，别的设备上记着、这台不知道的那几条也一起收起。
   * 时间取现在和这个房间最后一条做完的里较晚的：这台设备时钟慢了也盖得住它看到的那些
   */
  const clearRooms = useCallback(
    (roomIds: readonly string[]) => {
      if (roomIds.length === 0) return;
      const rooms = new Set(roomIds);
      const now = new Date().toISOString();
      const cleared: Record<string, string> = Object.fromEntries(
        roomIds.map((roomId) => [roomId, now]),
      );
      const keys: string[] = [];
      for (const invocation of unseenRef.current.values()) {
        if (!rooms.has(invocation.roomId)) continue;
        keys.push(alertKey("unseen", invocation));
        const at = finishedTime(invocation);
        if (at > cleared[invocation.roomId]!) cleared[invocation.roomId] = at;
      }
      markSeen(keys);
      latest.current.onClearRooms?.(cleared);
    },
    [markSeen],
  );

  /** 这些提示收起时一起算看过的：完成类的提示，加上同一条调用的「完成未看」 */
  const seenKeysOf = useCallback((items: readonly AttentionToast[]) => {
    const keys = new Set<string>();
    for (const toast of items) {
      if (waitsForHuman(toast.kind)) continue;
      keys.add(alertKey(toast.kind, toast.invocation));
      const pending = unseenRef.current.get(toast.invocation.id);
      if (pending) keys.add(alertKey("unseen", pending));
    }
    return [...keys];
  }, []);

  /**
   * 人点 ×：停下来等人的记下来，刷新后不再出来；完成类的算看过了，「完成未看」一起收起、同步给别的设备；
   * 系统通知里那条一起收掉
   */
  const dismissToast = useCallback(
    (id: string) => {
      const toast = toastsRef.current.find((item) => item.id === id);
      if (toast) {
        rememberDismissed([toast]);
        closeNotification(toast.invocation.id);
        markSeen(seenKeysOf([toast]));
      }
      setToasts((current) => current.filter((item) => item.id !== id));
    },
    [closeNotification, markSeen, rememberDismissed, seenKeysOf],
  );

  const dismissAllToasts = useCallback(() => {
    const shown = toastsRef.current.filter((toast) => includes(toast.invocation, toast.kind));
    rememberDismissed(shown);
    for (const toast of shown) closeNotification(toast.invocation.id);
    markSeen(seenKeysOf(shown));
    setToasts((current) => current.filter((toast) => !includes(toast.invocation, toast.kind)));
  }, [closeNotification, includes, markSeen, rememberDismissed, seenKeysOf]);

  // 点开只是跳过去看：只有这一条完成类的提示和「完成未看」算看过了，同一个房间别的照旧留着，
  // 等人在对话流里真看到它们的结果（见 seenTargets）；停下来等人的看过不算处理，留着
  const open = useCallback(
    (invocation: Invocation) => {
      const keys = seenKeysOf(
        toastsRef.current.filter((toast) => toast.invocation.id === invocation.id),
      );
      const pending = unseenRef.current.get(invocation.id);
      markSeen(pending ? [...new Set([...keys, alertKey("unseen", pending)])] : keys);
      const current =
        latest.current.activeInvocations.get(invocation.id) ??
        knownRef.current.get(invocation.id) ??
        invocation;
      latest.current.onOpen(attentionTarget(current, latest.current.messages));
    },
    [markSeen, seenKeysOf],
  );

  /**
   * 提醒一条：restore 是刷新、重连后把还停着等人的重新摆出来，只放页面内提示，不响、不再弹系统通知。
   * 停下来等人的人手动关过就不再提醒
   */
  const alert = useCallback(
    (kind: AttentionKind, invocation: Invocation, options: { restore?: boolean } = {}) => {
      const { preferences, currentRoomId, roomName } = latest.current;
      if (preferences.delivery === "off") return;
      const waiting = waitsForHuman(kind);
      if (waiting && dismissedRef.current.has(alertKey(kind, invocation))) return;
      const toast = { id: `${invocation.id}:${kind}:${invocation.updatedAt}`, kind, invocation };
      const matchesAgent = matchesAttentionAgent(invocation, preferences.agent);
      // 其他 Agent 的待答事项保留在内存，切回时可见，但当前不响、不发系统通知。
      if (!matchesAgent && !waiting) return;
      if (options.restore || !matchesAgent) {
        // 断线期间同一条任务可能重试后又停下，关闭提醒要记在新一轮上。
        setToasts((current) =>
          current.some(
            (item) =>
              item.invocation.id === invocation.id &&
              item.kind === kind &&
              item.invocation.attempts >= invocation.attempts,
          )
            ? current
            : withToast(current, toast),
        );
        return;
      }
      // 页面可见、窗口也有焦点才算人在看（Mac 上窗口露出一角也算可见，那时人多半在看别的）
      const looking = pageLooking();
      // 正看着这个房间：完成、失败在状态行上就能看到，不再另外打扰；
      // 停下来等人的照样提醒（提问卡片可能在上面，人没看到），但不响，提示音照旧只在别的房间时响
      const here =
        looking &&
        invocation.roomId === currentRoomId &&
        invocation.sessionId === latest.current.currentSessionId;
      if (here && !waiting) return;
      if (preferences.sound && !here) playAttentionTone(kind);
      const title = attentionTitle(kind, invocation);
      const body = attentionBody(invocation, roomName(invocation.roomId, invocation.sessionId));
      // 开在客户端「别人的服务器」里：页面自己弹不了（局域网 http），请客户端替它弹，标题前客户端加服务器名；
      // 人正看着那个房间时客户端不弹。点了通知客户端自己打开这个房间
      if (!looking && preferences.delivery === "system" && desktopToastAvailable()) {
        const tag = `attention-${invocation.id}`;
        if (announceToast({ roomId: invocation.roomId, title, body, tag, waiting })) {
          notificationsRef.current.set(invocation.id, {
            kind,
            notification: { close: () => announceToastClose(invocation.roomId, tag) },
          });
          // 完成类有系统通知就够了；停下来等人的页面里也留一条，人回到页面时还在
          if (!waiting) return;
        }
      } else if (
        !looking &&
        preferences.delivery === "system" &&
        "Notification" in window &&
        Notification.permission === "granted"
      ) {
        try {
          // 每条任务一个 tag：不同任务的通知不会互相顶掉，同一任务的新状态替换旧的。
          // 停下来等人的一直留在通知中心，直到点开、关掉或状态过去了由这里收掉
          const notification = new Notification(title, {
            body,
            tag: `superhive-attention-${invocation.id}`,
            ...(waiting ? { requireInteraction: true } : {}),
          });
          notificationsRef.current.set(invocation.id, { kind, notification });
          notification.onclick = () => {
            window.focus();
            // 开在桌面端「别人的服务器」窗口里时，让主进程打开这个房间、把窗口提到前面（页面里的 focus 抢不到别的窗口的焦点）
            announceOpenRoom(invocation.roomId);
            open(invocation);
            notification.close();
          };
          // 先告诉主进程一声这条通知弹过了：之后点它打开这个房间才肯把窗口提到前面
          announceNotification(invocation.roomId);
          notification.onclose = () => {
            if (notificationsRef.current.get(invocation.id)?.notification === notification)
              notificationsRef.current.delete(invocation.id);
          };
          // 完成类有系统通知就够了；停下来等人的页面里也留一条，人回到页面时还在
          if (!waiting) return;
        } catch {
          // 系统通知不可用时退回页面内提示
        }
      }
      setToasts((current) => withToast(current, toast));
    },
    [open],
  );

  /**
   * 快照：记下当前状态，完成、失败这些不提醒（不知道是不是刚发生的）。
   * 停下来等人的不一样：刷新、换设备、重连后，还在等、和我有关、人没手动关过的提醒重新摆出来；
   * 已经不在等了的收起。手动关过的记录里，已经不在等的顺手清掉
   */
  const seed = useCallback(
    (invocations: Iterable<Invocation>) => {
      const { username, isOwner } = latest.current;
      const snapshot = new Map<string, Invocation>();
      const waiting = new Map<string, { kind: AttentionKind; invocation: Invocation }>();
      for (const invocation of invocations) {
        knownRef.current.set(invocation.id, invocation);
        snapshot.set(invocation.id, invocation);
        const kind = attentionKind(invocation);
        if (waitsForHuman(kind)) waiting.set(invocation.id, { kind: kind!, invocation });
      }
      // 快照里已经不在等了（答完、放行了，这台设备断线时错过了那条推送）：收起。
      // 快照比提示还旧（拉取途中刚推来新状态）的不动，下一次快照再核对
      const over = (kind: AttentionKind, shown: Invocation) => {
        if (!waitsForHuman(kind)) return false;
        const now = snapshot.get(shown.id);
        if (!now) return true;
        return attentionKind(now) !== kind && now.updatedAt >= shown.updatedAt;
      };
      setToasts((current) =>
        current.some((toast) => over(toast.kind, toast.invocation))
          ? current.filter((toast) => !over(toast.kind, toast.invocation))
          : current,
      );
      for (const [id, entry] of notificationsRef.current) {
        const shown = toastsRef.current.find((toast) => toast.invocation.id === id)?.invocation;
        if (!shown || over(entry.kind, shown))
          closeNotification(id, (kind) => !waitsForHuman(kind));
      }
      const live = new Set(
        [...waiting.values()].map(({ kind, invocation }) => alertKey(kind, invocation)),
      );
      if ([...dismissedRef.current].some((key) => !live.has(key))) {
        dismissedRef.current = new Set([...dismissedRef.current].filter((key) => live.has(key)));
        if (username) saveDismissed(username, dismissedRef.current);
      }
      for (const { kind, invocation } of waiting.values()) {
        if (concernsMe(invocation, { username, isOwner }, kind))
          alert(kind, invocation, { restore: true });
      }
    },
    [alert, closeNotification],
  );

  /** 收到一条调用的新状态：新进入需要处理或刚做完、而且和我有关时提醒 */
  const observe = useCallback(
    (invocation: Invocation) => {
      const previous = knownRef.current.get(invocation.id);
      knownRef.current.set(invocation.id, invocation);
      const { username, isOwner, currentRoomId } = latest.current;
      if (invocation.status !== "completed") {
        setUnseen((current) => {
          if (!current.has(invocation.id)) return current;
          const next = new Map(current);
          next.delete(invocation.id);
          return next;
        });
      }
      // 提示说的状态已经过去了（等回答的答了、被拦的放行了、失败后被重试或被忽略）：收起那条提示和系统通知
      const now = attentionKind(invocation);
      const stale = (kind: AttentionKind) =>
        kind === "unseen" ? invocation.status !== "completed" : kind !== now;
      setToasts((current) =>
        current.some((toast) => toast.invocation.id === invocation.id && stale(toast.kind))
          ? current.filter((toast) => toast.invocation.id !== invocation.id || !stale(toast.kind))
          : current,
      );
      closeNotification(invocation.id, (kind) => !stale(kind));
      let kind = attentionTransition(previous, invocation);
      // 人回答了提问：这一轮标成完成，活在回答唤醒的新一轮里接着做，不是「做完了」
      if (kind === "unseen" && invocation.detailText?.key === "invocation.answered")
        kind = undefined;
      if (!kind || !concernsMe(invocation, { username, isOwner }, kind)) return;
      // 别的设备上已经看过这一条（推送先到了），或者它在房间「标为已看」之前就做完了：不再提醒
      if (!waitsForHuman(kind) && latest.current.seen?.has(alertKey(kind, invocation))) return;
      if (kind === "unseen" && clearedBefore(invocation, latest.current.clearedAt)) return;
      if (kind === "unseen") {
        if (
          pageLooking() &&
          invocation.roomId === currentRoomId &&
          invocation.sessionId === latest.current.currentSessionId
        )
          return;
        setUnseen((current) => {
          const next = new Map(current);
          next.set(invocation.id, invocation);
          while (next.size > unseenLimit) next.delete(next.keys().next().value!);
          return next;
        });
      }
      alert(kind, invocation);
    },
    [alert, closeNotification],
  );

  /** 按身份该列给我的，还没按本机选的 Agent 筛 */
  const scoped = useMemo(
    () => collectAttention(activeInvocations.values(), unseen.values(), messages, lists),
    [activeInvocations, unseen, messages, lists],
  );
  const items = useMemo(
    () =>
      selectedAgent
        ? scoped.filter((item) => matchesAttentionAgent(item.invocation, selectedAgent))
        : scoped,
    [scoped, selectedAgent],
  );
  const byRoom = useMemo(
    () => attentionByRoom(items.filter((item) => item.kind !== "unseen")),
    [items],
  );
  /** 「标为已看」菜单和标签页图标使用筛选后的完成未看数量。 */
  const unseenByRoom = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { kind, roomId } of items) {
      if (kind === "unseen") counts.set(roomId, (counts.get(roomId) ?? 0) + 1);
    }
    return counts;
  }, [items]);
  const visibleToasts = useMemo(
    () => toasts.filter((toast) => includes(toast.invocation, toast.kind)),
    [toasts, includes],
  );
  /**
   * 当前房间里还没看过的完成类提醒：对话流盯着它们的结果，露出大半、页面在前台、停够时间才算看过
   * （见 seen-on-screen.ts）。只切到这个房间、一闪而过的都不算
   */
  const seenTargets = useMemo(() => {
    const targets = new Map<string, SeenTarget>();
    const add = (kind: AttentionKind, invocation: Invocation) => {
      if (
        invocation.roomId !== currentRoomId ||
        invocation.sessionId !== currentSessionId ||
        waitsForHuman(kind)
      )
        return;
      const key = alertKey(kind, invocation);
      targets.set(key, {
        key,
        invocationId: invocation.id,
        ...(invocation.replyMessageId ? { replyMessageId: invocation.replyMessageId } : {}),
      });
    };
    for (const toast of toasts) add(toast.kind, toast.invocation);
    for (const invocation of unseen.values()) add("unseen", invocation);
    return [...targets.values()];
  }, [toasts, unseen, currentRoomId, currentSessionId]);

  return {
    items,
    /** 本机选了 Agent 时被筛掉的条数（别的 Agent 的）：侧栏标题上的筛选标记据此说明还有多少没列出 */
    filteredOut: scoped.length - items.length,
    byRoom,
    unseenByRoom,
    clearRooms,
    markRoomsSeen,
    observe,
    seed,
    open,
    toasts: visibleToasts,
    dismissToast,
    dismissAllToasts,
    seenTargets,
    /** 对话流里看到了这些结果：收起对应的提示和「完成未看」，同步给别的设备 */
    markSeenOnScreen: markSeen,
  };
}

const toastIcons: Record<AttentionKind, string> = {
  question: "?",
  approval: "!",
  decide: "↻",
  failed: "×",
  unknown: "?",
  unseen: "✓",
};

/**
 * 页面内悬浮提示，点整条提示跳到对应任务。不会自己消失——不点就一直留着。
 * 完成、失败这类点开这一条、点 ×、点「全部关闭」，或在对话流里真看到了它的结果（停够时间）时收起，
 * 只是切到那个房间不算；停下来等人的（等你回答、放行、决定）
 * 只有答完（状态变了）或人点 ×、「全部关闭」才收起。同时摆三条：停下来等人的排最前、不会被顶掉，
 * 剩下的位置给最新的完成类，其余折成「还有 n 条」
 */
export function AttentionToasts({
  toasts,
  roomName,
  onOpen,
  onDismiss,
  onDismissAll,
}: {
  toasts: readonly AttentionToast[];
  roomName: (roomId: string, sessionId?: string) => string;
  onOpen: (invocation: Invocation) => void;
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
}) {
  const waiting = toasts
    .filter((toast) => waitsForHuman(toast.kind))
    .sort((a, b) => (waitingOrder[a.kind] ?? 0) - (waitingOrder[b.kind] ?? 0));
  const rest = toasts.filter((toast) => !waitsForHuman(toast.kind));
  const shownWaiting = waiting.slice(0, visibleToasts);
  const room = visibleToasts - shownWaiting.length;
  const shown = [...shownWaiting, ...(room > 0 ? rest.slice(-room) : [])];
  const hidden = toasts.length - shown.length;
  return (
    <div className="attention-toasts" role="region" aria-label={t("任务提醒")} aria-live="polite">
      {toasts.length > 1 && (
        <div className="attention-toasts-bar">
          <span>{hidden > 0 ? t("还有 {0} 条", { 0: hidden }) : ""}</span>
          <Button size="sm" onClick={onDismissAll}>
            {t("全部关闭")}
          </Button>
        </div>
      )}
      <div className="attention-toast-list">
        {shown.map((toast) => (
          <AttentionToastItem
            key={toast.id}
            toast={toast}
            roomName={roomName}
            onOpen={onOpen}
            onDismiss={onDismiss}
          />
        ))}
      </div>
    </div>
  );
}

function AttentionToastItem({
  toast,
  roomName,
  onOpen,
  onDismiss,
}: {
  toast: AttentionToast;
  roomName: (roomId: string, sessionId?: string) => string;
  onOpen: (invocation: Invocation) => void;
  onDismiss: (id: string) => void;
}) {
  const { kind, invocation } = toast;
  const title = attentionTitle(kind, invocation);
  const body = attentionBody(invocation, roomName(invocation.roomId, invocation.sessionId));
  const shortLabel =
    kind === "question" ? t("等回答") : kind === "approval" ? t("等放行") : undefined;
  return (
    <div className={`attention-toast ${kind}`} role="status">
      {/* 整条提示都能点：跳到对应任务；只有右边的 × 是关闭 */}
      <Tooltip content={t("跳到这条任务")}>
        <Pressable
          className="attention-toast-open"
          aria-label={shortLabel ? `${title} ${body}` : undefined}
          onClick={() => onOpen(invocation)}
        >
          <span className="attention-toast-icon" aria-hidden="true">
            {toastIcons[kind]}
          </span>
          <span className="attention-toast-text">
            <strong>
              {kind === "decide" ? (
                <>
                  <bdi>{invocation.agentName}</bdi> {attentionLabels.decide}
                </>
              ) : (
                title
              )}
            </strong>
            {shortLabel && (
              <strong className="attention-toast-short" aria-hidden="true">
                <bdi>{invocation.agentName}</bdi> {shortLabel}
              </strong>
            )}
            <span>{body}</span>
          </span>
        </Pressable>
      </Tooltip>
      <IconButton
        size="sm"
        className="attention-toast-close"
        label={t("关闭提醒")}
        onClick={() => onDismiss(toast.id)}
      >
        <Icon name="close" size={14} />
      </IconButton>
    </div>
  );
}

/** 本机在设置里选了只看某个 Agent：侧栏标题上标出来，免得房间上的数字和「Agent 任务」对不上、以为漏了 */
export type AttentionGroupFilter = {
  agent: string;
  /** 被筛掉的条数：别的 Agent 的任务；分组开着时再加上别的 Agent 的规则提议和故障单 */
  hidden: number;
  /** 其中故障单几张：故障单是 Hive 自己出的错，不属于哪个 Agent，筛选时整个藏起来 */
  hiddenIncidents: number;
  /** 清除筛选，回到「全部 Agent」 */
  onClear: () => void;
};

/**
 * 侧栏「需要处理」分组：按最急的排在前面，手动拖好的房间顺序不受影响。
 * 本机房主还会看到升级给人的故障单和待批准的规则提议，排在任务后面。
 * 选了只看某个 Agent 时，标题行带上「只看 xx ×」：点了清除筛选；别的都被筛掉时也留着标题，写明筛选开着
 */
export function AttentionRoomGroup({
  items,
  incidents = [],
  filter,
  roomName,
  onOpen,
  onOpenIncident,
}: {
  items: readonly AttentionItem[];
  incidents?: readonly IncidentAttentionItem[];
  filter?: AttentionGroupFilter | undefined;
  roomName: (roomId: string, sessionId?: string) => string;
  onOpen: (invocation: Invocation) => void;
  onOpenIncident?: (item: IncidentAttentionItem) => void;
}) {
  const total = items.length + incidents.length;
  if (total === 0 && !filter?.hidden) return null;
  const shown = items.slice(0, 5);
  const shownIncidents = incidents.slice(0, Math.max(0, 5 - shown.length));
  return (
    <section className="attention-group" aria-label={t("需要你处理")}>
      <div className="attention-group-heading">
        <span>{t("需要你处理")}</span>
        {filter && <AttentionFilterChip filter={filter} />}
        <span className="panel-meta">{total}</span>
      </div>
      <ul>
        {shown.map((item) => (
          <li key={item.invocation.id}>
            <Tooltip content={attentionTitle(item.kind, item.invocation)}>
              <Pressable
                className={`attention-row ${item.kind}`}
                onClick={() => onOpen(item.invocation)}
              >
                <span className="attention-kind">{attentionLabels[item.kind]}</span>
                <span className="attention-row-text">
                  {item.invocation.agentName} · # {roomName(item.roomId, item.invocation.sessionId)}
                </span>
              </Pressable>
            </Tooltip>
          </li>
        ))}
        {shownIncidents.map((item) => (
          <li key={item.id}>
            <Tooltip content={item.title}>
              <Pressable
                className={`attention-row ${item.kind === "incident" ? "escalated-incident" : "rule-proposal"}`}
                onClick={() => onOpenIncident?.(item)}
              >
                <span className="attention-kind">
                  {item.kind === "incident" ? t("故障单") : t("规则提议")}
                </span>
                <span className="attention-row-text">{item.title}</span>
              </Pressable>
            </Tooltip>
          </li>
        ))}
      </ul>
      {total > shown.length + shownIncidents.length && (
        <p className="attention-more">
          {t("还有 {0} 条", { 0: total - shown.length - shownIncidents.length })}
        </p>
      )}
    </section>
  );
}

/** 「只看 xx ×」：分组开着时在它的标题行，没开时在「房间列表」的标题行（见 room-sidebar） */
export function AttentionFilterChip({ filter }: { filter: AttentionGroupFilter }) {
  const { agent, hidden, hiddenIncidents } = filter;
  const hint =
    hidden === 0
      ? t("点了看全部 Agent")
      : hiddenIncidents > 0
        ? t("另有 {0} 条不是 {1} 的，含 {2} 张故障单；点了看全部 Agent", {
            0: hidden,
            1: agent,
            2: hiddenIncidents,
          })
        : t("另有 {0} 条不是 {1} 的；点了看全部 Agent", { 0: hidden, 1: agent });
  return (
    <Tooltip content={hint}>
      <Button size="sm" className="attention-filter" onClick={filter.onClear}>
        <span className="attention-filter-name">{t("只看 {0}", { 0: agent })}</span>
        <Icon name="close" size={12} />
      </Button>
    </Tooltip>
  );
}

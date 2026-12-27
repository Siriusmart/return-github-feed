import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { resolveAgentAvatar, type AgentAvatar, type Invocation } from "@superhive/protocol";
import { t } from "./i18n";
import { ProviderLogo, providerLogoName, type ProviderLogoName } from "./provider-logos";
import { Tooltip } from "./tooltip";

/** 多个不同 Agent 图标在同一个房间环内轮播的间隔（毫秒） */
export const RUNNING_ICON_CAROUSEL_MS = 2_500;

/** 正在运行的单个任务对应的 Agent 展示信息：name 用于悬停名单，logo 为空时显示极简兜底标识，startedAt / id 用于跨房间聚合后的稳定排序 */
export type RunningAgentItem = {
  name: string;
  logo?: ProviderLogoName;
  startedAt?: string;
  id?: string;
};

/**
 * 按任务开始先后与调用 ID 稳定排序；用于折叠分组跨房间汇总，
 * 避免仅因房间收到普通消息重排活跃顺序就改变组头图标与名单顺序。
 * 未提供 startedAt / id（如精简测试替身）时保持原顺序。
 */
export function sortRunningAgents(agents: readonly RunningAgentItem[]): RunningAgentItem[] {
  if (agents.length <= 1 || !agents.some((agent) => agent.startedAt || agent.id)) {
    return [...agents];
  }
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => {
      const aHasKey = Boolean(a.agent.startedAt || a.agent.id);
      const bHasKey = Boolean(b.agent.startedAt || b.agent.id);
      if (aHasKey !== bHasKey) return aHasKey ? -1 : 1;
      if (aHasKey && bHasKey) {
        const byTime = (a.agent.startedAt ?? "").localeCompare(b.agent.startedAt ?? "");
        if (byTime !== 0) return byTime;
        const byId = (a.agent.id ?? "").localeCompare(b.agent.id ?? "");
        if (byId !== 0) return byId;
      }
      return a.index - b.index;
    })
    .map(({ agent }) => agent);
}

/** 去重后的图标轮播项：同一图标的多个 Agent 合并为一项，不做无意义切换 */
export type RunningIconSlot = {
  key: string;
  logo?: ProviderLogoName;
};

type LocalAgentAppearance = {
  avatar?: string | null;
  model?: string | null;
  provider?: string;
};

/**
 * 为正在运行的调用解析品牌图标：
 * 1. 当前打开房间优先取成员快照（实时随 presence.changed 刷新）；
 * 2. 跨房间优先取服务端随调用下发的 agentAvatar / agentProvider（涵盖自定义头像、自动模型厂商与非本机 Agent）；
 * 3. 老版本服务端未下发时，退回当前房间成员表或本机 Agent 列表兜底。
 */
export function resolveRunningAgentLogo(
  invocation: Pick<Invocation, "roomId" | "agentName" | "agentAvatar" | "agentProvider">,
  options: {
    currentRoomId?: string;
    currentRoomAvatars?: ReadonlyMap<string, string | undefined>;
    localAgents?: ReadonlyMap<string, LocalAgentAppearance>;
  },
): ProviderLogoName | undefined {
  const key = invocation.agentName.toLocaleLowerCase();
  if (invocation.roomId === options.currentRoomId) {
    const currentLogo = providerLogoName(options.currentRoomAvatars?.get(key));
    if (currentLogo) return currentLogo;
  }
  const serverLogo =
    providerLogoName(invocation.agentAvatar) ?? providerLogoName(invocation.agentProvider);
  if (serverLogo) return serverLogo;
  const fallbackRoomLogo = providerLogoName(options.currentRoomAvatars?.get(key));
  if (fallbackRoomLogo) return fallbackRoomLogo;
  const local = options.localAgents?.get(key);
  if (local) {
    return (
      providerLogoName(
        resolveAgentAvatar({
          avatar: (local.avatar ?? null) as AgentAvatar | null,
          model: local.model,
          provider: local.provider,
        }),
      ) ?? providerLogoName(local.provider)
    );
  }
  return undefined;
}

/** 按图标去重并保持首次出现顺序；同图标的多个 Agent（如 rd-agy、rd-agy2）只留一项，不轮播 */
export function runningIconSlots(agents: readonly RunningAgentItem[]): RunningIconSlot[] {
  const seen = new Set<string>();
  const slots: RunningIconSlot[] = [];
  for (const agent of agents) {
    const key = agent.logo ?? "fallback";
    if (seen.has(key)) continue;
    seen.add(key);
    slots.push(agent.logo ? { key, logo: agent.logo } : { key });
  }
  return slots;
}

/** 悬停提示与折叠组读屏说明：单任务写「xxx 正在运行」，多任务列出运行名单 */
export function runningTasksLabel(count: number, agents?: readonly RunningAgentItem[]): string {
  const names = agents
    ? [...new Set(agents.map((agent) => agent.name.trim()).filter(Boolean))]
    : [];
  if (names.length === 0) return t("{0} 个任务进行中", { 0: count });
  if (count === 1) return t("{0} 正在运行", { 0: names[0]! });
  if (names.length <= 3) {
    return t("{0} 个任务进行中：{1}", { 0: count, 1: names.join(t("、")) });
  }
  return t("{0} 个任务进行中：{1} 等 {2} 个 Agent", {
    0: count,
    1: names.slice(0, 2).join(t("、")),
    2: names.length,
  });
}

function readReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  if (typeof window !== "undefined") {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }
  return false;
}

function useCarouselState(slotCount: number, paused: boolean) {
  const [index, setIndex] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const [visible, setVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  // 仅当存在多个不同图标需要轮播时才监听减少动态效果与页面可见性，单图标零监听、零定时器
  useEffect(() => {
    if (slotCount <= 1) {
      setIndex(0);
      return;
    }
    const updateMotion = () => setReducedMotion(readReducedMotion());
    const updateVisibility = () => setVisible(document.visibilityState !== "hidden");
    updateMotion();
    updateVisibility();
    const observer =
      typeof MutationObserver !== "undefined" ? new MutationObserver(updateMotion) : undefined;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduce-motion"],
    });
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    media?.addEventListener?.("change", updateMotion);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change", updateMotion);
      document.removeEventListener("visibilitychange", updateVisibility);
    };
  }, [slotCount]);

  useEffect(() => {
    if (slotCount <= 1 || paused || reducedMotion || !visible) return;
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % slotCount);
    }, RUNNING_ICON_CAROUSEL_MS);
    return () => window.clearInterval(timer);
  }, [slotCount, paused, reducedMotion, visible]);

  return {
    activeIndex: slotCount <= 1 || reducedMotion ? 0 : index % slotCount,
    reducedMotion,
  };
}

/** 认不出运行时/厂商时的极简矢量标识，避免极小字号在各浏览器最小字号设置下被放大裁切 */
function RunningFallbackGlyph() {
  return (
    <svg
      className="room-task-spinner-fallback"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 1.5 9.8 6.2 14.5 8 9.8 9.8 8 14.5 6.2 9.8 1.5 8 6.2 6.2Z" />
    </svg>
  );
}

/**
 * 侧栏房间行与折叠分组头的运行指示：
 * - 有运行名单时展示 18px 旋转外环 + 居中 Agent 品牌图标（单图标静态展示，多不同图标每 2.5s 淡入淡出轮播，悬停暂停）；
 * - 超过 1 个任务时右侧显示总数（上限 99+）；
 * - 无名单（如远端共享房间或旧测试替身）退回 11px 纯转圈。
 */
export function RoomRunningMark({
  count,
  agents,
  tooltip,
  label,
}: {
  count: number;
  agents?: readonly RunningAgentItem[];
  tooltip?: string;
  label?: string;
}) {
  const slots = useMemo(() => (agents?.length ? runningIconSlots(agents) : []), [agents]);
  const [paused, setPaused] = useState(false);
  const lastTouchAtRef = useRef(-Infinity);
  const { activeIndex, reducedMotion } = useCarouselState(slots.length, paused);
  const canCarousel = slots.length > 1;
  const displayedSlots = canCarousel && !reducedMotion ? slots : slots.slice(0, 1);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === "touch") {
      lastTouchAtRef.current = Date.now();
      return;
    }
    setPaused(true);
  };
  const handlePointerLeave = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === "touch") {
      lastTouchAtRef.current = Date.now();
    }
    setPaused(false);
  };
  const handleMouseEnter = () => {
    if (Date.now() - lastTouchAtRef.current < 1000) return;
    setPaused(true);
  };
  const handleMouseLeave = () => setPaused(false);

  const mark = (
    <span
      className="room-task running"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {displayedSlots.length > 0 ? (
        <span className="room-task-spinner has-icon" aria-hidden="true">
          <span className="room-task-spinner-ring" />
          <span className="room-task-spinner-icons">
            {displayedSlots.map((slot, index) => {
              const active = index === activeIndex;
              return (
                <span
                  key={slot.key}
                  className={`room-task-spinner-icon${active ? " active" : ""}`}
                  data-running-logo={slot.key}
                  data-active={active ? "true" : undefined}
                >
                  {slot.logo ? <ProviderLogo provider={slot.logo} /> : <RunningFallbackGlyph />}
                </span>
              );
            })}
          </span>
        </span>
      ) : (
        <span className="room-task-spinner" aria-hidden="true" />
      )}
      {count > 1 && <span className="room-task-count">{count > 99 ? "99+" : count}</span>}
    </span>
  );

  return tooltip ? <Tooltip content={tooltip}>{mark}</Tooltip> : mark;
}

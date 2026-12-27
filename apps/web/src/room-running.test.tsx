// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocalePreference } from "./i18n";
import {
  RUNNING_ICON_CAROUSEL_MS,
  RoomRunningMark,
  resolveRunningAgentLogo,
  runningIconSlots,
  runningTasksLabel,
  sortRunningAgents,
} from "./room-running";
import { hoverTooltip } from "./test-hover";

// jsdom 没有 PointerEvent，fireEvent 造出来的事件不带 pointerType
class TestPointerEvent extends MouseEvent {
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "";
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.reduceMotion;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  setLocalePreference("zh-CN");
});

function activeLogo(container: HTMLElement): string | null {
  return (
    container
      .querySelector<HTMLElement>('.room-task-spinner-icon[data-active="true"]')
      ?.getAttribute("data-running-logo") ?? null
  );
}

describe("runningIconSlots & runningTasksLabel", () => {
  it("按图标去重并保留首次出现顺序，同图标不产生重复轮播项", () => {
    expect(
      runningIconSlots([
        { name: "rd-agy", logo: "agy" },
        { name: "rd-agy2", logo: "agy" },
      ]),
    ).toEqual([{ key: "agy", logo: "agy" }]);

    expect(
      runningIconSlots([
        { name: "rd-claude", logo: "claude" },
        { name: "Codex", logo: "codex" },
        { name: "custom-bot" },
        { name: "rd-claude2", logo: "claude" },
      ]),
    ).toEqual([
      { key: "claude", logo: "claude" },
      { key: "codex", logo: "codex" },
      { key: "fallback" },
    ]);
  });

  it("按任务数与去重 Agent 名生成中英文悬停文案", () => {
    expect(runningTasksLabel(1)).toBe("1 个任务进行中");
    expect(runningTasksLabel(1, [{ name: "rd-agy", logo: "agy" }])).toBe("rd-agy 正在运行");
    expect(
      runningTasksLabel(2, [
        { name: "rd-agy", logo: "agy" },
        { name: "rd-agy", logo: "agy" },
      ]),
    ).toBe("2 个任务进行中：rd-agy");
    expect(
      runningTasksLabel(3, [
        { name: "rd-agy", logo: "agy" },
        { name: "Codex", logo: "codex" },
        { name: "Grok", logo: "grok" },
      ]),
    ).toBe("3 个任务进行中：rd-agy、Codex、Grok");
    expect(
      runningTasksLabel(5, [
        { name: "rd-agy", logo: "agy" },
        { name: "Codex", logo: "codex" },
        { name: "Grok", logo: "grok" },
        { name: "rd-claude", logo: "claude" },
        { name: "Codex", logo: "codex" },
      ]),
    ).toBe("5 个任务进行中：rd-agy、Codex 等 4 个 Agent");

    setLocalePreference("en");
    expect(runningTasksLabel(1, [{ name: "rd-agy", logo: "agy" }])).toBe("rd-agy is running");
    expect(
      runningTasksLabel(3, [
        { name: "rd-agy", logo: "agy" },
        { name: "Codex", logo: "codex" },
        { name: "Grok", logo: "grok" },
      ]),
    ).toBe("3 tasks running: rd-agy, Codex, Grok");
    expect(runningTasksLabel(4, [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }])).toBe(
      "4 tasks running: 4 agents including a, b",
    );
  });
});

describe("resolveRunningAgentLogo", () => {
  it("当前房间优先实时成员表，跨房间优先服务端字段，老服务端退回本机 Agent 兜底", () => {
    const currentRoomAvatars = new Map<string, string | undefined>([
      ["rd-agy", "kimi"],
      ["shared", "claude"],
    ]);
    const localAgents = new Map([
      ["glm", { avatar: null, model: "glm-5", provider: "omp" }],
      ["local-codex", { avatar: null, model: null, provider: "codex" }],
    ]);

    // 当前房间优先取实时成员表（例如刚在设置里改过头像，presence.changed 立刻生效）
    expect(
      resolveRunningAgentLogo(
        {
          roomId: "build",
          agentName: "rd-agy",
          agentAvatar: "agy",
          agentProvider: "agy",
        },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("kimi");

    // 跨房间优先服务端算好的 agentAvatar（可覆盖自定义头像和非本机 Agent）
    expect(
      resolveRunningAgentLogo(
        {
          roomId: "other",
          agentName: "remote-glm",
          agentAvatar: "zhipu",
          agentProvider: "omp",
        },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("zhipu");

    // 服务端只给 agentProvider 时按运行时图标归一（含别名 dsh -> deepseek）
    expect(
      resolveRunningAgentLogo(
        {
          roomId: "other",
          agentName: "rd-dsh",
          agentProvider: "dsh",
        },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("deepseek");

    // 兼容老服务端（无 agentAvatar / agentProvider）：优先借当前房间成员表，再按本机 Agent 推算
    expect(
      resolveRunningAgentLogo(
        { roomId: "other", agentName: "shared" },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("claude");
    expect(
      resolveRunningAgentLogo(
        { roomId: "other", agentName: "glm" },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("zhipu");
    expect(
      resolveRunningAgentLogo(
        { roomId: "other", agentName: "local-codex" },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBe("codex");

    // 完全认不出时返回 undefined（触发极简矢量兜底标识）
    expect(
      resolveRunningAgentLogo(
        { roomId: "other", agentName: "mystery", agentProvider: "unknown-cli" },
        { currentRoomId: "build", currentRoomAvatars, localAgents },
      ),
    ).toBeUndefined();
  });
});

describe("RoomRunningMark", () => {
  it("单 Agent 固定展示 18px 环内品牌图标、无右侧数字，悬停显示运行名单", async () => {
    const { container } = render(
      <RoomRunningMark
        count={1}
        agents={[{ name: "rd-agy", logo: "agy" }]}
        tooltip={runningTasksLabel(1, [{ name: "rd-agy", logo: "agy" }])}
        label="# build：1 个任务进行中"
      />,
    );
    const mark = screen.getByRole("img", { name: "# build：1 个任务进行中" });
    expect(mark.querySelector(".room-task-spinner.has-icon")).not.toBeNull();
    expect(mark.querySelector(".room-task-spinner-ring")).not.toBeNull();
    expect(mark.querySelector('.provider-logo[data-logo="agy"]')).not.toBeNull();
    expect(mark.querySelector(".room-task-count")).toBeNull();
    expect(activeLogo(container)).toBe("agy");
    expect(await hoverTooltip(mark)).toBe("rd-agy 正在运行");
  });

  it("多个同图标 Agent 不无意义轮播，保留右侧数字；超过 99 显示 99+", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(
      <RoomRunningMark
        count={2}
        agents={[
          { name: "rd-agy", logo: "agy" },
          { name: "rd-agy2", logo: "agy" },
        ]}
        label="# build：2 个任务进行中"
      />,
    );
    expect(container.querySelectorAll(".room-task-spinner-icon")).toHaveLength(1);
    expect(container.querySelector(".room-task-count")?.textContent).toBe("2");
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 3);
    });
    expect(activeLogo(container)).toBe("agy");

    rerender(
      <RoomRunningMark
        count={120}
        agents={[{ name: "rd-agy", logo: "agy" }]}
        label="# build：120 个任务进行中"
      />,
    );
    expect(container.querySelector(".room-task-count")?.textContent).toBe("99+");
  });

  it("多个不同图标按 2.5s 周期轮播，鼠标悬停暂停、移开恢复", () => {
    vi.useFakeTimers();
    const { container } = render(
      <RoomRunningMark
        count={3}
        agents={[
          { name: "rd-claude", logo: "claude" },
          { name: "Codex", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ]}
        tooltip={runningTasksLabel(3, [
          { name: "rd-claude", logo: "claude" },
          { name: "Codex", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ])}
        label="# build：3 个任务进行中"
      />,
    );
    const mark = screen.getByRole("img", { name: "# build：3 个任务进行中" });
    expect(container.querySelector(".room-task-count")?.textContent).toBe("3");
    expect(activeLogo(container)).toBe("claude");

    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("codex");

    // 鼠标悬停时暂停轮播
    fireEvent.mouseEnter(mark);
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 3);
    });
    expect(activeLogo(container)).toBe("codex");

    // 移开后继续轮播并循环回到首位
    fireEvent.mouseLeave(mark);
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("grok");
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("claude");
  });

  it("开启应用内减少动态效果（data-reduce-motion）或页面不可见时停止轮播", async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.reduceMotion = "true";
    const { container } = render(
      <RoomRunningMark
        count={2}
        agents={[
          { name: "rd-claude", logo: "claude" },
          { name: "Codex", logo: "codex" },
        ]}
        label="# build：2 个任务进行中"
      />,
    );
    // 减少动态效果时静态展示首位图标，不挂载多余隐藏项
    expect(container.querySelectorAll(".room-task-spinner-icon")).toHaveLength(1);
    expect(activeLogo(container)).toBe("claude");
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 3);
    });
    expect(activeLogo(container)).toBe("claude");

    // 关闭减少动态效果后（MutationObserver 回调触发）恢复轮播；切到后台标签页时暂停
    delete document.documentElement.dataset.reduceMotion;
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("codex");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 3);
    });
    expect(activeLogo(container)).toBe("codex");
  });

  it("sortRunningAgents 按任务开始时间与调用 ID 稳定排序，未提供时保持原顺序", () => {
    const a = {
      id: "inv-2",
      name: "Deepseek",
      logo: "deepseek" as const,
      startedAt: "2026-12-28T03:00:02.000Z",
    };
    const b = {
      id: "inv-1",
      name: "Gemini",
      logo: "gemini" as const,
      startedAt: "2026-12-28T03:00:01.000Z",
    };
    const c = {
      id: "inv-0",
      name: "Codex",
      logo: "codex" as const,
      startedAt: "2026-12-28T03:00:01.000Z",
    };
    expect(sortRunningAgents([a, b, c]).map((item) => item.id)).toEqual([
      "inv-0",
      "inv-1",
      "inv-2",
    ]);
    expect(sortRunningAgents([c, a, b]).map((item) => item.id)).toEqual([
      "inv-0",
      "inv-1",
      "inv-2",
    ]);
    expect(
      sortRunningAgents([
        { name: "second", logo: "codex" },
        { name: "first", logo: "claude" },
      ]).map((item) => item.name),
    ).toEqual(["second", "first"]);
  });

  it("悬停在单图标上时新增不同图标仍保持暂停，移开指针后才开始轮播；触屏点击不暂停", () => {
    vi.useFakeTimers();
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    const { container, rerender } = render(
      <RoomRunningMark
        count={2}
        agents={[
          { name: "Nova", logo: "codex" },
          { name: "Nova2", logo: "codex" },
        ]}
        tooltip={runningTasksLabel(2, [
          { name: "Nova", logo: "codex" },
          { name: "Nova2", logo: "codex" },
        ])}
        label="# build：2 个任务进行中"
      />,
    );
    const mark = screen.getByRole("img", { name: "# build：2 个任务进行中" });
    expect(activeLogo(container)).toBe("codex");

    // 单图标时先悬停，保持指针不动，随后新增不同图标 Grok
    fireEvent.pointerEnter(mark, { pointerType: "mouse" });
    fireEvent.mouseEnter(mark);
    rerender(
      <RoomRunningMark
        count={3}
        agents={[
          { name: "Nova", logo: "codex" },
          { name: "Nova2", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ]}
        tooltip={runningTasksLabel(3, [
          { name: "Nova", logo: "codex" },
          { name: "Nova2", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ])}
        label="# build：3 个任务进行中"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 3);
    });
    expect(activeLogo(container)).toBe("codex");

    // 悬停期间退回单图标再增回多图标，仍保持暂停
    rerender(
      <RoomRunningMark
        count={1}
        agents={[{ name: "Nova", logo: "codex" }]}
        tooltip={runningTasksLabel(1, [{ name: "Nova", logo: "codex" }])}
        label="# build：1 个任务进行中"
      />,
    );
    rerender(
      <RoomRunningMark
        count={2}
        agents={[
          { name: "Nova", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ]}
        tooltip={runningTasksLabel(2, [
          { name: "Nova", logo: "codex" },
          { name: "Grok", logo: "grok" },
        ])}
        label="# build：2 个任务进行中"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS * 2);
    });
    expect(activeLogo(container)).toBe("codex");

    // 鼠标移开后才开始轮播
    const currentMark = screen.getByRole("img", { name: "# build：2 个任务进行中" });
    fireEvent.pointerLeave(currentMark, { pointerType: "mouse" });
    fireEvent.mouseLeave(currentMark);
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("grok");

    // 触屏触发 pointerEnter + 兼容 mouseEnter 不应锁死轮播
    fireEvent.pointerEnter(currentMark, { pointerType: "touch" });
    fireEvent.pointerLeave(currentMark, { pointerType: "touch" });
    fireEvent.mouseEnter(currentMark);
    act(() => {
      vi.advanceTimersByTime(RUNNING_ICON_CAROUSEL_MS);
    });
    expect(activeLogo(container)).toBe("codex");
  });

  it("认不出图标时显示极简兜底标识；无名单时退回纯转圈", () => {
    const { container, rerender } = render(
      <RoomRunningMark
        count={1}
        agents={[{ name: "custom-bot" }]}
        label="# build：1 个任务进行中"
      />,
    );
    expect(container.querySelector(".room-task-spinner.has-icon")).not.toBeNull();
    expect(container.querySelector(".room-task-spinner-fallback")).not.toBeNull();
    expect(activeLogo(container)).toBe("fallback");

    rerender(<RoomRunningMark count={2} label="# remote：2 个任务进行中" />);
    expect(container.querySelector(".room-task-spinner.has-icon")).toBeNull();
    expect(container.querySelector(".room-task-spinner")).not.toBeNull();
    expect(container.querySelector(".room-task-count")?.textContent).toBe("2");
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { MIN_NAME_WIDTH, RunningChips, fitChips, layoutChips } from "./running-chips";

const at = "2026-12-05T06:00:00.000Z";

const agent = (name: string, status: Participant["status"] = "busy"): Participant =>
  ({ id: name, roomId: "general", username: name, type: "agent", status }) as Participant;
const message = (id: string, seq: number): ChatMessage => ({
  id,
  roomId: "general",
  seq,
  senderId: "rd",
  senderName: "rd",
  senderType: "human",
  content: `@${id} 做一件事`,
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
});
const task = (name: string, status: Invocation["status"] = "running"): Invocation => ({
  id: `task-${name}`,
  roomId: "general",
  messageId: `msg-${name}`,
  agentId: name,
  agentName: name,
  requesterName: "rd",
  requesterType: "human",
  status,
  attempts: 1,
  createdAt: at,
  updatedAt: at,
  startedAt: at,
});

/**
 * jsdom 不排版：按 class 给出宽度。一行 300px，「正在处理」占 60px，每个胶囊 100px，「+N」30px，
 * 间距按 0 算（没加载样式表），所以胶囊只放得下两个加一个「+N」
 */
function stubLayout(rowWidth = 300, nameWidth = 0) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("typing") ? rowWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.classList.contains("typing-agent")
      ? 100
      : this.tagName === "STRONG"
        ? nameWidth
        : this.classList.contains("typing-more")
          ? 30
          : this.classList.contains("typing-label")
            ? 60
            : 0;
    return { width, height: 26, top: 500, left: 20, right: 20 + width, bottom: 526 } as DOMRect;
  });
}

function setup(
  rows: Array<{ name: string; status?: Invocation["status"] }>,
  messageList: HTMLElement | null = null,
) {
  const participants = rows.map(({ name }) => agent(name));
  const tasks = rows.map(({ name, status }) => task(name, status));
  const messages = rows.map(({ name }, index) => message(`msg-${name}`, index + 1));
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(() => true),
    locateAttention: vi.fn(),
    flashOrigin: vi.fn(),
  };
  const view = render(
    <RunningChips
      messageList={messageList}
      participants={participants}
      invocations={new Map(tasks.map((item) => [item.id, item]))}
      messages={messages}
      roomId="general"
      username="rd"
      isOwner
      jump={jump}
    />,
  );
  const bar = screen.getByRole("status");
  /** 露在外面的胶囊（量宽度那一排不算） */
  const shown = () =>
    [...bar.querySelectorAll("ul .typing-agent strong")].map((node) => node.textContent);
  return { view, jump, bar, shown };
}

/** 「+N」菜单里列出的名字（右边的跑了多久不算） */
const names = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.querySelector("span")?.textContent);

beforeEach(() => stubLayout());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("任务卡和提问滚入滚出时，名字、顺序和「+N」都不变，仍能跳到屏幕内外的任务", () => {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  const tasks = [task("Bee"), task("Codex", "waiting_human"), task("Gemini"), task("Grok")];
  for (const { id } of tasks) {
    const card = document.createElement("article");
    card.dataset.activityId = id;
    root.append(card);
  }
  // 给订阅了进出屏的组件发送可见性变化，旧版会把整行（连已打开的菜单）清掉。
  const observed = new Set<Element>();
  let notify: ((entries: Partial<IntersectionObserverEntry>[]) => void) | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe(node: Element) {
        observed.add(node);
      }
      unobserve(node: Element) {
        observed.delete(node);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
  const { bar, jump, shown } = setup(
    tasks.map(({ agentName: name, status }) => ({ name, status })),
    host,
  );
  const more = within(bar).getByRole("button", { name: "还有 2 个 Agent" });
  fireEvent.click(more);
  for (const isIntersecting of [true, false, true]) {
    fireEvent.scroll(host);
    act(() => notify?.([...observed].map((target) => ({ target, isIntersecting }))));
    expect(screen.getByRole("status")).toBe(bar);
    expect(shown()).toEqual(["Codex", "Bee"]);
    expect(more.textContent).toBe("+2");
    expect(names(screen.getByRole("menu"))).toEqual(["Gemini", "Grok"]);
  }
  fireEvent.click(screen.getByRole("menuitem", { name: /^Gemini/ }));
  expect(jump.jumpToProcess).toHaveBeenCalledWith("task-Gemini", {
    invocationIds: ["task-Gemini"],
  });
  fireEvent.click(within(bar).getByRole("button", { name: "Bee" }));
  expect(jump.jumpToProcess).toHaveBeenLastCalledWith("task-Bee", { invocationIds: ["task-Bee"] });
  fireEvent.click(within(bar).getByRole("button", { name: "Codex 等你回答" }));
  expect(jump.locateAttention).toHaveBeenCalledWith(tasks[1]);
});

it("同一 Agent 只列一次，点击时优先跳到屏幕外的另一条待答提问", () => {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  const waiting = task("Codex", "waiting_human");
  const older = {
    ...waiting,
    id: "older",
    updatedAt: "2026-12-04T00:00:00Z",
    messageId: "earlier",
  };
  const otherUser = {
    ...waiting,
    id: "other-user",
    requesterName: "Alice",
    updatedAt: "2026-12-05T00:00:00Z",
  };
  const otherRoom = { ...waiting, id: "other-room", roomId: "other" };
  const question = document.createElement("article");
  question.dataset.activityId = waiting.id;
  root.append(question);
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(),
    locateAttention: vi.fn(),
    flashOrigin: vi.fn(),
  };
  render(
    <RunningChips
      messageList={host}
      participants={[agent("Codex")]}
      invocations={new Map([waiting, older, otherUser, otherRoom].map((item) => [item.id, item]))}
      messages={[]}
      roomId="general"
      username="rd"
      isOwner={false}
      jump={jump}
    />,
  );
  const button = screen.getByRole("button", { name: "Codex 等你回答" });
  fireEvent.click(button);
  expect(jump.locateAttention).toHaveBeenCalledWith(older);
  expect(jump.flashOrigin).toHaveBeenCalledWith({ invocationIds: [older.id] });
  question.dataset.activityId = older.id;
  fireEvent.click(button);
  expect(jump.locateAttention).toHaveBeenLastCalledWith(waiting);
  const latest = document.createElement("article");
  latest.dataset.activityId = waiting.id;
  root.append(latest);
  // 两个问题都在屏内时仍能定位最新一条，不跳到其他用户或其他房间的任务。
  fireEvent.click(button);
  expect(jump.locateAttention).toHaveBeenLastCalledWith(waiting);
});

describe("fitChips", () => {
  it("全放得下就全放", () => {
    expect(fitChips([100, 100, 100], 320, 30, 6)).toBe(3);
  });

  it("放不下时末尾留出「+N」的位置", () => {
    // 三个是 312，单看放得下 320；可还要放「+N」：312 + 6 + 30 = 348 超了，只能放两个（242）
    expect(fitChips([100, 100, 100, 100], 320, 30, 6)).toBe(2);
  });

  it("差零点几像素也算放不下，免得每个胶囊都被挤出省略号", () => {
    expect(fitChips([100, 100], 206, 30, 6)).toBe(1);
    expect(fitChips([100, 100], 207, 30, 6)).toBe(2);
  });

  it("连一个都放不下时是 0（组件里照样留第一个，名字省略）", () => {
    expect(fitChips([200, 100], 120, 30, 6)).toBe(0);
  });
});

describe("layoutChips", () => {
  const base = { moreWidth: 30, gap: 0, pinned: 0 };

  it("还没排版（宽度是 0）就全露出来，不收", () => {
    expect(
      layoutChips({ ...base, widths: [100, 100, 100], mins: [40, 40, 40], available: 0 }),
    ).toEqual({ visible: 3, wrap: false });
  });

  it("等你处理的放不下一行：先压名字，不换行", () => {
    // 三个 100 宽、名字能压到 60：60 × 3 + 30 = 210 放得下 240
    expect(
      layoutChips({
        ...base,
        pinned: 3,
        widths: [100, 100, 100, 100],
        mins: [60, 60, 60, 60],
        available: 240,
      }),
    ).toEqual({ visible: 3, wrap: false });
  });

  it("名字压到最窄还放不下才换行", () => {
    expect(
      layoutChips({
        ...base,
        pinned: 3,
        widths: [100, 100, 100, 100],
        mins: [90, 90, 90, 90],
        available: 240,
      }),
    ).toEqual({ visible: 3, wrap: true });
  });
});

describe("输入框上方的胶囊只占一行", () => {
  const five = ["a1", "a2", "a3", "a4", "a5"].map((name) => ({ name }));

  it("一行放不下：前面放两个，其余收进「+3」", () => {
    // 一行 380，减去「正在处理」剩 320：三个胶囊 300 单看放得下，加上「+N」的 30 就放不下，所以只露两个
    stubLayout(380);
    const { bar, shown } = setup(five);
    expect(shown()).toEqual(["a1", "a2"]);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });
    expect(more.textContent).toBe("+3");
    expect(bar.querySelector("ul")?.className).toBe("typing-agents");
  });

  it("放得下就不出「+N」", () => {
    stubLayout(1000);
    const { bar, shown } = setup(five);
    expect(shown()).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(bar.querySelector(".typing-more:not(.typing-measure *)")).toBeNull();
  });

  it("点「+N」弹出其余的，点一项跳到它的过程卡，菜单关上", () => {
    const { bar, jump } = setup(five);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "还有 3 个 Agent" });
    expect(names(menu)).toEqual(["a3", "a4", "a5"]);
    expect(screen.queryByRole("searchbox")).toBeNull();
    // 右边写跑了多久，和成员栏同一个说法
    expect(within(menu).getAllByRole("menuitem")[0]!.querySelector("small")?.textContent).toMatch(
      /^\d+ (秒|分|时)/,
    );
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^a4/ }));
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task-a4", { invocationIds: ["task-a4"] });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("折叠超过八个时可过滤，清空、键盘定位、选中和关闭后回焦", () => {
    const people = Array.from({ length: 11 }, (_, i) => ({
      name: "Agent-" + String(i).padStart(2, "0"),
    }));
    const { bar, jump } = setup(people);
    const more = within(bar).getByRole("button", { name: "还有 9 个 Agent" });
    fireEvent.click(more);
    const filter = screen.getByRole("searchbox", { name: "过滤 Agent" });
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(filter);
    fireEvent.change(filter, { target: { value: "unknown" } });
    expect(within(menu).getByText("没有匹配的 Agent")).toBeTruthy();
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(jump.jumpToProcess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(names(menu)).toHaveLength(9);
    fireEvent.keyDown(filter, { key: "ArrowUp" });
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[8]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[0]);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "aGeNt-09" } });
    expect(names(screen.getByRole("menu"))).toEqual(["Agent-09"]);
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(jump.jumpToProcess).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(jump.jumpToProcess).toHaveBeenCalledWith("task-Agent-09", {
      invocationIds: ["task-Agent-09"],
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    expect(names(screen.getByRole("menu"))).toHaveLength(9);
  });

  it("菜单能关上：Esc、点外面、再点一次「+N」", () => {
    const { bar } = setup(five);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });

    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(more);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(more);
    expect(screen.getByRole("menu")).toBeTruthy();
    // 菜单开着时再点「+N」只关闭一次
    fireEvent.pointerDown(more);
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("按下空白处关闭时挡住触屏后续的抢焦点动作，点其他控件则让它正常聚焦", () => {
    const { bar } = setup(five);
    const more = within(bar).getByRole("button", { name: "还有 3 个 Agent" });
    const press = (target: HTMLElement) =>
      fireEvent(target, new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));

    fireEvent.click(more);
    expect(press(within(bar).getByText("正在处理"))).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);

    fireEvent.click(more);
    const other = within(bar).getByRole("button", { name: "a1" });
    expect(press(other)).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).not.toBe(more);
  });

  it("等你回答、等你决定的排最前，多到一行放不下也不收进「+N」", () => {
    const { bar, shown, jump } = setup([
      { name: "a1" },
      { name: "a2" },
      { name: "w1", status: "waiting_human" },
      { name: "w2", status: "waiting_human" },
      { name: "w3", status: "waiting_human" },
    ]);
    // 三个等你回答的都露在外面（一行只放得下两个，宁可换行），在跑的两个收进「+2」
    expect(shown()).toEqual(["w1", "w2", "w3"]);
    expect(bar.querySelector("ul")?.className).toBe("typing-agents wrap");
    const more = within(bar).getByRole("button", { name: "还有 2 个 Agent" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu");
    expect(names(menu)).toEqual(["a1", "a2"]);
    // 等你回答的胶囊照样点了跳到提问
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.click(within(bar).getByRole("button", { name: "w2 等你回答" }));
    expect(jump.locateAttention).toHaveBeenCalledWith(expect.objectContaining({ id: "task-w2" }));
  });

  it("等你处理的原样放不下、压名字放得下：一行里压着名字放，不换行", () => {
    // 名字 70 宽，压到 28：每个胶囊最窄 58，三个加「+2」= 204，放得下 240
    stubLayout(300, 70);
    const { bar, shown } = setup([
      { name: "a1" },
      { name: "a2" },
      { name: "w1", status: "waiting_human" },
      { name: "w2", status: "waiting_human" },
      { name: "w3", status: "waiting_human" },
    ]);
    expect(MIN_NAME_WIDTH).toBe(28);
    expect(shown()).toEqual(["w1", "w2", "w3"]);
    expect(bar.querySelector("ul")?.className).toBe("typing-agents");
    expect(within(bar).getByRole("button", { name: "还有 2 个 Agent" })).toBeTruthy();
  });

  it("任务完成让过滤框或焦点项消失后仍能按 Esc 关闭，全部放下时自动收起", () => {
    const all = Array.from({ length: 11 }, (_, i) => task("agent-" + String(i).padStart(2, "0")));
    const jump = {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(() => true),
      locateAttention: vi.fn(),
      flashOrigin: vi.fn(),
    };
    const active = (count: number) => (
      <RunningChips
        participants={all.map(({ agentName }, index) =>
          agent(agentName, index < count ? "busy" : "online"),
        )}
        invocations={new Map(all.slice(0, count).map((item) => [item.id, item]))}
        messages={[]}
        roomId="general"
        username="rd"
        isOwner
        jump={jump}
      />
    );
    const view = render(active(11));
    const more = screen.getByRole("button", { name: "还有 9 个 Agent" });
    fireEvent.click(more);
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    const menu = screen.getByRole("menu");
    view.rerender(active(10));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(more.textContent).toBe("+8");
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem").at(-1));
    view.rerender(active(3));
    expect(names(menu)).toEqual(["agent-02"]);
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(more);
    fireEvent.click(screen.getByRole("button", { name: "还有 1 个 Agent" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    view.rerender(active(2));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: /还有/ })).toBeNull();
    view.rerender(active(0));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("按子会话过滤：其它会话在忙时不显示当前空闲子会话的灰色「正在思考」假胶囊，并发双会话各显示各自胶囊", () => {
    const busyAgent = agent("Codex", "busy");
    const mainTask: Invocation = {
      ...task("Codex", "running"),
      id: "inv-main",
      messageId: "m-main",
    };
    const subTask: Invocation = {
      ...task("Codex", "running"),
      id: "inv-sub",
      messageId: "m-sub",
      sessionId: "s1",
    };
    const allInvocations = new Map([
      [mainTask.id, mainTask],
      [subTask.id, subTask],
    ]);
    const jump = {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(() => true),
      locateAttention: vi.fn(),
      flashOrigin: vi.fn(),
    };

    // 1. Codex 只在主对话忙，查看空闲子会话 s1：不渲染胶囊条（无灰色假忙碌）
    const onlyMain = new Map([[mainTask.id, mainTask]]);
    const view = render(
      <RunningChips
        participants={[busyAgent]}
        invocations={new Map()}
        roomInvocations={onlyMain}
        messages={[]}
        roomId="general"
        sessionId="s1"
        username="rd"
        isOwner
        jump={jump}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();

    // 2. Codex 只在子会话 s1 忙，查看空闲主对话：同样不渲染灰色假忙碌
    const onlySub = new Map([[subTask.id, subTask]]);
    view.rerender(
      <RunningChips
        participants={[busyAgent]}
        invocations={new Map()}
        roomInvocations={onlySub}
        messages={[]}
        roomId="general"
        sessionId={undefined}
        username="rd"
        isOwner
        jump={jump}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();

    // 3. 旧版 Bridge 无任何 invocation 记录时，主对话保留「正在思考」回退，子会话不回退
    view.rerender(
      <RunningChips
        participants={[busyAgent]}
        invocations={new Map()}
        roomInvocations={new Map()}
        messages={[]}
        roomId="general"
        sessionId={undefined}
        username="rd"
        isOwner
        jump={jump}
      />,
    );
    expect(screen.getByRole("button", { name: "Codex" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Codex" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // 4. 并发双会话：在 s1 里只显示 s1 的可点击胶囊并跳向 inv-sub
    view.rerender(
      <RunningChips
        participants={[busyAgent]}
        invocations={onlySub}
        roomInvocations={allInvocations}
        messages={[{ ...message("m-sub", 2), sessionId: "s1" }]}
        roomId="general"
        sessionId="s1"
        username="rd"
        isOwner
        jump={jump}
      />,
    );
    const chip = screen.getByRole("button", { name: "Codex" }) as HTMLButtonElement;
    expect(chip.disabled).toBe(false);
    fireEvent.click(chip);
    expect(jump.jumpToProcess).toHaveBeenCalledWith("inv-sub", { invocationIds: ["inv-sub"] });
  });
});

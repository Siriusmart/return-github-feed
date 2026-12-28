import { describe, expect, it, vi } from "vitest";
import { legacySessionsScript, remotePageSessions } from "./legacy-remote-sessions.js";
import { remoteSessionScript, type RemoteSessionTarget } from "./remote-embed.js";
import { parseRoomsReport, parseRoomsMessage, ROOMS_REPORT_MIN_GAP_MS } from "./remote-rooms.js";

const sub = "99d68a1e-91e1-45e7-8e1e-d654a8b6f125";
const other = "39dbcaaf-3d7c-4886-9610-39a1a8d97316";

function fixture() {
  const page = new EventTarget() as EventTarget & { __superhiveSession?: RemoteSessionTarget };
  const sessionNav = { id: undefined as string | undefined, browse: vi.fn(), create: vi.fn() };
  const view = {
    currentRoomId: "build",
    currentRoom: { id: "build", sessions: [sub, other].map((id) => ({ id, title: "同名" })) },
    sessionNav,
    switchSession: vi.fn((id?: string) => {
      sessionNav.id = id;
    }),
  };
  const trigger = { focus: vi.fn() };
  const dialogs: {
    props: { panel: { roomId: string }; directory: { room: { id: string } }; close: () => void };
  }[] = [];
  let creating = false;
  const shell = {
    __reactProps$test: { children: dialogs },
    querySelector: (query: string) => (query.endsWith("#session-create") && creating ? {} : null),
  };
  const open = (create = false) => {
    creating = create;
    const roomId = view.currentRoomId;
    const close = vi.fn(() => {
      dialogs.length = 0;
    });
    dialogs.push({ props: { panel: { roomId }, directory: { room: { id: roomId } }, close } });
    return close;
  };
  const observers = new Map<unknown, () => void>();
  const root = {
    isConnected: true,
    parentElement: shell,
    __reactProps$test: { children: [null, { props: { workspace: view } }] },
    querySelector: (query: string) => (query.endsWith(".session-trigger") ? trigger : null),
  };
  const location = { hash: "#build" };
  const frames = new Map<number, () => void>();
  let next = 0;
  const tick = () => {
    for (const [key, run] of [...frames]) {
      frames.delete(key);
      run();
    }
  };
  const reports: unknown[] = [];
  const run = (script: string) =>
    new Function(
      "window",
      "document",
      "location",
      "CustomEvent",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "MutationObserver",
      "console",
      script,
    )(
      page,
      { querySelector: () => root },
      location,
      Event,
      (fn: () => void) => {
        frames.set(++next, fn);
        return next;
      },
      (key: number) => frames.delete(key),
      class {
        constructor(readonly notify: () => void) {}
        observe(target: unknown) {
          observers.set(target, this.notify);
        }
      },
      {
        debug: (message: string) =>
          reports.push(
            parseRoomsMessage({
              origin: "https://peer.test",
              mainFrame: true,
              level: "debug",
              message,
            }),
          ),
      },
    );
  const send = (target: RemoteSessionTarget) => run(remoteSessionScript(target)!);
  return {
    page,
    view,
    location,
    root,
    trigger,
    open,
    changed: () => observers.get(shell)?.(),
    tick,
    reports,
    send,
    install: () => run(legacySessionsScript),
  };
}

describe("旧页面的会话兼容", () => {
  it("新版已取走会话指令，不安装第二个监听、不补旧会话", () => {
    const f = fixture();
    const native = vi.fn(() => {
      delete f.page.__superhiveSession;
    });
    f.page.addEventListener("superhive:session", native);
    f.install();
    f.send({ roomId: "build", sessionId: sub });
    f.tick();
    expect(native).toHaveBeenCalledTimes(2);
    expect(f.view.switchSession).not.toHaveBeenCalled();
    expect(f.reports).toEqual([]);
  });

  it("0.9.12 首次打开前留下的点击按 ID 切换，支持同名、空会话、主对话、查看全部和新建", () => {
    const f = fixture();
    f.send({ roomId: "build", sessionId: other });
    f.install();
    f.tick();
    f.tick();
    expect(f.view.switchSession).toHaveBeenCalledWith(other);
    expect(f.reports).toEqual(
      ["main", other].map((sessionId) => ({ kind: "legacy-session", roomId: "build", sessionId })),
    );
    expect(f.page.__superhiveSession).toBeUndefined();
    f.send({ roomId: "build", sessionId: "main" });
    f.tick();
    expect(f.view.switchSession).toHaveBeenLastCalledWith(undefined);
    f.send({ roomId: "build", action: "all" });
    f.tick();
    expect(f.view.sessionNav.browse).toHaveBeenCalledWith(f.trigger);
    f.send({ roomId: "build", action: "create" });
    f.tick();
    expect(f.view.sessionNav.create).toHaveBeenCalledOnce();
  });

  it.each([true, false])("跨房及同房切换先关闭会话弹窗，纯房间跳转也关闭（新建 %s）", (create) => {
    const f = fixture();
    f.install();
    const close = f.open(create);
    f.location.hash = "#zbot";
    f.send({ roomId: "zbot", sessionId: sub });
    expect(close).toHaveBeenCalledOnce();
    f.view.currentRoomId = f.view.currentRoom.id = "zbot";
    f.tick();
    expect(f.view.switchSession).toHaveBeenCalledWith(sub);
    const same = f.open(create);
    f.send({ roomId: "zbot", sessionId: "main" });
    f.tick();
    expect(same).toHaveBeenCalledOnce();
    expect(f.view.switchSession).toHaveBeenLastCalledWith(undefined);
    const plain = f.open(create);
    f.location.hash = "#build";
    f.page.dispatchEvent(new Event("hashchange"));
    expect(plain).toHaveBeenCalledOnce();
  });

  it("再次打开同一弹窗会收起，换一个操作先卸载原来的表单", () => {
    const f = fixture();
    f.install();
    const close = f.open(true);
    f.send({ roomId: "build", action: "create" });
    f.tick();
    expect(close).toHaveBeenCalledOnce();
    expect(f.view.sessionNav.create).not.toHaveBeenCalled();
    const browse = f.open(false);
    f.send({ roomId: "build", action: "create" });
    f.tick();
    expect(browse).toHaveBeenCalledOnce();
    expect(f.view.sessionNav.create).toHaveBeenCalledOnce();
    expect(f.trigger.focus).toHaveBeenCalledOnce();
  });

  it("同名菜单和异步新建均在弹窗卸载后按 ID 回报，超过摘要上限只带选中项", () => {
    const f = fixture();
    f.view.sessionNav.id = sub;
    f.install();
    f.view.sessionNav.id = other;
    f.changed();
    f.changed();
    expect(f.reports).toHaveLength(2);
    expect(f.reports[1]).toEqual({ kind: "legacy-session", roomId: "build", sessionId: other });
    const id = "11111111-2222-4333-8444-555555555555";
    f.view.currentRoom.sessions.push(
      ...Array.from({ length: 28 }, (_, i) => ({ id: String(i), title: "其它" })),
      { id, title: "同名" },
    );
    f.view.sessionNav.id = id;
    f.changed();
    expect(f.reports.at(-1)).toMatchObject({ sessionId: id, overflow: { id, title: "同名" } });
    f.view.currentRoom.sessions.pop();
    f.changed();
    expect(f.reports.at(-1)).not.toHaveProperty("overflow");
  });

  it("跨房等到页面切完，只接最后一次点击，已删除的 ID、已卸载的页面不跳", () => {
    const f = fixture();
    f.install();
    f.location.hash = "#zbot";
    f.send({ roomId: "zbot", sessionId: other });
    f.tick();
    expect(f.view.switchSession).not.toHaveBeenCalled();
    f.view.currentRoomId = f.view.currentRoom.id = "zbot";
    f.tick();
    expect(f.view.switchSession).toHaveBeenCalledWith(other);
    f.send({ roomId: "zbot", sessionId: other });
    f.send({ roomId: "zbot", sessionId: sub });
    f.tick();
    expect(f.view.switchSession).toHaveBeenLastCalledWith(sub);
    f.send({ roomId: "zbot", sessionId: other });
    f.view.currentRoom.sessions.pop();
    f.tick();
    f.send({ roomId: "zbot", sessionId: sub });
    f.root.isConnected = false;
    f.tick();
    expect(f.view.switchSession).toHaveBeenCalledTimes(2);
  });

  it("换房过程中切走、跳到消息或组件结构不符时，不执行原来的点击", () => {
    const f = fixture();
    f.install();
    f.location.hash = "#zbot";
    f.send({ roomId: "zbot", sessionId: sub });
    f.tick();
    f.view.currentRoomId = f.view.currentRoom.id = "zbot";
    f.location.hash = "#build";
    f.tick();
    f.location.hash = "#zbot";
    f.send({ roomId: "zbot", sessionId: sub });
    f.page.dispatchEvent(new Event("superhive:jump"));
    f.tick();
    expect(f.view.switchSession).not.toHaveBeenCalled();
    const unknown = fixture();
    unknown.root.__reactProps$test.children = [];
    unknown.install();
    unknown.send({ roomId: "build", sessionId: sub });
    unknown.tick();
    expect(unknown.reports).toEqual([]);
    expect(unknown.view.switchSession).not.toHaveBeenCalled();
  });
});

describe("桌面端按页面识别会话能力", () => {
  const first = parseRoomsReport({ rooms: [{ id: "build" }] })!;
  const second = parseRoomsReport({ rooms: [{ id: "build", unread: true }] })!;
  const empty = parseRoomsReport({ rooms: [{ id: "build", sessions: [] }] })!;
  const selection = { roomId: "build", sessionId: sub };

  it("首次旧版汇报与能力判断一起交付，连续选中合并；新版显式清空后不再接收旧页回报", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn(async () => true);
      const receive = vi.fn(),
        push = vi.fn();
      const page = remotePageSessions(execute, receive, push);
      page.rooms(first);
      page.rooms(second);
      await Promise.resolve();
      expect(receive).not.toHaveBeenCalled();
      page.select(selection);
      expect(receive.mock.calls).toEqual([[second]]);
      expect(page.selection).toEqual(selection);
      page.select({ ...selection, sessionId: "main" });
      page.select({ ...selection, sessionId: other });
      expect(push).not.toHaveBeenCalled();
      vi.advanceTimersByTime(ROOMS_REPORT_MIN_GAP_MS);
      expect(push).toHaveBeenCalledOnce();
      expect(page.selection?.sessionId).toBe(other);
      page.select(selection);
      page.rooms(empty);
      page.rooms(first);
      page.select(selection);
      vi.runAllTimers();
      expect(page.selection).toBeUndefined();
      expect(push).toHaveBeenCalledOnce();
      expect(execute.mock.calls).toEqual([[legacySessionsScript]]);
      expect(receive.mock.calls).toEqual([[second], [empty], [first]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("早到的选择只在当前页面探测成功时交付，使用最后一次选择和房间报告", async () => {
    const receive = vi.fn(),
      push = vi.fn();
    const page = remotePageSessions(async () => true, receive, push);
    page.rooms(first);
    page.select(selection);
    page.rooms(second);
    const latest = { ...selection, sessionId: other };
    page.select(latest);
    expect(page.selection).toBeUndefined();
    expect(receive).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(page.selection).toEqual(latest);
    expect(receive.mock.calls).toEqual([[second]]);
    expect(push).not.toHaveBeenCalled();
  });

  it("新版或刷新跳过探测，早到的选择不能让探测失败或超时的页面启用兼容", async () => {
    vi.useFakeTimers();
    try {
      const receive = vi.fn(),
        push = vi.fn();
      const execute = vi.fn(async () => false);
      remotePageSessions(execute, receive, push).rooms(empty);
      expect(execute).not.toHaveBeenCalled();
      const old = remotePageSessions(execute, receive, push);
      old.rooms(first);
      old.select(selection);
      old.dispose();
      old.select(selection);
      await Promise.resolve();
      expect(receive.mock.calls).toEqual([[empty]]);
      for (const run of [
        execute,
        async () => {
          throw Error("closed");
        },
        () => new Promise<unknown>(() => {}),
      ]) {
        const page = remotePageSessions(run, receive, push);
        page.rooms(second);
        page.select(selection);
        await vi.runAllTimersAsync();
        page.select(selection);
        expect(page.selection).toBeUndefined();
      }
      expect(receive.mock.calls).toEqual([[empty], [second], [second], [second]]);
      expect(push).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { GithubRoom, GithubRoomChanges, Mailbox } from "@superhive/protocol";
import { ConnectorsDialog, connectorIssueCount } from "./connectors-dialog";
import { emitMailFlagsChanged, onMailFlagsChanged } from "./mail-api";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

type Route = { method: string; url: string; body?: unknown };
type Reply = { status?: number; body: unknown };

const grant = (room: GithubRoom) => ({ ...room, grantId: "grant-" + room.id });
function applyChanges(rooms: GithubRoom[], { add, remove }: GithubRoomChanges) {
  return [...rooms.filter((r) => !remove.some((g) => g.id === r.id)), ...add];
}

function mockServer(handler: (route: Route) => Reply | Promise<Reply>) {
  const calls: Route[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const route = {
        method: init.method ?? "GET",
        url: url.replace("http://hive", ""),
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      };
      calls.push(route);
      const result = await handler(route);
      return new Response(JSON.stringify(result.body), { status: result.status ?? 200 });
    }),
  );
  return calls;
}

const qq: Mailbox = {
  id: "11111111-1111-4111-8111-111111111111",
  channel: "qqmail",
  address: "bot@qq.com",
  roomId: "build",
  roomName: "build",
  rooms: [{ id: "build", name: "build" }],
  allRooms: false,
  ownerName: "rd",
  notify: "all",
  status: "connected",
  createdAt: "2026-11-22T06:00:00.000Z",
};

function renderDialog(onClose: () => void = () => undefined) {
  return render(
    <ConnectorsDialog
      base="http://hive"
      adminToken="t"
      roomId="build"
      ownerName="rd"
      rooms={[
        { id: "build", name: "build", createdAt: "2026-01-01" },
        { id: "ops", name: "ops", createdAt: "2026-01-01" },
      ]}
      onClose={onClose}
    />,
  );
}

describe("连接器", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("GitHub 默认不勾选房间，验证失败保留输入，可修改范围和断开", async () => {
    let rooms: GithubRoom[] = [];
    let fail = true;
    const path = "/api/github/connections";
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (route.method === "GET")
        return {
          body: {
            enabled: true,
            connections: rooms.length
              ? [{ id: "c", repository: "Org/Repo", repositoryId: 12, rooms: rooms.map(grant) }]
              : [],
          },
        };
      if (route.method === "POST" && fail) {
        fail = false;
        return { status: 422, body: { error: "无法验证公开仓库" } };
      }
      if (route.method === "DELETE") rooms = [];
      else if (route.method === "PATCH")
        rooms = applyChanges(rooms, route.body as GithubRoomChanges);
      else rooms = (route.body as { rooms: GithubRoom[] }).rooms;
      return { body: { ok: true, rooms: rooms.map(grant) } };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加公开仓库" }));
    const input = screen.getByLabelText("公开仓库") as HTMLInputElement;
    const submit = screen.getByRole("button", { name: "验证并连接" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "Org/Repo" } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("build"));
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(input.value).toBe("Org/Repo");
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await screen.findByText("Org/Repo");
    expect(rooms).toEqual([{ id: "build", createdAt: "2026-01-01" }]);
    fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
    fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
    fireEvent.click(screen.getByLabelText("build"));
    fireEvent.click(screen.getByLabelText("ops"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("# ops");
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({
      url: path + "/c",
      body: {
        add: [{ id: "ops", createdAt: "2026-01-01" }],
        remove: [grant({ id: "build", createdAt: "2026-01-01" })],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "断开" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("跟踪将停止");
    fireEvent.click(within(dialog).getByRole("button", { name: "断开" }));
    await screen.findByText("还没有连接任何服务。");
    expect(calls.find((c) => c.method === "DELETE")?.url).toBe(path + "/c");
  });

  it.each([8, 9])("GitHub 授权有 %i 个房间，超过八个可筛选，隐藏的选择仍保留", async (count) => {
    const rooms = Array.from({ length: count }, (_, i) => ({
      id: "ops-" + i,
      name: "构建组 " + i,
      createdAt: "2026-01-01",
    }));
    const calls = mockServer((route) =>
      route.url === "/api/mail"
        ? { body: { enabled: true, mailboxes: [] } }
        : { body: { enabled: true, connections: [] } },
    );
    render(
      <ConnectorsDialog
        base="http://hive"
        adminToken="t"
        roomId="ops-0"
        ownerName="rd"
        rooms={rooms}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加公开仓库" }));
    const filter = screen.queryByRole("searchbox", { name: "筛选房间" });
    if (count === 8) {
      expect(filter).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加公开仓库" })),
      );
      return;
    }
    expect(filter).toBeTruthy();
    fireEvent.change(screen.getByLabelText("公开仓库"), { target: { value: "Org/Repo" } });
    fireEvent.click(screen.getByLabelText("构建组 0"));
    fireEvent.change(filter!, { target: { value: "不存在" } });
    expect(screen.getByText("没有匹配结果")).toBeTruthy();
    fireEvent.change(filter!, { target: { value: "OPS-8" } });
    expect(screen.queryByLabelText("构建组 0")).toBeNull();
    expect(screen.getByText("已选 1 个房间")).toBeTruthy();
    expect(fireEvent.keyDown(filter!, { key: "Enter" })).toBe(false);
    fireEvent.click(screen.getByLabelText("构建组 8"));
    expect(screen.getByText("已选 2 个房间")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "验证并连接" }));
    await screen.findByRole("button", { name: "添加公开仓库" });
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      {
        repository: "Org/Repo",
        rooms: [
          { id: "ops-0", createdAt: "2026-01-01" },
          { id: "ops-8", createdAt: "2026-01-01" },
        ],
      },
    ]);
  });

  it.each([200, 503])("GitHub 新增完成后忽略晚到的首次列表响应（%i）", async (status) => {
    let release!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => {
      release = resolve;
    });
    let added = false;
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (route.method === "POST") {
        added = true;
        return { body: { ok: true } };
      }
      if (!added) return first;
      return {
        body: { enabled: true, connections: [{ id: "c", repository: "Org/New", rooms: [] }] },
      };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加公开仓库" }));
    fireEvent.change(screen.getByLabelText("公开仓库"), { target: { value: "Org/New" } });
    fireEvent.click(screen.getByLabelText("build"));
    fireEvent.click(screen.getByRole("button", { name: "验证并连接" }));
    await screen.findByText("Org/New");
    expect(calls.filter((c) => c.url === "/api/github/connections").map((c) => c.method)).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
    await act(async () => {
      release({
        status,
        body: status === 200 ? { enabled: true, connections: [] } : { error: "旧错误" },
      });
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Org/New")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /已连接/ }).textContent).toContain("1");
  });

  it("GitHub 长房名换行时撑开整行点击区，已连接卡片允许房名缩短", async () => {
    const name = "International-Service-Coordination-Long-Room-Name-345678901234";
    const rooms = Array.from({ length: 21 }, (_, i) => ({
      id: "area" + i,
      name: i === 1 ? name : "Project " + i,
      createdAt: "2026-01-01",
    }));
    const connection = { id: "c", repository: "Org/Repo", rooms: [rooms[1]] };
    mockServer(({ url }) => ({
      body:
        url === "/api/mail"
          ? { enabled: true, mailboxes: [] }
          : { enabled: true, connections: [connection] },
    }));
    render(
      <style>{readFileSync(path.join(import.meta.dirname, "styles/mail.css"), "utf8")}</style>,
    );
    render(
      <ConnectorsDialog
        base="http://hive"
        adminToken="t"
        roomId="area0"
        ownerName="rd"
        rooms={rooms}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    const chip = await screen.findByText("# " + name);
    // jsdom 不排版，直接核对限高、限宽实际生效的元素。
    expect.soft(getComputedStyle(chip.closest('[role="group"]')!).minWidth).toMatch(/^0(?:px)?$/);
    fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
    const list = screen.getByLabelText(name).closest("label")!.parentElement!;
    expect(getComputedStyle(list).gridAutoRows).toBe("max-content");
    expect(getComputedStyle(list).overflowY).toBe("auto");
  });

  it.each([
    { count: 3, index: 1, connected: false, next: "Org/2" },
    { count: 2, index: 1, connected: true, next: "Org/0" },
    { count: 1, index: 0, connected: false, next: "添加公开仓库" },
    { count: 1, index: 0, connected: true, next: "已连接" },
  ])(
    "GitHub 断开失败在原卡片提示并回焦，重试成功后回到 $next",
    async ({ count, index, connected, next }) => {
      let connections = Array.from({ length: count }, (_, i) => ({
        id: String(i),
        repository: "Org/" + i,
        rooms: [],
      }));
      let fail = true;
      mockServer(({ url, method }) => {
        if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
        if (method === "DELETE") {
          if (fail) {
            fail = false;
            return { status: 503, body: { error: "暂时无法断开" } };
          }
          connections = connections.filter(({ id }) => !url.endsWith("/" + id));
          return { body: { ok: true } };
        }
        return { body: { enabled: true, connections } };
      });
      renderDialog();
      const tab = await screen.findByRole("tab", { name: /已连接/ });
      fireEvent.click(connected ? tab : await screen.findByRole("button", { name: /GitHub/ }));
      const removed = "Org/" + index;
      const card = (await screen.findByText(removed)).closest("li")!;
      const trigger = within(card).getByRole("button", { name: "断开" });
      const disconnect = async () => {
        trigger.focus();
        fireEvent.click(trigger);
        const dialog = await screen.findByRole("alertdialog");
        fireEvent.click(within(dialog).getByRole("button", { name: "断开" }));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      };
      await disconnect();
      expect((await screen.findByRole("alert")).closest("li")).toBe(card);
      expect(document.activeElement).toBe(trigger);
      await disconnect();
      await waitFor(() => expect(screen.queryByText(removed)).toBeNull());
      expect(screen.queryByRole("alert")).toBeNull();
      const target = next.startsWith("Org/")
        ? within(screen.getByText(next).closest("li")!).getByRole("button", { name: "修改房间" })
        : connected
          ? tab
          : screen.getByRole("button", { name: next });
      expect(document.activeElement).toBe(target);
    },
  );

  it("GitHub 断开等待期间不能重复操作，失败后不抢回已移走的焦点", async () => {
    let release!: (reply: Reply) => void;
    const pending = new Promise<Reply>((resolve) => {
      release = resolve;
    });
    const calls = mockServer(({ url, method }) => {
      if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (method === "DELETE") return pending;
      return {
        body: { enabled: true, connections: [{ id: "c", repository: "Org/Repo", rooms: [] }] },
      };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    const trigger = await screen.findByRole("button", { name: "断开" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "断开" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const search = screen.getByRole("searchbox", { name: "搜索连接器" });
    search.focus();
    await act(async () => release({ status: 503, body: { error: "暂时无法断开" } }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(document.activeElement).toBe(search);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it.each(["直接保存", "勾选后复原"])(
    "GitHub 双窗口编辑时%s只提交实际变更，刷新失败仍显示合并结果",
    async (mode) => {
      const build = { id: "build", createdAt: "2026-01-01" };
      const ops = { id: "ops", createdAt: "2026-01-01" };
      const other = { id: "other", createdAt: "2026-01-01" };
      let saved = false;
      const calls = mockServer(({ url, method }) => {
        if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
        if (method === "PATCH") {
          saved = true;
          // 另一个窗口已取消 build、添加 other。
          return { body: { ok: true, rooms: [grant(other), grant(ops)] } };
        }
        if (saved) return { status: 503, body: { error: "读取失败" } };
        return {
          body: {
            enabled: true,
            connections: [{ id: "c", repository: "Org/Repo", rooms: [grant(build)] }],
          },
        };
      });
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
      fireEvent.click(await screen.findByRole("button", { name: "修改房间" }));
      if (mode === "勾选后复原") {
        fireEvent.click(screen.getByLabelText("build"));
        fireEvent.click(screen.getByLabelText("build"));
      }
      fireEvent.click(screen.getByLabelText("ops"));
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await screen.findByRole("alert");
      expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
        { add: [ops], remove: [] },
      ]);
      fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
      expect((screen.getByLabelText("build") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByLabelText("ops") as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/other/) as HTMLInputElement).checked).toBe(true);
    },
  );

  it("GitHub 撤销时授权已更新，刷新后保留其他选择，重试不会误删新授权", async () => {
    const build = grant({ id: "build", createdAt: "2026-01-01" });
    const ops = { id: "ops", createdAt: "2026-01-01" };
    const fresh = { ...build, grantId: "fresh" };
    let rooms = [build];
    const calls = mockServer(({ url, method }) => {
      if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (method === "PATCH") {
        if (rooms[0] === fresh) {
          rooms = [fresh, grant(ops)];
          return { body: { ok: true, rooms } };
        }
        rooms = [fresh];
        return { status: 409, body: { error: "授权已变更" } };
      }
      return { body: { enabled: true, connections: [{ id: "c", repository: "Org/Repo", rooms }] } };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    fireEvent.click(await screen.findByRole("button", { name: "修改房间" }));
    fireEvent.click(screen.getByLabelText("build"));
    fireEvent.click(screen.getByLabelText("ops"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toBe("授权已变更");
    await waitFor(() =>
      expect((screen.getByLabelText("build") as HTMLInputElement).checked).toBe(true),
    );
    expect((screen.getByLabelText("ops") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "修改房间" });
    expect(screen.getByText("# ops")).toBeTruthy();
    expect(screen.getByText("# build")).toBeTruthy();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { add: [ops], remove: [build] },
      { add: [ops], remove: [] },
    ]);
  });

  it("窗口变窄且原入口卸载，关闭连接器后回到房间列表按钮", async () => {
    mockServer(() => ({ body: { enabled: true, mailboxes: [], connections: [] } }));
    const entry = render(<button>连接器</button>);
    screen.getByRole("button", { name: "连接器" }).focus();
    const dialog = renderDialog();
    await screen.findByRole("dialog");
    entry.rerender(
      <header className="chat-header">
        <button className="mobile-only">打开房间列表</button>
      </header>,
    );
    dialog.unmount();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "打开房间列表" }));
  });

  it.each(["不重试", "先修改再重试", "先重试再修改", "修改中刷新到另一份授权"])(
    "GitHub 移除房间后刷新失败，%s不会写回旧授权",
    async (order) => {
      const build = { id: "build", createdAt: "2026-01-01" };
      const ops = { id: "ops", createdAt: "2026-01-01" };
      const other = { id: "other", createdAt: "2026-01-01" };
      let rooms = [build, ops];
      let reads = 0;
      const calls = mockServer(({ url, method, body }) => {
        if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
        if (method === "PATCH") {
          rooms = applyChanges(rooms, body as GithubRoomChanges);
          return { body: { ok: true, rooms: rooms.map(grant) } };
        }
        if (++reads === 2) return { status: 503, body: { error: "读取失败" } };
        return {
          body: {
            enabled: true,
            supportsRoomChanges: true,
            connections: [{ id: "c", repository: "Org/Repo", rooms: rooms.map(grant) }],
          },
        };
      });
      render(
        <ConnectorsDialog
          base="http://hive"
          adminToken="t"
          roomId="build"
          ownerName="rd"
          rooms={[build, ops, other].map((room) => ({ ...room, name: room.id }))}
          onClose={() => undefined}
        />,
      );
      fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
      const edit = () => fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
      const save = () => fireEvent.click(screen.getByRole("button", { name: "保存" }));
      const retry = async () => {
        const button = screen.getByRole("button", { name: "重试" });
        button.focus();
        fireEvent.click(button);
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
        expect.soft(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
      };
      await screen.findByText("# ops");
      edit();
      fireEvent.click(screen.getByLabelText("ops"));
      save();
      await screen.findByRole("alert");
      expect(rooms).toEqual([build]);
      expect.soft(screen.queryByText("# ops")).toBeNull();
      if (order === "先重试再修改") await retry();
      edit();
      fireEvent.click(screen.getByLabelText("other"));
      if (order === "修改中刷新到另一份授权") rooms = [];
      if (order === "先修改再重试" || order === "修改中刷新到另一份授权") await retry();
      expect.soft((screen.getByLabelText("ops") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByLabelText("other") as HTMLInputElement).checked).toBe(true);
      save();
      await screen.findByText("# other");
      expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
        { add: [], remove: [grant(ops)] },
        { add: [other], remove: [] },
      ]);
      expect(rooms).toEqual(order === "修改中刷新到另一份授权" ? [other] : [build, other]);
    },
  );

  it.each(["新增", "断开"])(
    "GitHub %s成功但刷新失败，保留写入结果，重试只刷新列表",
    async (action) => {
      let connected = action === "断开";
      let reads = 0;
      const connection = {
        id: "c",
        repository: "Org/Repo",
        repositoryId: 12,
        rooms: [{ id: "build", createdAt: "2026-01-01" }],
      };
      const calls = mockServer(({ url, method }) => {
        if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
        if (method !== "GET") {
          connected = method === "POST";
          return { body: connected ? connection : { ok: true } };
        }
        if (++reads === 2) return { status: 503, body: { error: "读取失败" } };
        return { body: { enabled: true, connections: connected ? [connection] : [] } };
      });
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
      if (connected) {
        fireEvent.click(await screen.findByRole("button", { name: "断开" }));
        fireEvent.click(
          within(await screen.findByRole("alertdialog")).getByRole("button", { name: "断开" }),
        );
      } else {
        fireEvent.click(screen.getByRole("button", { name: "添加公开仓库" }));
        fireEvent.change(screen.getByLabelText("公开仓库"), { target: { value: "Org/Repo" } });
        fireEvent.click(screen.getByLabelText("build"));
        fireEvent.click(screen.getByRole("button", { name: "验证并连接" }));
      }
      const alert = await screen.findByRole("alert");
      expect(!!screen.queryByText("Org/Repo")).toBe(connected);
      expect(alert.textContent).toContain("已保存");
      fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
      expect(reads).toBe(3);
    },
  );

  it.each([true, false])("GitHub 断开时切页共享等待和错误，已连接页起步 %s", async (list) => {
    let release!: (reply: Reply) => void;
    const pending = new Promise<Reply>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const connections = ["First", "Second"].map((name) => ({
      id: name,
      repository: "Org/" + name,
      rooms: [],
    }));
    const calls = mockServer(({ url, method }) => {
      if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (method === "DELETE") {
        if (++attempts === 1) return pending;
        connections.pop();
        return { body: { ok: true } };
      }
      return { body: { enabled: true, connections } };
    });
    renderDialog();
    const goTo = async (connected: boolean) => {
      const tab = screen.getByRole("tab", { name: connected ? /已连接/ : /全部连接器/ });
      tab.focus();
      fireEvent.click(tab);
      if (!connected) {
        const entry = await screen.findByRole("button", { name: /GitHub/ });
        entry.focus();
        fireEvent.click(entry);
      }
      expect(document.activeElement).toBe(tab);
      return (await screen.findByText("Org/Second")).closest("li")!;
    };
    const disconnect = async (target: HTMLElement) => {
      fireEvent.click(within(target).getByRole("button", { name: "断开" }));
      fireEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "断开" }),
      );
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    };
    await disconnect(await goTo(list));
    await waitFor(() => expect(attempts).toBe(1));
    const card = await goTo(!list);
    const trigger = within(card).getByRole("button", { name: "断开" });
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    expect(trigger.textContent).toBe("断开中…");
    expect(
      (within(card).getByRole("button", { name: "修改房间" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(trigger);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(attempts).toBe(1);
    const search = screen.getByRole("searchbox", { name: "搜索连接器" });
    search.focus();
    await act(async () => release({ status: 503, body: { error: "暂时无法断开" } }));
    expect(within(card).getByRole("alert").textContent).toBe("暂时无法断开");
    expect(document.activeElement).toBe(search);
    const back = await goTo(list);
    expect(within(back).getByRole("alert").textContent).toBe("暂时无法断开");
    await disconnect(back);
    await waitFor(() => expect(screen.queryByText("Org/Second")).toBeNull());
    expect(screen.getByText("Org/First")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(
      Array(2).fill("/api/github/connections/Second"),
    );
  });

  it("GitHub 断开时切页聚焦等待中的卡片，删除后返回已连接页签", async () => {
    let release!: (reply: Reply) => void;
    const pending = new Promise<Reply>((resolve) => {
      release = resolve;
    });
    const connections = [{ id: "c", repository: "Org/Repo", rooms: [] }];
    const calls = mockServer(({ url, method }) => {
      if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (method === "DELETE") return pending;
      return { body: { enabled: true, connections } };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    fireEvent.click(await screen.findByRole("button", { name: "断开" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "断开" }),
    );
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    const tab = screen.getByRole("tab", { name: /已连接/ });
    fireEvent.click(tab);
    screen.getByRole("button", { name: "断开" }).focus();
    connections.pop();
    await act(async () => release({ body: { ok: true } }));
    expect(screen.queryByText("Org/Repo")).toBeNull();
    expect(document.activeElement).toBe(tab);
  });

  describe("GitHub 保存确认", () => {
    const build = grant({ id: "build", createdAt: "2026-01-01" });
    const ops = { id: "ops", createdAt: "2026-01-01" };
    const list = (rooms: GithubRoom[], id = "c") => ({
      body: { enabled: true, connections: [{ id, repository: "Org/Repo", rooms }] },
    });
    const open = async (handler: (route: Route) => Reply | Promise<Reply>) => {
      const calls = mockServer((route) =>
        route.url === "/api/mail" ? { body: { enabled: true, mailboxes: [] } } : handler(route),
      );
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
      fireEvent.click(await screen.findByRole("button", { name: "修改房间" }));
      return () => calls.filter((r) => r.method === "PATCH").map((r) => r.body);
    };
    const box = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
    const save = () => screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;

    it.each(["保存", "回读"])("慢%s期间焦点留在弹窗，主动移焦后不被抢回", async (phase) => {
      let release!: (reply: Reply) => void;
      const pending = new Promise<Reply>((resolve) => {
        release = resolve;
      });
      let sent = false;
      const writes = await open(({ method }) => {
        if (method === "GET") return sent && phase === "回读" ? pending : list([build]);
        sent = true;
        if (phase === "回读") throw new TypeError("NetworkError");
        return pending;
      });
      fireEvent.click(box("ops"));
      save().focus();
      await act(async () => fireEvent.click(save()));
      const dialog = screen.getByRole("dialog");
      expect(document.activeElement).toBe(dialog);
      expect(save().disabled).toBe(true);
      fireEvent.submit(save().form!);
      expect(writes()).toHaveLength(1);
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "返回连接器" }));
      const search = screen.getByRole("searchbox", { name: "搜索连接器" });
      search.focus();
      await act(async () =>
        release(phase === "回读" ? list([build, grant(ops)]) : { status: 503, body: {} }),
      );
      expect(screen.getByRole("alert").textContent).toContain("未收到保存确认");
      expect(document.activeElement).toBe(search);
    });

    it("旧服务的空授权列表也只读，不能发起修改", async () => {
      const writes = await open(() => list([]));
      expect(box("ops").disabled).toBe(true);
      expect(screen.getByRole("alert").textContent).toContain("更新 SuperHive 服务端");
      expect(save().disabled).toBe(true);
      fireEvent.submit(save().form!);
      expect(writes()).toHaveLength(0);
    });

    it("新服务清空授权后刷新失败，仍能重新添加房间", async () => {
      let saved = false;
      const writes = await open(({ method }) => {
        if (method === "GET")
          return saved
            ? { status: 503, body: {} }
            : { body: { ...list([build]).body, supportsRoomChanges: true } };
        const rooms = saved ? [grant(ops)] : [];
        saved = true;
        return { body: { ok: true, rooms } };
      });
      fireEvent.click(box("build"));
      fireEvent.click(save());
      fireEvent.click(await screen.findByRole("button", { name: "修改房间" }));
      expect(box("ops").disabled).toBe(false);
      fireEvent.click(box("ops"));
      fireEvent.click(save());
      await screen.findByRole("button", { name: "修改房间" });
      expect(writes()).toEqual([
        { add: [], remove: [build] },
        { add: [ops], remove: [] },
      ]);
    });

    it.each(["断网", "网关错误", "取消再打开", "响应缺少授权"])(
      "新增已落库但%s，再次取消时撤销实际授权",
      async (mode) => {
        let added = false;
        const writes = await open(({ method }) => {
          if (method === "GET") return list(added ? [build, grant(ops)] : [build]);
          if (added) return { body: { ok: true, rooms: [build] } };
          added = true;
          if (mode === "网关错误") return { status: 503, body: {} };
          if (mode === "响应缺少授权") return { body: { ok: true } };
          throw new TypeError("NetworkError");
        });
        fireEvent.click(box("ops"));
        fireEvent.click(save());
        const notice = (await screen.findByRole("alert")).textContent;
        if (mode === "取消再打开") {
          fireEvent.click(screen.getByRole("button", { name: "取消" }));
          fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
        }
        expect(box("ops").checked).toBe(true);
        fireEvent.click(box("ops"));
        fireEvent.click(save());
        await screen.findByRole("button", { name: "修改房间" });
        expect(writes()).toEqual([
          { add: [ops], remove: [] },
          { add: [], remove: [grant(ops)] },
        ]);
        expect(notice).toContain("未收到保存确认");
      },
    );

    it("撤销后丢响应，核对期间禁用编辑，再勾选时明确新增", async () => {
      let release!: (reply: Reply) => void;
      const verifying = new Promise<Reply>((resolve) => {
        release = resolve;
      });
      let removed = false;
      const writes = await open(({ method }) => {
        if (method === "GET") return removed ? verifying : list([build, grant(ops)]);
        if (removed) return { body: { ok: true, rooms: [build, grant(ops)] } };
        removed = true;
        throw new TypeError("NetworkError");
      });
      fireEvent.click(box("ops"));
      await act(async () => fireEvent.click(save()));
      expect(box("ops").disabled).toBe(true);
      expect(save().disabled).toBe(true);
      await act(async () => release(list([build])));
      expect(box("ops").checked).toBe(false);
      fireEvent.click(box("ops"));
      fireEvent.click(save());
      await screen.findByRole("button", { name: "修改房间" });
      expect(writes()).toEqual([
        { add: [], remove: [grant(ops)] },
        { add: [ops], remove: [] },
      ]);
    });

    it.each(["原页", "切页", "取消表单"])("连续读取失败，%s不能用旧授权保存", async (mode) => {
      let reads = 0;
      const writes = await open(({ method }) => {
        if (method === "PATCH") throw new TypeError("NetworkError");
        if (++reads === 1) return list([build]);
        if (reads < 4) return { status: 503, body: {} };
        return list([build, grant(ops)]);
      });
      fireEvent.click(box("ops"));
      save().focus();
      fireEvent.click(save());
      const retry = await screen.findByRole("button", { name: "重试" });
      expect(document.activeElement).toBe(retry);
      expect(box("ops").checked).toBe(true);
      expect(box("ops").disabled).toBe(true);
      expect(save().disabled).toBe(true);
      if (mode === "切页") fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
      if (mode === "取消表单") {
        const cancel = screen.getByRole("button", { name: "取消" });
        cancel.focus();
        fireEvent.click(cancel);
        expect(document.activeElement).toBe(retry);
      }
      await act(async () => fireEvent.click(retry));
      expect(screen.getByRole("alert").textContent).toContain("无法确认房间授权");
      if (mode !== "原页")
        expect(
          (screen.getByRole("button", { name: "修改房间" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      await act(async () => fireEvent.click(retry));
      if (mode !== "原页") fireEvent.click(screen.getByRole("button", { name: "修改房间" }));
      expect(box("ops").checked).toBe(true);
      expect(save().disabled).toBe(false);
      expect(writes()).toHaveLength(1);
    });

    it.each(["断开", "同名重连", "刷新重试"])(
      "另一窗口%s，表单卸载后仍能看到未保存提示",
      async (mode) => {
        let reads = 0;
        const writes = await open(({ method }) => {
          if (method === "PATCH") return { status: 409, body: { error: "授权已变更" } };
          if (++reads === 1) return list([build]);
          if (reads === 2 && mode === "刷新重试") return { status: 503, body: {} };
          if (mode === "断开") return { body: { enabled: true, connections: [] } };
          return list([build], "replacement");
        });
        fireEvent.click(box("ops"));
        fireEvent.click(save());
        if (mode === "刷新重试")
          fireEvent.click(await screen.findByRole("button", { name: "重试" }));
        const dismiss = await screen.findByRole("button", { name: "关闭提示" });
        expect(screen.queryByLabelText("公开仓库")).toBeNull();
        expect(screen.getByRole("alert").textContent).toContain("本次修改未保存");
        expect(writes()).toHaveLength(1);
        fireEvent.click(dismiss);
        expect(screen.queryByRole("alert")).toBeNull();
      },
    );

    it("旧服务缺少授权 ID 时保留选择并提示更新", async () => {
      const writes = await open(() => list([{ id: build.id, createdAt: build.createdAt }, ops]));
      expect(box("build").disabled).toBe(true);
      expect(box("build").checked && box("ops").checked).toBe(true);
      expect(screen.getByRole("alert").textContent).toContain("更新 SuperHive 服务端");
      expect(save().disabled).toBe(true);
      fireEvent.submit(save().form!);
      expect(writes()).toEqual([]);
    });

    it("第 501 个房间显示上限，移除一个后可以保存", async () => {
      const grants = Array.from({ length: 499 }, (_, i) => grant({ ...ops, id: "extra-" + i }));
      const writes = await open(() => list([build, ...grants]));
      expect(screen.getByText("已选 500 / 500 个房间")).toBeTruthy();
      fireEvent.click(box("ops"));
      expect(screen.getByText("已选 501 / 500 个房间")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toContain("500 个房间");
      expect(save().disabled).toBe(true);
      fireEvent.submit(save().form!);
      expect(writes()).toEqual([]);
      fireEvent.click(box("build"));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(save().disabled).toBe(false);
    });
  });

  it("GitHub 修改失败后键盘可直接重试", async () => {
    let release!: (reply: Reply) => void;
    const pending = new Promise<Reply>((resolve) => {
      release = resolve;
    });
    mockServer(({ url, method }) => {
      if (url === "/api/mail") return { body: { enabled: true, mailboxes: [] } };
      if (method === "PATCH") return pending;
      return {
        body: {
          enabled: true,
          supportsRoomChanges: true,
          connections: [{ id: "c", repository: "Org/Repo", rooms: [] }],
        },
      };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    const edit = await screen.findByRole("button", { name: "修改房间" });
    edit.focus();
    fireEvent.click(edit);
    expect.soft(document.activeElement).toBe(screen.getByLabelText("公开仓库"));
    fireEvent.click(screen.getByLabelText("build"));
    const save = screen.getByRole("button", { name: "保存" });
    save.focus();
    fireEvent.click(save);
    // jsdom 不会像浏览器那样在按钮禁用时主动失焦。
    save.blur();
    await act(async () => release({ status: 503, body: { error: "保存失败" } }));
    expect(screen.getByRole("alert").textContent).toBe("未收到保存确认，请核对房间授权后再保存。");
    expect(document.activeElement).toBe(save);
  });

  it("目录里选一个邮箱进入详情页连接：填错家的地址当场提示，连上后列在详情和目录里；能搜索", async () => {
    let mailboxes: Mailbox[] = [];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/build/mail") {
        mailboxes = [qq];
        return { status: 201, body: qq };
      }
      return { body: {} };
    });
    renderDialog();
    expect(await screen.findByRole("heading", { name: "连接器" })).toBeTruthy();
    // 标题先出现，目录要等邮箱列表返回后才渲染。
    const group = await screen.findByRole("list", { name: "邮箱" });
    expect(
      within(group)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringContaining("QQ 邮箱"),
      expect.stringContaining("网易邮箱"),
      expect.stringContaining("Gmail"),
    ]);
    fireEvent.click(within(group).getByRole("button", { name: /QQ 邮箱/ }));
    // 还没连过：详情页直接给连接表单，带介绍；整页就是这张表单，没有「取消」，用左上角返回
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    expect(screen.getByText(/让 Agent 帮你查邮件/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("邮箱地址"));
    expect(screen.getByRole("link", { name: "怎么生成授权码" }).getAttribute("href")).toContain(
      "mail.qq.com",
    );
    const connect = screen.getByRole("button", { name: "连接 QQ 邮箱" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("邮箱地址"), { target: { value: "rd@163.com" } });
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "abcdefgh" } });
    expect(screen.getByText(/这里只能填 qq.com/)).toBeTruthy();
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("邮箱地址"), { target: { value: "bot@qq.com" } });
    expect(connect.disabled).toBe(false);
    fireEvent.click(connect);
    // 连上后留在详情页，列出已连接的账号；目录里的卡片标上「已连接 1」
    const done = await screen.findByRole("list", { name: "已连接的账号" });
    expect(within(done).getByText("bot@qq.com")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回连接器" }));
    expect(
      within(screen.getByRole("list", { name: "邮箱" })).getByRole("button", { name: /QQ 邮箱/ })
        .textContent,
    ).toContain("已连接 1");
    // 搜索
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索连接器" }), {
      target: { value: "gmail" },
    });
    expect(
      within(screen.getByRole("list", { name: "邮箱" })).getAllByRole("listitem"),
    ).toHaveLength(1);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索连接器" }), {
      target: { value: "github" },
    });
    expect(screen.getByRole("button", { name: /GitHub/ })).toBeTruthy();
    expect(calls.find((call) => call.url === "/api/rooms/build/mail")?.body).toEqual({
      channel: "qqmail",
      ownerName: "rd",
      address: "bot@qq.com",
      password: "abcdefgh",
    });
  });

  it("搜索框的「清除」和打字一样：关掉详情、从「已连接」切回「全部连接器」", async () => {
    mockServer(() => ({ body: { enabled: true, mailboxes: [qq] } }));
    renderDialog();
    const search = (await screen.findByRole("searchbox", {
      name: "搜索连接器",
    })) as HTMLInputElement;
    await screen.findByRole("list", { name: "邮箱" });
    fireEvent.change(search, { target: { value: "qq" } });
    // 有字时切到「已连接」，再点「清除」：回到「全部连接器」，框里清空
    fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
    expect(screen.getByRole("tab", { name: /已连接/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(search.value).toBe("");
    expect(screen.getByRole("tab", { name: /全部连接器/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    // 在详情页里清除：详情关上，回到目录
    fireEvent.change(search, { target: { value: "qq" } });
    fireEvent.click(
      within(screen.getByRole("list", { name: "邮箱" })).getByRole("button", { name: /QQ 邮箱/ }),
    );
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.queryByRole("heading", { name: "QQ 邮箱" })).toBeNull();
    expect(screen.getByRole("list", { name: "邮箱" })).toBeTruthy();
  });

  it("已有账号：标题只留一行，「连接另一个账号」进得了表单，取消回到账号列表，连上后列出两个", async () => {
    const second: Mailbox = {
      ...qq,
      id: "33333333-3333-4333-8333-333333333333",
      address: "ops@foxmail.com",
    };
    let mailboxes: Mailbox[] = [qq];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/build/mail") {
        mailboxes = [qq, second];
        return { status: 201, body: second };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(
      within(await screen.findByRole("list", { name: "邮箱" })).getByRole("button", {
        name: /QQ 邮箱/,
      }),
    );
    // 连过的先看账号列表：没有大段介绍和醒目的主按钮
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    expect(screen.queryByText(/让 Agent 帮你查邮件/)).toBeNull();
    expect(screen.queryByRole("button", { name: "连接账号" })).toBeNull();
    expect(
      within(screen.getByRole("list", { name: "已连接的账号" })).getByText("bot@qq.com"),
    ).toBeTruthy();
    const add = screen.getByRole("button", { name: "连接另一个账号" });
    expect(add.className).not.toContain("btn-primary");

    fireEvent.click(add);
    const address = screen.getByLabelText("邮箱地址") as HTMLInputElement;
    expect(address.value).toBe("");
    expect(address.readOnly).toBe(false);
    expect(document.activeElement).toBe(address);
    expect(screen.getByRole("heading", { name: "连接另一个账号" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "已连接的账号" })).toBeNull();
    fireEvent.change(address, { target: { value: "half@qq" } });

    // 取消：回到账号列表，焦点回到「连接另一个账号」；再进来表单是空的
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(screen.getByRole("list", { name: "已连接的账号" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "连接另一个账号" })),
    );
    fireEvent.click(screen.getByRole("button", { name: "连接另一个账号" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("邮箱地址"), {
      target: { value: "ops@foxmail.com" },
    });
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "abcdefgh" } });
    fireEvent.click(screen.getByRole("button", { name: "连接 QQ 邮箱" }));
    const list = await screen.findByRole("list", { name: "已连接的账号" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("ops@foxmail.com")).toBeTruthy();
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(calls.find((call) => call.url === "/api/rooms/build/mail")?.body).toMatchObject({
      channel: "qqmail",
      address: "ops@foxmail.com",
    });
  });

  it("更新授权码走同一张表单：地址不能改、能取消；从哪进来就回到哪", async () => {
    const broken: Mailbox = {
      ...qq,
      roomId: "ops",
      roomName: "ops",
      status: "error",
      detail: "邮箱登录失败",
      detailText: { key: "error.mail.authFailed" },
    };
    let mailboxes: Mailbox[] = [broken];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/ops/mail") {
        mailboxes = [qq];
        return { status: 201, body: qq };
      }
      return { body: {} };
    });
    renderDialog();

    // 详情页里点：取消回到这个连接器的账号列表
    fireEvent.click(
      within(await screen.findByRole("list", { name: "邮箱" })).getByRole("button", {
        name: /QQ 邮箱/,
      }),
    );
    const detailCard = within(screen.getByRole("list", { name: "已连接的账号" })).getByRole(
      "listitem",
    );
    fireEvent.click(within(detailCard).getByRole("button", { name: "更新授权码" }));
    const address = screen.getByLabelText("邮箱地址") as HTMLInputElement;
    expect(address.value).toBe("bot@qq.com");
    expect(address.readOnly).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("授权码"));
    expect(screen.getByRole("heading", { name: "更新授权码" })).toBeTruthy();
    // 绑定的房间和提醒都保留，不再讲「连上之后先在哪个房间可用」
    expect(screen.queryByText("连上之后")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(screen.getByRole("list", { name: "已连接的账号" })).toBeTruthy();

    // 「已连接」页里点：取消回到「已连接」
    fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
    const card = () =>
      within(screen.getByRole("list", { name: "已连接的连接器" })).getByRole("listitem");
    fireEvent.click(within(card()).getByRole("button", { name: "更新授权码" }));
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("list", { name: "已连接的连接器" })).toBeTruthy();

    // 再进来填好提交：发到原来的提醒房间，成功后也回到「已连接」
    fireEvent.click(within(card()).getByRole("button", { name: "更新授权码" }));
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "newcode1" } });
    fireEvent.click(screen.getByRole("button", { name: "更新授权码" }));
    await waitFor(() =>
      expect(within(card()).getByText("正常", { selector: ".im-health" })).toBeTruthy(),
    );
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(calls.find((call) => call.url === "/api/rooms/ops/mail")?.body).toEqual({
      channel: "qqmail",
      ownerName: "rd",
      address: "bot@qq.com",
      password: "newcode1",
    });
  });

  it("卡片上改绑定房间、关提醒；授权码失效时按钮是「更新授权码」", async () => {
    const broken: Mailbox = {
      ...qq,
      id: "22222222-2222-4222-8222-222222222222",
      channel: "gmail",
      address: "bot@gmail.com",
      status: "error",
      detail: "邮箱登录失败",
      detailText: { key: "error.mail.authFailed" },
    };
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq, broken] } };
      return { body: qq };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const [first, second] = within(
      await screen.findByRole("list", { name: "已连接的连接器" }),
    ).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(within(first).getByText("正常")).toBeTruthy();
    fireEvent.click(within(first).getByRole("combobox", { name: "新邮件提醒" }));
    fireEvent.click(await screen.findByRole("option", { name: /不提醒/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").at(-1)).toMatchObject({
        url: `/api/mail/${qq.id}`,
        body: { notify: "off" },
      }),
    );
    // 提醒房间不能直接移除；再加一个可用房间
    expect(within(first).queryByRole("button", { name: /不再在 #build 里用/ })).toBeNull();
    fireEvent.click(within(first).getByRole("combobox", { name: "添加可用房间" }));
    fireEvent.click(await screen.findByRole("option", { name: "# ops" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").at(-1)).toMatchObject({
        url: `/api/mail/${qq.id}`,
        body: { rooms: ["build", "ops"] },
      }),
    );
    expect(within(second).getByText("需要更新授权码", { selector: ".im-health" })).toBeTruthy();
    fireEvent.click(within(second).getByRole("button", { name: "更新授权码" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("bot@gmail.com");
    expect(screen.getByRole("heading", { name: "Gmail" })).toBeTruthy();
  });

  it("断开用统一的确认弹窗：Esc 只关确认框、不连带关面板；确认后才断开", async () => {
    let mailboxes: Mailbox[] = [qq];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.method === "DELETE") {
        mailboxes = [];
        return { body: { ok: true } };
      }
      return { body: {} };
    });
    const onClose = vi.fn();
    renderDialog(onClose);
    // 打开时焦点在搜索框
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "搜索连接器" })),
    );
    // 分类和设置面板一样是标签页：方向键切换，焦点跟着走
    const tablist = await screen.findByRole("tablist", { name: "连接器分类" });
    const allTab = within(tablist).getByRole("tab", { name: /全部连接器/ });
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(allTab, { key: "ArrowDown" });
    const connectedTab = within(tablist).getByRole("tab", { name: /已连接/ });
    await waitFor(() => expect(document.activeElement).toBe(connectedTab));
    expect(connectedTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "已连接" })).toBeTruthy();
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    fireEvent.click(within(card).getByRole("button", { name: "断开" }));
    const confirm = await screen.findByRole("alertdialog", { name: "断开 bot@qq.com？" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(confirm.isConnected).toBe(false);

    fireEvent.click(within(card).getByRole("button", { name: "断开" }));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "断开" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "DELETE")?.url).toBe(`/api/mail/${qq.id}`),
    );
    expect(await screen.findByText("还没有连接任何服务。")).toBeTruthy();
    // 面板本身照常用 Esc 关
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("关上后焦点回到打开它的按钮", async () => {
    mockServer(() => ({ body: { enabled: true, mailboxes: [] } }));
    const opener = document.createElement("button");
    opener.textContent = "连接器";
    document.body.append(opener);
    opener.focus();
    const view = renderDialog();
    await screen.findByRole("heading", { name: "连接器" });
    expect(document.activeElement).not.toBe(opener);
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("授权码解不开（本机密钥换过）和失效一样：标「需要更新授权码」，给「更新授权码」", async () => {
    const unreadable: Mailbox = {
      ...qq,
      status: "error",
      detail: "保存的授权码解不开了",
      detailText: { key: "error.mail.secretUnreadable" },
    };
    mockServer(() => ({ body: { enabled: true, mailboxes: [unreadable] } }));
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    expect(within(card).getByText("需要更新授权码", { selector: ".im-health" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "更新授权码" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("bot@qq.com");
    expect(connectorIssueCount([unreadable])).toBe(1);
  });

  it("入口计数只算授权码失效的：断线会自己重连，不算", () => {
    const broken = (key: string): Mailbox => ({
      ...qq,
      status: "error",
      detail: "x",
      detailText: { key },
    });
    expect(connectorIssueCount(undefined)).toBe(0);
    expect(
      connectorIssueCount([
        qq,
        broken("error.mail.authFailed"),
        broken("error.mail.disconnected"),
        { ...qq, status: "connecting" },
      ]),
    ).toBe(1);
  });

  it("整个收件箱标为已读：先确认写明邮箱和封数；做完数字跟着变、房间里的卡片跟着查；能撤销；没标完写明停在哪、接着标只照原来数的", async () => {
    let unread = 12;
    let lastMark: { seen: boolean; done: number; at: string } | undefined;
    let failNext = false;
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url === `/api/mail/${qq.id}/unread`)
        return { body: { validity: "7", unread, upTo: 500, ...(lastMark ? { lastMark } : {}) } };
      if (route.url === `/api/mail/${qq.id}/mark`) {
        // 服务端改完先给房主的网页推 mail.flags.changed（use-room-connection 转成这个事件），再回结果
        emitMailFlagsChanged(qq.address);
        const undo = (route.body as { undo?: boolean }).undo;
        if (undo) {
          const done = lastMark!.done;
          unread += done;
          lastMark = undefined;
          return { body: { mailbox: qq.address, validity: "7", seen: false, total: done, done } };
        }
        if (failNext) {
          failNext = false;
          unread -= 5;
          return {
            body: {
              mailbox: qq.address,
              validity: "7",
              seen: true,
              total: 12,
              done: 5,
              stoppedAt: "106",
              error: { key: "error.mail.markStopped", params: { error: "连接断了" } },
            },
          };
        }
        const done = unread;
        unread = 0;
        lastMark = { seen: true, done, at: new Date().toISOString() };
        return {
          body: { mailbox: qq.address, validity: "7", seen: true, total: done, done, unread: 0 },
        };
      }
      return { body: {} };
    });
    const changed: string[] = [];
    const stop = onMailFlagsChanged((mailbox) => changed.push(mailbox));
    try {
      renderDialog();
      fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
      const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
        "listitem",
      );
      expect(await within(card).findByText("收件箱有 12 封未读")).toBeTruthy();

      // 先确认：标题写明哪个邮箱、多少封；取消就什么都不改
      fireEvent.click(within(card).getByRole("button", { name: "全部标为已读" }));
      let confirm = await screen.findByRole("alertdialog", {
        name: "把 bot@qq.com 的 12 封未读全部标为已读？",
      });
      expect(confirm.textContent).toContain("只改收件箱");
      fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls.some((call) => call.url.endsWith("/mark"))).toBe(false);

      const counts = () => calls.filter((call) => call.url.endsWith("/unread")).length;
      const countedBefore = counts();
      fireEvent.click(within(card).getByRole("button", { name: "全部标为已读" }));
      confirm = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirm).getByRole("button", { name: "全部标为已读" }));
      expect(await within(card).findByText("收件箱没有未读")).toBeTruthy();
      // 只标数的时候已经在的：带上那时最大的未读 UID 和 UIDVALIDITY
      expect(calls.find((call) => call.url.endsWith("/mark"))).toEqual({
        method: "POST",
        url: `/api/mail/${qq.id}/mark`,
        body: { all: true, upTo: 500, validity: "7" },
      });
      // 房间里的卡片靠服务端推的事件重新查，这一页自己不再另外通知；做的时候推来的事件不数，做完只数一次
      expect(changed).toEqual(["bot@qq.com"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(counts()).toBe(countedBefore + 1);
      expect(within(card).getByText(/把 12 封标为已读/)).toBeTruthy();
      expect(within(card).queryByRole("button", { name: "全部标为已读" })).toBeNull();

      // 撤销：把刚才那批改回未读；带上卡片上显示的那一次的时间
      const shownAt = lastMark!.at;
      fireEvent.click(within(card).getByRole("button", { name: "撤销这次" }));
      expect(await within(card).findByText("收件箱有 12 封未读")).toBeTruthy();
      expect(calls.filter((call) => call.url.endsWith("/mark")).at(-1)?.body).toEqual({
        undo: true,
        at: shownAt,
      });
      expect(within(card).queryByRole("button", { name: "撤销这次" })).toBeNull();
      expect(changed).toEqual(["bot@qq.com", "bot@qq.com"]);

      // 中途断了：写明标好几封；「接着标」还是照原来数的那些（upTo 不变）
      failNext = true;
      fireEvent.click(within(card).getByRole("button", { name: "全部标为已读" }));
      fireEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "全部标为已读",
        }),
      );
      expect(await within(card).findByText("没标完：12 封里标好了 5 封")).toBeTruthy();
      // 停在哪封（邮件 id）对人没用，不写
      expect(card.textContent).not.toContain("106");
      expect(within(card).getByText(/邮箱服务器没改成：连接断了/)).toBeTruthy();
      expect(within(card).getByText("收件箱有 7 封未读")).toBeTruthy();
      expect(within(card).queryByRole("button", { name: "全部标为已读" })).toBeNull();
      fireEvent.click(within(card).getByRole("button", { name: "接着标" }));
      expect(await within(card).findByText("收件箱没有未读")).toBeTruthy();
      expect(within(card).queryByText(/没标完/)).toBeNull();
      expect(calls.filter((call) => call.url.endsWith("/mark")).at(-1)?.body).toEqual({
        all: true,
        upTo: 500,
        validity: "7",
      });

      // 别处（另一台设备、Agent）改了：大小写不同也算同一个邮箱，重新数
      unread = 3;
      emitMailFlagsChanged("BOT@qq.com");
      expect(await within(card).findByText("收件箱有 3 封未读")).toBeTruthy();
    } finally {
      stop();
    }
  });

  it("撤销断在半路：写「没撤完」、给「接着撤销」，绝不给「接着标」；面板重开也能接着撤", async () => {
    let unread = 0;
    let lastMark: { seen: boolean; done: number; at: string; undoStopped?: boolean } | undefined = {
      seen: true,
      done: 12,
      at: new Date().toISOString(),
    };
    let failUndo = true;
    const firstAt = lastMark!.at;
    const stoppedAt = "2026-12-14T08:00:00.000Z";
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread"))
        return { body: { validity: "7", unread, upTo: 500, ...(lastMark ? { lastMark } : {}) } };
      if (route.url.endsWith("/mark")) {
        if (failUndo) {
          failUndo = false;
          unread = 5;
          lastMark = { seen: true, done: 7, at: stoppedAt, undoStopped: true };
          return {
            body: {
              mailbox: qq.address,
              validity: "7",
              seen: false,
              total: 12,
              done: 5,
              stoppedAt: "106",
              error: { key: "error.mail.markRefused" },
            },
          };
        }
        unread = 12;
        lastMark = undefined;
        return {
          body: {
            mailbox: qq.address,
            validity: "7",
            seen: false,
            total: 12,
            done: 12,
            previous: 5,
          },
        };
      }
      return { body: {} };
    });
    const view = renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    let card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    fireEvent.click(await within(card).findByRole("button", { name: "撤销这次" }));
    expect(await within(card).findByText("没撤完：12 封里改回了 5 封")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "接着标" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "全部标为已读" })).toBeNull();
    expect(card.textContent).not.toContain("标好了");

    // 关了面板再打开：没撤完的那几封照样能接着撤
    view.unmount();
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    expect(await within(card).findByText("撤销没做完：还有 7 封没改回未读")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "接着撤销" }));
    expect(await within(card).findByText("收件箱有 12 封未读")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /撤销/ })).toBeNull();
    // 两次都只发撤销，从来没有发过整箱标已读；各自带上当时显示的那一次
    expect(calls.filter((call) => call.url.endsWith("/mark")).map((call) => call.body)).toEqual([
      { undo: true, at: firstAt },
      { undo: true, at: stoppedAt },
    ]);
  });

  it("撤销时最上面那次已经换了（Agent 刚改过）：不撤，写明原因，重新数后显示新的那次，再点撤的是它", async () => {
    const ownerMark = { seen: true, done: 12, at: "2026-12-14T08:00:00.000Z" };
    const agentMark = { seen: false, done: 1, at: "2026-12-14T08:05:00.000Z", agent: "helper" };
    let lastMark: typeof ownerMark | typeof agentMark | undefined = ownerMark;
    let unread = 0;
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread"))
        return { body: { validity: "7", unread, upTo: 500, ...(lastMark ? { lastMark } : {}) } };
      if (route.url.endsWith("/mark")) {
        const body = route.body as { undo: true; at?: string };
        if (body.at !== lastMark?.at) {
          return {
            status: 409,
            body: { error: "上一次已经变了，这次没撤。", code: "MAIL_UNDO_CHANGED" },
          };
        }
        lastMark = lastMark === agentMark ? ownerMark : undefined;
        unread = lastMark ? 0 : 12;
        return {
          body: { mailbox: qq.address, validity: "7", seen: true, total: 1, done: 1, unread },
        };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    expect(await within(card).findByText(/把 12 封标为已读/)).toBeTruthy();

    // 面板开着的时候 Agent 改回了 1 封（还没收到推送）：点撤销带的是房主那次，服务端不撤
    lastMark = agentMark;
    unread = 1;
    fireEvent.click(within(card).getByRole("button", { name: "撤销这次" }));
    expect((await within(card).findByRole("alert")).textContent).toContain("上一次已经变了");
    expect(await within(card).findByText(/helper 把 1 封改回未读/)).toBeTruthy();
    expect(within(card).getByText("收件箱有 1 封未读")).toBeTruthy();

    // 再点撤的是现在显示的 Agent 那次，撤完露出房主那次
    fireEvent.click(within(card).getByRole("button", { name: "撤销这次" }));
    expect(await within(card).findByText(/把 12 封标为已读/)).toBeTruthy();
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(calls.filter((call) => call.url.endsWith("/mark")).map((call) => call.body)).toEqual([
      { undo: true, at: ownerMark.at },
      { undo: true, at: agentMark.at },
    ]);
  });

  it("没撤完的那次已经不在最上面了（Agent 又改了几封）：不再给「接着撤销」，显示最上面那次", async () => {
    const stopped = {
      seen: true,
      done: 7,
      at: "2026-12-14T08:00:00.000Z",
      undoStopped: true,
    };
    const agentMark = { seen: true, done: 2, at: "2026-12-14T08:05:00.000Z", agent: "helper" };
    let lastMark: Record<string, unknown> = {
      seen: true,
      done: 12,
      at: "2026-12-14T07:00:00.000Z",
    };
    mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread"))
        return { body: { validity: "7", unread: 5, upTo: 500, lastMark } };
      if (route.url.endsWith("/mark")) {
        lastMark = stopped;
        return {
          body: {
            mailbox: qq.address,
            validity: "7",
            seen: false,
            total: 12,
            done: 5,
            error: { key: "error.mail.markRefused" },
          },
        };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    fireEvent.click(await within(card).findByRole("button", { name: "撤销这次" }));
    expect(await within(card).findByText("没撤完：12 封里改回了 5 封")).toBeTruthy();

    // Agent 又标了 2 封：推送来了重新数，最上面是 Agent 那次
    lastMark = agentMark;
    act(() => emitMailFlagsChanged(qq.address));
    expect(await within(card).findByText(/helper 把 2 封标为已读/)).toBeTruthy();
    expect(within(card).queryByText(/没撤完/)).toBeNull();
    expect(within(card).queryByRole("button", { name: "接着撤销" })).toBeNull();
    expect(within(card).getByRole("button", { name: "撤销这次" })).toBeTruthy();
  });

  it("标的时候出错（比如收件箱刚重建过）：写明原因，并且重新数一次，拿到新的 UIDVALIDITY", async () => {
    let validity = "7";
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread")) return { body: { validity, unread: 3, upTo: 30 } };
      if (route.url.endsWith("/mark")) {
        if (validity === "7") {
          validity = "8";
          return {
            status: 410,
            body: {
              error: "收件箱刚被邮箱服务器重建过",
              code: "MAIL_MESSAGE_MOVED",
            },
          };
        }
        return {
          body: { mailbox: qq.address, validity, seen: true, total: 3, done: 3, unread: 0 },
        };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    const markAll = async () => {
      fireEvent.click(await within(card).findByRole("button", { name: "全部标为已读" }));
      fireEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: "全部标为已读",
        }),
      );
    };
    await markAll();
    expect((await within(card).findByRole("alert")).textContent).toContain("重建过");
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/unread")).length).toBe(2),
    );
    await markAll();
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/mark")).at(-1)?.body).toEqual({
        all: true,
        upTo: 30,
        validity: "8",
      }),
    );
  });

  it("整箱标已读断了以后收件箱被重建过：「接着标」报 410，重新数到新的 UIDVALIDITY 就收起黄框，按新数的标", async () => {
    let validity = "7";
    let unread = 12;
    let step = 0;
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread"))
        return { body: { validity, unread, upTo: validity === "7" ? 500 : 40 } };
      if (route.url.endsWith("/mark")) {
        step += 1;
        if (step === 1) {
          unread = 7;
          return {
            body: {
              mailbox: qq.address,
              validity: "7",
              seen: true,
              total: 12,
              done: 5,
              error: { key: "error.mail.markRefused" },
            },
          };
        }
        if (step === 2) {
          // 邮箱服务器把收件箱重建了：id 全变了
          validity = "8";
          unread = 9;
          return {
            status: 410,
            body: { error: "收件箱刚被邮箱服务器重建过", code: "MAIL_MESSAGE_MOVED" },
          };
        }
        unread = 0;
        return {
          body: { mailbox: qq.address, validity, seen: true, total: 9, done: 9, unread: 0 },
        };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    fireEvent.click(await within(card).findByRole("button", { name: "全部标为已读" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "全部标为已读" }),
    );
    fireEvent.click(await within(card).findByRole("button", { name: "接着标" }));
    // 重新数到 validity 8：黄框收起，不再给「接着标」，按新数的给「全部标为已读」
    expect(await within(card).findByText("收件箱有 9 封未读")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "接着标" })).toBeNull();
    expect(within(card).queryByText(/没标完/)).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "全部标为已读" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "全部标为已读" }),
    );
    expect(await within(card).findByText("收件箱没有未读")).toBeTruthy();
    expect(calls.filter((call) => call.url.endsWith("/mark")).map((call) => call.body)).toEqual([
      { all: true, upTo: 500, validity: "7" },
      { all: true, upTo: 500, validity: "7" },
      { all: true, upTo: 40, validity: "8" },
    ]);
  });

  it("数不出未读时写明原因，给「重新数」；不显示「全部标为已读」", async () => {
    let fail = true;
    mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq] } };
      if (route.url.endsWith("/unread"))
        return fail
          ? { status: 502, body: { error: "邮箱服务器没响应" } }
          : { body: { validity: "7", unread: 1, upTo: 9 } };
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    expect(await within(card).findByText("数不出收件箱的未读：邮箱服务器没响应")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "全部标为已读" })).toBeNull();
    fail = false;
    fireEvent.click(within(card).getByRole("button", { name: "重新数" }));
    expect(await within(card).findByText("收件箱有 1 封未读")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "全部标为已读" })).toBeTruthy();
  });

  it("账号卡片上的时间带上哪天（原来别的天只写月日、不带年份），跟 12/24 小时制；悬停看完整日期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
    // 本地时间构造：测试机在哪个时区都一样
    const local = (y: number, m: number, d: number, h: number, min: number) =>
      new Date(y, m - 1, d, h, min).toISOString();
    const mailbox: Mailbox = {
      ...qq,
      createdAt: local(2025, 11, 22, 14, 0),
      lastMailAt: local(2026, 12, 4, 8, 5),
    };
    mockServer((route) =>
      route.url === "/api/mail" ? { body: { enabled: true, mailboxes: [mailbox] } } : { body: {} },
    );
    try {
      render(
        <TimeFormatContext.Provider value="12h">
          <ConnectorsDialog
            base="http://hive"
            adminToken="t"
            roomId="build"
            ownerName="rd"
            rooms={[{ id: "build", name: "build", createdAt: "2026-01-01" }]}
            onClose={() => undefined}
          />
        </TimeFormatContext.Provider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /QQ 邮箱/ }));
      const card = (await screen.findByRole("list", { name: "已连接的账号" })).querySelector(
        ".im-card-activity",
      )!;
      expect(card.textContent).toBe(
        "2025年11月22日 下午02:00 连接 · 最近收到新邮件 昨天 上午08:05",
      );
      vi.useRealTimers();
      expect(await hoverTooltip(within(card as HTMLElement).getByText(/最近收到新邮件/))).toBe(
        "2026年12月4日 星期五 上午08:05",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

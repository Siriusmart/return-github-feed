// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  manualWorktreeSchema,
  renderServerText,
  serverText,
  worktreeStatusSchema,
} from "@superhive/protocol";
import type {
  ManualWorktree,
  ManualWorktreeList,
  ManualWorktreePreview,
  WorktreeDiscardPreview,
  WorktreeLeftovers,
  WorktreeLeftoversPreview,
  WorktreeStatus,
} from "@superhive/protocol";
import { WorktreePanel } from "./worktree-panel";
import { RoomWorktreeCleanup } from "./worktree-auto-cleanup";
import { DiscardReview, LeftoverReview } from "./worktree-review";
import { getLocalePreference, setLocalePreference, t } from "./i18n";

afterEach(cleanup);
const row = (id: string, removable: boolean): WorktreeStatus => ({
  worktree: {
    id,
    repo: "/repo",
    commonDir: "/repo/.git",
    path: `/repo-wt/${id}`,
    branch: `feat/${id}`,
    base: "main",
    baseCommit: "a".repeat(40),
    target: "main",
    slug: id,
    roomId: "general",
    agentName: "agent",
    ownerName: "Alice",
    invocationIds: [],
    createdAt: new Date().toISOString(),
    phase: "ready",
  },
  dirty: !removable,
  untracked: false,
  ignored: false,
  merged: true,
  removable,
  activeInvocationIds: [],
  headCommit: "b".repeat(40),
});
const leftovers = (extra: Partial<WorktreeLeftovers> = {}): WorktreeLeftovers => ({
  items: [
    { path: "dev.log", files: 1, bytes: 2048 },
    { path: "out/", files: 340, bytes: 5 * 1024 * 1024 },
  ],
  omitted: 0,
  files: 341,
  bytes: 5 * 1024 * 1024 + 2048,
  sensitive: [],
  sensitiveOmitted: 0,
  confirmation: "f".repeat(64),
  ...extra,
});
const manual = (name: string, extra: Partial<ManualWorktree> = {}): ManualWorktree => ({
  path: `/repo-wt/${name}`,
  branch: `fix/${name}`,
  headCommit: "a".repeat(40),
  dirty: false,
  untracked: false,
  ignored: false,
  merged: true,
  removable: true,
  ...extra,
});
const roomCreatedAt = "2026-02-01T00:00:00.000Z";
const manualRoom = { roomCreatedAt, roomWorkspace: "/repo" };
const context = {
  roomId: "general",
  roomCreatedAt,
  workspace: "/repo",
  repo: "/repo",
  repositoryId: "a".repeat(64),
};
const inventory = (worktrees: ManualWorktree[]): ManualWorktreeList => ({ context, worktrees });
const manualPreview = (path: string): ManualWorktreePreview => ({
  context,
  path,
  branch: `fix/${path.split("/").at(-1)}`,
  headCommit: "a".repeat(40),
  merged: true,
  total: 0,
  commits: [],
  confirmation: "9".repeat(64),
});
const api = (canManage = true) => {
  const preferences = new Map<string, boolean>();
  return {
    canManage,
    worktrees: vi.fn<
      (
        roomId: string,
        options?: { fresh?: boolean; notice?: boolean },
      ) => Promise<{
        worktrees: WorktreeStatus[];
        roomCreatedAt?: string;
        remote?: { name: string; checkedAt?: string; failed?: true };
        autoCleanup: boolean;
        cleanupBatch: { id: string; count: number } | null;
      }>
    >(async (roomId) => ({
      worktrees: [row("clean", true), row("dirty", false)],
      autoCleanup: preferences.get(roomId) ?? false,
      cleanupBatch: null as { id: string; count: number } | null,
    })),
    cleanupWorktrees: vi.fn(async () => ({
      results: [{ id: "clean", removed: true, branchDeleted: true }],
    })),
    configureWorktreeCleanup: vi.fn(async (roomId: string, enabled: boolean) => {
      preferences.set(roomId, enabled);
      return undefined;
    }),
    cleanWorktreeBatch: vi.fn(async () => undefined),
    repairWorktree: vi.fn(async () => undefined),
    worktreeDiscardPreview: vi.fn(async (): Promise<WorktreeDiscardPreview> => ({
      headCommit: "d".repeat(40),
      total: 22,
      commits: Array.from({ length: 20 }, (_, index) => ({
        hash: `${index}`.padStart(2, "0") + "e".repeat(38),
        subject: `commit ${index}`,
      })),
      confirmation: "c".repeat(64),
    })),
    discardWorktree: vi.fn(async () => ({
      branchDeleted: true,
      discarded: Array.from({ length: 22 }, () => "e".repeat(40)),
    })),
    worktreeLeftovers: vi.fn(async () => ({ headCommit: "b".repeat(40), leftovers: leftovers() })),
    manualWorktrees: vi.fn(async () => inventory([])),
    manualWorktreePreview: vi.fn(async (_roomId: string, path: string) => manualPreview(path)),
    removeManualWorktree: vi.fn(async () => ({ branchDeleted: true })),
  };
};

describe("WorktreePanel", () => {
  it.each(["zh-CN", "en"] as const)(
    "explains incomplete history and database groups in %s",
    (locale) => {
      setLocalePreference(locale);
      try {
        const english = locale === "en";
        const { rerender } = render(
          <DiscardReview
            preview={{
              total: 1,
              commits: [{ hash: "a".repeat(40), subject: "work" }],
              unverified: true,
            }}
          />,
        );
        expect(screen.getByText(english ? /visible history/ : /可见历史/)).toBeTruthy();
        expect(screen.queryByText(/改动太多|Too many changes/)).toBeNull();
        rerender(
          <DiscardReview
            preview={{
              total: 1,
              commits: [],
              equivalent: 1,
              unproven: true,
              unmatched: { target: "main", total: 0, files: [], omitted: 0 },
            }}
          />,
        );
        expect(screen.getByText(english ? /entire branch/ : /交叉合并/)).toBeTruthy();
        expect(
          screen.queryByText(/一模一样|都能找到|identical changes|everything this branch/),
        ).toBeNull();
        rerender(
          <LeftoverReview
            leftovers={leftovers({ sensitive: ["Cache", "cache.wal"] })}
            confirmed={false}
            onConfirm={() => undefined}
          />,
        );
        expect(screen.getByText(english ? /databases or logs/ : /数据库或日志/)).toBeTruthy();
        expect(screen.getByText("cache.wal")).toBeTruthy();
        expect(screen.queryByText(/没提交的文件|uncommitted files/)).toBeNull();
      } finally {
        setLocalePreference("zh-CN");
      }
    },
  );

  it.each(["zh-CN", "en"] as const)(
    "distinguishes undone work from a line comparison in %s (#5586)",
    (locale) => {
      setLocalePreference(locale);
      try {
        const english = locale === "en";
        const preview = {
          total: 2,
          commits: [
            { hash: "a".repeat(40), subject: "undo x" },
            { hash: "b".repeat(40), subject: "add x" },
          ],
        };
        const { rerender } = render(
          <DiscardReview preview={{ ...preview, noNetChanges: "main" }} />,
        );
        expect(
          screen.getByText(english ? /no net change.*main/i : /main.*没有净变化/),
        ).toBeTruthy();
        expect(screen.getByText(/undo x/)).toBeTruthy();
        expect(screen.getByText(/add x/)).toBeTruthy();
        expect(screen.queryByText(/没能逐行核对|comparison was unavailable/)).toBeNull();
        rerender(<DiscardReview preview={{ ...preview, noNetChanges: "origin/main" }} />);
        expect(
          screen.getByText(english ? /no net change.*origin\/main/i : /origin\/main.*没有净变化/),
        ).toBeTruthy();
        expect(screen.queryByText(/处改动在|changes? .*not found/i)).toBeNull();
        // 旧版 Server 对同一场景返回缺零行，不能据此断定这些提交曾经合入。
        rerender(
          <DiscardReview
            preview={{ ...preview, unmatched: { target: "main", total: 0, files: [], omitted: 0 } }}
          />,
        );
        expect(screen.getByText(english ? /reverted changes/i : /撤回的改动/)).toBeTruthy();
        expect(
          screen.queryByText(/都能找到|解过冲突|everything this branch|conflicts were resolved/),
        ).toBeNull();
        expect(screen.getByText(/undo x/)).toBeTruthy();
        expect(screen.getByText(/add x/)).toBeTruthy();
      } finally {
        setLocalePreference("zh-CN");
      }
    },
  );

  it("synchronizes both entry points and ignores a stale list in the other panel", async () => {
    const client = api();
    const screenView = (editing: string) => (
      <>
        <WorktreePanel roomId="project" api={client} onClose={() => undefined} />
        <RoomWorktreeCleanup key={editing} roomId={editing} api={client} busy={false} />
      </>
    );
    const { rerender } = render(screenView("project"));
    const switches = () =>
      screen.getAllByRole("checkbox", { name: /自动清理已合入的任务目录/ }) as HTMLInputElement[];
    await waitFor(() => expect(switches().every((item) => !item.disabled)).toBe(true));
    let finish!: () => void;
    client.worktrees.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { worktrees: [], autoCleanup: false, cleanupBatch: null };
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    fireEvent.click(switches()[1]!);
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() => expect(switches().map((item) => item.checked)).toEqual([true, true]));
    await act(async () => finish());
    expect(switches().map((item) => item.checked)).toEqual([true, true]);
    fireEvent.click(switches()[0]!);
    await waitFor(() => expect(switches().map((item) => item.checked)).toEqual([false, false]));
    rerender(screenView("other"));
    await waitFor(() => expect(switches()[1]!.disabled).toBe(false));
    fireEvent.click(switches()[1]!);
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() => expect(switches().map((item) => item.checked)).toEqual([false, true]));
    expect(client.configureWorktreeCleanup.mock.calls).toEqual([
      ["project", true],
      ["project", false],
      ["other", true],
    ]);
  });

  it("loads the directory list when opening the panel during a pending room save", async () => {
    const client = api();
    let finish!: () => void;
    client.configureWorktreeCleanup.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );
    const { unmount } = render(<RoomWorktreeCleanup roomId="room" api={client} busy={false} />);
    const checkbox = () => screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    fireEvent.click(checkbox());
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    unmount();
    render(<WorktreePanel roomId="room" api={client} onClose={() => undefined} />);
    expect(checkbox()).toHaveProperty("disabled", true);
    expect(client.worktrees).toHaveBeenCalledTimes(1);
    client.worktrees.mockResolvedValue({
      autoCleanup: true,
      worktrees: [row("clean", true)],
      cleanupBatch: null,
    });
    await act(async () => finish());
    await screen.findByText("feat/clean");
    expect(checkbox()).toHaveProperty("checked", true);
    expect(client.configureWorktreeCleanup).toHaveBeenCalledTimes(1);
  });
  it("opens as the 任务目录 sheet with the room name, and closes on Escape unless a confirmation is open", async () => {
    const client = api();
    const onClose = vi.fn();
    render(<WorktreePanel roomId="general" roomName="general" api={client} onClose={onClose} />);
    const sheet = screen.getByRole("dialog", { name: "任务目录" });
    expect(sheet.textContent).toContain("general");
    await screen.findByText("feat/clean");
    // 本机没记过时用侧边抽屉：这是一列清单，铺满太空
    expect(sheet.className).not.toContain("maximized");
    fireEvent.click(screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ }));
    const confirm = await screen.findByRole("dialog", { name: "确认开启自动清理" });
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭任务目录面板" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it.each(["zh-CN", "en"] as const)(
    "explains the shallow boundary in both lists in %s (#5645)",
    async (locale) => {
      setLocalePreference(locale);
      try {
        const client = api();
        const blocked = (name: string) => ({
          error: "fallback",
          errorText: serverText("error.worktree.shallowBoundary", { path: "/repo-wt/" + name }),
          removable: false,
          merged: false,
          dirty: false,
        });
        const managed = row("managed", false);
        managed.worktree.id = "04be89ac-472c-40c1-985e-1f3c00687b27";
        client.worktrees.mockResolvedValue({
          worktrees: [worktreeStatusSchema.parse({ ...managed, ...blocked("managed") })],
          autoCleanup: false,
          cleanupBatch: null,
        });
        client.manualWorktrees.mockResolvedValue(
          inventory([
            manualWorktreeSchema.parse(manual("manual", blocked("manual"))),
            manual("old", { removable: false, error: "old server" }),
            manual("new", {
              removable: false,
              error: "future server",
              errorText: { key: "future" },
            }),
          ]),
        );
        render(
          <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
        );
        await screen.findByText("old server");
        expect(screen.getByText("future server")).toBeTruthy();
        expect(screen.queryByText("fallback")).toBeNull();
        expect(screen.queryByText(/^(尚未合入|Not merged|工作区干净|Clean checkout)$/)).toBeNull();
        const warnings = screen.getAllByText(locale === "en" ? /shallow history/ : /浅克隆/);
        expect(warnings).toHaveLength(2);
        for (const name of ["manual", "managed"])
          expect(
            warnings.some((element) => element.textContent?.includes("/repo-wt/" + name)),
          ).toBe(true);
      } finally {
        setLocalePreference("zh-CN");
      }
    },
  );

  it("lists the ignored files that block cleanup", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        { ...row("env", false), dirty: false, ignored: true, ignoredFiles: [".env", "output/"] },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    expect((await screen.findByText("留有没提交的本地文件")).className).toBe("warning");
    expect(screen.getByText("留下的文件：.env、output/")).toBeTruthy();
    // 旧版 Server 不说能不能连文件一起删，就不给按钮
    expect(screen.queryByRole("button", { name: "查看文件并清理" })).toBeNull();
    expect(screen.getByLabelText("选择目录 feat/env")).toHaveProperty("disabled", true);
  });

  it("removes a merged checkout with its leftover files only after the list was shown", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        { ...row("logs", false), dirty: false, ignored: true, clearable: true },
        row("clean", true),
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看文件并清理" }));
    await screen.findByText("以下 341 个文件会随目录一起删除，共 5.0 MB。");
    expect(client.worktreeLeftovers.mock.calls).toEqual([["general", "logs"]]);
    expect(screen.getByText("out/")).toBeTruthy();
    expect(screen.getByText("340 个文件，5.0 MB")).toBeTruthy();
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认清理" }));
    await waitFor(() =>
      expect(client.cleanupWorktrees).toHaveBeenCalledWith("general", {
        items: [{ id: "logs", headCommit: "b".repeat(40), leftovers: "f".repeat(64) }],
        deleteBranch: true,
      }),
    );
  });

  it("reviews leftovers for every selected checkout and asks separately about local settings", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        { ...row("env", false), dirty: false, ignored: true, clearable: true },
        row("clean", true),
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    client.worktreeLeftovers.mockResolvedValue({
      headCommit: "b".repeat(40),
      leftovers: leftovers({ sensitive: [".env.local"] }),
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    // 「选择可清理项」只选不带文件的，带文件的要自己勾
    fireEvent.click(await screen.findByText("选择可清理项（1）"));
    fireEvent.click(screen.getByLabelText("选择目录 feat/env"));
    fireEvent.click(screen.getByText("清理选中（2）"));
    const confirm = await screen.findByRole("button", { name: "确认清理" });
    expect(screen.getByText(".env.local")).toBeTruthy();
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByLabelText("这些文件我确认不要了"));
    expect(confirm).toHaveProperty("disabled", false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(client.cleanupWorktrees).toHaveBeenCalledWith("general", {
        items: [
          { id: "env", headCommit: "b".repeat(40), leftovers: "f".repeat(64) },
          { id: "clean", headCommit: "b".repeat(40) },
        ],
        deleteBranch: true,
      }),
    );
  });

  it("asks about local settings separately for every checkout and every version of its list", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: ["one", "two"].map((id) => ({
        ...row(id, false),
        dirty: false,
        ignored: true,
        clearable: true,
      })),
      autoCleanup: false,
      cleanupBatch: null,
    });
    // 两份清单内容一样、凭据也一样，仍然要各勾各的
    client.worktreeLeftovers.mockResolvedValue({
      headCommit: "b".repeat(40),
      leftovers: leftovers({ sensitive: [".env.local"] }),
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByLabelText("选择目录 feat/one"));
    fireEvent.click(screen.getByLabelText("选择目录 feat/two"));
    fireEvent.click(screen.getByText("清理选中（2）"));
    const confirm = await screen.findByRole("button", { name: "确认清理" });
    const boxes = () => screen.getAllByLabelText("这些文件我确认不要了") as HTMLInputElement[];
    fireEvent.click(boxes()[0]!);
    expect(boxes().map((box) => box.checked)).toEqual([true, false]);
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(boxes()[1]!);
    expect(confirm).toHaveProperty("disabled", false);
    // 取消后重新取清单：之前勾的不算数
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByText("清理选中（2）"));
    await screen.findByRole("button", { name: "确认清理" });
    expect(boxes().map((box) => box.checked)).toEqual([false, false]);
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
  });

  it("says when Git hides local edits", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [{ ...row("hidden", false), dirty: true, hidden: true }],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    expect(await screen.findByText("有被 Git 隐藏的改动")).toBeTruthy();
    expect(screen.queryByText("工作区干净")).toBeNull();
  });

  it("says which main branch decides and when it was last updated", async () => {
    const client = api();
    const listed = (remote?: { name: string; checkedAt?: string; failed?: true }) => ({
      worktrees: [{ ...row("local", true), unpushed: true as const }],
      autoCleanup: false,
      cleanupBatch: null,
      ...(remote ? { remote } : {}),
    });
    client.worktrees.mockResolvedValue(listed({ name: "origin/main" }));
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText(/按 origin\/main 判断是否合入。别处刚合入的/);
    expect(screen.getByText("已合入本机主分支，还没推送").className).toBe("passed");
    client.worktrees.mockResolvedValue(
      listed({ name: "origin/main", checkedAt: new Date().toISOString() }),
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByText(/按 origin\/main 判断是否合入，最近更新：/);
    client.worktrees.mockResolvedValue(listed({ name: "origin/main", failed: true }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByText(/刚才没连上远端，先按本机上次取到的 origin\/main/);
  });

  it("shows what the main branch lacks before discarding, and requires the leftover list", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        {
          ...row("odd", false),
          dirty: false,
          merged: false,
          ignored: true,
          discardable: true,
        },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    const preview: WorktreeDiscardPreview = {
      headCommit: "d".repeat(40),
      total: 1,
      commits: [{ hash: "e".repeat(40), subject: "resolved later" }],
      confirmation: "c".repeat(64),
      unmatched: {
        target: "origin/main",
        total: 17,
        files: [{ path: "src/plugins.ts", lines: 11 }],
        omitted: 2,
      },
      leftovers: leftovers({ sensitive: [".env"] }),
    };
    client.worktreeDiscardPreview.mockResolvedValueOnce(preview);
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText("逐行核对：有 17 处改动在 origin/main 上找不到。");
    expect(screen.getByText("src/plugins.ts")).toBeTruthy();
    expect(screen.getByText("还有 2 个文件没列出。")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "确认丢弃并删除" });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByLabelText("这些文件我确认不要了"));
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(client.discardWorktree).toHaveBeenCalledWith("general", "odd", preview),
    );
    // 逐行比较没发现缺失时也要说清局限，勾选不沿用上一次的
    client.worktreeDiscardPreview.mockResolvedValueOnce({
      ...preview,
      unmatched: { target: "origin/main", total: 0, files: [], omitted: 0 },
    });
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText(/与 origin\/main 逐行比较，未发现缺失的行/);
    expect(screen.getByLabelText("这些文件我确认不要了")).toHaveProperty("checked", false);
    expect(screen.queryByText(/没能逐个核对/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    // 提交太多没核对完：直接说，不当成已经都有了
    client.worktreeDiscardPreview.mockResolvedValueOnce({ ...preview, unverified: true });
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText(/没能逐个核对这些提交/);
    expect(screen.queryByText(/证明不了整条分支都合进去了/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    client.worktreeDiscardPreview.mockResolvedValueOnce({
      ...preview,
      commits: [],
      unproven: true,
    });
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText(/证明不了整条分支都合进去了/);
  });

  describe("directories Hive did not create", () => {
    it("lists them separately and stays out of the way when there are none", async () => {
      const client = api();
      const { unmount } = render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      await screen.findByText("feat/clean");
      await waitFor(() => expect(screen.queryByText(/不是 Hive 建的目录/)).toBeNull());
      unmount();
      client.manualWorktrees.mockResolvedValue(
        inventory([
          manual("merged"),
          manual("busy", { removable: false, blocked: "workspace" }),
          manual("loose", { removable: false, dirty: true, merged: false, branch: undefined }),
        ]),
      );
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      await screen.findByText("不是 Hive 建的目录（3）");
      expect(screen.getByText("是房间或 Agent 的工作目录")).toBeTruthy();
      expect(screen.getByText("不在分支上（aaaaaaa）")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: /^查看并删除 / })).toHaveLength(1);
      expect(screen.getByLabelText("选择目录 /repo-wt/busy")).toHaveProperty("disabled", true);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() =>
        expect(client.manualWorktrees).toHaveBeenLastCalledWith("general", {
          roomCreatedAt,
          workspace: "/repo",
          repositoryId: context.repositoryId,
          fresh: true,
        }),
      );
    });

    it.each(["finds some", "finds none", "fails"])(
      "says it is still looking the first time, until it %s",
      async (outcome) => {
        const client = api();
        let finish = () => undefined as void;
        client.manualWorktrees.mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finish = () =>
                outcome === "fails"
                  ? reject(new Error("读不出来"))
                  : resolve(inventory(outcome === "finds some" ? [manual("one")] : []));
            }),
        );
        render(
          <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
        );
        await screen.findByText("feat/clean");
        const looking = "正在看有没有不是 Hive 建的目录…";
        expect(screen.getByText(looking).getAttribute("role")).toBe("status");
        await act(async () => finish());
        expect(screen.queryByText(looking)).toBeNull();
        if (outcome === "finds some") {
          expect(screen.getByText("不是 Hive 建的目录（1）")).toBeTruthy();
          // 之后再刷新，已经看到的还在，不换成这一句
          client.manualWorktrees.mockImplementationOnce(() => new Promise(() => undefined));
          fireEvent.click(screen.getByRole("button", { name: "刷新" }));
          await waitFor(() => expect(client.manualWorktrees).toHaveBeenCalledTimes(2));
          expect(screen.queryByText(looking)).toBeNull();
          expect(screen.getByText("不是 Hive 建的目录（1）")).toBeTruthy();
        } else if (outcome === "fails") expect(screen.getByText("读不出来")).toBeTruthy();
        else expect(screen.queryByText(/不是 Hive 建的目录/)).toBeNull();
      },
    );

    it("previews every selected one, then removes exactly what was shown", async () => {
      const client = api();
      let rows = [manual("one"), manual("two"), manual("unmerged", { merged: false })];
      client.manualWorktrees.mockImplementation(async () => inventory(rows));
      client.removeManualWorktree
        .mockImplementationOnce(async () => {
          rows = rows.slice(1);
          return { branchDeleted: true };
        })
        .mockRejectedValueOnce(new Error("没有删除：有变化"));
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      // 只挑已合入的，没合入的要单独看
      fireEvent.click(await screen.findByText("选择已合入的（2）"));
      fireEvent.click(screen.getByText("查看并删除选中（2）"));
      await screen.findByText("确认删除这 2 个目录？");
      expect(screen.getByText("删除目录，并尝试删除分支 fix/one。请核对删除结果。")).toBeTruthy();
      expect(client.removeManualWorktree).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
      await screen.findByText(/已删除 1 个目录，保留 1 个。/);
      expect(screen.getByText(/没有删除：有变化/)).toBeTruthy();
      expect(client.removeManualWorktree.mock.calls).toEqual([
        ["general", manualPreview("/repo-wt/one")],
        ["general", manualPreview("/repo-wt/two")],
      ]);
      expect(screen.queryByText("fix/one")).toBeNull();
    });

    it("drops a selected one that is no longer merged when the list is refreshed", async () => {
      const client = api();
      let rows = [manual("one"), manual("two")];
      client.manualWorktrees.mockImplementation(async () => inventory(rows));
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      fireEvent.click(await screen.findByText("选择已合入的（2）"));
      rows = [manual("one"), manual("two", { merged: false, headCommit: "b".repeat(40) })];
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await screen.findByText("查看并删除选中（1）");
      const box = screen.getByLabelText("选择目录 /repo-wt/two");
      expect(box).toHaveProperty("checked", false);
      // 没合入的不能多选，只能单独点开看
      expect(box).toHaveProperty("disabled", true);
      expect(screen.getAllByRole("button", { name: /^查看并删除 / })).toHaveLength(2);
    });

    it.each([
      ["is no longer merged", { merged: false }],
      ["shows another Hive's marker", { otherHive: true as const }],
    ])("leaves out a selected one whose preview %s", async (_, change) => {
      const client = api();
      let rows = [manual("one"), manual("two")];
      client.manualWorktrees.mockImplementation(async () => inventory(rows));
      client.manualWorktreePreview.mockImplementation(async (_roomId, path) => {
        // 列表还是旧的，取预览时才发现变了
        rows = [manual("one"), manual("two", change)];
        return { ...manualPreview(path), ...(path.endsWith("two") ? change : {}) };
      });
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      fireEvent.click(await screen.findByText("选择已合入的（2）"));
      fireEvent.click(screen.getByText("查看并删除选中（2）"));
      await screen.findByText("确认删除这 1 个目录？");
      expect(screen.getByText(/没放进这一批.*\/repo-wt\/two/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
      await screen.findByText(/已删除 1 个目录/);
      expect(client.removeManualWorktree.mock.calls).toEqual([
        ["general", manualPreview("/repo-wt/one")],
      ]);
    });

    it("points out one that another Hive may be using and keeps it out of batches", async () => {
      const client = api();
      client.manualWorktrees.mockResolvedValue(
        inventory([manual("mine"), manual("theirs", { otherHive: true })]),
      );
      client.manualWorktreePreview.mockImplementation(async (_roomId, path) => ({
        ...manualPreview(path),
        otherHive: true,
      }));
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      await screen.findByText("可能是别的 Hive 建的");
      expect(screen.getByLabelText("选择目录 /repo-wt/theirs")).toHaveProperty("disabled", true);
      expect(screen.getByText("选择已合入的（1）")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "查看并删除 /repo-wt/theirs" }));
      await screen.findByText(/先到那边确认没有任务在用它/);
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
      await waitFor(() => expect(client.removeManualWorktree).toHaveBeenCalledOnce());
    });

    it("asks about local settings separately for each one", async () => {
      const client = api();
      client.manualWorktrees.mockResolvedValue(inventory([manual("one"), manual("two")]));
      client.manualWorktreePreview.mockImplementation(async (_roomId, path) => ({
        ...manualPreview(path),
        leftovers: leftovers({ sensitive: [".env"] }),
      }));
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      fireEvent.click(await screen.findByText("选择已合入的（2）"));
      fireEvent.click(screen.getByText("查看并删除选中（2）"));
      const confirm = await screen.findByRole("button", { name: "确认删除" });
      const boxes = screen.getAllByLabelText("这些文件我确认不要了") as HTMLInputElement[];
      fireEvent.click(boxes[1]!);
      expect(boxes.map((box) => box.checked)).toEqual([false, true]);
      expect(confirm).toHaveProperty("disabled", true);
      fireEvent.click(boxes[0]!);
      expect(confirm).toHaveProperty("disabled", false);
    });

    it("lists the commits an unmerged one would lose, and leaves devices without control read-only", async () => {
      const client = api();
      client.manualWorktrees.mockResolvedValue(inventory([manual("unmerged", { merged: false })]));
      client.manualWorktreePreview.mockImplementation(async (_roomId, path) => ({
        ...manualPreview(path),
        merged: false,
        total: 1,
        commits: [{ hash: "e".repeat(40), subject: "only here" }],
      }));
      const { unmount } = render(
        <WorktreePanel {...manualRoom} roomId="general" api={client} onClose={() => undefined} />,
      );
      fireEvent.click(await screen.findByRole("button", { name: /^查看并删除 / }));
      await screen.findByText("only here");
      expect(screen.getByText("还没认出已合入，这些提交会跟着丢掉：")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(screen.queryByText("only here")).toBeNull();
      expect(client.removeManualWorktree).not.toHaveBeenCalled();
      unmount();
      const device = api(false);
      device.manualWorktrees.mockResolvedValue(inventory([manual("unmerged")]));
      render(
        <WorktreePanel {...manualRoom} roomId="general" api={device} onClose={() => undefined} />,
      );
      await screen.findByText("fix/unmerged");
      expect(screen.queryByRole("button", { name: /^查看并删除 / })).toBeNull();
    });
  });

  it("shows how each task line's dependencies were prepared", async () => {
    const client = api();
    const startedAt = new Date().toISOString();
    client.worktrees.mockResolvedValue({
      worktrees: [
        { ...row("installed", true), dependencies: { state: "installed", startedAt } },
        {
          ...row("linked", true),
          dependencies: { state: "linked", startedAt, message: "pnpm 没成功，已退回软链" },
        },
        { ...row("failed", false), dependencies: { state: "failed", startedAt } },
        { ...row("preparing", false), dependencies: { state: "preparing", startedAt } },
        { ...row("skipped", true), dependencies: { state: "skipped", startedAt } },
        // 依赖状态和「分支已被切换」同时出现，互不覆盖
        {
          ...row("switched", false),
          dependencies: { state: "installed", startedAt },
          branchSwitched: { registered: "feat/switched", current: "feat/other" },
        },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    expect(await screen.findAllByText("依赖已安装")).toHaveLength(2);
    expect(screen.getByText("依赖软链自主目录").getAttribute("aria-description")).toBe(
      "pnpm 没成功，已退回软链",
    );
    expect(screen.getByText("依赖没准备好").className).toBe("warning");
    expect(screen.getByText("正在准备依赖")).toBeTruthy();
    expect(screen.getAllByText(/^依赖|正在准备依赖/)).toHaveLength(5);
    expect(screen.getByText("分支已被切换：登记 feat/switched，当前 feat/other")).toBeTruthy();
  });

  it("says which git operation is halfway done and why the checkout can't be cleaned up yet", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        // 分支还停在变基前、已合入的提交上，目录也干净：只差变基没做完
        { ...row("rebase", false), dirty: false, operation: "rebase" },
        { ...row("am", false), operation: "am" },
        { ...row("bisect", false), operation: "bisect" },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    const rebasing = await screen.findByText("正在变基");
    expect(rebasing.className).toBe("warning");
    expect(rebasing.getAttribute("aria-description")).toBe("做完或放弃以后才能清理");
    expect(screen.getByText("正在应用补丁")).toBeTruthy();
    expect(screen.getByText("正在二分查找")).toBeTruthy();
    expect(screen.queryByText("可清理")).toBeNull();
    expect(
      (screen.getByRole("checkbox", { name: "选择目录 feat/rebase" }) as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it("flags a checkout whose branch was switched and offers the two safe fixes", async () => {
    const client = api();
    const switched = (dirty: boolean): WorktreeStatus => ({
      ...row("slow-ops", false),
      dirty,
      merged: false,
      error: "任务目录 /repo-wt/slow-ops 登记的分支是 feat/slow-ops，现在却在 feat/card-tiers",
      branchSwitched: { registered: "feat/slow-ops", current: "feat/card-tiers" },
    });
    client.worktrees
      .mockResolvedValueOnce({
        worktrees: [switched(true)],
        autoCleanup: false,
        cleanupBatch: null,
      })
      .mockResolvedValue({ worktrees: [switched(false)], autoCleanup: false, cleanupBatch: null });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("分支已被切换：登记 feat/slow-ops，当前 feat/card-tiers");
    // 有未提交文件：不能切回，但能按当前分支重新登记；原始报错不再重复显示
    expect(screen.getByRole("button", { name: "切回登记分支" })).toHaveProperty("disabled", true);
    screen.getByText("目录里有未提交或未跟踪的文件，不能切回；可以按当前分支重新登记。");
    expect(screen.queryByText(/现在却在 feat\/card-tiers$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "切回登记分支" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "切回登记分支" }));
    await waitFor(() =>
      expect(client.repairWorktree).toHaveBeenCalledWith("general", "slow-ops", "restore"),
    );
    await screen.findByText("已切回登记的分支 feat/slow-ops。");
    fireEvent.click(screen.getByRole("button", { name: "按当前分支重新登记" }));
    await waitFor(() =>
      expect(client.repairWorktree).toHaveBeenCalledWith("general", "slow-ops", "adopt"),
    );
  });

  it("explains a refused fix and disables both while a task uses the checkout", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [
        {
          ...row("busy", false),
          dirty: false,
          activeInvocationIds: ["task"],
          branchSwitched: { registered: "feat/busy", current: "feat/other" },
        },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("还有任务在用这个目录，结束后才能处理。");
    expect(screen.getByRole("button", { name: "切回登记分支" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "按当前分支重新登记" })).toHaveProperty(
      "disabled",
      true,
    );
    client.worktrees.mockResolvedValue({
      worktrees: [
        { ...row("busy", false), branchSwitched: { registered: "feat/busy", current: "feat/x" } },
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    client.repairWorktree.mockRejectedValueOnce(
      new Error("分支 feat/x 已被另一条任务线登记或占用"),
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    const adopt = await screen.findByRole("button", { name: "按当前分支重新登记" });
    await waitFor(() => expect(adopt).toHaveProperty("disabled", false));
    fireEvent.click(adopt);
    await screen.findByText("分支 feat/x 已被另一条任务线登记或占用");
  });

  it("refreshes the list after a cleanup finishes during a save in room settings", async () => {
    const client = api();
    let cleaned!: () => void;
    let saved!: () => void;
    client.cleanupWorktrees.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        cleaned = resolve;
      });
      return { results: [{ id: "clean", removed: true, branchDeleted: true }] };
    });
    client.configureWorktreeCleanup.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        saved = resolve;
      });
      return undefined;
    });
    render(
      <>
        <WorktreePanel roomId="general" api={client} onClose={() => undefined} />
        <RoomWorktreeCleanup roomId="general" api={client} busy={false} />
      </>,
    );
    await screen.findByText("feat/clean");
    fireEvent.click(screen.getByText("选择可清理项（1）"));
    fireEvent.click(screen.getByText("清理选中（1）"));
    fireEvent.click(screen.getByText("确认清理"));
    fireEvent.click(screen.getAllByRole("checkbox", { name: /自动清理已合入的任务目录/ })[1]!);
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    await act(async () => cleaned());
    expect(client.worktrees).toHaveBeenCalledTimes(2);
    client.worktrees.mockResolvedValue({ worktrees: [], autoCleanup: true, cleanupBatch: null });
    await act(async () => saved());
    await waitFor(() => expect(screen.queryByText("feat/clean")).toBeNull());
    expect(client.worktrees).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])(
    "refreshes again if the cleanup list is in flight when settings change from %s",
    async (initial) => {
      const client = api();
      const original = {
        worktrees: [row("clean", true)],
        autoCleanup: initial,
        cleanupBatch: null,
      };
      client.worktrees.mockResolvedValueOnce(original).mockResolvedValueOnce(original);
      render(
        <>
          <WorktreePanel roomId="general" api={client} onClose={() => undefined} />
          <RoomWorktreeCleanup roomId="general" api={client} busy={false} />
        </>,
      );
      await screen.findByText("feat/clean");
      let release!: () => void;
      client.worktrees.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { ...original, worktrees: [] };
      });
      fireEvent.click(screen.getByText("选择可清理项（1）"));
      fireEvent.click(screen.getByText("清理选中（1）"));
      fireEvent.click(screen.getByText("确认清理"));
      await screen.findByText("已清理 1 个目录，保留 0 个。");
      expect(client.worktrees).toHaveBeenCalledTimes(3);
      client.worktrees.mockResolvedValue({
        worktrees: [],
        autoCleanup: !initial,
        cleanupBatch: null,
      });
      const switches = screen.getAllByRole("checkbox", { name: /自动清理已合入的任务目录/ });
      fireEvent.click(switches[1]!);
      if (!initial) fireEvent.click(screen.getByRole("button", { name: "开启" }));
      await waitFor(() => expect(screen.queryByText("feat/clean")).toBeNull());
      await act(async () => release());
      for (const item of switches) expect(item).toHaveProperty("checked", !initial);
      expect(screen.queryByText("feat/clean")).toBeNull();
    },
  );

  it.each([true, false])(
    "reconciles both controls if a second window reverts %s between reads",
    async (enabled) => {
      const client = api();
      let current = !enabled;
      let race = false;
      let release!: () => void;
      client.configureWorktreeCleanup.mockImplementation(async (_, value) => {
        current = value;
        race = true;
        return undefined;
      });
      client.worktrees.mockImplementation(async (_, options) => {
        const autoCleanup = current;
        if (race && options?.notice) {
          race = false;
          current = !enabled;
        } else if (options?.notice && client.configureWorktreeCleanup.mock.calls.length) {
          await new Promise<void>((finish) => {
            release = finish;
          });
        }
        return { worktrees: [], autoCleanup, cleanupBatch: null };
      });
      render(
        <>
          <RoomWorktreeCleanup roomId="general" api={client} busy={false} />
          <WorktreePanel roomId="general" api={client} onClose={() => undefined} />
        </>,
      );
      const controls = screen.getAllByRole("checkbox", { name: /自动清理已合入/ });
      for (const input of controls)
        await waitFor(() => expect(input).toHaveProperty("disabled", false));
      await act(async () => {
        fireEvent.click(controls[0]!);
        if (enabled) fireEvent.click(screen.getByRole("button", { name: "开启" }));
      });
      expect(client.configureWorktreeCleanup).toHaveBeenCalledTimes(1);
      expect(current).toBe(!enabled);
      for (const input of controls) expect(input).toHaveProperty("disabled", true);
      await act(async () => release());
      for (const input of controls) {
        expect(input).toHaveProperty("checked", current);
        expect(input).toHaveProperty("disabled", false);
      }
    },
  );

  it("reads the current preference in both panels after another window overtakes a successful save", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({ worktrees: [], autoCleanup: true, cleanupBatch: null });
    let release!: () => void;
    client.configureWorktreeCleanup.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    render(
      <>
        <WorktreePanel roomId="general" api={client} onClose={() => undefined} />
        <RoomWorktreeCleanup roomId="general" api={client} busy={false} />
      </>,
    );
    const switches = screen.getAllByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    await waitFor(() => expect(switches[1]).toHaveProperty("checked", true));
    fireEvent.click(switches[1]!);
    expect(client.configureWorktreeCleanup).toHaveBeenCalledWith("general", false);
    // 另一窗口已重新开启，再放行本窗口关闭成功的回执。
    await act(async () => release());
    expect(client.worktrees).toHaveBeenCalledTimes(4);
    for (const item of switches) {
      expect(item).toHaveProperty("checked", true);
      expect(item).toHaveProperty("disabled", false);
    }
  });

  it("isolates pending saves and late replies when a room id is reused", async () => {
    const client = api();
    const old = "2026-02-01T00:00:00.000Z";
    const current = "2026-02-02T00:00:00.000Z";
    const snapshot = { worktrees: [], autoCleanup: true, cleanupBatch: null };
    client.worktrees
      .mockResolvedValueOnce({ ...snapshot, roomCreatedAt: old })
      .mockResolvedValue({ ...snapshot, roomCreatedAt: current });
    let release!: () => void;
    client.configureWorktreeCleanup.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    const settings = (createdAt: string) => (
      <RoomWorktreeCleanup
        key={createdAt}
        roomId="project"
        roomCreatedAt={createdAt}
        api={client}
        busy={false}
      />
    );
    const { rerender } = render(settings(old));
    const checkbox = () => screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", true));
    fireEvent.click(checkbox());
    expect(client.configureWorktreeCleanup).toHaveBeenCalledWith("project", false, old);
    rerender(settings(current));
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    await act(async () => release());
    expect(checkbox()).toHaveProperty("checked", true);
    expect(client.worktrees).toHaveBeenCalledTimes(2);
  });

  it("blocks a stale room dialog when the inventory belongs to another room with the same id", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [],
      autoCleanup: false,
      cleanupBatch: null,
      roomCreatedAt: "2026-02-02T00:00:00.000Z",
    });
    render(
      <RoomWorktreeCleanup
        roomId="project"
        roomCreatedAt="2026-02-01T00:00:00.000Z"
        api={client}
        busy={false}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("原房间已删除或重建");
    expect(screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ })).toHaveProperty(
      "disabled",
      true,
    );
    expect(client.configureWorktreeCleanup).not.toHaveBeenCalled();
  });

  it("only selects eligible checkouts and requires confirmation with an exact commit snapshot", async () => {
    const client = api();
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("feat/clean");
    expect((screen.getByLabelText("选择目录 feat/dirty") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("选择可清理项（1）"));
    fireEvent.click(screen.getByText("清理选中（1）"));
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("确认清理"));
    await waitFor(() =>
      expect(client.cleanupWorktrees).toHaveBeenCalledWith("general", {
        items: [{ id: "clean", headCommit: "b".repeat(40) }],
        deleteBranch: true,
      }),
    );
    await screen.findByText("已清理 1 个目录，保留 0 个。");
  });

  it.each([true, false])(
    "starts with the choice made last time about keeping the branch (kept: %s)",
    async (kept) => {
      const client = api();
      const item = row("merged", true);
      const choice = "11111111-1111-4111-8111-111111111111";
      if (kept) item.worktree.keepBranch = choice;
      client.worktrees.mockResolvedValue({
        worktrees: [item],
        autoCleanup: false,
        cleanupBatch: null,
      });
      render(<WorktreePanel roomId="general" api={client} onClose={vi.fn()} />);
      fireEvent.click(await screen.findByLabelText("选择目录 feat/merged"));
      fireEvent.click(screen.getByText("清理选中（1）"));
      const keep = await screen.findByLabelText<HTMLInputElement>("保留分支");
      expect(keep.checked).toBe(kept);
      if (kept) fireEvent.click(keep);
      fireEvent.click(screen.getByText("确认清理"));
      await waitFor(() =>
        expect(client.cleanupWorktrees).toHaveBeenCalledWith("general", {
          items: [
            {
              id: "merged",
              headCommit: item.headCommit,
              ...(kept ? { keepBranch: choice } : {}),
            },
          ],
          deleteBranch: true,
        }),
      );
    },
  );

  it.each(["while the confirmation is open", "while the list of files is loading"])(
    "asks again when somebody else decided to keep the branch %s",
    async (when) => {
      const client = api();
      const loading = when.includes("loading");
      const listed: WorktreeStatus = loading
        ? { ...row("merged", true), removable: false, ignored: true, clearable: true }
        : row("merged", true);
      const inventory = { worktrees: [listed], autoCleanup: false, cleanupBatch: null };
      client.worktrees.mockResolvedValue(inventory);
      let answer: ((files: WorktreeLeftoversPreview) => void) | undefined;
      if (loading)
        client.worktreeLeftovers.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      render(<WorktreePanel roomId="general" api={client} onClose={vi.fn()} />);
      const checkbox = await screen.findByLabelText("选择目录 feat/merged");
      fireEvent.click(checkbox);
      fireEvent.click(screen.getByText("清理选中（1）"));
      if (!loading)
        expect((await screen.findByLabelText<HTMLInputElement>("保留分支")).checked).toBe(false);
      const keepBranch = "22222222-2222-4222-8222-222222222222";
      client.worktrees.mockResolvedValue({
        ...inventory,
        worktrees: [{ ...listed, worktree: { ...listed.worktree, keepBranch } }],
      });
      // 页面重新可见时会自己刷新一次
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(checkbox).toHaveProperty("checked", false));
      if (loading) {
        await act(async () => answer!({ headCommit: "b".repeat(40), leftovers: leftovers() }));
        expect(screen.queryByText("确认清理")).toBeNull();
      } else fireEvent.click(screen.getByText("确认清理"));
      expect(checkbox).toHaveProperty("checked", false);
      expect(client.cleanupWorktrees).not.toHaveBeenCalled();
      // 重新选的时候，默认就是保留
      if (!loading) fireEvent.click(screen.getByText("取消"));
      fireEvent.click(checkbox);
      fireEvent.click(screen.getByText("清理选中（1）"));
      expect((await screen.findByLabelText<HTMLInputElement>("保留分支")).checked).toBe(true);
    },
  );

  it("does not carry the choice to keep a branch over to another worktree", async () => {
    const client = api();
    const kept = row("kept", true);
    kept.worktree.keepBranch = "33333333-3333-4333-8333-333333333333";
    client.worktrees.mockResolvedValue({
      worktrees: [kept, row("other", true)],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={client} onClose={vi.fn()} />);
    for (const [id, keep] of [
      ["kept", true],
      ["other", false],
    ] as const) {
      const checkbox = await screen.findByLabelText(`选择目录 feat/${id}`);
      fireEvent.click(checkbox);
      fireEvent.click(screen.getByText("清理选中（1）"));
      expect((await screen.findByLabelText<HTMLInputElement>("保留分支")).checked).toBe(keep);
      fireEvent.click(screen.getByText("取消"));
      fireEvent.click(checkbox);
    }
  });

  it("requires a new selection after a legacy checkout is rebuilt at the same commit", async () => {
    const client = api();
    const legacy = { ...row("legacy", true), legacyCheckout: "1".repeat(64) };
    const current = row("new", true);
    const inventory = { worktrees: [legacy, current], autoCleanup: true, cleanupBatch: null };
    client.worktrees.mockResolvedValue(inventory);
    client.cleanupWorktrees.mockResolvedValue({
      results: [legacy, current].map(({ worktree }) => ({
        id: worktree.id,
        removed: true,
        branchDeleted: true,
      })),
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText(/旧版登记的目录不会自动清理/);
    const checkbox = screen.getByLabelText("选择目录 feat/legacy");
    fireEvent.click(screen.getByText("选择可清理项（2）"));
    fireEvent.click(screen.getByText("清理选中（2）"));
    client.worktrees.mockResolvedValue({
      ...inventory,
      worktrees: [{ ...legacy, legacyCheckout: "2".repeat(64) }, current],
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(checkbox).toHaveProperty("checked", false));
    expect(screen.getByLabelText("选择目录 feat/new")).toHaveProperty("checked", true);
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByText("确认清理"));
    expect(client.cleanupWorktrees).toHaveBeenCalledWith("general", {
      items: [
        { id: "legacy", headCommit: legacy.headCommit, legacyCheckout: "2".repeat(64) },
        { id: "new", headCommit: current.headCommit },
      ],
      deleteBranch: true,
    });
    await screen.findByText("已清理 2 个目录，保留 0 个。");
  });

  it("shows the room's enabled setting and lets the owner turn it off without confirmation", async () => {
    const client = api();
    client.worktrees.mockResolvedValueOnce({
      worktrees: [],
      autoCleanup: true,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="project" api={client} onClose={() => undefined} />);
    const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    expect(checkbox).toHaveProperty("disabled", true);
    await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
    expect(screen.getByText(/新房间默认开启，已有房间保留原设置/)).toBeTruthy();
    expect(client.configureWorktreeCleanup).not.toHaveBeenCalled();
    fireEvent.click(checkbox);
    expect(client.configureWorktreeCleanup).toHaveBeenCalledWith("project", false);
    await waitFor(() => expect(checkbox).toHaveProperty("checked", false));
    expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
  });

  it("keeps automatic cleanup off until explicitly confirmed", async () => {
    const client = api();
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("feat/clean");
    const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    // 点勾选框：就地弹出确认气泡，确认前不勾上、不调接口
    fireEvent.click(checkbox);
    const popover = screen.getByRole("dialog", { name: "确认开启自动清理" });
    expect(checkbox).toHaveProperty("checked", false);
    expect(client.configureWorktreeCleanup).not.toHaveBeenCalled();
    // Esc 收起，焦点回到勾选框
    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
    expect(document.activeElement).toBe(checkbox);
    // 再点一次，确认后才勾上
    fireEvent.click(checkbox);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "开启" }));
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() =>
      expect(client.configureWorktreeCleanup).toHaveBeenCalledWith("general", true),
    );
    await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
    expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
  });

  it.each([false, true])(
    "ignores a late refresh after switching cleanup from %s",
    async (initial) => {
      const client = api();
      const snapshot = {
        worktrees: [row("clean", true)],
        autoCleanup: initial,
        cleanupBatch: null,
      };
      client.worktrees.mockResolvedValueOnce(snapshot);
      render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
      await screen.findByText("feat/clean");
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.worktrees.mockImplementationOnce(async () => {
        await delayed;
        return snapshot;
      });
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
      fireEvent.click(checkbox);
      if (!initial) fireEvent.click(screen.getByRole("button", { name: "开启" }));
      await waitFor(() => expect(checkbox).toHaveProperty("checked", !initial));
      await act(async () => {
        release();
        await delayed;
      });
      expect(checkbox).toHaveProperty("checked", !initial);
      // 之后主动刷新的结果仍生效，例如另一台设备刚改过。
      client.worktrees.mockResolvedValueOnce(snapshot);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() => expect(checkbox).toHaveProperty("checked", initial));
    },
  );

  it("pauses polling during a save and re-reads the setting after a lost reply", async () => {
    const client = api();
    let fail!: (reason: Error) => void;
    client.configureWorktreeCleanup.mockImplementationOnce(
      () =>
        new Promise<undefined>((_, reject) => {
          fail = reject;
        }),
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await act(async () => {
        render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
      });
      const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
      fireEvent.click(checkbox);
      fireEvent.click(screen.getByRole("button", { name: "开启" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(client.worktrees).toHaveBeenCalledTimes(1);
      client.worktrees.mockResolvedValue({ worktrees: [], autoCleanup: true, cleanupBatch: null });
      await act(async () => fail(new Error("lost reply")));
      expect(client.worktrees).toHaveBeenCalledTimes(2);
      expect(checkbox).toHaveProperty("checked", true);
      expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
      expect(screen.getByText("lost reply")).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("invalidates a selection when a branch tip changes during review", async () => {
    const client = api();
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("feat/clean");
    fireEvent.click(screen.getByText("选择可清理项（1）"));
    fireEvent.click(screen.getByText("清理选中（1）"));
    client.worktrees.mockResolvedValue({
      worktrees: [{ ...row("clean", true), headCommit: "c".repeat(40) }],
      autoCleanup: false,
      cleanupBatch: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "确认清理" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
  });

  it("does not allow a device without management approval to mutate", async () => {
    const client = api(false);
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("feat/clean");
    expect((screen.getByLabelText("选择目录 feat/clean") as HTMLInputElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "选择可清理项（1）" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
  });

  it("keeps stale batch and directory actions disabled until a failed settings read is retried", async () => {
    const client = api();
    client.worktrees.mockResolvedValueOnce({
      worktrees: [row("clean", true)],
      autoCleanup: false,
      cleanupBatch: { id: "batch", count: 1 },
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    const batch = await screen.findByRole("button", { name: "清理这批目录" });
    fireEvent.click(screen.getByText("选择可清理项（1）"));
    fireEvent.click(screen.getByText("清理选中（1）"));
    const confirm = screen.getByRole("button", { name: "确认清理" });
    let fail!: () => void;
    client.worktrees.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error("read failed"));
        }),
    );
    const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() => expect(client.worktrees).toHaveBeenCalledTimes(2));
    for (const item of [checkbox, batch, confirm]) expect(item).toHaveProperty("disabled", true);
    await act(async () => fail());
    await screen.findByText("read failed");
    for (const item of [checkbox, batch, confirm]) expect(item).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
    expect(screen.queryByText("清理这批目录")).toBeNull();
    expect(confirm).toHaveProperty("disabled", false);
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
    expect(client.cleanWorktreeBatch).not.toHaveBeenCalled();
  });

  it("removes a stale batch action after the last eligible checkout is cleaned", async () => {
    const client = api();
    let cleaned = false;
    client.worktrees.mockImplementation(async () => ({
      worktrees: cleaned ? [row("dirty", false)] : [row("clean", true), row("dirty", false)],
      autoCleanup: false,
      cleanupBatch: { id: "batch", count: 1 },
    }));
    client.cleanupWorktrees.mockImplementation(async () => {
      cleaned = true;
      return { results: [{ id: "clean", removed: true, branchDeleted: true }] };
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("清理这批目录");
    fireEvent.click(screen.getByText("选择可清理项（1）"));
    fireEvent.click(screen.getByText("清理选中（1）"));
    fireEvent.click(screen.getByText("确认清理"));
    await waitFor(() => expect(screen.queryByText("清理这批目录")).toBeNull());
    expect(client.cleanWorktreeBatch).not.toHaveBeenCalled();
  });

  it("offers discarding only for unmerged, clean and idle task lines and to managing owners", async () => {
    const client = api();
    const unmerged = (id: string, extra: Partial<WorktreeStatus> = {}): WorktreeStatus => ({
      ...row(id, false),
      dirty: false,
      merged: false,
      discardable: false,
      ...extra,
    });
    client.worktrees.mockResolvedValue({
      worktrees: [
        unmerged("rebased", { discardable: true }),
        unmerged("dirty", { dirty: true }),
        unmerged("busy", { activeInvocationIds: ["task"] }),
        row("merged", true),
      ],
      autoCleanup: false,
      cleanupBatch: null,
    });
    const { unmount } = render(
      <WorktreePanel roomId="general" api={client} onClose={() => undefined} />,
    );
    await screen.findByText("feat/rebased");
    expect(screen.getAllByRole("button", { name: "丢弃并删除" })).toHaveLength(1);
    unmount();
    // 没拿到管理权的设备：不出现
    const device = api(false);
    device.worktrees.mockResolvedValue({
      worktrees: [unmerged("rebased", { discardable: true })],
      autoCleanup: false,
      cleanupBatch: null,
    });
    render(<WorktreePanel roomId="general" api={device} onClose={() => undefined} />);
    await screen.findByText("feat/rebased");
    expect(screen.queryByRole("button", { name: "丢弃并删除" })).toBeNull();
  });

  it("lists the commits to be dropped and discards with the confirmed head only after confirmation", async () => {
    const client = api();
    let discarded = false;
    client.worktrees.mockImplementation(async () => ({
      worktrees: discarded
        ? []
        : [{ ...row("rebased", false), dirty: false, merged: false, discardable: true }],
      autoCleanup: false,
      cleanupBatch: null,
    }));
    client.discardWorktree.mockImplementation(async () => {
      discarded = true;
      return { branchDeleted: true, discarded: Array.from({ length: 22 }, () => "e".repeat(40)) };
    });
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText("确认丢弃 feat/rebased？");
    expect(client.worktreeDiscardPreview).toHaveBeenCalledWith("general", "rebased");
    expect(screen.getByText("commit 0")).toBeTruthy();
    expect(screen.getByText("00eeeee")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(20);
    screen.getByText("还有 2 个提交没列出。");
    // 取消：不删，确认框收起
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByText("确认丢弃 feat/rebased？")).toBeNull();
    expect(client.discardWorktree).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "丢弃并删除" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认丢弃并删除" }));
    await waitFor(() =>
      expect(client.discardWorktree).toHaveBeenCalledWith(
        "general",
        "rebased",
        expect.objectContaining({ headCommit: "d".repeat(40), confirmation: "c".repeat(64) }),
      ),
    );
    await screen.findByText("已丢弃并删除 feat/rebased，丢掉 22 个提交。");
    await waitFor(() => expect(screen.queryByText("feat/rebased")).toBeNull());
  });

  it("shows why a discard was refused and keeps the task line", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({
      worktrees: [{ ...row("rebased", false), dirty: false, merged: false, discardable: true }],
      autoCleanup: false,
      cleanupBatch: null,
    });
    client.discardWorktree.mockRejectedValueOnce(new Error("分支在你确认后又有了新提交"));
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认丢弃并删除" }));
    await screen.findByText("分支在你确认后又有了新提交");
    expect(screen.queryByText("确认丢弃 feat/rebased？")).toBeNull();
    expect(screen.getByText("feat/rebased")).toBeTruthy();
  });

  it.each(["before", "after"])(
    "invalidates discard if a legacy checkout changes %s the preview arrives",
    async (when) => {
      const client = api();
      const unmerged = {
        ...row("legacy", false),
        dirty: false,
        merged: false,
        discardable: true,
        legacyCheckout: "1".repeat(64),
      };
      const inventory = { worktrees: [unmerged], autoCleanup: true, cleanupBatch: null };
      client.worktrees.mockResolvedValue(inventory);
      let release!: () => void;
      if (when === "before") {
        client.worktreeDiscardPreview.mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            headCommit: "d".repeat(40),
            total: 0,
            commits: [],
            confirmation: "c".repeat(64),
          };
        });
      }
      render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
      fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
      if (when === "after") await screen.findByText("确认丢弃 feat/legacy？");
      client.worktrees.mockResolvedValue({
        ...inventory,
        worktrees: [{ ...unmerged, legacyCheckout: "2".repeat(64) }],
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      if (when === "before") await act(async () => release());
      expect(screen.queryByText("确认丢弃 feat/legacy？")).toBeNull();
      expect(client.discardWorktree).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "丢弃并删除" }));
      fireEvent.click(await screen.findByRole("button", { name: "确认丢弃并删除" }));
      expect(client.discardWorktree).toHaveBeenCalledWith(
        "general",
        "legacy",
        expect.objectContaining({ headCommit: "d".repeat(40), confirmation: "c".repeat(64) }),
        "2".repeat(64),
      );
      await screen.findByText("已丢弃并删除 feat/legacy，丢掉 22 个提交。");
    },
  );

  it("closes an open discard confirmation once another window's discard failed", async () => {
    const client = api();
    const unmerged = { ...row("rebased", false), dirty: false, merged: false, discardable: true };
    const inventory = { worktrees: [unmerged], autoCleanup: false, cleanupBatch: null };
    client.worktrees.mockResolvedValue(inventory);
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并删除" }));
    await screen.findByText("确认丢弃 feat/rebased？");
    // 普通刷新、内容没变：确认框留着
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(client.worktrees).toHaveBeenCalledTimes(2));
    await screen.findByText("确认丢弃 feat/rebased？");
    client.worktrees.mockResolvedValue({
      ...inventory,
      worktrees: [
        {
          ...unmerged,
          worktree: {
            ...unmerged.worktree,
            phase: "error" as const,
            discardFailed: true as const,
            discardRevision: "7c1c1d5e-3f0b-4a53-9f0e-0d6f3c1b2a11",
          },
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(screen.queryByText("确认丢弃 feat/rebased？")).toBeNull());
    expect(client.discardWorktree).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "丢弃并删除" })).toBeTruthy();
  });

  it("requests a fresh worktree scan only when clicking manual refresh", async () => {
    const client = api();
    render(<WorktreePanel roomId="general" api={client} onClose={() => undefined} />);
    await screen.findByText("feat/clean");
    expect(client.worktrees).toHaveBeenCalledWith("general");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(client.worktrees).toHaveBeenCalledWith("general", { fresh: true }));
  });
});

describe.each(["zh-CN", "en"] as const)("managed worktree results in %s", (locale) => {
  const previous = getLocalePreference();
  beforeEach(() => setLocalePreference(locale));
  afterEach(() => setLocalePreference(previous));

  const english = locale === "en";
  const branch = "feat/topic";
  const removed = english
    ? "Deleted task directory /repo-wt/topic."
    : "已删除任务目录 /repo-wt/topic。";
  const discarded = english
    ? "Discarded and deleted feat/topic, dropping 2 commits."
    : "已丢弃并删除 feat/topic，丢掉 2 个提交。";
  const cleaned = english ? "Cleaned up 1 checkout; retained 0." : "已清理 1 个目录，保留 0 个。";
  const unconfirmed = english
    ? "Could not confirm whether branch feat/topic was deleted."
    : "无法确认分支 feat/topic 是否已删除。";
  const noDetail = english
    ? "The server issued a branch warning without details."
    : "服务器发出了分支警告，但未提供详情。";
  const original = "分支操作异常\n  Git: E_BUSY_5686  ";
  const shallow = serverText("error.worktree.branchShallowBoundary", { branch });
  const protectedBranch = serverText("error.worktree.branchProtected", { branch });
  const retained = serverText("error.worktree.branchRetained", { branch });
  const timeout = serverText("error.worktree.lookupTimeout", { seconds: 30 });
  const future = { key: "future.worktree.reason" };
  const nested = serverText("error.worktree.operation", {
    reason: serverText("error.worktree.repository", { reason: future }),
  });
  const empty = { autoCleanup: false, cleanupBatch: null, worktrees: [] };
  const unmerged = { ...row("topic", false), dirty: false, merged: false, discardable: true };

  it("warns about permanent loss and conditional branch deletion before discard (#5810)", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({ ...empty, worktrees: [unmerged] });
    render(<WorktreePanel roomId="general" api={client} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByText(t("丢弃并删除")));
    const warning = (await screen.findByRole("alert")).textContent;
    expect(warning).toMatch(
      english ? /main branch.*lost permanently/ : /未合入主分支.*可能无法恢复/,
    );
    expect(warning).toMatch(
      english
        ? /rechecks.*stops if files have changed.*task.*new commits/
        : /重新核对.*文件有改动.*任务占用.*分支有新提交.*停止删除/,
    );
    expect(warning).toMatch(
      english
        ? /try to delete the local branch.*Check the result after deletion/
        : /尝试删除本地分支.*请核对删除结果/,
    );
    expect(client.discardWorktree).not.toHaveBeenCalled();
  });

  it("explains the keep option and conditional branch deletion before cleanup (#5810)", async () => {
    const client = api();
    client.worktrees.mockResolvedValue({ ...empty, worktrees: [row("topic", true)] });
    render(<WorktreePanel roomId="general" api={client} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText(`${t("选择目录")} ${branch}`));
    fireEvent.click(screen.getByText(t("清理选中（{0}）", { 0: 1 })));
    const keep = await screen.findByLabelText<HTMLInputElement>(t("保留分支"));
    const warning = screen.getByRole("alert").textContent;
    expect(warning).toContain(
      english
        ? "Select “Keep branches” to remove only the directories"
        : "勾选「保留分支」可只清理目录",
    );
    expect(warning).toMatch(
      english
        ? /unchecked.*try to delete.*local branches.*Check the cleanup results/
        : /不勾选.*尝试删除.*本地分支.*请核对清理结果/,
    );
    expect(warning).not.toMatch(/短期内还能找回|can still be recovered/);
    expect(keep.checked).toBe(false);
    fireEvent.click(keep);
    expect(keep.checked).toBe(true);
    expect(client.cleanupWorktrees).not.toHaveBeenCalled();
  });

  async function confirmDiscard() {
    fireEvent.click(await screen.findByText(t("丢弃并删除")));
    fireEvent.click(await screen.findByText(t("确认丢弃并删除")));
  }

  async function confirmCleanup(count: number, keep = false) {
    fireEvent.click(await screen.findByText(t("选择可清理项（{0}）", { 0: count })));
    fireEvent.click(screen.getByText(t("清理选中（{0}）", { 0: count })));
    if (keep) fireEvent.click(await screen.findByLabelText(t("保留分支")));
    fireEvent.click(await screen.findByText(t("确认清理")));
  }

  describe.each(["discard", "cleanup"] as const)("%s", (action) => {
    const discard = action === "discard";
    it.each([
      ["no reason", { branchDeleted: false }, unconfirmed],
      ["no branch status", {}, unconfirmed],
      ["blank reason", { branchDeleted: false, branchError: "  " }, unconfirmed],
      ["legacy warning", { branchDeleted: false, branchError: original }, original],
      [
        "unknown reason",
        { branchDeleted: false, branchErrorText: future, branchError: original },
        original,
      ],
      [
        "nested unknown reason",
        { branchDeleted: false, branchErrorText: nested, branchError: original },
        original,
      ],
      [
        "structured only",
        { branchDeleted: false, branchErrorText: protectedBranch },
        renderServerText(protectedBranch, locale),
      ],
      [
        "shallow boundary",
        { branchDeleted: false, branchErrorText: shallow, branchError: original },
        renderServerText(shallow, locale),
      ],
      [
        "translated warning",
        { branchDeleted: false, branchErrorText: retained, branchError: original },
        renderServerText(retained, locale),
      ],
      ["success", { branchDeleted: true }, undefined],
      ["success with warning", { branchDeleted: true, branchError: original }, original],
      [
        "success with translated warning",
        { branchDeleted: true, branchErrorText: timeout, branchError: original },
        renderServerText(timeout, locale),
      ],
      ["success with empty warning", { branchDeleted: true, branchError: "" }, noDetail],
    ] as const)(
      "keeps the directory and branch outcomes after refresh for %s",
      async (_, result, warning) => {
        const client = api();
        const topic = discard ? unmerged : row("topic", true);
        client.worktrees
          .mockResolvedValueOnce({ ...empty, worktrees: [topic] })
          .mockResolvedValue(empty);
        const actions = {
          ...client,
          // 兼容旧响应，模拟缺少当前类型要求的 branchDeleted 字段。
          discardWorktree: vi
            .fn()
            .mockResolvedValue({ discarded: ["a".repeat(40), "b".repeat(40)], ...result }),
          cleanupWorktrees: async () => ({ results: [{ id: "topic", removed: true, ...result }] }),
        };
        render(<WorktreePanel roomId="general" api={actions} onClose={vi.fn()} />);
        if (discard) await confirmDiscard();
        else await confirmCleanup(1);
        await screen.findByText(t("还没有 Hive 登记的任务目录。"));
        const success = "branchDeleted" in result && result.branchDeleted;
        const summary = discard ? (success ? discarded : removed) : cleaned;
        expect(screen.getByRole("status").textContent).toBe(
          [summary, warning].filter(Boolean).join("\n"),
        );
      },
    );
  });

  it("keeps the discard result through a failed refresh and a retry", async () => {
    const client = api();
    client.worktrees
      .mockResolvedValueOnce({ ...empty, worktrees: [unmerged] })
      .mockRejectedValueOnce(new Error("E_REFRESH"))
      .mockResolvedValue(empty);
    const result = {
      branchDeleted: false,
      discarded: ["a".repeat(40)],
      branchErrorText: nested,
      branchError: original,
    };
    const actions = { ...client, discardWorktree: async () => result };
    render(<WorktreePanel roomId="general" api={actions} onClose={vi.fn()} />);
    await confirmDiscard();
    await screen.findByText("E_REFRESH");
    expect(screen.getByRole("status").textContent).toBe(`${removed}\n${original}`);
    fireEvent.click(screen.getByRole("button", { name: t("刷新") }));
    await screen.findByText(t("还没有 Hive 登记的任务目录。"));
    expect(screen.getByRole("status").textContent).toBe(`${removed}\n${original}`);
  });

  it("counts directories, matches branches by id and prefers the removal error", async () => {
    const client = api();
    const busy = row("busy", true);
    client.worktrees
      .mockResolvedValueOnce({
        ...empty,
        worktrees: [row("done", true), busy, row("topic", true)],
      })
      .mockResolvedValue({ ...empty, worktrees: [busy] });
    const results = [
      { id: "topic", removed: true, branchDeleted: false },
      {
        id: "busy",
        removed: false,
        error: "E_BUSY",
        branchErrorText: retained,
        branchError: original,
      },
      { id: "done", removed: true, branchDeleted: true },
    ];
    render(
      <WorktreePanel
        roomId="general"
        api={{ ...client, cleanupWorktrees: async () => ({ results }) }}
        onClose={vi.fn()}
      />,
    );
    await confirmCleanup(3);
    const summary = english
      ? "Cleaned up 2 checkouts; retained 1."
      : "已清理 2 个目录，保留 1 个。";
    expect((await screen.findByRole("status")).textContent).toBe(
      [summary, unconfirmed, "E_BUSY"].join("\n"),
    );
  });

  it("does not warn for an intentional keep and preserves real warnings through a failed refresh", async () => {
    const client = api();
    client.worktrees
      .mockResolvedValueOnce({
        ...empty,
        worktrees: [row("keep", true), row("topic", true)],
      })
      .mockRejectedValueOnce(new Error("E_REFRESH"))
      .mockResolvedValue(empty);
    const results = [
      { id: "keep", removed: true, branchDeleted: false },
      { id: "topic", removed: true, branchDeleted: false, branchErrorText: retained },
    ];
    render(
      <WorktreePanel
        roomId="general"
        api={{ ...client, cleanupWorktrees: async () => ({ results }) }}
        onClose={vi.fn()}
      />,
    );
    await confirmCleanup(2, true);
    await screen.findByText("E_REFRESH");
    const summary = english
      ? "Cleaned up 2 checkouts; retained 0."
      : "已清理 2 个目录，保留 0 个。";
    const expected = [summary, renderServerText(retained, locale)].join("\n");
    expect(screen.getByRole("status").textContent).toBe(expected);
    fireEvent.click(screen.getByRole("button", { name: t("刷新") }));
    await screen.findByText(t("还没有 Hive 登记的任务目录。"));
    expect(screen.getByRole("status").textContent).toBe(expected);
  });
});

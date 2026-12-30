// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ManualWorktreeContext,
  ManualWorktreeList,
  ManualWorktreePreview,
} from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { ManualWorktrees } from "./worktree-manual";

const room = {
  roomId: "project",
  roomCreatedAt: "2026-02-01T00:00:00.000Z",
  workspace: "/repo/src",
};
const context = { ...room, repo: "/repo", repositoryId: "a".repeat(64) };
const other = { ...context, repositoryId: "b".repeat(64) };
const list: ManualWorktreeList = {
  context,
  worktrees: ["/one", "/two", "/three"].map((path) => ({
    path,
    dirty: false,
    untracked: false,
    ignored: false,
    merged: true,
    removable: true,
  })),
};
const preview = (path: string, source: ManualWorktreeContext = context): ManualWorktreePreview => ({
  path,
  context: source,
  headCommit: "c".repeat(40),
  confirmation: "d".repeat(64),
  total: 0,
  merged: true,
  commits: [],
  leftovers: {
    items: [{ path: ".env", files: 1, bytes: 20 }],
    sensitive: [".env"],
    omitted: 0,
    files: 1,
    bytes: 20,
    sensitiveOmitted: 0,
    confirmation: "e".repeat(64),
  },
});

function api() {
  return {
    canManage: true,
    manualWorktrees: vi.fn<LocalAgentsState["manualWorktrees"]>().mockResolvedValue(list),
    manualWorktreePreview: vi.fn<LocalAgentsState["manualWorktreePreview"]>(async (_, path) =>
      preview(path),
    ),
    removeManualWorktree: vi.fn<LocalAgentsState["removeManualWorktree"]>(),
  };
}

function panel(client: ReturnType<typeof api>, version = 0) {
  return <ManualWorktrees {...room} api={client} version={version} disabled={false} />;
}

const review = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "查看并删除 /one" }));
const blocked = async () => {
  await screen.findByText(/已停用手工目录操作/);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
};
const poll = () => fireEvent(document, new Event("visibilitychange"));

afterEach(cleanup);

describe("manual worktree panel context", () => {
  it.each(["roomCreatedAt", "roomId", "workspace", "missing"] as const)(
    "rejects a first list with a stale or missing %s",
    async (key) => {
      const client = api();
      client.manualWorktrees.mockResolvedValueOnce(
        key === "missing"
          ? ({ worktrees: list.worktrees } as ManualWorktreeList)
          : {
              ...list,
              context: {
                ...context,
                [key]: key === "roomCreatedAt" ? "2026-03-01T00:00:00.000Z" : "different",
              },
            },
      );
      render(panel(client));
      await blocked();
      expect(client.manualWorktreePreview).not.toHaveBeenCalled();
    },
  );

  it("never races a second unbound request against a pending first list", async () => {
    const client = api();
    let finish!: (rows: ManualWorktreeList) => void;
    client.manualWorktrees.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(panel(client));
    view.rerender(panel(client, 1));
    poll();
    expect(client.manualWorktrees).toHaveBeenCalledOnce();
    await act(async () => finish(list));
    await review();
    await screen.findByText("仓库主目录");
    expect(screen.getByText("/repo")).toBeTruthy();
    expect(client.manualWorktreePreview).toHaveBeenCalledWith(room.roomId, "/one", context);
  });

  it("keeps a checked review during a matching poll, then stops on a same-path replacement", async () => {
    const client = api();
    const view = render(panel(client));
    await review();
    fireEvent.click(await screen.findByLabelText("这些文件我确认不要了"));
    client.manualWorktrees
      .mockResolvedValueOnce({ context })
      .mockResolvedValueOnce({ context: other });
    await act(async () => {
      poll();
    });
    expect(client.manualWorktrees).toHaveBeenLastCalledWith(room.roomId, {
      workspace: room.workspace,
      roomCreatedAt: room.roomCreatedAt,
      repositoryId: context.repositoryId,
      checkOnly: true,
    });
    expect(screen.getByRole("button", { name: "确认删除" })).toHaveProperty("disabled", false);
    poll();
    await blocked();
    view.rerender(panel(client, 1));
    expect(client.manualWorktrees).toHaveBeenCalledTimes(3);
    view.unmount();
    render(panel(client));
    await review();
    expect(await screen.findByLabelText("这些文件我确认不要了")).toHaveProperty("checked", false);
  });

  it("stops at the first mismatched preview and drops the entire selection", async () => {
    const client = api();
    client.manualWorktreePreview
      .mockResolvedValueOnce(preview("/one"))
      .mockResolvedValueOnce(preview("/two", other));
    render(panel(client));
    fireEvent.click(await screen.findByText("选择已合入的（3）"));
    fireEvent.click(screen.getByText("查看并删除选中（3）"));
    await blocked();
    expect(client.manualWorktreePreview.mock.calls).toEqual([
      [room.roomId, "/one", context],
      [room.roomId, "/two", context],
    ]);
    expect(client.removeManualWorktree).not.toHaveBeenCalled();
  });

  it("ignores a late review and sends no more previews after refresh detects a change", async () => {
    const client = api();
    let finish!: (value: ManualWorktreePreview) => void;
    client.manualWorktreePreview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(panel(client));
    fireEvent.click(await screen.findByText("选择已合入的（3）"));
    fireEvent.click(screen.getByText("查看并删除选中（3）"));
    client.manualWorktrees.mockRejectedValueOnce({ code: "WORKTREE_CONTEXT_CHANGED" });
    view.rerender(panel(client, 1));
    await blocked();
    await act(async () => finish(preview("/one")));
    expect(client.manualWorktreePreview).toHaveBeenCalledOnce();
    expect(screen.queryByText("确认删除")).toBeNull();
  });

  it("does not revive an in-flight review after a poll fails", async () => {
    const client = api();
    let finish!: (value: ManualWorktreePreview) => void;
    client.manualWorktreePreview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(panel(client));
    await review();
    client.manualWorktrees.mockRejectedValueOnce(new Error("offline"));
    poll();
    await screen.findByText("offline");
    await act(async () => finish(preview("/one")));
    expect(screen.queryByText("确认删除")).toBeNull();
  });

  it.each(["old server", "wrong directory", "wrong repo"])(
    "rejects a preview from the %s",
    async (kind) => {
      const client = api();
      const response = preview(kind === "wrong directory" ? "/two" : "/one");
      if (kind === "old server") Reflect.deleteProperty(response, "context");
      else if (kind === "wrong repo") response.context = { ...context, repo: "/different" };
      client.manualWorktreePreview.mockResolvedValueOnce(response);
      render(panel(client));
      await review();
      await blocked();
    },
  );

  it.each(["offline", "changed"])(
    "keeps the branch retention reason if the next refresh fails (%s)",
    async (failure) => {
      const client = api();
      client.removeManualWorktree.mockResolvedValueOnce({
        branchDeleted: false,
        branchError: "分支仍在使用，已保留",
      });
      client.manualWorktrees
        .mockResolvedValueOnce(list)
        .mockRejectedValueOnce(
          failure === "offline" ? new Error("offline") : { code: "WORKTREE_CONTEXT_CHANGED" },
        );
      render(panel(client));
      await review();
      fireEvent.click(await screen.findByLabelText("这些文件我确认不要了"));
      fireEvent.click(screen.getByText("确认删除"));
      if (failure === "offline") await screen.findByText("offline");
      else await blocked();
      expect(screen.getByText(/已删除 1 个目录/).textContent).toContain("分支仍在使用，已保留");
    },
  );

  it("uses the original repository after failed removal and remains stopped through refresh", async () => {
    const client = api();
    client.removeManualWorktree.mockRejectedValueOnce({ code: "WORKTREE_UNSAFE" });
    client.manualWorktrees
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce({ ...list, context: other });
    const view = render(panel(client));
    await review();
    fireEvent.click(await screen.findByLabelText("这些文件我确认不要了"));
    fireEvent.click(screen.getByText("确认删除"));
    await blocked();
    expect(client.manualWorktrees).toHaveBeenLastCalledWith(room.roomId, {
      workspace: room.workspace,
      roomCreatedAt: room.roomCreatedAt,
      repositoryId: context.repositoryId,
      fresh: true,
    });
    view.rerender(panel(client, 2));
    poll();
    await waitFor(() => expect(client.manualWorktrees).toHaveBeenCalledTimes(2));
    expect(client.removeManualWorktree).toHaveBeenCalledOnce();
  });
});

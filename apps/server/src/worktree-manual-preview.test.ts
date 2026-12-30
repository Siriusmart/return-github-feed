import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "./database.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 20_000 });

describe("manual worktree panel identity", () => {
  const roomId = "panel";
  const branch = "fix/manual";
  const changed = { code: "WORKTREE_CONTEXT_CHANGED" };
  let root: string;
  let repo: string;
  let directory: string;
  let db: HiveDatabase;
  let manager: WorktreeManager;

  async function git(cwd: string, ...args: string[]) {
    const result = await worktreeGit(cwd, args);
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-manual-preview-")));
    repo = path.join(root, "A");
    directory = path.join(root, "work");
    await git(root, "init", "-qb", "main", repo);
    await git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--no-gpg-sign",
      "--allow-empty",
      "-qm",
      "start",
    );
    await git(repo, "worktree", "add", "-qb", branch, directory);
    db = new HiveDatabase(":memory:");
    db.createRoom({ id: roomId, workspace: repo });
    manager = new WorktreeManager({ database: db, activeInvocations: () => [] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function room() {
    const current = db.getRoom(roomId)!;
    return { roomId, roomCreatedAt: current.createdAt, workspace: current.workspace! };
  }

  function replace(folder: string) {
    const saved = path.join(root, "saved");
    renameSync(folder, saved);
    mkdirSync(folder);
    for (const name of readdirSync(saved))
      renameSync(path.join(saved, name), path.join(folder, name));
  }

  it("identifies the primary checkout for a room inside a linked checkout", async () => {
    const sibling = path.join(root, "sibling");
    await git(repo, "worktree", "add", "--detach", "-q", sibling);
    const workspace = path.join(sibling, "subdir");
    mkdirSync(workspace);
    db.updateRoom(roomId, { workspace });
    const { context } = await manager.manualList(room(), room());
    expect(context).toMatchObject({
      ...room(),
      repo,
      repositoryId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect((await manager.manualList(room(), { ...context, fresh: true })).context).toEqual(
      context,
    );
    const preview = await manager.manualRoomPreview(room(), directory, context);
    expect(preview).toMatchObject({ context, path: directory, branch });
    expect(
      await manager.removeManual(room(), {
        path: directory,
        confirmation: preview.confirmation,
        by: "Alice",
        roomId,
      }),
    ).toMatchObject({ branchDeleted: true });
  });

  it("rejects a stale first list, refresh and preview after migrating the same path and branch", async () => {
    const original = room();
    const { context } = await manager.manualList(original, original);
    const other = path.join(root, "B");
    await git(root, "clone", "--no-local", "-q", repo, other);
    await git(other, "remote", "remove", "origin");
    const moved = path.join(root, "moved");
    await git(repo, "worktree", "move", directory, moved);
    await git(other, "worktree", "add", "-qb", branch, directory);
    db.updateRoom(roomId, { workspace: other });
    await expect(manager.manualList(room(), original)).rejects.toMatchObject(changed);
    await expect(manager.manualList(room(), { ...context, fresh: true })).rejects.toMatchObject(
      changed,
    );
    await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject(
      changed,
    );
    const next = await manager.manualList(room(), room());
    expect(next.context.repo).toBe(other);
    expect((await manager.manualRoomPreview(room(), directory, next.context)).context).toEqual(
      next.context,
    );
    expect(await git(other, "rev-parse", branch)).toBe(await git(repo, "rev-parse", branch));
    expect(existsSync(moved) && existsSync(directory)).toBe(true);
  });

  it("checks identity on polls without scanning checkout contents", async () => {
    const { context } = await manager.manualList(room(), room());
    const target = manager as unknown as { manualRows: () => Promise<unknown> };
    const scan = vi.spyOn(target, "manualRows");
    const poll = () => manager.manualList(room(), { ...context, checkOnly: true });
    expect(await poll()).toEqual({ context });
    replace(path.join(repo, ".git"));
    await expect(poll()).rejects.toMatchObject(changed);
    expect(scan).not.toHaveBeenCalled();
  });

  it("reports the changed context even if moving a repo interrupts the initial scan", async () => {
    const target = manager as unknown as { manualRows: () => Promise<unknown> };
    vi.spyOn(target, "manualRows").mockImplementationOnce(async () => {
      renameSync(repo, path.join(root, "moved"));
      throw new Error("interrupted");
    });
    await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
  });

  it.each(["recreated room", "workspace", "checkout", "common directory"])(
    "rejects an old context despite identical commits and paths after changing the %s",
    async (change) => {
      const { context } = await manager.manualList(room(), room());
      if (change === "recreated room") {
        db.deleteRoomRecords(roomId);
        db.createRoom({ id: roomId, workspace: repo });
      } else if (change === "workspace") {
        const workspace = path.join(repo, "subdir");
        mkdirSync(workspace);
        db.updateRoom(roomId, { workspace });
      } else replace(change === "checkout" ? repo : path.join(repo, ".git"));
      await expect(manager.manualList(room(), context)).rejects.toMatchObject(changed);
      await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject(
        changed,
      );
      // 同一路径、同一提交，也不能复用旧仓库的干净状态。
      writeFileSync(path.join(directory, "untracked"), "new");
      const next = await manager.manualList(room(), room());
      expect(next.context.repositoryId).not.toBe(context.repositoryId);
      expect(next.worktrees).toMatchObject([{ untracked: true, removable: false }]);
    },
  );

  it.each(["inspectManual", "manualScope"] as const)(
    "rechecks the room and repository after awaiting %s",
    async (method) => {
      const { context } = await manager.manualList(room(), room());
      const target = manager as unknown as Record<
        typeof method,
        (...args: unknown[]) => Promise<unknown>
      >;
      const original = target[method].bind(manager);
      vi.spyOn(target, method).mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        if (method === "inspectManual") replace(path.join(repo, ".git"));
        else db.updateRoom(roomId, { workspace: root });
        return result;
      });
      const request =
        method === "inspectManual"
          ? manager.manualList(room(), { ...context, fresh: true })
          : manager.manualRoomPreview(room(), directory, context);
      await expect(request).rejects.toMatchObject(changed);
      expect(existsSync(directory)).toBe(true);
    },
  );
});

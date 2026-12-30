import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualWorktreeContext } from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { slowOps } from "./slow-ops.js";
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
    writeFileSync(path.join(repo, "seed"), "test");
    await git(repo, "add", "seed");
    await git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--no-gpg-sign",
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

  async function linkedRoom() {
    const sibling = path.join(root, "sibling");
    await git(repo, "worktree", "add", "--detach", "-q", sibling);
    const workspace = path.join(sibling, "subdir");
    mkdirSync(workspace);
    db.updateRoom(roomId, { workspace });
  }

  async function separateGitDir(metadata = path.join(root, "meta.git")) {
    const split = path.join(root, "split");
    mkdirSync(path.dirname(metadata), { recursive: true });
    await git(root, "clone", "-q", "--no-local", "--separate-git-dir", metadata, repo, split);
    await git(split, "remote", "remove", "origin");
    repo = split;
    directory = path.join(root, "other");
    await git(repo, "worktree", "add", "-qb", branch, directory);
    db.updateRoom(roomId, { workspace: repo });
    return metadata;
  }

  const operations = ["poll", "refresh", "preview"] as const;
  type Operation = (typeof operations)[number];
  function request(operation: Operation, context: ManualWorktreeContext) {
    return operation === "preview"
      ? manager.manualRoomPreview(room(), directory, context)
      : manager.manualList(room(), {
          ...context,
          ...(operation === "poll" ? { checkOnly: true } : { fresh: true }),
        });
  }

  describe("confirming a removal from the room panel", () => {
    const confirm = (confirmation: string) =>
      manager.removeManual(room(), { roomId, by: "Alice", path: directory, confirmation });
    const tip = () => git(repo, "branch", "--list", "--format=%(objectname)", branch);
    async function review() {
      const { context } = await manager.manualList(room(), room());
      return manager.manualRoomPreview(room(), directory, context);
    }

    it("invalidates the panel and confirmation after A → B → A, then accepts a fresh review", async () => {
      const before = await review();
      const other = path.join(repo, "subdir");
      mkdirSync(other);
      db.updateRoom(roomId, { workspace: other });
      await expect(confirm(before.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(before.headCommit);
      db.updateRoom(roomId, { workspace: repo });
      for (const op of operations)
        await expect(request(op, before.context)).rejects.toMatchObject(changed);
      await expect(confirm(before.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(before.headCommit);

      const after = await review();
      expect(after.context.repositoryId).not.toBe(before.context.repositoryId);
      expect(after.confirmation).not.toBe(before.confirmation);
      db.updateRoom(roomId, { workspace: repo, name: "Renamed" });
      expect(await confirm(after.confirmation)).toEqual({
        removed: true,
        branchDeleted: true,
        branch,
      });
      expect(existsSync(directory)).toBe(false);
      expect(await tip()).toBe("");
    });

    it("does not rebind a first list when an initially unset workspace revision changes", async () => {
      vi.spyOn(db, "manualWorkspaceRevision").mockReturnValueOnce(undefined).mockReturnValue("new");
      await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
      expect(existsSync(directory)).toBe(true);
    });

    it("checks the final branch in the actual separate Git directory, including trailing whitespace", async () => {
      const trimmed = path.join(root, "store");
      await separateGitDir(trimmed + "\u00a0");
      mkdirSync(path.join(trimmed, "refs/heads/fix"), { recursive: true });
      const other = path.join(trimmed, "refs/heads", branch);
      writeFileSync(other, "unrelated");
      const preview = await review();
      expect(preview.context.repo).toBe(repo);
      expect(await confirm(preview.confirmation)).toEqual({
        removed: true,
        branchDeleted: true,
        branch,
      });
      expect(existsSync(directory)).toBe(false);
      expect(existsSync(other)).toBe(true);
      expect(await tip()).toBe("");
    });

    it("checks dependency copies only against the primary directory shown for confirmation", async () => {
      const primary = path.join(root, "primary");
      mkdirSync(primary);
      writeFileSync(path.join(repo, ".git/info/exclude"), "node_modules/\n");
      await git(repo, "config", "core.worktree", primary);
      const relative = "node_modules/pkg/.env";
      for (const base of [directory, repo]) {
        mkdirSync(path.join(base, "node_modules/pkg"), { recursive: true });
        writeFileSync(path.join(base, relative), "test");
      }
      const { context, worktrees } = await manager.manualList(room(), room());
      expect(context.repo).toBe(primary);
      expect(worktrees).toMatchObject([{ path: directory, ignored: true }]);
      const preview = await manager.manualRoomPreview(room(), directory, context);
      expect(preview.leftovers?.sensitive).toContain(relative);
      expect(existsSync(path.join(directory, relative))).toBe(true);
    });

    async function trackEntry(target: string) {
      const entry = path.join(directory, "exit");
      symlinkSync(target, entry, "junction");
      await git(directory, "add", "exit");
      await git(
        directory,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "track entry",
      );
      return entry;
    }

    it("protects a primary entry and the linked room's own private worktree entry independently", async () => {
      await linkedRoom();
      const sibling = path.dirname(room().workspace);
      const entry = await trackEntry(sibling);
      await git(repo, "config", "extensions.worktreeConfig", "true");
      await git(repo, "config", "--worktree", "core.worktree", repo);
      const set = (value: string) => git(sibling, "config", "--worktree", "core.worktree", value);
      await set(sibling);
      const before = await review();
      await set(entry);
      for (const op of operations)
        await expect(request(op, before.context)).rejects.toMatchObject(changed);
      await expect(confirm(before.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await expect(review()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(await tip()).toBe(before.headCommit);
      expect(realpathSync.native(entry)).toBe(sibling);
      await set(sibling);
      expect(await confirm((await review()).confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(await git(sibling, "rev-parse", "--show-toplevel")).toBe(sibling);
    });

    it("protects a primary entry change between two safe routes to the same endpoint", async () => {
      const alias = path.join(root, "alias");
      symlinkSync(repo, alias, "junction");
      await git(repo, "config", "core.worktree", repo);
      const before = await review();
      await git(repo, "config", "core.worktree", alias);
      for (const op of operations)
        await expect(request(op, before.context)).rejects.toMatchObject(changed);
      await expect(confirm(before.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(await tip()).toBe(before.headCommit);
      const next = await review();
      expect(next.context.repo).toBe(before.context.repo);
      expect(await confirm(next.confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
    });

    it.each(["config", "config.worktree", "disabled"])(
      "protects the primary configuration file reached through the checkout (%s)",
      async (kind) => {
        const primary = path.join(root, "primary");
        const outside = path.join(root, "settings");
        mkdirSync(primary);
        mkdirSync(outside);
        const entry = await trackEntry(outside);
        const local = kind === "config.worktree";
        if (local) await git(repo, "config", "extensions.worktreeConfig", "true");
        await git(repo, "config", ...(local ? ["--worktree"] : []), "core.worktree", primary);
        const before = await review();
        const name = kind === "config" ? kind : "config.worktree";
        const source = path.join(repo, ".git", name);
        const saved = path.join(outside, name);
        if (kind === "disabled") writeFileSync(saved, "[core]\n  worktree = ignored\n");
        else renameSync(source, saved);
        symlinkSync(path.join(entry, name), source, "file");
        const { context, worktrees } = await manager.manualList(room(), room());
        expect(context.repo).toBe(primary);
        await expect(confirm(before.confirmation)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(worktrees).toMatchObject([
          { path: directory, blocked: "workspace", removable: false },
        ]);
        await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(await tip()).toBe(before.headCommit);
        expect(realpathSync.native(source)).toBe(saved);
        rmSync(source);
        // 引用事务要求共享 config 是普通文件。独立配置可以经无关路径读取。
        if (kind === "config") renameSync(saved, source);
        else symlinkSync(saved, source, "file");
        expect(await confirm((await review()).confirmation)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
        expect(await git(repo, "rev-parse", "--show-toplevel")).toBe(primary);
        expect(existsSync(source)).toBe(true);
      },
    );

    it.each(["disabled", "overridden"] as const)(
      "keeps the effective primary entry when another core.worktree is %s",
      async (kind) => {
        const primary = path.join(root, "primary");
        mkdirSync(primary);
        const entry = await trackEntry(primary);
        if (kind === "disabled") {
          await git(repo, "config", "core.worktree", primary);
          await git(
            repo,
            "config",
            "--file",
            path.join(repo, ".git/config.worktree"),
            "core.worktree",
            entry,
          );
        } else {
          await git(repo, "config", "extensions.worktreeConfig", "true");
          await git(directory, "config", "--worktree", "core.worktree", directory);
          await git(repo, "config", "--worktree", "core.worktree", primary);
          await git(repo, "config", "--local", "core.worktree", entry);
        }
        const preview = await review();
        expect(preview.context.repo).toBe(primary);
        expect(await confirm(preview.confirmation)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
        expect(await git(repo, "rev-parse", "--show-toplevel")).toBe(primary);
      },
    );

    it("protects a primary entry when listing and confirming directly by repository path", async () => {
      const via = await trackEntry(repo);
      const before = await manager.manualPreview(repo, directory);
      await git(repo, "config", "core.worktree", via);
      const rows = await manager.manual(repo);
      await expect(
        manager.removeManual(repo, {
          roomId,
          by: "Alice",
          path: directory,
          confirmation: before.confirmation,
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(rows).toMatchObject([{ path: directory, blocked: "workspace", removable: false }]);
      await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(await tip()).toBe(before.headCommit);
      expect(realpathSync.native(via)).toBe(repo);
    });

    it("blocks removal of a directory containing the actual primary checkout", async () => {
      const primary = path.join(directory, "primary");
      mkdirSync(primary);
      await git(repo, "config", "core.worktree", primary);
      const { context, worktrees } = await manager.manualList(room(), room());
      expect(context.repo).toBe(primary);
      expect(worktrees).toMatchObject([
        { path: directory, blocked: "workspace", removable: false },
      ]);
      await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(existsSync(primary)).toBe(true);
    });

    it.each(["redirect", "replace", "unset"])(
      "checks the explicit primary checkout again at confirmation (%s)",
      async (change) => {
        await linkedRoom();
        await git(repo, "config", "extensions.worktreeConfig", "true");
        const primary = path.join(root, "primary");
        mkdirSync(primary);
        await git(repo, "config", "--worktree", "core.worktree", primary);
        const before = await review();
        expect(before.context.repo).toBe(primary);
        if (change === "replace") replace(primary);
        else if (change === "unset")
          await git(repo, "config", "--worktree", "--unset", "core.worktree");
        else await git(repo, "config", "--worktree", "core.worktree", repo);
        await expect(confirm(before.confirmation)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(existsSync(directory)).toBe(true);
        expect(await tip()).toBe(before.headCommit);
        if (change === "unset") {
          await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
          db.updateRoom(roomId, { workspace: repo });
        }
        const after = await review();
        expect(after.context.repo).toBe(change === "replace" ? primary : repo);
        expect(after.confirmation).not.toBe(before.confirmation);
        expect(await confirm(after.confirmation)).toEqual({
          removed: true,
          branchDeleted: true,
          branch,
        });
        expect(existsSync(directory)).toBe(false);
        expect(await tip()).toBe("");
      },
    );

    it.each(["relative", "absolute"])(
      "uses Git's link order and whitespace for the room, target and Hive marker (%s)",
      async (kind) => {
        await linkedRoom();
        await git(repo, "config", "core.worktree", repo);
        const home = path.dirname(room().workspace);
        const sibling = await git(home, "rev-parse", "--absolute-git-dir");
        symlinkSync(sibling, path.join(home, " via"), "junction");
        writeFileSync(
          path.join(home, ".git"),
          "gitdir:  via/../" + path.basename(sibling) + "\r\n",
        );
        const own = await git(directory, "rev-parse", "--absolute-git-dir");
        const link = path.join(root, "via");
        symlinkSync(own, link, "junction");
        const value = (kind === "relative" ? "../via" : link) + "/../" + path.basename(own);
        writeFileSync(path.join(directory, ".git"), "gitdir: " + value + "\n");
        writeFileSync(path.join(own, "superhive-id"), "another-hive");
        const { context, worktrees } = await manager.manualList(room(), room());
        expect(context.repo).toBe(repo);
        expect(worktrees?.find((item) => item.path === directory)).toMatchObject({
          branch,
          otherHive: true,
          removable: true,
        });
        const before = await manager.manualRoomPreview(room(), directory, context);
        expect(before).toMatchObject({ context, otherHive: true, branch });
        expect(await confirm(before.confirmation)).toEqual({
          removed: true,
          branchDeleted: true,
          branch,
        });
        expect(await tip()).toBe("");
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(home)).toBe(true);
      },
    );

    it.each(["absolute", "relative"])(
      "resolves a reverse gitdir link through a symlink before .. (%s)",
      async (kind) => {
        const own = await git(directory, "rev-parse", "--absolute-git-dir");
        const inner = path.join(root, "inner");
        const alias = path.join(root, "aliases", "via");
        const decoy = path.join(root, "aliases", "work");
        mkdirSync(inner);
        mkdirSync(decoy, { recursive: true });
        writeFileSync(path.join(decoy, "keep"), "untouched");
        symlinkSync(inner, alias, "junction");
        const value = (kind === "absolute" ? alias : path.relative(own, alias)) + "/../work/.git";
        writeFileSync(path.join(own, "gitdir"), value + "\n");
        const { worktrees, context } = await manager.manualList(room(), room());
        expect(worktrees).toMatchObject([{ path: directory, branch, removable: true }]);
        const preview = await manager.manualRoomPreview(room(), directory, context);
        expect(preview.path).toBe(directory);
        expect(await confirm(preview.confirmation)).toEqual({
          removed: true,
          branchDeleted: true,
          branch,
        });
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(path.join(decoy, "keep"))).toBe(true);
        expect(await tip()).toBe("");
      },
    );

    it.each(["protected", "detached", "in use"])(
      "reports the reviewed and actual branch outcome separately (%s)",
      async (kind) => {
        if (kind === "protected")
          await git(repo, "symbolic-ref", "refs/tags/pin", "refs/heads/" + branch);
        if (kind === "detached") await git(directory, "switch", "-q", "--detach");
        const other = path.join(root, "other");
        if (kind === "in use") await git(repo, "worktree", "add", "-q", "--force", other, branch);
        const preview = await review();
        expect(preview.branch).toBe(kind === "detached" ? undefined : branch);
        expect(preview.branchKept).toBe(kind === "protected" ? true : undefined);
        const result = await confirm(preview.confirmation);
        expect(existsSync(directory)).toBe(false);
        expect(await tip()).toBe(preview.headCommit);
        if (kind === "in use") {
          expect(await git(other, "branch", "--show-current")).toBe(branch);
          expect(result).toEqual({
            removed: true,
            branch,
            branchDeleted: false,
            branchError: expect.stringContaining(branch),
            branchErrorText: { key: "error.worktree.branchRetained", params: { branch } },
          });
        } else expect(result).toEqual({ removed: true, branchDeleted: false });
      },
    );
  });

  /** 在最后一次核对房间时，等指定入口的位置已读出，再模拟一次配置变化。 */
  function afterLocation(operation: Operation, cwd: string, change: () => void) {
    const last = operation === "poll" ? 1 : 2;
    let checks = 0;
    let locating = false;
    const inject = vi.fn(change);
    const spy = vi.spyOn(slowOps, "record").mockImplementation((event) => {
      if (event.name === "git symbolic-ref") checks++;
      if (checks === last && event.name === "git config") locating = true;
      if (locating && event.name === "git rev-parse" && event.repo === cwd) {
        spy.mockRestore();
        inject();
      }
      return false;
    });
    return inject;
  }

  describe.each(operations)("final checkout check on %s", (operation) => {
    it.each([
      "room",
      "primary",
      "room link",
      "primary link",
      "room link with conflicting switch",
      "primary link with conflicting switch",
    ])("rejects a private config change after reading the %s location", async (when) => {
      await linkedRoom();
      const sibling = path.dirname(room().workspace);
      const link = path.join(root, "current");
      const other = path.join(root, "B");
      mkdirSync(other);
      await git(repo, "config", "extensions.worktreeConfig", "true");
      await git(repo, "config", "--worktree", "core.worktree", repo);
      const moveLink = when.includes("link");
      if (moveLink) {
        symlinkSync(sibling, link, "junction");
        await git(sibling, "config", "--worktree", "core.worktree", link);
      }
      if (when.includes("conflicting switch")) {
        await git(sibling, "config", "--worktree", "extensions.worktreeConfig", "false");
        expect(await git(sibling, "config", "--local", "extensions.worktreeConfig")).toBe("true");
        expect(await git(sibling, "config", "extensions.worktreeConfig")).toBe("false");
      }
      const { context } = await manager.manualList(room(), room());
      const inject = afterLocation(
        operation,
        when.startsWith("room") ? room().workspace : repo,
        () => {
          if (moveLink) {
            renameSync(link, path.join(root, "saved-link"));
            symlinkSync(other, link, "junction");
          } else {
            execFileSync("git", ["-C", sibling, "config", "--worktree", "core.worktree", other]);
          }
        },
      );
      await expect(request(operation, context)).rejects.toMatchObject(changed);
      expect(inject).toHaveBeenCalledOnce();
      expect(realpathSync.native(await git(sibling, "rev-parse", "--show-toplevel"))).toBe(other);
      expect(existsSync(directory)).toBe(true);
    });

    it.each(["relative", "absolute"])(
      "follows the link before .. for %s primary paths, including after reopening",
      async (kind) => {
        const current = path.join(repo, "dest");
        const other = path.join(root, "C");
        const link = path.join(repo, "link");
        for (const folder of [repo, other]) {
          mkdirSync(path.join(folder, "sub"), { recursive: true });
          mkdirSync(path.join(folder, "dest"));
        }
        symlinkSync(path.join(repo, "sub"), link, "junction");
        const value = kind === "relative" ? "../link/../dest" : link + "/../dest";
        await git(repo, "config", "core.worktree", value);
        const { context } = await manager.manualList(room(), room());
        expect(context.repo).toBe(current);
        const inject = afterLocation(operation, repo, () => {
          renameSync(link, path.join(root, "saved-link"));
          symlinkSync(path.join(other, "sub"), link, "junction");
        });
        await expect(request(operation, context)).rejects.toMatchObject(changed);
        expect(inject).toHaveBeenCalledOnce();
        const actual = realpathSync.native(await git(repo, "rev-parse", "--show-toplevel"));
        expect(actual).toBe(path.join(other, "dest"));
        const next = await manager.manualList(room(), room());
        expect(next.context.repo).toBe(actual);
        expect(
          (await manager.manualRoomPreview(room(), directory, next.context)).context.repo,
        ).toBe(actual);
      },
    );
  });

  it.each(["implicit", "explicit"])(
    "uses the %s primary checkout with separate meta/.git storage",
    async (kind) => {
      await separateGitDir(path.join(root, "meta", ".git"));
      if (kind === "explicit") await git(repo, "config", "core.worktree", repo);
      const { context } = await manager.manualList(room(), room());
      expect(context.repo).toBe(repo);
      expect((await manager.manualRoomPreview(room(), directory, context)).context).toEqual(
        context,
      );
    },
  );

  it.each(["missing", "copy", "hardlink"])(
    "does not infer a primary from meta/.git with a %s file",
    async (kind) => {
      const meta = path.join(root, "meta");
      await separateGitDir(path.join(meta, ".git"));
      await linkedRoom();
      if (kind === "copy") writeFileSync(path.join(meta, "seed"), "test");
      if (kind === "hardlink") linkSync(path.join(repo, "seed"), path.join(meta, "seed"));
      await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
      await git(repo, "config", "core.worktree", repo);
      const { context } = await manager.manualList(room(), room());
      expect(context.repo).toBe(repo);
      expect((await manager.manualRoomPreview(room(), directory, context)).context.repo).toBe(repo);
      replace(repo);
      for (const op of operations)
        await expect(request(op, context)).rejects.toMatchObject(changed);
    },
  );

  it("stops a linked panel when the explicit main path disappears despite a matching index", async () => {
    await linkedRoom();
    await git(repo, "config", "core.worktree", repo);
    const { context } = await manager.manualList(room(), room());
    await git(repo, "config", "--unset", "core.worktree");
    for (const op of operations) await expect(request(op, context)).rejects.toMatchObject(changed);
    await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
    db.updateRoom(roomId, { workspace: repo });
    const direct = await manager.manualList(room(), room());
    expect(direct.context.repo).toBe(repo);
    expect((await manager.manualRoomPreview(room(), directory, direct.context)).context.repo).toBe(
      repo,
    );
  });

  it.each(["status", "add", "move", "mixed"])(
    "never uses a refreshed main index to infer a primary checkout (%s)",
    async (action) => {
      const meta = path.join(root, "meta");
      await separateGitDir(path.join(meta, ".git"));
      await linkedRoom();
      if (action === "move") {
        mkdirSync(path.join(repo, "src"));
        await git(repo, "mv", "seed", "src/seed");
        await git(repo, "add", "src/seed");
        renameSync(path.join(repo, "src"), path.join(meta, "src"));
      } else {
        if (action === "mixed") {
          writeFileSync(path.join(repo, "second"), "only in the primary checkout");
          await git(repo, "add", "second");
        }
        copyFileSync(path.join(repo, "seed"), path.join(meta, "seed"));
        if (action === "status") await git(meta, "status", "--porcelain");
        else await git(meta, "add", "seed");
      }
      expect(realpathSync.native(await git(meta, "rev-parse", "--show-toplevel"))).toBe(meta);
      await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
      db.updateRoom(roomId, { workspace: repo });
      const { context } = await manager.manualList(room(), room());
      expect(context.repo).toBe(repo);
      expect((await manager.manualRoomPreview(room(), directory, context)).context).toEqual(
        context,
      );
    },
  );

  it.each(["primary relative", "primary absolute", "linked relative", "linked absolute"])(
    "accepts a valid gitfile through link/.. at the %s entry",
    async (kind) => {
      let workspace: string;
      if (kind.startsWith("linked")) {
        await linkedRoom();
        await git(repo, "config", "core.worktree", repo);
        workspace = path.dirname(room().workspace);
      } else {
        await separateGitDir();
        workspace = repo;
      }
      const own = realpathSync.native(await git(workspace, "rev-parse", "--absolute-git-dir"));
      const link = path.join(workspace, "via");
      symlinkSync(own, link, "junction");
      const target = (kind.endsWith("absolute") ? link : "via") + "/../" + path.basename(own);
      writeFileSync(path.join(workspace, ".git"), `gitdir: ${target}\n`);
      expect(realpathSync.native(await git(workspace, "rev-parse", "--absolute-git-dir"))).toBe(
        own,
      );
      const { context } = await manager.manualList(room(), room());
      expect(context.repo).toBe(repo);
      for (const op of operations) expect((await request(op, context)).context).toEqual(context);
    },
  );

  it("uses an explicit primary directory with only nested tracked files", async () => {
    mkdirSync(path.join(repo, "src"));
    await git(repo, "mv", "seed", "src/seed");
    await git(repo, "add", "src/seed");
    await linkedRoom();
    await git(repo, "config", "core.worktree", repo);
    const { context } = await manager.manualList(room(), room());
    expect(context.repo).toBe(repo);
    expect((await manager.manualRoomPreview(room(), directory, context)).context).toEqual(context);
  });

  it("does not accept a directory link to the real checkout as index evidence", async () => {
    const meta = path.join(root, "meta");
    await separateGitDir(path.join(meta, ".git"));
    mkdirSync(path.join(repo, "src"));
    await git(repo, "mv", "seed", "src/seed");
    await git(repo, "add", "src/seed");
    symlinkSync(path.join(repo, "src"), path.join(meta, "src"), "junction");
    await linkedRoom();
    await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
  });

  it("rejects a separate gitfile redirected through link/.. after the last location query", async () => {
    const meta = path.join(root, "meta");
    const other = path.join(root, "B");
    const link = path.join(root, "link");
    await separateGitDir(path.join(meta, ".git"));
    mkdirSync(path.join(root, "sub"));
    mkdirSync(path.join(other, "sub"), { recursive: true });
    await git(other, "init", "-qb", "main", "meta");
    symlinkSync(path.join(root, "sub"), link, "junction");
    writeFileSync(path.join(repo, ".git"), "gitdir: ../link/../meta/.git\n");
    const { context } = await manager.manualList(room(), room());
    const inject = afterLocation("preview", repo, () => {
      renameSync(link, path.join(root, "saved-link"));
      symlinkSync(path.join(other, "sub"), link, "junction");
    });
    await expect(request("preview", context)).rejects.toMatchObject(changed);
    expect(inject).toHaveBeenCalledOnce();
    expect(realpathSync.native(await git(repo, "rev-parse", "--absolute-git-dir"))).toBe(
      path.join(other, "meta", ".git"),
    );
  });

  it("resolves relative private paths from the worktree gitdir without folding link/..", async () => {
    await linkedRoom();
    const sibling = path.dirname(room().workspace);
    const gitDir = await git(sibling, "rev-parse", "--absolute-git-dir");
    const link = path.join(root, "link");
    const other = path.join(root, "other");
    mkdirSync(path.join(other, "sibling"), { recursive: true });
    symlinkSync(sibling, link, "junction");
    await git(repo, "config", "extensions.worktreeConfig", "true");
    await git(repo, "config", "--worktree", "core.worktree", repo);
    await git(
      sibling,
      "config",
      "--worktree",
      "core.worktree",
      path.relative(gitDir, link) + "/../sibling",
    );
    const { context } = await manager.manualList(room(), room());
    const inject = afterLocation("preview", repo, () => {
      renameSync(link, path.join(root, "saved-link"));
      symlinkSync(path.join(other, "sibling"), link, "junction");
    });
    await expect(request("preview", context)).rejects.toMatchObject(changed);
    expect(inject).toHaveBeenCalledOnce();
    expect(realpathSync.native(await git(sibling, "rev-parse", "--show-toplevel"))).toBe(
      path.join(other, "sibling"),
    );
  });

  it("identifies the primary checkout for a room inside a linked checkout", async () => {
    await linkedRoom();
    await git(repo, "config", "core.worktree", repo);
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

  it.each(["primary", "linked", "per-worktree"])(
    "pins the actual core.worktree for a %s checkout and checks its directory",
    async (kind) => {
      if (kind !== "primary") await linkedRoom();
      if (kind === "linked") await git(repo, "config", "core.worktree", repo);
      if (kind === "per-worktree") {
        await git(repo, "config", "extensions.worktreeConfig", "true");
        await git(repo, "config", "--worktree", "core.worktree", repo);
      }
      const { context } = await manager.manualList(room(), room());
      const actual = path.join(root, "B");
      mkdirSync(actual);
      if (kind === "per-worktree") {
        await git(repo, "config", "--worktree", "core.worktree", actual);
      } else {
        await git(repo, "config", "core.worktree", path.relative(path.join(repo, ".git"), actual));
      }
      expect(realpathSync(await git(repo, "rev-parse", "--show-toplevel"))).toBe(actual);
      await expect(
        manager.manualList(room(), { ...context, checkOnly: true }),
      ).rejects.toMatchObject(changed);
      await expect(manager.manualList(room(), { ...context, fresh: true })).rejects.toMatchObject(
        changed,
      );
      await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject(
        changed,
      );
      const next = await manager.manualList(room(), room());
      expect(next.context.repo).toBe(actual);
      expect(next.context.repositoryId).not.toBe(context.repositoryId);
      expect((await manager.manualRoomPreview(room(), directory, next.context)).context.repo).toBe(
        actual,
      );
      replace(actual);
      await expect(
        manager.manualRoomPreview(room(), directory, next.context),
      ).rejects.toMatchObject(changed);
      expect(existsSync(directory)).toBe(true);
    },
  );

  it.each(["primary", "linked"])(
    "uses the checkout instead of its separate Git metadata from a %s room",
    async (kind) => {
      const metadata = await separateGitDir();
      if (kind === "linked") {
        await linkedRoom();
        // 没有回指主工作区的配置，不能把独立 Git 目录当成主目录。
        await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
        await git(repo, "config", "core.worktree", repo);
      }
      const { context } = await manager.manualList(room(), room());
      expect(context.repo).toBe(repo);
      expect((await manager.manualRoomPreview(room(), directory, context)).context.repo).toBe(repo);
      await expect(
        manager.manualRoomPreview(room(), directory, { ...context, repo: metadata }),
      ).rejects.toMatchObject(changed);
      replace(repo);
      await expect(
        manager.manualList(room(), { ...context, checkOnly: true }),
      ).rejects.toMatchObject(changed);
      await expect(manager.manualRoomPreview(room(), directory, context)).rejects.toMatchObject(
        changed,
      );
    },
  );

  it.each(["poll", "refresh", "preview"])(
    "rejects a nested repository created during the final repository lookup on %s",
    async (operation) => {
      const workspace = path.join(repo, "src");
      mkdirSync(workspace);
      db.updateRoom(roomId, { workspace });
      const { context } = await manager.manualList(room(), room());
      let count = 0;
      const last = operation === "poll" ? 1 : 2;
      vi.spyOn(slowOps, "record").mockImplementation((event) => {
        if (event.name === "git symbolic-ref" && event.repo === repo && ++count === last)
          execFileSync("git", ["init", "-qb", "main", workspace]);
        return false;
      });
      const request =
        operation === "preview"
          ? manager.manualRoomPreview(room(), directory, context)
          : manager.manualList(room(), {
              ...context,
              ...(operation === "poll" ? { checkOnly: true } : { fresh: true }),
            });
      await expect(request).rejects.toMatchObject(changed);
      expect(existsSync(path.join(workspace, ".git"))).toBe(true);
      expect(existsSync(directory)).toBe(true);
    },
  );

  it.each(["ancestor", "bare ancestor", "core.worktree", "config.worktree", "worktree symlink"])(
    "checks the %s synchronously after Git reports the last checkout location",
    async (change) => {
      const ancestor = path.join(repo, "src");
      const workspace = path.join(ancestor, "subdir");
      const actual = path.join(root, "B");
      const alternate = path.join(root, "C");
      const link = path.join(root, "primary");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(actual);
      db.updateRoom(roomId, { workspace });
      if (change === "config.worktree")
        await git(repo, "config", "extensions.worktreeConfig", "true");
      if (change === "worktree symlink") {
        symlinkSync(actual, link, "junction");
        await git(repo, "config", "core.worktree", link);
      }
      const { context } = await manager.manualList(room(), room());
      let foundBranch = false;
      let injected = false;
      vi.spyOn(slowOps, "record").mockImplementation((event) => {
        if (event.name === "git show-ref") foundBranch = true;
        if (!foundBranch || injected || event.name !== "git rev-parse" || event.repo !== workspace)
          return false;
        injected = true;
        if (change === "ancestor" || change === "bare ancestor") {
          const flags = change === "ancestor" ? [] : ["--bare"];
          execFileSync("git", ["init", "-qb", "main", ...flags, ancestor]);
        } else if (change === "worktree symlink") {
          mkdirSync(alternate);
          renameSync(link, path.join(root, "saved-link"));
          symlinkSync(alternate, link, "junction");
        } else {
          const flags = change === "config.worktree" ? ["--worktree"] : [];
          execFileSync("git", ["-C", repo, "config", ...flags, "core.worktree", actual]);
        }
        return false;
      });
      await expect(
        manager.manualList(room(), { ...context, checkOnly: true }),
      ).rejects.toMatchObject(changed);
      expect(injected).toBe(true);
    },
  );

  it("uses Git's effective checkout even when an included config suggests a different root", async () => {
    const included = path.join(root, "worktree.cfg");
    const other = path.join(root, "B");
    mkdirSync(other);
    await git(root, "config", "--file", included, "core.worktree", other);
    await git(repo, "config", "include.path", included);
    const { context } = await manager.manualList(room(), room());
    expect(context.repo).toBe(realpathSync(await git(repo, "rev-parse", "--show-toplevel")));
  });

  it("refuses a configured primary checkout which belongs to another repository", async () => {
    const other = path.join(root, "B");
    await git(root, "init", "-qb", "main", other);
    await git(repo, "config", "core.worktree", other);
    await expect(manager.manualList(room(), room())).rejects.toMatchObject(changed);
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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "./database.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 20_000 });

describe("the identity of a reviewed manual worktree", () => {
  const branch = "fix/by-hand";
  let root: string;
  let repo: string;
  let directory: string;
  let head: string;
  let database: HiveDatabase;
  let manager: WorktreeManager;

  async function git(cwd: string, ...args: string[]) {
    const result = await worktreeGit(cwd, args);
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-manual-")));
    repo = path.join(root, "repo");
    directory = path.join(root, "manual");
    await git(root, "init", "-q", "-b", "main", repo);
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(path.join(repo, ".gitignore"), "dist/\n.env\n");
    await git(repo, "add", ".gitignore");
    await git(repo, "commit", "-qm", "initial");
    await git(repo, "worktree", "add", "-qb", branch, directory);
    head = await git(repo, "rev-parse", branch);
    database = new HiveDatabase(":memory:");
    manager = new WorktreeManager({ database, activeInvocations: () => [] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  const preview = () => manager.manualPreview(repo, directory);
  const remove = (confirmation: string, workspace = repo) =>
    manager.removeManual(workspace, {
      path: directory,
      confirmation,
      roomId: "general",
      by: "Alice",
    });
  const link = () => path.join(directory, ".git");
  const own = async () => realpathSync(await git(directory, "rev-parse", "--absolute-git-dir"));
  const tip = (workspace = repo) => git(workspace, "rev-parse", "--verify", `refs/heads/${branch}`);
  const clone = async () => {
    const other = path.join(root, "other");
    await git(root, "clone", "-q", "--no-local", repo, other);
    return other;
  };
  function replace(folder: string) {
    const saved = path.join(root, "saved");
    renameSync(folder, saved);
    mkdirSync(folder);
    // 只换目录本身。下一级目录、文件还是原来的，路径和内容也都没变。
    for (const name of readdirSync(saved))
      renameSync(path.join(saved, name), path.join(folder, name));
  }

  it.each(["another path", "the original path"])(
    "does not transfer a confirmation when git worktree repair links to another repository at %s",
    async (location) => {
      const other = await clone();
      const second = path.join(root, "second", "manual");
      await git(other, "worktree", "add", "-qb", branch, second);
      const { confirmation } = await preview();
      const original = statSync(link(), { bigint: true });
      const saved = path.join(root, "original");
      renameSync(repo, saved);
      const moved = path.join(root, "moved");
      renameSync(second, moved);
      const current = location === "another path" ? other : repo;
      if (current === repo) renameSync(other, repo);
      await git(current, "worktree", "repair", directory);
      expect(statSync(link(), { bigint: true }).ino).toBe(original.ino);
      const common = await git(directory, "rev-parse", "--git-common-dir");
      expect(realpathSync(path.resolve(directory, common))).toBe(path.join(current, ".git"));
      await expect(remove(confirmation, current)).rejects.toThrow("重新核对");
      expect(existsSync(directory)).toBe(true);
      expect(existsSync(moved)).toBe(true);
      expect(await tip(saved)).toBe(head);
      expect(await tip(current)).toBe(head);
    },
  );

  it.each(["repo", "commonDir", "gitDir"] as const)(
    "refuses an identical replacement of %s at the same path",
    async (part) => {
      const { confirmation } = await preview();
      const folder = { repo, commonDir: path.join(repo, ".git"), gitDir: await own() }[part];
      replace(folder);
      await expect(remove(confirmation)).rejects.toThrow("重新核对");
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    },
  );

  it("requires a new review of a rebuilt directory even if the original .git file was moved into it", async () => {
    const { confirmation } = await preview();
    replace(directory);
    mkdirSync(path.join(directory, "dist"));
    const generated = path.join(directory, "dist/output.js");
    writeFileSync(generated, "rebuilt");
    await expect(remove(confirmation)).rejects.toThrow("重新核对");
    expect(readFileSync(generated, "utf8")).toBe("rebuilt");
    expect(await tip()).toBe(head);
    expect(await remove((await preview()).confirmation)).toMatchObject({ branchDeleted: true });
    expect(existsSync(directory)).toBe(false);
  });

  it("rejects a link into a sibling checkout whose gitdir points back elsewhere", async () => {
    const other = path.join(root, "sibling");
    await git(repo, "worktree", "add", "-q", "--detach", other);
    writeFileSync(link(), readFileSync(path.join(other, ".git")));
    await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
    expect(existsSync(directory)).toBe(true);
    expect(await tip()).toBe(head);
  });

  it("allows a relative gitfile after reviewing its new contents", async () => {
    const { confirmation } = await preview();
    const relative = path
      .relative(directory, await own())
      .split(path.sep)
      .join("/");
    writeFileSync(link(), `gitdir: ${relative}\n`);
    await expect(remove(confirmation)).rejects.toThrow("重新核对");
    expect(existsSync(directory)).toBe(true);
    expect(await tip()).toBe(head);
    expect(await remove((await preview()).confirmation)).toMatchObject({ branchDeleted: true });
  });

  it("treats an unreadable association as a stale confirmation", async () => {
    const { confirmation } = await preview();
    writeFileSync(link(), "gitdir: missing\n");
    await expect(remove(confirmation)).rejects.toThrow("重新核对");
    expect(existsSync(directory)).toBe(true);
    expect(await tip()).toBe(head);
  });

  it.each(["room", "lock", "commit", "ignored file", "another repository"])(
    "still protects a checkout after a change to %s",
    async (change) => {
      const { confirmation } = await preview();
      if (change === "room") database.createRoom({ id: "inside", workspace: directory });
      if (change === "lock") await git(repo, "worktree", "lock", directory);
      if (change === "commit") await git(directory, "commit", "-qm", "later", "--allow-empty");
      if (change === "ignored file") writeFileSync(path.join(directory, ".env"), "later");
      const workspace = change === "another repository" ? await clone() : repo;
      const current = await tip();
      await expect(remove(confirmation, workspace)).rejects.toMatchObject({
        code: change === "another repository" ? "WORKTREE_UNREGISTERED" : "WORKTREE_UNSAFE",
      });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(current);
    },
  );

  it.each([1, 2])("checks the private git directory again after async check %i", async (at) => {
    const { confirmation } = await preview();
    const gitDir = await own();
    const target = manager as unknown as {
      manualUnchanged: (...args: unknown[]) => Promise<() => boolean>;
    };
    const check = target.manualUnchanged.bind(target);
    let calls = 0;
    vi.spyOn(target, "manualUnchanged").mockImplementation(async (...args) => {
      const done = await check(...args);
      return () => {
        if (++calls === at) replace(gitDir);
        return done();
      };
    });
    await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    expect(calls).toBe(at);
    expect(existsSync(directory)).toBe(true);
    expect(await tip()).toBe(head);
  });

  it.each(["swap", "redirect"])(
    "keeps both branches after git removed the directory (%s)",
    async (how) => {
      const other = await clone();
      await git(other, "branch", branch, head);
      const saved = path.join(root, "original");
      const { confirmation } = await preview();
      const target = manager as unknown as {
        removeCheckout: (...args: unknown[]) => Promise<void>;
      };
      const run = target.removeCheckout.bind(target);
      vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
        await run(...args);
        if (how === "swap") {
          renameSync(repo, saved);
          renameSync(other, repo);
        } else {
          // 主目录和 .git 都还是原来的，但下一次 git -C repo 已经在另一仓库操作。
          writeFileSync(path.join(repo, ".git/commondir"), path.join(other, ".git") + "\n");
        }
      });
      expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: false });
      expect(existsSync(directory)).toBe(false);
      if (how === "redirect") renameSync(path.join(repo, ".git/commondir"), saved);
      expect(await tip(how === "swap" ? saved : other)).toBe(head);
      expect(await tip()).toBe(head);
    },
  );

  it("still removes the original reviewed directory and branch", async () => {
    const { confirmation } = await preview();
    expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: true });
    expect(existsSync(directory)).toBe(false);
    expect(await git(repo, "branch", "--list", branch)).toBe("");
  });
});

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedWorktree, Participant } from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 30_000 });

/** 删错就找不回来的情形：每条都核对目录和分支还在不在，不只看返回值 */
describe("what cleaning up worktrees must never delete", () => {
  let root: string;
  let repo: string;
  let database: HiveDatabase;
  let agent: Participant;
  let manager: WorktreeManager;
  let active: string[];
  let agentDirectories: string[];

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const result = await worktreeGit(cwd, args);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  async function commitFile(cwd: string, file: string, content: string, message = file) {
    writeFileSync(path.join(cwd, file), content);
    await git(cwd, "add", "--", file);
    await git(cwd, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  }
  const branchExists = async (branch: string) =>
    (await worktreeGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code ===
    0;
  const create = async (slug = "feature") =>
    (await manager.create(repo, agent, "Alice", [randomUUID()], { slug })).worktree;
  const status = async (record: ManagedWorktree) =>
    (await manager.list(repo)).find((item) => item.worktree.id === record.id)!;
  const internals = <T>() => manager as unknown as T;
  /** 自动清理开着扫两轮、关掉再扫两轮：目录和分支都得在，也不能进等房主点一下就删的批次 */
  async function survivesCleanup(record: ManagedWorktree, tip: string) {
    for (const automatic of [true, false]) {
      manager.setAutoCleanup("general", automatic);
      await manager.scan();
      await manager.scan();
      expect(existsSync(record.path)).toBe(true);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    }
    expect(manager.roomBatches("general")).toEqual([]);
    await expect(
      manager.remove(repo, { path: record.path, expectedCommit: tip }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    expect(existsSync(record.path)).toBe(true);
  }
  /** 主分支先往前走一步，之后摘过来的提交号才会不一样 */
  const moveMain = () => commitFile(repo, "other.txt", "other\n");
  const ignore = (...patterns: string[]) =>
    writeFileSync(path.join(repo, ".git/info/exclude"), `${patterns.join("\n")}\n`);
  const manualWorktree = async (name: string, ...args: string[]) => {
    const directory = path.join(root, name);
    await git(repo, "worktree", "add", "--quiet", ...args, directory);
    return directory;
  };
  const removeManual = (directory: string, confirmation: string) =>
    manager.removeManual(repo, { path: directory, confirmation, roomId: "general", by: "Alice" });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-safety-")));
    repo = path.join(root, "repo");
    mkdirSync(repo);
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "commit.gpgsign", "false");
    await commitFile(repo, "first.txt", "first\n", "initial");
    database = new HiveDatabase(":memory:");
    agent = database.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
    active = [];
    agentDirectories = [];
    manager = new WorktreeManager({
      database,
      activeInvocations: () => active,
      agentDirectories: () => agentDirectories,
      statusCacheMs: 0,
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  describe("the main branch", () => {
    /** 主工作区切走，任务目录切到 main 并提交只在这里有的东西 */
    async function onMain() {
      const record = await create();
      await git(repo, "switch", "--quiet", "-c", "elsewhere");
      await git(record.path, "switch", "--quiet", "main");
      return { record, tip: await commitFile(record.path, "only.txt", "only here\n") };
    }

    it("can't be registered as a task branch", async () => {
      const { record } = await onMain();
      await expect(manager.repair(repo, record.id, "adopt")).rejects.toThrow("main 是主分支");
      expect(manager.allRecords()[0]?.branch).toBe(record.branch);
      await expect(
        manager.create(repo, agent, "Alice", [], { slug: "second", branch: "master" }),
      ).rejects.toThrow("master 是主分支");
    });

    it("survives even when an older version already registered it", async () => {
      const { record, tip } = await onMain();
      const adopted = { ...record, branch: "main" };
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET branch = 'main', record = ? WHERE id = ?")
        .run(JSON.stringify(adopted), record.id);
      expect(await status(record)).toMatchObject({
        merged: false,
        removable: false,
        discardable: false,
        error: expect.stringContaining("主分支 main"),
      });
      await survivesCleanup(adopted, tip);
      await expect(
        manager.discard(repo, {
          path: record.path,
          expectedCommit: tip,
          confirmation: "0".repeat(64),
          by: "Alice",
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(await git(repo, "rev-parse", "main")).toBe(tip);
    });

    it("includes the branch main is an alias of", async () => {
      await git(repo, "branch", "-m", "main", "trunk");
      await git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/trunk");
      await git(repo, "switch", "--quiet", "-c", "elsewhere");
      const directory = await manualWorktree("on-trunk");
      await git(directory, "switch", "--quiet", "trunk");
      const preview = await manager.manualPreview(repo, directory);
      expect(preview).toMatchObject({ branch: "trunk", branchKept: true });
      expect(await removeManual(directory, preview.confirmation)).toMatchObject({
        branchDeleted: false,
      });
      expect(await branchExists("trunk")).toBe(true);
    });
  });

  describe("work that only looks merged", () => {
    it.each([1, 2])(
      "tells apart content that differs in whitespace (%i commits)",
      async (count) => {
        const record = await create();
        if (count === 2) await commitFile(record.path, "extra.txt", "extra\n");
        const tip = await commitFile(record.path, "text.txt", "A B\n");
        await moveMain();
        if (count === 2) writeFileSync(path.join(repo, "extra.txt"), "extra\n");
        writeFileSync(path.join(repo, "text.txt"), "AB\n");
        await git(repo, "add", ".");
        await git(repo, "commit", "-m", "looks the same");
        expect(await status(record)).toMatchObject({ merged: false, removable: false });
        await survivesCleanup(record, tip);
      },
    );

    it("tells apart the same edit in two functions that look alike", async () => {
      const body = (first: number, second: number) =>
        [first, second]
          .map((value) => `function same() {\n  start();\n  step(${value});\n  end();\n}\n`)
          .join(`${"\n".repeat(8)}`);
      await commitFile(repo, "code.js", body(0, 0));
      const record = await create();
      const tip = await commitFile(record.path, "code.js", body(1, 0));
      await commitFile(repo, "code.js", body(0, 1));
      await survivesCleanup(record, tip);
    });

    it("needs every repeated edit on main, not just the first of them", async () => {
      const record = await create();
      const edit = async (cwd: string) => commitFile(cwd, "first.txt", "changed\n", "edit");
      const undo = async (cwd: string) => commitFile(cwd, "first.txt", "first\n", "undo");
      await edit(record.path);
      await undo(record.path);
      const tip = await edit(record.path);
      await moveMain();
      await edit(repo);
      await undo(repo);
      await survivesCleanup(record, tip);
      await edit(repo);
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
    });

    it("does not take an earlier state of the branch for a squash of all of it", async () => {
      const record = await create();
      await commitFile(record.path, "first.txt", "final\n", "one");
      await commitFile(record.path, "first.txt", "detour\n", "two");
      const tip = await commitFile(record.path, "first.txt", "final\n", "three");
      await moveMain();
      await commitFile(repo, "first.txt", "final\n", "only the first commit");
      await commitFile(repo, "first.txt", "first\n", "and taken back");
      await survivesCleanup(record, tip);
    });

    it("looks at what a merge commit added by itself", async () => {
      const record = await create();
      await commitFile(record.path, "work.txt", "work\n");
      await moveMain();
      await git(record.path, "merge", "--no-commit", "--no-ff", "main");
      const tip = await commitFile(record.path, "sneaked.txt", "A B\n", "merge main");
      writeFileSync(path.join(repo, "work.txt"), "work\n");
      writeFileSync(path.join(repo, "sneaked.txt"), "AB\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "squashed");
      await survivesCleanup(record, tip);
    });

    it("leaves it to the owner when main had touched the same file before", async () => {
      const text = (edits: Record<number, string> = {}) =>
        Array.from({ length: 30 }, (_, index) => `${edits[index] ?? `line ${index}`}\n`).join("");
      await commitFile(repo, "long.txt", text());
      const record = await create();
      const tip = await commitFile(record.path, "long.txt", text({ 2: "from the branch" }));
      await commitFile(repo, "long.txt", text({ 25: "from main" }));
      await git(repo, "cherry-pick", tip);
      await survivesCleanup(record, tip);
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 1,
        unmatched: { total: 0 },
      });
    });
  });

  it("refreshing only moves origin/main, whatever else the remote is configured to map", async () => {
    const bare = path.join(root, "origin.git");
    await git(root, "clone", "--bare", "--quiet", repo, bare);
    await git(repo, "remote", "add", "origin", bare);
    await git(repo, "fetch", "--quiet", "origin");
    await git(repo, "config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/heads/mirror");
    await git(repo, "branch", "mirror");
    const tree = await git(repo, "rev-parse", "main^{tree}");
    const only = await git(repo, "commit-tree", tree, "-p", "main", "-m", "only on mirror");
    await git(repo, "update-ref", "refs/heads/mirror", only);
    const pushed = await commitFile(repo, "pushed.txt", "pushed\n");
    await git(repo, "push", "--quiet", bare, "main");
    await git(repo, "update-ref", "refs/remotes/origin/main", "main~1");
    const before = await git(repo, "for-each-ref", "--format=%(refname)");
    expect(await manager.remote(repo, true)).toMatchObject({ checkedAt: expect.any(String) });
    expect(await git(repo, "rev-parse", "origin/main")).toBe(pushed);
    expect(await git(repo, "rev-parse", "mirror")).toBe(only);
    expect(await git(repo, "for-each-ref", "--format=%(refname)")).toBe(before);
  });

  describe("files inside directories that are usually disposable", () => {
    beforeEach(() => ignore("dist/", "output/", "node_modules/", "vendor/"));
    const write = (record: ManagedWorktree, file: string, content = "x\n") => {
      mkdirSync(path.dirname(path.join(record.path, file)), { recursive: true });
      writeFileSync(path.join(record.path, file), content);
    };
    async function merged() {
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      return { record, tip };
    }

    it.each(["dist/.env.local", "dist/deep/data.sqlite", "dist/server.pem", "node_modules/.env"])(
      "asks before deleting %s",
      async (file) => {
        const { record, tip } = await merged();
        write(record, "dist/index.js");
        write(record, file);
        expect(await status(record)).toMatchObject({
          removable: false,
          clearable: true,
          ignoredFiles: [file],
        });
        expect((await manager.leftoversPreview(repo, record.path)).leftovers).toMatchObject({
          sensitive: [file],
        });
        await survivesCleanup(record, tip);
      },
    );

    it("still cleans up plain build output and dependencies", async () => {
      const { record } = await merged();
      for (const file of ["dist/index.js", "dist/secrets.js", "dist/a/secret.d.ts"])
        write(record, file);
      write(record, "node_modules/left-pad/index.js");
      write(record, "node_modules/@scope/tool/index.js");
      expect(await status(record)).toMatchObject({ removable: true, ignored: false });
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
    });

    it.each([
      ["output/tool", "init"],
      ["dist/tool", "init"],
      ["vendor/mirror.git", "bare"],
      ["output/mirror.git", "bare"],
      ["dist/mirror.git", "bare"],
      ["node_modules/@scope/tool", "init"],
    ])("never deletes the repository in %s (%s)", async (directory, kind) => {
      const { record, tip } = await merged();
      const nested = path.join(record.path, directory);
      mkdirSync(nested, { recursive: true });
      await git(nested, "init", "--quiet", ...(kind === "bare" ? ["--bare"] : []));
      expect(await status(record)).toMatchObject({ removable: false });
      await expect(manager.leftoversPreview(repo, record.path)).rejects.toThrow("另一个 Git 仓库");
      await survivesCleanup(record, tip);
      expect(existsSync(path.join(nested, kind === "bare" ? "HEAD" : ".git/HEAD"))).toBe(true);
    });
  });

  describe("more than the owner agreed to", () => {
    /** 分支有 A、B 两个提交，主分支上有和 A 一样的。返回让主分支退回去的办法 */
    async function partlyPicked(directory: string) {
      const first = await commitFile(directory, "a.txt", "a\n", "A");
      await commitFile(directory, "b.txt", "b\n", "B");
      const before = await moveMain();
      await git(repo, "cherry-pick", first);
      return () => git(repo, "reset", "--quiet", "--hard", before);
    }

    it("asks again when a commit listed as already on main no longer is", async () => {
      const record = await create();
      const rollback = await partlyPicked(record.path);
      const preview = await manager.discardPreview(repo, record.path);
      expect(preview).toMatchObject({ total: 2, equivalent: 1, commits: [{ subject: "B" }] });
      const discard = ({ headCommit, confirmation } = preview) =>
        manager.discard(repo, {
          path: record.path,
          expectedCommit: headCommit,
          confirmation,
          by: "Alice",
        });
      await rollback();
      await expect(discard()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(record.path)).toBe(true);
      expect(await git(repo, "rev-parse", record.branch)).toBe(preview.headCommit);
      const again = await manager.discardPreview(repo, record.path);
      expect(again.commits).toHaveLength(2);
      expect(await discard(again)).toMatchObject({ removed: true, branchDeleted: true });
    });

    it("does the same for worktrees Hive did not create", async () => {
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      const rollback = await partlyPicked(directory);
      const preview = await manager.manualPreview(repo, directory);
      expect(preview).toMatchObject({ total: 2, equivalent: 1, commits: [{ subject: "B" }] });
      await rollback();
      await expect(removeManual(directory, preview.confirmation)).rejects.toThrow("有变化");
      expect(existsSync(directory)).toBe(true);
      expect(await branchExists("fix/by-hand")).toBe(true);
    });

    it("keeps a branch the owner was told would stay, after the default branch changed", async () => {
      await git(repo, "branch", "trunk");
      for (const name of ["main", "trunk"])
        await git(repo, "update-ref", `refs/remotes/origin/${name}`, "main");
      const defaultTo = (name: string) =>
        git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${name}`);
      await defaultTo("trunk");
      const directory = await manualWorktree("on-trunk");
      await git(directory, "switch", "--quiet", "trunk");
      const preview = await manager.manualPreview(repo, directory);
      expect(preview.branchKept).toBe(true);
      await defaultTo("main");
      await expect(removeManual(directory, preview.confirmation)).rejects.toThrow("有变化");
      expect(await branchExists("trunk")).toBe(true);
      expect(existsSync(directory)).toBe(true);
    });
  });

  it.each(["with its marker", "registered before markers existed"])(
    "does not offer a moved task directory as one Hive did not create (%s)",
    async (kind) => {
      const record = await create();
      const moved = path.join(root, "moved");
      await git(repo, "worktree", "move", record.path, moved);
      if (kind !== "with its marker") {
        const gitDir = await git(moved, "rev-parse", "--path-format=absolute", "--git-dir");
        rmSync(path.join(gitDir, "superhive-id"));
      }
      active = ["task"];
      expect(await manager.manual(repo)).toEqual([]);
      await expect(manager.manualPreview(repo, moved)).rejects.toMatchObject({
        code: "WORKTREE_UNREGISTERED",
      });
      expect(existsSync(moved)).toBe(true);
    },
  );

  describe("changes that show up while it is checking", () => {
    /** 第 at 次调用 name 之后马上动手脚，正好落在核对和删除之间 */
    function after(name: string, at: number, change: () => unknown) {
      const target = internals<Record<string, (...args: unknown[]) => Promise<unknown>>>();
      const original = target[name]!.bind(manager);
      let calls = 0;
      vi.spyOn(target, name).mockImplementation(async (...args) => {
        const result = await original(...args);
        if (++calls === at) await change();
        return result;
      });
      return () => calls;
    }

    it.each([".env", "vendor/late.txt"])(
      "keeps %s that appears during the last look at the leftovers",
      async (late) => {
        ignore("*.log", ".env", "vendor/");
        const record = await create();
        mkdirSync(path.join(record.path, "vendor"));
        writeFileSync(path.join(record.path, "vendor/a.txt"), "a\n");
        const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
        const file = path.join(record.path, late);
        const calls = after("leftoversOf", 2, () => writeFileSync(file, "late\n"));
        await expect(
          manager.remove(repo, {
            path: record.path,
            expectedCommit: headCommit,
            leftovers: leftovers.confirmation,
          }),
        ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(calls()).toBe(2);
        expect(readFileSync(file, "utf8")).toBe("late\n");
        expect(await branchExists(record.branch)).toBe(true);
      },
    );

    it("keeps local config that lands in build output at the last moment", async () => {
      ignore("dist/");
      const record = await create();
      mkdirSync(path.join(record.path, "dist"));
      const file = path.join(record.path, "dist/.env.local");
      const target = internals<{ changes: (...args: unknown[]) => Promise<unknown> }>();
      const original = target.changes.bind(manager);
      vi.spyOn(target, "changes").mockImplementation(async (...args) => {
        const result = await original(...args);
        // 第三个参数只在删除前的最后一次核对时为 true
        if (args[2] === true) writeFileSync(file, "late\n");
        return result;
      });
      await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(existsSync(file)).toBe(true);
    });

    it("keeps local config that appears while discarding", async () => {
      ignore(".env");
      const record = await create();
      await commitFile(record.path, "lost.txt", "lost\n");
      const preview = await manager.discardPreview(repo, record.path);
      const file = path.join(record.path, ".env");
      after("checkoutMarker", 3, () => writeFileSync(file, "late\n"));
      await expect(
        manager.discard(repo, {
          path: record.path,
          expectedCommit: preview.headCommit,
          confirmation: preview.confirmation,
          by: "Alice",
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(file)).toBe(true);
      expect(await branchExists(record.branch)).toBe(true);
    });

    it.each(["local config", "an agent", "a commit"])(
      "leaves a worktree Hive did not create alone when %s arrives",
      async (kind) => {
        ignore(".env");
        const directory = await manualWorktree("detached", "--detach");
        const { confirmation } = await manager.manualPreview(repo, directory);
        let late: string | undefined;
        const calls = after("manualScope", 2, async () => {
          if (kind === "local config") writeFileSync(path.join(directory, ".env"), "late\n");
          else if (kind === "an agent") agentDirectories = [directory];
          else late = await commitFile(directory, "late.txt", "late\n");
        });
        await expect(removeManual(directory, confirmation)).rejects.toThrow("有变化");
        expect(calls()).toBe(2);
        expect(existsSync(directory)).toBe(true);
        if (late) expect(await git(directory, "rev-parse", "HEAD")).toBe(late);
      },
    );
  });

  describe("edits Git was told not to show", () => {
    it.each(["--skip-worktree", "--assume-unchanged"])("notices them with %s", async (flag) => {
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      for (const cwd of [directory, record.path]) {
        await git(cwd, "update-index", flag, "first.txt");
        // 只有标记、没改过：照常能删
        const [item] = cwd === directory ? await manager.manual(repo) : [await status(record)];
        expect(item).toMatchObject({ dirty: false, removable: true });
        writeFileSync(path.join(cwd, "first.txt"), "local edit\n");
        expect(await git(cwd, "status", "--porcelain")).toBe("");
      }
      expect((await manager.manual(repo))[0]).toMatchObject({
        dirty: true,
        hidden: true,
        removable: false,
      });
      await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(await status(record)).toMatchObject({ dirty: true, hidden: true, removable: false });
      await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
      expect(readFileSync(path.join(record.path, "first.txt"), "utf8")).toBe("local edit\n");
    });

    it("notices flagged files that were deleted, made executable or retargeted", async () => {
      symlinkSync("first.txt", path.join(repo, "link"));
      await git(repo, "add", "link");
      await commitFile(repo, "run.sh", "echo\n");
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      const flag = (...files: string[]) =>
        git(directory, "update-index", "--assume-unchanged", ...files);
      const removable = async () => (await manager.manual(repo))[0]?.removable;
      await flag("first.txt", "run.sh", "link");
      expect(await removable()).toBe(true);
      if (process.platform !== "win32") {
        chmodSync(path.join(directory, "run.sh"), 0o755);
        expect(await removable()).toBe(false);
        chmodSync(path.join(directory, "run.sh"), 0o644);
      }
      rmSync(path.join(directory, "link"));
      expect(await removable()).toBe(false);
      symlinkSync("run.sh", path.join(directory, "link"));
      expect(await removable()).toBe(false);
      rmSync(path.join(directory, "link"));
      symlinkSync("first.txt", path.join(directory, "link"));
      expect(await removable()).toBe(true);
    });

    it("does not mistake a sparse checkout for deleted files", async () => {
      mkdirSync(path.join(repo, "docs"));
      await commitFile(repo, "docs/a.md", "a\n");
      const directory = await manualWorktree("sparse", "-b", "fix/sparse");
      await git(directory, "sparse-checkout", "set", "--no-cone", "/first.txt");
      expect(existsSync(path.join(directory, "docs/a.md"))).toBe(false);
      const { confirmation } = await manager.manualPreview(repo, directory);
      expect(await removeManual(directory, confirmation)).toMatchObject({ removed: true });
    });
  });
});

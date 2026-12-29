import { execFile } from "node:child_process";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedWorktree, Participant } from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { userFsPromises } from "./user-fs.js";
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

    /** 从 at 分出去、改一个文件，再合进 main。冲突时由 resolve 决定留什么 */
    async function mergeSide(
      at: string,
      edit: (cwd: string) => Promise<unknown>,
      resolve?: () => unknown,
      ...options: string[]
    ) {
      const side = await manualWorktree("side", "-b", "side");
      await git(side, "reset", "--quiet", "--hard", at);
      await edit(side);
      const merged = await worktreeGit(repo, [
        "merge",
        "--no-ff",
        "-m",
        "side",
        ...options,
        "side",
      ]);
      if (resolve) {
        if (!options.length) expect(merged.code).not.toBe(0);
        await resolve();
        await git(repo, "add", "-A");
        await worktreeGit(repo, ["commit", "--no-edit"]);
      }
      expect(await worktreeGit(repo, ["rev-parse", "--verify", "MERGE_HEAD"])).toMatchObject({
        code: 128,
      });
      await git(repo, "worktree", "remove", "--force", side);
      await git(repo, "branch", "-D", "side");
    }

    it("does not stitch a branch together from commits on parallel branches", async () => {
      const record = await create();
      const set = (cwd: string, content: string) => commitFile(cwd, "first.txt", `${content}\n`);
      await set(record.path, "B");
      await set(record.path, "first");
      const tip = await set(record.path, "B");
      await moveMain();
      const start = await git(repo, "rev-parse", "HEAD");
      await set(repo, "B");
      await set(repo, "first");
      await set(repo, "C");
      await mergeSide(
        start,
        // 说明不一样，才不会和 main 上那次算出同一个提交号
        (cwd) => commitFile(cwd, "first.txt", "B\n", "parallel"),
        () => writeFileSync(path.join(repo, "first.txt"), "C\n"),
      );
      expect(readFileSync(path.join(repo, "first.txt"), "utf8")).toBe("C\n");
      await survivesCleanup(record, tip);
    });

    it.each([
      ["resolved the other way", "first.txt", "B\n", []],
      ["merged with -s ours", "new.txt", "new\n", ["-s", "ours"]],
      ["deleted on the side, kept on main", "first.txt", undefined, []],
    ] as const)("needs a merge to have kept the change (%s)", async (_, file, content, options) => {
      const record = await create();
      const edit = async (cwd: string) => {
        if (content !== undefined) return commitFile(cwd, file, content);
        await git(cwd, "rm", "--quiet", file);
        await git(cwd, "commit", "-m", "delete");
        return git(cwd, "rev-parse", "HEAD");
      };
      const tip = await edit(record.path);
      await moveMain();
      const start = await git(repo, "rev-parse", "HEAD");
      await commitFile(repo, "first.txt", "C\n");
      await mergeSide(
        start,
        edit,
        () => writeFileSync(path.join(repo, "first.txt"), "C\n"),
        ...options,
      );
      await survivesCleanup(record, tip);
    });

    it("recognizes rewritten commits that were merged next to other edits in the same file", async () => {
      const text = (edits: Record<number, string> = {}) =>
        Array.from({ length: 30 }, (_, index) => `${edits[index] ?? `line ${index}`}\n`).join("");
      await commitFile(repo, "long.txt", text());
      const record = await create();
      const edits = async (cwd: string, message: string) => {
        await commitFile(cwd, "long.txt", text({ 2: "one" }), `${message} 1`);
        await commitFile(cwd, "long.txt", text({ 2: "one", 4: "two" }), `${message} 2`);
      };
      await edits(record.path, "original");
      const start = await git(repo, "rev-parse", "HEAD");
      await commitFile(repo, "long.txt", text({ 25: "from main" }));
      await mergeSide(start, (cwd) => edits(cwd, "rewritten"));
      expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toBe(
        text({ 2: "one", 4: "two", 25: "from main" }),
      );
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
    });

    it("looks inside a merge of more than two branches too", async () => {
      const record = await create();
      const parts: string[] = [];
      for (const name of ["one", "two"]) {
        await git(record.path, "switch", "--quiet", "--detach", record.baseCommit);
        parts.push(await commitFile(record.path, `${name}.txt`, `${name}\n`));
      }
      await git(record.path, "switch", "--quiet", record.branch);
      await commitFile(record.path, "work.txt", "work\n");
      await git(record.path, "merge", "--quiet", "-m", "octopus", ...parts);
      writeFileSync(path.join(record.path, "sneaked.txt"), "only here\n");
      await git(record.path, "add", ".");
      await git(record.path, "commit", "--amend", "--no-edit");
      const tip = await git(record.path, "rev-parse", "HEAD");
      expect((await git(record.path, "rev-parse", "HEAD^@")).split("\n")).toHaveLength(3);
      await moveMain();
      for (const name of ["one", "two", "work"]) await commitFile(repo, `${name}.txt`, `${name}\n`);
      await survivesCleanup(record, tip);
      const preview = await manager.discardPreview(repo, record.path);
      expect(preview.commits.map((item) => item.hash)).toEqual([tip]);
      expect(preview.unmatched).toMatchObject({ files: [{ path: "sneaked.txt" }] });
    });

    it.each(["git replace", "grafts"])(
      "is not fooled by history that %s rewrote on this computer",
      async (how) => {
        const record = await create();
        const tip = await commitFile(record.path, "only.txt", "only here\n");
        const head = await moveMain();
        if (how === "grafts")
          writeFileSync(
            path.join(repo, ".git/info/grafts"),
            `${head} ${record.baseCommit} ${tip}\n`,
          );
        else await git(repo, "replace", "--graft", head, record.baseCommit, tip);
        const seen = await promisify(execFile)("git", ["-C", repo, "rev-list", "main"]);
        expect(seen.stdout).toContain(tip);
        await survivesCleanup(record, tip);
        expect(await manager.discardPreview(repo, record.path)).toMatchObject({
          commits: [{ hash: tip }],
        });
      },
    );

    it("compares file names byte by byte", async () => {
      const record = await create();
      const tip = await commitFile(record.path, "\uFFFD.txt", "same\n");
      await moveMain();
      const imported = await worktreeGit(
        repo,
        ["fast-import", "--quiet"],
        [
          "commit refs/heads/main",
          "committer Test <test@example.invalid> 1800000000 +0000",
          "data 1",
          "x",
          "from refs/heads/main^0",
          'M 100644 inline "\\377.txt"',
          "data 5",
          "same",
          "",
        ].join("\n"),
      );
      expect(imported).toMatchObject({ code: 0 });
      expect(await git(repo, "ls-tree", "--name-only", "main")).toContain('"\\377.txt"');
      await survivesCleanup(record, tip);
      const { equivalent, commits } = await manager.discardPreview(repo, record.path);
      expect({ equivalent, commits }).toMatchObject({ commits: [{ hash: tip }] });
      expect(equivalent).toBeUndefined();
    });

    it("says so when there are too many commits to compare", async () => {
      const record = await create();
      const commit = (index: number, file: string, content: string) =>
        [
          `commit refs/heads/${record.branch}`,
          `committer Test <test@example.invalid> ${1_800_000_000 + index} +0000`,
          "data 1",
          "x",
          ...(index ? [] : [`from refs/heads/${record.branch}^0`]),
          `M 100644 inline ${file}`,
          `data ${content.length}`,
          content,
          "",
        ].join("\n");
      const count = 5_002;
      const imported = await worktreeGit(
        repo,
        ["fast-import", "--quiet"],
        Array.from({ length: count }, (_, index) =>
          index === 0
            ? commit(index, "unique.txt", "unique")
            : commit(index, "first.txt", index === count - 1 ? "first\n" : String(index)),
        ).join(""),
      );
      expect(imported).toMatchObject({ code: 0 });
      await git(record.path, "reset", "--quiet", "--hard");
      await moveMain();
      const preview = await manager.discardPreview(repo, record.path);
      expect(preview).toMatchObject({ total: count, unverified: true });
      expect(preview.equivalent).toBeUndefined();
      expect(preview.unmatched?.total).not.toBe(0);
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

  it("does not trust or fetch into an origin/main that points at a local branch", async () => {
    const record = await create();
    const tip = await commitFile(record.path, "only.txt", "only here\n");
    const point = (branch: string) =>
      git(repo, "symbolic-ref", "refs/remotes/origin/main", `refs/heads/${branch}`);
    await point(record.branch);
    expect(await status(record)).toMatchObject({ merged: false, removable: false });
    await survivesCleanup(record, tip);

    const bare = path.join(root, "origin.git");
    await git(root, "clone", "--bare", "--quiet", repo, bare);
    await git(repo, "remote", "add", "origin", bare);
    await git(repo, "branch", "mirror", tip);
    await point("mirror");
    await manager.remote(repo, true);
    expect(await git(repo, "rev-parse", "mirror")).toBe(tip);
    expect(await git(repo, "symbolic-ref", "refs/remotes/origin/main")).toBe("refs/heads/mirror");
  });

  describe("a branch something else still uses", () => {
    /** 两个名字在这块盘上是不是同一个文件：macOS、Windows 默认是 */
    const foldsCase = () => existsSync(path.join(repo, ".GIT"));

    it("keeps the branch of an active task when a worktree spells it differently", async (context) => {
      if (!foldsCase()) context.skip();
      const record = await create();
      const tip = await commitFile(record.path, "only.txt", "only here\n");
      const directory = await manualWorktree("shouting");
      await git(directory, "switch", "--quiet", "--detach");
      await git(directory, "symbolic-ref", "HEAD", `refs/heads/${record.branch.toUpperCase()}`);
      await git(directory, "reset", "--quiet", "--hard");
      expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
      expect(await manager.manual(repo)).toEqual([]);
      await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
        code: "WORKTREE_UNREGISTERED",
      });
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it("keeps a branch two worktrees share under different spellings", async (context) => {
      if (!foldsCase()) context.skip();
      const first = await manualWorktree("first", "-b", "fix/shared");
      const tip = await commitFile(first, "only.txt", "only here\n");
      const second = await manualWorktree("second", "--detach");
      await git(second, "symbolic-ref", "HEAD", "refs/heads/FIX/SHARED");
      await git(second, "reset", "--quiet", "--hard");
      for (const directory of [second, first]) {
        const { confirmation } = await manager.manualPreview(repo, directory);
        const result = await removeManual(directory, confirmation);
        expect([directory, result.branchDeleted]).toEqual([directory, directory === first]);
        if (directory === second) expect(await git(first, "rev-parse", "HEAD")).toBe(tip);
      }
    });

    it.each(["Master", "shortcut"])("keeps a branch that %s is another name for", async (alias) => {
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "symbolic-ref", `refs/heads/${alias}`, `refs/heads/${record.branch}`);
      await git(repo, "merge", "--ff-only", record.branch);
      await survivesCleanup(record, tip);
      expect(await git(repo, "rev-parse", alias)).toBe(tip);
    });

    it("keeps a branch that is being rebased somewhere else", async () => {
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      await commitFile(directory, "first.txt", "from the branch\n");
      await commitFile(repo, "first.txt", "from main\n");
      const other = path.join(root, "rebasing");
      await git(repo, "worktree", "add", "--quiet", "--force", other, "fix/by-hand");
      expect((await worktreeGit(other, ["rebase", "main"])).code).not.toBe(0);
      const { confirmation } = await manager.manualPreview(repo, directory);
      expect(await removeManual(directory, confirmation)).toMatchObject({ branchDeleted: false });
      expect(await branchExists("fix/by-hand")).toBe(true);
    });
  });

  it("points out worktrees that carry the marker of another Hive", async () => {
    const directory = await manualWorktree("elsewhere", "-b", "fix/elsewhere");
    expect((await manager.manual(repo))[0]?.otherHive).toBeUndefined();
    const gitDir = await git(directory, "rev-parse", "--path-format=absolute", "--git-dir");
    writeFileSync(path.join(gitDir, "superhive-id"), randomUUID());
    expect(await manager.manual(repo)).toMatchObject([{ path: directory, otherHive: true }]);
    expect(await manager.manualPreview(repo, directory)).toMatchObject({ otherHive: true });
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

    it.each([
      "node_modules/pkg/.env.local",
      "node_modules/.cache/db.sqlite",
      "node_modules/@org/tool/.env",
      "node_modules/.pnpm/a@1/node_modules/a/deep/.env",
      "packages/app/node_modules/a/.env",
      "dist/config.local.js",
      "dist/.env.js",
    ])("asks before deleting %s, however deep it is", async (file) => {
      ignore("dist/", "node_modules/");
      const { record, tip } = await merged();
      write(record, path.join(path.dirname(file), "index.js"));
      write(record, file);
      expect(await status(record)).toMatchObject({
        removable: false,
        clearable: true,
        ignoredFiles: [file],
      });
      await survivesCleanup(record, tip);
      const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
      expect(leftovers.sensitive).toEqual([file]);
      await manager.remove(repo, {
        path: record.path,
        expectedCommit: headCommit,
        leftovers: leftovers.confirmation,
      });
      expect(existsSync(record.path)).toBe(false);
    });

    it("does not ask about a dependency's own file when the main checkout has the same one", async () => {
      const { record, tip } = await merged();
      const file = "node_modules/a/.claude/settings.local.json";
      write(record, file, "{}\n");
      write({ path: repo } as ManagedWorktree, file, "[]\n");
      expect(await status(record)).toMatchObject({ removable: false, ignoredFiles: [file] });
      await survivesCleanup(record, tip);
      write({ path: repo } as ManagedWorktree, file, "{}\n");
      expect(await status(record)).toMatchObject({ removable: true, ignored: false });
      manager.setAutoCleanup("general", true);
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(existsSync(path.join(repo, file))).toBe(true);
    });

    it("does not follow links out of the directory", async () => {
      const { record } = await merged();
      const outside = path.join(root, "outside");
      mkdirSync(outside);
      writeFileSync(path.join(outside, "keep.txt"), "keep\n");
      write(record, "dist/index.js");
      symlinkSync(outside, path.join(record.path, "dist/link"));
      mkdirSync(path.join(record.path, "node_modules"));
      symlinkSync(outside, path.join(record.path, "node_modules/pkg"));
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    });

    it("leaves tracked files inside an ignored directory to Git", async () => {
      const record = await create();
      mkdirSync(path.join(record.path, "dist"));
      writeFileSync(path.join(record.path, "dist/kept.js"), "tracked\n");
      await git(record.path, "add", "-f", "dist/kept.js");
      await git(record.path, "commit", "-m", "tracked");
      await git(repo, "merge", "--ff-only", record.branch);
      write(record, "dist/other.js");
      const unlink = vi.spyOn(userFsPromises, "unlink");
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(unlink.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(["other.js"]);
    });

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
      ["node_modules/.tool", "init"],
      ["node_modules/dep/subtool", "init"],
      ["node_modules/mirror.git", "bare"],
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

    it.each(["dist", "vendor"])(
      "keeps local config that lands in %s/ while the rest of it is being checked",
      async (name) => {
        ignore("dist/", "vendor/");
        const record = await create();
        const inside = path.join(record.path, name);
        for (let index = 0; index < 100; index++) {
          mkdirSync(path.join(inside, `part-${index}`), { recursive: true });
          writeFileSync(path.join(inside, `part-${index}/index.js`), "x\n");
        }
        const file = path.join(inside, ".env");
        const { headCommit, leftovers } =
          name === "vendor"
            ? await manager.leftoversPreview(repo, record.path)
            : { headCommit: record.baseCommit, leftovers: undefined };
        let armed = false;
        let looks = 0;
        const target = internals<{ changes: (...args: unknown[]) => Promise<unknown> }>();
        const changes = target.changes.bind(manager);
        vi.spyOn(target, "changes").mockImplementation(async (...args) => {
          const result = await changes(...args);
          if (args[2] === true) armed = true;
          return result;
        });
        const lstat = userFsPromises.lstat;
        vi.spyOn(userFsPromises, "lstat").mockImplementation((async (
          ...args: Parameters<typeof lstat>
        ) => {
          const result = await lstat(...args);
          if (armed && String(args[0]).startsWith(inside) && ++looks === 36)
            writeFileSync(file, "late\n");
          return result;
        }) as typeof lstat);
        await expect(
          manager.remove(repo, {
            path: record.path,
            expectedCommit: headCommit,
            leftovers: leftovers?.confirmation,
          }),
        ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(looks).toBeGreaterThanOrEqual(36);
        expect(readFileSync(file, "utf8")).toBe("late\n");
        expect(await branchExists(record.branch)).toBe(true);
      },
    );

    it.each(["a file", "a repository", "an edit"])(
      "stops deleting when %s shows up half way",
      async (kind) => {
        ignore("dist/", "vendor/");
        const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
        for (const file of ["dist/a/index.js", "vendor/a/index.js", "vendor/b/index.js"]) {
          mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
          writeFileSync(path.join(directory, file), "x\n");
        }
        const { confirmation } = await manager.manualPreview(repo, directory);
        const late = path.join(
          directory,
          { "a file": "dist/.env", "a repository": "dist/.git", "an edit": "vendor/b/index.js" }[
            kind
          ]!,
        );
        const unlink = userFsPromises.unlink;
        let deleted = 0;
        vi.spyOn(userFsPromises, "unlink").mockImplementation(async (file) => {
          await unlink(file);
          if (++deleted > 1) return;
          if (kind === "a repository") mkdirSync(late);
          else writeFileSync(late, "late\n");
        });
        await expect(removeManual(directory, confirmation)).rejects.toThrow("删到一半停下");
        expect(existsSync(late)).toBe(true);
        expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
        expect(await branchExists("fix/by-hand")).toBe(true);
      },
    );

    it("asks again when a listed file was replaced by one that looks the same", async () => {
      ignore(".env");
      const record = await create();
      const file = path.join(record.path, ".env");
      writeFileSync(file, "KEY=1\n");
      utimesSync(file, 1_700_000_000, 1_700_000_000);
      const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
      rmSync(file);
      writeFileSync(file, "KEY=2\n");
      utimesSync(file, 1_700_000_000, 1_700_000_000);
      await expect(
        manager.remove(repo, {
          path: record.path,
          expectedCommit: headCommit,
          leftovers: leftovers.confirmation,
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(readFileSync(file, "utf8")).toBe("KEY=2\n");
    });

    it.each(["before the final checks", "while it is being deleted"])(
      "does not lose commits only another branch held when that branch goes away (%s)",
      async (when) => {
        ignore("dist/");
        const directory = await manualWorktree("detached", "--detach");
        const tip = await commitFile(directory, "only.txt", "only here\n");
        mkdirSync(path.join(directory, "dist"));
        writeFileSync(path.join(directory, "dist/index.js"), "x\n");
        await git(repo, "branch", "temporary", tip);
        const preview = await manager.manualPreview(repo, directory);
        expect(preview).toMatchObject({ total: 0, commits: [] });
        const drop = () =>
          worktreeGit(repo, [
            "-c",
            "core.filesRefLockTimeout=0",
            "update-ref",
            "-d",
            "refs/heads/temporary",
          ]);
        if (when === "before the final checks") {
          after("manualScope", 2, drop);
          await expect(removeManual(directory, preview.confirmation)).rejects.toThrow("有变化");
          expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
        } else {
          const unlink = userFsPromises.unlink;
          let dropped: number | undefined;
          vi.spyOn(userFsPromises, "unlink").mockImplementation(async (file) => {
            dropped ??= (await drop()).code;
            await unlink(file);
          });
          await removeManual(directory, preview.confirmation);
          expect(dropped).not.toBe(0);
          expect(await git(repo, "rev-parse", "temporary")).toBe(tip);
        }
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

    it.skipIf(process.platform === "win32").each(["--skip-worktree", "--assume-unchanged"])(
      "compares the right file when its name is wrapped in quotes (%s)",
      async (flag) => {
        const quoted = '"first.txt"';
        await commitFile(repo, quoted, "first\n");
        const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
        await git(directory, "update-index", flag, quoted);
        expect(await manager.manual(repo)).toMatchObject([{ dirty: false, removable: true }]);
        writeFileSync(path.join(directory, quoted), "local edit\n");
        expect(await git(directory, "status", "--porcelain")).toBe("");
        expect(await manager.manual(repo)).toMatchObject([{ hidden: true, removable: false }]);
        await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
      },
    );
  });
});

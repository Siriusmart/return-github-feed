import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  manualWorktreePreviewSchema,
  serverText,
  worktreeDiscardPreviewSchema,
  zhText,
  type ManagedWorktree,
  type Participant,
} from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { slowOps } from "./slow-ops.js";
import { userFs, userFsPromises } from "./user-fs.js";
import * as mergeHistory from "./worktree-merge.js";
import { WorktreeManager, missingKey, worktreeGit } from "./worktrees.js";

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
  const create = async (slug = "feature", branch?: string) =>
    (await manager.create(repo, agent, "Alice", [randomUUID()], { slug, branch })).worktree;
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
  async function removeBy(kind: string, directory: string, tip: string) {
    if (kind === "manual")
      return removeManual(directory, (await manager.manualPreview(repo, directory)).confirmation);
    if (kind === "automatic") {
      manager.setAutoCleanup("general", true);
      await manager.scan();
      return;
    }
    if (kind === "discard")
      return manager.discard(repo, {
        path: directory,
        expectedCommit: tip,
        by: "Alice",
        confirmation: (await manager.discardPreview(repo, directory)).confirmation,
      });
    return manager.remove(repo, { path: directory, expectedCommit: tip });
  }
  /** 一个多行文件，只改其中几行。隔得远的几处，Git 能自动合到一起 */
  const text = (edits: Record<number, string> = {}) =>
    Array.from({ length: 40 }, (_, index) => `${edits[index] ?? `line ${index}`}\n`).join("");
  /** 过了几秒 */
  const later = (ms = 5_000) => {
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + ms);
  };
  /** 删掉第一个文件之后马上动手脚 */
  function whenDeleting(change: () => unknown) {
    const unlink = userFs.unlinkSync;
    let fired = false;
    vi.spyOn(userFs, "unlinkSync").mockImplementation((file) => {
      unlink(file);
      if (fired) return;
      fired = true;
      change();
    });
    return () => fired;
  }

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

  /** 每条 git 命令跑之前先跑一段脚本，用来卡在两条命令中间动手脚。返回还原的函数 */
  function wrapGit(script: (real: string) => string) {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = mkdtempSync(path.join(root, "bin-"));
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${script(real)}\nexec '${real}' "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    return () => vi.unstubAllEnvs();
  }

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
    vi.unstubAllEnvs();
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

    it("needs main to have had each file the way the branch left it", async () => {
      await commitFile(repo, "long.txt", text());
      const record = await create();
      const side = await manualWorktree("side", "-b", "side");
      await commitFile(side, "long.txt", text({ 30: "C" }));
      await commitFile(record.path, "long.txt", text({ 3: "B" }), "on the branch");
      await git(record.path, "merge", "--no-edit", "side");
      const tip = await git(record.path, "rev-parse", "HEAD");
      expect(readFileSync(path.join(record.path, "long.txt"), "utf8")).toBe(
        text({ 3: "B", 30: "C" }),
      );
      await commitFile(repo, "long.txt", text({ 3: "B" }), "on main");
      await commitFile(repo, "long.txt", text({ 3: "B", 30: "D" }));
      expect(await worktreeGit(repo, ["merge", "side"])).toMatchObject({ code: 1 });
      await commitFile(repo, "long.txt", text({ 3: "B", 30: "D" }), "merge side");
      await git(repo, "worktree", "remove", side);
      await git(repo, "branch", "-D", "side");
      await survivesCleanup(record, tip);
      // 每个提交都对得上，凑出这个版本的是分支自己的那次合并，要列出来
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 2,
        equivalent: 1,
        commits: [{ hash: tip }],
      });
    });

    it.each([
      ["in one commit", ["B"]],
      ["in two", ["halfway", "B"]],
    ])(
      "does not count an edit a side branch took back before it was merged (%s)",
      async (_, steps) => {
        const record = await create();
        const edit = async (cwd: string, message: string) => {
          for (const step of steps)
            await commitFile(cwd, "first.txt", `${step}\n`, `${message} ${step}`);
          return git(cwd, "rev-parse", "HEAD");
        };
        const tip = await edit(record.path, "branch");
        const start = await moveMain();
        await mergeSide(start, async (cwd) => {
          await edit(cwd, "side");
          await commitFile(cwd, "first.txt", "first\n", "take it back");
          await commitFile(cwd, "unrelated.txt", "unrelated\n");
        });
        await survivesCleanup(record, tip);
        const preview = await manager.discardPreview(repo, record.path);
        expect(preview.equivalent).toBeUndefined();
        expect(preview.commits).toHaveLength(steps.length);
      },
    );

    it("counts how often main itself took an edit, not what a side branch had undone", async () => {
      const record = await create();
      const set = (cwd: string, content: string, message: string) =>
        commitFile(cwd, "first.txt", `${content}\n`, message);
      const start = await moveMain();
      await mergeSide(start, async (cwd) => {
        await set(cwd, "B", "side: edit");
        await set(cwd, "first", "side: undo");
        await commitFile(cwd, "unrelated.txt", "unrelated\n");
      });
      const picked = [await set(record.path, "B", "edit"), await set(record.path, "first", "undo")];
      const tip = await set(record.path, "B", "edit again");
      await git(repo, "cherry-pick", ...picked);
      await survivesCleanup(record, tip);
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 3,
        equivalent: 2,
        commits: [{ hash: tip }],
      });
      await git(repo, "cherry-pick", tip);
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
    });

    /** 按顺序把一个文件改成这些样子，每次一个提交 */
    const steps = async (cwd: string, ...contents: string[]) => {
      const commits: string[] = [];
      for (const content of contents)
        commits.push(await commitFile(cwd, "first.txt", `${content}\n`, `make it ${content}`));
      return commits;
    };

    it.each([
      ["as often as the branch", ["B", "first", "B"]],
      ["more often than the branch", ["B", "first", "B", "first", "B"]],
      ["not at all", []],
    ])("notices the last edit is missing when main had that content %s", async (_, before) => {
      const record = await create();
      const picked = await steps(record.path, "B", "C", "B");
      await moveMain();
      await steps(repo, ...before);
      if (before.length) await steps(repo, "first");
      await git(repo, "cherry-pick", picked[0]!, picked[1]!);
      expect(readFileSync(path.join(repo, "first.txt"), "utf8")).toBe("C\n");
      await survivesCleanup(record, picked[2]!);
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        commits: [{ hash: picked[2] }],
      });
      await git(repo, "cherry-pick", picked[2]!);
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
    });

    it.each(["on main", "on another branch"])(
      "notices the last edit is missing when it had been mixed with other edits %s",
      async (where) => {
        await commitFile(repo, "long.txt", text());
        const record = await create();
        const picked: string[] = [];
        for (const line of ["B", "C", "B"])
          picked.push(await commitFile(record.path, "long.txt", text({ 3: line }), line));
        await moveMain();
        await git(repo, "cherry-pick", picked[0]!);
        const start = await git(repo, "rev-parse", "HEAD");
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
        await commitFile(repo, "long.txt", text({ 3: "B", 30: "D" }));
        const pick = (cwd: string) => git(cwd, "cherry-pick", picked[1]!);
        if (where === "on main") await pick(repo);
        else await mergeSide(start, pick);
        expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toBe(text({ 3: "C", 30: "D" }));
        await survivesCleanup(record, picked[2]!);
      },
    );

    it("asks the owner once main has moved on, even when it had taken every step (rd-codex #5352)", async () => {
      const record = await create();
      const picked = [
        ...(await steps(record.path, "B", "C", "B")),
        await commitFile(record.path, "added.txt", "added\n"),
      ];
      await moveMain();
      await git(repo, "cherry-pick", ...picked);
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
      await steps(repo, "D");
      await survivesCleanup(record, picked[3]!);
      // 每个提交都找得到，只是后来又变了：没有哪个要列
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 4,
        equivalent: 4,
        commits: [],
        unproven: true,
      });
    });

    /** 一个提交里把几个文件改成这样 */
    const put = async (cwd: string, files: Record<string, string>, message = "edit") => {
      for (const [file, content] of Object.entries(files))
        writeFileSync(path.join(cwd, file), `${content}\n`);
      await git(cwd, "add", ".");
      await git(cwd, "commit", "-m", message);
      return git(cwd, "rev-parse", "HEAD");
    };

    it.each(["on main", "on another branch", "on another branch, mixed with other edits"])(
      "does not add up files that matched at different times (the last pick is %s)",
      async (where) => {
        await put(repo, { "x.txt": text(), "y.txt": "1" });
        const record = await create();
        const picked = [
          await put(record.path, { "x.txt": text({ 3: "B" }) }),
          await put(record.path, { "y.txt": "2" }),
          await put(record.path, { "x.txt": text({ 3: "C" }) }),
        ];
        const tip = await put(record.path, { "x.txt": text({ 3: "B" }), "y.txt": "3" });
        await put(repo, { "y.txt": "3" }, "main does the same to one file by itself");
        await git(repo, "cherry-pick", picked[0]!);
        await put(repo, { "y.txt": "1" }, "and takes it back");
        const pick = (cwd: string) => git(cwd, "cherry-pick", picked[1]!);
        if (where === "on main") await pick(repo);
        else {
          const start = await git(repo, "rev-parse", "HEAD");
          if (where.includes("mixed")) await put(repo, { "x.txt": text({ 3: "B", 30: "D" }) });
          else await commitFile(repo, "unrelated.txt", "unrelated\n");
          await mergeSide(start, pick);
        }
        expect(readFileSync(path.join(repo, "y.txt"), "utf8")).toBe("2\n");
        await survivesCleanup(record, tip);
      },
    );

    it("does not take a branch both sides merged for merged when main kept its own version", async () => {
      await put(repo, { "x.txt": "A", "y.txt": "S" });
      const record = await create();
      const side = await manualWorktree("side", "-b", "side");
      await put(side, { "x.txt": "B" });
      const picked = await put(record.path, { "y.txt": "T" });
      await git(record.path, "merge", "--no-edit", "side");
      const tip = await git(record.path, "rev-parse", "HEAD");
      await moveMain();
      await git(repo, "cherry-pick", picked);
      await put(repo, { "x.txt": "C" });
      expect(await worktreeGit(repo, ["merge", "side"])).toMatchObject({ code: 1 });
      await put(repo, { "x.txt": "C" }, "merge side, keep what main has");
      await git(repo, "worktree", "remove", side);
      await git(repo, "branch", "-D", "side");
      await survivesCleanup(record, tip);
      // 分支自己的提交主分支都有，缺的是合并带来的那个文件
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        equivalent: 1,
        commits: [{ hash: tip }],
      });
      await put(repo, { "x.txt": "B" });
      expect(await status(record)).toMatchObject({ merged: true });
    });

    it.each([
      ["took the same steps by itself before", ["C", "first"], 1],
      ["passed through the same content by itself before", ["D", "C", "first"], 2],
      ["did the same by itself and moved on", ["B", "C"], 0],
      ["did the same by itself and took it back", ["C", "D", "first"], 1],
    ])("needs the whole branch when main %s", async (_, before, count) => {
      const record = await create();
      const picked = await steps(record.path, "B", "C");
      await moveMain();
      await steps(repo, ...before);
      if (count) await git(repo, "cherry-pick", ...picked.slice(0, count));
      if (count === 2 || !count) {
        // 现在正好是最后的样子
        expect(await status(record)).toMatchObject({ merged: true });
        await steps(repo, "elsewhere");
      } else expect(readFileSync(path.join(repo, "first.txt"), "utf8")).toBe("B\n");
      await survivesCleanup(record, picked[1]!);
    });

    it("stops counting on matching content once main changes it, unless every step is there", async () => {
      const record = await create();
      const picked = await steps(record.path, "B", "C", "B");
      await moveMain();
      await git(repo, "cherry-pick", picked[0]!);
      // 内容和分支最后一样，删了什么都不丢
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
      await steps(repo, "D");
      await survivesCleanup(record, picked[2]!);
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        equivalent: 1,
        total: 3,
      });
    });

    it.each(["the whole branch", "only part of it"])(
      "recognizes a squash of %s until main changes one of the files again",
      async (what) => {
        await put(repo, { "x.txt": "A", "y.txt": "1" });
        const record = await create();
        await put(record.path, { "x.txt": "B" });
        await put(record.path, { "x.txt": "C", "y.txt": "2" });
        const tip = await put(record.path, { "new.txt": "new" });
        await moveMain();
        const all = { "x.txt": "C", "y.txt": "2", "new.txt": "new" };
        if (what === "the whole branch") await put(repo, all, "squashed");
        else {
          await put(repo, { "x.txt": "C", "y.txt": "2" }, "squashed");
          await put(repo, { "new.txt": "new" }, "the rest");
        }
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
        await put(repo, { "elsewhere.txt": "main" });
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
        await put(repo, { "x.txt": "D" });
        await survivesCleanup(record, tip);
      },
    );

    it("notices the last edit is missing when a merge on the branch made it", async () => {
      const record = await create();
      const picked = await steps(record.path, "B", "first");
      const side = await manualWorktree("side", "-b", "side");
      await commitFile(side, "first.txt", "B\n", "the same edit elsewhere");
      await git(record.path, "merge", "--no-edit", "side");
      const tip = await git(record.path, "rev-parse", "HEAD");
      expect(readFileSync(path.join(record.path, "first.txt"), "utf8")).toBe("B\n");
      await git(repo, "worktree", "remove", side);
      await git(repo, "branch", "-D", "side");
      await moveMain();
      await git(repo, "cherry-pick", ...picked);
      expect(readFileSync(path.join(repo, "first.txt"), "utf8")).toBe("first\n");
      await survivesCleanup(record, tip);
      const { commits } = await manager.discardPreview(repo, record.path);
      expect(commits.map(({ hash }) => hash)).toContain(tip);
    });

    it.each(["added", "changed"])(
      "notices a file %s and taken back is still on main",
      async (how) => {
        await commitFile(repo, "kept.txt", "1\n");
        if (how === "changed") await commitFile(repo, "temporary.txt", "1\n");
        const record = await create();
        const picked = [
          await commitFile(record.path, "temporary.txt", "debug\n"),
          await commitFile(record.path, "kept.txt", "2\n"),
        ];
        if (how === "added") await git(record.path, "rm", "--quiet", "temporary.txt");
        else writeFileSync(path.join(record.path, "temporary.txt"), "1\n");
        await git(record.path, "commit", "-a", "-m", "take it back");
        const tip = await git(record.path, "rev-parse", "HEAD");
        await moveMain();
        for (const order of [picked, [...picked].reverse()]) {
          await git(repo, "cherry-pick", ...order);
          expect(readFileSync(path.join(repo, "temporary.txt"), "utf8")).toBe("debug\n");
          await survivesCleanup(record, tip);
          expect(await manager.discardPreview(repo, record.path)).toMatchObject({
            equivalent: 2,
            commits: [{ hash: tip }],
          });
          if (order === picked) await git(repo, "reset", "--quiet", "--hard", "HEAD~2");
        }
        await git(repo, "cherry-pick", tip);
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
      },
    );

    it("says so when main never had all the changes together", async () => {
      await commitFile(repo, "one.txt", "1\n");
      await commitFile(repo, "two.txt", "1\n");
      const record = await create();
      const one = await commitFile(record.path, "one.txt", "2\n");
      const tip = await commitFile(record.path, "two.txt", "2\n");
      await moveMain();
      await git(repo, "cherry-pick", one);
      await commitFile(repo, "one.txt", "3\n");
      const { confirmation } = await manager.discardPreview(repo, record.path);
      await git(repo, "cherry-pick", tip);
      await survivesCleanup(record, tip);
      const preview = await manager.discardPreview(repo, record.path);
      expect(preview).toMatchObject({ total: 2, equivalent: 2, commits: [], unproven: true });
      expect(preview.confirmation).not.toBe(confirmation);
      const directory = path.join(root, "by-hand");
      await git(repo, "worktree", "add", "--quiet", "-b", "fix/by-hand", directory, tip);
      expect(await manager.manualPreview(repo, directory)).toMatchObject({
        merged: false,
        unproven: true,
      });
    });

    it.each(["a merge tool", "union"])(
      "is not fooled when %s is what this repository merges with by default",
      async (tool) => {
        await commitFile(repo, "long.txt", text());
        if (tool === "union") await git(repo, "config", "merge.default", "union");
        else {
          await git(repo, "config", "merge.ours-plus.driver", "echo merged >> %A");
          await git(repo, "config", "merge.default", "ours-plus");
        }
        const record = await create();
        // union 把两边都留下，删掉的几行又回来了
        const removed = text()
          .split("\n")
          .filter((line) => !/^line [345]$/.test(line))
          .join("\n");
        const edit = (cwd: string, message: string) =>
          commitFile(cwd, "long.txt", tool === "union" ? removed : text({ 3: "B" }), message);
        const tip = await edit(record.path, "branch");
        const start = await moveMain();
        await commitFile(repo, "long.txt", text(tool === "union" ? { 4: "main" } : { 30: "main" }));
        await mergeSide(start, (cwd) => edit(cwd, "side"));
        expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toContain("line 3\n");
        await survivesCleanup(record, tip);
        expect((await manager.discardPreview(repo, record.path)).commits).toHaveLength(1);
      },
    );

    it("is not fooled by a merge tool that drops one side", async () => {
      await commitFile(repo, "long.txt", text());
      await commitFile(repo, ".gitattributes", "long.txt merge=ours-plus\n");
      await git(repo, "config", "merge.ours-plus.driver", "echo merged >> %A");
      const record = await create();
      const tip = await commitFile(record.path, "long.txt", text({ 3: "B" }));
      const start = await moveMain();
      await commitFile(repo, "long.txt", text({ 30: "from main" }));
      await mergeSide(start, (cwd) => commitFile(cwd, "long.txt", text({ 3: "B" }), "side"));
      expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toBe(
        `${text({ 30: "from main" })}merged\n`,
      );
      await survivesCleanup(record, tip);
      expect((await manager.discardPreview(repo, record.path)).commits).toHaveLength(1);
      // 写在这个文件里的规则，重新合一遍时 Git 没法不认
      writeFileSync(path.join(repo, ".git/info/attributes"), "long.txt merge=ours-plus\n");
      await survivesCleanup(record, tip);
    });

    it("finds rewritten commits that came in through a branch that collected them for main", async () => {
      await commitFile(repo, "long.txt", text());
      const record = await create();
      await commitFile(record.path, "long.txt", text({ 3: "one" }), "original");
      const tip = await commitFile(record.path, "done.txt", "done\n", "original too");
      const start = await moveMain();
      const collect = await manualWorktree("collect", "-b", "collect");
      await commitFile(collect, "long.txt", text({ 20: "collected" }));
      await git(repo, "switch", "--quiet", "--detach", start);
      await commitFile(repo, "long.txt", text({ 3: "one" }), "rewritten");
      const rewritten = await commitFile(repo, "done.txt", "done\n", "rewritten too");
      await git(repo, "switch", "--quiet", "main");
      await git(collect, "merge", "--no-edit", rewritten);
      await commitFile(repo, "long.txt", text({ 36: "from main" }));
      await git(repo, "merge", "--no-edit", "collect");
      expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toBe(
        text({ 3: "one", 20: "collected", 36: "from main" }),
      );
      await survivesCleanup(record, tip);
      // 和别处的改动合到了一起，整个文件对不上，但不用让房主一个个看
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 2,
        equivalent: 2,
        commits: [],
        unproven: true,
      });
    });

    it("leaves it to the owner when rewritten commits were merged next to other edits in the same file", async () => {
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
      await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 2,
        equivalent: 2,
        commits: [],
        unproven: true,
      });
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

    /** 分支中途把 main 上某一笔合了进来。同一个文件的两处改动各记一个字母 */
    const both = (cwd: string, first: string, second: string) =>
      commitFile(
        cwd,
        "long.txt",
        text({ 3: first, 30: second }),
        `${cwd === repo ? "main" : "branch"} ${first}${second}`,
      );

    it("does not take what an older main brought in for the branch's own work", async () => {
      await both(repo, "A", "A");
      const record = await create();
      const older = await both(repo, "D", "A");
      writeFileSync(path.join(repo, "unrelated.txt"), "unrelated\n");
      await git(repo, "add", "unrelated.txt");
      await both(repo, "D", "C");
      await both(repo, "D", "A");
      const first = await both(record.path, "A", "B");
      const second = await both(record.path, "A", "C");
      await git(record.path, "merge", "--no-edit", older);
      const tip = await git(record.path, "rev-parse", "HEAD");
      expect(readFileSync(path.join(record.path, "long.txt"), "utf8")).toBe(
        text({ 3: "D", 30: "C" }),
      );
      await git(repo, "merge", "--no-edit", first);
      expect(readFileSync(path.join(repo, "long.txt"), "utf8")).toBe(text({ 3: "D", 30: "B" }));
      await survivesCleanup(record, tip);
      expect(await manager.discardPreview(repo, record.path)).toMatchObject({
        total: 2,
        commits: [{ hash: second }],
      });
      // 全合进去以后照常认得出来
      await git(repo, "merge", "--no-edit", record.branch);
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "ancestor" });
    });

    it.each([
      ["nothing", ["B"], undefined],
      ["nothing", ["B", "C"], undefined],
      ["the first commit", ["B", "C"], 0],
      ["the first commit", ["B", "C", "E"], 0],
    ] as const)(
      "is not fooled by an older main the branch had conflicts with (main took %s of %j)",
      async (_, own, taken) => {
        const record = await create();
        await moveMain();
        const [older] = await steps(repo, "D");
        writeFileSync(path.join(repo, "unrelated.txt"), "unrelated\n");
        await git(repo, "add", "unrelated.txt");
        await steps(repo, "R", "D");
        const picked = await steps(record.path, ...own);
        expect((await worktreeGit(record.path, ["merge", older!])).code).not.toBe(0);
        const tip = await commitFile(record.path, "first.txt", "R\n", "merge main");
        if (taken !== undefined) {
          const pick = await worktreeGit(repo, ["cherry-pick", picked[taken]!]);
          expect(pick.code).not.toBe(0);
          await commitFile(repo, "first.txt", `${own[taken]}\n`, "pick it");
        }
        await survivesCleanup(record, tip);
      },
    );

    it.each(["all of it", "only the first half", "the first half in one commit"])(
      "looks inside a side line the branch merged, in case it went back and forth (main took %s)",
      async (what) => {
        await commitFile(repo, "long.txt", text());
        const record = await create();
        const work = async (cwd: string, name: string) => {
          const at = (letter: string, message: string) =>
            commitFile(cwd, "long.txt", text({ 3: letter }), `${name} ${message}`);
          const half = [
            await at("B", "make it B"),
            await commitFile(cwd, "added.txt", "added\n", `${name} add`),
          ];
          return { half, rest: [await at("C", "make it C"), await at("B", "make it B again")] };
        };
        const side = await manualWorktree("side", "-b", "side");
        const { half } = await work(side, "side");
        await git(record.path, "merge", "--no-ff", "--no-edit", "side");
        const tip = await git(record.path, "rev-parse", "HEAD");
        await git(repo, "worktree", "remove", side);
        await git(repo, "branch", "-D", "side");
        const start = await moveMain();
        const later = () => commitFile(repo, "long.txt", text({ 30: "D" }), "something else");
        if (what === "all of it") {
          await mergeSide(start, (cwd) => work(cwd, "again"));
          expect(await status(record)).toMatchObject({ merged: true });
        } else if (what === "only the first half") {
          await mergeSide(start, (cwd) => git(cwd, "cherry-pick", ...half));
        } else {
          await git(repo, "cherry-pick", "--no-commit", ...half);
          await git(repo, "commit", "-m", "squashed");
        }
        await later();
        await survivesCleanup(record, tip);
      },
    );

    describe("edits the branch took back on another line (rd-codex #5171)", () => {
      /** 在分支上另开一条线做点什么，再合回来。at 是从哪个提交分出去 */
      const sideOf = async (
        record: ManagedWorktree,
        work: (cwd: string) => Promise<unknown>,
        at = record.branch,
        ...options: string[]
      ) => {
        const side = await manualWorktree("side", "-b", "side");
        await git(side, "reset", "--quiet", "--hard", at);
        await work(side);
        await git(record.path, "merge", "--no-ff", "--no-edit", ...options, "side");
        await git(repo, "worktree", "remove", side);
        await git(repo, "branch", "-D", "side");
        return git(record.path, "rev-parse", "HEAD");
      };
      /** 只改这一行，别的行照旧 */
      const line = async (cwd: string, at: number, content: string, message: string) => {
        const lines = readFileSync(path.join(cwd, "long.txt"), "utf8").split("\n");
        lines[at] = content;
        return commitFile(cwd, "long.txt", lines.join("\n"), `${message}: ${content}`);
      };
      const added = async (cwd: string) => [
        await commitFile(cwd, "y.txt", "y\n"),
        await commitFile(cwd, "z.txt", "z\n"),
      ];
      /** 主分支后来走远了，最后的样子不再一样 */
      const state = () => {
        const lines = readFileSync(path.join(repo, "long.txt"), "utf8").split("\n");
        return [lines[3], lines[30]];
      };

      it.each(["plainly", "after merging main twice", "and then merges main twice"])(
        "notices main only has the edit, not how a side line took it back (the branch merges it %s)",
        async (when) => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          const update = async (name: string) => {
            await commitFile(repo, `${name}.txt`, `${name}\n`);
            await git(record.path, "merge", "--no-edit", "main");
          };
          if (when.startsWith("after")) for (const name of ["one", "two"]) await update(name);
          let picked: string[] = [];
          let edit = "";
          let tip = await sideOf(record, async (cwd) => {
            edit = await line(cwd, 3, "B", "side");
            picked = await added(cwd);
            await line(cwd, 3, "A", "side");
          });
          if (when.startsWith("and")) {
            for (const name of ["one", "two"]) await update(name);
            tip = await git(record.path, "rev-parse", "HEAD");
          }
          await moveMain();
          await git(repo, "cherry-pick", ...picked);
          await line(repo, 30, "D", "main");
          await git(repo, "cherry-pick", edit);
          expect(state()).toEqual(["B", "D"]);
          await survivesCleanup(record, tip);
          const { commits } = await manager.discardPreview(repo, record.path);
          expect(commits.length).toBeGreaterThanOrEqual(2);
        },
      );

      it("notices what another line put back inside the side line", async () => {
        const record = await create();
        let first = "";
        let picked: string[] = [];
        const tip = await sideOf(record, async (cwd) => {
          [first = ""] = await steps(cwd, "B");
          picked = await added(cwd);
          const other = await manualWorktree("other", "-b", "other");
          await git(other, "reset", "--quiet", "--hard", "side");
          await commitFile(other, "more.txt", "more\n");
          picked.push(await git(other, "rev-parse", "HEAD"));
          await steps(cwd, "C");
          // 合并时手工改回了 B
          await git(cwd, "merge", "--no-commit", "--no-ff", "other");
          await commitFile(cwd, "first.txt", "B\n", "merge other, back to B");
          await git(repo, "worktree", "remove", other);
          await git(repo, "branch", "-D", "other");
        });
        await moveMain();
        await git(repo, "cherry-pick", ...picked, first);
        await steps(repo, "first");
        await survivesCleanup(record, tip);
      });

      it.each([
        ["before it merged main", "undo, then merge"],
        ["by taking main's side in the merge", "merge with theirs"],
        ["after main's own edit was merged in", "merge, then undo"],
      ])("notices main has an edit the branch gave up %s", async (_, how) => {
        await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
        const record = await create();
        const edit = await line(record.path, 3, "B", "branch");
        const picked = await added(record.path);
        if (how === "undo, then merge") await line(record.path, 3, "A", "branch");
        await line(repo, 30, "D", "main");
        if (how === "merge with theirs") {
          await git(record.path, "merge", "--no-commit", "--no-ff", "main");
          await commitFile(record.path, "long.txt", text({ 3: "A", 30: "D" }), "merge main");
        } else await git(record.path, "merge", "--no-edit", "main");
        if (how === "merge, then undo") await line(record.path, 3, "A", "branch");
        const tip = await commitFile(record.path, "last.txt", "last\n");
        await git(repo, "cherry-pick", ...picked, tip);
        await line(repo, 30, "E", "main");
        await git(repo, "cherry-pick", edit);
        expect(state()).toEqual(["B", "E"]);
        await survivesCleanup(record, tip);
      });

      it.each(["gives up its edit in the merge", "takes its edit back afterwards"])(
        "notices it when a side line merges main and %s",
        async (how) => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          const start = await git(record.path, "rev-parse", "HEAD");
          await line(repo, 30, "D", "main");
          await git(record.path, "merge", "--no-edit", "main");
          let edit = "";
          let picked: string[] = [];
          const work = async (cwd: string) => {
            edit = await line(cwd, 3, "B", "side");
            picked = await added(cwd);
            if (how.startsWith("gives")) {
              await git(cwd, "merge", "--no-commit", "--no-ff", "main");
              await commitFile(cwd, "long.txt", text({ 3: "A", 30: "D" }), "merge main");
            } else {
              await git(cwd, "merge", "--no-edit", "main");
              await line(cwd, 3, "A", "side");
            }
          };
          const tip = await sideOf(record, work, start);
          await moveMain();
          await git(repo, "cherry-pick", ...picked);
          await line(repo, 30, "E", "main");
          await git(repo, "cherry-pick", edit);
          expect(state()).toEqual(["B", "E"]);
          await survivesCleanup(record, tip);
        },
      );

      it("notices main never had an edit the branch left out when it merged the side line", async () => {
        const record = await create();
        const start = await git(record.path, "rev-parse", "HEAD");
        const picked = await added(record.path);
        const tip = await sideOf(record, (cwd) => steps(cwd, "B"), start, ...["-s", "ours"]);
        await moveMain();
        await git(repo, "cherry-pick", ...picked);
        await steps(repo, "D");
        await survivesCleanup(record, tip);
      });

      it.each(["merged the side line as a whole", "replayed every commit in a row"])(
        "still recognizes the branch when main %s",
        async (how) => {
          const record = await create();
          const work = async (cwd: string, name: string) => [
            await commitFile(cwd, "first.txt", "B\n", `${name}: B`),
            await commitFile(cwd, "y.txt", "y\n", `${name}: y`),
            await commitFile(cwd, "first.txt", "first\n", `${name}: back`),
          ];
          let picked: string[] = [];
          await sideOf(record, async (cwd) => {
            picked = await work(cwd, "side");
          });
          picked.push(await commitFile(record.path, "z.txt", "z\n"));
          const start = await moveMain();
          if (how.startsWith("merged")) {
            await mergeSide(start, (cwd) => work(cwd, "again"));
            await git(repo, "cherry-pick", picked.at(-1)!);
          } else await git(repo, "cherry-pick", ...picked);
          expect(await status(record)).toMatchObject({ merged: true });
          await steps(repo, "D");
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        },
      );

      it.each(["on the branch", "on a side line"])(
        "asks again for a commit taken from main %s before merging main, once main has moved on (rd-codex #5322)",
        async (where) => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          const start = await git(record.path, "rev-parse", "HEAD");
          const from = await line(repo, 3, "B", "main");
          await line(repo, 30, "D", "main");
          let picked: string[] = [];
          const work = async (cwd: string) => {
            picked = await added(cwd);
            await git(cwd, "cherry-pick", from);
            await git(cwd, "merge", "--no-edit", "main");
          };
          if (where === "on the branch") await work(record.path);
          else await sideOf(record, work, start);
          expect(readFileSync(path.join(record.path, "long.txt"), "utf8")).toBe(
            text({ 3: "B", 30: "D" }),
          );
          await moveMain();
          await git(repo, "cherry-pick", ...picked);
          expect(await status(record)).toMatchObject({ merged: true });
          await line(repo, 30, "E", "main");
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        },
      );

      /** 几条线用完就删，只留合进来的提交 */
      const drop = async (...names: string[]) => {
        for (const name of names) {
          await git(repo, "worktree", "remove", path.join(root, name));
          await git(repo, "branch", "-D", name);
        }
      };

      describe("when main really merged part of the line, or it had a line of its own (rd-codex #5223)", () => {
        it.each(["took back later", "never took"])(
          "notices main never got the last edit of a line both of them merged (main had an edit it %s)",
          async (what) => {
            await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
            const record = await create();
            let [first, second] = ["", ""];
            const tip = await sideOf(record, async (cwd) => {
              first = await line(cwd, 3, "B", "side");
              second = await line(cwd, 3, "C", "side");
              await line(cwd, 3, "B", "side");
            });
            await moveMain();
            if (what === "took back later") {
              await git(repo, "cherry-pick", first);
              await line(repo, 3, "A", "main");
            }
            await git(repo, "merge", "--no-ff", "--no-edit", second);
            await line(repo, 30, "D", "main");
            expect(state()).toEqual(["C", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        it.each(["", " (the branch merged main halfway)"])(
          "notices what a line merged into the side line went through%s",
          async (halfway) => {
            await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
            const record = await create();
            const picked = [await commitFile(record.path, "y.txt", "y\n")];
            if (halfway) {
              await commitFile(repo, "one.txt", "one\n");
              await git(record.path, "merge", "--no-edit", "main");
            }
            let edits: string[] = [];
            const tip = await sideOf(record, async (cwd) => {
              picked.push(await commitFile(cwd, "z.txt", "z\n"));
              const helper = await manualWorktree("helper", "-b", "helper");
              await git(helper, "reset", "--quiet", "--hard", "side");
              edits = [await line(helper, 3, "B", "helper"), await line(helper, 3, "C", "helper")];
              await git(cwd, "merge", "--no-ff", "--no-edit", "helper");
              await drop("helper");
              await line(cwd, 3, "B", "side");
            });
            await moveMain();
            await git(repo, "cherry-pick", ...picked, edits[0]!);
            await line(repo, 30, "D", "main");
            await git(repo, "cherry-pick", edits[1]!);
            expect(state()).toEqual(["C", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        it.each(["the edit", "the edit, and later took it back itself"])(
          "notices main merged only %s, not how the side line took it back",
          async (what) => {
            await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
            const record = await create();
            let picked: string[] = [];
            let [edit, undo] = ["", ""];
            const tip = await sideOf(record, async (cwd) => {
              edit = await line(cwd, 3, "B", "side");
              picked = await added(cwd);
              undo = await line(cwd, 3, "A", "side");
            });
            await moveMain();
            await git(repo, "cherry-pick", ...picked);
            if (what === "the edit") {
              await line(repo, 30, "D", "main");
              await git(repo, "merge", "--no-ff", "--no-edit", edit);
              expect(state()).toEqual(["B", "D"]);
              await survivesCleanup(record, tip);
              return;
            }
            // 真的合了第一步，又把撤销原样摘了过去
            await git(repo, "merge", "--no-ff", "--no-edit", edit);
            await git(repo, "cherry-pick", undo);
            expect(await status(record)).toMatchObject({ merged: true });
            await line(repo, 30, "D", "main");
            expect(state()).toEqual(["A", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        it("notices what the side line's own edit hides of a line merged into it", async () => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          const start = await git(record.path, "rev-parse", "HEAD");
          let picked: string[] = [];
          const tip = await sideOf(record, async (cwd) => {
            const own = await line(cwd, 3, "B", "side");
            const helper = await manualWorktree("helper", "-b", "helper");
            await git(helper, "reset", "--quiet", "--hard", start);
            const other = await line(helper, 30, "H", "helper");
            await git(cwd, "merge", "--no-ff", "--no-edit", "helper");
            await drop("helper");
            // 自己那处又撤了：最后只剩 helper 改的，和 helper 单独改完一个样
            await line(cwd, 3, "A", "side");
            picked = [other, own];
          });
          await moveMain();
          await git(repo, "cherry-pick", ...picked);
          expect(state()).toEqual(["B", "H"]);
          await survivesCleanup(record, tip);
        });

        it("notices main never got the second time a side line took the same edit back", async () => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          let again = "";
          const tip = await sideOf(record, async (cwd) => {
            await line(cwd, 3, "B", "side");
            await line(cwd, 3, "A", "side");
            const helper = await manualWorktree("helper", "-b", "helper");
            await git(helper, "reset", "--quiet", "--hard", "side");
            again = await line(helper, 3, "B", "helper");
            await line(helper, 3, "A", "helper");
            await git(cwd, "merge", "--no-ff", "--no-edit", "helper");
            await drop("helper");
            await commitFile(cwd, "z.txt", "z\n");
          });
          await moveMain();
          await git(repo, "cherry-pick", `${tip}^2`);
          await line(repo, 30, "D", "main");
          await git(repo, "merge", "--no-ff", "--no-edit", again);
          expect(state()).toEqual(["B", "D"]);
          await survivesCleanup(record, tip);
        });

        it("can still tell when the branch left out what main had changed", async () => {
          await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
          const record = await create();
          const start = await git(record.path, "rev-parse", "HEAD");
          const picked = await added(record.path);
          await line(repo, 3, "M", "main");
          await git(record.path, "merge", "--no-edit", "-s", "ours", "main");
          // 旁支里两条线各改一处又都撤了：合回来时这个文件没变，分支自己这条线上也从来没人改过它
          const work = async (cwd: string) => {
            await line(cwd, 3, "B", "side");
            const helper = await manualWorktree("helper", "-b", "helper");
            await git(helper, "reset", "--quiet", "--hard", start);
            await line(helper, 30, "H", "helper");
            await git(cwd, "merge", "--no-ff", "--no-edit", "helper");
            await drop("helper");
            await commitFile(cwd, "long.txt", text({ 3: "A", 30: "A" }), "side: undo both");
          };
          const tip = await sideOf(record, work, start);
          await git(repo, "cherry-pick", ...picked);
          expect(await status(record)).not.toHaveProperty("error");
          await survivesCleanup(record, tip);
        });

        it.each(["once", "once, then went back to the first version", "as often as the branch"])(
          "asks for the same edit as often as two lines had picked it (main has it %s) (rd-codex #5297)",
          async (how) => {
            await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
            const record = await create();
            const picked = [await commitFile(record.path, "y.txt", "y\n")];
            const tip = await sideOf(record, async (cwd) => {
              const edit = await line(cwd, 3, "B", "side");
              const helper = await manualWorktree("helper", "-b", "helper");
              await git(helper, "reset", "--quiet", "--hard", `${edit}~1`);
              await commitFile(helper, "z.txt", "z\n");
              await git(helper, "cherry-pick", edit);
              picked.push(await git(helper, "rev-parse", "HEAD~1"), edit);
              await git(cwd, "merge", "--no-ff", "--no-edit", "helper");
              await drop("helper");
              if (how.includes("went back")) await line(cwd, 3, "A", "side");
            });
            await moveMain();
            await git(repo, "cherry-pick", ...picked);
            if (how === "as often as the branch") {
              await line(repo, 3, "A", "main");
              await git(repo, "cherry-pick", picked.at(-1)!);
              expect(await status(record)).toMatchObject({ merged: true });
            }
            await line(repo, 30, "D", "main");
            expect(state()).toEqual(["B", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        /** 第 3、30 行各是什么 */
        const lines = async (cwd: string, first: string, second: string, message: string) =>
          commitFile(cwd, "long.txt", text({ 3: first, 30: second }), message);

        it.each([
          ["from there", "stopped"],
          ["earlier, and merged main later", "stopped"],
          ["earlier", "stopped"],
          ["from there", "picked that too"],
        ])(
          "notices what a line main had merged before did since (the branch started %s, main %s)",
          async (started, then) => {
            await lines(repo, "A", "A", "start");
            const early = started === "from there" ? undefined : await create();
            const side = await manualWorktree("side", "-b", "side");
            const first = await lines(side, "B", "A", "side B");
            const second = await lines(side, "A", "C", "side C");
            await commitFile(repo, "one.txt", "one\n");
            await git(repo, "merge", "--no-ff", "--no-edit", "side");
            await lines(repo, "A", "A", "main starts over");
            const record = early ?? (await create());
            const added = await commitFile(record.path, "y.txt", "y\n");
            const undo = async () => lines(side, "B", "A", "side back to B");
            let last = "";
            if (early) {
              last = await undo();
              await git(record.path, "merge", "--no-ff", "--no-edit", "side");
              if (started.includes("later")) await git(record.path, "merge", "--no-edit", "main");
            }
            await moveMain();
            await git(repo, "cherry-pick", added, first, second);
            expect(state()).toEqual(["A", "C"]);
            if (!early) {
              last = await undo();
              await git(record.path, "merge", "--no-ff", "--no-edit", "side");
            }
            await drop("side");
            const tip = await git(record.path, "rev-parse", "HEAD");
            if (then === "stopped") {
              await survivesCleanup(record, tip);
              const { total } = await manager.discardPreview(repo, record.path);
              expect(total).toBeGreaterThanOrEqual(3);
              return;
            }
            await git(repo, "cherry-pick", last);
            expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
          },
        );

        it.each([
          "in one commit",
          "the undo first",
          "the other edit first",
          "the undo in two steps",
        ])(
          "notices main has an edit the side line took back while editing something else (%s)",
          async (how) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            const picked = [await commitFile(record.path, "y.txt", "y\n")];
            let edit = "";
            const tip = await sideOf(record, async (cwd) => {
              picked.push(await commitFile(cwd, "z.txt", "z\n"));
              edit = await lines(cwd, "B", "A", "side B");
              if (how === "the undo first") await lines(cwd, "A", "A", "side undo");
              if (how === "the other edit first") await lines(cwd, "B", "D", "side D");
              if (how === "the undo in two steps") await lines(cwd, "E", "D", "side E, D");
              await lines(cwd, "A", "D", "side A, D");
            });
            await moveMain();
            await git(repo, "cherry-pick", ...picked);
            await lines(repo, "A", "D", "main D");
            await git(repo, "cherry-pick", edit);
            expect(state()).toEqual(["B", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        it.each([
          ["on the branch", "picked it"],
          ["on a side line", "picked it"],
          ["on a side line", "merged it from another branch"],
          ["on a side line", "picked it together with another file"],
          ["on a side line", "kept to its own edits"],
        ])(
          "notices main has an edit taken back %s, after it had the whole change in one commit (main %s)",
          async (where, then) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            let edit = "";
            const work = async (cwd: string) => {
              edit = await lines(cwd, "B", "A", "edit");
              await lines(cwd, "A", "D", "undo, D");
            };
            if (where === "on the branch") await work(record.path);
            else {
              await commitFile(record.path, "y.txt", "y\n");
              await sideOf(record, work);
            }
            const tip = await git(record.path, "rev-parse", "HEAD");
            await moveMain();
            await git(repo, "merge", "--squash", record.branch);
            await git(repo, "commit", "-m", "all of it");
            expect(state()).toEqual(["A", "D"]);
            expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
            if (then === "kept to its own edits") {
              await lines(repo, "F", "D", "main F");
              await survivesCleanup(record, tip);
              return;
            }
            if (then === "merged it from another branch") {
              const other = await manualWorktree("other", "-b", "other");
              await git(other, "cherry-pick", edit);
              await commitFile(repo, "more.txt", "more\n");
              await git(repo, "merge", "--no-ff", "--no-edit", "other");
            } else await git(repo, "cherry-pick", edit);
            if (then.includes("together")) {
              await commitFile(repo, "more.txt", "more\n");
              await git(repo, "reset", "--soft", "HEAD~2");
              await git(repo, "commit", "-m", "both");
            }
            expect(state()).toEqual(["B", "D"]);
            await survivesCleanup(record, tip);
          },
        );

        it.each(["the same way", "another way", "the same way, without the side line's commit"])(
          "still recognizes a side line both sides merged by hand (main did it %s)",
          async (how) => {
            // 主分支改写过历史（比如统一改了提交时间）：每个提交、每次合并都还在，只是提交号变了
            await lines(repo, "A", "A", "start");
            const record = await create();
            const own = await lines(record.path, "B", "A", "ours");
            const work = async (cwd: string, first: string, result: string) => {
              const side = await manualWorktree(`side-${first}`, "-b", `side-${first}`);
              await git(side, "reset", "--quiet", "--hard", first);
              const edit = await lines(side, "C", "A", "theirs");
              await git(cwd, "merge", "--no-commit", "--no-ff", `side-${first}`).catch(() => "");
              writeFileSync(path.join(cwd, "long.txt"), text({ 3: result, 30: "A" }));
              await git(cwd, "add", "-A");
              await git(cwd, "commit", "-m", "merge by hand");
              await drop(`side-${first}`);
              return edit;
            };
            await work(record.path, record.baseCommit, "BC");
            const tip = await commitFile(record.path, "y.txt", "y\n");
            const start = await moveMain();
            await git(repo, "cherry-pick", own);
            if (how.includes("without")) {
              await git(repo, "commit", "--allow-empty", "-m", "nothing");
              await lines(repo, "BC", "A", "merge by hand");
            } else await work(repo, start, how === "the same way" ? "BC" : "CB");
            await git(repo, "cherry-pick", tip);
            const same = how !== "another way";
            expect(await status(record)).toMatchObject({ merged: same });
            if (same) await lines(repo, state()[0]!, "D", "main moves on");
            await survivesCleanup(record, tip);
          },
        );

        it("notices main has an edit the branch left out when it merged the side line", async () => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          const side = await manualWorktree("side", "-b", "side");
          const edit = await lines(side, "B", "A", "edit");
          await commitFile(record.path, "y.txt", "y\n");
          await git(record.path, "merge", "--no-ff", "-s", "ours", "--no-edit", "side");
          await drop("side");
          const tip = await commitFile(record.path, "z.txt", "z\n");
          await git(repo, "merge", "--squash", record.branch);
          await git(repo, "commit", "-m", "all of it");
          expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          await git(repo, "cherry-pick", edit);
          expect(state()).toEqual(["B", "A"]);
          await survivesCleanup(record, tip);
        });

        it("notices main has it again after the branch came in through another one", async () => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          const edit = await lines(record.path, "B", "A", "edit");
          const undo = await lines(record.path, "A", "D", "undo, D");
          await moveMain();
          const other = await manualWorktree("other", "-b", "other");
          // 主线自己也改了这个文件的另一处，合到一起以后，整个文件和分支上哪一步都不一样
          await commitFile(repo, "long.txt", text({ 3: "A", 15: "main", 30: "A" }), "main");
          await git(other, "cherry-pick", edit, undo);
          await git(repo, "merge", "--no-ff", "--no-edit", "other");
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          await git(repo, "cherry-pick", edit);
          expect(state()).toEqual(["B", "D"]);
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        });

        /** 合并，结果由人定成这样 */
        const mergeByHand = async (cwd: string, from: string, first: string, second: string) => {
          await git(cwd, "merge", "--no-commit", "--no-ff", from).catch(() => "");
          writeFileSync(path.join(cwd, "long.txt"), text({ 3: first, 30: second }));
          await git(cwd, "add", "-A");
          await git(cwd, "commit", "-m", `merge ${from} by hand`);
        };

        it.each(["in the merge itself", "in a commit of its own"])(
          "notices main never got an undo the branch made %s (rd-codex #5297)",
          async (where) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            const added = await commitFile(record.path, "y.txt", "y\n");
            const side = await manualWorktree("side", "-b", "side");
            const picked = [await lines(side, "B", "A", "B"), await lines(side, "A", "C", "C")];
            await commitFile(repo, "one.txt", "one\n");
            await git(repo, "merge", "--no-ff", "--no-edit", "side");
            const old = await lines(repo, "A", "A", "main starts over");
            await git(repo, "cherry-pick", added, ...picked);
            expect(state()).toEqual(["A", "C"]);
            if (where === "in the merge itself") await mergeByHand(record.path, "side", "B", "A");
            else {
              await git(record.path, "merge", "--no-ff", "--no-edit", "side");
              await lines(record.path, "B", "A", "undo");
            }
            await git(record.path, "merge", "--no-edit", old);
            await drop("side");
            await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          },
        );

        it("notices main only took back part of an edit two lines had made (rd-codex #5297)", async () => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          const side = await manualWorktree("side", "-b", "side");
          const own = [await commitFile(record.path, "y.txt", "y\n")];
          const other = await commitFile(side, "z.txt", "z\n");
          own.push(await lines(record.path, "B", "D", "both"));
          await moveMain();
          await git(repo, "cherry-pick", own[0]!, other, own[1]!);
          await lines(repo, "A", "D", "main undoes one");
          await git(side, "cherry-pick", own[1]!);
          const again = await git(side, "rev-parse", "HEAD");
          await git(record.path, "merge", "--no-ff", "--no-edit", "side");
          const tip = await lines(record.path, "A", "D", "undo");
          await drop("side");
          await git(repo, "cherry-pick", again);
          expect(state()).toEqual(["B", "D"]);
          await survivesCleanup(record, tip);
        });

        it("does not count an edit main threw away long before the branch started (rd-codex #5297)", async () => {
          await lines(repo, "A", "A", "start");
          const other = await manualWorktree("other", "-b", "other");
          const side = await manualWorktree("side", "-b", "side");
          await lines(other, "B", "D", "other BD");
          await git(repo, "merge", "--no-ff", "-s", "ours", "--no-edit", "other");
          const record = await create();
          const added = await commitFile(record.path, "y.txt", "y\n");
          const z = await commitFile(side, "z.txt", "z\n");
          await moveMain();
          await git(repo, "cherry-pick", added);
          await lines(other, "A", "D", "other AD");
          await git(other, "cherry-pick", z);
          await lines(other, "E", "F", "other EF");
          await mergeByHand(repo, "other", "A", "D");
          const edit = await lines(side, "B", "D", "side BD");
          await lines(side, "A", "D", "side AD");
          await git(record.path, "merge", "--no-ff", "--no-edit", "side");
          const tip = await git(record.path, "rev-parse", "HEAD");
          await drop("side", "other");
          await git(repo, "cherry-pick", edit);
          expect(state()).toEqual(["B", "D"]);
          await survivesCleanup(record, tip);
        });

        it.each([
          ["B", "C"],
          ["B", "A"],
        ])(
          "notices main merged a line the branch had thrown away (it had %s, %s) (rd-codex #5297)",
          async (first, second) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            const side = await manualWorktree("side", "-b", "side");
            const picked = [
              await commitFile(record.path, "y.txt", "y\n"),
              await lines(record.path, "A", "C", "C"),
            ];
            await moveMain();
            await git(repo, "cherry-pick", ...picked);
            await lines(side, first, second, "side");
            await git(record.path, "merge", "--no-ff", "-s", "ours", "--no-edit", "side");
            await git(repo, "merge", "--no-ff", "--no-edit", "side");
            expect(state()).toEqual(["B", "C"]);
            await drop("side");
            await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          },
        );

        it.each([
          "after the file was renamed",
          "in a file Git shows no lines for",
          "after main had indented the file",
          "together with a part main already has",
        ])("notices main picked an edit again %s (rd-codex #5297)", async (how) => {
          const hidden = how.includes("no lines");
          if (hidden) await commitFile(repo, ".gitattributes", "long.txt -diff\n");
          await lines(repo, "A", "A", "start");
          const record = await create();
          const both = how.startsWith("together");
          const edit = await lines(record.path, "B", both ? "D" : "A", "edit");
          if (how.includes("renamed")) await git(record.path, "mv", "long.txt", "moved.txt");
          const name = how.includes("renamed") ? "moved.txt" : "long.txt";
          const tip = await commitFile(record.path, name, text({ 3: "A", 30: "D" }), "undo");
          await moveMain();
          await git(repo, "merge", "--squash", record.branch);
          await git(repo, "commit", "-m", "all of it");
          await commitFile(repo, "more.txt", "more\n");
          const indented = how.includes("indented");
          const shown = (first: string) => {
            const body = text({ 3: first, 30: "D" });
            return indented ? body.replace(/^(?=.)/gm, "  ") : body;
          };
          expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          if (indented) await commitFile(repo, name, shown("A"), "indent");
          if (indented) await commitFile(repo, name, shown("B"), "edit");
          else await git(repo, "cherry-pick", edit);
          expect(readFileSync(path.join(repo, name), "utf8")).toBe(shown("B"));
          await survivesCleanup(record, tip);
        });

        it.each([
          "one side",
          "two sides at once",
          "one side, then went back in a commit of its own",
        ])(
          "notices main has a file the branch refused while merging %s (rd-codex #5322)",
          async (how) => {
            await commitFile(repo, "x.txt", "A\n");
            const record = await create();
            const first = await commitFile(record.path, "y.txt", "y\n");
            const side = await manualWorktree("side", "-b", "side");
            const other = await manualWorktree("other", "-b", "other");
            const edit = await commitFile(side, "x.txt", "B\n");
            const both = how === "two sides at once";
            await commitFile(both ? other : side, "z.txt", "z\n");
            for (const from of both ? ["side", "other"] : ["side"])
              await git(repo, "merge", "--no-ff", "--no-edit", from);
            if (both) {
              await git(repo, "rm", "--quiet", "z.txt");
              await git(repo, "commit", "-m", "no z");
            }
            const fork = await commitFile(repo, "x.txt", "A\n", "back");
            await git(repo, "cherry-pick", edit, first);
            if (both) await git(record.path, "merge", "-s", "ours", "--no-edit", "side", "other");
            else if (how === "one side") {
              await git(record.path, "merge", "--no-ff", "--no-commit", "side");
              await commitFile(record.path, "x.txt", "A\n", "merge side without x");
            } else {
              await git(record.path, "merge", "--no-ff", "--no-edit", "side");
              await commitFile(record.path, "x.txt", "A\n", "undo");
            }
            await git(record.path, "merge", "--no-ff", "--no-edit", fork);
            await drop("side", "other");
            const tip = await git(record.path, "rev-parse", "HEAD");
            const x = (cwd: string) => readFileSync(path.join(cwd, "x.txt"), "utf8");
            expect([x(repo), x(record.path)]).toEqual(["B\n", "A\n"]);
            await survivesCleanup(record, tip);
            expect((await manager.discardPreview(repo, record.path)).commits).not.toEqual([]);
            // 主分支自己也改了回去，就和分支最后一样了
            await commitFile(repo, "x.txt", "A\n", "back again");
            if (!both) expect(await status(record)).toMatchObject({ merged: true });
          },
        );

        it.each([2, 3])(
          "wants a step main had before the branch started as often as the branch made it (%i times) (rd-codex #5322)",
          async (times) => {
            const put = (cwd: string, value: string) =>
              commitFile(
                cwd,
                "x.txt",
                `${value}\n`,
                `${cwd === repo ? "main" : "branch"} ${value}`,
              );
            await put(repo, "A");
            const record = await create();
            const picked = [
              await commitFile(record.path, "y.txt", "y\n"),
              await commitFile(record.path, "z.txt", "z\n"),
            ];
            await moveMain();
            for (const value of ["B", "A"]) await put(repo, value);
            const fork = await put(repo, "C");
            await git(repo, "cherry-pick", ...picked);
            await put(repo, "D");
            for (let round = 0; round < times; round++)
              for (const value of ["B", "A"]) await put(record.path, value);
            await put(record.path, "C");
            await git(record.path, "merge", "--no-ff", "--no-edit", fork);
            await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          },
        );

        it.each([
          ["renamed it, then put something else in the old place while picking", "main"],
          ["put something else in the old place while renaming it", "main"],
          ["copied it, then put something else in the old place", "main"],
          ["put something else in the old place while renaming it", "the branch"],
        ])("follows a file after somebody %s (%s) (rd-codex #5322)", async (how, who) => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          const edit = await lines(record.path, "B", "A", "edit");
          const moved = (cwd: string) => path.join(cwd, "moved.txt");
          const placeholder = "see moved.txt\n";
          const commitAll = async (cwd: string, message: string) => {
            await git(cwd, "add", "-A");
            await git(cwd, "commit", "-m", message);
          };
          await lines(record.path, "A", "D", "undo, D");
          if (who === "the branch") {
            writeFileSync(moved(record.path), text({ 3: "A", 30: "D" }));
            writeFileSync(path.join(record.path, "long.txt"), placeholder);
            await commitAll(record.path, "move");
          }
          const tip = await git(record.path, "rev-parse", "HEAD");
          await moveMain();
          await git(repo, "merge", "--squash", record.branch);
          await git(repo, "commit", "-m", "all of it");
          expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          const long = path.join(repo, "long.txt");
          if (who === "main" && how.startsWith("renamed")) {
            await git(repo, "mv", "long.txt", "moved.txt");
            await git(repo, "commit", "-m", "rename");
          } else if (who === "main") {
            copyFileSync(long, moved(repo));
            if (how.startsWith("copied")) await commitAll(repo, "copy");
            writeFileSync(long, placeholder);
            await commitAll(repo, "placeholder");
          }
          await commitFile(repo, "more.txt", "more\n");
          if (how.startsWith("renamed")) {
            await git(repo, "cherry-pick", "--no-commit", edit);
            writeFileSync(long, placeholder);
          } else writeFileSync(moved(repo), text({ 3: "B", 30: "D" }));
          await commitAll(repo, "picked");
          expect(readFileSync(moved(repo), "utf8")).toBe(text({ 3: "B", 30: "D" }));
          await survivesCleanup(record, tip);
        });

        it.skipIf(process.platform === "win32").each([
          ["made it executable", "squashed the branch"],
          ["made it executable", "picked every commit"],
          ["made it an ordinary file", "squashed the branch"],
          ["deleted it", "squashed the branch"],
        ])(
          "notices main %s again after the branch had taken that back (it had %s) (rd-codex #5322)",
          async (what, how) => {
            const [before, after] = what.includes("executable") ? [0o644, 0o755] : [0o755, 0o644];
            const put = async (cwd: string, first: string, second: string, mode: number) => {
              const file = path.join(cwd, "long.txt");
              writeFileSync(file, text({ 3: first, 30: second }));
              chmodSync(file, mode);
              await git(cwd, "add", "-A");
              await git(cwd, "commit", "-m", `${first}${second} ${mode.toString(8)}`);
              return git(cwd, "rev-parse", "HEAD");
            };
            await put(repo, "A", "A", before);
            const record = await create();
            if (what === "deleted it") {
              await git(record.path, "rm", "--quiet", "long.txt");
              await git(record.path, "commit", "-m", "delete");
            } else await put(record.path, "B", "A", after);
            const edit = await git(record.path, "rev-parse", "HEAD");
            const tip = await put(record.path, "B", "D", before);
            await moveMain();
            if (how.startsWith("picked")) await git(repo, "cherry-pick", edit, tip);
            else {
              await git(repo, "merge", "--squash", record.branch);
              await git(repo, "commit", "-m", "all of it");
            }
            await commitFile(repo, "more.txt", "more\n");
            expect(await status(record)).toMatchObject({ merged: true });
            if (what === "deleted it") {
              await git(repo, "rm", "--quiet", "long.txt");
              await git(repo, "commit", "-m", "delete again");
            } else await put(repo, "B", "D", after);
            await survivesCleanup(record, tip);
          },
        );

        /** 第 3、4 行紧挨着，是一处改动。第 30 行也有个 B，光看有没有这一行看不出来 */
        const pair = (third: string, fourth: string, tenth = "") =>
          text({ 3: third, 4: fourth, ...(tenth ? { 10: tenth } : {}), 30: "B" });

        it.each([
          ["part of an edit the branch took back", "B", "A"],
          ["part of it, after main renamed the file", "B", "A"],
          ["part of it, after main split the file up", "B", "A"],
        ])(
          "sees whether main picked %s, when the line is still there further down (rd-codex #5297)",
          async (how, third, fourth) => {
            await commitFile(repo, "long.txt", pair("A", "A"));
            const record = await create();
            await commitFile(record.path, "long.txt", pair("B", "C"), "edit");
            const tip = await commitFile(record.path, "long.txt", pair("A", "A", "D"), "undo, D");
            await moveMain();
            await git(repo, "merge", "--squash", record.branch);
            await git(repo, "commit", "-m", "all of it");
            expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
            let name = "long.txt";
            if (how.includes("renamed")) await git(repo, "mv", name, (name = "moved.txt"));
            if (how.includes("split")) {
              await commitFile(
                repo,
                (name = "half.txt"),
                pair("A", "A", "D").split("\n", 12).join("\n"),
              );
              await git(repo, "rm", "--quiet", "long.txt");
            }
            await git(repo, "commit", "--allow-empty", "-m", "main moved it");
            const now = readFileSync(path.join(repo, name), "utf8").split("\n");
            now.splice(3, 2, third, fourth);
            await commitFile(repo, name, now.join("\n"), "picked");
            await survivesCleanup(record, tip);
          },
        );

        it.each(["text", "a binary file", "a symlink"])(
          "looks at a file one side had changed and the other had deleted (%s) (rd-codex #5352)",
          async (kind) => {
            const put = async (cwd: string, value: string, message: string) => {
              const file = path.join(cwd, "x.txt");
              rmSync(file, { force: true });
              if (kind === "a symlink") symlinkSync(value, file);
              else writeFileSync(file, kind === "text" ? `${value}\n` : `\0${value}`);
              await git(cwd, "add", "-A");
              await git(cwd, "commit", "-m", message);
            };
            const remove = async (cwd: string, message: string) => {
              await git(cwd, "rm", "--quiet", "x.txt");
              await git(cwd, "commit", "-m", message);
            };
            await put(repo, "A", "start");
            const side = await manualWorktree("side", "-b", "side");
            await remove(side, "delete");
            await put(repo, "X", "main X");
            const record = await create();
            const added = await commitFile(record.path, "y.txt", "y\n");
            // 两边都撞上「改了和删了」，都留下 X
            for (const cwd of [repo, record.path]) {
              const merged = await worktreeGit(cwd, ["merge", "--no-ff", "--no-edit", "side"]);
              expect(merged.code).not.toBe(0);
              await git(cwd, "add", "x.txt");
              await git(cwd, "commit", "-m", `${cwd === repo ? "main" : "branch"} keeps X`);
            }
            const fork = await git(repo, "rev-parse", "HEAD");
            await remove(repo, "main deletes it");
            await git(repo, "cherry-pick", added);
            await git(record.path, "merge", "--no-ff", "--no-edit", fork);
            await drop("side");
            const tip = await git(record.path, "rev-parse", "HEAD");
            await survivesCleanup(record, tip);
            expect((await manager.discardPreview(repo, record.path)).commits).not.toEqual([]);
            // 主分支又放回来了，就什么都不丢
            await put(repo, "X", "main puts it back");
            expect(await status(record)).toMatchObject({ merged: true });
          },
        );

        it.each([
          ["three branches at once", "two common ancestors"],
          ["three branches at once", "one common ancestor"],
          ["two branches", "two common ancestors"],
          ["two branches", "one common ancestor"],
        ])(
          "notices main has an edit a line took back, after both sides merged %s with %s (rd-codex #5352)",
          async (how, ancestors) => {
            await lines(repo, "A", "A", "start");
            const side = await manualWorktree("side", "-b", "side");
            const left = await commitFile(repo, "left.txt", "L\n");
            const right = await commitFile(side, "right.txt", "R\n");
            await git(repo, "merge", "--no-ff", "--no-edit", right);
            if (ancestors.startsWith("two")) await git(side, "merge", "--no-ff", "--no-edit", left);
            else await git(side, "merge", "--ff-only", "main");
            await lines(repo, "A", "X", "main X");
            const record = await create();
            const other = await manualWorktree("other", "-b", "other");
            const added = await commitFile(record.path, "y.txt", "y\n");
            await commitFile(other, "z.txt", "z\n");
            const edit = await lines(side, "B", "A", "side B");
            await lines(side, "A", "X", "side X");
            await commitFile(side, "w.txt", "w\n");
            expect(
              (await git(repo, "merge-base", "--all", "main", "side")).split("\n").length,
            ).toBe(ancestors.startsWith("two") ? 2 : 1);
            const from = how.startsWith("three") ? ["side", "other"] : ["side"];
            await git(repo, "merge", "--no-ff", "--no-edit", ...from);
            const fork = await git(repo, "rev-parse", "HEAD");
            await git(repo, "cherry-pick", edit, added);
            expect(state()).toEqual(["B", "X"]);
            await git(record.path, "merge", "--no-ff", "--no-edit", ...from);
            await git(record.path, "merge", "--no-ff", "--no-edit", fork);
            await drop("side", "other");
            await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          },
        );

        it("does not let one edit on main stand for two the branch made (rd-codex #5352)", async () => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          const helper = await manualWorktree("helper", "-b", "helper");
          const side = await manualWorktree("side", "-b", "side");
          await lines(helper, "C", "A", "helper C");
          await lines(side, "B", "A", "side B");
          for (const cwd of [record.path, repo]) {
            await git(cwd, "merge", "--no-commit", "--no-ff", "helper");
            await lines(cwd, "B", "A", `${cwd === repo ? "main" : "branch"} merges helper by hand`);
          }
          await git(record.path, "merge", "--no-ff", "--no-edit", "side");
          const tip = await commitFile(record.path, "y.txt", "y\n");
          await drop("helper", "side");
          await git(repo, "cherry-pick", tip);
          // 最后的样子现在就在主分支上，删了什么都不丢
          expect(await status(record)).toMatchObject({ merged: true });
          await commitFile(repo, "y.txt", "main\n");
          await survivesCleanup(record, tip);
        });

        it.each(["squashed the branch", "picked every commit"])(
          "notices main deleted a file the branch had deleted, put back and renamed (main %s) (rd-codex #5352)",
          async (how) => {
            await commitFile(repo, "x.txt", text());
            const record = await create();
            const picked: string[] = [];
            const did = async (...args: string[]) => {
              await git(record.path, ...args);
              await git(record.path, "commit", "-m", args[0]!);
              picked.push(await git(record.path, "rev-parse", "HEAD"));
            };
            await did("rm", "--quiet", "x.txt");
            picked.push(await commitFile(record.path, "x.txt", text({ 3: "B" }), "put back"));
            await did("mv", "x.txt", "y.txt");
            await moveMain();
            if (how.startsWith("picked")) await git(repo, "cherry-pick", ...picked);
            else {
              await git(repo, "merge", "--squash", record.branch);
              await git(repo, "commit", "-m", "all of it");
            }
            expect(await status(record)).toMatchObject({ merged: true });
            await git(repo, "rm", "--quiet", "y.txt");
            await git(repo, "commit", "-m", "delete again");
            await survivesCleanup(record, picked.at(-1)!);
          },
        );

        it.skipIf(process.platform === "win32")(
          "does not let a copy stand for the permissions of the file it was made from (rd-codex #5352)",
          async () => {
            const put = async (cwd: string, first: string, second: string, mode: number) => {
              await lines(cwd, first, second, `${first}${second}`);
              chmodSync(path.join(cwd, "long.txt"), mode);
              await git(cwd, "commit", "-a", "--amend", "--no-edit");
              return git(cwd, "rev-parse", "HEAD");
            };
            await lines(repo, "A", "A", "start");
            const record = await create();
            const edit = await put(record.path, "B", "A", 0o755);
            await put(record.path, "B", "D", 0o644);
            copyFileSync(path.join(record.path, "long.txt"), path.join(record.path, "copy.txt"));
            chmodSync(path.join(record.path, "copy.txt"), 0o755);
            await git(record.path, "add", "-A");
            await git(record.path, "commit", "-m", "copy");
            const tip = await git(record.path, "rev-parse", "HEAD");
            await moveMain();
            await git(repo, "merge", "--squash", record.branch);
            await git(repo, "commit", "-m", "all of it");
            expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
            await git(repo, "cherry-pick", edit);
            expect(statSync(path.join(repo, "long.txt")).mode & 0o111).not.toBe(0);
            await survivesCleanup(record, tip);
          },
        );

        it("notices what the branch took back in a copy main changed a little and swapped in (rd-codex #5352)", async () => {
          await lines(repo, "A", "A", "start");
          const record = await create();
          await lines(record.path, "B", "A", "edit");
          const tip = await lines(record.path, "A", "D", "undo, D");
          await moveMain();
          await git(repo, "merge", "--squash", record.branch);
          await git(repo, "commit", "-m", "all of it");
          await commitFile(repo, "copy.txt", text({ 3: "A", 20: "main", 30: "D" }), "copy");
          expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          writeFileSync(path.join(repo, "long.txt"), "see copy.txt\n");
          await git(repo, "add", "-A");
          await commitFile(repo, "copy.txt", text({ 3: "B", 20: "main", 30: "D" }), "swap");
          await survivesCleanup(record, tip);
        });

        it.each(["squashed the branch", "picked every commit"])(
          "does not mind main's later work in files the branch only got by merging main (main %s) (rd-codex #5352)",
          async (how) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            const picked = [await commitFile(record.path, "y.txt", "y\n")];
            await lines(repo, "M", "A", "main");
            await commitFile(repo, "theirs.txt", "1\n");
            await git(record.path, "merge", "--no-edit", "main");
            picked.push(await commitFile(record.path, "z.txt", "z\n"));
            if (how.startsWith("picked")) await git(repo, "cherry-pick", ...picked);
            else {
              await git(repo, "merge", "--squash", record.branch);
              await git(repo, "commit", "-m", "all of it");
            }
            await lines(repo, "M", "N", "main goes on");
            await commitFile(repo, "theirs.txt", "2\n");
            expect(await status(record)).toMatchObject({ merged: true });
          },
        );

        it.each(["a new file", "a copy of the file"])(
          "does not mind when what the branch took back shows up in %s it never had, while its own file stays (rd-codex #5352)",
          async (what) => {
            await lines(repo, "A", "A", "start");
            const record = await create();
            await lines(record.path, "B", "A", "edit");
            await lines(record.path, "A", "D", "undo, D");
            await moveMain();
            await git(repo, "merge", "--squash", record.branch);
            await git(repo, "commit", "-m", "all of it");
            const content = what === "a new file" ? "B\n" : text({ 3: "B", 30: "D" });
            await commitFile(repo, "copy.txt", content);
            expect(state()).toEqual(["A", "D"]);
            expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          },
        );

        it.each(["never had", "had every step of"])(
          "looks for every commit of a branch on top of another one when main %s the work it took back (rd-codex #5352)",
          async (how) => {
            const below = await manualWorktree("below", "-b", "below");
            await commitFile(below, "below.txt", "1\n");
            const record = await create();
            await git(record.path, "reset", "--quiet", "--hard", "below");
            const made = await commitFile(record.path, "x.txt", "x\n");
            await git(record.path, "revert", "--no-edit", made);
            const tip = await git(record.path, "rev-parse", "HEAD");
            await moveMain();
            await git(repo, "merge", "--no-ff", "--no-edit", "below");
            if (how === "never had") await survivesCleanup(record, tip);
            else {
              await git(repo, "cherry-pick", made, tip);
              expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
            }
          },
        );

        it.each(["merged the side line as a whole", "replayed every commit in a row"])(
          "still recognizes a side line with a line of its own when main %s",
          async (how) => {
            await commitFile(repo, "long.txt", text({ 3: "A", 30: "A" }));
            const record = await create();
            const work = async (cwd: string, at: string, name: string) => {
              const helper = await manualWorktree(name, "-b", name);
              await git(helper, "reset", "--quiet", "--hard", at);
              const edits = [await line(helper, 3, "B", name), await line(helper, 3, "C", name)];
              await git(cwd, "merge", "--no-ff", "--no-edit", name);
              await drop(name);
              return [...edits, await line(cwd, 3, "B", `${name} again`)];
            };
            let picked: string[] = [];
            await sideOf(record, async (cwd) => {
              picked = await work(cwd, "side", "helper");
            });
            picked.push(await commitFile(record.path, "z.txt", "z\n"));
            const start = await moveMain();
            if (how.startsWith("merged")) {
              await mergeSide(start, (cwd) => work(cwd, "HEAD", "helper"));
              await git(repo, "cherry-pick", picked.at(-1)!);
            } else await git(repo, "cherry-pick", ...picked);
            expect(await status(record)).toMatchObject({ merged: true });
            await line(repo, 30, "D", "main");
            expect(state()).toEqual(["B", "D"]);
            await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          },
        );
      });
    });

    it("does not take the first edit of a merged side line for all of it", async () => {
      const record = await create();
      const side = await manualWorktree("side", "-b", "side");
      const [first] = await steps(side, "B", "C", "B");
      await git(record.path, "merge", "--no-ff", "--no-edit", "side");
      const tip = await git(record.path, "rev-parse", "HEAD");
      await git(repo, "worktree", "remove", side);
      await git(repo, "branch", "-D", "side");
      await moveMain();
      await git(repo, "cherry-pick", first!);
      await steps(repo, "first");
      await survivesCleanup(record, tip);
    });

    it.each([
      ["took it back", {}],
      ["took it back while editing something else", { 30: "D" }],
    ])("does not take a squash of the first half for all of it when main %s", async (_, later) => {
      await commitFile(repo, "long.txt", text());
      const record = await create();
      await commitFile(record.path, "long.txt", text({ 3: "B" }), "make it B");
      const half = await commitFile(record.path, "added.txt", "added\n");
      await commitFile(record.path, "long.txt", text({ 3: "C" }), "make it C");
      const tip = await commitFile(record.path, "long.txt", text({ 3: "B" }), "make it B again");
      await moveMain();
      await git(repo, "merge", "--squash", half);
      await git(repo, "commit", "-m", "the first half");
      await commitFile(repo, "long.txt", text(later), "take it back");
      await survivesCleanup(record, tip);
    });

    it("leaves it to the owner when main had touched the same file before", async () => {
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

    describe("lines that merged each other (rd-codex #5464)", () => {
      /** main 从 O 加了 a 再合进 below（加了 b）：和建在 below 上、又合过 a 的分支有两个共同祖先 */
      const crossed = async (record: ManagedWorktree) => {
        const below = await manualWorktree("below", "-b", "below");
        await commitFile(below, "b.txt", "b\n");
        const other = await commitFile(repo, "a.txt", "a\n");
        await git(repo, "merge", "--no-ff", "--no-edit", "below");
        await git(record.path, "reset", "--quiet", "--hard", "below");
        return () => git(record.path, "merge", "--no-ff", "--no-edit", other);
      };
      const bases = async (record: ManagedWorktree) =>
        (await git(repo, "merge-base", "--all", "main", record.branch)).split("\n");
      /** 加上又撤回 */
      const thereAndBack = async (record: ManagedWorktree) => {
        const made = await commitFile(record.path, "x.txt", "x\n");
        await git(record.path, "revert", "--no-edit", made);
        return [made, await git(record.path, "rev-parse", "HEAD")];
      };

      it.each(
        [
          "before merging the other line",
          "after merging the other line",
          "on another merge",
        ].flatMap((when) =>
          (["never had", "had every step of"] as const).map((how) => [how, when] as const),
        ),
      )("asks the owner when main %s what the branch took back %s", async (how, when) => {
        const record = await create();
        const merge = await crossed(record);
        let own: string[] = [];
        if (when.startsWith("before")) own = await thereAndBack(record);
        await merge();
        if (when.startsWith("on")) {
          // 从那个合并上另开的任务，自己只有这两个提交
          await git(repo, "branch", "crossed", record.branch);
          await commitFile(repo, "later.txt", "later\n");
        }
        if (!own.length) own = await thereAndBack(record);
        expect(await bases(record)).toHaveLength(2);
        const tip = await git(record.path, "rev-parse", "HEAD");
        if (how === "never had") {
          await survivesCleanup(record, tip);
          expect(await manager.discardPreview(repo, record.path)).toMatchObject({
            commits: own.map((hash) => ({ hash })).reverse(),
          });
          return;
        }
        await git(repo, "cherry-pick", ...own);
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
      });

      it.each(["managed", "manual"])(
        "does not claim to have found a change that was undone (#5586, %s)",
        async (kind) => {
          const record = await create();
          const merge = await crossed(record);
          const own = await thereAndBack(record);
          await merge();
          const other = await manualWorktree("other", "-b", "other");
          await git(other, "reset", "--quiet", "--hard", record.branch);
          database.updateRoom("general", { workspace: repo });
          const preview =
            kind === "managed"
              ? await manager.discardPreview(repo, record.path)
              : await manager.manualPreview(
                  {
                    roomId: "general",
                    roomCreatedAt: database.getRoom("general")!.createdAt,
                    workspace: repo,
                  },
                  other,
                );
          expect(preview.commits.map(({ hash }) => hash)).toEqual(own.reverse());
          expect(preview.unmatched).toBeUndefined();
          const schema =
            kind === "managed" ? worktreeDiscardPreviewSchema : manualWorktreePreviewSchema;
          expect(schema.parse(preview)).toHaveProperty("noNetChanges", "main");
        },
      );

      it.each(
        ["managed", "manual"].flatMap((kind) =>
          ["main", "origin/main"].flatMap((ahead) =>
            [false, true].map((extra) => [kind, ahead, extra] as const),
          ),
        ),
      )(
        "reviews %s changes against %s alone (extra file %s, #5645)",
        async (kind, ahead, extra) => {
          const base = await git(repo, "rev-parse", "HEAD");
          const record = await create();
          const merge = await crossed(record);
          const own = await thereAndBack(record);
          await merge();
          if (extra) own.push(await commitFile(record.path, "y.txt", "y\n"));
          await git(
            repo,
            "update-ref",
            "refs/remotes/origin/main",
            ahead === "main" ? base : "main",
          );
          if (ahead !== "main") await git(repo, "reset", "--quiet", "--hard", base);
          const other = await manualWorktree("other", "-b", "other");
          await git(other, "reset", "--quiet", "--hard", record.branch);
          const preview =
            kind === "managed"
              ? await manager.discardPreview(repo, record.path)
              : await manager.manualPreview(repo, other);
          expect(preview.commits.map(({ hash }) => hash)).toEqual(own.reverse());
          if (extra) {
            expect(preview.noNetChanges).toBeUndefined();
            expect(preview.unmatched).toMatchObject({
              target: ahead,
              total: 1,
              files: [{ path: "y.txt" }],
            });
          } else {
            expect(preview.unmatched).toBeUndefined();
            expect(preview.noNetChanges).toBe(ahead);
          }
        },
      );

      it.each(["nothing of its own", "work main squashed"])(
        "asks the owner about a branch with %s, because nobody can tell what it changed",
        async (what) => {
          const record = await create();
          await (
            await crossed(record)
          )();
          if (what.startsWith("work")) {
            await commitFile(record.path, "x.txt", "1\n");
            await commitFile(record.path, "x.txt", "2\n");
            await commitFile(repo, "x.txt", "2\n");
          }
          expect(await bases(record)).toHaveLength(2);
          expect(await git(repo, "diff", "--stat", "main", record.branch)).toBe("");
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
          const preview = await manager.discardPreview(repo, record.path);
          expect(preview.commits.length > 0 || preview.unproven).toBe(true);
        },
      );

      it.each(["the main line", "a line main merged"])(
        "asks the owner about empty commits on top of %s alike",
        async (where) => {
          const record = await create();
          if (where !== "the main line") await crossed(record);
          await git(record.path, "commit", "--allow-empty", "-m", "a note");
          expect(await bases(record)).toHaveLength(1);
          await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        },
      );

      it("does not trust history that was shortened and restored inside one check", async () => {
        const record = await create();
        const merge = await crossed(record);
        const [, reverted] = await thereAndBack(record);
        await merge();
        expect(await bases(record)).toHaveLength(2);
        const boundary = path.join(repo, ".git", "shallow");
        const history = internals<{
          history: { judge: (...args: unknown[]) => Promise<unknown> };
        }>().history;
        const judge = history.judge.bind(history);
        const changed = vi.spyOn(history, "judge").mockImplementationOnce(async (...args) => {
          writeFileSync(boundary, reverted + "\n");
          try {
            expect(await bases(record)).toHaveLength(1);
            return await judge(...args);
          } finally {
            rmSync(boundary);
          }
        });
        expect(await status(record)).toMatchObject({ merged: false });
        expect(changed).toHaveBeenCalled();
        expect(await bases(record)).toHaveLength(2);
        await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
      });

      it("recognizes a pure merge with one common base and no separate edits", async () => {
        const record = await create();
        const side = await manualWorktree("side", "-b", "side");
        const base = await commitFile(side, "a.txt", "a\n");
        await moveMain();
        for (const at of [repo, record.path])
          await git(at, "merge", "--no-ff", "--no-edit", "side");
        expect(await bases(record)).toEqual([base]);
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
      });

      it("asks the owner when the branch ends up just like main was before the line they share", async () => {
        const record = await create();
        const below = await manualWorktree("below", "-b", "below");
        const made = await commitFile(below, "a.txt", "a\n");
        await git(repo, "merge", "--no-ff", "--no-edit", "below");
        // 两边各自撤掉了 below 加的东西，分支还做过又撤掉了 x，main 从来没有过
        await git(repo, "revert", "--no-edit", made);
        await commitFile(repo, "later.txt", "later\n");
        await git(record.path, "reset", "--quiet", "--hard", "below");
        const [added] = await thereAndBack(record);
        await git(record.path, "rm", "--quiet", "a.txt");
        await git(record.path, "commit", "-m", "not needed");
        expect(await bases(record)).toEqual([made]);
        await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        const { commits } = await manager.discardPreview(repo, record.path);
        expect(commits.map((commit) => commit.hash)).toContain(added);
      });

      it.each(["merged", "squashed"])(
        "still recognizes a branch that merged main halfway, %s",
        async (how) => {
          const record = await create();
          await commitFile(record.path, "x.txt", "1\n");
          await moveMain();
          await git(record.path, "merge", "--no-edit", "main");
          await commitFile(record.path, "x.txt", "2\n");
          if (how === "merged") await git(repo, "merge", "--no-ff", "--no-edit", record.branch);
          else {
            await git(repo, "merge", "--squash", record.branch);
            await git(repo, "commit", "-m", "all of it");
          }
          expect(await status(record)).toMatchObject({
            merged: true,
            mergeMethod: how === "merged" ? "ancestor" : "squash",
          });
        },
      );
    });

    describe("a clone without all of the history (rd-codex #5464)", () => {
      /** 只取了最近几个提交的仓库。branch 是在完整的仓库里做好的那条线 */
      const shallow = async (branch: string, depth: number, taskBranch?: string) => {
        const full = repo;
        repo = path.join(root, "shallow");
        await git(
          root,
          "clone",
          "--quiet",
          `--depth=${depth}`,
          "--no-single-branch",
          `file://${full}`,
          repo,
        );
        for (const [key, value] of [
          ["user.email", "test@example.invalid"],
          ["user.name", "Test"],
        ])
          await git(repo, "config", key!, value!);
        const record = await create("feature", taskBranch);
        await git(record.path, "reset", "--quiet", "--hard", `origin/${branch}`);
        return record;
      };
      it
        .skipIf(process.platform === "win32")
        .each(
          ["agent", "manual", "automatic"].flatMap((kind) =>
            [
              "tracked",
              "ignored",
              "private",
              "via work",
              "via private",
              "parent",
              "external",
              "direct external",
            ].map((where) => [kind, where] as const),
          ),
        )("protects the shallow boundary during %s removal (%s, #5645)", async (kind, where) => {
        await moveMain();
        const record = await shallow("main", 1);
        const directory =
          kind === "manual" ? await manualWorktree("other", "-b", "other") : record.path;
        const branch = kind === "manual" ? "other" : record.branch;
        const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
        const boundary = path.join(repo, ".git", "shallow");
        const outside = path.join(root, "boundary");
        const relay = path.join(root, "relay");
        const own = path.join(directory, "boundary");
        const ignored = path.join(directory, "dist/boundary");
        const registration = path.join(gitDir, "boundary");
        ignore("dist/");
        mkdirSync(path.dirname(ignored));
        copyFileSync(boundary, outside);
        copyFileSync(boundary, own);
        if (where === "ignored") copyFileSync(boundary, ignored);
        if (where === "private") copyFileSync(boundary, registration);
        if (where === "via work") symlinkSync(outside, ignored);
        if (where === "via private") symlinkSync(outside, registration);
        await git(directory, "add", "boundary");
        await git(directory, "commit", "-m", "keep boundary");
        const tip = await git(directory, "rev-parse", "HEAD");
        await git(repo, "merge", "--ff-only", branch);
        rmSync(boundary);
        if (where === "direct external") symlinkSync(outside, boundary);
        else {
          symlinkSync(path.relative(path.dirname(boundary), relay), boundary);
          symlinkSync(outside, relay);
        }
        const list = async () =>
          kind === "manual"
            ? (await manager.manual(repo)).find((item) => item.path === directory)!
            : status(record);
        const preview = () =>
          kind === "manual"
            ? manager.manualPreview(repo, directory)
            : manager.discardPreview(repo, directory);
        const remove = async (confirmation: string) => {
          if (kind === "manual") return removeManual(directory, confirmation);
          if (kind === "automatic") {
            manager.setAutoCleanup("general", true);
            return manager.scan();
          }
          return manager.remove(repo, { path: directory, expectedCommit: tip });
        };
        internals<{ options: { statusCacheMs: number } }>().options.statusCacheMs = 60_000;
        expect((await list()).removable).toBe(true);
        const old = await preview();
        if (!where.endsWith("external")) {
          rmSync(relay);
          const routes: Record<string, string> = {
            tracked: own,
            ignored,
            private: registration,
            "via work": ignored,
            "via private": registration,
            parent: directory + "/../" + path.relative(path.dirname(directory), outside),
          };
          symlinkSync(routes[where]!, relay);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
          expect(await list()).toMatchObject({
            removable: false,
            error: expect.stringContaining("浅克隆"),
            errorText: { key: "error.worktree.shallowBoundary", params: { path: directory } },
          });
          await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          if (kind !== "manual")
            await expect(manager.leftoversPreview(repo, directory)).rejects.toMatchObject({
              code: "WORKTREE_UNSAFE",
            });
          if (kind === "automatic") await remove(old.confirmation);
          else
            await expect(remove(old.confirmation)).rejects.toMatchObject({
              code: "WORKTREE_UNSAFE",
            });
          expect(existsSync(path.join(directory, ".git"))).toBe(true);
          expect(existsSync(path.join(gitDir, "HEAD"))).toBe(true);
          expect(readFileSync(own)).toEqual(readFileSync(outside));
          expect(await git(repo, "rev-parse", branch)).toBe(tip);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
          rmSync(relay);
          symlinkSync(outside, relay);
          expect((await list()).removable).toBe(true);
        }
        await remove((await preview()).confirmation);
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(gitDir)).toBe(false);
        expect(await branchExists(branch)).toBe(false);
        expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
      });

      it.skipIf(process.platform === "win32")(
        "keeps the last registration if Git needs its parent to reach shallow (#5645)",
        async () => {
          await moveMain();
          const record = await shallow("main", 1);
          const tip = await commitFile(record.path, "task.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const other = await manualWorktree("other", "-b", "other");
          const file = path.join(repo, ".git", "shallow");
          const outside = path.join(repo, ".git", "boundary");
          renameSync(file, outside);
          symlinkSync("worktrees/../boundary", file);
          internals<{ options: { statusCacheMs: number } }>().options.statusCacheMs = 60_000;
          expect((await status(record)).removable).toBe(true);
          const { confirmation } = await manager.manualPreview(repo, other);
          expect(await removeManual(other, confirmation)).toMatchObject({ branchDeleted: true });
          expect((await status(record)).removable).toBe(false);
          await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(path.join(record.path, "task.txt"))).toBe(true);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
          rmSync(file);
          symlinkSync("boundary", file);
          expect(await manager.remove(repo, { path: record.path })).toMatchObject({
            branchDeleted: true,
          });
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
        },
      );

      it
        .skipIf(process.platform === "win32")
        .each(
          ["agent", "manual", "automatic", "discard"].flatMap((kind) =>
            [
              ...(kind === "discard" ? [] : ["ref"]),
              "refs",
              "logs",
              "refs sibling",
              "logs sibling",
              "direct",
              "entry",
              "both",
              ...(kind === "agent" || kind === "discard" ? ["retry"] : []),
              ...(kind === "manual" ? ["refs upper", "logs upper", "logs packed"] : []),
            ].map((via) => [kind, via] as const),
          ),
        )("keeps shallow history after %s branch removal via %s (#5660)", async (kind, via) => {
        await moveMain();
        const record = await shallow("main", 1);
        const branch = kind === "manual" ? "fix/nested/other" : record.branch;
        const directory =
          kind === "manual" ? await manualWorktree("other", "-b", branch) : record.path;
        const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
        const tip = await commitFile(directory, "done", "done\n");
        if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
        if (via === "logs packed") await git(repo, "pack-refs", "--all");
        const sibling = path.posix.dirname(branch) + "/second";
        if (via.endsWith("sibling")) await git(repo, "branch", sibling);
        const shallowFile = path.join(repo, ".git/shallow");
        renameSync(shallowFile, path.join(repo, ".git/edge"));
        const parent =
          (via.startsWith("logs") ? "logs/" : "") +
          "refs/heads/" +
          (via.endsWith("upper") ? "fix" : path.posix.dirname(branch));
        const route =
          via === "ref"
            ? "refs/heads/" + branch
            : via === "direct" || via === "entry"
              ? "edge"
              : parent + "/..".repeat(parent.split("/").length) + "/edge";
        symlinkSync(route, shallowFile);
        // 主工作区入口和 shallow 路径可以同时依赖同一个分支父目录。
        const entry = via === "entry" || via === "both" || via === "retry";
        if (entry) {
          const folder = path.join(repo, ".git", parent);
          await git(repo, "config", "extensions.worktreeConfig", "true");
          await git(
            repo,
            "config",
            "--worktree",
            "core.worktree",
            folder + "/" + path.relative(folder, repo),
          );
        }
        // 托管清理放锁重试时若仅剩入口保护，仍须把首轮查明的浅克隆原因报给房主。
        const original = mergeHistory.shallowUsesBranch;
        const check =
          via === "retry"
            ? vi
                .spyOn(mergeHistory, "shallowUsesBranch")
                .mockImplementationOnce(original)
                .mockReturnValue(false)
            : undefined;
        const before = await git(repo, "rev-list", "--count", "HEAD");
        const edge = readFileSync(shallowFile, "utf8");
        const result = await removeBy(kind, directory, tip);
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(gitDir)).toBe(false);
        expect(await git(repo, "rev-list", "--count", "HEAD")).toBe(before);
        expect(readFileSync(shallowFile, "utf8")).toBe(edge);
        if (entry) expect(await git(repo, "status", "--porcelain")).toBe("");
        if (check) expect(check).toHaveBeenCalledTimes(2);
        const keep = via !== "direct" && !via.endsWith("sibling");
        expect(await branchExists(branch)).toBe(keep);
        if (keep) expect(await git(repo, "rev-parse", branch)).toBe(tip);
        if (via.endsWith("sibling")) expect(await branchExists(sibling)).toBe(true);
        if (kind !== "automatic")
          expect(result).toMatchObject({
            removed: true,
            branchDeleted: !keep,
            ...(keep
              ? {
                  branchError: expect.stringContaining(via === "entry" ? branch : "浅克隆"),
                  branchErrorText: {
                    key:
                      via === "entry"
                        ? "error.worktree.branchRetained"
                        : "error.worktree.branchShallowBoundary",
                    params: { branch },
                  },
                }
              : {}),
          });
      });

      it.skipIf(process.platform === "win32").each(["refs", "logs"])(
        "rechecks %s when the last sibling disappears after prepare (#5660)",
        async (where) => {
          await moveMain();
          const record = await shallow("main", 1);
          const tip = await commitFile(record.path, "done", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          await git(repo, "branch", "feat/second");
          const common = path.join(repo, ".git");
          const shallowFile = path.join(common, "shallow");
          renameSync(shallowFile, path.join(common, "edge"));
          const parent = (where === "logs" ? "logs/" : "") + "refs/heads/feat";
          symlinkSync(parent + "/..".repeat(parent.split("/").length) + "/edge", shallowFile);
          const lock = path.join(common, "refs/heads", record.branch + ".lock");
          let moved = false;
          const read = userFsPromises.readdir;
          vi.spyOn(userFsPromises, "readdir").mockImplementation((async (dir, options) => {
            if (!moved && !existsSync(record.path) && existsSync(lock)) {
              renameSync(path.join(common, parent, "second"), path.join(root, "second"));
              moved = true;
            }
            return Reflect.apply(read, userFsPromises, [dir, options]);
          }) as typeof read);
          const result = await removeBy("agent", record.path, tip);
          expect(moved).toBe(true);
          expect(existsSync(lock)).toBe(false);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("2");
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
          expect(result).toMatchObject({
            removed: true,
            branchDeleted: false,
            branchError: expect.stringContaining("浅克隆"),
          });
        },
      );

      it
        .skipIf(process.platform === "win32")
        .each(
          ["manual", "agent", "discard", "automatic"].flatMap((kind) =>
            ["shallow", "entry"].flatMap((via) =>
              ["late", "stable", ...(kind === "manual" ? ["rev-parse"] : [])].map(
                (when) => [kind, via, when] as const,
              ),
            ),
          ),
        )("protects %s via %s until commit (%s sibling log, #5804)", async (kind, via, when) => {
        await moveMain();
        const branch = "fix/topic";
        const record = await shallow("main", 1, kind === "manual" ? undefined : branch);
        const directory =
          kind === "manual" ? await manualWorktree("other", "-b", branch) : record.path;
        const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
        const tip = await commitFile(directory, "done", "done\n");
        if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
        await git(repo, "branch", "fix/second");
        const common = path.join(repo, ".git");
        const logs = path.join(common, "logs/refs/heads/fix");
        if (via === "shallow") {
          const file = path.join(common, "shallow");
          renameSync(file, path.join(common, "edge"));
          symlinkSync("logs/refs/heads/fix/../../../../edge", file);
        } else {
          await git(repo, "config", "extensions.worktreeConfig", "true");
          await git(
            repo,
            "config",
            "--worktree",
            "core.worktree",
            logs + "/" + path.relative(logs, repo),
          );
        }
        const history = await git(repo, "rev-list", "HEAD");
        const list = async () =>
          (await git(repo, "worktree", "list", "--porcelain", "-z")).split("\0\0");
        const before = await list();
        const lock = path.join(common, "refs/heads", branch + ".lock");
        const keep = when !== "stable";
        const move = () => renameSync(path.join(logs, "second"), path.join(root, "second"));
        const original = mergeHistory.shallowUsesBranch;
        let prepared = false;
        vi.spyOn(mergeHistory, "shallowUsesBranch").mockImplementation((dir, ref) => {
          const needed = original(dir, ref);
          // 旧版在 prepare 后查完两条路径，再等异步函数返回。这时移走最后一份同级日志。
          if (!prepared && existsSync(lock) && !existsSync(directory)) {
            prepared = true;
            if (when === "late") queueMicrotask(move);
            // 手工删除还得等最后一次提交号查询。单独覆盖查询刚返回的时刻。
            if (when === "rev-parse") {
              const spy = vi.spyOn(slowOps, "record").mockImplementation((event) => {
                if (event.name === "git rev-parse" && event.repo === repo && existsSync(lock)) {
                  spy.mockRestore();
                  move();
                }
                return false;
              });
            }
          }
          return needed;
        });
        const result = await removeBy(kind, directory, tip);
        expect(prepared).toBe(true);
        expect(existsSync(path.join(root, "second"))).toBe(keep);
        expect(existsSync(lock)).toBe(false);
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(gitDir)).toBe(false);
        const revisions = await worktreeGit(repo, ["rev-list", "HEAD"]);
        const state = await worktreeGit(repo, ["status", "--porcelain"]);
        expect({
          ref: existsSync(path.join(common, "refs/heads", branch)),
          status: state.code,
          history: revisions.code,
        }).toEqual({ ref: keep, status: 0, history: 0 });
        expect(revisions.stdout.trim()).toBe(history);
        expect(state.stdout).toBe("");
        expect(await list()).toEqual(
          before.filter((item) => !item.startsWith(`worktree ${directory}\0`)),
        );
        expect(await git(repo, "branch", "--list", "--format=%(objectname)", branch)).toBe(
          keep ? tip : "",
        );
        expect(await git(repo, "rev-parse", "fix/second")).toBe(history.split("\n")[0]);
        if (kind !== "automatic") {
          const text = serverText(
            via === "shallow"
              ? "error.worktree.branchShallowBoundary"
              : "error.worktree.branchRetained",
            { branch },
          );
          expect(result).toMatchObject({
            removed: true,
            branchDeleted: !keep,
            ...(keep ? { branchError: zhText(text), branchErrorText: text } : {}),
          });
        }
      });

      it
        .skipIf(process.platform === "win32")
        .for([
          ...["agent", "manual", "automatic", "discard"].map((kind) => [kind, "leaf"] as const),
          ...["upper", "linked logs", "sibling", "direct"].map((via) => ["manual", via] as const),
        ])("checks the actual %s reflog entry (%s, #5688)", async ([kind, via], context) => {
        writeFileSync(path.join(root, "straße"), "");
        if (!existsSync(path.join(root, "STRAẞE"))) return context.skip();
        await moveMain();
        const branch = via === "upper" ? "fix/straße/task" : "fix/straße";
        const record = await shallow("main", 1, kind === "manual" ? undefined : branch);
        const directory =
          kind === "manual" ? await manualWorktree("other", "-b", branch) : record.path;
        const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
        const tip = await commitFile(directory, "done", "done\n");
        if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
        if (via === "sibling") await git(repo, "branch", "fix/second");
        const common = path.join(repo, ".git");
        const logs = path.join(common, "logs");
        const parent = path.join(logs, "refs/heads/fix");
        const original = path.join(parent, "straße");
        const renamed = path.join(parent, "STRAẞE");
        const info = statSync(original, { bigint: true });
        renameSync(original, renamed);
        expect(readdirSync(parent)).toContain("STRAẞE");
        expect(statSync(original, { bigint: true })).toMatchObject({
          dev: info.dev,
          ino: info.ino,
        });
        const boundary = path.join(common, "shallow");
        renameSync(boundary, path.join(common, "edge"));
        symlinkSync(via === "direct" ? "edge" : "logs/refs/heads/fix/../../../../edge", boundary);
        const before = await git(repo, "rev-list", "--count", "HEAD");
        if (via === "linked logs") {
          // 先取得可用的确认，再只把 logs 换成软链。手工清理在核对引用目录时就要停。
          const preview = await manager.manualPreview(repo, directory);
          expect(preview).toMatchObject({ branch, headCommit: tip });
          const edge = readFileSync(boundary);
          const log = readFileSync(renamed);
          const { dev, ino } = statSync(logs, { bigint: true });
          const actualLogs = path.join(common, "actual-logs");
          renameSync(logs, actualLogs);
          symlinkSync("actual-logs", logs, "dir");
          await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
            code: "WORKTREE_IDENTITY",
            text: { key: "error.worktree.identity", params: { path: directory } },
          });
          await expect(removeManual(directory, preview.confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
            text: { key: "error.worktree.manualChanged", params: { path: directory } },
          });
          expect(readFileSync(path.join(directory, "done"), "utf8")).toBe("done\n");
          expect(await git(directory, "rev-parse", "--absolute-git-dir")).toBe(gitDir);
          expect(existsSync(path.join(gitDir, "index"))).toBe(true);
          expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
          expect(await git(directory, "status", "--porcelain")).toBe("");
          expect(realpathSync.native(logs)).toBe(actualLogs);
          expect(statSync(logs, { bigint: true })).toMatchObject({ dev, ino });
          expect(readdirSync(parent)).toContain("STRAẞE");
          expect(statSync(renamed, { bigint: true })).toMatchObject({
            dev: info.dev,
            ino: info.ino,
          });
          expect(readFileSync(renamed)).toEqual(log);
          expect(readFileSync(boundary)).toEqual(edge);
          expect(await git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe(before);
          expect(await git(repo, "rev-parse", branch)).toBe(tip);
          return;
        }
        const result = await removeBy(kind, directory, tip);
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(gitDir)).toBe(false);
        expect(await git(repo, "rev-list", "--count", "HEAD")).toBe(before);
        const keep = via !== "sibling" && via !== "direct";
        expect(await branchExists(branch)).toBe(keep);
        if (keep) expect(await git(repo, "rev-parse", branch)).toBe(tip);
        if (via === "sibling") expect(await branchExists("fix/second")).toBe(true);
        if (kind !== "automatic")
          expect(result).toMatchObject({
            removed: true,
            branchDeleted: !keep,
            ...(keep ? { branchError: expect.stringContaining("浅克隆") } : {}),
          });
      });

      it
        .skipIf(process.platform === "win32")
        .for(["external", "same parent", "same entry", "alias of other", "alias of ref"])(
        "distinguishes an independent hard link to a loose ref (%s, #5688)",
        async (where, context) => {
          await moveMain();
          const record = await shallow("main", 1);
          const tip = await git(record.path, "rev-parse", "HEAD");
          const ref = path.join(repo, ".git/refs/heads", record.branch);
          const other = path.join(where === "external" ? root : path.dirname(ref), "other");
          linkSync(ref, other);
          const boundary = path.join(repo, ".git/shallow");
          renameSync(boundary, path.join(root, "old-boundary"));
          const keep = where === "same entry" || where === "alias of ref";
          const entry = keep ? ref : other;
          const route = where.startsWith("alias")
            ? path.join(path.dirname(entry), path.basename(entry).toUpperCase())
            : entry;
          if (!existsSync(route)) return context.skip();
          symlinkSync(route, boundary);
          const before = await git(repo, "rev-list", "--count", "HEAD");
          const result = await removeBy("agent", record.path, tip);
          expect(existsSync(record.path)).toBe(false);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe(before);
          expect(readFileSync(other, "utf8")).toBe(tip + "\n");
          expect(await branchExists(record.branch)).toBe(keep);
          expect(result).toMatchObject({ removed: true, branchDeleted: !keep });
        },
      );

      it.skipIf(process.platform === "win32")(
        "recognizes a managed private directory with trailing whitespace (#5688)",
        async () => {
          const record = await create();
          const own = await git(record.path, "rev-parse", "--absolute-git-dir");
          const moved = own + "\u00a0";
          renameSync(own, moved);
          writeFileSync(path.join(record.path, ".git"), `gitdir: ${moved}\n`);
          const peer = await manualWorktree(path.basename(own), "-b", "peer");
          expect(await git(peer, "rev-parse", "--absolute-git-dir")).toBe(own);
          expect(await status(record)).toMatchObject({ removable: true });
          expect(await removeBy("agent", record.path, record.baseCommit)).toMatchObject({
            removed: true,
            branchDeleted: true,
          });
          expect(existsSync(moved)).toBe(false);
          expect(existsSync(path.join(own, "index"))).toBe(true);
          expect(await git(peer, "rev-parse", "HEAD")).toBe(record.baseCommit);
        },
      );

      describe("moved manual checkouts with similar private directory names (#5688)", () => {
        const moved = async (space: string) => {
          const peer = await manualWorktree("job", "-b", "peer");
          const old = await manualWorktree("job" + space, "-b", "moving");
          const directory = path.join(root, "moved");
          await git(repo, "worktree", "move", old, directory);
          // 工作树改名后，私有登记仍用旧名。不能用会 trim 的 git() 读路径。
          const registration = async (cwd: string, name: string) => {
            const result = await worktreeGit(cwd, ["rev-parse", "--absolute-git-dir"]);
            expect(result.code).toBe(0);
            const actual = realpathSync(result.stdout.replace(/\r?\n$/, ""));
            expect(actual).toBe(realpathSync(path.join(repo, ".git", "worktrees", name)));
            return actual;
          };
          const own = await registration(directory, "job" + space);
          const other = await registration(peer, "job");
          expect(statSync(own).ino).not.toBe(statSync(other).ino);
          const preview = () => manager.manualPreview(repo, directory);
          const tip = await git(repo, "rev-parse", "moving");
          const verify = async (removed: boolean) => {
            expect(existsSync(directory)).toBe(!removed);
            expect(existsSync(own)).toBe(!removed);
            if (removed) expect(await branchExists("moving")).toBe(false);
            else {
              expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
              expect(existsSync(path.join(directory, ".git"))).toBe(true);
              expect(existsSync(path.join(own, "index"))).toBe(true);
              expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
              expect(await git(repo, "rev-parse", "moving")).toBe(tip);
            }
            expect(existsSync(path.join(other, "index"))).toBe(true);
            expect(await git(peer, "symbolic-ref", "--short", "HEAD")).toBe("peer");
            expect(await git(repo, "rev-parse", "peer")).toBe(tip);
          };
          return { directory, peer, own, other, preview, verify };
        };
        const cases = ["\u00a0", "\u3000"].flatMap((space) =>
          ["target", "peer"].map((which) => ({
            space,
            label: space === "\u00a0" ? "U+00A0" : "U+3000",
            which,
          })),
        );

        it.skipIf(process.platform === "win32").each(cases)(
          "reads the other Hive marker only from the actual registration ($which, $label)",
          async ({ space, which }) => {
            const { directory, own, other, preview, verify } = await moved(space);
            const old = await preview();
            writeFileSync(
              path.join(which === "target" ? own : other, "superhive-id"),
              randomUUID(),
            );
            const list = await manager.manual(repo);
            const marked = which === "target" ? true : undefined;
            expect(list.find((item) => item.path === directory)?.otherHive).toBe(marked);
            const next = await preview();
            expect(next.otherHive).toBe(marked);
            if (marked) {
              await expect(removeManual(directory, old.confirmation)).rejects.toThrow("有变化");
              await verify(false);
            } else expect(next.confirmation).toBe(old.confirmation);
          },
        );

        it.skipIf(process.platform === "win32")(
          "rejects the old confirmation after the private registration alone moves",
          async () => {
            const { directory, own, preview } = await moved("\u00a0");
            const old = await preview();
            const next = path.join(path.dirname(own), "job\u3000");
            renameSync(own, next);
            const gitfile = path.join(directory, ".git");
            const before = statSync(gitfile, { bigint: true });
            writeFileSync(gitfile, `gitdir: ${next}\n`);
            expect(statSync(gitfile, { bigint: true }).ino).toBe(before.ino);
            const tip = await git(directory, "rev-parse", "HEAD");
            await expect(removeManual(directory, old.confirmation)).rejects.toThrow("有变化");
            expect(existsSync(path.join(next, "index"))).toBe(true);
            expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
            expect(await git(repo, "rev-parse", "moving")).toBe(tip);
            await removeManual(directory, (await preview()).confirmation);
            expect(existsSync(next)).toBe(false);
            expect(await branchExists("moving")).toBe(false);
          },
        );

        it.skipIf(process.platform === "win32").each(cases)(
          "checks the shallow path through the $which registration ($label)",
          async ({ space, which }) => {
            await moveMain();
            await shallow("main", 1);
            const { directory, own, other, preview, verify } = await moved(space);
            const list = async () =>
              (await manager.manual(repo)).find((item) => item.path === directory);
            const boundary = path.join(repo, ".git", "shallow");
            const edge = path.join(root, "edge");
            const relay = path.join(which === "target" ? own : other, "relay");
            renameSync(boundary, edge);
            symlinkSync(edge, boundary);
            const old = await preview();
            symlinkSync(edge, relay);
            rmSync(boundary);
            symlinkSync(relay, boundary);
            expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("1");
            if (which === "target") {
              expect(await list()).toMatchObject({
                removable: false,
                errorText: { key: "error.worktree.shallowBoundary" },
              });
              await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
              await expect(removeManual(directory, old.confirmation)).rejects.toMatchObject({
                code: "WORKTREE_UNSAFE",
              });
              await verify(false);
              expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("1");
              rmSync(boundary);
              symlinkSync(edge, boundary);
            }
            expect(await list()).toMatchObject({ removable: true });
            await removeManual(directory, (await preview()).confirmation);
            await verify(true);
            expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("1");
          },
        );

        it
          .skipIf(process.platform === "win32")
          .each(
            cases.flatMap((item) =>
              ["--assume-unchanged", "--skip-worktree"].map((flag) => ({ ...item, flag })),
            ),
          )("watches a late $flag on the $which index ($label)", async ({ space, which, flag }) => {
          const initial = new Database(path.join(repo, "Cache"));
          try {
            initial.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('one')");
          } finally {
            initial.close();
          }
          await git(repo, "add", "Cache");
          await git(repo, "commit", "-m", "first row");
          const { directory, peer, own, other, preview, verify } = await moved(space);
          const changed = which === "target" ? directory : peer;
          const file = path.join(changed, "Cache");
          const index = path.join(which === "target" ? own : other, "index");
          const { confirmation } = await preview();
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          let checks = 0;
          let wrote = false;
          vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
            const ready = args[4] as () => Promise<() => void>;
            args[4] = async () => {
              const confirm = await ready();
              // 手工目录在同步遍历前后各确认一次。只在第二次确认后、复核索引前改一次。
              return () => {
                confirm();
                if (++checks !== 2) return;
                const before = readFileSync(index);
                const { ino, size } = statSync(file);
                execFileSync("git", ["update-index", flag, "Cache"], { cwd: changed });
                expect(readFileSync(index)).not.toEqual(before);
                const db = new Database(file, { fileMustExist: true });
                try {
                  db.pragma("journal_mode = MEMORY");
                  db.exec("INSERT INTO notes VALUES ('two')");
                } finally {
                  db.close();
                }
                expect(statSync(file)).toMatchObject({ ino, size });
                wrote = true;
              };
            };
            return original(...args);
          });
          if (which === "target")
            await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
              code: "WORKTREE_UNSAFE",
            });
          else await removeManual(directory, confirmation);
          expect(checks).toBe(2);
          expect(wrote).toBe(true);
          await verify(which === "peer");
          expect(await git(changed, "ls-files", "-v", "--", "Cache")).toBe(
            flag === "--skip-worktree" ? "S Cache" : "h Cache",
          );
          expect(await git(changed, "status", "--porcelain")).toBe("");
          const saved = new Database(file, { readonly: true, fileMustExist: true });
          try {
            expect(saved.pragma("integrity_check", { simple: true })).toBe("ok");
            expect(saved.prepare("SELECT body FROM notes ORDER BY rowid").pluck().all()).toEqual([
              "one",
              "two",
            ]);
          } finally {
            saved.close();
          }
        });
      });

      it
        .skipIf(process.platform === "win32")
        .each(
          ["agent", "automatic", "manual", "discard"].flatMap((kind) =>
            [
              "database",
              "shallow",
              "stable",
              "back",
              ...(kind === "manual" ? [] : ["started"]),
            ].map((mode) => [kind, mode] as const),
          ),
        )(
        "rechecks the private registration at the final %s check (%s, #5711)",
        async (kind, mode) => {
          const initial = new Database(path.join(repo, "Cache"));
          try {
            initial.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('one')");
          } finally {
            initial.close();
          }
          await git(repo, "add", "Cache");
          await git(repo, "commit", "-m", "first row");
          const record = mode === "shallow" ? await shallow("main", 1) : await create();
          const branch = kind === "manual" ? "task" : record.branch;
          const directory =
            kind === "manual" ? await manualWorktree("task", "-b", branch) : record.path;
          const tip = await commitFile(directory, "only.txt", "only\n");
          if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
          const own = await git(directory, "rev-parse", "--absolute-git-dir");
          const old = path.join(root, "job\u00a0");
          await git(repo, "worktree", "add", "--quiet", "-b", "peer", old, tip);
          const other = path.join(path.dirname(own), path.basename(old));
          const peer = path.join(root, "second", path.basename(directory));
          mkdirSync(path.dirname(peer));
          await git(repo, "worktree", "move", old, peer);
          const gate = path.join(root, "gate");
          const next = path.join(root, "next");
          // 两个工作树同名，正向指向登记，反向经 hop/.. 回到各自父目录。
          // 只替换 gate，对调后正反向仍然互指，四个关联文件本身都没改。
          for (const [name, tree, registration] of [
            ["a", directory, own],
            ["b", peer, other],
          ] as const) {
            const parent = path.dirname(tree);
            const walk = path.join(parent, "walk");
            mkdirSync(path.join(parent, "hop"));
            symlinkSync(path.join(gate, name + "-back"), walk, "dir");
            writeFileSync(path.join(tree, ".git"), `gitdir: ${gate}/${name}\n`);
            writeFileSync(
              path.join(registration, "gitdir"),
              `${walk}/../${path.basename(tree)}/.git\n`,
            );
          }
          for (const flipped of [false, true]) {
            const route = path.join(root, flipped ? "swapped" : "original");
            mkdirSync(route);
            for (const [name, tree, registration] of [
              [flipped ? "b" : "a", directory, own],
              [flipped ? "a" : "b", peer, other],
            ] as const) {
              symlinkSync(registration, path.join(route, name), "dir");
              symlinkSync(
                path.join(path.dirname(tree), "hop"),
                path.join(route, name + "-back"),
                "dir",
              );
            }
            symlinkSync(route, flipped ? next : gate, "dir");
          }
          const registrationOf = (tree: string) =>
            realpathSync.native(readFileSync(path.join(tree, ".git"), "utf8").slice(8, -1));
          const checkoutOf = (gitDir: string) =>
            realpathSync.native(readFileSync(path.join(gitDir, "gitdir"), "utf8").slice(0, -1));
          expect(registrationOf(directory)).toBe(own);
          expect(checkoutOf(own)).toBe(path.join(directory, ".git"));
          if (mode === "shallow") {
            const boundary = path.join(repo, ".git", "shallow");
            const edge = path.join(root, "edge");
            renameSync(boundary, edge);
            symlinkSync(edge, path.join(other, "relay"));
            symlinkSync(path.join(other, "relay"), boundary);
          }
          const count = () => git(repo, "rev-list", "--count", "HEAD");
          const before = await count();
          const file = path.join(directory, "Cache");
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          let checks = 0;
          let fired = false;
          vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
            const change = () => {
              if (mode === "back") {
                // 正向仍指向原登记，只有反向关联的中转软链改变。
                const link = path.join(root, "new-back");
                symlinkSync(path.join(path.dirname(peer), "hop"), link, "dir");
                renameSync(link, path.join(gate, "a-back"));
                expect(registrationOf(directory)).toBe(own);
                expect(checkoutOf(own)).toBe(path.join(peer, ".git"));
                fired = true;
                return;
              }
              if (mode !== "stable") renameSync(next, gate);
              const current = mode === "stable" ? own : other;
              expect(registrationOf(directory)).toBe(current);
              expect(checkoutOf(current)).toBe(path.join(directory, ".git"));
              expect(registrationOf(peer)).toBe(mode === "stable" ? other : own);
              expect(checkoutOf(registrationOf(peer))).toBe(path.join(peer, ".git"));
              if (mode !== "shallow") {
                const { ino, size } = statSync(file);
                const flag =
                  kind === "manual" || kind === "agent" ? "--assume-unchanged" : "--skip-worktree";
                execFileSync("git", ["update-index", flag, "Cache"], { cwd: directory });
                const db = new Database(file, { fileMustExist: true });
                try {
                  db.pragma("journal_mode = MEMORY");
                  db.exec("INSERT INTO notes VALUES ('two')");
                  expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
                  expect(db.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(2);
                } finally {
                  db.close();
                }
                expect(statSync(file)).toMatchObject({ ino, size });
                expect(
                  execFileSync("git", ["--no-optional-locks", "status", "--porcelain"], {
                    cwd: directory,
                    encoding: "utf8",
                  }),
                ).toBe("");
              }
              fired = true;
            };
            if (mode === "started") {
              const started = args[5] as () => void;
              args[5] = () => {
                started();
                change();
              };
            } else {
              const ready = args[4] as () => Promise<() => void>;
              args[4] = async () => {
                const confirm = await ready();
                return () => {
                  if (++checks === 1) change();
                  confirm();
                };
              };
            }
            return original(...args);
          });
          const removal = removeBy(kind, directory, tip);
          if (kind === "automatic") await removal;
          else await expect(removal).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          if (kind === "manual" && mode === "stable") expect(checks).toBe(2);
          expect(fired).toBe(true);
          expect(await count()).toBe(before);
          for (const tree of [directory, peer]) {
            expect(existsSync(path.join(tree, ".git"))).toBe(true);
            expect(existsSync(path.join(tree, "Cache"))).toBe(true);
            expect(existsSync(path.join(registrationOf(tree), "index"))).toBe(true);
          }
          for (const ref of [branch, "peer"]) expect(await git(repo, "rev-parse", ref)).toBe(tip);
          if (mode !== "shallow" && mode !== "back") {
            const saved = new Database(file, { readonly: true, fileMustExist: true });
            try {
              expect(saved.pragma("integrity_check", { simple: true })).toBe("ok");
              expect(saved.prepare("SELECT body FROM notes ORDER BY rowid").pluck().all()).toEqual([
                "one",
                "two",
              ]);
            } finally {
              saved.close();
            }
          }
        },
      );

      it.skipIf(process.platform === "win32").each(["plain", "U+00A0", "U+3000", "replacement"])(
        "binds managed discard to its original private registration (%s, #5711)",
        async (change) => {
          const record = await create();
          const tip = await commitFile(record.path, "new.txt", "new\n");
          const own = await git(record.path, "rev-parse", "--absolute-git-dir");
          const preview = () => manager.discardPreview(repo, record.path);
          const discard = (confirmation: string) =>
            manager.discard(repo, {
              path: record.path,
              by: "Alice",
              expectedCommit: tip,
              confirmation,
            });
          const old = await preview();
          const target =
            change === "replacement"
              ? own
              : own +
                (change === "U+00A0" ? "\u00a0" : change === "U+3000" ? "\u3000" : "-renamed");
          if (change === "replacement") {
            const saved = path.join(root, "backup");
            renameSync(own, saved);
            mkdirSync(own);
            for (const name of readdirSync(saved))
              renameSync(path.join(saved, name), path.join(own, name));
          } else {
            renameSync(own, target);
            writeFileSync(path.join(record.path, ".git"), `gitdir: ${target}\n`);
          }
          const fresh = await preview();
          expect(fresh.confirmation).not.toBe(old.confirmation);
          await expect(discard(old.confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(path.join(record.path, "new.txt"))).toBe(true);
          expect(readFileSync(path.join(target, "superhive-id"), "utf8")).toBe(record.id);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
          expect(await discard(fresh.confirmation)).toMatchObject({
            removed: true,
            branchDeleted: true,
          });
          expect(existsSync(target)).toBe(false);
        },
      );

      it
        .skipIf(process.platform === "win32")
        .each(
          ["refs/heads", "logs/refs/heads"].flatMap((base) =>
            ["root", "nested"].map((level) => [base, level] as const),
          ),
        )("only protects prunable parents below %s (%s, #5711)", async (base, level) => {
        await moveMain();
        const record = await shallow("main", 1, "fix/topic");
        await git(repo, "pack-refs", "--all");
        const tip = await commitFile(record.path, "only.txt", "only\n");
        const common = path.join(repo, ".git");
        renameSync(path.join(common, "logs/refs/heads/main"), path.join(root, "main-log"));
        const boundary = path.join(common, "shallow");
        renameSync(boundary, path.join(common, "edge"));
        const parent = base + (level === "root" ? "" : "/fix");
        expect(readdirSync(path.join(common, base))).toEqual(["fix"]);
        symlinkSync(parent + "/..".repeat(parent.split("/").length) + "/edge", boundary);
        const before = await git(repo, "rev-list", "--count", "HEAD");
        const result = await removeBy("discard", record.path, tip);
        expect(existsSync(record.path)).toBe(false);
        expect(await git(repo, "rev-list", "--count", "HEAD")).toBe(before);
        expect(await branchExists(record.branch)).toBe(level === "nested");
        expect(result).toMatchObject({ removed: true, branchDeleted: level === "root" });
      });

      it.skipIf(process.platform === "win32")(
        "does not treat a reftable placeholder as a branch parent (#5711)",
        async (ctx) => {
          const probe = await worktreeGit(root, ["init", "--ref-format=reftable", "probe"]);
          if (probe.code !== 0) return ctx.skip();
          await moveMain();
          const full = repo;
          repo = path.join(root, "table");
          await git(
            root,
            "clone",
            "--quiet",
            "--ref-format=reftable",
            "--depth=1",
            `file://${full}`,
            repo,
          );
          const record = await create();
          const edge = path.join(root, "edge");
          const boundary = path.join(repo, ".git", "shallow");
          renameSync(boundary, edge);
          symlinkSync(edge, boundary);
          expect(await removeBy("agent", record.path, record.baseCommit)).toMatchObject({
            removed: true,
            branchDeleted: true,
          });
          expect(await branchExists(record.branch)).toBe(false);
          expect(await git(repo, "rev-list", "--count", "HEAD")).toBe("1");
        },
      );

      const complete = () => git(repo, "fetch", "--quiet", "--unshallow");
      /** side 加了 x 又撤回，任务合了它；main 把几样一起收下，x 也留着 */
      const cutOff = async () => {
        const side = await manualWorktree("side", "-b", "side");
        await commitFile(side, "x.txt", "x\n");
        await git(side, "revert", "--no-edit", "HEAD");
        await commitFile(side, "w.txt", "w\n");
        await commitFile(repo, "r.txt", "r\n");
        const task = await manualWorktree("task", "-b", "task");
        await commitFile(task, "y.txt", "y\n");
        await git(task, "merge", "--no-edit", "side");
        for (const name of ["w.txt", "x.txt", "y.txt"])
          writeFileSync(path.join(repo, name), `${name[0]}\n`);
        await git(repo, "add", "-A");
        await git(repo, "commit", "-m", "all of it");
        return shallow("task", 3);
      };

      it.each(["never looked before", "looked before the history was there"])(
        "keeps a branch whose undone work is out of sight, and after fetching the rest (%s)",
        async (when) => {
          const record = await cutOff();
          const tip = await git(record.path, "rev-parse", "HEAD");
          expect(await git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
          if (when.startsWith("looked")) {
            await survivesCleanup(record, tip);
            expect(await manager.discardPreview(repo, record.path)).toMatchObject({
              unverified: true,
            });
          }
          await complete();
          await survivesCleanup(record, tip);
          expect(await manager.discardPreview(repo, record.path)).not.toHaveProperty("unverified");
        },
      );

      it("recognizes work once the history is there, without a restart", async () => {
        await commitFile(repo, "r.txt", "r\n");
        const task = await manualWorktree("task", "-b", "task");
        await commitFile(task, "y.txt", "1\n");
        await commitFile(task, "y.txt", "2\n");
        await moveMain();
        await git(repo, "merge", "--squash", "task");
        await git(repo, "commit", "-m", "all of it");
        const record = await shallow("task", 2);
        expect(await status(record)).toMatchObject({ merged: false });
        await complete();
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
      });

      it("drops cached merge verdicts in both lists when the history gets shorter", async () => {
        const task = await manualWorktree("task", "-b", "task");
        await commitFile(task, "y.txt", "1\n");
        await commitFile(task, "y.txt", "2\n");
        await moveMain();
        await git(repo, "merge", "--squash", "task");
        await git(repo, "commit", "-m", "all of it");
        const record = await shallow("task", 1);
        const other = await manualWorktree("other", "-b", "other", "--no-track");
        await git(other, "reset", "--quiet", "--hard", record.branch);
        internals<{ options: { statusCacheMs: number } }>().options.statusCacheMs = 60_000;
        const check = async (merged: boolean) => {
          expect(await status(record)).toMatchObject({ merged });
          expect(await manager.manual(repo)).toMatchObject([{ path: other, merged }]);
        };
        await check(false);
        await complete();
        await check(true);
        await git(repo, "fetch", "--quiet", "--depth=1");
        await check(false);
        await survivesCleanup(record, await git(record.path, "rev-parse", "HEAD"));
        await complete();
        await check(true);
      });

      it("does not reuse a verified preview when only the history depth changes", async () => {
        await moveMain();
        const task = await manualWorktree("task", "-b", "task");
        // 路径里有替换字符，完整历史也不给逐行比较，确保凭据只因 unverified 而变化。
        const hash = await commitFile(task, "y\ufffd.bin", "y\n");
        await commitFile(repo, "z.txt", "z\n");
        const record = await shallow("task", 2);
        await complete();
        const preview = () => manager.discardPreview(repo, record.path);
        const full = await preview();
        expect(full.commits).toMatchObject([{ hash }]);
        expect(full.unverified).toBeUndefined();
        expect(full.unmatched).toBeUndefined();
        await git(repo, "fetch", "--quiet", "--depth=2");
        expect(await preview()).toMatchObject({
          commits: full.commits,
          unverified: true,
          confirmation: expect.not.stringMatching(full.confirmation),
        });
        await complete();
        expect(await preview()).toEqual(full);
      });

      it("does not use what it worked out while the history was cut short", async () => {
        await commitFile(repo, "r.txt", "r\n");
        const task = await manualWorktree("task", "-b", "task");
        for (const text of ["1\n", "2\n", "3\n"]) await commitFile(task, "y.txt", text);
        await moveMain();
        await git(repo, "merge", "--squash", "task");
        await git(repo, "commit", "-m", "all of it");
        const record = await shallow("task", 1);
        await complete();
        // 正在看的时候，别处又把历史截短了
        const history = internals<{ history: { work: (...args: unknown[]) => Promise<unknown> } }>()
          .history;
        const work = history.work.bind(history);
        const again = vi.spyOn(history, "work").mockImplementationOnce(async (...args) => {
          await git(repo, "fetch", "--quiet", "--depth=1");
          return work(...args);
        });
        expect(await status(record)).toMatchObject({ merged: false });
        expect(again).toHaveBeenCalled();
        await complete();
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
      });

      it.each(["pending", "computed"])(
        "does not share %s edits from an unfinished shallow query (#5586)",
        async (stage) => {
          // main 的第一笔还删除了 first.txt，只有截断历史后才像是单独加了 x。
          await git(repo, "rm", "--quiet", "first.txt");
          const first = await commitFile(repo, "x.txt", "x\n");
          await git(repo, "rm", "--quiet", "x.txt");
          await git(repo, "commit", "-m", "drop x");
          const record = await shallow("main", 2);
          await complete();
          await git(record.path, "reset", "--quiet", "--hard", "main~2");
          await commitFile(record.path, "x.txt", "x\n");
          await git(record.path, "revert", "--no-edit", "HEAD");
          const tip = await git(record.path, "rev-parse", "HEAD");
          const { history } = internals<{
            history: Record<
              "search" | "targetEdits" | "changes",
              (...args: unknown[]) => Promise<unknown>
            >;
          }>();
          const search = history.search.bind(history);
          const edits = history.targetEdits.bind(history);
          const changes = history.changes.bind(history);
          let second: ReturnType<typeof status> | undefined;
          let reading!: () => void;
          const started = new Promise<void>((resolve) => {
            reading = resolve;
          });
          vi.spyOn(history, "search").mockImplementationOnce(async (...args) => {
            await git(repo, "fetch", "--quiet", "--depth=2");
            return search(...args);
          });
          vi.spyOn(history, "changes").mockImplementation(async (...args) => {
            const got = await changes(...args);
            const batch = args[1] as { hash: string; parents: string[] }[];
            if (
              stage === "pending" &&
              !second &&
              batch.some(({ hash, parents }) => hash === first && !parents.length)
            ) {
              await complete();
              second = status(record);
              await Promise.race([started, second]);
            }
            return got;
          });
          vi.spyOn(history, "targetEdits").mockImplementation(async (...args) => {
            const pending = edits(...args);
            if (second) reading();
            const got = await pending;
            if (stage === "computed" && !second) {
              await complete();
              second = status(record);
              await second;
            }
            return got;
          });
          const preview = await manager
            .discardPreview(repo, record.path)
            .catch((error: unknown) => error);
          expect(await second).toMatchObject({ merged: false });
          expect(await manager.list(repo, { fresh: true })).toMatchObject([{ merged: false }]);
          expect(preview).toMatchObject({ code: "WORKTREE_UNSAFE" });
          vi.restoreAllMocks();
          await survivesCleanup(record, tip);
          expect((await manager.discardPreview(repo, record.path)).commits.length).toBeGreaterThan(
            0,
          );
        },
      );

      const partialTask = async (kind: string) => {
        const task = await manualWorktree("task", "-b", "task");
        const first = await commitFile(task, "a.txt", "only on task\n");
        const tip = await commitFile(task, "b.txt", "also only on task\n");
        const record = await shallow("task", 1);
        const manual = kind === "manual";
        const directory = manual ? await manualWorktree("other", "-b", "other") : record.path;
        if (manual) await git(directory, "reset", "--quiet", "--hard", tip);
        const preview = () =>
          manual ? manager.manualPreview(repo, directory) : manager.discardPreview(repo, directory);
        const discard = (confirmation: string) =>
          manual
            ? removeManual(directory, confirmation)
            : manager.discard(repo, {
                path: directory,
                expectedCommit: tip,
                confirmation,
                by: "Alice",
              });
        return {
          directory,
          branch: manual ? "other" : record.branch,
          first,
          tip,
          preview,
          discard,
        };
      };
      it
        .skipIf(process.platform === "win32")
        .each(
          ["managed", "manual"].flatMap((kind) =>
            ["scope", "ready"].map((when) => [kind, when] as const),
          ),
        )("rechecks the shallow route during %s discard (%s, #5645)", async (kind, when) => {
        const { directory, branch, tip, preview, discard } = await partialTask(kind);
        const boundary = path.join(repo, ".git", "shallow");
        const outside = path.join(root, "boundary");
        const relay = path.join(root, "relay");
        const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
        const inside = path.join(gitDir, "entry");
        renameSync(boundary, outside);
        symlinkSync(outside, inside);
        symlinkSync(outside, relay);
        symlinkSync(relay, boundary);
        const old = await preview();
        // shallow 本身及它最终指向的文件均不动，只换中间的链接。
        const redirect = (to: string) => {
          rmSync(relay);
          symlinkSync(to, relay);
        };
        if (when === "scope")
          after(kind === "manual" ? "manualScope" : "discardScope", 2, () => redirect(inside));
        else {
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
            const ready = args[4] as () => Promise<() => void>;
            args[4] = async () => {
              const confirm = await ready();
              redirect(inside);
              return confirm;
            };
            return original(...args);
          });
        }
        await expect(discard(old.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(existsSync(path.join(directory, ".git"))).toBe(true);
        expect(existsSync(inside)).toBe(true);
        expect(await git(repo, "rev-parse", branch)).toBe(tip);
        expect(await git(repo, "rev-list", "--count", tip)).toBe("1");
        await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        redirect(outside);
        await expect(discard((await preview()).confirmation)).resolves.toMatchObject({
          removed: true,
          branchDeleted: true,
        });
      });

      it.each(["managed", "manual"])(
        "refuses to review a list read at a different depth (#5586, %s)",
        async (kind) => {
          const { first, tip, preview } = await partialTask(kind);
          const target = internals<{ discardReview: (...args: unknown[]) => Promise<unknown> }>();
          const review = target.discardReview.bind(manager);
          vi.spyOn(target, "discardReview").mockImplementationOnce(async (...args) => {
            await complete();
            return review(...args);
          });
          await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect((await preview()).commits.map(({ hash }) => hash)).toEqual([tip, first]);
        },
      );

      it.each(
        ["managed", "manual"].flatMap((kind) =>
          ["before", "scope", "ignored", "checkout", "stable"].map((when) => [kind, when] as const),
        ),
      )(
        "binds the %s discard to the same history through deletion (%s, #5586)",
        async (kind, when) => {
          const { directory, branch, first, tip, preview, discard } = await partialTask(kind);
          const shallow = await preview();
          expect(shallow).toMatchObject({ total: 1, commits: [{ hash: tip }], unverified: true });
          if (when === "stable") {
            await expect(discard(shallow.confirmation)).resolves.toMatchObject({
              removed: true,
              branchDeleted: true,
            });
            expect(existsSync(directory)).toBe(false);
            return;
          }
          if (when === "before") await complete();
          if (when === "scope")
            after(kind === "managed" ? "discardScope" : "manualScope", 2, complete);
          if (when === "ignored" || when === "checkout") {
            const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
            const remove = target.removeCheckout.bind(manager);
            vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
              if (when === "ignored") await complete();
              else {
                const ready = args[4] as () => Promise<() => void>;
                args[4] = async () => {
                  const check = await ready();
                  await complete();
                  return check;
                };
              }
              return remove(...args);
            });
          }
          await expect(discard(shallow.confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(directory)).toBe(true);
          expect(await git(repo, "rev-parse", branch)).toBe(tip);
          const fresh = await preview();
          expect(fresh.commits.map(({ hash }) => hash)).toEqual([tip, first]);
          expect(fresh.confirmation).not.toBe(shallow.confirmation);
          await expect(discard(fresh.confirmation)).resolves.toMatchObject({
            removed: true,
            branchDeleted: true,
          });
        },
      );

      it.each(["managed", "manual"])(
        "keeps the branch if history changes after deleting the %s directory (#5586)",
        async (kind) => {
          const { directory, branch, tip, preview, discard } = await partialTask(kind);
          const { confirmation } = await preview();
          after("removeCheckout", 1, complete);
          await expect(discard(confirmation)).resolves.toMatchObject({
            removed: true,
            branchDeleted: false,
          });
          expect(existsSync(directory)).toBe(false);
          expect(await git(repo, "rev-parse", branch)).toBe(tip);
          expect(await git(repo, "rev-parse", "--is-shallow-repository")).toBe("false");
        },
      );

      it("stops if history changes while writing the removal record (#5586)", async () => {
        const { directory, branch, tip, preview, discard } = await partialTask("managed");
        const { confirmation } = await preview();
        const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
        const remove = target.removeCheckout.bind(manager);
        vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
          const started = args[5] as () => void;
          args[5] = () => {
            started();
            execFileSync("git", ["fetch", "--quiet", "--unshallow"], { cwd: repo });
          };
          return remove(...args);
        });
        await expect(discard(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(await git(repo, "rev-parse", "--is-shallow-repository")).toBe("false");
        expect(existsSync(directory)).toBe(true);
        expect(await git(repo, "rev-parse", branch)).toBe(tip);
        expect(manager.allRecords()[0]).toMatchObject({ phase: "ready" });
        expect(manager.allRecords()[0]).not.toHaveProperty("discardFailed");
      });

      it.skipIf(process.platform === "win32").each(["managed", "manual"])(
        "rechecks the actual shallow file behind a symlink (#5586, %s)",
        async (kind) => {
          const { directory, branch, first, tip, preview, discard } = await partialTask(kind);
          await complete();
          const boundary = path.join(root, "boundary");
          writeFileSync(boundary, tip + "\n");
          symlinkSync(boundary, path.join(repo, ".git", "shallow"));
          const old = await preview();
          expect(old).toMatchObject({ total: 1, unverified: true });
          after(kind === "managed" ? "discardScope" : "manualScope", 2, () =>
            writeFileSync(boundary, ""),
          );
          await expect(discard(old.confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(directory)).toBe(true);
          expect(await git(repo, "rev-parse", branch)).toBe(tip);
          expect((await preview()).commits.map(({ hash }) => hash)).toEqual([tip, first]);
        },
      );

      it.each(["agent", "automatic"])(
        "rechecks depth just before %s cleanup of a squash (#5586)",
        async (kind) => {
          const task = await manualWorktree("task", "-b", "task");
          await commitFile(task, "y.txt", "1\n");
          const tip = await commitFile(task, "y.txt", "2\n");
          await moveMain();
          await git(repo, "merge", "--squash", "task");
          await git(repo, "commit", "-m", "all of it");
          const record = await shallow("task", 1);
          await complete();
          expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "squash" });
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const remove = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
            await git(repo, "fetch", "--quiet", "--depth=1");
            return remove(...args);
          });
          if (kind === "automatic") {
            manager.setAutoCleanup("general", true);
            await manager.scan();
          } else
            await expect(
              manager.remove(repo, { path: record.path, expectedCommit: tip }),
            ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(await git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
          expect(existsSync(record.path)).toBe(true);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        },
      );

      it("still recognizes an ordinary merge", async () => {
        const task = await manualWorktree("task", "-b", "task");
        await commitFile(task, "y.txt", "y\n");
        await moveMain();
        await git(repo, "merge", "--no-ff", "--no-edit", "task");
        const record = await shallow("task", 2);
        expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "ancestor" });
        manager.setAutoCleanup("general", true);
        await manager.scan();
        expect(existsSync(record.path)).toBe(false);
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

    it.each(["worktree", "tag", "master"])(
      "keeps a branch a %s refers to as refs/HEADS/…",
      async (kind) => {
        if (!foldsCase()) return;
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        const spelled = `refs/HEADS/${record.branch}`;
        await git(repo, "merge", "--ff-only", record.branch);
        if (kind === "worktree") {
          const other = await manualWorktree("other", "--detach");
          await git(other, "symbolic-ref", "HEAD", spelled);
          manager.setAutoCleanup("general", true);
          await manager.scan();
          expect(existsSync(record.path)).toBe(false);
          expect(await git(other, "rev-parse", "HEAD")).toBe(tip);
        } else {
          const alias = kind === "tag" ? "refs/tags/pin" : "refs/heads/master";
          await git(repo, "symbolic-ref", alias, spelled);
          await survivesCleanup(record, tip);
          expect(await git(repo, "rev-parse", alias)).toBe(tip);
        }
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it.each([
      [1, "registered"],
      [2, "registered"],
      [1, "manual"],
      [2, "manual"],
    ] as const)(
      "keeps a branch another worktree switches to right after look %i at who uses it (%s)",
      async (look, kind) => {
        const other = await manualWorktree("other", "--detach");
        const record = kind === "registered" ? await create() : undefined;
        const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
        const branch = record?.branch ?? "fix/by-hand";
        const tip = await commitFile(directory, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", branch);
        const preview = record ? undefined : await manager.manualPreview(repo, directory);
        // 目录已经删掉、分支空出来以后，刚列完工作树就有人切过来
        const seen = path.join(root, "seen");
        const restore = wrapGit(
          (real) => `
case "$*" in *" worktree list --porcelain"*)
  if [ ! -e '${directory}' ]; then
    echo x >> '${seen}'
    if [ "$(wc -l < '${seen}')" -eq ${look} ]; then
      '${real}' "$@"
      '${real}' -C '${other}' switch --quiet '${branch}'
      exit 0
    fi
  fi
esac`,
        );
        let result: { branchDeleted: boolean; branchError?: string };
        try {
          result = record
            ? await manager.remove(repo, { path: record.path })
            : await removeManual(directory, preview!.confirmation);
        } finally {
          restore();
        }
        expect(result).toMatchObject({
          branchDeleted: false,
          branchError: expect.stringContaining(branch),
        });
        expect(existsSync(directory)).toBe(false);
        expect(await git(other, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
        expect(await git(other, "rev-parse", "HEAD")).toBe(tip);
        expect(await git(other, "status", "--porcelain")).toBe("");
      },
    );

    /** 换成 reftable。这台机器的 Git 不支持时返回 false */
    async function useReftable() {
      const probe = await worktreeGit(root, ["init", "--ref-format=reftable", "probe"]);
      if (probe.code !== 0) return false;
      await git(repo, "refs", "migrate", "--ref-format=reftable");
      return true;
    }

    it.each([
      ...["files", "reftable"].flatMap((format) => [
        ["refs/worktree/pin", "another worktree", format, "remove"],
        ["refs/bisect/pin", "another worktree", format, "remove"],
        ...["remove", "remove by hand", "discard"].flatMap((how) => [
          ["PINNED_HEAD", "the main worktree", format, how],
          ["MY_ALIAS", "the main worktree", format, how],
          ["MY_ALIAS", "another worktree", format, how],
        ]),
        ["PINNED_HEAD", "another worktree", format, "remove"],
        ["nothing", "any worktree", format, "remove"],
        ["something it can't read", "another worktree", format, "remove"],
      ]),
      ["refs/worktree/pin", "another worktree", "reftable", "remove by hand"],
      ["refs/worktree/pin", "another worktree", "reftable", "discard"],
    ])(
      "only deletes a branch when no private ref points at it (%s in %s, %s, %s)",
      async (alias, where, format, how) => {
        if (format === "reftable" && !(await useReftable())) return;
        const other = await manualWorktree("other", "--detach");
        const record = how === "remove by hand" ? undefined : await create();
        const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
        const branch = record?.branch ?? "fix/by-hand";
        const tip = await commitFile(directory, "feature.txt", "done\n");
        await moveMain();
        if (how !== "discard") await git(repo, "cherry-pick", tip);
        const pinned = /^[\w/]+$/.test(alias) && alias !== "nothing";
        const at = where === "the main worktree" ? repo : other;
        if (pinned) await git(at, "symbolic-ref", alias, `refs/heads/${branch}`);
        const { confirmation } = record
          ? await manager.discardPreview(repo, directory)
          : await manager.manualPreview(repo, directory);
        if (alias === "something it can't read") {
          const { readFile } = userFsPromises;
          vi.spyOn(userFsPromises, "readFile").mockImplementation(((file: string, ...rest: []) =>
            /worktrees.other.(?:HEAD|reftable.*ref)$/.test(String(file))
              ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
              : readFile(file, ...rest)) as typeof readFile);
        }
        const result =
          how === "remove"
            ? await manager.remove(repo, { path: directory })
            : how === "discard"
              ? await manager.discard(repo, {
                  path: directory,
                  expectedCommit: tip,
                  confirmation,
                  by: "Alice",
                })
              : await removeManual(directory, confirmation);
        expect(existsSync(directory)).toBe(false);
        expect(result.branchDeleted).toBe(alias === "nothing");
        expect(await branchExists(branch)).toBe(alias !== "nothing");
        if (pinned) expect(await git(at, "rev-parse", alias)).toBe(tip);
      },
    );

    it.each([
      [62, false],
      [62, true],
      [150, false],
      [150, true],
    ])(
      "finds an alias of a branch with a name of %i letters (reftable, alias: %s)",
      async (length, pinned) => {
        if (!(await useReftable())) return;
        const branch = `fix/${"b".repeat(length - 4)}`;
        const directory = await manualWorktree("by-hand", "-b", branch);
        if (pinned) await git(repo, "symbolic-ref", "MY_ALIAS", `refs/heads/${branch}`);
        const { confirmation } = await manager.manualPreview(repo, directory);
        expect(await removeManual(directory, confirmation)).toMatchObject({
          branchDeleted: !pinned,
        });
        expect(await branchExists(branch)).toBe(pinned);
      },
    );

    it("puts the branch back when another worktree starts to point at it just before the deletion (reftable)", async () => {
      if (!(await useReftable())) return;
      const other = await manualWorktree("other", "--detach");
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      const filter = path.join(root, "filter.pl");
      const restore = wrapGit((real) => {
        writeFileSync(
          filter,
          `$| = 1; $/ = "\\0";
while (<STDIN>) {
  if (/^commit/) { system("${real}", "-C", "${other}", "symbolic-ref", "refs/worktree/pin", "refs/heads/${record.branch}"); }
  print;
}`,
        );
        return `
case "$*" in *" update-ref --stdin"*)
  perl '${filter}' | '${real}' "$@"
  exit
esac`;
      });
      try {
        expect(await manager.remove(repo, { path: record.path })).toMatchObject({
          removed: true,
          branchDeleted: false,
        });
      } finally {
        restore();
      }
      expect(await git(other, "rev-parse", "refs/worktree/pin")).toBe(tip);
    });

    it.each([
      ["a tag", "refs/tags/pin"],
      ["another branch name", "refs/heads/master"],
      ["a ref private to another worktree", "worktrees/other/refs/worktree/pin"],
      ["something it can't read", "refs/closed"],
    ])(
      "puts the branch back when %s starts to point at it just before the deletion",
      async (_, at) => {
        await manualWorktree("other", "--detach");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const alias = path.join(repo, ".git", at);
        const closed = at === "refs/closed";
        // 所有检查都过了、正要提交这次引用更新的时候
        const filter = path.join(root, "filter.pl");
        writeFileSync(
          filter,
          `$| = 1; $/ = "\\0";
while (<STDIN>) {
  if (/^commit/) { system("sh", "${root}/alias.sh"); }
  print;
}`,
        );
        writeFileSync(
          path.join(root, "alias.sh"),
          closed
            ? `mkdir '${alias}' && chmod 000 '${alias}'`
            : `mkdir -p '${path.dirname(alias)}' && echo 'ref: refs/heads/${record.branch}' > '${alias}'`,
        );
        const restore = wrapGit(
          (real) => `
case "$*" in *" update-ref --stdin"*)
  perl '${filter}' | '${real}' "$@"
  exit
esac`,
        );
        try {
          expect(await manager.remove(repo, { path: record.path })).toMatchObject({
            removed: true,
            branchDeleted: false,
            branchError: expect.stringContaining(record.branch),
          });
        } finally {
          restore();
          if (closed) chmodSync(alias, 0o755);
        }
        expect(existsSync(alias)).toBe(true);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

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

  it("does not overwrite a branch origin/main starts to point at while it is fetching", async () => {
    const bare = path.join(root, "origin.git");
    await git(root, "clone", "--bare", "--quiet", repo, bare);
    await git(repo, "remote", "add", "origin", bare);
    await git(repo, "fetch", "--quiet", "origin");
    const only = await git(
      repo,
      "commit-tree",
      "main^{tree}",
      "-p",
      "main",
      "-m",
      "only on mirror",
    );
    await git(repo, "branch", "mirror", only);
    const pushed = await commitFile(repo, "pushed.txt", "pushed\n");
    await git(repo, "push", "--quiet", bare, "main");
    await git(repo, "update-ref", "refs/remotes/origin/main", "main~1");
    const serve = path.join(root, "upload-pack");
    writeFileSync(
      serve,
      `#!/bin/sh\ngit -C '${repo}' symbolic-ref refs/remotes/origin/main refs/heads/mirror\nexec git-upload-pack "$@"\n`,
    );
    chmodSync(serve, 0o755);
    await git(repo, "config", "remote.origin.uploadpack", serve);
    expect(await manager.remote(repo, true)).toMatchObject({ failed: true });
    expect(await git(repo, "symbolic-ref", "refs/remotes/origin/main")).toBe("refs/heads/mirror");
    expect(await git(repo, "rev-parse", "mirror")).toBe(only);
    expect(await git(repo, "cat-file", "-t", pushed)).toBe("commit");
    expect(await git(repo, "for-each-ref", "refs/superhive/")).toBe("");
  });

  it("keeps the newer origin/main another Git fetched in the meantime", async () => {
    const bare = path.join(root, "origin.git");
    await git(root, "clone", "--bare", "--quiet", repo, bare);
    await git(repo, "remote", "add", "origin", bare);
    await git(repo, "fetch", "--quiet", "origin");
    await commitFile(repo, "first.txt", "older\n");
    await git(repo, "push", "--quiet", bare, "main");
    const newer = await commitFile(repo, "first.txt", "newer\n");
    const serve = path.join(root, "upload-pack");
    writeFileSync(
      serve,
      `#!/bin/sh\ngit -C '${repo}' update-ref refs/remotes/origin/main ${newer}\nexec git-upload-pack "$@"\n`,
    );
    chmodSync(serve, 0o755);
    await git(repo, "config", "remote.origin.uploadpack", serve);
    const remote = await manager.remote(repo, true);
    expect(remote?.checkedAt).toBeTruthy();
    expect(remote?.failed).toBeUndefined();
    expect(await git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(newer);
    expect(await git(repo, "for-each-ref", "refs/superhive/")).toBe("");
  });

  it("keeps the branch when main goes back just before it is deleted", async (context) => {
    const probe = await worktreeGit(root, ["init", "--ref-format=reftable", "probe"]);
    if (probe.code !== 0) return context.skip();
    await git(repo, "refs", "migrate", "--ref-format=reftable");
    const record = await create();
    const tip = await commitFile(record.path, "only.txt", "only here\n");
    await git(repo, "merge", "--ff-only", record.branch);
    // 持着锁时删不掉分支（reftable 整个锁住），放开以后再删的那一次之前，main 退了回去
    const restore = wrapGit(
      (real) => `
case "$*" in *"%(symref)%00%(refname)"*)
  [ -e '${record.path}' ] || '${real}' -C '${repo}' update-ref refs/heads/main ${record.baseCommit} 2>/dev/null
esac`,
    );
    try {
      expect(await manager.remove(repo, { path: record.path })).toMatchObject({
        removed: true,
        branchDeleted: false,
      });
    } finally {
      restore();
    }
    expect(await git(repo, "rev-parse", "main")).toBe(record.baseCommit);
    expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
  });

  it("keeps a branch a tag is another name for", async () => {
    const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
    await git(repo, "symbolic-ref", "refs/tags/pin", "refs/heads/fix/by-hand");
    const preview = await manager.manualPreview(repo, directory);
    expect(preview).toMatchObject({ branchKept: true });
    await removeManual(directory, preview.confirmation);
    expect(await branchExists("fix/by-hand")).toBe(true);
  });

  it("asks again when the marker of another Hive appears after the review", async () => {
    const directory = await manualWorktree("elsewhere", "-b", "fix/elsewhere");
    const preview = await manager.manualPreview(repo, directory);
    const gitDir = await git(directory, "rev-parse", "--path-format=absolute", "--git-dir");
    writeFileSync(path.join(gitDir, "superhive-id"), randomUUID());
    await expect(removeManual(directory, preview.confirmation)).rejects.toThrow("有变化");
    expect(existsSync(directory)).toBe(true);
    expect(await branchExists("fix/elsewhere")).toBe(true);
  });

  it("points out worktrees that carry the marker of another Hive", async () => {
    const directory = await manualWorktree("elsewhere", "-b", "fix/elsewhere");
    expect((await manager.manual(repo))[0]?.otherHive).toBeUndefined();
    const gitDir = await git(directory, "rev-parse", "--path-format=absolute", "--git-dir");
    writeFileSync(path.join(gitDir, "superhive-id"), randomUUID());
    expect(await manager.manual(repo)).toMatchObject([{ path: directory, otherHive: true }]);
    expect(await manager.manualPreview(repo, directory)).toMatchObject({ otherHive: true });
  });

  it
    .skipIf(process.platform === "win32")
    .each(
      ["agent", "automatic", "manual", "discard"].flatMap((kind) =>
        (kind === "manual" ? ["status", "ready"] : ["status", "ready", "started"]).map(
          (when) => [kind, when] as const,
        ),
      ),
    )("keeps a WAL created at the last %s check (%s, #5645)", async (kind, when) => {
    const record = kind === "manual" ? undefined : await create();
    const directory = record?.path ?? (await manualWorktree("other", "-b", "other"));
    const branch = record?.branch ?? "other";
    const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
    const file = path.join(directory, "dist/nested/Cache");
    const source = path.join(root, "source");
    const live = new Database(source);
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      live.pragma("journal_mode = WAL");
      live.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('one')");
      live.pragma("wal_checkpoint(TRUNCATE)");
      copyFileSync(source, file);
      live.exec("INSERT INTO notes VALUES ('two')");
      copyFileSync(source + "-wal", source + ".copy");
    } finally {
      live.close();
    }
    await git(directory, "add", "dist/nested/Cache");
    await git(directory, "commit", "-m", "first row");
    const tip = await git(directory, "rev-parse", "HEAD");
    if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
    ignore("dist/");
    const preview = () =>
      record ? manager.discardPreview(repo, directory) : manager.manualPreview(repo, directory);
    const remove = async () => {
      if (!record) return removeManual(directory, (await preview()).confirmation);
      if (kind === "automatic") {
        manager.setAutoCleanup("general", true);
        return manager.scan();
      }
      if (kind === "discard")
        return manager.discard(repo, {
          path: directory,
          expectedCommit: tip,
          by: "Alice",
          confirmation: (await preview()).confirmation,
        });
      return manager.remove(repo, { path: directory, expectedCommit: tip });
    };
    const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
    const original = target.removeCheckout.bind(manager);
    const marker = path.join(root, "status-read");
    const put = () => copyFileSync(source + ".copy", file + "-wal");
    vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
      if (when === "started") {
        const started = args[5] as () => void;
        args[5] = () => {
          started();
          put();
        };
        return original(...args);
      }
      // 让真实 Git 先读完状态，分别在命令尚未返回和另一路异步核对尚未返回时写入。
      const restore = wrapGit(
        (real) => `
case "$*" in *" status --porcelain=v2 "*)
  '${real}' "$@" || exit $?
  ${when === "status" ? `cp '${source}.copy' '${file}-wal'` : ":"}
  touch '${marker}'
  exit 0
esac`,
      );
      if (when === "ready") {
        const ready = args[4] as () => Promise<() => void>;
        args[4] = async () => {
          const check = await ready();
          await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
          put();
          return check;
        };
      }
      try {
        return await original(...args);
      } finally {
        restore();
      }
    });
    if (kind === "automatic") await remove();
    else await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    if (when !== "started") expect(existsSync(marker)).toBe(true);
    expect(existsSync(path.join(directory, ".git"))).toBe(true);
    expect(existsSync(path.join(gitDir, "HEAD"))).toBe(true);
    expect(await git(repo, "rev-parse", branch)).toBe(tip);
    expect(readFileSync(file + "-wal")).toEqual(readFileSync(source + ".copy"));
    expect((await preview()).leftovers?.sensitive).toContain("dist/nested/Cache-wal");
    // 在副本恢复，以免 SQLite 自动合并日志，改变原目录。
    const copy = path.join(root, "restore");
    copyFileSync(file, copy);
    copyFileSync(file + "-wal", copy + "-wal");
    const restored = new Database(copy);
    try {
      expect(restored.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(restored.prepare("SELECT body FROM notes ORDER BY rowid").pluck().all()).toEqual([
        "one",
        "two",
      ]);
    } finally {
      restored.close();
    }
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

    it.each(["node_modules/pkg", "node_modules"])(
      "does not take a file for a copy when the main checkout only links %s back to it",
      async (link) => {
        const { record, tip } = await merged();
        const file = "node_modules/pkg/.env.local";
        write(record, file, "KEY=only one\n");
        mkdirSync(path.dirname(path.join(repo, link)), { recursive: true });
        symlinkSync(path.join(record.path, link), path.join(repo, link));
        expect(readFileSync(path.join(repo, file), "utf8")).toBe("KEY=only one\n");
        expect(await status(record)).toMatchObject({ removable: false, ignoredFiles: [file] });
        await survivesCleanup(record, tip);
        expect(readFileSync(path.join(record.path, file), "utf8")).toBe("KEY=only one\n");
      },
    );

    it.each([
      "dist/cache.sqlite-wal",
      "dist/cache.data-journal",
      "dist/.ssh/secret.js",
      "output/.env.png",
      "output/.aws/test.png",
    ])("asks before deleting %s, whatever it looks like", async (file) => {
      const { record, tip } = await merged();
      write(record, file);
      write(record, `${file.split("/")[0]}/plain.png`);
      expect(await status(record)).toMatchObject({
        removable: false,
        clearable: true,
        ignoredFiles: [file],
      });
      await survivesCleanup(record, tip);
      expect((await manager.leftoversPreview(repo, record.path)).leftovers.sensitive).toEqual([
        file,
      ]);
    });

    it("asks again when a database was written to after the review", async () => {
      const { record } = await merged();
      write(record, "dist/index.js");
      const file = path.join(record.path, "dist/cache.sqlite");
      const live = new Database(file);
      try {
        live.pragma("journal_mode = WAL");
        live.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('first')");
        const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
        expect(leftovers.sensitive).toContain("dist/cache.sqlite-wal");
        live.exec("INSERT INTO notes VALUES ('second')");
        await expect(
          manager.remove(repo, {
            path: record.path,
            expectedCommit: headCommit,
            leftovers: leftovers.confirmation,
          }),
        ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(live.prepare("SELECT count(*) AS count FROM notes").get()).toEqual({ count: 2 });
        expect(existsSync(file)).toBe(true);
      } finally {
        live.close();
      }
    });

    it.each([
      ["a .git file spelled .Git", "dist/tool", ".git", ".Git"],
      ["a bare repository with a lower-case HEAD", "dist/mirror", "HEAD", "head"],
    ])("never deletes %s", async (_, directory, from, to) => {
      const { record, tip } = await merged();
      const nested = path.join(record.path, directory);
      mkdirSync(nested, { recursive: true });
      await git(
        nested,
        "init",
        "--quiet",
        ...(from === "HEAD"
          ? ["--bare"]
          : ["--separate-git-dir", path.join(root, "elsewhere.git")]),
      );
      renameSync(path.join(nested, from), path.join(nested, to));
      expect(readdirSync(nested)).toContain(to);
      expect(await status(record)).toMatchObject({ removable: false });
      await expect(manager.leftoversPreview(repo, record.path)).rejects.toThrow("另一个 Git 仓库");
      await survivesCleanup(record, tip);
      expect(readdirSync(nested)).toContain(to);
    });

    /** 外层早就跟踪着里面的一个文件，git 不会把整个目录当成忽略的列出来 */
    async function trackedInside(folder: string) {
      const record = await create();
      ignore();
      write(record, `${folder}/keep.js`, "keep\n");
      await git(record.path, "add", ".");
      const tip = await (async () => {
        await git(record.path, "commit", "-m", "keep");
        return git(record.path, "rev-parse", "HEAD");
      })();
      await git(repo, "merge", "--ff-only", record.branch);
      return { record, tip, inside: path.join(record.path, folder) };
    }

    it.each([
      ["edited", "dist"],
      ["with its .git elsewhere", "dist"],
      ["bare", "dist"],
      ["with nothing to commit", "dist"],
      ["with nothing to commit", "packages/tool"],
    ])("never deletes a repository Git does not mention (%s, in %s)", async (kind, folder) => {
      const { record, tip, inside } = await trackedInside(folder);
      if (kind !== "with nothing to commit") ignore("dist/");
      if (kind === "bare") await git(inside, "init", "--quiet", "--bare", ".");
      else {
        const separate = path.join(root, "separate.git");
        await git(
          inside,
          "init",
          "--quiet",
          ...(kind === "edited"
            ? []
            : kind.startsWith("with its")
              ? ["--separate-git-dir", separate]
              : []),
        );
        await git(inside, "config", "user.email", "test@example.invalid");
        await git(inside, "config", "user.name", "Test");
        await commitFile(inside, "keep.js", "keep\n", "only in here");
        if (kind !== "with nothing to commit") {
          await commitFile(inside, "work.js", "one\n");
          writeFileSync(path.join(inside, "work.js"), "not committed\n");
        }
      }
      expect(await git(record.path, "status", "--porcelain")).toBe("");
      expect(await status(record)).toMatchObject({ merged: true, ignored: true, removable: false });
      await survivesCleanup(record, tip);
      await expect(manager.leftoversPreview(repo, record.path)).rejects.toThrow("另一个 Git 仓库");
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      await git(path.join(directory, folder), "init", "--quiet");
      await expect(manager.manualPreview(repo, directory)).rejects.toThrow("另一个 Git 仓库");
      expect(await manager.manual(repo)).toMatchObject([{ ignored: true }]);
    });

    it("notices a repository that appears where only tracked files are, half way", async () => {
      const { record, inside } = await trackedInside("packages/tool");
      ignore("dist/");
      write(record, "dist/index.js");
      const fired = whenDeleting(() =>
        execFileSync("git", ["init", "--quiet"], { cwd: inside, stdio: "pipe" }),
      );
      await expect(manager.remove(repo, { path: record.path })).rejects.toThrow("packages/tool");
      expect(fired()).toBe(true);
      expect(existsSync(path.join(inside, ".git/HEAD"))).toBe(true);
      expect(await branchExists(record.branch)).toBe(true);
    });

    it("does not mistake a bare repository kept as test data for somebody's work", async () => {
      const record = await create();
      ignore();
      await git(record.path, "init", "--quiet", "--bare", path.join(record.path, "fixtures/a.git"));
      write(record, "fixtures/a.git/refs/heads/.keep");
      write(record, "fixtures/a.git/objects/.keep");
      await git(record.path, "add", ".");
      await git(record.path, "commit", "-m", "fixtures");
      await git(repo, "merge", "--ff-only", record.branch);
      expect(await status(record)).toMatchObject({ merged: true, removable: true });
      await manager.remove(repo, { path: record.path });
      expect(existsSync(record.path)).toBe(false);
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
      const unlink = vi.spyOn(userFs, "unlinkSync");
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      // 末次核对还会回收临时索引。工作树里只有未跟踪的构建产物由 Hive 自行删除。
      const removed = unlink.mock.calls.map(([file]) => String(file));
      const checkoutFiles = removed.filter(
        (file) =>
          !(
            path.dirname(path.dirname(file)) === path.resolve(tmpdir()) &&
            path.basename(path.dirname(file)).startsWith("hive-index-") &&
            path.basename(file) === "index"
          ),
      );
      expect(checkoutFiles.map((file) => path.basename(file))).toEqual(["other.js"]);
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

    it.each(["managed", "manual"])(
      "does not take a zero-line result from a different main branch (%s, #5645)",
      async (kind) => {
        const directory =
          kind === "manual" ? await manualWorktree("other", "-b", "other") : (await create()).path;
        const remote = await manualWorktree("remote", "-b", "remote");
        await partlyPicked(directory);
        await commitFile(remote, "a.txt", "a\nmore\n");
        const tip = await commitFile(remote, "b.txt", "b\nmore\n");
        await git(repo, "update-ref", "refs/remotes/origin/main", tip);
        const preview =
          kind === "managed"
            ? await manager.discardPreview(repo, directory)
            : await manager.manualPreview(repo, directory);
        expect(preview).toMatchObject({
          equivalent: 1,
          commits: [{ subject: "B" }],
          unmatched: { target: "main", total: 1, files: [{ path: "b.txt" }] },
        });
      },
    );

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
        const lstat = userFs.lstatSync;
        vi.spyOn(userFs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) => {
          const result = lstat(...args);
          if (armed && ++looks === 36) writeFileSync(file, "late\n");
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
        whenDeleting(() =>
          kind === "a repository" ? mkdirSync(late) : writeFileSync(late, "late\n"),
        );
        await expect(removeManual(directory, confirmation)).rejects.toThrow("删到一半停下");
        expect(existsSync(late)).toBe(true);
        expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
        expect(await branchExists("fix/by-hand")).toBe(true);
      },
    );

    it.each(["dist", "dist/deep"])(
      "stays inside the worktree when %s is swapped for a link half way",
      async (swapped) => {
        ignore("dist/");
        const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
        const outside = path.join(root, "outside");
        const inside = path.join(directory, "dist/deep");
        for (const folder of [outside, inside]) mkdirSync(folder, { recursive: true });
        const names = Array.from({ length: 120 }, (_, index) => `${index}.js`);
        for (const name of names) {
          writeFileSync(path.join(inside, name), "built\n");
          writeFileSync(path.join(outside, name), "keep\n");
        }
        mkdirSync(path.join(outside, "deep"));
        for (const name of names) writeFileSync(path.join(outside, "deep", name), "keep\n");
        const { confirmation } = await manager.manualPreview(repo, directory);
        const home = process.cwd();
        const fired = whenDeleting(() => {
          renameSync(path.join(directory, swapped), path.join(directory, "moved"));
          symlinkSync(outside, path.join(directory, swapped));
        });
        await expect(removeManual(directory, confirmation)).rejects.toThrow("删到一半停下");
        expect(fired()).toBe(true);
        expect(readdirSync(outside)).toHaveLength(121);
        expect(readdirSync(path.join(outside, "deep"))).toHaveLength(120);
        expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
        expect(await branchExists("fix/by-hand")).toBe(true);
        expect(process.cwd()).toBe(home);
      },
    );

    it.each([
      [10, "linked back"],
      [120, "linked back"],
      [10, "replaced by another directory"],
    ])(
      "stops at once when the directory it is deleting (%i files) was moved out and %s",
      async (count, how) => {
        ignore("dist/");
        const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
        const dist = path.join(directory, "dist");
        const saved = path.join(root, "saved");
        const other = path.join(root, "other");
        for (const folder of [dist, other]) {
          mkdirSync(folder);
          for (let index = 0; index < count; index++)
            writeFileSync(path.join(folder, `${index}.js`), "");
        }
        const { confirmation } = await manager.manualPreview(repo, directory);
        const fired = whenDeleting(() => {
          renameSync(dist, saved);
          if (how === "linked back") symlinkSync(saved, dist);
          else renameSync(other, dist);
        });
        await expect(removeManual(directory, confirmation)).rejects.toThrow("删到一半停下");
        expect(fired()).toBe(true);
        // 挪走之前删掉的那一个之外，一个都不能少
        expect(readdirSync(saved)).toHaveLength(count - 1);
        if (how !== "linked back") expect(readdirSync(dist)).toHaveLength(count);
        expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
      },
    );

    it.each(["before the first file", "after the first file"])(
      "never touches the main checkout when the whole directory is swapped for a link to it (%s)",
      async (when) => {
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        mkdirSync(path.join(repo, "dist"));
        await commitFile(repo, "dist/index.js", "tracked on main\n");
        ignore("dist/");
        writeFileSync(path.join(repo, "dist/index.js"), "not committed yet\n");
        mkdirSync(path.join(record.path, "dist"));
        for (const name of ["a.js", "index.js"])
          writeFileSync(path.join(record.path, "dist", name), "built\n");
        const moved = path.join(root, "moved");
        const swap = () => {
          renameSync(record.path, moved);
          symlinkSync(repo, record.path);
        };
        if (when === "after the first file") whenDeleting(swap);
        else {
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            swap();
            return original(...args);
          });
        }
        manager.setAutoCleanup("general", true);
        await manager.scan();
        expect(readFileSync(path.join(repo, "dist/index.js"), "utf8")).toBe("not committed yet\n");
        expect(existsSync(path.join(repo, "first.txt"))).toBe(true);
        expect(existsSync(path.join(moved, "feature.txt"))).toBe(true);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        // 换回来以后还是原来那条任务线，照常能用
        rmSync(record.path);
        renameSync(moved, record.path);
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      },
    );

    it.each([
      ["cleaning up", "moved into its place"],
      ["cleaning up", "linked from its place"],
      ["discarding", "moved into its place"],
      ["discarding", "linked from its place"],
    ])(
      "never touches another clone when, while %s, it is %s before the final checks",
      async (action, how) => {
        ignore("dist/");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        if (action === "cleaning up") await git(repo, "merge", "--ff-only", record.branch);
        const linked = how === "linked from its place";
        const gitDir = await git(record.path, "rev-parse", "--absolute-git-dir");
        const pointer = readFileSync(path.join(record.path, ".git"));
        const clone = path.join(root, "clone");
        await git(root, "clone", "--quiet", "--branch", record.branch, repo, clone);
        writeFileSync(path.join(clone, ".git/info/exclude"), "dist/\n");
        for (const [cwd, file] of [
          [record.path, "built.js"],
          [clone, "keep.js"],
        ] as const) {
          mkdirSync(path.join(cwd, "dist"));
          writeFileSync(path.join(cwd, "dist", file), "x\n");
        }
        const preview =
          action === "discarding" ? await manager.discardPreview(repo, record.path) : undefined;
        const moved = path.join(root, "moved");
        const target = internals<{ changes: (...args: unknown[]) => Promise<unknown> }>();
        const changes = target.changes.bind(manager);
        let swapped = false;
        vi.spyOn(target, "changes").mockImplementation(async (...args) => {
          if (args[2] === true && !swapped) {
            swapped = true;
            renameSync(record.path, moved);
            if (linked) symlinkSync(clone, record.path);
            else renameSync(clone, record.path);
          }
          return changes(...args);
        });
        const removal = preview
          ? manager.discard(repo, {
              path: record.path,
              expectedCommit: tip,
              confirmation: preview.confirmation,
              by: "Alice",
            })
          : manager.remove(repo, { path: record.path });
        // 末级是软链时，反向登记已经无法核实。直接移入的目录在核对文件身份时才被拦住。
        await expect(removal).rejects.toMatchObject(
          linked
            ? {
                code: "WORKTREE_IDENTITY",
                text: { key: "error.worktree.unverifiedMarker", params: { path: record.path } },
              }
            : { code: "WORKTREE_UNSAFE" },
        );
        expect(swapped).toBe(true);
        if (linked) expect(realpathSync.native(record.path)).toBe(clone);
        expect(readFileSync(path.join(record.path, "dist/keep.js"), "utf8")).toBe("x\n");
        expect(existsSync(path.join(record.path, ".git/HEAD"))).toBe(true);
        expect(await git(record.path, "rev-parse", "HEAD")).toBe(tip);
        for (const cwd of [record.path, moved])
          expect(readFileSync(path.join(cwd, "feature.txt"), "utf8")).toBe("done\n");
        expect(readFileSync(path.join(moved, "dist/built.js"), "utf8")).toBe("x\n");
        expect(readFileSync(path.join(moved, ".git"))).toEqual(pointer);
        expect(readFileSync(path.join(gitDir, "superhive-id"), "utf8")).toBe(record.id);
        expect(existsSync(path.join(gitDir, "index"))).toBe(true);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      },
    );

    describe("build output that becomes somebody else's while it is being deleted", () => {
      const names = Array.from({ length: 10 }, (_, index) => `00${index}.js`);
      const fill = (directory: string, content: string) => {
        mkdirSync(directory, { recursive: true });
        for (const name of names) writeFileSync(path.join(directory, name), content);
      };
      const mine = (directory: string) =>
        names.filter((name) => {
          const file = path.join(directory, name);
          return existsSync(file) && readFileSync(file, "utf8") === "mine\n";
        });
      const init = (directory: string) =>
        execFileSync("git", ["init", "--quiet", directory], { stdio: "ignore" });

      /** 已合入的任务线，output 里是能重新生成的文件。listed：里面还跟踪着一个文件，git 只能逐个列出其余的 */
      async function built(output: string, listed: boolean) {
        ignore("dist/**/*.js", ...(listed ? [] : ["dist/"]));
        const record = await create();
        if (listed) {
          mkdirSync(path.join(record.path, "dist"));
          await commitFile(record.path, "dist/anchor.txt", "tracked\n");
          await git(repo, "merge", "--ff-only", record.branch);
        }
        fill(path.join(record.path, output), "built\n");
        return { record, inside: path.join(record.path, output) };
      }
      async function stopped(record: ManagedWorktree, change: () => unknown) {
        const fired = whenDeleting(change);
        await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(fired()).toBe(true);
        expect(await branchExists(record.branch)).toBe(true);
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      }

      it.each([true, false])(
        "leaves a directory put in its place alone (listed: %s)",
        async (listed) => {
          const { record, inside } = await built("dist", listed);
          const other = path.join(root, "other");
          const saved = path.join(root, "saved");
          fill(other, "mine\n");
          await stopped(record, () => {
            renameSync(inside, saved);
            renameSync(other, inside);
          });
          expect(mine(inside)).toHaveLength(10);
          expect(readdirSync(saved).filter((name) => name.endsWith(".js"))).toHaveLength(9);
        },
      );

      it.each([
        ["dist", "dist", true],
        ["dist", "dist", false],
        ["dist/deep", "dist", true],
        ["dist/deep", "dist", false],
      ])(
        "stops when files in %s now belong to a repository in %s (listed: %s)",
        async (at, top, listed) => {
          const { record, inside } = await built(at, listed);
          await stopped(record, () => {
            init(path.join(record.path, top));
            for (const name of readdirSync(inside).filter((item) => names.includes(item)))
              writeFileSync(path.join(inside, name), "mine\n");
          });
          expect(mine(inside)).toHaveLength(9);
        },
      );

      it.each([
        ["the whole worktree", "dist", "", true],
        ["the whole worktree", "dist/deep", "", false],
        ["the directory above", "dist/deep", "dist", true],
        ["the directory above", "dist/deep", "dist", false],
      ])(
        "stops when %s was replaced and %s moved back into it (inside: %s, listed: %s)",
        async (_, output, replaced, listed) => {
          const { record, inside } = await built(output, listed);
          const saved = path.join(root, "saved");
          const place = path.join(record.path, replaced);
          await stopped(record, () => {
            renameSync(place, saved);
            mkdirSync(path.dirname(inside), { recursive: true });
            if (!replaced) init(record.path);
            renameSync(path.join(saved, path.relative(place, inside)), inside);
            for (const name of readdirSync(inside).filter((item) => names.includes(item)))
              writeFileSync(path.join(inside, name), "mine\n");
          });
          expect(mine(inside)).toHaveLength(9);
        },
      );

      it.each(["refs/heads", "refs/heads/team", "objects/pack"])(
        "stops when dist becomes a bare repository that owns %s",
        async (owned) => {
          const { record, inside } = await built(`dist/${owned}`, false);
          await stopped(record, () => {
            execFileSync("git", ["init", "--quiet", "--bare", path.join(record.path, "dist")]);
            for (const name of names) writeFileSync(path.join(inside, name), "mine\n");
          });
          expect(mine(inside)).toHaveLength(10);
        },
      );

      it("leaves a directory it has not come to yet alone when it was replaced", async () => {
        const { record, inside } = await built("dist/a", false);
        const later = path.join(record.path, "dist/z");
        fill(later, "built\n");
        await stopped(record, () => {
          rmSync(later, { recursive: true });
          fill(later, "mine\n");
        });
        expect(existsSync(inside)).toBe(false);
        expect(mine(later)).toHaveLength(10);
      });

      it.each(["automatically", "by the owner", "by the owner with a listed file", "by hand"])(
        "stops when the folder around the worktree was moved away and linked back (%s)",
        async (how) => {
          ignore("dist/", ".env.local");
          const record = how === "by hand" ? undefined : await create();
          const directory =
            record?.path ?? (await manualWorktree("around/by-hand", "-b", "fix/by-hand"));
          const branch = record?.branch ?? "fix/by-hand";
          await commitFile(directory, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", branch);
          const inside = path.join(directory, "dist/deep");
          fill(inside, "built\n");
          const local = path.join(directory, ".env.local");
          if (how.includes("listed")) writeFileSync(local, "KEY=1\n");
          const listed = record
            ? await manager.leftoversPreview(repo, directory)
            : { headCommit: "", leftovers: { confirmation: "" } };
          const manual = record ? undefined : await manager.manualPreview(repo, directory);
          const around = path.dirname(directory);
          const saved = path.join(root, "saved");
          const fired = whenDeleting(() => {
            renameSync(around, saved);
            symlinkSync(saved, around);
            for (const name of readdirSync(inside))
              writeFileSync(path.join(inside, name), "mine\n");
            if (existsSync(local)) writeFileSync(local, "KEY=mine\n");
          });
          if (how === "automatically") {
            manager.setAutoCleanup("general", true);
            await manager.scan();
          } else
            await expect(
              manual
                ? removeManual(directory, manual.confirmation)
                : manager.remove(repo, {
                    path: directory,
                    ...(how.includes("listed")
                      ? {
                          expectedCommit: listed.headCommit,
                          leftovers: listed.leftovers.confirmation,
                        }
                      : {}),
                  }),
            ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(fired()).toBe(true);
          expect(mine(inside)).toHaveLength(9);
          if (how.includes("listed")) expect(readFileSync(local, "utf8")).toBe("KEY=mine\n");
          expect(existsSync(path.join(directory, "feature.txt"))).toBe(true);
          expect(await branchExists(branch)).toBe(true);
        },
      );

      it("still finishes with names macOS can spell in two ways", async () => {
        const { record } = await built("dist/caf\u00e9/e\u0301t\u00e9", false);
        fill(path.join(record.path, "dist/cafe\u0301/more"), "built\n");
        expect(await manager.remove(repo, { path: record.path })).toMatchObject({ removed: true });
        expect(existsSync(record.path)).toBe(false);
      });

      it.each(["dist/Cookies", "dist/Cache", "dist/sub/Cookies", "node_modules/p/Cache"])(
        "keeps %s when the owner agreed to delete it and it was closed with new records",
        async (name) => {
          ignore("dist/", "node_modules/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "000.js"), "x\n");
          const live = new Database(file);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('before')");
          const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
          expect(leftovers).toMatchObject({ files: 3 });
          const fired = whenDeleting(() => {
            live.exec("INSERT INTO notes VALUES ('while deleting')");
            live.close();
          });
          await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(fired()).toBe(true);
          expect(existsSync(`${file}-wal`)).toBe(false);
          const reopened = new Database(file, { readonly: true });
          const count = reopened.prepare("SELECT count(*) AS count FROM notes").get();
          reopened.close();
          expect(count).toEqual({ count: 2 });
        },
      );

      it.each(["dist/Cookies", "dist/Cache", "node_modules/p/Cache"])(
        "keeps all of %s when it is first written to as a database at that moment",
        async (name) => {
          ignore("dist/", "node_modules/");
          const record = await create();
          const file = path.join(record.path, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "000.js"), "x\n");
          writeFileSync(file, "");
          const live = new Database(file);
          try {
            await stopped(record, () => {
              live.pragma("journal_mode = WAL");
              live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
              live.exec("INSERT INTO notes VALUES ('two')");
            });
            for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(file + suffix)).toBe(true);
          } finally {
            live.close();
          }
          const reopened = new Database(file, { readonly: true });
          const count = reopened.prepare("SELECT count(*) AS count FROM notes").get();
          reopened.close();
          expect(count).toEqual({ count: 2 });
        },
      );

      it.each(
        ["dist/sub/Cookies", "dist/Cookies", "dist/Cache", "node_modules/p/Cache"].flatMap((name) =>
          ["while it was being deleted", "after its files were listed", "before anyone looked"].map(
            (when) => [name, when] as const,
          ),
        ),
      )("still keeps %s on later scans when it was closed %s", async (name, when) => {
        ignore("dist/", "node_modules/");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const file = path.join(record.path, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(path.join(path.dirname(file), "000.js"), "x\n");
        const live = new Database(file);
        live.pragma("journal_mode = WAL");
        live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('before')");
        const finish = () => {
          live.exec("INSERT INTO notes VALUES ('later')");
          live.close();
        };
        if (when !== "before anyone looked") {
          const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
          expect(leftovers).toMatchObject({ files: 3 });
          if (when === "while it was being deleted") {
            const fired = whenDeleting(finish);
            await expect(
              manager.remove(repo, {
                path: record.path,
                expectedCommit: headCommit,
                leftovers: leftovers.confirmation,
              }),
            ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(fired()).toBe(true);
          }
        }
        if (live.open) finish();
        expect(readdirSync(path.dirname(file))).not.toContain(`${path.basename(file)}-wal`);
        expect(await status(record)).toMatchObject({
          ignored: true,
          ignoredFiles: [name],
          removable: false,
        });
        await survivesCleanup(record, tip);
        await manager.close();
        manager = new WorktreeManager({ database, activeInvocations: () => [], statusCacheMs: 0 });
        await survivesCleanup(record, tip);
        const reopened = new Database(file, { readonly: true });
        const count = reopened.prepare("SELECT count(*) AS count FROM notes").get();
        reopened.close();
        expect(count).toEqual({ count: 2 });
      });

      it.each([
        "dist/Cache.json",
        "dist/data.js",
        "dist/main.ts",
        "dist/doc.yaml",
        "dist/history.md",
        "node_modules/p/cache.map",
        "node_modules/p/index.d.ts",
      ])("keeps a closed database called %s, and says what it is", async (name) => {
        ignore("dist/", "node_modules/");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const file = path.join(record.path, name);
        mkdirSync(path.dirname(file), { recursive: true });
        // 大小碰巧也是整页的普通文件，不能跟着算
        writeFileSync(path.join(path.dirname(file), "000.js"), Buffer.alloc(4096, "x"));
        const live = new Database(file);
        live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
        live.close();
        expect(await status(record)).toMatchObject({ ignoredFiles: [name], removable: false });
        const { leftovers } = await manager.leftoversPreview(repo, record.path);
        expect(leftovers).toMatchObject({ files: 1, sensitive: [name] });
        await survivesCleanup(record, tip);
        const reopened = new Database(file, { readonly: true });
        expect(reopened.prepare("SELECT text FROM notes").all()).toEqual([{ text: "one" }]);
        reopened.close();
      });

      const rows = (file: string) => {
        const reopened = new Database(file, { readonly: true });
        try {
          expect(reopened.pragma("integrity_check", { simple: true })).toBe("ok");
          return reopened.prepare("SELECT text FROM notes").pluck().all();
        } finally {
          reopened.close();
        }
      };

      it.each(
        ["dist/Cookies", "dist/Cache.json", "node_modules/pkg/Cache", "output/data.png"].flatMap(
          (name) => [1, 257].map((extra) => [name, extra] as const),
        ),
      )(
        "keeps the database %s when it is not a whole number of pages (%i more)",
        async (name, extra) => {
          ignore("dist/", "node_modules/", "output/");
          const record = await create();
          const tip = await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const file = path.join(record.path, name);
          mkdirSync(path.dirname(file), { recursive: true });
          let live = new Database(file);
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          live.close();
          appendFileSync(file, "\n".repeat(extra));
          live = new Database(file);
          live.exec("INSERT INTO notes VALUES ('two')");
          live.close();
          expect(statSync(file).size % 512).toBe(extra % 512);
          expect(await status(record)).toMatchObject({ ignoredFiles: [name], removable: false });
          const { leftovers } = await manager.leftoversPreview(repo, record.path);
          expect(leftovers).toMatchObject({ sensitive: [name] });
          await survivesCleanup(record, tip);
          expect(rows(file)).toEqual(["one", "two"]);
        },
      );

      it.each(["dist", "output", "node_modules/pkg"])(
        "keeps a database called .DS_Store in %s/ that was written to after the owner agreed",
        async (at) => {
          ignore("dist/", "node_modules/", "output/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, at, ".DS_Store");
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "000.png"), "x\n");
          const live = new Database(file);
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
          expect(leftovers).toMatchObject({ sensitive: [`${at}/.DS_Store`] });
          const fired = whenDeleting(() => {
            live.exec("INSERT INTO notes VALUES ('two')");
            live.close();
          });
          await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(fired()).toBe(true);
          expect(rows(file)).toEqual(["one", "two"]);
        },
      );

      it.each(["dist", "output", "vendor"])(
        "does not mind Finder rewriting its own .DS_Store in %s/ meanwhile",
        async (at) => {
          ignore("dist/", "output/", "vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, at, ".DS_Store");
          mkdirSync(path.dirname(file));
          writeFileSync(path.join(path.dirname(file), "000.png"), "x\n");
          writeFileSync(file, Buffer.alloc(6148, "Bud1"));
          const { confirmation } = await manager.manualPreview(repo, directory);
          const fired = whenDeleting(() => writeFileSync(file, Buffer.alloc(6148, "Bud2")));
          expect(await removeManual(directory, confirmation)).toMatchObject({ removed: true });
          expect(fired()).toBe(true);
        },
      );

      it.each(
        ["dist/pkg/Cache.json", "node_modules/pkg/Cache", "output/pkg/data.png"].flatMap((name) =>
          ["was gone", "was another folder", "was too short to tell"].map(
            (what) => [name, what] as const,
          ),
        ),
      )(
        "does not take the database %s for a plain file because its folder %s for a moment",
        async (name, what) => {
          ignore("dist/", "node_modules/", "output/");
          const record = await create();
          const tip = await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const file = path.join(record.path, name);
          const folder = path.dirname(file);
          const away = path.join(root, "away");
          mkdirSync(folder, { recursive: true });
          const live = new Database(file);
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one'), ('two')");
          live.close();
          // 正要打开的时候，打包把整个文件夹挪走了；看完又原样挪回来，里面的文件没人动过
          const open = userFs.open;
          let moved = false;
          const spy = vi.spyOn(userFs, "open").mockImplementation(((
            at: string,
            flags: string,
            done: (error: NodeJS.ErrnoException | null, fd: number) => void,
          ) => {
            if (at === file && !moved) {
              moved = true;
              renameSync(folder, away);
              if (what !== "was gone") {
                mkdirSync(folder);
                const size = what.includes("short")
                  ? 4
                  : statSync(path.join(away, path.basename(file))).size;
                writeFileSync(file, Buffer.alloc(size, "x"));
              }
            }
            open(at, flags, done);
          }) as typeof open);
          await status(record);
          spy.mockRestore();
          expect(moved).toBe(true);
          if (what !== "was gone") rmSync(folder, { recursive: true });
          renameSync(away, folder);
          expect(rows(file)).toEqual(["one", "two"]);
          const { leftovers } = await manager.leftoversPreview(repo, record.path);
          expect(leftovers).toMatchObject({ files: 1, sensitive: [name] });
          await survivesCleanup(record, tip);
          expect(rows(file)).toEqual(["one", "two"]);
        },
      );

      it.each(["dist/data.js", "node_modules/pkg/data.js", "output/data.png"])(
        "opens %s only once, until it changes",
        async (name) => {
          ignore("dist/", "node_modules/", "output/");
          const record = await create();
          const tip = await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const file = path.join(record.path, name);
          mkdirSync(path.dirname(file), { recursive: true });
          const seed = path.join(root, "seed.db");
          const live = new Database(seed);
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          live.close();
          const { size } = statSync(seed);
          writeFileSync(file, Buffer.alloc(size, "x"));
          const time = new Date(Date.now() - 60_000);
          utimesSync(file, time, time);
          const opened = vi.spyOn(userFs, "open");
          const times = () => opened.mock.calls.filter(([at]) => at === file).length;
          // 刚写好的，马上再改一次可能还是同一个时间：先不记
          expect(await status(record)).toMatchObject({ removable: true });
          expect(await status(record)).toMatchObject({ removable: true });
          expect(times()).toBe(2);
          later();
          expect(await status(record)).toMatchObject({ removable: true });
          expect(times()).toBe(3);
          expect(await status(record)).toMatchObject({ removable: true });
          expect(times()).toBe(3);
          // 换成一样大、修改时间也一样的数据库，还是同一个文件
          writeFileSync(file, readFileSync(seed));
          utimesSync(file, time, time);
          expect(await status(record)).toMatchObject({ ignoredFiles: [name], removable: false });
          await survivesCleanup(record, tip);
          expect(rows(file)).toEqual(["one"]);
        },
      );

      it.each(["was gone", "was another file", "was too short to tell"])(
        "leaves a database alone when it %s for a moment while deleting",
        async (what) => {
          const { record } = await built("dist", false);
          const tip = await git(record.path, "rev-parse", "HEAD");
          const file = path.join(record.path, "dist/late.js");
          const [away, decoy] = [path.join(root, "away"), path.join(root, "decoy")];
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            // 核对完才建出来的，正要打开看的时候又被挪开了一下
            const live = new Database(file);
            live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
            live.close();
            const size = what.includes("short") ? 4 : statSync(file).size;
            writeFileSync(decoy, Buffer.alloc(size, "x"));
            return original(...args);
          });
          const open = userFs.openSync;
          let moved = 0;
          vi.spyOn(userFs, "openSync").mockImplementation(((at: string, ...rest: ["r"]) => {
            if (path.basename(String(at)) !== "late.js") return open(at, ...rest);
            if (!existsSync(decoy)) return open(at, ...rest);
            moved++;
            renameSync(file, away);
            if (what !== "was gone") renameSync(decoy, file);
            try {
              return open(at, ...rest);
            } finally {
              renameSync(away, file);
            }
          }) as typeof open);
          await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(moved).toBeGreaterThan(0);
          vi.restoreAllMocks();
          expect(rows(file)).toEqual(["one"]);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        },
      );

      const makeDatabase = (file: string) => {
        const live = new Database(file);
        live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
        live.close();
      };

      it.each([
        ["managed", "dist/Cache.json", "was gone"],
        ["managed", "node_modules/pkg/Cache", "was another one"],
        ["managed", "output/data.png", "was gone"],
        ["manual", "dist/Cache.json", "was another one"],
        ["manual", "vendor/cache.js", "was gone"],
        ["discard", "dist/Cache.json", "was gone"],
        ["discard", "vendor/cache.js", "was another one"],
      ])(
        "gives no list for a %s worktree when the folder of %s %s for a moment (rd-codex #5297)",
        async (kind, name, what) => {
          ignore("dist/", "node_modules/", "output/", "vendor/");
          const record = kind === "manual" ? undefined : await create();
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          if (kind === "discard") await commitFile(directory, "feature.txt", "not merged\n");
          const file = path.join(directory, name);
          const [folder, away] = [path.dirname(file), path.join(root, "away")];
          mkdirSync(folder, { recursive: true });
          makeDatabase(file);
          const decoy = path.join(root, "decoy");
          mkdirSync(decoy);
          writeFileSync(path.join(decoy, path.basename(file)), Buffer.alloc(8192, "x"));
          const preview = async () =>
            kind === "managed"
              ? (await manager.leftoversPreview(repo, directory)).leftovers
              : kind === "manual"
                ? (await manager.manualPreview(repo, directory)).leftovers
                : (await manager.discardPreview(repo, directory)).leftovers;
          // 第一次看，是找有哪些文件要列；再往后是给清单认数据库
          const open = userFs.open;
          let opened = 0;
          vi.spyOn(userFs, "open").mockImplementation(((
            at: string,
            flags: string,
            done: (error: NodeJS.ErrnoException | null, opened: number) => void,
          ) => {
            const listing = name.startsWith("vendor/") ? 1 : 2;
            if (path.basename(at) !== path.basename(file) || ++opened < listing)
              return open(at, flags, done);
            renameSync(folder, away);
            if (what === "was another one") renameSync(decoy, folder);
            open(at, flags, (error, descriptor) => {
              if (what === "was another one") renameSync(folder, decoy);
              renameSync(away, folder);
              done(error, descriptor);
            });
          }) as typeof open);
          await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(opened).toBeGreaterThan(name.startsWith("vendor/") ? 0 : 1);
          vi.restoreAllMocks();
          expect(await preview()).toMatchObject({ sensitive: [name] });
          expect(rows(file)).toEqual(["one"]);
        },
      );

      it.each(
        (["automatically", "by hand", "a manual one"] as const).flatMap((how) =>
          (
            ["while it was read", "right after it was read", "when it needed no reading"] as const
          ).map((when) => [how, when] as const),
        ),
      )(
        "keeps a database that took a file's place, deleting %s, %s (rd-codex #5297)",
        async (how, when) => {
          ignore("dist/");
          const record = how === "a manual one" ? undefined : await create();
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          if (record) {
            await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const file = path.join(directory, "dist/Cache.json");
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, Buffer.alloc(8192, "x"));
          const next = path.join(root, "next.json");
          makeDatabase(next);
          if (when === "when it needed no reading") later();
          const preview = record ? undefined : await manager.manualPreview(repo, directory);
          let descriptor: number | undefined;
          const swap = () => {
            if (existsSync(next)) renameSync(next, file);
          };
          const { openSync, readSync, closeSync, lstatSync } = userFs;
          if (when === "when it needed no reading")
            vi.spyOn(userFs, "lstatSync").mockImplementation(((at: string, options: object) => {
              const info = lstatSync(at, options);
              if (String(at).endsWith("/Cache.json")) swap();
              return info;
            }) as typeof lstatSync);
          vi.spyOn(userFs, "openSync").mockImplementation(((at: string, flags: string) => {
            const opened = openSync(at, flags);
            if (String(at).endsWith("/Cache.json")) descriptor ??= opened;
            return opened;
          }) as typeof openSync);
          vi.spyOn(userFs, "readSync").mockImplementation(((opened: number, ...rest: [Buffer]) => {
            if (opened === descriptor && when === "while it was read") swap();
            return readSync(opened, ...rest);
          }) as typeof readSync);
          vi.spyOn(userFs, "closeSync").mockImplementation((opened) => {
            closeSync(opened);
            if (opened === descriptor && when === "right after it was read") swap();
          });
          if (how === "automatically") {
            manager.setAutoCleanup("general", true);
            await manager.scan();
            await manager.scan();
          } else
            await expect(
              preview
                ? removeManual(directory, preview.confirmation)
                : manager.remove(repo, { path: directory }),
            ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(existsSync(next)).toBe(false);
          vi.restoreAllMocks();
          expect(rows(file)).toEqual(["one"]);
        },
      );

      it.each(["managed", "manual"])(
        "keeps a database the main checkout only has together with a log (%s) (rd-codex #5322)",
        async (kind) => {
          ignore("node_modules/");
          const [name, own] = [
            "node_modules/p/cache.db",
            path.join(repo, "node_modules/p/cache.db"),
          ];
          mkdirSync(path.dirname(own), { recursive: true });
          let live = new Database(own);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('old')");
          live.close();
          const record = kind === "managed" ? await create() : undefined;
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          let tip = "";
          if (record) {
            tip = await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const file = path.join(directory, name);
          mkdirSync(path.dirname(file), { recursive: true });
          copyFileSync(own, file);
          const look = async () =>
            record
              ? (await manager.leftoversPreview(repo, directory)).leftovers
              : (await manager.manualPreview(repo, directory)).leftovers;
          live = new Database(own);
          live.exec("UPDATE notes SET text = 'new'");
          try {
            expect(readFileSync(own).equals(readFileSync(file))).toBe(true);
            expect(await look()).toMatchObject({ sensitive: [name] });
            if (record) await survivesCleanup(record, tip);
          } finally {
            live.close();
          }
          expect(rows(own)).toEqual(["new"]);
          expect(rows(file)).toEqual(["old"]);
        },
      );

      it.each(
        (
          [
            ["a closed one", "Cache.db"],
            ["a closed one", "Cache"],
            ["a closed one", "cache.js"],
            ["one with its log under another name", "Cache.db"],
            ["one with its log under another name", "Cache"],
            ["one that DuckDB wrote", "Cache"],
            ["one nobody can recognise", "Cache.db"],
            ["a log of its own", "Cache-wal"],
          ] as const
        ).flatMap((what) =>
          (["managed", "manual"] as const).map((kind) => [...what, kind] as const),
        ),
      )(
        "never takes a database for a copy of the main checkout's, %s called %s (%s) (rd-codex #5352)",
        async (what, called, kind) => {
          ignore("node_modules/");
          const name = `node_modules/p/${called}`;
          const own = path.join(repo, name);
          mkdirSync(path.dirname(own), { recursive: true });
          let live: Database.Database | undefined;
          if (what === "a closed one") makeDatabase(own);
          else if (what === "one with its log under another name") {
            // 日志跟着打开时用的名字走：main 里这个名字旁边什么都没有
            const other = path.join(root, "other.db");
            live = new Database(other);
            live.pragma("journal_mode = WAL");
            live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
            live.pragma("wal_checkpoint(TRUNCATE)");
            linkSync(other, own);
            live.exec("INSERT INTO notes VALUES ('two')");
          } else if (what === "one that DuckDB wrote")
            writeFileSync(
              own,
              Buffer.concat([Buffer.alloc(8, 1), Buffer.from("DUCK"), Buffer.alloc(4096)]),
            );
          else writeFileSync(own, "shipped\n");
          const record = kind === "managed" ? await create() : undefined;
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          let tip = "";
          if (record) {
            tip = await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const file = path.join(directory, name);
          mkdirSync(path.dirname(file), { recursive: true });
          copyFileSync(own, file);
          try {
            if (record) {
              expect(await status(record)).toMatchObject({
                removable: false,
                ignoredFiles: [name],
              });
              await survivesCleanup(record, tip);
              const { headCommit, leftovers } = await manager.leftoversPreview(repo, directory);
              expect(leftovers).toMatchObject({ sensitive: [name] });
              await manager.remove(repo, {
                path: directory,
                expectedCommit: headCommit,
                leftovers: leftovers.confirmation,
              });
            } else {
              const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
              expect(leftovers).toMatchObject({ sensitive: [name] });
              await removeManual(directory, confirmation);
            }
            // 房主看过、同意了就删，main 那一份不动
            expect(existsSync(directory)).toBe(false);
            expect(existsSync(own)).toBe(true);
          } finally {
            live?.close();
          }
        },
      );

      it.each(["Cache", "Cache.db", "cache.js"])(
        "stops at a database that shows up while deleting, even when the main checkout has the same %s (rd-codex #5352)",
        async (called) => {
          ignore("node_modules/");
          const name = `node_modules/p/${called}`;
          const own = path.join(repo, name);
          mkdirSync(path.dirname(own), { recursive: true });
          makeDatabase(own);
          const record = await create();
          const tip = await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const file = path.join(record.path, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "000.js"), "x\n");
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            copyFileSync(own, file);
            return original(...args);
          });
          await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          vi.restoreAllMocks();
          expect(rows(file)).toEqual(["one"]);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        },
      );

      it.each(
        (
          [
            ["the main checkout's own version", "node_modules/p/.env.local", "KEY=shipped\n"],
            ["ordinary text", "node_modules/p/.env.local", "nothing\n"],
            ["ordinary text", "vendor/data", "nothing\n"],
            ["the main checkout's own version", "node_modules/p/Cache", "database"],
          ] as const
        ).flatMap((what) =>
          (["managed", "manual"] as const).map((kind) => [...what, kind] as const),
        ),
      )(
        "asks again once a confirmed file turned into %s (%s) (rd-codex #5352)",
        async (_what, name, next, kind) => {
          ignore("node_modules/", "vendor/");
          const own = path.join(repo, name);
          if (name.startsWith("node_modules/")) {
            mkdirSync(path.dirname(own), { recursive: true });
            if (next === "database") makeDatabase(own);
            else writeFileSync(own, "KEY=shipped\n");
          }
          const record = kind === "managed" ? await create() : undefined;
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          if (record) {
            await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const file = path.join(directory, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "!first.js"), "x\n");
          if (next === "database") {
            const live = new Database(file);
            live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('mine')");
            live.close();
          } else writeFileSync(file, "KEY=mine\n");
          const change = () =>
            next === "database" ? copyFileSync(own, file) : writeFileSync(file, next);
          let removal: () => Promise<unknown>;
          if (record) {
            const { headCommit, leftovers } = await manager.leftoversPreview(repo, directory);
            expect(leftovers.sensitive).toEqual(name === "vendor/data" ? [] : [name]);
            removal = () =>
              manager.remove(repo, {
                path: directory,
                expectedCommit: headCommit,
                leftovers: leftovers.confirmation,
              });
          } else {
            const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
            expect(leftovers?.sensitive).toEqual(name === "vendor/data" ? [] : [name]);
            removal = () => removeManual(directory, confirmation);
          }
          // 能重新生成的先删，确认过的最后才删：vendor 里没有前者，在动手之前改
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          let changed = false;
          vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            change();
            changed = true;
            return original(...args);
          });
          await expect(removal()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(changed).toBe(true);
          vi.restoreAllMocks();
          if (next === "database") expect(rows(file)).toEqual(["one"]);
          else expect(readFileSync(file, "utf8")).toBe(next);
        },
      );

      it.each(["the log", "the database itself"])(
        "asks again when part of a confirmed database is gone, %s (rd-codex #5352)",
        async (which) => {
          ignore("vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, "vendor/Cache");
          mkdirSync(path.dirname(file));
          writeFileSync(path.join(directory, "vendor/000.txt"), "x\n");
          // 只看文件少没少：内容认不出来的也一样
          for (const suffix of ["", "-wal", "-shm"]) writeFileSync(file + suffix, "before\n");
          const { confirmation } = await manager.manualPreview(repo, directory);
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          const lost = which === "the log" ? `${file}-wal` : file;
          vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            renameSync(lost, path.join(root, "away"));
            return original(...args);
          });
          await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          vi.restoreAllMocks();
          expect(existsSync(path.join(root, "away"))).toBe(true);
          for (const suffix of ["", "-wal", "-shm"])
            expect(existsSync(file + suffix)).toBe(file + suffix !== lost);
        },
      );

      it.each(["Cache.wal.wal", "Cache-wal-wal", "Cache.wal-shm"])(
        "deletes %s left over on its own once the owner agreed (rd-codex #5352)",
        async (name) => {
          ignore("vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          mkdirSync(path.join(directory, "vendor"));
          writeFileSync(path.join(directory, "vendor", name), "left over\n");
          const { confirmation } = await manager.manualPreview(repo, directory);
          await removeManual(directory, confirmation);
          expect(existsSync(directory)).toBe(false);
        },
      );

      describe("one database, whatever its files are called (rd-codex #5464)", () => {
        type Kind = "managed" | "manual";
        const kinds: Kind[] = ["managed", "manual"];
        /** 已合入的任务目录，或者手工建的；review 看清单，remove 照着刚看的清单删 */
        async function reviewing(kind: Kind, ...patterns: string[]) {
          ignore(...patterns);
          const record = kind === "managed" ? await create() : undefined;
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          let tip = "";
          if (record) {
            tip = await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const at = (name: string) => path.join(directory, name);
          const put = (name: string, content: string | Buffer = "x\n") => {
            mkdirSync(path.dirname(at(name)), { recursive: true });
            writeFileSync(at(name), content);
          };
          let remove = (): Promise<unknown> => Promise.reject(new Error("看过清单才能删"));
          const review = async () => {
            if (record) {
              const { headCommit, leftovers } = await manager.leftoversPreview(repo, directory);
              remove = () =>
                manager.remove(repo, {
                  path: directory,
                  expectedCommit: headCommit,
                  ...(leftovers.files ? { leftovers: leftovers.confirmation } : {}),
                });
              return leftovers.sensitive;
            }
            const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
            remove = () => removeManual(directory, confirmation);
            return leftovers?.sensitive ?? [];
          };
          return { record, directory, tip, at, put, review, remove: () => remove() };
        }
        /** 都核对完了，动手删之前 */
        function rightBeforeDeleting(change: () => unknown) {
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          const original = target.removeCheckout.bind(manager);
          vi.spyOn(target, "removeCheckout").mockImplementation((...args) => {
            change();
            return original(...args);
          });
        }
        const away = (file: string) => {
          mkdirSync(path.join(root, "away"), { recursive: true });
          renameSync(file, path.join(root, "away", path.basename(file)));
        };
        const mixed = ["Cache", "cache-shm", "cache-wal"] as const;
        /** 一个还有内容在日志里的数据库，三个文件按 mixed 的名字放好 */
        function scattered(directory: string) {
          const source = path.join(mkdtempSync(path.join(root, "db-")), "Cache");
          const live = new Database(source);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          mkdirSync(directory, { recursive: true });
          ["", "-shm", "-wal"].forEach((suffix, index) =>
            copyFileSync(source + suffix, path.join(directory, mixed[index]!)),
          );
          live.close();
        }

        const folders = ["node_modules/p", "dist", "vendor"];
        const changes = {
          "the database is moved away": ["Cache"],
          "the logs are moved away": ["cache-wal", "cache-shm"],
          "all of it is moved away": [...mixed],
          "a log is written to": [],
        };
        it.each(
          folders.flatMap((folder) =>
            kinds.flatMap((kind) =>
              (Object.keys(changes) as (keyof typeof changes)[]).map(
                (what) => [folder, kind, what] as const,
              ),
            ),
          ),
        )(
          "keeps the rest of a database whose log is spelled differently in %s (%s) when %s",
          async (folder, kind, what) => {
            const { directory, at, put, review, remove } = await reviewing(
              kind,
              "node_modules/",
              "dist/",
              "vendor/",
            );
            scattered(at(folder));
            put(`${folder}/000.js`);
            expect(await review()).toEqual(mixed.map((name) => `${folder}/${name}`));
            rightBeforeDeleting(() => {
              for (const name of changes[what]) away(at(`${folder}/${name}`));
              if (!changes[what].length) appendFileSync(at(`${folder}/cache-wal`), "more");
            });
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            vi.restoreAllMocks();
            expect(existsSync(directory)).toBe(true);
            for (const name of mixed)
              expect(existsSync(at(`${folder}/${name}`))).toBe(
                !(changes[what] as string[]).includes(name),
              );
          },
        );

        it.each(folders.flatMap((folder) => kinds.map((kind) => [folder, kind] as const)))(
          "deletes a database whose log is spelled differently in %s once the owner agreed (%s)",
          async (folder, kind) => {
            const { directory, at, review, remove } = await reviewing(
              kind,
              "node_modules/",
              "dist/",
              "vendor/",
            );
            scattered(at(folder));
            await review();
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );

        it.each(["Cache-WAL", "Cache-Journal", "Cache.WAL", "cache.WAL-wal", "Cache.wal"])(
          "lists both a file nobody can recognise and %s beside it, and never deletes only one",
          async (log) => {
            const { directory, at, put, review, remove } = await reviewing("manual", "dist/");
            put("dist/Cache", "nobody knows\n");
            put(`dist/${log}`, "written just now\n");
            const both = ["dist/Cache", `dist/${log}`].sort();
            expect(await review()).toEqual(both);
            rightBeforeDeleting(() => away(at(`dist/${log}`)));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            vi.restoreAllMocks();
            expect(existsSync(at("dist/Cache"))).toBe(true);
            renameSync(path.join(root, "away", log), at(`dist/${log}`));
            expect(await review()).toEqual(both);
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );

        it.each(
          ["vendor", "output", "node_modules/p", "dist"].flatMap((folder) =>
            (["NFC", "NFD"] as const).map((form) => [folder, form] as const),
          ),
        )(
          "deletes names macOS can spell in two ways once the owner agreed, in %s (%s)",
          async (folder, form) => {
            const { directory, put, review, remove } = await reviewing(
              "manual",
              "vendor/",
              "output/",
              "node_modules/",
              "dist/",
              "*.db*",
            );
            const name = "caf\u00e9".normalize(form);
            const all = [`${folder}/${name}/${name}.db`, `${name}.db`, `${name}.db-WAL`];
            for (const each of all) put(each);
            const composed = (names: string[]) => names.map((each) => each.normalize("NFC")).sort();
            expect(composed(await review())).toEqual(composed(all));
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );

        it("does not mix up files of the same name in different folders", async () => {
          const { directory, at, put, review, remove } = await reviewing("manual", "dist/");
          put("dist/a/Cache", "built\n");
          put("dist/b/cache-wal", "left over\n");
          put("dist/b/foo.js");
          put("dist/b/foo.js-wal/index.js");
          expect(await review()).toEqual(["dist/b/cache-wal"]);
          rightBeforeDeleting(() => writeFileSync(at("dist/a/Cache"), "built again\n"));
          await remove();
          expect(existsSync(directory)).toBe(false);
        });

        it("does not take two files that only differ in case for a database", async () => {
          const { directory, put, review, remove } = await reviewing("manual", "dist/", "vendor/");
          for (const folder of ["dist", "vendor"]) {
            put(`${folder}/README.md`, "one\n");
            put(`${folder}/readme.md`, "two\n");
          }
          expect(await review()).toEqual([]);
          await remove();
          expect(existsSync(directory)).toBe(false);
        });

        const alone = [
          "dist/Cache.wal",
          "dist/Cache.WAL",
          "dist/Cache.wal.wal",
          "node_modules/p/Cache.wal",
          "node_modules/p/cache-WAL",
        ];
        it.each(alone)("asks about %s even when the database itself is gone", async (name) => {
          const { record, tip, directory, put, review, remove } = await reviewing(
            "managed",
            "node_modules/",
            "dist/",
          );
          put(name, "only here\n");
          put(path.join(path.dirname(name), "index.js"));
          expect(await status(record!)).toMatchObject({ removable: false, ignoredFiles: [name] });
          await survivesCleanup(record!, tip);
          expect(await review()).toEqual([name]);
          await remove();
          expect(existsSync(directory)).toBe(false);
        });

        it.each(alone)("asks about %s in a worktree made by hand too", async (name) => {
          const { directory, at, put, review, remove } = await reviewing(
            "manual",
            "node_modules/",
            "dist/",
          );
          put(name, "only here\n");
          expect(await review()).toEqual([name]);
          rightBeforeDeleting(() => writeFileSync(at(name), "changed\n"));
          await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          vi.restoreAllMocks();
          expect(readFileSync(at(name), "utf8")).toBe("changed\n");
          await review();
          await remove();
          expect(existsSync(directory)).toBe(false);
        });

        it.each(alone.flatMap((name) => kinds.map((kind) => [name, kind] as const)))(
          "stops when %s shows up while it is deleting (%s)",
          async (name, kind) => {
            const { directory, at, put, review, remove } = await reviewing(
              kind,
              "node_modules/",
              "dist/",
            );
            put(path.join(path.dirname(name), "000.js"));
            put(path.join(path.dirname(name), "index.js"));
            expect(await review()).toEqual([]);
            const fired = whenDeleting(() => writeFileSync(at(name), "only here\n"));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(fired()).toBe(true);
            vi.restoreAllMocks();
            expect(existsSync(directory)).toBe(true);
            expect(readFileSync(at(name), "utf8")).toBe("only here\n");
          },
        );

        const halves = [
          ["x.tsbuildinfo", "x.tsbuildinfo-wal"],
          ["packages/a/x.tsbuildinfo", "packages/a/X.tsbuildinfo-journal"],
          ["output/shot.png", "output/shot.png-wal"],
          ["output/shot.png", "output/shot.png.wal"],
        ] as const;
        it.each(
          halves.flatMap((names) => kinds.map((kind) => [names[0], names[1], kind] as const)),
        )("lists %s together with %s, and deletes them together (%s)", async (main, log, kind) => {
          const { record, directory, at, put, review, remove } = await reviewing(
            kind,
            "*.tsbuildinfo*",
            "output/",
          );
          put(main, "nobody knows\n");
          put(log, "written just now\n");
          if (record) expect(await status(record)).toMatchObject({ removable: false });
          expect(await review()).toEqual([main, log].sort());
          rightBeforeDeleting(() => writeFileSync(at(main), "changed\n"));
          await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          vi.restoreAllMocks();
          expect([main, log].every((name) => existsSync(at(name)))).toBe(true);
          await review();
          await remove();
          expect(existsSync(directory)).toBe(false);
        });

        it.each(
          (
            [
              ["data.bin", "data.bin-wal", "data.bin?*"],
              ["dist/Cache", "dist/cache-wal", "dist/cache-*"],
              ["dist/Cache-wal", "dist/Cache", "dist/Cache"],
              ["output/shot.png.wal", "output/shot.png", "output/*.png"],
              ["vendor/data-journal", "vendor/data", "vendor/data"],
            ] as const
          ).flatMap((names) => kinds.map((kind) => [...names, kind] as const)),
        )(
          "lists %s from Git together with %s, which it ignores",
          async (tracked, name, pattern, kind) => {
            // 主工作区先有了，任务目录从它建出来就带着
            mkdirSync(path.join(repo, path.dirname(tracked)), { recursive: true });
            await commitFile(repo, tracked, "committed\n");
            const { record, directory, at, put, review, remove } = await reviewing(kind, pattern);
            put(name, "written just now\n");
            if (record) expect(await status(record)).toMatchObject({ removable: false });
            expect(await review()).toEqual([tracked, name].sort());
            rightBeforeDeleting(() => away(at(name)));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            vi.restoreAllMocks();
            expect(readFileSync(at(tracked), "utf8")).toBe("committed\n");
            renameSync(path.join(root, "away", path.basename(name)), at(name));
            await review();
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );

        it.each(kinds)(
          "keeps a dependency's config when the main checkout's copy changes at the very end (%s)",
          async (kind) => {
            const name = "node_modules/p/.env";
            const own = path.join(repo, name);
            mkdirSync(path.dirname(own), { recursive: true });
            writeFileSync(own, "KEY=shipped\n");
            const { at, put, review, remove } = await reviewing(kind, "node_modules/");
            put(name, "KEY=shipped\n");
            expect(await review()).toEqual([]);
            let compared = false;
            let changed = 0;
            const { lstatSync } = userFs;
            const { lstat, open } = userFs.promises;
            const isFolder = (file: unknown) => compared && String(file) === path.dirname(own);
            const change = () => {
              writeFileSync(own, "KEY=changed\n");
              changed++;
            };
            rightBeforeDeleting(() => {
              vi.spyOn(userFs.promises, "open").mockImplementation((async (
                file: string,
                flags: string,
              ) => {
                const opened = await open(file, flags);
                if (file === own) compared = true;
                return opened;
              }) as typeof open);
              // 看它所在的文件夹时，两边的内容早就比完了
              vi.spyOn(userFs.promises, "lstat").mockImplementation((async (
                file: string,
                options: object,
              ) => {
                const info = await lstat(file, options);
                if (!isFolder(file)) return info;
                await new Promise((done) => setTimeout(done, 50));
                change();
                return info;
              }) as unknown as typeof lstat);
              vi.spyOn(userFs, "lstatSync").mockImplementation(((file: string, options: object) => {
                const info = lstatSync(file, options);
                if (isFolder(file)) change();
                return info;
              }) as typeof lstatSync);
            });
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(changed).toBeGreaterThan(0);
            vi.restoreAllMocks();
            expect(readFileSync(at(name), "utf8")).toBe("KEY=shipped\n");
          },
        );

        it.each(["Cache.db", "x.tsbuildinfo"])(
          "keeps %s when a nested log appears outside the original Git listing",
          async (name) => {
            const { at, put, review, remove } = await reviewing(
              "manual",
              "*.db*",
              "*.tsbuildinfo*",
            );
            put(name);
            expect(await review()).toEqual(name.endsWith(".db") ? [name] : []);
            const log = name + ".wal.WAL";
            rightBeforeDeleting(() => put(log));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(existsSync(at(name))).toBe(true);
            expect(existsSync(at(log))).toBe(true);
          },
        );

        it.each(["x.tsbuildinfo", "dist/Cache", "vendor/Cache"])(
          "keeps %s when another file is deleted before a nested log appears",
          async (name) => {
            const { at, put, review, remove } = await reviewing(
              "manual",
              "*.tsbuildinfo*",
              "dist/",
              "vendor/",
            );
            put(name);
            put(path.join(path.dirname(name), "000-long-name.tsbuildinfo"));
            expect(await review()).toEqual([]);
            const log = name + ".wal.WAL";
            const fired = whenDeleting(() => put(log));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(fired()).toBe(true);
            expect(existsSync(at(name))).toBe(true);
            expect(existsSync(at(log))).toBe(true);
          },
        );

        it.each(
          [
            ["dist/Cache", "dist/cache.wal-wal"],
            ["dist/Cache", "dist/Cache-wal.wal"],
            ["dist/Cache", "dist/Cache.wal.wal.wal"],
            ["vendor/Cache", "vendor/Cache.wal-shm"],
            ["node_modules/pkg/Cache", "node_modules/pkg/Cache.wal-shm"],
            ["x.tsbuildinfo", "x.tsbuildinfo.wal-journal"],
            ["dist/ı", "dist/I.wal"],
          ].flatMap(([file, log]) =>
            // vendor/ 需要房主确认，自动清理不碰。
            (["managed", "manual", "automatic"] as const)
              .filter((kind) => kind !== "automatic" || !file!.startsWith("vendor/"))
              .map((kind) => [file!, log!, kind] as const),
          ),
        )("keeps %s when %s appears during %s cleanup (#5586)", async (name, log, kind) => {
          const { directory, record, at, put, review, remove } = await reviewing(
            kind === "automatic" ? "managed" : kind,
            "node_modules/",
            "*.tsbuildinfo*",
            "dist/",
            "vendor/",
          );
          put(name, "original");
          put(path.join(path.dirname(name), "000-long-name.tsbuildinfo"));
          expect(await review()).toEqual([]);
          const fired = whenDeleting(() => put(log, "new"));
          if (kind === "automatic") {
            manager.setAutoCleanup("general", true);
            await manager.scan();
          } else await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(fired()).toBe(true);
          expect(existsSync(directory)).toBe(true);
          expect(await branchExists(record?.branch ?? "fix/by-hand")).toBe(true);
          expect(readFileSync(at(name), "utf8")).toBe("original");
          expect(readFileSync(at(log), "utf8")).toBe("new");
          expect(await review()).toEqual([name, log].sort());
        });

        it.each(kinds)(
          "rechecks remaining database members after each unlink (#5586, %s)",
          async (kind) => {
            const { at, put, review, remove } = await reviewing(kind, "dist/");
            put("dist/Cache");
            put("dist/Cache.wal");
            expect(await review()).toEqual(["dist/Cache", "dist/Cache.wal"]);
            const fired = whenDeleting(() => put("dist/Cache.wal-shm"));
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(fired()).toBe(true);
            expect(existsSync(at("dist/Cache.wal"))).toBe(true);
            expect(existsSync(at("dist/Cache.wal-shm"))).toBe(true);
          },
        );

        it.each(kinds)(
          "keeps a file if a log arrives just after listing the folder (#5586, %s)",
          async (kind) => {
            const { at, put, review, remove } = await reviewing(kind, "dist/");
            put("dist/Cache");
            expect(await review()).toEqual([]);
            const { lstatSync: stat } = userFs;
            let reads = 0;
            rightBeforeDeleting(() => {
              vi.spyOn(userFs, "lstatSync").mockImplementation(((file: string, options: object) => {
                const info = stat(file, options);
                // 第一次认文件，第二次是已列完目录、即将动手时的复查。
                if (path.basename(String(file)) === "Cache" && ++reads === 2)
                  put("dist/cache-wal.WAL");
                return info;
              }) as typeof stat);
            });
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            expect(reads).toBeGreaterThanOrEqual(2);
            expect(existsSync(at("dist/Cache"))).toBe(true);
            expect(existsSync(at("dist/cache-wal.WAL"))).toBe(true);
          },
        );

        it("keeps the whole group when folding the final letter depends on a log suffix", async () => {
          const { at, put, review, remove } = await reviewing("manual", "dist/");
          put("dist/ΟΣ");
          put("dist/ΟΣ.wal");
          expect(await review()).toEqual(["dist/ΟΣ", "dist/ΟΣ.wal"]);
          rightBeforeDeleting(() => away(at("dist/ΟΣ.wal")));
          await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(existsSync(at("dist/ΟΣ"))).toBe(true);
        });

        it("does not exempt Finder metadata in a sensitive directory after confirmation", async () => {
          const { at, put, review, remove } = await reviewing("manual", "dist/");
          const name = "dist/.ssh/.DS_Store";
          put(name);
          expect(await review()).toEqual([name]);
          rightBeforeDeleting(() => put(name, "changed\n"));
          await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(readFileSync(at(name), "utf8")).toBe("changed\n");
        });

        it("checks the DuckDB marker at its own offset even if it occurs earlier too", async () => {
          const { put, review } = await reviewing("manual", "dist/");
          const head = Buffer.alloc(4096);
          head.write("DUCK1234DUCK", 0);
          put("dist/data", head);
          expect(await review()).toEqual(["dist/data"]);
        });

        const finder = ["dist", "node_modules/p", "output", "vendor"];
        it.each(finder.flatMap((folder) => kinds.map((kind) => [folder, kind] as const)))(
          "asks again when a database called .DS_Store in %s turned into something else (%s)",
          async (folder, kind) => {
            const { directory, at, put, review, remove } = await reviewing(
              kind,
              "node_modules/",
              "dist/",
              "output/",
              "vendor/",
            );
            const name = `${folder}/.DS_Store`;
            put(`${folder}/000.png`);
            makeDatabase(at(name));
            expect(await review()).toEqual([name]);
            rightBeforeDeleting(() => {
              away(at(name));
              writeFileSync(at(name), "something else\n");
            });
            await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
            vi.restoreAllMocks();
            expect(readFileSync(at(name), "utf8")).toBe("something else\n");
            rmSync(at(name));
            renameSync(path.join(root, "away/.DS_Store"), at(name));
            expect(await review()).toEqual([name]);
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );

        it.each(finder)(
          "still deletes Finder's own .DS_Store in %s when it changed",
          async (folder) => {
            const { directory, at, put, review, remove } = await reviewing(
              "manual",
              "node_modules/",
              "dist/",
              "output/",
              "vendor/",
            );
            put(`${folder}/.DS_Store`, "window position\n");
            put(`${folder}/000.png`);
            expect(await review()).toEqual([]);
            rightBeforeDeleting(() =>
              writeFileSync(at(`${folder}/.DS_Store`), "another position\n"),
            );
            await remove();
            expect(existsSync(directory)).toBe(false);
          },
        );
      });

      describe("a folder that is swapped for a moment while two copies are compared (rd-codex #5352)", () => {
        const name = "node_modules/p/.env.local";
        /** main 和任务目录里各有一份，内容不同；比的时候把其中一边的文件夹换成指向另一边的软链，看完再换回来 */
        const swapping = async (side: "main" | "task", moment: string) => {
          ignore("node_modules/");
          const record = await create();
          const tip = await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          const [own, other] = [path.join(record.path, name), path.join(repo, name)];
          for (const at of [own, other]) mkdirSync(path.dirname(at), { recursive: true });
          writeFileSync(own, "KEY=mine\n");
          writeFileSync(other, "KEY=main\n");
          const [here, there] =
            side === "main"
              ? [path.dirname(other), path.dirname(own)]
              : [path.dirname(own), path.dirname(other)];
          const away = path.join(root, "away");
          let count = 0;
          const swap = () => {
            renameSync(here, away);
            symlinkSync(there, here);
            count++;
          };
          const restore = () => {
            rmSync(here);
            renameSync(away, here);
          };
          const swapped = async <T>(action: () => Promise<T>) => {
            // 两边同时在看，换来换去也只有一个
            if (existsSync(away)) return action();
            swap();
            return action().finally(restore);
          };
          const isIt = (at: unknown) => String(at) === path.join(here, ".env.local");
          const { lstatSync } = userFs;
          const { open, readFile } = userFs.promises;
          if (moment.includes("looked"))
            vi.spyOn(userFs, "lstatSync").mockImplementation(((at: string, options: object) => {
              if (!isIt(at) || existsSync(away)) return lstatSync(at, options);
              swap();
              try {
                return lstatSync(at, options);
              } finally {
                restore();
              }
            }) as typeof lstatSync);
          if (moment.includes("read")) {
            vi.spyOn(userFs.promises, "readFile").mockImplementation(((
              at: string,
              options: "utf8",
            ) =>
              isIt(at)
                ? swapped(() => readFile(at, options))
                : readFile(at, options)) as unknown as typeof readFile);
            vi.spyOn(userFs.promises, "open").mockImplementation(((at: string, flags: string) =>
              isIt(at) ? swapped(() => open(at, flags)) : open(at, flags)) as typeof open);
          }
          return { record, tip, own, other, times: () => count };
        };

        it.each(
          (["main", "task"] as const).flatMap((side) =>
            ["read", "looked at", "looked at and read"].map((moment) => [side, moment] as const),
          ),
        )(
          "still lists the file when the %s one was swapped while it was %s",
          async (side, moment) => {
            const { record, tip, own, other, times } = await swapping(side, moment);
            await survivesCleanup(record, tip);
            expect(times()).toBeGreaterThan(0);
            vi.restoreAllMocks();
            expect(await status(record)).toMatchObject({ removable: false, ignoredFiles: [name] });
            expect(readFileSync(own, "utf8")).toBe("KEY=mine\n");
            expect(readFileSync(other, "utf8")).toBe("KEY=main\n");
          },
        );

        it("still deletes on its own what is the same on both sides", async () => {
          ignore("node_modules/");
          const record = await create();
          for (const at of [record.path, repo]) {
            mkdirSync(path.join(at, "node_modules/p"), { recursive: true });
            writeFileSync(path.join(at, name), "KEY=shipped\n");
          }
          // 装在两边的可能就是同一个文件：pnpm 用硬链接
          linkSync(path.join(repo, name), path.join(record.path, "node_modules/p/.env.other"));
          linkSync(path.join(repo, name), path.join(repo, "node_modules/p/.env.other"));
          await commitFile(record.path, "feature.txt", "done\n");
          await git(repo, "merge", "--ff-only", record.branch);
          expect(await status(record)).toMatchObject({ removable: true });
          manager.setAutoCleanup("general", true);
          await manager.scan();
          expect(existsSync(record.path)).toBe(false);
          expect(readFileSync(path.join(repo, name), "utf8")).toBe("KEY=shipped\n");
        });
      });

      it.each(["Cache.wal", "Cache-wal", "Cache-journal", "Cache-shm", "Cache.db"])(
        "never keeps only half of a database called %s (rd-codex #5322)",
        async (name) => {
          ignore("vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, "vendor", name);
          mkdirSync(path.dirname(file));
          writeFileSync(path.join(directory, "vendor/000.txt"), "x\n");
          const live = new Database(file);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          const { confirmation, leftovers } = await manager.manualPreview(repo, directory);
          const all = [name, `${name}-shm`, `${name}-wal`].map((each) => `vendor/${each}`);
          expect(leftovers).toMatchObject({ sensitive: all });
          const fired = whenDeleting(() => live.exec("INSERT INTO notes VALUES ('two')"));
          await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(fired()).toBe(true);
          expect(all.map((each) => existsSync(path.join(directory, each)))).toEqual([
            true,
            true,
            true,
          ]);
          live.close();
          expect(rows(file)).toEqual(["one", "two"]);
        },
      );

      it.each(["automatically", "by hand", "a manual one", "a manual one with a list"])(
        "stops when Windows would not delete a file, %s (rd-codex #5322)",
        async (how) => {
          const listed = how.includes("list");
          ignore(listed ? "vendor/" : "dist/");
          const record = how.startsWith("a manual one") ? undefined : await create();
          const directory = record?.path ?? (await manualWorktree("by-hand", "-b", "fix/by-hand"));
          if (record) {
            await commitFile(directory, "feature.txt", "done\n");
            await git(repo, "merge", "--ff-only", record.branch);
          }
          const file = path.join(directory, listed ? "vendor/data.bin" : "dist/Cache.json");
          mkdirSync(path.dirname(file), { recursive: true });
          const next = path.join(root, "next.json");
          makeDatabase(next);
          writeFileSync(file, Buffer.alloc(statSync(next).size, "x"));
          const preview = record ? undefined : await manager.manualPreview(repo, directory);
          const { unlinkSync } = userFs;
          const platform = process.platform;
          const pretend = (value: string) => Object.defineProperty(process, "platform", { value });
          vi.spyOn(userFs, "unlinkSync").mockImplementation((at) => {
            if (path.basename(String(at)) !== path.basename(file) || !existsSync(next))
              return unlinkSync(at);
            pretend("win32");
            // 没删掉的工夫里换成了别的
            renameSync(next, file);
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          });
          const chmod = vi.spyOn(userFs, "chmodSync");
          try {
            if (how === "automatically") {
              manager.setAutoCleanup("general", true);
              await manager.scan();
              await manager.scan();
            } else
              await expect(
                preview
                  ? removeManual(directory, preview.confirmation)
                  : manager.remove(repo, { path: directory }),
              ).rejects.toMatchObject({ code: "WORKTREE_GIT_FAILED" });
          } finally {
            pretend(platform);
          }
          expect(existsSync(next)).toBe(false);
          expect(chmod).not.toHaveBeenCalled();
          vi.restoreAllMocks();
          expect(rows(file)).toEqual(["one"]);
        },
      );

      it.each(
        ["Cache.db", "Cache.wal", "Cache-wal", "Cache"].flatMap((name) =>
          ["when it would not delete it", "after it was made writable"].map(
            (when) => [name, when] as const,
          ),
        ),
      )(
        "keeps all of the database %s that was written to on Windows %s (rd-codex #5352)",
        async (name, when) => {
          ignore("vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, "vendor", name);
          mkdirSync(path.dirname(file));
          const live = new Database(file);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('one')");
          const { confirmation } = await manager.manualPreview(repo, directory);
          const { unlinkSync, chmodSync: chmod } = userFs;
          const platform = process.platform;
          const pretend = (value: string) => Object.defineProperty(process, "platform", { value });
          const write = () => live.exec("INSERT INTO notes VALUES ('two')");
          let refused = 0;
          vi.spyOn(userFs, "unlinkSync").mockImplementation((at) => {
            if (path.basename(String(at)) !== name || refused++) return unlinkSync(at);
            pretend("win32");
            if (when.startsWith("when")) write();
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          });
          vi.spyOn(userFs, "chmodSync").mockImplementation((at, mode) => {
            chmod(at, mode);
            if (when.startsWith("after")) write();
          });
          try {
            await expect(removeManual(directory, confirmation)).rejects.toMatchObject({
              name: "HiveError",
            });
          } finally {
            pretend(platform);
          }
          expect(refused).toBe(1);
          vi.restoreAllMocks();
          for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(file + suffix)).toBe(true);
          if (when.startsWith("after")) write();
          live.close();
          expect(rows(file)).toEqual(["one", "two"]);
        },
      );

      it("still deletes build output that is replaced by other build output meanwhile", async () => {
        const { record } = await built("dist", false);
        const file = path.join(record.path, "dist/late.js");
        writeFileSync(file, Buffer.alloc(4096, "x"));
        const next = path.join(root, "next.js");
        writeFileSync(next, Buffer.alloc(4096, "y"));
        const { closeSync } = userFs;
        vi.spyOn(userFs, "closeSync").mockImplementation((opened) => {
          closeSync(opened);
          if (existsSync(next)) renameSync(next, file);
        });
        await manager.remove(repo, { path: record.path });
        expect(existsSync(next)).toBe(false);
        expect(existsSync(record.path)).toBe(false);
      });

      it("copes with a very large number of files in one folder", async () => {
        const { record } = await built("dist", false);
        writeFileSync(path.join(record.path, "dist/big.js"), Buffer.alloc(4096, "x"));
        const readdir = userFs.promises.readdir;
        let many = false;
        vi.spyOn(userFs.promises, "readdir").mockImplementation((async (
          at: string,
          options: { withFileTypes: true },
        ) => {
          const children = await readdir(at, options);
          if (path.basename(at) !== "dist") return children;
          many = true;
          const big = children.find(({ name }) => name === "big.js")!;
          return Array.from({ length: 140_000 }, (_, index) =>
            Object.create(big, { name: { value: `big.js.${index}` } }),
          );
        }) as unknown as typeof readdir);
        // 不真的建十几万个文件：看的都是同一个
        const real = (at: unknown) => String(at).replace(/big\.js\.\d+$/, "big.js");
        const { lstat, open } = userFs;
        vi.spyOn(userFs, "lstat").mockImplementation(((at: string, ...rest: [object, () => void]) =>
          lstat(real(at), ...rest)) as unknown as typeof lstat);
        vi.spyOn(userFs, "open").mockImplementation(((at: string, ...rest: ["r", () => void]) =>
          open(real(at), ...rest)) as unknown as typeof open);
        expect(await status(record)).toMatchObject({ removable: true });
        expect(many).toBe(true);
      });

      it("does not open a file again to delete it when nothing touched it since", async () => {
        const { record } = await built("dist", false);
        for (const at of ["a.js", "b.js"])
          writeFileSync(path.join(record.path, "dist", at), Buffer.alloc(4096, "x"));
        later();
        const opened = vi.spyOn(userFs, "openSync");
        const changed = path.join(record.path, "dist/b.js");
        const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
        const original = target.removeCheckout.bind(manager);
        vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
          writeFileSync(changed, Buffer.alloc(4096, "y"));
          opened.mockClear();
          return original(...args);
        });
        expect(await manager.remove(repo, { path: record.path })).toMatchObject({ removed: true });
        const names = opened.mock.calls.map(([at]) => path.basename(String(at)));
        expect(names.filter((name) => /^[ab]\.js$/.test(name))).toEqual(["b.js"]);
      });

      it.each(["dist/Cache", "node_modules/p/Cache", "output/shot.png", "vendor/data"])(
        "asks the owner about the database %s separately, open or closed",
        async (name) => {
          ignore("dist/", "node_modules/", "output/", "vendor/");
          const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
          const file = path.join(directory, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "note.png"), "x\n");
          const live = new Database(file);
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT)");
          const sensitive = async () =>
            (await manager.manualPreview(repo, directory)).leftovers?.sensitive;
          expect(await sensitive()).toEqual([name, `${name}-shm`, `${name}-wal`]);
          live.close();
          expect(await sensitive()).toEqual([name]);
        },
      );

      it.each(["dist/sub/Cookies", "node_modules/p/Cache"])(
        "keeps %s when it was closed and only the case of its name changed",
        async (name) => {
          ignore("dist/", "node_modules/");
          const record = await create();
          const file = path.join(record.path, name);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(path.join(path.dirname(file), "000.js"), "x\n");
          // 内容认不出来（比如加了密），只能靠给房主看过的那份清单
          for (const suffix of ["", "-wal", "-shm"]) writeFileSync(file + suffix, "before\n");
          const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
          expect(leftovers).toMatchObject({ files: 3 });
          const renamed = path.join(path.dirname(file), path.basename(file).toUpperCase());
          const fired = whenDeleting(() => {
            for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix);
            writeFileSync(file, "later\n");
            renameSync(file, renamed);
          });
          await expect(
            manager.remove(repo, {
              path: record.path,
              expectedCommit: headCommit,
              leftovers: leftovers.confirmation,
            }),
          ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(fired()).toBe(true);
          expect(readFileSync(renamed, "utf8")).toBe("later\n");
        },
      );
    });

    it.each([
      ["output/shot.png", "SQLite format 3\0", 0, true],
      ["dist/app.bin", "SQLite format 3\0", 0, true],
      ["dist/app.bin", "DUCK", 8, true],
      ["dist/app.bin", "DUCK", 0, false],
      ["dist/app.bin", "", 0, false],
    ])(
      "tells databases from build output by what is in %s (%j at %i)",
      async (name, mark, at, is) => {
        ignore("dist/", "output/");
        const record = await create();
        const file = path.join(record.path, name);
        const content = Buffer.alloc(4096, "x");
        content.write(mark, at, "latin1");
        mkdirSync(path.dirname(file));
        writeFileSync(file, content);
        await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        expect(await status(record)).toMatchObject({
          removable: !is,
          ...(is ? { ignoredFiles: [name] } : {}),
        });
        manager.setAutoCleanup("general", true);
        await manager.scan();
        expect(existsSync(file)).toBe(is);
      },
    );

    it("does not change the working directory the whole server shares", async () => {
      ignore("dist/", "vendor/");
      const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
      for (const file of ["dist/a/index.js", "vendor/b/index.js"]) {
        mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        writeFileSync(path.join(directory, file), "x\n");
      }
      const { confirmation } = await manager.manualPreview(repo, directory);
      const chdir = vi.spyOn(process, "chdir");
      await removeManual(directory, confirmation);
      expect(existsSync(directory)).toBe(false);
      expect(chdir).not.toHaveBeenCalled();
    });

    it.each([
      ["dist", "cache.db"],
      ["node_modules/.cache", "cache.db"],
      ["vendor", "cache.db"],
      ["dist", "Cookies"],
    ])(
      "keeps all of a database in %s/ that is written to while deleting (%s)",
      async (at, name) => {
        ignore("dist/", "node_modules/", "vendor/");
        const record = await create();
        const inside = path.join(record.path, at);
        mkdirSync(inside, { recursive: true });
        writeFileSync(path.join(inside, "aaa.js"), "x\n");
        const file = path.join(inside, name);
        const live = new Database(file);
        try {
          live.pragma("journal_mode = WAL");
          live.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('before')");
          const all = [`${at}/${name}`, `${at}/${name}-shm`, `${at}/${name}-wal`];
          const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
          if (at !== "vendor") expect(leftovers.items.map((item) => item.path)).toEqual(all);
          const fired = whenDeleting(() =>
            live.exec("INSERT INTO notes VALUES ('while deleting')"),
          );
          await expect(
            manager.remove(repo, {
              path: record.path,
              expectedCommit: headCommit,
              leftovers: leftovers.confirmation,
            }),
          ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(fired()).toBe(true);
          for (const item of all) expect(existsSync(path.join(record.path, item))).toBe(true);
        } finally {
          live.close();
        }
        const reopened = new Database(file, { readonly: true });
        expect(reopened.prepare("SELECT count(*) AS count FROM notes").get()).toEqual({ count: 2 });
        reopened.close();
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      },
    );

    it("asks about a dependency's own database, and again once somebody writes to it", async () => {
      ignore("node_modules/");
      const record = await create();
      const file = "node_modules/pkg/sample.db";
      for (const cwd of [repo, record.path]) {
        mkdirSync(path.join(cwd, "node_modules/pkg"), { recursive: true });
        writeFileSync(path.join(cwd, "node_modules/pkg/aaa.js"), "x\n");
        writeFileSync(path.join(cwd, file), "shipped\n");
      }
      // 主工作区有一样的一份也不算（rd-codex #5352）
      expect(await status(record)).toMatchObject({ removable: false, ignoredFiles: [file] });
      const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
      whenDeleting(() => writeFileSync(path.join(record.path, `${file}-wal`), "new data\n"));
      await expect(
        manager.remove(repo, {
          path: record.path,
          expectedCommit: headCommit,
          leftovers: leftovers.confirmation,
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(path.join(record.path, file))).toBe(true);
      expect(existsSync(path.join(record.path, `${file}-wal`))).toBe(true);
    });

    it.each(["scan again", "restart"])(
      "does not undo a deletion the owner made while it was cleaning up (%s)",
      async (then) => {
        ignore("dist/", ".env");
        const record = await create();
        const tip = await commitFile(record.path, "code.txt", "code\n");
        await git(repo, "merge", "--ff-only", record.branch);
        mkdirSync(path.join(record.path, "dist"));
        writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
        manager.setAutoCleanup("general", true);
        const fired = whenDeleting(() => rmSync(path.join(record.path, "code.txt")));
        await manager.scan();
        expect(fired()).toBe(true);
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
        if (then === "restart") {
          await manager.close();
          manager = new WorktreeManager({
            database,
            activeInvocations: () => active,
            statusCacheMs: 0,
          });
        }
        await manager.scan();
        await manager.scan();
        expect(await git(record.path, "status", "--porcelain")).toBe("D code.txt");
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it.each(["code", "local config"])(
      "lets the task that just moved in work, even after it already changed %s",
      async (kind) => {
        ignore("dist/", ".env");
        const record = await create();
        await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        mkdirSync(path.join(record.path, "dist"));
        writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
        manager.setAutoCleanup("general", true);
        const file = path.join(record.path, kind === "code" ? "feature.txt" : ".env");
        whenDeleting(() => {
          active = ["task"];
          writeFileSync(file, "new\n");
        });
        await manager.scan();
        expect(readFileSync(file, "utf8")).toBe("new\n");
        const [current] = manager.allRecords();
        expect(current).toMatchObject({ id: record.id, phase: "ready" });
        expect(current?.pendingRemoval).toBeUndefined();
        active = [];
        const again = await manager.create(repo, agent, "Alice", [randomUUID()], {
          slug: "feature",
        });
        expect(again.worktree.path).toBe(record.path);
      },
    );

    it("goes back to usable after the server quit before Git started removing", async () => {
      ignore("dist/");
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      mkdirSync(path.join(record.path, "dist"));
      writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
      let saved: string | undefined;
      const read = () =>
        database.connection().prepare("SELECT record FROM managed_worktrees").get() as {
          record: string;
        };
      whenDeleting(() => (saved = read().record));
      await manager.remove(repo, { path: record.path });
      expect(JSON.parse(saved!)).toMatchObject({ phase: "removing", clearing: "ready" });
      expect(JSON.parse(saved!)).not.toHaveProperty("pendingRemoval");

      const second = await create("second");
      const interrupted = JSON.stringify({ ...second, phase: "removing", clearing: "ready" });
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
        .run(interrupted, second.id);
      const options = { database, activeInvocations: () => active };
      // 沙箱预览用的是数据库副本，正主可能正在删，不能替它改
      await new WorktreeManager({ ...options, readOnly: true }).close();
      expect(read().record).toBe(interrupted);
      await new WorktreeManager(options).close();
      expect(manager.allRecords()).toEqual([second]);
    });

    /** git 删掉两个文件以后被杀了 */
    async function stoppedHalfWay(record: ManagedWorktree) {
      const kept = path.join(record.path, "kept.txt");
      await commitFile(record.path, "kept.txt", "kept\n");
      const other = path.join(record.path, "other.txt");
      await commitFile(record.path, "other.txt", "other\n");
      await git(repo, "merge", "--ff-only", record.branch);
      const deleted = path.join(record.path, "first.txt");
      const restore = wrapGit(
        () => `case "$*" in *" worktree remove "*) rm '${deleted}' '${other}'; kill -9 $$; esac`,
      );
      await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
        code: "WORKTREE_GIT_FAILED",
      });
      restore();
      expect([existsSync(deleted), existsSync(kept)]).toEqual([false, true]);
      return { kept, deleted };
    }

    it("only treats missing files as its own once Git started deleting", async () => {
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      const file = path.join(record.path, "late.txt");
      // 在最后一次目录复查之后才写入，仍由真正的 Git 拒绝未跟踪文件。
      const restore = wrapGit(
        () => `case "$*" in *" worktree remove "*) echo late > '${file}';; esac`,
      );
      await expect(manager.remove(repo, { path: record.path })).rejects.toThrow(
        /：fatal: .*contains modified or untracked files/,
      );
      restore();
      expect(readFileSync(file, "utf8")).toBe("late\n");
      expect(manager.allRecords()).toEqual([record]);
      rmSync(file);

      // 删到一半删不动：这时缺的文件才是清理删的
      await stoppedHalfWay(record);
      expect(manager.allRecords()).toMatchObject([
        {
          id: record.id,
          phase: "error",
          pendingRemoval: { branch: record.branch, missing: expect.any(String) },
        },
      ]);
    });

    it.each([
      ["Git can't be started", "merged"],
      ["Git can't be started", "unmerged"],
      ["Git is killed before it deletes anything", "merged"],
      ["Git is killed before it deletes anything", "unmerged"],
    ])("does not blame the cleanup for files missing later when %s (%s)", async (how, kind) => {
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      if (kind === "merged") await git(repo, "merge", "--ff-only", record.branch);
      const { confirmation } = await manager.discardPreview(repo, record.path);
      const removal = () =>
        kind === "merged"
          ? manager.remove(repo, { path: record.path })
          : manager.discard(repo, {
              path: record.path,
              expectedCommit: tip,
              confirmation,
              by: "Alice",
            });
      const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
      const original = target.removeCheckout.bind(manager);
      const spy = vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
        const started = args[5] as () => void;
        args[5] = () => {
          started();
          if (how === "Git can't be started") vi.stubEnv("PATH", path.join(root, "nothing"));
          else wrapGit(() => `case "$*" in *" worktree remove "*) kill -9 $$; esac`);
        };
        return original(...args);
      });
      await expect(removal()).rejects.toMatchObject({ code: "WORKTREE_GIT_FAILED" });
      vi.unstubAllEnvs();
      spy.mockRestore();
      // 确认过一次的丢弃不能重复用，所以多了一个新的凭据；别的都和没动过一样
      const revision = kind === "unmerged" ? { discardRevision: expect.any(String) } : {};
      expect(manager.allRecords()).toEqual([{ ...record, ...revision }]);
      // 房主后来自己删的，不能被当成清理删到一半补回来，更不能接着删完
      rmSync(path.join(record.path, "first.txt"));
      writeFileSync(path.join(record.path, "feature.txt"), "still working\n");
      manager.setAutoCleanup("general", true);
      await manager.scan();
      await manager.scan();
      expect(existsSync(path.join(record.path, "first.txt"))).toBe(false);
      expect(readFileSync(path.join(record.path, "feature.txt"), "utf8")).toBe("still working\n");
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    const restart = async () => {
      await manager.close();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        statusCacheMs: 0,
      });
      manager.setAutoCleanup("general", true);
    };

    it.each([
      ["the server quits before Git starts", "the owner deletes a file"],
      ["the server quits before Git starts", "nothing else happens"],
      ["Git is killed and can't be asked what is left", "the owner deletes a file"],
      ["Git is killed and can't be asked what is left", "nothing else happens"],
    ])(
      "only finishes a cleanup nobody could look into when nothing is missing (%s, %s)",
      async (how, then) => {
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const killed = path.join(root, "killed");
        if (how.startsWith("Git")) {
          const restore = wrapGit(
            () =>
              `case "$*" in *" worktree remove "*) touch '${killed}'; kill -9 $$;; *" status "*) [ -e '${killed}' ] && exit 128;; esac`,
          );
          await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
            code: "WORKTREE_GIT_FAILED",
          });
          restore();
        } else {
          // 登记停在 git 动手之前写进库里的样子
          const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
          let saved: unknown;
          const read = () =>
            database.connection().prepare("SELECT record FROM managed_worktrees").pluck().get();
          const spy = vi.spyOn(target, "removeCheckout").mockImplementation(async (...args) => {
            (args[5] as () => void)();
            saved = read();
            throw new Error("gone");
          });
          await expect(manager.remove(repo, { path: record.path })).rejects.toThrow("gone");
          spy.mockRestore();
          database
            .connection()
            .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
            .run(saved, record.id);
        }
        const [stopped] = manager.allRecords();
        expect(stopped!.phase).not.toBe("ready");
        expect(stopped!.pendingRemoval).toMatchObject({ headCommit: tip });
        expect(stopped!.pendingRemoval).not.toHaveProperty("missing");
        const file = path.join(record.path, "first.txt");
        if (then === "the owner deletes a file") {
          rmSync(file);
          await restart();
          expect(await status(record)).toMatchObject({ dirty: true, removable: false });
          await manager.scan();
          await manager.scan();
          await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(file)).toBe(false);
          expect(existsSync(path.join(record.path, "feature.txt"))).toBe(true);
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
          await git(record.path, "restore", "first.txt");
        } else await restart();
        await manager.scan();
        expect(existsSync(record.path)).toBe(false);
        expect(await branchExists(record.branch)).toBe(false);
      },
    );

    it.each(["merged", "unmerged"])(
      "goes back to usable when Git is killed before it deletes anything and a file just changed (%s)",
      async (kind) => {
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        if (kind === "merged") await git(repo, "merge", "--ff-only", record.branch);
        const { confirmation } = await manager.discardPreview(repo, record.path);
        const restore = wrapGit(
          () =>
            `case "$*" in *" worktree remove "*) echo new > '${record.path}/feature.txt'; kill -9 $$; esac`,
        );
        const input = { path: record.path, expectedCommit: tip, confirmation, by: "Alice" };
        await expect(
          kind === "merged" ? manager.remove(repo, input) : manager.discard(repo, input),
        ).rejects.toMatchObject({ code: "WORKTREE_GIT_FAILED" });
        restore();
        const [current] = manager.allRecords();
        expect(current).toMatchObject({ phase: "ready" });
        expect(current).not.toHaveProperty("pendingRemoval");
        expect(current).not.toHaveProperty("discardFailed");
        expect(readFileSync(path.join(record.path, "feature.txt"), "utf8")).toBe("new\n");
      },
    );

    it.each(["finishes", "keeps what the owner deleted since", "keeps what the owner restored"])(
      "%s after Git stopped half way",
      async (what) => {
        const record = await create();
        const { kept, deleted } = await stoppedHalfWay(record);
        const tip = await git(repo, "rev-parse", record.branch);
        if (what.includes("deleted")) rmSync(kept);
        if (what.includes("restored")) await git(record.path, "restore", "--", deleted);
        await restart();
        await manager.scan();
        expect(existsSync(record.path)).toBe(what !== "finishes");
        if (what === "finishes") return;
        expect(await status(record)).toMatchObject({ dirty: true, removable: false });
        expect(existsSync(kept)).toBe(!what.includes("deleted"));
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it("does not blame Git for a file the owner deleted right after it was looked at", async () => {
      const record = await create();
      const inner = path.join(record.path, "inner");
      mkdirSync(inner);
      const names = ["one.txt", "two.txt", "three.txt", "four.txt"];
      for (const name of names) await commitFile(record.path, `inner/${name}`, `${name}\n`);
      const tip = await git(record.path, "rev-parse", "HEAD");
      await git(repo, "merge", "--ff-only", record.branch);
      const [one, two, three] = names.map((name) => path.join(inner, name));
      const killed = path.join(root, "killed");
      const restore = wrapGit(
        (real) => `case "$*" in
          *" worktree remove "*) rm '${one}' '${two}'; touch '${killed}'; kill -9 $$;;
          *" status "*) if [ -e '${killed}' ]; then
            rm '${killed}'; '${real}' "$@"; code=$?; rm '${three}'; exit $code; fi;;
        esac`,
      );
      await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
        code: "WORKTREE_GIT_FAILED",
      });
      restore();
      expect([one, two, three].map((file) => existsSync(file!))).toEqual([false, false, false]);
      expect(manager.allRecords()).toMatchObject([
        { phase: "error", pendingRemoval: { missing: expect.any(String) } },
      ]);
      await restart();
      expect(await status(record)).toMatchObject({ dirty: true, removable: false });
      await manager.scan();
      await manager.scan();
      expect(readFileSync(path.join(inner, "four.txt"), "utf8")).toBe("four.txt\n");
      expect(existsSync(three!)).toBe(false);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it("does not blame Git for what the owner did while hidden edits were still being checked", async () => {
      const record = await create();
      const inner = path.join(record.path, "inner");
      mkdirSync(inner);
      const names = ["one.txt", "two.txt", "three.txt", "four.txt"];
      for (const name of names) await commitFile(record.path, `inner/${name}`, `${name}\n`);
      const tip = await git(record.path, "rev-parse", "HEAD");
      await git(repo, "merge", "--ff-only", record.branch);
      await git(record.path, "update-index", "--assume-unchanged", "inner/four.txt");
      const [one, two] = names.map((name) => path.join(inner, name));
      const [killed, done] = ["killed", "done"].map((name) => path.join(root, name));
      // git status 回来一秒以后，房主补回一个又删掉；核对藏着的改动要等到那以后才完
      const restore = wrapGit(
        (real) => `case "$*" in
          *" worktree remove "*) rm '${one}' '${two}'; touch '${killed}'; kill -9 $$;;
          *" status "*) if [ -e '${killed}' ]; then
            rm '${killed}'
            '${real}' "$@"; code=$?
            (sleep 1; '${real}' -C '${record.path}' restore inner/one.txt; rm '${one}'; touch '${done}') >/dev/null 2>&1 &
            exit $code; fi;;
          *hash-object*) if [ ! -e '${one}' ]; then
            for try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
              [ -e '${done}' ] && break; sleep 0.1
            done; fi;;
        esac`,
      );
      await expect(manager.remove(repo, { path: record.path })).rejects.toMatchObject({
        code: "WORKTREE_GIT_FAILED",
      });
      await vi.waitFor(() => expect(existsSync(done!)).toBe(true), 10_000);
      restore();
      expect(manager.allRecords()).toMatchObject([
        { phase: "error", pendingRemoval: { missing: expect.any(String) } },
      ]);
      await restart();
      expect(await status(record)).toMatchObject({ dirty: true, removable: false });
      await manager.scan();
      await manager.scan();
      expect(names.map((name) => existsSync(path.join(inner, name)))).toEqual([
        false,
        false,
        true,
        true,
      ]);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    /** 房主勾了「保留分支」，Git 却没删成目录：什么都没少，登记恢复成没清理过的样子 */
    async function keptButNotRemoved() {
      ignore("dist/", ".env");
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await moveMain();
      await git(repo, "cherry-pick", tip);
      writeFileSync(path.join(record.path, ".env"), "KEY=1\n");
      const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
      const dist = path.join(record.path, "dist");
      const restore = wrapGit(
        () =>
          `case "$*" in *" worktree remove "*) mkdir '${dist}'; echo x > '${dist}/out.js'; kill -9 $$; esac`,
      );
      await expect(
        manager.remove(repo, {
          path: record.path,
          expectedCommit: headCommit,
          leftovers: leftovers.confirmation,
          deleteBranch: false,
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_GIT_FAILED" });
      restore();
      const [{ keepBranch } = {}] = manager.allRecords();
      expect(manager.allRecords()).toEqual([{ ...record, keepBranch: expect.any(String) }]);
      return { record, tip, seen: keepBranch };
    }

    it.each(["automatically", "automatically after a restart", "in a batch", "by an agent"])(
      "still keeps the branch the owner asked to keep when it is cleaned up later (%s)",
      async (how) => {
        const batches: Array<{ id: string }> = [];
        await manager.close();
        manager = new WorktreeManager({
          database,
          activeInvocations: () => active,
          statusCacheMs: 0,
          onCleanup: (batch) => batches.push(batch),
        });
        const { record, tip } = await keptButNotRemoved();
        if (how.includes("restart")) await restart();
        if (how === "by an agent")
          expect(
            await manager.remove(repo, { path: record.path, deleteBranch: true }),
          ).toMatchObject({
            branchDeleted: false,
            branchError: expect.stringContaining("保留分支"),
          });
        else {
          manager.setAutoCleanup("general", how !== "in a batch");
          await manager.scan();
          if (how === "in a batch") {
            expect(manager.requestCleanup(batches[0]!.id, "Alice")).toBe(true);
            await manager.scan();
          }
        }
        expect(existsSync(record.path)).toBe(false);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it("lets the owner change their mind about keeping the branch", async () => {
      const { record, seen } = await keptButNotRemoved();
      const again = { path: record.path, deleteBranch: true, keepBranch: seen };
      expect(await manager.remove(repo, again)).toMatchObject({ branchDeleted: true });
      expect(await branchExists(record.branch)).toBe(false);
    });

    it.each([
      ["nothing", "straight away"],
      ["nothing", "after a file changed"],
      ["an earlier choice", "straight away"],
      ["an earlier choice", "after a file changed"],
    ])(
      "does not let a confirmation that has seen %s override a newer choice to keep the branch (%s)",
      async (before, when) => {
        ignore(".env");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const env = path.join(record.path, ".env");
        writeFileSync(env, "KEY=1\n");
        const choose = async () => {
          const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
          // 打开清单以后文件又变了，这次清不成，但选择要记下
          writeFileSync(env, `KEY=${randomUUID()}\n`);
          await expect(
            manager.remove(repo, {
              path: record.path,
              expectedCommit: headCommit,
              leftovers: leftovers.confirmation,
              deleteBranch: false,
            }),
          ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          return manager.allRecords()[0]!.keepBranch;
        };
        const seen = before === "nothing" ? undefined : await choose();
        const latest = await choose();
        expect(latest).not.toBe(seen);
        const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
        const old = {
          path: record.path,
          expectedCommit: headCommit,
          leftovers: leftovers.confirmation,
          deleteBranch: true,
          ...(seen ? { keepBranch: seen } : {}),
        };
        if (when === "straight away") {
          expect(await manager.remove(repo, old)).toMatchObject({
            removed: true,
            branchDeleted: false,
            branchError: expect.stringContaining("保留分支"),
          });
          expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
          return;
        }
        writeFileSync(env, "KEY=mine\n");
        await expect(manager.remove(repo, old)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(manager.allRecords()[0]!.keepBranch).toBe(latest);
        rmSync(env);
        await restart();
        manager.setAutoCleanup("general", true);
        await manager.scan();
        await manager.scan();
        expect(existsSync(record.path)).toBe(false);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it.each([
      ["a commit nobody has reviewed", "nothing"],
      ["no new commits", "nothing"],
      ["no new commits", "an earlier choice"],
    ])(
      "does not let an open discard override a newer choice to keep the branch (%s, it had seen %s)",
      async (what, before) => {
        const record = await create();
        const first = await commitFile(record.path, "lost.txt", "lost\n");
        const keep = async (expectedCommit: string) => {
          // 没合入，清不成，但「保留分支」要记下
          await expect(
            manager.remove(repo, { path: record.path, expectedCommit, deleteBranch: false }),
          ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          return manager.allRecords()[0]!.keepBranch;
        };
        const seen = before === "nothing" ? undefined : await keep(first);
        const tip =
          what === "no new commits" ? first : await commitFile(record.path, "more.txt", "more\n");
        const old = await manager.discardPreview(repo, record.path);
        const latest = await keep(first);
        expect(latest).toEqual(expect.any(String));
        expect(latest).not.toBe(seen);
        const discard = ({ headCommit, confirmation } = old) =>
          manager.discard(repo, {
            path: record.path,
            expectedCommit: headCommit,
            confirmation,
            by: "Alice",
          });
        await expect(discard()).rejects.toThrow("重新点「丢弃并删除」");
        expect(existsSync(record.path)).toBe(true);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        expect(manager.allRecords()[0]!.keepBranch).toBe(latest);
        // 看过最新的情况，再确认丢弃，还是能丢
        expect(await discard(await manager.discardPreview(repo, record.path))).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
      },
    );

    it("keeps the branch when that was only decided after Git stopped half way, however often it stops", async () => {
      const record = await create();
      const { deleted } = await stoppedHalfWay(record);
      const tip = await git(repo, "rev-parse", record.branch);
      active = ["task"];
      await expect(
        manager.remove(repo, { path: record.path, deleteBranch: false }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      active = [];
      const restore = wrapGit(
        () => `case "$*" in *" worktree remove "*) rm '${deleted}'; kill -9 $$; esac`,
      );
      manager.setAutoCleanup("general", true);
      await manager.scan();
      restore();
      expect(existsSync(deleted)).toBe(false);
      expect(manager.allRecords()).toMatchObject([
        {
          phase: "error",
          keepBranch: expect.any(String),
          pendingRemoval: { deleteBranch: false, missing: expect.any(String) },
        },
      ]);
      await restart();
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it("still keeps the branch when Git was killed and nobody could tell what it had removed", async () => {
      const { record, tip, seen } = await keptButNotRemoved();
      rmSync(path.join(record.path, "dist"), { recursive: true });
      const killed = path.join(root, "killed");
      const restore = wrapGit(
        () => `case "$*" in
          *" worktree remove "*) touch '${killed}'; kill -9 $$;;
          *" status "*) if [ -e '${killed}' ]; then echo broken >&2; exit 1; fi;;
        esac`,
      );
      await expect(
        manager.remove(repo, { path: record.path, deleteBranch: true, keepBranch: seen }),
      ).rejects.toMatchObject({ code: "WORKTREE_GIT_FAILED" });
      restore();
      expect(manager.allRecords()).toMatchObject([{ phase: "error", keepBranch: seen }]);
      await restart();
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it.each(["the files changed", "Git removed nothing"])(
      "still keeps the branch when the owner decided to delete it but %s",
      async (what) => {
        const { record, tip, seen } = await keptButNotRemoved();
        rmSync(path.join(record.path, "dist"), { recursive: true });
        const restore =
          what === "Git removed nothing"
            ? wrapGit(() => `case "$*" in *" worktree remove "*) kill -9 $$; esac`)
            : undefined;
        if (!restore) writeFileSync(path.join(record.path, "late.txt"), "late\n");
        await expect(
          manager.remove(repo, { path: record.path, deleteBranch: true, keepBranch: seen }),
        ).rejects.toMatchObject({ code: restore ? "WORKTREE_GIT_FAILED" : "WORKTREE_UNSAFE" });
        restore?.();
        expect(manager.allRecords()).toEqual([{ ...record, keepBranch: seen }]);
        rmSync(path.join(record.path, "late.txt"), { force: true });
        await restart();
        await manager.scan();
        expect(existsSync(record.path)).toBe(false);
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

    it("remembers to keep the branch even when the request was turned down at once", async () => {
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      active = ["task"];
      await expect(
        manager.remove(repo, { path: record.path, deleteBranch: false }),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      active = [];
      await restart();
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it.each([
      ["and it was looked at in between", true],
      ["and nobody looked", false],
    ])("keeps what the owner restored and then deleted again (%s)", async (_, look) => {
      const record = await create();
      const { kept, deleted } = await stoppedHalfWay(record);
      const tip = await git(repo, "rev-parse", record.branch);
      await git(record.path, "restore", "--", deleted);
      if (look) expect(await status(record)).toMatchObject({ dirty: true });
      rmSync(deleted);
      await restart();
      expect(await status(record)).toMatchObject({ dirty: true, removable: false });
      await manager.scan();
      await manager.scan();
      expect([existsSync(deleted), existsSync(kept)]).toEqual([false, true]);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
    });

    it("does not finish a cleanup once somebody worked in the folder, even without leaving a trace", async () => {
      const record = await create();
      const { kept, deleted } = await stoppedHalfWay(record);
      const note = path.join(record.path, "note.txt");
      writeFileSync(note, "mine\n");
      rmSync(note);
      await restart();
      await manager.scan();
      expect([existsSync(deleted), existsSync(kept)]).toEqual([false, true]);
      // 缺的补回来以后，就和没清理过一样，照常能清
      await git(record.path, "restore", "--", "first.txt", "other.txt");
      await manager.remove(repo, { path: record.path });
      expect(existsSync(record.path)).toBe(false);
    });

    it("goes back to usable when a resumed cleanup is stopped by a new task, then finishes", async () => {
      ignore("dist/");
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      rmSync(path.join(record.path, "feature.txt"));
      mkdirSync(path.join(record.path, "dist"));
      writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
      const interrupted = {
        ...record,
        phase: "error",
        pendingRemoval: {
          roomId: record.roomId,
          branch: record.branch,
          headCommit: tip,
          deleteBranch: true,
          batchId: null,
          missing: missingKey(record.path, ["feature.txt"]),
        },
      };
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
        .run(JSON.stringify(interrupted), record.id);
      manager.setAutoCleanup("general", true);
      const fired = whenDeleting(() => (active = ["task"]));
      await manager.scan();
      expect(fired()).toBe(true);
      expect(readFileSync(path.join(record.path, "feature.txt"), "utf8")).toBe("done\n");
      expect(manager.allRecords()).toEqual([record]);
      active = [];
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(await branchExists(record.branch)).toBe(false);
    });

    it("does not tell the owner again on every scan when build output keeps coming back", async () => {
      ignore("dist/");
      const batches: unknown[] = [];
      await manager.close();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        statusCacheMs: 0,
        onCleanup: (batch) => batches.push(batch),
      });
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      const dist = path.join(record.path, "dist");
      mkdirSync(dist);
      writeFileSync(path.join(dist, "0.js"), "x\n");
      manager.setAutoCleanup("general", true);
      const unlink = userFs.unlinkSync;
      let next = 0;
      vi.spyOn(userFs, "unlinkSync").mockImplementation((file) => {
        writeFileSync(path.join(dist, `${++next}.js`), "x\n");
        unlink(file);
      });
      for (let scan = 0; scan < 8; scan++) await manager.scan();
      expect(batches).toHaveLength(1);
      expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      vi.restoreAllMocks();
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
    });

    it.each(["a task", "a room", "turning automatic cleanup off"])(
      "stops an automatic cleanup when %s gets in while files are being deleted",
      async (kind) => {
        ignore("dist/");
        const record = await create();
        const tip = await commitFile(record.path, "feature.txt", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        mkdirSync(path.join(record.path, "dist"));
        writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
        manager.setAutoCleanup("general", true);
        const fired = whenDeleting(() => {
          if (kind === "a task") active = ["task"];
          else if (kind === "a room") database.createRoom({ id: "inside", workspace: record.path });
          else manager.setAutoCleanup("general", false);
        });
        await manager.scan();
        expect(fired()).toBe(true);
        expect(readFileSync(path.join(record.path, "feature.txt"), "utf8")).toBe("done\n");
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
        // 刚接手它的任务要能照常开工，不能记成清理中断
        expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
        expect(manager.allRecords()[0]?.pendingRemoval).toBeUndefined();
        if (kind !== "a task") return;
        active = [];
        await manager.scan();
        expect(existsSync(record.path)).toBe(false);
      },
    );

    it.each(["an agent", "a room"])(
      "stops deleting a worktree Hive did not create when %s moves in",
      async (kind) => {
        ignore("dist/");
        const directory = await manualWorktree("by-hand", "-b", "fix/by-hand");
        mkdirSync(path.join(directory, "dist"));
        writeFileSync(path.join(directory, "dist/index.js"), "x\n");
        const { confirmation } = await manager.manualPreview(repo, directory);
        whenDeleting(() => {
          if (kind === "an agent") agentDirectories = [directory];
          else database.createRoom({ id: "inside", workspace: directory });
        });
        await expect(removeManual(directory, confirmation)).rejects.toThrow("清理停下了");
        expect(existsSync(path.join(directory, "first.txt"))).toBe(true);
        expect(await branchExists("fix/by-hand")).toBe(true);
      },
    );

    it("stops discarding when a task starts while files are being deleted", async () => {
      ignore("dist/");
      const record = await create();
      const tip = await commitFile(record.path, "lost.txt", "lost\n");
      mkdirSync(path.join(record.path, "dist"));
      writeFileSync(path.join(record.path, "dist/index.js"), "x\n");
      const preview = await manager.discardPreview(repo, record.path);
      whenDeleting(() => (active = ["task"]));
      await expect(
        manager.discard(repo, {
          path: record.path,
          expectedCommit: preview.headCommit,
          confirmation: preview.confirmation,
          by: "Alice",
        }),
      ).rejects.toThrow("清理停下了");
      expect(existsSync(path.join(record.path, "lost.txt"))).toBe(true);
      expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      expect(manager.allRecords()).toMatchObject([{ id: record.id, phase: "ready" }]);
      expect(manager.allRecords()[0]?.discardFailed).toBeUndefined();
    });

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
          execFileSync(
            "git",
            ["-c", "core.filesRefLockTimeout=0", "update-ref", "-d", "refs/heads/temporary"],
            { cwd: repo, stdio: "pipe" },
          );
        if (when === "before the final checks") {
          after("manualScope", 2, drop);
          await expect(removeManual(directory, preview.confirmation)).rejects.toThrow("有变化");
          expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
        } else {
          const fired = whenDeleting(() => expect(drop).toThrow());
          await removeManual(directory, preview.confirmation);
          expect(fired()).toBe(true);
          expect(await git(repo, "rev-parse", "temporary")).toBe(tip);
        }
      },
    );
  });

  it
    .skipIf(process.platform === "win32")
    .each(
      ["agent", "automatic", "manual", "discard"].flatMap((kind) =>
        ["gitdir", "commondir"].map((name) => [kind, name] as const),
      ),
    )("accepts a stable private pointer symlink for %s (%s, #5727)", async (kind, name) => {
    const record = kind === "manual" ? undefined : await create();
    const directory = record?.path ?? (await manualWorktree("other", "-b", "other"));
    const branch = record?.branch ?? "other";
    const tip = await commitFile(directory, "only.txt", "only\n");
    if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
    const own = await git(directory, "rev-parse", "--absolute-git-dir");
    const pointer = path.join(own, name);
    const target = path.join(root, "pointer");
    const original = readFileSync(pointer, "utf8");
    renameSync(pointer, target);
    symlinkSync(path.relative(own, target), pointer);
    expect(await git(directory, "status", "--porcelain")).toBe("");
    if (record) {
      const item = await status(record);
      expect(kind === "discard" ? item.discardable : item.removable).toBe(true);
    } else {
      expect(
        (await manager.manual(repo)).find((entry) => entry.path === directory)?.removable,
      ).toBe(true);
    }
    await removeBy(kind, directory, tip);
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(own)).toBe(false);
    expect(await branchExists(branch)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(original);
  });

  it
    .skipIf(process.platform === "win32")
    .each(
      ["manual", "discard"].flatMap((kind) =>
        ["gitdir", "commondir"].map((name) => [kind, name] as const),
      ),
    )("asks %s to review a changed %s symlink destination (#5727)", async (kind, name) => {
    const record = kind === "manual" ? undefined : await create();
    const directory = record?.path ?? (await manualWorktree("other", "-b", "other"));
    const tip = await commitFile(directory, "only.txt", "only\n");
    const own = await git(directory, "rev-parse", "--absolute-git-dir");
    const pointer = path.join(own, name);
    const target = path.join(root, "pointer");
    renameSync(pointer, target);
    symlinkSync(target, pointer);
    const preview = () =>
      record ? manager.discardPreview(repo, directory) : manager.manualPreview(repo, directory);
    const discard = (confirmation: string) =>
      record
        ? manager.discard(repo, { path: directory, expectedCommit: tip, by: "Alice", confirmation })
        : removeManual(directory, confirmation);
    const old = await preview();
    // 软链本身、内容和解析到的目录都不变，只换掉它指向的普通文件。
    const replacement = path.join(root, "replacement");
    copyFileSync(target, replacement);
    renameSync(replacement, target);
    await expect(discard(old.confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    expect(await git(directory, "rev-parse", "HEAD")).toBe(tip);
    expect(existsSync(path.join(own, "index"))).toBe(true);
    expect(await discard((await preview()).confirmation)).toMatchObject({
      removed: true,
      branchDeleted: true,
    });
    expect(existsSync(target)).toBe(true);
  });

  describe("edits Git was told not to show", () => {
    it("allows a clean empty checkout without an index (#5727)", async () => {
      await git(repo, "rm", "first.txt");
      await git(repo, "commit", "-m", "empty tree");
      const directory = await manualWorktree("empty", "--no-checkout", "-b", "empty");
      const tip = await git(directory, "rev-parse", "HEAD");
      expect(await removeBy("manual", directory, tip)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(existsSync(directory)).toBe(false);
    });

    it.skipIf(process.platform === "win32").each(["ready", "status"])(
      "lets ls-files finish before disposing of the private index when %s fails (#5727)",
      async (failure) => {
        const record = await create();
        const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
        const original = target.removeCheckout.bind(manager);
        const seen = path.join(root, "seen");
        vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
          const restore = wrapGit(
            () => `
case "$*" in
  *" status --porcelain=v2 "*) ${failure === "status" ? "exit 1" : ":"} ;;
  *" ls-files -v -z"*)
    test -f "$GIT_INDEX_FILE" && printf %s "$GIT_INDEX_FILE" > '${seen}' ;;
esac`,
          );
          if (failure === "ready")
            args[4] = async () => {
              throw new Error("check failed");
            };
          try {
            return await original(...args);
          } finally {
            restore();
          }
        });
        await expect(removeBy("agent", record.path, record.baseCommit)).rejects.toMatchObject({
          code: "WORKTREE_GIT_FAILED",
        });
        const snapshot = readFileSync(seen, "utf8");
        expect(path.isAbsolute(snapshot)).toBe(true);
        expect(existsSync(path.dirname(snapshot))).toBe(false);
        expect(await git(record.path, "rev-parse", "HEAD")).toBe(record.baseCommit);
        expect(await branchExists(record.branch)).toBe(true);
      },
    );

    it
      .skipIf(process.platform === "win32")
      .each(
        ["agent", "automatic", "manual", "discard"].flatMap((kind) =>
          ["registration", "index", "index parent"].flatMap((route) =>
            (route === "registration"
              ? ["--assume-unchanged", "--skip-worktree"]
              : ["--skip-worktree"]
            ).flatMap((flag) =>
              (route === "index parent" ? ["swapped"] : ["swapped", "stable"]).map(
                (mode) => [kind, route, flag, mode] as const,
              ),
            ),
          ),
        ),
      )("keeps %s on the same %s for ls-files (%s, %s, #5727)", async (kind, route, flag, mode) => {
      const record = kind === "manual" ? undefined : await create();
      const directory = record?.path ?? (await manualWorktree("other", "-b", "other"));
      const branch = record?.branch ?? "other";
      const file = path.join(directory, "Cache");
      const db = new Database(file);
      try {
        db.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('one')");
      } finally {
        db.close();
      }
      await git(directory, "add", "Cache");
      await git(directory, "commit", "-m", "first row");
      const tip = await git(directory, "rev-parse", "HEAD");
      if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
      const peer = path.join(root, "peer");
      await git(repo, "worktree", "add", "--quiet", "-b", "peer", peer, tip);
      const own = await git(directory, "rev-parse", "--absolute-git-dir");
      const other = await git(peer, "rev-parse", "--absolute-git-dir");
      await git(directory, "update-index", flag, "Cache");
      if (kind === "manual" && route === "registration") {
        await git(directory, "update-index", "--split-index");
        expect(await git(directory, "rev-parse", "--shared-index-path")).not.toBe("");
      }
      const mark = flag === "--skip-worktree" ? "S Cache" : "h Cache";
      const listed = (cwd: string) => git(cwd, "ls-files", "-v", "--", "Cache");
      expect(await listed(directory)).toBe(mark);
      expect(await listed(peer)).toBe("H Cache");

      const gate = path.join(root, "gate");
      const next = path.join(root, "next");
      if (route === "registration") {
        symlinkSync(own, gate, "dir");
        symlinkSync(other, next, "dir");
        writeFileSync(path.join(directory, ".git"), `gitdir: ${gate}\n`);
      } else if (route === "index parent") {
        // 即使先解析到原索引的真实路径，替换上级目录也能让 Git 读到另一份索引。
        mkdirSync(gate);
        mkdirSync(next);
        renameSync(path.join(own, "index"), path.join(gate, "index"));
        copyFileSync(path.join(other, "index"), path.join(next, "index"));
        symlinkSync(path.join(gate, "index"), path.join(own, "index"));
      } else {
        const index = path.join(own, "index");
        const saved = path.join(root, "index-A");
        renameSync(index, saved);
        symlinkSync(saved, gate);
        symlinkSync(path.join(other, "index"), next);
        symlinkSync(gate, index);
      }
      const statusDone = path.join(root, "status-read");
      const readyDone = path.join(root, "ready");
      const flags = path.join(root, "flags");
      const saved = path.join(root, "saved-gate");
      const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
      const original = target.removeCheckout.bind(manager);
      let checks = 0;
      let wrote = false;
      vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
        // 只在末次 ls-files -v 执行期间切换中转软链。status、登记核验和实际删除都看到 A。
        const restore = wrapGit(
          (real) => `
case "$*" in
  *" status --porcelain=v2 "*)
    '${real}' "$@" || exit $?
    touch '${statusDone}'
    exit 0 ;;
  *" ls-files -v -z"*)
    n=0
    until test -f '${statusDone}' && test -f '${readyDone}'; do
      n=$((n+1)); test "$n" -lt 500 || exit 1
      sleep 0.01
    done
    ${mode === "swapped" ? `mv '${gate}' '${saved}' && mv '${next}' '${gate}' || exit 1` : ":"}
    '${real}' "$@" > '${flags}' || exit $?
    ${mode === "swapped" ? `mv '${gate}' '${next}' && mv '${saved}' '${gate}' || exit 1` : ":"}
    cat '${flags}'
    exit 0 ;;
esac`,
        );
        const ready = args[4] as () => Promise<() => void>;
        args[4] = async () => {
          const check = await ready();
          writeFileSync(readyDone, "");
          const write = () => {
            const { ino, size } = statSync(file);
            const live = new Database(file, { fileMustExist: true });
            try {
              live.pragma("journal_mode = MEMORY");
              live.exec("INSERT INTO notes VALUES ('two')");
              expect(live.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(2);
            } finally {
              live.close();
            }
            expect(statSync(file)).toMatchObject({ ino, size });
            wrote = true;
          };
          return () => {
            if (++checks === 1) write();
            check();
          };
        };
        try {
          return await original(...args);
        } finally {
          restore();
        }
      });
      const removal = removeBy(kind, directory, tip);
      if (kind === "automatic") await removal;
      else await expect(removal).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(checks).toBe(kind === "manual" ? 2 : 1);
      expect(wrote).toBe(true);
      expect(readFileSync(flags, "utf8").split("\0")).toContain(mark);
      expect(await listed(directory)).toBe(mark);
      expect(await git(directory, "status", "--porcelain")).toBe("");
      for (const registration of [own, other])
        expect(existsSync(path.join(registration, "index"))).toBe(true);
      for (const ref of [branch, "peer"]) expect(await git(repo, "rev-parse", ref)).toBe(tip);
      const kept = new Database(file, { readonly: true, fileMustExist: true });
      try {
        expect(kept.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(kept.prepare("SELECT body FROM notes ORDER BY rowid").pluck().all()).toEqual([
          "one",
          "two",
        ]);
      } finally {
        kept.close();
      }
    });

    it.each(["--skip-worktree", "--assume-unchanged"])(
      "allows a stable %s file when the private index is unchanged (#5660)",
      async (flag) => {
        const record = await create();
        const tip = await commitFile(record.path, "done", "done\n");
        await git(repo, "merge", "--ff-only", record.branch);
        await git(record.path, "update-index", flag, "done");
        expect(await removeBy("agent", record.path, tip)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
        expect(existsSync(record.path)).toBe(false);
        expect(await branchExists(record.branch)).toBe(false);
      },
    );

    it
      .skipIf(process.platform === "win32")
      .each(
        ["agent", "automatic", "manual", "discard"].flatMap((kind) =>
          ["--skip-worktree", "--assume-unchanged"].flatMap((flag) =>
            ["wal", "database"].flatMap((part) =>
              (kind === "manual" ? ["ready"] : ["ready", "started"]).map(
                (when) => [kind, flag, part, when] as const,
              ),
            ),
          ),
        ),
      )("keeps %s %s tracked %s written in place at %s (#5660)", async (kind, flag, part, when) => {
      const record = kind === "manual" ? undefined : await create();
      const directory = record?.path ?? (await manualWorktree("other", "-b", "other"));
      const branch = record?.branch ?? "other";
      const gitDir = await git(directory, "rev-parse", "--absolute-git-dir");
      const wal = part === "wal";
      const file = path.join(directory, "dist/Cache");
      const source = path.join(root, "source");
      mkdirSync(path.dirname(file));
      const live = new Database(source);
      let log: Buffer | undefined;
      try {
        if (wal) live.pragma("journal_mode = WAL");
        live.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('one')");
        if (wal) live.pragma("wal_checkpoint(TRUNCATE)");
        copyFileSync(source, file);
        if (wal) {
          writeFileSync(file + "-wal", "");
          live.exec("INSERT INTO notes VALUES ('two')");
          log = readFileSync(source + "-wal");
        }
      } finally {
        live.close();
      }
      await git(directory, "add", "dist");
      await git(directory, "commit", "-m", "first row");
      const tip = await git(directory, "rev-parse", "HEAD");
      if (kind !== "discard") await git(repo, "merge", "--ff-only", branch);
      const name = wal ? "dist/Cache-wal" : "dist/Cache";
      await git(directory, "update-index", flag, name);
      const originalFile = statSync(path.join(directory, name), { bigint: true });
      const put = () => {
        if (log) writeFileSync(file + "-wal", log);
        else {
          const db = new Database(file, { fileMustExist: true });
          try {
            // 只改主库，不创建临时日志，父目录的时间也不变。
            db.pragma("journal_mode = MEMORY");
            db.exec("INSERT INTO notes VALUES ('two')");
          } finally {
            db.close();
          }
        }
        const changed = statSync(path.join(directory, name), { bigint: true });
        expect(changed.ino).toBe(originalFile.ino);
        if (!wal) expect(changed.size).toBe(originalFile.size);
      };
      const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
      const original = target.removeCheckout.bind(manager);
      vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
        if (when === "started") {
          const started = args[5] as () => void;
          args[5] = () => {
            started();
            put();
          };
          return original(...args);
        }
        // 等 Git 确实读完标记文件的内容，但另一项异步核对还没返回。
        const marker = path.join(root, "hashed");
        const restore = wrapGit(
          (real) => `
case "$*" in *" hash-object -- "*)
  '${real}' "$@" || exit $?
  touch '${marker}'
  exit 0
esac`,
        );
        const ready = args[4] as () => Promise<() => void>;
        args[4] = async () => {
          const check = await ready();
          await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
          put();
          return check;
        };
        try {
          return await original(...args);
        } finally {
          restore();
        }
      });
      if (kind === "automatic") await removeBy(kind, directory, tip);
      else
        await expect(removeBy(kind, directory, tip)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
      expect(existsSync(path.join(directory, ".git"))).toBe(true);
      expect(existsSync(path.join(gitDir, "HEAD"))).toBe(true);
      expect(await git(repo, "rev-parse", branch)).toBe(tip);
      expect(await git(directory, "status", "--porcelain")).toBe("");
      expect(record ? await status(record) : (await manager.manual(repo))[0]).toMatchObject({
        hidden: true,
        removable: false,
      });
      const copy = path.join(root, "restored");
      copyFileSync(file, copy);
      if (wal) copyFileSync(file + "-wal", copy + "-wal");
      const restored = new Database(copy);
      try {
        expect(restored.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(restored.prepare("SELECT body FROM notes ORDER BY rowid").pluck().all()).toEqual([
          "one",
          "two",
        ]);
      } finally {
        restored.close();
      }
    });

    it.each(["--assume-unchanged", "--skip-worktree"])(
      "rechecks the private index even if %s was set after listing files (#5660)",
      async (flag) => {
        const record = await create();
        const tip = await commitFile(record.path, "tracked.txt", "one\n");
        await git(repo, "merge", "--ff-only", record.branch);
        const target = internals<{ removeCheckout: (...args: unknown[]) => Promise<void> }>();
        const original = target.removeCheckout.bind(manager);
        vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
          const started = args[5] as () => void;
          args[5] = () => {
            started();
            execFileSync("git", ["update-index", flag, "tracked.txt"], { cwd: record.path });
            writeFileSync(path.join(record.path, "tracked.txt"), "two\n");
          };
          return original(...args);
        });
        await expect(removeBy("agent", record.path, tip)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(readFileSync(path.join(record.path, "tracked.txt"), "utf8")).toBe("two\n");
        expect(await git(repo, "rev-parse", record.branch)).toBe(tip);
      },
    );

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

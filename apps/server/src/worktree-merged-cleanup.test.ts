import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedWorktree, Participant } from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 30_000 });

describe("cleaning up merged worktrees", () => {
  let root: string;
  let repo: string;
  let database: HiveDatabase;
  let agent: Participant;
  let manager: WorktreeManager;
  let active: string[];
  let agentDirectories: string[];
  let audit: ReturnType<typeof vi.fn<(message: string, details: Record<string, string>) => void>>;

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
  async function identify(cwd: string) {
    await git(cwd, "config", "user.email", "test@example.invalid");
    await git(cwd, "config", "user.name", "Test");
    await git(cwd, "config", "commit.gpgsign", "false");
  }
  const branchExists = async (branch: string) =>
    (await worktreeGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code ===
    0;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-merged-")));
    repo = path.join(root, "repo");
    mkdirSync(repo);
    await git(repo, "init", "-b", "main");
    await identify(repo);
    writeFileSync(path.join(repo, ".gitignore"), "*.log\n.env*\nout/\nvendor/\n");
    await git(repo, "add", ".");
    await commitFile(repo, "first.txt", "first\n", "initial");
    database = new HiveDatabase(":memory:");
    agent = database.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
    active = [];
    agentDirectories = [];
    audit = vi.fn();
    manager = new WorktreeManager({
      database,
      activeInvocations: () => active,
      agentDirectories: () => agentDirectories,
      audit,
      statusCacheMs: 0,
    });
  });
  afterEach(async () => {
    await manager.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  const create = async (slug = "feature") =>
    (await manager.create(repo, agent, "Alice", [randomUUID()], { slug })).worktree;
  const status = async (record: ManagedWorktree) =>
    (await manager.list(repo)).find((item) => item.worktree.id === record.id)!;
  /** 建一个远端，并在另一份 clone 里干活，模拟别处推上去、本机主分支没更新 */
  async function remote() {
    const bare = path.join(root, "origin.git");
    await git(root, "clone", "--bare", "--quiet", repo, bare);
    await git(repo, "remote", "add", "origin", bare);
    await git(repo, "fetch", "--quiet", "origin");
    const other = path.join(root, "other");
    await git(root, "clone", "--quiet", bare, other);
    await identify(other);
    return { bare, other };
  }

  describe("merge detection", () => {
    it("trusts the remote main branch when the local one is behind, and deletes the branch too", async () => {
      await remote();
      const record = await create();
      const tip = await commitFile(record.path, "feature.txt", "done\n");
      expect(await status(record)).toMatchObject({ merged: false, removable: false });
      await git(record.path, "push", "--quiet", "origin", "HEAD:main");
      expect(await status(record)).toMatchObject({
        merged: true,
        mergeMethod: "ancestor",
        mergedInto: "origin/main",
        removable: true,
      });
      expect(await status(record)).not.toHaveProperty("unpushed");
      expect(await git(repo, "rev-parse", "main")).not.toBe(tip);
      await git(repo, "config", `branch.${record.branch}.remote`, "origin");
      expect(await manager.remove(repo, { path: record.path })).toEqual({
        removed: true,
        branchDeleted: true,
      });
      expect(existsSync(record.path)).toBe(false);
      expect(await branchExists(record.branch)).toBe(false);
      expect(readFileSync(path.join(repo, ".git/config"), "utf8")).not.toContain(record.branch);
    });

    it("says so when a branch only reached the local main branch", async () => {
      await remote();
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      expect(await status(record)).toMatchObject({
        merged: true,
        mergedInto: "main",
        unpushed: true,
        removable: true,
      });
    });

    it("recognizes commits whose dates were rewritten before merging, and records the deleted tip", async () => {
      const record = await create();
      await commitFile(record.path, "one.txt", "one\n");
      const tip = await commitFile(record.path, "two.txt", "two\n");
      await commitFile(repo, "other.txt", "other\n");
      await git(repo, "checkout", "-q", "-b", "rewritten", record.branch);
      await git(repo, "rebase", "--quiet", "--ignore-date", "main");
      await git(repo, "checkout", "-q", "main");
      await git(repo, "merge", "--no-ff", "-m", "merge rewritten", "rewritten");
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
      expect(await manager.remove(repo, { path: record.path })).toMatchObject({
        branchDeleted: true,
      });
      expect(await branchExists(record.branch)).toBe(false);
      // 原来的提交哪儿都够不着了，靠日志里的提交号找回
      expect(audit).toHaveBeenCalledWith(
        expect.stringContaining(tip.slice(0, 12)),
        expect.objectContaining({ branch: record.branch, headCommit: tip }),
      );
    });

    it("looks past merges of main into the branch, unless they carry changes of their own", async () => {
      const plain = await create("plain");
      const evil = await create("evil");
      for (const record of [plain, evil])
        await commitFile(record.path, `${record.slug}.txt`, "work\n");
      await commitFile(repo, "other.txt", "other\n");
      await git(plain.path, "merge", "--no-edit", "main");
      await git(evil.path, "merge", "--no-commit", "--no-ff", "main");
      await commitFile(evil.path, "sneaked.txt", "only in the merge\n", "merge main");
      for (const record of [plain, evil]) {
        await commitFile(record.path, `${record.slug}-2.txt`, "more\n");
        const commits = await git(
          repo,
          "rev-list",
          "--reverse",
          "--no-merges",
          record.branch,
          "^main",
        );
        await git(repo, "cherry-pick", ...commits.split("\n"));
      }
      expect(await status(plain)).toMatchObject({ merged: true, mergeMethod: "patches" });
      expect(await status(evil)).toMatchObject({ merged: false, removable: false });
    });

    it("still finds the merge after main moved on by hundreds of commits", async () => {
      const record = await create();
      await commitFile(record.path, "one.txt", "one\n");
      await commitFile(record.path, "two.txt", "two\n");
      await commitFile(repo, "other.txt", "other\n");
      await git(repo, "cherry-pick", `${record.baseCommit}..${record.branch}`);
      const history = Array.from({ length: 700 }, (_, index) =>
        [
          "commit refs/heads/main",
          `committer Test <test@example.invalid> ${1_800_000_000 + index} +0000`,
          "data 1",
          "x",
          ...(index ? [] : [`from ${"refs/heads/main^0"}`]),
          "M 100644 inline later.txt",
          `data ${String(index).length}`,
          String(index),
          "",
        ].join("\n"),
      ).join("");
      const imported = await worktreeGit(repo, ["fast-import", "--quiet"], history);
      expect(imported).toMatchObject({ code: 0 });
      expect(await status(record)).toMatchObject({ merged: true, mergeMethod: "patches" });
    });

    it("keeps a branch that got a new commit while its directory was being removed", async () => {
      const record = await create();
      const internals = manager as unknown as {
        stillRegistered: (item: ManagedWorktree) => boolean;
      };
      const original = internals.stillRegistered.bind(manager);
      let late: string | undefined;
      const tree = await git(repo, "rev-parse", "main^{tree}");
      const commit = await git(repo, "commit-tree", tree, "-p", record.baseCommit, "-m", "late");
      const { execFileSync } = await import("node:child_process");
      vi.spyOn(internals, "stillRegistered").mockImplementation((item) => {
        if (!late && !existsSync(record.path)) {
          execFileSync("git", ["-C", repo, "update-ref", `refs/heads/${record.branch}`, commit]);
          late = commit;
        }
        return original(item);
      });
      expect(await manager.remove(repo, { path: record.path })).toMatchObject({
        removed: true,
        branchDeleted: false,
        branchError: expect.stringContaining("已保留"),
      });
      expect(await git(repo, "rev-parse", record.branch)).toBe(late);
    });

    it("fetches the remote main branch only on request, and says when it could not", async () => {
      const { bare, other } = await remote();
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(record.path, "push", "--quiet", "origin", `HEAD:${record.branch}`);
      await git(other, "fetch", "--quiet");
      await git(other, "merge", "--no-ff", "-m", "merge elsewhere", `origin/${record.branch}`);
      await git(other, "push", "--quiet", "origin", "main");
      const local = await git(repo, "rev-parse", "main");
      expect(await manager.remote(repo)).toEqual({ name: "origin/main" });
      expect(await status(record)).toMatchObject({ merged: false });
      expect(await manager.remote(repo, true)).toEqual({
        name: "origin/main",
        checkedAt: expect.any(String),
      });
      expect(await status(record)).toMatchObject({ merged: true, mergedInto: "origin/main" });
      // 只动远端跟踪分支，不碰本机主分支，也不留 FETCH_HEAD
      expect(await git(repo, "rev-parse", "main")).toBe(local);
      rmSync(bare, { recursive: true });
      expect(await manager.remote(repo, true)).toMatchObject({ failed: true });
      expect(await status(record)).toMatchObject({ merged: true });
    });

    it("has no remote to report without a remote main branch", async () => {
      expect(await manager.remote(repo, true)).toBeUndefined();
    });
  });

  describe("leftover files", () => {
    it("removes a merged worktree with its leftovers only after the exact list was reviewed", async () => {
      const record = await create();
      writeFileSync(path.join(record.path, "dev.log"), "log\n");
      writeFileSync(path.join(record.path, ".env.local"), "KEY=1\n");
      expect(await status(record)).toMatchObject({
        merged: true,
        ignored: true,
        removable: false,
        clearable: true,
        discardable: false,
      });
      const { headCommit, leftovers } = await manager.leftoversPreview(repo, record.path);
      expect(leftovers).toMatchObject({ files: 2, sensitive: [".env.local"] });
      const remove = (extra: { leftovers?: string; automatic?: boolean } = {}) =>
        manager.remove(repo, { path: record.path, expectedCommit: headCommit, ...extra });
      const refused = { code: "WORKTREE_UNSAFE" };
      await expect(remove()).rejects.toMatchObject(refused);
      await expect(remove({ leftovers: "0".repeat(64) })).rejects.toMatchObject(refused);
      await expect(
        remove({ leftovers: leftovers.confirmation, automatic: true }),
      ).rejects.toMatchObject(refused);
      // 看完清单又冒出新文件：不删
      writeFileSync(path.join(record.path, "late.log"), "late\n");
      await expect(remove({ leftovers: leftovers.confirmation })).rejects.toThrow("残留文件有变化");
      expect(existsSync(path.join(record.path, ".env.local"))).toBe(true);
      const again = await manager.leftoversPreview(repo, record.path);
      active = ["task"];
      await expect(remove({ leftovers: again.leftovers.confirmation })).rejects.toMatchObject(
        refused,
      );
      active = [];
      expect(await remove({ leftovers: again.leftovers.confirmation })).toEqual({
        removed: true,
        branchDeleted: true,
      });
      expect(existsSync(record.path)).toBe(false);
      expect(audit).toHaveBeenCalledWith(
        expect.stringContaining("残留文件 3 个"),
        expect.objectContaining({ leftovers: ".env.local, dev.log, late.log" }),
      );
    });

    it("does not let a reviewed list cover uncommitted work, unmerged commits or nested repositories", async () => {
      const record = await create();
      writeFileSync(path.join(record.path, "dev.log"), "log\n");
      const { leftovers } = await manager.leftoversPreview(repo, record.path);
      const remove = () =>
        manager.remove(repo, { path: record.path, leftovers: leftovers.confirmation });
      writeFileSync(path.join(record.path, "new.ts"), "export {};\n");
      expect(await status(record)).toMatchObject({ clearable: false });
      await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await git(record.path, "add", "new.ts");
      await git(record.path, "commit", "-m", "unmerged");
      expect(await status(record)).toMatchObject({ clearable: false, discardable: true });
      await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      mkdirSync(path.join(record.path, "vendor/tool"), { recursive: true });
      await git(path.join(record.path, "vendor/tool"), "init", "--quiet");
      await expect(manager.leftoversPreview(repo, record.path)).rejects.toThrow("另一个 Git 仓库");
      expect(existsSync(record.path)).toBe(true);
    });

    it("never sweeps up leftovers automatically", async () => {
      const record = await create();
      await commitFile(record.path, "feature.txt", "done\n");
      await git(repo, "merge", "--ff-only", record.branch);
      writeFileSync(path.join(record.path, "dev.log"), "log\n");
      manager.setAutoCleanup("general", true);
      await manager.scan();
      expect(existsSync(record.path)).toBe(true);
      rmSync(path.join(record.path, "dev.log"));
      await manager.scan();
      expect(existsSync(record.path)).toBe(false);
      expect(await branchExists(record.branch)).toBe(false);
    });

    it("discards an unmerged line with leftovers once both lists were reviewed", async () => {
      const record = await create();
      await commitFile(record.path, "first.txt", "first\nlost\n");
      writeFileSync(path.join(record.path, "dev.log"), "log\n");
      const preview = await manager.discardPreview(repo, record.path);
      expect(preview).toMatchObject({
        total: 1,
        unmatched: { target: "main", total: 1, files: [{ path: "first.txt", lines: 1 }] },
        leftovers: { files: 1 },
      });
      const discard = (leftovers?: string) =>
        manager.discard(repo, {
          path: record.path,
          expectedCommit: preview.headCommit,
          confirmation: preview.confirmation,
          by: "Alice",
          leftovers,
        });
      // 旧页面不带清单凭据，也不会告诉房主有这些文件：不删
      await expect(discard()).rejects.toThrow("残留文件有变化");
      expect(await discard(preview.leftovers!.confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(await branchExists(record.branch)).toBe(false);
    });
  });

  describe("worktrees Hive did not create", () => {
    /** at：-b 新分支名、--detach，或已有的分支 */
    const add = async (name: string, ...at: string[]) => {
      const directory = path.join(root, "manual", name);
      const [first = "", ...rest] = at;
      await git(
        repo,
        "worktree",
        "add",
        "--quiet",
        ...(first.startsWith("-") ? [...at, directory] : [...rest, directory, first]),
      );
      return directory;
    };
    /** git 按目录顺序列，不按建的先后 */
    const listed = async () =>
      (await manager.manual(repo)).sort((a, b) => a.path.localeCompare(b.path));
    const remove = (directory: string, confirmation: string) =>
      manager.removeManual(repo, { path: directory, confirmation, roomId: "general", by: "Alice" });

    it("checks each one once when several windows open the list together", async () => {
      const one = await add("one", "-b", "fix/one");
      const two = await add("two", "-b", "fix/two");
      type Inspect = (repository: unknown, item: { path: string }) => Promise<unknown>;
      const target = manager as unknown as { inspectManual: Inspect };
      const original = target.inspectManual.bind(manager);
      const seen: string[] = [];
      const waiting: Array<() => void> = [];
      vi.spyOn(target, "inspectManual").mockImplementation(async (...args) => {
        seen.push(args[1].path);
        await new Promise<void>((resolve) => waiting.push(resolve));
        return original(...args);
      });
      const release = () => waiting.splice(0).forEach((resolve) => resolve());
      const lists = [listed(), listed(), listed()];
      await vi.waitFor(() => expect(waiting).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(seen.sort()).toEqual([one, two]);
      // 点「刷新」是要看现在的样子：先前开始的那次可能已经看过去了
      writeFileSync(path.join(one, "new.ts"), "export {};\n");
      const fresh = manager.manual(repo, { fresh: true });
      await vi.waitFor(() => expect(waiting).toHaveLength(4));
      release();
      expect((await fresh).find((item) => item.path === one)).toMatchObject({ untracked: true });
      for (const rows of await Promise.all(lists))
        expect(rows.map((item) => item.path)).toEqual([one, two]);
      expect(seen).toHaveLength(4);
      // 核对完了，下次重新看
      const again = listed();
      await vi.waitFor(() => expect(waiting).toHaveLength(2));
      release();
      expect((await again)[0]).toMatchObject({ path: one, untracked: true });
    });

    it("waits for a refresh that is under way instead of showing what it saw before", async () => {
      const one = await add("one", "-b", "fix/one");
      expect((await listed())[0]).not.toMatchObject({ untracked: true });
      type Inspect = (...args: unknown[]) => Promise<unknown>;
      const target = manager as unknown as { inspectManual: Inspect };
      const original = target.inspectManual.bind(manager);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const inspect = vi.spyOn(target, "inspectManual").mockImplementation(async (...args) => {
        await held;
        return original(...args);
      });
      writeFileSync(path.join(one, "new.ts"), "export {};\n");
      const fresh = manager.manual(repo, { fresh: true });
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(1));
      const other = listed();
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      for (const rows of await Promise.all([fresh, other]))
        expect(rows).toMatchObject([{ path: one, untracked: true }]);
      expect(inspect).toHaveBeenCalledTimes(1);
    });

    it("lists them apart from registered ones and removes a reviewed one with its branch", async () => {
      const record = await create();
      const merged = await add("merged", "-b", "fix/merged");
      writeFileSync(path.join(merged, "dev.log"), "log\n");
      const dirty = await add("dirty", "-b", "fix/dirty");
      writeFileSync(path.join(dirty, "new.ts"), "export {};\n");
      const rows = await listed();
      expect(rows.map((item) => item.path)).toEqual([dirty, merged]);
      expect(rows[1]).toMatchObject({
        branch: "fix/merged",
        merged: true,
        ignored: true,
        removable: true,
        activeAt: expect.any(String),
      });
      expect(rows[0]).toMatchObject({ untracked: true, removable: false });
      expect((await manager.list(repo)).map((item) => item.worktree.id)).toEqual([record.id]);

      const preview = await manager.manualPreview(repo, merged);
      expect(preview).toMatchObject({ merged: true, total: 0, leftovers: { files: 1 } });
      writeFileSync(path.join(merged, "late.log"), "late\n");
      await expect(remove(merged, preview.confirmation)).rejects.toThrow("有变化");
      const { confirmation } = await manager.manualPreview(repo, merged);
      expect(await remove(merged, confirmation)).toEqual({
        removed: true,
        branchDeleted: true,
        branch: "fix/merged",
      });
      expect(existsSync(merged)).toBe(false);
      expect(await branchExists("fix/merged")).toBe(false);
      await expect(manager.manualPreview(repo, dirty)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      for (const target of [record.path, repo, path.join(root, "nowhere")])
        await expect(manager.manualPreview(repo, target)).rejects.toMatchObject({
          code: "WORKTREE_UNREGISTERED",
        });
    });

    it("lists what an unmerged one would lose and refuses once it moved on", async () => {
      const directory = await add("unmerged", "-b", "fix/unmerged");
      await commitFile(directory, "lost.txt", "lost\n", "only here");
      const preview = await manager.manualPreview(repo, directory);
      expect(preview).toMatchObject({
        merged: false,
        total: 1,
        commits: [{ subject: "only here" }],
        unmatched: { total: 1, files: [{ path: "lost.txt" }] },
      });
      await commitFile(directory, "more.txt", "more\n");
      await expect(remove(directory, preview.confirmation)).rejects.toThrow("有变化");
      const { confirmation } = await manager.manualPreview(repo, directory);
      await remove(directory, confirmation);
      expect(await branchExists("fix/unmerged")).toBe(false);
    });

    it("keeps the main branch and commits other branches still hold", async () => {
      await git(repo, "checkout", "-q", "-b", "elsewhere");
      const main = await add("main", "main");
      const detached = await add("detached", "--detach");
      const orphan = await commitFile(detached, "loose.txt", "loose\n", "loose commit");
      expect(await manager.manualPreview(repo, detached)).toMatchObject({
        total: 1,
        commits: [{ hash: orphan }],
      });
      await git(repo, "branch", "holder", orphan);
      expect(await manager.manualPreview(repo, detached)).toMatchObject({ total: 0 });
      for (const directory of [main, detached]) {
        const preview = await manager.manualPreview(repo, directory);
        expect(await remove(directory, preview.confirmation)).toMatchObject({
          removed: true,
          branchDeleted: false,
        });
      }
      expect(await branchExists("main")).toBe(true);
      expect(await branchExists("holder")).toBe(true);
    });

    it("protects locked ones and the working directories of rooms and agents", async () => {
      const locked = await add("locked", "-b", "fix/locked");
      const room = await add("room", "-b", "fix/room");
      const agentHome = await add("agent", "-b", "fix/agent");
      const plain = await add("plain", "-b", "fix/plain");
      const { confirmation } = await manager.manualPreview(repo, plain);
      await git(repo, "worktree", "lock", locked);
      database.createRoom({ id: "inside", name: "inside", workspace: room });
      agentDirectories = [path.join(agentHome, "packages")];
      expect((await listed()).map((item) => [item.branch, item.blocked, item.removable])).toEqual([
        ["fix/agent", "workspace", false],
        ["fix/locked", "locked", false],
        ["fix/plain", undefined, true],
        ["fix/room", "workspace", false],
      ]);
      for (const directory of [locked, room, agentHome])
        await expect(manager.manualPreview(repo, directory)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
      // 看过清单以后才有 Agent 进去干活，也不删
      agentDirectories = [plain];
      await expect(remove(plain, confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(plain)).toBe(true);
    });
  });
});

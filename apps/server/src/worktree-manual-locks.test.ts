import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "./database.js";
import { userFsPromises } from "./user-fs.js";
import { manualRefStore } from "./worktree-manual-refs.js";
import { manualTransaction } from "./worktree-manual-transaction.js";
import * as refs from "./worktree-refs.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 20_000 });

describe("locks held while removing a reviewed manual worktree", () => {
  const branch = "fix/topic";
  const ref = `refs/heads/${branch}`;
  let root: string;
  let repo: string;
  let directory: string;
  let head: string;
  let file: string;
  let database: HiveDatabase;
  let manager: WorktreeManager;

  async function git(cwd: string, ...args: string[]) {
    const result = await worktreeGit(cwd, args);
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  const newCommit = (cwd: string) =>
    git(
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      head,
      "-m",
      "later",
    );
  const remove = (confirmation: string) =>
    manager.removeManual(repo, { path: directory, confirmation, roomId: "general", by: "Alice" });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-manual-locks-")));
    repo = path.join(root, "a");
    directory = path.join(root, "manual");
    file = path.join(repo, ".git", ref);
    await git(root, "init", "-q", "-b", "main", repo);
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "core.logAllRefUpdates", "true");
    await git(repo, "commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial");
    head = await git(repo, "rev-parse", "HEAD");
    await git(repo, "worktree", "add", "-qb", branch, directory);
    database = new HiveDatabase(":memory:");
    manager = new WorktreeManager({ database, activeInvocations: () => [] });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 目录已移除、删除分支的事务已 prepare，正在最后核对是否有人改用了这条分支。
  function afterPrepare(change: () => void | Promise<void>) {
    const { readdir } = userFsPromises;
    let fired = false;
    vi.spyOn(userFsPromises, "readdir").mockImplementation((async (
      ...args: Parameters<typeof readdir>
    ) => {
      const entries = await readdir(...args);
      if (!fired && !existsSync(directory) && existsSync(file + ".lock")) {
        fired = true;
        await change();
      }
      return entries;
    }) as typeof readdir);
  }

  function afterCheck(at: number, change: () => void) {
    const target = manager as unknown as {
      manualUnchanged: (...args: unknown[]) => Promise<() => boolean>;
    };
    const run = target.manualUnchanged.bind(target);
    let calls = 0;
    vi.spyOn(target, "manualUnchanged").mockImplementation(async (...args) => {
      const done = await run(...args);
      return () => {
        if (++calls === at) change();
        return done();
      };
    });
  }

  function afterRemoval(change: () => void) {
    const target = manager as unknown as { removeCheckout: (...args: unknown[]) => Promise<void> };
    const run = target.removeCheckout.bind(target);
    vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
      await run(...args);
      change();
    });
  }

  function expectUnlocked() {
    const files = readdirSync(path.join(repo, ".git"), { recursive: true, encoding: "utf8" });
    expect(files.filter((name) => name.endsWith(".lock") || name === "packed-refs.new")).toEqual(
      [],
    );
  }

  it.each(["checkout", "branch"])(
    "anchors missing packed-ref parents before the %s transaction",
    (phase) => {
      const heads = path.join(root, "heads");
      const saved = path.join(root, "original");
      const suffix = path.join("nested", "topic", "ref.lock");
      const pending = path.join(heads, suffix);
      const required = phase === "checkout" ? path.join(root, "HEAD.lock") : pending;
      mkdirSync(heads);
      const guard = manualTransaction([required, pending], required);
      try {
        // 用临时文件表示 Git 在 prepare 中才创建的锁。记录完成时原目录已被移走。
        mkdirSync(path.dirname(pending), { recursive: true });
        writeFileSync(pending, "original");
        if (pending !== required) writeFileSync(required, "HEAD");
        renameSync(heads, saved);
        mkdirSync(path.dirname(pending), { recursive: true });
        writeFileSync(pending, "unrelated");
        guard.prepared();
        expect(guard.intact(true)).toBe(false);
        guard.discard();
        expect(readFileSync(pending, "utf8")).toBe("unrelated");
        if (process.platform === "darwin" || process.platform === "linux")
          expect(existsSync(path.join(saved, suffix))).toBe(false);
      } finally {
        guard.close();
      }
    },
  );

  it.each(["checkout", "branch"])("tracks intermediate symbolic refs during %s", async (phase) => {
    const common = path.join(repo, ".git");
    const own = await git(directory, "rev-parse", "--absolute-git-dir");
    const middle = "refs/heads/aliases/current";
    const last = "refs/heads/trunk";
    await git(repo, "branch", "-m", "main", "trunk");
    await git(repo, "symbolic-ref", middle, last);
    await git(repo, "symbolic-ref", "refs/heads/main", middle);
    const storage = manualRefStore(common, own, "files", ["refs/heads/main", last, ref]);
    const guard = storage.transaction(phase === "branch" ? ref : undefined);
    const alias = path.join(common, middle);
    const lock = alias + ".lock";
    try {
      writeFileSync(phase === "branch" ? file + ".lock" : path.join(own, "HEAD.lock"), "");
      writeFileSync(lock, "");
      guard.prepared();
      expect(guard.intact()).toBe(true);
      renameSync(path.dirname(alias), path.join(root, "original"));
      expect(guard.intact(true)).toBe(false);
      expect(() => storage.verify()).toThrow();
    } finally {
      guard.close();
    }
  });

  it("still allows cleanup with a two-hop main alias", async () => {
    await git(repo, "branch", "-m", "main", "trunk");
    await git(repo, "symbolic-ref", "refs/heads/aliases/current", "refs/heads/trunk");
    await git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/aliases/current");
    const { confirmation } = await manager.manualPreview(repo, directory);
    expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: true });
    expect(await git(repo, "rev-parse", "main")).toBe(head);
    expectUnlocked();
  });

  it.each([
    "first check",
    "final check",
    "after removal",
    "branch prepared",
    "logs only",
    "unchanged",
  ])("never releases another repository's pending update (%s)", async (when) => {
    const other = path.join(root, "b");
    await git(root, "clone", "--no-local", "-q", repo, other);
    await git(other, "config", "core.logAllRefUpdates", "true");
    await git(other, "branch", branch, head);
    const next = await newCommit(other);
    const { confirmation } = await manager.manualPreview(repo, directory);
    const relative = path.dirname(when === "logs only" ? "logs/" + ref : ref);
    const original = path.join(repo, ".git", relative);
    const saved = path.join(root, "saved");
    const otherFile = path.join(other, ".git", ref);
    let sawLock = false;
    const redirect = () => {
      sawLock = existsSync(file + ".lock");
      if (when === "unchanged") return;
      renameSync(original, saved);
      symlinkSync(path.join(other, ".git", relative), original, "junction");
    };
    if (when === "first check") afterCheck(1, redirect);
    else if (when === "final check") afterCheck(2, redirect);
    else if (when === "after removal") afterRemoval(redirect);
    else afterPrepare(redirect);

    // B 真正持有同名锁。A 的事务即使只是 abort 也不能沿着被换过的路径删掉 B 的锁。
    const child = spawn(
      "git",
      ["-c", "core.hooksPath=" + path.join(root, "no-hooks"), "-C", other, "update-ref", "--stdin"],
      {
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
        ),
      },
    );
    const closed = once(child, "close");
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stderr.resume();
    try {
      child.stdin.write(`start\nupdate ${ref} ${next} ${head}\nprepare\n`);
      expect((await replies.next()).value).toBe("start: ok");
      expect((await replies.next()).value).toBe("prepare: ok");
      expect(existsSync(otherFile + ".lock")).toBe(true);
      if (when === "first check" || when === "final check") {
        await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(existsSync(directory)).toBe(true);
      } else {
        expect(await remove(confirmation)).toMatchObject({
          removed: true,
          branchDeleted: when === "unchanged",
        });
        expect(existsSync(directory)).toBe(false);
      }
      expect(sawLock).toBe(true);
      if (when !== "unchanged") {
        unlinkSync(original);
        renameSync(saved, original);
      }
      child.stdin.end("commit\n");
      expect.soft((await closed)[0]).toBe(0);
      expect.soft(await git(other, "rev-parse", ref)).toBe(next);
      if (when === "unchanged") expect(await git(repo, "branch", "--list", branch)).toBe("");
      else expect(await git(repo, "rev-parse", ref)).toBe(head);
      expectUnlocked();
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end("abort\n");
      await closed;
    }
  });

  it.each(["overwrite", "replace", "git update after lock removal", "loose over packed"])(
    "keeps and reports a late branch update after prepare (%s)",
    async (how) => {
      if (how === "loose over packed") {
        await git(repo, "pack-refs", "--all", "--prune");
        expect(existsSync(file)).toBe(false);
      }
      const next = await newCommit(repo);
      const { confirmation } = await manager.manualPreview(repo, directory);
      let changed = false;
      afterPrepare(async () => {
        if (how === "git update after lock removal") {
          unlinkSync(file + ".lock");
          await git(repo, "update-ref", ref, next, head);
        } else if (how === "replace") {
          const replacement = path.join(root, "replacement");
          writeFileSync(replacement, next + "\n");
          renameSync(replacement, file);
        } else writeFileSync(file, next + "\n");
        changed = true;
      });
      const result = await remove(confirmation);
      expect(changed).toBe(true);
      expect.soft(result).toMatchObject({
        removed: true,
        branch,
        branchDeleted: false,
        branchError: expect.stringMatching(/\S/),
      });
      expect(existsSync(directory)).toBe(false);
      expect(await git(repo, "rev-parse", "--verify", ref)).toBe(next);
      expectUnlocked();
    },
  );

  it.each(["loose", "packed"])("leaves a replacement lock alone (%s)", async (format) => {
    if (format === "packed") await git(repo, "pack-refs", "--all", "--prune");
    const { confirmation } = await manager.manualPreview(repo, directory);
    const lock = file + ".lock";
    afterPrepare(() => {
      unlinkSync(lock);
      writeFileSync(lock, "another transaction", { flag: "wx" });
    });
    expect(await remove(confirmation)).toMatchObject({
      removed: true,
      branch,
      branchDeleted: false,
      branchError: expect.stringMatching(/\S/),
    });
    expect(existsSync(directory)).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe("another transaction");
    expect(await git(repo, "rev-parse", ref)).toBe(head);
    unlinkSync(lock);
    expectUnlocked();
  });

  it("keeps the settings of a branch recreated just after the transaction", async () => {
    const next = await newCommit(repo);
    const { confirmation } = await manager.manualPreview(repo, directory);
    const key = `branch.${branch}.description`;
    await git(repo, "config", key, "keep");
    let restored = false;
    const { readdir } = userFsPromises;
    vi.spyOn(userFsPromises, "readdir").mockImplementation((async (
      ...args: Parameters<typeof readdir>
    ) => {
      const entries = await readdir(...args);
      if (!restored && !existsSync(directory) && !existsSync(file)) {
        restored = true;
        await git(repo, "update-ref", ref, next);
      }
      return entries;
    }) as typeof readdir);
    expect(await remove(confirmation)).toMatchObject({
      removed: true,
      branch,
      branchDeleted: false,
      branchError: expect.stringMatching(/\S/),
    });
    expect(existsSync(directory)).toBe(false);
    expect(restored).toBe(true);
    expect(await git(repo, "rev-parse", ref)).toBe(next);
    expect(await git(repo, "config", key)).toBe("keep");
  });

  it.each(["retained", "unknown"] as const)(
    "reports directory removal separately when the final branch state is %s",
    async (state) => {
      const { confirmation } = await manager.manualPreview(repo, directory);
      // 只模拟收尾后的查询结果。目录已清理，不能用之前的事务结果代替现在的分支状态。
      const check = vi.spyOn(refs, "removalBranchState").mockResolvedValue(state);
      const result = await remove(confirmation);
      expect(existsSync(directory)).toBe(false);
      expect(result).toMatchObject({
        removed: true,
        branch,
        branchDeleted: false,
        branchError: expect.stringContaining(branch),
        branchErrorText: {
          key:
            state === "retained"
              ? "error.worktree.branchRetained"
              : "error.worktree.branchStateUnknown",
          params: { branch },
        },
      });
      expect(check).toHaveBeenCalledOnce();
      if (state === "unknown") expect(result.branchError).toBe(branch + " 结果未知");
    },
  );
});

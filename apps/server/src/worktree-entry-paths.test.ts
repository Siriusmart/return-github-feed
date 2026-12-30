import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "./database.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 20_000 });

type Action = "manual" | "auto" | "remove" | "discard";

describe("#5679 preserving the Git entry used by a workspace", () => {
  let root: string;
  let repo: string;
  let peer: string;
  let db: HiveDatabase;
  let manager: WorktreeManager;
  let agentDirectories: string[];

  const git = async (cwd: string, ...args: string[]) => {
    const result = await worktreeGit(cwd, args);
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const status = (cwd: string) => git(cwd, "status", "--porcelain");
  const set = (cwd: string, entry: string) =>
    git(cwd, "config", "--worktree", "core.worktree", entry);

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-entry-")));
    repo = path.join(root, "main");
    peer = path.join(root, "peer");
    await git(root, "init", "-qb", "main", repo);
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await git(repo, "config", "core.logAllRefUpdates", "true");
    await git(repo, "config", "extensions.worktreeConfig", "true");
    writeFileSync(path.join(repo, "seed"), "original");
    await git(repo, "add", "seed");
    await git(repo, "commit", "-qm", "initial");
    db = new HiveDatabase(":memory:");
    db.createRoom({ id: "panel", workspace: repo });
    agentDirectories = [];
    manager = new WorktreeManager({
      database: db,
      activeInvocations: () => [],
      agentDirectories: () => agentDirectories,
    });
  });

  afterEach(async () => {
    await manager.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const room = () => ({
    roomId: "panel",
    roomCreatedAt: db.getRoom("panel")!.createdAt,
    workspace: repo,
  });

  async function candidate(
    action: Action,
    destination?: string,
    privateDir = false,
    name = "fix/by-hand",
  ) {
    let work = path.join(root, "work");
    let branch = name;
    if (action === "manual") await git(repo, "worktree", "add", "-qb", branch, work);
    else {
      const agent = db.upsertParticipant({ roomId: "general", username: "worker", type: "agent" });
      const { worktree } = await manager.create(repo, agent, "Alice", [randomUUID()], {
        slug: "entry",
      });
      work = worktree.path;
      branch = worktree.branch;
    }
    const own = await git(work, "rev-parse", "--absolute-git-dir");
    const via = path.join(privateDir ? own : work, "exit");
    if (destination) {
      symlinkSync(destination, via, "junction");
      if (!privateDir) await git(work, "add", "exit");
    }
    writeFileSync(path.join(work, "seed"), "change");
    await git(work, "commit", "-qam", "task");
    if (action === "auto" || action === "remove") await git(repo, "merge", "--ff-only", branch);
    const head = await git(repo, "rev-parse", branch);
    const listing = async (fresh = false) => {
      if (action !== "manual") return (await manager.list(repo, { fresh }))[0];
      const { worktrees } = await manager.manualList(room(), { ...room(), fresh });
      return worktrees?.find((item) => item.path === work);
    };
    const preview = async () => {
      if (action === "discard") return (await manager.discardPreview(repo, work)).confirmation;
      if (action === "manual") {
        const { context } = await manager.manualList(room(), room());
        return (await manager.manualRoomPreview(room(), work, context)).confirmation;
      }
      await manager.leftoversPreview(repo, work);
      return "";
    };
    const apply = async (confirmation: string) => {
      if (action === "auto") {
        await manager.scan();
        return;
      }
      if (action === "remove") return manager.remove(repo, { path: work });
      if (action === "discard")
        return manager.discard(repo, {
          path: work,
          confirmation,
          expectedCommit: head,
          by: "Alice",
        });
      return manager.removeManual(room(), {
        roomId: "panel",
        by: "Alice",
        path: work,
        confirmation,
      });
    };
    const intact = async () => {
      expect(readFileSync(path.join(work, "seed"), "utf8")).toBe("change");
      expect(existsSync(path.join(work, ".git"))).toBe(true);
      expect(existsSync(path.join(own, "gitdir"))).toBe(true);
      expect(await git(repo, "rev-parse", branch)).toBe(head);
    };
    return { work, branch, own, via, head, listing, preview, apply, intact };
  }

  it.for([
    ["manual", "parent", "primary"],
    ["manual", "leaf", "primary"],
    ["manual", "both", "primary"],
    ["manual", "parent", "peer"],
    ["manual", "leaf", "peer"],
    ["manual", "both", "peer"],
    ["manual", "both", "another branch"],
    ["manual", "normal", "another branch"],
    ["manual", "Unicode parent", "primary"],
    ["manual", "Unicode leaf", "peer"],
    ["manual", "Unicode leaf", "another branch"],
    ["auto", "parent", "primary"],
    ["auto", "leaf", "primary"],
    ["auto", "link", "primary"],
    ["remove", "parent", "primary"],
    ["remove", "leaf", "primary"],
    ["remove", "link", "primary"],
    ["discard", "parent", "primary"],
    ["discard", "leaf", "primary"],
    ["discard", "link", "primary"],
  ] as const)(
    "checks the on-disk reflog on %s (%s, %s)",
    async ([action, spelling, kind], context) => {
      const name =
        spelling === "Unicode leaf"
          ? "fix/straße"
          : spelling === "Unicode parent"
            ? "straße/by-hand"
            : undefined;
      const task = await candidate(action, undefined, false, name);
      const shared = kind === "another branch";
      const cwd = kind === "peer" ? peer : repo;
      if (cwd === peer) {
        await git(repo, "worktree", "add", "-q", "--detach", peer);
        db.createRoom({ id: "other", workspace: peer });
      }
      const logs = path.join(repo, ".git", "logs");
      const original = path.join(logs, "refs/heads", task.branch);
      const parent = path.dirname(original);
      const leaf = path.basename(original);
      const id = (file: string) => {
        const info = statSync(file, { bigint: true });
        return [info.dev, info.ino];
      };
      const before = id(original);
      const upper = (file: string) =>
        path.join(path.dirname(file), path.basename(file).replaceAll("ß", "ẞ").toUpperCase());
      if (spelling === "link") {
        const actual = path.join(repo, ".git", "real-logs");
        renameSync(logs, actual);
        symlinkSync(actual, logs, "junction");
      } else if (spelling !== "normal") {
        if (!existsSync(upper(original)) || !existsSync(upper(parent))) context.skip();
        if (!spelling.endsWith("parent")) renameSync(original, upper(original));
        if (!spelling.endsWith("leaf")) renameSync(parent, upper(parent));
      }
      expect(id(original)).toEqual(before);
      if (shared) await git(repo, "branch", path.posix.dirname(task.branch) + "/other");
      const actual = realpathSync.native(parent);
      const via = actual + "/" + path.relative(actual, cwd);
      await set(cwd, via);
      expect(await status(cwd)).toBe("");
      const result = await task.apply(await task.preview());
      expect((await worktreeGit(cwd, ["status", "--porcelain"])).code).toBe(0);
      expect(realpathSync.native(via)).toBe(cwd);
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      if (action !== "auto") expect(result).toMatchObject({ removed: true, branchDeleted: shared });
      if (!shared && action === "manual")
        expect(result).toMatchObject({ branchErrorText: { key: "error.worktree.branchRetained" } });
      expect(await git(repo, "branch", "--list", "--format=%(objectname)", task.branch)).toBe(
        shared ? "" : task.head,
      );
      if (!shared) expect(id(path.join(actual, leaf))).toEqual(before);
    },
  );

  async function rejectionAndRecovery(
    action: Action,
    task: Awaited<ReturnType<typeof candidate>>,
    check: () => Promise<void>,
    redirect: () => Promise<void>,
    restore: () => Promise<void>,
  ) {
    const ready = action === "discard" ? { discardable: true } : { removable: true };
    expect(await task.listing()).toMatchObject(ready);
    const old = await task.preview();
    await redirect();
    await check();
    const cached = await task.listing();
    const fresh = await task.listing(true);
    const error = { code: "WORKTREE_UNSAFE" };
    const result = task.apply(old);
    if (action === "auto") await result;
    else await expect(result).rejects.toMatchObject(error);
    for (const row of [cached, fresh]) {
      expect(row).toMatchObject({ removable: false });
      if (action === "manual") expect(row).toMatchObject({ blocked: "workspace" });
      else expect(row).toMatchObject({ discardable: false });
    }
    await expect(task.preview()).rejects.toMatchObject(error);
    await task.intact();
    await check();
    await restore();
    expect(await task.listing()).toMatchObject(ready);
    const removed = await task.apply(await task.preview());
    if (action !== "auto") expect(removed).toMatchObject({ removed: true, branchDeleted: true });
    expect(existsSync(task.work)).toBe(false);
    expect(existsSync(task.own)).toBe(false);
    expect(await git(repo, "branch", "--list", task.branch)).toBe("");
    await check();
  }

  it.each(["worktree", "bare"])("stops at a real nested repository (%s)", async (kind) => {
    await git(repo, "worktree", "add", "-q", "--detach", peer);
    const sub = path.join(peer, "sub");
    await git(peer, "init", "-q", ...(kind === "bare" ? ["--bare"] : []), sub);
    db.createRoom({ id: "nested", workspace: sub });
    const task = await candidate("manual", peer);
    await set(peer, task.via);
    expect(await git(sub, "rev-parse", "--absolute-git-dir")).toBe(
      kind === "bare" ? sub : path.join(sub, ".git"),
    );
    expect(await task.listing()).toMatchObject({ removable: true });
    expect(await task.preview()).toBeTruthy();
    await task.intact();
  });

  it.each([
    ["manual", "empty", "active"],
    ["manual", "broken", "active"],
    ["manual", "commondir", "active"],
    ["manual", "objects", "active"],
    ["manual", "invalid HEAD", "active"],
    ["manual", "empty", "archived"],
    ["manual", "broken", "agent"],
    ["auto", "objects", "active"],
    ["remove", "empty", "active"],
    ["discard", "commondir", "archived"],
  ] as const)(
    "finds a linked room above misleading markers on %s (%s, %s)",
    async (action, kind, owner) => {
      await git(repo, "worktree", "add", "-q", "--detach", peer);
      const sub = path.join(peer, "sub");
      mkdirSync(sub);
      // 和真实 Git 一起核对寻根，避免测试自己制造未提交的改动。
      writeFileSync(path.join(repo, ".git/info/exclude"), "/sub/\n");
      const marker = path.join(sub, ".git");
      if (kind === "empty") mkdirSync(marker);
      else if (kind === "broken") symlinkSync(path.join(root, "gone"), marker, "junction");
      else {
        const base = kind === "invalid HEAD" ? marker : sub;
        if (base === marker) mkdirSync(marker);
        writeFileSync(path.join(base, "HEAD"), "notes\n");
        if (kind === "commondir") writeFileSync(path.join(base, "commondir"), "notes\n");
        else for (const name of ["objects", "refs"]) mkdirSync(path.join(base, name));
      }
      if (owner === "agent") agentDirectories = [sub];
      else {
        db.createRoom({ id: "other", workspace: sub });
        if (owner === "archived") db.updateRoom("other", { archived: true });
      }
      const task = await candidate(action, peer);
      await set(peer, peer);
      await rejectionAndRecovery(
        action,
        task,
        async () => {
          expect(await git(sub, "rev-parse", "--show-toplevel")).toBe(peer);
          expect(await status(sub)).toBe("");
        },
        async () => {
          await set(peer, task.via);
        },
        async () => {
          await set(peer, peer);
        },
      );
    },
  );

  it.each([
    ["manual", false],
    ["manual", true],
    ["auto", true],
    ["remove", false],
    ["discard", true],
  ] as const)(
    "protects the effective main checkout's own gitfile on %s (private %s)",
    async (action, privateDir) => {
      const common = path.join(repo, ".git");
      const task = await candidate(action, common, privateDir);
      mkdirSync(peer);
      const marker = path.join(peer, ".git");
      const write = (entry: string) =>
        writeFileSync(marker, "gitdir: " + path.relative(peer, entry) + "\n");
      write(common);
      writeFileSync(path.join(peer, "seed"), readFileSync(path.join(repo, "seed")));
      if (existsSync(path.join(repo, "exit")))
        symlinkSync(common, path.join(peer, "exit"), "junction");
      await set(repo, peer);
      await rejectionAndRecovery(
        action,
        task,
        async () => {
          expect(await git(peer, "rev-parse", "--absolute-git-dir")).toBe(common);
          expect(await status(peer)).toBe("");
        },
        async () => write(task.via),
        async () => write(common),
      );
    },
  );

  it.each([
    ["auto", "active", false],
    ["auto", "agent", true],
    ["auto", "archived", false],
    ["remove", "active", false],
    ["remove", "agent", false],
    ["remove", "archived", true],
    ["discard", "active", true],
    ["discard", "agent", false],
    ["discard", "archived", false],
  ] as const)(
    "preserves the configured workspace path on %s (%s, private %s)",
    async (action, owner, privateDir) => {
      await git(repo, "worktree", "add", "-q", "--detach", peer);
      await set(peer, peer);
      const task = await candidate(action, peer, privateDir);
      const alias = path.join(root, "entry");
      symlinkSync(peer, alias, "junction");
      if (owner === "agent") agentDirectories = [alias];
      else {
        db.createRoom({ id: "other", workspace: alias });
        if (owner === "archived") db.updateRoom("other", { archived: true });
      }
      const point = async (to: string) => {
        rmSync(alias);
        symlinkSync(to, alias, "junction");
      };
      await rejectionAndRecovery(
        action,
        task,
        async () => {
          expect(realpathSync.native(alias)).toBe(peer);
          expect(await status(alias)).toBe("");
        },
        () => point(task.via),
        () => point(peer),
      );
    },
  );
});

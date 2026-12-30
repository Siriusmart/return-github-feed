import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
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
  const padded = (value: string, bytes: number) =>
    value + "\n".repeat(bytes - Buffer.byteLength(value));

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

  it.each([
    ["manual", "moved", false, "active"],
    ["manual", "moved", true, "agent"],
    ["auto", "moved", false, "archived"],
    ["auto", "moved", true, "active"],
    ["remove", "moved", false, "active"],
    ["remove", "moved", true, "archived"],
    ["discard", "moved", false, "agent"],
    ["discard", "moved", true, "active"],
    ["manual", "empty registration", false, "active"],
    ["manual", "empty registration", true, "archived"],
    ["auto", "empty registration", true, "agent"],
    ["remove", "empty registration", false, "active"],
    ["discard", "empty registration", true, "active"],
    ["manual", "invalid registration HEAD", true, "active"],
    ["manual", "symbolic HEAD", false, "active"],
    ["manual", "looping backlink", false, "archived"],
    ["remove", "looping backlink", true, "agent"],
    ["manual", "large", false, "agent"],
    ["manual", "large", true, "archived"],
    ["remove", "large", true, "active"],
    ["discard", "large", false, "agent"],
    ["auto", "large", false, "archived"],
  ] as const)(
    "#5706 verifies the effective sibling registration on %s (%s, private %s, %s)",
    async (action, variant, privateDir, owner) => {
      await git(repo, "worktree", "add", "-q", "--detach", peer);
      const own = await git(peer, "rev-parse", "--absolute-git-dir");
      const common = path.join(repo, ".git");
      const sub = path.join(peer, "sub");
      const back = path.join(own, "gitdir");
      const original = readFileSync(back);
      mkdirSync(sub);
      writeFileSync(path.join(common, "info/exclude"), "/sub/\n");
      const task = await candidate(action, peer, privateDir);
      if (variant === "moved") {
        const store = path.join(common, "store");
        mkdirSync(store);
        const moved = path.join(store, path.basename(own));
        renameSync(own, moved);
        symlinkSync(moved, own, "junction");
      } else if (variant === "symbolic HEAD") {
        // 旧式 HEAD 指向共享引用，私有目录里没有相应的 refs 文件。
        await git(repo, "branch", "local");
        rmSync(path.join(own, "HEAD"));
        symlinkSync("refs/heads/local", path.join(own, "HEAD"), "file");
      } else if (variant === "large") {
        const file = path.join(peer, ".git");
        writeFileSync(file, padded(readFileSync(file, "utf8"), 65537));
      } else if (variant === "empty registration" || variant === "invalid registration HEAD") {
        const spare = path.join(common, "worktrees/spare");
        mkdirSync(spare);
        if (variant === "invalid registration HEAD") {
          writeFileSync(path.join(spare, "HEAD"), "notes\n");
          writeFileSync(path.join(spare, "commondir"), "../..\n");
          writeFileSync(path.join(spare, "gitdir"), path.join(sub, ".git") + "\n");
        }
        symlinkSync(spare, path.join(sub, ".git"), "junction");
      }
      if (owner === "agent") agentDirectories = [sub];
      else {
        db.createRoom({ id: "other", workspace: sub });
        if (owner === "archived") db.updateRoom("other", { archived: true });
      }
      await set(peer, peer);
      await rejectionAndRecovery(
        action,
        task,
        async () => {
          expect(await git(sub, "rev-parse", "--absolute-git-dir")).toBe(realpathSync.native(own));
          expect(await status(sub)).toBe("");
        },
        async () => {
          await set(
            peer,
            variant === "moved" && privateDir
              ? path.relative(realpathSync.native(own), task.via)
              : task.via,
          );
          if (variant === "looping backlink") {
            rmSync(back);
            symlinkSync("gitdir", back, "file");
          }
        },
        async () => {
          if (variant === "looping backlink") {
            rmSync(back);
            writeFileSync(back, original);
          }
          await set(peer, peer);
        },
      );
    },
  );

  it.each([
    ["manual", 1024 * 1024],
    ["manual", 1024 * 1024 + 1],
    ["remove", 1024 * 1024 + 1],
  ] as const)("#5706 protects a large commondir on %s (%s bytes)", async (action, size) => {
    await git(repo, "worktree", "add", "-q", "--detach", peer);
    db.createRoom({ id: "other", workspace: peer });
    const own = await git(peer, "rev-parse", "--absolute-git-dir");
    const common = path.join(repo, ".git");
    const file = path.join(own, "commondir");
    const before = readFileSync(file);
    const task = await candidate(action, common);
    await rejectionAndRecovery(
      action,
      task,
      async () => {
        expect(await git(peer, "rev-parse", "--absolute-git-dir")).toBe(own);
        expect(await status(peer)).toBe("");
      },
      async () => writeFileSync(file, padded(task.via, size)),
      async () => writeFileSync(file, before),
    );
  });

  it.each(["manual", "auto", "remove", "discard"] as const)(
    "#5706 follows a large main gitfile on %s",
    async (action) => {
      const common = path.join(repo, ".git");
      const task = await candidate(action, common, true);
      mkdirSync(peer);
      const write = (entry: string) =>
        writeFileSync(path.join(peer, ".git"), padded("gitdir: " + entry, 65537));
      write(common);
      writeFileSync(path.join(peer, "seed"), readFileSync(path.join(repo, "seed")));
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

  it.each(["separate", "sibling", "same entry"] as const)(
    "#5706 distinguishes a reflog from its hard links (%s)",
    async (kind) => {
      const task = await candidate("manual");
      const common = path.join(repo, ".git");
      const log = path.join(common, "logs/refs/heads", task.branch);
      const copy = path.join(kind === "sibling" ? path.dirname(log) : root, "copy");
      // 空日志可同时作合法配置，Git 删除日志不会破坏另一条硬链接。
      writeFileSync(log, "");
      linkSync(log, copy);
      const entry = kind === "same entry" ? log : copy;
      const config = path.join(common, "config.worktree");
      symlinkSync(entry, config, "file");
      expect(await status(repo)).toBe("");
      const result = await task.apply(await task.preview());
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      expect(existsSync(config)).toBe(true);
      expect(await status(repo)).toBe("");
      const keep = kind === "same entry";
      expect(result).toMatchObject({ removed: true, branchDeleted: !keep });
      expect(await git(repo, "branch", "--list", "--format=%(objectname)", task.branch)).toBe(
        keep ? task.head : "",
      );
    },
  );

  it("#5706 skips missing levels of packed refs when a sibling keeps the parent", async () => {
    const task = await candidate("manual", undefined, false, "fix/deep/topic");
    const parent = path.join(repo, ".git/refs/heads/fix");
    await git(repo, "pack-refs", "--all");
    await git(repo, "branch", "fix/other");
    expect(existsSync(path.join(parent, "deep"))).toBe(false);
    await set(repo, parent + "/" + path.relative(parent, repo));
    expect(await status(repo)).toBe("");
    const result = await task.apply(await task.preview());
    expect(await status(repo)).toBe("");
    expect(existsSync(task.work)).toBe(false);
    expect(existsSync(task.own)).toBe(false);
    expect(result).toMatchObject({ removed: true, branchDeleted: true });
    expect(await git(repo, "branch", "--list", task.branch)).toBe("");
    expect(await git(repo, "rev-parse", "fix/other")).toBe(await git(repo, "rev-parse", "main"));
  });

  async function relocatedRegistration(
    owner: string,
    part: "directory" | "gitdir" | "commondir" = "directory",
  ) {
    await git(repo, "worktree", "add", "-qb", "sibling", peer);
    const head = await git(peer, "rev-parse", "HEAD");
    const own = await git(peer, "rev-parse", "--absolute-git-dir");
    const file = part !== "directory";
    const registration = file ? path.join(own, part) : own;
    const store = path.join(repo, ".git/store/other-id");
    mkdirSync(path.dirname(store));
    renameSync(registration, store);
    // 工作树自己直达实际目录，只有主仓列举时才需要原来的登记。
    if (!file) writeFileSync(path.join(peer, ".git"), "gitdir: " + store + "\n");
    const type = file ? "file" : "dir";
    symlinkSync(store, registration, type);
    if (owner === "agent") agentDirectories = [peer];
    else if (owner !== "git") {
      db.createRoom({ id: "sibling", workspace: peer });
      if (owner === "archived") db.updateRoom("sibling", { archived: true });
    }
    const redirect = (destination: string) => {
      rmSync(registration);
      symlinkSync(destination, registration, type);
    };
    const check = async () => {
      expect(await status(repo)).toBe("");
      expect(await status(peer)).toBe("");
      expect(await git(peer, "rev-parse", "--absolute-git-dir")).toBe(file ? own : store);
      expect(await git(repo, "worktree", "list", "--porcelain", "-z")).toContain(
        `worktree ${peer}\0HEAD ${head}\0branch refs/heads/sibling\0`,
      );
      expect(await git(repo, "branch", "--list", "--format=%(worktreepath)", "sibling")).toBe(peer);
      expect(await git(repo, "rev-parse", "sibling")).toBe(head);
      expect(realpathSync.native(registration)).toBe(store);
    };
    return { store, registration, redirect, check };
  }

  it.each([
    ["manual", false, "active"],
    ["manual", true, "archived"],
    ["remove", false, "agent"],
    ["remove", true, "active"],
    ["auto", false, "archived"],
    ["auto", true, "agent"],
    ["discard", false, "active"],
    ["discard", true, "archived"],
    ["manual", false, "git"],
  ] as const)(
    "#5720 protects the worktree listing on %s (private %s, %s)",
    async (action, privateDir, owner) => {
      const { store, registration, redirect, check } = await relocatedRegistration(owner);
      const task = await candidate(action, store, privateDir);
      const entry = privateDir ? path.relative(path.dirname(registration), task.via) : task.via;
      await rejectionAndRecovery(
        action,
        task,
        check,
        async () => redirect(entry),
        async () => redirect(store),
      );
    },
  );

  it.each([
    ["manual", "directory"],
    ["manual", "gitdir"],
    ["auto", "gitdir"],
    ["remove", "gitdir"],
    ["discard", "directory"],
    ["manual", "commondir"],
    ["auto", "commondir"],
  ] as const)(
    "#5720 rechecks intermediate links used only by Git on %s (%s)",
    async (action, part) => {
      const { store, redirect, check } = await relocatedRegistration("git", part);
      const task = await candidate(action, path.dirname(store), action === "remove");
      const via = path.join(root, "middle");
      symlinkSync(path.dirname(store), via, "dir");
      redirect(path.join(via, path.basename(store)));
      const point = async (to: string) => {
        rmSync(via);
        symlinkSync(to, via, "dir");
      };
      await rejectionAndRecovery(
        action,
        task,
        check,
        () => point(task.via),
        () => point(path.dirname(store)),
      );
    },
  );

  it.each(["manual", "discard"] as const)(
    "#5720 expires an old %s confirmation after the enumeration path changes",
    async (action) => {
      const { store, redirect, check } = await relocatedRegistration("active");
      const task = await candidate(action);
      const old = await task.preview();
      const alias = path.join(root, "alias");
      symlinkSync(store, alias, "dir");
      redirect(alias);
      await check();
      await expect(task.apply(old)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await task.intact();
      await check();
      const fresh = await task.preview();
      expect(fresh).not.toBe(old);
      expect(await task.apply(fresh)).toMatchObject({ removed: true, branchDeleted: true });
      await check();
    },
  );

  it.each([
    ["manual", "refs/heads", false],
    ["manual", "logs/refs/heads", false],
    ["auto", "refs/heads", false],
    ["remove", "logs/refs/heads", false],
    ["discard", "refs/heads", false],
    ["manual", "refs/heads", true],
    ["manual", "logs/refs/heads", true],
  ] as const)(
    "#5720 preserves the registration through a branch directory on %s (%s, sibling %s)",
    async (action, prefix, shared) => {
      const { store, redirect, check } = await relocatedRegistration("active");
      const task = await candidate(action);
      const parent = path.dirname(path.join(repo, ".git", prefix, task.branch));
      if (shared) await git(repo, "branch", path.posix.dirname(task.branch) + "/other");
      redirect(parent + "/" + path.relative(parent, store));
      await check();
      const result = await task.apply(await task.preview());
      await check();
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      if (action !== "auto") {
        expect(result).toMatchObject({ removed: true, branchDeleted: shared });
        if (!shared) expect(result?.branchError).toContain(task.branch);
      }
      if (!shared && action === "manual")
        expect(result).toMatchObject({ branchErrorText: { key: "error.worktree.branchRetained" } });
      expect(await git(repo, "branch", "--list", "--format=%(objectname)", task.branch)).toBe(
        shared ? "" : task.head,
      );
    },
  );

  it.each(["refs/heads", "logs/refs/heads"])(
    "#5720 allows deleting the last loose branch below the permanent %s root",
    async (prefix) => {
      await git(repo, "pack-refs", "--all");
      rmSync(path.join(repo, ".git/logs/refs/heads/main"));
      const task = await candidate("manual");
      const base = path.join(repo, ".git", prefix);
      const via = base + "/" + path.relative(base, repo);
      await set(repo, via);
      expect(await status(repo)).toBe("");
      const result = await task.apply(await task.preview());
      expect(await status(repo)).toBe("");
      expect(realpathSync.native(via)).toBe(repo);
      expect(existsSync(base)).toBe(true);
      expect(result).toMatchObject({ removed: true, branchDeleted: true });
      expect(await git(repo, "branch", "--list", task.branch)).toBe("");
    },
  );

  // 未挂到房间或 Agent 的工作树也必须仍可访问，主仓的登记路径必须能走到它。
  async function unassignedPeer(pointer: "gitdir" | "commondir" | "forward" | "config") {
    await git(repo, "worktree", "add", "-qb", "sibling", peer);
    const head = await git(peer, "rev-parse", "HEAD");
    const own = await git(peer, "rev-parse", "--absolute-git-dir");
    const common = path.join(repo, ".git");
    const file =
      pointer === "forward"
        ? path.join(peer, ".git")
        : path.join(own, pointer === "config" ? "config.worktree" : pointer);
    const destination = pointer === "commondir" ? common : pointer === "forward" ? own : peer;
    const write = async (entry: string) => {
      if (pointer === "config") await set(peer, entry);
      else {
        const value =
          pointer === "gitdir"
            ? entry + "/.git"
            : pointer === "forward"
              ? "gitdir: " + entry
              : entry;
        writeFileSync(file, value + "\n");
      }
    };
    const check = async () => {
      expect(await status(peer)).toBe("");
      expect(await status(repo)).toBe("");
      expect(await git(peer, "rev-parse", "--absolute-git-dir")).toBe(own);
      expect(await git(peer, "rev-parse", "HEAD")).toBe(head);
      const listing = await git(repo, "worktree", "list", "--porcelain", "-z");
      expect(listing).not.toContain("prunable");
      const used = await git(repo, "branch", "--list", "--format=%(worktreepath)", "sibling");
      expect(used).not.toBe("");
      expect(realpathSync.native(used)).toBe(peer);
      expect(listing).toContain(`worktree ${used}\0HEAD ${head}\0branch refs/heads/sibling\0`);
    };
    return { own, file, destination, write, check };
  }

  it.each([
    ["manual", "commondir", false],
    ["manual", "commondir", true],
    ["remove", "commondir", false],
    ["remove", "commondir", true],
    ["discard", "commondir", false],
    ["discard", "commondir", true],
    ["auto", "commondir", false],
    ["auto", "commondir", true],
    ["manual", "gitdir", false],
    ["remove", "gitdir", true],
    ["discard", "gitdir", false],
    ["auto", "gitdir", true],
    ["manual", "forward", false],
    ["remove", "forward", true],
    ["manual", "config", true],
    ["auto", "config", false],
  ] as const)(
    "#5738 protects an unassigned peer on %s (%s, private %s)",
    async (action, pointer, privateDir) => {
      const { file, destination, write, check } = await unassignedPeer(pointer);
      const task = await candidate(action, destination, privateDir);
      const via = path.join(root, "middle");
      symlinkSync(destination, via, "dir");
      await write(privateDir ? path.relative(path.dirname(file), via) : via);
      const point = async (to: string) => {
        rmSync(via);
        symlinkSync(to, via, "dir");
      };
      await rejectionAndRecovery(
        action,
        task,
        check,
        () => point(task.via),
        () => point(destination),
      );
    },
  );

  it.each([
    ["manual", "gitdir", "refs/heads", false],
    ["manual", "gitdir", "logs/refs/heads", false],
    ["discard", "commondir", "refs/heads", false],
    ["remove", "gitdir", "logs/refs/heads", false],
    ["auto", "forward", "refs/heads", false],
    ["manual", "gitdir", "refs/heads", true],
    ["manual", "commondir", "logs/refs/heads", true],
  ] as const)(
    "#5738 protects the path inside a peer pointer on %s (%s, %s, sibling %s)",
    async (action, pointer, prefix, sibling) => {
      const { destination, write, check } = await unassignedPeer(pointer);
      const task = await candidate(action);
      const parent = path.dirname(path.join(repo, ".git", prefix, task.branch));
      if (sibling) await git(repo, "branch", path.posix.dirname(task.branch) + "/other");
      await write(parent + "/" + path.relative(parent, destination));
      await check();
      const result = await task.apply(await task.preview());
      await check();
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      if (action !== "auto") {
        expect(result).toMatchObject({ removed: true, branchDeleted: sibling });
        if (!sibling) expect(result?.branchError).toContain(task.branch);
      }
      expect(await git(repo, "branch", "--list", "--format=%(objectname)", task.branch)).toBe(
        sibling ? "" : task.head,
      );
    },
  );

  it.each([
    ["manual", "gitdir"],
    ["manual", "commondir"],
    ["remove", "gitdir"],
    ["remove", "commondir"],
    ["auto", "gitdir"],
    ["auto", "commondir"],
    ["discard", "gitdir"],
    ["discard", "commondir"],
  ] as const)("#5738 accepts a stable external pointer file on %s (%s)", async (action, name) => {
    const task = await candidate(action);
    const file = path.join(task.own, name);
    const original = readFileSync(file);
    const outside = path.join(root, name);
    renameSync(file, outside);
    symlinkSync(outside, file, "file");
    expect(await status(task.work)).toBe("");
    expect(await task.listing()).toMatchObject(
      action === "discard" ? { discardable: true } : { removable: true },
    );
    if (action === "manual" || action === "discard") {
      const old = await task.preview();
      renameSync(outside, outside + ".saved");
      writeFileSync(outside, original);
      await expect(task.apply(old)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await task.intact();
    }
    const result = await task.apply(await task.preview());
    if (action !== "auto") expect(result).toMatchObject({ removed: true, branchDeleted: true });
    expect(existsSync(task.work)).toBe(false);
    expect(existsSync(task.own)).toBe(false);
    expect(await git(repo, "branch", "--list", task.branch)).toBe("");
    expect(readFileSync(outside)).toEqual(original);
  });

  it.each([
    ["manual", "commondir"],
    ["remove", "gitdir"],
    ["auto", "commondir"],
    ["discard", "gitdir"],
  ] as const)(
    "#5738 does not exempt a pointer reached through the task contents on %s (%s)",
    async (action, name) => {
      const outside = path.join(root, "outside");
      mkdirSync(outside);
      const task = await candidate(action, outside);
      const file = path.join(task.own, name);
      const saved = path.join(outside, name);
      const original = readFileSync(file);
      renameSync(file, saved);
      symlinkSync(saved, file, "file");
      const redirect = async (dir: string) => {
        rmSync(file);
        symlinkSync(path.join(dir, name), file, "file");
      };
      await rejectionAndRecovery(
        action,
        task,
        async () => {
          expect(await status(repo)).toBe("");
          expect(readFileSync(saved)).toEqual(original);
        },
        () => redirect(task.via),
        () => redirect(outside),
      );
    },
  );

  it.for([
    ["absolute", 3],
    ["relative", 3],
    ["configured", 3],
    ["first", 3],
    ["last", 3],
    ["space", 3],
    ["relative", 2],
    ["absolute", 2],
    ["forward", 2],
  ] as const)(
    "#5759 keeps independent batch confirmations (%s, %s)",
    async ([mode, count], context) => {
      const native = ["relative", "configured", "first", "last"].includes(mode);
      if (native) {
        const help = await worktreeGit(repo, ["worktree", "add", "-h"]);
        if (!(help.stdout + help.stderr).includes("relative-paths")) context.skip();
      }
      if (mode === "configured") await git(repo, "config", "worktree.useRelativePaths", "true");
      const tasks = [];
      for (let i = 0; i < count; i++) {
        const branch = `fix/batch-${i}`;
        const work = path.join(root, `item-${i}${mode === "space" ? " " : ""}`);
        const relative =
          mode === "relative" ||
          mode === "configured" ||
          (mode === "first" && i === 0) ||
          (mode === "last" && i === count - 1);
        const flags =
          native && mode !== "configured"
            ? [relative ? "--relative-paths" : "--no-relative-paths"]
            : [];
        await git(repo, "worktree", "add", ...flags, "-qb", branch, work);
        const own = (await worktreeGit(work, ["rev-parse", "--absolute-git-dir"])).stdout.replace(
          /\r?\n$/,
          "",
        );
        const marker = path.join(work, ".git");
        if (mode === "forward") writeFileSync(marker, `gitdir: ${path.relative(work, own)}\n`);
        expect(path.isAbsolute(readFileSync(marker, "utf8").slice("gitdir: ".length))).toBe(
          !relative && mode !== "forward",
        );
        expect(path.isAbsolute(readFileSync(path.join(own, "gitdir"), "utf8"))).toBe(!relative);
        tasks.push({ work, own, branch });
      }
      const { context: panel, worktrees } = await manager.manualList(room(), room());
      const previews = [];
      for (const { work } of tasks) {
        expect(worktrees?.find((item) => item.path === work)).toMatchObject({
          removable: true,
          merged: true,
        });
        previews.push(await manager.manualRoomPreview(room(), work, panel));
      }
      for (const { work, own, branch } of tasks) {
        const preview = previews.find((item) => item.path === work)!;
        await manager.manualList(room(), { ...panel, checkOnly: true });
        expect(
          await manager.removeManual(room(), {
            path: work,
            confirmation: preview.confirmation,
            roomId: "panel",
            by: "Alice",
          }),
        ).toMatchObject({ removed: true, branchDeleted: true });
        expect(existsSync(work)).toBe(false);
        expect(existsSync(own)).toBe(false);
        expect(await git(repo, "branch", "--list", branch)).toBe("");
      }
      expect(await status(repo)).toBe("");
    },
  );

  it.each(["manual", "discard"] as const)(
    "#5759 rechecks the target's own relative pointer on %s",
    async (action) => {
      const task = await candidate(action);
      const old = await task.preview();
      const marker = path.join(task.work, ".git");
      writeFileSync(marker, `gitdir: ${path.relative(task.work, task.own)}\n`);
      expect(await status(task.work)).toBe("");
      await expect(task.apply(old)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await task.intact();
      const fresh = await task.preview();
      expect(fresh).not.toBe(old);
      expect(await task.apply(fresh)).toMatchObject({ removed: true, branchDeleted: true });
    },
  );

  it.each(["manual", "discard"] as const)(
    "#5759 rechecks a relative peer path with an extra directory on %s",
    async (action) => {
      const { own, write, check } = await unassignedPeer("commondir");
      const task = await candidate(action);
      const old = await task.preview();
      const extra = path.join(root, "extra");
      mkdirSync(extra);
      // 终点与直连相同，但从 extra 折返的路径确实多依赖一层目录。
      await write(path.relative(own, extra) + "/" + path.relative(extra, path.join(repo, ".git")));
      await check();
      await expect(task.apply(old)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await task.intact();
      expect(await task.apply(await task.preview())).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      await check();
    },
  );

  it.for([
    ["discard", "relative to absolute", false],
    ["discard", "absolute to relative", false],
    ["discard", ".git", false],
    ["discard", ".git", true],
    ["manual", "relative to absolute", false],
    ["manual", "absolute to relative", false],
    ["manual", ".git", false],
    ["manual", ".git", true],
    ["discard", "gitdir", false],
    ["discard", "commondir", false],
    ["discard", "unchanged", false],
    ["discard", "unchanged", true],
  ] as const)(
    "#5781 binds the original Git pointer on %s (%s, native relative %s)",
    async ([action, change, native], context) => {
      if (native) {
        const help = await worktreeGit(repo, ["worktree", "add", "-h"]);
        if (!(help.stdout + help.stderr).includes("relative-paths")) context.skip();
        await git(repo, "config", "worktree.useRelativePaths", "true");
      }
      const task = await candidate(action);
      const marker = path.join(task.work, ".git");
      const back = path.join(task.own, "gitdir");
      expect(path.isAbsolute(readFileSync(back, "utf8"))).toBe(!native);
      expect(path.isAbsolute(readFileSync(marker, "utf8").slice("gitdir: ".length))).toBe(!native);
      // 保留 ..，确保拼接后的路径逐字相同。
      const relative = path.relative(task.work, task.own);
      const absolute = task.work + path.sep + relative;
      const point = (value: string) => writeFileSync(marker, `gitdir: ${value}\n`);
      if (change === "relative to absolute") point(relative);
      if (change === "absolute to relative") point(absolute);
      const before = await task.preview();
      if (change === "relative to absolute") point(absolute);
      if (change === "absolute to relative") point(relative);
      if (change === ".git" || change === "gitdir" || change === "commondir") {
        const file = change === ".git" ? marker : path.join(task.own, change);
        const saved = path.join(root, "saved");
        renameSync(file, saved);
        writeFileSync(file, readFileSync(saved));
        expect(statSync(file, { bigint: true }).ino).not.toBe(
          statSync(saved, { bigint: true }).ino,
        );
      }
      expect(await status(task.work)).toBe("");
      expect(await git(task.work, "rev-parse", "--absolute-git-dir")).toBe(task.own);
      let confirmation = before;
      if (change !== "unchanged") {
        // 先直接提交旧凭据，不能让第二次预览改变这次核对的条件。
        await expect(task.apply(before)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        await task.intact();
        expect(await status(task.work)).toBe("");
        confirmation = await task.preview();
        expect(confirmation).not.toBe(before);
      }
      expect(await task.apply(confirmation)).toMatchObject({ removed: true, branchDeleted: true });
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      expect(await git(repo, "branch", "--list", task.branch)).toBe("");
    },
  );

  it.each(["manual", "remove", "discard", "auto"] as const)(
    "#5759 refuses a symlink at the checkout root .git on %s and recovers",
    async (action) => {
      const task = await candidate(action);
      const ready = action === "discard" ? { discardable: true } : { removable: true };
      expect(await task.listing()).toMatchObject(ready);
      const old = await task.preview();
      const marker = path.join(task.work, ".git");
      const original = readFileSync(marker);
      const outside = path.join(root, "outside");
      renameSync(marker, outside);
      symlinkSync(outside, marker, "file");
      expect(await status(task.work)).toBe("");
      const cached = await task.listing();
      const fresh = await task.listing(true);
      const result = task.apply(old);
      if (action === "auto") await result;
      else await expect(result).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await task.intact();
      for (const row of [cached, fresh]) {
        expect(row).toMatchObject({ removable: false, error: expect.any(String) });
        if (action !== "manual") expect(row).toMatchObject({ discardable: false });
      }
      await expect(task.preview()).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
      expect(lstatSync(marker).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside)).toEqual(original);
      rmSync(marker);
      writeFileSync(marker, original);
      expect(await task.listing()).toMatchObject(ready);
      const removed = await task.apply(await task.preview());
      if (action !== "auto") expect(removed).toMatchObject({ removed: true, branchDeleted: true });
      expect(existsSync(task.work)).toBe(false);
      expect(existsSync(task.own)).toBe(false);
      expect(await git(repo, "branch", "--list", task.branch)).toBe("");
      expect(readFileSync(outside)).toEqual(original);
    },
  );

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
    // 外层工作树自己仍有登记，不能因为房间在内层仓库，就切断外层的 core.worktree。
    expect(await git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${peer}\n`);
    expect(await task.listing()).toMatchObject({ removable: false, blocked: "workspace" });
    await expect(task.preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    await task.intact();

    // 只移出主仓的列举目录。外层的 Git 入口和配置依旧生效，此时只考察房间寻根。
    const own = await git(peer, "rev-parse", "--absolute-git-dir");
    const moved = path.join(repo, ".git/store/peer");
    mkdirSync(path.dirname(moved));
    renameSync(own, moved);
    writeFileSync(path.join(peer, ".git"), "gitdir: " + moved + "\n");
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(`worktree ${peer}\n`);
    expect(await git(peer, "rev-parse", "--show-toplevel")).toBe(peer);
    expect(await git(peer, "config", "--worktree", "--get", "core.worktree")).toBe(task.via);
    expect(await git(sub, "rev-parse", "--absolute-git-dir")).toBe(
      kind === "bare" ? sub : path.join(sub, ".git"),
    );
    expect(await task.listing()).toMatchObject({ removable: true });
    expect(await task.preview()).toBeTruthy();
    await task.intact();
    db.createRoom({ id: "outer", workspace: peer });
    expect(await task.listing()).toMatchObject({ removable: false, blocked: "workspace" });
    await expect(task.preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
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

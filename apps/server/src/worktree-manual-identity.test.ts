import { execFileSync } from "node:child_process";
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
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "./database.js";
import { userFs, userFsPromises } from "./user-fs.js";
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
  let agentDirectories: string[];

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
    agentDirectories = [];
    manager = new WorktreeManager({
      database,
      activeInvocations: () => [],
      agentDirectories: () => agentDirectories,
    });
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

  function atCheck(number: number, change: () => void) {
    const target = manager as unknown as {
      manualUnchanged: (...args: unknown[]) => Promise<() => boolean>;
    };
    const check = target.manualUnchanged.bind(target);
    let calls = 0;
    vi.spyOn(target, "manualUnchanged").mockImplementation(async (...args) => {
      const done = await check(...args);
      return () => {
        if (++calls === number) change();
        return done();
      };
    });
  }

  it.each([1, 2])("checks the private git directory again after async check %i", async (at) => {
    const { confirmation } = await preview();
    const gitDir = await own();
    const change = vi.fn(() => replace(gitDir));
    atCheck(at, change);
    await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    expect(change).toHaveBeenCalledOnce();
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

  describe("room workspace boundaries", () => {
    async function reviewFrom(workspace: string) {
      const room = database.createRoom({ id: "dev", workspace });
      const source = { roomId: room.id, roomCreatedAt: room.createdAt, workspace };
      const { confirmation } = await manager.manualPreview(source, directory);
      return () =>
        manager.removeManual(source, {
          roomId: room.id,
          by: "Alice",
          path: directory,
          confirmation,
        });
    }

    // 固定最后一次读到的清单。只在测试替身交回这份快照时切换一次状态，不靠延时。
    function afterListing(folder: string, change: () => void) {
      const list = userFs.readdirSync;
      const snapshot = list(folder, { withFileTypes: true });
      const changed = vi.fn(change);
      vi.spyOn(userFs, "readdirSync").mockImplementation(((...args: Parameters<typeof list>) => {
        if (args[0] === folder && !changed.mock.calls.length) {
          changed();
          return snapshot;
        }
        return list(...args);
      }) as typeof list);
      return changed;
    }

    it.each([".env", "src/deep/.env", "dist/new/.env"])(
      "checks previously listed folders at the end of the final walk (%s)",
      async (relative) => {
        const deep = path.join(directory, "src/deep");
        mkdirSync(deep, { recursive: true });
        writeFileSync(path.join(deep, "tracked"), "saved");
        await git(directory, "add", "src");
        await git(directory, "commit", "-qm", "tracked folder");
        const before = await tip();
        const apply = await reviewFrom(repo);
        const file = path.join(directory, relative);
        const changed = afterListing(deep, () => {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, "local");
        });
        await expect(apply()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(changed).toHaveBeenCalledOnce();
        expect(readFileSync(file, "utf8")).toBe("local");
        expect(await tip()).toBe(before);
      },
    );

    it.each(["room", "agent", "archived", "original room"])(
      "refreshes workspace and occupancy after the final walk (%s)",
      async (kind) => {
        const workspace = path.join(directory, "missing");
        const apply = await reviewFrom(repo);
        const changed = afterListing(directory, () => {
          if (kind === "agent") agentDirectories = [workspace];
          else if (kind === "original room") {
            database.updateRoom("dev", { workspace: root });
            database.updateRoom("dev", { workspace: repo });
          } else {
            database.createRoom({ id: "other", workspace });
            if (kind === "archived") database.updateRoom("other", { archived: true });
          }
        });
        await expect(apply()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(changed).toHaveBeenCalledOnce();
        expect(existsSync(directory)).toBe(true);
        expect(await tip()).toBe(head);
      },
    );

    it.each([1, 2])("stops if the workspace gains a closer repository at check %i", async (at) => {
      const project = path.join(repo, "project");
      const workspace = path.join(project, "src");
      mkdirSync(workspace, { recursive: true });
      const apply = await reviewFrom(workspace);
      atCheck(at, () => {
        execFileSync("git", ["init", "-q", project]);
      });
      await expect(apply()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it("rejects an identical replacement of the reviewed workspace subdirectory", async () => {
      const workspace = path.join(repo, "subdir");
      mkdirSync(workspace);
      const apply = await reviewFrom(workspace);
      replace(workspace);
      await expect(apply()).rejects.toThrow("重新核对");
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it("rejects a room workspace link moved to a sibling in the same repository", async () => {
      const alias = path.join(root, "workspace");
      const first = path.join(repo, "one");
      const second = path.join(repo, "two");
      mkdirSync(first);
      mkdirSync(second);
      symlinkSync(first, alias, "junction");
      const apply = await reviewFrom(alias);
      unlinkSync(alias);
      symlinkSync(second, alias, "junction");
      await expect(apply()).rejects.toThrow("重新核对");
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it("checks the gitfile of the room's own linked checkout", async () => {
      const home = path.join(root, "sibling");
      await git(repo, "worktree", "add", "--detach", "-q", home);
      await git(repo, "config", "core.worktree", repo);
      const apply = await reviewFrom(home);
      const dotGit = path.join(home, ".git");
      atCheck(2, () => {
        const old = path.join(root, "saved");
        renameSync(dotGit, old);
        writeFileSync(dotGit, readFileSync(old));
      });
      await expect(apply()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it.each(["main", "linked"])(
      "allows a subdirectory of the original %s checkout despite an unrelated archived broken link",
      async (kind) => {
        const home = kind === "main" ? repo : path.join(root, "sibling");
        if (home !== repo) {
          await git(repo, "worktree", "add", "--detach", "-q", home);
          await git(repo, "config", "core.worktree", repo);
        }
        const workspace = path.join(home, "subdir");
        mkdirSync(workspace);
        const alias = path.join(root, "alias");
        symlinkSync(path.join(root, "missing"), alias, "junction");
        database.createRoom({ id: "old", workspace: path.join(alias, "folder") });
        database.updateRoom("old", { archived: true });
        const apply = await reviewFrom(workspace);
        expect(await apply()).toMatchObject({ removed: true, branchDeleted: true });
        expect(existsSync(workspace)).toBe(true);
      },
    );

    it.each([
      "agent",
      "missing agent",
      "missing archived",
      "gitfile symlink",
      "disabled",
      "unrelated",
    ])("keeps the Git entry of a configured sibling usable across cleanup (%s)", async (kind) => {
      const sibling = path.join(root, "sibling");
      await git(repo, "worktree", "add", "-q", "--detach", sibling);
      const peer = await git(sibling, "rev-parse", "--absolute-git-dir");
      const alias = path.join(root, "alias");
      const sub = path.join(sibling, "missing");
      mkdirSync(sub);
      symlinkSync(sub, alias, "junction");
      const exit = path.join(directory, "exit");
      symlinkSync(kind === "gitfile symlink" ? root : sibling, exit, "junction");
      await git(directory, "add", "exit");
      await git(directory, "commit", "-qm", "track sibling entry");
      if (kind === "missing archived") {
        database.createRoom({ id: "other", workspace: alias });
        database.updateRoom("other", { archived: true });
      } else agentDirectories = [alias];
      if (kind.startsWith("missing")) rmSync(sub, { recursive: true });
      const before = await preview();
      const marker = path.join(sibling, ".git");
      const safe = kind === "disabled" || kind === "unrelated";
      if (kind === "gitfile symlink") {
        renameSync(marker, path.join(root, "marker"));
        symlinkSync(path.join(exit, "marker"), marker, "file");
      } else {
        if (kind !== "disabled") await git(repo, "config", "extensions.worktreeConfig", "true");
        const via = path.join(root, "via");
        mkdirSync(path.join(root, "other/inner"), { recursive: true });
        symlinkSync(path.join(root, "other/inner"), via, "junction");
        symlinkSync(sibling, path.join(root, "other", path.basename(directory)), "junction");
        const value = kind === "unrelated" ? via + "/../" + path.basename(directory) : exit;
        await git(
          repo,
          "config",
          "--file",
          path.join(peer, "config.worktree"),
          "core.worktree",
          value,
        );
      }
      expect(await git(sibling, "status", "--porcelain")).toBe("");
      const row = (await manager.manual(repo)).find((item) => item.path === directory);
      if (!safe) {
        await expect(remove(before.confirmation)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(row).toMatchObject({ blocked: "workspace", removable: false });
        expect(await tip()).toBe(before.headCommit);
        if (kind === "gitfile symlink") {
          unlinkSync(marker);
          renameSync(path.join(root, "marker"), marker);
        } else await git(sibling, "config", "--worktree", "core.worktree", sibling);
      } else expect(row?.removable).toBe(true);
      expect(await remove((await preview()).confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(await git(sibling, "status", "--porcelain")).toBe("");
    });

    it.each([
      ["refs/heads", "primary"],
      ["logs/refs/heads", "primary"],
      ["refs/heads", "sibling"],
      ["logs/refs/heads", "sibling"],
      ["refs/heads", "shared"],
      ["logs/refs/heads", "shared"],
    ] as const)(
      "keeps an entry through a branch parent when removing a manual directory (%s, %s)",
      async (prefix, kind) => {
        if (kind === "shared") await git(repo, "branch", "fix/other");
        const checkout = kind === "sibling" ? path.join(root, "sibling") : repo;
        if (checkout !== repo) {
          await git(repo, "worktree", "add", "-q", "--detach", checkout);
          database.createRoom({ id: "other", workspace: checkout });
        }
        const parent = path.join(repo, ".git", prefix, "fix");
        const entry = parent + "/" + path.relative(parent, checkout);
        await git(repo, "config", "extensions.worktreeConfig", "true");
        await git(checkout, "config", "--worktree", "core.worktree", entry);
        expect(await git(checkout, "status", "--porcelain")).toBe("");
        const result = await remove((await preview()).confirmation);
        expect((await worktreeGit(checkout, ["status", "--porcelain"])).code).toBe(0);
        expect(realpathSync.native(entry)).toBe(checkout);
        expect(existsSync(directory)).toBe(false);
        expect(result).toMatchObject({ removed: true, branchDeleted: kind === "shared" });
        if (kind !== "shared") {
          expect(await tip()).toBe(head);
          expect(result.branchErrorText).toMatchObject({ key: "error.worktree.branchRetained" });
        } else expect(await git(repo, "rev-parse", "fix/other")).toBe(head);
      },
    );

    it.each(["primary", "agent", "archived"])(
      "keeps the last registration parent used to reach a workspace (%s)",
      async (kind) => {
        const parent = path.dirname(await own());
        const via = parent + "/../..";
        const direct = (value: string) => git(repo, "config", "core.worktree", value);
        if (kind === "primary") await direct(via);
        if (kind === "agent") agentDirectories = [via];
        if (kind === "archived") {
          database.createRoom({ id: "peer", workspace: via });
          database.updateRoom("peer", { archived: true });
        }
        expect(await git(repo, "status", "--porcelain")).toBe("");
        const row = (await manager.manual(repo))[0];
        const result = await preview().then(
          (review) => remove(review.confirmation),
          (error: unknown) => error,
        );
        expect((await worktreeGit(repo, ["status", "--porcelain"])).code).toBe(0);
        expect(realpathSync.native(via)).toBe(repo);
        expect(row).toMatchObject({ blocked: "workspace", removable: false });
        expect(result).toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(await tip()).toBe(head);
        if (kind === "primary") await direct(repo);
        if (kind === "agent") agentDirectories = [repo];
        if (kind === "archived") database.updateRoom("peer", { workspace: repo });
        expect(await remove((await preview()).confirmation)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
        expect(await git(repo, "status", "--porcelain")).toBe("");
      },
    );

    it("keeps a second manual confirmation valid when the first independent checkout is removed", async () => {
      const sibling = path.join(root, "sibling");
      const second = path.join(root, "second");
      await git(repo, "worktree", "add", "-q", "--detach", sibling);
      await git(repo, "worktree", "add", "-qb", "fix/second", second);
      await git(repo, "config", "extensions.worktreeConfig", "true");
      await git(sibling, "config", "--worktree", "core.worktree", sibling);
      database.createRoom({ id: "peer", workspace: sibling });
      const owner = database.createRoom({ id: "owner", workspace: repo });
      const room = { roomId: owner.id, roomCreatedAt: owner.createdAt, workspace: repo };
      const { context } = await manager.manualList(room, room);
      const first = await manager.manualRoomPreview(room, directory, context);
      const next = await manager.manualRoomPreview(room, second, context);
      for (const item of [first, next]) {
        await manager.manualList(room, { ...context, checkOnly: true });
        expect(
          await manager.removeManual(room, {
            path: item.path,
            confirmation: item.confirmation,
            roomId: owner.id,
            by: "Alice",
          }),
        ).toMatchObject({ removed: true, branchDeleted: true });
      }
      expect(await git(sibling, "status", "--porcelain")).toBe("");
    });

    it("protects a missing subdirectory reached by a broken workspace link", async () => {
      const alias = path.join(root, "alias");
      symlinkSync(path.join(directory, "missing"), alias, "junction");
      database.createRoom({ id: "old", workspace: path.join(alias, "folder") });
      database.updateRoom("old", { archived: true });
      await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it.each([
      ["room", "present", true],
      ["room", "missing", true],
      ["agent", "present", true],
      ["agent", "missing", true],
      ["room", "present", false],
      ["agent", "missing", false],
      ["room", "nested", false],
      ["agent", "parent", false],
    ] as const)(
      "protects workspace routes through a tracked link (%s, %s, registered alias %s)",
      async (owner, kind, registered) => {
        const pair = path.join(root, "pair");
        const via = path.join(root, "via");
        const outside = path.join(root, "outside");
        const data = path.join(outside, "data");
        mkdirSync(pair);
        mkdirSync(data, { recursive: true });
        symlinkSync(pair, via, "junction");
        const moved = path.join(pair, "work");
        await git(repo, "worktree", "move", directory, moved);
        directory = moved;
        symlinkSync(outside, path.join(directory, "exit"), "junction");
        await git(directory, "add", "exit");
        await git(directory, "commit", "-qm", "track workspace entry");
        const current = await tip();
        const back = path.join(await own(), "gitdir");
        if (registered) writeFileSync(back, path.join(via, "work", ".git") + "\n");
        const { confirmation } = await preview();
        let workspace = path.join(via, "work", "exit", "data");
        if (kind === "nested" || kind === "parent") {
          const alias = path.join(root, "alias");
          // 经过工作树后，既可能从软链走出去，也可能直接经 .. 返回。
          symlinkSync(
            kind === "parent" ? via + "/work/../../outside/data" : workspace,
            alias,
            "dir",
          );
          workspace = alias;
        }
        expect(realpathSync.native(workspace)).toBe(data);
        if (owner === "agent") agentDirectories = [workspace];
        else database.createRoom({ id: "other", workspace });
        if (kind === "missing") rmSync(outside, { recursive: true });
        const [row] = await manager.manual(repo);
        await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(row).toMatchObject({ path: directory, removable: false, blocked: "workspace" });
        expect(existsSync(link())).toBe(true);
        expect(existsSync(back)).toBe(true);
        expect(await tip()).toBe(current);
        if (kind === "missing") mkdirSync(data, { recursive: true });
        expect(realpathSync.native(workspace)).toBe(data);

        // 直接使用同一个终点，解除对工作树入口的依赖后可以正常删除。
        if (owner === "agent") agentDirectories = [data];
        else database.updateRoom("other", { workspace: data });
        expect((await manager.manual(repo))[0]?.removable).toBe(true);
        expect(await remove((await preview()).confirmation)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
        expect(existsSync(data)).toBe(true);
      },
    );

    it("keeps an unrelated workspace reached via link/.. distinct from its lexical sibling", async () => {
      const other = path.join(root, "other");
      const via = path.join(root, "via");
      const workspace = path.join(other, "manual");
      mkdirSync(path.join(other, "inner"), { recursive: true });
      mkdirSync(workspace);
      symlinkSync(path.join(other, "inner"), via, "junction");
      const configured = via + "/../manual";
      expect(path.resolve(configured)).toBe(directory);
      expect(realpathSync.native(configured)).toBe(workspace);
      agentDirectories = [configured];
      expect((await manager.manual(repo))[0]?.removable).toBe(true);
      expect(await remove((await preview()).confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(realpathSync.native(configured)).toBe(workspace);
    });

    it.each(["nested", "missing parent", "cycle", "unrelated"])(
      "checks manual agent directory links in the list and on confirmation (%s)",
      async (kind) => {
        const { confirmation } = await preview();
        const base = kind === "unrelated" ? root : directory;
        const via = path.join(root, "via");
        const alias = path.join(root, "alias");
        mkdirSync(path.join(base, "inner"));
        symlinkSync(path.join(base, "inner"), via, "junction");
        const tail = kind === "missing parent" ? "/gone/../../missing" : "/../missing";
        symlinkSync(kind === "cycle" ? alias : "via" + tail, path.join(root, "next"), "dir");
        symlinkSync("next", alias, "dir");
        agentDirectories = [path.join(alias, "folder")];
        const occupied = kind !== "unrelated";
        const [row] = await manager.manual(repo);
        expect(row?.blocked).toBe(occupied ? "workspace" : undefined);
        if (occupied) {
          await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
          expect(await tip()).toBe(head);
        } else expect(await remove(confirmation)).toMatchObject({ branchDeleted: true });
        expect(existsSync(directory)).toBe(occupied);
      },
    );

    it.each(["before", "during"])(
      "notices a broken workspace link retargeted %s the final walk",
      async (when) => {
        const alias = path.join(root, "alias");
        symlinkSync(path.join(root, "missing"), alias, "junction");
        database.createRoom({ id: "old", workspace: alias });
        database.updateRoom("old", { archived: true });
        const { confirmation } = await preview();
        const change = vi.fn(() => {
          unlinkSync(alias);
          symlinkSync(path.join(directory, "missing"), alias, "junction");
        });
        if (when === "before") atCheck(2, change);
        else afterListing(directory, change);
        await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(change).toHaveBeenCalledOnce();
        expect(existsSync(directory)).toBe(true);
        expect(await tip()).toBe(head);
      },
    );
  });

  describe("reference storage and the final check", () => {
    const redirect = (relative: string, other: string) => {
      const at = path.join(repo, ".git", relative);
      const saved = path.join(root, "saved");
      renameSync(at, saved);
      symlinkSync(path.join(other, ".git", relative), at, "junction");
      return () => {
        unlinkSync(at);
        renameSync(saved, at);
      };
    };

    it.each(["another repo", "a subdirectory"])(
      "rejects a review after switching to %s and back",
      async (kind) => {
        const room = database.createRoom({ id: "dev", workspace: repo });
        const source = { roomId: room.id, roomCreatedAt: room.createdAt, workspace: repo };
        const { confirmation } = await manager.manualPreview(source, directory);
        const workspace = kind === "another repo" ? await clone() : path.join(repo, "subdir");
        if (kind === "a subdirectory") mkdirSync(workspace);
        database.updateRoom(room.id, { workspace });
        database.updateRoom(room.id, { workspace: repo });
        const apply = (key: string) =>
          manager.removeManual(source, {
            roomId: room.id,
            by: "Alice",
            path: directory,
            confirmation: key,
          });
        await expect(apply(confirmation)).rejects.toThrow("重新核对");
        expect(existsSync(directory)).toBe(true);
        expect(await tip()).toBe(head);
        const current = await manager.manualPreview(source, directory);
        database.updateRoom(room.id, { workspace: repo, name: "Renamed" });
        expect(await apply(current.confirmation)).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
      },
    );

    it.each(["refs", "refs/heads", "refs/heads/fix", "logs/refs/heads/fix"])(
      "never follows a replacement of %s into another repository",
      async (relative) => {
        const other = await clone();
        await git(other, "switch", "-qc", branch);
        const { confirmation } = await preview();
        const restore = redirect(relative, other);
        await expect(remove(confirmation)).rejects.toThrow("重新核对");
        await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
        expect(existsSync(directory)).toBe(true);
        expect(await git(other, "rev-parse", "HEAD")).toBe(head);
        restore();
        expect(await tip()).toBe(head);
      },
    );

    it("refuses a replacement of the branch namespace even if neither path is a link", async () => {
      const { confirmation } = await preview();
      replace(path.join(repo, ".git/refs/heads/fix"));
      await expect(remove(confirmation)).rejects.toThrow("重新核对");
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it("checks storage again before deleting the branch after the checkout is gone", async () => {
      const other = await clone();
      await git(other, "switch", "-qc", branch);
      const { confirmation } = await preview();
      const target = manager as unknown as {
        removeCheckout: (...args: unknown[]) => Promise<void>;
      };
      const run = target.removeCheckout.bind(target);
      let restore!: () => void;
      vi.spyOn(target, "removeCheckout").mockImplementationOnce(async (...args) => {
        await run(...args);
        restore = redirect("refs/heads/fix", other);
      });
      expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: false });
      expect(await git(other, "rev-parse", "HEAD")).toBe(head);
      restore();
      expect(await tip()).toBe(head);
    });

    it("aborts the prepared branch transaction if the ref directory now points elsewhere", async () => {
      const other = await clone();
      await git(other, "switch", "-qc", branch);
      const { confirmation } = await preview();
      const lock = path.join(repo, ".git/refs/heads", branch + ".lock");
      let restore: (() => void) | undefined;
      const { readdir } = userFsPromises;
      vi.spyOn(userFsPromises, "readdir").mockImplementation((async (
        ...args: Parameters<typeof readdir>
      ) => {
        const entries = await readdir(...args);
        if (!restore && !existsSync(directory) && existsSync(lock))
          restore = redirect("refs/heads/fix", other);
        return entries;
      }) as typeof readdir);
      expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: false });
      expect(restore).toBeDefined();
      expect(await git(other, "rev-parse", "HEAD")).toBe(head);
      restore!();
      expect(await tip()).toBe(head);
    });

    it.each([1, 2])("resolves occupied paths again after async check %i", async (at) => {
      const alias = path.join(root, "room");
      symlinkSync(repo, alias, "junction");
      database.createRoom({ id: "alias", workspace: path.join(alias, "subdir") });
      const { confirmation } = await preview();
      atCheck(at, () => {
        unlinkSync(alias);
        symlinkSync(directory, alias, "junction");
      });
      await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(existsSync(directory)).toBe(true);
      expect(await tip()).toBe(head);
    });

    it.each(
      ["files", "reftable"].flatMap((format) =>
        ["detached", "branch"].map((kind) => [format, kind] as const),
      ),
    )("locks the reviewed HEAD until removal (%s, %s)", async (format, kind) => {
      if (format === "reftable") {
        if ((await worktreeGit(root, ["init", "--ref-format=reftable", "probe"])).code) return;
        await git(repo, "worktree", "remove", directory);
        await git(repo, "refs", "migrate", "--ref-format=reftable");
        await git(repo, "worktree", "add", "-q", directory, branch);
      }
      if (kind === "detached") await git(directory, "switch", "--detach", "-q");
      const { confirmation } = await preview();
      let committed = false;
      atCheck(2, () => {
        writeFileSync(path.join(directory, "late.txt"), "new work\n");
        const run = (...args: string[]) =>
          execFileSync(
            "git",
            ["-c", "core.hooksPath=" + path.join(root, "no-hooks"), "-C", directory, ...args],
            { stdio: "pipe" },
          );
        run("add", "late.txt");
        try {
          run("commit", "-qm", "late");
          committed = true;
        } catch {
          // HEAD 锁住时提交不成，暂存的文件还在，git worktree remove 也得拒绝。
        }
      });
      await expect(remove(confirmation)).rejects.toThrow();
      expect(committed).toBe(false);
      expect(readFileSync(path.join(directory, "late.txt"), "utf8")).toBe("new work\n");
      expect(await git(directory, "rev-parse", "HEAD")).toBe(head);
      await git(directory, "commit", "-qm", "after unlock");
    });

    it("keeps a detached HEAD rewritten directly despite the Git lock", async () => {
      await git(directory, "switch", "--detach", "-q");
      const next = await git(repo, "commit-tree", "HEAD^{tree}", "-p", head, "-m", "late");
      const current = path.join(await own(), "HEAD");
      const { confirmation } = await preview();
      atCheck(2, () => writeFileSync(current, next + "\n"));
      await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(await git(directory, "rev-parse", "HEAD")).toBe(next);
    });

    it.each([".env", "src/deep/.env", "dist/new/.env"])(
      "keeps an ignored file created during the final check (%s)",
      async (relative) => {
        const deep = path.join(directory, "src/deep");
        mkdirSync(deep, { recursive: true });
        writeFileSync(path.join(deep, "source"), "saved");
        await git(directory, "add", "src");
        await git(directory, "commit", "-qm", "tracked folder");
        const before = await tip();
        const { confirmation } = await preview();
        const file = path.join(directory, relative);
        atCheck(2, () => {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, "local");
        });
        await expect(remove(confirmation)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(readFileSync(file, "utf8")).toBe("local");
        expect(await tip()).toBe(before);
      },
    );

    it("allows an ordinary packed branch with no loose parent directory", async () => {
      await git(repo, "pack-refs", "--all", "--prune");
      const { confirmation } = await preview();
      expect(await remove(confirmation)).toMatchObject({ removed: true, branchDeleted: true });
      expect(await git(repo, "branch", "--list", branch)).toBe("");
    });
  });
});

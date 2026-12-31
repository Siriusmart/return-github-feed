import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  serverText,
  type ManagedWorktree,
  type Participant,
  type WorktreeDiscardPreview,
} from "@superhive/protocol";
import { HiveDatabase, HiveError } from "./database.js";
import { slowOps } from "./slow-ops.js";
import { userFsPromises } from "./user-fs.js";
import {
  WorktreeIdentityError,
  WorktreeManager,
  blockingIgnored,
  missingKey,
  screenshotArtifact,
  worktreeGit,
  worktreeRepository,
} from "./worktrees.js";

// 每条都要真跑一串 git，单独跑就要两三秒，机器一忙会超过默认的 5 秒
vi.setConfig({ testTimeout: 20_000 });

/** 选中的任务目录的 id（没选中、或没沿用上次的目录时为 undefined） */
const idOf = (value: unknown) => (value as { id?: string } | undefined)?.id;

describe("managed worktrees", () => {
  let root: string;
  let repo: string;
  let database: HiveDatabase;
  let agent: Participant;
  let manager: WorktreeManager;
  let active: string[];

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const result = await worktreeGit(cwd, args);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-worktree-")));
    repo = path.join(root, "example repo");
    mkdirSync(repo);
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(path.join(repo, "first.txt"), "first\n");
    writeFileSync(path.join(repo, "second.txt"), "second\n");
    writeFileSync(path.join(repo, ".gitignore"), "ignored\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "initial");
    database = new HiveDatabase(":memory:");
    agent = database.upsertParticipant({ roomId: "general", username: "agent-a", type: "agent" });
    active = [];
    manager = new WorktreeManager({ database, activeInvocations: () => active });
  });

  afterEach(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  const create = () => manager.create(repo, agent, "Alice", [randomUUID()], { slug: "feature" });
  async function change(record: ManagedWorktree, file = "first.txt", content = "changed\n") {
    writeFileSync(path.join(record.path, file), content);
    await git(record.path, "add", file);
    await git(record.path, "commit", "-m", `change ${file}`);
  }

  /** 在任务目录里加一个初始化过的子模块并提交 */
  async function addSubmodule(record: ManagedWorktree) {
    const sub = path.join(root, "sub");
    await git(root, "clone", "--local", repo, sub);
    const allow = ["-c", "protocol.file.allow=always"];
    await git(record.path, ...allow, "submodule", "add", sub, "sub");
    await git(record.path, "commit", "-m", "submodule");
  }

  it("creates from the latest default branch, reserves a claim and reuses the task line", async () => {
    const [first, second] = await Promise.all([create(), create()]);
    expect([first.reused, second.reused].sort()).toEqual([false, true]);
    expect(second.worktree.id).toBe(first.worktree.id);
    expect([first, second].find((result) => result.reused)?.worktree.invocationIds).toHaveLength(2);
    expect(first.worktree.path).toBe(path.join(root, "example repo-wt", "agent-a-feature"));
    expect(first.worktree.baseCommit).toBe(await git(repo, "rev-parse", "refs/heads/main"));
    expect(await git(first.worktree.path, "branch", "--show-current")).toBe("feat/agent-a-feature");
    expect(database.listWhiteboard("general")[0]).toMatchObject({
      slot: "in_progress",
      claim: { repo, branch: first.worktree.branch },
    });
    const other = new WorktreeManager({ database, activeInvocations: () => [] });
    expect((await other.list(repo))[0]?.worktree.id).toBe(first.worktree.id);
  });

  it("persists exact task bindings across focus changes and releases them on removal", async () => {
    const firstId = randomUUID();
    const secondId = randomUUID();
    const first = await manager.create(repo, agent, "Alice", [firstId], { slug: "one" });
    const second = await manager.create(repo, agent, "Alice", [secondId], { slug: "two" });
    const grouped = await manager.runtimeWorkspaces(repo, agent, [
      { ownerName: "Alice", invocationId: firstId },
      { ownerName: "Alice", invocationId: secondId },
    ]);
    expect(idOf(grouped.get(firstId))).toBe(first.worktree.id);
    expect(idOf(grouped.get(secondId))).toBe(second.worktree.id);
    expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", firstId))).toBe(
      first.worktree.id,
    );
    const followupId = randomUUID();
    expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", followupId))).toBe(
      second.worktree.id,
    );
    await expect(manager.runtimeWorkspace(repo, agent, "Guest", secondId)).rejects.toThrow();
    await manager.remove(repo, { path: second.worktree.path });
    expect(await manager.runtimeWorkspace(repo, agent, "Alice", followupId)).toMatchObject({
      removed: true,
      id: second.worktree.id,
    });
    expect(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())).toBeUndefined();
    const recreated = new WorktreeManager({ database, activeInvocations: () => [] });
    expect(idOf(await recreated.runtimeWorkspace(repo, agent, "Alice", firstId))).toBe(
      first.worktree.id,
    );
  });

  describe("a task line whose branch was switched inside its checkout", () => {
    const focusRows = () =>
      database.connection().prepare("SELECT * FROM managed_worktree_focus").all();
    const board = (id: string) =>
      database.listWhiteboard("general").find((entry) => entry.key === `worktree:${id}`);

    it("refuses its bound tasks, tells new tasks why it was not reused, and is never auto-cleaned", async () => {
      const audit = vi.fn();
      const notify = vi.fn();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        audit,
        onCleanup: notify,
      });
      const initial = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
        slug: "switched",
      });
      await git(worktree.path, "switch", "-c", "feat/agent-a-other");

      // 绑定的任务：照旧拒绝，原因写明两条分支和处理办法
      const refusal = manager.runtimeWorkspace(repo, agent, "Alice", initial);
      await expect(refusal).rejects.toMatchObject({
        code: "WORKTREE_IDENTITY",
        switched: { registered: worktree.branch, current: "feat/agent-a-other" },
      });
      await expect(refusal).rejects.toThrow(
        /登记的分支是 feat\/agent-a-switched，现在却在 feat\/agent-a-other.*hive_worktree_create/,
      );
      expect(board(worktree.id)).toMatchObject({ slot: "blocked", branch: worktree.branch });
      expect(board(worktree.id)?.summary).toContain(
        "分支已被切换：登记 feat/agent-a-switched，当前 feat/agent-a-other",
      );

      // 只是沿用「上次用的目录」的新任务：不沿用，并把原因带回去；去掉 focus、写审计，绑定不动
      const next = randomUUID();
      expect(await manager.runtimeWorkspace(repo, agent, "Alice", next)).toEqual({
        focusDropped: {
          worktreeId: worktree.id,
          path: worktree.path,
          branch: worktree.branch,
          reason: expect.stringContaining("现在却在 feat/agent-a-other"),
        },
      });
      expect(focusRows()).toEqual([]);
      expect(audit).toHaveBeenCalledWith(
        expect.stringContaining(`agent-a 上次用的任务目录 ${worktree.path} 不能再用`),
        { roomId: "general", agentName: "agent-a", worktreeId: worktree.id },
      );
      expect(
        database
          .connection()
          .prepare("SELECT worktree_id FROM managed_worktree_bindings WHERE invocation_id = ?")
          .get(next),
      ).toBeUndefined();
      // 已经告诉过一次：之后没有默认目录，也就没有说明
      expect(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())).toBeUndefined();
      await expect(manager.runtimeWorkspace(repo, agent, "Alice", initial)).rejects.toThrow();

      // 复用 slug：拒绝，说明换 slug 或请房主处理
      const reuse = manager.create(repo, agent, "Alice", [randomUUID()], { slug: "switched" });
      await expect(reuse).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
      await expect(reuse).rejects.toThrow(
        /slug switched 的任务目录.*已被切到分支 feat\/agent-a-other/,
      );

      // 列表标出来；登记的分支早已在 main 里（没有新提交），但清理扫描一律不碰
      const [status] = await manager.list(repo);
      expect(status).toMatchObject({
        removable: false,
        branchSwitched: { registered: worktree.branch, current: "feat/agent-a-other" },
        dirty: false,
        untracked: false,
      });
      await manager.setAutoCleanup("general", true);
      await manager.scan();
      expect(notify).not.toHaveBeenCalled();
      expect(manager.roomBatches("general")).toEqual([]);
      expect(existsSync(worktree.path)).toBe(true);
      expect(manager.allRecords()).toHaveLength(1);
    });

    it("lets the owner switch it back only when clean and no task uses it", async () => {
      const initial = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
        slug: "restore",
      });
      await git(worktree.path, "switch", "-c", "feat/agent-a-elsewhere");
      active = [initial];
      await expect(manager.repair(repo, worktree.id, "restore")).rejects.toMatchObject({
        code: "WORKTREE_BUSY",
      });
      active = [];
      writeFileSync(path.join(worktree.path, "draft.txt"), "draft\n");
      await expect(manager.repair(repo, worktree.id, "restore")).rejects.toMatchObject({
        code: "WORKTREE_DIRTY",
      });
      expect((await manager.list(repo))[0]).toMatchObject({ untracked: true });
      rmSync(path.join(worktree.path, "draft.txt"));
      const restored = await manager.repair(repo, worktree.id, "restore");
      expect(restored.branchSwitched).toBeUndefined();
      expect(restored.error).toBeUndefined();
      expect(await git(worktree.path, "branch", "--show-current")).toBe(worktree.branch);
      expect(board(worktree.id)).toMatchObject({ slot: "in_progress", branch: worktree.branch });
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      await expect(manager.repair(repo, worktree.id, "restore")).rejects.toMatchObject({
        code: "WORKTREE_NOT_SWITCHED",
      });
    });

    it("refuses to switch back when the registered branch is gone", async () => {
      const { worktree } = await manager.create(repo, agent, "Alice", [randomUUID()], {
        slug: "gone-branch",
      });
      await git(worktree.path, "switch", "-c", "feat/agent-a-moved");
      await git(repo, "branch", "-D", worktree.branch);
      await expect(manager.repair(repo, worktree.id, "restore")).rejects.toMatchObject({
        code: "WORKTREE_BRANCH_GONE",
      });
    });

    it("re-registers on the current branch unless another task line has it", async () => {
      const initial = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [initial], { slug: "adopt" });
      await git(worktree.path, "switch", "-c", "feat/agent-a-claimed");
      const other = database.upsertParticipant({
        roomId: "general",
        username: "agent-b",
        type: "agent",
      });
      database.upsertWhiteboardEntry(other, {
        key: "someone-else",
        slot: "in_progress",
        summary: "working on it",
        claim: { repo, branch: "feat/agent-a-claimed" },
      });
      const taken = manager.repair(repo, worktree.id, "adopt");
      await expect(taken).rejects.toMatchObject({ code: "WORKTREE_CLAIM_CONFLICT" });
      await expect(taken).rejects.toThrow(/feat\/agent-a-claimed 已被另一条任务线登记或占用/);
      await git(worktree.path, "switch", "-c", "feat/agent-a-adopted");
      active = [randomUUID()];
      await expect(manager.repair(repo, worktree.id, "adopt")).rejects.toMatchObject({
        code: "WORKTREE_BUSY",
      });
      active = [];
      // 有未提交的文件也能重新登记：分支不动，改动原样留着
      writeFileSync(path.join(worktree.path, "draft.txt"), "draft\n");
      const adopted = await manager.repair(repo, worktree.id, "adopt");
      expect(adopted.worktree.branch).toBe("feat/agent-a-adopted");
      expect(adopted).toMatchObject({ untracked: true });
      expect(adopted.branchSwitched).toBeUndefined();
      expect(manager.allRecords()[0]?.branch).toBe("feat/agent-a-adopted");
      expect(board(worktree.id)).toMatchObject({
        slot: "in_progress",
        branch: "feat/agent-a-adopted",
        claim: { repo, branch: "feat/agent-a-adopted" },
      });
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      const reopened = new WorktreeManager({ database, activeInvocations: () => [] });
      expect(reopened.allRecords()[0]?.branch).toBe("feat/agent-a-adopted");
    });

    it("keeps refusing detached, deleted and replaced checkouts with the specific reason", async () => {
      const make = async (slug: string) => {
        const initial = randomUUID();
        const { worktree } = await manager.create(repo, agent, "Alice", [initial], { slug });
        return { initial, worktree };
      };
      const cases: Array<[string, (worktree: ManagedWorktree) => Promise<void>, RegExp]> = [
        [
          "detached",
          async (worktree) => {
            await git(worktree.path, "switch", "--detach");
          },
          /处于 detached HEAD/,
        ],
        [
          "deleted",
          async (worktree) => {
            rmSync(worktree.path, { recursive: true });
          },
          /不在了或已不是目录/,
        ],
        [
          "replaced",
          async (worktree) => {
            rmSync(worktree.path, { recursive: true });
            mkdirSync(worktree.path);
            await git(worktree.path, "init", "-b", "main");
          },
          /属于另一个 Git 仓库/,
        ],
        [
          "emptied",
          async (worktree) => {
            rmSync(worktree.path, { recursive: true });
            mkdirSync(worktree.path);
          },
          /被换成了链接或别的路径/,
        ],
        [
          "linked",
          async (worktree) => {
            const moved = `${worktree.path}-moved`;
            await git(repo, "worktree", "move", worktree.path, moved);
            symlinkSync(moved, worktree.path);
          },
          /被换成了链接或别的路径/,
        ],
      ];
      for (const [slug, damage, reason] of cases) {
        const { initial, worktree } = await make(slug);
        await damage(worktree);
        const refusal = manager.runtimeWorkspace(repo, agent, "Alice", initial);
        await expect(refusal, slug).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
        await expect(refusal, slug).rejects.toThrow(reason);
        // 没有「切回」可做：列表里不标换分支，也不能修
        const status = (await manager.list(repo)).find((item) => item.worktree.id === worktree.id);
        expect(status?.branchSwitched, slug).toBeUndefined();
        expect(status?.removable, slug).toBe(false);
        expect(status?.error, slug).toMatch(reason);
        await expect(manager.repair(repo, worktree.id, "adopt"), slug).rejects.toMatchObject({
          code: "WORKTREE_NOT_SWITCHED",
        });
        // 新任务不被卡住，也不静默：带着具体原因
        const dropped = await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID());
        expect(dropped, slug).toMatchObject({
          focusDropped: { worktreeId: worktree.id, reason: expect.stringMatching(reason) },
        });
      }
    }, 20_000);
  });

  /**
   * 让 git 变慢：PATH 前面放一个包装脚本，命令行里带 slow(pattern) 给的片段时先睡几秒再执行真的 git，
   * 每次调用都记下来。模拟机器负载很高时 git 半天不返回（故障单 3493d392）。
   */
  function installSlowGit(seconds: number) {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "slow-git-bin");
    mkdirSync(bin);
    const log = path.join(bin, "calls.log");
    const pattern = path.join(bin, "slow");
    const started = path.join(bin, "started");
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${quote(log)}`,
        `if [ -f ${quote(pattern)} ]; then`,
        `  pattern=$(cat ${quote(pattern)})`,
        `  case "$*" in *"$pattern"*) : > ${quote(started)}; sleep ${seconds} ;; esac`,
        "fi",
        `exec ${quote(real)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    return {
      slow: (fragment: string) => writeFileSync(pattern, fragment),
      fast: () => rmSync(pattern, { force: true }),
      started: () => existsSync(started),
      calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    };
  }

  it.skipIf(process.platform === "win32")(
    "answers busy before the Bridge gives up when git is slow, and stops that git so the lock is free",
    async () => {
      const id = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [id], { slug: "feature" });
      const slowGit = installSlowGit(5);
      const lookups = new WorktreeManager({
        database,
        activeInvocations: () => active,
        lookupDeadlineMs: 2_000,
      });
      // 复核任务目录时核对它是不是还在原仓库：这一步的 git 卡住
      slowGit.slow(`-C ${worktree.path} rev-parse`);
      const started = performance.now();
      await expect(lookups.runtimeWorkspace(repo, agent, "Alice", id)).rejects.toMatchObject({
        code: "WORKTREE_GIT_LIMIT",
        message: expect.stringContaining("2 秒内没查完任务目录"),
      });
      // 比 Bridge 的 17 秒先放弃，也没等卡住的 git 睡完
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(slowGit.started()).toBe(true);
      // 卡住的 git 到点就被结束、锁随之放开：紧接着的查询不用等它睡完
      slowGit.fast();
      const again = performance.now();
      expect(idOf(await lookups.runtimeWorkspace(repo, agent, "Alice", id))).toBe(worktree.id);
      expect(performance.now() - again).toBeLessThan(1_500);
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "answers busy while another worktree operation holds the repository, and skips the stale lookup",
    async () => {
      const id = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [id], { slug: "feature" });
      const slowGit = installSlowGit(5);
      const lookups = new WorktreeManager({
        database,
        activeInvocations: () => active,
        lookupDeadlineMs: 2_000,
      });
      // 同一个仓库正在建另一条任务线，git worktree add 很慢，一直占着仓库锁
      slowGit.slow("worktree add");
      const creating = lookups.create(repo, agent, "Alice", [randomUUID()], { slug: "other" });
      await vi.waitFor(() => expect(slowGit.started()).toBe(true), { timeout: 5_000 });
      const started = performance.now();
      await expect(lookups.runtimeWorkspace(repo, agent, "Alice", id)).rejects.toMatchObject({
        code: "WORKTREE_GIT_LIMIT",
      });
      expect(performance.now() - started).toBeLessThan(4_000);
      const seen = slowGit.calls().length;
      slowGit.fast();
      await creating;
      await new Promise((resolve) => setTimeout(resolve, 200));
      // 排到锁时已经过了时限：没再去核对那个任务目录
      expect(
        slowGit
          .calls()
          .slice(seen)
          .filter((call) => call.includes(worktree.path)),
      ).toEqual([]);
    },
    15_000,
  );

  it("hands a deleted room's task lines to a room on the same repository or releases them, leaving directories alone", async () => {
    const first = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "one" });
    const elsewhere = path.join(root, "not a repo");
    mkdirSync(elsewhere);
    // 别的仓库、不是仓库的房间不接；被删的房间自己不算
    expect(
      await manager.roomHandoff("general", [
        { id: "general", workspace: repo },
        { id: "docs", workspace: elsewhere },
      ]),
    ).toEqual(new Map([[first.worktree.id, undefined]]));
    // 工作区是这个仓库的另一个 checkout 也算同一个仓库
    const plan = await manager.roomHandoff("general", [
      { id: "docs", workspace: elsewhere },
      { id: "proj", workspace: first.worktree.path },
    ]);
    expect(plan.get(first.worktree.id)).toBe("proj");
    const count = (sql: string) =>
      (database.connection().prepare(sql).get() as { count: number }).count;
    // 建任务线时聚焦在被删的房间：跟着删掉，转过去的在新房间重新聚焦
    expect(
      count("SELECT COUNT(*) AS count FROM managed_worktree_focus WHERE room_id = 'general'"),
    ).toBe(1);
    expect(manager.releaseRoom("general", plan)).toEqual({ moved: 1, released: 0 });
    expect(manager.allRecords()).toEqual([
      expect.objectContaining({ id: first.worktree.id, roomId: "proj" }),
    ]);
    expect(count("SELECT COUNT(*) AS count FROM managed_worktree_focus")).toBe(0);

    // 没有房间接：解除登记，目录和分支都留着
    const second = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "two" });
    const released = await manager.roomHandoff("general", []);
    expect(manager.releaseRoom("general", released)).toEqual({ moved: 0, released: 1 });
    expect(manager.allRecords().map((record) => record.id)).toEqual([first.worktree.id]);
    expect(existsSync(first.worktree.path)).toBe(true);
    expect(existsSync(second.worktree.path)).toBe(true);
    expect(await git(repo, "branch", "--list", second.worktree.branch)).toContain(
      second.worktree.branch,
    );
    expect(await git(repo, "worktree", "list")).toContain(second.worktree.path);
  });

  it("does not require a Git workspace when there is no managed task binding", async () => {
    expect(await manager.runtimeWorkspace(root, agent, "Alice", randomUUID())).toBeUndefined();
  });

  it("releases a fully vanished checkout on a new wakeup without dropping an unrelated task", async () => {
    const initial = randomUUID();
    const { worktree } = await manager.create(repo, agent, "Alice", [initial], { slug: "gone" });
    await git(repo, "worktree", "remove", worktree.path);
    await git(repo, "branch", "-d", worktree.branch);
    const next = randomUUID();
    active = [next];
    expect(await manager.runtimeWorkspace(repo, agent, "Alice", next)).toBeUndefined();
    expect(manager.allRecords()).toEqual([]);
    expect(database.listWhiteboard("general")[0]).toMatchObject({ slot: "milestone" });
    expect(database.listWhiteboard("general")[0]?.summary).toContain("不代表已验证合入");
    const reopened = new WorktreeManager({ database, activeInvocations: () => [] });
    const receipt = randomUUID();
    expect(
      (
        await reopened.runtimeWorkspaces(repo, agent, [
          { ownerName: "Alice", invocationId: receipt, ancestorIds: [initial] },
        ])
      ).get(receipt),
    ).toMatchObject({ removed: true, id: worktree.id });
    await expect(reopened.runtimeWorkspace(repo, agent, "Guest", initial)).rejects.toThrow();
    expect((await reopened.create(repo, agent, "Alice", [next], { slug: "gone" })).reused).toBe(
      false,
    );
    expect(idOf(await reopened.runtimeWorkspace(repo, agent, "Alice", next))).not.toBe(worktree.id);
  });

  it("allows metadata-only remove after the directory and branch are both gone", async () => {
    const { worktree } = await create();
    await git(repo, "worktree", "remove", worktree.path);
    await git(repo, "branch", "-d", worktree.branch);
    expect(await manager.status(worktree)).toMatchObject({
      missing: true,
      merged: false,
      removable: true,
    });
    active = [randomUUID()];
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toThrow();
    active = [];
    await expect(
      manager.remove(repo, { path: worktree.path, expectedCommit: worktree.baseCommit }),
    ).rejects.toThrow();
    await expect(manager.remove(repo, { path: worktree.path })).resolves.toMatchObject({
      removed: true,
      branchDeleted: true,
    });
    expect(manager.allRecords()).toEqual([]);
    expect(database.connection().prepare("SELECT * FROM managed_worktree_focus").all()).toEqual([]);
    expect(database.connection().prepare("SELECT * FROM managed_worktree_bindings").all()).toEqual(
      [],
    );
  });

  it("does not release damaged directories, retained branches or unverifiable bindings", async () => {
    const initial = randomUUID();
    const { worktree } = await manager.create(repo, agent, "Alice", [initial], { slug: "damaged" });
    rmSync(worktree.path, { recursive: true });
    await expect(manager.runtimeWorkspace(repo, agent, "Alice", initial)).rejects.toThrow();
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toThrow();
    await git(repo, "worktree", "prune");
    await expect(manager.runtimeWorkspace(repo, agent, "Alice", initial)).rejects.toThrow();
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toThrow();
    expect(manager.allRecords()).toHaveLength(1);
    database.connection().prepare("DELETE FROM managed_worktrees WHERE id = ?").run(worktree.id);
    await expect(manager.runtimeWorkspace(repo, agent, "Alice", initial)).rejects.toThrow();
  });

  it("skips a half-removed focus directory and finishes removing it on the next scan", async () => {
    const audit = vi.fn();
    const notify = vi.fn();
    manager = new WorktreeManager({
      database,
      activeInvocations: () => active,
      audit,
      onCleanup: notify,
    });
    const initial = randomUUID();
    const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
      slug: "interrupted",
    });
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    const headCommit = await git(worktree.path, "rev-parse", "HEAD");
    // #4274：清理时 git 被中途杀掉，已跟踪的文件删了一半，记录停在 error
    rmSync(path.join(worktree.path, "first.txt"));
    const pendingRemoval = {
      roomId: worktree.roomId,
      branch: worktree.branch,
      headCommit,
      deleteBranch: true,
      missing: missingKey(worktree.path, ["first.txt"]),
    };
    database
      .connection()
      .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
      .run(JSON.stringify({ ...worktree, phase: "error", pendingRemoval }), worktree.id);

    // 绑定在它上面的任务照旧失败；只是沿用上次目录的新任务跳过它，并带回原因
    await expect(manager.runtimeWorkspace(repo, agent, "Alice", initial)).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    expect(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())).toEqual({
      focusDropped: {
        worktreeId: worktree.id,
        path: worktree.path,
        branch: worktree.branch,
        reason: expect.stringContaining("上次建立或清理没有完成"),
      },
    });
    expect(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())).toBeUndefined();

    // 被删掉的已跟踪文件不算改动；改了、新加的文件照旧挡住清理
    expect((await manager.list(repo))[0]).toMatchObject({ dirty: false, removable: true });
    const second = path.join(worktree.path, "second.txt");
    const original = readFileSync(second, "utf8");
    writeFileSync(second, "edited\n");
    // list 有 15 秒缓存，这里看实时状态
    expect(await manager.status(manager.allRecords()[0]!)).toMatchObject({
      dirty: true,
      removable: false,
    });
    await manager.scan();
    expect(readFileSync(second, "utf8")).toBe("edited\n");
    writeFileSync(second, original);
    active = [randomUUID()];
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    active = [];

    await git(worktree.path, "add", "-u");
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    await git(worktree.path, "restore", "--staged", "first.txt");
    manager.setAutoCleanup("general", false);
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    manager.setAutoCleanup("general", true);

    // 下一次扫描直接接着删完，不再等房主确认（没有新的清理提醒）
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
    expect(manager.allRecords()).toEqual([]);
    expect(await git(repo, "branch", "--list", worktree.branch)).toBe("");
    expect(notify).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      expect.stringContaining(`上次没清理完的任务目录 ${worktree.path} 已接着清理掉`),
      { roomId: "general", agentName: "agent-a", worktreeId: worktree.id },
    );
  });

  it("starts another owner's new task in the default workspace without dropping the focus, and refuses its bound tasks with the real reason (be86c9d8)", async () => {
    const audit = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, audit });
    const initial = randomUUID();
    const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
      slug: "alice-line",
    });
    // 房主换了个名字（rd / rongding）发来新活：不沿用 Alice 那件活的目录，回默认目录开工，并告诉 Agent 为什么
    expect(await manager.runtimeWorkspace(repo, agent, "Bob", randomUUID())).toEqual({
      focusDropped: {
        worktreeId: worktree.id,
        path: worktree.path,
        branch: worktree.branch,
        reason: expect.stringMatching(/Alice.*Bob/),
      },
    });
    // 目录本身没坏，不写「不再沿用」的审计，Alice 之后的任务照常沿用它
    expect(audit).not.toHaveBeenCalled();
    expect(database.connection().prepare("SELECT * FROM managed_worktree_focus").all()).toEqual([
      { room_id: "general", agent_name: "agent-a", worktree_id: worktree.id },
    ]);
    expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID()))).toBe(
      worktree.id,
    );
    // 已经绑在这个目录上的任务换了发起人：照旧拒绝，但说清是发起人对不上，不是「不能清理」
    const refused = manager.runtimeWorkspace(repo, agent, "Bob", initial);
    await expect(refused).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    await expect(refused).rejects.toThrow(/Alice.*Bob/);
    await expect(refused).rejects.not.toThrow(/不能清理/);
  });

  it("leaves a half-created directory that isn't merged alone", async () => {
    const { worktree } = await create();
    await change(worktree);
    rmSync(path.join(worktree.path, "second.txt"));
    database
      .connection()
      .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
      .run(JSON.stringify({ ...worktree, phase: "error" }), worktree.id);
    expect((await manager.list(repo))[0]).toMatchObject({ dirty: true, removable: false });
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
  });

  it("keeps a vanished registration while another invocation is still active", async () => {
    const { worktree } = await create();
    await git(repo, "worktree", "remove", worktree.path);
    await git(repo, "branch", "-d", worktree.branch);
    active = [randomUUID()];
    await expect(manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())).rejects.toThrow();
    expect(manager.allRecords()).toHaveLength(1);
  });

  it("does not apply another agent's removal receipt to a delegated task", async () => {
    const upstream = randomUUID();
    const original = await manager.create(repo, agent, "Alice", [upstream], { slug: "upstream" });
    await manager.remove(repo, { path: original.worktree.path });
    const other = database.upsertParticipant({
      roomId: "general",
      username: "agent-b",
      type: "agent",
    });
    const own = await manager.create(repo, other, "Alice", [randomUUID()], { slug: "own" });
    const delegated = randomUUID();
    expect(
      idOf(
        (
          await manager.runtimeWorkspaces(repo, other, [
            { ownerName: "Alice", invocationId: delegated, ancestorIds: [upstream] },
          ])
        ).get(delegated),
      ),
    ).toBe(own.worktree.id);
  });

  it("prefers a new live ancestor binding over an older cleanup receipt", async () => {
    const initial = randomUUID();
    const original = await manager.create(repo, agent, "Alice", [initial], { slug: "old" });
    await manager.remove(repo, { path: original.worktree.path });
    const replacement = await manager.create(repo, agent, "Alice", [initial], { slug: "new" });
    const receipt = randomUUID();
    expect(
      idOf(
        (
          await manager.runtimeWorkspaces(repo, agent, [
            { ownerName: "Alice", invocationId: receipt, ancestorIds: [initial] },
          ])
        ).get(receipt),
      ),
    ).toBe(replacement.worktree.id);
    expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(
      replacement.worktree.id,
    );
  });

  it("enables cleanup for new rooms and preserves old rooms and explicit choices across restarts", () => {
    const filename = path.join(root, "rooms.sqlite");
    const original = new HiveDatabase(filename);
    const settings = new WorktreeManager({ database: original, activeInvocations: () => [] });
    try {
      expect(settings.autoCleanup("general")).toBe(true);
      original.createRoom({ id: "legacy" });
      original.createRoom({ id: "on" });
      original.createRoom({ id: "off" });
      settings.setAutoCleanup("on", true);
      settings.setAutoCleanup("off", false);
      // 旧版从未操作过开关的房间没有偏好行。更早的库还会从成员记录恢复房间。
      original
        .connection()
        .exec("DELETE FROM managed_worktree_preferences WHERE room_id IN ('general', 'legacy')");
      original.upsertParticipant({ roomId: "restored", username: "Alice", type: "human" });
    } finally {
      original.close();
    }
    const reopened = new HiveDatabase(filename);
    onTestFinished(() => reopened.close());
    const current = new WorktreeManager({ database: reopened, activeInvocations: () => [] });
    for (const id of ["general", "legacy", "restored", "off"]) {
      expect(reopened.ensureRoom(id).created).toBe(false);
      expect(current.autoCleanup(id)).toBe(false);
    }
    expect(current.autoCleanup("on")).toBe(true);
    expect(current.autoCleanup("unknown")).toBe(false);
    reopened.createRoom({ id: "project", workspace: repo });
    expect(current.autoCleanup("project")).toBe(true);
    expect(reopened.ensureRoom("implicit").created).toBe(true);
    expect(current.autoCleanup("implicit")).toBe(true);
    current.setAutoCleanup("project", false);
    expect(current.autoCleanup("project")).toBe(false);
    expect(current.autoCleanup("implicit")).toBe(true);
    reopened.deleteRoomRecords("project");
    reopened.createRoom({ id: "project" });
    expect(current.autoCleanup("project")).toBe(true);
  });

  it("batches merged clean worktrees, reminds only once and rechecks before confirmed cleanup", async () => {
    manager.setAutoCleanup("general", false);
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const first = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "one" });
    const second = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "two" });
    await change(first.worktree);
    await change(second.worktree, "second.txt");
    await git(repo, "merge", "--no-edit", first.worktree.branch);
    await git(repo, "merge", "--no-edit", second.worktree.branch);
    await manager.scan();
    expect(manager.autoCleanup("general")).toBe(false);
    expect(notify).toHaveBeenCalledOnce();
    const batch = notify.mock.calls[0]![0];
    expect(batch).toMatchObject({ state: "available", automatic: false, ownerName: "Alice" });
    expect(batch.items).toHaveLength(2);
    await manager.scan();
    expect(notify).toHaveBeenCalledOnce();
    expect(existsSync(first.worktree.path)).toBe(true);
    expect(manager.requestCleanup(batch.id, "Guest")).toBe(false);
    expect(manager.requestCleanup(batch.id, "Alice")).toBe(true);
    await manager.scan();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]![0]).toMatchObject({
      state: "completed",
      results: [{ removed: true }, { removed: true }],
    });
    expect(existsSync(first.worktree.path)).toBe(false);
    expect(existsSync(second.worktree.path)).toBe(false);
  }, 15_000);

  it("read-only (sandbox) managers never create, remove or auto-clean real checkouts", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    manager.setAutoCleanup("general", true);
    const notify = vi.fn();
    const preview = new WorktreeManager({
      database,
      activeInvocations: () => [],
      onCleanup: notify,
      readOnly: true,
    });
    expect((await preview.list(repo))[0]).toMatchObject({ removable: true });
    await preview.scan();
    expect(notify).not.toHaveBeenCalled();
    expect(existsSync(worktree.path)).toBe(true);
    await expect(preview.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "SANDBOX_DISABLED",
    });
    await expect(
      preview.create(repo, agent, "Alice", [randomUUID()], { slug: "other" }),
    ).rejects.toMatchObject({ code: "SANDBOX_DISABLED" });
    expect(existsSync(worktree.path)).toBe(true);
    expect(preview.allRecords()).toHaveLength(1);
    // 对照：同样的数据交给可写的管理器，自动清理会真的删掉
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
  }, 15_000);

  it("retains a worktree if a cleanup batch becomes stale or a task starts", async () => {
    manager.setAutoCleanup("general", false);
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const { worktree } = await create();
    await manager.scan();
    const batch = notify.mock.calls[0]![0];
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    manager.requestCleanup(batch.id, "Alice");
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    expect(manager.cleanupBatch(batch.id)?.results).toMatchObject([{ removed: false }]);
    const next = notify.mock.calls.find(
      (call) => call[0].state === "available" && call[0].id !== batch.id,
    )![0];
    active = [randomUUID()];
    manager.requestCleanup(next.id, "Alice");
    await manager.scan();
    expect(manager.cleanupBatch(next.id)?.results).toMatchObject([{ removed: false }]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("automatically cleans merged worktrees by default only once they are clean and idle", async () => {
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const { worktree } = await create();
    expect(manager.autoCleanup("general")).toBe(true);
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    await change(worktree);
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    await git(repo, "merge", "--ff-only", worktree.branch);
    active = [randomUUID()];
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    active = [];
    writeFileSync(path.join(worktree.path, "first.txt"), "local edits");
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    await git(worktree.path, "restore", "first.txt");
    writeFileSync(path.join(worktree.path, "ignored"), "private data");
    await manager.scan();
    expect(notify).not.toHaveBeenCalled();
    expect(existsSync(worktree.path)).toBe(true);
    rmSync(path.join(worktree.path, "ignored"));
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]![0]).toMatchObject({ automatic: true, state: "completed" });
  });

  it("protects a merged checkout used as a room workspace, including after handoff and archive", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    database.createRoom({ id: "project", workspace: worktree.path });
    const plan = await manager.roomHandoff("general", database.listRoomWorkspaces());
    expect(manager.releaseRoom("general", plan)).toMatchObject({ moved: 1 });
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    const nested = path.join(worktree.path, "subdir");
    mkdirSync(nested);
    database.updateRoom("project", { workspace: nested, archived: true });
    await manager.scan();
    expect(existsSync(nested)).toBe(true);
    database.updateRoom("project", { workspace: repo, archived: false });
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
  });

  it.each([
    ["active", true],
    ["archived", true],
    ["active", false],
    ["archived", false],
    ["agent", true],
    ["agent", false],
  ] as const)(
    "preserves a workspace entry during automatic cleanup (%s, missing %s)",
    async (owner, missing) => {
      let agentDirectories: string[] = [];
      manager = new WorktreeManager({
        database,
        activeInvocations: () => [],
        agentDirectories: () => agentDirectories,
      });
      const { worktree } = await create();
      const via = path.join(root, "via");
      const outside = path.join(root, "outside");
      const data = path.join(outside, "data");
      mkdirSync(data, { recursive: true });
      symlinkSync(path.dirname(worktree.path), via, "junction");
      symlinkSync(outside, path.join(worktree.path, "exit"), "junction");
      await git(worktree.path, "add", "exit");
      await git(worktree.path, "commit", "-qm", "track workspace entry");
      await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", worktree.branch);
      const workspace = path.join(via, path.basename(worktree.path), "exit/data");
      expect(realpathSync.native(workspace)).toBe(data);
      if (owner === "agent") agentDirectories = [workspace];
      else {
        database.createRoom({ id: "other", workspace });
        if (owner === "archived") database.updateRoom("other", { archived: true });
      }
      if (missing) rmSync(outside, { recursive: true });
      await manager.scan();
      expect(existsSync(path.join(worktree.path, ".git"))).toBe(true);
      expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
      if (missing) mkdirSync(data, { recursive: true });
      expect(realpathSync.native(workspace)).toBe(data);
      if (owner === "agent") agentDirectories = [data];
      else database.updateRoom("other", { workspace: data });
      await manager.scan();
      expect(existsSync(worktree.path)).toBe(false);
      expect(existsSync(data)).toBe(true);
    },
  );

  it.each([
    ["auto", false],
    ["auto", true],
    ["remove", false],
    ["remove", true],
    ["discard", false],
    ["discard", true],
  ] as const)(
    "protects a sibling checkout on managed %s (private %s)",
    async (action, privateDir) => {
      // 每种操作分别核对任务目录内及私有登记目录内的入口，解除依赖后再删。
      const sibling = path.join(root, "peer");
      await git(repo, "worktree", "add", "--detach", "-q", sibling);
      const peerGit = await git(sibling, "rev-parse", "--absolute-git-dir");
      await git(repo, "config", "extensions.worktreeConfig", "true");
      const set = (via: string) =>
        git(sibling, "config", "--worktree", "core.worktree", path.relative(peerGit, via));
      await set(sibling);
      database.createRoom({ id: "peer", workspace: sibling });
      if (action === "auto") database.updateRoom("peer", { archived: true });
      const { worktree } = await create();
      const own = await git(worktree.path, "rev-parse", "--absolute-git-dir");
      const entry = path.join(privateDir ? own : worktree.path, "entry");
      symlinkSync(sibling, entry, "junction");
      if (!privateDir) await git(worktree.path, "add", "entry");
      await change(worktree, "first.txt", privateDir ? "second change\n" : "first change\n");
      if (action !== "discard") await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", worktree.branch);
      const preview = () => manager.discardPreview(repo, worktree.path);
      const before = action === "discard" ? await preview() : undefined;
      const apply = (review?: WorktreeDiscardPreview) =>
        review
          ? manager.discard(repo, {
              path: worktree.path,
              expectedCommit: head,
              confirmation: review.confirmation,
              by: "Alice",
            })
          : manager.remove(repo, { path: worktree.path });
      expect((await manager.list(repo))[0]).toMatchObject(
        action === "discard" ? { discardable: true } : { removable: true },
      );
      await set(entry);
      expect(await git(sibling, "status", "--porcelain")).toBe("");
      const [status] = await manager.list(repo);
      if (action === "auto") await manager.scan();
      else await expect(apply(before)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(status).toMatchObject({ removable: false, discardable: false });
      await expect(
        action === "discard" ? preview() : manager.leftoversPreview(repo, worktree.path),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      for (const file of ["first.txt", ".git"])
        expect(existsSync(path.join(worktree.path, file))).toBe(true);
      expect(existsSync(path.join(own, "gitdir"))).toBe(true);
      expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
      expect(await git(sibling, "status", "--porcelain")).toBe("");
      await set(sibling);
      if (action === "auto") await manager.scan();
      else
        expect(await apply(before && (await preview()))).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
      expect(existsSync(worktree.path)).toBe(false);
      expect(await git(sibling, "status", "--porcelain")).toBe("");
    },
  );

  it.each(["auto", "remove", "discard"])(
    "keeps an entry through a branch parent on managed %s",
    async (kind) => {
      const { worktree } = await create();
      await change(worktree);
      if (kind !== "discard") await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", worktree.branch);
      const base = kind === "remove" ? "logs/refs/heads" : "refs/heads";
      const parent = path.dirname(path.join(worktree.commonDir, base, worktree.branch));
      const entry = parent + "/" + path.relative(parent, repo);
      await git(repo, "config", "core.worktree", entry);
      expect(await git(repo, "status", "--porcelain")).toBe("");
      if (kind === "auto") await manager.scan();
      else {
        const result =
          kind === "discard"
            ? await manager.discard(repo, {
                path: worktree.path,
                expectedCommit: head,
                confirmation: (await manager.discardPreview(repo, worktree.path)).confirmation,
                by: "Alice",
              })
            : await manager.remove(repo, { path: worktree.path });
        expect(result).toMatchObject({ removed: true, branchDeleted: false });
        expect(result.branchError).toContain(worktree.branch);
      }
      expect((await worktreeGit(repo, ["status", "--porcelain"])).code).toBe(0);
      expect(existsSync(worktree.path)).toBe(false);
      expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
    },
  );

  it("keeps the last registration parent only when another checkout no longer holds it", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    const head = await git(repo, "rev-parse", worktree.branch);
    const second = path.join(root, "second");
    await git(repo, "worktree", "add", "-q", "--detach", second);
    const parent = path.join(worktree.commonDir, "worktrees");
    await git(repo, "config", "core.worktree", "worktrees/../..");
    expect((await manager.list(repo))[0]?.removable).toBe(true);
    const review = await manager.manualPreview(repo, second);
    expect(
      await manager.removeManual(repo, {
        path: second,
        confirmation: review.confirmation,
        roomId: worktree.roomId,
        by: "Alice",
      }),
    ).toMatchObject({ removed: true });
    expect(await git(repo, "status", "--porcelain")).toBe("");
    const [last] = await manager.list(repo);
    await manager.scan();
    expect((await worktreeGit(repo, ["status", "--porcelain"])).code).toBe(0);
    expect(last?.removable).toBe(false);
    expect(existsSync(parent)).toBe(true);
    expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    await git(repo, "config", "--unset", "core.worktree");
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
    expect(await git(repo, "status", "--porcelain")).toBe("");
  });

  it.each(["new alias", "same alias", "unchanged"])(
    "binds discard to the original primary route (%s)",
    async (kind) => {
      const { worktree } = await create();
      await change(worktree);
      const first = path.join(root, "first");
      const second = path.join(root, "second");
      symlinkSync(repo, first, "junction");
      symlinkSync(repo, second, "junction");
      await git(repo, "config", "core.worktree", first);
      const review = () => manager.discardPreview(repo, worktree.path);
      const before = await review();
      if (kind === "new alias") await git(repo, "config", "core.worktree", second);
      if (kind === "same alias") {
        rmSync(first);
        symlinkSync(second, first, "junction");
      }
      expect(await git(repo, "rev-parse", "--show-toplevel")).toBe(repo);
      const after = await review();
      const discard = (confirmation: string) =>
        manager.discard(repo, {
          path: worktree.path,
          expectedCommit: before.headCommit,
          confirmation,
          by: "Alice",
        });
      if (kind === "unchanged") expect(after.confirmation).toBe(before.confirmation);
      else {
        await expect(discard(before.confirmation)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(after.confirmation).not.toBe(before.confirmation);
        expect(await git(repo, "rev-parse", worktree.branch)).toBe(before.headCommit);
        expect(existsSync(path.join(worktree.path, ".git"))).toBe(true);
      }
      expect(await discard(after.confirmation)).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(await git(repo, "rev-parse", "--show-toplevel")).toBe(repo);
    },
  );

  it.each(["checkout", "gitdir", "archived room"])(
    "preserves the primary checkout entry during automatic cleanup and recovers after moving it (%s)",
    async (kind) => {
      const { worktree } = await create();
      const outside = path.join(root, "outside");
      const primary = path.join(outside, "data");
      mkdirSync(primary, { recursive: true });
      symlinkSync(outside, path.join(worktree.path, "exit"), "junction");
      await git(worktree.path, "add", "exit");
      await git(worktree.path, "commit", "-qm", "track primary entry");
      await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", worktree.branch);
      const own = await git(worktree.path, "rev-parse", "--absolute-git-dir");
      await git(repo, "config", "extensions.worktreeConfig", "true");
      const set = (value: string) => git(repo, "config", "--worktree", "core.worktree", value);
      await set(primary);
      expect((await manager.list(repo))[0]?.removable).toBe(true);
      if (kind !== "checkout") symlinkSync(outside, path.join(own, "exit"), "junction");
      const entry = path.join(kind === "checkout" ? worktree.path : own, "exit/data");
      if (kind === "archived room") {
        database.createRoom({ id: "other", workspace: entry });
        database.updateRoom("other", { archived: true });
      } else await set(path.relative(worktree.commonDir, entry));
      const [row] = await manager.list(repo);
      await manager.scan();
      for (const file of ["first.txt", ".git", "exit"])
        expect(existsSync(path.join(worktree.path, file))).toBe(true);
      expect(existsSync(path.join(own, "gitdir"))).toBe(true);
      expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
      expect(realpathSync.native(entry)).toBe(primary);
      if (kind === "archived room") database.updateRoom("other", { workspace: primary });
      else {
        expect(row?.removable).toBe(false);
        await set(primary);
      }
      expect((await manager.list(repo))[0]?.removable).toBe(true);
      await manager.scan();
      expect(existsSync(worktree.path)).toBe(false);
      expect(await git(repo, "rev-parse", "--show-toplevel")).toBe(primary);
    },
  );

  it.each(["remove", "discard"])(
    "preserves the primary checkout entry on managed %s",
    async (kind) => {
      const { worktree } = await create();
      const entry = path.join(worktree.path, "entry");
      symlinkSync(repo, entry, "junction");
      await git(worktree.path, "add", "entry");
      await git(worktree.path, "commit", "-qm", "primary entry");
      if (kind === "remove") await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", worktree.branch);
      const preview =
        kind === "discard" ? await manager.discardPreview(repo, worktree.path) : undefined;
      const remove = (review?: WorktreeDiscardPreview) =>
        review
          ? manager.discard(repo, {
              path: worktree.path,
              expectedCommit: review.headCommit,
              confirmation: review.confirmation,
              by: "Alice",
            })
          : manager.remove(repo, { path: worktree.path });
      await git(repo, "config", "core.worktree", entry);
      await expect(remove(preview)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      await expect(
        kind === "discard"
          ? manager.discardPreview(repo, worktree.path)
          : manager.leftoversPreview(repo, worktree.path),
      ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      expect(realpathSync.native(entry)).toBe(repo);
      expect(await git(repo, "rev-parse", worktree.branch)).toBe(head);
      await git(repo, "config", "--unset", "core.worktree");
      expect(
        await remove(preview && (await manager.discardPreview(repo, worktree.path))),
      ).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
    },
  );

  it("rejects a registered leaf symlink hidden by .. during automatic cleanup", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    const own = await git(worktree.path, "rev-parse", "--absolute-git-dir");
    const back = path.join(own, "gitdir");
    const original = readFileSync(back, "utf8");
    const via = path.join(path.dirname(worktree.path), "via");
    const other = path.join(root, "other");
    mkdirSync(path.join(other, "inner"), { recursive: true });
    symlinkSync(path.join(other, "inner"), via, "junction");
    symlinkSync(worktree.path, path.join(other, path.basename(worktree.path)), "junction");
    const registered = via + "/../" + path.basename(worktree.path);
    expect(path.resolve(registered)).toBe(worktree.path);
    expect(realpathSync.native(registered)).toBe(worktree.path);
    writeFileSync(back, registered + "/.git\n");
    await manager.scan();
    expect(readFileSync(path.join(worktree.path, "first.txt"), "utf8")).toBe("changed\n");
    expect(existsSync(path.join(worktree.path, ".git"))).toBe(true);
    expect(readFileSync(back, "utf8")).toBe(registered + "/.git\n");
    expect(await git(repo, "rev-parse", worktree.branch)).toBe(
      await git(repo, "rev-parse", "HEAD"),
    );
    writeFileSync(back, original);
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("rechecks queued automatic cleanup when another room starts using the checkout", async () => {
    manager.setAutoCleanup("general", false);
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    await manager.scan();
    const [batch] = manager.roomBatches("general");
    manager.setAutoCleanup("general", true);
    expect(manager.cleanupBatch(batch!.id)?.state).toBe("queued");
    database.createRoom({ id: "second", workspace: worktree.path });
    await manager.scan();
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(true);
    expect(manager.allRecords()[0]?.phase).toBe("ready");
    database.updateRoom("second", { workspace: null });
    await manager.scan();
    expect(existsSync(worktree.path)).toBe(false);
  });

  describe("cleanup rechecks", () => {
    const merged = async () => {
      const { worktree } = await create();
      await change(worktree);
      await git(repo, "merge", "--ff-only", worktree.branch);
      return worktree;
    };

    // 扫描、写锁内检查之后，在最后一次目录身份复核时插入变化。
    function duringIdentityCheck(changeState: () => void | Promise<void>, call = 2) {
      const internals = manager as unknown as {
        identity: (record: ManagedWorktree, listed?: unknown[]) => Promise<unknown>;
      };
      const original = internals.identity.bind(manager);
      let checks = 0;
      vi.spyOn(internals, "identity").mockImplementation(async (...args) => {
        const result = await original(...args);
        if (!args[1] && ++checks === call) await changeState();
        return result;
      });
    }

    it("checks actual room workspace paths on case-sensitive and insensitive volumes", async () => {
      const w = await merged();
      const alias = w.path.replace("example repo-wt", "EXAMPLE REPO-WT");
      if (!existsSync(alias)) mkdirSync(alias, { recursive: true });
      const sameDirectory = statSync(w.path).ino === statSync(alias).ino;
      const nested = path.join(alias, "nested");
      mkdirSync(nested);
      database.createRoom({ id: "other", workspace: nested });
      database.updateRoom("other", { archived: true });
      await manager.scan();
      expect(existsSync(nested)).toBe(true);
      expect(existsSync(w.path)).toBe(sameDirectory);
      if (!sameDirectory) return;
      database.updateRoom("other", { workspace: repo });
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
    });

    it.each([true, false])(
      "rejects an old batch after room deletion and recreation (transfer %s)",
      async (transfer) => {
        database.createRoom({ id: "source", workspace: repo });
        const owner = database.upsertParticipant({
          roomId: "source",
          username: "worker",
          type: "agent",
        });
        const { worktree } = await manager.create(repo, owner, "Alice", [], { slug: "moved" });
        await change(worktree);
        await git(repo, "merge", "--ff-only", worktree.branch);
        manager.setAutoCleanup("general", false);
        manager.setAutoCleanup("source", false);
        await manager.scan();
        const [batch] = manager.roomBatches("source");
        manager.setAutoCleanup("source", true);
        duringIdentityCheck(() => {
          manager.releaseRoom("source", new Map([[worktree.id, transfer ? "general" : undefined]]));
          database.deleteRoomRecords("source");
          database.createRoom({ id: "source", workspace: repo });
        });
        await manager.scan();
        expect(existsSync(worktree.path)).toBe(true);
        expect(manager.cleanupBatch(batch!.id)).toBeUndefined();
        expect(manager.allRecords().map((w) => w.roomId)).toEqual(transfer ? ["general"] : []);
        await manager.scan();
        expect(existsSync(worktree.path)).toBe(true);
        expect(manager.roomBatches("general")).toHaveLength(transfer ? 1 : 0);
      },
    );

    it.each(["focus", "reuse"])(
      "does not restore the old room when %s finishes after a transfer",
      async (action) => {
        const w = await merged();
        database.createRoom({ id: "other", workspace: repo });
        manager.setAutoCleanup("other", false);
        duringIdentityCheck(() => {
          manager.releaseRoom("general", new Map([[w.id, "other"]]));
        }, 1);
        await expect(
          action === "focus"
            ? manager.runtimeWorkspace(repo, agent, "Alice", randomUUID())
            : create(),
        ).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
        expect(manager.allRecords()[0]?.roomId).toBe("other");
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
      },
    );

    it.skipIf(process.platform === "win32")(
      "keeps the branch and transferred registration if removal is already in flight",
      async () => {
        const w = await merged();
        database.createRoom({ id: "other", workspace: repo });
        manager.setAutoCleanup("other", false);
        const slowGit = installSlowGit(1);
        slowGit.slow("worktree remove");
        const scanning = manager.scan();
        try {
          await vi.waitFor(() => expect(slowGit.started()).toBe(true), { timeout: 5000 });
          manager.releaseRoom("general", new Map([[w.id, "other"]]));
        } finally {
          await scanning;
        }
        expect(existsSync(w.path)).toBe(false);
        expect(await git(repo, "branch", "--list", w.branch)).toContain(w.branch);
        expect(manager.allRecords()[0]?.roomId).toBe("other");
      },
      10000,
    );

    it("rechecks the merge when the target branch moves during identity verification", async () => {
      const w = await merged();
      duringIdentityCheck(async () => {
        await git(repo, "update-ref", "refs/heads/main", w.baseCommit);
      });
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect((await manager.status(w)).merged).toBe(false);
    });

    function interrupt(
      w: ManagedWorktree,
      headCommit: string,
      deleteBranch: boolean,
      batchId?: string | null,
      missing: string[] = [],
    ) {
      const pendingRemoval = {
        roomId: w.roomId,
        branch: w.branch,
        headCommit,
        deleteBranch,
        batchId,
        missing: missingKey(w.path, missing),
      };
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
        .run(JSON.stringify({ ...w, phase: "removing", pendingRemoval }), w.id);
    }

    it.each(["keep", "delete", "keep partial", "delete partial"])(
      "does not resume removal on a recreated checkout at the same path and commit (%s)",
      async (mode) => {
        const w = await merged();
        const head = await git(w.path, "rev-parse", "HEAD");
        const removeBranch = mode.startsWith("delete");
        interrupt(w, head, removeBranch);
        await git(repo, "worktree", "remove", w.path);
        if (removeBranch) {
          await git(repo, "branch", "-d", w.branch);
          await git(repo, "branch", w.branch, head);
        }
        await git(repo, "worktree", "add", w.path, w.branch);
        const file = path.join(w.path, "first.txt");
        if (mode.endsWith("partial")) rmSync(file);
        manager = new WorktreeManager({ database, activeInvocations: () => [] });
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        expect(existsSync(file)).toBe(!mode.endsWith("partial"));
        expect(await git(repo, "rev-parse", w.branch)).toBe(head);
        expect(await manager.status(manager.allRecords()[0]!)).toMatchObject({
          removable: false,
          error: expect.stringContaining("工作树标记"),
        });
      },
    );

    it.each(["bad", "", "ref: refs/heads/missing\n"])(
      "does not release a registration on a broken branch ref %j",
      async (contents) => {
        const w = await merged();
        interrupt(w, await git(w.path, "rev-parse", "HEAD"), true);
        await git(repo, "worktree", "remove", w.path);
        writeFileSync(path.join(w.commonDir, "refs/heads", w.branch), contents);
        await manager.scan();
        expect(manager.allRecords()[0]?.id).toBe(w.id);
        expect((await manager.status(w)).missing).not.toBe(true);
        expect(manager.confirmedRemoval(agent, w.invocationIds)).toBeUndefined();
      },
    );

    it.each([3, 4, "spawn"])(
      "retries automatic cleanup after git status fails on check %s",
      async (failAt) => {
        const w = await merged();
        const internals = manager as unknown as {
          changes: (dir: string, ...args: unknown[]) => Promise<unknown>;
        };
        const original = internals.changes.bind(manager);
        let calls = 0;
        vi.spyOn(internals, "changes").mockImplementation((dir, ...args) => {
          calls++;
          if (failAt === "spawn" && calls === 4)
            return Promise.reject(Object.assign(new Error("spawn git EAGAIN"), { code: "EAGAIN" }));
          return original(calls === failAt ? root : dir, ...args);
        });
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        expect(existsSync(path.join(w.commonDir, "refs/heads/main.lock"))).toBe(false);
        await manager.scan();
        expect(existsSync(w.path)).toBe(false);
      },
    );

    it.each([".env", "resume.env", "note.txt", "second.txt", "output/early/data.txt"])(
      "keeps changes made during the final screenshot traversal (%s)",
      async (name) => {
        const w = await merged();
        writeFileSync(path.join(w.commonDir, "info", "exclude"), "output/\n*.env\n");
        for (const dir of ["early", "late"]) {
          mkdirSync(path.join(w.path, "output", dir), { recursive: true });
          writeFileSync(path.join(w.path, "output", dir, "a.png"), "sample");
        }
        if (name !== ".env") {
          rmSync(path.join(w.path, "first.txt"));
          interrupt(w, await git(w.path, "rev-parse", "HEAD"), true, undefined, ["first.txt"]);
        }
        const file = path.join(w.path, name);
        let walks = 0;
        const original = userFsPromises.readdir;
        const spy = vi.spyOn(userFsPromises, "readdir").mockImplementation((async (
          dir,
          options,
        ) => {
          const entries = await Reflect.apply(original, userFsPromises, [dir, options]);
          if (path.basename(String(dir)) === "late" && ++walks === 4) writeFileSync(file, "keep");
          return entries;
        }) as typeof original);
        try {
          await manager.scan();
        } finally {
          spy.mockRestore();
        }
        expect(walks).toBeGreaterThanOrEqual(4);
        expect(readFileSync(file, "utf8")).toBe("keep");
        expect(manager.allRecords()[0]?.id).toBe(w.id);
      },
    );

    it.each(["legacy", "missing", "mismatch", "legacy ready"])(
      "never installs a checkout marker during cleanup (%s)",
      async (mode) => {
        const w = await merged();
        const gitDir = await git(w.path, "rev-parse", "--absolute-git-dir");
        const marker = path.join(gitDir, "superhive-id");
        expect(readFileSync(marker, "utf8")).toBe(w.id);
        if (mode === "mismatch") writeFileSync(marker, randomUUID());
        else rmSync(marker);
        if (mode.startsWith("legacy")) delete w.checkoutMarked;
        if (mode === "legacy ready") {
          database
            .connection()
            .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
            .run(JSON.stringify(w), w.id);
        } else interrupt(w, await git(w.path, "rev-parse", "HEAD"), true);
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        expect(manager.allRecords()).toHaveLength(1);
        expect(existsSync(marker)).toBe(mode === "mismatch");
      },
    );

    async function legacyRegistration(w: ManagedWorktree) {
      const gitDir = await git(w.path, "rev-parse", "--absolute-git-dir");
      rmSync(path.join(gitDir, "superhive-id"));
      delete w.checkoutMarked;
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
        .run(JSON.stringify(w), w.id);
    }

    it.each(["automatic", "available", "queued", "approved", "running", "reuse"])(
      "never adopts a replacement checkout on upgrade (%s)",
      async (mode) => {
        const w = await merged();
        manager.setAutoCleanup("general", false);
        if (mode !== "automatic") await manager.scan();
        const [batch] = manager.roomBatches("general");
        if (mode === "approved") manager.requestCleanup(batch!.id, "Alice");
        else if (mode !== "available") manager.setAutoCleanup("general", true);
        if (mode === "running")
          database
            .connection()
            .prepare("UPDATE managed_worktree_cleanup SET record = ? WHERE id = ?")
            .run(JSON.stringify({ ...batch, state: "running", automatic: true }), batch!.id);
        await legacyRegistration(w);
        await git(repo, "worktree", "remove", w.path);
        await git(repo, "worktree", "add", w.path, w.branch);
        const dir = await git(w.path, "rev-parse", "--absolute-git-dir");
        const notify = vi.fn();
        manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
        if (mode === "reuse") expect((await create()).reused).toBe(true);
        if (mode === "available") {
          expect(manager.roomCleanupNotice("general").cleanupBatch).toBeNull();
          expect(manager.requestCleanup(batch!.id, "Alice")).toBe(false);
          manager.setAutoCleanup("general", true);
        }
        await manager.scan();
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        expect(existsSync(path.join(dir, "superhive-id"))).toBe(false);
        expect(manager.allRecords()[0]?.checkoutMarked).toBeUndefined();
        expect(await git(repo, "rev-parse", w.branch)).toBe(await git(repo, "rev-parse", "main"));
        expect(manager.roomBatches("general")).toEqual([]);
        expect(
          notify.mock.calls.some(([b]) => b.results?.some((r: { removed: boolean }) => r.removed)),
        ).toBe(false);
      },
    );

    it("cleans only the marked member of a mixed queued batch", async () => {
      const w = await merged();
      const { worktree: second } = await manager.create(repo, agent, "Alice", [], {
        slug: "mixed",
      });
      await change(second, "second.txt");
      await git(repo, "merge", "--ff-only", second.branch);
      manager.setAutoCleanup("general", false);
      await manager.scan();
      const [batch] = manager.roomBatches("general");
      manager.setAutoCleanup("general", true);
      await legacyRegistration(w);
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect(existsSync(second.path)).toBe(false);
      expect(manager.cleanupBatch(batch!.id)?.results).toMatchObject([
        { path: w.path, removed: false },
        { path: second.path, removed: true },
      ]);
    });

    it.each(["cleanup", "discard"])(
      "requires a current owner selection for legacy %s",
      async (action) => {
        const { worktree: w } = await create();
        await change(w);
        if (action === "cleanup") await git(repo, "merge", "--ff-only", w.branch);
        await legacyRegistration(w);
        const first = await manager.status(w);
        const preview = await manager.discardPreview(repo, w.path);
        const remove = (legacyCheckout?: string, confirmation = preview.confirmation) => {
          const selection = {
            path: w.path,
            expected: w,
            expectedCommit: first.headCommit!,
            ...(legacyCheckout ? { legacyCheckout } : {}),
          };
          return action === "cleanup"
            ? manager.remove(repo, selection)
            : manager.discard(repo, { ...selection, confirmation, by: "Alice" });
        };
        await expect(remove()).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        expect(first.legacyCheckout).toBeTruthy();
        await git(repo, "worktree", "remove", w.path);
        await git(repo, "worktree", "add", w.path, w.branch);
        await expect(remove(first.legacyCheckout)).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        const current = await manager.status(w);
        expect(current.legacyCheckout).not.toBe(first.legacyCheckout);
        // 重建后，重新选择只更新了目录身份，不能沿用上一次丢弃预览（#5711）。
        if (action === "discard") {
          await expect(remove(current.legacyCheckout)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          expect(existsSync(w.path)).toBe(true);
          expect(await git(repo, "rev-parse", w.branch)).toBe(first.headCommit);
          const fresh = await manager.discardPreview(repo, w.path);
          expect(fresh.confirmation).not.toBe(preview.confirmation);
          await expect(remove(first.legacyCheckout, fresh.confirmation)).rejects.toMatchObject({
            code: "WORKTREE_UNSAFE",
          });
          await expect(remove(current.legacyCheckout, fresh.confirmation)).resolves.toMatchObject({
            removed: true,
          });
        } else {
          await expect(remove(current.legacyCheckout)).resolves.toMatchObject({ removed: true });
        }
        expect(existsSync(w.path)).toBe(false);
      },
    );

    it
      .skipIf(process.platform === "win32")
      .each(
        ["cleanup", "discard"].flatMap((action) =>
          ["rename", "rename with NBSP", "new checkout", "new registration"].map(
            (replacement) => [action, replacement] as const,
          ),
        ),
      )("requires a new legacy selection for %s after %s (#5727)", async (action, replacement) => {
      const { worktree: w } = await create();
      await change(w);
      if (action === "cleanup") await git(repo, "merge", "--ff-only", w.branch);
      await legacyRegistration(w);
      const own = await git(w.path, "rev-parse", "--absolute-git-dir");
      const relay = path.join(root, "relay");
      const prepared = path.join(root, "prepared");
      const checkout = replacement === "new checkout";
      const directory = checkout ? w.path : own;
      const pointer = checkout ? ".git" : "gitdir";
      // 先建好硬链接再选目录，让两个指针文件的身份和 ctime 始终不变。
      if (replacement.startsWith("rename")) {
        symlinkSync(own, relay, "dir");
        writeFileSync(path.join(w.path, ".git"), `gitdir: ${relay}\n`);
      } else {
        mkdirSync(prepared);
        linkSync(path.join(directory, pointer), path.join(prepared, pointer));
      }
      const first = await manager.status(w);
      expect(first.legacyCheckout).toBeTruthy();
      let current = own;
      if (replacement.startsWith("rename")) {
        current += replacement === "rename" ? "-renamed" : "\u00a0";
        renameSync(own, current);
        symlinkSync(current, prepared, "dir");
        renameSync(prepared, relay);
      } else {
        const saved = path.join(root, "saved");
        renameSync(directory, saved);
        renameSync(prepared, directory);
        for (const name of readdirSync(saved))
          if (name !== pointer) renameSync(path.join(saved, name), path.join(directory, name));
      }
      const remove = async (legacyCheckout: string) => {
        const selection = {
          path: w.path,
          expected: w,
          expectedCommit: first.headCommit!,
          legacyCheckout,
        };
        if (action === "cleanup") return manager.remove(repo, selection);
        // 即使用最新的预览，也不能代替重新选择。
        const { confirmation } = await manager.discardPreview(repo, w.path);
        return manager.discard(repo, { ...selection, confirmation, by: "Alice" });
      };
      await expect(remove(first.legacyCheckout!)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(readFileSync(path.join(w.path, "first.txt"), "utf8")).toBe("changed\n");
      expect(existsSync(path.join(w.path, ".git"))).toBe(true);
      expect(existsSync(path.join(current, "gitdir"))).toBe(true);
      expect(await git(repo, "rev-parse", w.branch)).toBe(first.headCommit);
      const fresh = await manager.status(w);
      expect(fresh.legacyCheckout).toBeTruthy();
      expect(fresh.legacyCheckout).not.toBe(first.legacyCheckout);
      await expect(remove(fresh.legacyCheckout!)).resolves.toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(existsSync(w.path)).toBe(false);
      expect(existsSync(current)).toBe(false);
    });

    it("keeps a failed legacy cleanup manual and lets the owner retry it", async () => {
      const w = await merged();
      await legacyRegistration(w);
      const { headCommit, legacyCheckout } = await manager.status(w);
      interrupt(w, headCommit!, false, null);
      database
        .connection()
        .prepare(
          "UPDATE managed_worktrees SET record=json_set(record, '$.pendingRemoval.legacyCheckout', ?) WHERE id=?",
        )
        .run(legacyCheckout, w.id);
      manager = new WorktreeManager({ database, activeInvocations: () => [] });
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      const [current] = manager.allRecords();
      await expect(
        manager.remove(repo, {
          path: w.path,
          expected: current!,
          expectedCommit: headCommit!,
          legacyCheckout,
          deleteBranch: false,
        }),
      ).resolves.toMatchObject({ removed: true, branchDeleted: false });
    });

    /** git 已经开始删目录，删掉一个文件就被结束了（超时、Server 退出） */
    /** git 删掉一个文件以后停下。返回还原的函数 */
    function killedHalfWay(w: ManagedWorktree) {
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const bin = mkdtempSync(path.join(root, "bin-"));
      const file = path.join(w.path, "first.txt");
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\ncase "$*" in *" worktree remove "*) rm '${file}'; echo killed >&2; exit 1; esac\nexec '${real}' "$@"\n`,
      );
      chmodSync(path.join(bin, "git"), 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
      return () => vi.unstubAllEnvs();
    }

    it.each([
      ["marked", "before Git starts"],
      ["legacy", "before Git starts"],
      ["marked", "half way"],
    ])("requires owner confirmation again after a failed discard (%s, %s)", async (mode, when) => {
      const { worktree: w } = await create();
      await change(w);
      const killed = when === "half way" ? killedHalfWay(w) : undefined;
      if (mode === "legacy") await legacyRegistration(w);
      const discard = async ({ headCommit, confirmation }: WorktreeDiscardPreview) => {
        const [status] = await manager.list(repo, { fresh: true });
        return manager.discard(repo, {
          path: w.path,
          by: "Alice",
          expected: status!.worktree,
          expectedCommit: headCommit,
          confirmation,
          legacyCheckout: status!.legacyCheckout,
        });
      };
      const internals = manager as unknown as { save: (record: ManagedWorktree) => void };
      const save = internals.save.bind(manager);
      const file = path.join(w.path, "late.txt");
      const spy = vi.spyOn(internals, "save").mockImplementation((record) => {
        save(record);
        if (record.phase === "removing" && !killed) writeFileSync(file, "keep");
      });
      const original = await manager.discardPreview(repo, w.path);
      await expect(discard(original)).rejects.toMatchObject(
        killed
          ? { message: expect.stringContaining("killed") }
          : { code: "WORKTREE_UNSAFE", message: expect.stringContaining(file) },
      );
      spy.mockRestore();
      manager = new WorktreeManager({ database, activeInvocations: () => active });
      expect((await manager.list(repo))[0]?.discardable).toBe(false);
      if (killed) {
        killed();
        await git(w.path, "checkout", "--", ".");
      } else {
        expect(readFileSync(file, "utf8")).toBe("keep");
        rmSync(file);
      }
      await change(w, "late-commit.txt");
      await manager.scan();
      // git 还没动手就停下的，目录是好的；删到一半的要房主重新确认
      const [stopped] = manager.allRecords();
      expect(stopped).toMatchObject(
        killed ? { phase: "error", discardFailed: true } : { phase: "ready" },
      );
      expect(manager.allRecords()[0]?.pendingRemoval).toBeUndefined();
      expect((await manager.list(repo, { fresh: true }))[0]?.discardable).toBe(true);
      await expect(discard(original)).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      const next = await manager.discardPreview(repo, w.path);
      active = ["task"];
      await expect(discard(next)).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
      active = [];
      expect(existsSync(w.path)).toBe(true);
      await expect(discard(next)).resolves.toMatchObject({ removed: true });
    });

    it("never offers a discard retry for an unexplained error or an interrupted cleanup", async () => {
      const { worktree: w } = await create();
      await change(w);
      const head = await git(w.path, "rev-parse", "HEAD");
      const failed = { ...w, phase: "error" as const };
      for (const record of [
        failed,
        {
          ...failed,
          pendingRemoval: {
            roomId: w.roomId,
            branch: w.branch,
            headCommit: head,
            deleteBranch: true,
          },
        },
      ]) {
        expect((await manager.status(record)).discardable).toBe(false);
      }
    });

    it("reports a replaced batch member once and never resumes the refused removal", async () => {
      const w = await merged();
      manager.setAutoCleanup("general", false);
      await manager.scan();
      const [batch] = manager.roomBatches("general");
      manager.setAutoCleanup("general", true);
      interrupt(w, batch!.items[0]!.headCommit, true, batch!.id);
      const dir = await git(w.path, "rev-parse", "--absolute-git-dir");
      const marker = path.join(dir, "superhive-id");
      rmSync(marker);
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      await manager.scan();
      expect(manager.cleanupBatch(batch!.id)).toMatchObject({
        state: "completed",
        results: [{ path: w.path, removed: false }],
      });
      writeFileSync(marker, w.id);
      await manager.scan();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(existsSync(w.path)).toBe(true);
      expect(manager.allRecords()[0]?.pendingRemoval).toBeUndefined();
    });

    it.each(["restore", "recreated file", "late edit"])(
      "recovers only missing tracked paths without overwriting edits (%s)",
      async (mode) => {
        const { worktree: w } = await create();
        const name = "-file with spaces.txt";
        await change(w, "./" + name);
        await git(repo, "merge", "--ff-only", w.branch);
        const missing = path.join(w.path, name);
        rmSync(missing);
        interrupt(w, await git(w.path, "rev-parse", "HEAD"), false, undefined, [name]);
        const internals = manager as unknown as {
          changes: (...args: unknown[]) => Promise<unknown>;
        };
        const original = internals.changes.bind(manager);
        let calls = 0;
        vi.spyOn(internals, "changes").mockImplementation(async (...args) => {
          const result = await original(...args);
          calls++;
          if (calls === 4 && mode === "recreated file") writeFileSync(missing, "keep");
          if (calls === 5 && mode === "late edit")
            writeFileSync(path.join(w.path, "second.txt"), "keep");
          return result;
        });
        await manager.scan();
        if (mode === "restore") expect(existsSync(w.path)).toBe(false);
        else
          expect(
            readFileSync(mode === "late edit" ? path.join(w.path, "second.txt") : missing, "utf8"),
          ).toBe("keep");
        expect(await git(repo, "branch", "--list", w.branch)).toContain(w.branch);
      },
    );

    it.each(["automatic", "upstream", "manual", "resume", "keep"])(
      "stops %s cleanup if the target moves during the final status read",
      async (kind) => {
        const w = await merged();
        const head = await git(w.path, "rev-parse", "HEAD");
        if (kind === "upstream") {
          await git(repo, "branch", "published", head);
          await git(w.path, "branch", "--set-upstream-to=published");
        }
        if (kind === "resume" || kind === "keep") interrupt(w, head, kind !== "keep");
        const internals = manager as unknown as {
          changes: (...args: unknown[]) => Promise<unknown>;
        };
        const original = internals.changes.bind(manager);
        let checks = 0;
        vi.spyOn(internals, "changes").mockImplementation(async (...args) => {
          const status = await original(...args);
          if (++checks === (kind === "manual" ? 2 : 3))
            await git(repo, "reset", "--keep", w.baseCommit);
          return status;
        });
        if (kind === "manual") {
          await expect(
            manager.remove(repo, { path: w.path, expectedCommit: head }),
          ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
        } else await manager.scan();
        expect(await git(repo, "rev-parse", "main")).toBe(w.baseCommit);
        expect(await git(repo, "status", "--porcelain")).toBe("");
        expect(existsSync(w.path)).toBe(true);
        expect(await git(repo, "rev-parse", w.branch)).toBe(head);
        expect(manager.allRecords()[0]?.id).toBe(w.id);
        expect((await manager.status(w)).merged).toBe(false);
        await git(repo, "merge", "--ff-only", w.branch);
        await manager.scan();
        expect(existsSync(w.path)).toBe(false);
        expect(Boolean(await git(repo, "branch", "--list", w.branch))).toBe(kind === "keep");
      },
    );

    it("holds the target ref transaction during the last file check and releases it on failure", async () => {
      const w = await merged();
      const head = await git(repo, "rev-parse", "main");
      const file = path.join(w.path, ".env");
      writeFileSync(path.join(w.commonDir, "info", "exclude"), ".env\n");
      const internals = manager as unknown as {
        changes: (...args: unknown[]) => Promise<unknown>;
      };
      const original = internals.changes.bind(manager);
      let checks = 0;
      let refUpdate: number | undefined;
      vi.spyOn(internals, "changes").mockImplementation(async (...args) => {
        if (++checks === 4) {
          refUpdate = (
            await worktreeGit(repo, [
              "-c",
              "core.filesRefLockTimeout=0",
              "update-ref",
              "refs/heads/main",
              w.baseCommit,
              head,
            ])
          ).code;
          writeFileSync(file, "keep");
        }
        return original(...args);
      });
      await manager.scan();
      expect(checks).toBe(4);
      expect(refUpdate).not.toBe(0);
      expect(await git(repo, "rev-parse", "main")).toBe(head);
      expect(readFileSync(file, "utf8")).toBe("keep");
      await git(repo, "update-ref", "refs/heads/main", w.baseCommit, head);
      await git(repo, "update-ref", "refs/heads/main", head, w.baseCommit);
      rmSync(file);
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
      await git(repo, "update-ref", "refs/heads/main", w.baseCommit, head);
    });

    it("does not steal a busy target ref transaction and retries after it is released", async () => {
      const w = await merged();
      const lock = path.join(w.commonDir, "refs/heads/main.lock");
      writeFileSync(lock, "owned by concurrent writer", { flag: "wx" });
      await manager.scan();
      expect(readFileSync(lock, "utf8")).toBe("owned by concurrent writer");
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      expect(existsSync(w.path)).toBe(true);
      rmSync(lock);
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
    });

    async function interruptedBatch(multiple: boolean, omitBatchId = false) {
      const w = await merged();
      if (multiple) {
        const { worktree: second } = await manager.create(repo, agent, "Alice", [], {
          slug: "two",
        });
        await change(second, "second.txt");
        await git(repo, "merge", "--ff-only", second.branch);
      }
      manager.setAutoCleanup("general", false);
      await manager.scan();
      const [batch] = manager.roomBatches("general");
      manager.setAutoCleanup("general", true);
      const running = { ...batch!, automatic: true, state: "running", results: [] };
      database
        .connection()
        .prepare("UPDATE managed_worktree_cleanup SET record = ? WHERE id = ?")
        .run(JSON.stringify(running), running.id);
      interrupt(w, running.items[0]!.headCommit, true, omitBatchId ? undefined : running.id);
      return { w, running };
    }

    it.each([
      "checkout list",
      "branch commit",
      "git directory",
      "directory access",
      "target lock",
      "default branch",
    ])("keeps one completion when the second item briefly fails to read its %s", async (stage) => {
      const { running } = await interruptedBatch(true);
      const second = running.items[1]!;
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      const internals = manager as unknown as {
        remove: (repo: string, input: { path: string }) => Promise<unknown>;
        identity: (record: ManagedWorktree, ...args: unknown[]) => Promise<unknown>;
        status: (record: ManagedWorktree, ...args: unknown[]) => Promise<unknown>;
      };
      const failure = {
        "checkout list": new HiveError("WORKTREE_GIT_FAILED", "git worktree list failed"),
        "branch commit": new HiveError("WORKTREE_GIT_FAILED", "git rev-parse failed"),
        "git directory": new WorktreeIdentityError(
          serverText("error.worktree.notCheckout", { path: second.path }),
        ),
        "directory access": Object.assign(new Error("EACCES"), { code: "EACCES" }),
      }[stage];
      const lock = path.join(repo, ".git/refs/heads/main.lock");
      const main = path.join(repo, ".git/refs/heads/main");
      const remove = internals.remove.bind(manager);
      const identity = internals.identity.bind(manager);
      let removing = false;
      let failed = false;
      vi.spyOn(internals, "identity").mockImplementation((record, ...args) => {
        if (removing && failure && !failed && record.path === second.path) {
          failed = true;
          return Promise.reject(failure);
        }
        return identity(record, ...args);
      });
      vi.spyOn(internals, "remove").mockImplementation(async (from, input) => {
        removing = input.path === second.path;
        const locking = removing && !failure && !failed;
        if (locking) {
          failed = true;
          if (stage === "target lock") writeFileSync(lock, "");
          else renameSync(main, `${main}-hidden`);
        }
        try {
          return await remove(from, input);
        } finally {
          removing = false;
          if (locking && stage === "target lock") rmSync(lock);
          else if (locking) renameSync(`${main}-hidden`, main);
        }
      });
      await manager.scan();
      expect(failed).toBe(true);
      expect(existsSync(second.path)).toBe(true);
      expect(notify).not.toHaveBeenCalled();
      await manager.scan();
      await manager.scan();
      expect(existsSync(second.path)).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      const { results } = manager.cleanupBatch(running.id)!;
      expect(results).toHaveLength(2);
      expect(results!.every((item) => item.removed)).toBe(true);
    });

    it("reports the finished item after a few scans when the other one stays unreadable", async () => {
      const { w, running } = await interruptedBatch(true);
      const second = running.items[1]!;
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      const internals = manager as unknown as {
        identity: (record: ManagedWorktree, ...args: unknown[]) => Promise<unknown>;
      };
      const identity = internals.identity.bind(manager);
      vi.spyOn(internals, "identity").mockImplementation((record, ...args) =>
        record.path === second.path
          ? Promise.reject(new HiveError("WORKTREE_GIT_FAILED", "still broken"))
          : identity(record, ...args),
      );
      for (let scan = 0; scan < 6; scan++) await manager.scan();
      expect(existsSync(w.path)).toBe(false);
      expect(existsSync(second.path)).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]![0]).toMatchObject({
        state: "completed",
        results: expect.arrayContaining([
          expect.objectContaining({ path: w.path, removed: true }),
          expect.objectContaining({ path: second.path, removed: false }),
        ]),
      });
      // 剩下的留在原批次静默重试
      expect(manager.cleanupBatch(running.id)).toMatchObject({
        state: "running",
        items: [{ path: second.path }],
        results: [],
      });
    });

    /** 两个都已合入、开着自动清理的任务目录。 */
    async function mergedPair() {
      const first = await merged();
      const { worktree: second } = await manager.create(repo, agent, "Alice", [randomUUID()], {
        slug: "two",
      });
      await change(second, "second.txt");
      await git(repo, "merge", "--ff-only", second.branch);
      const notify = vi.fn();
      const restart = () => {
        manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
        return manager;
      };
      restart();
      const reports = () =>
        notify.mock.calls.map(([batch]) => ({
          state: batch.state,
          results: Object.fromEntries(
            (batch.results ?? []).map((item: { path: string; removed: boolean }) => [
              item.path,
              item.removed,
            ]),
          ),
        }));
      const lock = path.join(first.commonDir, "refs/heads/main.lock");
      return { first, second, restart, reports, lock };
    }

    // 要连扫好几轮真实仓库，机器忙时超过默认 5 秒
    it(
      "reports a leftover main lock once, retries quietly across restarts and reports the cleanup",
      {
        timeout: 20_000,
      },
      async () => {
        const { first, second, restart, reports, lock } = await mergedPair();
        writeFileSync(lock, "");
        for (let scan = 0; scan < 4; scan++) await manager.scan();
        restart();
        for (let scan = 0; scan < 3; scan++) await manager.scan();
        expect(existsSync(first.path)).toBe(true);
        expect(existsSync(second.path)).toBe(true);
        const retained = {
          state: "completed",
          results: { [first.path]: false, [second.path]: false },
        };
        expect(reports()).toEqual([retained]);
        const rows = database.connection().prepare("SELECT id FROM managed_worktree_cleanup").all();
        expect(rows).toHaveLength(2);
        rmSync(lock);
        await manager.scan();
        expect(reports()).toEqual([
          retained,
          { state: "completed", results: { [first.path]: true, [second.path]: true } },
        ]);
        await manager.scan();
        expect(reports()).toHaveLength(2);
        expect(manager.roomBatches("general")).toEqual([]);
      },
    );

    it("does not let a quietly retried item hold back the report of the other one", async () => {
      const { first, second, reports, lock } = await mergedPair();
      writeFileSync(lock, "");
      for (let scan = 0; scan < 3; scan++) await manager.scan();
      expect(reports()).toHaveLength(1);
      rmSync(lock);
      const internals = manager as unknown as {
        identity: (record: ManagedWorktree, ...args: unknown[]) => Promise<unknown>;
      };
      const identity = internals.identity.bind(manager);
      const spy = vi
        .spyOn(internals, "identity")
        .mockImplementation((record, ...args) =>
          record.path === first.path
            ? Promise.reject(new HiveError("WORKTREE_GIT_FAILED", "still broken"))
            : identity(record, ...args),
        );
      for (let scan = 0; scan < 4; scan++) await manager.scan();
      expect(existsSync(first.path)).toBe(true);
      expect(reports().slice(1)).toEqual([
        { state: "completed", results: { [second.path]: true } },
      ]);
      spy.mockRestore();
      await manager.scan();
      expect(reports().slice(2)).toEqual([{ state: "completed", results: { [first.path]: true } }]);
    });

    it("drops a quietly retried item when its branch gets new commits and starts over once merged", async () => {
      const w = await merged();
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      const lock = path.join(w.commonDir, "refs/heads/main.lock");
      writeFileSync(lock, "");
      for (let scan = 0; scan < 4; scan++) await manager.scan();
      expect(notify).toHaveBeenCalledTimes(1);
      await change(w, "second.txt");
      rmSync(lock);
      for (let scan = 0; scan < 3; scan++) await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(manager.roomBatches("general")).toEqual([]);
      await git(repo, "merge", "--ff-only", w.branch);
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls[1]![0]).toMatchObject({
        state: "completed",
        results: [{ path: w.path, removed: true }],
      });
    });

    it.each(["waiting", "reported"])(
      "reports finished items when cleanup is switched off while another one is %s",
      { timeout: 20_000 },
      async (stage) => {
        const { first, second, reports, lock } = await mergedPair();
        const internals = manager as unknown as {
          remove: (repo: string, input: { path: string }) => Promise<unknown>;
        };
        const remove = internals.remove.bind(manager);
        const spy = vi.spyOn(internals, "remove").mockImplementation((from, input) => {
          if (input.path === second.path && !existsSync(lock)) writeFileSync(lock, "");
          return remove(from, input);
        });
        for (let scan = 0; scan < (stage === "waiting" ? 1 : 4); scan++) await manager.scan();
        expect(existsSync(first.path)).toBe(false);
        expect(existsSync(second.path)).toBe(true);
        expect(reports()).toHaveLength(stage === "waiting" ? 0 : 1);
        manager.setAutoCleanup("general", false);
        await manager.scan();
        await manager.scan();
        expect(reports()).toEqual([
          {
            state: "completed",
            results: {
              [first.path]: true,
              ...(stage === "reported" ? { [second.path]: false } : {}),
            },
          },
        ]);
        const [rest] = manager.roomBatches("general");
        expect(rest).toMatchObject({
          state: "available",
          automatic: false,
          items: [{ path: second.path }],
        });
        spy.mockRestore();
        rmSync(lock);
        expect(manager.requestCleanup(rest!.id, "Alice")).toBe(true);
        await manager.scan();
        expect(existsSync(second.path)).toBe(false);
        expect(reports().slice(1)).toEqual([
          { state: "completed", results: { [second.path]: true } },
        ]);
      },
    );

    it.each(["submodule", "locked", "locked first", "broken index"])(
      "reports the finished item after a few scans when Git keeps refusing the other one (%s)",
      { timeout: 20_000 },
      async (reason) => {
        const { first, second, restart, reports, lock } = await mergedPair();
        const [stuck, other] = reason === "locked first" ? [first, second] : [second, first];
        const gitDir = await git(stuck.path, "rev-parse", "--absolute-git-dir");
        const index = path.join(gitDir, "index");
        let restore = async () => {};
        if (reason === "submodule") {
          await addSubmodule(stuck);
          await git(repo, "merge", "--ff-only", stuck.branch);
        } else {
          // 一开始就锁定或损坏的目录不会分进批次，所以等分好组再动手
          writeFileSync(lock, "");
          await manager.scan();
          rmSync(lock);
          if (reason === "broken index") {
            const saved = readFileSync(index);
            writeFileSync(index, "broken");
            restore = async () => writeFileSync(index, saved);
          } else {
            await git(repo, "worktree", "lock", stuck.path);
            restore = async () => void (await git(repo, "worktree", "unlock", stuck.path));
          }
        }
        for (let scan = 0; scan < 2; scan++) await manager.scan();
        expect(existsSync(other.path)).toBe(false);
        for (let scan = 0; scan < 2; scan++) await manager.scan();
        const firstReport = {
          state: "completed",
          results: { [other.path]: true, [stuck.path]: false },
        };
        expect(reports()).toEqual([firstReport]);
        restart();
        for (let scan = 0; scan < 4; scan++) await manager.scan();
        expect(reports()).toEqual([firstReport]);
        expect(existsSync(stuck.path)).toBe(true);
        if (reason === "submodule") {
          expect(existsSync(path.join(stuck.path, "sub/first.txt"))).toBe(true);
          expect(existsSync(path.join(gitDir, "modules/sub"))).toBe(true);
          await expect(manager.remove(repo, { path: stuck.path })).rejects.toThrow("子模块");
          // Git 什么都没删，目录照常能用：绑定的任务能开工，新提交合入后重新处理、重新通知
          const [record] = manager.allRecords();
          expect(record).toMatchObject({ id: stuck.id, phase: "ready" });
          expect(record!.pendingRemoval).toBeUndefined();
          expect(
            idOf(await manager.runtimeWorkspace(repo, agent, "Alice", stuck.invocationIds[0]!)),
          ).toBe(stuck.id);
          await change(stuck, "later.txt");
          await manager.scan();
          await git(repo, "merge", "--ff-only", stuck.branch);
          for (let scan = 0; scan < 4; scan++) await manager.scan();
          expect(reports().slice(1)).toEqual([
            { state: "completed", results: { [stuck.path]: false } },
          ]);
          return;
        }
        await restore();
        await manager.scan();
        await manager.scan();
        expect(existsSync(stuck.path)).toBe(false);
        expect(reports().slice(1)).toEqual([
          { state: "completed", results: { [stuck.path]: true } },
        ]);
      },
    );

    it.each([false, true])(
      "reports the finished item while a task keeps using the other one (already reported: %s)",
      { timeout: 20_000 },
      async (retained) => {
        const { first, second, lock } = await mergedPair();
        const notify = vi.fn();
        let busy = !retained;
        manager = new WorktreeManager({
          database,
          activeInvocations: (record) => (busy && record.id === first.id ? ["task"] : []),
          onCleanup: notify,
        });
        // 先分好组再占用，否则占用中的目录不会进这一批
        if (retained) {
          writeFileSync(lock, "");
          for (let scan = 0; scan < 3; scan++) await manager.scan();
          expect(notify).toHaveBeenCalledTimes(1);
          rmSync(lock);
        } else {
          busy = false;
          writeFileSync(lock, "");
          await manager.scan();
          rmSync(lock);
        }
        notify.mockClear();
        busy = true;
        await manager.scan();
        expect(existsSync(second.path)).toBe(false);
        expect(notify).not.toHaveBeenCalled();
        for (let scan = 0; scan < 5; scan++) await manager.scan();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0].results).toMatchObject([
          { path: second.path, removed: true },
        ]);
        expect(existsSync(first.path)).toBe(true);
        busy = false;
        await manager.scan();
        expect(existsSync(first.path)).toBe(false);
        expect(notify).toHaveBeenCalledTimes(2);
        expect(notify.mock.calls[1]![0].results).toMatchObject([
          { path: first.path, removed: true },
        ]);
      },
    );

    it("explains that a manual cleanup was interrupted when it cannot be resumed", async () => {
      const { w, running } = await interruptedBatch(false);
      manager.setAutoCleanup("general", false);
      database
        .connection()
        .prepare("UPDATE managed_worktree_cleanup SET record = ? WHERE id = ?")
        .run(JSON.stringify({ ...running, automatic: false }), running.id);
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      for (let scan = 0; scan < 4; scan++) await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]![0].results).toEqual([
        { path: w.path, removed: false, error: expect.stringContaining("管理任务目录") },
      ]);
    });

    it("offers the untouched item for manual cleanup when automatic cleanup stops during an interrupted removal", async () => {
      const { w, running } = await interruptedBatch(true);
      const second = running.items[1]!;
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      manager.setAutoCleanup("general", false);
      await manager.scan();
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect(existsSync(second.path)).toBe(true);
      expect(manager.roomCleanupNotice("general").cleanupBatch?.count).toBe(1);
      expect(notify.mock.calls.map(([batch]) => [batch.state, batch.items[0].path])).toEqual([
        ["available", second.path],
      ]);
      manager.setAutoCleanup("general", true);
      for (let scan = 0; scan < 3; scan++) await manager.scan();
      expect(manager.allRecords()).toEqual([]);
      expect(notify).toHaveBeenCalledTimes(3);
      expect(manager.roomBatches("general")).toEqual([]);
    });

    it("reports finished items when cleanup is switched off during an interrupted removal", async () => {
      const { w, running } = await interruptedBatch(true);
      const second = running.items[1]!;
      const notify = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onCleanup: notify });
      await git(repo, "worktree", "lock", w.path);
      await manager.scan();
      expect(existsSync(second.path)).toBe(false);
      expect(notify).not.toHaveBeenCalled();
      manager.setAutoCleanup("general", false);
      await git(repo, "worktree", "unlock", w.path);
      await manager.scan();
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]![0]).toMatchObject({
        state: "completed",
        results: [{ path: second.path, removed: true }],
      });
      manager.setAutoCleanup("general", true);
      await manager.scan();
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls[1]![0]).toMatchObject({
        id: running.id,
        state: "completed",
        results: [{ path: w.path, removed: true }],
      });
    });

    it.each(["empty directory", "independent repository", "external checkout"])(
      "reports one completion when an interrupted checkout is replaced by an %s",
      async (replacement) => {
        const { w, running } = await interruptedBatch(true);
        const second = running.items[1]!;
        // Git 已移除首项，服务来不及写回执。重启前同一路径已被另一个目录占用。
        await git(repo, "worktree", "remove", w.path);
        await git(repo, "branch", "-d", w.branch);
        if (replacement === "external checkout") {
          const other = path.join(root, "other");
          await git(root, "clone", "--local", repo, other);
          await git(other, "worktree", "add", "-b", w.branch, w.path);
          writeFileSync(path.join(w.path, "keep.txt"), "keep");
        } else mkdirSync(w.path);
        if (replacement === "independent repository") {
          await git(w.path, "init", "-b", "main");
          writeFileSync(path.join(w.path, "keep.txt"), "keep");
        }
        const notify = vi.fn();
        for (let restart = 0; restart < 2; restart++) {
          manager = new WorktreeManager({
            database,
            activeInvocations: () => [],
            onCleanup: notify,
          });
          await manager.scan();
          await manager.scan();
        }
        expect(existsSync(second.path)).toBe(false);
        expect(existsSync(w.path)).toBe(true);
        if (replacement === "external checkout") {
          expect(await git(w.path, "symbolic-ref", "--short", "HEAD")).toBe(w.branch);
          expect(readFileSync(path.join(w.path, "keep.txt"), "utf8")).toBe("keep");
        }
        if (replacement === "independent repository") {
          expect(statSync(path.join(w.path, ".git")).isDirectory()).toBe(true);
          expect(await git(w.path, "symbolic-ref", "--short", "HEAD")).toBe("main");
          expect(readFileSync(path.join(w.path, "keep.txt"), "utf8")).toBe("keep");
        }
        expect(notify).toHaveBeenCalledTimes(1);
        const completed = manager.cleanupBatch(running.id);
        expect(completed?.state).toBe("completed");
        expect(completed?.results).toHaveLength(2);
        expect(completed?.results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: w.path, removed: false }),
            expect.objectContaining({ path: second.path, removed: true }),
          ]),
        );
        expect(notify.mock.calls[0]![0]).toEqual(completed);
        expect(manager.confirmedRemoval(agent, w.invocationIds)).toBeUndefined();
        expect(manager.allRecords()).toMatchObject([{ id: w.id, phase: "error" }]);
        expect(manager.allRecords()[0]?.pendingRemoval).toBeUndefined();
      },
    );

    const recoveryStages = [
      "single",
      "multiple",
      "removed",
      "branch gone",
      "disabled",
      "occupied",
      "both occupied",
      "second occupied",
      "single locked",
      "multiple locked",
      "second locked",
      "both locked",
      "marker unreadable",
      "single status failure",
      "multiple status failure",
      "second status failure",
      "second final status failure",
    ];
    it.each(recoveryStages)(
      "records one successful result per recovered batch item (%s)",
      async (stage) => {
        const { w, running } = await interruptedBatch(
          /^(multiple|both|second) /.test(stage),
          stage === "single",
        );
        if (stage === "removed" || stage === "branch gone" || stage === "occupied") {
          await git(repo, "worktree", "remove", w.path);
          if (stage === "branch gone") await git(repo, "branch", "-d", w.branch);
        }
        const notify = vi.fn();
        manager = new WorktreeManager({
          database,
          activeInvocations: (record) =>
            stage === "second occupied" && record.id === w.id ? [] : active,
          onCleanup: notify,
        });
        if (
          stage.endsWith("locked") ||
          stage.endsWith("status failure") ||
          stage === "marker unreadable"
        ) {
          const target = stage.startsWith("second") ? running.items[1]!.path : w.path;
          const locks = stage === "both locked" ? [w.path, running.items[1]!.path] : [target];
          if (stage.endsWith("locked")) {
            for (const dir of locks) await git(repo, "worktree", "lock", dir);
          } else if (stage === "marker unreadable") {
            const internals = manager as unknown as { checkoutMarker: () => Promise<unknown> };
            vi.spyOn(internals, "checkoutMarker").mockRejectedValueOnce(
              Object.assign(new Error("temporarily unreadable"), { code: "EACCES" }),
            );
          } else {
            // 只在首轮将一次 git status 移到仓库外。第二项在进入 remove 后或最终复查时失败。
            const internals = manager as unknown as {
              changes: (dir: string, ...args: unknown[]) => Promise<unknown>;
            };
            const original = internals.changes.bind(manager);
            const failAt = target === w.path ? 1 : 2;
            let checks = 0;
            let failed = false;
            vi.spyOn(internals, "changes").mockImplementation((dir, ...args) => {
              if (dir === target && !failed) {
                if (stage.includes("final") ? args[1] === true : ++checks === failAt) {
                  failed = true;
                  return original(root, ...args);
                }
              }
              return original(dir, ...args);
            });
          }
          await manager.scan();
          expect(existsSync(target)).toBe(true);
          expect(notify).not.toHaveBeenCalled();
          expect(manager.cleanupBatch(running.id)?.state).toBe("running");
          if (stage.endsWith("locked"))
            for (const dir of locks) await git(repo, "worktree", "unlock", dir);
        }
        if (stage === "disabled" || stage.endsWith("occupied")) {
          if (stage === "disabled") manager.setAutoCleanup("general", false);
          else active = [randomUUID()];
          await manager.scan();
          expect(notify).not.toHaveBeenCalled();
          expect(manager.allRecords()).toHaveLength(stage === "both occupied" ? 2 : 1);
          expect(manager.cleanupBatch(running.id)?.state).toBe("running");
          active = [];
          manager.setAutoCleanup("general", true);
        }
        await manager.scan();
        await manager.scan();
        expect(manager.allRecords()).toEqual([]);
        expect(notify).toHaveBeenCalledTimes(1);
        // 首项暂时不可用时第二项可能先完成。核对原批次里每个目录只结算一次。
        const results = manager.cleanupBatch(running.id)?.results;
        expect(results).toHaveLength(running.items.length);
        for (const item of running.items) {
          expect(existsSync(item.path)).toBe(false);
          expect(results?.find((result) => result.path === item.path)).toMatchObject({
            removed: true,
            branchDeleted: stage !== "removed" && stage !== "occupied",
          });
        }
        expect(notify.mock.calls[0]![0]).toMatchObject({
          id: running.id,
          state: "completed",
          results,
        });
        expect(Boolean(await git(repo, "branch", "--list", w.branch))).toBe(
          stage === "removed" || stage === "occupied",
        );
      },
    );

    it("releases only the registration after a keep-branch removal was interrupted", async () => {
      const w = await merged();
      const head = await git(w.path, "rev-parse", "HEAD");
      manager.setAutoCleanup("general", false);
      interrupt(w, head, false, null);
      await git(repo, "worktree", "remove", w.path);
      active = ["still-busy"];
      manager = new WorktreeManager({ database, activeInvocations: () => active });
      await manager.scan();
      expect(manager.allRecords()).toHaveLength(1);
      active = [];
      await manager.scan();
      expect(manager.allRecords()).toEqual([]);
      expect(manager.confirmedRemoval(agent, w.invocationIds)?.id).toBe(w.id);
      expect(await git(repo, "rev-parse", w.branch)).toBe(head);
      expect(database.listWhiteboard("general")[0]?.summary).not.toContain("均已不存在");
    });

    it.each(["moved", "checked out elsewhere", "recreated", "damaged"])(
      "requires a verified missing checkout to reconcile a registration (%s)",
      async (condition) => {
        const w = await merged();
        interrupt(w, await git(w.path, "rev-parse", "HEAD"), false);
        if (condition === "damaged") rmSync(w.path, { recursive: true });
        else await git(repo, "worktree", "remove", w.path);
        if (condition === "moved")
          await git(repo, "update-ref", "refs/heads/" + w.branch, w.baseCommit);
        if (condition === "checked out elsewhere")
          await git(repo, "worktree", "add", path.join(root, "other"), w.branch);
        if (condition === "recreated") mkdirSync(w.path);
        await manager.scan();
        expect(manager.allRecords()[0]?.id).toBe(w.id);
        expect(manager.confirmedRemoval(agent, w.invocationIds)).toBeUndefined();
      },
    );

    it("persists the batch result with the receipt even if cleanup is switched off immediately after the receipt", async () => {
      const w = await merged();
      const file = path.join(root, "restarted.sqlite");
      manager = new WorktreeManager({
        database,
        activeInvocations: () => [],
        onBoardChanged: () => {
          if (manager.confirmedRemoval(agent, w.invocationIds))
            writeFileSync(file, database.connection().serialize());
        },
      });
      await manager.scan();
      const reopened = new HiveDatabase(file);
      try {
        const notify = vi.fn();
        manager = new WorktreeManager({
          database: reopened,
          activeInvocations: () => [],
          onCleanup: notify,
        });
        const [batch] = manager.roomBatches("general");
        expect(batch).toMatchObject({
          state: "running",
          results: [{ path: w.path, removed: true, branchDeleted: true }],
        });
        manager.setAutoCleanup("general", false);
        await manager.scan();
        await manager.scan();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]![0]).toMatchObject({
          state: "completed",
          results: [{ removed: true }],
        });
      } finally {
        reopened.close();
      }
    });

    it("keeps a newly ignored file that appears during the last identity check", async () => {
      const w = await merged();
      writeFileSync(path.join(w.commonDir, "info", "exclude"), ".env\n");
      const file = path.join(w.path, ".env");
      duringIdentityCheck(() => writeFileSync(file, "local data"));
      await manager.scan();
      await manager.scan();
      expect(readFileSync(file, "utf8")).toBe("local data");
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      rmSync(file);
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
    });

    it("does not resume a failed creation as if it were an interrupted deletion", async () => {
      const internals = manager as unknown as { identity: () => Promise<unknown> };
      vi.spyOn(internals, "identity").mockRejectedValueOnce(new Error("interrupted creation"));
      await expect(create()).rejects.toThrow("interrupted creation");
      const [failed] = manager.allRecords();
      expect(failed?.phase).toBe("error");
      await manager.scan();
      expect(existsSync(failed!.path)).toBe(true);
      await change(failed!);
      await git(repo, "merge", "--ff-only", failed!.branch);
      await manager.scan();
      expect(existsSync(failed!.path)).toBe(true);
      expect((await create()).worktree.phase).toBe("ready");
    });

    it.each(["error", "removing"])(
      "retains legacy %s records without a verified deletion",
      async (phase) => {
        const w = await merged();
        database
          .connection()
          .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
          .run(JSON.stringify({ ...w, phase }), w.id);
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        rmSync(path.join(w.path, "second.txt"));
        await manager.scan();
        expect(existsSync(w.path)).toBe(true);
        expect(await manager.status(manager.allRecords()[0]!)).toMatchObject({
          dirty: true,
          removable: false,
        });
      },
    );

    it("never resumes an earlier commit once the branch has moved, even when merged again", async () => {
      const w = await merged();
      const pendingRemoval = {
        roomId: w.roomId,
        branch: w.branch,
        headCommit: await git(w.path, "rev-parse", "HEAD"),
        deleteBranch: true,
      };
      database
        .connection()
        .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
        .run(JSON.stringify({ ...w, phase: "removing", pendingRemoval }), w.id);
      await change(w, "second.txt");
      await git(repo, "merge", "--ff-only", w.branch);
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      expect((await create()).worktree.pendingRemoval).toBeUndefined();
    });

    it("honors a disabled switch, room workspace and keep-branch choice after git removal fails", async () => {
      const w = await merged();
      const killed = killedHalfWay(w);
      await expect(manager.remove(repo, { path: w.path, deleteBranch: false })).rejects.toThrow(
        "killed",
      );
      killed();
      expect(manager.allRecords()[0]).toMatchObject({
        phase: "error",
        pendingRemoval: { deleteBranch: false, missing: expect.any(String) },
      });
      manager = new WorktreeManager({ database, activeInvocations: () => [] });
      manager.setAutoCleanup("general", false);
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      database.createRoom({ id: "other", workspace: w.path });
      manager.setAutoCleanup("general", true);
      await manager.scan();
      expect(existsSync(w.path)).toBe(true);
      database.updateRoom("other", { workspace: repo });
      await manager.scan();
      expect(existsSync(w.path)).toBe(false);
      expect(await git(repo, "branch", "--list", w.branch)).toContain(w.branch);
    });

    it("uses the latest switch for the whole group when enabled during a scan", async () => {
      const first = await merged();
      const { worktree: second } = await manager.create(repo, agent, "Alice", [], {
        slug: "second",
      });
      await change(second, "second.txt");
      await git(repo, "merge", "--ff-only", second.branch);
      manager.setAutoCleanup("general", false);
      const status = manager.status.bind(manager);
      vi.spyOn(manager, "status").mockImplementation(async (...args) => {
        if (args[0].id === second.id && args[2]) manager.setAutoCleanup("general", true);
        return status(...args);
      });
      await manager.scan();
      expect(manager.roomBatches("general")).toEqual([]);
      expect(existsSync(first.path)).toBe(false);
      expect(existsSync(second.path)).toBe(false);
    });
  });

  it("expires an available cleanup notice after its checkout is removed manually", async () => {
    manager.setAutoCleanup("general", false);
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const { worktree } = await create();
    await manager.scan();
    const batch = notify.mock.calls[0]![0];
    await manager.remove(repo, { path: worktree.path });
    expect(manager.cleanupBatch(batch.id)?.state).toBe("expired");
    expect(manager.roomBatches("general")).toEqual([]);
    expect(manager.requestCleanup(batch.id, "Alice")).toBe(false);
    expect(notify.mock.calls.at(-1)?.[0]).toMatchObject({
      id: batch.id,
      state: "expired",
      items: [],
    });
  });

  it("retains only live entries when part of a notified batch is cleaned manually", async () => {
    manager.setAutoCleanup("general", false);
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const first = await manager.create(repo, agent, "Alice", [], { slug: "one" });
    const second = await manager.create(repo, agent, "Alice", [], { slug: "two" });
    await manager.scan();
    const batch = notify.mock.calls[0]![0];
    await manager.remove(repo, { path: first.worktree.path });
    expect(manager.roomBatches("general", await manager.list(repo))[0]?.items).toMatchObject([
      { id: second.worktree.id },
    ]);
    expect(manager.requestCleanup(batch.id, "Alice")).toBe(true);
    await manager.scan();
    expect(manager.cleanupBatch(batch.id)?.results).toMatchObject([
      { path: second.worktree.path, removed: true },
    ]);
    expect(manager.requestCleanup(batch.id, "Alice")).toBe(false);
  });

  it("expires stale commit notices and hides temporarily unsafe entries", async () => {
    manager.setAutoCleanup("general", false);
    const notify = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, onCleanup: notify });
    const { worktree } = await create();
    await manager.scan();
    const batch = notify.mock.calls[0]![0];
    active = [randomUUID()];
    expect(manager.roomBatches("general", await manager.list(repo))).toEqual([]);
    active = [];
    expect(manager.roomBatches("general", await manager.list(repo))).toHaveLength(1);
    await change(worktree);
    await manager.list(repo);
    expect(manager.cleanupBatch(batch.id)?.state).toBe("expired");
    expect(manager.requestCleanup(batch.id, "Alice")).toBe(false);
    await git(repo, "merge", "--ff-only", worktree.branch);
    await manager.scan();
    expect(manager.roomBatches("general")[0]?.id).not.toBe(batch.id);
  });

  describe("read/write separation (#3944)", () => {
    type Internals = {
      status: (record: ManagedWorktree, target?: string) => Promise<unknown>;
      identity: (record: ManagedWorktree) => Promise<void>;
    };
    const internals = () => manager as unknown as Internals;
    function gate() {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { opened, open };
    }

    it("lets a task select its workspace while a slow status listing is still running", async () => {
      const invocationId = randomUUID();
      await manager.create(repo, agent, "Alice", [invocationId], { slug: "feature" });
      const slow = gate();
      const original = internals().status.bind(manager);
      const spy = vi.spyOn(internals(), "status").mockImplementation(async (...args) => {
        await slow.opened;
        return original(...args);
      });
      let listed = false;
      const listing = manager.list(repo).then((value) => {
        listed = true;
        return value;
      });
      const selected = (await manager.runtimeWorkspace(repo, agent, "Alice", invocationId)) as
        ManagedWorktree | undefined;
      expect(selected?.path).toBe(path.join(root, "example repo-wt", "agent-a-feature"));
      expect(listed).toBe(false);
      slow.open();
      expect((await listing)[0]?.worktree.id).toBe(selected?.id);
      spy.mockRestore();
    });

    it("still runs writes one at a time and never reports a checkout being removed as removable", async () => {
      const invocationId = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [invocationId], {
        slug: "feature",
      });
      const slow = gate();
      const entered = gate();
      const original = internals().identity.bind(manager);
      let blocked = false;
      const spy = vi.spyOn(internals(), "identity").mockImplementation(async (record) => {
        if (!blocked) {
          blocked = true;
          entered.open();
          await slow.opened;
        }
        return original(record);
      });
      const removal = manager.remove(repo, { path: worktree.path });
      await entered.opened;
      let selected = false;
      const selection = manager
        .runtimeWorkspace(repo, agent, "Alice", invocationId)
        .then(() => (selected = true))
        .catch(() => (selected = true));
      const during = await manager.list(repo);
      expect(during[0]).toMatchObject({ removable: false });
      expect(selected).toBe(false);
      slow.open();
      await removal;
      await selection;
      expect(await manager.list(repo)).toEqual([]);
      spy.mockRestore();
    });

    it("serves repeated listings from a short cache that commits, merges and writes invalidate", async () => {
      const { worktree } = await create();
      const spy = vi.spyOn(internals(), "status");
      expect((await manager.list(repo))[0]).toMatchObject({ untracked: false, removable: true });
      writeFileSync(path.join(worktree.path, "untracked"), "private\n");
      // 工作区里的新文件在缓存期内看不到，但仍不会因此被删：remove() 在写锁里重新检查
      expect((await manager.list(repo))[0]).toMatchObject({ untracked: false });
      expect(spy).toHaveBeenCalledTimes(1);
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect((await manager.list(repo))[0]).toMatchObject({ untracked: true, removable: false });
      rmSync(path.join(worktree.path, "untracked"));
      await change(worktree);
      expect((await manager.list(repo))[0]).toMatchObject({ merged: false, removable: false });
      await git(repo, "merge", "--ff-only", worktree.branch);
      expect((await manager.list(repo))[0]).toMatchObject({ merged: true, removable: true });
      spy.mockRestore();
    });

    it("expires the cache after its lifetime", async () => {
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        statusCacheMs: 30,
      });
      const { worktree } = await create();
      expect((await manager.list(repo))[0]).toMatchObject({ dirty: false });
      writeFileSync(path.join(worktree.path, "first.txt"), "dirty\n");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect((await manager.list(repo))[0]).toMatchObject({ dirty: true, removable: false });
    });

    it("reflects task occupancy immediately even from the cache", async () => {
      const { worktree } = await create();
      expect((await manager.list(repo))[0]?.removable).toBe(true);
      active = [worktree.invocationIds[0] ?? randomUUID()];
      expect((await manager.list(repo))[0]).toMatchObject({ removable: false });
    });
  });

  it("resolves the same repository from a linked checkout or symlink", async () => {
    const { worktree } = await create();
    const link = path.join(root, "repo-link");
    symlinkSync(repo, link);
    expect(await worktreeRepository(link)).toEqual(await worktreeRepository(worktree.path));
  });

  it("supports Unicode agent names without changing the repository or task-line identity", async () => {
    const helper = database.upsertParticipant({
      roomId: "general",
      username: "开发助手",
      type: "agent",
    });
    const result = await manager.create(repo, helper, "Alice", [], { slug: "unicode" });
    expect(result.worktree.branch).toBe("feat/开发助手-unicode");
    expect((await manager.list(repo))[0]?.worktree.path).toBe(result.worktree.path);
  });

  it("does not adopt manually created worktrees or existing branches", async () => {
    await git(repo, "branch", "feat/agent-a-feature");
    await expect(create()).rejects.toMatchObject({ code: "WORKTREE_CONFLICT" });
    const manual = path.join(root, "manual");
    await git(repo, "worktree", "add", "-b", "manual", manual, "main");
    await expect(manager.remove(repo, { path: manual })).rejects.toMatchObject({
      code: "WORKTREE_UNREGISTERED",
    });
    expect(existsSync(manual)).toBe(true);
    expect(await manager.list(repo)).toEqual([]);
  });

  it("refuses dirty, untracked and ignored files independently", async () => {
    const { worktree } = await create();
    writeFileSync(path.join(worktree.path, "first.txt"), "dirty\n");
    expect((await manager.list(repo))[0]).toMatchObject({ dirty: true, removable: false });
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    await git(worktree.path, "restore", "first.txt");
    writeFileSync(path.join(worktree.path, "untracked"), "private\n");
    expect((await manager.list(repo))[0]).toMatchObject({ untracked: true, removable: false });
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    rmSync(path.join(worktree.path, "untracked"));
    writeFileSync(path.join(worktree.path, "ignored"), "private ignored data\n");
    expect((await manager.list(repo))[0]).toMatchObject({ ignored: true, removable: false });
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    expect(existsSync(path.join(worktree.path, "ignored"))).toBe(true);
  });

  it("blocks active and queued task bindings even when merged and clean", async () => {
    const { worktree } = await create();
    active = [worktree.invocationIds[0]!];
    expect((await manager.list(repo))[0]).toMatchObject({
      merged: true,
      activeInvocationIds: active,
      removable: false,
    });
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    active = [];
    expect((await manager.list(repo))[0]?.removable).toBe(true);
  });

  it("refuses clean but unmerged changes", async () => {
    const { worktree } = await create();
    await change(worktree);
    expect((await manager.list(repo))[0]).toMatchObject({
      dirty: false,
      merged: false,
      removable: false,
    });
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
  });

  it("removes an ancestor-merged worktree and safely deletes its branch by default", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    expect((await manager.list(repo))[0]).toMatchObject({
      mergeMethod: "ancestor",
      removable: true,
    });
    expect(await manager.remove(repo, { path: worktree.path })).toEqual({
      removed: true,
      branchDeleted: true,
    });
    expect(existsSync(worktree.path)).toBe(false);
    expect(
      (
        await worktreeGit(repo, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${worktree.branch}`,
        ])
      ).code,
    ).toBe(1);
    expect(await manager.list(repo)).toEqual([]);
    expect(database.listWhiteboard("general")[0]?.slot).toBe("milestone");
  });

  it("supports explicitly retaining the branch", async () => {
    const { worktree } = await create();
    expect(await manager.remove(repo, { path: worktree.path, deleteBranch: false })).toEqual({
      removed: true,
      branchDeleted: false,
    });
    expect(await git(repo, "rev-parse", worktree.branch)).toBeTruthy();
  });

  it("recognizes a multi-commit squash and deletes its branch along with the directory", async () => {
    const { worktree } = await create();
    await change(worktree);
    await change(worktree, "second.txt", "also changed\n");
    await git(repo, "merge", "--squash", worktree.branch);
    await git(repo, "commit", "-m", "squashed feature");
    expect((await manager.list(repo))[0]).toMatchObject({
      mergeMethod: "squash",
      merged: true,
      removable: true,
    });
    expect(await manager.remove(repo, { path: worktree.path })).toMatchObject({
      removed: true,
      branchDeleted: true,
    });
    expect(existsSync(worktree.path)).toBe(false);
    await expect(git(repo, "rev-parse", "--verify", worktree.branch)).rejects.toThrow();
  });

  it("recognizes cherry-picked patches, but not a partially integrated branch", async () => {
    const { worktree } = await create();
    await change(worktree);
    const first = await git(worktree.path, "rev-parse", "HEAD");
    await change(worktree, "second.txt");
    const second = await git(worktree.path, "rev-parse", "HEAD");
    writeFileSync(path.join(repo, "other.txt"), "other\n");
    await git(repo, "add", "other.txt");
    await git(repo, "commit", "-m", "other change");
    await git(repo, "cherry-pick", first);
    expect((await manager.list(repo))[0]?.merged).toBe(false);
    await git(repo, "cherry-pick", second);
    expect((await manager.list(repo))[0]).toMatchObject({ mergeMethod: "patches", merged: true });
  });

  it("recognizes a squash that reached the target through a merge commit, after the target moved on", async () => {
    const { worktree } = await create();
    await change(worktree);
    await change(worktree, "second.txt", "also changed\n");
    // 先 squash 进集成分支，再用 --no-ff 合进 main：main 第一父链上是一个合并提交
    await git(repo, "checkout", "-q", "-b", "integration");
    await git(repo, "merge", "--squash", worktree.branch);
    await git(repo, "commit", "-m", "squashed feature");
    await git(repo, "checkout", "-q", "main");
    await git(repo, "merge", "--no-ff", "-m", "merge integration", "integration");
    writeFileSync(path.join(repo, "later.txt"), "later\n");
    await git(repo, "add", "later.txt");
    await git(repo, "commit", "-m", "later change");
    expect((await manager.list(repo))[0]).toMatchObject({ mergeMethod: "squash", merged: true });
  });

  it("only reads target commits it has not seen before", async () => {
    const { worktree } = await create();
    // 两个提交：单个提交的 squash 会先被当成 patches 认出来，走不到 squash 判断
    await change(worktree);
    await change(worktree, "second.txt", "also changed\n");
    const commitOnMain = async (file: string) => {
      writeFileSync(path.join(repo, file), `${file}\n`);
      await git(repo, "add", file);
      await git(repo, "commit", "-m", `add ${file}`);
      return git(repo, "rev-parse", "HEAD");
    };
    const first = await commitOnMain("a.txt");
    const second = await commitOnMain("b.txt");
    const { history } = manager as unknown as {
      history: { remember: (id: string, key: string) => void };
    };
    const remembered = vi.spyOn(history, "remember");
    const computed = () => remembered.mock.calls.map(([id]) => id.split("\0").at(-1));
    // 文件和 main 现在的不一样就是没合入，用不着翻 main 的历史
    expect((await manager.list(repo))[0]?.merged).toBe(false);
    expect(computed()).toEqual([]);
    await git(repo, "merge", "--squash", worktree.branch);
    await git(repo, "commit", "-m", "squashed feature");
    const squash = await git(repo, "rev-parse", "HEAD");
    expect((await manager.list(repo))[0]).toMatchObject({ mergeMethod: "squash", merged: true });
    expect(computed().sort()).toEqual([first, second, squash].sort());
    remembered.mockClear();
    // main 前进：旧提交都在缓存里，只看新来的这一个
    const third = await commitOnMain("c.txt");
    expect((await manager.list(repo))[0]).toMatchObject({ mergeMethod: "squash", merged: true });
    expect(computed()).toEqual([third]);
  });

  it("recognizes a squash whose diff is larger than the git output limit", async () => {
    const { worktree } = await create();
    // 超过 16MB 的改动：以前 diff 读进内存就超过上限，报 Git timeout/output limit
    const line = `${"x".repeat(99)}\n`;
    await change(worktree, "big.txt", line.repeat(180_000));
    await change(worktree, "second.txt", "also changed\n");
    await git(repo, "merge", "--squash", worktree.branch);
    await git(repo, "commit", "-m", "squashed feature");
    expect((await manager.list(repo))[0]).toMatchObject({ mergeMethod: "squash", merged: true });
  });

  it("shares one scan between list requests that arrive together", async () => {
    await create();
    const scans = vi.spyOn(manager as unknown as { listIn: () => Promise<unknown> }, "listIn");
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => manager.list(repo)));
    expect(scans).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((statuses) => statuses.length))).toEqual(new Set([1]));
    // 扫完以后再来的请求重新扫（没变的任务线走缓存），不拿整份旧结果
    await manager.list(repo);
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it("does not hand a scan that started before a write to later requests", async () => {
    const { worktree } = await create();
    const scans = vi.spyOn(manager as unknown as { listIn: () => Promise<unknown> }, "listIn");
    const before = manager.list(repo);
    // 等第一个请求真的开始扫描，再做一次写操作
    await vi.waitFor(() => expect(scans).toHaveBeenCalledTimes(1));
    await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "second" });
    const after = await manager.list(repo);
    expect(scans).toHaveBeenCalledTimes(2);
    expect(after.map((status) => status.worktree.path).sort()).toEqual(
      [worktree.path, path.join(root, "example repo-wt", "agent-a-second")].sort(),
    );
    await before;
  });

  it("fails closed when a worktree is locked, detached or on a different branch", async () => {
    const { worktree } = await create();
    await git(repo, "worktree", "lock", worktree.path);
    expect((await manager.list(repo))[0]).toMatchObject({
      removable: false,
      error: expect.any(String),
    });
    await git(repo, "worktree", "unlock", worktree.path);
    await git(worktree.path, "checkout", "--detach");
    await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
      code: "WORKTREE_UNSAFE",
    });
    await expect(create()).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
  });

  describe("a task line in the middle of a rebase or bisect of its own branch", () => {
    /** git 停在一半时退出码非 0：不用会抛错的 git()，直接看退出码 */
    async function stops(cwd: string, ...args: string[]): Promise<void> {
      const result = await worktreeGit(cwd, ["-c", "core.editor=true", ...args]);
      expect(result.code, result.stdout + result.stderr).not.toBe(0);
    }
    const gitDir = (record: ManagedWorktree) =>
      git(record.path, "rev-parse", "--path-format=absolute", "--git-dir");
    const listed = async (record: ManagedWorktree) =>
      (await git(repo, "worktree", "list", "--porcelain"))
        .split("\n\n")
        .find((block) => block.startsWith(`worktree ${record.path}\n`));
    const status = async () => (await manager.list(repo))[0]!;

    beforeEach(() => {
      // 变基开始、结束都不动分支指向的提交，状态缓存认不出来；这里每次都重新检查
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        statusCacheMs: 0,
      });
    });

    it("lets work resume in a checkout stopped at a rebase conflict, then works as usual once it is done", async () => {
      const initial = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
        slug: "feature",
      });
      await change(worktree, "first.txt", "from the task line\n");
      await change({ path: repo } as ManagedWorktree, "first.txt", "from main\n");
      await stops(worktree.path, "rebase", "main");
      // 现场和 rd-claude2 那次一样：git 自己也报 detached，只有 head-name 写着登记的分支
      expect(await listed(worktree)).toMatch(/\ndetached$/);
      expect(
        readFileSync(path.join(await gitDir(worktree), "rebase-merge", "head-name"), "utf8"),
      ).toBe(`refs/heads/${worktree.branch}\n`);
      // 冲突解完、git add 了，还没 --continue 时被打断：同一件活重试、新来的消息都照常选中这个目录
      writeFileSync(path.join(worktree.path, "first.txt"), "both\n");
      await git(worktree.path, "add", "first.txt");
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", randomUUID()))).toBe(
        worktree.id,
      );
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      expect(await status()).toMatchObject({ operation: "rebase", removable: false });
      expect((await status()).error).toBeUndefined();
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
        message: expect.stringContaining("正在变基"),
      });
      // 拒绝清理不留下「清理没做完」：Agent 之后照常能回来接着做
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      expect(existsSync(worktree.path)).toBe(true);
      await git(worktree.path, "-c", "core.editor=true", "rebase", "--continue");
      expect(await listed(worktree)).toContain(`\nbranch refs/heads/${worktree.branch}`);
      expect((await status()).operation).toBeUndefined();
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      await git(repo, "merge", "--ff-only", worktree.branch);
      expect(await status()).toMatchObject({ merged: true, removable: true });
      await expect(manager.remove(repo, { path: worktree.path })).resolves.toMatchObject({
        removed: true,
      });
    });

    it("never cleans up or discards a checkout mid-rebase, even when its branch still looks merged", async () => {
      const { worktree } = await create();
      await change(worktree);
      await git(repo, "merge", "--ff-only", worktree.branch);
      expect(await status()).toMatchObject({ merged: true, removable: true });
      // 停在 exec 这一步：目录干净，分支还指着已合入的那个提交，看起来什么都能清
      await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
      expect(await listed(worktree)).toMatch(/\ndetached$/);
      expect(await status()).toMatchObject({
        operation: "rebase",
        merged: true,
        dirty: false,
        untracked: false,
        removable: false,
      });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
        message: expect.stringContaining("git rebase --abort"),
      });
      // 后台扫描也不会把它放进清理批次，自动清理开着也不删
      manager.setAutoCleanup("general", true);
      await manager.scan();
      expect(existsSync(worktree.path)).toBe(true);
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      await git(worktree.path, "rebase", "--abort");
      expect(await status()).toMatchObject({ removable: true });
      expect((await status()).operation).toBeUndefined();
    });

    it("catches a rebase that starts right after the status check and leaves the line usable", async () => {
      const merged = (await create()).worktree;
      await change(merged);
      await git(repo, "merge", "--ff-only", merged.branch);
      const unmerged = (
        await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "unmerged" })
      ).worktree;
      await change(unmerged, "second.txt", "unmerged\n");
      const { headCommit: expectedCommit, confirmation } = await manager.discardPreview(
        repo,
        unmerged.path,
      );
      const real = manager.status.bind(manager);
      // 清理先看状态（这时还没开始变基），动手删目录前 Agent 在里面开始了变基
      const startsRebase = (record: ManagedWorktree) =>
        vi.spyOn(manager, "status").mockImplementationOnce(async (...args) => {
          const status = await real(...args);
          await stops(record.path, "rebase", "--exec", "false", "HEAD~1");
          return status;
        });
      startsRebase(merged);
      await expect(manager.remove(repo, { path: merged.path })).rejects.toMatchObject({
        message: expect.stringContaining("正在变基"),
      });
      startsRebase(unmerged);
      await expect(
        manager.discard(repo, { path: unmerged.path, expectedCommit, confirmation, by: "x" }),
      ).rejects.toMatchObject({ message: expect.stringContaining("正在变基") });
      for (const record of [merged, unmerged]) {
        expect(existsSync(record.path)).toBe(true);
        // 目录没动过：不标「清理没做完」，绑定在上面的活照常能接着做
        expect(manager.allRecords().find((item) => item.id === record.id)?.phase).toBe("ready");
        expect(
          idOf(await manager.runtimeWorkspace(repo, agent, "Alice", record.invocationIds[0]!)),
        ).toBe(record.id);
      }
    });

    it("refuses to discard an unmerged checkout mid-rebase", async () => {
      const { worktree } = await create();
      await change(worktree);
      const preview = await manager.discardPreview(repo, worktree.path);
      await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
      expect(await status()).toMatchObject({ operation: "rebase", discardable: false });
      await expect(
        manager.discard(repo, {
          path: worktree.path,
          expectedCommit: preview.headCommit,
          confirmation: preview.confirmation,
          by: "x",
        }),
      ).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
        message: expect.stringContaining("正在变基"),
      });
      expect(existsSync(worktree.path)).toBe(true);
      expect(manager.allRecords()[0]?.phase).toBe("ready");
      await git(worktree.path, "rebase", "--abort");
      expect(await status()).toMatchObject({ discardable: true });
    });

    it("still reports a detached checkout when the rebase belongs to another branch or a detached HEAD", async () => {
      const cases: Array<[string, (worktree: ManagedWorktree) => Promise<void>]> = [
        [
          "other",
          async (worktree) => {
            await git(worktree.path, "switch", "-c", "other-branch");
            await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
          },
        ],
        [
          "detached",
          async (worktree) => {
            await git(worktree.path, "switch", "--detach");
            await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
          },
        ],
        [
          "garbled",
          async (worktree) => {
            await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
            // 分支名对，但不是 refs/heads/ 开头：照旧不认
            writeFileSync(
              path.join(await gitDir(worktree), "rebase-merge", "head-name"),
              `${worktree.branch}\n`,
            );
          },
        ],
        [
          "unreadable",
          async (worktree) => {
            await stops(worktree.path, "rebase", "--exec", "false", "HEAD~1");
            rmSync(path.join(await gitDir(worktree), "rebase-merge", "head-name"));
          },
        ],
      ];
      for (const [slug, prepare] of cases) {
        const initial = randomUUID();
        const { worktree } = await manager.create(repo, agent, "Alice", [initial], { slug });
        await change(worktree, "first.txt", `${slug}\n`);
        await prepare(worktree);
        expect(await listed(worktree), slug).toMatch(/\ndetached$/);
        await expect(
          manager.runtimeWorkspace(repo, agent, "Alice", initial),
          slug,
        ).rejects.toMatchObject({
          code: "WORKTREE_IDENTITY",
          message: expect.stringContaining("处于 detached HEAD"),
        });
        const entry = (await manager.list(repo)).find((item) => item.worktree.id === worktree.id);
        expect(entry, slug).toMatchObject({
          removable: false,
          error: expect.stringContaining("detached"),
        });
        expect(entry?.operation, slug).toBeUndefined();
      }
    });

    it("treats a bisect started on the registered branch like the rebase, and git am as in progress", async () => {
      const initial = randomUUID();
      const { worktree } = await manager.create(repo, agent, "Alice", [initial], {
        slug: "feature",
      });
      const base = await git(worktree.path, "rev-parse", "HEAD");
      for (const round of ["one", "two", "three"])
        await change(worktree, "first.txt", `${round}\n`);
      await git(worktree.path, "bisect", "start");
      await git(worktree.path, "bisect", "bad", "HEAD");
      await git(worktree.path, "bisect", "good", base);
      expect(await listed(worktree)).toMatch(/\ndetached$/);
      expect(readFileSync(path.join(await gitDir(worktree), "BISECT_START"), "utf8").trim()).toBe(
        worktree.branch,
      );
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      expect(await status()).toMatchObject({ operation: "bisect", removable: false });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        message: expect.stringContaining("git bisect reset"),
      });
      await git(worktree.path, "bisect", "reset");
      expect((await status()).operation).toBeUndefined();
      // git am 停在一半：HEAD 不分离，照常能开工，但同样不清理
      const patch = await git(worktree.path, "format-patch", "-1", "--stdout", "HEAD");
      await git(worktree.path, "reset", "--hard", "HEAD~1");
      writeFileSync(path.join(worktree.path, "first.txt"), "conflicting\n");
      await git(worktree.path, "commit", "-am", "conflicting");
      const patchFile = path.join(root, "change.patch");
      writeFileSync(patchFile, `${patch}\n`);
      await stops(worktree.path, "am", patchFile);
      expect(await listed(worktree)).toContain(`\nbranch refs/heads/${worktree.branch}`);
      expect(idOf(await manager.runtimeWorkspace(repo, agent, "Alice", initial))).toBe(worktree.id);
      expect(await status()).toMatchObject({ operation: "am", removable: false });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        message: expect.stringContaining("git am --abort"),
      });
    });
  });

  it("rejects path traversal, option-like refs and a substituted worktree parent", async () => {
    await expect(manager.create(repo, agent, "Alice", [], { slug: "../escape" })).rejects.toThrow();
    await expect(
      manager.create(repo, agent, "Alice", [], { slug: "safe", branch: "--orphan" }),
    ).rejects.toMatchObject({ code: "WORKTREE_INVALID_REF" });
    await expect(
      manager.create(repo, agent, "Alice", [], { slug: "safe", base: "--help" }),
    ).rejects.toMatchObject({ code: "WORKTREE_INVALID_REF" });
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, "example repo-wt"));
    await expect(create()).rejects.toMatchObject({ code: "WORKTREE_IDENTITY" });
  });

  it("rejects non-repositories and bare repositories", async () => {
    await expect(worktreeRepository(root)).rejects.toMatchObject({
      code: "WORKTREE_REPOSITORY_INVALID",
    });
    const bare = path.join(root, "bare");
    mkdirSync(bare);
    await git(bare, "init", "--bare");
    await expect(worktreeRepository(bare)).rejects.toMatchObject({
      code: "WORKTREE_REPOSITORY_INVALID",
    });
  });

  it("prevents branch claim conflicts across rooms and protects claimed entries from takeover or eviction", () => {
    database.createRoom({ id: "other", name: "Other" });
    const other = database.upsertParticipant({
      roomId: "other",
      username: "agent-b",
      type: "agent",
    });
    const claim = { repo, branch: "feat/shared" };
    database.upsertWhiteboardEntry(agent, {
      key: "feature",
      slot: "in_progress",
      summary: "working",
      claim,
    });
    expect(() =>
      database.upsertWhiteboardEntry(other, {
        key: "other",
        slot: "in_progress",
        summary: "working",
        claim,
      }),
    ).toThrow(/agent-a/);
    const sameRoom = database.upsertParticipant({
      roomId: "general",
      username: "agent-b",
      type: "agent",
    });
    expect(() =>
      database.upsertWhiteboardEntry(sameRoom, { key: "feature", slot: "ready", summary: "taken" }),
    ).toThrow(/agent-a/);
    database.upsertWhiteboardEntry(agent, {
      key: "feature",
      slot: "in_progress",
      summary: "updated",
    });
    expect(database.listWhiteboard("general")[0]?.claim).toEqual(claim);
    for (let count = 0; count < 60; count++)
      database.upsertWhiteboardEntry(agent, {
        key: `unclaimed-${count}`,
        slot: "in_progress",
        summary: "other",
      });
    expect(database.listWhiteboard("general").some((entry) => entry.key === "feature")).toBe(true);
    database.upsertWhiteboardEntry(agent, { key: "feature", slot: "ready", summary: "delivered" });
    expect(() =>
      database.upsertWhiteboardEntry(other, {
        key: "other",
        slot: "in_progress",
        summary: "working",
        claim,
      }),
    ).not.toThrow();
    expect(
      database.upsertWhiteboardEntry(sameRoom, {
        key: "feature",
        slot: "in_progress",
        summary: "new owner without a claim",
      }).entry.claim,
    ).toBeUndefined();
    database.upsertWhiteboardEntry(agent, {
      key: "released",
      slot: "ready",
      summary: "released claim",
      claim: { repo, branch: "feat/released" },
    });
    for (let count = 0; count < 60; count++)
      database.upsertWhiteboardEntry(agent, {
        key: `ready-${count}`,
        slot: "ready",
        summary: "ready",
      });
    const ready = database.listWhiteboard("general").filter((entry) => entry.slot === "ready");
    expect(ready).toHaveLength(61);
    expect(ready.some((entry) => entry.key === "released")).toBe(true);
  });

  describe("cleanup of regenerable ignored files", () => {
    async function project() {
      writeFileSync(
        path.join(repo, ".gitignore"),
        "ignored\nnode_modules\ndist/\n*.tsbuildinfo\n.env\n/output/\n",
      );
      mkdirSync(path.join(repo, "packages", "lib"), { recursive: true });
      writeFileSync(path.join(repo, "packages", "lib", "package.json"), "{}\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "workspace");
      // 主目录装好的依赖：任务目录的软链指向这里，清理后必须原样还在
      mkdirSync(path.join(repo, "node_modules", "left-pad"), { recursive: true });
      writeFileSync(path.join(repo, "node_modules", "left-pad", "index.js"), "primary\n");
    }
    const primaryDependency = () => path.join(repo, "node_modules", "left-pad", "index.js");

    it("removes a merged checkout whose node_modules links to the primary checkout, keeping the primary's dependencies", async () => {
      await project();
      const { worktree } = await create();
      // 根目录整个软链到主目录；workspace 包下是真实目录，里面的条目软链到主目录（linked 模式）
      symlinkSync(path.join(repo, "node_modules"), path.join(worktree.path, "node_modules"));
      mkdirSync(path.join(worktree.path, "packages", "lib", "node_modules"));
      symlinkSync(
        path.join(repo, "node_modules", "left-pad"),
        path.join(worktree.path, "packages", "lib", "node_modules", "left-pad"),
      );
      mkdirSync(path.join(worktree.path, "packages", "lib", "dist"));
      writeFileSync(path.join(worktree.path, "packages", "lib", "dist", "index.js"), "built\n");
      writeFileSync(path.join(worktree.path, "packages", "lib", "tsconfig.tsbuildinfo"), "{}\n");
      const listed = (await manager.list(repo))[0];
      expect(listed).toMatchObject({ ignored: false, removable: true });
      expect(listed?.ignoredFiles).toBeUndefined();
      await manager.remove(repo, { path: worktree.path });
      expect(existsSync(worktree.path)).toBe(false);
      expect(existsSync(primaryDependency())).toBe(true);
      expect(await git(repo, "status", "--porcelain")).toBe("");
    });

    it("removes real node_modules directories at any depth together with the checkout", async () => {
      await project();
      const { worktree } = await create();
      for (const directory of ["node_modules/left-pad", "packages/lib/node_modules/.bin"]) {
        mkdirSync(path.join(worktree.path, directory), { recursive: true });
        writeFileSync(path.join(worktree.path, directory, "file"), "installed\n");
      }
      expect((await manager.list(repo))[0]).toMatchObject({ ignored: false, removable: true });
      await manager.remove(repo, { path: worktree.path });
      expect(existsSync(worktree.path)).toBe(false);
      expect(existsSync(primaryDependency())).toBe(true);
    });

    it("keeps protecting .env and other ignored files and lists exactly what blocks removal", async () => {
      await project();
      const { worktree } = await create();
      symlinkSync(path.join(repo, "node_modules"), path.join(worktree.path, "node_modules"));
      mkdirSync(path.join(worktree.path, "dist"));
      writeFileSync(path.join(worktree.path, "dist", "index.js"), "built\n");
      writeFileSync(path.join(worktree.path, ".env"), "TOKEN=secret\n");
      mkdirSync(path.join(worktree.path, "packages", "lib", "ignored"));
      writeFileSync(path.join(worktree.path, "packages", "lib", "ignored", "notes"), "local\n");
      expect((await manager.list(repo))[0]).toMatchObject({
        ignored: true,
        ignoredFiles: [".env", "packages/lib/ignored/"],
        removable: false,
      });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(existsSync(path.join(worktree.path, ".env"))).toBe(true);
      expect(existsSync(path.join(worktree.path, "node_modules"))).toBe(true);
      expect(existsSync(primaryDependency())).toBe(true);
    });

    describe("screenshots in output/", () => {
      const write = (worktree: string, file: string, content = "x") => {
        mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
        writeFileSync(path.join(worktree, file), content);
      };

      it("removes a merged checkout whose output/ only holds screenshots and recordings", async () => {
        await project();
        const { worktree } = await create();
        for (const file of [
          "output/after-light.png",
          "output/BEFORE.JPG",
          "output/narrow/after.webp",
          "output/flow.gif",
          "output/flow.mp4",
          "output/.DS_Store",
        ])
          write(worktree.path, file);
        const listed = (await manager.list(repo))[0];
        expect(listed).toMatchObject({ ignored: false, removable: true });
        expect(listed?.ignoredFiles).toBeUndefined();
        await manager.remove(repo, { path: worktree.path });
        expect(existsSync(worktree.path)).toBe(false);
      });

      it("lists exactly the non-screenshot files and keeps the checkout", async () => {
        await project();
        const { worktree } = await create();
        write(worktree.path, "output/after.png");
        write(worktree.path, "output/report.md", "# findings\n");
        write(worktree.path, "output/run/server.log");
        write(worktree.path, "output/run/shot.png");
        writeFileSync(path.join(worktree.path, ".env"), "TOKEN=secret\n");
        expect((await manager.list(repo))[0]).toMatchObject({
          ignored: true,
          ignoredFiles: [".env", "output/report.md", "output/run/server.log"],
          removable: false,
        });
        await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(existsSync(path.join(worktree.path, "output", "report.md"))).toBe(true);
        expect(existsSync(path.join(worktree.path, "output", "after.png"))).toBe(true);
      });

      it("treats a symlink inside output/ as blocking", async () => {
        await project();
        const { worktree } = await create();
        write(worktree.path, "output/after.png");
        symlinkSync(
          path.join(repo, "node_modules"),
          path.join(worktree.path, "output", "deps.png"),
        );
        expect((await manager.list(repo))[0]).toMatchObject({
          ignoredFiles: ["output/deps.png"],
          removable: false,
        });
      });

      it("does not follow a symlinked output/", async () => {
        await project();
        const { worktree } = await create();
        symlinkSync(path.join(repo, "node_modules"), path.join(worktree.path, "output"));
        expect((await manager.list(repo))[0]).toMatchObject({ removable: false });
        await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        expect(existsSync(primaryDependency())).toBe(true);
      });
    });
  });

  describe("dependencies", () => {
    async function nodeProject() {
      writeFileSync(path.join(repo, ".gitignore"), "ignored\nnode_modules\n");
      writeFileSync(path.join(repo, "package.json"), '{"name":"example"}\n');
      writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "node project");
    }

    it("installs dependencies for a new task line and lets Hive-installed ones be cleaned", async () => {
      await nodeProject();
      const prepare = vi.fn(async ({ worktree }: { worktree: string }) => {
        mkdirSync(path.join(worktree, "node_modules", "left-pad"), { recursive: true });
        return { state: "installed" as const, manager: "pnpm" as const, command: "pnpm install" };
      });
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        dependencies: { prepare },
      });
      const created = await create();
      expect(prepare).toHaveBeenCalledOnce();
      expect(prepare.mock.calls[0]![0]).toMatchObject({
        worktree: created.worktree.path,
        primary: repo,
        packageDirs: [""],
      });
      expect(created.dependencies).toMatchObject({ state: "installed", command: "pnpm install" });
      expect(created.dependencies?.message).toContain("依赖已装好");
      // 依赖是按锁文件装出来的，可以重建：不算要保护的忽略文件
      expect((await manager.list(repo))[0]).toMatchObject({
        ignored: false,
        removable: true,
        dependencies: { state: "installed" },
      });
      // 复用同一 slug 不再重装
      expect((await create()).dependencies?.state).toBe("installed");
      expect(prepare).toHaveBeenCalledOnce();
      // 别的忽略文件照旧保护
      writeFileSync(path.join(created.worktree.path, "ignored"), "private\n");
      expect((await manager.list(repo))[0]).toMatchObject({ ignored: true, removable: false });
      rmSync(path.join(created.worktree.path, "ignored"));
      await manager.remove(repo, { path: created.worktree.path });
      expect(existsSync(created.worktree.path)).toBe(false);
      expect(manager.dependencies(created.worktree.id)).toBeUndefined();
    });

    it("never cleans a checkout whose branch was switched, even with Hive-installed dependencies", async () => {
      await nodeProject();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        // 列表有 15 秒缓存，换分支不改登记分支的提交，这里直接看最新状态
        statusCacheMs: 0,
        dependencies: {
          prepare: async ({ worktree }: { worktree: string }) => {
            mkdirSync(path.join(worktree, "node_modules", "left-pad"), { recursive: true });
            return { state: "installed" as const, manager: "pnpm" as const, command: "pnpm i" };
          },
        },
      });
      const { worktree } = await create();
      expect((await manager.list(repo))[0]).toMatchObject({ ignored: false, removable: true });
      await git(worktree.path, "checkout", "-q", "-b", "feat/other-task");
      const listed = (await manager.list(repo))[0];
      expect(listed).toMatchObject({
        removable: false,
        dependencies: { state: "installed" },
        branchSwitched: { registered: worktree.branch, current: "feat/other-task" },
      });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toThrow();
      expect(existsSync(path.join(worktree.path, "node_modules", "left-pad"))).toBe(true);
    });

    it("does not protect node_modules the agent installed itself either", async () => {
      await nodeProject();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        dependencies: {
          prepare: async () => ({ state: "skipped" as const, reason: "present" }),
        },
      });
      const { worktree, dependencies } = await create();
      expect(dependencies?.message).toContain("已有 node_modules");
      mkdirSync(path.join(worktree.path, "node_modules"));
      writeFileSync(path.join(worktree.path, "node_modules", "data"), "x");
      expect((await manager.list(repo))[0]).toMatchObject({ ignored: false, removable: true });
    });

    it("returns while still installing, blocks cleanup until done and survives a restart", async () => {
      await nodeProject();
      let finish!: () => void;
      const done = new Promise<void>((resolve) => (finish = resolve));
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        dependencies: {
          waitMs: 20,
          prepare: async () => {
            await done;
            return { state: "installed" as const, manager: "pnpm" as const, command: "pnpm i" };
          },
        },
      });
      const { worktree, dependencies } = await create();
      expect(dependencies).toMatchObject({
        state: "preparing",
        command: "pnpm install --frozen-lockfile --prefer-offline",
      });
      expect((await manager.list(repo))[0]).toMatchObject({
        dependencies: { state: "preparing" },
        removable: false,
      });
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      // 另一个 Server 进程接手时，上一个没装完的不能一直挂着「准备中」
      const restarted = new WorktreeManager({ database, activeInvocations: () => [] });
      expect(restarted.dependencies(worktree.id)).toMatchObject({ state: "failed" });
      expect(restarted.dependencies(worktree.id)?.message).toContain("Server 重启");
      finish();
      await vi.waitFor(() => expect(manager.dependencies(worktree.id)?.state).toBe("installed"));
      expect((await manager.list(repo))[0]?.removable).toBe(true);
    });

    it("lists every workspace package directory and is off unless configured", async () => {
      await nodeProject();
      mkdirSync(path.join(repo, "packages", "lib"), { recursive: true });
      writeFileSync(path.join(repo, "packages", "lib", "package.json"), "{}\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "workspace package");
      const prepare = vi.fn<(input: { packageDirs: string[] }) => Promise<{ state: "installed" }>>(
        async () => ({ state: "installed" }),
      );
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        dependencies: { prepare },
      });
      await create();
      expect(prepare.mock.calls[0]![0]).toMatchObject({ packageDirs: ["", "packages/lib"] });
      const off = new WorktreeManager({
        database,
        activeInvocations: () => [],
        dependencies: false,
      });
      const other = await off.create(repo, agent, "Alice", [randomUUID()], { slug: "other" });
      expect(other.dependencies).toBeUndefined();
      expect(existsSync(path.join(other.worktree.path, "node_modules"))).toBe(false);
      // 不传就不准备：其余用例建任务线时不会真去装依赖
      const unset = new WorktreeManager({ database, activeInvocations: () => [] });
      const third = await unset.create(repo, agent, "Alice", [randomUUID()], { slug: "third" });
      expect(third.dependencies).toBeUndefined();
      expect(unset.dependencies(third.worktree.id)).toBeUndefined();
    });
  });

  it("discards an unmerged task line only after the owner confirms the exact commits", async () => {
    const audit = vi.fn();
    manager = new WorktreeManager({ database, activeInvocations: () => active, audit });
    const { worktree } = await create();
    await change(worktree, "first.txt", "feature\n");
    await change(worktree, "second.txt", "feature\n");
    // 合入前被变基、解过冲突：main 上的内容一样，但提交号和补丁都对不上
    writeFileSync(path.join(repo, "second.txt"), "conflict\n");
    await git(repo, "commit", "-am", "conflicting change on main");
    let [status] = await manager.list(repo);
    expect(status).toMatchObject({ merged: false, removable: false, discardable: true });
    const preview = await manager.discardPreview(repo, worktree.path);
    expect(preview).toMatchObject({
      headCommit: status!.headCommit,
      total: 2,
      commits: [{ subject: "change second.txt" }, { subject: "change first.txt" }],
    });
    // 有任务占用、有未跟踪文件：都不删
    active = ["task"];
    await expect(
      manager.discard(repo, {
        path: worktree.path,
        expectedCommit: preview.headCommit,
        confirmation: preview.confirmation,
        by: "x",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    active = [];
    writeFileSync(path.join(worktree.path, "notes.txt"), "draft\n");
    await expect(
      manager.discard(repo, {
        path: worktree.path,
        expectedCommit: preview.headCommit,
        confirmation: preview.confirmation,
        by: "x",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    rmSync(path.join(worktree.path, "notes.txt"));
    // 房主看过列表后分支又有了新提交：按看到的那个提交号拒绝
    await change(worktree, "third.txt", "late\n");
    await expect(
      manager.discard(repo, {
        path: worktree.path,
        expectedCommit: preview.headCommit,
        confirmation: preview.confirmation,
        by: "x",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
    expect(existsSync(worktree.path)).toBe(true);
    [status] = await manager.list(repo);
    const head = status!.headCommit!;
    const result = await manager.discard(repo, {
      path: worktree.path,
      expectedCommit: head,
      confirmation: (await manager.discardPreview(repo, worktree.path)).confirmation,
      by: "本机房主",
    });
    expect(result).toMatchObject({ removed: true, branchDeleted: true });
    expect(result.discarded).toHaveLength(3);
    expect(result.discarded[0]).toBe(head);
    expect(existsSync(worktree.path)).toBe(false);
    expect(await git(repo, "branch", "--list", worktree.branch)).toBe("");
    expect(await manager.list(repo)).toEqual([]);
    expect(audit).toHaveBeenCalledWith(
      expect.stringContaining("本机房主"),
      expect.objectContaining({
        worktreeId: worktree.id,
        branch: worktree.branch,
        by: "本机房主",
        discardedCommits: result.discarded.join(","),
      }),
    );
  });

  describe("discard confirmation covers exactly the previewed commits", () => {
    /** 任务分支有 A、H 两个提交，main 已含 A，所以预览只列 H。返回让 main 回到 A 之前的办法 */
    async function partlyMerged(format?: string) {
      if (format) {
        rmSync(repo, { recursive: true, force: true });
        mkdirSync(repo);
        await git(repo, "init", "-b", "main", `--ref-format=${format}`);
        await git(repo, "config", "user.email", "test@example.invalid");
        await git(repo, "config", "user.name", "Test");
        await git(repo, "config", "commit.gpgsign", "false");
        writeFileSync(path.join(repo, "first.txt"), "first\n");
        await git(repo, "add", ".");
        await git(repo, "commit", "-m", "initial");
      }
      const base = await git(repo, "rev-parse", "main");
      const { worktree: w } = await create();
      await change(w, "a.txt");
      await git(repo, "merge", "--ff-only", w.branch);
      await change(w, "h.txt");
      const preview = await manager.discardPreview(repo, w.path);
      expect(preview).toMatchObject({ total: 1, commits: [{ subject: "change h.txt" }] });
      const discard = ({ headCommit, confirmation }: Partial<WorktreeDiscardPreview> = preview) =>
        manager.discard(repo, {
          path: w.path,
          expected: manager.allRecords()[0]!,
          expectedCommit: headCommit!,
          confirmation,
          by: "Alice",
        });
      const intact = async () => {
        expect(existsSync(path.join(w.path, "h.txt"))).toBe(true);
        expect(await git(repo, "rev-parse", w.branch)).toBe(preview.headCommit);
      };
      return {
        w,
        base,
        preview,
        discard,
        intact,
        rollback: () => git(repo, "reset", "--hard", base),
      };
    }
    /** 动手删除前冒出一个临时文件，删除停下；随后把文件移走 */
    async function failOnce(w: ManagedWorktree, attempt: () => Promise<unknown>) {
      const file = path.join(w.path, "late.txt");
      const internals = manager as unknown as { save: (record: ManagedWorktree) => void };
      const save = internals.save.bind(manager);
      const spy = vi.spyOn(internals, "save").mockImplementation((record) => {
        save(record);
        if (record.phase === "removing") writeFileSync(file, "keep");
      });
      await expect(attempt()).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
        message: expect.stringContaining(file),
      });
      spy.mockRestore();
      rmSync(file);
    }
    const stale = {
      code: "WORKTREE_UNSAFE",
      message: expect.stringContaining("重新点「丢弃并删除」"),
    };

    it.each(["same process", "after a restart"])(
      "rejects an earlier confirmation once a discard failed and main moved back (%s)",
      async (when) => {
        const { w, preview, discard, intact, rollback } = await partlyMerged();
        await failOnce(w, discard);
        await rollback();
        if (when === "after a restart")
          manager = new WorktreeManager({ database, activeInvocations: () => active });
        await expect(discard()).rejects.toMatchObject(stale);
        await intact();
        const next = await manager.discardPreview(repo, w.path);
        expect(next.total).toBe(2);
        expect(next.confirmation).not.toBe(preview.confirmation);
        const result = await discard(next);
        expect(result).toMatchObject({ removed: true, branchDeleted: true });
        expect(result.discarded).toHaveLength(2);
        expect(existsSync(w.path)).toBe(false);
      },
    );

    it("rejects an earlier confirmation after a failed discard even if the commits are unchanged", async () => {
      const { w, discard, intact } = await partlyMerged();
      await failOnce(w, discard);
      await expect(discard()).rejects.toMatchObject(stale);
      await intact();
      await expect(discard(await manager.discardPreview(repo, w.path))).resolves.toMatchObject({
        branchDeleted: true,
      });
    });

    it("rejects the first discard when main moved back after the preview, or without a confirmation", async () => {
      const { discard, intact, rollback, preview } = await partlyMerged();
      await expect(discard({ headCommit: preview.headCommit })).rejects.toMatchObject(stale);
      await rollback();
      await expect(discard()).rejects.toMatchObject(stale);
      await intact();
      expect(manager.allRecords()[0]).toMatchObject({ phase: "ready" });
      expect(manager.allRecords()[0]?.discardRevision).toBeUndefined();
    });

    it("refuses to discard a directory with submodules without marking it as failed", async () => {
      const { w, discard } = await partlyMerged();
      await addSubmodule(w);
      const preview = await manager.discardPreview(repo, w.path);
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(discard(preview)).rejects.toThrow("子模块");
      expect(existsSync(path.join(w.path, "sub/first.txt"))).toBe(true);
      expect(await git(repo, "rev-parse", w.branch)).toBe(preview.headCommit);
      const [record] = manager.allRecords();
      expect(record).toMatchObject({ phase: "ready" });
      expect(record!.discardFailed).toBeUndefined();
      expect(record!.discardRevision).toBeUndefined();
    });

    it("keeps a confirmation valid when main only moves forward", async () => {
      const { discard } = await partlyMerged();
      writeFileSync(path.join(repo, "unrelated.txt"), "main\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "unrelated");
      const result = await discard();
      expect(result.discarded).toHaveLength(1);
      expect(result.branchDeleted).toBe(true);
    });

    it.each(["moves back", "is locked"])(
      "deletes nothing when main %s right before removal",
      async (condition) => {
        const { w, discard, intact, rollback } = await partlyMerged();
        const lock = path.join(w.commonDir, "refs/heads/main.lock");
        const internals = manager as unknown as {
          changes: (dir: string, ...args: unknown[]) => Promise<unknown>;
        };
        const changes = internals.changes.bind(manager);
        const spy = vi.spyOn(internals, "changes").mockImplementation(async (dir, ...args) => {
          const result = await changes(dir, ...args);
          // 第三个参数只在删除前的最后一次核对时为 true
          if (args[1] === true) {
            if (condition === "is locked") writeFileSync(lock, "");
            else await rollback();
          }
          return result;
        });
        await expect(discard()).rejects.toMatchObject(stale);
        spy.mockRestore();
        rmSync(lock, { force: true });
        await intact();
        expect(manager.allRecords()[0]?.phase).toBe("ready");
      },
    );

    it("holds main while discarding so it cannot move back halfway", async () => {
      const { w, base, discard } = await partlyMerged();
      const internals = manager as unknown as { save: (record: ManagedWorktree) => void };
      const save = internals.save.bind(manager);
      let refused = false;
      const spy = vi.spyOn(internals, "save").mockImplementation((record) => {
        save(record);
        if (record.phase !== "removing") return;
        try {
          execFileSync("git", ["-C", repo, "update-ref", "refs/heads/main", base], {
            stdio: "ignore",
          });
        } catch {
          refused = true;
        }
      });
      await expect(discard()).resolves.toMatchObject({ branchDeleted: true });
      spy.mockRestore();
      expect(refused).toBe(true);
      expect(existsSync(w.path)).toBe(false);
      expect(existsSync(path.join(w.commonDir, "refs/heads/main.lock"))).toBe(false);
    });

    it("still deletes the branch in a reftable repository", async () => {
      const { w, discard } = await partlyMerged("reftable");
      const result = await discard();
      expect(result).toMatchObject({ removed: true, branchDeleted: true });
      expect(result.branchErrorText).toBeUndefined();
      expect(result.branchError).toBeUndefined();
      expect(await git(repo, "branch", "--list", w.branch)).toBe("");
    });
  });

  it("does not offer discarding for merged task lines", async () => {
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--no-edit", worktree.branch);
    const [status] = await manager.list(repo);
    expect(status).toMatchObject({ merged: true, removable: true, discardable: false });
    await expect(
      manager.discard(repo, {
        path: worktree.path,
        expectedCommit: status!.headCommit!,
        confirmation: (await manager.discardPreview(repo, worktree.path)).confirmation,
        by: "x",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNSAFE" });
  });

  describe("background scan", () => {
    it("does not poll a vanished registration or an unmerged checkout for file changes", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree: gone } = await create();
      await git(repo, "worktree", "remove", gone.path);
      await git(repo, "branch", "-d", gone.branch);
      const { worktree } = await manager.create(repo, agent, "Alice", [], { slug: "working" });
      await change(worktree);
      const status = vi.spyOn(manager, "status");
      await manager.scan();
      await manager.scan();
      expect(status).not.toHaveBeenCalled();
      expect(manager.allRecords()).toHaveLength(2);
      expect(manager.roomBatches("general")).toEqual([]);

      // 即使只有目标分支前进，也必须立即看磁盘；未合入时已有的文件不能漏掉。
      const draft = path.join(worktree.path, "draft.txt");
      writeFileSync(draft, "keep");
      await git(repo, "merge", "--ff-only", worktree.branch);
      await manager.scan();
      expect(status.mock.calls.map(([record]) => record.id)).toEqual([worktree.id]);
      expect(manager.roomBatches("general")).toEqual([]);
      rmSync(draft);
      await manager.scan();
      const [batch] = manager.roomBatches("general");
      expect(batch?.items).toMatchObject([{ id: worktree.id }]);
      await change(worktree, "second.txt");
      await manager.scan();
      expect(manager.cleanupBatch(batch!.id)?.state).toBe("expired");
      expect(
        (await manager.list(repo, { fresh: true })).find((s) => s.worktree.id === gone.id),
      ).toMatchObject({ missing: true });
      await manager.remove(repo, { path: gone.path });
      expect(manager.allRecords().map((r) => r.id)).toEqual([worktree.id]);
    });

    it("rechecks remote and local targets independently and still checks hidden changes", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      await change(worktree);
      const remote = "refs/remotes/origin/main";
      await git(repo, "update-ref", remote, worktree.baseCommit);
      const notice = () => manager.roomCleanupNotice("general").cleanupBatch;
      await manager.scan();
      expect(notice()).toBeNull();

      await git(repo, "update-ref", remote, worktree.branch);
      await manager.scan();
      const original = notice();
      expect(original?.count).toBe(1);
      await git(worktree.path, "update-index", "--assume-unchanged", "first.txt");
      writeFileSync(path.join(worktree.path, "first.txt"), "keep");
      await manager.scan();
      expect(notice()).toBeNull();
      expect(manager.requestCleanup(original!.id, "Alice")).toBe(false);

      await git(worktree.path, "update-index", "--no-assume-unchanged", "first.txt");
      await git(worktree.path, "restore", "first.txt");
      await git(repo, "update-ref", remote, worktree.baseCommit);
      await manager.scan();
      expect(notice()).toBeNull();
      await git(repo, "merge", "--ff-only", worktree.branch);
      await manager.scan();
      expect(notice()?.count).toBe(1);
      expect(notice()?.id).not.toBe(original!.id);
    });

    it("checks switched branches even after caching a negative merge result", async () => {
      const { worktree } = await create();
      await change(worktree);
      await manager.scan();
      await git(worktree.path, "switch", "-c", "other");
      await manager.scan();
      expect(database.listWhiteboard("general")[0]).toMatchObject({
        key: `worktree:${worktree.id}`,
        slot: "blocked",
      });
      await git(repo, "merge", "--ff-only", worktree.branch);
      await manager.scan();
      expect(existsSync(worktree.path)).toBe(true);
      expect(manager.roomBatches("general")).toEqual([]);
    });

    it("checks linked checkout pointers on every scan and uses Git for other layouts and removal", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      const link = path.join(worktree.path, ".git");
      const own = await git(worktree.path, "rev-parse", "--absolute-git-dir");
      const record = vi.spyOn(slowOps, "record");
      onTestFinished(() => {
        record.mockRestore();
      });
      const calls = () =>
        record.mock.calls
          .map(([entry]) => entry)
          .filter((entry) => entry.kind === "git" && entry.repo === worktree.path)
          .map((entry) => entry.name)
          .sort();
      await manager.scan();
      const standard = path.join(worktree.commonDir, "worktrees", path.basename(worktree.path));
      const conventional =
        readFileSync(link, "utf8") === `gitdir: ${standard}\n` &&
        readFileSync(path.join(own, "commondir"), "utf8") === "../..\n";
      // status 和隐藏改动检查并发。优化只应省略常规布局的 rev-parse。
      const checks = ["git ls-files", "git status"];
      const full = ["git rev-parse", ...checks].sort();
      expect(calls()).toEqual(conventional ? checks : full);

      const original = readFileSync(link);
      const relative = path.relative(worktree.path, own).split(path.sep).join("/");
      writeFileSync(link, `gitdir: ${relative}\n`);
      record.mockClear();
      await manager.scan();
      expect(calls()).toEqual(full);
      expect(manager.roomCleanupNotice("general").cleanupBatch?.count).toBe(1);
      writeFileSync(link, original);
      writeFileSync(path.join(worktree.path, "new.txt"), "keep");
      record.mockClear();
      await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
      });
      expect(calls()).toEqual(full);
    });

    it("retries a failed merge check and retires the old notice when the target rolls back", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      await change(worktree);
      await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", "HEAD");
      vi.spyOn(
        manager as unknown as { mergedInto: () => Promise<unknown> },
        "mergedInto",
      ).mockRejectedValueOnce(new Error("temporary failure"));
      const notice = () => manager.roomCleanupNotice("general").cleanupBatch;
      await manager.scan();
      expect(notice()).toBeNull();
      await manager.scan();
      const batch = notice();
      expect(batch?.count).toBe(1);
      await git(repo, "update-ref", "refs/heads/main", worktree.baseCommit, head);
      await manager.scan();
      expect(notice()).toBeNull();
      await git(repo, "update-ref", "refs/heads/main", head, worktree.baseCommit);
      await manager.scan();
      expect(notice()?.count).toBe(1);
      expect(notice()?.id).not.toBe(batch!.id);
      expect(manager.requestCleanup(batch!.id, "Alice")).toBe(false);
    });

    it("does not announce a merge if the checkout moved after reading the snapshot", async () => {
      const onMerged = vi.fn();
      manager = new WorktreeManager({ database, activeInvocations: () => [], onMerged });
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      await change(worktree);
      await git(repo, "merge", "--ff-only", worktree.branch);
      const status = manager.status.bind(manager);
      vi.spyOn(manager, "status").mockImplementationOnce(async (...args) => {
        await change(worktree, "second.txt");
        return status(...args);
      });
      await manager.scan();
      expect(onMerged).not.toHaveBeenCalled();
      expect(manager.roomBatches("general")).toEqual([]);
      await git(repo, "merge", "--ff-only", worktree.branch);
      await manager.scan();
      expect(onMerged).toHaveBeenCalledWith(worktree, await git(repo, "rev-parse", "HEAD"), true);
      expect(manager.roomCleanupNotice("general").cleanupBatch?.count).toBe(1);
    });

    it("rechecks files, merge notifications and occupancy without repeating unchanged notices", async () => {
      const onMerged = vi.fn();
      const onCleanup = vi.fn();
      manager = new WorktreeManager({
        database,
        activeInvocations: () => active,
        onMerged,
        onCleanup,
      });
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      await change(worktree);
      await git(repo, "merge", "--ff-only", worktree.branch);
      const head = await git(repo, "rev-parse", "HEAD");
      const notice = () => manager.roomCleanupNotice("general").cleanupBatch;
      await manager.scan();
      let batch = notice();
      expect(batch?.count).toBe(1);
      for (const file of ["first.txt", "new.txt", "ignored"]) {
        writeFileSync(path.join(worktree.path, file), "private");
        await manager.scan();
        expect(notice(), file).toBeNull();
        expect(onMerged).toHaveBeenLastCalledWith(worktree, head, file === "ignored");
        await expect(manager.remove(repo, { path: worktree.path })).rejects.toMatchObject({
          code: "WORKTREE_UNSAFE",
        });
        if (file === "first.txt") await git(worktree.path, "restore", file);
        else rmSync(path.join(worktree.path, file));
        await manager.scan();
        expect(onMerged).toHaveBeenLastCalledWith(worktree, head, true);
        expect(notice()?.count).toBe(1);
        expect(notice()?.id).not.toBe(batch!.id);
        expect(manager.requestCleanup(batch!.id, "Alice")).toBe(false);
        batch = notice();
        await manager.scan();
        expect(notice()).toEqual(batch);
      }
      active = [randomUUID()];
      expect(notice()).toBeNull();
      active = [];
      expect(notice()).toEqual(batch);
      expect(onCleanup.mock.calls.map(([event]) => event.state)).toEqual([
        "available",
        "expired",
        "available",
        "expired",
        "available",
        "expired",
        "available",
      ]);
    });

    it("keeps a previously dirty item out of the original batch after it becomes clean again", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree: first } = await create();
      const { worktree: second } = await manager.create(repo, agent, "Alice", [], {
        slug: "second",
      });
      await manager.scan();
      const [original] = manager.roomBatches("general");
      expect(original?.items).toHaveLength(2);
      const draft = path.join(second.path, "draft.txt");
      writeFileSync(draft, "keep");
      await manager.scan();
      expect(manager.roomCleanupNotice("general").cleanupBatch).toEqual({
        id: original!.id,
        count: 1,
      });
      rmSync(draft);
      await manager.scan();
      expect(manager.requestCleanup(original!.id, "Alice")).toBe(true);
      await manager.scan();
      expect(existsSync(first.path)).toBe(false);
      expect(existsSync(second.path)).toBe(true);
      expect(manager.roomBatches("general")).toMatchObject([{ items: [{ id: second.id }] }]);
    });

    it("withdraws locked and replaced checkouts but keeps a batch across transient read failures", async () => {
      manager.setAutoCleanup("general", false);
      const { worktree } = await create();
      const marker = path.join(
        await git(worktree.path, "rev-parse", "--absolute-git-dir"),
        "superhive-id",
      );
      const notice = () => manager.roomCleanupNotice("general").cleanupBatch;
      await manager.scan();
      const original = notice();
      expect(original?.count).toBe(1);
      vi.spyOn(
        manager as unknown as { changes: () => Promise<unknown> },
        "changes",
      ).mockRejectedValueOnce(new Error("temporary read failure"));
      await manager.scan();
      expect(notice()).toEqual(original);
      await manager.scan();
      expect(notice()).toEqual(original);
      await git(repo, "worktree", "lock", worktree.path);
      await manager.scan();
      expect(notice()).toBeNull();
      await git(repo, "worktree", "unlock", worktree.path);
      await manager.scan();
      const next = notice();
      expect(next?.count).toBe(1);
      expect(manager.requestCleanup(original!.id, "Alice")).toBe(false);
      writeFileSync(marker, randomUUID());
      await manager.scan();
      expect(notice()).toBeNull();
      expect(manager.requestCleanup(next!.id, "Alice")).toBe(false);
      expect(existsSync(worktree.path)).toBe(true);
    });
  });

  it("reads cleanup notices from SQLite without spawning git and refreshes cache when fresh=true", async () => {
    manager.setAutoCleanup("general", false);
    const { worktree } = await create();
    await change(worktree);
    await git(repo, "merge", "--ff-only", worktree.branch);
    await manager.scan();
    const notice = manager.roomCleanupNotice("general");
    expect(notice).toMatchObject({
      autoCleanup: false,
      cleanupBatch: { id: expect.any(String), count: 1 },
    });
    // 默认 list 命中缓存；磁盘新增未跟踪文件后，fresh=true 立即绕过缓存反映最新状态
    expect((await manager.list(repo))[0]?.untracked).toBe(false);
    writeFileSync(path.join(worktree.path, "fresh-untracked.txt"), "hello\n");
    expect((await manager.list(repo))[0]?.untracked).toBe(false);
    expect((await manager.list(repo, { fresh: true }))[0]?.untracked).toBe(true);
  });

  it("shares target file-set cache across multiple unmerged branches and ignores empty commits", async () => {
    const first = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "branch-a" });
    const second = await manager.create(repo, agent, "Alice", [randomUUID()], { slug: "branch-b" });
    await change(first.worktree, "first.txt", "branch-a\n");
    await git(second.worktree.path, "commit", "--allow-empty", "-m", "empty commit");
    writeFileSync(path.join(repo, "main-only.txt"), "main\n");
    await git(repo, "add", "main-only.txt");
    await git(repo, "commit", "-m", "main change");

    const statuses = await manager.list(repo);
    expect(statuses.find((s) => s.worktree.id === first.worktree.id)?.merged).toBe(false);
    expect(statuses.find((s) => s.worktree.id === second.worktree.id)?.merged).toBe(false);
  });
});

describe("screenshotArtifact", () => {
  it("accepts images, recordings and Finder metadata only", () => {
    for (const name of [
      "a.png",
      "B.JPEG",
      "c.jpg",
      "d.webp",
      "e.gif",
      "f.mp4",
      "g.webm",
      ".DS_Store",
    ])
      expect(screenshotArtifact(name)).toBe(true);
    for (const name of [
      "notes.md",
      "run.log",
      "data.json",
      "shot.png.txt",
      "png",
      "compare.html",
      "x.svg",
    ])
      expect(screenshotArtifact(name)).toBe(false);
  });
});

describe("blockingIgnored", () => {
  it("skips dependencies, build output and directories that only contain them", () => {
    expect(
      blockingIgnored([
        "node_modules",
        "apps/web/node_modules/",
        "apps/web/dist/",
        "apps/web/tsconfig.tsbuildinfo",
        "apps/docs/.astro/",
        "coverage/",
        "tools/",
        "tools/a/",
        "tools/a/node_modules/",
        ".env",
        "output/",
        "apps/server/.env.local",
      ]),
    ).toEqual([".env", "output/", "apps/server/.env.local"]);
  });
});

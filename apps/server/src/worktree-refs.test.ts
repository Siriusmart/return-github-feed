import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removalBranchState } from "./worktree-refs.js";
import { worktreeGit } from "./worktrees.js";

describe("removalBranchState", () => {
  let repo: string;
  const ref = "refs/heads/task";
  const file = () => path.join(repo, ".git", ref);
  const git = async (...args: string[]) => {
    const result = await worktreeGit(repo, args);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commit = () =>
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "test",
    );
  const state = (head: string, runner = worktreeGit) =>
    removalBranchState(repo, "task", head, runner);
  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "hive-removal-ref-"));
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it.for(["files", "sha256", "reftable"])(
    "distinguishes missing, retained and changed branches (%s)",
    async (format, context) => {
      const args =
        format === "sha256"
          ? ["--object-format=sha256"]
          : format === "reftable"
            ? ["--ref-format=reftable"]
            : [];
      const init = await worktreeGit(repo, ["init", "-b", "main", ...args]);
      if (format !== "files" && init.code !== 0) return context.skip();
      expect(init.code).toBe(0);
      await commit();
      const head = await git("rev-parse", "HEAD");
      expect(await state(head)).toBe("absent");
      await git("branch", "task", head);
      expect(await state(head)).toBe("retained");
      await git("pack-refs", "--all");
      expect(await state(head)).toBe("retained");
      await commit();
      await git("branch", "-f", "task", "HEAD");
      expect(await state(head)).toBe("unknown");
      expect(await removalBranchState(repo, "task", null, worktreeGit)).toBe("retained");
      await git("branch", "-d", "task");
      expect(await state(head)).toBe("absent");
      await git("symbolic-ref", ref, "refs/heads/missing");
      expect(await state(head)).toBe("unknown");
    },
  );

  it.each([false, true])(
    "keeps ambiguous and invalid refs for review (legacy Git %s)",
    async (legacy) => {
      await git("init", "-b", "main");
      await commit();
      const head = await git("rev-parse", "HEAD");
      const runner: typeof worktreeGit = async (cwd, args) => {
        if (legacy && args.includes("--exists"))
          return { code: 129, stdout: "", stderr: "unsupported option" };
        if (legacy && args.includes("--show-ref-format"))
          return { code: 0, stdout: `--show-ref-format\n${path.join(repo, ".git")}\n`, stderr: "" };
        return worktreeGit(cwd, args);
      };
      expect(await state(head, runner)).toBe("absent");
      await git("branch", "task", head);
      await git("pack-refs", "--all");
      expect(await state(head, runner)).toBe("retained");
      for (const contents of [
        "",
        "bad\n",
        "0".repeat(head.length),
        "ref: refs/heads/missing\n",
        "ref: refs/heads/main\n",
      ]) {
        writeFileSync(file(), contents);
        expect(await state(head, runner), contents).toBe("unknown");
      }
      await expect(removalBranchState(repo, "../bad", head, runner)).resolves.toBe("unknown");
      expect(
        await state(head, async () => {
          throw new Error("timeout");
        }),
      ).toBe("unknown");
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not release an unreadable ref or a dangling filesystem symlink",
    async () => {
      await git("init", "-b", "main");
      await commit();
      const head = await git("rev-parse", "HEAD");
      symlinkSync("missing", file());
      expect(await state(head)).toBe("unknown");
      rmSync(file());
      if (process.getuid?.() !== 0) {
        writeFileSync(file(), head);
        chmodSync(file(), 0);
        expect(await state(head)).toBe("unknown");
      }
    },
  );
});

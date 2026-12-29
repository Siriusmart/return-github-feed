import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unmatchedOnTarget } from "./worktree-content.js";
import { worktreeGit } from "./worktrees.js";

vi.setConfig({ testTimeout: 20_000 });

describe("unmatchedOnTarget", () => {
  let repo: string;
  const git = async (...args: string[]) => {
    const result = await worktreeGit(repo, args);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const write = async (file: string, content: string | Buffer, message = `change ${file}`) => {
    writeFileSync(path.join(repo, file), content);
    await git("add", "-A");
    await git("commit", "-m", message);
  };
  const check = async (branch = "feature") =>
    unmatchedOnTarget(
      repo,
      { name: "main", commit: await git("rev-parse", "main") },
      await git("rev-parse", branch),
      worktreeGit,
    );

  beforeEach(async () => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-content-")));
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await git("config", "commit.gpgsign", "false");
    await write("list.txt", "alpha\nomega\n");
    await git("checkout", "-q", "-b", "feature");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("finds every change after a conflicted merge, even once main rewrote those lines", async () => {
    await write("list.txt", "alpha\nfrom feature\nomega\n");
    await write("new.txt", "brand new\n");
    await git("checkout", "-q", "main");
    await write("list.txt", "alpha\nfrom main\nomega\n");
    // 解冲突时两边都留下：提交和补丁都对不上，但每一行都在
    writeFileSync(path.join(repo, "new.txt"), "brand new\n");
    await write("list.txt", "alpha\nfrom main\nfrom feature\nomega\n", "integrate");
    expect(await check()).toEqual({ target: "main", total: 0, files: [], omitted: 0 });
    await write("list.txt", "rewritten\n");
    expect(await check()).toMatchObject({ total: 0 });
  });

  it("looks at main right after the branch ended, not only at its latest commits", async () => {
    await write("list.txt", "alpha\nfrom feature\nomega\n");
    await git("checkout", "-q", "main");
    await write("list.txt", "alpha\nfrom main\nfrom feature\nomega\n", "integrate");
    const start = Number(await git("log", "-1", "--format=%ct"));
    const later = Array.from({ length: 90 }, (_, index) =>
      [
        "commit refs/heads/main",
        `committer Test <test@example.invalid> ${start + 100 * (index + 1)} +0000`,
        "data 1",
        "x",
        ...(index ? [] : ["from refs/heads/main^0"]),
        "M 100644 inline list.txt",
        `data ${String(index).length + 8}`,
        `rewrite ${index}`,
        "",
      ].join("\n"),
    ).join("");
    expect(await worktreeGit(repo, ["fast-import", "--quiet"], later)).toMatchObject({ code: 0 });
    expect(await check()).toMatchObject({ total: 0 });
  });

  it("lists what is missing: added lines, removed lines, whole files and binaries", async () => {
    await write("list.txt", "alpha\nkept\nlost one\nlost two\n");
    await write("gone.txt", "never merged\n");
    await write("empty.txt", "");
    await write("logo.bin", Buffer.from([0, 1, 2, 0xff]));
    expect(await check()).toMatchObject({ total: 7 });
    await git("checkout", "-q", "main");
    await write("list.txt", "alpha\nkept\nomega\n");
    expect(await check()).toEqual({
      target: "main",
      // 两行没加上，omega 没删掉
      total: 6,
      files: [
        { path: "list.txt", lines: 3 },
        { path: "empty.txt", lines: 1 },
        { path: "gone.txt", lines: 1 },
        { path: "logo.bin", lines: 1 },
      ],
      omitted: 0,
    });
  });

  it("reports nothing instead of guessing when there is no change or the text can't be compared", async () => {
    expect(await check()).toBeUndefined();
    // git 当成文本、但不是 UTF-8
    await write("legacy.txt", Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    expect(await check()).toBeUndefined();
  });
});

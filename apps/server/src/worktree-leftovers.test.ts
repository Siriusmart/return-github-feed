import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLocalOnly, scanLeftovers } from "./worktree-leftovers.js";

describe("scanLeftovers", () => {
  let root: string;
  const write = (file: string, content = "x") => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const scan = async (entries: string[]) => {
    const result = await scanLeftovers(root, entries);
    if (!result.ok) throw new Error(result.reason);
    return result.leftovers;
  };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-leftovers-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("folds directories, counts what is inside and singles out local settings at any depth", async () => {
    write("dev.log", "12345");
    write("out/app/main.js", "123");
    write("out/app/config/.env.production", "KEY=1");
    write(".env", "A=1");
    const outside = path.join(root, "outside");
    write("outside/private.txt", "secret");
    symlinkSync(outside, path.join(root, "out", "link"));
    const result = await scan(["out/", "dev.log", ".env"]);
    expect(result).toMatchObject({
      items: [
        { path: ".env", files: 1, bytes: 3 },
        { path: "dev.log", files: 1, bytes: 5 },
        // 软链只算链接本身，不进去数
        { path: "out/", files: 3 },
      ],
      files: 5,
      omitted: 0,
      sensitive: [".env", "out/app/config/.env.production"],
      sensitiveOmitted: 0,
    });
  });

  it("changes the confirmation when a file is added, removed, edited or replaced", async () => {
    write("logs/a.log", "one");
    write("logs/b.log", "two");
    const seen = new Set([(await scan(["logs/"])).confirmation]);
    expect((await scan(["logs/"])).confirmation).toBe([...seen][0]);
    const step = async (change: () => void) => {
      change();
      seen.add((await scan(["logs/"])).confirmation);
    };
    await step(() => write("logs/c.log"));
    await step(() => write("logs/a.log", "one more"));
    await step(() => rmSync(path.join(root, "logs/b.log")));
    await step(() => utimesSync(path.join(root, "logs/a.log"), 1, 1));
    await step(() => mkdirSync(path.join(root, "logs/empty")));
    expect(seen.size).toBe(6);
  });

  it("refuses directories that hold another git repository", async () => {
    write("vendor/tool/.git/HEAD", "ref: refs/heads/main");
    write("nested/.git", "gitdir: elsewhere");
    expect(await scanLeftovers(root, ["vendor/"])).toEqual({
      ok: false,
      reason: "repository",
      path: "vendor/tool",
    });
    expect(await scanLeftovers(root, ["nested/"])).toMatchObject({ reason: "repository" });
  });

  it("knows secrets, local settings and databases from logs and samples", () => {
    for (const name of [".env", "a/.env.local", ".claude/settings.local.json", "local.properties"])
      expect([name, isLocalOnly(name)]).toEqual([name, true]);
    for (const name of ["data/hive.db", "x.sqlite3", ".envrc", "certs/dev.pem"])
      expect([name, isLocalOnly(name)]).toEqual([name, true]);
    for (const name of [".env.example", "dev.log", "out/Hive.dmg", "localize.ts"])
      expect([name, isLocalOnly(name)]).toEqual([name, false]);
  });
});

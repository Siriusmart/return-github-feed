import { afterEach, describe, it, expect, vi } from "vitest";
import { GithubConnections } from "./github-connections.js";
import { HiveDatabase } from "./database.js";
import type { FetchFn } from "./proxy-fetch.js";
import { connectGithubSchema } from "@superhive/protocol";

const repo = { id: 456, full_name: "Org/Repo", private: false };
const cleanup: HiveDatabase[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!.close();
});
function setup() {
  const db = new HiveDatabase(":memory:");
  cleanup.push(db);
  const fetch = vi.fn<FetchFn>(async () => Response.json(repo));
  const revoke = vi.fn();
  const github = new GithubConnections(db, fetch, revoke);
  const a = { id: "general", createdAt: db.getRoom("general")!.createdAt };
  const b = { id: "dev", createdAt: db.createRoom({ id: "dev" }).createdAt };
  return { github, fetch, revoke, db, a, b };
}

describe("GitHub connections", () => {
  it("requires explicit rooms and a plain owner/repo without credentials or path traversal", () => {
    const { a } = setup();
    for (const repository of [
      "me/..",
      "me/.",
      "me/%2e",
      "me/repo?a",
      "me/repo#x",
      "https://github.com/me/repo",
      "token@me/repo",
      "me-/repo",
      "me/repo/x",
    ]) {
      expect(connectGithubSchema.safeParse({ repository, rooms: [a] }).success).toBe(false);
    }
    for (const rooms of [[], [a, a]])
      expect(connectGithubSchema.safeParse({ repository: "me/repo", rooms }).success).toBe(false);
  });

  it("checks public identity, rejects redirects and suppresses upstream error details", async () => {
    const { github, fetch, a } = setup();
    for (const response of [
      Response.json({ ...repo, private: true }),
      Response.json({ ...repo, visibility: "internal" }),
      Response.json({ ...repo, full_name: "other/repo" }),
      Response.json({ ...repo, id: 0 }),
      new Response("secret", { status: 403 }),
      new Response(null, { status: 301 }),
    ]) {
      fetch.mockResolvedValueOnce(response);
      await expect(github.connect("org/repo", [a])).rejects.toThrow("无法验证公开仓库");
    }
    expect(github.list()).toEqual([]);
    expect(
      fetch.mock.calls.every(
        ([url, init]) =>
          url === "https://api.github.com/repos/org/repo" &&
          init?.redirect === "error" &&
          !init.headers?.Authorization,
      ),
    ).toBe(true);
  });

  it("preserves unchanged grants and only revokes removed IDs, even on disconnect", async () => {
    const { github, revoke, a, b, fetch } = setup();
    const c = await github.connect("org/repo", [a]);
    expect(github.list()).toEqual([
      { ...c, repository: "Org/Repo", repositoryId: 456, rooms: [a] },
    ]);
    expect(github.inRoom(b.id)).toEqual([]);
    const grant = github.grantFor(a.id, "ORG/repo")!;
    expect(grant.repositoryId).toBe(456);
    expect(github.grantFor(a.id, "other/repo")).toBeUndefined();
    await expect(github.connect("Org/Repo", [b])).rejects.toThrow("已连接");
    fetch.mockResolvedValueOnce(Response.json({ ...repo, full_name: "org/new" }));
    await expect(github.connect("org/new", [b])).rejects.toThrow("已连接");
    github.update(c.id, [a, b]);
    expect(github.isActive(grant.id)).toBe(true);
    expect(revoke).not.toHaveBeenCalled();
    const second = github.inRoom(b.id)[0]!;
    github.update(c.id, [b]);
    expect(revoke).toHaveBeenCalledWith([grant.id]);
    expect(github.inRoom(a.id)).toEqual([]);
    expect(github.isActive(second.id)).toBe(true);
    github.update(c.id, null);
    expect(revoke).toHaveBeenLastCalledWith([second.id]);
    expect(github.isActive(second.id)).toBe(false);
    expect(github.list()).toEqual([]);
  });

  it("does not revoke anything on a stale edit, or grant archived rooms", async () => {
    const { github, db, a, b, revoke } = setup();
    const c = await github.connect("org/repo", [a]);
    db.connection().prepare("UPDATE rooms SET archived_at='archived' WHERE id=?").run(b.id);
    expect(() => github.update(c.id, [b])).toThrow("变更");
    expect(revoke).not.toHaveBeenCalled();
    expect(github.list()[0]!.rooms).toEqual([a]);
  });

  it("does not grant a recreated room or persist a partial connection on stale input", async () => {
    const { github, db, a, b } = setup();
    const c = await github.connect("Org/Repo", [b]);
    const grant = github.inRoom(b.id)[0]!;
    db.connection().prepare("DELETE FROM rooms WHERE id=?").run(b.id);
    db.createRoom({ id: b.id });
    expect(github.isActive(grant.id)).toBe(false);
    expect(github.inRoom(b.id)).toEqual([]);
    github.update(c.id, null);
    await expect(github.connect("Org/Repo", [a, { ...b, createdAt: "stale" }])).rejects.toThrow(
      "变更",
    );
    expect(github.list()).toEqual([]);
  });
});

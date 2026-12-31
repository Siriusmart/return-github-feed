// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serverText,
  zhText,
  type ManualWorktreePreview,
  type WireServerText,
} from "@superhive/protocol";
import { getLocalePreference, setLocalePreference, t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
import { serverString } from "./server-text";
import { ManualWorktrees } from "./worktree-manual";

const original = getLocalePreference();
afterEach(() => {
  cleanup();
  setLocalePreference(original);
});

const room = { roomId: "project", roomCreatedAt: "2026-02-01T00:00:00.000Z", workspace: "/repo" };
const context = { ...room, repo: "/repo", repositoryId: "a".repeat(64) };
const preview = (path: string, branch?: string): ManualWorktreePreview => ({
  context,
  path,
  branch,
  headCommit: "a".repeat(40),
  confirmation: "b".repeat(64),
  merged: true,
  commits: [],
  total: 0,
});
const topic = preview("/one", "topic");
const retained = serverText("error.worktree.branchRetained", { branch: "topic" });

type Response = Awaited<ReturnType<LocalAgentsState["removeManualWorktree"]>>;

async function review(
  items: ManualWorktreePreview[],
  results: Array<Response | Error>,
  refreshError?: unknown,
) {
  const list = {
    context: items[0]!.context,
    worktrees: items.map(({ path, branch }) => ({
      path,
      branch,
      dirty: false,
      untracked: false,
      ignored: false,
      merged: true,
      removable: true,
    })),
  };
  const manualWorktrees = vi.fn<LocalAgentsState["manualWorktrees"]>().mockResolvedValueOnce(list);
  if (refreshError) manualWorktrees.mockRejectedValue(refreshError);
  else manualWorktrees.mockResolvedValue({ context: list.context, worktrees: [] });
  const removeManualWorktree = vi.fn<LocalAgentsState["removeManualWorktree"]>();
  for (const result of results) {
    if (result instanceof Error) removeManualWorktree.mockRejectedValueOnce(result);
    else removeManualWorktree.mockResolvedValueOnce(result);
  }
  const api = {
    canManage: true,
    manualWorktrees,
    manualWorktreePreview: async (_: string, path: string) =>
      items.find((item) => item.path === path)!,
    removeManualWorktree,
  };
  render(<ManualWorktrees {...room} api={api} version={0} disabled={false} />);
  fireEvent.click(await screen.findByText(t("选择已合入的（{0}）", { 0: items.length })));
  fireEvent.click(screen.getByText(t("查看并删除选中（{0}）", { 0: items.length })));
  await screen.findByText(t("确认删除"));
  return removeManualWorktree;
}

async function confirm() {
  fireEvent.click(screen.getByRole("button", { name: t("确认删除") }));
  return (await screen.findByRole("status")).textContent!;
}

describe.each(["zh-CN", "en"] as const)("manual removal feedback in %s", (locale) => {
  const en = locale === "en";
  const one = en ? "Deleted 1 directory; kept 0." : "已删除 1 个目录，保留 0 个。";
  const two = en ? "Deleted 2 directories; kept 1." : "已删除 2 个目录，保留 1 个。";
  beforeEach(() => setLocalePreference(locale));

  it("distinguishes whitespace in detached paths and the repository while keeping the originals", async () => {
    const repo = "/my  repo ";
    const paths = ["/job", "/job ", "/a b", "/a  b", "/a\u00a0b", "/a\tb"];
    const remove = await review(
      paths.map((path) => ({ ...preview(path), context: { ...context, repo } })),
      paths.map(() => ({ branchDeleted: false })),
    );
    const check = (selector: string, expected: string[], markers: string[]) => {
      const nodes = [...document.querySelectorAll(selector)];
      expect(nodes.map((node) => node.textContent)).toEqual(expected);
      expect(
        nodes.map((node) =>
          [...node.querySelectorAll("[data-blank]")]
            .map((blank) => blank.getAttribute("data-blank"))
            .join(""),
        ),
      ).toEqual(markers);
    };
    const markers = ["", "␣", "␣", "␣␣", "U+00A0", "U+0009"];
    check(".worktree-row .worktree-path", paths, markers);
    check(".worktree-confirmation .worktree-path", [repo, ...paths], ["␣␣␣", ...markers]);
    for (const selector of [".worktree-entry input", ".worktree-entry button"]) {
      const names = [...document.querySelectorAll(selector)].map((node) =>
        node.getAttribute("aria-label")!.trim().replace(/\s+/g, " "),
      );
      expect(new Set(names).size).toBe(paths.length);
      expect(names[1]).toContain(en ? "space" : "空格");
    }
    await confirm();
    expect(remove.mock.calls.map(([, item]) => item.path)).toEqual(paths);
  });

  it("keeps literal brackets distinct from whitespace markers in accessible names", async () => {
    const paths = ["/job ", "/job[space]", "/job[空格]", "/job\t", "/job[U+0009]", "/job[U+005B]"];
    const remove = await review(
      paths.map((path) => preview(path)),
      paths.map(() => ({ branchDeleted: false })),
    );
    for (const selector of [
      ".worktree-entry input",
      ".worktree-entry button",
      ".worktree-row .worktree-path",
      ".worktree-manual-preview .worktree-path",
    ]) {
      const names = [...document.querySelectorAll(selector)].map((node) =>
        node.getAttribute("aria-label")!.trim().replace(/\s+/g, " "),
      );
      expect(new Set(names).size).toBe(paths.length);
      expect(names[0]).toContain(en ? "[space]" : "[空格]");
      expect(names[3]).toContain("[U+0009]");
    }
    await confirm();
    expect(remove.mock.calls.map(([, item]) => item.path)).toEqual(paths);
  });

  it.each([
    [
      topic,
      true,
      "删除目录，并尝试删除分支 topic。请核对删除结果。",
      "Hive will delete the directory and try to delete branch topic. Check the result after deletion.",
    ],
    [
      { ...preview("/one", "main"), branchKept: true as const },
      false,
      "分支 main 会留着",
      "Branch main stays",
    ],
    [preview("/one"), false, "它不在任何分支上", "it isn't on any branch"],
  ] as const)(
    "matches the preview without spurious warnings (case %#)",
    async (item, branchDeleted, zh, english) => {
      await review([item], [{ branchDeleted }]);
      expect(screen.getByRole("alert").textContent).toContain(en ? english : zh);
      expect(await confirm()).toBe(one);
    },
  );

  it.each([
    retained,
    serverText("error.worktree.branchShallowBoundary", { branch: "topic" }),
    serverText("error.worktree.branchProtected", { branch: "topic" }),
  ])("localizes $key and counts the directory as removed", async (branchErrorText) => {
    await review(
      [topic],
      [{ branchDeleted: false, branchError: zhText(branchErrorText), branchErrorText }],
    );
    const result = await confirm();
    expect(result).toContain(one);
    expect(result).toContain("/one");
    expect(result).toContain(serverString(branchErrorText));
    if (en) expect(result).not.toMatch(/[一-鿿]/);
  });

  it("distinguishes a retained branch, an unknown final state and a rejected directory", async () => {
    const unknown = serverText("error.worktree.branchStateUnknown", { branch: "next" });
    const stale = serverString(serverText("error.worktree.manualChanged", { path: "/three" }));
    await review(
      [topic, preview("/two", "next"), preview("/three", "last")],
      [
        {
          branch: "topic",
          branchDeleted: false,
          branchError: zhText(retained),
          branchErrorText: retained,
        },
        {
          branch: "next",
          branchDeleted: false,
          branchError: "next 结果未知",
          branchErrorText: unknown,
        },
        new Error(stale),
      ],
    );
    const lines = (await confirm()).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(two);
    expect(lines[1]).toContain("/one");
    expect(lines[1]).toContain(serverString(retained));
    expect(lines[2]).toMatch(
      en ? /\/two.*couldn't confirm.*branch next/ : /\/two.*无法确认分支 next/,
    );
    expect(lines[2]).not.toMatch(/was kept|已保留|结果未知/);
    expect(lines[3]).toBe(stale);
    if (en) expect(lines.join("")).not.toMatch(/[一-鿿]/);
  });

  it.each(["ok", "offline", "changed"])(
    "ties a rejection and a warning to their directories after refresh (%s)",
    async (state) => {
      const failure = new Error(
        serverString(serverText("error.worktree.manualChanged", { path: "/two" })),
      );
      const remove = await review(
        [topic, preview("/two", "other"), preview("/three", "last")],
        [
          { branchDeleted: false, branchError: zhText(retained), branchErrorText: retained },
          failure,
          { branchDeleted: true },
        ],
        state === "ok"
          ? undefined
          : state === "offline"
            ? new Error("offline")
            : { code: "WORKTREE_CONTEXT_CHANGED" },
      );
      const confirmation = screen.getByRole("alert").textContent;
      const result = await confirm();
      expect(remove.mock.calls.map(([, item]) => item.path)).toEqual(["/one", "/two", "/three"]);
      expect(result).toContain(two);
      expect(result).not.toContain("Nothing was removed");
      expect(result).toMatch(en ? /\/two.*changed/ : /\/two.*有变化/);
      expect(result).toMatch(en ? /\/one.*branch topic was kept/ : /\/one.*分支 topic.*已保留/);
      expect(confirmation).toContain(en ? "one directory at a time" : "逐个核对");
      if (state !== "ok")
        expect(screen.getByRole("alert").textContent).toContain(
          state === "offline" ? "offline" : en ? "disabled" : "已停用",
        );
    },
  );

  it("labels an unscoped failure without losing its details", async () => {
    await review([topic, preview("/two")], [{ branchDeleted: true }, new Error("EACCES")]);
    expect(await confirm()).toMatch(/\/two.*EACCES/);
  });

  it("shows the rejected directory once before its reason", async () => {
    const path = "/two [copy]";
    const reason = serverString(serverText("error.worktree.manualUnsafe", { path }));
    await review([topic, preview(path)], [{ branchDeleted: true }, new Error(reason)]);
    const result = await confirm();
    expect(result.split(path)).toHaveLength(2);
    expect(result).toContain(`\n${path} `);
    expect(result).toContain(en ? "uncommitted" : "没提交");
  });

  it("counts only the directories included in the confirmation", async () => {
    const remove = await review(
      [topic, { ...preview("/two", "other"), merged: false }],
      [{ branchDeleted: true }],
    );
    expect(await confirm()).toBe(one);
    expect(remove.mock.calls.map(([, item]) => item.path)).toEqual(["/one"]);
  });

  it("preserves the original detail from a legacy server or an unknown key", async () => {
    await review(
      [topic, preview("/two", "next"), preview("/three", "last")],
      [
        { branchDeleted: false, branchError: "legacy reason" },
        {
          branchDeleted: false,
          branchError: "newer reason",
          branchErrorText: { key: "future.key" },
        },
        {
          branchDeleted: false,
          branchError: "future detail",
          branchErrorText: {
            key: "error.worktree.branchDeleteFailed",
            params: { branch: "last", reason: { key: "future.key" } },
          },
        },
      ],
    );
    const result = await confirm();
    expect(result).toMatch(/\/one.*legacy reason/);
    expect(result).toMatch(/\/two.*newer reason/);
    expect(result).toMatch(/\/three.*future detail/);
  });

  it("preserves both nested and raw reasons when branch deletion fails", async () => {
    const detail = serverText("error.worktree.identity", { path: "/one" });
    const failed = (branch: string, reason: WireServerText | string): Response => ({
      branchDeleted: false,
      branchError: "旧版原文",
      branchErrorText: { key: "error.worktree.branchDeleteFailed", params: { branch, reason } },
    });
    await review(
      [topic, preview("/two", "next")],
      [failed("topic", detail), failed("next", "fatal: EBUSY")],
    );
    const result = await confirm();
    expect(result).toContain(serverString(detail));
    expect(result).toMatch(/next.*fatal: EBUSY/);
    expect(result).not.toContain("旧版原文");
  });

  it("falls back to the full original if a deeply nested translation key is unknown", async () => {
    const failed = (branch: string, detail: WireServerText): Response => ({
      branchDeleted: false,
      branchError: "original reason E_BUSY_5499",
      branchErrorText: serverText("error.worktree.branchDeleteFailed", {
        branch,
        reason: serverText("error.worktree.operation", { reason: detail }),
      }),
    });
    const known = serverText("error.worktree.identity", { path: "/two" });
    await review(
      [topic, preview("/two", "next")],
      [failed("topic", { key: "future.key" }), failed("next", known)],
    );
    const result = await confirm();
    expect(result).toMatch(/\/one.*original reason E_BUSY_5499/);
    expect(result).toContain(serverString(known));
    expect(result.split("E_BUSY_5499")).toHaveLength(2);
  });

  it("reports warnings even when the server says the branch was deleted", async () => {
    const detail = serverText("error.worktree.identity", { path: "/two" });
    await review(
      [topic, preview("/two", "next"), preview("/three", "last")],
      [
        { branchDeleted: true, branchError: "fatal: restore failed" },
        { branchDeleted: true, branchError: zhText(detail), branchErrorText: detail },
        { branchDeleted: true, branchError: "" },
      ],
    );
    const result = await confirm();
    expect(result).toMatch(
      en
        ? /\/one.*topic.*warning.*fatal: restore failed/i
        : /\/one.*topic.*警告.*fatal: restore failed/,
    );
    expect(result).toContain(serverString(detail));
    expect(result).toMatch(en ? /\/three.*last.*warning/i : /\/three.*last.*警告/);
    expect(result).not.toMatch(/was kept|已保留/);
  });

  it("does not assume the branch still exists when deletion was not confirmed", async () => {
    await review([topic], [{ branchDeleted: false }]);
    const result = await confirm();
    expect(result).toContain(one);
    expect(result).toMatch(en ? /\/one.*topic.*not confirmed/i : /\/one.*未能确认.*topic/);
    expect(result).not.toMatch(/was kept|已保留/);
  });
});

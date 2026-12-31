// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  manualWorktreeSchema,
  renderServerText,
  serverText,
  worktreeStatusSchema,
  type WireServerText,
} from "@superhive/protocol";
import { getLocalePreference, setLocalePreference } from "./i18n";
import { WorktreePanel } from "./worktree-panel";

const originalLocale = getLocalePreference();
afterEach(() => {
  cleanup();
  setLocalePreference(originalLocale);
});

const path = "/repo-wt/topic";
const error = "目录已保留 /repo-wt/topic\n具体原因 E_BUSY_5660";
const worktree = {
  id: "04be89ac-472c-40c1-985e-1f3c00687b27",
  repo: "/repo",
  commonDir: "/repo/.git",
  path,
  branch: "feat/topic",
  base: "main",
  baseCommit: "a".repeat(40),
  target: "main",
  slug: "topic",
  roomId: "general",
  agentName: "agent",
  ownerName: "Alice",
  invocationIds: [],
  createdAt: "2026-02-01T00:00:00.000Z",
  phase: "ready",
};

async function warning(list: "managed" | "manual", errorText?: WireServerText) {
  const status = {
    error,
    ...(errorText && { errorText }),
    dirty: false,
    untracked: false,
    ignored: false,
    merged: false,
    removable: false,
  };
  const api = {
    canManage: true,
    worktrees: async () => ({
      worktrees:
        list === "managed"
          ? [worktreeStatusSchema.parse({ ...status, worktree, activeInvocationIds: [] })]
          : [],
      autoCleanup: false,
    }),
    manualWorktrees: async () => ({
      context: {
        roomId: worktree.roomId,
        roomCreatedAt: worktree.createdAt,
        workspace: worktree.repo,
        repo: worktree.repo,
        repositoryId: "a".repeat(64),
      },
      worktrees:
        list === "manual"
          ? [manualWorktreeSchema.parse({ ...status, path, branch: worktree.branch })]
          : [],
    }),
    cleanupWorktrees: vi.fn(),
    configureWorktreeCleanup: vi.fn(),
    cleanWorktreeBatch: vi.fn(),
    repairWorktree: vi.fn(),
    worktreeDiscardPreview: vi.fn(),
    discardWorktree: vi.fn(),
    worktreeLeftovers: vi.fn(),
    manualWorktreePreview: vi.fn(),
    removeManualWorktree: vi.fn(),
  };
  render(
    <WorktreePanel
      roomId={worktree.roomId}
      roomCreatedAt={worktree.createdAt}
      roomWorkspace={worktree.repo}
      api={api}
      onClose={vi.fn()}
    />,
  );
  return (await screen.findByRole("alert")).textContent;
}

const future = { key: "future.worktree.failure" };
const operation = (reason: WireServerText) => serverText("error.worktree.operation", { reason });
const repository = (reason: WireServerText) => serverText("error.worktree.repository", { reason });

describe.each(["managed", "manual"] as const)("%s worktree list errors", (list) => {
  describe.each(["zh-CN", "en"] as const)("in %s", (locale) => {
    beforeEach(() => setLocalePreference(locale));

    it.each([
      ["missing errorText", undefined],
      ["unknown outer key", future],
      ["unknown reason", operation(future)],
      ["deeply nested unknown reason", operation(repository(future))],
      [
        "unknown key in another parameter",
        operation(serverText("error.worktree.invalidRef", { ref: future })),
      ],
    ] as const)("preserves the complete original for %s", async (_, text) => {
      expect(await warning(list, text)).toBe(error);
    });

    it.each([
      ["nested reason", operation(repository(serverText("error.worktree.identity", { path })))],
      ["shallow boundary", serverText("error.worktree.shallowBoundary", { path })],
    ] as const)("translates a known %s", async (_, text) => {
      const message = await warning(list, text);
      expect(message).toBe(renderServerText(text, locale));
      expect(message).toContain(path);
    });
  });
});

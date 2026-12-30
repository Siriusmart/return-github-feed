# Managed worktrees

Hive registers task checkouts, binds local runtime sessions to their working directories and provides owner-controlled cleanup on the web and IM. The room sidebar and primary checkout are unchanged.

Directory reservations appear in the whiteboard's collapsed **Task directories** group, separate from ordinary tasks and milestones. They do not count toward task badges or the agent context's ten entries per column. Existing `worktree:` records are classified when read: their IDs, summaries, branches, claims, authors, timestamps and archive state are preserved without rewriting stored rows. Cleared directory records remain available in the same separate group, including in archive history.

## Create and reuse

The worktree tools require a local, non-bare Git workspace. Only a writable, server-managed local agent can create or remove a checkout for a task started by the owner or a guest explicitly allowed to assign work to agents. A guest's task can remove only that guest's own task directories in the same room. Cleanup reminders go to the owner. Guest agents, unconfigured agents and remote or proxied requests are rejected.

Call `hive_worktree_create({ slug, base?, branch? })`. The default directory is `<repository-parent>/<repository-name>-wt/<agent>-<slug>` and the default branch is `feat/<agent>-<slug>`. Creation uses the latest **local** default-branch commit: the local branch named by `origin/HEAD`, falling back to `main` or `master`. It does not fetch, pull, change the primary checkout or execute Git hooks.

### Dependencies

After a new checkout is ready, the server prepares its dependencies outside the repository write lock, so other creates and removals are not queued behind an install:

1. A Node project (`package.json` at the root) is installed from its lockfile without changing it: `pnpm install --frozen-lockfile --prefer-offline` (shared store, usually a few seconds), `bun install --frozen-lockfile`, `yarn install --frozen-lockfile --prefer-offline` (`--immutable` for Yarn Berry) or `npm ci --prefer-offline`. Inherited `npm_*` and `GIT_*` variables are dropped, `CI=1` keeps it non-interactive, and the install is killed with its process group after 10 minutes.
2. If the install fails, times out or the package manager is missing (or there is no lockfile), partial `node_modules` directories are removed and the primary checkout's dependencies are linked instead: every `node_modules` beside a tracked `package.json` becomes a real directory whose entries link to the primary checkout's, except links to workspace packages (outside any `node_modules`), which point at the same package in this worktree. Tests and builds therefore use the task line's own `@superhive/protocol`, not the primary checkout's. The primary checkout is only read.
3. Checkouts that already contain `node_modules` (a reused slug, or one the agent installed) and non-Node projects are left untouched.

`hive_worktree_create` waits up to about 30 seconds (below the 60-second default MCP tool timeout of some runtimes) and returns `dependencies` (`state`: `installed`, `linked`, `skipped`, `failed` or still `preparing`, plus the command, duration, a message and the tail of the install output on failure). A slower install continues in the background; `hive_worktree_list` reports its result. A reused slug returns the earlier result rather than reinstalling. At most three task lines install at once. A server restart marks an unfinished preparation as failed. `HIVE_WORKTREE_DEPS=0` turns the feature off (it is enabled by the server entry point; `buildApp` and `WorktreeManager` leave it off unless configured, so tests do not install); sandbox preview never creates checkouts.

A slug identifies one development task line, not one message. Supplements, retries and review changes reuse the slug. Call create again before working on that line to register the current invocation as an occupant. Concurrent creates are serialized; an existing managed checkout is reused after its identity is verified. Explicit changes to its branch or base are rejected. The same slug in a different room is not silently adopted into another session.

Reservations are persisted before Git runs. Failed creations remain visible and are not forcibly removed. An interrupted successful creation can be reused if its repository, path and branch still match the reservation.

Creation leaves existing manual worktrees in place. Hive never adopts them or cleans them up automatically. The owner can [review them separately](#manual-worktrees) in the web panel.

## Runtime permissions

For a server-managed local Bridge, creation selects the checkout but does not move an executing session. The tool returns `runtimeHandoff`: finish the setup turn without editing files. Once the runtime has returned normally, the Bridge closes it and continues the remaining task in a new responder and session with the exact checkout as cwd. It refreshes instructions and attachment publication boundaries, retains the configured access level and supplies full room context plus the setup summary. The original session is never resumed under another cwd. Earlier steps in the setup turn never block the handoff: the Bridge lists every step that may have changed something (with commands that may not have finished and irreversible outbound actions such as push/publish marked) in the new session's first prompt, which must check the original checkout, move or revert stray edits, and ask a human via `hive_ask_human` before redoing an irreversible action whose result is unclear.

Read-only preparation, worktree creation, board updates and explicitly identified `hive_message_send({ progress: true })` notifications do not block this normal setup handoff. These notifications remain side effects for interrupted-turn retries: handoff continues with the setup summary rather than replaying them. Ordinary messages, questions, delegation, edits and unknown tool calls still block automatic handoff. Runtimes that cannot identify progress arguments conservatively treat those calls as ordinary messages.

After `hive_ask_human`, workspace validation remains available while that runtime turn is still unfinished. Once the turn ends, its `waiting_human` question remains answerable, but the old invocation no longer qualifies for workspace execution. Cancellation, resolution, binding checks and local writable-agent restrictions remain unchanged.

Workspace mode does not grant the entire `-wt` parent or another agent's checkout. Codex uses workspace-write at the new cwd; Claude/ACP use their existing workspace access controls at that cwd. Full mode remains full mode, not an OS sandbox. Existing `--allow-root` still controls room following, not a blanket write grant. Upgrade and restart the managed Agent once to load this Bridge version; later handoffs replace only the provider runtime, not the Bridge. Workspace-mode creation is refused until the new Bridge has verified support. Legacy full-access and manually managed Bridges must explicitly use the returned checkout, as stated in their tool response.

An invocation's explicit checkout binding survives changes to room/agent focus, so retrying an older task does not use a newer task's checkout. Unbound follow-up messages use the current focus; Hive does not infer task lines from natural language. Start a different line by calling create with a new slug. Managed writable Bridges look up queued bindings in one request and batch adjacent messages using the same directory, including ordinary unbound messages. Steering remains available for the current directory or an unbound message; messages bound to another directory stay queued with an explanation. Selections are reused only for the immediate batch and refreshed after a turn, never cached across task-line changes. Switching between checkout directories discards the old thread; returning to a saved thread is allowed only when its recorded workspace matches.

A task workspace belongs to the person who started the task. When the room owner answers an agent's question, work continues in the original task workspace, even if the owner uses a different name or an authorized guest started the task. The agent can reuse the same slug. A guest's answer is attributed to that guest and never grants access to the room owner's task directory. Guests allowed to assign work to agents can use their own task directories.

If the current focus points to someone else's checkout, a new unbound task starts in the room's default workspace. The `focus_dropped` notice identifies whose task the checkout belongs to. Hive keeps the focus for that person's later tasks. A task already bound to a checkout whose owner, agent or room doesn't match is refused with that reason.

## When a checkout no longer matches its registration

Never `git checkout`/`git switch` a registered task workspace to another branch; start the next piece of work with a new slug. Before every task the server verifies the checkout (directory, symlinks, `git worktree list`, repository, lock, branch) and reports which check failed:

- **Bound tasks** (the invocation's own binding, or an ancestor's) are refused with the specific reason and an error code; the Bridge shows that reason on the task card with credentials stripped and the length capped. It never starts work in a checkout that changed.
- **New tasks that would only inherit the agent's last workspace (focus)** no longer fail forever: the server drops that focus, writes an audit log entry, and returns a `focus_dropped` notice. The Bridge puts it on the task card and at the top of the prompt, telling the agent it is in the room's default workspace and must create a new task workspace before changing code. It is not a silent downgrade.
- **Reusing the slug** of a switched checkout is refused with how to proceed.

A checkout that was only switched to another named branch is shown as "Branch switched: registered X, now Y" in the Task directories panel, and its whiteboard entry moves to blocked. It is never cleaned up automatically. The owner can fix it in place:

- **Switch back to the registered branch**: only when the checkout has no uncommitted or untracked files and the registered branch still exists and is not checked out elsewhere.
- **Re-register on the current branch**: only when no other task line has registered or claimed that branch. Uncommitted files stay as they are.

Both require that no task is using the checkout. Detached HEAD, deleted, replaced, relinked or other-repository checkouts are not switch cases: they stay refused with their own reason and need manual inspection.

A rebase or bisect in progress is not a detached-HEAD case. Git detaches HEAD while it runs, so when `rebase-merge/head-name` or `rebase-apply/head-name` (`refs/heads/<branch>`) or `BISECT_START` (`<branch>`) in the checkout's own gitdir names the registered branch, the checkout still counts as on that branch and an interrupted or retried turn can start in it and finish the rebase. Only those files are read; no state-changing Git command runs. Any other branch name, `detached HEAD`, a commit hash or an unreadable file is still refused as detached. Until the rebase, `git am` or bisect is finished or aborted the checkout cannot be cleaned up: `hive_worktree_list` reports `operation: "rebase" | "am" | "bisect"` with `removable: false`, the Task directories panel shows "Rebasing" (or "Applying patches" / "Bisecting"), and removal, batch cleanup and discard are refused with that reason, even though the branch ref, not yet moved, may still look merged.

## Inventory and cleanup

On the server's computer, the owner can open the **⎇ branch** dropdown under the room name in the chat header and choose **Manage task directories**. The room workspace must be a Git repository. The panel opens as a resizable side drawer, can fill the window and closes with Esc. Mutations require a local owner token or an approved owner-device management grant. The shared agent join token is insufficient.

`hive_worktree_list()` reports registered worktrees only. It includes tracked changes, untracked files, blocking ignored paths, merge evidence, active invocation IDs and cleanup eligibility. The panel shows this room's registrations and lists manual worktrees separately.

### How Hive checks for a merge

Hive checks the latest locally available remote-tracking branch for the recorded default branch (for example, `origin/main`) first, then the local branch (`main`). Evidence on either one counts. `mergedInto` names the matching branch. If both are available and only the local branch matches, the panel shows **Merged into the local main branch, not pushed yet** (`unpushed: true`). Cleanup never merges or pushes changes.

Choose **Refresh** in the panel to fetch the latest default branch from `origin`. Hive tries to update just the existing remote-tracking ref. If the fetch fails, the panel reports it and Hive uses the last available copy. A missing or symbolic remote-tracking ref is skipped, leaving only the local branch to check. The local default branch must remain readable. Background scans and agent cleanup use the refs already on this computer.

If the task tip is an ancestor of the target commit, the task counts as merged even if the target later changed the same files. After a squash, rebase or cherry-pick, the original commits may be absent from the target history. Later edits to the same files, conflict resolutions or limits on Git checks can then prevent Hive from verifying the merge. **Not merged** can therefore also mean that Hive lacks enough evidence for ordinary cleanup. The owner should review the differences before deciding whether to discard the task. The line comparison in the discard preview is for review only.

### Which checkouts qualify

Automatic cleanup, cleanup from a batch reminder and an authorized `hive_worktree_remove({ path, deleteBranch? })` require a verified merge and a marked, idle checkout with no tracked changes, untracked files or blocking ignored files. They cannot confirm file lists or discard unmerged commits. There is no force option.

Hive verifies the exact path, repository, checkout identity, branch and commit again before removal. Hive blocks cleanup if the worktree is locked, a check fails, the branch has switched or dependencies are still being prepared. A rebase, `git am` or bisect in progress also blocks cleanup. Edits hidden from ordinary `git status` by `skip-worktree` or `assume-unchanged` count as changes. Hive refuses removal when it detects an initialized submodule or a nested repository.

Bound running, queued, cancelling, waiting-human and unresolved timed-out invocations block cleanup, as do the owning agent's own active descendants (for example the turn woken by a subtask receipt) and queued tasks for the same room/agent. Work delegated to a different agent never uses this checkout and does not occupy it. A new independent task must register its slug before writing. A completed turn alone is not proof that a branch was merged.

### Reviewing ignored files

Hive normally removes ignored dependencies (`node_modules` at any depth) and build output (`dist/`, `coverage/`, `.astro/` and `*.tsbuildinfo`) with the checkout. For a linked dependency, Hive removes only the link. Ordinary screenshots and recordings in the root `output/` are also disposable. Reports, scripts, symlinks and sensitive paths there can block cleanup. Hive scans dependencies and build output for local files. Keep valuable data outside these directories, since file detection can miss it.

Treat a local database and its associated logs as a unit. Pending writes may exist only in a write-ahead log. A matching database file in the primary checkout alone is insufficient grounds for automatic cleanup.

When `ignored: true`, the panel's **Files left** summary and `ignoredFiles` show up to 20 blocking paths. If these are the only obstacle on a merged checkout (`clearable`), the owner can choose **Review files and clean up**, or select individual entries and choose **Clean up selected**. **Select eligible** skips entries that need file review.

1. Check the paths, file counts and sizes for each directory. The confirmation shows up to 50 entries in the file list and up to 50 in the sensitive list. If it reports omitted entries, inspect them in the checkout. Save anything you need before confirming.
2. For each directory with flagged files such as `.env`, keys, local databases or their logs, review the separate list and tick **I don't need these files anymore** only if all can be deleted.
3. Check the branch choice and choose **Confirm cleanup**. A changed file list requires a fresh review. If Hive cannot verify the list because files are changing, there are too many entries or it finds a nested repository, confirmation cannot override the check.

### Keeping a task branch

After a verified merge, cleanup deletes the local task branch by default, including after a verified squash, cherry-pick or rebase. Those original commits may be absent from the default branch. Hive logs the tip for such deletions. To preserve the history, tick **Keep branches** for the selection before confirming, or pass `deleteBranch: false` to the agent tool. Keeping the branch does not save uncommitted files.

Once the server verifies the registration and saves the request to keep the branch, later automatic, batch and agent cleanups honor it even if this attempt fails. To change the choice, refresh the panel, reopen the cleanup confirmation and clear **Keep branches**. A stale confirmation cannot override a newer request to keep the branch.

Hive checks the expected tip when deleting the branch. The default branch, `main`, `master` and branches involved in symbolic references are protected. A new commit, ambiguous name or another checkout using the branch can also prevent branch deletion. The tool can return `removed: true` and `branchDeleted: false` together. Check `branchError` for an explanation if deletion was requested.

### Batch reminders and automatic cleanup

The server scans registered checkouts and groups eligible entries by room and owner. By default, it waits a minute after startup and between scans. With automatic cleanup off, Hive records a reminder once per checkout and branch tip. **Clean up this batch** in the room or the Feishu card requests cleanup of that batch only. The server queues the request, rechecks each commit and checkout, then sends a separate result. In personal WeChat, send `/worktree clean <batch-id>` from the linked owner account or use the web panel. Old batches cannot authorize a newer branch tip or the removal of blocking ignored files.

Automatic cleanup is on by default in new rooms, including the initial `general` room of a new installation. Existing rooms keep their settings on upgrade. A missing preference in an older room still means off. Owners can change this setting below the workspace in **Room settings** or at the top of **Task directories**. Both checkboxes control the same room preference. Turning it off takes effect immediately. Turning it on requires confirmation. Neither action requires saving the room form. Automatic cleanup applies the same checks and also skips branches at their starting commit and checkouts used as room workspaces, including subdirectories and archived rooms. Disabling it stops subsequent batch items but cannot undo a Git removal already issued. Queued batches survive a server restart. Cleanup never merges or publishes changes.

Cleaning up registered checkouts in the panel also removes them from pending batch notices. Empty batches or notices for older branch tips expire and cannot be requested again. A partially cleaned batch retains only its remaining checkouts. The web refreshes eligibility and clears expired notices without dismissing a newer batch for the same room. Temporarily occupied or dirty entries are not offered for cleanup.

### Checks during removal and recovery

Before removing a merged checkout, Hive asks Git to verify and lock the ref that proved the merge. If the target moved, the ref is busy or verification is unavailable, Hive skips removal. Git holds the target lock through the final checks and removal, then releases it without updating the target. Concurrent writers may need to retry. Repositories using `reftable` may lock the entire ref store. If branch deletion fails under the lock, Hive can retry after releasing it, verifying the target and deleting the task branch in the same transaction.

Hive checks and removes ignored files individually, then rechecks the checkout and occupancy before asking Git to remove the directory without force. If cleanup stops, some files may already be gone. Stop builds and other writers before cleanup.

When creating a worktree, Hive writes the registration ID to `superhive-id` in its private Git directory. Git removes this marker with the checkout. A new checkout at the same path cannot inherit a pending removal even if its branch and commit match.

Earlier versions registered worktrees without a marker. Reusing such a worktree never adds one. Automatic cleanup, queued requests, old batch reminders and agent removal calls skip these registrations. In **Manage task directories**, the owner can check the path and branch and confirm a fresh selection. The server compares the file identities of the checkout's Git links with the selection before removal or discard. If the worktree has been rebuilt, refresh the list and check the replacement before selecting it again. A missing or incorrect marker on a worktree created with one blocks cleanup.

Hive records the room, branch, commit, batch and whether to keep the branch. Automatic resumption requires a matching record, automatic cleanup enabled and a fresh check of the registration, room workspaces (including path aliases), merge status, active tasks and files. If Git was interrupted partway through removal, the missing tracked paths and their parent directories must still match the recorded state. Only then can Hive restore those paths from the index without overwriting existing files. It repeats the checks and uses ordinary worktree removal. Staged deletions still block removal.

If Git already removed the checkout before a restart, Hive verifies that the path and checkout are gone and the branch is absent or unchanged. A broken or unreadable branch reference prevents this step. Hive releases the verified registration and records the batch result together, even when automatic cleanup is off. A remaining branch is left in place. A temporary worktree lock or read failure during recovery keeps the original batch pending until the check succeeds. The completion notice counts each removed checkout once.

If Hive can verify that a different directory now occupies the path, it leaves the replacement in place, cancels the old removal request for that item and excludes it from the removal count. The rest of the batch can finish normally.

The target lock protects the Git reference only. An external reset that fails to update the reference may already have changed the index. Check staged changes before retrying. Avoid writing files during removal, as external programs can still write after the final check.

### Discarding an unmerged task line

Only the owner can choose **Discard and delete** for an unmerged, idle checkout with no tracked changes or untracked files. Wait for dependency preparation to finish and for any rebase, `git am` or bisect to finish or be aborted. Review the commits at risk, any comparison with the default branch and any ignored files. The preview can omit equivalent changes and shows up to 20 remaining commits with a count of the rest. Even a complete line match does not prove the final result was merged.

Confirm only if you no longer need the commits and files. The same sensitive-file confirmation applies. Hive rechecks the checkout, commits at risk, branch tip, file list and occupancy before removing the directory and attempting to delete its branch. If the commits at risk change, review a new preview. The server logs the decision and commit IDs. Agents cannot discard unmerged work.

If Git refuses to remove a checkout during discard, Hive records the failure and leaves automatic retries off for that operation. After resolving the issue, the owner can refresh the list, review the unmerged commits again and confirm a new discard request.

### Manual worktrees

The panel lists unregistered linked worktrees from the repository under **Directories not created by Hive**. Only the owner can remove these through **Review and delete**. They are excluded from agent cleanup, batch reminders and automatic cleanup. Check **Last commit or branch switch** and verify nobody is using the directory. Hive cannot see all activity outside this server.

If the room uses a linked worktree and Git doesn't explicitly specify the main checkout path, Hive can't verify the repository. Only manual worktree actions are disabled. Open a room that uses the repository's main checkout and choose **Manage task directories** from the branch menu in the chat header.

Only eligible merged entries can be selected together. Review unmerged entries and those marked **Possibly created by another Hive** individually. Check for active tasks on the other server first. Deletion is blocked if the worktree is locked, has tracked changes or untracked files, or contains a room or agent workspace. A rebase, `git am` or bisect in progress also blocks deletion.

Check that **Repository main directory** in the confirmation dialog points to the intended repository. If the workspace has changed, reload the page, verify the workspace, then reopen the panel and preview the directories again.

Review the commits, ignored files and sensitive items for each directory. The preview states whether deletion includes the branch. Protected branches stay, and a detached checkout has no branch to delete. Other branches are normally removed with the directory. This action has no **Keep branches** option.

Batch totals show how many directories Hive deleted or kept. A branch can remain after its directory is deleted, so check the branch notices separately.

## Handing off for review

A delivery has to reach a reviewer; "awaiting review" in a reply reaches nobody. Work another agent delegated with `hive_invoke` goes back to that agent through the automatic receipt. Work a person assigned directly has no upstream delegator, so the author hands it to the room's lead agent with `hive_invoke`; `buildDeveloperInstructions` (`packages/superhive/src/prompt-builder.ts`) names the current lead in the Bridge rules and the Bridge rebuilds them when `rooms.changed` reports a new lead (a resumed Claude/Codex session gets the new rules once via `<updated_rules>`). When the author is the lead or the room has none, it goes to another online, idle agent, or the reply @-mentions a person. A reviewer named in the assignment (for example by incident auto-dispatch) takes precedence. Server rule 22 in `apps/server/src/agent-instructions.ts` says the same.

## Cleanup SOP for reviewers and agents

Removal must go through the occupancy-checked paths: `hive_worktree_remove`, the web Task directories panel, or the batch notifications. Never remove another agent's checkout with a raw `git worktree remove` or filesystem deletion, even immediately after merging the branch: queued or in-flight messages can still be bound to that directory, and the runtime's stale-workspace guard will then fail that turn ("Cannot safely select the task workspace") even though nothing was actually lost. The occupancy checks inside the removal tools exist precisely to close that race — accept their refusal while the owner still has running or queued work. Reviewers who merge a branch should leave removal to the owner via the batch notice, or use `hive_worktree_remove` themselves and treat a refusal as "try later", not as an obstacle to bypass. The same rule applies to your own checkout.

## Retired task bindings

Safe removal persists a server-side receipt before releasing the active record, focus and invocation bindings. A queued message or delegated receipt belonging to that retired task finishes without running an Agent or requesting a retry. Its invocation is completed with a `superseded` resolution explaining that the task directory was cleaned up. A new unrelated request remains runnable in the primary workspace; a new live binding takes precedence over an older removal receipt.

If someone bypassed the safe tools and removed both the checkout and its branch, the server can release only the stale registration after verifying the original repository identity, absence of the checkout in Git's worktree inventory, and absence of both the path and branch. The remove tool still requires owner authorization and no active occupants. Workspace selection may release such a registration only when no other invocation is active. The whiteboard explicitly records that this metadata recovery does **not** establish whether the deleted branch was merged. Recovery does not delete files, branches or Git worktree metadata.

A retained branch, remaining checkout registration, replaced directory, changed repository, unknown missing record without a removal receipt, failed verification or other active invocation still blocks recovery. HTTP 403/404 alone never counts as proof of cleanup.

## Verification helpers

`pnpm --filter superhive exec tsx ../../scripts/worktree-runtime.smoke.ts` creates an isolated temporary repository and registered checkout, runs a real Codex workspace Agent inside it, commits/merges the proof, waits for an owner notification and requests batch cleanup. The default separates deterministic checkout setup from the live model write test. `--create-with-model` additionally asks the live model to call the creation tool and exercise setup-turn handoff. `--provider=claude` explicitly uses a temporary Claude Agent instead of Codex; it does not change any production Agent or model setting. The helper checks that the checkout starts with a fresh runtime session. Model/network failures are reported, never counted as passed checks. No in-use Agent or user repository is modified.

`pnpm --filter superhive exec tsx ../../scripts/worktree-ui.smoke.ts` serves a disposable production-build UI with eligible, unmerged and dirty checkouts. Stop it with SIGINT/SIGTERM to remove the fixture. Unit/integration tests cover setup handoff, stale workspace/session rejection, other-side-effect refusal, real Git safety checks, owner-only APIs, once-only notifications and IM fallbacks.

## Claims

`hive_board_update({ ..., claim: { repo, branch } })` uses a canonical repository identity, including calls from linked checkouts or symlinks. An active claim cannot be taken by another entry, even in another room. The existing author updating the same entry without specifying `claim` preserves it; another author does not implicitly inherit an inactive claim. Moving the entry out of `in_progress` releases the active claim. Active claimed entries are not silently evicted by the usual board limit.

Creation registers its own whiteboard entry and claim. Claims coordinate agents; they are not filesystem locks or a security sandbox. Direct Git/shell operations by other programs can still change the checkout. Removal rechecks identity, occupancy and branch tip and uses Git's non-forced worktree removal.

## Hand off a commit between clones

For two agents with their own clones, start each bridge with an explicit room, writable repository root, `--git-project demo` and `--git-remote origin`. Each machine authorizes its own remote. In a trusted room, the sender can add `--git-push` to allow task branch pushes without a local prompt. See the [setup examples](../apps/docs/src/content/docs/en/guides/worktrees.md#hand-off-a-commit-across-machines).

During a task, call `hive_invoke` with `gitProject: "demo"`. The receiving bridge fetches the task branch and checks out the requested commit in a separate worktree under its state directory. This checkout stays outside the server's managed worktree registry and automatic cleanup. To inspect it locally, run `git worktree list` in the receiving clone.

In the example below, the branch advanced before the test ran. The target and actual commit IDs in the task details both match the version reported by the test. One uncommitted file stayed on the sender's machine.

![Git handoff details showing the task branch, matching commit IDs and the test result](assets/git-handoff.png)

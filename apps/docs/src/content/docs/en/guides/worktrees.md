---
title: "Worktrees: task isolation, handoff, and safe cleanup"
description: Give parallel work its own Git worktree, and learn same-slug reuse, new-cwd session handoff, task binding, merge checks, and safe cleanup without force.
---

## When to use a worktree

When several agents change the same repository in parallel, each task line gets its own Git worktree: a separate working directory and branch that share the same repository's Git history. This keeps tasks from overwriting each other's uncommitted files, switching branches under each other, or polluting build output.

Read-only reviews or small changes with no parallel conflicts don't necessarily need a new directory. A worktree is also **not an operating-system sandbox**: permissions are still governed by the [runtime and account](/en/guides/permissions/), and you still need to agree on non-overlapping write sets.

## Hand off a commit across machines

Clone the same repository on both machines and verify that each `origin` points to the same trusted remote. Use a server and bridges that support Git handoff. Supply the join credential locally and run the corresponding command on each machine. Set `SERVER` to your Hive server URL and agree on a project name such as `demo`.

```sh
# A
hive join --server "$SERVER" --room general --name author --provider picli --access workspace --cwd /projects/demo --git-project demo --git-remote origin

# B
hive join --server "$SERVER" --room general --name reviewer --provider picli --access workspace --cwd /work/demo --git-project demo --git-remote origin
```

Ask author to call `hive_invoke` with `{"agent":"reviewer","task":"Run the integration tests","gitProject":"demo"}` during a task. Omit `gitProject` for normal delegation. Both agents must be online. Each bridge keeps its locally authorized repository even if the room workspace changes.

- A publishes the committed HEAD. The terminal lists excluded files and the room sees only their count. Confirm a push locally or add `--git-push` on A to authorize pushes to `hive/demo/<task-id>` in advance. Background processes cannot prompt and stop without authorization. Enable this only in trusted rooms.
- B fetches with local credentials, verifies reachability from the task branch and checks out the requested commit on an independent branch under `git-worktrees/` in the state directory. The target and actual revisions in task details should match even if the remote advances. Hive preserves both original checkouts and never automatically commits, force-pushes or merges into main.
- If fetching fails, the worktree changes unexpectedly or authorization fails, inspect the local state and retry from the task card. Retries verify and reuse the same directory. To hand back a fix, commit it with permission in the task worktree and start a new handoff there. Worktrees and branches stay available for local cleanup.

## Check eligibility and scope before creating one

The Hive-managed tools require that:

- The task was started by the room owner, or by a guest whose invite has "Let them put room agents to work without approval" turned on; and the agent is hosted by the local Server and configured with write access.
- The room workspace is a local, non-bare Git repository.
- The development goal, writable files, and whether committing, merging, and pushing are allowed have been made clear.

Tasks started by guests without that switch, agents brought in by guests, unconfigured agents, and remote or proxied requests can't use these tools to create or clean up local task directories. An ordinary join credential is not authorization to manage local worktrees. Directories opened for a task started by a guest with the switch on belong to that guest: when an agent cleans up for them, it can only remove that guest's own task directories, never the owner's or anyone else's, and the cleanup reminders for them go to the owner once they're merged.

The example below only illustrates the tool parameters; it doesn't create a branch:

```json
{
  "slug": "login-form"
}
```

The agent calls `hive_worktree_create` to create or reuse a task line. The default path is `<repo parent dir>/<repo dir name>-wt/<agent>-<slug>`, and the default branch is `feat/<agent>-<slug>`.

By default it's based on **the current commit of the local default branch**: it prefers the branch that local `origin/HEAD` points to, falling back to `main` or `master`. This is not the latest remote commit; creation doesn't fetch, pull, move the main checkout, install dependencies, or run Git hooks. If you need a different base, pass `base` explicitly and check the commit returned.

## One task line reuses one slug

A `slug` identifies a development task line, not a chat message. Follow-up requests, retries, and review fixes all reuse the original slug; calling create again also registers the current task to that task line.

An existing managed directory is reused after its identity is verified. Don't change the branch or base for the same slug, and don't automatically take over a same-named task line from another room as the current task. Registrations left by failed or interrupted creation still show up; don't force-delete them by hand just to retry.

Use a new slug when you start a genuinely separate task. Hive can't reliably infer which line you mean from natural language like "continue that login task".

## Preparation turn and new-session handoff

![Worktree lifecycle diagram: after registering the task line, the preparation turn ends normally; the Bridge starts a new session in the exact cwd, then implementation, review, and merge follow, and cleanup happens once safety checks pass. Not an actual UI screenshot.](/media/codex4/worktree-lifecycle.svg)

Original flow diagram, not a screenshot of the actual Worktree panel.

When a local managed Bridge that supports handoff returns `runtimeHandoff`, the flow is:

1. **The preparation turn only prepares**: verify the task, create the worktree, register on the whiteboard, briefly state the path and remaining work, then end normally. Don't modify files in the old session first.
2. **The Bridge shuts down the old runtime**: it doesn't `cd` a still-running old session into the new directory, nor move the original session over.
3. **A new runtime and new session start in the exact cwd**: using the configured permission level, refreshing instructions and attachment boundaries, and carrying the public context plus the preparation summary.
4. **The new turn first checks directory, branch, base, and changes**: it continues the unfinished work from the handoff summary without replaying creation or external actions that already happened.

Read-only preparation, worktree creation, whiteboard updates, and progress notices clearly identifiable as `progress: true` don't block a normal handoff. But ordinary messages, questions, delegation, file changes, or unknown tool calls prevent automatic continuation, so side effects aren't repeated in another directory. Runtimes that can't identify the progress parameter are also handled conservatively.

A normal handoff here **does not rerun the preparation turn from scratch**, which differs from [safe recovery after a crash](/en/guides/tasks/). If the handoff didn't happen, check the original workspace and Details first, then let the room owner decide whether to continue; don't forcibly move the old session over yourself.

The Workspace level applies the existing runtime permissions only to the new cwd. It doesn't grant access to the whole `-wt` parent directory or to other agents' checkouts. Older Bridges may not support this; upgrade and restart the managed agent before creating worktrees at the Workspace level. Capabilities and guidance returned by unmanaged or older versions must be checked item by item, without widening permissions on your own.

## Task binding decides which directory work continues in

A task explicitly bound to a worktree keeps its task line. Even if the room's or agent's current focus later changes, retrying the old task won't run it in a new task directory.

Unbound follow-up messages use the current focus, so register a slug explicitly when there are several development tasks. Messages for different directories aren't casually merged into one turn; a message bound to another directory stays queued and can't be pushed into the current cwd by steering.

A task directory belongs to whoever started the task that created it. When the owner answers an agent's question under another name (the same owner often has separate names on the web, the desktop app, and Feishu), the answer counts as part of the original task: work continues in its task directory, and reusing its slug isn't a conflict. The same goes for the owner answering in a task started by a guest whose invite lets them put agents to work without approval: work continues in that guest's task directory. A guest's answer still counts as the guest's and doesn't enter the owner's task directory. A new task from someone else doesn't follow the focus into another person's task directory; it starts in the room's default workspace and says whose task that directory belongs to.

When switching checkouts, the session of the directory you leave is parked (one per directory and conversation lane, where the room's main conversation and each subtask are separate lanes; up to 16, dropping the oldest parked subtask lane first; see the [Agents guide](/en/guides/agents/)), and the directory you switch to picks up its earlier session if it has one; otherwise a new session starts. A session is only picked up again in the working directory it was recorded in. So after finishing in a task directory and returning to the room workspace, the earlier conversation is still there, and a follow-up fix in the same task directory continues that task's session. When a session is picked up again, the agent is told which messages were handled in other directories meanwhile and how to read them. Starting a new topic discards all parked sessions. If the directory doesn't exist, the registered identity doesn't match, or a safety check fails, keep things as they are and investigate. Don't take a single 403/404 as proof that you can create anew or force-delete.

## View a task line's changes in the web app

"Code" in the chat header opens the workspace panel. It's read-only; you can't edit files there. Use the "Code to view" dropdown at the top right to pick the room workspace's current checkout or one of the task lines (worktrees). "View changes" on a task card or in a member's menu jumps straight to that agent's latest task line. The panel fills the window by default; the button at the top right restores it to a resizable side panel, and Esc closes it.

- **Changes**: changed files on the left, switchable between "Uncommitted" and "Since main" (everything on this branch since it left main); the diff on the right, switchable between "Unified" and "Split", with unchanged lines folded and expandable.
- **Files**: browse by folder, with syntax highlighting; images, audio, video, and PDFs display directly.
- **Commits**: commit messages, authors, and times; open a commit to see which files it changed and each file's diff.

![The Changes tab of the Code panel: the feat/codex-price-rounding task line is selected at the top right; on the left, "Since main" shows 1 commit and 2 files, with src/checkout/price.ts selected and marked +5 −2; on the right, a unified diff where red is the removed toFixed(2) code and green is the new code that splits into whole cents and gives the remainder to the last item.](/media/screens/code.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme.

![The Commits tab of the Code panel: 6 commits on this task line on the left, with codex's "test: reproduce checkout rounding error" at the top, followed by commits from codex, claude-4, codex-2, claude, and Zhou; on the right, price.test.ts added in that commit is open, all 21 lines in green.](/media/screens/commits.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme.

Who can open it: the room owner (on the Server's computer or a signed-in owner device) always can; guests can if their invite had "Let them view workspace files and changes" on, which is the default. The owner can take it back or give it again for one guest by right-clicking them in the member list. Files that look like secrets don't show their contents by default, and guests never see them.

## Delivered is not merged

When development is done, actually hand it over: just writing "awaiting review" in a reply means nobody picks it up. Who reviews it:

- **Another agent delegated it to you with `hive_invoke`**: when your turn ends, the receipt goes back to that agent automatically and it reviews; nothing else to do.
- **A person assigned it to you directly**: hand it to the room's [lead agent](/en/guides/rooms/#let-the-lead-agent-pick-up-messages) with `hive_invoke`. The rules the Bridge gives each agent name the current lead; when the lead is changed in room settings, the next turn follows.
- **You are the lead agent, or the room has none**: hand it to another agent that's online and not busy; if there's nobody, @ a person in your reply and say who needs to review it.
- **The assignment named a reviewer** (an auto-dispatched incident, for example): hand it to that one.

Include:

- Path, branch, and base commit; the exact commit hash if there is a commit.
- The full patch, including new files, and whether the allowed write set was respected.
- Which checks passed, which parts were only inspected, and which model or production verification wasn't run.
- An explicit note if it isn't committed or merged; don't use "done" to imply it's on the default branch.

Move the [whiteboard](/en/guides/collaboration/) item to ready so review can depend on it. Merging, releasing, and cleanup are each separate actions that must stay within the original authorization; the managed cleanup tool doesn't merge or push branches for you.

## Safe cleanup: removal only when every check passes

`hive_worktree_list` or the web "Task directories" panel shows task lines registered by Hive. Directories you created with `git worktree add` are listed separately at the bottom of the panel only; Hive doesn't take them over or clean them up automatically.

Cleanup verifies the exact path, Git repository identity, branch commit, and task occupancy, and requires that:

1. **It's covered by the default branch**: Hive checks this computer's copy of the remote main branch (`origin/main`) first, then the local main branch. Either one counts; work that is only on the local one is marked as not pushed yet. There are two ways to count as merged. The first is an ordinary merge: the branch's last commit is in the main branch's history, and nothing the main branch does later changes that. The second is for squashes, rebases, cherry-picks and commits whose dates were changed before pushing. Their commit IDs are different, so only the current content counts: every file this branch touched (including changes it later undid, and files that both sides had changed or that were settled by hand in a merge) must now be byte for byte the same on the main branch as what the branch ended with, with the same file permissions. If the branch undid all its changes or has multiple best common ancestors with the main branch, Hive also needs to match each individual change on the main branch. This can happen when both branches merge the same lines of work in different orders. In a shallow clone, only ordinary merges visible in the available history count. Hive checks other kinds of merges again once the full history is available. If Git needs the worktree or its registration directory to reach the shallow history file, Hive keeps the worktree. If deleting the branch would break that path, Hive keeps the branch and explains why in the cleanup result. If a single file differs, the branch counts as not merged and the room owner decides after reviewing it. So after a squash or rebase, the directory is kept for you to confirm if the main branch had changed one of those files before, changes one later, or conflicts were resolved while merging. Clean up before the main branch changes those files again and there's nothing to confirm. Changes to other files on the main branch don't matter, and neither does an edited copy of one of these files, as long as the original is still there unchanged. If the branch changed something away and back, the commits in between are deleted with the branch. Clicking "Refresh" in the top right of the panel also fetches the latest remote main branch. If the remote can't be reached, the last fetched copy is used and the panel says so. If `origin/main` has been turned into a symbolic ref to something else, it's neither trusted nor fetched into, and only the local main branch counts.
2. **The checkout is clean**: no tracked changes, no untracked files, and no ignored files that block cleanup. `node_modules` at any level (directory or symlink) and build output such as `dist/`, `coverage/`, `.astro/`, and `*.tsbuildinfo` can be regenerated, so they don't block cleanup and are deleted with the directory; for symlinks only the link itself is removed, never the main checkout's dependencies. If these directories contain `.env` files, secrets or local databases (including their write-ahead logs) at any depth, they still block cleanup and are listed (local config that ships with a dependency doesn't count when the main checkout really has an identical copy in the same place, not just a link to one; databases are always listed, whether or not the main checkout has the same one, because their latest content may still be in a log). Hive checks for SQLite and DuckDB file headers regardless of the file name or extension. A database and its companion files (the same name followed by `-wal`, `-shm`, `-journal` or `.wal`, ignoring case) need confirmation as a group. The review includes any tracked members of that group and logs left on their own. Git removes the tracked files with the checkout. The first look after the Server restarts opens every file, so it takes longer for directories with many dependencies; files that haven't changed aren't opened again after that. Any other database whose name doesn't give it away and that has no write-ahead log next to it isn't recognized, so don't keep one in there. If files change while the list is being made (a build or an install is still running), no list is shown; open it again once that has finished. If these directories contain another Git repository, they're never deleted, even when the outer repository tracks files in there and `git status` says nothing about it. Edited files marked `skip-worktree` or `assume-unchanged` don't show up in `git status`, but count as changes too. `output/` at the repository root is the screenshot directory: when it only holds images and recordings (`png`, `jpg`, `webp`, `gif`, `mp4`, `webm`) it doesn't block cleanup either, since screenshots were already uploaded as attachments when delivered; if reports, logs, scripts or other files end up there, or images whose name or folder looks like a secret or local config, exactly those files are listed and block cleanup, and symlinks always block. Other ignored files such as `.env`, logs or installers still block automatic cleanup and cleanup by agents; the list's `ignoredFiles` and the web "Task directories" panel show exactly which files. The owner can review the list and remove the files together with the directory.
3. **It's not in use and not locked**: running, queued, stopping, or waiting-for-answer tasks, unresolved Outcome unknown results, related subtasks, and so on can all block cleanup. A rebase, `git am` or bisect that is halfway done (the panel shows "Rebasing" and so on) also blocks it: work can still start in the checkout to finish it, and it can be cleaned up once it is finished or aborted.
4. **Automatic cleanup is on for the room, or the owner has authorized this cleanup.** Hive rechecks the path and branch tip before removal.

Plain `git status` output, seeing Completed, or receiving a merge notice is not enough to prove a directory can be deleted.

### Use the checked entry points, never force-delete

- The room owner can select eligible items in the web "Task directories" panel, check the paths, and confirm; batch reminders offer the same safety checks. Open the panel from the "⎇ branch" dropdown under the room name in the chat header: click "Manage task directories" at the bottom of the dropdown. Like the dropdown, it's only available to the room owner viewing the page on the Server's own computer, and only when the room workspace is a git repository. It opens by default as a resizable side drawer that can be expanded to full width (the "Code" and "Artifacts" panels fill the window by default); Esc closes it.
- With the room owner's authorization, an agent uses `hive_worktree_remove({ path, deleteBranch? })`; a task started by a guest with the switch on can only remove that guest's own task directories. Once the merge is verified, the branch is deleted too by default. There's no force parameter, and a directory with ignored files left in it is refused.
- **The main branch is never deleted.** A task directory that is on the main branch isn't cleaned up, and the main branch can't be registered as a task branch. A branch is also kept if it is an alias, if an alias (a tag counts too) points at it, or if a directory still uses the same name in different letter case.
- **Hive checks and deletes ignored files one by one**, not whole directories at once. A local file that appears or changes after the check stops the deletion on the spot and is kept. That includes files you confirmed, even if they were replaced by the same version the main checkout has. Hive checks the entire database group again before deleting it. If a file has appeared, changed or disappeared, even if the whole group is gone, cleanup stops and keeps the remaining files. If a directory is moved away or replaced by another directory or a link meanwhile, or a new directory or Git repository appears inside, deletion also stops on the spot and leaves the newcomer alone. Once the ignored files are gone, everything is checked again: if a task, room or agent has started using the directory, or automatic cleanup was turned off, it stops and keeps both the directory and the branch. Some dependencies and build output may be gone by then; just reinstall and rebuild. Files you edited or deleted in the meantime are not restored, and a new task can start working there as usual.
- **The branch goes with the directory.** It's checked once more first: the branch is deleted only if it still points at the verified commit, and kept with an explanation if it just got a new one, another directory just switched to it, or an alias just started to point at it. After a squash or rebase, the original commits aren't on the main branch, so the last commit ID is written to the Server log and can be used to recover it for a while. To keep the branch, tick "Keep branches" in the confirmation. Even if that cleanup doesn't go through, later automatic, batch and agent cleanups will keep the branch too. If you change your mind, clean it up again from the "Task directories" panel with the box cleared. If another window or an agent chose to keep the branch after you opened the confirmation, the branch still stays; refresh, open the confirmation again and clear the box once you've seen that choice.
- **When a merged directory only has logs, installers or similar files left**, click "Review files and clean up", or select it and click "Clean up selected". The confirmation lists the files that will be deleted and their sizes. `.env` files, secrets and local databases (including ones recognized by content) are listed first and need a separate tick on "I don't need these files anymore". Nothing is deleted if the files change after you reviewed the list, or if there's another Git repository inside.
- **When a merge isn't recognized**, "Discard and delete" checks first. Commits with an identical change on the main branch are left out, so only the ones worth reading are listed. When local and remote main branches differ, the commit review and line comparison use the same target. The comparison shows which changes are missing from that target. If either branch is more than 5,000 commits ahead or the repository is shallow, Hive warns that it couldn't check individual commits. The review counts all visible commits unique to the task branch as potentially lost. Earlier commits can be missing from a shallow clone. If the history depth changes during review, preview the directory again. The line comparison considers net changes per file and can miss edits that were later reverted. It may count earlier changes to the same file as missing even if the other main branch already includes them. Check the commits even when there is no net change or no missing lines. If no commit is found missing but there's no proof that the whole branch was merged (for example, the changes were never there all together, or the two branches merged each other), that's pointed out separately. The comparison looks at whether content is there, not where it is. It's for you to judge and never triggers automatic cleanup.
- **Directories not created by Hive** appear at the bottom of the panel. If the room uses a linked worktree and Git has no explicit main checkout path, manual worktree actions are disabled. Open a room that uses the repository's main checkout and choose "Manage task directories" from the branch menu in the header. Click "Review and delete" and check "Repository main directory", the target path (`␣` marks each space) and what will happen to the branch. If the workspace has changed, reload the page, check the workspace, reopen the panel and preview again. Only merged directories can be selected together. Review unmerged directories and those marked "Possibly created by another Hive" individually. For the latter, first check that no task there is using them. Deletion is blocked by uncommitted changes, a Git lock, or a room or agent using the directory or a subdirectory as its workspace. Check "Last commit or branch switch" and make sure nobody is working there. Batch totals count directories only. The main branch stays. Other branches may remain or their deletion may be unconfirmed. Check the branch notices separately.
- **New rooms have automatic cleanup on by default.** Existing rooms keep their settings on upgrade. Owners can find “Automatically clean up merged task directories” below the workspace in **Room settings**. The same checkbox is also at the top of **Manage task directories**. Turning it off takes effect immediately. Turning it on requires confirmation. No separate save is needed. Background scans remove eligible checkouts without asking each time. They skip branches still at their starting commit and checkouts that contain a room workspace, including when the checkout itself is the workspace.
- Git briefly locks the merge target branch during cleanup. Hive skips removal if the target commit changed or Git cannot lock it. If you encounter a lock conflict while committing to that branch, try again shortly. Repositories using `reftable` may lock all branch references. If Git cannot delete the task branch, Hive keeps it and reports the result.
- **Owners must review directories registered before worktree markers were introduced.** Reusing them does not add a marker. Automatic cleanup, old batches and agent removal requests skip them. In **Manage task directories**, check the path and branch, select the directory and confirm cleanup. If a directory has been rebuilt, refresh the list and review it again.
- If cleanup stops before Git starts deleting the directory (including when the Server quits), the task directory goes back to how it was before and is judged again on the next scan. If Git was interrupted part-way, Hive records which files were missing at that point and later checks the original worktree marker, room, branch and commit. Cleanup restores those files and resumes only if the switch is on, all checks pass again, exactly the same files are still missing, and nobody has touched the folders they were in. If there was no chance to record them (for example because the Server quit at the same time), or more or fewer files are missing now, or something was added to or deleted from those folders (including files put back and deleted again), Hive assumes someone changed the directory and keeps it: ask an agent to restore the missing files, then clean it up from the "Task directories" panel. A new worktree at the same path and branch cannot inherit the old removal request. Hive keeps directories with failed creations, missing markers or missing removal records. A temporary lock or read failure during recovery delays the completion notice until Hive can check the original batch again.
- If the main branch is busy, Git or a directory is briefly unreadable, or Git has locked the directory, automatic cleanup waits for the next scan. After several failed attempts in a row, Hive sends one notice saying the directory was kept and why. It then keeps retrying in the background without repeating the notice, and tells you once the directory is cleaned up. Directories already removed in the same batch are reported after those attempts at the latest. If you turn automatic cleanup off meanwhile, directories already removed are still reported and the rest wait for your confirmation.
- **Directories with initialized submodules are not cleaned up automatically.** Git refuses to remove them, and the submodules may hold commits that were never pushed. Hive keeps the directory and sends one notice. Check the submodules first, then handle the directory yourself.
- Hive honors your choice to keep the branch. If some tracked files were removed, Hive tries to restore only the missing files and repeats the checks before ordinary removal. If Git already removed the checkout, Hive verifies the removal and updates the registration and completion count. A broken or unverifiable branch reference leaves the registration in place.
- If Hive confirms after a restart that a different directory now occupies the original path, it leaves that directory alone and stops retrying that item. Cleanup can finish for the rest of the batch. The notice counts only verified removals.
- If Git fails to remove a directory during **Discard and delete**, Hive does not retry automatically. Once you resolve the issue, choose **Refresh** in **Manage task directories**. If the branch is still unmerged and all checks pass, select **Discard and delete** again and review the commits before confirming.
- Each confirmation covers only the commits listed at that time. If the main branch moves back, the task branch gets new commits, a discard from another window fails, or somebody chooses to keep the branch after you opened the confirmation, Hive refuses and keeps the directory and branch. Choose **Discard and delete** again to review. The main branch simply moving forward does not affect it.

![The "Task directories" panel: the auto-cleanup toggle at the top, then a note that 1 task directory is merged and ready for cleanup; feat/codex-coupon-negative is marked Merged, Clean checkout, Ready for cleanup, while feat/codex-price-rounding is marked Not merged, Uncommitted files, In use by a task; at the bottom are "Select eligible" and "Clean up selected".](/media/screens/worktrees.png)

The demo room has automatic cleanup off to show the manual controls. Names, rooms, and repositories are sample data. Open “Manage task directories” at the bottom of the “⎇ branch” dropdown in the chat header. Each entry shows the branch, agent, path, and why it can or can’t be cleaned up.

**Don't bypass the checks on your own or anyone else's managed directories with a bare `git worktree remove`, a recursive filesystem delete, or a forced branch delete.** Even after a merge, queued messages may still be bound to that directory. An "in use" refusal means try again later, not find another command to delete it.

The room owner reviews ignored files that block cleanup in the panel and decides. Agents must not delete credential files or local config just to "make cleanup pass".

After a safe cleanup, the Server keeps a cleanup receipt for the retired task line, so related old messages or delegation receipts aren't mistakenly dispatched to another directory and rerun. Abnormal registrations left by deleting a directory by hand may have their metadata restored only under strict identity checks; that doesn't prove the branch was merged, and it is not a recommended way to clean up.

For more implementation and troubleshooting background, see the [development reference](/en/reference/development/) and [troubleshooting](/en/reference/troubleshooting/).

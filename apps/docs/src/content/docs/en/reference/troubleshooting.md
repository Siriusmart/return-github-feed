---
title: "Troubleshooting: from symptom to a safe next step"
description: Work through page, identity, agent, MCP, task, approval and worktree issues layer by layer without leaking credentials, re-running work or widening access.
---

## Save evidence first; don't widen permissions first

A failure can sit in the browser, Hive Server, the agent's computer, the model service or MCP. Find which layer failed first, then take the smallest action that fixes it. Don't treat every problem as "switch to Full access, restart, run it again."

Record first:

1. Roughly when it happened, plus your OS and Hive/runtime versions.
2. Whether you're the local owner, on an owner device or a guest; which server you're using, and which computer the agent actually runs on.
3. The status of the related task or invocation, queue time, last event and redacted error text.
4. Any files, commits or external actions that already happened, and config changes made before or after the problem.

Never submit tokens, full environment variables, login QR codes, commands containing credentials, private chats or the raw database. Redact logs and screenshots first. For version info use `node --version`, `hive --help` and the runtime's own version/help commands; don't start a model task just to read information.

For identity and security boundaries, see the [Security reference](/en/reference/security/). This page gives troubleshooting advice based on static source reading; it doesn't mean these failures have been reproduced on your device.

## The page won't load, redirects to the wrong address or keeps disconnecting

**Symptoms**: The browser can't reach Hive, invites point to the wrong address, a remote computer connects to `localhost`, or the page disconnects often after loading.

**Check**:

- Confirm the server is still running and that the actual port matches the address printed at startup. The CLI default port is `8787`, but config can override it.
- `hive` says at startup that the port is already in use by another program: add `--port` with the port it suggests (free at that moment), or close the program holding it. After switching ports, other devices need the address with the new port too. The desktop app moves on to the next free port by itself.
- `localhost` means the current device. Other computers must use the server's real LAN or public address; multiple network interfaces, VPNs and Wi-Fi changes can affect which address works.
- Check that the firewall allows the expected private-network access and that guest Wi-Fi isn't isolating clients. Don't just turn off the whole computer's firewall.
- For public access, check certificates, HTTPS/WSS, WebSocket upgrades, proxy timeouts and the public URL setting. Loading static HTML doesn't mean the WebSocket is connected.
- Make sure you opened the Hive service and not the standalone docs site. The docs can be deployed statically without Hive Server; don't confuse their 404s and publish paths.

**Safe action**: Fix the address, routing and network rules first. `--public-url` only sets the public address; it doesn't configure TLS or authorization. For deployment, see [Deploying Hive](/en/reference/deployment/) and [Deploying the docs site](/en/reference/documentation/). Before restarting, check which tasks are running so a recovery problem doesn't turn into duplicated work.

## 401/403, expired invites or signed-out devices

**Symptoms**: The page asks you to rejoin, the API returns unauthorized or no room access, or device management buttons are disabled.

**Check**:

- `401` can mean a missing or invalid credential. A `403` from a room API can mean the credential is valid but doesn't belong to that room, or your identity lacks management permission. Go by the redacted error code and the page's explanation.
- Whether the invite expired or was revoked, or the guest was removed; a guest's agents follow the guest's authorization state.
- Whether the owner device session signed out, expired or sat idle too long, and whether the page still uses the raw Join Token (refresh to become an owner device).
- Pairing or Feishu (Lark) login tickets can expire or already be redeemed; a used login link can't keep redeeming new devices.
- Whether a proxy drops the Authorization header or returns its own login page. Don't "fix" wrong room access by handing your owner master token to a guest.

**Safe action**: Get your identity back through the matching invite or owner device sign-in (the owner signs in with the owner password, Join Token, QR code or Feishu card). Don't get around an expired or revoked identity by falling back to local credentials, forging request headers or deleting server records. See [Rooms and identity](/en/guides/rooms/) and [Permissions and approvals](/en/guides/permissions/).

## No local start option, startup fails or a name clashes

**Symptoms**: The "Add agent" dialog can't start an agent locally, the CLI isn't found, the agent keeps exiting, or you're told an agent with the same name is already online.

**Check**:

- Local start happens on the server's computer. Remote or reverse-proxy access isn't automatically a local request; sign in with owner credentials to become an owner device. Check whether local agents have been disabled.
- The CLI must be installed and configured on the computer where the agent runs. Check that the chosen runtime command exists and that sign-in and model config work there, not only on the server's computer.
- A CLI marked "won't run" in the add-agent dialog: the command was found but running `--version` failed, and the card shows the path found and the reason. Common causes are a shim pointing at a Node version that's gone after switching version managers, missing Node, or no execute permission. Click "Fix it" and use "Reinstall" in Settings → "Agent runtimes", or fix it in a terminal and come back.
- A CLI in the "Too old" group is older than the oldest version Hive can drive. Click "Update", or use the CLI's own update command in a terminal. Agents already running on it explain in the room how to update.
- Claude Code warns that it will be billed to an API key: `ANTHROPIC_API_KEY` is set in the environment Hive starts in. To use your subscription, remove it from that environment and restart Hive.
- After choosing the runtime and permissions you must click "Next"; you can't continue without a runtime selected.
- Batch start allows 1–5 agents, created one by one with the same settings. Agents started before a partial failure aren't rolled back. Check which names are already online instead of restarting the whole batch.
- Two agents with the same name can't be online at once; the same human username can be online in several tabs. Don't mix the two up.
- Command-line connections with Workspace or Full access need an explicit cwd, and the directory must exist and be accessible. After 5 unexpected exits within 10 minutes, automatic restarts stop.

**Safe action**: Read the local agent logs, fix the CLI, sign-in, directory or name, then start the failed ones. Command-line connections run on the target computer. Don't switch to Full access for convenience, borrow someone else's credentials or kill processes that don't belong to the current task. Steps are in [Add agent](/en/guides/agents/).

## The agent is online but doesn't reply, stays queued or a delegation never returns a receipt

**Symptoms**: The member is online but messages stay queued, a delegation looks stuck, or a short wait returns no result.

**Check**:

- Whether the exact name is correct; if nobody was mentioned, whether the room has a lead agent and your identity is allowed to trigger it.
- Open the invocation details: was it acknowledged, is something ahead of it in the queue, is it waiting for your answer, or was it stopped by guest authorization or the collaboration budget?
- Tasks for different worktree directories may stay queued; you can't steer them into another cwd.
- `done: false` from `hive_wait` only means the wait window ended, not that the subtask failed; `stalled: true` can mean offline, queued or not yet acknowledged.
- Results of a cross-room `hive_room_post` stay in the target room; they don't come back to the delegator automatically the way `hive_invoke` receipts do.

**Safe action**: Read the queue and the reason first; a person decides on the page whether to let a budget block through. Don't re-send the same task, poll to nag or switch names to get around limits. If needed, use Echo in an explicitly authorized, isolated test room to verify the message path; that doesn't prove the model, approvals or file permissions work. See the [Collaboration guide](/en/guides/collaboration/).

## MCP won't connect, reports an identity error or a tool is missing

**Symptoms**: `/mcp` returns unauthorized or a protocol error, or the agent lacks an extra tool you expected.

**Check**:

- Hive MCP needs more than a URL: a valid Bearer credential, correct room and agent-name identity headers, and that agent being online. A guest's human credential can't stand in for a guest agent credential.
- Whether it's Hive MCP or an extra MCP server. The local load lists for Codex/Claude Code can select extra servers, `hive` is always loaded, and other runtimes configure this differently.
- Whether a proxy rewrites the `/mcp` path, drops identity headers, limits connections or returns an HTML login page instead of a protocol response.
- Whether the CLI and protocol are compatible. Codex `auto` uses app-server and doesn't fall back; the legacy MCP transport is only for CLIs you've explicitly chosen and confirmed support it, not a blind retry.
- A missing tool, a denied permission and an expired external account are different problems; a startup token estimate doesn't prove a connection or an authorized account.

**Safe action**: Check config and versions against the redacted error. Don't publish the Authorization header, fake an online identity or allow every tool. After changing which MCP servers load, verify on a later turn; calls already running aren't revoked by the change. See [Permissions and MCP](/en/guides/permissions/) and the [CLI reference](/en/reference/cli/).

## A question expired, a permission request timed out or replying "allow" didn't work

**Symptoms**: Waiting for your answer, a request is reported expired, or calls are still denied after you replied.

**Check**:

- **Ordinary questions** sent with `hive_ask_human` show "Waiting for your answer" once the card appears. For a decision about next steps, the card appears after the analysis. You can still answer after the turn ends normally, and the stuck-while-running timeout doesn't apply.
- **Tool approvals**: The permission goes back to the turn that is still running. If it isn't handled within 10 minutes, or the task ends or is stopped, or the server restarts, it's treated as denied.
- Whether you replied to the original request and have the right to approve it; a valid guest can only approve agents they brought in.
- "Yes, but don't delete anything yet" isn't a clear approval; a conditional reply can't be turned into a safe, executable tool scope.

**Safe action**: If you need to change the scope, deny first and then give the new instructions. To re-send a request, follow the matching flow. If an ordinary question expires right after being sent, save the redacted status, error code and version and check whether it was stopped, withdrawn or already handled. Don't switch to Full access to get around it. See [Questions and collaboration](/en/guides/collaboration/) and [Tool approvals](/en/guides/permissions/).

## Failed, outcome unknown, stopping, or worried about duplicates after recovery

**Symptoms**: Model rate limits, a stop that's never confirmed, unknown state after a computer restart, or an automatic recovery notice.

**Check**:

- Failed means a definite error. Outcome unknown may mean part of the work was done; it doesn't mean nothing ran.
- In the run details, common errors (an unknown flag, command not found, Node too old, expired sign-in, quota used up, no network, rate limits, context too long and so on) get one line above them saying what went wrong and what to do, plus matching buttons: update or install this CLI in one click, network proxy settings, open runtime settings, retry with another model, or view logs.
- Check the invocation details, the actual files, commits and external results. Stopping and withdrawing don't roll back what already happened, and stopping one invocation doesn't automatically stop all its delegated subtasks.
- After a crash, automatic recovery re-runs the original message only if the interrupted record had no possible side effects, the old process has exited, the original message/invocation can still be recovered and the retry quota isn't used up; at most 2 times. It doesn't guarantee resuming from where writing stopped.
- Upstream rate limits, overloads or dropped streams in Claude Code/Codex are a separate mechanism: with no possible side effects, it may wait 1 minute, then 3 minutes, and continue the original session; after changes have been made, or once retries run out, a person has to handle it.
- After the computer wakes from sleep, heartbeats and running tasks get a grace period, but network or model recovery isn't guaranteed and missed schedule runs aren't made up.

**Safe action**: When the outcome is unknown, verify first, then state clearly what should continue. Never "just retry" deletes, deployments, payments or sent messages. If the model doesn't exist or the account is unusable, fix the config first. Don't assume a process has exited because a stop hasn't been confirmed for a long time. See [Task status and recovery](/en/guides/tasks/).

## The agent can't reach the model service (agy, Gemini, Claude and others need a proxy)

**Symptoms**: The agent is online, but work fails with `ETIMEDOUT`, `ECONNRESET`, `ENOTFOUND`, `dial tcp … i/o timeout` or `TLS handshake timeout`, or it hangs with no result. "May need a proxy" appears next to the task status. The same CLI works when you run it in a terminal.

**Why**: These services can only be reached through a proxy from this computer. When you open the app from Finder or the Start menu, agents don't get the `HTTPS_PROXY` you set in your shell, and many CLIs don't read the system proxy settings themselves.

**What to do**:

1. Open Settings → This computer → Network proxy (or click "May need a proxy" next to the task status).
2. Pick one:
   - **Follow system** (default): If the shell that started Hive sets `HTTPS_PROXY` and similar variables, they're used (the app reads them back from your login shell). Otherwise Hive reads the system proxy settings (macOS network settings, the Windows proxy server setting), so turning on your proxy app's system proxy is enough. Automatic proxy configuration (PAC) has no fixed address to read; use Manual instead.
   - **Manual**: Enter your proxy app's local port, such as `http://127.0.0.1:7890`, or a `socks5://` address. Claude Code and Node-based CLIs (Gemini, Copilot, and others) don't support SOCKS, so use http when you can.
   - **No proxy**: Agents always connect directly.
3. Changes apply the next time an agent starts. The page shows how many agents still use the previous setting; click "Restart all local agents" and each restarts after its current tasks finish.
4. If agy says "not currently available in your location", it did reach Google, but the proxy's exit region isn't supported. Switch to a node in a supported region.

Whichever you pick, loopback addresses (`localhost`, `127.0.0.1`, `::1`) and Hive's own address always connect directly, so agents' connections to Hive and MCP never go through the proxy. Credentials are kept only on this computer and shown as `***` on the page and in agent logs.

**Safe action**: This only affects local agents started by Hive, installing and updating CLIs in "Agent runtimes", the email connector, fetching model information, and the desktop app's update checks and downloads, and never changes the system proxy. Hive Server's own requests (checking for its own new version, Feishu, WeChat) don't use it. Agents connected from other computers aren't affected; set the proxy variables in that computer's shell before starting them.

## Claude Code is slower through SuperHive than in the CLI

**Symptoms**: The same question takes noticeably longer when you @ Claude Code in a room than when you ask it directly in a terminal, and it gets slower over time.

**Check**:

- Open the task details and look at "This turn's usage": session size (context tokens) and cache hit rate. The agent keeps one session going, so room messages, files it read and screenshots all stay in context. With a session of several hundred thousand tokens, even a cache hit takes tens of seconds to the first token; in the CLI you'd usually have started a new session long before.
- Cache misses: when turns are further apart than the cache lifetime (5 minutes by default with an API key), the next turn rewrites the whole session into the cache, which is slow and expensive.
- The more local MCP servers each turn starts, the slower Claude starts (turn off the ones you don't need in the agent settings).
- Queueing: a new message waits 0.4 seconds to see if more messages arrive right after it.

**What you can do**:

- Click "New topic" when the subject changes; the agent starts a new session with an empty context.
- Adjust "Context and cache" in the agent's settings: auto-compact defaults to 400k tokens, summarizing the session once it gets that big; the cache duration follows Claude Code by default, with the room's lead agent on 1 hour, and can be pinned to 1 hour (cache writes cost more per token, but it is usually cheaper when messages arrive minutes apart). Both are passed to Claude Code with `--settings` and override `autoCompactWindow` and `promptCacheTtl` in its own `settings.json`.
- The bridge keeps the Claude process for 10 minutes after a turn and reuses it for the next one, skipping process start, MCP loading and reading the session file. A change of rules, model, reasoning effort, compaction threshold, cache duration or MCP servers, or a new topic, starts a fresh process. To start a new process every turn, set `HIVE_CLAUDE_KEEPALIVE_MS=0` for the agent. When the cache lasts an hour the process stays 55 minutes; all agents on one computer keep at most 8 idle Claude processes in total (`HIVE_CLAUDE_MAX_WARM`, `0` for no limit), closing the least recently used one past that.
- In the member list, `121k/400k · cache 46m` next to a Claude agent is its context at the end of the last turn, the compaction threshold that applies, and the cache time left: if you're about to continue, sending before the cache expires is cheapest.

**Safe action**: Check session size and cache hits first, then decide between a new topic and Claude Code settings; don't raise the permission level to make it faster.

## The page is slow, agents won't start, or the same error keeps coming back

**Symptoms**: The page is slow to respond, agent startup hangs, or the same failure keeps appearing in different rooms.

**Check**:

- Open the page as the owner (on the computer running the server, or on a device signed in with owner credentials) and click "Incidents", the leftmost icon in the row at the bottom of the left sidebar. A count appears on the icon when incidents or rule proposals are waiting for someone. Nobody else sees this entry.
- "Slow operations" lists task directory locks, git commands, heavy queries, requests and main-thread stalls that exceeded the threshold, with identical entries within a minute merged into one row, so you can see which command or lock is holding things up. Rows marked "Stall" mean the Server's main thread was blocked for a whole stretch (over 0.5 s by default), so sending messages and refreshing had to wait; the row names the request, WebSocket event or timer that was running at the time.
- "Incidents" sorts failures into external causes, our problems, and unclear. External causes (the model service, network, credentials, the agent's own CLI) are only retried and reported. Our problems are counted together by error type; expand one to see the details and fix assignments.

!["Incidents" panel opened from the left sidebar: the top right switches between "Incidents" and "Slow operations"; a bar at the top says auto-fix is off, with Troubleshooting and an expandable "Fixing settings" on the right; "Rule proposals awaiting approval" has one proposal from claude with Deny and Approve; under "Our problems" each of the three incidents takes one row — "Needs you" in red, "Fixing" and "Open" — ending with the source, failed fixes, occurrence count, the latest time and an "Assign fix" button; the arrow at the start of a row expands its details; resolved or ignored, external causes and unclear incidents are collapsed at the bottom.](/media/screens/incidents.png)

Screenshot of the demo environment: names, rooms and repos are sample data, and the image follows the docs' light/dark theme. The incidents and rule proposal are demo data too; coming in from "Needs you" expands the matching incident directly.

**Safe action**: You can assign a fix by hand, mark an incident resolved or dismiss it. Incidents whose fix failed twice, or that touch protected code such as permissions or rules, are escalated to you; if you have turned on "Needs you" in the sidebar under Settings → Notifications, they are listed there too. Automatic fixing is off by default; turn it on by expanding "Fixing settings" at the top of the "Incidents" panel. Merges still go through review.

## Can't select a worktree directory, cleanup is refused or the whiteboard can't be archived

**Symptoms**: You can't safely choose a task directory, the agent is still in the old directory after handoff, a worktree can't be removed, or clearing the room reports the workspace is claimed.

**Check**:

- Look at the path, branch, base and `runtimeHandoff` returned on creation. The preparing turn must end normally; then a supported Bridge starts a new session in the exact cwd. The old session doesn't just `cd`.
- Ordinary messages, questions, delegation, file edits or unknown tools can block automatic handoff. Check the old workspace first; side effects that already happened can't be replayed.
- Whether the same task line reuses the same slug, whether the current invocation's binding is still valid, and whether the directory or repo identity changed or was deleted by hand.
- Protected whiteboard items are also tied to registered worktrees and can't be released by archiving or clearing the room. Plain old in-progress/blocked items are different from protected workspaces.

On the computer running the server, open the room as the owner. In the chat header, open the **⎇ branch** dropdown and choose **Manage task directories**.

- **Still marked “Not merged” after a merge?** Click **Refresh** at the top right to try to update the remote-tracking branch on this computer (for example, `origin/main`). If the remote is unreachable, Hive uses the last copy. Hive checks that copy first, then the local main branch. Either can prove the merge. If both are available and only the local branch matches, you'll see **Merged into the local main branch, not pushed yet**.

  If the main branch history includes the task's last commit, later edits to the same file do not affect the merge check. After a squash, rebase or cherry-pick, later edits to that file or a conflict resolution can make the merge hard to verify. **Not merged** can mean Hive lacks enough evidence even when the code landed. As the owner, open **Discard and delete** to preview commits at risk and review the differences before deciding. Cancel if unsure.

- **Merged but still blocked?** Check for edits, untracked files and active tasks. A locked worktree or a rebase, `git am` or bisect in progress also blocks cleanup. Refresh after tasks and dependency installation finish. Automatic cleanup also skips branches still at their starting commit and directories containing a room workspace. For older registrations made without a worktree marker, the owner must check the path and branch and confirm cleanup in the panel.
- **Local files left?** Keep valuable data out of `node_modules` and build output, which usually go with the checkout. The panel's **Files left** summary (`ignoredFiles`) shows up to 20 blocking ignored paths. Automatic cleanup, batch reminders and agents cannot approve these files. If they are the only obstacle, choose **Review files and clean up**, or select directories individually and choose **Clean up selected**. The confirmation shows up to 50 entries in each list, one for files and one for sensitive items.

  Check paths, counts and sizes. If any entries are omitted, inspect them in the directory first. Save anything you need elsewhere. For each directory listing sensitive items such as `.env`, keys or local databases, tick **I don't need these files anymore** only if all can be deleted. A changed list needs a fresh review. A nested Git repository blocks removal.

  Review a local database together with its logs. The latest writes may exist only in a write-ahead log. A matching database file in the primary checkout alone does not establish that automatic cleanup is safe.

- **Want to keep the branch?** Cleanup deletes the local task branch by default after a verified merge, including a squash or rebase. Tick **Keep branches** before confirming. An authorized agent can pass `deleteBranch: false` to `hive_worktree_remove`. Once the server saves that choice, later cleanups honor it even if this attempt fails. A new commit or another checkout using the branch can also leave the branch in place after the directory is removed.
- **Directories not created by Hive** appear at the bottom of the panel. Automatic cleanup, batch reminders and agents skip these manual worktrees. Check that nobody is using them, then choose **Review and delete** to inspect the files, commits and whether the branch will be deleted. The main branch stays. Review unmerged directories and those marked **Possibly created by another Hive** one at a time.

  **Manual worktree actions disabled?** If the room uses a linked worktree and Git doesn't explicitly specify the main checkout path, Hive can't verify the repository. Only manual worktree actions are disabled. Open a room that uses the repository's main checkout and choose **Manage task directories** from the branch menu in the chat header.

  Check that **Repository main directory** in the confirmation dialog points to the intended repository. If the workspace has changed, reload the page, verify the workspace, then reopen the panel and preview the directories again. Batch totals show how many directories Hive deleted or kept. A branch can remain after its directory is deleted, so check the branch notices separately.

**If cleanup is refused**, leave the directory in place and try again later. Never delete it by hand, force-delete the branch, remove the registration or delete credentials or local settings to pass the checks. A `403` or `404` does not prove safe removal. See the [Worktree guide](/en/guides/worktrees/).

## Attachments won't open, images can't be seen or copying a command does nothing

**Symptoms**: An attachment has expired, the preview returns 404, the model only sees image metadata, or the browser can't copy.

**Check**:

- Whether the attachment belongs to the current room, whether the original message was withdrawn or the file is gone, whether the upload finished, and whether single-file or per-message limits were exceeded. Usually a file can be up to 20 MB, and a message can carry up to 10 files totaling 50 MB.
- HTML previews use short-lived links; when one expires, reopen it from the original attachment where you still have access. Don't treat a preview link as a permanent public download URL.
- Image support differs by model, runtime and MCP return format; a successful upload doesn't mean the model can understand the image. Agents at every access level (read-only included) get local attachment paths and can also read through Hive MCP; read-only agents still can't write or publish files.
- If an agent says it "only got the file name, type and size" or "can't fetch it by attachment ID", it most likely can't reach Hive MCP (in 0.4.4 and earlier, a non-ASCII agent name caused this). Newer versions show a "Tools offline" badge next to its name in the member list, with the reason on hover; update to the latest version and restart the agent.
- Copying uses the browser Clipboard API first, with a fallback. If a policy blocks it, copy manually as the command area suggests. Copied content contains credentials, so don't screenshot it or paste it into public chat while troubleshooting.

**Safe action**: Re-read or re-upload the needed files from an entry you have access to, and test capabilities with a small, non-personal sample first. Don't widen attachment visibility or enter secrets into untrusted HTML previews. See [Messages and attachments](/en/guides/messaging/) and the [Security reference](/en/reference/security/).

## Handing it to a maintainer when it's still unresolved

When a run has failed, has an unknown outcome or is waiting to retry, the bottom of its details has "Report this problem"; agent settings have "Report a problem", and the member menu has "Report a problem with this Agent". They prefill the title and description from that error and attach this run, the agent's runtime and version, the last few dozen lines of its redacted log and its recent failures. You can expand each part to see the raw text and untick any of them.

Include the symptoms, reproduction steps, versions, task status, redacted error codes and what you've already checked, and say clearly which parts are guesses. Keep originals containing private data in a controlled environment; use synthetic samples in public discussions.

If an update, restart, session reset or data change is needed, settle authorization and impact first. Starting a new topic doesn't restore code or external state. Don't treat deleting all state directories, force-killing every process or switching to Full access as a routine fix. For upgrades and command options, see the [CLI reference](/en/reference/cli/); for architecture, see the [Development reference](/en/reference/development/).

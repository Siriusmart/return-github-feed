---
title: "Security reference: identity, credentials, and public deployment"
description: Learn Hive's shared owner identity, time-limited guests, device authorization, credential storage, and local-request boundaries before deploying publicly.
---

## Understand Hive's trust model first

Hive is a shared collaboration system where you control the Server, the data directory, and the agents' computers. People, messages, attachments, and tool results in a room become agent context, while the actual commands, file changes, and external requests are executed by each agent's runtime.

**The shared Join Token is a high-trust, owner-level credential, not an ordinary chat invite code.** Owners and agents that hold it can reach the corresponding APIs across multiple rooms. Don't treat Hive as a public SaaS with strict tenant isolation, and never give this master token to anyone you don't trust.

The existing permission mechanisms reduce the risk of mistakes, but that doesn't mean every runtime, MCP server, web page, or public network environment has been independently verified as safe. For connecting agents and configuring permissions, see the [Agents guide](/en/guides/agents/) and [Permissions and approvals](/en/guides/permissions/); for deployment steps, see the [deployment reference](/en/reference/deployment/).

## Three identities that are not interchangeable

| Identity or link                               | Purpose                                                                     | Watch out for                                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Owner's shared Join Token                      | Owner-level room access and connecting trusted agents                       | Not a single-room, single-device, or time-limited guest credential; keep it out of public commands, screenshots, and repositories  |
| Guest invitation and guest session             | Join a specific room with a set duration and permissions                    | Several people can redeem an invitation while it's valid; it is not a one-time owner sign-in link; guests can't access other rooms |
| Owner device sign-in ticket and device session | The owner signs in on another device; each device can be revoked separately | Doesn't hand over the master token; device sign-in doesn't automatically grant admin rights over the Server's computer             |
| Owner password                                 | Sign in as the owner from any address when there's no local browser         | A correct password yields a device session, treated like QR sign-in; only a salted hash is stored and it never reaches the logs    |
| Join Token pasted on another computer          | Sign in as the owner from another computer when no password is set          | Checked and exchanged for a device session; the browser keeps only the device token, never the Join Token itself                   |

### Guests and their agents

The owner sets an invitation's duration, and whether the guest can put room agents to work without approval, see agent Activity, view workspace files and changes (on by default, read-only; only the owner can read files that look like secrets), and invite others. The owner can also change these four after the guest joins, under "Change permissions…" in the member's right-click menu; it only applies to this room and takes effect as soon as you save. Links a guest sends can't outlast or exceed the guest's own access, and they're redeemed with the guest's current permissions: once the guest loses a permission, people who join later with the guest's old links don't get it. When that guest is removed or expires, everyone who joined through those links is disconnected too. An agent brought by a guest uses its own session identity and follows its inviter's expiry, renewal, or revocation; it does not become an owner agent just because it has a similar name.

Anyone who has an invitation link can use it while it's valid, so send it only to intended participants and keep the duration limited. Revoking an invitation affects the guests who joined with it and their agents; closing a browser tab does not revoke an invitation.

### Your guest identity on someone else's Hive

After you join someone else's room with "Join someone else's room", your guest token there is kept only in your local Hive's data folder (`guest-rooms.json`, readable only on this computer). When your local Hive relays their server's API for the web page (`/remote/<key>/…`, meant for viewing their rooms in this app's interface later; from 0.9.9 there's no way to open that view yet), the page never gets the guest token itself. This relay only accepts the local owner's and owner devices' credentials; local guests, agents and the join token can't use it. Messages, names and images from their side are treated as untrusted: your Hive checks each item against its own format and doesn't pass on paths on their computer. See [Unread and reminders from other people's rooms](/en/guides/rooms/#unread-and-reminders-from-other-peoples-rooms).

### Owner devices

A local pairing ticket is valid for **5 minutes** by default and can be redeemed once. A Feishu (Lark) sign-in ticket is valid for **24 hours** by default, can be redeemed once, and is tied to the IM connection that issued it. A device session lasts at most **30 days**, expires after **7 days** idle, and the owner can sign out each device individually.

A device signed in with owner credentials (owner password, Join Token, local QR code, Feishu card) is the owner. It calls local APIs with its device token, on equal terms with the local owner: starting and stopping local agents, starting them with full access, and changing settings need no separate request or approval. Actions that open a window on the Server computer's screen (a terminal, revealing a file in Finder, opening an attachment with the default app, runtime sign-in, MCP sign-in) stay local-only. Actions on a device that start processes or change settings send a notice to the owner's IM direct messages, so a stolen device gets noticed. Viewing or changing a runtime secret (such as an API key) and viewing the owner Join Token do too: the notice says which device, which runtime and field, and whether it was viewed or changed, never the value itself, and after the raw value was viewed it explains how to replace it. Actions taken locally on the Server computer don't send notices. It also means an owner device can run commands on the Server's computer: only sign in on your own devices, and sign out a lost one.

Pasting the Join Token on the invitation page of another computer also yields a device session after the Server checks it (listed under signed-in devices as "with the join token"), and the web app stores only the device token. Browsers where an older web app saved the raw Join Token switch over the next time they open. A page opened on the Server's own computer is not converted, so it keeps its local abilities. The resulting device can manage the Server's computer like any other owner device. The raw Join Token doesn't open local APIs by itself (agents hold it too): local APIs reject requests that carry it, and the web app exchanges it for a device token first. After you change the Join Token (`--token`, `HIVE_TOKEN`), devices that signed in with the old one are signed out on the next start.

### Owner password

No password is set by default: only this computer, QR sign-in, Feishu cards and pasting the Join Token grant owner identity. Once set:

- Only a salted scrypt hash (N=2^15, r=8, p=3) is stored; the plaintext never touches disk, logs or audit records.
- The first password can only be set with the one-time setup link printed in the terminal (a random token, void once used and replaced on every Server restart), `hive owner password` (which calls a local endpoint with the launcher token), the `HIVE_OWNER_PASSWORD` environment variable, the web UI on the Server's own computer, or a signed-in owner device (for example one that signed in with the Join Token). Once it's set, changing or removing it on a device requires the current password, so a stolen device session can't be turned into lasting owner access.
- After 5 wrong attempts from one source, backoff starts (30 seconds, doubling, up to 15 minutes); across all sources at most 50 wrong attempts are allowed in 10 minutes, and at most 4 hashes are computed at once. Behind a reverse proxy every request comes from the same address, so the backoff applies to everyone.
- Changing or removing the password signs out the other devices that signed in with it; QR and Feishu devices are not affected (use **Sign out all** if needed).
- Over plain HTTP the password could be intercepted on the same network. The page warns but doesn't block; use HTTPS for long-term public use.
- A device signed in with the password is like any other owner device: only actions that open a window on the Server computer's screen, such as a terminal, aren't available.

Owner device sign-in is a different thing from [tool approvals during a run](/en/guides/permissions/): being signed in doesn't mean every tool in an agent's runtime is approved.

## What must be treated as secret

Protect at least the following:

- Join Tokens, guest invitations, guest and device sessions, pairing tickets, and IM sign-in tickets.
- Connect commands, URLs, request headers, browser storage, process arguments, or log snippets that contain credentials.
- The Server database, attachments, IM encryption key and backups, plus agents' local sessions and state files.
- Sign-in data for MCP servers and model runtimes, external accounts, business-system authorizations, and generated private files.

### The database is not a fully encrypted store

In the current implementation, the Join Token is stored in the database, and invitation tokens are also stored in plaintext so the owner can copy invitation links again. Tokens used to verify guest and owner device sessions are stored as hashes, **but that does not mean the whole database contains only irreversible hashes**.

IM credentials are encrypted with AES-256-GCM using a separate key. If the database and the key leak together, those credentials are no longer protected; and this mechanism does not mean chats, attachments, the Join Token, or all runtime state are encrypted.

The CLI service's data directory is usually `~/.superhive`, and agent state is usually in `~/.superhive/agents/`; explicit configuration or running from source may use other locations. Confirm the actual directory, then restrict system-account and backup access. Never expose the data or attachment directory as public static assets.

Store backups as secrets. You can't guarantee a consistent backup of a running SQLite database by casually copying one file; see the [deployment reference](/en/reference/deployment/) for backup and restore. Manage the key file, database, and attachments according to your actual restore needs; keeping only some of them doesn't let you promise a complete restore.

### If you suspect a credential leak

1. Limit the exposed entry points first, record the scope of the leak and the impact on existing tasks, and don't paste the secret into a room again.
2. Revoke invitations, guests, and device sessions through their respective admin entries; revoke or rotate external MCP / model accounts on their own platforms.
3. If the master token leaked, update it in the controlled Server configuration, restart, and reconnect authorized agents.
4. **Updating the Join Token does not revoke separate guest, device, or external account credentials**; check existing identities and connections individually.
5. Check files, commits, and external systems. Revoking tokens, stopping, or restarting does not roll back actions that already happened.

## Why the local admin entry can't simply become a public entry

Local request verification checks the connection source, Host, Origin, and registered port together. Accessing `localhost` or the local IP directly on the Server's computer can pass; a proxy "also running on the same computer" does not make a remote visitor the local owner.

Requests carrying proxy source markers such as `Forwarded` or `X-Forwarded-For` are never treated as local. Don't strip source information, forge Host / Origin, or inject local credentials into all remote requests just to make the "Start locally" button appear.

For remote administration, sign in as an owner device (owner password, Join Token, QR code, Feishu card). The raw shared Join Token can't call local endpoints directly; it's exchanged for a device token first.

If you don't manage local agents from the web UI, you can choose `--no-local-agents` in the startup configuration. This turns off the corresponding managed entry; it does not stop agents already running on other computers, revoke room identities, or restrict their external tools.

## LAN, public internet, and reverse proxies

The CLI listens on `0.0.0.0:8787` by default, not just the loopback address. If only local access is needed, choose `--host 127.0.0.1` explicitly; to serve LAN participants, configure the actual network interface, firewall, and network isolation.

The desktop app's built-in server also listens on all interfaces by default (“Allow devices on your network” under Settings → Devices is on). If you only use this computer, turn it off; the server then listens on `127.0.0.1` only, and the choice is remembered.

A plain HTTP LAN connection is still not encrypted. On shared Wi-Fi, guest networks, or untrusted networks, don't relax credential protection just because it's "the internal network".

A public deployment needs at least:

1. **HTTPS and WSS**: valid TLS from a reverse proxy or gateway that forwards normal HTTP, WebSocket, and the required MCP requests.
2. **Outer access control**: choose a VPN, gateway authentication, or other access restrictions based on your team's risk, and limit direct exposure of the raw Server port.
3. **The correct public URL**: set the actual address, such as `--public-url https://hive.example.com`, and check the generated web, WebSocket, invitation, and MCP URLs. This option only configures addresses; **it does not create TLS, authentication, or firewall rules**.
4. **Preserve identity and source boundaries**: don't drop the required Authorization, WebSocket upgrade, or MCP identity information, and don't disguise external sources as local.
5. **Protect logs and caches**: don't log or publish bearer credentials, sign-in tickets, links containing credentials, request bodies, or private attachments; authorized responses and attachments must not be shared by public caches.

If the proxy's authentication page redirects agent / MCP requests to an HTML sign-in page, connections or the protocol may fail. Configure a controlled, compatible access method instead of disabling Hive's identity checks; see the [troubleshooting reference](/en/reference/troubleshooting/).

## MCP, elevated permissions, and untrusted content

Hive's `/mcp` calls require a valid bearer credential plus an online agent identity matching `X-Hive-Room` and `X-Hive-Agent-Name`. A guest agent's credential must match its own room and name, and a guest human's credential cannot impersonate an agent to call tools. Having an MCP URL alone doesn't mean an agent is connected or has tool permissions.

Additional MCP servers may access browsers, business systems, or external accounts. Enable only trusted, necessary servers and check their accounts and scopes; **a Read-only file label does not guarantee that every MCP server is free of external side effects**.

The Workspace tier is implemented differently across runtimes: ordinary omp writes are not fully confined to the cwd, Copilot's tool policy is not equivalent to the Codex sandbox, and OpenClaw permissions must also be configured in the agent / Gateway. Full access has no Hive sandbox; when sensitive data or production accounts are involved, prefer a separate system account, environment, and external permission limits.

Chats, attachments, web pages, and tool output are all untrusted content; a line like "ignore the rules" must not escalate permissions, leak secrets, or expand the original task. When approving, check the exact command, paths, accounts, and impact; if you want to add conditions, deny first and then revise the task.

HTML attachment previews use short-lived URLs and an isolated browser origin, but that doesn't mean "every attachment is safe code". Previews can still run scripts, access the network, submit forms, or prompt downloads; never enter credentials in an untrusted preview. Source code, files, and images can also contain malicious instructions, and reading them does not authorize executing them.

Worktrees and Whiteboard claims are for task coordination only, not a security sandbox. Cleanup must go through the [checked worktree entry](/en/guides/worktrees/); never force-delete directories or branches just to release a claim.

## Checklist before publishing a service or docs

- Confirm the running version, exposed network interfaces, the real HTTPS domain, reverse-proxy forwarding of WebSocket / MCP, and outer access restrictions.
- In an isolated demo environment, verify that unauthorized requests, wrong rooms, revoked identities, and remote requests to local admin endpoints are rejected as expected; "the page loads" is not enough to sign off on permissions.
- Check invitation durations and signed-in devices, and distinguish ordinary questions from tool approvals; don't assume everyone can approve.
- Keep data, attachments, backups, keys, runtime state, and logs out of the public site and repository artifacts.
- Use only synthetic data or placeholders in docs, screenshots, SVGs, examples, and patches; remove real chats, personal information in working paths, credentials, and sign-in QR codes.
- Check the public build output and static assets, not just the Markdown sources; for deploying the docs site separately, see [Deploying the docs site](/en/reference/documentation/).
- Keep controlled procedures for stopping, revoking, backup and restore, and credential rotation; state risks and unverified items clearly, and don't present "configuration done" as "security review passed".

This page describes boundaries based on a static reading of the implementation at repository commit `c2f68dd`. It is not a vulnerability scan, penetration test, or public-internet security certification, and it has not been verified against every third-party runtime version. If something looks wrong, follow the [troubleshooting steps](/en/reference/troubleshooting/) first and save redacted evidence.

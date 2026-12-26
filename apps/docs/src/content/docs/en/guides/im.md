---
title: Use Hive from Feishu (Lark) and WeChat
description: Connect Feishu (Lark) or personal WeChat to pick rooms, assign tasks, and get notifications on your phone, plus card, attachment, and risk limits.
---

## What it's for

An IM connection lets you send messages to rooms and receive task results while you're away from the Hive web app. It's a message channel between Hive Server and the IM platform, not a way to install agents on your phone: tasks still run on the agents connected to Hive.

We recommend first using the [Quickstart](/en/start/quickstart/) to confirm that tasks from the web app get replies, then connecting IM. That makes it easier to tell Hive connection problems apart from IM channel problems.

## Choose a channel first

| Capability or limit | Feishu (Lark)                                         | Personal WeChat                                          |
| ------------------- | ----------------------------------------------------- | -------------------------------------------------------- |
| How it connects     | Official open-platform app, set up via a QR-code flow | Tencent iLink channel; you must acknowledge the risk     |
| Task notifications  | Cards, status labels, and available action buttons    | Text notifications                                       |
| Answering questions | Interactive card options and more                     | Via text, switching to the web app when needed           |
| Images and files    | Sent and received both ways                           | Text only for now                                        |
| Where it works      | Owner direct messages; one group maps to one room     | Your own direct messages, text only                      |
| Default state       | Must be connected explicitly                          | Disabled by default; you must acknowledge the risk first |

Personal WeChat has no public open platform for third parties. This channel may violate platform rules and carries a risk of restriction or account bans, and message content passes through WeChat's servers. Don't treat it as an official WeCom integration, and don't use it with an account you can't afford to risk.

## Step 1: Connect from the web app

![The quick-actions toolbar at the bottom of the left sidebar: Incidents, Schedules, Progress, Connect IM (the speech-bubble icon), and Connectors above the user row. Screenshot of an isolated demo UI, cropped to the bottom of the sidebar.](/media/interface/quick-actions.png)

Screenshot of an isolated demo UI (cropped). It only shows the entry point; it is not a test of IM QR authorization or delivery.

1. Open the web app as the room owner and click "Connect IM" in the toolbar at the bottom of the left sidebar (the fourth icon, a speech bubble). It's not among the invite buttons at the bottom of the Members panel.
2. Choose Feishu, scan the QR code with Feishu, create or select an app as the page prompts, and confirm permissions.
3. If you choose personal WeChat, read the risk notice and check the box to acknowledge it, then scan and confirm login on your phone. If an administrator has disabled this channel, the UI won't offer the option.
4. Wait for the web app to show the connection result, then send `/help` in the corresponding direct message. With WeChat you must send a message first before you can receive pushes.
5. Check the current room with `/room` or in the connection settings, so you don't dispatch tasks to the wrong project.

The person who scans with Feishu sends messages as the room owner. Owner login and account binding should be done by the owner personally; don't send the QR code to an ordinary guest to scan for you, and don't treat it as a way to invite multiple people.

## Step 2: Pick a room and an agent, then send a message

| Command                         | Purpose                                                 |
| ------------------------------- | ------------------------------------------------------- |
| `/help`                         | See the actions this channel supports                   |
| `/room`                         | See or switch the room you're sending messages to       |
| `/who`                          | See members and who's busy                              |
| `/to`                           | Choose the default agent to talk to in the current room |
| `/level`                        | Set the notification level                              |
| `/scope current` / `/scope all` | Receive only the current room / all rooms you belong to |
| `/lang`                         | Change the IM prompt language                           |
| `/auto on` / `/auto off`        | Turn auto room routing for direct messages on / off     |
| `/web`                          | Get a link to the web app in a direct message           |
| `pending`                       | Repost cards still waiting for you at the bottom        |

In a Feishu direct chat with the bot, tap the menu button to the left of the input box, then **Switch room** or **Pick agent**. Tap a name to switch. A ✓ marks your choice without adding a confirmation message to the chat. The current room and recently selected rooms appear first. Switching rooms updates the agent list and restores your choice for that room. Tap **No preference** to clear it.

For longer lists, tap **View all rooms** or **View all agents** to open a selection card. With card buttons disabled, you get a numbered list. If an option has expired just after switching rooms, wait a moment and reopen the menu. For an older connection missing bot menu access, choose **Update permissions** in **Connect IM**.

You can also use `/to` to pick an agent for the current room. Ordinary messages without `@` go to that agent. Replying directly to an agent's card also determines the recipient. A uniquely matching `@` abbreviation is completed for you, but the first time it's still worth checking the full name.

With no default target or explicit recipient, the room's lead agent rules may take over. Don't casually mention a similar name in an ordinary sentence to probe the routing; use `/to` or an explicit `@` first.

### No need to switch rooms first

In a direct message, each message picks its own room, in this order. The first rule that decides wins:

1. **Name the room at the start**: `#room your message` goes to that room. A room ID or display name works, case doesn't matter, and an unambiguous start is enough (e.g. `#zw`). With `@Agent your message`, if the agent isn't in the current room but is in exactly one other room, the message goes there and mentions it. Your current room stays the same, but with auto routing on, messages that don't name a room in the next 15 minutes go there too (see 3).
   - If nothing matches, the message goes to the current room and the bot says so. If several rooms match, you get a card to pick one.
   - Sending just `#room` with nothing after it switches to that room.
   - `# Heading` (a space after #) and message numbers such as `#8784` are not rooms.
2. **Reply to route**: reply to any push (card, text, file, or the bot's acknowledgement), or keep talking in a thread started from a push, and the message goes to that push's room. If you also start with `#room`, the room you wrote wins.
3. **Auto room routing** (on by default; turn it off with `/auto off` or in the connection settings):
   - If you've been talking to one room in the last 15 minutes, the message stays there, unless it directly names another room or an agent that only lives in another room. Switching rooms, or picking who to talk to in the current room (`/to`, "Ask it more" on a card), counts as starting to talk to the current room.
   - Otherwise the Server makes one call to the smallest Claude Code model on this computer (`claude -p` with no tools, no MCP and no saved session), looking at room names, workspace folder names, agents and the last few messages in each room. It only moves the message when it's confident, and attaches "Move to another room": tapping it recalls the message from its room (stopping the tasks it started) and sends it as-is to the room you pick.
   - When the model is unsure, takes more than 8 seconds, or Claude Code isn't installed, keyword matching is used instead, and failing that the current room. Very short messages such as "ok" or "go on" aren't routed by content.
   - A message routed to another room this way (including the room you've been talking to in the last 15 minutes) is not taken as the answer to a question waiting in that room: to answer, reply to the question or send an option letter (such as `A`). Anything else goes in as a normal message, with a note that it wasn't counted as an answer. Messages that stay in the current room follow the usual answering rules.

Auto routing only applies to direct messages; group messages always go to the group's bound room. Each guess adds 3 to 5 seconds and costs very little. It uses Claude Code's own login on this computer, and the Server never handles credentials. The model only sees room names, workspace folder names, branches, agent names, a one-line summary of the last 3 messages in each room, and the message itself.

## Step 3: Configure notifications and handle task updates

Notification levels are "Relevant to me", "IM tasks & mentions", "All agents", and "All messages". By default you receive notifications from every room you belong to; narrow it with `/scope current`. The notification scope and the current room you send messages to are two separate things.

| Level                           | Content and frequency                                                                                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relevant to me (WeChat default) | Final results of your tasks, questions for you, mentions of you, failures and actionable states; immediate, with volume depending on your tasks.                                   |
| IM tasks & mentions             | Replies and progress for IM-started tasks, and mentions of you; final results and exceptions for your tasks are still retained.                                                    |
| All agents                      | Relevant updates arrive immediately; other human-facing agent messages are bundled per room about every 3 minutes.                                                                 |
| All messages (Feishu default)   | Other human members' messages and human-facing agent replies in the default room are bundled every 3 minutes; mentions of you, questions and actionable alerts arrive immediately. |

If you never picked a level, Feishu gets "All messages" and personal WeChat gets "Relevant to me". Up to 0.9.5 both defaulted to "Relevant to me"; Feishu connections that never picked one switch to "All messages" after the upgrade, and a level you picked stays. Personal WeChat doesn't switch: it can only push about 10 messages after the last message you sent, digests would use them up quickly, and after that questions for you and permission requests can't get through until you send another message. If Feishu is too much, change the notification level to "Relevant to me" in "Connect IM" in the web app, or tap "Notifications" in the IM control panel or send `/level mine`.

**Every level filters noise**: scheduled trigger notes for agents (`kind=schedule`), room notices (a lead agent set automatically, a rename, a group bound, `kind=notice`), echoes of your own web or other-channel messages, internal agent delegations and receipts (unless they mention you), agent-to-agent replies, and progress on tasks you did not initiate. Schedule creation confirmations, actual results, unknown outcomes and questions for you are not trigger notes and still follow task-notification rules. This does not cancel or stop schedules. When an agent delegates part of the work and reports back to you after the subtask receipt arrives, that report counts as the final result of your task and is pushed as usual (back to the original group for group-started tasks); the subagent's reply, the receipt itself and relays between intermediate agents are still not pushed.

"All messages" with "All rooms" no longer copies every room into one IM conversation: **other rooms only send updates relevant to you by default**. To include their ordinary messages, enable "Include all messages from other rooms" in connection settings (off for existing connections too). It only affects the "All messages" level and does not expand the room scope. Cross-room digests retain the room name and switch-room action.

Bundling produces about 20 digest cards per hour for each continuously active room (text digests on WeChat), rather than one notification per ordinary message. Empty windows send nothing. Long messages can split; mentions of you, questions, task results, exceptions and attachments are additional, so this is not a hard cap on total notifications. For the quietest option use "Relevant to me", and optionally "Only the default room".

- Feishu cards come in two looks, depending on whether you need to act. Agent replies, progress, messages that @ you, and other people's messages have no colored header: the first line is the sender's avatar (the same one as on the web), name, and tags such as "Progress", "@you" or "#other-room", with a grey "room · #seq · time" line below; the bottom row says where your next plain message will go (for example "Typing goes to rd-claude"; "Just type to keep asking it" when the card's agent is the one you're talking to, with the room name added when that's a different room, and the lead agent when you haven't picked anyone), plus "Ask it more", "Web" and "…". It describes where your typing goes, not who sent the card. Digests look the same, with "N new messages" and the time range on top and a small avatar and its own "Ask it more" for each entry. If the avatar can't be uploaded, the card is still sent, just without it.
- Questions, permission requests, failures, Outcome unknown, pauses and guest approvals keep a colored header, with the room at the start of the subtitle. The task text, reason, action and similar details are laid out as a grey block and two-column fields; buttons have icons, "Open on web" sits on the right, and the grey note goes at the bottom. Each answer option of a question is a full-width box: tap a row to answer with it. Once handled, the button row becomes a one-line outcome (such as "Retried" or "Allowed") and "View on web".
- When an Agent needs you to pick an option or type something mid-task (a Bee extension's select or input dialog, or pasting the redirected address during an MCP sign-in), it arrives as a question card, not a permission request: tap an option or reply with its letter, or reply to the card with your answer. These cards only go to the owner's direct messages; once the time limit passes, the turn ends or the Agent no longer needs an answer, the card changes to "Expired", "Closed" or "Withdrawn" and loses its buttons.
- Mid-task progress on your own tasks may also be pushed; a progress note is not proof of completion.
- If an Agent asks a question and then posts a note or progress update in the same turn, replying to that note (without @-mentioning anyone else) also answers the question it's waiting on, instead of becoming a new task for it. If the note was deleted, the turn's task has been stopped, or the question was withdrawn, the reply goes to that Agent as a normal message. This doesn't apply to permission requests or email approvals: reply to the request card itself.
- Supported cards let you answer options, approve, retry, or continue directly; these actions still go through Hive's permission and task-state checks.
- Replying to a card from another room posts to the card's room; you can't tell where a reply goes from your current `/room` alone.
- Someone @mentions you on another Hive (you joined a room there with "Join someone else's room", and their Hive is 0.9.6 or later): from 0.9.7 a card is also sent to your own Feishu DM, titled "xx mentioned you on yy", at every push level. It isn't sent to personal WeChat or to any group. Click "Open" to open that room on their page from the web page; replying in Feishu doesn't post to their room. It's on by default; turn it off per server under "Other people's servers" at the bottom of Settings → Notifications. See [Unread and reminders from other people's rooms](/en/guides/rooms/#unread-and-reminders-from-other-peoples-rooms).

### When a card waiting for you gets pushed up

In a busy direct message, cards waiting for your answer, approval or decision quickly scroll out of view. Feishu has no API for the bot to take you to a specific message, so Hive reposts the card at the bottom instead:

- **When you're told**: once the bot has sent 3 or more messages after a card that's still waiting for you, every card it sends after that gets a small line at the bottom, "N more items are waiting for you" (with the item's title when there's only one), and a "Move here" button. Cards that haven't been pushed up or are already handled don't count; group cards never get the line.
- **What the button does**: the waiting items are reposted at the bottom as they were, up to 3 at a time, oldest first; if more remain, the last reposted card carries the line again with "Open on the web". The old card changes in place to "Moved below ↓" and loses its buttons, so only one card per item can be tapped; the button shows "Moved to the bottom".
- **The new card works like the old one**: answer, approve, retry or dismiss right there, or reply to it to answer. Wherever you handle the item (either card, the web app, or another IM), the old and new cards all change to the outcome.
- **No spam**: if the item is already the last message, or was reposted less than a minute ago, the button only says "Already at the bottom".
- **Without the button**: send `pending` in the direct message, or add the event key `pending` to the bot menu. On connections without card callbacks, the line says to send "pending".

Hive doesn't pin the card or send an urgent alert: pinning replaces the group's own pinned message and doesn't work in direct messages, and urgent alerts are too disruptive.

- WeChat conveys the same information as text; interactions it can't handle are completed in the web app.

To avoid duplicate alerts, after connecting IM you can set "Settings → Notifications → Task alerts" in the web app to "In page only". This setting doesn't turn off IM notifications.

## Connect a Feishu group to a room

![Three steps to bring a Feishu group into SuperHive: add the bot to the group and it posts a welcome card; the group shows up under Feishu in the SuperHive sidebar; read the group in SuperHive, where chatter folds into one "5 group messages" line, another bot in the group is tagged Bot, the message that @-mentions claude starts a task, and claude's reply goes back to the group; the member list on the right shows who's online: gemini, grok, three codex agents, three claude agents (claude is the lead) and three people.](/media/promo/feishu-group.png)

The Feishu chat on the left is an illustration; the two panels on the right are screenshots of the demo environment. The group, names and messages are sample data.

One Feishu group maps to one room: messages in the group are synced into that room, and the progress, questions, and results of tasks started by @-ing the bot in the group come back to the group. A room can have several groups; a group is bound to one room at a time. Your direct-message use of the bot doesn't change.

1. **The owner adds the bot to a group**: a room named after the group is created and bound automatically, the group gets a welcome card, and the room appears under "Feishu" in the sidebar.
2. **Someone else adds the bot**: no room is created yet. The owner gets a card in direct messages with "New room", "Bind to an existing room", and "Ignore"; until the owner decides, nothing from the group goes into any room.
3. **Bind or unbind from the group**: the owner @s the bot with `/bind room` (a room ID or name; `/bind new` creates a room named after the group; with nothing after it, a room picker card appears) or `/unbind`. You can also unbind in "Manage room → Feishu groups" in the web app. After unbinding, the group gets a one-line "Disconnected" notice and the room and its history are kept. When the room is deleted, the group gets a one-line notice too and is unbound automatically.
4. **The group is renamed**: the room name follows. Once the owner renames the room in the web app, it stops following.
5. **The bot is removed or the group is disbanded**: the group is unbound automatically; the room and its messages stay, and the room gets a notice.

In a group, only messages that @ the bot and replies to the bot's messages start tasks; other chat is recorded in the room without starting anything (see "Sync all group messages" below). Only `/bind`, `/unbind`, `/help`, `/who`, and `/status` work in a group; management commands such as `/room`, `/level`, and `/web` are for direct messages only.

### Sync all group messages

In a bound group, chat that doesn't @ the bot is recorded in the room too: text, images and files, each under the sender's identity. The owner is still the owner, everyone else is a guest, and member names are recorded as usual. These messages:

- **Don't start tasks**: no agent is woken up, the lead agent doesn't pick them up, and they don't count toward an agent's consecutive turns. Only messages that @ the bot, or replies to the bot, start tasks.
- **Are visible to agents**: agents see them when they read room history and context, labeled as group chat that didn't @ the bot, for background only. When a group is busy, the new messages an agent gets and the context for each turn list everything that isn't chatter first; chatter only brings the latest few and a count of the rest, so a message that @s the agent isn't crowded out.
- **Aren't pushed to any IM**: the group already sees them, and they don't go to your direct messages either, whatever the level. The message is marked "From a Feishu group".
- **Other people's chatter is folded and doesn't count as unread**: a message is chatter when it isn't from the owner or another bot in the group, doesn't @ the owner (including @all), an agent in the room or another bot in the group, and doesn't reply to a message the room shows. In the web app, consecutive chatter folds into one line such as "23 group messages · Zhang, Li and others (5 people) · 14:02–14:10" (if it isn't from today, the day goes in front, such as "Yesterday 14:02–14:10"; chatter across midnight becomes two lines, each under its own day); click it to expand in place and again to collapse. Search results, quotes and message links that point into a fold expand it. Chatter doesn't light up unread, move the room up in the sidebar, play a sound, or count toward "↓ N new messages". Messages that @ the owner, the owner's own messages, and replies to the owner or an agent show and count as usual.

![The "Checkout revamp" room bound to a Feishu group: in the left sidebar it sits in the "Feishu" group with three other rooms bound to Feishu groups; Wang's question to @Rong about the discount format and Rong's answer in the group show as usual, marked "From a Feishu group", with "Yesterday" before the time; the digest from "Daily Digest", another bot in the group, carries a "Bot" tag; under "Today", 5 chatter messages fold into one line, Wang @s claude in the group to start a task, and the 2 chatter messages that came after claude's answer are folded too; the member list on the right shows 8 agents online (the lead agent claude, plus claude-2, claude-3, 3 codex agents, grok and gemini) and 3 members, while everyone synced from the group is an offline guest.](/media/screens/im-group.png)

Screenshot of the demo environment: the group, names and messages are sample data, and the image follows the docs' light/dark theme. Click "Expand" on a folded line to see the chatter in place.

This is on by default. Each group has a "Sync all group messages" switch in "Manage room → Feishu groups". Turn it off to receive only messages that @ the bot; the group is told when you turn it on or off. The welcome card sent on binding also says the group's messages are synced into the room.

**History**: when a group is bound, or as soon as the permission is approved, up to 200 messages from the last 7 days are added to the room. They're de-duplicated by Feishu message ID, so nothing already in the room is added twice. Added history doesn't start tasks either; the room gets a notice saying how many messages were added and from when. Once a group's history has been added, scanning again or updating permissions doesn't add it again, so what was said while syncing was off never reaches the room because of a scan.

**How long it's kept**: synced messages and images are stored on this computer and, like any room, kept for 30 days by default; the owner can keep them forever or delete only synced group messages (see the [rooms guide](/en/guides/rooms/#where-messages-are-stored-and-how-to-clean-up)). The originals in the Feishu group aren't affected. When a room's attachments are full (1 GB), new images can't be stored, but the text still goes into the room and still starts tasks.

**Permission**: this needs Feishu's "Read all messages in group chats" (`im:message.group_msg`). It's a sensitive permission: after you approve it during the scan, your Feishu admin also has to approve it before it takes effect. Bots scanned before December 2026 didn't request it, so update permissions as described below. Until it's approved, the group only receives messages that @ the bot, and "Manage room → Feishu groups" says whether permissions still need updating or the admin's approval is pending.

**Messages from other bots (agents) in the group**: messages sent by other bots are synced into the room too, under the bot's name in the group (when Feishu doesn't give the name, the name someone used to @ it in the group; "Bot-" plus the last 4 characters of its ID when neither is available), and the web app adds a "Bot" tag after "From a Feishu group". By default they don't start tasks, even when they @ this bot or reply to its messages, so two bots can't keep @-ing each other back and forth. Agents see them labeled as another bot's message in the Feishu group, synced only. The exception is when an agent in the room has just @-ed that bot in the group: if it replies to or @s this bot within 30 minutes, that agent is woken to continue. After 10 rounds in a row with the same bot it pauses and says so in the room; say something in the room to let it continue. This bot's own messages aren't recorded again. When history is added, other bots' past messages come along too. Groups whose history was added before you updated permissions don't get it added again for this; new messages from bots come in from then on.

Receiving other bots' messages needs "Read messages sent by users and bots in group chats" (`im:message.group_msg.include_bot:read`); with only "Read all messages in group chats", Feishu pushes people's messages only. This permission is only available to custom apps (the app created by scanning is one), and your Feishu admin has to approve it as well. Bots scanned earlier didn't request it: "Manage room → Feishu groups" points this out, so update permissions as described below. After the scan it says the admin's approval is pending, and the hint goes away once it's approved. Lark's documentation doesn't list this permission, so Lark bots aren't asked to update permissions for it.

### Group members

Everyone in the group other than the owner becomes a guest of the room, identified by their Feishu identity (open_id); people with the same name are told apart automatically (4 characters are appended). Guests can hand out tasks and answer questions addressed to them. They can't approve, change settings, or use buttons such as retry and stop — those buttons only appear in the owner's direct messages, and clicks from a group are rejected.

By default, a member's first message to the bot is held and the owner gets "Allow once / Allow this person / Allow all members of this group / Deny" in direct messages. You can also set the group to "Everyone in the group can use it" in the room settings. Each member can send up to 6 messages a minute and 60 an hour.

### Group notifications

Each group has its own notification level, separate from your direct-message level. Change it in "Manage room → Feishu groups":

| Level                                | What the group receives                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Tasks started in the group (default) | Progress cards, agent replies and questions, and failure or timeout notices for tasks started in the group |
| Results and questions only           | Final replies and questions for tasks started in the group, without progress                               |
| All agent replies                    | All of the above, plus a merged digest of other agent replies in the room                                  |

Notifications @ the person who started the task (except other bots in the group; the agent decides whether to keep asking them). When an agent writes @name in the group and it matches the owner, someone who has spoken or been @-ed in the group, or another bot in the group, it becomes a real Feishu @ and they get notified; other @s stay plain text. The same message is never pushed to both the group and the owner's direct messages; anything that needs the owner (retry, approval, permission requests) goes only to direct messages, and the group gets a one-line notice without buttons. Group messages never carry login tickets or setup links, and local paths are shown as `~/…`.

**Ask an agent to post to the group**: the level only controls what is pushed automatically. Tell an agent on the web or in a direct message to "post it to the group as a card when you're done", and it posts that message straight to every group bound to the room, whatever the level, as a new message in the group (the same cards as notifications; screenshots already in the room go into the card, with any beyond the first few under a collapsed "N more images"). Nobody needs to @ the bot in the group first.

- Only tasks the owner started (including the owner's schedules) can do this; tasks started by guests or other group members can't. If you ask an agent in another room to forward work to this room (`hive_room_post`), the forwarded task counts as yours too, so it can post straight to the groups bound to this room without you coming over to say it again.
- If the room has no bound group, the group was unbound, the bot was removed or the connection is down, the message isn't sent and the agent tells you why. If Feishu rejects it, the agent says so too and nothing is resent behind your back.
- The same message never shows up twice in the group, and isn't pushed to your direct messages again. Every post to a group is audited.
- Agents don't post to groups unless you ask.

### Bots connected with an older scan: update permissions

When a new feature needs new Feishu permissions or events, a Feishu app admin has to approve them once for a bot that's already connected. That step can't be skipped. SuperHive works out what's missing on its own, so you don't need to track which release added what:

- In "Connect IM", the bot's card shows "Permissions update" and lists what's missing and what to do in the meantime. Click "Update permissions" on the card, scan once with Feishu and approve the new permissions and events on the confirmation page. It stays the same bot, with the same default room, push level, scope and language. The scan itself sends nothing to your groups, and groups already told that their messages are synced aren't told again. Only a group that couldn't receive all messages before is told once, when the permission is approved and syncing actually starts.
- "Manage room → Feishu groups" has the same "Update permissions" button. It opens "Connect IM" and jumps to the bot that needs updating.
- The IM item in the bottom status bar shows "Permissions update" too, with a small dot on the Feishu icon. If only one bot needs updating, clicking it goes straight to that bot's scan page; if several do, it opens "Connect IM" at the first one.
- Until you update, groups still work: @ the bot in the group once and you'll get a card in your private chat to connect it. The first time this happens, the card explains why the group wasn't connected automatically and how to fix that.

![The bottom status bar: a small dot on the Feishu icon and "Permissions update" next to it; hovering shows which feature this Feishu bot doesn't have yet and that clicking it lets you scan to update permissions.](/media/screens/im-upgrade.png)

Feishu bots scanned before December 2026 didn't request "Read all messages in group chats": groups only receive messages that @ the bot, and after updating permissions your Feishu admin also has to approve it. Feishu bots scanned before November 2026 didn't subscribe to group events. Adding them to a group doesn't create a room or ask you, group renames don't sync, removing the bot from a group doesn't disconnect it, and member names don't show. Bots from even older scans without card callbacks can't use card buttons, so you reply with a number instead.

## What the bot can read

Messages sent to the bot in a private chat, messages that @ the bot in a group, and group messages synced into the room are all turned into text for agents the same way:

- **Forwarded chat history (merged forward)**: expanded one message per line as "sender time: content". Senders are shown by name, or "Someone" when unknown; Feishu IDs are never shown. Nested forwards are expanded up to three levels and up to 100 messages at a time; anything beyond that is counted as omitted. Images and files inside are received as usual. In a private chat, a line you type right after forwarding (such as "summarize this") is combined with the forward into one message.
- **Single forwarded messages**: Feishu doesn't tell bots who wrote the original, so they count as sent by whoever forwarded them.
- **Cards**: the title and body text are read; buttons aren't. If no text can be read, the bot asks you to paste the content as text.
- **Group cards, contact cards, locations, polls, calendar events, video meetings**: written as a one-line description.
- **Voice messages**: Feishu doesn't give bots a transcript, so the bot asks you to send text instead (Feishu's speech-to-text input works). Folders can't be received either; the bot asks you to zip them into one file. Stickers get no reply.
- **Replies and threads**: when you reply to someone else's message or @ the bot inside a thread, the message you replied to, the first message of the reply chain, and the latest 6 messages in the thread are attached after your message, labeled as context only and not new instructions. @ mentions in them don't wake agents. If that message is already in the room, it's quoted instead and the web app shows it as a quote card. Context is capped: up to 1,200 characters for the replied-to message and about 2,400 in total; older thread messages that didn't fit are counted. If the replied-to message is a forwarded chat history, it's expanded in full, so you can reply to it with "@bot summarize this".
- In groups, reading these needs the "Read all messages in group chats" permission (see "Sync all group messages" above). Until it's granted or approved, your message still goes to the agent, followed by a note saying why the context couldn't be read.

## Diagram: the message channel doesn't change where work runs

![IM flow diagram: a phone message enters the Hive room, the computer hosting the agent processes it, and the task record is pushed back as a Feishu card or WeChat text](/media/codex2/im-flow.svg)

This is an original diagram of the message channel, not a Feishu or WeChat screenshot. Neither the IM connection nor an owner device login gives your phone terminal access to the Server computer; managing that computer needs its own authorization. Tasks always run on the computer hosting the agent.

## Web login tickets and attachment limits

The "View on web" link or `/web` in a Feishu direct message can carry a one-time owner login ticket, valid for 24 hours. Get a new one when you need to sign in on another device; a consumed ticket can't be reused, and don't forward it to anyone. Group cards don't carry an owner login ticket, and `/web` in a group doesn't provide a direct-message login link. Owner login tickets inside incoming messages (a bot link forwarded or quoted back, or one you paste yourself) are always removed before the message enters the room, so nobody in the room and no agent can use them.

Feishu supports sending and receiving images and files both ways, still subject to attachment format, size, platform API limits, and what the Runtime can read. Images in an Agent message go right into the card and open full size when tapped. Several images are laid out like a phone photo grid: 2 side by side, 4 in two rows of two, 3 and 5–9 three to a row, all shown at once. Only a 10th image (a message has at most 10 attachments) sits under a collapsed "1 more image" panel that expands right in the card. Expanding and viewing full size happen in the Feishu client, so they keep working even when Hive is down. Files, and images that can't go into the card (over 10 MB, or the upload failed), are listed by name in the card and sent as replies below it. WeChat is text only for now; to upload or download files, use [attachments in the web app](/en/guides/messaging/#upload-images-or-files).

## Notes and troubleshooting

- The Server and agents must stay reachable. A successful scan doesn't mean tasks are still picked up after the computer sleeps. The stay-online option under "Settings → This computer" prevents idle sleep on supported systems when power policy allows, but doesn't guarantee staying online with the lid closed.
- If notifications don't arrive, first check the IM status, notification level, and scope in the web app. For WeChat, check that you've sent a direct message first; if the connection has expired, sign in again as the web app prompts.
- Start the Server with `HIVE_IM_WECHAT=0` to disable the WeChat channel entirely; this is not a command you send in IM.
- IM messages and attachments pass through the respective platform, so don't send credentials or material that isn't allowed to leave. For security boundaries such as revoking bindings and owner device authorization, see the [permissions guide](/en/guides/permissions/) and the [security reference](/en/reference/security/).
- This page describes capabilities based on the current source code; it did not scan a real QR code, go through a real app authorization, or verify platform delivery. For real issues, see the [troubleshooting guide](/en/reference/troubleshooting/).

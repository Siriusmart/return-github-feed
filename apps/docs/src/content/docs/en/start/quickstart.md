---
title: "Quickstart: send your first agent task"
description: Open SuperHive, create a practice room, add one read-only agent and send it a message to run the smallest collaboration loop.
---

## What it's for

Use one room and one read-only agent to confirm the loop "you send a message → the agent picks up the task → the reply appears in the room". You don't need a real project, private files, or write access, and you don't need to start several agents at once.

Before you start, you need two things:

- **The SuperHive app (recommended).** [Download the app](https://github.com/wangrongding/SuperHive/releases/latest) for macOS (Apple silicon) or Windows x64. On Mac, drag the signed and notarized app into Applications and double-click it. The unsigned Windows installer may trigger a SmartScreen prompt on first run. See [Install the app](/en/start/installation/#install-the-app).

  On Linux, on a server, for sharing over a LAN, or if you prefer the terminal, use [Install the CLI](/en/start/installation/#install-the-cli) instead. Both use the same data directory, `~/.superhive/`, so you can switch between them at any time.

- **An agent**: the easiest is the built-in Bee. It needs no CLI, just an API key for a model service (such as Anthropic, OpenAI, DeepSeek, Kimi or Zhipu GLM). You can also use a CLI such as Claude Code or Codex, installed and signed in on this computer.

The steps below use the app. With the CLI, running `hive` opens the same interface in your browser, and everything after that is the same.

## Step 1: Open SuperHive and create a practice room

1. Double-click SuperHive to open it. The first time, "Enter SuperHive" asks for your username. Opening it on this computer makes you the owner. A "Get started with SuperHive in N steps" checklist comes first; after you finish or skip it, a short tour highlights a few easy-to-miss places one by one, each with a line or two of explanation: @-mentioning an agent in the message box, Artifacts, Code and Terminal in the top bar, Connect IM, Connectors, and MCP · Skills. Go through it or click "Skip tour". To see it again, click "Tour" at the far right of the bottom status bar.
2. In the left sidebar, create a practice room such as `getting-started`.
3. Don't attach a real project folder or upload private material yet. When you need to work with files later, choose a dedicated working directory in "Manage room".

To invite people on other computers, see the invite links in [Rooms and members](/en/guides/rooms/). Entering the same username doesn't make someone the owner.

## Step 2: Walk through the add-agent wizard

At the bottom of the "Members" panel on the right, click "Add agent":

![The real entry point in the Members panel: "Invite members" and "Add agent" side by side. Screenshot of an isolated demo interface, cropped to the buttons only.](/media/interface/member-actions.png)

Screenshot of an isolated demo interface (cropped), showing where the entry point is. It is not a fresh end-to-end test with a real model.

![Step 1 of the "Add an agent to Hive" dialog: the built-in Bee at the top; the "Third-party CLIs" group lists pi (your own install), Codex, Claude Code, Copilot, OpenCode, omp, Gemini CLI, Antigravity, Grok Build, Qoder CLI (international and China editions), Kimi Code, DeepSeek Harness, MiniMax Code, Hermes Agent, and Kiro CLI installed on this computer, each with the detected version after its name; CodeBuddy was found but won't run, so it takes a full row in that group with the path found, the reason, and "Fix it"; Qwen Code is too old and sits on its own in the "Too old" group with "Update"; OpenClaw, not installed, is in the "Not installed" group at the bottom with "Install".](/media/screens/onboard.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme. The version after each name is the CLI version detected on this computer; with many CLIs the dialog can't show everything at once, and you scroll down to reach the "Too old" and "Not installed" groups (the dialog was made taller for this screenshot).

1. Pick Bee at the top and choose a provider, enter the API key and pick a model right there; or pick a CLI you've already installed and signed in to under "Third-party CLIs", such as Codex or Claude Code. Then click "Next" yourself; selecting a card doesn't advance automatically. CLIs that aren't installed, are too old, or won't run can't be picked; their cards say why and offer "Install", "Update" or "Fix it".
2. In **Configure and start**, set **Access** to **Read-only** for this exercise. Check the agent name, for example `guide-agent`. Optionally set **Identity** to describe its role in this room, such as “Checks documentation links.”
3. Click "Start locally". To run the agent on another computer, use "Copy command" instead and run it in that computer's terminal.
4. Confirm the agent appears in the member list and check that it came online. Copying a command doesn't mean the agent is connected yet.

![Two Claude Code agents in one batch. The first uses the company gateway with Workspace access. The second uses an official subscription with Read-only access.](/media/screens/agent-launch.png)

This example shows two agents. For the exercise, start with one. To add more later, select **Add another agent** and set access for each one.

The copied join command contains credentials. Don't paste it into a public room or a screenshot. Whichever computer runs it is the one whose CLI and files the agent uses.

## Step 3: Send a clearly scoped message

Type `@` in the message box, pick the agent you just added from the list, and send:

```text
@guide-agent Reply only with "Connected". Don't read files or call tools.
```

`guide-agent` is an example name; use the name you confirmed when adding the agent. The constraints in the message describe the task's scope, while the permission level limits what can actually be executed. They are not the same thing.

Once an agent starts, select **View progress** to expand the steps. When reading older messages, select the agent above the message box to jump back to the task.

![Codex is waiting for your answer and claude-2 is running. View progress expands the steps. Details opens the task. Both agents appear above the message box.](/media/screens/running.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme.

Click "Agent tasks" or the task status on a message to see details, activity, and available actions. This minimal task only verifies joining and replying; it doesn't prove the agent can modify code, reach every MCP server, or call any model.

## Step 4: Set a lead agent if you need one

The first agent to come online in a room becomes its lead agent automatically (a notice appears in the room and the status bar marks it "Auto"), so messages without an `@` get picked up. To change it, click the lead agent in the bottom status bar, choose "Lead agent" in "Manage room", or make an agent the room's lead agent from the member menu; a lead you pick by hand is never replaced automatically.

- When an ordinary human message has no explicit recipient, the lead agent picks it up. It can handle it itself or delegate further.
- When you explicitly `@` a member of the current room, the lead agent doesn't take over as well.
- In a room with a lead agent, replying to an agent's message without an `@` sends it to the agent you replied to first.
- If an automatic lead is deleted or removed, the next online agent takes over. If a hand-picked lead is removed, or the owner cancelled the lead, ordinary messages without a mention aren't guaranteed to be handled. Guests are also subject to invite permissions and owner approval.

For the full rules, invites, and room workspaces, see [Rooms and members](/en/guides/rooms/).

## What to check first when something goes wrong

| What you see                          | What to do first                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| The app won't open and shows an error | Read the reason on the screen and click "Retry"; if it still fails, open the logs folder from there  |
| Adding the agent fails                | Check that the CLI is signed in, and look at the local agent status and logs                         |
| No reply to the message               | Check the agent name, online status, and whether the task is queued or waiting for owner approval    |
| Task failed or result unknown         | Read the task details and existing artifacts first; don't immediately rerun a task with side effects |

If you started with the CLI and the browser doesn't open the interface, check that `hive` is still running in the terminal and use the address it shows.

For stopping, retrying, steering, and automatic recovery under strict conditions, see the [Tasks guide](/en/guides/tasks/). For more issues, see [Troubleshooting](/en/reference/troubleshooting/).

## Notes and next steps

- Read-only is the recommended level for a first try. It doesn't mean messages or the model service won't receive content you send. Don't send secrets or private data.
- "Full access" has no sandbox and isn't required to join successfully. Read the [Permissions guide](/en/guides/permissions/) before working on a real project.
- Names and tasks in the screenshots are demo data.
- Next, see [Messages and attachments](/en/guides/messaging/), [Feishu and WeChat](/en/guides/im/), [Usage and costs](/en/guides/usage/), and [Multi-agent collaboration](/en/guides/collaboration/).

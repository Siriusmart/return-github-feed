---
title: Install and start SuperHive
description: Get the Mac or Windows app (recommended) and allow it on first launch. On servers or Linux, install the CLI with npm, then start, stop, update or autostart it.
---

## What it's for

SuperHive puts people and multiple agents into one shared chat room. Hive Server stores rooms, messages, and task state; agents work on the computers they join from, each through its own runtime.

- **Recommended: [Install the app](#install-the-app)**. Download the desktop app and double-click it. It starts Hive on this computer and has a built-in terminal, so you don't need to type commands. Available for macOS (Apple silicon) and Windows.
- **Alternative: [Install the CLI](#install-the-cli)**. Install the `hive` command with npm. Best for Linux, servers, sharing over a LAN, or if you live in a terminal.

Both use the same `~/.superhive/` data folder, so you can switch between them at any time.

Installing Hive doesn't install a model or give you model credits. If you only want to see the web app, you can skip agents for now. For agents to answer, you also need an available model service: the built-in Bee only needs an API key for a model service, while other agents need their CLI installed and signed in on the computer they run on.

## Install the app

For most people the app is all you need: double-click it and it starts Hive on this computer (or connects to the one `hive start` is already running), showing the same web app in its own window, plus a built-in terminal.

<a href="https://github.com/wangrongding/SuperHive/releases/latest"><strong>Download the latest app from GitHub Releases →</strong></a>

| System  | Installer                               | Notes                                   |
| ------- | --------------------------------------- | --------------------------------------- |
| macOS   | `SuperHive-<version>-arm64.dmg`         | Apple silicon only (M1, M2, M3, M4, …)  |
| Windows | `SuperHive-<version>-win-x64-Setup.exe` | 64-bit Windows (x64)                    |
| Linux   | Not available yet                       | Use [Install the CLI](#install-the-cli) |

There's no installer for Intel Macs or Windows on ARM yet; use the CLI there too.

### macOS: drag it into Applications and open it

Since 0.9.5 the Mac installer is signed and notarized by Apple, so it installs like any other app:

1. Double-click the downloaded `.dmg` and drag SuperHive into the Applications folder.
2. Double-click SuperHive in Applications. The first time, macOS asks whether you're sure you want to open an app downloaded from the internet; click **Open**.

If you have 0.4.8 through 0.9.4, update from inside the app; you don't need to download it again. Earlier versions can't update themselves, so download and install it as above.

:::note[Mac installers 0.9.4 and earlier]
These aren't signed, so macOS blocks the first launch: click **Done**, open **System Settings → Privacy & Security**, **scroll to the bottom**, click **Open Anyway** next to "SuperHive was blocked to protect your Mac", and confirm with your login password or Touch ID.
:::

### Windows: click Run anyway in SmartScreen

The Windows installer isn't signed yet, so SmartScreen stops the first run. You only need to allow it once.

1. Double-click the downloaded `Setup.exe`.
2. If you see "Windows protected your PC", click **More info**, then **Run anyway**.
3. When setup finishes, open SuperHive from the shortcut on the desktop or in the Start menu. It installs into your user folder and doesn't need administrator rights.

### What's in the app

- It uses the same `~/.superhive/` data folder as the CLI, so your rooms and messages are all there. Quitting the app only stops a Server the app started itself.
- The app uses port 8787 by default. If a Hive is already there (for example one started by `hive start`), it connects to it. If another program holds the port (including one that only listens on 127.0.0.1, such as an SSH port forward), it tries 8788, 8789 and so on, and starts its own Hive on the first free one.
- Closing the window doesn't stop the Hive. On macOS, click SuperHive in the Dock or menu bar to bring the window back; on Windows and Linux the window goes to the tray (the small icon in the corner of the screen), and clicking the tray icon brings it back. Local agents, Feishu bots and scheduled tasks keep running in the background. To stop the Hive, quit SuperHive (⌘Q, or Quit in the menu or tray icon). If the app started the Hive itself and quitting would cut something off (local agents, Feishu / WeChat connections, agents joined with `hive join` (for example from other computers), pages open on phones or other devices, scheduled tasks that haven't run yet), it first tells you exactly what will stop, and you can choose "Just Close the Window" instead. Shutting down, logging out and "Restart to update" don't ask.
- In Settings → "This computer" → "Background and Startup", turn on "Open SuperHive when you log in" to start the Hive in the background after you log in, without a window (you can also tick it in the tray icon's menu). On all three systems this happens after login, so to have it start after a restart with nobody logged in, turn on automatic login in the system settings (on macOS in Users & Groups; not available while FileVault is on). The first time on macOS you may need to allow SuperHive in System Settings → General → Login Items; the settings page has a button that takes you there. If `hive autostart` is on in the terminal, SuperHive first asks whether to take over and, if you agree, turns the terminal one off: one computer keeps a single way to start the Hive at login, so two of them don't race and connect you back to an old version.
- The header has a **Terminal** button that opens a terminal in the room's workspace folder: your login shell on macOS, PowerShell on Windows. The terminal exists only inside the app. Opening the web app in a browser, over the LAN or on a phone shows no terminal and can't reach it.
- The terminal panel sits below the chat by default. Move it to the right (drag to set its width) or maximize it to fill the chat area, using the buttons in its tab bar, the **View** menu, or ⌘⇧M (maximize / restore) and ⌥⌘P (bottom / right); on Windows use Ctrl and Alt. Position and size are remembered, and when the window is too narrow for a right-hand panel it shows at the bottom. Reloading the page keeps running terminals.

![The #web room in the app with the terminal open: the Terminal button in the header is pressed, and below the chat is the terminal panel with a "zsh web" tab, where pnpm vitest run src/mobile/checkout just finished with 2 test files and 10 tests passing; at the top right of the panel are the buttons to move it to the right, maximize it, and hide it.](/media/screens/terminal.png)

Screenshot of the demo environment (app window); it follows the docs' light/dark theme.

- The window has no system title bar. On macOS the traffic-light buttons sit at the top of the left sidebar; on Windows the minimize, maximize and close buttons sit at the top right and follow the light or dark theme. Drag the top row to move the window.
- Local agents can join and come online right from the app, no separate terminal needed.
- You don't need to install Node.js: the app ships its own copy, used only by agents, and leaves your system untouched. When you install a CLI such as Claude Code or Codex from Agent settings and your computer has no npm, the app's own npm installs it into SuperHive's folder, with no admin rights needed. If you already have Node.js, yours is still used first.
- The app checks for new versions at launch and every 6 hours, and shows "Version x is available" at the bottom of the sidebar; "Check for Updates…" in the menu checks right away. Open it to:
  - "Download and update": the update downloads in the background. A card in the bottom-right corner shows progress, speed and the time left, and you can "Cancel" while it downloads and start again any time. Checking and downloading follow your "Network proxy" setting (see "The agent can't reach the model service" in [Troubleshooting](/en/reference/troubleshooting/)). When it's ready, click "Restart to update", or just keep working: on macOS it's installed the next time you quit SuperHive, and on Windows you get it the next time you open SuperHive. Your rooms, messages and settings stay.
  - If the connection drops or stalls, the download resumes by itself and the card says "Network stalled, retrying…". On Windows, if the app's own download fails, it tries once more with the system's built-in downloader (which only uses the system proxy).
  - Downloads are verified first (on macOS against GitHub's sha256, the version number and the code signature; on Windows against the sha1 in RELEASES, which the installer checks again) and discarded if anything doesn't match. If any step fails, your current version is untouched, and the dialog explains why and switches to "Download installer" so you can update by hand.
  - If GitHub rate-limits the version check, the app checks the GitHub website instead; if that fails too, it says it was rate-limited and when you can check again. Full details are in [Update SuperHive](/en/guides/updating/#desktop-application).
  - On macOS, SuperHive needs to be somewhere it can write to, such as Applications, to update itself. If it's opened straight from the dmg or Downloads, the dialog asks you to move it to Applications first.
  - You can also skip that version, or download the installer from [Releases](https://github.com/wangrongding/SuperHive/releases/latest) and install over the old one (on Windows the installer closes SuperHive first). Version 0.4.7 and earlier can't update themselves yet, so install the new version by hand once.
- To run it from source or build it yourself, see [Development](/en/reference/development/#desktop-app).

## Install the CLI

Use the command line where there's no app installer (Linux, Intel Macs, Windows on ARM), to run Hive on a server or share it with other people and devices, or if you prefer working in a terminal. On your own computer, the app above is simpler.

### What you need

| Item      | Requirement                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| Node.js   | 22.12 or later; check with `node --version` first                                                                 |
| OS        | macOS, Linux, or Windows                                                                                          |
| Browser   | Able to reach the Hive Server address                                                                             |
| Network   | Installing and updating need npm access; model calls need access to the service                                   |
| Agent CLI | Installed and signed in on the computer the agent runs on, e.g. Codex or Claude Code; the built-in Bee needs none |

The add-agent dialog also offers your own pi install, GitHub Copilot, OpenCode, omp, OpenClaw, Gemini CLI, Antigravity (agy), Grok Build, Qoder CLI (international and China editions), Kimi Code, DeepSeek Harness, Qwen Code, CodeBuddy, MiniMax Code, Hermes Agent, and Kiro CLI; a few of them need a minimum version, see [Add agents](/en/guides/agents/). Installation, authentication, and available models for each CLI are up to its provider; Hive won't buy credits for you or solve those sign-in issues automatically.

### Step 1: Start Hive Server

Open a terminal on the computer that will run the service. You don't need to clone the repository. A global install is recommended, in two steps:

1. **Install** (once per computer; this gives you the `hive` command):

   ```bash
   npm i -g superhive
   ```

2. **Run** (starts Hive Server and opens the web UI; use this every time you start it):

   ```bash
   hive
   ```

If you'd rather not install globally, run `npx superhive` instead. It behaves the same as `hive`, and every `hive` below can be replaced with `npx superhive`.

`hive` runs in the background by default, listens on `0.0.0.0:8787`, and tries to open the local web page `http://127.0.0.1:8787` in your default browser. The terminal also shows an address other devices can reach, for example:

```text
[hive] Web UI：http://192.168.1.20:8787
```

The IP is an example; don't copy it. Headless, SSH, and CI environments don't open a browser automatically.

If you only plan to try it on this computer, listen on the loopback address only:

```bash
hive --host 127.0.0.1
```

Other computers then can't connect directly. When you need multi-person or cross-device access, configure networking and access control as described in the [Deployment reference](/en/reference/deployment/).

### Step 2: Confirm the web page and your identity

1. On the Server computer, visit `http://127.0.0.1:8787` and enter a chat username.
2. Confirm you can see the room list, then follow the [Quickstart](/en/start/quickstart/) to add your first agent.
3. On other devices, don't use `localhost` or `127.0.0.1`; those point to the device itself. Regular members join through an invite link from the room owner; owners switching devices should use [device sign-in](/en/guides/rooms/#signing-in-as-owner-on-another-device).

The username is a chat display name, not an account password that grants owner rights just by matching it. Agent names must also not clash with existing members.

![Four-step diagram: start Hive, open the web page, add one read-only agent, then send a targeted message](/media/codex2/quickstart-flow.svg)

This is an original flow diagram, not a real screenshot. Starting the service and bringing an agent online are two separate steps.

### Step 3: Adjust how it starts if needed

| What you want                        | Command                              |
| ------------------------------------ | ------------------------------------ |
| Watch logs in the foreground         | `hive --foreground`                  |
| Don't open the browser automatically | `hive --no-open`                     |
| Use a different port                 | `hive --port 9000`                   |
| Set the data directory               | `hive --data-dir /path/to/hive-data` |
| Disable starting agents from the web | `hive --no-local-agents`             |

Replace the example directory with a real one on your machine. Startup flags apply when starting the service; to change settings while it's running, pass the same flags to `restart` instead of launching another process on the same port.

If another program already holds the port (Cloudflare Wrangler's local dev server and RStudio Server also default to 8787, and an SSH port forward may be using it), `hive` doesn't switch ports on its own: that would break the addresses and invite links other people already have. It says the port is already in use and suggests one that is free right now. Add `--port` with it (for example `hive --port 8788`) and start again, or close the program holding 8787 first. `hive restart --port` onto a taken port says the same, and the running Hive isn't stopped first.

### Stop, update, and autostart

- Stop (`hive off` also works):

  ```bash
  hive stop
  ```

- Restart with the original startup settings:

  ```bash
  hive restart
  ```

- Update to the latest version; restarts on it if the Server is running:

  ```bash
  hive update
  ```

- Only check for a new version, don't install:

  ```bash
  hive update --check
  ```

`hive update` first checks npm for the latest version, then installs it with the same package manager you originally used for `superhive` (global npm, pnpm, bun, or yarn, detected automatically). If you're already up to date, it says so. `restart` no longer opens the browser by default; add `--open` if you want it. Only SuperHive itself is updated; external agent CLIs are not.

When `hive restart` or `hive update` restarts the Server: Local Agents stay online: the old Server hands them over to the new one, so running tasks finish and their replies are delivered, and open pages reconnect after a few seconds. When a handover isn't possible (the running Server is an older version without handover, or the restart changes the port, the Join Token, or turns local Agents off) and an Agent is busy, you're asked first: press Enter to wait until they finish, `f` to restart now (interrupting their tasks), or `n` to cancel. Outside a terminal (scripts, autostart) it waits, for up to 30 minutes. `--wait` waits without asking and `--force` restarts without asking; for `hive update` use `--wait` and `--force-restart`. Agents that were handed over still run the old code and restart onto the new version once idle, via "Restart after code updates".

When you run `hive` in a terminal, it also checks for a new version: it waits at most 1.5 seconds, never blocks you if the check fails, and caches the result for 1 hour. If there's a new version, it suggests running `hive update`. Set `NO_UPDATE_NOTIFIER=1` to turn this off.

When running through `npx`, there's no `hive update`; use `npx superhive@latest restart` to update and restart.

Start the Server automatically when you log in to this computer:

```bash
hive autostart on
hive autostart status
```

`hive autostart off` turns off start at login. Autostart applies to the current system user: macOS uses a LaunchAgent, Linux a systemd user service, and Windows the Startup folder. It's best to enable it after a global install: `hive update` updates in place and keeps the same path, so you usually don't need to re-enable it. Run `hive autostart on` again if you switch Node version managers or change the global install directory. Autostart enabled through npx stops working once the npx cache is cleared, and `npx superhive@latest restart` doesn't update it either, so the old version comes back at the next login.

Keep only one way to start the Hive at login on a computer: if the desktop app's "Open SuperHive when you log in" and `hive autostart` are both on, whichever starts first at login provides the Hive. `hive autostart on` and `status` point it out when the desktop one is on. To run the Hive long-term as a headless server without the desktop app, use a global install with `hive autostart on`; the desktop app won't take it over.

## Notes

- The default data directory is `~/.superhive/`, which holds messages, authentication data, and logs. Don't share the whole directory as a public attachment; for backup and restore, see the [Deployment reference](/en/reference/deployment/).
- Listening on all interfaces by default doesn't mean it's ready to be exposed to the internet. Public access needs HTTPS/WSS, a correct public address, and extra access control; see [Security boundaries](/en/reference/security/).
- If the web page opens but agents don't reply, check the CLI and its sign-in first. Don't try to fix network or authentication problems by raising local permissions.
- If agents need a proxy to reach their model service (for example agy, Gemini, or Claude from a restricted network), go to Settings → This computer → Network proxy and pick Follow system, Manual, or No proxy. See "The agent can't reach the model service" in [Troubleshooting](/en/reference/troubleshooting/).
- This tutorial describes commands and flows based on the repository's implementation; it hasn't run the install, connected a real model, or verified every platform for you. For problems, see [Troubleshooting](/en/reference/troubleshooting/).

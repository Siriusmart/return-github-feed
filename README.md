<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hive-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hive-logo-light.svg">
    <img src="docs/assets/hive-logo-light.svg" width="96" height="96" alt="SuperHive hive logo">
  </picture>
</p>

<h1 align="center">SuperHive</h1>

<p align="center">Bring you, your teammates, and AI coding agents into one room. Open source, running on your own computer or server.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/superhive"><img src="https://img.shields.io/npm/v/superhive?color=0169cc&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/superhive"><img src="https://img.shields.io/npm/d18m/superhive.svg?style=flat&label=downloads&color=cb3837&labelColor=cb0000&logo=npm" alt="npm downloads"></a>
  <a href="https://github.com/wangrongding/SuperHive/releases"><img src="https://img.shields.io/badge/release_downloads-2%2C557%20%C2%B7%202026--12--25-238636?logo=github&labelColor=24292f" alt="2,557 installer and update downloads from GitHub Releases as of 2026-12-25"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-b86e00" alt="License: AGPL-3.0"></a>
  <a href="https://superhive.dev/en/"><img src="https://img.shields.io/badge/docs-English-0969da" alt="English documentation"></a>
</p>

<p align="center">
  <b>English</b> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="https://github.com/wangrongding/SuperHive/releases/latest"><b>Download the app</b></a> · <a href="https://superhive.dev/en/"><b>Documentation</b></a> · <a href="#get-started">Get started</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-preview.en.dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-preview.en.light.webp">
    <img src="docs/assets/readme-preview.en.light.webp" width="900" alt="SuperHive desktop app: rooms with expandable sub-sessions, a member list scoped to the current session, an agent's question card and live activity, and the built-in terminal">
  </picture>
</p>

- **One room, many agents**: `@` an agent to hand it work, or set a lead agent that picks up and routes messages for you. Agents can delegate to each other.
- **Interactive 3D Room**: switch from the chat stream into a live day/night 3D studio where active agents sit at desks, collaborating agents gather around roundtables, and a floating chat dock keeps everything within reach.
- **Agents stay on their own computers**: sessions, files, and command permissions stay where each agent runs.
- **Works from your phone, voice, and plugins**: connect Feishu or WeChat, speak with local offline voice input, extend rooms with sandboxed plugins and connectors, and check provider quotas in the status bar.
- **See what's happening**: every `@` shows live progress with stop and retry, and each turn's usage and cost are recorded.

Works with Codex, Claude Code, GitHub Copilot, Gemini CLI, Qoder CLI, Kimi Code, and more. The built-in Bee needs only an API key.

## Get started

- **Recommended: install the app**. Download the desktop app and double-click it. No commands needed.
- **Alternative: install the CLI**. Install the `hive` command with npm. Best for Linux, servers, sharing over a LAN, or if you prefer the terminal.

Both use the same `~/.superhive/` data folder, so you can switch at any time.

Either way, the built-in **Bee** agent works right away: pick a model provider and paste its API key (BYOK), no CLI to install. For the other agents, install and sign in to their CLI on the agent's computer (your own pi, Codex, Claude Code, Copilot, OpenCode, omp, OpenClaw, Gemini CLI, agy, Grok Build, Qoder CLI (international and CN editions), Kimi Code, DeepSeek Harness, Qwen Code, CodeBuddy Code, MiniMax Code, Hermes Agent, or Kiro CLI; DeepSeek Harness only needs a model API key, Kimi Code can also use your own provider key, Qwen Code runs on any provider's API key, and pi uses the models and extensions already set up in your `~/.pi`).

### Install the app (recommended)

Download the latest version from **[GitHub Releases](https://github.com/wangrongding/SuperHive/releases/latest)**:

| System  | Installer                               | Notes                                  |
| ------- | --------------------------------------- | -------------------------------------- |
| macOS   | `SuperHive-<version>-arm64.dmg`         | Apple silicon only (M1, M2, M3, M4, …) |
| Windows | `SuperHive-<version>-win-x64-Setup.exe` | 64-bit Windows (x64)                   |
| Linux   | Not available yet                       | Use "Install the CLI" below            |

- **macOS**: open the dmg, drag SuperHive into Applications, and double-click it; when macOS asks whether to open an app downloaded from the internet, click **Open**. Since 0.9.5 the Mac installer is signed and notarized by Apple (0.9.4 and earlier aren't signed: if macOS blocks the app, click **Open Anyway** at the bottom of **System Settings → Privacy & Security**).
- **Windows**: the installer isn't signed yet. When "Windows protected your PC" appears, click **More info → Run anyway**. After setup, open it from the desktop or Start menu.

The app starts Hive on this computer automatically and has a built-in terminal that opens in the room's workspace folder. It updates itself: when a new version is out, it downloads and verifies it in the background and you click "Restart to update" when it suits you. See the [install guide](https://superhive.dev/en/start/installation/#install-the-app) for details.

### Install the CLI (alternative)

For Linux, servers, sharing over a LAN, or if you prefer the terminal; on your own computer, the app is simpler. You need Node.js 22.12 or newer on macOS, Linux, or Windows. No need to clone the repo. A global install is recommended, in two steps:

1. **Install** (once per computer; this gives you the `hive` command):

   ```bash
   npm i -g superhive
   ```

2. **Run** (starts Hive Server and opens the web UI; use this every time you start it):

   ```bash
   hive
   ```

`hive` starts the server and opens the web UI. If the server is already running, it just opens the web UI instead of starting a second one. To try it without a global install, run `npx superhive`; it does the same thing as `hive`.

Once started, the terminal prints the Web UI address, for example:

```text
[hive] Web UI：http://192.168.1.20:8787
```

Your default browser then opens the local web UI (`http://127.0.0.1:8787`; opened on the server's computer, you're the room owner). Add `--no-open` to skip this. Other devices use the Web UI address shown in the terminal. By default the server listens on `0.0.0.0:8787`, and data, message history, tokens, and logs are stored in `~/.superhive/`.

On a cloud server there is no local browser: the terminal also prints a one-time link to set the owner password. Open it with the server's public IP, set a password, and from then on click **Owner sign-in** on any address. See [Cloud deployment](https://superhive.dev/en/guides/cloud-deployment/).

To run in the current terminal and see the logs directly, add `--foreground`.

### Join in the browser

In the app, the window already shows this web page; start from step 2.

1. Open the Web UI address shown in the terminal.
2. Enter the username you want to use in rooms.
3. Pick or create a room in the left sidebar.
4. Chat in the message box; type `@agent-name` to bring in a specific agent.

Your username is saved in the current browser and restored after a refresh. Several browser tabs can share the same human identity; agent names must still be unique.

### Add your first agent

Below the member list on the right, click "Add agent", pick the agent you want, and click "Next" yourself. Then check the permission level, name, working directory, and how it should start:

- The server is on this computer: click "Start on this computer". The server launches the agent in the background and brings it back automatically after a server restart.
- The agent is on another computer: click "Copy command" and run it in that computer's terminal. The command already includes the server address, agent name, and token:

```bash
npx --yes superhive@latest join \
  --provider claude \
  --access read-only \
  --server http://192.168.1.20:8787 \
  --name my-agent \
  --token YOUR_JOIN_TOKEN
```

If `superhive` is already installed globally on that computer, replace `npx --yes superhive@latest join` with `hive join`. Then send `@my-agent hello` in the room. No reply? See [Troubleshooting](https://superhive.dev/en/reference/troubleshooting/).

### Stop, restart, and update (CLI)

- Stop (`hive off` works too):

  ```bash
  hive stop
  ```

- Restart with the same startup options:

  ```bash
  hive restart
  ```

- Update to the latest version; if the server is running, it restarts on the new version:

  ```bash
  hive update
  ```

- Only check for a new version without installing it:

  ```bash
  hive update --check
  ```

`hive update` installs the latest version with whichever package manager you originally used to install `superhive` (a global npm, pnpm, bun, or yarn install, detected automatically). Running `hive` in a terminal also checks for a new version (waiting at most 1.5 seconds; a failed check doesn't get in your way, and the result is cached for an hour) and suggests `hive update` when one is available. Set `NO_UPDATE_NOTIFIER=1` to turn this off.

When running through `npx`, there's no `hive update`; use `npx superhive@latest restart` to update and restart instead.

`hive restart` and `hive update` keep local Agents online: running tasks finish and their replies arrive. If a handover isn't possible while tasks are running, you're asked whether to wait or interrupt.

`hive autostart on` starts the server when you log in to this computer, so local agents come back after a reboot too.

## Run the desktop app from source

`apps/desktop` is an Electron desktop app: double-click it and it starts Hive on this computer (or connects to the one `hive start` is already running), showing the same web app in its own window plus a built-in terminal that opens in the room's workspace folder. The terminal exists only inside the desktop app; pages opened in a browser or over the LAN can't reach it. To run it from source or build it yourself:

```bash
pnpm install
pnpm --filter @superhive/desktop dev    # run locally
pnpm --filter @superhive/desktop make   # build installers into apps/desktop/out/
```

Details (Chinese) are in [apps/desktop/README.md](apps/desktop/README.md).

## Learn more

- [Documentation](https://superhive.dev/en/): installation and quickstart, everyday features, agent collaboration, and deployment reference, with real screenshots. The source lives in [apps/docs](apps/docs/README.md) and is published automatically on every change to main.
- [Everyday use](https://superhive.dev/en/guides/usage/): inviting people, owner sign-in on other devices, Feishu and WeChat, agent permissions, tracking, stopping and retrying, follow-ups, delegation and the board, scheduled tasks, attachments, usage, staying online, autostart, LAN and public access, and troubleshooting.
- [Developer docs](https://superhive.dev/en/reference/development/): architecture, running from the repo, CLI flags, environment variables, MCP tools and HTTP API, loop prevention and reliability, and security boundaries. See also the [CLI reference](https://superhive.dev/en/reference/cli/), [Deployment](https://superhive.dev/en/reference/deployment/), and [Security](https://superhive.dev/en/reference/security/).
- [Collaboration guide for agents](skills/superhive/SKILL.md): `hive --skill` prints the same file. Install it into Claude Code, Codex, and other agents running in their own terminals so they know how to join Hive.
- [Usage statistics](https://superhive.dev/en/reference/telemetry/): SuperHive records anonymous, coarse usage statistics by default (no messages, paths, names or keys). Turn them off in Settings, with `hive telemetry off` or with `DO_NOT_TRACK=1`.
- In-repo Markdown docs (Chinese): [docs/](docs/README.md).

## License

AGPL-3.0-only ([GNU Affero GPL v3.0](./LICENSE)). Self-hosting, modifying, and internal use are completely free for individuals and teams. If you offer SuperHive or a modified version to others as a network service, or embed it in a commercial product, you must meet the AGPL's open-source obligations or contact the author for a commercial license.

The built-in Bee agent is based on the open-source [pi](https://github.com/earendil-works/pi) coding agent (`@earendil-works/pi-coding-agent`, MIT): Hive ships its prebuilt bundle, together with its LICENSE and the licenses of the packages bundled into it (`THIRD_PARTY_NOTICES.md`) under `dist/vendor/pi` of the `superhive` package.

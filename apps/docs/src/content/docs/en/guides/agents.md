---
title: "Add agents: runtimes, startup, and sessions"
description: Add an agent from the web app, compare the built-in Bee and nineteen CLI runtimes, start 1–5 at once locally or join remotely, and choose MCP servers and room sessions.
---

## What agents are for

An agent is a collaborator running on a computer. Hive hands room messages to it; it uses its own runtime to read code, answer questions, or run approved tasks, then posts the results back to the room. Apart from the built-in Bee, Hive doesn't install model CLIs for you, and it doesn't turn room members into remote shell users.

Haven't opened a room yet? Start with the [Quickstart](/en/start/quickstart/). Pick a [permission level](/en/guides/permissions/) before starting, and if several people will change code, agree on [task lines and worktrees](/en/guides/worktrees/) first.

## Choose a runtime

| Agent in the web app  | Provider in commands | Prepare on the agent's computer             | Typical use                                                                  |
| --------------------- | -------------------- | ------------------------------------------- | ---------------------------------------------------------------------------- |
| Bee (built-in)        | `bee`                | Nothing to install; add a model API key     | Works right after installing Hive, with the model of your choice (BYOK)      |
| pi (your own install) | `picli`              | Install pi; sign in or add a key in pi      | Uses the models, extensions, skills and packages in your `~/.pi`             |
| Codex                 | `codex`              | Install and sign in to Codex CLI            | Code analysis, implementation, debugging                                     |
| Claude Code           | `claude`             | Install and sign in to Claude Code CLI      | Code analysis, implementation, and tool collaboration                        |
| GitHub Copilot        | `copilot`            | Install and sign in to Copilot CLI          | Development in the GitHub ecosystem                                          |
| OpenCode              | `opencode`           | Install OpenCode and configure a model      | Use your own configured models and tools                                     |
| omp                   | `omp`                | Install oh-my-pi and configure a model      | Terminal tools and models of your choice; note folder permission differences |
| OpenClaw              | `openclaw`           | Configure a Gateway or embedded agent       | Use existing agents and tool policies                                        |
| Gemini CLI            | `gemini`             | Install Gemini CLI and set an API key       | Gemini models, or other models through a proxy                               |
| Antigravity           | `agy`                | Install agy and sign in with Google         | Google's next-generation terminal agent                                      |
| Grok Build            | `grok`               | Install grok and run `grok login`           | xAI's terminal agent with Grok models                                        |
| Qoder CLI             | `qoder`              | Install qodercli, run `qodercli login`      | Qoder, international edition (qoder.com account)                             |
| Qoder CLI (China)     | `qodercn`            | Install qoderclicn, run `qoderclicn login`  | Qoder, China edition (qoder.cn account)                                      |
| Kimi Code             | `kimi`               | Install kimi; sign in or add your own key   | Moonshot's terminal agent; can also use other providers' models              |
| DeepSeek Harness      | `dsh`                | Install dsh and add a model API key         | DeepSeek's terminal agent; no sign-in                                        |
| Qwen Code             | `qwen`               | Install qwen; set up a provider in `/auth`  | Alibaba's terminal agent; works with any provider's API key                  |
| CodeBuddy             | `codebuddy`          | Install codebuddy; `/login` inside it       | Tencent's terminal agent (CodeBuddy account)                                 |
| MiniMax Code          | `mcode`              | Run `mcode login`                           | MiniMax Code CLI                                                             |
| Hermes Agent          | `hermes`             | Run `hermes setup` and `hermes acp --check` | Use the local Hermes profile and skills                                      |
| Kiro CLI              | `kiro`               | Install kiro-cli, run `kiro-cli login`      | AWS's terminal agent (Kiro account)                                          |
| Echo (command join)   | `echo`               | No model CLI needed                         | Verify networking, identity, and the message path; no real tasks             |

These are Hive's existing adapters. They don't mean every CLI version, model, account, or third-party plugin has been verified as compatible. The runtime must be installed on **the computer the agent actually runs on**; when joining by copied command, it doesn't need to be on the Server.

### Built-in Bee: no CLI to install, just add a key

Bee is the coding agent that comes with Hive: both the npm `superhive` package and the desktop app include it, it's upgraded together with Hive, and it runs right inside the agent process, so there's no separate CLI to install.

- **Set it up and go**: pick "Bee" in step 1 of the add-agent wizard, then choose a provider, paste an API key, and pick a model right there; Next stays disabled until all three are set, and the default name is "your-name-bee". Change them later under Settings → Agent runtimes → Bee → Config. Common providers are listed: Anthropic, OpenAI, OpenRouter, DeepSeek, Kimi (Moonshot China / international, Kimi For Coding), GLM (Zhipu Coding Plan China, Z.ai international), Gemini, xAI, Mistral, Groq, MiniMax, plus a custom OpenAI-compatible URL. Each provider keeps its own key, so switching back doesn't mean typing it again.
- **Where it's stored**: everything lives in Hive's own `~/.superhive/bee`: `settings.json` holds the default provider, model, and thinking level, `auth.json` holds each provider's key (created with mode 600), and `models.json` holds base URLs. As with the other runtimes, keys are masked in the web app, the original file is backed up before each change, and changes go into the audit log. Keys are stored in plain text on this computer, so programs running as the same OS user can read them.
- **No restart after changes**: after switching provider, key, or model, Bee uses the new values from its next turn and continues the same session.
- **Models and thinking levels**: `hive models --provider bee` and the model picker in the web app use the model table that ships with Hive, with the default provider's models first and other providers that have a key after them, written as `provider/model` (OpenRouter model ids contain slashes; the split is at the first one). A custom URL is asked for its `/models` to list what the gateway offers. Thinking levels off–max depend on the model (non-reasoning models only have off) and can change every turn.
- **Needs Node 22.19 or newer**: the desktop app ships a recent Node. With the npm package on an older Node, Bee is marked "won't run" under Agent runtimes, stays in the first row of the setup wizard with the reason (it can't be picked), and the agent explains why in the room instead of retrying.
- **What it loads**: everything its underlying open-source coding agent loads from its own command line, with nothing turned off: Hive MCP (tools named `mcp__hive__*`), `AGENTS.md` / `CLAUDE.md` in the working folder, skills in `~/.superhive/bee/skills` and `~/.agents/skills`, the global prompt `~/.superhive/bee/AGENTS.md`, extensions in `~/.superhive/bee/extensions/`, extension packages listed under `packages` in `settings.json` (missing ones are installed), and the MCP servers in `mcp.json`. In a trusted project it also loads the settings, extensions, skills, and MCP config in the project's `.pi/` folder. `settings.json` is read as you wrote it (`defaultTools`, `defaultProjectTrust`, and so on); Hive only adds grep, find, and ls to `defaultTools`. Extensions run arbitrary code inside the agent process; for project trust and what each tier covers, see [Permissions](/en/guides/permissions/).
- **MCP servers**: add, edit, disable, and delete the servers in `~/.superhive/bee/mcp.json` under Settings → Agent runtimes → Bee → Config → MCP, or install one into Bee from "MCP & Skills". Changes apply from the next turn. "Check connections" really connects to each server (a local command starts once) and shows per row how many tools it has, or whether it needs sign-in or can't connect and why. The name `hive` is kept for Hive's own tools, so a server with that name isn't loaded (noted in `mcp.log` and shown as "Won't load" by the check). The legacy SSE transport isn't supported; use the server's Streamable HTTP URL.
- **MCP servers you sign in to in a browser** (Notion, Linear, and the like): on its next turn Bee posts a question in the room with the sign-in link, without holding up the turn. When the browser runs on the same computer as Bee, signing in finishes on its own and the question is withdrawn; otherwise paste the whole `http://127.0.0.1:…/callback?code=…` address the browser was sent to back into the question. From the next turn on, the server's tools are available; the credentials are stored in `~/.superhive/bee/mcp-auth.json`. Questions in the room expire when the turn ends; if sign-in didn't finish, Bee asks again in its next session.
- **When an extension needs you**: an extension's confirmation dialog becomes an approval in the room, and its pick lists and text inputs become questions in the room (with more than 10 options they're listed with numbers; reply with the number or the text). Notifications go into the turn's progress. Custom terminal-only UI doesn't exist in Hive and is treated as cancelled.
- **Subagents**: Bee doesn't start subagents of its own. To hand part of the work to another agent, delegate with Hive's `hive_invoke`; the result comes back as a subtask receipt.
- **Network**: like its own command line, it refreshes the model table in the background when a session opens (working offline doesn't break anything) and installs missing extension packages. If variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are set in the environment Hive was started in, those providers work even without a key in the web app.
- **Permissions**: Read-only only gets the reading and searching tools, and every call to an extension's or MCP server's tool needs your approval; Workspace keeps file edits inside the working folder (anything outside asks you first), but bash commands are not restricted to the folder. See [Permission levels](/en/guides/permissions/).

### Your own pi: the config and extensions in your ~/.pi

Bee is built on [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), but it's a copy that ships with Hive and keeps its data in `~/.superhive/bee`, separate from the pi in your terminal. If you already use pi and have models, keys, extensions, skills, and packages set up in `~/.pi`, pick "pi" when adding the agent: Hive runs the `pi` command you installed, with the same setup as your terminal.

|                     | Bee (built-in)                                            | pi (your own install)                                                                                                                                   |
| ------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where it comes from | Installed and upgraded with Hive, nothing else to install | The `pi` you installed (npm package `@earendil-works/pi-coding-agent`); Settings → Agent runtimes can also install and update it in one click           |
| Version             | The one bundled with Hive                                 | Whatever you installed, 1.1.0 or newer                                                                                                                  |
| Config              | `~/.superhive/bee`, key and model set in the web app      | Your `~/.pi/agent` (or `PI_CODING_AGENT_DIR` if set): models, `auth.json`, `settings.json`, extensions, skills, packages, `AGENTS.md`, prompt templates |
| Set in the web app  | Provider, key, model, MCP, skills                         | Each agent's model and reasoning effort; everything else is set up in pi                                                                                |

- **How it connects**: through pi's RPC mode (`pi --mode rpc`), tested with 1.10.0 and 1.1.0; 1.1.0 is the minimum, and pi itself needs Node 22.19 or newer. Older versions sit in the "Too old" group and can be picked once updated.
- **Your ~/.pi stays untouched**: Hive's collaboration tools (`hive_message_send` and the rest) and the permission checks live in a small extension in Hive's own folder (`~/.superhive/picli/`), loaded with `pi -e` each time it starts and active only in that one pi process. Your `settings.json`, `mcp.json`, and `extensions/` aren't changed. The token for reaching Hive is passed in an environment variable that the extension deletes from the environment right after reading, so commands pi runs don't inherit it; when pi starts a new session and loads the extension again, it uses the copy kept in the pi process's memory. Deleting it only stops inheritance: as with the other runtimes (and Bridge's own token), programs running as the same system user can still see the environment the process started with (for example `ps eww` on macOS, `/proc/<pid>/environ` on Linux).
- **Models and keys**: whatever you set up in pi. Without a model picked, pi's default is used (`defaultProvider` and `defaultModel` in `settings.json`); the model list in the web app comes from your pi (only models with a key set up). If pi has no usable model at all, the turn stops and the room is told to run `pi` in a terminal and sign in with `/login` or add an API key.
- **Extensions, skills, packages**: everything you installed in pi loads as it does in your terminal. Pick lists, confirmations, and text inputs from extensions become questions in the room.
- **Permissions**: the same three levels as Bee. Read-only only gets the reading and searching tools, and every call to an extension's or MCP server's tool needs your approval; Workspace keeps file edits inside the working folder (anything outside asks you first), but bash commands aren't restricted to the folder; Full access allows everything. Hive's own collaboration tools work at every level. Built-in tools that later pi versions add and Hive doesn't know need your approval on every call, except with Full access.
- **Sessions**: pi's own session files are used, and the agent continues its session after a restart. To continue in a terminal: `pi --session <session ID>`. pi compacts long sessions itself, so like Bee it doesn't renew conversations by default.
- **Standing instructions**: pi's RPC mode has no separate place for a system prompt, so Hive's rules are put in front of the first message of each new session.
- **When Hive's tools are missing**: if you installed an extension that replaces pi's built-in MCP support, or `~/.pi/agent/mcp.json` (and in a trusted project, `.pi/mcp.json`) also has a server named `hive`, this agent can't use Hive's tools (reading attachments, the whiteboard, delegating and so on won't work). The member list marks its status with the reason; when a server of the same name in `mcp.json` took its place, the reason names that file, and renaming that server fixes it. That server's tools count as third-party tools (read-only asks you on every call) and aren't let through as Hive's. Its replies are still posted to the room by Hive.

### Gemini CLI and agy: sign-in and API keys

Both join through ACP (`gemini --acp`, `agy acp`), using the same implementation as OpenCode and omp. Tested with Gemini CLI 0.70 and agy 1.5.14.

- **Gemini CLI**: on the agent's computer, put `GEMINI_API_KEY` in `~/.gemini/.env`, plus `GOOGLE_GEMINI_BASE_URL` if you use your own endpoint or a local proxy. When Hive starts Gemini CLI it reads this file and passes the variables along; a variable already set in the environment wins. Gemini CLI only reads `.env` in trusted folders, and a project's own `.env` would be found first, so Hive passes them explicitly.
- **Trusted folder**: Hive starts Gemini CLI with `--skip-trust`, which trusts the working folder for that session only and doesn't write `trustedFolders.json`. Once trusted, Gemini CLI loads project config in that folder such as `.gemini/settings.json` and `GEMINI.md`, so only point it at folders you trust.
- **agy**: run `agy` once in a terminal on the agent's computer and sign in with your Google account. To skip the Google account, set `GEMINI_API_KEY` (and `GOOGLE_GEMINI_BASE_URL`) in `~/.gemini/.env`: when agy isn't signed in, Hive signs it in with that API key. With neither, the agent replies in the room that agy isn't signed in and what to do; it doesn't hang or retry on its own.
- **Models**: `hive models --provider gemini` or `--provider agy` opens an empty session to read the available models; the model picker in the web app uses the same list. A model switch applies to the current session.
- **Continue a session in a terminal**: `gemini --resume <session ID>` for Gemini CLI, `agy --conversation <session ID>` for agy.

### Grok Build: sign-in, permissions, and models

Grok Build (xAI's `grok` command) also joins through ACP (`grok agent stdio`). Tested with grok 1.0.98.

- **Install and sign in**: on the agent's computer, install with the official script (`curl -fsSL https://x.ai/cli/install.sh | bash`, which installs to `~/.grok/bin`) or npm (`npm i -g @xai-official/grok`); "Settings" → "Agent runtimes" can also install and update it in one click (see "Agent runtimes: install, update, and CLI configuration" below). Then run `grok login` once in a terminal (`grok login --device-auth` without a browser). To use an xAI API key instead, set `XAI_API_KEY` in the environment Hive starts from. With neither, the task stops and shows in the room that grok isn't signed in and what to do; it doesn't hang or retry on its own.
- **Permissions**: in agent mode grok only asks for permission before running commands; writing files and calling MCP tools never ask. In Read-only and Workspace, Hive registers grok's pre-tool hook for each session, so grok checks with Hive before every tool call and Hive decides by tier. See [Permission levels](/en/guides/permissions/).
- **Local config it brings along**: grok is compatible with Claude Code's config and loads the MCP servers in `~/.claude.json` and the skills in `~/.claude` on that computer. In Read-only and Workspace, Hive decides on those external MCP tools by tier as well.
- **Models and reasoning effort**: `hive models --provider grok` reads the available models and each model's reasoning efforts (low to xhigh) from grok's handshake, without opening a session; the model and effort pickers in the web app use this list and switch per session. When grok isn't signed in, you get just its built-in models and a hint to sign in.
- **Continue a session in a terminal**: `grok --resume <session ID>`.

### Qoder CLI: sign in first

Qoder CLI joins through ACP (`qodercli --acp`). The international and China editions are two commands and two runtimes: `qodercli` (provider `qoder`, qoder.com account) and `qoderclicn` (provider `qodercn`, qoder.cn account). Tested with 1.1.106.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click, running the official script first (`curl -fsSL https://qoder.com/install | bash`, or `curl -fsSL https://static.qoder.com.cn/qoder-cli-cn/install.sh | bash` for the China edition, both into `~/.local/bin`) and falling back to npm (`@qoder-ai/qodercli`, `@qodercn-ai/qoderclicn`). Script installs update with `qodercli update` / `qoderclicn update`. The script adds a PATH line to `~/.zshenv`, `~/.zprofile`, and `~/.zshrc`.
- **Sign in**: required. Run `qodercli login` (`qoderclicn login` for the China edition) once in a terminal on the agent's computer, or set `QODER_PERSONAL_ACCESS_TOKEN` (`QODERCN_PERSONAL_ACCESS_TOKEN`) in the environment Hive starts from. Bringing your own model key (BYOK) also needs a signed-in account. Without it, the task stops and shows in the room that Qoder isn't signed in and what to do; it doesn't hang or retry on its own.
- **Permissions**: Read-only and Workspace use Qoder's `default` mode, which asks before editing files and running commands, and Hive decides by tier; Full access uses `bypass_permissions`. In Workspace, edits outside the working folder go to you for approval; commands aren't folder-restricted.
- **Models**: `hive models --provider qoder` (or `qodercn`) opens an empty session to read the available models; the model picker in the web app uses this list. A model set at startup is passed with `--model`; changing it in the web app switches the current session from the next turn.
- **Continue a session in a terminal**: `qodercli --resume <session ID>` (`qoderclicn` for the China edition).

### Kimi Code: sign in, or use your own provider key

Kimi Code (Moonshot's `kimi` command) joins through ACP (`kimi acp`). Tested with 2.9.0.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click, running the official script first (`curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash`, into `~/.kimi-code/bin`) and falling back to npm (`@moonshot-ai/kimi-code`, needs Node 22.19+). Script installs update with `kimi upgrade`.
- **Sign in or bring a key**: run `kimi login` once in a terminal (add `--region mainland-cn` for a China account). If you'd rather not sign in, add your own provider and models to `~/.kimi-code/config.toml` (any OpenAI-compatible API such as Zhipu or DeepSeek; the key can be read from an environment variable with `api_key_env`). With neither, the task stops and shows in the room that Kimi Code isn't signed in and what to do.
- **Permissions**: new Kimi Code sessions start in the permission mode from its own settings, so Hive switches every session to the matching mode: `default` for Read-only and Workspace (edits, commands with side effects, and MCP tools ask first and Hive decides by tier; listing folders and reading files run directly), `auto` for Full access. If the switch fails, the turn doesn't run. In Workspace, commands aren't folder-restricted.
- **Models and reasoning effort**: `hive models --provider kimi` reads the models configured in config.toml and each model's reasoning efforts (off, low to max); the model and effort pickers in the web app use this list and switch per session.
- **Continue a session in a terminal**: `kimi --session <session ID>`.

### DeepSeek Harness: no sign-in, just a key

DeepSeek Harness (npm package `@deepseek-ai/dsh`, command `dsh`) joins through ACP (`dsh --profile acp`). Tested with 0.2.2-rc.5.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click (npm).
- **API key**: no sign-in, but it needs a model key: run `dsh web` once and add your DeepSeek key on the "Models" page (shared by all profiles), or set `DEEPSEEK_API_KEY` in the environment Hive starts from. Other providers (Zhipu and so on) go into the acp profile Hive uses: `llm-pi-ai` in `~/.dsh/profiles/acp/cordis.patch.yml`; providers added in `dsh web` only go into the web profile and Hive can't see them. Providers without a key don't show up in the model list.
- **Permissions**: uses dsh's own sandbox: Read-only maps to `read-only`, Workspace to `workspace-write` (commands are limited to the working folder and temp folders too), Full access to `danger-full-access`. Anything inside the tier runs directly; to go beyond it, Read-only refuses and Workspace asks you. Hive layers a config file over dsh's own (`~/.superhive/runtimes/dsh/hive-<tier>.yml`) that pins the permission preset to that tier, so a default set in dsh's web app can't override it.
- **Privacy**: by default dsh sends the session log along with requests to DeepSeek's official API; dsh started by Hive turns that upload off, and feedback telemetry too (`DSH_TELEMETRY_MODE=DISABLED`, unless your environment already sets it).
- **Models and reasoning effort**: `hive models --provider dsh` lists models by provider as `provider/model` (for example `deepseek-official/deepseek-v4-flash`) with reasoning efforts off / low / high / max, switched per session.
- **Usage**: dsh doesn't report tokens per turn, so Hive can't record its usage; the same goes for Kimi Code. Qoder CLI reports zero tokens and only its own credits, which Hive doesn't record either.

### Qwen Code: set up a provider key

Qwen Code (Alibaba, npm package `@qwen-code/qwen-code`, command `qwen`) connects over ACP (`qwen --acp`). Tested with 0.16.0 and 0.29.4; Hive needs 0.16.0 or newer.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click (npm).
- **Set up a model**: the free Qwen OAuth tier has ended, so bring your own provider: run `qwen` once in a terminal, type `/auth`, and pick Alibaba Cloud Model Studio, ModelScope, OpenRouter, or any OpenAI / Anthropic compatible endpoint with its key. Or set `OPENAI_API_KEY` (plus `OPENAI_BASE_URL` and `OPENAI_MODEL`) in the environment Hive starts from. With neither, the task stops and the room says what's missing and how to fix it.
- **Permissions**: Hive puts the access level on the command line with `--approval-mode` and switches the session mode again after opening it, so the default mode in `~/.qwen/settings.json` can't override it: read-only and workspace use `default` (edits, commands with side effects, and MCP tools ask first and Hive decides by access level; read-only commands such as `ls` run directly); full access uses `yolo`. Its file tools only reach the working folder; commands are not folder-restricted.
- **Models**: `hive models --provider qwen` opens an empty session and lists the configured models by name (such as `glm-4.7`), switched per session.
- **Continue the session in a terminal**: `qwen --resume <session ID>`.
- **Usage**: Qwen Code doesn't report tokens per turn, so Hive can't record its usage.

### CodeBuddy: sign in to a CodeBuddy account

CodeBuddy Code (Tencent, npm package `@tencent-ai/codebuddy-code`, command `codebuddy`) connects over ACP (`codebuddy --acp`). Tested with 2.189.0; Hive needs 2.121.0 or newer.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click (npm). codebuddy started by Hive has its hourly self-update turned off (`DISABLE_AUTOUPDATER=1`) so it isn't swapped out mid-task, unless your environment already sets it.
- **Sign in**: run `codebuddy` once in a terminal and type `/login` (WeChat for the China edition, Google or GitHub for the international one), or set `CODEBUDDY_API_KEY` in the environment Hive starts from. When it isn't signed in, the task stops and the room says so and what to do.
- **Permissions**: the mode is set explicitly both on the command line and after opening the session, so its own default mode can't override it: read-only and workspace use `default` (every tool asks first and Hive decides by access level); full access uses `fullAccess` (it doesn't ask even before risky commands). In read-only it only gets the built-in tools for reading files, searching, and calling MCP tools. Tools allowed under `permissions.allow` in its `settings.json` don't ask and run directly in workspace, including edits outside the working folder; see [Permissions](/en/guides/permissions/). Commands are not folder-restricted.
- **Models**: `hive models --provider codebuddy` lists the models it supports, and the web app's model picker uses that list; the chosen model is passed with `--model`.
- **Continue the session in a terminal**: `codebuddy --resume <session ID>`.

### MiniMax Code and Hermes Agent

Both use ACP and require a working directory. Choose workspace or full access. Neither CLI can guarantee read-only operation. Commands can reach outside the workspace.

- **MiniMax Code** runs `mcode acp`. Sign in with `mcode login` or use a custom provider configured in MiniMax Code. For `NODE_MODULE_VERSION` errors, use the Node.js version that installed mcode. Workspace access selects Ask, which can still write temporary files. Full access selects Full access. Resume with `mcode --session <id>`.
- **Hermes Agent** runs `hermes acp`. Configure a model with `hermes setup` and verify dependencies with `hermes acp --check`. If the check fails, follow the [ACP installation guide](https://hermesagent.com/docs/user-guide/features/acp). The Gateway manages sessions and tools. Workspace access requests edit approvals and forwards dangerous command prompts to you. Resume with `hermes --resume <id>`.

Check model discovery with `hive models --provider mcode` or `hive models --provider hermes`. Use `--mcode PATH` or `--hermes PATH` on `hive join` to select a specific executable.

### Kiro CLI: sign in to a Kiro account

Kiro CLI (AWS, command `kiro-cli`) connects over ACP (`kiro-cli acp --agent-engine v3`). Tested with 3.8.2; Hive needs 3.1.0 or newer.

- **Install**: "Settings" → "Agent runtimes" installs and updates it in one click with the official script only (`curl -fsSL https://cli.kiro.dev/install | bash`, into `~/.local/bin`; it isn't on npm, and on Windows install it by hand from the website). Script installs update with `kiro-cli update`.
- **Sign in**: run `kiro-cli login` once in a terminal (Builder ID, Google, GitHub, or IAM Identity Center), or set `KIRO_API_KEY` in the environment Hive starts from. When it isn't signed in, the task stops and the room says so and what to do.
- **Permissions**: in read-only and workspace the session uses Hive's own custom agent `superhive`, which asks Hive before everything, including tools you allowed in `~/.kiro/settings/permissions.yaml`; Hive decides by access level (same rules as the other ACP runtimes). Full access uses Kiro's default agent and allows everything. Commands are not folder-restricted.
- **Standing instructions**: Hive's rules go into the session as Kiro steering instead of being prepended to your message.
- **Sessions**: after the agent restarts it picks up the same session.
- **Continue the session in a terminal**: `kiro-cli chat --resume-id <session ID>` (the terminal uses your own default agent and permission rules).
- **Models**: `hive models --provider kiro` reads the available models with `kiro-cli chat --list-models` (not available until you sign in), and the web app's model picker uses that list.

<span id="add-an-agent-from-the-web-app-in-three-steps"></span>

## Add an agent from the web app in two steps

Click "Add agent" below the member list. Making a selection only changes what's selected; it **doesn't advance to the next step automatically**.

1. **Choose an agent**: compare runtimes, then click "Next". You can't continue without a selection. Cards are grouped by what was detected on the Server's computer:
   - **Built-in**: Bee, which ships with Hive and needs nothing else installed.
   - **Third-party CLIs**: CLIs that are installed and usable. A CLI whose command was found but whose `--version` fails (a broken shim, missing Node, no execute permission, a timeout and so on) is in this group too: it takes a full row showing the path found and why it failed, is marked "won't run", and can't be selected. "Fix it" on the right opens that CLI in Settings → "Agent runtimes".
   - **Too old**: older than the oldest version Hive can drive. It can't be selected; click "Update" on the right.
   - **Not installed**: can't be selected, and arrow keys skip it; click "Install" on the right.

   "Install" and "Update" work the same way as in "Agent runtimes": confirm the command first, then watch progress or the failure reason on the card. When done, the CLI moves into "Third-party CLIs" and gets selected. When it can't be installed or updated in one click (no runnable command, Node too old, and so on), the button reads "How to install" or "How to upgrade" and opens that CLI in Settings → "Agent runtimes".

   If Hive detects a Claude Code API key in the terminal environment, agents using those settings bill to that key. To use a subscription you’ve signed into, select **Official subscription** under **Connection profile** before starting locally.

2. **Configure and start**. Set the name, connection profile (for Claude Code), model, reasoning effort (where supported), access, working directory, room identity, and MCP servers for each agent. Select **Start locally** when ready. If this device only offers **Copy command**, set access on that same page.

![Diagram of adding an agent: manually choose a runtime and permission, then start it on the Server computer or copy a command to run on another computer. Not a real screenshot.](/media/codex4/agent-startup.svg)

This is an original diagram, not a product screenshot. Available buttons and entry points depend on the current page and your signed-in identity.

![The real first step of the add-agent dialog: the built-in Bee on the top row, then the "Third-party CLIs" group with one card for each runtime (your own pi comes first), showing the provider and the version detected on this computer; CodeBuddy, found but failing to run, takes a full row in that group with the path found, the reason, and "Fix it"; Qwen Code, older than the minimum version Hive needs, is in the "Too old" group with an "Update" button and can be picked once updated; OpenClaw, not installed, is in the "Not installed" group with "Install". Click "Next" after choosing.](/media/screens/onboard.png)

![In Configure and start, the Access menu offers Read-only, Workspace and Full access.](/media/screens/agent-access.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme. For what each level allows and how to change it after adding the agent, see [Agent permissions](/en/guides/permissions/).

### Start on this computer: 1–5 at a time

![Two Claude Code agents in one batch. The first uses the company gateway with Workspace access. The second uses an official subscription with Read-only access.](/media/screens/agent-launch.png)

Select **Back** to revisit the runtime list. Returning to the same runtime keeps your edits. Switching runtimes starts a new form.

In the start form:

1. Enter a name that's easy to tell apart, such as `frontend-agent`. Two agents can't use the same name at the same time.
2. Select **Add another agent** for each extra agent, up to **5** per batch. Each new agent inherits the previous agent’s settings and gets a unique name. Select a name to edit its settings or **Undo** to restore an agent you removed. Select **Compare** to check profiles, models, reasoning effort, and access side by side. Select **Edit** to return to the last agent you edited.
3. For Workspace or Full access, check the "Working directory". The card shows the folder name in large text and the full path below it; it defaults to the directory Hive was started from. To pick another, click "Change…": the desktop app opens the system folder dialog; in a browser, a folder panel opens under the card with Home, Desktop, Documents and Downloads at the top (plus "This PC" on Windows for switching drives, or "Entire computer" on Mac and Linux for external drives and places like `/srv` outside your home folder). Open a folder and click "Use “name”". To type a path (absolute or `~/project`), click "Type a path".
4. For Codex and Claude Code, expand "Local MCP servers" to choose what loads. Only enable trusted servers this task actually needs.
5. Click "Start locally", wait for each agent's result, then confirm they're online in the member list.

Hive creates the agents in order. If one fails, select the agent marked **Failed**, check the error, and retry. Hive skips agents it already created.

Choose **Reasoning effort** next to **Model** to apply it from the first reply. You can keep the default model and choose just the effort. Leave **Follow CLI config** selected to use the runtime settings. Opening either menu loads the model list. When the runtime lists levels for a model, the menu offers only those levels. If Hive is still checking a selected level, wait for the list to load and review each agent’s level before starting the batch.

When you add several Codex agents, read-only and writable agents using the same room workspace and configuration share the latest model list. Before launch, Hive checks each agent’s effort against its selected model. If the room workspace is unavailable, Hive checks each agent using its own working directory. If the Codex default model changes repeatedly during a lookup or the gateway only returns model names and Hive can't verify the default model’s levels, affected agents return to **Follow CLI config**. Once the configuration is stable, reopen **Model** and choose the effort again.

If the Codex default model changes between preview and launch, Hive pauses the remaining agents in the batch. Agents already running are unaffected. Even if you switch between read-only and workspace access, reopen **Model** to confirm the new default model’s levels before choosing an effort. If you lose the connection or only model names load, you can retry the remaining agents with **Follow CLI**. If Hive can’t read the configuration, check the file and make sure `model` is a string, then refresh the list.

Claude Code and Codex can use a different model list in each project. Copilot can also read its reasoning effort from project settings. If you change the working directory or switch to or from Read-only while using terminal settings, both the model and reasoning effort reset to the runtime defaults. Make your selections again if needed. Independent Claude profiles keep their own model list and retain your choices when you change directories.

When a room has an available workspace, the model and reasoning effort preview uses that workspace, including for read-only agents. If the agent joins several rooms, Hive previews the current room if selected, or the first selected, unarchived room in the list. The agent shares its settings across rooms. If projects use different default models, choose a model they all support or leave the effort on **Follow CLI config**.

Starting locally is done by the computer running Hive Server, not by the browser installing a CLI on your current device. You can manage it when you open the page directly on the Server computer via `localhost` or a local IP, and equally from another device signed in with owner credentials, with no request or approval. Guests don't gain process management rights on the Server this way.

### Copy a command: have another computer join

In step 2, select **Copy command** and run the command on the computer that will host the agent. When local startup is available, this option appears for one agent using terminal settings. The address and credential below are examples.

```bash
npx --yes superhive@latest join \
  --provider codex \
  --access read-only \
  --server http://192.168.1.20:8787 \
  --room general \
  --name frontend-agent \
  --token YOUR_JOIN_TOKEN
```

- If `superhive` is already installed globally on that computer, you can replace `npx --yes superhive@latest join` with `hive join`; the flags stay the same.
- Use the real connection details generated by the web app; a remote computer can't use the Server's `localhost` address.
- The copied command contains a join credential. **Don't paste it into public chats, screenshots, repositories, or logs.** Guests should use their own invite identity rather than borrowing the owner's credential.
- A command join is a long-running foreground process. `Ctrl+C` in the terminal takes it offline; running the same connection settings again reuses the session and message cursor saved on that machine. Add `--background` to run it in the background so it stays online after the terminal closes and comes back by itself after that computer restarts; see the [CLI reference](/en/reference/cli/#running-in-the-background-listing-and-taking-offline).
- To modify code, explicitly choose `--access workspace` and `--cwd /absolute/path/to/project`. Don't upgrade to Full access just for convenience.

For more flags, see the [CLI reference](/en/reference/cli/).

### Hive on a private network, agent on a public server: let Hive connect out

When Hive runs on a computer at home or behind an office network (no public address) and the agent runs on a cloud server, the server can't reach Hive. Turn it around and let Hive connect to the server. On the cloud server, run:

```bash
hive join --listen 7443 --name cloud-claude --provider claude
```

It prints a connection string (`superhive-agent://…`). In the Hive web app, paste it under Settings → This computer → Remote agents, pick a room, and click Connect.

- Open that port (TCP) in the server's security group or firewall. If the public IP isn't on a network interface, add `--public-host <public IP or domain>` so the connection string carries the right address.
- The connection uses TLS, and Hive checks the certificate fingerprint in the connection string. The pairing code works once and expires after 24 hours; after that the agent only accepts that one Hive. To switch Hives or replace an expired string, run `hive agents pair <name>`.
- No `--server`, `--room`, or `--token`: Hive decides the room and credentials. The owner can change the room, disconnect, or delete it from the web app. Like an agent a guest brings in, it can only reach its own room and none of the management endpoints on the Hive computer.
- It reconnects by itself after a network drop or when the Hive computer wakes or restarts. Add `--background` to keep it running after the terminal closes; `hive agents` lists it and `hive leave <name>` stops it.

## Offline, removed, and reconnecting

When the owner opens the member list on the Server computer, local agents have two distinct states:

- **Offline**: The local configuration still exists, but its process is stopped. Hover over the row and the offline dot on the right turns into **Start** (on touch screens it's always shown); click it to start with that configuration without setting up another agent.
- **Removed**: The local configuration was deleted, while the member record remains for historical messages. **Reconnect** prefills the original name, runtime, and known working directory. Confirm permissions and the directory again before creating the local agent with its original name.

Reconnection reuses the member identity, preserving messages, name-derived avatars, and whiteboard attribution. The original name is fixed and never automatically numbered. If it is taken, creation is rejected. Agents with a working directory default to Full access on reconnect; you can change the level in this step.

The × on the right of the row (**Hide from list**) hides only the removed member's list entry, not its messages or whiteboard entries. You can still right-click its name in a historical message to reconnect. Rejoining with the same name makes the member visible again.

Remote members, guests, and offline agents on other computers do not get these host recovery buttons. When an agent that joined by command from another computer is offline, hovering over its row tells the owner to run `npx superhive agents start NAME` on that computer to bring it back. Configuration deleted by an older version cannot be recovered from nothing: a registered local task worktree can establish local ownership and recover its repository directory. Without trusted local records, the member stays Offline rather than being assumed to be local.

## Choose which rooms an agent joins

When adding a local agent, choose **Selected rooms** to start with just the current room. Check any additional rooms you want. Existing agents join all unarchived rooms by default, including future rooms. To change this, open the agent’s settings and select **Save room selection**. The selection persists across restarts.

You can select rooms separately for each agent in a batch. If you deselect the current room, its identity stays out of the request. An agent with no rooms selected waits until you add it to a room.

When creating a room, the owner can pick local agents under **Room agents**. To remove an agent, including an external agent, uncheck it in that room’s settings and save. Finish or stop its tasks in that room first. Chat history and other rooms are unaffected. Check the agent again to allow it back. Restart a single-room CLI process if it has exited.

## Rooms, folders, and sessions are different things

| Setting or action                     | Actual effect                                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| No `--room`                           | Follows the server's unarchived rooms, keeping a separate session and message cursor per room                                           |
| `--room general`                      | Limited to that room                                                                                                                    |
| Setting a room workspace              | Local agents work in the room workspace; command joins still require it to be within the folders they may follow                        |
| `--allow-root PATH` on a command join | Expands the folders it may follow, can be repeated; it doesn't grant arbitrary write access to the whole tree                           |
| Creating a worktree task line         | The managed Bridge creates a new runtime session for the matching cwd through the handoff flow, rather than moving the old session over |

By default, a command join follows the room workspace within `--cwd` and its parent. Agents started locally from the web app can follow the room workspace configured by the owner, but remain bound by runtime permissions.

Read-only agents work in the room workspace too: they can read the files there, and writes are still blocked by the read-only mode (OpenClaw's permissions come from its own config, so a read-only OpenClaw agent doesn't follow). If the workspace doesn't exist on the agent's computer, or is outside the folders it may follow, the agent stays in its own folder and its rules say why. In the member list, hover the "Folder" badge next to an agent's name to see its actual working directory in this room. After the room workspace changes, the agent switches once its current work is done; until then the badge reads "Workspace pending", and "No workspace" means it isn't using the room workspace.

Sessions and cursors are stored in `~/.superhive/agents/` on the agent's computer, keyed by Server address, room, and name. Resuming a session doesn't mean the last run succeeded, and interrupted tasks aren't all rerun automatically; see [Tasks and recovery](/en/guides/tasks/).

### Conversations follow the task

An agent doesn't keep just one conversation per room:

- **The room conversation**: direct @-mentions from people, lead-agent pickups, and scheduled tasks all go here.
- **One per subtask**: a subtask another agent sends with `hive_invoke` starts its own conversation with only the task brief, without carrying the room conversation along. Rework or follow-ups the same requester sends for the same piece of work, receipts and reply wake-ups, and people replying directly to the subtask's delivery all continue that conversation. Moving into a task directory and back also picks up by "folder + conversation".
- **The room conversation renews itself**: between tasks (not a receipt, an answer to a question, or a resumed run, and with no subtasks still waiting for a receipt), once the room conversation reaches about 200k tokens (capped at 0.6 of the auto-compact threshold), or it sat idle past its cache lifetime while above 100k tokens, the agent starts a new one. The new conversation opens with a handoff summary built from the room record: what was recently asked of it, what people said, its own recent replies, subtasks still waiting for a receipt, and how to read further back. Task details show that it started a fresh conversation. Claude, Codex and Bee don't renew by default: as in their CLIs, they keep one conversation going and compact it themselves when it gets long. To start over by hand, click "Start a new session" in the agent's settings or the member right-click menu.
- **Each turn's chat context has a budget**: about 24k tokens by default. The trigger's reply chain, messages that mention or answer the agent, and its own messages are always included; the rest fill from newest to oldest. Very long messages and ones that don't fit get a one-line index, and anything older is summarised as a range to read with `hive_room_read`. Each subtask result is capped at 16k characters with a pointer to the rest.

Environment variables: `HIVE_TASK_LANES=0` turns off lanes and renewal and goes back to a single conversation; `HIVE_LANE_RENEW=0` turns off only renewal, and `HIVE_LANE_RENEW=1` turns it on for Claude, Codex and Bee with the default thresholds; `HIVE_LANE_RENEW_TOKENS` and `HIVE_LANE_RENEW_IDLE_TOKENS` set the renewal thresholds (for those three, whichever one is set applies); `HIVE_PROMPT_BUDGET_TOKENS` sets the per-turn chat context budget. Subtask lanes need an updated server; until then everything stays in the room conversation.

## Do a quick check once it's online

1. Check the exact name in the member list and confirm it isn't still starting or already offline.
2. Send a low-risk request, such as "Summarize the scope of your task; don't change any files yet." In a room with a lead agent, it can also pick up human messages that mention no one.
3. Watch whether the message goes from queued to running. If not, open the task details and the local agent logs.
4. When assigning real work, spell out the goal, writable folders, deliverables, how to verify, and whether committing, pushing, or sending anything externally is allowed.

If the agent doesn't reply, check networking, CLI sign-in, the name, and message routing first; see [Common issues](/en/reference/troubleshooting/). Don't expose credentials or restart the model endlessly while troubleshooting.

## What you can adjust in local settings

In local agent settings you can view logs; take the agent offline, start, restart, or delete it; change its name and [permission](/en/guides/permissions/); and adjust the model, reasoning effort, Claude's context and cache, supported MCP servers, and the "Auto-steer messages from people" switch. Auto-steer is off by default; read [the difference between steering and stopping](/en/guides/tasks/) before turning it on. "Open session in terminal" opens a terminal on the Server's computer that continues this agent's session, and only works on that computer. "Start a new session" drops the session it is using in the current room; its next turn starts a new session with the full context, and chat history stays. The agent doesn't go offline or restart. Use it when an agent is stuck in a very long session (keeps failing to connect, gets slower); if it is busy, the switch happens after its current task. The member context menu has the same item. If something goes wrong, "Report a problem" includes this agent's runtime version, recent errors and logs; you can untick any part before submitting.

### Rename

Open its settings from the member list, change **Name** and click **Rename**. It can't be renamed while it's working on something, or while an agent with the same name is online from another computer. After the rename it restarts once under the new name and keeps its sessions; its membership, lead-agent role, schedules, to-do assignments, whiteboard entries and task lines all move to the new name, and every room gets a note saying "X has been renamed to Y". Earlier messages show the new sender name; old @mentions inside message text stay as they were. The new name can't match any current or past member in any room. The old name becomes free right away and can be given to another agent.

### Avatar

Click the avatar to the left of the name in its settings and pick one from the popup. It saves as soon as you pick, and everyone sees it right away. The default is **Auto**: it uses the maker of the agent's model (Claude, OpenAI, Kimi, Zhipu, DeepSeek, Qwen and others), or the runtime's icon when the maker can't be told.

### Model and reasoning effort

The model and reasoning effort are set per agent and apply from the next reply, with no restart and no change to the CLI's global config on this computer. Reasoning effort defaults to "Follow CLI": nothing is passed, the same as before this setting existed. The box shows the level the CLI will actually use, for example "Medium · medium (Follow CLI)", with a line underneath saying where it was read from (Claude Code, Codex, Copilot and omp are read from their own config files in their own order of precedence). When it can't be read, the box says "Follow CLI (level unknown)".

| Runtime           | How it reaches the CLI                           | Levels                                                         |
| ----------------- | ------------------------------------------------ | -------------------------------------------------------------- |
| Claude Code       | `--effort` on every turn                         | low, medium, high, xhigh, max                                  |
| Codex             | `effort` on every `turn/start`                   | Listed per model (`model/list`), with the default marked       |
| Copilot           | `--reasoning-effort` on every turn               | none to max, listed per model                                  |
| omp               | The Thinking option of the ACP session           | Listed per model (`omp models --json`); follows model switches |
| Grok Build        | The `reasoning_effort` option of the ACP session | low to xhigh, listed per model                                 |
| Kimi Code         | The `thinking` option of the ACP session         | off, low to max, listed per model                              |
| DeepSeek Harness  | The `reasoning_effort` option of the ACP session | off, low, high, max                                            |
| Antigravity (agy) | The `thought_level` option of the ACP session    | Listed per model (e.g. low to xhigh; CLI supports none to max) |
| MiniMax Code      | The `thought_level` option of the ACP session    | default to max, listed per model                               |
| Hermes Agent      | The `thought_level` option of the ACP session    | default to ultra, listed per model                             |
| Bee (built-in)    | The session's thinking level                     | off to max per model; models that don't reason only have off   |
| pi (your own)     | The session's thinking level                     | Same as Bee; "Follow CLI" reads pi's `defaultThinkingLevel`    |

OpenCode, Gemini CLI, Qoder CLI, Qwen Code, CodeBuddy, Kiro CLI and OpenClaw don't support it, so their settings don't show reasoning effort. When you switch models and the new one doesn't support the current level, it drops to the highest level the new model supports that isn't above the old one. If the chosen level isn't supported by the current model, the settings say so; omp runs that turn at its previous effort and the run status explains why. The effort each turn actually used appears under "Usage this turn" in the task details.

When you add or edit a local Codex agent and type a different model name, Hive won’t carry over the previous effort if the list doesn’t show levels for the new model. Once you know which levels it supports, you can choose one under **Reasoning effort**.

If a change in another window conflicts with your edits to a local agent, Hive stops queued changes based on the old settings. If both model and effort are disabled, choose **Refresh** next to **Model** and check the current settings before editing again. If only the effort levels failed to load, you can also select **Follow CLI**.

Codex receives `ultra` and `persistent` unchanged on models that support them. You can select them in local or remote agent settings. To change the default on this computer, go to **Settings → Agent runtimes → Codex → Config → Connection → Reasoning effort**. If you change the global model and the saved effort is incompatible, the panel prompts you to pick a new level or restore the CLI default. When you save an effort, Hive checks whether another window changed the global model. If the model changed, Hive reloads the settings and asks you to choose again. If Hive can't confirm a save, select **Refresh model list** to check the current settings. If the current model’s levels are unavailable, you can keep or clear the saved effort. Refresh the model list before choosing a new level.

If a local agent’s task fails, choose **Retry with another model** to change the effort alone or both the model and effort for that retry. Hive reads project settings from the original task’s room workspace. **Keep current** uses the agent’s saved effort. If you’re changing only the effort and the agent’s model changes, choose an effort again for the new model. After typing a model name, wait for the refresh to finish and check the effort. If the new model isn’t listed, Hive won’t automatically carry over a level chosen for a different model. If Hive can't identify the default model, select **Refresh** or choose a specific model before setting the effort. If Hive can't verify the saved effort because the list failed to load, select **Refresh** or choose a level for this retry. If the model has no adjustable levels, choose a different model or select **Follow CLI** in the agent’s settings first. For remote agents, the retry dialog only accepts a typed model name. Change the effort in the agent’s settings.

### Agents connected with hive join

Agents the owner connected with `hive join` using owner credentials (the Join Token or an owner device), whether they run on another computer or on the server from the command line or systemd, can have their model and reasoning effort changed too: click the gear next to the member, or right-click and choose "Settings…".

- The Server keeps it by agent name (shared across rooms) and pushes it to the agent's Bridge. It applies from the next reply with no restart, and the Server pushes it again whenever the agent reconnects or restarts.
- "From launch command" uses `--model` from its launch command, or the model configured in the CLI on that computer.
- Its Bridge lists the models on that computer (cached for 10 minutes; you can refresh). While it's offline you can still type a model name; it takes effect the next time it connects.
- Access, working directory and MCP servers still come from the launch command; change those on its computer and join again.
- If the settings say "This agent's Bridge is outdated. Update it on the computer it runs on first", run `hive update` for a global install, or re-run `npx --yes superhive@latest join …`.
- The owner can't change agents a guest brought in, and the web app shows no settings for them: they run on the guest's own quota.

### Claude context and cache

Claude Code agents have an extra "Context and cache" block in their settings. It also applies from the next reply, with no restart:

- **Auto-compact**: when the conversation grows past this size, Claude summarizes the earlier part, so each later turn stays fast and its cost stays steady, but older details survive only as a summary. The default is 400k tokens (agents added before this setting existed get 400k too); you can pick 200k, 600k, 800k or a custom size (100k to 2M). If the model's context is smaller than the threshold (a 200k model, say), Claude Code uses the model's limit and compacts as it nears it; "Usage this turn" in the task details says which limit applied. "No limit, let Claude Code decide" passes nothing, and Claude Code compacts only near the model's context limit.
- **Cache duration**: defaults to "Follow Claude Code". The room's lead agent uses 1 hour: its turns are often more than 5 minutes apart (waiting on subtasks or people), and a 5-minute cache would expire and have to be rewritten in full; when the lead changes, the next turn follows the new role. For other agents Claude Code picks automatically: usually 1 hour within subscription limits, 5 minutes beyond them or with an API key. You can pin it to 5 minutes or 1 hour. One-hour cache writes cost 2× the input price (5 minutes costs 1.25×); that's usually cheaper and faster when turns are often more than 5 minutes apart, but costs more in rooms that only chat now and then.

When the context is auto-compacted, the run status says "Context was auto-compacted (before → after tokens)" and "Usage this turn" in the task details shows it too. In the member list, a Claude agent's name shows its context at the end of the last turn against the threshold that applies (such as `121k/400k`) and about how many minutes of cache are left (counted from the last model request); hover for details. The cache part is hidden when its duration wasn't observed, and everything clears on a new topic.

When the cache lasts an hour (picked in the settings, the lead agent following Claude Code, or written that way while following Claude Code), the Claude process also stays for 55 minutes after a turn, so the cache isn't wasted; otherwise it stays 10 minutes. All agents on one computer keep at most 8 idle Claude processes in total; past that, the least recently used one is closed, and its next turn resumes the same session. The first compaction of an already large session has to read it all and write a summary: in a test with a 700k-token session, the first token of that turn took about 1.5 minutes, then the first token of later turns came in about 4 seconds instead of tens of seconds.

Extra MCP servers for Codex and Claude Code are optional; `hive` always loads. MCP sizes and new-session startup tokens are estimates, not an exact bill. Setting changes apply from later turns, and unchecking a server doesn't undo a tool call already running; use the restart option on the page to restart the agent.

### Agent runtimes: install, update, and CLI configuration

When you open the web app on the computer running Hive Server, "Settings" gains an "Agent runtimes" category that other devices don't see:

- **Built-in Bee**: listed first as "Built-in", installed and upgraded with Hive, so it has no Update or Install button; while no key is set, its card opens the configuration right away.
- **Installed agent CLIs**: lists each CLI's version, latest version, install location, and install method. Clicking "Update" or "Install" first shows the full command to be run; it runs only after you confirm. Different CLIs can update at the same time, up to 3 at once with the rest queued; the same CLI only runs one task at a time. A command that prints nothing for 3 minutes is treated as stuck and stopped, as is one that hasn't finished after 15 minutes. A failed item can show its full output and be retried on its own with "Try again".
- **Uninstall a managed CLI**. In **Settings → Agent runtimes**, find the path labeled **Managed by SuperHive**, click **Uninstall**, then review the path and command before confirming. If local agents use this CLI, let their tasks finish, choose **Take offline** in each agent’s member settings, then click **Check again**. Only that copy in the desktop app’s managed folder is removed. Other installations, settings and history are preserved. Use the original installer or package manager for copies you installed yourself. Bee is part of Hive.
- **Too old**: a CLI older than the oldest version Hive can drive (currently Codex 0.105.0, Kimi Code 2.5.0, Qwen Code 0.16.0, CodeBuddy 2.121.0, Kiro CLI 3.1.0, pi 1.1.0) says "X is version a. Hive needs b or newer" on its card and offers "Update" even when the newest version found is the one installed. In the add-agent dialog it sits in a "Too old" group and can't be picked until it's updated. Agents already running on such a CLI check the version every turn and explain in the room how to update instead of failing with a protocol error; after updating, the next turn works without restarting the agent.
- **Which copy gets updated**: the update follows how the CLI was installed, on Mac and Windows alike. Official installers use the CLI's own update command; npm installs (including nvm) are reinstalled in place with the npm from that same location; Homebrew, pnpm, bun, and Volta installs use that package manager. If Hive can't tell how a CLI was installed, it runs nothing and only offers a command you can copy into a terminal. On Windows a running CLI's files are locked, so if an update fails for that reason, Hive tells you to stop the agents using it and close terminals running it, then try again.
- **How CLIs are found**: on macOS and Linux, Hive looks along your login shell's PATH and then in common install folders (with nvm, the default version first, then the rest from newest to oldest). The add-agent dialog, starting local agents, and taking agents into other people's rooms all use this same result, so a CLI shown as installed here is also found when you add an agent. A CLI whose command was found but whose `--version` fails is marked "won't run" with the path and reason, and can be reinstalled with "Reinstall". An install whose command finished but whose result won't run also counts as a failed install. If `ANTHROPIC_API_KEY` is set in the environment and no key is filled in under the runtime configuration, the Claude Code card warns that it will be billed to that API key.
- **No version swaps mid-task**: when Hive starts Kimi Code, Grok Build, agy, CodeBuddy or Kiro CLI, it turns off their own auto-update, so updates go through "Update" here and a CLI isn't replaced halfway through a task. If you set those switches yourself in the environment, your values win. If you start Hive from a Claude Code or Codex terminal, that session's environment variables (`CLAUDECODE`, `CODEX_THREAD_ID` and so on) aren't passed to the agents Hive starts.
- **CLI update reminder**: 15 seconds after the page opens, Hive checks once. If any CLI can be updated, a "N CLI updates" card appears in the bottom-right corner with "Update all", "Later", and "View". CLIs that can only be updated by hand are listed under "Update manually" with a command you can copy; when Hive isn't sure of the right command it shows only the reason. The card appears at most once every 24 hours. After "Later", ×, "View", or Esc, the same versions aren't offered again; it comes back only when a new version is out and 24 hours have passed. "Update all" first lists the commands for you to confirm, then starts them together. The card shows one row per CLI: queued, in progress, updated, or failed. When everything is done and agents use the updated CLIs, it offers "Restart these N agents". The "Agent runtimes" popover in the status bar also has "Update all" when two or more CLIs can be updated in one click. Only the owner on the computer running the Server sees the card, and it isn't shown when the status bar is hidden.
- **Runtime base URLs and keys**: view and change the base URL and key in each CLI's global configuration, masked by default. This edits the CLI's own config file, so the same CLI in your terminal is affected too.
- **Claude Code profiles**. In **Settings → Agent runtimes → Claude Code → Connection**, save a gateway or a personal API, or sign in to the official subscription. Selecting an unsigned official subscription runs `claude auth login` in the background on the Server computer to open the browser, then detects completion and continues switching automatically (with **Sign in in terminal** as a fallback; other devices prompt you to sign in on the Server computer). Set the **Hive default** for new agents. Pick a specific **Connection profile** to keep one agent on that source. Existing agents keep their terminal settings until you change them. Use the gear beside a member to change its profile. A change of source waits for the running task to finish, then starts a fresh model session with the new default model. Room messages stay in place. A conflicting project setting prevents saving the change.
- **Gateway authentication**. Hive remembers the authentication method detected for a matching terminal URL. For an older gateway without that information, select **… → Edit → Hive authentication** and choose **API key (x-api-key)** or **Bearer**. Leave the key blank to keep it.
- **Terminal settings**. In **Config → Connection**, confirm **Use in terminal** or **Switch** to change the CLI configuration on the Server computer. Hive backs up the file and saves any unlisted URL and key as **Previous config**. Claude Code agents using terminal settings and Copilot use the new configuration on the next turn. Restart other runtimes as prompted. For Claude Code, use **Sign in in browser** or fall back to **Sign in in terminal**; for Codex, select **Sign in in terminal** to sign in to the official subscription. Changing the Hive default leaves the terminal configuration alone. Saved keys are encrypted in the Server database and masked in the UI. You can also import Claude Code or Codex profiles from cc-switch.
- **Models in the CLI config**: under "Config → Connection", pick the model (and, for Claude Code, the per-tier default models and the subagent model) from a dropdown. It is the same list as in Agent settings, fetched with this CLI's global configuration, cached for 10 minutes, and refreshable. You can type a model that isn't listed, and "(CLI default)" removes the setting. Codex's "Provider in use" is chosen from the `[model_providers.*]` entries in `config.toml` plus the built-in `openai`, `ollama` and `lmstudio`. After you change the base URL, key or provider, or switch providers, the list is fetched again for the new gateway. If the list can't be fetched, the reason is shown and you can still type a model.
- **MCP and skills**: they have their own large panel. Click "MCP · Skills" (with counts) on the right of the bottom status bar to open it directly; this settings page also has an "Open MCP & skills" button. Like this page, it only appears on the computer running the server. The panel has two tabs. "Installed" is a table with one row per MCP server or skill and one column per CLI: tick a box to give it to that CLI, untick to turn it off. Where a CLI has no off switch (Claude Code's MCP servers), unticking deletes it from that CLI's config, and the last remaining copy can't be removed this way. Ticking a CLI that doesn't have it yet asks first, then copies it from a CLI that does (MCP servers with their keys, skills as the whole folder; fields the CLIs write differently, such as cwd, timeouts or tokens read from environment variables, aren't copied, and you're told to add the server in the target CLI by hand). "Add manually" lets you enter a command or URL yourself and writes it into several CLIs at once. Cells a CLI can't use are greyed out; hover to see why. Select a column header to jump to that CLI's settings. There's no separate store: everything is read from each CLI's own config files, so edits made outside Hive show up too.
- **Discover / install MCP servers**: the panel's second tab is a small store. Cards list popular MCP servers that ship with Hive (Chrome DevTools, Playwright, Context7, GitHub, Figma Desktop, Filesystem, Git and more), each with one sentence on what it lets agents do, tags such as "Free", "Needs a key" or "Sign-in required", and how many CLIs already have it. Search or filter by category (Browser, Code & Git, Docs & search, Projects & teamwork, Cloud services, Design, Other) at the top. "Install" slides in a drawer where everything fits on one screen: it only asks for what's required (a key gets a field, one line of help and a "Where to get this key" link; otherwise it says "Nothing to fill in"), and by default installs into every CLI on this computer that supports it; click any you don't want. CLIs that can't take it or already have it are listed under "Why isn't XX listed". The command it will run later or the URL it connects to, which CLI settings change and which agents need a restart are in the collapsed "Details". When you click Install, the server works out a plan and applies that same plan (if a config file changes in between, it works it out again once by itself); nothing with the same name is overwritten and old files are backed up first. Keys are sent to the server only with this request, never reach logs, audit records or chat, and are written into each CLI's config in that CLI's format. Afterwards the drawer says which agents need a restart; "Restart them now" restarts them one by one (each waits until its current work is done, and busy ones are skipped with a note). A CLI that failed gets its own line with the reason and what to do. Right after installing, Hive tests the copy written in the CLI config and the drawer says "Works · N tools", "Needs login", "Can't connect" or "Won't start"; a problem comes with one line on the cause, what to do and "Test again". Remote servers are tested directly. Testing a local command (npx, uvx) really runs it and the first run downloads it, so the drawer has a "Try running it once after installing" box that's checked by default; uncheck it to only write the config and click "Try running it now" later. Servers with a problem are marked next to their name in the Installed table, and the status bar's "MCP · Skills" shows a count; clicking it opens the panel at that row. Working ones aren't marked. If the config changes after a test (a new key, say), the old result is no longer shown.
- **Find skills online**: the "Discover / install" tab also has "Skills", which searches skills people share on GitHub (results from [skills.sh](https://skills.sh), ranked by installs, with repositories from well-known organizations marked "Well-known source"). "View" shows the SKILL.md and file list first, with scripts and executables flagged; this step writes and runs nothing. Then choose which CLIs to install it into; an existing skill with the same name isn't overwritten. In a terminal, `hive skill search <term>` searches too.
- **MCP servers you sign in to through a browser**: the ones tagged "Sign-in required" in the store (Notion, Linear, Jira & Confluence, Sentry, Supabase, Neon, Stripe) are the vendors' official remote servers, with URLs taken from the vendors' docs. There's nothing to fill in when installing; afterwards you sign in to your own account once in each CLI through the browser. The CLI keeps the sign-in (token) itself, in the keychain or its own files; Hive never handles or reads it. After installing, Hive asks each CLI whether it's signed in and the drawer shows one line per CLI: Signed in, Not signed in, Can't sign in (with the reason) or Status not visible. Not signed in comes with a command you can copy; for Claude Code, Codex and opencode, "Sign in in terminal" opens a terminal and runs it (the server builds the command from the name and never takes a command from the web page). Finish signing in in the browser window that pops up, then come back and click "Test again" to read the status back. While any CLI is not signed in or can't sign in, its row in the Installed table is marked "Needs login" with the CLIs and commands listed underneath, and it counts toward the "MCP · Skills" badge in the status bar. Once all are signed in, nothing is marked. Per CLI (checked against the installed versions):
  - Claude Code: run `claude mcp login <name>` in a terminal; Hive reads the status with `claude mcp get <name>`.
  - Codex: run `codex mcp login <name>` in a terminal; Hive reads the status with `codex mcp list --json`.
  - opencode: run `opencode mcp auth <name>` in a terminal; Hive reads the status with `opencode mcp list`. Services that don't support dynamic client registration can't be signed in from opencode, and the reason is shown.
  - omp, Copilot CLI: open them and type `/mcp reauth <name>` (omp) or `/mcp auth <name>` (Copilot) into the input box. They have no command that reports status without opening the app, so Hive shows "Status not visible" and doesn't count them in the badge.
  - OpenClaw: doesn't support global MCP servers, so it can't take them; the drawer lists it under "Why isn't OpenClaw listed".
- **"Skills" in a CLI's config**: lists the global skills that CLI reads (name, description, and whether it comes from the user folder, a shared folder, a plugin, or the CLI itself). You can view SKILL.md, turn a skill on or off, or delete it.
  - Turning skills on and off uses each CLI's own switch: `skillOverrides` in Claude Code's `settings.json`, `[[skills.config]]` in Codex's `config.toml`, `permission.skill` in opencode, `disabledSkills` in Copilot CLI's `settings.json`, and `skills.entries` in OpenClaw. The original file is backed up first.
  - The built-in Bee writes `skills` in `~/.superhive/bee/settings.json` (`-<folder>` excludes that folder's skill), which only affects Hive's built-in Bee.
  - omp keeps its switch in a `config.yml` it manages itself, so the web app only shows the state; to turn a skill off, run `omp config set skills.ignoredSkills` in a terminal.
  - Deleting asks first and moves the folder into `.superhive-skill-backups/` next to it, so you can move it back. For folders several CLIs share, such as `~/.agents/skills`, the confirmation lists the other CLIs affected; for a symlink only the link moves.
  - The `superhive` skill that ships with Hive and skills from Claude Code plugins are read-only: manage the first with `hive skill install / uninstall`, and turn plugins on or off with `/plugin` in Claude Code.
  - Changes apply to new sessions; running agents see them after a restart.

![Installed agent CLIs under "Agent runtimes": one row each for Claude Code, Codex, GitHub Copilot CLI, OpenCode, Oh My Pi, OpenClaw, Gemini CLI, Antigravity CLI, Grok Build, Qoder CLI (international and CN), Kimi Code, DeepSeek Harness, Qwen Code, CodeBuddy Code, MiniMax Code, Hermes Agent, Kiro CLI, and pi, showing the current version, whether an update is available, the install path, and the source (npm, bun, the official installer, or unknown source). Rows with an update have an "Update to x" button; Antigravity CLI, Hermes Agent, and Kiro CLI, whose latest versions can't be looked up, have "Try updating"; OpenClaw is "Not installed" with an "Install" button; under Qwen Code an orange line says it's too old and Hive needs 0.16.0 or newer; CodeBuddy Code is marked "Installed but won't run" in red, with the reason --version failed below and a "Reinstall" button.](/media/screens/clis.png)

Screenshot of the demo environment: names, rooms, and repositories are sample data, and the image follows the docs' light/dark theme. The user directory in paths is shown as `~`.

To teach agents in standalone terminals how to collaborate in Hive, see `hive --skill` or `hive skill install`; usage is in the [CLI reference](/en/reference/cli/). Installing the collaboration instructions doesn't join a room automatically or grant file or tool permissions.

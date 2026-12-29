---
title: 接入 Agent：运行时、启动与会话
description: 从网页手动完成 Agent 接入，了解内置的 Bee 和十九种 CLI 运行时、1–5 个批量启动、本机与远程启动、MCP 选择和房间会话。
---

## Agent 有什么用

Agent 是在一台电脑上运行的协作者。Hive 把房间消息交给它，它通过自己的运行时读代码、回答问题或执行获准的任务，再把结果发回房间。除了内置的 Bee，Hive 不替你安装模型 CLI；也不把房间成员自动变成远程 Shell 用户。

还没有打开房间？先看[快速上手](/start/quickstart/)。启动前先选好[权限档位](/guides/permissions/)，多人改代码则先约定[任务线与 worktree](/guides/worktrees/)。

## 选择适合的运行时

| 网页中的 Agent   | 命令中的 provider | 在 Agent 所在电脑上准备                     | 典型用途                                 |
| ---------------- | ----------------- | ------------------------------------------- | ---------------------------------------- |
| Bee（内置）      | `bee`             | 不用装，填一个模型服务的 key                | 装好 Hive 就能用，自选模型（BYOK）       |
| pi（你自己装的） | `picli`           | 安装 pi，在 pi 里登录或配好 key             | 用你 `~/.pi` 里的模型、扩展、技能和包    |
| Codex            | `codex`           | 安装并登录 Codex CLI                        | 代码分析、实现、调试                     |
| Claude Code      | `claude`          | 安装并登录 Claude Code CLI                  | 代码分析、实现与工具协作                 |
| GitHub Copilot   | `copilot`         | 安装并登录 Copilot CLI                      | GitHub 生态中的开发协作                  |
| OpenCode         | `opencode`        | 安装 OpenCode，配置可用模型                 | 使用自己配置的模型与工具                 |
| omp              | `omp`             | 安装 oh-my-pi，配置可用模型                 | 终端工具和自选模型；注意目录权限差异     |
| OpenClaw         | `openclaw`        | 配置 Gateway 或 embedded Agent              | 使用已有的 Agent 和工具策略              |
| Gemini CLI       | `gemini`          | 安装 Gemini CLI，配置 API key               | Gemini 模型，或经代理接其他模型          |
| Antigravity      | `agy`             | 安装 agy，登录 Google 账号                  | Google 新一代终端 Agent                  |
| Grok Build       | `grok`            | 安装 grok，运行 grok login                  | xAI 的终端 Agent，Grok 模型              |
| Qoder CLI        | `qoder`           | 安装 qodercli，运行 qodercli login          | Qoder 国际版（qoder.com 账号）           |
| Qoder CLI 国内版 | `qodercn`         | 安装 qoderclicn，运行 qoderclicn login      | Qoder 国内版（qoder.cn 账号）            |
| Kimi Code        | `kimi`            | 安装 kimi，登录或配自己的 key               | 月之暗面的终端 Agent，也能接别家模型     |
| DeepSeek Harness | `dsh`             | 安装 dsh，填模型的 API key                  | DeepSeek 的终端 Agent，不用登录          |
| Qwen Code        | `qwen`            | 安装 qwen，在 qwen 里 /auth 配服务商        | 阿里的终端 Agent，任一服务商的 key 都行  |
| CodeBuddy        | `codebuddy`       | 安装 codebuddy，在里面 /login               | 腾讯的终端 Agent，CodeBuddy 账号         |
| MiniMax Code     | `mcode`           | 安装 mcode，运行 `mcode login`              | MiniMax 的终端 Agent                     |
| Hermes Agent     | `hermes`          | 运行 `hermes setup` 和 `hermes acp --check` | 使用本机 Hermes 的模型和技能             |
| Kiro CLI         | `kiro`            | 安装 kiro-cli，运行 kiro-cli login          | AWS 的终端 Agent，Kiro 账号              |
| Echo（命令接入） | `echo`            | 不需要模型 CLI                              | 验证网络、身份和消息链路，不执行智能任务 |

这些是 Hive 已有的适配器，不代表任意 CLI 版本、模型、账号或第三方插件都已验证兼容。运行时须安装在 **Agent 实际运行的电脑** 上；复制命令接入时不必把它安装在 Server 上。

### 内置的 Bee：不用装 CLI，填好 key 就能用

Bee 是 Hive 自带的编码 Agent：npm 装的 `superhive` 和桌面版都带，跟着 Hive 一起升级，在 Agent 进程里直接运行，不用另外装 CLI。

- **配好就能用**：接入向导第 1 步选「Bee」，就地选服务商、填 API key、选模型，三样齐了才能下一步，默认名字是「你的名字-bee」；之后在「设置」→「Agent 运行时」→ Bee →「配置」里改。常用的服务商有 Anthropic、OpenAI、OpenRouter、DeepSeek、Kimi（Moonshot 国内 / 海外、Kimi For Coding）、GLM（智谱 Coding Plan 国内、Z.ai 海外）、Gemini、xAI、Mistral、Groq、MiniMax，也可以填一个自定义的 OpenAI 兼容地址。每个服务商的 key 各存一份，换回原来的服务商不用重填。
- **存在哪**：全部在 Hive 自己的 `~/.superhive/bee`：`settings.json` 里是默认服务商、模型和思考档位，`auth.json` 里是各服务商的 key（新建时权限 600），`models.json` 里是接口地址。和其它运行时一样，key 在网页上默认打码，改之前先备份原文件，改动记进审计；key 以明文存在这台电脑上，同一个系统用户下的程序都能读到。
- **改了不用重启**：换服务商、key 或模型后，Bee 从下一轮起就用新值，接着原来的会话聊。
- **模型和思考档位**：`hive models --provider bee` 和网页上的模型下拉用随 Hive 带的模型表，默认服务商的模型排在前面，其它配好 key 的服务商跟在后面，写成 `服务商/模型`（OpenRouter 的模型名本身带斜杠，按第一个斜杠拆）。自定义地址会请求它的 `/models` 列出网关上的模型。思考档位 off～max 按模型给，不推理的模型只有 off，每轮可以换。
- **需要 Node 22.19 或更新**：桌面版自带新版 Node；用 npm 装的、Node 太旧时，「Agent 运行时」里 Bee 标「跑不起来」，接入向导里 Bee 照样在第一行、写明原因、不能选，Agent 在房间里写明原因、不会反复重试。
- **会带上的东西**：和它底层的开源 coding agent 自己的命令行一样，什么都不关掉：Hive MCP（工具名 `mcp__hive__*`）、工作目录里的 `AGENTS.md` / `CLAUDE.md`、`~/.superhive/bee/skills` 和 `~/.agents/skills` 里的技能、全局提示词 `~/.superhive/bee/AGENTS.md`、`~/.superhive/bee/extensions/` 里的扩展、`settings.json` 里 `packages` 列的扩展包（缺的会自动安装）和 `mcp.json` 里的 MCP 服务；信任的项目里再加上项目 `.pi/` 目录里的设置、扩展、技能和 MCP 配置。`settings.json` 照你写的读（`defaultTools`、`defaultProjectTrust` 等），Hive 只在 `defaultTools` 上补上 grep、find、ls。扩展会在 Agent 进程里执行任意代码，项目要不要信任、各档位管到哪，见[权限](/guides/permissions/)。
- **MCP 服务**：在「设置」→「Agent 运行时」→ Bee →「配置」→「MCP」里增删改、停用 `~/.superhive/bee/mcp.json` 里的服务，「MCP 与技能」里也能一键装到 Bee，改了下一轮生效。点「检查连接」把每个服务真的连一遍（本地命令会启动一次），每一行写连上了几个工具、要登录还是连不上和原因。`hive` 这个名字留给 Hive 自己的协作工具，叫这个名字的服务不会加载（写进 `mcp.log`，检查连接里标「不会加载」）；不支持老式的 SSE 传输，要填服务的 Streamable HTTP 地址。
- **要在浏览器里登录的 MCP**（Notion、Linear 这类）：Bee 下一轮在房间里发一条提问，里面是登录链接，不会卡住这一轮。在浏览器里登录完，浏览器和 Bee 在同一台电脑上会自动接上、提问自动收回；不在同一台电脑上，就把浏览器跳到的那个 `http://127.0.0.1:…/callback?code=…` 地址整个贴回这条提问。登录好了从下一轮起就能用这个服务的工具，登录信息存在 `~/.superhive/bee/mcp-auth.json`。房间里的提问在这一轮结束时过期；没登成的，Bee 下次开会话再问。
- **扩展要问人的时候**：扩展弹的确认框变成房间里的审批，选择框、输入框变成房间里的提问（选项多于 10 个时编号列出，回复编号或原文），通知写进这一轮的进度。只能在终端里显示的自定义界面 Hive 里没有，按取消处理。
- **子 Agent**：Bee 自己不开子 Agent，要把一部分活交给别的 Agent，用 Hive 的 `hive_invoke` 委派，结果会作为子任务回执交回来。
- **联网**：和它自己的命令行一样，开会话时在后台刷新模型表（连不上不影响使用）、安装缺的扩展包。启动 Hive 的环境里设了 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 这类变量的，网页上没填 key 的服务商也能用。
- **权限**：只读档只给读文件和搜索的工具，扩展和 MCP 服务的工具每次调用都要你批；工作区档改文件限在工作目录里（越界的先问你），但 bash 命令不受目录限制，详见[权限档位](/guides/permissions/)。

### 你自己装的 pi：用你 ~/.pi 里的配置和扩展

Bee 就是基于 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 做的，但它是 Hive 自带的一份，数据放在 `~/.superhive/bee`，和你终端里的 pi 互不相干。你本来就在用 pi、在 `~/.pi` 里配好了模型、key、扩展、技能和包，接入时就选「pi」：Hive 跑的是你自己装的 `pi` 命令，用的是你终端里的那一套。

|            | Bee（内置）                                | pi（你自己装的）                                                                                                                     |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 从哪来     | 随 Hive 安装和升级，不用另装               | 你自己装的 `pi`（npm 包 `@earendil-works/pi-coding-agent`），「设置」→「Agent 运行时」里也能一键安装、升级                           |
| 版本       | Hive 带的那一版                            | 你装的那一版，最低 1.1.0                                                                                                             |
| 配置       | `~/.superhive/bee`，在网页上填 key、选模型 | 你的 `~/.pi/agent`（设了 `PI_CODING_AGENT_DIR` 就用那里）：模型、`auth.json`、`settings.json`、扩展、技能、包、`AGENTS.md`、提示模板 |
| 网页上能改 | 服务商、key、模型、MCP、技能               | 每个 Agent 的模型和思考强度；其余在 pi 里配                                                                                          |

- **接法**：用 pi 的 RPC 模式（`pi --mode rpc`），实测 1.10.0 和 1.1.0，最低要 1.1.0；pi 自己要 Node 22.19 或更新。比 1.1.0 旧的在「版本太旧」一组，升级后才能选。
- **不改你的 ~/.pi**：Hive 的协作工具（`hive_message_send` 这些）和权限检查放在 Hive 自己目录里的一个小扩展（`~/.superhive/picli/`），每次启动用 `pi -e` 临时挂上，只在这一个 pi 进程里有效；你的 `settings.json`、`mcp.json`、`extensions/` 都不动。连 Hive 用的令牌走环境变量，扩展读完就从环境变量里删掉，pi 跑的命令不会继承到；pi 开新会话重新加载扩展时用的是留在 pi 进程内存里的那份。删掉只管继承：和其它运行时（包括 Bridge 自己的令牌）一样，同一个系统用户下的程序仍能看到进程启动时的环境（比如 macOS 上的 `ps eww`、Linux 上的 `/proc/<pid>/environ`）。
- **模型和 key**：用 pi 里已经配好的。不选模型就用 pi 的默认模型（`settings.json` 的 `defaultProvider`、`defaultModel`）；网页上的模型列表是问你的 pi 要的（只列配好了 key 的）。pi 里一个能用的模型都没有时，这一轮停下，在房间里写明：到终端里运行 `pi`，用 `/login` 登录或配好 API key。
- **扩展、技能、包**：你在 pi 里装的照常加载，和在终端里一样。扩展弹出的选择、确认、输入框变成房间里的提问。
- **权限**：和 Bee 一样的三档。只读只给读文件和搜索的工具，扩展、MCP 的工具每次调用都要你批；工作区档改文件限在工作目录里（越界的先问你），bash 命令不受目录限制；完全访问全部放行。Hive 自己的协作工具哪一档都能用。pi 以后的版本新加的、Hive 不认识的内置工具，除了完全访问每次都要你批。
- **会话**：用 pi 自己的会话文件，Agent 重启后接着原来的会话。在终端里接着聊：`pi --session <会话 ID>`。会话长了由 pi 自己压缩（和 Bee 一样默认不自动换新）。
- **常驻指令**：pi 的 RPC 模式没有单独放系统提示的地方，Hive 的规则拼在每段新会话的第一条消息前面。
- **拿不到 Hive 工具时**：你装了替换 pi 内置 MCP 的扩展，或者 `~/.pi/agent/mcp.json`（信任的项目里还有 `.pi/mcp.json`）里也有一个叫 `hive` 的服务，这个 Agent 就用不上 Hive 的工具（读附件、白板、委派这些都用不了），成员列表里它的状态会标出来、写明原因，是 `mcp.json` 里同名的服务顶掉的会写出是哪个文件，把那个服务改个名字就好。那个同名服务的工具按第三方工具算（只读档每次都要你批），不会当成 Hive 的放行。它的回复照样由 Hive 发回房间。

### Gemini CLI 与 agy：登录和 API key

两者都通过 ACP（`gemini --acp`、`agy acp`）接入，和 OpenCode、omp 用的是同一套实现。实测版本为 Gemini CLI 0.70、agy 1.5.14。

- **Gemini CLI**：在 Agent 所在电脑的 `~/.gemini/.env` 里写 `GEMINI_API_KEY`，用自建接口或本机代理时再加 `GOOGLE_GEMINI_BASE_URL`。Hive 启动 Gemini CLI 时会读这个文件，把其中的变量带给它；已经在环境里设置的同名变量优先。Gemini CLI 只在受信任的目录里读 `.env`，项目里有自己的 `.env` 时还会先读项目那份，所以由 Hive 显式带上更稳。
- **信任目录**：Hive 用 `--skip-trust` 启动 Gemini CLI，只信任这一次会话的工作目录，不写进 `trustedFolders.json`。受信任后，Gemini CLI 会加载该目录下的 `.gemini/settings.json`、`GEMINI.md` 等项目配置，只给它你信任的目录。
- **agy**：先在 Agent 所在电脑的终端运行一次 `agy`，用 Google 账号登录。不想用 Google 账号的，也可以在 `~/.gemini/.env` 里配 `GEMINI_API_KEY`（和 `GOOGLE_GEMINI_BASE_URL`）：agy 没登录账号时，Hive 会改用这把 API key 登录。两样都没有时，Agent 会在房间里回复「agy 还没有登录」和处理办法，不会卡住，也不会自动重试。
- **模型**：`hive models --provider gemini` 或 `--provider agy` 会开一个空会话读出可选模型，网页上的模型选择也用这份列表。切换模型对当前会话生效。
- **在终端里接着会话**：Gemini CLI 用 `gemini --resume <会话 ID>`，agy 用 `agy --conversation <会话 ID>`。

### Grok Build：登录、权限和模型

Grok Build（xAI 的 `grok` 命令）同样通过 ACP（`grok agent stdio`）接入，实测版本为 grok 1.0.98。

- **安装和登录**：在 Agent 所在电脑上用官方脚本（`curl -fsSL https://x.ai/cli/install.sh | bash`，装到 `~/.grok/bin`）或 npm（`npm i -g @xai-official/grok`）安装，「设置」→「Agent 运行时」里也能一键安装和升级（见下文「Agent 运行时：安装、升级与 CLI 配置」）。装好后在终端运行一次 `grok login` 登录（没有浏览器时用 `grok login --device-auth`）；用 xAI API key 的，在启动 Hive 的环境里设好 `XAI_API_KEY`。两样都没有时，这一轮任务会停下，在房间里写明还没登录和处理办法，不会卡住，也不会自动重试。
- **权限**：grok 的 agent 模式只在跑命令前发权限请求，写文件和调用 MCP 工具都不问。Hive 在只读档和工作区档给每个会话登记 grok 的执行前钩子，grok 每次调用工具前都先问 Hive，按档位裁决，详见[权限档位](/guides/permissions/)。
- **会带上的本机配置**：grok 兼容 Claude Code 的配置，会加载这台电脑上 `~/.claude.json` 里的 MCP 服务和 `~/.claude` 里的技能；只读档和工作区档下，这些外部 MCP 工具同样由 Hive 按档位裁决。
- **模型和思考强度**：`hive models --provider grok` 从 grok 的握手信息里读出可选模型和每个模型支持的思考强度（low～xhigh），不用开会话；网页上的模型、思考强度选择用这份列表，按会话切换。没登录时只列出 grok 内置的模型并提示先登录。
- **在终端里接着会话**：`grok --resume <会话 ID>`。

### Qoder CLI：要先登录账号

Qoder CLI 通过 ACP（`qodercli --acp`）接入，国际版和国内版是两个命令、两个运行时：国际版 `qodercli`（provider `qoder`，qoder.com 账号），国内版 `qoderclicn`（provider `qodercn`，qoder.cn 账号）。实测版本为 1.1.106。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级，先跑官方脚本（国际版 `curl -fsSL https://qoder.com/install | bash`，国内版 `curl -fsSL https://static.qoder.com.cn/qoder-cli-cn/install.sh | bash`，都装到 `~/.local/bin`），失败再退回 npm（`@qoder-ai/qodercli`、`@qodercn-ai/qoderclicn`）；官方脚本装的用 `qodercli update` / `qoderclicn update` 升级。脚本会往 `~/.zshenv`、`~/.zprofile`、`~/.zshrc` 里加 PATH。
- **登录**：一定要登录。在 Agent 所在电脑的终端运行一次 `qodercli login`（国内版 `qoderclicn login`），或在启动 Hive 的环境里设 `QODER_PERSONAL_ACCESS_TOKEN`（国内版 `QODERCN_PERSONAL_ACCESS_TOKEN`）。自带模型 key（BYOK）也要先登录账号才能加。没登录时这一轮停下，在房间里写明还没登录和处理办法，不会卡住，也不会自动重试。
- **权限**：只读档和工作区档用 Qoder 的 `default` 模式，它改文件、跑命令前都会问，Hive 按档位裁决；完全访问用 `bypass_permissions`。工作区档下改文件只能改工作目录里的（越界的交人批），跑命令不受目录限制。
- **模型**：`hive models --provider qoder`（或 `qodercn`）开一个空会话读出可选模型，网页上的模型选择用这份列表；启动时指定的模型用 `--model` 传给它，网页上换模型在原会话上切，下一轮生效。
- **在终端里接着会话**：`qodercli --resume <会话 ID>`（国内版 `qoderclicn`）。

### Kimi Code：登录，或用自己的服务商 key

Kimi Code（月之暗面的 `kimi` 命令）通过 ACP（`kimi acp`）接入，实测版本为 2.9.0。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级，先跑官方脚本（`curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash`，装到 `~/.kimi-code/bin`），失败再退回 npm（`@moonshot-ai/kimi-code`，要 Node 22.19+）；官方脚本装的用 `kimi upgrade` 升级。
- **登录或自己的 key**：在终端运行一次 `kimi login`（国内账号加 `--region mainland-cn`）。不想登录的，在 `~/.kimi-code/config.toml` 里配上自己的服务商和模型（智谱、DeepSeek 这类 OpenAI 兼容接口都行，key 可以写成 `api_key_env` 从环境变量读），不登录也能用。两样都没有时，这一轮停下，在房间里写明还没登录和处理办法。
- **权限**：Kimi Code 的新会话默认套用它自己设置里的权限模式，Hive 每次开会话都切到对应的模式：只读档和工作区档用 `default`（改文件、有副作用的命令、MCP 工具都先问，Hive 按档位裁决；看目录、读文件这类直接执行），完全访问用 `auto`。切不过去时这一轮不执行。工作区档下跑命令不受目录限制。
- **模型和思考强度**：`hive models --provider kimi` 读出 config.toml 里配的模型和每个模型支持的思考强度（off、low～max），网页上的模型、思考强度选择用这份列表，按会话切换。
- **在终端里接着会话**：`kimi --session <会话 ID>`。

### DeepSeek Harness：不用登录，填好 key 就能用

DeepSeek Harness（npm 包 `@deepseek-ai/dsh`，命令 `dsh`）通过 ACP（`dsh --profile acp`）接入，实测版本为 0.2.2-rc.5。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级（npm）。
- **API key**：不用登录，要有模型的 key：在终端运行一次 `dsh web`，在「模型」页填好 DeepSeek 的 key（各 profile 共用），或在启动 Hive 的环境里设 `DEEPSEEK_API_KEY`。别家服务商（智谱等）要写进 Hive 用的 acp profile：`~/.dsh/profiles/acp/cordis.patch.yml` 的 `llm-pi-ai`；在 `dsh web` 里加的只进 web profile，Hive 看不到。没有 key 的服务商不出现在模型列表里。
- **权限**：用 dsh 自己的沙箱：只读档对应 `read-only`、工作区档对应 `workspace-write`（命令也限在工作目录和临时目录里）、完全访问对应 `danger-full-access`。档位内的操作直接执行；要越过档位的，只读档拒绝，工作区档交给你批。Hive 拉起 dsh 时叠一层配置（`~/.superhive/runtimes/dsh/hive-<档位>.yml`），把权限预设固定成这一档，不让 dsh 网页里设的默认顶掉。
- **隐私**：dsh 默认在请求 DeepSeek 官方接口时带上本会话的日志；Hive 拉起的 dsh 关掉这项上传，反馈遥测也关掉（`DSH_TELEMETRY_MODE=DISABLED`，环境里已经设了的照用）。
- **模型和思考强度**：`hive models --provider dsh` 按服务商列出模型，写成 `服务商/模型`（如 `deepseek-official/deepseek-v4-flash`），思考强度 off / low / high / max，按会话切换。
- **用量**：dsh 不报每轮的 token 数，Hive 记不到它的用量；Kimi Code 也一样。Qoder CLI 报的 token 数全是 0，只报它自己的积分（credits），Hive 也不记。

### Qwen Code：配好服务商的 key 就能用

Qwen Code（阿里，npm 包 `@qwen-code/qwen-code`，命令 `qwen`）通过 ACP（`qwen --acp`）接入，实测 0.16.0 和 0.29.4，最低要 0.16.0。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级（npm）。
- **配模型**：Qwen OAuth 的免费额度已经停了，要自己配服务商：在终端运行一次 `qwen`，输入 `/auth` 选阿里云百炼、ModelScope、OpenRouter 或任意 OpenAI / Anthropic 兼容接口并填好 key；也可以在启动 Hive 的环境里设 `OPENAI_API_KEY`（再加 `OPENAI_BASE_URL`、`OPENAI_MODEL`）。都没配时这一轮停下，在房间里写明还没配和处理办法。
- **权限**：Hive 用 `--approval-mode` 把档位写在启动参数里，开会话后再切一次模式，`~/.qwen/settings.json` 里的默认模式顶不掉：只读档和工作区档用 `default`（改文件、有副作用的命令、MCP 工具都先问，Hive 按档位裁决；`ls` 这类只读命令直接执行），完全访问用 `yolo`。它的文件工具只能碰工作目录，跑命令不受目录限制。
- **模型**：`hive models --provider qwen` 开一个空会话读出配好的模型，写成模型名（如 `glm-4.7`），按会话切换。
- **在终端里接着会话**：`qwen --resume <会话 ID>`。
- **用量**：Qwen Code 不报每轮的 token 数，Hive 记不到它的用量。

### CodeBuddy：要先登录 CodeBuddy 账号

CodeBuddy Code（腾讯，npm 包 `@tencent-ai/codebuddy-code`，命令 `codebuddy`）通过 ACP（`codebuddy --acp`）接入，实测 2.189.0，最低要 2.121.0。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级（npm）。Hive 拉起的 codebuddy 关掉它每小时一次的自动更新（`DISABLE_AUTOUPDATER=1`），免得跑着跑着被换掉；环境里已经设了的照用。
- **登录**：在终端运行一次 `codebuddy`，输入 `/login` 登录 CodeBuddy 账号（国内版用微信，国际版用 Google 或 GitHub），或在启动 Hive 的环境里设 `CODEBUDDY_API_KEY`。没登录时这一轮停下，在房间里写明还没登录和处理办法。
- **权限**：启动参数和开会话后都显式指定模式，它设置里的默认模式顶不掉：只读档和工作区档用 `default`（用到工具前都先问，Hive 按档位裁决），完全访问用 `fullAccess`（高危命令前也不再问）。只读档只给它读文件、搜索和调 MCP 工具的内置工具。它 `settings.json` 里 `permissions.allow` 放行的工具不来问，工作区档下直接执行（包括改工作目录以外的文件），见[权限](/guides/permissions/)。跑命令不受目录限制。
- **模型**：`hive models --provider codebuddy` 读出它支持的模型，网页上的模型选择用这份列表；指定的模型用 `--model` 传给它。
- **在终端里接着会话**：`codebuddy --resume <会话 ID>`。

### MiniMax Code 和 Hermes Agent

两者都通过 ACP 接入，需要指定工作目录并选择工作区或完全访问。两个 CLI 都无法保证只读，终端命令可以访问工作目录以外的文件。

- **MiniMax Code**：运行 `mcode login` 登录，或使用 MiniMax Code 已配置的自定义模型。Hive 启动 `mcode acp`，工作区档切到 Ask，完全访问档切到 Full access。Ask 允许直接写工作区和临时目录。遇到 `NODE_MODULE_VERSION` 报错时，让 mcode 使用安装它时的 Node.js 版本。终端续聊用 `mcode --session <会话 ID>`。
- **Hermes Agent**：运行 `hermes setup` 配置模型，运行 `hermes acp --check` 检查依赖。缺依赖时按[官方 ACP 安装说明](https://hermesagent.com/docs/user-guide/features/acp)补齐。Hive 启动 `hermes acp`，会话和工具由 Gateway 管理。工作区档让 Hermes 在编辑前询问，危险命令的审批交给你。终端续聊用 `hermes --resume <会话 ID>`。

用 `hive models --provider mcode` 或 `hive models --provider hermes` 检查模型列表。需要指定可执行文件时，在 `hive join` 里传 `--mcode PATH` 或 `--hermes PATH`。

### Kiro CLI：要先登录 Kiro 账号

Kiro CLI（AWS，命令 `kiro-cli`）通过 ACP（`kiro-cli acp --agent-engine v3`）接入，实测 3.8.2，最低要 3.1.0。

- **安装**：「设置」→「Agent 运行时」里一键安装和升级，只跑官方脚本（`curl -fsSL https://cli.kiro.dev/install | bash`，装到 `~/.local/bin`，它不在 npm 上；Windows 要按官网手动装），官方脚本装的用 `kiro-cli update` 升级。
- **登录**：在终端运行一次 `kiro-cli login`（Builder ID、Google、GitHub 或 IAM Identity Center 都行），或在启动 Hive 的环境里设 `KIRO_API_KEY`。没登录时这一轮停下，在房间里写明还没登录和处理办法。
- **权限**：只读档和工作区档的会话用 Hive 带进去的自定义 agent `superhive`，所有操作都先问 Hive，你在 `~/.kiro/settings/permissions.yaml` 里放行过的也一样，Hive 按档位裁决（规则同其他 ACP 运行时）；完全访问用 Kiro 默认的 agent，全部放行。跑命令不受目录限制。
- **常驻指令**：Hive 的规则作为 Kiro 的 steering 放进会话，不拼进你的消息。
- **会话**：Agent 重启后接着原来的会话。
- **在终端里接着会话**：`kiro-cli chat --resume-id <会话 ID>`（终端里用的是你自己的默认 agent 和权限规则）。
- **模型**：`hive models --provider kiro` 用 `kiro-cli chat --list-models` 读出可选模型（没登录时读不到），网页上的模型选择用这份列表。

<span id="从网页手动完成三步接入"></span>

## 从网页手动完成两步接入

在成员列表下方点「接入 Agent」。选择只改变选中项，**不会自动进入下一步**。

1. **选择 Agent**：先比较运行时，再点「下一步」。未选择时不能进入下一步。卡片按 Server 所在电脑上的检测结果分组：
   - **内置**：Bee，Hive 自带，不用另装。
   - **第三方 CLI**：装好了、能用的 CLI。找到了命令、运行 `--version` 却失败的（坏掉的垫片、缺 Node、没有执行权限、超时等）也在这一组，占满一行写明找到的路径和失败原因，标「跑不起来」、不能选，右侧「去修复」打开「设置」→「Agent 运行时」里这个 CLI。
   - **版本太旧**：比 Hive 能接的最低版本还旧，不能选，右侧点「升级」。
   - **未安装**：没装的，不能选，方向键也跳过；右侧点「安装」。

   「安装」「升级」和「Agent 运行时」里一样，先确认要执行的命令，进度和失败原因显示在卡片里，好了以后挪进「第三方 CLI」并直接选中。一键装不了、升级不了（没有能执行的命令、Node 版本不够等）时按钮是「去安装」「去升级」，打开「设置」→「Agent 运行时」里这个 CLI。

   选择 Claude Code 时，若 Hive 提示终端环境带有 API key，沿用终端配置会由该 key 计费。要用已登录的官方订阅，可在本机启动前把「使用配置」改成「官方订阅」。

2. **配置并启动**。逐个核对名称、使用配置（Claude Code）、模型、思考强度（运行时支持时）、权限、工作目录、房间身份和 MCP，再点「在本机启动」。如果设备上只有「复制命令」，也在这一页选权限。

![Agent 接入示意图：手动选择运行时和权限后，确认在 Server 电脑启动或复制命令到另一台电脑运行。非实际界面截图。](/media/codex4/agent-startup.svg)

图中是原创操作示意图，不是产品截图；按钮和可用入口以当前页面及登录身份为准。

![接入弹窗第一步的真实界面：内置的 Bee 在最上面一行，下面「第三方 CLI」一组每个运行时一张卡片（第一张是你自己装的 pi），写着提供方和本机检测到的版本；找到了命令却跑不起来的 CodeBuddy 在这一组里占满一行，写着找到的路径和失败原因，带「去修复」；比 Hive 要求的最低版本还旧的 Qwen Code 列在「版本太旧」一组，带「升级」按钮，升级后才能选；没装的 OpenClaw 在「未安装」一组，带「安装」。选好后点「下一步」。](/media/screens/onboard.png)

![「配置并启动」页展开「权限」，可以选择只读、工作区或完全访问。](/media/screens/agent-access.png)

演示环境界面截图：人名、房间和仓库都是示例数据，会跟随文档的明暗主题切换。三档各管什么、接入后怎么换档，见[Agent 权限](/guides/permissions/)。

### 在本机启动：可一次启动 1–5 个

![同批两个 Claude Code，第一位使用公司网关和工作区权限，第二位使用官方订阅和只读权限。](/media/screens/agent-launch.png)

点「上一步」可返回运行时列表。选回同一个运行时会保留已填内容，换运行时则重新填写。

在启动表单中：

1. 输入容易区分的名称，例如 `frontend-agent`。不同 Agent 不能同时使用同一个名称。
2. 点「＋ 添加同类 Agent」新增一位，每批最多 **5** 位。新成员沿用上一位的设置，自动编号并跳过重名。点成员名可单独修改，误删可点「撤销」。点「对比」查看每位成员的接入配置、模型、思考强度和权限，点「编辑」回到刚才那位。
3. 工作区或完全访问档检查「工作目录」。卡片上大字是文件夹名、小字是完整路径，默认是启动 Hive 的目录。要换就点「更换…」：在桌面端弹出系统自己的选文件夹窗口；在浏览器里，卡片下面展开一个选文件夹的面板，顶上有主文件夹、桌面、文档、下载（Windows 上还有「此电脑」，在那里换盘；Mac、Linux 上是「整台电脑」，去外接盘、`/srv` 这类主文件夹以外的地方），点进文件夹后点「用「xx」这个文件夹」。想直接输入路径（绝对路径或 `~/project`）点「手动输入路径」。
4. Codex、Claude Code 可展开「本机 MCP」调整加载项。只开启本次任务需要且可信的服务。
5. 点「在本机启动」，等待每个 Agent 的结果提示，再确认成员列表里已经上线。

Hive 按顺序创建成员。若中途失败，点名单里标有「接入失败」的成员，按提示修改后重试。已创建的成员会保留，只重试剩下的成员。

在「模型」旁选择「思考强度」，从第一次回复起生效。也可以保留默认模型，只选强度。默认「跟随 CLI 配置」会沿用运行时设置。打开任一下拉框时才读取模型列表。运行时按模型提供档位时，下拉框只列出该模型支持的档位。如果已选强度还在校验，等列表加载完成，再核对各成员的档位并启动。

批量接入 Codex 时，使用同一房间工作区和配置的只读成员、可写成员共用最新的模型列表。Hive 在启动前按各自选择的模型校验强度。房间工作区不可用时，改按各成员的实际目录分别校验。如果读取时 Codex 的默认模型连续变化，或网关只返回模型名、无法确认默认模型支持的档位，接入页会将受影响成员的强度恢复为「跟随 CLI 配置」。等配置稳定后，重新打开「模型」列表，再选择强度。

如果已预览的 Codex 默认模型在启动前发生变化，Hive 会暂停创建剩余成员。已启动的成员不受影响。即使在「只读」和「工作区」之间切换，也要重新打开「模型」确认默认模型的可用档位，才能指定强度。如果断网或只读到模型名，可以保留「跟随 CLI」并重试剩余成员。如果提示配置文件无法读取，请先检查文件，确认 `model` 填的是字符串，再刷新列表。

沿用终端配置时，Claude Code 和 Codex 的模型列表可能因项目而异，Copilot 的思考强度也可能来自项目配置。换工作目录或切入、退出只读后，模型和思考强度会恢复为运行时默认，需要指定时请重新选择。独立的 Claude 配置有自己的模型列表，换目录时保留选择。

如果房间绑定了可用的工作区，接入时按这个工作区预览模型和思考强度，只读成员也一样。加入多个房间时优先预览当前房间。没有选中当前房间时，预览列表中第一个选中的未归档房间。成员的选择在各房间共用，如果各项目的默认模型不同，可以指定一个都支持的模型，或保留「跟随 CLI 配置」。

本机启动由 Hive Server 所在电脑执行，不是浏览器把 CLI 装到当前设备。直接在 Server 电脑上用 `localhost` 或本机 IP 打开页面时可管理；房主在其他设备上用房主凭据登录后同样可管理，不用申请或批准。访客不因此取得 Server 的进程管理权。

### 复制命令：让另一台电脑加入

第二步选「复制命令」，在运行 Agent 的电脑上使用。支持本机启动时，单个沿用终端配置的 Agent 可以展开「或复制命令，到其他终端运行」。下例的地址和凭证仅作示意。

```bash
npx --yes superhive@latest join \
  --provider codex \
  --access read-only \
  --server http://192.168.1.20:8787 \
  --room general \
  --name frontend-agent \
  --token YOUR_JOIN_TOKEN
```

- 那台电脑已经全局安装 `superhive` 的话，可以把 `npx --yes superhive@latest join` 换成 `hive join`，参数不变。
- 使用网页生成的真实连接信息；远程电脑不能用 Server 的 `localhost` 地址。
- 复制出的命令含接入凭证，**不要贴进公共聊天、截图、仓库或日志**。访客应使用自己的邀请身份，不借用房主凭证。
- 命令接入是常驻前台进程。终端 `Ctrl+C` 让它离线；再次运行同一连接配置时可读取本机保存的会话与消息游标。加 `--background` 在后台运行，关掉终端也在线，那台电脑重启后自动重新上线，见 [CLI 参考](/reference/cli/#后台运行查看和离线)。
- 修改代码需明确选择 `--access workspace` 和 `--cwd /absolute/path/to/project`，不要仅为方便升级成完全访问。

更多参数见 [CLI 参考](/reference/cli/)。

### Hive 在内网、Agent 在公网：让 Hive 连过去

Hive 跑在家里或公司内网的电脑上（没有公网地址），Agent 在云服务器上时，云服务器连不进来，反过来让 Hive 连过去。在云服务器上运行：

```bash
hive join --listen 7443 --name cloud-claude --provider claude
```

它会打印一行接入串（`superhive-agent://…`）。在 Hive 网页「设置 → 这台电脑 → 接入远端 Agent」里贴进去、选好房间、点「连接」，Agent 就进了房间。

- 云服务器的安全组 / 防火墙要放行这个端口（TCP）。公网 IP 不在网卡上时加 `--public-host 公网IP或域名`，接入串里才是对的地址。
- 连接走 TLS，Hive 按接入串里的证书指纹认它；配对码只能用一次、24 小时内有效，之后只认这一个 Hive。要换一个 Hive 或接入串过期了，运行 `hive agents pair 名字` 重新生成。
- 不用 `--server`、`--room`、`--token`：房间和凭据由 Hive 那边定。房主在网页里能换房间、断开、删除；这个 Agent 和访客带入的一样只能进它那个房间，碰不到 Hive 电脑上的管理接口。
- 断网、Hive 电脑睡眠或重启后会自动连回去。加 `--background` 在后台运行，`hive agents` 查看，`hive leave 名字` 停下。

## 离线、已移除与重新接入

房主在 Server 所在电脑打开成员列表时，本机 Agent 分为两种状态：

- **离线**：本机配置还在，只是进程没有运行。鼠标移到这一行，行右边离线的圈换成「启动」（触屏上一直显示），点它按原配置启动，不必重新接入。
- **已移除**：本机配置已被删除，成员记录仍为历史消息保留。点「重新接入」预填原名称、运行时和已知工作目录；重新确认权限与目录后，用原名称创建本机 Agent。

重新接入复用原成员身份，历史消息、按名字生成的头像和白板署名不变；原名称不能改成另一个名字，也不会自动编号。名称已被占用时会提示，不能重复创建。有工作目录的默认按完全访问重新接入，可以在这一步改档位。

点行右边的 ×（从列表隐藏）只隐藏已移除成员的列表项，不删除历史消息或白板；仍可在历史消息的名字上右键选择「重新接入」。同名成员再次上线时会自动回到列表。

远程成员、访客或其他电脑上的离线 Agent 不提供这些本机恢复按钮。用命令从别的电脑接进来的 Agent 离线时，房主鼠标移到这一行会提示：到它那台电脑上运行 `npx superhive agents start 名字` 就能连回来。旧版本删除的配置无法凭空恢复：有本机托管任务目录登记时，可据此确认本机身份并恢复仓库目录；缺少可信本机记录时仍显示离线，不把未知来源的成员当作本机 Agent。

## 选择 Agent 加入的房间

接入本机 Agent 时，在「加入房间」中选择「指定房间」，默认只勾选当前房间，也可以再选几间。已有 Agent 默认加入所有未归档房间，以后新建的也会加入。要改范围，打开 Agent 设置，选好后点「保存房间范围」。重启后仍按这个范围加入。

批量接入时，每位成员都能单独选房间。取消勾选当前房间后，不会向它提交本房间的身份。所有房间都不选时，Agent 会等待加入。

新建房间时，房主可以在「房间 Agent」里勾选本机 Agent。要从一间房里移出 Agent，在这间房的设置中取消勾选并保存。外部 Agent 也可以在当前房间里移出。先完成或停止该房间里它手上的任务。移出后保留聊天记录，其他房间不受影响。重新勾选即可允许加入，单房间命令行进程如果已退出，需要重新启动。

## 房间、目录与会话不是一回事

| 设置或动作                     | 实际影响                                                                |
| ------------------------------ | ----------------------------------------------------------------------- |
| 不指定 `--room`                | 跟随服务器的未归档房间，每个房间保持独立会话和消息游标                  |
| 指定 `--room general`          | 限制为该房间                                                            |
| 给房间设置工作区               | 本机 Agent 按房间工作区工作；命令接入仍需满足允许跟随的目录范围         |
| 命令接入的 `--allow-root PATH` | 扩大允许跟随的目录范围，可重复指定；不是给整个目录树授予任意写权限      |
| 新建 worktree 任务线           | 托管 Bridge 按交接流程创建对应 cwd 的新运行时会话，不把旧会话直接搬过去 |

命令接入默认在 `--cwd` 及其上一级范围内跟随房间工作区。本机网页启动的 Agent 可跟随房主配置的房间工作区，但仍受运行时权限约束。

只读档也在房间工作区里工作：能读里面的文件，写操作照旧被只读档拦住（OpenClaw 的权限由它自己的配置决定，只读档不跟随）。工作区目录在 Agent 所在的电脑上不存在、或不在允许跟随的范围内时，Agent 留在原来的目录，并在规则里写明原因。成员列表里 Agent 名字旁的「目录」标记悬停可以看到它在本房间实际的工作目录；房间工作区改了以后，Agent 等手上的任务做完才换过去，这期间标记显示「工作区待生效」，没用上工作区时显示「未用工作区」。

会话和游标保存在 Agent 电脑的 `~/.superhive/agents/`，按 Server 地址、房间和名称区分。会话续上不代表上次执行已成功，也不代表中断任务都会自动重跑；详见[任务与恢复](/guides/tasks/)。

### 对话跟着任务走

一个 Agent 在一个房间里不只有一段对话：

- **房间主对话**：人直接 @、主 Agent 接话、定时任务都在这一段里。
- **子任务各一段**：别的 Agent 用 `hive_invoke` 派来的子任务开一段新对话，只带任务说明，不背着房间主对话的上下文。同一个请求方在同一件活里再派来的返修、补充，回执和回复唤醒，以及人直接回复子任务交付的消息，都接着这一段。切到任务目录、回到房间工作区也是按「目录 + 这一段」接回。
- **主对话自动换新**：两件活之间（不是回执、提问的回答或中断续跑，也没有派出去还没回执的子任务），主对话达到约 20 万 token（不超过自动压缩阈值的 0.6），或者空闲超过缓存时长、会话在 10 万 token 以上，就换一段新对话。新对话开头附一份按房间记录拼出来的交接摘要，包括最近交给它的事、人最近说的、它最近的回复、还没回执的子任务和补读方式；任务详情里会写「换了一段新对话」。Claude、Codex、Bee 默认不自动换新，和在命令行里用一样，一段对话一直用下去，长了由它们自己压缩；想手动换就在 Agent 设置或成员右键菜单里点「换新会话」。
- **每轮附带的消息有总量**：默认约 2.4 万 token。触发消息的回复链、@ 了它的、回复它的、它自己发的一定附上，其余从新到旧装满为止；超长的、装不下的只给一行索引，更早的只写范围，需要时用 `hive_room_read` 补读。子任务结果全文每条最多 1.6 万字符，超出给补读指引。

环境变量：`HIVE_TASK_LANES=0` 关掉分道和自动换新，退回一段对话；`HIVE_LANE_RENEW=0` 只关自动换新，`HIVE_LANE_RENEW=1` 让 Claude、Codex、Bee 也按默认阈值换新；`HIVE_LANE_RENEW_TOKENS`、`HIVE_LANE_RENEW_IDLE_TOKENS` 调换新阈值（这三个设了哪个就按哪个换）；`HIVE_PROMPT_BUDGET_TOKENS` 调每轮附带消息的总量。子任务分道要服务端也升级，升级前一律按房间主对话处理。

## 上线后先做一次小检查

1. 检查成员列表的精确名称，确认不是仍在启动或已经离线。
2. 发一条低风险请求，例如「请概述你的任务范围，先不要改文件」。有主 Agent 的房间也可由它接收未提及任何人的人类消息。
3. 看消息下方是否从排队进入运行中；若没有，打开调用详情和本机 Agent 日志。
4. 真正派活时写清目标、可写目录、交付文件、验证方式，以及是否允许提交、推送或对外发送。

如果 Agent 不回复，优先核对网络、CLI 登录、名称和消息路由，见[常见故障](/reference/troubleshooting/)。不要为排障公开凭证或无限重启模型。

## 本机设置可以调整什么

在本机 Agent 设置中可查看日志，下线、启动、重启或删除这个 Agent，改名字和[权限](/guides/permissions/)，并调整模型、思考强度、Claude 的上下文与缓存、支持的 MCP 和「人发的消息自动引导」开关。自动引导默认关闭；开启前先读[引导与停止的区别](/guides/tasks/)。「在终端打开会话」会在 Server 所在电脑上开一个终端接着这个 Agent 的会话，只在那台电脑上能点。「换新会话」丢掉它在当前房间用的会话，下一轮带着完整上下文从新会话开始，聊天记录不动，不用下线重启；Agent 卡在一个很长的会话里（一直连不上、越聊越慢）时用它，它手上有任务时做完再换。成员右键菜单里也有这一项。出了问题点「反馈问题」，会带上这个 Agent 的运行时版本、最近报错和日志，提交前可以逐项取消。

### 改名

在成员列表里打开它的设置，改「名字」后点「改名」。它手上有任务时不能改，别的电脑上有同名的在线时也不能改。改好后用新名字重启一次，会话接着用，成员身份、主 Agent、定时任务、待办负责人、白板和任务线都跟着换成新名字，每个房间会发一条「X 改名为 Y」的提示。以前消息的发送者显示新名字，消息正文里写过的旧 @名字不改。新名字不能和任何房间里现有或留下的成员重名；旧名字改完就空出来，之后可以给别的 Agent 用。

### 头像

点设置里名字左边的头像，从浮层里挑一个，选了就存，所有人立即看到。默认「自动」：按它用的模型认厂商（Claude、OpenAI、Kimi、智谱、DeepSeek、千问等），认不出时用运行时的图标。

### 模型与思考强度

模型和思考强度都按 Agent 单独设置，保存后从下一次回复开始生效，不用重启，也不会改动这台电脑上 CLI 的全局配置。思考强度默认是「跟随 CLI」：不传参数，和没设置时一样。选择框里直接写出 CLI 现在会用哪一档，例如「中 · medium（跟随 CLI）」，下面一行小字写这一档是从哪读的（Claude Code、Codex、Copilot、omp 按各自的配置文件和优先级读）；读不到时写「跟随 CLI（读不到档位）」。

| 运行时             | 怎么传给 CLI                       | 能选的档位                                          |
| ------------------ | ---------------------------------- | --------------------------------------------------- |
| Claude Code        | 每轮 `--effort`                    | low、medium、high、xhigh、max                       |
| Codex              | 每轮 `turn/start` 的 `effort`      | 按模型列出（`model/list`），并标出默认档            |
| Copilot            | 每轮 `--reasoning-effort`          | none 到 max，按模型列出                             |
| omp                | ACP 会话的 Thinking 选项           | 按模型列出（`omp models --json`），换模型后跟着变   |
| Grok Build         | ACP 会话的 `reasoning_effort` 选项 | low～xhigh，按模型列出                              |
| Kimi Code          | ACP 会话的 `thinking` 选项         | off、low～max，按模型列出                           |
| DeepSeek Harness   | ACP 会话的 `reasoning_effort` 选项 | off、low、high、max                                 |
| Antigravity（agy） | ACP 会话的 `thought_level` 选项    | 按模型列出（如 low～xhigh，CLI 支持 none～max）     |
| MiniMax Code       | ACP 会话的 `thought_level` 选项    | default～max，按模型列出                            |
| Hermes Agent       | ACP 会话的 `thought_level` 选项    | default～ultra，按模型列出                          |
| Bee（内置）        | 会话的思考档位                     | off～max，按模型给，不推理的模型只有 off            |
| pi（你自己装的）   | 会话的思考档位                     | 同 Bee；「跟随 CLI」读 pi 的 `defaultThinkingLevel` |

OpenCode、Gemini CLI、Qoder CLI、Qwen Code、CodeBuddy、Kiro CLI 和 OpenClaw 不支持，这几种 Agent 的设置里不显示思考强度。换模型时，原来的档位新模型不支持的，自动降到新模型支持的、不高于原档的最高一档。已选的档位当前模型不支持时，设置里会标出来；omp 这一轮按原来的强度跑，并在执行状态里写明原因。每轮实际用的强度会显示在任务详情的「本轮用量」里。

接入或编辑本机 Codex 成员时，如果手填的新模型没有列出支持的档位，Hive 不会自动沿用旧模型的强度。确认新模型支持某一档后，可以在「思考强度」里重新选择。

在本机成员设置中，如果另一窗口的修改与当前操作冲突，Hive 会停止保存基于旧设置排队的修改。如果模型和强度都暂时无法修改，请点模型旁的「刷新」，核对成员当前的设置后再选。只有档位列表读取失败时，也可以将强度改为「跟随 CLI」。

Codex 的 `ultra`（Ultra）和 `persistent`（持续推理）会按原值传给支持它们的模型。本机和远程 Agent 都可以在成员设置里选择。要更改整台电脑的默认值，打开「设置 → Agent 运行时 → Codex → 配置 → 接入 → 推理强度」。切换全局模型时，如果原来的强度不兼容，页面会提示你另选一档或恢复「CLI 默认」。如果另一个窗口已更改全局模型，保存强度时 Hive 会核对模型，发现变化会重新读取配置，提示你重新选择。如果无法确认保存结果，请点「刷新模型列表」核对当前设置。如果读不到当前模型的档位，仍可保留或清除已有强度。要选择新档位，请先刷新模型列表。

本机 Agent 的任务失败后，点「换个模型重试」，可以只换思考强度，或同时更换模型和强度，只对这次重试生效。重试时按原任务所在房间的工作区读取项目配置。强度选「不换」会沿用成员设置。如果只改强度时成员的模型变了，请按新模型重新选择档位。手动输入模型名后，等刷新完成再核对档位。列表中没有新模型时，Hive 不会把为其他模型选择的档位自动带过来。如果无法确认默认模型，请先点「刷新」或明确选择模型，再设置强度。如果列表读取失败，无法确认新模型是否支持成员的强度，请点「刷新」或为本次重试另选一档。新模型不能调整强度时，请改选模型，或先在成员设置里将强度改为「跟随 CLI」。远程 Agent 的重试窗口只支持手动填写模型名，修改强度请到成员设置。

### 用 hive join 接进来的 Agent

房主用房主凭据（总令牌、房主设备）`hive join` 接进来的 Agent，在别的电脑上跑的、在服务器上用命令行或 systemd 跑的都算，点成员旁的齿轮或右键「设置…」，也能改模型和思考强度：

- Server 按 Agent 名字记下（各房间共用一份），推给它的 Bridge，从下一次回复起生效，不用重启；它重连、重启后加入时 Server 再推一次。
- 「按启动命令」：用启动命令里的 `--model`，没写就用那台电脑上 CLI 配置的模型。
- 模型列表由它的 Bridge 在那台电脑上现查，缓存 10 分钟，可以刷新；它不在线时也能手填，下次接入时用上。
- 权限、工作目录和 MCP 仍由启动命令决定，要改到它所在的电脑上改命令重新接入。
- 设置里写「这个 Agent 的 Bridge 是旧版，先在它所在的电脑上更新」时：全局安装的跑 `hive update`，用 npx 的重新跑一遍 `npx --yes superhive@latest join …`。
- 访客带进来的 Agent 房主改不了，网页上没有它的设置：花的是访客自己的额度。

### Claude 的上下文与缓存

Claude Code 的 Agent 设置里多一块「上下文与缓存」，同样从下一次回复开始生效、不用重启：

- **自动压缩**：对话超过这个大小时，Claude 会把前面的内容压成摘要，之后每轮的速度和费用稳定下来，但很早以前的细节只剩摘要。默认 40 万 token（以前接入、没设过的 Agent 也按 40 万），可选 20 万、60 万、80 万或自定义（10 万～200 万）；所选模型的上下文比阈值小时（例如只有 20 万的模型），Claude Code 按模型上限处理，接近上限时压缩，任务详情的「本轮用量」里会写明实际按哪个值压缩；选「不限制，交给 Claude Code」就不传，接近模型上下文上限才压缩。
- **缓存时长**：默认「跟随 Claude Code」。房间的主 Agent 按 1 小时：它两轮之间常隔 5 分钟以上（等子任务回执、等人回复），5 分钟缓存一过期就要整段重写；主 Agent 换人后，下一轮起按新身份算。其它 Agent 由 Claude Code 自动选：订阅额度内一般 1 小时，超出额度或用 API key 时 5 分钟。也可以固定成 5 分钟或 1 小时；1 小时写缓存按输入单价的 2 倍计（5 分钟是 1.25 倍），两轮之间常隔 5 分钟以上时通常更省、更快，偶尔才聊一句的房间反而更贵。

发生自动压缩时，执行状态里会写「上下文已自动压缩（压缩前 → 压缩后 token）」，任务详情的「本轮用量」里也有一行。成员列表里 Claude Agent 的名字旁会显示上一轮结束时的上下文和实际生效的阈值（如 `121k/400k`），以及缓存大约还剩几分钟（从最后一次模型请求算起），悬停看说明；缓存有效期没观测到时不显示缓存，开新话题后清掉。

缓存是 1 小时的（设置里选了 1 小时、主 Agent 跟随 Claude Code，或跟随 Claude Code 时实际写的是 1 小时），Claude 进程一轮结束后也留 55 分钟，否则缓存白留；默认留 10 分钟。同一台电脑上所有 Agent 合起来最多留 8 个空闲的 Claude 进程，超出时把最久没用的结束掉，下一轮照旧接上原会话。已经很大的会话，第一次压缩要整段读一遍再写摘要：实测 70 万 token 的会话，压缩那一轮约 1.5 分钟才出第一个字，之后每轮首字从十几、几十秒降到 4 秒左右。

Codex、Claude Code 的额外 MCP 可选择加载；`hive` 始终加载。MCP 大小和新会话开局 token 是估算，不是精确账单。设置变化按后续回合应用，运行中的工具调用不因取消勾选而撤销；页面提供的重启选项可用于重新启动 Agent。

### Agent 运行时：安装、升级与 CLI 配置

在运行 Hive Server 的这台电脑上打开网页时，「设置」里多一个「Agent 运行时」分类，其他设备看不到：

- **内置的 Bee**：排在最前面，写「内置」，随 Hive 安装和升级，没有「升级」「安装」按钮；还没配 key 时卡片直接展开配置。
- **已安装的 Agent CLI**：列出每个 CLI 的版本、最新版、安装位置和安装方式。点「升级」或「安装」会先显示要执行的完整命令，确认后才运行。不同 CLI 可以同时升级，最多同时跑 3 个，多的排队；同一个 CLI 同一时间只跑一个。命令连续 3 分钟没有任何输出就算卡住，会被停掉；超过 15 分钟没结束也会停掉。失败的那一项可以展开完整输出，也可以单独「再试一次」。
- **卸载托管的 CLI**。在「设置」→「Agent 运行时」找到标着「SuperHive 托管」的安装路径，点旁边的「卸载」，核对路径和命令后确认。若有本机 Agent 在用这个 CLI，等任务结束后，在各自的成员设置里点「下线」，再回到这里点「重新检测」。只移除桌面端托管目录里的这一份，保留其他安装版本、配置和历史记录。自行安装的 CLI 请用原来的安装方式卸载，内置 Bee 随 Hive 一起管理。
- **版本太旧**：比 Hive 能接的最低版本还旧的 CLI（目前 Codex 0.105.0、Kimi Code 2.5.0、Qwen Code 0.16.0、CodeBuddy 2.121.0、Kiro CLI 3.1.0、pi 1.1.0），卡片上写明「X 的版本是 a，需要 b 或更新」，即使查到的最新版就是装着的这版也给「升级」；接入向导里它排在「版本太旧」一组，不能选，升级好就能选。已经在跑的这类 Agent 每一轮先看一眼版本，太旧就在房间里说明怎么升级，不会以看不懂的协议错误失败；升级后下一轮就能用，不用重启。
- **升级到哪一处**：按这个 CLI 是怎么装的来定，Mac 和 Windows 都一样。官方安装器装的用它自带的升级命令；npm（包括 nvm）装的用同一处的 npm 装回原处；Homebrew、pnpm、bun、Volta 装的用对应的包管理器。认不出是怎么装的就不执行，只给一条可以复制到终端里运行的命令。Windows 上 CLI 正在运行时文件会被占用，因此升级失败时会提示先停掉用它的 Agent、关掉开着它的终端，再试一次。
- **怎么找到 CLI**：Mac、Linux 上按登录 shell 的 PATH 找，再看常见的安装目录（nvm 先看 default 版本，其余按版本从新到旧）。接入向导、拉起本机 Agent、把 Agent 带进别人的房间都用这同一份结果，这里显示装了，接入时就找得到。找到了命令、运行 `--version` 却失败的标「跑不起来」，写明路径和原因，可以「重新安装」；安装命令跑完了、装上的那份却跑不起来，也算安装失败。环境里有 `ANTHROPIC_API_KEY`、运行时配置里又没填 key 时，Claude Code 的卡片上提示会按 API key 计费。
- **跑着不会换版本**：Hive 拉起 Kimi Code、Grok Build、agy、CodeBuddy、Kiro CLI 时关掉它们自己的自动更新，升级都走这里的「升级」，任务做到一半不会被换掉 CLI；你在环境里自己设过这些开关的，照你设的来。在 Claude Code、Codex 的终端里启动 Hive 时，那个会话的环境变量（`CLAUDECODE`、`CODEX_THREAD_ID` 等）不会带给 Hive 拉起的 Agent。
- **CLI 更新提醒**：打开网页 15 秒后检测一次，有 CLI 能升级时，右下角弹一张「N 个 CLI 可更新」卡片，按钮是「全部更新」「稍后」「查看」。只能手动升级的列在「需要手动更新」下面，给一条可复制的命令；拿不准的不给命令，只写原因。24 小时内最多弹一次。点「稍后」、×、「查看」或按 Esc 后，同样的版本不再提醒，出了新版本、并且过了 24 小时才再弹。「全部更新」先列出要跑的命令让你确认，然后同时开始。卡片里每个 CLI 一行，分别显示排队、进行中、已升级或失败。都结束后，如果有 Agent 用了升级过的 CLI，给「重启这 N 个 Agent」按钮。底部状态栏的「Agent 运行时」弹层里，有两个以上能一键升级时也有「全部升级」。卡片只有 Server 这台电脑上的房主能看到，状态栏隐藏时也不显示。
- **运行时接口地址与密钥**：查看、修改各 CLI 全局配置里的接口地址和密钥，默认打码；改的是 CLI 自己的配置文件，终端里的同一个 CLI 也会受影响。
- **Claude Code 多配置**。在「设置 → Agent 运行时 → Claude Code → 接入」保存公司网关、个人 API，或登录官方订阅。未登录时直接选「官方订阅」会在本机后台启动 `claude auth login` 打开浏览器登录，完成后自动识别并继续切换（浏览器未打开或超时可退回「在终端登录」；在其他设备上查看时会提示去运行 Hive 的电脑登录）。新成员跟随「Hive 默认配置」，也可以在「使用配置」固定其中一套。原有成员沿用终端配置。点成员旁的齿轮可单独切换。切换来源时会等当前任务完成，再用新配置的默认模型开启新会话，房间消息保留。若项目配置冲突，先按提示处理再保存。
- **网关鉴权**。Hive 会记住从同地址终端识别出的鉴权方式。旧网关缺少这项信息时，点「… → 编辑 → Hive 鉴权方式」，按网关要求选择「API key (x-api-key)」或「Bearer」。密钥留空即可沿用原值。
- **终端配置**。在「配置 → 接入」中，选「用于终端」或「切换」并确认，Hive 会先备份再修改 Server 电脑上的 CLI 配置。未保存的现有地址和密钥会另存为「原配置」。沿用终端配置的 Claude Code 和 Copilot 下一轮生效，其他运行时按提示重启。Claude Code 可直接点「浏览器登录」或退回「在终端登录」使用官方订阅，Codex 可点「在终端登录」。仅更改 Hive 默认配置时，终端保持原样。密钥加密存在 Server 数据库中，界面只显示打码后的值。也可从 cc-switch 导入 Claude Code 或 Codex 供应商。
- **CLI 配置里的模型**：「配置 → 接入」里的模型（Claude Code 还有各档默认模型和子 Agent 模型）从下拉里选，列表和 Agent 设置里的是同一份，按这个 CLI 的全局配置拉，缓存 10 分钟，可以刷新；列表里没有的可以手填，选「（CLI 默认）」就删掉这一项。Codex 的「使用的 provider」从 `config.toml` 里的 `[model_providers.*]` 和内置的 `openai`、`ollama`、`lmstudio` 里选。改了地址、key、provider，或者切换了供应商，列表按新的网关重新拉。拉不到时写明原因，照样能手填。
- **MCP 与技能**：有自己的大面板，点底部状态栏右侧的「MCP · 技能」（显示数量）直接打开，设置这一页里也有「打开 MCP 与技能管理」按钮；和这一页一样，只有 Server 那台电脑上能看到。面板分两个页签。「已安装」是一张表，一行一个 MCP 服务器或技能，每列一个 CLI：勾上就给那个 CLI 用，取消就停用；CLI 不支持停用的（Claude Code 的 MCP）取消时从它的配置里删掉，只剩最后一份时不让删。还没有的 CLI 勾上会先确认，再从已有的那个复制过去（MCP 连同密钥，技能复制整个目录；cwd、超时、引用环境变量的令牌这类各 CLI 写法对不上的不复制，会提示到目标 CLI 里手动添加）。「手动添加」可以自己填命令或网址，一次写进多个 CLI。用不了的格子标灰，悬停看原因；点列头跳到设置里那个 CLI 的配置。没有另外的存储，每次都从各 CLI 自己的配置文件读，在 Hive 外手改的也会显示。
- **发现 / 安装 MCP**：面板的第二个页签是一个小商店，卡片列出随 Hive 发布的常用 MCP（Chrome DevTools、Playwright、Context7、GitHub、Figma 桌面版、Filesystem、Git 等），每张卡写一句它能帮 Agent 干什么，标出「免费」「需要密钥」「要登录账号」这类标签和已经装进了几个 CLI；顶上可以搜索、按分类（浏览器、代码与 Git、文档与搜索、项目与协作、云服务、设计、其它）筛选。点「安装」从右边滑出一个抽屉，一屏装完：只问必须填的（要密钥的给输入框、一句说明和「去哪拿这个密钥」链接，不要的直接写「不用填任何东西」），默认装进所有支持它、这台电脑上又有的 CLI，可以点掉不要的；用不了或已经装过的 CLI 收在「为什么没有 XX」里。以后会运行的命令或连的网址、会改哪些 CLI 的设置、哪些 Agent 要重启，都在默认折叠的「详细信息」里。点「安装」后，Server 先算好一份计划再按同一份计划写（期间配置文件被改了会自动重算一次），同名的不覆盖，原文件先备份。密钥只随这次请求发给 Server，不进日志、审计和聊天，按各 CLI 的格式写进它的配置文件。装好后抽屉里写明「重启这些 Agent 后生效」，点「现在重启它们」逐个重启（等手上的事做完再重启，正在干活的先跳过并说明）；哪个 CLI 没装上会单独写原因和怎么办。装好后马上照 CLI 配置里写的那一份测一次能不能用，抽屉里写明「能用 · N 个工具」「需要登录」「连不上」或「起不来」，有问题时带一句原因、该怎么办和「再测一次」。远程服务直接测；本机命令（npx、uvx）测的时候会真的运行它、第一次还要下载，所以抽屉里有一个默认勾上的「装好后试运行一次」，取消就只写配置，之后可以在抽屉里点「现在试运行一次」。测出问题的 MCP 在「已安装」表里名字旁边标出来，状态栏的「MCP · 技能」带个数角标，点了直接打开面板定位到那一行；正常的什么都不标。配置在测之后被改过（比如换了密钥），旧结果就不再显示。
- **从网上找技能**：「发现 / 安装」页签里还有「技能」，搜别人在 GitHub 上分享的 skill（结果来自 [skills.sh](https://skills.sh)，按安装量排，知名机构的仓库标「常用来源」）。点「查看」先看 SKILL.md 和文件清单，脚本和可执行文件单独标出，这一步不写文件、不运行任何东西；再选装给哪些 CLI，同名已有的不覆盖。终端里用 `hive skill search <词>` 也能搜。
- **要在浏览器里登录的 MCP**：商店里标「要登录账号」的（Notion、Linear、Jira & Confluence、Sentry、Supabase、Neon、Stripe）都是厂商官方的远程服务，地址以厂商文档为准。装的时候不用填任何东西；装好后要在每个 CLI 里用浏览器登录一次自己的账号，登录信息（token）由 CLI 自己保存在钥匙串或它自己的文件里，Hive 不经手，也不读。装完 Hive 会去问各 CLI 登录了没有，抽屉里每个 CLI 一行：已登录、还没登录、登不上（带原因）或看不到登录状态。还没登录的给一条可以复制的命令，Claude Code、Codex、opencode 还能点「在终端登录」直接打开终端运行它（Server 按名字拼命令，不收网页传来的命令），在弹出的浏览器里登录完，回来点「再测一次」读回状态。还有 CLI 没登录或登不上时，「已安装」表里那一行标「需要登录」，下面一行列出要登录的 CLI 和命令，状态栏「MCP · 技能」的角标也算它一个；都登录好了就什么都不标。各 CLI 的情况（按本机实际版本核对）：
  - Claude Code：终端运行 `claude mcp login <名字>`；Hive 用 `claude mcp get <名字>` 读状态。
  - Codex：终端运行 `codex mcp login <名字>`；Hive 用 `codex mcp list --json` 读状态。
  - opencode：终端运行 `opencode mcp auth <名字>`；Hive 用 `opencode mcp list` 读状态。不支持自动注册客户端的服务在 opencode 里登不上，会写明原因。
  - omp、Copilot CLI：只能先打开它们自己，在输入框里输入 `/mcp reauth <名字>`（omp）或 `/mcp auth <名字>`（Copilot）登录；它们没有不进界面就能查的命令，Hive 看不到登录状态，写「看不到登录状态」，不算进角标。
  - OpenClaw：不支持全局 MCP，装不进去，抽屉里收在「为什么没有 OpenClaw」里。
- **CLI 配置里的「技能」**：列出这个 CLI 会读到的全局 skills（名称、描述、来自用户目录、共用目录、插件还是 CLI 自带），可以查看 SKILL.md、启用或停用、删除。
  - 启停用的是各 CLI 自己的开关：Claude Code 写 `settings.json` 的 `skillOverrides`，Codex 写 `config.toml` 的 `[[skills.config]]`，opencode 写 `permission.skill`，Copilot CLI 写 `settings.json` 的 `disabledSkills`，OpenClaw 写 `skills.entries`。原文件先备份。
  - 内置的 Bee 写 `~/.superhive/bee/settings.json` 的 `skills`（`-<目录>` 是排除这个目录的技能），只影响 Hive 内置的 Bee。
  - omp 的开关在它自己管理的 `config.yml` 里，网页上只显示状态，要停用请在终端运行 `omp config set skills.ignoredSkills`。
  - 删除前会确认，并把目录挪进同级的 `.superhive-skill-backups/`，需要时可以挪回来。`~/.agents/skills` 这类几个 CLI 共用的目录，确认时会列出还有哪些 CLI 受影响；软链只挪链接本身。
  - Hive 自带的 `superhive` skill 和 Claude Code 插件带的 skill 只能查看：前者用 `hive skill install / uninstall` 管理，后者在 Claude Code 里用 `/plugin` 整个启停。
  - 改动对新开的会话生效，正在运行的 Agent 重启后才读到。

![「Agent 运行时」里的已安装 Agent CLI：Claude Code、Codex、GitHub Copilot CLI、OpenCode、Oh My Pi、OpenClaw、Gemini CLI、Antigravity CLI、Grok Build、Qoder CLI（国际版、国内版）、Kimi Code、DeepSeek Harness、Qwen Code、CodeBuddy Code、MiniMax Code、Hermes Agent、Kiro CLI、pi 各一行，显示当前版本、是否有新版、安装路径和来源（npm、bun、官方安装器或来源不明），有新版的带「升级到 x」按钮，查不到最新版的 Antigravity CLI、Hermes Agent、Kiro CLI 带「尝试升级」；没装的 OpenClaw 写着「未安装」、带「安装」；Qwen Code 下面用橙色写着版本太旧、需要 0.16.0 或更新才能接入；CodeBuddy Code 用红字标着「装了但跑不起来」，下面写明运行 --version 失败的原因，带「重新安装」。](/media/screens/clis.png)

演示环境界面截图：人名、房间和仓库都是示例数据，会跟随文档的明暗主题切换。路径里的用户目录显示为 `~`。

如果想让独立终端中的 Agent 学会 Hive 协作，可查看 `hive --skill` 或 `hive skill install`，具体用法见 [CLI 参考](/reference/cli/)。安装协作说明不会自动接入房间，也不会替你授予文件或工具权限。
